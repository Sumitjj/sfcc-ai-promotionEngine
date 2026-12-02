import { createHash } from 'node:crypto';
import { SfccRuntimeConfig } from './auth';
import {
  fetchPromotionSearchMeta,
  getPromotionById,
  PromotionRecord,
  searchPromotions,
} from './scapiClient';
import { ScapiTraceCollector } from './scapiTrace';
import {
  deletePromotionCache,
  isCacheEntryExpired,
  PromotionCacheStorage,
  PromotionSiteCache,
  promotionCacheTtlMs,
  readPromotionCache,
  writePromotionCache,
} from './promoCacheStore';

export function buildPromotionCacheKey(cfg?: Partial<SfccRuntimeConfig>): string {
  const orgId = (cfg?.orgId || process.env.SFCC_ORG_ID || '').trim();
  const siteId = (cfg?.siteId || process.env.SFCC_SITE_ID || 'RefArch').trim();
  return `promo-catalog:v1:${orgId}:${siteId}`;
}

export function computeCatalogVersion(total: number, promotions: PromotionRecord[]): string {
  const ids = promotions.map((p) => String(p.id ?? '')).sort();
  const payload = `${total}\n${ids.join('\n')}`;
  return createHash('sha256').update(payload).digest('hex').slice(0, 20);
}

const RELATION_FIELD_KEYS = [
  'campaigns',
  'campaignIds',
  'coupons',
  'couponIds',
  'customerGroups',
  'customerGroupIds',
  'assignedCampaigns',
  'assignedCoupons',
  'excludedCustomerGroups',
];

export function extractPromotionRelations(promo: PromotionRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const row = promo as Record<string, unknown>;
  for (const key of RELATION_FIELD_KEYS) {
    if (row[key] !== undefined && row[key] !== null) {
      out[key] = row[key];
    }
  }
  return out;
}

function shouldEnrichAll(): boolean {
  const mode = (process.env.PROMO_CACHE_ENRICH_MODE || 'all').trim().toLowerCase();
  return mode !== 'search-only';
}

function enrichConcurrency(): number {
  const n = Number(process.env.PROMO_CACHE_ENRICH_CONCURRENCY || 5);
  return Number.isFinite(n) && n > 0 ? Math.min(12, Math.floor(n)) : 5;
}

function enrichEnabled(): boolean {
  return (process.env.PROMO_CACHE_ENRICH || 'true').trim().toLowerCase() !== 'false';
}

