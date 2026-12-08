# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

from __future__ import annotations

import pytest
from fastapi import APIRouter
from fastapi.responses import JSONResponse
from fastapi.testclient import TestClient

from keepfor.app import create_app


def _make_test_router() -> APIRouter:
    router = APIRouter()

    @router.post("/oauth/register")
    async def oauth_register():
        return JSONResponse({"status": "registered"})

    @router.post("/oauth/token")
    async def oauth_token():
        return JSONResponse({"status": "token_granted"})

    @router.post("/oauth/revoke")
    async def oauth_revoke():
        return JSONResponse({"status": "revoked"})

    @router.get("/oauth/token")
    async def oauth_token_get():
        return JSONResponse({"status": "token_info"})

    @router.post("/protected")
    async def protected_route():
        return JSONResponse({"status": "ok"})

    @router.post("/oauth/registerx")
    async def oauth_registerx():
        return JSONResponse({"status": "registerx"})

    @router.post("/oauth/register/")
    async def oauth_register_slash():
        return JSONResponse({"status": "register_slash"})

    @router.post("/oauth/register/extra")
    async def oauth_register_extra():
        return JSONResponse({"status": "register_extra"})

    @router.post("/oauth/Register")
    async def oauth_register_upper():
        return JSONResponse({"status": "register_upper"})

    return router


@pytest.fixture
def test_app():
    router = _make_test_router()
    return create_app(
        extra_routers=[router],
        csrf_exempt_paths=("/oauth/register", "/oauth/token", "/oauth/revoke"),
    )


@pytest.fixture
def test_client(test_app, db, monkeypatch):
    monkeypatch.setattr("keepfor.deps.get_db", lambda request: db)
    return TestClient(test_app, base_url="https://keepfor.me")


@pytest.mark.parametrize("cookie_name", ["kfc_session", "kfm_session", "rk_session"])
@pytest.mark.parametrize("path", ["/oauth/register", "/oauth/token", "/oauth/revoke"])
@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": "https://abc.chromiumapp.org"},
        {"Sec-Fetch-Site": "cross-site"},
        {
            "Origin": "https://abc.chromiumapp.org",
            "Sec-Fetch-Site": "cross-site",
        },
    ],
)
def test_exempt_paths_cross_origin_with_and_without_session_cookie(
    test_client, cookie_name, path, headers
):
    # With session cookie attached
    test_client.cookies.set(cookie_name, "valid-session-id")
    resp_with_cookie = test_client.post(path, headers=headers)
    assert resp_with_cookie.status_code == 200

    # Without session cookie
    test_client.cookies.clear()
    resp_no_cookie = test_client.post(path, headers=headers)
    assert resp_no_cookie.status_code == 200


@pytest.mark.parametrize("cookie_name", ["kfc_session", "kfm_session", "rk_session"])
def test_protected_routes_and_logout_remain_blocked_cross_origin(
    test_client, cookie_name
):
    test_client.cookies.set(cookie_name, "valid-session-id")

    # Cross-origin POST to protected route must be blocked
    resp_prot_origin = test_client.post(
        "/protected", headers={"Origin": "https://abc.chromiumapp.org"}
    )
    assert resp_prot_origin.status_code == 403
    assert resp_prot_origin.text == "Cross-origin request blocked"

    resp_prot_site = test_client.post(
        "/protected", headers={"Sec-Fetch-Site": "cross-site"}
    )
    assert resp_prot_site.status_code == 403
    assert resp_prot_site.text == "Cross-origin request blocked"

    # Cross-origin /auth/logout must remain blocked
    resp_logout_site = test_client.get(
        "/auth/logout", headers={"Sec-Fetch-Site": "cross-site"}
    )
    assert resp_logout_site.status_code == 403
    assert resp_logout_site.text == "Cross-origin request blocked"

    resp_logout_origin = test_client.post(
        "/auth/logout", headers={"Origin": "https://abc.chromiumapp.org"}
    )
    assert resp_logout_origin.status_code == 403
    assert resp_logout_origin.text == "Cross-origin request blocked"

    # Same-origin requests pass
    same_origin_headers = {"Origin": "https://keepfor.me"}
    resp_prot_same = test_client.post("/protected", headers=same_origin_headers)
    assert resp_prot_same.status_code == 200

    resp_logout_same = test_client.post("/auth/logout", headers=same_origin_headers)
    assert resp_logout_same.status_code != 403


def test_exact_path_match_only(test_client):
    test_client.cookies.set("kfc_session", "valid-session-id")
    cross_headers = {"Origin": "https://abc.chromiumapp.org"}

    non_matching_paths = [
        "/oauth/registerx",
        "/oauth/register/",
        "/oauth/register/extra",
        "/oauth/Register",
    ]
    for p in non_matching_paths:
        resp = test_client.post(p, headers=cross_headers)
        assert resp.status_code == 403
        assert resp.text == "Cross-origin request blocked"


def test_default_app_blocks_oauth_without_explicit_exemption():
    router = _make_test_router()
    # Default app without csrf_exempt_paths
    app = create_app(extra_routers=[router])
    client = TestClient(app, base_url="https://keepfor.me")
    client.cookies.set("kfc_session", "valid-session-id")

    resp = client.post(
        "/oauth/register",
        headers={"Origin": "https://abc.chromiumapp.org"},
    )
    assert resp.status_code == 403
    assert resp.text == "Cross-origin request blocked"


def test_security_headers_present_on_exempt_responses(test_client):
    test_client.cookies.set("kfc_session", "valid-session-id")
    resp = test_client.post(
        "/oauth/token",
        headers={"Origin": "https://abc.chromiumapp.org"},
    )
    assert resp.status_code == 200
    assert resp.headers["X-Content-Type-Options"] == "nosniff"
    assert resp.headers["X-Frame-Options"] == "DENY"
    assert resp.headers["Referrer-Policy"] == "strict-origin-when-cross-origin"
    assert "default-src 'self'" in resp.headers["Content-Security-Policy"]
    assert "geolocation=()" in resp.headers["Permissions-Policy"]


def test_get_to_exempt_path_unaffected(test_client):
    test_client.cookies.set("kfc_session", "valid-session-id")
    resp = test_client.get(
        "/oauth/token",
        headers={"Origin": "https://abc.chromiumapp.org"},
    )
    assert resp.status_code == 200
    assert resp.json() == {"status": "token_info"}
    assert resp.headers["X-Frame-Options"] == "DENY"
