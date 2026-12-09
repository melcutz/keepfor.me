// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createFakeClock, createFakeDocument, flushMicrotasks } from "./fake-dom.mjs";

const sidepanelHtml = fs.readFileSync(
  new URL("../sidepanel.html", import.meta.url),
  "utf8"
);

async function loadSidepanelOffline(
  t,
  {
    localStore = {},
    isOnline = true,
    tabs = [
      { url: "https://example.com/one", title: "One Tab", favIconUrl: "" },
      { url: "https://example.com/two", title: "Two Tab", favIconUrl: "" },
    ],
    fetchImpl,
    tag = "sp",
  } = {}
) {
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    chrome: globalThis.chrome,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    Date: globalThis.Date,
    navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };

  const clock = createFakeClock(20000);
  const doc = createFakeDocument();
  doc.loadHtml(sidepanelHtml);

  let online = isOnline;
  const winListeners = {};
  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.Date = clock.Date;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    get: () => ({ onLine: online }),
  });
  globalThis.window = {
    addEventListener: (ev, fn) => {
      (winListeners[ev] ||= []).push(fn);
    },
  };
  globalThis.document = doc;
  globalThis.fetch =
    fetchImpl ||
    (async () => ({
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ is_new: true }),
      text: async () => JSON.stringify({ is_new: true }),
    }));

  t.after(() => {
    clock.clearAll();
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    globalThis.fetch = prev.fetch;
    globalThis.chrome = prev.chrome;
    globalThis.setTimeout = prev.setTimeout;
    globalThis.clearTimeout = prev.clearTimeout;
    globalThis.Date = prev.Date;
    if (prev.navigatorDesc) {
      Object.defineProperty(globalThis, "navigator", prev.navigatorDesc);
    }
  });

  globalThis.chrome = {
    tabs: { query: async () => tabs },
    permissions: {
      contains: async () => true,
      request: async () => true,
    },
    history: { search: async () => [] },
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (k in localStore) out[k] = structuredClone(localStore[k]);
          }
          return out;
        },
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) {
            localStore[k] = structuredClone(v);
          }
        },
        remove: async (keys) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete localStore[k];
        },
      },
      sync: {
        remove: async () => {},
      },
    },
  };

  await import(`../sidepanel.js?case=${tag}_${Math.random()}`);
  await flushMicrotasks();

  return {
    doc,
    clock,
    localStore,
    el: (id) => doc.getElementById(id),
    setOnline: (v) => {
      online = Boolean(v);
    },
    setFetch: (fn) => {
      globalThis.fetch = fn;
    },
    dispatchOnline: async () => {
      for (const fn of [...(winListeners["online"] || [])]) {
        await fn({ type: "online" });
      }
    },
  };
}

test("sidepanel tabs batch save while offline queues all selected URLs and shows friendly message", async (t) => {
  const s = await loadSidepanelOffline(t, {
    tag: "tabs_offline",
    isOnline: false,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_test",
    },
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });

  s.el("tabs-tags").value = "batch, tabs";
  await s.el("tabs-save").click();
  await flushMicrotasks();

  assert.strictEqual(
    s.el("tabs-prog").querySelector(".msg-text").textContent,
    "You're offline. Keepfor will save these when you're back online."
  );
  assert.strictEqual(s.el("tabs-err").style.display, "none");
  assert.strictEqual(s.doc.body.textContent.includes("Failed to fetch"), false);

  const queue = s.localStore.kfmOfflineQueue;
  assert.strictEqual(queue.length, 2);
  assert.strictEqual(queue[0].url, "https://example.com/one");
  assert.deepStrictEqual(queue[0].tags, ["batch", "tabs"]);
  assert.strictEqual(queue[1].url, "https://example.com/two");
});

