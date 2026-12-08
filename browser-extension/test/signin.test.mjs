// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const backgroundMessageListeners = [];
let currentChrome = {
  runtime: {
    onInstalled: { addListener: () => {} },
    onStartup: { addListener: () => {} },
    onMessage: {
      addListener: (fn) => {
        backgroundMessageListeners.push(fn);
      },
    },
  },
  contextMenus: {
    create: () => {},
    onClicked: { addListener: () => {} },
  },
  storage: {
    local: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
    },
    sync: {
      get: async () => ({}),
      set: async () => {},
      remove: async () => {},
    },
  },
};
globalThis.chrome = new Proxy({}, {
  get(_target, prop) {
    return currentChrome ? currentChrome[prop] : undefined;
  },
});

const { migrateSyncToLocal } = await import("../background.js");

const popupCode = fs.readFileSync(new URL("../popup.js", import.meta.url), "utf8");

function createPopupHarness({ localStore = {}, syncStore = {}, fetchImpl, onSendMessage } = {}) {
  const elements = new Map();
  function makeEl(id) {
    if (elements.has(id)) return elements.get(id);
    const listeners = {};
    const classes = new Set();
    const el = {
      id,
      value: "",
      textContent: "",
      disabled: false,
      className: "",
      style: {},
      classList: {
        add: (...c) => c.forEach((x) => classes.add(x)),
        remove: (...c) => c.forEach((x) => classes.delete(x)),
        contains: (c) => classes.has(c),
      },
      addEventListener: (ev, fn) => {
        (listeners[ev] ||= []).push(fn);
      },
      click: async () => {
        for (const fn of listeners["click"] || []) {
          await fn({ preventDefault: () => {} });
        }
      },
      dispatch: async (ev) => {
        for (const fn of listeners[ev] || []) {
          await fn({ preventDefault: () => {} });
        }
      },
    };
    elements.set(id, el);
    return el;
  }

  const docListeners = {};
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    Date,
    Number,
    Map,
    setTimeout: (fn) => {
      if (typeof fn === "function") setTimeout(fn, 0);
      return 0;
    },
    clearTimeout: () => {},
    window: { close: () => {} },
    document: {
      getElementById: (id) => makeEl(id),
      addEventListener: (ev, fn) => {
        (docListeners[ev] ||= []).push(fn);
      },
    },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({}) })),
    chrome: {
      tabs: {
        query: (_q, cb) => cb([{ url: "https://example.com/current", title: "Current Page" }]),
        create: () => {},
      },
      storage: {
        local: {
          get: (keys, cb) => {
            const out = {};
            for (const k of keys) {
              if (k in localStore) out[k] = localStore[k];
            }
            cb ? cb(out) : Promise.resolve(out);
          },
          set: (obj, cb) => {
            Object.assign(localStore, obj);
            cb ? cb() : Promise.resolve();
          },
          remove: (keys, cb) => {
            for (const k of keys) delete localStore[k];
            cb ? cb() : Promise.resolve();
          },
        },
        sync: {
          get: (keys, cb) => {
            const out = {};
            for (const k of keys) {
              if (k in syncStore) out[k] = syncStore[k];
            }
            cb ? cb(out) : Promise.resolve(out);
          },
          set: (obj, cb) => {
            Object.assign(syncStore, obj);
            cb ? cb() : Promise.resolve();
          },
          remove: (keys, cb) => {
            for (const k of keys) delete syncStore[k];
            cb ? cb() : Promise.resolve();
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

  vm.runInNewContext(popupCode, sandbox);

  return {
    elements,
    sandbox,
    localStore,
    syncStore,
    ready: async () => {
      for (const fn of docListeners["DOMContentLoaded"] || []) {
        await fn();
      }
    },
  };
}

// We create a mock environment to test background.js message handling and storage behavior.
function createBackgroundContext(initialLocal = {}, initialSync = {}) {
  const localStore = { ...initialLocal };
  const syncStore = { ...initialSync };
  let webAuthFlowFn = async () => "https://ext-id.chromiumapp.org/?code=test-code&state=test-state";

  const chromeMock = {
    runtime: {
      onInstalled: { addListener: () => {} },
      onStartup: { addListener: () => {} },
      onMessage: {
        addListener: (fn) => backgroundMessageListeners.push(fn),
      },
    },
    contextMenus: {
      create: () => {},
      onClicked: { addListener: () => {} },
    },
    action: {
      setBadgeText: () => {},
      setBadgeBackgroundColor: () => {},
    },
    identity: {
      getRedirectURL: () => "https://ext-id.chromiumapp.org/",
      launchWebAuthFlow: (opts) => webAuthFlowFn(opts),
    },
    storage: {
      local: {
        get: async (keys) => {
          const res = {};
          for (const k of keys) {
            if (k in localStore) res[k] = localStore[k];
          }
          return res;
        },
        set: async (items) => {
          Object.assign(localStore, items);
        },
        remove: async (keys) => {
          for (const k of keys) delete localStore[k];
        },
      },
      sync: {
        get: async (keys) => {
          const res = {};
          for (const k of keys) {
            if (k in syncStore) res[k] = syncStore[k];
          }
          return res;
        },
        set: async (items) => {
          Object.assign(syncStore, items);
        },
        remove: async (keys) => {
          for (const k of keys) delete syncStore[k];
        },
      },
    },
  };

  currentChrome = chromeMock;

  return {
    chromeMock,
    localStore,
    syncStore,
    setWebAuthFlow: (fn) => { webAuthFlowFn = fn; },
    sendMessage: (msg) => new Promise((resolve) => {
      for (const fn of backgroundMessageListeners) {
        fn(msg, {}, (r) => { resolve(r); });
      }
    }),
  };
}

test("failed sign-in flow persists error and removes pending draft", async () => {
  const ctx = createBackgroundContext({
    kfmPendingSave: { url: "https://example.com/draft", autoSave: true, attemptId: "att_fail" },
  });

  const errMsg = "Cross-origin request blocked";
  ctx.setWebAuthFlow(async () => {
    throw new Error(errMsg);
  });

  const resp = await ctx.sendMessage({ type: "kfm-signin", attemptId: "att_fail" });

  assert.strictEqual(resp.ok, false);
  assert.strictEqual(resp.error, errMsg);
  assert.strictEqual(resp.attemptId, "att_fail");
  assert.strictEqual(ctx.localStore.kfmSignInResult.ok, false);
  assert.strictEqual(ctx.localStore.kfmSignInResult.error, errMsg);
  assert.strictEqual(ctx.localStore.kfmPendingSave, undefined);
});

test("cancelled sign-in flow persists error and removes pending draft", async () => {
  const ctx = createBackgroundContext({
    kfmPendingSave: { url: "https://example.com/draft2", autoSave: true, attemptId: "att_cancel" },
  });

  const errMsg = "Authorization was cancelled or failed";
  ctx.setWebAuthFlow(async () => {
    throw new Error(errMsg);
  });

  const resp = await ctx.sendMessage({ type: "kfm-signin", attemptId: "att_cancel" });

  assert.strictEqual(resp.ok, false);
  assert.strictEqual(resp.error, errMsg);
  assert.strictEqual(resp.attemptId, "att_cancel");
  assert.strictEqual(ctx.localStore.kfmSignInResult.ok, false);
  assert.strictEqual(ctx.localStore.kfmSignInResult.error, errMsg);
  assert.strictEqual(ctx.localStore.kfmPendingSave, undefined);
});

test("successful sign-in with fresh draft saves once", async () => {
  const originalFetch = globalThis.fetch;
  let saveCalls = 0;
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: "mock-access-token",
          refresh_token: "mock-refresh-token",
          expires_in: 3600,
          sub: "user@example.com",
        }),
      };
    }
    if (String(url).includes("/api/mcp") || String(url).includes("/api/save")) {
      saveCalls++;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: JSON.stringify({ is_new: true }) }],
          },
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  try {
    const ctx = createBackgroundContext({
      kfmPendingSave: {
        url: "https://example.com/fresh-save",
        attemptId: "att_succ",
        createdAt: Date.now(),
        autoSave: true,
      },
    });

    ctx.setWebAuthFlow(async ({ url }) => {
      const parsed = new URL(url);
      const state = parsed.searchParams.get("state");
      return `https://ext-id.chromiumapp.org/?code=mock-code&state=${state}`;
    });

    // Send signin through the background message handler
    const resp = await ctx.sendMessage({ type: "kfm-signin", attemptId: "att_succ" });
    assert.strictEqual(resp.ok, true);
    assert.strictEqual(resp.user, "user@example.com");

    // The draft in storage is fresh and ready for popup auto-save
    const popupHarness = createPopupHarness({
      localStore: ctx.localStore,
      fetchImpl: globalThis.fetch,
      onSendMessage: async (msg, cb) => {
        const r = await ctx.sendMessage(msg);
        cb(r);
      },
    });

    await popupHarness.ready();
    // Simulate clicking sign-in in popup with attemptId att_succ
    popupHarness.sandbox.activeAttemptId = "att_succ";
    await popupHarness.elements.get("signin-btn").click();
    await new Promise((r) => setTimeout(r, 40));

    assert.strictEqual(saveCalls, 1, "save should be invoked exactly once after signin");
    assert.strictEqual(ctx.localStore.kfmPendingSave, undefined, "pending save draft must be cleared");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("isDraftFresh treats missing or non-numeric createdAt as stale and recent as fresh", () => {
  const h = createPopupHarness();
  assert.strictEqual(h.sandbox.isDraftFresh(null), false);
  assert.strictEqual(h.sandbox.isDraftFresh({ url: "https://example.com" }), false);
  assert.strictEqual(h.sandbox.isDraftFresh({ url: "https://example.com", createdAt: "recent" }), false);
  assert.strictEqual(h.sandbox.isDraftFresh({ url: "https://example.com", createdAt: NaN }), false);
  assert.strictEqual(h.sandbox.isDraftFresh({ url: "https://example.com", createdAt: Date.now() - 400000 }), false);
  assert.strictEqual(h.sandbox.isDraftFresh({ url: "https://example.com", createdAt: Date.now() - 1000 }), true);
});

test("popup 401 save path writes createdAt and attemptId", async () => {
  const h = createPopupHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "expired-token",
      },
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => "Unauthorized",
    }),
  });
  await h.ready();
  h.elements.get("url-input").value = "https://example.com/saveme";
  await h.elements.get("save-btn").click();
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(h.localStore.kfmPendingSave, "kfmPendingSave should be written on 401");
  assert.strictEqual(typeof h.localStore.kfmPendingSave.createdAt, "number");
  assert.strictEqual(typeof h.localStore.kfmPendingSave.attemptId, "string");
  assert.match(h.localStore.kfmPendingSave.attemptId, /^att_/);
  assert.strictEqual(h.localStore.kfmPendingSave.autoSave, true);
});

