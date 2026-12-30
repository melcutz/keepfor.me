// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  MSG_INSUFFICIENT_SCOPE,
  MSG_PLAN_LIMIT,
  QUEUE_STORAGE_KEY,
  createOfflineQueue,
  isAuthError,
  isInsufficientScopeError,
  isNetworkError,
  isNonRetryableQueueError,
  isPlanLimitError,
} from "../lib/offline-queue.js";
import {
  parseMcpResult,
  parseMcpSearchResult,
  saveViaMcp,
  searchViaMcp,
} from "../lib/auth.js";
import {
  createFakeClock,
  createFakeDocument,
  createPopupDomHarness,
  flushMicrotasks,
} from "./fake-dom.mjs";

const EXACT_PLAN_LIMIT_MSG =
  "Couldn't save: your plan doesn't allow new saves right now (trial ended or daily limit reached). You're still signed in.";
const EXACT_INSUFFICIENT_SCOPE_MSG =
  "Couldn't save: this sign-in doesn't have permission to save. Sign in again to grant access.";

function makeFakeStorage(backing = {}) {
  return {
    get: async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      const out = {};
      for (const k of list) {
        if (k in backing) out[k] = structuredClone(backing[k]);
      }
      return out;
    },
    set: async (items) => {
      for (const [k, v] of Object.entries(items)) {
        backing[k] = structuredClone(v);
      }
    },
    remove: async (keys) => {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) delete backing[k];
    },
  };
}

function makeRpcErrorResponse(errorObj, { sse = false } = {}) {
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: errorObj,
  });
  const body = sse ? `event: message\r\ndata: ${payload}\r\n\r\n` : payload;
  return {
    ok: true,
    status: 200,
    text: async () => body,
  };
}

async function loadBackgroundHarness(
  t,
  { localStore = {}, isOnline = true, fetchImpl, tag = "pl_bg" } = {}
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
    onClicked: [],
    onMessage: [],
  };
  const badgeHistory = [];

  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.Date = clock.Date;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    get: () => ({ onLine: online }),
  });
  globalThis.addEventListener = () => {};
  globalThis.fetch = fetchImpl;

  globalThis.chrome = {
    runtime: {
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: { addListener: (fn) => listeners.onMessage.push(fn) },
    },
    contextMenus: {
      create: () => {},
      onClicked: { addListener: (fn) => listeners.onClicked.push(fn) },
    },
    action: {
      setBadgeText: ({ text }) => badgeHistory.push({ type: "text", text }),
      setBadgeBackgroundColor: ({ color }) => badgeHistory.push({ type: "color", color }),
    },
    storage: {
      local: makeFakeStorage(localStore),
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
    triggerContextMenu: async (info, tab) => {
      for (const fn of listeners.onClicked) {
        await fn(info, tab);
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

async function loadSidepanelHarness(
  t,
  { localStore = {}, isOnline = true, tabs = [], fetchImpl, tag = "pl_sp" } = {}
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

  const sidepanelHtml = fs.readFileSync(
    new URL("../sidepanel.html", import.meta.url),
    "utf8"
  );
  const clock = createFakeClock(20000);
  const doc = createFakeDocument();
  doc.loadHtml(sidepanelHtml);

  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.Date = clock.Date;
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    get: () => ({ onLine: isOnline }),
  });
  globalThis.window = { addEventListener: () => {} };
  globalThis.document = doc;
  globalThis.fetch = fetchImpl;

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

  const createdTabs = [];
  globalThis.chrome = {
    tabs: {
      query: async () => tabs,
      create: (opts) => createdTabs.push(opts),
    },
    permissions: {
      contains: async () => true,
      request: async () => true,
    },
    history: { search: async () => [] },
    storage: {
      local: makeFakeStorage(localStore),
      sync: { remove: async () => {} },
    },
  };

  await import(`../sidepanel.js?case=${tag}_${Math.random()}`);
  await flushMicrotasks();

  return {
    doc,
    clock,
    localStore,
    createdTabs,
    el: (id) => doc.getElementById(id),
  };
}

test("parseMcpResult and parseMcpSearchResult classify -32001 limit and insufficient_scope without status 401", () => {
  assert.strictEqual(MSG_PLAN_LIMIT, EXACT_PLAN_LIMIT_MSG);
  assert.strictEqual(MSG_INSUFFICIENT_SCOPE, EXACT_INSUFFICIENT_SCOPE_MSG);

  const limitPayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    error: {
      code: -32001,
      message: "limit",
      data: { remaining: 0, resets_at: "2026-12-15T00:00:00Z" },
    },
  });
  const limitBarePayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    error: { code: -32001, message: "limit" },
  });
  const scopePayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 3,
    error: {
      code: -32001,
      message: "Tool 'save_url' needs the 'write' scope; this token has read.",
      isError: true,
      data: {
        type: "insufficient_scope",
        code: "insufficient_scope",
        tool: "save_url",
        required_scope: "write",
        scopes: ["read"],
        isError: true,
      },
    },
  });
  const sseLimitPayload = `event: message\r\ndata: ${limitPayload}\r\n\r\n`;

  for (const parseFn of [parseMcpResult, parseMcpSearchResult]) {
    assert.throws(
      () => parseFn(limitPayload),
      (err) => {
        assert.strictEqual(err.code, -32001);
        assert.strictEqual(err.kind, "plan_limit");
        assert.strictEqual(err.status, undefined);
        assert.strictEqual(err.message, EXACT_PLAN_LIMIT_MSG);
        assert.deepStrictEqual(err.data, { remaining: 0, resets_at: "2026-12-15T00:00:00Z" });
        assert.strictEqual(isAuthError(err), false);
        assert.strictEqual(isPlanLimitError(err), true);
        assert.strictEqual(isNonRetryableQueueError(err), true);
        return true;
      }
    );

    assert.throws(
      () => parseFn(limitBarePayload),
      (err) => {
        assert.strictEqual(err.code, -32001);
        assert.strictEqual(err.kind, "plan_limit");
        assert.strictEqual(err.status, undefined);
        assert.strictEqual(err.message, EXACT_PLAN_LIMIT_MSG);
        return true;
      }
    );

    assert.throws(
      () => parseFn(sseLimitPayload),
      (err) => {
        assert.strictEqual(err.code, -32001);
        assert.strictEqual(err.kind, "plan_limit");
        assert.strictEqual(err.status, undefined);
        return true;
      }
    );

    assert.throws(
      () => parseFn(scopePayload),
      (err) => {
        assert.strictEqual(err.code, -32001);
        assert.strictEqual(err.kind, "insufficient_scope");
        assert.strictEqual(err.status, undefined);
        assert.strictEqual(err.message, EXACT_INSUFFICIENT_SCOPE_MSG);
        assert.strictEqual(err.data?.type, "insufficient_scope");
        assert.strictEqual(isAuthError(err), false);
        assert.strictEqual(isInsufficientScopeError(err), true);
        assert.strictEqual(isNonRetryableQueueError(err), true);
        return true;
      }
    );

    // JSON-RPC 401 in 200 body stays unauthorized
    assert.throws(
      () => parseFn(JSON.stringify({ jsonrpc: "2.0", id: 4, error: { code: 401, message: "Unauthorized" } })),
      (err) => {
        assert.strictEqual(err.status, 401);
        assert.strictEqual(err.message, "Signed out, sign in again");
        return true;
      }
    );

    // Unrelated RPC error stays unchanged
    assert.throws(
      () => parseFn(JSON.stringify({ jsonrpc: "2.0", id: 5, error: { code: -32602, message: "Invalid params" } })),
      (err) => {
        assert.strictEqual(err.code, -32602);
        assert.strictEqual(err.status, undefined);
        assert.strictEqual(err.kind, undefined);
        assert.strictEqual(err.message, "Invalid params");
        return true;
      }
    );
  }
});

