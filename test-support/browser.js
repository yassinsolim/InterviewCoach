"use strict";

/*
 * Minimal browser stand-in for running public/lib.js + public/app.js under
 * node:test without a DOM library. Elements are created from the real
 * public/index.html, so a control that app.js needs but the page lacks fails
 * the test. There is deliberately no HTML parser behind innerHTML: any attempt
 * to render through markup throws.
 */

const fs = require("fs");
const path = require("path");
const vm = require("vm");

const PUBLIC_DIR = path.join(__dirname, "..", "public");
const read = (name) => fs.readFileSync(path.join(PUBLIC_DIR, name), "utf8");

class FakeClassList {
  constructor(element) {
    this.element = element;
  }
  get names() {
    return this.element.className.split(/\s+/).filter(Boolean);
  }
  contains(name) {
    return this.names.includes(name);
  }
  add(name) {
    if (!this.contains(name)) this.element.className = [...this.names, name].join(" ");
  }
  remove(name) {
    this.element.className = this.names.filter((item) => item !== name).join(" ");
  }
  toggle(name, force) {
    const enable = force === undefined ? !this.contains(name) : Boolean(force);
    if (enable) this.add(name);
    else this.remove(name);
    return enable;
  }
}

class FakeText {
  constructor(text) {
    this.nodeType = 3;
    this.text = String(text);
  }
  get textContent() {
    return this.text;
  }
}

class FakeElement {
  constructor(document, tagName) {
    this.nodeType = 1;
    this.ownerDocument = document;
    this.tagName = tagName.toUpperCase();
    this.attributes = {};
    this.childNodes = [];
    this.listeners = {};
    this.className = "";
    this.classList = new FakeClassList(this);
    this.dataset = {};
    this.value = "";
    this.disabled = false;
    this.hidden = false;
    this.open = false;
    this.scrollTop = 0;
    this.scrollHeight = 0;
  }

  get id() {
    return this.attributes.id || "";
  }

  getAttribute(name) {
    return Object.prototype.hasOwnProperty.call(this.attributes, name)
      ? this.attributes[name]
      : null;
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }

  get children() {
    return this.childNodes.filter((node) => node.nodeType === 1);
  }
  get firstElementChild() {
    return this.children[0] || null;
  }
  appendChild(node) {
    this.childNodes.push(node);
    return node;
  }
  removeChild(node) {
    this.childNodes = this.childNodes.filter((child) => child !== node);
    return node;
  }
  replaceChildren(...nodes) {
    this.childNodes = nodes;
  }

  get textContent() {
    return this.childNodes.map((node) => node.textContent).join("");
  }
  set textContent(value) {
    this.childNodes = [new FakeText(value)];
  }

  set innerHTML(value) {
    throw new Error("innerHTML must not be used to render content");
  }
  set outerHTML(value) {
    throw new Error("outerHTML must not be used to render content");
  }
  insertAdjacentHTML() {
    throw new Error("insertAdjacentHTML must not be used to render content");
  }

  addEventListener(type, listener) {
    (this.listeners[type] = this.listeners[type] || []).push(listener);
  }

  /** Runs the listeners and resolves once every async handler has settled. */
  dispatch(type, properties = {}) {
    const event = {
      type,
      target: this,
      defaultPrevented: false,
      preventDefault() {
        event.defaultPrevented = true;
      },
      ...properties,
    };
    const results = (this.listeners[type] || []).map((listener) => listener(event));
    return Promise.all(results).then(() => event);
  }
  click() {
    if (this.disabled) return Promise.resolve(null);
    return this.dispatch("click");
  }
  /** Sets the value the way typing does. */
  type(value) {
    this.value = value;
    return this.dispatch("input");
  }

  focus() {
    this.ownerDocument.activeElement = this;
  }

  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    return this.dispatch("close");
  }
}

function camelCase(name) {
  return name.replace(/-([a-z])/g, (match, letter) => letter.toUpperCase());
}

