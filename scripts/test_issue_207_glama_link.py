"""Tests for Glama connector backlink on /claude-mcp/ and homepage (#207)."""

import os
import re
from bs4 import BeautifulSoup

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
GLAMA_CONNECTOR_URL = "https://glama.ai/mcp/connectors/io.github.melcutz/keepfor.me"


def _read_file(rel_path: str) -> str:
    full_path = os.path.join(BASE_DIR, rel_path)
    assert os.path.isfile(full_path), f"Missing file: {rel_path}"
    with open(full_path, "r", encoding="utf-8") as f:
        return f.read()


def _assert_static_glama_link(rel_path: str, container_selector: dict | None = None) -> None:
    html = _read_file(rel_path)
    soup = BeautifulSoup(html, "html.parser")

    scope = soup.find(**container_selector) if container_selector else soup
    assert scope is not None, f"Missing container {container_selector!r} in {rel_path}"

    anchors = [a for a in scope.find_all("a") if a.get("href") == GLAMA_CONNECTOR_URL]
    assert len(anchors) >= 1, (
        f"Expected at least 1 anchor with href '{GLAMA_CONNECTOR_URL}' in {rel_path}"
    )

    for link in anchors:
        visible_text = link.get_text(" ", strip=True)
        assert visible_text, f"Glama anchor in {rel_path} must have non-empty visible text"

        if link.get("target") == "_blank":
            rel = link.get("rel", [])
            if isinstance(rel, str):
                rel = rel.split()
            assert "noopener" in rel, f"rel attribute must include 'noopener' in {rel_path}, got: {rel}"
            assert "noreferrer" in rel, f"rel attribute must include 'noreferrer' in {rel_path}, got: {rel}"

    # Verify the anchor is static HTML outside any <script> element
    soup_no_scripts = BeautifulSoup(html, "html.parser")
    for script in soup_no_scripts.find_all("script"):
        script.decompose()
    static_anchors = [
        a for a in soup_no_scripts.find_all("a") if a.get("href") == GLAMA_CONNECTOR_URL
    ]
    assert len(static_anchors) >= 1, (
        f"Expected static <a> with href '{GLAMA_CONNECTOR_URL}' outside <script> tags in {rel_path}"
    )


def test_claude_mcp_has_static_glama_link():
    _assert_static_glama_link("claude-mcp/index.html")


def test_homepage_mcp_section_has_static_glama_link():
    _assert_static_glama_link("index.html", {"name": "section", "id": "mcp"})


def test_no_em_or_en_dashes_in_modified_files():
    dash_regex = re.compile(
        chr(0x2014) + "|" + chr(0x2013) + "|" + "&" + "mdash;" + "|" + "&" + "ndash;" + "|" + "&#" + "8212;" + "|" + "&#" + "8211;"
    )
    for rel_path in [
        "claude-mcp/index.html",
        "index.html",
        "scripts/test_issue_207_glama_link.py",
    ]:
        content = _read_file(rel_path)
        matches = dash_regex.findall(content)
        assert not matches, f"Found em/en dashes in {rel_path}: {matches}"
