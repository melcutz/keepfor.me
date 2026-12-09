// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { createPopupDomHarness, flushMicrotasks } from "./fake-dom.mjs";

function mcpSaveResponse(isNew) {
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

test("OAuth save stays open, shows Saved, and Open in library opens server URL", async (t) => {
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: {
        server: "https://app.keepfor.me",
        accessToken: "valid-token",
        user: "tester",
      },
    },
    fetchImpl: async () => mcpSaveResponse(true),
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  assert.strictEqual(h.getCloseCalls(), 0);
  assert.strictEqual(h.timers.length, 0, "no close timer should be scheduled");
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.strictEqual(h.el("status").classList.contains("success"), true);

  const openLink = h.el("status-open-library");
  assert.ok(openLink);
  assert.notStrictEqual(openLink.style.display, "none");
  assert.strictEqual(openLink.textContent, "Open in library");

  await openLink.click();
  assert.strictEqual(h.createdTabs.length, 1);
  assert.strictEqual(h.createdTabs[0].url, "https://app.keepfor.me");
});

test("PAT save stays open, shows Saved, and Open in library opens server URL", async (t) => {
  const h = createPopupDomHarness({
    localStore: {
      workerUrl: "https://keepfor.me/",
      patToken: "kfm_live_test",
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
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

test("updated tags path keeps Updated tags! and shows dupe + Open in library link", async (t) => {
  for (const mode of ["oauth", "pat"]) {
    const localStore =
      mode === "oauth"
        ? { kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" } }
        : { workerUrl: "https://app.keepfor.me", patToken: "kfm_live_tok" };

    const h = createPopupDomHarness({
      localStore,
      fetchImpl: async () =>
        mode === "oauth"
          ? mcpSaveResponse(false)
          : { ok: true, status: 200, json: async () => ({ is_new: false }) },
    });
    t.after(() => h.clearTimers());

    await h.ready();
    await h.el("save-btn").click();
    await flushMicrotasks();

    assert.strictEqual(h.getCloseCalls(), 0);
    assert.strictEqual(h.el("status-text").textContent, "Updated tags!");
    assert.notStrictEqual(h.el("status-open-library").style.display, "none");
    const dupeText = h.el("dupe").querySelector(".msg-text");
    assert.match(dupeText.textContent, /Already in library/);
  }
});

test("starting a new save clears previous Saved message, link, and dupe notice", async (t) => {
  let resolveSecond;
  let callCount = 0;
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
    },
    fetchImpl: async () => {
      callCount += 1;
      if (callCount === 1) return mcpSaveResponse(false);
      return new Promise((resolve) => {
        resolveSecond = () => resolve(mcpSaveResponse(true));
      });
    },
  });
  t.after(() => h.clearTimers());

  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();
  assert.strictEqual(h.el("status-text").textContent, "Updated tags!");
  assert.notStrictEqual(h.el("status-open-library").style.display, "none");
  assert.notStrictEqual(h.el("dupe").style.display, "none");

  const secondClick = h.el("save-btn").click();
  await flushMicrotasks(2);
  assert.strictEqual(h.el("status-text").textContent, "Saving...");
  assert.strictEqual(h.el("status-open-library").style.display, "none");
  assert.strictEqual(h.el("dupe").style.display, "none");

  resolveSecond();
  await secondClick;
  await flushMicrotasks();
  assert.strictEqual(h.el("status-text").textContent, "Saved");
  assert.notStrictEqual(h.el("status-open-library").style.display, "none");
});

test("kfmLast restore uses Saved and Updated tags! without closing popup", async (t) => {
  const hNew = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
      kfmLast: { ok: true, is_new: true, at: Date.now() - 1000 },
    },
  });
  t.after(() => hNew.clearTimers());
  await hNew.ready();
  assert.strictEqual(hNew.el("status-text").textContent, "Saved");
  assert.notStrictEqual(hNew.el("status-open-library").style.display, "none");
  assert.strictEqual(hNew.getCloseCalls(), 0);

  const hDupe = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
      kfmLast: { ok: true, is_new: false, at: Date.now() - 1000 },
    },
  });
  t.after(() => hDupe.clearTimers());
  await hDupe.ready();
  assert.strictEqual(hDupe.el("status-text").textContent, "Updated tags!");
});

test("dismiss buttons render and clear #status, #dupe, #signin-status, #config-status, and #auth-error-banner", async (t) => {
  // 1. #status and #dupe dismiss buttons
  const h = createPopupDomHarness({
    localStore: {
      kfmOAuth: { server: "https://app.keepfor.me", accessToken: "tok", user: "u" },
    },
    fetchImpl: async () => mcpSaveResponse(false),
  });
  t.after(() => h.clearTimers());
  await h.ready();
  await h.el("save-btn").click();
  await flushMicrotasks();

  const statusEl = h.el("status");
  const statusDismiss = statusEl.querySelector('button[aria-label="Dismiss"]');
  assert.ok(statusDismiss, "#status should contain a dismiss button");
  assert.notStrictEqual(statusDismiss.style.display, "none");
  await statusDismiss.click();
  assert.strictEqual(statusEl.style.display, "none");
  assert.strictEqual(h.el("status-text").textContent, "");
  assert.strictEqual(h.el("status-open-library").style.display, "none");
  assert.strictEqual(h.el("retry-actions").classList.contains("active"), false);

  const dupeEl = h.el("dupe");
  const dupeDismiss = dupeEl.querySelector('button[aria-label="Dismiss"]');
  assert.ok(dupeDismiss, "#dupe should contain a dismiss button");
  assert.notStrictEqual(dupeDismiss.style.display, "none");
  await dupeDismiss.click();
  assert.strictEqual(dupeEl.style.display, "none");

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
