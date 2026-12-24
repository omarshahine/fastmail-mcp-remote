import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: class {} }));

import { cleanClientName } from "../src/consent-page";
import { hashToken } from "../src/oauth-utils";
import { _resetCache } from "../src/permissions";
import { failKv, hiddenFields, leaveTarget, makeWorker, ORIGIN, OWNER, redeem, REDIRECT, type Worker } from "./helpers/worker";

beforeEach(() => _resetCache());
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const FLOWS = ["client", "/get-token"] as const;
const startPath = async (worker: Worker, flow: (typeof FLOWS)[number]) =>
  flow === "client" ? worker.authorizePath(await worker.register()) : flow;

async function openScreen(options: Parameters<typeof makeWorker>[0] = {}, name: unknown = "Example App") {
  const worker = await makeWorker(options);
  const browser = worker.browser();
  const clientId = await worker.register(name);
  const response = await browser.signIn(await worker.authorizePath(clientId));
  const html = await response.text();
  return { worker, browser, clientId, response, html, hidden: response.status === 200 ? hiddenFields(html) : [] };
}
const ALLOW: [string, string] = ["decision", "allow"];

/** No code or token came out of an answer. */
async function expectNothing(worker: Worker, response: Response, status: number) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Location")).toBeNull();
  const html = await response.text();
  expect(html).not.toMatch(/http-equiv="refresh"|id="token"|id="authCode"/);
  expect([...worker.kv.store.keys()].filter((key) => /token:|session:/.test(key))).toEqual([]);
  return html;
}

const box = (html: string, level: string) => html.match(new RegExp(`<input[^>]*id="level-${level}"[^>]*>`))![0];

/** The words below a box. */
const about = (html: string, level: string) =>
  html.match(new RegExp(`<p id="about-${level}">([\\s\\S]*?)</p>`))![1].replace(/<[^>]+>/g, "");

