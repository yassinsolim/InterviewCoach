"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const lib = require("../public/lib.js");
const { loadApp, createStorage, jsonResponse } = require("../test-support/browser");
const { deferred } = require("../test-support/http");

const JD = "Senior backend engineer owning payment APIs, on-call and reliability.";
const NO_KEY = { hasKey: false, canSetKey: true, model: "fake-model" };
const NO_KEY_LOCKED = { hasKey: false, canSetKey: false, model: "fake-model" };
const RETRY_STATUS = "The last request did not finish. Press Retry to continue.";

/** Interview handler that answers with the given replies in order. */
function replies(...texts) {
  let index = 0;
  return () => {
    const text = texts[Math.min(index, texts.length - 1)];
    index += 1;
    return jsonResponse(200, { text });
  };
}

/** Interview handler that stays pending until the test settles it, like a slow server. */
function slowInterview() {
  const gate = deferred();
  const handler = (call) => {
    handler.signal = call.signal;
    return new Promise((resolve, reject) => {
      gate.promise.then(resolve, reject);
      call.signal.addEventListener("abort", () =>
        reject(new DOMException("The operation was aborted.", "AbortError"))
      );
    });
  };
  handler.reply = (text) => gate.resolve(jsonResponse(200, { text }));
  return handler;
}

async function start(page, jobDescription = JD) {
  await page.el("jobDescription").type(jobDescription);
  await page.el("startSession").click();
  await page.settle();
}

async function answer(page, text) {
  await page.el("userAnswer").type(text);
  await page.el("sendAnswer").click();
  await page.settle();
}

async function startedPage(options, interview) {
  const page = await loadApp(options);
  if (interview) page.api.interview = interview;
  await start(page);
  return page;
}

const status = (page) => page.el("sessionStatus").textContent;
const texts = (page) => page.messages().map((message) => message.text);
const lastMessage = (page) => page.messages().at(-1);

// --- Boot -----------------------------------------------------------------------------

test("the page boots into an idle, consistent state", async () => {
  const page = await loadApp();

  assert.deepEqual(page.messages(), [
    { role: "system", speaker: "Notice: ", text: "Add your job description to begin.", tags: [] },
  ]);
  assert.equal(status(page), "Waiting for setup.");
  assert.equal(page.el("modelStatus").textContent, "Model: fake-model");
  assert.equal(page.el("startSession").disabled, false);
  assert.equal(page.el("sendAnswer").disabled, true, "nothing to answer yet");
  assert.equal(page.el("endSession").disabled, true, "no session to end yet");
  assert.equal(page.el("retryRequest").hidden, true);
  assert.equal(page.el("typingIndicator").hidden, true);
  assert.equal(page.el("keyModal").open, false);
  assert.ok(page.document.documentElement.classList.contains("js"));
  assert.deepEqual(page.interviewCalls(), []);
});

test("the page starts without waiting for a DOMContentLoaded that already happened", async () => {
  const page = await loadApp();
  assert.equal(page.document.listeners.DOMContentLoaded, undefined);
  assert.equal(page.api.calls[0].url, "/api/status");
});

// --- Interview flow -------------------------------------------------------------------

