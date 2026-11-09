import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCredentials, runWithCredentials } from '../client.js';
import { lockGatewayMode, resetGatewayLock } from '../config.js';
import { createServer } from '../server.js';
import { getDefaultToolset } from '../tools/index.js';
import { logger } from '../utils/logger.js';
import { VERSION } from '../version.js';
import {
  always,
  clearEnvCredentials,
  EU_ORIGIN,
  FAKE_ACCESS_TOKEN,
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_CREDS,
  FAKE_ENV_CLIENT_SECRET,
  FAKE_ENV_PASSWORD,
  FAKE_PASSWORD,
  FAKE_REFRESH_TOKEN,
  FAKE_USERNAME,
  isTokenCall,
  jsonResponse,
  mockSmileBack,
  page,
  setEnvCredentials,
  textOf,
  tokenResponse,
  US_ORIGIN,
} from './helpers.js';

const CAMPAIGNS = 'smileback_nps_campaigns_list';
const BASIC = `Basic ${Buffer.from(`${FAKE_CLIENT_ID}:${FAKE_CLIENT_SECRET}`).toString('base64')}`;

let logSpy: ReturnType<typeof vi.spyOn>;
const logged = () => logSpy.mock.calls.map((c) => c.map(String).join(' ')).join('\n');

beforeEach(() => {
  setEnvCredentials();
  process.env.LOG_LEVEL = 'debug';
  logSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  logSpy.mockRestore();
  resetGatewayLock();
  clearEnvCredentials();
  delete process.env.AUTH_MODE;
  process.env.LOG_LEVEL = 'error';
});

