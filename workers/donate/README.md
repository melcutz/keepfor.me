# Keepfor Donate Worker

Cloudflare Worker that gates access to the donation URL using Cloudflare Turnstile and rate limiting to prevent automated card-testing abuse.

## Overview

- Route: `keepfor.me/donate*` (exact matching on `/donate` and `/donate/`; non-matching paths pass through to origin)
- Method handling:
  - `GET` / `HEAD`: Returns a minimal HTML page with the Turnstile widget, disabled submit button until verified, and navigation back to keepfor.me.
  - `POST`: Enforces rate limiting, validates the Turnstile response token via Cloudflare siteverify server-side, and on success responds with an HTTP 302 redirect to the secret donation URL.
  - Other methods: Returns 405 Method Not Allowed.

## Rate Limiting Architecture

- Uses the Workers Rate Limiting binding (`env.DONATE_LIMITER`), configured for 5 POST requests per IP per 60 seconds.
- In-memory fallback: If the binding is absent (such as in local development or unit tests), an in-memory per-isolate Map counter enforces the same 5 requests per 60 seconds limit with automatic pruning to prevent unbounded growth.
- Fail-open limiter: Binding errors fail open for the rate limiter only, as server-side Turnstile verification remains the authoritative gate against bots.
- Best-effort damping: Rate limiting serves as best-effort abuse damping; Turnstile is the primary verification gate.

## Content Security Policy (CSP)

- The Worker applies strict security headers on all responses, including:
  `default-src 'none'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; style-src 'unsafe-inline'; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; base-uri 'none'; frame-ancestors 'none'`
- CSP `form-action` reasoning: `form-action` is intentionally omitted because browsers enforce it against the post-submit redirect. When the client submits the form to `/donate` and the server responds with a 302 redirect to the external donation URL, browsers apply the origin page's `form-action` directive to the redirect target. Restricting `form-action` would block the redirect to the external donation page, so `form-action` is intentionally omitted to keep the redirect target unconstrained.

## Secrets and Configuration

Secrets are never committed to the repository and are configured via Wrangler:

```bash
# Provide values via stdin from a secure local source:
npx wrangler secret put TURNSTILE_SECRET
npx wrangler secret put DONATE_URL
```

- `TURNSTILE_SITEKEY`: Defined in `wrangler.toml` (public sitekey).
- `TURNSTILE_SECRET`: Cloudflare Turnstile secret key.
- `DONATE_URL`: Target destination URL (must be an https URL).
- Account ID: Supplied at deploy time via the `CLOUDFLARE_ACCOUNT_ID` environment variable (not stored in `wrangler.toml`).

## Deployment

Deploy using Wrangler:

```bash
CLOUDFLARE_ACCOUNT_ID="<your-account-id>" npx wrangler deploy
```

## Running Tests

Run the Vitest test suite:

```bash
npm test
```
