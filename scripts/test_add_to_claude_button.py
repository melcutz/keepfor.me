"""Tests for Add to Claude button on /claude-mcp/ (#180)."""

import os
import re
from urllib.parse import urlparse, parse_qs
from bs4 import BeautifulSoup

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))


def _read_file(rel_path: str) -> str:
    full_path = os.path.join(BASE_DIR, rel_path)
    assert os.path.isfile(full_path), f"Missing file: {rel_path}"
    with open(full_path, "r", encoding="utf-8") as f:
        return f.read()


def test_claude_button_exists_and_attributes():
    html = _read_file("claude-mcp/index.html")
    soup = BeautifulSoup(html, "html.parser")

    # Button exists with exact text "Add to Claude"
    buttons = [
        a for a in soup.find_all("a")
        if a.get_text(strip=True) == "Add to Claude"
    ]
    assert len(buttons) == 1, (
        f"Expected exactly 1 'Add to Claude' button, found {len(buttons)}"
    )

    btn = buttons[0]
    href = btn.get("href", "")
    assert href == "https://app.keepfor.me/connect/claude", (
        f"Expected href 'https://app.keepfor.me/connect/claude', got '{href}'"
    )

    classes = btn.get("class", [])
    assert "btn-hero-primary" in classes, (
        f"Button missing 'btn-hero-primary' class, got: {classes}"
    )

    # Check for tracking params
    parsed = urlparse(href)
    query_params = parse_qs(parsed.query)
    for param in query_params:
        assert not param.startswith("utm_"), f"Unexpected tracking param {param}"
        assert param != "ref", f"Unexpected tracking param {param}"

    # If target is _blank, rel must contain noopener
    if btn.get("target") == "_blank":
        rel = btn.get("rel", [])
        if isinstance(rel, str):
            rel = rel.split()
        assert "noopener" in rel, f"rel attribute must include noopener, got: {rel}"


def test_claude_button_position_before_setup_heading():
    html = _read_file("claude-mcp/index.html")
    soup = BeautifulSoup(html, "html.parser")

    setup_h2 = soup.find("h2", id="setup")
    assert setup_h2 is not None, "Missing <h2 id='setup'> element"

    buttons = [
        a for a in soup.find_all("a")
        if a.get_text(strip=True) == "Add to Claude"
    ]
    assert len(buttons) == 1, "Button not found"
    btn = buttons[0]

    # Verify button appears before setup_h2 in document order
    all_elements = list(soup.descendants)
    btn_index = all_elements.index(btn)
    setup_index = all_elements.index(setup_h2)
    assert btn_index < setup_index, (
        f"Button (index {btn_index}) must precede setup heading (index {setup_index})"
    )


def test_connect_note_text():
    html = _read_file("claude-mcp/index.html")

    expected_note = (
        "Opens Claude to add Keepfor as a connector. "
        "Needs a Keepfor account (free trial)."
    )
    assert expected_note in html, f"Expected note text not found: {expected_note}"


def test_readonly_access_link():
    html = _read_file("claude-mcp/index.html")
    soup = BeautifulSoup(html, "html.parser")

    links = [
        a for a in soup.find_all("a")
        if a.get_text(strip=True) == "Read-only access"
    ]
    assert len(links) == 1, (
        f"Expected exactly 1 'Read-only access' link, found {len(links)}"
    )

    link = links[0]
    href = link.get("href", "")
    assert href == "https://app.keepfor.me/connect/claude?scope=read", (
        f"Expected href 'https://app.keepfor.me/connect/claude?scope=read', got '{href}'"
    )

    # Check for tracking params
    parsed = urlparse(href)
    query_params = parse_qs(parsed.query)
    for param in query_params:
        assert not param.startswith("utm_"), f"Unexpected tracking param {param}"
        assert param != "ref", f"Unexpected tracking param {param}"

    # If target is _blank, rel must contain noopener
    if link.get("target") == "_blank":
        rel = link.get("rel", [])
        if isinstance(rel, str):
            rel = rel.split()
        assert "noopener" in rel, f"rel attribute must include noopener, got: {rel}"


def test_existing_setup_steps_preserved():
    html = _read_file("claude-mcp/index.html")
    assert "Step 1: Create an access token." in html
    assert "Step 2: Add the server to your assistant." in html
    assert "Step 3: Approve the tools." in html


def test_no_em_or_en_dashes_in_claude_mcp():
    dash_regex = re.compile(
        chr(0x2014) + "|" + chr(0x2013) + "|" + "&" + "mdash;" + "|" + "&" + "ndash;" + "|" + "&#" + "8212;" + "|" + "&#" + "8211;"
    )
    for rel_path in ["claude-mcp/index.html", "scripts/test_add_to_claude_button.py", "assets/css/site.css"]:
        content = _read_file(rel_path)
        matches = dash_regex.findall(content)
        assert not matches, f"Found em/en dashes in {rel_path}: {matches}"
