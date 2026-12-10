import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Content } from '@google/genai';
import { describeError } from '../httpError.js';

export interface ChatTurn {
  role: 'user' | 'model';
  text: string;
}

interface StoredSession {
  turns: ChatTurn[];
  pendingConfirmation: unknown | null;
  lastIntent: unknown | null;
}

/** Full transcript kept for the chat pane and later restarts. */
const STORE_MAX_TURNS = 400;
/** Recent window sent to the model so a long transcript still fits. */
const MODEL_MAX_TURNS = 80;
const MODEL_MAX_TOKENS = 12_000;
const SESSION_ID = /^[A-Za-z0-9_-]{8,80}$/;

const memory = new Map<string, StoredSession>();
const writes = new Map<string, Promise<void>>();

export function readSessionId(raw: unknown): string | null {
  const value = typeof raw === 'string' ? raw.trim() : '';
  return SESSION_ID.test(value) ? value : null;
}

export function normalizeSessionId(raw: unknown): string {
  return readSessionId(raw) ?? randomUUID();
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function isTurn(value: unknown): value is ChatTurn {
  if (!value || typeof value !== 'object') return false;
  const turn = value as ChatTurn;
  return (turn.role === 'user' || turn.role === 'model') && typeof turn.text === 'string';
}

function capStored(turns: ChatTurn[]): ChatTurn[] {
  return turns.length > STORE_MAX_TURNS ? turns.slice(-STORE_MAX_TURNS) : turns;
}

function trimForModel(turns: ChatTurn[]): ChatTurn[] {
  const kept: ChatTurn[] = [];
  let tokens = 0;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    const cost = estimateTokens(turn.text);
    if (kept.length >= MODEL_MAX_TURNS) break;
    if (tokens + cost > MODEL_MAX_TOKENS && kept.length > 0) break;
    kept.push(turn);
    tokens += cost;
  }
  return kept.reverse();
}

function emptySession(): StoredSession {
  return { turns: [], pendingConfirmation: null, lastIntent: null };
}

function sanitize(value: unknown): StoredSession {
  const record = value && typeof value === 'object' ? (value as StoredSession) : emptySession();
  const turns = Array.isArray(record.turns) ? capStored(record.turns.filter(isTurn)) : [];
  return {
    turns,
    pendingConfirmation: record.pendingConfirmation ?? null,
    lastIntent: record.lastIntent && typeof record.lastIntent === 'object' ? record.lastIntent : null,
  };
}

function sessionDir(): string {
  return path.join(process.cwd(), 'data', 'chat-sessions');
}

function sessionFile(sessionId: string): string {
  return path.join(sessionDir(), `${sessionId}.json`);
}

async function readDisk(sessionId: string): Promise<StoredSession | null> {
  try {
    const raw = await fs.readFile(sessionFile(sessionId), 'utf8');
    return sanitize(JSON.parse(raw) as unknown);
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? String(err.code) : '';
    if (code === 'ENOENT') return null;
    console.warn('[chat] could not read conversation:', describeError(err));
    return null;
  }
}

async function writeDisk(sessionId: string, record: StoredSession): Promise<void> {
  const dir = sessionDir();
  await fs.mkdir(dir, { recursive: true });
  const target = sessionFile(sessionId);
  const temp = path.join(dir, `${sessionId}.${process.pid}.tmp`);
  await fs.writeFile(temp, JSON.stringify(record), 'utf8');
  await fs.copyFile(temp, target);
  await fs.rm(temp, { force: true });
}

function enqueueWrite(sessionId: string, record: StoredSession): Promise<void> {
  const previous = writes.get(sessionId) ?? Promise.resolve();
  const job = previous.then(() => writeDisk(sessionId, record), () => writeDisk(sessionId, record));
  writes.set(sessionId, job);
  return job;
}

async function readSession(sessionId: string): Promise<StoredSession> {
  const cached = memory.get(sessionId);
  if (cached) return cached;
  const stored = (await readDisk(sessionId)) ?? emptySession();
  memory.set(sessionId, stored);
  return stored;
}

async function saveSession(sessionId: string, record: StoredSession): Promise<void> {
  const next = sanitize(record);
  memory.set(sessionId, next);
  try {
    await enqueueWrite(sessionId, next);
  } catch (err) {
    console.warn('[chat] could not save conversation:', describeError(err));
  }
}

export async function loadTranscript(sessionId: string): Promise<ChatTurn[]> {
  return (await readSession(sessionId)).turns;
}

export async function loadPending(sessionId: string): Promise<unknown | null> {
  return (await readSession(sessionId)).pendingConfirmation;
}

export async function loadLastIntent(sessionId: string): Promise<unknown | null> {
  return (await readSession(sessionId)).lastIntent;
}

/** Recent turns for the model. The full transcript stays in loadTranscript. */
export async function loadTurns(sessionId: string): Promise<ChatTurn[]> {
  return trimForModel(await loadTranscript(sessionId));
}

export async function recordExchange(
  sessionId: string,
  userText: string,
  modelText: string,
  pendingConfirmation: unknown | null,
  lastIntent?: unknown | null
): Promise<void> {
  const current = await readSession(sessionId);
  await saveSession(sessionId, {
    turns: capStored([
      ...current.turns,
      { role: 'user', text: userText },
      { role: 'model', text: modelText },
    ]),
    pendingConfirmation,
    lastIntent: lastIntent === undefined ? current.lastIntent : lastIntent,
  });
}

export async function clearSession(sessionId: string): Promise<void> {
  memory.delete(sessionId);
  const previous = writes.get(sessionId) ?? Promise.resolve();
  const job = previous.then(
    () => fs.rm(sessionFile(sessionId), { force: true }),
    () => fs.rm(sessionFile(sessionId), { force: true })
  );
  writes.set(sessionId, job);
  try {
    await job;
  } catch (err) {
    console.warn('[chat] could not clear conversation:', describeError(err));
  }
}

export function turnsToContent(turns: ChatTurn[]): Content[] {
  return turns.map((turn) => ({ role: turn.role, parts: [{ text: turn.text }] }));
}
