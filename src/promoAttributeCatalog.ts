import { CustomAttributeFilter } from './promotionFilter.js';
import { PromotionRecord } from './scapiClient.js';

const SKIP_INDEX_KEYS = new Set(['hit']);

const ATTRIBUTE_PHRASE_NOISE = new Set([
  'a',
  'an',
  'the',
  'attribute',
  'attributes',
  'value',
  'values',
  'field',
  'fields',
  'property',
  'properties',
  'custom',
  'system',
  'configured',
  'configuration',
  'set',
  'flag',
  'of',
  'for',
]);

export interface CatalogAttributeInfo {
  key: string;
  sampleValues: string[];
  promotionCount: number;
}

function collectText(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed) out.push(trimmed);
    return;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    out.push(String(value));
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const obj = value as Record<string, unknown>;
  if (typeof obj.markup === 'string' || typeof obj.source === 'string') {
    collectText(obj.markup ?? obj.source, out);
    return;
  }
  if ('default' in obj) collectText(obj.default, out);
  for (const [key, entry] of Object.entries(obj)) {
    if (key === 'default') continue;
    collectText(entry, out);
  }
}

export type AttributeTextRelation = 'exact' | 'contains' | 'overlap';

/** Compare attribute text without case, dashes, or markup. */
export function comparableAttributeText(value: unknown): string {
  return String(value ?? '')
    .replace(/<[^>]+>/g, ' ')
    .toLowerCase()
    .replace(/[–—−-]/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Exact text, a contained phrase, or two or more shared words. */
export function attributeTextRelation(expected: unknown, actual: unknown): AttributeTextRelation | null {
  const needle = comparableAttributeText(expected);
  const haystack = comparableAttributeText(actual);
  if (!needle || !haystack) return null;
  if (haystack === needle) return 'exact';
  if (haystack.includes(needle)) return 'contains';
  const tokens = needle.split(' ').filter((token) => token.length >= 3);
  if (tokens.length >= 2 && tokens.every((token) => haystack.includes(token))) return 'overlap';
  return null;
}

function sampleLeaves(value: unknown): string[] {
  const texts: string[] = [];
  collectText(value, texts);
  const unique: string[] = [];
  for (const text of texts) {
    const clean = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (!clean || unique.includes(clean)) continue;
    unique.push(clean.length > 80 ? clean.slice(0, 80) : clean);
  }
  return unique;
}

function flattenLocalized(value: unknown): string {
  const texts: string[] = [];
  collectText(value, texts);
  return texts[0] ?? '';
}

export function isAttributeValueConfigured(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number' || typeof value === 'boolean') return true;
  return false;
}

/** Scalar system + custom fields actually present on a promotion document. */
export function collectPromotionFields(
  promo: PromotionRecord
): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(promo)) {
    if (SKIP_INDEX_KEYS.has(key) || key.startsWith('_')) continue;
    if (key === 'assignmentInformation' && value && typeof value === 'object' && !Array.isArray(value)) {
      const row = value as Record<string, unknown>;
      if (typeof row.campaignId === 'string' && row.campaignId.trim()) out.campaignId = row.campaignId.trim();
      if (typeof row.enabled === 'boolean') out.assignmentEnabled = row.enabled;
      if (typeof row.scheduleType === 'string' && row.scheduleType.trim()) out.scheduleType = row.scheduleType.trim();
      continue;
    }
    if (Array.isArray(value)) {
      const parts = value
        .map((item) => (typeof item === 'string' ? item.trim() : flattenLocalized(item)))
        .filter(Boolean);
      if (parts.length) out[key] = parts.join(', ');
      continue;
    }
    if (value && typeof value === 'object') {
      const text = flattenLocalized(value);
      if (text) out[key] = text;
      continue;
    }
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = value;
    }
  }
  return out;
}

function compactKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/^c_/, '')
    .replace(/[^a-z0-9]/g, '');
}

/** Drop words like "attribute" / "configured" so "promo test attribute value" matches promoTest. */
export function normalizeAttributePhrase(logicalName: string): string {
  const tokens = String(logicalName ?? '')
    .split(/[\s_-]+/)
    .map((token) => token.replace(/[^a-zA-Z0-9]/g, ''))
    .filter((token) => token && !ATTRIBUTE_PHRASE_NOISE.has(token.toLowerCase()));
  return tokens.join(' ');
}

