# Stuck workflow runs in the Attention Inbox: phased implementation

Source plan: `docs/plans/stuck-workflow-inbox/plan.md` (managed plan
`05480c25-cb1b-4ef0-ad96-295b988b6b7b`). The plan records the operator's 31 grill answers
(R1.1 to R3.6) and the plan-review answers (P1 to P6). Every phase treats them as requirements.

## Findings that refine the source plan

The phasing investigation checked the plan's assumptions against the code. These corrections
are already written into the plan:

- **Run timing.** `WorkflowRunSummary` has `updatedAt` but no last-transition field and no
  binding state. The store already selects `b.state AS binding_state` and never reads it.
  Phase 1 adds `bindingState` and `attention` to the summary.
- **Session clock.** Sessions have no "stopped working at" field. The stall clock uses
  `Session.lastActivity`, which is the clock the Stuck rules read in `src/shared/stall.ts`.
- **The sweep.** No 30-second timer is needed. The manager's 15-second maintenance tick
  (`startEngineAndMaintenance`) and its `session_upsert` subscription are the hooks.
- **Fold inputs.** `computeInboxFigures` passes `workflowRuns` only for held sessions, and
  `foldAttention` takes no runs. Phase 3 adds the input.
- **Snoozes.** They are Stuck-specific through `ATTENTION_SNOOZE_RULES`. Dismissals are generic.
- **PR handoff.** `renderPrHandoff` already treats `reviewedPullRequest` as optional, so no
  unreviewed variant is needed. Only `preparePr` is strict.
- **Checkout probe.** The unpushed observer covers parked runs only, and only while stall
  detection is on. No dirty-tree helper is exported. Phase 2 extracts one.
- **Archive reason.** `archiveBindingAndCancel` accepts an ended reason. Phase 2 appends two
  values to `WORKFLOW_RUN_ENDED_REASONS`.
- **Alerts.** `detectAlerts` takes no settings, so gating belongs at its two delivery points.
- **E2E.** `e2e/fixtures/round-limited-run.ts` and `e2e/fixtures/daemon-db.ts` already seed
  blocked runs without spending tokens.

## Sizing

Estimated non-test implementation: **3,100 to 4,000 lines**. That rests on these assumptions:

| Area | Lines |
| --- | --- |
| Verdict module and projector | ~600 |
| Moves builder and route changes | ~700 |
| Cancel and publish, durable handoff, MCP and attribution | ~600 |
| Fold, figures, card, settings and Stuck handoff | ~1,100 |
| Notifier and alerts | ~350 |
| Headless | ~300 |

It is well above the one-phase threshold. Each phase below stays under about 1,100 lines and
ends with a shippable repository behind the preview flag.

## Phases

| Phase | File | Direct prerequisites | Estimate |
| --- | --- | --- | --- |
| 1. Attention verdict and projector | `phase-1-attention-verdict.md` | planning session | ~700 |
| 2. Recovery moves and Cancel and open PR | `phase-2-moves-and-cancel-publish.md` | Phase 1 | ~1,100 |
| 3. Workflow runs Inbox card | `phase-3-inbox-card.md` | Phase 2 | ~1,100 |
| 4. Notifier handoff and alert gating | `phase-4-notifier-and-alerts.md` | Phase 3 | ~400 |
| 5. Headless parity | `phase-5-headless-parity.md` | Phase 2 | ~300 |

Why each boundary exists:

- **1 before 2:** every move and the `publishable` fact read the verdict. One PR holding both
  would be about 1,700 lines across shared, store and route code.
- **2 before 3:** the card is a consumer of the moves builder and the new route. Combined, the
  PR would cross 2,000 lines.
- **4 after 3:** it stops agents asking and silences alerts. Shipping it before the card
  exists would leave stuck runs with no surface at all.
- **5 beside 3 and 4:** it touches only `src/server/home-dispatch/`, `src/shared/home-dispatch*`
  and `src/modv2/`, and consumes Phase 2's builder.

