// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  clearAuthOnUnauthorized,
  computeAccountIdFromLocal,
  computePatAccountId,
  createOAuthSessionAccountId,
  deriveLegacyOAuthSessionAccountId,
  deriveOAuthAccountId,
  ensureOAuthAccountId,
  getCurrentAccountId,
  saveViaMcp,
  searchViaMcp,
  setStoredAuth,
} from "../lib/auth.js";
import {
  QUEUE_STORAGE_KEY,
  createOfflineQueue,
  sanitizeQueueItem,
} from "../lib/offline-queue.js";
import {
  createFakeClock,
  createFakeDocument,
  createPopupDomHarness,
  flushMicrotasks,
} from "./fake-dom.mjs";

const realSetTimeout = globalThis.setTimeout;

async function waitUntil(predicate, { maxTurns = 200, timeoutMs = 2000 } = {}) {
  for (let i = 0; i < maxTurns; i++) {
    if (predicate()) return true;
    await new Promise((resolve) => setImmediate(resolve));
  }
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  return Boolean(predicate());
}

const sidepanelHtml = fs.readFileSync(
  new URL("../sidepanel.html", import.meta.url),
  "utf8"
);

function makeFakeStorage(backing = {}) {
  return {
    backing,
    get: async (keys) => {
      const out = {};
      const list = Array.isArray(keys) ? keys : [keys];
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

function mcpSaveResponse(id = "item-1", isNew = true) {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: JSON.stringify({ id, is_new: isNew }) }],
        },
      }),
  };
}

async function loadBackgroundHarness(
  t,
  {
    localStore = {},
    syncStore = {},
    isOnline = true,
    fetchImpl,
    webAuthFlowFn,
    useBrowserApi = false,
    tag = "acct_bg",
  } = {}
) {
  const prev = {
    chrome: globalThis.chrome,
    browser: globalThis.browser,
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
  let flowHandler =
    webAuthFlowFn ||
    (async ({ url }) => {
      const state = new URL(url).searchParams.get("state");
      return `https://ext-id.chromiumapp.org/?code=code-1&state=${state}`;
    });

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

  const localFakeStorage = makeFakeStorage(localStore);
  const syncFakeStorage = makeFakeStorage(syncStore);
  const identityApi = {
    getRedirectURL: () => "https://ext-id.chromiumapp.org/",
    launchWebAuthFlow: (opts) => flowHandler(opts),
  };

  if (useBrowserApi) {
    globalThis.browser = {
      action: {
        setBadgeText: ({ text }) => badgeHistory.push({ type: "text", text }),
        setBadgeBackgroundColor: ({ color }) =>
          badgeHistory.push({ type: "color", color }),
      },
      identity: identityApi,
      storage: {
        local: localFakeStorage,
        sync: syncFakeStorage,
      },
    };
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
      storage: {
        local: localFakeStorage,
        sync: syncFakeStorage,
      },
    };
  } else {
    delete globalThis.browser;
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
      identity: identityApi,
      storage: {
        local: localFakeStorage,
        sync: syncFakeStorage,
      },
    };
  }

  t.after(() => {
    clock.clearAll();
    globalThis.chrome = prev.chrome;
    if (prev.browser === undefined) {
      delete globalThis.browser;
    } else {
      globalThis.browser = prev.browser;
    }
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
  await flushMicrotasks(10);

  return {
    bg,
    clock,
    localStore,
    syncStore,
    badgeHistory,
    setOnline: (v) => {
      online = Boolean(v);
    },
    setFetch: (fn) => {
      globalThis.fetch = fn;
    },
    setWebAuthFlow: (fn) => {
      flowHandler = fn;
    },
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
  {
    localStore = {},
    isOnline = true,
    tabs = [{ url: "https://example.com/one", title: "One Tab", favIconUrl: "" }],
    fetchImpl,
    tag = "acct_sp",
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
  const storageChangedListeners = [];
  const runtimeMessageListeners = [];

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
    runtime: {
      onMessage: { addListener: (fn) => runtimeMessageListeners.push(fn) },
    },
    storage: {
      local: makeFakeStorage(localStore),
      sync: { remove: async () => {} },
      onChanged: { addListener: (fn) => storageChangedListeners.push(fn) },
    },
  };

  await import(`../sidepanel.js?case=${tag}_${Math.random()}`);
  await flushMicrotasks(10);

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
    dispatchStorageChanged: async (changes, areaName = "local") => {
      for (const fn of [...storageChangedListeners]) {
        await fn(changes, areaName);
      }
      await flushMicrotasks(10);
    },
    dispatchRuntimeMessage: async (msg) => {
      for (const fn of [...runtimeMessageListeners]) {
        await fn(msg, {}, () => {});
      }
      await flushMicrotasks(10);
    },
  };
}

test("accountId helpers derive stable non-secret OAuth, session, PAT, and null identities", async () => {
  assert.strictEqual(
    deriveOAuthAccountId({
      server: "https://app.keepfor.me/",
      user: "  Alice@Example.COM ",
    }),
    "oauth:https://app.keepfor.me:alice@example.com"
  );

  const s1 = createOAuthSessionAccountId("https://app.keepfor.me/");
  const s2 = createOAuthSessionAccountId("https://app.keepfor.me/");
  assert.match(s1, /^oauth-session:https:\/\/app\.keepfor\.me:[0-9a-f-]+$/);
  assert.notStrictEqual(s1, s2);
  assert.strictEqual(
    deriveOAuthAccountId({ server: "https://app.keepfor.me", user: "", accountId: s1 }),
    s1
  );

  const rawPat = "kfm_live_secret_token_value_12345";
  const patId1 = await computePatAccountId("https://custom.keepfor.example/", rawPat);
  const patId2 = await computePatAccountId("https://custom.keepfor.example", rawPat);
  const patOther = await computePatAccountId("https://custom.keepfor.example", "kfm_live_other_67890");
  assert.strictEqual(patId1, patId2);
  assert.notStrictEqual(patId1, patOther);
  assert.match(patId1, /^pat:https:\/\/custom\.keepfor\.example:[0-9a-f]{24}$/);
  assert.strictEqual(patId1.includes(rawPat), false);

  assert.strictEqual(await computeAccountIdFromLocal({}), null);
  assert.strictEqual(
    await computeAccountIdFromLocal({
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "at", user: "alice" },
    }),
    "oauth:https://app.keepfor.me:alice"
  );
  assert.strictEqual(
    await getCurrentAccountId(
      makeFakeStorage({
        workerUrl: "https://custom.keepfor.example",
        patToken: rawPat,
      })
    ),
    patId1
  );
});

test("1. explicit OAuth sign-out clears kfmOfflineQueue, kfmLast, kfmPendingSave, kfmSignInResult, and kfmSignedOut", async (t) => {
  const revokedTokens = [];
  const bg = await loadBackgroundHarness(t, {
    tag: "explicit_oauth_signout",
    isOnline: false,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        clientId: "cid-1",
        accessToken: "at-a",
        refreshToken: "rt-a",
        user: "alice@example.com",
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
      },
      kfmOfflineQueue: [
        {
          id: "q-a",
          url: "https://example.com/a",
          tags: [],
          queuedAt: 1000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:alice@example.com",
        },
      ],
      kfmLast: {
        ok: true,
        url: "https://example.com/a",
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
        at: 9999,
      },
      kfmPendingSave: {
        attemptId: "att_a",
        createdAt: 9999,
        url: "https://example.com/draft-a",
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
      },
      kfmSignInResult: { ok: false, error: "Old error", at: 9000 },
      kfmSignedOut: { mode: "oauth", at: 9000, accountId: "oauth:https://app.keepfor.me:alice@example.com" },
    },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/oauth/revoke")) {
        revokedTokens.push(init.body);
      }
      return { ok: true, status: 200, text: async () => "{}" };
    },
  });

  const resp = await bg.sendMessage({ type: "kfm-signout" });
  assert.strictEqual(resp.ok, true);
  assert.strictEqual(revokedTokens.length, 1);
  assert.strictEqual(bg.localStore.kfmOAuth, undefined);
  assert.strictEqual(bg.localStore.kfmOfflineQueue, undefined);
  assert.strictEqual(bg.localStore.kfmLast, undefined);
  assert.strictEqual(bg.localStore.kfmPendingSave, undefined);
  assert.strictEqual(bg.localStore.kfmSignInResult, undefined);
  assert.strictEqual(bg.localStore.kfmSignedOut, undefined);
  assert.strictEqual(bg.bg.offlineQueue.hasActiveTimer(), false);

  // Calling kfm-signout when auth is already missing still clears leftover keys
  bg.localStore.kfmOfflineQueue = [{ id: "q-left", url: "https://example.com/left", accountId: "oauth:x:y" }];
  bg.localStore.kfmLast = { ok: true, at: 9999 };
  bg.localStore.kfmPendingSave = { url: "https://example.com/left-draft" };
  bg.localStore.kfmSignInResult = { ok: false, error: "err", at: 9999 };
  bg.localStore.kfmSignedOut = { mode: "oauth", at: 9999 };

  const resp2 = await bg.sendMessage({ type: "kfm-signout" });
  assert.strictEqual(resp2.ok, true);
  assert.strictEqual(bg.localStore.kfmOfflineQueue, undefined);
  assert.strictEqual(bg.localStore.kfmLast, undefined);
  assert.strictEqual(bg.localStore.kfmPendingSave, undefined);
  assert.strictEqual(bg.localStore.kfmSignInResult, undefined);
  assert.strictEqual(bg.localStore.kfmSignedOut, undefined);

  // Popup explicit signout also clears in-memory UI state and storage
  const popupStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-a",
      user: "alice@example.com",
      accountId: "oauth:https://app.keepfor.me:alice@example.com",
    },
    kfmOfflineQueue: [
      {
        id: "q-pop",
        url: "https://example.com/pop",
        tags: [],
        queuedAt: Date.now(),
        attempts: 0,
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
      },
    ],
    kfmLast: {
      ok: true,
      id: "id-a",
      is_new: true,
      accountId: "oauth:https://app.keepfor.me:alice@example.com",
      at: Date.now(),
    },
    kfmPendingSave: {
      attemptId: "att_pop",
      createdAt: Date.now(),
      url: "https://example.com/draft-pop",
      accountId: "oauth:https://app.keepfor.me:alice@example.com",
      autoSave: false,
    },
    kfmSignInResult: { ok: false, error: "Old", at: Date.now() },
  };
  const h = createPopupDomHarness({
    isOnline: false,
    localStore: popupStore,
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks();
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(h.el("queue-status").style.display, "block");

  await h.el("signout-btn").click();
  await flushMicrotasks();

  assert.strictEqual(popupStore.kfmOAuth, undefined);
  assert.strictEqual(popupStore.kfmOfflineQueue, undefined);
  assert.strictEqual(popupStore.kfmLast, undefined);
  assert.strictEqual(popupStore.kfmPendingSave, undefined);
  assert.strictEqual(popupStore.kfmSignInResult, undefined);
  assert.strictEqual(popupStore.kfmSignedOut, undefined);
  assert.strictEqual(h.el("status-text").textContent, "");
  assert.strictEqual(h.el("queue-status").style.display, "none");
  assert.strictEqual(h.el("signin-view").classList.contains("active"), true);
});

