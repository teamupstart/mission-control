# Foreman unstarted-workflow safety net: a bound session must never sit idle with its workflow unstarted

Status: approved (2026-12-17, managed plan revision 2), with the phased implementation follow-up
selected. Investigation verified at `752942f42`. The design adopts the decisions from three
interview rounds and the plan review (section 4). Nothing here is implemented.

## 1. Answer first

A session bound to an **automatic** (`foreman_complete`) workflow starts its run only when
Foreman's `prompted` completion pass reaches a `check`, the verifier says complete, and
`claimCompletion` creates the run. Five code paths stop that from happening and say almost nothing:
two **retire** the completed work cycle (consume it and start nothing), and three **skip** it on
every tick forever (consume nothing and start nothing). A sixth path, a verifier **hold**,
does get recovery messages, but only for up to roughly two hours before escalating.

Neither existing stuck check covers the silent five. The pre-PR ship shepherd acts only on a
`held`, `verification_failed` or `direct_handoff` decision. The away stall detector does fire
`unfinished-work` on the idle task, but that row goes to **Idle → Stalled**, not the inbox. It
offers only **Nudge** and **Continue**, and Continue makes the agent re-report "done", which
settles a new generation that is retired or skipped again.

Measured on the operator's live state (read-only, section 2.4): about **11%** of finished
ship/bugfix tasks bound at Foreman Complete in the last 30 days (45 of 399) reached `done`
without their binding ever running.

What gets built, in build order:

| # | Change | Why |
|---|--------|-----|
| R1 | An active automatic binding counts as an explicit Workflow for the human-ended rule | Fixes cause 2 at its root |
| R3 | The prompted trigger trusts the passive (transcript-derived) idle state instead of requiring a fresh hook | Fixes cause 3 at its root |
| N1 | A shared **unstarted-workflow** classifier and a daemon-owned auto-submit record | One answer for the worker, the inbox and the bind chip |
| N2 | An inbox **Stuck** row with a countdown, **Submit now**, **Hold**, and **Accept intent and start workflow** | Option A: you see it and can act |
| N3 | Foreman sends one continuation, then auto-submits through the existing bound-version submit after the grace period | Option B, on by default (preview flag first) |
| R2 | A bound artifact-only completion enters the net instead of retiring silently | Fixes cause 1's silence |

## 2. Investigation

### 2.1 How Foreman decides a session is done and submits it

For a session with no work queue, everything goes through the `prompted` trigger.

| Step | Code | Behaviour |
|------|------|-----------|
| Target selection | `src/server/foreman/queue-machine.ts:211-268` (`tickTargets`, `promptedWantsATick`) | Invited, `workQueue`-capable, idle, `hooksSeen && instrumented`, a completed work cycle, a Goal text |
| Cheap gates | `src/server/foreman/prompted-wrapup.ts:198-372` (`decidePromptedWrapup`) | 14 early returns: trigger off, exited, queue owns it, needs-you, blocker, awaiting, paused, no hooks, **not instrumented**, not settled, no pane, **unresolved intent**, own wrap-up, direct-handoff latch, no completed cycle, already consumed, legacy cutover, **eligibility block** |
| Eligibility | `src/server/foreman/wrapup-eligibility.ts:390-446` (`automaticWrapupBlock`) | `human_ended` (chat/resident without `task.workflowId`), `scout`, `review_artifact` (objective or diff), `operator_hold` |
| Evidence and verify | `src/server/foreman/worker.ts:2458-2700` (`processPromptedWrapup`) | Empty diff → `empty`; diff-only artifacts → `retired`; else the verifier |
| Claim | `src/server/foreman/worker.ts:2774-2840` → `src/server/workflows/manager.ts:5314` (`claimCompletion`) | `no_binding`, `manual_trigger`, or a `foreman_complete` run |
| Hold | `src/server/foreman/worker.ts:2895-2930` | `held` with blocking gaps; the editable-intent preview may file a mismatch card |

`skip` consumes nothing and re-decides every tick. `retire` consumes the generation
(`consumePromptedCycle`) and records outcome `retired`. Only `check` → complete verdict →
`claimCompletion` starts the run.

### 2.2 The silent and near-silent causes

