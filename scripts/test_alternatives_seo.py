"""Focused SEO and structure tests for keepfor.me comparison pages (#378)."""

import glob
import os
import re
import sys
from bs4 import BeautifulSoup

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, os.path.abspath(os.path.dirname(__file__)))
import verify_site  # noqa: E402

COMPARISON_PAGES = [
    "alternatives/pocket/index.html",
    "alternatives/omnivore/index.html",
    "alternatives/karakeep/index.html",
    "alternatives/readwise/index.html",
    "alternatives/best-read-it-later-apps-2026/index.html",
    "alternatives/mem/index.html",
]


def _read_page(rel_path: str) -> str:
    full_path = os.path.join(BASE_DIR, rel_path)
    assert os.path.isfile(full_path), f"Missing expected page: {rel_path}"
    with open(full_path, "r", encoding="utf-8") as f:
        return f.read()


def _norm_href(href: str) -> str:
    h = href.strip().split("#")[0].split("?")[0]
    if h.startswith("https://keepfor.me"):
        h = h[len("https://keepfor.me"):]
    if not h.startswith("/"):
        h = "/" + h
    if h.endswith("/index.html"):
        h = h[: -len("/index.html")]
    return h.rstrip("/")


def test_five_pages_exist_and_have_unique_seo_meta():
    titles = {}
    descriptions = {}
    canonicals = {}

    for rel_path in COMPARISON_PAGES:
        html = _read_page(rel_path)
        soup = BeautifulSoup(html, "html.parser")
        slug = rel_path[: -len("/index.html")]
        expected_url = f"https://keepfor.me/{slug}/"

        title_tag = soup.find("title")
        assert title_tag is not None, f"{rel_path}: missing <title>"
        title_text = title_tag.get_text(strip=True)
        assert title_text, f"{rel_path}: empty <title>"
        titles[rel_path] = title_text

        desc_tag = soup.find("meta", attrs={"name": "description"})
        assert desc_tag is not None, f"{rel_path}: missing meta description"
        desc_text = (desc_tag.get("content") or "").strip()
        assert desc_text, f"{rel_path}: empty meta description"
        descriptions[rel_path] = desc_text

        canon_tags = [
            link
            for link in soup.find_all("link")
            if "canonical"
            in [
                r.lower()
                for r in (
                    link.get("rel")
                    if isinstance(link.get("rel"), list)
                    else (link.get("rel") or "").split()
                )
            ]
        ]
        assert len(canon_tags) == 1, f"{rel_path}: expected 1 canonical link"
        canon_href = (canon_tags[0].get("href") or "").strip()
        assert canon_href == expected_url, f"{rel_path}: canonical {canon_href} != {expected_url}"
        canonicals[rel_path] = canon_href

        for prop in ("og:title", "og:description", "og:url", "og:image"):
            og_tag = soup.find("meta", attrs={"property": prop})
            assert og_tag is not None, f"{rel_path}: missing {prop}"
            og_val = (og_tag.get("content") or "").strip()
            assert og_val, f"{rel_path}: empty {prop}"
            if prop == "og:url":
                assert og_val == expected_url, f"{rel_path}: og:url {og_val} != {expected_url}"

    assert len(set(titles.values())) == len(COMPARISON_PAGES), "Duplicate <title> across comparison pages"
    assert len(set(descriptions.values())) == len(COMPARISON_PAGES), "Duplicate meta description across comparison pages"
    assert len(set(canonicals.values())) == len(COMPARISON_PAGES), "Duplicate canonical URL across comparison pages"


def test_pocket_alternative_legacy_page_canonical_and_sitemap():
    legacy_html = _read_page("pocket-alternative/index.html")
    legacy_soup = BeautifulSoup(legacy_html, "html.parser")
    canon = legacy_soup.find("link", attrs={"rel": "canonical"})
    assert canon is not None
    assert canon.get("href") == "https://keepfor.me/alternatives/pocket/"

    sitemap_xml = _read_page("sitemap.xml")
    locs = [loc.strip().rstrip("/") for loc in re.findall(r"<loc>\s*([^<\s]+)\s*</loc>", sitemap_xml)]

    for rel_path in COMPARISON_PAGES:
        slug = rel_path[: -len("/index.html")]
        assert f"https://keepfor.me/{slug}" in locs, f"sitemap.xml missing {slug}"

    assert "https://keepfor.me/pocket-alternative" not in locs, (
        "sitemap.xml must not list competing canonical /pocket-alternative/ alongside /alternatives/pocket/"
    )


