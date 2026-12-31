"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const lib = require("../public/lib.js");
const server = require("../src/validation");
const { read } = require("../test-support/browser");

const JD = "Senior backend engineer owning payment APIs and reliability.";

function activeSession(overrides = {}) {
  const session = lib.beginSession(lib.createSession(), {
    jobDescription: JD,
    questionCount: 2,
    mode: "technical",
    ...overrides,
  });
  return session;
}

// --- Limits ---------------------------------------------------------------------------

test("client limits match what the server enforces", () => {
  assert.equal(lib.LIMITS.jobDescriptionMin, server.LIMITS.jobDescriptionMin);
  assert.equal(lib.LIMITS.jobDescription, server.LIMITS.jobDescription);
  assert.equal(lib.LIMITS.resume, server.LIMITS.resume);
  assert.equal(lib.LIMITS.answer, server.LIMITS.answer);
  assert.equal(lib.LIMITS.targetRole, server.LIMITS.targetRole);
  assert.equal(lib.LIMITS.maxQuestions, server.LIMITS.maxQuestions);
  assert.equal(lib.LIMITS.requestHistory, server.LIMITS.historyTurns);
  assert.deepEqual([...lib.MODES], [...server.MODES]);
  for (const directive of Object.values(lib.DIRECTIVES)) {
    assert.ok(directive.length <= server.LIMITS.directive);
  }
});

test("the page's maxlength attributes match the shared limits", () => {
  const html = read("index.html");
  const maxLength = (id) => {
    const tag = new RegExp(`<(?:textarea|input)[^>]*\\bid="${id}"[^>]*>`).exec(html);
    assert.ok(tag, `no field with id ${id}`);
    return Number(/maxlength="(\d+)"/.exec(tag[0])[1]);
  };
  assert.equal(maxLength("jobDescription"), lib.LIMITS.jobDescription);
  assert.equal(maxLength("resume"), lib.LIMITS.resume);
  assert.equal(maxLength("userAnswer"), lib.LIMITS.answer);
  assert.equal(maxLength("targetRole"), lib.LIMITS.targetRole);
  assert.equal(maxLength("focusAreas"), lib.LIMITS.focusAreas);
});

test("a request built from maximum-length input passes server validation untruncated", () => {
  const session = activeSession({
    jobDescription: "j".repeat(lib.LIMITS.jobDescription),
    resume: "r".repeat(lib.LIMITS.resume),
    targetRole: "t".repeat(lib.LIMITS.targetRole),
    questionCount: 10,
  });
  lib.recordReply(session, "Q1");
  lib.recordAnswer(session, "a".repeat(lib.LIMITS.answer));

  const parsed = server.parseInterviewRequest(lib.buildInterviewRequest(session));
  assert.equal(parsed.jobDescription.length, lib.LIMITS.jobDescription);
  assert.equal(parsed.resume.length, lib.LIMITS.resume);
  assert.equal(parsed.targetRole.length, lib.LIMITS.targetRole);
  assert.equal(parsed.history[1].content.length, lib.LIMITS.answer);
  assert.equal(parsed.directive, lib.DIRECTIVES.next);
});

// --- Small helpers --------------------------------------------------------------------

test("clampQuestionCount always yields an integer from 1 to 10", () => {
  const cases = [
    ["5", 5], [1, 1], [10, 10], [0, 1], [-3, 1], [11, 10], [1e9, 10],
    ["2.4", 2], ["2.6", 3], ["", 1], ["abc", 5], [undefined, 5], [NaN, 5], [Infinity, 5],
  ];
  for (const [input, expected] of cases) {
    assert.equal(lib.clampQuestionCount(input), expected, `input ${String(input)}`);
  }
});

test("normalizeFocusAreas splits, trims and drops blanks", () => {
  assert.deepEqual(lib.normalizeFocusAreas(" a , ,b,, c d "), ["a", "b", "c d"]);
  assert.deepEqual(lib.normalizeFocusAreas(""), []);
  assert.deepEqual(lib.normalizeFocusAreas(undefined), []);
});

test("formatCount shows usage against the limit", () => {
  assert.equal(lib.formatCount(0, 6000), "0 / 6,000");
  assert.equal(lib.formatCount(1234, 6000), "1,234 / 6,000");
});

// --- Session flow ---------------------------------------------------------------------

