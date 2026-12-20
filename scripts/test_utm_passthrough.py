"""End-to-end Playwright and static checks for UTM / referrer passthrough (#206)."""

import functools
import glob
import http.server
import os
import re
import socket
import socketserver
import threading
from urllib.parse import parse_qs, urlparse

import pytest
from bs4 import BeautifulSoup
from playwright.sync_api import Error as PlaywrightError
from playwright.sync_api import sync_playwright

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))

MARKETING_PAGES = [
    "/",
    "/pricing/",
    "/alternatives/best-read-it-later-apps-2026/",
    "/alternatives/karakeep/",
    "/alternatives/mem/",
    "/alternatives/omnivore/",
    "/alternatives/pocket/",
    "/alternatives/readwise/",
    "/keepfor-vs-raindrop/",
    "/pocket-alternative/",
    "/claude-mcp/",
    "/privacy/",
    "/terms/",
    "/self-host/",
]


class _QuietHandler(http.server.SimpleHTTPRequestHandler):
    def do_GET(self):
        if self.path.split("?")[0] == "/__ext_referrer__":
            target = self.path.split("target=", 1)[1] if "target=" in self.path else "/"
            body = (
                "<!DOCTYPE html><html><body>"
                f'<a id="go" href="{target}">Go to Keepfor</a>'
                "</body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Referrer-Policy", "unsafe-url")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, format, *args):
        pass


class _ReusableTCPServer(socketserver.TCPServer):
    allow_reuse_address = True


def _get_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


