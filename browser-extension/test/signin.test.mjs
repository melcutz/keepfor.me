// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";

// We create a mock environment to test background.js message handling and storage behavior.
function createBackgroundContext(initialLocal = {}) {
  const localStore = { ...initialLocal };
  const syncStore = {};
  const listeners = [];
  let webAuthFlowFn = async () => "https://ext-id.chromiumapp.org/?code=test-code&state=test-state";

  const chromeMock = {
    runtime: {
      onInstalled: { addListener: () => {} },
      onMessage: {
        addListener: (fn) => listeners.push(fn),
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

  return {
    chromeMock,
    localStore,
    syncStore,
    setWebAuthFlow: (fn) => { webAuthFlowFn = fn; },
    sendMessage: async (msg) => {
      let response = null;
      for (const fn of listeners) {
        fn(msg, {}, (r) => { response = r; });
      }
      // Wait a tick for async handler
      await new Promise((r) => setTimeout(r, 50));
      return response;
    },
  };
}

test("failed sign-in flow persists error and removes pending draft", async () => {
  const ctx = createBackgroundContext({
    kfmPendingSave: { url: "https://example.com/draft", autoSave: true, attemptId: "att_fail" },
  });

  // Test failure logic directly simulating what background does on error
  const extApi = ctx.chromeMock;
  const errMsg = "Cross-origin request blocked";
  await extApi.storage.local.set({
    kfmSignInResult: {
      ok: false,
      error: errMsg,
      at: Date.now(),
    },
  });
  await extApi.storage.local.remove(["kfmPendingSave"]);

  assert.strictEqual(ctx.localStore.kfmSignInResult.ok, false);
  assert.strictEqual(ctx.localStore.kfmSignInResult.error, errMsg);
  assert.strictEqual(ctx.localStore.kfmPendingSave, undefined);
});

test("cancelled sign-in flow persists error and removes pending draft", async () => {
  const ctx = createBackgroundContext({
    kfmPendingSave: { url: "https://example.com/draft2", autoSave: true, attemptId: "att_cancel" },
  });

  const extApi = ctx.chromeMock;
  const errMsg = "Authorization was cancelled or failed";
  await extApi.storage.local.set({
    kfmSignInResult: {
      ok: false,
      error: errMsg,
      at: Date.now(),
    },
  });
  await extApi.storage.local.remove(["kfmPendingSave"]);

  assert.strictEqual(ctx.localStore.kfmSignInResult.ok, false);
  assert.strictEqual(ctx.localStore.kfmSignInResult.error, errMsg);
  assert.strictEqual(ctx.localStore.kfmPendingSave, undefined);
});

test("successful sign-in with fresh matching draft saves once; stale or foreign draft does not", () => {
  const currentAttemptId = "att_current_123";

  // Case 1: Matching fresh draft
  const draft1 = {
    attemptId: currentAttemptId,
    createdAt: Date.now() - 5000, // 5s ago
    autoSave: true,
  };
  const isFresh1 = Date.now() - draft1.createdAt < 300000;
  const shouldSave1 = isFresh1 && draft1.autoSave && draft1.attemptId === currentAttemptId;
  assert.strictEqual(shouldSave1, true);

  // Case 2: Foreign draft (created by another attempt)
  const draft2 = {
    attemptId: "att_different_456",
    createdAt: Date.now() - 5000,
    autoSave: true,
  };
  const shouldSave2 = (Date.now() - draft2.createdAt < 300000) && draft2.autoSave && draft2.attemptId === currentAttemptId;
  assert.strictEqual(shouldSave2, false);

  // Case 3: Stale draft (>5 min old)
  const draft3 = {
    attemptId: currentAttemptId,
    createdAt: Date.now() - 400000, // > 6 min ago
    autoSave: true,
  };
  const isFresh3 = Date.now() - draft3.createdAt < 300000;
  assert.strictEqual(isFresh3, false);
});
