# Internals Reference

On-demand reference for the OAuth flow, KV layout, Code Mode and Fastmail API limits. Linked from `AGENTS.md`.

## OAuth Flow

1. Client requests `/mcp/authorize` with `client_id`, `redirect_uri` and a PKCE `code_challenge` with `code_challenge_method=S256`. S256 PKCE is required for every non-OOB redirect URI (the server returns HTTP 400 without it, and rejects `plain`); only explicit OOB flows (`urn:ietf:wg:oauth:2.0:oob` or `oob:`) may omit it
2. Server sets the `__Host-fm_browser` cookie (a random browser id), stores its hash, a nonce and a PKCE verifier in the one-time `level_state:` record, and redirects to Cloudflare Access (any login method)
3. User authenticates, Access redirects to `/mcp/callback` with code
4. Server checks that the browser is the same, exchanges the code, checks the ID token and its nonce, and validates the email against the allowlist
5. Server stores a one-time consent record and shows the access screen (`src/consent-page.ts`)
6. The form posts to `/mcp/consent`. Server checks the origin, the browser, the one-time value, the client and each field, and checks the allowlist and the account config again
7. Allow: server issues an authorization code with the chosen levels. Cancel: `access_denied`. Both go back with a page that contains `<meta http-equiv="refresh">`, because Chromium applies CSP `form-action` to redirects after a form post
8. Client exchanges code for access token via `/mcp/token`. The answer has `access_levels`
9. Client uses the Bearer token to access the streamable HTTP `/mcp` endpoint

## KV Keys

| Key Pattern | Data | TTL |
|-------------|------|-----|
| `level_state:{id}`, `level_direct_state:{id}`, `send-approval-auth:{id}` | One sign-in through Access: what it is for, browser hash, nonce, PKCE verifier | 10 min |
| `level_token:{hash}` | Access token info, including `levels` and the `refresh_token_hash` session link | 30 days, sliding on valid use |
| `level_session:{hash}` | Session identity, scope, `levels` and `revoked` kill switch, shared by all access descendants. The key metadata has `client`, `levels`, `created_at` | None |
| `token:{hash}`, `refresh_token:{hash}` | The same two records of a connection from before access levels, without `levels` | As above |
| `refresh_token_usage:{hash}` | Latest access-token hash and refresh time (audit only) | 90 days |
| `level_download:{token}` | One attachment link and the connection that made it | 5 min, one use |
| `client:{id}` | Registered client info | 90 days |

OAuth authorization codes live for one minute in the `AUTHORIZATION_CODES`
Durable Object namespace, with names `level_code:<code>`. Each code has its own
object so redemption is atomic.
The consent records of the access screen use the same namespace with names
`consent:<token>` (10 minutes, one use). `/mcp/token` never accepts them. Both are stored under the
key `level_record`: a version from before access levels reads only `code`, so it
cannot redeem them. The state records have new names for the same reason.

Access validation and refresh grants both reject missing or revoked session
records. Setting `revoked: true` on the session record or deleting it revokes the
session's already-issued access tokens as KV changes propagate. Usage metadata
does not grant authority and cannot undo revocation. Legacy access records without
a session link fail closed; refresh them or sign in again (`fastmail auth`). The
current `ALLOWED_USERS` value is also checked before bearer renewal, refresh
grants, and execution of a reviewed send.

The `/get-token` callback used by headless authentication issues the same linked
token pair as the OAuth grant. It displays only the access token; the undisplayed
refresh record remains its backing revocable session.

## Access Levels

`src/access-levels.ts` is the only place that decides. `TOOL_LEVELS` gives each tool `read`, `write` or `send`; an unlisted tool needs `send` and fails a test. `reply_to_email` and `forward_email` need `write` for a draft and `send` with `sendImmediately: true`. `create_calendar_event` needs `write`, and `send` as well when it has `participants`: the calendar server may email them, and the Worker cannot prevent that. On a connection with levels, the account must also allow `send_email`.

- `authorizeTool` (every tool call, also in Code Mode) and `visibleToolsFor` (`tools/list`) need the account config AND the levels of the connection.
- `authorizeLaterUse` is for action URLs, attachment links and send approvals, which are used without a Bearer token. It reads the session record of the connection that made them, and `ALLOWED_USERS`, again.
- Levels are stored on the code, the access token and the session record. An access token whose levels differ from its session is refused. A refresh copies the levels of the session.
- Records with levels have KV and code names of their own (`grantKeys`). A version from before levels does not find them and refuses the connection, instead of giving it all rights after a rollback. Never write a record with levels under an old name.
- A record without `levels` under an old name is from before access levels and keeps the account rights. An unreadable value, or a record without levels under a new name, gives no rights. A code without levels is refused.

Our pages use `Referrer-Policy: no-referrer`, so browsers send `Origin: null` with their form posts. `isFromThisSite` then needs `Sec-Fetch-Site: same-origin`, which a page cannot set.

The access screen and the page back to the client have no `Cross-Origin-Opener-Policy` limit, so a client that opened the sign-in in a popup keeps `window.opener`. All other sign-in pages, and the page that approves a send, use `same-origin`.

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

## Skills

`/mcp` serves the skills in `skills/mcp/` with SEP-2640 (`skills/list`, `skills/get` and `skill://` resources with SHA-256 digests), through `@modelcontextprotocol/server/ext/skills`. `npm run build:skills` writes `src/skills/generated.ts` and the marked parts of `cli/skill.md` and the OpenClaw skill. `skills/shared/` holds the rules that all three share, with names such as `{{reply}}` that the build replaces with the tool or command of each surface.

`src/skills/index.ts` asks the same checks as the tool calls what the connection may do, and `src/skills/render.ts` fits the text to it:

- A line, a table row or a JSON example that names a tool which the connection does not have is left out, also `sendImmediately: true` without Send. Sections that become empty go too. This needs no marks.
- `<!-- requires: a|b -->` on the first line of a SKILL.md says when the skill is served at all.
- `<!-- if: a b|c !d -->`, `<!-- else -->` and `<!-- end -->`, each on its own line, choose between texts. A space means "and", `|` "or", `!` "not". The names are tool names and `reply_draft`, `reply_send` and `event_guests`.
- `[[a b|c: text]]` inside a line keeps a claim only with the right that it needs. Use it for words that name no tool, such as "add a file to an existing draft" in a description.
- `<!-- include: reply -->` puts in a shared rule.

`skills/shared/safety.md` is in every skill and in the `instructions`, for all connections. Its rules have no condition and name no tool, so that nothing can leave them out. A skill does not offer a way around a missing tool that sends, deletes, shares or replaces more than the user asked for. It says what is not possible, and points to Fastmail.

The text does not know the approval mode, because the CLI and OpenClaw skills cannot. It tells the model to read the answer of a send (`skills/shared/send-result.md`), and a test compares the words in that table with the real answers in each mode.

Each example is a caption line that ends with a colon, then a `json` block with `tool` and `arguments`. The tests run it against the fake Fastmail, so use the IDs from `test/helpers/fake-fastmail.ts`.

Connections with the same rights share one catalog in memory. If the skills cannot be built, the error is logged and the tools are served without them.

To try skills with a real client, run `npm run dev:fake`. It prints an address and a token that open only a fake mailbox.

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
