# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Tests for the Listen text-to-speech reader feature (#176)."""

import pytest
from fastapi.testclient import TestClient

from keepfor.app import app
from keepfor.auth.service import login_user, register_user
from keepfor.models.items import (
    archive_item,
    mark_item_read,
    save_item,
    save_note,
    toggle_pin_item,
    trash_item,
)
from keepfor.templating import jinja_env
from tests.fakes import FakeEnv


@pytest.fixture
def client(db, monkeypatch):
    """Test client with db and fake env configured."""
    monkeypatch.setattr("keepfor.deps.get_db", lambda request: db)
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: FakeEnv())
    return TestClient(app, base_url="https://testserver")


@pytest.fixture
async def auth_user(db):
    """Create test user and return user dict and session id."""
    user = await register_user(
        db, "listener@example.com", "password123", allow_public_signups=False
    )
    _, session_id = await login_user(db, "listener@example.com", "password123")
    return user, session_id


@pytest.fixture
async def other_user(db):
    """Create secondary test user and return user dict and session id."""
    user = await register_user(
        db, "other@example.com", "password456", allow_public_signups=True
    )
    _, session_id = await login_user(db, "other@example.com", "password456")
    return user, session_id


def test_headphones_icon_exists():
    """Verify the headphones icon is defined in icons.html and rendered correctly."""
    tmpl = jinja_env.from_string(
        '{% from "partials/icons.html" import icon, icon_sprite %}'
        "{{ icon_sprite() }}"
        '{{ icon("headphones", class="w-4 h-4") }}'
    )
    rendered = tmpl.render()
    assert 'id="kfm-icon-headphones"' in rendered
    assert '<use href="#kfm-icon-headphones"/>' in rendered


def test_reader_template_includes_listen_partial():
    """Verify reader.html includes the reader_listen.html partial."""
    reader_source = jinja_env.loader.get_source(jinja_env, "reader.html")[0]
    assert "partials/reader_listen.html" in reader_source

    listen_source = jinja_env.loader.get_source(
        jinja_env, "partials/reader_listen.html"
    )[0]
    assert 'id="reader-listen-btn"' in listen_source
    assert 'id="reader-listen-player"' in listen_source
    assert 'id="listen-feedback"' in listen_source


@pytest.mark.asyncio
async def test_next_unread_returns_next_in_order(db, client, auth_user):
    """Verify next unread item ID follows library browse order.

    Pinned items first, then created_at DESC.
    """
    user, session_id = auth_user
    env = FakeEnv()

    # Save 3 items: item1, item2, item3
    i1, _ = await save_item(db, env, user["id"], "https://example.com/art1", [])
    i2, _ = await save_item(db, env, user["id"], "https://example.com/art2", [])
    i3, _ = await save_item(db, env, user["id"], "https://example.com/art3", [])

    # Set timestamps explicitly to guarantee order
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 10:00:00' WHERE id = ?;", (i1["id"],)
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 11:00:00' WHERE id = ?;", (i2["id"],)
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 12:00:00' WHERE id = ?;", (i3["id"],)
    )

    # Pin item1 so it leads the feed despite older timestamp
    await toggle_pin_item(db, user["id"], i1["id"])

    # Library order: i1 (pinned), i3 (12:00), i2 (11:00)
    client.cookies["kfm_session"] = session_id

    res1 = client.get(f"/items/{i1['id']}/next-unread")
    assert res1.status_code == 200
    assert res1.json() == {"next_item_id": i3["id"]}

    res2 = client.get(f"/items/{i3['id']}/next-unread")
    assert res2.status_code == 200
    assert res2.json() == {"next_item_id": i2["id"]}

    res3 = client.get(f"/items/{i2['id']}/next-unread")
    assert res3.status_code == 200
    assert res3.json() == {"next_item_id": None}


@pytest.mark.asyncio
async def test_next_unread_skips_read_archived_trashed(db, client, auth_user):
    """Verify next unread skips read, archived, and trashed items."""
    user, session_id = auth_user
    env = FakeEnv()

    i1, _ = await save_item(db, env, user["id"], "https://example.com/skip1", [])
    i2_read, _ = await save_item(db, env, user["id"], "https://example.com/skip2", [])
    i3_arch, _ = await save_item(db, env, user["id"], "https://example.com/skip3", [])
    i4_trash, _ = await save_item(db, env, user["id"], "https://example.com/skip4", [])
    i5_unread, _ = await save_item(db, env, user["id"], "https://example.com/skip5", [])

    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 15:00:00' WHERE id = ?;", (i1["id"],)
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 14:00:00' WHERE id = ?;",
        (i2_read["id"],),
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 13:00:00' WHERE id = ?;",
        (i3_arch["id"],),
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 12:00:00' WHERE id = ?;",
        (i4_trash["id"],),
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 11:00:00' WHERE id = ?;",
        (i5_unread["id"],),
    )

    await mark_item_read(db, user["id"], i2_read["id"])
    await archive_item(db, user["id"], i3_arch["id"])
    await trash_item(db, user["id"], i4_trash["id"])

    client.cookies["kfm_session"] = session_id
    res = client.get(f"/items/{i1['id']}/next-unread")
    assert res.status_code == 200
    assert res.json() == {"next_item_id": i5_unread["id"]}


@pytest.mark.asyncio
async def test_next_unread_returns_null_at_end(db, client, auth_user):
    """Verify next unread returns null when no subsequent unread items exist."""
    user, session_id = auth_user
    env = FakeEnv()

    item, _ = await save_item(db, env, user["id"], "https://example.com/only-one", [])
    client.cookies["kfm_session"] = session_id

    res = client.get(f"/items/{item['id']}/next-unread")
    assert res.status_code == 200
    assert res.json() == {"next_item_id": None}


@pytest.mark.asyncio
async def test_next_unread_owner_scoped(db, client, auth_user, other_user):
    """Verify tenant isolation on next unread query.

    Cannot query another user's item, and other user items never returned.
    """
    u1, s1 = auth_user
    u2, s2 = other_user
    env = FakeEnv()

    item1, _ = await save_item(db, env, u1["id"], "https://example.com/user1-item", [])
    item2, _ = await save_item(db, env, u2["id"], "https://example.com/user2-item", [])

    # User 1 tries to query next unread for User 2's item -> 404
    client.cookies["kfm_session"] = s1
    res404 = client.get(f"/items/{item2['id']}/next-unread")
    assert res404.status_code == 404

    # User 1 queries own item -> should return null, not item2 from user2
    res_null = client.get(f"/items/{item1['id']}/next-unread")
    assert res_null.status_code == 200
    assert res_null.json() == {"next_item_id": None}


@pytest.mark.asyncio
async def test_next_unread_honours_from_filters(db, client, auth_user):
    """Verify from parameter filters by tag and category."""
    user, session_id = auth_user
    env = FakeEnv()

    # Create items with tags
    i1, _ = await save_item(
        db, env, user["id"], "https://example.com/filter1", ["tech"]
    )
    i2, _ = await save_item(
        db, env, user["id"], "https://example.com/filter2", ["cooking"]
    )
    i3, _ = await save_item(
        db, env, user["id"], "https://example.com/filter3", ["tech"]
    )
    note = await save_note(db, env, user["id"], "My Note", "Note body", ["notes"])

    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 20:00:00' WHERE id = ?;", (i1["id"],)
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 19:00:00' WHERE id = ?;", (i2["id"],)
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 18:00:00' WHERE id = ?;", (i3["id"],)
    )
    await db.execute(
        "UPDATE items SET created_at = '2026-01-01 17:00:00' WHERE id = ?;",
        (note["id"],),
    )

    client.cookies["kfm_session"] = session_id

    # Filter by tag tech: i1 -> i3 (skips cooking i2)
    res_tech = client.get(f"/items/{i1['id']}/next-unread?from=%2F%3Ftag%3Dtech")
    assert res_tech.status_code == 200
    assert res_tech.json() == {"next_item_id": i3["id"]}

    # Filter by category notes: i1 -> note (skips url items i2 and i3)
    res_notes = client.get(f"/items/{i1['id']}/next-unread?from=%2F%3Fcategory%3Dnotes")
    assert res_notes.status_code == 200
    assert res_notes.json() == {"next_item_id": note["id"]}


