# Changelog

All notable changes to the Fastmail MCP Remote worker are documented here.
The NPM-published CLI (`fastmail-cli`) versions independently — see
`openclaw-plugin/CHANGELOG.md` or the NPM release history for its changes.

This project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Added
- An access screen with Read, Write and Send levels, shown after sign-in and
  before the authorization code is made, also for `/get-token`. The levels are
  stored on the connection and checked together with the account config on every
  path. Connections that exist keep the rights of their account until you remove
  them. See **Access Levels** in README.md.
- Connections with levels have KV names of their own, so an older version refuses
  them after a rollback.
- Sign-in, the access screen and the send review page are bound to the browser
  that started them, and the Access sign-in uses a nonce.
- Nine skills on `/mcp` with the MCP skills extension, and a short `instructions`
  text for clients without it. Both name only tools that the connection can use.
- `npm run dev:fake` runs the Worker with a fake Fastmail, without an account.
- `check_function_availability`, `fastmail auth` and `fastmail permissions` show
  the levels of the connection.

### Fixed
- `update_draft` keeps the quoted original that is in the draft. Before, it built the
  quote again from the source email: text that the user had taken out came back, and
  the quote was lost when the source was gone. If it is not certain where the message
  ends and a quote begins, or if the text is not complete, the draft is not changed.
  This is also so for a reply draft without a quote: pass `excludeQuote: true` with the
  complete text. `replyToEmailId` adds a quote only to a draft that is not a reply and
  has none, and it does not replace a quote. Only message IDs show that a quote comes
  from that email. A forward in another language, or a text that only looks like one,
  is not changed either.
- A send that waits for approval says what is different in the message, for example a
  picture that was left out: in the answer, the question of the client, the review page
  and the review card. Such a reply needs the review page.
- After each change of a draft text, the answer of `update_draft` has the old text
  that was replaced, if the connection can read mail. It has the plain text and the text
  of the HTML, if they are not the same. In Code Mode, the draft is not changed if this
  answer would be too long.
- `forward_email` without files keeps only pictures that are marked inline, or that an
  `<img>` displays. A file that only a link or a style names is left out, with a warning.
  `send_copy` is refused if Fastmail gives only a part of the text.
- `reply_to_email`, `forward_email` and `update_draft` quote all texts of the original,
  for example before and after a picture. Before, it was only the first one. If Fastmail
  does not give the complete text, the answer says so, and nothing is sent directly.
- Header values are treated as text in HTML quotes.
- `update_draft` keeps the Reply-To address of a draft, and warns when formatting or
  pictures in the text are lost.
- `fastmail updates` says when its list is not complete.

### Changed
- `update_draft` can add files without `body`. The message then stays as it is, or the
  draft is not changed, for example when it has a picture that no `<img>` displays.
- MCP packages: client and server 2.6.0, sdk 1.32.2, agents 0.38.1.
- The CLI and OpenClaw skills take the shared rules for replies, forwards, draft
  edits, sending and safety from `skills/shared/`.
- `INLINE_REPLY_APPROVAL` is now off by default, and `on` no longer turns it on.
  The server cannot tell a click in the review card from a call by the model, so
  every reply goes through the review page. `trust-client` turns it back on.
- Action URLs, attachment links and send approvals stop working when the
  connection that made them is removed or loses the right. The send review page
  no longer opens then either.
  When the rights cannot be read for a moment, nothing is used up and the answer
  says to try again; the access screen does the same.
- The send review page says how many minutes are left, not a time in UTC.
- The access screen names what the account has turned off, and describes only the
  rest.
- Attachment links made by the version before this one (5 minutes at most) stop
  working with the upgrade.
- `create_calendar_event` with `participants` also needs the Send level, and an
  account that has Send turned on.
- The send review page labels Cc and Bcc, and says "Draft changed" when the draft
  was edited, sent or deleted, also when Fastmail gave it a new id.
- `/register` refuses a `client_name` over 1000 characters.

### Removed
- The `FastmailMCP` session Durable Object, its `MCP_OBJECT` binding and the
  unused `filterToolsListResponse`, `filterSseToolsListResponse` and
  `checkMcpPermissions` helpers. The stateless `/mcp` server has served every
  protocol era since the 2026-07-28 upgrade, so nothing routed to them.
  **Deploy note:** add a migration with a new tag and
  `"deleted_classes": ["FastmailMCP"]` to your `wrangler.jsonc` and remove the
  `MCP_OBJECT` entry from `durable_objects.bindings`, as in
  `wrangler.jsonc.example`. The deploy preflight now rejects a binding to a
  deleted class.

