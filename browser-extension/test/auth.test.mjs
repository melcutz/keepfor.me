// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Claudiu Branzan

import test from "node:test";
import assert from "node:assert/strict";
import {
  generateCodeVerifier,
  generateCodeChallenge,
  generateState,
  buildAuthorizeUrl,
  registerClient,
  exchangeCode,
  refreshToken,
  revokeToken,
  saveViaMcp,
  parseMcpResult,
  resolveIsNew,
  getStoredAuth,
  setStoredAuth,
  clearStoredAuth,
  callMcpSearch,
  parseMcpSearchResult,
  searchViaMcp,
} from "../lib/auth.js";

test("PKCE code challenge matches RFC 7636 Appendix B test vector", async () => {
  const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
  const challenge = await generateCodeChallenge(verifier);
  assert.strictEqual(challenge, "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
});

test("generateCodeVerifier produces valid base64url string", () => {
  const verifier = generateCodeVerifier();
  assert.ok(verifier.length >= 43 && verifier.length <= 128);
  assert.match(verifier, /^[A-Za-z0-9_-]+$/);
});

test("generateState produces random string", () => {
  const s1 = generateState();
  const s2 = generateState();
  assert.ok(s1.length >= 16);
  assert.notStrictEqual(s1, s2);
});

test("buildAuthorizeUrl sets required query parameters", () => {
  const urlStr = buildAuthorizeUrl({
    server: "https://app.keepfor.me",
    clientId: "client-123",
    redirectUri: "https://abcdef.chromiumapp.org/",
    codeChallenge: "challenge-xyz",
    state: "state-abc",
  });
  const url = new URL(urlStr);
  assert.strictEqual(url.origin, "https://app.keepfor.me");
  assert.strictEqual(url.pathname, "/oauth/authorize");
  assert.strictEqual(url.searchParams.get("response_type"), "code");
  assert.strictEqual(url.searchParams.get("client_id"), "client-123");
  assert.strictEqual(url.searchParams.get("redirect_uri"), "https://abcdef.chromiumapp.org/");
  assert.strictEqual(url.searchParams.get("code_challenge"), "challenge-xyz");
  assert.strictEqual(url.searchParams.get("code_challenge_method"), "S256");
  assert.strictEqual(url.searchParams.get("state"), "state-abc");
  assert.strictEqual(url.searchParams.get("scope"), "write offline_access");
});

test("registerClient sends RFC 7591 dynamic client registration payload", async () => {
  let capturedUrl = "";
  let capturedOptions = null;
  const mockFetch = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return {
      ok: true,
      status: 201,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({ client_id: "registered-id-456" }),
    };
  };

  const res = await registerClient(
    "https://app.keepfor.me/",
    "https://abcdef.chromiumapp.org/",
    mockFetch
  );
  assert.strictEqual(res.client_id, "registered-id-456");
  assert.strictEqual(capturedUrl, "https://app.keepfor.me/oauth/register");
  assert.strictEqual(capturedOptions.method, "POST");
  const parsedBody = JSON.parse(capturedOptions.body);
  assert.strictEqual(parsedBody.client_name, "Keepfor browser extension");
  assert.deepStrictEqual(parsedBody.redirect_uris, ["https://abcdef.chromiumapp.org/"]);
  assert.deepStrictEqual(parsedBody.grant_types, ["authorization_code", "refresh_token"]);
  assert.strictEqual(parsedBody.token_endpoint_auth_method, "none");
  assert.strictEqual(parsedBody.scope, "write offline_access");
});

test("exchangeCode posts authorization_code to /oauth/token", async () => {
  let capturedUrl = "";
  let capturedOptions = null;
  const mockFetch = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        access_token: "at-123",
        token_type: "Bearer",
        expires_in: 3600,
        refresh_token: "rt-456",
        scope: "write offline_access",
      }),
    };
  };

  const data = await exchangeCode({
    server: "https://app.keepfor.me",
    clientId: "client-123",
    redirectUri: "https://abcdef.chromiumapp.org/",
    code: "code-xyz",
    codeVerifier: "verifier-abc",
    fetchFn: mockFetch,
  });

  assert.strictEqual(data.access_token, "at-123");
  assert.strictEqual(capturedUrl, "https://app.keepfor.me/oauth/token");
  assert.strictEqual(capturedOptions.method, "POST");
  const params = new URLSearchParams(capturedOptions.body);
  assert.strictEqual(params.get("grant_type"), "authorization_code");
  assert.strictEqual(params.get("client_id"), "client-123");
  assert.strictEqual(params.get("redirect_uri"), "https://abcdef.chromiumapp.org/");
  assert.strictEqual(params.get("code"), "code-xyz");
  assert.strictEqual(params.get("code_verifier"), "verifier-abc");
});

