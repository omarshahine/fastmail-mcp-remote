import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Replace only the Workers sandbox of Code Mode; its host bridge stays real.
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: class { execute = execute; } }));

import { signAction } from "../src/action-urls";
import { ContactsCalendarClient } from "../src/contacts-calendar";
import { JmapClient } from "../src/jmap-client";
import { hashToken } from "../src/oauth-utils";
import { _resetCache, TOOL_CATEGORIES } from "../src/permissions";
import { getSendApproval, type SendApprovalSnapshot } from "../src/send-approval";
import { TOOL_ANNOTATIONS } from "../src/tool-annotations";
import { authorizeTool, requiredLevels, TOOL_LEVELS, type AccessLevel } from "../src/access-levels";
import {
  callTool, connect, failKv, hiddenFields, makeWorker, ORIGIN, OWNER, readRpc, rpc, type Tokens, type Worker,
} from "./helpers/worker";

const DRAFT: SendApprovalSnapshot = {
  blobId: "raw-1", from: OWNER, to: ["friend@example.com"], cc: [], bcc: [], subject: "Hello", textBody: "Hi",
  htmlBody: "", attachments: [], inReplyTo: [], references: [], truncated: false,
};
const EMAIL = { id: "email-1", from: [{ email: "friend@example.com" }], to: [{ email: OWNER }], subject: "Hello", receivedAt: "2026-12-01T00:00:00Z" };

function fakeMailbox() {
  const spy = <K extends keyof JmapClient>(name: K, value: unknown) =>
    vi.spyOn(JmapClient.prototype as any, name as string).mockImplementation(async () => value);
  return {
    getMailboxes: spy("getMailboxes", [{ id: "inbox", role: "inbox", name: "Inbox" }]),
    getEmailById: spy("getEmailById", EMAIL),
    getSession: spy("getSession", { capabilities: {} }),
    createDraft: spy("createDraft", "draft-1"),
    deleteEmail: spy("deleteEmail", undefined),
    moveEmail: spy("moveEmail", undefined),
    flagEmail: spy("flagEmail", undefined),
    getDraftApprovalSnapshot: spy("getDraftApprovalSnapshot", DRAFT),
    submitDraft: spy("submitDraft", "submission-1"),
    getAttachmentMetadata: spy("getAttachmentMetadata", {
      filename: "a.pdf", mimeType: "application/pdf", size: 4, downloadUrl: "https://attachments.example/blob",
    }),
    createCalendarEvent: vi.spyOn(ContactsCalendarClient.prototype, "createCalendarEvent").mockResolvedValue("event-1"),
  };
}

let mail: ReturnType<typeof fakeMailbox>;
beforeEach(() => { _resetCache(); mail = fakeMailbox(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); execute.mockReset(); });

const DENIED = /Permission denied|not found/;
const text = (result: any): string => result.content.map((c: any) => c.text).join("\n");
const SEND = { to: ["friend@example.com"], subject: "Hello", textBody: "Hi" };
const REPLY = { emailId: "email-1", body: "Hi" };
const REPLY_NOW = { ...REPLY, sendImmediately: true };

/** A grant as the version before levels wrote it. */
async function removeLevels(worker: Worker, tokens: Tokens) {
  for (const key of [`level_token:${await hashToken(tokens.access_token)}`, `level_session:${await hashToken(tokens.refresh_token)}`]) {
    const { levels: _levels, ...old } = JSON.parse(worker.kv.store.get(key)!);
    worker.kv.store.delete(key);
    worker.kv.store.set(key.replace("level_token:", "token:").replace("level_session:", "refresh_token:"), JSON.stringify(old));
  }
}

const refresh = (worker: Worker, token: string, extra: Record<string, string> = {}) => worker.call("/mcp/token", {
  method: "POST", body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: token, ...extra }),
});

async function listTools(worker: Worker, token: string, modern = false): Promise<string[]> {
  return (await readRpc(await rpc(worker, token, "tools/list", {}, { modern }))).result.tools.map((t: any) => t.name);
}

describe("every tool has a level", () => {
  it("lists exactly the registered tools", () => {
    expect(Object.keys(TOOL_LEVELS).sort()).toEqual(Object.keys(TOOL_CATEGORIES).sort());
  });

  it("gives a tool that changes something at least Write", () => {
    for (const [tool, level] of Object.entries(TOOL_LEVELS)) {
      if (!TOOL_ANNOTATIONS[tool].readOnlyHint) expect(level, tool).not.toBe("read");
    }
  });

  it("agrees with the categories", () => {
    const expected: Record<string, AccessLevel> = {
      EMAIL_READ: "read", CONTACTS: "read", CALENDAR_READ: "read", META: "read",
      INBOX_MANAGE: "write", DRAFT: "write", CALENDAR_WRITE: "write", REPLY: "write", SEND: "send",
    };
    for (const [tool, category] of Object.entries(TOOL_CATEGORIES)) expect(TOOL_LEVELS[tool], tool).toBe(expected[category]);
  });

  it("needs the highest level for a tool nobody placed, and for sending a reply or forward at once", () => {
    for (const name of ["brand_new_tool", "constructor", "__proto__"]) expect(requiredLevels(name)).toEqual(["send"]);
    for (const name of ["reply_to_email", "forward_email"]) {
      expect(requiredLevels(name)).toEqual(["write"]);
      expect(requiredLevels(name, { sendImmediately: true })).toEqual(["send"]);
    }
  });

  it("needs Send too for an event with guests", () => {
    for (const args of [undefined, {}, { participants: [] }]) expect(requiredLevels("create_calendar_event", args)).toEqual(["write"]);
    for (const participants of [[{ email: "friend@example.com" }], "friend@example.com", null]) {
      expect(requiredLevels("create_calendar_event", { participants })).toEqual(["write", "send"]);
    }
  });
});

