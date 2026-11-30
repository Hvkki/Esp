// Tiny shared key/value layer.
// On Vercel it uses the Runtime Cache (shared by every function instance in the region,
// no provisioning). Anywhere else (local dev) it falls back to process memory.
import { getCache } from '@vercel/functions';

const mem = (globalThis.__camMem ??= new Map());
let cache = null;
try {
  cache = getCache();
} catch {
  cache = null;
}

export async function kvGet(key) {
  if (cache) {
    try {
      const v = await cache.get(key);
      if (v != null) return v;
    } catch {}
  }
  const m = mem.get(key);
  return m && m.exp > Date.now() ? m.v : null;
}

export async function kvSet(key, value, ttlSeconds = 60) {
  mem.set(key, { v: value, exp: Date.now() + ttlSeconds * 1000 });
  if (cache) {
    try {
      await cache.set(key, value, { ttl: ttlSeconds, name: key });
    } catch {}
  }
}

export const now = () => Date.now();
