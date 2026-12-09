// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import { isNetworkError, isOnlineStatus } from "./offline-queue.js";

// Shared fetch helpers. workerUrl normalized (no trailing slash). All calls use Bearer PAT.
export function normBase(u) { return (u || "").trim().replace(/\/+$/, ""); }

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

async function req(base, path, { method = "GET", body, pat } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    credentials: "omit",
    headers: {
      "Content-Type": "application/json",
      ...(pat ? { Authorization: `Bearer ${pat}` } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (!res.ok) {
    const err = new Error(parseApiError(res.status, await res.text()));
    err.status = res.status;
    throw err;
  }
  const ct = res.headers.get("content-type") || "";
  return ct.includes("json") ? res.json() : res.text();
}

export const saveOne = (base, pat, url, tags = []) =>
  req(base, "/api/save", { method: "POST", body: { url, tags }, pat });

// Concurrency-limited batch. onProgress(done, total, item, ok, err).
export async function saveMany(base, pat, items, { concurrency = 5, onProgress, saveFn } = {}) {
  const results = new Array(items.length);
  if (!isOnlineStatus()) {
    return items.map((item) => ({
      url: item.url,
      title: item.title || "",
      tags: item.tags || [],
      ok: false,
      network: true,
      skipped: true,
      error: "Network error",
    }));
  }
  let done = 0;
  let i = 0;
  let networkAborted = false;
  const processed = new Set();
  async function worker() {
    while (i < items.length && !networkAborted) {
      const idx = i++;
      const item = items[idx];
      processed.add(idx);
      try {
        const data = saveFn
          ? await saveFn(base, pat, item.url, item.tags || [])
          : await saveOne(base, pat, item.url, item.tags || []);
        results[idx] = {
          url: item.url,
          title: item.title || "",
          tags: item.tags || [],
          ok: true,
          data,
        };
        onProgress && onProgress(++done, items.length, item, true);
      } catch (err) {
        const network = isNetworkError(err, { isOnline: isOnlineStatus() });
        if (network) {
          networkAborted = true;
        }
        results[idx] = {
          url: item.url,
          title: item.title || "",
          tags: item.tags || [],
          ok: false,
          network,
          status: err?.status,
          err,
          error: network ? "Network error" : String(err.message || err),
        };
        onProgress && onProgress(++done, items.length, item, false, err);
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  for (let idx = 0; idx < items.length; idx++) {
    if (!processed.has(idx)) {
      const item = items[idx];
      results[idx] = {
        url: item.url,
        title: item.title || "",
        tags: item.tags || [],
        ok: false,
        network: true,
        skipped: true,
        error: "Network error",
      };
    }
  }
  return results;
}

export const searchLib = (base, pat, query, limit = 20) => {
  if (!base || !pat) throw new Error("Configure Worker URL + PAT first");
  return req(base, "/api/search", {
    method: "POST",
    body: { query, mode: "hybrid", limit },
    pat,
  });
};

export function isSkippableUrl(url) {
  return /^(chrome|edge|about|chrome-extension|moz-extension|brave|opera|file|view-source|data|javascript|blob):/i.test(
    url || ""
  );
}

export function dedupeByUrl(rows) {
  const seen = new Set();
  return rows.filter((r) => {
    const k = (r.url || "").trim().toLowerCase().replace(/\/+$/, "");
    if (!k || seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}
