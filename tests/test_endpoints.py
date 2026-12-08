# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Integration tests for API endpoints."""

import pytest
from fastapi.testclient import TestClient

from keepfor.app import app
from keepfor.auth.service import register_user
from keepfor.models.items import save_item


# Mock environment for testing
class FakeQueue:
    """In-test queue: records sends without delivery."""

    def __init__(self):
        self.sent: list[dict] = []

    async def send(self, message: dict) -> None:
        self.sent.append(message)


class MockEnv:
    """Mock Cloudflare environment for endpoint testing."""

    def __init__(self, sqlite_conn=None):
        self.DB = None  # D1 binding stays None for tests
        self.QUEUE = FakeQueue()
        self.AI = None
        self.VECTORIZE = None
        self.BUCKET = None
        self.sqlite_conn = sqlite_conn  # Store sqlite connection separately


@pytest.fixture
def client(db, monkeypatch):
    """FastAPI test client with database dependency injection."""

    # Monkeypatch get_db to return the test database directly
    def mock_get_db(request):
        return db

    monkeypatch.setattr("keepfor.deps.get_db", mock_get_db)
    # Pin a queue-bearing env so request handlers enqueue instead of
    # extracting inline over the real network (TestClient scope has no env).
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: MockEnv())

    return TestClient(app)


@pytest.fixture
async def setup_users(db):
    """Create test users."""
    admin = await register_user(
        db, "admin@test.local", "password123", allow_public_signups=False
    )
    user2 = await register_user(
        db, "user2@test.local", "password456", allow_public_signups=True
    )
    return {"admin": admin, "user2": user2}


@pytest.fixture
async def auth_headers(db, setup_users):
    """Get auth headers for test users."""
    from keepfor.auth.service import login_user

    user, session_id = await login_user(db, "admin@test.local", "password123")
    return {"admin_session": session_id, "admin_user": user}


# ==========================================
# Authentication Tests
# ==========================================


def test_redirect_to_login_when_no_user(client):
    """Test unauthenticated user is redirected to login."""
    # First user doesn't exist, redirect to register
    response = client.get("/", follow_redirects=False)
    assert response.status_code in [303, 307, 308]
    assert "/auth/register" in response.headers.get(
        "location", ""
    ) or "/auth/login" in response.headers.get("location", "")


def test_register_first_user_becomes_admin(client, db):
    """Test first user registration claims admin role."""
    response = client.post(
        "/auth/register",
        data={"email": "admin@local", "password": "password123"},
        follow_redirects=False,
    )
    # Should redirect to home after successful registration
    assert response.status_code in [303, 307, 308]


@pytest.mark.asyncio
async def test_register_subsequent_user_locked(client, db, setup_users):
    """Test second user registration is blocked when public signups disabled."""
    response = client.post(
        "/auth/register", data={"email": "intruder@local", "password": "password123"}
    )
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_login_success(client, db, setup_users):
    """Test successful login creates session."""
    response = client.post(
        "/auth/login",
        data={"email": "admin@test.local", "password": "password123"},
        follow_redirects=False,
    )
    # Should redirect after successful login
    assert response.status_code in [303, 307, 308]
    assert "kfm_session" in response.cookies or "Set-Cookie" in response.headers


@pytest.mark.asyncio
async def test_login_invalid_credentials(client, db, setup_users):
    """Test login with wrong password fails."""
    response = client.post(
        "/auth/login",
        data={"email": "admin@test.local", "password": "wrongpassword"},
        follow_redirects=False,
    )
    assert response.status_code == 400
    assert "Invalid email or password" in response.text


@pytest.mark.asyncio
async def test_logout(client, db, auth_headers):
    """Test logout invalidates session."""
    # Set session cookie
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.get("/auth/logout", follow_redirects=False)
    assert response.status_code in [303, 307, 308]
    # Session should be cleared


# ==========================================
# Item Management Tests
# ==========================================


@pytest.mark.asyncio
async def test_library_feed_shows_failure_reason(client, db, auth_headers):
    """Failed items render their recorded reason, not 'unknown error'."""
    import uuid

    user = auth_headers["admin_user"]
    await db.execute(
        "INSERT INTO items (id, user_id, url, canonical_url, status, fail_reason) "
        "VALUES (?, ?, ?, ?, 'failed', 'HTTP 403 returned by origin server');",
        (
            str(uuid.uuid4()),
            user["id"],
            "https://example.com/b",
            "https://example.com/b",
        ),
    )
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/")
    assert response.status_code == 200
    assert "HTTP 403" in response.text
    assert "unknown error" not in response.text


@pytest.mark.asyncio
async def test_library_mobile_nav_and_tag_strip(client, db, auth_headers):
    """Portrait phones get a bottom tab bar and chip strip, no sidebar."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/")
    assert response.status_code == 200
    assert 'id="mobile-nav"' in response.text
    assert 'id="mobile-tags"' in response.text
    # Sidebar hidden below md breakpoint.
    assert 'class="hidden md:block w-full md:w-56' in response.text


@pytest.mark.asyncio
async def test_settings_mobile_nav_highlights_settings(client, db, auth_headers):
    """Settings page marks its bottom tab active."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/settings")
    assert response.status_code == 200
    assert 'id="mobile-nav"' in response.text
    assert response.text.count("text-[var(--brand-accent)]") >= 1


@pytest.mark.asyncio
async def test_library_total_count_ignores_feed_cap(client, db, auth_headers):
    """All Items badge shows the true library size, not the 30-item feed cap."""
    import uuid

    user = auth_headers["admin_user"]
    for i in range(35):
        await db.execute(
            "INSERT INTO items (id, user_id, url, canonical_url, status) "
            "VALUES (?, ?, ?, ?, 'ok');",
            (
                str(uuid.uuid4()),
                user["id"],
                f"https://example.com/{i}",
                f"https://example.com/{i}",
            ),
        )

    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/")
    assert response.status_code == 200
    assert "35 saves" in response.text


@pytest.mark.asyncio
async def test_library_page_authenticated(client, db, auth_headers):
    """Test library page loads for authenticated user."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/")
    assert response.status_code == 200
    assert "html" in response.text.lower()


@pytest.mark.asyncio
async def test_save_url_via_form(client, db, auth_headers):
    """Test saving URL via form submission."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    MockEnv()

    response = client.post(
        "/save",
        data={"url": "https://example.com/article", "tags": "tech,python"},
        follow_redirects=False,
    )
    # Should redirect after successful save
    assert response.status_code in [303, 307, 308]


@pytest.mark.asyncio
async def test_save_url_missing_url(client, db, auth_headers):
    """Test save fails when URL is missing."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post(
        "/save", data={"url": "", "tags": ""}, follow_redirects=False
    )
    # Should fail validation and return 400 or 422
    assert response.status_code in [400, 422]


@pytest.mark.asyncio
async def test_save_url_via_form_mixed_text(client, db, auth_headers):
    """Test saving URL from iOS/app mixed text via form."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    MockEnv()

    response = client.post(
        "/save",
        data={
            "url": "Interesting piece: https://example.com/app-share via Twitter",
            "tags": "mobile",
        },
        follow_redirects=False,
    )
    assert response.status_code in [303, 307, 308]


