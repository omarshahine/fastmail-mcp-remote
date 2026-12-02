import { afterEach, describe, expect, it, vi } from "vitest";
import { formatEmail, formatMemo } from "../cli/formatters";
import { formatEmailAsMarkdown, htmlToMarkdown } from "../src/html-to-markdown";
import { formatMemo as formatServerMemo } from "../src/formatters";
import { JmapClient } from "../src/jmap-client";
import { FastmailAuth } from "../src/fastmail-auth";

afterEach(() => vi.restoreAllMocks());

const email = {
  subject: "Multipart fixture",
  textBody: [{ partId: "missing" }, { partId: "empty" }, { partId: "text-1" }, { partId: "text-2" }],
  htmlBody: [{ partId: "missing", type: "text/html" }, { partId: "html-1", type: "text/html" }, { partId: "html-2", type: "text/html" }],
  bodyValues: {
    empty: { value: "   " },
    "text-1": { value: "First text part" }, "text-2": { value: "Second text part" },
    "html-1": { value: "<p>First HTML part</p>" }, "html-2": { value: "<p>Second HTML part</p>" },
  },
  preview: "Preview fallback",
};

describe("multipart email rendering", () => {
  it.each([formatEmail, formatMemo, formatServerMemo])("keeps all available text parts in email/memo output", (format) => {
    const output = format(email);
    expect(output).toContain("First text part\n\nSecond text part");
    expect(output).not.toContain(email.preview);
    expect(format({ ...email, bodyValues: {} })).toContain(email.preview);
  });

  it("returns all memo parts from JMAP before CLI or compact formatting", async () => {
    const client = new JmapClient(new FastmailAuth({ apiToken: "test-token" }));
    vi.spyOn(client, "getSession").mockResolvedValue({ apiUrl: "https://provider.example/api", accountId: "account-1", capabilities: {} });
    vi.spyOn(client, "getEmailById").mockResolvedValue({ messageId: ["fixture@example.com"] });
    vi.spyOn(client, "getMailboxes").mockResolvedValue([{ id: "memos", role: "memos" }]);
    vi.spyOn(client as any, "makeRequest").mockResolvedValue({ methodResponses: [
      ["Email/query", { ids: ["memo-1"] }, "query"],
      ["Email/get", { list: [{ ...email, id: "memo-1", receivedAt: "2026-12-01T00:00:00Z" }] }, "memos"],
    ] });
    expect(await client.getMemo("email-1")).toMatchObject({ memoId: "memo-1", text: "First text part\n\nSecond text part" });
  });

  it("keeps all HTML parts in order without repeating the plain alternatives", () => {
    const output = formatEmailAsMarkdown(email);
    expect(output).toContain("First HTML part\n\nSecond HTML part");
    expect(output).not.toContain("First text part");
    expect(output).not.toContain(email.preview);
  });

  it.each(["htmlBody", "textBody"])("renders mixed MIME types in %s without parsing plain text as HTML", (representation) => {
    const plain = "Use <account_id> exactly. Keep <b>literal tags</b> & entities.";
    const mixed = {
      ...email,
      htmlBody: [], textBody: [],
      [representation]: [
        { partId: "intro", type: "text/html" },
        { partId: "literal", type: "text/plain" },
        { partId: "ending", type: "text/html" },
      ],
      bodyValues: {
        intro: { value: "<p><strong>Introduction</strong></p>" },
        literal: { value: plain },
        ending: { value: "<p><em>Ending</em></p>" },
      },
    };
    const output = formatEmailAsMarkdown(mixed);
    expect(output).toContain(`**Introduction**\n\n${plain}\n\n*Ending*`);
    expect(output).not.toContain("<strong>");
    expect(output).not.toContain(email.preview);
  });

  it("falls back to all text parts when no HTML content is available", () => {
    expect(formatEmailAsMarkdown({ ...email, htmlBody: [{ partId: "missing" }] }))
      .toContain("First text part\n\nSecond text part");
    expect(formatEmailAsMarkdown({ ...email, bodyValues: {} })).toContain(email.preview);
  });
});

describe("HTML cleanup preserves message content", () => {
  it("does not mistake ordinary MSO-looking text for style declarations", () => {
    const output = htmlToMarkdown('<p style="mso-line-height-rule:exactly">Keep mso-example: ordinary text; here.</p>');
    expect(output).toBe("Keep mso-example: ordinary text; here.");
    expect(output).not.toContain("mso-line-height-rule");
  });

  it.each(["©", "all rights reserved", "view in browser", "view as a web page", "view online version"])(
    "preserves substantive text and unsubscribe/preferences links on a line containing %s", (phrase) => {
      const output = htmlToMarkdown(`<p>Keep the contract ${phrase}. <a href="https://example.com/unsubscribe?token=fixture">Unsubscribe</a> or <a href="https://example.com/preferences">Preferences</a>. Deadline tomorrow.</p>`);
      expect(output).toContain(`Keep the contract ${phrase}.`);
      expect(output).toContain("[Unsubscribe](<https://example.com/unsubscribe?token=fixture>)");
      expect(output).toContain("[Preferences](<https://example.com/preferences>)");
      expect(output).toContain("Deadline tomorrow.");
    },
  );
});