@pytest.fixture(scope="module")
def local_server():
    port = _get_free_port()
    handler = functools.partial(_QuietHandler, directory=BASE_DIR)
    httpd = _ReusableTCPServer(("127.0.0.1", port), handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield port
    finally:
        httpd.shutdown()
        httpd.server_close()


@pytest.fixture(scope="module")
def browser():
    with sync_playwright() as p:
        b = p.chromium.launch(headless=True)
        try:
            yield b
        finally:
            b.close()


def _collect_app_hrefs(page) -> list[str]:
    return page.eval_on_selector_all(
        "a[href]",
        """els => els
            .map(el => el.getAttribute('href'))
            .filter(href => {
                if (!href) return false;
                try {
                    const u = new URL(href, window.location.href);
                    return u.hostname.toLowerCase() === 'app.keepfor.me';
                } catch {
                    return false;
                }
            })""",
    )


def _collect_internal_hrefs(page) -> list[str]:
    return page.eval_on_selector_all(
        "a[href]",
        """els => els
            .map(el => el.getAttribute('href'))
            .filter(href => {
                if (!href) return false;
                const trimmed = href.trim();
                if (!trimmed || trimmed.startsWith('#')) return false;
                try {
                    const u = new URL(trimmed, window.location.href);
                    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
                    const host = u.hostname.toLowerCase();
                    if (host === 'app.keepfor.me') return false;
                    return u.origin === window.location.origin || host === 'keepfor.me' || host === 'www.keepfor.me';
                } catch {
                    return false;
                }
            })""",
    )


def _collect_untouched_hrefs(page) -> list[str]:
    return page.eval_on_selector_all(
        "a[href]",
        """els => els
            .map(el => el.getAttribute('href'))
            .filter(href => {
                if (!href) return false;
                const trimmed = href.trim();
                if (!trimmed || trimmed.startsWith('#')) return true;
                try {
                    const u = new URL(trimmed, window.location.href);
                    if (u.protocol !== 'https:' && u.protocol !== 'http:') return true;
                    const host = u.hostname.toLowerCase();
                    if (host === 'app.keepfor.me' || host === 'keepfor.me' || host === 'www.keepfor.me') return false;
                    return u.origin !== window.location.origin;
                } catch {
                    return true;
                }
            })""",
    )


def test_all_pages_forward_utms_and_preserve_existing_params(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()

    try:
        for path in MARKETING_PAGES:
            page.goto(
                f"{base_url}{path}?utm_source=producthunt&utm_medium=launch&utm_campaign=spring26",
                wait_until="domcontentloaded",
            )
            app_hrefs = _collect_app_hrefs(page)
            assert app_hrefs, f"{path}: expected at least one app.keepfor.me link"

            for href in app_hrefs:
                qs = parse_qs(urlparse(href).query)
                assert qs.get("utm_source") == ["producthunt"], f"{path}: bad utm_source on {href}"
                assert qs.get("utm_medium") == ["launch"], f"{path}: bad utm_medium on {href}"
                assert qs.get("utm_campaign") == ["spring26"], f"{path}: bad utm_campaign on {href}"

            if path == "/claude-mcp/":
                readonly_href = page.locator("a.connect-cta-readonly").get_attribute("href")
                assert readonly_href is not None
                ro_qs = parse_qs(urlparse(readonly_href).query)
                assert ro_qs.get("scope") == ["read"], f"Lost scope=read on {readonly_href}"
                assert ro_qs.get("utm_source") == ["producthunt"]
                assert ro_qs.get("utm_medium") == ["launch"]
                assert ro_qs.get("utm_campaign") == ["spring26"]

            if path == "/privacy/":
                root_links = [h for h in app_hrefs if urlparse(h).path in ("", "/")]
                assert root_links, "Expected bare app.keepfor.me root link on /privacy/"
                for root_href in root_links:
                    root_qs = parse_qs(urlparse(root_href).query)
                    assert root_qs.get("utm_source") == ["producthunt"]
                    assert root_qs.get("utm_medium") == ["launch"]

            # Internal keepfor.me links must also carry UTMs and preserve relative form
            internal_hrefs = _collect_internal_hrefs(page)
            assert internal_hrefs, f"{path}: expected at least one internal keepfor.me link"
            for internal_href in internal_hrefs:
                if not internal_href.startswith("http") and not internal_href.startswith("//"):
                    assert internal_href.startswith("/"), f"{path}: expected root-relative link, got {internal_href}"
                internal_qs = parse_qs(urlparse(internal_href).query)
                assert internal_qs.get("utm_source") == ["producthunt"], (
                    f"{path}: bad utm_source on internal link {internal_href}"
                )
                assert internal_qs.get("utm_medium") == ["launch"], (
                    f"{path}: bad utm_medium on internal link {internal_href}"
                )
                assert internal_qs.get("utm_campaign") == ["spring26"], (
                    f"{path}: bad utm_campaign on internal link {internal_href}"
                )

            # Fragment-only, mailto/tel/javascript, and external non-app links must remain untouched
            for untouched_href in _collect_untouched_hrefs(page):
                if untouched_href.startswith("#"):
                    assert "?" not in untouched_href, f"{path}: fragment link modified: {untouched_href}"
                else:
                    untouched_qs = parse_qs(urlparse(untouched_href).query)
                    for key in ("utm_source", "utm_medium", "utm_campaign"):
                        assert key not in untouched_qs, (
                            f"{path}: non-target link {untouched_href} modified"
                        )

            # Runtime privacy check: no cookies or web storage set
            assert page.evaluate("document.cookie") == ""
            assert page.evaluate("window.localStorage.length") == 0
            assert page.evaluate("window.sessionStorage.length") == 0
    finally:
        context.close()


def test_cta_rewrite_order_keeps_utms_on_primary_and_login_ctas(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    try:
        # Override KFM_CONFIG before site.js loads to prove initGlobalCTAs runs before passthrough
        page.add_init_script(
            """
            window.KFM_CONFIG = {
              ctaText: 'Join now',
              ctaUrl: 'https://app.keepfor.me/auth/register?plan=pro#signup',
              loginText: 'Sign in',
              loginUrl: 'https://app.keepfor.me/auth/login#form'
            };
            """
        )
        page.goto(
            f"{base_url}/?utm_source=producthunt&utm_medium=launch",
            wait_until="domcontentloaded",
        )

        primary_hrefs = page.eval_on_selector_all(
            '[data-kfm-cta="primary"], .kfm-primary-cta',
            "els => els.map(el => el.getAttribute('href'))",
        )
        assert primary_hrefs
        for href in primary_hrefs:
            parsed = urlparse(href)
            qs = parse_qs(parsed.query)
            assert parsed.fragment == "signup"
            assert qs.get("plan") == ["pro"]
            assert qs.get("utm_source") == ["producthunt"]
            assert qs.get("utm_medium") == ["launch"]

        login_hrefs = page.eval_on_selector_all(
            '[data-kfm-cta="login"], .kfm-login-cta',
            "els => els.map(el => el.getAttribute('href'))",
        )
        assert login_hrefs
        for href in login_hrefs:
            parsed = urlparse(href)
            qs = parse_qs(parsed.query)
            assert parsed.fragment == "form"
            assert qs.get("utm_source") == ["producthunt"]
            assert qs.get("utm_medium") == ["launch"]
    finally:
        context.close()


def test_existing_utm_on_link_not_overwritten_and_sanitization(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    try:
        long_campaign = "c" * 260
        page.goto(
            f"{base_url}/?utm_source=%20%20newsletter%20%20&utm_medium=%20%20&utm_campaign={long_campaign}",
            wait_until="domcontentloaded",
        )
        # Inject a test link with its own utm_source and hash, then trigger click handler
        page.evaluate(
            """() => {
                const a = document.createElement('a');
                a.id = 'custom-utm-link';
                a.href = 'https://app.keepfor.me/connect/claude?utm_source=docs&scope=read#sec';
                a.textContent = 'Custom';
                a.addEventListener('click', (e) => e.preventDefault());
                document.body.appendChild(a);
            }"""
        )
        page.locator("#custom-utm-link").click()
        custom_href = page.locator("#custom-utm-link").get_attribute("href")
        parsed = urlparse(custom_href)
        qs = parse_qs(parsed.query)
        assert qs.get("utm_source") == ["docs"], f"Existing utm_source overwritten: {custom_href}"
        assert qs.get("scope") == ["read"]
        assert "utm_medium" not in qs, f"Empty utm_medium should be dropped: {custom_href}"
        assert qs.get("utm_campaign") == ["c" * 200], "utm_campaign should be capped at 200 chars"
        assert parsed.fragment == "sec"

        # Primary CTA should receive sanitized utm_source=newsletter
        hero_href = page.locator("a.btn-hero-primary.kfm-primary-cta").get_attribute("href")
        hero_qs = parse_qs(urlparse(hero_href).query)
        assert hero_qs.get("utm_source") == ["newsletter"]
        assert "utm_medium" not in hero_qs
        assert hero_qs.get("utm_campaign") == ["c" * 200]
    finally:
        context.close()


def test_external_referrer_cross_origin_navigation_and_header(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    alt_origin = f"http://localhost:{local_server}"

    # 1. Cross-origin navigation from localhost -> 127.0.0.1 with Referrer-Policy: unsafe-url
    #    so document.referrer contains the full URL (scheme, host, port, path, query)
    context = browser.new_context()
    page = context.new_page()
    try:
        page.goto(
            f"{alt_origin}/__ext_referrer__?from=blog&secret=token&target={base_url}/",
            wait_until="domcontentloaded",
        )
        page.locator("#go").click()
        page.wait_for_load_state("domcontentloaded")

        doc_ref = page.evaluate("document.referrer")
        assert f"localhost:{local_server}/__ext_referrer__" in doc_ref
        assert "secret=token" in doc_ref

        app_hrefs = _collect_app_hrefs(page)
        assert app_hrefs
        for href in app_hrefs:
            qs = parse_qs(urlparse(href).query)
            assert qs.get("utm_source") == ["localhost"], f"Expected localhost host only on {href}"
            assert qs.get("utm_medium") == ["referral"], f"Expected referral medium on {href}"
            assert "utm_campaign" not in qs
            assert "secret" not in href
            assert "__ext_referrer__" not in href
            assert str(local_server) not in href
    finally:
        context.close()

    # 2. External HTTPS referrer with mixed case, port, path, and query
    context2 = browser.new_context()
    page2 = context2.new_page()
    try:
        page2.add_init_script(
            """
            Object.defineProperty(document, 'referrer', {
              get: () => 'https://News.YCombinator.com:8443/item?id=12345&secret=token'
            });
            """
        )
        page2.goto(f"{base_url}/pricing/", wait_until="domcontentloaded")
        app_hrefs = _collect_app_hrefs(page2)
        assert app_hrefs
        for href in app_hrefs:
            qs = parse_qs(urlparse(href).query)
            assert qs.get("utm_source") == ["news.ycombinator.com"]
            assert qs.get("utm_medium") == ["referral"]
            assert "12345" not in href
            assert "secret" not in href
            assert "8443" not in href
    finally:
        context2.close()


def test_internal_or_empty_referrer_leaves_app_links_unchanged(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"

    # 1. Empty referrer, no UTMs
    context = browser.new_context()
    page = context.new_page()
    try:
        page.goto(f"{base_url}/privacy/", wait_until="domcontentloaded")
        assert page.evaluate("document.referrer") == ""
        for href in _collect_app_hrefs(page):
            assert "utm_" not in href, f"Unexpected utm param with no referrer: {href}"
        # Bare root link on privacy/ must remain exact
        assert "https://app.keepfor.me" in _collect_app_hrefs(page)

        # 2. Same-origin internal navigation (127.0.0.1 -> 127.0.0.1/pricing/)
        page.goto(f"{base_url}/", wait_until="domcontentloaded")
        page.locator('a[href="/pricing/"]').first.click()
        page.wait_for_load_state("domcontentloaded")
        assert page.evaluate("document.referrer").startswith(base_url)
        for href in _collect_app_hrefs(page):
            assert "utm_" not in href, f"Unexpected utm param with internal referrer: {href}"
    finally:
        context.close()

    # 3. Referrer from keepfor.me, www.keepfor.me, and app.keepfor.me
    for internal_ref in (
        "https://keepfor.me/pricing/",
        "https://www.keepfor.me/",
        "https://app.keepfor.me/library",
    ):
        ctx = browser.new_context()
        p = ctx.new_page()
        try:
            p.add_init_script(
                f"""
                Object.defineProperty(document, 'referrer', {{
                  get: () => {internal_ref!r}
                }});
                """
            )
            p.goto(f"{base_url}/", wait_until="domcontentloaded")
            assert p.evaluate("document.referrer") == internal_ref
            for href in _collect_app_hrefs(p):
                assert "utm_" not in href, f"Unexpected utm param for {internal_ref}: {href}"
            for href in _collect_internal_hrefs(p):
                assert "utm_" not in href, f"Unexpected utm param on internal link for {internal_ref}: {href}"
        finally:
            ctx.close()


def test_landing_utms_override_external_referrer(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    try:
        page.add_init_script(
            """
            Object.defineProperty(document, 'referrer', {
              get: () => 'https://news.ycombinator.com/item?id=99'
            });
            """
        )
        page.goto(f"{base_url}/?utm_source=newsletter", wait_until="domcontentloaded")
        assert page.evaluate("document.referrer") == "https://news.ycombinator.com/item?id=99"
        app_hrefs = _collect_app_hrefs(page)
        assert app_hrefs
        for href in app_hrefs:
            qs = parse_qs(urlparse(href).query)
            assert qs.get("utm_source") == ["newsletter"]
            assert "utm_medium" not in qs, f"Referrer medium leaked into {href}"
    finally:
        context.close()


def test_redirect_pages_forward_utms_and_referrer(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"

    def _capture_redirect(url_to_open: str, referrer: str | None = None) -> list[str]:
        requested = []
        ctx = browser.new_context()
        page = ctx.new_page()
        if referrer:
            page.add_init_script(
                f"""
                Object.defineProperty(document, 'referrer', {{
                  get: () => {referrer!r}
                }});
                """
            )

        def handle_route(route):
            requested.append(route.request.url)
            route.abort()

        page.route("https://app.keepfor.me/**", handle_route)
        try:
            page.goto(url_to_open, wait_until="domcontentloaded")
        except PlaywrightError:
            # location.replace triggers immediate navigation that route.abort() cancels
            pass
        finally:
            ctx.close()
        return requested

    # 1. /auth/register/ with UTMs
    reqs = _capture_redirect(
        f"{base_url}/auth/register/?utm_source=producthunt&utm_medium=launch&utm_campaign=ph26"
    )
    assert len(reqs) == 1, f"Expected 1 intercepted redirect request, got {reqs}"
    parsed = urlparse(reqs[0])
    assert parsed.path == "/auth/register"
    qs = parse_qs(parsed.query)
    assert qs == {
        "utm_source": ["producthunt"],
        "utm_medium": ["launch"],
        "utm_campaign": ["ph26"],
    }

    # 2. /auth/login/ with UTMs
    reqs_login = _capture_redirect(
        f"{base_url}/auth/login/?utm_source=github&utm_medium=readme"
    )
    assert len(reqs_login) == 1, f"Expected 1 intercepted redirect request, got {reqs_login}"
    parsed_login = urlparse(reqs_login[0])
    assert parsed_login.path == "/auth/login"
    assert parse_qs(parsed_login.query) == {
        "utm_source": ["github"],
        "utm_medium": ["readme"],
    }

    # 3. /auth/register/ with external referrer and no UTMs
    reqs_ref = _capture_redirect(
        f"{base_url}/auth/register/",
        referrer="https://Lobste.rs:8443/s/abc123?foo=bar",
    )
    assert len(reqs_ref) == 1, f"Expected 1 intercepted redirect request, got {reqs_ref}"
    assert parse_qs(urlparse(reqs_ref[0]).query) == {
        "utm_source": ["lobste.rs"],
        "utm_medium": ["referral"],
    }

    # 4. /auth/register/ with app.keepfor.me referrer redirects bare
    reqs_app_ref = _capture_redirect(
        f"{base_url}/auth/register/",
        referrer="https://app.keepfor.me/library",
    )
    assert reqs_app_ref == ["https://app.keepfor.me/auth/register"]

    # 5. /auth/register/ with no UTMs and no referrer
    reqs_plain = _capture_redirect(f"{base_url}/auth/register/")
    assert reqs_plain == ["https://app.keepfor.me/auth/register"]


def test_click_through_start_free_trial_sends_utms(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    requested = []

    def handle_route(route):
        requested.append(route.request.url)
        route.abort()

    page.route("https://app.keepfor.me/**", handle_route)
    try:
        page.goto(
            f"{base_url}/?utm_source=producthunt&utm_medium=launch",
            wait_until="domcontentloaded",
        )
        try:
            page.locator("a.btn-hero-primary.kfm-primary-cta", has_text="Start free trial").click()
        except PlaywrightError:
            pass
        assert requested == [
            "https://app.keepfor.me/auth/register?utm_source=producthunt&utm_medium=launch"
        ]

        # Also verify click delegation re-applies UTMs if href was reset post-load
        requested.clear()
        page.goto(
            f"{base_url}/?utm_source=producthunt&utm_medium=launch",
            wait_until="domcontentloaded",
        )
        page.evaluate(
            """() => {
                document.querySelector('a.btn-hero-primary.kfm-primary-cta')
                  .setAttribute('href', 'https://app.keepfor.me/auth/register');
            }"""
        )
        try:
            page.locator("a.btn-hero-primary.kfm-primary-cta", has_text="Start free trial").click()
        except PlaywrightError:
            pass
        assert requested == [
            "https://app.keepfor.me/auth/register?utm_source=producthunt&utm_medium=launch"
        ]
    finally:
        context.close()


def test_utm_landing_internal_navigation_multi_hop_then_signup(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    requested = []

    def handle_route(route):
        requested.append(route.request.url)
        route.abort()

    page.route("https://app.keepfor.me/**", handle_route)
    try:
        # Hop 1: land on / with UTMs, click Pricing
        page.goto(
            f"{base_url}/?utm_source=producthunt&utm_medium=launch",
            wait_until="domcontentloaded",
        )
        page.locator('header a[href^="/pricing/"]').first.click()
        page.wait_for_load_state("domcontentloaded")

        pricing_parsed = urlparse(page.url)
        assert pricing_parsed.path == "/pricing/"
        assert parse_qs(pricing_parsed.query) == {
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }

        pricing_app_hrefs = _collect_app_hrefs(page)
        assert pricing_app_hrefs
        for href in pricing_app_hrefs:
            qs = parse_qs(urlparse(href).query)
            assert qs.get("utm_source") == ["producthunt"]
            assert qs.get("utm_medium") == ["launch"]

        # Hop 2: click /claude-mcp/ from /pricing/, verify URL and app links (including scope=read)
        page.locator('a[href^="/claude-mcp/"]').first.click()
        page.wait_for_load_state("domcontentloaded")

        mcp_parsed = urlparse(page.url)
        assert mcp_parsed.path == "/claude-mcp/"
        assert parse_qs(mcp_parsed.query) == {
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }

        mcp_app_hrefs = _collect_app_hrefs(page)
        assert mcp_app_hrefs
        for href in mcp_app_hrefs:
            qs = parse_qs(urlparse(href).query)
            assert qs.get("utm_source") == ["producthunt"]
            assert qs.get("utm_medium") == ["launch"]

        readonly_href = page.locator("a.connect-cta-readonly").get_attribute("href")
        assert parse_qs(urlparse(readonly_href).query) == {
            "scope": ["read"],
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }

        # Privacy holds after multi-hop internal navigation
        assert page.evaluate("document.cookie") == ""
        assert page.evaluate("window.localStorage.length") == 0
        assert page.evaluate("window.sessionStorage.length") == 0

        # Signup click on /claude-mcp/ keeps UTMs
        try:
            page.locator('a.kfm-primary-cta').first.click()
        except PlaywrightError:
            pass
        assert requested == [
            "https://app.keepfor.me/auth/register?utm_source=producthunt&utm_medium=launch"
        ]
    finally:
        context.close()


def test_external_referrer_internal_navigation_then_signup(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    alt_origin = f"http://localhost:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    requested = []

    def handle_route(route):
        requested.append(route.request.url)
        route.abort()

    page.route("https://app.keepfor.me/**", handle_route)
    try:
        # Arrive on / from cross-origin external referrer
        page.goto(
            f"{alt_origin}/__ext_referrer__?from=hn&target={base_url}/",
            wait_until="domcontentloaded",
        )
        page.locator("#go").click()
        page.wait_for_load_state("domcontentloaded")

        # Click internal Pricing link
        page.locator('header a[href^="/pricing/"]').first.click()
        page.wait_for_load_state("domcontentloaded")

        pricing_parsed = urlparse(page.url)
        assert pricing_parsed.path == "/pricing/"
        assert parse_qs(pricing_parsed.query) == {
            "utm_source": ["localhost"],
            "utm_medium": ["referral"],
        }
        assert page.evaluate("document.referrer").startswith(base_url)

        app_hrefs = _collect_app_hrefs(page)
        assert app_hrefs
        for href in app_hrefs:
            qs = parse_qs(urlparse(href).query)
            assert qs.get("utm_source") == ["localhost"]
            assert qs.get("utm_medium") == ["referral"]

        # Privacy holds after internal navigation from external referrer
        assert page.evaluate("document.cookie") == ""
        assert page.evaluate("window.localStorage.length") == 0
        assert page.evaluate("window.sessionStorage.length") == 0

        # Signup CTA on /pricing/ forwards referral attribution
        try:
            page.locator("a.kfm-primary-cta").first.click()
        except PlaywrightError:
            pass
        assert requested == [
            "https://app.keepfor.me/auth/register?utm_source=localhost&utm_medium=referral"
        ]
    finally:
        context.close()


def test_internal_links_preserve_query_hash_relative_form_and_skip_non_targets(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    try:
        page.goto(
            f"{base_url}/?utm_source=producthunt&utm_medium=launch",
            wait_until="domcontentloaded",
        )

        # Existing root-relative link with hash (/#mcp) keeps root-relative form and hash
        mcp_href = page.locator('a[href^="/?utm_source="][href$="#mcp"]').first.get_attribute("href")
        assert mcp_href == "/?utm_source=producthunt&utm_medium=launch#mcp"

        # Existing fragment-only and external non-app links stay unchanged on /
        assert page.locator('a[href="#showcase"]').first.get_attribute("href") == "#showcase"
        chrome_href = page.locator('a[href^="https://chromewebstore.google.com/"]').first.get_attribute("href")
        assert "utm_" not in chrome_href
        firefox_href = page.locator('a[href^="https://addons.mozilla.org/"]').first.get_attribute("href")
        assert "utm_" not in firefox_href
        github_href = page.locator('a[href^="https://github.com/"]').first.get_attribute("href")
        assert "utm_" not in github_href

        # Inject diverse internal and non-target links and verify click/contextmenu delegation refresh
        page.evaluate(
            """() => {
                const specs = [
                    { id: 'inj-query-hash', href: '/pricing/?plan=pro#faq' },
                    { id: 'inj-existing-utm', href: '/pricing/?utm_source=docs&plan=pro#faq' },
                    { id: 'inj-rel', href: '../pricing/?tier=personal#plans' },
                    { id: 'inj-abs-kfm', href: 'https://keepfor.me/self-host/#edge' },
                    { id: 'inj-abs-www', href: 'https://www.keepfor.me/pricing/?plan=pro' },
                    { id: 'inj-frag', href: '#faq' },
                    { id: 'inj-mailto', href: 'mailto:privacy@keepfor.me' },
                    { id: 'inj-tel', href: 'tel:+15551234567' },
                    { id: 'inj-js', href: 'javascript:void(0)' },
                    { id: 'inj-oss', href: 'https://oss.keepfor.me' }
                ];
                for (const spec of specs) {
                    const a = document.createElement('a');
                    a.id = spec.id;
                    a.href = spec.href;
                    a.textContent = spec.id;
                    a.addEventListener('click', (e) => e.preventDefault());
                    document.body.appendChild(a);
                }
            }"""
        )

        # Trigger delegated contextmenu / click events to rewrite injected anchors
        for link_id in (
            "#inj-query-hash",
            "#inj-existing-utm",
            "#inj-rel",
            "#inj-abs-kfm",
            "#inj-abs-www",
            "#inj-frag",
            "#inj-mailto",
            "#inj-tel",
            "#inj-js",
            "#inj-oss",
        ):
            page.locator(link_id).dispatch_event("contextmenu")

        q_hash = page.locator("#inj-query-hash").get_attribute("href")
        assert q_hash.startswith("/pricing/?")
        assert urlparse(q_hash).fragment == "faq"
        assert parse_qs(urlparse(q_hash).query) == {
            "plan": ["pro"],
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }

        existing_utm = page.locator("#inj-existing-utm").get_attribute("href")
        assert existing_utm.startswith("/pricing/?")
        assert urlparse(existing_utm).fragment == "faq"
        assert parse_qs(urlparse(existing_utm).query) == {
            "utm_source": ["docs"],
            "plan": ["pro"],
            "utm_medium": ["launch"],
        }

        rel_href = page.locator("#inj-rel").get_attribute("href")
        assert rel_href.startswith("../pricing/?")
        assert urlparse(rel_href).fragment == "plans"
        assert parse_qs(urlparse(rel_href).query) == {
            "tier": ["personal"],
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }

        abs_kfm = page.locator("#inj-abs-kfm").get_attribute("href")
        assert abs_kfm.startswith("https://keepfor.me/self-host/?")
        assert urlparse(abs_kfm).fragment == "edge"
        assert parse_qs(urlparse(abs_kfm).query) == {
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }

        abs_www = page.locator("#inj-abs-www").get_attribute("href")
        assert abs_www.startswith("https://www.keepfor.me/pricing/?")
        assert parse_qs(urlparse(abs_www).query) == {
            "plan": ["pro"],
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }

        assert page.locator("#inj-frag").get_attribute("href") == "#faq"
        assert page.locator("#inj-mailto").get_attribute("href") == "mailto:privacy@keepfor.me"
        assert page.locator("#inj-tel").get_attribute("href") == "tel:+15551234567"
        assert page.locator("#inj-js").get_attribute("href") == "javascript:void(0)"
        assert page.locator("#inj-oss").get_attribute("href") == "https://oss.keepfor.me"

        # Verify click delegation re-applies UTMs on internal links if href was reset post-load
        page.evaluate(
            """() => {
                document.querySelector('#inj-query-hash').setAttribute('href', '/pricing/?plan=pro#faq');
            }"""
        )
        page.locator("#inj-query-hash").click()
        reapplied = page.locator("#inj-query-hash").get_attribute("href")
        assert parse_qs(urlparse(reapplied).query) == {
            "plan": ["pro"],
            "utm_source": ["producthunt"],
            "utm_medium": ["launch"],
        }
        assert urlparse(reapplied).fragment == "faq"
    finally:
        context.close()


def test_internal_links_unchanged_without_passthrough_params(browser, local_server):
    base_url = f"http://127.0.0.1:{local_server}"
    context = browser.new_context()
    page = context.new_page()
    try:
        for path in ("/", "/pricing/"):
            page.goto(f"{base_url}{path}", wait_until="domcontentloaded")
            internal_hrefs = _collect_internal_hrefs(page)
            assert internal_hrefs
            for href in internal_hrefs:
                assert "utm_" not in href, f"{path}: unexpected utm param on {href}"
                assert "?" not in href, f"{path}: unexpected query added to {href}"
    finally:
        context.close()


def test_static_no_analytics_no_storage_and_no_em_dashes():
    html_files = sorted(glob.glob(os.path.join(BASE_DIR, "**", "*.html"), recursive=True))
    assert html_files

    for path in html_files:
        rel = os.path.relpath(path, BASE_DIR)
        with open(path, "r", encoding="utf-8") as f:
            content = f.read()
        soup = BeautifulSoup(content, "html.parser")
        for script in soup.find_all("script"):
            src = script.get("src") or ""
            assert "plausible" not in src.lower(), f"{rel}: enabled plausible script tag found"
            assert "analytics" not in src.lower(), f"{rel}: enabled analytics script tag found"
            inline = script.string or ""
            for forbidden in ("document.cookie", "localStorage", "sessionStorage"):
                assert forbidden not in inline, f"{rel}: inline script uses {forbidden}"

    with open(os.path.join(BASE_DIR, "assets/js/site.js"), "r", encoding="utf-8") as f:
        site_js = f.read()
    for forbidden in ("document.cookie", "localStorage", "sessionStorage", "plausible"):
        assert forbidden not in site_js, f"assets/js/site.js contains forbidden reference: {forbidden}"

    dash_regex = re.compile(
        chr(0x2014) + "|" + chr(0x2013) + "|" + "&" + "mdash;" + "|" + "&" + "ndash;" + "|" + "&#" + "8212;" + "|" + "&#" + "8211;"
    )
    for rel in [
        "assets/js/site.js",
        "auth/register/index.html",
        "auth/login/index.html",
        "docs/utm-passthrough.md",
        "scripts/test_utm_passthrough.py",
    ]:
        with open(os.path.join(BASE_DIR, rel), "r", encoding="utf-8") as f:
            assert not dash_regex.findall(f.read()), f"{rel}: contains em or en dash"
