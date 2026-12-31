"use strict";

const crypto = require("crypto");
const path = require("path");
const express = require("express");

const { createGeminiClient, describeUpstreamError, redact } = require("./src/gemini");
const { retrieveContext, buildSystemPrompt, buildContents } = require("./src/prompt");
const { createRateLimiter } = require("./src/rate-limit");
const {
  LIMITS,
  ValidationError,
  parseInterviewRequest,
  parseApiKey,
} = require("./src/validation");

const DEFAULT_PORT = 3000;
const SHUTDOWN_GRACE_MS = 10000;

const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com",
  "img-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parsePort(value) {
  if (value === undefined || value === "") return DEFAULT_PORT;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid PORT "${value}": expected an integer from 0 to 65535.`);
  }
  return port;
}

function parseTrustProxy(value) {
  if (value === "true") return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value;
}

/** Constant-time string comparison that does not leak the expected length. */
function secretsMatch(provided, expected) {
  if (typeof provided !== "string") return false;
  const digest = (text) => crypto.createHash("sha256").update(text).digest();
  return crypto.timingSafeEqual(digest(provided), digest(expected));
}

/**
 * Builds the Express app. All state (API key, rate-limit windows, in-flight
 * counter) lives in the returned app, so tests can create isolated instances.
 *
 * options.env    - environment to read configuration from (default process.env)
 * options.llm    - model client `{ model, generate() }` (default Gemini via LangChain)
 * options.logger - `{ error() }` sink for server-side diagnostics (default console)
 */
function createApp(options = {}) {
  const env = options.env || process.env;
  const logger = options.logger || console;

  const adminKey = String(env.API_ADMIN_KEY || "");
  let apiKey = String(env.GEMINI_API_KEY || "").trim();

  const llm =
    options.llm ||
    createGeminiClient({
      model: env.GEMINI_MODEL,
      timeoutMs: positiveInt(env.LLM_TIMEOUT_MS, 30000),
    });

  const maxConcurrent = positiveInt(env.MAX_CONCURRENT_REQUESTS, 8);
  let inFlight = 0;

  const interviewLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: positiveInt(env.RATE_LIMIT_PER_MINUTE, 20),
  });
  // Deliberately strict: this endpoint is the only place the admin key can be guessed.
  const keyLimiter = createRateLimiter({ windowMs: 15 * 60 * 1000, max: 10 });

  const app = express();
  app.disable("x-powered-by");
  if (env.TRUST_PROXY) app.set("trust proxy", parseTrustProxy(env.TRUST_PROXY));

  app.use((req, res, next) => {
    res.set({
      "Content-Security-Policy": CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "X-Frame-Options": "DENY",
      "Referrer-Policy": "no-referrer",
    });
    next();
  });

  app.use(express.static(path.join(__dirname, "public")));

  app.use("/api", (req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  const parseJson = express.json({ limit: LIMITS.bodyBytes });

  function requireAdminKey(req, res, next) {
    if (!adminKey) {
      return res.status(503).json({
        error: "Server misconfigured: API_ADMIN_KEY not set",
        code: "admin_key_not_configured",
      });
    }
    const provided = req.get("x-admin-key") || (req.body && req.body.adminKey);
    if (!secretsMatch(provided, adminKey)) {
      return res.status(401).json({ error: "Unauthorized", code: "unauthorized" });
    }
    next();
  }

  app.get("/api/status", (req, res) => {
    res.json({
      hasKey: Boolean(apiKey),
      canSetKey: Boolean(adminKey),
      model: llm.model,
    });
  });

  app.post("/api/key", keyLimiter.middleware, parseJson, requireAdminKey, (req, res) => {
    apiKey = parseApiKey(req.body && req.body.apiKey);
    res.json({ ok: true });
  });

  app.delete("/api/key", keyLimiter.middleware, parseJson, requireAdminKey, (req, res) => {
    apiKey = "";
    res.json({ ok: true });
  });

  app.post("/api/interview", interviewLimiter.middleware, parseJson, async (req, res, next) => {
    let counted = false;
    try {
      if (!apiKey) {
        return res
          .status(503)
          .json({ error: "Gemini API key is not set.", code: "no_api_key" });
      }

      const input = parseInterviewRequest(req.body);

      if (inFlight >= maxConcurrent) {
        res.set("Retry-After", "5");
        return res.status(503).json({
          error: "The coach is busy right now. Please try again in a few seconds.",
          code: "busy",
        });
      }
      inFlight += 1;
      counted = true;

      const retrieved = retrieveContext(input);
      const systemPrompt = buildSystemPrompt({ ...input, retrieved });
      const contents = buildContents(input);

      // Stop paying for a model call nobody is waiting for any more.
      const disconnect = new AbortController();
      res.on("close", () => {
        if (!res.writableFinished) disconnect.abort(new Error("Client disconnected."));
      });

      let text;
      try {
        text = await llm.generate({
          apiKey,
          systemPrompt,
          contents,
          signal: disconnect.signal,
        });
      } catch (error) {
        if (disconnect.signal.aborted) return undefined;
        const failure = describeUpstreamError(error);
        logger.error(
          `[interview] ${failure.code}: ${redact(error && error.message, [apiKey])}`
        );
        return res
          .status(failure.status)
          .json({ error: failure.message, code: failure.code });
      }

      if (typeof text !== "string" || !text.trim()) {
        const failure = describeUpstreamError({ code: "upstream_empty" });
        return res
          .status(failure.status)
          .json({ error: failure.message, code: failure.code });
      }
      return res.json({ text: text.trim() });
    } catch (error) {
      return next(error);
    } finally {
      if (counted) inFlight -= 1;
    }
  });

  app.use("/api", (req, res) => {
    res.status(404).json({ error: "Not found.", code: "not_found" });
  });

  // Every failure leaves as JSON; stack traces and upstream text stay in the log.
  // eslint-disable-next-line no-unused-vars
  app.use((error, req, res, next) => {
    if (res.headersSent) return req.socket.destroy();
    if (error instanceof ValidationError) {
      return res.status(400).json({ error: error.message, code: "invalid_request" });
    }
    if (error && error.type === "entity.too.large") {
      return res
        .status(413)
        .json({ error: "Request body is too large.", code: "payload_too_large" });
    }
    if (error && error.status >= 400 && error.status < 500) {
      const message =
        error.type === "entity.parse.failed"
          ? "Request body is not valid JSON."
          : "Request could not be processed.";
      return res.status(error.status).json({ error: message, code: "invalid_request" });
    }
    logger.error(`[server] ${redact((error && error.stack) || error, [apiKey])}`);
    return res
      .status(500)
      .json({ error: "Internal server error.", code: "internal_error" });
  });

  return app;
}

/**
 * Starts listening and returns `{ server, ready, shutdown }`.
 * `ready` resolves with the bound port; `shutdown()` stops accepting
 * connections, lets in-flight requests finish for `graceMs`, then cuts the rest.
 */
function start(options = {}) {
  const env = options.env || process.env;
  const port = options.port !== undefined ? options.port : parsePort(env.PORT);
  const app = createApp(options);
  const server = app.listen(port);

  const ready = new Promise((resolve, reject) => {
    server.once("listening", () => resolve(server.address().port));
    server.once("error", reject);
  });

  let closing = null;
  // A request that finishes during shutdown leaves its keep-alive connection
  // idle; close it right away instead of waiting for the keep-alive timeout.
  server.on("request", (req, res) => {
    res.once("close", () => {
      if (closing) setImmediate(() => server.closeIdleConnections());
    });
  });

  function shutdown(graceMs = SHUTDOWN_GRACE_MS) {
    if (!closing) {
      closing = new Promise((resolve) => {
        const force = setTimeout(() => server.closeAllConnections(), graceMs);
        server.close(() => {
          clearTimeout(force);
          resolve();
        });
        server.closeIdleConnections();
      });
    }
    return closing;
  }

  return { app, server, ready, shutdown };
}

if (require.main === module) {
  let instance;
  try {
    instance = start();
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  instance.ready.then(
    (port) => console.log(`InterviewCoach running on http://localhost:${port}`),
    (error) => {
      console.error(
        error.code === "EADDRINUSE"
          ? `Port ${error.port} is already in use. Set PORT to a free port.`
          : `Failed to start server: ${error.message}`
      );
      process.exit(1);
    }
  );

  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      console.log(`${signal} received, shutting down.`);
      instance.shutdown().then(() => process.exit(0));
    });
  }
}

module.exports = { createApp, start, parsePort };
