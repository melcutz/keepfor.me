// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { createPopupDomHarness, flushMicrotasks } from "./fake-dom.mjs";

test("401 on OAuth save without refreshToken flips header to signed out, keeps kfmPendingSave, and resets auth mode", async (t) => {
  let fetchCalls = 0;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "expired-token",
        user: "tester",
      },
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      return { ok: false, status: 401, text: async () => "Unauthorized" };
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  assert.strictEqual(h.el("user-display").textContent, "Signed in as tester");
  assert.strictEqual(h.el("user-display").style.display, "block");
  assert.strictEqual(h.el("signout-btn").style.display, "inline-flex");

  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(h.el("user-display").style.display, "none");
  assert.strictEqual(h.el("user-display").textContent.includes("Signed in"), false);
  assert.strictEqual(h.el("signout-btn").style.display, "none");
  assert.strictEqual(h.el("status-text").textContent, "Signed out, sign in again");
  assert.strictEqual(h.el("reauth-btn").style.display, "inline-flex");
  assert.strictEqual(h.el("retry-actions").classList.contains("active"), true);
  assert.strictEqual(h.localStore.kfmOAuth, undefined);
  assert.ok(h.localStore.kfmPendingSave, "kfmPendingSave must be preserved");
  assert.strictEqual(h.localStore.kfmPendingSave.autoSave, true);

  // Subsequent save click must not fire an authenticated API call while signed out
  const callsAfter401 = fetchCalls;
  await h.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(fetchCalls, callsAfter401);
});

test("401 after failed token refresh flips header to signed out and preserves kfmPendingSave", async (t) => {
  let mcpAttempts = 0;
  let refreshAttempts = 0;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        clientId: "cid-1",
        accessToken: "expired-at",
        refreshToken: "revoked-rt",
        expiresAt: Date.now() + 3600000,
        user: "tester",
      },
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/mcp")) {
        mcpAttempts += 1;
        return { ok: false, status: 401, text: async () => "Unauthorized" };
      }
      if (String(url).endsWith("/oauth/token")) {
        refreshAttempts += 1;
        return { ok: false, status: 401, text: async () => "invalid_grant" };
      }
      throw new Error("Unexpected URL: " + url);
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  assert.strictEqual(h.el("user-display").textContent, "Signed in as tester");

  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(mcpAttempts, 1);
  assert.strictEqual(refreshAttempts, 1);
  assert.strictEqual(h.el("user-display").style.display, "none");
  assert.strictEqual(h.el("user-display").textContent.includes("Signed in"), false);
  assert.strictEqual(h.el("signout-btn").style.display, "none");
  assert.strictEqual(h.el("status-text").textContent, "Signed out, sign in again");
  assert.strictEqual(h.el("reauth-btn").style.display, "inline-flex");
  assert.strictEqual(h.localStore.kfmOAuth, undefined);
  assert.ok(h.localStore.kfmPendingSave);
  assert.strictEqual(h.localStore.kfmPendingSave.autoSave, true);
});

