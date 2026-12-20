# UTM and Referrer Passthrough to `app.keepfor.me`

`keepfor.me` forwards campaign and referral attribution to `app.keepfor.me` using `assets/js/site.js` without cookies, `localStorage`, `sessionStorage`, or third-party browser analytics scripts.

## Behavior

1. **Landing UTMs (`utm_source`, `utm_medium`, `utm_campaign`):**
   - Read from `window.location.search` via `URLSearchParams`.
   - Values are trimmed, capped at 200 characters, and dropped if empty.
   - If any of `utm_source`, `utm_medium`, or `utm_campaign` is present after sanitization, those values are forwarded and `document.referrer` is ignored.

2. **External referrer fallback:**
   - When no landing UTM parameters are present, `assets/js/site.js` inspects `document.referrer` (for `http:` and `https:` URLs).
   - If the referrer hostname is non-empty and is not `keepfor.me`, `www.keepfor.me`, or the current hostname, links receive:
     - `utm_source=<lowercase referrer hostname>` (no scheme, path, query, or port)
     - `utm_medium=referral`
   - Internal referrers and empty referrers add no parameters.

3. **Link rewriting and CTA ordering:**
   - On `DOMContentLoaded`, `initUtmPassthrough()` runs immediately after `initGlobalCTAs()` so global CTA URL rewrites retain forwarded parameters.
   - Every `<a>` whose resolved URL host is `app.keepfor.me` (register, login, connect, and the bare app root) is updated using `URL` and `URLSearchParams`.
   - Existing query parameters (such as `?scope=read`) and URL hashes are preserved, and any UTM parameter already set on an anchor is not overwritten.
   - Delegated listeners on `click`, `auxclick`, and `contextmenu` refresh `app.keepfor.me` links before navigation.
   - Non-app links and internal `keepfor.me` links are untouched.

4. **Auth redirect pages (`/auth/register/` and `/auth/login/`):**
   - Both pages load `/assets/js/site.js` in `<head>` and call `window.kfmRedirectWithUtm(...)` using `location.replace(...)` so forwarded parameters are preserved on redirect.
   - The static `<meta http-equiv="refresh">` is wrapped in `<noscript>` alongside the fallback body link so JS-capable browsers do not race and drop query parameters, while no-JS clients still redirect.

## Verification

Run the targeted Playwright and static test suite:

```bash
python3 -m pytest scripts/test_utm_passthrough.py -q -p no:cacheprovider
```