test("saveViaMcp and searchViaMcp do not refresh or wipe auth on HTTP 200 -32001, and still sign out on HTTP 401", async () => {
  const authRecord = {
    server: "https://app.keepfor.me",
    clientId: "cid-1",
    accessToken: "valid-at",
    refreshToken: "valid-rt",
    expiresAt: Date.now() + 3600000,
    user: "tester",
  };
  const store = { kfmOAuth: structuredClone(authRecord) };
  const mockStorage = makeFakeStorage(store);

  const mcpUrls = [];
  const tokenCalls = [];
  const fetchLimit = async (url) => {
    const u = String(url);
    if (u.endsWith("/oauth/token")) {
      tokenCalls.push(u);
      throw new Error("should not call /oauth/token on -32001");
    }
    mcpUrls.push(u);
    return makeRpcErrorResponse({ code: -32001, message: "limit", data: { remaining: 0 } });
  };

  await assert.rejects(
    () =>
      saveViaMcp(
        "https://app.keepfor.me",
        store.kfmOAuth,
        "https://example.com/a",
        ["tag"],
        fetchLimit,
        mockStorage
      ),
    (err) => err.code === -32001 && err.kind === "plan_limit" && err.status === undefined
  );
  assert.strictEqual(mcpUrls.length, 1);
  assert.strictEqual(tokenCalls.length, 0);
  assert.strictEqual(store.kfmOAuth.accessToken, "valid-at");
  assert.strictEqual(store.kfmSignedOut, undefined);

  await assert.rejects(
    () =>
      searchViaMcp(
        "https://app.keepfor.me",
        store.kfmOAuth,
        "query",
        10,
        async (url) => {
          const u = String(url);
          if (u.endsWith("/oauth/token")) {
            tokenCalls.push(u);
            throw new Error("should not call /oauth/token on -32001");
          }
          mcpUrls.push(u);
          return makeRpcErrorResponse({
            code: -32001,
            message: "insufficient_scope",
            data: { type: "insufficient_scope" },
          });
        },
        mockStorage
      ),
    (err) => err.code === -32001 && err.kind === "insufficient_scope" && err.status === undefined
  );
  assert.strictEqual(mcpUrls.length, 2);
  assert.strictEqual(tokenCalls.length, 0);
  assert.strictEqual(store.kfmOAuth.accessToken, "valid-at");
  assert.strictEqual(store.kfmSignedOut, undefined);

  // Regression guard: real HTTP 401 refreshes once and clears auth on retry 401
  let mcp401Calls = 0;
  let refreshCalls = 0;
  await assert.rejects(
    () =>
      saveViaMcp(
        "https://app.keepfor.me",
        store.kfmOAuth,
        "https://example.com/401",
        [],
        async (url) => {
          const u = String(url);
          if (u.endsWith("/oauth/token")) {
            refreshCalls += 1;
            return {
              ok: true,
              status: 200,
              json: async () => ({ access_token: "new-at", refresh_token: "new-rt", expires_in: 3600 }),
            };
          }
          mcp401Calls += 1;
          return { ok: false, status: 401, statusText: "Unauthorized", text: async () => "Unauthorized" };
        },
        mockStorage
      ),
    (err) => err.status === 401 && err.message === "Signed out, sign in again"
  );
  assert.strictEqual(refreshCalls, 1);
  assert.strictEqual(mcp401Calls, 2);
  assert.strictEqual(store.kfmOAuth, undefined);
  assert.strictEqual(store.kfmSignedOut?.mode, "oauth");
});

