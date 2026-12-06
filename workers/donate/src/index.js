const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX = 5;
const MAX_MAP_ENTRIES = 1000;

const inMemoryRateLimits = new Map();

export function _resetRateLimit() {
  inMemoryRateLimits.clear();
}

function checkInMemoryRateLimit(ip, now = Date.now()) {
  const windowStart = now - RATE_LIMIT_WINDOW_MS;

  if (inMemoryRateLimits.size > MAX_MAP_ENTRIES) {
    for (const [key, timestamps] of inMemoryRateLimits.entries()) {
      const active = timestamps.filter(t => t > windowStart);
      if (active.length === 0) {
        inMemoryRateLimits.delete(key);
      } else {
        inMemoryRateLimits.set(key, active);
      }
    }
    if (inMemoryRateLimits.size > MAX_MAP_ENTRIES) {
      const oldestKey = inMemoryRateLimits.keys().next().value;
      if (oldestKey) inMemoryRateLimits.delete(oldestKey);
    }
  }

  const existing = inMemoryRateLimits.get(ip) || [];
  const valid = existing.filter(t => t > windowStart);

  if (valid.length >= RATE_LIMIT_MAX) {
    inMemoryRateLimits.set(ip, valid);
    return false;
  }

  valid.push(now);
  inMemoryRateLimits.set(ip, valid);
  return true;
}

function getStandardHeaders(extraHeaders = {}) {
  const headers = new Headers({
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; style-src 'unsafe-inline'; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  });
  for (const [key, value] of Object.entries(extraHeaders)) {
    if (value !== undefined && value !== null) {
      headers.set(key, value);
    }
  }
  return headers;
}

function escapeHtml(str) {
  if (!str) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function renderDonatePage(sitekey) {
  const safeSitekey = escapeHtml(sitekey);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Support Keepfor</title>
  <style>
    :root {
      --bg: #0f172a;
      --card-bg: #1e293b;
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --border: #334155;
      --primary: #3b82f6;
      --primary-hover: #2563eb;
      --primary-disabled: #475569;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f8fafc;
        --card-bg: #ffffff;
        --text: #0f172a;
        --text-muted: #64748b;
        --border: #e2e8f0;
        --primary: #2563eb;
        --primary-hover: #1d4ed8;
        --primary-disabled: #cbd5e1;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      min-height: 100vh;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 2rem;
      max-width: 420px;
      width: 100%;
      text-align: center;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      margin-bottom: 0.75rem;
    }
    p {
      color: var(--text-muted);
      font-size: 0.95rem;
      line-height: 1.5;
      margin-bottom: 1.5rem;
    }
    .widget-container {
      display: flex;
      justify-content: center;
      margin-bottom: 1.5rem;
      min-height: 65px;
    }
    button {
      display: block;
      width: 100%;
      padding: 0.75rem 1rem;
      font-size: 1rem;
      font-weight: 500;
      color: #ffffff;
      background: var(--primary);
      border: none;
      border-radius: 8px;
      cursor: pointer;
      transition: background 0.2s;
    }
    button:hover:not(:disabled) {
      background: var(--primary-hover);
    }
    button:disabled {
      background: var(--primary-disabled);
      cursor: not-allowed;
      opacity: 0.7;
    }
    .back-link {
      display: inline-block;
      margin-top: 1.25rem;
      color: var(--text-muted);
      text-decoration: none;
      font-size: 0.9rem;
    }
    .back-link:hover {
      text-decoration: underline;
    }
  </style>
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" async defer></script>
</head>
<body>
  <div class="card">
    <h1>Support Keepfor</h1>
    <p>Quick check to keep card testers out, then you go straight to the donation page.</p>
    <form method="POST" action="/donate">
      <div class="widget-container">
        <div id="turnstile-widget" class="cf-turnstile" data-sitekey="${safeSitekey}"></div>
      </div>
      <button id="submit-btn" type="submit" disabled>Continue to donate</button>
    </form>
    <a href="https://keepfor.me/" class="back-link">Back to keepfor.me</a>
  </div>
  <script>
    var widgetId;
    function enableSubmit() {
      var btn = document.getElementById('submit-btn');
      if (btn) btn.disabled = false;
    }
    function disableSubmit() {
      var btn = document.getElementById('submit-btn');
      if (btn) btn.disabled = true;
    }
    function initTurnstile() {
      if (window.turnstile && document.getElementById('turnstile-widget')) {
        widgetId = window.turnstile.render('#turnstile-widget', {
          sitekey: '${safeSitekey}',
          callback: enableSubmit,
          'expired-callback': disableSubmit,
          'error-callback': disableSubmit
        });
      }
    }
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function() {
        if (window.turnstile) initTurnstile();
        else window.onloadTurnstileCallback = initTurnstile;
      });
    } else {
      if (window.turnstile) initTurnstile();
      else window.onloadTurnstileCallback = initTurnstile;
    }
    window.addEventListener('pageshow', function(event) {
      var btn = document.getElementById('submit-btn');
      if (btn) btn.disabled = true;
      if (event.persisted && window.turnstile && typeof window.turnstile.reset === 'function') {
        window.turnstile.reset();
      }
    });
  </script>
