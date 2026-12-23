import type { ConsentRecord, OAuthCodeData } from "./oauth-utils";

type StoredRecord = OAuthCodeData | ConsentRecord;

type CodeStoreResponse =
  | { ok: true; code: StoredRecord }
  | { ok: false; error: string };

function codeStub(env: Env, code: string): DurableObjectStub {
  return env.AUTHORIZATION_CODES.getByName(code);
}

async function callCodeStore(
  env: Env,
  code: string,
  path: string,
  method: "GET" | "POST",
  body?: StoredRecord,
): Promise<CodeStoreResponse> {
  const response = await codeStub(env, code).fetch(`https://oauth-code.internal${path}`, {
    method,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return response.json<CodeStoreResponse>();
}

// A code and a waiting access screen share this store but never each other's
// names: a consent token must not be redeemable at the token endpoint.
const CONSENT_PREFIX = "consent:";
const isConsent = (record: StoredRecord): record is ConsentRecord =>
  "kind" in record && record.kind === "consent";

async function create(env: Env, name: string, data: StoredRecord): Promise<void> {
  const result = await callCodeStore(env, name, "/create", "POST", data);
  if (!result.ok) throw new Error(result.error);
}

// Keeps codes apart from consent tokens. This name does not stop a version from
// before levels, because a client can send it as its code: see OAuthCodeStore.
const CODE_PREFIX = "level_code:";

export function createAuthorizationCode(env: Env, code: string, data: OAuthCodeData): Promise<void> {
  return create(env, CODE_PREFIX + code, data);
}

async function readCode(env: Env, code: string, path: "/inspect" | "/consume"): Promise<OAuthCodeData | null> {
  const result = await callCodeStore(env, CODE_PREFIX + code, path, path === "/inspect" ? "GET" : "POST");
  return result.ok && !isConsent(result.code) ? result.code : null;
}

export function inspectAuthorizationCode(env: Env, code: string): Promise<OAuthCodeData | null> {
  return readCode(env, code, "/inspect");
}

export function consumeAuthorizationCode(env: Env, code: string): Promise<OAuthCodeData | null> {
  return readCode(env, code, "/consume");
}

export function createConsent(env: Env, token: string, data: ConsentRecord): Promise<void> {
  return create(env, CONSENT_PREFIX + token, data);
}

async function readConsent(env: Env, token: string, path: "/inspect" | "/consume"): Promise<ConsentRecord | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const result = await callCodeStore(env, CONSENT_PREFIX + token, path, path === "/inspect" ? "GET" : "POST");
  return result.ok && isConsent(result.code) ? result.code : null;
}

export function inspectConsent(env: Env, token: string): Promise<ConsentRecord | null> {
  return readConsent(env, token, "/inspect");
}

/** Only one caller gets the record. */
export function consumeConsent(env: Env, token: string): Promise<ConsentRecord | null> {
  return readConsent(env, token, "/consume");
}

function json(data: CodeStoreResponse, status = 200): Response {
  return Response.json(data, { status });
}

/** Atomic, single-use storage for one authorization code or one waiting access screen. */
export class OAuthCodeStore {
  // A version from before levels reads only "code", and would ignore the levels
  // and give full rights. Under another key it finds nothing, whatever name a
  // client sends. Never use "code" again.
  private readonly key = "level_record";

  constructor(
    private readonly ctx: DurableObjectState,
    _env: Env,
  ) {}

  private async read(): Promise<StoredRecord | null> {
    const code = await this.ctx.storage.get<StoredRecord>(this.key);
    if (!code) return null;
    if (("used" in code && code.used) || Date.parse(code.expires_at) <= Date.now()) {
      await this.ctx.storage.deleteAll();
      return null;
    }
    return code;
  }

  async fetch(request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      const path = new URL(request.url).pathname;

      if (path === "/create" && request.method === "POST") {
        if (await this.ctx.storage.get(this.key)) {
          return json({ ok: false, error: "Authorization code already exists" }, 409);
        }
        const code = await request.json<StoredRecord>();
        await this.ctx.storage.put(this.key, code);
        await this.ctx.storage.setAlarm(Date.parse(code.expires_at));
        return json({ ok: true, code }, 201);
      }

      const code = await this.read();
      if (!code) return json({ ok: false, error: "Authorization code not found" }, 404);

      if (path === "/inspect" && request.method === "GET") {
        return json({ ok: true, code });
      }
      if (path === "/consume" && request.method === "POST") {
        await this.ctx.storage.deleteAll();
        return json({ ok: true, code });
      }
      return json({ ok: false, error: "Unsupported authorization code operation" }, 404);
    });
  }

  async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }
}
