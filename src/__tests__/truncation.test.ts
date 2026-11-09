import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderSafe } from '../redact.js';
import { getDefaultToolset } from '../tools/index.js';
import {
  always,
  clearEnvCredentials,
  FAKE_PASSWORD,
  JWT_SHAPED_TOKEN,
  jsonResponse,
  mockSmileBack,
  setEnvCredentials,
  textOf,
  US_ORIGIN,
} from './helpers.js';

const CAP = 2_000;

function review(i: number) {
  return { id: i, rating: 'positive', comment: `Great service number ${i}`, company: { id: `CO-${i % 7}`, name: `Company ${i % 7}` }, status: 'open' };
}

/** DRF pages put `results` last, so cutting the text from the end would keep the cursors but break the JSON. */
function drfPage(n: number) {
  return { count: 1000, next: `${US_ORIGIN}/api/v3/reviews/?limit=${n}&offset=${n}`, previous: null, results: Array.from({ length: n }, (_, i) => review(i)) };
}

describe('truncation keeps pagination intact', () => {
  it('shrinks results on a limit/offset page and keeps count/next/previous', () => {
    const body = drfPage(200);
    const out = renderSafe(body, CAP);
    expect(out.length).toBeLessThanOrEqual(CAP);
    const parsed = JSON.parse(out);
    expect(parsed).toMatchObject({ count: 1000, next: body.next, previous: null, truncated: true, total_items_in_page: 200 });
    expect(parsed.returned_items).toBeGreaterThan(0);
    expect(parsed.returned_items).toBeLessThan(200);
    expect(parsed.results).toEqual(body.results.slice(0, parsed.returned_items));
    expect(parsed.truncation_hint).toMatch(/limit/);
  });

  it('fits as many items as the cap allows (one more would not fit)', () => {
    const body = drfPage(200);
    const parsed = JSON.parse(renderSafe(body, CAP));
    const oneMore = { ...parsed, results: body.results.slice(0, parsed.returned_items + 1), returned_items: parsed.returned_items + 1 };
    expect(JSON.stringify(oneMore).length).toBeGreaterThan(CAP);
  });

  it('shrinks an unpaginated top-level list into a results object', () => {
    const contacts = Array.from({ length: 300 }, (_, i) => ({ id: `C-${i}`, name: `Contact ${i}`, email: `c${i}@example.com` }));
    const parsed = JSON.parse(renderSafe(contacts, CAP));
    expect(parsed).toMatchObject({ truncated: true, total_items_in_page: 300 });
    expect(parsed.results).toEqual(contacts.slice(0, parsed.returned_items));
  });

  it('leaves output under the cap unchanged', () => {
    const body = drfPage(3);
    expect(renderSafe(body, CAP)).toBe(JSON.stringify(body));
    expect(renderSafe([1, 2, 3], CAP)).toBe('[1,2,3]');
  });

  it('redacts before measuring, so secrets in items never reach the output', () => {
    const body = { count: 100, next: null, previous: null, results: Array.from({ length: 100 }, (_, i) => ({ id: i, comment: `leaked ${FAKE_PASSWORD}` })) };
    const out = renderSafe(body, CAP, [FAKE_PASSWORD]);
    expect(out).not.toContain(FAKE_PASSWORD);
    expect(JSON.parse(out)).toMatchObject({ count: 100, truncated: true });
  });

  it('cuts a single oversized item as marked text instead of returning an empty page, keeping the cursors', () => {
    const next = `${US_ORIGIN}/api/v3/reviews/?limit=2&offset=2`;
    const huge = { id: 1, comment: `${FAKE_PASSWORD} ${JWT_SHAPED_TOKEN} ${'x'.repeat(CAP * 2)}` };
    const out = renderSafe({ count: 40, next, previous: null, results: [huge, review(2)] }, CAP, [FAKE_PASSWORD]);
    expect(out.length).toBeLessThanOrEqual(CAP);
    const parsed = JSON.parse(out);
    expect(parsed).toMatchObject({ count: 40, next, previous: null, truncated: true, returned_items: 0, total_items_in_page: 2, results: [] });
    expect(parsed.first_item_truncated).toMatch(/^\{"id":1,"comment":"\[REDACTED\] \[REDACTED\] x+$/);
    expect(parsed.truncation_hint).toMatch(/first item alone/);
    expect(parsed.truncation_hint).not.toMatch(/at most 1\b/);
    expect(out).not.toContain(FAKE_PASSWORD);
    expect(out).not.toContain(JWT_SHAPED_TOKEN);
  });

  it('string-truncates responses with no results array', () => {
    const out = renderSafe({ id: 1, comment: 'x'.repeat(CAP * 2) }, CAP);
    expect(out).toMatch(/\[truncated: \d+ more characters omitted/);
  });
});

describe('truncation through a tool call', () => {
  beforeEach(() => {
    setEnvCredentials();
    process.env.SMILEBACK_MAX_RESPONSE_CHARS = String(CAP);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    clearEnvCredentials();
    delete process.env.SMILEBACK_MAX_RESPONSE_CHARS;
  });

  it('a large reviews page still returns count and next the model can page with', async () => {
    mockSmileBack([always(() => jsonResponse(drfPage(100)))]);
    const res = await getDefaultToolset().dispatch('smileback_reviews_list', { limit: 100 });
    expect(res.isError).toBeFalsy();
    expect(JSON.parse(textOf(res))).toMatchObject({ count: 1000, next: `${US_ORIGIN}/api/v3/reviews/?limit=100&offset=100`, truncated: true, total_items_in_page: 100 });
  });
});
