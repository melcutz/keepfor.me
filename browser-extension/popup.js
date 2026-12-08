// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

const DEFAULT_SERVER = "https://app.keepfor.me";

function normBase(u) {
  return (u || "").trim().replace(/\/+$/, "");
}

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

function isDraftFresh(draft) {
  return !!(
    draft &&
    typeof draft.createdAt === "number" &&
    Number.isFinite(draft.createdAt) &&
    Date.now() - draft.createdAt < 300000
  );
}

function generateAttemptId() {
  return "att_" + Date.now() + "_" + Math.random().toString(36).slice(2, 8);
}

if (typeof globalThis !== "undefined") {
  globalThis.isDraftFresh = isDraftFresh;
  globalThis.generateAttemptId = generateAttemptId;
}

function parseMcpResult(payload) {
  let data = payload;
  if (typeof data === "string") {
    const trimmed = data.trim();
    if (trimmed.startsWith("data:") || trimmed.includes("\ndata:")) {
      const lines = trimmed.split("\n");
      let dataLine = "";
      for (const line of lines) {
        if (line.startsWith("data:")) {
          dataLine = line.slice(5).trim();
        }
      }
      data = JSON.parse(dataLine || trimmed);
    } else {
      data = JSON.parse(trimmed);
    }
  }

  if (data?.error) {
    const code = data.error.code;
    const msg = data.error.message || `RPC Error ${code}`;
    if (code === -32001 || code === 401) {
      const err = new Error("Signed out, sign in again");
      err.status = 401;
      throw err;
    }
    const err = new Error(msg);
    err.code = code;
    throw err;
  }

  const result = data?.result ?? data;
  if (Array.isArray(result?.content)) {
    const textEntry = result.content.find((c) => c?.type === "text" && c?.text);
    if (textEntry) {
      try {
        const item = JSON.parse(textEntry.text);
        return {
          id: item.id || "",
          url: item.url || "",
          status: item.status || "queued",
          is_new: item.is_new ?? false,
          message: item.message || "",
        };
      } catch {
        return { id: "", url: "", status: "queued", is_new: false, message: textEntry.text };
      }
    }
  }

  return {
    id: result?.id || "",
    url: result?.url || "",
    status: result?.status || "queued",
    is_new: result?.is_new ?? false,
    message: result?.message || "",
  };
}

const inFlightRefreshes = new Map();

async function refreshToken({ server, clientId, refreshToken: rToken }) {
  const base = normBase(server || DEFAULT_SERVER);
  const flightKey = `${base}:${clientId}:${rToken}`;
  if (inFlightRefreshes.has(flightKey)) {
    return inFlightRefreshes.get(flightKey);
  }
  const promise = (async () => {
    try {
      const params = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: rToken,
      });
      const res = await fetch(`${base}/oauth/token`, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });
      if (!res.ok) {
        const err = new Error(`Token refresh failed (${res.status})`);
        err.status = res.status;
        throw err;
      }
      return await res.json();
    } finally {
      inFlightRefreshes.delete(flightKey);
    }
  })();
  inFlightRefreshes.set(flightKey, promise);
  return promise;
}

async function callMcpSaveUrl(base, token, url, tags) {
  const res = await fetch(`${base}/api/mcp`, {
    method: "POST",
    credentials: "omit",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: {
        name: "save_url",
        arguments: { url, tags },
      },
    }),
  });

  if (res.status === 401) {
    const err = new Error("Signed out, sign in again");
    err.status = 401;
    throw err;
  }

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    const err = new Error(`Error ${res.status}: ${raw || res.statusText}`);
    err.status = res.status;
    throw err;
  }

  const text = await res.text();
  return parseMcpResult(text);
}