MOCK_SPEECH_INIT_SCRIPT = """
window.__mockSpeech = {
  spoken: [],
  actions: [],
  speaking: false,
  pending: false,
  paused: false,
  cancelError: null,
  activeUtterances: [],
  voices: [
    { name: 'Alex', lang: 'en-US' },
    { name: 'Alice', lang: 'en-GB' },
    { name: 'Amelie', lang: 'fr-FR' }
  ],
  goSilent: function() {
    this.speaking = false;
    this.pending = false;
    this.paused = false;
  },
  fireStart: function(index) {
    const idx = (typeof index === 'number')
      ? index
      : (this.activeUtterances.length - 1);
    if (idx >= 0 && idx < this.activeUtterances.length) {
      const utt = this.activeUtterances[idx];
      if (utt && typeof utt.onstart === 'function') {
        utt.onstart({ type: 'start' });
      }
    }
  },
  fireEnd: function(index) {
    const idx = (typeof index === 'number')
      ? index
      : (this.activeUtterances.length - 1);
    if (idx >= 0 && idx < this.activeUtterances.length) {
      const utt = this.activeUtterances[idx];
      if (utt && typeof utt.onend === 'function') {
        utt.onend({ type: 'end' });
      }
    }
  },
  fireBoundary: function(index, charIndex) {
    const idx = (typeof index === 'number')
      ? index
      : (this.activeUtterances.length - 1);
    if (idx >= 0 && idx < this.activeUtterances.length) {
      const utt = this.activeUtterances[idx];
      if (utt && typeof utt.onboundary === 'function') {
        utt.onboundary({ type: 'boundary', charIndex: charIndex || 0 });
      }
    }
  },
  fireError: function(index, errorName) {
    const idx = (typeof index === 'number')
      ? index
      : (this.activeUtterances.length - 1);
    if (idx >= 0 && idx < this.activeUtterances.length) {
      const utt = this.activeUtterances[idx];
      if (utt && typeof utt.onerror === 'function') {
        utt.onerror({ type: 'error', error: errorName || 'not-allowed' });
      }
    }
  },
  fireVoicesChanged: function() {
    if (window.speechSynthesis &&
        typeof window.speechSynthesis.onvoiceschanged === 'function') {
      window.speechSynthesis.onvoiceschanged();
    }
  }
};

class MockSpeechSynthesisUtterance {
  constructor(text) {
    this.text = text || '';
    this.rate = 1.0;
    this.pitch = 1.0;
    this.volume = 1.0;
    this.voice = null;
    this.lang = 'en-US';
    this.onend = null;
    this.onerror = null;
    this.onboundary = null;
    this.onstart = null;
  }
}

const mockSpeech = {
  onvoiceschanged: null,
  get speaking() { return window.__mockSpeech.speaking; },
  get pending() { return window.__mockSpeech.pending; },
  get paused() { return window.__mockSpeech.paused; },
  getVoices: function() { return window.__mockSpeech.voices; },
  speak: function(utt) {
    window.__mockSpeech.actions.push('speak');
    window.__mockSpeech.speaking = true;
    window.__mockSpeech.pending = false;
    window.__mockSpeech.paused = false;
    window.__mockSpeech.spoken.push({
      text: utt.text,
      rate: utt.rate,
      voice: utt.voice ? utt.voice.name : null
    });
    window.__mockSpeech.activeUtterances.push(utt);
  },
  cancel: function() {
    window.__mockSpeech.actions.push('cancel');
    const wasActive = window.__mockSpeech.speaking || window.__mockSpeech.pending;
    window.__mockSpeech.speaking = false;
    window.__mockSpeech.pending = false;
    window.__mockSpeech.paused = false;
    if (wasActive && window.__mockSpeech.cancelError) {
      const idx = window.__mockSpeech.activeUtterances.length - 1;
      if (idx >= 0) {
        const utt = window.__mockSpeech.activeUtterances[idx];
        if (utt && typeof utt.onerror === 'function') {
          utt.onerror({ type: 'error', error: window.__mockSpeech.cancelError });
        }
      }
    }
  },
  pause: function() {
    window.__mockSpeech.actions.push('pause');
    window.__mockSpeech.paused = true;
  },
  resume: function() {
    window.__mockSpeech.actions.push('resume');
    window.__mockSpeech.paused = false;
  }
};

Object.defineProperty(window, 'speechSynthesis', {
  value: mockSpeech,
  configurable: true,
  writable: true
});
Object.defineProperty(window, 'SpeechSynthesisUtterance', {
  value: MockSpeechSynthesisUtterance,
  configurable: true,
  writable: true
});

window.__mockMediaSession = {
  metadata: null,
  handlers: {},
  playbackState: 'none'
};
if (!('mediaSession' in navigator)) {
  navigator.mediaSession = {};
}
navigator.mediaSession.setActionHandler = function(action, handler) {
  window.__mockMediaSession.handlers[action] = handler;
};
Object.defineProperty(navigator.mediaSession, 'metadata', {
  get: function() { return window.__mockMediaSession.metadata; },
  set: function(val) { window.__mockMediaSession.metadata = val; }
});
Object.defineProperty(navigator.mediaSession, 'playbackState', {
  get: function() { return window.__mockMediaSession.playbackState; },
  set: function(val) { window.__mockMediaSession.playbackState = val; }
});
"""


@pytest.fixture(scope="module")
def pw_browser():
    """Module-scoped headless chromium browser instance."""
    pw = pytest.importorskip("playwright.sync_api")
    with pw.sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        yield browser
        browser.close()


@pytest.fixture
def pw_context(pw_browser):
    """Playwright browser context with mock speech synthesis installed."""
    context = pw_browser.new_context()
    context.add_init_script(MOCK_SPEECH_INIT_SCRIPT)
    yield context
    context.close()


def _make_page(
    context,
    *,
    item_id: str = "item-test",
    title: str = "Test Title",
    body: str = "<p>Test body paragraph.</p>",
    url: str = "/items/item-test",
    use_clock: bool = False,
):
    """Render reader test page with listen partial and local test routing."""
    page = context.new_page()
    if use_clock:
        page.clock.install(time=1_000_000)
    page.route(
        "**/*tailwindcss.com*",
        lambda r: r.fulfill(status=200, content_type="text/css", body=""),
    )
    page.route(
        "**/*unpkg.com*",
        lambda r: r.fulfill(status=200, content_type="application/javascript", body=""),
    )
    page.route(
        "https://testserver/**",
        lambda r: r.fulfill(status=200, content_type="text/html", body="<html></html>"),
    )
    page.goto(f"https://testserver{url}")

    partial_html = jinja_env.get_template("partials/reader_listen.html").render(
        item={"id": item_id}
    )
    html = f"""<!DOCTYPE html>
<html>
<head><title>{title}</title></head>
<body>
  <div id="toolbar" style="position: sticky; top: 0; z-index: 10; background: white;">
    {partial_html}
  </div>
  <header>
    <h1>{title}</h1>
  </header>
  <div id="article-body">
    {body}
  </div>
</body>
</html>"""
    page.set_content(html)
    if use_clock:
        page.clock.pause_at(1_001_000)
    return page


def test_listen_button_hidden_when_speech_synthesis_unavailable(pw_browser):
    """Verify listen button is hidden when speechSynthesis is unsupported."""
    context = pw_browser.new_context()
    context.add_init_script("delete window.speechSynthesis;")
    page = _make_page(context)
    btn = page.query_selector("#reader-listen-btn")
    assert btn is not None
    assert "hidden" in (btn.get_attribute("class") or "")
    context.close()


def test_reads_title_then_paragraphs_skipping_code_and_figcaption(pw_context):
    """Verify speech reads title and paragraphs in order, skipping captions and code."""
    body = (
        "<p>First paragraph with <a href='https://example.com/bad'>link text</a>.</p>"
        "<figure><img src='test.jpg'><figcaption>Image caption</figcaption></figure>"
        "<pre><code>skip_this_code();</code></pre>"
        "<p>Second paragraph.</p>"
    )
    page = _make_page(pw_context, title="My Article Title", body=body)
    page.click("#reader-listen-btn")

    # Title is spoken first
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 1
    assert spoken[0]["text"] == "My Article Title"

    # End of title triggers heading pause, then paragraph 1
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 2
    assert spoken[1]["text"] == "First paragraph with link text."

    # End of paragraph 1 triggers paragraph 2 (skipping figcaption and pre/code)
    page.evaluate("window.__mockSpeech.fireEnd(1)")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert spoken[2]["text"] == "Second paragraph."


def test_heading_pause(pw_context):
    """Verify brief pause after heading before next paragraph starts."""
    body = "<p>First body paragraph.</p>"
    page = _make_page(pw_context, title="Heading Title", body=body)
    page.click("#reader-listen-btn")

    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 1

    # End title
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    # Immediately after end, heading pause (500ms) is active; paragraph not started
    page.wait_for_timeout(100)
    spoken_after_100 = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken_after_100) == 1

    # After heading pause expires, paragraph starts
    page.wait_for_timeout(500)
    spoken_after_600 = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken_after_600) == 2
    assert spoken_after_600[1]["text"] == "First body paragraph."


def test_starts_from_paragraph_at_top_of_viewport(pw_context):
    """Verify playback starts from paragraph at top of viewport when scrolled."""
    body = "".join(
        f"<p id='p-{i}' style='height: 100px; margin: 40px 0;'>"
        f"Paragraph content {i}</p>"
        for i in range(1, 10)
    )
    page = _make_page(pw_context, title="Long Article", body=body)

    # Scroll paragraph 4 into view near top of viewport
    page.evaluate("document.getElementById('p-4').scrollIntoView();")
    page.wait_for_timeout(100)

    page.click("#reader-listen-btn")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 1
    assert "Paragraph content 4" in spoken[0]["text"]


def test_highlight_moves_with_speech(pw_context):
    """Verify active paragraph receives .listen-highlight class as speech moves."""
    body = "<p id='p1'>Paragraph 1</p><p id='p2'>Paragraph 2</p>"
    page = _make_page(pw_context, title="Highlight Title", body=body)
    page.click("#reader-listen-btn")

    # Title highlighted initially
    assert page.evaluate(
        "document.querySelector('h1').classList.contains('listen-highlight')"
    )
    assert not page.evaluate(
        "document.getElementById('p1').classList.contains('listen-highlight')"
    )

    # Advance to paragraph 1
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)

    assert not page.evaluate(
        "document.querySelector('h1').classList.contains('listen-highlight')"
    )
    assert page.evaluate(
        "document.getElementById('p1').classList.contains('listen-highlight')"
    )


def test_previous_and_next_controls(pw_context):
    """Verify previous and next buttons navigate between paragraphs."""
    body = "<p id='p1'>First paragraph</p><p id='p2'>Second paragraph</p>"
    page = _make_page(pw_context, title="Controls Title", body=body)
    page.click("#reader-listen-btn")

    page.click("#listen-next-btn")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["text"] == "First paragraph"

    page.click("#listen-next-btn")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["text"] == "Second paragraph"

    page.click("#listen-prev-btn")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["text"] == "First paragraph"


def test_speed_control_applies_to_utterances(pw_context):
    """Verify changing playback speed updates utterance rate and persists."""
    body = "<p>Speed test paragraph</p>"
    page = _make_page(pw_context, title="Speed Title", body=body)
    page.click("#reader-listen-btn")

    page.select_option("#listen-speed", "1.5")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["rate"] == 1.5

    saved = page.evaluate("localStorage.getItem('kfm_listen_speed')")
    assert saved == "1.5"


def test_resume_position_from_local_storage(pw_context):
    """Verify saved paragraph index in localStorage resumes accurate to paragraph."""
    body = "<p id='p1'>P1</p><p id='p2'>P2</p><p id='p3'>P3</p>"
    page = _make_page(
        pw_context, item_id="resume-item", title="Resume Title", body=body
    )

    # Save index 2 (paragraph 2) in localStorage
    page.evaluate("localStorage.setItem('kfm_listen_resume-item', '2')")

    page.click("#reader-listen-btn")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 1
    assert spoken[0]["text"] == "P2"


