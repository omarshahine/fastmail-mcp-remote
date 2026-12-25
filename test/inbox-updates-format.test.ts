import { describe, expect, it } from "vitest";
import { formatInboxUpdates } from "../cli/formatters";

const email = { id: "M1", subject: "Hello", from: [{ email: "sam@example.com" }], receivedAt: "2026-03-01T00:00:00Z", keywords: {} };

describe("fastmail updates", () => {
  it("says when a full list is not complete", () => {
    const text = formatInboxUpdates({ queryState: "s", added: [email], removed: [], total: 3, isFullQuery: true });
    expect(text).toContain("NOT COMPLETE: 1 of 3 emails");
    expect(text).toContain("not only changes");
  });

  it("does not say so for a complete list or for changes", () => {
    expect(formatInboxUpdates({ queryState: "s", added: [email], removed: [], total: 1, isFullQuery: true })).not.toContain("NOT COMPLETE");
    const changes = formatInboxUpdates({ queryState: "s", added: [], removed: [], total: 300, isFullQuery: false });
    expect(changes).toContain("No changes since last check.");
    expect(changes).not.toMatch(/NOT COMPLETE|not only changes/);
  });
});