test("popup restore drops expired draft and leaves storage clean", async () => {
  const h = createPopupHarness({
    localStore: {
      kfmPendingSave: {
        url: "https://example.com/expired-draft",
        title: "Expired Title",
        createdAt: Date.now() - 400000,
        autoSave: true,
      },
    },
  });
  await h.ready();
  assert.notStrictEqual(h.elements.get("url-input").value, "https://example.com/expired-draft");
  assert.strictEqual(h.localStore.kfmPendingSave, undefined);
});

test("popup sign-in success callback requires matching attemptId and ignores missing or foreign draft", async () => {
  // Case A: Missing or foreign attemptId does not auto-save and gets removed
  let saveCalled = false;
  const hMismatched = createPopupHarness({
    fetchImpl: async (url) => {
      if (String(url).includes("/api/mcp") || String(url).includes("/api/save")) {
        saveCalled = true;
      }
      return { ok: true, status: 200, json: async () => ({ is_new: true }) };
    },
    onSendMessage: (msg, cb) => {
      if (msg.type === "kfm-signin") {
        hMismatched.localStore.kfmPendingSave = {
          url: "https://example.com/foreign",
          attemptId: "att_other_mismatch",
          createdAt: Date.now(),
          autoSave: true,
        };
        cb({ ok: true, user: "testuser" });
      }
    },
  });
  await hMismatched.ready();
  await hMismatched.elements.get("signin-btn").click();
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(saveCalled, false, "save should not be called when draft attemptId is foreign");
  assert.strictEqual(hMismatched.localStore.kfmPendingSave, undefined, "foreign draft should be removed");

  // Case B: Matching attemptId with fresh draft auto-saves and removes pending draft
  let matchSaved = false;
  let sentAttemptId = null;
  const hMatched = createPopupHarness({
    fetchImpl: async (url) => {
      if (String(url).includes("/api/mcp") || String(url).includes("/api/save")) {
        matchSaved = true;
      }
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: JSON.stringify({ is_new: true }) }],
          },
        }),
      };
    },
    onSendMessage: (msg, cb) => {
      if (msg.type === "kfm-signin") {
        sentAttemptId = msg.attemptId;
        hMatched.localStore.kfmOAuth = {
          server: "https://app.keepfor.me",
          accessToken: "mock-token",
          user: "testuser",
        };
        hMatched.localStore.kfmPendingSave = {
          url: "https://example.com/matched",
          attemptId: msg.attemptId,
          createdAt: Date.now(),
          autoSave: true,
        };
        hMatched.elements.get("url-input").value = "https://example.com/matched";
        cb({ ok: true, user: "testuser" });
      }
    },
  });
  await hMatched.ready();
  await hMatched.elements.get("signin-btn").click();
  await new Promise((r) => setTimeout(r, 20));

  assert.ok(sentAttemptId, "attemptId should be generated and sent");
  assert.strictEqual(matchSaved, true, "save should be called when attemptId matches and draft is fresh");
  assert.strictEqual(hMatched.localStore.kfmPendingSave, undefined, "fresh matching draft should be cleared after save");
});

