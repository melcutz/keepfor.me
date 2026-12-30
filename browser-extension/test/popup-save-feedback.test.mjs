// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { createPopupDomHarness, flushMicrotasks } from "./fake-dom.mjs";

function mcpSaveResponse(isNew, { id, url = "https://example.com/current", status = "queued", message } = {}) {
  const payload = {
    ...(id !== undefined ? { id } : {}),
    url,
    status,
    ...(isNew !== undefined ? { is_new: isNew } : {}),
    ...(message !== undefined ? { message } : {}),
  };
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: JSON.stringify(payload) }],
        },
      }),
  };
}

test("(a) OAuth/MCP new save with real server shape shows Saved, no duplicate notice, and opens item URL", async (t) => {
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-token",
        user: "tester",
      },
    },
    tabs: [{ url: "https://example.com/wiki/Slug", title: "Slug" }],
    fetchImpl: async () =>
      mcpSaveResponse(true, {
        id: "item slug/1",
        url: "https://example.com/wiki/Slug",
        status: "queued",
        message: "URL saved and enqueued for extraction.",
      }),
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(h.getCloseCalls(), 0);
  assert.strictEqual(h.timers.length, 0, "no close timer should be scheduled");
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(h.el("status").classList.contains("success"), true);
  assert.strictEqual(h.el("dupe").style.display, "none");
  assert.strictEqual(h.doc.body.textContent.includes("Updated tags!"), false);
  assert.strictEqual(h.doc.body.textContent.includes("Already in library"), false);

  const openLink = h.el("status-open-library");
  assert.ok(openLink);
  assert.notStrictEqual(openLink.style.display, "none");
  assert.strictEqual(openLink.textContent, "Open in library");

  await openLink.click();
  await h.el("open-library").click();
  assert.strictEqual(h.createdTabs.length, 2);
  assert.strictEqual(h.createdTabs[0].url, "https://app.keepfor.me/items/item%20slug%2F1");
  assert.strictEqual(h.createdTabs[1].url, "https://app.keepfor.me");
});

test("PAT save falls back to library root when item id is missing", async (t) => {
  const h = createPopupDomHarness({
    localStore: {
      workerUrl: "https://keepfor.me/",
      patToken: "test-pat",
    },
    fetchImpl: async () => ({
      ok: true,
      status: 202,
      json: async () => ({ is_new: true }),
    }),
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(h.getCloseCalls(), 0);
  assert.strictEqual(h.timers.length, 0, "no close timer should be scheduled");
  assert.strictEqual(h.el("status-text").textContent, "Saved");

  const openLink = h.el("status-open-library");
  assert.notStrictEqual(openLink.style.display, "none");
  await openLink.click();
  assert.strictEqual(h.createdTabs.length, 1);
  assert.strictEqual(h.createdTabs[0].url, "https://keepfor.me");
});

test("(b) duplicate save shows single Already in library message with x and item link", async (t) => {
  for (const mode of ["oauth", "pat"]) {
    const localStore =
      mode === "oauth"
        ? { kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" } }
        : { workerUrl: "https://app.keepfor.me", patToken: "kfm_live_tok" };

    const h = createPopupDomHarness({
      localStore,
      fetchImpl: async () =>
        mode === "oauth"
          ? mcpSaveResponse(false, {
              id: `dupe-${mode}-1`,
              status: "ready",
              message: "Existing URL updated with tags.",
            })
          : {
              ok: true,
              status: 200,
              json: async () => ({ id: `dupe-${mode}-1`, is_new: false }),
            },
    });
    t.after(() => h.clearTimers());

    await h.ready();
    await h.el("save-btn").click();
    await flushMicrotasks();

    assert.strictEqual(h.getCloseCalls(), 0);
    assert.strictEqual(h.el("status-text").textContent, "Already in library");
    assert.strictEqual(h.el("dupe").style.display, "none");
    assert.strictEqual(h.doc.body.textContent.includes("Updated tags!"), false);
    assert.ok(h.el("status").querySelector('button[aria-label="Dismiss"]'));

    const openLink = h.el("status-open-library");
    assert.notStrictEqual(openLink.style.display, "none");
    await openLink.click();
    assert.strictEqual(h.createdTabs.length, 1);
    assert.strictEqual(h.createdTabs[0].url, `https://app.keepfor.me/items/dupe-${mode}-1`);
  }
});

test("(c) PAT /api/save distinguishes 202 new vs 200 existing across popup sessions and links to item id", async (t) => {
  const h1 = createPopupDomHarness({
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_tok",
    },
    fetchImpl: async () => ({
      ok: true,
      status: 202,
      json: async () => ({ id: "pat-item-1", status: "queued", is_new: true }),
    }),
  });
  t.after(() => h1.clearTimers());

  await h1.ready();
  await h1.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(h1.el("status-text").textContent, "Saved");
  assert.strictEqual(h1.el("dupe").style.display, "none");
  await h1.el("status-open-library").click();
  assert.strictEqual(h1.createdTabs.at(-1).url, "https://app.keepfor.me/items/pat-item-1");

  // Later popup session on the already-saved page reports Already in library
  const h2 = createPopupDomHarness({
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_tok",
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: "pat-item-1", status: "queued", is_new: false }),
    }),
  });
  t.after(() => h2.clearTimers());

  await h2.ready();
  await h2.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(h2.el("status-text").textContent, "Already in library");
  assert.strictEqual(h2.el("dupe").style.display, "none");
  await h2.el("status-open-library").click();
  assert.strictEqual(h2.createdTabs.at(-1).url, "https://app.keepfor.me/items/pat-item-1");
});