test("popup on -32001 plan_limit shows exact copy, Upgrade link, dismiss control, data-error-kind, and keeps inputs and auth", async (t) => {
  let mcpCalls = 0;
  let refreshCalls = 0;
  const localStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      clientId: "cid-1",
      accessToken: "valid-at",
      refreshToken: "valid-rt",
      expiresAt: Date.now() + 3600000,
      user: "tester",
    },
    kfmPendingSave: {
      attemptId: "att_existing",
      createdAt: Date.now(),
      url: "https://example.com/article",
      title: "Draft Title",
      tags: "ai, reading",
      autoSave: false,
    },
  };
  let returnSuccess = false;

  const h = createPopupDomHarness({
    localStore,
    tabs: [{ url: "https://example.com/article", title: "Draft Title" }],
    fetchImpl: async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        refreshCalls += 1;
        throw new Error("should not refresh");
      }
      mcpCalls += 1;
      if (returnSuccess) {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              result: { content: [{ type: "text", text: JSON.stringify({ id: "item-ok", is_new: true }) }] },
            }),
        };
      }
      return makeRpcErrorResponse({
        code: -32001,
        message: "limit",
        data: { remaining: 0, resets_at: "2026-12-15T00:00:00Z" },
      });
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  h.el("tags-input").value = "ai, reading";
  h.el("title-input").value = "Custom Title";

  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(mcpCalls, 1);
  assert.strictEqual(refreshCalls, 0);
  assert.strictEqual(localStore.kfmOAuth.accessToken, "valid-at");
  assert.strictEqual(localStore.kfmSignedOut, undefined);
  assert.strictEqual(h.el("main-view").classList.contains("hidden"), false);
  assert.strictEqual(h.el("signin-view").classList.contains("active"), false);
  assert.strictEqual(h.el("auth-error-banner").style.display, "none");
  assert.strictEqual(h.el("user-display").textContent, "Signed in as tester");
  assert.strictEqual(h.el("signout-btn").style.display, "inline-flex");

  assert.strictEqual(h.el("status").getAttribute("data-error-kind"), "plan_limit");
  assert.strictEqual(h.el("status").dataset.errorKind, "plan_limit");
  assert.strictEqual(h.el("status-text").textContent, EXACT_PLAN_LIMIT_MSG);
  assert.strictEqual(h.el("status-open-library").style.display, "none");
  assert.strictEqual(h.el("reauth-btn").style.display, "none");
  assert.strictEqual(h.el("retry-btn").style.display, "none");
  assert.strictEqual(h.el("retry-actions").classList.contains("active"), false);

  const upgradeLink = h.el("status-upgrade");
  assert.ok(upgradeLink);
  assert.strictEqual(upgradeLink.style.display, "inline-flex");
  assert.strictEqual(upgradeLink.href, "https://app.keepfor.me/billing");
  assert.strictEqual(upgradeLink.getAttribute("target"), "_blank");
  assert.strictEqual(upgradeLink.getAttribute("rel"), "noopener noreferrer");
  await upgradeLink.click();
  assert.strictEqual(h.createdTabs.length, 1);
  assert.strictEqual(h.createdTabs[0].url, "https://app.keepfor.me/billing");

  // Typed inputs and pending draft remain intact
  assert.strictEqual(h.el("url-input").value, "https://example.com/article");
  assert.strictEqual(h.el("title-input").value, "Custom Title");
  assert.strictEqual(h.el("tags-input").value, "ai, reading");
  assert.strictEqual(localStore.kfmPendingSave.url, "https://example.com/article");

  // Dismiss control clears message and data-error-kind while keeping auth
  const dismissBtn = h.el("status").querySelector('button[aria-label="Dismiss"]');
  assert.ok(dismissBtn);
  await dismissBtn.click();
  assert.strictEqual(h.el("status").style.display, "none");
  assert.strictEqual(h.el("status").getAttribute("data-error-kind"), null);
  assert.strictEqual(upgradeLink.style.display, "none");
  assert.strictEqual(localStore.kfmOAuth.accessToken, "valid-at");

  // Next save attempt clears data-error-kind and succeeds when plan allows
  returnSuccess = true;
  await h.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(h.el("status").getAttribute("data-error-kind"), null);
  assert.strictEqual(h.el("status-text").textContent, "Saved");
});

