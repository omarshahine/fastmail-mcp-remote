/**
 * Runs the real Worker in workerd with a fake Fastmail behind it, for trying
 * tools and skills with a real MCP client. It holds only made-up mail, and the
 * Worker can reach nothing but the fake.
 *
 *   npm run dev:fake                       # all levels
 *   npm run dev:fake -- --levels read      # a connection that can only read
 *   npm run dev:fake -- --approval off     # SEND_APPROVAL_MODE
 *   npm run dev:fake -- --approval off --lose-submissions   # a send without a clear answer
 *   npm run dev:fake -- --disable SEND,DRAFT   # categories without access
 *
 * GET /state on the second address shows the mailboxes and the JMAP calls.
 */

import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { build } from "esbuild";
// Miniflare comes with wrangler, in the version that wrangler needs.
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { grantKeys, hashToken } from "../src/oauth-utils";
import { FakeFastmail, PRIMARY } from "../test/helpers/fake-fastmail";

/** Not a secret: it opens only this local server. */
const TOKEN = "local-fake-token";

const { values } = parseArgs({ options: {
  port: { type: "string", default: "8799" },
  levels: { type: "string", default: "read,write,send" },
  approval: { type: "string", default: "required" },
  disable: { type: "string", default: "" },
  "lose-submissions": { type: "boolean", default: false },
} });
const port = Number(values.port);

const bundle = await build({
  entryPoints: [fileURLToPath(new URL("../src/index.ts", import.meta.url).href)],
  bundle: true, write: false, format: "esm", target: "es2022", conditions: ["workerd", "worker", "browser"],
  external: ["cloudflare:*", "node:*"], logLevel: "error",
});

const fastmail = new FakeFastmail();
fastmail.loseSubmissions = values["lose-submissions"]!;
const worker = new Miniflare(convertV4MiniflareOptions({
  host: "127.0.0.1", port, modules: true, script: bundle.outputFiles[0].text,
  compatibilityDate: "2025-03-10", compatibilityFlags: ["nodejs_compat"],
  kvNamespaces: ["OAUTH_KV"], workerLoaders: { LOADER: {} },
  durableObjects: { SEND_APPROVALS: "SendApprovalStore", AUTHORIZATION_CODES: "OAuthCodeStore" },
  bindings: {
    ACCESS_TEAM_NAME: "example-team", ACCESS_CLIENT_ID: "fake", ACCESS_CLIENT_SECRET: "fake", ALLOWED_USERS: PRIMARY,
    FASTMAIL_API_TOKEN: "fake", ACTION_SIGNING_KEY: "0123456789abcdef".repeat(4), WORKER_URL: `http://127.0.0.1:${port}`,
    SEND_APPROVAL_MODE: values.approval!,
  },
  outboundService: async (request: any) => {
    const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
    return await fastmail.fetch(new Request(request.url, { method: request.method, headers: [...request.headers], body })) as any;
  },
} as any));

const kv = await worker.getKVNamespace("OAUTH_KV");
const levels = values.levels!.split(",");
const [access, session] = await Promise.all([hashToken(TOKEN), hashToken(`${TOKEN}-session`)]);
const keys = grantKeys(true);
const grant = { client_id: "fake-client", user_id: "fake-user", user_login: PRIMARY, scope: "mcp:read mcp:write", levels, created_at: new Date().toISOString() };
await kv.put("config:permissions", JSON.stringify({ users: { [PRIMARY]: { role: "admin", disabled_categories: values.disable!.split(",").filter(Boolean) } }, default_role: "delegate", default_disabled_categories: [] }));
await kv.put(keys.session + session, JSON.stringify({ ...grant, revoked: false }));
await kv.put(keys.access + access, JSON.stringify({ ...grant, refresh_token_hash: session, expires_at: new Date(Date.now() + 86_400_000).toISOString() }));
await worker.ready;

createServer((_request, response) => {
  response.setHeader("Content-Type", "application/json");
  response.end(JSON.stringify({ emails: [...fastmail.emails.values()], events: fastmail.events, submissions: fastmail.submissions, calls: fastmail.calls }, null, 2));
}).listen(port + 1, "127.0.0.1");

console.log(`MCP:   http://127.0.0.1:${port}/mcp  (Authorization: Bearer ${TOKEN}, levels: ${levels.join(", ")})`);
console.log(`State: http://127.0.0.1:${port + 1}/state`);
