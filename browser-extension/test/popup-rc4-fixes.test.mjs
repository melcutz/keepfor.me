// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { createPopupDomHarness, flushMicrotasks } from "./fake-dom.mjs";

const ITEM_ID = "34a6afe4-04b7-4f92-97e7-0e38345b8466";
const PAGE_URL = "https://example.com/page-x";

const REAL_MCP_NEW_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          id: ITEM_ID,
          url: PAGE_URL,
          status: "queued",
          is_new: true,
          message: "URL saved and enqueued for extraction.",
        }),
      },
    ],
  },
});

const REAL_MCP_DUPE_BODY = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  result: {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          id: ITEM_ID,
          url: PAGE_URL,
          status: "queued",
          is_new: false,
          message: "Existing URL updated with tags.",
        }),
      },
    ],
  },
});

function mcpJsonResponse(bodyText) {
  return {
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    text: async () => bodyText,
  };
}

test("Must-fix 2: real staging OAuth save_url fixture (new and dupe) sets /items/<id> href and opens item tab", async (t) => {
  // 1. New save via Save click
  const hNew = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "oauth-token",
        user: "qa",
      },
    },
    tabs: [{ url: PAGE_URL, title: "Page X" }],
    fetchImpl: async () => mcpJsonResponse(REAL_MCP_NEW_BODY),
  });
  t.after(() => hNew.clearTimers());

  await hNew.ready();
  await hNew.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(hNew.el("status-text").textContent, "Saved");
  assert.strictEqual(
    hNew.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
  await hNew.el("status-open-library").click();
  assert.strictEqual(hNew.createdTabs.length, 1);
  assert.strictEqual(
    hNew.createdTabs[0].url,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );

  // 2. Dupe save via Save click in a later popup session
  const hDupe = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "oauth-token",
        user: "qa",
      },
    },
    tabs: [{ url: PAGE_URL, title: "Page X" }],
    fetchImpl: async () => mcpJsonResponse(REAL_MCP_DUPE_BODY),
  });
  t.after(() => hDupe.clearTimers());

  await hDupe.ready();
  await hDupe.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(hDupe.el("status-text").textContent, "Already in library");
  assert.strictEqual(
    hDupe.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
  await hDupe.el("status-open-library").click();
  assert.strictEqual(hDupe.createdTabs.length, 1);
  assert.strictEqual(
    hDupe.createdTabs[0].url,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );

  // 3. AutoSave resume path (after Authorize)
  const hAuto = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "oauth-token",
        user: "qa",
      },
      kfmPendingSave: {
        attemptId: "att_resume_1",
        createdAt: Date.now(),
        url: PAGE_URL,
        title: "Page X",
        tags: "",
        autoSave: true,
        accountId: "oauth:https://app.keepfor.me:qa",
      },
    },
    tabs: [{ url: PAGE_URL, title: "Page X" }],
    fetchImpl: async () => mcpJsonResponse(REAL_MCP_NEW_BODY),
  });
  t.after(() => hAuto.clearTimers());

  await hAuto.ready();
  await flushMicrotasks(10);

  assert.strictEqual(hAuto.el("status-text").textContent, "Saved");
  assert.strictEqual(
    hAuto.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
  await hAuto.el("status-open-library").click();
  assert.strictEqual(hAuto.createdTabs.length, 1);
  assert.strictEqual(
    hAuto.createdTabs[0].url,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
});