describe("rights of a connection", () => {
  it.each([
    [[], { read: true, write: false, send: false }],
    [["write"], { read: true, write: true, send: false }],
    [["send"], { read: true, write: false, send: true }],
    [["write", "send"], { read: true, write: true, send: true }],
  ])("levels %j: calls and tool list on both protocol eras", async (levels, may) => {
    const worker = await makeWorker();
    const { access_token: token, access_levels } = await connect(worker, levels);
    expect(access_levels).toEqual(["read", ...levels]);

    for (const modern of [false, true]) {
      const tools = await listTools(worker, token, modern);
      expect(tools.includes("get_email")).toBe(may.read);
      expect(tools.includes("delete_email")).toBe(may.write);
      expect(tools.includes("create_calendar_event")).toBe(may.write);
      expect(tools.includes("send_email")).toBe(may.send);
      expect(tools.includes("reply_to_email")).toBe(may.write || may.send);

      vi.clearAllMocks();
      const attempt = async (name: string, args: Record<string, unknown>) => {
        const body = await readRpc(await rpc(worker, token, "tools/call", { name, arguments: args }, { modern }));
        return !DENIED.test(JSON.stringify(body));
      };
      expect(await attempt("list_mailboxes", {})).toBe(may.read);
      expect(await attempt("delete_email", { emailId: "email-1" })).toBe(may.write);
      expect(mail.deleteEmail).toHaveBeenCalledTimes(may.write ? 1 : 0);
      expect(await attempt("reply_to_email", REPLY)).toBe(may.write);
      expect(mail.createDraft).toHaveBeenCalledTimes(may.write ? 1 : 0);
      expect(await attempt("reply_to_email", REPLY_NOW)).toBe(may.send);
      expect(await attempt("send_email", SEND)).toBe(may.send);
      expect(mail.createDraft).toHaveBeenCalledTimes((may.write ? 1 : 0) + (may.send ? 2 : 0));
    }
    expect(mail.submitDraft).not.toHaveBeenCalled();
  });

  it("limits what code can do in Code Mode", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["write"]);
    const run = async (path: string, body: unknown) => {
      execute.mockImplementation(async (_code: string, bindings: any) => ({
        result: await bindings[0].fns.request({ method: "POST", path, body }),
      }));
      return JSON.stringify(await readRpc(await rpc(worker, token, "tools/call", { name: "execute", arguments: { code: "async () => 1" } }, { path: "/mcp/code" })));
    };
    expect(await run("/tools/delete_email", { emailId: "email-1" })).not.toMatch(DENIED);
    expect(mail.deleteEmail).toHaveBeenCalledOnce();
    expect(await run("/tools/reply_to_email", REPLY_NOW)).toMatch(/needs the send access level/);
    expect(await run("/tools/send_email", SEND)).toMatch(DENIED);
    expect(mail.createDraft).not.toHaveBeenCalled();
  });

  it.each([
    [["write"], true, false],
    [["send"], false, false],
    [["write", "send"], true, true],
  ])("levels %j: an event without guests %s, with guests %s", async (levels, alone, withGuests) => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, levels);
    const event = { calendarId: "c", title: "Lunch", start: "2027-01-01T12:00:00Z", end: "2027-01-01T13:00:00Z" };
    const guests = { ...event, participants: [{ email: "friend@example.com" }] };
    const direct = async (args: Record<string, unknown>) =>
      JSON.stringify(await readRpc(await rpc(worker, token, "tools/call", { name: "create_calendar_event", arguments: args })));
    const inCode = async (args: Record<string, unknown>) => {
      execute.mockImplementation(async (_code: string, bindings: any) => ({
        result: await bindings[0].fns.request({ method: "POST", path: "/tools/create_calendar_event", body: args }),
      }));
      return JSON.stringify(await readRpc(await rpc(worker, token, "tools/call", { name: "execute", arguments: { code: "async () => 1" } }, { path: "/mcp/code" })));
    };
    for (const call of [direct, inCode]) {
      mail.createCalendarEvent.mockClear();
      expect(!DENIED.test(await call(event))).toBe(alone);
      expect(!DENIED.test(await call({ ...event, participants: [] }))).toBe(alone);
      const answer = await call(guests);
      expect(!DENIED.test(answer)).toBe(withGuests);
      if (alone && !withGuests) expect(answer).toContain("Leave out participants");
      expect(mail.createCalendarEvent).toHaveBeenCalledTimes((alone ? 2 : 0) + (withGuests ? 1 : 0));
    }
  });

  it("does not invite guests when the account has Send turned off, except on a connection without levels", async () => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["write", "send"]);
    worker.setAccount("admin", ["SEND"]);
    _resetCache();
    const event = { calendarId: "c", title: "Lunch", start: "2027-01-01T12:00:00Z", end: "2027-01-01T13:00:00Z" };
    const guests = { ...event, participants: [{ email: "friend@example.com" }] };
    expect(text(await callTool(worker, tokens.access_token, "create_calendar_event", guests))).toMatch(/turned off for your account/);
    expect(mail.createCalendarEvent).not.toHaveBeenCalled();
    expect(text(await callTool(worker, tokens.access_token, "create_calendar_event", event))).toContain("created");
    await removeLevels(worker, tokens);
    expect(text(await callTool(worker, tokens.access_token, "create_calendar_event", guests))).toContain("created");
    expect(mail.createCalendarEvent).toHaveBeenCalledTimes(2);
  });

  it("reports the levels to the client", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker);
    const answer = JSON.parse(text(await callTool(worker, token, "check_function_availability")));
    expect(answer.accessLevels).toEqual(["read"]);
    expect(answer.email.functions).toContain("get_email");
    expect(answer.email.functions).not.toContain("create_draft");
  });

  it("keeps the account config as the upper limit, also when it changes later", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["write", "send"]);
    expect(await listTools(worker, token)).toContain("send_email");

    worker.setAccount("delegate", ["CONTACTS"]);
    _resetCache(); // the config is cached for 5 minutes
    const tools = await listTools(worker, token);
    expect(tools).toContain("create_draft");
    for (const gone of ["send_email", "create_calendar_event", "list_contacts"]) expect(tools).not.toContain(gone);
    expect(text(await callTool(worker, token, "reply_to_email", REPLY_NOW))).toMatch(/delegate accounts/);
  });

  it("lists reply and forward only while some call can work", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["send"]);
    const listed = async () => (await listTools(worker, token)).filter((tool) => ["reply_to_email", "forward_email"].includes(tool));
    expect(await listed()).toHaveLength(2);
    worker.setAccount("delegate"); // may only draft, which needs Write
    _resetCache();
    expect(await listed()).toEqual([]);
  });

  it("says try again, and not that a right is missing, when the account config cannot be read", async () => {
    const worker = await makeWorker();
    const recover = failKv(worker, "config:permissions");
    const grant = { userLogin: OWNER, levels: ["write" as const] };
    const answer = await authorizeTool(worker.env, grant, "delete_email");
    expect(answer).toEqual({ allowed: false, temporary: true, error: expect.stringContaining("Try again") });
    recover();
    expect(await authorizeTool(worker.env, grant, "delete_email")).toEqual({ allowed: true });
  });

  it("gives no rights when stored levels are unreadable or do not match the session", async () => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["write"]);
    const tokenKey = `level_token:${await hashToken(tokens.access_token)}`;
    const sessionKey = `level_session:${await hashToken(tokens.refresh_token)}`;
    const edit = (key: string, levels: unknown) => worker.kv.store.set(key, JSON.stringify({ ...JSON.parse(worker.kv.store.get(key)!), levels }));

    edit(tokenKey, ["read", "write", "send"]);
    expect((await rpc(worker, tokens.access_token, "tools/list")).status).toBe(401);
    for (const levels of [null, "send", { send: true }, ["owner"]]) {
      edit(tokenKey, levels);
      edit(sessionKey, levels);
      expect(JSON.stringify(await readRpc(await rpc(worker, tokens.access_token, "tools/call", { name: "list_mailboxes", arguments: {} }))), String(levels)).toMatch(DENIED);
    }
  });
});

