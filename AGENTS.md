# Fastmail Remote

A remote MCP server and token-efficient CLI for Fastmail email, contacts, and calendar. The MCP server runs on Cloudflare Workers with Cloudflare Access OAuth. The CLI calls the remote server and formats responses as compact text, saving 5-7x tokens. A Code Mode endpoint (`/mcp/code`) exposes `search` and `execute` tools backed by Cloudflare Dynamic Workers for additional token savings.

## Quick Reference

```bash
# Development
npm start                    # Run locally at http://localhost:8788

# Deployment
npm run deploy               # Deploy to Cloudflare Workers

# Skills
npm run build:skills         # After a change in skills/ (a test fails when the built files are old)
npm run dev:fake             # The real Worker in workerd with a fake Fastmail; no account or secrets needed

# Type checking
npm run type-check           # Run TypeScript type checker
npm run cf-typegen           # Regenerate Cloudflare types

# CLI
npm run cli -- inbox         # Run CLI (or use alias: fastmail inbox)
```

## Project Structure

```
src/
├── index.ts              # Main entry point, Hono routing, Code Mode endpoint
├── tools.ts              # All MCP tool registrations (registerAllTools), shared by /mcp and Code Mode
├── mcp-server.ts         # createFastmailMcpServer: the single stateless v2 server factory for /mcp
├── skills/               # Skills and `instructions` of `/mcp`: index.ts (rights, catalog), render.ts (fits text to rights), generated.ts (built)
├── mcp-input.ts          # Shared 36 MiB streaming JSON budget and 10,000-element tool input budget
├── jmap-client.ts        # JMAP protocol client for Fastmail API (email, memos)
├── contacts-calendar.ts  # Contacts and calendar functionality
├── html-to-markdown.ts   # HTML to Markdown conversion (Turndown + linkedom)
├── permissions.ts        # Role-based access control (admin/delegate, tool categories)
├── access-levels.ts      # Read/Write/Send levels per connection; the one place that authorizes a use
├── access-signin.ts      # Shared sign-in through Access: browser cookie, nonce, PKCE, same-site check
├── consent-page.ts       # The access screen and its short pages (HTML, no scripts)
├── html.ts               # Escaping and security headers for HTML answers
├── prompt-guard.ts       # Prompt injection protection for external data
├── oauth-handler.ts      # Cloudflare Access OAuth flow handling
├── oauth-utils.ts        # OAuth utilities (token generation, validation, PKCE)
├── fastmail-auth.ts      # Fastmail authentication helpers
└── favicon.ts            # Favicon SVG for the worker

skills/                  # Source of all skill text. Build with `npm run build:skills`
├── instructions.md      # Short server `instructions`
├── shared/              # Rules shared by the MCP, CLI and OpenClaw skills
└── mcp/<skill>/         # One folder for each MCP skill: SKILL.md and references/

cli/
├── main.ts              # CLI entry point, commander setup, LazyClient
├── mcp-client.ts        # MCP SDK client (StreamableHTTPClientTransport + Bearer auth)
├── auth.ts              # PKCE OAuth flow + token caching (~/.config/fastmail-cli/)
├── formatters.ts        # Compact text output formatters
├── commands/
│   ├── email.ts         # Email, bulk, mailbox, account, identities commands
│   ├── contacts.ts      # Contact commands
│   ├── calendar.ts      # Calendar commands
│   └── memo.ts          # Memo commands
└── skill.md             # Claude Code skill documentation

openclaw-plugin/                     # OpenClaw plugin: "fastmail-cli" on npm
├── index.ts                         # Entry point, registers tools with CLI command
├── openclaw.plugin.json             # Plugin manifest + configSchema
├── package.json                     # npm: fastmail-cli (zero runtime deps)
├── src/
│   ├── cli-runner.ts                # execFile wrapper, buildArgs, runTool helpers
│   └── tools/
│       ├── email.ts                 # 28 email tools (read + write + organize + bulk)
│       ├── contacts.ts              # 3 contact tools
│       ├── calendar.ts              # 4 calendar tools
│       └── memo.ts                  # 3 memo tools
└── skills/fastmail/SKILL.md         # Agent guidance for tool usage
```

