# Phase 3: Auto-submit after one continuation and the grace period

Part of [phased-plan.md](phased-plan.md). Source: [plan.md](plan.md), sections 4, 5.2, 5.3,
5.4, 6 and 7.

## 1. Outcome

When the flag is on and the new setting is on (its default), Foreman stops leaving bound work
idle for auto-mode causes (1, 2, 3, 6 and unknown):

1. Foreman sends one continuation. For cause 6, it uses the existing first gap relay instead.
2. It arms a countdown.
3. If the session is still idle and unsubmitted after `shipRecoveryMinutes` (default 20), it
   submits the bound workflow through Phase 2's submit function.

The operator sees the countdown on the inbox row and the chip, and can press **Hold** to stop
auto-submit for this episode. Causes 4 and 5, task-less and resident sessions, dry-run and
untrusted repositories stay in notice mode.

## 2. Entry criteria and dependencies

Phase 2 has merged. This phase relies on the classifier, the record, `submitUnstartedWorkflow`
and the stall row.

## 3. Scope and non-goals

In scope:
- the `autoSubmitUnstartedWorkflows` setting and its control;
- the shepherd `workflow_unstarted` continuation;
- cause-6 arming;
- the Foreman claim route;
- the Hold route and button;
- the worker's due-time pass;
- the countdown copy;
- ledger and `foreman.log` lines;
- tests.

Non-goals:
- Promoting the flag (Phase 4).
- New clocks or timers outside the worker's existing pass.
- Changing Manual bindings or the shepherd's behaviour for unbound sessions.

## 4. Repository findings and inherited contracts

- **Shepherd.** `decideShipRecovery` / `recoveryCause` (`src/server/foreman/ship-shepherd.ts`
  ~283-305) only recognises `held`, `verification_failed`, `direct_handoff` and legacy
  consumed generations.
- **Shepherd session gate.** Before any cause is considered, the shepherd skips a session unless
  `heldGapRecoveryApplies(task.kind, planStartsWorkflowOnCompletion)` holds
  (`src/shared/plan-publication.ts:46`, used at `ship-shepherd.ts:150-156`). It admits shipping
  kinds and workflow-owned plans only. Chat and resident sessions never reach `recoveryCause`.
- **Claim and delivery routes.** `POST /api/sessions/:id/queue/ship-recovery/claim` and
  `/delivery` (`routes.ts:8552`, `8633`) are the daemon-side compare-and-set for one recovery
  send. They already recompute `foremanMayActLive` (`8605`) and `keepShipTasksMoving`.
- **Shepherd call.** The worker runs the shepherd at `worker.ts:632-643`. Its gap-relay delays
  are `SHIP_RECOVERY_LATER_DELAYS_MS`.
- **Settings pattern.** `shipRecoveryMinutes` is owned at
  `src/server/session-settings-owners.ts:276`, with its control in
  `src/shared/settings-controls.ts:1418` and its panel in
  `src/web/components/ForemanSettingsPanel.tsx`. Follow the setting onboarding contract in
  `CONTRIBUTING.md` ("Onboard a setting") and `docs/session-settings-inventory.md`.
- **Phase 2 contracts.**
  - The record is `foreman_queues.workflow_auto_submit`.
  - `submitUnstartedWorkflow(sessionId, expected, origin)` uses requestId
    `unstarted:<bindingId>:<episodeKey>:<generation>`.
  - The stall facts carry `dueAt` and `heldAt`.
- **e2e.** The e2e suite never runs the live worker. `foreman-recovery-posts-once.spec.ts`
  drives the worker's own routes instead.

## 5. Implementation steps

1. **Setting.**
   - Add `autoSubmitUnstartedWorkflows: z.boolean().default(true)` to `ForemanConfigSchema`.
   - Register the owner field `foreman-auto-submit-unstarted-workflows`, Protected, with a
     reason stating that it enables an unattended action.
   - Add the control under Settings → Foreman → Safety and update the inventory doc.
   - Replace Phase 2's constant `autoSubmitEnabled: false` at every classifier caller with
     the flag **and** this setting. Off still forces `notice`.
2. **Continuation (shepherd).**
   - **Widen the session gate for this reason only.** For `workflow_unstarted`, the shepherd
     also admits an invited **chat** session that has an active `foreman_complete` binding.
     That covers a Dispatch-selected Workflow and, after Phase 1's R1, a chip-bound one. This
     is what lets cause 2, and a bound chat session's causes 1, 3 and 6, get a continuation
     and arm. Without it they would stay in notice mode, against the round 3 decision.
     - **Resident sessions stay out.** The classifier already forces them to `notice`, so they
       get the inbox row and **Submit now** only. Round 3 named Workflow-selected chat
       sessions for auto-submit, not resident ones.
     - Every other reason (`held_gaps`, `verification_failed`, `direct_handoff` and the rest)
       keeps today's `heldGapRecoveryApplies` gate unchanged. Do not change that predicate
       itself; add the bound-chat admission beside it in the shepherd.
   - Teach `recoveryCause` the `workflow_unstarted` reason for auto-mode classifier results
     with causes 1, 2, 3 and unknown.
   - Send once, after one quiet window from the completion.
   - Use the payload text in the source plan section 5.3, built from
     `workflowEvidenceRequirement` and the pre-PR authority boundary of `structuralPayload`.
   - Never send for causes 4 or 5.
   - Reuse the existing claim and delivery routes and their compare-and-set.
