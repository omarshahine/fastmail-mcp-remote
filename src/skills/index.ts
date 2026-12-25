/**
 * The skills that `/mcp` serves (SEP-2640, `io.modelcontextprotocol/skills`)
 * and the short server `instructions` for clients that do not read skills.
 *
 * The text is written in `skills/` and built into `generated.ts` by
 * `npm run build:skills`.
 */

import { SkillsExtension, memorySkillFiles, type SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { authorizeTool, type Grant } from "../access-levels";
import { getSendApprovalMode } from "../send-approval";
import { INSTRUCTIONS, SKILLS } from "./generated";
import { holds, renderText, type Uses } from "./render";

/** Like `tools/list`: the text depends on the rights of the connection. */
const CACHE_HINT = { ttlMs: 60_000, cacheScope: "private" } as const;

export interface Guidance {
  instructions: string;
  skills: SkillCatalog;
}

/** What this connection may do, from the same checks that guard the tool calls. */
export async function usesOf(env: Env, grant: Grant, visibleTools: ReadonlySet<string>): Promise<Uses> {
  const uses = new Set([...visibleTools].filter((name) => !name.startsWith("ui_")));
  const allowed = async (tool: string, args?: Record<string, unknown>) =>
    uses.has(tool) && (await authorizeTool(env, grant, tool, args)).allowed;
  if (await allowed("reply_to_email")) uses.add("reply_draft");
  if (await allowed("reply_to_email", { sendImmediately: true })) uses.add("reply_send");
  if (await allowed("create_calendar_event", { participants: [{ email: "guest@example.com" }] })) uses.add("event_guests");
  if (getSendApprovalMode(env) === "required") uses.add("approval");
  return uses;
}

const usefulSkills = (uses: Uses) => SKILLS.filter((skill) => holds(skill.requires, uses));

/** The files of every skill that is of use to the connection, by path. */
export function renderSkills(uses: Uses): Record<string, string> {
  const skills = usefulSkills(uses);
  const known = new Set([...uses, ...skills.map((skill) => skill.name)]);
  return Object.fromEntries(skills.flatMap((skill) =>
    Object.entries(skill.files).map(([path, text]) => [`${skill.name}/${path}`, renderText(text, known)])));
}

export function renderInstructions(uses: Uses): string {
  const names = usefulSkills(uses).map((skill) => skill.name).join(", ");
  return renderText(INSTRUCTIONS, uses).replace("{{skills}}", names).trim();
}

const built = new Map<string, Promise<Guidance>>();

/**
 * Connections with the same rights share one catalog, so digests are computed
 * once. A connection without a useful skill gets nothing.
 */
export async function guidanceFor(uses: Uses): Promise<Guidance | undefined> {
  const key = [...uses].sort().join(" ");
  let guidance = built.get(key);
  if (!guidance) {
    const files = renderSkills(uses);
    if (Object.keys(files).length === 0) return undefined;
    guidance = SkillsExtension.load(memorySkillFiles(files), { strict: true, cacheHint: CACHE_HINT })
      .then((skills) => ({ skills, instructions: renderInstructions(uses) }));
    built.set(key, guidance);
    guidance.catch(() => built.delete(key));
  }
  return guidance;
}
