# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Claudiu Branzan

"""Offline checks for the browser extension store listing proposal (#208)."""

import json
import re
from collections import Counter
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
EXT_DIR = REPO_ROOT / "browser-extension"
STORE_DIR = EXT_DIR / "store"
PROPOSAL_PATH = STORE_DIR / "listing-proposal.md"
README_PATH = STORE_DIR / "README.md"
SHORT_DESC_PATH = STORE_DIR / "description-short.txt"
LONG_DESC_PATH = STORE_DIR / "description-long.txt"
MANIFEST_PATH = EXT_DIR / "manifest.json"

EXPECTED_PRIVACY_BLOCK = (
    "Privacy First:\n"
    "Keepfor does not track your browsing history, run analytics, display "
    "advertisements, or sell your data. Network communication occurs "
    "exclusively with your designated Keepfor server."
)


def _extract_table_proposed_value(proposal_text: str, field_prefix: str) -> str:
    """Extract the Proposed Value column from section 1's comparison table."""
    for line in proposal_text.splitlines():
        if not line.startswith("|"):
            continue
        cols = [c.strip() for c in line.strip("|").split("|")]
        if len(cols) >= 3 and field_prefix in cols[0]:
            val = cols[2].strip("`").strip()
            assert val, f"Empty proposed value for {field_prefix}"
            return val
    raise AssertionError(f"Could not find row for {field_prefix!r} in proposal table")


def test_proposal_doc_exists_and_is_linked_from_readme():
    assert PROPOSAL_PATH.is_file(), "listing-proposal.md is missing"
    readme = README_PATH.read_text(encoding="utf-8")
    assert "listing-proposal.md" in readme


def test_proposed_name_contains_keepfor_and_fits_both_stores():
    proposal = PROPOSAL_PATH.read_text(encoding="utf-8")
    proposed_name = _extract_table_proposed_value(proposal, "**Store Name**")
    manifest_name = _extract_table_proposed_value(
        proposal, '**Proposed `manifest.json` `"name"`**'
    )
    assert proposed_name == manifest_name
    assert "Keepfor" in proposed_name
    assert 0 < len(proposed_name) <= 45, (
        f"Proposed name exceeds AMO 45-char limit: {len(proposed_name)}"
    )


def test_proposed_short_and_manifest_descriptions_within_132_chars():
    short_desc = SHORT_DESC_PATH.read_text(encoding="utf-8").strip()
    assert 0 < len(short_desc) <= 132, (
        f"description-short.txt exceeds 132 chars: {len(short_desc)}"
    )

    proposal = PROPOSAL_PATH.read_text(encoding="utf-8")
    proposed_short = _extract_table_proposed_value(
        proposal, "**Short Description / Summary**"
    )
    proposed_manifest_desc = _extract_table_proposed_value(
        proposal, '**Proposed `manifest.json` `"description"`**'
    )
    assert proposed_short == short_desc
    assert proposed_manifest_desc == short_desc
    assert 0 < len(proposed_manifest_desc) <= 132, (
        f"Proposed manifest description exceeds 132 chars: "
        f"{len(proposed_manifest_desc)}"
    )


def test_privacy_paragraph_unchanged_in_long_description():
    long_desc = LONG_DESC_PATH.read_text(encoding="utf-8")
    assert EXPECTED_PRIVACY_BLOCK in long_desc, (
        "Privacy First block in description-long.txt was altered"
    )
    assert long_desc.endswith(EXPECTED_PRIVACY_BLOCK + "\n")

    # Check Chrome Web Store keyword-spam rule (no content keyword > 5 times)
    stopwords = {
        "a",
        "an",
        "and",
        "are",
        "be",
        "for",
        "from",
        "in",
        "into",
        "is",
        "it",
        "not",
        "of",
        "on",
        "or",
        "the",
        "to",
        "with",
        "you",
        "your",
        "keepfor",
    }
    words = [
        w for w in re.findall(r"[a-z0-9]+", long_desc.lower()) if w not in stopwords
    ]
    counts = Counter(words)
    over_limit = {w: c for w, c in counts.items() if c > 5}
    assert not over_limit, f"Keywords repeated >5 times: {over_limit}"


def test_manifest_name_and_version_unchanged():
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    assert manifest["name"] == "Keepfor.me"
    assert manifest["version"] == "0.3.1"
    assert (
        manifest["description"]
        == "Save pages and articles to your Keepfor.me personal library"
    )


def test_proposal_states_no_store_upload_or_submission():
    proposal = PROPOSAL_PATH.read_text(encoding="utf-8")
    lowered = proposal.lower()
    assert "nothing was uploaded" in lowered
    assert "submitted" in lowered
    assert "proposal only" in lowered
    assert "\u2014" not in proposal
    assert "\u2013" not in proposal
    assert "donate." not in lowered
