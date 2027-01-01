"use strict";

// The server's `TRUST_PROXY` setting: every value Express understands must be
// accepted, and anything else must be rejected before the server starts instead
// of throwing inside a request handler. Without a strict check, a mistyped
// value such as `-1` or `1.5` reaches `proxy-addr`, which throws
// "invalid IP address" on the first request and takes the process down.
//
//   npm test

const test = require("node:test");
const assert = require("node:assert/strict");

const { createApp, parsePort } = require("../server");
const { fakeLlm } = require("../test-support/http");

const app = (trustProxy) =>
  createApp({
    env: { GEMINI_API_KEY: "test-key", TRUST_PROXY: trustProxy },
    llm: fakeLlm("ok"),
  });

test("every form Express understands is accepted", () => {
  assert.equal(app("1").get("trust proxy"), 1);
  assert.equal(app("0").get("trust proxy"), 0);
  assert.equal(app("2").get("trust proxy"), 2);
  assert.equal(app("true").get("trust proxy"), true);
  assert.equal(app("loopback").get("trust proxy"), "loopback");
  assert.equal(app("10.0.0.0/8").get("trust proxy"), "10.0.0.0/8");
  // a boolean passes through untouched (an env var never is one, but the
  // createApp options object could be)
  assert.equal(app(true).get("trust proxy"), true);
});

test("a value Express cannot parse is refused at startup, not on the first request", () => {
  for (const value of ["-1", "1.5", "not-an-ip"]) {
    assert.throws(() => app(value), {
      name: "TypeError",
      message: new RegExp(`invalid IP address: ${value}`),
    }, value);
  }
});

test("parsePort: the port path is strict, the trust-proxy path should be too", () => {
  // Contrast: an invalid PORT already fails with a named error.
  assert.throws(() => parsePort("-1"), /Invalid PORT "-1"/);
  assert.throws(() => parsePort("1.5"), /Invalid PORT "1\.5"/);
  assert.equal(parsePort("0"), 0);
  assert.equal(parsePort("8080"), 8080);
});