test("2. explicit PAT sign-out/disconnect clears patToken, kfmOfflineQueue, kfmLast, kfmPendingSave, and UI state", async (t) => {
  const patId = await computePatAccountId("https://app.keepfor.me", "kfm_live_pat_a");
  const localStore = {
    workerUrl: "https://app.keepfor.me",
    patToken: "kfm_live_pat_a",
    kfmOfflineQueue: [
      {
        id: "q-pat-1",
        url: "https://example.com/pat-queued",
        tags: [],
        queuedAt: Date.now(),
        attempts: 0,
        accountId: patId,
      },
    ],
    kfmLast: {
      ok: true,
      id: "pat-item-1",
      is_new: true,
      accountId: patId,
      at: Date.now(),
    },
    kfmPendingSave: {
      attemptId: "att_pat",
      createdAt: Date.now(),
      url: "https://example.com/pat-draft",
      accountId: patId,
      autoSave: false,
    },
    kfmSignInResult: { ok: false, error: "Old", at: Date.now() },
  };
  const syncStore = { patToken: "kfm_live_pat_a" };
  let signoutMsg = null;

  const h = createPopupDomHarness({
    isOnline: false,
    localStore,
    syncStore,
    onSendMessage: (msg, cb) => {
      signoutMsg = msg;
      cb?.({ ok: true });
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks();
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(h.el("queue-status").style.display, "block");

  await h.el("toggle-config").click();
  await h.el("config-oauth-link").click();
  await flushMicrotasks();

  assert.strictEqual(signoutMsg?.type, "kfm-signout");
  assert.strictEqual(signoutMsg?.clearPat, true);
  assert.strictEqual(localStore.patToken, undefined);
  assert.strictEqual(syncStore.patToken, undefined);
  assert.strictEqual(localStore.kfmOfflineQueue, undefined);
  assert.strictEqual(localStore.kfmLast, undefined);
  assert.strictEqual(localStore.kfmPendingSave, undefined);
  assert.strictEqual(localStore.kfmSignInResult, undefined);
  assert.strictEqual(localStore.kfmSignedOut, undefined);
  assert.strictEqual(h.el("pat-token").value, "");
  assert.strictEqual(h.el("status-text").textContent, "");
  assert.strictEqual(h.el("queue-status").style.display, "none");
  assert.strictEqual(h.el("signin-view").classList.contains("active"), true);
});

test("3. Account A signs out -> Account B signs in: popup and side panel isolate queued count, status, draft, and B never drains A's URLs", async (t) => {
  const savedToB = [];
  const acctA = "oauth:https://app.keepfor.me:alice@example.com";
  const sharedStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-a",
      refreshToken: "rt-a",
      user: "alice@example.com",
      accountId: acctA,
    },
    kfmOfflineQueue: [
      {
        id: "q-a-1",
        url: "https://example.com/alice-secret-url",
        title: "Alice Secret",
        tags: ["private"],
        queuedAt: Date.now(),
        attempts: 0,
        accountId: acctA,
      },
    ],
    kfmLast: {
      ok: true,
      id: "alice-item-1",
      is_new: true,
      accountId: acctA,
      at: Date.now(),
    },
    kfmPendingSave: {
      attemptId: "att_alice",
      createdAt: Date.now(),
      url: "https://example.com/alice-draft",
      title: "Alice Draft",
      tags: "alice",
      autoSave: false,
      accountId: acctA,
    },
  };

  // Sidepanel open for Account A sees A's queued count and search results
  const sp = await loadSidepanelHarness(t, {
    tag: "sp_a_to_b",
    isOnline: false,
    localStore: sharedStore,
    fetchImpl: async () => mcpSaveResponse("b-item", true),
  });
  assert.strictEqual(sp.el("queue-status").style.display, "block");
  assert.strictEqual(
    sp.el("queue-status").querySelector(".msg-text").textContent,
    "1 save waiting for connection"
  );
  sp.el("s-list").innerHTML = `<div class="item">Alice search result</div>`;

  // Popup signs out Account A
  const popA = createPopupDomHarness({
    isOnline: false,
    localStore: sharedStore,
    onSendMessage: (msg, cb) => {
      if (msg.type === "kfm-signout") {
        delete sharedStore.kfmOAuth;
        delete sharedStore.kfmOfflineQueue;
        delete sharedStore.kfmLast;
        delete sharedStore.kfmPendingSave;
        cb({ ok: true });
      }
    },
  });
  t.after(() => popA.clearTimers());
  await popA.ready();
  await flushMicrotasks();
  assert.strictEqual(popA.el("status-text").textContent, "Saved");
  assert.strictEqual(popA.el("url-input").value, "https://example.com/alice-draft");

  await popA.el("signout-btn").click();
  await flushMicrotasks();

  // Notify sidepanel of sign-out via storage.onChanged
  await sp.dispatchStorageChanged({ kfmOAuth: { oldValue: {} }, kfmOfflineQueue: { oldValue: [] } });
  assert.strictEqual(sp.el("queue-status").style.display, "none");
  assert.strictEqual(sp.el("s-list").innerHTML, "");

  // Account B signs in while online
  sharedStore.kfmOAuth = {
    server: "https://app.keepfor.me",
    accessToken: "at-b",
    user: "bob@example.com",
    accountId: "oauth:https://app.keepfor.me:bob@example.com",
  };
  sp.setOnline(true);
  await sp.dispatchStorageChanged({ kfmOAuth: { newValue: sharedStore.kfmOAuth } });

  const popB = createPopupDomHarness({
    isOnline: true,
    localStore: sharedStore,
    tabs: [{ url: "https://example.com/bob-tab", title: "Bob Tab" }],
    fetchImpl: async (_url, init) => {
      savedToB.push(JSON.parse(init.body));
      return mcpSaveResponse("b-item", true);
    },
  });
  t.after(() => popB.clearTimers());
  await popB.ready();
  await flushMicrotasks();

  assert.strictEqual(savedToB.length, 0);
  assert.strictEqual(popB.el("user-display").textContent, "Signed in as bob@example.com");
  assert.strictEqual(popB.el("url-input").value, "https://example.com/bob-tab");
  assert.strictEqual(popB.el("status-text").textContent, "");
  assert.strictEqual(popB.el("queue-status").style.display, "none");
  assert.strictEqual(sp.el("queue-status").style.display, "none");
});

test("4. account switch without explicit sign-out (OAuth A -> OAuth B, PAT A -> PAT B, OAuth -> PAT) clears/isolates queue, kfmLast, kfmPendingSave", async (t) => {
  // 4a. OAuth A -> OAuth B via background kfm-signin
  const savedRequests = [];
  const bg = await loadBackgroundHarness(t, {
    tag: "switch_oauth_a_b",
    isOnline: true,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        clientId: "cid-1",
        accessToken: "at-a",
        user: "alice@example.com",
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
      },
      kfmOfflineQueue: [
        {
          id: "q-a-switch",
          url: "https://example.com/alice-only",
          tags: [],
          queuedAt: 9000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:alice@example.com",
        },
      ],
      kfmLast: {
        ok: true,
        url: "https://example.com/alice-last",
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
        at: 9500,
      },
      kfmPendingSave: {
        attemptId: "att_a",
        createdAt: 9500,
        url: "https://example.com/alice-draft",
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
      },
    },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/oauth/register")) {
        return {
          ok: true,
          status: 201,
          json: async () => ({ client_id: "cid-1" }),
        };
      }
      if (String(url).endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "at-b",
            refresh_token: "rt-b",
            expires_in: 3600,
            sub: "bob@example.com",
          }),
        };
      }
      savedRequests.push({ url, body: JSON.parse(init.body) });
      return mcpSaveResponse("b-1", true);
    },
  });

  // Reset savedRequests from startup drain for Alice, re-seed Alice queue while offline then switch to Bob
  await waitUntil(() => !bg.localStore.kfmOfflineQueue?.length);
  await bg.bg.offlineQueue.drain({ respectBackoff: true });
  savedRequests.length = 0;
  bg.localStore.kfmOfflineQueue = [
    {
      id: "q-a-2",
      url: "https://example.com/alice-only-2",
      tags: [],
      queuedAt: 9500,
      attempts: 0,
      accountId: "oauth:https://app.keepfor.me:alice@example.com",
    },
  ];
  bg.localStore.kfmLast = {
    ok: true,
    url: "https://example.com/alice-last",
    accountId: "oauth:https://app.keepfor.me:alice@example.com",
    at: 9500,
  };
  bg.localStore.kfmPendingSave = {
    attemptId: "att_a",
    createdAt: 9500,
    url: "https://example.com/alice-draft",
    accountId: "oauth:https://app.keepfor.me:alice@example.com",
  };

  const signInResp = await bg.sendMessage({
    type: "kfm-signin",
    server: "https://app.keepfor.me",
    attemptId: "att_b",
  });
  await flushMicrotasks();

  assert.strictEqual(signInResp.ok, true);
  assert.strictEqual(signInResp.accountId, "oauth:https://app.keepfor.me:bob@example.com");
  assert.strictEqual(bg.localStore.kfmOfflineQueue, undefined);
  assert.strictEqual(bg.localStore.kfmLast, undefined);
  assert.strictEqual(bg.localStore.kfmPendingSave, undefined);
  assert.strictEqual(savedRequests.length, 0, "Bob must never receive Alice's queued URLs");

  // 4b. PAT A -> PAT B in popup
  const patAId = await computePatAccountId("https://app.keepfor.me", "kfm_live_pat_one");
  const patSwitchStore = {
    workerUrl: "https://app.keepfor.me",
    patToken: "kfm_live_pat_one",
    kfmOfflineQueue: [
      {
        id: "q-pat-a",
        url: "https://example.com/pat-a-url",
        tags: [],
        queuedAt: Date.now(),
        attempts: 0,
        accountId: patAId,
      },
    ],
    kfmLast: { ok: true, id: "pat-a-item", is_new: true, accountId: patAId, at: Date.now() },
    kfmPendingSave: {
      attemptId: "att_pa",
      createdAt: Date.now(),
      url: "https://example.com/pat-a-draft",
      accountId: patAId,
      autoSave: false,
    },
  };
  const patCalls = [];
  const hPat = createPopupDomHarness({
    isOnline: false,
    localStore: patSwitchStore,
    fetchImpl: async (url, init) => {
      patCalls.push({ url, headers: init?.headers, body: init?.body });
      if (String(url).includes("/api/items")) {
        return { ok: true, status: 200, json: async () => ({ items: [] }) };
      }
      if (String(url).includes("/api/save")) {
        return { ok: false, status: 400, text: async () => "Missing url" };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  t.after(() => hPat.clearTimers());

  await hPat.ready();
  await flushMicrotasks();
  hPat.setOnline(true);
  await hPat.el("toggle-config").click();
  hPat.el("worker-url").value = "https://app.keepfor.me";
  hPat.el("pat-token").value = "kfm_live_pat_two";
  await hPat.el("save-config-btn").click();
  await flushMicrotasks();

  assert.strictEqual(patSwitchStore.patToken, "kfm_live_pat_two");
  assert.strictEqual(patSwitchStore.kfmOfflineQueue, undefined);
  assert.strictEqual(patSwitchStore.kfmLast, undefined);
  assert.strictEqual(patSwitchStore.kfmPendingSave, undefined);
  assert.strictEqual(
    patCalls.some((c) => String(c.body || "").includes("pat-a-url")),
    false
  );

  // 4c. OAuth -> PAT in popup clears kfmOAuth, queue, kfmLast, kfmPendingSave
  const oauthToPatStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-oauth",
      user: "alice@example.com",
      accountId: "oauth:https://app.keepfor.me:alice@example.com",
    },
    kfmOfflineQueue: [
      {
        id: "q-oa",
        url: "https://example.com/oauth-queued",
        tags: [],
        queuedAt: Date.now(),
        attempts: 0,
        accountId: "oauth:https://app.keepfor.me:alice@example.com",
      },
    ],
    kfmLast: {
      ok: true,
      id: "oa-1",
      is_new: true,
      accountId: "oauth:https://app.keepfor.me:alice@example.com",
      at: Date.now(),
    },
    kfmPendingSave: {
      attemptId: "att_oa",
      createdAt: Date.now(),
      url: "https://example.com/oauth-draft",
      accountId: "oauth:https://app.keepfor.me:alice@example.com",
      autoSave: false,
    },
  };
  const hSwitchMode = createPopupDomHarness({
    isOnline: false,
    localStore: oauthToPatStore,
    fetchImpl: async (url) => {
      if (String(url).includes("/api/items")) {
        return { ok: true, status: 200, json: async () => ({ items: [] }) };
      }
      if (String(url).includes("/api/save")) {
        return { ok: false, status: 400, text: async () => "Missing url" };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    },
  });
  t.after(() => hSwitchMode.clearTimers());

  await hSwitchMode.ready();
  await flushMicrotasks();
  hSwitchMode.setOnline(true);
  await hSwitchMode.el("toggle-config").click();
  hSwitchMode.el("worker-url").value = "https://app.keepfor.me";
  hSwitchMode.el("pat-token").value = "kfm_live_switched_pat";
  await hSwitchMode.el("save-config-btn").click();
  await flushMicrotasks();

  assert.strictEqual(oauthToPatStore.kfmOAuth, undefined);
  assert.strictEqual(oauthToPatStore.patToken, "kfm_live_switched_pat");
  assert.strictEqual(oauthToPatStore.kfmOfflineQueue, undefined);
  assert.strictEqual(oauthToPatStore.kfmLast, undefined);
  assert.strictEqual(oauthToPatStore.kfmPendingSave, undefined);
});

test("5. drain refuses foreign and legacy entries without accountId, and list/UI counts stay 0", async (t) => {
  const clock = createFakeClock(5000);
  t.after(() => clock.clearAll());

  assert.strictEqual(sanitizeQueueItem({ url: "https://example.com/leg" }).accountId, "");
  assert.strictEqual(
    sanitizeQueueItem({ url: "https://example.com/ok", accountId: "  acct-1  " }).accountId,
    "acct-1"
  );

  const acctA = "oauth:https://app.keepfor.me:alice";
  const acctB = "oauth:https://app.keepfor.me:bob";
  const backing = {
    [QUEUE_STORAGE_KEY]: [
      { id: "legacy-1", url: "https://example.com/legacy", tags: [], queuedAt: 1, attempts: 0 },
      { id: "foreign-1", url: "https://example.com/bob", tags: [], queuedAt: 2, attempts: 0, accountId: acctB },
      { id: "mine-1", url: "https://example.com/alice", tags: [], queuedAt: 3, attempts: 0, accountId: acctA },
    ],
  };
  let activeAcct = acctA;
  const savedUrls = [];

  const q = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => activeAcct,
    isOnline: () => true,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: async (item) => {
      savedUrls.push(item.url);
      return { id: "saved-1", is_new: true };
    },
  });

  assert.deepStrictEqual(await q.list({ accountId: null }), []);
  assert.deepStrictEqual(await q.list({ accountId: "" }), []);
  assert.strictEqual((await q.listForAccount(acctA)).length, 1);
  assert.strictEqual((await q.listForAccount(acctB)).length, 1);

  const resA = await q.drain();
  assert.strictEqual(resA.saved, 1);
  assert.deepStrictEqual(savedUrls, ["https://example.com/alice"]);
  assert.strictEqual(backing[QUEUE_STORAGE_KEY].length, 2);

  // When signed out, drain stops immediately and list returns []
  activeAcct = null;
  assert.deepStrictEqual(await q.list(), []);
  const resSignedOut = await q.drain();
  assert.strictEqual(resSignedOut.attempted, 0);
  assert.strictEqual(savedUrls.length, 1);
  assert.strictEqual(q.hasActiveTimer(), false);

  // Legacy-only queue for signed-in user does not save or schedule timer
  activeAcct = acctA;
  backing[QUEUE_STORAGE_KEY] = [
    { id: "legacy-only", url: "https://example.com/legacy-only", tags: [], queuedAt: 1, attempts: 0 },
  ];
  const resLegacy = await q.drain();
  assert.strictEqual(resLegacy.attempted, 0);
  assert.strictEqual(savedUrls.length, 1);
  assert.strictEqual(q.hasActiveTimer(), false);

  // Popup and sidepanel hide queue count when only legacy/foreign entries exist
  const uiStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-a",
      user: "alice",
      accountId: acctA,
    },
    kfmOfflineQueue: [
      { id: "leg-ui", url: "https://example.com/leg", tags: [], queuedAt: 1, attempts: 0 },
      { id: "for-ui", url: "https://example.com/for", tags: [], queuedAt: 2, attempts: 0, accountId: acctB },
    ],
  };
  const hPop = createPopupDomHarness({ isOnline: false, localStore: uiStore });
  t.after(() => hPop.clearTimers());
  await hPop.ready();
  await flushMicrotasks();
  assert.strictEqual(hPop.el("queue-status").style.display, "none");

  const sp = await loadSidepanelHarness(t, { tag: "sp_legacy_only", isOnline: false, localStore: uiStore });
  assert.strictEqual(sp.el("queue-status").style.display, "none");
});

