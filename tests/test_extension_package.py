# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

import hashlib
import json
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import zipfile
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
BUILD_SCRIPT = REPO_ROOT / "scripts" / "build_extension.py"
STORE_DIR = REPO_ROOT / "browser-extension" / "store"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while chunk := f.read(65536):
            h.update(chunk)
    return h.hexdigest()


def read_png_dimensions(path: Path) -> tuple[int, int]:
    with open(path, "rb") as f:
        hdr = f.read(24)
        assert hdr[:8] == b"\x89PNG\r\n\x1a\n", f"Invalid PNG: {path}"
        w, h = struct.unpack(">II", hdr[16:24])
        return w, h


def test_build_script_reproducibility():
    """Building twice into separate output directories must produce identical hashes."""
    with (
        tempfile.TemporaryDirectory() as td1,
        tempfile.TemporaryDirectory() as td2,
    ):
        res1 = subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--out", td1],
            capture_output=True,
            text=True,
            check=True,
        )
        assert "Built keepfor-chrome-0.3.0.zip" in res1.stdout
        assert "Built keepfor-firefox-0.3.0.zip" in res1.stdout

        res2 = subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--out", td2],
            capture_output=True,
            text=True,
            check=True,
        )
        assert "Built keepfor-chrome-0.3.0.zip" in res2.stdout
        assert "Built keepfor-firefox-0.3.0.zip" in res2.stdout

        chrome_hash1 = sha256_file(Path(td1) / "keepfor-chrome-0.3.0.zip")
        chrome_hash2 = sha256_file(Path(td2) / "keepfor-chrome-0.3.0.zip")
        assert chrome_hash1 == chrome_hash2, "Chrome zip is not reproducible"

        firefox_hash1 = sha256_file(Path(td1) / "keepfor-firefox-0.3.0.zip")
        firefox_hash2 = sha256_file(Path(td2) / "keepfor-firefox-0.3.0.zip")
        assert firefox_hash1 == firefox_hash2, "Firefox zip is not reproducible"


def test_chrome_store_package_matches_default_without_key():
    """--store produces keepfor-chrome-store zip identical to default except no key."""
    with (
        tempfile.TemporaryDirectory() as td_default,
        tempfile.TemporaryDirectory() as td_store1,
        tempfile.TemporaryDirectory() as td_store2,
    ):
        subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--out", td_default],
            check=True,
        )
        res1 = subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--store", "--out", td_store1],
            capture_output=True,
            text=True,
            check=True,
        )
        assert "Built keepfor-chrome-store-0.3.0.zip" in res1.stdout
        assert "Built keepfor-firefox-0.3.0.zip" in res1.stdout

        subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--store", "--out", td_store2],
            check=True,
        )

        default_chrome_zip = Path(td_default) / "keepfor-chrome-0.3.0.zip"
        store_chrome_zip1 = Path(td_store1) / "keepfor-chrome-store-0.3.0.zip"
        store_chrome_zip2 = Path(td_store2) / "keepfor-chrome-store-0.3.0.zip"

        assert default_chrome_zip.exists()
        assert store_chrome_zip1.exists()
        assert store_chrome_zip2.exists()
        assert sha256_file(store_chrome_zip1) == sha256_file(store_chrome_zip2), (
            "Store Chrome zip is not reproducible"
        )

        # Firefox zip must be unaffected in store mode
        default_fx_zip = Path(td_default) / "keepfor-firefox-0.3.0.zip"
        store_fx_zip = Path(td_store1) / "keepfor-firefox-0.3.0.zip"
        assert sha256_file(default_fx_zip) == sha256_file(store_fx_zip)

        with (
            zipfile.ZipFile(default_chrome_zip, "r") as zf_def,
            zipfile.ZipFile(store_chrome_zip1, "r") as zf_store,
        ):
            def_names = zf_def.namelist()
            store_names = zf_store.namelist()
            assert store_names == def_names

            for name in def_names:
                if name == "manifest.json":
                    continue
                assert zf_store.read(name) == zf_def.read(name), (
                    f"Non-manifest file differs in store zip: {name}"
                )

            def_manifest_raw = zf_def.read("manifest.json").decode("utf-8")
            store_manifest_raw = zf_store.read("manifest.json").decode("utf-8")
            def_manifest = json.loads(def_manifest_raw)
            store_manifest = json.loads(store_manifest_raw)

            assert "key" in def_manifest
            assert "key" not in store_manifest

            expected_manifest = dict(def_manifest)
            expected_manifest.pop("key")
            assert store_manifest == expected_manifest
            assert list(store_manifest.keys()) == [
                k for k in def_manifest.keys() if k != "key"
            ]
            assert store_manifest_raw == json.dumps(expected_manifest, indent=2)


