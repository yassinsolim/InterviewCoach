(function () {
  "use strict";

  const lib = window.InterviewCoachLib;
  const { LIMITS } = lib;
  const byId = (id) => document.getElementById(id);

  const jobDescriptionInput = byId("jobDescription");
  const resumeInput = byId("resume");
  const targetRoleInput = byId("targetRole");
  const experienceLevelSelect = byId("experienceLevel");
  const focusAreasInput = byId("focusAreas");
  const questionCountInput = byId("questionCount");
  const startSessionButton = byId("startSession");
  const resetSessionButton = byId("resetSession");
  const sessionStatus = byId("sessionStatus");
  const chatLog = byId("chatLog");
  const typingIndicator = byId("typingIndicator");
  const userAnswerInput = byId("userAnswer");
  const sendAnswerButton = byId("sendAnswer");
  const retryButton = byId("retryRequest");
  const endSessionButton = byId("endSession");
  const modelStatus = byId("modelStatus");

  const keyModal = byId("keyModal");
  const keyForm = byId("keyForm");
  const adminKeyInput = byId("adminKeyInput");
  const apiKeyInput = byId("apiKeyInput");
  const saveKeyButton = byId("saveKey");
  const cancelKeyButton = byId("cancelKey");
  const keyStatus = byId("keyStatus");

  const modeButtons = Array.from(document.querySelectorAll(".toggle"));
  const counters = Array.from(document.querySelectorAll("[data-count-for]"));

  const STORAGE_KEY = "interviewCoachState";
  const REQUEST_TIMEOUT_MS = 45000;
  const WELCOME_MESSAGE = "Add your job description to begin.";
  const SPEAKERS = { user: "You: ", assistant: "Interviewer: ", system: "Notice: " };
  const INLINE_TAGS = { strong: "strong", em: "em", code: "code" };

  let session = lib.createSession();
  let selectedMode = lib.MODES[0];
  let uiMessages = [];
  let hasKey = false;
  let canSetKey = false;
  // AbortController of the interview request in flight; null when idle.
  let activeRequest = null;
  // One-off hint (validation, configuration) shown instead of the session status.
  let notice = "";

  function persistState() {
    const payload = {
      draft: {
        jobDescription: jobDescriptionInput.value,
        resume: resumeInput.value,
        answerDraft: userAnswerInput.value,
        targetRole: targetRoleInput.value,
        experienceLevel: experienceLevelSelect.value,
        focusAreas: focusAreasInput.value,
        questionCount: questionCountInput.value,
        mode: selectedMode,
      },
      session,
      ui: { messages: uiMessages },
    };

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch (error) {
      // Ignore storage failures (private mode, quota, etc.).
    }
  }

  /** Syncs every control with the current state. Call after any state change. */
  function render() {
    const busy = activeRequest !== null;
    const failed = session.active && Boolean(session.pending) && !busy;

    sessionStatus.textContent = notice || lib.describeStatus(session, busy);
    startSessionButton.disabled = busy;
    sendAnswerButton.disabled = !lib.canAnswer(session);
    endSessionButton.disabled = !session.active;
    retryButton.hidden = !failed;
    typingIndicator.hidden = !busy;
    chatLog.setAttribute("aria-busy", String(busy));
    persistState();
  }

  function updateCounters() {
    counters.forEach((counter) => {
      const field = byId(counter.dataset.countFor);
      const max = Number(field.getAttribute("maxlength"));
      counter.textContent = lib.formatCount(field.value.length, max);
      counter.classList.toggle("at-limit", field.value.length >= max);
    });
  }

  function appendInline(parent, nodes) {
    nodes.forEach((node) => {
      if (node.type === "text") {
        parent.appendChild(document.createTextNode(node.text));
        return;
      }
      const element = document.createElement(INLINE_TAGS[node.type]);
      element.textContent = node.text;
      parent.appendChild(element);
    });
  }

  /** Renders model output as formatted text without ever parsing it as HTML. */
  function appendFeedback(parent, content) {
    lib.parseFeedback(content).forEach((block) => {
      if (block.type === "p") {
        const paragraph = document.createElement("p");
        appendInline(paragraph, block.children);
        parent.appendChild(paragraph);
        return;
      }
      const list = document.createElement(block.type === "ol" ? "ol" : "ul");
      if (block.type === "ol" && block.start !== 1) {
        list.setAttribute("start", String(block.start));
      }
      block.items.forEach((item) => {
        const listItem = document.createElement("li");
        appendInline(listItem, item);
        list.appendChild(listItem);
      });
      parent.appendChild(list);
    });
  }

  function renderMessage(role, content) {
    const message = document.createElement("div");
    message.className = `message ${role}`;

    const speaker = document.createElement("span");
    speaker.className = "sr-only";
    speaker.textContent = SPEAKERS[role];
    message.appendChild(speaker);

    if (role === "assistant") {
      appendFeedback(message, content);
    } else {
      message.appendChild(document.createTextNode(content));
    }

    chatLog.appendChild(message);
    while (chatLog.children.length > LIMITS.uiMessages) {
      chatLog.removeChild(chatLog.firstElementChild);
    }
    chatLog.scrollTop = chatLog.scrollHeight;
  }

  function addMessage(role, content) {
    uiMessages.push({ role, content });
    if (uiMessages.length > LIMITS.uiMessages) {
      uiMessages = uiMessages.slice(-LIMITS.uiMessages);
    }
    renderMessage(role, content);
  }

  function clearChat() {
    chatLog.replaceChildren();
    uiMessages = [];
  }

  function setMode(mode) {
    selectedMode = mode;
    modeButtons.forEach((button) => {
      const selected = button.dataset.mode === mode;
      button.classList.toggle("active", selected);
      button.setAttribute("aria-checked", String(selected));
      button.setAttribute("tabindex", selected ? "0" : "-1");
    });
  }

  function restoreState() {
    let state = null;
    try {
      state = lib.sanitizeStoredState(JSON.parse(localStorage.getItem(STORAGE_KEY)));
    } catch (error) {
      return false;
    }
    if (!state) return false;

    jobDescriptionInput.value = state.draft.jobDescription;
    resumeInput.value = state.draft.resume;
    userAnswerInput.value = state.draft.answerDraft;
    targetRoleInput.value = state.draft.targetRole;
    focusAreasInput.value = state.draft.focusAreas;
    experienceLevelSelect.value = state.draft.experienceLevel;
    questionCountInput.value = String(state.draft.questionCount);
    setMode(state.draft.mode);

    session = state.session;
    clearChat();
    if (state.messages.length > 0) {
      state.messages.forEach((item) => addMessage(item.role, item.content));
    } else {
      addMessage("system", WELCOME_MESSAGE);
    }
    return true;
  }

  function setKeyStatus(message, isError) {
    keyStatus.textContent = message;
    keyStatus.classList.toggle("error", Boolean(isError));
  }

  function openKeyModal() {
    setKeyStatus("", false);
    if (!keyModal.open) keyModal.showModal();
    adminKeyInput.focus();
  }

  function closeKeyModal() {
    if (keyModal.open) keyModal.close();
  }

  async function readJson(response) {
    try {
      return await response.json();
    } catch (error) {
      return null;
    }
  }

  /** Loads key/model state from the server. Returns false if it is unreachable. */
  async function checkApiStatus() {
    try {
      const response = await fetch("/api/status");
      const data = await readJson(response);
      if (!response.ok || !data) throw new Error("Status unavailable.");
      modelStatus.textContent = `Model: ${data.model}`;
      hasKey = Boolean(data.hasKey);
      canSetKey = Boolean(data.canSetKey);
      return true;
    } catch (error) {
      modelStatus.textContent = "Model: unavailable";
      return false;
    }
  }

  /** Explains a missing key: prompts for it when possible, otherwise says who can fix it. */
  function promptForKey() {
    if (canSetKey) {
      notice = "Add the Gemini API key to start.";
      openKeyModal();
    } else {
      notice =
        "This server has no Gemini API key. Set GEMINI_API_KEY on the server and restart it.";
    }
    render();
  }

  async function saveApiKey() {
    const adminKey = adminKeyInput.value.trim();
    const apiKey = apiKeyInput.value.trim();
    if (!adminKey || !apiKey) {
      setKeyStatus("Enter both the admin key and the Gemini API key.", true);
      (adminKey ? apiKeyInput : adminKeyInput).focus();
      return;
    }

    // Field to return to when the server rejects what was typed into it.
    let rejectedField = null;
    saveKeyButton.disabled = true;
    setKeyStatus("Saving key...", false);
    try {
      const response = await fetch("/api/key", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Admin-Key": adminKey },
        body: JSON.stringify({ apiKey }),
      });

      if (!response.ok) {
        const message =
          response.status === 401
            ? "The admin key is not correct."
            : lib.describeFailure(
                response.status,
                await readJson(response),
                Number(response.headers.get("Retry-After"))
              );
        setKeyStatus(message, true);
        if (response.status === 401) rejectedField = adminKeyInput;
        return;
      }

      hasKey = true;
      notice = "";
      closeKeyModal();
      render();
      // The dialog only restores focus when something had it before it opened.
      if (!document.activeElement || document.activeElement === document.body) {
        startSessionButton.focus({ preventScroll: true });
      }
    } catch (error) {
      setKeyStatus("Could not reach the server. Try again.", true);
    } finally {
      saveKeyButton.disabled = false;
      if (keyModal.open) {
        // Disabling the focused Save button drops focus to <body>; put it back.
        const focusLost = !document.activeElement || document.activeElement === document.body;
        if (rejectedField) rejectedField.focus();
        else if (focusLost) saveKeyButton.focus();
      }
    }
  }

  async function callInterviewApi(body, signal) {
    let response;
    try {
      response = await fetch("/api/interview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    } catch (error) {
      throw new Error("Could not reach the server. Check your connection and try again.");
    }

    const data = await readJson(response);
    if (!response.ok) {
      throw new Error(
        lib.describeFailure(
          response.status,
          data,
          Number(response.headers.get("Retry-After"))
        )
      );
    }
    if (!data || typeof data.text !== "string" || !data.text.trim()) {
      throw new Error("The interviewer sent an empty reply. Please try again.");
    }
    return data.text.trim();
  }

  function cancelActiveRequest() {
    const request = activeRequest;
    activeRequest = null;
    if (request) request.abort();
  }

  /**
   * Moves focus to the next useful control, unless the user is busy in another
   * field or already typing the next answer.
   */
  function focusNextStep() {
    const focused = document.activeElement;
    const movable =
      !focused ||
      focused === document.body ||
      [startSessionButton, sendAnswerButton, retryButton].includes(focused) ||
      (focused === userAnswerInput && !userAnswerInput.value);
    if (!movable) return;
    if (session.pending) retryButton.focus();
    else if (session.active) userAnswerInput.focus();
  }

  /** Requests the pending interviewer turn. Late replies of cancelled requests are dropped. */
  async function requestTurn() {
    const request = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      request.abort();
    }, REQUEST_TIMEOUT_MS);

    activeRequest = request;
    notice = "";
    render();

    try {
      const reply = await callInterviewApi(
        lib.buildInterviewRequest(session),
        request.signal
      );
      if (activeRequest !== request) return;
      lib.recordReply(session, reply);
      addMessage("assistant", reply);
      if (session.outcome === "complete") {
        addMessage("system", "Session complete. Start a new session to practise again.");
      }
    } catch (error) {
      if (activeRequest !== request) return;
      addMessage(
        "system",
        timedOut ? "The request timed out. Press Retry to try again." : error.message
      );
    } finally {
      clearTimeout(timer);
      if (activeRequest === request) {
        activeRequest = null;
        render();
        focusNextStep();
      }
    }
  }

  function resetSession() {
    cancelActiveRequest();
    session = lib.createSession();
    notice = "";
    clearChat();
    addMessage("system", WELCOME_MESSAGE);
    userAnswerInput.value = "";
    updateCounters();
    render();
  }

  async function startSession() {
    if (activeRequest) return;
    if (!hasKey) {
      // The first status check may have failed or the key may have been added since.
      await checkApiStatus();
      if (!hasKey) {
        promptForKey();
        return;
      }
    }

    const jobDescription = jobDescriptionInput.value.trim();
    const tooShort = jobDescription.length < LIMITS.jobDescriptionMin;
    jobDescriptionInput.setAttribute("aria-invalid", String(tooShort));
    if (tooShort) {
      notice = `Please add a fuller job description (at least ${LIMITS.jobDescriptionMin} characters).`;
      render();
      jobDescriptionInput.focus();
      return;
    }

    questionCountInput.value = String(lib.clampQuestionCount(questionCountInput.value));
    lib.beginSession(session, {
      jobDescription,
      resume: resumeInput.value,
      targetRole: targetRoleInput.value,
      experienceLevel: experienceLevelSelect.value,
      focusAreas: focusAreasInput.value,
      questionCount: questionCountInput.value,
      mode: selectedMode,
    });

    clearChat();
    addMessage("system", "Session started. The interviewer is preparing.");
    await requestTurn();
  }

  async function sendAnswer() {
    if (activeRequest) return;
    const answer = userAnswerInput.value.trim();
    if (!answer || !lib.recordAnswer(session, answer)) return;

    addMessage("user", answer);
    userAnswerInput.value = "";
    updateCounters();
    await requestTurn();
  }

  async function retryRequest() {
    if (activeRequest || !session.active || !session.pending) return;
    await requestTurn();
  }

  function endSession() {
    if (!session.active) return;
    cancelActiveRequest();
    lib.endSession(session);
    notice = "";
    addMessage("system", "Session ended. You can start a new one.");
    render();
    // End is disabled now, which would drop keyboard focus to <body>. Do not
    // scroll: on small screens Start is far above the chat the user is reading.
    startSessionButton.focus({ preventScroll: true });
  }

  function onModeKeydown(event) {
    const current = modeButtons.indexOf(event.target);
    if (current === -1) return;
    const last = modeButtons.length - 1;
    let next;
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      next = current === last ? 0 : current + 1;
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      next = current === 0 ? last : current - 1;
    } else if (event.key === "Home") {
      next = 0;
    } else if (event.key === "End") {
      next = last;
    } else {
      return;
    }
    event.preventDefault();
    setMode(modeButtons[next].dataset.mode);
    modeButtons[next].focus();
    persistState();
  }

  function onAnswerKeydown(event) {
    // Enter during IME composition confirms the composed text; it must not send.
    if (event.key !== "Enter" || event.shiftKey || event.isComposing || event.keyCode === 229) {
      return;
    }
    event.preventDefault();
    sendAnswer();
  }

  function bindEvents() {
    modeButtons.forEach((button) => {
      button.addEventListener("click", () => {
        setMode(button.dataset.mode);
        persistState();
      });
      button.addEventListener("keydown", onModeKeydown);
    });

    startSessionButton.addEventListener("click", startSession);
    resetSessionButton.addEventListener("click", resetSession);
    sendAnswerButton.addEventListener("click", sendAnswer);
    retryButton.addEventListener("click", retryRequest);
    endSessionButton.addEventListener("click", endSession);

    [
      jobDescriptionInput,
      resumeInput,
      targetRoleInput,
      focusAreasInput,
      questionCountInput,
      userAnswerInput,
    ].forEach((input) => {
      input.addEventListener("input", () => {
        updateCounters();
        persistState();
      });
    });
    experienceLevelSelect.addEventListener("change", persistState);
    questionCountInput.addEventListener("change", () => {
      questionCountInput.value = String(lib.clampQuestionCount(questionCountInput.value));
      persistState();
    });
    userAnswerInput.addEventListener("keydown", onAnswerKeydown);

    keyForm.addEventListener("submit", (event) => {
      event.preventDefault();
      saveApiKey();
    });
    cancelKeyButton.addEventListener("click", closeKeyModal);
    // Fires for Save, "Not now" and Escape alike: never keep secrets in the form.
    keyModal.addEventListener("close", () => {
      adminKeyInput.value = "";
      apiKeyInput.value = "";
      setKeyStatus("", false);
    });
  }

  async function init() {
    document.documentElement.classList.add("js");
    bindEvents();

    if (!restoreState()) {
      setMode(selectedMode);
      clearChat();
      addMessage("system", WELCOME_MESSAGE);
    }
    updateCounters();
    render();

    Array.from(document.querySelectorAll("[data-reveal]")).forEach((item, index) => {
      setTimeout(() => item.classList.add("is-visible"), 150 * index);
    });

    if ((await checkApiStatus()) && !hasKey) promptForKey();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
