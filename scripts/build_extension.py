#!/usr/bin/env python3
"""Reproducible build script for Keepfor browser extension (Chrome & Firefox).

Produces keepfor-chrome-<version>.zip (or keepfor-chrome-store-<version>.zip
with --store) and keepfor-firefox-<version>.zip with deterministic timestamps,
permissions, entry order, and strict validation.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import struct
import sys
import zipfile
from pathlib import Path

ALLOWED_CHROME_PERMISSIONS = {
    "activeTab",
    "storage",
    "contextMenus",
    "identity",
    "sidePanel",
}

ALLOWED_FIREFOX_PERMISSIONS = {
    "activeTab",
    "storage",
    "contextMenus",
    "identity",
}

ALLOWED_OPTIONAL_PERMISSIONS = {"tabs", "history"}
ALLOWED_OPTIONAL_HOSTS = ["https://*/*", "http://*/*"]
ALLOWED_HOST_PERMISSIONS = ["https://app.keepfor.me/*"]

FORBIDDEN_PATTERNS = [
    (re.compile(r"\beval\s*\("), "eval() is prohibited"),
    (re.compile(r"\bnew\s+Function\s*\("), "new Function() is prohibited"),
    (
        re.compile(r"\bimportScripts\s*\(\s*['\"]https?:"),
        "remote importScripts() is prohibited",
    ),
    (
        re.compile(r"<script[^>]+src=['\"]https?:", re.IGNORECASE),
        "remote script tag is prohibited",
    ),
]


def check_png_dimensions(data: bytes, expected_w: int, expected_h: int) -> bool:
    """Validate PNG signature and dimensions from IHDR chunk."""
    if len(data) < 24:
        return False
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        return False
    w, h = struct.unpack(">II", data[16:24])
    return w == expected_w and h == expected_h


def security_scan_js(rel_path: str, content: str) -> list[str]:
    """Scan JavaScript for prohibited runtime code execution patterns."""
    violations: list[str] = []
    lines = content.splitlines()
    for line_idx, line in enumerate(lines, 1):
        for pattern, desc in FORBIDDEN_PATTERNS:
            if pattern.search(line):
                violations.append(f"{rel_path}:{line_idx}: {desc} -> {line.strip()}")
    return violations


def build_firefox_manifest(chrome_manifest: dict) -> dict:
    """Derive Firefox MV3 manifest from Chrome MV3 manifest."""
    fx = json.loads(json.dumps(chrome_manifest))
    # Firefox does not accept the Chrome public key
    fx.pop("key", None)
    # Replace sidePanel permission and side_panel key
    if "permissions" in fx:
        fx["permissions"] = [p for p in fx["permissions"] if p != "sidePanel"]
    fx.pop("side_panel", None)

    # Firefox uses background.scripts instead of service_worker
    fx["background"] = {
        "scripts": ["background.js"],
        "type": "module",
    }

    # Gecko specific settings and AMO data collection declarations
    fx["browser_specific_settings"] = {
        "gecko": {
            "id": "keepfor@keepfor.me",
            "strict_min_version": "121.0",
            "data_collection_permissions": {
                "required": ["authenticationInfo", "browsingActivity"]
            },
        }
    }
    return fx


def validate_manifest(manifest: dict, target: str, source_dir: Path) -> list[str]:
    """Validate manifest structure, permissions, hosts, and icons."""
    errors: list[str] = []

    if manifest.get("manifest_version") != 3:
        errors.append(f"{target}: manifest_version must be 3")

    version = manifest.get("version", "")
    if not re.match(r"^\d+\.\d+\.\d+$", version):
        errors.append(f"{target}: invalid semver format: {version!r}")

    if not manifest.get("name"):
        errors.append(f"{target}: missing extension name")

    if manifest.get("homepage_url") != "https://keepfor.me":
        errors.append(f"{target}: homepage_url must be https://keepfor.me")

    # Host permissions
    hosts = manifest.get("host_permissions") or []
    if hosts != ALLOWED_HOST_PERMISSIONS:
        errors.append(
            f"{target}: host_permissions must be strictly "
            f"{ALLOWED_HOST_PERMISSIONS}, got {hosts}"
        )

    # Disallow all_urls everywhere
    raw_manifest_str = json.dumps(manifest)
    if "<all_urls>" in raw_manifest_str:
        errors.append(f"{target}: <all_urls> is strictly forbidden")

    # Optional permissions & optional hosts
    opt_perms = set(manifest.get("optional_permissions") or [])
    if not opt_perms.issubset(ALLOWED_OPTIONAL_PERMISSIONS):
        diff = opt_perms - ALLOWED_OPTIONAL_PERMISSIONS
        errors.append(f"{target}: invalid optional_permissions: {diff}")

    opt_hosts = manifest.get("optional_host_permissions") or []
    if opt_hosts != ALLOWED_OPTIONAL_HOSTS:
        errors.append(
            f"{target}: optional_host_permissions must be {ALLOWED_OPTIONAL_HOSTS}"
        )

    # Core permissions
    perms = set(manifest.get("permissions") or [])
    if target == "chrome":
        if not perms.issubset(ALLOWED_CHROME_PERMISSIONS):
            diff = perms - ALLOWED_CHROME_PERMISSIONS
            errors.append(f"chrome: permissions contain unapproved items: {diff}")
        if "identity" not in perms:
            errors.append("chrome: permissions must include identity")
        if "sidePanel" not in perms:
            errors.append("chrome: permissions must include sidePanel")
    else:
        if not perms.issubset(ALLOWED_FIREFOX_PERMISSIONS):
            diff = perms - ALLOWED_FIREFOX_PERMISSIONS
            errors.append(f"firefox: permissions contain unapproved items: {diff}")
        if "sidePanel" in perms:
            errors.append("firefox: permissions must not include sidePanel")
        if "side_panel" in manifest:
            errors.append("firefox: manifest must not contain side_panel key")

        gecko = manifest.get("browser_specific_settings", {}).get("gecko", {})
        if gecko.get("id") != "keepfor@keepfor.me":
            errors.append("firefox: gecko id must be keepfor@keepfor.me")
        if gecko.get("strict_min_version") != "121.0":
            errors.append("firefox: gecko strict_min_version must be 121.0")

    # Icons validation
    icons = manifest.get("icons") or {}
    for size_str, expected_size in [("16", 16), ("48", 48), ("128", 128)]:
        icon_path_str = icons.get(size_str)
        if not icon_path_str:
            errors.append(f"{target}: missing icon for size {size_str}")
            continue
        icon_file = source_dir / icon_path_str
        if not icon_file.exists():
            errors.append(f"{target}: icon file not found: {icon_path_str}")
            continue
        icon_bytes = icon_file.read_bytes()
        if not check_png_dimensions(icon_bytes, expected_size, expected_size):
            errors.append(
                f"{target}: {icon_path_str} is not a valid "
                f"{expected_size}x{expected_size} PNG"
            )

    return errors


def collect_extension_files(
    source_dir: Path, target: str, fx_manifest: dict
) -> dict[str, bytes]:
    """Collect all files to be packaged into the extension zip."""
    files: dict[str, bytes] = {}

    exclude_names = {
        ".git",
        ".gitignore",
        ".DS_Store",
        "__pycache__",
        "store",
        "test",
        "tests",
    }

    for path in sorted(source_dir.rglob("*")):
        if path.is_dir():
            continue

        rel_parts = path.relative_to(source_dir).parts
        if any(part in exclude_names or part.startswith(".") for part in rel_parts):
            continue
        if any(
            part.endswith(".test.mjs") or part.endswith(".test.js")
            for part in rel_parts
        ):
            continue

        rel_str = "/".join(rel_parts)

        # Exclude side panel from Firefox package
        if target == "firefox" and rel_parts[0] in ("sidepanel.html", "sidepanel.js"):
            continue

        if rel_str == "manifest.json":
            if target == "firefox":
                files[rel_str] = json.dumps(fx_manifest, indent=2).encode("utf-8")
            else:
                files[rel_str] = path.read_bytes()
        else:
            files[rel_str] = path.read_bytes()

    return files


def write_deterministic_zip(files: dict[str, bytes], out_zip_path: Path) -> str:
    """Create a reproducible zip archive and return its SHA-256 hash."""
    out_zip_path.parent.mkdir(parents=True, exist_ok=True)

    with zipfile.ZipFile(
        out_zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9
    ) as zf:
        # Sort entries alphabetically for deterministic archive order
        for rel_path in sorted(files.keys()):
            content = files[rel_path]
            # Fixed timestamp: 1980-01-01 00:00:00
            zinfo = zipfile.ZipInfo(rel_path, date_time=(1980, 1, 1, 0, 0, 0))
            zinfo.compress_type = zipfile.ZIP_DEFLATED
            zinfo.external_attr = 0o100644 << 16  # standard file permissions
            zf.writestr(zinfo, content)

    sha = hashlib.sha256(out_zip_path.read_bytes()).hexdigest()
    return sha


def run_build(
    source_dir: Path,
    out_dir: Path,
    check_only: bool = False,
    store: bool = False,
) -> int:
    """Execute validation and reproducible package build."""
    manifest_path = source_dir / "manifest.json"
    if not manifest_path.exists():
        print(f"Error: {manifest_path} not found", file=sys.stderr)
        return 1

    try:
        chrome_manifest = json.loads(manifest_path.read_text("utf-8"))
    except Exception as e:
        print(f"Error parsing {manifest_path}: {e}", file=sys.stderr)
        return 1

    firefox_manifest = build_firefox_manifest(chrome_manifest)

    # 1. Validate manifests
    errors = []
    errors.extend(validate_manifest(chrome_manifest, "chrome", source_dir))
    errors.extend(validate_manifest(firefox_manifest, "firefox", source_dir))

    # 2. Security scan JavaScript
    js_files = [
        p
        for p in source_dir.rglob("*.js")
        if not any(part in {"test", "tests", "store"} for part in p.parts)
    ]
    for js_path in sorted(js_files):
        rel = str(js_path.relative_to(source_dir))
        content = js_path.read_text("utf-8")
        errors.extend(security_scan_js(rel, content))

    if errors:
        print("Extension validation failed:", file=sys.stderr)
        for err in errors:
            print(f"  - {err}", file=sys.stderr)
        return 1

    if check_only:
        print("Extension validation passed successfully.")
        return 0

    version = chrome_manifest.get("version", "0.0.0")

    chrome_manifest_for_zip = json.loads(json.dumps(chrome_manifest))
    if store:
        chrome_manifest_for_zip.pop("key", None)
        chrome_zip = out_dir / f"keepfor-chrome-store-{version}.zip"
    else:
        # Read and validate Chrome public key for stable extension ID
        key_file = source_dir / "store" / "chrome-public-key.txt"
        if not key_file.exists():
            print(f"Error: Chrome public key file missing: {key_file}", file=sys.stderr)
            return 1
        key_b64 = key_file.read_text("utf-8").strip()
        try:
            import base64

            der_bytes = base64.b64decode(key_b64, validate=True)
            if len(der_bytes) < 32:
                raise ValueError("Key too short")
            # Validate derived extension ID
            h = hashlib.sha256(der_bytes).digest()[:16]
            ext_id = "".join(
                chr(ord("a") + (b >> 4)) + chr(ord("a") + (b & 0x0F)) for b in h
            )
            if ext_id != "nnmjlnpeefkmoleblnmfelakaelbbcoh":
                raise ValueError(
                    f"Extension ID mismatch: got {ext_id}, "
                    "expected nnmjlnpeefkmoleblnmfelakaelbbcoh"
                )
        except Exception as e:
            print(f"Error: Invalid Chrome public key: {e}", file=sys.stderr)
            return 1

        chrome_manifest_for_zip["key"] = key_b64
        chrome_zip = out_dir / f"keepfor-chrome-{version}.zip"

    # 3. Collect files and write zips
    chrome_files = collect_extension_files(source_dir, "chrome", firefox_manifest)
    chrome_files["manifest.json"] = json.dumps(
        chrome_manifest_for_zip, indent=2
    ).encode("utf-8")
    firefox_files = collect_extension_files(source_dir, "firefox", firefox_manifest)

    firefox_zip = out_dir / f"keepfor-firefox-{version}.zip"

    chrome_sha = write_deterministic_zip(chrome_files, chrome_zip)
    firefox_sha = write_deterministic_zip(firefox_files, firefox_zip)

    print(f"Built {chrome_zip.name} (sha256: {chrome_sha})")
    print(f"Built {firefox_zip.name} (sha256: {firefox_sha})")
    return 0


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Build reproducible Keepfor browser extension packages"
    )
    parser.add_argument(
        "--source-dir",
        type=Path,
        default=Path("browser-extension"),
        help="Path to browser-extension directory",
    )
    parser.add_argument(
        "--out",
        type=Path,
        default=Path("dist/extension"),
        help="Output directory for zip files (default: dist/extension)",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help="Run validation checks only without building zip files",
    )
    parser.add_argument(
        "--store",
        action="store_true",
        help=(
            "Build Chrome Web Store package (keepfor-chrome-store-<version>.zip) "
            "without manifest key"
        ),
    )

    args = parser.parse_args()
    exit_code = run_build(
        args.source_dir,
        args.out,
        check_only=args.check,
        store=args.store,
    )
    sys.exit(exit_code)


if __name__ == "__main__":
    main()