## Architecture

- **Entry Point**: `src/index.ts` exports Hono app with custom OAuth routing
- **OAuth**: Cloudflare Access OAuth (any login method of Zero Trust), then the access screen that sets the levels of the connection. New routes that act for a connection must ask `src/access-levels.ts`
- **API Communication**: JMAP protocol to Fastmail API (`src/jmap-client.ts`)
- **MCP transport**: Stateless v2 server for all eras on `/mcp` (`src/mcp-server.ts`, served by `createMcpHandler` with `legacy: "stateless"`). 2026-07-28 requests are served natively; 2025-era requests use the agents stateless legacy lane. The `FastmailMCP` session Durable Object was retired: its class, the `MCP_OBJECT` binding and the dead response-filter code are gone, and migration `v4` deletes the class
- **Storage**: KV namespace (`OAUTH_KV`) for OAuth state and tokens; a per-code Durable Object atomically consumes authorization codes

## Deployment

```bash
npm run deploy               # Deploy (needs the gitignored wrangler.jsonc)
```

- First-time setup, user access control (`ALLOWED_USERS`), the secrets and vars reference, the custom domain and client connection: [docs/deployment.md](docs/deployment.md). README.md has the full user-facing walkthrough.
- **Never deploy with `"vars": {}` or without the `vars` section in `wrangler.jsonc`.** It wipes all dashboard-set plaintext vars.
- If `wrangler deploy` fails with `Authentication error [code: 10000]`, a `CLOUDFLARE_API_TOKEN` in the environment lacks Workers scope. Run `env -u CLOUDFLARE_API_TOKEN npm run deploy` to fall back to the `wrangler login` OAuth session (this keeps the `predeploy` config check).
- OAuth flow, KV keys, Code Mode (`/mcp/code`) and the missing JMAP Sieve API: [docs/internals.md](docs/internals.md). CLI usage: [docs/cli.md](docs/cli.md) and `cli/skill.md`.

## OpenClaw Plugin (npm: fastmail-cli)

The `openclaw-plugin/` directory is published to npm as `fastmail-cli`. It registers 38 OpenClaw agent tools that shell out to the `fastmail` CLI. Zero runtime dependencies — the CLI handles MCP connection, auth, and formatting.

```
Agent -> Plugin -> execFile(fastmail, args) -> CLI -> MCP SDK -> Remote Worker -> Fastmail JMAP
```

### Prerequisites

The `fastmail` CLI must be installed and authenticated: `fastmail auth status`

### Publishing to npm

**Publishing is automatic: pushing a `v*` tag triggers `.github/workflows/publish-npm.yml`, which publishes to npm with OIDC trusted publishing and provenance. Never run `npm publish` by hand** — that bypasses provenance and the tag/version check, and races the workflow.

```bash
# 0. Release from an up-to-date, clean main (never a feature branch or detached HEAD)
git checkout main && git pull --ff-only
test -z "$(git status --porcelain)" || { echo "worktree is dirty"; exit 1; }

# 1. Install both dependency trees, then verify the package as CI packs it
npm ci                        # repo root — the CLI bundle's deps live here
(cd openclaw-plugin && npm ci && npm run build && node test/pack-smoke.mjs && npm pack --dry-run)

# 2. Bump the version (no tag yet — the release commit carries it).
# Run it inside openclaw-plugin: `--prefix` does NOT change which package
# npm acts on for version/pack, so it would hit the root Worker package.
(cd openclaw-plugin && npm version patch --no-git-tag-version)   # or minor/major

# 3. Commit the bump to main (package.json + package-lock.json)
git commit -am "chore(release): v<version>" && git push origin HEAD:main

# 4. Tag that commit and push the tag — this is what publishes
git tag -s -a v<version> -m "Release v<version>" && git push origin v<version>

# 5. Verify
gh run list --workflow publish-npm.yml --limit 1
npm view fastmail-cli version
```

