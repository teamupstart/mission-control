# Foreman unstarted-workflow safety net: phased implementation

Source plan: [plan.md](plan.md) (managed plan `41b521e1-9173-4fe6-b89e-15fdb0c210f5`, approved at
revision 2). The source plan's recorded decisions (section 4) are requirements here. This index
splits the work into merge units. Each phase file is the proposed route for its agent, not a
specification.

## Incorporated decisions

- Causes 1-6 are in scope. Manual bindings (cause 7) are out of scope.
- Root fixes R1, R2 and R3 are built **and** the safety net is built.
- Auto-submit happens after one continuation (one gap relay for cause 6), plus a grace of
  `shipRecoveryMinutes` (default 20). It is on by default inside a preview flag.
- Cause 4 (unresolved intent) and cause 5 (operator hold) are notice only:
  - cause 4 offers **Accept intent and start workflow**, whose copy says it accepts the intent
    and starts the workflow;
  - cause 5 offers manual **Submit now** only.
- Authority: Foreman enabled, Live mode, a trusted repository and an invited session. Dry-run
  gets the notice only.
- Task-owned ship, bugfix, document and plan sessions, plus Workflow-selected chat sessions,
  get auto-submit. A task-less self-bound session gets the notice only.
- The surface is an inbox Stuck row plus the bind chip. The alert uses the away/stall channel,
  fires only while away, and fires once per episode.
- Rollout: a preview flag, then a final default-on phase.
- Plan review: approved at revision 2. Follow-up: this phased plan.

## Repository findings that change the source plan's route

| Finding | Evidence | Consequence |
|---------|----------|-------------|
| `planPublicationContext` resolves the active binding for **any** session, not only plans | `src/server/workflows/manager.ts:2283-2321` | Open risk 2 is closed. R1 can read binding ownership through it, or through the store directly on the daemon side. |
| No workflow-manager or task path writes `task.workflowId` when a binding is attached from the chip | grep of `src/server/workflows/`, `src/server/tasks.ts:5245` (generic patch only) | Open risk 1 is confirmed. R1 is required. |
| `automaticWrapupBlock` has four callers: `prompted-wrapup.ts:73` (`promptedWrapupBlock`, pure and pre-evidence), `queue-machine.ts:428-433` (drain), `worker.ts:2079`, `manager.ts:4821` | grep | R1 must change the shared input once and feed every caller, or completion and proof checks disagree. The pure prompted decision cannot make an HTTP call, so the worker must pass the binding fact into `PromptedInput`. |
| Step 6 of `decidePromptedWrapup` (`prompted-wrapup.ts:248-258`) requires `instrumented` **on purpose**: "with no recent signal there is no evidence the agent ever stopped" | code comment | R3 trusts the passive state only when the transcript poller positively observed idle within its own freshness window (`registry.ts:4081-4096`). It never trusts absence of data, which is the comment's concern. Phase 1 records that reasoning in place of the old comment. |
| The e2e suite never runs the live Foreman worker or spends a token. `foreman-recovery-posts-once.spec.ts` drives the worker's own routes instead | spec header | Open risk 4 is resolved differently. The Playwright countdown case drives the daemon's claim route with a lowered grace. The worker's due-time pass is covered by `test/prompted-wrapup-worker-e2e.test.ts`. |
| Manual submit (`enqueueSubmit`) and the Foreman claim use different evidence groups (`manual:` vs `foreman:`), and the Foreman claim validates a registered continuation packet | `manager.ts:2884`, `5291-5307`, `5426` | Open risk 3 stays open and moves to Phase 2. It is an acceptance check there: an auto- or operator-submitted run must carry the session's registered workflow evidence. |
| The shepherd's session gate is `heldGapRecoveryApplies(task.kind, planStartsWorkflowOnCompletion)`, which admits shipping kinds and workflow-owned plans only. A `held` verdict consumes the generation, as a retire does | `src/shared/plan-publication.ts:46`, `ship-shepherd.ts:150-156`, `worker.ts:2899` | Phase 3 must admit bound chat sessions for `workflow_unstarted`, or they never arm. A submit acts on causes 1, 2 and 6 with the generation already consumed, so the record transition, not the consume, decides races. |
| Settings use owner fields in `src/server/session-settings-owners.ts` and controls in `src/shared/settings-controls.ts`; flags live in `src/shared/feature-flag-registry.ts` | grep | The new setting follows the `foreman-ship-recovery-minutes` pattern. |