test("failed sign-in result is visible in PAT view with retry button and cleared after showing once", async () => {
  let signinTriggered = false;
  const h = createPopupHarness({
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_testpat123",
      kfmSignInResult: {
        ok: false,
        error: "OAuth authorization cancelled by user",
        at: Date.now() - 2000,
      },
    },
    onSendMessage: (msg) => {
      if (msg.type === "kfm-signin") {
        signinTriggered = true;
      }
    },
  });

  await h.ready();

  // 1. In PAT view: main view is visible (not hidden)
  assert.strictEqual(h.elements.get("main-view").classList.contains("hidden"), false);

  // 2. Auth error banner is visible in the active PAT view with the error text
  const banner = h.elements.get("auth-error-banner");
  const msg = h.elements.get("auth-error-msg");
  assert.strictEqual(banner.style.display, "block");
  assert.strictEqual(msg.textContent, "OAuth authorization cancelled by user");

  // 3. kfmSignInResult is removed from storage (shown once)
  assert.strictEqual(h.localStore.kfmSignInResult, undefined);

  // 4. Retry button works from the PAT view
  const retryBtn = h.elements.get("auth-error-retry");
  await retryBtn.click();
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(banner.style.display, "none");
  assert.strictEqual(signinTriggered, true);
});

test("migrateSyncToLocal: sync has token and local has token: sync emptied, local unchanged", async () => {
  const ctx = createBackgroundContext(
    { workerUrl: "https://local.example.com", patToken: "local_pat_token" },
    { workerUrl: "https://sync.example.com", patToken: "sync_pat_token" }
  );

  await migrateSyncToLocal();

  assert.strictEqual(ctx.syncStore.workerUrl, undefined);
  assert.strictEqual(ctx.syncStore.patToken, undefined);
  assert.strictEqual(ctx.localStore.workerUrl, "https://local.example.com");
  assert.strictEqual(ctx.localStore.patToken, "local_pat_token");
});