test("popup on -32001 insufficient_scope shows re-authorize copy, data-error-kind, and Sign in flow without wiping auth", async (t) => {
  let saveCalls = 0;
  let signinTriggered = 0;
  const localStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "read-only-at",
      user: "tester",
    },
  };

  const h = createPopupDomHarness({
    localStore,
    fetchImpl: async () => {
      saveCalls += 1;
      if (saveCalls === 1) {
        return makeRpcErrorResponse({
          code: -32001,
          message: "Tool 'save_url' needs the 'write' scope",
          data: { type: "insufficient_scope", code: "insufficient_scope" },
        });
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: { content: [{ type: "text", text: JSON.stringify({ id: "item-2", is_new: true }) }] },
          }),
      };
    },
    onSendMessage: (msg, cb) => {
      if (msg.type === "kfm-signin") {
        signinTriggered += 1;
        localStore.kfmOAuth = {
          server: "https://app.keepfor.me",
          accessToken: "write-at",
          user: "tester",
        };
        cb({ ok: true, user: "tester", attemptId: msg.attemptId });
      }
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(localStore.kfmOAuth.accessToken, "read-only-at");
  assert.strictEqual(localStore.kfmSignedOut, undefined);
  assert.strictEqual(h.el("main-view").classList.contains("hidden"), false);
  assert.strictEqual(h.el("status").getAttribute("data-error-kind"), "insufficient_scope");
  assert.strictEqual(h.el("status-text").textContent, EXACT_INSUFFICIENT_SCOPE_MSG);
  assert.strictEqual(h.el("status-upgrade").style.display, "none");
  assert.strictEqual(h.el("reauth-btn").style.display, "inline-flex");
  assert.strictEqual(h.el("retry-actions").classList.contains("active"), true);

  await h.el("reauth-btn").click();
  await flushMicrotasks();

  assert.strictEqual(signinTriggered, 1);
  assert.strictEqual(saveCalls, 2);
  assert.strictEqual(h.el("status").getAttribute("data-error-kind"), null);
  assert.strictEqual(h.el("status-text").textContent, "Saved");
});

test("popup restores plan_limit and insufficient_scope from kfmLast and preserves autoSave=false draft after clearPendingFirst", async (t) => {
  const localStore = {
    kfmOAuth: {
      server: "https://custom.keepfor.example",
      accessToken: "valid-at",
      user: "tester",
    },
    kfmPendingSave: {
      attemptId: "att_auto",
      createdAt: Date.now(),
      url: "https://example.com/auto",
      title: "Auto Title",
      tags: "t1",
      autoSave: true,
      accountId: "oauth:https://custom.keepfor.example:tester",
    },
  };

  const h = createPopupDomHarness({
    localStore,
    fetchImpl: async () => makeRpcErrorResponse({ code: -32001, message: "limit" }),
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks();

  assert.strictEqual(h.el("status").getAttribute("data-error-kind"), "plan_limit");
  assert.strictEqual(h.el("status-text").textContent, EXACT_PLAN_LIMIT_MSG);
  assert.strictEqual(h.el("status-upgrade").href, "https://custom.keepfor.example/billing");
  assert.ok(localStore.kfmPendingSave);
  assert.strictEqual(localStore.kfmPendingSave.autoSave, false);

  // Reopen popup with persisted kfmLast plan_limit
  const h2 = createPopupDomHarness({
    localStore: {
      kfmOAuth: localStore.kfmOAuth,
      kfmLast: {
        ok: false,
        url: "https://example.com/ctx",
        error: EXACT_PLAN_LIMIT_MSG,
        errorKind: "plan_limit",
        code: -32001,
        accountId: "oauth:https://custom.keepfor.example:tester",
        at: Date.now(),
      },
    },
  });
  t.after(() => h2.clearTimers());
  await h2.ready();
  await flushMicrotasks();
  assert.strictEqual(h2.el("status").getAttribute("data-error-kind"), "plan_limit");
  assert.strictEqual(h2.el("status-text").textContent, EXACT_PLAN_LIMIT_MSG);
  assert.strictEqual(h2.el("status-upgrade").href, "https://custom.keepfor.example/billing");
});

test("offlineQueue.drain stops on -32001 without retrying forever, wiping auth, or misclassifying offline errors", async (t) => {
  const clock = createFakeClock(5000);
  t.after(() => clock.clearAll());

  const backing = {};
  let authErrors = 0;
  let nonRetryableCalls = 0;
  let saveCalls = 0;

  const q = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => true,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: async () => {
      saveCalls += 1;
      const err = new Error(EXACT_PLAN_LIMIT_MSG);
      err.code = -32001;
      err.kind = "plan_limit";
      throw err;
    },
    onAuthError: () => {
      authErrors += 1;
    },
    onNonRetryableError: () => {
      nonRetryableCalls += 1;
    },
  });

  // Even when offline, JSON-RPC errors are never classified as network errors
  const rpcErr = new Error(EXACT_PLAN_LIMIT_MSG);
  rpcErr.code = -32001;
  rpcErr.kind = "plan_limit";
  assert.strictEqual(isNetworkError(rpcErr, { isOnline: false }), false);

  await q.enqueueMany(
    [
      { url: "https://example.com/1", tags: [] },
      { url: "https://example.com/2", tags: [] },
    ],
    { schedule: false }
  );

  const res = await q.drain();
  assert.strictEqual(saveCalls, 1);
  assert.strictEqual(authErrors, 0);
  assert.strictEqual(nonRetryableCalls, 1);
  assert.strictEqual(res.stoppedByAuth, false);
  assert.strictEqual(res.stoppedByLimit, true);
  assert.strictEqual(q.hasActiveTimer(), false);
  assert.strictEqual(clock.activeTimers().length, 0);
  assert.strictEqual(backing[QUEUE_STORAGE_KEY].length, 2);
  assert.strictEqual(backing[QUEUE_STORAGE_KEY][0].attempts, 0);
  assert.strictEqual(backing.kfmLast.ok, false);
  assert.strictEqual(backing.kfmLast.errorKind, "plan_limit");
  assert.strictEqual(backing.kfmLast.code, -32001);
  assert.strictEqual(backing.kfmLast.status, undefined);

  // Advancing clock does not trigger further retries
  await clock.tick(600000);
  assert.strictEqual(saveCalls, 1);
});