test("refreshToken sends refresh_token grant and coalesces concurrent calls", async () => {
  let callCount = 0;
  const mockFetch = async () => {
    callCount++;
    await new Promise((r) => setTimeout(r, 10));
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => ({
        access_token: `at-${callCount}`,
        expires_in: 3600,
        refresh_token: "rt-next",
      }),
    };
  };

  const p1 = refreshToken({
    server: "https://app.keepfor.me",
    clientId: "client-123",
    refreshToken: "rt-456",
    fetchFn: mockFetch,
  });
  const p2 = refreshToken({
    server: "https://app.keepfor.me",
    clientId: "client-123",
    refreshToken: "rt-456",
    fetchFn: mockFetch,
  });

  const [res1, res2] = await Promise.all([p1, p2]);
  assert.strictEqual(callCount, 1);
  assert.strictEqual(res1.access_token, "at-1");
  assert.strictEqual(res2.access_token, "at-1");
});

test("revokeToken posts to /oauth/revoke", async () => {
  let capturedUrl = "";
  let capturedOptions = null;
  const mockFetch = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return { ok: true, status: 200 };
  };

  await revokeToken({
    server: "https://app.keepfor.me",
    clientId: "client-123",
    token: "token-to-revoke",
    tokenTypeHint: "refresh_token",
    fetchFn: mockFetch,
  });

  assert.strictEqual(capturedUrl, "https://app.keepfor.me/oauth/revoke");
  assert.strictEqual(capturedOptions.method, "POST");
  const params = new URLSearchParams(capturedOptions.body);
  assert.strictEqual(params.get("token"), "token-to-revoke");
  assert.strictEqual(params.get("client_id"), "client-123");
  assert.strictEqual(params.get("token_type_hint"), "refresh_token");
});

test("saveViaMcp posts JSON-RPC tools/call to /api/mcp", async () => {
  let capturedUrl = "";
  let capturedOptions = null;
  const mockFetch = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  id: "item-123",
                  url: "https://example.com/page",
                  status: "queued",
                  is_new: true,
                  message: "URL saved and enqueued for extraction.",
                }),
              },
            ],
          },
        }),
    };
  };

  const res = await saveViaMcp(
    "https://app.keepfor.me",
    "token-123",
    "https://example.com/page",
    ["tech", "reading"],
    mockFetch
  );

  assert.strictEqual(capturedUrl, "https://app.keepfor.me/api/mcp");
  assert.strictEqual(capturedOptions.headers["Authorization"], "Bearer token-123");
  assert.strictEqual(capturedOptions.headers["Accept"], "application/json, text/event-stream");
  const body = JSON.parse(capturedOptions.body);
  assert.strictEqual(body.method, "tools/call");
  assert.strictEqual(body.params.name, "save_url");
  assert.strictEqual(body.params.arguments.url, "https://example.com/page");
  assert.deepStrictEqual(body.params.arguments.tags, ["tech", "reading"]);
  assert.strictEqual(res.id, "item-123");
  assert.strictEqual(res.is_new, true);
});

test("saveViaMcp maps 401 to 'Signed out, sign in again'", async () => {
  const mockFetch = async () => ({
    ok: false,
    status: 401,
    statusText: "Unauthorized",
    text: async () => "Unauthorized",
  });

  await assert.rejects(
    async () => {
      await saveViaMcp("https://app.keepfor.me", "bad-token", "https://example.com/page", [], mockFetch);
    },
    (err) => {
      assert.strictEqual(err.message, "Signed out, sign in again");
      assert.strictEqual(err.status, 401);
      return true;
    }
  );
});

test("parseMcpResult handles SSE single-event streams", () => {
  const sseBody = `data: {"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\\"id\\":\\"item-sse\\",\\"url\\":\\"https://example.com/page\\",\\"status\\":\\"queued\\",\\"is_new\\":false,\\"message\\":\\"Existing URL updated with tags.\\"}"}]}}\n\n`;
  const parsed = parseMcpResult(sseBody);
  assert.strictEqual(parsed.id, "item-sse");
  assert.strictEqual(parsed.is_new, false);
  assert.strictEqual(parsed.message, "Existing URL updated with tags.");
});

