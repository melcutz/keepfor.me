# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Regression tests for literal LIKE wildcard escaping (issue #758)."""

import uuid

import pytest

from keepfor.auth.service import register_user
from keepfor.mcp.server import _smart_members
from keepfor.models.collections import create_collection, list_collections
from keepfor.models.items import add_tags_to_item, create_tag, get_item_tags, list_trash
from keepfor.models.tags import retag_by_query, search_tags, tag_filter_clause
from keepfor.search import engine as search_engine
from keepfor.search.engine import (
    _literal_symbol_hits,
    hybrid_search,
    list_items_compact,
    match_items,
    search_fts,
)


async def _create_user(db, email="wildcards@keepfor.me") -> dict:
    return await register_user(db, email, "password123")


async def _seed_item(
    db,
    user_id: str,
    *,
    url: str,
    title: str,
    content_text: str = "",
    deleted_at: str | None = None,
    tags: tuple[str, ...] = (),
) -> str:
    item_id = str(uuid.uuid4())
    await db.execute(
        "INSERT INTO items (id, user_id, url, canonical_url, title, content_text,"
        " status, deleted_at) VALUES (?, ?, ?, ?, ?, ?, 'saved', ?);",
        (item_id, user_id, url, url, title, content_text, deleted_at),
    )
    await db.execute(
        "INSERT INTO items_fts (item_id, user_id, title, content_text)"
        " VALUES (?, ?, ?, ?);",
        (item_id, user_id, title, content_text),
    )
    if tags:
        await add_tags_to_item(db, user_id, item_id, list(tags))
    return item_id


@pytest.mark.asyncio
async def test_library_search_escapes_percent_underscore_and_backslash(db):
    user = await _create_user(db)
    uid = user["id"]

    id_underscore = await _seed_item(
        db,
        uid,
        url="https://a_b.com/guide",
        title="Underscore Domain Guide",
        content_text="Notes for a_b site",
    )
    await _seed_item(
        db,
        uid,
        url="https://axb.com/guide",
        title="Wildcard Trap Domain",
        content_text="Notes for axb site",
    )
    id_percent_url = await _seed_item(
        db,
        uid,
        url="https://shop.example/50%",
        title="Half Price URL",
        content_text="Special deal link",
    )
    await _seed_item(
        db,
        uid,
        url="https://shop.example/500",
        title="Five Hundred URL",
        content_text="Regular catalog link",
    )
    id_backslash_url = await _seed_item(
        db,
        uid,
        url="https://files.example/dir\\sub",
        title="Backslash URL",
        content_text="Windows path example",
    )
    await _seed_item(
        db,
        uid,
        url="https://files.example/dirxsub",
        title="Backslash Trap URL",
        content_text="Other path example",
    )
    id_percent_title = await _seed_item(
        db,
        uid,
        url="https://deals.example/sale",
        title="Save 50% today",
        content_text="50% off all books",
    )
    await _seed_item(
        db,
        uid,
        url="https://other.example/unrelated",
        title="Unrelated gardening page",
        content_text="Gardening notes",
    )

    # _ in URL search must match literally, not as single-char wildcard
    res_under, _ = await hybrid_search(db, None, uid, "a_b.com")
    assert [it["id"] for it in res_under] == [id_underscore]

    # % in URL search must match literally, not as multi-char wildcard
    res_pct_url, _ = await hybrid_search(db, None, uid, "shop.example/50%")
    assert [it["id"] for it in res_pct_url] == [id_percent_url]

    # \ in URL search must match literally, not escape the next character
    res_bs_url, _ = await hybrid_search(db, None, uid, "files.example/dir\\sub")
    assert [it["id"] for it in res_bs_url] == [id_backslash_url]

    # 50% library search returns the matching item and not unrelated items
    res_50, _ = await hybrid_search(db, None, uid, "50%")
    assert [it["id"] for it in res_50] == [id_percent_title]


@pytest.mark.asyncio
async def test_search_fts_fallback_escapes_like_pattern(db, monkeypatch):
    user = await _create_user(db, "fallback@keepfor.me")
    uid = user["id"]

    id_match = await _seed_item(
        db,
        uid,
        url="https://example.com/alpha",
        title="Alpha Release",
        content_text="Alpha content",
    )
    await _seed_item(
        db,
        uid,
        url="https://example.com/beta",
        title="Beta Release",
        content_text="Beta content",
    )

    async def _boom(*args, **kwargs):
        raise RuntimeError("simulated FTS failure")

    monkeypatch.setattr(search_engine, "_word_hits", _boom)

    hits = await search_fts(db, uid, "alpha")
    assert [h["item_id"] for h in hits] == [id_match]


