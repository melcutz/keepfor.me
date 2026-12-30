// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import { saveMany, saveOne, searchLib, dedupeByUrl, isSkippableUrl } from "./lib/api.js";
import {
  SIGNED_OUT_KEY,
  buildBillingUrl,
  clearAuthOnUnauthorized,
  computePatAccountId,
  ensureOAuthAccountId,
  getCurrentAccountId,
  saveViaMcp,
  searchViaMcp,
  verifyExpectedAccount,
} from "./lib/auth.js";
import { attachDismiss, clearMessage, setMessage } from "./lib/dismiss.js";
import {
  MSG_OFFLINE_BATCH,
  QUEUE_STORAGE_KEY,
  createAccountMismatchError,
  createOfflineQueue,
  formatQueueWaitingText,
  isAccountMismatchError,
  isAuthError,
  isInsufficientScopeError,
  isNetworkError,
  isNonRetryableQueueError,
  isOnlineStatus,
  isPlanLimitError,
} from "./lib/offline-queue.js";

const $ = (id) => document.getElementById(id);
const TABS_BANNER_DISMISSED_KEY = "kfmSidepanelTabsBannerDismissed";

document.querySelectorAll("nav button").forEach((b) => b.addEventListener("click", () => {
  document.querySelectorAll("nav button").forEach((x) => x.classList.remove("active"));
  document.querySelectorAll("section").forEach((s) => s.classList.remove("active"));
  b.classList.add("active");
  $("tab-" + b.dataset.tab).classList.add("active");
}));

let tabRows = [], scope = "win";

async function storageGet(area, keys) {
  if (typeof chrome === "undefined" || !chrome.storage?.[area]?.get) return {};
  try {
    return await new Promise((resolve) => {
      let settled = false;
      const maybePromise = chrome.storage[area].get(keys, (out) => {
        if (!settled) {
          settled = true;
          resolve(out || {});
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then((out) => {
          if (!settled) {
            settled = true;
            resolve(out || {});
          }
        }).catch(() => {
          if (!settled) {
            settled = true;
            resolve({});
          }
        });
      }
    });
  } catch {
    return {};
  }
}

async function storageSet(area, items) {
  if (typeof chrome === "undefined" || !chrome.storage?.[area]?.set) return;
  try {
    await new Promise((resolve) => {
      let settled = false;
      const maybePromise = chrome.storage[area].set(items, () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        }).catch(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
      }
    });
  } catch {
    // Non-fatal storage error
  }
}

async function storageRemove(area, keys) {
  if (typeof chrome === "undefined" || !chrome.storage?.[area]?.remove) return;
  try {
    await new Promise((resolve) => {
      let settled = false;
      const maybePromise = chrome.storage[area].remove(keys, () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise.then(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        }).catch(() => {
          if (!settled) {
            settled = true;
            resolve();
          }
        });
      }
    });
  } catch {
    // Non-fatal storage error
  }
}

async function getAuth() {
  const local = await storageGet("local", ["kfmOAuth", "workerUrl", "patToken"]);
  if (local?.kfmOAuth?.accessToken) {
    const storageArea = globalThis.browser?.storage?.local ?? globalThis.chrome?.storage?.local;
    const accountId = await ensureOAuthAccountId(local.kfmOAuth, storageArea);
    const oauth =
      accountId && !local.kfmOAuth.accountId
        ? { ...local.kfmOAuth, accountId }
        : local.kfmOAuth;
    return {
      mode: "oauth",
      server: (local.kfmOAuth.server || "https://app.keepfor.me").trim().replace(/\/+$/, ""),
      token: local.kfmOAuth.accessToken,
      oauth,
      accountId,
    };
  }
  if (local?.workerUrl && local?.patToken) {
    return {
      mode: "pat",
      server: local.workerUrl.trim().replace(/\/+$/, ""),
      token: local.patToken,
      accountId: await computePatAccountId(local.workerUrl, local.patToken),
    };
  }
  return { mode: "none", accountId: null };
}

async function hasTabsPermission() {
  if (typeof chrome === "undefined" || !chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ permissions: ["tabs"] });
  } catch {
    return true;
  }
}

