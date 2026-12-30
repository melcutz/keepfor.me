// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { createFakeClock, flushMicrotasks } from "./fake-dom.mjs";
import {
  MAX_ATTEMPTS,
  MAX_QUEUE_SIZE,
  MSG_OFFLINE_BATCH,
  MSG_OFFLINE_SINGLE,
  MSG_UNREACHABLE_SINGLE,
  QUEUE_STORAGE_KEY,
  createOfflineQueue,
  formatQueueWaitingText,
  getFriendlyErrorMessage,
  isNetworkError,
  mergeTags,
  normalizeQueueUrl,
} from "../lib/offline-queue.js";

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

test("isNetworkError classifies fetch/abort/offline errors and excludes HTTP errors", () => {
  assert.strictEqual(isNetworkError(new TypeError("Failed to fetch")), true);
  assert.strictEqual(
    isNetworkError(new TypeError("NetworkError when attempting to fetch resource.")),
    true
  );
  assert.strictEqual(isNetworkError(new TypeError("Load failed")), true);
  assert.strictEqual(isNetworkError(new TypeError("fetch failed")), true);

  const abortErr = new Error("The operation was aborted");
  abortErr.name = "AbortError";
  assert.strictEqual(isNetworkError(abortErr), true);

  const timeoutErr = new Error("Request timed out");
  timeoutErr.name = "TimeoutError";
  assert.strictEqual(isNetworkError(timeoutErr), true);

  assert.strictEqual(isNetworkError(new Error("anything"), { isOnline: false }), true);
  assert.strictEqual(isNetworkError(null, { isOnline: false }), true);

  const http500 = new Error("Error 500: Load failed");
  http500.status = 500;
  assert.strictEqual(isNetworkError(http500), false);
  assert.strictEqual(isNetworkError(http500, { isOnline: false }), false);

  const http401 = new Error("Signed out, sign in again");
  http401.status = 401;
  assert.strictEqual(isNetworkError(http401), false);

  assert.strictEqual(isNetworkError(new TypeError("Cannot read properties of undefined")), false);
});

test("getFriendlyErrorMessage returns expected messages for offline, unreachable, and HTTP errors", () => {
  const netErr = new TypeError("Failed to fetch");
  assert.strictEqual(
    getFriendlyErrorMessage(netErr, { isOnline: false }),
    MSG_OFFLINE_SINGLE
  );
  assert.strictEqual(
    getFriendlyErrorMessage(netErr, { isOnline: true }),
    MSG_UNREACHABLE_SINGLE
  );
  assert.strictEqual(
    getFriendlyErrorMessage(netErr, { isOnline: false, batch: true }),
    MSG_OFFLINE_BATCH
  );

  const httpErr = new Error("Error 500: Internal error");
  httpErr.status = 500;
  assert.strictEqual(
    getFriendlyErrorMessage(httpErr, { isOnline: true }),
    "Error 500: Internal error"
  );
});

test("formatQueueWaitingText pluralizes correctly", () => {
  assert.strictEqual(formatQueueWaitingText(0), "");
  assert.strictEqual(formatQueueWaitingText(1), "1 save waiting for connection");
  assert.strictEqual(formatQueueWaitingText(2), "2 saves waiting for connection");
  assert.strictEqual(formatQueueWaitingText(12), "12 saves waiting for connection");
});

test("URL dedupe merges tags and queue is capped at 50 entries", async (t) => {
  const clock = createFakeClock(10000);
  t.after(() => clock.clearAll());

  const storage = makeFakeStorage();
  const q = createOfflineQueue({
    storage,
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => false,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });

  assert.strictEqual(normalizeQueueUrl("https://Example.COM/post/"), "https://example.com/post");
  assert.deepStrictEqual(mergeTags(["a", "b"], "b, c,  "), ["a", "b", "c"]);

  await q.enqueue({ url: "https://Example.com/one/", title: "One", tags: ["tag1"] });
  await q.enqueue({ url: "https://example.com/one", title: "", tags: ["tag2", "tag1"] });

  let items = await q.list();
  assert.strictEqual(items.length, 1);
  assert.deepStrictEqual(items[0].tags, ["tag1", "tag2"]);
  assert.strictEqual(items[0].title, "One");

  for (let i = 0; i < 60; i++) {
    clock.advanceBy(1);
    await q.enqueue({ url: `https://example.com/item-${i}`, tags: [`t${i}`] });
  }

  items = await q.list();
  assert.strictEqual(items.length, MAX_QUEUE_SIZE);
  assert.strictEqual(items[0].url, "https://example.com/item-10");
  assert.strictEqual(items[MAX_QUEUE_SIZE - 1].url, "https://example.com/item-59");
});

