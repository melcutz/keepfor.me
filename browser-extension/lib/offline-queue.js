// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

export const QUEUE_STORAGE_KEY = "kfmOfflineQueue";
export const LAST_STORAGE_KEY = "kfmLast";
export const MAX_QUEUE_SIZE = 50;
export const MAX_ATTEMPTS = 5;
export const DEFAULT_MIN_DELAY_MS = 5000;
export const DEFAULT_BACKOFF_MS = [5000, 15000, 60000, 300000];
export const DEFAULT_MAX_PASSES_PER_WAKE = 5;

export const MSG_OFFLINE_SINGLE =
  "You're offline. Keepfor will save this when you're back online.";
export const MSG_UNREACHABLE_SINGLE =
  "Can't reach Keepfor right now. It will retry saving this automatically.";
export const MSG_OFFLINE_BATCH =
  "You're offline. Keepfor will save these when you're back online.";
export const MSG_UNREACHABLE_BATCH =
  "Can't reach Keepfor right now. It will retry saving these automatically.";
export const MSG_PLAN_LIMIT =
  "Couldn't save: your plan doesn't allow new saves right now (trial ended or daily limit reached). You're still signed in.";
export const MSG_INSUFFICIENT_SCOPE =
  "Couldn't save: this sign-in doesn't have permission to save. Sign in again to grant access.";

const NETWORK_ERROR_MSG_RE =
  /\b(failed to fetch|networkerror|load failed|fetch failed|network request failed|network error|internet disconnected|connection refused|connection reset)\b/i;

const NETWORK_ERROR_CODES = new Set([
  "ERR_NETWORK",
  "ECONNREFUSED",
  "ENOTFOUND",
  "ETIMEDOUT",
  "ECONNRESET",
  "EAI_AGAIN",
]);

export function resolveIsNew(record) {
  if (!record || typeof record !== "object") {
    return true;
  }
  const raw = record.is_new;
  if (raw === false || raw === 0) return false;
  if (raw === true || raw === 1) return true;
  if (typeof raw === "string") {
    const normalized = raw.trim().toLowerCase();
    if (normalized === "false" || normalized === "0") return false;
    if (normalized === "true" || normalized === "1") return true;
  }
  if (typeof record.status === "string" && record.status.trim().toLowerCase() === "exists") {
    return false;
  }
  return true;
}

export function isOnlineStatus(nav = typeof navigator !== "undefined" ? navigator : undefined) {
  return nav?.onLine !== false;
}

export function isAuthError(err) {
  return Boolean(
    err && (err.status === 401 || err.message === "Signed out, sign in again")
  );
}

export function isPlanLimitError(err) {
  return Boolean(err && err.kind === "plan_limit");
}

export function isInsufficientScopeError(err) {
  return Boolean(err && err.kind === "insufficient_scope");
}

export function isNonRetryableQueueError(err) {
  return isPlanLimitError(err) || isInsufficientScopeError(err);
}

export function createAccountMismatchError(message = "Account changed before save request") {
  const err = new Error(message);
  err.code = "ACCOUNT_MISMATCH";
  err.isAccountMismatch = true;
  return err;
}

export function isAccountMismatchError(err) {
  return Boolean(
    err && (err.isAccountMismatch === true || err.code === "ACCOUNT_MISMATCH")
  );
}

export function isNetworkError(err, { isOnline } = {}) {
  if (isAccountMismatchError(err)) {
    return false;
  }
  if (err && (isNonRetryableQueueError(err) || typeof err.code === "number")) {
    return false;
  }
  if (err && typeof err.status === "number" && err.status >= 100) {
    return false;
  }
  if (isOnline === false) {
    return true;
  }
  if (!err) {
    return false;
  }
  if (err.isNetworkError === true) {
    return true;
  }
  if (err.name === "AbortError" || err.name === "TimeoutError") {
    return true;
  }
  if (typeof err.code === "string" && NETWORK_ERROR_CODES.has(err.code)) {
    return true;
  }
  const isTypeErr = err instanceof TypeError || err.name === "TypeError";
  const msg = String(err.message || err || "");
  if (isTypeErr && NETWORK_ERROR_MSG_RE.test(msg)) {
    return true;
  }
  return false;
}

