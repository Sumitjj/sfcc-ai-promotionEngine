import { CustomAttributeFilter } from './promotionFilter';
import { PromotionRecord } from './scapiClient';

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

export interface CatalogAttributeInfo {
  key: string;
  sampleValues: string[];
  promotionCount: number;
}

function compactKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/^c_/, '')
    .replace(/[^a-z0-9]/g, '');
}

function compactLabel(label: string): string {
  return String(label ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
}

export function collectCustomAttributeCatalog(
  hits: PromotionRecord[]
): CatalogAttributeInfo[] {
  const map = new Map<
    string,
    { sampleValues: Set<string>; promotionCount: number }
  >();

  for (const promo of hits) {
    const seenOnPromo = new Set<string>();
    for (const [key, value] of Object.entries(promo)) {
      if (STANDARD_PROMOTION_KEYS.has(key)) continue;
      if (value === undefined || value === null) continue;
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        const obj = value as Record<string, unknown>;
        if (!('default' in obj) && Object.keys(obj).length > 3) continue;
      }

      if (!map.has(key)) {
        map.set(key, { sampleValues: new Set(), promotionCount: 0 });
      }
      const entry = map.get(key)!;
      if (!seenOnPromo.has(key)) {
        entry.promotionCount += 1;
        seenOnPromo.add(key);
      }
      const sample = coerceSample(value);
      if (sample) entry.sampleValues.add(sample);
    }
  }

  return [...map.entries()]
    .map(([key, meta]) => ({
      key,
      sampleValues: [...meta.sampleValues].slice(0, 8),
      promotionCount: meta.promotionCount,
    }))
    .sort((a, b) => b.promotionCount - a.promotionCount);
}

function coerceSample(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value.slice(0, 80);
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj.default === 'string') return obj.default.slice(0, 80);
  }
  return '';
}

export function scoreAttributeKeyMatch(logicalName: string, apiKey: string): number {
  const label = compactLabel(logicalName);
  const key = compactKey(apiKey);
  if (!label || !key) return 0;
  if (label === key) return 100;
  if (key.endsWith(label) || label.endsWith(key)) return 92;
  if (key.includes(label) || label.includes(key)) return 85;

  const labelTokens = logicalName.toLowerCase().split(/[\s_-]+/).filter(Boolean);
  const keyTokens = apiKey
    .replace(/^c_/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);

  let overlap = 0;
  for (const t of labelTokens) {
    if (keyTokens.some((kt) => kt === t || kt.includes(t) || t.includes(kt))) {
      overlap += 1;
    }
  }
  if (overlap > 0 && overlap === labelTokens.length) return 75 + overlap;
  if (overlap > 0) return 55 + overlap * 5;

  return 0;
}

export interface ResolvedCustomFilter extends CustomAttributeFilter {
  resolvedKey?: string;
  resolvedScore?: number;
  catalogSampleValues?: string[];
}

const BOOL_TRUE = new Set(['enabled', 'enable', 'on', 'yes', 'true', 'active']);
const BOOL_FALSE = new Set(['disabled', 'disable', 'off', 'no', 'false', 'inactive']);

export function coerceFilterValueKind(
  rawValue: unknown
): { value: string | boolean | number; valueKind: 'boolean' | 'string' | 'number' } {
  if (typeof rawValue === 'boolean') {
    return { value: rawValue, valueKind: 'boolean' };
  }
  if (typeof rawValue === 'number') {
    return { value: rawValue, valueKind: 'number' };
  }
  const s = String(rawValue ?? '').trim().toLowerCase();
  if (BOOL_TRUE.has(s)) return { value: true, valueKind: 'boolean' };
  if (BOOL_FALSE.has(s)) return { value: false, valueKind: 'boolean' };
  return { value: String(rawValue ?? ''), valueKind: 'string' };
}

export function resolveCustomFiltersAgainstCatalog(
  hits: PromotionRecord[],
  filters: CustomAttributeFilter[] | undefined
): ResolvedCustomFilter[] {
  if (!filters?.length) return [];

  const catalog = collectCustomAttributeCatalog(hits);
  if (catalog.length === 0) {
    return filters.map((f) => {
      const coerced = coerceFilterValueKind(f.value);
      return { ...f, value: coerced.value, valueKind: coerced.valueKind };
    });
  }

  const semanticOperators = new Set([
    'exists',
    'not_exists',
    'unset_only',
    'false_or_unset',
    'true_only',
    'false_only',
  ]);

  return filters.map((filter) => {
    let best: CatalogAttributeInfo | undefined;
    let bestScore = 0;

    for (const item of catalog) {
      const score = scoreAttributeKeyMatch(filter.attribute, item.key);
      if (score > bestScore) {
        bestScore = score;
        best = item;
      }
    }

    const isSemantic = semanticOperators.has(filter.operator);
    const coerced = isSemantic
      ? { value: filter.value, valueKind: filter.valueKind }
      : coerceFilterValueKind(filter.value);

    const resolved: ResolvedCustomFilter = {
      ...filter,
      value: coerced.value as ResolvedCustomFilter['value'],
      valueKind: coerced.valueKind ?? filter.valueKind,
    };

    if (best && bestScore >= 55) {
      resolved.resolvedKey = best.key;
      resolved.resolvedScore = bestScore;
      resolved.catalogSampleValues = best.sampleValues;
    } else if (!resolved.resolvedKey) {
      const slug = filter.attribute.replace(/^c_/i, '');
      const camel = slug.charAt(0).toLowerCase() + slug.slice(1);
      const candidates = [
        `c_${camel}`,
        `c_is${slug.charAt(0).toUpperCase()}${slug.slice(1)}`,
        slug,
      ];
      for (const key of candidates) {
        const guessScore = scoreAttributeKeyMatch(filter.attribute, key);
        if (guessScore >= 75) {
          resolved.resolvedKey = key;
          resolved.resolvedScore = guessScore;
          break;
        }
      }
    }

    if (
      !isSemantic &&
      coerced.valueKind === 'string' &&
      typeof coerced.value === 'string' &&
      best
    ) {
      const valLower = coerced.value.toLowerCase();
      if (BOOL_TRUE.has(valLower) || BOOL_FALSE.has(valLower)) {
        resolved.value = BOOL_TRUE.has(valLower);
        resolved.valueKind = 'boolean';
      }
    }

    return resolved;
  });
}

export function filterHasWeakResolution(filters: ResolvedCustomFilter[]): boolean {
  return filters.some((f) => f.resolvedScore !== undefined && f.resolvedScore < 55);
}