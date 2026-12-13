# Phase 3: run adoption

Part of [`phased-plan.md`](phased-plan.md). Source: [`plan.md`](plan.md) sections 6, 8 and 9.

## Outcome

When the operator edits the intent or accepts a card while a workflow run is in progress, the
run's next round is judged against the new intent and every judge runs again. A change applied
without a click leaves the run as it was and shows **Apply to this run**. The Runs page shows
which intent version each round was judged against.

## Entry criteria and dependencies

Phase 2 merged. Uses contracts C2, C3 and C6 to C11.

## Scope

- Table `workflow_run_intent_adoptions` (C5).
- Reading a run's intent through the newest adoption.
- The adoption writer inside the intent change, and the adopt route with its `mctl` door.
- Criteria compaction per adoption, the pass reuse floor, and the parked-run check.
- Run banners and **Apply to this run** in the Intent tab; the Runs page Intent tab.
- The contract section "A run reviews the intent it froze".

## Non-goals

Changing how a run is created or how a round starts. Editing acceptance criteria. Adoption for
a finished run or a run created before intent freezing. Any Foreman worker change.

## Repository findings

- `readRunIntent(id, intentJson, criteriaJson)` in `src/server/workflows/store.ts` is a pure
  parser reached through `parseWorkflowRunRow`, which has no database handle. It answers
  `frozen`, `never_frozen` or `unreadable`, and rejects an intent paired with criteria of
  another fingerprint.
- `workflow_runs.intent_json` is written only at creation. `freezeRunCriteria` stores criteria
  with a compare-and-set on a null column, and `freezeRunCriterionFulfillment` is its one
  rewrite. All durable JSON goes through `durableRunJson`.
- `freezeWorkflowRunIntent` (`src/server/workflows/intent-fingerprint.ts`) is the only snapshot
  constructor. Its fingerprint covers the goals and decisions, so equal text gives an equal
  fingerprint (finding F9).
- `readWorkflowIntentSnapshot` (`src/server/workflows/context.ts`) reads the live Goal and its
  steering through the registry. `WorkflowManager.freezeRunIntent` adds
  `decisionOrderAtFreeze`, which operator-answer cutoffs use together with `frozenAt`.
- `captureAndActivate` in `src/server/workflows/manager.ts` takes the round's intent from the
  run row, claims criteria compaction through `runCriteriaClaims` keyed by run id, and reads
  criteria fresh afterwards.
- Reuse: `priorPassedJudge(runId, nodeId, beforeRound)` in the store, consulted by the gate in
  `src/server/workflows/engine.ts` (`skipPassedJudges`).
- `resumeParkedRun` withholds with `repository_unchanged` unless `reviewUpdatedDecisions`.
- Live runs of a conversation: `activeBindingsForNote(noteKey)` then `activeRunForBinding`.
  Terminal statuses are `WORKFLOW_RUN_TERMINAL_STATUSES` in `src/shared/workflow.ts`.
- `POST /api/workflow-runs/:id/record-decision` in `src/server/routes.ts` is the route
  template. `IntentPane` and the run's Intent tab are in `src/web/workflows/WorkflowRuns.tsx`.
- New run side tables are created in `migrate()` with a cascading reference to
  `workflow_runs(id)`.

## Implementation steps

1. **Schema.** `workflow_run_intent_adoptions`: `run_id` (cascading reference), `sequence`,
   `intent_json`, `criteria_json` (null until compacted), `objective_version`, `change_id`,
   `actor`, `surface`, `after_round`, `created_at`; primary key `(run_id, sequence)`. One
   schema version (C10).
2. **Read path.** Every query that feeds `parseWorkflowRunRow` also selects the newest
   adoption's intent, criteria, sequence, version and `after_round`. When an adoption exists,
   `parseWorkflowRunRow` gives `readRunIntent` the adopted pair instead of the creation pair.
   The run gains `intentAdoption` (sequence, version, `after_round`) or null. A run with no
   adoption parses exactly as today.
3. **Store writes.** `adoptRunIntent(runId, input, now)`: refuses a terminal run and a run
   whose intent state is not `frozen`; takes the next sequence; sets `after_round` to the
   run's latest round; writes through `durableRunJson`; appends an `intent_adopted` event. It
   opens no transaction when one is open. `freezeRunCriteria` and
   `freezeRunCriterionFulfillment` target the newest adoption's row when there is one, with
   the same compare-and-set.
4. **Reuse floor.** `priorPassedJudge` ignores every round at or before the newest adoption's
   `after_round`. A round in progress at adoption finishes against the intent it captured and
   earns no reusable pass.
5. **Snapshot from the next Goal.** Give `readWorkflowIntentSnapshot` an optional override
   carrying the Goal about to be written and the steering notes being written with it. Build
   adoption snapshots the way `freezeRunIntent` does, including `decisionOrderAtFreeze`.