describe("the text of each level says only what is on", () => {
  const WAIT = "wait for your approval on a web page that we open for you";
  const INVITATIONS = "Invitations to guests of calendar events (with Write) go out without your approval";
  const FULL = {
    read: "Search and read your email, contacts and calendars. Always on.",
    write: "Draft emails and replies, move, delete and organize your email, and add events to your calendars",
    send: `Emails ${WAIT}. ${INVITATIONS}`,
  };

  it.each<[string, string[], Partial<typeof FULL>]>([
    ["everything on", [], {}],
    ["contacts and calendars off", ["CONTACTS", "CALENDAR_READ", "CALENDAR_WRITE"], {
      read: "Search and read your email. Always on. Contacts and calendars are off for this account.",
      write: "Draft emails and replies, and move, delete and organize your email. Adding calendar events is off for this account.",
      send: `Emails ${WAIT}`,
    }],
    ["contacts off", ["CONTACTS"], { read: "Search and read your email and calendars. Always on. Contacts are off for this account." }],
    ["email off", ["EMAIL_READ"], { read: "Search and read your contacts and calendars. Always on. Searching and opening email is off for this account." }],
    ["email off everywhere", ["EMAIL_READ", "DRAFT", "REPLY", "INBOX_MANAGE", "SEND"], {
      read: "Search and read your contacts and calendars. Always on. Email is off for this account.",
      write: "Add events to your calendars. Drafts are off for this account. Moving, deleting and organizing email is off for this account.",
      send: "Not available for this account.",
    }],
    ["calendars can be written but not read", ["CONTACTS", "CALENDAR_READ"], {
      read: "Search and read your email. Always on. Reading contacts and calendars is off for this account.",
    }],
    ["nothing to read", ["EMAIL_READ", "CONTACTS", "CALENDAR_READ"], {
      read: "See which functions it may use, your sign-in address and your role. Always on. Searching and opening email is off for this account. Reading contacts and calendars is off for this account.",
    }],
    ["only calendar writes off", ["CALENDAR_WRITE"], {
      write: "Draft emails and replies, and move, delete and organize your email. Adding calendar events is off for this account.",
      send: `Emails ${WAIT}`,
    }],
    ["only calendar events to write", ["DRAFT", "REPLY", "INBOX_MANAGE"], {
      write: "Add events to your calendars. Drafts are off for this account. Moving, deleting and organizing email is off for this account.",
      send: `New emails and copies ${WAIT}. ${INVITATIONS}. Sending replies and forwards is off for this account.`,
    }],
    ["new drafts off", ["DRAFT"], {
      write: "Draft replies and forwards, move, delete and organize your email, and add events to your calendars. Creating new drafts and editing drafts is off for this account.",
    }],
    ["META off: not named, because its one tool reads no email, contacts or calendars", ["META"], {}],
    ["replies off", ["REPLY"], {
      write: "Draft new emails, move, delete and organize your email, and add events to your calendars. Creating reply and forward drafts is off for this account.",
      send: `New emails and copies ${WAIT}. ${INVITATIONS}. Sending replies and forwards is off for this account.`,
    }],
    // A guest needs the right to send new email too, so there are no invitations here.
    ["new email off", ["SEND"], {
      send: `Replies and forwards ${WAIT}. Sending new emails and copies, and inviting guests to calendar events, is off for this account.`,
    }],
    ["new email and calendar events off", ["SEND", "CALENDAR_WRITE"], {
      write: "Draft emails and replies, and move, delete and organize your email. Adding calendar events is off for this account.",
      send: `Replies and forwards ${WAIT}. Sending new emails and copies is off for this account.`,
    }],
    ["all writing off", ["DRAFT", "REPLY", "INBOX_MANAGE", "CALENDAR_WRITE", "SEND"], {
      write: "Not available for this account.", send: "Not available for this account.",
    }],
  ])("%s", async (_name, disabled, changed) => {
    const { html } = await openScreen({ disabled });
    expect({ read: about(html, "read"), write: about(html, "write"), send: about(html, "send") }).toEqual({ ...FULL, ...changed });
  });

  it.each([
    [{ SEND_APPROVAL_MODE: "off" }, "Send replies and forwards on your behalf, without asking you first."],
    [{ SEND_APPROVAL_MODE: "client" }, "Send replies and forwards on your behalf. This server does not ask you first: the app decides if it asks."],
    [{ INLINE_REPLY_APPROVAL: "trust-client" }, `Replies and forwards ${WAIT}.`],
  ])("also with %j when new email is off", async (vars, words) => {
    const { html } = await openScreen({ vars, disabled: ["SEND"] });
    expect(about(html, "send")).toBe(`${words} Sending new emails and copies, and inviting guests to calendar events, is off for this account.`);
  });
});