test("migrateSyncToLocal: sync has token and local empty: copied then emptied", async () => {
  const ctx = createBackgroundContext(
    {},
    { workerUrl: "https://sync.example.com", patToken: "sync_pat_token" }
  );

  await migrateSyncToLocal();

  assert.strictEqual(ctx.syncStore.workerUrl, undefined);
  assert.strictEqual(ctx.syncStore.patToken, undefined);
  assert.strictEqual(ctx.localStore.workerUrl, "https://sync.example.com");
  assert.strictEqual(ctx.localStore.patToken, "sync_pat_token");
});

test("static check: no sync reads in popup or sidepanel and sync is only referenced for remove", () => {
  const popupSrc = fs.readFileSync(new URL("../popup.js", import.meta.url), "utf8");
  const sidepanelSrc = fs.readFileSync(new URL("../sidepanel.js", import.meta.url), "utf8");

  // Popup must never read from storage.sync
  assert.strictEqual(/storage\??\.sync\??\.get/.test(popupSrc), false, "popup.js must not call sync.get");

  // Sidepanel must never reference storage.sync or "sync" area
  assert.strictEqual(/storage\??\.sync/.test(sidepanelSrc), false, "sidepanel.js must not reference storage.sync");
  assert.strictEqual(/(["'`])sync\1/.test(sidepanelSrc), false, "sidepanel.js must not use sync storage area");

  // Popup only references sync for remove
  const syncMatches = [...popupSrc.matchAll(/storage\??\.sync\??\.([a-zA-Z]+)/g)];
  for (const match of syncMatches) {
    assert.strictEqual(match[1], "remove", `popup.js must only use sync.remove, found sync.${match[1]}`);
  }
});
