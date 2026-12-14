import { PromotionRecord } from './scapiClient.js';
import {
  attributeNameCandidates,
  CustomAttributeOperator,
  promotionScheduleMatches,
  ScheduleFilter,
} from './promotionFilter.js';
import {
  attributeTextRelation,
  collectCustomAttributeCatalog,
  collectPromotionFields,
  comparableAttributeText,
  isAttributeValueConfigured,
  scoreAttributeKeyMatch,
} from './promoAttributeCatalog.js';

export const TOOL_RESULT_LIMIT = 15;
export const NEAR_MATCH_LIMIT = 8;

export interface NormalizedPromotion {
  id: string;
  name: string;
  enabled?: boolean;
  startDate?: string;
  endDate?: string;
  campaignId?: string;
  promotionClass?: string;
  rank?: number;
  calloutMsg?: string;
  tags?: string[];
  customAttributes: Record<string, string | number | boolean | null>;
}

export interface CustomAttributeCriterion {
  key: string;
  resolvedKey?: string;
  operator: CustomAttributeOperator;
  value?: string | number | boolean;
  valueTo?: string;
}

export interface StructuredPromotionQuery {
  query?: string;
  enabled?: boolean;
  promotionClass?: string;
  customAttributes?: CustomAttributeCriterion[];
  archived?: boolean;
  activeOnDate?: string;
  schedule?: Exclude<ScheduleFilter, 'all'>;
  dateRange?: { start?: string; end?: string };
  match?: 'and' | 'or';
  sort?: { field: string; direction: 'asc' | 'desc' };
}

export interface PromotionQueryDecision {
  totalInCatalog: number;
  exactMatchCount: number;
  truncated: boolean;
  exactMatches: NormalizedPromotion[];
  nearMatches: NormalizedPromotion[];
  discoveredCustomAttributeKeys: string[];
  matchedAttributeKeys: string[];
  exactRecords: PromotionRecord[];
}

function flattenLocalized(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (!value || typeof value !== 'object') return '';
  const obj = value as Record<string, unknown>;
  if (typeof obj.default === 'string') return obj.default.trim();
  for (const entry of Object.values(obj)) {
    if (typeof entry === 'string' && entry.trim()) return entry.trim();
  }
  return '';
}

function flattenScalar(value: unknown): string | number | boolean | null {
  if (value == null) return null;
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    const parts = value.map((item) => flattenScalar(item)).filter((item) => item != null);
    return parts.length ? parts.map(String).join(', ') : null;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if ('default' in obj) return flattenScalar(obj.default);
    if (typeof obj.value === 'string' || typeof obj.value === 'number' || typeof obj.value === 'boolean') {
      return obj.value;
    }
  }
  return null;
}

function readCampaignId(raw: PromotionRecord): string | undefined {
  const assignment = raw.assignmentInformation;
  if (assignment && typeof assignment === 'object') {
    const row = assignment as Record<string, unknown>;
    const fromAssignment = row.campaignId;
    if (typeof fromAssignment === 'string' && fromAssignment.trim()) return fromAssignment.trim();
  }
  const direct = raw.campaignId ?? raw.campaign;
  if (typeof direct === 'string' && direct.trim()) return direct.trim();
  const campaigns = raw.campaigns;
  if (!Array.isArray(campaigns) || campaigns.length === 0) return undefined;
  const first = campaigns[0];
  if (typeof first === 'string') return first;
  if (first && typeof first === 'object') {
    const row = first as Record<string, unknown>;
    const id = row.campaignId ?? row.id;
    if (typeof id === 'string' && id.trim()) return id.trim();
  }
  return undefined;
}

function readTags(raw: PromotionRecord): string[] | undefined {
  const tags = raw.tags;
  if (!Array.isArray(tags)) return undefined;
  const values = tags
    .map((tag) => {
      if (typeof tag === 'string') return tag.trim();
      if (tag && typeof tag === 'object') {
        const row = tag as Record<string, unknown>;
        return String(row.id ?? row.tag ?? '').trim();
      }
      return '';
    })
    .filter(Boolean);
  return values.length ? values : undefined;
}

