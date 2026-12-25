import { afterEach, describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FastmailAuth } from "../src/fastmail-auth";
import { JmapClient } from "../src/jmap-client";
import { registerAllTools, type ToolContext } from "../src/tools";

const original = {
  from: [{ email: "recipient@example.com" }],
  subject: "Example subject",
  receivedAt: "2026-01-01T00:00:00Z",
  messageId: ["source@example.com"],
  references: ["parent@example.com"],
  textBody: [{ partId: "text" }],
  htmlBody: [{ partId: "html" }],
  bodyValues: {
    text: { value: "Original text" },
    html: { value: "<p>Original text</p>" },
  },
};

const files = [
  { filename: "one.txt", mimeType: "text/plain", content: "YQ==" },
  { filename: "two.bin", mimeType: "application/octet-stream", content: "Yg==" },
];

function setup() {
  const client = new JmapClient(new FastmailAuth({ apiToken: "test-token" }));
  vi.spyOn(client, "getSession").mockResolvedValue({
    accountId: "account-1",
    apiUrl: "https://jmap.example.com/api",
    uploadUrl: "https://jmap.example.com/upload/{accountId}",
    capabilities: {},
  });
  vi.spyOn(client, "getIdentities").mockResolvedValue([
    { id: "identity-1", email: "sender@example.com", mayDelete: false },
  ]);
  vi.spyOn(client, "getMailboxes").mockResolvedValue([
    { id: "drafts", role: "drafts" },
    { id: "sent", role: "sent" },
  ]);
  const getEmailById = vi.spyOn(client, "getEmailById").mockResolvedValue(original);
  const makeRequest = vi.spyOn(client, "makeRequest").mockResolvedValue({
    methodResponses: [
      ["Email/set", { created: { draft: { id: "new-draft" } } }, "createDraft"],
      ["EmailSubmission/set", { created: { submission: { id: "submission-1" } } }, "submitEmail"],
    ],
    sessionState: "state",
  });
  const upload = vi.fn(async (_url: string, init: RequestInit) => {
    const body = init.body as Uint8Array;
    return Response.json({ blobId: `blob-${body[0]}`, size: body.length });
  });
  vi.stubGlobal("fetch", upload);

  const handlers = new Map<string, (args: any, extra: object) => Promise<any>>();
  const server = {
    tool(name: string, _description: string, _schema: unknown, handler: any) {
      handlers.set(name, handler);
    },
    registerTool(name: string, _config: unknown, handler: any) {
      handlers.set(name, handler);
    },
  } as unknown as McpServer;
  const context: ToolContext = {
    env: { SEND_APPROVAL_MODE: "off" } as Env,
    getCurrentUser: () => "sender@example.com",
    getContactsCalendarClient: vi.fn(),
    guardResponse: vi.fn(),
    checkToolPermission: async () => null,
    getJmapClient: () => client,
  };
  registerAllTools(server, context, new Set(["reply_to_email", "update_draft"]));

  return {
    client, getEmailById, makeRequest, upload,
    reply: handlers.get("reply_to_email")!,
    update: handlers.get("update_draft")!,
  };
}

afterEach(() => vi.unstubAllGlobals());

const replyArgs = { emailId: "source-1", body: "Reply text" };
const uploaded = [
  { blobId: "blob-97", name: "one.txt", type: "text/plain", size: 1, disposition: "attachment" },
  { blobId: "blob-98", name: "two.bin", type: "application/octet-stream", size: 1, disposition: "attachment" },
];

describe("reply and draft attachments", () => {
  it.each([1, 2])("creates a threaded, quoted reply draft with %i attachments", async (count) => {
    const { reply, upload, makeRequest } = setup();
    const result = await reply({ ...replyArgs, attachments: files.slice(0, count) }, {});

    expect(result.content[0].text).toContain("Reply draft created successfully");
    expect(upload).toHaveBeenCalledTimes(count);
    const methods = makeRequest.mock.calls[0][0].methodCalls;
    expect(methods).toHaveLength(1);
    expect(methods[0][1].create.draft).toMatchObject({
      subject: "Re: Example subject",
      inReplyTo: original.messageId,
      references: [...original.references, ...original.messageId],
      attachments: uploaded.slice(0, count),
      bodyValues: {
        text: { value: expect.stringMatching(/^Reply text[\s\S]*> Original text$/) },
        html: { value: expect.stringContaining('<blockquote type="cite"') },
      },
    });
  });

  it("includes uploaded attachments in an immediate send", async () => {
    const { reply, makeRequest } = setup();
    const result = await reply({ ...replyArgs, attachments: files, sendImmediately: true }, {});

    expect(result.content[0].text).toContain("Reply sent successfully");
    const methods = makeRequest.mock.calls[0][0].methodCalls;
    expect(methods[0][1].create.draft.attachments).toEqual(uploaded);
    expect(methods[1][1].create.submission.emailId).toBe("#draft");
  });

  it.each([
    ["oversized", () => Buffer.alloc(25 * 1024 * 1024 + 1).toString("base64"), "Maximum upload size is 25MB"],
    ["invalid base64", () => "!", "Invalid base64 content"],
  ])("rejects a second file with %s content before any uploads", async (_label, makeContent, error) => {
    const { reply, upload, makeRequest } = setup();
    const attachments = [files[0], { ...files[1], content: makeContent() }];
    const result = await reply({ ...replyArgs, attachments }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain(error);
    expect(upload).not.toHaveBeenCalled();
    expect(makeRequest).not.toHaveBeenCalled();
  });

  it("appends a file to a reply draft while keeping the existing attachment and quote", async () => {
    const { getEmailById, reply, update, makeRequest, upload } = setup();
    await reply(replyArgs, {});
    const { bodyValues, textBody, htmlBody } = makeRequest.mock.calls[0][0].methodCalls[0][1].create.draft;
    makeRequest.mockClear();
    const existingAttachment = {
      blobId: "blob-existing", name: "image.png", type: "image/png", cid: "image-1", disposition: "inline",
    };
    getEmailById.mockResolvedValue({
      id: "old-draft",
      inReplyTo: original.messageId,
      keywords: { $draft: true },
      mailboxIds: { drafts: true },
      attachments: [existingAttachment],
      bodyValues, textBody, htmlBody,
    });
    getEmailById.mockClear();

    const result = await update({ draftId: "old-draft", body: "Revised reply", attachments: [files[0]] }, {});

    expect(result.content[0].text).toContain("New draft ID: new-draft");
    expect(getEmailById).toHaveBeenCalledExactlyOnceWith("old-draft");
    expect(upload).toHaveBeenCalledOnce();
    expect(makeRequest.mock.calls[0][0].methodCalls[0][1].create.draft).toMatchObject({
      attachments: [existingAttachment, uploaded[0]],
      inReplyTo: original.messageId,
      bodyValues: {
        text: { value: expect.stringMatching(/^Revised reply[\s\S]*> Original text$/) },
        html: { value: expect.stringMatching(/Revised reply[\s\S]*<p>Original text<\/p>/) },
      },
    });
    expect(makeRequest.mock.calls[1][0].methodCalls[0][1].destroy).toEqual(["old-draft"]);
  });
});
