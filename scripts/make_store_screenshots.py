#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Generate store listing screenshots for the Chrome Web Store and Mozilla Add-ons.

Uses Playwright to render the real popup.html and popup.js from the built Chrome
and Firefox packages in headless Chromium with stubbed browser APIs, stubbed
network routes, and synthetic data only. Outputs framed 1280x800 PNG images with
one-line captions into browser-extension/store/chrome/ and
browser-extension/store/firefox/.
"""

from __future__ import annotations

import json
import math
import os
import re
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = REPO_ROOT / "browser-extension" / "manifest.json"
DIST_DIR = REPO_ROOT / "dist" / "extension"
STORE_DIR = REPO_ROOT / "browser-extension" / "store"

SYNTHETIC_SERVER = "https://app.keepfor.me"
SYNTHETIC_URL = "https://example.com/article"
SYNTHETIC_TITLE = "Understanding Modern Web Architecture"
SYNTHETIC_TAGS = "reading, architecture"
SYNTHETIC_USER = "Keepfor User"
SYNTHETIC_ITEM_ID = "item_123"
SYNTHETIC_QUEUED_ITEM = {
    "id": "q_1",
    "url": "https://example.com/earlier-post",
    "title": "Earlier Post",
    "tags": ["reading"],
    "queuedAt": 1700000000000,
    "attempts": 0,
}

EXPECTED_OFFLINE_MSG = "You're offline. Keepfor will save this when you're back online."
EXPECTED_QUEUE_WAITING_MSG = "2 saves waiting for connection"

POPUP_WIDTH = 320
POPUP_SCALE = 1.5

SCREENSHOTS = [
    {
        "filename": "screenshot-1-signed-in.png",
        "caption": "Save any page in one click",
        "state": "signed_in",
    },
    {
        "filename": "screenshot-2-saved.png",
        "caption": "Saved, with a link straight to your library",
        "state": "saved",
    },
    {
        "filename": "screenshot-3-already-in-library.png",
        "caption": "Already saved? We tell you, no duplicates",
        "state": "already_in_library",
    },
    {
        "filename": "screenshot-4-offline-queue.png",
        "caption": "Offline? We keep it and save it when you're back",
        "state": "offline_queue",
    },
    {
        "filename": "screenshot-5-signed-out.png",
        "caption": "Sign in with one click",
        "state": "signed_out",
    },
]

BROWSERS = ("chrome", "firefox")


def get_extension_version() -> str:
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    return manifest["version"]


def ensure_built_packages() -> dict[str, Path]:
    version = get_extension_version()
    packages = {
        "chrome": DIST_DIR / f"keepfor-chrome-{version}.zip",
        "firefox": DIST_DIR / f"keepfor-firefox-{version}.zip",
    }
    if not all(path.exists() for path in packages.values()):
        print("Extension packages not found, building first...")
        build_script = REPO_ROOT / "scripts" / "build_extension.py"
        subprocess.run(
            [sys.executable, str(build_script), "--out", str(DIST_DIR)],
            check=True,
        )
    for browser_name, path in packages.items():
        if not path.exists():
            raise FileNotFoundError(
                f"Expected {browser_name} package not found: {path}"
            )
    return packages


def get_png_dimensions(path: Path) -> tuple[int, int]:
    with open(path, "rb") as f:
        data = f.read(24)
        if data[:8] != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"Not a valid PNG file: {path}")
        width, height = struct.unpack(">II", data[16:24])
        return width, height


def make_wrapper_html(popup_path: str, caption: str) -> str:
    scaled_w = int(POPUP_WIDTH * POPUP_SCALE)
    initial_h = 380
    scaled_h = int(initial_h * POPUP_SCALE)
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Keepfor Extension Screenshot</title>
  <style>
    body {{
      margin: 0;
      width: 1280px;
      height: 800px;
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      background: radial-gradient(circle at 50% 35%, #f8fafc 0%, #e2e8f0 100%);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      box-sizing: border-box;
      overflow: hidden;
      user-select: none;
    }}
    .frame-card {{
      background: #ffffff;
      border-radius: 16px;
      box-shadow:
        0 25px 50px -12px rgba(15, 23, 42, 0.25),
        0 0 0 1px rgba(15, 23, 42, 0.08);
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }}
    .frame-header {{
      background: #f1f5f9;
      padding: 12px 18px;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      align-items: center;
      gap: 10px;
    }}
    .dots {{
      display: flex;
      gap: 8px;
    }}
    .dot {{
      width: 12px;
      height: 12px;
      border-radius: 50%;
    }}
    .dot-1 {{ background: #f87171; }}
    .dot-2 {{ background: #fbbf24; }}
    .dot-3 {{ background: #34d399; }}
    .title-bar {{
      font-size: 13px;
      color: #64748b;
      font-weight: 600;
      margin-left: 10px;
    }}
    .iframe-container {{
      width: {scaled_w}px;
      height: {scaled_h}px;
      overflow: hidden;
      background: #fcfbf8;
    }}
    iframe {{
      width: {POPUP_WIDTH}px;
      height: {initial_h}px;
      border: none;
      display: block;
      transform: scale({POPUP_SCALE});
      transform-origin: 0 0;
    }}
    .caption {{
      margin-top: 32px;
      font-size: 26px;
      font-weight: 700;
      color: #0f172a;
      letter-spacing: -0.02em;
      text-align: center;
    }}
  </style>
</head>
<body>
  <div class="frame-card">
    <div class="frame-header">
      <div class="dots">
        <div class="dot dot-1"></div>
        <div class="dot dot-2"></div>
        <div class="dot dot-3"></div>
      </div>
      <div class="title-bar">Keepfor.me Extension</div>
    </div>
    <div id="iframe-container" class="iframe-container">
      <iframe id="popup-iframe" src="file://{popup_path}"></iframe>
    </div>
  </div>
  <div class="caption">{caption}</div>
</body>
</html>"""