test("a full session: questions, wrap-up, completion", async () => {
  const page = await loadApp();
  page.api.interview = replies("Q1?", "Good. Q2?", "Overall: solid.");
  await page.el("questionCount").type("2");
  await page.el("resume").type("  Built billing systems.  ");
  await page.el("focusAreas").type("system design, , testing");
  await page.el("targetRole").type("Backend Engineer");
  await start(page);

  assert.equal(status(page), "Question 1 of 2.");
  assert.equal(page.el("sendAnswer").disabled, false);
  assert.equal(page.el("endSession").disabled, false);
  assert.equal(page.document.activeElement, page.el("userAnswer"), "focus moves to the answer box");

  await answer(page, "A1");
  assert.match(status(page), /^Final question \(2 of 2\)/);
  assert.equal(page.el("userAnswer").value, "", "the answer box is cleared after sending");

  await answer(page, "A2");
  assert.match(status(page), /^Session complete/);
  assert.equal(page.el("sendAnswer").disabled, true);
  assert.equal(page.el("endSession").disabled, true);
  assert.equal(page.el("startSession").disabled, false);

  const calls = page.interviewCalls().map((call) => call.body);
  assert.deepEqual(
    calls.map((body) => [body.directive, body.questionsRemaining, body.history.length]),
    [
      [lib.DIRECTIVES.start, 2, 0],
      [lib.DIRECTIVES.next, 1, 2],
      [lib.DIRECTIVES.wrapup, 0, 4],
    ]
  );
  assert.deepEqual(calls[2].history, [
    { role: "assistant", content: "Q1?" },
    { role: "user", content: "A1" },
    { role: "assistant", content: "Good. Q2?" },
    { role: "user", content: "A2" },
  ]);
  assert.equal(calls[0].jobDescription, JD);
  assert.equal(calls[0].resume, "Built billing systems.");
  assert.deepEqual(calls[0].focusAreas, ["system design", "testing"]);
  assert.equal(calls[0].targetRole, "Backend Engineer");
  assert.equal(calls[0].experienceLevel, "Senior");
  assert.equal(calls[0].mode, "behavioral");

  assert.deepEqual(
    page.messages().map((message) => [message.role, message.speaker, message.text]),
    [
      ["system", "Notice: ", "Session started. The interviewer is preparing."],
      ["assistant", "Interviewer: ", "Q1?"],
      ["user", "You: ", "A1"],
      ["assistant", "Interviewer: ", "Good. Q2?"],
      ["user", "You: ", "A2"],
      ["assistant", "Interviewer: ", "Overall: solid."],
      ["system", "Notice: ", "Session complete. Start a new session to practise again."],
    ]
  );

  // Nothing more can be sent once the session is complete.
  await page.el("userAnswer").type("one more thing");
  await page.el("userAnswer").dispatch("keydown", { key: "Enter" });
  await page.settle();
  assert.equal(page.interviewCalls().length, 3);
});

test("starting again after a finished session begins from a clean chat", async () => {
  const page = await loadApp();
  page.api.interview = replies("Q1?", "Wrap-up.", "Fresh Q1?");
  await page.el("questionCount").type("1");
  await start(page);
  await answer(page, "A1");
  assert.match(status(page), /^Session complete/);

  await page.el("startSession").click();
  await page.settle();
  assert.deepEqual(texts(page), ["Session started. The interviewer is preparing.", "Fresh Q1?"]);
  assert.deepEqual(page.interviewCalls().at(-1).body.history, []);
});

test("a short job description is flagged and nothing is sent", async () => {
  const page = await loadApp();
  await start(page, "   Engineer   ");

  assert.equal(page.el("jobDescription").getAttribute("aria-invalid"), "true");
  assert.match(status(page), /fuller job description \(at least 40 characters\)/);
  assert.equal(page.document.activeElement, page.el("jobDescription"));
  assert.deepEqual(page.interviewCalls(), []);
  assert.equal(page.el("endSession").disabled, true);

  await start(page);
  assert.equal(page.el("jobDescription").getAttribute("aria-invalid"), "false");
  assert.equal(status(page), "Question 1 of 5.");
});

test("blank answers are not sent", async () => {
  const page = await startedPage();
  await answer(page, "   \n  ");
  assert.equal(page.interviewCalls().length, 1);
  assert.deepEqual(texts(page).slice(-1), ["Tell me about yourself."]);
});

test("while a request is in flight the UI shows progress and blocks duplicates", async () => {
  const slow = slowInterview();
  const page = await loadApp();
  page.api.interview = slow;
  await page.el("jobDescription").type(JD);
  page.el("startSession").click();
  await page.settle();

  assert.equal(status(page), "Starting session...");
  assert.equal(page.el("typingIndicator").hidden, false);
  assert.equal(page.el("chatLog").getAttribute("aria-busy"), "true");
  assert.equal(page.el("startSession").disabled, true);
  assert.equal(page.el("sendAnswer").disabled, true);
  assert.equal(page.el("endSession").disabled, false, "a slow start can still be cancelled");
  assert.equal(page.el("retryRequest").hidden, true);

  await page.el("startSession").dispatch("click");
  await page.el("userAnswer").type("eager answer");
  await page.el("userAnswer").dispatch("keydown", { key: "Enter" });
  await page.settle();
  assert.equal(page.interviewCalls().length, 1, "no second request while one is pending");

  slow.reply("Q1?");
  await page.settle();
  assert.equal(status(page), "Question 1 of 5.");
  assert.equal(page.el("typingIndicator").hidden, true);
  assert.equal(page.el("chatLog").getAttribute("aria-busy"), "false");
  assert.equal(page.el("userAnswer").value, "eager answer", "the typed draft is kept");
});

