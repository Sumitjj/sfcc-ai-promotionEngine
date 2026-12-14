import { PromotionRecord, searchPromotions, getPromotionById } from './scapiClient.js';
import { SfccRuntimeConfig } from './auth.js';
import { ScapiCallRecord, ScapiTraceCollector } from './scapiTrace.js';
import { PromotionSiteCache } from './promoCacheStore.js';
import {
  findPromotionInCache,
  recordCacheTrace,
} from './promoCacheService.js';
import {
  collectCustomAttributeCatalog,
  resolveCustomFiltersAgainstCatalog,
} from './promoAttributeCatalog.js';

export type CustomAttributeOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'not_contains'
  | 'starts_with'
  | 'ends_with'
  | 'before'
  | 'after'
  | 'between'
  | 'exists'
  | 'not_exists'
  | 'true_only'
  | 'false_only'
  | 'false_or_unset'
  | 'unset_only';

export interface CustomAttributeFilter {
  attribute: string;
  operator: CustomAttributeOperator;
  value?: string | boolean | number;
  valueTo?: string;
  resolvedKey?: string;
  valueKind?: 'boolean' | 'string' | 'number';
  resolvedScore?: number;
  catalogSampleValues?: string[];
}

export interface PromotionSort {
  field: string;
  direction: 'asc' | 'desc';
  resolvedKey?: string;
}

export type ScheduleFilter = 'all' | 'active_now' | 'upcoming' | 'expired';

export interface PromotionListIntent {
  kind: 'list' | 'inspect' | 'audit' | 'count';
  promotionId?: string;
  statusFilter?: 'all' | 'enabled' | 'disabled';
  /** Promotion start/end only. A missing start has already begun; a missing end does not expire. */
  scheduleFilter?: ScheduleFilter;
  classFilter?: 'all' | 'product' | 'order' | 'shipping';
  textSearch?: string;
  customAttributeFilters?: CustomAttributeFilter[];
  archivedFilter?: 'all' | 'archived' | 'not_archived';
  emphasis?: 'count' | 'table';
  /** How status, class, and attribute clauses combine. Defaults to and. */
  match?: 'and' | 'or';
  sort?: PromotionSort;
  /** Fields to show on the matching promotions. They do not narrow the list. */
  detailFields?: string[];
}

export interface FilteredPromotionSearchResult {
  totalInSite: number;
  returnedCount: number;
  promotions: PromotionRecord[];
  appliedVia: 'scapi_query' | 'post_process' | 'mixed' | 'cache';
  scapiQueryUsed: boolean;
  dataSource?: 'cache' | 'scapi';
  scapiTrace?: ScapiCallRecord[];
  resolvedCustomFilters?: CustomAttributeFilter[];
  attributeCatalog?: ReturnType<typeof collectCustomAttributeCatalog>;
  cacheVersion?: string;
}

export interface PromotionCatalogContext {
  cache: PromotionSiteCache;
  cacheSource?: 'cache' | 'refreshed';
  cacheStorage?: string;
}

export function normalizeCustomAttributeKey(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('c_')) return trimmed;
  return `c_${trimmed.replace(/^c_?/i, '')}`;
}

const STANDARD_PROMOTION_KEYS = new Set([
  'id',
  'name',
  'promotionClass',
  'enabled',
  'searchable',
  'archived',
  'exclusivity',
  'calloutMsg',
  'currency',
  'discountSummary',
  'hit',
]);