test("6. in-flight drain racing explicit sign-out or account switch aborts without writing kfmLast, draining more, or arming timer", async (t) => {
  const clock = createFakeClock(7000);
  t.after(() => clock.clearAll());

  // 6a. Resolve mid-flight after explicit sign-out (clear)
  const backing1 = {};
  let activeAcct1 = "oauth:https://app.keepfor.me:alice";
  let releaseSave1;
  let saveCalls1 = 0;

  const q1 = createOfflineQueue({
    storage: makeFakeStorage(backing1),
    getAccountId: () => activeAcct1,
    isOnline: () => true,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: () =>
      new Promise((resolve) => {
        saveCalls1 += 1;
        releaseSave1 = () => resolve({ id: "should-not-write", is_new: true });
      }),
  });

  await q1.enqueueMany(
    [
      { url: "https://example.com/1", tags: [] },
      { url: "https://example.com/2", tags: [] },
    ],
    { schedule: false }
  );

  const drainPromise1 = q1.drain();
  await flushMicrotasks();
  assert.strictEqual(saveCalls1, 1);

  activeAcct1 = null;
  await q1.clear();
  releaseSave1();
  const res1 = await drainPromise1;

  assert.strictEqual(res1.aborted, true);
  assert.strictEqual(saveCalls1, 1);
  assert.strictEqual(backing1.kfmLast, undefined);
  assert.strictEqual(backing1[QUEUE_STORAGE_KEY], undefined);
  assert.strictEqual(q1.hasActiveTimer(), false);
  assert.strictEqual(clock.activeTimers().length, 0);

  // 6b. Reject (network/401) mid-flight after account switch to Bob
  const backing2 = {};
  let activeAcct2 = "oauth:https://app.keepfor.me:alice";
  let rejectSave2;
  let saveCalls2 = 0;
  let authErrors2 = 0;

  const q2 = createOfflineQueue({
    storage: makeFakeStorage(backing2),
    getAccountId: () => activeAcct2,
    isOnline: () => true,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: () =>
      new Promise((_resolve, reject) => {
        saveCalls2 += 1;
        rejectSave2 = () => {
          const err = new Error("Signed out, sign in again");
          err.status = 401;
          reject(err);
        };
      }),
    onAuthError: () => {
      authErrors2 += 1;
    },
  });

  await q2.enqueue({ url: "https://example.com/a-in-flight", tags: [] }, { schedule: false });
  const drainPromise2 = q2.drain();
  await flushMicrotasks();

  // Account switches to Bob and Bob queues his own URL
  activeAcct2 = "oauth:https://app.keepfor.me:bob";
  await q2.clear();
  await q2.enqueue({ url: "https://example.com/bob-new-item", tags: [] }, { schedule: false });

  rejectSave2();
  const res2 = await drainPromise2;

  assert.strictEqual(res2.aborted, true);
  assert.strictEqual(authErrors2, 0);
  assert.strictEqual(backing2.kfmLast, undefined);
  assert.strictEqual(backing2[QUEUE_STORAGE_KEY].length, 1);
  assert.strictEqual(backing2[QUEUE_STORAGE_KEY][0].url, "https://example.com/bob-new-item");
  assert.strictEqual(backing2[QUEUE_STORAGE_KEY][0].accountId, "oauth:https://app.keepfor.me:bob");
  assert.strictEqual(q2.hasActiveTimer(), false);
});