test("a session walks start -> questions -> wrap-up -> complete", () => {
  const session = activeSession({ questionCount: 2 });
  const sent = [];
  const turn = (reply) => {
    const request = lib.buildInterviewRequest(session);
    sent.push([request.directive, request.questionsRemaining, request.history.length]);
    assert.equal(lib.recordReply(session, reply), true);
  };

  assert.equal(lib.canAnswer(session), false, "nothing to answer before the first question");
  turn("Q1");
  assert.equal(lib.describeStatus(session, false), "Question 1 of 2.");
  assert.equal(lib.recordAnswer(session, "A1"), true);
  turn("Q2");
  assert.match(lib.describeStatus(session, false), /^Final question \(2 of 2\)/);
  assert.equal(lib.recordAnswer(session, "A2"), true);
  assert.equal(lib.describeStatus(session, true), "Preparing your wrap-up...");
  turn("Wrap-up");

  assert.deepEqual(sent, [
    [lib.DIRECTIVES.start, 2, 0],
    [lib.DIRECTIVES.next, 1, 2],
    [lib.DIRECTIVES.wrapup, 0, 4],
  ]);
  assert.equal(session.active, false);
  assert.equal(session.outcome, "complete");
  assert.equal(session.asked, 2, "the wrap-up is not counted as a question");
  assert.match(lib.describeStatus(session, false), /^Session complete/);
  assert.equal(lib.recordAnswer(session, "late answer"), false);
  assert.equal(session.history.length, 5);
});

test("answers are refused while a reply is pending, so turns cannot double up", () => {
  const session = activeSession();
  assert.equal(lib.recordAnswer(session, "too early"), false);
  lib.recordReply(session, "Q1");
  assert.equal(lib.recordAnswer(session, "A1"), true);
  assert.equal(lib.recordAnswer(session, "A1 again"), false);
  assert.deepEqual(session.history.map((turn) => turn.content), ["Q1", "A1"]);
});

test("a failed request keeps the pending turn so it can be retried unchanged", () => {
  const session = activeSession();
  lib.recordReply(session, "Q1");
  lib.recordAnswer(session, "A1");
  const first = lib.buildInterviewRequest(session);

  // The request failed: nothing is recorded. The retry must be identical.
  assert.match(lib.describeStatus(session, false), /Press Retry/);
  assert.deepEqual(lib.buildInterviewRequest(session), first);
  assert.equal(session.asked, 1);
});

test("replies are ignored when no turn is pending or the session is over", () => {
  const session = activeSession();
  lib.recordReply(session, "Q1");
  assert.equal(lib.recordReply(session, "stray duplicate"), false);
  lib.endSession(session);
  assert.equal(lib.recordReply(session, "late reply"), false);
  assert.deepEqual(session.history.map((turn) => turn.content), ["Q1"]);
  assert.equal(lib.describeStatus(session, false), "Session ended.");
});

test("beginSession snapshots and normalises the setup", () => {
  const session = lib.createSession();
  session.history.push({ role: "user", content: "old" });
  session.outcome = "complete";

  lib.beginSession(session, {
    jobDescription: `  ${JD}  `,
    resume: " cv ",
    targetRole: " Engineer ",
    experienceLevel: "Lead",
    focusAreas: "a, b",
    questionCount: "99",
    mode: "not-a-mode",
  });

  assert.deepEqual(session, {
    active: true,
    outcome: null,
    pending: "start",
    asked: 0,
    maxQuestions: 10,
    mode: "behavioral",
    jobDescription: JD,
    resume: "cv",
    targetRole: "Engineer",
    experienceLevel: "Lead",
    focusAreas: ["a", "b"],
    history: [],
  });
});

test("requests carry only the recent history and stored history stays bounded", () => {
  const session = activeSession({ questionCount: 10 });
  lib.recordReply(session, "Q0");
  for (let i = 1; i <= 60; i += 1) {
    session.asked = 1; // keep the session going beyond its question budget
    lib.recordAnswer(session, `A${i}`);
    lib.recordReply(session, `Q${i}`);
  }
  assert.equal(session.history.length, lib.LIMITS.storedHistory);
  lib.recordAnswer(session, "final");

  const request = lib.buildInterviewRequest(session);
  assert.equal(request.history.length, lib.LIMITS.requestHistory);
  assert.equal(request.history.at(-1).content, "final");
  assert.doesNotThrow(() => server.parseInterviewRequest(request));
});

test("describeStatus covers every state", () => {
  const idle = lib.createSession();
  assert.equal(lib.describeStatus(idle, false), "Waiting for setup.");

  const starting = activeSession();
  assert.equal(lib.describeStatus(starting, true), "Starting session...");
  assert.match(lib.describeStatus(starting, false), /Press Retry/);

  lib.recordReply(starting, "Q1");
  lib.recordAnswer(starting, "A1");
  assert.equal(lib.describeStatus(starting, true), "Interviewer is thinking...");
});

// --- Stored state ---------------------------------------------------------------------

test("sanitizeStoredState rejects anything that is not an object", () => {
  for (const value of [null, undefined, 0, "text", [], true]) {
    assert.equal(lib.sanitizeStoredState(value), null);
  }
});