describe("grants over time", () => {
  // A version from before levels reads only `token:`, `refresh_token:` and codes
  // by their plain name. What it cannot find, it refuses.
  it("keeps every record with levels under a name that an older version does not read", async () => {
    const worker = await makeWorker();
    const names: string[] = [];
    const codes = worker.env.AUTHORIZATION_CODES as unknown as { getByName(name: string): unknown };
    const getByName = codes.getByName.bind(codes);
    codes.getByName = (name) => { names.push(name); return getByName(name); };
    const tokens = await connect(worker, ["write"]);
    const renewed = await (await refresh(worker, tokens.refresh_token)).json() as Tokens;
    expect((await rpc(worker, renewed.access_token, "tools/list")).status).toBe(200); // also renews the record

    const keys = [...worker.kv.store.keys()];
    expect(keys.filter((key) => /^(refresh_)?token:/.test(key))).toEqual([]);
    expect(keys.filter((key) => key.startsWith("level_token:"))).toHaveLength(2);
    expect(keys.filter((key) => key.startsWith("level_session:"))).toHaveLength(1);
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) expect(name).toMatch(/^(level_code|consent):/);
  });

  // The older version finds an object by any name that a client sends as its
  // code, but reads only "code" in it. It finishes only `state:` sign-ins.
  it("keeps open codes, screens and sign-ins out of reach of an older version", async () => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const clientId = await worker.register();
    await browser.open("/get-token");
    await browser.open(await worker.authorizePath(clientId));
    const screens = [];
    for (let i = 0; i < 2; i++) screens.push(await (await browser.signIn(await worker.authorizePath(clientId))).text());
    await browser.post([...hiddenFields(screens[0]), ["decision", "allow"]]);

    const { states } = worker.env.AUTHORIZATION_CODES as unknown as { states: Map<string, { storage: { values: Map<string, unknown> } }> };
    const waiting = [...states].filter(([, state]) => state.storage.values.size > 0);
    expect(waiting.map(([name]) => name.split(":")[0]).sort()).toEqual(["consent", "level_code"]);
    for (const [name, state] of waiting) expect([...state.storage.values.keys()], name).not.toContain("code");
    const signIns = [...worker.kv.store.keys()].filter((key) => /state:/.test(key));
    expect(signIns).toHaveLength(2);
    for (const key of signIns) expect(key).not.toMatch(/^(direct-token-)?state:/);
  });

  it("gives no rights to a record under a levels name that lost its levels", async () => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["write", "send"]);
    for (const key of [`level_token:${await hashToken(tokens.access_token)}`, `level_session:${await hashToken(tokens.refresh_token)}`]) {
      const { levels: _levels, ...rest } = JSON.parse(worker.kv.store.get(key)!);
      worker.kv.store.set(key, JSON.stringify(rest));
    }
    expect(JSON.stringify(await readRpc(await rpc(worker, tokens.access_token, "tools/call", { name: "list_mailboxes", arguments: {} })))).toMatch(DENIED);
  });

  it("leaves a grant without levels as it was, also after a refresh", async () => {
    const worker = await makeWorker();
    const tokens = await connect(worker);
    await removeLevels(worker, tokens);
    expect(await listTools(worker, tokens.access_token)).toEqual(expect.arrayContaining(["send_email", "delete_email"]));

    const renewed = await (await refresh(worker, tokens.refresh_token)).json() as Tokens;
    expect(renewed).not.toHaveProperty("access_levels");
    expect(await listTools(worker, renewed.access_token)).toContain("send_email");

    worker.setAccount("delegate");
    _resetCache();
    expect(await listTools(worker, renewed.access_token)).not.toContain("send_email");
  });

  it("never adds a level at a refresh", async () => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["write"]);
    const answer = await refresh(worker, tokens.refresh_token, { scope: "mcp:write send", levels: "send", level: "send", access_levels: "send" });
    const renewed = await answer.json() as Tokens;
    expect(renewed.access_levels).toEqual(["read", "write"]);
    const tools = await listTools(worker, renewed.access_token);
    expect(tools).toContain("delete_email");
    expect(tools).not.toContain("send_email");
  });

  it("ends for a person who leaves ALLOWED_USERS: at the next use and at a refresh", async () => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["write"]);
    Object.assign(worker.env, { ALLOWED_USERS: "other@example.com" });
    expect((await refresh(worker, tokens.refresh_token)).status).toBe(400);
    for (const path of ["/mcp", "/mcp/code"]) expect((await rpc(worker, tokens.access_token, "tools/list", {}, { path })).status).toBe(401);
  });

  it("stores a readable summary for the list of connections", async () => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["write"]);
    expect(worker.kv.metadata.get(`level_session:${await hashToken(tokens.refresh_token)}`)).toEqual({
      client: "Example App", levels: ["read", "write"], created_at: expect.any(String),
    });
  });
});