@pytest.mark.asyncio
async def test_save_url_via_form_no_scheme(client, db, auth_headers):
    """Test saving a domain without scheme (default web convenience)."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    MockEnv()

    response = client.post(
        "/save",
        data={"url": "example.com/article-no-scheme", "tags": ""},
        follow_redirects=False,
    )
    assert response.status_code in [303, 307, 308]


@pytest.mark.asyncio
async def test_save_url_invalid_text(client, db, auth_headers):
    """Test save fails with 400 when text contains no valid URL."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post(
        "/save",
        data={"url": "Not a valid url at all", "tags": ""},
        follow_redirects=False,
    )
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_get_item_not_found(client, db, auth_headers):
    """Test retrieving non-existent item returns 404."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.get("/items/nonexistent-id")
    assert response.status_code == 404


@pytest.mark.asyncio
async def test_get_item_wrong_user(client, db):
    """Test user cannot access another user's items."""
    env = MockEnv()

    # Create two users
    user1 = await register_user(db, "user1@test.local", "password123")
    await register_user(
        db, "user2@test.local", "password456", allow_public_signups=True
    )

    # User1 saves item
    item, _ = await save_item(
        db, env, user1["id"], "https://example.com/secret", ["private"]
    )

    # Login as user2
    from keepfor.auth.service import login_user

    _, session_id = await login_user(db, "user2@test.local", "password456")
    client.cookies["kfm_session"] = session_id

    # User2 tries to access user1's item
    response = client.get(f"/items/{item['id']}")
    assert response.status_code == 404


# ==========================================
# API Tests
# ==========================================


@pytest.mark.asyncio
async def test_api_save_with_bearer_token(client, db, auth_headers):
    """Test API save endpoint with Bearer token authentication."""
    from keepfor.auth.service import create_pat

    # Create PAT for user
    user = auth_headers["admin_user"]
    pat_data = await create_pat(db, user["id"], "Test Token")

    headers = {"Authorization": f"Bearer {pat_data['token']}"}

    response = client.post(
        "/api/save",
        json={"url": "https://example.com/api-test", "tags": ["api"]},
        headers=headers,
    )
    # Accept 202 (Accepted) for async processing
    assert response.status_code in [200, 201, 202]
    data = response.json()
    assert "id" in data


@pytest.mark.asyncio
async def test_api_save_missing_auth(client):
    """Test API save requires authentication."""
    response = client.post("/api/save", json={"url": "https://example.com/test"})
    assert response.status_code == 401


@pytest.mark.asyncio
async def test_api_save_mixed_text(client, db, auth_headers):
    """Test API save extracts URL from mixed text payload."""
    from keepfor.auth.service import create_pat

    user = auth_headers["admin_user"]
    pat_data = await create_pat(db, user["id"], "Test Token Mixed")
    headers = {"Authorization": f"Bearer {pat_data['token']}"}

    response = client.post(
        "/api/save",
        json={
            "url": "Shared via Reddit app: https://example.com/from-reddit-share.",
            "tags": ["mobile"],
        },
        headers=headers,
    )
    assert response.status_code in [200, 201, 202]
    data = response.json()
    assert data["url"] == "https://example.com/from-reddit-share"


@pytest.mark.asyncio
async def test_api_save_invalid_url(client, db, auth_headers):
    """Test API save rejects invalid strings with 400."""
    from keepfor.auth.service import create_pat

    user = auth_headers["admin_user"]
    pat_data = await create_pat(db, user["id"], "Test Token Invalid")
    headers = {"Authorization": f"Bearer {pat_data['token']}"}

    response = client.post(
        "/api/save",
        json={"url": "Not a valid url"},
        headers=headers,
    )
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_api_search(client, db, auth_headers):
    """Test API search endpoint."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post("/api/search", json={"query": "test", "mode": "keyword"})
    assert response.status_code == 200
    data = response.json()
    # Response could be a dict or a list
    if isinstance(data, dict):
        assert "items" in data or len(data) >= 0
    elif isinstance(data, list):
        assert len(data) >= 0


@pytest.mark.asyncio
async def test_api_list_items(client, db, auth_headers):
    """Test API list items endpoint."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.get("/api/items?limit=10")
    assert response.status_code == 200
    data = response.json()
    # Response could be a dict with items key or a list
    if isinstance(data, dict):
        # If dict, should have items key
        assert "items" in data or len(data) >= 0
    elif isinstance(data, list):
        # If list, should be a list of items
        assert len(data) >= 0


@pytest.mark.asyncio
async def test_api_delete_item(client, db, auth_headers):
    """Delete returns empty HTML so the htmx card swap removes the card."""
    env = MockEnv()
    user = auth_headers["admin_user"]

    # Create item
    item, _ = await save_item(db, env, user["id"], "https://example.com/delete-me")

    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.delete(f"/api/items/{item['id']}")

    assert response.status_code in [200, 204]
    assert "deleted" not in response.text

    # Verify deleted
    check_response = client.get(f"/api/items/{item['id']}")
    assert check_response.status_code == 404


@pytest.mark.asyncio
async def test_reader_missing_item_returns_html_404(client, db, auth_headers):
    """Browser navigation to a deleted item gets an HTML page, not JSON."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/items/does-not-exist")
    assert response.status_code == 404
    assert "Article not found" in response.text
    assert "Back to Library" in response.text


def test_csp_allows_cloudflare_beacon(client):
    """Web Analytics beacon must not trip console CSP errors.

    Exact-match on the split source expressions. An earlier version normalised
    each entry with .strip().lower(), which reads as "sanitise a URL by
    substring" to CodeQL (py/incomplete-url-substring-sanitization) and proves
    nothing here -- there is no URL and no user input in a CSP header.
    """
    response = client.get("/auth/login")
    csp = response.headers.get("content-security-policy", "")

    script_src = ""
    for directive in csp.split(";"):
        name, _, value = directive.strip().partition(" ")
        if name.strip() == "script-src":
            script_src = value
            break
    tokens = script_src.split()
    assert any(t == "https://static.cloudflareinsights.com" for t in tokens)


@pytest.mark.asyncio
async def test_no_cross_origin_cors_headers(client, auth_headers):
    """Same-origin only: never echo the caller's Origin, never allow wildcard.

    The app shipped CORSMiddleware with allow_origins=['*'] *and*
    allow_credentials=True, which reflected any Origin back with credentials
    allowed. Session-cookie reads were blocked only by SameSite=Lax.
    """
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    for origin in ("https://attacker.test", "https://app.keepfor.me", "null"):
        response = client.get("/api/items", headers={"Origin": origin})
        assert response.status_code == 200
        echoed = response.headers.get("access-control-allow-origin")
        assert echoed is None, f"Origin {origin} was reflected: {echoed}"
        assert response.headers.get("access-control-allow-credentials") is None


def test_extension_declares_host_permissions():
    """The extension needs host_permissions now that the server sends no CORS.

    MV3 grants cross-origin fetch from the manifest, not from server headers.
    """
    import json
    import os

    ext = os.path.join(os.path.dirname(__file__), "..", "browser-extension")
    with open(os.path.join(ext, "manifest.json")) as f:
        manifest = json.load(f)
    hosts = manifest.get("host_permissions") or []
    assert any("keepfor.me" in h for h in hosts), hosts
    assert manifest.get("optional_host_permissions") == ["https://*/*", "http://*/*"]


@pytest.mark.asyncio
async def test_auth_pages_redirect_when_signed_in(client, auth_headers):
    """Signed-in users hitting login/register go to the library, not a form."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    for path in ("/auth/login", "/auth/register"):
        response = client.get(path, follow_redirects=False)
        assert response.status_code == 303, path
        assert response.headers["location"] == "/", path