test("pressing Enter twice sends the answer once", async () => {
  const page = await startedPage();
  const slow = slowInterview();
  page.api.interview = slow;
  await page.el("userAnswer").type("A1");
  page.el("userAnswer").dispatch("keydown", { key: "Enter" });
  page.el("userAnswer").dispatch("keydown", { key: "Enter" });
  await page.settle();

  assert.equal(page.interviewCalls().length, 2);
  assert.deepEqual(texts(page).filter((text) => text === "A1"), ["A1"]);
  assert.equal(status(page), "Interviewer is thinking...");
  slow.reply("Q2?");
  await page.settle();
  assert.equal(lastMessage(page).text, "Q2?");
});

test("Enter sends, Shift+Enter and IME composition do not", async () => {
  const page = await startedPage();
  const box = page.el("userAnswer");
  await box.type("draft");

  const shifted = await box.dispatch("keydown", { key: "Enter", shiftKey: true });
  const composing = await box.dispatch("keydown", { key: "Enter", isComposing: true });
  const legacyIme = await box.dispatch("keydown", { key: "Enter", keyCode: 229 });
  const letter = await box.dispatch("keydown", { key: "a" });
  await page.settle();
  for (const event of [shifted, composing, legacyIme, letter]) {
    assert.equal(event.defaultPrevented, false);
  }
  assert.equal(page.interviewCalls().length, 1);
  assert.equal(box.value, "draft");

  const enter = await box.dispatch("keydown", { key: "Enter" });
  await page.settle();
  assert.equal(enter.defaultPrevented, true);
  assert.equal(page.interviewCalls().length, 2);
  assert.equal(page.interviewCalls()[1].body.history.at(-1).content, "draft");
});

test("focus is not pulled away from a field the user is editing", async () => {
  const slow = slowInterview();
  const page = await loadApp();
  page.api.interview = slow;
  await page.el("jobDescription").type(JD);
  page.el("startSession").click();
  await page.settle();

  page.el("resume").focus();
  slow.reply("Q1?");
  await page.settle();
  assert.equal(page.document.activeElement, page.el("resume"));
});

// --- Failures and retry ---------------------------------------------------------------

test("a failed turn can be retried without repeating the answer", async () => {
  const page = await startedPage();
  page.api.interview = () => jsonResponse(502, { error: "The model request failed. Try again." });
  await answer(page, "My answer");

  assert.equal(lastMessage(page).text, "The model request failed. Try again.");
  assert.equal(lastMessage(page).role, "system");
  assert.equal(status(page), RETRY_STATUS);
  assert.equal(page.el("retryRequest").hidden, false);
  assert.equal(page.document.activeElement, page.el("retryRequest"));
  assert.equal(page.el("sendAnswer").disabled, true, "a second answer cannot be stacked on the failed one");
  assert.equal(page.el("typingIndicator").hidden, true);

  page.api.interview = replies("Thanks. Q2?");
  await page.el("retryRequest").click();
  await page.settle();

  const [, failed, retried] = page.interviewCalls().map((call) => call.body);
  assert.deepEqual(retried, failed, "the retry repeats the same request");
  assert.deepEqual(texts(page).filter((text) => text === "My answer"), ["My answer"]);
  assert.equal(lastMessage(page).text, "Thanks. Q2?");
  assert.equal(status(page), "Question 2 of 5.");
  assert.equal(page.el("retryRequest").hidden, true);
  assert.equal(page.document.activeElement, page.el("userAnswer"));
});

