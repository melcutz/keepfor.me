// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import fs from "node:fs";
import vm from "node:vm";
import * as authLib from "../lib/auth.js";
import * as dismissLib from "../lib/dismiss.js";
import * as offlineQueueLib from "../lib/offline-queue.js";

const MAX_HTML_TOKENS = 20000;
const MAX_ATTRS_PER_TAG = 200;
const MAX_DOM_DEPTH = 256;
const MAX_TIMERS = 1000;
const MAX_TIMER_TICKS = 1000;

export function createFakeClock(initialNow = Date.now()) {
  let now = initialNow;
  let nextId = 1;
  const timers = [];

  function setFakeTimeout(fn, ms = 0) {
    if (timers.length >= MAX_TIMERS) {
      throw new Error(`Fake clock timer limit (${MAX_TIMERS}) exceeded`);
    }
    const id = nextId++;
    const delay = Math.max(0, Number(ms) || 0);
    timers.push({
      id,
      fn,
      ms: delay,
      runAt: now + delay,
      cleared: false,
      ran: false,
    });
    return id;
  }

  function clearFakeTimeout(id) {
    for (const t of timers) {
      if (t.id === id) t.cleared = true;
    }
  }

  async function tick(ms = 0) {
    const target = now + Math.max(0, Number(ms) || 0);
    let steps = 0;
    while (steps < MAX_TIMER_TICKS) {
      let next = null;
      for (const t of timers) {
        if (!t.cleared && !t.ran && t.runAt <= target) {
          if (!next || t.runAt < next.runAt) next = t;
        }
      }
      if (!next) break;
      steps += 1;
      now = next.runAt;
      next.ran = true;
      if (typeof next.fn === "function") {
        await next.fn();
      }
    }
    if (steps >= MAX_TIMER_TICKS) {
      throw new Error(`Fake clock tick limit (${MAX_TIMER_TICKS}) exceeded`);
    }
    now = target;
  }

  function clearAll() {
    for (const t of timers) t.cleared = true;
    timers.length = 0;
  }

  function activeTimers() {
    return timers.filter((t) => !t.cleared && !t.ran);
  }

  class FakeDate extends Date {
    constructor(...args) {
      if (args.length === 0) {
        super(now);
      } else {
        super(...args);
      }
    }
    static now() {
      return now;
    }
  }

  return {
    timers,
    activeTimers,
    setTimeout: setFakeTimeout,
    clearTimeout: clearFakeTimeout,
    tick,
    clearAll,
    now: () => now,
    advanceBy: (ms) => {
      now += Math.max(0, Number(ms) || 0);
    },
    Date: FakeDate,
  };
}

