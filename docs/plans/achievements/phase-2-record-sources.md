# Achievements Phase 2: Record-backed sources

Read first: `docs/plans/achievements/plan.md`, `docs/plans/achievements/phased-plan.md` and `docs/plans/achievements/phase-1-core.md`, whose contracts this phase consumes.

## Outcome

Every discovery and craft achievement whose evidence already lives in durable records unlocks: from history when achievements are first turned on, and live from then on. It goes through the Phase 1 tracker, so it appears in `GET /api/achievements` and in the event. After this phase, levels 2 and 3 have all their record-backed gates. On the calendar gates level 2, and Standing orders' recurring-mission path gates level 3.

## Entry criteria

Phase 1 has merged. Direct prerequisite: Phase 1.

## Scope

Sources in `src/server/achievements/sources/records.ts`, each with a `backfill(db)` query and a live hook:

| Achievement | Evidence |
| --- | --- |
| Bring your own work | First task with a `source_id` (a task source item). |
| Reviewer | A diff or plan review answered by the operator, as Phase 1's `isAchievementOperator` decides (`human` including voice, `mctl`, `home-approval:*`; never `foreman`, `standing-approval`, `session:*` or `home:*`). Older rows with a null `resolved_by` do not count. |
| Answered | An input review answered by the operator (`isAchievementOperator`), not Foreman. |
| Read the report | `reports.read_by` set through mark-read or reply (the actions in `src/server/reports.ts`). |
| Speak up | An `operator_request_deliveries` row with `channel='voice'`. |
| Workflow author | A `workflow_definitions` row that is not a built-in workflow (`BUILTIN_WORKFLOWS` and the built-in ids in `src/server/workflows/store.ts`), a published `workflow_versions` row, and a completed `workflow_runs` row of that workflow; runs older than the 30-day retention cannot backfill. |
| Ensemble conductor | A completed ensemble run. |
| On the calendar | A `mission_schedules` row, including archived ones. |
| Standing orders, recurring-mission path | A task with a `schedule_id` whose PR merged. The autopilot path is Phase 3's. |
| Your own resident | A `resident_profiles` row that is not a built-in profile (`src/server/residents/builtin-residents.ts`). |
| Trusted hands | `inspector_prs.merged_at` (stamped only by a YOLO merge). |
| Archivist | `reports.published_archive_key` set. |
| Right first time | A managed plan approved at revision 1. |
| Stack landed | A chain of two or more stacked PRs (`work_episode_sibling_prs`) all merged. |
| Plan to production | A plan task's work unit whose every phase task has a merged PR. |

**Non-goals:** live-only achievements (Phase 3), any UI (Phases 4 and 5), and any new table or schema version.

## Repository findings

- Reviews and actors: `reviews.resolved_by` (`ReviewActor` in `src/shared/types.ts`; helpers in `src/shared/review-item.ts`), answered through the resolve routes in `src/server/routes.ts`. Voice answers are stored as `human`.
- Reports: `read_at`, `read_by` and `published_archive_key`, written in `src/server/reports.ts`.
- Schedules: `mission_schedules` and the tasks' `schedule_id` (`src/server/schedules/`). Residents: `resident_profiles`. Workflows: `workflow_definitions`, `workflow_versions` and `workflow_runs` (`src/server/workflows/store.ts`; completed runs are pruned after 30 days).
- Plans: `managed_plan_revisions` and `managed_plan_reviews`. Work units: a plan task's session creates tasks that join its work unit.
- Stacked PRs: `work_episode_sibling_prs`.

## Implementation steps

1. Add each source to `records.ts` with its key, `backfill(db)` and live hook. Keep every SQL query in the store or a small query module beside it.
2. Hook each live path at the write that already records the evidence, through the Phase 1 tracker API. That is the review resolve, report read and publish, voice delivery, schedule create, resident profile create, workflow run completion, YOLO merge, plan approval and merge stamp. Do not add actor fields; option B keeps attribution to existing records.
3. Exclude `tour-demo` work with the Phase 1 predicate.
4. Add a "Record-backed achievements" section to `docs/achievements.md` naming each one's evidence and the workflow-run retention caveat.

## Data and compatibility

No schema change. Queries are read-only over existing tables. Each source backfills once, the first time the flag is on after this phase ships (Phase 1's per-source `backfilled_sources`), plus point lookups on live hooks.

## Tests and verification

- `test/achievements-record-sources.test.ts`: for each source, seed the qualifying rows and a near miss, then assert backfill and live unlock. The near misses:
  - a Foreman-resolved review and a `home:*` answer;
  - a built-in workflow's completed run;
  - a built-in resident profile;
  - an unmerged sibling PR;
  - a plan approved at revision 2;
  - a `tour-demo` task.
- Assert that level 3 needs Standing orders: with every level 1 and 2 gate, Ten at once and `prs-shipped:250` seeded as unlocks (with a `celebrated` batch row, contract 6), the level stays 2 until a schedule-filed task's PR merges.
- Re-run the Phase 1 tracker and agent-invisibility tests.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.
- No e2e spec: no visible UI. Phase 5's spec exercises On the calendar through the browser.

## Merge and exit criteria

The tests pass. A dev daemon with seeded history reports these unlocks through `GET /api/achievements`.

## Downstream handoff

Phase 5 relies on On the calendar unlocking live when a recurring mission is created through the public schedules route. Nothing here changes a Phase 1 contract.

## Cross-phase audit

- Runs concurrently with Phases 3 and 4 and edits only `records.ts`, its tests, the hook sites listed and its own docs section.
- Phase 3 owns the autopilot half of Standing orders and adds its own key path to the same achievement. Both call `tracker.unlock(["standing-orders"], { source: "live" })`, which is idempotent, so either may merge first.
