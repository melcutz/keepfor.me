#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Automated Firefox smoke test for the Keepfor browser extension.

Runs steps 1-7 against a Keepfor server using Selenium + geckodriver:
  1. install     - install built Firefox zip as temporary add-on
  2. popup       - open popup in tab mode and verify signed-out view
  3. oauth_start - click Sign in and verify PKCE S256 OAuth login redirect
  4. sign_in     - sign in with qa+ credentials and approve consent
  5. save        - save a unique URL via the popup
  6. delete      - delete the exact saved item via MCP and verify removal
  7. cleanup     - delete any leftover smoke item and sign out

Credentials are read only from environment variables and are never printed
or logged. Selenium is imported lazily so pure helpers can be unit-tested
without a browser or selenium installed.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
import sys
import tempfile
import time
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib.parse import parse_qs, urljoin, urlparse

DEFAULT_SERVER = "https://app.keepfor.me"
DEFAULT_TARGET_BASE = "https://example.com/"
GECKO_ADDON_ID = "keepfor@keepfor.me"
DEFAULT_OVERALL_TIMEOUT = 240
DEFAULT_STEP_TIMEOUT = 30

EXIT_PASS = 0
EXIT_FAIL = 1
EXIT_GUARD_REFUSED = 2
EXIT_CREDS_MISSING = 3

STEP_NAMES = (
    "install",
    "popup",
    "oauth_start",
    "sign_in",
    "save",
    "delete",
    "cleanup",
)


@dataclass(frozen=True)
class SmokeConfig:
    """Runtime configuration derived from environment and CLI arguments."""

    email: str
    password: str
    server: str
    firefox_bin: str
    geckodriver_path: str


def normalize_server_url(server: str | None) -> str:
    """Validate and normalize the target Keepfor server base URL."""
    raw = (server or DEFAULT_SERVER).strip().rstrip("/")
    if not raw:
        raw = DEFAULT_SERVER
    parsed = urlparse(raw)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Server URL must be an http:// or https:// URL with a host")
    base_path = parsed.path.rstrip("/")
    return f"{parsed.scheme}://{parsed.netloc}{base_path}"


def is_qa_email(email: str | None) -> bool:
    """Return True only when the email local part contains 'qa+'."""
    if not email or not isinstance(email, str):
        return False
    stripped = email.strip()
    if "@" not in stripped:
        return False
    parts = stripped.split("@")
    if len(parts) != 2:
        return False
    local_part, domain = parts
    if not local_part or not domain or "." not in domain:
        return False
    return "qa+" in local_part.lower()


def load_config_from_env(env: Mapping[str, str] | None = None) -> SmokeConfig:
    """Load smoke configuration from environment variables."""
    source = os.environ if env is None else env
    return SmokeConfig(
        email=(source.get("KEEPFOR_FF_SMOKE_EMAIL") or "").strip(),
        password=source.get("KEEPFOR_FF_SMOKE_PASSWORD") or "",
        server=normalize_server_url(source.get("KEEPFOR_FF_SMOKE_SERVER")),
        firefox_bin=(source.get("FIREFOX_BIN") or "").strip(),
        geckodriver_path=(source.get("GECKODRIVER_PATH") or "").strip(),
    )


def generate_nonce() -> str:
    """Generate a URL-safe random nonce for isolating smoke test items."""
    return secrets.token_hex(8)


