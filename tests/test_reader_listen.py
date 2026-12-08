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
