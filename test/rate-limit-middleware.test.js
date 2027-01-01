"use strict";

// The rate limiter's Express middleware: the `take()` side is covered, the
// response side is not. A blocked request must answer 429 with the fixed
// JSON body, the limit headers must be set on every response, and a request
// without `req.ip` gets its own "unknown" bucket instead of sharing one.
//
//   npm test

const test = require("node:test");
const assert = require("node:assert/strict");

const { createRateLimiter } = require("../src/rate-limit");

/** Minimal res stand-in: records headers and what the status handler sent. */
function fakeResponse() {
  const sent = { headers: {} };
  sent.set = (key, value) => {
    sent.headers[key] = value;
    return sent;
  };
  sent.status = (code) => {
    sent.code = code;
    return {
      json: (body) => {
        sent.body = body;
      },
    };
  };
  return sent;
}

test("an allowed request calls next() and advertises the limit", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 2, now: () => 1_000 });
  const res = fakeResponse();
  let nextCalled = 0;

  limiter.middleware({ ip: "10.0.0.1" }, res, () => {
    nextCalled += 1;
  });

  assert.equal(nextCalled, 1);
  assert.equal(res.headers["RateLimit-Limit"], "2");
  assert.equal(res.headers["RateLimit-Remaining"], "1");
  assert.equal("Retry-After" in res.headers, false, "no retry hint while allowed");
  assert.equal(res.code, undefined);
});

test("a blocked request answers 429 with the fixed body and a Retry-After", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 1_000 });
  const first = fakeResponse();
  limiter.middleware({ ip: "10.0.0.2" }, first, () => {});

  const blocked = fakeResponse();
  let nextCalled = 0;
  limiter.middleware({ ip: "10.0.0.2" }, blocked, () => {
    nextCalled += 1;
  });

  assert.equal(nextCalled, 0, "the handler must not run");
  assert.equal(blocked.code, 429);
  assert.equal(blocked.body.code, "rate_limited");
  assert.equal(blocked.body.error, "Too many requests. Please wait a moment and try again.");
  assert.ok(Number(blocked.headers["Retry-After"]) > 0);
});

test("a request with no ip shares no bucket with anything else", () => {
  const limiter = createRateLimiter({ windowMs: 60_000, max: 1, now: () => 1_000 });
  const next = () => {};

  limiter.middleware({ ip: "10.0.0.3" }, fakeResponse(), next);
  // an anonymous request (no `ip` field at all) uses the "unknown" bucket
  limiter.middleware({}, fakeResponse(), next);

  const blocked = fakeResponse();
  limiter.middleware({}, fakeResponse(), next);
  limiter.middleware({ ip: "10.0.0.3" }, blocked, next);

  assert.equal(blocked.code, 429);
  assert.equal(limiter.size, 2, "exactly one window per bucket");
});