export function normalizePromotion(raw: PromotionRecord): NormalizedPromotion {
  const customAttributes: Record<string, string | number | boolean | null> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!key.startsWith('c_') || key.startsWith('_')) continue;
    customAttributes[key] = flattenScalar(value);
  }

  const rankRaw = raw.rank;
  const rank = typeof rankRaw === 'number' ? rankRaw : undefined;
  const startDate = typeof raw.startDate === 'string' ? raw.startDate : undefined;
  const endDate = typeof raw.endDate === 'string' ? raw.endDate : undefined;

  return {
    id: String(raw.id ?? ''),
    name: flattenLocalized(raw.name),
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : undefined,
    startDate,
    endDate,
    campaignId: readCampaignId(raw),
    promotionClass: raw.promotionClass ? String(raw.promotionClass) : undefined,
    rank,
    calloutMsg: flattenLocalized(raw.calloutMsg) || undefined,
    tags: readTags(raw),
    customAttributes,
  };
}

function lookupAttribute(
  fields: Record<string, string | number | boolean | null>,
  key: string,
  resolvedKey?: string
): { resolvedKey?: string; value?: string | number | boolean | null; score?: number } {
  if (resolvedKey) {
    if (resolvedKey in fields) {
      return { resolvedKey, value: fields[resolvedKey], score: 100 };
    }
    return { resolvedKey, value: undefined, score: 100 };
  }

  const candidates = attributeNameCandidates(key);
  const keys = Object.keys(fields);
  for (const candidate of candidates) {
    if (candidate in fields) {
      return { resolvedKey: candidate, value: fields[candidate], score: 100 };
    }
    const found = keys.find((existing) => existing.toLowerCase() === candidate.toLowerCase());
    if (found) return { resolvedKey: found, value: fields[found], score: 100 };
  }

  let bestKey = '';
  let bestScore = 0;
  for (const existing of keys) {
    const score = scoreAttributeKeyMatch(key, existing);
    if (score > bestScore) {
      bestScore = score;
      bestKey = existing;
    }
  }
  if (bestKey && bestScore >= 100) {
    return { resolvedKey: bestKey, value: fields[bestKey], score: bestScore };
  }
  return {};
}

function coerceBooleanish(value: string | number | boolean | null | undefined): boolean | undefined {
  if (typeof value === 'boolean') return value;
  const normalized = String(value ?? '').trim().toLowerCase();
  if (['true', 'yes', '1', 'enabled', 'on', 'active'].includes(normalized)) return true;
  if (['false', 'no', '0', 'disabled', 'off', 'inactive'].includes(normalized)) return false;
  return undefined;
}

function valuesEqual(actual: string | number | boolean | null | undefined, expected: string | number | boolean): boolean {
  if (typeof expected === 'boolean' || typeof actual === 'boolean') {
    const left = coerceBooleanish(actual);
    const right = coerceBooleanish(expected);
    if (left === undefined || right === undefined) return false;
    return left === right;
  }
  if (typeof expected === 'number' || typeof actual === 'number') {
    const left = Number(actual);
    const right = Number(expected);
    return Number.isFinite(left) && Number.isFinite(right) && left === right;
  }
  return comparableAttributeText(actual) === comparableAttributeText(expected) && comparableAttributeText(expected).length > 0;
}

function collectLeaves(value: unknown, out: Array<string | number | boolean>): void {
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectLeaves(item, out);
    return;
  }
  if (value && typeof value === 'object') {
    for (const entry of Object.values(value as Record<string, unknown>)) collectLeaves(entry, out);
  }
}

function valuesForField(
  fields: Record<string, string | number | boolean | null>,
  raw: PromotionRecord,
  key: string | undefined
): Array<string | number | boolean | null> {
  if (!key) return [];
  const values: Array<string | number | boolean | null> = [];
  if (key in fields) values.push(fields[key]);
  const leaves: Array<string | number | boolean> = [];
  collectLeaves(raw[key], leaves);
  for (const leaf of leaves) {
    if (!values.some((existing) => existing === leaf)) values.push(leaf);
  }
  return values;
}

