/**
 * Fits skill text to what one connection may do.
 *
 * The text is advice. It never decides anything: every tool call is still
 * checked in `access-levels.ts`, and the approval mode decides about a send.
 *
 * Three mechanisms:
 * - `<!-- if: a b|c !d -->`, `<!-- else -->`, `<!-- end -->` on lines of their
 *   own. A space means "and", `|` means "or", `!` means "not".
 * - `[[a b|c: text]]` inside a line, for a claim that needs a right but names no
 *   tool, such as "add a file to an existing draft".
 * - A line or an example that names a tool which the connection does not see is
 *   left out, so a new line cannot forget the rule.
 */

import { TOOL_LEVELS } from "../access-levels";

/** Facts about a connection that are not tool names. */
export const FLAGS = ["reply_draft", "reply_send", "event_guests"] as const;

/** Tool names and flags that are true for a connection, and the names of its skills. */
export type Uses = ReadonlySet<string>;

const DIRECTIVE = /^<!-- (if: (.+)|else|end) -->$/;
const CLAIM = /\[\[([^:\]]+): ([^\]]*)\]\]/g;
const TOOLS = new Set<string>(Object.keys(TOOL_LEVELS));
const KNOWN = new Set<string>([...TOOLS, ...FLAGS]);

export function holds(condition: string, uses: Uses): boolean {
  return condition.trim().split(/\s+/).every((term) =>
    term.split("|").some((name) => {
      const negated = name.startsWith("!");
      const key = negated ? name.slice(1) : name;
      if (!KNOWN.has(key)) throw new Error(`Unknown name in a skill condition: ${key}`);
      return uses.has(key) !== negated;
    }),
  );
}

export function applyConditions(text: string, uses: Uses): string {
  const out: string[] = [];
  const stack: boolean[] = [];
  for (const line of text.split("\n")) {
    const directive = line.match(DIRECTIVE);
    if (!directive) {
      if (stack.every(Boolean)) out.push(line);
    } else if (directive[2] !== undefined) {
      stack.push(holds(directive[2], uses));
    } else {
      const current = stack.pop();
      if (current === undefined) throw new Error("A skill has an else or end without an if");
      if (directive[1] === "else") stack.push(!current);
    }
  }
  if (stack.length > 0) throw new Error("A skill has an if without an end");
  return out.join("\n").replace(CLAIM, (_match, condition: string, claim: string) => (holds(condition, uses) ? claim : ""));
}

/** Every tool that `text` names in backticks. */
export function namedTools(text: string): string[] {
  return [...text.matchAll(/`([a-z_]+)`/g)].map((match) => match[1]).filter((name) => TOOLS.has(name));
}

export interface ToolExample {
  tool: string;
  arguments: Record<string, unknown>;
}

function exampleAllowed({ tool, arguments: args }: ToolExample, uses: Uses): boolean {
  if (!uses.has(tool)) return false;
  if (tool === "reply_to_email" || tool === "forward_email") {
    return uses.has(args.sendImmediately === true ? "reply_send" : "reply_draft");
  }
  return tool !== "create_calendar_event" || args.participants === undefined || uses.has("event_guests");
}

function lineAllowed(line: string, uses: Uses): boolean {
  if (/sendImmediately: true/.test(line) && !uses.has("reply_send")) return false;
  const skills = [...line.matchAll(/the skill `([\w-]+)`/g)].map((match) => match[1]);
  return [...namedTools(line), ...skills].every((name) => uses.has(name));
}

/** Remove what the connection cannot use, then the headings that lost all their text. */
function dropUnusable(text: string, uses: Uses): string {
  const out: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] !== "```json") {
      if (lineAllowed(lines[i], uses)) out.push(lines[i]);
      continue;
    }
    const end = lines.indexOf("```", i);
    const block = lines.slice(i, end + 1);
    i = end;
    if (exampleAllowed(JSON.parse(block.slice(1, -1).join("\n")), uses)) {
      out.push(...block);
    } else {
      // The line above the example says what it shows.
      while (out.length > 0 && out[out.length - 1] === "") out.pop();
      if (out.length > 0 && out[out.length - 1].endsWith(":")) out.pop();
    }
  }
  return dropEmptySections(out);
}

function dropEmptySections(lines: string[]): string {
  const kept: string[] = [];
  let step = 0;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].startsWith("## ")) {
      step = 0;
      let next = lines.findIndex((line, at) => at > i && line.startsWith("## "));
      if (next === -1) next = lines.length;
      const body = lines.slice(i + 1, next).filter((line) => line.trim() !== "");
      // A table head is two lines without content.
      if (body.length === 0 || (body.length === 2 && /^\|[-|]+\|$/.test(body[1]))) {
        i = next - 1;
        continue;
      }
    }
    // Keep numbered steps in order after one was left out.
    kept.push(lines[i].replace(/^\d+\. /, () => `${++step}. `));
  }
  return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function renderText(text: string, uses: Uses): string {
  return dropUnusable(applyConditions(text, uses), uses);
}