def test_footer_links_on_homepage_and_marketing_pages():
    pages_with_footer = [
        "index.html",
        "pricing/index.html",
        "self-host/index.html",
        "pocket-alternative/index.html",
        "keepfor-vs-raindrop/index.html",
        "claude-mcp/index.html",
        "terms/index.html",
        "privacy/index.html",
        *COMPARISON_PAGES,
    ]
    for rel_path in pages_with_footer:
        soup = BeautifulSoup(_read_page(rel_path), "html.parser")
        footer = soup.find("footer")
        assert footer is not None, f"{rel_path}: missing <footer>"
        hrefs = {_norm_href(a["href"]) for a in footer.find_all("a", href=True) if a.get("href")}
        for comp_page in COMPARISON_PAGES:
            slug = comp_page[: -len("/index.html")]
            assert f"/{slug}" in hrefs, f"{rel_path}: footer missing /{slug}/"


def test_pricing_and_mcp_facts_on_comparison_pages():
    for rel_path in COMPARISON_PAGES:
        soup = BeautifulSoup(_read_page(rel_path), "html.parser")
        text = soup.get_text(" ", strip=True)
        assert not re.search(r"\b(?:TODO|TBD|FIXME)\b", text), f"{rel_path}: contains placeholder marker"
        assert "$5/mo" in text or "$5/month" in text, f"{rel_path}: missing Personal $5/mo pricing"
        assert "$9/mo" in text or "$9/month" in text, f"{rel_path}: missing Pro $9/mo pricing"
        if rel_path == "alternatives/mem/index.html":
            assert re.search(
                r"\bMCP\s+tools\b",
                text,
                re.IGNORECASE,
            ), f"{rel_path}: missing MCP tools mention"
            assert not re.search(
                r"\b\d+\s+MCP\s+tools\b",
                text,
                re.IGNORECASE,
            ), f"{rel_path}: should not have numeric MCP tool count"
        else:
            counts = re.findall(
                r"\b(\d+)\s+(?:MCP\s+tools|tools\s+over\s+(?:the\s+)?(?:Model\s+Context\s+Protocol|MCP))",
                text,
                re.IGNORECASE,
            )
            assert counts, f"{rel_path}: missing sourced MCP tool count"
            for c in counts:
                assert int(c) == 46, f"{rel_path}: expected 46 MCP tools, found {c}"


def test_zero_em_or_en_dashes_and_footer_donation():
    assert verify_site.check_em_dashes() is True
    assert verify_site.check_footer_donation_links() is True
    assert os.path.isfile(os.path.join(BASE_DIR, "CNAME"))


def test_internal_links_resolve_locally():
    all_pages = [
        "index.html",
        "pricing/index.html",
        "self-host/index.html",
        "pocket-alternative/index.html",
        "keepfor-vs-raindrop/index.html",
        "claude-mcp/index.html",
        "terms/index.html",
        "privacy/index.html",
        *COMPARISON_PAGES,
    ]
    for rel_path in all_pages:
        soup = BeautifulSoup(_read_page(rel_path), "html.parser")
        for tag in soup.find_all(["a", "link", "script"]):
            href = (tag.get("href") or tag.get("src") or "").strip()
            if not href or href.startswith(("#", "data:", "mailto:", "javascript:")):
                continue
            if href.startswith("https://keepfor.me"):
                href = href[len("https://keepfor.me"):] or "/"
            elif href.startswith(("http://", "https://")):
                continue
            clean = href.split("#")[0].split("?")[0]
            if not clean or clean == "/":
                target = os.path.join(BASE_DIR, "index.html")
            elif clean.endswith("/"):
                target = os.path.join(BASE_DIR, clean.lstrip("/"), "index.html")
            else:
                target = os.path.join(BASE_DIR, clean.lstrip("/"))
                if os.path.isdir(target):
                    target = os.path.join(target, "index.html")
            assert os.path.isfile(target), f"{rel_path}: broken internal link {href} -> {target}"