describe("the access screen", () => {
  it("shows who asks, where the answer goes, who is signed in, and Read only by default", async () => {
    const { response, html } = await openScreen();
    expect(response.status).toBe(200);
    expect(html).toContain("<bdi>Example App</bdi> wants to access your Fastmail account");
    expect(html).toContain("<dd>claude.ai</dd>");
    expect(html).toContain(OWNER);
    for (const words of [
      "Search and read your email, contacts and calendars",
      "Draft emails and replies, move, delete and organize your email, and add events to your calendars",
      "Emails wait for your approval on a web page that we open for you. Invitations to guests of calendar events (with Write) go out without your approval", "It gets no other data", "that connection keeps its access until you remove it",
      ">Switch user<", ">Allow<", ">Cancel<",
    ]) expect(html).toContain(words);
    expect(box(html, "read")).toMatch(/disabled checked/);
    for (const level of ["write", "send"]) expect(box(html, level)).not.toMatch(/checked|disabled/);
  });

  it.each([
    [{ SEND_APPROVAL_MODE: "off" }, "Send email on your behalf, without asking you first"],
    [{ SEND_APPROVAL_MODE: "client" }, "This server does not ask you first: the app decides if it asks"],
    [{ SEND_APPROVAL_MODE: "typo" }, "Emails wait for your approval on a web page that we open for you"],
    [{ INLINE_REPLY_APPROVAL: "on" }, "Emails wait for your approval on a web page that we open for you"],
    [{ INLINE_REPLY_APPROVAL: "trust-client" }, "the app itself can approve replies to people you have emailed before"],
  ])("says what Send means with %j", async (vars, words) => {
    expect((await openScreen({ vars })).html).toContain(words);
  });

  it("has a label and a description for every box, and Cancel as the form's default button", async () => {
    const { html } = await openScreen();
    for (const level of ["read", "write", "send"]) {
      expect(html).toContain(`<label for="level-${level}">`);
      expect(box(html, level)).toContain(`aria-describedby="about-${level}"`);
      expect(html).toContain(`id="about-${level}"`);
    }
    expect(html.indexOf(">Cancel<")).toBeLessThan(html.indexOf(">Allow<"));
  });

  it("shows a level that the account does not have, and refuses it when posted anyway", async () => {
    const { worker, browser, html, hidden } = await openScreen({ role: "delegate" });
    expect(box(html, "send")).toMatch(/disabled/);
    expect(about(html, "send")).toBe("Not available for this account.");
    expect(box(html, "write")).not.toMatch(/disabled/);
    expect(about(html, "write")).toBe("Draft emails and replies, and move, delete and organize your email. Adding calendar events is off for this account.");
    expect(await expectNothing(worker, await browser.post([...hidden, ["level", "send"], ALLOW]), 400)).toContain("does not have");
  });

  it("does not store Read when the account does not have it", async () => {
    const disabled = ["EMAIL_READ", "CONTACTS", "CALENDAR_READ", "META"];
    const { worker, browser, html, hidden } = await openScreen({ disabled });
    expect(box(html, "read")).not.toMatch(/checked/);
    await browser.post([...hidden, ["level", "write"], ALLOW]).then(async (answer) => {
      const code = leaveTarget(await answer.text()).searchParams.get("code")!;
      const tokens = await (await redeem(worker, hidden[1][1], code)).json() as { access_levels: string[] };
      expect(tokens.access_levels).toEqual(["write"]);
    });

    const nothing = await openScreen({ disabled });
    expect(await expectNothing(nothing.worker, await nothing.browser.post([...nothing.hidden, ALLOW]), 400)).toContain("No access was picked");
  });

  it("does not add Read that the screen did not offer, when the account gets it later", async () => {
    const { worker, browser, hidden } = await openScreen({ disabled: ["EMAIL_READ", "CONTACTS", "CALENDAR_READ", "META"] });
    worker.setAccount("admin");
    _resetCache();
    const code = leaveTarget(await (await browser.post([...hidden, ["level", "write"], ALLOW])).text()).searchParams.get("code")!;
    expect(await (await redeem(worker, hidden[1][1], code)).json()).toMatchObject({ access_levels: ["write"] });
  });

  it.each([true, false])("refuses a form over the limit without using up the page (Content-Length: %s)", async (declared) => {
    const { worker, browser, hidden } = await openScreen();
    const big = new URLSearchParams([...hidden, ["decision", "allow"], ["pad", "x".repeat(70_000)]]).toString();
    // Without a length the bytes have to be counted.
    const body = declared ? big : new Blob([big]).stream();
    const answer = await browser.open("/mcp/consent", {
      method: "POST", body, duplex: "half",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Sec-Fetch-Site": "same-origin", ...(declared ? { "Content-Length": String(big.length) } : {}) },
    } as RequestInit);
    await expectNothing(worker, answer, 413);
    for (const type of ["application/x-www-form-urlencoded", "application/json"]) {
      const token = await worker.call("/mcp/token", { method: "POST", headers: { "Content-Type": type }, body: big });
      expect(token.status).toBe(413);
      expect(await token.json()).toMatchObject({ error: "invalid_request" });
    }
    expect(leaveTarget(await (await browser.post([...hidden, ALLOW])).text()).searchParams.has("code")).toBe(true);
  });

  it("checks the account again when the answer arrives", async () => {
    const { worker, browser, hidden } = await openScreen();
    worker.setAccount("delegate");
    _resetCache();
    await expectNothing(worker, await browser.post([...hidden, ["level", "send"], ALLOW]), 400);

    const second = await openScreen();
    Object.assign(second.worker.env, { ALLOWED_USERS: "other@example.com" });
    const target = leaveTarget(await (await second.browser.post([...second.hidden, ALLOW])).text());
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.searchParams.has("code")).toBe(false);
  });

  it("has no script, no link and no frame, and posts only to this site", async () => {
    const { response, html } = await openScreen({}, `<a href="https://evil.example">x</a><script>1</script>`);
    expect(html).not.toMatch(/<script|<a[\s>]|<iframe|<img|javascript:/i);
    expect(html).toContain("&lt;script&gt;");
    const csp = response.headers.get("Content-Security-Policy")!;
    for (const rule of ["default-src 'none'", "script-src 'none'", "form-action 'self'", "frame-ancestors 'none'", "base-uri 'none'"]) expect(csp).toContain(rule);
  });

  it("names a loopback app as an app on this computer, without anything else from the address", async () => {
    const worker = await makeWorker();
    const id = await worker.register("CLI", "http://127.0.0.1/callback");
    const html = await (await worker.browser().signIn(await worker.authorizePath(id, { redirect_uri: "http://127.0.0.1:53187/callback" }))).text();
    expect(html).toContain("<dd>127.0.0.1:53187 (an app on this computer)</dd>");
    expect(html).not.toContain("/callback");
  });
});