test("401 on PAT save clears patToken in local and sync, keeps workerUrl/draft/queue, and reopen shows config view", async (t) => {
  let fetchCalls = 0;
  const localStore = {
    workerUrl: "https://app.keepfor.me",
    patToken: "kfm_live_revoked",
    kfmOfflineQueue: [
      { id: "q_pat", url: "https://example.com/queued", tags: ["t"], queuedAt: 1000, attempts: 0 },
    ],
  };
  const syncStore = {
    workerUrl: "https://app.keepfor.me",
    patToken: "kfm_live_revoked_sync",
  };
  const h = createPopupDomHarness({
    isOnline: false,
    localStore,
    syncStore,
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        ok: false,
        status: 401,
        text: async () => JSON.stringify({ detail: "Invalid token" }),
      };
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks();
  h.setOnline(true);
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(fetchCalls, 1);
  assert.strictEqual(h.el("user-display").style.display, "none");
  assert.strictEqual(h.el("signout-btn").style.display, "none");
  assert.strictEqual(h.el("status-text").textContent, "Signed out, sign in again");
  assert.strictEqual(h.el("reauth-btn").style.display, "inline-flex");
  assert.strictEqual(localStore.patToken, undefined);
  assert.strictEqual(syncStore.patToken, undefined);
  assert.strictEqual(localStore.workerUrl, "https://app.keepfor.me");
  assert.ok(localStore.kfmPendingSave);
  assert.strictEqual(localStore.kfmPendingSave.autoSave, true);
  assert.strictEqual(localStore.kfmOfflineQueue.length, 1);

  // Subsequent save click while signed out must not reuse dead PAT
  await h.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(fetchCalls, 1);

  // Reopen popup (run DOMContentLoaded again and also fresh popup instance with same storage)
  await h.ready();
  await flushMicrotasks();
  assert.strictEqual(h.el("main-view").classList.contains("hidden"), true);
  assert.strictEqual(h.el("config-view").classList.contains("active"), true);
  assert.strictEqual(h.el("signin-view").classList.contains("active"), false);
  assert.strictEqual(h.el("worker-url").value, "https://app.keepfor.me");
  assert.strictEqual(h.el("pat-token").value, "");

  const h2 = createPopupDomHarness({
    localStore,
    syncStore,
    fetchImpl: async () => {
      throw new Error("should not fetch while signed out");
    },
  });
  t.after(() => h2.clearTimers());
  await h2.ready();
  await flushMicrotasks();

  assert.strictEqual(h2.el("main-view").classList.contains("hidden"), true);
  assert.strictEqual(h2.el("config-view").classList.contains("active"), true);
  assert.strictEqual(h2.el("signin-view").classList.contains("active"), false);
  assert.strictEqual(h2.el("worker-url").value, "https://app.keepfor.me");
  assert.strictEqual(h2.el("pat-token").value, "");
  assert.strictEqual(localStore.kfmOfflineQueue.length, 1);
  assert.ok(localStore.kfmPendingSave);
});

test("401 on OAuth save clears kfmOAuth and patToken, keeps workerUrl/draft/queue, and reopen shows signin view", async (t) => {
  const localStore = {
    workerUrl: "https://app.keepfor.me",
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "expired-token",
      user: "tester",
    },
    kfmOfflineQueue: [
      { id: "q_oa", url: "https://example.com/queued-oa", tags: [], queuedAt: 1000, attempts: 0 },
    ],
  };
  const syncStore = { patToken: "stale-sync-pat" };
  const h = createPopupDomHarness({
    isOnline: false,
    localStore,
    syncStore,
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => "Unauthorized" }),
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks();
  h.setOnline(true);
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(localStore.kfmOAuth, undefined);
  assert.strictEqual(localStore.patToken, undefined);
  assert.strictEqual(syncStore.patToken, undefined);
  assert.strictEqual(localStore.workerUrl, "https://app.keepfor.me");
  assert.ok(localStore.kfmPendingSave);
  assert.strictEqual(localStore.kfmOfflineQueue.length, 1);

  await h.ready();
  await flushMicrotasks();
  assert.strictEqual(h.el("main-view").classList.contains("hidden"), true);
  assert.strictEqual(h.el("signin-view").classList.contains("active"), true);
  assert.strictEqual(h.el("config-view").classList.contains("active"), false);

  const h2 = createPopupDomHarness({ localStore, syncStore });
  t.after(() => h2.clearTimers());
  await h2.ready();
  await flushMicrotasks();

  assert.strictEqual(h2.el("main-view").classList.contains("hidden"), true);
  assert.strictEqual(h2.el("signin-view").classList.contains("active"), true);
  assert.strictEqual(h2.el("config-view").classList.contains("active"), false);
  assert.strictEqual(localStore.kfmOfflineQueue.length, 1);
  assert.ok(localStore.kfmPendingSave);
});

