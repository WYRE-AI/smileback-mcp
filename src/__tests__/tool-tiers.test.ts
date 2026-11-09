import { describe, expect, it } from 'vitest';
import { DEFAULT_TIERS, narrowTiers, parseToolTiers } from '../config.js';
import { ALL_TOOL_DEFS, buildToolset, pickDeclaredArgs } from '../tools/index.js';
import { textOf } from './helpers.js';

describe('tool tiers', () => {
  it('exposes exactly 12 tools, all read tier, all read-only annotated', () => {
    expect(ALL_TOOL_DEFS).toHaveLength(12);
    for (const d of ALL_TOOL_DEFS) {
      expect(d.tier, d.tool.name).toBe('read');
      expect(d.tool.annotations, d.tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false, idempotentHint: true });
    }
  });

  it('names are unique and follow smileback_<area>_<action>', () => {
    const names = ALL_TOOL_DEFS.map((d) => d.tool.name);
    expect(new Set(names).size).toBe(names.length);
    for (const n of names) expect(n).toMatch(/^smileback_[a-z]+(_[a-z]+)*_(list|get|list_recent)$/);
  });

  it('defaults to read', () => {
    expect([...DEFAULT_TIERS]).toEqual(['read']);
    expect([...parseToolTiers(undefined)]).toEqual(['read']);
    expect([...parseToolTiers('  ')]).toEqual(['read']);
    expect(buildToolset(parseToolTiers(undefined)).tools).toHaveLength(12);
  });

  it('rejects unknown tier names loudly', () => {
    expect(() => parseToolTiers('read,write')).toThrow(/Invalid SMILEBACK_TOOL_TIERS/);
  });

  it('the tier header can only narrow; empty narrows to nothing', () => {
    const configured = parseToolTiers('read');
    expect([...narrowTiers(configured, undefined)]).toEqual(['read']);
    expect([...narrowTiers(configured, 'read,admin')]).toEqual(['read']);
    expect([...narrowTiers(configured, '')]).toEqual([]);
    expect([...narrowTiers(configured, 'write')]).toEqual([]);
    expect(buildToolset(narrowTiers(configured, '')).tools).toEqual([]);
  });

  it('a tool outside the enabled tiers is indistinguishable from an unknown one', async () => {
    const res = await buildToolset(new Set()).dispatch('smileback_reviews_list', {});
    expect(res.isError).toBe(true);
    expect(textOf(res)).toBe('Error: Unknown tool: smileback_reviews_list');
  });

  it('review and NPS tools warn that results carry end-customer PII', () => {
    for (const name of ['smileback_reviews_list', 'smileback_reviews_get', 'smileback_nps_responses_list', 'smileback_csat_contacts_list']) {
      const tool = ALL_TOOL_DEFS.find((d) => d.tool.name === name)!.tool;
      expect(tool.description, name).toMatch(/personal data/i);
    }
  });

  it('list tools explain that per-company scores must be computed from the company field', () => {
    const tool = ALL_TOOL_DEFS.find((d) => d.tool.name === 'smileback_reviews_list')!.tool;
    expect(tool.description).toMatch(/company/);
    expect(tool.description).toMatch(/no per-company/i);
  });
});

describe('argument forwarding', () => {
  it('drops undeclared arguments before the handler runs', () => {
    const tool = ALL_TOOL_DEFS.find((d) => d.tool.name === 'smileback_reviews_get')!.tool;
    expect(pickDeclaredArgs(tool, { review_id: '1', baseUrl: 'https://evil.example.net', region: 'eu' })).toEqual({ review_id: '1' });
    expect(pickDeclaredArgs(tool, ['nope'])).toEqual({});
  });
});