</body>
</html>`;
}

function renderMessagePage({ title, message, showRetry = false }) {
  const retryHtml = showRetry
    ? `<div style="margin-bottom: 1rem;"><a href="/donate" class="btn-link">Try again</a></div>`
    : '';
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    :root {
      --bg: #0f172a;
      --card-bg: #1e293b;
      --text: #f8fafc;
      --text-muted: #94a3b8;
      --border: #334155;
      --primary: #3b82f6;
      --primary-hover: #2563eb;
    }
    @media (prefers-color-scheme: light) {
      :root {
        --bg: #f8fafc;
        --card-bg: #ffffff;
        --text: #0f172a;
        --text-muted: #64748b;
        --border: #e2e8f0;
        --primary: #2563eb;
        --primary-hover: #1d4ed8;
      }
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      background: var(--bg);
      color: var(--text);
      display: flex;
      min-height: 100vh;
      align-items: center;
      justify-content: center;
      padding: 1.5rem;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 2rem;
      max-width: 420px;
      width: 100%;
      text-align: center;
      box-shadow: 0 4px 6px -1px rgba(0, 0, 0, 0.1);
    }
    h1 {
      font-size: 1.5rem;
      font-weight: 600;
      margin-bottom: 0.75rem;
    }
    p {
      color: var(--text-muted);
      font-size: 0.95rem;
      line-height: 1.5;
      margin-bottom: 1.5rem;
    }
    .btn-link {
      display: block;
      width: 100%;
      padding: 0.75rem 1rem;
      font-size: 1rem;
      font-weight: 500;
      color: #ffffff;
      background: var(--primary);
      border-radius: 8px;
      text-decoration: none;
      transition: background 0.2s;
    }
    .btn-link:hover {
      background: var(--primary-hover);
    }
    .back-link {
      display: inline-block;
      margin-top: 1.25rem;
      color: var(--text-muted);
      text-decoration: none;
      font-size: 0.9rem;
    }
    .back-link:hover {
      text-decoration: underline;
    }
  </style>
</head>
<body>
  <div class="card">
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
    ${retryHtml}
    <div>
      <a href="https://keepfor.me/" class="back-link">Back to keepfor.me</a>
    </div>
  </div>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const pathname = url.pathname;

    // Handle only path /donate and /donate/ (exact)
    if (pathname !== '/donate' && pathname !== '/donate/') {
      return fetch(request);
    }

    const method = request.method;

    if (method !== 'GET' && method !== 'HEAD' && method !== 'POST') {
      const body = renderMessagePage({
        title: 'Method Not Allowed',
        message: 'Method not allowed.',
        showRetry: false,
      });
      return new Response(body, {
        status: 405,
        headers: getStandardHeaders({
          'Content-Type': 'text/html; charset=utf-8',
          Allow: 'GET, HEAD, POST',
        }),
      });
    }

    if (method === 'GET' || method === 'HEAD') {
      const sitekey = env.TURNSTILE_SITEKEY || '';
      const html = renderDonatePage(sitekey);
      const headers = getStandardHeaders({
        'Content-Type': 'text/html; charset=utf-8',
      });
      return new Response(method === 'HEAD' ? null : html, {
        status: 200,
        headers,
      });
    }

    // POST handling
    const clientIp = request.headers.get('CF-Connecting-IP') || 'unknown';

    // 1. Rate limiting
    let rateLimitPassed = true;
    if (env.DONATE_LIMITER && typeof env.DONATE_LIMITER.limit === 'function') {
      try {
        const limitRes = await env.DONATE_LIMITER.limit({ key: clientIp });
        if (limitRes && limitRes.success === false) {
          rateLimitPassed = false;
        }
      } catch (err) {
        // Fail open for limiter binding error; Turnstile is the real gate
        rateLimitPassed = true;
      }
    } else {
      rateLimitPassed = checkInMemoryRateLimit(clientIp);
    }

    if (!rateLimitPassed) {
      const body = renderMessagePage({
        title: 'Support Keepfor',
        message: 'Too many attempts. Please wait a minute and try again.',
        showRetry: true,
      });
      return new Response(body, {
        status: 429,
        headers: getStandardHeaders({
          'Content-Type': 'text/html; charset=utf-8',
          'Retry-After': '60',
        }),
      });
    }

    // 2. Read turnstile token
    let token = '';
    try {
      const formData = await request.formData();
      token = formData.get('cf-turnstile-response') || '';
    } catch (e) {
      token = '';
    }

    if (!token || typeof token !== 'string' || token.trim() === '' || token.length > 2048) {
      const body = renderMessagePage({
        title: 'Support Keepfor',
        message: 'Verification failed. Please try again.',
        showRetry: true,
      });
      return new Response(body, {
        status: 400,
        headers: getStandardHeaders({
          'Content-Type': 'text/html; charset=utf-8',
        }),
      });
    }

    // 3. Verify server-side with timeout (5s)
    let verificationSuccess = false;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);

    try {
      const verifyParams = new URLSearchParams({
        secret: env.TURNSTILE_SECRET || '',
        response: token,
        remoteip: clientIp,
      });

      const verifyRes = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: verifyParams.toString(),
        signal: controller.signal,
      });

      if (verifyRes.ok) {
        const data = await verifyRes.json();
        if (data && data.success === true) {
          verificationSuccess = true;
        }
      }
    } catch (err) {
      verificationSuccess = false;
    } finally {
      clearTimeout(timeoutId);
    }

    if (!verificationSuccess) {
      const body = renderMessagePage({
        title: 'Support Keepfor',
        message: 'Verification failed. Please try again.',
        showRetry: true,
      });
      return new Response(body, {
        status: 403,
        headers: getStandardHeaders({
          'Content-Type': 'text/html; charset=utf-8',
        }),
      });
    }

    // Check DONATE_URL
    const donateUrl = env.DONATE_URL;
    if (!donateUrl || typeof donateUrl !== 'string' || !donateUrl.startsWith('https://')) {
      const body = renderMessagePage({
        title: 'Support Keepfor',
        message: 'Service temporarily unavailable. Please try again later.',
        showRetry: false,
      });
      return new Response(body, {
        status: 500,
        headers: getStandardHeaders({
          'Content-Type': 'text/html; charset=utf-8',
        }),
      });
    }

    // 4. Return 302 redirect
    return new Response(null, {
      status: 302,
      headers: getStandardHeaders({
        Location: donateUrl,
      }),
    });
  },
};