def test_raindrop_mcp_claims_accurate():
    false_raindrop_mcp_patterns = [
        r"\bnot\s+MCP\b",
        r"\bno\s+(?:native\s+|official\s+|built-in\s+)?MCP\b",
        r"\bonly\s+a\s+classic\s+(?:REST\s+)?API\b",
        r"\bclassic\s+(?:REST\s+)?API\s*,\s*not\s+MCP\b",
        r"\bclassic\s+(?:REST\s+)?API\s+rather\s+than\s+(?:a\s+|an\s+)?(?:native\s+|official\s+)?MCP\b",
        r"\brather\s+than\s+(?:a\s+|an\s+)?(?:native\s+|official\s+)?MCP\s+server\b",
        r"\binstead\s+of\s+(?:a\s+|an\s+)?(?:native\s+|official\s+)?MCP\b",
        r"\bclassic\s+(?:REST\s+)?API\b[^.<>\n]{0,120}\bnot\s+the\s+same\s+thing\s+as\s+an\s+AI-native\b",
        r"\bMCP\s+support\s+is\s+(?:currently\s+)?unique\b",
        r"\bRaindrop(?:\.io)?\b[^.<>\n]{0,100}\b(?:lacks|without|does\s+not\s+(?:have|offer|provide|support)|doesn't\s+(?:have|offer|provide|support))\b[^.<>\n]{0,60}\bMCP\b",
    ]
    raindrop_pages = [
        "alternatives/best-read-it-later-apps-2026/index.html",
        "keepfor-vs-raindrop/index.html",
    ]
    for rel_path in raindrop_pages:
        html = _read_page(rel_path)
        soup = BeautifulSoup(html, "html.parser")
        text = soup.get_text(" ", strip=True)

        for pat in false_raindrop_mcp_patterns:
            assert not re.search(pat, text, re.IGNORECASE), f"{rel_path}: matched false Raindrop MCP pattern {pat}"
            assert not re.search(pat, html, re.IGNORECASE), f"{rel_path}: matched false Raindrop MCP HTML pattern {pat}"

        mcp_row_found = False
        for tr in soup.find_all("tr"):
            cells = tr.find_all(["td", "th"])
            if len(cells) >= 3 and re.search(r"\bMCP\b", cells[0].get_text(" ", strip=True), re.IGNORECASE):
                mcp_row_found = True
                raindrop_cell = cells[2].get_text(" ", strip=True)
                assert not re.match(r"^(?:no|none)\b", raindrop_cell, re.IGNORECASE), (
                    f"{rel_path}: Raindrop MCP cell still starts with no/none: {raindrop_cell}"
                )
                assert re.search(r"\b(?:yes|mcp|official)\b", raindrop_cell, re.IGNORECASE), (
                    f"{rel_path}: Raindrop MCP cell does not acknowledge official MCP: {raindrop_cell}"
                )
        assert mcp_row_found, f"{rel_path}: missing MCP comparison row"
        assert "Stella" in text and "ChatGPT" in text and "Claude" in text, (
            f"{rel_path}: expected mention of Raindrop Stella features in ChatGPT and Claude via MCP"
        )
        assert "47 tools" not in text, f"{rel_path}: outdated 47 tools count found"


