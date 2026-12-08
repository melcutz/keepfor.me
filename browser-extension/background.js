// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import {
  DEFAULT_SERVER,
  CLIENT_CACHE_KEY_PREFIX,
  normBase,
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
} from "./lib/auth.js";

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

migrateSyncToLocal();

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
});

chrome.runtime.onStartup?.addListener(() => {
  migrateSyncToLocal();
});

export async function saveViaConfig(url) {
  let auth = await getStoredAuth();
  if (auth?.accessToken) {
    if (auth.refreshToken && auth.expiresAt && Date.now() > auth.expiresAt - 60000) {
      try {
        const refreshed = await refreshToken({
          server: auth.server,
          clientId: auth.clientId,
          refreshToken: auth.refreshToken,
        });
        auth.accessToken = refreshed.access_token;
        if (refreshed.refresh_token) auth.refreshToken = refreshed.refresh_token;
        if (refreshed.expires_in) auth.expiresAt = Date.now() + refreshed.expires_in * 1000;
        await setStoredAuth(auth);
      } catch {
        // Attempt with current token if refresh fails
      }
    }

    try {
      return await saveViaMcp(auth.server, auth.accessToken, url, []);
    } catch (err) {
      if (err.status === 401 && auth.refreshToken) {
        try {
          const refreshed = await refreshToken({
            server: auth.server,
            clientId: auth.clientId,
            refreshToken: auth.refreshToken,
          });
          auth.accessToken = refreshed.access_token;
          if (refreshed.refresh_token) auth.refreshToken = refreshed.refresh_token;
          if (refreshed.expires_in) auth.expiresAt = Date.now() + refreshed.expires_in * 1000;
          await setStoredAuth(auth);
          return await saveViaMcp(auth.server, auth.accessToken, url, []);
        } catch {
          await clearStoredAuth();
          const signinErr = new Error("Signed out, sign in again");
          signinErr.status = 401;
          throw signinErr;
        }
      }
      throw err;
    }
  }

  const localStore = globalThis.chrome?.storage?.local ?? globalThis.browser?.storage?.local;
  const { workerUrl, patToken } = (await localStore?.get(["workerUrl", "patToken"])) || {};
  if (!workerUrl || !patToken) {
    throw new Error("Configure Worker URL + PAT first");
  }

  const base = normBase(workerUrl);
  const res = await fetch(`${base}/api/save`, {
    method: "POST",
    credentials: "omit",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${patToken}`,
    },
    body: JSON.stringify({ url, tags: [] }),
  });

  if (!res.ok) {
    throw new Error(parseApiError(res.status, await res.text()));
  }
  return res.json();
}

function setBadge(ok) {
  try {
    if (badgeTimer) clearTimeout(badgeTimer);
    chrome.action.setBadgeText({ text: ok ? "✓" : "!" });
    chrome.action.setBadgeBackgroundColor({ color: ok ? "#2563eb" : "#dc2626" });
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
    await chrome.storage.local.set({
      kfmLast: { ok: true, url, is_new: data.is_new, at: Date.now() },
    });
    setBadge(true);
  } catch (e) {
    await chrome.storage.local.set({
      kfmLast: { ok: false, url, error: String(e.message || e), at: Date.now() },
    });
    setBadge(false);
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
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
        const cached = await extApi.storage.local.get([cacheKey]);
        let clientId = cached?.[cacheKey];
        if (!clientId) {
          const reg = await registerClient(server, redirectUri);
          clientId = reg.client_id;
          await extApi.storage.local.set({ [cacheKey]: clientId });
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
        await setStoredAuth({
          server,
          clientId,
          accessToken: tokenData.access_token,
          refreshToken: tokenData.refresh_token,
          expiresIn: tokenData.expires_in,
          user,
        });

        // Clear any previous error result
        await extApi.storage.local.remove(["kfmSignInResult"]).catch(() => {});

        sendResponse({ ok: true, user, attemptId });
      } catch (err) {
        const extApi = globalThis.browser ?? globalThis.chrome;
        const errMsg = String(err.message || err);
        if (extApi?.storage?.local) {
          await extApi.storage.local.set({
            kfmSignInResult: {
              ok: false,
              error: errMsg,
              at: Date.now(),
            },
          }).catch(() => {});
          // Clear pending save draft on failure or cancel
          await extApi.storage.local.remove(["kfmPendingSave"]).catch(() => {});
        }
        sendResponse({ ok: false, error: errMsg, attemptId });
      }
    })();
    return true;
  }

  if (msg?.type === "kfm-signout") {
    (async () => {
      try {
        const auth = await getStoredAuth();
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
          await clearStoredAuth();
        }
        sendResponse({ ok: true });
      } catch (err) {
        sendResponse({ ok: false, error: String(err.message || err) });
      }
    })();
    return true;
  }

  if (msg?.type === "kfm-status") {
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
        const localStore = globalThis.chrome?.storage?.local ?? globalThis.browser?.storage?.local;
        const localData = await localStore?.get(["workerUrl", "patToken"]);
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