export async function flushMicrotasks(turns = 5) {
  const cap = Math.min(Math.max(1, turns), 50);
  for (let i = 0; i < cap; i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function matchesSelector(el, selector) {
  if (!el || typeof selector !== "string") return false;
  const s = selector.trim();
  if (s.includes(",")) {
    return s.split(",").some((part) => matchesSelector(el, part));
  }
  if (s.startsWith("#")) {
    return el.id === s.slice(1);
  }
  if (s.startsWith(".")) {
    return el.classList.contains(s.slice(1));
  }
  const attrMatch = s.match(/^([a-z0-9-]+)?\[([^=\]]+)=["']?([^"'\]]+)["']?\]$/i);
  if (attrMatch) {
    const [, tag, attr, val] = attrMatch;
    if (tag && el.tagName.toLowerCase() !== tag.toLowerCase()) return false;
    return el.getAttribute(attr) === val;
  }
  return el.tagName.toLowerCase() === s.toLowerCase();
}

export function createFakeDocument() {
  const byId = new Map();
  const doc = {};

  function unregisterIds(node, depth = 0, seen = new Set()) {
    if (!node || depth > MAX_DOM_DEPTH || seen.has(node)) return;
    seen.add(node);
    if (node.id && byId.get(node.id) === node) byId.delete(node.id);
    for (const c of node.children || []) unregisterIds(c, depth + 1, seen);
  }

  function assertNoCycle(parent, child) {
    if (child === parent) throw new Error("Cannot append node to itself");
    let cur = parent;
    let depth = 0;
    while (cur && depth < MAX_DOM_DEPTH) {
      if (cur === child) throw new Error("Cycle detected in fake DOM");
      cur = cur.parentNode;
      depth += 1;
    }
  }

  function makeElement(tagName = "div") {
    const attrs = new Map();
    const listeners = {};
    const classes = new Set();
    let rawText = "";
    let rawHtml = "";

    const el = {
      tagName: tagName.toUpperCase(),
      ownerDocument: null,
      parentNode: null,
      children: [],
      style: {},
      dataset: {},
      value: "",
      disabled: false,
      get id() {
        return attrs.get("id") || "";
      },
      set id(val) {
        if (val) {
          attrs.set("id", String(val));
          byId.set(String(val), el);
        } else {
          attrs.delete("id");
        }
      },
      get type() {
        return attrs.get("type") || "";
      },
      set type(val) {
        attrs.set("type", String(val));
      },
      get title() {
        return attrs.get("title") || "";
      },
      set title(val) {
        attrs.set("title", String(val));
      },
      get ariaLabel() {
        return attrs.get("aria-label") || "";
      },
      set ariaLabel(val) {
        attrs.set("aria-label", String(val));
      },
      get href() {
        return attrs.get("href") || "";
      },
      set href(val) {
        attrs.set("href", String(val));
      },
      get className() {
        return [...classes].join(" ");
      },
      set className(val) {
        classes.clear();
        for (const c of String(val || "").split(/\s+/).filter(Boolean)) {
          classes.add(c);
        }
        attrs.set("class", [...classes].join(" "));
      },
      classList: {
        add: (...c) => {
          c.forEach((x) => classes.add(x));
          attrs.set("class", [...classes].join(" "));
        },
        remove: (...c) => {
          c.forEach((x) => classes.delete(x));
          attrs.set("class", [...classes].join(" "));
        },
        contains: (c) => classes.has(c),
      },
      setAttribute(name, val) {
        const k = String(name);
        const v = String(val);
        attrs.set(k, v);
        if (k === "id") byId.set(v, el);
        if (k === "class") el.className = v;
        if (k === "checked") el.checked = true;
        if (k.startsWith("data-")) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          el.dataset[camel] = v;
        }
      },
      getAttribute(name) {
        return attrs.has(String(name)) ? attrs.get(String(name)) : null;
      },
      removeAttribute(name) {
        const k = String(name);
        const prev = attrs.get(k);
        attrs.delete(k);
        if (k === "id" && prev && byId.get(prev) === el) {
          byId.delete(prev);
        }
        if (k === "class") {
          classes.clear();
        }
        if (k === "checked") {
          el.checked = false;
        }
        if (k.startsWith("data-")) {
          const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
          delete el.dataset[camel];
        }
      },
      get firstChild() {
        return el.children[0] || null;
      },
      appendChild(child) {
        if (!child) return child;
        assertNoCycle(el, child);
        if (child.parentNode && typeof child.parentNode.removeChild === "function") {
          child.parentNode.removeChild(child);
        }
        child.parentNode = el;
        child.ownerDocument = doc;
        el.children.push(child);
        if (child.id) byId.set(child.id, child);
        return child;
      },
      insertBefore(newNode, refNode) {
        if (!refNode) return el.appendChild(newNode);
        assertNoCycle(el, newNode);
        const idx = el.children.indexOf(refNode);
        if (idx === -1) return el.appendChild(newNode);
        if (newNode.parentNode && typeof newNode.parentNode.removeChild === "function") {
          newNode.parentNode.removeChild(newNode);
        }
        newNode.parentNode = el;
        newNode.ownerDocument = doc;
        el.children.splice(idx, 0, newNode);
        if (newNode.id) byId.set(newNode.id, newNode);
        return newNode;
      },
      removeChild(child) {
        const idx = el.children.indexOf(child);
        if (idx !== -1) {
          el.children.splice(idx, 1);
          child.parentNode = null;
          unregisterIds(child);
        }
        return child;
      },
      remove() {
        if (el.parentNode) el.parentNode.removeChild(el);
      },
      get textContent() {
        if (el.children.length > 0) {
          return el.children.map((c) => c.textContent).join("");
        }
        return rawText;
      },
      set textContent(val) {
        rawText = val == null ? "" : String(val);
        el.children = [];
      },
      get innerHTML() {
        return rawHtml;
      },
      set innerHTML(val) {
        rawHtml = String(val || "");
        for (const child of el.children) unregisterIds(child);
        el.children = [];
        parseHtmlInto(el, rawHtml);
      },
      querySelector(sel, depth = 0) {
        if (depth > MAX_DOM_DEPTH) return null;
        for (const child of el.children) {
          if (matchesSelector(child, sel)) return child;
          const nested = child.querySelector(sel, depth + 1);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll(sel, depth = 0) {
        if (depth > MAX_DOM_DEPTH) return [];
        const out = [];
        for (const child of el.children) {
          if (matchesSelector(child, sel)) out.push(child);
          out.push(...child.querySelectorAll(sel, depth + 1));
        }
        return out;
      },
      closest(sel) {
        let cur = el;
        let depth = 0;
        while (cur && depth < MAX_DOM_DEPTH) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
          depth += 1;
        }
        return null;
      },
      addEventListener(ev, fn) {
        (listeners[ev] ||= []).push(fn);
      },
      async click() {
        for (const fn of [...(listeners["click"] || [])]) {
          await fn({ preventDefault: () => {}, stopPropagation: () => {}, target: el });
        }
      },
      async dispatch(ev, extra = {}) {
        for (const fn of [...(listeners[ev] || [])]) {
          await fn({ preventDefault: () => {}, stopPropagation: () => {}, target: el, ...extra });
        }
      },
    };
    el.ownerDocument = doc;
    return el;
  }

  function parseHtmlInto(root, html) {
    const stack = [root];
    const tokenRe = /<(\/?)([a-zA-Z0-9-]+)([^>]*)>|([^<]+)/g;
    const voidTags = new Set(["input", "img", "br", "meta", "link", "path", "rect", "circle", "polyline", "line", "stop"]);
    let match;
    let tokenCount = 0;
    while ((match = tokenRe.exec(html))) {
      if (++tokenCount > MAX_HTML_TOKENS) {
        throw new Error(`Fake DOM HTML token limit (${MAX_HTML_TOKENS}) exceeded`);
      }
      if (match[4] !== undefined) {
        const txt = match[4].replace(/&times;/g, "\u00d7").trim();
        if (txt && stack.length > 0) {
          const cur = stack[stack.length - 1];
          if (cur.children.length === 0) {
            cur.textContent = (cur.textContent ? cur.textContent + " " : "") + txt;
          }
        }
        continue;
      }
      const isClose = match[1] === "/";
      const tag = match[2].toLowerCase();
      const attrStr = match[3] || "";
      if (isClose) {
        if (stack.length > 1 && stack[stack.length - 1].tagName.toLowerCase() === tag) {
          stack.pop();
        }
        continue;
      }
      const el = makeElement(tag);
      const attrRe = /([a-zA-Z0-9-:]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
      let am;
      let attrCount = 0;
      while ((am = attrRe.exec(attrStr))) {
        if (++attrCount > MAX_ATTRS_PER_TAG) {
          throw new Error(`Fake DOM attribute limit (${MAX_ATTRS_PER_TAG}) exceeded`);
        }
        const k = am[1];
        const v = am[2] ?? am[3] ?? am[4] ?? "";
        if (k === "/") continue;
        if (k === "style") {
          for (const decl of v.split(";")) {
            const [prop, pval] = decl.split(":");
            if (prop && pval) {
              const camel = prop.trim().replace(/-([a-z])/g, (_, c) => c.toUpperCase());
              el.style[camel] = pval.trim();
            }
          }
        } else {
          el.setAttribute(k, v);
        }
      }
      stack[stack.length - 1].appendChild(el);
      const selfClosing = attrStr.trim().endsWith("/") || voidTags.has(tag);
      if (!selfClosing) {
        stack.push(el);
      }
    }
  }

  const body = makeElement("body");
  const docListeners = {};
  Object.assign(doc, {
    body,
    byId,
    createElement: (tag) => makeElement(tag),
    getElementById: (id) => byId.get(id) || null,
    querySelector: (sel) => body.querySelector(sel),
    querySelectorAll: (sel) => body.querySelectorAll(sel),
    addEventListener: (ev, fn) => {
      (docListeners[ev] ||= []).push(fn);
    },
    loadHtml: (html) => {
      const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
      body.innerHTML = bodyMatch ? bodyMatch[1] : html;
    },
    dispatchReady: async () => {
      for (const fn of [...(docListeners["DOMContentLoaded"] || [])]) {
        await fn();
      }
    },
  });
  return doc;
}

export function transformPopupImports(popupCode) {
  return popupCode.replace(
    /^\s*import\s*\{([^}]+)\}\s*from\s*["']\.\/lib\/([^"']+)["'];?\s*$/gm,
    (_m, names, file) => `const {${names}} = __libs[${JSON.stringify(file)}];`
  );
}

export function createPopupDomHarness({
  localStore = {},
  syncStore = {},
  fetchImpl,
  onSendMessage,
  tabs = [{ url: "https://example.com/current", title: "Current Page" }],
  permissionsGranted = true,
  isOnline = true,
  useRealTimers = false,
  clock = useRealTimers ? null : createFakeClock(),
} = {}) {
  const doc = createFakeDocument();
  const popupHtml = fs.readFileSync(new URL("../popup.html", import.meta.url), "utf8");
  doc.loadHtml(popupHtml);

  const popupCode = fs.readFileSync(new URL("../popup.js", import.meta.url), "utf8");
  const createdTabs = [];
  let closeCalls = 0;
  let online = isOnline;
  const winListeners = {};
  const storageChangedListeners = [];
  const winObj = {
    close: () => {
      closeCalls += 1;
    },
    addEventListener: (ev, fn) => {
      (winListeners[ev] ||= []).push(fn);
    },
    removeEventListener: (ev, fn) => {
      if (!winListeners[ev]) return;
      winListeners[ev] = winListeners[ev].filter((f) => f !== fn);
    },
    dispatchEvent: async (evOrType) => {
      const evObj = typeof evOrType === "string" ? { type: evOrType } : evOrType;
      const list = [...(winListeners[evObj.type] || [])];
      for (const fn of list) {
        await fn(evObj);
      }
    },
  };

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    Date: clock ? clock.Date : Date,
    Number,
    Map,
    Set,
    navigator: {
      get onLine() {
        return online;
      },
    },
    __libs: {
      "auth.js": authLib,
      "dismiss.js": dismissLib,
      "offline-queue.js": offlineQueueLib,
    },
    setTimeout: useRealTimers ? setTimeout : clock.setTimeout,
    clearTimeout: useRealTimers ? clearTimeout : clock.clearTimeout,
    window: winObj,
    addEventListener: winObj.addEventListener,
    removeEventListener: winObj.removeEventListener,
    dispatchEvent: winObj.dispatchEvent,
    document: doc,
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({}) })),
    chrome: {
      tabs: {
        query: (_q, cb) => cb(tabs),
        create: (opts) => createdTabs.push(opts),
      },
      permissions: {
        request: async () => permissionsGranted,
      },
      storage: {
        local: {
          get: (keys, cb) => {
            const out = {};
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) {
              if (k in localStore) out[k] = localStore[k];
            }
            if (cb) cb(out);
            return Promise.resolve(out);
          },
          set: (obj, cb) => {
            Object.assign(localStore, obj);
            if (cb) cb();
            return Promise.resolve();
          },
          remove: (keys, cb) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) delete localStore[k];
            if (cb) cb();
            return Promise.resolve();
          },
        },
        sync: {
          get: (keys, cb) => {
            const out = {};
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) {
              if (k in syncStore) out[k] = syncStore[k];
            }
            if (cb) cb(out);
            return Promise.resolve(out);
          },
          set: (obj, cb) => {
            Object.assign(syncStore, obj);
            if (cb) cb();
            return Promise.resolve();
          },
          remove: (keys, cb) => {
            const list = Array.isArray(keys) ? keys : [keys];
            for (const k of list) delete syncStore[k];
            if (cb) cb();
            return Promise.resolve();
          },
        },
        onChanged: {
          addListener: (fn) => storageChangedListeners.push(fn),
        },
      },
      runtime: {
        sendMessage: (msg, cb) => {
          if (onSendMessage) {
            onSendMessage(msg, cb);
          } else if (cb) {
            cb({ ok: true });
          }
        },
      },
      windows: { WINDOW_ID_CURRENT: -2 },
      sidePanel: { open: async () => {} },
    },
  };
  sandbox.globalThis = sandbox;

  vm.runInNewContext(transformPopupImports(popupCode), sandbox);

  return {
    doc,
    sandbox,
    localStore,
    syncStore,
    createdTabs,
    clock,
    timers: clock ? clock.timers : [],
    clearTimers: () => clock?.clearAll(),
    getCloseCalls: () => closeCalls,
    setOnline: (v) => {
      online = Boolean(v);
    },
    dispatchWindowEvent: (ev) => winObj.dispatchEvent(ev),
    dispatchStorageChanged: async (changes, areaName = "local") => {
      for (const fn of [...storageChangedListeners]) {
        await fn(changes, areaName);
      }
    },
    el: (id) => doc.getElementById(id),
    ready: () => doc.dispatchReady(),
  };
}