export function attributeNameCandidates(logicalName: string): string[] {
  const trimmed = String(logicalName ?? '').trim();
  if (!trimmed) return [];

  const words = trimmed.split(/[\s_-]+/).filter(Boolean);
  const camel =
    words.length > 0
      ? words
          .map((w, i) => {
            const c = w.replace(/[^a-zA-Z0-9]/g, '');
            if (!c) return '';
            if (i === 0) return c.charAt(0).toLowerCase() + c.slice(1);
            return c.charAt(0).toUpperCase() + c.slice(1);
          })
          .join('')
      : trimmed;

  const snake = words.map((w) => w.toLowerCase()).join('_');
  const compact = trimmed.replace(/\s+/g, '').replace(/^c_/i, '');
  const lowerCamel = compact.charAt(0).toLowerCase() + compact.slice(1);

  const keys = [
    trimmed,
    camel,
    lowerCamel,
    snake,
    normalizeCustomAttributeKey(camel),
    normalizeCustomAttributeKey(snake),
    normalizeCustomAttributeKey(compact),
    `c_${camel}`,
    `c_${snake}`,
    `c_${compact}`,
  ];

  return [...new Set(keys.filter(Boolean))];
}

export function readPromotionAttributeValue(
  promo: PromotionRecord,
  logicalAttribute: string
): { key?: string; value?: unknown } {
  const record = promo as Record<string, unknown>;
  for (const key of attributeNameCandidates(logicalAttribute)) {
    if (record[key] !== undefined && record[key] !== null) {
      return { key, value: record[key] };
    }
  }

  const suffix = logicalAttribute.replace(/\s+/g, '').toLowerCase().replace(/^c_/, '');
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined || value === null) continue;
    const kl = key.toLowerCase();
    if (kl === suffix || kl === `c_${suffix}`) {
      return { key, value };
    }
    if (kl.endsWith(suffix) && (kl.startsWith('c_') || kl.includes('type'))) {
      return { key, value };
    }
  }

  return {};
}

export function getCustomAttributes(promo: PromotionRecord): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(promo)) {
    if (value === undefined || value === null) continue;
    if (STANDARD_PROMOTION_KEYS.has(key)) continue;
    if (typeof value === 'object' && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      if (!('default' in obj) && Object.keys(obj).length > 4) continue;
    }
    out[key] = value;
  }
  return out;
}

function promoDisplayName(promo: PromotionRecord): string {
  if (typeof promo.name === 'string') return promo.name;
  return promo.name?.default ?? '';
}

function coerceComparable(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.default === 'string') return obj.default;
    return JSON.stringify(value);
  }
  return String(value);
}

function readFilterAttributeValue(
  promo: PromotionRecord,
  filter: CustomAttributeFilter
): unknown {
  const record = promo as Record<string, unknown>;
  if (filter.resolvedKey) {
    if (!(filter.resolvedKey in record)) return undefined;
    return record[filter.resolvedKey];
  }
  return readPromotionAttributeValue(promo, filter.attribute).value;
}

function isCustomAttributeUnset(promo: PromotionRecord, filter: CustomAttributeFilter): boolean {
  const actual = readFilterAttributeValue(promo, filter);
  if (actual === undefined || actual === null) return true;
  return coerceComparable(actual) === '';
}

function coerceBooleanish(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  const s = coerceComparable(value).toLowerCase();
  if (['true', 'yes', '1', 'enabled', 'on', 'active'].includes(s)) return true;
  if (['false', 'no', '0', 'disabled', 'off', 'inactive'].includes(s)) return false;
  return undefined;
}