def test_dismiss_stops_and_listen_button_reopens(pw_context):
    """Verify dismiss stops speech and player reopens at same paragraph."""
    body = "<p>First paragraph</p><p>Second paragraph</p>"
    page = _make_page(
        pw_context, item_id="dismiss-item", title="Dismiss Title", body=body
    )
    page.click("#reader-listen-btn")

    page.click("#listen-next-btn")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["text"] == "First paragraph"

    # Dismiss player
    page.click("#listen-dismiss-btn")
    assert page.query_selector("#reader-listen-player").is_hidden()
    assert page.evaluate("window.__mockSpeech.speaking") is False
    assert not page.evaluate("document.querySelector('.listen-highlight') !== null")

    # Reopen via Listen button
    page.click("#reader-listen-btn")
    assert not page.query_selector("#reader-listen-player").is_hidden()
    spoken_after = page.evaluate("window.__mockSpeech.spoken")
    assert spoken_after[-1]["text"] == "First paragraph"


def test_keyboard_shortcuts_l_and_space(pw_context):
    """Verify 'l' toggles listen player and Space toggles pause when player focused."""
    body = "<p>Keyboard test</p><input type='text' id='test-input'>"
    page = _make_page(pw_context, title="Shortcut Title", body=body)

    # Press 'l' to open
    page.keyboard.press("l")
    assert not page.query_selector("#reader-listen-player").is_hidden()
    assert page.evaluate("window.__mockSpeech.speaking") is True

    # Focus player container and press Space to pause
    page.focus("#reader-listen-player")
    page.keyboard.press("Space")
    assert page.evaluate("window.__mockSpeech.paused") is True

    # Press Space again to resume
    page.keyboard.press("Space")
    assert page.evaluate("window.__mockSpeech.paused") is False

    # Focus input and press 'l': should NOT toggle player
    page.focus("#test-input")
    page.keyboard.press("l")
    assert not page.query_selector("#reader-listen-player").is_hidden()
    assert page.input_value("#test-input") == "l"

    # Blur input, press 'l': dismisses player
    page.evaluate("document.getElementById('test-input').blur()")
    page.keyboard.press("l")
    assert page.query_selector("#reader-listen-player").is_hidden()


def test_follow_along_toggle(pw_context):
    """Verify follow-along controls whether paragraph changes trigger scrolling."""
    body = "<p id='p1'>P1</p><p id='p2'>P2</p>"
    page = _make_page(pw_context, title="Follow Title", body=body)

    page.evaluate(
        """
        window.__scrollCount = 0;
        Element.prototype.scrollIntoView = function() {
          if (this.tagName === 'H1' || this.tagName === 'P') {
            window.__scrollCount++;
          }
        };
        """
    )

    page.click("#reader-listen-btn")
    # Follow-along is default on
    assert page.evaluate("window.__scrollCount") == 1

    # Uncheck follow-along
    page.uncheck("#listen-follow-along")
    page.click("#listen-next-btn")
    # scrollCount should remain 1 because follow-along is off
    assert page.evaluate("window.__scrollCount") == 1

    # Re-check follow-along
    page.check("#listen-follow-along")
    page.click("#listen-next-btn")
    # scrollCount increments because follow-along is on
    assert page.evaluate("window.__scrollCount") == 2


def test_empty_body_shows_nothing_to_read(pw_context):
    """Verify empty article displays feedback and does not open player."""
    page = _make_page(pw_context, title="", body="")
    page.click("#reader-listen-btn")

    assert page.query_selector("#reader-listen-player").is_hidden()
    feedback = page.query_selector("#listen-feedback")
    assert not feedback.is_hidden()
    assert "Nothing to read aloud" in feedback.inner_text()


def test_auto_play_next_unread_navigation(pw_context):
    """Verify auto-play next unread fetches next ID and navigates with ?listen=1."""
    body = "<p>Single paragraph</p>"
    page = _make_page(
        pw_context, item_id="item-curr", title="Autoplay Title", body=body
    )

    page.route(
        "https://testserver/items/item-curr/next-unread*",
        lambda r: r.fulfill(
            status=200,
            content_type="application/json",
            body='{"next_item_id": "item-target"}',
        ),
    )

    page.click("#reader-listen-btn")
    page.check("#listen-auto-play-next")

    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)
    page.evaluate("window.__mockSpeech.fireEnd(1)")

    page.wait_for_url("**/items/item-target?listen=1", timeout=5000)
    assert "/items/item-target?listen=1" in page.url


def test_mark_read_when_finished(pw_context):
    """Verify marking read when finished calls POST /items/{id}/read at end."""
    body = "<p>Single paragraph</p>"
    page = _make_page(
        pw_context, item_id="item-read-test", title="Mark Read Title", body=body
    )

    read_called = []
    page.route(
        "https://testserver/items/item-read-test/read",
        lambda r: (
            read_called.append(r.request.method),
            r.fulfill(status=200, body=""),
        ),
    )

    page.click("#reader-listen-btn")
    page.check("#listen-mark-read")

    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)
    page.evaluate("window.__mockSpeech.fireEnd(1)")

    page.wait_for_timeout(200)
    assert read_called == ["POST"]


def test_media_session_registered(pw_context):
    """Verify Media Session metadata and handlers are registered."""
    body = "<p>Media session paragraph</p>"
    page = _make_page(pw_context, title="Media Session Title", body=body)
    page.click("#reader-listen-btn")

    title = page.evaluate(
        "navigator.mediaSession.metadata ? navigator.mediaSession.metadata.title : null"
    )
    assert title == "Media Session Title"

    handlers = page.evaluate("Object.keys(window.__mockMediaSession.handlers)")
    assert "play" in handlers
    assert "pause" in handlers
    assert "previoustrack" in handlers
    assert "nexttrack" in handlers

    # Calling pause handler pauses speech
    page.evaluate("window.__mockMediaSession.handlers.pause()")
    assert page.evaluate("window.__mockSpeech.paused") is True


def test_blocked_autoplay_stops_immediately_on_not_allowed(pw_context):
    """Verify blocked autoplay with not-allowed stops without skipping or requesting."""
    body = "<p id='p1'>Paragraph 1</p><p id='p2'>Paragraph 2</p>"
    page = _make_page(
        pw_context,
        item_id="blocked-item",
        title="Blocked Article",
        body=body,
        url="/items/blocked-item?listen=1",
    )

    requests = []
    page.on("request", lambda r: requests.append(r.url))

    # Player should be open from ?listen=1
    assert not page.query_selector("#reader-listen-player").is_hidden()
    page.check("#listen-mark-read")
    page.check("#listen-auto-play-next")

    # Fire not-allowed error on the initial utterance
    page.evaluate("window.__mockSpeech.fireError(0, 'not-allowed')")
    page.wait_for_timeout(200)

    # Position should not advance: still on first unit (0)
    progress_text = page.inner_text("#listen-progress")
    assert "Paragraph 1 of 3" in progress_text

    # localStorage position unchanged
    saved_pos = page.evaluate("localStorage.getItem('kfm_listen_blocked-item')")
    assert saved_pos == "0"

    # Player is visible, paused, and feedback shows "Tap play to start"
    assert not page.query_selector("#reader-listen-player").is_hidden()
    assert page.evaluate("window.__mockSpeech.paused") is False  # isPlaying set false
    play_btn_label = page.get_attribute("#listen-play-pause-btn", "aria-label")
    assert play_btn_label == "Play"

    feedback = page.inner_text("#listen-feedback")
    assert "Tap play to start" in feedback

    # No requests to read route or next-unread endpoint
    for r_url in requests:
        assert "/read" not in r_url
        assert "/next-unread" not in r_url

    # Clicking play retries from the same paragraph and clears feedback message
    page.click("#listen-play-pause-btn")
    assert page.get_attribute("#listen-play-pause-btn", "aria-label") == "Pause"
    spoken = page.evaluate("window.__mockSpeech.spoken")
    # Spoken items: first was blocked, second is retry of same text
    assert len(spoken) == 2
    assert spoken[1]["text"] == spoken[0]["text"] == "Blocked Article"
    assert page.query_selector("#listen-feedback").is_hidden()


def test_blocked_autoplay_normal_start_not_allowed(pw_context):
    """Verify normal start when speak() fails before starting stops and prompts play."""
    body = "<p id='p1'>Paragraph 1</p>"
    page = _make_page(
        pw_context,
        item_id="normal-start-blocked",
        title="Normal Blocked",
        body=body,
    )

    requests = []
    page.on("request", lambda r: requests.append(r.url))

    page.click("#reader-listen-btn")
    page.check("#listen-mark-read")

    # Fire not-allowed error
    page.evaluate("window.__mockSpeech.fireError(0, 'not-allowed')")
    page.wait_for_timeout(200)

    # Position did not advance
    progress_text = page.inner_text("#listen-progress")
    assert "Paragraph 1 of 2" in progress_text
    assert page.get_attribute("#listen-play-pause-btn", "aria-label") == "Play"
    assert "Tap play to start" in page.inner_text("#listen-feedback")

    for r_url in requests:
        assert "/read" not in r_url
        assert "/next-unread" not in r_url

    # Resuming via play button clears feedback and plays same paragraph
    page.click("#listen-play-pause-btn")
    assert page.get_attribute("#listen-play-pause-btn", "aria-label") == "Pause"
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 2
    assert spoken[1]["text"] == spoken[0]["text"] == "Normal Blocked"


def test_voice_selection_from_article_language(pw_browser):
    """Verify voice auto-selects matching language of article over page default."""
    context = pw_browser.new_context()
    custom_script = MOCK_SPEECH_INIT_SCRIPT.replace(
        """  voices: [
    { name: 'Alex', lang: 'en-US' },
    { name: 'Alice', lang: 'en-GB' },
    { name: 'Amelie', lang: 'fr-FR' }
  ],""",
        """  voices: [
    { name: 'Alex', lang: 'en-US' },
    { name: 'Amelie', lang: 'fr-FR' },
    { name: 'Maged', lang: 'ar-EG' }
  ],""",
    )
    context.add_init_script(custom_script)

    # French article body lang="fr"
    fr_body = "<div lang='fr'><p>Bonjour tout le monde.</p></div>"
    page_fr = _make_page(context, title="Article Francais", body=fr_body)
    voice_val = page_fr.evaluate("document.getElementById('listen-voice').value")
    assert voice_val == "Amelie"
    page_fr.close()

    # Arabic article body lang="ar"
    ar_body = "<div lang='ar'><p>مرحبا بكم في المقال.</p></div>"
    page_ar = _make_page(context, title="مقالة عربية", body=ar_body)
    voice_val_ar = page_ar.evaluate("document.getElementById('listen-voice').value")
    assert voice_val_ar == "Maged"
    page_ar.close()

    # Saved user choice in localStorage still wins
    page_saved = _make_page(context, title="Article Francais", body=fr_body)
    page_saved.evaluate("localStorage.setItem('kfm_listen_voice', 'Alex')")
    # Trigger voice repopulation
    page_saved.evaluate("window.__mockSpeech.fireVoicesChanged()")
    voice_val_saved = page_saved.evaluate(
        "document.getElementById('listen-voice').value"
    )
    assert voice_val_saved == "Alex"
    page_saved.close()
    context.close()