export function getFriendlyErrorMessage(err, { isOnline, batch = false } = {}) {
  if (isNetworkError(err, { isOnline })) {
    if (isOnline === false) {
      return batch ? MSG_OFFLINE_BATCH : MSG_OFFLINE_SINGLE;
    }
    return batch ? MSG_UNREACHABLE_BATCH : MSG_UNREACHABLE_SINGLE;
  }
  return String(err?.message || err || "Save failed");
}

export function formatQueueWaitingText(count) {
  const n = Math.max(0, Number(count) || 0);
  if (n === 0) return "";
  return n === 1
    ? "1 save waiting for connection"
    : `${n} saves waiting for connection`;
}

export function normalizeQueueUrl(rawUrl) {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname && parsed.pathname !== "/") {
      parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    }
    const serialized = parsed.toString();
    if (parsed.pathname === "/" && !parsed.search && !parsed.hash) {
      return serialized.replace(/\/+$/, "");
    }
    return serialized;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export function normalizeTags(tags) {
  const list = Array.isArray(tags)
    ? tags
    : typeof tags === "string"
      ? tags.split(",")
      : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const t = String(raw || "").trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function mergeTags(existingTags, newTags) {
  return normalizeTags([...normalizeTags(existingTags), ...normalizeTags(newTags)]);
}

export function getBackoffDelay(
  attempts,
  { backoffMs = DEFAULT_BACKOFF_MS, minDelayMs = DEFAULT_MIN_DELAY_MS } = {}
) {
  const delays = Array.isArray(backoffMs) && backoffMs.length ? backoffMs : DEFAULT_BACKOFF_MS;
  const idx = Math.max(0, Math.min((Number(attempts) || 1) - 1, delays.length - 1));
  const base = Number(delays[idx]) || minDelayMs;
  return Math.max(Number(minDelayMs) || 0, base);
}

function resolveStorage(storageOrGetter) {
  if (typeof storageOrGetter === "function") return storageOrGetter();
  if (storageOrGetter) return storageOrGetter;
  return globalThis.browser?.storage?.local ?? globalThis.chrome?.storage?.local ?? null;
}

export function storageGet(storageOrGetter, keys) {
  const storage = resolveStorage(storageOrGetter);
  if (!storage?.get) return Promise.resolve({});
  try {
    return new Promise((resolve) => {
      let settled = false;
      const maybePromise = storage.get(keys, (out) => {
        if (!settled) {
          settled = true;
          resolve(out || {});
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise
          .then((out) => {
            if (!settled) {
              settled = true;
              resolve(out || {});
            }
          })
          .catch(() => {
            if (!settled) {
              settled = true;
              resolve({});
            }
          });
      }
    });
  } catch {
    return Promise.resolve({});
  }
}

export function storageSet(storageOrGetter, items) {
  const storage = resolveStorage(storageOrGetter);
  if (!storage?.set) return Promise.resolve();
  try {
    return new Promise((resolve) => {
      let settled = false;
      const maybePromise = storage.set(items, () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise
          .then(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          })
          .catch(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
      }
    });
  } catch {
    return Promise.resolve();
  }
}

export function storageRemove(storageOrGetter, keys) {
  const storage = resolveStorage(storageOrGetter);
  if (!storage?.remove) return Promise.resolve();
  try {
    return new Promise((resolve) => {
      let settled = false;
      const maybePromise = storage.remove(keys, () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      if (maybePromise && typeof maybePromise.then === "function") {
        maybePromise
          .then(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          })
          .catch(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          });
      }
    });
  } catch {
    return Promise.resolve();
  }
}

export function sanitizeQueueItem(entry, fallbackId = "q_1") {
  if (!entry || typeof entry.url !== "string") return null;
  const url = entry.url.trim();
  const norm = normalizeQueueUrl(url);
  if (!norm) return null;
  const accountId =
    typeof entry.accountId === "string" ? entry.accountId.trim() : "";
  return {
    id: String(entry.id || fallbackId),
    url,
    title: String(entry.title || "").trim(),
    tags: normalizeTags(entry.tags),
    queuedAt: typeof entry.queuedAt === "number" ? entry.queuedAt : 0,
    attempts: Math.max(0, Number(entry.attempts) || 0),
    accountId,
    ...(typeof entry.nextRetryAt === "number" ? { nextRetryAt: entry.nextRetryAt } : {}),
  };
}

function sanitizeQueueArray(raw, maxSize = MAX_QUEUE_SIZE) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    const item = sanitizeQueueItem(entry, `q_${out.length + 1}`);
    if (!item) continue;
    const norm = normalizeQueueUrl(item.url);
    const dedupeKey = `${item.accountId}\0${norm}`;
    const existingIdx = out.findIndex(
      (x) => x.accountId === item.accountId && normalizeQueueUrl(x.url) === norm
    );
    if (existingIdx !== -1) {
      out[existingIdx] = {
        ...out[existingIdx],
        title: out[existingIdx].title || item.title,
        tags: mergeTags(out[existingIdx].tags, item.tags),
      };
      continue;
    }
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    out.push(item);
  }
  if (out.length > maxSize) {
    return out.slice(out.length - maxSize);
  }
  return out;
}

