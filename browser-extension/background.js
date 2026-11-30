// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

// Service worker: context menus -> single save + notification via chrome.notifications? No
// notifications perm requested; use badge text + last-result in storage for popup/panel to show.
const HTTP_PATTERNS = ["http://*/*", "https://*/*"];
let badgeTimer = null;

function isHttpUrl(url) {
  return /^https?:\/\//i.test(url || "");
}

function parseApiError(status, text) {
  let detail = "";
  const raw = (text || "").trim();
  if (raw) {
    try {
      const data = JSON.parse(raw);
      if (typeof data?.detail === "string") {
        detail = data.detail;
      } else if (Array.isArray(data?.detail)) {
        detail = data.detail
          .map((d) => (typeof d?.msg === "string" ? d.msg : JSON.stringify(d)))
          .filter(Boolean)
          .join("; ");
      }
    } catch {
      detail = raw.slice(0, 200);
    }
  }
  return detail ? `Error ${status}: ${detail}` : `Error ${status}`;
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({
    id: "kfm-save-page",
    title: "Save page to Keepfor.me",
    contexts: ["page"],
    documentUrlPatterns: HTTP_PATTERNS,
  });
  chrome.contextMenus.create({
    id: "kfm-save-link",
    title: "Save link to Keepfor.me",
    contexts: ["link"],
    targetUrlPatterns: HTTP_PATTERNS,
  });
  drainOfflineQueue();
});

function isNetworkError(err) {
  if (!err) return false;
  const msg = String(err.message || err).toLowerCase();
  return (
    msg.includes("failed to fetch") ||
    msg.includes("networkerror") ||
    msg.includes("network request failed") ||
    msg.includes("load failed") ||
    msg.includes("err_connection") ||
    msg.includes("err_name_not_resolved") ||
    msg.includes("err_internet_disconnected") ||
    (typeof navigator !== "undefined" && !navigator.onLine)
  );
}

async function getOfflineQueue() {
  if (!chrome.storage?.local?.get) return [];
  try {
    const res = await chrome.storage.local.get(["kfmOfflineQueue"]);
    return Array.isArray(res?.kfmOfflineQueue) ? res.kfmOfflineQueue : [];
  } catch {
    return [];
  }
}

async function enqueueOffline(item) {
  if (!chrome.storage?.local?.set) return;
  const queue = await getOfflineQueue();
  const idx = queue.findIndex((x) => x.url === item.url);
  if (idx >= 0) {
    queue[idx] = { ...queue[idx], ...item, at: Date.now() };
  } else {
    queue.push({
      id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      ...item,
      at: Date.now(),
    });
  }
  await chrome.storage.local.set({ kfmOfflineQueue: queue });
}

let isDraining = false;
async function drainOfflineQueue() {
  if (isDraining || !chrome.storage?.local?.get) return;
  isDraining = true;
  try {
    const queue = await getOfflineQueue();
    if (!queue.length) return;
    const remaining = [];
    for (const item of queue) {
      try {
        await saveViaConfig(item.url);
      } catch (err) {
        if (isNetworkError(err)) {
          remaining.push(item);
        } else {
          console.warn("Dropping failed offline item:", item.url, err);
        }
      }
    }
    await chrome.storage.local.set({ kfmOfflineQueue: remaining });
    if (queue.length > remaining.length) {
      setBadge(true);
    }
  } finally {
    isDraining = false;
  }
}

async function saveViaConfig(url) {
  const { workerUrl, patToken } = await chrome.storage.sync.get(["workerUrl", "patToken"]);
  if (!workerUrl || !patToken) throw new Error("Configure Worker URL + PAT first");
  const base = workerUrl.trim().replace(/\/+$/, "");
  const res = await fetch(`${base}/api/save`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${patToken}` },
    body: JSON.stringify({ url, tags: [] }),
  });
  if (!res.ok) throw new Error(parseApiError(res.status, await res.text()));
  return res.json();
}

function setBadge(state) {
  try {
    if (badgeTimer) clearTimeout(badgeTimer);
    const ok = state === true || state === "ok";
    const text = state === "queued" ? "Q" : ok ? "✓" : "!";
    const color = state === "queued" ? "#d97706" : ok ? "#2563eb" : "#dc2626";
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
    badgeTimer = setTimeout(() => {
      badgeTimer = null;
      chrome.action.setBadgeText({ text: "" });
    }, 4000);
  } catch {}
}
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const url = info.menuItemId === "kfm-save-link" ? info.linkUrl : tab?.url;
  if (!url || !isHttpUrl(url)) return;
  try {
    const data = await saveViaConfig(url);
    await chrome.storage.local.set({ kfmLast: { ok: true, url, is_new: data.is_new, at: Date.now() } });
    setBadge(true);
  } catch (e) {
    if (isNetworkError(e)) {
      await enqueueOffline({ url, title: tab?.title || url, tags: [] });
      await chrome.storage.local.set({ kfmLast: { ok: true, queued: true, url, at: Date.now() } });
      setBadge("queued");
    } else {
      await chrome.storage.local.set({ kfmLast: { ok: false, url, error: String(e.message || e), at: Date.now() } });
      setBadge(false);
    }
  }
});

if (typeof addEventListener === "function") {
  addEventListener("online", () => {
    drainOfflineQueue();
  });
}
if (chrome.runtime?.onStartup?.addListener) {
  chrome.runtime.onStartup.addListener(() => {
    drainOfflineQueue();
  });
}

// Allow popup/panel "open side panel" button.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "kfm-open-panel") {
    (async () => {
      try {
        const win = sender?.tab?.windowId ?? (await chrome.windows.getCurrent()).id;
        await chrome.sidePanel.open({ windowId: win });
        sendResponse({ ok: true });
      } catch (e) {
        sendResponse({ ok: false, error: String(e.message || e) });
      }
    })();
    return true;
  }
});
