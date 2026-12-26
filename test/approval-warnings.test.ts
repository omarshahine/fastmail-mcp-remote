/**
 * Before the user approves a send, each view of the approval says what is different
 * in the content of the message: the answer, the question of the client, the review
 * page and the review card. Real tools and pages, with a fake Fastmail.
 */

import { parseHTML } from "linkedom";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: vi.fn(), normalizeCode: (code: string) => code }));

import { renderSendReviewApp } from "../src/apps/send-review";
import { JmapClient } from "../src/jmap-client";
import { FastmailAuth } from "../src/fastmail-auth";
import { _resetCache } from "../src/permissions";
import { getSendApproval } from "../src/send-approval";
import { renderSendApprovalReview } from "../src/send-approval-auth";
import { registerAllTools, type ToolContext } from "../src/tools";
import { approvalNamespace } from "./helpers/approval-store";
import { FakeFastmail } from "./helpers/fake-fastmail";

const USER = "owner@example.com";
const PICTURE = "1 picture(s) or other file(s) that stand in the original message, or that its HTML names, were left out";
const CHARACTERS = "Fastmail could not read some characters of the original email";

beforeEach(() => { _resetCache(); vi.spyOn(console, "log").mockImplementation(() => {}); });

/** M105: two text parts with a picture marked as an attachment between them. */
function source(fastmail: FakeFastmail, tool: string, problem: Record<string, unknown> = {}) {
  const text = (partId: string) => ({ partId, blobId: `B-${partId}`, type: "text/plain" });
  // A copy takes the body parts as they are, so it needs one of each type.
  if (tool === "send_copy") {
    const html = { value: "<p>Text</p>", ...problem };
    fastmail.emails.get("M105")!.parts = { textBody: [text("a")], htmlBody: [{ ...text("b"), type: "text/html" }], bodyValues: { a: { value: "Text" }, b: html } };
    return;
  }
  const list = [text("a"), { partId: "p", blobId: "B-logo", type: "image/png", name: "photo.png", size: 4, disposition: "attachment", cid: null }, text("b")];
  fastmail.emails.get("M105")!.parts = { textBody: list, htmlBody: list, attachments: [], bodyValues: { a: { value: "Before" }, b: { value: "After", ...problem } } };
}

function setup(options: { mode?: string; elicit?: boolean } = {}) {
  const fastmail = new FakeFastmail();
  vi.stubGlobal("fetch", vi.fn((input: any, init?: RequestInit) => fastmail.fetch(new Request(input, init))));
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const server = {
    tool: (...args: any[]) => { handlers.set(args[0], args[args.length - 1]); },
    registerTool: (name: string, _config: unknown, handler: any) => { handlers.set(name, handler); },
    registerResource: vi.fn(),
  };
  const env = {
    SEND_APPROVAL_MODE: options.mode ?? "required", ALLOWED_USERS: USER, WORKER_URL: "https://mail.example.test",
    SEND_APPROVALS: approvalNamespace(), INLINE_REPLY_APPROVAL: "trust-client",
    OAUTH_KV: { get: vi.fn(async () => ({ users: {}, default_role: "admin", default_disabled_categories: [] })) },
  } as unknown as Env;
  const client = new JmapClient(new FastmailAuth({ apiToken: "fixture" }));
  vi.spyOn(client, "findPreviouslySentRecipients").mockImplementation(async (list: string[]) => new Set(list));
  const context = {
    env, getCurrentUser: () => USER, getJmapClient: () => client, getContactsCalendarClient: vi.fn(),
    checkToolPermission: async () => null, guardResponse: (_name: string, data: unknown) => data,
    ...(options.elicit && { modernMcp: { getClientCapabilities: () => ({ elicitation: { url: {} } }), mintRequestState: async () => "state" } }),
  } as unknown as ToolContext;
  registerAllTools(server as any, context, undefined, { apps: true, inlineApproval: true });
  return { fastmail, env, client, call: (name: string, args: unknown, extra: unknown = {}) => handlers.get(name)!(args, extra) };
}

/** What the card shows after this result. */
async function card(result: unknown, view?: unknown) {
  const html = renderSendReviewApp();
  const { document } = parseHTML(html);
  let give: (result: unknown) => void = () => {};
  const app = { onToolResult: (callback: typeof give) => { give = callback; }, callTool: async () => ({ structuredContent: view }), openLink: async () => {} };
  new Function("window", "document", "setTimeout", "clearTimeout", [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)][1][1])({ fastmailApp: app }, document, () => 1, () => {});
  give(result);
  await new Promise((resolve) => setTimeout(resolve, 0));
  const warnings = document.getElementById("warnings")!;
  return warnings.hidden ? "" : warnings.textContent!;
}

const broken = { value: "After \ufffd", isEncodingProblem: true };
const CASES: [string, string, Record<string, unknown>, Record<string, unknown>, string[]][] = [
  ["a forward without the picture", "forward_email", { to: ["kim@example.com"], includeAttachments: false }, {}, [PICTURE]],
  ["a forward with bad characters", "forward_email", { to: ["kim@example.com"], includeAttachments: true }, broken, [CHARACTERS]],
  ["a forward with both", "forward_email", { to: ["kim@example.com"], includeAttachments: false }, broken, [PICTURE, CHARACTERS]],
  ["a reply with bad characters", "reply_to_email", { body: "Hi" }, broken, [CHARACTERS]],
  ["a copy with bad characters", "send_copy", { to: ["kim@example.com"] }, broken, [CHARACTERS]],
];

