/**
 * The 12 SmileBack Data Replication API v3 endpoints, one tool each, all GET
 * and all read tier. Paths and parameter names follow the official spec
 * (https://app.smileback.io/api/docs/?format=openapi); review changes
 * against it line by line. The API has no aggregate endpoint: per-company
 * CSAT and NPS have to be computed from the `company` on each review and the
 * `contact.company` on each NPS response.
 */
import { endpointTool, type Endpoint, type IntegerParam, type Param } from './endpoint.js';
import type { ToolDef } from './types.js';

// ---- shared parameters ----------------------------------------------------

/**
 * SmileBack does not document a maximum page size and asks integrators to
 * minimize bandwidth, so this server sends 50 when limit is omitted and caps
 * it at 100.
 */
const limit: IntegerParam = {
  type: 'integer',
  minimum: 1,
  maximum: 100,
  cap: true,
  default: 50,
  description: 'Results per page (1-100, default 50; larger values are capped).',
};

const offset: Param = {
  type: 'integer',
  minimum: 0,
  description: 'Index of the first result to return. For the next page, pass the offset from the `next` URL of the previous response.',
};

const paging = { limit, offset };

const since = (what: string): Param => ({
  type: 'string',
  format: 'date-time',
  description: `Only ${what} on or after this moment (ISO 8601 date or date-time, e.g. 2026-11-01T00:00:00Z). Use it for incremental reads.`,
});

const npsScore = (what: string): Param => ({ type: 'integer', minimum: 0, maximum: 10, description: `Only responses with a score ${what} (0-10).` });

const PAGED = 'Paginated with limit/offset; the response is {count, next, previous, results}, returned unchanged. The server never pages on its own.';
const UNPAGED = 'Not paginated (SmileBack documents no parameters for this list).';
const PII = 'Results contain personal data of end customers (names, emails, free-text comments); share only with people allowed to see it.';

const REVIEW_FIELDS =
  'Each review has rating, comment, ticket (id, title, segment = PSA board, agents, closed_on), contact, company (id, name, territory, market), status, tags, rated_on, permalink and last_modified.';

// ---- endpoints ----------------------------------------------------------------

const ENDPOINTS: Endpoint[] = [
  {
    name: 'smileback_reviews_list',
    description:
      `List CSAT reviews (ticket satisfaction ratings). ${REVIEW_FIELDS} ` +
      'There is no per-company filter or score endpoint: to report CSAT per client, group the results by company. ' +
      `${PAGED} ${PII}`,
    path: '/reviews/',
    query: {
      modified_since: since('reviews modified'),
      include_unrated: { type: 'boolean', description: 'Also return reviews that were sent but never rated. Omitted (rated only) unless true.' },
      ...paging,
    },
  },
  {
    name: 'smileback_reviews_list_recent',
    description: `List recent CSAT reviews (needs the read_recent scope, which this server requests). ${REVIEW_FIELDS} ${PAGED} ${PII}`,
    path: '/reviews/recent/',
    query: paging,
  },
  {
    name: 'smileback_reviews_get',
    description: `Get one CSAT review by ID. ${REVIEW_FIELDS} ${PII}`,
    path: '/reviews/{review_id}/',
    pathParams: { review_id: 'Review ID (the numeric `id` from a reviews list).' },
  },
  {
    name: 'smileback_nps_responses_list',
    description:
      'List NPS survey responses: score (0-10), comment, has_marketing_permission, contact (name, email, company, title, location), ' +
      'contact_remote_id, campaign_name and created_at. To report NPS per client, group by contact.company. ' +
      `${PAGED} ${PII}`,
    path: '/nps-responses/',
    query: {
      created_since: since('responses created'),
      campaign_name: { type: 'string', description: 'Only responses to this NPS campaign (see smileback_nps_campaigns_list).' },
      score_gt: npsScore('greater than this'),
      score_lt: npsScore('less than this'),
      score_exact: npsScore('equal to this'),
      ...paging,
    },
  },
  {
    name: 'smileback_nps_responses_get',
    description: `Get one NPS response by ID. ${PII}`,
    path: '/nps-responses/{response_id}/',
    pathParams: { response_id: 'NPS response ID (the numeric `id` from an NPS responses list).' },
  },
  {
    name: 'smileback_nps_campaigns_list',
    description: `List active NPS campaigns. ${UNPAGED}`,
    path: '/nps-campaigns/',
  },
  {
    name: 'smileback_csat_companies_list',
    description: `List CSAT companies (the MSP's end clients), with territory and market names and PSA remote IDs. ${UNPAGED}`,
    path: '/csat-companies/',
  },
  {
    name: 'smileback_csat_contacts_list',
    description: `List CSAT contacts (end-client people who receive surveys). ${UNPAGED} ${PII}`,
    path: '/csat-contacts/',
  },
  {
    name: 'smileback_csat_agents_list',
    description: `List active CSAT agents (the MSP's technicians). ${UNPAGED}`,
    path: '/csat-agents/',
  },
  {
    name: 'smileback_csat_boards_list',
    description: `List CSAT boards (PSA service boards; a review's ticket.segment). ${UNPAGED}`,
    path: '/csat-boards/',
  },
  {
    name: 'smileback_project_surveys_list',
    description: `List active project surveys. ${UNPAGED}`,
    path: '/prj-surveys/',
  },
  {
    name: 'smileback_project_responses_list',
    description: `List project survey responses. Not paginated: use created_since to keep responses small. ${PII}`,
    path: '/prj-responses/',
    query: { created_since: since('responses created') },
  },
];

export const CATALOG_TOOLS: readonly ToolDef[] = ENDPOINTS.map(endpointTool);
