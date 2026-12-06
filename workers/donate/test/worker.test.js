import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import worker, { _resetRateLimit } from '../src/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const ALWAYS_PASS_SECRET = '1x0000000000000000000000000000000AA';
const ALWAYS_FAIL_SECRET = '2x0000000000000000000000000000000AA';
const DUMMY_SITEKEY = '1x00000000000000000000AA';
const DUMMY_TOKEN = 'XXXX.DUMMY.TOKEN.XXXX';
const FAKE_DONATE_URL = 'https://example.test/pay';

function createEnv(overrides = {}) {
  return {
    TURNSTILE_SITEKEY: DUMMY_SITEKEY,
    TURNSTILE_SECRET: ALWAYS_PASS_SECRET,
    DONATE_URL: FAKE_DONATE_URL,
    ...overrides,
  };
}

describe('keepfor-donate worker', () => {
  let originalFetch;

  beforeEach(() => {
    _resetRateLimit();
    originalFetch = globalThis.fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
  });

  function setupMockFetch(siteverifyImpl) {
    globalThis.fetch = vi.fn(async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input.url;
      if (urlStr === 'https://challenges.cloudflare.com/turnstile/v0/siteverify') {
        if (siteverifyImpl) {
          return siteverifyImpl(input, init);
        }
        const bodyStr = init?.body ? init.body.toString() : '';
        const params = new URLSearchParams(bodyStr);
        const secret = params.get('secret');
        if (secret === ALWAYS_PASS_SECRET) {
          return new Response(JSON.stringify({ success: true, 'error-codes': [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ success: false, 'error-codes': ['invalid-input-response'] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('origin response', { status: 200 });
    });
  }

  it('1. GET /donate returns 200 HTML with cf-turnstile widget, POST form, back link, no DONATE_URL, and security headers', async () => {
    const env = createEnv();
    const req = new Request('https://keepfor.me/donate', { method: 'GET' });
    const res = await worker.fetch(req, env);

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/html');

    // Security headers
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');
    expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
    const csp = res.headers.get('Content-Security-Policy');
    expect(csp).toBe(
      "default-src 'none'; script-src 'self' 'unsafe-inline' https://challenges.cloudflare.com; style-src 'unsafe-inline'; frame-src https://challenges.cloudflare.com; connect-src https://challenges.cloudflare.com; base-uri 'none'; frame-ancestors 'none'"
    );
    expect(csp).not.toContain('form-action');
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain('https://challenges.cloudflare.com');

    const text = await res.text();
    expect(text).toContain('Support Keepfor');
    expect(text).toContain('Quick check to keep card testers out, then you go straight to the donation page.');
    expect(text).toContain('class="cf-turnstile"');
    expect(text).toContain(DUMMY_SITEKEY);
    expect(text).toContain('https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit');
    expect(text).toContain('<form method="POST" action="/donate"');
    expect(text).toContain('Continue to donate');
    expect(text).toContain('<a href="https://keepfor.me/"');
    expect(text).toContain('Back to keepfor.me');
    expect(text).toContain('pageshow');
    expect(text).toContain('turnstile.reset');
    expect(text).not.toContain(FAKE_DONATE_URL);

    // Also verify HEAD method returns 200 with headers but empty body
    const headReq = new Request('https://keepfor.me/donate', { method: 'HEAD' });
    const headRes = await worker.fetch(headReq, env);
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get('Cache-Control')).toBe('no-store');
    const headText = await headRes.text();
    expect(headText).toBe('');
  });

  it('2. POST with valid token returns 302 with Location equal to DONATE_URL and calls siteverify correctly', async () => {
    setupMockFetch();
    const env = createEnv();
    const formData = new FormData();
    formData.append('cf-turnstile-response', DUMMY_TOKEN);

    const req = new Request('https://keepfor.me/donate', {
      method: 'POST',
      headers: {
        'CF-Connecting-IP': '198.51.100.42',
      },
      body: formData,
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe(FAKE_DONATE_URL);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(res.headers.get('X-Robots-Tag')).toBe('noindex, nofollow');

    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    const [fetchUrl, fetchOpts] = globalThis.fetch.mock.calls[0];
    expect(fetchUrl).toBe('https://challenges.cloudflare.com/turnstile/v0/siteverify');
    expect(fetchOpts.method).toBe('POST');
    const sentParams = new URLSearchParams(fetchOpts.body);
    expect(sentParams.get('secret')).toBe(ALWAYS_PASS_SECRET);
    expect(sentParams.get('response')).toBe(DUMMY_TOKEN);
    expect(sentParams.get('remoteip')).toBe('198.51.100.42');
  });

  it('3. POST with invalid token returns 403, no Location, retry message, and no DONATE_URL in body', async () => {
    setupMockFetch();
    const env = createEnv({ TURNSTILE_SECRET: ALWAYS_FAIL_SECRET });
    const formData = new FormData();
    formData.append('cf-turnstile-response', DUMMY_TOKEN);

    const req = new Request('https://keepfor.me/donate', {
      method: 'POST',
      body: formData,
    });

    const res = await worker.fetch(req, env);
    expect(res.status).toBe(403);
    expect(res.headers.get('Location')).toBeNull();
    const text = await res.text();
    expect(text).toContain('Verification failed. Please try again.');
    expect(text).toContain('/donate');
    expect(text).toContain('https://keepfor.me/');
    expect(text).not.toContain(FAKE_DONATE_URL);
  });

  it('4. POST with missing or excessively long token returns 400 without calling siteverify', async () => {
    setupMockFetch();
    const env = createEnv();

    // Missing token
    const formDataEmpty = new FormData();
    const reqEmpty = new Request('https://keepfor.me/donate', {
      method: 'POST',
      body: formDataEmpty,
    });
    const resEmpty = await worker.fetch(reqEmpty, env);
    expect(resEmpty.status).toBe(400);
    expect(resEmpty.headers.get('Location')).toBeNull();
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // Excessively long token (> 2048 chars)
    const longToken = 'A'.repeat(2049);
    const formDataLong = new FormData();
    formDataLong.append('cf-turnstile-response', longToken);
    const reqLong = new Request('https://keepfor.me/donate', {
      method: 'POST',
      body: formDataLong,
    });
    const resLong = await worker.fetch(reqLong, env);
    expect(resLong.status).toBe(400);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  it('5. Rate limit: DONATE_LIMITER binding returning success:false returns 429; in-memory fallback limits on 6th POST', async () => {
    setupMockFetch();

    // 5a. Binding rate limit
    const mockLimiter = {
      limit: vi.fn().mockResolvedValue({ success: false }),
    };
    const envWithLimiter = createEnv({ DONATE_LIMITER: mockLimiter });
    const formData = new FormData();
    formData.append('cf-turnstile-response', DUMMY_TOKEN);

    const reqLimiter = new Request('https://keepfor.me/donate', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.1' },
      body: formData,
    });
    const resLimiter = await worker.fetch(reqLimiter, envWithLimiter);
    expect(resLimiter.status).toBe(429);
    expect(resLimiter.headers.get('Retry-After')).toBe('60');
    expect(globalThis.fetch).not.toHaveBeenCalled();
    const textLimiter = await resLimiter.text();
    expect(textLimiter).toContain('Too many attempts. Please wait a minute and try again.');
    expect(textLimiter).toContain('/donate');

    // 5b. Binding failure fails open (binding throws)
    const faultyLimiter = {
      limit: vi.fn().mockRejectedValue(new Error('binding error')),
    };
    const envFaulty = createEnv({ DONATE_LIMITER: faultyLimiter });
    const reqFaulty = new Request('https://keepfor.me/donate', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.2' },
      body: formData,
    });
    const resFaulty = await worker.fetch(reqFaulty, envFaulty);
    expect(resFaulty.status).toBe(302); // failed open for rate limiter, turnstile passed

    // 5c. In-memory fallback (no binding)
    _resetRateLimit();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-06T12:00:00Z'));
    const envNoLimiter = createEnv(); // no DONATE_LIMITER

    const makePost = (ip) => {
      const f = new FormData();
      f.append('cf-turnstile-response', DUMMY_TOKEN);
      return worker.fetch(
        new Request('https://keepfor.me/donate', {
          method: 'POST',
          headers: { 'CF-Connecting-IP': ip },
          body: f,
        }),
        envNoLimiter
      );
    };

    // 5 requests from IP A: all allowed
    for (let i = 0; i < 5; i++) {
      const res = await makePost('192.0.2.10');
      expect(res.status).toBe(302);
    }

    // 6th request from IP A: 429
    const res6th = await makePost('192.0.2.10');
    expect(res6th.status).toBe(429);
    expect(res6th.headers.get('Retry-After')).toBe('60');

    // IP B is still allowed
    const resB = await makePost('192.0.2.20');
    expect(resB.status).toBe(302);

    // After 61 seconds, IP A is allowed again
    vi.advanceTimersByTime(61000);
    const resAfterExpiry = await makePost('192.0.2.10');
    expect(resAfterExpiry.status).toBe(302);
  });

  it('6. siteverify network failure or timeout returns 403 error page with no redirect', async () => {
    const env = createEnv();

    const makeReq = () => {
      const f = new FormData();
      f.append('cf-turnstile-response', DUMMY_TOKEN);
      return new Request('https://keepfor.me/donate', {
        method: 'POST',
        body: f,
      });
    };

    // Network error throw
    setupMockFetch(() => Promise.reject(new Error('Network error')));
    const resNetwork = await worker.fetch(makeReq(), env);
    expect(resNetwork.status).toBe(403);
    expect(resNetwork.headers.get('Location')).toBeNull();
    const text = await resNetwork.text();
    expect(text).toContain('Verification failed. Please try again.');

    // 500 from siteverify
    setupMockFetch(() => Promise.resolve(new Response('Internal Error', { status: 500 })));
    const res500 = await worker.fetch(makeReq(), env);
    expect(res500.status).toBe(403);
    expect(res500.headers.get('Location')).toBeNull();
  });

  it('7. Missing DONATE_URL returns 500, non-/donate path passes through, and PUT returns 405', async () => {
    setupMockFetch();

    const makeReq = () => {
      const f = new FormData();
      f.append('cf-turnstile-response', DUMMY_TOKEN);
      return new Request('https://keepfor.me/donate', {
        method: 'POST',
        body: f,
      });
    };

    // 7a. Missing or invalid DONATE_URL returns 500
    const envMissingUrl = createEnv({ DONATE_URL: '' });
    const res500 = await worker.fetch(makeReq(), envMissingUrl);
    expect(res500.status).toBe(500);
    expect(res500.headers.get('Location')).toBeNull();
    const text500 = await res500.text();
    expect(text500).toContain('Service temporarily unavailable');

    // Invalid non-https DONATE_URL
    const envHttpUrl = createEnv({ DONATE_URL: 'http://example.test/insecure' });
    const resInsecure = await worker.fetch(makeReq(), envHttpUrl);
    expect(resInsecure.status).toBe(500);

    // 7b. Non-/donate path passes through to fetch(request)
    const reqPassThrough = new Request('https://keepfor.me/donate-foo', { method: 'GET' });
    const resPassThrough = await worker.fetch(reqPassThrough, createEnv());
    expect(resPassThrough.status).toBe(200);
    const textPass = await resPassThrough.text();
    expect(textPass).toBe('origin response');

    // 7c. 405 for PUT method on /donate
    const reqPut = new Request('https://keepfor.me/donate', { method: 'PUT' });
    const resPut = await worker.fetch(reqPut, createEnv());
    expect(resPut.status).toBe(405);
    expect(resPut.headers.get('Allow')).toBe('GET, HEAD, POST');
  });

  it('8. Repo hygiene: no file in working tree contains banned payment provider domain and wrangler.toml has no account_id', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const banned = 'stri' + 'pe.com';

    function walk(dir) {
      const files = fs.readdirSync(dir, { withFileTypes: true });
      for (const file of files) {
        const fullPath = path.join(dir, file.name);
        const relPath = path.relative(repoRoot, fullPath);
        if (
          file.name === '.git' ||
          file.name === 'node_modules' ||
          file.name === '__pycache__' ||
          relPath.startsWith('.git') ||
          relPath.includes('node_modules') ||
          relPath.includes('__pycache__')
        ) {
          continue;
        }
        if (file.isDirectory()) {
          walk(fullPath);
        } else if (file.isFile()) {
          const content = fs.readFileSync(fullPath, 'utf-8');
          expect(
            content.includes(banned),
            `File ${relPath} contains banned string ${banned}`
          ).toBe(false);
        }
      }
    }

    walk(repoRoot);

    const wranglerPath = path.resolve(repoRoot, 'workers/donate/wrangler.toml');
    if (fs.existsSync(wranglerPath)) {
      const wranglerContent = fs.readFileSync(wranglerPath, 'utf-8');
      expect(wranglerContent.includes('account_id')).toBe(false);
    }
  });
});
