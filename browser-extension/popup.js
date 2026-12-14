// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import {
  SIGNED_OUT_KEY,
  clearAuthOnUnauthorized,
  clearSignedOutState,
  saveViaMcp,
} from "./lib/auth.js";
import { attachDismiss, clearMessage, setMessage } from "./lib/dismiss.js";
import {
  MSG_INSUFFICIENT_SCOPE,
  MSG_PLAN_LIMIT,
  createOfflineQueue,
  formatQueueWaitingText,
  getFriendlyErrorMessage,
  isAuthError,
  isInsufficientScopeError,
  isNetworkError,
  isOnlineStatus,
  isPlanLimitError,
  normalizeQueueUrl,
  normalizeTags,
  resolveIsNew,
  storageGet,
  storageRemove,
} from "./lib/offline-queue.js";

const DEFAULT_SERVER = "https://app.keepfor.me";

function normBase(u) {
  return (u || "").trim().replace(/\/+$/, "");
}

function toSafeServerUrl(server) {
  const trimmed = normBase(server);
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    const basePath = parsed.pathname.replace(/\/+$/, "");
    const normalized = new URL(`${parsed.origin}${basePath}`);
    if (normalized.protocol !== "http:" && normalized.protocol !== "https:") {
      return "";
    }
    return normalized.pathname === "/" ? normalized.origin : normalized.href;
  } catch {
    return "";
  }
}

function buildItemUrl(server, itemId) {
  const base = toSafeServerUrl(server);
  if (!base) return "";
  const id = typeof itemId === "string" ? itemId.trim() : String(itemId || "").trim();
  if (!id) return base;
  try {
    const itemUrl = new URL(`${base}/items/${encodeURIComponent(id)}`);
    if (itemUrl.protocol !== "http:" && itemUrl.protocol !== "https:") {
      return "";
    }
    return itemUrl.href;
  } catch {
    return "";
  }
}

