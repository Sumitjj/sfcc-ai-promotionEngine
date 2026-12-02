import { getAccessToken, SfccRuntimeConfig } from './auth';
import { ScapiTraceCollector, summarizeScapiResponse } from './scapiTrace';

export type PromotionClass = 'product' | 'order' | 'shipping';
export type PromotionExclusivity = 'no' | 'class' | 'global';

export interface LocalizedText {
  default?: string;
  [locale: string]: string | undefined;
}

export interface PromotionRecord {
  id: string;
  name?: LocalizedText | string;
  promotionClass?: PromotionClass;
  enabled?: boolean;
  searchable?: boolean;
  archived?: boolean;
  exclusivity?: PromotionExclusivity;
  calloutMsg?: LocalizedText | string;
  currency?: string;
  discountSummary?: string;
  [key: string]: unknown;
}

export interface UpsertPromotionInput {
  promotionId: string;
  name: string;
  promotionClass: PromotionClass;
  enabled: boolean;
  searchable?: boolean;
  archived?: boolean;
  exclusivity?: PromotionExclusivity;
  calloutMsg?: string;
  discountNote?: string;
  siteId?: string;
}

export interface SearchPromotionsResult {
  total: number;
  hits: PromotionRecord[];
}

export interface SearchPromotionsOptions {
  query?: Record<string, unknown>;
  select?: string[];
  trace?: ScapiTraceCollector;
}

export interface GetPromotionOptions {
  trace?: ScapiTraceCollector;
}

function getBase(cfg?: Partial<SfccRuntimeConfig>) {
  const shortCode = (cfg?.shortCode || process.env.SFCC_SHORT_CODE || 'ezyxin0v').trim();
  const orgId = (cfg?.orgId || process.env.SFCC_ORG_ID || 'f_ecom_zzqw_001').trim();
  const siteId = (cfg?.siteId || process.env.SFCC_SITE_ID || 'RefArch').trim();
  return {
    shortCode,
    orgId,
    siteId,
    baseUrl: `https://${shortCode}.api.commercecloud.salesforce.com/pricing/promotions/v1/organizations/${orgId}`,
  };
}

export function sanitizePromoId(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9_$-]/g, '_');
}

function normalizePromotionClass(raw: unknown): PromotionClass {
  const val = String(raw ?? 'product').trim().toLowerCase();
  if (val === 'order' || val === 'shipping' || val === 'product') {
    return val;
  }
  return 'product';
}

function normalizeExclusivity(raw: unknown): PromotionExclusivity | undefined {
  const val = String(raw ?? '').trim().toLowerCase();
  if (val === 'no' || val === 'class' || val === 'global') {
    return val;
  }
  return undefined;
}

function unwrapHit(item: unknown): PromotionRecord | null {
  if (!item || typeof item !== 'object') return null;
  const obj = item as Record<string, unknown>;
  if (obj.hit && typeof obj.hit === 'object') {
    return obj.hit as PromotionRecord;
  }
  return item as PromotionRecord;
}

export async function searchPromotions(
  cfg?: Partial<SfccRuntimeConfig>,
  options?: SearchPromotionsOptions
): Promise<SearchPromotionsResult> {
  const token = await getAccessToken(cfg);
  const { baseUrl, siteId } = getBase(cfg);

  const allHits: PromotionRecord[] = [];
  const limit = 50;
  let offset = 0;
  let total = 0;

  const rootQuery = options?.query ?? { matchAllQuery: {} };
  const select = options?.select;

  while (true) {
    const body: Record<string, unknown> = {
      query: rootQuery,
      limit,
      offset,
    };
    if (select?.length) {
      body.select = select;
    }

    const url = `${baseUrl}/promotions?siteId=${encodeURIComponent(siteId)}`;
    const started = Date.now();
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });

    const errText = res.ok ? '' : await res.text();
    let data: { total?: number; hits?: unknown[] } = {};
    if (res.ok) {
      data = (await res.json()) as { total?: number; hits?: unknown[] };
    }

    options?.trace?.add({
      label: `promotionsSearch (offset ${offset})`,
      method: 'POST',
      url,
      requestBody: body,
      status: res.status,
      ok: res.ok,
      durationMs: Date.now() - started,
      responseBody: res.ok ? summarizeScapiResponse('POST', url, data) : undefined,
      error: res.ok ? undefined : errText,
    });

    if (!res.ok) {
      throw new Error(`SCAPI promotionsSearch failed (${res.status}): ${errText}`);
    }
    if (typeof data.total === 'number') {
      total = data.total;
    }

    const pageHits = (Array.isArray(data.hits) ? data.hits : [])
      .map(unwrapHit)
      .filter((p): p is PromotionRecord => p !== null);

    allHits.push(...pageHits);
    offset += pageHits.length;

    if (pageHits.length === 0 || (total > 0 && allHits.length >= total)) {
      break;
    }
  }

  return {
    total: total > 0 ? total : allHits.length,
    hits: allHits,
  };
}

