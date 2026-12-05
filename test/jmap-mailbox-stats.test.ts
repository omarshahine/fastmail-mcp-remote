import { describe, expect, it, vi } from "vitest";
import { FastmailAuth } from "../src/fastmail-auth";
import { JmapClient } from "../src/jmap-client";

function makeClient(result: Record<string, unknown>) {
  const client = new JmapClient(new FastmailAuth({ apiToken: "test-token" }));
  vi.spyOn(client, "getSession").mockResolvedValue({
    apiUrl: "https://api.fastmail.com/jmap/api/",
    accountId: "account-1",
    capabilities: {},
  });
  vi.spyOn(client, "makeRequest").mockResolvedValue({
    methodResponses: [["Mailbox/get", result, "mailbox"]],
    sessionState: "state",
  });
  return client;
}

describe("JmapClient getMailboxStats", () => {
  it("returns the requested mailbox statistics", async () => {
    const mailbox = { id: "mailbox-1", name: "Inbox", totalEmails: 12, unreadEmails: 3 };
    const client = makeClient({ list: [mailbox] });

    await expect(client.getMailboxStats("mailbox-1")).resolves.toEqual(mailbox);
    expect(client.makeRequest).toHaveBeenCalledWith(expect.objectContaining({
      methodCalls: [["Mailbox/get", expect.objectContaining({
        accountId: "account-1",
        ids: ["mailbox-1"],
      }), "mailbox"]],
    }));
  });

  it("rejects when the mailbox is not found", async () => {
    const client = makeClient({ list: [], notFound: ["missing-mailbox"] });

    await expect(client.getMailboxStats("missing-mailbox"))
      .rejects.toThrow("Mailbox with ID 'missing-mailbox' not found");
  });

  it.each([{}, { list: null }, { list: {} }, { list: "invalid" }])(
    "reports a protocol error for a malformed result: %j",
    async (result) => {
      const client = makeClient(result);

      await expect(client.getMailboxStats("mailbox-1"))
        .rejects.toThrow("JMAP protocol error: Mailbox/get response list must be an array");
    },
  );
});