async function saveViaMcp(server, tokenOrAuth, url, tags) {
  const base = normBase(server || tokenOrAuth?.server || DEFAULT_SERVER);
  const authObj =
    typeof tokenOrAuth === "object" && tokenOrAuth !== null ? { ...tokenOrAuth } : null;
  let token = authObj ? authObj.accessToken || "" : String(tokenOrAuth || "");

  if (authObj?.refreshToken && authObj.expiresAt && Date.now() >= authObj.expiresAt - 60000) {
    try {
      const refreshed = await refreshToken({
        server: base,
        clientId: authObj.clientId || "",
        refreshToken: authObj.refreshToken,
      });
      authObj.accessToken = refreshed.access_token;
      if (refreshed.refresh_token) authObj.refreshToken = refreshed.refresh_token;
      if (refreshed.expires_in) authObj.expiresAt = Date.now() + refreshed.expires_in * 1000;
      token = authObj.accessToken;
      chrome.storage?.local?.set?.({ kfmOAuth: authObj });
    } catch {
      // Fall through and try with existing access token
    }
  }

  try {
    return await callMcpSaveUrl(base, token, url, tags);
  } catch (err) {
    if (err.status === 401 && authObj?.refreshToken) {
      try {
        const refreshed = await refreshToken({
          server: base,
          clientId: authObj.clientId || "",
          refreshToken: authObj.refreshToken,
        });
        authObj.accessToken = refreshed.access_token;
        if (refreshed.refresh_token) authObj.refreshToken = refreshed.refresh_token;
        if (refreshed.expires_in) authObj.expiresAt = Date.now() + refreshed.expires_in * 1000;
        token = authObj.accessToken;
        chrome.storage?.local?.set?.({ kfmOAuth: authObj });
      } catch {
        chrome.storage?.local?.remove?.(["kfmOAuth"]);
        const signinErr = new Error("Signed out, sign in again");
        signinErr.status = 401;
        throw signinErr;
      }
      try {
        return await callMcpSaveUrl(base, token, url, tags);
      } catch (retryErr) {
        if (retryErr.status === 401) {
          chrome.storage?.local?.remove?.(["kfmOAuth"]);
        }
        throw retryErr;
      }
    }
    throw err;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const signinView = document.getElementById("signin-view");
  const mainView = document.getElementById("main-view");
  const configView = document.getElementById("config-view");
  const signinBtn = document.getElementById("signin-btn");
  const signinStatus = document.getElementById("signin-status");
  const signinSelfHosted = document.getElementById("signin-self-hosted");
  const signoutBtn = document.getElementById("signout-btn");
  const userDisplay = document.getElementById("user-display");
  const authErrorBanner = document.getElementById("auth-error-banner");
  const authErrorMsg = document.getElementById("auth-error-msg");
  const authErrorRetry = document.getElementById("auth-error-retry");
  const toggleConfig = document.getElementById("toggle-config");
  const closeConfig = document.getElementById("close-config");

  const urlInput = document.getElementById("url-input");
  const titleFieldGroup = document.getElementById("title-field-group");
  const titleInput = document.getElementById("title-input");
  const tagsInput = document.getElementById("tags-input");
  const saveBtn = document.getElementById("save-btn");
  const statusDiv = document.getElementById("status");
  const retryActions = document.getElementById("retry-actions");
  const retryBtn = document.getElementById("retry-btn");
  const reauthBtn = document.getElementById("reauth-btn");

  const workerUrlInput = document.getElementById("worker-url");
  const patTokenInput = document.getElementById("pat-token");
  const saveConfigBtn = document.getElementById("save-config-btn");
  const configStatus = document.getElementById("config-status");
  const configOauthLink = document.getElementById("config-oauth-link");
  const openLibraryBtn = document.getElementById("open-library");
  const openPanelBtn = document.getElementById("open-panel");

  let currentAuthMode = "none";
  let activeServer = DEFAULT_SERVER;
  let activeAttemptId = null;

  if (openPanelBtn && !chrome.sidePanel?.open) {
    openPanelBtn.style.display = "none";
  }

  function showSignin() {
    mainView?.classList.add("hidden");
    configView?.classList.remove("active");
    signinView?.classList.add("active");
  }

  function showMain() {
    signinView?.classList.remove("active");
    configView?.classList.remove("active");
    mainView?.classList.remove("hidden");
  }

  function showConfig() {
    mainView?.classList.add("hidden");
    signinView?.classList.remove("active");
    configView?.classList.add("active");
  }

  chrome.tabs?.query({ active: true, currentWindow: true }, (tabs) => {
    if (tabs && tabs[0]) {
      const tabUrl = tabs[0].url || "";
      if (urlInput) urlInput.value = tabUrl;
      if (titleInput) titleInput.value = tabs[0].title || "";
      if (isSkippableUrl(tabUrl)) {
        if (saveBtn) saveBtn.disabled = true;
        if (statusDiv) {
          statusDiv.textContent = "Cannot save this browser page";
          statusDiv.className = "status error";
        }
      }
    }
  });

  chrome.storage?.local?.get?.(["kfmPendingSave"], (res) => {
    const draft = res?.kfmPendingSave;
    if (draft) {
      if (isDraftFresh(draft)) {
        if (draft.url && urlInput && !urlInput.value) urlInput.value = draft.url;
        if (draft.tags && tagsInput && !tagsInput.value) tagsInput.value = draft.tags;
        if (draft.title && titleInput && !titleInput.value) titleInput.value = draft.title;
      } else {
        chrome.storage?.local?.remove?.(["kfmPendingSave"]);
      }
    }
  });

  function applyAuthState(mode, user, server) {
    currentAuthMode = mode;
    activeServer = server || DEFAULT_SERVER;
    if (mode === "oauth") {
      if (userDisplay) {
        userDisplay.textContent = user ? `Signed in as ${user}` : "Signed in";
        userDisplay.style.display = "block";
      }
      if (signoutBtn) signoutBtn.style.display = "inline-flex";
      if (titleFieldGroup) titleFieldGroup.style.display = "none";
      showMain();
    } else if (mode === "pat") {
      if (userDisplay) userDisplay.style.display = "none";
      if (signoutBtn) signoutBtn.style.display = "none";
      if (titleFieldGroup) titleFieldGroup.style.display = "block";
      showMain();
    } else {
      if (userDisplay) userDisplay.style.display = "none";
      if (signoutBtn) signoutBtn.style.display = "none";
      if (signinView) showSignin();
      else showConfig();
    }
  }

  // Check storage synchronously via callback
  chrome.storage?.local?.get?.(
    ["kfmOAuth", "kfmPendingSave", "kfmSignInResult", "workerUrl", "patToken"],
    (localRes) => {
      // 1. Check for recent sign-in failure/cancel
      const signInResult = localRes?.kfmSignInResult;
      if (signInResult && !signInResult.ok) {
        // Clear it immediately so it is shown once
        chrome.storage?.local?.remove?.(["kfmSignInResult"]);
        const ageMs = Date.now() - (signInResult.at || 0);
        // Show if not older than 5 minutes (300,000ms)
        if (ageMs < 300000) {
          const errText = signInResult.error || "Sign in failed";
          if (authErrorBanner && authErrorMsg) {
            authErrorMsg.textContent = errText;
            authErrorBanner.style.display = "block";
          }
          if (signinStatus) {
            signinStatus.textContent = errText;
            signinStatus.className = "status error";
          }
        }
      }

      const draft = localRes?.kfmPendingSave;
      if (draft && isDraftFresh(draft)) {
        if (draft.attemptId) {
          activeAttemptId = draft.attemptId;
        }
        if (draft.url && urlInput && !urlInput.value) urlInput.value = draft.url;
        if (draft.tags && tagsInput && !tagsInput.value) tagsInput.value = draft.tags;
        if (draft.title && titleInput && !titleInput.value) titleInput.value = draft.title;
      } else if (draft) {
        chrome.storage?.local?.remove?.(["kfmPendingSave"]);
      }

      const oauth = localRes?.kfmOAuth;
      if (oauth?.accessToken) {
        applyAuthState("oauth", oauth.user, oauth.server);
        if (draft?.autoSave && isDraftFresh(draft)) {
          chrome.storage?.local?.remove?.(["kfmPendingSave"], () => {
            executeSave();
          });
        }
        return;
      }

      // Check local PAT configuration first, fallback to sync
      const workerUrl = localRes?.workerUrl;
      const patToken = localRes?.patToken;
      if (workerUrl && patToken) {
        if (workerUrlInput) workerUrlInput.value = workerUrl;
        if (patTokenInput) patTokenInput.value = patToken;
        applyAuthState("pat", "PAT", workerUrl);
        return;
      }

      chrome.storage?.sync?.get(["workerUrl", "patToken"], (syncRes) => {
        if (syncRes?.workerUrl) {
          if (workerUrlInput) workerUrlInput.value = syncRes.workerUrl;
        }
        if (syncRes?.patToken) {
          if (patTokenInput) patTokenInput.value = syncRes.patToken;
        }

        if (syncRes?.workerUrl && syncRes?.patToken) {
          // Perform one-time migration to local
          chrome.storage?.local?.set?.({
            workerUrl: syncRes.workerUrl,
            patToken: syncRes.patToken,
          });
          chrome.storage?.sync?.remove?.(["workerUrl", "patToken"]);
          applyAuthState("pat", "PAT", syncRes.workerUrl);
        } else {
          applyAuthState("none");
          if (configStatus) {
            configStatus.textContent = "Configure your self-hosted Worker URL and PAT.";
            configStatus.className = "status";
          }
        }
      });
    }
  );

  authErrorRetry?.addEventListener("click", (e) => {
    e.preventDefault();
    if (authErrorBanner) authErrorBanner.style.display = "none";
    showSignin();
    signinBtn?.click();
  });

  signinBtn?.addEventListener("click", async () => {
    if (authErrorBanner) authErrorBanner.style.display = "none";
    signinBtn.disabled = true;
    if (signinStatus) {
      signinStatus.textContent = "Connecting to Keepfor...";
      signinStatus.className = "status";
    }

    const customUrl = workerUrlInput ? normBase(workerUrlInput.value) : "";
    const targetServer = customUrl || activeServer || DEFAULT_SERVER;

    if (targetServer !== DEFAULT_SERVER && chrome.permissions?.request) {
      try {
        const parsed = new URL(targetServer);
        const granted = await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
        if (granted === false) {
          signinBtn.disabled = false;
          if (signinStatus) {
            signinStatus.textContent = "Permission denied for this host.";
            signinStatus.className = "status error";
          }
          return;
        }
      } catch {
        signinBtn.disabled = false;
        if (signinStatus) {
          signinStatus.textContent = "Enter a valid http(s) Worker URL.";
          signinStatus.className = "status error";
        }
        return;
      }
    }

    const currentAttemptId = activeAttemptId || generateAttemptId();
    activeAttemptId = currentAttemptId;

    chrome.storage?.local?.set?.({
      kfmPendingSave: {
        attemptId: currentAttemptId,
        createdAt: Date.now(),
        url: urlInput ? urlInput.value : "",
        title: titleInput ? titleInput.value : "",
        tags: tagsInput ? tagsInput.value : "",
        autoSave: true,
      },
    });

    chrome.runtime?.sendMessage(
      { type: "kfm-signin", server: targetServer, attemptId: currentAttemptId },
      (resp) => {
        signinBtn.disabled = false;
        if (resp?.ok) {
          if (signinStatus) signinStatus.textContent = "";
          applyAuthState("oauth", resp.user, targetServer);
          // Only auto-save if attempt matches and draft is fresh
          chrome.storage?.local?.get?.(["kfmPendingSave"], (res) => {
            const currentDraft = res?.kfmPendingSave;
            if (
              currentDraft &&
              currentDraft.attemptId === currentAttemptId &&
              isDraftFresh(currentDraft)
            ) {
              chrome.storage?.local?.remove?.(["kfmPendingSave"], () => {
                executeSave();
              });
            } else if (currentDraft) {
              chrome.storage?.local?.remove?.(["kfmPendingSave"]);
            }
          });
        } else {
          if (signinStatus) {
            signinStatus.textContent = resp?.error || "Sign in failed";
            signinStatus.className = "status error";
          }
          // Clear draft on failure
          chrome.storage?.local?.remove?.(["kfmPendingSave"]);
        }
        activeAttemptId = null;
      }
    );
  });

  signoutBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    chrome.runtime?.sendMessage({ type: "kfm-signout" }, () => {
      applyAuthState("none");
    });
  });

  configOauthLink?.addEventListener("click", (e) => {
    e.preventDefault();
    if (patTokenInput) patTokenInput.value = "";
    chrome.storage?.local?.set?.({ patToken: "" });
    chrome.storage?.sync?.remove?.(["patToken"]);
    showSignin();
  });

  signinSelfHosted?.addEventListener("click", (e) => {
    e.preventDefault();
    showConfig();
  });

  toggleConfig?.addEventListener("click", (e) => {
    e.preventDefault();
    showConfig();
  });

  closeConfig?.addEventListener("click", (e) => {
    e.preventDefault();
    if (currentAuthMode === "oauth" || currentAuthMode === "pat") {
      showMain();
    } else {
      showSignin();
    }
  });

  saveConfigBtn?.addEventListener("click", async () => {
    const rawUrl = workerUrlInput ? workerUrlInput.value.trim().replace(/\/+$/, "") : "";
    const patToken = patTokenInput ? patTokenInput.value.trim() : "";
    if (!rawUrl || !patToken) {
      if (configStatus) {
        configStatus.textContent = "Enter both Worker URL and PAT.";
        configStatus.className = "status error";
      }
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      if (configStatus) {
        configStatus.textContent = "Enter a valid http(s) Worker URL.";
        configStatus.className = "status error";
      }
      return;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      if (configStatus) {
        configStatus.textContent = "Enter a valid http(s) Worker URL.";
        configStatus.className = "status error";
      }
      return;
    }
    const workerUrl = rawUrl;

    if (chrome.permissions?.request) {
      const granted = await chrome.permissions.request({ origins: [`${parsedUrl.origin}/*`] });
      if (granted === false) {
        if (configStatus) {
          configStatus.textContent = "Permission denied for this host.";
          configStatus.className = "status error";
        }
        return;
      }
    }

    if (configStatus) {
      configStatus.textContent = "Checking connection...";
      configStatus.className = "status";
    }
    let isReadOnly = false;
    try {
      const r = await fetch(`${workerUrl}/api/items?limit=1`, {
        credentials: "omit",
        headers: { Authorization: `Bearer ${patToken}` },
      });
      if (!r.ok) throw new Error(parseApiError(r.status, await r.text()));

      const probe = await fetch(`${workerUrl}/api/save`, {
        method: "POST",
        credentials: "omit",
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
      if (configStatus) {
        configStatus.textContent = `Connection failed: ${e.message}`;
        configStatus.className = "status error";
      }
      return;
    }

    chrome.storage?.local?.set({ workerUrl, patToken }, () => {
      chrome.storage?.sync?.remove?.(["workerUrl", "patToken"]);
      if (isReadOnly) {
        if (configStatus) {
          configStatus.textContent =
            "Settings saved, but this PAT is read-only (saving disabled, search works).";
          configStatus.className = "status error";
        }
        return;
      }
      if (configStatus) {
        configStatus.textContent = "Settings saved!";
        configStatus.className = "status success";
      }
      currentAuthMode = "pat";
      setTimeout(showMain, 600);
    });
  });

  async function executeSave() {
    const rawUrl = urlInput ? urlInput.value.trim() : "";
    if (!rawUrl || isSkippableUrl(rawUrl)) {
      if (statusDiv) {
        statusDiv.textContent = "Cannot save this browser page";
        statusDiv.className = "status error";
      }
      return;
    }

    if (statusDiv) {
      statusDiv.textContent = "Saving...";
      statusDiv.className = "status";
    }
    if (saveBtn) saveBtn.disabled = true;
    if (retryActions) retryActions.classList.remove("active");
    if (retryBtn) retryBtn.style.display = "none";
    if (reauthBtn) reauthBtn.style.display = "none";

    const tags = tagsInput
      ? tagsInput.value
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : [];

    chrome.storage?.local?.get?.(["kfmOAuth"], async (localRes) => {
      const oauth = localRes?.kfmOAuth;
      if (oauth?.accessToken) {
        try {
          const data = await saveViaMcp(oauth.server, oauth, rawUrl, tags);
          if (statusDiv) {
            statusDiv.textContent = data.is_new ? "Saved & Queued!" : "Updated tags!";
            statusDiv.className = "status success";
          }
          if (!data.is_new) {
            const dupe = document.getElementById("dupe");
            if (dupe) dupe.textContent = "Already in library - open it from the library link above.";
          }
          chrome.storage?.local?.remove?.(["kfmPendingSave"]);
          setTimeout(() => window.close(), 2500);
        } catch (err) {
          if (err.status === 401 || err.message === "Signed out, sign in again") {
            if (!activeAttemptId) {
              activeAttemptId = generateAttemptId();
            }
            chrome.storage?.local?.set?.({
              kfmPendingSave: {
                attemptId: activeAttemptId,
                createdAt: Date.now(),
                url: rawUrl,
                title: titleInput ? titleInput.value : "",
                tags: tagsInput ? tagsInput.value : "",
                autoSave: true,
              },
            });
            if (statusDiv) {
              statusDiv.textContent = "Signed out, sign in again";
              statusDiv.className = "status error";
            }
            if (reauthBtn) reauthBtn.style.display = "inline-flex";
            if (retryActions) retryActions.classList.add("active");
          } else {
            if (statusDiv) {
              statusDiv.textContent = err.message || "Save failed";
              statusDiv.className = "status error";
            }
            if (retryBtn) retryBtn.style.display = "inline-flex";
            if (retryActions) retryActions.classList.add("active");
          }
        } finally {
          if (saveBtn) saveBtn.disabled = false;
        }
        return;
      }

      chrome.storage?.local?.get(["workerUrl", "patToken"], async (localPatRes) => {
        let res = localPatRes;
        if (!res?.workerUrl || !res?.patToken) {
          res = await new Promise((resolve) => {
            chrome.storage?.sync?.get(["workerUrl", "patToken"], (syncPatRes) => resolve(syncPatRes || {}));
          });
        }
        if (!res?.workerUrl || !res?.patToken) {
          if (statusDiv) {
            statusDiv.textContent = "Configure settings first!";
            statusDiv.className = "status error";
          }
          if (saveBtn) saveBtn.disabled = false;
          showConfig();
          return;
        }

        const title = titleInput ? titleInput.value.trim() : "";
        const payload = {
          url: rawUrl,
          title: title || undefined,
          tags: tags,
        };

        try {
          const base = res.workerUrl.trim().replace(/\/+$/, "");
          const response = await fetch(`${base}/api/save`, {
            method: "POST",
            credentials: "omit",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${res.patToken}`,
            },
            body: JSON.stringify(payload),
          });

          if (!response.ok) {
            throw new Error(parseApiError(response.status, await response.text()));
          }

          const data = await response.json();
          if (statusDiv) {
            statusDiv.textContent = data.is_new ? "Saved & Queued!" : "Updated tags!";
            statusDiv.className = "status success";
          }
          if (!data.is_new) {
            const dupe = document.getElementById("dupe");
            if (dupe) dupe.textContent = "Already in library - open it from the library link above.";
          }
          chrome.storage?.local?.remove?.(["kfmPendingSave"]);
          setTimeout(() => window.close(), 2500);
        } catch (err) {
          if (statusDiv) {
            statusDiv.textContent = err.message || "Save failed";
            statusDiv.className = "status error";
          }
          if (retryBtn) retryBtn.style.display = "inline-flex";
          if (retryActions) retryActions.classList.add("active");
        } finally {
          if (saveBtn) saveBtn.disabled = false;
        }
      });
    });
  }

  saveBtn?.addEventListener("click", () => {
    executeSave();
  });

  retryBtn?.addEventListener("click", () => {
    executeSave();
  });

  reauthBtn?.addEventListener("click", () => {
    signinBtn?.click();
  });

  openLibraryBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    const dest = activeServer || DEFAULT_SERVER;
    chrome.tabs?.create({ url: dest });
  });

  if (typeof chrome === "undefined" || !chrome.sidePanel) {
    if (openPanelBtn) openPanelBtn.style.display = "none";
  }

  openPanelBtn?.addEventListener("click", async (e) => {
    e.preventDefault();
    try {
      await chrome.sidePanel.open({ windowId: chrome.windows.WINDOW_ID_CURRENT });
    } catch {
      chrome.runtime?.sendMessage({ type: "kfm-open-panel" });
    }
  });

  chrome.storage?.local?.get?.(["kfmLast"], (r) => {
    const last = r && r.kfmLast;
    if (last && Date.now() - last.at < 60000) {
      if (statusDiv) {
        if (last.ok) {
          statusDiv.textContent = last.is_new === false ? "Updated tags!" : "Saved & Queued!";
          statusDiv.className = "status success";
        } else {
          statusDiv.textContent = last.error || "Save failed";
          statusDiv.className = "status error";
          if (retryBtn) retryBtn.style.display = "inline-flex";
          if (retryActions) retryActions.classList.add("active");
        }
      }
    }
  });
});
