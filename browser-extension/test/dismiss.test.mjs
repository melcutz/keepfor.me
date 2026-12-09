// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import { createFakeDocument } from "./fake-dom.mjs";
import {
  DISMISS_LABEL,
  attachDismiss,
  clearMessage,
  createDismissButton,
  setMessage,
} from "../lib/dismiss.js";

test("createDismissButton builds accessible button with x glyph", () => {
  const doc = createFakeDocument();
  let dismissed = 0;
  const btn = createDismissButton({
    doc,
    onDismiss: () => {
      dismissed += 1;
    },
  });

  assert.strictEqual(btn.tagName, "BUTTON");
  assert.strictEqual(btn.type, "button");
  assert.strictEqual(btn.getAttribute("type"), "button");
  assert.strictEqual(btn.getAttribute("aria-label"), DISMISS_LABEL);
  assert.strictEqual(btn.getAttribute("title"), DISMISS_LABEL);
  assert.strictEqual(btn.textContent, "\u00d7");

  btn.click();
  assert.strictEqual(dismissed, 1);
});

test("setMessage renders text and dismiss button, and clicking x clears and hides", () => {
  const doc = createFakeDocument();
  const box = doc.createElement("div");
  box.id = "status";
  doc.body.appendChild(box);

  let extraCleared = 0;
  setMessage(box, "Saved", {
    doc,
    className: "status success",
    dismissible: true,
    onDismiss: () => {
      extraCleared += 1;
    },
  });

  assert.strictEqual(box.style.display, "block");
  assert.strictEqual(box.classList.contains("status"), true);
  assert.strictEqual(box.classList.contains("success"), true);
  assert.strictEqual(box.classList.contains("has-dismiss"), true);
  assert.strictEqual(box.querySelector(".msg-text").textContent, "Saved");

  const btn = box.querySelector('button[aria-label="Dismiss"]');
  assert.ok(btn, "dismiss button should be rendered inside message element");
  assert.notStrictEqual(btn.style.display, "none");

  btn.click();
  assert.strictEqual(box.querySelector(".msg-text").textContent, "");
  assert.strictEqual(box.style.display, "none");
  assert.strictEqual(btn.style.display, "none");
  assert.strictEqual(extraCleared, 1);
});

test("setMessage with dismissible false hides dismiss button for transient progress", () => {
  const doc = createFakeDocument();
  const box = doc.createElement("div");
  doc.body.appendChild(box);

  setMessage(box, "Error happened", { doc, dismissible: true });
  const btn = box.querySelector('button[aria-label="Dismiss"]');
  assert.ok(btn);
  assert.notStrictEqual(btn.style.display, "none");

  setMessage(box, "Saving...", { doc, dismissible: false });
  assert.strictEqual(box.querySelector(".msg-text").textContent, "Saving...");
  assert.strictEqual(btn.style.display, "none");
  assert.strictEqual(box.classList.contains("has-dismiss"), false);

  setMessage(box, "Saved", { doc, dismissible: true });
  assert.strictEqual(box.querySelector(".msg-text").textContent, "Saved");
  assert.notStrictEqual(btn.style.display, "none");
});

test("setMessage empty string clears and hides without triggering onDismiss", () => {
  const doc = createFakeDocument();
  const box = doc.createElement("div");
  doc.body.appendChild(box);

  let dismissed = 0;
  setMessage(box, "Hello", {
    doc,
    dismissible: true,
    onDismiss: () => {
      dismissed += 1;
    },
  });
  setMessage(box, "", {
    doc,
    dismissible: true,
    onDismiss: () => {
      dismissed += 1;
    },
  });

  assert.strictEqual(box.style.display, "none");
  assert.strictEqual(dismissed, 0);
});

test("attachDismiss reuses existing button and does not stack duplicate handlers", () => {
  const doc = createFakeDocument();
  const banner = doc.createElement("div");
  const existingBtn = doc.createElement("button");
  existingBtn.id = "auth-error-dismiss";
  existingBtn.className = "auth-error-dismiss";
  existingBtn.type = "button";
  existingBtn.setAttribute("aria-label", "Dismiss");
  existingBtn.setAttribute("title", "Dismiss");
  existingBtn.textContent = "\u00d7";
  banner.appendChild(existingBtn);

  let firstCalls = 0;
  let secondCalls = 0;
  attachDismiss(banner, {
    doc,
    button: existingBtn,
    onDismiss: () => {
      firstCalls += 1;
    },
  });
  attachDismiss(banner, {
    doc,
    button: existingBtn,
    onDismiss: () => {
      secondCalls += 1;
    },
  });

  existingBtn.click();
  assert.strictEqual(firstCalls, 0);
  assert.strictEqual(secondCalls, 1);
  assert.strictEqual(banner.querySelectorAll('button[aria-label="Dismiss"]').length, 1);
});

test("clearMessage handles minimal fake elements without querySelector", () => {
  const el = { textContent: "old", style: {} };
  clearMessage(el);
  assert.strictEqual(el.textContent, "");
  assert.strictEqual(el.style.display, "none");
});
