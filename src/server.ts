import express, { Request } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import { getAccessToken, SfccRuntimeConfig } from './auth.js';
import { describeError } from './httpError.js';
import {
  deletePromotion,
  getPromotionById,
  getPromotionDiscountRule,
  searchPromotions,
  upsertPromotion,
  UpsertPromotionInput,
} from './scapiClient.js';
import { PromotionListIntent, searchAndFilterPromotions } from './promotionFilter.js';
import { ScapiTraceCollector } from './scapiTrace.js';
import { publishedModelName, reasoningModel } from './llm/llmClient.js';
import { clearSession, loadPending, loadTranscript, normalizeSessionId, readSessionId } from './llm/sessionStore.js';
import { ConfirmationChoice, PendingAttributeConfirmation, runChatTurn } from './promoChatRouter.js';
import { loadCampaignContext, loadCouponDocuments } from './campaignCouponClient.js';
import { normalizePromotion } from './promoQueryEngine.js';
import {
  buildGetPromotionRequestEnvelope,
  toScapiPromotionDocument,
} from './scapiPromotionDocument.js';
import {
  fetchUpdatedPromotions,
  getPromotionCache,
  patchPromotionInCache,
  removePromotionFromCache,
} from './promoCacheService.js';

dotenv.config();

const app = express();
app.use(express.json({ limit: '2mb' }));
const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../public');
app.use(express.static(publicDir));

function requirePromotionId(value: unknown): string {
  const promotionId = String(value ?? '').trim();
  if (!promotionId) throw new Error('promotionId is required.');
  return promotionId;
}

function envelopeFromTrace(trace: ScapiTraceCollector, labelPrefix: string, response: unknown) {
  const call = trace.calls.find((entry) => entry.label.startsWith(labelPrefix));
  if (!call) return undefined;
  let body = response;
  if (!call.ok) {
    const raw = call.error?.trim() ?? '';
    if (raw.startsWith('{') || raw.startsWith('[')) {
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        body = call.error;
      }
    } else {
      body = call.error;
    }
  }
  return {
    method: call.method,
    url: call.url,
    status: call.status,
    ok: call.ok,
    durationMs: call.durationMs,
    error: call.error,
    request: buildGetPromotionRequestEnvelope(call.url, call.method),
    response: body,
  };
}

function extractSfccConfig(raw?: Partial<SfccRuntimeConfig>): Partial<SfccRuntimeConfig> {
  return {
    shortCode: raw?.shortCode || process.env.SFCC_SHORT_CODE || 'ezyxin0v',
    orgId: raw?.orgId || process.env.SFCC_ORG_ID || 'f_ecom_zzqw_001',
    tenantId: raw?.tenantId || process.env.SFCC_TENANT_ID || 'zzqw_001',
    siteId: raw?.siteId || process.env.SFCC_SITE_ID || 'RefArch',
    basicAuth: raw?.basicAuth || process.env.SFCC_BASIC_AUTH,
    clientId: process.env.SFCC_CLIENT_ID,
    clientSecret: process.env.SFCC_CLIENT_SECRET,
  };
}

app.get('/api/defaults', (_req, res) => {
  res.json({
    shortCode: process.env.SFCC_SHORT_CODE || 'ezyxin0v',
    orgId: process.env.SFCC_ORG_ID || 'f_ecom_zzqw_001',
    tenantId: process.env.SFCC_TENANT_ID || 'zzqw_001',
    siteId: process.env.SFCC_SITE_ID || 'RefArch',
    model: publishedModelName(),
    reasoningModel: reasoningModel(),
    hasEnvApiKey: Boolean((process.env.GEMINI_API_KEY || '').trim()),
    hasEnvBasicAuth: Boolean(process.env.SFCC_BASIC_AUTH || process.env.SFCC_CLIENT_ID),
  });
});

app.post('/api/test-connection', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    await getAccessToken(sfccConfig);
    const { total } = await searchPromotions(sfccConfig);
    res.json({ ok: true, message: `Connected to ${sfccConfig.siteId} (${total} promotions found)` });
  } catch (err: unknown) {
    res.status(400).json({ ok: false, error: describeError(err) });
  }
});

