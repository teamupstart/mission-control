# Phase 2: Summary tables

Part of [phased-plan.md](phased-plan.md). Goal and decisions: [plan.md](plan.md).

## Outcome

Cost by day, task and PR is stored in small tables that stay current, survive deletion of the raw records and answer a three-year query in under 300 ms. Past data is filled in.

## Entry and dependencies

Phase 1 has merged. It supplies the roles, `spend_context` and the effort columns.

## Scope

In: the `cost_*` and `spend_shares` tables, `cost_day`, the refresher, allocation, PR line counts, the remaining history steps, sealing before pruning, a status read for tests and logs, and the benchmark.

Not in: public routes, any page, editable settings, the flag, insights or export. Nothing here is gated by a flag.

## What is there now

- `pruneUsageLedger` in `src/server/db.ts` deletes rows older than 180 days, called from `src/server/registry.ts`.
- Workflow retention in `src/server/workflows/store.ts` deletes `workflow_runs`, so a run id alone cannot be traced to its workflow later.
- `upsertUsageCell` can move an existing row's `ts` forward, so a charge can change day.
- `sessionHasNoAutomationTwin` in `src/server/fleet-session-attribution.ts` is the duplicate rule. Reuse it.
- Tasks link to PRs through `task_work_episode_bindings`, `historical_task_work_episode_bindings`, `work_episode_prs` and `work_episode_sibling_prs`. A conversation links to a task by `agent_session_id`. Deleting a task removes its links.
- `prObservationPatch` in `src/server/inspector/worker.ts` is where a PR's state is seen to change. The change contracts forbid a second GitHub poller.

## Steps

1. **Shared rules.** Add `src/shared/cost-parts.ts`: the six parts, an exhaustive map from spend role to part, size bands with defaults 300 and 1,200, default ignored and documentation patterns, and a pure function that classifies a file list into code, documentation and ignored lines. A planning task's charges are Planning whatever their role.
2. **Schema.** One version bump. Add `usage_ledger.cost_day`, written by every writer whenever it sets `ts`. Create the tables in `plan.md`, plus a small table for the sealed-before day and history cursors. Include `cost_prs.exported_at`, unused until phase 5. Index `cost_daily` by day, by source and day, by task and by PR. `cost_daily` carries every value the dashboard filters by or marks, including the workflow id and `effort_source`, because no later phase adds a column.
3. **Marking.** Triggers on `usage_ledger`, `spend_context`, `spend_shares`, tasks, `inspector_prs` and the link tables insert into `cost_dirty`, ignoring repeats. A row that changes day marks both days. A new headless run also marks the session charges it duplicates. A new conversation link marks that conversation's days. A sealed day is never marked.
4. **Refresher.** `src/server/cost-summary/refresher.ts` wakes about two seconds after the first mark. For each source and day it deletes and reinserts that day's rows in one transaction, skipping duplicates, then yields. Recorded and estimated effort stay in separate rows. The same transaction writes the workflow and judge names it met to `cost_names`, where the newest name wins. It increases a generation number after each commit.
5. **Copies.** Keep `cost_tasks`, `cost_links` and `cost_prs` current from the live tables, and resolve every charge through them. A deleted task keeps its rows and links. `cost_prs` holds every PR in `inspector_prs` or linked to a task, since every merged PR counts.
6. **Allocation.** Rebuild `cost_allocations` for a task or plan when its links, PR state or plan change. Apply the first rule that fits:
   1. A planning task's charges, including reviews of its own PR, split evenly across the merged PRs of the plan's other tasks. If there are none, they go to the plan's own merged PR. If there is none, they stay unassigned.
   2. A charge with its own PR goes to that PR.
   3. A task's other charges split evenly across its merged PRs. If none merged, across its open PRs, then its closed ones.

   Shares of one task or plan add up to 1 or 0.
7. **PR lines.** When a PR is first seen merged or closed, make one request for its files, additions, deletions and merge or close time, following pages. Store per-file counts and the classified totals. On failure, retry on the existing cadence. A PR whose size is unknown is shown as Unknown size, not as low.
8. **History**, each step resumable from a stored cursor: fill `cost_day`; fill the last known effort as `estimated`; fetch past PR sizes in batches of about 20; write `spend_shares` for past Inspector and Foreman runs by the rules in `plan.md`. A shared run's cost, tokens and run count are multiplied by its share.
9. **Sealing.** Before pruning a day, drain its marks, wait for its history steps, and seal it. If the refresher is behind, skip pruning and try again next sweep.
10. **Benchmark.** `scripts/bench-cost-summaries.mjs` builds a synthetic three-year database in a temp folder, with realistic ids in every column, and reports query times, refresher batch times and size on disk.

## Compatibility

Tables fill after startup, never inside the migration, so an upgrade does not delay launch. Reopening an upgraded database changes nothing. A time zone change does not move past days, because `cost_day` is stored.

## Tests

- Totals: `cost_daily` equals the ledger, and equals the existing fleet total for the same day, with overlapping, late, repriced, replaced, moved and duplicate rows.
- Prune: equal totals before and after, and no pruning while marks remain.
- Outlasting the source: seal a day, then delete its raw records, `spend_context` rows, workflow runs and task. Every dashboard filter, workflow and judge name, and estimated share still gives the same answer from the `cost_*` tables alone.
- Allocation: one PR, several PRs, none merged, a second merge, a plan with no merged work, reviews of a plan's own PR, a deleted task, a stream move.
- Lines: lockfiles, generated files, documentation-only, over 100 files, a failed request.
- History: resume part way, repeat with no change, runs with no candidate.
- Migration from the previous version and a reopen.
- Run the named files, `test/usage-ledger.test.ts`, `fleet-usage-upgrade.test.ts` and `storage-ledger.test.ts`, then `typecheck`, `lint`, `konsistent`, `build` and `smoke`.

## Merge and exit criteria

The totals, prune and outlasting tests pass, the benchmark meets the budget in `plan.md`, and refresher batches average under 10 ms. Docs updated: `docs/database-and-migrations.md`, `docs/work-streams.md`, change contracts.

## Handoff

Phase 3 may rely on the table shapes, the generation number, the status read and `cost-parts.ts`. No later phase adds a column.

## Audit record

- 2026-12-27: checked against phase 1. Judge rows with no match have no `spend_context`, and are summarized under an empty judge key.
- 2026-12-27: added `exported_at` for phase 5 and the pattern defaults that phase 3 makes editable.
- 2026-12-27: planning now comes first in the allocation order, `cost_links` keeps links after deletion, and `cost_day` follows `ts`.
- 2026-12-27: after GitHub Inspector's review, `cost_daily` stores the workflow id and `effort_source`, and `cost_names` keeps workflow and judge names.