| # | Cause | Where | Outcome | What surfaces today |
|---|-------|-------|---------|--------------------|
| 1 | A ship/bugfix task whose completed diff is **only review artifacts** (`docs/plans/`, `research/`, mockups) | `wrapup-eligibility.ts:432-442`, `worker.ts:2596-2613` | `retired` | One `foreman.log` line |
| 2 | A **chat** task whose binding was attached from the bind chip: the block reads `task.workflowId` (the Dispatch selection), not the active binding | `wrapup-eligibility.ts:400-411`. No workflow-manager path writes `task.workflowId` (grep of `manager.ts`) | `retired` (`human_ended`) | One `foreman.log` line |
| 3 | A **terminal** session idle past the 30-minute hook TTL, or any session after a daemon restart wipes the in-memory overlays | `registry.ts:828` (`OVERLAY_TTL_MS`), `registry.ts:4071-4095`, `queue-machine.ts:266`, `prompted-wrapup.ts:289` | `skip` forever | Nothing |
| 4 | The latest instruction has **unresolved or unclear intent** | `prompted-wrapup.ts:296-301` | `skip` forever | Bind-chip amber tooltip and dialog (`src/web/lib/held.ts:208-235`) |
| 5 | The Goal carries an **operator handoff hold** ("do not open a PR") | `prompted-wrapup.ts:350`, `worker.ts:290-300` | `skip` forever | One `foreman.log` line per generation |
| 6 | The verifier **holds** (objective broader than, or drifted from, the work) | `worker.ts:2895-2930` | `held` | Shepherd relays gaps (immediately, +40 min, +80 min), then escalates |
| 7 | A **Manual** binding | `worker.ts:2821-2837` | `asked` | Ship it? card on the queue badge. Out of scope by decision. |

Concrete triggering conditions:

- **Cause 1:** a ship task asked to "investigate and write up the fix" whose agent wrote only
  `docs/plans/<name>/plan.md` and stopped. The diff check retires it and the bound review never runs.
- **Cause 2:** a chat task dispatched without a Workflow, later bound at Foreman Complete from
  the console bind chip. Every completed turn retires as "the linked chat task has no explicit Workflow".
- **Cause 3:** a tmux or WezTerm session that finished while the Foreman worker was stopped or
  busy, and stayed quiet for 30 minutes. Or any daemon restart before Foreman reached it. It
  is never selected again until a new hook arrives.
- **Cause 4:** an amendment the goal refiner marks `unclear` (see the
  [stuck-goal recovery plan](../foreman-stuck-goal-recovery/plan.md)).
- **Cause 5:** a task description that says "do not open a PR" while bound at Foreman Complete.

### 2.3 The existing backoff and stuck checks

**Pre-PR ship shepherd** (`src/server/foreman/ship-shepherd.ts`). It runs every worker pass after
review follow-through (`worker.ts:632-643`). It requires an invited, task-owned ship/bugfix/document
session or a workflow-owned plan, Live mode and a trusted repository. `recoveryCause`
(`ship-shepherd.ts:283-305`) returns a cause only for `verification_failed`, a current `held`,
`direct_handoff`, or a **legacy** consumed generation with no decision. Every other decision
(`retired`, `empty`, `asked`, `workflow_claimed`) returns null at line 300. An unconsumed
generation returns null at line 303. Result: **working for cause 6, inert for causes 1-5.** For
cause 6 the budget is three sends (immediate for a held verdict, then +40 and +80 minutes;
`SHIP_RECOVERY_LATER_DELAYS_MS`), then a visible escalation that becomes an `escalated` inbox
row after 5 minutes.

**Away stall detector** (`src/shared/stall.ts:393-489`, run by `src/server/away/watcher.ts:251-254`).
It is on by default (`detectStalls: true`, `stallUnfinishedMinutes: 20`,
`src/shared/protocol.ts:3006-3016`). For a bound idle session with an open task it fires
`unfinished-work`. `IDLE_STALL_KINDS` (`stall.ts:66`) routes that kind to **Idle → Stalled**,
not the inbox (the `idle-stalled` flag is retired, so this is always on). The card offers
**Nudge** and **Continue** (`src/shared/inbox.ts:183-190`, `src/web/components/StuckCard.tsx:197-215`)
and never a submit. Result: **it fires, in the wrong place, with a cure that cannot fix a
classification decline.**

**Workflow completion stall chip** (`src/web/lib/held.ts:208-235`). Covers only cause 4, as a
tooltip and a dialog notice with **Accept objective as is** and **Submit bound version**.

### 2.4 Reproduction and prevalence

A focused `node:test` file drives the real pure policies with fixtures from
`test/helpers/session-fixture.ts` (output registered as workflow evidence):