test("(d) SSE response variants with is_new: true parse as new and show Saved", async (t) => {
  const sseVariants = [
    `event: message\r\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({ id: "sse-1", status: "queued", is_new: true }),
          },
        ],
      },
    })}\r\n\r\ndata: \r\n\r\n`,
    `event: ping\ndata: {"type":"ping"}\n\nevent: message\ndata: ${JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        structuredContent: { id: "sse-2", status: "queued", is_new: true },
        content: [{ type: "text", text: "Saved" }],
      },
    })}\n\n`,
  ];

  for (let i = 0; i < sseVariants.length; i++) {
    const body = sseVariants[i];
    const h = createPopupDomHarness({
      localStore: {
        kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        text: async () => body,
      }),
    });
    t.after(() => h.clearTimers());

    await h.ready();
    await h.el("save-btn").click();
    await flushMicrotasks();
    assert.strictEqual(h.el("status-text").textContent, "Saved");
    assert.strictEqual(h.el("dupe").style.display, "none");
    await h.el("status-open-library").click();
    assert.strictEqual(h.createdTabs[0].url, `https://app.keepfor.me/items/sse-${i + 1}`);
  }
});

test("(e) missing is_new on MCP or PAT is not reported as duplicate", async (t) => {
  const hMcp = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
    },
    fetchImpl: async () =>
      mcpSaveResponse(undefined, { id: "mcp-missing-flag", status: "queued" }),
  });
  t.after(() => hMcp.clearTimers());
  await hMcp.ready();
  await hMcp.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(hMcp.el("status-text").textContent, "Saved");
  assert.strictEqual(hMcp.el("dupe").style.display, "none");

  const hPat = createPopupDomHarness({
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_tok",
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      json: async () => ({ id: "pat-missing-flag", status: "queued" }),
    }),
  });
  t.after(() => hPat.clearTimers());
  await hPat.ready();
  await hPat.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(hPat.el("status-text").textContent, "Saved");
  assert.strictEqual(hPat.el("dupe").style.display, "none");
});

test("(f) opening popup and clicking Save once makes one request even with concurrent click or queued URL", async (t) => {
  // 1. Plain open + single click sends one save request
  let calls1 = 0;
  const h1 = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
    },
    tabs: [{ url: "https://example.com/wiki/Slug", title: "Slug" }],
    fetchImpl: async () => {
      calls1 += 1;
      return mcpSaveResponse(true, { id: "item-slug-1" });
    },
  });
  t.after(() => h1.clearTimers());
  await h1.ready();
  await h1.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(calls1, 1);
  assert.strictEqual(h1.el("status-text").textContent, "Saved");

  // 2. Same URL in offline queue + save click coalesces to one request and keeps first result
  let calls2 = 0;
  let releaseFetch;
  const h2 = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
      kfmOfflineQueue: [
        {
          id: "q_slug",
          url: "https://example.com/wiki/Slug",
          title: "Slug",
          tags: [],
          queuedAt: 1000,
          attempts: 0,
          accountId: "oauth:https://app.keepfor.me:u",
        },
      ],
    },
    tabs: [{ url: "https://example.com/wiki/Slug", title: "Slug" }],
    fetchImpl: () =>
      new Promise((resolve) => {
        calls2 += 1;
        releaseFetch = () => resolve(mcpSaveResponse(true, { id: "item-slug-2" }));
      }),
  });
  t.after(() => h2.clearTimers());
  await h2.ready();
  const clickPromise = h2.el("save-btn").click();
  await flushMicrotasks(3);
  assert.strictEqual(calls2, 1, "concurrent queue drain and Save click must share one request");
  releaseFetch();
  await clickPromise;
  await flushMicrotasks();
  assert.strictEqual(calls2, 1);
  assert.strictEqual(h2.el("status-text").textContent, "Saved");
  assert.strictEqual(h2.localStore.kfmOfflineQueue.length, 0);
});