test("background drain and context-menu save on -32001 preserve auth and queue and record errorKind in kfmLast", async (t) => {
  let mcpCalls = 0;
  let refreshCalls = 0;
  const h = await loadBackgroundHarness(t, {
    tag: "bg_plan_limit",
    isOnline: true,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        clientId: "cid-1",
        accessToken: "valid-at",
        refreshToken: "valid-rt",
        expiresAt: Date.now() + 3600000,
        user: "tester",
      },
      kfmOfflineQueue: [
        {
          id: "q_pl_1",
          url: "https://example.com/queued-limit",
          title: "Queued",
          tags: [],
          queuedAt: 9000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:tester",
        },
      ],
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        refreshCalls += 1;
        throw new Error("should not refresh");
      }
      mcpCalls += 1;
      return makeRpcErrorResponse({ code: -32001, message: "limit" });
    },
  });

  // Startup drain ran once and stopped
  assert.strictEqual(mcpCalls, 1);
  assert.strictEqual(refreshCalls, 0);
  assert.strictEqual(h.localStore.kfmOAuth.accessToken, "valid-at");
  assert.strictEqual(h.localStore.kfmSignedOut, undefined);
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(h.localStore.kfmLast.errorKind, "plan_limit");
  assert.strictEqual(h.localStore.kfmLast.status, undefined);
  assert.strictEqual(h.bg.offlineQueue.hasActiveTimer(), false);

  // Advancing clock does not retry the queued item
  await h.clock.tick(600000);
  assert.strictEqual(mcpCalls, 1);

  // Context-menu save hitting plan_limit keeps auth and writes errorKind
  await h.triggerContextMenu(
    { menuItemId: "kfm-save-page" },
    { url: "https://example.com/ctx-limit", title: "Limit Test" }
  );
  await flushMicrotasks();
  assert.strictEqual(h.localStore.kfmOAuth.accessToken, "valid-at");
  assert.strictEqual(h.localStore.kfmSignedOut, undefined);
  assert.strictEqual(h.localStore.kfmLast.errorKind, "plan_limit");
  assert.strictEqual(h.localStore.kfmLast.code, -32001);
  assert.strictEqual(h.localStore.kfmLast.status, undefined);

  // saveViaConfig surfaces -32001 directly without refreshing or clearing auth
  await assert.rejects(
    () => h.bg.saveViaConfig("https://example.com/direct", ["t"]),
    (err) => err.code === -32001 && err.kind === "plan_limit" && err.status === undefined
  );
  assert.strictEqual(refreshCalls, 0);
  assert.strictEqual(h.localStore.kfmOAuth.accessToken, "valid-at");
});

test("background context-menu save on -32001 insufficient_scope preserves auth and records errorKind", async (t) => {
  const h = await loadBackgroundHarness(t, {
    tag: "bg_ctx_scope",
    isOnline: true,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "read-only-at",
        user: "tester",
      },
    },
    fetchImpl: async () =>
      makeRpcErrorResponse({
        code: -32001,
        message: "insufficient_scope",
        data: { type: "insufficient_scope" },
      }),
  });

  await h.triggerContextMenu(
    { menuItemId: "kfm-save-page" },
    { url: "https://example.com/ctx-scope", title: "Scope Page" }
  );
  await flushMicrotasks();

  assert.strictEqual(h.localStore.kfmOAuth.accessToken, "read-only-at");
  assert.strictEqual(h.localStore.kfmSignedOut, undefined);
  assert.strictEqual(h.localStore.kfmLast.ok, false);
  assert.strictEqual(h.localStore.kfmLast.errorKind, "insufficient_scope");
  assert.strictEqual(h.localStore.kfmLast.code, -32001);
  assert.strictEqual(h.localStore.kfmLast.status, undefined);
  assert.strictEqual(h.localStore.kfmLast.error, EXACT_INSUFFICIENT_SCOPE_MSG);
});

