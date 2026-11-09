import { afterEach } from 'vitest';
import { resetTokenCache } from '../token.js';

// Never let a developer's real credentials or mode leak into the suite.
for (const key of [
  'SMILEBACK_CLIENT_ID',
  'SMILEBACK_CLIENT_SECRET',
  'SMILEBACK_USERNAME',
  'SMILEBACK_PASSWORD',
  'SMILEBACK_REGION',
  'AUTH_MODE',
  'SMILEBACK_TOOL_TIERS',
  'CONDUIT_S2S_SECRET',
]) {
  delete process.env[key];
}

// Tokens are cached per credential; every test starts with an empty cache.
afterEach(() => resetTokenCache());
