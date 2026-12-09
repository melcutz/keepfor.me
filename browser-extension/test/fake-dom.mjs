// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import fs from "node:fs";
import vm from "node:vm";
import * as dismissLib from "../lib/dismiss.js";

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

  function unregisterIds(node) {
    if (!node) return;
    if (node.id && byId.get(node.id) === node) byId.delete(node.id);
    for (const c of node.children || []) unregisterIds(c);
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
      },
      getAttribute(name) {
        return attrs.has(String(name)) ? attrs.get(String(name)) : null;
      },
      get firstChild() {
        return el.children[0] || null;
      },
      appendChild(child) {
        if (!child) return child;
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
      querySelector(sel) {
        for (const child of el.children) {
          if (matchesSelector(child, sel)) return child;
          const nested = child.querySelector(sel);
          if (nested) return nested;
        }
        return null;
      },
      querySelectorAll(sel) {
        const out = [];
        for (const child of el.children) {
          if (matchesSelector(child, sel)) out.push(child);
          out.push(...child.querySelectorAll(sel));
        }
        return out;
      },
      closest(sel) {
        let cur = el;
        while (cur) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      addEventListener(ev, fn) {
        (listeners[ev] ||= []).push(fn);
      },
      async click() {
        for (const fn of listeners["click"] || []) {
          await fn({ preventDefault: () => {}, stopPropagation: () => {}, target: el });
        }
      },
      async dispatch(ev, extra = {}) {
        for (const fn of listeners[ev] || []) {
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
    while ((match = tokenRe.exec(html))) {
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
      while ((am = attrRe.exec(attrStr))) {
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
      for (const fn of docListeners["DOMContentLoaded"] || []) {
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
  useRealTimers = false,
} = {}) {
  const doc = createFakeDocument();
  const popupHtml = fs.readFileSync(new URL("../popup.html", import.meta.url), "utf8");
  doc.loadHtml(popupHtml);

  const popupCode = fs.readFileSync(new URL("../popup.js", import.meta.url), "utf8");
  const createdTabs = [];
  let closeCalls = 0;
  const timers = [];

  const sandbox = {
    console,
    URL,
    URLSearchParams,
    Date,
    Number,
    Map,
    Set,
    __libs: {
      "dismiss.js": dismissLib,
    },
    setTimeout: useRealTimers
      ? setTimeout
      : (fn, ms) => {
          timers.push({ fn, ms });
          return timers.length;
        },
    clearTimeout: useRealTimers ? clearTimeout : () => {},
    window: {
      close: () => {
        closeCalls += 1;
      },
    },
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
    timers,
    getCloseCalls: () => closeCalls,
    el: (id) => doc.getElementById(id),
    ready: () => doc.dispatchReady(),
  };
}
