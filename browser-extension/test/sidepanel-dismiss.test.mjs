// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createFakeClock, createFakeDocument, flushMicrotasks } from "./fake-dom.mjs";

const sidepanelHtml = fs.readFileSync(new URL("../sidepanel.html", import.meta.url), "utf8");

async function loadSidepanel(
  t,
  {
    localStore = {},
    tabsPermitted = false,
    requestTabsGranted = true,
    historyPermitted = false,
    requestHistoryGranted = false,
    tabs = [{ url: "https://example.com/one", title: "One Tab", favIconUrl: "" }],
    fetchImpl,
    tag,
  } = {}
) {
  const prevGlobals = {
    window: globalThis.window,
    document: globalThis.document,
    fetch: globalThis.fetch,
    chrome: globalThis.chrome,
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    Date: globalThis.Date,
  };

  const clock = createFakeClock();
  const doc = createFakeDocument();
  doc.loadHtml(sidepanelHtml);

  globalThis.setTimeout = clock.setTimeout;
  globalThis.clearTimeout = clock.clearTimeout;
  globalThis.Date = clock.Date;
  globalThis.window = {};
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
    globalThis.window = prevGlobals.window;
    globalThis.document = prevGlobals.document;
    globalThis.fetch = prevGlobals.fetch;
    globalThis.chrome = prevGlobals.chrome;
    globalThis.setTimeout = prevGlobals.setTimeout;
    globalThis.clearTimeout = prevGlobals.clearTimeout;
    globalThis.Date = prevGlobals.Date;
  });

  let hasTabs = tabsPermitted;
  let hasHist = historyPermitted;

  globalThis.chrome = {
    tabs: {
      query: async () => tabs,
    },
    permissions: {
      contains: async ({ permissions }) => {
        if (permissions?.includes("tabs")) return hasTabs;
        if (permissions?.includes("history")) return hasHist;
        return true;
      },
      request: async ({ permissions }) => {
        if (permissions?.includes("tabs")) {
          if (requestTabsGranted) hasTabs = true;
          return requestTabsGranted;
        }
        if (permissions?.includes("history")) {
          if (requestHistoryGranted) hasHist = true;
          return requestHistoryGranted;
        }
        return true;
      },
    },
    history: { search: async () => [] },
    storage: {
      local: {
        get: (keys, cb) => {
          const out = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (k in localStore) out[k] = localStore[k];
          }
          if (cb) cb(out);
          return Promise.resolve(out);
        },
        set: (obj, cb) => {
          Object.assign(localStore, obj);
          if (cb) cb();
          return Promise.resolve();
        },
        remove: (keys, cb) => {
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) delete localStore[k];
          if (cb) cb();
          return Promise.resolve();
        },
      },
    },
  };

  await import(`../sidepanel.js?case=${tag}_${clock.now()}_${Math.random()}`);
  await flushMicrotasks();

  return {
    doc,
    clock,
    localStore,
    el: (id) => doc.getElementById(id),
    setTabsPermitted: (v) => {
      hasTabs = v;
    },
  };
}

test("sidepanel tabs permission banner has x, persists dismissal in local storage, and shows neutral line", async (t) => {
  const s = await loadSidepanel(t, {
    tabsPermitted: false,
    tag: "banner_dismiss",
  });

  const banner = s.el("tabs-perm-banner");
  assert.ok(banner, "permission banner should be rendered initially");
  assert.match(banner.textContent, /Reading open tabs requires permission\./);

  const dismissBtn = banner.querySelector('button[aria-label="Dismiss"]');
  assert.ok(dismissBtn, "banner should have a dismiss button");
  assert.strictEqual(dismissBtn.getAttribute("type"), "button");

  await dismissBtn.click();
  await flushMicrotasks();

  assert.strictEqual(s.localStore.kfmSidepanelTabsBannerDismissed, true);
  assert.strictEqual(s.el("tabs-perm-banner"), null, "banner should be removed after dismiss");

  const offNotice = s.el("tabs-off-notice");
  assert.ok(offNotice, "neutral fallback line should be shown after dismiss");
  assert.match(
    offNotice.textContent,
    /Tab list is off\. Grant permission to list open tabs\./
  );
  const grantBtn = s.el("grant-tabs-btn");
  assert.ok(grantBtn);
  assert.strictEqual(grantBtn.textContent, "Grant permission");
});

test("sidepanel fresh load with kfmSidepanelTabsBannerDismissed does not render banner and Grant permission clears flag", async (t) => {
  const s = await loadSidepanel(t, {
    localStore: { kfmSidepanelTabsBannerDismissed: true },
    tabsPermitted: false,
    requestTabsGranted: true,
    tag: "banner_already_dismissed",
  });

  assert.strictEqual(s.el("tabs-perm-banner"), null, "banner must not render when dismissed");
  const offNotice = s.el("tabs-off-notice");
  assert.ok(offNotice, "neutral notice should render when banner is dismissed");
  assert.match(
    offNotice.textContent,
    /Tab list is off\. Grant permission to list open tabs\./
  );

  await s.el("grant-tabs-btn").click();
  await flushMicrotasks();

  assert.strictEqual(s.localStore.kfmSidepanelTabsBannerDismissed, undefined);
  assert.match(s.el("tabs-count").textContent, /1 tabs/);
});