def test_clears_saved_position_when_finished(pw_context):
    """Verify saved speech position is cleared when article completes."""
    body = "<p>Final paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="finish-item",
        title="Finish Article",
        body=body,
    )

    page.click("#reader-listen-btn")
    # Title is unit 0, paragraph is unit 1
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)

    # Saved pos is currently 1
    assert page.evaluate("localStorage.getItem('kfm_listen_finish-item')") == "1"

    # Finish paragraph
    page.evaluate("window.__mockSpeech.fireEnd(1)")
    page.wait_for_timeout(200)

    # Position key in localStorage is removed
    saved_after = page.evaluate("localStorage.getItem('kfm_listen_finish-item')")
    assert saved_after is None

    # Restarting Listen (e.g. from play button or after dismiss) begins at start
    page.click("#listen-play-pause-btn")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["text"] == "Finish Article"


def test_blocked_feedback_persists_until_play_or_dismiss(pw_context):
    """Verify 'Tap play to start' persists beyond 3s and hides on play or dismiss."""
    body = "<p>Sample paragraph content.</p>"
    page = _make_page(
        pw_context,
        item_id="persist-item",
        title="Persist Article",
        body=body,
    )

    page.click("#reader-listen-btn")
    # Trigger not-allowed error
    page.evaluate("window.__mockSpeech.fireError(0, 'not-allowed')")
    page.wait_for_timeout(100)

    feedback = page.query_selector("#listen-feedback")
    assert feedback is not None
    assert not feedback.is_hidden()
    assert "Tap play to start" in feedback.inner_text()

    # Wait 3.5s (longer than the 3.0s auto-hide timeout)
    page.wait_for_timeout(3500)
    assert not feedback.is_hidden()
    assert "Tap play to start" in feedback.inner_text()

    # Pressing play hides it
    page.click("#listen-play-pause-btn")
    page.wait_for_timeout(100)
    assert feedback.is_hidden()

    # Trigger error again, wait 3.5s, then test dismissing the player
    page.evaluate("window.__mockSpeech.fireError(1, 'not-allowed')")
    page.wait_for_timeout(3500)
    assert not feedback.is_hidden()
    assert "Tap play to start" in feedback.inner_text()

    # Dismissing the player hides feedback
    page.click("#listen-dismiss-btn")
    page.wait_for_timeout(100)
    assert feedback.is_hidden()

    # Reopening the player does not show the stale message
    page.click("#reader-listen-btn")
    page.wait_for_timeout(100)
    assert feedback.is_hidden()

    # Trigger error again, assert clicking feedback directly dismisses it
    page.evaluate("window.__mockSpeech.fireError(2, 'not-allowed')")
    page.wait_for_timeout(100)
    assert not feedback.is_hidden()
    page.click("#listen-feedback")
    page.wait_for_timeout(100)
    assert feedback.is_hidden()


def test_generic_feedback_still_autohides(pw_context):
    """Verify non-persistent feedback messages auto-hide after 3 seconds."""
    # Reader with empty body -> "Nothing to read aloud"
    page = _make_page(
        pw_context,
        item_id="empty-item",
        title="",
        body="",
    )
    page.click("#reader-listen-btn")
    page.wait_for_timeout(100)

    feedback = page.query_selector("#listen-feedback")
    assert feedback is not None
    assert not feedback.is_hidden()
    assert "Nothing to read aloud" in feedback.inner_text()

    # Wait 3.5s and verify it auto-hid
    page.wait_for_timeout(3500)
    assert feedback.is_hidden()


def test_mid_utterance_error_retries_same_sentence(pw_context):
    """Verify mid-utterance error retries the same sentence without advancing."""
    body = "<p>First paragraph content.</p><p>Second paragraph content.</p>"
    page = _make_page(
        pw_context,
        item_id="retry-item",
        title="Retry Article",
        body=body,
    )
    page.click("#reader-listen-btn")

    # Title is spoken
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 1
    assert spoken[0]["text"] == "Retry Article"

    # Finish title
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)

    # First paragraph starts
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 2
    assert spoken[1]["text"] == "First paragraph content."

    # Mid-utterance error on first paragraph after onstart
    page.evaluate("window.__mockSpeech.fireStart(1)")
    page.evaluate("window.__mockSpeech.fireError(1, 'network')")
    page.wait_for_timeout(100)

    # Position did not advance to second paragraph; same text is retried
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert spoken[2]["text"] == "First paragraph content."

    # Progress still shows Paragraph 2 of 3 (did not advance to Paragraph 3)
    progress_text = page.inner_text("#listen-progress")
    assert "Paragraph 2 of 3" in progress_text


def test_retry_succeeds_resets_counter_for_later_errors(pw_context):
    """Verify counter resets on completion so later errors still get retried."""
    body = "<p>Para 1.</p><p>Para 2.</p>"
    page = _make_page(
        pw_context,
        item_id="reset-counter-item",
        title="Reset Article",
        body=body,
    )
    page.click("#reader-listen-btn")

    # Finish title
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)

    # Para 1 starts (utterance 1), fire error after start
    page.evaluate("window.__mockSpeech.fireStart(1)")
    page.evaluate("window.__mockSpeech.fireError(1, 'network')")
    page.wait_for_timeout(100)

    # Retry of Para 1 is utterance 2; finish it normally
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert spoken[2]["text"] == "Para 1."

    page.evaluate("window.__mockSpeech.fireStart(2)")
    page.evaluate("window.__mockSpeech.fireEnd(2)")
    page.wait_for_timeout(100)

    # Para 2 starts (utterance 3)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 4
    assert spoken[3]["text"] == "Para 2."

    # Mid-utterance error on Para 2 should also retry because counter was reset
    page.evaluate("window.__mockSpeech.fireStart(3)")
    page.evaluate("window.__mockSpeech.fireError(3, 'synthesis-failed')")
    page.wait_for_timeout(100)

    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 5
    assert spoken[4]["text"] == "Para 2."


def test_retries_exhausted_falls_back_to_paused_state(pw_context):
    """Verify retries beyond bound stop in paused state with persistent feedback."""
    body = "<p>Unstable speech paragraph.</p><p>Next paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="exhaust-item",
        title="Exhaust Article",
        body=body,
    )
    requests = []
    page.on("request", lambda r: requests.append(r.url))

    page.click("#reader-listen-btn")
    page.check("#listen-mark-read")
    page.check("#listen-auto-play-next")

    # Finish title (utterance 0)
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)

    # Initial attempt of paragraph (utterance 1) -> error 1 (retry 1 triggered)
    page.evaluate("window.__mockSpeech.fireStart(1)")
    page.evaluate("window.__mockSpeech.fireError(1, 'network')")
    page.wait_for_timeout(100)

    # Retry 1 (utterance 2) -> error 2 (retry 2 triggered)
    page.evaluate("window.__mockSpeech.fireStart(2)")
    page.evaluate("window.__mockSpeech.fireError(2, 'network')")
    page.wait_for_timeout(100)

    # Retry 2 (utterance 3) -> error 3 (retries exhausted, stop playback)
    page.evaluate("window.__mockSpeech.fireStart(3)")
    page.evaluate("window.__mockSpeech.fireError(3, 'network')")
    page.wait_for_timeout(100)

    # Verify no more utterances were queued
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 4  # title, attempt 1, retry 1, retry 2

    # Player is in paused state
    assert page.get_attribute("#listen-play-pause-btn", "aria-label") == "Play"
    assert page.evaluate("window.__mockMediaSession.playbackState") == "paused"

    # Feedback shows persistent message
    feedback = page.query_selector("#listen-feedback")
    assert feedback is not None
    assert not feedback.is_hidden()
    assert "Playback stopped. Tap play to continue" in feedback.inner_text()

    # Message stays visible beyond 3.0s
    page.wait_for_timeout(3500)
    assert not feedback.is_hidden()
    assert "Playback stopped. Tap play to continue" in feedback.inner_text()

    # Did not advance: still on Paragraph 2 of 3
    progress_text = page.inner_text("#listen-progress")
    assert "Paragraph 2 of 3" in progress_text

    # Did not mark read or request next unread
    for r_url in requests:
        assert "/read" not in r_url
        assert "/next-unread" not in r_url

    # Resuming via play button hides feedback and restarts current paragraph
    page.click("#listen-play-pause-btn")
    page.wait_for_timeout(100)
    assert feedback.is_hidden()
    spoken_after_play = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken_after_play) == 5
    assert spoken_after_play[-1]["text"] == "Unstable speech paragraph."


def test_cancel_skip_dismiss_does_not_retry(pw_context):
    """Verify skip, prev, dismiss, and pause cancel speech without triggering retry."""
    body = "<p>First paragraph.</p><p>Second paragraph.</p><p>Third paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="skip-item",
        title="Skip Article",
        body=body,
    )
    page.click("#reader-listen-btn")

    # Finish title
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)
    # Paragraph 1 is speaking (utterance 1)

    # Clicking next paragraph skips to Paragraph 2
    page.click("#listen-next-btn")
    page.wait_for_timeout(100)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["text"] == "Second paragraph."

    # Clicking prev paragraph moves to Paragraph 1
    page.click("#listen-prev-btn")
    page.wait_for_timeout(100)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert spoken[-1]["text"] == "First paragraph."

    # Dismissing the player stops speech with no subsequent utterances
    page.click("#listen-dismiss-btn")
    page.wait_for_timeout(100)
    count_after_dismiss = len(page.evaluate("window.__mockSpeech.spoken"))
    page.wait_for_timeout(200)
    assert len(page.evaluate("window.__mockSpeech.spoken")) == count_after_dismiss


