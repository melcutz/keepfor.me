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
            if clean in ("/donate", "/donate/"):
                # Handled by Cloudflare Worker route (workers/donate)
                continue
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


def test_pricing_page_item_caps_and_no_unlimited_bookmarks():
    html = _read_page("pricing/index.html")
    assert not re.search(r"unlimited\s+bookmarks", html, re.I), (
        "pricing/index.html must not contain 'unlimited bookmarks'"
    )

    soup = BeautifulSoup(html, "html.parser")
    page_text = soup.get_text(" ", strip=True)
    assert "5,000" in page_text, "pricing/index.html missing 5,000 item cap"
    assert "20,000" in page_text, "pricing/index.html missing 20,000 item cap"

    # Comparison table must show 5,000 items for Personal and 20,000 items for Pro
    table = soup.select_one("table.comparison-table")
    assert table is not None, "pricing/index.html missing table.comparison-table"
    table_text = table.get_text(" ", strip=True)
    assert "5,000" in table_text, "comparison table missing 5,000 items for Personal"
    assert "20,000" in table_text, "comparison table missing 20,000 items for Pro"

    # Trial card must include 200 items, 50 summaries, 20 Ask
    trial_card = None
    for card in soup.select(".pricing-card"):
        name = card.select_one(".pricing-tier-name")
        if name and "trial" in name.get_text(" ", strip=True).lower():
            trial_card = card
            break
    assert trial_card is not None, "pricing/index.html missing trial card"
    trial_text = trial_card.get_text(" ", strip=True)
    assert re.search(r"\b200\b", trial_text), "trial card missing 200 items"
    assert re.search(r"\b50\b", trial_text), "trial card missing 50 summaries"
    assert re.search(r"\b20\b", trial_text), "trial card missing 20 Ask"

    def card_named(label):
        for card in soup.select(".pricing-card"):
            name = card.select_one(".pricing-tier-name")
            if name and name.get_text(" ", strip=True).lower() == label:
                return card
        return None

    personal = card_named("personal")
    pro = card_named("pro")
    assert personal is not None, "missing Personal card"
    assert pro is not None, "missing Pro card"

    p_text = personal.get_text(" ", strip=True)
    r_text = pro.get_text(" ", strip=True)

    assert "5,000" in p_text, "Personal card missing 5,000 items"
    assert re.search(r"\b150\b", p_text), "Personal card missing 150 summaries"
    assert re.search(r"\b50\b", p_text), "Personal card missing 50 Ask"

    assert "20,000" in r_text, "Pro card missing 20,000 items"
    assert re.search(r"1,000|\b1000\b", r_text), "Pro card missing 1,000 summaries"
    assert re.search(r"\b500\b", r_text), "Pro card missing 500 Ask"

    def has_one_line_summary(card):
        chunks = []
        for sel in [
            ".pricing-quota-badge",
            ".pricing-tier-desc",
            ".pricing-plan-summary",
            ".plan-summary",
            "p.plan-diff",
            ".pricing-diff",
        ]:
            el = card.select_one(sel)
            if el:
                chunks.append(el.get_text(" ", strip=True))
        for c in chunks:
            if re.search(r"5,000|20,000", c) and len(c) <= 280:
                return True
        return False

    assert has_one_line_summary(personal), (
        "Personal card missing one-line summary stating 5,000 item cap"
    )
    assert not re.search(r"Pro adds 20,000 items", p_text, re.I), (
        "Personal card summary must not say 'Pro adds 20,000 items'"
    )
    assert re.search(r"Pro raises this to 20,000 items", p_text, re.I), (
        "Personal card summary must say 'Pro raises this to 20,000 items'"
    )
    assert has_one_line_summary(pro), (
        "Pro card missing one-line summary stating 20,000 item cap"
    )


def test_karakeep_alternative_personal_cap():
    html = _read_page("alternatives/karakeep/index.html")
    assert not re.search(r"Personal[\s\S]{0,400}unlimited\s+bookmarks", html, re.I), (
        "alternatives/karakeep/index.html must not describe Personal as having unlimited bookmarks"
    )
    assert re.search(r"Personal[\s\S]{0,400}5,000", html), (
        "alternatives/karakeep/index.html should mention 5,000 item cap for Personal"
    )


def test_pricing_trial_cap_is_total_not_monthly():
    pricing_html = _read_page("pricing/index.html")
    monthly_200_pats = [
        r"200\s+items[^\n.]{0,80}per\s+month",
        r"Monthly usage caps of\s+200\s+items",
        r"Usage caps:\s+200\s+items,[^\n.]{0,80}per\s+month",
        r"200\s+items,\s+50[^\n.]{0,80}per\s+month",
    ]
    for pat in monthly_200_pats:
        assert not re.search(pat, pricing_html, re.I), (
            f"pricing/index.html still describes 200 items as monthly: {pat}"
        )

    soup = BeautifulSoup(pricing_html, "html.parser")
    trial_card = None
    for card in soup.select(".pricing-card"):
        name = card.select_one(".pricing-tier-name")
        if name and "trial" in name.get_text(" ", strip=True).lower():
            trial_card = card
            break
    assert trial_card is not None, "missing trial card"
    trial_text = trial_card.get_text(" ", strip=True)
    assert re.search(r"\b200\b", trial_text), "trial card missing 200 items"
    assert re.search(r"\b50\b", trial_text), "trial card missing 50 summaries"
    assert re.search(r"\b20\b", trial_text), "trial card missing 20 Ask"
    assert "total" in trial_text.lower(), "trial card should state 200 items is a total cap"

    karakeep_html = _read_page("alternatives/karakeep/index.html")
    assert not re.search(r"200 items[^\n.]{0,80}per month", karakeep_html, re.I), (
        "alternatives/karakeep/index.html still describes 200 items as per month"
    )
    assert not re.search(r"no credit card required,\s*200 items,\s*50", karakeep_html, re.I), (
        "alternatives/karakeep/index.html groups 200 items into monthly caps"
    )
    assert re.search(r"200 items total", karakeep_html, re.I), (
        "alternatives/karakeep/index.html should mention 200 items total"
    )