function matchesCustomCriterion(
  fields: Record<string, string | number | boolean | null>,
  raw: PromotionRecord,
  criterion: CustomAttributeCriterion
): boolean {
  const found = lookupAttribute(fields, criterion.key, criterion.resolvedKey);
  const values = valuesForField(fields, raw, found.resolvedKey);
  const configured = values.some((value) => isAttributeValueConfigured(value));
  const flag = values.map((value) => coerceBooleanish(value)).find((value) => value !== undefined);

  switch (criterion.operator) {
    case 'exists':
      return configured;
    case 'not_exists':
    case 'unset_only':
      return !configured;
    case 'false_or_unset':
      return !configured || flag === false;
    case 'true_only':
      return configured && flag === true;
    case 'false_only':
      return configured && flag === false;
    case 'contains': {
      const needle = comparableAttributeText(criterion.value);
      return (
        configured &&
        needle.length > 0 &&
        values.some((value) => attributeTextRelation(criterion.value, value) !== null)
      );
    }
    case 'equals':
      return configured && criterion.value !== undefined && values.some((value) => valuesEqual(value, criterion.value as string | number | boolean));
    case 'not_equals':
      return configured && criterion.value !== undefined && values.every((value) => !valuesEqual(value, criterion.value as string | number | boolean));
    case 'not_contains': {
      const needle = comparableAttributeText(criterion.value);
      return configured && needle.length > 0 && values.every((value) => attributeTextRelation(criterion.value, value) === null);
    }
    case 'starts_with':
    case 'ends_with': {
      const needle = comparableAttributeText(criterion.value);
      const edge = criterion.operator === 'ends_with' ? 'ends_with' : 'starts_with';
      return configured && needle.length > 0 && values.some((value) => textEdge(value, needle, edge));
    }
    case 'before':
    case 'after':
    case 'between':
      return matchesDateValues(values, criterion.operator, criterion.value, criterion.valueTo);
    default: {
      const _exhaustive: never = criterion.operator;
      void _exhaustive;
      return false;
    }
  }
}

function textEdge(value: string | number | boolean | null, needle: string, operator: 'starts_with' | 'ends_with'): boolean {
  const haystack = comparableAttributeText(value);
  if (operator === 'starts_with') return haystack.startsWith(needle);
  return haystack.endsWith(needle);
}

function matchesDateValues(
  values: Array<string | number | boolean | null>,
  operator: 'before' | 'after' | 'between',
  startValue: string | number | boolean | undefined,
  endValue: string | undefined
): boolean {
  const start = Date.parse(String(startValue ?? ''));
  const end = Date.parse(String(endValue ?? ''));
  const times = values
    .map((value) => Date.parse(String(value ?? '')))
    .filter((time) => !Number.isNaN(time));
  if (Number.isNaN(start) || !times.length) return false;
  if (operator === 'before') return times.some((time) => time < start);
  if (operator === 'after') return times.some((time) => time > start);
  return !Number.isNaN(end) && times.some((time) => time >= start && time <= end);
}

function withinSchedule(promo: NormalizedPromotion, query: StructuredPromotionQuery): boolean {
  const point = query.activeOnDate ? Date.parse(query.activeOnDate) : NaN;
  const rangeStart = query.dateRange?.start ? Date.parse(query.dateRange.start) : NaN;
  const rangeEnd = query.dateRange?.end ? Date.parse(query.dateRange.end) : NaN;
  const promoStart = promo.startDate ? Date.parse(promo.startDate) : NaN;
  const promoEnd = promo.endDate ? Date.parse(promo.endDate) : NaN;

  if (!Number.isNaN(point)) {
    if (!Number.isNaN(promoStart) && point < promoStart) return false;
    if (!Number.isNaN(promoEnd) && point > promoEnd) return false;
  }
  if (!Number.isNaN(rangeStart) && !Number.isNaN(promoEnd) && promoEnd < rangeStart) return false;
  if (!Number.isNaN(rangeEnd) && !Number.isNaN(promoStart) && promoStart > rangeEnd) return false;
  return true;
}

