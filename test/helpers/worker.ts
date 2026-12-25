/**
 * The whole Worker with in-memory KV and Durable Objects, a stand-in for
 * Cloudflare Access, and a small browser. Tests drive it with real requests.
 *
 * A test file that uses this must mock `@cloudflare/codemode`, because Node
 * cannot load the Workers-only module.
 */

import { vi } from "vitest";
import app from "../../src/index";
import { OAuthCodeStore } from "../../src/oauth-code-store";
import { generateCodeChallenge } from "../../src/oauth-utils";
import { _resetCache } from "../../src/permissions";
import type { FakeFastmail } from "./fake-fastmail";
import { approvalNamespace, MemoryState } from "./approval-store";

export const ORIGIN = "https://worker.example";
export const OWNER = "owner@example.com";
export const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
export const VERIFIER = "client-verifier-client-verifier-client-verifier";
const TEAM = "https://example-team.cloudflareaccess.com";
const ISSUER = `${TEAM}/cdn-cgi/access/sso/oidc/access-app`;

const b64 = (value: string | Uint8Array) => Buffer.from(value).toString("base64url");

function memoryKv() {
  const store = new Map<string, string>();
  const metadata = new Map<string, unknown>();
  return {
    store,
    metadata,
    get: vi.fn(async (key: string, type?: string) => {
      const value = store.get(key);
      return value === undefined ? null : type === "json" ? JSON.parse(value) : value;
    }),
    put: vi.fn(async (key: string, value: string, options?: { metadata?: unknown }) => {
      store.set(key, value);
      metadata.set(key, options?.metadata);
    }),
    delete: vi.fn(async (key: string) => { store.delete(key); }),
  };
}

function codeNamespace() {
  const stores = new Map<string, OAuthCodeStore>();
  const states = new Map<string, MemoryState>();
  return {
    /** The storage of each object, by name. */
    states,
    getByName(name: string) {
      let store = stores.get(name);
      if (!store) {
        const state = new MemoryState();
        states.set(name, state);
        store = new OAuthCodeStore(state as unknown as DurableObjectState, {} as Env);
        stores.set(name, store);
      }
      return { fetch: (request: Request | string, init?: RequestInit) => store!.fetch(new Request(request, init)) };
    },
  };
}

export interface AccessOptions {
  email?: string;
  /** false: an Access that does not return the nonce. */
  nonce?: boolean;
  /** false: an Access app without PKCE, which ignores the verifier. */
  pkce?: boolean;
  /** Sign the ID token with `alg: none`. */
  unsigned?: boolean;
}

export async function makeWorker(options: { role?: "admin" | "delegate"; disabled?: string[]; vars?: Record<string, string>; fastmail?: FakeFastmail } = {}) {
  const kv = memoryKv();
  const setAccount = (role: "admin" | "delegate", disabled: string[] = []) => kv.store.set("config:permissions", JSON.stringify({
    users: { [OWNER]: { role, disabled_categories: disabled } }, default_role: "delegate", default_disabled_categories: [],
  }));
  setAccount(options.role ?? "admin", options.disabled);
  const env = {
    OAUTH_KV: kv,
    AUTHORIZATION_CODES: codeNamespace(),
    SEND_APPROVALS: approvalNamespace(),
    ACCESS_TEAM_NAME: "example-team",
    ACCESS_CLIENT_ID: "access-app",
    ACCESS_CLIENT_SECRET: "fixture",
    ALLOWED_USERS: OWNER,
    FASTMAIL_API_TOKEN: "fixture",
    WORKER_URL: ORIGIN,
    ACTION_SIGNING_KEY: "0123456789abcdef".repeat(4),
    ...options.vars,
  } as unknown as Env;

  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true, ["sign", "verify"],
  ) as CryptoKeyPair;
  const jwk = { ...await crypto.subtle.exportKey("jwk", pair.publicKey), kid: "k" };
  const codes = new Map<string, URLSearchParams>();
  const access: Required<AccessOptions> & { exchanges: number } = {
    email: OWNER, nonce: true, pkce: true, unsigned: false, exchanges: 0,
  };

  async function idToken(asked: URLSearchParams): Promise<string> {
    const body = `${b64(JSON.stringify({ alg: access.unsigned ? "none" : "RS256", kid: "k" }))}.${b64(JSON.stringify({
      iss: ISSUER, aud: "access-app", sub: `id-of-${access.email}`, email: access.email,
      exp: Math.floor(Date.now() / 1000) + 300, ...(access.nonce ? { nonce: asked.get("nonce") } : {}),
    }))}`;
    if (access.unsigned) return `${body}.unsigned`;
    return `${body}.${b64(new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(body))))}`;
  }

  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === `${ISSUER}/jwks`) return Response.json({ keys: [jwk] });
    if (url === `${ISSUER}/token`) {
      access.exchanges++;
      const form = new URLSearchParams(String(init?.body));
      const asked = codes.get(form.get("code")!);
      codes.delete(form.get("code")!);
      const valid = asked && asked.get("redirect_uri") === form.get("redirect_uri") &&
        (!access.pkce || await generateCodeChallenge(form.get("code_verifier") ?? "") === asked.get("code_challenge"));
      return valid ? Response.json({ id_token: await idToken(asked) }) : new Response("invalid_grant", { status: 400 });
    }
    if (url.startsWith("https://attachments.example/")) return new Response("file");
    if (options.fastmail) return options.fastmail.fetch(new Request(url, init));
    throw new Error(`Unexpected request to ${url}`);
  }));

  const call = async (path: string, init: RequestInit = {}) => app.request(
    new Request(new URL(path, ORIGIN), init), undefined, env,
    { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext,
  );

  /** Access signs the person in: the callback address for this authorization address. */
  function signedIn(location: string): string {
    const asked = new URL(location).searchParams;
    const code = `code-${crypto.randomUUID()}`;
    codes.set(code, asked);
    const callback = new URL(asked.get("redirect_uri")!);
    return `${callback.pathname}?${new URLSearchParams({ code, state: asked.get("state")! })}`;
  }

  /** Register a client; returns its id. */
  async function register(name: unknown = "Example App", redirect = REDIRECT): Promise<string> {
    const response = await call("/register", { method: "POST", body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }) });
    return ((await response.json()) as { client_id: string }).client_id;
  }

  async function authorizePath(clientId: string, extra: Record<string, string> = {}): Promise<string> {
    return `/mcp/authorize?${new URLSearchParams({
      client_id: clientId, redirect_uri: REDIRECT, response_type: "code", state: "a:b",
      code_challenge: await generateCodeChallenge(VERIFIER), code_challenge_method: "S256", ...extra,
    })}`;
  }

  return { env, kv, call, access, setAccount, signedIn, register, authorizePath, browser: () => new Browser(call, signedIn) };
}