test("starting a new save clears previous Saved message and item link", async (t) => {
  let resolveSecond;
  let callCount = 0;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
    },
    fetchImpl: async () => {
      callCount += 1;
      if (callCount === 1) return mcpSaveResponse(false, { id: "first-item" });
      return new Promise((resolve) => {
        resolveSecond = () => resolve(mcpSaveResponse(true, { id: "second-item" }));
      });
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(h.el("status-text").textContent, "Already in library");
  assert.notStrictEqual(h.el("status-open-library").style.display, "none");

  const secondClick = (() => {
    h.el("tags-input").value = "updated";
    return h.el("save-btn").click();
  })();
  await flushMicrotasks(2);
  assert.strictEqual(h.el("status-text").textContent, "Saving...");
  assert.strictEqual(h.el("status-open-library").style.display, "none");

  resolveSecond();
  await secondClick;
  await flushMicrotasks();
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.notStrictEqual(h.el("status-open-library").style.display, "none");
  await h.el("status-open-library").click();
  assert.strictEqual(h.createdTabs[0].url, "https://app.keepfor.me/items/second-item");
});

test("kfmLast restore uses Saved and Already in library and remembers item id within 60s", async (t) => {
  const hNew = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
      kfmLast: { ok: true, id: "last-new-1", is_new: true, accountId: "oauth:https://app.keepfor.me:u", at: Date.now() - 1000 },
    },
  });
  t.after(() => hNew.clearTimers());
  await hNew.ready();
  assert.strictEqual(hNew.el("status-text").textContent, "Saved");
  assert.notStrictEqual(hNew.el("status-open-library").style.display, "none");
  assert.strictEqual(hNew.getCloseCalls(), 0);
  await hNew.el("status-open-library").click();
  assert.strictEqual(hNew.createdTabs[0].url, "https://app.keepfor.me/items/last-new-1");

  const hDupe = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
      kfmLast: { ok: true, id: "last-dupe-2", is_new: false, accountId: "oauth:https://app.keepfor.me:u", at: Date.now() - 1000 },
    },
  });
  t.after(() => hDupe.clearTimers());
  await hDupe.ready();
  assert.strictEqual(hDupe.el("status-text").textContent, "Already in library");
  assert.strictEqual(hDupe.el("dupe").style.display, "none");
  await hDupe.el("status-open-library").click();
  assert.strictEqual(hDupe.createdTabs[0].url, "https://app.keepfor.me/items/last-dupe-2");
});

