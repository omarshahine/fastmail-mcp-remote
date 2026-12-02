import { afterEach, describe, expect, it, vi } from "vitest";
import { FastmailAuth } from "../src/fastmail-auth";
import { JmapClient } from "../src/jmap-client";

afterEach(() => vi.restoreAllMocks());

describe("inbox query totals", () => {
  it.each([false, true])("requests a total on the incremental=%s path and preserves unknown totals", async (incremental) => {
    const client = new JmapClient(new FastmailAuth({ apiToken: "test-token" }));
    vi.spyOn(client, "getSession").mockResolvedValue({ apiUrl: "https://provider.example/api", accountId: "account-1", capabilities: {} });
    const request = vi.spyOn(client as any, "makeRequest");
    for (const total of [239, 0, undefined]) {
      request.mockReset();
      if (incremental) {
        request.mockResolvedValueOnce({ methodResponses: [["Email/queryChanges", { newQueryState: "next", added: [{ id: "email-1" }], removed: [], total }, "queryChanges"]] });
        request.mockResolvedValueOnce({ methodResponses: [["Email/get", { list: [{ id: "email-1" }] }, "emails"]] });
      } else {
        request.mockResolvedValueOnce({ methodResponses: [
          ["Email/query", { queryState: "next", ids: ["email-1"], total }, "query"],
          ["Email/get", { list: [{ id: "email-1" }] }, "emails"],
        ] });
      }
      const result = await client.getInboxUpdates({ mailboxId: "inbox", limit: 1, ...(incremental ? { sinceQueryState: "before" } : {}) });
      expect((request.mock.calls[0][0] as any).methodCalls[0][1]).toMatchObject({ calculateTotal: true });
      expect(result.total).toBe(total ?? null);
      expect(result.added).toHaveLength(1);
      expect(result.isFullQuery).toBe(!incremental);
    }
  });
});
