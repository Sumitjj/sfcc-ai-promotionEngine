import type { PromotionRecord } from './scapiClient.js';

/** Fields added by this app — not part of SCAPI getPromotion / search hit payloads. */
export const PROMOTION_APP_ONLY_KEYS = new Set([
  'refined',
  'scapiTrace',
  'getPromotionCall',
  'scapiPromotion',
  '_dataSource',
  'discountSummary',
  'dataSource',
  'ok',
  'error',
  'status',
]);

export const SCAPI_GET_PROMOTION_REFERENCE =
  'https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=getPromotion';

export const SCAPI_GET_PROMOTION_DISCOUNT_RULE_REFERENCE =
  'https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=getPromotionDiscountRule';

export const SCAPI_SEARCH_PROMOTIONS_REFERENCE =
  'https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=searchPromotions';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Returns a JSON-safe promotion document matching SCAPI getPromotion / search hit shape
 * (custom attributes remain `c_*` keys on the root object).
 */
export function toScapiPromotionDocument(input: unknown): PromotionRecord {
  if (!isPlainObject(input)) {
    return { id: '' };
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (PROMOTION_APP_ONLY_KEYS.has(key) || key.startsWith('_')) continue;
    out[key] = value;
  }
  const id = String(out.id ?? '').trim();
  if (id) out.id = id;
  return out as PromotionRecord;
}

/** Top-level fields documented on getPromotion (for compact traces). */
const GET_PROMOTION_SUMMARY_KEYS = [
  'id',
  'name',
  'promotionClass',
  'enabled',
  'archived',
  'exclusivity',
  'assignmentInformation',
  'creationDate',
  'lastModified',
  'currencyCode',
  'disableGloballyExcluded',
  'searchable',
  'tags',
] as const;

export function summarizeGetPromotionBody(input: unknown): Record<string, unknown> {
  const doc = toScapiPromotionDocument(input);
  const summary: Record<string, unknown> = {
    _note: 'Compact trace; full getPromotion JSON is stored when includeFullBodies is enabled.',
    _reference: SCAPI_GET_PROMOTION_REFERENCE,
  };

  for (const key of GET_PROMOTION_SUMMARY_KEYS) {
    if (key in doc) summary[key] = (doc as Record<string, unknown>)[key];
  }

  for (const [key, value] of Object.entries(doc)) {
    if (key.startsWith('c_')) summary[key] = value;
  }

  return summary;
}

export function summarizePromotionSearchBody(data: unknown): Record<string, unknown> {
  if (!isPlainObject(data)) return { _reference: SCAPI_SEARCH_PROMOTIONS_REFERENCE };
  const hits = Array.isArray(data.hits) ? data.hits : [];
  return {
    _note: 'Compact trace; full searchPromotions JSON is stored when includeFullBodies is enabled.',
    _reference: SCAPI_SEARCH_PROMOTIONS_REFERENCE,
    total: data.total,
    limit: data.limit,
    offset: data.offset,
    hitCount: hits.length,
    sampleHitIds: hits.slice(0, 3).map((hit) => {
      if (!isPlainObject(hit)) return undefined;
      if (isPlainObject(hit.hit)) return hit.hit.id;
      return hit.id;
    }),
  };
}

export function buildGetPromotionRequestEnvelope(url: string, method: string): Record<string, unknown> {
  let siteId: string | undefined;
  try {
    siteId = new URL(url).searchParams.get('siteId') ?? undefined;
  } catch {
    siteId = undefined;
  }
  const discountRule = url.includes('/discount-rule');
  return {
    method,
    url,
    headers: { Authorization: 'Bearer [redacted]', Accept: 'application/json' },
    query: siteId ? { siteId } : {},
    body: null,
    _reference: discountRule ? SCAPI_GET_PROMOTION_DISCOUNT_RULE_REFERENCE : SCAPI_GET_PROMOTION_REFERENCE,
  };
}
