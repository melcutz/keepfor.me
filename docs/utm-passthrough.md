# UTM and Referrer Passthrough to `app.keepfor.me`

`keepfor.me` forwards campaign and referral attribution to `app.keepfor.me` using `assets/js/site.js` without cookies, `localStorage`, `sessionStorage`, or third-party browser analytics scripts.

## Behavior

1. **Landing UTMs (`utm_source`, `utm_medium`, `utm_campaign`):**
   - Read from `window.location.search` via `URLSearchParams`.
   - Values are trimmed, capped at 200 characters, and dropped if empty.
   - If any of `utm_source`, `utm_medium`, or `utm_campaign` is present after sanitization, those values are forwarded and `document.referrer` is ignored.

2. **External referrer fallback:**
   - When no landing UTM parameters are present, `assets/js/site.js` inspects `document.referrer` (for `http:` and `https:` URLs).
   - If the referrer hostname is non-empty and is not `keepfor.me`, `www.keepfor.me`, `app.keepfor.me`, or the current hostname, links receive:
     - `utm_source=<lowercase referrer hostname>` (no scheme, path, query, or port)
     - `utm_medium=referral`
   - Internal referrers (including `app.keepfor.me`) and empty referrers add no parameters.

3. **Link rewriting, internal-navigation propagation, and CTA ordering:**
   - On `DOMContentLoaded`, `initUtmPassthrough()` runs immediately after `initGlobalCTAs()` so global CTA URL rewrites retain forwarded parameters.
   - When passthrough parameters are present, `assets/js/site.js` updates both `app.keepfor.me` links and internal `keepfor.me` links (same-origin anchors and `keepfor.me` / `www.keepfor.me` hosts, including `/auth/register/` and `/auth/login/`).
   - Internal relative links preserve their written form (for example, root-relative `/pricing/` stays root-relative with the query appended rather than becoming an absolute URL).
   - Because internal links carry the parameters into subsequent page loads, attribution survives multi-hop navigation across marketing pages (including external-referrer landings where later pages have an internal `document.referrer`).
   - Existing query parameters (such as `?scope=read` or `?plan=pro`) and URL hashes are preserved, and any UTM parameter already set on an anchor is not overwritten.
   - Delegated listeners on `click`, `auxclick`, and `contextmenu` refresh target `app.keepfor.me` and internal links before navigation.
   - Pure fragment links (`#faq`), non-HTTP(S) links (`mailto:`, `tel:`, `javascript:`), and links to other external hosts (Chrome Web Store, Firefox Add-ons, GitHub, etc.) are untouched. When no passthrough parameters exist on the page, nothing is modified.

4. **Auth redirect pages (`/auth/register/` and `/auth/login/`):**
   - Both pages load `/assets/js/site.js` in `<head>` and call `window.kfmRedirectWithUtm(...)` using `location.replace(...)` so forwarded parameters are preserved on redirect.
   - The static `<meta http-equiv="refresh">` is wrapped in `<noscript>` alongside the fallback body link so JS-capable browsers do not race and drop query parameters, while no-JS clients still redirect.

## Verification

Run the targeted Playwright and static test suite:

```bash
python3 -m pytest scripts/test_utm_passthrough.py -q -p no:cacheprovider
```