app.post('/api/promotions/list', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const filter = req.body?.filter as PromotionListIntent | undefined;
    const cacheEnabled = req.body?.cacheEnabled !== false;
    const forceRefresh = req.body?.forceRefresh === true || !cacheEnabled;
    const verifyVersion = req.body?.verifyVersion === true;

    const allowStale = req.body?.allowStale !== false;
    const trace = new ScapiTraceCollector();
    const cacheResult = await getPromotionCache(sfccConfig, {
      forceRefresh,
      verifyRemoteVersion: verifyVersion && !forceRefresh,
      allowStale: allowStale && !forceRefresh,
      trace,
    });

    const catalogContext = {
      cache: cacheResult.cache,
      cacheSource: cacheResult.source,
      cacheStorage: cacheResult.storage,
    };

    if (filter && typeof filter === 'object') {
      const result = await searchAndFilterPromotions(
        {
          kind: 'list',
          statusFilter: filter.statusFilter ?? 'all',
          classFilter: filter.classFilter ?? 'all',
          textSearch: filter.textSearch,
          customAttributeFilters: filter.customAttributeFilters,
          archivedFilter: filter.archivedFilter,
        },
        sfccConfig,
        trace,
        catalogContext
      );
      res.json({
        total: result.totalInSite,
        hits: result.promotions,
        returnedCount: result.returnedCount,
        appliedVia: result.appliedVia,
        scapiTrace: trace.calls.length ? trace.calls : undefined,
        cache: {
          version: cacheResult.cache.version,
          fetchedAt: cacheResult.cache.fetchedAt,
          expiresAt: cacheResult.cache.expiresAt,
          storage: cacheResult.storage,
          source: cacheResult.source,
          enrichmentLevel: cacheResult.cache.enrichmentLevel,
          stale: cacheResult.stale === true,
          message: cacheResult.message,
        },
      });
      return;
    }

    res.json({
      total: cacheResult.cache.total,
      hits: cacheResult.cache.promotions,
      scapiTrace: trace.calls.length ? trace.calls : undefined,
      cache: {
        version: cacheResult.cache.version,
        fetchedAt: cacheResult.cache.fetchedAt,
        expiresAt: cacheResult.cache.expiresAt,
        storage: cacheResult.storage,
        source: cacheResult.source,
        enrichmentLevel: cacheResult.cache.enrichmentLevel,
        stale: cacheResult.stale === true,
        message: cacheResult.message,
      },
    });
  } catch (err: unknown) {
    res.status(400).json({ error: describeError(err) });
  }
});

app.post('/api/promotions/fetch-updated', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const trace = new ScapiTraceCollector();
    const cacheEnabled = req.body?.cacheEnabled !== false;
    const cacheResult = cacheEnabled
      ? await fetchUpdatedPromotions(sfccConfig, trace)
      : await getPromotionCache(sfccConfig, { forceRefresh: true, trace });
    res.json({
      ok: true,
      updated: cacheResult.source === 'refreshed',
      versionMatch: cacheResult.versionMatch,
      message: cacheResult.message,
      total: cacheResult.cache.total,
      hits: cacheResult.cache.promotions,
      cache: {
        version: cacheResult.cache.version,
        fetchedAt: cacheResult.cache.fetchedAt,
        expiresAt: cacheResult.cache.expiresAt,
        storage: cacheResult.storage,
        source: cacheResult.source,
        enrichmentLevel: cacheResult.cache.enrichmentLevel,
        stale: cacheResult.stale === true,
      },
      scapiTrace: trace.calls,
    });
  } catch (err: unknown) {
    res.status(400).json({ ok: false, error: describeError(err) });
  }
});

app.post('/api/promotions/get', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const promotionId = requirePromotionId(req.body?.promotionId);
    const trace = new ScapiTraceCollector();
    const promo = await getPromotionById(promotionId, sfccConfig, { trace });
    const promotion = toScapiPromotionDocument(promo);
    await patchPromotionInCache(sfccConfig, promotion);
    res.json({
      promotionId,
      promotion,
      refined: normalizePromotion(promotion),
      call: envelopeFromTrace(trace, 'getPromotion ', promotion),
    });
  } catch (err: unknown) {
    res.status(400).json({ error: describeError(err) });
  }
});

app.post('/api/promotions/discount-rule', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const promotionId = requirePromotionId(req.body?.promotionId);
    const trace = new ScapiTraceCollector();
    const discountRule = await getPromotionDiscountRule(promotionId, sfccConfig, { trace });
    res.json({
      promotionId,
      discountRule,
      call: envelopeFromTrace(trace, 'getPromotionDiscountRule ', discountRule.body ?? {}),
    });
  } catch (err: unknown) {
    res.status(400).json({ error: describeError(err) });
  }
});

