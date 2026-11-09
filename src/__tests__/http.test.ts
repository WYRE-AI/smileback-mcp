import { createHmac } from 'node:crypto';
import type { Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveCredentials } from '../client.js';
import { isGatewayMode, resetGatewayLock } from '../config.js';
import { resolveHttpConfig, s2sSecretProblem, startHttpServer, StartupError, type HttpConfig } from '../http.js';
import { resetToolsets } from '../tools/index.js';
import {
  FAKE_ACCESS_TOKEN,
  FAKE_CLIENT_ID,
  FAKE_CLIENT_SECRET,
  FAKE_ENV_CLIENT_SECRET,
  FAKE_ENV_PASSWORD,
  FAKE_PASSWORD,
  FAKE_S2S_SECRET,
  FAKE_USERNAME,
  GATEWAY_HEADERS,
  jsonResponse,
  tokenResponse,
} from './helpers.js';

const ENV_KEYS = [
  'AUTH_MODE',
  'CONDUIT_S2S_SECRET',
  'MCP_ALLOW_INSECURE_DEV',
  'MCP_HTTP_HOST',
  'MCP_HTTP_PORT',
  'MCP_ALLOWED_HOSTS',
  'SMILEBACK_CLIENT_ID',
  'SMILEBACK_CLIENT_SECRET',
  'SMILEBACK_USERNAME',
  'SMILEBACK_PASSWORD',
  'SMILEBACK_REGION',
  'SMILEBACK_TOOL_TIERS',
];
const saved = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
const servers: Server[] = [];
const realFetch = globalThis.fetch;

const ENV_CREDS = {
  SMILEBACK_CLIENT_ID: 'env-client-id',
  SMILEBACK_CLIENT_SECRET: FAKE_ENV_CLIENT_SECRET,
  SMILEBACK_USERNAME: 'env-user@example.com',
  SMILEBACK_PASSWORD: FAKE_ENV_PASSWORD,
};

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(async () => {
  vi.unstubAllGlobals();
  resetGatewayLock();
  resetToolsets();
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});
afterAll(() => {
  for (const [k, v] of saved) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function mint(secret: string, t = Math.floor(Date.now() / 1000)): string {
  return `t=${t},v1=${createHmac('sha256', secret).update(`t=${t}`).digest('hex')}`;
}

async function listen(overrides: Partial<HttpConfig> = {}): Promise<number> {
  const config: HttpConfig = { s2sSecret: FAKE_S2S_SECRET, host: '127.0.0.1', port: 0, authMode: 'gateway', allowedHosts: null, ...overrides };
  const server = await startHttpServer(config);
  servers.push(server);
  return (server.address() as AddressInfo).port;
}

const listTools = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const callCampaigns = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'smileback_nps_campaigns_list', arguments: {} } });

function post(port: number, body: string, headers: Record<string, string> = {}, path = '/mcp') {
  return realFetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  });
}

/** Sends a raw HTTP request (fetch cannot send a malformed request target) and resolves with whatever the server answers. */
function rawRequest(port: number, request: string): Promise<string> {
  return new Promise((resolve) => {
    let data = '';
    const socket = connect(port, '127.0.0.1', () => socket.write(request));
    socket.setEncoding('utf8');
    socket.setTimeout(2_000, () => socket.destroy());
    socket.on('data', (chunk: string) => (data += chunk));
    socket.on('close', () => resolve(data));
    socket.on('error', () => undefined);
  });
}

type Upstream = { origin: string; path: string; authorization: string | null; form?: Record<string, string> };

/** Loopback traffic goes to the real fetch (the server under test); SmileBack traffic is recorded and mocked. */
function stubSmileBackOnly(campaignName = (_auth: string | null) => 'Q4 NPS') {
  const upstream: Upstream[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.hostname === '127.0.0.1') return realFetch(input, init);
      const authorization = new Headers(init?.headers).get('authorization');
      if (url.pathname === '/api/token/') {
        const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
        upstream.push({ origin: url.origin, path: url.pathname, authorization, form });
        // One token per username, so tenant isolation is visible downstream.
        return tokenResponse(`tok-${Buffer.from(form.username).toString('hex')}`);
      }
      upstream.push({ origin: url.origin, path: url.pathname, authorization });
      return jsonResponse([{ id: 1, name: campaignName(authorization) }]);
    }),
  );
  return upstream;
}

type RpcResult = { result: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } };

