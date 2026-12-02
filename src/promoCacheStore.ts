import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createClient, type RedisClientType } from 'redis';
import { PromotionRecord } from './scapiClient';

export type PromotionCacheStorage = 'redis' | 'disk' | 'memory' | 'none';

export interface PromotionSiteCache {
  version: string;
  total: number;
  promotions: PromotionRecord[];
  fetchedAt: string;
  expiresAt: string;
  enrichmentLevel: 'search' | 'full';
  orgId: string;
  siteId: string;
}

let redisClient: RedisClientType | null = null;
let redisInitAttempted = false;

const memoryStore = new Map<string, PromotionSiteCache>();

function redisUrl(): string | undefined {
  const url = (process.env.REDIS_URL || process.env.PROMO_CACHE_REDIS_URL || '').trim();
  return url || undefined;
}

export function promotionCacheDir(): string {
  const configured = (process.env.PROMO_CACHE_DIR || '').trim();
  if (configured) return configured;
  return path.join(process.cwd(), 'data', 'promo-cache');
}

function diskCacheFilePath(cacheKey: string): string {
  const fileName = `${createHash('sha256').update(cacheKey).digest('hex')}.json`;
  return path.join(promotionCacheDir(), fileName);
}

async function ensureDiskCacheDir(): Promise<void> {
  await fs.mkdir(promotionCacheDir(), { recursive: true });
}

export function promotionCacheTtlMs(): number {
  const hours = Number(process.env.PROMO_CACHE_TTL_HOURS || 24);
  if (!Number.isFinite(hours) || hours <= 0) return 24 * 60 * 60 * 1000;
  return hours * 60 * 60 * 1000;
}

export async function getRedisClient(): Promise<RedisClientType | null> {
  const url = redisUrl();
  if (!url) return null;
  if (redisInitAttempted && !redisClient) return null;
  if (redisClient?.isOpen) return redisClient;

  redisInitAttempted = true;
  try {
    redisClient = createClient({ url });
    redisClient.on('error', (err) => {
      console.warn('[promo-cache] Redis error:', err.message);
    });
    await redisClient.connect();
    return redisClient;
  } catch (err: unknown) {
    console.warn(
      '[promo-cache] Redis unavailable; using disk + in-memory cache.',
      err instanceof Error ? err.message : String(err)
    );
    redisClient = null;
    return null;
  }
}

export function isCacheEntryExpired(entry: PromotionSiteCache): boolean {
  const exp = Date.parse(entry.expiresAt);
  if (Number.isNaN(exp)) return true;
  return Date.now() >= exp;
}

async function readDiskCache(cacheKey: string): Promise<PromotionSiteCache | null> {
  try {
    const filePath = diskCacheFilePath(cacheKey);
    const raw = await fs.readFile(filePath, 'utf8');
    const entry = JSON.parse(raw) as PromotionSiteCache;
    if (!entry?.promotions || !Array.isArray(entry.promotions)) return null;
    memoryStore.set(cacheKey, entry);
    return entry;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return null;
    console.warn(
      '[promo-cache] Disk read failed:',
      err instanceof Error ? err.message : String(err)
    );
    return null;
  }
}

async function writeDiskCache(cacheKey: string, entry: PromotionSiteCache): Promise<boolean> {
  try {
    await ensureDiskCacheDir();
    const filePath = diskCacheFilePath(cacheKey);
    const tmpPath = `${filePath}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(entry), 'utf8');
    await fs.rename(tmpPath, filePath);
    return true;
  } catch (err: unknown) {
    console.warn(
      '[promo-cache] Disk write failed:',
      err instanceof Error ? err.message : String(err)
    );
    return false;
  }
}

async function deleteDiskCache(cacheKey: string): Promise<void> {
  try {
    await fs.unlink(diskCacheFilePath(cacheKey));
  } catch {
    /* ignore */
  }
}

/**
 * Read order: in-memory → Redis → local disk (survives restart when Redis is down).
 */
export async function readPromotionCache(cacheKey: string): Promise<{
  entry: PromotionSiteCache | null;
  storage: PromotionCacheStorage;
}> {
  const mem = memoryStore.get(cacheKey);
  if (mem) {
    return { entry: mem, storage: 'memory' };
  }

  const redis = await getRedisClient();
  if (redis) {
    try {
      const raw = await redis.get(cacheKey);
      if (raw) {
        const entry = JSON.parse(raw) as PromotionSiteCache;
        memoryStore.set(cacheKey, entry);
        await writeDiskCache(cacheKey, entry);
        return { entry, storage: 'redis' };
      }
    } catch (err: unknown) {
      console.warn('[promo-cache] Redis read failed:', err instanceof Error ? err.message : String(err));
    }
  }

  const disk = await readDiskCache(cacheKey);
  if (disk) {
    return { entry: disk, storage: 'disk' };
  }

  return { entry: null, storage: 'none' };
}

/**
 * Writes to memory + disk always; Redis when available.
 */
export async function writePromotionCache(
  cacheKey: string,
  entry: PromotionSiteCache
): Promise<PromotionCacheStorage> {
  memoryStore.set(cacheKey, entry);
  const diskOk = await writeDiskCache(cacheKey, entry);

  const redis = await getRedisClient();
  const ttlMs = promotionCacheTtlMs();
  const ttlSec = Math.max(60, Math.floor(ttlMs / 1000));

  if (redis) {
    try {
      await redis.set(cacheKey, JSON.stringify(entry), { EX: ttlSec });
      return 'redis';
    } catch (err: unknown) {
      console.warn('[promo-cache] Redis write failed:', err instanceof Error ? err.message : String(err));
    }
  }

  return diskOk ? 'disk' : 'memory';
}

export async function deletePromotionCache(cacheKey: string): Promise<void> {
  memoryStore.delete(cacheKey);
  await deleteDiskCache(cacheKey);
  const redis = await getRedisClient();
  if (redis) {
    try {
      await redis.del(cacheKey);
    } catch {
      /* ignore */
    }
  }
}