| Case | Observed |
|------|----------|
| Ship, `workflowId` set, diff `docs/plans/x/plan.md` | `{ kind: "review_artifact", reason: "the completed diff contains only review artifacts" }` |
| Chat, `workflowId: null` (chip-bound) | `{ kind: "human_ended", reason: "the linked chat task has no explicit Workflow" }` |
| Idle, hooks seen, `instrumented: false` | `{ kind: "skip", why: "no recent signal from this session" }` |
| Shepherd, decision `retired` | `{ kind: "skip", why: "prompted completion or another owner still owns this state" }` |
| Shepherd, generation unconsumed | same skip |
| `detectStall` on the same idle ship task | `unfinished-work`, "idle 25m with work unfinished" (an Idle Stalled card) |

Read-only measurement of the operator's `harness.db` and `foreman.log` (aggregate only):

- `foreman.log` records 139 `retired` decisions: 45 ship, 16 bugfix, 35 chat, 39 scout, 4 task-less.
  48 ship/bugfix retirements were by wording, all before 2026-12-07, when ship/bugfix moved to the
  diff check. 13 were "diff contains only review artifacts".
- Of 13 retired ship/bugfix tasks that had a Workflow selected, **8 never received a workflow
  claim afterwards**.
- Cause 2 appeared once historically, and that run later started anyway.
- Over the last 30 days, 45 of 399 finished ship/bugfix tasks with a Foreman Complete binding
  (**about 11%**) were finished without their binding ever running. Causes 3-5 are never
  logged, so this is their upper bound, not a count.

## 3. Options considered

| Option | What it is | Gains | Costs |
|--------|-----------|-------|-------|
| A | Inbox notice with a **Submit** action | No unattended run; uses the existing submit route | Every case waits for a human click |
| B | Background auto-submit after a grace period | Nothing sits idle; the workflow's intent-conformance judge enforces intent | A misjudged case starts a run nobody asked for at that moment |
| C | Extend the existing stall detector or shepherd only | Smallest surface | Today's cures (Nudge, Continue, gap relay) cannot fix a classification decline |
| Hybrid (adopted) | Root fixes, plus A and B together: notice from the moment it is armed, auto-submit at the end of the countdown, **Hold** to stop it | Fixes the common causes, and makes the residue both visible and self-healing | Two surfaces and a new daemon record to keep consistent |

**Recommendation and decision:** the hybrid, with auto-submit **on by default** inside a
preview flag. The net extends C's two mechanisms instead of adding a third clock: the shepherd
sends the one continuation, and the stall detector draws the inbox row.

## 4. Recorded decisions

Grill round 1:

| Question | Answer |
|----------|--------|
| Causes in scope | Causes 1-6, every automatic `foreman_complete` binding case. Manual (7) stays as designed. |
| Overall shape | "B only" was selected, with the note: *"A but I want auto-submit after grace on by default. If a workflow is bound, and a session has been idle for some period of time, and the foreman has told the session to repair or do whatever to get it to completion, then the workflow should auto-submit and we should rely on the intent conformance judge to enforce intent conformance and not solely rely on foreman."* Read as A plus B, auto-submit on by default. |
| What Submit does | The existing bound-version submit, `POST /api/workflow-bindings/:id/submit`: freeze the current objective and start the run; the Personas judge |
| Measure prevalence | Yes, read-only, aggregate counts only |

Grill round 2:

| Question | Answer |
|----------|--------|
| Root-cause fixes | All three, **and** the safety net: *"I still want the safety net implemented... We can fix the original problem that prevented them from submitting, but I also want the safety net to be in place."* |
| Precondition | Foreman sends one "finish the task and report completion" continuation (or, for cause 6, at least one gap relay), then auto-submits if the session is still idle and unsubmitted after the grace period |
| Grace period | Reuse the pre-PR quiet window, `shipRecoveryMinutes` (default 20 min) |
| Operator hold (cause 5) | Never auto-submit; inbox notice with a manual Submit only |
| Unresolved intent (cause 4) | Notice only, with the note: *"This should go into the user's inbox, and if they accept then it will trigger the workflow, and it should be clear that we're accepting the intent and triggering the workflow based on the intent."* |
| Authority gate | Foreman enabled, Live mode, trusted repository, invited session; dry-run shows the notice only |
| Surface | Inbox row (Stuck category) with a countdown, **Submit now** and **Hold** (cancel auto-submit for this episode); the bind chip shows the same state |
| Rollout | Preview flag with the setting on inside it; a final phase promotes the flag to default-on |

Grill round 3:

| Question | Answer |
|----------|--------|
| Session scope | Task-owned ship, bugfix, document, plan and Workflow-selected chat sessions get continuation + auto-submit; a task-less session you bound yourself gets the inbox notice with **Submit now** only |
| Alert outside the dashboard | Reuse the existing away/stall alert channel: alert only while you are marked away, once per episode |