/** Creates one element per start tag of the page; nesting is not modelled. */
function buildDocument(html) {
  const document = {
    readyState: "complete",
    elements: [],
    createdTags: [],
    listeners: {},
    activeElement: null,
    addEventListener(type, listener) {
      (document.listeners[type] = document.listeners[type] || []).push(listener);
    },
    createElement(tagName) {
      document.createdTags.push(tagName);
      return new FakeElement(document, tagName);
    },
    createTextNode(text) {
      return new FakeText(text);
    },
    getElementById(id) {
      const element = document.elements.find((item) => item.id === id);
      if (!element) throw new Error(`index.html has no element with id "${id}"`);
      return element;
    },
    querySelectorAll(selector) {
      const byClass = /^\.([\w-]+)$/.exec(selector);
      const byAttribute = /^\[([\w-]+)\]$/.exec(selector);
      if (byClass) {
        return document.elements.filter((item) => item.classList.contains(byClass[1]));
      }
      if (byAttribute) {
        return document.elements.filter(
          (item) => item.getAttribute(byAttribute[1]) !== null
        );
      }
      throw new Error(`Unsupported selector in test DOM: ${selector}`);
    },
  };

  let currentSelect = null;
  const tagPattern = /<([a-z][a-z0-9]*)((?:\s+[\w:-]+(?:\s*=\s*"[^"]*")?)*)\s*\/?>/gi;
  for (const [, tagName, attributeText] of html.matchAll(tagPattern)) {
    const element = new FakeElement(document, tagName);
    for (const [, name, value] of attributeText.matchAll(/([\w:-]+)(?:\s*=\s*"([^"]*)")?/g)) {
      element.attributes[name] = value === undefined ? "" : value;
    }
    element.className = element.attributes.class || "";
    element.value = element.attributes.value || "";
    element.disabled = "disabled" in element.attributes;
    element.hidden = "hidden" in element.attributes;
    for (const [name, value] of Object.entries(element.attributes)) {
      if (name.startsWith("data-")) element.dataset[camelCase(name.slice(5))] = value;
    }
    if (element.tagName === "SELECT") currentSelect = element;
    if (element.tagName === "OPTION" && "selected" in element.attributes && currentSelect) {
      currentSelect.value = element.attributes.value;
    }
    document.elements.push(element);
  }

  document.documentElement = document.elements.find((item) => item.tagName === "HTML");
  document.body = document.elements.find((item) => item.tagName === "BODY");
  document.activeElement = document.body;
  return document;
}

function createStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    data,
    failWrites: false,
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem(key, value) {
      if (this.failWrites) throw new Error("QuotaExceededError");
      data.set(key, String(value));
    },
    removeItem: (key) => data.delete(key),
  };
}

function jsonResponse(status, body, headers = {}) {
  const lowered = Object.fromEntries(
    Object.entries(headers).map(([name, value]) => [name.toLowerCase(), String(value)])
  );
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => lowered[name.toLowerCase()] ?? null },
    json: async () => {
      if (typeof body === "string") throw new SyntaxError("Unexpected token <");
      return body;
    },
  };
}

/**
 * Loads the real client scripts into a fresh fake page.
 *
 * `api` holds one handler per endpoint; tests replace handlers to script the
 * server (pass `handlers` to replace them before the page boots). Each handler
 * returns jsonResponse(...) or a promise of it. Timers are captured instead of
 * scheduled so tests fire them explicitly.
 */
async function loadApp({ storage = createStorage(), status, handlers } = {}) {
  const document = buildDocument(read("index.html"));
  const timers = [];
  const api = {
    calls: [],
    status: () =>
      jsonResponse(200, status || { hasKey: true, canSetKey: true, model: "fake-model" }),
    interview: () => jsonResponse(200, { text: "Tell me about yourself." }),
    key: () => jsonResponse(200, { ok: true }),
    ...handlers,
  };

  async function fetch(url, init = {}) {
    const call = {
      url,
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body ? JSON.parse(init.body) : undefined,
      signal: init.signal,
    };
    api.calls.push(call);
    if (url === "/api/status") return api.status(call);
    if (url === "/api/key") return api.key(call);
    if (url === "/api/interview") return api.interview(call);
    throw new TypeError(`Unexpected request to ${url}`);
  }

  const context = vm.createContext({
    document,
    localStorage: storage,
    fetch,
    AbortController,
    setTimeout(callback, delay) {
      const timer = { callback, delay, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      if (timer) timer.cleared = true;
    },
  });
  context.window = context;

  vm.runInContext(read("lib.js"), context, { filename: "public/lib.js" });
  vm.runInContext(read("app.js"), context, { filename: "public/app.js" });

  const page = {
    document,
    storage,
    api,
    timers,
    el: (id) => document.getElementById(id),
    /** Lets pending promise chains (fetch replies, handlers) run to completion. */
    async settle() {
      for (let round = 0; round < 5; round += 1) {
        await new Promise((resolve) => setImmediate(resolve));
      }
    },
    /** Chat messages as plain data: role, visible text and the element tags used. */
    messages() {
      return page.el("chatLog").children.map((message) => {
        const [speaker, ...content] = message.childNodes;
        const tags = [];
        const collect = (node) => {
          if (node.nodeType !== 1) return;
          tags.push(node.tagName.toLowerCase());
          node.childNodes.forEach(collect);
        };
        content.forEach(collect);
        return {
          role: message.className.replace("message ", ""),
          speaker: speaker.textContent,
          text: content.map((node) => node.textContent).join(""),
          tags,
        };
      });
    },
    interviewCalls: () => api.calls.filter((call) => call.url === "/api/interview"),
    stored: () => JSON.parse(storage.getItem("interviewCoachState")),
    /** Fires the pending client-side request timeout. */
    fireRequestTimeout() {
      const timer = timers.find((item) => !item.cleared && item.delay >= 10000);
      if (!timer) throw new Error("No request timeout is pending");
      timer.cleared = true;
      timer.callback();
    },
  };

  await page.settle();
  return page;
}

module.exports = { loadApp, createStorage, jsonResponse, read };
