# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

from __future__ import annotations

import pytest

from keepfor.auth.service import register_user
from keepfor.consumer.extractor import extract_article
from keepfor.consumer.processor import extract_and_store
from keepfor.models.db import Database
from keepfor.models.items import save_item
from tests.fakes import FakeEnv, FakeQueue, FakeR2Bucket


@pytest.fixture
def force_bs4_fallback(monkeypatch):
    """Force extract_article down the BeautifulSoup fallback path."""
    from keepfor.consumer import extractor

    extractor._load_parsers()
    monkeypatch.setattr(extractor, "_trafilatura", None)
    monkeypatch.setattr(extractor, "_parsers_loaded", True)
    return extractor


def test_spa_empty_shell_react_flags_blocked():
    """Empty React SPA mount point is detected as a javascript app shell."""
    html = (
        "<!DOCTYPE html>"
        '<html lang="en">'
        "<head>"
        '  <meta charset="utf-8" />'
        "  <title>React App</title>"
        "</head>"
        "<body>"
        "  <noscript>You need to enable JavaScript to run this app.</noscript>"
        '  <div id="root"></div>'
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/react-spa")
    assert out["blocked_reason"] == "javascript app shell (no server-rendered text)"
    assert out["is_fallback"] == 1


def test_spa_empty_shell_vue_vite_flags_blocked():
    """Empty Vue/Vite SPA mount point is detected as a javascript app shell."""
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        "  <title>Vite App</title>"
        "</head>"
        "<body>"
        '  <div id="app"></div>'
        '  <script type="module" src="/src/main.js"></script>'
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/vite-spa")
    assert out["blocked_reason"] == "javascript app shell (no server-rendered text)"


def test_spa_empty_shell_nextjs_flags_blocked():
    """Empty Next.js client shell is detected as a javascript app shell."""
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        "  <title>Next App</title>"
        "</head>"
        "<body>"
        '  <div id="__next"></div>'
        "  <script>window.__NEXT_DATA__={};</script>"
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/next-spa")
    assert out["blocked_reason"] == "javascript app shell (no server-rendered text)"


@pytest.mark.asyncio
async def test_spa_empty_shell_not_archived_in_processor(db: Database, monkeypatch):
    """Empty SPA shells must be marked failed and never archived to R2."""
    user = await register_user(db, "spa-test@example.com", "password123")
    user_id = user["id"]
    fake_bucket = FakeR2Bucket()
    fake_env = FakeEnv(bucket=fake_bucket)

    spa_html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head><title>React App</title></head>"
        '<body><div id="root"></div></body>'
        "</html>"
    )

    async def fake_fetch(url, *args, **kwargs):
        return spa_html

    import keepfor.consumer.processor as proc

    monkeypatch.setattr(proc, "fetch_page_html", fake_fetch)

    item, _ = await save_item(
        db,
        FakeEnv(queue=FakeQueue()),
        user_id,
        "https://example.com/empty-spa",
    )

    await extract_and_store(
        db,
        fake_env,
        item["id"],
        "https://example.com/empty-spa",
        user_id=user_id,
    )

    row = await db.query_first(
        "SELECT status, fail_reason FROM items WHERE id = ? AND user_id = ?;",
        (item["id"], user_id),
    )
    assert row["status"] == "failed"
    assert "javascript app shell" in (row["fail_reason"] or "")

    clean_key = f"users/{user_id}/items/{item['id']}/clean.html"
    raw_key = f"users/{user_id}/items/{item['id']}/raw.html"
    assert clean_key not in fake_bucket.store
    assert raw_key not in fake_bucket.store


def test_spa_near_empty_shell_with_metadata_uses_clean_fallback():
    """SPA shell with rich metadata creates a clean link-only fallback card."""
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        "  <title>React App</title>"
        '  <meta property="og:title" content="Real Product Dashboard" />'
        '  <meta property="og:description" '
        'content="A modern analytics platform for distributed engineering teams." />'
        '  <meta property="og:site_name" content="ProductFlow" />'
        "</head>"
        "<body>"
        '  <div id="root"></div>'
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/dashboard")
    assert out["title"] == "Real Product Dashboard"
    assert out["excerpt"] == (
        "A modern analytics platform for distributed engineering teams."
    )
    assert out["is_fallback"] == 1
    assert out["blocked_reason"] is None
    assert "<p>A modern analytics platform" in out["clean_html"]
    assert "Visit original link" in out["clean_html"]


@pytest.mark.parametrize(
    "placeholder",
    [
        "React App",
        "Loading...",
        "Loading",
        "Vite App",
        "Vite + React",
        "Please wait...",
    ],
)
def test_placeholder_title_does_not_beat_og_title(placeholder: str):
    """Placeholder SPA title must not mask OpenGraph crawler title."""
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        f"  <title>{placeholder}</title>"
        '  <meta property="og:title" content="Authoritative Article Title" />'
        '  <meta property="og:description" '
        'content="A comprehensive guide to testing single page '
        'application crawlers." />'
        "</head>"
        "<body>"
        '  <div id="root"></div>'
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/post")
    assert out["title"] == "Authoritative Article Title"


def test_placeholder_title_does_not_beat_twitter_title():
    """Placeholder SPA title must not mask Twitter crawler title."""
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        "  <title>Vite App</title>"
        '  <meta name="twitter:title" content="Modern Frontend Architecture" />'
        '  <meta name="twitter:description" '
        'content="Detailed overview of client side rendering '
        'trade offs and solutions." />'
        "</head>"
        "<body>"
        '  <div id="app"></div>'
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/article")
    assert out["title"] == "Modern Frontend Architecture"


def test_bs4_fallback_placeholder_title_does_not_beat_twitter_title(force_bs4_fallback):
    """In BS4 fallback, twitter:title must beat placeholder title."""
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        "  <title>React App</title>"
        '  <meta name="twitter:title" content="Real Twitter Title" />'
        '  <meta name="twitter:description" '
        'content="A helpful description of the page content and features." />'
        "</head>"
        "<body>"
        '  <div id="root"></div>'
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/page")
    assert out["title"] == "Real Twitter Title"


def test_bs4_fallback_placeholder_title_uses_h1_when_present(force_bs4_fallback):
    """In BS4 fallback, placeholder title yields to h1 if present."""
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        "  <title>Loading...</title>"
        "</head>"
        "<body>"
        "  <h1>Real Headline From Body</h1>"
        "  <p>Some initial paragraph text rendered in the HTML document.</p>"
        "</body>"
        "</html>"
    )
    out = extract_article(html, "https://example.com/page")
    assert out["title"] == "Real Headline From Body"


def test_streaming_large_html_placeholder_title_does_not_beat_twitter_title():
    """In large HTML streaming parser, twitter:title beats placeholder title."""
    from keepfor.consumer.extractor import _extract_large_html

    padding = "<!-- " + ("x" * 600000) + " -->"
    html = (
        "<!DOCTYPE html>"
        "<html>"
        "<head>"
        "  <title>Loading...</title>"
        '  <meta name="twitter:title" content="Large Document Real Title" />'
        '  <meta name="description" content="A large document description." />'
        f"  {padding}"
        "</head>"
        "<body>"
        "  <p>Large body text for streaming extraction verification.</p>"
        "</body>"
        "</html>"
    )
    out = _extract_large_html(html, "https://example.com/large")
    assert out["title"] == "Large Document Real Title"