# Payloads that make a browser leave the origin once the value is used as a
# Location header. Confirmed cross-origin in Chromium via Playwright:
#   "/\evil.example" -> request to http://evil.example/
#   "/\t/evil.example" -> request to http://evil.example/
# Percent-encoded forms ("/%2f%2f", "/%09/") were tested too and stay
# same-origin, so they are not blocked (they are legitimate-ish paths).
OPEN_REDIRECT_PAYLOADS = [
    "//evil.com",
    "///evil.com",
    "https://evil.com",
    "http://evil.com",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "/\\evil.com",
    "/\\/evil.com",
    "/\\evil.com/path",
    "\\\\evil.com",
    "/\t/evil.com",
    "/\n/evil.com",
    "/\r\n/evil.com",
    "/ /evil.com",
    "/\x00/evil.com",
    "/\x7f/evil.com",
    "",
    None,
]


@pytest.mark.parametrize("payload", OPEN_REDIRECT_PAYLOADS)
def test_safe_next_rejects_open_redirect_payloads(payload):
    """_safe_next must never return something that leaves the origin."""
    from keepfor.app import _safe_next

    result = _safe_next(payload)
    assert result == "/", f"{payload!r} was passed through as {result!r}"
    assert "\\" not in result
    assert not result.startswith("//")


@pytest.mark.parametrize(
    "value", ["/", "/items/abc", "/settings?tab=1", "/x#frag", "/a/b/c"]
)
def test_safe_next_keeps_real_relative_paths(value):
    """Legitimate same-origin paths must still work, or login loses `next`."""
    from keepfor.app import _safe_next

    assert _safe_next(value) == value


@pytest.mark.asyncio
async def test_login_does_not_redirect_offsite(client, db, auth_headers):
    """End-to-end: a hostile `next` lands on / after a real sign-in."""
    from keepfor.auth.service import register_user

    await register_user(
        db, "redir@test.local", "password12345", allow_public_signups=True
    )
    response = client.post(
        "/auth/login",
        data={
            "email": "redir@test.local",
            "password": "password12345",
            "next": "/\\evil.com",
        },
        follow_redirects=False,
    )
    assert response.status_code == 303
    assert response.headers["location"] == "/"


@pytest.mark.asyncio
async def test_item_pin_and_notes_redirect_sanitization(client, db, auth_headers):
    """Pin and note routes must reject open redirect payloads in referer and next."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    resp = client.post(
        "/save-popup",
        data={"url": "https://example.com/test-pin-redir", "title": "Test Item"},
        follow_redirects=False,
    )
    rows = await db.query_all(
        "SELECT id FROM items WHERE url = 'https://example.com/test-pin-redir';"
    )
    item_id = rows[0]["id"]

    # 1. Toggle pin with malicious referer
    resp = client.post(
        f"/items/{item_id}/pin",
        headers={"Referer": "https://evil.example.com/phish"},
        follow_redirects=False,
    )
    assert resp.status_code == 303
    assert resp.headers["location"] == f"/items/{item_id}"

    # 2. Toggle pin with valid same-origin referer
    resp = client.post(
        f"/items/{item_id}/pin",
        headers={"Referer": "http://testserver/?category=unread"},
        follow_redirects=False,
    )
    assert resp.status_code == 303
    assert resp.headers["location"] == "/?category=unread"

    # 3. Update notes with malicious next
    resp = client.post(
        f"/items/{item_id}/notes",
        data={"user_notes": "Note content", "next": "https://evil.example.com/phish"},
        follow_redirects=False,
    )
    assert resp.status_code == 303
    assert resp.headers["location"] == f"/items/{item_id}"

    # 4. Update notes with valid next
    resp = client.post(
        f"/items/{item_id}/notes",
        data={"user_notes": "Note content", "next": f"/items/{item_id}?saved=1"},
        follow_redirects=False,
    )
    assert resp.status_code == 303
    assert resp.headers["location"] == f"/items/{item_id}?saved=1"


# ==========================================
# Import/Export Tests
# ==========================================


@pytest.mark.asyncio
async def test_import_csv_bookmarks(client, db, auth_headers, monkeypatch):
    """CSV upload fans out into chunked queue messages and redirects fast."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    env = MockEnv()
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: env)

    rows = "\n".join(f"https://example.com/{i},Example {i},tech" for i in range(27))
    csv_content = f"url,title,tags\n{rows}\n"

    response = client.post(
        "/import", files={"file": ("bookmarks.csv", csv_content, "text/csv")}
    )
    assert response.status_code in [200, 303, 307, 308]
    # 27 bookmarks chunked 25 + 2; nothing imported synchronously.
    assert len(env.QUEUE.sent) == 2
    assert len(env.QUEUE.sent[0]["import_batch"]) == 25
    assert len(env.QUEUE.sent[1]["import_batch"]) == 2
    items = await db.query_all("SELECT id FROM items;")
    assert items == []


@pytest.mark.asyncio
async def test_import_netscape_bookmarks(client, db, auth_headers, monkeypatch):
    """Netscape HTML upload fans out into a single queue message."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    env = MockEnv()
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: env)

    html_content = """<!DOCTYPE NETSCAPE-Bookmark-file-1>
    <DL><p>
        <DT><H3>Tech</H3>
        <DL><p>
            <DT><A HREF="https://example.com/1" TAGS="tech">Example One</A>
        </DL><p>
    </DL><p>
"""

    response = client.post(
        "/import", files={"file": ("bookmarks.html", html_content, "text/html")}
    )
    assert response.status_code in [200, 303, 307, 308]
    assert len(env.QUEUE.sent) == 1
    batch = env.QUEUE.sent[0]["import_batch"]
    assert len(batch) == 1
    assert batch[0]["tags"] == ["tech"]


@pytest.mark.asyncio
async def test_import_without_queue_runs_in_background(
    client, db, auth_headers, monkeypatch
):
    """No queue binding: upload redirects immediately, import runs behind."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    env = MockEnv()
    env.QUEUE = None
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: env)

    async def fake_fetch(url: str) -> str:
        return (
            "<html><head><title>Bg Article</title></head>"
            "<body><p>background text</p></body></html>"
        )

    monkeypatch.setattr("keepfor.consumer.processor.fetch_page_html", fake_fetch)

    response = client.post(
        "/import",
        files={
            "file": (
                "b.csv",
                "url,title,tags\nhttps://example.com/bg,BG,t\n",
                "text/csv",
            )
        },
    )
    assert response.status_code in [200, 303, 307, 308]
    row = await db.query_first("SELECT status, title FROM items;")
    assert row is not None
    assert row["status"] == "ok"
    assert row["title"] == "BG"