def build_init_script(*, browser_name: str, state: str) -> str:
    if state == "signed_out":
        initial_local_store: dict[str, object] = {}
    else:
        initial_local_store = {
            "kfmOAuth": {
                "accessToken": "mock_token",
                "user": SYNTHETIC_USER,
                "server": SYNTHETIC_SERVER,
            }
        }
        if state == "offline_queue":
            initial_local_store["kfmOfflineQueue"] = [SYNTHETIC_QUEUED_ITEM]

    has_side_panel = browser_name == "chrome"
    is_offline = state == "offline_queue"

    config_json = json.dumps(
        {
            "initialLocal": initial_local_store,
            "tab": {"url": SYNTHETIC_URL, "title": SYNTHETIC_TITLE},
            "hasSidePanel": has_side_panel,
            "isFirefox": browser_name == "firefox",
            "isOffline": is_offline,
        }
    )

    return f"""
(() => {{
  const cfg = {config_json};

  if (cfg.isOffline) {{
    Object.defineProperty(navigator, "onLine", {{
      configurable: true,
      get: () => false,
    }});
  }}

  function makeStorage(seed) {{
    const store = Object.assign({{}}, seed || {{}});
    function readKeys(keys) {{
      if (keys == null) {{
        return Object.assign({{}}, store);
      }}
      if (typeof keys === "string") {{
        return keys in store ? {{ [keys]: structuredClone(store[keys]) }} : {{}};
      }}
      if (Array.isArray(keys)) {{
        const out = {{}};
        for (const k of keys) {{
          if (k in store) out[k] = structuredClone(store[k]);
        }}
        return out;
      }}
      if (typeof keys === "object") {{
        const out = {{}};
        for (const [k, defVal] of Object.entries(keys)) {{
          out[k] = k in store ? structuredClone(store[k]) : defVal;
        }}
        return out;
      }}
      return {{}};
    }}
    return {{
      get(keys, cb) {{
        const res = readKeys(keys);
        if (typeof cb === "function") cb(res);
        return Promise.resolve(res);
      }},
      set(items, cb) {{
        if (items && typeof items === "object") {{
          for (const [k, v] of Object.entries(items)) {{
            store[k] = structuredClone(v);
          }}
        }}
        if (typeof cb === "function") cb();
        return Promise.resolve();
      }},
      remove(keys, cb) {{
        const list = Array.isArray(keys) ? keys : [keys];
        for (const k of list) {{
          delete store[k];
        }}
        if (typeof cb === "function") cb();
        return Promise.resolve();
      }},
    }};
  }}

  const chromeStub = {{
    tabs: {{
      query(_queryInfo, cb) {{
        const tabs = [Object.assign({{}}, cfg.tab)];
        if (typeof cb === "function") cb(tabs);
        return Promise.resolve(tabs);
      }},
      create() {{
        return Promise.resolve({{}});
      }},
    }},
    storage: {{
      local: makeStorage(cfg.initialLocal),
      sync: makeStorage({{}}),
    }},
    runtime: {{
      sendMessage(_msg, cb) {{
        if (typeof cb === "function") cb({{ ok: true }});
        return Promise.resolve({{ ok: true }});
      }},
    }},
    windows: {{
      WINDOW_ID_CURRENT: -2,
    }},
  }};

  if (cfg.hasSidePanel) {{
    chromeStub.sidePanel = {{
      open() {{
        return Promise.resolve();
      }},
    }};
  }}

  window.chrome = chromeStub;
  if (cfg.isFirefox) {{
    window.browser = chromeStub;
  }}
}})();
"""