def test_multi_sentence_mid_utterance_error_retries_current_sentence(pw_context):
    """Verify in a multi-sentence paragraph, only the failing sentence is retried."""
    # A paragraph longer than 200 chars to trigger splitIntoSentences
    sent1 = "The first sentence explains the general idea of this paragraph in detail."
    sent2 = "The second sentence provides crucial context and supporting evidence."
    sent3 = "The third sentence concludes the thought with a clear final summary."
    body = f"<p>{sent1} {sent2} {sent3}</p>"
    page = _make_page(
        pw_context,
        item_id="multi-sent-item",
        title="Multi Sentence Article",
        body=body,
    )
    page.click("#reader-listen-btn")

    # Finish title (utterance 0)
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)

    # Sentence 1 starts (utterance 1)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 2
    assert sent1 in spoken[1]["text"]

    # Sentence 1 finishes normally
    page.evaluate("window.__mockSpeech.fireStart(1)")
    page.evaluate("window.__mockSpeech.fireEnd(1)")
    page.wait_for_timeout(100)

    # Sentence 2 starts (utterance 2)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert sent2 in spoken[2]["text"]

    # Error during Sentence 2
    page.evaluate("window.__mockSpeech.fireStart(2)")
    page.evaluate("window.__mockSpeech.fireError(2, 'network')")
    page.wait_for_timeout(100)

    # Sentence 2 should be retried (utterance 3), NOT skipped to Sentence 3
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 4
    assert sent2 in spoken[3]["text"]


def test_watchdog_retries_same_sentence_on_silent_cutoff(pw_context):
    """Verify silent engine cutoff retries the same sentence without advancing."""
    sent1 = (
        "The first sentence introduces the general topic clearly and thoroughly here."
    )
    sent2 = "The second sentence gets cut off silently by Chrome mid-playback no error."
    sent3 = (
        "The third sentence should not begin playing until sentence two succeeds ok."
    )
    body = f"<p>{sent1} {sent2} {sent3}</p><p>Next paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="watchdog-silent-item",
        title="Watchdog Silent",
        body=body,
        use_clock=True,
    )
    requests = []
    page.on("request", lambda r: requests.append(r.url))

    page.click("#reader-listen-btn")
    page.check("#listen-mark-read")
    page.check("#listen-auto-play-next")

    # Finish title -> wait past 500ms heading timer -> sentence 1
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.clock.run_for(600)

    # Finish sentence 1 -> sentence 2 (utterance 2)
    page.evaluate("window.__mockSpeech.fireStart(1)")
    page.evaluate("window.__mockSpeech.fireEnd(1)")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert sent2 in spoken[2]["text"]

    # Sentence 2 starts, then Chrome cuts off silently (no end, no error)
    page.evaluate("window.__mockSpeech.fireStart(2)")
    page.evaluate("window.__mockSpeech.cancelError = 'canceled'")
    page.evaluate("window.__mockSpeech.goSilent()")

    # Before grace period expires, no retry yet
    page.clock.run_for(1500)
    assert len(page.evaluate("window.__mockSpeech.spoken")) == 3

    # Past 2s grace period (+ 1s interval): watchdog retries sentence 2
    page.clock.run_for(2000)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 4
    assert sent2 in spoken[3]["text"]
    assert "Paragraph 2 of 3" in page.inner_text("#listen-progress")
    assert (
        page.evaluate("localStorage.getItem('kfm_listen_watchdog-silent-item')") == "1"
    )
    for r_url in requests:
        assert "/read" not in r_url
        assert "/next-unread" not in r_url


def test_watchdog_retries_when_speaking_stays_true_without_events(pw_context):
    """Verify no-progress timeout retries current sentence and scales with rate."""
    chunk = "A medium sentence of seventy characters for timing verification test."
    body = f"<p>{chunk}</p><p>Second paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="watchdog-hung-item",
        title="Hung Speaking",
        body=body,
        use_clock=True,
    )
    page.click("#reader-listen-btn")

    # Finish title -> paragraph 1 starts (utterance 1)
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.clock.run_for(600)
    page.evaluate("window.__mockSpeech.fireStart(1)")

    # At 1.0x for ~69 chars, timeout is 10000 + 69*150 = 20350ms.
    # At 18s with speaking=true and no events, no retry yet.
    page.clock.run_for(18000)
    assert len(page.evaluate("window.__mockSpeech.spoken")) == 2

    # Past 20350ms, watchdog cancels stuck utterance and retries same paragraph.
    page.clock.run_for(4000)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert spoken[2]["text"] == chunk
    assert "Paragraph 2 of 3" in page.inner_text("#listen-progress")

    # Switching to 0.8x resets watchdog and extends timeout
    # (10000 + 69 * 150 / 0.8 = 22938ms).
    page.select_option("#listen-speed", "0.8")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 4
    assert spoken[3]["rate"] == 0.8

    # At 21s (above 1.0x timeout, below 0.8x timeout), still no retry.
    page.clock.run_for(21000)
    assert len(page.evaluate("window.__mockSpeech.spoken")) == 4

    # Past 22938ms, 0.8x timeout fires and retries at 0.8x.
    page.clock.run_for(3000)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 5
    assert spoken[4]["text"] == chunk
    assert spoken[4]["rate"] == 0.8


def test_watchdog_exhausted_retries_pauses_with_persistent_feedback(pw_context):
    """Verify exhausting stall retries falls back to paused state on same sentence."""
    sent1 = (
        "Sentence one completes normally before sentence two keeps stalling repeatedly."
    )
    sent2 = (
        "Sentence two repeatedly stalls silently until the bounded retry budget ends."
    )
    sent3 = (
        "Sentence three should never begin playing while sentence two keeps failing."
    )
    body = f"<p>{sent1} {sent2} {sent3}</p><p>Final paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="watchdog-exhaust-item",
        title="Watchdog Exhaust",
        body=body,
        use_clock=True,
    )
    requests = []
    page.on("request", lambda r: requests.append(r.url))

    page.click("#reader-listen-btn")
    page.check("#listen-mark-read")
    page.check("#listen-auto-play-next")

    # Finish title -> sentence 1 -> sentence 2 (utterance 2)
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.clock.run_for(600)
    page.evaluate("window.__mockSpeech.fireStart(1)")
    page.evaluate("window.__mockSpeech.fireEnd(1)")

    # Initial attempt + 2 retries all go silent
    for idx in (2, 3, 4):
        page.evaluate(f"window.__mockSpeech.fireStart({idx})")
        page.evaluate("window.__mockSpeech.goSilent()")
        page.clock.run_for(3500)

    # Utterances: title, sent1, sent2 attempt, sent2 retry 1, sent2 retry 2
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 5

    # Paused state with persistent feedback
    assert page.get_attribute("#listen-play-pause-btn", "aria-label") == "Play"
    assert page.evaluate("window.__mockMediaSession.playbackState") == "paused"
    feedback = page.query_selector("#listen-feedback")
    assert feedback is not None
    assert not feedback.is_hidden()
    assert "Playback stopped. Tap play to continue" in feedback.inner_text()

    # Feedback persists and no further retries occur
    page.clock.run_for(5000)
    assert not feedback.is_hidden()
    assert len(page.evaluate("window.__mockSpeech.spoken")) == 5
    assert "Paragraph 2 of 3" in page.inner_text("#listen-progress")
    for r_url in requests:
        assert "/read" not in r_url
        assert "/next-unread" not in r_url

    # Tapping Play hides feedback and retries from sentence 2 (same sentence)
    page.click("#listen-play-pause-btn")
    assert feedback.is_hidden()
    spoken_after = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken_after) == 6
    assert sent2 in spoken_after[5]["text"]


def test_watchdog_ignores_paused_time_and_resumes(pw_context):
    """Verify pausing stops watchdog and resuming continues without false stall."""
    body = "<p>First paragraph.</p><p>Second paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="watchdog-pause-item",
        title="Watchdog Pause",
        body=body,
        use_clock=True,
    )
    page.click("#reader-listen-btn")

    # Finish title -> paragraph 1 starts
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.clock.run_for(600)
    page.evaluate("window.__mockSpeech.fireStart(1)")

    # Let 5s pass, then user pauses
    page.clock.run_for(5000)
    page.click("#listen-play-pause-btn")
    assert page.evaluate("window.__mockSpeech.paused") is True
    actions_before = len(page.evaluate("window.__mockSpeech.actions"))

    # Wait 70s while paused (past max 60s timeout): no retry or restart
    page.clock.run_for(70000)
    assert len(page.evaluate("window.__mockSpeech.spoken")) == 2
    assert len(page.evaluate("window.__mockSpeech.actions")) == actions_before

    # Resume and verify watchdog resets its timer and playback finishes cleanly
    page.click("#listen-play-pause-btn")
    assert page.evaluate("window.__mockSpeech.paused") is False
    page.clock.run_for(5000)
    assert len(page.evaluate("window.__mockSpeech.spoken")) == 2

    page.evaluate("window.__mockSpeech.fireEnd(1)")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert spoken[2]["text"] == "Second paragraph."


def test_watchdog_stops_on_dismiss(pw_context):
    """Verify dismissing player stops watchdog and produces no later speak calls."""
    body = "<p>Paragraph to dismiss.</p>"
    page = _make_page(
        pw_context,
        item_id="watchdog-dismiss-item",
        title="Watchdog Dismiss",
        body=body,
        use_clock=True,
    )
    page.click("#reader-listen-btn")
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.clock.run_for(600)
    page.evaluate("window.__mockSpeech.fireStart(1)")

    page.click("#listen-dismiss-btn")
    spoken_count = len(page.evaluate("window.__mockSpeech.spoken"))
    actions_count = len(page.evaluate("window.__mockSpeech.actions"))

    page.clock.run_for(70000)
    assert len(page.evaluate("window.__mockSpeech.spoken")) == spoken_count
    assert len(page.evaluate("window.__mockSpeech.actions")) == actions_count
    assert page.query_selector("#reader-listen-player").is_hidden()


def test_watchdog_does_not_trigger_with_regular_boundary_events(pw_context):
    """Verify periodic onboundary events prevent watchdog from triggering."""
    body = "<p>Long paragraph with regular boundary progress events.</p><p>End.</p>"
    page = _make_page(
        pw_context,
        item_id="watchdog-boundary-item",
        title="Watchdog Boundary",
        body=body,
        use_clock=True,
    )
    page.click("#reader-listen-btn")
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.clock.run_for(600)
    page.evaluate("window.__mockSpeech.fireStart(1)")

    # Advance 40s (well past the 15s min timeout) with boundary events every 4s
    for i in range(10):
        page.clock.run_for(4000)
        page.evaluate(f"window.__mockSpeech.fireBoundary(1, {i * 5})")

    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 2

    # Normal completion advances cleanly to next paragraph
    page.evaluate("window.__mockSpeech.fireEnd(1)")
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert spoken[2]["text"] == "End."