test("7. token refresh preserves accountId for both user-based and empty-user session OAuth records", async () => {
  const sessionId = createOAuthSessionAccountId("https://app.keepfor.me");
  const store = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      clientId: "cid-1",
      accessToken: "old-at",
      refreshToken: "rt-1",
      expiresAt: Date.now() - 1000,
      user: "",
      accountId: sessionId,
    },
  };
  const mockStorage = makeFakeStorage(store);
  const fetchRefresh = async (url) => {
    if (String(url).endsWith("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: "new-at",
          refresh_token: "rt-2",
          expires_in: 3600,
        }),
      };
    }
    return mcpSaveResponse("item-ref", true);
  };

  await saveViaMcp(
    "https://app.keepfor.me",
    store.kfmOAuth,
    "https://example.com/refresh",
    [],
    fetchRefresh,
    mockStorage
  );

  assert.strictEqual(store.kfmOAuth.accessToken, "new-at");
  assert.strictEqual(store.kfmOAuth.accountId, sessionId);

  // searchViaMcp refresh also preserves accountId even if caller omits accountId when user matches
  store.kfmOAuth.expiresAt = Date.now() - 1000;
  await searchViaMcp(
    "https://app.keepfor.me",
    {
      server: "https://app.keepfor.me",
      clientId: "cid-1",
      accessToken: "new-at",
      refreshToken: "rt-2",
      expiresAt: Date.now() - 1000,
      user: "",
    },
    "query",
    10,
    async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "new-at-2",
            refresh_token: "rt-3",
            expires_in: 3600,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({ jsonrpc: "2.0", id: 1, result: { items: [] } }),
      };
    },
    mockStorage
  );
  assert.strictEqual(store.kfmOAuth.accessToken, "new-at-2");
  assert.strictEqual(store.kfmOAuth.accountId, sessionId);

  // User-based setStoredAuth keeps deterministic accountId across refresh
  const userStore = {};
  const userStorage = makeFakeStorage(userStore);
  await setStoredAuth(
    {
      server: "https://app.keepfor.me",
      clientId: "cid-2",
      accessToken: "at-u1",
      refreshToken: "rt-u1",
      expiresIn: 3600,
      user: "Alice@Example.com",
    },
    userStorage
  );
  assert.strictEqual(
    userStore.kfmOAuth.accountId,
    "oauth:https://app.keepfor.me:alice@example.com"
  );
});

test("8. 401 re-auth: same account keeps kfmPendingSave; different account or empty-user re-auth discards prior draft and queue", async (t) => {
  // 8a. 401 records accountId on kfmSignedOut and kfmPendingSave; popup shows draft while signed out by 401
  const acctAlice = "oauth:https://app.keepfor.me:alice@example.com";
  const local401 = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "expired-a",
      user: "alice@example.com",
      accountId: acctAlice,
    },
    kfmOfflineQueue: [
      {
        id: "q-401-a",
        url: "https://example.com/a-queued",
        tags: [],
        queuedAt: Date.now(),
        attempts: 0,
        accountId: acctAlice,
      },
    ],
  };

  let saveCalls = 0;
  const authHeadersSeen = [];
  const h401 = createPopupDomHarness({
    localStore: local401,
    tabs: [{ url: "https://example.com/a-draft", title: "Alice Draft" }],
    fetchImpl: async (_url, init) => {
      saveCalls += 1;
      authHeadersSeen.push(init?.headers?.Authorization || "");
      return { ok: false, status: 401, text: async () => "Unauthorized" };
    },
    onSendMessage: (msg, cb) => {
      if (msg.type === "kfm-signin") {
        // Re-auth as Bob (different account)
        local401.kfmOAuth = {
          server: "https://app.keepfor.me",
          accessToken: "fresh-bob",
          user: "bob@example.com",
          accountId: "oauth:https://app.keepfor.me:bob@example.com",
        };
        cb({ ok: true, user: "bob@example.com", attemptId: msg.attemptId });
      }
    },
  });
  t.after(() => h401.clearTimers());

  await h401.ready();
  await h401.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(local401.kfmSignedOut.accountId, acctAlice);
  assert.strictEqual(local401.kfmPendingSave.accountId, acctAlice);
  assert.strictEqual(local401.kfmLast, undefined);

  // Reopen popup in 401 state: draft is shown for Alice's 401 session
  const hReopen401 = createPopupDomHarness({
    localStore: local401,
    tabs: [{ url: "https://example.com/other-tab", title: "Other" }],
  });
  t.after(() => hReopen401.clearTimers());
  await hReopen401.ready();
  assert.strictEqual(hReopen401.el("url-input").value, "https://example.com/a-draft");

  // Re-auth into Bob (different account) discards Alice's draft and queue without saving
  const callsBeforeReauth = saveCalls;
  await h401.el("reauth-btn").click();
  await flushMicrotasks(10);
  assert.strictEqual(
    saveCalls,
    callsBeforeReauth,
    "Alice's draft must NOT be auto-saved into Bob's account"
  );
  assert.strictEqual(
    authHeadersSeen.includes("Bearer fresh-bob"),
    false,
    "Bob's token must never be used for Alice's draft or queue"
  );
  assert.strictEqual(local401.kfmPendingSave, undefined);
  assert.strictEqual(local401.kfmOfflineQueue, undefined);

  // 8b. Empty-user 401 re-auth generates new session id and fails safe (discards prior draft & queue)
  const session1 = createOAuthSessionAccountId("https://app.keepfor.me");
  const bgEmpty = await loadBackgroundHarness(t, {
    tag: "empty_user_reauth",
    isOnline: false,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        clientId: "cid-1",
        accessToken: "at-empty-1",
        user: "",
        accountId: session1,
      },
      kfmOfflineQueue: [
        {
          id: "q-empty-1",
          url: "https://example.com/empty-user-queued",
          tags: [],
          queuedAt: 9000,
          attempts: 0,
          accountId: session1,
        },
      ],
      kfmPendingSave: {
        attemptId: "att_empty",
        createdAt: Date.now(),
        url: "https://example.com/empty-user-draft",
        accountId: session1,
        autoSave: true,
      },
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/oauth/register")) {
        return {
          ok: true,
          status: 201,
          json: async () => ({ client_id: "cid-1" }),
        };
      }
      if (String(url).endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "at-empty-2",
            refresh_token: "rt-empty-2",
            expires_in: 3600,
          }),
        };
      }
      return mcpSaveResponse("should-not-happen", true);
    },
  });

  await clearAuthOnUnauthorized({
    local: globalThis.chrome.storage.local,
    mode: "oauth",
  });
  assert.strictEqual(bgEmpty.localStore.kfmSignedOut.accountId, session1);

  const reauthResp = await bgEmpty.sendMessage({
    type: "kfm-signin",
    server: "https://app.keepfor.me",
    attemptId: "att_empty_2",
  });
  await flushMicrotasks();

  assert.strictEqual(reauthResp.ok, true);
  assert.notStrictEqual(reauthResp.accountId, session1);
  assert.strictEqual(bgEmpty.localStore.kfmOfflineQueue, undefined);
  assert.strictEqual(bgEmpty.localStore.kfmPendingSave, undefined);

  // 8c. Explicitly signed out popup removes stray kfmPendingSave and never applies it
  const strayStore = {
    kfmPendingSave: {
      attemptId: "att_stray",
      createdAt: Date.now(),
      url: "https://example.com/stray-draft",
      accountId: acctAlice,
      autoSave: false,
    },
  };
  const hStray = createPopupDomHarness({
    localStore: strayStore,
    tabs: [{ url: "https://example.com/clean-tab", title: "Clean" }],
  });
  t.after(() => hStray.clearTimers());
  await hStray.ready();
  assert.strictEqual(strayStore.kfmPendingSave, undefined);
  assert.strictEqual(hStray.el("url-input").value, "https://example.com/clean-tab");
});

