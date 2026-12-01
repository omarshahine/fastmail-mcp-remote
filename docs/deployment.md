# Deployment and Configuration

On-demand reference for deploying the Worker. Linked from `AGENTS.md`. README.md has the full user-facing setup walkthrough.

## First-Time Setup

1. **Install dependencies and log in to Cloudflare.** `npm run deploy` runs a `predeploy` check with `tsx`, and wrangler comes from the repo's pinned toolchain, so install first:
   ```bash
   npm ci
   ```

   Then log in:
   ```bash
   npx wrangler login
   ```

2. **Create the Worker config.** `wrangler.jsonc` is gitignored, so a fresh checkout has none. Copy the tracked template and fill in your account ID, custom domain and bindings:
   ```bash
   cp wrangler.jsonc.example wrangler.jsonc
   ```

3. **Create KV namespace** (if not exists):
   ```bash
   npx wrangler kv namespace create "OAUTH_KV"
   # Update wrangler.jsonc with the returned ID
   ```

4. **Configure Cloudflare Access Application**:
   - Go to Zero Trust Dashboard → Access → Applications
   - Create or edit your Access application
   - Add redirect URL: `https://<your-worker-domain>/mcp/callback`

5. **Get Fastmail API Token** at https://www.fastmail.com/settings/security/tokens

6. **Set production secrets and vars**:
   ```bash
   # Secrets (encrypted)
   npx wrangler secret put ACCESS_CLIENT_ID
   npx wrangler secret put ACCESS_CLIENT_SECRET
   npx wrangler secret put FASTMAIL_API_TOKEN
   npx wrangler secret put WORKER_URL
   npx wrangler secret put ACTION_SIGNING_KEY
   ```

   `ACTION_SIGNING_KEY` is required. Generate a 64-character hex value with `openssl rand -hex 32` and paste it at the prompt (never commit or log it). Every authenticated `/mcp` request uses it to sign MCP `requestState`, and the SDK throws for a missing or short key, so `/mcp` fails without it. Email action URLs (`generate_email_action_urls`, `/api/action/*`) also require exactly 64 hex characters.

   Add plaintext vars in `wrangler.jsonc` (gitignored):
   ```jsonc
   "vars": {
     "ACCESS_TEAM_NAME": "yourteam",
     "ALLOWED_USERS": "user1@example.com,user2@example.com"
   }
   ```

   > **Warning**: Deploying without the `vars` section wipes all dashboard-set plaintext vars.

7. **Deploy**:
   ```bash
   npm run deploy
   ```

## Subsequent Deployments

```bash
npm run deploy
```

## Verify Deployment

```bash
# Check discovery endpoint (replace with your domain)
curl https://<your-worker-domain>/.well-known/oauth-authorization-server

# Check root endpoint
curl https://<your-worker-domain>/
```

## User Access Control

`ALLOWED_USERS` is a plaintext var in `wrangler.jsonc` (comma-separated email list):
```jsonc
"vars": {
  "ALLOWED_USERS": "user1@example.com,user2@example.com"
}
```

For local development, add to `.dev.vars`:
```
ALLOWED_USERS=user1@example.com,user2@example.com
```

## Configuration Reference

### Secrets (encrypted, set via `wrangler secret put`)

| Secret | Description |
|--------|-------------|
| `ACCESS_CLIENT_ID` | Cloudflare Access SaaS app client ID |
| `ACCESS_CLIENT_SECRET` | Cloudflare Access SaaS app client secret |
| `FASTMAIL_API_TOKEN` | Fastmail API token with required scopes |
| `WORKER_URL` | Your deployed worker URL (for download links) |
| `ACTION_SIGNING_KEY` | 256-bit hex key for HMAC-signed email action URLs (`openssl rand -hex 32`) |

### Plaintext Vars (in `wrangler.jsonc`, gitignored)

| Variable | Description |
|----------|-------------|
| `ACCESS_TEAM_NAME` | Cloudflare Zero Trust team name. Required; requests cannot override it |
| `ALLOWED_USERS` | Comma-separated list of allowed email addresses |
| `INLINE_REPLY_APPROVAL` | Optional. `on` (default) lets the send review card approve eligible replies inline through the app-only `ui_approve_send` tool. `off` disables it at creation and at approve time. Inline approval only applies when `SEND_APPROVAL_MODE` is `required` (the default): then `off` means every send needs the Access-authenticated review page. With `SEND_APPROVAL_MODE=client` the MCP client's tool approval decides (Code Mode on `/mcp/code` still uses server approval), and with `SEND_APPROVAL_MODE=off` mail sends directly. |
| `ALLOWED_REDIRECT_HOSTS` | Optional. Comma-separated extra hostnames permitted as OAuth `redirect_uri` targets. Loopback and the worker's own origin are always allowed. Defaults to `claude.ai,claude.com,anthropic.com` when unset. **Setting this replaces the defaults** — include them if you still need them. |
| `ACTION_ALLOWED_ORIGINS` | Optional. Comma-separated browser origins allowed to call `/api/action/*`. Unset means `*`. A reading-digest page opened from a local `file://` URL sends `Origin: null`; to allow it without the wildcard, include the literal `null` in the list (for example `null,https://example.com`). The server echoes `null` back, which allows every opaque origin (sandboxed iframes too), not only local files. |

> **Security note:** `workers_dev` and `preview_urls` are set to `false` so the worker is reachable only via the custom domain. Turning them on re-exposes `*.workers.dev` and per-version preview URLs, which bypass any WAF / rate-limit / hostname-scoped Access policy bound to the custom hostname.

### Custom domain

The custom domain is configured in the gitignored `wrangler.jsonc` via a `routes` array with `custom_domain: true`. Adding `routes` makes wrangler default `workers_dev` and `preview_urls` to `false`. Keep both `false`, set explicitly (security audit issue #52).

## Connect clients

```bash
claude mcp add --scope user --transport http fastmail "https://<your-worker-domain>/mcp"
claude mcp add --scope user --transport http fastmail-code "https://<your-worker-domain>/mcp/code"
```

Complete OAuth via `/mcp` in Claude Code when prompted. Both endpoints use the same OAuth flow.
