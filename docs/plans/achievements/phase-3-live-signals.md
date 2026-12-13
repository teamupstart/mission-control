# Achievements Phase 3: Live signals

Read first: `docs/plans/achievements/plan.md`, `docs/plans/achievements/phased-plan.md` and `docs/plans/achievements/phase-1-core.md`.

## Outcome

The live-only achievements unlock from the day achievements are on. These are Tour guide, Three at once, Ten at once, Command deck, Shelved for later, Unstuck, Call sign, Line by line, Second opinion, Away and back, Equipped, Lesson learned, the autopilot half of Standing orders, and the CI and Inspector craft: Clean bill, Green first time, Back to green and Not a nit. Hands-on achievements stop counting while a guided tour is in progress. Level 3 (Ten at once) and level 4 (Command deck) become reachable.

## Entry criteria

Phase 1 has merged. Direct prerequisite: Phase 1.

## Scope

All sources go in `src/server/achievements/sources/live.ts`. The changes outside it:

- **Tour signal.** `POST /api/achievements/tour` with `{ tourId, runId, state: "started" | "finished" | "exited" }`, where `runId` is a random id the browser creates each time a tour opens, so two dashboards running tours (even the same tour) are told apart, behind the flag and listed in `ACTION_EXCLUSIONS`, called from `src/web/App.tsx`. `finishTour` handles both Exit and the last step today, so it gains a parameter saying which. "Finished" unlocks Tour guide.
- **Tour window.** The daemon holds the set of active tour runs in memory, keyed by `runId`. `started` adds or refreshes a run; `finished` or `exited` removes that run only; a run with no signal for 10 minutes expires on its own. The tour window is open while at least one run is active and closes only when the last one leaves, so a tour finishing in one dashboard never closes the window while another dashboard's tour is still running. While a tour is active, the browser re-sends `started` every 2 minutes and again after the event stream reconnects, so a daemon restart mid-tour reopens the window within one interval. The window is daemon-wide: a tour in one dashboard window also stops hands-on unlocks from another, which `docs/achievements.md` states. While it is open, `tracker.unlock` drops every key whose catalogue entry is hands-on (the Phase 1 `handsOn` field); Tour guide passes. Because the drop is in the tracker, Phase 2's live hooks are covered without edits there. This is what `plan.md` means by actions taken inside a tour: the tour's own `tour-demo` work never counts (Phase 1), and no hands-on achievement unlocks while the window is open. Ladders and outcome achievements still count, including a real question answered meanwhile, because the operator's real work was not done inside the tour. The view's `tourActive` reports the window (contract 6), so every dashboard window can hold celebrations. The window is memory only and its transitions write nothing to the store, so the daemon emits the `achievements` event itself (with the current view and `batch` null) whenever `tourActive` changes: when the first run starts, and when the last run leaves on `finished`, on `exited` or by its 10-minute expiry. A run joining or leaving while another run keeps the window open, and a repeated `started` that only refreshes a run, change nothing and emit nothing. Without this, a celebration held during the tour would stay held after it ends, and other windows would never learn a tour started. The window is live only; a later backfill cannot tell that a past record was made during a tour.
- **Per-PR observations.** A new table `achievement_pr_observations` in `migrate()` with the next schema version: PR URL, first observed head SHA, CI outcome of that head, whether CI ever failed, first Inspector review outcome, Inspector comment count, merged. Written by the achievements store only.

**Non-goals:** UI (Phases 4 and 5), record-backed sources (Phase 2), and any actor field outside the achievements module.

## Signals