test("9. 0.3.1 OAuth upgrade backfills stable deterministic accountId and is safe against concurrent callers and sign-out", async () => {
  const oauth031 = {
    server: "https://app.keepfor.me/",
    clientId: "cid-031",
    accessToken: "at-031-secret",
    refreshToken: "rt-031-secret",
    expiresAt: Date.now() + 3600000,
    user: "",
  };

  assert.strictEqual(deriveOAuthAccountId(oauth031), null);
  const expectedId = await deriveLegacyOAuthSessionAccountId(oauth031);
  assert.match(expectedId, /^oauth-session:https:\/\/app\.keepfor\.me:[0-9a-f]{24}$/);
  assert.strictEqual(expectedId.includes("at-031-secret"), false);
  assert.strictEqual(expectedId.includes("rt-031-secret"), false);
  assert.strictEqual(await computeAccountIdFromLocal({ kfmOAuth: oauth031 }), expectedId);

  // Access-token-only 0.3.1 OAuth record also derives deterministically
  const accessOnlyId = await deriveLegacyOAuthSessionAccountId({
    server: "https://app.keepfor.me",
    accessToken: "at-only-secret",
    user: "",
  });
  assert.match(accessOnlyId, /^oauth-session:https:\/\/app\.keepfor\.me:[0-9a-f]{24}$/);
  assert.strictEqual(accessOnlyId.includes("at-only-secret"), false);

  // Concurrent calls simulating background, popup, and side panel racing on shared storage
  const backing = { kfmOAuth: structuredClone(oauth031) };
  const makeDelayedStorage = (delayTicks = 1) => ({
    get: async (keys) => {
      for (let i = 0; i < delayTicks; i++) await Promise.resolve();
      const out = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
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
      for (const k of Array.isArray(keys) ? keys : [keys]) delete backing[k];
    },
  });

  const bgStorage = makeDelayedStorage(1);
  const popupStorage = makeDelayedStorage(2);
  const spStorage = makeDelayedStorage(3);

  const [id1, id2, id3, id4] = await Promise.all([
    getCurrentAccountId(bgStorage),
    ensureOAuthAccountId(oauth031, popupStorage),
    getCurrentAccountId(spStorage),
    getCurrentAccountId(bgStorage),
  ]);

  assert.strictEqual(id1, expectedId);
  assert.strictEqual(id2, expectedId);
  assert.strictEqual(id3, expectedId);
  assert.strictEqual(id4, expectedId);
  assert.strictEqual(backing.kfmOAuth.accountId, expectedId);

  // Concurrent sign-out during backfill must NOT resurrect kfmOAuth
  const raceStore = { kfmOAuth: structuredClone(oauth031) };
  let releaseReRead;
  let resolveRaceStarted;
  const raceStarted = new Promise((r) => {
    resolveRaceStarted = r;
  });
  let getCount = 0;
  const raceStorage = {
    get: async (keys) => {
      getCount += 1;
      if (getCount === 1) {
        resolveRaceStarted();
        await new Promise((resolve) => {
          releaseReRead = resolve;
        });
      }
      const out = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        if (k in raceStore) out[k] = structuredClone(raceStore[k]);
      }
      return out;
    },
    set: async (items) => {
      for (const [k, v] of Object.entries(items)) {
        raceStore[k] = structuredClone(v);
      }
    },
    remove: async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete raceStore[k];
    },
  };

  const backfillPromise = ensureOAuthAccountId(oauth031, raceStorage);
  await raceStarted;
  delete raceStore.kfmOAuth;
  releaseReRead();
  const afterSignoutId = await backfillPromise;
  assert.strictEqual(afterSignoutId, null);
  assert.strictEqual(raceStore.kfmOAuth, undefined);

  // Concurrent kfm-signin during backfill must NOT clobber the new account
  const switchStore = { kfmOAuth: structuredClone(oauth031) };
  let releaseSwitchRead;
  let resolveSwitchStarted;
  const switchStarted = new Promise((r) => {
    resolveSwitchStarted = r;
  });
  let switchGetCount = 0;
  const switchStorage = {
    get: async (keys) => {
      switchGetCount += 1;
      if (switchGetCount === 1) {
        resolveSwitchStarted();
        await new Promise((resolve) => {
          releaseSwitchRead = resolve;
        });
      }
      const out = {};
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        if (k in switchStore) out[k] = structuredClone(switchStore[k]);
      }
      return out;
    },
    set: async (items) => {
      for (const [k, v] of Object.entries(items)) {
        switchStore[k] = structuredClone(v);
      }
    },
    remove: async (keys) => {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete switchStore[k];
    },
  };

  const switchBackfill = ensureOAuthAccountId(oauth031, switchStorage);
  await switchStarted;
  switchStore.kfmOAuth = {
    server: "https://app.keepfor.me",
    clientId: "cid-new",
    accessToken: "at-bob",
    refreshToken: "rt-bob",
    user: "bob@example.com",
    accountId: "oauth:https://app.keepfor.me:bob@example.com",
  };
  releaseSwitchRead();
  const afterSwitchId = await switchBackfill;
  assert.strictEqual(afterSwitchId, null);
  assert.strictEqual(switchStore.kfmOAuth.accessToken, "at-bob");
  assert.strictEqual(
    switchStore.kfmOAuth.accountId,
    "oauth:https://app.keepfor.me:bob@example.com"
  );
});

test("10. 0.3.1 OAuth upgrade preserves backfilled accountId across token refresh and background queue drain", async (t) => {
  const oauth031 = {
    server: "https://app.keepfor.me",
    clientId: "cid-031",
    accessToken: "at-031-init",
    refreshToken: "rt-031-init",
    expiresAt: Date.now() - 1000,
    user: "",
  };
  const expectedId = await deriveLegacyOAuthSessionAccountId(oauth031);

  // 10a. saveViaMcp + searchViaMcp + setStoredAuth preserve backfilled accountId across token rotations
  const store = { kfmOAuth: structuredClone(oauth031) };
  const storage = makeFakeStorage(store);

  await saveViaMcp(
    "https://app.keepfor.me",
    store.kfmOAuth,
    "https://example.com/pre-refresh",
    [],
    async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "at-rot-1",
            refresh_token: "rt-rot-1",
            expires_in: 3600,
          }),
        };
      }
      return mcpSaveResponse("item-rot-1", true);
    },
    storage
  );
  assert.strictEqual(store.kfmOAuth.accessToken, "at-rot-1");
  assert.strictEqual(store.kfmOAuth.refreshToken, "rt-rot-1");
  assert.strictEqual(store.kfmOAuth.accountId, expectedId);

  let searchAttempts = 0;
  await searchViaMcp(
    "https://app.keepfor.me",
    store.kfmOAuth,
    "test",
    10,
    async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "at-rot-2",
            refresh_token: "rt-rot-2",
            expires_in: 3600,
          }),
        };
      }
      searchAttempts += 1;
      if (searchAttempts === 1) {
        return { ok: false, status: 401, text: async () => "Unauthorized" };
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ jsonrpc: "2.0", id: 1, result: { items: [] } }),
      };
    },
    storage
  );
  assert.strictEqual(store.kfmOAuth.accessToken, "at-rot-2");
  assert.strictEqual(store.kfmOAuth.refreshToken, "rt-rot-2");
  assert.strictEqual(store.kfmOAuth.accountId, expectedId);

  await setStoredAuth(
    {
      server: "https://app.keepfor.me",
      clientId: "cid-031",
      accessToken: "at-rot-3",
      refreshToken: "rt-rot-3",
      expiresIn: 3600,
      user: "",
    },
    storage
  );
  assert.strictEqual(store.kfmOAuth.accountId, expectedId);

  // 10b. Background saveViaConfig and offlineQueue drain across refresh after 0.3.1 upgrade
  const drainedUrls = [];
  const bg = await loadBackgroundHarness(t, {
    tag: "bg_031_refresh",
    isOnline: false,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        clientId: "cid-031",
        accessToken: "at-031-bg",
        refreshToken: "rt-031-bg",
        expiresAt: 1000,
        user: "",
      },
    },
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/oauth/token")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "at-031-bg-rot",
            refresh_token: "rt-031-bg-rot",
            expires_in: 3600,
          }),
        };
      }
      const body = JSON.parse(init.body);
      drainedUrls.push(body.params.arguments.url);
      return mcpSaveResponse("item-bg-rot", true);
    },
  });

  const bgExpectedId = await deriveLegacyOAuthSessionAccountId({
    server: "https://app.keepfor.me",
    accessToken: "at-031-bg",
    refreshToken: "rt-031-bg",
    user: "",
  });
  await waitUntil(() => bg.localStore.kfmOAuth?.accountId === bgExpectedId);
  assert.strictEqual(bg.localStore.kfmOAuth.accountId, bgExpectedId);
  await bg.bg.offlineQueue.drain({ respectBackoff: true });

  await bg.bg.offlineQueue.enqueue({
    url: "https://example.com/post-upgrade-bg",
    title: "Post Upgrade",
    tags: ["upg"],
  });
  assert.strictEqual(bg.localStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(bg.localStore.kfmOfflineQueue[0].accountId, bgExpectedId);

  bg.setOnline(true);
  const drainResp = await bg.sendMessage({ type: "kfm-drain-queue" });
  await flushMicrotasks(10);

  assert.strictEqual(drainResp.ok, true);
  assert.deepStrictEqual(drainedUrls, ["https://example.com/post-upgrade-bg"]);
  assert.strictEqual(bg.localStore.kfmOAuth.accessToken, "at-031-bg-rot");
  assert.strictEqual(bg.localStore.kfmOAuth.refreshToken, "rt-031-bg-rot");
  assert.strictEqual(bg.localStore.kfmOAuth.accountId, bgExpectedId);
  assert.strictEqual(bg.localStore.kfmLast.accountId, bgExpectedId);
  assert.strictEqual(bg.localStore.kfmOfflineQueue.length, 0);
});