def make_mcp_route_handler(state: str):
    def handle_route(route) -> None:
        url = route.request.url
        if url == f"{SYNTHETIC_SERVER}/api/mcp":
            if state == "offline_queue":
                route.abort("internetdisconnected")
                return

            try:
                req_data = route.request.post_data_json or {}
            except Exception:
                req_data = {}
            rpc_id = req_data.get("id", 1)

            if state == "saved":
                payload = {
                    "id": SYNTHETIC_ITEM_ID,
                    "url": SYNTHETIC_URL,
                    "status": "queued",
                    "is_new": True,
                    "message": "URL saved and enqueued for extraction.",
                }
            elif state == "already_in_library":
                payload = {
                    "id": SYNTHETIC_ITEM_ID,
                    "url": SYNTHETIC_URL,
                    "status": "ready",
                    "is_new": False,
                    "message": "Existing URL updated with tags.",
                }
            else:
                route.abort("failed")
                return

            rpc_response = {
                "jsonrpc": "2.0",
                "id": rpc_id,
                "result": {
                    "content": [
                        {
                            "type": "text",
                            "text": json.dumps(payload),
                        }
                    ]
                },
            }
            route.fulfill(
                status=200,
                content_type="application/json",
                body=json.dumps(rpc_response),
            )
            return

        # Never hit real external servers
        route.abort("internetdisconnected")

    return handle_route


def assert_footer_variant(frame, browser_name: str) -> None:
    open_library = frame.locator("#open-library")
    open_panel = frame.locator("#open-panel")

    if not open_library.is_visible():
        raise AssertionError(f"[{browser_name}] Expected #open-library to be visible")
    if open_library.inner_text().strip() != "Open library":
        raise AssertionError(
            f"[{browser_name}] Unexpected #open-library text: "
            f"{open_library.inner_text()!r}"
        )

    if browser_name == "chrome":
        if not open_panel.is_visible():
            raise AssertionError(
                "[chrome] Expected #open-panel ('Side panel') to be visible"
            )
        if open_panel.inner_text().strip() != "Side panel":
            raise AssertionError(
                f"[chrome] Unexpected #open-panel text: {open_panel.inner_text()!r}"
            )
    else:
        if open_panel.is_visible():
            raise AssertionError(
                "[firefox] Expected #open-panel ('Side panel') to be hidden"
            )