def test_watchdog_resets_on_paragraph_skip(pw_context):
    """Verify skipping to next paragraph resets the watchdog timer cleanly."""
    body = "<p>First short paragraph.</p><p>Second short paragraph.</p>"
    page = _make_page(
        pw_context,
        item_id="watchdog-skip-item",
        title="Watchdog Skip",
        body=body,
        use_clock=True,
    )
    page.click("#reader-listen-btn")
    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.clock.run_for(600)
    page.evaluate("window.__mockSpeech.fireStart(1)")

    # Wait 12s on paragraph 1 (timeout 15s), then skip to paragraph 2
    page.clock.run_for(12000)
    page.click("#listen-next-btn")
    page.evaluate("window.__mockSpeech.fireStart(2)")

    # Wait 5s more (17s total since paragraph 1 started, only 5s on paragraph 2)
    page.clock.run_for(5000)
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) == 3
    assert spoken[2]["text"] == "Second short paragraph."


def test_listen_imageonly_url_item_with_heading_matching_alt(pw_context):
    """Verify image URL item with alt matching heading shows message without speech."""
    body = (
        '<figure><img src="https://example.com/sunset-beach.png" '
        'alt="sunset-beach"></figure>'
    )
    page = _make_page(
        pw_context,
        item_id="img-url-item",
        title="sunset-beach",
        body=body,
    )
    requests = []
    page.on("request", lambda r: requests.append((r.method, r.url)))

    page.click("#reader-listen-btn")
    page.wait_for_timeout(100)

    assert page.query_selector("#reader-listen-player").is_hidden()
    feedback = page.query_selector("#listen-feedback")
    assert feedback is not None
    assert not feedback.is_hidden()
    assert "Nothing to read aloud" in feedback.inner_text()
    assert page.evaluate("window.__mockSpeech.spoken") == []
    for method, r_url in requests:
        assert "/read" not in r_url
        assert "/next-unread" not in r_url


def test_listen_imageonly_note_markdown_and_literal_img_tag(pw_context):
    """Verify image-only notes with generic label never speak or open player."""
    cases = [
        "<p>![](https://example.com/x.png)</p>",
        '<p>&lt;img src="https://example.com/x.png" alt=""&gt;</p>',
        '<p>!<a href="https://example.com/x.png">https://example.com/x.png</a></p>',
        '<figure><img src="https://example.com/x.png" alt=""></figure>',
    ]
    for idx, body in enumerate(cases):
        page = _make_page(
            pw_context,
            item_id=f"img-note-{idx}",
            title="Personal Knowledge Note",
            body=body,
        )
        if idx == 3:
            page.evaluate(
                """
                const notes = document.createElement('div');
                notes.className = 'reader-callout-notes';
                notes.innerHTML = '<p>Why I kept this</p>';
                document.body.appendChild(notes);
                """
            )
        requests = []
        page.on("request", lambda r: requests.append((r.method, r.url)))

        page.click("#reader-listen-btn")
        page.wait_for_timeout(100)

        assert page.query_selector("#reader-listen-player").is_hidden()
        feedback = page.query_selector("#listen-feedback")
        assert feedback is not None
        assert not feedback.is_hidden()
        assert "Nothing to read aloud" in feedback.inner_text()
        spoken = page.evaluate("window.__mockSpeech.spoken")
        assert spoken == []
        for _, r_url in requests:
            assert "/read" not in r_url
            assert "/next-unread" not in r_url
        page.close()


def test_listen_imageonly_descriptive_alt_and_generic_label_behavior(pw_context):
    """Verify alt-only body is unreadable while inline alt speaks with real text."""
    # 1. Image with real alt text inside otherwise empty body is image-only: no speech
    page1 = _make_page(
        pw_context,
        item_id="img-alt-only",
        title="Rainfall Report",
        body=(
            '<figure><img src="https://example.com/rain.png" '
            'alt="A chart of monthly rainfall"></figure>'
        ),
    )
    requests1 = []
    page1.on("request", lambda r: requests1.append(r.url))
    page1.click("#reader-listen-btn")
    page1.wait_for_timeout(100)
    assert page1.query_selector("#reader-listen-player").is_hidden()
    feedback1 = page1.query_selector("#listen-feedback")
    assert feedback1 is not None and not feedback1.is_hidden()
    assert "Nothing to read aloud" in feedback1.inner_text()
    assert page1.evaluate("window.__mockSpeech.spoken") == []
    for r_url in requests1:
        assert "/read" not in r_url
        assert "/next-unread" not in r_url
    page1.close()

    # 2. Image inside paragraph with other text, markdown syntax, filenames, and URLs
    body2 = (
        "<p>Look at <img src='https://example.com/a.png' "
        "alt='A chart of monthly rainfall'> "
        "and ![diagram.png](https://example.com/diagram.png) "
        "and ![Annual growth](https://example.com/growth.webp) "
        "and !<a href='https://example.com/rain.avif?w=400'>Spring showers</a> "
        "and &lt;img src='https://example.com/y.png' alt='Autumn leaves'&gt; "
        "and https://example.com/raw.jpg and notes.pdf today.</p>"
    )
    page2 = _make_page(
        pw_context,
        item_id="img-alt-inline",
        title="Summary Article",
        body=body2,
    )
    page2.click("#reader-listen-btn")
    page2.evaluate("window.__mockSpeech.fireEnd(0)")
    page2.wait_for_timeout(600)
    spoken2 = page2.evaluate("window.__mockSpeech.spoken")
    assert len(spoken2) == 2
    assert spoken2[0]["text"] == "Summary Article"
    body_text = spoken2[1]["text"]
    assert "A chart of monthly rainfall" in body_text
    assert "Annual growth" in body_text
    assert "Spring showers" in body_text
    assert "Autumn leaves" in body_text
    assert "Look at" in body_text
    assert "today." in body_text
    for forbidden in ("a.png", "diagram.png", "raw.jpg", "notes.pdf", "https://", "!["):
        assert forbidden not in body_text
    page2.close()

    # 3. Readable body under generic note label speaks body, never the label
    page3 = _make_page(
        pw_context,
        item_id="note-readable",
        title="Personal Knowledge Note",
        body="<p>Actual note content worth reading.</p>",
    )
    page3.click("#reader-listen-btn")
    spoken3 = page3.evaluate("window.__mockSpeech.spoken")
    assert len(spoken3) == 1
    assert spoken3[0]["text"] == "Actual note content worth reading."
    assert all("Personal Knowledge Note" not in s["text"] for s in spoken3)
    page3.close()

    # 4. Readable body under URL-only heading speaks body, never the URL
    page4 = _make_page(
        pw_context,
        item_id="url-heading-readable",
        title="https://example.com/article",
        body="<p>Readable body text.</p>",
    )
    page4.click("#reader-listen-btn")
    spoken4 = page4.evaluate("window.__mockSpeech.spoken")
    assert len(spoken4) == 1
    assert spoken4[0]["text"] == "Readable body text."
    page4.close()


def test_listen_imageonly_feedback_dismiss_button_and_autoclear(pw_context):
    """Verify feedback dismiss button (click + keyboard) and auto-clear timer."""
    page = _make_page(
        pw_context,
        item_id="feedback-dismiss",
        title="Personal Knowledge Note",
        body="<p>![](https://example.com/x.png)</p>",
        use_clock=True,
    )

    page.click("#reader-listen-btn")
    feedback = page.query_selector("#listen-feedback")
    dismiss_btn = page.query_selector("#listen-feedback-dismiss")
    assert feedback is not None and not feedback.is_hidden()
    assert dismiss_btn is not None and not dismiss_btn.is_hidden()
    assert dismiss_btn.get_attribute("aria-label") == "Dismiss"
    assert "Nothing to read aloud" in feedback.inner_text()

    # Click dismiss x button hides feedback
    page.click("#listen-feedback-dismiss")
    assert feedback.is_hidden()

    # Keyboard activation on dismiss button also hides feedback
    page.click("#reader-listen-btn")
    assert not feedback.is_hidden()
    page.focus("#listen-feedback-dismiss")
    page.keyboard.press("Enter")
    assert feedback.is_hidden()

    # Auto-clears after a few seconds
    page.click("#reader-listen-btn")
    assert not feedback.is_hidden()
    page.clock.run_for(3500)
    assert feedback.is_hidden()

    # Dismiss button also works on persistent blocked-autoplay message
    page_blocked = _make_page(
        pw_context,
        item_id="feedback-dismiss-persistent",
        title="Readable Article",
        body="<p>Body text.</p>",
    )
    page_blocked.click("#reader-listen-btn")
    page_blocked.evaluate("window.__mockSpeech.fireError(0, 'not-allowed')")
    page_blocked.wait_for_timeout(100)
    fb_persistent = page_blocked.query_selector("#listen-feedback")
    assert not fb_persistent.is_hidden()
    assert "Tap play to start" in fb_persistent.inner_text()
    page_blocked.click("#listen-feedback-dismiss")
    assert fb_persistent.is_hidden()
    page_blocked.close()


