"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { createRateLimiter } = require("../src/rate-limit");

function clock(start = 1_000_000) {
  let time = start;
  return { now: () => time, advance: (ms) => (time += ms) };
}

test("allows `max` requests per window, then blocks", () => {
  const time = clock();
  const limiter = createRateLimiter({ windowMs: 60_000, max: 3, now: time.now });

  assert.deepEqual(
    [1, 2, 3].map(() => limiter.take("a").allowed),
    [true, true, true]
  );
  const blocked = limiter.take("a");
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.remaining, 0);
  assert.equal(blocked.retryAfterSeconds, 60);
});

test("remaining counts down and retry-after follows the window", () => {
  const time = clock();
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, now: time.now });

  assert.equal(limiter.take("a").remaining, 1);
  time.advance(45_500);
  const second = limiter.take("a");
  assert.equal(second.remaining, 0);
  assert.equal(second.retryAfterSeconds, 15);
});

test("keys are limited independently", () => {
  const time = clock();
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: time.now });

  assert.equal(limiter.take("a").allowed, true);
  assert.equal(limiter.take("a").allowed, false);
  assert.equal(limiter.take("b").allowed, true);
});

test("a new window starts once the old one has expired", () => {
  const time = clock();
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: time.now });

  assert.equal(limiter.take("a").allowed, true);
  time.advance(59_999);
  assert.equal(limiter.take("a").allowed, false);
  time.advance(1);
  assert.equal(limiter.take("a").allowed, true);
});

test("memory stays bounded under a flood of distinct keys", () => {
  const time = clock();
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, maxKeys: 50, now: time.now });

  for (let i = 0; i < 10_000; i += 1) limiter.take(`client-${i}`);
  assert.equal(limiter.size, 50);
});

test("expired windows are swept before live ones are evicted", () => {
  const time = clock();
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, maxKeys: 3, now: time.now });

  limiter.take("old-1");
  limiter.take("old-2");
  time.advance(30_000);
  limiter.take("live");
  time.advance(30_000); // old-1 and old-2 expire, "live" has 30 s left

  limiter.take("new");
  assert.equal(limiter.size, 2);
  assert.equal(limiter.take("live").allowed, false, "the live window must survive the sweep");
});