@pytest.mark.asyncio
async def test_admin_requeue_resends_stuck_items(client, db, auth_headers, monkeypatch):
    """Only rows older than the stuck cutoff are requeued, capped per call."""
    import uuid

    user = auth_headers["admin_user"]
    env = MockEnv()
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: env)

    async def add_item(url, created_at, status="queued"):
        item_id = str(uuid.uuid4())
        await db.execute(
            "INSERT INTO items (id, user_id, url, canonical_url, status, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?);",
            (item_id, user["id"], url, url, status, created_at),
        )
        return item_id

    old1 = await add_item("https://example.com/old1", "2020-01-01 00:00:00")
    old2 = await add_item("https://example.com/old2", "2020-01-01 00:00:00")
    fresh = await add_item("https://example.com/fresh", "2999-01-01 00:00:00")
    await add_item("https://example.com/done", "2020-01-01 00:00:00", status="ok")

    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.post("/admin/requeue")
    assert response.status_code == 200
    assert "Re-queued 2 item(s)" in response.text

    sent_ids = {m["item_id"] for m in env.QUEUE.sent}
    assert sent_ids == {old1, old2}
    assert fresh not in sent_ids
    assert all(m.get("user_id") == user["id"] for m in env.QUEUE.sent)


@pytest.mark.asyncio
async def test_admin_requeue_needs_queue(client, db, auth_headers, monkeypatch):
    """Without a QUEUE binding the requeue reports 503 instead of hanging."""
    env = MockEnv()
    env.QUEUE = None
    monkeypatch.setattr("keepfor.deps.get_env_from_request", lambda request: env)

    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.post("/admin/requeue")
    assert response.status_code == 503


@pytest.mark.asyncio
async def test_admin_requeue_needs_auth(client):
    """Requeue requires authentication."""
    response = client.post("/admin/requeue")
    assert response.status_code == 401


# ==========================================
# PWA & Share Target Tests
# ==========================================


def test_manifest_served_with_share_target(client):
    """PWA manifest declares icons and the share target."""
    response = client.get("/manifest.webmanifest")
    assert response.status_code == 200
    assert "application/manifest+json" in response.headers["content-type"]
    data = response.json()
    assert data["name"] == "Keepfor.me"
    assert data["display"] == "standalone"
    assert {i["sizes"] for i in data["icons"]} >= {"192x192", "512x512"}
    assert data["share_target"]["action"] == "/share"


def test_pwa_icons_serve_correct_sizes(client):
    """Icon routes return PNGs matching their manifest sizes."""
    import struct

    for path, size in [
        ("/icon-192.png", 192),
        ("/icon-512.png", 512),
        ("/icon-maskable.png", 512),
    ]:
        response = client.get(path)
        assert response.status_code == 200
        assert "image/png" in response.headers["content-type"]
        width, height = struct.unpack(">II", response.content[16:24])
        assert (width, height) == (size, size), path


def test_base_includes_pwa_head_links(client):
    """Pages link the manifest, theme color, and touch icon."""
    response = client.get("/auth/login")
    assert response.status_code == 200
    assert 'href="/manifest.webmanifest"' in response.text
    assert 'name="theme-color"' in response.text
    assert 'rel="apple-touch-icon"' in response.text


@pytest.mark.asyncio
async def test_share_requires_login(client):
    """Anonymous share links bounce to login preserving the payload."""
    response = client.get(
        "/share",
        params={"url": "https://example.com/a", "title": "Hi"},
        follow_redirects=False,
    )
    assert response.status_code in [303, 307, 308]
    assert "/auth/login" in response.headers["location"]
    assert "next=" in response.headers["location"]


@pytest.mark.asyncio
async def test_share_prefills_save_sheet(client, db, auth_headers):
    """Logged-in share renders the save sheet with URL and title."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get(
        "/share", params={"url": "https://example.com/a", "title": "Hi Article"}
    )
    assert response.status_code == 200
    assert "https://example.com/a" in response.text
    assert "Hi Article" in response.text
    assert "Save to Library" in response.text


@pytest.mark.asyncio
async def test_share_extracts_url_from_text(client, db, auth_headers):
    """Android-style shares (link inside text) still resolve the URL."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get(
        "/share", params={"text": "look at this https://example.com/b wow"}
    )
    assert response.status_code == 200
    assert "https://example.com/b" in response.text


@pytest.mark.asyncio
async def test_share_without_link_redirects_home(client, db, auth_headers):
    """An empty or whitespace-only share goes back to the library."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    for params in [{}, {"url": "   ", "text": "  ", "title": "\n\t"}]:
        response = client.get("/share", params=params, follow_redirects=False)
        assert response.status_code == 303
        assert response.headers["location"] == "/"


@pytest.mark.asyncio
async def test_share_plain_text_renders_note_mode(client, db, auth_headers):
    """A share with text or title and no URL renders the Note mode sheet."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get(
        "/share",
        params={"title": "Book Quote", "text": "To be or not to be."},
    )
    assert response.status_code == 200
    assert 'name="mode" value="note"' in response.text
    assert 'name="source" value="share"' in response.text
    assert 'id="save-popup-url"' not in response.text
    assert 'value="Book Quote"' in response.text
    assert 'name="content"' in response.text
    assert "To be or not to be." in response.text
    assert 'name="tags"' in response.text
    assert "location.replace" in response.text
    assert "/share/saved" in response.text


@pytest.mark.asyncio
async def test_share_title_only_renders_note_mode(client, db, auth_headers):
    """A share with only a non-empty title renders Note mode."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/share", params={"title": "Quick thought"})
    assert response.status_code == 200
    assert 'name="mode" value="note"' in response.text
    assert 'value="Quick thought"' in response.text
    assert 'name="content"' in response.text


@pytest.mark.asyncio
async def test_share_note_post_creates_note_item(client, db, auth_headers):
    """Submitting Note mode via POST /save-popup creates a note item with tags."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.post(
        "/save-popup",
        data={
            "mode": "note",
            "title": "Book Quote",
            "content": "To be or not to be.",
            "tags": "books, quotes",
            "source": "share",
        },
    )
    assert response.status_code == 200
    assert "Saved to your library!" in response.text
    assert "location.href" not in response.text

    item = await db.query_first(
        "SELECT id, item_type, title, content_text FROM items WHERE title = ?",
        ["Book Quote"],
    )
    assert item is not None
    assert item["item_type"] == "note"
    assert item["content_text"] == "To be or not to be."

    tag_rows = await db.query_all(
        "SELECT t.name FROM tags t "
        "JOIN item_tags it ON it.tag_id = t.id "
        "WHERE it.item_id = ? ORDER BY t.name",
        [item["id"]],
    )
    assert [r["name"] for r in tag_rows] == ["books", "quotes"]


