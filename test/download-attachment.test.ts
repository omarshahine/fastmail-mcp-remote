import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { attachmentFilename } from "../src/attachment-filename";
import { registerAllTools, type ToolContext } from "../src/tools";
import { registerEmailCommands } from "../cli/commands/email";

afterEach(() => vi.restoreAllMocks());

describe("attachment download presentation", () => {
  it.each([
    ["report.pdf", "report.pdf"],
    ["file with spaces.txt", "file with spaces.txt"],
    ["../../report.pdf", "report.pdf"],
    ["C:\\folder\\report.pdf", "report.pdf"],
    ["..", "attachment"],
    ["", "attachment"],
    ["a\r\n\u001b.txt", "a___.txt"],
  ])("uses a local basename for %j", (name, expected) => {
    expect(attachmentFilename(name)).toBe(expected);
  });

  it.each([
    "CON",
    "PRN",
    "AUX",
    "NUL",
    ...Array.from({ length: 9 }, (_, i) => `COM${i + 1}`),
    ...Array.from({ length: 9 }, (_, i) => `LPT${i + 1}`),
    ...["¹", "²", "³"].flatMap((digit) => [`COM${digit}`, `LPT${digit}`]),
  ])("replaces Windows device basename %s with and without extensions, regardless of case", (device) => {
    for (const name of [device, device.toLowerCase(), `${device}.txt`, `${device.toLowerCase()}.pdf`]) {
      expect(attachmentFilename(name)).toBe("attachment");
    }
  });

  it.each(["CONtent.pdf", "COM10.txt", "LPT0.txt", "annul.txt"])("retains ordinary filenames resembling device names: %s", (name) => {
    expect(attachmentFilename(name)).toBe(name);
  });

  it.each(["a", "文", "😀"])("limits long %s filenames to 255 UTF-8 bytes while keeping their extension", (character) => {
    const name = `${character.repeat(300)}.pdf`;
    const result = attachmentFilename(name);
    expect(new TextEncoder().encode(result).length).toBeLessThanOrEqual(255);
    expect(result.endsWith(".pdf")).toBe(true);
    expect(result.slice(0, -4)).toBe(character.repeat(Math.floor(251 / new TextEncoder().encode(character).length)));
    expect(new TextDecoder().decode(new TextEncoder().encode(result))).toBe(result);
  });

  it.each(["a", "文", "😀"])("limits extensionless %s filenames without splitting code points", (character) => {
    expect(attachmentFilename(character.repeat(300))).toBe(character.repeat(Math.floor(255 / new TextEncoder().encode(character).length)));
  });

  it("retains a multibyte extension and handles an extension longer than the byte budget", () => {
    expect(attachmentFilename(`${"文".repeat(100)}.文`)).toBe(`${"文".repeat(83)}.文`);
    const result = attachmentFilename(`report.${"文".repeat(100)}`);
    expect(new TextEncoder().encode(result).length).toBeLessThanOrEqual(255);
    expect(new TextDecoder().decode(new TextEncoder().encode(result))).toBe(result);
  });

  it.each(["é", "文", "😀"])("keeps the %s stem when the extension leaves too few bytes for it", (stem) => {
    const result = attachmentFilename(`${stem}.${"a".repeat(253)}`);
    expect(result).toBe(`${stem}.${"a".repeat(254 - new TextEncoder().encode(stem).length)}`);
    expect(new TextEncoder().encode(result).length).toBe(255);
    expect(new TextDecoder().decode(new TextEncoder().encode(result))).toBe(result);
  });

  it.each(["report.pdf", '$(touch marker);`id`\".txt', "../../$(id).txt"])(
    "returns filename metadata and a URL without shell instructions for %j",
    async (filename) => {
      let download!: (args: any) => Promise<any>;
      const server = {
        tool(name: string, _description: string, _schema: unknown, callback: typeof download) {
          if (name === "download_attachment") download = callback;
        },
      };
      const put = vi.fn();
      const client = {
        getAttachmentMetadata: vi.fn(async () => ({
          filename,
          mimeType: "text/plain",
          size: 10,
          downloadUrl: "https://provider.example/blob",
        })),
        fetchAttachmentContent: vi.fn(async () => ({ filename, mimeType: "text/plain", size: 10, content: "AA==" })),
      };
      const ctx = {
        env: { OAUTH_KV: { put }, WORKER_URL: "https://worker.example" },
        getJmapClient: () => client,
        checkToolPermission: async () => null,
      } as unknown as ToolContext;
      registerAllTools(server as never, ctx, new Set(["download_attachment"]));
      const result = await download({ emailId: "email-1", attachmentId: "part-1", inline: false });
      const data = JSON.parse(result.content[0].text);
      expect(data.filename).toBe(attachmentFilename(filename));
      expect(data.downloadUrl).toMatch(/^https:\/\/worker\.example\/download\/[a-f0-9-]+$/);
      expect(data).not.toHaveProperty("curl");
      expect(data).not.toHaveProperty("command");
      expect(JSON.parse(put.mock.calls[0][1]).filename).toBe(data.filename);

      put.mockClear();
      const inline = await download({ emailId: "email-1", attachmentId: "part-1", inline: true });
      expect(JSON.parse(inline.content[0].text)).toMatchObject({ filename: data.filename, content: "AA==" });
      expect(put).not.toHaveBeenCalled();

      // Even an older server's shell suggestion must never be presented by CLI.
      const program = new Command().exitOverride();
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      registerEmailCommands(program, { callTool: vi.fn(async () => ({ ...data, curl: "UNSAFE SHELL SOURCE" })) } as never);
      await program.parseAsync(["node", "fastmail", "email", "download", "email-1", "part-1"]);
      const output = log.mock.calls.map(([line]) => line).join("\n");
      expect(output).toContain(`File: ${JSON.stringify(data.filename)}`);
      expect(output).toContain(`Download URL: ${data.downloadUrl}`);
      expect(output).not.toContain("UNSAFE SHELL SOURCE");
      expect(output).not.toContain("curl -o");
    },
  );
});
