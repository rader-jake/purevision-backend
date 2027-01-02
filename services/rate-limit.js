// Small in-memory counter for the public routes. One server instance, so no shared store is needed.
const hits = new Map(); // key -> { count, resetAt }

/** Counts this call, and says whether `key` is now past `limit` within the window. */
export function over(key, limit, windowMs) {
  const now = Date.now();
  if (hits.size > 5000) {
    for (const [k, v] of hits) if (v.resetAt <= now) hits.delete(k);
  }
  const entry = hits.get(key);
  if (!entry || entry.resetAt <= now) {
    hits.set(key, { count: 1, resetAt: now + windowMs });
    return false;
  }
  return ++entry.count > limit;
}

export function resetLimits() {
  hits.clear();
}

/** The visitor's address; Railway puts it in X-Real-IP. */
export const visitorIp = req => req.get('x-real-ip') || req.socket?.remoteAddress || 'unknown';