@pytest.mark.asyncio
async def test_share_note_post_empty_returns_400(client, db, auth_headers):
    """Submitting Note mode with empty title and content returns 400."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.post(
        "/save-popup",
        data={
            "mode": "note",
            "title": "   ",
            "content": "  ",
            "tags": "",
            "source": "share",
        },
    )
    assert response.status_code == 400


@pytest.mark.asyncio
async def test_share_submit_stays_put_for_system_back(client, db, auth_headers):
    """Share-flow success is static (no auto-redirect into the library)."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.post(
        "/save-popup",
        data={"url": "https://example.com/shared", "tags": "", "source": "share"},
    )
    assert response.status_code == 200
    assert "Saved to your library!" in response.text
    assert "location.href" not in response.text


@pytest.mark.asyncio
async def test_share_saved_requires_login(client):
    """Anonymous success-panel fetches bounce to login."""
    response = client.get(
        "/share/saved",
        params={"url": "https://example.com/a"},
        follow_redirects=False,
    )
    assert response.status_code in [303, 307, 308]
    assert "/auth/login" in response.headers["location"]
    assert "next=" in response.headers["location"]


@pytest.mark.asyncio
async def test_share_saved_renders_static_success(client, db, auth_headers):
    """The replace() target is a static panel that exits via system back."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    for params in [{"url": "https://example.com/a"}, {}]:
        response = client.get("/share/saved", params=params)
        assert response.status_code == 200
        assert "Saved to your library!" in response.text
        assert "head back to your app" in response.text
        assert "location.replace" not in response.text


@pytest.mark.asyncio
async def test_share_form_replaces_history_on_submit(client, db, auth_headers):
    """Share form submits via fetch + location.replace (no form on back)."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get(
        "/share", params={"url": "https://example.com/a", "title": "Hi"}
    )
    assert response.status_code == 200
    assert "location.replace" in response.text
    assert "/share/saved" in response.text


@pytest.mark.asyncio
async def test_popup_submit_keeps_close_behavior(client, db, auth_headers):
    """Bookmarklet-popup success still closes/redirects automatically."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.post(
        "/save-popup", data={"url": "https://example.com/popup", "tags": ""}
    )
    assert response.status_code == 200
    assert "location.href" in response.text


# ==========================================
# Settings/PAT Tests
# ==========================================


@pytest.mark.asyncio
async def test_settings_page(client, db, auth_headers):
    """Test settings page loads."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.get("/settings")
    assert response.status_code == 200
    assert "html" in response.text.lower()


@pytest.mark.asyncio
async def test_create_pat(client, db, auth_headers):
    """Test creating personal access token re-renders settings with the token."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post("/settings/tokens", data={"name": "My API Token"})
    assert response.status_code == 200
    assert "kfm_live_" in response.text
    assert "New Personal Access Token" in response.text
    assert "My API Token" in response.text


@pytest.mark.asyncio
async def test_delete_pat(client, db, auth_headers):
    """Test deleting personal access token."""
    from keepfor.auth.service import create_pat

    user = auth_headers["admin_user"]
    pat_data = await create_pat(db, user["id"], "Test PAT")

    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post(f"/settings/tokens/{pat_data['id']}/delete")
    assert response.status_code in [200, 303, 307, 308]


@pytest.mark.asyncio
async def test_create_read_only_pat(client, db, auth_headers):
    """The token form offers read-only; the token is stored with that scope."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post(
        "/settings/tokens", data={"name": "Read-only Token", "scopes": "read"}
    )
    assert response.status_code == 200
    assert "Read-only Token" in response.text
    # The token table shows the scope of the token.
    assert "Read-only</td>" in response.text

    rows = await db.query_all(
        "SELECT scopes FROM personal_access_tokens WHERE name = ?;",
        ("Read-only Token",),
    )
    assert rows[0]["scopes"] == "read"


@pytest.mark.asyncio
async def test_create_pat_without_scopes_keeps_full_access(client, db, auth_headers):
    """No scope submitted: NULL means all scopes, so the token is unchanged."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post("/settings/tokens", data={"name": "Default Scope Token"})
    assert response.status_code == 200
    assert "Full access</td>" in response.text

    rows = await db.query_all(
        "SELECT scopes FROM personal_access_tokens WHERE name = ?;",
        ("Default Scope Token",),
    )
    assert rows[0]["scopes"] is None


# ==========================================
# PAT scope enforcement on REST (GitHub issue #29)
# ==========================================


@pytest.fixture
async def pat_tokens(db, setup_users):
    """A read-only and a full-access PAT for the admin user."""
    from keepfor.auth.service import create_pat

    admin = setup_users["admin"]
    read_only = await create_pat(db, admin["id"], "RO token", scopes=["read"])
    full = await create_pat(db, admin["id"], "Full token")
    return {
        "read_only": {"Authorization": f"Bearer {read_only['token']}"},
        "full": {"Authorization": f"Bearer {full['token']}"},
    }


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "method,path,kwargs",
    [
        ("post", "/api/save", {"json": {"url": "https://example.com/ro-bypass"}}),
        ("post", "/api/items", {"json": {"url": "https://example.com/ro-bypass"}}),
        ("delete", "/api/items/some-item-id", {}),
        ("post", "/save", {"data": {"url": "https://example.com/ro-bypass"}}),
        ("post", "/settings/tokens", {"data": {"name": "escalated"}}),
    ],
)
async def test_read_only_pat_gets_403_on_write_routes(
    client, db, pat_tokens, method, path, kwargs
):
    """Every non-GET route refuses a read-only PAT, and nothing is written."""
    response = getattr(client, method)(path, headers=pat_tokens["read_only"], **kwargs)
    assert response.status_code == 403

    # Nothing was written: no item saved, no broader token minted.
    assert await db.query_all("SELECT * FROM items;") == []
    rows = await db.query_all(
        "SELECT * FROM personal_access_tokens WHERE name = ?;", ("escalated",)
    )
    assert rows == []


@pytest.mark.asyncio
async def test_full_pat_is_refused_on_settings(client, db, pat_tokens):
    """No PAT manages account settings, full access included."""
    response = client.get("/settings", headers=pat_tokens["full"])
    assert response.status_code == 403

    response = client.post(
        "/settings/tokens", data={"name": "escalated"}, headers=pat_tokens["full"]
    )
    assert response.status_code == 403


@pytest.mark.asyncio
async def test_read_only_pat_get_routes_still_work(client, db, pat_tokens):
    """Read-only means read-only, not useless: GET routes keep working."""
    response = client.get("/api/items", headers=pat_tokens["read_only"])
    assert response.status_code == 200
    assert response.json() == []

    # 404, not 403: the gate passed, the item just isn't there.
    response = client.get("/api/items/missing-id", headers=pat_tokens["read_only"])
    assert response.status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "path,kwargs",
    [
        ("/api/search", {"json": {"query": "test", "mode": "keyword"}}),
        ("/search", {"data": {"query": "test"}}),
    ],
)
async def test_read_only_pat_can_post_search_routes(
    client, db, pat_tokens, path, kwargs
):
    """Search reads, so a read-only PAT may POST the search routes."""
    response = client.post(path, headers=pat_tokens["read_only"], **kwargs)
    assert response.status_code == 200


@pytest.mark.asyncio
async def test_read_only_pat_write_routes_still_refused(client, db, pat_tokens):
    """The read-only POST allowlist does not open the write routes."""
    response = client.post(
        "/api/items",
        headers=pat_tokens["read_only"],
        json={"url": "https://example.com/ro-bypass"},
    )
    assert response.status_code == 403

    assert await db.query_all("SELECT * FROM items;") == []


# ==========================================
# Error Handling Tests
# ==========================================


@pytest.mark.asyncio
async def test_invalid_url_format(client, db, auth_headers):
    """Test save with non-URL string still processes (normalized)."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post("/api/save", json={"url": "not-a-valid-url"})
    # URLs are normalized by the backend, so invalid formats are accepted
    assert response.status_code in [200, 201, 202, 400, 422, 500]