test("11. 0.3.1 OAuth popup and sidepanel backfill on load, keep legacy unbound state fail-safe, support new items, and clear on sign-out", async (t) => {
  const oauth031 = {
    server: "https://app.keepfor.me",
    clientId: "cid-031",
    accessToken: "at-031-ui",
    refreshToken: "rt-031-ui",
    expiresAt: Date.now() + 3600000,
    user: "",
  };
  const expectedId = await deriveLegacyOAuthSessionAccountId(oauth031);

  const sharedStore = {
    kfmOAuth: structuredClone(oauth031),
    kfmOfflineQueue: [
      {
        id: "leg-q-1",
        url: "https://example.com/legacy-queued",
        tags: [],
        queuedAt: Date.now() - 5000,
        attempts: 0,
      },
    ],
    kfmLast: {
      ok: true,
      id: "leg-last-1",
      is_new: true,
      at: Date.now() - 1000,
    },
    kfmPendingSave: {
      attemptId: "att_leg_1",
      createdAt: Date.now() - 1000,
      url: "https://example.com/legacy-draft",
      title: "Legacy Draft",
      autoSave: false,
    },
  };

  // Sidepanel loads online: backfills accountId, never drains legacy queue, shows 0 waiting
  const spSaves = [];
  const sp = await loadSidepanelHarness(t, {
    tag: "sp_031_upgrade",
    isOnline: true,
    localStore: sharedStore,
    fetchImpl: async (_url, init) => {
      spSaves.push(JSON.parse(init.body));
      return mcpSaveResponse("should-not-drain-legacy", true);
    },
  });
  await waitUntil(() => sharedStore.kfmOAuth.accountId === expectedId);
  await flushMicrotasks(12);

  assert.strictEqual(sharedStore.kfmOAuth.accountId, expectedId);
  assert.strictEqual(spSaves.length, 0);
  assert.strictEqual(sp.el("queue-status").style.display, "none");
  assert.strictEqual(sharedStore.kfmOfflineQueue.length, 1);

  // Popup alone also backfills kfmOAuth.accountId on load when not yet persisted
  const popupOnlyStore = {
    kfmOAuth: structuredClone(oauth031),
    kfmLast: {
      ok: true,
      id: "leg-last-pop",
      is_new: true,
      at: Date.now() - 1000,
    },
    kfmPendingSave: {
      attemptId: "att_leg_pop",
      createdAt: Date.now() - 1000,
      url: "https://example.com/legacy-draft-pop",
      autoSave: false,
    },
    kfmOfflineQueue: [
      {
        id: "leg-q-pop",
        url: "https://example.com/legacy-queued-pop",
        tags: [],
        queuedAt: Date.now() - 5000,
        attempts: 0,
      },
    ],
  };
  const hPopOnly = createPopupDomHarness({
    isOnline: false,
    localStore: popupOnlyStore,
    tabs: [{ url: "https://example.com/pop-only-tab", title: "Pop Only" }],
  });
  t.after(() => hPopOnly.clearTimers());

  await hPopOnly.ready();
  await waitUntil(() => popupOnlyStore.kfmOAuth.accountId === expectedId);
  await flushMicrotasks(12);
  assert.strictEqual(popupOnlyStore.kfmOAuth.accountId, expectedId);
  assert.strictEqual(popupOnlyStore.kfmLast, undefined);
  assert.strictEqual(popupOnlyStore.kfmPendingSave, undefined);
  assert.strictEqual(hPopOnly.el("status-text").textContent, "");
  assert.strictEqual(hPopOnly.el("url-input").value, "https://example.com/pop-only-tab");
  assert.strictEqual(hPopOnly.el("queue-status").style.display, "none");

  // Popup loads offline after sidepanel backfill: ignores & clears legacy kfmLast/kfmPendingSave, hides legacy queue
  const h = createPopupDomHarness({
    isOnline: false,
    localStore: sharedStore,
    tabs: [{ url: "https://example.com/current-page", title: "Current Page" }],
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks(12);

  assert.strictEqual(h.el("main-view").classList.contains("hidden"), false);
  assert.strictEqual(h.el("status-text").textContent, "");
  assert.strictEqual(h.el("url-input").value, "https://example.com/current-page");
  assert.strictEqual(h.el("queue-status").style.display, "none");
  assert.strictEqual(sharedStore.kfmLast, undefined);
  assert.strictEqual(sharedStore.kfmPendingSave, undefined);

  // New offline save after upgrade gets backfilled accountId and is counted (not legacy item)
  await h.el("save-btn").click();
  await flushMicrotasks(12);

  assert.strictEqual(sharedStore.kfmOfflineQueue.length, 2);
  assert.strictEqual(sharedStore.kfmOfflineQueue[0].id, "leg-q-1");
  assert.strictEqual(sharedStore.kfmOfflineQueue[1].url, "https://example.com/current-page");
  assert.strictEqual(sharedStore.kfmOfflineQueue[1].accountId, expectedId);

  await sp.dispatchStorageChanged({ kfmOfflineQueue: { newValue: sharedStore.kfmOfflineQueue } });
  assert.strictEqual(sp.el("queue-status").style.display, "block");
  assert.strictEqual(
    sp.el("queue-status").querySelector(".msg-text").textContent,
    "1 save waiting for connection"
  );

  // Post-upgrade kfmPendingSave with backfilled accountId IS restored on reopen
  sharedStore.kfmPendingSave = {
    attemptId: "att_post_upg",
    createdAt: Date.now(),
    url: "https://example.com/post-upgrade-draft",
    title: "Post Upgrade Draft",
    autoSave: false,
    accountId: expectedId,
  };
  const hReopen = createPopupDomHarness({
    isOnline: false,
    localStore: sharedStore,
    tabs: [{ url: "https://example.com/other-tab", title: "Other Tab" }],
  });
  t.after(() => hReopen.clearTimers());

  await hReopen.ready();
  await flushMicrotasks(12);
  assert.strictEqual(hReopen.el("url-input").value, "https://example.com/post-upgrade-draft");
  assert.strictEqual(hReopen.el("queue-status").style.display, "block");

  // Explicit sign-out after upgrade clears backfilled session and all cached state
  await hReopen.el("signout-btn").click();
  await flushMicrotasks(12);

  assert.strictEqual(sharedStore.kfmOAuth, undefined);
  assert.strictEqual(sharedStore.kfmOfflineQueue, undefined);
  assert.strictEqual(sharedStore.kfmLast, undefined);
  assert.strictEqual(sharedStore.kfmPendingSave, undefined);
  assert.strictEqual(sharedStore.kfmSignedOut, undefined);
  assert.strictEqual(hReopen.el("queue-status").style.display, "none");
  assert.strictEqual(hReopen.el("signin-view").classList.contains("active"), true);
});

test("12. first-run sign-in without sub/email keeps and tags matching kfmPendingSave so open and reopened popups auto-save once (Chrome and Firefox)", async (t) => {
  for (const useBrowserApi of [false, true]) {
    const apiLabel = useBrowserApi ? "browser" : "chrome";

    // 12a. Popup stays open during first-run OAuth sign-in (/oauth/token omits sub and email)
    let openSaveCalls = 0;
    const openStore = {};
    const bgOpen = await loadBackgroundHarness(t, {
      tag: `first_run_open_${apiLabel}`,
      useBrowserApi,
      isOnline: true,
      localStore: openStore,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/oauth/register")) {
          return {
            ok: true,
            status: 201,
            json: async () => ({ client_id: "cid-first-run" }),
          };
        }
        if (String(url).endsWith("/oauth/token")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: "at-first-open",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "rt-first-open",
              scope: "write offline_access",
              resource: "https://app.keepfor.me",
            }),
          };
        }
        openSaveCalls += 1;
        return mcpSaveResponse("item-first-open", true);
      },
    });

    const hOpen = createPopupDomHarness({
      isOnline: true,
      localStore: openStore,
      tabs: [{ url: "https://example.com/first-run-open", title: "First Run Open" }],
      fetchImpl: globalThis.fetch,
      onSendMessage: async (msg, cb) => {
        const resp = await bgOpen.sendMessage(msg);
        cb(resp);
      },
    });
    t.after(() => hOpen.clearTimers());

    await hOpen.ready();
    hOpen.el("tags-input").value = "first, open";
    await hOpen.el("signin-btn").click();
    await waitUntil(() => openSaveCalls === 1 && hOpen.el("status-text").textContent === "Saved");
    await flushMicrotasks(10);

    assert.strictEqual(openSaveCalls, 1, `${apiLabel}: open popup must auto-save once`);
    assert.match(
      openStore.kfmOAuth.accountId,
      /^oauth-session:https:\/\/app\.keepfor\.me:[0-9a-f-]+$/
    );
    assert.strictEqual(openStore.kfmPendingSave, undefined);
    assert.strictEqual(hOpen.el("status-text").textContent, "Saved");
    assert.strictEqual(
      hOpen.el("status-open-library").href,
      "https://app.keepfor.me/items/item-first-open"
    );

    // 12b. Popup closes during first-run OAuth sign-in and reopens after kfm-signin completes
    let reopenSaveCalls = 0;
    const reopenStore = {};
    const bgReopen = await loadBackgroundHarness(t, {
      tag: `first_run_reopen_${apiLabel}`,
      useBrowserApi,
      isOnline: true,
      localStore: reopenStore,
      fetchImpl: async (url) => {
        if (String(url).endsWith("/oauth/register")) {
          return {
            ok: true,
            status: 201,
            json: async () => ({ client_id: "cid-first-reopen" }),
          };
        }
        if (String(url).endsWith("/oauth/token")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              access_token: "at-first-reopen",
              token_type: "Bearer",
              expires_in: 3600,
              refresh_token: "rt-first-reopen",
              scope: "write offline_access",
              resource: "https://app.keepfor.me",
            }),
          };
        }
        reopenSaveCalls += 1;
        return mcpSaveResponse("item-first-reopen", true);
      },
    });

    // Initial popup writes draft with attemptId and sends kfm-signin, then closes before response
    let capturedSigninMsg = null;
    const hBeforeClose = createPopupDomHarness({
      isOnline: true,
      localStore: reopenStore,
      tabs: [{ url: "https://example.com/first-run-reopen", title: "First Run Reopen" }],
      onSendMessage: (msg) => {
        capturedSigninMsg = msg;
        // Popup closes while web auth flow is in progress (callback never runs in closed popup)
      },
    });
    t.after(() => hBeforeClose.clearTimers());

    await hBeforeClose.ready();
    hBeforeClose.el("tags-input").value = "reopen, tag";
    await hBeforeClose.el("signin-btn").click();
    await flushMicrotasks(5);

    assert.ok(capturedSigninMsg?.attemptId);
    assert.ok(reopenStore.kfmPendingSave);
    assert.strictEqual(reopenStore.kfmPendingSave.accountId, undefined);

    const signinResp = await bgReopen.sendMessage(capturedSigninMsg);
    assert.strictEqual(signinResp.ok, true);
    assert.ok(reopenStore.kfmPendingSave, `${apiLabel}: matching draft must survive kfm-signin`);
    assert.strictEqual(reopenStore.kfmPendingSave.accountId, signinResp.accountId);
    assert.strictEqual(reopenSaveCalls, 0);

    // User reopens popup (even on another tab) -> draft is restored and auto-saved once
    const hReopened = createPopupDomHarness({
      isOnline: true,
      localStore: reopenStore,
      tabs: [{ url: "https://example.com/unrelated-tab", title: "Unrelated" }],
      fetchImpl: globalThis.fetch,
    });
    t.after(() => hReopened.clearTimers());

    await hReopened.ready();
    await waitUntil(
      () => reopenSaveCalls === 1 && hReopened.el("status-text").textContent === "Saved"
    );
    await flushMicrotasks(10);

    assert.strictEqual(reopenSaveCalls, 1, `${apiLabel}: reopened popup must auto-save once`);
    assert.strictEqual(hReopened.el("url-input").value, "https://example.com/first-run-reopen");
    assert.strictEqual(hReopened.el("tags-input").value, "reopen, tag");
    assert.strictEqual(hReopened.el("status-text").textContent, "Saved");
    assert.strictEqual(reopenStore.kfmPendingSave, undefined);
  }
});

