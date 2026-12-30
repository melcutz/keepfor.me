// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { computePatAccountId } from "../lib/auth.js";
import { createFakeClock, flushMicrotasks } from "./fake-dom.mjs";

async function loadBackgroundHarness(
  t,
  { localStore = {}, isOnline = true, fetchImpl, tag = "bg" } = {}
) {
  const prev = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    Date: globalThis.Date,
    addEventListener: globalThis.addEventListener,
    navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  };

  const clock = createFakeClock(10000);
  let online = isOnline;
  const listeners = {
    onInstalled: [],
    onStartup: [],
    onMessage: [],
    onClicked: [],
    globalOnline: [],
  };
  const badgeHistory = [];

  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.Date = clock.Date;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    get: () => ({ onLine: online }),
  });
  globalThis.addEventListener = (ev, fn) => {
    if (ev === "online") listeners.globalOnline.push(fn);
  };
  globalThis.fetch =
    fetchImpl ||
    (async () => ({
      ok: true,
      status: 200,
      json: async () => ({ is_new: true }),
      text: async () => JSON.stringify({ is_new: true }),
    }));

  globalThis.chrome = {
    runtime: {
      onInstalled: { addListener: (fn) => listeners.onInstalled.push(fn) },
      onStartup: { addListener: (fn) => listeners.onStartup.push(fn) },
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
    },
    contextMenus: {
      create: () => {},
      onClicked: { addListener: (fn) => listeners.onClicked.push(fn) },
    },
    action: {
      setBadgeText: ({ text }) => badgeHistory.push({ type: "text", text }),
      setBadgeBackgroundColor: ({ color }) =>
        badgeHistory.push({ type: "color", color }),
    },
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
        get: async () => ({}),
        remove: async () => {},
      },
    },
  };

  t.after(() => {
    clock.clearAll();
    globalThis.chrome = prev.chrome;
    globalThis.fetch = prev.fetch;
    globalThis.setTimeout = prev.setTimeout;
    globalThis.clearTimeout = prev.clearTimeout;
    globalThis.Date = prev.Date;
    globalThis.addEventListener = prev.addEventListener;
    if (prev.navigatorDesc) {
      Object.defineProperty(globalThis, "navigator", prev.navigatorDesc);
    }
  });

  const bg = await import(`../background.js?case=${tag}_${Math.random()}`);
  await flushMicrotasks();

  return {
    bg,
    clock,
    localStore,
    badgeHistory,
    setOnline: (v) => {
      online = Boolean(v);
    },
    setFetch: (fn) => {
      globalThis.fetch = fn;
    },
    triggerContextMenu: async (info, tab) => {
      for (const fn of listeners.onClicked) {
        await fn(info, tab);
      }
    },
    triggerOnline: async () => {
      for (const fn of listeners.globalOnline) {
        await fn({ type: "online" });
      }
    },
    triggerStartup: async () => {
      for (const fn of listeners.onStartup) {
        await fn();
      }
    },
    sendMessage: (msg) =>
      new Promise((resolve) => {
        for (const fn of listeners.onMessage) {
          fn(msg, {}, (resp) => resolve(resp));
        }
      }),
  };
}

test("context-menu save while offline queues item, sets honest queued badge, and drains on online", async (t) => {
  const saveRequests = [];
  const h = await loadBackgroundHarness(t, {
    tag: "ctx_offline",
    isOnline: false,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_test",
    },
    fetchImpl: async (url, init) => {
      saveRequests.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        json: async () => ({ is_new: true }),
      };
    },
  });

  await h.triggerContextMenu(
    { menuItemId: "kfm-save-page" },
    { url: "https://example.com/ctx-offline", title: "Ctx Offline" }
  );
  await flushMicrotasks();

  assert.strictEqual(saveRequests.length, 0);
  assert.strictEqual(h.localStore.kfmLast, undefined);
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(
    h.localStore.kfmOfflineQueue[0].url,
    "https://example.com/ctx-offline"
  );
  assert.deepStrictEqual(
    h.badgeHistory.slice(-2),
    [
      { type: "text", text: "\u2026" },
      { type: "color", color: "#64748b" },
    ]
  );

  h.setOnline(true);
  await h.triggerOnline();
  await flushMicrotasks();

  assert.strictEqual(saveRequests.length, 1);
  assert.strictEqual(saveRequests[0].body.url, "https://example.com/ctx-offline");
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 0);
  assert.strictEqual(h.localStore.kfmLast.ok, true);
  assert.strictEqual(h.localStore.kfmLast.is_new, true);
  assert.deepStrictEqual(
    h.badgeHistory.slice(-2),
    [
      { type: "text", text: "✓" },
      { type: "color", color: "#2563eb" },
    ]
  );
});

