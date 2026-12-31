/*
 * Pure interview-session logic shared by the browser UI (app.js) and the
 * offline test suite. Nothing in this file touches the DOM or the network.
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.InterviewCoachLib = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // Text limits mirror src/validation.js so the UI never sends what the server truncates.
  const LIMITS = Object.freeze({
    jobDescriptionMin: 40,
    jobDescription: 6000,
    resume: 6000,
    answer: 4000,
    targetRole: 120,
    focusAreas: 500,
    minQuestions: 1,
    maxQuestions: 10,
    defaultQuestions: 5,
    requestHistory: 12,
    storedHistory: 40,
    uiMessages: 60,
  });

  const MODES = Object.freeze(["behavioral", "technical", "both"]);
  const EXPERIENCE_LEVELS = Object.freeze(["Junior", "Mid", "Senior", "Lead"]);
  const TURN_KINDS = Object.freeze(["start", "next", "wrapup"]);
  const OUTCOMES = Object.freeze(["ended", "complete"]);

  const DIRECTIVES = Object.freeze({
    start:
      "Start the interview with the first question. Keep it concise and role-specific.",
    next: "Give brief feedback and ask the next question. Keep it concise.",
    wrapup:
      "Provide a concise wrap-up with strengths, risks, and one next step. Do not ask a new question.",
  });

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function text(value, maxLength) {
    return typeof value === "string" ? value.slice(0, maxLength) : "";
  }

  function clampQuestionCount(value) {
    const count = Math.round(Number(value));
    if (!Number.isFinite(count)) return LIMITS.defaultQuestions;
    return Math.max(LIMITS.minQuestions, Math.min(LIMITS.maxQuestions, count));
  }

  function normalizeFocusAreas(value) {
    return String(value || "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }

  function formatCount(length, max) {
    return `${length.toLocaleString("en-US")} / ${max.toLocaleString("en-US")}`;
  }

  /*
   * Session state machine
   *
   *   idle --beginSession--> active, pending "start"
   *   pending --recordReply--> waiting for an answer (or complete after "wrapup")
   *   waiting --recordAnswer--> pending "next" | "wrapup"
   *
   * `pending` names the interviewer turn that is owed. It survives failed
   * requests and page reloads, which is what makes Retry possible.
   */
  function createSession() {
    return {
      active: false,
      outcome: null,
      pending: null,
      asked: 0,
      maxQuestions: LIMITS.defaultQuestions,
      mode: MODES[0],
      jobDescription: "",
      resume: "",
      targetRole: "",
      experienceLevel: "Senior",
      focusAreas: [],
      history: [],
    };
  }

  function beginSession(session, setup) {
    Object.assign(session, createSession(), {
      active: true,
      pending: "start",
      maxQuestions: clampQuestionCount(setup.questionCount),
      mode: MODES.includes(setup.mode) ? setup.mode : MODES[0],
      jobDescription: String(setup.jobDescription || "").trim(),
      resume: String(setup.resume || "").trim(),
      targetRole: String(setup.targetRole || "").trim(),
      experienceLevel: String(setup.experienceLevel || ""),
      focusAreas: normalizeFocusAreas(setup.focusAreas),
    });
    return session;
  }

  function pushTurn(session, role, content) {
    session.history.push({ role, content });
    if (session.history.length > LIMITS.storedHistory) {
      session.history = session.history.slice(-LIMITS.storedHistory);
    }
  }

  function canAnswer(session) {
    return session.active && !session.pending;
  }

  function recordAnswer(session, answer) {
    if (!canAnswer(session)) return false;
    pushTurn(session, "user", answer);
    session.pending = session.asked >= session.maxQuestions ? "wrapup" : "next";
    return true;
  }

  function recordReply(session, reply) {
    if (!session.active || !session.pending) return false;
    pushTurn(session, "assistant", reply);
    if (session.pending === "wrapup") {
      session.active = false;
      session.outcome = "complete";
    } else {
      session.asked += 1;
    }
    session.pending = null;
    return true;
  }

  function endSession(session) {
    session.active = false;
    session.pending = null;
    session.outcome = "ended";
  }

  /** Body for POST /api/interview that asks for the pending interviewer turn. */
  function buildInterviewRequest(session) {
    return {
      jobDescription: session.jobDescription,
      resume: session.resume,
      mode: session.mode,
      focusAreas: session.focusAreas,
      experienceLevel: session.experienceLevel,
      targetRole: session.targetRole,
      questionsRemaining: Math.max(0, session.maxQuestions - session.asked),
      history: session.history.slice(-LIMITS.requestHistory),
      directive: DIRECTIVES[session.pending],
    };
  }

  function describeStatus(session, busy) {
    if (session.active && session.pending) {
      if (!busy) return "The last request did not finish. Press Retry to continue.";
      if (session.pending === "start") return "Starting session...";
      if (session.pending === "wrapup") return "Preparing your wrap-up...";
      return "Interviewer is thinking...";
    }
    if (session.active) {
      return session.asked >= session.maxQuestions
        ? `Final question (${session.asked} of ${session.maxQuestions}). Answer it for your wrap-up.`
        : `Question ${session.asked} of ${session.maxQuestions}.`;
    }
    if (session.outcome === "complete") {
      return "Session complete. Start a new session to practise again.";
    }
    if (session.outcome === "ended") return "Session ended.";
    return "Waiting for setup.";
  }

  function sanitizeTurns(value, roles, maxItems, maxLength) {
    if (!Array.isArray(value)) return [];
    return value
      .filter(
        (item) =>
          isObject(item) &&
          roles.includes(item.role) &&
          typeof item.content === "string" &&
          item.content
      )
      .slice(-maxItems)
      .map((item) => ({ role: item.role, content: item.content.slice(0, maxLength) }));
  }

  /**
   * Turns whatever was found in localStorage into a well-formed state, or null.
   * Stored data is untrusted: it may be stale, hand-edited or from an older version.
   */
  function sanitizeStoredState(stored) {
    if (!isObject(stored)) return null;
    const rawDraft = isObject(stored.draft) ? stored.draft : {};
    const rawSession = isObject(stored.session) ? stored.session : {};
    const rawUi = isObject(stored.ui) ? stored.ui : {};

    const draft = {
      jobDescription: text(rawDraft.jobDescription, LIMITS.jobDescription),
      resume: text(rawDraft.resume, LIMITS.resume),
      answerDraft: text(rawDraft.answerDraft, LIMITS.answer),
      targetRole: text(rawDraft.targetRole, LIMITS.targetRole),
      focusAreas: text(rawDraft.focusAreas, LIMITS.focusAreas),
      experienceLevel: EXPERIENCE_LEVELS.includes(rawDraft.experienceLevel)
        ? rawDraft.experienceLevel
        : "Senior",
      questionCount: clampQuestionCount(rawDraft.questionCount),
      mode: MODES.includes(rawDraft.mode) ? rawDraft.mode : MODES[0],
    };

    const session = createSession();
    session.maxQuestions = clampQuestionCount(rawSession.maxQuestions);
    session.asked = Number.isInteger(rawSession.asked)
      ? Math.max(0, Math.min(session.maxQuestions, rawSession.asked))
      : 0;
    session.mode = MODES.includes(rawSession.mode) ? rawSession.mode : draft.mode;
    session.jobDescription = text(rawSession.jobDescription, LIMITS.jobDescription);
    session.resume = text(rawSession.resume, LIMITS.resume);
    session.targetRole = text(rawSession.targetRole, LIMITS.targetRole);
    session.experienceLevel = text(rawSession.experienceLevel, 40) || "Senior";
    session.focusAreas = Array.isArray(rawSession.focusAreas)
      ? rawSession.focusAreas.filter((item) => typeof item === "string").slice(0, 20)
      : [];
    session.history = sanitizeTurns(
      rawSession.history,
      ["user", "assistant"],
      LIMITS.storedHistory,
      LIMITS.answer
    );
    session.outcome = OUTCOMES.includes(rawSession.outcome) ? rawSession.outcome : null;
    session.active =
      rawSession.active === true &&
      session.jobDescription.length >= LIMITS.jobDescriptionMin;

    if (session.active) {
      session.outcome = null;
      const last = session.history[session.history.length - 1];
      if (TURN_KINDS.includes(rawSession.pending)) {
        session.pending = rawSession.pending;
      } else if (!last) {
        session.pending = "start";
      } else if (last.role === "user") {
        // The page was closed while the interviewer's reply was still on its way.
        session.pending = session.asked >= session.maxQuestions ? "wrapup" : "next";
      }
    }

    return {
      draft,
      session,
      messages: sanitizeTurns(
        rawUi.messages,
        ["user", "assistant", "system"],
        LIMITS.uiMessages,
        LIMITS.jobDescription
      ),
    };
  }

  /** Human-readable reason for a failed API response; never throws. */
  function describeFailure(status, body, retryAfterSeconds) {
    const wait =
      Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? ` Try again in ${Math.ceil(retryAfterSeconds)} s.`
        : "";
    if (status === 429) return `Too many requests.${wait || " Wait a moment and try again."}`;
    if (isObject(body) && typeof body.error === "string" && body.error.trim()) {
      return body.error.trim().slice(0, 300);
    }
    if (status === 413) {
      return "That request is too large. Shorten the job description, resume or answer.";
    }
    if (status >= 500) return "The server had a problem. Please try again.";
    return "Interview request failed.";
  }

  /*
   * Coaching feedback formatting
   *
   * Model output is untrusted. It is parsed into a small tree of plain-text
   * nodes with a fixed set of node types; the UI builds DOM elements from that
   * tree and only ever assigns the text through textContent.
   */
  const INLINE_PATTERN = /\*\*([^*\n]+?)\*\*|`([^`\n]+?)`|\*([^*\s](?:[^*\n]*[^*\s])?)\*/g;

  function parseInline(source) {
    const nodes = [];
    let cursor = 0;
    for (const match of source.matchAll(INLINE_PATTERN)) {
      if (match.index > cursor) {
        nodes.push({ type: "text", text: source.slice(cursor, match.index) });
      }
      if (match[1] !== undefined) nodes.push({ type: "strong", text: match[1] });
      else if (match[2] !== undefined) nodes.push({ type: "code", text: match[2] });
      else nodes.push({ type: "em", text: match[3] });
      cursor = match.index + match[0].length;
    }
    if (cursor < source.length) {
      nodes.push({ type: "text", text: source.slice(cursor) });
    }
    return nodes;
  }

  function parseFeedback(source) {
    const blocks = [];
    let paragraph = [];
    let list = null;

    const flushParagraph = () => {
      if (paragraph.length) {
        blocks.push({ type: "p", children: parseInline(paragraph.join("\n")) });
        paragraph = [];
      }
    };
    const flush = () => {
      flushParagraph();
      list = null;
    };
    const addItem = (type, itemText, start) => {
      flushParagraph();
      if (!list || list.type !== type) {
        list = { type, start, items: [] };
        blocks.push(list);
      }
      list.items.push(parseInline(itemText));
    };

    for (const rawLine of String(source || "").split(/\r?\n/)) {
      const line = rawLine.trimEnd();
      let match;
      if (!line.trim()) {
        flush();
      } else if ((match = /^\s*[-*\u2022]\s+(.+)$/.exec(line))) {
        addItem("ul", match[1], 1);
      } else if ((match = /^\s*(\d{1,3})[.)]\s+(.+)$/.exec(line))) {
        addItem("ol", match[2], Number(match[1]));
      } else if ((match = /^\s*#{1,6}\s+(.+)$/.exec(line))) {
        flush();
        blocks.push({
          type: "p",
          children: [{ type: "strong", text: match[1].replace(/\*\*/g, "") }],
        });
      } else {
        list = null;
        paragraph.push(line);
      }
    }
    flush();
    return blocks;
  }

  return {
    LIMITS,
    MODES,
    DIRECTIVES,
    clampQuestionCount,
    normalizeFocusAreas,
    formatCount,
    createSession,
    beginSession,
    canAnswer,
    recordAnswer,
    recordReply,
    endSession,
    buildInterviewRequest,
    describeStatus,
    sanitizeStoredState,
    describeFailure,
    parseFeedback,
  };
});
