import { describe, expect, it } from 'vitest';
import { maxUpstreamBytes } from '../config.js';
import { redactText, redactValue, REDACTED, renderSafe } from '../redact.js';
import { FAKE_ACCESS_TOKEN, FAKE_PASSWORD, JWT_SEGMENTS, JWT_SHAPED_TOKEN } from './helpers.js';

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

describe('JWT redaction', () => {
  const JWT = JWT_SHAPED_TOKEN;
  const expectNoJwtPart = (out: string) => {
    for (const segment of JWT_SEGMENTS) expect(out).not.toContain(segment);
  };

  it('redacts a JWT-shaped value and keeps the text around it', () => {
    expect(redactText(`token ${JWT} end`)).toBe(`token ${REDACTED} end`);
    expect(redactText(`v1.${JWT}.tail`)).toBe(`v1.${REDACTED}.tail`);
    expect(redactText(`a ${JWT} b ${JWT}`)).toBe(`a ${REDACTED} b ${REDACTED}`);
  });

  it('redacts a JWT glued to the text or token before it', () => {
    expect(redactText(`id=abc${JWT}`)).toBe(`id=abc${REDACTED}`);
    expect(redactText(`-${JWT}`)).toBe(`-${REDACTED}`);
  });

  it('fully redacts back-to-back JWTs, glued or dot-chained', () => {
    for (const text of [`${JWT}${JWT}`, `${JWT}${JWT}${JWT}`, `${JWT}.${JWT}`, `x${JWT}-${JWT}`, Array(1_000).fill(JWT).join('.')]) {
      expectNoJwtPart(redactText(text));
    }
    // A JWT whose header is glued onto a preceding JWT-shaped near-miss is still caught.
    expectNoJwtPart(redactText(`eyJaaaaaaaa.bbbbbbbb.${JWT}`));
    expectNoJwtPart(redactText(`eyJaaaaaaaa.${JWT}`));
  });

  it('leaves ordinary text, IDs and dotted names untouched', () => {
    const text =
      'Q3 report.final.xlsx v1.2.3 pat@example.com https://app.smileback.io/r/abc CO-1 T-9 ' +
      'eyJ alone, eyJshort.abcdefghij.abcdefghij, abcdefghij.abcdefghij.abcdefghij, eyJabcdefgh.abcdefghij.short';
    expect(redactText(text)).toBe(text);
  });

  // Review comments and contact names are customer-controlled text. Redaction must stay linear so one
  // hostile field cannot stall the shared sidecar's event loop: each case runs at about 1M and 4M
  // characters, must finish the 4M run well inside 500 ms, and must scale roughly linearly.
  describe('runs in linear time on hostile input', () => {
    const M = 1_000_000;
    const fill = (unit: string, n: number) => unit.repeat(Math.ceil(n / unit.length)).slice(0, n);
    const bestOf3 = (fn: () => void) => {
      let best = Infinity;
      for (let i = 0; i < 3; i++) {
        const started = performance.now();
        fn();
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    const expectLinear = (run: (n: number) => void) => {
      const t1 = bestOf3(() => run(M));
      const t4 = bestOf3(() => run(4 * M));
      expect(t4).toBeLessThan(500);
      // Floor the 1M time so sub-millisecond runs do not turn timer noise into a ratio.
      expect(t4 / Math.max(t1, 10)).toBeLessThan(8);
    };

    it.each([
      ['"-eyJ" repeated', '-eyJ'],
      ['"eyJ" repeated', 'eyJ'],
      ['dotted JWT near-misses', 'eyJabcdefgh.abc.'],
      ['Bearer near-misses', 'Bearer '],
      ['Basic near-misses', 'Basic abc '],
      ['known-secret near-misses', FAKE_PASSWORD.slice(0, -1)],
      ['plain text', 'plain text '],
    ])('redactText: %s', (_why, unit) => {
      expectLinear((n) => redactText(fill(unit, n), [FAKE_PASSWORD]));
    });

    it('redactText: chained JWT-shaped tokens', () => {
      const chained = (n: number) => Array(Math.ceil(n / (JWT.length + 1))).fill(JWT).join('.');
      expect(redactText(chained(M))).toBe(REDACTED);
      expectLinear((n) => redactText(chained(n)));
    });

    it('redactText: back-to-back glued JWT-shaped tokens', () => {
      expectLinear((n) => redactText(JWT.repeat(Math.ceil(n / JWT.length))));
    });

    it('renderSafe: a 200-item page with hostile comments', () => {
      const page = (n: number) => ({
        count: 200,
        next: 'https://app.smileback.io/api/v3/reviews/?limit=200&offset=200',
        previous: null,
        results: Array.from({ length: 200 }, (_, i) => ({ id: i, comment: `-eyJ ${JWT} `.repeat(Math.floor(n / 200 / (JWT.length + 6))) })),
      });
      const small = page(M);
      const large = page(4 * M);
      const out = renderSafe(large, 40_000);
      expect(out.length).toBeLessThanOrEqual(40_000);
      expect(JSON.parse(out)).toMatchObject({ count: 200, truncated: true, total_items_in_page: 200 });
      expectNoJwtPart(out);
      expectLinear((n) => renderSafe(n === M ? small : large, 40_000));
    });
  });
});