def test_chrome_store_build_succeeds_without_public_key_file():
    """Store mode builds without chrome-public-key.txt; default mode requires it."""
    with tempfile.TemporaryDirectory() as td:
        td_path = Path(td)
        src_copy = td_path / "browser-extension"
        shutil.copytree(REPO_ROOT / "browser-extension", src_copy)
        (src_copy / "store" / "chrome-public-key.txt").unlink()

        out_default = td_path / "out-default"
        res_default = subprocess.run(
            [
                sys.executable,
                str(BUILD_SCRIPT),
                "--source-dir",
                str(src_copy),
                "--out",
                str(out_default),
            ],
            capture_output=True,
            text=True,
        )
        assert res_default.returncode != 0

        out_store = td_path / "out-store"
        subprocess.run(
            [
                sys.executable,
                str(BUILD_SCRIPT),
                "--store",
                "--source-dir",
                str(src_copy),
                "--out",
                str(out_store),
            ],
            check=True,
        )

        store_zip = out_store / "keepfor-chrome-store-0.3.0.zip"
        fx_zip = out_store / "keepfor-firefox-0.3.0.zip"
        assert store_zip.exists()
        assert fx_zip.exists()

        with zipfile.ZipFile(store_zip, "r") as zf:
            manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
            assert "key" not in manifest


def test_chrome_package_manifest_and_contents():
    """Chrome package must have exact permissions and exclude tests/store."""
    with tempfile.TemporaryDirectory() as td:
        subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--out", td],
            check=True,
        )
        chrome_zip = Path(td) / "keepfor-chrome-0.3.0.zip"

        with zipfile.ZipFile(chrome_zip, "r") as zf:
            names = zf.namelist()
            # Assert excluded files
            for name in names:
                assert not name.startswith("store/"), (
                    f"Store asset shipped in zip: {name}"
                )
                assert not name.startswith("test/"), f"Test file shipped in zip: {name}"
                assert not name.endswith(".test.mjs"), (
                    f"Test file shipped in zip: {name}"
                )
                assert "/." not in name and not name.startswith("."), (
                    f"Dotfile in zip: {name}"
                )

            manifest_bytes = zf.read("manifest.json")
            manifest = json.loads(manifest_bytes.decode("utf-8"))

            assert manifest.get("manifest_version") == 3
            assert manifest.get("version") == "0.3.0"
            assert manifest.get("homepage_url") == "https://keepfor.me"
            assert "key" in manifest
            assert manifest["key"].startswith(
                "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA3Xw"
            )

            expected_perms = [
                "activeTab",
                "storage",
                "contextMenus",
                "identity",
                "sidePanel",
            ]
            assert manifest.get("permissions") == expected_perms
            assert manifest.get("optional_permissions") == ["tabs", "history"]
            assert manifest.get("host_permissions") == ["https://app.keepfor.me/*"]
            assert manifest.get("optional_host_permissions") == [
                "https://*/*",
                "http://*/*",
            ]

            side_panel = manifest.get("side_panel")
            assert isinstance(side_panel, dict)
            assert side_panel.get("default_path") == "sidepanel.html"

            bg = manifest.get("background")
            assert isinstance(bg, dict)
            assert bg.get("service_worker") == "background.js"


def test_firefox_package_manifest_and_contents():
    """Firefox package must use background.scripts, gecko settings, and no sidePanel."""
    with tempfile.TemporaryDirectory() as td:
        subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--out", td],
            check=True,
        )
        firefox_zip = Path(td) / "keepfor-firefox-0.3.0.zip"

        with zipfile.ZipFile(firefox_zip, "r") as zf:
            manifest_bytes = zf.read("manifest.json")
            manifest = json.loads(manifest_bytes.decode("utf-8"))

            assert manifest.get("manifest_version") == 3
            assert manifest.get("version") == "0.3.0"

            gecko = manifest.get("browser_specific_settings", {}).get("gecko", {})
            assert gecko.get("id") == "keepfor@keepfor.me"
            assert gecko.get("strict_min_version") == "121.0"
            assert gecko.get("data_collection_permissions") == {
                "required": ["authenticationInfo", "browsingActivity"]
            }

            # Firefox must not have key, side_panel or sidePanel permission
            assert "key" not in manifest
            assert "side_panel" not in manifest
            assert "sidePanel" not in manifest.get("permissions", [])

            bg = manifest.get("background", {})
            assert bg.get("scripts") == ["background.js"]
            assert bg.get("type") == "module"
            assert "service_worker" not in bg


