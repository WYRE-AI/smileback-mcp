# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
Released versions are appended by semantic-release from Conventional Commits.

## [Unreleased]

### Added

- Read-only MCP server for the SmileBack Data Replication API v3 (WYREAI-716): stdio and stateless streamable HTTP (Conduit gateway) transports.
- 12 read-tier tools, one per spec endpoint: CSAT reviews (list, recent, get), NPS responses (list, get), NPS campaigns, CSAT companies, contacts, agents and boards, project surveys, and project survey responses.
- OAuth2 resource-owner password grant against `/api/token/` with scopes `read read_recent`; access tokens are cached per credential set and re-granted once on a 401.
- `us` (`app.smileback.io`) and `eu` (`app.smileback.eu`) regions.
- `limit`/`offset` pagination passed through unchanged (`count`, `next`, `previous`); no automatic paging. `limit` defaults to 50 and is capped at 100.
- Vendor errors surface as tool errors with HTTP status, OAuth error code, message, and request id when present; `invalid_grant` and `invalid_client` are named; 429 includes `Retry-After`.

### Fixed

- JWT redaction is now a single linear pass instead of a regex that was quadratic on runs of `-eyJ` (64K characters took 1.2 s; 4M characters now take about 9 ms). A JWT glued onto the text or token before it, including another JWT, is now fully redacted.
- Truncating an oversized list redacts each item once instead of re-redacting the whole page at every step of the search.
- When the first list item alone exceeds the response cap, the response now holds a clearly marked text cut of that item (`first_item_truncated`) with `count`/`next`/`previous` kept, instead of an empty page.
- The HTTP transport answers 400 to an unparseable request target (for example `//h:99999/`) instead of throwing an unhandled rejection and leaving the request hanging.

### Security


- Bump vite to 7.3.8 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).
- Fixed upstream hosts per region; no base-URL setting, header, or field exists. Built URLs are checked to stay on that origin and path.
- Path IDs are validated (no empty, `.`, `..`, `/`, `\`, encoded separators, or control characters) and percent-encoded.
- Redirects are never followed (`redirect: "manual"`; any 3xx is an error), including from the token endpoint.
- Gateway mode (`AUTH_MODE=gateway`) reads the credential only from the `X-SmileBack-*` headers and never from the environment; the process is locked to gateway mode once the HTTP server starts.
- Client ID, client secret, password, and access token are redacted from tool output, errors, and logs.
- Upstream bodies are capped at 4 MiB by default while streaming.
- HTTP transport preserves the fleet contract: `X-Gateway-S2S` verification, fail-closed `CONDUIT_S2S_SECRET` (32+ characters, no placeholders), `X-Conduit-Tool-Tiers` can only narrow the tool set (empty header = zero tools), 1 MiB request cap.
- CI installs dependencies with `npm ci --ignore-scripts`, and checkouts use `persist-credentials: false`.

### Changed

- Release images are now signed with cosign keyless signing (Sigstore, GitHub OIDC), by digest. The release workflow pin moves to `WYRE-AI/reusable-workflows@4c8ca03`, and the caller grants `actions: read` where it was missing. See "Verifying the image" in the README.

