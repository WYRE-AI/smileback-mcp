/**
 * OAuth2 access tokens for the SmileBack Data Replication API, using the
 * resource-owner password grant the official spec documents for customers:
 * POST https://<app_url>/api/token/ with HTTP Basic client auth
 * (Client ID:Client Secret) and grant_type=password, scope="read read_recent",
 * username, password.
 *
 * Token lifetime and refresh-token behavior are not in the public spec, so
 * this server never uses refresh tokens: it caches the access token until
 * shortly before expires_in (5 minutes when absent) and simply re-runs the
 * password grant. A 401 on an API call invalidates the token (client.ts).
 * Concurrent grants for one credential are collapsed into a single request.
 * Tokens live only in this process's memory, keyed by a SHA-256 of the full
 * credential, and are never logged or returned to the model.
 */
import { createHash } from 'node:crypto';
import { REGION_ORIGINS } from './config.js';
import { SmileBackApiError, type SmileBackCredentials } from './types.js';
import { sendJson, USER_AGENT } from './upstream.js';

export const TOKEN_PATH = '/api/token/';

/** Both read scopes the spec defines (read_recent backs /reviews/recent/). There are no write scopes. */
export const SCOPES = 'read read_recent';

/** Re-grant this long before the vendor expiry, so a token never dies mid-request. */
const EXPIRY_MARGIN_MS = 60_000;
const DEFAULT_EXPIRES_IN_S = 300;
/** Bound on distinct credentials cached at once (least recently stored is dropped). */
const MAX_CACHED = 500;

interface CachedToken {
  accessToken: string;
  /** When to stop using the token (expiry minus a safety margin). */
  expiresAt: number;
}

const cache = new Map<string, CachedToken>();
const inflight = new Map<string, Promise<CachedToken>>();

function cacheKey(c: SmileBackCredentials): string {
  return createHash('sha256').update(JSON.stringify([c.region, c.clientId, c.clientSecret, c.username, c.password])).digest('hex');
}

function remember(key: string, token: CachedToken): void {
  cache.delete(key);
  cache.set(key, token);
  if (cache.size > MAX_CACHED) cache.delete(cache.keys().next().value as string);
}

/** A valid access token for these credentials: cached or newly granted. */
export async function getAccessToken(creds: SmileBackCredentials): Promise<string> {
  const key = cacheKey(creds);
  const cached = cache.get(key);
  if (cached && Date.now() < cached.expiresAt) return cached.accessToken;

  let pending = inflight.get(key);
  if (!pending) {
    pending = requestToken(creds)
      .then((token) => {
        remember(key, token);
        return token;
      })
      .finally(() => inflight.delete(key));
    inflight.set(key, pending);
  }
  return (await pending).accessToken;
}

/** Marks `accessToken` as dead (after a 401) so the next getAccessToken re-grants. A newer token is left alone. */
export function invalidateAccessToken(creds: SmileBackCredentials, accessToken: string): void {
  const key = cacheKey(creds);
  if (cache.get(key)?.accessToken === accessToken) cache.delete(key);
}

/** The current access token for these credentials, so output and logs can redact it exactly. */
export function tokenSecrets(creds: SmileBackCredentials): string[] {
  const cached = cache.get(cacheKey(creds));
  return cached ? [cached.accessToken] : [];
}

/** Test-only. */
export function resetTokenCache(): void {
  cache.clear();
  inflight.clear();
}

async function requestToken(creds: SmileBackCredentials): Promise<CachedToken> {
  const basic = Buffer.from(`${creds.clientId}:${creds.clientSecret}`).toString('base64');
  const body = await sendJson(
    new URL(TOKEN_PATH, REGION_ORIGINS[creds.region]),
    {
      method: 'POST',
      headers: {
        authorization: `Basic ${basic}`,
        'content-type': 'application/x-www-form-urlencoded',
        accept: 'application/json',
        'user-agent': USER_AGENT,
      },
      body: new URLSearchParams({ grant_type: 'password', scope: SCOPES, username: creds.username, password: creds.password }).toString(),
    },
    `POST ${TOKEN_PATH}`,
  );
  return parseToken(body);
}

function parseToken(body: unknown): CachedToken {
  const t = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const accessToken = typeof t.access_token === 'string' ? t.access_token.trim() : '';
  if (!/^[\x21-\x7e]+$/.test(accessToken)) throw new SmileBackApiError('The SmileBack token endpoint returned no usable access_token.');
  if (t.token_type !== undefined && String(t.token_type).toLowerCase() !== 'bearer') {
    throw new SmileBackApiError('The SmileBack token endpoint returned a token that is not a bearer token.');
  }
  const lifetimeMs = (typeof t.expires_in === 'number' && t.expires_in > 0 ? t.expires_in : DEFAULT_EXPIRES_IN_S) * 1000;
  // Usable until EXPIRY_MARGIN_MS before expiry, but never less than half the lifetime (very short-lived tokens).
  return { accessToken, expiresAt: Date.now() + Math.max(lifetimeMs - EXPIRY_MARGIN_MS, lifetimeMs / 2) };
}
