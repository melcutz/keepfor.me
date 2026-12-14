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
import asyncio
import json
import os
import re
import secrets
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import zipfile
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Sequence
from urllib.parse import parse_qs, urljoin, urlparse

DEFAULT_SERVER = "https://app.keepfor.me"
STAGING_SERVER = "https://staging.keepfor.me"
STAGING_HOST = "staging.keepfor.me"
CF_ACCESS_ID_HEADER = "CF-Access-Client-Id"
CF_ACCESS_SECRET_HEADER = "CF-Access-Client-Secret"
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
    cf_access_client_id: str = ""
    cf_access_client_secret: str = ""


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
        cf_access_client_id=(source.get("CF_ACCESS_CLIENT_ID") or "").strip(),
        cf_access_client_secret=(source.get("CF_ACCESS_CLIENT_SECRET") or "").strip(),
    )


def server_origin_pattern(server: str) -> str:
    """Return the WebExtension match pattern for the server origin."""
    parsed = urlparse(normalize_server_url(server))
    return f"{parsed.scheme.lower()}://{parsed.netloc.lower()}/*"


def is_staging_server(server: str) -> bool:
    """Return True when the normalized server points to the staging host."""
    parsed = urlparse(normalize_server_url(server))
    return (parsed.hostname or "").lower() == STAGING_HOST


def resolve_cf_access_config(
    config: SmokeConfig, *, explicit_cf_access: bool = False
) -> bool:
    """Return whether Cloudflare Access proxy injection should run, or raise.

    Default production (https://app.keepfor.me) runs without a proxy unless
    --cf-access is passed explicitly. Staging or --cf-access requires both
    CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET to be set.
    """
    norm_server = normalize_server_url(config.server)
    is_default_prod = norm_server == DEFAULT_SERVER
    has_id = bool((config.cf_access_client_id or "").strip())
    has_secret = bool((config.cf_access_client_secret or "").strip())

    if is_default_prod and not explicit_cf_access:
        return False

    needs_access = (
        is_staging_server(norm_server) or explicit_cf_access or has_id or has_secret
    )
    if not needs_access:
        return False

    if not (has_id and has_secret):
        raise ValueError(
            "Cloudflare Access credentials required for this server: set both "
            "CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET"
        )
    return True


def _effective_port(parsed: Any) -> int | None:
    if parsed.port is not None:
        return int(parsed.port)
    scheme = (parsed.scheme or "").lower()
    if scheme == "https":
        return 443
    if scheme == "http":
        return 80
    return None


def should_inject_cf_access_headers(
    request_host: str | None,
    target_server: str,
    *,
    request_scheme: str | None = None,
    request_port: int | None = None,
) -> bool:
    """Return True only when the request targets the protected server host."""
    if not request_host:
        return False
    clean_req_host = request_host.strip().rstrip(".").lower()
    if not clean_req_host:
        return False

    parsed_target = urlparse(normalize_server_url(target_server))
    target_host = (parsed_target.hostname or "").strip().rstrip(".").lower()
    if not target_host or clean_req_host != target_host:
        return False

    if request_scheme is not None:
        if request_scheme.strip().lower() != parsed_target.scheme.lower():
            return False

    if request_port is not None:
        expected_port = _effective_port(parsed_target)
        if expected_port is not None and int(request_port) != expected_port:
            return False

    return True


def add_host_permission_to_manifest(
    manifest: Mapping[str, Any], server: str
) -> tuple[dict[str, Any], str | None]:
    """Return a manifest copy with custom server origin in host_permissions."""
    cloned: dict[str, Any] = json.loads(json.dumps(manifest))
    norm_server = normalize_server_url(server)
    if norm_server == DEFAULT_SERVER:
        return cloned, None

    origin_pattern = server_origin_pattern(norm_server)
    hosts = [str(h) for h in (cloned.get("host_permissions") or []) if h]
    if origin_pattern not in hosts:
        hosts.append(origin_pattern)
    cloned["host_permissions"] = hosts
    return cloned, origin_pattern