/** Ways in which a connection loses the right to do something it prepared. */
const LOSSES: [string, (worker: Worker, tokens: Tokens) => Promise<void> | void][] = [
  ["the person leaves ALLOWED_USERS", (worker) => { Object.assign(worker.env, { ALLOWED_USERS: "other@example.com" }); }],
  ["the connection is revoked", async (worker, tokens) => {
    const key = `level_session:${await hashToken(tokens.refresh_token)}`;
    worker.kv.store.set(key, JSON.stringify({ ...JSON.parse(worker.kv.store.get(key)!), revoked: true }));
  }],
  ["the connection is deleted", async (worker, tokens) => { worker.kv.store.delete(`level_session:${await hashToken(tokens.refresh_token)}`); }],
  ["the account is reduced", (worker) => { worker.setAccount("delegate", ["EMAIL_READ", "INBOX_MANAGE", "SEND", "REPLY"]); _resetCache(); }],
  ["the grant holds no level for it", async (worker, tokens) => {
    const key = `level_session:${await hashToken(tokens.refresh_token)}`;
    worker.kv.store.set(key, JSON.stringify({ ...JSON.parse(worker.kv.store.get(key)!), levels: [] }));
  }],
];

describe("action URLs do no more than the grant that made them", () => {
  const make = async (worker: Worker, token: string) =>
    JSON.parse(text(await callTool(worker, token, "generate_email_action_urls", { emailIds: ["email-1"], archiveMailboxId: "archive" })))["email-1"];

  it("needs Write, works once, and works for a grant without levels", async () => {
    const worker = await makeWorker();
    const reader = await connect(worker);
    const denied = await readRpc(await rpc(worker, reader.access_token, "tools/call", { name: "generate_email_action_urls", arguments: { emailIds: ["email-1"], archiveMailboxId: "archive" } }));
    expect(JSON.stringify(denied)).toMatch(DENIED);

    const writer = await connect(worker, ["write"]);
    const { archiveUrl } = await make(worker, writer.access_token);
    expect((await worker.call(archiveUrl, { method: "POST" })).status).toBe(200);
    expect((await worker.call(archiveUrl, { method: "POST" })).status).toBe(409);
    expect(mail.moveEmail).toHaveBeenCalledOnce();

    await removeLevels(worker, writer);
    const { deleteUrl } = await make(worker, writer.access_token);
    expect((await worker.call(deleteUrl, { method: "POST" })).status).toBe(200);
  });

  it.each(LOSSES)("stops when %s", async (_name, lose) => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["write"]);
    const urls = await make(worker, tokens.access_token);
    await lose(worker, tokens);
    for (const url of [urls.archiveUrl, urls.deleteUrl]) expect((await worker.call(url, { method: "POST" })).status).toBe(403);
    expect(mail.moveEmail).not.toHaveBeenCalled();
    expect(mail.deleteEmail).not.toHaveBeenCalled();
  });

  it.each(["config:permissions", "level_session:"])("stay usable when KV fails for a moment (%s)", async (prefix) => {
    const worker = await makeWorker();
    const urls = await make(worker, (await connect(worker, ["write"])).access_token);
    const recover = failKv(worker, prefix);
    for (const url of [urls.archiveUrl, urls.deleteUrl]) {
      const answer = await worker.call(url, { method: "POST" });
      expect(answer.status).toBe(503);
      expect(await answer.json()).toEqual({ ok: false, error: expect.stringContaining("Try again") });
    }
    expect(mail.moveEmail).not.toHaveBeenCalled();
    expect(mail.deleteEmail).not.toHaveBeenCalled();
    recover();
    for (const status of [200, 409]) expect((await worker.call(urls.deleteUrl, { method: "POST" })).status).toBe(status);
    expect(mail.deleteEmail).toHaveBeenCalledOnce();
  });

  it("never share a URL between two connections", async () => {
    const worker = await makeWorker();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() }); // the same second
    try {
      const first = await connect(worker, ["write"]);
      const second = await connect(worker, ["write"]);
      const urls = [await make(worker, first.access_token), await make(worker, second.access_token)];
      expect(new Set(urls.flatMap((u) => [u.archiveUrl, u.deleteUrl])).size).toBe(4);
      worker.kv.store.delete(`level_session:${await hashToken(first.refresh_token)}`);
      expect((await worker.call(urls[0].deleteUrl, { method: "POST" })).status).toBe(403);
      expect(mail.deleteEmail).not.toHaveBeenCalled();
      expect((await worker.call(urls[1].deleteUrl.replace(/id=[^&]+/, "id=other"), { method: "POST" })).status).toBe(403);
      expect((await worker.call(urls[1].deleteUrl, { method: "POST" })).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("still accepts a URL made before the upgrade", async () => {
    const worker = await makeWorker();
    const exp = Math.floor(Date.now() / 1000) + 3600;
    const sig = await signAction("delete", "email-1", "", exp, worker.env.ACTION_SIGNING_KEY!);
    const deleteUrl = `/api/action/delete/email-1?exp=${exp}&sig=${sig}`;
    worker.kv.store.set(`action-nonce:${sig}`, "1");
    expect((await worker.call(deleteUrl, { method: "POST" })).status).toBe(200);
  });
});

