# Phase 5: Agent tool and exported telemetry

Part of [phased-plan.md](phased-plan.md). Goal and decisions: [plan.md](plan.md).

## Outcome

An agent can answer a cost question from the same figures a person sees. Exported telemetry carries judge, effort and PR size, without changing any existing series.

## Entry and dependencies

Phase 3 has merged. Independent of phase 4; either may merge first.

## Scope

In: the `cost_report` MCP tool, a new version of the usage event, three new metrics, one new PR cost event, and their docs.

Not in: changing or removing an existing metric, new export destinations, any write through the tool, or a page change. No schema change: `cost_prs.exported_at` already exists.

## What is there now

- `src/mcp/server.ts` registers tools that post to `/mcp/...` routes. `list_workflow_runs` is a close pattern, and `WORKFLOW_MCP_RESULT_MAX_BYTES` shows the size limit approach.
- `USAGE_RECORDED_EVENT` in `src/shared/telemetry-catalog.ts` is strict and at version 1. `mission.usage.tokens` and `mission.usage.cost` read from it. Usage is observed in `src/server/usage.ts`, `src/server/registry.ts` and `src/server/spend-ledger.ts`.
- `modelDimension` shows how to limit an open value to a known list plus `other`. `FORBIDDEN_METRIC_DIMENSIONS` bars PR, repository and path labels.

## Steps

1. **Tool.** Register `cost_report` with an input schema taken from `src/shared/cost-query.ts` that renders as JSON Schema. Post to `/mcp/cost/report`, which calls the phase 3 reader. Return totals, up to two dimensions, unpriced and estimated shares, and the PR link on PR rows. Never return titles, prompts, conversation text, or session or task ids. Limit rows and bytes, and say when a result was cut. Answer "unavailable" with the flag off.
2. **Tool wording.** State in the description that figures are API-equivalent estimates, not a bill.
3. **Usage event.** Move `mission.usage.recorded` to the next version with `judge` and `effort`. `judge` is a built-in judge's id, `custom` or `none`. `effort` is a known level or `unknown`. Keep the existing two metrics reading the same facts with the same labels.
4. **New metrics.** `mission.usage.effort.cost` by model and effort, `mission.review.cost` by judge and model, and `mission.pr.cost` by size band and outcome. Every label comes from a fixed list.
5. **PR cost event.** Add `mission.pr.cost.recorded`: size band, outcome (merged or closed), cost for each part, and whether any of it is estimated. Send it once per PR, one hour after merge or close and only when the refresher has nothing pending for it, then set `exported_at`. Do not send past PRs that merged before this phase shipped; mark them as exported when it first runs.
6. **Projections and budget.** Update the telemetry projections and the analytical usage view. Count the added series against the limits in `docs/observability.md`, and add the audit entry that the change contracts require for the Datadog profile.

## Compatibility

Stored version 1 events still project. A consumer that ignores the new fields sees no change in existing series. Turning collection off sends nothing and does not mark PRs as exported.

## Tests

- Tool: input schema, flag off, row and byte limits, no private fields, and the same totals as the dashboard route for the same question.
- Catalog: both event versions parse, a custom judge exports as `custom`, forbidden labels stay out, existing metric output is byte-for-byte the same for version 1 facts.
- PR event: sent once across a restart, not before costs settle, not for past PRs, not with collection off.
- Run the telemetry catalog, projection and MCP tool tests by name, then `typecheck`, `lint`, `konsistent`, `build` and `smoke`.

## Merge and exit criteria

The tool and the dashboard agree on the same query. No existing series changes. Docs updated: `docs/telemetry-analytics.md`, `docs/observability.md`, `docs/feature-flags.md`, change contracts, and the MCP tool list.

## Handoff

This phase ends the feature together with phase 4. After both merge, run the final check in `phased-plan.md`.

## Audit record

- 2026-12-27: checked against phases 1 to 4. Judge ids come from phase 1's `judgeKey`; size bands from phase 2; the query contract from phase 3.
- 2026-12-27: does not ask about a What's new card. Phase 4 owns that question.