def prepare_addon_for_server(
    source_addon: Path, server: str, out_dir: Path
) -> tuple[Path, str | None]:
    """Prepare a temporary add-on copy with custom server host_permissions if needed."""
    norm_server = normalize_server_url(server)
    if norm_server == DEFAULT_SERVER:
        return source_addon, None

    out_dir.mkdir(parents=True, exist_ok=True)
    if source_addon.is_dir():
        dest_dir = out_dir / f"{source_addon.name}-custom-host"
        if dest_dir.exists():
            shutil.rmtree(dest_dir)
        shutil.copytree(source_addon, dest_dir)
        manifest_path = dest_dir / "manifest.json"
        manifest_data = json.loads(manifest_path.read_text(encoding="utf-8"))
        updated, added_origin = add_host_permission_to_manifest(
            manifest_data, norm_server
        )
        manifest_path.write_text(json.dumps(updated, indent=2), encoding="utf-8")
        return dest_dir, added_origin

    dest_suffix = source_addon.suffix or ".zip"
    dest_zip = out_dir / f"{source_addon.stem}-custom-host{dest_suffix}"
    added_origin: str | None = None
    saw_manifest = False
    with (
        zipfile.ZipFile(source_addon, "r") as zin,
        zipfile.ZipFile(
            dest_zip, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
        ) as zout,
    ):
        for info in zin.infolist():
            data = zin.read(info.filename)
            if info.filename == "manifest.json":
                saw_manifest = True
                manifest_data = json.loads(data.decode("utf-8"))
                updated, added_origin = add_host_permission_to_manifest(
                    manifest_data, norm_server
                )
                data = json.dumps(updated, indent=2).encode("utf-8")
            zout.writestr(info, data)
    if not saw_manifest:
        raise FileNotFoundError("Extension archive is missing manifest.json")
    return dest_zip, added_origin


def build_ca_policies_json(
    ca_cert_path: Path, existing_policy: Mapping[str, Any] | None = None
) -> dict[str, Any]:
    """Build or merge a Firefox policies.json dict that installs ca_cert_path."""
    doc: dict[str, Any] = (
        json.loads(json.dumps(existing_policy)) if existing_policy else {}
    )
    policies = doc.setdefault("policies", {})
    if not isinstance(policies, dict):
        policies = {}
        doc["policies"] = policies
    certs = policies.setdefault("Certificates", {})
    if not isinstance(certs, dict):
        certs = {}
        policies["Certificates"] = certs
    install_list = [str(p) for p in (certs.get("Install") or []) if p]
    cert_str = str(ca_cert_path)
    if cert_str not in install_list:
        install_list.append(cert_str)
    certs["Install"] = install_list
    return doc


class CfAccessAddon:
    """Mitmproxy addon injecting Cloudflare Access headers for the target host only."""

    def __init__(self, target_server: str, client_id: str, client_secret: str) -> None:
        self.target_server = normalize_server_url(target_server)
        self.client_id = client_id
        self.client_secret = client_secret

    def request(self, flow: Any) -> None:
        req = flow.request
        req_host = getattr(req, "pretty_host", None) or getattr(req, "host", "")
        req_scheme = getattr(req, "scheme", None)
        req_port = getattr(req, "port", None)
        if should_inject_cf_access_headers(
            req_host,
            self.target_server,
            request_scheme=req_scheme,
            request_port=req_port,
        ):
            req.headers[CF_ACCESS_ID_HEADER] = self.client_id
            req.headers[CF_ACCESS_SECRET_HEADER] = self.client_secret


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


def classify_save_failure(kind: str | None, text: str | None) -> str:
    """Classify a popup save failure into an actionable smoke-step reason."""
    clean_kind = str(kind or "").strip().lower()
    clean_text = str(text or "").strip()
    lower_text = clean_text.lower()
    if clean_kind == "plan_limit" or "plan doesn't allow new saves" in lower_text:
        return (
            "save refused: plan limit or read-only account (-32001). "
            "Use an active (not trial-expired) qa+ account"
        )
    if clean_kind == "insufficient_scope" or "grant access" in lower_text:
        return (
            "save refused: insufficient scope, sign in again to grant access (-32001)"
        )
    if clean_text == "Signed out, sign in again":
        return (
            "save failed with a sign-out message after sign-in; on builds before "
            "the plan-limit fix this is also what a plan-limit refusal (-32001) "
            "looks like, check the account plan (trial expired / read-only)"
        )
    return f"Save failed in popup: {clean_text}"