async function requestTabsPermission() {
  if (typeof chrome === "undefined" || !chrome.permissions?.request) return true;
  try {
    return await chrome.permissions.request({ permissions: ["tabs"] });
  } catch {
    return false;
  }
}

async function hasHistoryPermission() {
  if (typeof chrome === "undefined" || !chrome.permissions?.contains) return true;
  try {
    return await chrome.permissions.contains({ permissions: ["history"] });
  } catch {
    return true;
  }
}

async function requestHistoryPermission() {
  if (typeof chrome === "undefined" || !chrome.permissions?.request) return true;
  try {
    return await chrome.permissions.request({ permissions: ["history"] });
  } catch {
    return false;
  }
}

function renderListDeniedMessage(listEl, text) {
  if (!listEl) return;
  if (typeof document.createElement === "function" && typeof listEl.appendChild === "function") {
    const probe = document.createElement("div");
    if (typeof probe?.querySelector === "function" && typeof probe?.appendChild === "function") {
      listEl.innerHTML = "";
      listEl.appendChild(probe);
      setMessage(probe, text, {
        className: "item err",
        dismissible: true,
        onDismiss: () => {
          listEl.innerHTML = "";
        },
      });
      return;
    }
  }
  listEl.innerHTML = `<div class="item err">${esc(text)}</div>`;
}

function setQuietTabsControlVisible(visible) {
  const quietBtn = $("tabs-grant-quiet");
  if (quietBtn?.style) {
    quietBtn.style.display = visible ? "inline-flex" : "none";
  }
}

async function handleGrantTabsClick(listEl, { quiet = false } = {}) {
  const granted = await requestTabsPermission();
  if (granted) {
    await storageRemove("local", [TABS_BANNER_DISMISSED_KEY]);
    await loadTabs();
  } else if (!quiet) {
    renderListDeniedMessage(listEl, "Tab permission was denied.");
  } else if (listEl) {
    listEl.innerHTML = "";
  }
}

async function loadTabs() {
  const permitted = await hasTabsPermission();
  if (!permitted) {
    tabRows = [];
    const countEl = $("tabs-count");
    if (countEl) countEl.textContent = "";
    const listEl = $("tabs-list");
    const stored = await storageGet("local", [TABS_BANNER_DISMISSED_KEY]);
    const dismissed = Boolean(stored?.[TABS_BANNER_DISMISSED_KEY]);
    setQuietTabsControlVisible(dismissed);
    if (listEl) {
      if (dismissed) {
        listEl.innerHTML = "";
      } else {
        listEl.innerHTML = `
          <div id="tabs-perm-banner" class="perm-banner">
            <p style="font-size: 12px; color: var(--muted); margin: 0 0 10px;">Reading open tabs requires permission.</p>
            <button id="grant-tabs-btn" class="btn" type="button" style="width: auto; padding: 6px 14px; margin: 0 auto; display: inline-block;">Grant Permission</button>
          </div>`;
        const bannerEl = listEl.querySelector?.("#tabs-perm-banner") || $("tabs-perm-banner");
        attachDismiss(bannerEl, {
          onDismiss: async () => {
            await storageSet("local", { [TABS_BANNER_DISMISSED_KEY]: true });
            listEl.innerHTML = "";
            setQuietTabsControlVisible(true);
            updateSaveLabels();
          },
        });
        const grantBtn = listEl.querySelector?.("#grant-tabs-btn") || $("grant-tabs-btn");
        grantBtn?.addEventListener("click", () => handleGrantTabsClick(listEl, { quiet: false }));
      }
    }
    updateSaveLabels();
    return;
  }

  setQuietTabsControlVisible(false);
  const wins = scope === "all" ? await chrome.tabs.query({}) : await chrome.tabs.query({ currentWindow: true });
  tabRows = dedupeByUrl(wins.filter((t) => t.url && !isSkippableUrl(t.url))
    .map((t) => ({ url: t.url, title: t.title || t.url, fav: t.favIconUrl || "" })));
  renderTabs($("tabs-filter")?.value || "");
}

function esc(s) {
  return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function toSafeHttpHref(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return "#";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "#";
    }
    return parsed.href;
  } catch {
    return "#";
  }
}