describe("attachment links do no more than the grant that made them", () => {
  const make = async (worker: Worker, token: string): Promise<string> =>
    JSON.parse(text(await callTool(worker, token, "download_attachment", { emailId: "email-1", attachmentId: "1" }))).downloadUrl;

  it("has a name that an older version does not read, and must name its connection", async () => {
    const worker = await makeWorker();
    const url = await make(worker, (await connect(worker)).access_token);
    const keys = [...worker.kv.store.keys()].filter((key) => key.includes("download:"));
    expect(keys).toEqual([`level_download:${url.split("/").pop()}`]);

    const { owner, ...link } = JSON.parse(worker.kv.store.get(keys[0])!);
    worker.kv.store.set("download:other", JSON.stringify(link)); // as the version before this one wrote it
    worker.kv.store.set("level_download:other", JSON.stringify(link));
    expect((await worker.call("/download/other")).status).toBe(404);
    worker.kv.store.set("level_download:other", JSON.stringify({ ...link, owner: { userLogin: owner.userLogin } }));
    expect((await worker.call("/download/other")).status).toBe(404);
  });

  it.each(["config:permissions", "level_session:"])("stays usable when KV fails for a moment (%s)", async (prefix) => {
    const worker = await makeWorker();
    const url = await make(worker, (await connect(worker)).access_token);
    const recover = failKv(worker, prefix);
    const answer = await worker.call(url);
    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({ error: expect.stringContaining("Try again") });
    recover();
    expect(await (await worker.call(url)).text()).toBe("file");
    expect((await worker.call(url)).status).toBe(404);
  });

  it("works with Read, once", async () => {
    const worker = await makeWorker();
    const url = await make(worker, (await connect(worker)).access_token);
    expect(await (await worker.call(url)).text()).toBe("file");
    expect((await worker.call(url)).status).toBe(404);
  });

  it.each(LOSSES)("stops when %s", async (_name, lose) => {
    const worker = await makeWorker();
    const tokens = await connect(worker);
    const url = await make(worker, tokens.access_token);
    await lose(worker, tokens);
    expect((await worker.call(url)).status).toBe(403);
  });
});

/** Open the review link, sign in, and get the review page's form. */
async function review(worker: Worker, reviewUrl: string) {
  const browser = worker.browser();
  const path = new URL(reviewUrl, ORIGIN).pathname;
  const response = await browser.signIn(path);
  const html = await response.text();
  const token = html.match(/name="token" value="([^"]+)"/)?.[1] ?? "";
  const answer = (decision: string, from = browser, headers: Record<string, string> = { Origin: "null", "Sec-Fetch-Site": "same-origin" }) =>
    from.open(path, { method: "POST", headers, body: new URLSearchParams({ token, decision }) });
  return { html, status: response.status, answer };
}

const URL_CLIENT = { modern: true, elicitation: { url: {} } };

/** Ask for a send as a client with URL elicitation, and answer its question. */
async function askToSend(worker: Worker, token: string, name = "send_email", args: Record<string, unknown> = SEND) {
  const call = async (extra: Record<string, unknown> = {}, bearer = token) =>
    readRpc(await rpc(worker, bearer, "tools/call", { name, arguments: args, ...extra }, URL_CLIENT));
  const asked = (await call()).result;
  return {
    asked,
    question: asked.inputRequests?.approval,
    answer: (action: string, bearer?: string) => call({ requestState: asked.requestState, inputResponses: { approval: { action } } }, bearer),
  };
}

describe("draft only: Write without Send", () => {
  it("makes and changes drafts, replies and forwards", async () => {
    const updateDraft = vi.spyOn(JmapClient.prototype, "updateDraft").mockResolvedValue("draft-2" as never);
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["write"]);
    for (const [name, args] of [
      ["create_draft", SEND], ["reply_to_email", REPLY], ["forward_email", { emailId: "email-1", to: ["friend@example.com"] }],
    ] as const) {
      const result = await callTool(worker, token, name, args, true);
      expect(result.isError, text(result)).toBeFalsy();
      expect(text(result)).not.toContain("/approve/send/");
    }
    expect(mail.createDraft).toHaveBeenCalledTimes(3);
    mail.getEmailById.mockResolvedValueOnce({ ...EMAIL, keywords: { $draft: true } } as never);
    const changed = await callTool(worker, token, "update_draft", { draftId: "draft-1", body: "New" });
    expect(changed.isError, text(changed)).toBeFalsy();
    expect(updateDraft).toHaveBeenCalledOnce();
    expect(mail.submitDraft).not.toHaveBeenCalled();
  });

  // `off` is the strictest check: nothing but the level stands in the way.
  it.each(["required", "client", "off"])("has no path to send in approval mode %s", async (mode) => {
    const sendEmail = vi.spyOn(JmapClient.prototype, "sendEmail").mockResolvedValue("sent-1");
    const sendCopy = vi.spyOn(JmapClient.prototype, "sendCopy").mockResolvedValue("sent-2");
    const worker = await makeWorker({ vars: { SEND_APPROVAL_MODE: mode, INLINE_REPLY_APPROVAL: "trust-client" } });
    const { access_token: token } = await connect(worker, ["write"]);
    const sender = (await connect(worker, ["write", "send"])).access_token;
    const forward = { emailId: "email-1", to: ["friend@example.com"] };
    const sends: [string, Record<string, unknown>][] = [
      ["send_email", SEND], ["send_copy", forward], ["reply_to_email", REPLY_NOW], ["forward_email", { ...forward, sendImmediately: true }],
    ];
    // An approval of another connection, to try to approve it from this one.
    let foreign = "none";
    if (mode === "required") foreign = (await callTool(worker, sender, "send_email", SEND, true)).structuredContent.approvalId;
    vi.clearAllMocks();

    for (const [name, args] of [...sends, ["ui_approve_send", { approvalId: foreign }], ["ui_get_send_review", { approvalId: foreign }]] as [string, Record<string, unknown>][]) {
      // The CLI and OpenClaw use the first line: /mcp with a plain client.
      for (const options of [{}, { modern: true }, URL_CLIENT]) {
        expect(JSON.stringify(await readRpc(await rpc(worker, token, "tools/call", { name, arguments: args }, options))), name).toMatch(DENIED);
      }
      execute.mockImplementation(async (_code: string, bindings: any) => ({
        result: await bindings[0].fns.request({ method: "POST", path: `/tools/${name}`, body: args }),
      }));
      const inCode = await readRpc(await rpc(worker, token, "tools/call", { name: "execute", arguments: { code: "async () => 1" } }, { path: "/mcp/code" }));
      expect(JSON.stringify(inCode), `${name} in Code Mode`).toMatch(DENIED);
    }
    for (const spy of [sendEmail, sendCopy, mail.createDraft, mail.submitDraft]) expect(spy).not.toHaveBeenCalled();
    if (mode === "required") expect((await getSendApproval(worker.env, foreign))?.status).toBe("pending");
  });

  it("gets action URLs that organize email and nothing else", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["write"]);
    const urls = JSON.parse(text(await callTool(worker, token, "generate_email_action_urls", { emailIds: ["email-1"], archiveMailboxId: "archive" })))["email-1"];
    for (const url of Object.values(urls) as string[]) {
      for (const action of ["send", "reply", "approve"]) {
        const changed = url.replace(/\/action\/\w+\//, `/action/${action}/`);
        expect(changed).not.toBe(url);
        expect((await worker.call(changed, { method: "POST" })).status).toBeGreaterThanOrEqual(400);
      }
    }
    expect(mail.submitDraft).not.toHaveBeenCalled();
  });
});

