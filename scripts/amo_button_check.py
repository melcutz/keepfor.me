#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Read-only AMO listing check for the Keepfor.me Firefox add-on.

Loads the public AMO listing once in a clean temporary Firefox profile and checks:
  (a) PASS/FAIL: the "Add to Firefox" button is present and points to an .xpi
      for the expected version (default: version from
      browser-extension/manifest.json), reporting the href path only.
  (b) INFO: clicks the button with a bounded wait and inspects Firefox chrome
      notifications/navigation to observe whether an install prompt appeared,
      was blocked, or did nothing (automation often suppresses AMO prompts).

Exit code reflects (a) only (0 = PASS, 1 = FAIL).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib.parse import urlparse

DEFAULT_AMO_URL = "https://addons.mozilla.org/en-US/firefox/addon/keepfor-me/"
REPO_ROOT = Path(__file__).resolve().parent.parent
MANIFEST_PATH = REPO_ROOT / "browser-extension" / "manifest.json"
DEFAULT_TIMEOUT = 45
CLICK_OBSERVE_SECONDS = 6.0


def load_manifest_version(manifest_path: Path | None = None) -> str:
    """Read the extension version from browser-extension/manifest.json."""
    path = MANIFEST_PATH if manifest_path is None else manifest_path
    try:
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, json.JSONDecodeError) as exc:
        raise RuntimeError(
            f"Could not read extension version from {path}: {exc}"
        ) from exc

    if not isinstance(data, dict):
        raise RuntimeError(f"Expected JSON object in {path}, got {type(data).__name__}")

    version = data.get("version")
    if not isinstance(version, str) or not version.strip():
        raise RuntimeError(f"Missing or empty 'version' in {path}")
    return version.strip()


def _resolve_default_expected_version() -> str:
    try:
        return load_manifest_version()
    except RuntimeError:
        return ""


DEFAULT_EXPECTED_VERSION = _resolve_default_expected_version()


def validate_amo_install_href(
    href: str | None, expected_version: str = DEFAULT_EXPECTED_VERSION
) -> tuple[bool, str, str]:
    """Validate that an AMO button href points to an .xpi for expected_version.

    Returns (passed, href_path_only, reason). Never includes query/host in output.
    """
    if not href or not isinstance(href, str):
        return False, "", "Install button has no href attribute"

    parsed = urlparse(href.strip())
    path = parsed.path or ""
    if not path:
        return False, "", "Install button href has an empty path"

    filename = path.rsplit("/", 1)[-1]
    if not filename.lower().endswith(".xpi"):
        return False, path, f"Install link path does not end with .xpi: {path}"

    ver = (expected_version or "").strip()
    if not ver:
        return False, path, "Expected version must be non-empty"

    version_pattern = re.compile(
        rf"(?:^|[-_]){re.escape(ver)}(?:[-_.a-z0-9]*\.xpi)$",
        re.IGNORECASE,
    )
    if not version_pattern.search(filename):
        return (
            False,
            path,
            f"Install .xpi path does not match expected version {ver}: {path}",
        )

    return True, path, f"Install button href path matches version {ver}: {path}"


def detect_execution_mode(headless: bool, env: Mapping[str, str] | None = None) -> str:
    """Describe the browser execution mode (headless vs xvfb/headed)."""
    if headless:
        return "headless"
    source = os.environ if env is None else env
    display = (source.get("DISPLAY") or "").strip()
    if source.get("XVFB_RUN") or display.startswith(":"):
        return "xvfb (--no-headless)"
    return "no-headless"


def classify_click_observation(
    *,
    chrome_notification_ids: Sequence[str],
    popup_state: str | None = None,
    nav_urls: Sequence[str] = (),
    alert_text: str | None = None,
) -> tuple[str, str]:
    """Classify click outcome as prompt_shown, blocked, or nothing_happened."""
    ids = [str(i) for i in chrome_notification_ids if i]
    if any("blocked" in i.lower() or "failed" in i.lower() for i in ids):
        joined = ", ".join(ids)
        return (
            "blocked",
            f"Firefox chrome reported blocked/failed install notification ({joined})",
        )
    is_open = (popup_state or "").lower() in ("open", "showing")
    if any("addon" in i.lower() for i in ids) or is_open:
        detail_ids = ", ".join(ids) or popup_state
        return (
            "prompt_shown",
            f"Firefox chrome showed install notification ({detail_ids})",
        )
    if alert_text:
        return "prompt_shown", f"Browser dialog observed: {alert_text[:120]}"

    xpi_navs = [urlparse(u).path for u in nav_urls if ".xpi" in (u or "").lower()]
    if xpi_navs:
        return (
            "nothing_happened",
            f"Navigated toward .xpi path ({xpi_navs[0]}) without visible chrome "
            "install prompt; Firefox automation may suppress AMO install prompts",
        )

    return (
        "nothing_happened",
        "No Firefox install prompt or navigation observed after click "
        "(WebDriver/Marionette automation commonly suppresses AMO install prompts)",
    )


