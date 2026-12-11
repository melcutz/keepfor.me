"""Tests for Chrome Web Store 'Add to Chrome' link on landing page (#196)."""

import os
import re
from bs4 import BeautifulSoup

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
CHROME_STORE_URL = "https://chromewebstore.google.com/detail/odjbhbkhclblmfcbfpalabfbcabaejoi"


def _read_file(rel_path: str) -> str:
    full_path = os.path.join(BASE_DIR, rel_path)
    assert os.path.isfile(full_path), f"Missing file: {rel_path}"
    with open(full_path, "r", encoding="utf-8") as f:
        return f.read()


def _iter_html_files():
    for root, dirs, files in os.walk(BASE_DIR):
        dirs[:] = [d for d in dirs if d not in (".git", "node_modules")]
        for name in sorted(files):
            if name.endswith(".html"):
                full_path = os.path.join(root, name)
                yield os.path.relpath(full_path, BASE_DIR), full_path


def test_chrome_store_link_exists_and_attributes():
    html = _read_file("index.html")
    soup = BeautifulSoup(html, "html.parser")

    anchors = [a for a in soup.find_all("a") if a.get("href") == CHROME_STORE_URL]
    assert len(anchors) >= 1, (
        f"Expected at least 1 anchor with href '{CHROME_STORE_URL}' in index.html"
    )

    matching = [
        a for a in anchors
        if "Add to Chrome" in a.get_text(" ", strip=True)
    ]
    assert len(matching) == 1, (
        f"Expected exactly 1 'Add to Chrome' anchor to Chrome Web Store, found {len(matching)}"
    )

    link = matching[0]
    assert link.get("target") == "_blank", (
        f"Expected target='_blank', got {link.get('target')!r}"
    )

    rel = link.get("rel", [])
    if isinstance(rel, str):
        rel = rel.split()
    assert "noopener" in rel, f"rel attribute must include 'noopener', got: {rel}"
    assert "noreferrer" in rel, f"rel attribute must include 'noreferrer', got: {rel}"

    aria_label = link.get("aria-label", "")
    if aria_label:
        assert "Add to Chrome" in aria_label, (
            f"aria-label must include visible text 'Add to Chrome', got: {aria_label!r}"
        )


def test_chrome_store_link_in_chrome_edge_bullet():
    html = _read_file("index.html")
    soup = BeautifulSoup(html, "html.parser")

    bullets_lists = soup.find_all("ul", class_="pillar-bullets")
    chrome_li = None
    for ul in bullets_lists:
        for li in ul.find_all("li", recursive=False):
            if "Chrome & Edge Extension:" in li.get_text(" ", strip=True):
                chrome_li = li
                break
        if chrome_li is not None:
            break

    assert chrome_li is not None, "Missing 'Chrome & Edge Extension:' bullet in pillar-bullets"

    # Check anchor is inside this bullet or immediately adjacent to it
    inside_anchors = [
        a for a in chrome_li.find_all("a")
        if a.get("href") == CHROME_STORE_URL and "Add to Chrome" in a.get_text(" ", strip=True)
    ]
    next_li = chrome_li.find_next_sibling()
    adjacent_anchors = []
    if next_li is not None:
        adjacent_anchors = [
            a for a in next_li.find_all("a")
            if a.get("href") == CHROME_STORE_URL and "Add to Chrome" in a.get_text(" ", strip=True)
        ]

    assert inside_anchors or adjacent_anchors, (
        "Chrome Web Store 'Add to Chrome' link must be inside or adjacent to the "
        "'Chrome & Edge Extension' bullet"
    )


def test_no_firefox_addons_mozilla_link_anywhere():
    for rel_path, full_path in _iter_html_files():
        with open(full_path, "r", encoding="utf-8") as f:
            content = f.read()
        assert "addons.mozilla.org" not in content, (
            f"Found forbidden 'addons.mozilla.org' reference in {rel_path}"
        )


def test_no_em_or_en_dashes_in_landing_or_modified_files():
    dash_regex = re.compile(
        chr(0x2014) + "|" + chr(0x2013) + "|" + "&" + "mdash;" + "|" + "&" + "ndash;" + "|" + "&#" + "8212;" + "|" + "&#" + "8211;"
    )
    for rel_path in [
        "index.html",
        "assets/css/site.css",
        "scripts/test_issue_196_store_link.py",
        "alternatives/readwise/index.html",
        "keepfor-vs-raindrop/index.html",
        "alternatives/best-read-it-later-apps-2026/index.html",
    ]:
        content = _read_file(rel_path)
        matches = dash_regex.findall(content)
        assert not matches, f"Found em/en dashes in {rel_path}: {matches}"