def test_packaged_js_security_and_safe_apis():
    """Packaged JavaScript must not use eval, new Function, or remote scripts."""
    with tempfile.TemporaryDirectory() as td:
        subprocess.run(
            [sys.executable, str(BUILD_SCRIPT), "--out", td],
            check=True,
        )
        for zip_name in ["keepfor-chrome-0.3.0.zip", "keepfor-firefox-0.3.0.zip"]:
            with zipfile.ZipFile(Path(td) / zip_name, "r") as zf:
                for name in zf.namelist():
                    if not name.endswith(".js"):
                        continue
                    code = zf.read(name).decode("utf-8")
                    assert not re.search(r"\beval\s*\(", code), (
                        f"eval found in {zip_name}:{name}"
                    )
                    assert not re.search(r"\bnew\s+Function\s*\(", code), (
                        f"new Function found in {zip_name}:{name}"
                    )
                    assert not re.search(r"\bimportScripts\s*\(", code), (
                        f"importScripts found in {zip_name}:{name}"
                    )
                    assert "http://localhost" not in code
                    assert "http://127.0.0.1" not in code


def test_store_listing_assets_complete():
    """All store assets must be present, validly sized, and free of em/en dashes."""
    assert STORE_DIR.is_dir(), f"Store directory missing: {STORE_DIR}"

    # Icon validation
    icon_path = STORE_DIR / "icon-128.png"
    assert icon_path.exists(), "icon-128.png missing"
    assert read_png_dimensions(icon_path) == (128, 128)

    # Screenshots validation
    for browser_name in ("chrome", "firefox"):
        for name in [
            "screenshot-1-signed-in.png",
            "screenshot-2-saved.png",
            "screenshot-3-already-in-library.png",
            "screenshot-4-offline-queue.png",
            "screenshot-5-signed-out.png",
        ]:
            p = STORE_DIR / browser_name / name
            assert p.exists(), f"Screenshot missing: {browser_name}/{name}"
            assert read_png_dimensions(p) == (1280, 800), (
                f"{browser_name}/{name} is not 1280x800"
            )

    # Descriptions validation
    short_desc = (STORE_DIR / "description-short.txt").read_text(encoding="utf-8")
    assert short_desc.strip(), "description-short.txt is empty"
    assert len(short_desc.strip()) <= 132, (
        f"description-short.txt exceeds 132 chars: {len(short_desc.strip())}"
    )

    long_desc = (STORE_DIR / "description-long.txt").read_text(encoding="utf-8")
    assert len(long_desc.strip()) > 200, "description-long.txt is too short"

    # Privacy practices validation
    privacy = (STORE_DIR / "privacy-practices.md").read_text(encoding="utf-8")
    assert "Single Purpose" in privacy
    for perm in [
        "activeTab",
        "storage",
        "contextMenus",
        "identity",
        "sidePanel",
        "tabs",
        "history",
    ]:
        assert perm in privacy, f"Missing permission {perm} in privacy sheet"
    assert "no notes are sent" in privacy
    assert "and notes are transmitted" not in privacy
    assert (
        "credentials stay on this device" in privacy.lower()
        or "on the user's device" in privacy.lower()
    )

    # Listing guide validation
    listing = (STORE_DIR / "listing.md").read_text(encoding="utf-8")
    assert "Chrome Web Store" in listing
    assert "Mozilla Add-ons" in listing

    # No em or en dashes in any text file
    for p in STORE_DIR.glob("*"):
        if p.is_dir() or p.suffix == ".png":
            continue
        text = p.read_text(encoding="utf-8")
        assert "\u2014" not in text, f"Em dash found in {p.name}"
        assert "\u2013" not in text, f"En dash found in {p.name}"