def amo_exit_code(button_check_passed: bool) -> int:
    """Exit code reflects check (a) only."""
    return 0 if button_check_passed else 1


def format_amo_report(
    *,
    listing_url: str,
    expected_version: str,
    mode: str,
    button_passed: bool,
    button_reason: str,
    href_path: str,
    click_behavior: str,
    click_detail: str,
) -> dict[str, Any]:
    """Build JSON-serializable report for the AMO check."""
    return {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "listing_url": listing_url,
        "expected_version": expected_version,
        "mode": mode,
        "exit_code": amo_exit_code(button_passed),
        "button_check": {
            "status": "PASS" if button_passed else "FAIL",
            "href_path": href_path,
            "reason": button_reason,
        },
        "click_test": {
            "status": "INFO",
            "behavior": click_behavior,
            "mode": mode,
            "detail": click_detail,
        },
    }


def _import_selenium() -> tuple[Any, Any, Any, Any, Any]:
    from selenium import webdriver
    from selenium.webdriver.common.by import By
    from selenium.webdriver.firefox.options import Options
    from selenium.webdriver.firefox.service import Service
    from selenium.webdriver.support.ui import WebDriverWait

    return webdriver, Options, Service, By, WebDriverWait


def _inspect_firefox_chrome_install_state(driver: Any) -> tuple[list[str], str]:
    """Inspect Firefox chrome context for active addon install notifications."""
    notification_ids: list[str] = []
    popup_state = ""
    try:
        driver.set_context("chrome")
        result = driver.execute_script(
            """
            const ids = [];
            const pn = window.PopupNotifications;
            const panelState = pn?.panel?.state || "";
            if (pn && Array.isArray(pn._currentNotifications)) {
              for (const n of pn._currentNotifications) {
                if (n?.id) ids.push(String(n.id));
              }
            }
            const knownIds = [
              "addon-install-confirmation-notification",
              "addon-install-blocked-notification",
              "addon-install-failed-notification",
              "addon-progress-notification",
              "addon-webext-permissions-notification",
              "addon-install-restart-notification"
            ];
            for (const kid of knownIds) {
              const el = document.getElementById(kid);
              if (el && !el.hidden) {
                ids.push(kid);
              }
            }
            const popup = document.getElementById("notification-popup");
            if (popup && popup.state && popup.state !== "closed") {
              for (const child of popup.children || []) {
                const pid = child.getAttribute?.("popupid") || child.id || "";
                if (pid && !child.hidden) ids.push(pid);
              }
            }
            return { ids: Array.from(new Set(ids)), panelState };
            """
        )
        if isinstance(result, dict):
            notification_ids = [str(x) for x in (result.get("ids") or [])]
            popup_state = str(result.get("panelState") or "")
    finally:
        try:
            driver.set_context("content")
        except Exception:
            pass
    return notification_ids, popup_state


def _find_install_button(driver: Any, by_cls: Any) -> Any | None:
    """Locate the AMO 'Add to Firefox' button without clicking other links."""
    selectors = (
        "a.AMInstallButton-button",
        "a[class*='InstallButton']",
        "a[href*='/firefox/downloads/file/'][href*='.xpi']",
        "a[href$='.xpi']",
    )
    for selector in selectors:
        for el in driver.find_elements(by_cls.CSS_SELECTOR, selector):
            if el.is_displayed():
                return el
    for el in driver.find_elements(by_cls.TAG_NAME, "a"):
        txt = (el.text or "").strip().lower()
        href = (el.get_attribute("href") or "").strip()
        if "add to firefox" in txt and href and el.is_displayed():
            return el
    return None


