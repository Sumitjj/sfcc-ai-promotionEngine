import {
  GoogleGenAI,
  type Content,
  type GenerateContentConfig,
  type GenerateContentResponse,
  type Schema,
  type Tool,
  type ToolConfig,
} from '@google/genai';
import { describeError } from '../httpError.js';
import { estimateCostUsd, logLlmSpan, newSpanId, newTraceId } from './telemetry.js';

export type LlmTask = 'fast' | 'reasoning';

export class LlmUnavailableError extends Error {
  readonly code: 'circuit_open' | 'missing_key' | 'failed';

  constructor(message: string, code: 'circuit_open' | 'missing_key' | 'failed') {
    super(message);
    this.name = 'LlmUnavailableError';
    this.code = code;
  }
}

export interface LlmRequest {
  task: LlmTask;
  operation: string;
  systemInstruction: string;
  contents: Content[];
  responseMimeType?: string;
  responseSchema?: Schema;
  /** Extraction calls use 0. Conversation replies keep the default. */
  temperature?: number;
  tools?: Tool[];
  toolConfig?: ToolConfig;
  cacheSource?: string;
}

const FAILURE_LIMIT = 5;
const OPEN_MS = 30_000;

let client: GoogleGenAI | null = null;
let consecutiveFailures = 0;
let circuitOpenUntil = 0;

function readApiKey(): string {
  return (process.env.GEMINI_API_KEY || '').trim();
}

function gemini(): GoogleGenAI {
  const apiKey = readApiKey();
  if (!apiKey) {
    throw new LlmUnavailableError('GEMINI_API_KEY is missing on the server.', 'missing_key');
  }
  if (!client) client = new GoogleGenAI({ apiKey });
  return client;
}