@pytest.mark.asyncio
async def test_literal_symbol_hits_escapes_wildcards_and_keeps_normal_symbols(db):
    user = await _create_user(db, "symbols@keepfor.me")
    uid = user["id"]

    id_cpp = await _seed_item(
        db,
        uid,
        url="https://cpp.example/1",
        title="Modern C++ Guide",
        content_text="Memory safety in C++",
        tags=("c++",),
    )
    await _seed_item(
        db,
        uid,
        url="https://plain.example/2",
        title="Plain Text Guide",
        content_text="No symbols here",
        tags=("plain",),
    )

    normal_hits = await _literal_symbol_hits(db, uid, "c++", limit=10)
    assert any(h["item_id"] == id_cpp for h in normal_hits)
    assert all(h["item_id"] == id_cpp for h in normal_hits)

    # A wildcard symbol passed directly must not match arbitrary items
    pct_hits = await _literal_symbol_hits(db, uid, "%", limit=10)
    assert pct_hits == []


@pytest.mark.asyncio
async def test_smart_collection_query_matches_wildcards_literally(db):
    user = await _create_user(db, "smart@keepfor.me")
    uid = user["id"]

    id_under = await _seed_item(
        db,
        uid,
        url="https://a_b.com/docs",
        title="a_b Docs",
        content_text="Docs",
    )
    await _seed_item(
        db,
        uid,
        url="https://axb.com/docs",
        title="axb Docs",
        content_text="Docs",
    )

    coll = await create_collection(db, uid, "Literal Host", query="a_b.com")
    assert coll is not None
    listed = await list_collections(db, uid)
    assert len(listed) == 1
    member_ids, total = await _smart_members(db, None, uid, listed[0], None)
    assert total == 1
    assert member_ids == [id_under]


@pytest.mark.asyncio
async def test_domain_filter_escapes_percent_underscore_and_backslash(db):
    user = await _create_user(db, "domain@keepfor.me")
    uid = user["id"]

    id_under_root = await _seed_item(db, uid, url="https://a_b.com/1", title="Root a_b")
    id_under_sub = await _seed_item(
        db, uid, url="https://sub.a_b.com/2", title="Sub a_b"
    )
    await _seed_item(db, uid, url="https://axb.com/3", title="Root axb")
    await _seed_item(db, uid, url="https://sub.axb.com/4", title="Sub axb")

    id_pct_root = await _seed_item(db, uid, url="https://a%b.com/5", title="Root a%b")
    id_pct_sub = await _seed_item(db, uid, url="https://sub.a%b.com/6", title="Sub a%b")
    await _seed_item(db, uid, url="https://azzzb.com/7", title="Root azzzb")
    await _seed_item(db, uid, url="https://sub.azzzb.com/8", title="Sub azzzb")

    id_bs_root = await _seed_item(db, uid, url="https://a\\b.com/9", title="Root a\\b")
    id_bs_sub = await _seed_item(
        db, uid, url="https://sub.a\\b.com/10", title="Sub a\\b"
    )
    await _seed_item(db, uid, url="https://ab.com/11", title="Root ab")
    await _seed_item(db, uid, url="https://sub.ab.com/12", title="Sub ab")

    id_norm_root = await _seed_item(
        db, uid, url="https://example.org/13", title="Root example"
    )
    id_norm_sub = await _seed_item(
        db, uid, url="https://docs.example.org/14", title="Sub example"
    )

    under_total, under_ids = await match_items(db, uid, domain="a_b.com")
    assert under_total == 2
    assert set(under_ids) == {id_under_root, id_under_sub}

    pct_rows = await list_items_compact(db, uid, domain="a%b.com")
    assert {r["id"] for r in pct_rows} == {id_pct_root, id_pct_sub}

    bs_rows = await list_items_compact(db, uid, domain="a\\b.com")
    assert {r["id"] for r in bs_rows} == {id_bs_root, id_bs_sub}

    # Normal domain filter behavior unchanged (root + subdomains)
    norm_total, norm_ids = await match_items(db, uid, domain="example.org")
    assert norm_total == 2
    assert set(norm_ids) == {id_norm_root, id_norm_sub}


@pytest.mark.asyncio
async def test_list_trash_escapes_percent_underscore_and_backslash(db):
    user = await _create_user(db, "trash@keepfor.me")
    uid = user["id"]
    now = "2026-10-01 12:00:00"

    id_pct_title = await _seed_item(
        db,
        uid,
        url="https://example.com/promo",
        title="Save 50% today",
        deleted_at=now,
    )
    id_pct_url = await _seed_item(
        db,
        uid,
        url="https://example.com/deal/100%",
        title="Full discount",
        deleted_at=now,
    )
    id_no_pct = await _seed_item(
        db,
        uid,
        url="https://example.com/500",
        title="Save 500 dollars",
        deleted_at=now,
    )
    id_under = await _seed_item(
        db,
        uid,
        url="https://example.com/u",
        title="a_b notes",
        deleted_at=now,
    )
    await _seed_item(
        db,
        uid,
        url="https://example.com/x",
        title="axb notes",
        deleted_at=now,
    )
    id_bs = await _seed_item(
        db,
        uid,
        url="https://example.com/bs",
        title="path\\file",
        deleted_at=now,
    )
    await _seed_item(
        db,
        uid,
        url="https://example.com/bs-trap",
        title="pathfile",
        deleted_at=now,
    )

    pct_50 = await list_trash(db, uid, query="50%")
    assert [r["id"] for r in pct_50] == [id_pct_title]

    only_pct = await list_trash(db, uid, query="%")
    assert {r["id"] for r in only_pct} == {id_pct_title, id_pct_url}

    under = await list_trash(db, uid, query="a_b")
    assert [r["id"] for r in under] == [id_under]

    bs = await list_trash(db, uid, query="path\\file")
    assert [r["id"] for r in bs] == [id_bs]

    # Normal trash search without wildcards still works
    normal = await list_trash(db, uid, query="500")
    assert [r["id"] for r in normal] == [id_no_pct]