function hostOf(url) {
  try { return new URL(url).host || url; } catch { return url; }
}

function checkedCount(listId) {
  const el = $(listId);
  return el ? [...el.querySelectorAll("input")].filter((c) => c.checked).length : 0;
}

function updateSaveLabels() {
  const tabsList = $("tabs-list");
  if (tabsList) {
    const tTotal = tabsList.querySelectorAll("input").length;
    const tChecked = checkedCount("tabs-list");
    const tabsSave = $("tabs-save");
    if (tabsSave) {
      tabsSave.textContent = `Save selected (${tChecked}/${tTotal})`;
      tabsSave.disabled = tChecked === 0;
    }
  }

  const histList = $("hist-list");
  if (histList) {
    const hTotal = histList.querySelectorAll("input").length;
    const hChecked = checkedCount("hist-list");
    const histSave = $("hist-save");
    if (histSave) {
      histSave.textContent = `Save selected (${hChecked}/${hTotal})`;
      histSave.disabled = hChecked === 0;
    }
  }
}

function renderTabs(f) {
  const q = (f || "").toLowerCase();
  const rows = tabRows.filter((r) => !q || r.title.toLowerCase().includes(q) || r.url.toLowerCase().includes(q));
  const countEl = $("tabs-count");
  if (countEl) countEl.textContent = `${rows.length} tabs`;
  const listEl = $("tabs-list");
  if (listEl) {
    listEl.innerHTML = rows.map((r, i) =>
      `<label class="item"><input type="checkbox" data-i="${i}" checked><img src="${esc(r.fav)}"><span><span class="t">${esc(r.title)}</span><br><span class="u">${esc(hostOf(r.url))}</span></span></label>`).join("");
    listEl.querySelectorAll("img").forEach((img) => {
      img.addEventListener("error", () => img.remove());
    });
    listEl.querySelectorAll("input").forEach((c) => c._row = rows[+c.dataset.i]);
  }
  updateSaveLabels();
}

$("tabs-filter")?.addEventListener("input", (e) => renderTabs(e.target.value));
$("tabs-all")?.addEventListener("click", () => { $("tabs-list")?.querySelectorAll("input").forEach((c) => c.checked = true); updateSaveLabels(); });
$("tabs-none")?.addEventListener("click", () => { $("tabs-list")?.querySelectorAll("input").forEach((c) => c.checked = false); updateSaveLabels(); });
$("tabs-list")?.addEventListener("change", updateSaveLabels);
$("hist-list")?.addEventListener("change", updateSaveLabels);

$("tabs-grant-quiet")?.addEventListener("click", () =>
  handleGrantTabsClick($("tabs-list"), { quiet: true })
);

$("scope-win")?.addEventListener("click", async () => {
  scope = "win";
  if (!(await hasTabsPermission())) {
    const granted = await requestTabsPermission();
    if (granted) await storageRemove("local", [TABS_BANNER_DISMISSED_KEY]);
  }
  loadTabs();
});

$("scope-all")?.addEventListener("click", async () => {
  scope = "all";
  if (!(await hasTabsPermission())) {
    const granted = await requestTabsPermission();
    if (granted) await storageRemove("local", [TABS_BANNER_DISMISSED_KEY]);
  }
  loadTabs();
});

function markSaved(listId, okUrls) {
  const ok = new Set(okUrls);
  const el = $(listId);
  if (!el) return;
  [...el.querySelectorAll("input")].forEach((c) => {
    if (c._row && ok.has(c._row.url)) {
      const label = c.closest("label");
      if (label && !label.querySelector(".saved-tick")) {
        const s = document.createElement("span");
        s.className = "saved-tick";
        s.textContent = " \u2713";
        s.style.color = "var(--brand-accent, #2563eb)";
        label.querySelector(".t")?.appendChild(s);
      }
    }
  });
}