def test_omnivore_shutdown_and_official_zip_export_claims():
    omni_path = "alternatives/omnivore/index.html"
    omni_html = _read_page(omni_path)
    omni_soup = BeautifulSoup(omni_html, "html.parser")
    omni_text = omni_soup.get_text(" ", strip=True)

    assert re.search(r"\b(?:shut\s*down|shutdown)\b", omni_text, re.IGNORECASE)
    assert re.search(r"\bNovember\s+2024\b", omni_text, re.IGNORECASE)
    assert re.search(r"\bNovember\s+15,\s*2024\b", omni_text, re.IGNORECASE)
    assert "ElevenLabs" in omni_text

    assert re.search(r"\.zip\b|\bzip\b", omni_text, re.IGNORECASE)
    assert re.search(r"metadata_\*\.json", omni_html)
    assert re.search(r"content/\*\.html", omni_html)
    assert re.search(r"highlights/\*\.md", omni_html)
    assert "_prepare_zip_bookmarks" in omni_text
    assert re.search(r"links,\s*titles,\s*and\s*labels", omni_text, re.IGNORECASE)
    assert re.search(r"does\s+not\s+import\s+Omnivore's\s+highlights/\*\.md", omni_text, re.IGNORECASE)

    false_omnivore_export_patterns = [
        r"\bOmnivore\s+HTML,\s*CSV(?:,?\s*(?:or|and|&|&amp;)\s*Markdown)?\s+(?:exports?|import)\b",
        r"\bbookmark\s+HTML\s+files?\s+exported\s+by\s+Omnivore\b",
        r"\bfrom\s+Omnivore\s+and\s+Instapaper\s+CSV\b",
        r"\bOmnivore\s+CSV\s+(?:exports?|sheets?|files?)\b",
        r"\bOmnivore(?:'s)?\s+(?:official\s+|native\s+|standard\s+)?exports?\s+(?:was|were|is|are|in|as|produced)\s+(?:a\s+|an\s+)?(?:standard\s+)?(?:Netscape\s+)?(?:Bookmark\s+)?(?:HTML|CSV|Markdown)\b",
    ]
    for check_page in (
        omni_path,
        "alternatives/best-read-it-later-apps-2026/index.html",
        "alternatives/pocket/index.html",
        "pocket-alternative/index.html",
    ):
        page_html = _read_page(check_page)
        page_text = BeautifulSoup(page_html, "html.parser").get_text(" ", strip=True)
        for pat in false_omnivore_export_patterns:
            assert not re.search(pat, page_text, re.IGNORECASE), f"{check_page}: matched false Omnivore export pattern {pat}"
            assert not re.search(pat, page_html, re.IGNORECASE), f"{check_page}: matched false Omnivore export HTML pattern {pat}"


def test_non_blocking_pocket_karakeep_and_readwise_facts():
    for rel_path in (
        "alternatives/pocket/index.html",
        "alternatives/best-read-it-later-apps-2026/index.html",
        "keepfor-vs-raindrop/index.html",
        "pocket-alternative/index.html",
    ):
        text = BeautifulSoup(_read_page(rel_path), "html.parser").get_text(" ", strip=True)
        assert "10 million" not in text, f"{rel_path}: still contains unsourced '10 million' claim"
        assert "pulled back in May 2025" not in text, f"{rel_path}: still contains unsourced 'pulled back in May 2025' claim"

    karakeep_text = BeautifulSoup(_read_page("alternatives/karakeep/index.html"), "html.parser").get_text(" ", strip=True)
    assert "Docker Compose" in karakeep_text
    assert "Meilisearch" in karakeep_text

    readwise_text = BeautifulSoup(_read_page("alternatives/readwise/index.html"), "html.parser").get_text(" ", strip=True)
    assert "$9.99/month" in readwise_text
    assert "readwise.io/export" in readwise_text