def run_amo_check(
    *,
    listing_url: str = DEFAULT_AMO_URL,
    expected_version: str | None = None,
    headless: bool = True,
    firefox_bin: str | None = None,
    geckodriver_path: str | None = None,
    timeout: int = DEFAULT_TIMEOUT,
) -> tuple[int, dict[str, Any]]:
    """Run the read-only AMO listing button and click check."""
    resolved_version = (
        load_manifest_version() if expected_version is None else expected_version
    )
    webdriver, options_cls, service_cls, by_cls, wait_cls = _import_selenium()
    mode = detect_execution_mode(headless)
    fb = (
        firefox_bin if firefox_bin is not None else os.environ.get("FIREFOX_BIN", "")
    ).strip()
    gd = (
        geckodriver_path
        if geckodriver_path is not None
        else os.environ.get("GECKODRIVER_PATH", "")
    ).strip()

    options = options_cls()
    if headless:
        options.add_argument("-headless")
    if fb:
        options.binary_location = fb
    service_env = {
        k: v for k, v in os.environ.items() if not k.startswith("KEEPFOR_FF_SMOKE_")
    }
    service_env["MOZ_REMOTE_ALLOW_SYSTEM_ACCESS"] = "1"
    service = (
        service_cls(executable_path=gd, env=service_env)
        if gd
        else service_cls(env=service_env)
    )

    driver = None
    button_passed = False
    href_path = ""
    button_reason = "Install button not found"
    click_behavior = "nothing_happened"
    click_detail = "Click test skipped because install button was not found"

    try:
        driver = webdriver.Firefox(options=options, service=service)
        driver.set_page_load_timeout(timeout)
        driver.get(listing_url)

        def _wait_for_btn(d: Any) -> Any:
            btn = _find_install_button(d, by_cls)
            if btn is None:
                return False
            href = (btn.get_attribute("href") or "").strip()
            if ".xpi" in href.lower():
                return btn
            return False

        btn = None
        try:
            btn = wait_cls(driver, min(20, timeout)).until(_wait_for_btn)
        except Exception:
            btn = _find_install_button(driver, by_cls)

        if btn is None:
            button_passed = False
            button_reason = "Add to Firefox button not found on AMO listing"
        else:
            href = btn.get_attribute("href")
            button_passed, href_path, button_reason = validate_amo_install_href(
                href, resolved_version
            )

            # (b) Informational click test
            initial_url = driver.current_url
            initial_handles = list(driver.window_handles)
            observed_ids: list[str] = []
            observed_popup_state = ""
            nav_urls: list[str] = []
            alert_text: str | None = None

            try:
                btn.click()
            except Exception as click_exc:
                click_behavior = "blocked"
                click_detail = f"Click raised exception: {click_exc}"
            else:
                poll_end = time.monotonic() + CLICK_OBSERVE_SECONDS
                while time.monotonic() < poll_end:
                    try:
                        alert = driver.switch_to.alert
                        alert_text = alert.text
                        break
                    except Exception:
                        pass

                    try:
                        cur = driver.current_url
                        if cur and cur != initial_url and cur not in nav_urls:
                            nav_urls.append(cur)
                        if len(driver.window_handles) > len(initial_handles):
                            for h in driver.window_handles:
                                if h not in initial_handles:
                                    driver.switch_to.window(h)
                                    if driver.current_url:
                                        nav_urls.append(driver.current_url)
                            driver.switch_to.window(initial_handles[0])
                    except Exception:
                        pass

                    try:
                        ids, pstate = _inspect_firefox_chrome_install_state(driver)
                        if ids or pstate in ("open", "showing"):
                            observed_ids = ids
                            observed_popup_state = pstate
                            break
                    except Exception:
                        pass

                    time.sleep(0.3)

                click_behavior, click_detail = classify_click_observation(
                    chrome_notification_ids=observed_ids,
                    popup_state=observed_popup_state,
                    nav_urls=nav_urls,
                    alert_text=alert_text,
                )
    except Exception as exc:
        button_passed = False
        button_reason = f"AMO check error: {exc}"
    finally:
        if driver is not None:
            try:
                driver.quit()
            except Exception:
                pass

    report = format_amo_report(
        listing_url=listing_url,
        expected_version=resolved_version,
        mode=mode,
        button_passed=button_passed,
        button_reason=button_reason,
        href_path=href_path,
        click_behavior=click_behavior,
        click_detail=click_detail,
    )
    return amo_exit_code(button_passed), report


def _print_amo_report(report: Mapping[str, Any]) -> None:
    btn = report["button_check"]
    clk = report["click_test"]
    print(
        f"AMO Listing Check "
        f"(version={report['expected_version']}, mode={report['mode']})"
    )
    print(f"  [{btn['status']}] button_check: {btn['reason']}")
    print(f"  [{clk['status']}] click_test ({clk['behavior']}): {clk['detail']}")
    print(f"Exit code: {report['exit_code']}")


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Read-only check of the Keepfor.me AMO listing and install button"
    )
    parser.add_argument(
        "--version",
        default=None,
        help=(
            "Expected extension version in .xpi href "
            "(default: version from browser-extension/manifest.json)"
        ),
    )
    parser.add_argument(
        "--url",
        default=DEFAULT_AMO_URL,
        help=f"AMO listing URL (default: {DEFAULT_AMO_URL})",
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
        default=DEFAULT_TIMEOUT,
        help=f"Page load timeout in seconds (default: {DEFAULT_TIMEOUT})",
    )
    args = parser.parse_args(argv)

    if args.version is not None:
        expected_version = args.version
    else:
        try:
            expected_version = load_manifest_version()
        except RuntimeError as exc:
            print(f"Error: {exc}", file=sys.stderr)
            return 1

    exit_code, report = run_amo_check(
        listing_url=args.url,
        expected_version=expected_version,
        headless=bool(args.headless),
        timeout=max(10, int(args.timeout)),
    )

    if args.json_path:
        args.json_path.parent.mkdir(parents=True, exist_ok=True)
        args.json_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    _print_amo_report(report)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
