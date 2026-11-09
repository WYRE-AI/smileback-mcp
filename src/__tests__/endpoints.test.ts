import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDefaultToolset } from '../tools/index.js';
import { always, clearEnvCredentials, jsonResponse, mockSmileBack, page, setEnvCredentials, textOf, US_ORIGIN } from './helpers.js';

/**
 * One row per endpoint in the SmileBack Data Replication API v3 spec
 * (https://app.smileback.io/api/docs/?format=openapi, 12 GET paths): the
 * tool, the arguments a model sends, and the exact upstream request. Query
 * pairs are compared in send order.
 */
type Row = { tool: string; args: Record<string, unknown>; path: string; query: Array<[string, string]> };

const T0 = '2026-11-01T00:00:00Z';

const ROWS: Row[] = [
  {
    tool: 'smileback_reviews_list',
    args: { modified_since: T0, include_unrated: true, limit: 25, offset: 50 },
    path: '/api/v3/reviews/',
    query: [['modified_since', T0], ['include_unrated', 'true'], ['limit', '25'], ['offset', '50']],
  },
  { tool: 'smileback_reviews_list_recent', args: { limit: 10, offset: 0 }, path: '/api/v3/reviews/recent/', query: [['limit', '10'], ['offset', '0']] },
  { tool: 'smileback_reviews_get', args: { review_id: '101' }, path: '/api/v3/reviews/101/', query: [] },
  {
    tool: 'smileback_nps_responses_list',
    args: { created_since: T0, campaign_name: 'Q4 NPS', score_gt: 6, score_lt: 9, limit: 5, offset: 5 },
    path: '/api/v3/nps-responses/',
    query: [['created_since', T0], ['campaign_name', 'Q4 NPS'], ['score_gt', '6'], ['score_lt', '9'], ['limit', '5'], ['offset', '5']],
  },
  { tool: 'smileback_nps_responses_get', args: { response_id: '77' }, path: '/api/v3/nps-responses/77/', query: [] },
  { tool: 'smileback_nps_campaigns_list', args: {}, path: '/api/v3/nps-campaigns/', query: [] },
  { tool: 'smileback_csat_companies_list', args: {}, path: '/api/v3/csat-companies/', query: [] },
  { tool: 'smileback_csat_contacts_list', args: {}, path: '/api/v3/csat-contacts/', query: [] },
  { tool: 'smileback_csat_agents_list', args: {}, path: '/api/v3/csat-agents/', query: [] },
  { tool: 'smileback_csat_boards_list', args: {}, path: '/api/v3/csat-boards/', query: [] },
  { tool: 'smileback_project_surveys_list', args: {}, path: '/api/v3/prj-surveys/', query: [] },
  { tool: 'smileback_project_responses_list', args: { created_since: '2026-10-01' }, path: '/api/v3/prj-responses/', query: [['created_since', '2026-10-01']] },
];

const PAGING = ['limit', 'offset'];

/** Tool argument names per spec endpoint (path `{id}` is named per resource). */
const SPEC_PARAMS: Record<string, string[]> = {
  smileback_reviews_list: ['modified_since', 'include_unrated', ...PAGING],
  smileback_reviews_list_recent: PAGING,
  smileback_reviews_get: ['review_id'],
  smileback_nps_responses_list: ['created_since', 'campaign_name', 'score_gt', 'score_lt', 'score_exact', ...PAGING],
  smileback_nps_responses_get: ['response_id'],
  smileback_nps_campaigns_list: [],
  smileback_csat_companies_list: [],
  smileback_csat_contacts_list: [],
  smileback_csat_agents_list: [],
  smileback_csat_boards_list: [],
  smileback_project_surveys_list: [],
  smileback_project_responses_list: ['created_since'],
};

beforeEach(() => setEnvCredentials());
afterEach(() => {
  vi.unstubAllGlobals();
  clearEnvCredentials();
});