def fit_iframe_height(page, browser_name: str, state: str) -> None:
    iframe_el = page.locator("#popup-iframe").element_handle()
    if iframe_el is None:
        raise RuntimeError("Missing #popup-iframe element")
    content_frame = iframe_el.content_frame()
    if content_frame is None:
        raise RuntimeError("Missing #popup-iframe content frame")

    scroll_h = content_frame.evaluate(
        "() => Math.ceil(document.body.getBoundingClientRect().height)"
    )
    target_h = max(scroll_h, 180)
    scaled_h = math.ceil(target_h * POPUP_SCALE)
    page.evaluate(
        """([h, sh]) => {
            const iframe = document.getElementById('popup-iframe');
            const container = document.getElementById('iframe-container');
            iframe.style.height = h + 'px';
            container.style.height = sh + 'px';
        }""",
        [target_h, scaled_h],
    )
    page.wait_for_timeout(50)

    actual_scroll_h = content_frame.evaluate(
        "() => document.documentElement.scrollHeight"
    )
    if actual_scroll_h > target_h:
        raise AssertionError(
            f"[{browser_name}/{state}] Popup clipped: "
            f"scrollHeight={actual_scroll_h} > height={target_h}"
        )


def run_state_flow_and_assert(page, frame, browser_name: str, state: str) -> None:
    if state == "signed_out":
        signin_view = frame.locator("#signin-view")
        signin_btn = frame.locator("#signin-btn")
        signin_view.wait_for(state="visible", timeout=5000)
        if not signin_btn.is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected #signin-btn to be visible"
            )
        if "Sign in to Keepfor" not in signin_btn.inner_text():
            raise AssertionError(
                f"[{browser_name}/{state}] Unexpected #signin-btn text: "
                f"{signin_btn.inner_text()!r}"
            )
        return

    # States 1-4 are all signed-in main-view states
    main_view = frame.locator("#main-view")
    main_view.wait_for(state="visible", timeout=5000)
    assert_footer_variant(frame, browser_name)

    user_text = frame.locator("#user-display").inner_text().strip()
    if f"Signed in as {SYNTHETIC_USER}" not in user_text:
        raise AssertionError(
            f"[{browser_name}/{state}] Unexpected #user-display: {user_text!r}"
        )

    url_val = frame.locator("#url-input").input_value()
    if url_val != SYNTHETIC_URL:
        raise AssertionError(
            f"[{browser_name}/{state}] Expected #url-input={SYNTHETIC_URL!r}, "
            f"got {url_val!r}"
        )

    title_val = frame.locator("#title-input").input_value()
    if title_val != SYNTHETIC_TITLE:
        raise AssertionError(
            f"[{browser_name}/{state}] Expected #title-input="
            f"{SYNTHETIC_TITLE!r}, got {title_val!r}"
        )

    tags_input = frame.locator("#tags-input")
    tags_input.fill(SYNTHETIC_TAGS)
    if tags_input.input_value() != SYNTHETIC_TAGS:
        raise AssertionError(f"[{browser_name}/{state}] Failed to fill #tags-input")

    if state == "signed_in":
        if frame.locator("#status").is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected #status to be hidden"
            )
        return

    if state == "offline_queue":
        frame.locator("#queue-status .msg-text").wait_for(state="visible", timeout=5000)
        initial_q = frame.locator("#queue-status .msg-text").inner_text().strip()
        if initial_q != "1 save waiting for connection":
            raise AssertionError(
                f"[{browser_name}/{state}] Expected initial queue message "
                f"'1 save waiting for connection', got {initial_q!r}"
            )

    frame.locator("#save-btn").click()

    status_text_loc = frame.locator("#status-text")
    status_text_loc.wait_for(state="visible", timeout=5000)

    if state == "saved":
        frame.locator("#status.success").wait_for(state="visible", timeout=5000)
        got = status_text_loc.inner_text().strip()
        if got != "Saved":
            raise AssertionError(
                f"[{browser_name}/{state}] Expected status 'Saved', got {got!r}"
            )
        open_lib_link = frame.locator("#status-open-library")
        if not open_lib_link.is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected #status-open-library visible"
            )
        if open_lib_link.inner_text().strip() != "Open in library":
            raise AssertionError(
                f"[{browser_name}/{state}] Unexpected #status-open-library text"
            )
        if not frame.locator('#status button[aria-label="Dismiss"]').is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected dismiss button on #status"
            )

    elif state == "already_in_library":
        frame.locator("#status.success").wait_for(state="visible", timeout=5000)
        got = status_text_loc.inner_text().strip()
        if got != "Already in library":
            raise AssertionError(
                f"[{browser_name}/{state}] Expected status 'Already in library', "
                f"got {got!r}"
            )
        open_lib_link = frame.locator("#status-open-library")
        if not open_lib_link.is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected #status-open-library visible"
            )
        if open_lib_link.inner_text().strip() != "Open in library":
            raise AssertionError(
                f"[{browser_name}/{state}] Unexpected #status-open-library text"
            )
        if not frame.locator('#status button[aria-label="Dismiss"]').is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected dismiss button on #status"
            )

    elif state == "offline_queue":
        frame.locator("#status").wait_for(state="visible", timeout=5000)
        got_status = status_text_loc.inner_text().strip()
        if got_status != EXPECTED_OFFLINE_MSG:
            raise AssertionError(
                f"[{browser_name}/{state}] Expected status "
                f"{EXPECTED_OFFLINE_MSG!r}, got {got_status!r}"
            )
        if not frame.locator('#status button[aria-label="Dismiss"]').is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected dismiss button on #status"
            )

        q_text_loc = frame.locator("#queue-status .msg-text")
        q_text_loc.wait_for(state="visible", timeout=5000)
        got_q = q_text_loc.inner_text().strip()
        if got_q != EXPECTED_QUEUE_WAITING_MSG:
            raise AssertionError(
                f"[{browser_name}/{state}] Expected queue waiting message "
                f"{EXPECTED_QUEUE_WAITING_MSG!r}, got {got_q!r}"
            )
        if not frame.locator('#queue-status button[aria-label="Dismiss"]').is_visible():
            raise AssertionError(
                f"[{browser_name}/{state}] Expected dismiss button on #queue-status"
            )
        if frame.locator("#retry-actions.active").count() != 0:
            raise AssertionError(
                f"[{browser_name}/{state}] Expected #retry-actions inactive"
            )

    # Re-verify footer visibility after saving
    assert_footer_variant(frame, browser_name)