function matchesExact(
  promo: NormalizedPromotion,
  raw: PromotionRecord,
  fields: Record<string, string | number | boolean | null>,
  query: StructuredPromotionQuery
): boolean {
  const clauses: boolean[] = [];
  if (typeof query.enabled === 'boolean') clauses.push(promo.enabled === query.enabled);
  if (typeof query.archived === 'boolean') clauses.push(Boolean(raw.archived) === query.archived);
  if (query.promotionClass && query.promotionClass.toLowerCase() !== 'all') {
    clauses.push(String(promo.promotionClass || '').toLowerCase() === query.promotionClass.toLowerCase());
  }
  if (query.schedule) {
    const point = query.activeOnDate ? Date.parse(query.activeOnDate) : Date.now();
    clauses.push(
      promotionScheduleMatches(promo.startDate, promo.endDate, query.schedule, Number.isNaN(point) ? Date.now() : point)
    );
  } else if (query.activeOnDate || query.dateRange?.start || query.dateRange?.end) {
    clauses.push(withinSchedule(promo, query));
  }
  for (const criterion of query.customAttributes ?? []) {
    clauses.push(matchesCustomCriterion(fields, raw, criterion));
  }
  const text = (query.query || '').trim().toLowerCase();
  if (text) clauses.push(searchableBlob(promo).includes(text));
  if (!clauses.length) return true;
  return query.match === 'or' ? clauses.some(Boolean) : clauses.every(Boolean);
}

function compareSortValues(left: unknown, right: unknown): number {
  const leftTime = Date.parse(String(left ?? ''));
  const rightTime = Date.parse(String(right ?? ''));
  if (!Number.isNaN(leftTime) && !Number.isNaN(rightTime) && String(left).includes('-')) return leftTime - rightTime;
  const leftNumber = Number(left);
  const rightNumber = Number(right);
  if (String(left ?? '').trim() !== '' && Number.isFinite(leftNumber) && Number.isFinite(rightNumber)) {
    return leftNumber - rightNumber;
  }
  return String(left ?? '').localeCompare(String(right ?? ''), undefined, { sensitivity: 'base' });
}

function searchableBlob(promo: NormalizedPromotion): string {
  const custom = Object.entries(promo.customAttributes)
    .map(([key, value]) => `${key} ${value ?? ''}`)
    .join(' ');
  return [promo.id, promo.name, promo.campaignId, promo.calloutMsg, ...(promo.tags ?? []), custom]
    .join(' ')
    .toLowerCase();
}

function nearScore(promo: NormalizedPromotion, query: StructuredPromotionQuery): number {
  const tokens = (query.query || '')
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((token) => token.length > 1);
  const hints = [
    ...tokens,
    ...(query.customAttributes ?? []).map((item) => item.key.toLowerCase().replace(/^c_/, '')),
    ...(query.customAttributes ?? []).map((item) => String(item.value ?? '').toLowerCase()).filter(Boolean),
  ];
  if (!hints.length) return 0;
  const blob = searchableBlob(promo);
  const keys = Object.keys(promo.customAttributes).join(' ').toLowerCase();
  let score = 0;
  for (const hint of hints) {
    if (promo.id.toLowerCase().includes(hint)) score += 4;
    if (promo.name.toLowerCase().includes(hint)) score += 3;
    if ((promo.campaignId || '').toLowerCase().includes(hint)) score += 2;
    if (keys.includes(hint)) score += 2;
    if (blob.includes(hint)) score += 1;
  }
  return score;
}

function toPublic(promo: NormalizedPromotion): NormalizedPromotion {
  return {
    id: promo.id,
    name: promo.name,
    enabled: promo.enabled,
    startDate: promo.startDate,
    endDate: promo.endDate,
    campaignId: promo.campaignId,
    promotionClass: promo.promotionClass,
    rank: promo.rank,
    calloutMsg: promo.calloutMsg,
    tags: promo.tags,
    customAttributes: promo.customAttributes,
  };
}