test("sidepanel batch save and search handle -32001 without wiping auth or showing signed-out copy", async (t) => {
  let saveCalls = 0;
  let searchCalls = 0;
  const s = await loadSidepanelHarness(t, {
    tag: "sp_plan_limit",
    isOnline: true,
    tabs: [
      { url: "https://example.com/t1", title: "Tab 1", favIconUrl: "" },
      { url: "https://example.com/t2", title: "Tab 2", favIconUrl: "" },
      { url: "https://example.com/t3", title: "Tab 3", favIconUrl: "" },
      { url: "https://example.com/t4", title: "Tab 4", favIconUrl: "" },
      { url: "https://example.com/t5", title: "Tab 5", favIconUrl: "" },
      { url: "https://example.com/t6", title: "Tab 6", favIconUrl: "" },
    ],
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-at",
        user: "tester",
      },
    },
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.params?.name === "search_library") {
        searchCalls += 1;
        return makeRpcErrorResponse({
          code: -32001,
          message: "insufficient_scope",
          data: { type: "insufficient_scope" },
        });
      }
      saveCalls += 1;
      return makeRpcErrorResponse({ code: -32001, message: "limit" });
    },
  });

  await s.el("tabs-save").click();
  await flushMicrotasks();

  assert.ok(saveCalls <= 5, "batch save aborted without issuing redundant calls for remaining tabs");
  assert.strictEqual(s.localStore.kfmOAuth.accessToken, "valid-at");
  assert.strictEqual(s.localStore.kfmSignedOut, undefined);
  assert.strictEqual(s.localStore.kfmOfflineQueue, undefined);
  assert.strictEqual(s.el("tabs-err").querySelector(".msg-text").textContent, EXACT_PLAN_LIMIT_MSG);
  const tabsUpgrade = s.el("tabs-err").querySelector("a");
  assert.ok(tabsUpgrade);
  assert.strictEqual(tabsUpgrade.textContent, "Upgrade");
  assert.strictEqual(tabsUpgrade.href, "https://app.keepfor.me/billing");
  assert.strictEqual(tabsUpgrade.getAttribute("target"), "_blank");
  assert.strictEqual(tabsUpgrade.getAttribute("rel"), "noopener noreferrer");

  s.el("s-q").value = "articles";
  await s.el("s-go").click();
  await flushMicrotasks();

  assert.strictEqual(searchCalls, 1);
  assert.strictEqual(s.localStore.kfmOAuth.accessToken, "valid-at");
  assert.strictEqual(s.localStore.kfmSignedOut, undefined);
  const errBox = s.el("s-list").querySelector(".err");
  assert.ok(errBox);
  const searchErr = errBox.querySelector(".msg-text").textContent;
  assert.ok(searchErr.includes("permission to search"));
  assert.strictEqual(searchErr.includes("Signed out"), false);
});

test("popup normal Save and Retry with no initial draft store kfmPendingSave (autoSave: false) on plan_limit and insufficient_scope", async (t) => {
  // 1. Normal Save click -> plan_limit with no pre-existing kfmPendingSave
  const limitStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "valid-at",
      user: "tester",
    },
  };
  const hLimit = createPopupDomHarness({
    localStore: limitStore,
    tabs: [{ url: "https://example.com/initial", title: "Initial Title" }],
    fetchImpl: async () => makeRpcErrorResponse({ code: -32001, message: "limit" }),
  });
  t.after(() => hLimit.clearTimers());

  await hLimit.ready();
  assert.strictEqual(limitStore.kfmPendingSave, undefined);
  hLimit.el("url-input").value = "https://example.com/typed-url";
  hLimit.el("title-input").value = "Typed Plan Limit Title";
  hLimit.el("tags-input").value = "work, deep-read";

  await hLimit.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(hLimit.el("status-text").textContent, EXACT_PLAN_LIMIT_MSG);
  assert.ok(limitStore.kfmPendingSave);
  assert.strictEqual(limitStore.kfmPendingSave.url, "https://example.com/typed-url");
  assert.strictEqual(limitStore.kfmPendingSave.title, "Typed Plan Limit Title");
  assert.strictEqual(limitStore.kfmPendingSave.tags, "work, deep-read");
  assert.strictEqual(limitStore.kfmPendingSave.autoSave, false);
  assert.strictEqual(typeof limitStore.kfmPendingSave.createdAt, "number");
  assert.match(limitStore.kfmPendingSave.attemptId, /^att_/);

  // 2. Retry path -> plan_limit after an initial transient HTTP 500
  let retryCalls = 0;
  const retryStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "valid-at",
      user: "tester",
    },
  };
  const hRetry = createPopupDomHarness({
    localStore: retryStore,
    tabs: [{ url: "https://example.com/retry-page", title: "Tab Title" }],
    fetchImpl: async () => {
      retryCalls += 1;
      if (retryCalls === 1) {
        return { ok: false, status: 500, text: async () => "Server error" };
      }
      return makeRpcErrorResponse({ code: -32001, message: "limit" });
    },
  });
  t.after(() => hRetry.clearTimers());

  await hRetry.ready();
  hRetry.el("title-input").value = "Retry Typed Title";
  hRetry.el("tags-input").value = "retry, tag";
  await hRetry.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(hRetry.el("retry-btn").style.display, "inline-flex");
  assert.strictEqual(retryStore.kfmPendingSave, undefined);

  await hRetry.el("retry-btn").click();
  await flushMicrotasks();

  assert.strictEqual(retryCalls, 2);
  assert.strictEqual(hRetry.el("status-text").textContent, EXACT_PLAN_LIMIT_MSG);
  assert.ok(retryStore.kfmPendingSave);
  assert.strictEqual(retryStore.kfmPendingSave.url, "https://example.com/retry-page");
  assert.strictEqual(retryStore.kfmPendingSave.title, "Retry Typed Title");
  assert.strictEqual(retryStore.kfmPendingSave.tags, "retry, tag");
  assert.strictEqual(retryStore.kfmPendingSave.autoSave, false);

  // 3. Normal Save click -> insufficient_scope with no pre-existing kfmPendingSave
  const scopeStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "read-only-at",
      user: "tester",
    },
  };
  const hScope = createPopupDomHarness({
    localStore: scopeStore,
    tabs: [{ url: "https://example.com/scope-tab", title: "Scope Tab" }],
    fetchImpl: async () =>
      makeRpcErrorResponse({
        code: -32001,
        message: "insufficient_scope",
        data: { type: "insufficient_scope", code: "insufficient_scope" },
      }),
  });
  t.after(() => hScope.clearTimers());

  await hScope.ready();
  assert.strictEqual(scopeStore.kfmPendingSave, undefined);
  hScope.el("url-input").value = "https://example.com/scope-typed";
  hScope.el("title-input").value = "Scope Typed Title";
  hScope.el("tags-input").value = "scope-tag";

  await hScope.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(hScope.el("status-text").textContent, EXACT_INSUFFICIENT_SCOPE_MSG);
  assert.ok(scopeStore.kfmPendingSave);
  assert.strictEqual(scopeStore.kfmPendingSave.url, "https://example.com/scope-typed");
  assert.strictEqual(scopeStore.kfmPendingSave.title, "Scope Typed Title");
  assert.strictEqual(scopeStore.kfmPendingSave.tags, "scope-tag");
  assert.strictEqual(scopeStore.kfmPendingSave.autoSave, false);
});

