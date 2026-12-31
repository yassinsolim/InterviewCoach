"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  FALLBACK_MODELS,
  UpstreamError,
  createGeminiClient,
  describeUpstreamError,
  extractText,
  redact,
} = require("../src/gemini");

const REQUEST = {
  apiKey: "test-key-not-real",
  systemPrompt: "You are an interviewer.",
  contents: [
    { role: "user", parts: [{ text: "Start." }] },
    { role: "model", parts: [{ text: "Q1" }] },
    { role: "user", parts: [{ text: "A1" }, { text: " (continued)" }] },
  ],
};

/**
 * Stand-in for the LangChain modules. `invoke` receives the model name and
 * decides the outcome, so no test in this file can reach the network.
 */
function fakeModules(invoke) {
  const attempts = [];
  class Message {
    constructor(content) {
      this.content = content;
    }
  }
  class SystemMessage extends Message {}
  class HumanMessage extends Message {}
  class AIMessage extends Message {}
  class ChatGoogleGenerativeAI {
    constructor(options) {
      this.options = options;
    }
    invoke(messages, callOptions) {
      attempts.push({ options: this.options, messages, callOptions });
      return invoke(this.options.model, callOptions);
    }
  }
  return {
    attempts,
    kinds: { SystemMessage, HumanMessage, AIMessage },
    loadModules: async () => ({ ChatGoogleGenerativeAI, SystemMessage, HumanMessage, AIMessage }),
  };
}

function notFound(model) {
  const error = new Error(`[GoogleGenerativeAI Error]: [404 Not Found] models/${model} is not found`);
  error.status = 404;
  return error;
}

test("generate returns trimmed text and sends the conversation in order", async () => {
  const fake = fakeModules(async () => ({ content: "  Tell me about a conflict.  \n" }));
  const client = createGeminiClient({ loadModules: fake.loadModules });

  assert.equal(await client.generate(REQUEST), "Tell me about a conflict.");

  assert.equal(fake.attempts.length, 1);
  const { options, messages } = fake.attempts[0];
  assert.equal(options.apiKey, REQUEST.apiKey);
  assert.equal(options.model, FALLBACK_MODELS[0]);
  assert.equal(options.maxRetries, 1);
  assert.deepEqual(
    messages.map((message) => [message.constructor.name, message.content]),
    [
      ["SystemMessage", "You are an interviewer."],
      ["HumanMessage", "Start."],
      ["AIMessage", "Q1"],
      ["HumanMessage", "A1 (continued)"],
    ]
  );
});

test("extractText handles string, multi-part and malformed content", () => {
  assert.equal(extractText({ content: " hi " }), "hi");
  assert.equal(
    extractText({ content: [{ type: "text", text: "Hello " }, "world", { type: "image" }, null] }),
    "Hello world"
  );
  for (const response of [undefined, null, {}, { content: null }, { content: 42 }, { content: [] }]) {
    assert.equal(extractText(response), "");
  }
});

test("a model that is not available falls back to the next one and is remembered", async () => {
  const working = FALLBACK_MODELS[1];
  const fake = fakeModules(async (model) => {
    if (model !== working) throw notFound(model);
    return { content: "ok" };
  });
  const client = createGeminiClient({ model: "retired-model", loadModules: fake.loadModules });

  assert.equal(client.model, "retired-model");
  assert.equal(await client.generate(REQUEST), "ok");
  assert.deepEqual(
    fake.attempts.map((attempt) => attempt.options.model),
    ["retired-model", FALLBACK_MODELS[0], working]
  );
  assert.equal(client.model, working);

  await client.generate(REQUEST);
  assert.equal(fake.attempts.length, 4, "the working model is tried first next time");
  assert.equal(fake.attempts[3].options.model, working);
});

test("each candidate model is tried at most once", async () => {
  const fake = fakeModules(async (model) => {
    throw notFound(model);
  });
  const client = createGeminiClient({ model: FALLBACK_MODELS[0], loadModules: fake.loadModules });

  await assert.rejects(client.generate(REQUEST), (error) => {
    assert.equal(describeUpstreamError(error).code, "upstream_model");
    return true;
  });
  assert.deepEqual(
    fake.attempts.map((attempt) => attempt.options.model),
    FALLBACK_MODELS
  );
});

test("errors other than model-not-found are not retried on other models", async () => {
  const fake = fakeModules(async () => {
    const error = new Error("[GoogleGenerativeAI Error]: [429 Too Many Requests] quota exceeded");
    error.status = 429;
    throw error;
  });
  const client = createGeminiClient({ loadModules: fake.loadModules });

  await assert.rejects(client.generate(REQUEST), /quota exceeded/);
  assert.equal(fake.attempts.length, 1);
});