test("a failed start can be retried", async () => {
  const page = await startedPage({}, () => jsonResponse(503, { error: "The server is busy." }));
  assert.equal(status(page), RETRY_STATUS);
  assert.equal(page.el("retryRequest").hidden, false);

  page.api.interview = replies("Q1?");
  await page.el("retryRequest").click();
  await page.settle();
  assert.equal(status(page), "Question 1 of 5.");
  assert.equal(page.interviewCalls()[1].body.directive, lib.DIRECTIVES.start);
});

test("every kind of failed response produces a readable message", async () => {
  const cases = [
    [() => jsonResponse(500, "<html><body>Internal Server Error</body></html>"), /server had a problem/],
    [() => jsonResponse(502, "Bad Gateway"), /server had a problem/],
    [() => jsonResponse(429, { error: "Too many requests." }, { "Retry-After": "30" }), /^Too many requests\. Try again in 30 s\.$/],
    [() => jsonResponse(413, null), /too large/],
    [() => { throw new TypeError("Failed to fetch"); }, /^Could not reach the server/],
    [() => jsonResponse(200, { text: "   " }), /empty reply/],
    [() => jsonResponse(200, { text: { html: "<b>" } }), /empty reply/],
    [() => jsonResponse(200, "not json"), /empty reply/],
    [() => jsonResponse(200, null), /empty reply/],
  ];

  for (const [interview, expected] of cases) {
    const page = await startedPage({}, interview);
    assert.match(lastMessage(page).text, expected);
    assert.doesNotMatch(lastMessage(page).text, /<html|SyntaxError|TypeError|Unexpected token/);
    assert.equal(page.el("retryRequest").hidden, false);
    assert.equal(page.el("startSession").disabled, false);
    assert.equal(page.el("typingIndicator").hidden, true);
  }
});

test("a request that hangs is aborted by the client timeout", async () => {
  const slow = slowInterview();
  const page = await loadApp();
  page.api.interview = slow;
  await page.el("jobDescription").type(JD);
  page.el("startSession").click();
  await page.settle();
  assert.equal(slow.signal.aborted, false);

  page.fireRequestTimeout();
  await page.settle();

  assert.equal(slow.signal.aborted, true);
  assert.equal(lastMessage(page).text, "The request timed out. Press Retry to try again.");
  assert.equal(status(page), RETRY_STATUS);
  assert.equal(page.el("retryRequest").hidden, false);
  assert.equal(page.el("typingIndicator").hidden, true);
});

test("the timeout is cleared when a reply arrives in time", async () => {
  const page = await startedPage();
  assert.throws(() => page.fireRequestTimeout(), /No request timeout is pending/);
});

test("Reset during a request cancels it and ignores the late reply", async () => {
  const slow = slowInterview();
  const page = await loadApp();
  page.api.interview = slow;
  await page.el("jobDescription").type(JD);
  page.el("startSession").click();
  await page.settle();

  await page.el("resetSession").click();
  assert.equal(slow.signal.aborted, true);
  assert.equal(status(page), "Waiting for setup.");
  assert.equal(page.el("startSession").disabled, false);
  assert.equal(page.el("typingIndicator").hidden, true);

  slow.reply("A question nobody asked for");
  await page.settle();
  assert.deepEqual(texts(page), ["Add your job description to begin."]);
  assert.equal(status(page), "Waiting for setup.");
  assert.equal(page.el("retryRequest").hidden, true);
  assert.equal(page.stored().session.active, false);
  assert.equal(page.el("jobDescription").value, JD, "reset keeps the setup fields");
});

test("End during a request cancels it and ignores the late reply", async () => {
  const page = await startedPage();
  const slow = slowInterview();
  page.api.interview = slow;
  await page.el("userAnswer").type("A1");
  page.el("sendAnswer").click();
  await page.settle();

  await page.el("endSession").click();
  assert.equal(slow.signal.aborted, true);
  slow.reply("Late feedback");
  await page.settle();

  assert.equal(lastMessage(page).text, "Session ended. You can start a new one.");
  assert.equal(page.document.activeElement, page.el("startSession"), "focus is not lost with the disabled End button");
  assert.equal(status(page), "Session ended.");
  assert.equal(page.el("endSession").disabled, true);
  assert.equal(page.el("sendAnswer").disabled, true);
  assert.equal(page.el("retryRequest").hidden, true);
  assert.ok(!texts(page).includes("Late feedback"));
});