async function saveQueuedItem(item) {
  if (!isOnlineStatus()) {
    const offlineErr = new Error("Offline");
    offlineErr.isNetworkError = true;
    throw offlineErr;
  }
  const expectedAccountId =
    typeof item?.accountId === "string" && item.accountId.trim()
      ? item.accountId.trim()
      : null;
  const auth = await getAuth();
  if (auth.mode === "none") {
    if (expectedAccountId) {
      throw createAccountMismatchError();
    }
    const err = new Error("Sign in or configure settings in the extension popup first.");
    err.status = 401;
    throw err;
  }
  if (expectedAccountId && auth.accountId !== expectedAccountId) {
    throw createAccountMismatchError();
  }
  const storageArea = globalThis.browser?.storage?.local ?? globalThis.chrome?.storage?.local ?? null;
  if (auth.mode === "oauth") {
    return saveViaMcp(
      auth.server,
      auth.oauth || auth.token,
      item.url,
      item.tags || [],
      fetch,
      storageArea,
      undefined,
      expectedAccountId ? { expectedAccountId } : undefined
    );
  }
  if (expectedAccountId) {
    await verifyExpectedAccount(storageArea, expectedAccountId);
  }
  return saveOne(auth.server, auth.token, item.url, item.tags || []);
}

function clearSidepanelErrorKind(errEl) {
  if (!errEl) return;
  if (typeof errEl.removeAttribute === "function") {
    errEl.removeAttribute("data-error-kind");
  } else if (errEl.dataset) {
    delete errEl.dataset.errorKind;
  }
}

function hideSidepanelUpgradeLink(errEl) {
  if (!errEl || typeof errEl.querySelector !== "function") return;
  const link = errEl.querySelector(".upgrade-link");
  if (link) {
    link.href = "#";
    if (link.style) link.style.display = "none";
    link.remove?.();
  }
}

function clearSidepanelError(errEl) {
  clearSidepanelErrorKind(errEl);
  hideSidepanelUpgradeLink(errEl);
  clearMessage(errEl);
}

function renderSidepanelError(errEl, text, { errorKind = "", server = "" } = {}) {
  if (!errEl) return;
  hideSidepanelUpgradeLink(errEl);
  if (text && (errorKind === "plan_limit" || errorKind === "insufficient_scope")) {
    if (typeof errEl.setAttribute === "function") {
      errEl.setAttribute("data-error-kind", errorKind);
    } else if (errEl.dataset) {
      errEl.dataset.errorKind = errorKind;
    }
  } else {
    clearSidepanelErrorKind(errEl);
  }
  setMessage(errEl, text, {
    className: "err",
    dismissible: true,
    onDismiss: () => {
      clearSidepanelErrorKind(errEl);
      hideSidepanelUpgradeLink(errEl);
    },
  });
  if (
    text &&
    errorKind === "plan_limit" &&
    typeof document !== "undefined" &&
    typeof document.createElement === "function" &&
    typeof errEl.appendChild === "function"
  ) {
    const billingHref = buildBillingUrl(server);
    if (billingHref) {
      const upgradeLink = document.createElement("a");
      upgradeLink.href = billingHref;
      upgradeLink.className = "status-link upgrade-link";
      upgradeLink.setAttribute?.("target", "_blank");
      upgradeLink.setAttribute?.("rel", "noopener noreferrer");
      upgradeLink.target = "_blank";
      upgradeLink.rel = "noopener noreferrer";
      upgradeLink.textContent = "Upgrade";
      upgradeLink.style.display = "inline-flex";
      upgradeLink.addEventListener("click", (e) => {
        const dest = buildBillingUrl(server);
        if (!dest) return;
        if (typeof chrome !== "undefined" && chrome.tabs?.create) {
          e?.preventDefault?.();
          chrome.tabs.create({ url: dest });
        }
      });
      const dismissBtn =
        typeof errEl.querySelector === "function" ? errEl.querySelector(".msg-dismiss") : null;
      if (dismissBtn && typeof errEl.insertBefore === "function") {
        errEl.insertBefore(upgradeLink, dismissBtn);
      } else {
        errEl.appendChild(upgradeLink);
      }
    }
  }
}

let lastAccountId = null;
let queueNoticeDismissed = false;

function renderQueueStatus(items) {
  const el = $("queue-status");
  if (!el) return;
  const count = lastAccountId && Array.isArray(items) ? items.length : 0;
  if (count === 0) {
    queueNoticeDismissed = false;
    clearMessage(el);
    return;
  }
  if (queueNoticeDismissed) return;
  setMessage(el, formatQueueWaitingText(count), {
    className: "prog queue-status",
    dismissible: true,
    onDismiss: () => {
      queueNoticeDismissed = true;
    },
  });
}

