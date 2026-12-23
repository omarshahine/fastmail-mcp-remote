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

The list says who may sign in. The access screen says what each connection may do, so one person does not need a second address for a limited client.

For local development, add to `.dev.vars`:
```
ALLOWED_USERS=user1@example.com,user2@example.com
```

## Login methods

The Worker is an OIDC client of the Access application (type SaaS). It does not know which login method Access used. It needs these things from Access:

- the `email` claim, equal to an entry of `ALLOWED_USERS` (not case-sensitive);
- the `nonce` that it sent, unchanged in the ID token;
- an ID token signed with RS256 by the keys of the application.

A generic OIDC provider in Access works in the same way as GitHub or the email code, if the email claim that it gives Access is the address in `ALLOWED_USERS`. Set the **email claim** of the provider, allow the provider in the application, and check that the policy of the application accepts the address. A provider that hides the real address (for example a private relay address) needs that relay address in the list or a provider that maps it.

A new provider can appear at once in every application that accepts all providers. Set the providers for each application if you do not want that.

## Upgrade to access levels

Only the code changes: no new binding, migration, secret or KV change. After the deploy:

- Connections that exist keep the rights of their account, also after a refresh. To limit one, connect it again and then remove the old connection (see README, "See and remove connections"). Connecting again does not end the old one.
- A sign-in that is open during the deploy fails. Start it again.
- `INLINE_REPLY_APPROVAL=on` now means `off` (see above).
- Links and approvals that exist keep working until they expire (at most 24 hours).

Check after the deploy, because only the live Access application can show it:

1. Connect a client. You see the access screen. If the sign-in fails with "no nonce", Access did not return the nonce: go back to the previous version.
2. Click **Switch user**. Access signs you out, asks for a login and comes back to the screen.
3. Connect from each client that you use. Some clients open the sign-in in a popup and wait for it there.
4. Send one email to yourself with a Send connection, and approve it on the page.

**To go back:** `npx wrangler rollback`. The older version does not know levels, so connections with levels have KV names that it does not read:

- It refuses them, at a use (401) and at a refresh (`invalid_grant`). They work again when the new version is back, or connect them again in the older version, which gives them the full rights of the account.
- It also refuses codes, access screens and sign-ins that were open, and attachment links. Start those again.
- Connections from before access levels keep working in both versions.
- Action links of the new version do not work in the older one. A send approval that is open can still be approved by you until it expires (10 minutes).

Cloudflare does not roll back past a Durable Object migration. If the deploy also applied one (see `migrations` in your `wrangler.jsonc`), check out the older source, keep the migrations, and deploy that.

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
| `SEND_APPROVAL_MODE` | `required` (default): the person approves each email on a page of this server. `client`: the MCP client decides if it asks; Code Mode still uses the server page. `off`: no approval. The access screen shows what is true |
| `INLINE_REPLY_APPROVAL` | Optional. `off` (default): every send needs the review page. `trust-client`: the send review card may approve eligible replies through `ui_approve_send`; the server cannot tell that call from one by the model. Any other value, also the older `on`, means `off`. Only used when `SEND_APPROVAL_MODE` is `required` |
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
