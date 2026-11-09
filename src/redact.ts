/**
 * Output hygiene for anything returned to the model or written to logs.
 * Order matters: redact first, then truncate, so a secret straddling the
 * truncation boundary can never survive as a partial prefix.
 *
 * SmileBack responses are customer data (names, emails, comments, remote
 * IDs) and are returned as is. Key-name redaction is limited to exact
 * credential names; the credentials in use (client ID and secret, password,
 * access token) are caught by exact match, and any bearer/basic/JWT-shaped
 * value by shape.
 *
 * Every pass is linear in the text length: review comments and contact names
 * are customer-controlled, so one hostile field must not stall the event loop.
 */

export const REDACTED = '[REDACTED]';

/** Normalized (lower-case, no `_`/`-`) key names whose string values are credentials. */
const SENSITIVE_KEYS = new Set([
  'accesstoken',
  'refreshtoken',
  'clientsecret',
  'password',
  'secret',
  'authorization',
  'xsmilebackclientsecret',
  'xsmilebackpassword',
]);

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''));
}

/** Recursively replaces string values under credential-named keys. Returns a new value; the input is not mutated. */
export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 64) return REDACTED;
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) && typeof v === 'string' && v.length > 0 ? REDACTED : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

const DOT = 0x2e;

/** Base64url characters plus ".": [A-Za-z0-9_.-]. */
function isTokenChar(c: number): boolean {
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x41 && c <= 0x5a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2d || c === DOT;
}

/** Index of the first "eyJ" inside text[from, to), or -1. Never looks past `to`. */
function findEyJ(text: string, from: number, to: number): number {
  for (let i = from; i + 3 <= to; i++) {
    if (text.charCodeAt(i) === 0x65 && text.charCodeAt(i + 1) === 0x79 && text.charCodeAt(i + 2) === 0x4a) return i;
  }
  return -1;
}

/**
 * Redacts JWT-shaped values: three consecutive dot-separated segments of
 * [A-Za-z0-9_-], each at least 8 characters, the first counted from an "eyJ".
 * No word boundary is needed, so a token glued to other text still matches;
 * the text before its "eyJ" is kept.
 *
 * Every segment is tried as a start, not only the first of a run, and
 * overlapping matches merge. So a JWT glued onto the end of another one (or
 * onto a JWT-shaped near-miss) is fully redacted rather than leaving its
 * payload and signature behind. The cost is that a dotted segment of 8+
 * characters glued straight after a JWT is redacted with it.
 *
 * O(n): each maximal run of [A-Za-z0-9_.-] is scanned once to record its
 * segment bounds, each segment is searched for "eyJ" at most once and only
 * within itself, and untouched text is copied in slices between redactions.
 * The regex this replaces, \beyJ[...]{8,}\.[...]{8,}\.[...]{8,}\b, retried
 * from every "eyJ" of a long run, which is quadratic (64K chars of "-eyJ"
 * took 1.2 s).
 */