test("getStoredAuth, setStoredAuth, and clearStoredAuth work with storage area", async () => {
  const store = {};
  const mockStorage = {
    get: async (keys) => {
      if (typeof keys === "string") return { [keys]: store[keys] };
      if (Array.isArray(keys)) {
        const out = {};
        for (const k of keys) out[k] = store[k];
        return out;
      }
      return { ...store };
    },
    set: async (items) => {
      Object.assign(store, items);
    },
    remove: async (keys) => {
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) delete store[k];
    },
  };

  assert.strictEqual(await getStoredAuth(mockStorage), null);

  await setStoredAuth(
    {
      server: "https://app.keepfor.me",
      clientId: "client-123",
      accessToken: "at-abc",
      refreshToken: "rt-xyz",
      expiresIn: 3600,
      user: "user-1",
    },
    mockStorage
  );

  const auth = await getStoredAuth(mockStorage);
  assert.ok(auth);
  assert.strictEqual(auth.server, "https://app.keepfor.me");
  assert.strictEqual(auth.accessToken, "at-abc");
  assert.strictEqual(auth.refreshToken, "rt-xyz");
  assert.ok(auth.expiresAt > Date.now());

  await clearStoredAuth(mockStorage);
  assert.strictEqual(await getStoredAuth(mockStorage), null);
});

test("saveViaMcp refreshes token before expiry and on 401 once", async () => {
  const store = {};
  const mockStorage = {
    get: async (keys) => {
      const out = {};
      for (const k of keys) out[k] = store[k];
      return out;
    },
    set: async (items) => Object.assign(store, items),
    remove: async (keys) => {
      for (const k of keys) delete store[k];
    },
  };

  // 1. Pre-expiry refresh
  const calls1 = [];
  const fetchPreExpiry = async (url, init) => {
    calls1.push({ url, headers: init?.headers, body: init?.body });
    if (url.endsWith("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: "fresh-token-pre",
          refresh_token: "rt-2",
          expires_in: 3600,
        }),
      };
    }
    return {
      ok: true,
      status: 200,
      text: async () =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          result: {
            content: [{ type: "text", text: JSON.stringify({ id: "item-pre", is_new: true }) }],
          },
        }),
    };
  };

  const preRes = await saveViaMcp(
    "https://app.keepfor.me",
    {
      server: "https://app.keepfor.me",
      clientId: "cid-1",
      accessToken: "expiring-token",
      refreshToken: "rt-1",
      expiresAt: Date.now() + 10000,
    },
    "https://example.com/pre",
    [],
    fetchPreExpiry,
    mockStorage
  );
  assert.strictEqual(preRes.id, "item-pre");
  assert.strictEqual(calls1.length, 2);
  assert.ok(calls1[0].url.endsWith("/oauth/token"));
  assert.strictEqual(calls1[1].headers["Authorization"], "Bearer fresh-token-pre");
  assert.strictEqual(store.kfmOAuth.accessToken, "fresh-token-pre");

  // 2. Refresh on 401 once and retry transparently
  const calls2 = [];
  let mcpAttempts = 0;
  const fetchOn401 = async (url, init) => {
    calls2.push({ url, headers: init?.headers });
    if (url.endsWith("/api/mcp")) {
      mcpAttempts += 1;
      if (mcpAttempts === 1) {
        return { ok: false, status: 401, text: async () => "Unauthorized" };
      }
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            result: {
              content: [{ type: "text", text: JSON.stringify({ id: "item-retried", is_new: true }) }],
            },
          }),
      };
    }
    if (url.endsWith("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          access_token: "fresh-token-after-401",
          refresh_token: "rt-3",
          expires_in: 3600,
        }),
      };
    }
    throw new Error("Unexpected URL: " + url);
  };

  const retryRes = await saveViaMcp(
    "https://app.keepfor.me",
    {
      server: "https://app.keepfor.me",
      clientId: "cid-1",
      accessToken: "stale-token",
      refreshToken: "rt-2",
      expiresAt: Date.now() + 3600000,
    },
    "https://example.com/retry",
    ["tag1"],
    fetchOn401,
    mockStorage
  );
  assert.strictEqual(retryRes.id, "item-retried");
  assert.strictEqual(calls2.length, 3);
  assert.strictEqual(calls2[0].headers["Authorization"], "Bearer stale-token");
  assert.ok(calls2[1].url.endsWith("/oauth/token"));
  assert.strictEqual(calls2[2].headers["Authorization"], "Bearer fresh-token-after-401");
  assert.strictEqual(store.kfmOAuth.accessToken, "fresh-token-after-401");
});