function compactLabel(label: string): string {
  return compactKey(label);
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
    for (const [key, value] of Object.entries(collectPromotionFields(promo))) {
      if (!isAttributeValueConfigured(value) && typeof value !== 'boolean' && typeof value !== 'number') {
        continue;
      }
      if (!map.has(key)) {
        map.set(key, { sampleValues: new Set(), promotionCount: 0 });
      }
      const entry = map.get(key)!;
      if (!seenOnPromo.has(key)) {
        entry.promotionCount += 1;
        seenOnPromo.add(key);
      }
      const source = Object.prototype.hasOwnProperty.call(promo, key) ? promo[key] : value;
      const leaves = sampleLeaves(source);
      const samples = leaves.length ? leaves : [coerceSample(value)].filter(Boolean);
      for (const sample of samples) entry.sampleValues.add(sample);
    }
  }

  return [...map.entries()]
    .map(([key, meta]) => ({
      key,
      sampleValues: [...meta.sampleValues].sort((a, b) => a.length - b.length).slice(0, 12),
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

function attributeTokensOverlap(left: string, right: string): boolean {
  if (left === right) return true;
  const shorter = left.length <= right.length ? left : right;
  const longer = shorter === left ? right : left;
  if (shorter.length >= 3 && longer.startsWith(shorter) && shorter.length / longer.length >= 0.4) {
    return true;
  }
  if (shorter.length < 4 || shorter.length / longer.length < 0.5) return false;
  return longer.includes(shorter);
}

function inclusionScore(left: string, right: string, score: number): number {
  const shorter = Math.min(left.length, right.length);
  const longer = Math.max(left.length, right.length);
  if (shorter < 4 || shorter / longer < 0.5) return 0;
  return score;
}

export type AttributeMatchBand = 'exact' | 'related' | 'similar' | 'unresolved';

export function attributeMatchBand(score: number | undefined): AttributeMatchBand {
  if (score == null || score < 55) return 'unresolved';
  if (score >= 100) return 'exact';
  if (score >= 85) return 'related';
  return 'similar';
}

export function scoreAttributeKeyMatch(logicalName: string, apiKey: string): number {
  const phrase = normalizeAttributePhrase(logicalName) || String(logicalName ?? '').trim();
  const label = compactLabel(phrase);
  const key = compactKey(apiKey);
  if (!label || !key) return 0;
  if (label === key) return 100;
  if (key.endsWith(label) || label.endsWith(key)) {
    const ends = inclusionScore(label, key, 92);
    if (ends) return ends;
  }
  if (key.includes(label) || label.includes(key)) {
    const contains = inclusionScore(label, key, 85);
    if (contains) return contains;
  }

  const labelTokens = phrase.toLowerCase().split(/[\s_-]+/).filter((token) => token.length > 1);
  const keyTokens = apiKey
    .replace(/^c_/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[\s_-]+/)
    .filter(Boolean);

  let overlap = 0;
  for (const t of labelTokens) {
    if (keyTokens.some((kt) => attributeTokensOverlap(t, kt))) {
      overlap += 1;
    }
  }
  if (overlap > 0 && overlap === labelTokens.length) {
    const strong = labelTokens.length >= 2 || (labelTokens[0]?.length ?? 0) >= 4;
    return strong ? 88 : 75 + overlap;
  }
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
    const keepLiteral =
      filter.operator === 'contains' ||
      filter.operator === 'not_contains' ||
      filter.operator === 'equals' ||
      filter.operator === 'not_equals' ||
      filter.operator === 'starts_with' ||
      filter.operator === 'ends_with' ||
      filter.operator === 'before' ||
      filter.operator === 'after' ||
      filter.operator === 'between';
    const coerced = isSemantic || keepLiteral
      ? { value: filter.value, valueKind: filter.valueKind }
      : coerceFilterValueKind(filter.value);

    const resolved: ResolvedCustomFilter = {
      ...filter,
      value: coerced.value as ResolvedCustomFilter['value'],
      valueKind: coerced.valueKind ?? filter.valueKind,
    };

    if (best && bestScore >= 70) {
      resolved.resolvedKey = best.key;
      resolved.resolvedScore = bestScore;
      resolved.catalogSampleValues = best.sampleValues;
    }

    return resolved;
  });
}

export interface AttributeValueExample {
  id: string;
  name: string;
  value: string;
}

export interface AttributeConfirmationOption {
  id: string;
  attributeKey: string;
  operator: 'equals' | 'contains';
  value: string | number | boolean;
  score: number;
  band: AttributeMatchBand;
  promotionCount: number;
  promotions: AttributeValueExample[];
}

function comparableText(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  return comparableAttributeText(value);
}

function promotionLabel(fields: Record<string, string | number | boolean | null>, id: string): string {
  const name = fields.name;
  return typeof name === 'string' && name.trim() ? name.trim() : id;
}

/**
 * Promotions whose stored field value matches the requested value.
 * Grouped by attribute id so the user can confirm the field before filtering.
 */
export function findAttributeValueCandidates(
  hits: PromotionRecord[],
  phrase: string,
  expected: string | number | boolean,
  operator: 'equals' | 'contains'
): AttributeConfirmationOption[] {
  const expectedText = comparableText(expected).toLowerCase();
  if (!expectedText) return [];

  const groups = new Map<string, AttributeValueExample[]>();
  const seen = new Map<string, Set<string>>();

  const accept = (actual: unknown): boolean => {
    const text = comparableText(actual).toLowerCase();
    if (!text) return false;
    if (operator === 'contains') return text.includes(expectedText);
    return text === expectedText;
  };

  for (const promo of hits) {
    const fields = collectPromotionFields(promo);
    const id = String(fields.id ?? promo.id ?? '').trim();
    if (!id) continue;
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'name') continue;
      const rawValue = promo[key];
      const candidates = Array.isArray(rawValue) ? [value, ...rawValue] : [value];
      if (!candidates.some((candidate) => accept(candidate))) continue;
      if (!groups.has(key)) {
        groups.set(key, []);
        seen.set(key, new Set());
      }
      if (seen.get(key)!.has(id)) continue;
      seen.get(key)!.add(id);
      groups.get(key)!.push({
        id,
        name: promotionLabel(fields, id),
        value: comparableText(value),
      });
    }
  }

  return [...groups.entries()]
    .map(([attributeKey, promotions], index) => {
      const score = scoreAttributeKeyMatch(phrase, attributeKey);
      return {
        id: String(index + 1),
        attributeKey,
        operator,
        value: expected,
        score,
        band: score >= 55 ? attributeMatchBand(score) : 'unresolved',
        promotionCount: promotions.length,
        promotions,
      };
    })
    .sort((a, b) => b.score - a.score || b.promotionCount - a.promotionCount)
    .slice(0, 4)
    .map((option, index) => ({ ...option, id: String(index + 1) }));
}