def _is_missing_oauth_token_error(message: str) -> bool:
    lowered = str(message or "").lower()
    return "no stored oauth" in lowered and "token" in lowered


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
    clean = {
        k: v
        for k, v in source.items()
        if not k.startswith("KEEPFOR_FF_SMOKE_") and not k.startswith("CF_ACCESS_")
    }
    clean["MOZ_REMOTE_ALLOW_SYSTEM_ACCESS"] = "1"
    return clean


def _import_mitmproxy() -> tuple[Any, Any]:
    try:
        from mitmproxy import options as mitm_options
        from mitmproxy.tools.dump import DumpMaster
    except ImportError as exc:
        raise RuntimeError(
            "mitmproxy is required for Cloudflare Access proxy support; "
            "install mitmproxy in the active Python environment"
        ) from exc
    return mitm_options, DumpMaster


class _CfAccessProxy:
    """In-process mitmproxy instance bound to 127.0.0.1 on an ephemeral port."""

    def __init__(
        self, *, target_server: str, client_id: str, client_secret: str, confdir: Path
    ) -> None:
        self._target_server = target_server
        self._client_id = client_id
        self._client_secret = client_secret
        self._confdir = confdir
        self._thread: threading.Thread | None = None
        self._loop: asyncio.AbstractEventLoop | None = None
        self._master: Any = None
        self.port: int = 0
        self.ca_cert_path: Path = confdir / "mitmproxy-ca-cert.pem"

    def start(self, timeout: float = 10.0) -> None:
        mitm_options, dump_master_cls = _import_mitmproxy()
        self._confdir.mkdir(parents=True, exist_ok=True)
        opts = mitm_options.Options(
            listen_host="127.0.0.1",
            listen_port=0,
            confdir=str(self._confdir),
        )
        addon = CfAccessAddon(self._target_server, self._client_id, self._client_secret)
        ready = threading.Event()
        errors: list[BaseException] = []

        def _worker() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            self._loop = loop

            async def _run() -> None:
                master = dump_master_cls(
                    opts, loop=loop, with_termlog=False, with_dumper=False
                )
                master.addons.add(addon)
                self._master = master
                run_task = asyncio.create_task(master.run())
                try:
                    for _ in range(200):
                        proxyserver = master.addons.get("proxyserver")
                        addrs = proxyserver.listen_addrs() if proxyserver else ()
                        if addrs and self.ca_cert_path.exists():
                            self.port = int(addrs[0][1])
                            ready.set()
                            break
                        if run_task.done():
                            break
                        await asyncio.sleep(0.05)
                    await run_task
                finally:
                    ready.set()

            try:
                loop.run_until_complete(_run())
            except BaseException as exc:  # pragma: no cover - defensive cleanup
                errors.append(exc)
                ready.set()
            finally:
                loop.close()

        self._thread = threading.Thread(
            target=_worker, name="keepfor-cf-access-proxy", daemon=True
        )
        self._thread.start()
        if not ready.wait(timeout=timeout):
            self.stop()
            raise TimeoutError("Timed out waiting for local mitmproxy to start")
        if errors:
            self.stop()
            raise RuntimeError(f"Local mitmproxy failed: {errors[0]}") from errors[0]
        if not self.port or not self.ca_cert_path.exists():
            self.stop()
            raise RuntimeError("Local mitmproxy started without port or CA certificate")

    def stop(self) -> None:
        if self._loop is not None and self._master is not None:
            try:
                if not self._loop.is_closed():
                    self._loop.call_soon_threadsafe(self._master.shutdown)
            except Exception:
                pass
        if self._thread is not None:
            self._thread.join(timeout=5.0)
            self._thread = None


def _configure_firefox_proxy(options: Any, port: int) -> None:
    options.set_preference("network.proxy.type", 1)
    options.set_preference("network.proxy.http", "127.0.0.1")
    options.set_preference("network.proxy.http_port", port)
    options.set_preference("network.proxy.ssl", "127.0.0.1")
    options.set_preference("network.proxy.ssl_port", port)
    options.set_preference("network.proxy.no_proxies_on", "")
    options.set_preference("network.http.http3.enable", False)