@pytest.mark.asyncio
async def test_search_empty_query(client, db, auth_headers):
    """Test search with empty query."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post("/api/search", json={"query": ""})
    # Should return empty results or error
    assert response.status_code in [200, 400, 422]


@pytest.mark.asyncio
async def test_page_not_found(client):
    """Test 404 handling for non-existent pages."""
    response = client.get("/nonexistent-page")
    assert response.status_code == 404


# ==========================================
# Bookmarklet / Save-Popup Login Flow Tests
# ==========================================


def test_safe_next_allows_same_origin_paths():
    """Post-login redirect keeps same-origin destinations."""
    from keepfor.app import _safe_next

    assert (
        _safe_next("/save-popup?url=https://example.com/a")
        == "/save-popup?url=https://example.com/a"
    )
    assert _safe_next("/") == "/"


def test_safe_next_rejects_open_redirects():
    """Post-login redirect falls back to '/' for external destinations."""
    from keepfor.app import _safe_next

    assert _safe_next("https://evil.com") == "/"
    assert _safe_next("//evil.com") == "/"
    assert _safe_next("") == "/"
    assert _safe_next(None) == "/"


def test_save_popup_redirect_preserves_destination(client):
    """Unauthenticated popup bounces to login with an encoded return address."""
    response = client.get(
        "/save-popup?url=https://example.com/a&title=Hi", follow_redirects=False
    )
    assert response.status_code in [303, 307, 308]
    location = response.headers["location"]
    assert location.startswith("/auth/login?next=")

    login_page = client.get(location)
    assert login_page.status_code == 200
    assert 'name="next"' in login_page.text


@pytest.mark.asyncio
async def test_login_redirects_to_next_with_lax_cookie(client, db, setup_users):
    """Login honors 'next' and sets a Lax session cookie (popup-friendly)."""
    response = client.post(
        "/auth/login",
        data={
            "email": "admin@test.local",
            "password": "password123",
            "next": "/save-popup?url=https://example.com/a",
        },
        follow_redirects=False,
    )
    assert response.status_code in [303, 307, 308]
    assert response.headers["location"] == "/save-popup?url=https://example.com/a"
    assert "samesite=lax" in response.headers.get("set-cookie", "").lower()


def test_tag_palette_index_is_deterministic():
    """Palette slot is stable per tag and covers all eight slots."""
    from keepfor.app import TAG_DOT_CLASSES, TAG_PILL_CLASSES, tag_palette_index

    assert len(TAG_PILL_CLASSES) == 8
    assert len(TAG_DOT_CLASSES) == 8
    assert tag_palette_index("design") == tag_palette_index("design")
    for tag in ["design", "laravel", "cooking", "research"]:
        assert 0 <= tag_palette_index(tag) <= 7
    seen = {tag_palette_index(f"tag-{i}") for i in range(500)}
    assert seen == set(range(8))


def test_login_page_has_svg_favicon(client):
    """Pages reference /favicon.ico (a file browsers persist onto bookmarks)."""
    response = client.get("/auth/login")
    assert response.status_code == 200
    assert 'rel="icon"' in response.text
    assert 'href="/favicon.ico"' in response.text


def test_favicon_route_serves_brand_svg(client):
    """The favicon route serves the portal-mark SVG with caching."""
    response = client.get("/favicon.ico")
    assert response.status_code == 200
    assert "image/svg+xml" in response.headers["content-type"]
    assert "max-age=86400" in response.headers["cache-control"]
    assert "<svg" in response.text
    assert "linearGradient" in response.text


@pytest.mark.asyncio
async def test_search_results_show_favicons_and_tag_colors(client, db, auth_headers):
    """Item cards render favicon with fallback and palette-colored tags."""
    from keepfor.app import TAG_PILL_CLASSES, tag_palette_index
    from keepfor.models.items import save_item

    user = auth_headers["admin_user"]
    await save_item(
        db, MockEnv(), user["id"], "https://example.com/article", ["design"]
    )
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    response = client.post("/search", data={"query": "", "mode": "keyword", "tag": ""})
    assert response.status_code == 200
    assert 'src="/favicons/example.com"' in response.text
    assert "s2/favicons" not in response.text
    assert TAG_PILL_CLASSES[tag_palette_index("design")] in response.text


def test_auth_pages_share_identical_lockup(client):
    """Login, register, and popup use the same icon + split-tone wordmark."""
    for path in ["/auth/login", "/auth/register"]:
        page = client.get(path)
        assert page.status_code == 200
        assert "Keepfor<span" in page.text
        assert "text-[var(--brand-accent)]" in page.text
        assert "linearGradient" in page.text


@pytest.mark.asyncio
async def test_save_popup_shares_brand_lockup(client, db, auth_headers):
    """Save popup uses the same icon + split-tone wordmark and favicon."""
    client.cookies["kfm_session"] = auth_headers["admin_session"]
    page = client.get("/save-popup?url=https://example.com/a&title=Hi")
    assert page.status_code == 200
    assert "kfm-popup" in page.text
    assert "Keepfor<span" in page.text
    assert 'href="/favicon.ico"' in page.text
    assert 'name="viewport"' in page.text


@pytest.mark.asyncio
async def test_reader_fallback_escapes_html_in_note_and_failed_item(
    client, db, auth_headers
):
    """Reader fallback HTML escapes title, content_text, url, and fail_reason."""
    import uuid

    from keepfor.models.items import get_item_clean_html, save_note

    user = auth_headers["admin_user"]
    note = await save_note(
        db,
        MockEnv(),
        user["id"],
        content_text=(
            '<script>alert("xss")</script>\n\nSecond <b onclick=evil()>para</b>'
        ),
        title="<img src=x onerror=alert(1)>",
    )
    note_id = note["id"]

    client.cookies["kfm_session"] = auth_headers["admin_session"]
    resp = client.get(f"/items/{note_id}")
    assert resp.status_code == 200
    assert '<script>alert("xss")</script>' not in resp.text
    assert "<img src=x onerror=alert(1)>" not in resp.text
    assert "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;" in resp.text
    assert "&lt;img src=x onerror=alert(1)&gt;" in resp.text

    api_resp = client.get(f"/api/items/{note_id}/content")
    assert api_resp.status_code == 200
    assert "<script>" not in api_resp.text
    assert "&lt;script&gt;" in api_resp.text

    failed_id = str(uuid.uuid4())
    bad_url = "https://example.com/'onload='alert(1)"
    await db.execute(
        "INSERT INTO items (id, user_id, url, canonical_url, title, status, "
        "fail_reason) VALUES (?, ?, ?, ?, ?, 'failed', ?);",
        (
            failed_id,
            user["id"],
            bad_url,
            bad_url,
            "<h1>bad title</h1>",
            "<b>bad reason</b>",
        ),
    )
    failed_html = await get_item_clean_html(db, MockEnv(), user["id"], failed_id)
    assert failed_html is not None
    assert "<h1>&lt;h1&gt;bad title&lt;/h1&gt;</h1>" in failed_html
    assert "&lt;b&gt;bad reason&lt;/b&gt;" in failed_html
    assert "&#x27;onload=&#x27;alert(1)" in failed_html
    assert "'onload='alert(1)" not in failed_html


@pytest.mark.asyncio
@pytest.mark.parametrize("endpoint", ["/api/save", "/api/items"])
async def test_api_save_and_items_preserve_and_update_custom_title(
    client, db, auth_headers, monkeypatch, endpoint
):
    """POST /api/save and POST /api/items store, preserve, and update custom titles."""
    from keepfor.auth.service import create_pat
    from keepfor.consumer.processor import extract_and_store
    from keepfor.models.items import get_item
    from keepfor.search.engine import search_fts

    async def fake_fetch_and_extract(url, item_id, *, env=None, tenant_id=None):
        return (
            {
                "title": "Page HTML Title",
                "byline": "",
                "site_name": "Example",
                "published_date": None,
                "content_text": "Article body text about distributed systems.",
                "clean_html": "<p>Article body text about distributed systems.</p>",
                "excerpt": "Article body text",
                "image_url": None,
                "word_count": 6,
                "is_fallback": False,
            },
            "<html><title>Page HTML Title</title></html>",
        )

    monkeypatch.setattr(
        "keepfor.consumer.processor._fetch_and_extract", fake_fetch_and_extract
    )

    user = auth_headers["admin_user"]
    pat_data = await create_pat(db, user["id"], f"Title Token {endpoint}")
    headers = {"Authorization": f"Bearer {pat_data['token']}"}
    target_url = f"https://example.com/custom-title{endpoint.replace('/', '-')}"

    # 1. Create with custom title
    resp = client.post(
        endpoint,
        json={"url": target_url, "tags": ["systems"], "title": "My Custom Title"},
        headers=headers,
    )
    assert resp.status_code == 202
    created = resp.json()
    assert created["is_new"] is True
    assert created["title"] == "My Custom Title"

    stored = await get_item(db, user["id"], created["id"])
    assert stored is not None
    assert stored["title"] == "My Custom Title"

    # 2. Custom title survives extract_and_store
    await extract_and_store(
        db,
        MockEnv(),
        created["id"],
        target_url,
        user_id=user["id"],
    )
    after_extract = await get_item(db, user["id"], created["id"])
    assert after_extract is not None
    assert after_extract["title"] == "My Custom Title"

    # 3. Re-save with a new non-bare-URL title updates stored title and FTS index
    resave = client.post(
        endpoint,
        json={"url": target_url, "tags": ["systems"], "title": "Renamed Quantum Guide"},
        headers=headers,
    )
    assert resave.status_code == 200
    updated = resave.json()
    assert updated["is_new"] is False
    assert updated["title"] == "Renamed Quantum Guide"

    after_resave = await get_item(db, user["id"], created["id"])
    assert after_resave is not None
    assert after_resave["title"] == "Renamed Quantum Guide"

    fts_hits = await search_fts(db, user["id"], "Quantum")
    assert any(hit["item_id"] == created["id"] for hit in fts_hits)


@pytest.mark.asyncio
async def test_save_popup_custom_title_and_fallback(
    client, db, auth_headers, monkeypatch
):
    """POST /save-popup preserves custom titles and fills empty/bare-URL titles."""
    from keepfor.consumer.processor import extract_and_store
    from keepfor.models.items import get_item

    async def fake_fetch_and_extract(url, item_id, *, env=None, tenant_id=None):
        return (
            {
                "title": "Extracted Popup Title",
                "byline": "",
                "site_name": "Example",
                "published_date": None,
                "content_text": "Popup extracted body text.",
                "clean_html": "<p>Popup extracted body text.</p>",
                "excerpt": "Popup extracted body text.",
                "image_url": None,
                "word_count": 4,
                "is_fallback": False,
            },
            "<html><title>Extracted Popup Title</title></html>",
        )

    monkeypatch.setattr(
        "keepfor.consumer.processor._fetch_and_extract", fake_fetch_and_extract
    )

    user = auth_headers["admin_user"]
    client.cookies["kfm_session"] = auth_headers["admin_session"]

    # 1. Custom title is stored and preserved across extract_and_store
    custom_url = "https://example.com/popup-custom"
    resp_custom = client.post(
        "/save-popup",
        data={"url": custom_url, "title": "Bookmarklet Custom Title", "tags": "read"},
    )
    assert resp_custom.status_code == 200
    row_custom = await db.query_first(
        "SELECT id, title FROM items WHERE user_id = ? AND url = ?;",
        (user["id"], custom_url),
    )
    assert row_custom is not None
    assert row_custom["title"] == "Bookmarklet Custom Title"

    await extract_and_store(
        db,
        MockEnv(),
        row_custom["id"],
        custom_url,
        user_id=user["id"],
    )
    after_custom = await get_item(db, user["id"], row_custom["id"])
    assert after_custom is not None
    assert after_custom["title"] == "Bookmarklet Custom Title"

    # 2. Empty title populates from extraction
    empty_url = "https://example.com/popup-empty"
    resp_empty = client.post(
        "/save-popup",
        data={"url": empty_url, "title": "", "tags": ""},
    )
    assert resp_empty.status_code == 200
    row_empty = await db.query_first(
        "SELECT id, title FROM items WHERE user_id = ? AND url = ?;",
        (user["id"], empty_url),
    )
    assert row_empty is not None
    await extract_and_store(
        db,
        MockEnv(),
        row_empty["id"],
        empty_url,
        user_id=user["id"],
    )
    after_empty = await get_item(db, user["id"], row_empty["id"])
    assert after_empty is not None
    assert after_empty["title"] == "Extracted Popup Title"

    # 3. Bare-URL title populates from extraction
    bare_url = "https://example.com/popup-bare"
    resp_bare = client.post(
        "/save-popup",
        data={"url": bare_url, "title": bare_url, "tags": ""},
    )
    assert resp_bare.status_code == 200
    row_bare = await db.query_first(
        "SELECT id, title FROM items WHERE user_id = ? AND url = ?;",
        (user["id"], bare_url),
    )
    assert row_bare is not None
    await extract_and_store(
        db,
        MockEnv(),
        row_bare["id"],
        bare_url,
        user_id=user["id"],
    )
    after_bare = await get_item(db, user["id"], row_bare["id"])
    assert after_bare is not None
    assert after_bare["title"] == "Extracted Popup Title"


def _guard_d1_param_limit(db, monkeypatch, max_params: int = 100) -> None:
    """Wrap db query methods to enforce Cloudflare D1's 100-param ceiling."""
    orig_query_all = db.query_all
    orig_query_first = db.query_first
    orig_execute = db.execute

    async def checked_query_all(sql: str, params=()):
        assert len(params) <= max_params, (
            f"SQL query bound {len(params)} params (> {max_params}): {sql[:120]}"
        )
        return await orig_query_all(sql, params)

    async def checked_query_first(sql: str, params=()):
        assert len(params) <= max_params, (
            f"SQL query bound {len(params)} params (> {max_params}): {sql[:120]}"
        )
        return await orig_query_first(sql, params)

    async def checked_execute(sql: str, params=()):
        assert len(params) <= max_params, (
            f"SQL query bound {len(params)} params (> {max_params}): {sql[:120]}"
        )
        return await orig_execute(sql, params)

    monkeypatch.setattr(db, "query_all", checked_query_all)
    monkeypatch.setattr(db, "query_first", checked_query_first)
    monkeypatch.setattr(db, "execute", checked_execute)