test("kfm-drain-queue message drains queued item once even under double trigger", async (t) => {
  const saveRequests = [];
  const h = await loadBackgroundHarness(t, {
    tag: "drain_msg",
    isOnline: true,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-token",
        user: "tester",
      },
      kfmOfflineQueue: [
        {
          id: "q_msg_1",
          url: "https://example.com/wake-save",
          title: "Wake Save",
          tags: ["wake", "test"],
          queuedAt: 9000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:tester",
        },
      ],
    },
    fetchImpl: async (url, init) => {
      saveRequests.push({ url, body: JSON.parse(init.body) });
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: {
              content: [{ type: "text", text: JSON.stringify({ is_new: true }) }],
            },
          }),
      };
    },
  });

  // Top-level startup already drained the item once
  assert.strictEqual(saveRequests.length, 1);
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 0);
  assert.strictEqual(h.localStore.kfmLast.ok, true);

  // Now re-seed queue and simulate concurrent kfm-drain-queue + onStartup wakes
  h.localStore.kfmOfflineQueue = [
    {
      id: "q_msg_2",
      url: "https://example.com/wake-save-2",
      title: "Wake Save 2",
      tags: ["t1"],
      queuedAt: 9500,
      attempts: 0,
      accountId: "oauth:https://app.keepfor.me:tester",
    },
  ];

  const [r1, r2] = await Promise.all([
    h.sendMessage({ type: "kfm-drain-queue" }),
    h.sendMessage({ type: "kfm-drain-queue" }),
    h.triggerStartup(),
  ]);
  await flushMicrotasks();

  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(saveRequests.length, 2);
  assert.strictEqual(
    saveRequests[1].body.params.arguments.url,
    "https://example.com/wake-save-2"
  );
  assert.deepStrictEqual(saveRequests[1].body.params.arguments.tags, ["t1"]);
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 0);
});

test("context-menu save when online-but-unreachable queues without raw error in kfmLast", async (t) => {
  const h = await loadBackgroundHarness(t, {
    tag: "ctx_unreachable",
    isOnline: true,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_test",
    },
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });

  await h.triggerContextMenu(
    { menuItemId: "kfm-save-link", linkUrl: "https://example.com/link-down" },
    {}
  );
  await flushMicrotasks();

  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(
    h.localStore.kfmOfflineQueue[0].url,
    "https://example.com/link-down"
  );
  assert.strictEqual(h.localStore.kfmLast, undefined);
  assert.deepStrictEqual(
    h.badgeHistory.slice(-2),
    [
      { type: "text", text: "\u2026" },
      { type: "color", color: "#64748b" },
    ]
  );
});

test("background 401 in PAT mode clears patToken and keeps workerUrl and offline queue", async (t) => {
  const patAccountId = await computePatAccountId(
    "https://app.keepfor.me",
    "kfm_live_revoked"
  );
  const h = await loadBackgroundHarness(t, {
    tag: "bg_401_pat",
    isOnline: true,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_revoked",
      kfmOfflineQueue: [
        {
          id: "q_bg_401",
          url: "https://example.com/bg-queued",
          title: "BG Queued",
          tags: [],
          queuedAt: 9000,
          attempts: 0,
          accountId: patAccountId,
        },
      ],
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ detail: "Invalid token" }),
    }),
  });

  assert.strictEqual(h.localStore.patToken, undefined);
  assert.strictEqual(h.localStore.workerUrl, "https://app.keepfor.me");
  assert.strictEqual(h.localStore.kfmSignedOut?.mode, "pat");
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(h.localStore.kfmLast?.status, 401);
});

test("context-menu save records id and is_new consistently for new, duplicate, and missing is_new", async (t) => {
  const h = await loadBackgroundHarness(t, {
    tag: "ctx_id_is_new",
    isOnline: true,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-token",
        user: "tester",
      },
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      const targetUrl = body.params.arguments.url;
      if (targetUrl.endsWith("/new")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      id: "item-ctx-new",
                      url: targetUrl,
                      status: "queued",
                      is_new: true,
                    }),
                  },
                ],
              },
            }),
        };
      }
      if (targetUrl.endsWith("/dupe")) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              jsonrpc: "2.0",
              id: 2,
              result: {
                content: [
                  {
                    type: "text",
                    text: JSON.stringify({
                      id: "item-ctx-dupe",
                      url: targetUrl,
                      status: "ready",
                      is_new: false,
                    }),
                  },
                ],
              },
            }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            result: {
              content: [{ type: "text", text: JSON.stringify({ id: "item-ctx-missing", status: "queued" }) }],
            },
          }),
      };
    },
  });

  await h.triggerContextMenu({ menuItemId: "kfm-save-page" }, { url: "https://example.com/new" });
  await flushMicrotasks();
  assert.strictEqual(h.localStore.kfmLast.ok, true);
  assert.strictEqual(h.localStore.kfmLast.id, "item-ctx-new");
  assert.strictEqual(h.localStore.kfmLast.is_new, true);

  await h.triggerContextMenu({ menuItemId: "kfm-save-page" }, { url: "https://example.com/dupe" });
  await flushMicrotasks();
  assert.strictEqual(h.localStore.kfmLast.ok, true);
  assert.strictEqual(h.localStore.kfmLast.id, "item-ctx-dupe");
  assert.strictEqual(h.localStore.kfmLast.is_new, false);

  await h.triggerContextMenu({ menuItemId: "kfm-save-page" }, { url: "https://example.com/missing" });
  await flushMicrotasks();
  assert.strictEqual(h.localStore.kfmLast.ok, true);
  assert.strictEqual(h.localStore.kfmLast.id, "item-ctx-missing");
  assert.strictEqual(h.localStore.kfmLast.is_new, true);
});
