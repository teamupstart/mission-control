# Phase 1: Root fixes for silently unstarted bound workflows (R1, R3)

Part of [phased-plan.md](phased-plan.md). Source: [plan.md](plan.md), sections 2.2 and 5.1.

## 1. Outcome

Two of the silent causes stop happening, with no flag:

- **Cause 2:** a chat (or resident) task bound to a Foreman Complete workflow from the console
  bind chip is no longer retired as "the linked chat task has no explicit Workflow". Its
  completion is judged by the diff check, and its workflow starts like any other.
- **Cause 3:** a session whose hooks went quiet for 30 minutes, or every session after a daemon
  restart, is still picked up by the prompted completion pass. This applies when the passive
  transcript poller has positively observed it idle.

## 2. Entry criteria and dependencies

The planning pull request that adds `docs/plans/foreman-unstarted-workflow-safety-net/` has
merged. There are no implementation prerequisites.

## 3. Scope and non-goals

In scope:
- R1 in `src/server/foreman/wrapup-eligibility.ts` and every caller of `automaticWrapupBlock`.
- R3 in `src/server/foreman/prompted-wrapup.ts` (step 6) and
  `src/server/foreman/queue-machine.ts` (`promptedWantsATick`).
- `docs/foreman.md`.

Non-goals:
- Any notice, countdown, inbox row, auto-submit, flag or setting. Those belong to Phases 2
  and 3.
- R2 (artifact-only retire) belongs to Phase 2.
- Do not loosen the review-artifact, scout or operator-hold safeguards.
- Do not change drain-trigger (`decideQueueTick`) freshness semantics beyond what the shared
  eligibility input requires.

## 4. Repository findings and inherited contracts

- `automaticWrapupBlock(input)` (`wrapup-eligibility.ts:390`) reads `workflowId` for the
  `human_ended` rule on kinds in `KIND_REQUIRES_EXPLICIT_WORKFLOW` (chat and resident). It has
  four callers:
  - `promptedWrapupBlock` in `prompted-wrapup.ts:67-80`, which is pure and runs before any
    evidence exists. It is also called again by the worker with the diff.
  - `queue-machine.ts:428-433` (drain).
  - `worker.ts:2079`.
  - `manager.ts:4821` (a proof check inside the workflow manager).
- No code path sets `task.workflowId` when a binding is attached from the chip. Bindings live
  in the workflow store (`store.activeBindingForNote(noteKey)`).
- `manager.planPublicationContext(sessionId)` (`manager.ts:2283-2321`) returns
  `{owner: "workflow", bindingId, workflowVersionId, triggerMode}` for any live session with an
  active binding. The worker already calls it through `client.planPublicationContext`
  (`worker.ts:1506`, `2517`).
- `registry.ts:4069-4096`: a fresh hook overlay sets `instrumented` and `stateConfirmed`.
  Without one, a passive transcript state newer than `OVERLAY_TTL_MS` sets `stateConfirmed`
  and `state`, but deliberately not `instrumented`.
- `prompted-wrapup.ts:248-258` documents why step 6 requires `instrumented`: without a recent
  signal there is no evidence the agent stopped. A fresh passive state is such evidence. It
  is an observed `idle` from the transcript, and the rebuild default is `working`, never
  `idle`.

## 5. Implementation steps

1. **Shared input (R1).**
   - Add `automaticBinding?: boolean` to `AutomaticWrapupInput`. Default it to `false` so
     every existing caller keeps today's result until it is wired.
   - In `completionIneligibility` / the `human_ended` branch, treat
     `workflowId !== null || automaticBinding === true` as "has an explicit Workflow".
   - Keep the reason text unchanged for the still-blocked case.
2. **Prompted decision.**
   - Add `automaticBinding: boolean` to `PromptedInput`.
   - Thread it through `promptedWrapupBlock` (both the pre-evidence call and the worker's
     with-diff call), so the two asks cannot disagree.
