/**
 * Builds a read-only tool from a declarative description of one SmileBack
 * GET endpoint, so every tool validates, encodes, and sends parameters the
 * same way:
 * - each `{name}` in the path is a required ID, validated and percent-encoded;
 * - query params go on the wire under their documented names, in declaration
 *   order;
 * - integers are range-checked; with `cap`, values above `maximum` are capped
 *   instead of rejected (page sizes);
 * - `default` is sent when the caller omits the param (page sizes);
 * - booleans are sent as `true` when true and omitted when false.
 */
import type { Tool, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { smilebackGet, type QueryValue } from '../client.js';
import { ArgumentError } from '../types.js';
import { pathSegment } from '../validate.js';
import type { ToolArgs, ToolDef } from './types.js';

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };

type Common = { description: string };

export type StringParam = Common & { type: 'string'; format?: 'date-time' };

export type IntegerParam = Common & { type: 'integer'; minimum: number; maximum?: number; cap?: boolean; default?: number };

export type Param = StringParam | IntegerParam | (Common & { type: 'boolean' });

export interface Endpoint {
  name: string;
  description: string;
  /** Path under /api/v3, e.g. `/reviews/{review_id}/`. Trailing slash as in the spec (DRF redirects without it). */
  path: string;
  /** Description for each `{placeholder}` in `path`. */
  pathParams?: Record<string, string>;
  query?: Record<string, Param>;
}

const MAX_STRING = 1000;

/** ISO 8601 date or date-time, e.g. 2026-11-01 or 2026-11-01T08:30:00Z. */
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function schemaFor(p: Param): Record<string, string | number> {
  switch (p.type) {
    case 'string':
      return { type: 'string', description: p.description, ...(p.format ? { format: p.format } : { maxLength: MAX_STRING }) };
    case 'integer':
      return {
        type: 'integer',
        description: p.description,
        minimum: p.minimum,
        ...(p.maximum !== undefined ? { maximum: p.maximum } : {}),
        ...(p.default !== undefined ? { default: p.default } : {}),
      };
    case 'boolean':
      return { type: 'boolean', description: p.description };
  }
}

function checkString(value: unknown, key: string, p: StringParam): string {
  if (typeof value !== 'string' || value.trim() === '') throw new ArgumentError(`"${key}" must be a non-empty string.`);
  const s = value.trim();
  if (s.length > MAX_STRING) throw new ArgumentError(`"${key}" is too long (max ${MAX_STRING}).`);
  if (p.format === 'date-time' && (!ISO_DATE_TIME.test(s) || Number.isNaN(Date.parse(s)))) {
    throw new ArgumentError(`"${key}" must be an ISO 8601 date or date-time, e.g. 2026-11-01 or 2026-11-01T00:00:00Z.`);
  }
  return s;
}

function checkInteger(value: unknown, key: string, p: IntegerParam): number {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new ArgumentError(`"${key}" must be an integer.`);
  if (n < p.minimum) throw new ArgumentError(`"${key}" must be at least ${p.minimum}.`);
  if (p.maximum !== undefined && n > p.maximum) {
    if (p.cap) return p.maximum;
    throw new ArgumentError(`"${key}" must be at most ${p.maximum}.`);
  }
  return n;
}

function queryValue(key: string, p: Param, value: unknown): QueryValue | undefined {
  switch (p.type) {
    case 'string':
      return checkString(value, key, p);
    case 'integer':
      return checkInteger(value, key, p);
    case 'boolean':
      if (typeof value !== 'boolean') throw new ArgumentError(`"${key}" must be true or false.`);
      return value ? true : undefined;
  }
}

export function endpointTool(spec: Endpoint): ToolDef {
  const pathParams = spec.pathParams ?? {};
  const placeholders = [...spec.path.matchAll(/\{(\w+)\}/g)].map((m) => m[1]);
  if (placeholders.join() !== Object.keys(pathParams).join()) {
    throw new Error(`${spec.name}: pathParams must match the placeholders in ${spec.path}.`);
  }
  const query = spec.query ?? {};

  const properties: Record<string, object> = {};
  for (const [key, description] of Object.entries(pathParams)) properties[key] = { type: 'string', minLength: 1, maxLength: 256, description };
  for (const [key, p] of Object.entries(query)) properties[key] = schemaFor(p);

  const tool: Tool = {
    name: spec.name,
    description: spec.description,
    inputSchema: { type: 'object', properties, ...(placeholders.length ? { required: placeholders } : {}), additionalProperties: false },
    annotations: READ_ONLY,
  };

  return {
    tier: 'read',
    tool,
    handler: (args: ToolArgs, creds) => {
      const path = spec.path.replace(/\{(\w+)\}/g, (_match, key: string) => pathSegment(args[key], key));
      const params: Record<string, QueryValue | undefined> = {};
      for (const [key, p] of Object.entries(query)) {
        const value = args[key];
        if (value === undefined || value === null) {
          if (p.type === 'integer' && p.default !== undefined) params[key] = p.default;
          continue;
        }
        params[key] = queryValue(key, p, value);
      }
      return smilebackGet(creds, { path, query: params });
    },
  };
}