export type FieldBindingConfidence = 'exact' | 'related' | 'ambiguous' | 'unresolved';

/** Decide whether a phrase is safe to bind to a field from the loaded promotions. */
export function fieldBindingConfidence(
  filter: ResolvedCustomFilter,
  catalog: CatalogAttributeInfo[]
): FieldBindingConfidence {
  const ranked = rankAttributeMatches(filter.attribute, catalog, 3);
  const best = ranked[0];
  const second = ranked[1];
  if (!best || best.score < 55) return 'unresolved';
  if (best.score >= 100) return 'exact';
  if (
    (filter.operator === 'exists' || filter.operator === 'not_exists' || filter.operator === 'unset_only') &&
    best.score >= 85
  ) {
    return 'related';
  }
  const unique = !second || second.score < 70 || best.score - second.score >= 15;
  if (unique && best.score >= 85) return 'related';
  if (filter.value !== undefined && filter.value !== '') return 'ambiguous';
  if (unique && best.score >= 70) return 'related';
  return 'unresolved';
}

export function rankAttributeMatches(
  logicalName: string,
  catalog: CatalogAttributeInfo[],
  limit = 5
): { key: string; score: number; band: AttributeMatchBand; promotionCount: number }[] {
  return catalog
    .map((item) => {
      const score = scoreAttributeKeyMatch(logicalName, item.key);
      return {
        key: item.key,
        score,
        band: attributeMatchBand(score),
        promotionCount: item.promotionCount,
      };
    })
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score || b.promotionCount - a.promotionCount)
    .slice(0, limit);
}
