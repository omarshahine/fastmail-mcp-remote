# Fastmail Remote

Fastmail has a powerful API ([JMAP](https://jmap.io/)) and supports IMAP, but it doesn't offer a native [MCP](https://modelcontextprotocol.io/) server. That means AI assistants like Claude, Copilot, and OpenClaw can't talk to your Fastmail account out of the box.

**Fastmail Remote bridges this gap.** It's a remote MCP server that runs on Cloudflare Workers, translating MCP tool calls into Fastmail JMAP API requests. Your Fastmail API token is stored as an encrypted Cloudflare secret, and all access is protected by [Cloudflare Zero Trust](https://developers.cloudflare.com/cloudflare-one/) authentication. You deploy it once, and any MCP client can connect via OAuth.

### Client Interfaces

- **Any MCP client** (Claude.ai, Claude Code, GitHub Copilot) connects directly to the Worker via OAuth
- **[Fastmail CLI](cli/)** — a local command-line tool that calls the Worker and formats responses as compact text, saving 5-7x tokens
- **[Fastmail CLI for OpenClaw](openclaw-plugin/)** — an OpenClaw plugin (37 agent tools) published as [`fastmail-cli` on npm](https://www.npmjs.com/package/fastmail-cli)

## Architecture

```
┌─────────────┐     OAuth        ┌──────────────────────┐      API Token      ┌──────────────┐
│  Claude.ai  │  ───────────►    │  Cloudflare Worker   │  ────────────────►  │   Fastmail   │
│ (MCP Client)│  (CF Access)     │  (Remote MCP Server) │  (stored as secret) │     API      │
└─────────────┘                  └──────────────────────┘                     └──────────────┘

┌─────────────┐   Bearer Token   ┌──────────────────────┐      API Token      ┌──────────────┐
│ fastmail CLI│  ───────────►    │  Cloudflare Worker   │  ────────────────►  │   Fastmail   │
│   (local)   │  (PKCE OAuth)    │  (Remote MCP Server) │  (stored as secret) │     API      │
└─────────────┘                  └──────────────────────┘                     └──────────────┘
```

## Fastmail CLI

A token-efficient CLI that calls the remote MCP server and formats responses as compact text, saving 5-7x tokens compared to raw MCP tool calls.

### Quick Start

```bash
# Add alias to ~/.zshrc
alias fastmail="/path/to/fastmail-mcp-remote/cli/bin.sh"

# Authenticate (one-time, tokens last 30 days)
fastmail auth --url https://your-worker.example.com --team yourteam
fastmail auth status     # Shows authenticated user, token expiry
fastmail auth logout     # Remove cached credentials

# Headless auth (SSH / no-browser environments)
fastmail auth --headless --url https://your-worker.example.com
# Prints a URL to open in any browser, then paste the token back
```

### Commands

```bash
# Inbox & reading
fastmail inbox                          # 10 most recent inbox emails
fastmail inbox --limit 20               # More emails
fastmail email <id>                     # Read email (markdown format)
fastmail email thread <threadId>        # Full conversation thread

# Searching
fastmail email search "query"           # Text search
fastmail email search "invoice" --from billing@example.com

# Composing
fastmail email send --to user@example.com --subject "Hi" --body "Hello!"
fastmail email draft --to user@example.com --subject "Draft" --body "..."
fastmail email reply <id> --body "Thanks!" --send

# Actions & bulk
fastmail email read|unread|flag|unflag|delete <id>
fastmail bulk read|delete|flag <id1> <id2> <id3>

# Mailboxes, contacts, calendar
fastmail mailboxes
fastmail contacts
fastmail calendars
fastmail events

# Memos (private notes)
fastmail memo <emailId>
fastmail memo create <emailId> --text "Note"
fastmail memo delete <emailId>
```

All commands support `--json` for raw JSON output.

### CLI Structure

```
cli/
├── main.ts              # Entry point, commander setup
├── mcp-client.ts        # MCP SDK client (StreamableHTTPClientTransport)
├── auth.ts              # PKCE OAuth flow + token caching
├── formatters.ts        # Compact text output formatters
├── commands/
│   ├── email.ts         # Email, bulk, mailbox, account commands
│   ├── contacts.ts      # Contact commands
│   ├── calendar.ts      # Calendar commands
│   └── memo.ts          # Memo commands
└── skill.md             # Claude Code skill documentation
```

## Available Tools

### Email
- `list_mailboxes` - List all mailboxes
- `list_emails` - List emails from a mailbox
- `get_email` - Get a specific email by ID (includes threading: messageId, inReplyTo, references, threadId)
- `send_email` - Send an email (supports attachments and reply threading)
- `create_draft` - Create a draft email (supports attachments and reply threading)
- `update_draft` - Edit an existing draft's body, or only add files. The replacement draft gets a new ID and keeps existing attachments and the quoted or forwarded message that is in the draft.
- `reply_to_email` - Reply to an email with automatic threading, quoting, and optional file attachments
- `forward_email` - Forward an email with a standard forwarded-message header, the original body, and its attachments (like Fastmail's forward button)
- `search_emails` - Search emails
- `get_recent_emails` - Get most recent emails
- `mark_email_read` - Mark email as read/unread
- `delete_email` - Delete an email (move to trash)
- `move_email` - Move email to different mailbox
- `get_email_attachments` - Get attachment list
- `download_attachment` - Get attachment download URL
- `advanced_search` - Advanced email search with filters
- `get_thread` - Get all emails in a thread
- `get_mailbox_stats` - Get mailbox statistics
- `get_account_summary` - Get account summary
- `bulk_mark_read` - Mark multiple emails read/unread
- `bulk_move` - Move multiple emails
- `bulk_delete` - Delete multiple emails
- `flag_email` - Flag or unflag an email
- `bulk_flag` - Flag or unflag multiple emails
- `get_inbox_updates` - Get inbox changes since a previous state (incremental sync)
- `create_memo` - Add a private note (memo) to an email, rendered as a yellow inline annotation in Fastmail
- `get_memo` - Get the memo attached to an email
- `delete_memo` - Delete a memo from an email
- `generate_email_action_urls` - Generate HMAC-signed URLs for email archive/delete actions (24h expiry, single-use)
- `ui_get_send_review` - App-only: data for the send review card (recipients, subject, sanitized preview, approval status). Hosts that honor MCP Apps visibility hide it from the model; other hosts may show it. Its results are datamarked either way. Never registered on Code Mode
- `ui_get_email_view` - App-only: data for the email reader (headers, read and flag state, sanitized previews for one email or a whole thread, archive mailbox). Hosts that honor MCP Apps visibility hide it from the model; other hosts may show it. Its results are datamarked either way. Never registered on Code Mode

### Skills

`/mcp` also serves [Agent Skills](https://agentskills.io/) with the MCP skills extension (`io.modelcontextprotocol/skills`). They teach a model how to use the tools well: when to use which one, complete examples, limits, and what to do after an error.

| Skill | What it covers |
|---|---|
| `fastmail-reply-forward` | Reply, reply all, forward and send a copy, as a draft first |
| `fastmail-write-format` | New email, Markdown and HTML, sender, editing a draft |
| `fastmail-attachments` | Add files to an email or an existing draft, list and download files |
| `fastmail-search-read` | Find and read email and threads, and see what is new |
| `fastmail-sort-cleanup` | Read marks, flags, moves, Trash and bulk changes |
| `fastmail-calendar` | See and add events |
| `fastmail-contacts` | Look up people |
| `fastmail-memos` | Private notes on an email |
| `fastmail-account-access` | What a connection may do, and what to do after "Permission denied" |

- **The text fits the connection.** It names only tools that the connection can use, so a connection without Send is not told to send. The text is advice: each call is still checked, and the send approval mode of the server still applies.
- **Clients without skills support** get a short `instructions` text with the most important rules and the addresses of the skills, which they can open as normal resources. Their tools do not change.
- Code Mode (`/mcp/code`) serves no skills.

### MCP Request Limits

Both `/mcp` protocol variants and `/mcp/code` accept at most **36 MiB of JSON per request**, counted from the incoming stream before parsing. This accommodates one supported 25 MiB attachment encoded as base64, with over 2 MiB left for the envelope and message. Multiple attachments share the aggregate request budget; split larger workloads across calls. Oversized requests return HTTP 413.

Tool arguments may contain at most **10,000 array elements and object members in total**, including nested values. Strings count as one member regardless of length, so attachment data does not exhaust this element budget. The same limit applies to tool calls generated inside Code Mode, before tool schema validation. Split larger bulk operations across calls.

### Email Body Formats

The `send_email`, `create_draft`, and `reply_to_email` tools support three body formats:

| Parameter | Format | Description |
|-----------|--------|-------------|
| `textBody` | Plain text | Simple text content |
| `htmlBody` | HTML | Rich HTML content |
| `markdownBody` | Markdown | GitHub-flavored Markdown (auto-converted to HTML) |

At least one body format is required. If `markdownBody` is provided, it takes precedence over `htmlBody`.

**Example with Markdown:**
```json
{
  "to": ["recipient@example.com"],
  "subject": "Meeting notes",
  "markdownBody": "# Meeting Summary\n\n- Point 1\n- Point 2\n\n**Action items:**\n1. Review proposal\n2. Send feedback"
}
```

### Sending Emails with Attachments

Both `send_email` and `create_draft` support file attachments. Attachments are passed as an array of objects with base64-encoded content:

```json
{
  "to": ["recipient@example.com"],
  "subject": "Document attached",
  "textBody": "Please see the attached file.",
  "attachments": [
    {
      "filename": "report.pdf",
      "mimeType": "application/pdf",
      "content": "<base64-encoded-file-content>"
    }
  ]
}
```

**Attachment limits:**
- Maximum file size: 25MB per attachment
- Supported: Any file type (PDF, images, documents, etc.)

**Validation:**
- Filenames are validated to prevent path traversal attacks
- MIME types must be in valid `type/subtype` format
- Base64 content is validated before upload

### Replying to Emails

The `reply_to_email` tool provides a convenient way to reply to emails with proper threading and quoting, just like Fastmail's reply button:

```json
{
  "emailId": "abc123",
  "body": "Thanks for the information!",
  "replyAll": false,
  "sendImmediately": false
}
```

**Parameters:**
| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `emailId` | string | required | ID of the email to reply to |
| `body` | string | required | Your reply message (plain text) |
| `htmlBody` | string | optional | Your reply message (HTML) |
| `markdownBody` | string | optional | Your reply message (Markdown, auto-converted to HTML) |
| `attachments` | array | optional | Files to attach. Each needs `filename`, `mimeType`, and base64-encoded `content` (max 25 MB per file). |
| `replyAll` | boolean | `false` | Reply to all recipients (sender + CC) |
| `sendImmediately` | boolean | `false` | Request a send through the configured approval flow or leave the reply as a draft |
| `excludeQuote` | boolean | `false` | Skip quoting the original message |

Replies with attachments use the browser review page when send approval is required.

**What it handles automatically:**
- **Recipients**: Uses `replyTo` or `from` address; `replyAll` includes CC recipients
- **Subject**: Adds "Re:" prefix if not already present
- **Threading**: Sets `inReplyTo` and `references` headers for proper threading
- **Quoting**: Formats quoted original in Fastmail style with attribution line

### Editing Drafts

Use `update_draft` with the current draft ID and your complete revised message. It returns a new draft ID. For replies and forwards, provide your own message text. The quoted or forwarded message that is in the draft stays beneath it, unchanged, also when you made it shorter or deleted the original email.

The tool changes the text only if it is certain where your message ends and the quote begins, or if the draft has no sign of a quote, a forward or a reply in any language. In all other cases it changes nothing and says so:

- Another mail app saved the draft, so the quote looks different.
- It is a reply draft without a quote.
- Your message has a second quote, lines with ">", a forward heading (also a line of dashes with text, or "From: ..." and "Subject: ..." lines), or a line such as "On ... wrote:".
- A new draft, or another draft without a quote, has lines that only look like a quote or forward: a line of dashes, a line that ends with ":" and then text or a list, or lines such as "Phone: ..." and "Email: ..." together with an address or a date. Above a recognized quote, such lines are fine and the quote stays.
- A new draft has a subject such as "Fwd: ..." or "WG: ...".
- The draft has only HTML and a quote, or it has several texts, for example around a picture.
- Fastmail did not give the complete text.

Then edit the draft in Fastmail. If the complete old text can go, pass the complete new text with `excludeQuote: true` (not for the last case).

The rules can miss a quote in a form that nobody thought of. So after each change of the text, the answer has the old text that was replaced, marked as data, and it can be put back. It has all text that the draft showed, but not the formatting, link addresses and pictures. If the plain text and the HTML of the draft are not the same, it has both. A connection that cannot read mail does not get this text. In Code Mode, a draft is not changed if the answer with its old text would be too long.

To only add files, leave out `body`: the message stays as it is. If the draft has a picture that no `<img>` of its HTML displays, or several texts, add the file in Fastmail.

| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `draftId` | string | required | ID of the draft to edit |
| `body` | string | optional | Revised message in plain text. Leave it out to only add files. |
| `htmlBody` / `markdownBody` | string | optional | Formatted message body. Markdown takes precedence. |
| `attachments` | array | optional | Additional files with `filename`, `mimeType`, and base64-encoded `content` (max 25 MB per file). Existing attachments are kept. |
| `replyToEmailId` | string | optional | Only for a draft that is not a reply and has no quote: the email whose complete text is added as the quote. A quote that is in the draft is kept if the message IDs show that it comes from this email. In all other cases nothing is changed. |
| `excludeQuote` | boolean | `false` | Replace the complete old text, with any quoted or forwarded message in it |

### Forwarding Emails

The `forward_email` tool forwards a message the way a mail client does. Don't rebuild a forward by hand with `send_email`: that retypes the original, loses its formatting, and drops attachments.

```json
{
  "emailId": "abc123",
  "to": ["friend@example.com"],
  "markdownBody": "Thought you'd want to see this.",
  "sendImmediately": false
}
```

**Parameters:**
| Parameter | Type | Default | Description |
|-----------|------|---------|-------------|
| `emailId` | string | required | ID of the email to forward |
| `to` | string[] | required | Recipients |
| `cc` / `bcc` | string[] | optional | Additional recipients |
| `body` / `htmlBody` / `markdownBody` | string | optional | Your note above the forwarded message |
| `from` | string | optional | Sender identity |
| `includeAttachments` | boolean | `true` | Forward the original's file attachments (pictures in the text are kept: those marked inline, and those that an `<img>` displays) |
| `sendImmediately` | boolean | `false` | Send (through the approval flow) vs create draft |

**What it handles automatically:**
- **Subject**: Adds "Fwd:" unless it already starts with Fwd:/Fw:
- **Header**: A `---------- Forwarded message ----------` block with From, Date, Subject, To and Cc, one per line
- **Body**: All HTML and text parts of the original. If Fastmail does not give the complete text, the answer says so, and nothing is sent directly.
- **Attachments**: Re-referenced by blob ID, no re-upload
- **Editing**: `update_draft` on a forward draft keeps the forwarded block beneath your new note

Use `send_copy` instead when you want to resend the original unchanged, with no forward header.

### Email Threading (Low-Level)

For manual control over threading, `send_email` and `create_draft` support `inReplyTo` and `references` parameters, and `get_email` returns threading properties:

```json
{
  "to": ["sender@example.com"],
  "subject": "Re: Original subject",
  "textBody": "My reply...",
  "inReplyTo": ["<original-message-id@example.com>"],
  "references": ["<earlier-message@example.com>", "<original-message-id@example.com>"]
}
```

**Threading properties returned by `get_email`:**
- `messageId` - The email's Message-ID header
- `inReplyTo` - Message-IDs this email replies to
- `references` - Full thread chain of Message-IDs
- `threadId` - JMAP's internal thread identifier

### Memos (Private Notes)

Add private notes to emails that render as yellow inline annotations in Fastmail's UI. Memos are personal — only visible to you.

```json
{
  "emailId": "abc123",
  "text": "Follow up on this next week"
}
```

**How it works:** Memos are stored as special emails in a hidden Memos mailbox, linked to the target email via the `In-Reply-To` header. The `$memo` JMAP keyword triggers Fastmail's yellow annotation rendering.

| Tool | Description |
|------|-------------|
| `create_memo` | Add a memo to an email |
| `get_memo` | Read the memo on an email (returns text, date, memoId) |
| `delete_memo` | Remove the memo from an email |

### Identity
- `list_identities` - List sending identities

### Contacts
- `list_contacts` - List contacts
- `get_contact` - Get a specific contact
- `search_contacts` - Search contacts

### Calendar
- `list_calendars` - List all calendars
- `list_calendar_events` - List calendar events
- `get_calendar_event` - Get a specific event
- `create_calendar_event` - Create a new event (with guests it also needs the [Send level](#access-levels))

### Utility
- `check_function_availability` - Check available functions
- `generate_email_action_urls` - Generate pre-signed action URLs for email operations

## Setup Instructions

### 1. Create KV Namespace

```bash
npx wrangler login
npx wrangler kv namespace create "OAUTH_KV"
```

Copy the output ID and update `wrangler.jsonc`:
```jsonc
"kv_namespaces": [
  {
    "binding": "OAUTH_KV",
    "id": "<YOUR_KV_NAMESPACE_ID>"
  }
]
```

### 2. Configure Cloudflare Access

Create a Cloudflare Access SaaS application for OAuth:

1. Go to Cloudflare Zero Trust Dashboard → Access → Applications
2. Click **Add an application** → **SaaS**
3. Fill in:
   - **Application name:** `Fastmail MCP`
   - **Application type:** Custom
4. Configure OIDC settings:
   - **Auth Type:** OIDC
   - **Redirect URI:** `https://your-worker.example.com/mcp/callback`
5. Configure access policy to allow your users (e.g., email domain or specific emails)
6. Copy the **Client ID** and generate a **Client Secret**
7. Turn on **PKCE** for the application if it is offered. The Worker always sends an S256 challenge

Any login method of Access works, including a generic OIDC provider (for example one for Sign in with Apple). The Worker reads only the `email` claim that Access returns and compares it with `ALLOWED_USERS`. See [docs/deployment.md](docs/deployment.md#login-methods).

### 3. Configure Environment Variables

Add `ACCESS_TEAM_NAME` and `ALLOWED_USERS` as plaintext vars in your `wrangler.jsonc` (gitignored — PII stays local):

```jsonc
"vars": {
  "ACCESS_TEAM_NAME": "yourteam",
  "ALLOWED_USERS": "user1@example.com,user2@example.com",
  "SEND_APPROVAL_MODE": "required"
}
```

- **ACCESS_TEAM_NAME**: Your Cloudflare Zero Trust team name (the subdomain before `.cloudflareaccess.com`). Required: sign-in fails until it is set. The CLI's `--team` flag no longer selects the team.
- **ALLOWED_USERS**: Comma-separated list of email addresses allowed to access the server
- **SEND_APPROVAL_MODE**: Outbound mail policy. `required` is the default and server-enforced. `client` relies on the MCP client's tool approval UI. `off` sends directly.
- **INLINE_REPLY_APPROVAL**: Optional. `off` (default) requires the authenticated review page for every send. `trust-client` lets the send review card approve eligible replies inline. See [Inline approval of low-risk replies](#inline-approval-of-low-risk-replies).

Two optional vars tighten things further:

- **ALLOWED_REDIRECT_HOSTS**: Extra hostnames permitted as OAuth `redirect_uri` targets. Loopback (native/CLI clients) and the worker's own origin are always allowed; everything else must be an `https` host on this list. Defaults to `claude.ai,claude.com,anthropic.com`. Setting it **replaces** the defaults rather than adding to them.
- **ACTION_ALLOWED_ORIGINS**: Browser origins allowed to call the signed `/api/action/*` endpoints. Leave unset (`*`) if you open the reading-digest page from a local file, which sends `Origin: null`.

For local development, also add these to `.dev.vars` (gitignored).

> **Warning**: Deploying without the `vars` section in `wrangler.jsonc` will wipe all dashboard-set plaintext vars. Always keep `vars` in your local config.

### Outbound email approval

Send needs the [Send level](#access-levels). The approval belongs to the exact draft, the connection and the person that asked for it.

With `SEND_APPROVAL_MODE=required`, `send_email`, `send_copy`, and immediate replies never submit mail during the initial tool call. The server:

1. Creates a Fastmail draft containing the exact recipients, subject, body, and attachments.
2. Stores a ten-minute approval bound to the user, the connection and a digest of that draft.
3. Opens an authenticated review page through MCP URL elicitation when the client supports it, or returns the review URL in the tool result. If a part of the original is missing or could not be read, the answer, the question of the client, the page and the review card say so.
4. After approval, re-checks the user, the connection, its Send level, the account config and the draft digest, and then submits the draft once. Declined and expired approvals leave the draft unsent.

The server never asks for this approval with a form elicitation, because an agent can answer a form. A client's "accept" of the URL only means that it opened the page.

The review URL works with regular MCP, Code Mode, the CLI, and OpenClaw. MCP 2026-07-28 clients use the stateless multi-round-trip elicitation flow. Older and headless clients receive the authenticated URL in the normal tool result. Tool annotations also mark outbound tools as write operations for clients with native approval policies. Code Mode cannot expose annotations for its inner tools, so it always applies the server gate unless approval mode is explicitly `off`.

#### Send review card (MCP Apps)

On `/mcp`, the four send tools (`send_email`, `send_copy`, `reply_to_email`, `forward_email`) link to the `ui://fastmail/send-review.html` app. Hosts that support MCP Apps, such as claude.ai, render it next to the tool result. The card shows the approval status, From, To, Cc, Bcc, the subject, and a sanitized preview in a sandboxed iframe. It loads that data through the app-only `ui_get_send_review` tool, which returns the approval only to the user who created it, and refreshes every 5 seconds until the approval is sent, declined, or expired.

The card cannot approve anything. Its **Review & approve** button only opens the authenticated `/approve/send/:id` page, which is the place a send is approved. The exception is the optional setting described below. A reply or forward saved as a draft shows "Saved as draft. Nothing was sent.", a direct send (approval mode `off`) shows "Sent.", and a failed call shows its error.

#### Inline approval of low-risk replies

**Off by default.** The card and the model use the same client and the same token. A one-time value for the card would also pass through that client, so the server cannot tell your click from a call by the model in a client that ignores the app-only setting of a tool. With `INLINE_REPLY_APPROVAL=trust-client` you decide to trust your clients with that. The older value `on` no longer turns it on.

With `trust-client`:

A `reply_to_email` approval is marked eligible for inline approval when every To and Cc recipient is one of your identities or appears (exact match, ASCII case-insensitive) in the To, Cc or Bcc of a message in your Sent mailbox that you sent: it must come from one of your identities and must not be a draft. It must also have no Bcc, no attachments and at most 10 recipients, and any lookup error means not eligible. Inline **Send** is available only to clients on the 2026-07-28 protocol that declare MCP Apps support (the `io.modelcontextprotocol/ui` extension). 2025-era clients and Code Mode still get the review card where they support it, but never the inline **Send** button or `ui_approve_send`. For these replies the card shows a primary **Send** button and a secondary **Review in browser** link. **Send** calls the app-only `ui_approve_send` tool, which uses the same guarded path as the approval page: permission and draft-digest re-checks, single use, ten-minute expiry and duplicate-send protection. It refuses anything that is not eligible. `send_email`, `send_copy`, `forward_email` and replies to anyone outside that set keep the **Review & approve** page.

The flag is checked when the approval is created and again when it is approved, so turning it off also blocks approvals that already exist.

Because Sent decides who counts as known, `move_email` and `bulk_move` refuse to move mail into Sent ("Emails cannot be moved into Sent."). Moves to any other mailbox, including the email reader's **Archive** action, work as before.

Accepted risk with `trust-client`: a client that shows app-only tools to the model lets the model approve such a reply. Also, a compromised known contact, or prompt injection inside an existing thread, could get a reply sent to that contact without the review page. The recipient set is limited to people you have already emailed, but the body is not reviewed on the page.

Which clients get the apps:

- 2025-era clients (such as claude.ai today) get the `ui://` resources, the app-only tools and the tool `_meta.ui` links.
- MCP 2026-07-28 clients get them only when their request advertises the `io.modelcontextprotocol/ui` extension in its client capabilities. Clients without it, such as Claude Code, see neither the app-only tools nor the links.
- Code Mode (`/mcp/code`) registers no apps.

#### Email reader (MCP Apps)

`get_email` and `get_thread` link to the `ui://fastmail/email-reader.html` app. The reader loads the email or thread through the app-only `ui_get_email_view` tool and shows each message's From, To, date and subject, with the body in a sandboxed iframe. Bodies are sanitized first: scripts, forms and remote images are removed, and the preview's CSP only allows `data:` images, so opening an email in the reader never fires a tracking pixel.

Each message has four buttons:

| Button | What it does |
|--------|--------------|
| Mark read / Mark unread | Calls `mark_email_read` |
| Flag / Unflag | Calls `flag_email` |
| Archive | Calls `move_email` with the mailbox whose role is `archive`. Hidden when the account has none |
| Draft reply | Sends "Draft a reply to email <id>" to the chat. The model drafts it with `reply_to_email`, which creates a draft by default |

The buttons call the same tools the model uses, so the same per-user permissions apply. A failed action leaves the button state unchanged.

#### Client-side approval (defense in depth)

The server gate stands on its own — it does not trust the client. These settings
just add a native prompt in front of it, so a send is visible before the tool
call even happens.

Every tool carries MCP annotations (see `src/tool-annotations.ts`). The send
tools (`send_email`, `send_copy`, `reply_to_email`, `forward_email`) are
`readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`,
`openWorldHint: true`. Clients with native per-tool approval policies read those
annotations. In Codex, opt in explicitly (`~/.codex/config.toml`):

```toml
[mcp_servers.fastmail]
default_tools_approval_mode = "writes"

[mcp_servers.fastmail.tools.send_email]
approval_mode = "prompt"

[mcp_servers.fastmail.tools.send_copy]
approval_mode = "prompt"

[mcp_servers.fastmail.tools.reply_to_email]
approval_mode = "prompt"
```

Claude Code and Claude Desktop prompt for tool approval natively and need no
extra configuration.

`reply_to_email` is intentionally annotated conservatively: it prompts even when
it only creates a draft, because the same tool can send.

### 4. Get Fastmail API Token

1. Go to https://www.fastmail.com/settings/security/tokens
2. Create a new API token with the scopes you need (Email, Contacts, Calendars)
3. Copy the token

### 5. Configure Local Secrets

Create `.dev.vars` with your local development credentials:
```bash
ACCESS_CLIENT_ID="your-cloudflare-access-client-id"
ACCESS_CLIENT_SECRET="your-cloudflare-access-client-secret"
FASTMAIL_API_TOKEN="your-fastmail-api-token"
WORKER_URL="http://localhost:8788"
```

Note: `ACCESS_TEAM_NAME` and `ALLOWED_USERS` are configured in `wrangler.jsonc` vars, not in `.dev.vars`.

### 6. Test Locally

```bash
npm start
```

The streamable HTTP endpoint runs at `http://localhost:8788/mcp`.

Test with MCP Inspector:
```bash
npx @modelcontextprotocol/inspector@latest
# Open http://localhost:5173
# Enter http://localhost:8788/mcp
# Click "Open OAuth Settings" → "Quick OAuth Flow"
# Authenticate via Cloudflare Access
# Click "Connect" → "List Tools"
```

### 7. Deploy to Cloudflare

```bash
npx wrangler deploy
```

### 8. Set Production Secrets

```bash
npx wrangler secret put ACCESS_CLIENT_ID
npx wrangler secret put ACCESS_CLIENT_SECRET
npx wrangler secret put FASTMAIL_API_TOKEN
npx wrangler secret put WORKER_URL
npx wrangler secret put ACTION_SIGNING_KEY
# Generate a 256-bit hex key: openssl rand -hex 32
```

### 9. Connect Clients

#### Fastmail CLI

```bash
# Add alias to ~/.zshrc
alias fastmail="/path/to/fastmail-mcp-remote/cli/bin.sh"

# Authenticate (opens browser for CF Access login)
fastmail auth --url https://your-worker.example.com --team yourteam

# Or headless auth for SSH / no-browser environments
fastmail auth --headless --url https://your-worker.example.com

# Test
fastmail inbox
```

#### Claude.ai

1. Go to https://claude.ai/settings/connectors
2. Click **Add custom connector**
3. Enter your MCP server URL:
   ```
   https://your-worker.example.com/mcp
   ```
4. Click **Add**
5. Click **Connect** and authenticate via Cloudflare Access

#### Claude Code

```bash
claude mcp add --scope user --transport http fastmail "https://your-worker.example.com/mcp"
```

Then run `/mcp` in Claude Code to complete the OAuth flow.

#### GitHub Copilot CLI

GitHub Copilot CLI doesn't support automatic OAuth client registration, so you need to register a client first:

1. **Register an OAuth client:**
   ```bash
   curl -X POST "https://your-worker.example.com/register" \
     -H "Content-Type: application/json" \
     -d '{"client_name": "github-copilot", "redirect_uris": ["http://localhost", "http://127.0.0.1"]}'
   ```

   Save the returned `client_id`.

2. **Add the MCP server:**
   ```bash
   copilot mcp add fastmail --url "https://your-worker.example.com/mcp"
   ```

3. **When prompted for OAuth credentials:**
   - **Client ID**: Paste the `client_id` from step 1
   - **Client Type**: Select `[1] Public (no secret)`
   - Press `Ctrl+S` to save and authenticate

## Security Notes

- Authentication via Cloudflare Access (supports GitHub, email OTP, and other identity providers)
- Fastmail API token stored encrypted in Cloudflare secrets
- OAuth tokens stored in Cloudflare KV with TTL expiration
- All traffic over HTTPS
- Email-based allowlist for access control, checked at every use and every refresh
- An [access screen](#access-levels) before any authorization code is made. The sign-in and the screen are bound to the browser that started them, the form works once, and the pages have no scripts and cannot be framed
- Email action URLs use HMAC-SHA256 signatures with 24-hour expiry and single-use nonces
- Dynamic client registrations (`/register`) carry a 90-day KV expiry that bounds
  growth from that open endpoint. See **Client registration lifetime** below.

### Client registration lifetime

`client:{id}` records from `/register` carry a 90-day KV expiry. The TTL **slides
whenever the client proves it is still in use**:

- on both token grants at `/mcp/token` (`authorization_code`, `refresh_token`), and
- on any request that validates a bearer token.

Both need a credential that only a real authenticated session produces. The second
is what covers this repo's own CLI, which keeps only the access token and never
calls `/mcp/token` again after `fastmail auth`. The slide is throttled to one write
per client per day and is deliberately **not** applied at `/authorize`, which any
unauthenticated caller can reach — sliding there would let anyone keep a spam
registration alive forever and remove the growth bound entirely.

A registration that never obtains a token still expires on schedule, and a lapsed
record is never recreated implicitly: the client re-registers, which is what MCP
clients already do.

**The tradeoff, accepted deliberately:** a client that stays in use now keeps its
registration indefinitely. There is no absolute ceiling on the lifetime of an
*actively used* registration — expiry no longer reaps a client you have forgotten
about but that is still running somewhere. The bound that remains is on unused
registrations, which is what the 90-day expiry was introduced to control.

Because that automatic reaping is gone, list what is registered and when it was
last used. Each record carries a `ttl_refreshed_at` stamp, accurate to a day:

```bash
npx wrangler kv key list --binding=OAUTH_KV --prefix="client:" --remote
npx wrangler kv key get --binding=OAUTH_KV "client:<id>" --remote
```

Delete anything you no longer recognise — that client re-registers if it is still
legitimate:

```bash
npx wrangler kv key delete --binding=OAUTH_KV "client:<id>" --remote
```

Deleting a registration does not revoke access. To revoke one session, set
`revoked: true` on its session record, or delete that record: `level_session:<hash>`,
or `refresh_token:<hash>` for a connection from before [access levels](#see-and-remove-connections).
Every access token issued for that session, including tokens issued by later
refresh grants, carries `refresh_token_hash` and checks this same record before
authorizing or renewing its expiry. Refresh grants check it too. Revocation takes
effect as the KV update propagates; KV is eventually consistent. Removing the user
from `ALLOWED_USERS` separately blocks all of that user's sessions and pending
reviewed sends.

Legacy access tokens without `refresh_token_hash` are rejected because their
session cannot be identified safely. Clients that retain a refresh token can
exchange it for a linked access token. CLI users must sign in once with
`fastmail auth` after upgrading the server. No provider credentials change.
Headless clients can sign in with `fastmail auth --headless`; tokens issued by
`/get-token` also have a backing revocable session.

## Access Levels

After you sign in, the server shows an access screen. It names the app, the host that gets the answer and the address you signed in with, and asks what the connection may do:

| Level | What it allows | At the start |
|-------|----------------|--------------|
| **Read** | Search and read email, contacts and calendars | Always on |
| **Write** | Make and change drafts, replies and forwards, move, delete and organize email, memos, action URLs, create calendar events without guests | Off |
| **Send** | Send email. With the default `SEND_APPROVAL_MODE=required` you approve each email on a web page of this server; the screen says what is true for your setting. Together with Write: create calendar events with guests, who can get an invitation by email without that approval | Off |

- **Allow** connects the app. **Cancel** sends it `access_denied`. **Switch user** signs you out of Cloudflare Access (for every app behind it) and starts the same request again.
- A connection can do what its levels **and** the [account config](#delegate-access-role-based-permissions) both allow. The account config is the upper limit: a level it does not allow is shown as not available, and a later change to it also limits connections that exist.
- The levels are checked on every path: tool calls on `/mcp`, Code Mode, the CLI, action URLs, attachment links and send approvals. A link or an approval stops working when the connection that made it is removed or loses the right.
- `/get-token` (`fastmail auth --headless`) shows the same screen.
- **To change the levels, connect again and [remove the old connection](#see-and-remove-connections).** The old one keeps its access until you remove it, also when the same app connects again: the server cannot know for sure that it is the same app. A token refresh never adds a level.
- Connections made before access levels existed have none stored and keep the rights of their account until you remove them. Connect again first, then remove the old one.

**Draft only:** tick Write and leave Send off. The connection can prepare email, but it has no way to send: not with `sendImmediately`, `send_copy`, Code Mode, the CLI or an action URL, and it cannot approve a send that another connection prepared.

### See and remove connections

There is no page for this. The key list shows the app name, the levels and the start date of each connection:

```bash
npx wrangler kv key list --binding=OAUTH_KV --prefix="level_session:" --remote
npx wrangler kv key delete --binding=OAUTH_KV "level_session:<hash>" --remote   # removes one connection
```

Connections from before access levels have other names, and the list shows only the key. `created_at` in the record helps to find the right one:

```bash
npx wrangler kv key list --binding=OAUTH_KV --prefix="refresh_token:" --remote
npx wrangler kv key get --binding=OAUTH_KV "refresh_token:<hash>" --remote
npx wrangler kv key delete --binding=OAUTH_KV "refresh_token:<hash>" --remote
```

A removal can take about a minute to work everywhere.

## Delegate Access (Role-Based Permissions)

To limit one app, use its [access levels](#access-levels). You do not need a second account for that. The roles below limit a whole account.

The server supports role-based access control with two layers:

1. **Role-based** — `admin` (full access) vs `delegate` (read + inbox management + drafts)
2. **Category-based** — per-user disabled categories (e.g., hide contacts/calendar)

### Roles

| Role | Can Do | Cannot Do |
|------|--------|-----------|
| **admin** | Everything (unless categories are disabled) | — |
| **delegate** | Read email, manage inbox, create drafts, reply as draft | Send email, create calendar events |

### Tool Categories

| Category | Tools | Admin | Delegate |
|----------|-------|:-----:|:--------:|
| `EMAIL_READ` | list_mailboxes, list_emails, get_email, search_emails, get_recent_emails, get_inbox_updates, get_email_attachments, download_attachment, advanced_search, get_thread, get_mailbox_stats, get_account_summary, list_identities, get_memo | Yes | Yes |
| `CONTACTS` | list_contacts, get_contact, search_contacts | Yes | Yes |
| `CALENDAR_READ` | list_calendars, list_calendar_events, get_calendar_event | Yes | Yes |
| `CALENDAR_WRITE` | create_calendar_event | Yes | No |
| `INBOX_MANAGE` | mark_email_read, flag_email, delete_email, move_email, bulk_mark_read, bulk_move, bulk_delete, bulk_flag, create_memo, delete_memo, generate_email_action_urls | Yes | Yes |
| `DRAFT` | create_draft, update_draft | Yes | Yes |
| `REPLY` | reply_to_email | Yes | Yes* |
| `SEND` | send_email | Yes | No |
| `META` | check_function_availability | Yes | Yes |

\* Delegates can use `reply_to_email` to create draft replies, but `sendImmediately: true` is denied.

### Configuration

Permissions are stored in Cloudflare KV under the key `config:permissions` as JSON:

```json
{
  "users": {
    "admin@example.com": {
      "role": "admin",
      "disabled_categories": []
    },
    "assistant@example.com": {
      "role": "delegate",
      "disabled_categories": ["CONTACTS", "CALENDAR_READ", "CALENDAR_WRITE"]
    }
  },
  "default_role": "admin",
  "default_disabled_categories": []
}
```

Set the config via wrangler:

```bash
# Write permissions config to KV
npx wrangler kv key put --binding=OAUTH_KV "config:permissions" '{
  "users": {
    "assistant@example.com": {
      "role": "delegate",
      "disabled_categories": ["CONTACTS", "CALENDAR_READ", "CALENDAR_WRITE"]
    }
  },
  "default_role": "admin",
  "default_disabled_categories": []
}'
```

### How It Works

- **tools/list filtering**: Delegates only see tools they're allowed to use. Disabled categories are hidden for all roles.
- **tools/call interception**: If a delegate tries to call a denied tool, they receive a JSON-RPC error with an actionable hint (e.g., "Use 'create_draft' to compose emails as drafts instead").
- **Config caching**: Permissions config is read at each use and cached for 5 minutes to minimize KV reads, so a change can take that long. Removal from `ALLOWED_USERS` takes effect with the deploy.
- **Unknown users**: Fall back to `default_role` and `default_disabled_categories`.
- **Case-insensitive**: Email lookups are case-insensitive.

## Troubleshooting

**"OAuth error" when connecting**
- Verify Cloudflare Access redirect URI matches your worker URL exactly
- Check that ACCESS_CLIENT_ID and ACCESS_CLIENT_SECRET are set correctly
- Ensure KV namespace is created and bound
- Verify `ACCESS_TEAM_NAME` in `wrangler.jsonc` vars matches your Zero Trust team name

**Tools not appearing**
- Check worker logs: Cloudflare Dashboard → Workers → Logs
- Verify tools are registered in the `init()` method
- Test with MCP Inspector first

**"User not authorized" after login**
- Verify your email is in `ALLOWED_USERS` in `wrangler.jsonc` vars
- Check the user email matches exactly (case-insensitive)
- Ensure `wrangler.jsonc` has a `vars` section — deploying without it wipes plaintext vars

**CLI "Not authenticated"**
- Run `fastmail auth --url <url> --team <team>` to authenticate
- Run `fastmail auth --headless` for SSH / no-browser environments
- Run `fastmail auth status` to check token validity and authenticated user
- Tokens expire after 30 days — re-run `fastmail auth` to refresh
- Run `fastmail auth logout` to clear cached credentials

**Fastmail API errors**
- Verify FASTMAIL_API_TOKEN is set as a secret
- Check token has correct permissions in Fastmail settings
- Test token manually with curl first

## Acknowledgments

This project is based on [fastmail-mcp](https://github.com/MadLlama25/fastmail-mcp) by MadLlama25. The original project provided the foundation for the Fastmail JMAP integration and MCP tool implementations.
