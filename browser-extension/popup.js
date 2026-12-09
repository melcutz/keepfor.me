// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import { SIGNED_OUT_KEY, clearAuthOnUnauthorized, clearSignedOutState } from "./lib/auth.js";
import { attachDismiss, clearMessage, setMessage } from "./lib/dismiss.js";
import {
  createOfflineQueue,
  formatQueueWaitingText,
  getFriendlyErrorMessage,
  isNetworkError,
  isOnlineStatus,
  storageGet,
} from "./lib/offline-queue.js";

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
        await clearAuthOnUnauthorized({
          local: chrome.storage?.local,
          sync: chrome.storage?.sync,
          mode: "oauth",
        });
        const signinErr = new Error("Signed out, sign in again");
        signinErr.status = 401;
        throw signinErr;
      }
      try {
        return await callMcpSaveUrl(base, token, url, tags);
      } catch (retryErr) {
        if (retryErr.status === 401) {
          await clearAuthOnUnauthorized({
            local: chrome.storage?.local,
            sync: chrome.storage?.sync,
            mode: "oauth",
          });
        }
        throw retryErr;
      }
    }
    if (err.status === 401) {
      await clearAuthOnUnauthorized({
        local: chrome.storage?.local,
        sync: chrome.storage?.sync,
        mode: "oauth",
      });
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
  const authErrorDismiss = document.getElementById("auth-error-dismiss");
  const toggleConfig = document.getElementById("toggle-config");
  const closeConfig = document.getElementById("close-config");

  const urlInput = document.getElementById("url-input");
  const titleFieldGroup = document.getElementById("title-field-group");
  const titleInput = document.getElementById("title-input");
  const tagsInput = document.getElementById("tags-input");
  const saveBtn = document.getElementById("save-btn");
  const statusDiv = document.getElementById("status");
  let statusOpenLibrary = document.getElementById("status-open-library");
  if (!statusOpenLibrary && statusDiv && typeof statusDiv.appendChild === "function" && typeof document.createElement === "function") {
    statusOpenLibrary = document.createElement("a");
    statusOpenLibrary.id = "status-open-library";
    statusOpenLibrary.href = "#";
    statusOpenLibrary.className = "status-link";
    statusOpenLibrary.textContent = "Open in library";
    statusOpenLibrary.style.display = "none";
    statusDiv.appendChild(statusOpenLibrary);
  }
  const dupeDiv = document.getElementById("dupe");
  const retryActions = document.getElementById("retry-actions");
  const retryBtn = document.getElementById("retry-btn");
  const reauthBtn = document.getElementById("reauth-btn");
  const queueStatusDiv = document.getElementById("queue-status");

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
  let signedOutBy401 = false;
  let showMainTimer = null;
  let queueNoticeDismissed = false;
  let showingOfflineStatus = false;

  const isOnline = () =>
    isOnlineStatus(typeof navigator !== "undefined" ? navigator : undefined);

  if (openPanelBtn && !chrome.sidePanel?.open) {
    openPanelBtn.style.display = "none";
  }

  function hideStatusExtras({ keepReauth = false } = {}) {
    if (statusOpenLibrary?.style) statusOpenLibrary.style.display = "none";
    if (retryBtn) retryBtn.style.display = "none";
    if (!keepReauth) {
      if (retryActions) retryActions.classList.remove("active");
      if (reauthBtn) reauthBtn.style.display = "none";
    }
  }

  function setStatus(
    text,
    {
      className = "status",
      dismissible = true,
      showLibraryLink = false,
      keepReauthOnDismiss = false,
    } = {}
  ) {
    if (statusOpenLibrary?.style) {
      statusOpenLibrary.style.display = showLibraryLink ? "inline-flex" : "none";
    }
    setMessage(statusDiv, text, {
      className,
      dismissible,
      onDismiss: () => {
        showingOfflineStatus = false;
        const keepReauth =
          keepReauthOnDismiss ||
          Boolean(reauthBtn && reauthBtn.style?.display && reauthBtn.style.display !== "none");
        hideStatusExtras({ keepReauth });
        chrome.storage?.local?.remove?.(["kfmLast"]);
      },
    });
  }

  function clearStatus() {
    showingOfflineStatus = false;
    hideStatusExtras();
    clearMessage(statusDiv);
  }

  function renderQueueBanner(items) {
    if (!queueStatusDiv) return;
    const count = Array.isArray(items) ? items.length : 0;
    if (count === 0) {
      queueNoticeDismissed = false;
      clearMessage(queueStatusDiv);
      return;
    }
    if (showingOfflineStatus && count <= 1) {
      clearMessage(queueStatusDiv);
      return;
    }
    if (queueNoticeDismissed) return;
    setMessage(queueStatusDiv, formatQueueWaitingText(count), {
      className: "status queue-status",
      dismissible: true,
      onDismiss: () => {
        queueNoticeDismissed = true;
      },
    });
  }

  async function performSaveRequest({ url, title = "", tags = [] }) {
    if (!isOnline()) {
      const offlineErr = new Error("Offline");
      offlineErr.isNetworkError = true;
      throw offlineErr;
    }

    const oauthRes = await storageGet(chrome.storage?.local, ["kfmOAuth"]);
    const oauth = oauthRes?.kfmOAuth;
    if (oauth?.accessToken) {
      return saveViaMcp(oauth.server, oauth, url, tags);
    }

    const patRes = await storageGet(chrome.storage?.local, ["workerUrl", "patToken"]);
    if (!patRes?.workerUrl || !patRes?.patToken) {
      const cfgErr = new Error("Configure settings first!");
      cfgErr.unconfigured = true;
      throw cfgErr;
    }

    const payload = {
      url,
      title: title || undefined,
      tags: tags,
    };
    const base = patRes.workerUrl.trim().replace(/\/+$/, "");
    const response = await fetch(`${base}/api/save`, {
      method: "POST",
      credentials: "omit",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${patRes.patToken}`,
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const err = new Error(parseApiError(response.status, await response.text()));
      err.status = response.status;
      throw err;
    }

    return response.json();
  }

  const offlineQueue = createOfflineQueue({
    storage: () => chrome.storage?.local,
    isOnline,
    now: () => Date.now(),
    setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn: (id) => clearTimeout(id),
    save: (item) =>
      performSaveRequest({
        url: item.url,
        title: item.title || "",
        tags: item.tags || [],
      }),
    onQueueChange: (items) => {
      renderQueueBanner(items);
    },
    onItemSaved: (_item, data) => {
      showSaveSuccess(data?.is_new ?? true);
    },
    onAuthError: () => {
      markSignedOut({ showStatus: true });
    },
  });

  function refreshQueueAndDrain() {
    offlineQueue
      .list()
      .then((items) => {
        renderQueueBanner(items);
        if (items.length > 0 && isOnline()) {
          return offlineQueue.drain({ respectBackoff: true });
        }
        return null;
      })
      .catch(() => {});
  }

  async function markSignedOut({ saveDraft = false, url = "", showStatus = true, mode } = {}) {
    const prevMode =
      mode ||
      (currentAuthMode === "oauth" || currentAuthMode === "pat" ? currentAuthMode : undefined);
    currentAuthMode = "none";
    signedOutBy401 = true;
    if (userDisplay) {
      userDisplay.textContent = "";
      userDisplay.style.display = "none";
    }
    if (signoutBtn) signoutBtn.style.display = "none";
    if (saveDraft && url) {
      if (!activeAttemptId) {
        activeAttemptId = generateAttemptId();
      }
      chrome.storage?.local?.set?.({
        kfmPendingSave: {
          attemptId: activeAttemptId,
          createdAt: Date.now(),
          url,
          title: titleInput ? titleInput.value : "",
          tags: tagsInput ? tagsInput.value : "",
          autoSave: true,
        },
      });
    }
    if (showStatus) {
      hideStatusExtras();
      setStatus("Signed out, sign in again", {
        className: "status error",
        dismissible: true,
        keepReauthOnDismiss: true,
      });
      if (reauthBtn) reauthBtn.style.display = "inline-flex";
      if (retryActions) retryActions.classList.add("active");
    }
    await clearAuthOnUnauthorized({
      local: chrome.storage?.local,
      sync: chrome.storage?.sync,
      mode: prevMode,
    });
  }

  function hideAuthErrorBanner() {
    if (authErrorBanner) authErrorBanner.style.display = "none";
    if (authErrorMsg) authErrorMsg.textContent = "";
    chrome.storage?.local?.remove?.(["kfmSignInResult"]);
  }

  function showAuthErrorBanner(errText) {
    if (authErrorBanner && authErrorMsg) {
      authErrorMsg.textContent = errText;
      attachDismiss(authErrorBanner, {
        button: authErrorDismiss,
        onDismiss: hideAuthErrorBanner,
      });
      authErrorBanner.style.display = "block";
    }
  }

  function clearShowMainTimer() {
    if (showMainTimer !== null) {
      clearTimeout(showMainTimer);
      showMainTimer = null;
    }
  }

  function showSignin() {
    clearShowMainTimer();
    mainView?.classList.add("hidden");
    configView?.classList.remove("active");
    signinView?.classList.add("active");
  }

  function showMain() {
    clearShowMainTimer();
    signinView?.classList.remove("active");
    configView?.classList.remove("active");
    mainView?.classList.remove("hidden");
  }

  function showConfig() {
    clearShowMainTimer();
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
        hideStatusExtras();
        setStatus("Cannot save this browser page", {
          className: "status error",
          dismissible: true,
        });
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
    const wasSignedOut = signedOutBy401;
    currentAuthMode = mode;
    activeServer = normBase(server) || DEFAULT_SERVER;
    if (mode === "oauth") {
      signedOutBy401 = false;
      hideAuthErrorBanner();
      if (wasSignedOut) {
        clearStatus();
      }
      if (userDisplay) {
        userDisplay.textContent = user ? `Signed in as ${user}` : "Signed in";
        userDisplay.style.display = "block";
      }
      if (signoutBtn) signoutBtn.style.display = "inline-flex";
      if (titleFieldGroup) titleFieldGroup.style.display = "none";
      showMain();
    } else if (mode === "pat") {
      signedOutBy401 = false;
      hideAuthErrorBanner();
      if (wasSignedOut) {
        clearStatus();
      }
      if (userDisplay) {
        userDisplay.textContent = "";
        userDisplay.style.display = "none";
      }
      if (signoutBtn) signoutBtn.style.display = "none";
      if (titleFieldGroup) titleFieldGroup.style.display = "block";
      showMain();
    } else {
      if (userDisplay) {
        userDisplay.textContent = "";
        userDisplay.style.display = "none";
      }
      if (signoutBtn) signoutBtn.style.display = "none";
      hideStatusExtras();
      if (signinView) showSignin();
      else showConfig();
    }
  }

  // Check storage synchronously via callback
  chrome.storage?.local?.get?.(
    ["kfmOAuth", "kfmPendingSave", "kfmSignInResult", "workerUrl", "patToken", SIGNED_OUT_KEY],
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
          showAuthErrorBanner(errText);
          setMessage(signinStatus, errText, {
            className: "status error",
            dismissible: true,
          });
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
        if (localRes?.[SIGNED_OUT_KEY]) {
          clearSignedOutState({ local: chrome.storage?.local });
        }
        applyAuthState("oauth", oauth.user, oauth.server);
        if (draft?.autoSave && isDraftFresh(draft)) {
          chrome.storage?.local?.remove?.(["kfmPendingSave"], () => {
            executeSave().finally(() => refreshQueueAndDrain());
          });
        } else {
          refreshQueueAndDrain();
        }
        return;
      }

      // Check local PAT configuration
      const workerUrl = localRes?.workerUrl;
      const patToken = localRes?.patToken;
      if (workerUrl && patToken) {
        if (localRes?.[SIGNED_OUT_KEY]) {
          clearSignedOutState({ local: chrome.storage?.local });
        }
        if (workerUrlInput) workerUrlInput.value = workerUrl;
        if (patTokenInput) patTokenInput.value = patToken;
        applyAuthState("pat", "PAT", workerUrl);
        refreshQueueAndDrain();
        return;
      }

      if (workerUrl && workerUrlInput) {
        workerUrlInput.value = workerUrl;
      }
      if (patTokenInput) {
        patTokenInput.value = "";
      }

      const signedOutInfo = localRes?.[SIGNED_OUT_KEY];
      applyAuthState("none", null, workerUrl || DEFAULT_SERVER);
      if (signedOutInfo?.mode === "pat") {
        showConfig();
        setMessage(configStatus, "Signed out, sign in again", {
          className: "status error",
          dismissible: true,
        });
      } else {
        setMessage(configStatus, "Configure your self-hosted Worker URL and PAT.", {
          className: "status",
          dismissible: true,
        });
        if (signedOutInfo?.mode === "oauth" && !(signInResult && !signInResult.ok)) {
          setMessage(signinStatus, "Signed out, sign in again", {
            className: "status error",
            dismissible: true,
          });
        }
      }
    }
  );

  attachDismiss(authErrorBanner, {
    button: authErrorDismiss,
    onDismiss: hideAuthErrorBanner,
  });
  if (!authErrorDismiss?._dismissBound) {
    authErrorDismiss?.addEventListener("click", (e) => {
      e.preventDefault();
      hideAuthErrorBanner();
    });
  }

  authErrorRetry?.addEventListener("click", (e) => {
    e.preventDefault();
    hideAuthErrorBanner();
    showSignin();
    signinBtn?.click();
  });

  signinBtn?.addEventListener("click", async () => {
    hideAuthErrorBanner();
    signinBtn.disabled = true;
    setMessage(signinStatus, "Connecting to Keepfor...", {
      className: "status",
      dismissible: false,
    });

    const customUrl = workerUrlInput ? normBase(workerUrlInput.value) : "";
    const targetServer = customUrl || activeServer || DEFAULT_SERVER;

    if (targetServer !== DEFAULT_SERVER && chrome.permissions?.request) {
      try {
        const parsed = new URL(targetServer);
        const granted = await chrome.permissions.request({ origins: [`${parsed.origin}/*`] });
        if (granted === false) {
          signinBtn.disabled = false;
          setMessage(signinStatus, "Permission denied for this host.", {
            className: "status error",
            dismissible: true,
          });
          return;
        }
      } catch {
        signinBtn.disabled = false;
        setMessage(signinStatus, "Enter a valid http(s) Worker URL.", {
          className: "status error",
          dismissible: true,
        });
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
          clearMessage(signinStatus);
          clearSignedOutState({ local: chrome.storage?.local });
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
                executeSave().finally(() => refreshQueueAndDrain());
              });
            } else {
              if (currentDraft) {
                chrome.storage?.local?.remove?.(["kfmPendingSave"]);
              }
              refreshQueueAndDrain();
            }
          });
        } else {
          setMessage(signinStatus, resp?.error || "Sign in failed", {
            className: "status error",
            dismissible: true,
          });
          // Clear draft and persisted sign-in error on failure
          chrome.storage?.local?.remove?.(["kfmPendingSave", "kfmSignInResult"]);
        }
        activeAttemptId = null;
      }
    );
  });

  signoutBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    offlineQueue.clearTimer();
    clearSignedOutState({ local: chrome.storage?.local });
    chrome.runtime?.sendMessage({ type: "kfm-signout" }, () => {
      applyAuthState("none");
    });
  });

  configOauthLink?.addEventListener("click", (e) => {
    e.preventDefault();
    if (patTokenInput) patTokenInput.value = "";
    chrome.storage?.local?.remove?.(["patToken", SIGNED_OUT_KEY]);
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
      setMessage(configStatus, "Enter both Worker URL and PAT.", {
        className: "status error",
        dismissible: true,
      });
      return;
    }

    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl);
    } catch {
      setMessage(configStatus, "Enter a valid http(s) Worker URL.", {
        className: "status error",
        dismissible: true,
      });
      return;
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      setMessage(configStatus, "Enter a valid http(s) Worker URL.", {
        className: "status error",
        dismissible: true,
      });
      return;
    }
    const workerUrl = rawUrl;

    if (chrome.permissions?.request) {
      const granted = await chrome.permissions.request({ origins: [`${parsedUrl.origin}/*`] });
      if (granted === false) {
        setMessage(configStatus, "Permission denied for this host.", {
          className: "status error",
          dismissible: true,
        });
        return;
      }
    }

    setMessage(configStatus, "Checking connection...", {
      className: "status",
      dismissible: false,
    });
    let isReadOnly = false;
    try {
      const r = await fetch(`${workerUrl}/api/items?limit=1`, {
        credentials: "omit",
        headers: { Authorization: `Bearer ${patToken}` },
      });
      if (!r.ok) {
        const err = new Error(parseApiError(r.status, await r.text()));
        err.status = r.status;
        throw err;
      }

      const probe = await fetch(`${workerUrl}/api/save`, {
        method: "POST",
        credentials: "omit",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${patToken}`,
        },
        body: JSON.stringify({ url: "" }),
      });
      if (probe.status === 401) {
        const err = new Error(parseApiError(probe.status, await probe.text()));
        err.status = 401;
        throw err;
      }
      if (probe.status === 403) {
        isReadOnly = true;
      }
    } catch (e) {
      if (e.status === 401) {
        await markSignedOut({ showStatus: true, mode: "pat" });
      }
      const errMsg = isNetworkError(e, { isOnline: isOnline() })
        ? getFriendlyErrorMessage(e, { isOnline: isOnline() })
        : `Connection failed: ${e.message}`;
      setMessage(configStatus, errMsg, {
        className: "status error",
        dismissible: true,
      });
      return;
    }

    chrome.storage?.local?.set({ workerUrl, patToken }, () => {
      chrome.storage?.local?.remove?.([SIGNED_OUT_KEY]);
      chrome.storage?.sync?.remove?.(["workerUrl", "patToken"]);
      hideAuthErrorBanner();
      if (isReadOnly) {
        setMessage(
          configStatus,
          "Settings saved, but this PAT is read-only (saving disabled, search works).",
          { className: "status error", dismissible: true }
        );
        return;
      }
      setMessage(configStatus, "Settings saved!", {
        className: "status success",
        dismissible: true,
      });
      signedOutBy401 = false;
      currentAuthMode = "pat";
      activeServer = workerUrl;
      if (userDisplay) {
        userDisplay.textContent = "";
        userDisplay.style.display = "none";
      }
      if (signoutBtn) signoutBtn.style.display = "none";
      if (titleFieldGroup) titleFieldGroup.style.display = "block";
      refreshQueueAndDrain();
      clearShowMainTimer();
      showMainTimer = setTimeout(() => {
        showMainTimer = null;
        showMain();
      }, 600);
    });
  });

  function showSaveSuccess(isNew) {
    showingOfflineStatus = false;
    const text = isNew ? "Saved" : "Updated tags!";
    setStatus(text, {
      className: "status success",
      dismissible: true,
      showLibraryLink: true,
    });
    if (!isNew) {
      setMessage(dupeDiv, "Already in library - open it from the library link above.", {
        className: "status",
        dismissible: true,
      });
    }
  }

  async function executeSave() {
    const rawUrl = urlInput ? urlInput.value.trim() : "";
    if (!rawUrl || isSkippableUrl(rawUrl)) {
      hideStatusExtras();
      setStatus("Cannot save this browser page", {
        className: "status error",
        dismissible: true,
      });
      return;
    }

    if (signedOutBy401 && currentAuthMode === "none") {
      await markSignedOut({ saveDraft: true, url: rawUrl });
      return;
    }

    showingOfflineStatus = false;
    hideStatusExtras();
    clearMessage(dupeDiv);
    setStatus("Saving...", { className: "status", dismissible: false });
    if (saveBtn) saveBtn.disabled = true;

    const tags = tagsInput
      ? tagsInput.value
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : [];
    const title = titleInput ? titleInput.value.trim() : "";

    try {
      const data = await performSaveRequest({ url: rawUrl, title, tags });
      showSaveSuccess(data.is_new);
      chrome.storage?.local?.remove?.(["kfmPendingSave"]);
    } catch (err) {
      if (err.unconfigured) {
        setStatus("Configure settings first!", {
          className: "status error",
          dismissible: true,
        });
        showConfig();
      } else if (err.status === 401 || err.message === "Signed out, sign in again") {
        await markSignedOut({ saveDraft: true, url: rawUrl });
      } else if (isNetworkError(err, { isOnline: isOnline() })) {
        const browserOnline = isOnline();
        queueNoticeDismissed = false;
        showingOfflineStatus = true;
        hideStatusExtras();
        setStatus(getFriendlyErrorMessage(err, { isOnline: browserOnline }), {
          className: "status",
          dismissible: true,
        });
        await offlineQueue.enqueue({ url: rawUrl, title, tags });
        chrome.storage?.local?.remove?.(["kfmPendingSave"]);
      } else {
        setStatus(err.message || "Save failed", {
          className: "status error",
          dismissible: true,
        });
        if (retryBtn) retryBtn.style.display = "inline-flex";
        if (retryActions) retryActions.classList.add("active");
      }
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  }

  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("online", () => {
      if (currentAuthMode === "none") return;
      offlineQueue.drain({ resetWake: true, respectBackoff: false }).catch(() => {});
    });
    window.addEventListener("unload", () => offlineQueue.clearTimer());
    window.addEventListener("pagehide", () => offlineQueue.clearTimer());
  }

  saveBtn?.addEventListener("click", () => executeSave());

  retryBtn?.addEventListener("click", () => executeSave());

  reauthBtn?.addEventListener("click", () => {
    signinBtn?.click();
  });

  function openLibraryTab(e) {
    e?.preventDefault?.();
    const dest = activeServer || DEFAULT_SERVER;
    chrome.tabs?.create({ url: dest });
  }

  openLibraryBtn?.addEventListener("click", openLibraryTab);
  statusOpenLibrary?.addEventListener("click", openLibraryTab);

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
          setStatus(last.is_new === false ? "Updated tags!" : "Saved", {
            className: "status success",
            dismissible: true,
            showLibraryLink: true,
          });
        } else {
          const errText = isNetworkError({ message: last.error })
            ? getFriendlyErrorMessage({ isNetworkError: true }, { isOnline: isOnline() })
            : last.error || "Save failed";
          setStatus(errText, {
            className: "status error",
            dismissible: true,
          });
          if (last.status === 401) {
            if (reauthBtn) reauthBtn.style.display = "inline-flex";
          } else if (retryBtn) {
            retryBtn.style.display = "inline-flex";
          }
          if (retryActions) retryActions.classList.add("active");
        }
      }
    }
  });
});