test("a reply to a cancelled session cannot leak into the next session", async () => {
  const first = slowInterview();
  const page = await loadApp();
  page.api.interview = first;
  await page.el("jobDescription").type(JD);
  page.el("startSession").click();
  await page.settle();
  await page.el("resetSession").click();

  page.api.interview = replies("Second session Q1?");
  await start(page);
  first.reply("First session Q1?");
  await page.settle();

  assert.deepEqual(texts(page), [
    "Session started. The interviewer is preparing.",
    "Second session Q1?",
  ]);
  assert.equal(status(page), "Question 1 of 5.");
});

// --- Rendering model output -----------------------------------------------------------

test("HTML in a model reply is shown as text, never turned into elements", async () => {
  const payload = [
    '<img src=x onerror="alert(1)"> **Feedback** with <script>alert(2)</script>',
    "",
    "- use *STAR*",
    "- say `<b>bold</b>`",
    "",
    "1. <a href=\"javascript:alert(3)\">next</a>",
  ].join("\n");
  const page = await startedPage({}, replies(payload));

  const message = lastMessage(page);
  assert.equal(message.role, "assistant");
  for (const literal of ['<img src=x onerror="alert(1)">', "<script>alert(2)</script>", "<b>bold</b>", '<a href="javascript:alert(3)">next</a>']) {
    assert.ok(message.text.includes(literal), literal);
  }
  assert.deepEqual(message.tags, ["p", "strong", "ul", "li", "em", "li", "code", "ol", "li"]);

  const allowed = new Set(["div", "span", "p", "strong", "em", "code", "ul", "ol", "li"]);
  for (const tag of page.document.createdTags) {
    assert.ok(allowed.has(tag), `unexpected <${tag}> created`);
  }
});

test("HTML typed by the user or returned in an error is shown as text", async () => {
  const page = await startedPage();
  page.api.interview = () => jsonResponse(400, { error: "<img src=x onerror=alert(1)>" });
  await answer(page, "<script>alert(1)</script> **not bold**");

  const [user, error] = page.messages().slice(-2);
  assert.deepEqual(user, { role: "user", speaker: "You: ", text: "<script>alert(1)</script> **not bold**", tags: [] });
  assert.deepEqual(error, { role: "system", speaker: "Notice: ", text: "<img src=x onerror=alert(1)>", tags: [] });
});

// --- Persistence ----------------------------------------------------------------------

test("a reload restores the session, the chat and the drafts", async () => {
  const storage = createStorage();
  const first = await startedPage({ storage }, replies("Q1?", "Q2?"));
  await answer(first, "A1");
  await first.el("userAnswer").type("half-written answer");
  await first.el("resume").type("My resume");

  const reloaded = await loadApp({ storage });
  assert.deepEqual(reloaded.messages(), first.messages());
  assert.equal(status(reloaded), "Question 2 of 5.");
  assert.equal(reloaded.el("jobDescription").value, JD);
  assert.equal(reloaded.el("resume").value, "My resume");
  assert.equal(reloaded.el("userAnswer").value, "half-written answer");
  assert.equal(reloaded.el("sendAnswer").disabled, false);
  assert.equal(reloaded.el("endSession").disabled, false);
  assert.deepEqual(reloaded.interviewCalls(), [], "restoring does not call the model");

  reloaded.api.interview = replies("Q3?");
  await reloaded.el("sendAnswer").click();
  await reloaded.settle();
  assert.deepEqual(
    reloaded.interviewCalls()[0].body.history.map((turn) => turn.content),
    ["Q1?", "A1", "Q2?", "half-written answer"]
  );
});

test("a reload in the middle of a request offers Retry instead of a stuck spinner", async () => {
  const storage = createStorage();
  const first = await startedPage({ storage });
  first.api.interview = slowInterview();
  await first.el("userAnswer").type("A1");
  first.el("sendAnswer").click();
  await first.settle();
  assert.equal(status(first), "Interviewer is thinking...");

  const reloaded = await loadApp({ storage });
  assert.equal(status(reloaded), RETRY_STATUS);
  assert.equal(reloaded.el("retryRequest").hidden, false);
  assert.equal(reloaded.el("typingIndicator").hidden, true);
  assert.equal(reloaded.el("sendAnswer").disabled, true);

  reloaded.api.interview = replies("Q2?");
  await reloaded.el("retryRequest").click();
  await reloaded.settle();
  assert.equal(reloaded.interviewCalls()[0].body.history.at(-1).content, "A1");
  assert.equal(lastMessage(reloaded).text, "Q2?");
  assert.equal(status(reloaded), "Question 2 of 5.");
});