def build_smoke_target_url(nonce: str, base_url: str = DEFAULT_TARGET_BASE) -> str:
    """Build the unique target URL saved and deleted during a smoke run."""
    clean_nonce = (nonce or "").strip()
    if not clean_nonce:
        raise ValueError("nonce must be non-empty")
    parsed = urlparse(base_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("base_url must be a valid http(s) URL")
    path = parsed.path or "/"
    return f"{parsed.scheme}://{parsed.netloc}{path}?keepfor_ff_smoke={clean_nonce}"


def build_uuids_pref(addon_id: str, uuid_str: str) -> str:
    """Build JSON string for Firefox extensions.webextensions.uuids preference."""
    return json.dumps({addon_id: uuid_str})


def sanitize_reason(text: str, secrets_to_redact: Sequence[str] = ()) -> str:
    """Remove any sensitive strings from a status reason before printing."""
    cleaned = str(text or "").strip()
    for secret in secrets_to_redact:
        if secret and secret in cleaned:
            cleaned = cleaned.replace(secret, "[REDACTED]")
    return cleaned


def extract_item_id_from_library_href(href: str | None) -> str | None:
    """Extract the item ID from a '#status-open-library' href if present."""
    if not href or href == "#":
        return None
    parsed = urlparse(href)
    match = re.search(r"/items/([^/?#]+)$", parsed.path)
    return match.group(1) if match else None


def _origin(parsed_url: Any) -> str:
    return f"{parsed_url.scheme.lower()}://{parsed_url.netloc.lower()}"


def extract_oauth_authorize_url(
    current_url: str, expected_server: str
) -> tuple[str | None, str]:
    """Resolve /oauth/authorize URL from direct authorize or /auth/login?next=..."""
    if not current_url:
        return None, "Auth window URL is empty"
    parsed = urlparse(current_url)
    expected = urlparse(normalize_server_url(expected_server))
    if _origin(parsed) != _origin(expected):
        return None, f"Unexpected auth origin: {_origin(parsed)}"

    expected_base_path = expected.path.rstrip("/")
    rel_path = parsed.path
    if expected_base_path and rel_path.startswith(expected_base_path):
        rel_path = rel_path[len(expected_base_path) :] or "/"

    if rel_path == "/oauth/authorize":
        return current_url, "direct"

    if rel_path == "/auth/login":
        qs = parse_qs(parsed.query)
        next_vals = qs.get("next") or []
        if not next_vals or not next_vals[0]:
            return None, "Login redirect is missing next parameter"
        raw_next = next_vals[0]
        resolved = urljoin(f"{_origin(expected)}/", raw_next)
        next_parsed = urlparse(resolved)
        if _origin(next_parsed) != _origin(expected):
            return None, "Login next parameter points outside expected server"
        next_rel = next_parsed.path
        if expected_base_path and next_rel.startswith(expected_base_path):
            next_rel = next_rel[len(expected_base_path) :] or "/"
        if next_rel != "/oauth/authorize":
            return None, f"Login next path is {next_rel}, expected /oauth/authorize"
        return resolved, "login_redirect"

    return None, f"Unexpected auth path: {rel_path}"


def validate_pkce_authorize_url(
    current_url: str, expected_server: str
) -> tuple[bool, str]:
    """Validate OAuth PKCE S256 protocol params without exposing secret values."""
    authorize_url, mode_or_err = extract_oauth_authorize_url(
        current_url, expected_server
    )
    if not authorize_url:
        return False, mode_or_err

    params = parse_qs(urlparse(authorize_url).query)
    if params.get("response_type") != ["code"]:
        return False, "Missing or invalid response_type (expected code)"
    if params.get("code_challenge_method") != ["S256"]:
        return False, "Missing or invalid code_challenge_method (expected S256)"

    challenge = (params.get("code_challenge") or [""])[0]
    if not challenge:
        return False, "Missing code_challenge parameter"

    state = (params.get("state") or [""])[0]
    if not state:
        return False, "Missing state parameter"

    client_id = (params.get("client_id") or [""])[0]
    if not client_id:
        return False, "Missing client_id parameter"

    scope_str = (params.get("scope") or [""])[0]
    scopes = set(scope_str.split())
    if "offline_access" not in scopes:
        return False, "Scope is missing offline_access"

    redirect_uri = (params.get("redirect_uri") or [""])[0]
    if not redirect_uri:
        return False, "Missing redirect_uri parameter"
    redir_parsed = urlparse(redirect_uri)
    allowed_schemes = ("https", "http", "moz-extension")
    if redir_parsed.scheme not in allowed_schemes or not redir_parsed.netloc:
        return False, "Invalid redirect_uri format"

    return (
        True,
        f"Verified {mode_or_err} to /oauth/authorize "
        "(PKCE S256, offline_access, extension redirect_uri)",
    )


def compute_exit_code(
    steps: Sequence[Mapping[str, Any]], *, guard_refused: bool = False
) -> int:
    """Aggregate step outcomes into exit code (0=pass, 1=fail, 2=guard, 3=no creds)."""
    if any(step.get("status") == "FAIL" for step in steps):
        return EXIT_FAIL
    if guard_refused:
        return EXIT_GUARD_REFUSED
    if any(step.get("status") == "SKIP" for step in steps):
        return EXIT_CREDS_MISSING
    return EXIT_PASS


def format_report(
    steps: Sequence[Mapping[str, Any]],
    *,
    server: str,
    headless: bool,
    guard_refused: bool = False,
    extra: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Create a secret-free JSON report dictionary."""
    report: dict[str, Any] = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "server": server,
        "headless": headless,
        "exit_code": compute_exit_code(steps, guard_refused=guard_refused),
        "steps": [dict(s) for s in steps],
    }
    if extra:
        report.update(dict(extra))
    return report


def _build_geckodriver_env(env: Mapping[str, str] | None = None) -> dict[str, str]:
    """Build geckodriver env with system access enabled and smoke secrets stripped."""
    source = os.environ if env is None else env
    clean = {k: v for k, v in source.items() if not k.startswith("KEEPFOR_FF_SMOKE_")}
    clean["MOZ_REMOTE_ALLOW_SYSTEM_ACCESS"] = "1"
    return clean


def _install_temp_addon(driver: Any, addon_path: Path) -> str:
    if hasattr(driver, "install_web_extension"):
        ext = driver.install_web_extension(str(addon_path), permanent=False)
        return str(getattr(ext, "id", ext) or "")
    return str(driver.install_addon(str(addon_path), temporary=True) or "")


def _import_selenium() -> tuple[Any, Any, Any, Any, Any]:
    from selenium import webdriver
    from selenium.webdriver.common.by import By
    from selenium.webdriver.firefox.options import Options
    from selenium.webdriver.firefox.service import Service
    from selenium.webdriver.support.ui import WebDriverWait

    return webdriver, Options, Service, By, WebDriverWait


def _remaining_timeout(deadline: float, cap: float = DEFAULT_STEP_TIMEOUT) -> float:
    rem = deadline - time.monotonic()
    if rem <= 0:
        raise TimeoutError("Overall smoke test timeout exceeded")
    return min(cap, rem)


def _build_firefox_addon(out_dir: Path) -> Path:
    repo_root = Path(__file__).resolve().parent.parent
    source_dir = repo_root / "browser-extension"
    if str(repo_root) not in sys.path:
        sys.path.insert(0, str(repo_root))
    from scripts.build_extension import run_build

    rc = run_build(source_dir=source_dir, out_dir=out_dir, check_only=False, store=True)
    if rc != 0:
        raise RuntimeError(f"build_extension failed with exit code {rc}")
    matches = sorted(out_dir.glob("keepfor-firefox-*.zip"))
    if not matches:
        raise FileNotFoundError(f"No keepfor-firefox-*.zip produced in {out_dir}")
    return matches[0]


def _step_entry(name: str, status: str, reason: str, start_ts: float) -> dict[str, Any]:
    return {
        "name": name,
        "status": status,
        "reason": reason,
        "duration_ms": int((time.monotonic() - start_ts) * 1000),
    }


def _mcp_call_in_popup(
    driver: Any, server: str, tool_name: str, arguments: dict[str, Any], timeout: float
) -> dict[str, Any]:
    """Execute an MCP JSON-RPC call using the extension's stored OAuth token."""
    driver.set_script_timeout(max(5, int(timeout)))
    script = """
    const [server, toolName, toolArgs, done] = arguments;
    (async () => {
      try {
        const api = globalThis.browser ?? globalThis.chrome;
        const stored = await api.storage.local.get(["kfmOAuth"]);
        const auth = stored?.kfmOAuth;
        if (!auth?.accessToken) {
          done({ ok: false, error: "No stored OAuth accessToken" });
          return;
        }
        const base = (auth.server || server || "").replace(/\\/+$/, "");
        const res = await fetch(`${base}/api/mcp`, {
          method: "POST",
          credentials: "omit",
          headers: {
            "Authorization": `Bearer ${auth.accessToken}`,
            "Content-Type": "application/json",
            "Accept": "application/json, text/event-stream"
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: Date.now(),
            method: "tools/call",
            params: { name: toolName, arguments: toolArgs }
          })
        });
        const text = await res.text();
        if (!res.ok) {
          done({ ok: false, status: res.status, error: `HTTP ${res.status}` });
          return;
        }
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch {
          const lines = text.split(/\\r?\\n/).filter(l => l.startsWith("data:"));
          for (let i = lines.length - 1; i >= 0; i--) {
            try {
              parsed = JSON.parse(lines[i].slice(5).trim());
              break;
            } catch {}
          }
        }
        if (!parsed) {
          done({ ok: false, error: "Unparseable MCP response" });
          return;
        }
        if (parsed.error) {
          done({ ok: false, error: parsed.error.message || "MCP RPC error" });
          return;
        }
        const result = parsed.result ?? parsed;
        let payload = result;
        if (Array.isArray(result?.content)) {
          const txt = result.content.find(c => c?.type === "text" && c?.text);
          if (txt) {
            try { payload = JSON.parse(txt.text); } catch {}
          }
        }
        done({ ok: true, payload });
      } catch (err) {
        done({ ok: false, error: String(err?.message || err) });
      }
    })();
    """
    res = driver.execute_async_script(script, server, tool_name, arguments)
    if not isinstance(res, dict) or not res.get("ok"):
        raise RuntimeError((res or {}).get("error") or f"MCP {tool_name} failed")
    return res.get("payload") or {}


def _find_matching_smoke_items(
    driver: Any, server: str, target_url: str, timeout: float
) -> list[dict[str, Any]]:
    payload = _mcp_call_in_popup(
        driver, server, "find_item", {"url": target_url, "limit": 20}, timeout
    )
    items = payload.get("items") or []
    matched = [
        it for it in items if isinstance(it, dict) and it.get("url") == target_url
    ]
    if matched:
        return matched
    listed = _mcp_call_in_popup(
        driver, server, "list_items", {"sort": "saved", "limit": 50}, timeout
    )
    return [
        it
        for it in (listed.get("items") or [])
        if isinstance(it, dict) and it.get("url") == target_url
    ]


def _click_consent_if_present(driver: Any, by_cls: Any) -> bool:
    """Approve OAuth consent page if the server presents one."""
    selectors = [
        (by_cls.CSS_SELECTOR, 'button[name="decision"][value="approve"]'),
        (by_cls.CSS_SELECTOR, 'button[name="decision"][value="allow"]'),
        (by_cls.CSS_SELECTOR, 'button[value="approve"]'),
        (by_cls.CSS_SELECTOR, 'button[value="allow"]'),
        (by_cls.CSS_SELECTOR, 'input[type="submit"][value*="Approve" i]'),
        (by_cls.CSS_SELECTOR, 'input[type="submit"][value*="Allow" i]'),
        (by_cls.CSS_SELECTOR, 'input[type="submit"][value*="Authorize" i]'),
        (by_cls.CSS_SELECTOR, 'form button[type="submit"]'),
        (by_cls.CSS_SELECTOR, 'form input[type="submit"]'),
    ]
    for locator in selectors:
        elems = driver.find_elements(*locator)
        for el in elems:
            if not el.is_displayed() or not el.is_enabled():
                continue
            label = (el.text or el.get_attribute("value") or "").strip().lower()
            if any(bad in label for bad in ("deny", "cancel", "reject", "decline")):
                continue
            el.click()
            return True
    return False


def _set_custom_server_in_popup(driver: Any, server: str) -> None:
    if normalize_server_url(server) == DEFAULT_SERVER:
        return
    driver.execute_script(
        """
        const workerInput = document.getElementById("worker-url");
        if (workerInput) workerInput.value = arguments[0];
        """,
        server,
    )


def _skip_remaining(steps: list[dict[str, Any]], start_idx: int, reason: str) -> None:
    for rest in STEP_NAMES[start_idx:]:
        steps.append(_step_entry(rest, "SKIP", reason, time.monotonic()))


def run_smoke(
    *,
    config: SmokeConfig,
    addon_path: Path | None = None,
    headless: bool = True,
    overall_timeout: int = DEFAULT_OVERALL_TIMEOUT,
) -> tuple[int, dict[str, Any]]:
    """Run the Firefox extension smoke suite and return (exit_code, report)."""
    secrets_to_redact = [s for s in (config.password, config.email) if s]

    # Safety guard: refuse if an email is configured without 'qa+' in local part.
    if config.email and not is_qa_email(config.email):
        guard_reason = (
            "Refused: KEEPFOR_FF_SMOKE_EMAIL local part does not contain 'qa+'"
        )
        steps = [
            {"name": name, "status": "SKIP", "reason": guard_reason, "duration_ms": 0}
            for name in STEP_NAMES
        ]
        report = format_report(
            steps,
            server=config.server,
            headless=headless,
            guard_refused=True,
        )
        return EXIT_GUARD_REFUSED, report

    webdriver, options_cls, service_cls, by_cls, wait_cls = _import_selenium()
    deadline = time.monotonic() + overall_timeout
    steps: list[dict[str, Any]] = []
    pinned_uuid = str(uuid.uuid4())
    driver = None
    popup_handle: str | None = None
    auth_handle: str | None = None
    target_url: str | None = None
    signed_in = False
    saved_item_id: str | None = None

    with tempfile.TemporaryDirectory(prefix="keepfor-ff-smoke-") as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        try:
            # Step 1: install
            t0 = time.monotonic()
            try:
                resolved_addon = (
                    addon_path
                    if addon_path is not None
                    else _build_firefox_addon(tmp_dir)
                )
                if not resolved_addon.exists():
                    raise FileNotFoundError(
                        f"Extension package not found: {resolved_addon}"
                    )

                options = options_cls()
                if headless:
                    options.add_argument("-headless")
                if config.firefox_bin:
                    options.binary_location = config.firefox_bin
                options.set_preference(
                    "extensions.webextensions.uuids",
                    build_uuids_pref(GECKO_ADDON_ID, pinned_uuid),
                )
                options.set_preference("browser.tabs.warnOnClose", False)

                service_env = _build_geckodriver_env()
                service = (
                    service_cls(
                        executable_path=config.geckodriver_path, env=service_env
                    )
                    if config.geckodriver_path
                    else service_cls(env=service_env)
                )
                driver = webdriver.Firefox(options=options, service=service)
                driver.set_page_load_timeout(45)
                installed_id = _install_temp_addon(driver, resolved_addon)
                if not installed_id:
                    raise RuntimeError("install_addon returned empty add-on ID")
                steps.append(
                    _step_entry(
                        "install",
                        "PASS",
                        f"Installed temporary add-on ({installed_id})",
                        t0,
                    )
                )
            except Exception as exc:
                steps.append(
                    _step_entry(
                        "install",
                        "FAIL",
                        sanitize_reason(str(exc), secrets_to_redact),
                        t0,
                    )
                )
                _skip_remaining(steps, 1, "Skipped after install failure")
                report = format_report(steps, server=config.server, headless=headless)
                return compute_exit_code(steps), report

            # Step 2: popup
            t0 = time.monotonic()
            popup_url = f"moz-extension://{pinned_uuid}/popup.html"
            try:
                driver.get(popup_url)
                popup_handle = driver.current_window_handle
                wait_cls(driver, _remaining_timeout(deadline)).until(
                    lambda d: (
                        d.find_element(by_cls.ID, "signin-view").is_displayed()
                        and d.find_element(by_cls.ID, "signin-btn").is_displayed()
                    )
                )
                btn_text = driver.find_element(by_cls.ID, "signin-btn").text.strip()
                if "Sign in" not in btn_text:
                    raise AssertionError(
                        f"Unexpected sign-in button text: {btn_text!r}"
                    )
                steps.append(
                    _step_entry(
                        "popup",
                        "PASS",
                        "Popup rendered signed-out view with Sign in button",
                        t0,
                    )
                )
            except Exception as exc:
                steps.append(
                    _step_entry(
                        "popup",
                        "FAIL",
                        sanitize_reason(str(exc), secrets_to_redact),
                        t0,
                    )
                )
                _skip_remaining(steps, 2, "Skipped after popup failure")
                report = format_report(steps, server=config.server, headless=headless)
                return compute_exit_code(steps), report

            # Step 3: oauth_start
            t0 = time.monotonic()
            try:
                _set_custom_server_in_popup(driver, config.server)
                before_handles = list(driver.window_handles)
                driver.find_element(by_cls.ID, "signin-btn").click()

                wait_cls(driver, _remaining_timeout(deadline)).until(
                    lambda d: len(d.window_handles) > len(before_handles)
                )
                new_handles = [
                    h for h in driver.window_handles if h not in before_handles
                ]
                auth_handle = new_handles[0]
                driver.switch_to.window(auth_handle)

                expected_origin = _origin(urlparse(config.server))
                wait_cls(driver, _remaining_timeout(deadline)).until(
                    lambda d: d.current_url.startswith(expected_origin)
                )
                wait_cls(driver, _remaining_timeout(deadline)).until(
                    lambda d: (
                        "/auth/login" in d.current_url
                        or "/oauth/authorize" in d.current_url
                    )
                )
                ok, reason = validate_pkce_authorize_url(
                    driver.current_url, config.server
                )
                if not ok:
                    raise AssertionError(reason)
                steps.append(_step_entry("oauth_start", "PASS", reason, t0))
            except Exception as exc:
                steps.append(
                    _step_entry(
                        "oauth_start",
                        "FAIL",
                        sanitize_reason(str(exc), secrets_to_redact),
                        t0,
                    )
                )
                _skip_remaining(steps, 3, "Skipped after oauth_start failure")
                report = format_report(steps, server=config.server, headless=headless)
                return compute_exit_code(steps), report

            # Credentials check before sign_in
            if not config.email or not config.password:
                if auth_handle and auth_handle in driver.window_handles:
                    try:
                        driver.close()
                    except Exception:
                        pass
                if popup_handle and popup_handle in driver.window_handles:
                    driver.switch_to.window(popup_handle)
                skip_reason = (
                    "Credentials missing "
                    "(KEEPFOR_FF_SMOKE_EMAIL / KEEPFOR_FF_SMOKE_PASSWORD not set)"
                )
                _skip_remaining(steps, 3, skip_reason)
                report = format_report(steps, server=config.server, headless=headless)
                return compute_exit_code(steps), report

            # Step 4: sign_in
            t0 = time.monotonic()
            try:

                def _login_or_consent(d: Any) -> str | bool:
                    if auth_handle not in d.window_handles:
                        return "closed"
                    if d.find_elements(by_cls.CSS_SELECTOR, 'input[name="email"]'):
                        return "login"
                    if "/oauth/authorize" in d.current_url and d.find_elements(
                        by_cls.CSS_SELECTOR,
                        'form button[type="submit"], form input[type="submit"]',
                    ):
                        return "consent"
                    return False

                page_state = wait_cls(driver, _remaining_timeout(deadline)).until(
                    _login_or_consent
                )
                if page_state == "login":
                    email_input = driver.find_element(
                        by_cls.CSS_SELECTOR, 'input[name="email"]'
                    )
                    pass_input = driver.find_element(
                        by_cls.CSS_SELECTOR, 'input[name="password"]'
                    )
                    email_input.clear()
                    email_input.send_keys(config.email)
                    pass_input.clear()
                    pass_input.send_keys(config.password)
                    driver.find_element(
                        by_cls.CSS_SELECTOR, 'form button[type="submit"]'
                    ).click()

                    def _after_login_state(d: Any) -> str | bool:
                        if auth_handle not in d.window_handles:
                            return "closed"
                        cur = d.current_url
                        if "/oauth/authorize" in cur:
                            return "consent"
                        if "/auth/login" in cur:
                            errs = d.find_elements(by_cls.CSS_SELECTOR, ".bg-red-50")
                            if errs and errs[0].text.strip():
                                raise RuntimeError(
                                    f"Login rejected: {errs[0].text.strip()}"
                                )
                        return False

                    page_state = wait_cls(driver, _remaining_timeout(deadline)).until(
                        _after_login_state
                    )

                if page_state == "consent" and auth_handle in driver.window_handles:
                    clicked = _click_consent_if_present(driver, by_cls)
                    if not clicked:
                        raise RuntimeError(
                            "OAuth consent page did not expose an approval button"
                        )
                    wait_cls(driver, _remaining_timeout(deadline)).until(
                        lambda d: auth_handle not in d.window_handles
                    )

                driver.switch_to.window(popup_handle)
                wait_cls(driver, _remaining_timeout(deadline)).until(
                    lambda d: (
                        "hidden"
                        not in (
                            d.find_element(by_cls.ID, "main-view").get_attribute(
                                "class"
                            )
                            or ""
                        ).split()
                        and d.find_element(by_cls.ID, "user-display").is_displayed()
                    )
                )
                signed_in = True
                steps.append(
                    _step_entry(
                        "sign_in",
                        "PASS",
                        "Signed in via OAuth PKCE; popup shows authenticated state",
                        t0,
                    )
                )
            except Exception as exc:
                steps.append(
                    _step_entry(
                        "sign_in",
                        "FAIL",
                        sanitize_reason(str(exc), secrets_to_redact),
                        t0,
                    )
                )
                for rest in ("save", "delete"):
                    steps.append(
                        _step_entry(
                            rest,
                            "SKIP",
                            "Skipped after sign_in failure",
                            time.monotonic(),
                        )
                    )
                signed_in = False
                steps.append(
                    _run_cleanup(
                        driver,
                        by_cls,
                        wait_cls,
                        popup_handle=popup_handle,
                        server=config.server,
                        target_url=target_url,
                        signed_in=signed_in,
                        deadline=deadline,
                        secrets_to_redact=secrets_to_redact,
                    )
                )
                report = format_report(steps, server=config.server, headless=headless)
                return compute_exit_code(steps), report

            # Step 5: save
            t0 = time.monotonic()
            try:
                nonce = generate_nonce()
                target_url = build_smoke_target_url(nonce)
                driver.switch_to.window(popup_handle)
                driver.execute_script(
                    """
                    const api = globalThis.browser ?? globalThis.chrome;
                    api?.storage?.local?.remove?.(["kfmPendingSave"]);
                    const urlEl = document.getElementById("url-input");
                    const titleEl = document.getElementById("title-input");
                    const tagsEl = document.getElementById("tags-input");
                    const saveEl = document.getElementById("save-btn");
                    const statusEl = document.getElementById("status");
                    if (statusEl) {
                      statusEl.className = "status";
                      statusEl.style.display = "none";
                    }
                    if (urlEl) { urlEl.readOnly = false; urlEl.value = arguments[0]; }
                    if (titleEl) { titleEl.value = "Firefox Smoke Test"; }
                    if (tagsEl) { tagsEl.value = "ff-smoke"; }
                    if (saveEl) { saveEl.disabled = false; }
                    """,
                    target_url,
                )
                driver.find_element(by_cls.ID, "save-btn").click()

                def _save_done(d: Any) -> str | bool:
                    status_el = d.find_element(by_cls.ID, "status")
                    cls = (status_el.get_attribute("class") or "").split()
                    if "success" in cls and status_el.is_displayed():
                        return "success"
                    if "error" in cls and status_el.is_displayed():
                        txt = d.find_element(by_cls.ID, "status-text").text.strip()
                        raise RuntimeError(f"Save failed in popup: {txt}")
                    return False

                wait_cls(driver, _remaining_timeout(deadline)).until(_save_done)
                status_text = driver.find_element(by_cls.ID, "status-text").text.strip()
                open_href = driver.find_element(
                    by_cls.ID, "status-open-library"
                ).get_attribute("href")
                saved_item_id = extract_item_id_from_library_href(open_href)
                steps.append(
                    _step_entry(
                        "save",
                        "PASS",
                        f"Popup reported '{status_text}' for unique smoke URL",
                        t0,
                    )
                )
            except Exception as exc:
                steps.append(
                    _step_entry(
                        "save",
                        "FAIL",
                        sanitize_reason(str(exc), secrets_to_redact),
                        t0,
                    )
                )
                steps.append(
                    _step_entry(
                        "delete", "SKIP", "Skipped after save failure", time.monotonic()
                    )
                )
                steps.append(
                    _run_cleanup(
                        driver,
                        by_cls,
                        wait_cls,
                        popup_handle=popup_handle,
                        server=config.server,
                        target_url=target_url,
                        signed_in=signed_in,
                        deadline=deadline,
                        secrets_to_redact=secrets_to_redact,
                    )
                )
                report = format_report(steps, server=config.server, headless=headless)
                return compute_exit_code(steps), report

            # Step 6: delete
            t0 = time.monotonic()
            try:
                driver.switch_to.window(popup_handle)
                matches = _find_matching_smoke_items(
                    driver, config.server, target_url, _remaining_timeout(deadline)
                )
                if not matches:
                    raise RuntimeError(
                        "Saved smoke item not found via MCP find_item/list_items"
                    )
                if saved_item_id and not any(
                    it.get("id") == saved_item_id for it in matches
                ):
                    raise RuntimeError("Saved item ID mismatch against exact smoke URL")

                deleted_ids: list[str] = []
                for it in matches:
                    if it.get("url") != target_url:
                        continue
                    item_id = str(it.get("id") or "")
                    if not item_id:
                        continue
                    _mcp_call_in_popup(
                        driver,
                        config.server,
                        "delete_item",
                        {"item_id": item_id},
                        _remaining_timeout(deadline),
                    )
                    deleted_ids.append(item_id)

                if not deleted_ids:
                    raise RuntimeError("No matching smoke item IDs deleted")

                remaining = _find_matching_smoke_items(
                    driver, config.server, target_url, _remaining_timeout(deadline)
                )
                if remaining:
                    raise RuntimeError("Smoke item still present after delete_item")

                steps.append(
                    _step_entry(
                        "delete",
                        "PASS",
                        f"Deleted exact smoke item ({len(deleted_ids)}) via MCP "
                        "and verified removal",
                        t0,
                    )
                )
            except Exception as exc:
                steps.append(
                    _step_entry(
                        "delete",
                        "FAIL",
                        sanitize_reason(str(exc), secrets_to_redact),
                        t0,
                    )
                )

            # Step 7: cleanup
            steps.append(
                _run_cleanup(
                    driver,
                    by_cls,
                    wait_cls,
                    popup_handle=popup_handle,
                    server=config.server,
                    target_url=target_url,
                    signed_in=signed_in,
                    deadline=deadline,
                    secrets_to_redact=secrets_to_redact,
                )
            )
        finally:
            if driver is not None:
                try:
                    driver.quit()
                except Exception:
                    pass

    report = format_report(steps, server=config.server, headless=headless)
    return compute_exit_code(steps), report


def _run_cleanup(
    driver: Any,
    by_cls: Any,
    wait_cls: Any,
    *,
    popup_handle: str | None,
    server: str,
    target_url: str | None,
    signed_in: bool,
    deadline: float,
    secrets_to_redact: Sequence[str],
) -> dict[str, Any]:
    t0 = time.monotonic()
    notes: list[str] = []
    try:
        if popup_handle and popup_handle in driver.window_handles:
            driver.switch_to.window(popup_handle)
            if signed_in and target_url:
                try:
                    rem_timeout = min(15.0, max(5.0, deadline - time.monotonic()))
                    leftovers = _find_matching_smoke_items(
                        driver, server, target_url, rem_timeout
                    )
                    for it in leftovers:
                        if it.get("url") == target_url and it.get("id"):
                            _mcp_call_in_popup(
                                driver,
                                server,
                                "delete_item",
                                {"item_id": str(it["id"])},
                                rem_timeout,
                            )
                            notes.append("deleted leftover smoke item")
                except Exception as exc:
                    safe_err = sanitize_reason(str(exc), secrets_to_redact)
                    notes.append(f"leftover check error: {safe_err}")

            if signed_in:
                signout_btns = driver.find_elements(by_cls.ID, "signout-btn")
                if signout_btns and signout_btns[0].is_displayed():
                    signout_btns[0].click()
                    wait_cls(driver, 10).until(
                        lambda d: d.find_element(
                            by_cls.ID, "signin-view"
                        ).is_displayed()
                    )
                    notes.append("signed out")
        return _step_entry(
            "cleanup",
            "PASS",
            "; ".join(notes) if notes else "Clean state verified",
            t0,
        )
    except Exception as exc:
        return _step_entry(
            "cleanup",
            "FAIL",
            sanitize_reason(str(exc), secrets_to_redact),
            t0,
        )


def _print_report(report: Mapping[str, Any]) -> None:
    print(
        f"Firefox Extension Smoke "
        f"(server={report['server']}, headless={report['headless']})"
    )
    for step in report.get("steps", []):
        print(f"  [{step['status']}] {step['name']}: {step['reason']}")
    print(f"Exit code: {report['exit_code']}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Automated Firefox smoke test for the Keepfor browser extension"
    )
    addon_group = parser.add_mutually_exclusive_group()
    addon_group.add_argument(
        "--xpi",
        type=Path,
        default=None,
        help="Path to Firefox .zip/.xpi (default: build with build_extension.py)",
    )
    addon_group.add_argument(
        "--zip",
        type=Path,
        default=None,
        help="Alias for --xpi: path to built Firefox .zip package",
    )
    parser.add_argument(
        "--headless",
        action=argparse.BooleanOptionalAction,
        default=True,
        help="Run Firefox in headless mode (default: --headless)",
    )
    parser.add_argument(
        "--json",
        dest="json_path",
        type=Path,
        default=None,
        help="Write JSON report to this path",
    )
    parser.add_argument(
        "--timeout",
        type=int,
        default=DEFAULT_OVERALL_TIMEOUT,
        help=f"Overall timeout in seconds (default: {DEFAULT_OVERALL_TIMEOUT})",
    )
    args = parser.parse_args(argv)

    try:
        config = load_config_from_env()
    except ValueError as exc:
        print(f"Configuration error: {exc}", file=sys.stderr)
        return EXIT_FAIL

    addon_path = args.xpi or args.zip
    exit_code, report = run_smoke(
        config=config,
        addon_path=addon_path,
        headless=bool(args.headless),
        overall_timeout=max(30, int(args.timeout)),
    )

    if args.json_path:
        args.json_path.parent.mkdir(parents=True, exist_ok=True)
        args.json_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    _print_report(report)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
