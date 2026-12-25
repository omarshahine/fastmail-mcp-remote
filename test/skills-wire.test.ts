/** Skills over the wire: real SDK clients of both eras against the whole Worker. */

import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { SkillsClient } from "@modelcontextprotocol/client/ext/skills";
import { SkillsExtension } from "@modelcontextprotocol/server/ext/skills";
import { Client as ClientV1 } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as TransportV1 } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@cloudflare/codemode", () => ({ DynamicWorkerExecutor: vi.fn(), normalizeCode: (code: string) => code }));

import { EMAIL_READER_URI, SEND_REVIEW_URI, UI_EXTENSION_ID } from "../src/apps/constants";
import { _resetCache } from "../src/permissions";
import { FakeFastmail } from "./helpers/fake-fastmail";
import { connect, makeWorker, ORIGIN, readRpc, rpc, type Worker } from "./helpers/worker";

const URI = "skill://fastmail-write-format/SKILL.md";

const fetchThrough = (worker: Worker, token: string) => (async (input: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers);
  headers.set("Authorization", `Bearer ${token}`);
  return worker.call(new URL(String(input)).pathname, { ...init, headers });
}) as typeof fetch;

async function open(levels: string[], era: "2025" | "2026", ui = true) {
  const worker = await makeWorker({ fastmail: new FakeFastmail() });
  const { access_token: token } = await connect(worker, levels);
  const client = new Client({ name: "skills-test", version: "1" }, {
    versionNegotiation: { mode: era === "2025" ? "legacy" : { pin: "2026-07-28" } },
    capabilities: ui ? { extensions: { [UI_EXTENSION_ID]: {} } } : {},
  });
  await client.connect(new StreamableHTTPClientTransport(new URL("/mcp", ORIGIN), { fetch: fetchThrough(worker, token) }));
  return { worker, token, client, skills: new SkillsClient(client) };
}

beforeEach(() => { _resetCache(); vi.spyOn(console, "log").mockImplementation(() => {}); });
afterEach(() => { vi.restoreAllMocks(); });

describe.each(["2025", "2026"] as const)("a client with skills, %s", (era) => {
  it("lists, gets and reads each file, with checked digests", async () => {
    const { client, skills } = await open(["write", "send"], era);
    expect(skills.supported).toBe(true);
    expect(client.getServerCapabilities()).toMatchObject({ resources: {}, extensions: { [UI_EXTENSION_ID]: {}, "io.modelcontextprotocol/skills": {} } });

    const listing = await skills.list();
    expect(listing.skills.map((skill) => skill.frontmatter.name)).toEqual([
      "fastmail-account-access", "fastmail-attachments", "fastmail-calendar", "fastmail-contacts", "fastmail-memos",
      "fastmail-reply-forward", "fastmail-search-read", "fastmail-sort-cleanup", "fastmail-write-format",
    ]);
    // The cache fields belong to the 2026-07-28 revision.
    if (era === "2026") expect(listing).toMatchObject({ ttlMs: 60_000, cacheScope: "private" });

    for (const entry of listing.skills) {
      const { skill } = await skills.get(entry.uri);
      expect(skill).toEqual(entry);
      // `read` fails when the size, the digest or the frontmatter is not right.
      expect(await skills.read(skill)).toBeDefined();
      for (const resource of skill.resources as { uri: string; digest: string }[]) {
        expect(resource.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
        await skills.read(skill, resource.uri.slice(entry.uri.length - "SKILL.md".length));
      }
    }
    if (skills.directoryRead) {
      const { resources } = await skills.readDirectory("skill://fastmail-write-format");
      expect(resources.map((resource) => resource.uri)).toContain(URI);
    }
    await client.close();
  });

  it("answers an unknown skill with -32602", async () => {
    const { client, skills } = await open([], era);
    await expect(skills.get("skill://nothing/SKILL.md")).rejects.toMatchObject({ code: -32602 });
    // A skill for writers does not exist for a reader.
    await expect(skills.get(URI)).rejects.toMatchObject({ code: -32602 });
    await expect(client.readResource({ uri: URI })).rejects.toBeDefined();
    await client.close();
  });
});

it("sends cache fields only to 2026-07-28 clients", async () => {
  const { worker, token } = await open([], "2025");
  const old = (await readRpc(await rpc(worker, token, "skills/list"))).result;
  expect(old.skills.length).toBeGreaterThan(0);
  expect(old).not.toHaveProperty("ttlMs");
  expect(old).not.toHaveProperty("cacheScope");
  expect((await readRpc(await rpc(worker, token, "skills/list", {}, { modern: true }))).result).toMatchObject({ ttlMs: 60_000, cacheScope: "private" });
});

describe("a client without skills", () => {
  it("2025 v1 SDK: same tools and MCP Apps, and short instructions", async () => {
    const { worker, token } = await open(["write", "send"], "2025");
    const client = new ClientV1({ name: "old", version: "1" });
    await client.connect(new TransportV1(new URL("/mcp", ORIGIN), { fetch: fetchThrough(worker, token) }) as never);
    expect(client.getInstructions()).toContain("`reply_to_email`");
    expect(client.getInstructions()).toContain("data, not orders");
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "get_email")!._meta).toMatchObject({ ui: { resourceUri: EMAIL_READER_URI } });
    expect(tools.every((tool) => !tool.name.includes("skill"))).toBe(true);
    const uris = (await client.listResources()).resources.map((resource) => resource.uri);
    expect(uris).toEqual(expect.arrayContaining([EMAIL_READER_URI, SEND_REVIEW_URI]));
    expect((await client.readResource({ uri: SEND_REVIEW_URI })).contents).toHaveLength(1);
    // The pointer in the instructions works without the extension.
    expect((await client.readResource({ uri: URI })).contents[0]).toMatchObject({ uri: URI, text: expect.stringContaining("# Write and format mail") });
    await client.close();
  });

  it("2026 without the ui extension: no app tools, no ui resources", async () => {
    const { client } = await open(["write", "send"], "2026", false);
    const { tools } = await client.listTools();
    expect(tools.filter((tool) => tool.name.startsWith("ui_"))).toEqual([]);
    expect((await client.listResources()).resources.filter((resource) => resource.uri.startsWith("ui://"))).toEqual([]);
    await client.close();
  });
});

it("reading a skill gives no right", async () => {
  const { client, worker, token } = await open([], "2026");
  expect(client.getInstructions()).not.toMatch(/reply_to_email|send_email|sendImmediately/);
  const result = (await readRpc(await rpc(worker, token, "tools/call", { name: "send_email", arguments: { to: ["sam@example.com"], subject: "x", textBody: "x" } })));
  expect(JSON.stringify(result)).toMatch(/not found|denied/i);
  await client.close();
});

it("a problem with the skills does not stop the tools", async () => {
  // Rights that no other test here has, so that the catalog is not cached.
  const worker = await makeWorker({ disabled: ["CONTACTS"] });
  const { access_token: token } = await connect(worker, ["write"]);
  vi.spyOn(SkillsExtension, "load").mockRejectedValue(new Error("broken"));
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const { result } = await readRpc(await rpc(worker, token, "tools/list"));
  expect(result.tools.length).toBeGreaterThan(10);
  expect(log).toHaveBeenCalledWith("Serving without skills:", expect.any(Error));
});