test("corrupt or hostile stored state never breaks the page", async () => {
  const hostile = [
    "{not json",
    "null",
    "[]",
    '"text"',
    '{"session":{"active":true,"history":[null,{"role":"user"}]},"ui":{"messages":"x"},"draft":7}',
    '{"session":{"active":true,"jobDescription":{"length":99},"maxQuestions":"many"}}',
    JSON.stringify({ ui: { messages: [{ role: "assistant", content: "<img src=x onerror=alert(1)>" }] } }),
  ];
  for (const value of hostile) {
    const page = await loadApp({ storage: createStorage({ interviewCoachState: value }) });
    assert.equal(status(page), "Waiting for setup.", value);
    assert.equal(page.el("sendAnswer").disabled, true, value);
    assert.ok(page.messages().length >= 1, value);
    assert.ok(page.messages().every((message) => message.tags.every((tag) => tag === "p")), value);

    await start(page);
    assert.equal(status(page), "Question 1 of 5.", value);
  }
});

test("an oversized stored chat is trimmed when restored", async () => {
  const messages = Array.from({ length: 500 }, (_, i) => ({ role: "user", content: `m${i}` }));
  const storage = createStorage({ interviewCoachState: JSON.stringify({ ui: { messages } }) });
  const page = await loadApp({ storage });

  assert.equal(page.messages().length, lib.LIMITS.uiMessages);
  assert.equal(lastMessage(page).text, "m499");
  assert.equal(page.stored().ui.messages.length, lib.LIMITS.uiMessages);
});

test("the app keeps working when storage cannot be written", async () => {
  const storage = createStorage();
  storage.failWrites = true;
  const page = await startedPage({ storage }, replies("Q1?", "Q2?"));
  await answer(page, "A1");

  assert.equal(lastMessage(page).text, "Q2?");
  assert.equal(status(page), "Question 2 of 5.");
  assert.equal(storage.getItem("interviewCoachState"), null);
});

// --- API key handling -----------------------------------------------------------------

test("without a key, an admin is prompted and can dismiss the dialog", async () => {
  const page = await loadApp({ status: NO_KEY });
  assert.equal(page.el("keyModal").open, true);
  assert.equal(page.document.activeElement, page.el("adminKeyInput"));
  assert.equal(status(page), "Add the Gemini API key to start.");

  await page.el("adminKeyInput").type("typed-admin");
  await page.el("apiKeyInput").type("typed-api-key");
  await page.el("cancelKey").click();
  assert.equal(page.el("keyModal").open, false, "the dialog can be dismissed");
  assert.equal(page.el("adminKeyInput").value, "");
  assert.equal(page.el("apiKeyInput").value, "");

  await start(page);
  assert.equal(page.el("keyModal").open, true, "Start asks for the key again");
  assert.deepEqual(page.interviewCalls(), []);
  assert.equal(page.api.calls.filter((call) => call.url === "/api/status").length, 2);
});