test("popup reopen restores fresh draft url, title, and tags over tab defaults regardless of callback order", async (t) => {
  const draft = {
    attemptId: "att_reopen",
    createdAt: Date.now(),
    url: "https://example.com/saved-article",
    title: "My Draft Title",
    tags: "research, important",
    autoSave: false,
    accountId: "oauth:https://app.keepfor.me:tester",
  };
  const billingTab = [{ url: "https://app.keepfor.me/billing", title: "Billing Tab" }];

  // Order 1: tabs.query fires first, then storage.local.get fires after
  const hTabFirst = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-at",
        user: "tester",
      },
      kfmPendingSave: structuredClone(draft),
    },
    tabs: billingTab,
  });
  t.after(() => hTabFirst.clearTimers());

  const origStorageGet = hTabFirst.sandbox.chrome.storage.local.get;
  const deferredStorageGets = [];
  hTabFirst.sandbox.chrome.storage.local.get = (keys, cb) => {
    let resolveDeferred;
    const p = new Promise((r) => {
      resolveDeferred = r;
    });
    deferredStorageGets.push(() => origStorageGet(keys, (out) => {
      cb?.(out);
      resolveDeferred(out);
    }));
    return p;
  };

  await hTabFirst.ready();
  // Tab defaults were applied before storage returned
  assert.strictEqual(hTabFirst.el("url-input").value, "https://app.keepfor.me/billing");
  assert.strictEqual(hTabFirst.el("title-input").value, "Billing Tab");

  for (const run of deferredStorageGets) run();
  await flushMicrotasks();

  assert.strictEqual(hTabFirst.el("url-input").value, draft.url);
  assert.strictEqual(hTabFirst.el("title-input").value, draft.title);
  assert.strictEqual(hTabFirst.el("tags-input").value, draft.tags);

  // Order 2: storage.local.get fires first, then tabs.query fires after (even on skippable tab)
  const hStorageFirst = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-at",
        user: "tester",
      },
      kfmPendingSave: structuredClone(draft),
    },
    tabs: [{ url: "chrome://newtab/", title: "New Tab" }],
  });
  t.after(() => hStorageFirst.clearTimers());

  let runTabsCallback = null;
  hStorageFirst.sandbox.chrome.tabs.query = (_q, cb) => {
    runTabsCallback = () => cb([{ url: "chrome://newtab/", title: "New Tab" }]);
  };

  await hStorageFirst.ready();
  assert.strictEqual(hStorageFirst.el("url-input").value, draft.url);
  assert.strictEqual(hStorageFirst.el("title-input").value, draft.title);
  assert.strictEqual(hStorageFirst.el("tags-input").value, draft.tags);

  assert.ok(runTabsCallback);
  runTabsCallback();
  await flushMicrotasks();

  assert.strictEqual(hStorageFirst.el("url-input").value, draft.url);
  assert.strictEqual(hStorageFirst.el("title-input").value, draft.title);
  assert.strictEqual(hStorageFirst.el("tags-input").value, draft.tags);
  assert.strictEqual(hStorageFirst.el("save-btn").disabled, false);

  // Control: when no fresh draft exists, active tab fills url and title as before
  const hNoDraft = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-at",
        user: "tester",
      },
    },
    tabs: billingTab,
  });
  t.after(() => hNoDraft.clearTimers());
  await hNoDraft.ready();
  assert.strictEqual(hNoDraft.el("url-input").value, "https://app.keepfor.me/billing");
  assert.strictEqual(hNoDraft.el("title-input").value, "Billing Tab");
  assert.strictEqual(hNoDraft.el("tags-input").value, "");

  // Control: fresh draft with autoSave: true still auto-saves with draft fields
  let autoSavedUrl = "";
  const hAuto = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-at",
        user: "tester",
      },
      kfmPendingSave: {
        ...draft,
        autoSave: true,
      },
    },
    tabs: billingTab,
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      autoSavedUrl = body.params?.arguments?.url || "";
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ id: "item-auto", is_new: true }) }] },
          }),
      };
    },
  });
  t.after(() => hAuto.clearTimers());
  await hAuto.ready();
  await flushMicrotasks(10);
  assert.strictEqual(autoSavedUrl, draft.url);
  assert.strictEqual(hAuto.el("status-text").textContent, "Saved");
});

