# Achievements: phased implementation plan

Source plan: `docs/plans/achievements/plan.md` (managed plan `achievements`). UI source: `docs/plans/achievements-ui/plan.md` (managed plan `achievements-ui`, revision 2). Chosen mockup, read by every UI phase: `/Users/jordanmance/.mission-control/worktree-pools/mission-control-b5174d00f600a624/35/mission-control/docs/mockups/achievements/career-track.html` (git-ignored; its generator `_gen/` and renders `shots/` sit beside it; do not delete that worktree). The operator asked for this path in every UI phase brief, and it stays a convenience: no requirement depends on it. The committed specification is `plan.md` and the UI plan, and the durable visual reference is the screenshots attached to pull request #2025. A phase that cannot open the path uses those and proceeds.

Every requirement and recorded decision in `plan.md` is binding. A phase file is the proposed route: an implementing agent follows it where the repository agrees and records any deviation in its pull request.

## Incorporated decisions

All grill, chat and first-review answers recorded in `plan.md` under "Decisions", plus the achievements-ui plan's decisions 1 to 14. The ones that shape the phases:

- This task does all phasing; every UI phase depends on the backend phase that gives it its contracts (UI decision 14).
- Attribution option B: no system-wide actor stamp.
- Live-only achievements count from enable; the backfill summary names them and does not explain the level cap.
- `mission_settings` may list the Achievements flag and its setting rows: the off switch, the chime and the glyph's title-bar row.
- Every phase task: agent `claude`, model `claude-opus-5-5`, effort High, backlog autopilot enabled, and a dependency on this planning session.

## Findings that changed the route

- **No actor on dispatch, completion or call signs.** Option B keeps "you did it" to records that already name the actor; Phase 3 adds a call-sign signal at the route that sets an explicit call sign.
- **History gaps** make the Live list in `plan.md` live-only. Phase 3 adds the only new per-PR record (CI and Inspector observations) because nothing stores them today.
- **Tours are browser state.** Phase 3 adds a browser-to-daemon tour signal.
- **Demo mode** is detectable only by `MISSION_DEMO_SCENARIO_DIR`; Phase 1 makes the tracker inert there.
- **Away digest lines are strings.** Phase 5 adds a structured achievement line.
- **Push-to-talk held** is `voice_state.mode === "push-to-talk"`, not `pushToTalkSession`.
- **Settings category and controls** need a rendered page, so the category, controls and onboarding contract land with the page in Phase 4. Phase 1 stores the two keys, records a temporary disposition for each in `test/session-settings-inventory.test.ts` (which requires every field of the `ui` entry to have an owner or a disposition), and owns their daemon behaviour.
- **Experience telemetry.** `src/web/App.tsx` records a `featureVisit` for every route; Phase 4 exempts the achievements surfaces.
- **Built-in workflows** are rows in `workflow_definitions`, so Workflow author excludes them.
- **E2E reach.** Specs can seed the daemon's database (`e2e/fixtures/daemon-db.ts`) and complete a task through the public route, so UI phases can produce real unlocks without a model.

## Sizing

Estimated gross non-test production code, all layers: **6,800 to 9,300 lines**.

| Phase | Estimate | Main weight |
| --- | --- | --- |
| 1 Core | 1,800 to 2,400 | catalogue (75 unlocks with copy), schema, tracker, backfill, outcome sources, API, event, web store |
| 2 Record-backed sources | 900 to 1,300 | about 20 backfill queries and their live hooks |
| 3 Live signals | 1,300 to 1,800 | concurrency fold, Command deck, tour signal, per-PR observations table, eight hook points |
| 4 Page | 1,500 to 2,000 | glyph, route, track, ladders, items, settings category, palette, five skins, specs |
| 5 Celebrations | 1,300 to 1,800 | queue with voice hold, ribbon, two dialogs, chime use, structured Away lines |

Assumptions: the catalogue copy follows `plan.md`'s catalogue and the UI plan's copy deck, preferring the mockup generator's `_gen/data.mjs` wording where that file resolves; no new dependency; tests excluded from the counts.