test("13. first-run sign-in without sub/email still discards mismatched attemptId or foreign-account drafts", async (t) => {
  const tokenNoUserFetch = async (url) => {
    if (String(url).endsWith("/oauth/register")) {
      return { ok: true, status: 201, json: async () => ({ client_id: "cid-1" }) };
    }
    if (String(url).endsWith("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: "at-fresh",
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: "rt-fresh",
          scope: "write offline_access",
          resource: "https://app.keepfor.me",
        }),
      };
    }
    throw new Error("Unexpected save call");
  };

  // 13a. Mismatched attemptId on first-run sign-in is discarded
  const mismatchStore = {
    kfmPendingSave: {
      attemptId: "att_other",
      createdAt: Date.now(),
      url: "https://example.com/mismatched",
      autoSave: true,
    },
  };
  const bgMismatch = await loadBackgroundHarness(t, {
    tag: "first_run_mismatch_attempt",
    isOnline: false,
    localStore: mismatchStore,
    fetchImpl: tokenNoUserFetch,
  });
  const respMismatch = await bgMismatch.sendMessage({
    type: "kfm-signin",
    server: "https://app.keepfor.me",
    attemptId: "att_current",
  });
  assert.strictEqual(respMismatch.ok, true);
  assert.strictEqual(mismatchStore.kfmPendingSave, undefined);

  // 13b. Draft bound to another accountId is discarded even if attemptId matches
  const foreignStore = {
    kfmPendingSave: {
      attemptId: "att_same",
      createdAt: Date.now(),
      url: "https://example.com/foreign-bound",
      accountId: "oauth:https://app.keepfor.me:other@example.com",
      autoSave: true,
    },
  };
  const bgForeign = await loadBackgroundHarness(t, {
    tag: "first_run_foreign_draft",
    isOnline: false,
    localStore: foreignStore,
    fetchImpl: tokenNoUserFetch,
  });
  const respForeign = await bgForeign.sendMessage({
    type: "kfm-signin",
    server: "https://app.keepfor.me",
    attemptId: "att_same",
  });
  assert.strictEqual(respForeign.ok, true);
  assert.strictEqual(foreignStore.kfmPendingSave, undefined);

  // 13c. Missing attemptId on kfm-signin discards draft
  const noAttemptStore = {
    kfmPendingSave: {
      attemptId: "att_orphan",
      createdAt: Date.now(),
      url: "https://example.com/no-attempt",
      autoSave: true,
    },
  };
  const bgNoAttempt = await loadBackgroundHarness(t, {
    tag: "first_run_no_attempt",
    isOnline: false,
    localStore: noAttemptStore,
    fetchImpl: tokenNoUserFetch,
  });
  const respNoAttempt = await bgNoAttempt.sendMessage({
    type: "kfm-signin",
    server: "https://app.keepfor.me",
  });
  assert.strictEqual(respNoAttempt.ok, true);
  assert.strictEqual(noAttemptStore.kfmPendingSave, undefined);
});

test("14. queued drain aborts before sending HTTP request if account switches or signs out after drain initial check", async (t) => {
  const acctA = "oauth:https://app.keepfor.me:alice@example.com";
  const acctB = "oauth:https://app.keepfor.me:bob@example.com";

  // 14a. Account switches to Bob between drain() initial check and saveViaConfig reading credentials
  const sentHeadersA = [];
  const localSwitch = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-alice",
      user: "alice@example.com",
      accountId: acctA,
    },
    kfmOfflineQueue: [
      {
        id: "q-race-1",
        url: "https://example.com/alice-queued",
        title: "Alice Queued",
        tags: [],
        queuedAt: 9000,
        attempts: 0,
        accountId: acctA,
      },
    ],
  };

  const bgSwitch = await loadBackgroundHarness(t, {
    tag: "drain_switch_before_send",
    isOnline: false,
    localStore: localSwitch,
    fetchImpl: async (_url, init) => {
      sentHeadersA.push(init?.headers?.Authorization);
      return mcpSaveResponse("should-not-send", true);
    },
  });

  const origGet = globalThis.chrome.storage.local.get;
  let injectedSwitch = false;
  globalThis.chrome.storage.local.get = async (keys) => {
    const list = Array.isArray(keys) ? keys : [keys];
    if (!injectedSwitch && list.includes("kfmOfflineQueue")) {
      const res = await origGet(keys);
      injectedSwitch = true;
      localSwitch.kfmOAuth = {
        server: "https://app.keepfor.me",
        accessToken: "at-bob",
        user: "bob@example.com",
        accountId: acctB,
      };
      return res;
    }
    return origGet(keys);
  };

  bgSwitch.setOnline(true);
  const drainRes1 = await bgSwitch.bg.offlineQueue.drain({ resetWake: true });
  assert.strictEqual(drainRes1.aborted, true);
  assert.strictEqual(sentHeadersA.length, 0, "must never send save with Bob's credentials");
  assert.strictEqual(localSwitch.kfmLast, undefined);
  assert.strictEqual(localSwitch.kfmOAuth.accountId, acctB);
  assert.strictEqual(localSwitch.kfmOfflineQueue[0].attempts, 0);

  // 14b. Explicit sign-out between drain() initial check and saveViaConfig aborts without fetch or kfmLast
  const sentHeadersSignout = [];
  const localSignout = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-alice",
      user: "alice@example.com",
      accountId: acctA,
    },
    kfmOfflineQueue: [
      {
        id: "q-race-2",
        url: "https://example.com/alice-signout-race",
        title: "Alice Signout",
        tags: [],
        queuedAt: 9000,
        attempts: 0,
        accountId: acctA,
      },
    ],
  };

  const bgSignout = await loadBackgroundHarness(t, {
    tag: "drain_signout_before_send",
    isOnline: false,
    localStore: localSignout,
    fetchImpl: async (_url, init) => {
      sentHeadersSignout.push(init?.headers?.Authorization);
      return mcpSaveResponse("should-not-send", true);
    },
  });

  const origGet2 = globalThis.chrome.storage.local.get;
  let injectedSignout = false;
  globalThis.chrome.storage.local.get = async (keys) => {
    const list = Array.isArray(keys) ? keys : [keys];
    if (!injectedSignout && list.includes("kfmOfflineQueue")) {
      const res = await origGet2(keys);
      injectedSignout = true;
      delete localSignout.kfmOAuth;
      return res;
    }
    return origGet2(keys);
  };

  bgSignout.setOnline(true);
  const drainRes2 = await bgSignout.bg.offlineQueue.drain({ resetWake: true });
  assert.strictEqual(drainRes2.aborted, true);
  assert.strictEqual(sentHeadersSignout.length, 0);
  assert.strictEqual(localSignout.kfmLast, undefined);
  assert.strictEqual(localSignout.kfmSignedOut, undefined);
});

test("15. account switch during 401 token refresh aborts retry request without mutating new auth or writing kfmLast", async (t) => {
  const acctA = "oauth:https://app.keepfor.me:alice@example.com";
  const acctB = "oauth:https://app.keepfor.me:bob@example.com";

  // 15a. Background queue drain -> saveViaConfig -> 401 -> refreshToken -> account switches to Bob -> retry aborted
  const mcpCalls = [];
  const localBg = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      clientId: "cid-a",
      accessToken: "at-alice-expired",
      refreshToken: "rt-alice",
      expiresAt: 999999999,
      user: "alice@example.com",
      accountId: acctA,
    },
    kfmOfflineQueue: [
      {
        id: "q-401-refresh-race",
        url: "https://example.com/alice-retry-race",
        title: "Retry Race",
        tags: [],
        queuedAt: 9000,
        attempts: 0,
        accountId: acctA,
      },
    ],
  };

  const bg = await loadBackgroundHarness(t, {
    tag: "drain_401_refresh_switch",
    isOnline: false,
    localStore: localBg,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith("/oauth/token")) {
        localBg.kfmOAuth = {
          server: "https://app.keepfor.me",
          clientId: "cid-b",
          accessToken: "at-bob-active",
          refreshToken: "rt-bob",
          expiresAt: 999999999,
          user: "bob@example.com",
          accountId: acctB,
        };
        return {
          ok: true,
          status: 200,
          json: async () => ({
            access_token: "at-alice-refreshed",
            refresh_token: "rt-alice-2",
            expires_in: 3600,
          }),
        };
      }
      mcpCalls.push(init?.headers?.Authorization);
      return { ok: false, status: 401, text: async () => "Unauthorized" };
    },
  });

  bg.setOnline(true);
  const resBg = await bg.bg.offlineQueue.drain({ resetWake: true });
  assert.strictEqual(resBg.aborted, true);
  assert.strictEqual(mcpCalls.length, 1, "initial 401 only; retry request must be aborted");
  assert.strictEqual(mcpCalls[0], "Bearer at-alice-expired");
  assert.strictEqual(localBg.kfmOAuth.accountId, acctB);
  assert.strictEqual(localBg.kfmOAuth.accessToken, "at-bob-active");
  assert.strictEqual(localBg.kfmLast, undefined);
  assert.strictEqual(localBg.kfmSignedOut, undefined);

  // 15b. Direct saveViaMcp with expectedAccountId aborts retry when account switches during 401 refresh
  const mcpDirectCalls = [];
  const directStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      clientId: "cid-a",
      accessToken: "at-alice-expired",
      refreshToken: "rt-alice",
      expiresAt: Date.now() + 3600000,
      user: "alice@example.com",
      accountId: acctA,
    },
  };
  const directStorage = makeFakeStorage(directStore);

  await assert.rejects(
    () =>
      saveViaMcp(
        "https://app.keepfor.me",
        directStore.kfmOAuth,
        "https://example.com/direct-retry-race",
        [],
        async (url, init) => {
          if (String(url).endsWith("/oauth/token")) {
            directStore.kfmOAuth = {
              server: "https://app.keepfor.me",
              clientId: "cid-b",
              accessToken: "at-bob",
              refreshToken: "rt-bob",
              user: "bob@example.com",
              accountId: acctB,
            };
            return {
              ok: true,
              status: 200,
              json: async () => ({
                access_token: "at-alice-refreshed",
                refresh_token: "rt-alice-2",
                expires_in: 3600,
              }),
            };
          }
          mcpDirectCalls.push(init?.headers?.Authorization);
          return { ok: false, status: 401, text: async () => "Unauthorized" };
        },
        directStorage,
        undefined,
        { expectedAccountId: acctA }
      ),
    (err) => err.isAccountMismatch === true && err.code === "ACCOUNT_MISMATCH"
  );
  assert.strictEqual(mcpDirectCalls.length, 1);
  assert.strictEqual(directStore.kfmOAuth.accessToken, "at-bob");
  assert.strictEqual(directStore.kfmOAuth.accountId, acctB);

  // 15c. Account switches while 401 refresh fails: must not wipe Bob's auth or write kfmLast
  const localFailRefresh = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      clientId: "cid-a",
      accessToken: "at-alice-expired",
      refreshToken: "rt-alice-bad",
      expiresAt: 999999999,
      user: "alice@example.com",
      accountId: acctA,
    },
    kfmOfflineQueue: [
      {
        id: "q-401-refresh-fail-race",
        url: "https://example.com/alice-refresh-fail",
        title: "Refresh Fail",
        tags: [],
        queuedAt: 9000,
        attempts: 0,
        accountId: acctA,
      },
    ],
  };
  const bgFailRefresh = await loadBackgroundHarness(t, {
    tag: "drain_401_refresh_fail_switch",
    isOnline: false,
    localStore: localFailRefresh,
    fetchImpl: async (url) => {
      if (String(url).endsWith("/oauth/token")) {
        localFailRefresh.kfmOAuth = {
          server: "https://app.keepfor.me",
          clientId: "cid-b",
          accessToken: "at-bob-safe",
          refreshToken: "rt-bob-safe",
          user: "bob@example.com",
          accountId: acctB,
        };
        return { ok: false, status: 401, text: async () => "invalid_grant" };
      }
      return { ok: false, status: 401, text: async () => "Unauthorized" };
    },
  });
  bgFailRefresh.setOnline(true);
  const resFail = await bgFailRefresh.bg.offlineQueue.drain({ resetWake: true });
  assert.strictEqual(resFail.aborted, true);
  assert.strictEqual(localFailRefresh.kfmOAuth.accountId, acctB);
  assert.strictEqual(localFailRefresh.kfmOAuth.accessToken, "at-bob-safe");
  assert.strictEqual(localFailRefresh.kfmLast, undefined);
  assert.strictEqual(localFailRefresh.kfmSignedOut, undefined);
});