def test_chrome_extension_id_derivation_from_key():
    """Chrome extension ID must equal nnmjlnpeefkmoleblnmfelakaelbbcoh."""
    import base64

    key_file = STORE_DIR / "chrome-public-key.txt"
    assert key_file.exists(), "chrome-public-key.txt missing"
    key_b64 = key_file.read_text("utf-8").strip()
    der_bytes = base64.b64decode(key_b64, validate=True)
    assert len(der_bytes) >= 32

    h = hashlib.sha256(der_bytes).digest()[:16]
    derived_id = "".join(
        chr(ord("a") + (b >> 4)) + chr(ord("a") + (b & 0x0F)) for b in h
    )
    assert derived_id == "nnmjlnpeefkmoleblnmfelakaelbbcoh"


def test_all_shipped_fetches_have_credentials_set():
    """Every fetch() call site in shipped JS files must set credentials: 'omit'."""
    shipped_js_files = [
        REPO_ROOT / "browser-extension" / "background.js",
        REPO_ROOT / "browser-extension" / "popup.js",
        REPO_ROOT / "browser-extension" / "sidepanel.js",
        REPO_ROOT / "browser-extension" / "lib" / "auth.js",
        REPO_ROOT / "browser-extension" / "lib" / "api.js",
        REPO_ROOT / "browser-extension" / "lib" / "dismiss.js",
        REPO_ROOT / "browser-extension" / "lib" / "offline-queue.js",
    ]
    fetch_call_re = re.compile(r"\bfetch\s*\(", re.MULTILINE)

    for js_path in shipped_js_files:
        if not js_path.exists():
            continue
        content = js_path.read_text(encoding="utf-8")
        # Find every fetch(
        for match in fetch_call_re.finditer(content):
            start = match.start()
            # Grab the snippet around fetch call (next ~300 chars)
            snippet = content[start : start + 350]
            msg_missing = (
                f"fetch at {js_path.name}:{start} missing credentials:\n{snippet}"
            )
            assert "credentials" in snippet, msg_missing
            msg_omit = (
                f"fetch at {js_path.name}:{start} does not omit credentials:\n{snippet}"
            )
            assert (
                'credentials: "omit"' in snippet or "credentials: 'omit'" in snippet
            ), msg_omit


def test_no_inline_event_handlers_or_javascript_urls():
    """No shipped HTML or JS file may contain inline event attributes."""
    html_and_js_files = [
        p
        for p in (REPO_ROOT / "browser-extension").rglob("*")
        if p.suffix in (".html", ".js")
        and not any(part in {"test", "tests", "store"} for part in p.parts)
    ]
    # Match inline event handlers like onerror=, onclick=, onload=, onmouseover=
    inline_attr_re = re.compile(r"\bon[a-z]+\s*=", re.IGNORECASE)
    js_url_re = re.compile(r"javascript\s*:", re.IGNORECASE)

    for file_path in html_and_js_files:
        content = file_path.read_text(encoding="utf-8")
        rel = file_path.relative_to(REPO_ROOT)
        for line_idx, line in enumerate(content.splitlines(), 1):
            if inline_attr_re.search(line):
                # Ensure no HTML inline event attribute
                assert False, (
                    f"Inline event handler found in {rel}:{line_idx} -> {line.strip()}"
                )
            if js_url_re.search(line):
                # Exclude the test regexes / safe checks inside api.js isSkippableUrl
                if "isSkippableUrl" in line:
                    continue
                assert False, (
                    f"javascript: URL found in {rel}:{line_idx} -> {line.strip()}"
                )


def test_auth_node_unit_tests():
    """Run Node unit test suite for all extension tests and assert zero exit."""
    test_dir = REPO_ROOT / "browser-extension" / "test"
    test_files = sorted(str(p) for p in test_dir.glob("*.test.mjs"))
    assert test_files, f"No node test files found in {test_dir}"

    res = subprocess.run(
        ["node", "--test", "--test-timeout=60000", *test_files],
        capture_output=True,
        text=True,
        timeout=120,
    )
    assert res.returncode == 0, f"Node tests failed:\n{res.stdout}\n{res.stderr}"
    # Verify at least one test ran without relying on reporter specifics
    combined = res.stdout + res.stderr
    assert "✔" in combined or "pass" in combined or "ok " in combined, (
        f"Expected test success indicators in output:\n{combined}"
    )
