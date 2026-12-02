export interface ScapiCallRecord {
  id: string;
  label: string;
  method: string;
  url: string;
  requestBody?: unknown;
  status: number;
  ok: boolean;
  durationMs: number;
  responseBody?: unknown;
  error?: string;
}

let traceSeq = 0;

export class ScapiTraceCollector {
  readonly calls: ScapiCallRecord[] = [];

  add(record: Omit<ScapiCallRecord, 'id'>): void {
    traceSeq += 1;
    this.calls.push({ id: `scapi-${traceSeq}`, ...record });
  }
}

export function summarizeScapiResponse(
  method: string,
  url: string,
  data: unknown
): unknown {
  if (!data || typeof data !== 'object') return data;
  const obj = data as Record<string, unknown>;

  if (method === 'POST' && url.includes('/promotions?')) {
    const hits = Array.isArray(obj.hits) ? obj.hits : [];
    return {
      total: obj.total,
      pageHitCount: hits.length,
      sampleHitIds: hits.slice(0, 3).map((h) => {
        if (!h || typeof h !== 'object') return undefined;
        const row = h as Record<string, unknown>;
        const hit = row.hit && typeof row.hit === 'object' ? (row.hit as Record<string, unknown>) : row;
        return hit.id;
      }),
      _note: 'Full hit list omitted in trace; see returnedCount in chat.',
    };
  }

  if (method === 'GET' && url.includes('/promotions/')) {
    const id = obj.id;
    const customKeys = Object.keys(obj).filter((k) => k.startsWith('c_') || /type/i.test(k));
    const custom: Record<string, unknown> = {};
    for (const k of customKeys) {
      custom[k] = obj[k];
    }
    return {
      id,
      promotionClass: obj.promotionClass,
      enabled: obj.enabled,
      name: obj.name,
      customAttributes: custom,
    };
  }

  return obj;
}