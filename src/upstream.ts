/**
 * The single fetch path to SmileBack, shared by the token request and every
 * API call. Hosts are compile-time constants (one per region, never
 * tenant-supplied), so there is no base-URL, host-allowlist, or DNS-pinning
 * layer; what remains is the request contract:
 * - only the fixed regional origins are ever called;
 * - redirect: "manual" and every 3xx is an error, so the password, client
 *   secret, and tokens are never re-sent to another location;
 * - response bodies are bounded while streaming;
 * - vendor errors keep HTTP status, OAuth error code, message, and request id.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { maxUpstreamBytes, REGION_ORIGINS, requestTimeoutMs } from './config.js';
import { SmileBackApiError } from './types.js';
import { VERSION } from './version.js';

export const USER_AGENT = `smileback-mcp/${VERSION}`;

const ALLOWED_ORIGINS = new Set(Object.values(REGION_ORIGINS));

const callerSignal = new AsyncLocalStorage<AbortSignal>();

/** Runs fn with the MCP request's cancellation signal, so upstream calls abort when the client cancels or disconnects. */
export function runWithAbortSignal<T>(signal: AbortSignal | undefined, fn: () => T): T {
  return signal ? callerSignal.run(signal, fn) : fn();
}

function requestSignal(): AbortSignal {
  const timeout = AbortSignal.timeout(requestTimeoutMs());
  const caller = callerSignal.getStore();
  return caller ? AbortSignal.any([timeout, caller]) : timeout;
}

export interface UpstreamRequest {
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
}

/**
 * Sends one request and returns the parsed JSON body (null when empty).
 * `label` names the call in errors, e.g. "GET /api/v3/reviews/". It must
 * never contain a credential.
 */
export async function sendJson(url: URL, req: UpstreamRequest, label: string): Promise<unknown> {
  if (!ALLOWED_ORIGINS.has(url.origin)) throw new SmileBackApiError('Refusing to call a host other than SmileBack.');

  let res: Response;
  try {
    res = await fetch(url, { method: req.method, headers: req.headers, body: req.body, redirect: 'manual', signal: requestSignal() });
  } catch (err) {
    const aborted = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    throw new SmileBackApiError(aborted ? 'The SmileBack request timed out or was cancelled.' : 'Could not reach SmileBack (network error).');
  }

  if ((res.status >= 300 && res.status < 400) || res.type === 'opaqueredirect') {
    await res.body?.cancel().catch(() => undefined);
    throw new SmileBackApiError(`SmileBack answered ${label} with a redirect (HTTP ${res.status}); refusing to follow it.`, res.status);
  }
  if (!res.ok) throw await vendorError(res, label);

  const text = await readBoundedText(res, maxUpstreamBytes());
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new SmileBackApiError(`SmileBack returned a non-JSON body for ${label}.`, res.status, requestIdHeader(res));
  }
}

const MAX_VENDOR_MESSAGE = 1000;

/** SmileBack sends no request id today (checked 2026-11-09); these common headers are read if it ever does. */
function requestIdHeader(res: Response): string | undefined {
  return res.headers.get('x-request-id') ?? res.headers.get('request-id') ?? undefined;
}

function firstString(obj: Record<string, unknown>, keys: string[]): string | undefined {
  for (const k of keys) if (typeof obj[k] === 'string' && obj[k]) return obj[k] as string;
  return undefined;
}

const CODE_HINTS: Record<string, string> = {
  invalid_grant: "the SmileBack username or password was rejected (use the API user's native SmileBack password; ConnectWise SSO sign-in does not apply)",
  invalid_client: 'the SmileBack API Client ID or Client Secret was rejected (Account > API Credentials)',
};

function statusHint(status: number): string | undefined {
  if (status === 401) return 'the access token or credentials were rejected';
  if (status === 403) return 'the SmileBack API user lacks permission for this endpoint (scopes read, read_recent)';
  if (status === 404) return 'resource not found';
  if (status === 429) return 'rate limited';
  return undefined;
}

/**
 * Maps a non-2xx response. API errors are Django REST Framework bodies
 * ({"detail": "..."}, observed); token errors are OAuth2 bodies
 * ({"error": "...", "error_description": "..."}, observed). Anything else is
 * shown as text, bounded.
 */
async function vendorError(res: Response, label: string): Promise<SmileBackApiError> {
  const body = await readBoundedText(res, 64 * 1024).catch(() => '');
  let code: string | undefined;
  let message: string | undefined;
  let requestId: string | undefined;
  try {
    const parsed = JSON.parse(body) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      code = firstString(obj, ['error']);
      message = firstString(obj, ['error_description', 'detail', 'message']);
      requestId = firstString(obj, ['request_id']);
      if (!message && !code) message = JSON.stringify(obj);
    } else {
      message = body.trim() || undefined;
    }
  } catch {
    message = body.trim() || undefined;
  }
  requestId ??= requestIdHeader(res);

  const status = res.status;
  const hint = (code && CODE_HINTS[code]) || statusHint(status);
  const retryAfter = status === 429 ? Number.parseInt(res.headers.get('retry-after') ?? '', 10) : Number.NaN;
  const parts = [
    `SmileBack API error (HTTP ${status}${code ? ` ${code}` : ''})${hint ? `: ${hint}` : ''} on ${label}.`,
    message ? message.slice(0, MAX_VENDOR_MESSAGE) : undefined,
    Number.isFinite(retryAfter) ? `Retry after ${retryAfter}s.` : undefined,
    requestId ? `(request_id: ${requestId})` : undefined,
  ];
  return new SmileBackApiError(parts.filter(Boolean).join(' '), status, requestId, code);
}

/** Reads a response body as text, cancelling the stream as soon as it exceeds maxBytes. */
async function readBoundedText(res: Response, maxBytes: number): Promise<string> {
  const tooLarge = () =>
    new SmileBackApiError(`SmileBack response exceeded ${maxBytes} bytes; narrow the query with limit or a later modified_since/created_since.`);
  const declared = Number.parseInt(res.headers.get('content-length') ?? '', 10);
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => undefined);
    throw tooLarge();
  }
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}
