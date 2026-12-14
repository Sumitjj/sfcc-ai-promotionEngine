import { CustomAttributeFilter, PromotionListIntent } from './promotionFilter.js';
import { isolateUserText } from './llm/guardrails.js';
import { promotionIntentSchema, intentResponseSchema, PromotionIntentPayload } from './llm/intentSchema.js';
import { generateContent, LlmTask } from './llm/llmClient.js';
import { FieldProfile, formatFieldProfilesForPrompt } from './promoFieldProfile.js';

import { loadIntentPrompt } from './training/loadPrompt.js';
import { SYSTEM_FIELD_IDS } from './training/merchant-language.js';

const ALLOWED_OPERATORS = new Set<CustomAttributeFilter['operator']>([
  'equals',
  'not_equals',
  'contains',
  'not_contains',
  'starts_with',
  'ends_with',
  'before',
  'after',
  'between',
  'exists',
  'not_exists',
  'true_only',
  'false_only',
  'false_or_unset',
  'unset_only',
]);

function coerceOperator(raw: string): CustomAttributeFilter['operator'] {
  const o = String(raw ?? 'equals').trim().toLowerCase();
  const map: Record<string, CustomAttributeFilter['operator']> = {
    not_configured: 'unset_only',
    missing: 'unset_only',
    is_unset: 'unset_only',
    unset: 'unset_only',
    not_set: 'unset_only',
    true: 'true_only',
    false: 'false_only',
    enabled: 'true_only',
    disabled: 'false_only',
  };
  if (map[o]) return map[o];
  if (ALLOWED_OPERATORS.has(o as CustomAttributeFilter['operator'])) {
    return o as CustomAttributeFilter['operator'];
  }
  return 'equals';
}

function phraseImpliesFalseOrUnset(value: string): boolean {
  const v = value.toLowerCase();
  return (
    /false/.test(v) &&
    /(not\s+configured|not\s+set|unset|missing|unconfigured)/.test(v)
  );
}

function phraseImpliesUnsetOnly(value: string): boolean {
  const v = value.toLowerCase();
  return /(not\s+configured|not\s+set|unset|missing|unconfigured|no\s+value)/.test(v) && !/\bfalse\b/.test(v);
}

function repairFilterFromLiteralValue(filter: CustomAttributeFilter): CustomAttributeFilter {
  if (
    filter.operator === 'contains' ||
    filter.operator === 'not_contains' ||
    filter.operator === 'not_equals' ||
    filter.operator === 'starts_with' ||
    filter.operator === 'ends_with' ||
    filter.operator === 'before' ||
    filter.operator === 'after' ||
    filter.operator === 'between'
  ) {
    return filter;
  }
  if (typeof filter.value !== 'string') return filter;
  const raw = filter.value.trim();
  if (!raw) return filter;

  if (/^(configured|set|defined|present)$/i.test(raw)) {
    return { ...filter, operator: 'exists', value: undefined, valueKind: undefined };
  }
  if (phraseImpliesFalseOrUnset(raw)) {
    return {
      ...filter,
      operator: 'false_or_unset',
      value: undefined,
      valueKind: 'boolean',
    };
  }
  if (phraseImpliesUnsetOnly(raw)) {
    return {
      ...filter,
      operator: 'unset_only',
      value: undefined,
    };
  }
  if (/^(true|yes|on|enabled)$/i.test(raw)) {
    return { ...filter, operator: 'true_only', value: true, valueKind: 'boolean' };
  }
  if (/^(false|no|off|disabled)$/i.test(raw)) {
    return { ...filter, operator: 'false_only', value: false, valueKind: 'boolean' };
  }
  return filter;
}