function clearAccountUiState() {
  clearMessage($("tabs-prog"));
  clearSidepanelError($("tabs-err"));
  clearMessage($("hist-prog"));
  clearSidepanelError($("hist-err"));
  const sList = $("s-list");
  if (sList) sList.innerHTML = "";
  const sQ = $("s-q");
  if (sQ) sQ.value = "";
  for (const listId of ["tabs-list", "hist-list"]) {
    const listEl = $(listId);
    if (listEl && typeof listEl.querySelectorAll === "function") {
      listEl.querySelectorAll(".saved-tick").forEach((el) => el.remove?.());
    }
  }
  renderQueueStatus([]);
}

const offlineQueue = createOfflineQueue({
  storage: () => globalThis.browser?.storage?.local ?? globalThis.chrome?.storage?.local,
  getAccountId: () => getCurrentAccountId(),
  isOnline: () => isOnlineStatus(),
  now: () => Date.now(),
  setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn: (id) => clearTimeout(id),
  save: saveQueuedItem,
  onQueueChange: (items) => {
    renderQueueStatus(items);
  },
  onItemSaved: (item) => {
    markSaved("tabs-list", [item.url]);
    markSaved("hist-list", [item.url]);
  },
  onAuthError: () => {
    clearAuthOnUnauthorized().catch(() => {});
  },
  onNonRetryableError: async (err, _item, errMsg) => {
    const isPlanLimit = isPlanLimitError(err);
    const errorKind = isPlanLimit
      ? "plan_limit"
      : isInsufficientScopeError(err)
        ? "insufficient_scope"
        : "";
    const auth = isPlanLimit ? await getAuth() : null;
    renderSidepanelError($("tabs-err"), errMsg, {
      errorKind,
      server: auth?.server,
    });
  },
});