Plan review (managed plan revision 2):

| Question | Answer |
|----------|--------|
| Approve this complete, exact plan bundle? | Approved |
| What should happen after this plan is finalized? | Create phased implementation plan: write merge-aware phase plans beside this file and schedule dependency-linked tasks |

## 5. Design

### 5.1 Root-cause fixes

**R1: an active automatic binding is an explicit Workflow (cause 2).** `AutomaticWrapupInput`
gains `automaticBinding: boolean`. `completionIneligibility` treats
`workflowId !== null || automaticBinding` as "has an explicit Workflow" for
`KIND_REQUIRES_EXPLICIT_WORKFLOW`. The worker reads binding ownership through the existing
publication-context read (`client.planPublicationContext`, backed by
`manager.planPublicationContextForNote`, `manager.ts:2302-2321`), which already resolves the
active binding's `triggerMode` for any session. `automaticBinding` is true only for
`owner: "workflow"` with `triggerMode: "foreman_complete"`. An unavailable read holds without
consuming, as the plan path already does. A chat task bound this way is then judged by the diff
check alone, exactly like a chat task with a Dispatch-selected Workflow.

**R3: the prompted trigger trusts passive idle (cause 3).** `promptedWantsATick` and
`decidePromptedWrapup` step 6 accept a session that is `hooksSeen`, `stateConfirmed` and
`state === "idle"` from the passive transcript state (`registry.ts:4084-4096`), instead of
requiring a fresh hook (`instrumented`). `settledIdle` already trusts a confirmed idle claim. The
skip "no recent signal from this session" remains only for a session with neither a fresh hook
nor a confirmed passive state. This mirrors the queue fix in the
[hook-free idle plan](../queue-hook-free-idle/plan.md). The completion claim itself still
re-checks idleness inside `claimCompletion` (`manager.ts:5404-5408`), so a stale read cannot
start a run on a working session.

**R2: a bound artifact-only completion is not silent (cause 1).** The review-artifact safeguard
stays: it still prevents Foreman's own verifier claim for an artifact-only ship diff. On a session
with an automatic binding, the consumed `retired` decision now carries
`bindingPending: true`, which makes it a net cause (5.2). With the setting off or the flag off,
it is today's silent retire.

### 5.2 The net: one classifier, one daemon record, three consumers

A browser-safe module, `src/shared/workflow-unstarted.ts`, answers one question for the worker,
the stall detector and the bind chip:

```ts
workflowUnstarted(input): {
  cause: "artifact_only" | "human_ended" | "stale_signal" | "unresolved_intent"
       | "operator_hold" | "held" | "unknown_skip";
  mode: "auto" | "notice";          // notice for causes 4 and 5, task-less or resident sessions, dry-run, untrusted, autoSubmitEnabled false
  dueAt: number | null;             // null in notice mode or before the precondition
  bindingId: string; workflowVersionId: string; episodeKey: string; generation: number;
} | null
```

It returns non-null only when all of these hold:
- an active `foreman_complete` binding with no open run (`workflowRunIsOpen`);
- a completed work cycle (`generation >= 1`, `!active`, `completedAt !== null`);
- the session is idle, not paused, has no blocker, no in-deadline awaiting, no pending turn,
  no queue items, and no task-owned open PR.

Cause mapping:

| Observed state | Cause | Mode |
|----------------|-------|------|
| Decision `retired` with `bindingPending` | `artifact_only` (1) | auto |
| Decision `retired` "has no explicit Workflow" on a bound session (legacy rows before R1) | `human_ended` (2) | auto |
| Generation unconsumed, intent unresolved or `unclear` | `unresolved_intent` (4) | notice |
| Generation unconsumed, Goal carries an operator handoff hold | `operator_hold` (5) | notice |
| Decision `held` for this generation, and at least one gap relay delivered | `held` (6) | auto |
| Generation unconsumed for longer than `shipRecoveryMinutes`, none of the above | `stale_signal` (3) if the session has neither a fresh hook nor a confirmed passive state (`!instrumented && !stateConfirmed`, the same residual test R3 leaves for the "no recent signal" skip), else `unknown_skip` | auto |

These inputs force `mode: "notice"`:

- a task-less session;
- a resident task (round 3 named Workflow-selected **chat** sessions for auto-submit, not resident ones);
- Foreman not Live, or an untrusted repository;
- `autoSubmitEnabled: false`. The caller computes this input as the feature flag **and** the setting.
  The phase that builds the notice passes a constant `false`, because nothing can arm the record
  until auto-submit exists. The auto-submit phase replaces it with flag **and** setting.