**Why five phases.** One task of 7,000 or more lines is too large to implement and review reliably. Each boundary below is an independently testable merge point:
- Phase 1 alone is a working, flag-gated tracker with a read API, which every other phase consumes.
- Phases 2 and 3 only add unlock sources; they differ in risk (read-only queries against existing tables versus new hooks, a new table and a browser signal) and together exceed 2,200 lines.
- Phase 4 needs only Phase 1's contracts, so it can run beside 2 and 3.
- Phase 5 depends on the page (View links, the level track) and is the riskiest UI (timing, voice hold, Away routing), so it is kept apart from the page; it waits for Phases 2 and 3 as well, as explained under the graph.

## Phases

| Phase | File | Delivers | Direct prerequisites |
| --- | --- | --- | --- |
| 1 | `phase-1-core.md` | Flag, catalogue, storage, tracker, backfill, outcome achievements, API, event, web store | Planning session |
| 2 | `phase-2-record-sources.md` | Discovery and craft achievements derivable from existing records | 1 |
| 3 | `phase-3-live-signals.md` | Live-only achievements: concurrency, Command deck, tours, CI and Inspector craft, and other live hooks | 1 |
| 4 | `phase-4-page.md` | ✦ glyph, `#/achievements` page, Settings > Achievements, Display toggle, palette, five skins | 1 |
| 5 | `phase-5-celebrations.md` | Ribbon, level-up and summary dialogs, voice hold, chime, Away digest lines | 2, 3, 4 |

```mermaid
flowchart LR
  S["Planning session<br/>(this plan merges)"] --> P1["1 Core"]
  P1 --> P2["2 Record sources"]
  P1 --> P3["3 Live signals"]
  P1 --> P4["4 Page"]
  P2 --> P5["5 Celebrations"]
  P3 --> P5
  P4 --> P5
```

Every phase task also depends on the planning session directly. Phase 5 needs Phase 2 because its level-up spec reaches level 2 through On the calendar, a Phase 2 source, created through the public schedules route. It needs Phase 3 because both edit the tracker's unlock path (Phase 3 adds the tour window, Phase 5 the Away routing), so they must not run at the same time.

**Concurrency.** After Phase 1 merges, Phases 2, 3 and 4 may run at the same time and merge in any order. They share no new files. They edit some of the same existing files in different places (`src/server/routes.ts`, `src/web/App.tsx`, `docs/achievements.md`, and the merge-stamp call sites of `markWorkEpisodeMerged` in `src/server/db.ts`, `src/server/tasks.ts` and `src/server/registry.ts` for Phases 2 and 3), which can need an ordinary rebase. Each adds its own section to `docs/achievements.md`.

**Merge order.** 1, then 2, 3 and 4 in any order, then 5 once 2, 3 and 4 have merged.

## Cross-phase contracts

Phase 1 owns every contract below unless a later phase is named. A later phase may add to a contract only where it says so.

