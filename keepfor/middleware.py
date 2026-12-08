# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

from __future__ import annotations

import time
from collections.abc import Collection

from fastapi import Request
from fastapi.responses import PlainTextResponse
from starlette.middleware.base import BaseHTTPMiddleware

from keepfor.routes._shared import is_same_origin
from keepfor.utils.logging import get_request_id, logger

_MUTATING_METHODS = {"POST", "PUT", "DELETE", "PATCH"}

# kfc_session is the hosted (keepfor-cloud) session cookie
DEFAULT_SESSION_COOKIES = (
    "kfm_session",
    "rk_session",
    "kfc_session",
)  # kfm_session and rk_session are core's session cookies; kfc_session is the hosted
# keepfor-cloud cookie (cloud mounts this middleware without arguments)


class LoggingMiddleware(BaseHTTPMiddleware):
    async def dispatch(self, request: Request, call_next):
        get_request_id()
        start_time = time.time()

        try:
            response = await call_next(request)
            time.time() - start_time

            logger.info(
                f"{request.method} {request.url.path} -> {response.status_code}"
            )
            return response
        except Exception as exc:
            time.time() - start_time
            logger.error(
                f"Exception in {request.method} {request.url.path}", exc_info=exc
            )
            raise


class SecurityHeadersMiddleware(BaseHTTPMiddleware):
    def __init__(
        self,
        app,
        session_cookies: tuple[str, ...] = DEFAULT_SESSION_COOKIES,
        csrf_exempt_paths: Collection[str] = (),
    ):
        super().__init__(app)
        self._session_cookies = session_cookies
        self._csrf_exempt_paths: frozenset[str] = frozenset(csrf_exempt_paths)

    def _has_session_cookie(self, request: Request) -> bool:
        return any(request.cookies.get(name) for name in self._session_cookies)

    async def dispatch(self, request: Request, call_next):
        auth_header = request.headers.get("authorization", "")
        is_bearer = auth_header.lower().startswith("bearer ")
        has_session = self._has_session_cookie(request)
        is_exempt = (
            request.method in _MUTATING_METHODS
            and request.url.path in self._csrf_exempt_paths
        )
        if (
            (
                (request.method in _MUTATING_METHODS and not is_bearer)
                or request.url.path == "/auth/logout"
            )
            and has_session
            and not is_exempt
        ):
            if not is_same_origin(request):
                return PlainTextResponse(
                    "Cross-origin request blocked", status_code=403
                )
        response = await call_next(request)
        # Prevent MIME type sniffing
        response.headers["X-Content-Type-Options"] = "nosniff"
        # Disable framing
        response.headers["X-Frame-Options"] = "DENY"
        # Referrer policy
        response.headers["Referrer-Policy"] = "strict-origin-when-cross-origin"
        # Permissions policy (disable unnecessary APIs)
        response.headers["Permissions-Policy"] = (
            "geolocation=(), microphone=(), camera=()"
        )
        # Content Security Policy
        # Note: base.html loads Tailwind via https://cdn.tailwindcss.com
        # and htmx via https://unpkg.com, plus inline <style>/<script>
        # blocks and onclick handlers. 'unsafe-inline' is required for
        # the Tailwind Play CDN (it injects generated styles at runtime).
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; "
            "script-src 'self' 'unsafe-inline' "
            "https://cdn.tailwindcss.com https://unpkg.com "
            "https://static.cloudflareinsights.com; "
            "style-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com; "
            "img-src 'self' https: data:; "
            "font-src 'self' https: data:; "
            "connect-src 'self' https:; "
            "object-src 'none'; "
            "base-uri 'self'; "
            "form-action 'self'; "
            "frame-ancestors 'none'"
        )
        return response