async function enrichPromotionsFromScapi(
  hits: PromotionRecord[],
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<{ promotions: PromotionRecord[]; enrichmentLevel: PromotionSiteCache['enrichmentLevel'] }> {
  if (!enrichEnabled()) {
    return { promotions: hits, enrichmentLevel: 'search' };
  }

  const enrichAll = shouldEnrichAll();
  const concurrency = enrichConcurrency();
  const targets = enrichAll
    ? hits
    : hits.filter((p) => {
        const keys = Object.keys(p).filter((k) => k.startsWith('c_'));
        return keys.length === 0;
      });

  if (targets.length === 0) {
    return { promotions: hits, enrichmentLevel: 'search' };
  }

  const byId = new Map(hits.map((p) => [String(p.id), { ...p }]));
  let index = 0;

  async function worker() {
    while (index < targets.length) {
      const current = targets[index];
      index += 1;
      const id = String(current.id ?? '').trim();
      if (!id) continue;
      try {
        const full = await getPromotionById(id, cfg, { trace });
        byId.set(id, { ...current, ...full, id });
      } catch {
        /* keep search hit */
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, targets.length) }, () => worker());
  await Promise.all(workers);

  return {
    promotions: hits.map((p) => byId.get(String(p.id)) ?? p),
    enrichmentLevel: 'full',
  };
}

export interface RefreshPromotionCacheResult {
  cache: PromotionSiteCache;
  storage: PromotionCacheStorage;
  refreshed: boolean;
  scapiCalls: number;
}

export async function refreshPromotionCache(
  cfg?: Partial<SfccRuntimeConfig>,
  opts?: { trace?: ScapiTraceCollector; reason?: string }
): Promise<RefreshPromotionCacheResult> {
  const trace = opts?.trace ?? new ScapiTraceCollector();
  const cacheKey = buildPromotionCacheKey(cfg);
  const orgId = (cfg?.orgId || process.env.SFCC_ORG_ID || '').trim();
  const siteId = (cfg?.siteId || process.env.SFCC_SITE_ID || 'RefArch').trim();

  const searchResult = await searchPromotions(cfg, { trace });
  const { promotions, enrichmentLevel } = await enrichPromotionsFromScapi(
    searchResult.hits,
    cfg,
    trace
  );

  const ttlMs = promotionCacheTtlMs();
  const fetchedAt = new Date().toISOString();
  const cache: PromotionSiteCache = {
    version: computeCatalogVersion(searchResult.total, promotions),
    total: searchResult.total,
    promotions,
    fetchedAt,
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    enrichmentLevel,
    orgId,
    siteId,
  };

  const storage = await writePromotionCache(cacheKey, cache);

  return {
    cache,
    storage,
    refreshed: true,
    scapiCalls: trace.calls.length,
  };
}

export interface GetPromotionCacheOptions {
  forceRefresh?: boolean;
  allowStale?: boolean;
  trace?: ScapiTraceCollector;
  /** When true, compare remote total to cached version before reuse. */
  verifyRemoteVersion?: boolean;
}

export interface GetPromotionCacheResult {
  cache: PromotionSiteCache;
  storage: PromotionCacheStorage;
  source: 'cache' | 'refreshed';
  versionMatch?: boolean;
  /** True when reused past TTL but still served locally (no SCAPI). */
  stale?: boolean;
  /** Human-readable outcome for UI (fetch-updated). */
  message?: string;
}

export async function getPromotionCache(
  cfg?: Partial<SfccRuntimeConfig>,
  options?: GetPromotionCacheOptions
): Promise<GetPromotionCacheResult> {
  const cacheKey = buildPromotionCacheKey(cfg);
  const forceRefresh = options?.forceRefresh === true;

  if (forceRefresh) {
    const refreshed = await refreshPromotionCache(cfg, {
      trace: options?.trace,
      reason: 'force-refresh',
    });
    return {
      cache: refreshed.cache,
      storage: refreshed.storage,
      source: 'refreshed',
    };
  }

  const { entry, storage } = await readPromotionCache(cacheKey);

  if (!entry) {
    const refreshed = await refreshPromotionCache(cfg, {
      trace: options?.trace,
      reason: 'missing',
    });
    return {
      cache: refreshed.cache,
      storage: refreshed.storage,
      source: 'refreshed',
      message: 'Promotions Synced',
    };
  }

  const expired = isCacheEntryExpired(entry);

  if (options?.verifyRemoteVersion) {
    const meta = await fetchPromotionSearchMeta(cfg, options?.trace);
    const remoteVersion = computeCatalogVersion(meta.total, meta.hits);
    if (remoteVersion !== entry.version) {
      const refreshed = await refreshPromotionCache(cfg, {
        trace: options?.trace,
        reason: 'version-mismatch',
      });
      return {
        cache: refreshed.cache,
        storage: refreshed.storage,
        source: 'refreshed',
        versionMatch: false,
        message: 'SFCC catalog changed — refreshed local cache.',
      };
    }
    return {
      cache: entry,
      storage,
      source: 'cache',
      versionMatch: true,
      stale: expired,
      message: expired
        ? 'Already on latest version (serving local cache past TTL).'
        : 'Already on latest version.',
    };
  }

  if (expired && options?.allowStale !== false) {
    return {
      cache: entry,
      storage,
      source: 'cache',
      stale: true,
      message: 'Serving local cache (past TTL). Use Fetch updated or Sync to refresh from SFCC.',
    };
  }

  if (expired) {
    const refreshed = await refreshPromotionCache(cfg, {
      trace: options?.trace,
      reason: 'expired',
    });
    return {
      cache: refreshed.cache,
      storage: refreshed.storage,
      source: 'refreshed',
      message: 'Cache expired — rebuilt from SFCC.',
    };
  }

  return { cache: entry, storage, source: 'cache', message: 'Promotions Synced (Cached)' };
}

export function findPromotionInCache(
  cache: PromotionSiteCache,
  promotionId: string
): PromotionRecord | undefined {
  const id = promotionId.trim();
  return cache.promotions.find((p) => String(p.id) === id);
}

export async function patchPromotionInCache(
  cfg: Partial<SfccRuntimeConfig> | undefined,
  promo: PromotionRecord
): Promise<void> {
  const cacheKey = buildPromotionCacheKey(cfg);
  const { entry } = await readPromotionCache(cacheKey);
  if (!entry) return;

  const id = String(promo.id ?? '').trim();
  if (!id) return;

  const next = [...entry.promotions];
  const idx = next.findIndex((p) => String(p.id) === id);
  if (idx >= 0) {
    next[idx] = { ...next[idx], ...promo, id };
  } else {
    next.push({ ...promo, id });
  }

  const updated: PromotionSiteCache = {
    ...entry,
    promotions: next,
    total: Math.max(entry.total, next.length),
    version: computeCatalogVersion(Math.max(entry.total, next.length), next),
    fetchedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + promotionCacheTtlMs()).toISOString(),
  };

  await writePromotionCache(cacheKey, updated);
}