test("dismiss buttons render and clear #status, #signin-status, #config-status, and #auth-error-banner", async (t) => {
  // 1. #status dismiss button on duplicate save
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
    },
    fetchImpl: async () => mcpSaveResponse(false, { id: "dismiss-1" }),
  });
  t.after(() => h.clearTimers());
  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  const statusEl = h.el("status");
  assert.strictEqual(h.el("status-text").textContent, "Already in library");
  assert.strictEqual(h.el("dupe").style.display, "none");
  const statusDismiss = statusEl.querySelector('button[aria-label="Dismiss"]');
  assert.ok(statusDismiss, "#status should contain a dismiss button");
  assert.notStrictEqual(statusDismiss.style.display, "none");
  await statusDismiss.click();
  assert.strictEqual(statusEl.style.display, "none");
  assert.strictEqual(h.el("status-text").textContent, "");
  assert.strictEqual(h.el("status-open-library").style.display, "none");
  assert.strictEqual(h.el("retry-actions").classList.contains("active"), false);

  // 2. #signin-status, #config-status, and #auth-error-banner dismiss buttons
  const hErr = createPopupDomHarness({
    localStore: {
      kfmSignInResult: {
        ok: false,
        error: "Sign in cancelled",
        at: Date.now() - 1000,
      },
    },
  });
  t.after(() => hErr.clearTimers());
  await hErr.ready();

  const banner = hErr.el("auth-error-banner");
  const bannerDismiss = banner.querySelector("#auth-error-dismiss");
  assert.ok(bannerDismiss, "dismiss button must exist inside #auth-error-banner");
  assert.strictEqual(banner.style.display, "block");
  assert.notStrictEqual(bannerDismiss.style.display, "none");
  assert.strictEqual(bannerDismiss.getAttribute("type"), "button");
  assert.strictEqual(bannerDismiss.getAttribute("aria-label"), "Dismiss");

  // Re-seed kfmSignInResult to verify dismiss click explicitly clears it
  hErr.localStore.kfmSignInResult = { ok: false, error: "Sign in cancelled", at: Date.now() };
  await bannerDismiss.click();
  assert.strictEqual(banner.style.display, "none");
  assert.strictEqual(hErr.localStore.kfmSignInResult, undefined);

  const signinStatus = hErr.el("signin-status");
  const signinDismiss = signinStatus.querySelector('button[aria-label="Dismiss"]');
  assert.ok(signinDismiss, "#signin-status should contain a dismiss button");
  assert.notStrictEqual(signinDismiss.style.display, "none");
  await signinDismiss.click();
  assert.strictEqual(signinStatus.style.display, "none");

  const configStatus = hErr.el("config-status");
  const configDismiss = configStatus.querySelector('button[aria-label="Dismiss"]');
  assert.ok(configDismiss, "#config-status should contain a dismiss button");
  assert.notStrictEqual(configDismiss.style.display, "none");
  await configDismiss.click();
  assert.strictEqual(configStatus.style.display, "none");
});

test("success-state link href uses <server>/items/<id> for https servers and blocks javascript/data schemes", async (t) => {
  // 1. Valid self-hosted https server with trailing slash and item id sets href to <server>/items/<id>
  const hHttps = createPopupDomHarness({
    localStore: {
      workerUrl: "https://keepfor.me/",
      patToken: "test-pat",
    },
    fetchImpl: async () => ({
      ok: true,
      status: 202,
      json: async () => ({ id: "item-42", is_new: true }),
    }),
  });
  t.after(() => hHttps.clearTimers());

  await hHttps.ready();
  await hHttps.el("save-btn").click();
  await flushMicrotasks();

  const validLink = hHttps.el("status-open-library");
  assert.strictEqual(validLink.href, "https://keepfor.me/items/item-42");
  assert.strictEqual(validLink.getAttribute("href"), "https://keepfor.me/items/item-42");
  assert.notStrictEqual(validLink.style.display, "none");

  // 2. Stored server with javascript: or data: scheme never ends up in href or tabs.create
  for (const badServer of ["javascript:alert(1)", "data:text/html,<script>alert(1)</script>"]) {
    const hBadStored = createPopupDomHarness({
      localStore: {
        kfmOAuth: {
          server: badServer,
          accessToken: "tok",
          user: "u",
        },
        kfmLast: {
          ok: true,
          id: "item-99",
          is_new: true,
          at: Date.now() - 1000,
        },
      },
    });
    t.after(() => hBadStored.clearTimers());

    await hBadStored.ready();
    await flushMicrotasks();

    const badLink = hBadStored.el("status-open-library");
    assert.strictEqual(badLink.href, "#");
    assert.strictEqual(badLink.style.display, "none");
    await badLink.click();
    await hBadStored.el("open-library").click();
    assert.strictEqual(hBadStored.createdTabs.length, 0);
  }

  // 3. Typing javascript: or data: into #worker-url is rejected on sign-in and PAT save
  for (const badInput of ["javascript:alert(1)", "data:text/html,xss"]) {
    let sentSignin = false;
    const hInput = createPopupDomHarness({
      localStore: {},
      onSendMessage: (msg, cb) => {
        if (msg.type === "kfm-signin") sentSignin = true;
        cb?.({ ok: true });
      },
    });
    t.after(() => hInput.clearTimers());

    await hInput.ready();
    hInput.el("worker-url").value = badInput;
    await hInput.el("signin-btn").click();
    await flushMicrotasks();
    assert.strictEqual(sentSignin, false);
    assert.strictEqual(hInput.el("signin-status").querySelector(".msg-text").textContent, "Enter a valid http(s) Worker URL.");

    hInput.el("pat-token").value = "test-pat";
    await hInput.el("save-config-btn").click();
    await flushMicrotasks();
    assert.strictEqual(hInput.el("config-status").querySelector(".msg-text").textContent, "Enter a valid http(s) Worker URL.");
    assert.strictEqual(hInput.el("status-open-library").href, "#");
  }
});
