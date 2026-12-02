import { GoogleGenAI } from '@google/genai';
import { CustomAttributeFilter, PromotionListIntent } from './promotionFilter';

export const PROMOTION_INTENT_LLM_PROMPT = `
You translate natural-language requests about Salesforce B2C Commerce promotions into a strict JSON filter plan.
Data is loaded via SCAPI promotionsSearch on the server; you only output filters — never invent promotion rows.

Return ONLY valid JSON:
{
  "kind": "list" | "inspect" | "audit" | "count",
  "promotionId": string optional,
  "statusFilter": "all" | "enabled" | "disabled",
  "classFilter": "all" | "product" | "order" | "shipping",
  "archivedFilter": "all" | "archived" | "not_archived" optional,
  "textSearch": string optional — only for name/ID search, NOT custom attributes,
  "customAttributeFilters": [
    {
      "attribute": string — human or API name (promoTest, c_isPromoTest, promo type, etc.),
      "operator": "equals" | "not_equals" | "contains" | "exists" | "not_exists" | "true_only" | "false_only" | "false_or_unset" | "unset_only",
      "value": optional string | boolean | number — only for equals/contains/not_equals,
      "valueKind": optional "boolean" | "string" | "number"
    }
  ]
}

Custom attribute rules:
- Map labels to logical API names (e.g. "promo test" -> promoTest or c_isPromoTest).
- "is enabled" / "is on" on a CUSTOM field -> operator "true_only" (NOT promotion statusFilter).
- "is disabled" / "false" on a custom boolean -> operator "false_only" OR "false_or_unset" if user also means unset.
- "not configured", "not set", "missing", "no value", "unset" -> operator "unset_only" or "not_exists".
- "false or not configured" / "false or unset" -> ONE filter with operator "false_or_unset" — never put the whole phrase in "value".
- "how many" / "count" -> kind "count".
- Do NOT set statusFilter to enabled/disabled unless the user means the promotion's enabled flag (e.g. "active promotions", "disabled promos on site").
- Multiple customAttributeFilters are ANDed unless user clearly asks for OR (rare).

Examples:
User: "promotions where promo test is enabled"
-> customAttributeFilters: [{ "attribute": "promoTest", "operator": "true_only", "valueKind": "boolean" }], statusFilter: "all"

User: "promo test as false or not configured"
-> customAttributeFilters: [{ "attribute": "promoTest", "operator": "false_or_unset" }], statusFilter: "all"

User: "how many promotions have promo test not set"
-> kind: "count", customAttributeFilters: [{ "attribute": "promoTest", "operator": "unset_only" }]
`.trim();

const ALLOWED_OPERATORS = new Set<CustomAttributeFilter['operator']>([
  'equals',
  'not_equals',
  'contains',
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
  if (typeof filter.value !== 'string') return filter;
  const raw = filter.value.trim();
  if (!raw) return filter;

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
  parsed: PromotionListIntent & { kind?: string },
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

          return {
            ...filter,
            operator: filter.operator,
          };
        })
        .filter((f): f is CustomAttributeFilter => f !== null)
    : undefined;

  const hasCustom = (customAttributeFilters?.length ?? 0) > 0;

  return {
    kind: kind as PromotionListIntent['kind'],
    promotionId: parsed.promotionId,
    statusFilter: hasCustom ? 'all' : (parsed.statusFilter ?? 'all'),
    classFilter: parsed.classFilter ?? 'all',
    textSearch: hasCustom ? undefined : parsed.textSearch,
    archivedFilter: parsed.archivedFilter ?? 'all',
    customAttributeFilters,
    emphasis: kind === 'count' ? 'count' : parsed.emphasis,
  };
}

export async function parsePromotionIntentWithLlm(
  message: string,
  apiKey: string,
  model: string
): Promise<PromotionListIntent> {
  const ai = new GoogleGenAI({ apiKey });
  const response = await ai.models.generateContent({
    model,
    contents: [{ role: 'user', parts: [{ text: message }] }],
    config: {
      systemInstruction: PROMOTION_INTENT_LLM_PROMPT,
      responseMimeType: 'application/json',
    },
  });

  const raw = response.text?.trim() || '{}';
  const parsed = JSON.parse(raw) as PromotionListIntent & { kind?: string };
  return normalizeLlmPromotionIntent(parsed, message);
}