function bindAttributeCriteria(
  records: PromotionRecord[],
  criteria: CustomAttributeCriterion[] | undefined
): CustomAttributeCriterion[] {
  if (!criteria?.length) return [];
  const catalog = collectCustomAttributeCatalog(records);
  return criteria.map((criterion) => {
    if (criterion.resolvedKey) return criterion;
    let bestKey = '';
    let bestScore = 0;
    for (const item of catalog) {
      const score = scoreAttributeKeyMatch(criterion.key, item.key);
      if (score > bestScore) {
        bestScore = score;
        bestKey = item.key;
      }
    }
    if (bestKey && bestScore >= 100) {
      return { ...criterion, resolvedKey: bestKey };
    }
    return criterion;
  });
}

export function queryPromotions(
  records: PromotionRecord[],
  query: StructuredPromotionQuery
): PromotionQueryDecision {
  const boundQuery: StructuredPromotionQuery = {
    ...query,
    customAttributes: bindAttributeCriteria(records, query.customAttributes),
  };
  const paired = records.map((record) => ({
    record,
    normalized: normalizePromotion(record),
    fields: collectPromotionFields(record),
  }));
  const keys = new Set<string>();
  for (const row of paired) {
    Object.keys(row.fields).forEach((key) => keys.add(key));
  }

  const exact = paired.filter((row) => matchesExact(row.normalized, row.record, row.fields, boundQuery));
  if (boundQuery.sort?.field) {
    const direction = boundQuery.sort.direction === 'desc' ? -1 : 1;
    const field = boundQuery.sort.field;
    exact.sort((left, right) => direction * compareSortValues(left.fields[field] ?? left.record[field], right.fields[field] ?? right.record[field]));
  }
  const exactIds = new Set(exact.map((row) => row.normalized.id));
  const near =
    exact.length === 0
      ? paired
          .map((row) => ({ ...row, score: nearScore(row.normalized, boundQuery) }))
          .filter((row) => row.score > 0 && !exactIds.has(row.normalized.id))
          .sort((a, b) => b.score - a.score)
          .slice(0, NEAR_MATCH_LIMIT)
      : [];

  const matchedKeys = new Set<string>();
  for (const criterion of boundQuery.customAttributes ?? []) {
    for (const row of paired) {
      const found = lookupAttribute(row.fields, criterion.key, criterion.resolvedKey);
      if (found.resolvedKey && (found.score ?? 0) >= 100) matchedKeys.add(found.resolvedKey);
    }
  }

  return {
    totalInCatalog: records.length,
    exactMatchCount: exact.length,
    truncated: exact.length > TOOL_RESULT_LIMIT,
    exactMatches: exact.slice(0, TOOL_RESULT_LIMIT).map((row) => toPublic(row.normalized)),
    nearMatches: near.map((row) => toPublic(row.normalized)),
    discoveredCustomAttributeKeys: [...keys].sort().slice(0, 40),
    matchedAttributeKeys: [...matchedKeys],
    exactRecords: exact.map((row) => row.record),
  };
}

export function describeQueryDecision(decision: PromotionQueryDecision): string {
  if (decision.exactMatchCount === 0 && decision.nearMatches.length > 0) {
    const hints = decision.nearMatches
      .slice(0, 5)
      .map((promo) => `\`${promo.id}\` (${promo.name || 'no name'})`)
      .join(', ');
    return `No exact matches. Closest promotions: ${hints}. Ask the user to confirm before treating these as results.`;
  }
  if (decision.exactMatchCount === 0) {
    return 'No exact matches. Do not invent promotions. If a custom attribute was uncertain, use discoveredCustomAttributeKeys and ask the user which key they meant.';
  }
  const truncated = decision.truncated
    ? ` Showing ${decision.exactMatches.length} of ${decision.exactMatchCount}.`
    : '';
  return `${decision.exactMatchCount} exact match(es).${truncated} Cite only these IDs.`;
}