function matchesCustomFilter(promo: PromotionRecord, filter: CustomAttributeFilter): boolean {
  const actual = readFilterAttributeValue(promo, filter);
  const unset = isCustomAttributeUnset(promo, filter);

  switch (filter.operator) {
    case 'exists':
      return !unset;
    case 'not_exists':
    case 'unset_only':
      return unset;
    case 'false_or_unset':
      if (unset) return true;
      return coerceBooleanish(actual) === false;
    case 'true_only': {
      if (unset) return false;
      return coerceBooleanish(actual) === true;
    }
    case 'false_only': {
      if (unset) return false;
      return coerceBooleanish(actual) === false;
    }
    case 'equals':
    case 'not_equals':
    case 'contains':
    case 'not_contains':
    case 'starts_with':
    case 'ends_with':
    case 'before':
    case 'after':
    case 'between':
      break;
    default: {
      const _exhaustive: never = filter.operator;
      void _exhaustive;
      return false;
    }
  }

  if (unset) {
    return false;
  }

  const expected = filter.value;

  if (
    filter.valueKind === 'boolean' ||
    typeof expected === 'boolean' ||
    filter.operator === 'equals' ||
    filter.operator === 'not_equals'
  ) {
    const actualBool = coerceBooleanish(actual);
    if (typeof expected === 'boolean' && actualBool !== undefined) {
      if (filter.operator === 'equals') return actualBool === expected;
      if (filter.operator === 'not_equals') return actualBool !== expected;
    }
  }

  const actualStr = coerceComparable(actual).toLowerCase();
  const expectedStr = coerceComparable(expected).toLowerCase();

  switch (filter.operator) {
    case 'equals':
      return actualStr === expectedStr;
    case 'not_equals':
      return actualStr !== expectedStr;
    case 'contains':
      return actualStr.includes(expectedStr);
    case 'not_contains':
      return !actualStr.includes(expectedStr);
    case 'starts_with':
      return actualStr.startsWith(expectedStr);
    case 'ends_with':
      return actualStr.endsWith(expectedStr);
    case 'before':
    case 'after':
    case 'between':
      return matchesDateText(actualStr, filter.operator, expectedStr, String(filter.valueTo ?? ''));
    default:
      return false;
  }
}

function matchesDateText(actual: string, operator: 'before' | 'after' | 'between', startText: string, endText: string): boolean {
  const actualTime = Date.parse(actual);
  const start = Date.parse(startText);
  const end = Date.parse(endText);
  if (Number.isNaN(actualTime) || Number.isNaN(start)) return false;
  if (operator === 'before') return actualTime < start;
  if (operator === 'after') return actualTime > start;
  return !Number.isNaN(end) && actualTime >= start && actualTime <= end;
}

function matchesTextSearch(promo: PromotionRecord, text: string): boolean {
  const q = text.trim().toLowerCase();
  if (!q) return true;
  const name = promoDisplayName(promo).toLowerCase();
  const id = String(promo.id ?? '').toLowerCase();
  const customBlob = Object.entries(getCustomAttributes(promo))
    .map(([k, v]) => `${k} ${coerceComparable(v)}`)
    .join(' ')
    .toLowerCase();
  return id.includes(q) || name.includes(q) || customBlob.includes(q);
}

/** A promotion with no start has already begun. A promotion with no end does not expire. */
export function promotionScheduleMatches(
  startDate: string | undefined,
  endDate: string | undefined,
  schedule: Exclude<ScheduleFilter, 'all'>,
  now = Date.now()
): boolean {
  const promoStart = startDate ? Date.parse(startDate) : NaN;
  const promoEnd = endDate ? Date.parse(endDate) : NaN;
  if (schedule === 'upcoming') return !Number.isNaN(promoStart) && promoStart > now;
  if (schedule === 'expired') return !Number.isNaN(promoEnd) && promoEnd < now;
  if (!Number.isNaN(promoStart) && now < promoStart) return false;
  if (!Number.isNaN(promoEnd) && now > promoEnd) return false;
  return true;
}

export function queryScheduleFields(
  schedule: ScheduleFilter | undefined,
  now = new Date()
): { schedule?: Exclude<ScheduleFilter, 'all'>; activeOnDate?: string } {
  if (schedule === 'active_now' || schedule === 'upcoming' || schedule === 'expired') {
    return { schedule, activeOnDate: now.toISOString() };
  }
  return {};
}