| Achievement | Signal and hook point |
| --- | --- |
| Three at once, Ten at once | Fold `session_upsert` events from `registry.subscribe` (`src/server/registry.ts`) into the set of sessions in state `working`, excluding `tour-demo` sessions; unlock at 3 and 10 at the same moment. Any dispatcher counts. No minimum duration: the registry's simultaneous state is the moment. |
| Command deck | At a moment when 10 or more sessions are working: a live session holds an approved control grant (`src/server/session-control.ts`) and a resident session is running. Re-evaluate on session changes and on grant changes; the resident need not be a custom one. |
| Shelved for later | A dispatch of a task created into the backlog by an earlier request (`dispatched_at` set in `src/server/dispatcher.ts`), not create-and-dispatch. Any dispatcher. |
| Unstuck | Any operator action on a Stuck row in the inbox (the attention routes that snooze, remind later or dismiss it). |
| Call sign | An explicit call sign set through a dashboard or voice route. Exclude the automatic allocation at dispatch, any `/mcp/*` caller, and any request carrying Foreman's declared operation context (`resolveOperationContext`). |
| Line by line | A file comment thread sent with `author='human'`. |
| Second opinion | The operator sends a Foreman-drafted answer (`foreman_episodes` with `sent_by` the operator, through the route that sends Foreman's draft). |
| Away and back | The dashboard claims the Away digest after the operator returns (`/api/away/digest` and its claim path in `src/server/routes.ts`). |
| Equipped | A skill changes from off to on in the skills settings. |
| Lesson learned | The operator approves at least one memory a retro proposed: the retro's proposal review (`src/server/retro.ts`) answered by the operator (Phase 1's `isAchievementOperator`) with at least one memory approved. If the existing answer cannot be told apart from a decline, add that distinction where the retro's decision is recorded. |
| Standing orders, autopilot path | When Foreman's backlog autopilot dispatches a task, the dispatch route sees Foreman's declared operation headers (`resolveOperationContext`, `src/shared/telemetry-ingress.ts`; Foreman sends them from `src/server/foreman/client.ts`) and the task's autopilot opt-in. It records `autopilot-dispatch:<taskId>` in `achievement_meta` (never shown in the view); when that task's PR merges, Standing orders unlocks. |
| Green first time, Back to green | Observe each PR's head SHA and rolled-up checks where the daemon polls PRs (`src/server/pr.ts`, `rollUpChecks` in `src/server/github/check-rollup.ts`). Only PRs created after `first_enabled_at` count, judged by the PR's creation time, not the first poll. |
| Clean bill, Not a nit | Where the Inspector completes a review (`src/server/inspector/worker.ts`): Clean bill when the first review passes clean; Not a nit when a review completes and the PR has no Inspector comments at all. Only PRs created after `first_enabled_at` count. |

## Implementation steps

1. Write the table and its store functions, then the sources above, each with focused tests before wiring the hook.
2. Add the tour route and window, then the `App.tsx` calls (`started` where a tour opens; `finished` or `exited` from `finishTour`).
3. Wire each hook through the Phase 1 tracker API. Keep `src/server/foreman/` free of SQLite: the daemon records the autopilot marker, not the worker.
4. Add a "Live achievements" section to `docs/achievements.md`, covering what counts as "at the same moment", the tour window, and that CI and Inspector craft count only PRs created after enable.

## Data and compatibility

- One new table, never pruned, written only by the achievements store.
- One schema version bump; take the next free number at implementation time, because Phase 1 or unrelated work may have used one.
- The tour runs are memory only; a restart clears them, so a stuck run cannot block unlocks for long, and each browser's periodic `started` re-registers its own run.
- The autopilot marker lives in `achievement_meta`.

## Tests and verification

- `test/achievements-live-signals.test.ts`:
  - Concurrency fold: 2 then 3 working; 10 working with and without a grant and a resident.
  - `tour-demo` sessions are excluded.
  - Shelved versus create-and-dispatch; Call sign set versus allocated, an MCP caller and a Foreman-declared request.
  - The tour window drops hands-on keys, keeps a real task's outcome, reopens on a repeated `started`, and closes after its timeout.
  - Two runs: run A and run B start; A finishes; the window stays open and hands-on keys are still dropped; B exits (or expires) and only then does the window close. The same holds for two runs of the same `tourId`.
  - The `achievements` event is emitted with `tourActive` true when the first run starts and false when the last run leaves on `finished`, on `exited` and on expiry (mock timers), and not on a repeated `started` or when one of two runs leaves.
  - The autopilot marker leads to Standing orders.
  - PR observations for passed, failed-then-passed and late-seen PRs.
  - Inspector clean first review and zero comments.
- `e2e/specs/achievements-tour-guide.spec.ts`, with the flag on and fake agents:
  - Finish a navigation-only tour; `GET /api/achievements` lists `tour-guide`.
  - Exit a tour; it does not.
  - While a tour is open, a second page sees `tourActive` true through the event stream, and false after the tour finishes, with no reload.
- Re-run the Phase 1 tests and agent-invisibility test.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and `npm run test:e2e` for the new spec.

## Merge and exit criteria

All of the above pass. The new route is excluded from telemetry. With three working sessions in a dev daemon, the API reports Three at once.

## Downstream handoff

The tour signal, the tour window and the observations table are this phase's. Phase 5 starts after this phase because it also edits the tracker's unlock path; it keeps the tour window in front of its Away routing.

## Cross-phase audit

- Runs concurrently with Phases 2 and 4. It edits `live.ts`, the tracker's unlock filter (the tour window) and its own hook sites.
- It shares `src/server/routes.ts` and `src/web/App.tsx` with Phase 4 at different places; resolve any rebase conflict without changing either phase's behaviour.
- It relies on Phase 1's `handsOn` catalogue field, `isAchievementOperator` and `achievement_meta` table, never on Phase 2's code.