describe('endpoint mapping (all 12 spec endpoints)', () => {
  it('covers exactly the 12 exposed tools', () => {
    expect(ROWS.map((r) => r.tool).sort()).toEqual(getDefaultToolset().tools.map((t) => t.name).sort());
  });

  it.each(ROWS)('$tool -> GET $path', async (row) => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse(page([])))]);
    const res = await getDefaultToolset().dispatch(row.tool, row.args);
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(apiCalls()).toHaveLength(1);
    const [call] = apiCalls();
    expect(call.method).toBe('GET');
    expect(call.url.origin).toBe(US_ORIGIN);
    expect(call.url.pathname).toBe(row.path);
    expect([...call.url.searchParams.entries()]).toEqual(row.query);
  });

  it('every tool declares exactly the spec parameters (nothing invented, nothing missing)', () => {
    const declared = Object.fromEntries(getDefaultToolset().tools.map((t) => [t.name, Object.keys(t.inputSchema.properties ?? {}).sort()]));
    const sortedSpec = Object.fromEntries(Object.entries(SPEC_PARAMS).map(([name, params]) => [name, [...params].sort()]));
    expect(declared).toEqual(sortedSpec);
  });

  it('marks only the path IDs as required', () => {
    const required = Object.fromEntries(
      getDefaultToolset()
        .tools.filter((t) => (t.inputSchema.required ?? []).length > 0)
        .map((t) => [t.name, [...(t.inputSchema.required ?? [])]]),
    );
    expect(required).toEqual({ smileback_reviews_get: ['review_id'], smileback_nps_responses_get: ['response_id'] });
  });

  it('declares no array parameters (SmileBack documents none, so bracket-array encoding never applies)', () => {
    for (const tool of getDefaultToolset().tools) {
      for (const [key, schema] of Object.entries(tool.inputSchema.properties ?? {})) {
        expect((schema as { type?: string }).type, `${tool.name}.${key}`).not.toBe('array');
      }
    }
  });
});

describe('path parameters', () => {
  it.each(['', '   ', '.', '..', 'a/b', '../csat-contacts', 'a\\b', '%2e%2e', 'x%2Fy', '%5c', 'bad\nid', -1, 1.5])(
    'rejects %j without calling upstream (not even the token endpoint)',
    async (value) => {
      const { calls } = mockSmileBack([always(() => jsonResponse({}))]);
      const res = await getDefaultToolset().dispatch('smileback_reviews_get', { review_id: value });
      expect(res.isError).toBe(true);
      expect(textOf(res)).toMatch(/review_id/);
      expect(calls).toHaveLength(0);
    },
  );

  it('accepts a numeric ID (SmileBack IDs are integers)', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse({ id: 77 }))]);
    const res = await getDefaultToolset().dispatch('smileback_nps_responses_get', { response_id: 77 });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(apiCalls()[0].url.pathname).toBe('/api/v3/nps-responses/77/');
  });

  it('percent-encodes reserved characters so they stay inside one segment', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse({ id: 1 }))]);
    const res = await getDefaultToolset().dispatch('smileback_reviews_get', { review_id: 'r 1?x=1#frag&y' });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(apiCalls()[0].url.pathname).toBe('/api/v3/reviews/r%201%3Fx%3D1%23frag%26y/');
    expect(apiCalls()[0].url.search).toBe('');
  });
});