export function applyPromotionFilters(
  hits: PromotionRecord[],
  intent: PromotionListIntent
): PromotionRecord[] {
  const statusFilter = intent.statusFilter ?? 'all';
  const classFilter = intent.classFilter ?? 'all';
  const archivedFilter = intent.archivedFilter ?? 'all';
  const customFilters = intent.customAttributeFilters ?? [];

  return hits.filter((p) => {
    const isEnabled = Boolean(p.enabled);
    const okStatus =
      statusFilter === 'all' ||
      (statusFilter === 'enabled' && isEnabled) ||
      (statusFilter === 'disabled' && !isEnabled);

    const okClass =
      classFilter === 'all' || String(p.promotionClass || '') === classFilter;

    const isArchived = Boolean(p.archived);
    const okArchived =
      archivedFilter === 'all' ||
      (archivedFilter === 'archived' && isArchived) ||
      (archivedFilter === 'not_archived' && !isArchived);

    const clauses: boolean[] = [];
    if (statusFilter !== 'all') clauses.push(okStatus);
    if (classFilter !== 'all') clauses.push(okClass);
    if (archivedFilter !== 'all') clauses.push(okArchived);
    if (intent.scheduleFilter && intent.scheduleFilter !== 'all') {
      const start = typeof p.startDate === 'string' ? p.startDate : undefined;
      const end = typeof p.endDate === 'string' ? p.endDate : undefined;
      clauses.push(promotionScheduleMatches(start, end, intent.scheduleFilter));
    }
    for (const filter of customFilters) clauses.push(matchesCustomFilter(p, filter));
    if ((intent.textSearch ?? '').trim()) clauses.push(matchesTextSearch(p, intent.textSearch ?? ''));
    if (!clauses.length) return true;
    return intent.match === 'or' ? clauses.some(Boolean) : clauses.every(Boolean);
  });
}

/**
 * Builds a SCAPI promotionsSearch query when filters map to known indexed fields.
 * Custom attributes (c_*) are applied via post-processing after fetch.
 */
export function buildScapiSearchQuery(intent: PromotionListIntent): Record<string, unknown> | null {
  const clauses: Record<string, unknown>[] = [];

  if (intent.statusFilter === 'enabled') {
    clauses.push({
      termQuery: { fields: ['enabled'], operator: 'is', values: [true] },
    });
  } else if (intent.statusFilter === 'disabled') {
    clauses.push({
      termQuery: { fields: ['enabled'], operator: 'is', values: [false] },
    });
  }

  if (intent.classFilter && intent.classFilter !== 'all') {
    clauses.push({
      termQuery: { fields: ['promotionClass'], operator: 'is', values: [intent.classFilter] },
    });
  }

  if (intent.archivedFilter === 'archived') {
    clauses.push({
      termQuery: { fields: ['archived'], operator: 'is', values: [true] },
    });
  } else if (intent.archivedFilter === 'not_archived') {
    clauses.push({
      termQuery: { fields: ['archived'], operator: 'is', values: [false] },
    });
  }

  if (clauses.length === 0) {
    return null;
  }

  if (clauses.length === 1) {
    return { query: clauses[0] };
  }

  return {
    query: {
      boolQuery: {
        must: clauses,
      },
    },
  };
}

function needsPostProcess(intent: PromotionListIntent): boolean {
  if (intent.textSearch?.trim()) return true;
  if ((intent.customAttributeFilters?.length ?? 0) > 0) return true;
  return false;
}