describe("warnings before a send is approved", () => {
  it.each(CASES)("%s: each view shows them", async (_name, tool, args, problem, expected) => {
    const { fastmail, env, client, call } = setup();
    source(fastmail, tool, problem);
    const all = (text: string) => { for (const warning of expected) expect(text).toContain(warning); };
    const result = await call(tool, { emailId: "M105", ...args, sendImmediately: true });
    all(result.content[0].text);
    expect(result.content[0].text).toContain("Nothing will be sent until you approve it");
    expect(result.structuredContent.warnings).toHaveLength(expected.length);
    // The button of the card approves without the page. Then the user must see the page.
    expect(result.structuredContent.inlineApproval).toBe(false);
    expect(fastmail.submissions).toEqual([]);

    const { approvalId } = result.structuredContent;
    const record = (await getSendApproval(env, approvalId))!;
    all(await renderSendApprovalReview(record, "csrf", await client.getDraftApprovalSnapshot(record.draftId)).text());
    const { structuredContent } = await call("ui_get_send_review", { approvalId });
    expect(structuredContent.warnings).toHaveLength(expected.length);
    all(await card(result, structuredContent));
  });

  it.each(CASES)("%s: the question of the client shows them", async (_name, tool, args, problem, expected) => {
    const { fastmail, call } = setup({ elicit: true });
    source(fastmail, tool, problem);
    const result = await call(tool, { emailId: "M105", ...args, sendImmediately: true }, { mcpReq: { requestState: () => undefined, inputResponses: undefined } });
    for (const warning of expected) expect(result.inputRequests.approval.params.message).toContain(warning);
  });

  it.each(CASES)("%s: a direct send and a draft show them", async (_name, tool, args, problem, expected) => {
    for (const sendImmediately of [true, false]) {
      const { fastmail, call } = setup({ mode: "off" });
      source(fastmail, tool, problem);
      const result = await call(tool, { emailId: "M105", ...args, sendImmediately });
      for (const warning of expected) {
        expect(result.content[0].text).toContain(warning);
        expect(await card(result)).toContain(warning);
      }
    }
  });

  it.each([
    ["photo", "photo"],
    ["photo&lt;detail", "photo<detail"],
  ])("warns in the draft and approval when cid:%s is followed by a closing tag", async (reference, cid) => {
    const { fastmail, env, client, call } = setup();
    fastmail.emails.get("M105")!.parts = {
      textBody: [{ partId: "t", type: "text/plain" }],
      htmlBody: [{ partId: "h", type: "text/html" }],
      bodyValues: { t: { value: `See cid:${cid}` }, h: { value: `<p>See cid:${reference}</p>` } },
      attachments: [{ blobId: "B-photo", type: "image/png", name: "photo.png", size: 4, disposition: "attachment", cid }],
    };
    const args = { emailId: "M105", to: ["recipient@example.com"], includeAttachments: false };

    const draft = await call("forward_email", args);
    expect(draft.content[0].text).toContain(PICTURE);
    const pending = await call("forward_email", { ...args, sendImmediately: true });
    expect(pending.structuredContent.warnings).toEqual([expect.stringContaining(PICTURE)]);
    const record = (await getSendApproval(env, pending.structuredContent.approvalId))!;
    const snapshot = await client.getDraftApprovalSnapshot(record.draftId);
    expect(await renderSendApprovalReview(record, "csrf", snapshot).text()).toContain(PICTURE);
    expect(fastmail.submissions).toEqual([]);
  });

  it("no view has a warning when nothing is different", async () => {
    for (const [, tool, args] of CASES.filter(([, , args]) => args.includeAttachments !== false)) {
      const { fastmail, env, client, call } = setup();
      source(fastmail, tool);
      const result = await call(tool, { emailId: "M105", ...args, sendImmediately: true });
      expect(result.content[0].text).not.toContain("Warning");
      expect(result.structuredContent).not.toHaveProperty("warnings");
      const record = (await getSendApproval(env, result.structuredContent.approvalId))!;
      expect(await renderSendApprovalReview(record, "csrf", await client.getDraftApprovalSnapshot(record.draftId)).text()).not.toContain('class="warning"');
      expect(await card(result, (await call("ui_get_send_review", { approvalId: record.id })).structuredContent)).toBe("");
    }
  });

  it("a copy of an email that Fastmail gave only in part is refused, and no draft is made", async () => {
    for (const problem of [{ value: undefined }, { isTruncated: true }]) {
      const { fastmail, call } = setup();
      source(fastmail, "send_copy", problem);
      const before = [...fastmail.emails.keys()];
      expect((await call("send_copy", { emailId: "M105", to: ["kim@example.com"] })).content[0].text).toContain("no draft was created");
      expect([...fastmail.emails.keys()]).toEqual(before);
    }
  });
});