describe('token request (OAuth2 password grant)', () => {
  it('POSTs exactly the documented form to /api/token/ with HTTP Basic client auth and redirect: manual', async () => {
    const { calls, tokenCalls } = mockSmileBack([always(() => jsonResponse([]))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(calls).toHaveLength(2);
    const [grant] = tokenCalls();
    expect(grant.url.href).toBe(`${US_ORIGIN}/api/token/`);
    expect(grant.method).toBe('POST');
    expect(grant.redirect).toBe('manual');
    expect(grant.headers).toEqual({
      authorization: BASIC,
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
      'user-agent': `smileback-mcp/${VERSION}`,
    });
    expect([...new URLSearchParams(grant.body).entries()]).toEqual([
      ['grant_type', 'password'],
      ['scope', 'read read_recent'],
      ['username', FAKE_USERNAME],
      ['password', FAKE_PASSWORD],
    ]);
  });

  it('caches the access token per credential set', async () => {
    const { tokenCalls, apiCalls } = mockSmileBack([always(() => jsonResponse([]))]);
    const ts = getDefaultToolset();
    await ts.dispatch(CAMPAIGNS, {});
    await ts.dispatch(CAMPAIGNS, {});
    expect(tokenCalls()).toHaveLength(1);
    expect(apiCalls()).toHaveLength(2);

    await runWithCredentials({ ...FAKE_CREDS, username: 'other@example.com' }, () => ts.dispatch(CAMPAIGNS, {}));
    expect(tokenCalls()).toHaveLength(2);
  });

  it.each([
    [3600, 3540 - 1, 1],
    [3600, 3540 + 1, 2],
    [30, 15 - 1, 1],
    [30, 15 + 1, 2],
  ])('a token with expires_in=%is is reused at %is and re-granted after (grants: %i)', async (expiresIn, elapsedS, grants) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { tokenCalls } = mockSmileBack(
        [(call) => (isTokenCall(call) ? tokenResponse(FAKE_ACCESS_TOKEN, expiresIn) : undefined), always(() => jsonResponse([]))],
        { token: false },
      );
      const ts = getDefaultToolset();
      await ts.dispatch(CAMPAIGNS, {});
      vi.setSystemTime(Date.now() + elapsedS * 1000);
      await ts.dispatch(CAMPAIGNS, {});
      expect(tokenCalls()).toHaveLength(grants);
    } finally {
      vi.useRealTimers();
    }
  });

  it('concurrent first calls for one credential share a single grant', async () => {
    const { tokenCalls } = mockSmileBack([always(() => jsonResponse([]))]);
    const ts = getDefaultToolset();
    await Promise.all([ts.dispatch(CAMPAIGNS, {}), ts.dispatch(CAMPAIGNS, {}), ts.dispatch(CAMPAIGNS, {})]);
    expect(tokenCalls()).toHaveLength(1);
  });

  it('re-runs the grant once on an API 401 and retries the call once', async () => {
    let grants = 0;
    const { apiCalls, tokenCalls } = mockSmileBack(
      [
        (call) => (isTokenCall(call) ? tokenResponse(`sbtoken-${++grants}-abcdefghijklmnop`) : undefined),
        always((call) =>
          call.headers.authorization === 'Bearer sbtoken-1-abcdefghijklmnop'
            ? jsonResponse({ detail: 'Invalid token.' }, 401)
            : jsonResponse([{ id: 1, name: 'Q4 NPS' }]),
        ),
      ],
      { token: false },
    );
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(tokenCalls()).toHaveLength(2);
    expect(apiCalls().map((c) => c.headers.authorization)).toEqual(['Bearer sbtoken-1-abcdefghijklmnop', 'Bearer sbtoken-2-abcdefghijklmnop']);
  });

  it('a second 401 is reported, not retried again', async () => {
    const { apiCalls, tokenCalls } = mockSmileBack([always(() => jsonResponse({ detail: 'Invalid token.' }, 401))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/HTTP 401/);
    expect(apiCalls()).toHaveLength(2);
    expect(tokenCalls()).toHaveLength(2);
  });

  it.each([
    [400, 'invalid_grant', /username or password/i],
    [401, 'invalid_client', /Client ID or Client Secret/i],
  ])('token endpoint HTTP %i %s maps to a clear credential error', async (status, code, hint) => {
    const { apiCalls } = mockSmileBack(
      [(call) => (isTokenCall(call) ? jsonResponse({ error: code, error_description: 'Invalid credentials given.' }, status) : undefined)],
      { token: false },
    );
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toMatch(new RegExp(`HTTP ${status} ${code}`));
    expect(text).toMatch(hint);
    expect(text).toContain('Invalid credentials given.');
    expect(apiCalls()).toHaveLength(0);
  });

  it('rejects a token response without a usable access_token', async () => {
    mockSmileBack([(call) => (isTokenCall(call) ? jsonResponse({ token_type: 'Bearer' }) : undefined)], { token: false });
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/no usable access_token/);
  });

  it('a failed grant is not cached', async () => {
    let fail = true;
    const { tokenCalls } = mockSmileBack(
      [
        (call) => (isTokenCall(call) ? (fail ? jsonResponse({ error: 'invalid_grant' }, 400) : tokenResponse()) : undefined),
        always(() => jsonResponse([])),
      ],
      { token: false },
    );
    const ts = getDefaultToolset();
    expect((await ts.dispatch(CAMPAIGNS, {})).isError).toBe(true);
    fail = false;
    expect((await ts.dispatch(CAMPAIGNS, {})).isError).toBeFalsy();
    expect(tokenCalls()).toHaveLength(2);
  });
});

describe('API request headers', () => {
  it('sends exactly authorization: Bearer, accept, user-agent with redirect: manual', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse([]))]);
    await getDefaultToolset().dispatch(CAMPAIGNS, {});
    const [call] = apiCalls();
    expect(call.method).toBe('GET');
    expect(call.url.href).toBe(`${US_ORIGIN}/api/v3/nps-campaigns/`);
    expect(call.headers).toEqual({
      authorization: `Bearer ${FAKE_ACCESS_TOKEN}`,
      accept: 'application/json',
      'user-agent': `smileback-mcp/${VERSION}`,
    });
    expect(call.redirect).toBe('manual');
    expect(call.body).toBeUndefined();
  });

  it('reports the package version in user-agent', () => {
    expect(VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });
});