app.post('/api/promotions/campaign', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const promotionId = requirePromotionId(req.body?.promotionId);
    const campaignId = String(req.body?.campaignId ?? '').trim();
    if (!campaignId) {
      res.json({ promotionId, commercial: {} });
      return;
    }
    const commercial = await loadCampaignContext(campaignId, promotionId, sfccConfig);
    res.json({ promotionId, commercial });
  } catch (err: unknown) {
    res.status(400).json({ error: describeError(err) });
  }
});

app.post('/api/promotions/coupons', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const couponIds = Array.isArray(req.body?.couponIds)
      ? req.body.couponIds.map((id: unknown) => String(id ?? '').trim()).filter(Boolean)
      : [];
    res.json(await loadCouponDocuments(couponIds, sfccConfig));
  } catch (err: unknown) {
    res.status(400).json({ error: describeError(err) });
  }
});

app.post('/api/promotions/upsert', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const trace = new ScapiTraceCollector();
    trace.includeFullBodies = true;
    const promo = await upsertPromotion(req.body.promotion as UpsertPromotionInput, sfccConfig, {
      trace,
    });
    await patchPromotionInCache(sfccConfig, promo);
    res.json({ ...promo, scapiTrace: trace.calls });
  } catch (err: unknown) {
    res.status(400).json({ error: describeError(err) });
  }
});

app.post('/api/promotions/delete', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const trace = new ScapiTraceCollector();
    trace.includeFullBodies = true;
    const result = await deletePromotion(req.body.promotionId, sfccConfig, { trace });
    await removePromotionFromCache(sfccConfig, result.id);
    res.json({ ...result, scapiTrace: trace.calls });
  } catch (err: unknown) {
    res.status(400).json({ error: describeError(err) });
  }
});

function chatPayload(result: Awaited<ReturnType<typeof runChatTurn>>) {
  return {
    reply: result.reply,
    sessionId: result.sessionId,
    route: result.route,
    intent: result.intent,
    parseSource: result.parseSource,
    scapiTrace: result.scapiTrace,
    attributeCatalog: result.attributeCatalog,
    explorerHits: result.explorerHits,
    catalogTotal: result.catalogTotal,
    returnedCount: result.returnedCount,
    awaitingConfirmation: result.awaitingConfirmation === true,
    confirmation: result.confirmation,
    verified: result.verified === true,
    interpretation: result.interpretation,
  };
}

function readChatRequest(req: Request) {
  const body = req.body as {
    message?: string;
    sessionId?: string;
    sfccConfig?: Partial<SfccRuntimeConfig>;
    confirmationChoice?: ConfirmationChoice;
    pendingConfirmation?: PendingAttributeConfirmation;
    cacheEnabled?: boolean;
  };
  return {
    message: String(body.message ?? ''),
    sessionId: normalizeSessionId(body.sessionId),
    sfccConfig: extractSfccConfig(body.sfccConfig),
    cacheEnabled: body.cacheEnabled !== false,
    confirmationChoice: body.confirmationChoice,
    pendingConfirmation: body.pendingConfirmation,
  };
}

app.get('/api/chat/history', async (req, res) => {
  const sessionId = readSessionId(req.query.sessionId);
  if (!sessionId) {
    res.json({ sessionId: null, turns: [], pendingConfirmation: null });
    return;
  }
  const [turns, pendingConfirmation] = await Promise.all([
    loadTranscript(sessionId),
    loadPending(sessionId),
  ]);
  res.json({ sessionId, turns, pendingConfirmation });
});

app.post('/api/chat/clear', async (req, res) => {
  const sessionId = readSessionId(req.body?.sessionId);
  if (sessionId) await clearSession(sessionId);
  res.json({ ok: true });
});

app.post('/api/chat', async (req, res) => {
  try {
    const result = await runChatTurn(readChatRequest(req));
    res.json(chatPayload(result));
  } catch (err: unknown) {
    res.status(500).json({ error: describeError(err) });
  }
});

app.post('/api/chat/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const send = (event: string, data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await runChatTurn({
      ...readChatRequest(req),
      onStatus: (stage) => send('status', { stage }),
      onExplorerHits: (payload) => send('catalog', payload),
    });
    const reply = result.reply;
    const size = 48;
    for (let index = 0; index < reply.length; index += size) {
      send('token', { text: reply.slice(index, index + size) });
    }
    send('result', chatPayload(result));
    res.end();
  } catch (err: unknown) {
    send('error', { error: describeError(err) });
    res.end();
  }
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`SFCC Promotion AI Workbench running at http://localhost:${port}`);
});