@pytest.mark.asyncio
async def test_retag_by_query_escapes_percent_underscore_and_backslash(db):
    user = await _create_user(db, "retag@keepfor.me")
    uid = user["id"]

    id_pct = await _seed_item(
        db, uid, url="https://example.com/d1", title="50% off sale"
    )
    id_no_pct = await _seed_item(
        db, uid, url="https://example.com/d2", title="500 off sale"
    )
    id_under = await _seed_item(
        db, uid, url="https://example.com/u1", title="a_b project"
    )
    id_axb = await _seed_item(
        db, uid, url="https://example.com/u2", title="axb project"
    )
    id_bs = await _seed_item(db, uid, url="https://example.com/b1", title="back\\slash")
    id_bs_trap = await _seed_item(
        db, uid, url="https://example.com/b2", title="backslash"
    )
    id_tagged = await _seed_item(
        db,
        uid,
        url="https://example.com/t1",
        title="Tagged Item",
        tags=("inbox",),
    )

    # % query: dry-run and applied change must agree
    preview_pct = await retag_by_query(
        db, uid, query="50%", add=["discount"], dry_run=True
    )
    assert preview_pct["applied"] is False
    assert preview_pct["total_matched"] == 1
    assert preview_pct["match_count"] == 1
    assert preview_pct["sample"] == [id_pct]

    applied_pct = await retag_by_query(
        db, uid, query="50%", add=["discount"], dry_run=False
    )
    assert applied_pct["applied"] is True
    assert applied_pct["total_matched"] == 1
    assert applied_pct["match_count"] == 1
    assert applied_pct["sample"] == [id_pct]
    assert "discount" in await get_item_tags(db, uid, id_pct)
    assert "discount" not in await get_item_tags(db, uid, id_no_pct)

    # _ query: a_b must not match axb
    preview_under = await retag_by_query(
        db, uid, query="a_b", add=["underscore"], dry_run=True
    )
    assert preview_under["total_matched"] == 1
    assert preview_under["sample"] == [id_under]

    applied_under = await retag_by_query(
        db, uid, query="a_b", add=["underscore"], dry_run=False
    )
    assert applied_under["total_matched"] == 1
    assert "underscore" in await get_item_tags(db, uid, id_under)
    assert "underscore" not in await get_item_tags(db, uid, id_axb)

    # \ query: back\slash must not match backslash
    applied_bs = await retag_by_query(
        db, uid, query="back\\slash", add=["bs"], dry_run=False
    )
    assert applied_bs["total_matched"] == 1
    assert "bs" in await get_item_tags(db, uid, id_bs)
    assert "bs" not in await get_item_tags(db, uid, id_bs_trap)

    # Empty query with tag_clause still matches everything with that tag via %%
    tag_clause, tag_params = await tag_filter_clause(db, uid, tags_all=["inbox"])
    applied_tag = await retag_by_query(
        db,
        uid,
        query="",
        add=["triaged"],
        dry_run=False,
        tag_clause=tag_clause,
        tag_params=tuple(tag_params),
    )
    assert applied_tag["total_matched"] == 1
    assert "triaged" in await get_item_tags(db, uid, id_tagged)

    # Normal retag without wildcards continues to work
    normal_res = await retag_by_query(
        db, uid, query="500 off", add=["bulk"], dry_run=False
    )
    assert normal_res["total_matched"] == 1
    assert "bulk" in await get_item_tags(db, uid, id_no_pct)


@pytest.mark.asyncio
async def test_search_tags_escapes_percent_underscore_and_backslash(db):
    user = await _create_user(db, "tagsearch@keepfor.me")
    uid = user["id"]

    await create_tag(db, uid, "a_b", description="literal underscore")
    await create_tag(db, uid, "axb", description="trap tag")
    await create_tag(db, uid, "deals", description="save 50% off")
    await create_tag(db, uid, "slashes", description="dir\\sub path")
    await create_tag(db, uid, "plain", description="dirsub path")
    await create_tag(db, uid, "machine-learning", description="ml")

    pct_hits = await search_tags(db, uid, "50%")
    assert [t["name"] for t in pct_hits] == ["deals"]

    under_hits = await search_tags(db, uid, "a_b")
    assert [t["name"] for t in under_hits] == ["a_b"]

    bs_hits = await search_tags(db, uid, "dir\\sub")
    assert [t["name"] for t in bs_hits] == ["slashes"]

    # Normal separator-folded search still works
    normal_hits = await search_tags(db, uid, "machinelearning")
    assert [t["name"] for t in normal_hits] == ["machine-learning"]