export type Worker = Awaited<ReturnType<typeof makeWorker>>;

/** A short KV failure for the keys that start with `prefix`. Returns the end of it. */
export function failKv(worker: Worker, prefix: string): () => void {
  const read = worker.kv.get.getMockImplementation()!;
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  _resetCache();
  worker.kv.get.mockImplementation(async (key, type) => {
    if (key.startsWith(prefix)) throw new Error("KV is down");
    return read(key, type);
  });
  return () => { worker.kv.get.mockImplementation(read); log.mockRestore(); };
}

/** Keeps cookies and answers forms the way a browser does. */
export class Browser {
  cookies = new Map<string, string>();

  constructor(
    private call: (path: string, init?: RequestInit) => Promise<Response>,
    private signedIn: (location: string) => string,
  ) {}

  async open(path: string, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.cookies.size) headers.set("Cookie", [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "));
    const response = await this.call(path, { ...init, headers });
    for (const cookie of response.headers.getSetCookie()) {
      const [name, value] = cookie.split(";")[0].split("=");
      this.cookies.set(name, value);
    }
    return response;
  }

  /** Start a sign-in and come back from Access. */
  async signIn(startPath: string): Promise<Response> {
    const start = await this.open(startPath);
    return this.open(this.signedIn(start.headers.get("Location")!));
  }

  /**
   * Post the access screen. `Origin: null` with Sec-Fetch-Site is what Chromium
   * and WebKit send from a page with `Referrer-Policy: no-referrer`.
   */
  post(fields: [string, string][], headers: Record<string, string> = { Origin: "null", "Sec-Fetch-Site": "same-origin" }): Promise<Response> {
    return this.open("/mcp/consent", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  }
}

/** The hidden fields of the access screen. */
export function hiddenFields(html: string): [string, string][] {
  return ["request", "client"].map((name) => [name, html.match(new RegExp(`name="${name}" value="([^"]*)"`))![1]]);
}

/** Where a "going back" page sends the browser. */
export function leaveTarget(html: string): URL {
  return new URL(html.match(/http-equiv="refresh" content="0;url=([^"]+)"/)![1].replaceAll("&amp;", "&"));
}

export interface Tokens { access_token: string; refresh_token: string; access_levels?: string[] }

/** Connect a client from start to token with the given levels. */
export async function connect(worker: Worker, levels: string[] = []): Promise<Tokens & { clientId: string }> {
  const clientId = await worker.register();
  const browser = worker.browser();
  const screen = await (await browser.signIn(await worker.authorizePath(clientId))).text();
  const answer = await browser.post([...hiddenFields(screen), ...levels.map((l): [string, string] => ["level", l]), ["decision", "allow"]]);
  const code = leaveTarget(await answer.text()).searchParams.get("code")!;
  return { ...await (await redeem(worker, clientId, code)).json() as Tokens, clientId };
}

export function redeem(worker: Worker, clientId: string, code: string, extra: Record<string, string> = {}): Promise<Response> {
  return worker.call("/mcp/token", { method: "POST", body: new URLSearchParams({
    grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT, code_verifier: VERIFIER, ...extra,
  }) });
}

export async function readRpc(response: Response): Promise<any> {
  const text = await response.text();
  if (!response.headers.get("Content-Type")?.startsWith("text/event-stream")) return JSON.parse(text);
  return JSON.parse(text.split("\n").find((line) => line.startsWith("data:"))!.slice(5));
}

/** `modern` adds the 2026-07-28 envelope and declares MCP Apps, and `elicitation` when given. */
export function rpc(worker: Worker, token: string, method: string, params: Record<string, unknown> = {}, options: { path?: string; modern?: boolean; elicitation?: Record<string, unknown> } = {}): Promise<Response> {
  const { path = "/mcp", modern = false, elicitation } = options;
  return worker.call(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(modern ? { "Mcp-Protocol-Version": "2026-07-28", "Mcp-Method": method, ...(params.name ? { "Mcp-Name": String(params.name) } : {}) } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, ...(modern ? { _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "levels-test", version: "1" },
      "io.modelcontextprotocol/clientCapabilities": { extensions: { "io.modelcontextprotocol/ui": {} }, ...(elicitation ? { elicitation } : {}) },
    } } : {}) } }),
  });
}

export async function callTool(worker: Worker, token: string, name: string, args: Record<string, unknown> = {}, modern = false): Promise<any> {
  return (await readRpc(await rpc(worker, token, "tools/call", { name, arguments: args }, { modern }))).result;
}