def test_mem_page_shutdown_and_export_claims():
    mem_path = "alternatives/mem/index.html"
    mem_html = _read_page(mem_path)
    mem_soup = BeautifulSoup(mem_html, "html.parser")
    mem_text = mem_soup.get_text(" ", strip=True)

    # Placeholders check
    assert not re.search(r"\b(?:TODO|TBD|FIXME|lorem)\b", mem_text, re.IGNORECASE), (
        f"{mem_path}: contains placeholder marker"
    )

    # Meta and social descriptions length (160 characters or fewer)
    desc_tag = mem_soup.find("meta", attrs={"name": "description"})
    assert desc_tag is not None, f"{mem_path}: missing meta description"
    desc_content = (desc_tag.get("content") or "").strip()
    assert len(desc_content) <= 160, (
        f"{mem_path}: meta description exceeds 160 characters ({len(desc_content)} chars)"
    )
    for og_prop in ("og:description", "twitter:description"):
        og_tag = mem_soup.find("meta", attrs={"property": og_prop}) or mem_soup.find(
            "meta", attrs={"name": og_prop}
        )
        assert og_tag is not None, f"{mem_path}: missing {og_prop}"
        assert len((og_tag.get("content") or "").strip()) <= 160, (
            f"{mem_path}: {og_prop} exceeds 160 characters"
        )

    # Dates
    assert "December 18, 2026" in mem_text, f"{mem_path}: missing December 18, 2026 read-only date"
    assert "January 15, 2027" in mem_text, f"{mem_path}: missing January 15, 2027 shutdown date"

    # Official links
    assert "https://get.mem.ai/blog/mem-is-shutting-down" in mem_html, (
        f"{mem_path}: missing official shutdown blog link"
    )
    assert "https://help.mem.ai/migration/save-a-copy" in mem_html, (
        f"{mem_path}: missing official migration help link"
    )

    # Export steps
    for step in ("Settings", "Exports", "Start new export", "My Computer", "Download"):
        assert step in mem_text, f"{mem_path}: missing export step {step}"

    # Tagging and attachments
    assert "from-mem" in mem_text, f"{mem_path}: missing from-mem tag mention"
    assert re.search(r"attachments[^\n.]*not\s+imported|not\s+imported[^\n.]*attachments", mem_text, re.IGNORECASE), (
        f"{mem_path}: missing statement that attachments are not imported"
    )

    # Archive limit and workaround
    assert "25 MB" in mem_text, f"{mem_path}: missing 25 MB limit mention"
    assert "cannot be uploaded in one piece today" not in mem_text, (
        f"{mem_path}: dead end wording still present"
    )

    # FAQ contains 25 MB workaround
    faq_h3 = mem_soup.find(lambda tag: tag.name == "h3" and "larger than 25 MB" in tag.get_text())
    assert faq_h3 is not None, f"{mem_path}: missing 25 MB FAQ question"
    faq_p = faq_h3.find_next_sibling("p")
    assert faq_p is not None, f"{mem_path}: missing FAQ paragraph for 25 MB question"
    faq_text = faq_p.get_text(" ", strip=True)
    assert "unzip" in faq_text.lower(), f"{mem_path}: FAQ missing unzip step"
    assert "attachments" in faq_text.lower(), f"{mem_path}: FAQ missing attachments folder mention"
    assert "collections" in faq_text.lower(), f"{mem_path}: FAQ missing collections folder mention"
    assert "meeting audio" in faq_text.lower(), f"{mem_path}: FAQ missing meeting audio mention"
    assert "cannot be uploaded in one piece today" not in faq_text, (
        f"{mem_path}: FAQ still has dead end"
    )

    # Data export formats claim (HTML or JSON only; no CSV claim)
    assert not re.search(r"\bCSV\b", mem_text), f"{mem_path}: contains CSV claim"
    assert "HTML or JSON" in mem_text, f"{mem_path}: missing HTML or JSON export claim"

    # Honest claims: ensure unfounded claims and unverified shortcuts are not present
    for unfounded in ("keyboard shortcut", "well under 25 MB", "fits easily"):
        assert unfounded not in mem_text.lower(), f"{mem_path}: contains unfounded claim '{unfounded}'"
        assert unfounded not in mem_html.lower(), f"{mem_path}: HTML contains unfounded claim '{unfounded}'"


# Sourced from core keepfor/mcp/server.py MCP_TOOLS at keepfor.me main 8bbccea
EXPECTED_MCP_TOOLS = 46

RE_TOOL_COUNT = re.compile(
    r"(?:MCP\s+server\s+with\s+(\d+)\s+tools|\b(\d+)\s+(?:MCP\s+tools|tools\b))",
    re.IGNORECASE,
)


def _extract_tool_counts(text: str) -> list[int]:
    counts = []
    for m in RE_TOOL_COUNT.finditer(text):
        c = m.group(1) or m.group(2)
        if c:
            counts.append(int(c))
    return counts


def test_claude_mcp_tool_count_matches_core():
    # Require at least one tool count only on claude-mcp/index.html,
    # and assert every count there equals EXPECTED_MCP_TOOLS.
    claude_mcp_path = "claude-mcp/index.html"
    claude_html = _read_page(claude_mcp_path)
    claude_soup = BeautifulSoup(claude_html, "html.parser")
    claude_text = claude_soup.get_text(" ", strip=True)

    claude_counts = _extract_tool_counts(claude_text)
    assert claude_counts, f"{claude_mcp_path}: expected at least one tool count"
    for c in claude_counts:
        assert c == EXPECTED_MCP_TOOLS, (
            f"{claude_mcp_path}: tool count {c} does not match core count {EXPECTED_MCP_TOOLS}"
        )
    assert "47 tools" not in claude_html, f"{claude_mcp_path}: contains outdated '47 tools'"

    # On every other HTML page (all COMPARISON_PAGES and the rest of the site),
    # do NOT require a count; only assert that any count that does appear equals EXPECTED_MCP_TOOLS.
    all_html_files = sorted(glob.glob(os.path.join(BASE_DIR, "**", "*.html"), recursive=True))
    assert all_html_files, "No HTML files found to scan"

    for full_path in all_html_files:
        rel_path = os.path.relpath(full_path, BASE_DIR)
        if rel_path == claude_mcp_path:
            continue
        with open(full_path, "r", encoding="utf-8") as f:
            html = f.read()
        soup = BeautifulSoup(html, "html.parser")
        text = soup.get_text(" ", strip=True)

        counts = _extract_tool_counts(text)
        for c in counts:
            assert c == EXPECTED_MCP_TOOLS, (
                f"{rel_path}: tool count {c} does not match core count {EXPECTED_MCP_TOOLS}"
            )
        assert "47 tools" not in html, f"{rel_path}: contains outdated '47 tools'"


