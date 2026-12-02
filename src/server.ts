import express from 'express';
import path from 'node:path';
import dotenv from 'dotenv';
import { Content } from '@google/genai';
import { getAccessToken, SfccRuntimeConfig } from './auth';
import {
  deletePromotion,
  getPromotionById,
  searchPromotions,
  upsertPromotion,
  UpsertPromotionInput,
} from './scapiClient';
import { PromotionListIntent, searchAndFilterPromotions } from './promotionFilter';
import { ScapiTraceCollector } from './scapiTrace';
import { runChatTurn } from './promoChatRouter';
import {
  fetchUpdatedPromotions,
  getPromotionCache,
  patchPromotionInCache,
  removePromotionFromCache,
  buildPromotionCacheKey,
} from './promoCacheService';
import { isCacheEntryExpired, readPromotionCache } from './promoCacheStore';

dotenv.config();

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, '../public')));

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
    model: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
    hasEnvApiKey: Boolean(process.env.GEMINI_API_KEY),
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
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/promotions/list', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const filter = req.body?.filter as PromotionListIntent | undefined;
    const forceRefresh = req.body?.forceRefresh === true;
    const verifyVersion = req.body?.verifyVersion === true;

    const allowStale = req.body?.allowStale !== false;
    const cacheResult = await getPromotionCache(sfccConfig, {
      forceRefresh,
      verifyRemoteVersion: verifyVersion && !forceRefresh,
      allowStale: allowStale && !forceRefresh,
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
        undefined,
        catalogContext
      );
      res.json({
        total: result.totalInSite,
        hits: result.promotions,
        returnedCount: result.returnedCount,
        appliedVia: result.appliedVia,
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
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/promotions/fetch-updated', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const trace = new ScapiTraceCollector();
    const cacheResult = await fetchUpdatedPromotions(sfccConfig, trace);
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
    res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/promotions/inspect', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const promotionId = String(req.body.promotionId ?? '').trim();
    const cacheKey = buildPromotionCacheKey(sfccConfig);
    const cached = await readPromotionCache(cacheKey);
    if (cached.entry && !isCacheEntryExpired(cached.entry)) {
      const hit = cached.entry.promotions.find((p) => String(p.id) === promotionId);
      if (hit) {
        res.json({ ...hit, _dataSource: 'cache' });
        return;
      }
    }
    const promo = await getPromotionById(promotionId, sfccConfig);
    await patchPromotionInCache(sfccConfig, promo);
    res.json(promo);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/promotions/upsert', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const promo = await upsertPromotion(req.body.promotion as UpsertPromotionInput, sfccConfig);
    await patchPromotionInCache(sfccConfig, promo);
    res.json(promo);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/promotions/delete', async (req, res) => {
  try {
    const sfccConfig = extractSfccConfig(req.body?.sfccConfig);
    const result = await deletePromotion(req.body.promotionId, sfccConfig);
    await removePromotionFromCache(sfccConfig, result.id);
    res.json(result);
  } catch (err: unknown) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/chat', async (req, res) => {
  try {
    const { message, history = [], llmConfig, sfccConfig } = req.body as {
      message: string;
      history: Content[];
      llmConfig?: { apiKey?: string; model?: string };
      sfccConfig?: Partial<SfccRuntimeConfig>;
    };

    const nextHistory: Content[] = [...history, { role: 'user', parts: [{ text: message }] }];
    const result = await runChatTurn({
      message,
      history: nextHistory,
      apiKey: llmConfig?.apiKey,
      model: llmConfig?.model,
      sfccConfig: extractSfccConfig(sfccConfig),
    });

    res.json({
      reply: result.reply,
      history: result.history,
      route: result.route,
      intent: result.intent,
      parseSource: result.parseSource,
      scapiTrace: result.scapiTrace,
      attributeCatalog: result.attributeCatalog,
    });
  } catch (err: unknown) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

const port = Number(process.env.PORT || 3000);
app.listen(port, () => {
  console.log(`SFCC Promotion AI Workbench running at http://localhost:${port}`);
});