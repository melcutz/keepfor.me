// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

function isSkippableUrl(url) {
  return /^(chrome|edge|about|chrome-extension|moz-extension|brave|opera|file|view-source|data|javascript|blob):/i.test(
    url || ""
  );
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

function getOfflineQueue(cb) {
  if (!chrome.storage?.local?.get) {
    if (cb) cb([]);
    return;
  }
  chrome.storage.local.get(["kfmOfflineQueue"], (res) => {
    const list = Array.isArray(res?.kfmOfflineQueue) ? res.kfmOfflineQueue : [];
    cb(list);
  });
}

function setOfflineQueue(list, cb) {
  if (!chrome.storage?.local?.set) {
    if (cb) cb();
    return;
  }
  chrome.storage.local.set({ kfmOfflineQueue: list }, () => {
    if (cb) cb();
  });
}

function enqueueOffline(item, cb) {
  getOfflineQueue((list) => {
    const idx = list.findIndex((x) => x.url === item.url);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...item, at: Date.now() };
    } else {
      list.push({
        id: `q_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        ...item,
        at: Date.now(),
      });
    }
    setOfflineQueue(list, cb);
  });
}

function removeOfflineItem(id, cb) {
  getOfflineQueue((list) => {
    const updated = list.filter((x) => x.id !== id && x.url !== id);
    setOfflineQueue(updated, () => {
      renderPendingQueue();
      if (cb) cb();
    });
  });
}

function renderPendingQueue() {
  const container = document.getElementById("pending-queue");
  const countEl = document.getElementById("pending-count");
  const listEl = document.getElementById("pending-list");
  if (!container || !listEl) return;

  getOfflineQueue((list) => {
    if (!list.length) {
      container.style.display = "none";
      if (countEl) countEl.textContent = "0";
      listEl.innerHTML = "";
      return;
    }
    container.style.display = "block";
    if (countEl) countEl.textContent = String(list.length);
    listEl.innerHTML = "";
    list.forEach((item) => {
      const itemEl = document.createElement("div");
      itemEl.className = "pending-item";

      const titleSpan = document.createElement("span");
      titleSpan.className = "pending-title";
      titleSpan.textContent = item.title || item.url;
      titleSpan.title = item.url;
      itemEl.appendChild(titleSpan);

      const cancelBtn = document.createElement("button");
      cancelBtn.className = "pending-cancel";
      cancelBtn.textContent = "Cancel";
      cancelBtn.title = "Cancel pending save";
      cancelBtn.addEventListener("click", () => {
        removeOfflineItem(item.id || item.url);
      });
      itemEl.appendChild(cancelBtn);

      listEl.appendChild(itemEl);
    });
  });
}

let isDraining = false;
async function retryQueue() {
  if (isDraining) return;
  isDraining = true;
  const retryBtn = document.getElementById("retry-queue-btn");
  if (retryBtn) retryBtn.disabled = true;

  chrome.storage.sync.get(["workerUrl", "patToken"], async (cfg) => {
    if (!cfg.workerUrl || !cfg.patToken) {
      isDraining = false;
      if (retryBtn) retryBtn.disabled = false;
      return;
    }
    const base = cfg.workerUrl.trim().replace(/\/+$/, "");
    getOfflineQueue(async (list) => {
      if (!list.length) {
        isDraining = false;
        if (retryBtn) retryBtn.disabled = false;
        return;
      }
      const remaining = [];
      for (const item of list) {
        try {
          const res = await fetch(`${base}/api/save`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${cfg.patToken}`,
            },
            body: JSON.stringify({
              url: item.url,
              title: item.title || undefined,
              tags: item.tags || [],
            }),
          });
          if (!res.ok) {
            const err = new Error(parseApiError(res.status, await res.text()));
            if (isNetworkError(err)) {
              remaining.push(item);
            }
          }
        } catch (err) {
          if (isNetworkError(err)) {
            remaining.push(item);
          }
        }
      }
      setOfflineQueue(remaining, () => {
        isDraining = false;
        if (retryBtn) retryBtn.disabled = false;
        renderPendingQueue();
      });
    });
  });
}