def test_listen_imageonly_autoplay_skips_with_from_context(pw_context):
    """Verify ?listen=1 on unreadable item skips using ?from= without marking read."""
    captured_next_urls = []
    read_calls = []

    page = pw_context.new_page()
    page.route(
        "**/*tailwindcss.com*",
        lambda r: r.fulfill(status=200, content_type="text/css", body=""),
    )
    page.route(
        "**/*unpkg.com*",
        lambda r: r.fulfill(status=200, content_type="application/javascript", body=""),
    )
    page.route(
        "https://testserver/items/img-skip-1/read",
        lambda r: (read_calls.append(r.method), r.fulfill(status=200, body="")),
    )

    def handle_next_unread(route):
        captured_next_urls.append(route.request.url)
        route.fulfill(
            status=200,
            content_type="application/json",
            body='{"next_item_id": "item-target-2"}',
        )

    page.route("https://testserver/items/img-skip-1/next-unread*", handle_next_unread)

    partial_html = jinja_env.get_template("partials/reader_listen.html").render(
        item={"id": "img-skip-1"}
    )
    target_html = jinja_env.get_template("partials/reader_listen.html").render(
        item={"id": "item-target-2"}
    )

    def handle_page(route):
        if "img-skip-1" in route.request.url:
            html = (
                "<!DOCTYPE html><html><head><title>Img</title></head><body>"
                f"<div id='toolbar'>{partial_html}</div>"
                "<header><h1>photo.png</h1></header>"
                "<div id='article-body'>"
                "<figure><img src='https://example.com/photo.png' alt=''></figure>"
                "</div></body></html>"
            )
            route.fulfill(status=200, content_type="text/html", body=html)
        elif "item-target-2" in route.request.url:
            html = (
                "<!DOCTYPE html><html><head><title>Target</title></head><body>"
                f"<div id='toolbar'>{target_html}</div>"
                "<header><h1>Readable Target</h1></header>"
                "<div id='article-body'><p>Target paragraph.</p></div>"
                "</body></html>"
            )
            route.fulfill(status=200, content_type="text/html", body=html)
        else:
            route.fulfill(status=200, content_type="text/html", body="<html></html>")

    page.route("https://testserver/items/*", handle_page)
    page.goto("https://testserver/items/img-skip-1?listen=1&from=%2F%3Ftag%3Dx")
    page.wait_for_url("**/items/item-target-2?listen=1", timeout=5000)

    assert len(captured_next_urls) == 1
    assert "from=%2F%3Ftag%3Dx" in captured_next_urls[0]
    assert read_calls == []
    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) >= 1
    assert spoken[0]["text"] == "Readable Target"


def test_listen_imageonly_autoplay_reads_custom_next_unread_url_at_hop_time(pw_context):
    """Verify data-next-unread-url set after partial is read at hop time."""
    captured_custom_urls = []
    read_calls = []

    page = pw_context.new_page()
    page.route(
        "**/*tailwindcss.com*",
        lambda r: r.fulfill(status=200, content_type="text/css", body=""),
    )
    page.route(
        "**/*unpkg.com*",
        lambda r: r.fulfill(status=200, content_type="application/javascript", body=""),
    )
    page.route(
        "https://testserver/items/img-custom/read",
        lambda r: (read_calls.append(r.method), r.fulfill(status=200, body="")),
    )
    page.route(
        "https://testserver/custom/next-unread*",
        lambda r: (
            captured_custom_urls.append(r.request.url),
            r.fulfill(
                status=200,
                content_type="application/json",
                body='{"next_item_id": "custom-target"}',
            ),
        ),
    )

    partial_html = jinja_env.get_template("partials/reader_listen.html").render(
        item={"id": "img-custom"}
    )

    def handle_page(route):
        if "img-custom" in route.request.url:
            html = (
                "<!DOCTYPE html><html><head><title>Custom</title></head><body>"
                f"<div id='toolbar'>{partial_html}</div>"
                "<script>"
                "document.getElementById('reader-listen-player')"
                ".dataset.nextUnreadUrl = '/custom/next-unread?tag=cloud';"
                "</script>"
                "<header><h1>Personal Knowledge Note</h1></header>"
                "<div id='article-body'>"
                "<p>![](https://example.com/only.png)</p>"
                "</div></body></html>"
            )
            route.fulfill(status=200, content_type="text/html", body=html)
        else:
            route.fulfill(status=200, content_type="text/html", body="<html></html>")

    page.route("https://testserver/items/*", handle_page)
    page.goto("https://testserver/items/img-custom?listen=1")
    page.wait_for_url("**/items/custom-target?listen=1", timeout=5000)

    assert captured_custom_urls == ["https://testserver/custom/next-unread?tag=cloud"]
    assert read_calls == []


def test_listen_imageonly_autoplay_no_next_item_and_skip_bound(pw_context):
    """Verify stopping when no next unread exists and bounding consecutive skips."""
    # Part A: No next unread item stops with feedback, no navigation, no mark-read
    read_calls = []
    next_calls = []
    page_a = pw_context.new_page()
    page_a.route(
        "**/*tailwindcss.com*",
        lambda r: r.fulfill(status=200, content_type="text/css", body=""),
    )
    page_a.route(
        "**/*unpkg.com*",
        lambda r: r.fulfill(status=200, content_type="application/javascript", body=""),
    )
    page_a.route(
        "https://testserver/items/img-last/read",
        lambda r: (read_calls.append(r.request.url), r.fulfill(status=200, body="")),
    )
    page_a.route(
        "https://testserver/items/img-last/next-unread*",
        lambda r: (
            next_calls.append(r.request.url),
            r.fulfill(
                status=200,
                content_type="application/json",
                body='{"next_item_id": null}',
            ),
        ),
    )
    partial_last = jinja_env.get_template("partials/reader_listen.html").render(
        item={"id": "img-last"}
    )
    page_a.route(
        "https://testserver/items/img-last*",
        lambda r: r.fulfill(
            status=200,
            content_type="text/html",
            body=(
                "<!DOCTYPE html><html><head><title>Last</title></head><body>"
                f"<div id='toolbar'>{partial_last}</div>"
                "<header><h1>Personal Knowledge Note</h1></header>"
                "<div id='article-body'><p>![](https://example.com/a.png)</p></div>"
                "</body></html>"
            ),
        ),
    )
    page_a.goto("https://testserver/items/img-last?listen=1")
    page_a.wait_for_selector("#listen-feedback:not(.hidden)", timeout=3000)

    assert "/items/img-last?listen=1" in page_a.url
    assert page_a.query_selector("#reader-listen-player").is_hidden()
    assert "Nothing to read aloud" in page_a.inner_text("#listen-feedback")
    assert len(next_calls) == 1
    assert read_calls == []
    assert page_a.evaluate("window.__mockSpeech.spoken") == []

    # Manual click on Listen button must NOT trigger another next-unread skip
    page_a.click("#reader-listen-btn")
    page_a.wait_for_timeout(150)
    assert len(next_calls) == 1
    page_a.close()

    # Part B: Consecutive skip bound stops an infinite chain of unreadable items
    chain_next_calls = []
    chain_read_calls = []
    page_b = pw_context.new_page()
    page_b.route(
        "**/*tailwindcss.com*",
        lambda r: r.fulfill(status=200, content_type="text/css", body=""),
    )
    page_b.route(
        "**/*unpkg.com*",
        lambda r: r.fulfill(status=200, content_type="application/javascript", body=""),
    )
    page_b.route(
        "https://testserver/items/*/read",
        lambda r: (
            chain_read_calls.append(r.request.url),
            r.fulfill(status=200, body=""),
        ),
    )

    def handle_chain_next(route):
        url = route.request.url
        chain_next_calls.append(url)
        item_part = url.split("/items/")[1].split("/next-unread")[0]
        idx = int(item_part.split("-")[1])
        route.fulfill(
            status=200,
            content_type="application/json",
            body=f'{{"next_item_id": "chain-{idx + 1}"}}',
        )

    def handle_chain_page(route):
        url = route.request.url
        item_part = url.split("/items/")[1].split("?")[0]
        partial_html = jinja_env.get_template("partials/reader_listen.html").render(
            item={"id": item_part}
        )
        html = (
            "<!DOCTYPE html><html><head><title>Chain</title></head><body>"
            f"<div id='toolbar'>{partial_html}</div>"
            "<header><h1>Personal Knowledge Note</h1></header>"
            "<div id='article-body'><p>![](https://example.com/x.png)</p></div>"
            "</body></html>"
        )
        route.fulfill(status=200, content_type="text/html", body=html)

    page_b.route("https://testserver/items/*/next-unread*", handle_chain_next)
    page_b.route("https://testserver/items/chain-*", handle_chain_page)

    page_b.goto("https://testserver/items/chain-0?listen=1")
    page_b.wait_for_selector("#listen-feedback:not(.hidden)", timeout=10000)

    assert (
        page_b.inner_text("#listen-feedback-text")
        == "Stopped: no readable items in the next 20"
    )
    assert page_b.query_selector("#reader-listen-player").is_hidden()
    assert len(chain_next_calls) == 20
    assert chain_read_calls == []
    assert page_b.evaluate("window.__mockSpeech.spoken") == []
    page_b.close()


def _setup_unreadable_listen_page(
    pw_context,
    *,
    item_id: str,
    route_id: str | None = None,
    next_item_id: str | None = None,
    seed_skip_count: str | None = None,
):
    """Set up an image-only page for skip-stop Playwright assertions."""
    effective_route_id = route_id or item_id
    read_calls = []
    next_calls = []
    page = pw_context.new_page()
    page.route(
        "**/*tailwindcss.com*",
        lambda r: r.fulfill(status=200, content_type="text/css", body=""),
    )
    page.route(
        "**/*unpkg.com*",
        lambda r: r.fulfill(status=200, content_type="application/javascript", body=""),
    )
    page.route(
        "https://testserver/items/*/read",
        lambda r: (read_calls.append(r.request.url), r.fulfill(status=200, body="")),
    )
    page.route(
        "https://testserver/items/*/next-unread*",
        lambda r: (
            next_calls.append(r.request.url),
            r.fulfill(
                status=200,
                content_type="application/json",
                body=(
                    f'{{"next_item_id": "{next_item_id}"}}'
                    if next_item_id
                    else '{"next_item_id": null}'
                ),
            ),
        ),
    )

    partial_html = jinja_env.get_template("partials/reader_listen.html").render(
        item={"id": item_id}
    )
    page.route(
        "https://testserver/blank",
        lambda r: r.fulfill(status=200, content_type="text/html", body="<html></html>"),
    )
    page.route(
        f"https://testserver/items/{effective_route_id}*",
        lambda r: r.fulfill(
            status=200,
            content_type="text/html",
            body=(
                "<!DOCTYPE html><html><head><title>Unreadable</title></head><body>"
                f"<div id='toolbar'>{partial_html}</div>"
                "<header><h1>Personal Knowledge Note</h1></header>"
                "<div id='article-body'>"
                "<p>![](https://example.com/only.png)</p>"
                "</div></body></html>"
            ),
        ),
    )

    if seed_skip_count is not None:
        page.goto("https://testserver/blank")
        page.evaluate(
            "(val) => sessionStorage.setItem('kfm_listen_skip_count', val)",
            seed_skip_count,
        )

    return page, read_calls, next_calls