function positiveInt(name: string, fallback: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

export function fastModel(): string {
  return (process.env.GEMINI_MODEL_FAST || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
}

export function reasoningModel(): string {
  return (process.env.GEMINI_MODEL_REASONING || fastModel()).trim();
}

export function selectModel(task: LlmTask): string {
  switch (task) {
    case 'fast':
      return fastModel();
    case 'reasoning':
      return reasoningModel();
    default: {
      const _exhaustive: never = task;
      return _exhaustive;
    }
  }
}

export function taskForQuery(message: string): LlmTask {
  const parts = message
    .split(/\b(?:and|plus)\b/i)
    .map((part) => part.trim())
    .filter(Boolean);
  return parts.length >= 3 ? 'reasoning' : 'fast';
}

function isCircuitOpen(): boolean {
  return Date.now() < circuitOpenUntil;
}

function noteSuccess(): void {
  consecutiveFailures = 0;
}

function noteFailure(): void {
  consecutiveFailures += 1;
  if (consecutiveFailures >= FAILURE_LIMIT) {
    circuitOpenUntil = Date.now() + OPEN_MS;
    consecutiveFailures = 0;
  }
}

function errorText(err: unknown): string {
  return describeError(err);
}

/** The selected model is up but the call can be retried on that same model. */
function isTransient(err: unknown): boolean {
  const msg = errorText(err);
  return /\b(429|500|502|504)\b/.test(msg) || /RESOURCE_EXHAUSTED|rate limit/i.test(msg);
}

/** The selected model cannot serve this call, so another model should take it. */
function isModelUnavailable(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  const msg = errorText(err);
  return (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    /\b503\b/.test(msg) ||
    /UNAVAILABLE|high demand|no longer available|aborted|timed out|timeout/i.test(msg) ||
    (/\b404\b/.test(msg) && /model/i.test(msg))
  );
}

function canRetrySameModel(err: unknown, retryUnavailable: boolean): boolean {
  if (isModelUnavailable(err)) return retryUnavailable;
  return isTransient(err);
}

function shouldFailover(err: unknown): boolean {
  return isModelUnavailable(err) || isTransient(err);
}

function alternateModels(task: LlmTask, primary: string): string[] {
  const names: string[] = [];
  const fast = fastModel();
  if (task === 'reasoning' && fast !== primary) names.push(fast);
  const configured = (process.env.GEMINI_MODEL_FALLBACK || 'gemini-3.5-flash-lite').trim();
  if (configured && configured !== primary && !names.includes(configured)) names.push(configured);
  return names;
}

function backoffMs(attempt: number): number {
  const base = 250 * 2 ** (attempt - 1);
  return Math.floor(base * (0.5 + Math.random()));
}

function usageCounts(response: GenerateContentResponse): { inputTokens: number; outputTokens: number } {
  const usage = response.usageMetadata;
  return {
    inputTokens: usage?.promptTokenCount ?? 0,
    outputTokens: usage?.candidatesTokenCount ?? 0,
  };
}

async function callOnce(
  model: string,
  request: LlmRequest,
  timeoutMs = positiveInt('GEMINI_TIMEOUT_MS', 20_000)
): Promise<GenerateContentResponse> {
  const started = Date.now();
  const traceId = newTraceId();
  const spanId = newSpanId();
  const config: GenerateContentConfig = {
    systemInstruction: request.systemInstruction,
    temperature: request.temperature ?? 0.1,
    maxOutputTokens: positiveInt('GEMINI_MAX_OUTPUT_TOKENS', 1024),
    abortSignal: AbortSignal.timeout(timeoutMs),
  };
  if (request.responseMimeType) config.responseMimeType = request.responseMimeType;
  if (request.responseSchema) config.responseSchema = request.responseSchema;
  if (request.tools) config.tools = request.tools;
  if (request.toolConfig) config.toolConfig = request.toolConfig;

  try {
    const response = await gemini().models.generateContent({
      model,
      contents: request.contents,
      config,
    });
    const usage = usageCounts(response);
    logLlmSpan({
      traceId,
      spanId,
      model,
      operation: request.operation,
      latencyMs: Date.now() - started,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      estimatedCostUsd: estimateCostUsd(usage.inputTokens, usage.outputTokens),
      outcome: 'ok',
      cacheSource: request.cacheSource,
    });
    return response;
  } catch (err: unknown) {
    logLlmSpan({
      traceId,
      spanId,
      model,
      operation: request.operation,
      latencyMs: Date.now() - started,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      outcome: 'error',
      cacheSource: request.cacheSource,
    });
    throw err;
  }
}

async function callWithRetry(
  model: string,
  request: LlmRequest,
  retryUnavailable: boolean,
  timeoutMs?: number
): Promise<GenerateContentResponse> {
  let last: unknown;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await callOnce(model, request, timeoutMs);
    } catch (err: unknown) {
      last = err;
      if (!canRetrySameModel(err, retryUnavailable) || attempt === 3) throw err;
      await new Promise((resolve) => setTimeout(resolve, backoffMs(attempt)));
    }
  }
  throw last;
}

export async function generateContent(request: LlmRequest): Promise<GenerateContentResponse> {
  if (!readApiKey()) {
    throw new LlmUnavailableError('GEMINI_API_KEY is missing on the server.', 'missing_key');
  }
  if (isCircuitOpen()) {
    logLlmSpan({
      traceId: newTraceId(),
      spanId: newSpanId(),
      model: selectModel(request.task),
      operation: request.operation,
      latencyMs: 0,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
      outcome: 'circuit_open',
      cacheSource: request.cacheSource,
    });
    throw new LlmUnavailableError('The model circuit is open.', 'circuit_open');
  }

  const primary = selectModel(request.task);
  const alternates = alternateModels(request.task, primary);
  const configuredTimeout = positiveInt('GEMINI_TIMEOUT_MS', 20_000);
  const primaryTimeout = alternates.length > 0 ? Math.min(configuredTimeout, 8_000) : configuredTimeout;
  try {
    const response = await callWithRetry(primary, request, alternates.length === 0, primaryTimeout);
    noteSuccess();
    return response;
  } catch (err: unknown) {
    let last = err;
    if (shouldFailover(err)) {
      for (const model of alternates) {
        try {
          const response = await callOnce(model, request);
          noteSuccess();
          return response;
        } catch (fallbackErr: unknown) {
          last = fallbackErr;
          if (!shouldFailover(fallbackErr)) break;
        }
      }
    }
    noteFailure();
    throw new LlmUnavailableError(errorText(last), 'failed');
  }
}

export function publishedModelName(): string {
  return fastModel();
}
