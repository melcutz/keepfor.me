# Firefox Extension Smoke Test

Automated Selenium + geckodriver smoke suite for the Keepfor.me Firefox MV3 extension and its public listing on `addons.mozilla.org`.

## Overview

Two scripts provide end-to-end verification without manual clicking:

1. `scripts/firefox_smoke.py` builds (or loads via `--xpi` / `--zip`) the Firefox extension package, installs it as a temporary add-on in a clean Firefox profile, opens `popup.html` in tab mode with a pinned extension UUID, verifies the OAuth PKCE `S256` start flow, and (when QA credentials are provided) signs in, saves a unique nonce-tagged URL, deletes only that item, and cleans up.
2. `scripts/amo_button_check.py` loads the public listing on `addons.mozilla.org` once in a clean temporary profile, verifies the "Add to Firefox" button points to an `.xpi` path for the expected version (defaults to the version in `browser-extension/manifest.json` and can be overridden with `--version`), and performs an informational click check on the Firefox install prompt.

## Environment Variables

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `KEEPFOR_FF_SMOKE_EMAIL` | For sign-in steps | unset | QA account email. Local part must contain `qa+` (for example, `qa+example@<domain>`). |
| `KEEPFOR_FF_SMOKE_PASSWORD` | For sign-in steps | unset | Password for the `qa+` account. Never printed or logged. |
| `KEEPFOR_FF_SMOKE_SERVER` | No | `https://app.keepfor.me` | Target Keepfor server base URL (for example, `https://staging.keepfor.me`). |
| `CF_ACCESS_CLIENT_ID` | For staging / `--cf-access` | unset | Cloudflare Access service token client ID header value. Never printed or logged. |
| `CF_ACCESS_CLIENT_SECRET` | For staging / `--cf-access` | unset | Cloudflare Access service token client secret header value. Never printed or logged. |
| `FIREFOX_BIN` | No | `firefox` on `PATH` | Path to the Firefox binary. |
| `GECKODRIVER_PATH` | No | `geckodriver` on `PATH` | Path to the `geckodriver` executable. |

Safety guard: if `KEEPFOR_FF_SMOKE_EMAIL` is set and its local part (before `@`) does not contain `qa+`, `scripts/firefox_smoke.py` refuses to run sign-in and exits with code `2`.

## Smoke Steps (`scripts/firefox_smoke.py`)

Each step is reported as `PASS`, `FAIL`, or `SKIP`:

1. `install`: Installs the built Firefox extension zip as a temporary add-on (`extensions.webextensions.uuids` pins the extension UUID). When targeting a server other than `https://app.keepfor.me`, a temporary copy of the package is used with the target origin added to `host_permissions` (leaving `browser-extension/` untouched).
2. `popup`: Opens `popup.html` as a tab and verifies the signed-out view with the "Sign in to Keepfor" button.
3. `oauth_start`: Clicks Sign in, switches to the `identity.launchWebAuthFlow` window, and verifies the protocol parameters on `/oauth/authorize` (or `/auth/login` redirecting to `/oauth/authorize`): `response_type=code`, `code_challenge_method=S256`, non-empty `code_challenge`, non-empty `state`, `scope` containing `offline_access`, and extension `redirect_uri`. Secret values (`state`, `code_challenge`) are never printed.
4. `sign_in`: Logs in with the `qa+` credentials, approves consent if shown, and confirms the popup switches to the authenticated view.
5. `save`: Supplies a unique target URL carrying a per-run `?keepfor_ff_smoke=<nonce>` query parameter into the popup URL field, clicks Save, and waits for the success status.
6. `delete`: Uses the extension's stored OAuth access token to call `/api/mcp` (`find_item` and `delete_item`, matching strictly on the exact unique smoke URL), then confirms `find_item` no longer returns the item. Using the same MCP endpoint and stored OAuth token that the extension uses avoids fragile UI scraping and never touches other library items.
7. `cleanup`: Runs in a `finally` block to delete any remaining item matching the unique smoke URL and signs out via the popup Sign out control.

## Exit Codes

### `scripts/firefox_smoke.py`

- `0`: All 7 steps passed.
- `1`: One or more steps failed.
- `2`: Safety guard triggered (`KEEPFOR_FF_SMOKE_EMAIL` local part does not contain `qa+`).
- `3`: Credentials missing (`install`, `popup`, and `oauth_start` ran; `sign_in`, `save`, `delete`, and `cleanup` were skipped).

### `scripts/amo_button_check.py`

- `0`: The "Add to Firefox" button was found and its href path ends with `.xpi` for the expected version.
- `1`: The button was missing, unreadable, or pointed to an unexpected version or non-`.xpi` path.

Note: The click check in `scripts/amo_button_check.py` is reported as `INFO` and does not affect the exit code.

## Plan limit