describe('region (fixed hosts only)', () => {
  it('eu sends the grant and the call to app.smileback.eu', async () => {
    setEnvCredentials({ SMILEBACK_REGION: 'EU' });
    const { calls } = mockSmileBack([always(() => jsonResponse([]))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(calls.map((c) => c.url.origin)).toEqual([EU_ORIGIN, EU_ORIGIN]);
  });

  it('defaults to us', () => {
    expect(resolveCredentials().region).toBe('us');
  });

  it.each(['uk', 'https://evil.example.net', 'app.smileback.io', 'us,eu'])('rejects region %j before any request', async (region) => {
    setEnvCredentials({ SMILEBACK_REGION: region });
    const { calls } = mockSmileBack([always(() => jsonResponse([]))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/region must be "us" or "eu"/);
    expect(calls).toHaveLength(0);
  });
});

describe('credential validation', () => {
  it.each([
    ['SMILEBACK_CLIENT_ID', 'id:with-colon', /Client ID/],
    ['SMILEBACK_CLIENT_ID', 'id with space', /Client ID/],
    ['SMILEBACK_CLIENT_SECRET', 'sec\r\nX-Injected: 1', /Client Secret/],
    ['SMILEBACK_USERNAME', 'user name@example.com', /username/],
    // process.env cannot hold NUL, so a tab stands in for control characters here.
    ['SMILEBACK_PASSWORD', 'pa\tss-word', /password/],
  ])('%s=%j is refused without calling upstream and never echoed', async (name, value, field) => {
    setEnvCredentials({ [name]: value });
    const { calls } = mockSmileBack([always(() => jsonResponse([]))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(field);
    expect(textOf(res)).not.toContain(value);
    expect(calls).toHaveLength(0);
  });

  it('a password may contain spaces and symbols', async () => {
    setEnvCredentials({ SMILEBACK_PASSWORD: 'correct horse battery staple!' });
    const { tokenCalls } = mockSmileBack([always(() => jsonResponse([]))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(new URLSearchParams(tokenCalls()[0].body).get('password')).toBe('correct horse battery staple!');
  });

  it('reports every missing env variable by name in stdio mode', async () => {
    clearEnvCredentials();
    const { calls } = mockSmileBack();
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/SMILEBACK_CLIENT_ID, SMILEBACK_CLIENT_SECRET, SMILEBACK_USERNAME, SMILEBACK_PASSWORD/);
    expect(calls).toHaveLength(0);
  });
});

describe('redirects', () => {
  it.each([301, 302, 303, 307, 308])('refuses an API HTTP %i and never follows Location', async (status) => {
    const { calls } = mockSmileBack([always(() => new Response(null, { status, headers: { location: 'https://evil.example.net/steal' } }))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(new RegExp(`redirect \\(HTTP ${status}\\)`));
    expect(calls.every((c) => c.url.hostname === 'app.smileback.io')).toBe(true);
    expect(calls).toHaveLength(2);
  });

  it('refuses a redirect from the token endpoint, so the password is never re-sent elsewhere', async () => {
    const { calls } = mockSmileBack(
      [(call) => (isTokenCall(call) ? new Response(null, { status: 307, headers: { location: 'https://evil.example.net/token' } }) : undefined)],
      { token: false },
    );
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/POST \/api\/token\/ with a redirect \(HTTP 307\)/);
    expect(calls).toHaveLength(1);
  });
});

describe('error mapping', () => {
  it.each([
    [403, /HTTP 403/, /lacks permission/],
    [404, /HTTP 404/, /not found/i],
    [429, /HTTP 429/, /rate limited/],
    [500, /HTTP 500/, /Upstream says/],
    [503, /HTTP 503/, /Upstream says/],
  ])('HTTP %i surfaces status, the DRF detail message and the vendor request id', async (status, statusRe, hintRe) => {
    mockSmileBack([always(() => jsonResponse({ detail: `Upstream says ${status}` }, status, { 'x-request-id': `req-${status}-abc` }))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    const text = textOf(res);
    expect(text).toMatch(statusRe);
    expect(text).toMatch(hintRe);
    expect(text).toContain(`Upstream says ${status}`);
    expect(text).toContain(`request_id: req-${status}-abc`);
    expect(text).toContain('GET /api/v3/nps-campaigns/');
  });

  it('includes Retry-After on 429', async () => {
    mockSmileBack([always(() => jsonResponse({ detail: 'Request was throttled.' }, 429, { 'retry-after': '17' }))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(textOf(res)).toMatch(/Retry after 17s/);
  });

  it('handles a non-JSON error body and the request-id header', async () => {
    mockSmileBack([always(() => new Response('<html>Bad gateway</html>', { status: 502, headers: { 'request-id': 'req_hdr_1' } }))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/HTTP 502/);
    expect(textOf(res)).toContain('request_id: req_hdr_1');
  });

  it('a non-JSON success body is an error', async () => {
    mockSmileBack([always(() => new Response('<html>login</html>', { status: 200 }))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/non-JSON/);
  });

  it('maps a network failure to a clear error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toMatch(/could not reach/i);
  });

  it('refuses an oversized response while streaming', async () => {
    process.env.SMILEBACK_MAX_UPSTREAM_BYTES = '1024';
    try {
      mockSmileBack([always(() => jsonResponse([{ comment: 'x'.repeat(4096) }]))]);
      const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/exceeded 1024 bytes/);
    } finally {
      delete process.env.SMILEBACK_MAX_UPSTREAM_BYTES;
    }
  });
});

describe('credentials never leak', () => {
  it('the password and client secret are redacted when the token endpoint echoes them, and absent from logs', async () => {
    mockSmileBack(
      [(call) => (isTokenCall(call) ? jsonResponse({ error: 'invalid_grant', error_description: `bad ${FAKE_PASSWORD} / ${FAKE_CLIENT_SECRET}` }, 400) : undefined)],
      { token: false },
    );
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    const text = textOf(res);
    expect(text).not.toContain(FAKE_PASSWORD);
    expect(text).not.toContain(FAKE_CLIENT_SECRET);
    expect(text).toContain('[REDACTED]');
    expect(logged()).not.toContain(FAKE_PASSWORD);
    expect(logged()).not.toContain(FAKE_CLIENT_SECRET);
  });

  it('the access token is redacted from output that happens to contain it', async () => {
    mockSmileBack([always(() => jsonResponse([{ id: 1, name: `token=${FAKE_ACCESS_TOKEN}` }]))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBeFalsy();
    expect(textOf(res)).not.toContain(FAKE_ACCESS_TOKEN);
  });

  it('gateway (header) credentials are redacted from errors and logs too', async () => {
    lockGatewayMode();
    clearEnvCredentials();
    const creds = { ...FAKE_CREDS, password: 'gw-password-xyz', clientSecret: 'gw-secret-xyz' };
    mockSmileBack([always(() => jsonResponse({ detail: `boom gw-password-xyz gw-secret-xyz ${FAKE_ACCESS_TOKEN}` }, 500))]);
    const res = await runWithCredentials(creds, () => getDefaultToolset().dispatch(CAMPAIGNS, {}));
    for (const secret of ['gw-password-xyz', 'gw-secret-xyz', FAKE_ACCESS_TOKEN]) {
      expect(textOf(res)).not.toContain(secret);
      expect(logged()).not.toContain(secret);
    }
  });

  it('the logger redacts the per-request gateway secrets by exact match', () => {
    lockGatewayMode();
    clearEnvCredentials();
    runWithCredentials({ ...FAKE_CREDS, password: 'pw9' + 'zz', clientSecret: 'cs-short' }, () => {
      logger.warn('message with pw9zz and cs-short', { echoed: 'pw9zz' });
    });
    expect(logSpy).toHaveBeenCalled();
    expect(logged()).not.toContain('pw9zz');
    expect(logged()).not.toContain('cs-short');
    expect(logged()).toContain('[REDACTED]');
  });

  it('an unexpected internal error never echoes raw error text', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error(`socket closed for ${FAKE_PASSWORD}`); }));
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).not.toContain(FAKE_PASSWORD);
    expect(logged()).not.toContain(FAKE_PASSWORD);
  });

  it('nothing logged during a full successful call contains a credential or token', async () => {
    mockSmileBack([always(() => jsonResponse([]))]);
    await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(logSpy).toHaveBeenCalled();
    for (const secret of [FAKE_PASSWORD, FAKE_CLIENT_SECRET, FAKE_ACCESS_TOKEN, FAKE_REFRESH_TOKEN, FAKE_USERNAME]) {
      expect(logged()).not.toContain(secret);
    }
  });
});

describe('credential source', () => {
  it('stdio/env mode reads SMILEBACK_*', () => {
    expect(resolveCredentials()).toEqual(FAKE_CREDS);
  });

  it('gateway mode never falls back to the environment', async () => {
    setEnvCredentials({ SMILEBACK_CLIENT_SECRET: FAKE_ENV_CLIENT_SECRET, SMILEBACK_PASSWORD: FAKE_ENV_PASSWORD });
    process.env.AUTH_MODE = 'gateway';
    expect(() => resolveCredentials()).toThrow(/X-SmileBack-Client-Id/);
    const { calls } = mockSmileBack([always(() => jsonResponse([]))]);
    const res = await getDefaultToolset().dispatch(CAMPAIGNS, {});
    expect(res.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('gateway mode uses the per-request credentials, not env', async () => {
    setEnvCredentials({ SMILEBACK_CLIENT_SECRET: FAKE_ENV_CLIENT_SECRET, SMILEBACK_PASSWORD: FAKE_ENV_PASSWORD });
    lockGatewayMode();
    const { tokenCalls } = mockSmileBack([always(() => jsonResponse([]))]);
    const res = await runWithCredentials(FAKE_CREDS, () => getDefaultToolset().dispatch(CAMPAIGNS, {}));
    expect(res.isError).toBeFalsy();
    expect(tokenCalls()[0].headers.authorization).toBe(BASIC);
    expect(new URLSearchParams(tokenCalls()[0].body).get('password')).toBe(FAKE_PASSWORD);
  });
});

describe('end to end over MCP (mocked upstream)', () => {
  it('tools/list returns 12 read-only tools and tools/call round-trips a read', async () => {
    const review = {
      id: 101,
      rating: 'positive',
      comment: 'Fast fix',
      ticket: { id: 'T-1', title: 'Printer', segment: { id: '7', name: 'Service Desk' }, agents: ['Sam'], closed_on: '2026-11-01T10:00:00Z' },
      contact: { id: 'C-1', name: 'Pat', email: 'pat@example.com' },
      company: { id: 'CO-1', name: 'Example Co' },
      status: 'open',
      tags: [],
      rated_on: '2026-11-01T11:00:00Z',
      last_modified: '2026-11-01T11:00:00Z',
    };
    const body = page([review], { count: 40, next: `${US_ORIGIN}/api/v3/reviews/?limit=1&offset=1` });
    const { apiCalls } = mockSmileBack([(call) => (call.url.pathname === '/api/v3/reviews/' ? jsonResponse(body) : undefined)]);
    const server = createServer(getDefaultToolset());
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const client = new Client({ name: 'e2e', version: '0.0.0' });
    await client.connect(clientSide);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(12);
      expect(tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)).toBe(true);

      const result = (await client.callTool({ name: 'smileback_reviews_list', arguments: { limit: 1, modified_since: '2026-11-01T00:00:00Z' } })) as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(result.content[0].text)).toEqual(body);
      expect(apiCalls()).toHaveLength(1);
      expect(apiCalls()[0].url.search).toBe('?modified_since=2026-11-01T00%3A00%3A00Z&limit=1');
    } finally {
      await client.close();
      await server.close();
    }
  });
});