function buildBillingUrl(server) {
  const base = toSafeServerUrl(server || DEFAULT_SERVER);
  if (!base) return "";
  try {
    const billingUrl = new URL(`${base}/billing`);
    if (billingUrl.protocol !== "http:" && billingUrl.protocol !== "https:") {
      return "";
    }
    return billingUrl.href;
  } catch {
    return "";
  }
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
  let statusUpgrade = document.getElementById("status-upgrade");
  if (!statusUpgrade && statusDiv && typeof statusDiv.appendChild === "function" && typeof document.createElement === "function") {
    statusUpgrade = document.createElement("a");
    statusUpgrade.id = "status-upgrade";
    statusUpgrade.href = "#";
    statusUpgrade.className = "status-link";
    statusUpgrade.setAttribute?.("target", "_blank");
    statusUpgrade.setAttribute?.("rel", "noopener noreferrer");
    statusUpgrade.target = "_blank";
    statusUpgrade.rel = "noopener noreferrer";
    statusUpgrade.textContent = "Upgrade";
    statusUpgrade.style.display = "none";
    statusDiv.appendChild(statusUpgrade);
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
  let lastSavedItemId = "";
  let inFlightSave = null;
  let hasSavedInSession = false;
  const inFlightSavesByUrl = new Map();
  const completedSavesByKey = new Map();

  const isOnline = () =>
    isOnlineStatus(typeof navigator !== "undefined" ? navigator : undefined);

  if (openPanelBtn && !chrome.sidePanel?.open) {
    openPanelBtn.style.display = "none";
  }

  function clearStatusErrorKind() {
    if (!statusDiv) return;
    if (typeof statusDiv.removeAttribute === "function") {
      statusDiv.removeAttribute("data-error-kind");
    } else if (statusDiv.dataset) {
      delete statusDiv.dataset.errorKind;
    }
  }

  function hideStatusExtras({ keepReauth = false } = {}) {
    lastSavedItemId = "";
    if (statusOpenLibrary) {
      statusOpenLibrary.href = "#";
      if (statusOpenLibrary.style) statusOpenLibrary.style.display = "none";
    }
    if (statusUpgrade) {
      statusUpgrade.href = "#";
      if (statusUpgrade.style) statusUpgrade.style.display = "none";
    }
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
      itemId = "",
      showUpgradeLink = false,
      errorKind = "",
      keepReauthOnDismiss = false,
    } = {}
  ) {
    if (statusDiv) {
      if (errorKind === "plan_limit" || errorKind === "insufficient_scope") {
        if (typeof statusDiv.setAttribute === "function") {
          statusDiv.setAttribute("data-error-kind", errorKind);
        } else if (statusDiv.dataset) {
          statusDiv.dataset.errorKind = errorKind;
        }
      } else {
        clearStatusErrorKind();
      }
    }
    lastSavedItemId = showLibraryLink && itemId ? String(itemId).trim() : "";
    if (statusOpenLibrary) {
      const candidateHref = showLibraryLink ? buildItemUrl(activeServer, lastSavedItemId) : "";
      let safeHref = "#";
      if (candidateHref) {
        try {
          const parsedHref = new URL(candidateHref);
          if (parsedHref.protocol === "http:" || parsedHref.protocol === "https:") {
            safeHref =
              parsedHref.pathname === "/" && !lastSavedItemId
                ? parsedHref.origin
                : parsedHref.href;
          }
        } catch {
          safeHref = "#";
        }
      }
      statusOpenLibrary.href = safeHref;
      if (statusOpenLibrary.style) {
        statusOpenLibrary.style.display = safeHref !== "#" ? "inline-flex" : "none";
      }
    }
    if (statusUpgrade) {
      const billingHref = showUpgradeLink ? buildBillingUrl(activeServer) : "";
      statusUpgrade.href = billingHref || "#";
      statusUpgrade.setAttribute?.("target", "_blank");
      statusUpgrade.setAttribute?.("rel", "noopener noreferrer");
      statusUpgrade.target = "_blank";
      statusUpgrade.rel = "noopener noreferrer";
      if (statusUpgrade.style) {
        statusUpgrade.style.display = billingHref ? "inline-flex" : "none";
      }
    }
    setMessage(statusDiv, text, {
      className,
      dismissible,
      onDismiss: () => {
        showingOfflineStatus = false;
        clearStatusErrorKind();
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
    clearStatusErrorKind();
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

  async function sendSaveRequest({ url, title = "", tags = [] }) {
    if (!isOnline()) {
      const offlineErr = new Error("Offline");
      offlineErr.isNetworkError = true;
      throw offlineErr;
    }

    const oauthRes = await storageGet(chrome.storage?.local, ["kfmOAuth"]);
    const oauth = oauthRes?.kfmOAuth;
    if (oauth?.accessToken) {
      return saveViaMcp(
        oauth.server,
        oauth,
        url,
        tags,
        fetch,
        chrome.storage?.local ?? null,
        chrome.storage?.sync ?? null
      );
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

    const data = await response.json();
    return {
      ...data,
      is_new: resolveIsNew(data),
    };
  }

  function makeSaveCacheKey({ url, title = "", tags = [] }) {
    const urlKey = normalizeQueueUrl(url) || String(url || "").trim();
    const normTags = normalizeTags(tags);
    const normTitle = String(title || "").trim();
    return JSON.stringify([urlKey, normTags, normTitle]);
  }

  function performSaveRequest({ url, title = "", tags = [] }) {
    const urlKey = normalizeQueueUrl(url) || String(url || "").trim();
    const saveKey = makeSaveCacheKey({ url, title, tags });
    if (completedSavesByKey.has(saveKey)) {
      return Promise.resolve(completedSavesByKey.get(saveKey));
    }
    const existingFlight = urlKey ? inFlightSavesByUrl.get(urlKey) : null;
    if (existingFlight && existingFlight.saveKey === saveKey) {
      return existingFlight.promise;
    }

    const runRequest = async () => {
      if (existingFlight) {
        await existingFlight.promise.catch(() => {});
        if (completedSavesByKey.has(saveKey)) {
          return completedSavesByKey.get(saveKey);
        }
      }
      const data = await sendSaveRequest({ url, title, tags });
      completedSavesByKey.set(saveKey, data);
      return data;
    };

    const reqPromise = runRequest().finally(() => {
      if (urlKey && inFlightSavesByUrl.get(urlKey)?.promise === reqPromise) {
        inFlightSavesByUrl.delete(urlKey);
      }
    });
    if (urlKey) {
      inFlightSavesByUrl.set(urlKey, { saveKey, promise: reqPromise });
    }
    return reqPromise;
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
    onItemSaved: (item, data) => {
      const activeUrlKey = normalizeQueueUrl(urlInput ? urlInput.value.trim() : "");
      const itemUrlKey = normalizeQueueUrl(item?.url || "");
      if (!hasSavedInSession || (activeUrlKey && itemUrlKey === activeUrlKey)) {
        showSaveSuccess(resolveIsNew(data), data?.id || "");
      }
    },
    onAuthError: () => {
      markSignedOut({ showStatus: true });
    },
    onNonRetryableError: (err) => {
      showSaveError(err);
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
    const rawServer = normBase(server);
    activeServer = rawServer ? toSafeServerUrl(rawServer) : DEFAULT_SERVER;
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

  function savePendingDraftInactive(url) {
    if (!url) return;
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
        autoSave: false,
      },
    });
  }

  async function showSaveError(err, { restoreDraft = false, url = "" } = {}) {
    if (isPlanLimitError(err)) {
      if (restoreDraft && url) {
        savePendingDraftInactive(url);
      }
      hideStatusExtras();
      setStatus(MSG_PLAN_LIMIT, {
        className: "status error",
        dismissible: true,
        showUpgradeLink: true,
        errorKind: "plan_limit",
      });
      return;
    }
    if (isInsufficientScopeError(err)) {
      if (restoreDraft && url) {
        savePendingDraftInactive(url);
      }
      hideStatusExtras();
      setStatus(MSG_INSUFFICIENT_SCOPE, {
        className: "status error",
        dismissible: true,
        errorKind: "insufficient_scope",
        keepReauthOnDismiss: true,
      });
      if (reauthBtn) reauthBtn.style.display = "inline-flex";
      if (retryActions) retryActions.classList.add("active");
      return;
    }
    if (isAuthError(err)) {
      await markSignedOut({ saveDraft: Boolean(url), url });
    }
  }

  function restoreLastStatus(last) {
    if (hasSavedInSession) return;
    if (last && Date.now() - last.at < 60000 && statusDiv) {
      if (last.ok) {
        setStatus(last.is_new === false ? "Already in library" : "Saved", {
          className: "status success",
          dismissible: true,
          showLibraryLink: true,
          itemId: last.id || "",
        });
      } else if (last.errorKind === "plan_limit" || last.errorKind === "insufficient_scope") {
        showSaveError({
          kind: last.errorKind,
          code: last.code,
          message: last.error,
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

  // Check storage synchronously via callback
  chrome.storage?.local?.get?.(
    [
      "kfmOAuth",
      "kfmPendingSave",
      "kfmSignInResult",
      "workerUrl",
      "patToken",
      "kfmLast",
      SIGNED_OUT_KEY,
    ],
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
          executeSave({ clearPendingFirst: true }).finally(() => refreshQueueAndDrain());
        } else {
          restoreLastStatus(localRes?.kfmLast);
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
        restoreLastStatus(localRes?.kfmLast);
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
      restoreLastStatus(localRes?.kfmLast);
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
    let targetServer = toSafeServerUrl(activeServer) || DEFAULT_SERVER;
    if (customUrl) {
      const safeCustom = toSafeServerUrl(customUrl);
      if (!safeCustom) {
        signinBtn.disabled = false;
        setMessage(signinStatus, "Enter a valid http(s) Worker URL.", {
          className: "status error",
          dismissible: true,
        });
        return;
      }
      targetServer = safeCustom;
    }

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
              executeSave({ clearPendingFirst: true }).finally(() => refreshQueueAndDrain());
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
    completedSavesByKey.clear();
    hasSavedInSession = false;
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
    const rawUrl = workerUrlInput ? normBase(workerUrlInput.value) : "";
    const patToken = patTokenInput ? patTokenInput.value.trim() : "";
    if (!rawUrl || !patToken) {
      setMessage(configStatus, "Enter both Worker URL and PAT.", {
        className: "status error",
        dismissible: true,
      });
      return;
    }

    const workerUrl = toSafeServerUrl(rawUrl);
    if (!workerUrl) {
      setMessage(configStatus, "Enter a valid http(s) Worker URL.", {
        className: "status error",
        dismissible: true,
      });
      return;
    }
    const parsedUrl = new URL(workerUrl);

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

  function showSaveSuccess(isNew, itemId = "") {
    showingOfflineStatus = false;
    clearMessage(dupeDiv);
    const text = isNew === false ? "Already in library" : "Saved";
    setStatus(text, {
      className: "status success",
      dismissible: true,
      showLibraryLink: true,
      itemId,
    });
  }

  async function executeSave({ clearPendingFirst = false } = {}) {
    if (inFlightSave) {
      return inFlightSave;
    }
    hasSavedInSession = true;
    clearStatusErrorKind();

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

    const tags = tagsInput
      ? tagsInput.value
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean)
      : [];
    const title = titleInput ? titleInput.value.trim() : "";
    const cacheKey = makeSaveCacheKey({ url: rawUrl, title, tags });
    if (completedSavesByKey.has(cacheKey)) {
      const cached = completedSavesByKey.get(cacheKey);
      showSaveSuccess(resolveIsNew(cached), cached?.id || "");
      if (clearPendingFirst) {
        await storageRemove(chrome.storage?.local, ["kfmPendingSave"]);
      }
      return cached;
    }

    showingOfflineStatus = false;
    hideStatusExtras();
    clearMessage(dupeDiv);
    chrome.storage?.local?.remove?.(["kfmLast"]);
    setStatus("Saving...", { className: "status", dismissible: false });
    if (saveBtn) saveBtn.disabled = true;

    const promise = (async () => {
      try {
        if (clearPendingFirst) {
          await storageRemove(chrome.storage?.local, ["kfmPendingSave"]);
        }
        const data = await performSaveRequest({ url: rawUrl, title, tags });
        showSaveSuccess(resolveIsNew(data), data?.id || "");
        chrome.storage?.local?.remove?.(["kfmPendingSave"]);
        await offlineQueue.remove(rawUrl);
        return data;
      } catch (err) {
        if (err.unconfigured) {
          setStatus("Configure settings first!", {
            className: "status error",
            dismissible: true,
          });
          showConfig();
        } else if (
          isPlanLimitError(err) ||
          isInsufficientScopeError(err) ||
          isAuthError(err)
        ) {
          await showSaveError(err, { restoreDraft: clearPendingFirst, url: rawUrl });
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
    })().finally(() => {
      if (inFlightSave === promise) {
        inFlightSave = null;
      }
    });
    inFlightSave = promise;
    return promise;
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
    const dest = toSafeServerUrl(activeServer);
    if (dest) chrome.tabs?.create({ url: dest });
  }

  function openSavedItemTab(e) {
    e?.preventDefault?.();
    const dest = buildItemUrl(activeServer, lastSavedItemId);
    if (dest) chrome.tabs?.create({ url: dest });
  }

  function openBillingTab(e) {
    const dest = buildBillingUrl(activeServer);
    if (!dest) return;
    if (chrome.tabs?.create) {
      e?.preventDefault?.();
      chrome.tabs.create({ url: dest });
    }
  }

  openLibraryBtn?.addEventListener("click", openLibraryTab);
  statusOpenLibrary?.addEventListener("click", openSavedItemTab);
  statusUpgrade?.addEventListener("click", openBillingTab);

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
});