3. **Worker read.** In the worker's prompted path, before calling `decidePromptedWrapup`,
   resolve `automaticBinding`:
   - Only call `client.planPublicationContext(session.id)` when the task kind requires an
     explicit Workflow and `task.workflowId` is null. That keeps the extra read off every
     other session.
   - Set `automaticBinding` true only for `owner === "workflow"` with
     `triggerMode === "foreman_complete"`.
   - A failed or `unavailable` read means `false`. That is today's behaviour, and the session
     is retried next tick, because a retire happens only on a definite block. If the existing
     code consumes on block, hold instead for an unavailable read, matching the plan path at
     `worker.ts:2516-2522`.
4. **Other callers.**
   - `worker.ts:2079` and `queue-machine.ts:428-433` take the same resolved value where a
     session is in hand. Pass `false` where no binding can apply.
   - `manager.ts:4821` computes it directly from `this.store.activeBindingForNote(noteKey)`
     plus its `triggerMode`.
5. **R3, prompted step 6.**
   - Replace the `instrumented` requirement with "a fresh hook, or a confirmed passive
     state". The registry only sets `stateConfirmed` from a fresh overlay or a fresh passive
     state, so `session.instrumented || session.stateConfirmed` is the test.
   - Keep `settledIdle` immediately after.
   - Rewrite the step comment to give the reasoning in section 4. Keep the skip text "no
     recent signal from this session" for the remaining case.
6. **R3, selector.** Make the same change in `promptedWantsATick` (`queue-machine.ts:266`).
7. **Claim safety.** Confirm, without changing it, that `claimCompletion` re-checks
   `session.state !== "idle"` before reserving (`manager.ts:5404-5408`). A stale passive read
   then cannot start a run on a working session.
8. **Docs.** In `docs/foreman.md`:
   - A bound chat task now completes through its binding.
   - The prompted trigger accepts transcript-observed idle.

## 6. Compatibility

- There is no schema change.
- `automaticBinding` is optional and defaults to `false`.
- Sessions without hooks (`hooksSeen === false`) are still skipped at step 5.

## 7. Tests and verification

Run each file with `node --test --import ./test/setup-state.mjs --import tsx <file>`.

- `test/foreman-wrapup-eligibility.test.ts`: chat and resident with `workflowId: null` and
  `automaticBinding: true` are not blocked. With `automaticBinding: false` they still are.
  Ship, scout and review-artifact results do not change.
- `test/prompted-wrapup.test.ts`:
  - `instrumented: false`, `stateConfirmed: true`, idle and settled reaches `check`.
  - With `stateConfirmed: false` it still skips "no recent signal".
  - A chip-bound chat session with `automaticBinding: true` reaches `check`.
- `test/prompted-wrapup-worker-e2e.test.ts` (or the nearest worker integration test): a
  chip-bound chat completion claims its run.
- `test/queue-machine*.test.ts` covering `promptedWantsATick`: a passive-idle session is
  selected.
- Then run `npm run typecheck`, `npm run lint` and `npm run konsistent`. There is no UI
  change, so no Playwright spec.

## 8. Merge and exit criteria

- All named tests pass. CI is green.
- A chip-bound Foreman Complete chat task and a hook-lapsed idle session both reach the
  verifier.
- No other eligibility result changes.

## 9. Downstream handoff

- Later phases may rely on `AutomaticWrapupInput.automaticBinding`, and on the prompted
  trigger skipping "no recent signal" only when neither a fresh hook nor a fresh passive
  state exists.
- Phase 2 maps any remaining long-unconsumed bound generation to `stale_signal` or
  `unknown_skip`.
- Do not rename the skip reasons. Phase 2 reads decision text only through the classifier's
  own inputs, not by string matching, but the log lines are operator-facing.

## 10. Cross-phase audit

- Written first. It is consistent with the contracts table in `phased-plan.md`.
- Phase 2 consumes `automaticBinding` only to classify legacy `human_ended` retirements
  recorded before this phase merged.
