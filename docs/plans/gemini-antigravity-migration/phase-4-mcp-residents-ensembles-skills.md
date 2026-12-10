# Phase 4: Mission MCP, Residents, Ensembles and skills on agy

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 5, 7), `phased-plan.md`, `spike-findings.md`. Decisions: D4, D17.

## Outcome
Gemini sessions get Mission Control's MCP tools per session, Residents keep their pinned MCP set, Gemini can take part in Ensembles, and managed skills are available in every Gemini session.

## Entry criteria
Phase 3 is merged.

## Scope
- **Mission MCP**: pass the Mission Control MCP server (and Resident servers) in `session/new` `mcpServers`, reusing `resident-mcp.ts` `geminiResidentAcpServers`. Drop the `--allowed-mcp-server-names` pinning.
- **Resident isolation**: use the exclusion route from `spike-findings.md`. If agy offers none, show a clear notice on Resident Gemini sessions that the operator's own agy MCP servers are also loaded, and record this in docs. Never edit the operator's agy MCP config (D4).
- **Setup integration**: remove the `gemini mcp add` registration (`mcp` integration with `cli: "gemini"` in the capability entry, and the migration entry for `.gemini/settings.json`). Leave any existing `mission-control` entry in `~/.gemini/settings.json` untouched, and document that it can be removed.
- **Skills (D17)**: point the Gemini skills spec (`homeDir`, `homeVariable`, `isolatedDirName`, consumed by `skillsDirFor` in `src/server/skills/reconcile.ts:66`) at agy's user skills directory from the findings. Reconcile removes Mission Control's owned links from `~/.gemini/skills` once and never touches entries it does not own.
- **Ensembles**: confirm the Gemini agent appears as an Ensemble participant with the flag on, and fix any capability gate that still assumes the terminal runtime.

## Non-goals
Usage (Phase 5). Writing any agy config file other than owned skill links.

## Tests and verification
- Unit: the `mcpServers` builder; reconcile moving owned links and leaving foreign ones; the Resident notice.
- E2E on `fake-agy`: update `gemini-mcp-and-multi-repo.spec.ts` (an `AGY_MCP` script calls `request_input`, and the question reaches the Inbox), `residents-gemini.spec.ts`, and the skills panel for Gemini.
- Typecheck, lint, konsistent, focused tests, build, the touched specs. Operator live items 7 to 9.

## Merge and exit criteria
`request_input` from a Gemini session reaches the Inbox. Resident sessions show either isolation or the notice. Managed skills are listed in a live session.

## Downstream handoff
None beyond the stable skills directory and the `mcpServers` builder.

## Cross-phase audit
It shares the capability entry with Phase 5 (different keys). It runs concurrently with Phases 5 and 6.