test("all auth module fetch calls pass credentials: omit", async () => {
  const fetchCalls = [];
  const stubFetch = async (url, options = {}) => {
    fetchCalls.push({ url, options });
    if (url.endsWith("/oauth/register")) {
      return {
        ok: true,
        status: 201,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ client_id: "c-1" }),
      };
    }
    if (url.endsWith("/oauth/token")) {
      return {
        ok: true,
        status: 200,
        headers: new Headers({ "content-type": "application/json" }),
        json: async () => ({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }),
      };
    }
    if (url.endsWith("/oauth/revoke")) {
      return { ok: true, status: 200 };
    }
    if (url.endsWith("/api/mcp")) {
      return {
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: JSON.stringify({ is_new: true, items: [] }) }] },
          }),
      };
    }
    throw new Error("Unexpected url: " + url);
  };

  await registerClient("https://app.keepfor.me", "https://redirect", stubFetch);
  await exchangeCode({
    server: "https://app.keepfor.me",
    clientId: "c-1",
    redirectUri: "https://redirect",
    code: "code-1",
    codeVerifier: "ver-1",
    fetchFn: stubFetch,
  });
  await refreshToken({
    server: "https://app.keepfor.me",
    clientId: "c-1",
    refreshToken: "rt-1",
    fetchFn: stubFetch,
  });
  await revokeToken({
    server: "https://app.keepfor.me",
    clientId: "c-1",
    token: "rt-1",
    fetchFn: stubFetch,
  });
  await saveViaMcp("https://app.keepfor.me", "at-1", "https://example.com", ["tag1"], stubFetch);
  await searchViaMcp("https://app.keepfor.me", "at-1", "search query", 10, stubFetch);

  assert.ok(fetchCalls.length >= 6);
  for (const call of fetchCalls) {
    assert.strictEqual(
      call.options.credentials,
      "omit",
      `Call to ${call.url} missing credentials: 'omit'`
    );
  }
});

test("MCP search request shape and result parsing with stub fetch", async () => {
  let capturedUrl = "";
  let capturedOptions = null;
  const mockFetch = async (url, options) => {
    capturedUrl = url;
    capturedOptions = options;
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      text: async () =>
        JSON.stringify({
          jsonrpc: "2.0",
          id: 12345,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  items: [
                    {
                      id: "item-1",
                      title: "Test Item",
                      url: "https://example.com/test",
                      excerpt: "An excerpt",
                      tags: ["tag1"],
                    },
                  ],
                  total: 1,
                }),
              },
            ],
          },
        }),
    };
  };

  const results = await searchViaMcp(
    "https://app.keepfor.me",
    "token-search-123",
    "hello world",
    15,
    mockFetch
  );

  assert.strictEqual(capturedUrl, "https://app.keepfor.me/api/mcp");
  assert.strictEqual(capturedOptions.method, "POST");
  assert.strictEqual(capturedOptions.credentials, "omit");
  assert.strictEqual(capturedOptions.headers["Authorization"], "Bearer token-search-123");

  const body = JSON.parse(capturedOptions.body);
  assert.strictEqual(body.jsonrpc, "2.0");
  assert.strictEqual(body.method, "tools/call");
  assert.strictEqual(body.params.name, "search_library");
  assert.strictEqual(body.params.arguments.query, "hello world");
  assert.strictEqual(body.params.arguments.limit, 15);

  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].id, "item-1");
  assert.strictEqual(results[0].title, "Test Item");
  assert.strictEqual(results[0].url, "https://example.com/test");
});

test("saveViaMcp and searchViaMcp clear stored auth on 401 without refreshToken", async () => {
  const store = {
    kfmOAuth: { server: "https://app.keepfor.me", accessToken: "stale" },
  };
  const mockStorage = {
    get: async (keys) => ({ kfmOAuth: store.kfmOAuth }),
    set: async (items) => Object.assign(store, items),
    remove: async (keys) => {
      for (const k of keys) delete store[k];
    },
  };
  const fetch401 = async () => ({
    ok: false,
    status: 401,
    statusText: "Unauthorized",
    text: async () => "Unauthorized",
  });

  await assert.rejects(
    () =>
      saveViaMcp(
        "https://app.keepfor.me",
        store.kfmOAuth,
        "https://example.com/1",
        [],
        fetch401,
        mockStorage
      ),
    (err) => err.status === 401
  );
  assert.strictEqual(store.kfmOAuth, undefined);

  store.kfmOAuth = { server: "https://app.keepfor.me", accessToken: "stale-2" };
  await assert.rejects(
    () =>
      searchViaMcp(
        "https://app.keepfor.me",
        store.kfmOAuth,
        "query",
        10,
        fetch401,
        mockStorage
      ),
    (err) => err.status === 401
  );
  assert.strictEqual(store.kfmOAuth, undefined);
});

