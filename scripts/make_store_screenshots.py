#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Generate store listing screenshots for the Chrome Web Store and Mozilla Add-ons.

Uses Playwright to render the real popup.html from the built package in headless
Chromium with stubbed browser APIs and synthetic data only. Outputs framed
1280x800 PNG images with one-line captions.
"""

import os
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

from playwright.sync_api import sync_playwright

REPO_ROOT = Path(__file__).resolve().parent.parent
DIST_DIR = REPO_ROOT / "dist" / "extension"
STORE_DIR = REPO_ROOT / "browser-extension" / "store"
CHROME_ZIP = DIST_DIR / "keepfor-chrome-0.3.0.zip"

SCREENSHOTS = [
    {
        "filename": "screenshot-1-signin.png",
        "caption": "One-click sign-in to your personal Keepfor library",
        "auth_mode": "signin",
    },
    {
        "filename": "screenshot-2-save.png",
        "caption": "Save web pages and articles with optional tags",
        "auth_mode": "save",
    },
    {
        "filename": "screenshot-3-settings.png",
        "caption": "Self-hosted server and access token configuration",
        "auth_mode": "settings",
    },
]


def ensure_built_package() -> Path:
    if not CHROME_ZIP.exists():
        print("Chrome package not found, building first...")
        build_script = REPO_ROOT / "scripts" / "build_extension.py"
        subprocess.run(
            [sys.executable, str(build_script), "--out", str(DIST_DIR)],
            check=True,
        )
    return CHROME_ZIP


def get_png_dimensions(path: Path) -> tuple[int, int]:
    with open(path, "rb") as f:
        data = f.read(24)
        if data[:8] != b"\x89PNG\r\n\x1a\n":
            raise ValueError(f"Not a valid PNG file: {path}")
        width, height = struct.unpack(">II", data[16:24])
        return width, height


def make_wrapper_html(popup_path: str, caption: str) -> str:
    return f"""<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Screenshot Mockup</title>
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
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      box-sizing: border-box;
      overflow: hidden;
      user-select: none;
    }}
    .frame-card {{
      background: #ffffff;
      border-radius: 12px;
      box-shadow: 0 20px 25px -5px rgba(15, 23, 42, 0.12),
                  0 8px 10px -6px rgba(15, 23, 42, 0.08);
      border: 1px solid #cbd5e1;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }}
    .frame-header {{
      background: #f1f5f9;
      padding: 10px 14px;
      border-bottom: 1px solid #e2e8f0;
      display: flex;
      align-items: center;
      gap: 8px;
    }}
    .dots {{
      display: flex;
      gap: 6px;
    }}
    .dot {{
      width: 10px;
      height: 10px;
      border-radius: 50%;
    }}
    .dot-1 {{ background: #f87171; }}
    .dot-2 {{ background: #fbbf24; }}
    .dot-3 {{ background: #34d399; }}
    .title-bar {{
      font-size: 11px;
      color: #64748b;
      font-weight: 500;
      margin-left: 8px;
    }}
    iframe {{
      width: 320px;
      height: 360px;
      border: none;
      display: block;
    }}
    .caption {{
      margin-top: 32px;
      font-size: 22px;
      font-weight: 600;
      color: #1e293b;
      letter-spacing: -0.01em;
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
    <iframe id="popup-iframe" src="file://{popup_path}"></iframe>
  </div>
  <div class="caption">{caption}</div>
</body>
</html>"""


def generate_screenshots() -> None:
    zip_path = ensure_built_package()
    STORE_DIR.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory() as td:
        with zipfile.ZipFile(zip_path, "r") as zf:
            zf.extractall(td)

        popup_path = os.path.join(td, "popup.html")
        if not os.path.exists(popup_path):
            raise FileNotFoundError(f"popup.html not found: {popup_path}")

        with sync_playwright() as p:
            browser = p.chromium.launch(args=["--allow-file-access-from-files"])

            for spec in SCREENSHOTS:
                mode = spec["auth_mode"]
                caption = spec["caption"]
                out_path = STORE_DIR / spec["filename"]

                context = browser.new_context(
                    viewport={"width": 1280, "height": 800},
                    device_scale_factor=1,
                )

                if mode == "signin":
                    init_script = """
                        window.chrome = {
                          tabs: {
                            query: (q, cb) => cb([
                              { url: 'https://example.com/article', title: 'Example' }
                            ])
                          },
                          storage: {
                            local: { get: (k, cb) => cb({}) },
                            sync: { get: (k, cb) => cb({}) }
                          },
                          runtime: { sendMessage: () => {} },
                          sidePanel: { open: () => {} }
                        };
                    """
                elif mode == "save":
                    init_script = """
                        window.chrome = {
                          tabs: {
                            query: (q, cb) => cb([{
                              url: 'https://example.com/article',
                              title: 'Understanding Modern Web Architecture'
                            }])
                          },
                          storage: {
                            local: {
                              get: (k, cb) => cb({
                                kfmOAuth: {
                                  accessToken: 'mock_token',
                                  user: 'Keepfor User',
                                  server: 'https://app.keepfor.me'
                                }
                              })
                            },
                            sync: { get: (k, cb) => cb({}) }
                          },
                          runtime: { sendMessage: () => {} },
                          sidePanel: { open: () => {} }
                        };
                    """
                elif mode == "settings":
                    init_script = """
                        window.chrome = {
                          tabs: {
                            query: (q, cb) => cb([
                              { url: 'https://example.com/article', title: 'Example' }
                            ])
                          },
                          storage: {
                            local: { get: (k, cb) => cb({}) },
                            sync: {
                              get: (k, cb) => cb({
                                workerUrl: 'https://app.keepfor.me',
                                patToken: 'kfm_live_mock_token'
                              })
                            }
                          },
                          runtime: { sendMessage: () => {} },
                          sidePanel: { open: () => {} }
                        };
                    """
                else:
                    raise ValueError(f"Unknown auth mode: {mode}")

                context.add_init_script(init_script)
                page = context.new_page()

                wrapper_content = make_wrapper_html(popup_path, caption)
                wrapper_file = os.path.join(td, f"wrapper_{mode}.html")
                with open(wrapper_file, "w", encoding="utf-8") as wf:
                    wf.write(wrapper_content)

                page.goto(f"file://{wrapper_file}")
                page.wait_for_timeout(300)

                frame = page.frame_locator("#popup-iframe")

                if mode == "save":
                    frame.locator("#tags-input").fill("reading, engineering")
                    frame.locator("#status").evaluate(
                        """el => {
                            el.textContent = 'Saved to Keepfor';
                            el.className = 'status success';
                        }"""
                    )
                elif mode == "settings":
                    frame.locator("#toggle-config").click()
                    frame.locator("#worker-url").fill("https://app.keepfor.me")
                    frame.locator("#pat-token").fill(
                        "kfm_live_••••••••••••••••••••••••"
                    )

                page.wait_for_timeout(100)
                page.screenshot(path=str(out_path))

                w, h = get_png_dimensions(out_path)
                if (w, h) != (1280, 800):
                    raise ValueError(f"Expected 1280x800 but got {w}x{h}")

                sz = out_path.stat().st_size
                print(f"Generated {out_path.name} ({w}x{h}, {sz} bytes)")
                context.close()

            browser.close()


if __name__ == "__main__":
    generate_screenshots()
