// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import {
  DEFAULT_SERVER,
  CLIENT_CACHE_KEY_PREFIX,
  SIGNED_OUT_KEY,
  normBase,
  createOAuthSessionAccountId,
  deriveLegacyOAuthSessionAccountId,
  deriveOAuthAccountId,
  ensureOAuthAccountId,
  getCurrentAccountId,
  getPreviousAccountId,
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
  buildAuthorizeUrl,
  registerClient,
  exchangeCode,
  refreshToken,
  revokeToken,
  saveViaMcp,
  getStoredAuth,
  setStoredAuth,
  clearStoredAuth,
  clearAuthOnUnauthorized,
  verifyExpectedAccount,
} from "./lib/auth.js";
import {
  createAccountMismatchError,
  createOfflineQueue,
  getFriendlyErrorMessage,
  isAccountMismatchError,
  isAuthError,
  isNetworkError,
  isOnlineStatus,
  resolveIsNew,
  storageGet,
  storageRemove,
  storageSet,
} from "./lib/offline-queue.js";

const HTTP_PATTERNS = ["http://*/*", "https://*/*"];
let badgeTimer = null;

function isHttpUrl(url) {
  return /^https?:\/\//i.test(url || "");
}

export function parseApiError(status, text) {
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

export async function migrateSyncToLocal() {
  const extApi = globalThis.browser ?? globalThis.chrome;
  if (!extApi?.storage) return;

  try {
    const syncStore = extApi.storage.sync;
    const localStore = extApi.storage.local;
    if (!syncStore?.get || !localStore?.get) return;

    const [syncData, localData] = await Promise.all([
      syncStore.get(["workerUrl", "patToken"]),
      localStore.get(["workerUrl", "patToken"]),
    ]);

    const toSet = {};
    if (syncData?.workerUrl && !localData?.workerUrl) {
      toSet.workerUrl = syncData.workerUrl;
    }
    if (syncData?.patToken && !localData?.patToken) {
      toSet.patToken = syncData.patToken;
    }
    if (Object.keys(toSet).length > 0) {
      await localStore.set(toSet);
    }
    if (syncStore.remove) {
      await syncStore.remove(["workerUrl", "patToken"]);
    }
  } catch {
    // Non-fatal migration error
  }
}

chrome.runtime.onInstalled.addListener(() => {
  migrateSyncToLocal();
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
  triggerBackgroundDrain({ respectBackoff: true });
});

chrome.runtime.onStartup?.addListener(() => {
  migrateSyncToLocal();
  triggerBackgroundDrain({ respectBackoff: true });
});

export async function saveViaConfig(url, tags = [], title = "", options = {}) {
  if (!isOnlineStatus()) {
    const offlineErr = new Error("Offline");
    offlineErr.isNetworkError = true;
    throw offlineErr;
  }

  const extApi = globalThis.browser ?? globalThis.chrome;
  const localStore = extApi?.storage?.local;
  const hasExpectedAccountId =
    options && Object.prototype.hasOwnProperty.call(options, "expectedAccountId");
  const expectedAccountId = hasExpectedAccountId ? options.expectedAccountId : undefined;
  const mcpSaveOptions = {
    clearOnUnauthorized: false,
    ...(expectedAccountId && typeof expectedAccountId === "string"
      ? { expectedAccountId }
      : {}),
  };

  const enforceExpectedAccount = async () => {
    if (!hasExpectedAccountId) return;
    if (expectedAccountId === null || expectedAccountId === "") {
      const cur = await getCurrentAccountId(localStore);
      if (cur !== null) {
        throw createAccountMismatchError();
      }
      return;
    }
    await verifyExpectedAccount(localStore, expectedAccountId);
  };

  await enforceExpectedAccount();

  let auth = await getStoredAuth(localStore);
  if (auth?.accessToken) {
    const resolvedAccountId =
      (await ensureOAuthAccountId(auth, localStore)) ||
      (await deriveLegacyOAuthSessionAccountId(auth));
    if (resolvedAccountId && !auth.accountId) {
      auth = { ...auth, accountId: resolvedAccountId };
    }

    await enforceExpectedAccount();

    const persistRefreshedAuth = async () => {
      await enforceExpectedAccount();
      const latestAuth = await getStoredAuth(localStore);
      const latestAcct = latestAuth
        ? (deriveOAuthAccountId(latestAuth) ||
            (await deriveLegacyOAuthSessionAccountId(latestAuth)))
        : null;
      if (latestAuth && (!latestAcct || !auth.accountId || latestAcct === auth.accountId)) {
        await setStoredAuth(auth, localStore);
      }
    };

    if (auth.refreshToken && auth.expiresAt && Date.now() > auth.expiresAt - 60000) {
      try {
        await enforceExpectedAccount();
        const refreshed = await refreshToken({
          server: auth.server,
          clientId: auth.clientId,
          refreshToken: auth.refreshToken,
        });
        auth.accessToken = refreshed.access_token;
        if (refreshed.refresh_token) auth.refreshToken = refreshed.refresh_token;
        if (refreshed.expires_in) auth.expiresAt = Date.now() + refreshed.expires_in * 1000;
        await persistRefreshedAuth();
      } catch (preRefreshErr) {
        if (isAccountMismatchError(preRefreshErr)) {
          throw preRefreshErr;
        }
        // Attempt with current token if refresh fails
      }
    }

    try {
      await enforceExpectedAccount();
      return await saveViaMcp(
        auth.server,
        auth.accessToken,
        url,
        tags,
        fetch,
        localStore ?? null,
        extApi?.storage?.sync,
        mcpSaveOptions
      );
    } catch (err) {
      if (isAccountMismatchError(err)) {
        throw err;
      }
      if (err.status === 401 && auth.refreshToken) {
        try {
          await enforceExpectedAccount();
          const refreshed = await refreshToken({
            server: auth.server,
            clientId: auth.clientId,
            refreshToken: auth.refreshToken,
          });
          auth.accessToken = refreshed.access_token;
          if (refreshed.refresh_token) auth.refreshToken = refreshed.refresh_token;
          if (refreshed.expires_in) auth.expiresAt = Date.now() + refreshed.expires_in * 1000;
          await persistRefreshedAuth();
          await enforceExpectedAccount();
          return await saveViaMcp(
            auth.server,
            auth.accessToken,
            url,
            tags,
            fetch,
            localStore ?? null,
            extApi?.storage?.sync,
            mcpSaveOptions
          );
        } catch (refreshErr) {
          if (isAccountMismatchError(refreshErr)) {
            throw refreshErr;
          }
          if (isNetworkError(refreshErr, { isOnline: isOnlineStatus() })) {
            throw refreshErr;
          }
          await enforceExpectedAccount();
          const latestAuth = await getStoredAuth(localStore);
          if (latestAuth?.accessToken === auth.accessToken) {
            await clearAuthOnUnauthorized({ mode: "oauth" });
          }
          const signinErr = new Error("Signed out, sign in again");
          signinErr.status = 401;
          throw signinErr;
        }
      }
      if (isAuthError(err)) {
        await enforceExpectedAccount();
        const latestAuth = await getStoredAuth(localStore);
        if (latestAuth?.accessToken === auth.accessToken) {
          await clearAuthOnUnauthorized({ mode: "oauth" });
        }
      }
      throw err;
    }
  }

  const { workerUrl, patToken } = (await storageGet(localStore, ["workerUrl", "patToken"])) || {};
  if (!workerUrl || !patToken) {
    throw new Error("Configure Worker URL + PAT first");
  }

  await enforceExpectedAccount();

  const base = normBase(workerUrl);
  const res = await fetch(`${base}/api/save`, {
    method: "POST",
    credentials: "omit",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${patToken}`,
    },
    body: JSON.stringify({
      url,
      ...(title ? { title } : {}),
      tags,
    }),
  });

  if (!res.ok) {
    if (res.status === 401) {
      await enforceExpectedAccount();
      const latestLocal = await storageGet(localStore, ["patToken"]);
      if (latestLocal?.patToken === patToken) {
        await clearAuthOnUnauthorized({ mode: "pat" });
      }
    }
    const err = new Error(parseApiError(res.status, await res.text()));
    err.status = res.status;
    throw err;
  }
  const data = await res.json();
  return {
    ...data,
    is_new: resolveIsNew(data),
  };
}

function setBadge(state) {
  try {
    const extApi = globalThis.browser ?? globalThis.chrome;
    const actionApi = extApi?.action ?? extApi?.browserAction;
    if (!actionApi) return;
    if (badgeTimer) {
      clearTimeout(badgeTimer);
      badgeTimer = null;
    }
    if (state === "queued") {
      actionApi.setBadgeText({ text: "\u2026" });
      actionApi.setBadgeBackgroundColor({ color: "#64748b" });
      return;
    }
    const ok = Boolean(state);
    actionApi.setBadgeText({ text: ok ? "✓" : "!" });
    actionApi.setBadgeBackgroundColor({ color: ok ? "#2563eb" : "#dc2626" });
    badgeTimer = setTimeout(() => {
      badgeTimer = null;
      actionApi.setBadgeText({ text: "" });
    }, 4000);
  } catch {}
}

export const offlineQueue = createOfflineQueue({
  storage: () => (globalThis.browser ?? globalThis.chrome)?.storage?.local,
  getAccountId: () => getCurrentAccountId(),
  isOnline: () => isOnlineStatus(),
  now: () => Date.now(),
  setTimeoutFn: (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn: (id) => clearTimeout(id),
  save: (item) =>
    saveViaConfig(item.url, item.tags || [], item.title || "", {
      expectedAccountId: item.accountId,
    }),
  onItemSaved: () => {
    setBadge(true);
  },
  onItemDropped: () => {
    setBadge(false);
  },
  onAuthError: async () => {
    const extApi = globalThis.browser ?? globalThis.chrome;
    const acctId = await getCurrentAccountId(extApi?.storage?.local);
    await clearAuthOnUnauthorized();
    await storageSet(extApi?.storage?.local, {
      kfmLast: {
        ok: false,
        error: "Signed out, sign in again",
        status: 401,
        ...(acctId ? { accountId: acctId } : {}),
        at: Date.now(),
      },
    });
    setBadge(false);
  },
  onNonRetryableError: () => {
    setBadge(false);
  },
});

function triggerBackgroundDrain({ resetWake = false, respectBackoff = true } = {}) {
  return offlineQueue.drain({ resetWake, respectBackoff }).catch(() => null);
}

migrateSyncToLocal().then(() => {
  triggerBackgroundDrain({ respectBackoff: true });
});

if (typeof globalThis.addEventListener === "function") {
  globalThis.addEventListener("online", () => {
    triggerBackgroundDrain({ resetWake: true, respectBackoff: false });
  });
}

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const url = info.menuItemId === "kfm-save-link" ? info.linkUrl : tab?.url;
  if (!url || !isHttpUrl(url)) return;
  const extApi = globalThis.browser ?? globalThis.chrome;
  const acctId = await getCurrentAccountId(extApi?.storage?.local);
  try {
    const data = await saveViaConfig(url, [], tab?.title || "", {
      expectedAccountId: acctId,
    });
    const currentAcctId = await getCurrentAccountId(extApi?.storage?.local);
    if (currentAcctId !== acctId) {
      return;
    }
    const savedId = data?.id ? String(data.id) : "";
    await storageSet(extApi?.storage?.local, {
      kfmLast: {
        ok: true,
        url,
        ...(savedId ? { id: savedId } : {}),
        is_new: resolveIsNew(data),
        ...(acctId ? { accountId: acctId } : {}),
        at: Date.now(),
      },
    });
    setBadge(true);
    triggerBackgroundDrain({ respectBackoff: true });
  } catch (e) {
    if (isAccountMismatchError(e)) {
      return;
    }
    const currentAcctId = await getCurrentAccountId(extApi?.storage?.local);
    if (isNetworkError(e, { isOnline: isOnlineStatus() })) {
      if (!acctId || currentAcctId !== acctId) {
        return;
      }
      await offlineQueue.enqueue(
        {
          url,
          title: tab?.title || "",
          tags: [],
        },
        { accountId: acctId }
      );
      await storageRemove(extApi?.storage?.local, ["kfmLast"]);
      setBadge("queued");
      return;
    }
    const switchedToOther = Boolean(currentAcctId && currentAcctId !== acctId);
    const signedOutExplicitly = Boolean(acctId && !currentAcctId && !isAuthError(e));
    if (switchedToOther || signedOutExplicitly) {
      return;
    }
    if (isAuthError(e) && acctId && currentAcctId === acctId) {
      await clearAuthOnUnauthorized();
    }
    const errMsg = getFriendlyErrorMessage(e, { isOnline: isOnlineStatus() });
    await storageSet(extApi?.storage?.local, {
      kfmLast: {
        ok: false,
        url,
        error: errMsg,
        ...(e?.kind ? { errorKind: e.kind } : {}),
        ...(typeof e?.code === "number" ? { code: e.code } : {}),
        ...(typeof e?.status === "number" ? { status: e.status } : {}),
        ...(acctId ? { accountId: acctId } : {}),
        at: Date.now(),
      },
    });
    setBadge(false);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === "kfm-drain-queue") {
    (async () => {
      try {
        const res = await offlineQueue.drain({
          resetWake: true,
          respectBackoff: Boolean(msg.respectBackoff),
        });
        sendResponse({ ok: true, ...res });
      } catch (err) {
        sendResponse({
          ok: false,
          error: getFriendlyErrorMessage(err, { isOnline: isOnlineStatus() }),
        });
      }
    })();
    return true;
  }

  if (msg?.type === "kfm-signin") {
    (async () => {
      const attemptId = msg.attemptId || null;
      try {
        const extApi = globalThis.browser ?? globalThis.chrome;
        if (!extApi?.identity?.launchWebAuthFlow) {
          throw new Error("Identity API is not available");
        }
        const redirectUri = extApi.identity.getRedirectURL();
        const server = normBase(msg.server || DEFAULT_SERVER);

        const cacheKey = `${CLIENT_CACHE_KEY_PREFIX}${server}:${redirectUri}`;
        const cached = await storageGet(extApi.storage.local, [cacheKey]);
        let clientId = cached?.[cacheKey];
        if (!clientId) {
          const reg = await registerClient(server, redirectUri);
          clientId = reg.client_id;
          await storageSet(extApi.storage.local, { [cacheKey]: clientId });
        }

        const verifier = generateCodeVerifier();
        const codeChallenge = await generateCodeChallenge(verifier);
        const state = generateState();

        const authUrl = buildAuthorizeUrl({
          server,
          clientId,
          redirectUri,
          codeChallenge,
          state,
          scope: "write offline_access",
        });

        let responseUrl = null;
        try {
          responseUrl = await extApi.identity.launchWebAuthFlow({
            url: authUrl,
            interactive: true,
          });
        } catch (flowErr) {
          throw new Error(flowErr?.message || "Authorization was cancelled or failed");
        }

        if (!responseUrl) {
          throw new Error("Authorization was cancelled or failed");
        }

        const resObj = new URL(responseUrl);
        const code = resObj.searchParams.get("code");
        const respState = resObj.searchParams.get("state");
        const errParam = resObj.searchParams.get("error");
        const errDesc = resObj.searchParams.get("error_description");

        if (errParam) {
          throw new Error(errDesc || errParam);
        }
        if (respState !== state) {
          throw new Error("State mismatch in OAuth authorization response");
        }
        if (!code) {
          throw new Error("Missing authorization code in response");
        }

        const tokenData = await exchangeCode({
          server,
          clientId,
          redirectUri,
          code,
          codeVerifier: verifier,
        });

        const user = tokenData.sub || tokenData.email || "";
        const newAccountId = user.trim()
          ? deriveOAuthAccountId({ server, user })
          : createOAuthSessionAccountId(server);

        const prevLocal = await storageGet(extApi.storage.local, [
          "kfmOAuth",
          "workerUrl",
          "patToken",
          "kfmPendingSave",
          SIGNED_OUT_KEY,
        ]);
        const prevAccountId = await getPreviousAccountId(prevLocal);
        const existingDraft = prevLocal?.kfmPendingSave;
        const draftAcct =
          typeof existingDraft?.accountId === "string"
            ? existingDraft.accountId.trim()
            : "";
        const canKeepFirstRunDraft = Boolean(
          !prevAccountId &&
            existingDraft &&
            attemptId &&
            existingDraft.attemptId === attemptId &&
            (!draftAcct || draftAcct === newAccountId)
        );
        if (!prevAccountId || prevAccountId !== newAccountId) {
          await offlineQueue.clear();
          const keysToRemove = ["kfmOfflineQueue", "kfmLast"];
          if (!canKeepFirstRunDraft) {
            keysToRemove.push("kfmPendingSave");
          }
          await storageRemove(extApi.storage.local, keysToRemove);
          if (canKeepFirstRunDraft) {
            await storageSet(extApi.storage.local, {
              kfmPendingSave: {
                ...existingDraft,
                accountId: newAccountId,
              },
            });
          }
        } else if (existingDraft && draftAcct && draftAcct !== newAccountId) {
          await storageRemove(extApi.storage.local, ["kfmPendingSave"]);
        }
        if (prevLocal?.patToken) {
          await storageRemove(extApi.storage.local, ["patToken"]);
          await storageRemove(extApi.storage?.sync, ["patToken"]);
        }

        await setStoredAuth(
          {
            server,
            clientId,
            accessToken: tokenData.access_token,
            refreshToken: tokenData.refresh_token,
            expiresIn: tokenData.expires_in,
            user,
            accountId: newAccountId,
          },
          extApi.storage.local
        );

        // Clear any previous error result
        await storageRemove(extApi.storage.local, ["kfmSignInResult"]);

        sendResponse({ ok: true, user, accountId: newAccountId, attemptId });
        triggerBackgroundDrain({ resetWake: true, respectBackoff: false });
      } catch (err) {
        const extApi = globalThis.browser ?? globalThis.chrome;
        const errMsg = String(err.message || err);
        if (extApi?.storage?.local) {
          await storageSet(extApi.storage.local, {
            kfmSignInResult: {
              ok: false,
              error: errMsg,
              at: Date.now(),
            },
          });
          // Clear pending save draft on failure or cancel
          await storageRemove(extApi.storage.local, ["kfmPendingSave"]);
        }
        sendResponse({ ok: false, error: errMsg, attemptId });
      }
    })();
    return true;
  }

  if (msg?.type === "kfm-signout") {
    offlineQueue.invalidate();
    (async () => {
      try {
        const extApi = globalThis.browser ?? globalThis.chrome;
        const localStore = extApi?.storage?.local;
        const syncStore = extApi?.storage?.sync;
        const auth = await getStoredAuth(localStore);
        if (auth) {
          if (auth.refreshToken) {
            await revokeToken({
              server: auth.server,
              clientId: auth.clientId,
              token: auth.refreshToken,
              tokenTypeHint: "refresh_token",
            }).catch(() => {});
          } else if (auth.accessToken) {
            await revokeToken({
              server: auth.server,
              clientId: auth.clientId,
              token: auth.accessToken,
              tokenTypeHint: "access_token",
            }).catch(() => {});
          }
        }
        await clearStoredAuth(localStore);
        if (msg?.clearPat || msg?.mode === "pat") {
          await storageRemove(localStore, ["patToken"]);
          await storageRemove(syncStore, ["patToken"]);
        }
        await offlineQueue.clear();
        await storageRemove(localStore, [
          "kfmOfflineQueue",
          "kfmLast",
          "kfmPendingSave",
          "kfmSignInResult",
          SIGNED_OUT_KEY,
        ]);
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err.message || err) });
      }
    })();
    return true;
  }

  if (msg?.type === "kfm-status") {
    triggerBackgroundDrain({ respectBackoff: true });
    (async () => {
      try {
        const auth = await getStoredAuth();
        if (auth?.accessToken) {
          sendResponse({
            ok: true,
            mode: "oauth",
            server: auth.server,
            user: auth.user || "Signed in",
          });
          return;
        }
        const localStore = (globalThis.browser ?? globalThis.chrome)?.storage?.local;
        const localData = await storageGet(localStore, ["workerUrl", "patToken"]);
        if (localData?.workerUrl && localData?.patToken) {
          sendResponse({
            ok: true,
            mode: "pat",
            server: localData.workerUrl,
            user: "PAT",
          });
          return;
        }
        sendResponse({ ok: true, mode: "none" });
      } catch (err) {
        sendResponse({ ok: false, error: String(err.message || err) });
      }
    })();
    return true;
  }

  if (msg?.type === "kfm-open-panel") {
    triggerBackgroundDrain({ respectBackoff: true });
    (async () => {
      try {
        if (!chrome.sidePanel?.open) {
          sendResponse({ ok: false, error: "Side panel is not supported" });
          return;
        }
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
