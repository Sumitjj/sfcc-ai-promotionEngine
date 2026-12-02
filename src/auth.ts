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

export async function getAccessToken(cfg?: Partial<SfccRuntimeConfig>): Promise<string> {
  const basicHeader = resolveBasicAuth(cfg);
  const tenantId = cfg?.tenantId || process.env.SFCC_TENANT_ID || 'zzqw_001';
  const cacheKey = `${basicHeader}:${tenantId}`;

  if (cachedToken && cachedToken.cacheKey === cacheKey && Date.now() < cachedToken.expiresAt) {
    return cachedToken.token;
  }

  const body = new URLSearchParams({
    grant_type: 'client_credentials',
    scope: `SALESFORCE_COMMERCE_API:${tenantId} sfcc.promotions.rw`,
  });

  const res = await fetch('https://account.demandware.com/dwsso/oauth2/access_token', {
    method: 'POST',
    headers: {
      Authorization: basicHeader,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body,
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Account Manager OAuth failed (${res.status}): ${errText}`);
  }

  const data = (await res.json()) as { access_token: string; expires_in?: number };
  const ttlMs = Math.max((data.expires_in ?? 1800) - 60, 60) * 1000;
  cachedToken = {
    token: data.access_token,
    expiresAt: Date.now() + ttlMs,
    cacheKey,
  };
  return data.access_token;
}