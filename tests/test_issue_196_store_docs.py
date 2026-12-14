# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Documentation assertions for live Chrome Web Store and Firefox Add-ons links."""

import re
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CHROME_STORE_URL = (
    "https://chromewebstore.google.com/detail/odjbhbkhclblmfcbfpalabfbcabaejoi"
)
FIREFOX_AMO_URL = "https://addons.mozilla.org/en-US/firefox/addon/keepfor-me/"


def _read_doc(name: str) -> str:
    return (REPO_ROOT / name).read_text(encoding="utf-8")


def test_readme_links_chrome_web_store_and_firefox_amo_without_placeholders():
    """README links to Chrome Web Store and Firefox Add-ons without placeholders."""
    readme = _read_doc("README.md")
    chrome_pattern = rf"\[[^\]]+\]\({re.escape(CHROME_STORE_URL)}\)"
    assert re.search(chrome_pattern, readme)
    assert "will be published" not in readme.lower()

    ext_section = readme.split("### 4. Browser Extension (Manifest V3)", 1)[1].split(
        "#### Sign in with one click", 1
    )[0]
    amo_pattern = rf"\[[^\]]+\]\({re.escape(FIREFOX_AMO_URL)}\)"
    assert re.search(amo_pattern, ext_section)
    assert "coming soon" not in ext_section.lower()


def test_docs_do_not_refer_to_unpacked_manifest_v3_and_name_both_stores():
    """Docs avoid unpacked Manifest V3 and name both stores in capture lines."""
    for filename in ("README.md", "PRODUCT.md"):
        content = _read_doc(filename)
        assert "unpacked Manifest V3" not in content, filename

    readme_lines = _read_doc("README.md").splitlines()
    product_lines = _read_doc("PRODUCT.md").splitlines()

    readme_capture = readme_lines[32]
    assert "Instant Browser Capture" in readme_capture
    assert "(Chrome Web Store, Firefox Add-ons)" in readme_capture

    product_capture = product_lines[18]
    assert product_capture.startswith("- **Capture**:")
    assert "(Chrome Web Store, Firefox Add-ons)" in product_capture


def test_readme_keeps_dev_setup_instructions_under_dev_heading():
    """Load unpacked and Load Temporary Add-on stay under dev setup heading."""
    readme = _read_doc("README.md")
    dev_heading = "#### Development & Self-Hosted Setup"
    assert dev_heading in readme
    dev_idx = readme.index(dev_heading)

    unpacked_idx = readme.index("Load unpacked")
    assert unpacked_idx > dev_idx

    match = re.search(r"Load [Tt]emporary [Aa]dd-on", readme)
    assert match is not None
    assert match.start() > dev_idx


def test_changed_doc_lines_contain_no_em_or_en_dashes():
    """Updated lines in README.md and PRODUCT.md introduce no em dash or en dash."""
    readme = _read_doc("README.md")
    product = _read_doc("PRODUCT.md")

    capture_line = next(
        line for line in readme.splitlines() if "Instant Browser Capture" in line
    )
    ext_section = readme.split("### 4. Browser Extension (Manifest V3)", 1)[1].split(
        "#### Sign in with one click", 1
    )[0]
    product_capture_line = next(
        line for line in product.splitlines() if line.startswith("- **Capture**:")
    )

    for snippet in (capture_line, ext_section, product_capture_line):
        assert "\u2014" not in snippet
        assert "\u2013" not in snippet
