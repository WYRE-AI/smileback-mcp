import { ArgumentError } from './types.js';

const MAX_SEGMENT = 256;

/**
 * Returns one URL path segment, percent-encoded. SmileBack IDs are integers,
 * so a non-negative integer is accepted as well as a string. Rejects anything
 * that could change which endpoint is hit: empty, `.`, `..`, `/` or `\`,
 * percent-encoded separators or dots, and control characters. The URL is
 * also checked against the expected path after it is built (client.ts).
 */
export function pathSegment(value: unknown, key: string): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value);
  if (typeof value !== 'string') throw new ArgumentError(`"${key}" is required and must be an ID (string or non-negative integer).`);
  const s = value.trim();
  if (
    s.length === 0 ||
    s.length > MAX_SEGMENT ||
    s === '.' ||
    s === '..' ||
    /[/\\]/.test(s) ||
    /%(2f|5c|2e)/i.test(s) ||
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001f\u007f]/.test(s)
  ) {
    throw new ArgumentError(`Invalid "${key}": must be a single ID (1-${MAX_SEGMENT} characters) without ".", "..", "/", or "\\".`);
  }
  return encodeURIComponent(s);
}