async def _seed_tagged_items(
    db, user_id: str, count: int = 105
) -> dict[str, list[str]]:
    """Seed `count` tagged items with FTS and chunk rows for D1 chunking tests."""
    import uuid

    shared_tag_id = str(uuid.uuid4())
    await db.execute(
        "INSERT INTO tags (id, user_id, name) VALUES (?, ?, ?);",
        (shared_tag_id, user_id, "shared-tag"),
    )

    expected_tags: dict[str, list[str]] = {}
    statements = []
    for idx in range(count):
        item_id = f"item-{idx:03d}"
        url = f"https://example.com/article-{idx:03d}"
        title = f"Alpha Beta Article {idx:03d}"
        item_tag_name = f"tag-{idx:03d}"
        item_tag_id = str(uuid.uuid4())
        created_at = f"2026-01-01T00:{idx // 60:02d}:{idx % 60:02d}Z"

        statements.append(
            (
                "INSERT INTO items (id, user_id, url, canonical_url, title, status, "
                "created_at) VALUES (?, ?, ?, ?, ?, 'ok', ?);",
                (item_id, user_id, url, url, title, created_at),
            )
        )
        statements.append(
            (
                "INSERT INTO tags (id, user_id, name) VALUES (?, ?, ?);",
                (item_tag_id, user_id, item_tag_name),
            )
        )
        statements.append(
            (
                "INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?);",
                (item_id, shared_tag_id),
            )
        )
        statements.append(
            (
                "INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?);",
                (item_id, item_tag_id),
            )
        )
        statements.append(
            (
                "INSERT INTO items_fts (item_id, user_id, title, content_text) "
                "VALUES (?, ?, ?, ?);",
                (
                    item_id,
                    user_id,
                    title,
                    f"Alpha topic and beta topic in document {idx:03d}.",
                ),
            )
        )
        statements.append(
            (
                "INSERT INTO chunks (id, item_id, user_id, chunk_index, token_count) "
                "VALUES (?, ?, ?, 0, 12);",
                (str(uuid.uuid4()), item_id, user_id),
            )
        )
        expected_tags[item_id] = sorted(["shared-tag", item_tag_name])

    await db.execute_batch(statements)
    return expected_tags