async function runBatchSave({ listId, progId, errId, saveBtnId, tagsId, emptyMsg }) {
  const listEl = $(listId);
  const boxes = listEl ? [...listEl.querySelectorAll("input")] : [];
  const checked = boxes.filter((c) => c.checked).map((c) => c._row).filter(Boolean);
  const progEl = $(progId);
  const errEl = $(errId);
  const saveBtn = $(saveBtnId);

  if (!checked.length) {
    setMessage(progEl, emptyMsg, { className: "prog", dismissible: true });
    return;
  }
  if (checked.length > 200 && !confirm(`Save ${checked.length} items?`)) return;

  const auth = await getAuth();
  if (auth.mode === "none") {
    setMessage(progEl, "Sign in or configure settings in the extension popup first.", {
      className: "prog",
      dismissible: true,
    });
    return;
  }

  const batchAccountId = auth.accountId;
  const tagsInput = $(tagsId);
  const tags = tagsInput ? tagsInput.value.split(",").map((t) => t.trim()).filter(Boolean) : [];
  const items = checked.map((r) => ({ url: r.url, title: r.title || "", tags }));

  if (!isOnlineStatus()) {
    await offlineQueue.enqueueMany(items, batchAccountId ? { accountId: batchAccountId } : {});
    clearSidepanelError(errEl);
    if (progEl) {
      progEl.style.color = "";
      setMessage(progEl, MSG_OFFLINE_BATCH, { className: "prog", dismissible: true });
    }
    return;
  }

  if (saveBtn) saveBtn.disabled = true;
  clearSidepanelError(errEl);
  setMessage(progEl, `Saving 0/${items.length}...`, { className: "prog", dismissible: false });

  const storageArea = globalThis.browser?.storage?.local ?? globalThis.chrome?.storage?.local ?? null;
  const saveFn =
    auth.mode === "oauth"
      ? (srv, tok, u, tg) =>
          saveViaMcp(
            srv,
            auth.oauth || tok,
            u,
            tg,
            fetch,
            storageArea,
            undefined,
            batchAccountId ? { expectedAccountId: batchAccountId } : undefined
          )
      : async (srv, tok, u, tg) => {
          if (batchAccountId) {
            await verifyExpectedAccount(storageArea, batchAccountId);
          }
          return saveOne(srv, tok, u, tg);
        };
  const res = await saveMany(auth.server, auth.token, items, {
    saveFn,
    onProgress: (d, t) => {
      setMessage(progEl, `Saving ${d}/${t}...`, { className: "prog", dismissible: false });
    },
  });

  const anyMismatch = res.some((r) => isAccountMismatchError(r.err));
  const latestAccountId = await getCurrentAccountId();
  const hasAuthFailure = res.some((r) => !r.ok && !r.network && isAuthError(r.err || r));
  const switchedToOther = Boolean(
    batchAccountId && latestAccountId && latestAccountId !== batchAccountId
  );
  const signedOutMidBatch = Boolean(
    batchAccountId && !latestAccountId && !hasAuthFailure
  );
  if (anyMismatch || switchedToOther || signedOutMidBatch) {
    updateSaveLabels();
    if (saveBtn) saveBtn.disabled = false;
    return;
  }

  const savedUrls = res.filter((r) => r.ok).map((r) => r.url);
  const networkFails = res.filter((r) => !r.ok && r.network);
  const httpFails = res.filter((r) => !r.ok && !r.network);

  if (networkFails.length > 0) {
    if (batchAccountId && latestAccountId === batchAccountId) {
      await offlineQueue.enqueueMany(
        networkFails.map((f) => ({ url: f.url, title: f.title || "", tags: f.tags || tags })),
        { accountId: batchAccountId }
      );
    }
    if (progEl) {
      progEl.style.color = "";
      setMessage(progEl, MSG_OFFLINE_BATCH, { className: "prog", dismissible: true });
    }
  } else if (progEl) {
    const done = savedUrls.length;
    const msg = done === res.length ? `Saved ${done}/${res.length} \u2713` : `Saved ${done}/${res.length}, ${httpFails.length} failed`;
    progEl.style.color = httpFails.length ? "" : "var(--brand-accent, #2563eb)";
    setMessage(progEl, msg, { className: "prog", dismissible: true });
  }
  if (httpFails.length) {
    if (hasAuthFailure && !switchedToOther) {
      await clearAuthOnUnauthorized({ mode: auth.mode });
    }
    const limitFail = httpFails.find((f) => isPlanLimitError(f.err));
    const scopeFail = httpFails.find((f) => isInsufficientScopeError(f.err));
    const otherFails = httpFails.filter((f) => !isNonRetryableQueueError(f.err));
    const errLines = [];
    if (limitFail) errLines.push(limitFail.error);
    if (scopeFail) errLines.push(scopeFail.error);
    for (const f of otherFails) {
      errLines.push(`${f.url}: ${f.error}`);
    }
    renderSidepanelError(errEl, errLines.join("\n"), {
      errorKind: limitFail ? "plan_limit" : scopeFail ? "insufficient_scope" : "",
      server: auth.server,
    });
  } else {
    clearSidepanelError(errEl);
  }
  markSaved(listId, savedUrls);
  updateSaveLabels();
  if (saveBtn) saveBtn.disabled = false;
}

$("tabs-save")?.addEventListener("click", () =>
  runBatchSave({
    listId: "tabs-list",
    progId: "tabs-prog",
    errId: "tabs-err",
    saveBtnId: "tabs-save",
    tagsId: "tabs-tags",
    emptyMsg: "Select at least one tab first.",
  })
);

loadTabs().catch((e) => {
  const listEl = $("tabs-list");
  if (listEl) renderListDeniedMessage(listEl, String(e.message || e));
  updateSaveLabels();
});
updateSaveLabels();

let tabRefreshTimer = null;
function scheduleTabRefresh() {
  clearTimeout(tabRefreshTimer);
  tabRefreshTimer = setTimeout(() => {
    loadTabs().catch(() => {});
  }, 150);
}
chrome.tabs?.onCreated?.addListener?.(scheduleTabRefresh);
chrome.tabs?.onRemoved?.addListener?.(scheduleTabRefresh);
chrome.tabs?.onUpdated?.addListener?.(scheduleTabRefresh);

