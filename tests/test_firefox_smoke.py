# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Unit tests for scripts/firefox_smoke.py and scripts/amo_button_check.py.

Pure tests only: no browser launch, no network access, no selenium required.
"""

from __future__ import annotations

import json
import sys
import zipfile
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import quote, urlencode

import pytest

from scripts import amo_button_check, firefox_smoke


def _manifest_version() -> str:
    manifest_path = (
        Path(__file__).resolve().parent.parent / "browser-extension" / "manifest.json"
    )
    return json.loads(manifest_path.read_text(encoding="utf-8"))["version"]


def test_modules_import_without_selenium_or_mitmproxy(monkeypatch):
    monkeypatch.setitem(sys.modules, "selenium", None)
    monkeypatch.setitem(sys.modules, "mitmproxy", None)
    assert hasattr(firefox_smoke, "run_smoke")
    assert hasattr(firefox_smoke, "CfAccessAddon")
    assert hasattr(amo_button_check, "run_amo_check")


@pytest.mark.parametrize(
    ("email", "expected"),
    [
        ("qa+ff@example.invalid", True),
        ("user+qa+1@example.invalid", True),
        ("QA+smoke@example.invalid", True),
        ("user@example.invalid", False),
        ("user@qa+example.invalid", False),
        ("qa@example.invalid", False),
        ("", False),
        (None, False),
        ("qa+nodomain", False),
        ("qa+bad@nodot", False),
    ],
)
def test_is_qa_email_guard(email, expected):
    assert firefox_smoke.is_qa_email(email) is expected


def test_normalize_server_url():
    assert firefox_smoke.normalize_server_url(None) == "https://app.keepfor.me"
    assert firefox_smoke.normalize_server_url("") == "https://app.keepfor.me"
    assert (
        firefox_smoke.normalize_server_url("https://app.keepfor.me///")
        == "https://app.keepfor.me"
    )
    assert (
        firefox_smoke.normalize_server_url("http://localhost:8787/sub/")
        == "http://localhost:8787/sub"
    )
    with pytest.raises(ValueError):
        firefox_smoke.normalize_server_url("ftp://app.keepfor.me")
    with pytest.raises(ValueError):
        firefox_smoke.normalize_server_url("not-a-url")


def test_nonce_and_target_url():
    nonce = firefox_smoke.generate_nonce()
    assert len(nonce) == 16
    assert nonce.isalnum()
    url = firefox_smoke.build_smoke_target_url(nonce)
    assert url == f"https://example.com/?keepfor_ff_smoke={nonce}"
    with pytest.raises(ValueError):
        firefox_smoke.build_smoke_target_url("")


def test_build_uuids_pref():
    raw = firefox_smoke.build_uuids_pref("keepfor@keepfor.me", "1234-5678")
    assert json.loads(raw) == {"keepfor@keepfor.me": "1234-5678"}


def test_sanitize_reason_redacts_secrets():
    msg = "Failed for qa+ff@example.invalid with secret_pw_123"
    cleaned = firefox_smoke.sanitize_reason(
        msg, ["secret_pw_123", "qa+ff@example.invalid"]
    )
    assert "secret_pw_123" not in cleaned
    assert "qa+ff@example.invalid" not in cleaned
    assert "[REDACTED]" in cleaned


def test_extract_item_id_from_library_href():
    assert (
        firefox_smoke.extract_item_id_from_library_href(
            "https://app.keepfor.me/items/item_abc123"
        )
        == "item_abc123"
    )
    assert firefox_smoke.extract_item_id_from_library_href("#") is None
    assert firefox_smoke.extract_item_id_from_library_href(None) is None


def test_validate_pkce_authorize_url_direct_and_login_redirect():
    params = {
        "response_type": "code",
        "client_id": "client_xyz",
        "redirect_uri": "https://abc.extensions.allizom.org/",
        "code_challenge": "challenge_secret_value_999",
        "code_challenge_method": "S256",
        "state": "state_secret_value_777",
        "scope": "write offline_access",
    }
    direct_url = f"https://app.keepfor.me/oauth/authorize?{urlencode(params)}"
    ok, reason = firefox_smoke.validate_pkce_authorize_url(
        direct_url, "https://app.keepfor.me"
    )
    assert ok is True
    assert "direct" in reason
    assert "state_secret_value_777" not in reason
    assert "challenge_secret_value_999" not in reason

    next_rel = f"/oauth/authorize?{urlencode(params)}"
    login_url = f"https://app.keepfor.me/auth/login?next={quote(next_rel, safe='')}"
    ok, reason = firefox_smoke.validate_pkce_authorize_url(
        login_url, "https://app.keepfor.me"
    )
    assert ok is True
    assert "login_redirect" in reason
    assert "state_secret_value_777" not in reason
    assert "challenge_secret_value_999" not in reason


def test_validate_pkce_authorize_url_failures():
    base_params = {
        "response_type": "code",
        "client_id": "client_xyz",
        "redirect_uri": "https://abc.extensions.allizom.org/",
        "code_challenge": "challenge_val",
        "code_challenge_method": "S256",
        "state": "state_val",
        "scope": "write offline_access",
    }

    # Wrong origin
    ok, _ = firefox_smoke.validate_pkce_authorize_url(
        f"https://evil.example/oauth/authorize?{urlencode(base_params)}",
        "https://app.keepfor.me",
    )
    assert ok is False

    # Missing next on /auth/login
    ok, _ = firefox_smoke.validate_pkce_authorize_url(
        "https://app.keepfor.me/auth/login",
        "https://app.keepfor.me",
    )
    assert ok is False

    # External next redirect
    ok, _ = firefox_smoke.validate_pkce_authorize_url(
        "https://app.keepfor.me/auth/login?next=https://evil.example/oauth/authorize",
        "https://app.keepfor.me",
    )
    assert ok is False

    # Non-S256 PKCE method
    bad_method = dict(base_params, code_challenge_method="plain")
    ok, reason = firefox_smoke.validate_pkce_authorize_url(
        f"https://app.keepfor.me/oauth/authorize?{urlencode(bad_method)}",
        "https://app.keepfor.me",
    )
    assert ok is False
    assert "S256" in reason

    # Missing offline_access
    bad_scope = dict(base_params, scope="write")
    ok, reason = firefox_smoke.validate_pkce_authorize_url(
        f"https://app.keepfor.me/oauth/authorize?{urlencode(bad_scope)}",
        "https://app.keepfor.me",
    )
    assert ok is False
    assert "offline_access" in reason

    # Missing state
    no_state = dict(base_params)
    del no_state["state"]
    ok, reason = firefox_smoke.validate_pkce_authorize_url(
        f"https://app.keepfor.me/oauth/authorize?{urlencode(no_state)}",
        "https://app.keepfor.me",
    )
    assert ok is False
    assert "state" in reason


def test_compute_exit_code_and_format_report():
    all_pass = [{"name": n, "status": "PASS"} for n in firefox_smoke.STEP_NAMES]
    assert firefox_smoke.compute_exit_code(all_pass) == 0

    with_skip = [
        {"name": "install", "status": "PASS"},
        {"name": "popup", "status": "PASS"},
        {"name": "oauth_start", "status": "PASS"},
        {"name": "sign_in", "status": "SKIP"},
    ]
    assert firefox_smoke.compute_exit_code(with_skip) == 3

    with_fail_and_skip = [
        {"name": "install", "status": "PASS"},
        {"name": "popup", "status": "FAIL"},
        {"name": "oauth_start", "status": "SKIP"},
    ]
    assert firefox_smoke.compute_exit_code(with_fail_and_skip) == 1

    assert firefox_smoke.compute_exit_code(with_skip, guard_refused=True) == 2
    assert firefox_smoke.compute_exit_code(with_fail_and_skip, guard_refused=True) == 1

    report = firefox_smoke.format_report(
        with_skip, server="https://app.keepfor.me", headless=True
    )
    assert report["exit_code"] == 3
    assert report["server"] == "https://app.keepfor.me"
    assert report["headless"] is True
    assert len(report["steps"]) == 4


def test_load_config_and_geckodriver_env():
    cfg = firefox_smoke.load_config_from_env(
        {
            "KEEPFOR_FF_SMOKE_EMAIL": " qa+1@example.invalid ",
            "KEEPFOR_FF_SMOKE_PASSWORD": "pw",
            "KEEPFOR_FF_SMOKE_SERVER": "https://app.keepfor.me/",
            "FIREFOX_BIN": "/opt/firefox/firefox",
            "GECKODRIVER_PATH": "/opt/geckodriver",
        }
    )
    assert cfg.email == "qa+1@example.invalid"
    assert cfg.password == "pw"
    assert cfg.server == "https://app.keepfor.me"
    assert cfg.firefox_bin == "/opt/firefox/firefox"
    assert cfg.geckodriver_path == "/opt/geckodriver"

    clean_env = firefox_smoke._build_geckodriver_env(
        {
            "PATH": "/usr/bin",
            "KEEPFOR_FF_SMOKE_EMAIL": "qa+1@example.invalid",
            "KEEPFOR_FF_SMOKE_PASSWORD": "secret",
        }
    )
    assert "KEEPFOR_FF_SMOKE_EMAIL" not in clean_env
    assert "KEEPFOR_FF_SMOKE_PASSWORD" not in clean_env
    assert clean_env["MOZ_REMOTE_ALLOW_SYSTEM_ACCESS"] == "1"


def test_run_smoke_refuses_non_qa_email_without_launching_browser(monkeypatch):
    def _boom():
        raise AssertionError("Selenium must not be imported when qa+ guard refuses")

    monkeypatch.setattr(firefox_smoke, "_import_selenium", _boom)
    cfg = firefox_smoke.SmokeConfig(
        email="user@example.invalid",
        password="secret",
        server="https://app.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
    )
    rc, report = firefox_smoke.run_smoke(config=cfg)
    assert rc == firefox_smoke.EXIT_GUARD_REFUSED
    assert report["exit_code"] == 2
    assert all(step["status"] == "SKIP" for step in report["steps"])
    assert "secret" not in json.dumps(report)
    assert "user@example.invalid" not in json.dumps(report)


def test_run_smoke_missing_credentials_skips_after_oauth_start(monkeypatch, tmp_path):
    dummy_xpi = tmp_path / "dummy.xpi"
    dummy_xpi.write_bytes(b"zip")

    oauth_url = "https://app.keepfor.me/auth/login?next=" + quote(
        "/oauth/authorize?"
        + urlencode(
            {
                "response_type": "code",
                "client_id": "cid",
                "redirect_uri": "https://abc.extensions.allizom.org/",
                "code_challenge": "challenge123",
                "code_challenge_method": "S256",
                "state": "state123",
                "scope": "write offline_access",
            }
        ),
        safe="",
    )

    class FakeElement:
        def __init__(self, elem_id: str, on_click=None):
            self.elem_id = elem_id
            self._on_click = on_click
            self.text = "Sign in to Keepfor" if elem_id == "signin-btn" else ""

        def is_displayed(self) -> bool:
            return True

        def click(self) -> None:
            if self._on_click:
                self._on_click()

    class FakeDriver:
        def __init__(self, options=None, service=None):
            self.window_handles = ["popup"]
            self.current_window_handle = "popup"
            self.current_url = "about:blank"
            self.quit_called = False
            self.switch_to = SimpleNamespace(window=self._switch_window)

        def _switch_window(self, handle: str) -> None:
            self.current_window_handle = handle
            if handle == "auth":
                self.current_url = oauth_url
            else:
                self.current_url = "moz-extension://uuid/popup.html"

        def set_page_load_timeout(self, _timeout: int) -> None:
            pass

        def install_web_extension(self, _path: str, permanent: bool = False):
            return SimpleNamespace(id="keepfor@keepfor.me")

        def get(self, url: str) -> None:
            self.current_url = url

        def find_element(self, _by, value: str) -> FakeElement:
            if value == "signin-btn":

                def _open_auth():
                    if "auth" not in self.window_handles:
                        self.window_handles.append("auth")

                return FakeElement(value, on_click=_open_auth)
            return FakeElement(value)

        def close(self) -> None:
            if self.current_window_handle in self.window_handles:
                self.window_handles.remove(self.current_window_handle)

        def quit(self) -> None:
            self.quit_called = True

    class FakeWait:
        def __init__(self, driver, _timeout):
            self._driver = driver

        def until(self, pred):
            return pred(self._driver)

    class FakeOptions:
        def __init__(self):
            self.args = []
            self.prefs = {}
            self.binary_location = ""

        def add_argument(self, arg: str) -> None:
            self.args.append(arg)

        def set_preference(self, key: str, val: str) -> None:
            self.prefs[key] = val

    class FakeService:
        def __init__(self, executable_path=None, env=None):
            self.executable_path = executable_path
            self.env = env

    fake_by = SimpleNamespace(ID="id", CSS_SELECTOR="css selector")
    fake_wd = SimpleNamespace(Firefox=FakeDriver)
    monkeypatch.setattr(
        firefox_smoke,
        "_import_selenium",
        lambda: (fake_wd, FakeOptions, FakeService, fake_by, FakeWait),
    )

    cfg = firefox_smoke.SmokeConfig(
        email="",
        password="",
        server="https://app.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
    )
    rc, report = firefox_smoke.run_smoke(config=cfg, addon_path=Path(dummy_xpi))
    assert rc == firefox_smoke.EXIT_CREDS_MISSING
    by_name = {s["name"]: s["status"] for s in report["steps"]}
    assert by_name == {
        "install": "PASS",
        "popup": "PASS",
        "oauth_start": "PASS",
        "sign_in": "SKIP",
        "save": "SKIP",
        "delete": "SKIP",
        "cleanup": "SKIP",
    }


def test_validate_amo_install_href():
    ver = _manifest_version()
    ok, path, reason = amo_button_check.validate_amo_install_href(
        f"https://addons.mozilla.org/firefox/downloads/file/5378018/keepfor_me-{ver}.xpi?src=dp-btn-primary",
        ver,
    )
    assert ok is True
    assert path == f"/firefox/downloads/file/5378018/keepfor_me-{ver}.xpi"
    assert "src=" not in reason
    assert "addons.mozilla.org" not in reason

    ok, path, _ = amo_button_check.validate_amo_install_href(
        f"https://addons.mozilla.org/firefox/downloads/file/5378018/keepfor_me-{ver}.xpi"
    )
    assert ok is True
    assert path == f"/firefox/downloads/file/5378018/keepfor_me-{ver}.xpi"

    ok, path, _ = amo_button_check.validate_amo_install_href(
        f"https://addons.mozilla.org/firefox/downloads/file/123/keepfor_me-{ver}-fx.xpi",
        ver,
    )
    assert ok is True

    ok, path, _ = amo_button_check.validate_amo_install_href(
        "https://addons.mozilla.org/firefox/downloads/file/123/keepfor_me-0.2.9.xpi",
        ver,
    )
    assert ok is False

    ok, path, _ = amo_button_check.validate_amo_install_href(
        f"https://addons.mozilla.org/firefox/downloads/file/123/keepfor_me-1{ver}.xpi",
        ver,
    )
    assert ok is False

    ok, path, _ = amo_button_check.validate_amo_install_href(
        "https://addons.mozilla.org/en-US/firefox/addon/keepfor-me/",
        ver,
    )
    assert ok is False

    ok, path, _ = amo_button_check.validate_amo_install_href(None, ver)
    assert ok is False
    assert path == ""


def test_amo_helpers_mode_classification_and_exit_code():
    assert amo_button_check.detect_execution_mode(True) == "headless"
    assert (
        amo_button_check.detect_execution_mode(False, {"DISPLAY": ":99"})
        == "xvfb (--no-headless)"
    )
    assert amo_button_check.detect_execution_mode(False, {}) == "no-headless"

    behavior, detail = amo_button_check.classify_click_observation(
        chrome_notification_ids=["addon-webext-permissions"],
        popup_state="open",
    )
    assert behavior == "prompt_shown"
    assert "addon-webext-permissions" in detail

    behavior, _ = amo_button_check.classify_click_observation(
        chrome_notification_ids=["addon-install-blocked-notification"],
    )
    assert behavior == "blocked"

    behavior, detail = amo_button_check.classify_click_observation(
        chrome_notification_ids=[],
        nav_urls=["https://addons.mozilla.org/firefox/downloads/file/1/a.xpi"],
    )
    assert behavior == "nothing_happened"
    assert "suppress" in detail.lower()

    assert amo_button_check.amo_exit_code(True) == 0
    assert amo_button_check.amo_exit_code(False) == 1

    ver = _manifest_version()
    report = amo_button_check.format_amo_report(
        listing_url=amo_button_check.DEFAULT_AMO_URL,
        expected_version=ver,
        mode="headless",
        button_passed=True,
        button_reason="ok",
        href_path=f"/firefox/downloads/file/5378018/keepfor_me-{ver}.xpi",
        click_behavior="nothing_happened",
        click_detail="suppressed",
    )
    assert report["exit_code"] == 0
    assert report["button_check"]["status"] == "PASS"
    assert report["click_test"]["status"] == "INFO"


@pytest.mark.parametrize(
    ("req_host", "req_scheme", "req_port", "target_server", "expected"),
    [
        ("staging.keepfor.me", None, None, "https://staging.keepfor.me", True),
        ("STAGING.KEEPFOR.ME.", "https", 443, "https://staging.keepfor.me", True),
        ("app.keepfor.me", "https", 443, "https://staging.keepfor.me", False),
        ("example.com", "https", 443, "https://staging.keepfor.me", False),
        ("addons.mozilla.org", "https", 443, "https://staging.keepfor.me", False),
        ("evil-staging.keepfor.me", "https", 443, "https://staging.keepfor.me", False),
        ("a.staging.keepfor.me", "https", 443, "https://staging.keepfor.me", False),
        ("keepfor.me", "https", 443, "https://staging.keepfor.me", False),
        ("staging.keepfor.me", "http", 80, "https://staging.keepfor.me", False),
        ("staging.keepfor.me", "https", 8443, "https://staging.keepfor.me", False),
        ("localhost", "http", 8787, "http://localhost:8787/sub", True),
        ("localhost", "http", 8788, "http://localhost:8787/sub", False),
        ("", None, None, "https://staging.keepfor.me", False),
        (None, None, None, "https://staging.keepfor.me", False),
    ],
)
def test_should_inject_cf_access_headers_host_matching(
    req_host, req_scheme, req_port, target_server, expected
):
    assert (
        firefox_smoke.should_inject_cf_access_headers(
            req_host,
            target_server,
            request_scheme=req_scheme,
            request_port=req_port,
        )
        is expected
    )


def test_cf_access_addon_injects_only_for_target_host(monkeypatch):
    monkeypatch.setitem(sys.modules, "mitmproxy", None)
    addon = firefox_smoke.CfAccessAddon(
        "https://staging.keepfor.me", "access-id-val", "access-secret-val"
    )

    staging_flow = SimpleNamespace(
        request=SimpleNamespace(
            pretty_host="staging.keepfor.me",
            host="staging.keepfor.me",
            scheme="https",
            port=443,
            headers={},
        )
    )
    addon.request(staging_flow)
    assert staging_flow.request.headers == {
        "CF-Access-Client-Id": "access-id-val",
        "CF-Access-Client-Secret": "access-secret-val",
    }

    for other_host in ("app.keepfor.me", "example.com", "evil-staging.keepfor.me"):
        other_flow = SimpleNamespace(
            request=SimpleNamespace(
                pretty_host=other_host,
                host=other_host,
                scheme="https",
                port=443,
                headers={"User-Agent": "Firefox"},
            )
        )
        addon.request(other_flow)
        assert other_flow.request.headers == {"User-Agent": "Firefox"}


def test_resolve_cf_access_config_and_early_failure():
    # Default prod stays proxy-free even if Access env vars are present
    prod_cfg = firefox_smoke.SmokeConfig(
        email="",
        password="",
        server="https://app.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
        cf_access_client_id="id1",
        cf_access_client_secret="sec1",
    )
    assert firefox_smoke.resolve_cf_access_config(prod_cfg) is False

    # Explicit --cf-access on prod without creds fails early
    prod_missing = firefox_smoke.SmokeConfig(
        email="",
        password="",
        server="https://app.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
    )
    with pytest.raises(ValueError, match="CF_ACCESS_CLIENT_ID"):
        firefox_smoke.resolve_cf_access_config(prod_missing, explicit_cf_access=True)

    # Staging without both Access vars fails early
    for cid, csec in (("", ""), ("id1", ""), ("", "sec1")):
        staging_missing = firefox_smoke.SmokeConfig(
            email="",
            password="",
            server="https://staging.keepfor.me",
            firefox_bin="",
            geckodriver_path="",
            cf_access_client_id=cid,
            cf_access_client_secret=csec,
        )
        with pytest.raises(ValueError, match="CF_ACCESS_CLIENT_ID"):
            firefox_smoke.resolve_cf_access_config(staging_missing)

    # Staging with both Access vars succeeds
    staging_ok = firefox_smoke.SmokeConfig(
        email="",
        password="",
        server="https://staging.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
        cf_access_client_id="id1",
        cf_access_client_secret="sec1",
    )
    assert firefox_smoke.resolve_cf_access_config(staging_ok) is True

    # Unprotected custom server without Access env runs without proxy
    local_cfg = firefox_smoke.SmokeConfig(
        email="",
        password="",
        server="http://localhost:8787",
        firefox_bin="",
        geckodriver_path="",
    )
    assert firefox_smoke.resolve_cf_access_config(local_cfg) is False

    # Custom server with only one Access var fails early
    partial_custom = firefox_smoke.SmokeConfig(
        email="",
        password="",
        server="https://preview.example",
        firefox_bin="",
        geckodriver_path="",
        cf_access_client_id="only-id",
        cf_access_client_secret="",
    )
    with pytest.raises(ValueError, match="CF_ACCESS_CLIENT_SECRET"):
        firefox_smoke.resolve_cf_access_config(partial_custom)


def test_run_smoke_staging_missing_access_fails_early_without_browser(monkeypatch):
    def _boom():
        raise AssertionError("Selenium must not be imported when Access env is missing")

    monkeypatch.setattr(firefox_smoke, "_import_selenium", _boom)
    cfg = firefox_smoke.SmokeConfig(
        email="qa+ff@example.invalid",
        password="pw_secret_value",
        server="https://staging.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
        cf_access_client_id="only-id-secret",
        cf_access_client_secret="",
    )
    rc, report = firefox_smoke.run_smoke(config=cfg)
    assert rc == firefox_smoke.EXIT_FAIL
    assert report["steps"][0]["name"] == "install"
    assert report["steps"][0]["status"] == "FAIL"
    assert "CF_ACCESS_CLIENT_ID" in report["steps"][0]["reason"]
    assert all(s["status"] == "SKIP" for s in report["steps"][1:])
    dumped = json.dumps(report)
    assert "only-id-secret" not in dumped
    assert "pw_secret_value" not in dumped


def test_load_config_and_geckodriver_env_strips_cf_access():
    cfg = firefox_smoke.load_config_from_env(
        {
            "KEEPFOR_FF_SMOKE_SERVER": "https://staging.keepfor.me/",
            "CF_ACCESS_CLIENT_ID": " id-secret ",
            "CF_ACCESS_CLIENT_SECRET": " sec-secret ",
        }
    )
    assert cfg.server == "https://staging.keepfor.me"
    assert cfg.cf_access_client_id == "id-secret"
    assert cfg.cf_access_client_secret == "sec-secret"

    clean_env = firefox_smoke._build_geckodriver_env(
        {
            "PATH": "/usr/bin",
            "CF_ACCESS_CLIENT_ID": "id-secret",
            "CF_ACCESS_CLIENT_SECRET": "sec-secret",
            "KEEPFOR_FF_SMOKE_PASSWORD": "pw",
        }
    )
    assert "CF_ACCESS_CLIENT_ID" not in clean_env
    assert "CF_ACCESS_CLIENT_SECRET" not in clean_env
    assert "KEEPFOR_FF_SMOKE_PASSWORD" not in clean_env


def test_add_host_permission_to_manifest_and_prepare_addon_copy(tmp_path):
    base_manifest = {
        "manifest_version": 3,
        "name": "Keepfor.me",
        "host_permissions": ["https://app.keepfor.me/*"],
    }

    # Default prod returns unchanged manifest and None added origin
    unchanged, added = firefox_smoke.add_host_permission_to_manifest(
        base_manifest, "https://app.keepfor.me"
    )
    assert added is None
    assert unchanged == base_manifest

    # Staging returns copy with staging origin appended; input dict untouched
    updated, added = firefox_smoke.add_host_permission_to_manifest(
        base_manifest, "https://staging.keepfor.me"
    )
    assert added == "https://staging.keepfor.me/*"
    assert updated["host_permissions"] == [
        "https://app.keepfor.me/*",
        "https://staging.keepfor.me/*",
    ]
    assert base_manifest["host_permissions"] == ["https://app.keepfor.me/*"]

    # Idempotent if already present
    updated2, added2 = firefox_smoke.add_host_permission_to_manifest(
        updated, "https://staging.keepfor.me"
    )
    assert added2 == "https://staging.keepfor.me/*"
    assert updated2["host_permissions"] == updated["host_permissions"]

    # Zip preparation leaves original zip untouched for staging
    src_zip = tmp_path / "src" / f"keepfor-firefox-{_manifest_version()}.zip"
    src_zip.parent.mkdir(parents=True)
    with zipfile.ZipFile(src_zip, "w") as zf:
        zf.writestr("manifest.json", json.dumps(base_manifest))
        zf.writestr("popup.js", "console.log('hi');")

    out_dir = tmp_path / "work"
    same_path, same_origin = firefox_smoke.prepare_addon_for_server(
        src_zip, "https://app.keepfor.me", out_dir
    )
    assert same_path == src_zip
    assert same_origin is None

    copied_zip, copied_origin = firefox_smoke.prepare_addon_for_server(
        src_zip, "https://staging.keepfor.me", out_dir
    )
    assert copied_zip != src_zip
    assert copied_zip.exists()
    assert copied_origin == "https://staging.keepfor.me/*"

    with zipfile.ZipFile(src_zip, "r") as zorig:
        orig_manifest = json.loads(zorig.read("manifest.json").decode("utf-8"))
        assert orig_manifest["host_permissions"] == ["https://app.keepfor.me/*"]

    with zipfile.ZipFile(copied_zip, "r") as zmod:
        mod_manifest = json.loads(zmod.read("manifest.json").decode("utf-8"))
        assert mod_manifest["host_permissions"] == [
            "https://app.keepfor.me/*",
            "https://staging.keepfor.me/*",
        ]
        assert zmod.read("popup.js") == b"console.log('hi');"

    # Unpacked directory copy also works without touching original
    src_dir = tmp_path / "unpacked"
    src_dir.mkdir()
    (src_dir / "manifest.json").write_text(json.dumps(base_manifest), encoding="utf-8")
    copied_dir, dir_origin = firefox_smoke.prepare_addon_for_server(
        src_dir, "https://staging.keepfor.me", out_dir
    )
    assert copied_dir != src_dir
    assert dir_origin == "https://staging.keepfor.me/*"
    assert json.loads((src_dir / "manifest.json").read_text())["host_permissions"] == [
        "https://app.keepfor.me/*"
    ]
    assert json.loads((copied_dir / "manifest.json").read_text())[
        "host_permissions"
    ] == ["https://app.keepfor.me/*", "https://staging.keepfor.me/*"]


def test_build_ca_policies_json_and_missing_mitmproxy(monkeypatch, tmp_path):
    ca_path = tmp_path / "mitmproxy-ca-cert.pem"
    fresh = firefox_smoke.build_ca_policies_json(ca_path)
    assert fresh == {"policies": {"Certificates": {"Install": [str(ca_path)]}}}

    merged = firefox_smoke.build_ca_policies_json(
        ca_path,
        existing_policy={
            "policies": {
                "DisableTelemetry": True,
                "Certificates": {"Install": ["/other/ca.pem", str(ca_path)]},
            }
        },
    )
    assert merged["policies"]["DisableTelemetry"] is True
    assert merged["policies"]["Certificates"]["Install"] == [
        "/other/ca.pem",
        str(ca_path),
    ]

    monkeypatch.setitem(sys.modules, "mitmproxy", None)
    with pytest.raises(RuntimeError, match="mitmproxy"):
        firefox_smoke._import_mitmproxy()


def test_run_smoke_staging_proxy_and_manifest_wiring(monkeypatch, tmp_path):
    src_zip = tmp_path / f"keepfor-firefox-{_manifest_version()}.zip"
    with zipfile.ZipFile(src_zip, "w") as zf:
        zf.writestr(
            "manifest.json",
            json.dumps(
                {
                    "manifest_version": 3,
                    "name": "Keepfor.me",
                    "host_permissions": ["https://app.keepfor.me/*"],
                }
            ),
        )

    oauth_url = "https://staging.keepfor.me/auth/login?next=" + quote(
        "/oauth/authorize?"
        + urlencode(
            {
                "response_type": "code",
                "client_id": "cid",
                "redirect_uri": "https://abc.extensions.allizom.org/",
                "code_challenge": "challenge123",
                "code_challenge_method": "S256",
                "state": "state123",
                "scope": "write offline_access",
            }
        ),
        safe="",
    )

    recorded: dict[str, object] = {"proxy_stopped": False, "ca_cleaned": False}

    class FakeProxy:
        def __init__(self, *, target_server, client_id, client_secret, confdir):
            recorded["proxy_args"] = (target_server, client_id, client_secret)
            self.port = 41234
            self.ca_cert_path = confdir / "mitmproxy-ca-cert.pem"

        def start(self):
            self.ca_cert_path.parent.mkdir(parents=True, exist_ok=True)
            self.ca_cert_path.write_text("FAKE-CA", encoding="utf-8")

        def stop(self):
            recorded["proxy_stopped"] = True

    def fake_ca_trust(ca_cert_path, *, tmp_dir, options, firefox_bin):
        recorded["ca_cert_path"] = ca_cert_path

        def _cleanup():
            recorded["ca_cleaned"] = True

        return _cleanup

    class FakeElement:
        def __init__(self, elem_id: str, on_click=None):
            self.elem_id = elem_id
            self._on_click = on_click
            self.text = "Sign in to Keepfor" if elem_id == "signin-btn" else ""

        def is_displayed(self) -> bool:
            return True

        def clear(self) -> None:
            pass

        def send_keys(self, val: str) -> None:
            recorded["worker_url_sent"] = val

        def click(self) -> None:
            if self._on_click:
                self._on_click()

    class FakeDriver:
        def __init__(self, options=None, service=None):
            recorded["prefs"] = dict(options.prefs)
            self.window_handles = ["popup"]
            self.current_window_handle = "popup"
            self.current_url = "about:blank"
            self.switch_to = SimpleNamespace(window=self._switch_window)

        def _switch_window(self, handle: str) -> None:
            self.current_window_handle = handle
            self.current_url = (
                oauth_url if handle == "auth" else "moz-extension://uuid/popup.html"
            )

        def set_page_load_timeout(self, _timeout: int) -> None:
            pass

        def install_web_extension(self, path: str, permanent: bool = False):
            recorded["installed_path"] = Path(path)
            return SimpleNamespace(id="keepfor@keepfor.me")

        def get(self, url: str) -> None:
            self.current_url = url

        def find_elements(self, _by, value: str):
            if value == "signin-self-hosted":
                return [FakeElement(value)]
            return []

        def find_element(self, _by, value: str) -> FakeElement:
            if value == "signin-btn":
                return FakeElement(
                    value,
                    on_click=lambda: (
                        self.window_handles.append("auth")
                        if "auth" not in self.window_handles
                        else None
                    ),
                )
            return FakeElement(value)

        def close(self) -> None:
            if self.current_window_handle in self.window_handles:
                self.window_handles.remove(self.current_window_handle)

        def quit(self) -> None:
            pass

    class FakeWait:
        def __init__(self, driver, _timeout):
            self._driver = driver

        def until(self, pred):
            return pred(self._driver)

    class FakeOptions:
        def __init__(self):
            self.args = []
            self.prefs = {}
            self.binary_location = ""

        def add_argument(self, arg: str) -> None:
            self.args.append(arg)

        def set_preference(self, key: str, val) -> None:
            self.prefs[key] = val

    class FakeService:
        def __init__(self, executable_path=None, env=None):
            self.env = env

    fake_by = SimpleNamespace(ID="id", CSS_SELECTOR="css selector")
    fake_wd = SimpleNamespace(Firefox=FakeDriver)
    monkeypatch.setattr(
        firefox_smoke,
        "_import_selenium",
        lambda: (fake_wd, FakeOptions, FakeService, fake_by, FakeWait),
    )
    monkeypatch.setattr(firefox_smoke, "_CfAccessProxy", FakeProxy)
    monkeypatch.setattr(firefox_smoke, "_configure_ca_trust", fake_ca_trust)

    cfg = firefox_smoke.SmokeConfig(
        email="",
        password="",
        server="https://staging.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
        cf_access_client_id="cf-id-secret-xyz",
        cf_access_client_secret="cf-sec-secret-xyz",
    )
    rc, report = firefox_smoke.run_smoke(config=cfg, addon_path=src_zip)
    assert rc == firefox_smoke.EXIT_CREDS_MISSING
    assert recorded["proxy_args"] == (
        "https://staging.keepfor.me",
        "cf-id-secret-xyz",
        "cf-sec-secret-xyz",
    )
    assert recorded["proxy_stopped"] is True
    assert recorded["ca_cleaned"] is True
    assert recorded["worker_url_sent"] == "https://staging.keepfor.me"
    assert recorded["installed_path"] != src_zip
    assert recorded["prefs"]["network.proxy.type"] == 1
    assert recorded["prefs"]["network.proxy.http"] == "127.0.0.1"
    assert recorded["prefs"]["network.proxy.http_port"] == 41234
    assert recorded["prefs"]["network.proxy.ssl"] == "127.0.0.1"
    assert recorded["prefs"]["network.proxy.ssl_port"] == 41234
    assert recorded["prefs"]["network.proxy.no_proxies_on"] == ""

    install_step = report["steps"][0]
    assert install_step["status"] == "PASS"
    assert "https://staging.keepfor.me/*" in install_step["reason"]
    assert "Cloudflare Access" in install_step["reason"]

    dumped = json.dumps(report)
    assert "cf-id-secret-xyz" not in dumped
    assert "cf-sec-secret-xyz" not in dumped


@pytest.mark.parametrize(
    ("kind", "text", "expected"),
    [
        (
            "plan_limit",
            "Couldn't save: your plan doesn't allow new saves right now.",
            "save refused: plan limit or read-only account (-32001). "
            "Use an active (not trial-expired) qa+ account",
        ),
        (
            " PLAN_LIMIT ",
            "Unrelated message",
            "save refused: plan limit or read-only account (-32001). "
            "Use an active (not trial-expired) qa+ account",
        ),
        (
            None,
            "Couldn't save: your plan doesn't allow new saves right now "
            "(trial ended or daily limit reached). You're still signed in.",
            "save refused: plan limit or read-only account (-32001). "
            "Use an active (not trial-expired) qa+ account",
        ),
        (
            "insufficient_scope",
            "Scope error",
            "save refused: insufficient scope, sign in again to grant access (-32001)",
        ),
        (
            "",
            "Couldn't save: please sign in again to grant access.",
            "save refused: insufficient scope, sign in again to grant access (-32001)",
        ),
        (
            None,
            "Signed out, sign in again",
            "save failed with a sign-out message after sign-in; on builds before "
            "the plan-limit fix this is also what a plan-limit refusal (-32001) "
            "looks like, check the account plan (trial expired / read-only)",
        ),
        (
            "",
            "  Signed out, sign in again  ",
            "save failed with a sign-out message after sign-in; on builds before "
            "the plan-limit fix this is also what a plan-limit refusal (-32001) "
            "looks like, check the account plan (trial expired / read-only)",
        ),
        (
            None,
            "Signed out, sign in again later",
            "Save failed in popup: Signed out, sign in again later",
        ),
        (
            "",
            "Network error",
            "Save failed in popup: Network error",
        ),
        (
            None,
            None,
            "Save failed in popup: ",
        ),
    ],
)
def test_classify_save_failure(kind, text, expected):
    assert firefox_smoke.classify_save_failure(kind, text) == expected


@pytest.mark.parametrize(
    (
        "error_kind",
        "status_text",
        "signed_out_in_popup",
        "expected_save_reason",
        "expected_cleanup_reason",
    ),
    [
        (
            "plan_limit",
            "Couldn't save: your plan doesn't allow new saves right now "
            "(trial ended or daily limit reached). You're still signed in.",
            False,
            "save refused: plan limit or read-only account (-32001). "
            "Use an active (not trial-expired) qa+ account",
            "signed out",
        ),
        (
            "insufficient_scope",
            "Sign in again to grant access",
            False,
            "save refused: insufficient scope, sign in again to grant access (-32001)",
            "signed out",
        ),
        (
            None,
            "Signed out, sign in again",
            True,
            "save failed with a sign-out message after sign-in; on builds before "
            "the plan-limit fix this is also what a plan-limit refusal (-32001) "
            "looks like, check the account plan (trial expired / read-only)",
            "No stored OAuth accessToken",
        ),
        (
            None,
            "Unexpected error for qa+ff@example.invalid pw_secret_value",
            False,
            "Save failed in popup: Unexpected error for [REDACTED] [REDACTED]",
            "signed out",
        ),
    ],
)
def test_run_smoke_save_failure_reason_plumbing(
    monkeypatch,
    tmp_path,
    error_kind,
    status_text,
    signed_out_in_popup,
    expected_save_reason,
    expected_cleanup_reason,
):
    dummy_xpi = tmp_path / "dummy.xpi"
    dummy_xpi.write_bytes(b"zip")

    oauth_url = "https://app.keepfor.me/auth/login?next=" + quote(
        "/oauth/authorize?"
        + urlencode(
            {
                "response_type": "code",
                "client_id": "cid",
                "redirect_uri": "https://abc.extensions.allizom.org/",
                "code_challenge": "challenge123",
                "code_challenge_method": "S256",
                "state": "state123",
                "scope": "write offline_access",
            }
        ),
        safe="",
    )

    state = {
        "signed_in": False,
        "save_clicked": False,
    }

    class FakeElement:
        def __init__(
            self,
            elem_id: str,
            *,
            text: str = "",
            attrs: dict[str, str] | None = None,
            displayed: bool = True,
            on_click=None,
        ):
            self.elem_id = elem_id
            self.text = text
            self._attrs = dict(attrs or {})
            self._displayed = displayed
            self._on_click = on_click

        def is_displayed(self) -> bool:
            return self._displayed

        def is_enabled(self) -> bool:
            return True

        def get_attribute(self, name: str) -> str | None:
            return self._attrs.get(name)

        def clear(self) -> None:
            pass

        def send_keys(self, _val: str) -> None:
            pass

        def click(self) -> None:
            if self._on_click:
                self._on_click()

    class FakeDriver:
        def __init__(self, options=None, service=None):
            self.window_handles = ["popup"]
            self.current_window_handle = "popup"
            self.current_url = "about:blank"
            self.switch_to = SimpleNamespace(window=self._switch_window)

        def _switch_window(self, handle: str) -> None:
            self.current_window_handle = handle
            if handle == "auth":
                self.current_url = oauth_url
            else:
                self.current_url = "moz-extension://uuid/popup.html"

        def set_page_load_timeout(self, _timeout: int) -> None:
            pass

        def set_script_timeout(self, _timeout: int) -> None:
            pass

        def install_web_extension(self, _path: str, permanent: bool = False):
            return SimpleNamespace(id="keepfor@keepfor.me")

        def get(self, url: str) -> None:
            self.current_url = url

        def execute_script(self, _script: str, *_args) -> None:
            pass

        def execute_async_script(self, _script: str, *_args):
            if signed_out_in_popup:
                return {"ok": False, "error": "No stored OAuth accessToken"}
            return {"ok": True, "payload": {"items": []}}

        def _click_signin(self) -> None:
            if "auth" not in self.window_handles:
                self.window_handles.append("auth")

        def _click_login_submit(self) -> None:
            if "auth" in self.window_handles:
                self.window_handles.remove("auth")
            state["signed_in"] = True

        def _click_save(self) -> None:
            state["save_clicked"] = True

        def _click_signout(self) -> None:
            state["signed_in"] = False

        def find_elements(self, _by, value: str):
            if self.current_window_handle == "auth":
                if value == 'input[name="email"]':
                    return [FakeElement(value)]
                return []
            if value == "signout-btn":
                return [
                    FakeElement(
                        value,
                        displayed=state["signed_in"] and not signed_out_in_popup,
                        on_click=self._click_signout,
                    )
                ]
            return []

        def find_element(self, _by, value: str) -> FakeElement:
            if value == "signin-btn":
                return FakeElement(
                    value, text="Sign in to Keepfor", on_click=self._click_signin
                )
            if value == 'form button[type="submit"]':
                return FakeElement(value, on_click=self._click_login_submit)
            if value == "signin-view":
                return FakeElement(value, displayed=not state["signed_in"])
            if value == "main-view":
                cls = "main-view" if state["signed_in"] else "main-view hidden"
                return FakeElement(value, attrs={"class": cls})
            if value == "user-display":
                return FakeElement(value, displayed=state["signed_in"])
            if value == "save-btn":
                return FakeElement(value, on_click=self._click_save)
            if value == "status":
                attrs = {"class": "status error"} if state["save_clicked"] else {}
                if state["save_clicked"] and error_kind is not None:
                    attrs["data-error-kind"] = error_kind
                return FakeElement(
                    value,
                    attrs=attrs,
                    displayed=state["save_clicked"],
                )
            if value == "status-text":
                return FakeElement(
                    value,
                    text=status_text if state["save_clicked"] else "",
                )
            return FakeElement(value)

        def close(self) -> None:
            if self.current_window_handle in self.window_handles:
                self.window_handles.remove(self.current_window_handle)

        def quit(self) -> None:
            pass

    class FakeWait:
        def __init__(self, driver, _timeout):
            self._driver = driver

        def until(self, pred):
            return pred(self._driver)

    class FakeOptions:
        def __init__(self):
            self.args = []
            self.prefs = {}
            self.binary_location = ""

        def add_argument(self, arg: str) -> None:
            self.args.append(arg)

        def set_preference(self, key: str, val) -> None:
            self.prefs[key] = val

    class FakeService:
        def __init__(self, executable_path=None, env=None):
            self.env = env

    fake_by = SimpleNamespace(ID="id", CSS_SELECTOR="css selector")
    fake_wd = SimpleNamespace(Firefox=FakeDriver)
    monkeypatch.setattr(
        firefox_smoke,
        "_import_selenium",
        lambda: (fake_wd, FakeOptions, FakeService, fake_by, FakeWait),
    )

    cfg = firefox_smoke.SmokeConfig(
        email="qa+ff@example.invalid",
        password="pw_secret_value",
        server="https://app.keepfor.me",
        firefox_bin="",
        geckodriver_path="",
    )
    rc, report = firefox_smoke.run_smoke(config=cfg, addon_path=dummy_xpi)
    assert rc == firefox_smoke.EXIT_FAIL
    by_name = {s["name"]: s for s in report["steps"]}
    assert [s["status"] for s in report["steps"]] == [
        "PASS",
        "PASS",
        "PASS",
        "PASS",
        "FAIL",
        "SKIP",
        "PASS",
    ]
    assert by_name["save"]["reason"] == expected_save_reason
    assert by_name["delete"]["reason"] == "Skipped after save failure"
    assert by_name["cleanup"]["reason"] == expected_cleanup_reason
    dumped = json.dumps(report)
    assert "pw_secret_value" not in dumped
    assert "qa+ff@example.invalid" not in dumped


def test_run_cleanup_no_stored_token_after_save_failure(monkeypatch):
    class FakeDriver:
        def __init__(self):
            self.window_handles = ["popup"]
            self.switch_to = SimpleNamespace(window=lambda _h: None)

        def find_elements(self, _by, _val):
            return []

    fake_by = SimpleNamespace(ID="id")
    fake_wait = SimpleNamespace()

    def _raise_missing_token(*_args, **_kwargs):
        raise RuntimeError("No stored OAuth accessToken")

    monkeypatch.setattr(
        firefox_smoke, "_find_matching_smoke_items", _raise_missing_token
    )

    after_save_fail = firefox_smoke._run_cleanup(
        FakeDriver(),
        fake_by,
        fake_wait,
        popup_handle="popup",
        server="https://app.keepfor.me",
        target_url="https://example.com/?keepfor_ff_smoke=abc",
        signed_in=True,
        deadline=9999999999.0,
        secrets_to_redact=(),
        save_failed=True,
    )
    assert after_save_fail["status"] == "PASS"
    assert after_save_fail["reason"] == "No stored OAuth accessToken"
    assert "leftover check error" not in after_save_fail["reason"]

    without_save_fail = firefox_smoke._run_cleanup(
        FakeDriver(),
        fake_by,
        fake_wait,
        popup_handle="popup",
        server="https://app.keepfor.me",
        target_url="https://example.com/?keepfor_ff_smoke=abc",
        signed_in=True,
        deadline=9999999999.0,
        secrets_to_redact=(),
        save_failed=False,
    )
    assert without_save_fail["status"] == "PASS"
    assert without_save_fail["reason"] == (
        "leftover check error: No stored OAuth accessToken"
    )

    def _raise_http_error(*_args, **_kwargs):
        raise RuntimeError("HTTP 500")

    monkeypatch.setattr(firefox_smoke, "_find_matching_smoke_items", _raise_http_error)
    other_error_after_save_fail = firefox_smoke._run_cleanup(
        FakeDriver(),
        fake_by,
        fake_wait,
        popup_handle="popup",
        server="https://app.keepfor.me",
        target_url="https://example.com/?keepfor_ff_smoke=abc",
        signed_in=True,
        deadline=9999999999.0,
        secrets_to_redact=(),
        save_failed=True,
    )
    assert other_error_after_save_fail["status"] == "PASS"
    assert other_error_after_save_fail["reason"] == "leftover check error: HTTP 500"


def test_amo_default_version_follows_manifest_and_ignores_cwd(monkeypatch, tmp_path):
    manifest_ver = _manifest_version()
    assert amo_button_check.DEFAULT_EXPECTED_VERSION == manifest_ver
    assert amo_button_check.load_manifest_version() == manifest_ver

    # Running from another cwd with a decoy manifest must still read the repo manifest.
    decoy_dir = tmp_path / "browser-extension"
    decoy_dir.mkdir()
    (decoy_dir / "manifest.json").write_text(
        json.dumps({"version": "9.9.9"}), encoding="utf-8"
    )
    monkeypatch.chdir(tmp_path)
    assert amo_button_check.load_manifest_version() == manifest_ver


def test_amo_validate_0_3_1_href_passes_when_manifest_is_0_3_1():
    manifest_ver = _manifest_version()
    if manifest_ver == "0.3.1":
        ok, path, _ = amo_button_check.validate_amo_install_href(
            "/firefox/downloads/file/5378018/keepfor_me-0.3.1.xpi"
        )
        assert ok is True
        assert path == "/firefox/downloads/file/5378018/keepfor_me-0.3.1.xpi"

    ok, path, _ = amo_button_check.validate_amo_install_href(
        f"/firefox/downloads/file/5378018/keepfor_me-{manifest_ver}.xpi",
        amo_button_check.load_manifest_version(),
    )
    assert ok is True
    assert path == f"/firefox/downloads/file/5378018/keepfor_me-{manifest_ver}.xpi"


def test_amo_main_uses_manifest_version_and_version_override(monkeypatch, tmp_path):
    seen_versions: list[str] = []

    def _fake_run_amo_check(**kwargs):
        ver = kwargs["expected_version"]
        seen_versions.append(ver)
        return 0, amo_button_check.format_amo_report(
            listing_url=kwargs["listing_url"],
            expected_version=ver,
            mode="headless",
            button_passed=True,
            button_reason="ok",
            href_path=f"/firefox/downloads/file/5378018/keepfor_me-{ver}.xpi",
            click_behavior="nothing_happened",
            click_detail="ok",
        )

    monkeypatch.setattr(amo_button_check, "run_amo_check", _fake_run_amo_check)

    assert amo_button_check.main([]) == 0
    assert seen_versions[-1] == _manifest_version()

    assert amo_button_check.main(["--version", "0.4.0"]) == 0
    assert seen_versions[-1] == "0.4.0"

    # Explicit --version overrides even when manifest cannot be read.
    monkeypatch.setattr(amo_button_check, "MANIFEST_PATH", tmp_path / "missing.json")
    assert amo_button_check.main(["--version", "0.5.0"]) == 0
    assert seen_versions[-1] == "0.5.0"


@pytest.mark.parametrize(
    "raw_content",
    [
        None,
        "{not valid json",
        "[]",
        json.dumps({"name": "Keepfor.me"}),
        json.dumps({"version": "   "}),
    ],
)
def test_amo_main_fails_clearly_when_manifest_unreadable_or_missing_version(
    monkeypatch, tmp_path, capsys, raw_content
):
    bad_manifest = tmp_path / "manifest.json"
    if raw_content is not None:
        bad_manifest.write_text(raw_content, encoding="utf-8")

    def _boom(**_kwargs):
        raise AssertionError("run_amo_check must not run when manifest version fails")

    monkeypatch.setattr(amo_button_check, "MANIFEST_PATH", bad_manifest)
    monkeypatch.setattr(amo_button_check, "run_amo_check", _boom)

    rc = amo_button_check.main([])
    captured = capsys.readouterr()
    assert rc != 0
    assert "0.3.0" not in captured.err
    assert str(bad_manifest) in captured.err