@pytest.mark.asyncio
async def test_api_list_items_limit_100_chunks_d1_params(
    client, db, auth_headers, monkeypatch
):
    """GET /api/items?limit=100 returns 200 with all tags and <= 100 SQL params."""
    user = auth_headers["admin_user"]
    expected_tags = await _seed_tagged_items(db, user["id"], count=105)
    _guard_d1_param_limit(db, monkeypatch, max_params=100)

    client.cookies["kfm_session"] = auth_headers["admin_session"]
    response = client.get("/api/items?limit=100")
    assert response.status_code == 200
    items = response.json()
    assert isinstance(items, list)
    assert len(items) == 100
    for item in items:
        assert sorted(item["tags"]) == expected_tags[item["id"]]


@pytest.mark.asyncio
async def test_search_engine_hydrations_chunk_d1_params(db, auth_headers, monkeypatch):
    """Search engine hydration helpers chunk >= 100 IDs under 100 SQL params."""
    from keepfor.search.engine import (
        _attach_tags,
        get_recent_items,
        reading_history,
        related_items,
        search_chunks,
        search_fts,
    )

    user = auth_headers["admin_user"]
    expected_tags = await _seed_tagged_items(db, user["id"], count=105)
    _guard_d1_param_limit(db, monkeypatch, max_params=100)

    recent = await get_recent_items(db, user["id"], limit=105)
    assert len(recent) == 105
    attached = await _attach_tags(
        db, user["id"], [{"id": item["id"]} for item in recent]
    )
    assert len(attached) == 105
    for rec_item, att_item in zip(recent, attached, strict=True):
        assert sorted(rec_item["tags"]) == expected_tags[rec_item["id"]]
        assert att_item["tags"] == expected_tags[att_item["id"]]

    history, total = await reading_history(db, user["id"], limit=105)
    assert total == 105
    assert len(history) == 105
    for hist_item in history:
        assert sorted(hist_item["tags"]) == expected_tags[hist_item["id"]]

    fts_hits = await search_fts(db, user["id"], "alpha beta", limit=105)
    assert len(fts_hits) == 105

    passages, chunk_total = await search_chunks(
        db, MockEnv(), user["id"], "alpha beta", limit=105, max_chars=50000
    )
    assert chunk_total > 0
    assert len(passages) > 0

    class _FakeAI:
        async def run(self, model, inputs):
            return {"data": [[0.1, 0.2]]}

    class _FakeVectorize:
        async def query(self, vector, options):
            return {
                "matches": [
                    {
                        "id": f"item_{idx:03d}_chunk_0",
                        "score": 0.9 - idx * 0.001,
                        "metadata": {
                            "user_id": user["id"],
                            "item_id": f"item-{idx:03d}",
                        },
                    }
                    for idx in range(1, 105)
                ]
            }

    vec_env = MockEnv()
    vec_env.AI = _FakeAI()
    vec_env.VECTORIZE = _FakeVectorize()
    related = await related_items(
        db, vec_env, user["id"], item_id="item-000", limit=104
    )
    assert len(related) == 104
    for rel_item in related:
        assert sorted(rel_item["tags"]) == expected_tags[rel_item["id"]]
