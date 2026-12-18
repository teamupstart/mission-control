# Phase 5: Headless parity

## Outcome

The headless pane's Needs you list and its workflow fixes match the dashboard card. The same
runs appear, for the same reasons, with the same moves, including Cancel and open PR. Every fix
run from the pane is attributed as `surface: "headless"`.

## Entry criteria

Phase 2 has merged. Phase 5 can run concurrently with Phases 3 and 4.

## Scope

- `src/server/home-dispatch/fix-offer.ts`, `fixes.ts` and `inbox.ts`.
- `src/shared/home-dispatch-inbox.ts` and `src/shared/home-dispatch.ts`.
- The pane's fix rendering in `src/modv2/hooks/workflow-fix.ts`,
  `src/modv2/hooks/workflow-fix-tool.ts` and `src/modv2/hooks/inbox-model.ts`.

**Non-goals:** dashboard Inbox files, notifier, alerts.

## Repository findings

- **`fixesFor`** (`fix-offer.ts`) applies only to `blocked` runs under `headless-mode`, using
  `recoveryChoicesFor`.
- **`workflowFixHandler`** (`fixes.ts`):
  - finds a choice by `fixId`;
  - refuses dashboard-only choices;
  - runs `/api/workflow-runs/${runId}/${action}` in process;
  - records `headless_fix_run`.
- **`inbox.ts`** skips runs whose `sessionId` is null. That matches the verdict's gone-session
  rule.
- **`home-dispatch-inbox.ts`** marks a task `blocked` from `workflowRunWaitsOnOperator`. Since
  Phase 1, that already reads the verdict.

## Implementation steps

1. **`fixesFor`** lists `workflowAttentionMoves(detail, facts)` for any run with `attention`.
   That covers owed, stall and failed runs, not only blocked ones. Each fix keeps its label,
   order and `input`. A move with an `evidence-packet` input is listed with the reason that the
   pane cannot compose a packet, and cannot be run there.
2. **`workflowFixHandler`** accepts the new ids:
   - `cancel-and-publish`, which calls the Phase 2 route;
   - `skip-judge`, which calls `set-nodes-disabled`;
   - delivery resolve;
   - readiness retry and override;
   - `run-again`.

   A grant still takes a count within the offered range. Keep the existing refusal codes.
3. **Attribution.** While the flag is on, record Phase 2's
   `recordRecoveryMove(..., {surface: "headless"})` in place of the `headless_fix_run` write.
   With it off, keep writing `headless_fix_run`. Keep reading old `headless_fix_run` events in
   the timeline.
4. **Pane.**
   - Render the new fix kinds and the Cancel and open PR, or Cancel run, label.
   - Show a stall's cause with its elapsed time, formatted from `attention.since`.
   - The pane draws from the daemon's list and computes nothing itself.
5. **Docs.** In `docs/headless-mode.md`, update "Running a workflow fix" with the new fix ids
   and refusals. In `docs/workflows.md`, update "Recovery from a headless client".

## Tests and verification

- **Unit:**
  - `fixesFor` against owed, stall, failed and blocked runs, matching
    `workflowAttentionMoves`;
  - the handler for each new id, with refusals;
  - attribution with `surface: "headless"`;
  - `src/modv2/engine-tests/workflow-fix.test.ts` and `inbox.test.ts` for the new kinds.
- **E2E:** extend `e2e/specs/headless-workflow-fixes-pane.spec.ts` so that a stalled or owed run
  lists its fixes and Cancel and open PR runs from the pane.
- Commands: the focused unit files, the modv2 engine tests, `npm run build`, the spec,
  typecheck, lint and konsistent.

## Exit criteria

The headless list and the dashboard card show the same runs and the same moves for the same
fixture state. Every pane fix records `recovery_move`.

## Downstream handoff

None. The pane stays a reader of Phase 1's verdict and Phase 2's builder.

## Cross-phase audit

- It consumes Phase 2's move shape and route unchanged.
- Revision 3: attribution is gated on the flag, and the stall's elapsed time is formatted from
  `since`.
- It edits `docs/workflows.md` only in "Recovery from a headless client", separate from Phase
  2's sections, so it merges in either order with Phases 3 and 4.
