# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Tests for the Listen text-to-speech reader feature (#176)."""

from keepfor.templating import jinja_env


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
