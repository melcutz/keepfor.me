"""Tests for Keepfor MCP demo on /claude-mcp/ and homepage (#170)."""

import os
import re
from bs4 import BeautifulSoup

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))

DEMO_ASSETS = [
    "assets/demo/keepfor-mcp-demo.mp4",
    "assets/demo/poster.jpg",
    "assets/demo/keepfor-mcp-demo.vtt",
    "assets/demo/keepfor-mcp-demo-transcript.txt",
]

CHECKED_TEXT_FILES = [
    "assets/demo/keepfor-mcp-demo-transcript.txt",
    "assets/demo/keepfor-mcp-demo.vtt",
    "claude-mcp/index.html",
    "index.html",
]


def _read_file(rel_path: str) -> str:
    full_path = os.path.join(BASE_DIR, rel_path)
    assert os.path.isfile(full_path), f"Missing file: {rel_path}"
    with open(full_path, "r", encoding="utf-8") as f:
        return f.read()


def test_demo_assets_exist():
    for rel_path in DEMO_ASSETS:
        full_path = os.path.join(BASE_DIR, rel_path)
        assert os.path.isfile(full_path), f"Missing asset: {rel_path}"
        assert os.path.getsize(full_path) > 0, f"Asset is empty: {rel_path}"


def test_mp4_file_size_under_three_megabytes():
    mp4_path = os.path.join(BASE_DIR, "assets/demo/keepfor-mcp-demo.mp4")
    assert os.path.isfile(mp4_path), "Missing keepfor-mcp-demo.mp4"
    size = os.path.getsize(mp4_path)
    assert size < 3_000_000, f"MP4 file size {size} bytes is 3,000,000 bytes or larger"


def test_claude_mcp_page_has_video_with_required_attributes():
    html = _read_file("claude-mcp/index.html")
    soup = BeautifulSoup(html, "html.parser")

    video = soup.find("video")
    assert video is not None, "claude-mcp page lacks a <video> element"
    assert video.get("id") == "demo-video", (
        f"Video id attribute must be 'demo-video', got '{video.get('id')}'"
    )

    # Section must have id="demo" and must be the only element with id="demo"
    demo_section = soup.find("section", id="demo")
    assert demo_section is not None, "claude-mcp page lacks <section id=\"demo\">"
    demo_id_elements = soup.find_all(id="demo")
    assert len(demo_id_elements) == 1, (
        f"Expected exactly 1 element with id='demo', got {len(demo_id_elements)}"
    )

    # Must have controls
    assert video.has_attr("controls"), "Video element lacks controls attribute"

    # Must have poster
    assert video.has_attr("poster"), "Video element lacks poster attribute"
    poster_val = video.get("poster", "").strip()
    assert poster_val, "Video poster attribute is empty"
    assert "/assets/demo/poster.jpg" in poster_val or "assets/demo/poster.jpg" in poster_val, (
        f"Unexpected poster value: {poster_val}"
    )

    # Must have preload="none"
    preload_val = (video.get("preload") or "").strip().lower()
    assert preload_val == "none", f"Video preload attribute must be 'none', got '{preload_val}'"

    # Must NEVER have autoplay or loop
    assert not video.has_attr("autoplay"), "Video element must not have autoplay"
    assert not video.has_attr("loop"), "Video element must not have loop"

    # Must have a captions track
    tracks = video.find_all("track")
    captions_tracks = [t for t in tracks if (t.get("kind") or "").lower() == "captions"]
    assert len(captions_tracks) >= 1, "Video element lacks a captions <track>"
    captions_src = captions_tracks[0].get("src", "").strip()
    assert "/assets/demo/keepfor-mcp-demo.vtt" in captions_src or "assets/demo/keepfor-mcp-demo.vtt" in captions_src, (
        f"Unexpected captions track src: {captions_src}"
    )

    # Must have mp4 source
    sources = video.find_all("source")
    mp4_sources = [s for s in sources if (s.get("type") or "").lower() == "video/mp4"]
    assert len(mp4_sources) >= 1, "Video element lacks a video/mp4 <source>"
    mp4_src = mp4_sources[0].get("src", "").strip()
    assert "/assets/demo/keepfor-mcp-demo.mp4" in mp4_src or "assets/demo/keepfor-mcp-demo.mp4" in mp4_src, (
        f"Unexpected video source src: {mp4_src}"
    )


def test_claude_mcp_page_has_transcript_details():
    html = _read_file("claude-mcp/index.html")
    soup = BeautifulSoup(html, "html.parser")

    details = soup.find("details")
    assert details is not None, "claude-mcp page lacks transcript <details>"
    details_text = details.get_text()
    assert "Testing effect" in details_text, "Transcript details lacks expected content from transcript text"
    assert "retrieval practice" in details_text, "Transcript details lacks retrieval practice query"


def test_claude_mcp_page_mentions_opencode_and_deepseek():
    html = _read_file("claude-mcp/index.html")
    soup = BeautifulSoup(html, "html.parser")
    page_text = soup.get_text()

    assert re.search(r"\bopencode\b", page_text, re.I), (
        "claude-mcp page copy does not mention opencode"
    )
    assert re.search(r"\bDeepSeek\b", page_text, re.I), (
        "claude-mcp page copy does not mention DeepSeek"
    )


def test_no_leaked_credentials_or_accounts():
    email_domain_marker = chr(64) + "keepfor." + "me"
    banned_patterns = [
        "kfm_",
        "qa+",
        email_domain_marker,
    ]
    for rel_path in CHECKED_TEXT_FILES:
        content = _read_file(rel_path)
        for pattern in banned_patterns:
            assert pattern not in content, (
                f"{rel_path} contains forbidden pattern: {pattern}"
            )


def test_home_page_has_mcp_demo_link():
    html = _read_file("index.html")
    soup = BeautifulSoup(html, "html.parser")

    demo_links = [
        a for a in soup.find_all("a", href=True)
        if a["href"] == "/claude-mcp/#demo" or a["href"].endswith("/claude-mcp/#demo")
    ]
    assert len(demo_links) >= 1, "Home page lacks a link to /claude-mcp/#demo"
    link_text = demo_links[0].get_text()
    assert "Watch the 77-second MCP demo" in link_text, (
        f"Expected link text to contain 'Watch the 77-second MCP demo', got: '{link_text}'"
    )
    assert "75-second" not in link_text, "Link text still contains old '75-second' text"


def test_no_em_or_en_dashes_in_mcp_files():
    banned = [
        chr(0x2014),
        chr(0x2013),
        "&" + "mdash;",
        "&" + "ndash;",
        "&#" + "8212;",
        "&#" + "8211;",
    ]
    for rel_path in CHECKED_TEXT_FILES + ["scripts/test_mcp_demo.py"]:
        content = _read_file(rel_path)
        for b in banned:
            assert b not in content, f"Found forbidden dash entity '{b}' in {rel_path}"