## Dependency graph and concurrency

```mermaid
flowchart LR
  P0[Planning session merge] --> P1[1 Verdict]
  P1 --> P2[2 Moves and cancel-and-publish]
  P2 --> P3[3 Inbox card]
  P3 --> P4[4 Notifier and alerts]
  P2 --> P5[5 Headless parity]
```

- **Concurrency:** Phase 5 can run beside Phase 3 or Phase 4.
- **Merge order:** 1, 2, then {3, 5} in either order, then 4.
- **Shared file:** Phases 3 and 5 both edit `docs/workflows.md` in separate sections. Whichever
  merges second rebases.

## Cross-phase contracts

- **The flag.** `workflow-inbox-cards` is the single preview flag (Phase 1). With it off, no
  phase changes behaviour: the summary carries no `attention` or `publishable`, the route
  refuses, and no `recovery_move` is recorded. The only always-present additions are the optional
  `bindingState` and `wakeAt` summary fields (Phase 1), the empty `workflow_publish_handoffs`
  table and the extracted dirty-tree helper (Phase 2).
- **The verdict.** `WorkflowRunSummary.attention?: WorkflowAttention | null` and
  `bindingState?` (Phase 1). The `WorkflowAttention` shape and `stopKey` format are fixed in
  Phase 1: the blocked `stopKey` equals `recoveryChoicesFor(...).key`, and stalls use
  `${runId}:stall:${status}:${phase}:${round}`. The verdict carries `since` and a fixed `cause`,
  never an elapsed time. Clients format the elapsed time from `since`.
- **Republishing.** The projector republishes only when a stamped fact changes: `need`,
  `stopKey`, `since` or `cause` (Phase 1), and `publishable` (Phase 2).
- **The predicate.** `workflowRunWaitsOnOperator` returns `attention != null` when the field is
  present (Phase 1). No later phase adds another predicate.
- **The moves.** `workflowAttentionMoves(detail, facts)` in
  `src/shared/workflow-recovery-moves.ts` (Phase 2) is the only move builder for the card,
  `get_workflow_run` and headless. It reads the verdict from `detail.summary.attention`, and
  `facts` carries `publishable` and `canMessage`.
- **Publication facts.** `WorkflowRunSummary.publishable?: boolean | null` and
  `canMessage`-based labelling (Phase 2).
- **The route.** `POST /api/workflow-runs/:id/cancel-and-publish {requestId, publish?: boolean}`
  and the MCP `cancel-and-publish` action (Phase 2). The route detaches in every case. The
  server decides whether to publish from a fresh probe, `publish !== false` and `canMessage`.
  The card's label is advisory, and the card sends `{requestId}` only. The PR packet is handed
  off through the durable `workflow_publish_handoffs` table and `PublishHandoffRetrier`.
- **Attribution.** The `recovery_move` run event `{move, actor, surface}` (Phase 2), recorded
  only while the flag is on. Phase 5 maps `headless_fix_run` onto it under the flag.
- **Alerts.** The `workflow-attention` alert arm for owed and stall verdicts, and the
  `hard`/`all` classes (Phase 4).
- **The row.** The `workflow_run` fold kind, the `workflowRuns` category, the `workflow-run`
  snooze rule, and the settings `inbox.workflowRuns.stallMinutes` (owner in Phase 1, control in
  Phase 3) and `inbox.workflowRuns.alerts` (Phase 4).

## Final verification

Each phase runs its own focused tests and the E2E specs named in its file. Every phase that
changes something a person can see in the dashboard names a Playwright spec for it. CI runs the full
suites. After Phase 4 merges, `docs/attention-and-alerts.md`, `docs/workflows.md`,
`docs/headless-mode.md` and `docs/feature-flags.md` describe the complete feature. The final
phase's PR includes a consistency pass over them.