test("16. context-menu save hitting network error after sign-out or account switch drops entry instead of queueing for new account", async (t) => {
  const sessionA = createOAuthSessionAccountId("https://app.keepfor.me");
  const acctB = "oauth:https://app.keepfor.me:bob@example.com";

  // 16a. Sign-out during in-flight context-menu save that fails with network error
  const signoutStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-session-a",
      user: "",
      accountId: sessionA,
    },
  };
  let releaseSignoutFetch;
  const bgSignout = await loadBackgroundHarness(t, {
    tag: "ctx_net_err_signout",
    isOnline: true,
    localStore: signoutStore,
    fetchImpl: (url) => {
      if (String(url).endsWith("/oauth/revoke")) {
        return Promise.resolve({ ok: true, status: 200 });
      }
      return new Promise((_resolve, reject) => {
        releaseSignoutFetch = () => reject(new TypeError("Failed to fetch"));
      });
    },
  });

  const ctxPromise1 = bgSignout.triggerContextMenu(
    { menuItemId: "kfm-save-page" },
    { url: "https://example.com/ctx-after-signout", title: "After Signout" }
  );
  await flushMicrotasks(5);
  assert.ok(releaseSignoutFetch);

  await bgSignout.sendMessage({ type: "kfm-signout" });
  releaseSignoutFetch();
  await ctxPromise1;
  await flushMicrotasks(5);

  assert.strictEqual(signoutStore.kfmOfflineQueue, undefined);
  assert.strictEqual(signoutStore.kfmLast, undefined);

  // 16b. Account switch (A -> B) during in-flight context-menu save that fails with network error
  const switchStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-session-a",
      user: "",
      accountId: sessionA,
    },
  };
  let releaseSwitchFetch;
  const bobRequests = [];
  const bgSwitch = await loadBackgroundHarness(t, {
    tag: "ctx_net_err_switch",
    isOnline: true,
    localStore: switchStore,
    fetchImpl: (_url, init) => {
      if (init?.headers?.Authorization === "Bearer at-bob") {
        bobRequests.push(JSON.parse(init.body));
        return Promise.resolve(mcpSaveResponse("bob-should-not-get", true));
      }
      return new Promise((_resolve, reject) => {
        releaseSwitchFetch = () => reject(new TypeError("Failed to fetch"));
      });
    },
  });

  const ctxPromise2 = bgSwitch.triggerContextMenu(
    { menuItemId: "kfm-save-link", linkUrl: "https://example.com/alice-private-ctx" },
    {}
  );
  await flushMicrotasks(5);
  assert.ok(releaseSwitchFetch);

  switchStore.kfmOAuth = {
    server: "https://app.keepfor.me",
    accessToken: "at-bob",
    user: "bob@example.com",
    accountId: acctB,
  };
  releaseSwitchFetch();
  await ctxPromise2;
  await flushMicrotasks(5);

  assert.strictEqual(switchStore.kfmOfflineQueue, undefined);
  assert.strictEqual(switchStore.kfmLast, undefined);
  await bgSwitch.bg.offlineQueue.drain({ resetWake: true });
  assert.strictEqual(bobRequests.length, 0);

  // 16c. Context-menu save hitting network error while same sessionA remains active queues with accountId=sessionA
  const sameStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-session-a",
      user: "",
      accountId: sessionA,
    },
  };
  const bgSame = await loadBackgroundHarness(t, {
    tag: "ctx_net_err_same_acct",
    isOnline: true,
    localStore: sameStore,
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });

  await bgSame.triggerContextMenu(
    { menuItemId: "kfm-save-page" },
    { url: "https://example.com/ctx-queued-same", title: "Queued Same" }
  );
  await flushMicrotasks(5);

  assert.strictEqual(sameStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(sameStore.kfmOfflineQueue[0].accountId, sessionA);
  assert.strictEqual(sameStore.kfmOfflineQueue[0].url, "https://example.com/ctx-queued-same");
});

test("17. popup and sidepanel in-flight saves/drains abort on account switch without enqueueing to new account, and preserve -32001 drafts for no-sub/no-email sessions", async (t) => {
  const sessionA = createOAuthSessionAccountId("https://app.keepfor.me");
  const acctB = "oauth:https://app.keepfor.me:bob@example.com";

  // 17a. Popup in-flight save hitting network error after account switch to Bob does NOT enqueue into Bob's queue
  let releasePopupFetch;
  const popupStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-session-a",
      user: "",
      accountId: sessionA,
    },
  };
  const hPop = createPopupDomHarness({
    isOnline: true,
    localStore: popupStore,
    tabs: [{ url: "https://example.com/popup-race-url", title: "Popup Race" }],
    fetchImpl: () =>
      new Promise((_resolve, reject) => {
        releasePopupFetch = () => reject(new TypeError("Failed to fetch"));
      }),
  });
  t.after(() => hPop.clearTimers());

  await hPop.ready();
  const saveClickPromise = hPop.el("save-btn").click();
  await flushMicrotasks(5);
  assert.ok(releasePopupFetch);

  popupStore.kfmOAuth = {
    server: "https://app.keepfor.me",
    accessToken: "at-bob",
    user: "bob@example.com",
    accountId: acctB,
  };
  releasePopupFetch();
  await saveClickPromise;
  await flushMicrotasks(5);

  assert.strictEqual(popupStore.kfmOfflineQueue, undefined);
  assert.strictEqual(popupStore.kfmLast, undefined);

  // 17b. Popup -32001 plan_limit on no-sub/no-email session preserves auth + draft with sessionA accountId across reopen
  const limitStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-session-a",
      user: "",
      accountId: sessionA,
    },
  };
  const hLimit = createPopupDomHarness({
    isOnline: true,
    localStore: limitStore,
    tabs: [{ url: "https://example.com/session-limit", title: "Session Limit" }],
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          error: { code: -32001, message: "plan limit" },
        }),
    }),
  });
  t.after(() => hLimit.clearTimers());

  await hLimit.ready();
  hLimit.el("tags-input").value = "keep, draft";
  await hLimit.el("save-btn").click();
  await flushMicrotasks(5);

  assert.strictEqual(limitStore.kfmOAuth.accountId, sessionA);
  assert.strictEqual(limitStore.kfmSignedOut, undefined);
  assert.ok(limitStore.kfmPendingSave);
  assert.strictEqual(limitStore.kfmPendingSave.accountId, sessionA);
  assert.strictEqual(limitStore.kfmPendingSave.autoSave, false);

  const hLimitReopen = createPopupDomHarness({
    isOnline: true,
    localStore: limitStore,
    tabs: [{ url: "https://example.com/other", title: "Other" }],
  });
  t.after(() => hLimitReopen.clearTimers());
  await hLimitReopen.ready();
  assert.strictEqual(hLimitReopen.el("url-input").value, "https://example.com/session-limit");
  assert.strictEqual(hLimitReopen.el("tags-input").value, "keep, draft");

  // 17c. Sidepanel batch save hitting network error after account switch to Bob drops remaining URLs instead of queueing for Bob
  let releaseSpFetch;
  const spStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "at-session-a",
      user: "",
      accountId: sessionA,
    },
  };
  const sp = await loadSidepanelHarness(t, {
    tag: "sp_batch_switch_race",
    isOnline: true,
    localStore: spStore,
    tabs: [{ url: "https://example.com/sp-race-tab", title: "SP Race", favIconUrl: "" }],
    fetchImpl: () =>
      new Promise((_resolve, reject) => {
        releaseSpFetch = () => reject(new TypeError("Failed to fetch"));
      }),
  });

  const spSavePromise = sp.el("tabs-save").click();
  await flushMicrotasks(5);
  assert.ok(releaseSpFetch);

  spStore.kfmOAuth = {
    server: "https://app.keepfor.me",
    accessToken: "at-bob",
    user: "bob@example.com",
    accountId: acctB,
  };
  releaseSpFetch();
  await spSavePromise;
  await flushMicrotasks(5);

  assert.strictEqual(spStore.kfmOfflineQueue, undefined);
  assert.strictEqual(spStore.kfmOAuth.accountId, acctB);
});