describe("the client name", () => {
  it.each([
    ["Example\u202Egnp.exe", "Examplegnp.exe"],
    ["\u2066A\u2069 \u200Bpp\u0000\u0007", "A pp"],
    ["line one\r\n\tline two\u2028three", "line one line two three"],
    ["\u200E\u200F \n", "An app without a name"],
    [{ toString: "x" }, "An app without a name"],
    [undefined, "An app without a name"],
    ["名前 アプリ é", "名前 アプリ é"],
  ])("cleans %j", (name, expected) => expect(cleanClientName(name)).toBe(expected));

  it("limits the length by characters and shows the cleaned name", async () => {
    expect([...cleanClientName("😀".repeat(500))]).toHaveLength(61);
    const { html } = await openScreen({}, `\u202E${"W".repeat(900)}`);
    expect(html).toContain(`<bdi>${"W".repeat(60)}…</bdi>`);
    expect(html).not.toContain("\u202E");
    expect(html).not.toContain("W".repeat(61));
  });
});

it("refuses to register a name over 1000 characters", async () => {
  const worker = await makeWorker();
  const register = (client_name: unknown) =>
    worker.call("/register", { method: "POST", body: JSON.stringify({ client_name, redirect_uris: [REDIRECT] }) });
  for (const name of ["x".repeat(1001), { long: "x".repeat(1001) }]) {
    const answer = await register(name);
    expect(answer.status).toBe(400);
    expect(await answer.json()).toEqual({ error: "invalid_client_metadata", error_description: "client_name is too long (at most 1000 characters)" });
  }
  expect([...worker.kv.store.keys()].filter((key) => key.startsWith("client:"))).toEqual([]);
  expect((await register("x".repeat(1000))).status).toBe(201);
});