def test_pricing_monthly_quota_faq_saving_pauses():
    pricing_html = _read_page("pricing/index.html")
    soup = BeautifulSoup(pricing_html, "html.parser")
    faq_text = ""
    for item in soup.select(".faq-accordion-item"):
        q = item.select_one(".faq-q-text")
        if q and re.search(r"reach my monthly quota", q.get_text(" ", strip=True), re.I):
            faq_text = item.get_text(" ", strip=True)
            break
    assert faq_text, "missing monthly quota FAQ"
    assert not re.search(r"you can save articles", faq_text, re.I), (
        "monthly quota FAQ must not state user can save articles at cap"
    )
    assert not re.search(r"your library continues working normally:\s*you can save", faq_text, re.I), (
        "monthly quota FAQ must not state saving continues"
    )
    assert re.search(r"pauses?|stops?|cannot save|can.t save|saving (is )?blocked", faq_text, re.I), (
        "monthly quota FAQ must state saving pauses at cap"
    )
    assert re.search(r"item cap|5,000|items", faq_text, re.I), (
        "monthly quota FAQ must mention item cap"
    )
    assert re.search(r"save cap|1,000|saves", faq_text, re.I), (
        "monthly quota FAQ must mention save cap"
    )
    for word in ("read", "search", "export"):
        assert re.search(word, faq_text, re.I), (
            f"monthly quota FAQ must state {word} keeps working"
        )


def test_no_priority_queue_claims_site_wide():
    queue_pat = re.compile(
        r"priority\s+(asynchronous\s+)?extraction\s+queue|priority\s+queue|background\s+queue\s+priority|background\s+extraction\s+queue\s+priority",
        re.I,
    )
    for rel in [
        "pricing/index.html",
        "alternatives/karakeep/index.html",
        "alternatives/best-read-it-later-apps-2026/index.html",
        "alternatives/readwise/index.html",
    ]:
        html = _read_page(rel)
        assert not queue_pat.search(html), f"{rel} contains priority extraction queue claim"


def test_personal_yearly_savings_and_toggle_hint():
    import json
    pricing_html = _read_page("pricing/index.html")
    soup = BeautifulSoup(pricing_html, "html.parser")

    personal_card = None
    for card in soup.select(".pricing-card"):
        name = card.select_one(".pricing-tier-name")
        if name and name.get_text(" ", strip=True).lower() == "personal":
            personal_card = card
            break
    assert personal_card is not None, "missing Personal card"
    p_html = str(personal_card)
    assert not re.search(r"two months", p_html, re.I), (
        "Personal card must not claim two months free"
    )
    assert re.search(r"one month|1 month", p_html, re.I), (
        "Personal card should claim about one month free"
    )

    ld_match = re.search(r'<script type="application/ld\+json">(.*?)</script>', pricing_html, re.S)
    assert ld_match, "missing JSON-LD on pricing page"
    ld = json.loads(ld_match.group(1))
    offers = ld.get("offers") or []
    p_annual = next((o for o in offers if o.get("name") == "Personal Annual"), None)
    assert p_annual is not None, "missing Personal Annual JSON-LD offer"
    assert not re.search(r"two months", p_annual.get("description", ""), re.I), (
        "Personal Annual JSON-LD must not claim two months free"
    )
    assert re.search(r"one month|1 month", p_annual.get("description", ""), re.I), (
        "Personal Annual JSON-LD should claim about one month free"
    )

    r_annual = next((o for o in offers if o.get("name") == "Pro Annual"), None)
    assert r_annual is not None, "missing Pro Annual JSON-LD offer"
    assert re.search(r"two months", r_annual.get("description", ""), re.I), (
        "Pro Annual JSON-LD should claim about two months free"
    )

    pill = soup.select_one(".save-pill-badge")
    if pill is not None:
        pill_text = pill.get_text(" ", strip=True)
        if re.search(r"2 months|two months", pill_text, re.I):
            assert re.search(r"Pro", pill_text), (
                f"shared toggle pill must not imply Personal saves 2 months: {pill_text}"
            )


def test_comparison_table_monthly_saves_and_fetch():
    pricing_html = _read_page("pricing/index.html")
    soup = BeautifulSoup(pricing_html, "html.parser")
    table = soup.select_one("table.comparison-table")
    assert table is not None, "missing comparison table"

    saves_row = None
    fetch_row = None
    for tr in table.select("tr"):
        cells = [c.get_text(" ", strip=True) for c in tr.find_all(["td", "th"])]
        if not cells:
            continue
        if re.search(r"monthly\s+saves", cells[0], re.I):
            saves_row = cells
        if re.search(r"monthly\s+fetch", cells[0], re.I):
            fetch_row = cells

    assert saves_row and len(saves_row) >= 4, "missing Monthly saves row in comparison table"
    assert re.search(r"1,000", saves_row[2]), f"Personal saves cell missing 1,000: {saves_row}"
    assert re.search(r"5,000", saves_row[3]), f"Pro saves cell missing 5,000: {saves_row}"

    assert fetch_row and len(fetch_row) >= 4, "missing Monthly fetch row in comparison table"
    assert re.search(r"2\s*GB", fetch_row[2]), f"Personal fetch cell missing 2 GB: {fetch_row}"
    assert re.search(r"5\s*GB", fetch_row[3]), f"Pro fetch cell missing 5 GB: {fetch_row}"




