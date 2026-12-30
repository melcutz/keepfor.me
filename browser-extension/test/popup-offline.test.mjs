// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { createPopupDomHarness, flushMicrotasks } from "./fake-dom.mjs";

function mcpSaveResponse(isNew = true) {
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: JSON.stringify({ is_new: isNew }) }],
        },
      }),
  };
}

test("popup offline save queues item, shows exactly one friendly message with x, never Failed to fetch, and hides duplicate waiting line", async (t) => {
  const h = createPopupDomHarness({
    isOnline: false,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-token",
        user: "tester",
      },
    },
    tabs: [{ url: "https://example.com/offline-article", title: "Offline Article" }],
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  h.el("tags-input").value = "tech, reading";
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(h.el("status").style.display, "block");
  assert.strictEqual(
    h.el("status-text").textContent,
    "You're offline. Keepfor will save this when you're back online."
  );
  assert.ok(h.el("status").querySelector('button[aria-label="Dismiss"]'));
  assert.strictEqual(h.el("retry-actions").classList.contains("active"), false);
  assert.strictEqual(h.doc.body.textContent.includes("Failed to fetch"), false);

  const queue = h.localStore.kfmOfflineQueue;
  assert.ok(Array.isArray(queue) && queue.length === 1);
  assert.strictEqual(queue[0].url, "https://example.com/offline-article");
  assert.deepStrictEqual(queue[0].tags, ["tech", "reading"]);

  const queueStatus = h.el("queue-status");
  assert.strictEqual(queueStatus.style.display, "none");
  assert.strictEqual(queueStatus.querySelector(".msg-text")?.textContent || "", "");
  assert.strictEqual(
    h.doc.body.textContent.includes("waiting for connection"),
    false,
    "exactly one offline message should be shown"
  );
});

