# Clawpatch in this repo

[Clawpatch](https://clawpatch.ai) state lives in `.clawpatch/` (gitignored, never commit). The cross-repo workflow (init, map, review, report, fix) is in the shipyard-clawpatch skill and `clawpatch --help`.

## Why `features/` exists

`clawpatch map` only discovers `package.json` bins/scripts and top-level config files. It does not walk `src/` to find Hono routes, MCP tool registrations in `src/tools.ts`, library modules, CLI subcommands in `cli/commands/`, or the `openclaw-plugin/` sub-package. The hand-authored feature files in `features/` cover those. Sync them into `.clawpatch/features/` before a review:

```bash
tools/clawpatch/sync-features.sh
```

The synced files match the schema in clawpatch's `dist/types.d.ts` (kinds: `route`, `service`, `agent-tool`, `library`, `cli-command`, `infra`). Use clawpatch's `stableId` (`sha256(parts.join("\0")).slice(0,10)` prefixed with `feat_<slug>_`).

## High-signal areas in this repo

Based on the first full review (52 findings across 29 features), the surfaces where clawpatch consistently flags real issues:
- `src/oauth-handler.ts` + `src/oauth-utils.ts`: JWT verification, redirect URI allowlisting, token revocation
- `src/tools.ts` + `src/jmap-client.ts`: `send_email` CC/BCC handling, keyword preservation on read/unread flips, datamarking of external content
- `src/index.ts` `/mcp/code` route: send-confirmation must apply through Code Mode bridge
- `openclaw-plugin/package.json`: `bin` field alignment with what `fastmail-cli` ships

## Reports

Markdown + JSON reports persist in `.clawpatch/reports/<runId>.{md,json}`. Filter views:
```bash
clawpatch report --severity high --output high-only.md
clawpatch report --category security --json
clawpatch report --feature feat_route_1f1d6bface
```