def generate_screenshots() -> None:
    packages = ensure_built_packages()

    with tempfile.TemporaryDirectory() as td:
        with sync_playwright() as p:
            browser = p.chromium.launch(args=["--allow-file-access-from-files"])

            for browser_name in BROWSERS:
                zip_path = packages[browser_name]
                ext_dir = Path(td) / browser_name
                ext_dir.mkdir(parents=True, exist_ok=True)
                with zipfile.ZipFile(zip_path, "r") as zf:
                    zf.extractall(ext_dir)

                popup_path = ext_dir / "popup.html"
                if not popup_path.exists():
                    raise FileNotFoundError(
                        f"popup.html not found in {browser_name} build: {popup_path}"
                    )

                out_dir = STORE_DIR / browser_name
                out_dir.mkdir(parents=True, exist_ok=True)

                for spec in SCREENSHOTS:
                    state = spec["state"]
                    caption = spec["caption"]
                    out_path = out_dir / spec["filename"]

                    context = browser.new_context(
                        viewport={"width": 1280, "height": 800},
                        device_scale_factor=1,
                    )
                    if state == "offline_queue":
                        context.set_offline(True)

                    context.route(
                        re.compile(r"^https?://"),
                        make_mcp_route_handler(state),
                    )
                    context.add_init_script(
                        build_init_script(browser_name=browser_name, state=state)
                    )

                    page = context.new_page()
                    wrapper_file = ext_dir / f"_wrapper_{state}.html"
                    wrapper_file.write_text(
                        make_wrapper_html(os.fspath(popup_path), caption),
                        encoding="utf-8",
                    )

                    page.goto(f"file://{wrapper_file}")
                    frame = page.frame_locator("#popup-iframe")

                    run_state_flow_and_assert(page, frame, browser_name, state)
                    fit_iframe_height(page, browser_name, state)

                    page.screenshot(path=str(out_path))

                    w, h = get_png_dimensions(out_path)
                    if (w, h) != (1280, 800):
                        raise ValueError(
                            f"Expected 1280x800 for {out_path} but got {w}x{h}"
                        )

                    sz = out_path.stat().st_size
                    print(
                        f"Generated {browser_name}/{out_path.name} "
                        f"({w}x{h}, {sz} bytes)"
                    )
                    context.close()

            browser.close()


if __name__ == "__main__":
    generate_screenshots()