function redactJwts(text: string): string {
  const out: string[] = [];
  let copied = 0; // text[0, copied) is already in `out`; the last redaction ended here
  let i = 0;
  while (i < text.length) {
    if (!isTokenChar(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const starts: number[] = [];
    const ends: number[] = [];
    let start = i;
    for (; i < text.length && isTokenChar(text.charCodeAt(i)); i++) {
      if (text.charCodeAt(i) === DOT) {
        starts.push(start);
        ends.push(i);
        start = i + 1;
      }
    }
    starts.push(start);
    ends.push(i);
    for (let k = 0; k + 2 < starts.length; k++) {
      if (ends[k + 1] - starts[k + 1] < 8 || ends[k + 2] - starts[k + 2] < 8) continue;
      const at = findEyJ(text, starts[k], ends[k]);
      if (at < 0 || ends[k] - at < 11) continue;
      // A start inside the previous redaction extends it; otherwise copy the gap and open a new one.
      if (at >= copied) out.push(text.slice(copied, at), REDACTED);
      copied = ends[k + 2];
    }
  }
  out.push(text.slice(copied));
  return out.join('');
}

/**
 * Credential headers echoed in text. Linear: each is anchored on a literal
 * word, and the character class after the whitespace cannot match whitespace
 * or the trailing "=", so nothing is retried more than once.
 */
const TEXT_PATTERNS: RegExp[] = [/\bBearer\s+[A-Za-z0-9._~+/-]+=*/gi, /\bBasic\s+[A-Za-z0-9+/]{8,}={0,2}/g];

/** Pattern-based redaction plus exact removal of any secrets known for this request. */
export function redactText(text: string, knownSecrets: readonly (string | undefined)[] = []): string {
  let out = text;
  for (const secret of knownSecrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join(REDACTED);
  }
  for (const pattern of TEXT_PATTERNS) out = out.replace(pattern, REDACTED);
  return redactJwts(out);
}

export function truncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n[truncated: ${omitted} more characters omitted. Narrow the query with limit or a later modified_since/created_since.]`;
}

type Page = Record<string, unknown> & { results: unknown[] };

/**
 * A list response as a page: a DRF limit/offset page ({count, next,
 * previous, results}) as is, or an unpaginated top-level array as
 * {results}.
 */
function asPage(value: unknown): Page | undefined {
  if (Array.isArray(value)) return { results: value };
  if (value && typeof value === 'object' && Array.isArray((value as Page).results)) return value as Page;
  return undefined;
}

/** Largest prefix of `text` whose JSON string body (escapes included) fits in `budget` characters. */
function jsonPrefix(text: string, budget: number): string {
  let lo = 0;
  let hi = Math.min(text.length, budget);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (JSON.stringify(text.slice(0, mid)).length - 2 <= budget) lo = mid;
    else hi = mid - 1;
  }
  return text.slice(0, lo);
}

/**
 * Fits a list under the cap by dropping `results` items from the end while
 * keeping every other top-level field (count, next, previous), so the model
 * can still page. When not even the first item fits, it is cut as text into
 * `first_item_truncated` instead of returning an empty page. Returns
 * undefined when not even that fits.
 *
 * The other fields and each item are serialized and redacted once, up front;
 * the searches then only join already-redacted slices. Redacting the pieces
 * separately matches redacting the whole text: they are joined by JSON
 * punctuation outside any string, which no redaction pattern crosses.
 * `results` is written last.
 */
function shrinkPage(page: Page, maxChars: number, redact: (s: string) => string): string | undefined {
  const total = page.results.length;
  const fields = redact(JSON.stringify({ ...page, results: undefined })).slice(1, -1);
  const items = page.results.map((v) => redact(JSON.stringify(v) ?? 'null'));
  const assemble = (n: number, meta: Record<string, unknown>) =>
    `{${fields ? `${fields},` : ''}${JSON.stringify({ truncated: true, returned_items: n, total_items_in_page: total, ...meta }).slice(1, -1)},"results":[${items.slice(0, n).join(',')}]}`;
  const build = (n: number) =>
    assemble(n, {
      truncation_hint:
        `Only the first ${n} of ${total} items fit in the response. Paging on with next/offset skips the rest: ` +
        `to see them, repeat this request with a smaller limit (at most ${n}) where the tool has one, or a narrower modified_since/created_since.`,
    });

  if (total > 0 && build(1).length <= maxChars) {
    // Output length only grows with n, so binary-search the largest n that fits.
    let lo = 1;
    let hi = total - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (build(mid).length <= maxChars) lo = mid;
      else hi = mid - 1;
    }
    return build(lo);
  }
  if (total === 0) return undefined;

  const first = items[0];
  const cut = (prefix: string) =>
    assemble(0, {
      truncation_hint:
        `The first item alone (${first.length} characters) exceeds the ${maxChars}-character response cap, so results is empty and ` +
        'first_item_truncated holds only the start of its JSON. Paging on with next/offset skips this item: fetch it by ID with the matching get tool where one exists.',
      first_item_truncated: prefix,
    });
  const budget = maxChars - cut('').length;
  return budget > 0 ? cut(jsonPrefix(first, budget)) : undefined;
}

/**
 * Serializes, redacts, then fits the cap. The single exit path for tool
 * output. Length is measured on the redacted text. An oversized list is
 * shrunk structurally (pagination fields kept); anything else is cut as text.
 */
export function renderSafe(value: unknown, maxChars: number, knownSecrets: readonly (string | undefined)[] = []): string {
  const redact = (text: string) => redactText(text, knownSecrets);
  if (typeof value === 'string') return truncate(redact(value), maxChars);
  const redacted = redactValue(value);
  const text = redact(JSON.stringify(redacted) ?? 'null');
  if (text.length <= maxChars) return text;
  const page = asPage(redacted);
  return (page && shrinkPage(page, maxChars, redact)) || truncate(text, maxChars);
}