def test_no_csv_export_claim_site_wide():
    re_csv_json = re.compile(r"CSV,?\s+or\s+(?:structured\s+)?JSON", re.IGNORECASE)
    re_export_csv = re.compile(r"export[^\n.;]{0,40}CSV", re.IGNORECASE)
    re_html_csv = re.compile(r"HTML,\s*CSV", re.IGNORECASE)

    offenses = []
    html_files = sorted(glob.glob(os.path.join(BASE_DIR, "**", "*.html"), recursive=True))
    assert html_files, "No HTML files found to scan"

    for full_path in html_files:
        rel_path = os.path.relpath(full_path, BASE_DIR)
        with open(full_path, "r", encoding="utf-8") as f:
            lines = f.readlines()

        for idx, line in enumerate(lines, 1):
            soup = BeautifulSoup(line, "html.parser")
            text = soup.get_text(" ", strip=True)
            if not text:
                continue

            if re_csv_json.search(text):
                offenses.append(f"{rel_path}:{idx}: '{text}' matched CSV or JSON export claim")
                continue

            m_exp = re_export_csv.search(text)
            if m_exp:
                if not re.search(r"\b(?:Pocket|Readwise|Instapaper|Omnivore)\s+CSV\s+export", text, re.IGNORECASE):
                    offenses.append(f"{rel_path}:{idx}: '{text}' matched export ... CSV claim")
                    continue

            if re_html_csv.search(text):
                clauses = re.split(r"[;.]", text)
                has_export_claim = False
                for c in clauses:
                    if re_html_csv.search(c) and not re.search(r"\bimport", c, re.IGNORECASE):
                        has_export_claim = True
                        break
                if has_export_claim:
                    offenses.append(f"{rel_path}:{idx}: '{text}' matched HTML, CSV claim outside import clause")
                    continue

    assert not offenses, "Found CSV export claims site-wide:\n" + "\n".join(offenses)


