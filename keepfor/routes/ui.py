# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

from __future__ import annotations

import asyncio
import datetime
import json
import sys
from typing import TYPE_CHECKING
from urllib.parse import parse_qs, quote, urlencode, urlparse, urlsplit

from fastapi import (
    APIRouter,
    BackgroundTasks,
    Form,
    HTTPException,
    Query,
    Request,
    Response,
)
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from markupsafe import escape

from keepfor import deps
from keepfor.models.cleanup import find_cleanup
from keepfor.models.highlights import (
    MAX_HIGHLIGHT_COLOR,
    MAX_HIGHLIGHT_NOTE,
    MAX_HIGHLIGHT_TEXT,
    create_highlight,
    delete_highlight,
    list_highlights,
    resolve_highlight_offsets,
)
from keepfor.models.imports import (
    SKIP_REASON_LABELS,
    get_import,
    get_import_detail,
    retry_all_failed_import_items,
    retry_import_item,
)
from keepfor.models.items import (
    accept_suggestion,
    add_tags_to_item,
    archive_item,
    bulk_update_tags,
    create_rule,
    create_tag,
    delete_item,
    delete_rule,
    delete_tag,
    dismiss_suggestion,
    get_item,
    get_item_clean_html,
    get_items_by_ids,
    get_next_unread_item_id,
    list_pending_suggestions,
    list_rules,
    list_trash,
    list_user_tags,
    mark_item_read,
    mark_item_unread,
    merge_tags,
    prune_unused_tags,
    record_open,
    remove_tags_from_item,
    rename_tag,
    restore_item,
    save_item,
    save_note,
    suggest_rules,
    suggest_tags,
    toggle_pin_item,
    trash_item,
    unarchive_item,
    update_user_notes,
)
from keepfor.models.stats import get_user_stats, intensity_bucket
from keepfor.routes._shared import (
    PER_PAGE_OPTIONS,
    _is_safe_path,
    _pager_context,
    _pwa_icon_response,
    _render_tags_list,
    _safe_next,
    build_ai_markdown,
    is_same_origin,
    tag_styles_for,
    user_import_status,
)
from keepfor.search.engine import (
    get_status_counts,
    hybrid_search,
    parse_tag_filter,
)
from keepfor.templating import jinja_env
from keepfor.utils.favicon import (
    FALLBACK_ICON,
    FALLBACK_MAX_AGE,
    FAVICON_MAX_AGE,
    normalize_host,
    resolve_favicon,
    resolve_favicon_user,
)
from keepfor.utils.logging import logger
from keepfor.utils.url import extract_url

if TYPE_CHECKING:
    from keepfor.models.db import Database

router = APIRouter()

# The three library layouts, mapped to the value that goes into the URL.
# The view is a URL parameter so the server renders the requested layout;
# every view lists the same items. The mapping is constant, so the layout
# in a URL is never request data.
LIBRARY_VIEW_PARAMS = {"cards": "cards", "list": "list", "compact": "compact"}

# An archived item is left alone by Mark as Read / Mark as Unread.
ARCHIVED_READ_CONFLICT = "Archived items cannot be marked read or unread"

# Brand mark served as a file so browsers persist it onto bookmarks
# (inline data: favicons are not). Dynamic route: zero bundle impact.
FAVICON_SVG = (
    "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 44 44'>"
    "<defs><linearGradient id='kfm' x1='0' y1='0' x2='1' y2='1'>"
    "<stop offset='0' stop-color='#2563eb'/>"
    "<stop offset='1' stop-color='#0ea5e9'/></linearGradient></defs>"
    "<rect x='2' y='2' width='40' height='40' rx='11' fill='url(#kfm)'/>"
    "<path d='M17 11h10v16l-5-3.8-5 3.8z' fill='#fff'/></svg>"
).encode("utf-8")