test("popup shows waiting-count line on later open and when count exceeds the just-saved item", async (t) => {
  const sharedStore = {
    kfmOAuth: {
      server: "https://app.keepfor.me",
      accessToken: "valid-token",
      user: "tester",
    },
  };
  const h1 = createPopupDomHarness({
    isOnline: false,
    localStore: sharedStore,
    tabs: [{ url: "https://example.com/first-offline", title: "First Offline" }],
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  t.after(() => h1.clearTimers());

  await h1.ready();
  await h1.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(h1.el("queue-status").style.display, "none");

  // Reopen later with 1 queued item and no offline status message: waiting line appears with x
  const h2 = createPopupDomHarness({
    isOnline: false,
    localStore: sharedStore,
    tabs: [{ url: "https://example.com/second-offline", title: "Second Offline" }],
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  t.after(() => h2.clearTimers());

  await h2.ready();
  await flushMicrotasks();
  const queueStatus = h2.el("queue-status");
  assert.strictEqual(queueStatus.style.display, "block");
  assert.strictEqual(
    queueStatus.querySelector(".msg-text").textContent,
    "1 save waiting for connection"
  );
  const qDismiss = queueStatus.querySelector('button[aria-label="Dismiss"]');
  assert.ok(qDismiss);
  await qDismiss.click();
  assert.strictEqual(queueStatus.style.display, "none");
  assert.strictEqual(sharedStore.kfmOfflineQueue.length, 1);

  // Saving a second distinct URL while offline updates queue count > 1 and shows waiting line
  await h2.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(sharedStore.kfmOfflineQueue.length, 2);
  assert.strictEqual(h2.el("status").style.display, "block");
  assert.strictEqual(queueStatus.style.display, "block");
  assert.strictEqual(
    queueStatus.querySelector(".msg-text").textContent,
    "2 saves waiting for connection"
  );
});

test("popup online-but-unreachable save queues item and shows automatic retry message", async (t) => {
  const h = createPopupDomHarness({
    isOnline: true,
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_test",
    },
    tabs: [{ url: "https://example.com/unreachable", title: "Unreachable" }],
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  h.el("tags-input").value = "net";
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(
    h.el("status-text").textContent,
    "Can't reach Keepfor right now. It will retry saving this automatically."
  );
  assert.strictEqual(h.el("queue-status").style.display, "none");
  assert.strictEqual(h.doc.body.textContent.includes("Failed to fetch"), false);
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(h.localStore.kfmOfflineQueue[0].url, "https://example.com/unreachable");
  assert.deepStrictEqual(h.localStore.kfmOfflineQueue[0].tags, ["net"]);
});

test("popup drains queued item on online event, double trigger makes only one save request, and shows Saved", async (t) => {
  const saveRequests = [];
  const h = createPopupDomHarness({
    isOnline: false,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-token",
        user: "tester",
      },
      kfmOfflineQueue: [
        {
          id: "q_1",
          url: "https://example.com/queued-1",
          title: "Queued One",
          tags: ["ai", "reading"],
          queuedAt: 1000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:tester",
        },
      ],
    },
    fetchImpl: async (url, init) => {
      saveRequests.push({ url, body: JSON.parse(init.body) });
      return mcpSaveResponse(true);
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks();
  assert.strictEqual(saveRequests.length, 0);
  assert.strictEqual(
    h.el("queue-status").querySelector(".msg-text").textContent,
    "1 save waiting for connection"
  );

  h.setOnline(true);
  await Promise.all([
    h.dispatchWindowEvent("online"),
    h.dispatchWindowEvent("online"),
  ]);
  await flushMicrotasks();

  assert.strictEqual(saveRequests.length, 1);
  assert.strictEqual(
    saveRequests[0].body.params.arguments.url,
    "https://example.com/queued-1"
  );
  assert.deepStrictEqual(saveRequests[0].body.params.arguments.tags, [
    "ai",
    "reading",
  ]);
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 0);
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.notStrictEqual(h.el("status-open-library").style.display, "none");
  assert.strictEqual(h.el("queue-status").style.display, "none");
  assert.strictEqual(h.localStore.kfmLast.ok, true);
});

test("popup drain stops on 401, keeps queued item, and flips header signed out", async (t) => {
  const h = createPopupDomHarness({
    isOnline: false,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "expired-token",
        user: "tester",
      },
      kfmOfflineQueue: [
        {
          id: "q_401",
          url: "https://example.com/protected",
          title: "Protected",
          tags: ["auth"],
          queuedAt: 1000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:tester",
        },
      ],
    },
    fetchImpl: async () => ({
      ok: false,
      status: 401,
      text: async () => "Unauthorized",
    }),
  });
  t.after(() => h.clearTimers());

  await h.ready();
  assert.strictEqual(h.el("user-display").textContent, "Signed in as tester");

  h.setOnline(true);
  await h.dispatchWindowEvent("online");
  await flushMicrotasks();

  assert.strictEqual(h.el("user-display").style.display, "none");
  assert.strictEqual(h.el("signout-btn").style.display, "none");
  assert.strictEqual(h.el("status-text").textContent, "Signed out, sign in again");
  assert.strictEqual(h.el("reauth-btn").style.display, "inline-flex");
  assert.strictEqual(h.localStore.kfmOAuth, undefined);
  assert.strictEqual(h.localStore.kfmOfflineQueue.length, 1);
  assert.strictEqual(h.localStore.kfmOfflineQueue[0].url, "https://example.com/protected");
});

test("popup pluralizes multiple queued saves and sanitizes offline config test errors", async (t) => {
  const h = createPopupDomHarness({
    isOnline: false,
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-token",
        user: "tester",
      },
      kfmOfflineQueue: [
        { id: "q1", url: "https://example.com/1", tags: [], queuedAt: 1, attempts: 0, accountId: "oauth:https://app.keepfor.me:tester" },
        { id: "q2", url: "https://example.com/2", tags: [], queuedAt: 2, attempts: 0, accountId: "oauth:https://app.keepfor.me:tester" },
      ],
    },
    fetchImpl: async () => {
      throw new TypeError("Failed to fetch");
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await flushMicrotasks();
  assert.strictEqual(
    h.el("queue-status").querySelector(".msg-text").textContent,
    "2 saves waiting for connection"
  );

  await h.el("toggle-config").click();
  h.el("worker-url").value = "https://app.keepfor.me";
  h.el("pat-token").value = "kfm_live_abc";
  await h.el("save-config-btn").click();
  await flushMicrotasks();

  assert.strictEqual(
    h.el("config-status").querySelector(".msg-text").textContent.includes("Failed to fetch"),
    false
  );
  assert.strictEqual(
    h.el("config-status").querySelector(".msg-text").textContent,
    "You're offline. Keepfor will save this when you're back online."
  );
});