- **The tag must match `openclaw-plugin/package.json`** or the workflow fails the version check.
- **Prepack builds both entry points**: the OpenClaw plugin and the bundled `fastmail` CLI. The CLI bundle pulls `../cli`, whose dependencies live in the **root** package, so a clean checkout needs the root `npm ci` too — packing from `openclaw-plugin` alone fails to resolve `commander`, `@modelcontextprotocol/sdk`, and `open`. CI's `plugin (pack)` job runs the same install shape on every PR.
- **Package name**: `fastmail-cli` (unscoped — `@openclaw/` is reserved for official plugins)
- **Community listing**: PR to [openclaw/openclaw](https://github.com/openclaw/openclaw) docs/plugins/community.md

### When to bump the version

- New tools added → minor bump
- Tool parameter changes, CLI arg mapping fixes → patch bump
- Breaking changes (renamed tools, removed tools) → major bump

### Plugin config

Optional `cliCommand` (default: `"fastmail"`) in OpenClaw workspace config. The CLI reads credentials from `~/.config/fastmail-cli/config.json` — no tokens needed in plugin config.

## Local Development

1. Copy `.dev.vars.example` to `.dev.vars` and fill in credentials
2. Run `npm start`
3. Test at `http://localhost:8788/mcp`

Use MCP Inspector for testing:
```bash
npx @modelcontextprotocol/inspector@latest
# Enter http://localhost:8788/mcp and authenticate
```

## Adding New Tools

1. Register the tool in `src/tools.ts` inside `registerAllTools`, guarded by `shouldRegister("tool_name")`, with `server.tool(...)` or `server.registerTool(...)` (the latter when it needs `_meta`). Every surface (`/mcp` and `/mcp/code`) registers through this one function. Input schemas go through `strictShape` automatically, so unknown parameters are rejected without extra work.

2. Add a `TOOL_LEVELS` entry in `src/access-levels.ts` (Read, Write or Send; `test/access-levels.test.ts` fails without it), a `TOOL_CATEGORIES` entry in `src/permissions.ts` (drives role filtering) and a `TOOL_ANNOTATIONS` entry in `src/tool-annotations.ts` (read-only, write, destructive or send hints). `test/tool-annotations.test.ts` fails if either is missing.

3. If the tool returns email, contact or calendar content, add it to `EXTERNAL_DATA_TOOLS` in `src/prompt-guard.ts` and return its data through `ctx.guardResponse(...)` so it is datamarked.

4. MCP Apps tools, `ui://` resources and tool `_meta.ui` links must be gated on `server.appsEnabled`. Code Mode and 2026-07-28 clients without the `io.modelcontextprotocol/ui` extension register without apps.

5. Describe the tool in a skill under `skills/mcp/`, with an example, and run `npm run build:skills`. `test/skills.test.ts` fails if no skill names the tool, and it runs each example against `test/helpers/fake-fastmail.ts`, so add new JMAP methods there. How the skill text is written: [docs/internals.md](docs/internals.md#skills).

6. If the tool needs JMAP functionality, add the method in `src/jmap-client.ts`.

7. Update the `check_function_availability` function list in `src/tools.ts`, and README.md.

## Debugging

- **Cloudflare Dashboard**: Workers & Pages → fastmail-mcp-remote → Logs
- **Local logs**: Visible in terminal when running `npm start`
- **MCP Inspector**: Best tool for testing individual MCP tools

## Key Files

- `wrangler.jsonc` - Cloudflare Worker configuration (bindings, KV, Durable Objects)
- `.dev.vars` - Local development secrets (not committed)
- `.dev.vars.example` - Template for local secrets

## Code Hygiene

- **Config files** (`wrangler.jsonc`, `wrangler.toml`, `*.d.ts`, `.env*`, `*.json`): No real email addresses - use `wrangler secret put` for PII
- No hardcoded user paths (`/Users/[name]/`) - use `${HOME}` or env vars
- No API keys or secrets in code - use environment variables or Cloudflare secrets
- No phone numbers or PII in examples - use generic placeholders
- Excluded from checks: `.dev.vars.example`, `Co-Authored-By` lines, `CHANGELOG.md`

## Known Limitations

### MCP SDK Pin Must Match Agents SDK

`agents`, `@modelcontextprotocol/sdk`, `@modelcontextprotocol/client`, and `@modelcontextprotocol/server` are pinned to exact versions in `package.json`. Agents declares exact MCP peer versions, so update all four together. The compatible set is Agents 0.38.1, SDK 1.32.2, and client/server 2.6.0. The skills extension needs client/server 2.4.0 or later, and its wiring (`extensions` in the `McpServer` options) is still marked experimental, so read the release notes for it. Independent MCP updates can fail `npm ci` with ERESOLVE or install incompatible `McpServer` types (TS2416).

**When upgrading:** Inspect `npm view agents@<version> peerDependencies --json`, match all three MCP pins, then run clean `npm ci`, `npm ls agents @modelcontextprotocol/sdk @modelcontextprotocol/client @modelcontextprotocol/server`, tests, typechecking, and the plugin pack smoke. Verify the stateless `/mcp` transport with both a 2025-era and a 2026-07-28 client in local workerd before landing (the session Durable Object transport is retired).

### No JMAP Sieve/Rules API

Fastmail does not expose `urn:ietf:params:jmap:sieve`, so mail rules cannot be managed through this server. Details and workarounds: [docs/internals.md](docs/internals.md#no-jmap-sieverules-api-as-of-january-2026).

## Cloudflare

`CLOUDFLARE_ACCOUNT_ID` comes from `~/.claude/settings.json`; no prefix needed. The `cloudflare@cloudflare` plugin is enabled for this repo (use its `wrangler` skill).

## Clawpatch

State lives in `.clawpatch/` (gitignored, never commit). Quick start from a fresh checkout: [tools/clawpatch/README.md](tools/clawpatch/README.md); cross-repo workflow: the shipyard-clawpatch skill. Repo specifics:
- Run `tools/clawpatch/sync-features.sh` before a review. `clawpatch map` misses routes, tools, library modules, CLI subcommands and `openclaw-plugin/`, so curated features live in `tools/clawpatch/features/`.
- `.clawpatch/config.json`: `commands.typecheck: "npm run type-check"`, `commands.test: "npm run test"`, `git.requireCleanWorktreeForFix: true`, `review.minConfidenceToFix: "medium"`.
- Feature schema, stable IDs, high-signal areas and report filters: [tools/clawpatch/README.md](tools/clawpatch/README.md).

## Gotchas

- **Public repo, no PII in tracked files.** `wrangler.jsonc` (account ID, custom domain, KV IDs) and `worker-configuration.d.ts` are gitignored; `wrangler.jsonc.example` is the tracked template. Never put emails, domains, account IDs or team names in tracked files. Secrets go through `wrangler secret put`; local dev uses `.dev.vars`. If PII slips in, scrub history with `git filter-repo --replace-text` plus `--message-callback`.
- **Type-checking needs `worker-configuration.d.ts`.** It is gitignored; generate it with `npx wrangler types`. Without the local `wrangler.jsonc`, deploy through the Cloudflare Builds MCP (`builds.mcp.cloudflare.com`) instead.
- **Turndown in Workers** (`src/html-to-markdown.ts`): Turndown's CJS build needs `@mixmark-io/domino` and its browser build needs `window.DOMParser`; neither works in Workers. Parse with `linkedom`'s `parseHTML()` and pass `document.body` to `turndown.turndown()`. `HTMLElement` is not in the Worker types, so use a local `DomNode` interface cast to `TurndownService.FilterFunction`.
- **MCP response format depends on the lane.** The native 2026-07-28 lane answers with `application/json` (including `tools/list`, asserted in `test/mcp-route.test.ts`); it opens an SSE stream only when a handler emits messages before its result. The 2025-era legacy lane (Cloudflare's `agents` SDK, stateless) can answer with `text/event-stream` (`event: message\ndata: {...}`). Anything that inspects responses must branch on `Content-Type` and parse `data:` lines only for SSE, as `readJsonRpc()` in `test/mcp-route.test.ts` does. Tools are filtered by role at registration time (`getVisibleTools`), not by rewriting responses.
- **Memos are emails.** Fastmail stores a memo as an email in the mailbox with `role: "memos"`, linked to its target by an `In-Reply-To` header with the target's `messageId`, no recipients, `from` the user, and the target's subject. There is no memo API: use `Email/set` and `Email/query` (`filter: { inMailbox: memosMailboxId, header: ['In-Reply-To', targetMessageId] }`). Set keywords `{ $seen: true, $memo: true }`; without `$memo` it renders as a threaded reply instead of a yellow memo. Tools: `create_memo`, `get_memo`, `delete_memo` in `src/tools.ts`, JMAP calls in `src/jmap-client.ts`.
- **JMAP bodies.** `getEmailById()` and `getThread()` fetch both text and HTML with `fetchTextBodyValues` and `fetchHTMLBodyValues`. Read `bodyValues[partId].value`, with `partId` from `textBody[0].partId` or `htmlBody[0].partId`.
- **`update_draft` never rebuilds a quote.** `src/draft-body.ts` finds the quote or forward in the draft by the structure that `reply_to_email` and `forward_email` write, and keeps it. It fails closed: there must be exactly one place, and the plain text and the HTML must name the same message there. "No quote" needs a complete body without any sign of a quote, forward or reply. The signs include the form of the text (`looksForwarded`), because no list of languages is complete. Never search for normalized text to find a place again: carry the offset. `hasQuoteSigns` is the one check for the part that an edit replaces. It is "strict" in a draft without a quote, where `excludeQuote` is a way on. It is "strong" above a recognized quote, where a normal note ("Please bring:" with a list, a signature) must stay editable and the old note in the answer covers what the check misses. Only message IDs prove which email a quote comes from. The answer returns the complete replaced text (`replacedTexts`) to connections that can read mail; never log it. In all other cases the tool refuses before any change. `replyQuoteHtml` and `forwardBlock` in that file write the structure, so change the finder with them, and keep finding older drafts. `test/update-draft.test.ts` has a table of each draft state and input: add a row for a new one. `test/update-draft-generated.test.ts` checks general rules on combinations.
- **Content warnings go through `warnings`, never only into the answer text.** `prepareSendApproval` stores them, and the answer, the elicitation, the review page and the review card show them before the user approves (`test/approval-warnings.test.ts`). Give them to each early return of a send tool.
- **Replies go through `reply_to_email`, never `create_draft`.** Draft is its default (`sendImmediately: false`); pass `sendImmediately: true` only when the user explicitly asked to send now, and confirm first. Use `replyAll: true` only when the user chose reply all. `create_draft` is for net-new email only: a reply built with it (even with `inReplyTo`/`references`) reaches the recipient as an orphan email with no quoted source and poor threading. The rules for replies, forwards, draft edits, sending and safety live once in `skills/shared/` and are built into the MCP, CLI and OpenClaw skills; never edit them between the `<!-- shared:... -->` marks. When editing tool descriptions (`src/tools.ts`) or skill files, keep the "never use create_draft for replies" warnings and the "Replies: Critical Rules" section, and keep `inReplyTo`/`references` on `create_draft` and `send_email` labelled advanced-only.
