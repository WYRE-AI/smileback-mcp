/** SmileBack hosting region. Each maps to one fixed origin (config.ts); no other host is ever called. */
export type Region = 'us' | 'eu';

/**
 * One SmileBack account credential. The API client (Client ID and Secret from
 * Account > API Credentials) and the SmileBack user it signs in as (email and
 * native SmileBack password) are used together for the OAuth2 password grant.
 */
export interface SmileBackCredentials {
  clientId: string;
  clientSecret: string;
  username: string;
  password: string;
  region: Region;
}

/** Caller-supplied arguments failed validation. Never reaches SmileBack. */
export class ArgumentError extends Error {}

/** Credentials are missing or malformed. Messages name the field, never its value. */
export class CredentialError extends Error {}

/** Any non-2xx, redirect, oversized, malformed, or unreachable upstream response (token endpoint included). */
export class SmileBackApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly requestId?: string,
    /** OAuth error code from the token endpoint, e.g. invalid_grant. */
    readonly code?: string,
  ) {
    super(message);
  }
}
