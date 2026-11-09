import { DEFAULT_REGION, REGION_ORIGINS, REQUIRED_FIELDS } from './config.js';
import { CredentialError, type Region, type SmileBackCredentials } from './types.js';

const VISIBLE_ASCII = /^[\x21-\x7e]+$/;
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;
const MAX_LENGTH = 1024;

const LABELS: Record<(typeof REQUIRED_FIELDS)[number], string> = {
  clientId: 'SmileBack API Client ID',
  clientSecret: 'SmileBack API Client Secret',
  username: 'SmileBack username',
  password: 'SmileBack password',
};

export type RawCredentials = Partial<Record<keyof SmileBackCredentials, string | undefined>>;

/** Unset or blank is us; otherwise exactly us or eu (case-insensitive). The value is never echoed. */
export function parseRegion(raw: string | undefined): Region {
  const value = (raw ?? '').trim().toLowerCase();
  if (!value) return DEFAULT_REGION;
  if (!Object.hasOwn(REGION_ORIGINS, value)) throw new CredentialError('The SmileBack region must be "us" or "eu".');
  return value as Region;
}

/**
 * Validates and trims a credential set before it is used for anything.
 * Every value must be free of control characters (nothing can inject header
 * lines or form fields), the Client ID, Client Secret and username must be
 * visible ASCII, and the Client ID must not contain ":" because it is joined
 * with the secret for HTTP Basic auth. The password may contain spaces; it
 * only ever travels form-encoded in the token request body. Error messages
 * name the field and never include its value.
 */
export function validateCredentials(raw: RawCredentials): SmileBackCredentials {
  const values = Object.fromEntries(REQUIRED_FIELDS.map((f) => [f, (raw[f] ?? '').trim()])) as Record<(typeof REQUIRED_FIELDS)[number], string>;
  for (const field of REQUIRED_FIELDS) {
    const value = values[field];
    if (!value) throw new CredentialError(`The ${LABELS[field]} is empty.`);
    if (value.length > MAX_LENGTH) throw new CredentialError(`The ${LABELS[field]} is too long.`);
    if (CONTROL.test(value)) throw new CredentialError(`The ${LABELS[field]} contains invalid characters.`);
  }
  if (!VISIBLE_ASCII.test(values.clientId) || values.clientId.includes(':')) {
    throw new CredentialError(`The ${LABELS.clientId} contains invalid characters.`);
  }
  if (!VISIBLE_ASCII.test(values.clientSecret)) throw new CredentialError(`The ${LABELS.clientSecret} contains invalid characters.`);
  if (!VISIBLE_ASCII.test(values.username)) throw new CredentialError(`The ${LABELS.username} must be the API user's email address.`);
  return { ...values, region: parseRegion(raw.region) };
}
