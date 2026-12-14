import { PromotionListIntent, queryScheduleFields } from './promotionFilter.js';
import {
  attributeTextRelation,
  AttributeTextRelation,
  collectPromotionFields,
  isAttributeValueConfigured,
} from './promoAttributeCatalog.js';
import { queryPromotions } from './promoQueryEngine.js';
import { PromotionRecord } from './scapiClient.js';

export interface FieldProfile {
  key: string;
  valueType: 'boolean' | 'number' | 'multi' | 'enum' | 'text';
  configuredCount: number;
  promotionCount: number;
  distinctValues: string[];
  distinctCount: number;
}

export interface ClauseAudit {
  label: string;
  count: number;
  of: number;
  band?: AttributeTextRelation;
}

const BOOLISH = /^(true|false|yes|no|0|1|on|off)$/i;

function leaves(promo: PromotionRecord, key: string, flattened: string | number | boolean | null): string[] {
  const raw = promo[key];
  if (Array.isArray(raw)) {
    const parts: string[] = [];
    for (const item of raw) {
      if (typeof item === 'string' && item.trim()) parts.push(item.trim());
      else if (typeof item === 'number' || typeof item === 'boolean') parts.push(String(item));
    }
    if (parts.length) return parts;
  }
  if (typeof flattened === 'string' && flattened.trim()) return [flattened.trim()];
  if (typeof flattened === 'number' || typeof flattened === 'boolean') return [String(flattened)];
  return [];
}

export function buildFieldProfiles(promotions: PromotionRecord[]): FieldProfile[] {
  const map = new Map<string, { values: Set<string>; configured: number; multi: boolean; booleanLike: boolean; numeric: boolean }>();

  for (const promo of promotions) {
    const fields = collectPromotionFields(promo);
    for (const [key, value] of Object.entries(fields)) {
      if (!isAttributeValueConfigured(value) && typeof value !== 'boolean' && typeof value !== 'number') continue;
      if (!map.has(key)) {
        map.set(key, { values: new Set(), configured: 0, multi: false, booleanLike: true, numeric: true });
      }
      const entry = map.get(key)!;
      entry.configured += 1;
      if (Array.isArray(promo[key])) entry.multi = true;
      for (const leaf of leaves(promo, key, value)) {
        entry.values.add(leaf.length > 80 ? leaf.slice(0, 80) : leaf);
        if (!BOOLISH.test(leaf)) entry.booleanLike = false;
        if (!/^-?\d+(\.\d+)?$/.test(leaf)) entry.numeric = false;
      }
    }
  }

  return [...map.entries()]
    .map(([key, meta]) => {
      const distinct = [...meta.values].sort((a, b) => a.length - b.length || a.localeCompare(b));
      let valueType: FieldProfile['valueType'] = 'text';
      if (meta.multi) valueType = 'multi';
      else if (meta.booleanLike && distinct.length > 0) valueType = 'boolean';
      else if (meta.numeric && distinct.length > 0) valueType = 'number';
      else if (distinct.length > 0 && distinct.length <= 24) valueType = 'enum';
      return {
        key,
        valueType,
        configuredCount: meta.configured,
        promotionCount: promotions.length,
        distinctValues: valueType === 'text' ? [] : distinct.slice(0, 24),
        distinctCount: distinct.length,
      };
    })
    .sort((a, b) => b.configuredCount - a.configuredCount);
}

export function formatFieldProfilesForPrompt(profiles: FieldProfile[]): string {
  return profiles
    .slice(0, 40)
    .map((profile) => {
      const values =
        profile.distinctValues.length > 0 ? ` values=${profile.distinctValues.join(' | ')}` : '';
      return `${profile.key} type=${profile.valueType} configured=${profile.configuredCount}/${profile.promotionCount} distinct=${profile.distinctCount}${values}`;
    })
    .join('\n');
}

function clauseLabel(filter: NonNullable<PromotionListIntent['customAttributeFilters']>[number]): string {
  const key = filter.resolvedKey || filter.attribute;
  if (filter.value === undefined || filter.value === '') return `${key} ${filter.operator}`;
  return `${key} ${filter.operator} ${String(filter.value)}`;
}

function bandForFilter(
  filter: NonNullable<PromotionListIntent['customAttributeFilters']>[number],
  records: PromotionRecord[]
): AttributeTextRelation | undefined {
  if (
    filter.operator === 'starts_with' ||
    filter.operator === 'ends_with' ||
    filter.operator === 'not_equals' ||
    filter.operator === 'not_contains' ||
    filter.operator === 'before' ||
    filter.operator === 'after' ||
    filter.operator === 'between'
  ) {
    return undefined;
  }
  if (filter.value === undefined || filter.value === '') return undefined;
  const key = filter.resolvedKey;
  if (!key) return undefined;
  let best: AttributeTextRelation | undefined;
  const rank: Record<AttributeTextRelation, number> = { exact: 3, contains: 2, overlap: 1 };
  for (const promo of records) {
    const fields = collectPromotionFields(promo);
    const raw = promo[key];
    const candidates = Array.isArray(raw) ? [fields[key], ...raw] : [fields[key]];
    for (const candidate of candidates) {
      const relation = attributeTextRelation(filter.value, candidate);
      if (!relation) continue;
      if (!best || rank[relation] > rank[best]) best = relation;
    }
  }
  return best;
}

/** Count each clause against the promotions that already passed the earlier clauses. */
export function auditQueryClauses(
  records: PromotionRecord[],
  intent: PromotionListIntent
): { audits: ClauseAudit[]; records: PromotionRecord[] } {
  const audits: ClauseAudit[] = [];
  let current = records;
  const orMode = intent.match === 'or';

  const push = (label: string, next: PromotionRecord[], band?: AttributeTextRelation) => {
    audits.push({ label, count: next.length, of: orMode ? records.length : current.length, band });
    if (!orMode) current = next;
  };

  if (intent.statusFilter === 'enabled' || intent.statusFilter === 'disabled') {
    const next = queryPromotions(current, { enabled: intent.statusFilter === 'enabled' }).exactRecords;
    push(`status ${intent.statusFilter}`, next);
  }
  if (intent.scheduleFilter && intent.scheduleFilter !== 'all') {
    const next = queryPromotions(current, queryScheduleFields(intent.scheduleFilter)).exactRecords;
    push(`schedule ${intent.scheduleFilter}`, next);
  }
  if (intent.classFilter && intent.classFilter !== 'all') {
    const next = queryPromotions(current, { promotionClass: intent.classFilter }).exactRecords;
    push(`class ${intent.classFilter}`, next);
  }
  if (intent.archivedFilter === 'archived' || intent.archivedFilter === 'not_archived') {
    const next = queryPromotions(current, { archived: intent.archivedFilter === 'archived' }).exactRecords;
    push(intent.archivedFilter === 'archived' ? 'archived' : 'not archived', next);
  }
  if (intent.textSearch) {
    const next = queryPromotions(current, { query: intent.textSearch }).exactRecords;
    push(`name or id contains ${intent.textSearch}`, next, 'contains');
  }
  for (const filter of intent.customAttributeFilters ?? []) {
    const next = queryPromotions(current, {
      customAttributes: [
        {
          key: filter.attribute,
          resolvedKey: filter.resolvedKey,
          operator: filter.operator,
          value: filter.value,
          valueTo: filter.valueTo,
        },
      ],
    }).exactRecords;
    push(clauseLabel(filter), next, bandForFilter(filter, next));
  }

  return { audits, records: current };
}