test("sidepanel history batch save queues remaining unsaved URLs after mid-batch network failure", async (t) => {
  let callCount = 0;
  const s = await loadSidepanelOffline(t, {
    tag: "hist_mid_fail",
    isOnline: true,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_test",
    },
    fetchImpl: async (_url, init) => {
      callCount += 1;
      const body = JSON.parse(init.body);
      if (body.url === "https://example.com/h1") {
        return {
          ok: true,
          status: 200,
          headers: { get: () => "application/json" },
          json: async () => ({ is_new: true }),
        };
      }
      throw new TypeError("Failed to fetch");
    },
  });

  s.el("hist-list").innerHTML = `
    <label class="item"><input type="checkbox" checked><span class="t">H1</span></label>
    <label class="item"><input type="checkbox" checked><span class="t">H2</span></label>
    <label class="item"><input type="checkbox" checked><span class="t">H3</span></label>
  `;
  const inputs = s.el("hist-list").querySelectorAll("input");
  inputs[0].checked = true;
  inputs[0]._row = { url: "https://example.com/h1", title: "H1" };
  inputs[1].checked = true;
  inputs[1]._row = { url: "https://example.com/h2", title: "H2" };
  inputs[2].checked = true;
  inputs[2]._row = { url: "https://example.com/h3", title: "H3" };

  s.el("hist-tags").value = "hist";
  await s.el("hist-save").click();
  await flushMicrotasks();

  assert.strictEqual(
    s.el("hist-prog").querySelector(".msg-text").textContent,
    "You're offline. Keepfor will save these when you're back online."
  );
  assert.strictEqual(s.el("hist-err").style.display, "none");
  assert.strictEqual(s.doc.body.textContent.includes("Failed to fetch"), false);

  const queue = s.localStore.kfmOfflineQueue;
  assert.strictEqual(queue.length, 2);
  assert.strictEqual(queue[0].url, "https://example.com/h2");
  assert.strictEqual(queue[1].url, "https://example.com/h3");
  assert.deepStrictEqual(queue[0].tags, ["hist"]);

  // Verify drain when online saves remaining URLs
  const drainedUrls = [];
  s.setFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    drainedUrls.push(body.url);
    return {
      ok: true,
      status: 200,
      headers: { get: () => "application/json" },
      json: async () => ({ is_new: true }),
    };
  });
  await s.dispatchOnline();
  await flushMicrotasks();
  assert.deepStrictEqual(drainedUrls, [
    "https://example.com/h2",
    "https://example.com/h3",
  ]);
  assert.strictEqual(s.localStore.kfmOfflineQueue.length, 0);
});

test("sidepanel search while offline shows friendly message instead of raw fetch error", async (t) => {
  const s = await loadSidepanelOffline(t, {
    tag: "search_offline",
    isOnline: false,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_test",
    },
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });

  s.el("s-q").value = "javascript";
  await s.el("s-go").click();
  await flushMicrotasks();

  const errBox = s.el("s-list").querySelector(".err");
  assert.ok(errBox);
  assert.strictEqual(
    errBox.querySelector(".msg-text").textContent,
    "You're offline. Search requires a connection."
  );
  assert.strictEqual(s.doc.body.textContent.includes("Failed to fetch"), false);
});

test("sidepanel 401 on PAT search or batch save clears patToken and keeps workerUrl and offline queue", async (t) => {
  const s = await loadSidepanelOffline(t, {
    tag: "sp_401_pat",
    isOnline: true,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_revoked",
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ detail: "Invalid token" }),
    }),
  });

  s.el("s-q").value = "notes";
  await s.el("s-go").click();
  await flushMicrotasks();

  assert.strictEqual(s.localStore.patToken, undefined);
  assert.strictEqual(s.localStore.workerUrl, "https://app.keepfor.me");
  assert.strictEqual(s.localStore.kfmSignedOut?.mode, "pat");

  s.localStore.patToken = "kfm_live_revoked_2";
  delete s.localStore.kfmSignedOut;
  await s.el("tabs-save").click();
  await flushMicrotasks();

  assert.strictEqual(s.localStore.patToken, undefined);
  assert.strictEqual(s.localStore.workerUrl, "https://app.keepfor.me");
  assert.strictEqual(s.localStore.kfmSignedOut?.mode, "pat");
});