export interface PromotionSearchMeta {
  total: number;
  hits: PromotionRecord[];
}

/**
 * Fetches catalog total + promotion rows for version comparison before reuse.
 */
export async function fetchPromotionSearchMeta(
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<PromotionSearchMeta> {
  const result = await searchPromotions(cfg, trace ? { trace } : undefined);
  return { total: result.total, hits: result.hits };
}

export async function getPromotionById(
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  options?: GetPromotionOptions
): Promise<PromotionRecord> {
  const cleanId = String(promotionId ?? '').trim();
  if (!cleanId) {
    throw new Error('promotionId is required.');
  }

  const token = await getAccessToken(cfg);
  const { baseUrl, siteId } = getBase(cfg);

  const url = `${baseUrl}/promotions/${encodeURIComponent(cleanId)}?siteId=${encodeURIComponent(siteId)}`;
  const started = Date.now();
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  const errText = res.ok ? '' : await res.text();
  let parsed: PromotionRecord | undefined;
  if (res.ok) {
    parsed = (await res.json()) as PromotionRecord;
  }

  options?.trace?.add({
    label: `getPromotion ${cleanId}`,
    method: 'GET',
    url,
    status: res.status,
    ok: res.ok,
    durationMs: Date.now() - started,
    responseBody: res.ok && parsed ? summarizeScapiResponse('GET', url, parsed) : undefined,
    error: res.ok ? undefined : errText,
  });

  if (!res.ok) {
    throw new Error(`SCAPI getPromotion failed (${res.status}): ${errText}`);
  }

  return parsed as PromotionRecord;
}

/**
 * Salesforce SCAPI createPromotion (PUT /organizations/{organizationId}/promotions/{id})
 * Reference: https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=createPromotion
 */
export async function upsertPromotion(
  input: UpsertPromotionInput,
  cfg?: Partial<SfccRuntimeConfig>
): Promise<PromotionRecord> {
  const token = await getAccessToken(cfg);
  const { baseUrl, siteId: defaultSite } = getBase(cfg);
  const siteId = (input.siteId || defaultSite).trim();

  const rawId = String(input.promotionId ?? '').trim();
  if (!rawId) {
    throw new Error('promotionId is required.');
  }
  const id = sanitizePromoId(rawId);

  const cleanName = String(input.name ?? '').trim();
  if (!cleanName) {
    throw new Error('Promotion name is required.');
  }

  const promotionClass = normalizePromotionClass(input.promotionClass);
  const exclusivity = normalizeExclusivity(input.exclusivity);

  const calloutText =
    String(input.calloutMsg ?? '').trim() || String(input.discountNote ?? '').trim();

  const payload: Record<string, unknown> = {
    name: { default: cleanName },
    promotionClass,
    enabled: Boolean(input.enabled),
  };

  if (typeof input.searchable === 'boolean') {
    payload.searchable = input.searchable;
  }
  if (typeof input.archived === 'boolean') {
    payload.archived = input.archived;
  }
  if (exclusivity) {
    payload.exclusivity = exclusivity;
  }
  if (calloutText) {
    payload.calloutMsg = { default: calloutText };
  }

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
    throw new Error(`SCAPI createPromotion (PUT) failed (${res.status}): ${text}`);
  }

  if (!text) {
    return {
      id,
      name: { default: cleanName },
      promotionClass,
      enabled: Boolean(input.enabled),
      searchable: input.searchable,
      archived: input.archived,
      exclusivity,
      calloutMsg: calloutText ? { default: calloutText } : undefined,
      discountSummary: input.discountNote?.trim() || undefined,
    };
  }

  const parsed = JSON.parse(text) as PromotionRecord;
  return {
    ...parsed,
    id: String(parsed.id || id),
    discountSummary: input.discountNote?.trim() || undefined,
  };
}

export async function deletePromotion(
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>
): Promise<{ deleted: boolean; id: string }> {
  const cleanId = String(promotionId ?? '').trim();
  if (!cleanId) {
    throw new Error('promotionId is required.');
  }

  const token = await getAccessToken(cfg);
  const { baseUrl, siteId } = getBase(cfg);

  const res = await fetch(
    `${baseUrl}/promotions/${encodeURIComponent(cleanId)}?siteId=${encodeURIComponent(siteId)}`,
    {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`SCAPI deletePromotion (DELETE) failed (${res.status}): ${errText}`);
  }

  return { deleted: true, id: cleanId };
}