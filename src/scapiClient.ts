import { getAccessToken, SfccRuntimeConfig } from './auth.js';
import { externalFetch } from './httpError.js';
import { toScapiPromotionDocument } from './scapiPromotionDocument.js';
import { ScapiTraceCollector, bodyForScapiTrace } from './scapiTrace.js';

export type PromotionClass = 'product' | 'order' | 'shipping';
export type PromotionExclusivity = 'no' | 'class' | 'global';

export interface MarkupText {
  source?: string;
  markup?: string;
}

export interface LocalizedText {
  default?: string;
  [locale: string]: string | undefined;
}

export interface LocalizedMarkup {
  default?: MarkupText;
  [locale: string]: MarkupText | undefined;
}

export interface PromotionAssignmentInformation {
  active?: boolean;
  enabled?: boolean;
  campaignId?: string;
  scheduleType?: string;
  schedule?: Record<string, unknown>;
  activeCampaignAssignments?: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface PromotionRecord {
  id: string;
  name?: LocalizedText | string;
  promotionClass?: PromotionClass;
  enabled?: boolean;
  searchable?: boolean;
  archived?: boolean;
  exclusivity?: PromotionExclusivity;
  calloutMsg?: LocalizedText | LocalizedMarkup | string;
  currency?: string;
  currencyCode?: string;
  creationDate?: string;
  lastModified?: string;
  disableGloballyExcluded?: boolean;
  assignmentInformation?: PromotionAssignmentInformation;
  tags?: unknown[];
  /** App-only UI helper — not returned by SCAPI getPromotion. */
  discountSummary?: string;
  [key: string]: unknown;
}

export interface UpsertPromotionInput {
  promotionId: string;
  name: LocalizedText | string;
  promotionClass: PromotionClass;
  enabled: boolean;
  searchable?: boolean;
  archived?: boolean;
  exclusivity?: PromotionExclusivity;
  calloutMsg?: LocalizedText | LocalizedMarkup | string;
  discountNote?: string;
  siteId?: string;
  disableGloballyExcluded?: boolean;
  tags?: string[];
  customAttributes?: Record<string, string | number | boolean>;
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

export interface MutationPromotionOptions {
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
  const trace = options?.trace;
  const token = await getAccessToken(cfg, trace);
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
    const res = await externalFetch(url, {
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
      responseBody: res.ok ? bodyForScapiTrace(trace, 'POST', url, data) : undefined,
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

/**
 * getPromotionDiscountRule response.
 * https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=getPromotionDiscountRule
 */
export interface PromotionDiscountRuleDocument {
  promotionRule?: Record<string, unknown>;
  qualifyingProducts?: Record<string, unknown>;
  discountedProducts?: Record<string, unknown>;
  excludedProducts?: Record<string, unknown>;
  paymentMethodQualifiers?: { methodIds?: string[] };
  [key: string]: unknown;
}

export interface PromotionDiscountRuleResult {
  ok: boolean;
  status: number;
  body?: PromotionDiscountRuleDocument;
  error?: string;
}

/**
 * GET /promotions/{id}/discount-rule?siteId={siteId}
 * https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=getPromotionDiscountRule
 */
export async function getPromotionDiscountRule(
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  options?: GetPromotionOptions
): Promise<PromotionDiscountRuleResult> {
  const cleanId = String(promotionId ?? '').trim();
  if (!cleanId) {
    throw new Error('promotionId is required.');
  }

  const trace = options?.trace;
  const token = await getAccessToken(cfg, trace);
  const { baseUrl, siteId } = getBase(cfg);
  const url = `${baseUrl}/promotions/${promotionId}/discount-rule?siteId=${siteId}`;
  const started = Date.now();
  const res = await externalFetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });

  const text = await res.text();
  let parsed: PromotionDiscountRuleDocument | undefined;
  if (text) {
    try {
      parsed = JSON.parse(text) as PromotionDiscountRuleDocument;
    } catch {
      parsed = undefined;
    }
  }

  trace?.add({
    label: `getPromotionDiscountRule ${cleanId}`,
    method: 'GET',
    url,
    status: res.status,
    ok: res.ok,
    durationMs: Date.now() - started,
    responseBody: res.ok ? bodyForScapiTrace(trace, 'GET', url, parsed ?? {}) : undefined,
    error: res.ok ? undefined : text,
  });

  if (!res.ok) {
    return { ok: false, status: res.status, error: text || `HTTP ${res.status}` };
  }
  return { ok: true, status: res.status, body: parsed ?? {} };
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

  const trace = options?.trace;
  const token = await getAccessToken(cfg, trace);
  const { baseUrl, siteId } = getBase(cfg);

  const url = `${baseUrl}/promotions/${encodeURIComponent(cleanId)}?siteId=${encodeURIComponent(siteId)}`;
  const started = Date.now();
  const res = await externalFetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  const errText = res.ok ? '' : await res.text();
  let parsed: PromotionRecord | undefined;
  if (res.ok) {
    parsed = toScapiPromotionDocument((await res.json()) as PromotionRecord);
  }

  const scapiBody = parsed ?? undefined;
  options?.trace?.add({
    label: `getPromotion ${cleanId}`,
    method: 'GET',
    url,
    status: res.status,
    ok: res.ok,
    durationMs: Date.now() - started,
    responseBody:
      res.ok && scapiBody ? bodyForScapiTrace(trace, 'GET', url, scapiBody) : undefined,
    error: res.ok ? undefined : errText,
  });

  if (!res.ok) {
    throw new Error(`SCAPI getPromotion failed (${res.status}): ${errText}`);
  }

  return scapiBody as PromotionRecord;
}

function asLocalized(value: LocalizedText | string | undefined): LocalizedText | undefined {
  if (typeof value === 'string') {
    const text = value.trim();
    return text ? { default: text } : undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const out: LocalizedText = {};
  for (const [locale, text] of Object.entries(value)) {
    if (typeof text === 'string') out[locale] = text;
  }
  return Object.keys(out).length ? out : undefined;
}

function asCalloutMarkup(
  value: LocalizedText | LocalizedMarkup | string | undefined
): LocalizedMarkup | undefined {
  if (typeof value === 'string') {
    const source = value.trim();
    return source ? { default: { source } } : undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  const out: LocalizedMarkup = {};
  for (const [locale, entry] of Object.entries(value)) {
    if (typeof entry === 'string') {
      const source = entry.trim();
      if (source) out[locale] = { source };
      continue;
    }
    if (!entry || typeof entry !== 'object') continue;
    const source = typeof entry.source === 'string' ? entry.source.trim() : '';
    const markup = typeof entry.markup === 'string' ? entry.markup.trim() : '';
    const text = source || markup;
    if (text) out[locale] = { source: text };
  }
  return Object.keys(out).length ? out : undefined;
}

function defaultLocaleText(value: LocalizedText | undefined): string {
  if (!value) return '';
  const preferred = value.default?.trim();
  if (preferred) return preferred;
  const first = Object.values(value).find((text) => typeof text === 'string' && text.trim());
  return typeof first === 'string' ? first.trim() : '';
}

/**
 * Salesforce SCAPI createPromotion (PUT /organizations/{organizationId}/promotions/{id})
 * Reference: https://developer.salesforce.com/docs/commerce/commerce-api/references/promotions?meta=createPromotion
 */
export async function upsertPromotion(
  input: UpsertPromotionInput,
  cfg?: Partial<SfccRuntimeConfig>,
  options?: MutationPromotionOptions
): Promise<PromotionRecord> {
  const trace = options?.trace;
  const token = await getAccessToken(cfg, trace);
  const { baseUrl, siteId: defaultSite } = getBase(cfg);
  const siteId = defaultSite;

  const rawId = String(input.promotionId ?? '').trim();
  if (!rawId) {
    throw new Error('promotionId is required.');
  }
  const id = sanitizePromoId(rawId);

  const cleanName = asLocalized(input.name);
  const nameText = defaultLocaleText(cleanName);
  if (!nameText) {
    throw new Error('Promotion name is required.');
  }

  const promotionClass = normalizePromotionClass(input.promotionClass);
  const exclusivity = normalizeExclusivity(input.exclusivity);
  const callout = asCalloutMarkup(input.calloutMsg) || asCalloutMarkup(input.discountNote);

  const payload: Record<string, unknown> = {
    name: cleanName,
    promotionClass,
    enabled: Boolean(input.enabled),
  };

  if (typeof input.searchable === 'boolean') payload.searchable = input.searchable;
  if (typeof input.archived === 'boolean') payload.archived = input.archived;
  if (typeof input.disableGloballyExcluded === 'boolean') {
    payload.disableGloballyExcluded = input.disableGloballyExcluded;
  }
  if (exclusivity) payload.exclusivity = exclusivity;
  if (callout) payload.calloutMsg = callout;
  if (Array.isArray(input.tags)) payload.tags = input.tags;
  if (input.customAttributes) {
    for (const [key, value] of Object.entries(input.customAttributes)) {
      if (!key.startsWith('c_')) continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
        payload[key] = value;
      }
    }
  }

  const url = `${baseUrl}/promotions/${encodeURIComponent(id)}?siteId=${encodeURIComponent(siteId)}`;
  const started = Date.now();
  const res = await externalFetch(url, {
    method: 'PUT',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  let parsedBody: unknown;
  if (text) {
    try {
      parsedBody = JSON.parse(text);
    } catch {
      parsedBody = text;
    }
  }

  trace?.add({
    label: `upsertPromotion ${id}`,
    method: 'PUT',
    url,
    requestBody: payload,
    status: res.status,
    ok: res.ok,
    durationMs: Date.now() - started,
    responseBody: res.ok
      ? bodyForScapiTrace(trace, 'PUT', url, parsedBody ?? { _note: 'Empty response body' })
      : undefined,
    error: res.ok ? undefined : text,
  });

  if (!res.ok) {
    throw new Error(`SCAPI createPromotion (PUT) failed (${res.status}): ${text}`);
  }

  if (!text) {
    return {
      id,
      name: cleanName,
      promotionClass,
      enabled: Boolean(input.enabled),
      searchable: input.searchable,
      archived: input.archived,
      exclusivity,
      calloutMsg: callout,
    };
  }

  const parsed = parsedBody as PromotionRecord;
  return {
    ...parsed,
    id: String(parsed.id || id),
  };
}

export async function deletePromotion(
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  options?: MutationPromotionOptions
): Promise<{ deleted: boolean; id: string }> {
  const cleanId = String(promotionId ?? '').trim();
  if (!cleanId) {
    throw new Error('promotionId is required.');
  }

  const trace = options?.trace;
  const token = await getAccessToken(cfg, trace);
  const { baseUrl, siteId } = getBase(cfg);

  const url = `${baseUrl}/promotions/${encodeURIComponent(cleanId)}?siteId=${encodeURIComponent(siteId)}`;
  const started = Date.now();
  const res = await externalFetch(url, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`,
    },
  });

  const errText = res.ok ? '' : await res.text();
  const successBody = res.ok ? await res.text() : '';
  let parsedBody: unknown = successBody;
  if (successBody) {
    try {
      parsedBody = JSON.parse(successBody);
    } catch {
      parsedBody = successBody;
    }
  } else if (res.ok) {
    parsedBody = { deleted: true, id: cleanId };
  }

  trace?.add({
    label: `deletePromotion ${cleanId}`,
    method: 'DELETE',
    url,
    status: res.status,
    ok: res.ok,
    durationMs: Date.now() - started,
    responseBody: res.ok ? bodyForScapiTrace(trace, 'DELETE', url, parsedBody) : undefined,
    error: res.ok ? undefined : errText,
  });

  if (!res.ok) {
    throw new Error(`SCAPI deletePromotion (DELETE) failed (${res.status}): ${errText}`);
  }

  return { deleted: true, id: cleanId };
}