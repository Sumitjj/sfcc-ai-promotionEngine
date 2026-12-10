const GENERIC_MESSAGES = new Set(['fetch failed', 'failed to fetch']);

type SystemError = Error & {
  code?: string;
  syscall?: string;
  hostname?: string;
  address?: string;
};

function novelSystemDetail(err: Error): string {
  const sys = err as SystemError;
  const message = err.message;
  return [sys.code, sys.syscall, sys.hostname, sys.address]
    .filter((bit): bit is string => typeof bit === 'string' && bit.length > 0 && !message.includes(bit))
    .join(' ');
}

function collect(err: unknown, parts: string[], seen: Set<unknown>, depth: number): void {
  if (err == null || depth > 8 || (typeof err === 'object' && seen.has(err))) return;
  if (typeof err !== 'object') {
    const text = String(err).trim();
    if (text) parts.push(text);
    return;
  }
  seen.add(err);
  if (err instanceof AggregateError) {
    for (const inner of err.errors) collect(inner, parts, seen, depth + 1);
  }
  if (err instanceof Error) {
    const message = err.message.trim();
    if (message && !GENERIC_MESSAGES.has(message)) parts.push(message);
    const extra = novelSystemDetail(err);
    if (extra) parts.push(extra);
    collect(err.cause, parts, seen, depth + 1);
  }
}

/** Message plus the underlying network or system cause, without repeating "fetch failed". */
export function describeError(err: unknown): string {
  const parts: string[] = [];
  collect(err, parts, new Set(), 0);
  const unique: string[] = [];
  for (const part of parts) {
    if (unique.some((existing) => existing.includes(part))) continue;
    for (let i = unique.length - 1; i >= 0; i -= 1) {
      if (part.includes(unique[i])) unique.splice(i, 1);
    }
    unique.push(part);
  }
  if (unique.length) return unique.join(': ');
  if (err instanceof Error && err.message.trim()) return err.message.trim();
  return 'Unknown error';
}

function safeTarget(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/** fetch that reports the target and the underlying cause when the connection fails. */
export async function externalFetch(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    const method = (init?.method || 'GET').toUpperCase();
    throw new Error(`${method} ${safeTarget(url)} failed: ${describeError(err)}`, { cause: err });
  }
}