export function normalizeLlmPromotionIntent(
  parsed: PromotionIntentPayload,
  userMessage: string
): PromotionListIntent {
  let kind = parsed.kind;
  if (kind === 'count' || /\bhow\s+many\b/i.test(userMessage)) {
    kind = 'count';
  }
  if (kind !== 'list' && kind !== 'inspect' && kind !== 'audit' && kind !== 'count') {
    kind = 'list';
  }

  const customAttributeFilters = Array.isArray(parsed.customAttributeFilters)
    ? parsed.customAttributeFilters
        .map((f) => {
          if (!f || typeof f !== 'object') return null;
          const row = f as CustomAttributeFilter & { operator?: string };
          const attribute = String(row.attribute ?? '').trim();
          if (!attribute) return null;

          let operator = coerceOperator(String(row.operator ?? 'equals'));
          let value = row.value;
          let valueKind = row.valueKind;

          let filter: CustomAttributeFilter = {
            attribute,
            operator,
            value,
            valueKind,
          };

          filter = repairFilterFromLiteralValue(filter);
          if (operator === 'equals' && filter.operator !== 'equals') {
            operator = filter.operator;
          }

          const next: CustomAttributeFilter = { ...filter, operator: filter.operator };
          if (typeof row.valueTo === 'string') next.valueTo = row.valueTo;
          return next;
        })
        .filter((f): f is CustomAttributeFilter => f !== null)
    : undefined;

  const scheduleFilter = parsed.scheduleFilter;
  const schedule =
    scheduleFilter === 'active_now' || scheduleFilter === 'upcoming' || scheduleFilter === 'expired' || scheduleFilter === 'all'
      ? scheduleFilter
      : 'all';

  return {
    kind: kind as PromotionListIntent['kind'],
    promotionId: parsed.promotionId,
    statusFilter: parsed.statusFilter ?? 'all',
    scheduleFilter: schedule,
    classFilter: parsed.classFilter ?? 'all',
    textSearch: parsed.textSearch,
    archivedFilter: parsed.archivedFilter ?? 'all',
    customAttributeFilters,
    emphasis: kind === 'count' ? 'count' : parsed.emphasis,
    match: parsed.match === 'or' ? 'or' : 'and',
    sort: parsed.sort?.field
      ? { field: parsed.sort.field, direction: parsed.sort.direction === 'desc' ? 'desc' : 'asc' }
      : undefined,
  };
}

export function allowedAttributeIds(profiles: FieldProfile[]): string[] {
  const ids = new Set<string>(SYSTEM_FIELD_IDS);
  for (const profile of profiles) {
    if (profile.key) ids.add(profile.key);
  }
  return [...ids].slice(0, 80);
}

export function shouldRetryIntent(unresolvedCount: number, usedReasoning: boolean): boolean {
  return unresolvedCount > 0 && !usedReasoning;
}

function compactIntent(intent: PromotionListIntent): Record<string, unknown> {
  return {
    kind: intent.kind,
    statusFilter: intent.statusFilter,
    scheduleFilter: intent.scheduleFilter,
    classFilter: intent.classFilter,
    archivedFilter: intent.archivedFilter,
    textSearch: intent.textSearch,
    match: intent.match,
    sort: intent.sort,
    customAttributeFilters: (intent.customAttributeFilters ?? []).map((filter) => ({
      attribute: filter.resolvedKey || filter.attribute,
      operator: filter.operator,
      value: filter.value,
      valueTo: filter.valueTo,
    })),
  };
}

export async function parsePromotionIntentWithLlm(
  message: string,
  profiles: FieldProfile[],
  task: LlmTask,
  context?: {
    lastIntent?: PromotionListIntent | null;
    recentTurns?: { role: string; text: string }[];
    unbound?: string[];
  }
): Promise<PromotionListIntent> {
  const fieldIds = allowedAttributeIds(profiles);
  const catalogNote = profiles.length
    ? `\n\nVerified fields from the loaded SCAPI promotions:\n${formatFieldProfilesForPrompt(profiles)}`
    : '';
  const prior = context?.lastIntent
    ? `\n\nPrevious resolved plan:\n${JSON.stringify(compactIntent(context.lastIntent))}`
    : '';
  const recent = context?.recentTurns?.length
    ? `\n\nRecent conversation:\n${context.recentTurns
        .slice(-2)
        .map((turn) => `${turn.role}: ${turn.text.slice(0, 400)}`)
        .join('\n')}`
    : '';
  const unbound = context?.unbound?.length
    ? `\n\nThe previous plan could not bind these phrases to a verified field: ${context.unbound.join(', ')}. Use only an allowed attribute id.`
    : '';
  const allowed = fieldIds.length ? `\n\nAllowed attribute ids: ${fieldIds.join(', ')}` : '';
  const response = await generateContent({
    task,
    operation: task === 'reasoning' ? 'promotion_intent_retry' : 'promotion_intent',
    systemInstruction: loadIntentPrompt(),
    contents: [{ role: 'user', parts: [{ text: `${isolateUserText(message)}${prior}${recent}${unbound}${catalogNote}${allowed}` }] }],
    responseMimeType: 'application/json',
    responseSchema: intentResponseSchema(fieldIds),
    temperature: 0,
  });

  const raw = response.text?.trim() || '{}';
  const parsed = promotionIntentSchema.parse(JSON.parse(raw));
  return normalizeLlmPromotionIntent(parsed, message);
}