"use strict";

/**
 * Fixed-window, in-memory rate limiter.
 *
 * Memory is bounded by `maxKeys`: when the table is full, expired windows are
 * swept first and the oldest windows are evicted after that. No timers are
 * used, so there is nothing to clean up on shutdown.
 */
function createRateLimiter({ windowMs, max, maxKeys = 5000, now = Date.now }) {
  const windows = new Map(); // key -> { count, resetAt }

  function makeRoom(time) {
    for (const [key, entry] of windows) {
      if (entry.resetAt <= time) windows.delete(key);
    }
    while (windows.size >= maxKeys) {
      windows.delete(windows.keys().next().value);
    }
  }

  function take(key) {
    const time = now();
    let entry = windows.get(key);
    if (!entry || entry.resetAt <= time) {
      windows.delete(key);
      if (windows.size >= maxKeys) makeRoom(time);
      entry = { count: 0, resetAt: time + windowMs };
      windows.set(key, entry);
    }
    entry.count += 1;
    return {
      allowed: entry.count <= max,
      remaining: Math.max(0, max - entry.count),
      retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - time) / 1000)),
    };
  }

  function middleware(req, res, next) {
    const result = take(req.ip || "unknown");
    res.set("RateLimit-Limit", String(max));
    res.set("RateLimit-Remaining", String(result.remaining));
    if (result.allowed) return next();
    res.set("Retry-After", String(result.retryAfterSeconds));
    return res.status(429).json({
      error: "Too many requests. Please wait a moment and try again.",
      code: "rate_limited",
    });
  }

  return {
    take,
    middleware,
    get size() {
      return windows.size;
    },
  };
}

module.exports = { createRateLimiter };
