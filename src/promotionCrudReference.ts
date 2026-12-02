import { getAccessToken, SfccRuntimeConfig } from './auth';
import { PromotionClass, PromotionRecord, sanitizePromoId, UpsertPromotionInput } from './scapiClient';

/**
 * Salesforce Commerce Cloud SCAPI - Promotions (`pricing/promotions/v1`) CRUD Reference
 * Reference: https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=promotionsSearch
 *
 * Endpoints under:
 *   https://{shortCode}.api.commercecloud.salesforce.com/pricing/promotions/v1/organizations/{organizationId}
 *
 * 1. Search (promotionsSearch):
 *    POST /promotions?siteId={siteId}
 *    Body: { query: { matchAllQuery: {} }, limit?, offset?, select? }
 *
 * 2. Read / Get (getPromotion):
 *    GET /promotions/{id}?siteId={siteId}
 *
 * 3. Create / Update (putPromotion):
 *    PUT /promotions/{id}?siteId={siteId}
 *    Body: { name: { default }, promotionClass, enabled, exclusivity?, calloutMsg? }
 *
 * 4. Delete (deletePromotion):
 *    DELETE /promotions/{id}?siteId={siteId}
 */
export const SCAPI_PROMOTION_CRUD_SPEC = {
  apiFamily: 'pricing/promotions/v1',
  searchOperation: 'promotionsSearch',
  methods: {
    search: 'POST /organizations/{organizationId}/promotions?siteId={siteId}',
    get: 'GET /organizations/{organizationId}/promotions/{id}?siteId={siteId}',
    upsert: 'PUT /organizations/{organizationId}/promotions/{id}?siteId={siteId}',
    delete: 'DELETE /organizations/{organizationId}/promotions/{id}?siteId={siteId}',
  },
  requiredScope: 'sfcc.promotions.rw',
};

function buildPromotionsBaseUrl(cfg?: Partial<SfccRuntimeConfig>) {
  const shortCode = cfg?.shortCode || process.env.SFCC_SHORT_CODE || 'ezyxin0v';
  const orgId = cfg?.orgId || process.env.SFCC_ORG_ID || 'f_ecom_zzqw_001';
  const siteId = cfg?.siteId || process.env.SFCC_SITE_ID || 'RefArch';
  return {
    siteId,
    baseUrl: `https://${shortCode}.api.commercecloud.salesforce.com/pricing/promotions/v1/organizations/${orgId}`,
  };
}

// 1. SEARCH (promotionsSearch)
export async function crudSearchPromotions(
  options: { limit?: number; offset?: number } = {},
  cfg?: Partial<SfccRuntimeConfig>
): Promise<{ total: number; hits: PromotionRecord[] }> {
  const token = await getAccessToken(cfg);
  const { siteId, baseUrl } = buildPromotionsBaseUrl(cfg);
  const body: Record<string, unknown> = {
    query: { matchAllQuery: {} },
  };
  if (typeof options.limit === 'number') body.limit = options.limit;
  if (typeof options.offset === 'number') body.offset = options.offset;

  const res = await fetch(`${baseUrl}/promotions?siteId=${encodeURIComponent(siteId)}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`promotionsSearch failed (${res.status}): ${await res.text()}`);
  }
  const data = (await res.json()) as { total?: number; hits?: PromotionRecord[] };
  const hits = data.hits ?? [];
  return { total: data.total ?? hits.length, hits };
}

// 2. READ (getPromotion)
export async function crudGetPromotion(
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>
): Promise<PromotionRecord> {
  const token = await getAccessToken(cfg);
  const { siteId, baseUrl } = buildPromotionsBaseUrl(cfg);
  const id = sanitizePromoId(promotionId);

  const res = await fetch(
    `${baseUrl}/promotions/${encodeURIComponent(id)}?siteId=${encodeURIComponent(siteId)}`,
    {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!res.ok) {
    throw new Error(`getPromotion failed (${res.status}): ${await res.text()}`);
  }
  return (await res.json()) as PromotionRecord;
}

// 3. CREATE / UPDATE (putPromotion)
export async function crudPutPromotion(
  input: UpsertPromotionInput,
  cfg?: Partial<SfccRuntimeConfig>
): Promise<PromotionRecord> {
  const token = await getAccessToken(cfg);
  const { siteId: defaultSite, baseUrl } = buildPromotionsBaseUrl(cfg);
  const siteId = input.siteId || defaultSite;
  const id = sanitizePromoId(input.promotionId);

  const payload: Record<string, unknown> = {
    name: { default: input.name },
    enabled: Boolean(input.enabled),
    promotionClass: input.promotionClass as PromotionClass,
  };
  if (input.exclusivity) payload.exclusivity = input.exclusivity;
  if (input.calloutMsg) payload.calloutMsg = { default: input.calloutMsg };

  const res = await fetch(
    `${baseUrl}/promotions/${encodeURIComponent(id)}?siteId=${encodeURIComponent(siteId)}`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    }
  );

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`putPromotion failed (${res.status}): ${text}`);
  }
  return text ? (JSON.parse(text) as PromotionRecord) : ({ id, ...payload } as PromotionRecord);
}

// 4. DELETE (deletePromotion)
export async function crudDeletePromotion(
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>
): Promise<{ deleted: boolean; id: string }> {
  const token = await getAccessToken(cfg);
  const { siteId, baseUrl } = buildPromotionsBaseUrl(cfg);
  const id = sanitizePromoId(promotionId);

  const res = await fetch(
    `${baseUrl}/promotions/${encodeURIComponent(id)}?siteId=${encodeURIComponent(siteId)}`,
    {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!res.ok) {
    throw new Error(`deletePromotion failed (${res.status}): ${await res.text()}`);
  }
  return { deleted: true, id };
}