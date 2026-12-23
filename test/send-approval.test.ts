import { describe, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { JmapClient } from "../src/jmap-client";
import {
  SendApprovalStore,
  digestSendSnapshot,
  getSendApproval,
  type SendApprovalRecord,
  type SendApprovalSnapshot,
} from "../src/send-approval";
import { executeApprovedSend } from "../src/send-execution";
import { registerAllTools, type ToolContext } from "../src/tools";
import { MemoryState, approvalNamespace } from "./helpers/approval-store";

function snapshot(subject = "Approval test"): SendApprovalSnapshot {
  return {
    blobId: "raw-message-1",
    from: "sender@example.com",
    to: ["recipient@example.com"],
    cc: [],
    bcc: [],
    subject,
    textBody: "This message must not send before approval.",
    htmlBody: "",
    attachments: [],
    inReplyTo: [],
    references: [],
    truncated: false,
  };
}

function record(overrides: Partial<SendApprovalRecord> = {}): SendApprovalRecord {
  return {
    id: "approval-1",
    userLogin: "sender@example.com",
    toolName: "send_email",
    draftId: "draft-1",
    payloadDigest: "digest-1",
    status: "pending",
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

async function json(response: Response): Promise<any> {
  return response.json();
}

describe("SendApprovalStore", () => {
  it("binds approval to a canonical snapshot digest", async () => {
    const first = snapshot();
    const reordered = {
      blobId: first.blobId,
      subject: first.subject,
      bcc: first.bcc,
      from: first.from,
      references: first.references,
      textBody: first.textBody,
      to: first.to,
      attachments: first.attachments,
      inReplyTo: first.inReplyTo,
      htmlBody: first.htmlBody,
      cc: first.cc,
      truncated: first.truncated,
    } as SendApprovalSnapshot;

    expect(await digestSendSnapshot(first)).toBe(await digestSendSnapshot(reordered));
    expect(await digestSendSnapshot({ ...first, subject: "Changed" })).not.toBe(await digestSendSnapshot(first));
    expect(await digestSendSnapshot({ ...first, blobId: "raw-message-2" })).not.toBe(await digestSendSnapshot(first));
  });

  it("rechecks the approved raw message immediately before draft submission", async () => {
    const client = new JmapClient({} as any);
    const approved = snapshot();
    const approvedDigest = await digestSendSnapshot(approved);
    vi.spyOn(client, "getDraftApprovalSnapshot").mockResolvedValue({
      ...approved,
      blobId: "raw-message-edited",
    });
    const request = vi.fn();
    (client as any).getSession = vi.fn().mockResolvedValue({ accountId: "account-1" });
    (client as any).makeRequest = request;

    await expect(client.submitDraft("draft-1", approvedDigest))
      .rejects.toThrow("Draft changed after approval");
    expect(request).not.toHaveBeenCalled();
  });

  it("allows only one concurrent send claim and makes completion idempotent", async () => {
    const store = new SendApprovalStore(new MemoryState() as unknown as DurableObjectState, {} as Env);
    expect((await json(await store.fetch(new Request("https://approval.internal/create", {
      method: "POST",
      body: JSON.stringify(record()),
    })))).ok).toBe(true);
    expect((await json(await store.fetch(new Request("https://approval.internal/decide", {
      method: "POST",
      body: JSON.stringify({ userLogin: "sender@example.com", decision: "approve" }),
    })))).record.status).toBe("approved");

    const claims = await Promise.all([
      store.fetch(new Request("https://approval.internal/claim", {
        method: "POST",
        body: JSON.stringify({ userLogin: "sender@example.com", payloadDigest: "digest-1" }),
      })).then(json),
      store.fetch(new Request("https://approval.internal/claim", {
        method: "POST",
        body: JSON.stringify({ userLogin: "sender@example.com", payloadDigest: "digest-1" }),
      })).then(json),
    ]);
    expect(claims.filter((claim) => claim.ok)).toHaveLength(1);
    expect(claims.filter((claim) => !claim.ok)).toHaveLength(1);

    const claimed = claims.find((claim) => claim.ok);
    const complete = await json(await store.fetch(new Request("https://approval.internal/complete", {
      method: "POST",
      body: JSON.stringify({ claimId: claimed.record.claimId, submissionId: "submission-1" }),
    })));
    expect(complete.record).toMatchObject({ status: "sent", submissionId: "submission-1" });

    const status = await json(await store.fetch(new Request("https://approval.internal/status")));
    expect(status.record).toMatchObject({ status: "sent", submissionId: "submission-1" });
  });

  it("expires a pending approval on read and refuses to approve or claim it", async () => {
    const store = new SendApprovalStore(new MemoryState() as unknown as DurableObjectState, {} as Env);
    await store.fetch(new Request("https://approval.internal/create", {
      method: "POST",
      body: JSON.stringify(record({ expiresAt: new Date(Date.now() - 1_000).toISOString() })),
    }));

    const status = await json(await store.fetch(new Request("https://approval.internal/status")));
    expect(status.record.status).toBe("expired");

    const approve = await json(await store.fetch(new Request("https://approval.internal/decide", {
      method: "POST",
      body: JSON.stringify({ userLogin: "sender@example.com", decision: "approve" }),
    })));
    expect(approve.ok).toBe(false);
    expect(approve.error).toContain("expired");

    // Even a correct user and matching digest cannot claim an expired approval.
    const claim = await json(await store.fetch(new Request("https://approval.internal/claim", {
      method: "POST",
      body: JSON.stringify({ userLogin: "sender@example.com", payloadDigest: "digest-1" }),
    })));
    expect(claim.ok).toBe(false);
    expect(claim.record.status).toBe("expired");
  });

  it("rejects the wrong user, changed payload, and declined approvals", async () => {
    const store = new SendApprovalStore(new MemoryState() as unknown as DurableObjectState, {} as Env);
    await store.fetch(new Request("https://approval.internal/create", {
      method: "POST",
      body: JSON.stringify(record()),
    }));

    const wrongUser = await json(await store.fetch(new Request("https://approval.internal/decide", {
      method: "POST",
      body: JSON.stringify({ userLogin: "attacker@example.com", decision: "approve" }),
    })));
    expect(wrongUser.ok).toBe(false);

    await store.fetch(new Request("https://approval.internal/decide", {
      method: "POST",
      body: JSON.stringify({ userLogin: "sender@example.com", decision: "decline" }),
    }));
    const claim = await json(await store.fetch(new Request("https://approval.internal/claim", {
      method: "POST",
      body: JSON.stringify({ userLogin: "sender@example.com", payloadDigest: "changed" }),
    })));
    expect(claim.ok).toBe(false);
    expect(claim.record.status).toBe("declined");
  });
});

function registeredSendTools(
  client: Record<string, any>,
  modernState?: { value?: any },
  options: { apps?: boolean; inlineApproval?: boolean; env?: Record<string, unknown> } = {},
) {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const server = {
    tool(...args: any[]) {
      handlers.set(args[0], args[args.length - 1]);
    },
    registerTool(name: string, _config: any, handler: any) {
      handlers.set(name, handler);
    },
    registerResource: vi.fn(),
  } as unknown as McpServer;
  const env = {
    SEND_APPROVAL_MODE: "required",
    WORKER_URL: "https://mail.example.test",
    SEND_APPROVALS: approvalNamespace(),
    INLINE_REPLY_APPROVAL: "trust-client",
    ...options.env,
  } as unknown as Env;
  const context: ToolContext = {
    env,
    getCurrentUser: () => "sender@example.com",
    getJmapClient: () => client as any,
    getContactsCalendarClient: vi.fn() as any,
    checkToolPermission: async () => null,
    guardResponse: vi.fn() as any,
    ...(modernState ? {
      modernMcp: {
        getClientCapabilities: () => ({ elicitation: { url: {} } }),
        mintRequestState: async (state: any) => {
          modernState.value = state;
          return "signed-request-state";
        },
      },
    } : {}),
  };
  registerAllTools(server, context, new Set(["send_email", "send_copy", "reply_to_email"]), options.apps ? { apps: true, inlineApproval: options.inlineApproval ?? true } : {});
  return handlers;
}

describe("outbound tool approval gate", () => {
  it("prepares send_email as a draft without calling direct send", async () => {
    const client = {
      createDraft: vi.fn().mockResolvedValue("draft-new"),
      getDraftApprovalSnapshot: vi.fn().mockResolvedValue(snapshot()),
      sendEmail: vi.fn(),
    };
    const handler = registeredSendTools(client).get("send_email")!;
    const result = await handler({
      to: ["recipient@example.com"], subject: "Approval test", textBody: "Hello",
    }, {});

    expect(client.createDraft).toHaveBeenCalledOnce();
    expect(client.sendEmail).not.toHaveBeenCalled();
    expect(result.content[0].text).toContain("Nothing will be sent until you approve it");
    expect(result.content[0].text).toContain("https://mail.example.test/approve/send/");
  });

  it("does not persist a multi-megabyte body in the Durable Object record", async () => {
    const largeSnapshot = snapshot();
    largeSnapshot.textBody = "x".repeat(2_500_000);
    const client = {
      createDraft: vi.fn().mockResolvedValue("draft-large"),
      getDraftApprovalSnapshot: vi.fn().mockResolvedValue(largeSnapshot),
      sendEmail: vi.fn(),
    };
    const handler = registeredSendTools(client).get("send_email")!;
    const result = await handler({
      to: ["recipient@example.com"], subject: "Large approval", textBody: largeSnapshot.textBody,
    }, {});

    expect(result.content[0].text).toContain("Review and approve:");
    expect(client.sendEmail).not.toHaveBeenCalled();
  });

  it("fails closed when JMAP truncates a body used for approval", async () => {
    const truncated = snapshot();
    truncated.truncated = true;
    const client = {
      createDraft: vi.fn().mockResolvedValue("draft-truncated"),
      getDraftApprovalSnapshot: vi.fn().mockResolvedValue(truncated),
      sendEmail: vi.fn(),
    };
    const handler = registeredSendTools(client).get("send_email")!;
    const result = await handler({
      to: ["recipient@example.com"], subject: "Truncated approval", textBody: "Hello",
    }, {});

    expect(result.content[0].text).toContain("too large to review safely");
    expect(client.sendEmail).not.toHaveBeenCalled();
  });

  it("uses MCP 2026 URL elicitation without creating a second draft on retry", async () => {
    const client = {
      createDraft: vi.fn().mockResolvedValue("draft-modern"),
      getDraftApprovalSnapshot: vi.fn().mockResolvedValue(snapshot()),
      sendEmail: vi.fn(),
    };
    const modernState: { value?: any } = {};
    const handler = registeredSendTools(client, modernState).get("send_email")!;
    const args = { to: ["recipient@example.com"], subject: "Approval test", textBody: "Hello" };
    const first = await handler(args, {
      mcpReq: { requestState: () => undefined, inputResponses: undefined },
    });

    expect(first).toMatchObject({
      resultType: "input_required",
      requestState: "signed-request-state",
      inputRequests: { approval: { method: "elicitation/create" } },
    });
    expect(client.createDraft).toHaveBeenCalledOnce();

    const retry = await handler(args, {
      mcpReq: {
        requestState: () => modernState.value,
        inputResponses: { approval: { action: "accept" } },
      },
    });
    expect(retry.content[0].text).toContain("Nothing will be sent until you approve it");
    expect(client.createDraft).toHaveBeenCalledOnce();
    expect(client.sendEmail).not.toHaveBeenCalled();
  });

  it("prepares send_copy as a draft without calling direct send", async () => {
    const client = {
      createCopyDraft: vi.fn().mockResolvedValue("draft-copy"),
      getDraftApprovalSnapshot: vi.fn().mockResolvedValue(snapshot("Copied email")),
      sendCopy: vi.fn(),
    };
    const handler = registeredSendTools(client).get("send_copy")!;
    await handler({ emailId: "source-1", to: ["recipient@example.com"] }, {});

    expect(client.createCopyDraft).toHaveBeenCalledOnce();
    expect(client.sendCopy).not.toHaveBeenCalled();
  });

  it("requires browser approval and submits the same reply draft with its attachments", async () => {
    const attachments = [{ filename: "example.txt", mimeType: "text/plain", content: "YQ==" }];
    const approvedSnapshot = {
      ...snapshot("Re: Question"),
      attachments: [{ blobId: "blob-1", name: "example.txt", type: "text/plain", size: 1 }],
    };
    const client = {
      getEmailById: vi.fn().mockResolvedValue({
        from: [{ email: "recipient@example.com" }],
        subject: "Question",
        receivedAt: "2026-01-01T00:00:00Z",
      }),
      createDraft: vi.fn().mockResolvedValue("draft-reply"),
      getIdentities: vi.fn().mockResolvedValue([{ email: "sender@example.com" }]),
      findPreviouslySentRecipients: vi.fn().mockResolvedValue(new Set(approvedSnapshot.to)),
      getDraftApprovalSnapshot: vi.fn().mockResolvedValue(approvedSnapshot),
      sendEmail: vi.fn(),
      submitDraft: vi.fn().mockResolvedValue("submission-1"),
    };
    const env = {
      ALLOWED_USERS: "sender@example.com",
      SEND_APPROVALS: approvalNamespace(),
      INLINE_REPLY_APPROVAL: "trust-client",
      OAUTH_KV: { get: vi.fn().mockResolvedValue({
        default_role: "admin", default_disabled_categories: [], users: {},
      }) },
    };
    const approvalEnv = env as unknown as Env;
    const handler = registeredSendTools(client, undefined, { apps: true, env }).get("reply_to_email")!;
    const result = await handler({
      emailId: "source-1",
      body: "Answer",
      sendImmediately: true,
      attachments,
    }, {});

    expect(client.createDraft).toHaveBeenCalledWith(expect.objectContaining({ attachments }));
    expect(client.sendEmail).not.toHaveBeenCalled();
    expect(client.submitDraft).not.toHaveBeenCalled();
    expect(result.structuredContent.inlineApproval).toBe(false);
    const record = await getSendApproval(approvalEnv, result.structuredContent.approvalId);
    expect(record?.draftId).toBe("draft-reply");
    const digest = await digestSendSnapshot(approvedSnapshot);
    expect(record?.payloadDigest).toBe(digest);

    const outcome = await executeApprovedSend(approvalEnv, client as unknown as JmapClient, record!, "sender@example.com");
    expect(outcome.kind).toBe("sent");
    expect(client.submitDraft).toHaveBeenCalledWith("draft-reply", digest);
  });
  describe("inline reply approval marking", () => {
    function replyClient(overrides: Record<string, any> = {}) {
      return {
        getEmailById: vi.fn().mockResolvedValue({
          from: [{ email: "recipient@example.com" }],
          subject: "Question",
          messageId: ["message-1"],
          references: [],
          receivedAt: new Date().toISOString(),
          textBody: [],
          htmlBody: [],
          bodyValues: {},
        }),
        createDraft: vi.fn().mockResolvedValue("draft-reply"),
        getDraftApprovalSnapshot: vi.fn().mockResolvedValue(snapshot("Re: Question")),
        getIdentities: vi.fn().mockResolvedValue([{ email: "sender@example.com" }]),
        findPreviouslySentRecipients: vi.fn().mockImplementation(async (addresses: string[]) => new Set(addresses)),
        sendEmail: vi.fn(),
        ...overrides,
      };
    }
    const replyArgs = {
      emailId: "source-1", body: "Answer", replyAll: false, sendImmediately: true, excludeQuote: false,
    };

    it("marks a reply to a previously emailed sender as inline-eligible", async () => {
      const env = { SEND_APPROVALS: approvalNamespace(), WORKER_URL: "https://mail.example.test", INLINE_REPLY_APPROVAL: "trust-client" };
      const handler = registeredSendTools(replyClient(), undefined, { apps: true, env }).get("reply_to_email")!;
      const result = await handler(replyArgs, {});

      expect(result.structuredContent.inlineApproval).toBe(true);
      expect(result.content[0].text).toContain("Approve it in the review card, or review and approve:");
      const stored = await getSendApproval(env as unknown as Env, result.structuredContent.approvalId);
      expect(stored?.inlineApproval).toBe(true);
    });

    it("does not mark send_email inline-eligible even to a known recipient", async () => {
      const client = replyClient({ createDraft: vi.fn().mockResolvedValue("draft-new") });
      const handler = registeredSendTools(client, undefined, { apps: true }).get("send_email")!;
      const result = await handler({ to: ["recipient@example.com"], subject: "Hi", textBody: "Hello" }, {});
      expect(result.structuredContent.inlineApproval).toBe(false);
    });

    it("does not mark a reply eligible when apps are disabled", async () => {
      const handler = registeredSendTools(replyClient()).get("reply_to_email")!;
      const result = await handler(replyArgs, {});
      expect(result.structuredContent.inlineApproval).toBe(false);
    });

    it("does not mark a reply eligible on the legacy lane (apps without inline approval)", async () => {
      const client = replyClient();
      const handler = registeredSendTools(client, undefined, { apps: true, inlineApproval: false }).get("reply_to_email")!;
      const result = await handler(replyArgs, {});
      expect(result.structuredContent.inlineApproval).toBe(false);
      expect(result.content[0].text).not.toContain("review card");
      expect(client.findPreviouslySentRecipients).not.toHaveBeenCalled();
    });

    it("does not mark a reply eligible when INLINE_REPLY_APPROVAL is off", async () => {
      const env = { SEND_APPROVALS: approvalNamespace(), WORKER_URL: "https://mail.example.test", INLINE_REPLY_APPROVAL: "off" };
      const handler = registeredSendTools(replyClient(), undefined, { apps: true, env }).get("reply_to_email")!;
      const result = await handler(replyArgs, {});
      expect(result.structuredContent.inlineApproval).toBe(false);
      const stored = await getSendApproval(env as unknown as Env, result.structuredContent.approvalId);
      expect(stored?.inlineApproval).toBeUndefined();
    });

    it("keeps a reply page-only when the Sent lookup throws", async () => {
      const client = replyClient({ findPreviouslySentRecipients: vi.fn().mockRejectedValue(new Error("jmap down")) });
      const handler = registeredSendTools(client, undefined, { apps: true }).get("reply_to_email")!;
      const result = await handler(replyArgs, {});
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent.inlineApproval).toBe(false);
    });

    it("skips URL elicitation for an eligible reply on a modern client", async () => {
      const modernState: { value?: any } = {};
      const handler = registeredSendTools(replyClient(), modernState, { apps: true }).get("reply_to_email")!;
      const result = await handler(replyArgs, {
        mcpReq: { requestState: () => undefined, inputResponses: undefined },
      });
      expect(result.resultType).not.toBe("input_required");
      expect(result.structuredContent.inlineApproval).toBe(true);
      expect(modernState.value).toBeUndefined();
    });
  });
});
