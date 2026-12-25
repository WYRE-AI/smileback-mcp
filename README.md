# SmileBack MCP Server

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for the [SmileBack](https://www.smileback.com) Data Replication API v3. It gives an MSP its customer-satisfaction data: CSAT reviews on closed tickets, NPS responses, project survey responses, and the companies, contacts, agents and boards behind them.

The SmileBack API is read-only by design (scopes `read` and `read_recent` only), and every tool here is a `GET` against a fixed SmileBack host. Nothing here can create, change, or delete anything.

## Tools

| # | Tool | Endpoint |
| --- | --- | --- |
| 1 | `smileback_reviews_list` | `GET /api/v3/reviews/` (`modified_since`, `include_unrated`, `limit`, `offset`) |
| 2 | `smileback_reviews_list_recent` | `GET /api/v3/reviews/recent/` (`limit`, `offset`; scope `read_recent`) |
| 3 | `smileback_reviews_get` | `GET /api/v3/reviews/{id}/` |
| 4 | `smileback_nps_responses_list` | `GET /api/v3/nps-responses/` (`created_since`, `campaign_name`, `score_gt`, `score_lt`, `score_exact`, `limit`, `offset`) |
| 5 | `smileback_nps_responses_get` | `GET /api/v3/nps-responses/{id}/` |
| 6 | `smileback_nps_campaigns_list` | `GET /api/v3/nps-campaigns/` |
| 7 | `smileback_csat_companies_list` | `GET /api/v3/csat-companies/` |
| 8 | `smileback_csat_contacts_list` | `GET /api/v3/csat-contacts/` |
| 9 | `smileback_csat_agents_list` | `GET /api/v3/csat-agents/` |
| 10 | `smileback_csat_boards_list` | `GET /api/v3/csat-boards/` |
| 11 | `smileback_project_surveys_list` | `GET /api/v3/prj-surveys/` |
| 12 | `smileback_project_responses_list` | `GET /api/v3/prj-responses/` (`created_since`) |

These are all 12 paths in SmileBack's official spec (`https://app.smileback.io/api/docs/?format=openapi`). The whole catalog is one table in [`src/tools/catalog.ts`](src/tools/catalog.ts).

**Per-client scores.** SmileBack has no aggregate or per-company endpoint, and its API does not filter by company. Each review carries a `company` object and each NPS response a `contact.company`, so per-client CSAT and NPS are computed by grouping those results.

**Pagination.** Reviews and NPS responses use SmileBack's `limit`/`offset` and return `{count, next, previous, results}` unchanged. The server never pages automatically. SmileBack documents no maximum page size and asks integrators to keep bandwidth low, so `limit` defaults to 50 and is capped at 100. The other lists are not paginated by SmileBack; use `created_since`/`modified_since` where available to keep them small.

**Large responses.** When a list is larger than `SMILEBACK_MAX_RESPONSE_CHARS`, items are dropped from the end of `results` until it fits; `count`, `next`, and `previous` are kept, and the response adds `truncated: true`, `returned_items`, `total_items_in_page`, and a `truncation_hint`. An unpaginated list that does not fit is returned as `{results, truncated, ...}`. If the first item alone is larger than the cap, `results` is empty and `first_item_truncated` holds the start of that item's JSON, cut as text.

**Parameters.** `modified_since`/`created_since` must be ISO 8601 dates or date-times. NPS score filters are integers 0-10. `include_unrated` is sent only when `true`. Path IDs are validated and percent-encoded. SmileBack documents no array parameters.

**Errors.** Vendor errors come back as tool errors (`isError: true`) with the HTTP status, the OAuth error code (token endpoint), the vendor message, and a request id when SmileBack sends one (`x-request-id`/`request-id`; none was observed on 2026-11-09). A bad username/password (`invalid_grant`) or client ID/secret (`invalid_client`) is named as such.

## Authentication

SmileBack's Data Replication API uses the OAuth2 resource-owner password grant. Each MSP needs:

- **Client ID and Client Secret**: SmileBack Account menu > **API Credentials** (one pair per account).
- **Username and password**: a SmileBack user's email and native SmileBack password. This works even when ConnectWise SSO is enabled for the user. These credentials also sign in to the SmileBack web app, so **create a dedicated, least-privilege user for API access**.
- **Region**: `us` (default, `https://app.smileback.io`) or `eu` (`https://app.smileback.eu`). The EU host serves the same spec but is not listed in SmileBack's public docs.

The server sends `POST /api/token/` with `Authorization: Basic base64(ClientID:ClientSecret)` and the form `grant_type=password`, `scope=read read_recent`, `username`, `password`. API calls then send `Authorization: Bearer <access_token>`, `accept: application/json`, and `user-agent: smileback-mcp/<version>`. The access token is cached in memory per credential set until shortly before `expires_in` (5 minutes when absent); a 401 triggers one fresh grant and one retry. Refresh tokens are not used, because their behavior is not documented publicly.

| Mode | Where the credential comes from |
| --- | --- |
| stdio | `SMILEBACK_CLIENT_ID`, `SMILEBACK_CLIENT_SECRET`, `SMILEBACK_USERNAME`, `SMILEBACK_PASSWORD`, `SMILEBACK_REGION` |
| HTTP, `AUTH_MODE=env` | The same variables (startup refuses an incomplete or malformed credential) |
| HTTP, `AUTH_MODE=gateway` (container default) | The `X-SmileBack-Client-Id`, `X-SmileBack-Client-Secret`, `X-SmileBack-Username`, `X-SmileBack-Password`, and optional `X-SmileBack-Region` headers on each request, **only**. The environment is never read, and the process stays locked to gateway mode once started. A request missing a required header gets HTTP 401. |

## Tool tiers

All tools are tier `read`, and `read` is the default (`SMILEBACK_TOOL_TIERS=read`). Conduit's `X-Conduit-Tool-Tiers` header can only narrow the set, and a present-but-empty (or non-`read`) header exposes zero tools.

## Configuration

| Variable | Default | Description |
| --- | --- | --- |
| `SMILEBACK_CLIENT_ID` | unset | API Client ID for stdio and `AUTH_MODE=env`. Ignored in gateway mode. |
| `SMILEBACK_CLIENT_SECRET` | unset | API Client Secret. Ignored in gateway mode. |
| `SMILEBACK_USERNAME` | unset | SmileBack user email. Ignored in gateway mode. |
| `SMILEBACK_PASSWORD` | unset | SmileBack user password. Ignored in gateway mode. |
| `SMILEBACK_REGION` | `us` | `us` or `eu`. Ignored in gateway mode. |
| `SMILEBACK_TOOL_TIERS` | `read` | Comma-separated tiers. Only `read` is valid. |
| `MCP_TRANSPORT` | `stdio` | `stdio` or `http`. The image sets `http`. |
| `AUTH_MODE` | `env` | `env` or `gateway`. The image sets `gateway`. |
| `MCP_HTTP_HOST` | `127.0.0.1` | HTTP bind address. The image sets `0.0.0.0`. |
| `MCP_HTTP_PORT` | `8080` | HTTP port. |
| `MCP_ALLOWED_HOSTS` | unset | Optional `Host` header allowlist for `/mcp`. |
| `CONDUIT_S2S_SECRET` | unset | Required for HTTP. 32+ characters, not a placeholder (`openssl rand -hex 32`). Never logged. |
| `MCP_ALLOW_INSECURE_DEV` | unset | `1` = local development without S2S; binds 127.0.0.1 only. |
| `SMILEBACK_REQUEST_TIMEOUT_MS` | `30000` | Upstream request timeout (max 120000). |
| `SMILEBACK_MAX_RESPONSE_CHARS` | `60000` | Tool output cap (redacted first, then measured; lists shrink `results` and keep pagination fields). |
| `SMILEBACK_MAX_UPSTREAM_BYTES` | `4194304` (4 MiB) | Upstream body cap, enforced while streaming (max 128 MiB). |
| `LOG_LEVEL` | `info` | `debug`, `info`, `warn`, `error`. Logs go to stderr and are redacted. |

See [`.env.example`](.env.example).

## Running

### stdio

```bash
npm ci --ignore-scripts && npm run build
SMILEBACK_CLIENT_ID=... SMILEBACK_CLIENT_SECRET=... SMILEBACK_USERNAME=... SMILEBACK_PASSWORD=... node dist/index.js
```

### HTTP behind the Conduit gateway

```bash
export CONDUIT_S2S_SECRET="$(openssl rand -hex 32)"
docker compose up --build
```

`GET /health` is unauthenticated liveness only and reads no credentials. `POST /mcp` requires a valid `X-Gateway-S2S` header and, in gateway mode, the `X-SmileBack-*` headers.

## Security

- Fixed upstream hosts, one per region; no base-URL override exists, and every built URL is checked to stay on that origin under `/api/v3` at the expected path.
- Redirects are never followed (token endpoint included), so the password, client secret, and token are never re-sent elsewhere.
- Credentials are validated before use: no control characters, visible ASCII for the client ID, secret, and username, and no `:` in the client ID (HTTP Basic). Errors name the field, never its value.
- The client ID, client secret, password, and access token are redacted from tool output, tool errors, and logs; the username is also kept out of logs. Unexpected internal errors are reported generically.
- Responses contain end-customer personal data (contact names and emails, titles, locations, free-text comments, marketing-permission flags). The server returns it as SmileBack sends it; tool descriptions say so.
- One credential set reads the MSP's whole SmileBack dataset across all of its clients; SmileBack enforces no per-client scope.
- HTTP fails closed without a real `CONDUIT_S2S_SECRET`; S2S verification is the fleet's shared `s2s-verify.ts`.
- Only arguments declared in a tool's schema reach the handler.

## Development

```bash
npm ci --ignore-scripts
npm run build
npm test
npm run lint
npm run lint:destructive
npm run typecheck
npm run smoke
```

Tests mock `fetch`; nothing calls a SmileBack host. `npm run smoke` starts the built stdio server and checks the 12-tool read-only surface, an unknown region, and a traversal ID, all refused without any network call.

## Verifying the image

Release images on `ghcr.io/wyre-ai/smileback-mcp` are signed with
[cosign](https://docs.sigstore.dev/cosign/overview/) keyless signing (Sigstore,
GitHub OIDC) by the shared
[release workflow](https://github.com/WYRE-AI/reusable-workflows#verifying-the-image).
Releases published before signing was turned on are not signed.

**cosign v3 or later is required.** Images are signed with cosign v3, which uses
the new Sigstore bundle format; cosign v2 does not find the signature.

Resolve the tag to a digest, then verify the digest:

```bash
IMAGE=ghcr.io/wyre-ai/smileback-mcp
DIGEST=$(docker buildx imagetools inspect "$IMAGE:latest" --format '{{json .Manifest.Digest}}' | tr -d '"')

cosign verify "$IMAGE@$DIGEST" \
  --certificate-identity-regexp '^https://github\.com/WYRE-AI/reusable-workflows/\.github/workflows/mcp-server-release\.yml@.+$' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  --certificate-github-workflow-repository WYRE-AI/smileback-mcp \
  --certificate-github-workflow-ref refs/heads/main \
  --certificate-github-workflow-trigger push
```

Deploy by the `@sha256:...` digest, not a tag. Each release's workflow summary
prints the digest and this command with the values filled in.

## License

[Apache-2.0](LICENSE)
