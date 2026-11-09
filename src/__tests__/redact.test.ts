import { describe, expect, it } from 'vitest';
import { maxUpstreamBytes } from '../config.js';
import { redactText, redactValue, REDACTED, renderSafe } from '../redact.js';
import { FAKE_ACCESS_TOKEN, FAKE_PASSWORD } from './helpers.js';

describe('redaction', () => {
  it('removes known secrets and bearer/basic/JWT-shaped values', () => {
    expect(redactText(`a ${FAKE_PASSWORD} b`, [FAKE_PASSWORD])).toBe(`a ${REDACTED} b`);
    expect(redactText('Authorization: Bearer abc.def-ghi')).toBe(`Authorization: ${REDACTED}`);
    expect(redactText('Authorization: Basic c2ItY2xpZW50OnNlY3JldA==')).toBe(`Authorization: ${REDACTED}`);
    expect(redactText(`t=${FAKE_ACCESS_TOKEN}`, [FAKE_ACCESS_TOKEN])).toBe(`t=${REDACTED}`);
  });

  it('keeps SmileBack data fields (review, NPS, contacts are data, not credentials)', () => {
    const body = {
      id: 101,
      rating: 'positive',
      has_marketing_permission: true,
      contact: { id: 'C-1', name: 'Pat', email: 'pat@example.com' },
      company: { id: 'CO-1', name: 'Example Co', territory_remote_id: 'T-9' },
      contact_remote_id: 'R-1',
      permalink: 'https://app.smileback.io/r/abc',
    };
    expect(JSON.parse(renderSafe(body, 10_000))).toEqual(body);
  });

  it('redacts string values under credential-named keys', () => {
    expect(
      redactValue({ access_token: 'a', refresh_token: 'r', client_secret: 'c', authorization: 'Bearer y', nested: [{ password: 'p' }] }),
    ).toEqual({ access_token: REDACTED, refresh_token: REDACTED, client_secret: REDACTED, authorization: REDACTED, nested: [{ password: REDACTED }] });
  });

  it('serializes tool output compactly', () => {
    expect(renderSafe({ count: 1, results: [{ id: 1 }] }, 10_000)).toBe('{"count":1,"results":[{"id":1}]}');
  });

  it('caps upstream bodies at 4 MiB by default', () => {
    delete process.env.SMILEBACK_MAX_UPSTREAM_BYTES;
    expect(maxUpstreamBytes()).toBe(4 * 1024 * 1024);
  });

  it('redacts before truncating so a secret cannot survive as a prefix', () => {
    const out = renderSafe(`${'x'.repeat(10)}${FAKE_PASSWORD}`, 30, [FAKE_PASSWORD]);
    expect(out).not.toContain(FAKE_PASSWORD.slice(0, 12));
  });
});