test("sidepanel denied tab and history permission blocks have dismiss buttons", async (t) => {
  const s = await loadSidepanel(t, {
    tabsPermitted: false,
    requestTabsGranted: false,
    historyPermitted: false,
    requestHistoryGranted: false,
    tag: "perm_denied",
  });

  await s.el("grant-tabs-btn").click();
  await flushMicrotasks();

  const tabDenied = s.el("tabs-list").querySelector(".err");
  assert.ok(tabDenied);
  assert.strictEqual(tabDenied.querySelector(".msg-text").textContent, "Tab permission was denied.");
  const tabDismiss = tabDenied.querySelector('button[aria-label="Dismiss"]');
  assert.ok(tabDismiss);
  await tabDismiss.click();
  assert.strictEqual(s.el("tabs-list").innerHTML, "");

  await s.el("hist-go").click();
  await flushMicrotasks();

  const histDenied = s.el("hist-list").querySelector(".err");
  assert.ok(histDenied);
  assert.strictEqual(
    histDenied.querySelector(".msg-text").textContent,
    "History permission was denied."
  );
  const histDismiss = histDenied.querySelector('button[aria-label="Dismiss"]');
  assert.ok(histDismiss);
  await histDismiss.click();
  assert.strictEqual(s.el("hist-list").innerHTML, "");
});

test("sidepanel #tabs-prog, #tabs-err, #hist-prog, #hist-err, and #s-list errors have x buttons that clear them", async (t) => {
  const s = await loadSidepanel(t, {
    localStore: {
      workerUrl: "https://app.keepfor.me",
      patToken: "kfm_live_test",
    },
    tabsPermitted: true,
    fetchImpl: async () => ({
      ok: false,
      status: 500,
      text: async () => "Server error",
    }),
    tag: "prog_err_dismiss",
  });

  // Trigger #tabs-prog validation message
  for (const box of s.el("tabs-list").querySelectorAll("input")) {
    box.checked = false;
  }
  await s.el("tabs-save").click();
  const tabsProg = s.el("tabs-prog");
  assert.strictEqual(tabsProg.querySelector(".msg-text").textContent, "Select at least one tab first.");
  const tabsProgDismiss = tabsProg.querySelector('button[aria-label="Dismiss"]');
  assert.ok(tabsProgDismiss);
  await tabsProgDismiss.click();
  assert.strictEqual(tabsProg.style.display, "none");

  // Trigger #tabs-save with failure to populate #tabs-prog and #tabs-err
  for (const box of s.el("tabs-list").querySelectorAll("input")) {
    box.checked = true;
    box._row = { url: "https://example.com/one", title: "One Tab" };
  }
  await s.el("tabs-save").click();
  await flushMicrotasks();

  const tabsErr = s.el("tabs-err");
  assert.match(tabsErr.querySelector(".msg-text").textContent, /Error 500/);
  const tabsErrDismiss = tabsErr.querySelector('button[aria-label="Dismiss"]');
  assert.ok(tabsErrDismiss);
  await tabsErrDismiss.click();
  assert.strictEqual(tabsErr.style.display, "none");

  // Trigger #hist-prog validation message
  await s.el("hist-save").click();
  const histProg = s.el("hist-prog");
  assert.strictEqual(histProg.querySelector(".msg-text").textContent, "Select at least one item first.");
  const histProgDismiss = histProg.querySelector('button[aria-label="Dismiss"]');
  assert.ok(histProgDismiss);
  await histProgDismiss.click();
  assert.strictEqual(histProg.style.display, "none");

  // Trigger #hist-save with failure to populate #hist-err
  s.el("hist-list").innerHTML = `<label class="item"><input type="checkbox" checked></label>`;
  const histInput = s.el("hist-list").querySelector("input");
  histInput.checked = true;
  histInput._row = { url: "https://example.com/hist", title: "Hist" };
  await s.el("hist-save").click();
  await flushMicrotasks();

  const histErr = s.el("hist-err");
  assert.match(histErr.querySelector(".msg-text").textContent, /Error 500/);
  const histErrDismiss = histErr.querySelector('button[aria-label="Dismiss"]');
  assert.ok(histErrDismiss);
  await histErrDismiss.click();
  assert.strictEqual(histErr.style.display, "none");

  // Trigger #s-list error message and verify dismiss clears it
  delete s.localStore.workerUrl;
  delete s.localStore.patToken;
  s.el("s-q").value = "query";
  await s.el("s-go").click();
  await flushMicrotasks();
  const searchErr = s.el("s-list").querySelector(".err");
  assert.ok(searchErr);
  const searchDismiss = searchErr.querySelector('button[aria-label="Dismiss"]');
  assert.ok(searchDismiss);
  await searchDismiss.click();
  assert.strictEqual(s.el("s-list").innerHTML, "");
});
