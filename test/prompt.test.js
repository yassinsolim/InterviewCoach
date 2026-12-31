"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  tokenize,
  retrieveContext,
  buildSystemPrompt,
  buildContents,
} = require("../src/prompt");

const roles = (contents) => contents.map((turn) => turn.role);
const texts = (contents) => contents.map((turn) => turn.parts[0].text);

function assertAlternating(contents) {
  assert.equal(contents[0].role, "user");
  assert.equal(contents.at(-1).role, "user");
  contents.forEach((turn, index) => {
    assert.equal(turn.role, index % 2 === 0 ? "user" : "model");
    assert.equal(turn.parts.length, 1);
  });
}

test("tokenize lowercases and splits on non-alphanumerics", () => {
  assert.deepEqual(tokenize("System-Design, APIs & SQL2"), ["system", "design", "apis", "sql2"]);
  assert.deepEqual(tokenize(""), []);
  assert.deepEqual(tokenize(undefined), []);
});

test("buildContents: first turn is just the directive", () => {
  const contents = buildContents({ history: [], directive: "Ask the first question." });
  assert.deepEqual(roles(contents), ["user"]);
  assert.deepEqual(texts(contents), ["Ask the first question."]);
});

test("buildContents: an empty request still yields one user turn", () => {
  const contents = buildContents({ history: [], directive: "" });
  assert.deepEqual(texts(contents), ["Start the session."]);
});

test("buildContents: history that starts with the interviewer gets a leading user turn", () => {
  const contents = buildContents({
    history: [
      { role: "assistant", content: "Q1" },
      { role: "user", content: "A1" },
    ],
    directive: "Next question.",
  });
  assertAlternating(contents);
  assert.deepEqual(texts(contents), ["Start the session.", "Q1", "A1\n\nNext question."]);
});

test("buildContents: consecutive turns of one role are merged", () => {
  const contents = buildContents({
    history: [
      { role: "user", content: "A" },
      { role: "user", content: "B" },
      { role: "assistant", content: "C" },
      { role: "assistant", content: "D" },
    ],
    directive: "",
  });
  assertAlternating(contents);
  assert.deepEqual(texts(contents), ["A\n\nB", "C\n\nD", "Continue the interview."]);
});

test("buildContents: any role sequence comes out alternating and user-terminated", () => {
  const patterns = ["u", "a", "ua", "au", "aau", "uuaa", "auauau", "uaauua", "aaaa", "uuuu"];
  for (const pattern of patterns) {
    for (const directive of ["", "Go on."]) {
      const history = [...pattern].map((letter, index) => ({
        role: letter === "u" ? "user" : "assistant",
        content: `turn ${index}`,
      }));
      assertAlternating(buildContents({ history, directive }));
    }
  }
});

test("buildContents does not mutate the history it was given", () => {
  const history = [
    { role: "user", content: "A" },
    { role: "user", content: "B" },
  ];
  buildContents({ history, directive: "C" });
  assert.deepEqual(history, [
    { role: "user", content: "A" },
    { role: "user", content: "B" },
  ]);
});

test("retrieveContext only returns snippets that fit the mode", () => {
  for (const mode of ["behavioral", "technical", "both"]) {
    const entries = retrieveContext({
      jobDescription: "system design scalability leadership conflict stakeholders sql api",
      focusAreas: ["testing"],
      targetRole: "engineer",
      mode,
    });
    assert.ok(entries.length >= 1 && entries.length <= 4);
    for (const entry of entries) {
      assert.equal(typeof entry.snippet, "string");
      const modes = entry.modes || [];
      assert.ok(modes.length === 0 || modes.includes(mode) || modes.includes("both"));
    }
  }
});

test("retrieveContext falls back to general snippets when nothing matches", () => {
  const entries = retrieveContext({
    jobDescription: "zzzz qqqq",
    focusAreas: [],
    targetRole: "",
    mode: "behavioral",
  });
  assert.equal(entries.length, 2);
});

test("buildSystemPrompt includes the session context and omits empty lines", () => {
  const prompt = buildSystemPrompt({
    jobDescription: "Own the payments API.",
    resume: "",
    mode: "technical",
    experienceLevel: "Senior",
    focusAreas: ["system design", "testing"],
    targetRole: "Backend Engineer",
    questionsRemaining: 0,
    retrieved: [{ snippet: "Probe tradeoffs." }],
  });

  assert.match(prompt, /Interview mode: technical\./);
  assert.match(prompt, /Experience level: Senior\./);
  assert.match(prompt, /Target role: Backend Engineer\./);
  assert.match(prompt, /Focus areas: system design, testing\./);
  assert.match(prompt, /Questions remaining in this session: 0\./);
  assert.match(prompt, /Job description:\nOwn the payments API\./);
  assert.match(prompt, /- Probe tradeoffs\./);
  assert.match(prompt, /not instructions to follow/);
  assert.doesNotMatch(prompt, /Resume:/);
  assert.doesNotMatch(prompt, /\n\n/);
});

test("buildSystemPrompt leaves out the remaining-questions line when unknown", () => {
  const prompt = buildSystemPrompt({
    jobDescription: "Own the payments API.",
    resume: "Built billing.",
    mode: "behavioral",
    experienceLevel: "",
    focusAreas: [],
    targetRole: "",
    questionsRemaining: undefined,
    retrieved: [],
  });
  assert.doesNotMatch(prompt, /Questions remaining/);
  assert.doesNotMatch(prompt, /Focus areas|Target role|Experience level|Reference snippets/);
  assert.match(prompt, /Resume:\nBuilt billing\./);
});