test("sidepanel batch save and queue drain show dismissible Upgrade link on plan_limit and none on insufficient_scope", async (t) => {
  // 1. Batch save plan_limit (Tabs + History) -> Upgrade link to custom server /billing, dismissible
  const sBatch = await loadSidepanelHarness(t, {
    tag: "sp_batch_upgrade",
    isOnline: true,
    tabs: [{ url: "https://example.com/b1", title: "Batch 1", favIconUrl: "" }],
    localStore: {
      kfmOAuth: {
        server: "https://custom.keepfor.example/",
        accessToken: "valid-at",
        user: "tester",
      },
    },
    fetchImpl: async () => makeRpcErrorResponse({ code: -32001, message: "limit" }),
  });

  await sBatch.el("tabs-save").click();
  await flushMicrotasks();

  const tabsErr = sBatch.el("tabs-err");
  assert.strictEqual(tabsErr.querySelector(".msg-text").textContent, EXACT_PLAN_LIMIT_MSG);
  const tabsUpgrade = tabsErr.querySelector("a");
  assert.ok(tabsUpgrade);
  assert.strictEqual(tabsUpgrade.textContent, "Upgrade");
  assert.strictEqual(tabsUpgrade.href, "https://custom.keepfor.example/billing");
  assert.strictEqual(tabsUpgrade.getAttribute("target"), "_blank");
  assert.strictEqual(tabsUpgrade.getAttribute("rel"), "noopener noreferrer");

  await tabsUpgrade.click();
  assert.strictEqual(sBatch.createdTabs.length, 1);
  assert.strictEqual(sBatch.createdTabs[0].url, "https://custom.keepfor.example/billing");

  const tabsDismiss = tabsErr.querySelector('button[aria-label="Dismiss"]');
  assert.ok(tabsDismiss);
  await tabsDismiss.click();
  assert.strictEqual(tabsErr.style.display, "none");
  assert.strictEqual(tabsUpgrade.style.display, "none");
  assert.strictEqual(tabsErr.querySelector("a"), null);

  // History batch save also shows Upgrade link
  sBatch.el("hist-list").innerHTML = `<label class="item"><input type="checkbox" checked></label>`;
  const histInput = sBatch.el("hist-list").querySelector("input");
  histInput.checked = true;
  histInput._row = { url: "https://example.com/h1", title: "Hist 1" };
  await sBatch.el("hist-save").click();
  await flushMicrotasks();

  const histErr = sBatch.el("hist-err");
  assert.strictEqual(histErr.querySelector(".msg-text").textContent, EXACT_PLAN_LIMIT_MSG);
  const histUpgrade = histErr.querySelector("a");
  assert.ok(histUpgrade);
  assert.strictEqual(histUpgrade.textContent, "Upgrade");
  assert.strictEqual(histUpgrade.href, "https://custom.keepfor.example/billing");

  // 2. Offline queue drain plan_limit (onNonRetryableError) -> Upgrade link, dismissible
  const sDrainLimit = await loadSidepanelHarness(t, {
    tag: "sp_drain_upgrade",
    isOnline: true,
    tabs: [],
    localStore: {
      kfmOAuth: {
        server: "https://custom.keepfor.example",
        accessToken: "valid-at",
        user: "tester",
      },
      kfmOfflineQueue: [
        {
          id: "q_sp_pl",
          url: "https://example.com/queued-sp",
          title: "Queued SP",
          tags: [],
          queuedAt: 1000,
          attempts: 0,
          accountId: "oauth:https://custom.keepfor.example:tester",
        },
      ],
    },
    fetchImpl: async () => makeRpcErrorResponse({ code: -32001, message: "limit" }),
  });
  await flushMicrotasks(10);

  const drainErr = sDrainLimit.el("tabs-err");
  assert.strictEqual(drainErr.querySelector(".msg-text").textContent, EXACT_PLAN_LIMIT_MSG);
  const drainUpgrade = drainErr.querySelector("a");
  assert.ok(drainUpgrade);
  assert.strictEqual(drainUpgrade.textContent, "Upgrade");
  assert.strictEqual(drainUpgrade.href, "https://custom.keepfor.example/billing");
  assert.strictEqual(drainUpgrade.getAttribute("target"), "_blank");
  assert.strictEqual(drainUpgrade.getAttribute("rel"), "noopener noreferrer");

  const drainDismiss = drainErr.querySelector('button[aria-label="Dismiss"]');
  assert.ok(drainDismiss);
  await drainDismiss.click();
  assert.strictEqual(drainErr.style.display, "none");
  assert.strictEqual(drainErr.querySelector("a"), null);

  // 3. Batch save and queue drain insufficient_scope -> NO Upgrade link
  const sScope = await loadSidepanelHarness(t, {
    tag: "sp_scope_no_upgrade",
    isOnline: true,
    tabs: [{ url: "https://example.com/s1", title: "Scope 1", favIconUrl: "" }],
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "read-only-at",
        user: "tester",
      },
      kfmOfflineQueue: [
        {
          id: "q_sp_sc",
          url: "https://example.com/queued-scope",
          title: "Queued Scope",
          tags: [],
          queuedAt: 1000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:tester",
        },
      ],
    },
    fetchImpl: async () =>
      makeRpcErrorResponse({
        code: -32001,
        message: "insufficient_scope",
        data: { type: "insufficient_scope", code: "insufficient_scope" },
      }),
  });
  await flushMicrotasks(10);

  assert.strictEqual(sScope.el("tabs-err").querySelector(".msg-text").textContent, EXACT_INSUFFICIENT_SCOPE_MSG);
  assert.strictEqual(sScope.el("tabs-err").querySelector("a"), null);

  await sScope.el("tabs-save").click();
  await flushMicrotasks();

  assert.strictEqual(sScope.el("tabs-err").querySelector(".msg-text").textContent, EXACT_INSUFFICIENT_SCOPE_MSG);
  assert.strictEqual(sScope.el("tabs-err").querySelector("a"), null);
});