test("parseMcpResult handles SSE variants with CRLF, multi-line data, trailing empty data, and ping", () => {
  const realPayload = JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    result: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            id: "item-sse-new",
            url: "https://example.com/slug",
            status: "queued",
            is_new: true,
            message: "URL saved and enqueued for extraction.",
          }),
        },
      ],
    },
  });

  // 1. CRLF + event line + trailing empty data + [DONE]
  const sseWithEmptyTail =
    `event: message\r\n` +
    `data: ${realPayload}\r\n\r\n` +
    `event: ping\r\n` +
    `data: {"type":"ping"}\r\n\r\n` +
    `data: \r\n\r\n` +
    `data: [DONE]\r\n\r\n`;
  const parsed1 = parseMcpResult(sseWithEmptyTail);
  assert.strictEqual(parsed1.id, "item-sse-new");
  assert.strictEqual(parsed1.is_new, true);
  assert.strictEqual(parsed1.status, "queued");

  // 2. Multi-line data: lines within a single SSE event (pretty-printed JSON)
  const prettyPayload = JSON.stringify(JSON.parse(realPayload), null, 2);
  const sseMultiline =
    "event: message\r\n" +
    prettyPayload
      .split("\n")
      .map((line) => `data: ${line}`)
      .join("\r\n") +
    "\r\n\r\n";
  const parsed2 = parseMcpResult(sseMultiline);
  assert.strictEqual(parsed2.id, "item-sse-new");
  assert.strictEqual(parsed2.is_new, true);
});

test("parseMcpResult supports structuredContent, non-JSON text, and missing or string/number is_new", () => {
  // structuredContent alongside non-JSON text
  const structuredRes = parseMcpResult(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: "Saved to library" }],
        structuredContent: {
          id: "item-sc-1",
          url: "https://example.com/sc",
          status: "queued",
          is_new: true,
        },
      },
    })
  );
  assert.strictEqual(structuredRes.id, "item-sc-1");
  assert.strictEqual(structuredRes.is_new, true);
  assert.strictEqual(structuredRes.message, "Saved to library");

  // Missing is_new with status "queued" or non-JSON text must not report duplicate
  const missingFlag = parseMcpResult(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        content: [{ type: "text", text: JSON.stringify({ id: "item-no-flag", status: "queued" }) }],
      },
    })
  );
  assert.strictEqual(missingFlag.id, "item-no-flag");
  assert.strictEqual(missingFlag.is_new, true);

  const nonJsonText = parseMcpResult(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      result: { content: [{ type: "text", text: "Saved OK" }] },
    })
  );
  assert.strictEqual(nonJsonText.is_new, true);
  assert.strictEqual(nonJsonText.message, "Saved OK");

  // Explicit false variants (boolean false, 0, "false", status "exists")
  assert.strictEqual(resolveIsNew({ is_new: false }), false);
  assert.strictEqual(resolveIsNew({ is_new: 0 }), false);
  assert.strictEqual(resolveIsNew({ is_new: "false" }), false);
  assert.strictEqual(resolveIsNew({ status: "exists" }), false);

  // Explicit true variants
  assert.strictEqual(resolveIsNew({ is_new: true }), true);
  assert.strictEqual(resolveIsNew({ is_new: 1 }), true);
  assert.strictEqual(resolveIsNew({ is_new: "true" }), true);
  assert.strictEqual(resolveIsNew({ status: "queued" }), true);
  assert.strictEqual(resolveIsNew({}), true);
});

test("parseMcpResult extracts id from structuredContent, item_id, and nested item.id", () => {
  const withItemId = parseMcpResult(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              item_id: "item-snake-1",
              url: "https://example.com/snake",
              is_new: true,
            }),
          },
        ],
      },
    })
  );
  assert.strictEqual(withItemId.id, "item-snake-1");
  assert.strictEqual(withItemId.is_new, true);

  const withNestedItem = parseMcpResult(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 2,
      result: {
        structuredContent: {
          item: {
            id: "item-nested-2",
            url: "https://example.com/nested",
            status: "ready",
          },
          is_new: false,
        },
        content: [{ type: "text", text: "Existing URL updated with tags." }],
      },
    })
  );
  assert.strictEqual(withNestedItem.id, "item-nested-2");
  assert.strictEqual(withNestedItem.url, "https://example.com/nested");
  assert.strictEqual(withNestedItem.status, "ready");
  assert.strictEqual(withNestedItem.is_new, false);

  const withEmptyContentId = parseMcpResult(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      result: {
        structuredContent: { id: "item-sc-fallback", is_new: true },
        content: [{ type: "text", text: JSON.stringify({ id: "", message: "Saved" }) }],
      },
    })
  );
  assert.strictEqual(withEmptyContentId.id, "item-sc-fallback");
  assert.strictEqual(withEmptyContentId.message, "Saved");
});