3. **Arming.**
   - The delivery route records `armed` with `armedAt` set to the delivery time (unknown
     counts as delivered) and `dueAt = armedAt + shipRecoveryMinutes`.
   - For cause 6, the first delivered `held_gaps` relay arms the record the same way, and the
     later +40/+80 relays are not sent while armed. A bound chat session reaches the cause-6
     relay through the widened gate above.
4. **Foreman origin.** Add `origin: "foreman"` checks to `submitUnstartedWorkflow`:
   - mode `auto`;
   - `now >= dueAt`;
   - `heldAt === null`;
   - `settledIdle(session, now, shipRecoveryMinutes)` since `armedAt`;
   - a recomputed `foremanMayActLive`;
   - the flag and the setting are both on;
   - the record compare-and-set moves only from `armed` to `submitting`; every other stored
     state loses, as source plan section 5.2 step 2 defines.

   A Foreman-origin submit settles the generation's decision with `auto_submitted`, using the
   same consumed and already-consumed handling as Phase 2's operator path. Expose it as
   `POST /api/sessions/:id/workflow-unstarted/claim` for the worker. The worker never touches
   SQLite.
5. **Worker pass.**
   - In the worker loop, beside the shepherd, find sessions whose projected record is `armed`
     with `dueAt <= now`, and call the claim route.
   - Log `armed`, `submitted`, `held` and `refused` to `foreman.log`, each with its origin.
   - Record `auto_submitted` through `recordCompletionDecision` for the Foreman origin only.
     Operator clicks keep Phase 2's `operator_submitted`.
6. **Hold.**
   - Add `POST /api/sessions/:id/workflow-unstarted/hold`. It sets `heldAt` and state `held`,
     scoped to `episodeKey`.
   - A new accepted human prompt (a new episode) clears it.
   - The inbox row and the chip dialog gain a **Hold** button. A held row reads "Auto-submit
     held for this instruction" and keeps **Submit now**.
7. **Countdown.**
   - In auto mode, the row and chip show "Starts automatically in N min", computed from
     `dueAt`.
   - The existing Dismiss hides the row without stopping auto-submit. **Hold** is what stops
     it. Say so in the row's help text.
8. **Docs.** Update `docs/foreman.md` and `docs/workflows.md` with the countdown, Hold and the
   setting.

## 6. Compatibility

- There is no new column. Phase 2 created every field.
- With the setting or flag off, rows stay in notice mode and no continuation is sent for
  `workflow_unstarted`.
- If the setting is turned off mid-countdown, the classifier returns notice, the claim
  refuses, and the countdown disappears.

## 7. Tests and verification

Run each file with `node --test --import ./test/setup-state.mjs --import tsx <file>`.

- `test/foreman-ship-shepherd.test.ts`:
  - a `workflow_unstarted` continuation for causes 1, 2, 3 and unknown on a ship task;
  - a `workflow_unstarted` continuation for a chip-bound chat session (cause 2) and a
    Dispatch-selected chat session (cause 1);
  - none for a resident session, and none for an unbound chat session;
  - a bound chat session still gets no `direct_handoff` or `verification_failed` send, so the
    widened gate covers this reason only;
  - none for 4 and 5;
  - cause-6 arming on the first relay delivery;
  - no +40/+80 relays while armed.
- `test/workflow-unstarted-http.test.ts` (extend Phase 2's file):
  - the claim route's foreman-origin refusals: early, held, working since arming, not Live,
    untrusted, setting off, flag off;
  - Hold persists across a new generation in the same episode and resets on a new episode;
  - a Foreman-origin claim on an already-retired generation records `auto_submitted` with
    `previousOutcome: "retired"`, and loses to an operator submit already in `submitting`.
- `test/prompted-wrapup-worker-e2e.test.ts`: the worker's due-time pass submits exactly once,
  including on a replay.
- Settings: `test/session-settings-inventory.test.ts`, `test/typed-settings-owners.test.ts`,
  `test/mcp-settings.test.ts`.
- Extend `e2e/specs/workflow-unstarted-inbox.spec.ts`:
  - drive the continuation delivery and claim through their real routes, as
    `foreman-recovery-posts-once.spec.ts` does, with `shipRecoveryMinutes` lowered to 1;
  - assert the countdown text and the automatic run start, for a ship task and for a
    chip-bound chat task;
  - a Hold case asserts the held text and that no run starts after the grace;
  - the Settings → Foreman → Safety toggle is reachable by its label.
- Then run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and the
  named spec.

## 8. Merge and exit criteria

- With the flag on and default settings, a bound artifact-only completion gets one
  continuation and then exactly one run at the end of the grace period.
- Hold prevents the run.
- Notice-only causes never auto-submit.
- CI is green.

## 9. Downstream handoff

- Phase 4 only promotes the flag stage. It may rely on the setting default staying `true`.
- Do not change the setting key, the claim route path or the requestId format after this
  merges.

## 10. Cross-phase audit

- Checked against Phases 1 and 2.
- It uses only Phase 2's record fields and requestId, and adds no second submit path.
- The Hold route and the setting live here, not in Phase 2 (recorded in Phase 2's audit).