test("empty model output is an error, not an empty reply", async () => {
  for (const content of ["", "   \n", [], [{ type: "text", text: "" }], undefined]) {
    const fake = fakeModules(async () => ({ content }));
    const client = createGeminiClient({ loadModules: fake.loadModules });
    await assert.rejects(client.generate(REQUEST), (error) => {
      assert.ok(error instanceof UpstreamError);
      assert.equal(error.code, "upstream_empty");
      return true;
    });
    assert.equal(fake.attempts.length, 1, "an empty reply does not burn the fallback models");
  }
});

test("a hanging model call is cut off by the timeout", async () => {
  const fake = fakeModules(() => new Promise(() => {}));
  const client = createGeminiClient({ timeoutMs: 20, loadModules: fake.loadModules });

  const started = Date.now();
  await assert.rejects(client.generate(REQUEST), (error) => {
    assert.equal(error.code, "upstream_timeout");
    assert.equal(describeUpstreamError(error).status, 504);
    return true;
  });
  assert.ok(Date.now() - started < 2000);
  assert.equal(fake.attempts[0].callOptions.signal.aborted, true, "the model call is told to stop");
});

test("the caller's abort signal stops the call", async () => {
  const fake = fakeModules(() => new Promise(() => {}));
  const client = createGeminiClient({ timeoutMs: 60_000, loadModules: fake.loadModules });
  const caller = new AbortController();

  const pending = client.generate({ ...REQUEST, signal: caller.signal });
  setTimeout(() => caller.abort(new Error("Client disconnected.")), 10);
  await assert.rejects(pending, /Client disconnected/);

  const alreadyAborted = AbortSignal.abort(new Error("gone before start"));
  await assert.rejects(client.generate({ ...REQUEST, signal: alreadyAborted }), /gone before start/);
});

test("a call that fails after the timeout does not become an unhandled rejection", async () => {
  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const fake = fakeModules(
      () => new Promise((resolve, reject) => setTimeout(() => reject(new Error("late failure")), 40))
    );
    const client = createGeminiClient({ timeoutMs: 10, loadModules: fake.loadModules });

    await assert.rejects(client.generate(REQUEST), { code: "upstream_timeout" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("a failure to load the model library is reported, and the next call can succeed", async () => {
  let loads = 0;
  const fake = fakeModules(async () => ({ content: "ok" }));
  const client = createGeminiClient({
    loadModules: async () => {
      loads += 1;
      if (loads === 1) throw new Error("Cannot find package");
      return fake.loadModules();
    },
  });

  await assert.rejects(client.generate(REQUEST), /Cannot find package/);
  assert.equal(await client.generate(REQUEST), "ok");
});

test("describeUpstreamError maps failures to safe, specific responses", () => {
  const withStatus = (status, message = "upstream said something") =>
    Object.assign(new Error(message), { status });

  const cases = [
    [new UpstreamError("upstream_timeout", "No model response within 30000 ms."), 504, "upstream_timeout"],
    [new UpstreamError("upstream_empty", "Model returned no text."), 502, "upstream_empty"],
    [withStatus(429), 503, "upstream_rate_limited"],
    [new Error("[429 Too Many Requests] RESOURCE_EXHAUSTED"), 503, "upstream_rate_limited"],
    [withStatus(403), 502, "upstream_auth"],
    [withStatus(401), 502, "upstream_auth"],
    [new Error("[400 Bad Request] API key not valid. Please pass a valid API key."), 502, "upstream_auth"],
    [withStatus(404), 502, "upstream_model"],
    [withStatus(500), 502, "upstream_error"],
    [new TypeError("fetch failed"), 502, "upstream_error"],
    [undefined, 502, "upstream_error"],
    ["plain string", 502, "upstream_error"],
  ];

  for (const [error, status, code] of cases) {
    const described = describeUpstreamError(error);
    assert.equal(described.status, status, code);
    assert.equal(described.code, code);
    assert.ok(described.message.length > 10);
  }
});

test("describeUpstreamError never echoes the upstream message", () => {
  const secretText = "API key not valid: AIzaSyD-THIS-IS-SECRET-0123456789 at https://internal.example/v1?key=abc";
  for (const error of [new Error(secretText), Object.assign(new Error(secretText), { status: 500 })]) {
    const { message } = describeUpstreamError(error);
    assert.doesNotMatch(message, /AIza|internal\.example|key=/);
  }
});

test("redact removes configured secrets, Google-style keys and key query parameters", () => {
  const configured = "my-configured-secret-key";
  const line = redact(
    `failed for ${configured} / AIzaSyD-abcdefghijklmnop_0123456789 at https://x.test/v1?alt=sse&key=plainsecret&z=1`,
    [configured, ""]
  );
  assert.equal(
    line,
    "failed for [redacted] / [redacted] at https://x.test/v1?alt=sse&key=[redacted]&z=1"
  );
});

test("redact tolerates non-string input and bounds the output length", () => {
  assert.equal(redact(undefined), "undefined");
  assert.equal(redact(new Error("boom")), "Error: boom");
  assert.equal(redact("x".repeat(5000)).length, 500);
});