describe('arguments', () => {
  it('sends limit=50 by default on paginated lists and caps limit at 100', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse(page([])))]);
    const ts = getDefaultToolset();
    await ts.dispatch('smileback_reviews_list', {});
    await ts.dispatch('smileback_reviews_list_recent', { limit: 999_999 });
    await ts.dispatch('smileback_nps_responses_list', { limit: 100 });
    expect(apiCalls().map((c) => c.url.searchParams.get('limit'))).toEqual(['50', '100', '100']);
  });

  it('include_unrated=false is omitted (SmileBack only documents opting in)', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse(page([])))]);
    await getDefaultToolset().dispatch('smileback_reviews_list', { include_unrated: false });
    expect(apiCalls()[0].url.searchParams.has('include_unrated')).toBe(false);
  });

  it('NPS scores are 0-10 and sent as integers', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse(page([])))]);
    await getDefaultToolset().dispatch('smileback_nps_responses_list', { score_exact: 0 });
    await getDefaultToolset().dispatch('smileback_nps_responses_list', { score_exact: '10' });
    expect(apiCalls().map((c) => c.url.searchParams.get('score_exact'))).toEqual(['0', '10']);
  });

  it.each(['2026-11-01', '2026-11-01T00:00:00Z', '2026-11-01T00:00:00.123+02:00', '2026-11-01T08:30'])('accepts ISO date/time %j', async (value) => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse(page([])))]);
    const res = await getDefaultToolset().dispatch('smileback_reviews_list', { modified_since: value });
    expect(res.isError, textOf(res)).toBeFalsy();
    expect(apiCalls()[0].url.searchParams.get('modified_since')).toBe(value);
  });

  it('rejects out-of-range and malformed values before calling upstream', async () => {
    const { calls } = mockSmileBack([always(() => jsonResponse({}))]);
    const ts = getDefaultToolset();
    for (const [tool, args] of [
      ['smileback_nps_responses_list', { score_gt: 11 }],
      ['smileback_nps_responses_list', { score_lt: -1 }],
      ['smileback_nps_responses_list', { score_exact: 7.5 }],
      ['smileback_nps_responses_list', { campaign_name: '' }],
      ['smileback_reviews_list', { modified_since: 'yesterday' }],
      ['smileback_reviews_list', { modified_since: '2026-11-01; DROP' }],
      ['smileback_reviews_list', { include_unrated: 'yes' }],
      ['smileback_reviews_list', { limit: 0 }],
      ['smileback_reviews_list', { limit: 'ten' }],
      ['smileback_reviews_list', { offset: -1 }],
      ['smileback_project_responses_list', { created_since: 'last week' }],
      ['smileback_reviews_get', {}],
    ] as const) {
      const res = await ts.dispatch(tool, args);
      expect(res.isError, `${tool} ${JSON.stringify(args)}`).toBe(true);
    }
    expect(calls).toHaveLength(0);
  });

  it('drops undeclared arguments', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse({ id: 101 }))]);
    await getDefaultToolset().dispatch('smileback_reviews_get', { review_id: '101', path: '/api/v3/csat-contacts/', region: 'eu', baseUrl: 'https://evil.example.net' });
    expect(apiCalls()[0].url.href).toBe(`${US_ORIGIN}/api/v3/reviews/101/`);
  });
});

describe('pagination passthrough (limit/offset)', () => {
  it('returns count/next/previous exactly as the vendor sent them', async () => {
    const body = {
      count: 120,
      next: `${US_ORIGIN}/api/v3/reviews/?limit=2&offset=4`,
      previous: `${US_ORIGIN}/api/v3/reviews/?limit=2&offset=0`,
      results: [{ id: 1 }, { id: 2 }],
    };
    mockSmileBack([always(() => jsonResponse(body))]);
    const res = await getDefaultToolset().dispatch('smileback_reviews_list', { limit: 2, offset: 2 });
    expect(JSON.parse(textOf(res))).toEqual(body);
  });

  it('passes offset through unchanged for the next page', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse(page([])))]);
    await getDefaultToolset().dispatch('smileback_nps_responses_list', { limit: 2, offset: 4 });
    expect(apiCalls()[0].url.searchParams.get('offset')).toBe('4');
  });

  it('does not auto-page', async () => {
    const { apiCalls } = mockSmileBack([always(() => jsonResponse({ count: 500, next: `${US_ORIGIN}/api/v3/reviews/?limit=50&offset=50`, previous: null, results: [] }))]);
    await getDefaultToolset().dispatch('smileback_reviews_list', {});
    expect(apiCalls()).toHaveLength(1);
  });
});
