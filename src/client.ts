/**
 * Credential scope and the authenticated GET used by every tool.
 * - Gateway mode: credentials come only from this request's X-SmileBack-*
 *   headers (AsyncLocalStorage), never from the environment.
 * - The URL is built from an already-encoded path under /api/v3 and checked
 *   to stay on the region's fixed origin at exactly that path.
 * - A 401 gets one fresh token and one retry; nothing else is retried.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { validateCredentials, type RawCredentials } from './auth.js';
import { CREDENTIAL_ENV, CREDENTIAL_HEADERS, headerDisplayName, isGatewayMode, REGION_ORIGINS, REQUIRED_FIELDS } from './config.js';
import { getAccessToken, invalidateAccessToken, tokenSecrets } from './token.js';
import { ArgumentError, CredentialError, SmileBackApiError, type SmileBackCredentials } from './types.js';
import { sendJson, USER_AGENT } from './upstream.js';

export { runWithAbortSignal } from './upstream.js';

/** Every API path is served under this prefix (spec basePath). */
export const API_BASE_PATH = '/api/v3';

const credentialStore = new AsyncLocalStorage<RawCredentials>();

/** Runs fn with per-request credentials (gateway mode: from the X-SmileBack-* headers). Validation happens per tool call. */
export function runWithCredentials<T>(creds: RawCredentials, fn: () => T): T {
  return credentialStore.run(creds, fn);
}

/** Values that must never appear in output or logs for these credentials (the cached token included). */
export function credentialSecrets(creds: RawCredentials | undefined): string[] {
  if (!creds) return [];
  const raw = [creds.clientId, creds.clientSecret, creds.password].map((s) => (s ?? '').trim()).filter(Boolean);
  try {
    return [...raw, ...tokenSecrets(validateCredentials(creds))];
  } catch {
    return raw;
  }
}

/** Secrets of the per-request (gateway) credentials in scope, if any. Used by the logger. */
export function scopedSecrets(): string[] {
  return credentialSecrets(credentialStore.getStore());
}

const REQUIRED_HEADERS = REQUIRED_FIELDS.map((f) => headerDisplayName(CREDENTIAL_HEADERS[f])).join(', ');

/** Raw env credentials (stdio / AUTH_MODE=env). */
export function envCredentials(env: NodeJS.ProcessEnv = process.env): RawCredentials {
  return Object.fromEntries(Object.entries(CREDENTIAL_ENV).map(([field, name]) => [field, env[name]])) as RawCredentials;
}

/** Missing required env variable names, in a fixed order. */
export function missingEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  return REQUIRED_FIELDS.filter((f) => !env[CREDENTIAL_ENV[f]]?.trim()).map((f) => CREDENTIAL_ENV[f]);
}

/**
 * Validated per-request credentials if in scope; otherwise the SMILEBACK_*
 * env vars, except in gateway mode, which never reads env.
 */
export function resolveCredentials(): SmileBackCredentials {
  const scoped = credentialStore.getStore();
  if (scoped) return validateCredentials(scoped);
  if (isGatewayMode()) {
    throw new CredentialError(`No SmileBack credentials on this request. Gateway mode requires the ${REQUIRED_HEADERS} headers.`);
  }
  const missing = missingEnv();
  if (missing.length) throw new CredentialError(`No SmileBack credentials configured. Set ${missing.join(', ')}.`);
  return validateCredentials(envCredentials());
}

export type QueryValue = string | number | boolean;

export interface SmileBackRequest {
  /** Path under /api/v3 (e.g. /reviews/101/) with every dynamic segment already validated and percent-encoded. */
  path: string;
  /** Wire names as the vendor documents them, in send order. */
  query?: Record<string, QueryValue | undefined>;
}

export function buildUrl(origin: string, path: string, query: SmileBackRequest['query'] = {}): URL {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.append(key, String(value));
  const qs = params.toString();
  const fullPath = `${API_BASE_PATH}${path}`;
  const url = new URL(`${fullPath}${qs ? `?${qs}` : ''}`, origin);
  if (url.origin !== origin || url.pathname !== fullPath || !path.startsWith('/')) {
    throw new ArgumentError('Refusing to call a path outside the SmileBack API.');
  }
  return url;
}

export async function smilebackGet(creds: SmileBackCredentials, req: SmileBackRequest): Promise<unknown> {
  const url = buildUrl(REGION_ORIGINS[creds.region], req.path, req.query);
  const label = `GET ${url.pathname}`;
  const send = (accessToken: string) =>
    sendJson(url, { method: 'GET', headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json', 'user-agent': USER_AGENT } }, label);

  const token = await getAccessToken(creds);
  try {
    return await send(token);
  } catch (err) {
    if (!(err instanceof SmileBackApiError && err.status === 401)) throw err;
    invalidateAccessToken(creds, token);
    return send(await getAccessToken(creds));
  }
}