### Fixed
- An inline picture, sound or video that JMAP lists only in the body is now on the
  send review page, and stays with forwards, copies and edited drafts.
- Every email action URL has its own signature, so two connections can no longer
  share one.
- Attachment downloads return a safe local basename and URL without generating
  shell commands from received filenames.
- Session revocation now blocks all issued access tokens through their shared
  refresh record, including direct tokens issued for headless sign-in. Legacy
  unlinked access tokens require renewal or sign-in.
- Reviewed sends recheck the current user allowlist before draft access or claim.
- Inbox updates request accurate query totals and report unavailable totals as
  unknown. Email and memo rendering keeps all available body parts, and CLI text
  responses ending in JSON retain their preceding content. HTML cleanup preserves
  ordinary MSO-looking text, substantive legal text and actionable footer links.
- Multipart Markdown rendering respects each part's MIME type and preserves plain
  text verbatim. Suggested filenames replace Windows device basenames. The plugin
  pack smoke check accepts npm's array and package-keyed JSON output.
- The approval page no longer says a send "cannot be retried" when it failed
  before anything was claimed. It now says nothing was sent and links back to
  the review page to try again. Uncertain sends still tell you to check Sent
  first.
- The send review card re-enables **Send** after an error only when the
  approval is still pending or approved and the send was not uncertain. A
  "could not reach Fastmail" message now clears on the next successful status
  refresh. Inline **Send** is also hidden once the approval has expired.
- The Sent-mailbox recipient lookup for inline approval now sorts newest first,
  so its 20-message cap keeps the most recent sends.

### Added
- Inline approval of low-risk replies in the MCP Apps send review card. A
  `reply_to_email` approval whose recipients are all your identities or people
  in your Sent mailbox (no Bcc, no attachments, at most 10 recipients) shows a
  **Send** button backed by the app-only `ui_approve_send` tool. It uses the
  same guarded path as the approval page. Only messages you sent count (from
  one of your identities, not a draft), and only 2026-07-28 clients that
  declare MCP Apps support get the inline button. `INLINE_REPLY_APPROVAL=off`
  disables it. Other sends still use the **Review & approve** page.
- Server-enforced approval for all outbound email paths. Sends are prepared as
  Fastmail drafts and require a short-lived, authenticated browser approval.
- MCP 2026-07-28 stateless URL elicitation with signed request state, plus
  authenticated URL results for Code Mode, CLI, OpenClaw, and older clients.
- One-time Durable Object approval state and exact draft-content binding.
- A single stateless MCP server on `/mcp` serves both 2025-era and 2026-07-28
  clients. The `FastmailMCP` Durable Object is no longer routed; its removal
  is pending a soak period.
- Private cache hints on read responses.
- Form elicitation to confirm `bulk_delete` and `bulk_move` on 25 or more
  emails, for clients that support it.
- MCP Apps: an in-chat send review card and an email reader view
  (`ui_get_send_review`, `ui_get_email_view`, app-only tools) with read, flag,
  archive and draft-reply actions.
- Live client compatibility test (`test/mcp-compat.integration.test.ts`),
  skipped unless `FASTMAIL_MCP_TEST_URL` and `FASTMAIL_MCP_TEST_TOKEN` are set.

### Changed
- `move_email`, `bulk_move` and archive action URLs refuse to move mail into
  the Sent mailbox, so Sent only holds mail you sent.
- Every tool now carries MCP annotations (read-only, destructive, idempotent,
  open-world). Outbound tools advertise write/destructive, non-idempotent,
  open-world so supporting clients can apply native approval policies.
- The CLI now uses `@modelcontextprotocol/client` 2.3.1 with automatic version
  negotiation. It answers elicitation prompts only on an interactive TTY.
- `/mcp` accepts browser `Origin` headers (such as claude.ai) on both protocol
  eras. Every request is Bearer-validated, so the SDK Origin allowlist is off.
- Cc and Bcc addresses are now included in direct-send SMTP envelopes.
- `send_email`, `send_copy`, `reply_to_email` and `forward_email` failures now
  set `isError`. Draft results carry `{ draftId, status: "draft" }` and direct
  sends carry `{ status: "sent" }`, so the send review card shows a saved
  draft, a completed send or the error instead of "No approval".