test("Must-fix 1: auto-resume vs Save click race (in-flight, post-completion, and async storage-remove) makes only 1 fetch", async (t) => {
  let mcpSaveCalls = 0;
  let releaseFetch = null;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "oauth-token",
        user: "qa",
      },
      kfmPendingSave: {
        attemptId: "att_race_1",
        createdAt: Date.now(),
        url: PAGE_URL,
        title: "Page X",
        tags: "",
        autoSave: true,
        accountId: "oauth:https://app.keepfor.me:qa",
      },
    },
    tabs: [{ url: PAGE_URL, title: "Page X" }],
    fetchImpl: () => {
      mcpSaveCalls += 1;
      if (mcpSaveCalls === 1) {
        return new Promise((resolve) => {
          releaseFetch = () => resolve(mcpJsonResponse(REAL_MCP_NEW_BODY));
        });
      }
      // Subsequent requests would be seen as duplicate on the server
      return Promise.resolve(mcpJsonResponse(REAL_MCP_DUPE_BODY));
    },
  });
  t.after(() => h.clearTimers());

  // Make storage.local.remove async for kfmPendingSave to test clicking while still in remove callback
  let releasePendingRemove = null;
  const origRemove = h.sandbox.chrome.storage.local.remove;
  h.sandbox.chrome.storage.local.remove = (keys, cb) => {
    const list = Array.isArray(keys) ? keys : [keys];
    if (list.includes("kfmPendingSave") && !releasePendingRemove) {
      let resolvePromise;
      const p = new Promise((res) => {
        resolvePromise = res;
      });
      releasePendingRemove = () => {
        for (const k of list) delete h.localStore[k];
        if (cb) cb();
        resolvePromise();
      };
      return p;
    }
    return origRemove(keys, cb);
  };

  await h.ready();
  await flushMicrotasks(3);

  // Still inside storage-remove callback: Save must already be disabled and clicking must not start another save
  assert.strictEqual(h.el("save-btn").disabled, true);
  assert.strictEqual(mcpSaveCalls, 0);
  const earlyClick = h.el("save-btn").click();
  await flushMicrotasks(3);
  assert.strictEqual(mcpSaveCalls, 0);

  // Complete the storage remove so fetch starts
  releasePendingRemove();
  await flushMicrotasks(5);
  assert.strictEqual(mcpSaveCalls, 1);
  assert.strictEqual(h.el("save-btn").disabled, true);
  assert.strictEqual(h.el("status-text").textContent, "Saving...");

  // (a) Click Save while fetch is in flight
  const inFlightClick = h.el("save-btn").click();
  await flushMicrotasks(3);
  assert.strictEqual(mcpSaveCalls, 1);
  assert.strictEqual(h.el("save-btn").disabled, true);

  // Complete first fetch
  releaseFetch();
  await Promise.all([earlyClick, inFlightClick]);
  await flushMicrotasks(10);

  assert.strictEqual(mcpSaveCalls, 1);
  assert.strictEqual(h.el("save-btn").disabled, false);
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(
    h.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );

  // (b) Click Save after completion, and click a 2nd time
  await h.el("save-btn").click();
  await flushMicrotasks(5);
  await h.el("save-btn").click();
  await flushMicrotasks(5);

  assert.strictEqual(mcpSaveCalls, 1);
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(
    h.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
  assert.strictEqual(h.doc.body.textContent.includes("Already in library"), false);

  await h.el("status-open-library").click();
  assert.strictEqual(h.createdTabs.length, 1);
  assert.strictEqual(
    h.createdTabs[0].url,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
});

test("Must-fix 1: failure is not cached so Retry issues a new request and succeeds", async (t) => {
  let calls = 0;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "oauth-token",
        user: "qa",
      },
    },
    tabs: [{ url: PAGE_URL, title: "Page X" }],
    fetchImpl: async () => {
      calls += 1;
      if (calls === 1) {
        return {
          ok: false,
          status: 500,
          text: async () => "Internal Server Error",
        };
      }
      return mcpJsonResponse(REAL_MCP_NEW_BODY);
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks(5);

  assert.strictEqual(calls, 1);
  assert.strictEqual(h.el("status").classList.contains("error"), true);
  assert.strictEqual(h.el("retry-btn").style.display, "inline-flex");

  await h.el("retry-btn").click();
  await flushMicrotasks(5);

  assert.strictEqual(calls, 2);
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(
    h.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
});