describe("send with approval", () => {
  it("asks with a URL to the signed-in page, and sends once after Approve", async () => {
    const worker = await makeWorker();
    const { asked, question, answer } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
    expect(asked.resultType).toBe("input_required");
    expect(question).toMatchObject({ method: "elicitation/create", params: { mode: "url" } });
    expect(question.params).not.toHaveProperty("requestedSchema");
    expect(question.params.url).toMatch(/^https:\/\/worker\.example\/approve\/send\/[0-9a-f-]{36}$/);

    // The client's own "accept" only means that it opened the page.
    expect(text((await answer("accept")).result)).toContain("Nothing will be sent until you approve it");
    expect(mail.submitDraft).not.toHaveBeenCalled();

    const page = await review(worker, question.params.url);
    expect(page.html).toContain("Approve and send");
    expect(await (await page.answer("approve")).text()).toContain("Email sent");
    expect((await page.answer("approve")).status).toBe(403);
    expect(mail.submitDraft).toHaveBeenCalledOnce();
    expect(text((await answer("accept")).result)).toContain("Email sent successfully");
  });

  it("keeps the draft after Decline on the page", async () => {
    const worker = await makeWorker();
    const { question, answer } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
    const page = await review(worker, question.params.url);
    expect(await (await page.answer("decline")).text()).toContain("draft remains");
    expect(text((await answer("accept")).result)).toContain("was declined. Draft ID: draft-1");
    expect(mail.submitDraft).not.toHaveBeenCalled();
    expect(mail.deleteEmail).not.toHaveBeenCalled();
  });

  it.each(["decline", "cancel"])("cannot be approved any more after the client says %s", async (action) => {
    const worker = await makeWorker();
    const { question, answer } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
    const page = await review(worker, question.params.url);
    expect(text((await answer(action)).result)).toContain("was declined");
    expect(await (await page.answer("approve")).text()).toContain("Email not sent");
    expect(mail.submitDraft).not.toHaveBeenCalled();
  });

  it("expires after ten minutes", async () => {
    const worker = await makeWorker();
    const { question } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
    const page = await review(worker, question.params.url);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 + 1000 });
    try {
      const answer = await page.answer("approve");
      expect(answer.status).toBe(410);
      expect(await answer.text()).toContain("Nothing was sent");
    } finally {
      vi.useRealTimers();
    }
    expect(mail.submitDraft).not.toHaveBeenCalled();
  });

  it.each([
    ["no elicitation", { modern: true }],
    // An agent can answer a form, so a form never approves a send.
    ["form elicitation only", { modern: true, elicitation: { form: {} } }],
    ["an empty elicitation capability", { modern: true, elicitation: {} }],
    ["a 2025-era client", {}],
  ])("falls back to the review address in the result: %s", async (_name, options) => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["send"]);
    const { result } = await readRpc(await rpc(worker, token, "tools/call", { name: "send_email", arguments: SEND }, options));
    expect(result.inputRequests).toBeUndefined();
    const url = text(result).match(/https:\S+\/approve\/send\/\S+/)![0];
    expect(mail.submitDraft).not.toHaveBeenCalled();
    expect(await (await (await review(worker, url)).answer("approve")).text()).toContain("Email sent");
    expect(mail.submitDraft).toHaveBeenCalledOnce();
  });

  it("does not send a draft that changed before or after the page opened", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["send"]);
    const before = await askToSend(worker, token);
    const after = await askToSend(worker, token);
    const open = await review(worker, after.question.params.url);
    mail.getDraftApprovalSnapshot.mockImplementation(async () => ({ ...DRAFT, blobId: "raw-2" }));
    expect((await review(worker, before.question.params.url)).html).toContain("<h1>Draft changed</h1>");
    expect((await open.answer("approve")).status).toBe(409);
    expect(mail.submitDraft).not.toHaveBeenCalled();
  });

  it.each(LOSSES)("keeps the draft when %s after the review page opened", async (_name, lose) => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["send"]);
    const { asked, question } = await askToSend(worker, tokens.access_token);
    expect(asked.resultType).toBe("input_required");
    const page = await review(worker, question.params.url);
    await lose(worker, tokens);
    expect((await page.answer("approve")).status).toBe(403);
    expect(mail.submitDraft).not.toHaveBeenCalled();
    expect(mail.deleteEmail).not.toHaveBeenCalled();
    expect((await getSendApproval(worker.env, question.params.url.split("/").pop()!))?.status).toBe("declined");
  });

  it.each(LOSSES)("does not show the email when %s before the review page opened", async (_name, lose) => {
    const worker = await makeWorker();
    const tokens = await connect(worker, ["send"]);
    const { question } = await askToSend(worker, tokens.access_token);
    mail.getDraftApprovalSnapshot.mockClear();
    await lose(worker, tokens);
    const page = await review(worker, question.params.url);
    expect(page.status).toBe(403);
    expect(page.html).not.toContain("friend@example.com");
    expect(mail.getDraftApprovalSnapshot).not.toHaveBeenCalled();
    if (_name !== "the person leaves ALLOWED_USERS") {
      expect((await getSendApproval(worker.env, question.params.url.split("/").pop()!))?.status).toBe("declined");
    }
  });

  it.each(["config:permissions", "level_session:"])("keeps the approval open when KV fails for a moment, and never sends (%s)", async (prefix) => {
    const worker = await makeWorker();
    const { question } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
    const status = async () => (await getSendApproval(worker.env, question.params.url.split("/").pop()!))?.status;
    let recover = failKv(worker, prefix);
    const failed = await review(worker, question.params.url);
    expect(failed.status).toBe(502);
    expect(failed.html).toContain("Review and try again");
    expect(failed.html).not.toContain("friend@example.com");
    expect(await status()).toBe("pending");

    recover();
    const open = await review(worker, question.params.url);
    recover = failKv(worker, prefix);
    const answer = await open.answer("approve");
    expect(answer.status).toBe(502);
    expect(await answer.text()).toContain("Review and try again");
    expect(await status()).toBe("pending");
    expect(mail.submitDraft).not.toHaveBeenCalled();

    recover();
    expect(await (await (await review(worker, question.params.url)).answer("approve")).text()).toContain("Email sent");
    expect(mail.submitDraft).toHaveBeenCalledOnce();
  });

  it("accepts the same person when Access spells the address with other capitals", async () => {
    const worker = await makeWorker();
    const { question } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
    worker.access.email = OWNER.toUpperCase();
    expect(await (await (await review(worker, question.params.url)).answer("approve")).text()).toContain("Email sent");
    expect(mail.submitDraft).toHaveBeenCalledOnce();
  });

  // Editing a draft in Fastmail makes a new draft with a new id.
  it.each([
    ["edited or deleted", []],
    ["sent from Fastmail", [{ id: "draft-1", blobId: "raw-1", keywords: {} }]],
  ])("says that the draft changed when it was %s", async (_name, list) => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["send"]);
    const before = await askToSend(worker, token);
    const after = await askToSend(worker, token);
    const open = await review(worker, after.question.params.url);
    mail.getDraftApprovalSnapshot.mockRestore();
    vi.spyOn(JmapClient.prototype, "makeRequest").mockResolvedValue({ methodResponses: [["Email/get", { list }, "0"]], sessionState: "" });
    const answer = await open.answer("approve");
    const late = await review(worker, before.question.params.url);
    for (const [status, html] of [[answer.status, await answer.text()], [late.status, late.html]] as const) {
      expect(status).toBe(409);
      expect(html).toContain("<h1>Draft changed</h1>");
      expect(html).not.toMatch(/not found|try again/i);
    }
    for (const { question } of [before, after]) {
      expect((await getSendApproval(worker.env, question.params.url.split("/").pop()!))?.status).toBe("declined");
    }
    expect(mail.submitDraft).not.toHaveBeenCalled();
  });

  it("labels Cc and Bcc, names every attachment and has no script", async () => {
    mail.getDraftApprovalSnapshot.mockImplementation(async () => ({
      ...DRAFT, cc: ["cc@example.com"], bcc: ["hidden@example.com"],
      attachments: [{ blobId: "b", name: "", type: "image/png", size: 10 }],
    }));
    const worker = await makeWorker();
    const { question } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
    const { html } = await review(worker, question.params.url);
    expect(html).not.toContain("<script");
    const words = html.replace(/<style>[\s\S]*?<\/style>|<[^>]+>/g, " ").replace(/\s+/g, " ");
    expect(words).toContain("To: friend@example.com");
    expect(words).toContain("Cc: cc@example.com");
    expect(words).toContain("Bcc: hidden@example.com");
    expect(words).toContain("Attachments (1)");
    expect(words).toContain("No file name");
  });

  it.each([
    [0, "10 minutes"], [90, "8 minutes"], [8 * 60 + 30, "1 minute"], [9 * 60 + 30, "less than a minute"],
  ])("says how much time is left, without a time zone (opened after %i seconds)", async (seconds, left) => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
    try {
      const worker = await makeWorker();
      const { question } = await askToSend(worker, (await connect(worker, ["send"])).access_token);
      vi.setSystemTime(Date.now() + seconds * 1000);
      const { html } = await review(worker, question.params.url);
      expect(html).toContain(`Approval expires ${left} after you opened this page<`);
      expect(html).not.toContain("UTC");
    } finally {
      vi.useRealTimers();
    }
  });

  it("belongs to the owner, the connection and the browser that signed in", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["send"]);
    const other = (await connect(worker, ["write", "send"])).access_token;
    const { question, answer } = await askToSend(worker, token);
    const path = new URL(question.params.url).pathname;

    // Another connection of the same person cannot continue the request.
    const stolen = await answer("decline", other);
    expect(stolen.error ?? stolen.result?.isError).toBeTruthy();

    // Another person cannot open the page.
    Object.assign(worker.env, { ALLOWED_USERS: `${OWNER},second@example.com` });
    worker.access.email = "second@example.com";
    expect((await worker.browser().signIn(path)).status).toBe(403);
    worker.access.email = OWNER;

    // The sign-in and the form stay in one browser and on this site.
    const start = await worker.browser().open(path);
    const elsewhere = await worker.browser().open(worker.signedIn(start.headers.get("Location")!));
    expect(await elsewhere.text()).toContain("another browser");
    const page = await review(worker, question.params.url);
    const stranger = worker.browser();
    expect((await page.answer("approve", stranger)).status).toBe(403);
    await stranger.open("/get-token");
    expect((await page.answer("approve", stranger)).status).toBe(403);
    expect((await page.answer("approve", undefined, { Origin: "https://evil.example" })).status).toBe(403);
    expect((await page.answer("approve", undefined, {})).status).toBe(403);
    expect(mail.submitDraft).not.toHaveBeenCalled();
    expect(await (await page.answer("approve")).text()).toContain("Email sent");
  });
});