def test_listen_skip_stop_toast_after_skip_bound(pw_context):
    """Verify auto-play stop toast at 20 consecutive unreadable skips."""
    page, read_calls, next_calls = _setup_unreadable_listen_page(
        pw_context,
        item_id="skip-bound-20",
        next_item_id="should-not-visit",
        seed_skip_count="20",
    )

    page.goto("https://testserver/items/skip-bound-20?listen=1")
    page.wait_for_selector("#listen-feedback:not(.hidden)", timeout=3000)

    assert "/items/skip-bound-20?listen=1" in page.url
    assert page.query_selector("#reader-listen-player").is_hidden()
    assert (
        page.inner_text("#listen-feedback-text")
        == "Stopped: no readable items in the next 20"
    )
    dismiss_btn = page.query_selector("#listen-feedback-dismiss")
    assert dismiss_btn is not None and not dismiss_btn.is_hidden()
    assert next_calls == []
    assert read_calls == []
    assert page.evaluate("window.__mockSpeech.spoken") == []
    assert page.evaluate("sessionStorage.getItem('kfm_listen_skip_count')") is None

    page.click("#listen-feedback-dismiss")
    assert page.query_selector("#listen-feedback").is_hidden()
    page.close()


def test_listen_skip_stop_below_bound_no_next_and_missing_item_id(pw_context):
    """Verify no-next-item below bound and missing itemId still show default toast."""
    # Below bound (19) with no next unread item -> "Nothing to read aloud"
    page_a, read_a, next_a = _setup_unreadable_listen_page(
        pw_context,
        item_id="skip-below-19",
        next_item_id=None,
        seed_skip_count="19",
    )
    page_a.goto("https://testserver/items/skip-below-19?listen=1")
    page_a.wait_for_selector("#listen-feedback:not(.hidden)", timeout=3000)

    assert "/items/skip-below-19?listen=1" in page_a.url
    assert page_a.inner_text("#listen-feedback-text") == "Nothing to read aloud"
    assert len(next_a) == 1
    assert read_a == []
    assert page_a.evaluate("sessionStorage.getItem('kfm_listen_skip_count')") is None
    page_a.close()

    # Missing itemId even with skip count at 20 -> "Nothing to read aloud"
    page_b, read_b, next_b = _setup_unreadable_listen_page(
        pw_context,
        item_id="",
        route_id="missing-id",
        next_item_id="should-not-visit",
        seed_skip_count="20",
    )
    page_b.goto("https://testserver/items/missing-id?listen=1")
    page_b.wait_for_selector("#listen-feedback:not(.hidden)", timeout=3000)

    assert "/items/missing-id?listen=1" in page_b.url
    assert page_b.inner_text("#listen-feedback-text") == "Nothing to read aloud"
    assert next_b == []
    assert read_b == []
    assert page_b.evaluate("sessionStorage.getItem('kfm_listen_skip_count')") is None
    page_b.close()


def test_listen_728_titled_image_only_note_alt_text_gives_toast_and_stays_unread(
    pw_context,
):
    """Verify titled image-only note with alt text shows toast and never speaks."""
    cases = [
        '<p><img src="https://placekitten.com/200/200" alt="cat"></p>',
        '<p>!<a href="https://placekitten.com/200/200">cat</a></p>',
        "<p>![cat](https://placekitten.com/200/200)</p>",
        (
            "<h1>QA image only</h1>"
            '<p>!<a href="https://placekitten.com/200/200">cat</a></p>'
        ),
    ]
    for idx, body in enumerate(cases):
        page = _make_page(
            pw_context,
            item_id=f"img-728-{idx}",
            title="QA image only",
            body=body,
        )
        page.route(
            "**/*placekitten.com*",
            lambda r: r.fulfill(status=200, content_type="image/png", body=b""),
        )
        requests = []
        page.on("request", lambda r: requests.append((r.method, r.url)))

        page.click("#reader-listen-btn")
        page.wait_for_timeout(100)

        assert page.query_selector("#reader-listen-player").is_hidden()
        feedback = page.query_selector("#listen-feedback")
        assert feedback is not None and not feedback.is_hidden()
        assert "Nothing to read aloud" in feedback.inner_text()
        assert page.evaluate("window.__mockSpeech.spoken") == []
        for _, r_url in requests:
            assert "/read" not in r_url
            assert "/next-unread" not in r_url
        page.close()


def test_listen_728_alt_text_image_with_real_text_speaks_alt_text(pw_context):
    """Verify alt text speaks when body also has real text, preserving exclamations."""
    # Case A: real sentence and image in the same paragraph (with non-ext href)
    body_same = (
        '<p>Look at !<a href="https://placekitten.com/200/200">cat</a> '
        'and Hello! <a href="https://example.com/post">Read more</a>.</p>'
    )
    page_a = _make_page(
        pw_context,
        item_id="img-728-same",
        title="Note With Cat",
        body=body_same,
    )
    page_a.route(
        "**/*placekitten.com*",
        lambda r: r.fulfill(status=200, content_type="image/png", body=b""),
    )
    page_a.click("#reader-listen-btn")
    page_a.evaluate("window.__mockSpeech.fireEnd(0)")
    page_a.wait_for_timeout(600)

    assert not page_a.query_selector("#reader-listen-player").is_hidden()
    spoken_a = page_a.evaluate("window.__mockSpeech.spoken")
    assert len(spoken_a) == 2
    assert spoken_a[0]["text"] == "Note With Cat"
    body_text_a = spoken_a[1]["text"]
    assert "Look at cat" in body_text_a
    assert "Hello! Read more." in body_text_a
    for forbidden in ("https://", "placekitten.com", "![", "at !"):
        assert forbidden not in body_text_a
    page_a.close()

    # Case B: real sentence in one paragraph, image with alt in a separate paragraph
    body_sep = (
        "<p>Here is a short note.</p>"
        '<p><img src="https://placekitten.com/200/200" alt="cat"></p>'
    )
    page_b = _make_page(
        pw_context,
        item_id="img-728-sep",
        title="Separate Photo Note",
        body=body_sep,
    )
    page_b.route(
        "**/*placekitten.com*",
        lambda r: r.fulfill(status=200, content_type="image/png", body=b""),
    )
    page_b.click("#reader-listen-btn")
    page_b.evaluate("window.__mockSpeech.fireEnd(0)")
    page_b.wait_for_timeout(600)
    page_b.evaluate("window.__mockSpeech.fireEnd(1)")
    page_b.wait_for_timeout(100)

    assert not page_b.query_selector("#reader-listen-player").is_hidden()
    spoken_b = page_b.evaluate("window.__mockSpeech.spoken")
    assert [u["text"] for u in spoken_b] == [
        "Separate Photo Note",
        "Here is a short note.",
        "cat",
    ]
    for item in spoken_b:
        for forbidden in ("https://", "placekitten.com", "!", "!["):
            assert forbidden not in item["text"]
    page_b.close()


def test_listen_728_autoplay_skips_titled_image_only_note(pw_context):
    """Verify auto-play hops past a titled image-only note without marking it read."""
    read_calls = []
    next_calls = []

    page = pw_context.new_page()
    page.route(
        "**/*tailwindcss.com*",
        lambda r: r.fulfill(status=200, content_type="text/css", body=""),
    )
    page.route(
        "**/*unpkg.com*",
        lambda r: r.fulfill(status=200, content_type="application/javascript", body=""),
    )
    page.route(
        "**/*placekitten.com*",
        lambda r: r.fulfill(status=200, content_type="image/png", body=b""),
    )
    page.route(
        "https://testserver/items/*/read",
        lambda r: (read_calls.append(r.request.url), r.fulfill(status=200, body="")),
    )

    def handle_next_unread(route):
        url = route.request.url
        next_calls.append(url)
        if "/items/note-start-1/" in url:
            next_id = "note-img-only-2"
        elif "/items/note-img-only-2/" in url:
            next_id = "note-end-3"
        else:
            next_id = None
        body = (
            f'{{"next_item_id": "{next_id}"}}' if next_id else '{"next_item_id": null}'
        )
        route.fulfill(status=200, content_type="application/json", body=body)

    page.route("https://testserver/items/*/next-unread*", handle_next_unread)

    def handle_page(route):
        url = route.request.url
        if "note-start-1" in url:
            item_id = "note-start-1"
            title = "Start Readable Note"
            body = "<p>Opening note paragraph.</p>"
        elif "note-img-only-2" in url:
            item_id = "note-img-only-2"
            title = "QA image only"
            body = '<p>!<a href="https://placekitten.com/200/200">cat</a></p>'
        elif "note-end-3" in url:
            item_id = "note-end-3"
            title = "Final Readable Note"
            body = "<p>Final note paragraph.</p>"
        else:
            route.fulfill(status=200, content_type="text/html", body="<html></html>")
            return
        partial_html = jinja_env.get_template("partials/reader_listen.html").render(
            item={"id": item_id}
        )
        html = (
            "<!DOCTYPE html><html><head><title>Reader</title></head><body>"
            f"<div id='toolbar'>{partial_html}</div>"
            f"<header><h1>{title}</h1></header>"
            f"<div id='article-body'>{body}</div>"
            "</body></html>"
        )
        route.fulfill(status=200, content_type="text/html", body=html)

    page.route("https://testserver/items/*", handle_page)

    page.goto("https://testserver/items/note-start-1")
    page.click("#reader-listen-btn")
    page.check("#listen-auto-play-next")
    page.check("#listen-mark-read")

    page.evaluate("window.__mockSpeech.fireEnd(0)")
    page.wait_for_timeout(600)
    page.evaluate("window.__mockSpeech.fireEnd(1)")

    page.wait_for_url("**/items/note-end-3?listen=1", timeout=5000)

    assert len(next_calls) == 2
    assert any("/items/note-start-1/next-unread" in u for u in next_calls)
    assert any("/items/note-img-only-2/next-unread" in u for u in next_calls)
    assert all("/items/note-img-only-2/read" not in u for u in read_calls)
    assert any("/items/note-start-1/read" in u for u in read_calls)

    spoken = page.evaluate("window.__mockSpeech.spoken")
    assert len(spoken) >= 1
    assert spoken[0]["text"] == "Final Readable Note"
    assert all(
        "QA image only" not in s["text"] and "cat" not in s["text"] for s in spoken
    )
    page.close()