test("second helper instance sees persisted queue items", async (t) => {
  const clock = createFakeClock(50000);
  t.after(() => clock.clearAll());

  const backing = {};
  const q1 = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => false,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
  });

  await q1.enqueue({
    url: "https://example.com/persisted",
    title: "Persisted",
    tags: ["offline", "read"],
  });

  const q2 = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => true,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: async () => ({ id: "item-persisted", is_new: true }),
  });

  const listed = await q2.list();
  assert.strictEqual(listed.length, 1);
  assert.strictEqual(listed[0].url, "https://example.com/persisted");
  assert.deepStrictEqual(listed[0].tags, ["offline", "read"]);

  const res = await q2.drain();
  assert.strictEqual(res.saved, 1);
  assert.strictEqual((await q2.list()).length, 0);
  assert.strictEqual(backing.kfmLast.ok, true);
  assert.strictEqual(backing.kfmLast.id, "item-persisted");
  assert.strictEqual(backing.kfmLast.is_new, true);
});

test("concurrent drain calls share single in-flight lock and only save once", async (t) => {
  const clock = createFakeClock(1000);
  t.after(() => clock.clearAll());

  const backing = {};
  let saveCalls = 0;
  let releaseSave;
  const q = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => true,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: async () => {
      saveCalls += 1;
      await new Promise((resolve) => {
        releaseSave = resolve;
      });
      return { is_new: true };
    },
  });

  await q.enqueue({ url: "https://example.com/lock-test", tags: ["k1"] }, { schedule: false });

  const p1 = q.drain();
  const p2 = q.drain();
  await flushMicrotasks();
  assert.strictEqual(saveCalls, 1);

  releaseSave();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.strictEqual(r1.saved, 1);
  assert.strictEqual(r2.saved, 1);
  assert.strictEqual(saveCalls, 1);
  assert.strictEqual((await q.list()).length, 0);
});

test("backoff schedules growing delays and caps at 5 attempts with no runaway timers", async (t) => {
  const clock = createFakeClock(1000);
  t.after(() => clock.clearAll());

  const backing = {};
  const scheduledDelays = [];
  let online = true;
  let attemptsObserved = 0;

  const q = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => online,
    now: () => clock.now(),
    setTimeoutFn: (fn, ms) => {
      scheduledDelays.push(ms);
      return clock.setTimeout(fn, ms);
    },
    clearTimeoutFn: clock.clearTimeout,
    backoffMs: [5000, 15000, 60000, 300000],
    minDelayMs: 5000,
    maxPassesPerWake: 5,
    save: async () => {
      attemptsObserved += 1;
      throw new TypeError("Failed to fetch");
    },
  });

  await q.enqueue({ url: "https://example.com/backoff", tags: [] }, { schedule: false });

  // Attempt 1 via drain -> schedules 5000ms
  await q.drain();
  assert.strictEqual(attemptsObserved, 1);
  assert.strictEqual(scheduledDelays.at(-1), 5000);

  // Tick 5000ms -> Attempt 2 -> schedules 15000ms
  await clock.tick(5000);
  await flushMicrotasks();
  assert.strictEqual(attemptsObserved, 2);
  assert.strictEqual(scheduledDelays.at(-1), 15000);

  // Tick 15000ms -> Attempt 3 -> schedules 60000ms
  await clock.tick(15000);
  await flushMicrotasks();
  assert.strictEqual(attemptsObserved, 3);
  assert.strictEqual(scheduledDelays.at(-1), 60000);

  // Tick 60000ms -> Attempt 4 -> schedules 300000ms
  await clock.tick(60000);
  await flushMicrotasks();
  assert.strictEqual(attemptsObserved, 4);
  assert.strictEqual(scheduledDelays.at(-1), 300000);

  // Tick 300000ms -> Attempt 5 (MAX_ATTEMPTS) -> item dropped, no timer re-armed
  await clock.tick(300000);
  await flushMicrotasks();
  assert.strictEqual(attemptsObserved, MAX_ATTEMPTS);
  assert.strictEqual((await q.list()).length, 0);
  assert.strictEqual(q.hasActiveTimer(), false);
  assert.strictEqual(clock.activeTimers().length, 0);
  assert.strictEqual(backing.kfmLast.ok, false);
  assert.strictEqual(backing.kfmLast.error, MSG_UNREACHABLE_SINGLE);
});