test("sanitizeStoredState turns hostile or corrupt data into a safe idle state", () => {
  const state = lib.sanitizeStoredState({
    draft: {
      jobDescription: { evil: true },
      resume: 42,
      answerDraft: ["x"],
      targetRole: "t".repeat(5000),
      experienceLevel: "<script>",
      questionCount: "1e9",
      mode: "__proto__",
    },
    session: {
      active: true,
      asked: -5,
      maxQuestions: 1e12,
      mode: "constructor",
      jobDescription: "short",
      history: [null, 1, "x", { role: "system", content: "pwn" }, { role: "user", content: 7 }, { role: "user", content: "kept" }],
      focusAreas: "not-an-array",
      pending: "delete-everything",
      outcome: "hacked",
    },
    ui: {
      messages: [null, { role: "evil", content: "x" }, { role: "assistant" }, { role: "system", content: "ok" }],
    },
  });

  assert.deepEqual(state.draft, {
    jobDescription: "",
    resume: "",
    answerDraft: "",
    targetRole: "t".repeat(lib.LIMITS.targetRole),
    focusAreas: "",
    experienceLevel: "Senior",
    questionCount: 10,
    mode: "behavioral",
  });
  assert.equal(state.session.active, false, "a session without a usable job description cannot resume");
  assert.equal(state.session.pending, null);
  assert.equal(state.session.outcome, null);
  assert.equal(state.session.asked, 0);
  assert.equal(state.session.maxQuestions, 10);
  assert.equal(state.session.mode, "behavioral");
  assert.deepEqual(state.session.focusAreas, []);
  assert.deepEqual(state.session.history, [{ role: "user", content: "kept" }]);
  assert.deepEqual(state.messages, [{ role: "system", content: "ok" }]);
});

test("sanitizeStoredState bounds oversized stored collections", () => {
  const turns = Array.from({ length: 500 }, (_, i) => ({ role: "user", content: `m${i}` }));
  const state = lib.sanitizeStoredState({
    session: { active: true, jobDescription: JD, history: turns, asked: 3, maxQuestions: 5 },
    ui: { messages: turns },
  });
  assert.equal(state.session.history.length, lib.LIMITS.storedHistory);
  assert.equal(state.session.history.at(-1).content, "m499");
  assert.equal(state.messages.length, lib.LIMITS.uiMessages);
});

test("sanitizeStoredState round-trips a healthy session", () => {
  const session = activeSession({
    questionCount: 3,
    focusAreas: "a, b",
    targetRole: "Engineer",
    experienceLevel: "Lead",
  });
  lib.recordReply(session, "Q1");
  const stored = JSON.parse(JSON.stringify({ session, draft: {}, ui: { messages: [] } }));
  assert.deepEqual(lib.sanitizeStoredState(stored).session, session);
});

test("a session interrupted mid-request is restored as retryable", () => {
  const waitingForReply = lib.sanitizeStoredState({
    // Shape written by the previous version of the app: no `pending` field.
    session: {
      active: true,
      jobDescription: JD,
      asked: 1,
      maxQuestions: 2,
      history: [
        { role: "assistant", content: "Q1" },
        { role: "user", content: "A1" },
      ],
    },
    ui: { status: "Starting session...", messages: [] },
  });
  assert.equal(waitingForReply.session.pending, "next");
  assert.match(lib.describeStatus(waitingForReply.session, false), /Press Retry/);

  const neverStarted = lib.sanitizeStoredState({
    session: { active: true, jobDescription: JD, asked: 0, maxQuestions: 2, history: [] },
  });
  assert.equal(neverStarted.session.pending, "start");

  const lastAnswer = lib.sanitizeStoredState({
    session: {
      active: true,
      jobDescription: JD,
      asked: 2,
      maxQuestions: 2,
      history: [{ role: "user", content: "A2" }],
    },
  });
  assert.equal(lastAnswer.session.pending, "wrapup");

  const waitingForUser = lib.sanitizeStoredState({
    session: {
      active: true,
      jobDescription: JD,
      asked: 1,
      maxQuestions: 2,
      history: [{ role: "assistant", content: "Q1" }],
    },
  });
  assert.equal(waitingForUser.session.pending, null);
  assert.equal(lib.canAnswer(waitingForUser.session), true);
});

// --- Failure messages -----------------------------------------------------------------

test("describeFailure prefers the server's message and falls back by status", () => {
  assert.equal(lib.describeFailure(400, { error: "Please provide a fuller job description." }), "Please provide a fuller job description.");
  assert.equal(lib.describeFailure(502, { error: "  The model request failed.  " }), "The model request failed.");
  assert.match(lib.describeFailure(413, null), /too large/);
  assert.match(lib.describeFailure(500, null), /server had a problem/);
  assert.match(lib.describeFailure(502, "<html>Bad Gateway</html>"), /server had a problem/);
  assert.equal(lib.describeFailure(418, {}), "Interview request failed.");
  assert.equal(lib.describeFailure(400, { error: { nested: true } }), "Interview request failed.");
  assert.equal(lib.describeFailure(500, { error: "x".repeat(5000) }).length, 300);
});

