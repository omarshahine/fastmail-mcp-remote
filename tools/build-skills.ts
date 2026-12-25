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
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_LEVELS } from "../src/access-levels";
import { applyConditions, FLAGS } from "../src/skills/render";

const ROOT = fileURLToPath(new URL("..", import.meta.url).href);

type Names = Record<
  "reply" | "forward" | "create_draft" | "update_draft" | "send_now" | "reply_all" | "no_quote" | "no_files" | "markdown" | "raw_view",
  string
>;

const MCP: Names = {
  reply: "`reply_to_email`",
  forward: "`forward_email`",
  create_draft: "`create_draft`",
  update_draft: "`update_draft`",
  send_now: "Pass `sendImmediately: true`",
  reply_all: "Pass `replyAll: true`",
  no_quote: "`excludeQuote: true`",
  no_files: "`includeAttachments: false`",
  markdown: "`markdownBody`",
  raw_view: "`get_email` with `format: \"html\"`",
};

const SURFACES: Record<string, Names> = {
  "cli/skill.md": {
    reply: "`fastmail email reply <id>`",
    forward: "`fastmail email forward <id>`",
    create_draft: "`fastmail email draft`",
    update_draft: "`fastmail email update-draft <draftId>`",
    send_now: "Pass `--send`",
    reply_all: "Pass `--all`",
    no_quote: "`--no-quote`",
    no_files: "`--no-attachments`",
    markdown: "`--markdown`",
    raw_view: "`fastmail email <id> --raw`",
  },
  "openclaw-plugin/skills/fastmail/SKILL.md": {
    ...MCP,
    reply: "`fastmail_reply_to_email`",
    forward: "`fastmail_forward_email`",
    create_draft: "`fastmail_create_draft`",
    update_draft: "`fastmail_update_draft`",
    raw_view: "`fastmail_get_email` with `format: \"html\"`",
  },
};

const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

function shared(rule: string, names: Names): string {
  return read(`skills/shared/${rule}.md`).trim().replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
    if (!(name in names)) throw new Error(`skills/shared/${rule}.md uses an unknown name: ${name}`);
    return names[name as keyof Names];
  });
}

function withShared(text: string): string {
  return text.replace(/^<!-- include: ([\w-]+) -->$/gm, (_match, rule: string) => shared(rule, MCP));
}

function skillFiles(name: string): Record<string, string> {
  const root = join(ROOT, "skills/mcp", name);
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    // The paths are resource addresses, so they have "/" also on Windows.
    .map((entry) => relative(root, join(entry.parentPath, entry.name)).split(sep).join("/"))
    .sort();
  return Object.fromEntries(paths.map((path) => [
    path,
    withShared(read(`skills/mcp/${name}/${path}`)),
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
    `export const INSTRUCTIONS = ${JSON.stringify(withShared(read("skills/instructions.md")))};`,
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
