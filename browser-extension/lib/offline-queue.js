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

export function isNetworkError(err, { isOnline } = {}) {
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

function sanitizeQueueArray(raw, maxSize = MAX_QUEUE_SIZE) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (!entry || typeof entry.url !== "string") continue;
    const url = entry.url.trim();
    const norm = normalizeQueueUrl(url);
    if (!norm) continue;
    const existingIdx = out.findIndex((x) => normalizeQueueUrl(x.url) === norm);
    if (existingIdx !== -1) {
      out[existingIdx] = {
        ...out[existingIdx],
        title: out[existingIdx].title || String(entry.title || "").trim(),
        tags: mergeTags(out[existingIdx].tags, entry.tags),
      };
      continue;
    }
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push({
      id: String(entry.id || `q_${out.length + 1}`),
      url,
      title: String(entry.title || "").trim(),
      tags: normalizeTags(entry.tags),
      queuedAt: typeof entry.queuedAt === "number" ? entry.queuedAt : 0,
      attempts: Math.max(0, Number(entry.attempts) || 0),
      ...(typeof entry.nextRetryAt === "number" ? { nextRetryAt: entry.nextRetryAt } : {}),
    });
  }
  if (out.length > maxSize) {
    return out.slice(out.length - maxSize);
  }
  return out;
}

export function createOfflineQueue({
  storage,
  save,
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
  let storageLock = Promise.resolve();
  let retryTimerId = null;
  let passesThisWake = 0;
  let seq = 0;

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

  async function list() {
    return readQueue();
  }

  async function enqueueMany(entries, { schedule = true } = {}) {
    const listInput = Array.isArray(entries) ? entries : [];
    let added = [];
    const queue = await withStorageLock(async () => {
      let current = await readQueue();
      for (const entry of listInput) {
        if (!entry || typeof entry.url !== "string") continue;
        const rawUrl = entry.url.trim();
        const norm = normalizeQueueUrl(rawUrl);
        if (!norm) continue;
        const cleanTitle = String(entry.title || "").trim();
        const cleanTags = normalizeTags(entry.tags);

        const existingIdx = current.findIndex((x) => normalizeQueueUrl(x.url) === norm);
        if (existingIdx !== -1) {
          const prev = current[existingIdx];
          const updated = {
            ...prev,
            url: prev.url || rawUrl,
            title: cleanTitle || prev.title || "",
            tags: mergeTags(prev.tags, cleanTags),
            attempts: 0,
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

  async function remove(idOrUrl) {
    const targetNorm = normalizeQueueUrl(idOrUrl);
    const queue = await withStorageLock(async () => {
      const current = await readQueue();
      const filtered = current.filter(
        (item) => item.id !== idOrUrl && normalizeQueueUrl(item.url) !== targetNorm
      );
      return writeQueue(filtered);
    });
    if (queue.length === 0) {
      clearTimer();
    }
    await onQueueChange?.(queue);
    return queue;
  }

  async function clear() {
    clearTimer();
    const queue = await withStorageLock(async () => writeQueue([]));
    await onQueueChange?.(queue);
    return queue;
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
      return activeDrain;
    }

    activeDrain = (async () => {
      if (resetWake) {
        passesThisWake = 0;
      }
      if (fromTimer) {
        if (passesThisWake >= maxPassesPerWake) {
          const remainingNow = await list();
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
        const remainingNow = await list();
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

      const snapshot = await list();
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
      let earliestNextRetryAt = null;

      const limit = Math.min(snapshot.length, maxSize);
      for (let i = 0; i < limit; i++) {
        const item = snapshot[i];
        if (!isOnline()) {
          break;
        }
        if (respectBackoff && item.nextRetryAt && now() < item.nextRetryAt) {
          if (earliestNextRetryAt === null || item.nextRetryAt < earliestNextRetryAt) {
            earliestNextRetryAt = item.nextRetryAt;
          }
          continue;
        }

        try {
          const data = await saveFn(item);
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
        } catch (err) {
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

      const remainingItems = await list();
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
      activeDrain = null;
    });

    return activeDrain;
  }

  return {
    list,
    enqueue,
    enqueueMany,
    remove,
    clear,
    drain,
    clearTimer,
    resetWakeBudget: () => {
      passesThisWake = 0;
    },
    hasActiveTimer: () => retryTimerId !== null,
  };
}
