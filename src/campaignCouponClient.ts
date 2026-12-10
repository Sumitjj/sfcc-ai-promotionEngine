import { getAccessToken, SfccRuntimeConfig } from './auth.js';
import { externalFetch } from './httpError.js';
import { PromotionRecord } from './scapiClient.js';
import { ScapiTraceCollector, bodyForScapiTrace } from './scapiTrace.js';

export interface CampaignDocument {
  campaignId?: string;
  description?: string;
  enabled?: boolean;
  startDate?: string;
  endDate?: string;
  coupons?: string[];
  customerGroups?: string[];
  sourceCodeGroups?: string[];
  creationDate?: string;
  lastModified?: string;
  [key: string]: unknown;
}

export interface CampaignAssignment {
  campaignId?: string;
  promotionId?: string;
  rank?: number;
  enabled?: boolean;
  schedule?: Record<string, unknown>;
  coupons?: string[];
  customerGroups?: string[];
  sourceCodeGroups?: string[];
  couponsBased?: boolean;
  customerGroupsBased?: boolean;
  sourceCodeBased?: boolean;
  requiredQualifier?: string;
  [key: string]: unknown;
}

export interface CouponDocument {
  couponId?: string;
  description?: string;
  enabled?: boolean;
  type?: string;
  singleCode?: string;
  totalCodesCount?: number;
  exportedCodeCount?: number;
  redemptionCount?: number;
  redemptionLimits?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface CustomerGroupDocument {
  id: string;
  description?: string;
  type?: string;
  memberCount?: number;
  rule?: { description?: string };
  creationDate?: string;
  lastModified?: string;
  inDeletion?: boolean;
  /** True when the campaign has no group, so SFCC qualifies every customer. */
  implicitDefault?: boolean;
  [key: string]: unknown;
}

export interface CommercialContext {
  campaignId?: string;
  campaign?: CampaignDocument;
  campaignError?: string;
  assignment?: CampaignAssignment;
  assignmentError?: string;
  assignments?: CampaignAssignment[];
  assignmentsError?: string;
  coupons?: CouponDocument[];
  couponErrors?: string[];
  customerGroups?: CustomerGroupDocument[];
  customerGroupError?: string;
}

function apiRoot(cfg: Partial<SfccRuntimeConfig> | undefined, family: 'campaigns' | 'coupons') {
  const shortCode = (cfg?.shortCode || process.env.SFCC_SHORT_CODE || 'ezyxin0v').trim();
  const orgId = (cfg?.orgId || process.env.SFCC_ORG_ID || 'f_ecom_zzqw_001').trim();
  const siteId = (cfg?.siteId || process.env.SFCC_SITE_ID || 'RefArch').trim();
  const api = family === 'campaigns' ? 'pricing/campaigns/v1' : 'pricing/coupons/v1';
  return {
    siteId,
    base: `https://${shortCode}.api.commercecloud.salesforce.com/${api}/organizations/${orgId}`,
  };
}

async function scapiGet(
  label: string,
  url: string,
  cfg: Partial<SfccRuntimeConfig> | undefined,
  trace?: ScapiTraceCollector
): Promise<{ ok: boolean; status: number; body?: unknown; error?: string }> {
  const token = await getAccessToken(cfg, trace);
  const started = Date.now();
  const res = await externalFetch(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
  });
  const text = await res.text();
  let body: unknown;
  if (text) {
    try {
      body = JSON.parse(text) as unknown;
    } catch {
      body = text;
    }
  }
  trace?.add({
    label,
    method: 'GET',
    url,
    status: res.status,
    ok: res.ok,
    durationMs: Date.now() - started,
    responseBody: res.ok ? bodyForScapiTrace(trace, 'GET', url, body) : undefined,
    error: res.ok ? undefined : text,
  });
  return { ok: res.ok, status: res.status, body, error: res.ok ? undefined : text };
}

