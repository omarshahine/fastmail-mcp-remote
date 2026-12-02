# Internals Reference

On-demand reference for the OAuth flow, KV layout, Code Mode and Fastmail API limits. Linked from `AGENTS.md`.

## OAuth Flow

1. Client requests `/mcp/authorize` with `client_id`, `redirect_uri` and a PKCE `code_challenge` with `code_challenge_method=S256`. S256 PKCE is required for every non-OOB redirect URI (the server returns HTTP 400 without it, and rejects `plain`); only explicit OOB flows (`urn:ietf:wg:oauth:2.0:oob` or `oob:`) may omit it
2. Server redirects to Cloudflare Access login (GitHub or OTP)
3. User authenticates, Access redirects to `/mcp/callback` with code
4. Server exchanges code for ID token, validates user email against allowlist
5. Server issues authorization code to client
6. Client exchanges code for access token via `/mcp/token`
7. Client uses the Bearer token to access the streamable HTTP `/mcp` endpoint

## KV Keys

| Key Pattern | Data | TTL |
|-------------|------|-----|
| `state:{id}` | OAuth state (client_id, redirect_uri, PKCE, etc.) | 10 min |
| `token:{hash}` | Access token info, including `refresh_token_hash` session link | 30 days, sliding on valid use |
| `refresh_token:{hash}` | Session identity/scope and `revoked` kill switch, shared by all access descendants | None |
| `refresh_token_usage:{hash}` | Latest access-token hash and refresh time (audit only) | 90 days |
| `client:{id}` | Registered client info | 90 days |

OAuth authorization codes live for one minute in the `AUTHORIZATION_CODES`
Durable Object namespace. Each code has its own object so redemption is atomic.

Access validation and refresh grants both reject missing or revoked refresh
records. Setting `revoked: true` or deleting `refresh_token:{hash}` revokes the
session's already-issued access tokens as KV changes propagate. Usage metadata
does not grant authority and cannot undo revocation. Legacy access records without
a session link fail closed; refresh them or sign in again (`fastmail auth`). The
current `ALLOWED_USERS` value is also checked before bearer renewal, refresh
grants, and execution of a reviewed send.

The `/get-token` callback used by headless authentication issues the same linked
token pair as the OAuth grant. It displays only the access token; the undisplayed
refresh record remains its backing revocable session.

## Code Mode

The `/mcp/code` endpoint uses Cloudflare's [Code Mode SDK](https://developers.cloudflare.com/dynamic-workers/code-mode/) and Dynamic Workers. It exposes two tools: `search` progressively discovers the OpenAPI operations, and `execute` runs JavaScript that can chain multiple operations in one sandbox execution.

### How it works

1. The LLM calls `search` to discover relevant Fastmail operations and their schemas. Each MCP tool is an operation at `POST /tools/<tool_name>` (`buildSpecFromMcp()` in `src/openapi-adapter.ts`), with the tool's input as the JSON body
2. The LLM calls `execute` with JavaScript such as: `async () => await codemode.request({ method: "POST", path: "/tools/search_emails", body: { query: "invoice" } })`
3. Code runs in an isolated V8 sandbox (Dynamic Worker) with no network access
4. `codemode.request(...)` calls route back to the host, which executes the real JMAP operations
5. Only the final result enters the context window

### Benefits

- Fewer round-trips: chain multiple operations in one call
- Smaller context: intermediate results stay in the sandbox
- Same auth/permissions: Bearer token + role-based access apply identically

### Configuration

Requires `worker_loaders` binding in `wrangler.jsonc`:
```jsonc
"worker_loaders": [{ "binding": "LOADER" }]
```

### Connect via Claude Code

```bash
claude mcp add --scope user --transport http fastmail-code "https://<your-worker-domain>/mcp/code"
```

Uses the same OAuth flow as `/mcp`.

## No JMAP Sieve/Rules API (as of January 2026)

Fastmail does **not** expose `urn:ietf:params:jmap:sieve` in their production JMAP API, despite authoring [RFC 9661 - JMAP for Sieve Scripts](https://datatracker.ietf.org/doc/rfc9661/). This means email rules/filters cannot be created or managed programmatically via this MCP server.

**Available capabilities** (verified January 2026):
- `urn:ietf:params:jmap:core`
- `urn:ietf:params:jmap:mail`
- `urn:ietf:params:jmap:submission`
- `https://www.fastmail.com/dev/maskedemail`

**Workarounds for rule management:**
- Use Fastmail's web UI: Settings → Filters & Rules
- Import/export Sieve scripts as JSON via the UI
- Edit custom Sieve code directly in Settings → Filters & Rules → "Edit custom Sieve code"

This limitation may change in a future Fastmail update. Monitor their [API documentation](https://www.fastmail.com/dev/) for capability additions.
