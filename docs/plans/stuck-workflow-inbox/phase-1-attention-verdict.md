# Phase 1: Attention verdict and projector

## Outcome

The daemon decides, once and for every surface, whether a workflow run needs a person. It
stamps that verdict on `WorkflowRunSummary.attention` and republishes the run when the verdict
changes. `workflowRunWaitsOnOperator` becomes the verdict's boolean. It adds no new control.
The Line strip and headless Needs you counts change while the flag is on, and an E2E spec covers
the strip.

## Entry criteria

The planning session's PR has merged (it publishes these files). No phase dependency.

## Scope

- **The flag.** A preview flag, `workflow-inbox-cards`, in `src/shared/feature-flag-registry.ts`
  (follow `docs/feature-flags.md`).
- **The verdict module.** `src/shared/workflow-attention.ts`, with the `WorkflowAttention` type,
  the pure `workflowRunAttention(summary, ctx)` and the `stopKey` builder.
- **Summary fields.** `bindingState`, `attention` and `wakeAt` (the scheduled wake time) on
  `WorkflowRunSummary`. They are built in `runSummaryFromRow` (`src/server/workflows/store.ts`).
- **The projector.** `WorkflowAttentionProjector` in `src/server/workflows/attention-projector.ts`,
  wired into `publishRun`, the manager's `session_upsert` subscription and the 15-second
  maintenance tick.
- **The predicate.** `workflowRunWaitsOnOperator` and `workflowRunAttentionSplit` change in
  `src/shared/workflow.ts`.
- **The setting owner.** The setting owner for `inbox.workflowRuns.stallMinutes` (default 15,
  range 5 to 240) is declared in `src/server/session-settings-owners.ts`, with the schema and
  default in `src/shared/protocol.ts`. Operator-only write, session read. The dashboard control
  ships in Phase 3.

**Non-goals:** moves, routes, the Inbox row, notifier changes, alerts, headless fixes.

## Repository findings

- `WorkflowRunSummary` is in `src/shared/workflow.ts`. It carries `sessionId`, `noteKey`,
  `status`, `phase`, `round`, `actionWait`, `resumptionPolicy`, `deliveryMode` and
  `updatedAt`. `binding_state` is selected by `WORKFLOW_RUN_SUMMARY_SELECT` and not yet read.
- `publishRun` (`manager.ts`) calls `store.runSummary`, then `registry.upsertWorkflowRun`, then
  `recoveryNotifier.consider`. The SSE snapshot carries `workflowRuns`.
- `workflowPreparationRecovery({status, phase, gateState})` (`src/shared/workflow-lifecycle.ts`)
  says whether automatic recovery is pending. The self-healing phases are listed in
  `WORKFLOW_RESUMPTION_RULES`.
- The session clock is `Session.lastActivity`, held in memory only.

## Implementation steps