An `auto` result whose record is not yet armed (`dueAt` null) is drawn exactly like a notice row
until it is armed: **Submit now**, no countdown. No auto-mode cause can sit invisible while it
waits for a continuation that has not been sent.

**Daemon record.** A new nullable `foreman_queues.workflow_auto_submit` JSON column (added with
`addColumn` in the migration path) holds the current projection:

- `bindingId`, `workflowVersionId`, `episodeKey`, `generation`, `cause`
- `armedAt`: the time the continuation or relay was delivered or claimed
- `dueAt`: `armedAt + shipRecoveryMinutes`
- `heldAt`: set by **Hold**, scoped to `episodeKey`
- `state`: `armed`, `submitting`, `submitted`, `held` or `refused`
- `runId` and `refusal` (bounded text)

`PROMPTED_COMPLETION_OUTCOMES` gains two values, appended in this order: `operator_submitted`
(an operator's **Submit now** or **Accept intent and start workflow**) and `auto_submitted`
(Foreman's own submit at the end of the countdown, and nothing else). `PROMPTED_RECOVERY_REASONS`
gains `workflow_unstarted`. All three are appended under the append-only rule. Keeping the two
origins in separate ids means a count of `auto_submitted` measures only unattended submits.

**Submission.** One daemon function, `submitUnstartedWorkflow(sessionId, expected, origin)`, serves
the worker's auto-submit and the inbox's **Submit now**. It:

1. Recomputes `workflowUnstarted` from live state and compares `bindingId`, `workflowVersionId`,
   `episodeKey`, `generation`. For `origin: "foreman"` it also requires `mode: "auto"`,
   `now >= dueAt`, `heldAt === null`, `settledIdle(session, now, shipRecoveryMinutes)` since
   `armedAt`, and recomputes `foremanMayActLive` (as the ship-recovery claim does, `routes.ts:8605`).
2. In one transaction, compare-and-sets the **record**. The compare is the stored record's
   `episodeKey`, `generation` and `state` against what step 1 read; an absent record counts as a
   match for the same generation. The set moves it to `submitting`.
   - The operator origin may move a record from absent, `armed`, `held` or `refused`.
   - The Foreman origin may move it only from `armed`.
   - `submitting` and `submitted` always lose.

   That state transition is the single winner of any race. In the same transaction the
   generation's completion decision is settled with the origin's outcome (`operator_submitted`
   or `auto_submitted`):
   - **An unconsumed generation** (causes 3, 4, 5 and unknown) is consumed with that outcome, so
     Foreman's prompted pass then skips it as already handled.
   - **A generation that is already consumed** (`retired` for causes 1 and 2, `held` for cause 6)
     stays consumed. A second completion decision is recorded for the same generation with the
     new outcome and `previousOutcome` set to the earlier one. The earlier `retired` or `held`
     entry is not rewritten.
3. Calls `manager.enqueueSubmit(bindingId, { requestId })` with the deterministic
   `requestId = "unstarted:" + bindingId + ":" + episodeKey + ":" + generation`. The existing manual
   trigger key makes a replay idempotent (`manager.ts:2883-2907`), and `run_active` refuses a
   second run while one is open (`manager.ts:2972-2981`).
4. Records `submitted` with the run id, or `refused` with the reason (`intent_proposal_open`,
   `inactive_binding`, `incompatible_session`, `run_active`).

**Accept intent and start workflow** (cause 4) runs the existing accept-goal operation and then
`submitUnstartedWorkflow` with `origin: "operator"`, as one route. The button text names both
acts. A confirm line above it quotes the objective that will be frozen, so it is clear the
workflow starts on that accepted intent.

### 5.3 Who does what

```mermaid
flowchart LR
  S[Bound session settles idle] --> P{Foreman prompted pass}
  P -- check, complete --> C[claimCompletion: run starts]
  P -- retire / skip / hold --> U[workflowUnstarted classifier]
  U -- auto --> SH[Shepherd: one continuation or gap relay]
  SH --> R[(foreman_queues.workflow_auto_submit armed, dueAt)]
  R --> W[Worker at dueAt: claim route]
  W --> D[submitUnstartedWorkflow: CAS + enqueueSubmit]
  U -- notice or auto --> I[Inbox Stuck row + bind chip: countdown, Submit now, Hold, Accept intent and start]
  I -- Submit now / Accept --> D
  I -- Hold --> R
  D --> RUN[Workflow run; Personas judge intent conformance]
```

- **Foreman worker:** sends the precondition message through the shepherd (new recovery reason
  `workflow_unstarted`; cause 6 keeps `held_gaps`). It arms the record through the shepherd's
  existing claim route. At `dueAt` it calls the new claim route. It never touches SQLite.
  The shepherd's session gate (`heldGapRecoveryApplies`) admits only shipping kinds and
  workflow-owned plans today. For the `workflow_unstarted` reason only, it also admits an invited
  chat session that has an active `foreman_complete` binding. That covers a Dispatch-selected
  Workflow and, after R1, a chip-bound one. Resident sessions stay out and get the notice only.
  Every other reason keeps today's gate.
- **Daemon:** owns the record, the classifier's live inputs, the submit transaction, the Hold
  write, and the stall emission.
- **Dashboard:** draws the row and the chip from the stall facts and the session card. It
  never decides eligibility itself.

Continuation text (cause 1, 2, 3, unknown): *"This task's bound workflow, NAME vN, has not
started. Re-read the task objective. If the requested work is complete, verify it, register any
required workflow evidence, report completion and end the turn. If it is not complete, finish it
first. Do not commit, push, create a pull request or merge; the workflow owns publication."* It
reuses `workflowEvidenceRequirement` and the pre-PR authority boundary of `structuralPayload`.

Timing:
- **Cause 6:** the existing immediate gap relay arms the record, and auto-submit is due 20 minutes
  after delivery. That replaces the +40-minute second relay for a bound session.
- **Causes 1, 2, 3 and unknown:** the continuation is sent after one quiet window from the
  completion, so auto-submit is due about 40 minutes after the session went idle.
- **Any new completed generation re-evaluates:** if the continuation's turn completes and
  Foreman's normal pass claims, the run starts without the net. A new accepted human prompt
  opens a new episode, which clears a Hold and starts fresh.

### 5.4 Surfaces

- **Stall kind `workflow-unstarted`.** It is added to `StallKind` and checked in `detectStall`
  **before** `unfinished-work`, so a session gets one row. It is **not** added to `IDLE_STALL_KINDS`,
  so it stays an inbox row in the **Stuck** category.
  - Facts: `bindingId`, `workflowName`, `workflowVersion`, `cause`, `mode`, `dueAt`, `heldAt`,
    `refusal`.
  - Threshold: an armed auto row appears when it is armed. A notice row, or an auto result
    that is not yet armed, appears after `stallUnfinishedMinutes` and is drawn as a notice.
- **Inbox row** (`StuckCard`):
  - Copy names the workflow and the cause in plain words, for example "Its diff holds only plan
    files" or "Your 'do not open a PR' instruction is holding it".
  - Auto mode shows a live countdown ("Starts automatically in 12 min"), **Submit now** and **Hold**.
  - Notice mode shows **Submit now**, or **Accept intent and start workflow** for cause 4.
  - A held row reads "Auto-submit held for this instruction" and keeps **Submit now**.
  - A refusal shows its reason and keeps whichever action still applies.
  - A countdown row is not a click-to-dismiss status notice (AGENTS.md status-notice rule). It keeps
    the existing per-stall **Dismiss**, which hides the row and does not stop auto-submit. **Hold**
    is what stops it.
- **Bind chip** (`ConsoleDetail`, `WorkflowBindingDialog`): `workflowCompletionStall` gains the new
  causes and the countdown sentence; the dialog notice gains **Hold**. The cause-4 dialog keeps
  **Accept objective as is**, and the new combined action sits beside it.
- **Away alert:** the existing stall alert path (`AlertScope.stalls`) gains copy for the new kind.
  The stall fingerprint is keyed on `episodeKey` and `cause`, so it alerts once per episode, only
  while away.
- **Decision ledger and `foreman.log`:** one line each for `armed`, `submitted`, `held` and
  `refused`. Each line names its origin (`operator` or `foreman`). A submit is recorded through
  `recordCompletionDecision` with outcome `operator_submitted` or `auto_submitted` by origin.

## 6. Settings and defaults

| Setting | Owner and key | Default | Notes |
|---------|---------------|---------|-------|
| Feature flag `foreman-workflow-auto-submit` | `src/shared/feature-flag-registry.ts` | preview stage, then default-on in Phase 4 | Off: today's behaviour, except R1 and R3, which are bug fixes |
| **Auto-submit idle bound workflows** `autoSubmitUnstartedWorkflows` | Foreman config, `src/shared/protocol.ts` `ForemanConfigSchema`; session-settings key `foreman-auto-submit-unstarted-workflows`; Settings → Foreman → Safety | `true` | Protected: it enables an unattended action. Listed with the Foreman automation row in `docs/session-settings-inventory.md` |
| Grace period | Existing `shipRecoveryMinutes` (`foreman-ship-recovery-minutes`) | 20 min (1-1440) | One knob for "how long to leave a quiet agent alone" |
| Precondition sender | Existing `keepShipTasksMoving` | on | Off means no continuation, so the net stays in notice mode |
| Authority | Existing `enabled`, `mode`, `repoAllowlist`, invite | on, live, empty | Dry-run or untrusted: notice only, no countdown |
| Visibility | Existing inbox `stuck` category, `detectStalls`, `stallUnfinishedMinutes` | on, on, 20 | Turning stalls off hides the row; the bind chip still shows the state |

## 7. Failure modes

| Failure | Handling |
|---------|----------|
| Double submission (worker retry, two dashboards, worker and Submit now racing) | Deterministic `requestId` makes `enqueueSubmit` idempotent; `run_active` refuses a second run; the record's compare-and-set into `submitting` (5.2 step 2) is the single winner, whether or not the generation was already consumed |
| Foreman's normal claim and the net both fire for one generation | On an unconsumed generation, the net consumes it (`operator_submitted` or `auto_submitted`) in the same transaction as the record transition; `decidePromptedWrapup` then skips "already handled", and a claim in flight fails its own compare-and-set. If Foreman's claim wins first, its run is open, the classifier returns null, and the net's submit is refused (`run_active`). A retired or held generation is never claimed by Foreman, so only the net acts on it |
| Session resumes work during the countdown | `submitUnstartedWorkflow` requires settled idle since `armedAt`; a new completed generation re-classifies from scratch |
| Worker stopped or not leader | No auto-submit; the daemon still emits the notice row from its own state, labelled "Foreman is not running; submit manually" |
| Daemon restart | The record is persisted; `dueAt` is absolute; the passive state (R3) keeps the session classifiable |
| Binding archived, replaced or version changed mid-countdown | The claim compares `bindingId` and `workflowVersionId`; a mismatch records `refused` and clears the countdown |
| Intent card open (editable-intent preview) | `prepareSubmit` refuses `intent_proposal_open`; the row says so and links the card |
| Run capture fails | The normal run status shows the failure; the net does not retry the same generation; a new generation re-arms |
| Unknown delivery of the continuation | Treated as delivered for arming (as the shepherd treats unknown as spent), so a lost response cannot loop sends |
| Operator Hold | Persisted per `episodeKey`; only a new accepted human prompt clears it |
| Multi-repository binding | `enqueueSubmit` already fans out one run per repository target |
| Local-storage plan tasks | Excluded: their completion waits for the daemon publication receipt (`worker.ts:2844-2846`) |
| An empty diff (`empty` outcome) | Not a cause: nothing to review; unchanged |
| Flag or setting turned off mid-countdown | The classifier returns notice mode; the worker's claim refuses; the row drops its countdown |

## 8. Tests

Run single files with `node --test --import ./test/setup-state.mjs --import tsx <file>`.

- `test/foreman-wrapup-eligibility.test.ts`: chat or resident with `automaticBinding: true` is
  not `human_ended`; `automaticBinding: false` keeps today's results.
- `test/prompted-wrapup.test.ts`: a hooks-seen, confirmed passive idle session that is not
  `instrumented` is a `check` candidate; one with no confirmed state still skips.
- `test/prompted-wrapup-worker-e2e.test.ts`: a chip-bound chat completion claims its run; an
  artifact-only bound ship diff records `retired` with `bindingPending`.
- New `test/workflow-unstarted.test.ts`:
  - a table over every conjunct and cause;
  - mode forcing for each input: task-less, resident, dry-run, untrusted, and
    `autoSubmitEnabled: false`;
  - a Live, trusted, invited, task-owned cause-1 session classifies as `notice` while
    `autoSubmitEnabled` is false;
  - `stale_signal` only without both a fresh hook and a confirmed passive state;
  - `dueAt` arithmetic.
- `test/foreman-ship-shepherd.test.ts`:
  - a `workflow_unstarted` continuation for causes 1, 2, 3 and unknown, including a chip-bound
    chat session;
  - none for 4 and 5, none for a resident session, and no other reason for a chat session;
  - cause 6 arms on the first relay delivery.
- New `test/workflow-auto-submit-http.test.ts` (pattern: `test/ship-recovery-http.test.ts`):
  - the record compare-and-set's winner and loser, on both an unconsumed and an already-retired
    generation; a retired generation keeps its `retired` entry and gains a second decision with
    `previousOutcome`;
  - an operator submit records `operator_submitted`, and only a Foreman-origin submit records
    `auto_submitted`;
  - idempotent replay with the same `requestId`;
  - each refusal reason;
  - Hold persistence across a new generation in the same episode, and its reset on a new episode;
  - the combined accept-and-start route freezes the accepted objective.
- `test/stall.test.ts`, `test/stalled-section.test.ts`: `workflow-unstarted` precedes
  `unfinished-work`, is not an idle stall, and has a stable fingerprint across minutes.
- `test/workflow-completion-stall.test.ts`: chip text for each cause and the countdown.
- Settings: `test/session-settings-inventory.test.ts`, `test/typed-settings-owners.test.ts`,
  `test/mcp-settings.test.ts`.
- Migration: an existing database opens and gains the nullable column.
- Playwright `e2e/specs/workflow-unstarted-inbox.spec.ts` (fake agents, no model tokens):
  - Bind a published preview workflow at Foreman Complete, with Foreman Live and the repository
    trusted. Notice mode then comes from `autoSubmitEnabled`, not from a dry-run fixture.
  - Retire an artifact-only completion through the fake Stop hook.
  - Assert the Stuck row names the workflow and cause.
  - **Submit now** starts a run and the row clears.
  - A second case: **Hold** shows the held state, and the run does not start after the lowered
    grace period.
  - A third case: cause 4 shows **Accept intent and start workflow**, and the run's Intent tab
    shows the accepted objective.
  - With `shipRecoveryMinutes` lowered to 1, a fourth case drives the continuation delivery
    and the claim through their real routes, as `foreman-recovery-posts-once.spec.ts` does. It
    asserts the countdown text and the automatic run start. The e2e suite never runs the live
    worker; `test/prompted-wrapup-worker-e2e.test.ts` covers the worker's due-time pass.
- `npm run typecheck`, `npm run lint`, `npm run konsistent` each phase. `npm run build` and the
  named specs for UI phases. Full suites run in CI.

## 9. Phases

[phased-plan.md](phased-plan.md) holds the implementation phases, and each phase has its own file.
The phased plan merges this plan's original classifier-and-routes phase with its inbox phase
into one vertical slice, so no route ships without a caller. It moves the Hold route and the
setting to the auto-submit phase, where they first mean something.

| Phase | Scope | Depends on | UI |
|-------|-------|------------|----|
| 1. Root fixes ([phase-1-root-fixes.md](phase-1-root-fixes.md)) | R1 and R3 | the planning PR | none |
| 2. Unstarted-workflow notice ([phase-2-unstarted-workflow-notice.md](phase-2-unstarted-workflow-notice.md)) | classifier, record column, appended ids, `submitUnstartedWorkflow` (operator), submit-now and accept-and-start routes, R2, flag, stall kind, inbox row, bind chip, away alert, the Playwright manual cases | Phase 1 | yes |
| 3. Auto-submit after grace ([phase-3-auto-submit.md](phase-3-auto-submit.md)) | setting, shepherd continuation, cause-6 arming, Foreman claim route, Hold, worker due-time pass, countdown, the Playwright countdown and Hold cases | Phase 2 | yes |
| 4. Default-on ([phase-4-default-on.md](phase-4-default-on.md)) | flag stage, docs, the "what's new" question | Phase 3 merged and soaked | yes (visible default) |

Phase 2 is usable on its own: every cause becomes visible and one click starts the run, before
anything is automatic.

## 10. Assumptions and open risks

| Assumption | Confidence | If wrong | Check |
|------------|-----------|----------|-------|
| No workflow-manager path writes `task.workflowId` when a binding is attached from the chip | Verified during phasing: no binding path writes it; `tasks.ts:5245` is the generic patch only | R1 is required | Phase 1 test binds a chat task and asserts the block is gone |
| `planPublicationContext` answers for any task kind, not only plans | Verified during phasing: `manager.ts:2283-2321` resolves the active binding for any live session | (closed) | Phase 1 test |
| A manual submit captures the session's registered workflow evidence the same way a Foreman claim does | 60%: the manual path uses a `manual:` evidence group and stages uploads; the Foreman claim validates a registered continuation packet | Auto-submitted runs could lack staged evidence | Phase 2 acceptance check; if it differs, the net passes the registered locators through the existing evidence path |
| The e2e fixtures can run the Foreman worker with a lowered grace period | Resolved during phasing: they cannot; specs drive the worker's own routes instead | (closed) | Phase 3 drives the claim route in Playwright and covers the worker pass in `test/` |