describe("answers", () => {
  it("Allow gives the client a one-time code that needs its verifier", async () => {
    const { worker, browser, clientId, hidden } = await openScreen();
    const answer = await browser.post([...hidden, ["level", "write"], ALLOW]);
    const target = leaveTarget(await answer.text());
    expect(target.origin + target.pathname).toBe(REDIRECT);
    expect(target.searchParams.get("state")).toBe("a:b");
    const code = target.searchParams.get("code")!;
    expect((await redeem(worker, clientId, code, { code_verifier: "wrong" })).status).toBe(400);
    expect((await redeem(worker, clientId, code, { redirect_uri: "https://claude.ai/other" })).status).toBe(400);
    expect((await redeem(worker, clientId, code, { levels: "send", access_levels: "send" })).status).toBe(200);
    expect((await redeem(worker, clientId, code)).status).toBe(400);
    const session = [...worker.kv.store].find(([key]) => key.startsWith("level_session:"))![1];
    expect(JSON.parse(session).levels).toEqual(["read", "write"]);
  });

  it("Cancel gives the client access_denied and nothing else", async () => {
    const { browser, hidden } = await openScreen();
    const target = leaveTarget(await (await browser.post([...hidden, ["level", "write"], ["decision", "cancel"]])).text());
    expect(target.origin + target.pathname).toBe(REDIRECT);
    expect(Object.fromEntries(target.searchParams)).toEqual({
      error: "access_denied", error_description: "The user did not allow access", state: "a:b",
    });
  });

  it.each(FLOWS)("Switch user ends the Access session and starts the same request again (%s)", async (flow) => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const html = await (await browser.signIn(await startPath(worker, flow))).text();
    const hidden = hiddenFields(html);
    const target = leaveTarget(await (await browser.post([...hidden, ["decision", "switch"]])).text());
    expect(target.origin + target.pathname).toBe("https://example-team.cloudflareaccess.com/cdn-cgi/access/logout");
    const next = new URL(target.searchParams.get("returnTo")!);
    expect(next.origin).toBe(target.origin);

    Object.assign(worker.env, { ALLOWED_USERS: `${OWNER},second@example.com` });
    worker.access.email = "second@example.com";
    const again = await (await browser.open(worker.signedIn(next.toString()))).text();
    expect(again).toContain("second@example.com");
    expect(hiddenFields(again)[1]).toEqual(hidden[1]); // the same client
    expect(hiddenFields(again)[0]).not.toEqual(hidden[0]);
    expect((await browser.post([...hidden, ALLOW])).status).toBe(400); // the first page is used up
  });

  it("shows a code to copy when the client has no redirect address", async () => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const html = await (await browser.signIn(`/mcp/authorize?${new URLSearchParams({ client_id: "cli", redirect_uri: "urn:ietf:wg:oauth:2.0:oob" })}`)).text();
    expect(html).toContain("A code is shown here");
    const done = await (await browser.post([...hiddenFields(html), ALLOW])).text();
    expect(done).toMatch(/id="authCode">[0-9a-f]{64}</);
  });

  it("names an app on the manual code screen only when it registered that flow", async () => {
    const worker = await makeWorker();
    const manual = "urn:ietf:wg:oauth:2.0:oob";
    const screen = async (redirect: string) => {
      const clientId = await worker.register("Known App", redirect);
      const path = `/mcp/authorize?${new URLSearchParams({ client_id: clientId, redirect_uri: manual })}`;
      return (await worker.browser().signIn(path)).text();
    };
    const other = await screen(REDIRECT);
    expect(other).toContain("A code is shown here");
    expect(other).toContain("An app without a name");
    expect(other).not.toContain("Known App");
    expect(await screen(manual)).toContain("<bdi>Known App</bdi>");
  });

  it("still starts the manual flow when the name of the app cannot be looked up", async () => {
    const worker = await makeWorker();
    const read = worker.kv.get.getMockImplementation()!;
    worker.kv.get.mockImplementation(async (key, type) => {
      if (new TextEncoder().encode(key).length > 512) throw new Error("KV GET failed: 414 UTF-8 encoded length exceeds key length limit of 512.");
      return read(key, type);
    });
    const path = `/mcp/authorize?${new URLSearchParams({ client_id: "x".repeat(600), redirect_uri: "urn:ietf:wg:oauth:2.0:oob" })}`;
    expect(await (await worker.browser().signIn(path)).text()).toContain("An app without a name");
  });

  it("does not tell the client which other person signed in", async () => {
    const worker = await makeWorker();
    worker.access.email = "stranger@example.com";
    const response = await worker.browser().signIn(await startPath(worker, "client"));
    const target = new URL(response.headers.get("Location")!);
    expect(target.searchParams.get("error")).toBe("access_denied");
    expect(target.toString()).not.toContain("stranger");
  });
});

