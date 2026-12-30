// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import {
  MSG_INSUFFICIENT_SCOPE,
  MSG_PLAN_LIMIT,
  createAccountMismatchError,
  isAccountMismatchError,
  resolveIsNew,
  storageGet,
  storageRemove,
  storageSet,
} from "./offline-queue.js";

export { resolveIsNew };

export const DEFAULT_SERVER = "https://app.keepfor.me";
export const STORAGE_KEY = "kfmOAuth";
export const SIGNED_OUT_KEY = "kfmSignedOut";
export const SIGNIN_RESULT_KEY = "kfmSignInResult";
export const PENDING_SAVE_KEY = "kfmPendingSave";
export const CLIENT_CACHE_KEY_PREFIX = "kfmClientId:";

export function normBase(u) {
  return (u || "").trim().replace(/\/+$/, "");
}

function bytesToHex(buffer) {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(value) {
  const data = new TextEncoder().encode(String(value ?? ""));
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return bytesToHex(digest);
}

export function createOAuthSessionAccountId(server = DEFAULT_SERVER) {
  const base = normBase(server || DEFAULT_SERVER);
  let id = "";
  if (typeof globalThis.crypto?.randomUUID === "function") {
    id = globalThis.crypto.randomUUID();
  } else {
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    id = bytesToHex(bytes);
  }
  return `oauth-session:${base}:${id}`;
}

export function deriveOAuthAccountId(oauth) {
  if (!oauth || typeof oauth !== "object") return null;
  const base = normBase(oauth.server || DEFAULT_SERVER);
  const user = typeof oauth.user === "string" ? oauth.user.trim().toLowerCase() : "";
  if (base && user) {
    return `oauth:${base}:${user}`;
  }
  const storedId = typeof oauth.accountId === "string" ? oauth.accountId.trim() : "";
  return storedId || null;
}

function sameOAuthServerAndUser(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const serverA = normBase(a.server || DEFAULT_SERVER);
  const serverB = normBase(b.server || DEFAULT_SERVER);
  const userA = typeof a.user === "string" ? a.user.trim().toLowerCase() : "";
  const userB = typeof b.user === "string" ? b.user.trim().toLowerCase() : "";
  return serverA === serverB && userA === userB;
}

function oauthTokensMatch(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aAccess = typeof a.accessToken === "string" ? a.accessToken.trim() : "";
  const bAccess = typeof b.accessToken === "string" ? b.accessToken.trim() : "";
  const aRefresh = typeof a.refreshToken === "string" ? a.refreshToken.trim() : "";
  const bRefresh = typeof b.refreshToken === "string" ? b.refreshToken.trim() : "";
  return aAccess === bAccess && aRefresh === bRefresh;
}

function oauthTokensOverlap(a, b) {
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const aAccess = typeof a.accessToken === "string" ? a.accessToken.trim() : "";
  const bAccess = typeof b.accessToken === "string" ? b.accessToken.trim() : "";
  const aRefresh = typeof a.refreshToken === "string" ? a.refreshToken.trim() : "";
  const bRefresh = typeof b.refreshToken === "string" ? b.refreshToken.trim() : "";
  return Boolean(
    (aAccess && bAccess && aAccess === bAccess) ||
      (aRefresh && bRefresh && aRefresh === bRefresh)
  );
}

export async function deriveLegacyOAuthSessionAccountId(oauth) {
  if (!oauth || typeof oauth !== "object") return null;
  const existing = deriveOAuthAccountId(oauth);
  if (existing) return existing;
  const refresh =
    typeof oauth.refreshToken === "string" ? oauth.refreshToken.trim() : "";
  const access =
    typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "";
  const seedToken = refresh || access;
  if (!seedToken) return null;
  const base = normBase(oauth.server || DEFAULT_SERVER);
  if (!base) return null;
  const hex = await sha256Hex(seedToken);
  return `oauth-session:${base}:${hex.slice(0, 24)}`;
}

const backfillQueues = new WeakMap();

function enqueueBackfill(storage, fn) {
  const prev = backfillQueues.get(storage) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  backfillQueues.set(storage, next);
  next
    .finally(() => {
      if (backfillQueues.get(storage) === next) {
        backfillQueues.delete(storage);
      }
    })
    .catch(() => {});
  return next;
}

export async function ensureOAuthAccountId(oauth, storageArea) {
  if (!oauth || typeof oauth !== "object") return null;
  const directId = deriveOAuthAccountId(oauth);
  if (directId) return directId;

  const derivedId = await deriveLegacyOAuthSessionAccountId(oauth);
  if (!derivedId) return null;

  const storage = getStorage(storageArea);
  if (!storage) return derivedId;

  return enqueueBackfill(storage, async () => {
    const stored = await getStoredAuth(storage);
    if (!stored) {
      return null;
    }
    const storedDirectId = deriveOAuthAccountId(stored);
    if (storedDirectId) {
      if (sameOAuthServerAndUser(stored, oauth) && oauthTokensMatch(stored, oauth)) {
        return storedDirectId;
      }
      return null;
    }
    if (!sameOAuthServerAndUser(stored, oauth) || !oauthTokensMatch(stored, oauth)) {
      return null;
    }
    await storageSet(storage, {
      [STORAGE_KEY]: {
        ...stored,
        accountId: derivedId,
      },
    });
    return derivedId;
  });
}

async function resolveOAuthAccountIdForRefresh(authObj, storageArea) {
  if (!authObj || typeof authObj !== "object") return null;
  const direct = deriveOAuthAccountId(authObj);
  if (direct) return direct;

  const storage = getStorage(storageArea);
  if (storage) {
    const stored = await getStoredAuth(storage);
    if (stored && sameOAuthServerAndUser(stored, authObj) && oauthTokensOverlap(stored, authObj)) {
      const storedDirect = deriveOAuthAccountId(stored);
      if (storedDirect) return storedDirect;
      return deriveLegacyOAuthSessionAccountId(stored);
    }
  }
  return deriveLegacyOAuthSessionAccountId(authObj);
}

const patAccountIdCache = new Map();

export async function computePatAccountId(workerUrl, patToken) {
  const base = normBase(workerUrl);
  const token = typeof patToken === "string" ? patToken.trim() : "";
  if (!base || !token) return null;
  const cacheKey = `${base}\0${token}`;
  const cached = patAccountIdCache.get(cacheKey);
  if (cached) return cached;
  const hex = await sha256Hex(token);
  const accountId = `pat:${base}:${hex.slice(0, 24)}`;
  if (patAccountIdCache.size >= 32) {
    patAccountIdCache.clear();
  }
  patAccountIdCache.set(cacheKey, accountId);
  return accountId;
}

export async function computeAccountIdFromLocal(localData) {
  if (!localData || typeof localData !== "object") return null;
  if (localData[STORAGE_KEY]?.accessToken || localData[STORAGE_KEY]?.refreshToken) {
    return deriveLegacyOAuthSessionAccountId(localData[STORAGE_KEY]);
  }
  if (localData.workerUrl && localData.patToken) {
    return computePatAccountId(localData.workerUrl, localData.patToken);
  }
  return null;
}

export async function getCurrentAccountId(storageArea) {
  const storage = getStorage(storageArea);
  if (!storage) return null;
  const data = await storageGet(storage, [STORAGE_KEY, "workerUrl", "patToken"]);
  if (data?.[STORAGE_KEY]?.accessToken || data?.[STORAGE_KEY]?.refreshToken) {
    const id = await ensureOAuthAccountId(data[STORAGE_KEY], storage);
    if (id) return id;
    const latest = await storageGet(storage, [STORAGE_KEY, "workerUrl", "patToken"]);
    if (latest?.[STORAGE_KEY]?.accessToken || latest?.[STORAGE_KEY]?.refreshToken) {
      return (
        deriveOAuthAccountId(latest[STORAGE_KEY]) ||
        deriveLegacyOAuthSessionAccountId(latest[STORAGE_KEY])
      );
    }
    if (latest?.workerUrl && latest?.patToken) {
      return computePatAccountId(latest.workerUrl, latest.patToken);
    }
    return null;
  }
  return computeAccountIdFromLocal(data);
}

export async function getPreviousAccountId(localData) {
  const active = await computeAccountIdFromLocal(localData);
  if (active) return active;
  const signedOutId =
    typeof localData?.[SIGNED_OUT_KEY]?.accountId === "string"
      ? localData[SIGNED_OUT_KEY].accountId.trim()
      : "";
  return signedOutId || null;
}

export function toSafeServerUrl(server) {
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

export function buildBillingUrl(server) {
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

function base64UrlEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export function generateCodeVerifier() {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function generateCodeChallenge(verifier) {
  const encoder = new TextEncoder();
  const data = encoder.encode(verifier);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", data);
  return base64UrlEncode(digest);
}

export function generateState() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export function buildAuthorizeUrl({
  server,
  clientId,
  redirectUri,
  codeChallenge,
  state,
  scope = "write offline_access",
}) {
  const base = normBase(server || DEFAULT_SERVER);
  const url = new URL(`${base}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", state);
  url.searchParams.set("scope", scope);
  return url.toString();
}

export async function registerClient(server, redirectUri, fetchFn = fetch) {
  const base = normBase(server || DEFAULT_SERVER);
  const res = await fetchFn(`${base}/oauth/register`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "Keepfor browser extension",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      token_endpoint_auth_method: "none",
      scope: "write offline_access",
    }),
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    throw new Error(`Failed to register OAuth client (${res.status}): ${raw || res.statusText}`);
  }

  return res.json();
}

export async function exchangeCode({
  server,
  clientId,
  redirectUri,
  code,
  codeVerifier,
  fetchFn = fetch,
}) {
  const base = normBase(server || DEFAULT_SERVER);
  const params = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    redirect_uri: redirectUri,
    code,
    code_verifier: codeVerifier,
  });

  const res = await fetchFn(`${base}/oauth/token`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });

  if (!res.ok) {
    const raw = await res.text().catch(() => "");
    let msg = `Token exchange failed (${res.status})`;
    try {
      const data = JSON.parse(raw);
      if (data.error_description) msg = data.error_description;
      else if (data.error) msg = data.error;
    } catch {
      if (raw) msg = raw;
    }
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }

  return res.json();
}

const inFlightRefreshes = new Map();

export async function refreshToken({
  server,
  clientId,
  refreshToken: rToken,
  fetchFn = fetch,
}) {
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

      const res = await fetchFn(`${base}/oauth/token`, {
        method: "POST",
        credentials: "omit",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString(),
      });

      if (!res.ok) {
        const raw = await res.text().catch(() => "");
        let msg = `Token refresh failed (${res.status})`;
        try {
          const data = JSON.parse(raw);
          if (data.error_description) msg = data.error_description;
          else if (data.error) msg = data.error;
        } catch {
          if (raw) msg = raw;
        }
        const err = new Error(msg);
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

export async function revokeToken({
  server,
  clientId,
  token,
  tokenTypeHint = "refresh_token",
  fetchFn = fetch,
}) {
  const base = normBase(server || DEFAULT_SERVER);
  const params = new URLSearchParams({
    token,
    client_id: clientId,
    token_type_hint: tokenTypeHint,
  });

  const res = await fetchFn(`${base}/oauth/revoke`, {
    method: "POST",
    credentials: "omit",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  }).catch(() => null);

  if (res && !res.ok && res.status !== 400 && res.status !== 404) {
    const raw = await res.text().catch(() => "");
    const err = new Error(`Token revocation failed (${res.status}): ${raw || res.statusText}`);
    err.status = res.status;
    throw err;
  }
}

function parseMcpJsonRpcPayload(payload) {
  if (typeof payload !== "string") {
    return payload;
  }
  const trimmed = payload.replace(/^\uFEFF/, "").trim();
  if (!trimmed) {
    throw new SyntaxError("Empty MCP response");
  }
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Fall through in case SSE framing is used
    }
  }
  const normalized = trimmed.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const isSse =
    /^(?:data|event|id|retry):/m.test(normalized) || normalized.startsWith(":");
  if (!isSse) {
    return JSON.parse(trimmed);
  }

  const blocks = normalized.split(/\n{2,}/);
  const events = [];
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).replace(/^ /, ""));
      }
    }
    if (dataLines.length === 0) continue;
    const rawEvent = dataLines.join("\n").trim();
    if (!rawEvent || rawEvent === "[DONE]") continue;
    try {
      events.push(JSON.parse(rawEvent));
    } catch {
      // Ignore non-JSON heartbeat/ping SSE payloads
    }
  }

  if (events.length === 0) {
    throw new SyntaxError("No valid JSON payload found in MCP SSE response");
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && typeof ev === "object" && ("result" in ev || "error" in ev)) {
      return ev;
    }
  }
  return events[events.length - 1];
}

function throwMcpRpcError(rpcError) {
  const code = rpcError?.code;
  const msg = rpcError?.message || `RPC Error ${code}`;
  if (code === -32001) {
    if (rpcError?.data?.type === "insufficient_scope") {
      const err = new Error(MSG_INSUFFICIENT_SCOPE);
      err.code = -32001;
      err.kind = "insufficient_scope";
      if (rpcError.data !== undefined) err.data = rpcError.data;
      throw err;
    }
    const err = new Error(MSG_PLAN_LIMIT);
    err.code = -32001;
    err.kind = "plan_limit";
    if (rpcError?.data !== undefined) err.data = rpcError.data;
    throw err;
  }
  if (code === 401) {
    const err = new Error("Signed out, sign in again");
    err.status = 401;
    throw err;
  }
  const err = new Error(msg);
  err.code = code;
  throw err;
}

export function parseMcpResult(payload) {
  const data = parseMcpJsonRpcPayload(payload);

  if (data?.error) {
    throwMcpRpcError(data.error);
  }

  const result = data?.result ?? data;
  const structured =
    result?.structuredContent &&
    typeof result.structuredContent === "object" &&
    !Array.isArray(result.structuredContent)
      ? result.structuredContent
      : null;

  let contentItem = null;
  let textMessage = "";
  if (Array.isArray(result?.content)) {
    for (const entry of result.content) {
      if (entry?.type !== "text" || typeof entry?.text !== "string") continue;
      const trimmed = entry.text.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          contentItem = contentItem ? { ...contentItem, ...parsed } : parsed;
        } else if (!textMessage) {
          textMessage = entry.text;
        }
      } catch {
        if (!textMessage) {
          textMessage = entry.text;
        }
      }
    }
  }

  const nestedItem =
    (contentItem?.item && typeof contentItem.item === "object" && !Array.isArray(contentItem.item)
      ? contentItem.item
      : null) ||
    (structured?.item && typeof structured.item === "object" && !Array.isArray(structured.item)
      ? structured.item
      : null) ||
    (result?.item && typeof result.item === "object" && !Array.isArray(result.item)
      ? result.item
      : null);

  const merged = {
    ...(result && typeof result === "object" && !Array.isArray(result) ? result : {}),
    ...(nestedItem || {}),
    ...(structured || {}),
    ...(contentItem || {}),
  };

  const pickNonEmpty = (...values) => {
    for (const val of values) {
      if (val === undefined || val === null) continue;
      const str = String(val).trim();
      if (str) return str;
    }
    return "";
  };

  const resolvedId = pickNonEmpty(
    contentItem?.id,
    contentItem?.item_id,
    structured?.id,
    structured?.item_id,
    nestedItem?.id,
    nestedItem?.item_id,
    result?.id,
    result?.item_id
  );
  const resolvedUrl = pickNonEmpty(
    contentItem?.url,
    structured?.url,
    nestedItem?.url,
    result?.url
  );
  const resolvedStatus =
    pickNonEmpty(
      contentItem?.status,
      structured?.status,
      nestedItem?.status,
      result?.status
    ) || "queued";

  const isNew = resolveIsNew(merged);
  return {
    id: resolvedId,
    url: resolvedUrl,
    status: resolvedStatus,
    is_new: isNew,
    message:
      (typeof merged.message === "string" && merged.message) ||
      textMessage ||
      (isNew
        ? "URL saved and enqueued for extraction."
        : "Existing URL updated with tags."),
  };
}

export function getExtApi() {
  return globalThis.browser ?? globalThis.chrome;
}

async function callMcpSaveUrl(base, token, url, tags, fetchFn) {
  const res = await fetchFn(`${base}/api/mcp`, {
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
        arguments: {
          url,
          tags,
        },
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

export async function verifyExpectedAccount(storageArea, expectedAccountId) {
  if (expectedAccountId === undefined) return true;
  const expected =
    typeof expectedAccountId === "string" ? expectedAccountId.trim() : "";
  if (!expected) {
    throw createAccountMismatchError();
  }
  const storage = getStorage(storageArea);
  if (!storage) {
    throw createAccountMismatchError();
  }
  const currentAccountId = await getCurrentAccountId(storage);
  if (!currentAccountId || currentAccountId !== expected) {
    throw createAccountMismatchError();
  }
  return true;
}

async function callMcpWithRefresh({
  base,
  tokenOrAuth,
  fetchFn,
  storageArea,
  clearOpts,
  expectedAccountId,
  clearOnUnauthorized = true,
  callFn,
}) {
  let authObj =
    typeof tokenOrAuth === "object" && tokenOrAuth !== null ? { ...tokenOrAuth } : null;
  let token = authObj ? authObj.accessToken || authObj.token || "" : String(tokenOrAuth || "");

  let resolvedAccountId = authObj
    ? deriveOAuthAccountId({ ...authObj, server: base })
    : null;
  if (authObj && resolvedAccountId && !authObj.accountId) {
    authObj.accountId = resolvedAccountId;
  }

  const ensureResolvedAccountId = async () => {
    if (!authObj) return null;
    if (!resolvedAccountId) {
      resolvedAccountId = await resolveOAuthAccountIdForRefresh(
        { ...authObj, server: base },
        storageArea
      );
      if (resolvedAccountId && !authObj.accountId) {
        authObj.accountId = resolvedAccountId;
      }
    }
    return resolvedAccountId;
  };

  const canModifyStoredAuth = async ({ allowWhenMissing = false } = {}) => {
    if (expectedAccountId !== undefined) {
      await verifyExpectedAccount(storageArea, expectedAccountId);
      return true;
    }
    if (!storageArea) return true;
    const stored = await getStoredAuth(storageArea);
    if (!stored) return allowWhenMissing;
    const storedAcct =
      deriveOAuthAccountId(stored) ?? (await deriveLegacyOAuthSessionAccountId(stored));
    const callAcct = resolvedAccountId ?? (await ensureResolvedAccountId());
    if (storedAcct && callAcct && storedAcct !== callAcct) return false;
    return true;
  };

  if (authObj?.refreshToken && authObj.expiresAt && Date.now() >= authObj.expiresAt - 60000) {
    try {
      await verifyExpectedAccount(storageArea, expectedAccountId);
      const hadStoredBeforeRefresh = Boolean(storageArea && (await getStoredAuth(storageArea)));
      await ensureResolvedAccountId();
      const refreshed = await refreshToken({
        server: base,
        clientId: authObj.clientId || "",
        refreshToken: authObj.refreshToken,
        fetchFn,
      });
      authObj.accessToken = refreshed.access_token;
      if (refreshed.refresh_token) authObj.refreshToken = refreshed.refresh_token;
      if (refreshed.expires_in) authObj.expiresAt = Date.now() + refreshed.expires_in * 1000;
      token = authObj.accessToken;
      if (await canModifyStoredAuth({ allowWhenMissing: !hadStoredBeforeRefresh })) {
        await setStoredAuth(authObj, storageArea);
      }
    } catch (preRefreshErr) {
      if (isAccountMismatchError(preRefreshErr)) {
        throw preRefreshErr;
      }
      // Fall through and try with existing access token
    }
  }

  try {
    await verifyExpectedAccount(storageArea, expectedAccountId);
    return await callFn(token);
  } catch (err) {
    if (isAccountMismatchError(err)) {
      throw err;
    }
    if (err.status === 401 && authObj?.refreshToken) {
      try {
        await verifyExpectedAccount(storageArea, expectedAccountId);
        await ensureResolvedAccountId();
        const refreshed = await refreshToken({
          server: base,
          clientId: authObj.clientId || "",
          refreshToken: authObj.refreshToken,
          fetchFn,
        });
        authObj.accessToken = refreshed.access_token;
        if (refreshed.refresh_token) authObj.refreshToken = refreshed.refresh_token;
        if (refreshed.expires_in) authObj.expiresAt = Date.now() + refreshed.expires_in * 1000;
        token = authObj.accessToken;
        if (await canModifyStoredAuth()) {
          await setStoredAuth(authObj, storageArea);
        }
      } catch (refreshErr) {
        if (isAccountMismatchError(refreshErr)) {
          throw refreshErr;
        }
        if (clearOnUnauthorized && (await canModifyStoredAuth())) {
          await clearAuthOnUnauthorized(clearOpts);
        }
        const signinErr = new Error("Signed out, sign in again");
        signinErr.status = 401;
        throw signinErr;
      }
      try {
        await verifyExpectedAccount(storageArea, expectedAccountId);
        return await callFn(token);
      } catch (retryErr) {
        if (isAccountMismatchError(retryErr)) {
          throw retryErr;
        }
        if (clearOnUnauthorized && retryErr.status === 401 && (await canModifyStoredAuth())) {
          await clearAuthOnUnauthorized(clearOpts);
        }
        throw retryErr;
      }
    }
    if (clearOnUnauthorized && err.status === 401 && (await canModifyStoredAuth())) {
      await clearAuthOnUnauthorized(clearOpts);
    }
    throw err;
  }
}

export async function saveViaMcp(
  server,
  tokenOrAuth,
  url,
  tags = [],
  fetchFn = fetch,
  storageArea = null,
  syncStorageArea = undefined,
  options = {}
) {
  const clearOpts = {
    local: storageArea ?? undefined,
    ...(syncStorageArea !== undefined ? { sync: syncStorageArea } : {}),
    mode: "oauth",
  };
  const base = normBase(server || tokenOrAuth?.server || DEFAULT_SERVER);
  return callMcpWithRefresh({
    base,
    tokenOrAuth,
    fetchFn,
    storageArea,
    clearOpts,
    expectedAccountId: options?.expectedAccountId,
    clearOnUnauthorized: options?.clearOnUnauthorized !== false,
    callFn: (token) => callMcpSaveUrl(base, token, url, tags, fetchFn),
  });
}

export async function callMcpSearch(base, token, query, limit = 20, fetchFn = fetch) {
  const res = await fetchFn(`${base}/api/mcp`, {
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
        name: "search_library",
        arguments: {
          query,
          limit,
        },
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
  return parseMcpSearchResult(text);
}

export function parseMcpSearchResult(payload) {
  const data = parseMcpJsonRpcPayload(payload);

  if (data?.error) {
    throwMcpRpcError(data.error);
  }

  const result = data?.result ?? data;

  if (Array.isArray(result?.content)) {
    const textEntry = result.content.find((c) => c?.type === "text" && c?.text);
    if (textEntry) {
      try {
        const parsed = JSON.parse(textEntry.text);
        return Array.isArray(parsed) ? parsed : (parsed.items || []);
      } catch {
        return [];
      }
    }
  }

  return Array.isArray(result?.items) ? result.items : (Array.isArray(result) ? result : []);
}

export async function searchViaMcp(
  server,
  tokenOrAuth,
  query,
  limit = 20,
  fetchFn = fetch,
  storageArea = null,
  options = {}
) {
  const base = normBase(server || tokenOrAuth?.server || DEFAULT_SERVER);
  return callMcpWithRefresh({
    base,
    tokenOrAuth,
    fetchFn,
    storageArea,
    clearOpts: { local: storageArea ?? undefined, mode: "oauth" },
    expectedAccountId: options?.expectedAccountId,
    callFn: (token) => callMcpSearch(base, token, query, limit, fetchFn),
  });
}

function getStorage(area) {
  if (area) return area;
  const extApi = getExtApi();
  if (extApi?.storage?.local) {
    return extApi.storage.local;
  }
  return null;
}

export async function getStoredAuth(storageArea) {
  const storage = getStorage(storageArea);
  if (!storage) return null;

  return new Promise((resolve) => {
    const res = storage.get([STORAGE_KEY], (result) => {
      resolve(result?.[STORAGE_KEY] || null);
    });
    if (res && typeof res.then === "function") {
      res.then((r) => resolve(r?.[STORAGE_KEY] || null));
    }
  });
}

export async function setStoredAuth(data, storageArea) {
  const storage = getStorage(storageArea);
  if (!storage) return;

  const server = normBase(data.server || DEFAULT_SERVER);
  const user = data.user || "";
  let accountId = deriveOAuthAccountId({
    server,
    user,
    accountId: data.accountId,
  });

  if (!accountId) {
    const existing = await getStoredAuth(storage);
    if (existing && sameOAuthServerAndUser(existing, { server, user })) {
      accountId =
        deriveOAuthAccountId(existing) ||
        (await deriveLegacyOAuthSessionAccountId(existing));
    }
  }

  if (!accountId) {
    accountId = await deriveLegacyOAuthSessionAccountId({
      server,
      user,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken,
    });
  }

  const authRecord = {
    server,
    clientId: data.clientId || "",
    accessToken: data.accessToken || "",
    refreshToken: data.refreshToken || "",
    expiresAt: data.expiresAt || (data.expiresIn ? Date.now() + data.expiresIn * 1000 : 0),
    user,
    ...(accountId ? { accountId } : {}),
  };

  await storageSet(storage, { [STORAGE_KEY]: authRecord });
  await storageRemove(storage, [SIGNED_OUT_KEY]);
}

export async function clearStoredAuth(storageArea) {
  const storage = getStorage(storageArea);
  if (!storage) return;

  await storageRemove(storage, [STORAGE_KEY, SIGNED_OUT_KEY]);
}

export async function clearSignedOutState({ local } = {}) {
  const localStore = local !== undefined ? local : (getExtApi()?.storage?.local ?? null);
  if (!localStore) return;
  await storageRemove(localStore, [SIGNED_OUT_KEY]);
}

/**
 * Clear stored OAuth and PAT credentials on HTTP 401 while keeping server URL,
 * pending save drafts, and the offline queue intact. Records kfmSignedOut so
 * reopening the extension restores the matching signed-out view.
 */
export async function clearAuthOnUnauthorized({ local, sync, mode } = {}) {
  const extApi = getExtApi();
  const localStore = local !== undefined ? local : (extApi?.storage?.local ?? null);
  const syncStore = sync !== undefined ? sync : (extApi?.storage?.sync ?? null);

  let resolvedMode = mode === "oauth" || mode === "pat" ? mode : null;
  let accountId = null;
  if (localStore) {
    const existing = await storageGet(localStore, [
      STORAGE_KEY,
      "workerUrl",
      "patToken",
      SIGNED_OUT_KEY,
    ]);
    if (!resolvedMode) {
      if (existing?.[STORAGE_KEY]?.accessToken || existing?.[STORAGE_KEY]) {
        resolvedMode = "oauth";
      } else if (existing?.patToken) {
        resolvedMode = "pat";
      } else if (
        existing?.[SIGNED_OUT_KEY]?.mode === "oauth" ||
        existing?.[SIGNED_OUT_KEY]?.mode === "pat"
      ) {
        resolvedMode = existing[SIGNED_OUT_KEY].mode;
      }
    }
    if (resolvedMode === "oauth" && existing?.[STORAGE_KEY]) {
      accountId = await deriveLegacyOAuthSessionAccountId(existing[STORAGE_KEY]);
    } else if (resolvedMode === "pat" && existing?.workerUrl && existing?.patToken) {
      accountId = await computePatAccountId(existing.workerUrl, existing.patToken);
    }
    if (!accountId) {
      accountId =
        (await computeAccountIdFromLocal(existing)) ||
        (typeof existing?.[SIGNED_OUT_KEY]?.accountId === "string"
          ? existing[SIGNED_OUT_KEY].accountId.trim() || null
          : null);
    }
  }

  const ops = [];
  if (localStore) {
    ops.push(storageRemove(localStore, [STORAGE_KEY, "patToken"]));
    if (resolvedMode) {
      ops.push(
        storageSet(localStore, {
          [SIGNED_OUT_KEY]: {
            mode: resolvedMode,
            at: Date.now(),
            accountId: accountId || null,
          },
        })
      );
    }
  }
  if (syncStore) {
    ops.push(storageRemove(syncStore, ["patToken"]));
  }
  await Promise.all(ops);
  return resolvedMode;
}