test("5 failed HTTP errors drop item and record kfmLast failure", async (t) => {
  const clock = createFakeClock(2000);
  t.after(() => clock.clearAll());

  const backing = {};
  let calls = 0;
  let droppedItems = 0;

  const q = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => true,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: async () => {
      calls += 1;
      const err = new Error("Error 500: Internal Server Error");
      err.status = 500;
      throw err;
    },
    onItemDropped: () => {
      droppedItems += 1;
    },
  });

  await q.enqueue({ url: "https://example.com/http-500", tags: ["x"] }, { schedule: false });

  for (let i = 0; i < 4; i++) {
    const res = await q.drain();
    assert.strictEqual(res.remaining, 1);
    const items = await q.list();
    assert.strictEqual(items[0].attempts, i + 1);
  }

  const finalRes = await q.drain();
  assert.strictEqual(calls, 5);
  assert.strictEqual(droppedItems, 1);
  assert.strictEqual(finalRes.remaining, 0);
  assert.strictEqual((await q.list()).length, 0);
  assert.strictEqual(q.hasActiveTimer(), false);
  assert.strictEqual(backing.kfmLast.ok, false);
  assert.strictEqual(backing.kfmLast.error, "Error 500: Internal Server Error");
});

test("401 stops draining immediately, preserves queue items, and clears timer", async (t) => {
  const clock = createFakeClock(3000);
  t.after(() => clock.clearAll());

  const backing = {};
  let authErrors = 0;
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
      const err = new Error("Signed out, sign in again");
      err.status = 401;
      throw err;
    },
    onAuthError: () => {
      authErrors += 1;
    },
  });

  await q.enqueueMany(
    [
      { url: "https://example.com/a", tags: [] },
      { url: "https://example.com/b", tags: [] },
    ],
    { schedule: false }
  );

  const res = await q.drain();
  assert.strictEqual(res.stoppedByAuth, true);
  assert.strictEqual(saveCalls, 1);
  assert.strictEqual(authErrors, 1);
  assert.strictEqual(q.hasActiveTimer(), false);
  const remaining = await q.list();
  assert.strictEqual(remaining.length, 2);
  assert.strictEqual(remaining[0].attempts, 0);
  assert.strictEqual(backing[QUEUE_STORAGE_KEY].length, 2);
});

test("drain does not run or arm timer while offline", async (t) => {
  const clock = createFakeClock(4000);
  t.after(() => clock.clearAll());

  const backing = {};
  let saveCalls = 0;
  const q = createOfflineQueue({
    storage: makeFakeStorage(backing),
    getAccountId: () => "oauth:https://app.keepfor.me:tester",
    isOnline: () => false,
    now: () => clock.now(),
    setTimeoutFn: clock.setTimeout,
    clearTimeoutFn: clock.clearTimeout,
    save: async () => {
      saveCalls += 1;
      return { is_new: true };
    },
  });

  await q.enqueue({ url: "https://example.com/offline", tags: [] });
  assert.strictEqual(q.hasActiveTimer(), false);
  assert.strictEqual(clock.activeTimers().length, 0);

  const res = await q.drain();
  assert.strictEqual(res.offline, true);
  assert.strictEqual(res.attempted, 0);
  assert.strictEqual(saveCalls, 0);
  assert.strictEqual(q.hasActiveTimer(), false);
});