export async function getCampaign(
  campaignId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<{ ok: boolean; status: number; campaign?: CampaignDocument; error?: string }> {
  const { base, siteId } = apiRoot(cfg, 'campaigns');
  const url = `${base}/campaigns/${encodeURIComponent(campaignId)}?siteId=${encodeURIComponent(siteId)}`;
  const result = await scapiGet(`getCampaign ${campaignId}`, url, cfg, trace);
  return {
    ok: result.ok,
    status: result.status,
    campaign: result.ok ? (result.body as CampaignDocument) : undefined,
    error: result.error,
  };
}

export async function getCampaignPromotionAssignments(
  campaignId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<{ ok: boolean; assignments: CampaignAssignment[]; error?: string }> {
  const { base, siteId } = apiRoot(cfg, 'campaigns');
  const url = `${base}/campaigns/${encodeURIComponent(campaignId)}/promotions?siteId=${encodeURIComponent(siteId)}`;
  const result = await scapiGet(`getCampaignPromotionAssignments ${campaignId}`, url, cfg, trace);
  const body = result.body as { data?: CampaignAssignment[] } | undefined;
  return {
    ok: result.ok,
    assignments: Array.isArray(body?.data) ? body.data : [],
    error: result.error,
  };
}

export async function getCampaignPromotionAssignment(
  campaignId: string,
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<{ ok: boolean; assignment?: CampaignAssignment; error?: string }> {
  const { base, siteId } = apiRoot(cfg, 'campaigns');
  const url = `${base}/campaigns/${encodeURIComponent(campaignId)}/promotions/${encodeURIComponent(promotionId)}?siteId=${encodeURIComponent(siteId)}`;
  const result = await scapiGet(`getCampaignPromotionAssignment ${campaignId} ${promotionId}`, url, cfg, trace);
  return {
    ok: result.ok,
    assignment: result.ok ? (result.body as CampaignAssignment) : undefined,
    error: result.error,
  };
}

export async function getCoupon(
  couponId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<{ ok: boolean; coupon?: CouponDocument; error?: string }> {
  const { base, siteId } = apiRoot(cfg, 'coupons');
  const url = `${base}/coupons/${encodeURIComponent(couponId)}?siteId=${encodeURIComponent(siteId)}`;
  const result = await scapiGet(`getCoupon ${couponId}`, url, cfg, trace);
  return {
    ok: result.ok,
    coupon: result.ok ? (result.body as CouponDocument) : undefined,
    error: result.error,
  };
}

export function campaignIdFromPromotion(promo: PromotionRecord): string | undefined {
  const assignment = promo.assignmentInformation;
  if (!assignment || typeof assignment !== 'object') return undefined;
  if (typeof assignment.campaignId === 'string' && assignment.campaignId.trim()) return assignment.campaignId.trim();
  const active = assignment.activeCampaignAssignments;
  if (Array.isArray(active)) {
    for (const row of active) {
      if (row && typeof row === 'object' && typeof (row as { campaignId?: unknown }).campaignId === 'string') {
        const id = (row as { campaignId: string }).campaignId.trim();
        if (id) return id;
      }
    }
  }
  if (typeof promo.campaignId === 'string' && promo.campaignId.trim()) return promo.campaignId.trim();
  return undefined;
}

const MAX_COUPON_LOOKUPS = 8;

/** Campaign, assignment, and customer groups. Coupons are loaded separately. */
export async function loadCampaignContext(
  campaignId: string,
  promotionId: string,
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<CommercialContext> {
  const context: CommercialContext = { campaignId };
  const campaign = await getCampaign(campaignId, cfg, trace);
  if (campaign.campaign) context.campaign = campaign.campaign;
  else context.campaignError = campaign.error;

  const [assignments, assignment] = await Promise.all([
    getCampaignPromotionAssignments(campaignId, cfg, trace),
    getCampaignPromotionAssignment(campaignId, promotionId, cfg, trace),
  ]);
  context.assignments = assignments.assignments;
  if (!assignments.ok) context.assignmentsError = assignments.error;
  if (assignment.assignment) context.assignment = assignment.assignment;
  else context.assignmentError = assignment.error;

  context.customerGroups = customerGroupsForCampaign(
    campaign.campaign?.customerGroups,
    assignment.assignment?.customerGroups
  );
  return context;
}

export async function loadCouponDocuments(
  couponIds: string[],
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<{ coupons: CouponDocument[]; couponErrors: string[] }> {
  const ids = uniqueIds(couponIds).slice(0, MAX_COUPON_LOOKUPS);
  const results = await Promise.all(ids.map((couponId) => getCoupon(couponId, cfg, trace)));
  const coupons: CouponDocument[] = [];
  const couponErrors: string[] = [];
  results.forEach((coupon, index) => {
    if (coupon.coupon) {
      const { singleCode: _code, ...safeCoupon } = coupon.coupon;
      coupons.push(safeCoupon);
    } else if (coupon.error) {
      couponErrors.push(`${ids[index]}: ${coupon.error}`);
    }
  });
  return { coupons, couponErrors };
}

function couponIdsForContext(context: CommercialContext): string[] {
  return uniqueIds([...(context.campaign?.coupons ?? []), ...(context.assignment?.coupons ?? [])]).slice(0, MAX_COUPON_LOOKUPS);
}

export async function loadPromotionCommercialContext(
  promo: PromotionRecord,
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<CommercialContext> {
  const campaignId = campaignIdFromPromotion(promo);
  if (!campaignId) return {};
  const context = await loadCampaignContext(campaignId, String(promo.id), cfg, trace);
  const loaded = await loadCouponDocuments(couponIdsForContext(context), cfg, trace);
  context.coupons = loaded.coupons;
  if (loaded.couponErrors.length) context.couponErrors = loaded.couponErrors;
  return context;
}

const SYSTEM_CUSTOMER_GROUPS = new Set(['everyone', 'registered', 'unregistered']);

function customerGroupsForCampaign(
  campaignGroups: string[] | undefined,
  assignmentGroups: string[] | undefined
): CustomerGroupDocument[] {
  const assigned = uniqueIds([...(campaignGroups ?? []), ...(assignmentGroups ?? [])]);
  if (!assigned.length) {
    return [
      {
        id: 'Everyone',
        description: 'Everyone',
        type: 'system',
        implicitDefault: true,
      },
    ];
  }
  return assigned.map((id) => ({
    id,
    description: id,
    type: SYSTEM_CUSTOMER_GROUPS.has(id.toLowerCase()) ? 'system' : undefined,
  }));
}

function uniqueIds(ids: string[]): string[] {
  return ids.map((id) => id.trim()).filter((id, index, all) => id && all.indexOf(id) === index);
}

export function formatCommercialContext(context: CommercialContext): string {
  if (!context.campaignId) return 'No campaign is assigned on this promotion.';
  const lines = [`**Campaign** \`${context.campaignId}\``];
  const campaign = context.campaign;
  if (!campaign) {
    lines.push(context.campaignError ? `Campaign details were not returned.` : 'Campaign details were not returned.');
  } else {
    if (campaign.description) lines.push(campaign.description);
    lines.push(`Enabled: **${campaign.enabled ? 'yes' : 'no'}**`);
    lines.push(`Schedule: ${campaign.startDate || 'open'} → ${campaign.endDate || 'open'}`);
    if (campaign.creationDate) lines.push(`Created: ${campaign.creationDate}`);
    if (campaign.lastModified) lines.push(`Last modified: ${campaign.lastModified}`);
    const groupNames = (context.customerGroups ?? []).map((group) => group.id);
    lines.push(`Customer groups: ${groupNames.join(', ') || 'Everyone'}`);
    lines.push(`Source code groups: ${(campaign.sourceCodeGroups ?? []).join(', ') || 'none'}`);
    const custom = Object.entries(campaign)
      .filter(([key, value]) => key.startsWith('c_') && value != null && value !== '')
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`);
    if (custom.length) lines.push(`Campaign custom attributes: ${custom.join('; ')}`);
  }
  const assigned = context.assignments ?? [];
  if (assigned.length) {
    lines.push(`Assigned promotions (${assigned.length}): ${assigned.slice(0, 12).map((row) => `\`${row.promotionId}\``).join(', ')}${assigned.length > 12 ? '…' : ''}`);
  }
  const assignment = context.assignment;
  if (assignment) {
    const bits = [
      assignment.rank != null ? `rank ${assignment.rank}` : '',
      typeof assignment.enabled === 'boolean' ? (assignment.enabled ? 'assignment enabled' : 'assignment disabled') : '',
      assignment.couponsBased ? 'coupon based' : '',
      assignment.customerGroupsBased ? 'customer-group based' : '',
      assignment.sourceCodeBased ? 'source-code based' : '',
    ].filter(Boolean);
    if (bits.length) lines.push(`This promotion's assignment: ${bits.join(', ')}`);
  }
  for (const coupon of context.coupons ?? []) {
    lines.push(
      `Coupon \`${coupon.couponId}\`: ${coupon.enabled ? 'enabled' : 'disabled'}, type ${coupon.type || 'unknown'}, codes ${coupon.totalCodesCount ?? 'unknown'}, redemptions ${coupon.redemptionCount ?? 0}${coupon.description ? ` — ${coupon.description}` : ''}`
    );
  }
  return lines.join('\n');
}