def test_terms_of_service_plan_and_trial_copy():
    terms_html = _read_page("terms/index.html")
    soup = BeautifulSoup(terms_html, "html.parser")

    sec4_heading = soup.find(lambda t: t.name in ("h2", "h3") and "Subscriptions, Trials, and Billing" in t.get_text())
    assert sec4_heading is not None, "Missing Section 4: Subscriptions, Trials, and Billing"
    sec4_ol = sec4_heading.find_next_sibling("ol")
    assert sec4_ol is not None, "Missing ol in Section 4"

    personal_li = sec4_ol.find(
        lambda t: t.name == "li"
        and t.find("strong", recursive=False)
        and "Personal" in t.find("strong", recursive=False).get_text()
    )
    assert personal_li is not None, "Missing Personal plan bullet in terms"
    personal_text = personal_li.get_text(" ", strip=True)

    assert "about two months free" not in personal_text.lower(), (
        "Personal plan bullet must no longer say 'about two months free'"
    )
    assert "about one month free" in personal_text.lower(), (
        "Personal plan bullet missing 'about one month free'"
    )
    assert "$55 vs $60" in personal_text, (
        "Personal plan bullet missing '$55 vs $60' comparison"
    )
    assert "$5 per month" in personal_text, "Personal plan bullet missing '$5 per month'"
    assert "$55 per year" in personal_text, "Personal plan bullet missing '$55 per year'"
    assert "5,000 items" in personal_text, "Personal plan bullet missing '5,000 items' cap"
    assert re.search(r"1,000\s+saves\s+per\s+month", personal_text, re.IGNORECASE), (
        "Personal plan bullet missing '1,000 saves per month' cap"
    )
    assert re.search(r"150\s+AI\s+summaries", personal_text), (
        "Personal plan bullet missing '150 AI summaries'"
    )
    assert re.search(r"50\s+ask-your-library\s+queries", personal_text), (
        "Personal plan bullet missing '50 ask-your-library queries'"
    )
    assert re.search(r"saves\s+are\s+blocked", personal_text, re.IGNORECASE) or re.search(
        r"further\s+saves\s+are\s+blocked", personal_text, re.IGNORECASE
    ) or re.search(r"blocks?\s+further\s+saves?", personal_text, re.IGNORECASE), (
        "Personal plan bullet must state saves are blocked at caps"
    )

    pro_li = sec4_ol.find(
        lambda t: t.name == "li"
        and t.find("strong", recursive=False)
        and "Pro" in t.find("strong", recursive=False).get_text()
    )
    assert pro_li is not None, "Missing Pro plan bullet in terms"
    pro_text = pro_li.get_text(" ", strip=True)

    assert "about two months free" in pro_text.lower(), (
        "Pro plan bullet missing 'about two months free'"
    )
    assert "$90 vs $108" in pro_text, (
        "Pro plan bullet missing '$90 vs $108' comparison"
    )
    assert "$9 per month" in pro_text, "Pro plan bullet missing '$9 per month'"
    assert "$90 per year" in pro_text, "Pro plan bullet missing '$90 per year'"
    assert "20,000 items" in pro_text, "Pro plan bullet missing '20,000 items' cap"
    assert re.search(r"5,000\s+saves\s+per\s+month", pro_text, re.IGNORECASE), (
        "Pro plan bullet missing '5,000 saves per month' cap"
    )
    assert re.search(r"1,000\s+AI\s+summaries", pro_text), (
        "Pro plan bullet missing '1,000 AI summaries'"
    )
    assert re.search(r"500\s+ask-your-library\s+queries", pro_text), (
        "Pro plan bullet missing '500 ask-your-library queries'"
    )
    assert re.search(r"saves\s+are\s+blocked", pro_text, re.IGNORECASE) or re.search(
        r"further\s+saves\s+are\s+blocked", pro_text, re.IGNORECASE
    ) or re.search(r"blocks?\s+further\s+saves?", pro_text, re.IGNORECASE), (
        "Pro plan bullet must state saves are blocked at caps"
    )

    trial_li = sec4_ol.find(
        lambda t: t.name == "li"
        and t.find("strong", recursive=False)
        and "Free Trial" in t.find("strong", recursive=False).get_text()
    )
    assert trial_li is not None, "Missing Free Trial Terms item in terms"
    trial_text = trial_li.get_text(" ", strip=True)

    assert "ends on that date only, not when usage reaches a limit" not in trial_text, (
        "Free trial text must not contain 'ends on that date only, not when usage reaches a limit'"
    )
    assert "200" in trial_text and "items" in trial_text, (
        "Free trial text missing 200 items cap"
    )
    assert re.search(r"200[- ]item[^\n.]*total", trial_text, re.IGNORECASE) or re.search(
        r"total[^\n.]*200[- ]item", trial_text, re.IGNORECASE
    ) or re.search(r"total\s+library\s+cap\s+of\s+200\s+items", trial_text, re.IGNORECASE), (
        "Free trial text must describe 200 items as a total library cap, not monthly"
    )
    assert not re.search(r"monthly\s+usage\s+caps\s+of\s+200", trial_text, re.IGNORECASE), (
        "Free trial text must not list 200 items under monthly usage caps"
    )
    assert not re.search(r"200\s+items?[^\n.]*per\s+month", trial_text, re.IGNORECASE), (
        "Free trial text must not describe 200 items as per month"
    )
    assert re.search(r"blocks?\s+further\s+saves?", trial_text, re.IGNORECASE) or re.search(
        r"saves?\s+are\s+blocked", trial_text, re.IGNORECASE
    ), "Free trial text must state that reaching 200 items blocks further saves"
    assert "50 AI summaries" in trial_text, "Free trial text missing 50 AI summaries"
    assert "20 ask-your-library queries" in trial_text, "Free trial text missing 20 ask queries"




