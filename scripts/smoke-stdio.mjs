#!/usr/bin/env node
// Spawns the built stdio server (dist/index.js) and checks the tool surface
// plus credential handling. Makes no network call: the only tool calls made
// here are ones the server must refuse before any request (an unknown region,
// and a path-traversal ID). Upstream round-trips are covered by the mocked
// tests in src/__tests__.
// Usage: npm run build && npm run smoke
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const PASSWORD = 'smoke-password-not-real-0000';
const CLIENT_SECRET = 'smoke-client-secret-not-real-0000';

const EXPECTED = [
  'smileback_csat_agents_list',
  'smileback_csat_boards_list',
  'smileback_csat_companies_list',
  'smileback_csat_contacts_list',
  'smileback_nps_campaigns_list',
  'smileback_nps_responses_get',
  'smileback_nps_responses_list',
  'smileback_project_responses_list',
  'smileback_project_surveys_list',
  'smileback_reviews_get',
  'smileback_reviews_list',
  'smileback_reviews_list_recent',
];

function fail(message) {
  console.error(`smoke-stdio: FAIL - ${message}`);
  process.exitCode = 1;
}

function connect(region) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/index.js'],
    env: {
      PATH: process.env.PATH ?? '',
      LOG_LEVEL: 'error',
      SMILEBACK_CLIENT_ID: 'smoke-client-id',
      SMILEBACK_CLIENT_SECRET: CLIENT_SECRET,
      SMILEBACK_USERNAME: 'smoke@example.com',
      SMILEBACK_PASSWORD: PASSWORD,
      SMILEBACK_REGION: region,
    },
  });
  const client = new Client({ name: 'smoke', version: '0.0.0' });
  return client.connect(transport).then(() => client);
}

const textOf = (result) => result.content?.[0]?.text ?? '';
const leaked = (text) => text.includes(PASSWORD) || text.includes(CLIENT_SECRET);

let client;
try {
  // An unknown region must be refused before the token request.
  client = await connect('mars');
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  if (tools.length !== 12) fail(`expected 12 tools, got ${tools.length}`);
  if (JSON.stringify(names) !== JSON.stringify(EXPECTED)) fail(`tool names differ: ${names.join(', ')}`);
  if (!tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false)) fail('a tool is not annotated read-only');

  const refused = await client.callTool({ name: 'smileback_nps_campaigns_list', arguments: {} });
  if (!refused.isError || !/region must be "us" or "eu"/.test(textOf(refused))) fail(`unknown region was not refused: ${textOf(refused).slice(0, 200)}`);
  if (leaked(textOf(refused))) fail('credential leaked into tool output');

  const unknown = await client.callTool({ name: 'smileback_reviews_delete', arguments: {} });
  if (!unknown.isError) fail('unknown tool did not error');
  await client.close();

  // A traversal ID must be refused before the token request, even with a valid region.
  client = await connect('us');
  const traversal = await client.callTool({ name: 'smileback_reviews_get', arguments: { review_id: '../csat-contacts' } });
  if (!traversal.isError || !/review_id/.test(textOf(traversal))) fail(`traversal ID was not refused: ${textOf(traversal).slice(0, 200)}`);

  if (!process.exitCode) console.log(`smoke-stdio: OK (${tools.length} read-only tools; bad region and traversal ID refused without a network call)`);
} catch (err) {
  fail(err instanceof Error ? err.message : String(err));
} finally {
  await client?.close().catch(() => {});
}