1. **Flag.** `ACHIEVEMENTS_FLAG_ID = "achievements"` in `src/shared/feature-flag-registry.ts`, stage `preview`, `sessionSetting: "read-write"`, label "Achievements". Server gates use `featureEnabled` and `requireFeature`; the web uses `useFeatureFlag`. Promotion to default-on is out of scope.
2. **Catalogue.** `src/shared/achievements.ts` (browser-safe, no `node:` imports) exports `ACHIEVEMENTS`, `LADDERS`, `LEVELS`, `unlockKey`, `computeLevel` and `achievementAvailable`. Each one-off carries a `handsOn` flag, which Phase 3's tour window reads. The catalogue lists all 39 one-offs and 6 ladders from the start, including those whose sources arrive in Phases 2 and 3. Unlock keys: a one-off's id (kebab-case, for example `line-by-line`), a ladder tier `<ladderId>:<threshold>` (for example `prs-shipped:250`). Ids and keys are persisted and append-only: never renamed or reused.
3. **Storage.** Tables `achievement_unlocks`, `achievement_batches`, `achievement_progress` and `achievement_meta`, created in `migrate()` in `src/server/db.ts` with a schema version bump; `src/server/achievements/store.ts` writes them. An unlock row (`key`, `unlocked_at`, `source` of `backfill` or `live`, `batch_id`) is never deleted or rewritten. A batch row holds `id`, `kind` (`live`, `backfill` or `back-on`), `status`, `created_at`, `level_before`, `level_reached` and `merged_into`. Batch `status` uses the append-only vocabulary `pending`, `quiet`, `merged`, `celebrated`, `digest`, `digest-claimed`. Phase 1 assigns `pending` (to be celebrated), `quiet` (created while the off switch is off) and `merged` (a quiet batch folded into a `back-on` batch); Phase 5 adds `celebrated`, `digest` and `digest-claimed`. A batch is undelivered while its status is `pending`. Phase 3 adds its own table, `achievement_pr_observations`, with the next schema version.
4. **Tracker and sources.** `src/server/achievements/tracker.ts` evaluates sources and writes through the store. Sources register in `src/server/achievements/sources/index.ts`, which imports `outcomes.ts` (Phase 1), `records.ts` (Phase 2) and `live.ts` (Phase 3); Phase 1 creates the last two as empty source lists, so later phases never edit the index. A source has a stable `id`, the keys it can unlock, an optional `backfill(db)` and optional live subscriptions; it calls `tracker.unlock(keys, { source: "live" })` or reports a ladder value. Every unlock in one evaluation pass shares one batch. Phase 1 also owns `isAchievementOperator(resolvedBy)` in `src/server/achievements/actors.ts`: true for `human` (which includes voice), `mctl` and `home-approval:*`; false for `foreman`, `standing-approval`, `session:*`, `home:*` and null. Phases 2 and 3 use it for every "you did it" check on a review. Backfill is tracked per source id in `achievement_meta` (`backfilled_sources`): whenever the flag is on, any source not yet backfilled runs, so sources that later phases add still backfill on a database that already ran Phase 1's backfill. A backfill pass that finds nothing records no batch.
5. **Exclusions.** The tracker is inert when `MISSION_DEMO_SCENARIO_DIR` is set and while the flag is off. Tasks and sessions labelled `tour-demo` never count (shared predicate in Phase 1). Phase 3 adds the tour-in-progress window.
6. **Read API and event.** `GET /api/achievements` (behind `requireFeature`) returns the achievements view: off-switch state, level, unlocks with time and source, ladder values, and undelivered batches. Every change emits one `ServerEvent` `{ type: "achievements", view, batch }` (`batch` is null when nothing new unlocked), handled in `src/web/useEventStream.ts` and held in `src/web/achievements/store.ts`. Tests and e2e specs that seed unlocks insert them with an `achievement_batches` row of status `celebrated`, so seeds satisfy the `batch_id` constraint and never appear as celebrations. A batch in the view carries its id, its keys (for a `back-on` batch, the keys of the batches merged into it), `levelReached` when the level rose, and its kind. Phase 3 adds `POST /api/achievements/tour` and a `tourActive` boolean in the view, and emits the event (with `batch` null) on every tour-window transition, because the window is memory only and no store write accompanies it; Phase 5 adds `POST /api/achievements/batches/:id/ack`, `POST /api/achievements/digest/ack` and an `awayDigestWaiting` boolean in the view. Every achievements route is registered in `src/server/routes.ts`, so the telemetry action test scans it.
7. **Settings keys.** `UiConfig.achievementsEnabled` (the off switch, default true) and `UiConfig.achievementsChime` (default true). Phase 1 adds them classified `operational`, with a disposition for each in the `ui` map of `test/session-settings-inventory.test.ts` naming Phase 4 as the owner's arrival, and owns the daemon's off behaviour. Phase 4 reclassifies both as `setting`, removes those dispositions, and adds the Settings > Achievements category, the controls, the owner descriptors, the inventory rows and the onboarding contract in one change.
8. **Telemetry.** Every achievements route is listed in `ACTION_EXCLUSIONS` (`src/shared/telemetry-sources/action-exclusions.ts`). No telemetry catalog entry names achievements, and no achievements surface causes an experience ingress call: Phase 4 exempts the `#/achievements` route, the Settings > Achievements category and the palette's Achievements row from `featureVisit` and `featureAction`.
9. **Agents.** `test/achievements-agent-invisibility.test.ts` (Phase 1) fails if achievements appear in any prompt, standing instruction, MCP tool or skill. It allows the `mission_settings` listing to name the flag and the achievements setting rows: the off switch, the chime, and the glyph's title-bar visibility row that every `OPTIONAL_ITEMS` entry publishes (Phase 4). Every later phase keeps it passing.
10. **UI names.** The ✦ glyph is the `OPTIONAL_ITEMS` id `achievements` (persisted, never renamed). The route is `{ page: "achievements", item?: string }` serialised as `#/achievements` and `#/achievements?item=<key>`. Phase 4 owns both; Phase 5 links to them.
11. **Chime.** Phase 4 adds the `achievement` and `achievement-level` kinds to `src/web/lib/chime.ts` for the Settings "Hear it" button; Phase 5 plays them.
12. **Away digest.** Phase 5 adds an `achievement` `AlertKind` and a structured digest line; nothing earlier writes to the Away buffer.

