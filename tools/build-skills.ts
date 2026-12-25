/**
 * Builds everything that is made from `skills/`:
 * - `src/skills/generated.ts`, the skills and instructions of the MCP server;
 * - the marked parts of `cli/skill.md` and the OpenClaw skill, which share the
 *   rules in `skills/shared/` with the names of their own commands.
 *
 * Run `npm run build:skills` after a change. `test/skills.test.ts` fails when a
 * built file is out of date.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_LEVELS } from "../src/access-levels";
import { applyConditions, FLAGS } from "../src/skills/render";

const ROOT = fileURLToPath(new URL("..", import.meta.url).href);

type Names = Record<
  "reply" | "forward" | "send_email" | "create_draft" | "update_draft" | "send_now" | "reply_all" | "quote_source" | "no_quote",
  string
>;

const MCP: Names = {
  reply: "`reply_to_email`",
  forward: "`forward_email`",
  send_email: "`send_email`",
  create_draft: "`create_draft`",
  update_draft: "`update_draft`",
  send_now: "Pass `sendImmediately: true`",
  reply_all: "Pass `replyAll: true`",
  quote_source: "`replyToEmailId`",
  no_quote: "`excludeQuote: true`",
};

const SURFACES: Record<string, Names> = {
  "cli/skill.md": {
    reply: "`fastmail email reply <id>`",
    forward: "`fastmail email forward <id>`",
    send_email: "`fastmail email send`",
    create_draft: "`fastmail email draft`",
    update_draft: "`fastmail email update-draft <draftId>`",
    send_now: "Pass `--send`",
    reply_all: "Pass `--all`",
    quote_source: "`--reply-to <sourceEmailId>`",
    no_quote: "`--no-quote`",
  },
  "openclaw-plugin/skills/fastmail/SKILL.md": {
    ...MCP,
    reply: "`fastmail_reply_to_email`",
    forward: "`fastmail_forward_email`",
    send_email: "`fastmail_send_email`",
    create_draft: "`fastmail_create_draft`",
    update_draft: "`fastmail_update_draft`",
  },
};

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function shared(rule: string, names: Names): string {
  return read(`skills/shared/${rule}.md`).trim().replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    if (!(name in names)) throw new Error(`skills/shared/${rule}.md uses an unknown name: ${name}`);
    return names[name as keyof Names];
  });
}

function skillFiles(name: string): Record<string, string> {
  const root = join(ROOT, "skills/mcp", name);
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => relative(root, join(entry.parentPath, entry.name)))
    .sort();
  return Object.fromEntries(paths.map((path) => [
    path,
    read(`skills/mcp/${name}/${path}`).replace(/^<!-- include: ([\w-]+) -->$/gm, (_match, rule: string) => shared(rule, MCP)),
  ]));
}

function generatedModule(): string {
  const skills = readdirSync(join(ROOT, "skills/mcp")).filter((name) => !name.startsWith(".")).sort().map((name) => {
    const files = skillFiles(name);
    const requires = files["SKILL.md"]?.match(/^<!-- requires: (.+) -->\n/);
    if (!requires) throw new Error(`skills/mcp/${name}/SKILL.md must start with a requires line`);
    files["SKILL.md"] = files["SKILL.md"].slice(requires[0].length);
    return { name, requires: requires[1], files };
  });
  return [
    "// Built from skills/ by `npm run build:skills`. Do not edit.",
    "",
    "export const SKILLS: { name: string; requires: string; files: Record<string, string> }[] =",
    `${JSON.stringify(skills, null, 2)};`,
    "",
    `export const INSTRUCTIONS = ${JSON.stringify(read("skills/instructions.md"))};`,
    "",
  ].join("\n");
}

/** These files are read by people and agents with any rights, so they show the full rules. */
const EVERYTHING = new Set<string>([...Object.keys(TOOL_LEVELS), ...FLAGS]);

function surface(path: string, names: Names): string {
  return read(path).replace(
    /(<!-- shared:([\w-]+) .*-->\n)[^]*?(<!-- \/shared -->)/g,
    (_match, start: string, rule: string, end: string) => `${start}${applyConditions(shared(rule, names), EVERYTHING)}\n${end}`,
  );
}

/** Path to content of every built file. */
export function buildSkills(): Record<string, string> {
  return {
    "src/skills/generated.ts": generatedModule(),
    ...Object.fromEntries(Object.entries(SURFACES).map(([path, names]) => [path, surface(path, names)])),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  for (const [path, content] of Object.entries(buildSkills())) {
    writeFileSync(join(ROOT, path), content);
    console.log(`Built ${path}`);
  }
}
