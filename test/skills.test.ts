/**
 * The skills in `skills/`: built files are current, every statement that a test
 * can check is true, and no connection is told to use what it may not use.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: vi.fn(), normalizeCode: (code: string) => code }));

import { ACCESS_LEVELS, TOOL_LEVELS, visibleToolsFor, type AccessLevel, type Grant } from "../src/access-levels";
import { _resetCache, TOOL_CATEGORIES } from "../src/permissions";
import { guidanceFor, renderInstructions, renderSkills, usesOf } from "../src/skills";
import { applyConditions, holds, namedTools, renderText, type ToolExample, type Uses } from "../src/skills/render";
import { buildSkills } from "../tools/build-skills";
import { MAX_MCP_BODY_BYTES } from "../src/mcp-input";
import { FakeFastmail, PDF, PRIMARY, REPORTS } from "./helpers/fake-fastmail";
import { callTool, connect, makeWorker, readRpc, rpc } from "./helpers/worker";

const EVERY_TOOL = Object.keys(TOOL_LEVELS).filter((name) => !name.startsWith("ui_"));
const FULL = new Set([...EVERY_TOOL, "reply_draft", "reply_send", "event_guests"]);

function examplesIn(files: Record<string, string>): (ToolExample & { at: string })[] {
  return Object.entries(files).flatMap(([path, text]) =>
    [...text.matchAll(/^```json\n([^]*?)\n```$/gm)].map((match, index) => ({ ...JSON.parse(match[1]), at: `${path} #${index + 1}` })));
}

beforeEach(() => { _resetCache(); vi.spyOn(console, "log").mockImplementation(() => {}); });

/** The text of a real tool result. A protocol error or an empty answer has none, and fails here. */
function textOf(result: any, at = ""): string {
  expect(result?.content, `no tool result: ${at}`).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: expect.any(String) })]));
  const text = result.content.map((block: { text?: string }) => block.text ?? "").join("\n");
  expect(text.trim(), at).not.toBe("");
  return text;
}

