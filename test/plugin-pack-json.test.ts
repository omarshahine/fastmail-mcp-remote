import { describe, expect, it } from "vitest";
import { packFilename } from "../openclaw-plugin/test/pack-json.mjs";

describe("npm pack metadata", () => {
  it.each([
    [{ filename: "fastmail-cli-3.4.1.tgz" }],
    { filename: "fastmail-cli-3.4.1.tgz" },
    { "fastmail-cli": [{ filename: "fastmail-cli-3.4.1.tgz" }] },
    { "fastmail-cli": { filename: "fastmail-cli-3.4.1.tgz" } },
  ])("reads the filename from npm's supported JSON shapes", (result) => {
    expect(packFilename(JSON.stringify(result))).toBe("fastmail-cli-3.4.1.tgz");
  });

  it.each([{}, { error: { code: "EFAIL" } }, [], [{ filename: "a.tgz" }, { filename: "b.tgz" }], { filename: "../a.tgz" }])(
    "rejects missing or ambiguous tarball results", (result) => {
      expect(() => packFilename(JSON.stringify(result))).toThrow("did not report one tarball filename");
    },
  );
});