def _resolve_firefox_binary(configured_bin: str) -> str:
    if configured_bin:
        return configured_bin
    return shutil.which("firefox") or ""


def _configure_ca_trust(
    ca_cert_path: Path,
    *,
    tmp_dir: Path,
    options: Any,
    firefox_bin: str,
) -> Callable[[], None]:
    """Trust mitmproxy CA in Firefox via certutil or enterprise policies.json."""
    certutil_bin = shutil.which("certutil")
    if certutil_bin:
        profile_dir = tmp_dir / "firefox-profile"
        profile_dir.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [certutil_bin, "-N", "-d", f"sql:{profile_dir}", "--empty-password"],
            check=True,
            capture_output=True,
            text=True,
        )
        subprocess.run(
            [
                certutil_bin,
                "-A",
                "-n",
                "mitmproxy",
                "-t",
                "C,,",
                "-i",
                str(ca_cert_path),
                "-d",
                f"sql:{profile_dir}",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        options.add_argument("-profile")
        options.add_argument(str(profile_dir))
        return lambda: None

    resolved_bin = _resolve_firefox_binary(firefox_bin)
    if not resolved_bin:
        raise RuntimeError(
            "certutil (libnss3-tools) is not installed and Firefox binary could not "
            "be located for enterprise policy CA installation"
        )
    ff_dir = Path(resolved_bin).resolve().parent
    if str(ff_dir).startswith("/etc/"):
        raise RuntimeError("Refusing to write enterprise policy under /etc")
    dist_dir = ff_dir / "distribution"
    check_dir = dist_dir if dist_dir.exists() else ff_dir
    if not os.access(check_dir, os.W_OK):
        raise RuntimeError(
            f"certutil (libnss3-tools) is not installed and Firefox distribution "
            f"directory is not writable: {dist_dir}"
        )

    dist_dir.mkdir(parents=True, exist_ok=True)
    policies_path = dist_dir / "policies.json"
    backup_bytes: bytes | None = None
    existing_policy: Mapping[str, Any] | None = None
    if policies_path.exists():
        backup_bytes = policies_path.read_bytes()
        existing_policy = json.loads(backup_bytes.decode("utf-8"))

    merged = build_ca_policies_json(ca_cert_path, existing_policy=existing_policy)
    policies_path.write_text(json.dumps(merged, indent=2) + "\n", encoding="utf-8")

    def _restore_policies() -> None:
        try:
            if backup_bytes is not None:
                policies_path.write_bytes(backup_bytes)
            elif policies_path.exists():
                policies_path.unlink()
        except Exception:
            pass

    return _restore_policies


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


def _set_custom_server_in_popup(
    driver: Any,
    server: str,
    *,
    by_cls: Any = None,
    wait_cls: Any = None,
    timeout: float = 10.0,
) -> None:
    if normalize_server_url(server) == DEFAULT_SERVER:
        return
    if by_cls is not None and wait_cls is not None and hasattr(driver, "find_elements"):
        links = driver.find_elements(by_cls.ID, "signin-self-hosted")
        if links and links[0].is_displayed():
            links[0].click()
            wait_cls(driver, timeout).until(
                lambda d: d.find_element(by_cls.ID, "worker-url").is_displayed()
            )
            worker_input = driver.find_element(by_cls.ID, "worker-url")
            worker_input.clear()
            worker_input.send_keys(server)
            driver.find_element(by_cls.ID, "config-oauth-link").click()
            wait_cls(driver, timeout).until(
                lambda d: d.find_element(by_cls.ID, "signin-btn").is_displayed()
            )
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
    cf_access: bool = False,
) -> tuple[int, dict[str, Any]]:
    """Run the Firefox extension smoke suite and return (exit_code, report)."""
    secrets_to_redact = [
        s
        for s in (
            config.password,
            config.email,
            config.cf_access_client_id,
            config.cf_access_client_secret,
        )
        if s
    ]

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

    try:
        use_cf_access = resolve_cf_access_config(config, explicit_cf_access=cf_access)
    except ValueError as exc:
        steps = [
            _step_entry(
                "install",
                "FAIL",
                sanitize_reason(str(exc), secrets_to_redact),
                time.monotonic(),
            )
        ]
        _skip_remaining(steps, 1, "Skipped after Cloudflare Access configuration error")
        report = format_report(steps, server=config.server, headless=headless)
        return compute_exit_code(steps), report

    webdriver, options_cls, service_cls, by_cls, wait_cls = _import_selenium()
    deadline = time.monotonic() + overall_timeout
    steps: list[dict[str, Any]] = []
    pinned_uuid = str(uuid.uuid4())
    driver = None
    proxy: _CfAccessProxy | None = None
    ca_cleanup: Callable[[], None] | None = None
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

                install_addon_path, added_origin = prepare_addon_for_server(
                    resolved_addon, config.server, tmp_dir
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

                if use_cf_access:
                    proxy = _CfAccessProxy(
                        target_server=config.server,
                        client_id=config.cf_access_client_id,
                        client_secret=config.cf_access_client_secret,
                        confdir=tmp_dir / "mitmproxy",
                    )
                    proxy.start()
                    _configure_firefox_proxy(options, proxy.port)
                    ca_cleanup = _configure_ca_trust(
                        proxy.ca_cert_path,
                        tmp_dir=tmp_dir,
                        options=options,
                        firefox_bin=config.firefox_bin,
                    )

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
                installed_id = _install_temp_addon(driver, install_addon_path)
                if not installed_id:
                    raise RuntimeError("install_addon returned empty add-on ID")
                install_reason = f"Installed temporary add-on ({installed_id})"
                if added_origin:
                    install_reason += (
                        f"; added host_permissions for {added_origin} in temp copy"
                    )
                if use_cf_access:
                    install_reason += "; enabled local Cloudflare Access header proxy"
                steps.append(
                    _step_entry(
                        "install",
                        "PASS",
                        install_reason,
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
                _set_custom_server_in_popup(
                    driver,
                    config.server,
                    by_cls=by_cls,
                    wait_cls=wait_cls,
                    timeout=_remaining_timeout(deadline),
                )
                before_handles = list(driver.window_handles)
                driver.find_element(by_cls.ID, "signin-btn").click()

                def _auth_window_or_error(d: Any) -> bool:
                    if len(d.window_handles) > len(before_handles):
                        return True
                    if hasattr(d, "find_elements"):
                        status_els = d.find_elements(by_cls.ID, "signin-status")
                        if status_els:
                            cls = (status_els[0].get_attribute("class") or "").split()
                            if "error" in cls and status_els[0].is_displayed():
                                txt = status_els[0].text.strip()
                                raise RuntimeError(
                                    f"Sign-in failed before OAuth redirect: {txt}"
                                )
                    return False

                wait_cls(driver, _remaining_timeout(deadline)).until(
                    _auth_window_or_error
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
                        save_failed=True,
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
                      statusEl.removeAttribute("data-error-kind");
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
                        kind = status_el.get_attribute("data-error-kind")
                        try:
                            txt = (
                                d.find_element(by_cls.ID, "status-text").text or ""
                            ).strip()
                        except Exception:
                            txt = ""
                        if not txt:
                            txt = (getattr(status_el, "text", "") or "").strip()
                        raise RuntimeError(classify_save_failure(kind, txt))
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
                        save_failed=True,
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
            if ca_cleanup is not None:
                try:
                    ca_cleanup()
                except Exception:
                    pass
            if proxy is not None:
                try:
                    proxy.stop()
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
    save_failed: bool = False,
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
                    if save_failed and _is_missing_oauth_token_error(safe_err):
                        notes.append(safe_err)
                    else:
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
    parser.add_argument(
        "--cf-access",
        action="store_true",
        default=False,
        help=(
            "Force local mitmproxy Cloudflare Access header injection "
            "(uses CF_ACCESS_CLIENT_ID / CF_ACCESS_CLIENT_SECRET)"
        ),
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
        cf_access=bool(args.cf_access),
    )

    if args.json_path:
        args.json_path.parent.mkdir(parents=True, exist_ok=True)
        args.json_path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")

    _print_report(report)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