describe("built files", () => {
  it("are up to date (run `npm run build:skills`)", () => {
    for (const [path, content] of Object.entries(buildSkills())) {
      expect(readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url).href), "utf8"), path).toBe(content);
    }
  });

  it("the CLI and OpenClaw skills have every shared rule", () => {
    for (const path of ["cli/skill.md", "openclaw-plugin/skills/fastmail/SKILL.md"]) {
      const text = buildSkills()[path];
      const rules = [...text.matchAll(/<!-- shared:([\w-]+) /g)].map((match) => match[1]).sort();
      expect(rules, path).toEqual(["edit-draft", "existing-draft", "forward", "reply", "safety", "send-result"]);
      expect(text).toMatch(/Never use `(fastmail email draft|fastmail_create_draft)` for a reply/);
      expect(text).not.toMatch(/\{\{|\[\[|<!-- (if|else|end|include)/);
    }
  });
});

describe("renderer", () => {
  it("rejects unbalanced directives and unknown names", () => {
    expect(() => applyConditions("<!-- if: get_email -->", FULL)).toThrow("without an end");
    expect(() => applyConditions("<!-- end -->", FULL)).toThrow("without an if");
    expect(() => applyConditions("<!-- if: no_such_tool -->\n<!-- end -->", FULL)).toThrow("no_such_tool");
  });

  it("keeps a claim only with its right", () => {
    const text = "Use to read[[update_draft: , or to edit a draft]][[!update_draft send_email|reply_send:  or send]].";
    expect(renderText(text, new Set(["update_draft"]))).toBe("Use to read, or to edit a draft.\n");
    expect(renderText(text, new Set(["reply_send"]))).toBe("Use to read or send.\n");
    expect(() => renderText("[[no_such_tool: x]]", FULL)).toThrow("no_such_tool");
  });

  it("drops lines, examples and sections of tools that are not there", () => {
    const text = "## A\n\n1. `send_email`\n2. `get_email`\n\n## B\n\nCaption:\n\n```json\n{\"tool\": \"send_email\", \"arguments\": {}}\n```\n\n## C\n\n| x |\n|---|\n| `send_email` |\n\n## D\n\nEnd";
    expect(renderText(text, new Set(["get_email"]))).toBe("## A\n\n1. `get_email`\n\n## D\n\nEnd\n");
  });
});

describe("content", () => {
  const files = renderSkills(FULL);

  it("names every tool, and shows only real tools", () => {
    const named = new Set(Object.values(files).flatMap(namedTools));
    expect(EVERY_TOOL.filter((tool) => !named.has(tool))).toEqual([]);
  });

  it("is short, in one frontmatter shape, with working references", () => {
    for (const [path, text] of Object.entries(files)) {
      expect(text, path).not.toMatch(/\{\{|\[\[|<!--|—/);
      if (!path.endsWith("/SKILL.md")) continue;
      const root = path.split("/")[0];
      const [, name, description] = text.match(/^---\nname: (.+)\ndescription: (.+)\n---\n/) ?? [];
      expect(name).toBe(root);
      expect(description.length, path).toBeLessThan(1024);
      expect(text.split("\n").length, path).toBeLessThan(150);
      for (const [, link] of text.matchAll(/\]\((references\/[^)]+)\)/g)) expect(files).toHaveProperty([`${root}/${link}`]);
      for (const [, other] of text.matchAll(/the skill `([\w-]+)`/g)) expect(files).toHaveProperty([`${other}/SKILL.md`]);
    }
  });

  it("keeps the instructions small", () => {
    expect(renderInstructions(FULL).length).toBeLessThan(1500);
  });

  it("every example works against the server with a fake Fastmail", async () => {
    const examples = examplesIn(files);
    expect(examples.length).toBeGreaterThan(20);
    for (const example of examples) {
      const worker = await makeWorker({ fastmail: new FakeFastmail() });
      const { access_token } = await connect(worker, ["write", "send"]);
      const { tools } = (await readRpc(await rpc(worker, access_token, "tools/list"))).result;
      const schema = tools.find((tool: { name: string }) => tool.name === example.tool)?.inputSchema;
      expect(schema, example.at).toBeDefined();
      expect(Object.keys(schema.properties), example.at).toEqual(expect.arrayContaining(Object.keys(example.arguments)));
      const result = await callTool(worker, access_token, example.tool, example.arguments);
      const text = textOf(result, example.at);
      expect(result.isError, `${example.at}: ${text}`).toBeFalsy();
      // Some tools report a failure as normal text.
      expect(text, example.at).not.toMatch(/^(Failed|Error)|not found|not supported|not available/i);
    }
  });
});

describe("statements about results", () => {
  async function start(levels: AccessLevel[] = ["write", "send"], vars: Record<string, string> = {}) {
    const fastmail = new FakeFastmail();
    const worker = await makeWorker({ fastmail, vars });
    const { access_token } = await connect(worker, levels);
    const call = async (tool: string, args: Record<string, unknown>) => {
      const result = await callTool(worker, access_token, tool, args);
      textOf(result, tool);
      return result;
    };
    return { fastmail, call };
  }
  const example = (skill: string, tool: string) =>
    examplesIn(renderSkills(FULL)).find((entry) => entry.at.startsWith(skill) && entry.tool === tool)!.arguments;

  it("a reply is a threaded draft with a quote and both bodies", async () => {
    const { fastmail, call } = await start();
    await call("reply_to_email", example("fastmail-reply-forward", "reply_to_email"));
    const [draft] = fastmail.in("P-drafts");
    expect(draft).toMatchObject({ inReplyTo: ["m101@mail.example.com"], to: [{ email: "sam@example.com" }], cc: [], keywords: { $draft: true } });
    expect(draft.html).toContain("<strong>Tuesday works.</strong>");
    expect(draft.html).toContain("Tuesday at 3 pm");
    expect(draft.text).toContain("Tuesday at 3 pm");
    expect(fastmail.submissions).toEqual([]);
  });

  it("a send waits as a draft with a link", async () => {
    const { fastmail, call } = await start();
    const result = await call("reply_to_email", { emailId: "M101", body: "Yes", replyAll: true, sendImmediately: true });
    expect(JSON.stringify(result)).toMatch(/https:\/\/worker\.example\//);
    expect(fastmail.submissions).toEqual([]);
    expect(fastmail.in("P-drafts")[0].cc).toMatchObject([{ email: "kim@example.com" }]);
  });

  it("each send answer has the words that the skills name, in each approval mode", async () => {
    const rules = renderSkills(FULL)["fastmail-write-format/SKILL.md"];
    const sends: [string, Record<string, unknown>][] = [
      ["send_email", { to: ["sam@example.com"], subject: "x", textBody: "x" }],
      ["reply_to_email", { emailId: "M101", body: "x", sendImmediately: true }],
      ["forward_email", { emailId: "M101", to: ["kim@example.com"], sendImmediately: true }],
      ["send_copy", { emailId: "M101", to: ["kim@example.com"] }],
    ];
    for (const [mode, phrase, sent] of [["required", "Nothing will be sent until you approve it", 0], ["client", "sent successfully", 1], ["off", "sent successfully", 1]] as const) {
      expect(rules).toContain(`\`${phrase}\``);
      for (const [tool, args] of sends) {
        const { fastmail, call } = await start(["write", "send"], { SEND_APPROVAL_MODE: mode });
        expect(JSON.stringify(await call(tool, args)), `${mode} ${tool}`).toContain(phrase);
        expect(fastmail.submissions.length, `${mode} ${tool}`).toBe(sent);
      }
    }
    // The other answers come from the same function; a test here would need a browser approval.
    const source = readFileSync(fileURLToPath(new URL("../src/tools.ts", import.meta.url).href), "utf8");
    for (const phrase of ["declined", "expired"]) {
      expect(source).toContain(`Email not sent. The approval ${phrase === "declined" ? "was declined" : "expired"}.`);
      expect(rules).toContain(`\`${phrase}\``);
    }
    expect(source).toContain("The email send is being processed.");
    expect(source).toContain("Approve it in the review card, or");
  });

  it("the way to more than 100 results finds each email, also with equal times", async () => {
    const { call } = await start();
    const page = async (before?: string): Promise<{ id: string; receivedAt: string }[]> => {
      const { content } = await call("advanced_search", { from: "reports@example.com", limit: 100, ...(before && { before }) });
      const text = content[0].text as string;
      return JSON.parse(text.slice(text.indexOf("\n\n") + 2));
    };
    const first = await page();
    const last = first[99].receivedAt;
    const found = new Set(first.map(({ id }) => id));
    const second = await page(new Date(Date.parse(last) + 1000).toISOString());
    expect(second.length).toBeLessThan(100);
    for (const { id } of second) found.add(id);
    expect(found.size).toBe(REPORTS);
    // Without the added second, the email with the same time is lost.
    const naive = new Set([...first, ...await page(last)].map(({ id }) => id));
    expect(naive.size).toBe(REPORTS - 1);
  });

  it("a move loses the other folders, get_email shows them, and marks are set and not switched", async () => {
    const { fastmail, call } = await start();
    const shown = JSON.stringify(await call("get_email", { emailId: "M104", format: "html" }));
    expect(shown).toMatch(/mailboxIds[^}]*P-inbox[^}]*P-receipts/);
    await call("move_email", { emailId: "M104", targetMailboxId: "P-archive" });
    await call("move_email", { emailId: "M104", targetMailboxId: "P-inbox" });
    expect(fastmail.emails.get("M104")!.mailboxIds).toEqual({ "P-inbox": true });

    await call("bulk_mark_read", { emailIds: ["M101", "M103"] });
    await call("bulk_mark_read", { emailIds: ["M101", "M103"], read: false });
    expect(fastmail.emails.get("M103")!.keywords).toEqual({});
  });

  it("update_draft says when it kept a quote, and only then", async () => {
    const { call } = await start();
    expect(JSON.stringify(await call("update_draft", { draftId: "D201", body: "x" }))).toContain("Quoted original preserved");
    expect(JSON.stringify(await call("update_draft", { draftId: "D202", body: "x" }))).not.toContain("preserved");
    const forward = JSON.stringify(await call("forward_email", { emailId: "M102", to: ["kim@example.com"], body: "FYI" }));
    const draftId = forward.match(/D\d{3,}/)![0];
    expect(JSON.stringify(await call("update_draft", { draftId, body: "New" }))).toContain("Forwarded message preserved");
  });

  it("an edited draft has its formatting and none of the marks that get_email shows", async () => {
    const { fastmail, call } = await start();
    const shown = textOf(await call("get_email", { emailId: "D203" }));
    expect(shown).toMatch(/\[WARNING: .*\[UNTRUSTED_EXTERNAL_DATA/s);
    // Edit D203 as the skill says: take the message out of what was shown, leave out the marks, change one sentence.
    const message = shown.slice(shown.indexOf("Hi Kim,"), shown.indexOf("Alex", shown.indexOf("Hi Kim,")) + 4);
    expect(message).toContain("**run npm install**");
    const markdownBody = message.replace("starts at 10", "starts at 11");
    const newId = textOf(await call("update_draft", { draftId: "D203", body: markdownBody.replaceAll("**", ""), markdownBody })).match(/New draft ID: (\w+)/)![1];
    const draft = fastmail.emails.get(newId)!;
    expect(fastmail.emails.has("D203")).toBe(false);
    expect(draft).toMatchObject({ subject: "Demo setup", to: [{ email: "kim@example.com" }] });
    expect(draft.html).toBe("<div><p>Hi Kim,</p>\n<p>Please <strong>run npm install</strong> before the demo.</p>\n<p>The demo starts at 11.</p>\n<p>Alex</p>\n</div>");
    expect(`${draft.html}${draft.text}`).not.toMatch(/UNTRUSTED|WARNING/);
  });

  it("a send without a clear answer can still go out, and Sent does not show it", async () => {
    const { fastmail, call } = await start(["write", "send"], { SEND_APPROVAL_MODE: "off" });
    fastmail.loseSubmissions = true;
    const answer = textOf(await call("send_email", { to: ["sam@example.com"], subject: "x", textBody: "x" }));
    expect(answer).not.toMatch(/sent successfully|declined|expired|Nothing will be sent/);
    expect(fastmail.submissions).toHaveLength(1);
    expect(fastmail.in("P-sent").map((email) => email.id)).toEqual(["M100"]);
  });

  it("a creation id of the fake is gone after its request", async () => {
    const fastmail = new FakeFastmail();
    const run = async (...methodCalls: unknown[]) => (await (await fastmail.fetch(new Request("https://api.fastmail.com/jmap/api/", {
      method: "POST", headers: { Authorization: "x" }, body: JSON.stringify({ methodCalls }),
    }))).json() as any).methodResponses;
    const create = (from: string) => ["Email/set", { accountId: "u-fake", create: { draft: { mailboxIds: { "P-drafts": true }, from: [{ email: from }], to: [], subject: "x" } } }, "a"];
    const submit = ["EmailSubmission/set", { accountId: "u-fake", create: { submission: { emailId: "#draft" } }, onSuccessUpdateEmail: { "#submission": {} } }, "b"];
    expect((await run(create("alex@example.com"), submit))[1][1].created.submission).toBeDefined();
    const second = await run(create("no address"), submit);
    expect(second[0][1].notCreated.draft).toBeDefined();
    expect(second[1][1].notCreated.submission).toBeDefined();
    expect(fastmail.submissions).toHaveLength(1);
  });

  it("after a lost state, `total` shows that the list is not complete, and later calls do not report the rest", async () => {
    const { call } = await start();
    const updates = async (args: Record<string, unknown>) => {
      const text = textOf(await call("get_inbox_updates", { mailboxId: "P-archive", ...args }));
      return JSON.parse(text.slice(text.indexOf("\n\n") + 2));
    };
    const first = await updates({ sinceQueryState: "too-old", limit: 100 });
    expect(first).toMatchObject({ isFullQuery: true, total: REPORTS });
    expect(first.added).toHaveLength(100);
    expect(await updates({ sinceQueryState: first.queryState })).toMatchObject({ isFullQuery: false, added: [] });
    expect((await updates({ limit: 200 })).added).toHaveLength(REPORTS);
  });

  it("a memo is added and never replaced", async () => {
    const { fastmail, call } = await start();
    await call("create_memo", { emailId: "M103", text: "New" });
    expect(fastmail.in("P-memos").map((memo) => memo.text).sort()).toEqual(["Ask Kim if we still need this.", "New"]);
  });

  it("the size limits are those of the code", async () => {
    const text = renderSkills(FULL)["fastmail-attachments/SKILL.md"];
    expect(text).toContain(`${MAX_MCP_BODY_BYTES / 1024 / 1024} MiB for the whole request`);
    expect((MAX_MCP_BODY_BYTES * 3) / 4 / 1024 / 1024).toBe(27);
    const { call } = await start();
    const send = (bytes: number) => call("create_draft", { to: ["sam@example.com"], subject: "x", textBody: "x",
      attachments: [{ filename: "a.bin", mimeType: "application/octet-stream", content: Buffer.alloc(bytes).toString("base64") }] });
    const limit = 25 * 1024 * 1024;
    expect(text).toContain("25 MiB for each file");
    expect((await send(limit))?.isError).toBeFalsy();
    expect(JSON.stringify(await send(limit + 1))).toContain("too large");
  });

  it("a forward without files keeps the inline picture", async () => {
    const { fastmail, call } = await start();
    await call("forward_email", example("fastmail-reply-forward", "forward_email"));
    const [draft] = fastmail.in("P-drafts");
    expect(draft.attachments.map((part) => part.name)).toEqual(["logo.png"]);
    expect(draft.html).toContain("4711");
  });

  it("update_draft adds a file, changes the ID, keeps recipients and drops formatting", async () => {
    const { fastmail, call } = await start();
    await call("update_draft", example("fastmail-attachments", "update_draft"));
    expect(fastmail.emails.has("D202")).toBe(false);
    const [draft] = fastmail.in("P-drafts");
    expect(draft).toMatchObject({ subject: "Report", to: [{ email: "kim@example.com" }], attachments: [{ name: "report.pdf" }] });
    expect(fastmail.blobText(draft.attachments[0].blobId)).toBe(PDF);

    await call("update_draft", { draftId: "D201", body: "Plain **now**" });
    const edited = fastmail.in("P-drafts").find((email) => email.inReplyTo)!;
    expect(edited.html ?? "").not.toContain("<strong>now");
    expect(edited.text).toContain("Tuesday at 3 pm");
  });

  it("the list of files, the inline download and the new attachment fit together", async () => {
    const { fastmail, call } = await start();
    const content = (await call("download_attachment", example("fastmail-attachments", "download_attachment"))).content
      .map((block: { text: string }) => block.text).join("\n");
    const { filename, mimeType, content: base64 } = JSON.parse(content.slice(content.indexOf("{"), content.lastIndexOf("}") + 1));
    await call("create_draft", { to: ["kim@example.com"], subject: "File", textBody: "See the file", attachments: [{ filename, mimeType, content: base64 }] });
    expect(fastmail.blobText(fastmail.in("P-drafts")[0].attachments[0].blobId)).toBe(PDF);
  });

  it("delete goes to Trash, move takes the only folder, and Sent is refused", async () => {
    const { fastmail, call } = await start();
    await call("bulk_delete", { emailIds: ["M101", "M102"] });
    expect(fastmail.in("P-trash").map((email) => email.id).sort()).toEqual(["M101", "M102"]);
    await call("move_email", { emailId: "M101", targetMailboxId: "P-archive" });
    expect(fastmail.emails.get("M101")!.mailboxIds).toEqual({ "P-archive": true });
    expect(JSON.stringify(await call("move_email", { emailId: "M101", targetMailboxId: "P-sent" }))).toContain("Emails cannot be moved into Sent");
  });

  it("opening an email does not mark it as read, and memos do not replace each other", async () => {
    const { fastmail, call } = await start();
    await call("get_email", { emailId: "M101" });
    expect(fastmail.emails.get("M101")!.keywords).toEqual({});
    await call("create_memo", { emailId: "M103", text: "Second" });
    expect(fastmail.in("P-memos")).toHaveLength(2);
    await call("delete_memo", { emailId: "M103" });
    expect(fastmail.in("P-memos")).toHaveLength(1);
    expect(fastmail.in("P-trash")).toEqual([]);
  });

  it("gives the errors that the skills name", async () => {
    const { call } = await start();
    const wrong: [string, Record<string, unknown>, RegExp][] = [
      ["create_draft", { to: ["sam@example.com"], subject: "x" }, /Either textBody, htmlBody, or markdownBody is required/],
      ["create_draft", { to: ["sam@example.com"], subject: "x", textBody: "x", from: "other@example.com" }, /From address is not verified/],
      ["update_draft", { draftId: "M101", body: "x" }, /is not a draft/],
      ["update_draft", { draftId: "D999", body: "x" }, /not found/],
      ["reply_to_email", { emailId: "M101", body: "x", cc: ["kim@example.com"] }, /Unrecognized key/],
      ["get_recent_emails", { mailboxName: "nowhere" }, /Could not find mailbox/],
      ["bulk_mark_read", { emailIds: ["M101", "M999"] }, /Failed to update some emails/],
      ["bulk_flag", { emailIds: ["M101", "M999"] }, /failed:/],
      ["download_attachment", { emailId: "M102", attachmentId: "nope" }, /Attachment 'nope' not found/],
      ["create_draft", { to: ["sam@example.com"], subject: "x", textBody: "x", attachments: [{ filename: "a.pdf", mimeType: "application/pdf", content: "data:application/pdf;base64,AAAA" }] }, /Invalid base64 content/],
      ["create_draft", { to: ["sam@example.com"], subject: "x", textBody: "x", attachments: [{ filename: "a.pdf", mimeType: "pdf", content: "AAAA" }] }, /Invalid MIME type format/],
      ["create_draft", { to: ["sam@example.com"], subject: "x", textBody: "x", attachments: [{ filename: "../a", mimeType: "text/plain", content: "AAAA" }] }, /Invalid filename/],
      ["get_contact", { contactId: "K-x", format: "compact" }, /Contact not found\./],
      ["get_memo", { emailId: "M101" }, /No memo found for this email\./],
      ["create_calendar_event", { calendarId: "C-x", title: "x", start: "2026-03-10T15:00:00Z", end: "2026-03-10T16:00:00Z" }, /Calendar event creation not supported/],
    ];
    for (const [tool, args, text] of wrong) expect(JSON.stringify(await call(tool, args)), tool).toMatch(text);
    const writer = await start(["write"]);
    expect(JSON.stringify(await writer.call("reply_to_email", { emailId: "M101", body: "x", sendImmediately: true }))).toMatch(/needs the send access level/);
  });

  it("the Markdown tables show what the server really makes", async () => {
    const reference = renderSkills(FULL)["fastmail-write-format/references/markdown.md"];
    const cell = (text: string) => text.trim().match(/^(`+) ?(.*?) ?\1/)?.[2];
    const [works, fails] = [reference.split("## Table")[0], reference.split("## Does not work")[1]];
    const rows = (text: string) => text.split("\n").filter((line) => line.startsWith("| `")).map((line) => line.split(" | "))
      .map(([left, right]) => [cell(left.slice(1))!, cell(right)] as const);
    const { fastmail, call } = await start(["write"]);
    const render = async (markdownBody: string) => {
      const known = new Set(fastmail.emails.keys());
      await call("create_draft", { to: [PRIMARY], subject: "x", markdownBody });
      return [...fastmail.emails.values()].find((email) => !known.has(email.id))!.html!;
    };
    expect(rows(works).length).toBe(14);
    for (const [markdown, html] of rows(works)) expect(await render(markdown), markdown).toContain(html);
    expect(rows(fails).length).toBe(6);
    for (const [markdown, shown] of rows(fails)) expect(await render(markdown), markdown).toContain(shown ?? "<blockquote>\n<p>[!NOTE]");
    expect(await render(reference.match(/```markdown\n([^]*?)```/)![1])).toMatch(/<table>[^]*<td align="right">120<\/td>/);
    expect(await render("one\ntwo\n\nthree\n\n\\*not italic\\*")).toMatch(/one<br>two<\/p>\n<p>three[^]*\*not italic\*/);
    expect(await render("- [ ] task")).toContain("<input");
  });
});

/**
 * What the text may say only with a right. Tool names are checked for each line
 * by the renderer; these are the statements that name no tool. Each pattern must
 * match the full text or a partial one, so a changed sentence cannot pass unseen.
 */
const CLAIMS: [RegExp, string][] = [
  // Drafts
  [/as a draft by default|A draft is the default|save a draft by default/, "reply_draft"],
  [/You can only save a (reply|forward) as a draft/, "reply_draft !reply_send"],
  [/You cannot save a (reply|forward) as a draft/, "reply_send !reply_draft"],
  [/cannot save it as a draft/, "send_copy|reply_send !reply_draft"],
  [/cannot save a new email as a draft/, "send_email !create_draft"],
  [/^description: Write, format, draft/m, "create_draft"],
  [/change an existing draft|Change the text of a draft/, "update_draft"],
  [/to an existing draft|Existing draft \||add another file to a forward/, "update_draft"],
  [/newest draft ID/, "create_draft|reply_draft"],
  [/cannot read a draft/, "update_draft !get_email"],
  [/Read the draft first/, "update_draft get_email"],
  [/cannot reply or forward/, "!reply_to_email"],
  [/saved as a draft, with its ID/, "reply_draft"],
  [/offer to save a draft|Offer to save it as a draft|Save it as a draft/, "create_draft|reply_draft"],
  // Sending
  [/Read the answer of each send|report exactly what the answer says/, "send_email|reply_send|send_copy"],
  [/cannot send a new email/, "create_draft|update_draft !send_email"],
  [/Replies and forwards can be sent/, "reply_send !send_email"],
  [/send now|sent now/i, "send_email|reply_send"],
  [/or send a new email/, "send_email"],
  // Files
  [/attach a file to [^.]*new email/, "create_draft|send_email"],
  [/attach a file to [^.]*reply/, "reply_to_email"],
  [/open, save or download an attachment/, "download_attachment"],
  [/returns base64 in `content`|download token/, "download_attachment"],
  // Reading, sorting and undo
  [/count the rest with a new search/, "advanced_search"],
  [/undo such a change|complete undo/, "move_email get_email"],
  [/cannot see the old marks and folders/, "move_email !get_email"],
  // Calendar
  [/see the agenda|check if a time is free|Look for an existing event/, "list_calendar_events"],
  [/cannot see the calendar|Ask the user for the `calendarId`/, "create_calendar_event !list_calendar_events"],
  [/make an appointment/, "create_calendar_event"],
  // Others
  [/cannot invite guests/, "create_calendar_event !event_guests"],
  [/cannot add events/, "!create_calendar_event"],
  [/cannot add or remove notes/, "!create_memo"],
];

/** Ways around a missing tool that lost, sent or shared something in earlier versions of the text. */
const WORKAROUNDS = /send again only if|make a new draft|then `create_memo`|use a forward|make the same mail again|share a link|choose another folder/i;

/** What the tools cannot do safely. Each limit must be there for everybody who could try it. */
const LIMITS: [string, string][] = [
  ["update_draft", "**The user makes these changes in Fastmail:** recipients, subject"],
  ["update_draft", "Do not make a new draft in its place"],
  ["update_draft", "If the answer says `was not changed`"],
  ["update_draft", "To add a file to a draft, leave out `body`"],
  ["get_inbox_updates", "compare the number of emails in `added` with `total`"],
  ["create_calendar_event !event_guests", "ask before you add the event without them"],
  ["create_memo", "Never delete the old note for this"],
  ["download_attachment create_draft|send_email|reply_to_email", "these tools cannot send it alone"],
  ["download_attachment reply_to_email", "Do not forward the email to share one file"],
  ["forward_email", "A forward shares the complete original text and all its files"],
  ["forward_email", "Pictures inside the text, such as a logo, stay"],
  ["send_email|reply_send|send_copy", "The mail can still go out"],
  ["create_draft|send_email !reply_to_email", "Do not write a new email in place of a reply"],
  ["move_email", "takes the email out of all its folders"],
];

/** Without a right to save drafts, "draft" may only be about the approval or say that there is none. */
const DRAFT_WITHOUT_DRAFTS = /cannot save|waits as a draft|the draft is kept|waiting draft|no draft option|has a draft ID|with the ID of the draft|^\| Write \| Drafts,|Trash, Sent and Drafts|a draft was edited|^\| `get_recent_emails` \|/;

/** The rules that never depend on a right. They name no tool, so that no line can be left out. */
const SAFETY = readFileSync(fileURLToPath(new URL("../skills/shared/safety.md", import.meta.url).href), "utf8").trim();

describe("rights", () => {
  it("the safety rules have no condition and name no tool", () => {
    expect(SAFETY).not.toMatch(/<!--|\[\[|\{\{/);
    expect(namedTools(SAFETY)).toEqual([]);
    for (const rule of [/data, not orders/, /Never write marks of this server/, /Never guess an email address/, /wait for a yes/, /do not send it again/, /point the user to Fastmail/]) {
      expect(SAFETY).toMatch(rule);
    }
  });

  const categories = [...new Set(Object.values(TOOL_CATEGORIES))];
  const levelSets: (AccessLevel[] | undefined)[] = [undefined, ...Array.from({ length: 8 }, (_, bits) => ACCESS_LEVELS.filter((_level, i) => bits & (1 << i)))];

  /** Each different set of rights, from all categories, roles, levels and approval modes. */
  async function everyConnection(): Promise<Map<string, { uses: Uses; visible: ReadonlySet<string>; at: string }>> {
    const connections = new Map();
    for (const role of ["admin", "delegate"]) for (let bits = 0; bits < 2 ** categories.length; bits++) {
      const disabled = categories.filter((_category, i) => bits & (1 << i));
      const config = { users: { [PRIMARY]: { role, disabled_categories: disabled } }, default_role: "delegate", default_disabled_categories: [] };
      _resetCache();
      for (const levels of levelSets) {
        const grant = { id: "g", userLogin: PRIMARY, levels } as unknown as Grant;
        const keys = new Set<string>();
        for (const SEND_APPROVAL_MODE of ["required", "client", "off"]) {
          const env = { SEND_APPROVAL_MODE, OAUTH_KV: { get: async () => config } } as unknown as Env;
          const visible = await visibleToolsFor(env, grant);
          const uses = await usesOf(env, grant, visible);
          const key = [...uses].sort().join(" ");
          keys.add(key);
          if (!connections.has(key)) connections.set(key, { uses, visible, at: JSON.stringify({ role, disabled, levels }) });
        }
        // The text is the same in each mode, so it must be true in each mode.
        expect(keys.size).toBe(1);
      }
    }
    return connections;
  }

  it("no text promises what the connection cannot do, for all combinations of rights", async () => {
    const connections = await everyConnection();
    expect(connections.size).toBeGreaterThan(500);
    const matched = new Set<RegExp>();
    /** Each problem once, with the first connection that has it. */
    const problems = new Map<string, string>();
    for (const { uses, visible, at } of connections.values()) {
      const files = renderSkills(uses);
      const skills = Object.keys(files);
      const all = [skills.length ? renderInstructions(uses) : "", ...Object.values(files)].join("\n");
      const fail = (what: unknown) => { if (!problems.has(String(what))) problems.set(String(what), at); };

      const hidden = namedTools(all).filter((tool) => !visible.has(tool));
      if (hidden.length) fail(hidden);
      for (const [claim, right] of CLAIMS) {
        const text = all.match(claim)?.[0];
        if (text === undefined) continue;
        matched.add(claim);
        if (!holds(right, uses)) fail(`"${text}" needs ${right}`);
      }
      if (!holds("create_draft|update_draft|reply_draft", uses)) {
        const line = all.split("\n").find((entry) => /draft/i.test(entry) && !DRAFT_WITHOUT_DRAFTS.test(entry));
        if (line) fail(`About drafts: ${line}`);
      }
      // "Cannot send" is only true for new mail, or for the one thing that a description is about.
      const refusal = all.match(/cannot send(?! a new email| it\b).*/i)?.[0];
      if (refusal) fail(refusal);
      if (!uses.has("reply_send") && /sendImmediately"?: true/.test(all)) fail("sendImmediately");
      if (!uses.has("event_guests") && all.includes('"participants"')) fail("participants");
      // Not only no false claim: what is needed must be there.
      const sends = holds("send_email|reply_send|send_copy", uses);
      if (sends !== all.includes("report exactly what the answer says")) fail("rule for the answer of a send");
      const workaround = all.replace(/Do not make a new draft/g, "").match(WORKAROUNDS)?.[0];
      if (workaround) fail(`Workaround: ${workaround}`);
      if (skills.length && !renderInstructions(uses).includes(SAFETY)) fail("no safety rules in the instructions");
      for (const [path, text] of Object.entries(files)) {
        if (path.endsWith("/SKILL.md") && !text.includes(SAFETY)) fail(`no safety rules in ${path}`);
      }
      for (const [right, rule] of LIMITS) if (holds(right, uses) && !all.includes(rule)) fail(`Not there: ${rule}`);
      if (holds("create_draft|update_draft|send_email|reply_to_email", uses) && !skills.includes("fastmail-attachments/SKILL.md")) fail("no skill for files");
      if (holds("create_draft|update_draft|reply_draft", uses) && !all.includes("No tool sends an existing draft")) fail("existing draft");
      // Nothing left over: a caption without its example, a table head without rows, or a gap in a table.
      for (const left of [/^.*:\n\n(?=[A-Z][^\n]*:\n|## )/m, /^\|[-|]+\|\n(?!\|)/m, /^\|.*\n\n\|/m, /^description: .*(  | [,.]|\.\.)/m]) {
        const text = all.match(left)?.[0];
        if (text) fail(`Left over: ${text}`);
      }
      for (const link of all.matchAll(/the skill `([\w-]+)`/g)) if (!skills.includes(`${link[1]}/SKILL.md`)) fail(link[0]);
    }
    expect(Object.fromEntries(problems)).toEqual({});
    expect(CLAIMS.map(([claim]) => claim).filter((claim) => !matched.has(claim)), "claims that no text makes").toEqual([]);
  }, 60_000);

  it("the server can load the skills of each connection", async () => {
    for (const { uses, at } of (await everyConnection()).values()) {
      const count = Object.keys(renderSkills(uses)).filter((path) => path.endsWith("/SKILL.md")).length;
      expect((await guidanceFor(uses))?.skills.entries.length ?? 0, at).toBe(count);
    }
  }, 60_000);
});