describe('resolveHttpConfig (startup fails closed)', () => {
  it('refuses an empty S2S secret (the container default)', () => {
    // Mirrors the Dockerfile ENV with no CONDUIT_S2S_SECRET supplied.
    expect(() =>
      resolveHttpConfig({ MCP_TRANSPORT: 'http', MCP_HTTP_PORT: '8080', MCP_HTTP_HOST: '0.0.0.0', AUTH_MODE: 'gateway', SMILEBACK_TOOL_TIERS: 'read' }),
    ).toThrow(/CONDUIT_S2S_SECRET is empty/);
  });

  it.each([
    ['changeme', /placeholder/],
    ['replace-with-a-real-secret-0123456789abcdef', /placeholder/],
    ['unknown', /shorter than 32/],
    ['short-but-random-Xy7', /shorter than 32/],
    ['a'.repeat(64), /repeated/],
    ['abcd'.repeat(10), /repeated/],
  ])('refuses weak secret %j', (secret, why) => {
    expect(s2sSecretProblem(secret)).toMatch(why);
    expect(() => resolveHttpConfig({ CONDUIT_S2S_SECRET: secret, AUTH_MODE: 'gateway' })).toThrow(StartupError);
  });

  it('accepts a strong secret and defaults to 127.0.0.1:8080', () => {
    expect(resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'gateway' })).toMatchObject({
      host: '127.0.0.1',
      port: 8080,
      authMode: 'gateway',
      allowedHosts: null,
    });
  });

  it('insecure dev mode always binds loopback and still refuses a placeholder', () => {
    expect(resolveHttpConfig({ MCP_ALLOW_INSECURE_DEV: '1', MCP_HTTP_HOST: '0.0.0.0', AUTH_MODE: 'gateway' })).toMatchObject({ host: '127.0.0.1', s2sSecret: '' });
    expect(() => resolveHttpConfig({ MCP_ALLOW_INSECURE_DEV: '1', CONDUIT_S2S_SECRET: 'changeme' })).toThrow(StartupError);
  });

  it('env mode requires a complete, valid SMILEBACK_* credential', () => {
    const base = { CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'env' };
    expect(() => resolveHttpConfig(base)).toThrow(/SMILEBACK_CLIENT_ID/);
    expect(() => resolveHttpConfig({ ...base, ...ENV_CREDS, SMILEBACK_PASSWORD: '' })).toThrow(/SMILEBACK_PASSWORD/);
    expect(() => resolveHttpConfig({ ...base, ...ENV_CREDS, SMILEBACK_REGION: 'apac' })).toThrow(/region/);
    expect(() => resolveHttpConfig({ ...base, ...ENV_CREDS })).not.toThrow();
  });

  it('a startup error never echoes a credential', () => {
    try {
      resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'env', ...ENV_CREDS, SMILEBACK_CLIENT_SECRET: 'bad\nsecret-value' });
      expect.unreachable();
    } catch (err) {
      expect((err as Error).message).not.toContain('secret-value');
    }
  });

  it('rejects unknown AUTH_MODE', () => {
    expect(() => resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: 'gatway' })).toThrow(/AUTH_MODE/);
  });

  it.each([' gateway', 'GATEWAY', '\tGateway\n'])('padded/cased AUTH_MODE %j is gateway at startup and per request', (raw) => {
    expect(resolveHttpConfig({ CONDUIT_S2S_SECRET: FAKE_S2S_SECRET, AUTH_MODE: raw }).authMode).toBe('gateway');
    process.env.AUTH_MODE = raw;
    Object.assign(process.env, ENV_CREDS);
    expect(isGatewayMode()).toBe(true);
    expect(() => resolveCredentials()).toThrow(/X-SmileBack-Client-Id/);
  });

  it('an unparseable AUTH_MODE at request time fails closed (treated as gateway)', () => {
    process.env.AUTH_MODE = 'gatway';
    Object.assign(process.env, ENV_CREDS);
    expect(() => resolveCredentials()).toThrow(/X-SmileBack-Client-Id/);
  });
});