describe("when the account config cannot be read for a moment", () => {
  it.each(FLOWS)("keeps the sign-in, and shows the screen after a reload (%s)", async (flow) => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const callback = worker.signedIn((await browser.open(await startPath(worker, flow))).headers.get("Location")!);
    const recover = failKv(worker, "config:permissions");
    const answer = await browser.open(callback);
    const html = await expectNothing(worker, answer, 503);
    expect(html).toContain("reload this page");
    expect(answer.headers.get("Cross-Origin-Opener-Policy")).toBe("unsafe-none"); // a popup client must survive the reload
    expect(html).not.toContain("Not available");
    recover();
    expect(box(await (await browser.open(callback)).text(), "write")).not.toMatch(/disabled/);
  });

  it("keeps the answer, gives nothing, and Try again posts it once more", async () => {
    const { worker, browser, hidden } = await openScreen();
    const recover = failKv(worker, "config:permissions");
    const html = await expectNothing(worker, await browser.post([...hidden, ["level", "write"], ALLOW]), 503);
    const fields = [...html.matchAll(/<input type="hidden" name="([^"]*)" value="([^"]*)">/g)].map(([, name, value]): [string, string] => [name, value]);
    expect(fields).toEqual([...hidden, ["level", "write"], ALLOW]);
    expect(html).toContain(">Try again</button>");
    recover();
    const code = leaveTarget(await (await browser.post(fields)).text()).searchParams.get("code")!;
    expect(await (await redeem(worker, hidden[1][1], code)).json()).toMatchObject({ access_levels: ["read", "write"] });
    expect((await browser.post(fields)).status).toBe(400);
  });

  it("still takes Cancel", async () => {
    const { worker, browser, hidden } = await openScreen();
    failKv(worker, "config:permissions");
    const target = leaveTarget(await (await browser.post([...hidden, ["decision", "cancel"]])).text());
    expect(target.searchParams.get("error")).toBe("access_denied");
  });
});