6. **The adoption writer (C3).** Add `Registry.setIntentAdoptionWriter`. `prepareIntentChange`
   calls it for a clicked change that alters the text and runs its result inside `persist()`.
   The manager registers a writer that, for each open, frozen run of the conversation, builds
   the snapshot before the transaction and returns the inserts. A run whose conversation
   cannot be read is skipped and stays behind. A failed insert rolls the intent change back.
7. **Apply.** `WorkflowManager.adoptIntent(runId, expectedObjectiveVersion, by)`: 404 for an
   unknown run; 409 for a terminal or never-frozen run, a run that is not behind, a version
   that is not the Goal's, or a conversation that cannot be read. It writes one adoption whose
   `change_id` is the conversation's newest text-changing log row. The log row itself is not
   altered. Routes: `POST /api/workflow-runs/:id/adopt-intent` with
   `{ expectedObjectiveVersion, intentClick }` (operator, C9, behind the flag) and
   `POST /dispatch/tasks/:taskId/adopt-intent`, which applies to each live run of the task's
   conversation that is behind.
8. **Rounds.** Key `runCriteriaClaims` by run id and adoption sequence. Stamp each round's
   submission context with the adoption sequence and intent version it was judged against. In
   `resumeParkedRun`, an adoption newer than the last judged round counts like
   `reviewUpdatedDecisions` for the `repository_unchanged` check only.
9. **Read.** `GET /api/sessions/:id/intent` gains `runs`: for each live run its id, workflow
   name, status, the intent version it is reviewing, whether it is behind, whether Apply is
   available, and the decisions on record in its snapshot (C6). A run is behind when its
   version is lower than the Goal's.
10. **Dashboard.** `IntentView.tsx`: a banner per live run with its version and **Apply to
    this run** when it is behind, and the decisions on record, read-only. In
    `src/web/workflows/WorkflowRuns.tsx`: the version beside each round, the list of adoptions, and **Apply to
    this run** beside the existing decision control.
11. **Docs.** `docs/workflows.md`, `docs/headless-mode.md` (the door) and the section "A run reviews the intent it froze" in
    `docs/agent-guides/change-contracts.md`, rewritten as `plan.md` states it.

## Data and compatibility

- One schema version, one table. Runs without adoptions are unaffected. Adoption rows are not
  deleted or reordered. The later writes to a row are its criteria and the existing
  fulfilment rewrite of them, nothing else.
- The creation columns on `workflow_runs` stay write-once.
- With the flag off the adoption writer writes nothing and the adopt routes answer the
  disabled-feature 404. Adoptions already written stay in force for their runs.

## Tests and verification

- `test/`: extend `test/workflow-run-intent-snapshot.test.ts` (adoption read, mixed halves
  rejected, terminal and never-frozen refused, criteria stored once per adoption,
  `duplicatePublicationProof` reads the adopted intent); `test/workflow-engine.test.ts` (no
  reuse at or before `after_round`, reuse again in later rounds); a writer test (a clicked
  change writes the Goal, the log row and the adoption together, a forced insert failure
  leaves none, an unclicked change writes no adoption); the adopt route's answers and its `/dispatch` door; the flag off (no adoption written, the
  routes disabled, existing adoptions still read); a revert writing an adoption; a confirmed
  relayed amendment writing none; the parked run check; `test/workflow-runs-model.test.ts` and `test/workflow-runs-render.test.ts`; the
  chores in C10.
- `e2e/specs/intent-run-adoption.spec.ts`: a bound workflow with fake judges
  (`e2e/specs/workflow-judge-passes.spec.ts` shows the fixtures). Round 1 leaves one judge
  passed and one failed. The operator edits the intent; the Runs page lists the adoption; in
  the next round every judge runs and none is marked **Not re-run**. Then an unclicked change:
  the banner says the run is behind, **Apply to this run** adopts it.
- `e2e/specs/workflow-duplicate-publication-recovery.spec.ts` and
  `e2e/specs/workflow-operator-decision.spec.ts` still pass.
- Commands as in phase 1.

## Merge and exit criteria

- Target 5 of `plan.md` holds.
- A run with no adoption behaves exactly as before this phase.
- The contract section matches the code.

## Downstream handoff

Nothing later depends on this phase. Phase 4's accepted Foreman card is a clicked change, so
it reaches a live run through the writer here with no code in phase 4.

## Cross-phase audit record

- 2026-12-10, first draft. Against phase 1: C3 added to the index so phase 1's `persist()` has
  exactly one extension point, and phase 1's handoff forbids others.
- 2026-12-10, against `plan.md`: section 6 revised for the snapshot built from the Goal about
  to be written, the skipped run, and the parked-run check.
- 2026-12-10, final audit: "decisions on record" in section 8 is delivered here, because it is
  read from a run's snapshot. The index's ownership table says so.
- 2026-12-10, after the independent review: the `mctl` door is spelled `adopt-intent` like the
  operator route, the criteria writes are stated exactly, and flag-off, revert and door tests
  were added.