@router.get("/favicon.ico")
async def favicon():
    return Response(
        content=FAVICON_SVG,
        media_type="image/svg+xml",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/favicons/{domain}")
async def favicon_proxy(request: Request, domain: str):
    """Serve a site's favicon from our own origin, never as a 404.

    The cards point here instead of at a third-party favicon service, so a
    domain without an icon no longer puts a failed request in the console.

    The route stays public (an expired session must not turn the images into
    401s), but only a signed-in request may read the cache or make us fetch
    the site's icon: an anonymous request gets the fallback, always, so the
    response never reveals whether the domain is cached.
    """
    if normalize_host(domain) is None:
        return Response(
            content=FALLBACK_ICON,
            media_type="image/png",
            headers={
                "Cache-Control": f"public, max-age={FALLBACK_MAX_AGE}",
                "Vary": "Cookie",
            },
        )
    user = await resolve_favicon_user(request, lambda: deps.get_current_user(request))
    db = None
    if user is not None:
        try:
            db = deps.get_db(request)
        except RuntimeError:
            db = None
    body, content_type = await resolve_favicon(
        domain,
        deps.get_env_from_request(request),
        may_fetch=user is not None,
        db=db,
        headers=request.headers,
        user_id=(user or {}).get("id"),
    )
    max_age = FALLBACK_MAX_AGE if body == FALLBACK_ICON else FAVICON_MAX_AGE
    cache_scope = "private" if user is None else "public"
    return Response(
        content=body,
        media_type=content_type,
        headers={
            "Cache-Control": f"{cache_scope}, max-age={max_age}",
            "Vary": "Cookie",
        },
    )


@router.get("/manifest.webmanifest")
async def pwa_manifest():
    return JSONResponse(
        content={
            "name": "Keepfor.me",
            "short_name": "Keepfor.me",
            "description": "Read-it-later personal library.",
            "id": "/",
            "start_url": "/",
            "scope": "/",
            "display": "standalone",
            "background_color": "#f8fafc",
            "theme_color": "#0f172a",
            "icons": [
                {
                    "src": "/icon-192.png",
                    "sizes": "192x192",
                    "type": "image/png",
                },
                {
                    "src": "/icon-512.png",
                    "sizes": "512x512",
                    "type": "image/png",
                },
                {
                    "src": "/icon-maskable.png",
                    "sizes": "512x512",
                    "type": "image/png",
                    "purpose": "maskable",
                },
            ],
            "share_target": {
                "action": "/share",
                "method": "GET",
                "enctype": "application/x-www-form-urlencoded",
                "params": {"title": "title", "text": "text", "url": "url"},
            },
        },
        media_type="application/manifest+json",
    )


@router.get("/icon-192.png")
async def pwa_icon_192():
    from keepfor import pwa_icons

    return _pwa_icon_response(pwa_icons.ICON_192_B64)


@router.get("/icon-512.png")
async def pwa_icon_512():
    from keepfor import pwa_icons

    return _pwa_icon_response(pwa_icons.ICON_512_B64)


@router.get("/icon-maskable.png")
async def pwa_icon_maskable():
    from keepfor import pwa_icons

    return _pwa_icon_response(pwa_icons.ICON_MASKABLE_B64)


# Lightweight service worker: satisfies PWA installability without caching
# anything. Network-passthrough keeps auth redirects and library content
# fresh; served from Python so there is zero static-asset bundle impact.
SW_JS = (
    "const CACHE = 'kfm-v1';\n"
    "self.addEventListener('install', (e) => { self.skipWaiting(); });\n"
    "self.addEventListener('activate', (e) => { self.clients.claim(); });\n"
    "self.addEventListener('fetch', (e) => {});\n"
).encode("utf-8")


@router.get("/sw.js")
async def service_worker():
    return Response(
        content=SW_JS,
        media_type="application/javascript",
        headers={
            "Cache-Control": "public, max-age=3600",
            "Service-Worker-Allowed": "/",
        },
    )


# ==========================================
# Web UI Pages
# ==========================================


@router.get("/", response_class=HTMLResponse)
async def library_page(
    request: Request,
    tag: str | None = None,
    q: str | None = None,
    status: str | None = None,
    page: int = 1,
    per_page: int = 20,
    category: str | None = None,
    quick: bool = False,
    view: str | None = None,
):
    user = await deps.get_current_user(request)
    if not user:
        # Without a user there is no tenant scope, so a multi-tenant provider
        # has no database to open: send the visitor to login without touching
        # get_db. Only the single-tenant default scope can ask whether any
        # user exists yet, to send a fresh self-hosted install to register.
        if deps.is_single_tenant(request):
            db = deps.get_db(request)
            count_row = await db.query_first("SELECT COUNT(*) as count FROM users;")
            if not count_row or count_row["count"] == 0:
                return RedirectResponse(url="/auth/register", status_code=303)
        return RedirectResponse(url="/auth/login", status_code=303)

    db = deps.get_db(request)

    # One-shot import summary from the import redirect (cookie deleted after
    # render so the toast does not repeat on refresh).
    import_summary = None
    import_summary_cookie = request.cookies.get("import_summary")
    if import_summary_cookie:
        try:
            import_summary = json.loads(import_summary_cookie)
        except Exception:
            pass
    env = deps.get_env_from_request(request)
    scope = deps.get_scope(request)
    clean_status = status.strip() if status and status.strip() else None
    clean_category = category.strip() if category and category.strip() else None
    # An explicit ?view= is carried into every URL the page builds, so a
    # filter, a search or the pager never falls back to another layout.
    # Without one the links stay view-free and the client applies the
    # saved preference (localStorage).
    view_param = LIBRARY_VIEW_PARAMS.get(view or "")
    clean_view = view_param or "list"
    limit = per_page if per_page in PER_PAGE_OPTIONS else 20
    tag_list, untagged_only = parse_tag_filter(tag)
    search_res, tags, status_counts, import_status = await asyncio.gather(
        hybrid_search(
            db,
            env,
            user["id"],
            query=q or "",
            tags=tag_list,
            untagged=untagged_only,
            limit=limit,
            offset=(max(page, 1) - 1) * limit,
            status=clean_status,
            category=clean_category,
            quick=bool(quick),
            scope=scope,
        ),
        list_user_tags(db, user["id"]),
        get_status_counts(
            db,
            user["id"],
            category=clean_category,
            tags=tag_list,
            untagged=untagged_only,
            quick=bool(quick),
        ),
        user_import_status(db, user["id"], limit=1),
    )
    items, total = search_res
    pager = _pager_context(page, per_page, total)
    if pager["page"] != page:
        items, total = await hybrid_search(
            db,
            env,
            user["id"],
            query=q or "",
            tags=tag_list,
            untagged=untagged_only,
            limit=pager["per_page"],
            offset=(pager["page"] - 1) * pager["per_page"],
            status=clean_status,
            category=clean_category,
            quick=bool(quick),
            scope=scope,
        )
        pager = _pager_context(pager["page"], pager["per_page"], total)
    tag_styles = tag_styles_for([t["name"] for t in tags])

    pager_qs = urlencode(
        {
            k: v
            for k, v in {
                "q": q or "",
                "tag": tag or "",
                "status": clean_status or "",
                "category": clean_category or "",
                "view": view_param or "",
            }.items()
            if v
        }
    )
    push_base = ("/?" + pager_qs + "&") if pager_qs else "/?"
    template = jinja_env.get_template("library.html")
    html = template.render(
        current_user=user,
        items=items,
        tags=tags,
        active_tag=tag,
        active_tags=tag_list,
        active_untagged=untagged_only,
        query=q or "",
        tag_styles=tag_styles,
        total_count=total,
        active_status=clean_status,
        status_counts=status_counts,
        active_nav="library",
        total=total,
        per_page_options=PER_PAGE_OPTIONS,
        push_base=push_base,
        active_category=clean_category or "all",
        active_quick=bool(quick),
        import_summary=import_summary,
        import_status=import_status,
        view=clean_view,
        view_param=view_param,
        # Query fragments that carry the layout into the page's links: the
        # first for a bare path, the second to append to a URL that already
        # carries parameters.
        view_q=f"?view={view_param}" if view_param else "",
        view_a=f"&view={view_param}" if view_param else "",
        **pager,
    )
    response = HTMLResponse(content=html)
    if import_summary_cookie:
        response.delete_cookie("import_summary", path="/")
    return response


@router.post("/search", response_class=HTMLResponse)
async def search_htmx(
    request: Request,
    query: str = Form(""),
    mode: str = Form("hybrid"),
    tag: str = Form(""),
    status: str = Form(""),
    page: int = Form(1),
    per_page: int = Form(20),
    category: str = Form(""),
    quick: str = Form(""),
    view: str = Form(""),
):
    user = await deps.get_current_user(request)
    if not user:
        return HTMLResponse("<p>Please log in</p>", status_code=401)

    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    scope = deps.get_scope(request)
    clean_tag = tag.strip() if tag.strip() else None
    clean_status = status.strip() if status.strip() else None
    clean_category = category.strip() if category.strip() else None
    quick_flag = str(quick).strip().lower() in ("1", "true", "on", "yes")
    # The layout travels with the search so the re-rendered pager and the
    # cards keep the view the page is in.
    view_param = LIBRARY_VIEW_PARAMS.get(view or "")
    view_q = f"?view={view_param}" if view_param else ""
    view_a = f"&view={view_param}" if view_param else ""
    # The mode selector was removed from the UI: always run hybrid. The
    # param stays accepted so old clients and /api/search keep working.
    tag_list, untagged_only = parse_tag_filter(clean_tag)
    limit = per_page if per_page in PER_PAGE_OPTIONS else 20
    search_res, scoped_counts = await asyncio.gather(
        hybrid_search(
            db,
            env,
            user["id"],
            query=query,
            mode="hybrid",
            tags=tag_list,
            untagged=untagged_only,
            limit=limit,
            offset=(max(page, 1) - 1) * limit,
            status=clean_status,
            category=clean_category,
            quick=quick_flag,
            scope=scope,
        ),
        get_status_counts(
            db,
            user["id"],
            category=clean_category,
            tags=tag_list,
            untagged=untagged_only,
            quick=quick_flag,
        ),
    )
    items, total = search_res
    pager = _pager_context(page, per_page, total)
    if pager["page"] != page:
        items, total = await hybrid_search(
            db,
            env,
            user["id"],
            query=query,
            mode="hybrid",
            tags=tag_list,
            untagged=untagged_only,
            limit=pager["per_page"],
            offset=(pager["page"] - 1) * pager["per_page"],
            status=clean_status,
            category=clean_category,
            quick=quick_flag,
            scope=scope,
        )
        pager = _pager_context(pager["page"], pager["per_page"], total)
    tag_styles = tag_styles_for([t for it in items for t in (it.get("tags") or [])])

    pager_qs = urlencode(
        {
            k: v
            for k, v in {
                "q": query or "",
                "tag": clean_tag or "",
                "status": clean_status or "",
                "category": clean_category or "",
                "view": view_param or "",
            }.items()
            if v
        }
    )
    push_base = ("/?" + pager_qs + "&") if pager_qs else "/?"
    pager_html = jinja_env.get_template("partials/pager.html").render(
        total=total, per_page_options=PER_PAGE_OPTIONS, push_base=push_base, **pager
    )
    # Status pills re-count within the active category/tags scope (not the
    # text query: that would multiply FTS/vector work per group). OOB swap
    # keeps them live across htmx interactions without a full reload.
    pills_html = (
        '<div id="status-filters" hx-swap-oob="true">'
        + jinja_env.get_template("partials/status_pills.html").render(
            status_counts=scoped_counts, active_status=clean_status
        )
        + "</div>"
        # The header count follows the search results; the "All Items"
        # counts (sidebar + mobile chip) stay on the library total, so a
        # search does not shrink the library.
        + f'<span id="library-total" hx-swap-oob="true">{total}</span>'
        + f'<span id="sidebar-total" hx-swap-oob="true"'
        ' class="ml-auto text-slate-500 bg-slate-100 rounded-md px-1.5">'
        f"{scoped_counts['all']}</span>"
        + f'<span id="mobile-total" hx-swap-oob="true">{scoped_counts["all"]}</span>'
    )
    template = jinja_env.get_template("partials/item_card.html")
    if not items:
        term = query.strip()
        # Escaped, so the link stays safe whatever the query carries.
        clear_href = escape(f"/{view_q}")
        if term:
            msg = f"No results for “{escape(term)}”"
            clear = f' <a href="{clear_href}" class="underline">Clear search</a>'
        elif tag_list or untagged_only:
            msg = "No saves match these tags."
            clear = f' <a href="{clear_href}" class="underline">Clear filters</a>'
        else:
            msg = "No matching articles found."
            clear = ""
        return HTMLResponse(
            '<div class="col-span-all text-center py-12 text-slate-400 text-xs">'
            + msg
            + clear
            + "</div>"
            + pager_html
            + pills_html
        )

    cards = [
        template.render(item=it, tag_styles=tag_styles, view_a=view_a) for it in items
    ]
    return HTMLResponse(content="".join(cards) + pager_html + pills_html)


def _get_record_open():
    app_mod = sys.modules.get("keepfor.app")
    if app_mod and hasattr(app_mod, "record_open"):
        return getattr(app_mod, "record_open")
    return record_open


async def _log_open_safely(db: Database, user_id: str, item_id: str) -> None:
    """Record a reader visit; a logging failure must never break the reader."""
    try:
        fn = _get_record_open()
        await fn(db, user_id, item_id)
    except Exception:
        logger.warning("item_opens insert failed", exc_info=True)


@router.get("/items/{item_id}", response_class=HTMLResponse)
async def reader_page(
    request: Request, item_id: str, background_tasks: BackgroundTasks
):
    user = await deps.get_current_user(request)
    if not user:
        return RedirectResponse(url="/auth/login", status_code=303)

    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    item = await get_item(db, user["id"], item_id)
    if not item:
        return HTMLResponse(
            content="<div style='font-family:sans-serif;max-width:40rem;"
            "margin:4rem auto;text-align:center;'>"
            "<h2>Article not found</h2>"
            "<p>It may have been deleted.</p>"
            "<p><a href='/'>Back to Library</a></p></div>",
            status_code=404,
        )

    background_tasks.add_task(_log_open_safely, db, user["id"], item_id)

    # One-shot confirmation after Mark as Read / Unread (see /items/{id}/read).
    read_flash = None
    flash_cookie = request.cookies.get("read_flash")
    if flash_cookie in ("read", "unread"):
        read_flash = flash_cookie

    clean_html, suggestions, highlights = await asyncio.gather(
        get_item_clean_html(
            db, env, user["id"], item_id, scope=deps.get_scope(request), item=item
        ),
        list_pending_suggestions(db, user["id"], item_id=item_id),
        list_highlights(db, user["id"], item_id),
    )
    tag_styles = tag_styles_for(item.get("tags") or [])
    template = jinja_env.get_template("reader.html")
    html = template.render(
        current_user=user,
        item=item,
        clean_html=clean_html,
        tag_styles=tag_styles,
        suggestions=suggestions,
        highlights=highlights,
        read_flash=read_flash,
        hide_mobile_nav=True,
    )
    response = HTMLResponse(content=html)
    if flash_cookie:
        response.delete_cookie(
            "read_flash", path="/", secure=True, httponly=True, samesite="lax"
        )
    return response


@router.get("/items/{item_id}/card", response_class=HTMLResponse)
async def item_card(request: Request, item_id: str):
    """Single card fragment for htmx polling of extracting items."""
    user = await deps.get_current_user(request)
    if not user:
        return HTMLResponse("<p>Please log in</p>", status_code=401)
    db = deps.get_db(request)
    item = await get_item(db, user["id"], item_id)
    if not item:
        return HTMLResponse(content="", status_code=404)
    tag_styles = tag_styles_for(item.get("tags") or [])
    template = jinja_env.get_template("partials/item_card.html")
    return HTMLResponse(content=template.render(item=item, tag_styles=tag_styles))


@router.post("/notes")
async def create_note_form(
    request: Request,
    title: str = Form(""),
    content: str = Form(...),
    tags: str = Form(""),
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    tag_list = [t.strip() for t in tags.split(",") if t.strip()]
    note = await save_note(
        db, env, user["id"], title, content, tag_list, scope=deps.get_scope(request)
    )
    return RedirectResponse(url=f"/items/{note['id']}", status_code=303)


@router.post("/items/{item_id}/pin", response_class=HTMLResponse)
async def toggle_pin_route(request: Request, item_id: str):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    new_state = await toggle_pin_item(db, user["id"], item_id)
    if new_state is None:
        raise HTTPException(status_code=404, detail="Item not found")
    if request.headers.get("hx-request"):
        item = await get_item(db, user["id"], item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        tag_styles = tag_styles_for(item.get("tags") or [])
        template = jinja_env.get_template("partials/item_card.html")
        return HTMLResponse(content=template.render(item=item, tag_styles=tag_styles))
    referer = request.headers.get("referer")
    fallback = "/items/" + item_id
    dest = fallback
    if referer:
        parsed_ref = urlparse(referer)
        req_host = (request.url.netloc or "").lower()
        ref_host = (parsed_ref.netloc or "").lower()
        if not ref_host or ref_host == req_host:
            candidate = parsed_ref.path + (
                "?" + parsed_ref.query if parsed_ref.query else ""
            )
            if _is_safe_path(candidate):
                dest = candidate
    return RedirectResponse(url=dest, status_code=303)


@router.post("/items/{item_id}/notes", response_class=HTMLResponse)
async def update_notes_route(
    request: Request, item_id: str, user_notes: str = Form(""), next: str = Form("")
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    scope = deps.get_scope(request)
    try:
        ok = await update_user_notes(
            db, user["id"], item_id, user_notes, env=env, scope=scope
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not ok:
        raise HTTPException(status_code=404, detail="Item not found")
    if request.headers.get("hx-request"):
        item = await get_item(db, user["id"], item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        tag_styles = tag_styles_for(item.get("tags") or [])
        template = jinja_env.get_template("partials/item_card.html")
        return HTMLResponse(content=template.render(item=item, tag_styles=tag_styles))
    fallback = "/items/" + item_id
    return RedirectResponse(url=_safe_next(next, default=fallback), status_code=303)


@router.post("/items/{item_id}/archive", response_class=HTMLResponse)
async def archive_route(request: Request, item_id: str):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    ok = await archive_item(db, user["id"], item_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Item not found")
    if request.headers.get("hx-request"):
        return HTMLResponse(content="")
    return RedirectResponse(url="/", status_code=303)


@router.post("/items/{item_id}/unarchive", response_class=HTMLResponse)
async def unarchive_route(request: Request, item_id: str):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    ok = await unarchive_item(db, user["id"], item_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Item not found")
    if request.headers.get("hx-request"):
        item = await get_item(db, user["id"], item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        tag_styles = tag_styles_for(item.get("tags") or [])
        template = jinja_env.get_template("partials/item_card.html")
        return HTMLResponse(content=template.render(item=item, tag_styles=tag_styles))
    return RedirectResponse(url="/", status_code=303)


def _referer_redirect(
    request: Request, fallback: str, flash: str | None = None
) -> RedirectResponse:
    """No-JS fallback for card/reader POSTs: back to the same-origin referer.

    `flash` is stored in a one-shot cookie the reader turns into an inline
    confirmation (with undo) on the next render.
    """
    dest = fallback
    referer = request.headers.get("referer")
    if referer:
        parsed_ref = urlparse(referer)
        req_host = (request.url.netloc or "").lower()
        ref_host = (parsed_ref.netloc or "").lower()
        if not ref_host or ref_host == req_host:
            candidate = parsed_ref.path + (
                "?" + parsed_ref.query if parsed_ref.query else ""
            )
            if _is_safe_path(candidate):
                dest = candidate
    response = RedirectResponse(url=dest, status_code=303)
    if flash:
        # One-shot flash: the reader renders it server side, so no JS reads
        # this cookie (HttpOnly is safe).
        response.set_cookie(
            "read_flash",
            flash,
            max_age=60,
            path="/",
            secure=True,
            httponly=True,
            samesite="lax",
        )
    return response


@router.post("/items/{item_id}/read", response_class=HTMLResponse)
async def mark_read_route(request: Request, item_id: str):
    """Mark as Read sets the read state only: archive stays a separate action."""
    user = await deps.require_user(request)
    db = deps.get_db(request)
    ok = await mark_item_read(db, user["id"], item_id)
    if not ok:
        # False means "missing" or "archived": an archived item stays archived.
        item = await get_item(db, user["id"], item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        raise HTTPException(status_code=409, detail=ARCHIVED_READ_CONFLICT)
    if request.headers.get("hx-request"):
        item = await get_item(db, user["id"], item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        tag_styles = tag_styles_for(item.get("tags") or [])
        template = jinja_env.get_template("partials/item_card.html")
        return HTMLResponse(
            content=template.render(item=item, tag_styles=tag_styles, just_read="read")
        )
    return _referer_redirect(request, "/", flash="read")


@router.post("/items/{item_id}/unread", response_class=HTMLResponse)
async def mark_unread_route(request: Request, item_id: str):
    """Mark as Unread reverts the read state."""
    user = await deps.require_user(request)
    db = deps.get_db(request)
    ok = await mark_item_unread(db, user["id"], item_id)
    if not ok:
        # False means "missing" or "archived": an archived item stays archived.
        item = await get_item(db, user["id"], item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        raise HTTPException(status_code=409, detail=ARCHIVED_READ_CONFLICT)
    if request.headers.get("hx-request"):
        item = await get_item(db, user["id"], item_id)
        if not item:
            raise HTTPException(status_code=404, detail="Item not found")
        tag_styles = tag_styles_for(item.get("tags") or [])
        template = jinja_env.get_template("partials/item_card.html")
        return HTMLResponse(content=template.render(item=item, tag_styles=tag_styles))
    return _referer_redirect(request, "/", flash="unread")


@router.get("/items/{item_id}/markdown")
async def item_markdown(request: Request, item_id: str):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    item = await get_item(db, user["id"], item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    return Response(content=build_ai_markdown(item), media_type="text/markdown")


@router.get("/items/{item_id}/next-unread")
async def next_unread_item_route(
    request: Request,
    item_id: str,
    from_: str | None = Query(None, alias="from"),
):
    """Return the next unread item ID following item_id in library browse order."""
    user = await deps.require_user(request)
    db = deps.get_db(request)
    item = await get_item(db, user["id"], item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")

    category = None
    tag = None
    if from_:
        try:
            parsed = urlsplit(from_)
            qs = parse_qs(parsed.query)
            if "category" in qs and qs["category"]:
                category = qs["category"][0]
            if "tag" in qs and qs["tag"]:
                tag = qs["tag"][0]
        except Exception:
            pass

    next_id = await get_next_unread_item_id(
        db, user["id"], item_id, category=category, tag=tag
    )
    return JSONResponse(content={"next_item_id": next_id})


@router.post("/save")
async def save_form(
    request: Request,
    url: str = Form(...),
    tags: str = Form(""),
    view: str = Form(""),
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    env = deps.get_env_from_request(request)

    clean_url = extract_url(url)
    if not clean_url:
        logger.warning(f"Save validation failed: invalid URL '{url}'")
        raise HTTPException(status_code=400, detail="Invalid URL")

    tag_list = [t.strip() for t in tags.split(",") if t.strip()]
    await save_item(
        db, env, user["id"], clean_url, tag_list, scope=deps.get_scope(request)
    )
    # The library comes back in the layout the save was made from. Only the
    # three known layouts are accepted, so the value in the URL is a
    # constant, never the raw form value.
    view_param = LIBRARY_VIEW_PARAMS.get(view or "")
    dest = f"/?view={view_param}" if view_param else "/"
    return RedirectResponse(url=dest, status_code=303)


@router.get("/save-popup", response_class=HTMLResponse)
async def save_popup_get(request: Request, url: str = "", title: str = ""):
    clean_url = extract_url(url) or url.strip()
    user = await deps.get_current_user(request)
    if not user:
        dest = "/save-popup?" + urlencode({"url": clean_url, "title": title})
        return RedirectResponse(
            url="/auth/login?" + urlencode({"next": dest}), status_code=303
        )
    template = jinja_env.get_template("save_popup.html")
    db = deps.get_db(request)
    recent_tags = [r["name"] for r in await suggest_tags(db, user["id"], "", limit=5)]
    html = template.render(
        url=clean_url, title=title, success=False, source="", recent_tags=recent_tags
    )
    return HTMLResponse(content=html)


@router.post("/save-popup", response_class=HTMLResponse)
async def save_popup_post(
    request: Request,
    url: str = Form(""),
    title: str = Form(""),
    content: str = Form(""),
    tags: str = Form(""),
    source: str = Form(""),
    mode: str = Form(""),
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    tag_list = [t.strip() for t in tags.split(",") if t.strip()]
    template = jinja_env.get_template("save_popup.html")

    if mode == "note" or not url.strip():
        if not content.strip() and not title.strip():
            raise HTTPException(
                status_code=400, detail="URL or note content is required"
            )
        await save_note(
            db,
            env,
            user["id"],
            title,
            content,
            tag_list,
            scope=deps.get_scope(request),
        )
        html = template.render(
            is_note=True,
            url="",
            title=title,
            content=content,
            success=True,
            source=source,
        )
        return HTMLResponse(content=html)

    clean_url = extract_url(url)
    if not clean_url:
        logger.warning(f"Save popup validation failed: invalid URL '{url}'")
        raise HTTPException(status_code=400, detail="Invalid URL")
    await save_item(
        db,
        env,
        user["id"],
        clean_url,
        tag_list,
        title=title,
        scope=deps.get_scope(request),
    )
    html = template.render(
        is_note=False, url=clean_url, title=title, success=True, source=source
    )
    return HTMLResponse(content=html)


# ==========================================
# Tags management + suggestion review
# ==========================================


@router.get("/tags", response_class=HTMLResponse)
async def tags_page(request: Request):
    user = await deps.get_current_user(request)
    if not user:
        return RedirectResponse(url="/auth/login", status_code=303)
    db = deps.get_db(request)
    tags, suggestions, rules, suggested_rules = await asyncio.gather(
        list_user_tags(db, user["id"]),
        list_pending_suggestions(db, user["id"]),
        list_rules(db, user["id"]),
        suggest_rules(db, user["id"]),
    )
    tag_styles = tag_styles_for([t["name"] for t in tags])
    template = jinja_env.get_template("tags.html")
    html = template.render(
        current_user=user,
        tags=tags,
        tag_styles=tag_styles,
        suggestions=suggestions,
        rules=rules,
        suggested_rules=suggested_rules,
        active_nav="tags",
    )
    return HTMLResponse(content=html)


@router.get("/stats", response_class=HTMLResponse)
async def stats_page(request: Request):
    user = await deps.get_current_user(request)
    if not user:
        return RedirectResponse(url="/auth/login", status_code=303)
    db = deps.get_db(request)
    stats = await get_user_stats(db, user["id"])
    day_scores: dict = stats.get("day_scores", {})
    breakdown: dict = stats.get("day_breakdown", {})
    median = stats.get("median_active_day", 0.0)

    def _day_title(iso: str, score: int) -> str:
        parts = []
        counts = breakdown.get(iso, {})
        if counts.get("save"):
            parts.append(f"saved {counts['save']}")
        if counts.get("open"):
            parts.append(f"read {counts['open']}")
        if counts.get("archive"):
            parts.append(f"triaged {counts['archive']}")
        suffix = f" ({', '.join(parts)})" if parts else ""
        return f"{iso}: {score} pts{suffix}"

    today = datetime.datetime.now(datetime.timezone.utc).date()
    # Year grid: trailing 365 days, columns are Mon-Sun weeks (~53x7).
    start = today - datetime.timedelta(days=364)
    grid_start = start - datetime.timedelta(days=start.weekday())
    weeks: list[list[dict]] = []
    cursor = grid_start
    while cursor <= today:
        week = []
        for _ in range(7):
            iso = cursor.isoformat()
            in_future = cursor > today
            in_range = cursor >= start and not in_future
            score = day_scores.get(iso, 0) if in_range else 0
            week.append(
                {
                    "date": iso,
                    "score": score,
                    "cls": intensity_bucket(score, median),
                    "in_range": in_range,
                    "title": _day_title(iso, score),
                }
            )
            cursor += datetime.timedelta(days=1)
        weeks.append(week)
        if len(weeks) > 60:
            break
    # Current-week strip: last 7 days ending today (UTC).
    week_strip = []
    for n in range(6, -1, -1):
        day = today - datetime.timedelta(days=n)
        iso = day.isoformat()
        score = day_scores.get(iso, 0)
        week_strip.append(
            {
                "date": iso,
                "label": day.strftime("%a"),
                "score": score,
                "cls": intensity_bucket(score, median),
                "is_today": n == 0,
                "title": _day_title(iso, score),
            }
        )
    week_rhythm = stats.get("week_rhythm", [])
    max_rhythm_action = 0
    for w in week_rhythm:
        for action in ("save", "open", "archive"):
            if w.get(action, 0) > max_rhythm_action:
                max_rhythm_action = w[action]
    template = jinja_env.get_template("stats.html")
    return HTMLResponse(
        content=template.render(
            current_user=user,
            stats=stats,
            active_nav="stats",
            weeks=weeks,
            week_strip=week_strip,
            max_rhythm_action=max_rhythm_action,
        )
    )


@router.post("/tags/create")
async def tags_create(request: Request, name: str = Form("")):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    await create_tag(db, user["id"], name)
    return RedirectResponse(url="/tags", status_code=303)


@router.post("/tags/rename")
async def tags_rename(
    request: Request, old_name: str = Form(""), new_name: str = Form("")
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    await rename_tag(db, user["id"], old_name, new_name)
    if request.headers.get("hx-request"):
        return HTMLResponse(content=await _render_tags_list(db, user["id"]))
    return RedirectResponse(url="/tags", status_code=303)


@router.post("/tags/delete")
async def tags_delete(request: Request, name: str = Form("")):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    await delete_tag(db, user["id"], name)
    if request.headers.get("hx-request"):
        return HTMLResponse(content=await _render_tags_list(db, user["id"]))
    return RedirectResponse(url="/tags", status_code=303)


@router.get("/tags/suggest")
async def tags_suggest(request: Request, q: str = "", exclude: str = ""):
    user = await deps.get_current_user(request)
    if not user:
        raise HTTPException(status_code=401, detail="Login required")
    db = deps.get_db(request)
    return await suggest_tags(
        db, user["id"], q, [e for e in exclude.split(",") if e.strip()]
    )


@router.post("/tags/merge")
async def tags_merge(
    request: Request, old_names: str = Form(""), new_name: str = Form("")
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    names = [n.strip() for n in old_names.split(",") if n.strip()]
    await merge_tags(db, user["id"], names, new_name)
    if request.headers.get("hx-request"):
        return HTMLResponse(content=await _render_tags_list(db, user["id"]))
    return RedirectResponse(url="/tags", status_code=303)


@router.post("/tags/prune")
async def tags_prune(request: Request):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    await prune_unused_tags(db, user["id"])
    if request.headers.get("hx-request"):
        return HTMLResponse(content=await _render_tags_list(db, user["id"]))
    return RedirectResponse(url="/tags", status_code=303)


@router.post("/tags/rules/create")
async def tag_rule_create(
    request: Request,
    field: str = Form(""),
    substr: str = Form(""),
    tag: str = Form(""),
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    await create_rule(db, user["id"], field, substr, tag)
    return RedirectResponse(url="/tags", status_code=303)


@router.post("/tags/rules/delete")
async def tag_rule_delete(request: Request, rule_id: str = Form("")):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    await delete_rule(db, user["id"], rule_id)
    return RedirectResponse(url="/tags", status_code=303)


@router.post("/tags/rules/suggestions/dismiss")
async def tag_rule_suggestion_dismiss(request: Request, key: str = Form("")):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    clean = (key or "").strip()
    if clean:
        await db.execute(
            "INSERT OR IGNORE INTO rule_suggestion_dismissals (user_id, key)"
            " VALUES (?, ?);",
            (user["id"], clean),
        )
    return RedirectResponse(url="/tags", status_code=303)


@router.post("/items/bulk-tags")
async def items_bulk_tags(
    request: Request,
    item_ids: list[str] = Form([]),
    add: str = Form(""),
    remove: str = Form(""),
    next: str = Form("/"),
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    await bulk_update_tags(
        db,
        user["id"],
        item_ids,
        [t for t in add.split(",") if t.strip()],
        [t for t in remove.split(",") if t.strip()],
    )
    return RedirectResponse(url=_safe_next(next), status_code=303)


@router.post("/items/{item_id}/tags", response_class=HTMLResponse)
async def item_tags_update(
    request: Request,
    item_id: str,
    add: str = Form(""),
    remove: str = Form(""),
):
    # htmx tag assignment: returns the re-rendered card (HTML, not JSON).
    user = await deps.require_user(request)
    db = deps.get_db(request)
    if add.strip():
        await add_tags_to_item(
            db, user["id"], item_id, [t for t in add.split(",") if t.strip()]
        )
    if remove.strip():
        await remove_tags_from_item(
            db, user["id"], item_id, [t for t in remove.split(",") if t.strip()]
        )
    item = await get_item(db, user["id"], item_id)
    if not item:
        raise HTTPException(status_code=404, detail="Item not found")
    tag_styles = tag_styles_for(item.get("tags") or [])
    template = jinja_env.get_template("partials/item_card.html")
    return HTMLResponse(content=template.render(item=item, tag_styles=tag_styles))


@router.post("/items/{item_id}/suggestions/{sugg_id}/accept")
async def suggestion_accept(
    request: Request, item_id: str, sugg_id: str, next: str = Form("/tags")
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    ok = await accept_suggestion(db, user["id"], sugg_id)
    if not ok:
        return HTMLResponse(content="<p>Suggestion not found.</p>", status_code=404)
    back = _safe_next(next)
    return RedirectResponse(url=back if back != "/" else "/tags", status_code=303)


@router.post("/items/{item_id}/suggestions/{sugg_id}/dismiss")
async def suggestion_dismiss(
    request: Request, item_id: str, sugg_id: str, next: str = Form("/tags")
):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    ok = await dismiss_suggestion(db, user["id"], sugg_id)
    if not ok:
        return HTMLResponse(content="<p>Suggestion not found.</p>", status_code=404)
    back = _safe_next(next)
    return RedirectResponse(url=back if back != "/" else "/tags", status_code=303)


@router.get("/share", response_class=HTMLResponse)
async def share_target(
    request: Request, url: str = "", title: str = "", text: str = ""
):
    """Web Share Target (PWA): pre-filled save sheet for shared links."""
    dest = "/share?" + urlencode({"url": url, "title": title, "text": text})
    user = await deps.get_current_user(request)
    if not user:
        return RedirectResponse(
            url="/auth/login?" + urlencode({"next": dest}), status_code=303
        )
    # Android/iOS often puts the link in text instead of url or shares mixed text.
    target = extract_url(url) or extract_url(text)
    clean_text = text.strip()
    clean_title = title.strip()
    if not target and not clean_text and not clean_title:
        return RedirectResponse(url="/", status_code=303)
    template = jinja_env.get_template("save_popup.html")
    db = deps.get_db(request)
    recent_tags = [r["name"] for r in await suggest_tags(db, user["id"], "", limit=5)]
    is_note = not target
    html = template.render(
        is_note=is_note,
        url=target or "",
        title=clean_title if is_note else title,
        content=clean_text if is_note else "",
        success=False,
        source="share",
        recent_tags=recent_tags,
    )
    return HTMLResponse(content=html)


@router.get("/share/saved", response_class=HTMLResponse)
async def share_saved(request: Request, url: str = ""):
    """Share-target success panel (GET so the form can location.replace() here).

    Replacing the form history entry means swipe-back exits the PWA instead
    of resurrecting the just-submitted form.
    """
    user = await deps.get_current_user(request)
    if not user:
        dest = "/share/saved?" + urlencode({"url": url})
        return RedirectResponse(
            url="/auth/login?" + urlencode({"next": dest}), status_code=303
        )
    template = jinja_env.get_template("save_popup.html")
    html = template.render(url=url, title="", success=True, source="share")
    return HTMLResponse(content=html)


# ==========================================
# Trash: restore a deleted item, or delete it forever
# ==========================================

# Trashed items per page in the Trash view.
TRASH_PAGE_SIZE = 50


@router.get("/trash", response_class=HTMLResponse)
async def trash_page(request: Request, page: int = 1):
    user = await deps.get_current_user(request)
    if not user:
        return RedirectResponse(url="/auth/login", status_code=303)
    db = deps.get_db(request)
    page = max(page, 1)
    # One extra row tells the template whether an older page exists.
    rows = await list_trash(
        db, user["id"], limit=TRASH_PAGE_SIZE + 1, offset=(page - 1) * TRASH_PAGE_SIZE
    )
    has_more = len(rows) > TRASH_PAGE_SIZE
    items = rows[:TRASH_PAGE_SIZE]
    template = jinja_env.get_template("trash.html")
    html = template.render(
        current_user=user,
        items=items,
        active_nav="trash",
        page=page,
        has_more=has_more,
    )
    return HTMLResponse(content=html)


_is_same_origin = is_same_origin


@router.post("/items/{item_id}/trash", response_class=HTMLResponse)
async def trash_item_route(request: Request, item_id: str):
    """No-JS form fallback for moving an item to the Trash."""
    if not _is_same_origin(request):
        raise HTTPException(status_code=403, detail="Invalid Origin")
    user = await deps.require_user(request)
    db = deps.get_db(request)
    if not await trash_item(db, user["id"], item_id):
        raise HTTPException(status_code=404, detail="Item not found")
    if request.headers.get("hx-request"):
        return HTMLResponse(content="")
    return _referer_redirect(request, "/cleanup")


@router.post("/items/{item_id}/restore", response_class=HTMLResponse)
async def restore_item_route(request: Request, item_id: str):
    user = await deps.require_user(request)
    db = deps.get_db(request)
    if not await restore_item(db, user["id"], item_id):
        raise HTTPException(status_code=404, detail="Item not found")
    return RedirectResponse(url="/trash", status_code=303)


@router.post("/items/{item_id}/delete-forever", response_class=HTMLResponse)
async def delete_forever_route(request: Request, item_id: str):
    """The only permanent delete path: the row, the snapshots and the vectors."""
    user = await deps.require_user(request)
    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    if not await delete_item(
        db, env, user["id"], item_id, scope=deps.get_scope(request)
    ):
        raise HTTPException(status_code=404, detail="Item not found")
    return RedirectResponse(url="/trash", status_code=303)


# ==========================================
# Highlights: create, list (in reader), delete
# ==========================================


@router.post("/items/{item_id}/highlights", response_class=HTMLResponse)
async def create_highlight_route(
    request: Request,
    item_id: str,
    text: str = Form(...),
    note: str = Form(""),
    color: str = Form(""),
    start_offset: int = Form(0),
    end_offset: int = Form(0),
):
    """Create a highlight on an item. Returns the highlight list fragment for htmx,
    or redirects for no-JS fallback."""
    if not _is_same_origin(request):
        raise HTTPException(status_code=403, detail="Invalid Origin")
    user = await deps.require_user(request)
    db = deps.get_db(request)

    text = text.strip()
    note = note.strip()
    color = color.strip()

    # Validate quote length
    if not text or len(text) > MAX_HIGHLIGHT_TEXT:
        raise HTTPException(
            status_code=422, detail=f"Quote must be 1-{MAX_HIGHLIGHT_TEXT} characters"
        )

    # Validate note and color lengths
    if note and len(note) > MAX_HIGHLIGHT_NOTE:
        raise HTTPException(
            status_code=422,
            detail=f"Note must be at most {MAX_HIGHLIGHT_NOTE} characters",
        )
    if color and len(color) > MAX_HIGHLIGHT_COLOR:
        raise HTTPException(
            status_code=422,
            detail=f"Color must be at most {MAX_HIGHLIGHT_COLOR} characters",
        )

    # Validate the item exists and read content_text
    row = await db.query_first(
        "SELECT content_text FROM items"
        " WHERE id = ? AND user_id = ? AND deleted_at IS NULL;",
        (item_id, user["id"]),
    )
    if not row:
        raise HTTPException(status_code=404, detail="Item not found")

    content_text = row["content_text"] or ""
    content_len = len(content_text)

    if start_offset < 0 or start_offset > content_len:
        raise HTTPException(status_code=422, detail="Invalid start offset")
    if end_offset < start_offset:
        raise HTTPException(status_code=422, detail="Invalid end offset")

    if content_text:
        resolved = resolve_highlight_offsets(
            content_text, text, start_offset, end_offset
        )
        if resolved is None:
            if end_offset > content_len:
                raise HTTPException(status_code=422, detail="Invalid end offset")
            raise HTTPException(
                status_code=422,
                detail="Quote does not match content at given offsets",
            )
        start_offset, end_offset = resolved
        text = content_text[start_offset:end_offset]
    else:
        if end_offset > 0:
            raise HTTPException(status_code=422, detail="Invalid end offset")
        end_offset = start_offset + len(text)

    highlight = await create_highlight(
        db,
        user["id"],
        item_id,
        text,
        start_offset,
        end_offset,
        note=note if note else None,
        color=color if color else None,
    )
    if not highlight:
        raise HTTPException(status_code=404, detail="Item not found")

    if request.headers.get("hx-request"):
        # Return the updated highlights list fragment
        highlights = await list_highlights(db, user["id"], item_id)
        template = jinja_env.get_template("partials/highlights_list.html")
        return HTMLResponse(
            content=template.render(highlights=highlights, item_id=item_id)
        )

    # No-JS fallback: redirect back to reader
    return RedirectResponse(url="/items/" + item_id, status_code=303)


@router.post(
    "/items/{item_id}/highlights/{highlight_id}/delete",
    response_class=HTMLResponse,
)
async def delete_highlight_route(request: Request, item_id: str, highlight_id: str):
    """Delete a highlight. Returns the updated highlights list fragment for htmx,
    or redirects for no-JS fallback."""
    if not _is_same_origin(request):
        raise HTTPException(status_code=403, detail="Invalid Origin")
    user = await deps.require_user(request)
    db = deps.get_db(request)

    # The highlight must belong to the item in the URL: the htmx fragment
    # below lists the highlights of that item.
    ok = await delete_highlight(db, user["id"], highlight_id, item_id)
    if not ok:
        raise HTTPException(status_code=404, detail="Highlight not found")

    if request.headers.get("hx-request"):
        highlights = await list_highlights(db, user["id"], item_id)
        template = jinja_env.get_template("partials/highlights_list.html")
        return HTMLResponse(
            content=template.render(highlights=highlights, item_id=item_id)
        )

    return RedirectResponse(url="/items/" + item_id, status_code=303)


# ==========================================
# Clean up: duplicates, failed extractions, dead links, untagged items
# ==========================================

# The four ?kind= tabs, in tab order. Each maps to the find_cleanup
# category of the same name, so the view stays a read-only report.
CLEANUP_KINDS = ("duplicates", "failed_extraction", "dead_links", "untagged")
CLEANUP_LABELS = {
    "duplicates": "Duplicates",
    "failed_extraction": "Failed extractions",
    "dead_links": "Dead links",
    "untagged": "Untagged",
}
# The summary noun after "We found N ...": every phrase pluralizes with a
# bare "s", so the count line works for 1 and for many.
CLEANUP_SUMMARIES = {
    "duplicates": "duplicate group",
    "failed_extraction": "failed extraction",
    "dead_links": "dead link",
    "untagged": "untagged item",
}
CLEANUP_EMPTY_COPY = {
    "duplicates": "We found no duplicate items.",
    "failed_extraction": "We found no failed extractions.",
    "dead_links": "We found no dead links.",
    "untagged": "We found no untagged items.",
}

# Clean up rows per page (the Trash view's fixed page size).
CLEANUP_PAGE_SIZE = 20


@router.get("/cleanup", response_class=HTMLResponse)
async def cleanup_page(request: Request, kind: str = "duplicates", page: int = 1):
    """The web view over find_cleanup: what could be tidied, never changed.

    Rows are the ordinary item card, so every action reuses an existing
    route: the title opens the reader (our copy, not the origin), the card
    buttons move to Trash, visit the origin, or tag the item.
    """
    user = await deps.get_current_user(request)
    if not user:
        return RedirectResponse(url="/auth/login", status_code=303)
    db = deps.get_db(request)
    clean_kind = (kind or "").strip().lower()
    if clean_kind not in CLEANUP_KINDS:
        clean_kind = "duplicates"
    page = max(page, 1)
    # One entry beyond the page tells the template an older page exists
    # (the Trash view's extra-row trick). shortcut: a duplicate group
    # lists at most 10 ids (the model's MCP payload cap), so a bigger
    # group surfaces only its first 10 members; raise it when the web
    # needs full groups.
    report = await find_cleanup(
        db,
        user["id"],
        categories=list(CLEANUP_KINDS),
        limit=page * CLEANUP_PAGE_SIZE + 1,
    )
    kind_report = report[clean_kind]
    ids: list[str] = []
    if clean_kind == "duplicates":
        # One entry per group of duplicate urls: flatten so every listed
        # duplicate gets a row (a group's members stay adjacent).
        seen: set[str] = set()
        for group in kind_report["items"]:
            for iid in group.get("ids", []):
                if iid not in seen:
                    seen.add(iid)
                    ids.append(iid)
    else:
        ids = [entry["id"] for entry in kind_report["items"]]

    start = (page - 1) * CLEANUP_PAGE_SIZE
    page_ids = ids[start : start + CLEANUP_PAGE_SIZE]
    has_more = len(ids) > start + CLEANUP_PAGE_SIZE
    # Fetch in exactly two batched queries
    rows = await get_items_by_ids(db, user["id"], page_ids)
    items = [item for item in rows if item]
    tag_styles = tag_styles_for([t for item in items for t in (item.get("tags") or [])])

    template = jinja_env.get_template("cleanup.html")
    html = template.render(
        current_user=user,
        kind=clean_kind,
        items=items,
        count=kind_report["count"],
        counts={k: report[k]["count"] for k in CLEANUP_KINDS},
        tag_styles=tag_styles,
        active_nav="cleanup",
        page=page,
        has_more=has_more,
        summary=CLEANUP_SUMMARIES[clean_kind],
        empty_copy=CLEANUP_EMPTY_COPY[clean_kind],
        labels=CLEANUP_LABELS,
    )
    return HTMLResponse(content=html)


# ==========================================
# Import status polling, detail view, and retry
# ==========================================


@router.get("/imports/{import_id}/status", response_class=HTMLResponse)
async def import_status_partial(request: Request, import_id: str):
    """Owner-scoped htmx partial for live import progress polling."""
    user = await deps.get_current_user(request)
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    db = deps.get_db(request)
    record = await get_import(db, user["id"], import_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Import not found")
    template = jinja_env.get_template("partials/import_status_card.html")
    return HTMLResponse(content=template.render(record=record))


@router.get("/imports/{import_id}", response_class=HTMLResponse)
async def import_detail_page(request: Request, import_id: str):
    """Owner-scoped detail page listing queued links, skipped links, and attachments."""
    user = await deps.get_current_user(request)
    if not user:
        return RedirectResponse(url="/auth/login", status_code=303)
    db = deps.get_db(request)
    detail = await get_import_detail(db, user["id"], import_id)
    if detail is None:
        raise HTTPException(status_code=404, detail="Import not found")
    retry_status = (request.query_params.get("retry") or "").strip().lower()
    template = jinja_env.get_template("import_detail.html")
    return HTMLResponse(
        content=template.render(
            current_user=user,
            record=detail["import"],
            detail=detail,
            skip_reason_labels=SKIP_REASON_LABELS,
            retry_status=retry_status,
            active_nav="settings",
        )
    )


@router.post("/imports/{import_id}/items/{row_id}/retry")
async def retry_import_item_route(request: Request, import_id: str, row_id: str):
    """CSRF-protected retry of one failed or queue_failed import link row."""
    if not _is_same_origin(request):
        raise HTTPException(status_code=403, detail="Invalid Origin")
    user = await deps.require_user(request)
    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    record = await get_import(db, user["id"], import_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Import not found")

    res = await retry_import_item(
        db,
        env,
        user["id"],
        import_id,
        row_id,
        providers=deps.get_providers(request),
        scope=deps.get_scope(request),
    )
    if res["status"] == "not_found":
        raise HTTPException(status_code=404, detail=res["error"])
    if res["status"] == "not_retryable":
        raise HTTPException(status_code=409, detail=res["error"])

    if "application/json" in (request.headers.get("accept") or ""):
        status_code = 200 if res.get("ok") else 502
        return JSONResponse(content=res, status_code=status_code)

    dest = _safe_next(
        "/imports/"
        + quote(str(record["id"]), safe="")
        + "?retry="
        + quote(str(res["status"]), safe=""),
        default="/settings",
    )
    return RedirectResponse(url=dest, status_code=303)


@router.post("/imports/{import_id}/retry")
async def retry_import_all_route(request: Request, import_id: str):
    """CSRF-protected bulk retry of all retryable link rows in an import."""
    if not _is_same_origin(request):
        raise HTTPException(status_code=403, detail="Invalid Origin")
    user = await deps.require_user(request)
    db = deps.get_db(request)
    env = deps.get_env_from_request(request)
    record = await get_import(db, user["id"], import_id)
    if record is None:
        raise HTTPException(status_code=404, detail="Import not found")

    res = await retry_all_failed_import_items(
        db,
        env,
        user["id"],
        import_id,
        providers=deps.get_providers(request),
        scope=deps.get_scope(request),
    )
    if res["status"] == "noop":
        raise HTTPException(status_code=409, detail="No retryable links found.")

    if "application/json" in (request.headers.get("accept") or ""):
        status_code = (
            200 if res.get("ok") else 207 if res["status"] == "partial" else 502
        )
        return JSONResponse(content=res, status_code=status_code)

    dest = _safe_next(
        "/imports/"
        + quote(str(record["id"]), safe="")
        + "?retry="
        + quote(str(res["status"]), safe=""),
        default="/settings",
    )
    return RedirectResponse(url=dest, status_code=303)