export function createOfflineQueue({
  storage,
  save,
  getAccountId = () => null,
  isOnline = () => isOnlineStatus(),
  now = () => Date.now(),
  setTimeoutFn = (...args) => globalThis.setTimeout(...args),
  clearTimeoutFn = (id) => globalThis.clearTimeout(id),
  maxSize = MAX_QUEUE_SIZE,
  maxAttempts = MAX_ATTEMPTS,
  backoffMs = DEFAULT_BACKOFF_MS,
  minDelayMs = DEFAULT_MIN_DELAY_MS,
  maxPassesPerWake = DEFAULT_MAX_PASSES_PER_WAKE,
  onQueueChange,
  onItemSaved,
  onItemDropped,
  onAuthError,
  onNonRetryableError,
} = {}) {
  let activeDrain = null;
  let activeDrainGeneration = -1;
  let drainGeneration = 0;
  let storageLock = Promise.resolve();
  let retryTimerId = null;
  let passesThisWake = 0;
  let seq = 0;

  async function resolveAccountId() {
    if (typeof getAccountId !== "function") return null;
    const raw = await getAccountId();
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    return trimmed || null;
  }

  function withStorageLock(fn) {
    const next = storageLock.then(fn, fn);
    storageLock = next.catch(() => {});
    return next;
  }

  function makeId() {
    seq += 1;
    return `q_${now()}_${seq}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function clearTimer() {
    if (retryTimerId !== null) {
      clearTimeoutFn(retryTimerId);
      retryTimerId = null;
    }
  }

  function invalidate() {
    drainGeneration += 1;
    clearTimer();
  }

  function armRetryTimer(delayMs) {
    clearTimer();
    if (!isOnline() || passesThisWake >= maxPassesPerWake) {
      return;
    }
    const wait = Math.max(Number(minDelayMs) || 0, Number(delayMs) || 0);
    retryTimerId = setTimeoutFn(() => {
      retryTimerId = null;
      drain({ fromTimer: true, respectBackoff: true }).catch(() => {});
    }, wait);
  }

  async function readQueue() {
    const res = await storageGet(storage, [QUEUE_STORAGE_KEY]);
    return sanitizeQueueArray(res?.[QUEUE_STORAGE_KEY], maxSize);
  }

  async function writeQueue(items) {
    const clean = sanitizeQueueArray(items, maxSize);
    await storageSet(storage, { [QUEUE_STORAGE_KEY]: clean });
    return clean;
  }

  async function listForAccount(accountId) {
    const target = typeof accountId === "string" ? accountId.trim() : "";
    if (!target) return [];
    const all = await readQueue();
    return all.filter((item) => item.accountId === target);
  }

  async function list(options = {}) {
    if (
      options &&
      typeof options === "object" &&
      Object.prototype.hasOwnProperty.call(options, "accountId")
    ) {
      return listForAccount(options.accountId);
    }
    const accountId = await resolveAccountId();
    return listForAccount(accountId);
  }

  async function enqueueMany(
    entries,
    { schedule = true, accountId: explicitAccountId } = {}
  ) {
    const activeAccountId =
      typeof explicitAccountId === "string" && explicitAccountId.trim()
        ? explicitAccountId.trim()
        : await resolveAccountId();
    if (!activeAccountId) {
      return { queue: [], added: [] };
    }

    const listInput = Array.isArray(entries) ? entries : [];
    let added = [];
    const fullQueue = await withStorageLock(async () => {
      let current = await readQueue();
      for (const entry of listInput) {
        if (!entry || typeof entry.url !== "string") continue;
        const rawUrl = entry.url.trim();
        const norm = normalizeQueueUrl(rawUrl);
        if (!norm) continue;
        const cleanTitle = String(entry.title || "").trim();
        const cleanTags = normalizeTags(entry.tags);

        const existingIdx = current.findIndex(
          (x) =>
            x.accountId === activeAccountId &&
            normalizeQueueUrl(x.url) === norm
        );
        if (existingIdx !== -1) {
          const prev = current[existingIdx];
          const updated = {
            ...prev,
            url: prev.url || rawUrl,
            title: cleanTitle || prev.title || "",
            tags: mergeTags(prev.tags, cleanTags),
            attempts: 0,
            accountId: activeAccountId,
          };
          delete updated.nextRetryAt;
          current[existingIdx] = updated;
          added.push(updated);
        } else {
          const item = {
            id: makeId(),
            url: rawUrl,
            title: cleanTitle,
            tags: cleanTags,
            queuedAt: now(),
            attempts: 0,
            accountId: activeAccountId,
          };
          current.push(item);
          added.push(item);
        }
      }
      if (current.length > maxSize) {
        current = current.slice(current.length - maxSize);
      }
      return writeQueue(current);
    });

    const queue = fullQueue.filter((item) => item.accountId === activeAccountId);
    await onQueueChange?.(queue);
    passesThisWake = 0;
    if (schedule && queue.length > 0 && isOnline()) {
      armRetryTimer(getBackoffDelay(1, { backoffMs, minDelayMs }));
    } else if (!isOnline() || queue.length === 0) {
      clearTimer();
    }
    return { queue, added };
  }

  async function enqueue(entry, options = {}) {
    const { added } = await enqueueMany([entry], options);
    return added[0] || null;
  }

  async function remove(idOrUrl, { accountId: explicitAccountId } = {}) {
    const activeAccountId =
      typeof explicitAccountId === "string" && explicitAccountId.trim()
        ? explicitAccountId.trim()
        : await resolveAccountId();
    const targetNorm = normalizeQueueUrl(idOrUrl);
    const fullQueue = await withStorageLock(async () => {
      const current = await readQueue();
      const filtered = current.filter((item) => {
        const sameAccount = activeAccountId
          ? item.accountId === activeAccountId
          : false;
        if (item.id === idOrUrl && (!activeAccountId || sameAccount)) {
          return false;
        }
        if (
          targetNorm &&
          sameAccount &&
          normalizeQueueUrl(item.url) === targetNorm
        ) {
          return false;
        }
        return true;
      });
      return writeQueue(filtered);
    });
    const queue = activeAccountId
      ? fullQueue.filter((item) => item.accountId === activeAccountId)
      : [];
    if (queue.length === 0) {
      clearTimer();
    }
    await onQueueChange?.(queue);
    return queue;
  }

  async function clear() {
    drainGeneration += 1;
    clearTimer();
    await withStorageLock(async () => {
      await storageRemove(storage, [QUEUE_STORAGE_KEY]);
      return [];
    });
    await onQueueChange?.([]);
    return [];
  }

  async function removeByIdUnderLock(id) {
    return withStorageLock(async () => {
      const current = await readQueue();
      const next = current.filter((x) => x.id !== id);
      return writeQueue(next);
    });
  }

  async function updateItemUnderLock(id, updater) {
    return withStorageLock(async () => {
      const current = await readQueue();
      const next = current.map((x) => (x.id === id ? updater(x) : x));
      return writeQueue(next);
    });
  }

  async function drain({
    save: saveOverride,
    respectBackoff = false,
    fromTimer = false,
    resetWake = false,
  } = {}) {
    if (activeDrain) {
      if (activeDrainGeneration === drainGeneration) {
        return activeDrain;
      }
      await activeDrain.catch(() => {});
    }

    const generation = drainGeneration;
    activeDrainGeneration = generation;

    activeDrain = (async () => {
      const drainAccountId = await resolveAccountId();
      if (!drainAccountId || generation !== drainGeneration) {
        clearTimer();
        return {
          attempted: 0,
          saved: 0,
          failed: 0,
          stoppedByAuth: false,
          offline: !isOnline(),
          remaining: 0,
          results: [],
        };
      }

      if (resetWake) {
        passesThisWake = 0;
      }
      if (fromTimer) {
        if (passesThisWake >= maxPassesPerWake) {
          const remainingNow = await listForAccount(drainAccountId);
          return {
            attempted: 0,
            saved: 0,
            failed: 0,
            stoppedByAuth: false,
            stoppedByWakeCap: true,
            offline: !isOnline(),
            remaining: remainingNow.length,
            results: [],
          };
        }
        passesThisWake += 1;
      }

      if (!isOnline()) {
        clearTimer();
        const remainingNow = await listForAccount(drainAccountId);
        return {
          attempted: 0,
          saved: 0,
          failed: 0,
          stoppedByAuth: false,
          offline: true,
          remaining: remainingNow.length,
          results: [],
        };
      }

      const snapshot = await listForAccount(drainAccountId);
      if (snapshot.length === 0) {
        clearTimer();
        return {
          attempted: 0,
          saved: 0,
          failed: 0,
          stoppedByAuth: false,
          offline: false,
          remaining: 0,
          results: [],
        };
      }

      const saveFn = saveOverride || save;
      if (typeof saveFn !== "function") {
        throw new Error("save function is required to drain offline queue");
      }

      const results = [];
      let attempted = 0;
      let saved = 0;
      let failed = 0;
      let stoppedByAuth = false;
      let stoppedByLimit = false;
      let aborted = false;
      let earliestNextRetryAt = null;

      const isDrainStillValid = async () => {
        if (generation !== drainGeneration) return false;
        const currentAccountId = await resolveAccountId();
        return currentAccountId === drainAccountId;
      };

      const limit = Math.min(snapshot.length, maxSize);
      for (let i = 0; i < limit; i++) {
        const item = snapshot[i];
        if (i > 0 && !(await isDrainStillValid())) {
          aborted = true;
          clearTimer();
          break;
        }
        if (!item.accountId || item.accountId !== drainAccountId) {
          continue;
        }
        if (!isOnline()) {
          break;
        }
        if (respectBackoff && item.nextRetryAt && now() < item.nextRetryAt) {
          if (earliestNextRetryAt === null || item.nextRetryAt < earliestNextRetryAt) {
            earliestNextRetryAt = item.nextRetryAt;
          }
          continue;
        }

        let data;
        let saveErr = null;
        try {
          data = await saveFn(item);
        } catch (err) {
          saveErr = err;
        }

        const currentAccountId = await resolveAccountId();
        const sameGeneration = generation === drainGeneration;
        const allowed401AfterSelfClear =
          Boolean(saveErr && isAuthError(saveErr)) &&
          sameGeneration &&
          currentAccountId === null;
        if (
          isAccountMismatchError(saveErr) ||
          !sameGeneration ||
          (currentAccountId !== drainAccountId && !allowed401AfterSelfClear)
        ) {
          aborted = true;
          clearTimer();
          break;
        }

        if (!saveErr) {
          const isNew = resolveIsNew(data);
          const savedId = data?.id ? String(data.id) : "";
          attempted += 1;
          saved += 1;
          await removeByIdUnderLock(item.id);
          await storageSet(storage, {
            [LAST_STORAGE_KEY]: {
              ok: true,
              url: item.url,
              ...(savedId ? { id: savedId } : {}),
              is_new: isNew,
              accountId: drainAccountId,
              at: now(),
            },
          });
          results.push({
            id: item.id,
            url: item.url,
            ok: true,
            is_new: isNew,
            data,
          });
          await onItemSaved?.(item, data);
        } else {
          const err = saveErr;
          if (isAuthError(err)) {
            stoppedByAuth = true;
            clearTimer();
            results.push({
              id: item.id,
              url: item.url,
              ok: false,
              authError: true,
              error: String(err.message || err),
            });
            await onAuthError?.(err, item);
            break;
          }

          if (isNonRetryableQueueError(err)) {
            stoppedByLimit = true;
            clearTimer();
            attempted += 1;
            failed += 1;
            const errMsg = getFriendlyErrorMessage(err, { isOnline: isOnline() });
            await storageSet(storage, {
              [LAST_STORAGE_KEY]: {
                ok: false,
                url: item.url,
                error: errMsg,
                errorKind: err.kind,
                ...(typeof err.code === "number" ? { code: err.code } : {}),
                accountId: drainAccountId,
                at: now(),
              },
            });
            results.push({
              id: item.id,
              url: item.url,
              ok: false,
              dropped: false,
              errorKind: err.kind,
              error: errMsg,
            });
            await onNonRetryableError?.(err, item, errMsg);
            break;
          }

          attempted += 1;
          failed += 1;
          const browserOnline = isOnline();
          const networkErr = isNetworkError(err, { isOnline: browserOnline });
          const nextAttempts = (item.attempts || 0) + 1;

          if (nextAttempts >= maxAttempts) {
            await removeByIdUnderLock(item.id);
            const errMsg = getFriendlyErrorMessage(err, { isOnline: browserOnline });
            await storageSet(storage, {
              [LAST_STORAGE_KEY]: {
                ok: false,
                url: item.url,
                error: errMsg,
                ...(typeof err?.status === "number" ? { status: err.status } : {}),
                accountId: drainAccountId,
                at: now(),
              },
            });
            results.push({
              id: item.id,
              url: item.url,
              ok: false,
              dropped: true,
              network: networkErr,
              attempts: nextAttempts,
              error: errMsg,
            });
            await onItemDropped?.(item, err, errMsg);
            if (networkErr) {
              break;
            }
          } else {
            const delay = getBackoffDelay(nextAttempts, { backoffMs, minDelayMs });
            const nextRetryAt = now() + delay;
            await updateItemUnderLock(item.id, (cur) => ({
              ...cur,
              attempts: nextAttempts,
              nextRetryAt,
            }));
            if (earliestNextRetryAt === null || nextRetryAt < earliestNextRetryAt) {
              earliestNextRetryAt = nextRetryAt;
            }
            results.push({
              id: item.id,
              url: item.url,
              ok: false,
              dropped: false,
              network: networkErr,
              attempts: nextAttempts,
              nextDelayMs: delay,
            });
            if (networkErr) {
              break;
            }
          }
        }
      }

      if (
        aborted ||
        generation !== drainGeneration ||
        (!stoppedByAuth && (await resolveAccountId()) !== drainAccountId)
      ) {
        clearTimer();
        return {
          attempted,
          saved,
          failed,
          stoppedByAuth,
          stoppedByLimit,
          aborted: true,
          offline: !isOnline(),
          remaining: 0,
          results,
        };
      }

      const remainingItems = await listForAccount(drainAccountId);
      await onQueueChange?.(remainingItems);

      if (
        remainingItems.length > 0 &&
        isOnline() &&
        !stoppedByAuth &&
        !stoppedByLimit &&
        passesThisWake < maxPassesPerWake
      ) {
        const delay =
          earliestNextRetryAt !== null
            ? Math.max(minDelayMs, earliestNextRetryAt - now())
            : minDelayMs;
        armRetryTimer(delay);
      } else {
        clearTimer();
      }

      return {
        attempted,
        saved,
        failed,
        stoppedByAuth,
        stoppedByLimit,
        offline: !isOnline(),
        remaining: remainingItems.length,
        results,
      };
    })().finally(() => {
      if (activeDrainGeneration === generation) {
        activeDrain = null;
      }
    });

    return activeDrain;
  }

  return {
    list,
    listForAccount,
    enqueue,
    enqueueMany,
    remove,
    clear,
    invalidate,
    drain,
    clearTimer,
    resetWakeBudget: () => {
      passesThisWake = 0;
    },
    hasActiveTimer: () => retryTimerId !== null,
  };
}