## Verification across the plan

Each phase runs its focused tests, `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `npm run build` with `npm run smoke` where it changes runtime code. Phases 3, 4 and 5 run `npm run test:e2e` for their specs, and Phase 4 re-runs `e2e/specs/topbar-one-row.spec.ts`. After Phase 5, the whole feature is checked end to end with the flag on and off in all five skins.

## Phase-to-task map

Scheduled on 2026-12-06 after the operator approved revision 2. Every task is a ship task with agent `claude`, model `claude-opus-5-5`, effort High, backlog autopilot enabled and the label `achievements`, and depends on this planning session (task "Achievements phased plan") as well as the phase prerequisites below.

| Phase | Task title | Task id | Direct phase prerequisites |
| --- | --- | --- | --- |
| 1 | Achievements - Phase 1: Core | `0cd894ce-a69a-4d3a-a1c6-6004ff2c4c89` | none |
| 2 | Achievements - Phase 2: Record-backed sources | `3eb18cd2-75eb-4ae3-ad0e-fad62c7f9214` | Phase 1 |
| 3 | Achievements - Phase 3: Live signals | `3302b591-0e0e-40a1-ba3c-fdf8033c8ec8` | Phase 1 |
| 4 | Achievements - Phase 4: Page, glyph and settings | `9e2da3d2-856e-467e-88db-5be50227fe68` | Phase 1 |
| 5 | Achievements - Phase 5: Celebrations | `38c82889-0d9a-472d-9ad5-f47edaecb4a9` | Phases 2, 3 and 4 |

## Cross-phase audit

Audited after each phase was written and again over the full set: every `plan.md` requirement and decision is owned by exactly one phase (catalogue, rules, demo exclusion, backfill and batches: 1; record-backed sources: 2; live sources and the tour window: 3; page, settings, glyph, palette, skins, telemetry exemptions: 4; celebrations, voice and tour holds, Away lines: 5); every consumer follows its prerequisite; Phases 2, 3 and 4 share no new file and can merge in any order. An independent review of the full set found 14 blockers and 17 minor issues (batch storage, settings ownership, per-source backfill, telemetry on page visits, built-in workflows, spec expectations, stale copy, tour holds); all were fixed in these files. A re-check found six more (inventory dispositions, the operator-actor predicate moving to Phase 1 so concurrent Phases 2 and 3 share it, the tour window's scope and `tourActive`, `digest` batches after a restart, and two stale references), which were fixed before the approval save. The completion review of revision 3 found that Phase 5 left a `backfill` or `back-on` batch created during Away mode `pending`, so it was celebrated after return, and returned leftover `digest` batches to `pending` after a restart; both broke `plan.md`'s rule that no celebration follows Away mode. Phase 5 now routes every batch kind created while away to the digest, and never returns a `digest` batch to `pending`. The review of revision 4 then found that marking a leftover `digest` batch `digest-claimed` after a restart dropped its lines unseen. In revision 5 a batch becomes `digest-claimed` only when a digest carrying its lines is handed to a dashboard: after a restart the watcher rebuilds the lines from the store, and the dashboard claims a waiting digest on load (`awayDigestWaiting` in the achievements view), not only on a return it observed. Review of pull request #2029 then found three more gaps, fixed in revision 6. First, tour-window transitions were never pushed to dashboards, so Phase 3 now emits the event on each one. Second, a digest read cleared the lines before the dashboard had them, so Phase 5 now rebuilds the achievement lines from the store on every read and claims them only on the dashboard's receipt. Third, the phases depended on a git-ignored mockup; `plan.md`, the UI plan and the #2025 screenshots are now named as the committed fallback. CodeRabbit's re-review then noted that one tour finishing would close the window while another dashboard's tour was still running. In revision 7, Phase 3 tracks each tour run by `runId` and closes the window only when the last run leaves.