describe("the form accepts only the page's own answer, once", () => {
  it("refuses a replay, and gives two answers at the same moment one code", async () => {
    const { worker, browser, hidden } = await openScreen();
    const both = await Promise.all([browser.post([...hidden, ALLOW]), browser.post([...hidden, ALLOW])]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
    await expectNothing(worker, await browser.post([...hidden, ALLOW]), 400);
  });

  it.each([
    ["an unknown level", [["level", "admin"]]],
    ["a level that has no box to tick", [["level", "read"]]],
    ["a level twice", [["level", "write"], ["level", "write"]]],
    ["several levels in one field", [["level", "write,send"]]],
    ["a new field", [["levels", "send"]]],
    ["a second decision", [["decision", "cancel"]]],
  ] as [string, [string, string][]][])("refuses %s, and the page is used up", async (_name, extra) => {
    const { worker, browser, hidden } = await openScreen();
    await expectNothing(worker, await browser.post([...hidden, ...extra, ALLOW]), 400);
    await expectNothing(worker, await browser.post([...hidden, ALLOW]), 400);
  });

  it("refuses a page of one client for another client", async () => {
    const { worker, browser, hidden } = await openScreen();
    const other = await worker.register("Other App");
    await expectNothing(worker, await browser.post([hidden[0], ["client", other], ALLOW]), 400);
  });

  it("refuses a missing, made-up or expired page", async () => {
    const { worker, browser, hidden } = await openScreen();
    await expectNothing(worker, await browser.post([hidden[1], ALLOW]), 400);
    await expectNothing(worker, await browser.post([["request", "0".repeat(64)], hidden[1], ALLOW]), 400);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
    try {
      await expectNothing(worker, await browser.post([...hidden, ALLOW]), 400);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refuses another browser, without using up the page", async () => {
    const { worker, browser, hidden } = await openScreen();
    const other = worker.browser();
    await expectNothing(worker, await other.post([...hidden, ALLOW]), 403);
    await other.open("/get-token"); // now it has an id of its own
    await expectNothing(worker, await other.post([...hidden, ALLOW]), 403);
    expect((await browser.post([...hidden, ALLOW])).status).toBe(200);
  });

  it.each([
    ["another site", { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }],
    ["another site that claims to be the same", { Origin: "https://evil.example", "Sec-Fetch-Site": "same-origin" }],
    ["a sister site", { Origin: "https://other.worker.example", "Sec-Fetch-Site": "same-site" }],
    ["the same host without TLS", { Origin: ORIGIN.replace("https", "http") }],
    ["a sandboxed frame", { Origin: "null", "Sec-Fetch-Site": "cross-site" }],
    ["an unnamed place", {}],
  ])("refuses a post from %s", async (_name, headers) => {
    const { worker, browser, hidden } = await openScreen();
    await expectNothing(worker, await browser.post([...hidden, ALLOW], headers as Record<string, string>), 403);
  });

  it("accepts a browser that names this origin", async () => {
    const { browser, hidden } = await openScreen();
    expect((await browser.post([...hidden, ALLOW], { Origin: ORIGIN })).status).toBe(200);
  });

  it("is not a GET and not another media type", async () => {
    const { worker, browser, hidden } = await openScreen();
    expect((await browser.open(`/mcp/consent?${new URLSearchParams([...hidden, ALLOW])}`)).status).toBe(404);
    await expectNothing(worker, await browser.post([...hidden, ALLOW], { Origin: ORIGIN, "Content-Type": "text/plain" }), 415);
  });

  it("cannot be skipped: the page's value is no authorization code", async () => {
    const { worker, clientId, hidden } = await openScreen();
    for (const code of [hidden[0][1], `consent:${hidden[0][1]}`]) expect((await redeem(worker, clientId, code)).status).toBe(400);
  });
});

describe("sign-in stays in the browser that started it", () => {
  it("sets one __Host- cookie, shared by tabs, and stores only its hash", async () => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const first = await browser.open("/get-token");
    const [cookie] = first.headers.getSetCookie();
    expect(first.headers.getSetCookie()).toHaveLength(1);
    expect(cookie).toMatch(/^__Host-fm_browser=[0-9a-f]{64}; HttpOnly; Secure; SameSite=Lax; Path=\/; Max-Age=\d+$/);
    const id = browser.cookies.get("__Host-fm_browser")!;
    const second = await browser.open(await startPath(worker, "client"));
    expect(browser.cookies.get("__Host-fm_browser")).toBe(id);
    const records = [...worker.kv.store].filter(([key]) => /state:/.test(key)).map(([, value]) => value);
    expect(records).toHaveLength(2);
    for (const record of records) {
      expect(record).not.toContain(id);
      expect(JSON.parse(record).browser).toBe(await hashToken(id));
    }
    for (const start of [second, first]) expect((await browser.open(worker.signedIn(start.headers.get("Location")!))).status).toBe(200);
  });

  it.each(FLOWS)("refuses the callback in another browser, and still accepts the right one (%s)", async (flow) => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const callback = worker.signedIn((await browser.open(await startPath(worker, flow))).headers.get("Location")!);
    const other = worker.browser();
    await expectNothing(worker, await other.open(callback), 400);
    await other.open("/get-token");
    await expectNothing(worker, await other.open(callback), 400);
    expect(worker.access.exchanges).toBe(0);
    expect((await browser.open(callback)).status).toBe(200);
    await expectNothing(worker, await browser.open(callback), 400); // one use
  });

  it("does not finish one kind of sign-in at the callback of the other", async () => {
    const worker = await makeWorker();
    const browser = worker.browser();
    const callback = worker.signedIn((await browser.open("/get-token")).headers.get("Location")!);
    await expectNothing(worker, await browser.open(callback.replace("/get-token/callback", "/mcp/callback")), 400);
  });

  it.each(FLOWS)("sends Access a new nonce and S256 challenge each time, and refuses the code of another sign-in (%s)", async (flow) => {
    for (const pkce of [true, false]) {
      const worker = await makeWorker();
      worker.access.pkce = pkce;
      const browser = worker.browser();
      const path = await startPath(worker, flow);
      const [mine, other] = [await browser.open(path), await browser.open(path)].map((r) => r.headers.get("Location")!);
      const asked = [mine, other].map((l) => new URL(l).searchParams);
      expect(asked[0].get("nonce")).toMatch(/^[0-9a-f]{64}$/);
      expect(asked[0].get("nonce")).not.toBe(asked[1].get("nonce"));
      expect(asked[0].get("code_challenge")).not.toBe(asked[1].get("code_challenge"));
      const mixed = new URL(worker.signedIn(other), ORIGIN);
      mixed.searchParams.set("state", asked[0].get("state")!);
      const answer = await browser.open(mixed.pathname + mixed.search);
      expect(await answer.text() + (answer.headers.get("Location") ?? "")).not.toContain("wants to access");
      if (flow === "client") expect(new URL(answer.headers.get("Location")!).searchParams.get("error")).toBe("server_error");
      else expect(answer.status).toBe(400);
    }
  });

  it.each([
    ["no nonce", { nonce: false }, /no nonce/],
    ["an unsigned ID token", { unsigned: true }, /unsupported alg/],
    ["a person who is not allowed", { email: "stranger@example.com" }, /not allowed/],
  ])("refuses %s from Access", async (_name, access, reason) => {
    const worker = await makeWorker();
    Object.assign(worker.access, access);
    expect(await expectNothing(worker, await worker.browser().signIn("/get-token"), 400)).toMatch(reason);
  });

  it("refuses a sign-in that the version before this one started", async () => {
    const worker = await makeWorker();
    worker.kv.store.set("direct-token-state:old", "{}");
    worker.kv.store.set("state:old", JSON.stringify({ client_id: "c", redirect_uri: REDIRECT, expires_at: new Date(Date.now() + 60_000).toISOString() }));
    for (const path of ["/get-token/callback", "/mcp/callback"]) {
      expect(await expectNothing(worker, await worker.browser().open(`${path}?code=c&state=old`), 400)).toContain("<h1>This page is no longer valid</h1>");
    }
    expect(worker.access.exchanges).toBe(0);
  });
});