1. **Add the flag** with its registry entry and docs row.
2. **Write `workflow-attention.ts`** with `need: "hard" | "owed" | "failed" | "stall"`, and
   `stopKey`, `since` and `cause`. For a stall, `since` is when the stall clock started. `cause`
   is fixed for the stop and never contains a duration: it reuses `blockedPhaseClause`, or a
   stall sentence such as "waiting for the pull request". Clients render the elapsed time ("for
   22 minutes") from `since`. The rules come from the source plan's Design section 1. In order:
   1. **Null** when the session is gone: the binding is not active, the session is missing or
      exited, the `noteKey` does not match, or the phase is `session_disappeared` or
      `conversation_changed`.
   2. **Null** while automatic recovery is pending.
   3. **Hard** for `blocked`.
   4. **Owed** for today's operator arms.
   5. **Failed** for `failed` while the session is live.
   6. **Stall** for any other open status, once
      `now - max(updatedAt, lastActivity, wakeAt) > threshold`. Null while the session is
      `working`.
3. **Set the stop keys.** A blocked run's `stopKey` is `recoveryChoicesFor(detail).key` when
   choices exist, and `recoveryKey(runId, phase, round)` otherwise. Compute it on the server,
   where the detail is available. A stall uses `${runId}:stall:${status}:${phase}:${round}`.
   Owed and failed runs use `${runId}:${need}:${phase}:${round}`.
4. **Fill `wakeAt`** for scheduled waits: the Local Inspector `retry_wait` deadline,
   `inspector_review_backoff` and the evidence-mapping retry delays (P4).
5. **Build the projector.** It keeps the last stamped facts per run. On evaluation, it calls
   `workflowRunAttention` with the threshold from the setting. When a stamped fact differs
   (`need`, `stopKey`, `since` or `cause`), it calls `registry.upsertWorkflowRun` with the
   stamped summary. Nothing it stamps changes with time alone, so a stalled run is not
   republished on every tick. Keep the comparison in one place, because Phase 2 adds
   `publishable` to it. It evaluates only
   open and failed runs, from metadata first, and reads the detail only for a blocked run that
   needs a `stopKey`, as the recovery notifier does today. With the flag off, it does nothing
   and stamps nothing.

   Add a daemon environment seam, `MISSION_WORKFLOW_STALL_MS`, that overrides the setting's
   threshold. It follows the existing `MISSION_*_MS` tuning variables, such as
   `MISSION_WORKFLOW_SWEEP_MS`, so E2E specs can reach a stall in seconds. It is not an
   operator setting.
6. **Change the predicate.** `workflowRunWaitsOnOperator` returns `run.attention != null` when
   `attention` is defined, and the current rule otherwise. In `workflowRunAttentionSplit`,
   `needsYou` counts runs with attention, and `stalled` counts blocked runs with no attention.
7. **Update the docs.**
   - `docs/workflows.md`: the predicate and the verdict, plus a short "Workflow attention
     (preview)" subsection.
   - `docs/feature-flags.md`.
   - `docs/session-settings-inventory.md`: the new setting.

## Compatibility

- Every new summary field is optional.
- An older dashboard ignores `attention`. A newer dashboard against an older daemon falls back
  to the current rule.
- No migration: the verdict is never persisted.

## Tests and verification

- `test/workflow-attention.test.ts`: a table over the source plan's inventory rows, covering
  every class:
  - null for a gone session, for `conversation_changed` and for pending recovery;
  - the stall clock resetting on `lastActivity` and while `working`;
  - `wakeAt`;
  - `stopKey` equal to `recoveryChoicesFor(...).key` for blocked runs.
- `test/workflow-attention-projector.test.ts`:
  - it republishes only on change, and not on later ticks of the same stall;
  - the tick crosses the threshold exactly once;
  - a `session_upsert` to `working` clears a stall;
  - with the flag off, nothing is stamped.
- Update the existing predicate and split tests, and the line-summary tests, for the flag-on
  behaviour.
- **E2E**, `e2e/specs/workflow-attention-line-strip.spec.ts`, with the flag on and a blocked run
  seeded through `e2e/fixtures/round-limited-run.ts`, spending no tokens:
  - the Line strip counts the run under Needs you;
  - after its session ends, the strip counts it as stalled instead;
  - with the flag off, the counts match today's rule.
- Commands:
  - `node --test --import ./test/setup-state.mjs --import tsx` on the new and changed test
    files;
  - `npm run build`, then `npx playwright test e2e/specs/workflow-attention-line-strip.spec.ts`;
  - `npm run typecheck`, `npm run lint`, `npm run konsistent`.

## Exit criteria

- With the flag on, a blocked, owed, failed or stalled run's summary carries `attention`. A run
  whose session is gone carries none.
- The predicate's consumers read the verdict.
- With the flag off, behaviour is unchanged. The summary carries no `attention`. The only
  additions are the optional `bindingState` and `wakeAt` fields, which nothing reads while the
  flag is off.

## Downstream handoff

Later phases rely on these and must not change them:

- the `WorkflowAttention` shape;
- the `stopKey` formats;
- `bindingState`, `wakeAt` and `attention` on the summary;
- the projector's public method `evaluate(runId)` and its tick hook;
- the `MISSION_WORKFLOW_STALL_MS` seam.

Phase 2 adds `publishable` through the projector, and to its change comparison, so it extends
the projector without replacing it.

## Cross-phase audit

- Checked against Phases 2 to 5. The `stopKey` blocked format is the recovery offer key that
  Phase 4's notifier withdrawal and Phase 3's dismissals both use.
- The setting owner lives here because the projector reads it. Phase 3 owns its control.
- Revision 3, after review of the planning PR:
  - the verdict drops `stalledFor` and keeps a duration-free `cause`;
  - the republish rule names its stamped facts, and Phase 2 extends it with `publishable`;
  - the flag-off promise is restated as no change in behaviour, listing the always-present
    fields;
  - a Line strip E2E spec is added.