export async function removePromotionFromCache(
  cfg: Partial<SfccRuntimeConfig> | undefined,
  promotionId: string
): Promise<void> {
  const cacheKey = buildPromotionCacheKey(cfg);
  const { entry } = await readPromotionCache(cacheKey);
  if (!entry) return;

  const id = promotionId.trim();
  const next = entry.promotions.filter((p) => String(p.id) !== id);
  if (next.length === entry.promotions.length) return;

  const updated: PromotionSiteCache = {
    ...entry,
    promotions: next,
    total: Math.max(0, entry.total - 1),
    version: computeCatalogVersion(Math.max(0, entry.total - 1), next),
    fetchedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + promotionCacheTtlMs()).toISOString(),
  };

  await writePromotionCache(cacheKey, updated);
}

export async function invalidatePromotionCache(cfg?: Partial<SfccRuntimeConfig>): Promise<void> {
  await deletePromotionCache(buildPromotionCacheKey(cfg));
}

/**
 * Chat/agent path: always prefer any local catalog (memory / disk / redis) — never SCAPI on each message.
 * Only hits SFCC when no cache exists anywhere.
 */
export async function getPromotionCatalogForChat(
  cfg?: Partial<SfccRuntimeConfig>
): Promise<GetPromotionCacheResult> {
  const cacheKey = buildPromotionCacheKey(cfg);
  const { entry, storage } = await readPromotionCache(cacheKey);
  if (entry) {
    const stale = isCacheEntryExpired(entry);
    return {
      cache: entry,
      storage,
      source: 'cache',
      stale,
      message: stale
        ? 'Chat using local cache (stale). Fetch updated to sync with SFCC.'
        : 'Chat using local cache.',
    };
  }
  return getPromotionCache(cfg, { allowStale: true, verifyRemoteVersion: false });
}

export async function fetchUpdatedPromotions(
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<GetPromotionCacheResult> {
  return getPromotionCache(cfg, {
    verifyRemoteVersion: true,
    allowStale: true,
    trace,
  });
}

export function recordCacheTrace(
  trace: ScapiTraceCollector,
  cache: PromotionSiteCache,
  source: 'cache' | 'refreshed',
  storage: string
): void {
  trace.add({
    label: source === 'cache' ? 'promotion catalog (cache hit)' : 'promotion catalog (refreshed)',
    method: 'CACHE',
    url: `promo-cache://${cache.orgId}/${cache.siteId}`,
    status: 200,
    ok: true,
    durationMs: 0,
    responseBody: {
      source,
      storage,
      version: cache.version,
      total: cache.total,
      enrichmentLevel: cache.enrichmentLevel,
      fetchedAt: cache.fetchedAt,
      expiresAt: cache.expiresAt,
    },
  });
}