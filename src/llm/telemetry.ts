import { randomBytes, randomUUID } from 'node:crypto';

export interface LlmSpan {
  traceId: string;
  spanId: string;
  model: string;
  operation: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  outcome: 'ok' | 'error' | 'circuit_open';
  cacheSource?: string;
  verified?: boolean;
  detail?: string;
}

function costPerMillion(name: string, fallback: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function estimateCostUsd(inputTokens: number, outputTokens: number): number {
  const input = costPerMillion('GEMINI_INPUT_COST_PER_1M', 0.1);
  const output = costPerMillion('GEMINI_OUTPUT_COST_PER_1M', 0.4);
  return (inputTokens / 1_000_000) * input + (outputTokens / 1_000_000) * output;
}

export function newTraceId(): string {
  return randomUUID();
}

export function newSpanId(): string {
  return randomBytes(8).toString('hex');
}

/** One JSON line per model call or chat turn. Attribute names follow OpenTelemetry gen-ai conventions. */
export function logLlmSpan(span: LlmSpan): void {
  console.log(
    JSON.stringify({
      trace_id: span.traceId,
      span_id: span.spanId,
      'gen_ai.system': 'gemini',
      'gen_ai.operation.name': span.operation,
      'gen_ai.request.model': span.model,
      'gen_ai.usage.input_tokens': span.inputTokens,
      'gen_ai.usage.output_tokens': span.outputTokens,
      latency_ms: span.latencyMs,
      estimated_cost_usd: Number(span.estimatedCostUsd.toFixed(8)),
      outcome: span.outcome,
      cache_source: span.cacheSource,
      verified: span.verified,
      detail: span.detail,
    })
  );
}