document.addEventListener("DOMContentLoaded", async () => {
  const mainView = document.getElementById("main-view");
  const configView = document.getElementById("config-view");
  const toggleConfig = document.getElementById("toggle-config");
  const closeConfig = document.getElementById("close-config");

  const urlInput = document.getElementById("url-input");
  const titleInput = document.getElementById("title-input");
  const tagsInput = document.getElementById("tags-input");
  const saveBtn = document.getElementById("save-btn");
  const statusDiv = document.getElementById("status");

  const workerUrlInput = document.getElementById("worker-url");
  const patTokenInput = document.getElementById("pat-token");
  const saveConfigBtn = document.getElementById("save-config-btn");
  const configStatus = document.getElementById("config-status");

  // Load active tab info
  chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs && tabs[0]) {
      const tabUrl = tabs[0].url || "";
      urlInput.value = tabUrl;
      titleInput.value = tabs[0].title || "";
      if (isSkippableUrl(tabUrl)) {
        saveBtn.disabled = true;
        statusDiv.textContent = "Cannot save this browser page";
        statusDiv.className = "status error";
      }
    }
  });

  // Load saved config
  chrome.storage.sync.get(["workerUrl", "patToken"], (res) => {
    if (res.workerUrl) workerUrlInput.value = res.workerUrl;
    if (res.patToken) patTokenInput.value = res.patToken;
    if (!res.workerUrl || !res.patToken) {
      showConfig();
      configStatus.textContent = "Please configure your Worker URL and PAT first.";
      configStatus.className = "status error";
    }
  });

  function showConfig() {
    mainView.classList.add("hidden");
    configView.classList.add("active");
  }

  function showMain() {
    configView.classList.remove("active");
    mainView.classList.remove("hidden");
  }

  toggleConfig.addEventListener("click", (e) => { e.preventDefault(); showConfig(); });
  closeConfig.addEventListener("click", (e) => { e.preventDefault(); showMain(); });

  saveConfigBtn.addEventListener("click", async () => {
    const rawUrl = workerUrlInput.value.trim().replace(/\/+$/, "");
    const patToken = patTokenInput.value.trim();
    if (!rawUrl || !patToken) {
      configStatus.textContent = "Enter both Worker URL and PAT.";
      configStatus.className = "status error";
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      configStatus.textContent = "Enter a valid http(s) Worker URL.";
      configStatus.className = "status error";
      return;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      configStatus.textContent = "Enter a valid http(s) Worker URL.";
      configStatus.className = "status error";
      return;
    }
    const workerUrl = rawUrl;

    if (chrome.permissions?.request) {
      const granted = await chrome.permissions.request({ origins: [`${parsedUrl.origin}/*`] });
      if (granted === false) {
        configStatus.textContent = "Permission denied for this host.";
        configStatus.className = "status error";
        return;
      }
    }

    configStatus.textContent = "Checking connection…";
    configStatus.className = "status";
    let isReadOnly = false;
    try {
      const r = await fetch(`${workerUrl}/api/items?limit=1`, {
        headers: { Authorization: `Bearer ${patToken}` },
      });
      if (!r.ok) throw new Error(parseApiError(r.status, await r.text()));

      const probe = await fetch(`${workerUrl}/api/save`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${patToken}`,
        },
        body: JSON.stringify({ url: "" }),
      });
      if (probe.status === 403) {
        isReadOnly = true;
      }
    } catch (e) {
      configStatus.textContent = `Connection failed: ${e.message}`;
      configStatus.className = "status error";
      return;
    }
    chrome.storage.sync.set({ workerUrl, patToken }, () => {
      if (isReadOnly) {
        configStatus.textContent =
          "Settings saved, but this PAT is read-only (saving disabled, search works).";
        configStatus.className = "status error";
        return;
      }
      configStatus.textContent = "Settings saved! ✓";
      configStatus.className = "status success";
      setTimeout(showMain, 800);
    });
  });

  saveBtn.addEventListener("click", async () => {
    statusDiv.textContent = "Saving...";
    statusDiv.className = "status";
    saveBtn.disabled = true;

    chrome.storage.sync.get(["workerUrl", "patToken"], async (res) => {
      if (!res.workerUrl || !res.patToken) {
        statusDiv.textContent = "Configure settings first!";
        statusDiv.className = "status error";
        saveBtn.disabled = false;
        return;
      }

      const tags = tagsInput.value.split(",").map(t => t.trim()).filter(Boolean);
      const title = titleInput.value.trim();
      const payload = {
        url: urlInput.value.trim(),
        title: title || undefined,
        tags: tags
      };

      try {
        const base = res.workerUrl.trim().replace(/\/+$/, "");
        const response = await fetch(`${base}/api/save`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${res.patToken}`
          },
          body: JSON.stringify(payload)
        });

        if (!response.ok) {
          throw new Error(parseApiError(response.status, await response.text()));
        }

        const data = await response.json();
        statusDiv.textContent = data.is_new ? "Saved & Queued!" : "Updated tags!";
        statusDiv.className = "status success";
        if (!data.is_new) {
          const dupe = document.getElementById("dupe");
          if (dupe) dupe.textContent = "Already in library: open it from the library link above.";
        }
        setTimeout(() => window.close(), 2500);
      } catch (err) {
        if (isNetworkError(err)) {
          enqueueOffline(payload, () => {
            statusDiv.textContent = "Saved offline! Queued to sync when back online.";
            statusDiv.className = "status queued";
            renderPendingQueue();
            setTimeout(() => window.close(), 3000);
          });
        } else {
          statusDiv.textContent = err.message;
          statusDiv.className = "status error";
        }
      } finally {
        saveBtn.disabled = false;
      }
    });
  });

  // Library link + panel launcher.
  document.getElementById("open-library").addEventListener("click", (e) => {
    e.preventDefault();
    chrome.storage.sync.get(["workerUrl"], (res) => {
      const base = (res.workerUrl || "https://app.keepfor.me").trim().replace(/\/+$/, "");
      chrome.tabs.create({ url: base });
    });
  });
  document.getElementById("open-panel").addEventListener("click", async (e) => {
    e.preventDefault();
    try { await chrome.sidePanel.open({ windowId: chrome.windows.WINDOW_ID_CURRENT }); }
    catch { chrome.runtime.sendMessage({ type: "kfm-open-panel" }); }
  });

  renderPendingQueue();
  retryQueue();

  const retryBtn = document.getElementById("retry-queue-btn");
  if (retryBtn) {
    retryBtn.addEventListener("click", (e) => {
      e.preventDefault();
      retryQueue();
    });
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("online", () => {
      retryQueue();
    });
  }

  // Surface context-menu result stored by background.js.
  if (chrome.storage?.local?.get) {
    chrome.storage.local.get(["kfmLast"], (r) => {
      const last = r && r.kfmLast;
      if (last && Date.now() - last.at < 60000) {
        if (last.queued) {
          statusDiv.textContent = "Saved offline! Queued to sync when back online.";
          statusDiv.className = "status queued";
        } else if (last.ok) {
          statusDiv.textContent = last.is_new === false ? "Updated tags!" : "Saved & Queued!";
          statusDiv.className = "status success";
        } else {
          statusDiv.textContent = last.error || "Save failed";
          statusDiv.className = "status error";
        }
      }
    });
  }
});