$("hist-go")?.addEventListener("click", async () => {
  if (!(await hasHistoryPermission())) {
    const granted = await requestHistoryPermission();
    if (!granted) {
      const listEl = $("hist-list");
      renderListDeniedMessage(listEl, "History permission was denied.");
      return;
    }
  }

  const rangeEl = $("hist-range");
  const maxEl = $("hist-max");
  const qEl = $("hist-q");
  const range = rangeEl ? +rangeEl.value : 604800000;
  const max = maxEl ? +maxEl.value : 500;
  const text = qEl ? qEl.value || "" : "";
  const startTime = range ? Date.now() - range : 0;

  const raw = await chrome.history.search({ text, startTime, maxResults: max });
  const rows = dedupeByUrl(raw.filter((h) => h.url && !isSkippableUrl(h.url))
    .map((h) => ({ url: h.url, title: h.title || h.url })));
  const listEl = $("hist-list");
  if (listEl) {
    listEl.innerHTML = rows.map((r, i) =>
      `<label class="item"><input type="checkbox" data-i="${i}" checked><span><span class="t">${esc(r.title)}</span><br><span class="u">${esc(r.url)}</span></span></label>`).join("");
    listEl.querySelectorAll("input").forEach((c) => c._row = rows[+c.dataset.i]);
    if (!rows.length) listEl.innerHTML = `<div class="item">No history in range.</div>`;
  }
  updateSaveLabels();
});

$("hist-save")?.addEventListener("click", () =>
  runBatchSave({
    listId: "hist-list",
    progId: "hist-prog",
    errId: "hist-err",
    saveBtnId: "hist-save",
    tagsId: "hist-tags",
    emptyMsg: "Select at least one item first.",
  })
);

async function runSearch() {
  const auth = await getAuth();
  const qEl = $("s-q");
  const listEl = $("s-list");
  const q = qEl ? qEl.value.trim() : "";

  if (!q) {
    if (listEl) listEl.innerHTML = `<div class="item">Type a query first, then press Go or Enter.</div>`;
    return;
  }
  if (auth.mode === "none") {
    renderListDeniedMessage(listEl, "Sign in or configure settings in extension popup first.");
    return;
  }
  if (!isOnlineStatus()) {
    renderListDeniedMessage(listEl, "You're offline. Search requires a connection.");
    return;
  }

  if (listEl) listEl.innerHTML = `<div class="item">Searching...</div>`;
  try {
    let arr = [];
    if (auth.mode === "oauth") {
      const storageArea = globalThis.browser?.storage?.local ?? globalThis.chrome?.storage?.local;
      const res = await searchViaMcp(
        auth.server,
        auth.oauth,
        q,
        20,
        fetch,
        storageArea,
        auth.accountId ? { expectedAccountId: auth.accountId } : undefined
      );
      arr = Array.isArray(res) ? res : res?.items || [];
    } else {
      const items = await searchLib(auth.server, auth.token, q, 20);
      arr = Array.isArray(items) ? items : items?.items || [];
    }

    const latestAccountId = await getCurrentAccountId();
    if (auth.accountId && latestAccountId !== auth.accountId) {
      return;
    }

    if (listEl) {
      listEl.innerHTML = arr.length ? arr.map((it) => {
        const isNote = it.item_type === "note" || (it.url || "").startsWith("urn:note:");
        const rawHref = isNote ? `${auth.server}/items/${encodeURIComponent(it.id)}` : it.url;
        const href = toSafeHttpHref(rawHref);
        const title = it.title || (isNote ? "Untitled note" : it.url);
        const sub = isNote ? "Personal note" : it.url;
        return `<div class="item"><span><a href="${esc(href)}" target="_blank" rel="noopener">${esc(title)}</a><br><span class="u">${esc(sub)}</span></span></div>`;
      }).join("")
        : `<div class="item">0 results (search may have degraded).</div>`;
    }
  } catch (e) {
    if (isAccountMismatchError(e)) {
      return;
    }
    const latestAccountId = await getCurrentAccountId();
    const switchedToOther = Boolean(
      auth.accountId && latestAccountId && latestAccountId !== auth.accountId
    );
    if (switchedToOther) {
      return;
    }
    if (isAuthError(e)) {
      await clearAuthOnUnauthorized({ mode: auth.mode });
    }
    let msg;
    if (isPlanLimitError(e)) {
      msg = "Search unavailable: your plan limit or trial cap was reached. You're still signed in.";
    } else if (isInsufficientScopeError(e)) {
      msg = "Search unavailable: this sign-in doesn't have permission to search. Sign in again to grant access.";
    } else if (isNetworkError(e, { isOnline: isOnlineStatus() })) {
      msg = "You're offline. Search requires a connection.";
    } else {
      msg = String(e.message || e);
    }
    renderListDeniedMessage(listEl, msg);
  }
}

