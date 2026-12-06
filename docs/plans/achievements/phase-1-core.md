# Achievements Phase 1: Core

Read first: `docs/plans/achievements/plan.md` (requirements and decisions) and `docs/plans/achievements/phased-plan.md` (contracts 1 to 9 are this phase's to create).

## Outcome

With the `achievements` preview flag on, the daemon knows every achievement in the catalogue, backfills the first-time and ladder achievements from existing records, tracks them live, computes the level, and serves it all through `GET /api/achievements` and an `achievements` server event that the web client stores. Nothing is visible yet: no glyph, page or celebration. With the flag off nothing is tracked and the route answers 404.

## Entry criteria

The planning pull request has merged, so these plan files are on the default branch. No phase prerequisites.

## Scope

- The `achievements` preview flag and its documentation.
- The complete shared catalogue: 39 one-offs and 6 ladders with 36 tiers, levels and gates, copy and emblems.
- Storage, the tracker, backfill, the off-switch behaviour, and the summary and back-on batches.
- Sources in `sources/outcomes.ts`: the eight first-time achievements and the six ladders.
- The read API, the server event, and the web store.
- Exclusions: demo mode, `tour-demo` work, telemetry. The agent-invisibility test.
- `docs/achievements.md` (new) and its index entry in `docs/README.md`.

**Non-goals:** any visible UI (Phases 4 and 5), the discovery and craft sources (Phases 2 and 3), the Settings category and controls (Phase 4), the Away digest (Phase 5), and promoting the flag.

## Repository findings this phase relies on

- Flags: `FEATURE_FLAGS` in `src/shared/feature-flag-registry.ts`; `featureEnabled`, `requireFeature` and `onFeatureFlagsChanged` in `src/server/feature-flags/index.ts`; `useFeatureFlag` in `src/web/useFeatureFlag.ts`. Test registries in `test/fixtures/feature-flag-registry.ts` and `e2e/fixtures/feature-flag-registry.ts` must keep the exported id constants. `overrideFeatureFlag` in `test/helpers/feature-flag-override.ts`. Lifecycle in `docs/feature-flags.md`.
- Merged PRs: `task_work_episode_bindings`, `historical_task_work_episode_bindings`, `work_episode_prs` and `work_episode_sibling_prs`, stamped by `markWorkEpisodeMerged` (`src/server/db.ts`, called from `src/server/tasks.ts` and `src/server/registry.ts`), joined to `tasks.kind` and `tasks.repo_root` / `task_repos`.
- Task completion: `finishCompletion` in `src/server/tasks.ts` sets `status='done'` and `completed_at`.
- Plan approvals: `managed_plan_reviews` with the answered approval in `reviews` (`resolved_by` of `human`, `standing-approval` or `home-approval:*` counts as the operator), and legacy `reviews.kind='plan'`.
- Questions answered: `reviews.kind='input'` with `status='answered'`; every answerer counts for the ladder.
- Ensembles: `ensemble_runs.status='completed'` (`src/server/ensembles/store.ts`). Scouts: `tasks.kind='scout'` done with a published `archive_capture_jobs` row. Residents: `resident_runs` (`src/server/residents/store.ts`). Pipelines: `tasks.kind='pipeline'` done. The pipeline integration is `CONDUCTOR_INTEGRATION_ENABLED` in `src/shared/conductor-integration.ts` (currently false).
- Events: `ServerEvent` in `src/shared/types.ts`, emitted through `Registry.emitEvent` in `src/server/registry.ts`, and switched over exhaustively in `src/web/useEventStream.ts` (`const unhandled: never`).
- Migrations: new tables in `migrate()` in `src/server/db.ts`, `CURRENT_DATABASE_SCHEMA_VERSION` bumped with a changelog comment (the pattern of `attention_snoozes` and `voice_heard_log`).
- UI config: `UiConfigSchema` in `src/shared/protocol.ts`, stored by `src/server/ui-config.ts`; every key is classified in `uiFields` in `src/shared/app-config-entries.ts`.
- Telemetry: `ACTION_EXCLUSIONS` in `src/shared/telemetry-sources/action-exclusions.ts`, enforced by `test/telemetry-primary-actions.test.ts` over the route files it scans.
- Demo mode: `MISSION_DEMO_SCENARIO_DIR`. Tour work: label `tour-demo` (`src/server/tours.ts`).
- Mockup copy and catalogue data: `_gen/data.mjs` beside the mockup named in `phased-plan.md`. It is git-ignored and exists only in that worktree, so it is a convenience, not a source: `plan.md`'s catalogue tables are the committed source for every name, rule and tier.

## Implementation steps

1. **Flag.** Add `ACHIEVEMENTS_FLAG_ID` and its `FEATURE_FLAGS` entry (contract 1) to the registry and both test registries. Document it in `docs/feature-flags.md`.
2. **Catalogue.** Write `src/shared/achievements.ts` (contract 2). Each one-off has: id, group (`first-time`, `discovery`, `craft`), name, how-to text, did text, emblem glyph, `start` (`backfill` or `live`, as in `plan.md`), an optional `gatesLevel`, and an optional availability rule. First pipeline is available only while the pipeline integration is offered. Call sign and Speak up carry a second how-to line for when the `voice` flag is off. Each one-off carries `handsOn`, true for an achievement whose unlock is the operator's own action: Reviewer, Answered, Read the report, Unstuck, Call sign, Speak up, Line by line, Second opinion, Workflow author, On the calendar, Your own resident, Away and back, Equipped, Archivist and Lesson learned. Phase 3's tour window drops these while a tour runs. Each ladder has its id, name, what it counts, and its tiers exactly as in `plan.md`; tiers that gate a level are marked. `LEVELS` holds levels 0 to 4 with names, Yegge lines and gates exactly as in `plan.md`. Export `ACHIEVEMENTS`, `LADDERS`, `LEVELS`, `unlockKey(id, threshold?)` and `achievementAvailable(def, { flags, pipelineIntegration })`. Write `computeLevel`: the highest level whose gates, and every lower level's gates, are all unlocked. Gates are never subject to availability; the catalogue test asserts no gate has an availability rule. Names, unlock rules, starts and tiers come from `plan.md`'s catalogue, which is committed. The how-to text restates its "Unlocks when" column in the second person, and the did text is the same sentence in the past ("You sent a line comment from the files viewer."), plain and warm per the UI plan's copy deck. Emblems follow the UI plan's Imagery decision (monochrome glyphs; task-kind achievements and ladders reuse `TaskKindIcon` shapes). Where `_gen/data.mjs` resolves, prefer its draft wording for an achievement it already has, updated for the decisions; where it does not, write the copy from these committed rules and proceed.
3. **Storage.** Add the four tables (contract 3):
   - `achievement_unlocks(key TEXT PRIMARY KEY, unlocked_at INTEGER NOT NULL, source TEXT NOT NULL, batch_id TEXT NOT NULL)`.
   - `achievement_batches(id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, created_at INTEGER NOT NULL, level_before INTEGER NOT NULL, level_reached INTEGER, merged_into TEXT)`.
   - `achievement_progress(key TEXT PRIMARY KEY, value INTEGER NOT NULL, updated_at INTEGER NOT NULL)` for ladder values only.
   - `achievement_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)` for `backfilled_sources` (a JSON list of source ids), `first_enabled_at`, and any marker a later source keeps (Phase 3's autopilot markers live here, not in the view).

   Bump the schema version. Write `src/server/achievements/store.ts` with idempotent `insertUnlocks` (an existing key is left untouched), batch creation and status changes, ladder value reads and writes, meta access, and `undeliveredBatches()`: batches with status `pending`, oldest first, each with its keys.
4. **Tracker.** `src/server/achievements/tracker.ts`:
   - Start it from daemon startup beside the other watchers.
   - Do nothing in demo mode or while the flag is off. At startup with the flag on, and on `onFeatureFlagsChanged` to on, run backfill and stamp `first_enabled_at` if absent.
   - Backfill runs every source whose id is not in `backfilled_sources`, inserts the missing keys with source `backfill`, and records them in one `backfill` batch; a pass that finds no new key records no batch. Then it adds those source ids to `backfilled_sources`.
   - Live: `unlock(keys, { source: "live" })` inserts the missing keys into one `live` batch.
   - A new batch's status is `pending` while `achievementsEnabled` is true, else `quiet`. When `achievementsEnabled` turns true again, create one `back-on` batch with status `pending`, and set every `quiet` batch to `merged` with `merged_into` pointing at it. With no quiet batches, create none.
   - Every batch stores `level_before` and, when the level rose, `level_reached`. A `back-on` batch's `level_before` is that of the earliest batch merged into it, so its `level_reached` covers the whole time the switch was off. After every write, emit the event.
   - Ladder sources report a value; the tracker unlocks every tier at or below it.
5. **Operator actor.** Write `src/server/achievements/actors.ts` with `isAchievementOperator(resolvedBy)` (contract 4), built on the predicates in `src/shared/review-item.ts`, with a unit test of every actor form.
6. **Sources index.** Create `sources/index.ts`, `sources/outcomes.ts`, and empty `sources/records.ts` and `sources/live.ts` (contract 4).
   - `outcomes.ts`: the eight first-time achievements and the six ladders. Each has a backfill query over the tables above, excluding `tour-demo` work, and a live hook at the same write: the merge stamp, task completion, plan approval, review answered, ensemble completion, archive publication and resident launch.
   - Repositories shipped to counts distinct repositories with a merged PR.
   - A deleted task's rows are gone, so its achievements simply stay unlocked (permanence).
7. **API and event.** Add `GET /api/achievements` behind `requireFeature(ACHIEVEMENTS_FLAG_ID)`. Add the `achievements` member to `ServerEvent` and a case in `useEventStream.ts` that writes `src/web/achievements/store.ts`, a small context the later phases read. The store also loads the view on connect.
8. **Settings keys.** Add `achievementsEnabled` and `achievementsChime` to `UiConfigSchema` (default true) and classify both `operational` in `uiFields` (contract 7). Add a disposition for each to the `ui` map in `test/session-settings-inventory.test.ts`, for example "Owner lands with Settings > Achievements (Phase 4)"; Phase 4 removes them when it adds the owners. The tracker reads `achievementsEnabled`.
9. **Exclusions.** Register the route in `src/server/routes.ts` and list it in `ACTION_EXCLUSIONS` with a reason. Add `test/achievements-agent-invisibility.test.ts` (contract 9): scan prompt builders, the standing-instruction composer (`src/server/instructions/`), `MISSION_MCP_TOOLS` and the tool registrations in `src/mcp/server.ts`, and the `skills/` directory, for the word "achievement"; allow only the flag registry entry and the `mission_settings` listing of the flag and the achievements setting rows.
10. **Docs.** Write `docs/achievements.md`: the rules, levels, catalogue groups, what backfills, privacy, and the flag. Link it from `docs/README.md`.

## Data and compatibility

- Four new tables in the state database, never pruned, not in settings snapshots, but inside full database backups.
- Two new `UiConfig` keys, so no migration is needed.
- Upgrading databases gain empty tables; downgrading leaves them unused.
- A demo daemon writes no rows.
- Catalogue ids and unlock keys are persisted and append-only.
- A source added by a later phase or release backfills the first time the flag is on after it ships, into its own `backfill` batch, shown as a summary by Phase 5.

## Tests and verification

- `test/achievements-catalogue.test.ts`:
  - 39 one-offs and 36 tiers; ids unique and kebab-case.
  - Levels and gates exactly as in `plan.md`; no gate is availability-gated.
  - `computeLevel` order; First pipeline available only with the integration.
- `test/achievements-tracker.test.ts`, run with a fixture home and `overrideFeatureFlag`:
  - Backfill from seeded rows of each outcome table produces the expected keys in one `backfill` batch; an empty history records no batch.
  - Re-running inserts nothing; a newly registered source backfills on its own.
  - A restart keeps undelivered batches with their kind, keys and `level_reached`.
  - A live merge unlocks First ship, `prs-shipped:1` and `repositories-shipped:1` in one batch with `levelReached: 1`.
  - `tour-demo` work is ignored, and the demo environment variable makes the tracker inert.
  - The off switch gives `quiet` batches, including a backfill while off, then one `back-on` batch whose keys are the merged batches' keys.
  - A deleted task leaves its unlocks in place.
  - Flag off answers 404.
- `test/achievements-agent-invisibility.test.ts`.
- `test/telemetry-primary-actions.test.ts` passes.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.
- No e2e spec: this phase has no visible UI.

## Merge and exit criteria

All of the above pass. With the flag on in a dev daemon, `GET /api/achievements` lists the backfilled first-time and ladder unlocks and the level. With the flag off, nothing is written.

## Downstream handoff

Later phases rely on contracts 1 to 9 exactly as built here, including the catalogue's `handsOn` field (Phase 3). They add sources only in `records.ts` (Phase 2) and `live.ts` (Phase 3), and never rename a catalogue id, unlock key, table, column, batch status value or event field. Phase 4 reads `src/web/achievements/store.ts`; Phase 5 acknowledges batches.

## Cross-phase audit

- Written first. After Phases 2 to 5 were drafted, this phase gained the empty `records.ts` and `live.ts`, so concurrent phases never edit the index.
- It also gained the `back-on` batch (consumed by Phase 5) and the `achievementsChime` key (consumed by Phases 4 and 5).
- After the independent review it gained the batches table, per-source backfill, `operational` key classification until Phase 4, and the widened agent allowance (the glyph's Display row). Bring your own work is not hands-on: a task source files it.