- Client registration TTL now slides whenever a client proves it is in use — both
  token grants and any request that validates a bearer token — so a client keeps
  its registered `redirect_uris` enforced instead of silently falling back to
  host-allowlist matching after 90 days. Covers the CLI, which keeps only an
  access token and never re-hits the token endpoint. Unused registrations still
  expire on the original bound; an actively used one now has no ceiling, so
  `ttl_refreshed_at` on each record makes forgotten clients auditable.

### Fixed
- The CLI now strips the prompt-guard warning that precedes suspicious fields.
  Its pattern never matched the server's wording, so the warning leaked into
  terminal and OpenClaw output.
- CLI tool errors no longer print as `Error: Error: ...`.
- Permission-denied tool results are now flagged `isError`, so the CLI exits
  non-zero instead of printing the denial as ordinary output.

## [1.12.0] - 2026-04-18

### Added
- **Code Mode endpoint** (`/mcp/code`) via Cloudflare Dynamic Workers — wraps
  all Fastmail tools into a single `code` tool, letting the LLM chain
  operations in one sandboxed V8 execution instead of 29+ round-trips.
- **Search + execute Code Mode pattern** — replaces the initial typed-API
  shape with a discovery/invocation split that scales better as the tool
  surface grows (#40).
- **Token-efficient MCP response format** — compact text encoding cuts
  payload size 5–7× versus the verbose default shape (#30).
- **Plugin approval gates for sensitive tools** — `send_email`,
  `bulk_delete`, and other mutating operations now require explicit
  approval through the plugin's approval hook (#38).
- **MCP elicitation-based send confirmation** — uses the MCP elicitation
  capability for interactive confirmation before dispatch (#36); made
  opt-in when `agents` 0.9.0 changed default behavior (#41).
- **Sliding-window token renewal** — server refreshes tokens proactively
  before expiry so active sessions don't break mid-operation.
- **`X-Token-Expires-At` response header** — lets the CLI track
  server-side renewals and avoid stale-token surprises (#43).
- Homepage improvements: terminal-mockup hero, dynamic version badge with
  GitHub API fallback, and "Star on GitHub" / Sponsor buttons.

### Changed
- **OpenClaw plugin migrated to `definePluginEntry`** SDK shape (#35).
- **Agents SDK** upgraded to 0.9.0; send confirmation flow made opt-in to
  preserve prior behavior (#41). Intermediate bump to 0.7.6 (#31).
- Hook registration switched from `api.registerHook()` to typed `api.on()`.
- Cloudflare MCP servers consolidated: product-specific servers replaced
  with the Code Mode API server, and leftover duplicates removed.

### Fixed
- **`GET`/`DELETE` on `/mcp` no longer hang the Worker** — these verbs are
  now explicitly rejected instead of tying up the request (#39).
- **Loopback `redirect_uri` validation ignores port** per RFC 8252 §7.3,
  so ephemeral CLI callback ports no longer fail OAuth validation.
- **Token-renewal KV write wrapped in try/catch** — a KV failure during
  refresh no longer takes down the request.
- `openclaw` moved from `peerDependencies` to `dependencies` so plugin
  installs resolve cleanly without host-side coordination.

### Infrastructure
- **NPM trusted publishing (OIDC)** replaces the long-lived `NPM_TOKEN`
  secret for CLI releases.
- **Automated CLI publish workflow** triggers on `fastmail-cli-v*` tags.
- **Version Consistency workflow** — placeholder for future drift checks
  between root and `openclaw-plugin/` versions.
- CI now installs deps before `tsc --noEmit` verification.
- OpenClaw compat range and build metadata declared in plugin manifest.

## [1.11.0] - 2026-03-05

Prior releases — see `git log v1.0.0..v1.11.0` for history. Notable
themes across this range: JMAP client buildout, contacts/calendar
support, memos (yellow-highlight email annotations via `$memo` keyword),
HTML→Markdown conversion using Turndown + linkedom in Workers, the
initial OpenClaw plugin publish to NPM as `fastmail-cli`, and Cloudflare
Access OAuth with per-user allowlist.

[1.12.0]: https://github.com/omarshahine/fastmail-mcp-remote/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/omarshahine/fastmail-mcp-remote/releases/tag/v1.11.0