it("every answer of the sign-in stays private", async () => {
  const { worker, browser, clientId, hidden, response } = await openScreen();
  const answer = async (decision: string) =>
    browser.post([...hiddenFields(await (await browser.signIn(await worker.authorizePath(clientId))).text()), ["decision", decision]]);
  const pages: [string, Response][] = [
    ["screen", response],
    ["allow", await browser.post([...hidden, ALLOW])],
    ["cancel", await answer("cancel")],
    ["switch", await answer("switch")],
    ["replay", await browser.post([...hidden, ALLOW])],
    ["forbidden", await browser.post([...hidden, ALLOW], {})],
    ["get-token screen", await browser.signIn("/get-token")],
    ["token page", await browser.signIn("/get-token").then(async (r) => browser.post([...hiddenFields(await r.text()), ALLOW]))],
    ["Access error", await browser.open("/mcp/callback?error=access_denied")],
    ["no code", await browser.open("/get-token/callback")],
    ["bad authorize", await browser.open("/mcp/authorize")],
    ["unknown approval", await browser.open("/approve/send/none")],
  ];
  const failing = await makeWorker();
  failing.kv.get.mockRejectedValue(new Error("KV is down"));
  pages.push(["crash", await failing.call("/mcp/callback?code=c&state=s")]);
  for (const [name, page] of pages) {
    // A client that opened the sign-in in a popup needs its link on the way back.
    const popup = ["screen", "allow", "cancel", "switch", "get-token screen"].includes(name);
    expect(page.headers.get("Cross-Origin-Opener-Policy"), name).toBe(popup ? "unsafe-none" : "same-origin");
    expect(page.headers.get("X-Frame-Options"), name).toBe("DENY");
    expect(page.headers.get("Content-Security-Policy"), name).toContain("frame-ancestors 'none'");
  }
  const redirect = await browser.open("/get-token");
  expect(redirect.status).toBe(302);
  for (const [name, answer] of [...pages, ["redirect", redirect] as const]) {
    expect(answer.headers.get("Cache-Control"), name).toBe("no-store");
    expect(answer.headers.get("Referrer-Policy"), name).toBe("no-referrer");
    expect(answer.headers.get("Access-Control-Allow-Origin"), name).toBeNull();
  }
});