describe("the review card", () => {
  it("does not show the draft when the account lost the right to that send", async () => {
    const worker = await makeWorker();
    const { access_token: token } = await connect(worker, ["write", "send"]);
    const { question } = await askToSend(worker, token, "reply_to_email", REPLY_NOW);
    const approvalId = question.params.url.split("/").pop()!;
    const card = async () => callTool(worker, token, "ui_get_send_review", { approvalId }, true);
    expect(JSON.stringify(await card())).toContain("friend@example.com");

    worker.setAccount("admin", ["REPLY"]);
    _resetCache();
    mail.getDraftApprovalSnapshot.mockClear();
    const { structuredContent, content } = await card();
    expect(JSON.stringify([structuredContent, content])).not.toMatch(/friend@example\.com|Hello/);
    expect(structuredContent).toMatchObject({ status: "pending", to: [], previewDocument: "", canApproveInline: false });
    expect(mail.getDraftApprovalSnapshot).not.toHaveBeenCalled();
  });
});

describe("the Send button of the review card", () => {
  const knownRecipient = () => {
    vi.spyOn(JmapClient.prototype, "getIdentities").mockResolvedValue([{ email: OWNER }] as never);
    vi.spyOn(JmapClient.prototype, "findPreviouslySentRecipients").mockResolvedValue(new Set(["friend@example.com"]) as never);
  };

  // The server gets the same request for a click and for a model's own call.
  it.each([undefined, "on", "off"])("is not there with INLINE_REPLY_APPROVAL=%s: the reply goes through the page", async (value) => {
    knownRecipient();
    const worker = await makeWorker({ vars: value ? { INLINE_REPLY_APPROVAL: value } : {} });
    const { access_token: token } = await connect(worker, ["write", "send"]);
    expect(await listTools(worker, token, true)).not.toContain("ui_approve_send");
    const { question } = await askToSend(worker, token, "reply_to_email", REPLY_NOW);
    const approvalId = question.params.url.split("/").pop()!;
    const card = await callTool(worker, token, "ui_get_send_review", { approvalId }, true);
    expect(card.structuredContent.canApproveInline).toBe(false);
    expect(JSON.stringify(await readRpc(await rpc(worker, token, "tools/call", { name: "ui_approve_send", arguments: { approvalId } }, { modern: true })))).toMatch(DENIED);
    expect(mail.submitDraft).not.toHaveBeenCalled();
    expect(await (await (await review(worker, question.params.url)).answer("approve")).text()).toContain("Email sent");
  });

  it("works with trust-client, only for the connection that prepared the reply", async () => {
    knownRecipient();
    const worker = await makeWorker({ vars: { INLINE_REPLY_APPROVAL: "trust-client" } });
    const maker = (await connect(worker, ["write", "send"])).access_token;
    const other = (await connect(worker, ["write", "send"])).access_token;
    const { structuredContent } = await callTool(worker, maker, "reply_to_email", REPLY_NOW, true);
    expect(structuredContent.inlineApproval).toBe(true);
    const { approvalId } = structuredContent;
    for (const tool of ["ui_get_send_review", "ui_approve_send"]) {
      expect(text(await callTool(worker, other, tool, { approvalId }, true))).toMatch(DENIED);
    }
    expect(mail.submitDraft).not.toHaveBeenCalled();
    expect(text(await callTool(worker, maker, "ui_approve_send", { approvalId }, true))).toContain("Email sent");
  });
});