test("Must-fix 1: editing tags after success allows a new request, then caches the updated combination", async (t) => {
  const sentBodies = [];
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "oauth-token",
        user: "qa",
      },
    },
    tabs: [{ url: PAGE_URL, title: "Page X" }],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      sentBodies.push(body);
      return mcpJsonResponse(sentBodies.length === 1 ? REAL_MCP_NEW_BODY : REAL_MCP_DUPE_BODY);
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks(5);

  assert.strictEqual(sentBodies.length, 1);
  assert.strictEqual(h.el("status-text").textContent, "Saved");

  // Clicking again with same tags does not send a request
  await h.el("save-btn").click();
  await flushMicrotasks(5);
  assert.strictEqual(sentBodies.length, 1);
  assert.strictEqual(h.el("status-text").textContent, "Saved");

  // Editing tags allows a new request
  h.el("tags-input").value = "ai, reading";
  await h.el("save-btn").click();
  await flushMicrotasks(5);

  assert.strictEqual(sentBodies.length, 2);
  assert.deepStrictEqual(sentBodies[1].params.arguments.tags, ["ai", "reading"]);
  assert.strictEqual(h.el("status-text").textContent, "Already in library");
  assert.strictEqual(
    h.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );

  // Clicking again with the same edited tags uses cached result
  await h.el("save-btn").click();
  await flushMicrotasks(5);
  assert.strictEqual(sentBodies.length, 2);
});

test("Must-fix 1 & 2: dismiss and re-save reuses cache, title edit in PAT allows re-save, and background queue drain preserves current tab item link", async (t) => {
  // 1. Dismissing Saved and clicking Save again reuses cached result; editing title in PAT sends new request
  let patCalls = 0;
  const hPat = createPopupDomHarness({
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_tok",
    },
    tabs: [{ url: PAGE_URL, title: "Initial Title" }],
    fetchImpl: async (_url, init) => {
      patCalls += 1;
      const body = JSON.parse(init.body);
      return {
        ok: true,
        status: patCalls === 1 ? 202 : 200,
        json: async () => ({
          id: ITEM_ID,
          url: body.url,
          is_new: patCalls === 1,
        }),
      };
    },
  });
  t.after(() => hPat.clearTimers());

  await hPat.ready();
  await hPat.el("save-btn").click();
  await flushMicrotasks(5);
  assert.strictEqual(patCalls, 1);
  assert.strictEqual(hPat.el("status-text").textContent, "Saved");

  const dismissBtn = hPat.el("status").querySelector('button[aria-label="Dismiss"]');
  await dismissBtn.click();
  assert.strictEqual(hPat.el("status").style.display, "none");

  // Re-clicking Save without edits reuses cached result (no new fetch)
  await hPat.el("save-btn").click();
  await flushMicrotasks(5);
  assert.strictEqual(patCalls, 1);
  assert.strictEqual(hPat.el("status-text").textContent, "Saved");
  assert.strictEqual(
    hPat.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );

  // Editing title allows a new save
  hPat.el("title-input").value = "Updated Title";
  await hPat.el("save-btn").click();
  await flushMicrotasks(5);
  assert.strictEqual(patCalls, 2);
  assert.strictEqual(hPat.el("status-text").textContent, "Already in library");

  // 2. Unrelated queued item draining after auto-resume does not clobber current tab's Saved link
  const hDrain = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "oauth-token",
        user: "qa",
      },
      kfmPendingSave: {
        attemptId: "att_drain_1",
        createdAt: Date.now(),
        url: PAGE_URL,
        title: "Page X",
        tags: "",
        autoSave: true,
        accountId: "oauth:https://app.keepfor.me:qa",
      },
      kfmOfflineQueue: [
        {
          id: "q_other",
          url: "https://example.com/unrelated-other",
          title: "Other",
          tags: [],
          queuedAt: 1000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:qa",
        },
      ],
    },
    tabs: [{ url: PAGE_URL, title: "Page X" }],
    fetchImpl: async (_url, init) => {
      const body = JSON.parse(init.body);
      if (body.params.arguments.url === PAGE_URL) {
        return mcpJsonResponse(REAL_MCP_NEW_BODY);
      }
      return mcpJsonResponse(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  id: "other-item-id",
                  url: "https://example.com/unrelated-other",
                  status: "queued",
                  is_new: false,
                  message: "Existing URL updated with tags.",
                }),
              },
            ],
          },
        })
      );
    },
  });
  t.after(() => hDrain.clearTimers());

  await hDrain.ready();
  await flushMicrotasks(15);

  assert.strictEqual(hDrain.el("status-text").textContent, "Saved");
  assert.strictEqual(
    hDrain.el("status-open-library").href,
    `https://app.keepfor.me/items/${ITEM_ID}`
  );
  assert.strictEqual(hDrain.localStore.kfmOfflineQueue.length, 0);
});
