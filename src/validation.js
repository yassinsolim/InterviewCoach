"use strict";

const LIMITS = Object.freeze({
  bodyBytes: 256 * 1024,
  jobDescriptionMin: 40,
  jobDescription: 6000,
  resume: 6000,
  answer: 4000,
  directive: 800,
  targetRole: 120,
  experienceLevel: 40,
  focusAreas: 8,
  focusArea: 60,
  historyTurns: 12,
  maxQuestions: 10,
  apiKeyMin: 10,
  apiKeyMax: 200,
});

const MODES = Object.freeze(["behavioral", "technical", "both"]);
const HISTORY_ROLES = Object.freeze(["user", "assistant"]);

// Control characters other than tab and newline never belong in prompt text.
const CONTROL_CHARS = /[\u0000-\u0008\u000B-\u001F\u007F]/g;

class ValidationError extends Error {}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function cleanText(value) {
  return value.replace(/\r\n?/g, "\n").replace(CONTROL_CHARS, "").trim();
}

function clampText(text, maxLength) {
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength) + "...";
}

/** Optional free text: absent values become "", non-strings are rejected. */
function optionalText(value, name, maxLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new ValidationError(`${name} must be a string.`);
  }
  return clampText(cleanText(value), maxLength);
}

/** Optional text that is embedded in a single prompt line. */
function optionalLine(value, name, maxLength) {
  return optionalText(value, name, maxLength).replace(/\s+/g, " ");
}

function parseFocusAreas(value) {
  if (value === undefined || value === null) return [];
  const items = typeof value === "string" ? value.split(",") : value;
  if (!Array.isArray(items) || items.some((item) => typeof item !== "string")) {
    throw new ValidationError(
      "focusAreas must be a comma separated string or an array of strings."
    );
  }
  return items
    .map((item) => clampText(cleanText(item).replace(/\s+/g, " "), LIMITS.focusArea))
    .filter(Boolean)
    .slice(0, LIMITS.focusAreas);
}

function parseHistory(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new ValidationError("history must be an array.");
  }
  return value
    .slice(-LIMITS.historyTurns)
    .map((turn) => {
      if (
        !isPlainObject(turn) ||
        !HISTORY_ROLES.includes(turn.role) ||
        typeof turn.content !== "string"
      ) {
        throw new ValidationError(
          "history entries must be { role: 'user' | 'assistant', content: string }."
        );
      }
      return {
        role: turn.role,
        content: clampText(cleanText(turn.content), LIMITS.answer),
      };
    })
    .filter((turn) => turn.content);
}

/**
 * Validates and normalises the body of POST /api/interview.
 * Throws ValidationError with a client-safe message on bad input.
 */
function parseInterviewRequest(body) {
  if (!isPlainObject(body)) {
    throw new ValidationError("Request body must be a JSON object.");
  }

  const jobDescription = optionalText(
    body.jobDescription,
    "jobDescription",
    LIMITS.jobDescription
  );
  if (jobDescription.length < LIMITS.jobDescriptionMin) {
    throw new ValidationError("Please provide a fuller job description.");
  }

  let mode = "behavioral";
  if (body.mode !== undefined && body.mode !== null) {
    if (!MODES.includes(body.mode)) {
      throw new ValidationError(`mode must be one of: ${MODES.join(", ")}.`);
    }
    mode = body.mode;
  }

  let questionsRemaining;
  if (body.questionsRemaining !== undefined && body.questionsRemaining !== null) {
    questionsRemaining = body.questionsRemaining;
    if (
      !Number.isInteger(questionsRemaining) ||
      questionsRemaining < 0 ||
      questionsRemaining > LIMITS.maxQuestions
    ) {
      throw new ValidationError(
        `questionsRemaining must be an integer between 0 and ${LIMITS.maxQuestions}.`
      );
    }
  }

  return {
    jobDescription,
    resume: optionalText(body.resume, "resume", LIMITS.resume),
    mode,
    focusAreas: parseFocusAreas(body.focusAreas),
    experienceLevel: optionalLine(
      body.experienceLevel,
      "experienceLevel",
      LIMITS.experienceLevel
    ),
    targetRole: optionalLine(body.targetRole, "targetRole", LIMITS.targetRole),
    questionsRemaining,
    history: parseHistory(body.history),
    directive: optionalText(body.directive, "directive", LIMITS.directive),
  };
}

/** Validates the Gemini API key submitted to POST /api/key. */
function parseApiKey(value) {
  if (typeof value !== "string" || !value.trim()) {
    throw new ValidationError("API key is required.");
  }
  const key = value.trim();
  if (
    key.length < LIMITS.apiKeyMin ||
    key.length > LIMITS.apiKeyMax ||
    !/^[\x21-\x7E]+$/.test(key)
  ) {
    throw new ValidationError("API key format is not valid.");
  }
  return key;
}

module.exports = {
  LIMITS,
  MODES,
  ValidationError,
  parseInterviewRequest,
  parseApiKey,
};