## Sizing

Estimated non-test implementation lines (gross added or materially changed), by layer:

| Layer | Estimate |
|-------|---------|
| R1 + R3 (eligibility input, prompted step 6, queue selector, worker binding read, manager proof caller, docs) | 120-180 |
| Classifier module, migration column, appended outcome and reason, `submitUnstartedWorkflow`, submit-now and accept-and-start routes, R2 `bindingPending`, flag | 380-520 |
| Stall kind and facts, StuckCard row, bind chip and dialog, away alert copy | 250-350 |
| Setting and settings control, shepherd `workflow_unstarted` continuation, cause-6 arming, claim and Hold routes, worker due-time pass, countdown UI, ledger lines | 400-600 |
| Default-on promotion | 20-60 |
| **Total** | **about 1,200-1,700** |

Assumptions: the existing stall pipeline, StuckCard actions and ship-recovery claim/delivery
routes are extended, not duplicated. Tests are excluded from the estimate and are substantial
(about the same size again).

## Phase count rationale

The estimate is far above the 200-line single-phase threshold, and the work spans
completion-safety logic that affects every bound session. Four phases:

1. **Root fixes (R1, R3).** These are unflagged bug fixes. They change completion eligibility
   for every bound chat session and every hook-lapsed session. Combining them with the flagged
   net would block a standalone fix behind about 1,000 lines of UI and new persistence, and
   would mix an always-on behaviour change into a preview-gated review.
2. **Visible net: notice mode end to end.** This is the vertical slice: classifier, record,
   submit, R2, inbox row, chip and alert. Splitting routes from the UI would leave a dead
   surface (routes with no caller) or a dashboard that computes eligibility itself, which is a
   second source of truth. With it, every cause is visible and one click starts the run.
3. **Auto-submit.** This adds the unattended action: continuation, arming, countdown, Hold, the
   setting and the worker pass. It is separate because it introduces a new autonomous actor
   and race surface on top of a submit path that Phase 2 has already proven by hand. Folding
   it into Phase 2 would make that phase about 1,100 lines with two concurrency stories.
4. **Default-on.** The operator chose this phase. It must follow a soak period after Phase 3
   merges, so it cannot share a pull request with Phase 3.

The source plan listed five phases. Its phases 2 (classifier and routes) and 3 (UI) are merged
here into one vertical slice, and its phase 4 keeps the Hold route and the setting, which only
mean something once auto-submit exists.

## Phases

| Phase | File | Direct prerequisites | UI | Model |
|-------|------|----------------------|----|-------|
| 1. Root fixes | [phase-1-root-fixes.md](phase-1-root-fixes.md) | planning PR merge | no | Claude Opus 5.5 |
| 2. Unstarted-workflow notice | [phase-2-unstarted-workflow-notice.md](phase-2-unstarted-workflow-notice.md) | Phase 1 | yes | Claude Opus 5.5 |
| 3. Auto-submit after grace | [phase-3-auto-submit.md](phase-3-auto-submit.md) | Phase 2 | yes | Claude Opus 5.5 |
| 4. Default-on promotion | [phase-4-default-on.md](phase-4-default-on.md) | Phase 3, plus a soak | yes (visible default) | Claude Opus 5.5 |

```mermaid
flowchart LR
  P0[Planning PR merge] --> P1[Phase 1: root fixes]
  P1 --> P2[Phase 2: notice]
  P2 --> P3[Phase 3: auto-submit]
  P3 --> P4[Phase 4: default-on]
```

**Concurrency:** none. Phases 1 and 2 both edit `src/server/foreman/worker.ts` around
`processPromptedWrapup`, and Phase 2's `stale_signal` cause is defined by what Phase 1 still
leaves skipped. Every later phase consumes the previous phase's contracts. Merge order is
1, 2, 3, 4.

## Cross-phase contracts