const panelEventHost =
  typeof window !== "undefined" && typeof window.addEventListener === "function"
    ? window
    : globalThis;
if (typeof panelEventHost?.addEventListener === "function") {
  panelEventHost.addEventListener("online", () => {
    offlineQueue.drain({ resetWake: true, respectBackoff: false }).catch(() => {});
  });
  panelEventHost.addEventListener("unload", () => offlineQueue.clearTimer());
  panelEventHost.addEventListener("pagehide", () => offlineQueue.clearTimer());
}

if (typeof chrome !== "undefined") {
  chrome.storage?.onChanged?.addListener?.((changes, areaName) => {
    if (areaName && areaName !== "local") return;
    if (
      !(QUEUE_STORAGE_KEY in changes) &&
      !("kfmOAuth" in changes) &&
      !("workerUrl" in changes) &&
      !("patToken" in changes) &&
      !(SIGNED_OUT_KEY in changes)
    ) {
      return;
    }
    getCurrentAccountId()
      .then(async (nextAccountId) => {
        if (nextAccountId !== lastAccountId) {
          lastAccountId = nextAccountId;
          offlineQueue.invalidate();
          clearAccountUiState();
          if (nextAccountId && isOnlineStatus()) {
            offlineQueue.drain({ respectBackoff: true }).catch(() => {});
          }
        }
        const items = await offlineQueue.list();
        renderQueueStatus(items);
      })
      .catch(() => {});
  });

  chrome.runtime?.onMessage?.addListener?.((msg) => {
    if (msg?.type === "kfm-signout") {
      lastAccountId = null;
      offlineQueue.invalidate();
      clearAccountUiState();
    }
  });
}

getCurrentAccountId()
  .then(async (acctId) => {
    lastAccountId = acctId;
    const items = await offlineQueue.list();
    renderQueueStatus(items);
    if (isOnlineStatus()) {
      offlineQueue.drain({ respectBackoff: true }).catch(() => {});
    }
  })
  .catch(() => {});

$("s-go")?.addEventListener("click", runSearch);
$("s-q")?.addEventListener("keydown", (e) => { if (e.key === "Enter") runSearch(); });
$("hist-q")?.addEventListener("keydown", (e) => { if (e.key === "Enter") $("hist-go")?.click(); });
$("tabs-filter")?.addEventListener("keydown", (e) => { if (e.key === "Enter") e.preventDefault(); });

if (typeof window !== "undefined" && (window.LanguageModel || window.ai?.canCreateTextSession)) {
  const b = document.createElement("button");
  b.textContent = "Suggest tags (on-device)";
  b.className = "btn";
  b.style.background = "#334155";
  b.addEventListener("click", async () => {
    try {
      const titles = tabRows.slice(0, 5).map((r) => r.title).join("; ");
      let out = "";
      if (window.LanguageModel) {
        const s = await window.LanguageModel.create({
          expectedInputs: [{ type: "text", languages: ["en"] }],
          expectedOutputs: [{ type: "text", languages: ["en"] }],
        });
        out = await s.prompt(`Suggest 5 comma-separated lowercase tags for these tabs: ${titles}`);
      } else {
        const s = await window.ai.createTextSession();
        out = await s.prompt(`Suggest tags: ${titles}`);
      }
      const tagsEl = $("tabs-tags");
      if (tagsEl) {
        tagsEl.value = out.split(/[,\n]/).map((t) => t.trim().toLowerCase()).filter(Boolean).slice(0, 8).join(", ");
      }
    } catch (e) {
      renderSidepanelError($("tabs-err"), `On-device AI unavailable: ${e.message}`);
    }
  });
  $("tab-tabs")?.appendChild(b);
}
