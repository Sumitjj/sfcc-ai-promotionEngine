import { summarizeGetPromotionBody, summarizePromotionSearchBody } from './scapiPromotionDocument.js';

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
  /** When true, trace stores full SCAPI JSON bodies (explorer / session panel). */
  includeFullBodies = false;

  add(record: Omit<ScapiCallRecord, 'id'>): void {
    traceSeq += 1;
    this.calls.push({ id: `scapi-${traceSeq}`, ...record });
  }

  snapshot(): ScapiCallRecord[] {
    return this.calls.map((c) => ({ ...c }));
  }
}

export function bodyForScapiTrace(
  collector: ScapiTraceCollector | undefined,
  method: string,
  url: string,
  data: unknown
): unknown {
  if (collector?.includeFullBodies) return data;
  return summarizeScapiResponse(method, url, data);
}

export function summarizeScapiResponse(
  method: string,
  url: string,
  data: unknown
): unknown {
  if (!data || typeof data !== 'object') return data;

  if (method === 'POST' && url.includes('/promotions?')) {
    return summarizePromotionSearchBody(data);
  }

  if (method === 'GET' && url.includes('/promotions/') && !url.includes('/discount-rule')) {
    return summarizeGetPromotionBody(data);
  }

  return data;
}