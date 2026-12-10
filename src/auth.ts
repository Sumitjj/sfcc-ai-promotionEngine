import { externalFetch } from './httpError.js';
import type { ScapiTraceCollector } from './scapiTrace.js';

const OAUTH_URL = 'https://account.demandware.com/dwsso/oauth2/access_token';

export interface SfccRuntimeConfig {
  shortCode: string;
  orgId: string;
  tenantId: string;
  siteId: string;
  basicAuth?: string;
  clientId?: string;
  clientSecret?: string;
}

let cachedToken: { token: string; expiresAt: number; cacheKey: string } | null = null;

export function resolveBasicAuth(cfg?: Partial<SfccRuntimeConfig>): string {
  if (cfg?.basicAuth && cfg.basicAuth.trim()) {
    const val = cfg.basicAuth.trim();
    return val.startsWith('Basic ') ? val : `Basic ${val}`;
  }
  if (process.env.SFCC_BASIC_AUTH && process.env.SFCC_BASIC_AUTH.trim()) {
    const val = process.env.SFCC_BASIC_AUTH.trim();
    return val.startsWith('Basic ') ? val : `Basic ${val}`;
  }
  const id = cfg?.clientId || process.env.SFCC_CLIENT_ID || '';
  const secret = cfg?.clientSecret || process.env.SFCC_CLIENT_SECRET || '';
  return `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
}

export async function getAccessToken(
  cfg?: Partial<SfccRuntimeConfig>,
  trace?: ScapiTraceCollector
): Promise<string> {
  const basicHeader = resolveBasicAuth(cfg);
  const tenantId = cfg?.tenantId || process.env.SFCC_TENANT_ID || 'zzqw_001';
  const cacheKey = `${basicHeader}:${tenantId}`;

  if (cachedToken && cachedToken.cacheKey === cacheKey && Date.now() < cachedToken.expiresAt) {
    trace?.add({
      label: 'Account Manager OAuth (cached token)',
      method: 'CACHE',
      url: OAUTH_URL,
      status: 200,
      ok: true,
      durationMs: 0,
      responseBody: {
        _note: 'In-memory token reuse',
        expiresInSec: Math.round((cachedToken.expiresAt - Date.now()) / 1000),
      },
    });
    return cachedToken.token;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: `SALESFORCE_COMMERCE_API:${tenantId} sfcc.promotions.rw`,
  });

  const started = Date.now();
  const res = await externalFetch(OAUTH_URL, {
    method: 'POST',
    headers: {
      Authorization: basicHeader,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  const errText = res.ok ? '' : await res.text();
  let data: { access_token: string; expires_in?: number } = { access_token: '' };
  if (res.ok) {
    data = (await res.json()) as { access_token: string; expires_in?: number };
  }

  trace?.add({
    label: 'Account Manager OAuth',
    method: 'POST',
    url: OAUTH_URL,
    requestBody: {
      grant_type: 'client_credentials',
      scope: `SALESFORCE_COMMERCE_API:${tenantId} sfcc.promotions.rw`,
      _headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: '[redacted]' },
    },
    status: res.status,
    ok: res.ok,
    durationMs: Date.now() - started,
    responseBody: res.ok
      ? trace?.includeFullBodies
        ? { ...data, access_token: '[redacted]' }
        : { expires_in: data.expires_in, access_token: '[redacted]' }
      : undefined,
    error: res.ok ? undefined : errText,
  });

  if (!res.ok) {
    throw new Error(`Account Manager OAuth failed (${res.status}): ${errText}`);
  }

  const tokenData = data;
  const ttlMs = Math.max((tokenData.expires_in ?? 1800) - 60, 60) * 1000;
  cachedToken = {
    token: tokenData.access_token,
    expiresAt: Date.now() + ttlMs,
    cacheKey,
  };
  return tokenData.access_token;
}