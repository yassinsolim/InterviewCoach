"use strict";

const FALLBACK_MODELS = ["gemini-2.0-flash", "gemini-2.5-flash", "gemini-2.5-pro"];
const DEFAULT_TIMEOUT_MS = 30000;

/** Failure of the model call that the server itself detected. */
class UpstreamError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "UpstreamError";
    this.code = code;
  }
}

let langchainModules = null;

function loadLangchain() {
  if (!langchainModules) {
    langchainModules = Promise.all([
      import("@langchain/google-genai"),
      import("@langchain/core/messages"),
    ]).then(([genai, messages]) => ({
      ChatGoogleGenerativeAI: genai.ChatGoogleGenerativeAI,
      HumanMessage: messages.HumanMessage,
      SystemMessage: messages.SystemMessage,
      AIMessage: messages.AIMessage,
    }));
    // A failed import must not be cached, or every later request fails too.
    langchainModules.catch(() => {
      langchainModules = null;
    });
  }
  return langchainModules;
}

function extractText(response) {
  const content = response ? response.content : undefined;
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      return part && typeof part.text === "string" ? part.text : "";
    })
    .join("")
    .trim();
}

function isModelNotFound(error) {
  if (error instanceof UpstreamError) return false;
  if (Number(error && error.status) === 404) return true;
  return /\b404\b|NOT_FOUND|not found/i.test(String(error && error.message));
}

/** Settles with `promise`, or rejects with the abort reason, whichever is first. */
function untilAborted(promise, signal) {
  // The losing promise may still reject after an abort; never leave it unhandled.
  promise.catch(() => {});
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    promise.then(resolve, reject);
  });
}

/**
 * Gemini client behind LangChain.
 *
 * `generate()` resolves with non-empty text or rejects; it never hangs longer
 * than `timeoutMs` and stops early when the caller's `signal` aborts.
 */
function createGeminiClient({
  model,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  loadModules = loadLangchain,
} = {}) {
  let activeModel = model || FALLBACK_MODELS[0];

  async function run({ apiKey, systemPrompt, contents }, signal) {
    const { ChatGoogleGenerativeAI, HumanMessage, SystemMessage, AIMessage } =
      await loadModules();

    const messages = [
      new SystemMessage(systemPrompt),
      ...contents.map((turn) => {
        const text = turn.parts.map((part) => part.text).join("");
        return turn.role === "model" ? new AIMessage(text) : new HumanMessage(text);
      }),
    ];

    let lastError = null;
    for (const candidate of new Set([activeModel, ...FALLBACK_MODELS])) {
      if (signal.aborted) throw signal.reason;
      const llm = new ChatGoogleGenerativeAI({
        apiKey,
        model: candidate,
        temperature: 0.7,
        topP: 0.9,
        maxOutputTokens: 800,
        // LangChain's default of 6 retries with backoff outlives any sane timeout.
        maxRetries: 1,
      });

      try {
        const text = extractText(await llm.invoke(messages, { signal }));
        if (!text) {
          throw new UpstreamError("upstream_empty", "Model returned no text.");
        }
        activeModel = candidate;
        return text;
      } catch (error) {
        if (!isModelNotFound(error)) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }

  async function generate(request) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort(
        new UpstreamError("upstream_timeout", `No model response within ${timeoutMs} ms.`)
      );
    }, timeoutMs);

    const outer = request.signal;
    const forwardAbort = () => controller.abort(outer.reason);
    if (outer) {
      if (outer.aborted) forwardAbort();
      else outer.addEventListener("abort", forwardAbort, { once: true });
    }

    try {
      return await untilAborted(run(request, controller.signal), controller.signal);
    } finally {
      clearTimeout(timer);
      if (outer) outer.removeEventListener("abort", forwardAbort);
    }
  }

  return {
    generate,
    get model() {
      return activeModel;
    },
  };
}

/**
 * Maps any model-call failure to an HTTP status and a message that is safe to
 * show to the browser. Raw upstream messages are never returned to clients.
 */
function describeUpstreamError(error) {
  const code = error && error.code;
  const status = Number(error && error.status) || 0;
  const detail = String((error && error.message) || error || "");

  if (code === "upstream_timeout") {
    return {
      status: 504,
      code,
      message: "The model took too long to respond. Please try again.",
    };
  }
  if (code === "upstream_empty") {
    return {
      status: 502,
      code,
      message: "The model returned an empty response. Please try again.",
    };
  }
  if (status === 429 || /\b429\b|RESOURCE_EXHAUSTED|quota/i.test(detail)) {
    return {
      status: 503,
      code: "upstream_rate_limited",
      message: "The model is rate limited right now. Please try again in a minute.",
    };
  }
  if (
    status === 401 ||
    status === 403 ||
    /API key not valid|API_KEY_INVALID|PERMISSION_DENIED|\b40[13]\b/i.test(detail)
  ) {
    return {
      status: 502,
      code: "upstream_auth",
      message: "Gemini rejected the server's API key. Ask the admin to update it.",
    };
  }
  if (isModelNotFound(error)) {
    return {
      status: 502,
      code: "upstream_model",
      message: "No supported Gemini model is available for this API key.",
    };
  }
  return {
    status: 502,
    code: "upstream_error",
    message: "The model request failed. Please try again.",
  };
}

/** Removes API keys from text that is about to be logged. */
function redact(text, secrets = []) {
  let output = String(text);
  for (const secret of secrets) {
    if (secret) output = output.split(secret).join("[redacted]");
  }
  return output
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, "[redacted]")
    .replace(/([?&]key=)[^&\s]+/g, "$1[redacted]")
    .slice(0, 500);
}

module.exports = {
  FALLBACK_MODELS,
  UpstreamError,
  createGeminiClient,
  describeUpstreamError,
  extractText,
  redact,
};
