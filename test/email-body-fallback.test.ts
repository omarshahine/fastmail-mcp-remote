import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseHTML } from "linkedom";
import { formatEmailAsMarkdown } from "../src/html-to-markdown";

vi.mock("linkedom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("linkedom")>();
  return { ...actual, parseHTML: vi.fn(actual.parseHTML) };
});

beforeEach(() => {
  vi.mocked(parseHTML).mockClear();
});

describe("Markdown body fallback", () => {
  it("converts a shared HTML part only once when both representations reference it", () => {
    const part = { partId: "shared", type: "text/html" };
    const output = formatEmailAsMarkdown({
      htmlBody: [part],
      textBody: [part],
      bodyValues: { shared: { value: "<p>Shared content</p>" } },
    });
    expect(output).toContain("Shared content");
    expect(parseHTML).toHaveBeenCalledTimes(1);
  });

  it("does not read the fallback when the preferred body renders content", () => {
    const fallback = vi.fn(() => "<p>Unused fallback</p>");
    const output = formatEmailAsMarkdown({
      htmlBody: [{ partId: "preferred", type: "text/html" }],
      textBody: [{ partId: "fallback", type: "text/html" }],
      bodyValues: {
        preferred: { value: "<p>Preferred content</p>" },
        fallback: {
          get value() {
            return fallback();
          },
        },
      },
    });
    expect(output).toContain("Preferred content");
    expect(fallback).not.toHaveBeenCalled();
    expect(parseHTML).toHaveBeenCalledTimes(1);
  });

  it("renders the fallback when preferred HTML becomes empty after cleanup", () => {
    const output = formatEmailAsMarkdown({
      htmlBody: [{ partId: "preferred", type: "text/html" }],
      textBody: [{ partId: "fallback", type: "text/html" }],
      bodyValues: { preferred: { value: "<script>discard()</script>" }, fallback: { value: "<p>Fallback content</p>" } },
      preview: "Preview content",
    });
    expect(output).toContain("Fallback content");
    expect(output).not.toContain("Preview content");
    expect(parseHTML).toHaveBeenCalledTimes(2);
  });
});