| Contract | Owner | Consumers |
|----------|-------|-----------|
| `AutomaticWrapupInput.automaticBinding: boolean`, which is true only for an active `foreman_complete` binding | Phase 1 | Phase 2 classifier (legacy `human_ended` rows only) |
| The prompted trigger accepts `hooksSeen && stateConfirmed && state === "idle"` without `instrumented`. The skip "no recent signal from this session" remains only without a fresh hook or a fresh passive state | Phase 1 | Phase 2 `stale_signal` mapping |
| `src/shared/workflow-unstarted.ts` exports `workflowUnstarted(input)` returning `{cause, mode, dueAt, bindingId, workflowVersionId, episodeKey, generation} \| null`, with the cause list exactly as the source plan section 5.2 states. Its `autoSubmitEnabled` input forces `notice` when false. An unarmed `auto` result is drawn as a notice | Phase 2, which passes the constant `false` | Phase 3 replaces the constant with flag and setting (mode `auto`, `dueAt`), worker |
| `foreman_queues.workflow_auto_submit` nullable JSON with states `armed`, `submitting`, `submitted`, `held`, `refused` | Phase 2 creates every field. Phase 3 writes `armed` and `held` | Phase 3 |
| Appended `PROMPTED_COMPLETION_OUTCOMES` values `operator_submitted` then `auto_submitted`, and `PROMPTED_RECOVERY_REASONS` value `workflow_unstarted` | Phase 2 appends all three and records `operator_submitted` | Phase 3 records `auto_submitted` (Foreman origin only) and sends with `workflow_unstarted`; Phase 4's soak check counts `auto_submitted` only |
| `submitUnstartedWorkflow(sessionId, expected, origin: "operator" \| "foreman")`, with requestId `unstarted:<bindingId>:<episodeKey>:<generation>`. The record's compare-and-set into `submitting` is the single race winner. An already-consumed generation gains a second decision with `previousOutcome` | Phase 2 (operator origin) | Phase 3 adds the `foreman` origin checks |
| The shepherd admits a bound chat session for the `workflow_unstarted` reason only; resident sessions stay notice-only | Phase 3 | none |
| Stall kind `workflow-unstarted`, checked before `unfinished-work`, not in `IDLE_STALL_KINDS`, with fingerprint keyed on `episodeKey` and `cause` | Phase 2 | Phase 3 adds countdown facts |
| Flag `foreman-workflow-auto-submit` (preview) gates the net's surfaces and actions | Phase 2 | Phases 3 and 4 |
| Setting `autoSubmitUnstartedWorkflows` (`foreman-auto-submit-unstarted-workflows`, default `true`, Protected) | Phase 3 | Phase 4 |

## Final verification strategy

- Every phase: the focused unit files its phase file names, plus `npm run typecheck`,
  `npm run lint` and `npm run konsistent`.
- UI phases (2, 3 and 4) also run `npm run build` and the named Playwright specs.
- Full suites run in CI only, per the repository instructions.
- After Phase 3:
  - `e2e/specs/workflow-unstarted-inbox.spec.ts` covers Submit now, Accept intent and start,
    Hold, and the countdown to an automatic run start.
  - `test/prompted-wrapup-worker-e2e.test.ts` covers the worker's due-time pass.
- After Phase 4, the flag is default-on and `fresh-install-defaults.spec.ts` (or its successor)
  shows the setting on.
- Prevalence re-check, operator-run and read-only: the share of finished ship/bugfix tasks
  bound at Foreman Complete that never ran should drop from about 11% toward 0.

## Cross-phase audit

- Each source requirement has exactly one owner:
  - R1 and R3 belong to Phase 1.
  - R2, the classifier, the record, the operator submit, the accept-and-start route, the
    inbox row, the chip, the alert and the flag belong to Phase 2.
  - The continuation, arming, Hold, the setting, the worker auto-submit and the countdown
    belong to Phase 3.
  - Default-on belongs to Phase 4.
- Dependencies point only to earlier phases. No phase relies on a later phase to repair its
  state. In Phase 2 every row is in notice mode, because Phase 2 passes the classifier
  `autoSubmitEnabled: false`, and an unarmed `auto` result is drawn as a notice in any case.
  Nothing arms the record until Phase 3.
- Open risk 3 (evidence on manual submit) is assigned to Phase 2 as an acceptance check.