export async function searchAndFilterPromotions(
  intent: PromotionListIntent,
  cfg?: Partial<SfccRuntimeConfig>,
  traceCollector?: ScapiTraceCollector,
  catalogContext?: PromotionCatalogContext
): Promise<FilteredPromotionSearchResult> {
  const trace = traceCollector ?? new ScapiTraceCollector();

  if (intent.kind === 'inspect' && intent.promotionId?.trim()) {
    const inspectId = intent.promotionId.trim();
    if (catalogContext?.cache) {
      const cached = findPromotionInCache(catalogContext.cache, inspectId);
      if (cached) {
        recordCacheTrace(
          trace,
          catalogContext.cache,
          catalogContext.cacheSource ?? 'cache',
          catalogContext.cacheStorage ?? 'memory'
        );
        return {
          totalInSite: catalogContext.cache.total,
          returnedCount: 1,
          promotions: [cached],
          appliedVia: 'cache',
          scapiQueryUsed: false,
          dataSource: 'cache',
          scapiTrace: trace.calls,
          resolvedCustomFilters: intent.customAttributeFilters,
          cacheVersion: catalogContext.cache.version,
        };
      }
    }
    const promo = await getPromotionById(inspectId, cfg, { trace });
    return {
      totalInSite: 1,
      returnedCount: 1,
      promotions: [promo],
      appliedVia: 'post_process',
      scapiQueryUsed: false,
      dataSource: 'scapi',
      scapiTrace: trace.calls,
      resolvedCustomFilters: intent.customAttributeFilters,
    };
  }

  const hasCustomFilters = (intent.customAttributeFilters?.length ?? 0) > 0;
  const scapiQuery = hasCustomFilters ? null : buildScapiSearchQuery(intent);
  const postProcess = needsPostProcess(intent);

  let hits: PromotionRecord[];
  let totalInSite: number;
  let dataSource: FilteredPromotionSearchResult['dataSource'] = 'scapi';
  let appliedViaBase: FilteredPromotionSearchResult['appliedVia'] = 'post_process';
  let cacheVersion: string | undefined;

  if (catalogContext?.cache) {
    hits = catalogContext.cache.promotions;
    totalInSite = catalogContext.cache.total;
    dataSource = 'cache';
    appliedViaBase = 'cache';
    cacheVersion = catalogContext.cache.version;
    recordCacheTrace(
      trace,
      catalogContext.cache,
      catalogContext.cacheSource ?? 'cache',
      catalogContext.cacheStorage ?? 'memory'
    );
  } else {
    try {
      const searchResult = await searchPromotions(
        cfg,
        scapiQuery
          ? { query: scapiQuery.query as Record<string, unknown>, trace }
          : { trace }
      );
      hits = searchResult.hits;
      totalInSite = searchResult.total;
    } catch (scapiFilteredErr) {
      if (!scapiQuery) {
        throw scapiFilteredErr;
      }
      const fallback = await searchPromotions(cfg, { trace });
      hits = fallback.hits;
      totalInSite = fallback.total;
    }
  }

  let effectiveIntent = intent;
  let catalog = collectCustomAttributeCatalog(hits);
  if (hasCustomFilters && intent.customAttributeFilters) {
    let resolved = resolveCustomFiltersAgainstCatalog(hits, intent.customAttributeFilters);
    const needsProbe =
      resolved.some((f) => !f.resolvedKey || (f.resolvedScore ?? 0) < 55) &&
      catalog.length === 0 &&
      hits.length > 0;

    if (needsProbe && !catalogContext?.cache) {
      const probeId = String(hits[0].id ?? '').trim();
      if (probeId) {
        const probe = await getPromotionById(probeId, cfg, { trace });
        catalog = collectCustomAttributeCatalog([probe, ...hits.slice(0, 3)]);
        resolved = resolveCustomFiltersAgainstCatalog(
          [probe, ...hits],
          intent.customAttributeFilters
        );
      }
    } else if (resolved.some((f) => !f.resolvedKey || (f.resolvedScore ?? 0) < 55)) {
      catalog = collectCustomAttributeCatalog(hits);
      resolved = resolveCustomFiltersAgainstCatalog(hits, intent.customAttributeFilters);
    }

    effectiveIntent = {
      ...intent,
      customAttributeFilters: resolved,
      statusFilter: 'all',
    };
  }

  const filtered = applyPromotionFilters(hits, effectiveIntent);

  let appliedVia: FilteredPromotionSearchResult['appliedVia'] = appliedViaBase;
  if (dataSource !== 'cache') {
    if (scapiQuery && postProcess) {
      appliedVia = 'mixed';
    } else if (scapiQuery) {
      appliedVia = 'scapi_query';
    }
  }

  return {
    totalInSite,
    returnedCount: filtered.length,
    promotions: filtered,
    appliedVia,
    scapiQueryUsed: dataSource === 'cache' ? false : Boolean(scapiQuery),
    dataSource,
    scapiTrace: trace.calls,
    resolvedCustomFilters: effectiveIntent.customAttributeFilters,
    attributeCatalog: catalog,
    cacheVersion,
  };
}
