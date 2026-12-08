# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from keepfor.app import app
from keepfor.auth.service import login_user, register_user

REPO = Path(__file__).resolve().parent.parent
SAVE_POPUP_HTML = REPO / "templates" / "save_popup.html"
BASE_HTML = REPO / "templates" / "base.html"


class MockEnv:
    QUEUE = True


@pytest.fixture
def client(db, monkeypatch):
    monkeypatch.setattr("keepfor.deps.get_db", lambda request: db)
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: MockEnv())
    return TestClient(app)


def test_save_popup_template_offline_queue_contract():
    content = SAVE_POPUP_HTML.read_text()
    # Must use localStorage for offline queueing
    assert "kfm_offline_queue" in content, (
        "save_popup.html missing kfm_offline_queue storage"
    )
    # Must provide clear queued feedback
    assert "queued offline" in content.lower()
    # Must provide a cancel mechanism for pending saves
    assert "cancel" in content.lower()
    # Must listen for online event to retry
    assert "online" in content
    # Offline queue should store in localStorage
    assert "localStorage" in content


def test_base_template_offline_sync_contract():
    content = BASE_HTML.read_text()
    # Base layout must check and sync pending offline saves
    assert "kfm_offline_queue" in content, (
        "base.html missing kfm_offline_queue sync logic"
    )
    assert "online" in content


@pytest.mark.asyncio
async def test_save_popup_and_share_render_offline_queue(client, db):
    await register_user(
        db, "tester@test.local", "secretpass123", allow_public_signups=False
    )
    _, session_id = await login_user(db, "tester@test.local", "secretpass123")
    client.cookies.set("kfm_session", session_id)

    resp = client.get(
        "/save-popup", params={"url": "https://example.com/test", "title": "Test Title"}
    )
    assert resp.status_code == 200
    assert "kfm_offline_queue" in resp.text

    share_resp = client.get(
        "/share", params={"url": "https://example.com/shared", "title": "Shared Title"}
    )
    assert share_resp.status_code == 200
    assert "kfm_offline_queue" in share_resp.text
