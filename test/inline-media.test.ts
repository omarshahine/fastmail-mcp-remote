import { describe, expect, it, vi } from "vitest";
import { allAttachments, JmapClient } from "../src/jmap-client";
import { registerAllTools, type ToolContext } from "../src/tools";

/**
 * How JMAP lists a picture between two texts (RFC 8621 section 4.1.4): in both bodies,
 * and not in `attachments`.
 */
const TEXT = { partId: "1", blobId: "b1", type: "text/plain", size: 5, name: null, cid: null, disposition: null };
const PHOTO = { partId: "2", blobId: "b2", type: "image/png", size: 99, name: "photo.png", cid: null, disposition: "inline" };
const PDF = { partId: "3", blobId: "b3", type: "application/pdf", size: 7, name: "a.pdf", cid: null, disposition: "attachment" };
const EMAIL = {
  id: "email-1", blobId: "raw", keywords: { $draft: true }, mailboxIds: { drafts: true }, subject: "Hello",
  from: [{ email: "owner@example.com" }], to: [{ email: "friend@example.com" }], receivedAt: "2026-12-01T00:00:00Z",
  textBody: [TEXT, PHOTO], htmlBody: [TEXT, PHOTO], attachments: [PDF], bodyValues: { 1: { value: "Look:" } },
};

function client() {
  const jmap = new JmapClient({} as any);
  const requests: any[] = [];
  vi.spyOn(jmap, "getSession").mockResolvedValue({ accountId: "a", apiUrl: "", capabilities: {} });
  vi.spyOn(jmap, "getMailboxes").mockResolvedValue([{ id: "drafts", role: "drafts", name: "Drafts" }]);
  vi.spyOn(jmap, "getIdentities").mockResolvedValue([{ id: "i", email: "owner@example.com", mayDelete: false }]);
  vi.spyOn(jmap, "makeRequest").mockImplementation(async (request) => {
    requests.push(...request.methodCalls);
    return {
      sessionState: "",
      methodResponses: request.methodCalls.map(([name, args, id]) => [name, name === "Email/get"
        ? { list: [EMAIL] }
        : { created: Object.fromEntries(Object.keys(args.create ?? {}).map((key) => [key, { id: "new" }])), destroyed: args.destroy }, id]),
    } as any;
  });
  const created = () => Object.values(requests.find(([, args]) => args.create)![1].create)[0] as any;
  return { jmap, created };
}

describe("a picture that JMAP lists only in the body", () => {
  it("is on the approval page like any other attachment, once", async () => {
    const snapshot = await client().jmap.getDraftApprovalSnapshot("email-1");
    expect(snapshot.attachments.map(({ name, type }) => [name, type])).toEqual([["a.pdf", "application/pdf"], ["photo.png", "image/png"]]);
    expect(snapshot.textBody).toContain("Look:");
  });

  it("is not counted twice when `attachments` has it too, and two copies stay two", () => {
    expect(allAttachments({ attachments: [PHOTO], htmlBody: [TEXT, PHOTO] })).toEqual([PHOTO]);
    expect(allAttachments({ attachments: [PHOTO], htmlBody: [{ ...PHOTO, partId: "9" }] })).toHaveLength(2);
    expect(allAttachments({})).toEqual([]);
  });

  it("stays with a copy, whose body holds only text", async () => {
    const { jmap, created } = client();
    await jmap.createCopyDraft({ emailId: "email-1", to: ["friend@example.com"], from: "owner@example.com" });
    expect(created().attachments.map((a: any) => a.blobId)).toEqual(["b3", "b2"]);
    for (const part of [...created().textBody, ...created().htmlBody]) expect(part.type).toBe("text/plain");
  });

  it("stays with an edited draft", async () => {
    const { jmap, created } = client();
    await jmap.updateDraft({ draftId: "email-1", textBody: "New" });
    expect(created().attachments.map((a: any) => a.blobId)).toEqual(["b3", "b2"]);
  });

  it.each([[true, ["b3", "b2"]], [false, ["b2"]]])("follows includeAttachments=%s in a forward", async (includeAttachments, expected) => {
    const { jmap } = client();
    const createDraft = vi.spyOn(jmap, "createDraft").mockResolvedValue("draft-1");
    let forward: any;
    const capture = (name: string, ...rest: any[]) => { if (name === "forward_email") forward = rest[rest.length - 1]; };
    registerAllTools({ tool: capture, registerTool: capture } as any, {
      getJmapClient: () => jmap, checkToolPermission: async () => null, getCurrentUser: () => "owner@example.com",
    } as unknown as ToolContext);
    await forward({ emailId: "email-1", to: ["friend@example.com"], includeAttachments, sendImmediately: false });
    expect(createDraft.mock.calls[0][0].existingAttachments!.map((a) => a.blobId)).toEqual(expected);
  });
});
