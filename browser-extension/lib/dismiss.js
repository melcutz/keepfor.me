// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

export const DISMISS_LABEL = "Dismiss";

function resolveDoc(el, doc) {
  if (doc) return doc;
  if (el?.ownerDocument) return el.ownerDocument;
  if (typeof document !== "undefined") return document;
  return null;
}

function findDismissButton(el) {
  if (!el || typeof el.querySelector !== "function") return null;
  return (
    el.querySelector(".msg-dismiss") ||
    el.querySelector(".auth-error-dismiss") ||
    el.querySelector('button[aria-label="Dismiss"]')
  );
}

export function createDismissButton({
  doc,
  onDismiss: handler,
  className = "msg-dismiss",
  id,
} = {}) {
  const d = doc || (typeof document !== "undefined" ? document : null);
  if (!d || typeof d.createElement !== "function") return null;

  const btn = d.createElement("button");
  btn.type = "button";
  if (typeof btn.setAttribute === "function") {
    btn.setAttribute("type", "button");
    btn.setAttribute("aria-label", DISMISS_LABEL);
    btn.setAttribute("title", DISMISS_LABEL);
  }
  btn.ariaLabel = DISMISS_LABEL;
  btn.title = DISMISS_LABEL;
  btn.className = className;
  if (id) btn.id = id;
  btn.textContent = "\u00d7";
  btn._dismissHandler = typeof handler === "function" ? handler : null;

  if (typeof btn.addEventListener === "function") {
    btn._dismissBound = true;
    btn.addEventListener("click", (e) => {
      e?.preventDefault?.();
      e?.stopPropagation?.();
      btn._dismissHandler?.();
    });
  }
  return btn;
}

export function attachDismiss(
  el,
  { onDismiss: handler, doc, className = "msg-dismiss", button } = {}
) {
  if (!el) return null;
  const d = resolveDoc(el, doc);
  let btn = button || findDismissButton(el);

  if (btn) {
    btn.type = "button";
    if (typeof btn.setAttribute === "function") {
      btn.setAttribute("type", "button");
      btn.setAttribute("aria-label", DISMISS_LABEL);
      btn.setAttribute("title", DISMISS_LABEL);
    }
    btn.ariaLabel = DISMISS_LABEL;
    btn.title = DISMISS_LABEL;
    if (!btn.textContent) btn.textContent = "\u00d7";
    btn._dismissHandler = typeof handler === "function" ? handler : null;
    if (!btn._dismissBound && typeof btn.addEventListener === "function") {
      btn._dismissBound = true;
      btn.addEventListener("click", (e) => {
        e?.preventDefault?.();
        e?.stopPropagation?.();
        btn._dismissHandler?.();
      });
    }
    if (btn.style) btn.style.display = "inline-flex";
    return btn;
  }

  if (typeof el.appendChild !== "function") return null;
  btn = createDismissButton({ doc: d, onDismiss: handler, className });
  if (!btn) return null;
  el.appendChild(btn);
  if (btn.style) btn.style.display = "inline-flex";
  return btn;
}

export function clearMessage(el) {
  if (!el) return;
  const textEl =
    typeof el.querySelector === "function" ? el.querySelector(".msg-text") : null;
  if (textEl) {
    textEl.textContent = "";
  } else {
    el.textContent = "";
  }
  const btn = findDismissButton(el);
  if (btn?.style) {
    btn.style.display = "none";
  }
  el.classList?.remove?.("has-dismiss");
  if (el.style) {
    el.style.display = "none";
  }
}

export function setMessage(
  el,
  text,
  { className, dismissible = true, onDismiss, doc } = {}
) {
  if (!el) return null;
  if (className !== undefined) {
    el.className = className;
  }

  const msg = text == null ? "" : String(text);
  if (!msg) {
    clearMessage(el);
    return null;
  }

  const d = resolveDoc(el, doc);
  const canBuildDom =
    typeof el.querySelector === "function" &&
    typeof el.appendChild === "function" &&
    typeof d?.createElement === "function";

  if (!canBuildDom) {
    el.textContent = msg;
    if (el.style) el.style.display = "block";
    return null;
  }

  let textEl = el.querySelector(".msg-text");
  if (!textEl) {
    textEl = d.createElement("span");
    textEl.className = "msg-text";
    if (el.firstChild && typeof el.insertBefore === "function") {
      el.insertBefore(textEl, el.firstChild);
    } else {
      el.appendChild(textEl);
    }
  }
  textEl.textContent = msg;

  let btn = null;
  if (dismissible) {
    el.classList?.add?.("has-dismiss");
    btn = attachDismiss(el, {
      doc: d,
      onDismiss: () => {
        clearMessage(el);
        onDismiss?.();
      },
    });
  } else {
    el.classList?.remove?.("has-dismiss");
    const existing = findDismissButton(el);
    if (existing?.style) existing.style.display = "none";
  }

  if (el.style) el.style.display = "block";
  return btn;
}
