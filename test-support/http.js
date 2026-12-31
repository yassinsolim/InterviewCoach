"use strict";

const { start } = require("../server");

const JOB_DESCRIPTION =
  "Senior backend engineer owning payment APIs, reliability and on-call for a fintech platform.";

/** Model client stand-in. `reply` is a string or a function of the request. */
function fakeLlm(reply = "First question?") {
  const llm = {
    model: "fake-model",
    calls: [],
    async generate(request) {
      llm.calls.push(request);
      return typeof reply === "function" ? reply(request) : reply;
    },
  };
  return llm;
}

/**
 * Starts the real server on a free port with a fake model client.
 * Nothing here can reach Gemini: `llm` always replaces the LangChain client.
 */
async function startApp({ env = {}, llm = fakeLlm() } = {}) {
  const logs = [];
  const instance = start({
    port: 0,
    env,
    llm,
    logger: { error: (line) => logs.push(String(line)) },
  });
  const port = await instance.ready;
  const url = `http://127.0.0.1:${port}`;

  async function request(method, path, { body, headers = {}, raw } = {}) {
    const init = { method, headers: { ...headers } };
    if (raw !== undefined) {
      init.body = raw;
    } else if (body !== undefined) {
      init.body = JSON.stringify(body);
      init.headers["Content-Type"] = "application/json";
    }
    const response = await fetch(url + path, init);
    const text = await response.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (error) {
      // Not JSON: callers assert on `text`.
    }
    return { status: response.status, headers: response.headers, text, json };
  }

  return {
    url,
    port,
    llm,
    logs,
    instance,
    request,
    interview: (body, options = {}) =>
      request("POST", "/api/interview", {
        body: { jobDescription: JOB_DESCRIPTION, ...body },
        ...options,
      }),
    close: () => instance.shutdown(200),
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("waitFor: condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

module.exports = { JOB_DESCRIPTION, fakeLlm, startApp, deferred, waitFor };
