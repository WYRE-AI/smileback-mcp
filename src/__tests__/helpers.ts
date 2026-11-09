import { vi } from 'vitest';
import type { CallToolResult } from '../tools/types.js';
import type { SmileBackCredentials } from '../types.js';

/**
 * Every fake credential used by the test suite lives here. .gitleaks.toml
 * allowlists these exact strings and nothing broader.
 */
export const FAKE_CLIENT_ID = 'sb-test-client-id-0001';
export const FAKE_CLIENT_SECRET = 'sb-test-client-secret-not-real-7Hq2Lw9Zr4';
export const FAKE_USERNAME = 'api-user@example.com';
export const FAKE_PASSWORD = 'sb-test-password-not-real-Kx8Mv3';
export const FAKE_ACCESS_TOKEN = 'sbtestaccesstokennotreal0123456789';
export const FAKE_REFRESH_TOKEN = 'sbtestrefreshtokennotreal987654321';

export const FAKE_ENV_CLIENT_SECRET = 'sb-env-client-secret-must-not-be-used';
export const FAKE_ENV_PASSWORD = 'sb-env-password-must-not-be-used';

export const FAKE_S2S_SECRET = 'test-s2s-7Hq2Lw9Zr4Kx8Mv3Nb6Pc1Td5Fg0Yj';

/** A fake JWT-shaped value, assembled at runtime so no token-like literal sits in the repo. */
export const JWT_SEGMENTS = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ' + 'zdWIiOiJmYWtlLW5vdC1yZWFsIn0', 'c2lnbmF0dXJlLW5vdC1yZWFs'] as const;
export const JWT_SHAPED_TOKEN = JWT_SEGMENTS.join('.');

export const US_ORIGIN = 'https://app.smileback.io';
export const EU_ORIGIN = 'https://app.smileback.eu';

export const FAKE_CREDS: SmileBackCredentials = {
  clientId: FAKE_CLIENT_ID,
  clientSecret: FAKE_CLIENT_SECRET,
  username: FAKE_USERNAME,
  password: FAKE_PASSWORD,
  region: 'us',
};

/** Gateway headers for FAKE_CREDS. */
export const GATEWAY_HEADERS: Record<string, string> = {
  'x-smileback-client-id': FAKE_CLIENT_ID,
  'x-smileback-client-secret': FAKE_CLIENT_SECRET,
  'x-smileback-username': FAKE_USERNAME,
  'x-smileback-password': FAKE_PASSWORD,
};

/** Sets the SMILEBACK_* env credential (stdio / AUTH_MODE=env). */
export function setEnvCredentials(overrides: Partial<Record<string, string>> = {}): void {
  const values: Record<string, string> = {
    SMILEBACK_CLIENT_ID: FAKE_CLIENT_ID,
    SMILEBACK_CLIENT_SECRET: FAKE_CLIENT_SECRET,
    SMILEBACK_USERNAME: FAKE_USERNAME,
    SMILEBACK_PASSWORD: FAKE_PASSWORD,
    ...overrides,
  };
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

export const ENV_CREDENTIAL_KEYS = ['SMILEBACK_CLIENT_ID', 'SMILEBACK_CLIENT_SECRET', 'SMILEBACK_USERNAME', 'SMILEBACK_PASSWORD', 'SMILEBACK_REGION'];

export function clearEnvCredentials(): void {
  for (const k of ENV_CREDENTIAL_KEYS) delete process.env[k];
}

export function textOf(result: CallToolResult): string {
  const block = result.content?.[0];
  if (!block || block.type !== 'text') throw new Error(`Expected text content, got ${JSON.stringify(block)}`);
  return block.text;
}

export function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function tokenResponse(accessToken = FAKE_ACCESS_TOKEN, expiresIn = 36_000): Response {
  return jsonResponse({ access_token: accessToken, token_type: 'Bearer', expires_in: expiresIn, refresh_token: FAKE_REFRESH_TOKEN, scope: 'read read_recent' });
}

/** A DRF-style limit/offset page. */
export function page(results: unknown[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { count: results.length, next: null, previous: null, results, ...extra };
}

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: RequestRedirect | undefined;
}

export type Route = (call: RecordedCall) => Response | undefined | Promise<Response | undefined>;

export const isTokenCall = (call: RecordedCall) => call.method === 'POST' && call.url.pathname === '/api/token/';

/** Answers the password grant with a fixed bearer token. */
export function tokenRoute(accessToken = FAKE_ACCESS_TOKEN): Route {
  return (call) => (isTokenCall(call) ? tokenResponse(accessToken) : undefined);
}

/**
 * Stubs globalThis.fetch as SmileBack. The token endpoint answers with
 * FAKE_ACCESS_TOKEN unless `token: false` (then a route must handle it).
 * Unmatched requests answer 599 so a wrong path fails the test loudly
 * instead of looking like a vendor 404.
 */
export function mockSmileBack(routes: Route[] = [], { token = true }: { token?: boolean } = {}) {
  const calls: RecordedCall[] = [];
  const all = token ? [tokenRoute(), ...routes] : routes;
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key] = value;
    });
    const call: RecordedCall = {
      method: init?.method ?? 'GET',
      url,
      headers,
      body: typeof init?.body === 'string' ? init.body : undefined,
      redirect: init?.redirect,
    };
    calls.push(call);
    for (const route of all) {
      const response = await route(call);
      if (response) return response;
    }
    return new Response(`unmatched ${call.method} ${url.pathname}`, { status: 599 });
  });
  vi.stubGlobal('fetch', fetchMock);
  const apiCalls = () => calls.filter((c) => !isTokenCall(c));
  const tokenCalls = () => calls.filter(isTokenCall);
  return { calls, apiCalls, tokenCalls, fetchMock };
}

/** Answers every API (non-token) request with the given response factory. */
export function always(respond: (call: RecordedCall) => Response): Route {
  return (call) => (isTokenCall(call) ? undefined : respond(call));
}