test("describeFailure tells rate-limited users how long to wait", () => {
  assert.equal(lib.describeFailure(429, { error: "Too many requests." }, 30), "Too many requests. Try again in 30 s.");
  assert.equal(lib.describeFailure(429, null, 0.2), "Too many requests. Try again in 1 s.");
  for (const retryAfter of [undefined, NaN, 0, -5]) {
    assert.equal(lib.describeFailure(429, null, retryAfter), "Too many requests. Wait a moment and try again.");
  }
});

// --- Feedback formatting --------------------------------------------------------------

/** Every string that ends up on screen, in order. */
function visibleText(blocks) {
  return blocks
    .flatMap((block) => (block.type === "p" ? [block.children] : block.items))
    .flat()
    .map((node) => node.text)
    .join("|");
}

function nodeTypes(blocks) {
  const types = new Set();
  for (const block of blocks) {
    types.add(block.type);
    for (const node of block.type === "p" ? block.children : block.items.flat()) {
      types.add(node.type);
    }
  }
  return types;
}

test("parseFeedback formats paragraphs, emphasis, code and lists", () => {
  const blocks = lib.parseFeedback(
    [
      "**Feedback:** good *structure*, use `STAR`.",
      "second line",
      "",
      "- first point",
      "* second **point**",
      "",
      "3. third",
      "4) fourth",
      "## Next question",
      "Tell me more.",
    ].join("\n")
  );

  assert.deepEqual(blocks, [
    {
      type: "p",
      children: [
        { type: "strong", text: "Feedback:" },
        { type: "text", text: " good " },
        { type: "em", text: "structure" },
        { type: "text", text: ", use " },
        { type: "code", text: "STAR" },
        { type: "text", text: ".\nsecond line" },
      ],
    },
    {
      type: "ul",
      start: 1,
      items: [
        [{ type: "text", text: "first point" }],
        [
          { type: "text", text: "second " },
          { type: "strong", text: "point" },
        ],
      ],
    },
    {
      type: "ol",
      start: 3,
      items: [[{ type: "text", text: "third" }], [{ type: "text", text: "fourth" }]],
    },
    { type: "p", children: [{ type: "strong", text: "Next question" }] },
    { type: "p", children: [{ type: "text", text: "Tell me more." }] },
  ]);
});

test("parseFeedback keeps HTML and script payloads as literal text", () => {
  const payloads = [
    '<script>alert("xss")</script>',
    '<img src=x onerror="alert(1)">',
    "**<svg onload=alert(1)>**",
    "`<iframe src=javascript:alert(1)>`",
    "- <a href=\"javascript:alert(1)\">click</a>",
    "1. <style>body{display:none}</style>",
    "# <marquee>",
    "&lt;script&gt;alert(1)&lt;/script&gt;",
    "[link](javascript:alert(1)) ![img](x)",
  ];
  const allowed = new Set(["p", "ul", "ol", "text", "strong", "em", "code"]);

  for (const payload of payloads) {
    const blocks = lib.parseFeedback(payload);
    for (const type of nodeTypes(blocks)) assert.ok(allowed.has(type), `${type} for ${payload}`);

    // Nothing is dropped or decoded: the payload text reaches the screen verbatim.
    const inner = payload.replace(/^(- |1\. |# )/, "").replace(/\*\*|`/g, "");
    assert.equal(visibleText(blocks), inner, payload);
  }
});

test("parseFeedback leaves unbalanced and arithmetic markers alone", () => {
  for (const source of ["2 * 3 * 4 = 24", "a ** b", "unclosed **bold", "a `tick", "*", "**", "* ", "snake_case_name"]) {
    const blocks = lib.parseFeedback(source);
    assert.equal(visibleText(blocks), source.trimEnd(), source);
    assert.deepEqual([...nodeTypes(blocks)], ["p", "text"], source);
  }
});

test("parseFeedback handles empty, whitespace-only and Windows-newline input", () => {
  for (const source of ["", "   ", "\n\n\n", undefined, null]) {
    assert.deepEqual(lib.parseFeedback(source), []);
  }
  assert.deepEqual(lib.parseFeedback("one\r\n\r\ntwo"), [
    { type: "p", children: [{ type: "text", text: "one" }] },
    { type: "p", children: [{ type: "text", text: "two" }] },
  ]);
});

test("parseFeedback stays fast on adversarial input", () => {
  const started = Date.now();
  lib.parseFeedback("*".repeat(20000) + "\n" + "`".repeat(20000) + "\n" + "* a ".repeat(5000));
  lib.parseFeedback(("**a" + " ".repeat(50)).repeat(2000));
  assert.ok(Date.now() - started < 1000);
});