test("the key form validates, reports a wrong admin key and saves with the admin header", async () => {
  const page = await loadApp({ status: NO_KEY });
  const keyCalls = () => page.api.calls.filter((call) => call.url === "/api/key");
  const submit = async () => {
    const event = await page.el("keyForm").dispatch("submit");
    await page.settle();
    return event;
  };

  const event = await submit();
  assert.equal(event.defaultPrevented, true, "the form never navigates");
  assert.equal(page.el("keyStatus").textContent, "Enter both the admin key and the Gemini API key.");
  assert.ok(page.el("keyStatus").classList.contains("error"));
  assert.deepEqual(keyCalls(), []);

  await page.el("adminKeyInput").type("  wrong-admin  ");
  await submit();
  assert.equal(page.document.activeElement, page.el("apiKeyInput"), "focus goes to the missing field");
  assert.deepEqual(keyCalls(), []);

  await page.el("apiKeyInput").type("  AIza-test-key-000000  ");
  page.api.key = () => jsonResponse(401, { error: "Unauthorized.", code: "unauthorized" });
  await submit();
  assert.equal(page.el("keyStatus").textContent, "The admin key is not correct.");
  assert.equal(page.el("keyModal").open, true);
  assert.equal(page.el("saveKey").disabled, false);
  assert.equal(page.document.activeElement, page.el("adminKeyInput"), "focus returns to the rejected field");

  page.api.key = () => jsonResponse(429, { error: "Too many requests." }, { "Retry-After": "120" });
  await submit();
  assert.equal(page.el("keyStatus").textContent, "Too many requests. Try again in 120 s.");

  page.api.key = () => {
    throw new TypeError("Failed to fetch");
  };
  await submit();
  assert.equal(page.el("keyStatus").textContent, "Could not reach the server. Try again.");
  assert.equal(page.el("saveKey").disabled, false);

  page.api.key = () => jsonResponse(200, { ok: true });
  await page.el("adminKeyInput").type("right-admin");
  await submit();
  const saved = keyCalls().at(-1);
  assert.equal(saved.method, "POST");
  assert.equal(saved.headers["X-Admin-Key"], "right-admin");
  assert.deepEqual(saved.body, { apiKey: "AIza-test-key-000000" });
  assert.equal(page.el("keyModal").open, false);
  assert.equal(page.el("adminKeyInput").value, "");
  assert.equal(page.el("apiKeyInput").value, "");
  assert.equal(page.el("keyStatus").textContent, "");
  assert.equal(status(page), "Waiting for setup.");

  await start(page);
  assert.equal(status(page), "Question 1 of 5.");

  const everythingStored = JSON.stringify([...page.storage.data]);
  assert.doesNotMatch(everythingStored, /AIza-test-key|right-admin|wrong-admin/, "keys are never persisted");
});

test("when the server cannot accept a key, the page explains instead of prompting", async () => {
  const page = await loadApp({ status: NO_KEY_LOCKED });
  assert.equal(page.el("keyModal").open, false);
  assert.match(status(page), /Set GEMINI_API_KEY on the server/);

  await start(page);
  assert.equal(page.el("keyModal").open, false);
  assert.deepEqual(page.interviewCalls(), []);

  // The operator fixes the server; the next Start works without a page reload.
  page.api.status = () => jsonResponse(200, { hasKey: true, canSetKey: false, model: "fake-model" });
  await start(page);
  assert.equal(status(page), "Question 1 of 5.");
});

test("an unreachable status endpoint is reported and re-checked on Start", async () => {
  const page = await loadApp({
    handlers: {
      status: () => {
        throw new TypeError("Failed to fetch");
      },
    },
  });
  assert.equal(page.el("modelStatus").textContent, "Model: unavailable");
  assert.equal(page.el("keyModal").open, false);

  page.api.status = () => jsonResponse(500, "<html>");
  await start(page);
  assert.equal(page.el("modelStatus").textContent, "Model: unavailable");
  assert.deepEqual(page.interviewCalls(), []);

  page.api.status = () => jsonResponse(200, { hasKey: true, canSetKey: false, model: "fake-model" });
  await start(page);
  assert.equal(page.el("modelStatus").textContent, "Model: fake-model");
  assert.equal(status(page), "Question 1 of 5.");
});

// --- Setup controls -------------------------------------------------------------------