The authenticated `qa+` smoke account (`KEEPFOR_FF_SMOKE_EMAIL`) must be active (not trial-expired or read-only). When an account cannot save because its trial ended, its plan is read-only, or it hit a daily call cap, `/api/mcp` refuses the save with JSON-RPC `-32001` (`limit`).

On a failed `save` step, `scripts/firefox_smoke.py` reads the popup `#status` element's `data-error-kind` attribute and message text to report a specific reason (keeping `save` as `FAIL`, exit code `1`, `delete` as `SKIP`, and `cleanup` running without adding `leftover check error` noise if the stored OAuth token was cleared):

- `save refused: plan limit or read-only account (-32001). Use an active (not trial-expired) qa+ account` (when `data-error-kind="plan_limit"` or text contains `"plan doesn't allow new saves"`)
- `save refused: insufficient scope, sign in again to grant access (-32001)` (when `data-error-kind="insufficient_scope"` or text contains `"grant access"`)
- `save failed with a sign-out message after sign-in; on builds before the plan-limit fix this is also what a plan-limit refusal (-32001) looks like, check the account plan (trial expired / read-only)` (when the popup displays `"Signed out, sign in again"` immediately after a successful `sign_in`)
- `Save failed in popup: <text>` (for any other popup save error)

## Running Locally

Install `selenium` in your Python environment, ensure Firefox and `geckodriver` are available (via `PATH` or `FIREFOX_BIN` / `GECKODRIVER_PATH`), and run from the repository root:

```bash
# Credential-free smoke (runs install, popup, oauth_start; exits 3)
python3 scripts/firefox_smoke.py --headless --json firefox-smoke.json

# Full authenticated smoke (requires a qa+ test account)
KEEPFOR_FF_SMOKE_EMAIL="qa+example@<domain>" \
KEEPFOR_FF_SMOKE_PASSWORD="..." \
python3 scripts/firefox_smoke.py --headless --json firefox-smoke.json

# Staging smoke behind Cloudflare Access (requires mitmproxy + Access env vars)
KEEPFOR_FF_SMOKE_SERVER="https://staging.keepfor.me" \
CF_ACCESS_CLIENT_ID="..." \
CF_ACCESS_CLIENT_SECRET="..." \
KEEPFOR_FF_SMOKE_EMAIL="qa+example@<domain>" \
KEEPFOR_FF_SMOKE_PASSWORD="..." \
python3 scripts/firefox_smoke.py --headless --json firefox-smoke.json

# Read-only AMO listing check
python3 scripts/amo_button_check.py --headless --json amo-check.json

# Optional headed run under Xvfb
xvfb-run -a python3 scripts/amo_button_check.py --no-headless

# Unit tests (no browser, no network, no selenium required)
python3 -m pytest tests/test_firefox_smoke.py -q
```

## Staging and Cloudflare Access

When `KEEPFOR_FF_SMOKE_SERVER` is set to `https://staging.keepfor.me` (or when `--cf-access` is passed, or `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are set for a custom server):

1. `scripts/firefox_smoke.py` verifies both `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET` are present before starting Firefox, failing early if either is missing.
2. It starts an in-process `mitmproxy` instance bound to localhost on an ephemeral port and injects `CF-Access-Client-Id` and `CF-Access-Client-Secret` only on requests whose host matches the configured server.
3. Firefox trusts the temporary `mitmproxy` CA certificate via `certutil` (`libnss3-tools`) when available, or via a temporary Firefox enterprise policy (`Certificates.Install`) cleaned up in `finally`.
4. A temporary copy of the built Firefox add-on includes the target server origin in `host_permissions` so `chrome.permissions.request` resolves without an interactive doorhanger prompt.

Default production runs (`https://app.keepfor.me` without `--cf-access`) do not start `mitmproxy` and do not modify the extension manifest.

## AMO Click-Test Caveat

`scripts/amo_button_check.py` clicks the "Add to Firefox" button after validating its `.xpi` link and inspects Firefox's chrome notification context (`PopupNotifications` and addon install notification elements) over a bounded wait. Depending on Firefox version, headless configuration, and WebDriver automation flags, Firefox may suppress the interactive add-on install prompt during automated sessions. When no prompt appears, the script reports `nothing_happened` as `INFO` with an explicit note that automation commonly suppresses AMO install prompts, rather than treating it as a site defect.

## CI Workflow and Secrets

The manual workflow `.github/workflows/firefox-smoke.yml` triggers only on `workflow_dispatch` with `contents: read` permission. Configure these repository secrets in GitHub Settings before running the workflow:

- `KEEPFOR_FF_SMOKE_EMAIL` (must contain `qa+` in its local part)
- `KEEPFOR_FF_SMOKE_PASSWORD`

The workflow installs `selenium`, runs both `scripts/firefox_smoke.py` and `scripts/amo_button_check.py` using the runner's preinstalled Firefox and `geckodriver`, and uploads the JSON reports as workflow artifacts.
