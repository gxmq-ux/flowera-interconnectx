import { config } from './config';

/**
 * Ephemeral key-value store with TTLs: pairing tokens/codes, rate-limit counters, OAuth state.
 * Uses Redis when REDIS_URL is set, otherwise an in-process TTL map with identical semantics.
 */
export interface EphemeralStore {
  readonly kind: 'redis' | 'memory';
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSec: number): Promise<void>;
  /** Set only if absent. Returns true when written. */
  setNx(key: string, value: string, ttlSec: number): Promise<boolean>;
  /** Atomic read-and-delete (single-use tokens). */
  getDel(key: string): Promise<string | null>;
  del(key: string): Promise<void>;
  /** Increment a counter; the TTL is applied when the counter is created. */
  incr(key: string, ttlSec: number): Promise<number>;
  ttl(key: string): Promise<number>;
}

class MemoryStore implements EphemeralStore {
  readonly kind = 'memory' as const;
  private map = new Map<string, { v: string; exp: number }>();
  constructor() {
    setInterval(() => {
      const now = Date.now();
      for (const [k, e] of this.map) if (e.exp <= now) this.map.delete(k);
    }, 30_000).unref();
  }
  private live(key: string) {
    const e = this.map.get(key);
    if (!e) return null;
    if (e.exp <= Date.now()) {
      this.map.delete(key);
      return null;
    }
    return e;
  }
  async get(key: string) {
    return this.live(key)?.v ?? null;
  }
  async set(key: string, value: string, ttlSec: number) {
    this.map.set(key, { v: value, exp: Date.now() + ttlSec * 1000 });
  }
  async setNx(key: string, value: string, ttlSec: number) {
    if (this.live(key)) return false;
    await this.set(key, value, ttlSec);
    return true;
  }
  async getDel(key: string) {
    const e = this.live(key);
    this.map.delete(key);
    return e?.v ?? null;
  }
  async del(key: string) {
    this.map.delete(key);
  }
  async incr(key: string, ttlSec: number) {
    const e = this.live(key);
    if (!e) {
      await this.set(key, '1', ttlSec);
      return 1;
    }
    e.v = String(Number(e.v) + 1);
    return Number(e.v);
  }
  async ttl(key: string) {
    const e = this.live(key);
    return e ? Math.ceil((e.exp - Date.now()) / 1000) : -2;
  }
}

class RedisStore implements EphemeralStore {
  readonly kind = 'redis' as const;
  constructor(private r: import('ioredis').Redis) {}
  get(key: string) {
    return this.r.get(key);
  }
  async set(key: string, value: string, ttlSec: number) {
    await this.r.set(key, value, 'EX', ttlSec);
  }
  async setNx(key: string, value: string, ttlSec: number) {
    return (await this.r.set(key, value, 'EX', ttlSec, 'NX')) === 'OK';
  }
  getDel(key: string) {
    return this.r.getdel(key);
  }
  async del(key: string) {
    await this.r.del(key);
  }
  async incr(key: string, ttlSec: number) {
    const [[, n]] = (await this.r.multi().incr(key).expire(key, ttlSec, 'NX').exec()) as [[unknown, number]];
    return n;
  }
  ttl(key: string) {
    return this.r.ttl(key);
  }
}

let store: EphemeralStore;

export async function initStore(): Promise<EphemeralStore> {
  if (config.redisUrl) {
    const { Redis } = await import('ioredis');
    const r = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
    await r.ping();
    store = new RedisStore(r);
  } else {
    store = new MemoryStore();
  }
  return store;
}

export function kv(): EphemeralStore {
  return store;
}