test("401 on config probe clears patToken in local and sync while keeping workerUrl", async (t) => {
  const localStore = {
    workerUrl: "https://app.keepfor.me",
    patToken: "kfm_live_old",
  };
  const syncStore = { patToken: "kfm_live_old_sync" };
  const h = createPopupDomHarness({
    localStore,
    syncStore,
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ detail: "Invalid token" }),
    }),
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("toggle-config").click();
  h.el("worker-url").value = "https://app.keepfor.me";
  h.el("pat-token").value = "kfm_live_bad";
  await h.el("save-config-btn").click();
  await flushMicrotasks();

  assert.strictEqual(localStore.patToken, undefined);
  assert.strictEqual(syncStore.patToken, undefined);
  assert.strictEqual(localStore.workerUrl, "https://app.keepfor.me");
});

test("re-signing in after 401 recovers header and auto-saves preserved kfmPendingSave", async (t) => {
  let saveCalls = 0;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "expired-token",
        user: "tester",
      },
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/mcp")) {
        saveCalls += 1;
        if (saveCalls === 1) {
          return { ok: false, status: 401, text: async () => "Unauthorized" };
        }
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
      }
      throw new Error("Unexpected URL: " + url);
    },
    onSendMessage: (msg, cb) => {
      if (msg.type === "kfm-signin") {
        h.localStore.kfmOAuth = {
          server: "https://app.keepfor.me",
          accessToken: "fresh-token",
          user: "tester",
        };
        cb({ ok: true, user: "tester" });
      }
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(h.el("status-text").textContent, "Signed out, sign in again");
  assert.strictEqual(h.el("user-display").style.display, "none");

  // Click Sign in (reauth-btn)
  await h.el("reauth-btn").click();
  await flushMicrotasks();

  assert.strictEqual(saveCalls, 2);
  assert.strictEqual(h.el("user-display").textContent, "Signed in as tester");
  assert.strictEqual(h.el("user-display").style.display, "block");
  assert.strictEqual(h.el("signout-btn").style.display, "inline-flex");
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(h.el("reauth-btn").style.display, "none");
  assert.strictEqual(h.localStore.kfmPendingSave, undefined);
});

test("dismissing status after 401 clears message text but keeps Sign in button visible and clickable", async (t) => {
  let signinTriggered = 0;
  let saveCalls = 0;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "expired-token",
        user: "tester",
      },
    },
    fetchImpl: async (url) => {
      if (String(url).endsWith("/api/mcp")) {
        saveCalls += 1;
        if (saveCalls === 1) {
          return { ok: false, status: 401, text: async () => "Unauthorized" };
        }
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
      }
      throw new Error("Unexpected URL: " + url);
    },
    onSendMessage: (msg, cb) => {
      if (msg.type === "kfm-signin") {
        signinTriggered += 1;
        h.localStore.kfmOAuth = {
          server: "https://app.keepfor.me",
          accessToken: "fresh-token",
          user: "tester",
        };
        cb({ ok: true, user: "tester" });
      }
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(h.el("retry-actions").classList.contains("active"), true);
  assert.strictEqual(h.el("reauth-btn").style.display, "inline-flex");

  const dismissBtn = h.el("status").querySelector('button[aria-label="Dismiss"]');
  assert.ok(dismissBtn);
  await dismissBtn.click();

  assert.strictEqual(h.el("status").style.display, "none");
  assert.strictEqual(h.el("status-text").textContent, "");
  assert.strictEqual(h.el("retry-actions").classList.contains("active"), true);
  assert.strictEqual(h.el("reauth-btn").style.display, "inline-flex");

  // Sign in button remains clickable and completes sign-in
  await h.el("reauth-btn").click();
  await flushMicrotasks();
  assert.strictEqual(signinTriggered, 1);
  assert.strictEqual(saveCalls, 2);
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(h.el("reauth-btn").style.display, "none");
});