describe('HTTP transport', () => {
  it('/health is open and reveals no credentials', async () => {
    const port = await listen();
    const res = await realFetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    const body = await res.text();
    expect(JSON.parse(body)).toMatchObject({ status: 'ok', mode: 'gateway' });
    expect(body).not.toMatch(/smileback-client|password/i);
  });

  it.each(['//h:99999/', 'http://h:99999/mcp'])('answers 400 to the unparseable request target %j and keeps serving', async (target) => {
    const port = await listen();
    expect(await rawRequest(port, `GET ${target} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 400 /);
    expect((await realFetch(`http://127.0.0.1:${port}/health`)).status).toBe(200);
  });

  it('rejects /mcp without a valid S2S header', async () => {
    const port = await listen();
    expect((await post(port, listTools, GATEWAY_HEADERS)).status).toBe(401);
    expect((await post(port, listTools, { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint('wrong-secret-wrong-secret-wrong-secret') })).status).toBe(401);
    expect((await post(port, listTools, { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET, Math.floor(Date.now() / 1000) - 3600) })).status).toBe(401);
  });

  it('enforces MCP_ALLOWED_HOSTS', async () => {
    const port = await listen({ allowedHosts: new Set(['smileback-mcp.internal']) });
    expect((await post(port, listTools, { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) })).status).toBe(403);
  });

  it('rejects bodies over 1 MiB with 413', async () => {
    const port = await listen();
    const big = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(1024 * 1024) } });
    // The server answers 413 and drops the socket; the client may see the 413 or an EPIPE/reset mid-upload.
    const outcome = await post(port, big, { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) }).then(
      (res) => res.status,
      (err: Error & { cause?: { code?: string } }) => err.cause?.code,
    );
    expect([413, 'EPIPE', 'ECONNRESET']).toContain(outcome);
  });

  it('rejects non-POST methods', async () => {
    const port = await listen();
    const res = await realFetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET', headers: { 'x-gateway-s2s': mint(FAKE_S2S_SECRET) } });
    expect(res.status).toBe(405);
  });

  it.each([
    ['x-smileback-client-id', 'X-SmileBack-Client-Id'],
    ['x-smileback-client-secret', 'X-SmileBack-Client-Secret'],
    ['x-smileback-username', 'X-SmileBack-Username'],
    ['x-smileback-password', 'X-SmileBack-Password'],
  ])(
    'gateway mode answers 401 without %s even when SMILEBACK_* env is set',
    async (missing, displayName) => {
      Object.assign(process.env, ENV_CREDS);
      const upstream = stubSmileBackOnly();
      const port = await listen();
      const headers: Record<string, string> = { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) };
      delete headers[missing];
      const res = await post(port, callCampaigns, headers);
      expect(res.status).toBe(401);
      const text = await res.text();
      expect(text).toContain(displayName);
      expect(text).not.toContain(FAKE_PASSWORD);
      expect(upstream).toEqual([]);
    },
  );

  it('gateway mode sends the header credentials upstream and ignores env', async () => {
    process.env.AUTH_MODE = 'gateway';
    Object.assign(process.env, ENV_CREDS);
    const upstream = stubSmileBackOnly();
    const port = await listen();
    const headers = { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) };

    const list = (await (await post(port, listTools, headers)).json()) as RpcResult;
    expect(list.result.tools).toHaveLength(12);

    const call = (await (await post(port, callCampaigns, headers)).json()) as RpcResult;
    expect(call.result.isError).toBeFalsy();
    expect(call.result.content?.[0].text).toContain('Q4 NPS');
    const token = `tok-${Buffer.from(FAKE_USERNAME).toString('hex')}`;
    expect(upstream).toEqual([
      {
        origin: 'https://app.smileback.io',
        path: '/api/token/',
        authorization: `Basic ${Buffer.from(`${FAKE_CLIENT_ID}:${FAKE_CLIENT_SECRET}`).toString('base64')}`,
        form: { grant_type: 'password', scope: 'read read_recent', username: FAKE_USERNAME, password: FAKE_PASSWORD },
      },
      { origin: 'https://app.smileback.io', path: '/api/v3/nps-campaigns/', authorization: `Bearer ${token}` },
    ]);
    expect(JSON.stringify(upstream)).not.toContain(FAKE_ENV_PASSWORD);
    expect(JSON.stringify(upstream)).not.toContain(FAKE_ENV_CLIENT_SECRET);
  });

  it('X-SmileBack-Region: eu routes to app.smileback.eu; an unknown region is a tool error with no upstream call', async () => {
    const upstream = stubSmileBackOnly();
    const port = await listen();
    const base = { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) };

    const eu = (await (await post(port, callCampaigns, { ...base, 'x-smileback-region': 'eu' })).json()) as RpcResult;
    expect(eu.result.isError).toBeFalsy();
    expect(upstream.map((u) => u.origin)).toEqual(['https://app.smileback.eu', 'https://app.smileback.eu']);

    upstream.length = 0;
    const bad = (await (await post(port, callCampaigns, { ...base, 'x-smileback-region': 'evil.example.net' })).json()) as RpcResult;
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content?.[0].text).toMatch(/region must be "us" or "eu"/);
    expect(upstream).toEqual([]);
  });

  it('concurrent calls with different tenant credentials each reach SmileBack with their own token', async () => {
    const tenants = Array.from({ length: 12 }, (_, i) => ({ username: `tenant${i}@example.com`, name: `Tenant Campaign ${i}` }));
    const nameByToken = new Map(tenants.map((t) => [`Bearer tok-${Buffer.from(t.username).toString('hex')}`, t.name]));
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(String(input));
        if (url.hostname === '127.0.0.1') return realFetch(input, init);
        // Random delay so requests interleave and any shared-credential bug shows up as a mismatch.
        await new Promise((r) => setTimeout(r, Math.random() * 25));
        if (url.pathname === '/api/token/') {
          const form = Object.fromEntries(new URLSearchParams(String(init?.body)));
          return tokenResponse(`tok-${Buffer.from(form.username).toString('hex')}`);
        }
        const auth = new Headers(init?.headers).get('authorization') ?? '';
        return jsonResponse([{ id: 1, name: nameByToken.get(auth) ?? 'UNKNOWN' }]);
      }),
    );
    const port = await listen();

    const results = await Promise.all(
      tenants.map(async (t) => {
        const res = await post(port, callCampaigns, { ...GATEWAY_HEADERS, 'x-smileback-username': t.username, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) });
        return (await res.json()) as RpcResult;
      }),
    );

    results.forEach((r, i) => {
      expect(r.result.isError).toBeFalsy();
      expect(JSON.parse(r.result.content![0].text)[0].name).toBe(tenants[i].name);
    });
  });

  it('gateway mode rejects a malformed header credential with a clear tool error and no upstream call', async () => {
    const upstream = stubSmileBackOnly();
    const port = await listen();
    const res = (await (
      await post(port, callCampaigns, { ...GATEWAY_HEADERS, 'x-smileback-client-id': 'has:colon', 'x-gateway-s2s': mint(FAKE_S2S_SECRET) })
    ).json()) as RpcResult;
    expect(res.result.isError).toBe(true);
    expect(res.result.content?.[0].text).toMatch(/Client ID/);
    expect(res.result.content?.[0].text).not.toContain('has:colon');
    expect(upstream).toEqual([]);
  });

  it('never returns the access token to the client', async () => {
    stubSmileBackOnly((auth) => `echo ${auth}`);
    const port = await listen();
    const res = (await (await post(port, callCampaigns, { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET) })).json()) as RpcResult;
    const text = res.result.content?.[0].text ?? '';
    expect(text).not.toContain(`tok-${Buffer.from(FAKE_USERNAME).toString('hex')}`);
    expect(text).not.toContain(FAKE_ACCESS_TOKEN);
    expect(text).toContain('[REDACTED]');
  });

  it('starting in gateway mode locks the process out of env credentials', async () => {
    await listen();
    Object.assign(process.env, ENV_CREDS);
    expect(() => resolveCredentials()).toThrow(/X-SmileBack-Client-Id/);
  });

  describe('X-Conduit-Tool-Tiers (reduce-only)', () => {
    async function listWith(port: number, extra: Record<string, string>): Promise<string[]> {
      const res = await post(port, listTools, { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET), ...extra });
      expect(res.status).toBe(200);
      return ((await res.json()) as RpcResult).result.tools!.map((t) => t.name);
    }

    it('absent header or "read" exposes all 12 read tools', async () => {
      const port = await listen();
      expect(await listWith(port, {})).toHaveLength(12);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'read' })).toHaveLength(12);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'READ, write, admin' })).toHaveLength(12);
    });

    it('an empty or non-read header exposes zero tools and blocks calls', async () => {
      const upstream = stubSmileBackOnly();
      const port = await listen();
      expect(await listWith(port, { 'x-conduit-tool-tiers': '' })).toEqual([]);
      expect(await listWith(port, { 'x-conduit-tool-tiers': 'write,admin' })).toEqual([]);
      const res = (await (
        await post(port, callCampaigns, { ...GATEWAY_HEADERS, 'x-gateway-s2s': mint(FAKE_S2S_SECRET), 'x-conduit-tool-tiers': '' })
      ).json()) as RpcResult;
      expect(res.result.isError).toBe(true);
      expect(res.result.content?.[0].text).toBe('Error: Unknown tool: smileback_nps_campaigns_list');
      expect(upstream).toEqual([]);
    });
  });
});