describe("/get-token uses the same screen", () => {
  async function directToken(worker: Worker, levels: string[]) {
    const browser = worker.browser();
    const screen = await browser.signIn("/get-token");
    const html = await screen.text();
    expect(html).toContain("A command-line token");
    expect(html).not.toContain('id="token"');
    const done = await (await browser.post([...hiddenFields(html), ...levels.map((l): [string, string] => ["level", l]), ["decision", "allow"]])).text();
    return { done, token: done.match(/<code id="token">([^<]+)<\/code>/)![1] };
  }

  it("makes a token with the chosen levels only", async () => {
    const worker = await makeWorker();
    const { done, token } = await directToken(worker, ["write"]);
    expect(done).toContain("with this access: Read, Write");
    const tools = await listTools(worker, token);
    expect(tools).toContain("delete_email");
    expect(tools).not.toContain("send_email");
  });

  it.each(["flag", "delete"])("makes a token that its session record revokes (%s)", async (method) => {
    const worker = await makeWorker();
    const { token } = await directToken(worker, []);
    const access = JSON.parse(worker.kv.store.get(`level_token:${await hashToken(token)}`)!);
    expect(access).toMatchObject({ client_id: "direct-token", user_login: OWNER, levels: ["read"] });
    const key = `level_session:${access.refresh_token_hash}`;
    if (method === "delete") worker.kv.store.delete(key);
    else worker.kv.store.set(key, JSON.stringify({ ...JSON.parse(worker.kv.store.get(key)!), revoked: true }));
    expect((await rpc(worker, token, "tools/list")).status).toBe(401);
  });

  it("makes nothing on Cancel", async () => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const html = await (await browser.signIn("/get-token")).text();
    const answer = await browser.post([...hiddenFields(html), ["decision", "cancel"]]);
    expect(await answer.text()).toContain("No access was given");
    expect([...worker.kv.store.keys()].filter((key) => /token:|session:/.test(key))).toEqual([]);
  });
});