test("interview mode is a keyboard-operable radio group", async () => {
  const page = await loadApp();
  const [behavioral, technical, mixed] = page.document.querySelectorAll(".toggle");
  const state = () =>
    [behavioral, technical, mixed].map((button) => [
      button.getAttribute("aria-checked"),
      button.getAttribute("tabindex"),
      button.classList.contains("active"),
    ]);
  const on = ["true", "0", true];
  const off = ["false", "-1", false];

  assert.equal(page.el("modeGroup").getAttribute("role"), "radiogroup");
  assert.deepEqual([behavioral, technical, mixed].map((b) => b.getAttribute("role")), ["radio", "radio", "radio"]);
  assert.deepEqual(state(), [on, off, off]);

  const right = await behavioral.dispatch("keydown", { key: "ArrowRight" });
  assert.equal(right.defaultPrevented, true);
  assert.deepEqual(state(), [off, on, off]);
  assert.equal(page.document.activeElement, technical);

  await technical.dispatch("keydown", { key: "ArrowDown" });
  await mixed.dispatch("keydown", { key: "ArrowRight" });
  assert.deepEqual(state(), [on, off, off], "arrows wrap around");
  await behavioral.dispatch("keydown", { key: "ArrowLeft" });
  assert.deepEqual(state(), [off, off, on]);
  await mixed.dispatch("keydown", { key: "Home" });
  assert.deepEqual(state(), [on, off, off]);
  await behavioral.dispatch("keydown", { key: "End" });
  assert.deepEqual(state(), [off, off, on]);

  const tab = await mixed.dispatch("keydown", { key: "Tab" });
  assert.equal(tab.defaultPrevented, false, "other keys are left alone");

  await technical.click();
  assert.deepEqual(state(), [off, on, off]);
  assert.equal(page.stored().draft.mode, "technical");
});

test("changing the mode mid-session applies to the next session only", async () => {
  const page = await loadApp();
  const [, technical] = page.document.querySelectorAll(".toggle");
  await start(page);
  await technical.click();
  await answer(page, "A1");
  assert.equal(page.interviewCalls()[1].body.mode, "behavioral");

  await page.el("startSession").click();
  await page.settle();
  assert.equal(page.interviewCalls()[2].body.mode, "technical");
});

test("the question count is clamped to a whole number from 1 to 10", async () => {
  const page = await loadApp();
  const input = page.el("questionCount");

  input.value = "2.7";
  await input.dispatch("change");
  assert.equal(input.value, "3");

  await input.type("999");
  await start(page);
  assert.equal(input.value, "10");
  assert.equal(page.interviewCalls()[0].body.questionsRemaining, 10);
  assert.equal(status(page), "Question 1 of 10.");

  await input.type("-4");
  await page.el("startSession").click();
  await page.settle();
  assert.equal(page.interviewCalls()[1].body.questionsRemaining, 1);
  assert.match(status(page), /^Final question \(1 of 1\)/);
});

test("a long session never sends more history than the server accepts", async () => {
  const page = await loadApp();
  let turn = 0;
  page.api.interview = () => jsonResponse(200, { text: `Q${(turn += 1)}?` });
  await page.el("questionCount").type("10");
  await start(page);
  for (let i = 1; i <= 10; i += 1) await answer(page, `A${i}`);

  assert.match(status(page), /^Session complete/);
  const calls = page.interviewCalls();
  assert.equal(calls.length, 11);
  for (const call of calls) {
    assert.ok(call.body.history.length <= lib.LIMITS.requestHistory);
  }
  assert.equal(calls.at(-1).body.history.at(-1).content, "A10");
  assert.equal(calls.at(-1).body.directive, lib.DIRECTIVES.wrapup);
});

test("character counters track their fields", async () => {
  const page = await loadApp();
  const counterFor = (id) =>
    page.document.querySelectorAll("[data-count-for]").find((item) => item.dataset.countFor === id);

  assert.equal(counterFor("jobDescription").textContent, "0 / 6,000");
  assert.equal(counterFor("userAnswer").textContent, "0 / 4,000");

  await page.el("jobDescription").type("x".repeat(1234));
  assert.equal(counterFor("jobDescription").textContent, "1,234 / 6,000");
  assert.equal(counterFor("jobDescription").classList.contains("at-limit"), false);

  await page.el("userAnswer").type("y".repeat(4000));
  assert.equal(counterFor("userAnswer").textContent, "4,000 / 4,000");
  assert.equal(counterFor("userAnswer").classList.contains("at-limit"), true);

  await page.el("jobDescription").type(JD);
  await page.el("startSession").click();
  await page.settle();
  await page.el("sendAnswer").click();
  await page.settle();
  assert.equal(counterFor("userAnswer").textContent, "0 / 4,000", "the counter resets after sending");
});
