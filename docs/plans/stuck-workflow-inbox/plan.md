# Stuck workflow runs in the Attention Inbox

## Goal

Any workflow run that cannot move without a person appears in the Attention Inbox as one card,
with the run's recovery moves on the card. It appears immediately for a hard block. For a wait
that should have cleared by itself, it appears after a bounded stall threshold. The card leaves
the moment anything else moves the run: a Resident such as Agent Shepherd or Sidekick, Foreman,
MCP `trigger_workflow_action`, the Runs page, the session Workflows tab, or the headless pane.
The Inbox, Need You, tray and dock counts update with it.

The rule is derived from run state and recovery metadata, never from per-error hooks. A phase
added later is covered by the same rule, without anyone remembering to wire it.

## Why

**Today no workflow row kind exists in the Attention Inbox.** A blocked run reaches the Inbox only
indirectly. `WorkflowRecoveryNotifier` (`src/server/workflows/recovery-notifier.ts`) sends the
owning session a hidden note. That agent then has to file a `request_input` question itself.
This misses most stuck runs:

- **Most blocked phases never produce a question.** Their main move is a fresh-capture Resubmit,
  which `dashboardOnlyReason` (`src/shared/workflow-recovery-moves.ts`) marks dashboard-only. That
  makes `recoveryChoices.ask` null, and the agent is told not to ask. The same applies to
  `judge_repair_limit` (Skip judge is dashboard-only) and to every phase with no runnable move.
- **A question depends on the agent complying.** A busy, compacted or misbehaving agent, or one
  at the 10-open-question cap, files nothing. The note is never re-sent for the same stop.
- **Waits that stop moving are invisible.** Nothing watches how long a run sits in `capturing`,
  `running`, `waiting_for_pr`, `waiting_for_inspector` or `waiting_for_evidence_readiness`.
- **"Workflow run parked" rarely reaches the Inbox.** That Stuck rule is an idle *session*
  stall, so Idle's Stalled section draws it, not the Inbox. It covers only
  `waiting_for_session` and `waiting_for_new_head`.
- **The copy promises something the dashboard does not have.** The `grant_operator_only` refusal and
  `docs/workflows.md` both say the operator "can grant rounds there" in the Inbox, but only the
  headless pane (preview) offers it.

## Settled decisions

The task was dispatched with Grill me first. Three rounds of decision forms settled these
before drafting. Each answer is the operator's own; text the operator wrote in is quoted.

| # | Question | Operator's answer |
| --- | --- | --- |
| R1.1 | Who files the card? | The daemon files one run-keyed card. The session still gets the note but no longer files its own recovery ask while the flag is on. |
| R1.2 | Single rule | Extend `workflowRunWaitsOnOperator` with a stall clause, and make every surface read it. |
| R1.3 | Stall threshold | One operator setting in Settings > Inbox, default 15 minutes. |
| R1.4 | Stall clock and a working session | Written in: "If a session is working, then there's nothing to report ... we should reset it if the session is actively working." The clock **resets** while the owning session works. |
| R1.5 | Card actions | Every move `recoveryChoicesFor` offers, including dashboard-only ones (Skip judge, fresh capture), plus Open run. |
| R1.6 | Cancel on the card | Written in: "cancel the run and tell the agent to create a PR in one selection. There does not need to be a confirmation, the inbox is sufficient confirmation." |
| R1.7 | Overlap with Stuck and Idle | The workflow card owns the run. The parked-run Stuck row is not drawn for it, and Idle's Stalled card points to the workflow card. |
| R1.8 | Category and counts | A new **Workflow runs** category in Settings > Inbox, counted once per run in to answer, Need You, tray and dock. |
| R1.9 | Dismiss | Hides this stop only (run, phase, round and offer). A new stop shows again. Remind me later is offered too. |
| R1.10 | Someone else unsticks it | The card withdraws immediately. The actor and the move are recorded in run history only. |
| R1.11 | Alerts | Note: "This can be a setting. But the default should be C. never push a desktop alert for any of these." |
| R1.12 | Resident grace | None. Show immediately and let auto-withdrawal clean up. |
| R1.13 | Session gone | Written in: "If the session is gone, the card shouldn't exist anymore ... The workflow is useless without a session." |
| R2.1 | A plain Cancel as well? | No: **Cancel and open PR** is the only cancel. |
| R2.2 | What Cancel and open PR sends | A fixed Mission Control message: the run was cancelled, so push and open the PR (or update one), and the workflow no longer owns publication. Note: "it should use the pull request action that already exists ... The PR skill is what I mean. So if the user has changed the PR skill, it should still use that skill." |
| R2.3 | Confirmations on other moves | Drop yes/no confirmations everywhere on the card. Keep only real inputs: the round count for Grant and the evidence packet for a fresh capture. |
| R2.4 | Run whose session is gone | Leave the run as it is (Runs page, Reattach still possible), and withdraw any open card. |
| R2.5 | `conversation_changed` | Counts as gone: no card. |
| R2.6 | Alert setting shape and digest | Off (default) / Hard blocks / Hard blocks and stalls. The Away digest lists cards by default. |
| R2.7 | Hard block while the session works | Show it. |
| R2.8 | Self-healing blocks | Surface only once automatic recovery is exhausted or stalled. |
| R2.9 | Owed waits that are not `blocked` | Immediate, as hard blocks. |
| R2.10 | Phases with no runnable move | The cause, the specific fix control or Settings link, Cancel and open PR, and Open run. |
| R2.11 | Failed runs | A card while the session is live: Run again, Tell it to open a PR, Dismiss. |
| R2.12 | Stall scope | Every open status that is not `blocked`. |
| R2.13 | Flag and the old ask path | A new preview flag. While it is on, `recoveryChoices.ask` is null and the note says the operator was asked in the Inbox. The ask path is deleted when the flag retires. |
| R3.1 | Binding after Cancel and open PR | **Detach the binding entirely.** |
| R3.2 | Nothing to publish | Probe the checkout, and relabel the action **Cancel run** when there is nothing to publish. |
| R3.3 | Session that cannot take messages | A plain **Cancel run** in its place, plus the other moves and Open run. |
| R3.4 | Task with runs in several repositories | Only that run and that repository's PR. Other runs keep their own cards. |
| R3.5 | Headless pane | The same rule, counts and actions: extend `workflow-fixes` with Cancel and open PR and the new card moves. |
| R3.6 | Asks already filed when the flag turns on | Withdraw them ("replaced by the workflow card") and show the daemon card. |

The first plan review (revision 1) settled five more details. The draft had derived them, and
the operator confirmed or changed each:

| # | Question | Operator's answer |
| --- | --- | --- |
| P1 | Plain **Cancel run** (nothing to publish, or a session that cannot take messages): what happens to the binding? | **Detach the binding as well**, like Cancel and open PR. Every cancel on the card detaches. |
| P2 | **Tell it to open a PR** on a failed run: detach the binding? | Yes. It is the same operation as Cancel and open PR, without the cancel. |
| P3 | Today's desktop alerts (run turning blocked or failed, uncertain delivery, Inspector enablement) | While the flag is on, they follow the new alert setting, so by default they stop (`src/shared/alerts.ts`). |
| P4 | Waits with a known wake time | The stall clock starts from the wake time. Examples are a Local Inspector `retry_wait` deadline, `inspector_review_backoff` and evidence-mapping retry delays. A Local Inspector wait whose deadline is days away does not trip the 15-minute threshold. |
| P5 | Can agents run Cancel and open PR? | **Yes.** MCP `trigger_workflow_action` gains `cancel-and-publish`. Residents and sessions with Control other sessions can run it, and the `recovery_move` event records them as the actor. |
| P6 | After the plan | Create a phased implementation plan. |

Review of the planning pull request (revision 3) tightened these contracts without changing a
decision above:

- The verdict carries `since` and a fixed `cause`, never an elapsed time. Clients format the
  duration.
- The projector republishes when any stamped fact changes, including `publishable`.
- The server decides whether Cancel and open PR publishes, from a fresh checkout probe. The
  card's label is advisory.
- The PR handoff is durable, through `workflow_publish_handoffs`, with a retrier that does not
  depend on the verdict.
- The "Hard blocks and stalls" alert setting gets a stall alert source, and owed verdicts alert
  as hard blocks.
- The flag-off promise is stated as no change in behaviour, listing the always-present
  additions.
- Every dashboard-visible change names a Playwright spec.

## Failure-mode inventory

The statuses come from `WORKFLOW_RUN_STATUSES` (`src/shared/workflow.ts`), the phases from
`WORKFLOW_RUN_PHASES` (`src/shared/workflow-lifecycle.ts`), and the recovery policies from
`WORKFLOW_PHASE_RECOVERY` (`src/server/workflows/recovery.ts`).

The **Today** column says whether anything reaches the Attention Inbox now:

- **Q** means only if the live agent files a question (Path A, the notifier).
- **None** means nothing reaches it.
- **Idle** means Idle's Stalled card, not the Inbox.

The **Card** column is the new class:

- **Hard** means immediate.
- **Owed** means immediate (R2.9).
- **Stall** means after the stall threshold.
- **Failed** is a failed run whose session is live.
- **Auto then hard** means hard once automatic recovery is exhausted or stalled.
- **-** means no card.

### Blocked phases (status `blocked`)

| Phase | Today | Card | Moves on the card (plus Open run; Cancel and open PR unless noted) |
| --- | --- | --- | --- |
| `capture_error` (retryable code) | Q | Hard | Retry capture (`retry-repository-capture`), Grant rounds or Fresh round |
| `capture_error` (other) | None | Hard | Fresh resubmit (evidence packet input) |
| `capture_interrupted` | None | Auto then hard | Resubmit once the readiness rule stops healing it |
| `check_cleanup_unresolved` | None | Auto then hard | Resubmit once `resumeClearedCheckCleanup` stops clearing it |
| `command_action_required` (permission or allowance) | Q | Hard | Retry |
| `command_action_required` (credential repair) | None | Hard | Cause and link to the credential's settings page; Retry once repaired |
| `command_action_required` (Local Inspector snapshot) | None | Hard | Fresh resubmit |
| `infrastructure_error` | Q | Hard | Retry |
| `provider_token_exhausted` | None | Hard | Cause and link to the provider's settings; Retry |
| `delivery_blocked` (Inspector feedback) | Q | Hard | Recheck Inspector |
| `delivery_blocked` (other) | None | Hard | Cause only |
| `delivery_refused` (redeliverable) | Q | Hard | Retry delivery |
| `delivery_refused` (other) | None | Hard | Cause only |
| `delivery_uncertain` | None | Hard | Mark delivered, Discard and start a new round |
| `delivery_prepare_error`, `delivery_recovery_error`, `pr_handoff_prepare_error` | None | Hard | Fresh resubmit |
| `external_artifact_mismatch` | None | Hard | Cause only (a manual round is refused for an external run) |
| `image_evidence_capture` | None | Auto then hard | Fresh resubmit once `preparationRecovery` is stalled or exhausted |
| `evidence_reconciliation_error` | None | Auto then hard | Recover evidence, or Resubmit, after the 30 s and 120 s mapping retries |
| `pull_request_draft_capture` | None | Auto then hard | Resubmit once the PR-draft repair limit (3) is spent |
| `pull_request_draft_preflight_exhausted` | None | Hard | Fresh resubmit |
| `preflight_refinement_exhausted` (legacy) | None | Auto then hard | Resubmit once the readiness sweep gives up |
| `resumption_failed` | None | Hard | Fresh resubmit (already past 8 identical or 32 consecutive failures) |
| `round_limit` (gave up, under the allowance) | Q | Hard | Grant rounds (count input) |
| `round_limit` (allowance at maximum) | None | Hard | Cause only |
| `judge_repair_limit` | None | Hard | Skip judge and continue (`set-nodes-disabled`) |
| `session_action_blocked` | Q or None | Hard | Retry when recoverable or redeliverable, otherwise Resubmit |
| `stale_capture` | None | Hard | Fresh resubmit |
| `unchanged_evidence_exhausted`, `unchanged_repository` | Q | Hard | Resubmit unchanged |
| `inspector_disabled` | None | Hard | Link to the repository's Inspector grant; Recheck Inspector |
| `inspector_pr_closed` | Q | Hard | Recheck Inspector |
| `inspector_findings` (blocked) | None | Hard | Grant rounds when the run gave up, otherwise cause only |
| `inspector_head_mismatch`, `inspector_pr_switch_refused`, `inspector_gate_context_invalid` | None | Hard | Fresh resubmit |
| `session_disappeared` | None | - | No card (R1.13). Run left as it is (R2.4). |
| `conversation_changed` | None | - | No card (R2.5). |

### Open statuses that are not blocked

| Status and phase | Today | Card | Moves |
| --- | --- | --- | --- |
| `waiting_for_session`, manual or Preview (does not resume itself) | Idle, after 20 min | Owed | Resubmit, Continue, Tell it to push |
| `waiting_for_session`, auto and live | Idle, after 20 min | Stall | Continue, Tell it to push, Resubmit |
| `waiting_for_action`, `needs_operator` or `pull_request_wrong_*` | None (headless Needs you only) | Owed | Continue (message box), Resubmit |
| `waiting_for_action`, other reasons | None | Stall | Continue |
| `waiting_for_new_head` | Idle, after 20 min | Stall | Tell it to push (when unpushed commits exist), Continue, Recheck Inspector |
| `waiting_for_pr` | None | Stall | Prepare PR, Recheck Inspector, Continue |
| `waiting_for_inspector` | None | Stall | Recheck Inspector |
| `waiting_for_evidence_readiness` | None | Stall | Retry readiness, Override readiness |
| `capturing` (all three phases) | None | Stall | Resubmit (fresh capture) |
| `running` (`activating`, `persona_review`, Local Inspector `retry_wait`) | None | Stall (scheduled waits from their wake time) | Retry, Resubmit |

### Terminal statuses

| Status | Today | Card | Moves |
| --- | --- | --- | --- |
| `failed` (`failed_outcome`, `invalid_version`, `missing_workflow_version`, `session_action_parallel_unsupported`) | Desktop alert only | Failed | Run again, Tell it to open a PR, Dismiss |
| `completed`, `cancelled` | - | - | No card |

## Design

### 1. One verdict, computed by the daemon

A new shared module, `src/shared/workflow-attention.ts`, defines the verdict:

```ts
type WorkflowAttention = {
  need: "hard" | "owed" | "failed" | "stall";
  stopKey: string;
  since: number; // for a stall, when the stall clock started
  cause: string; // fixed for the stop, and never contains a duration
};
```

The verdict carries no elapsed time. A card or the headless pane renders "for 22 minutes" from
`since` and its own clock. That is formatting, not a decision, so it cannot make two surfaces
disagree about whether a card exists.

`workflowRunAttention(summary, ctx)` is pure. It takes the run summary and a context: `now`, the
stall threshold, the owning session's liveness and working state, and any scheduled wake time.
It returns the verdict or null:

1. **Null when the session is gone.** That covers a binding that is not `active`, a missing or
   exited session, a `noteKey` mismatch, `session_disappeared` and `conversation_changed`.
2. **Null while automatic recovery is still working.** `workflowPreparationRecovery(...)` is
   `pending`, a `WORKFLOW_RESUMPTION_RULES` self-healing phase is still inside its rule, or
   mapping retries are not yet spent.
3. **Hard** for `blocked`.
4. **Owed** for the current `workflowRunWaitsOnOperator` arms: an operator action wait, or
   `waiting_for_session` that does not resume itself.
5. **Failed** for `failed`.
6. **Stall** for any other open status. The clock starts at the latest of three times: the
   run's last state change (`updatedAt`), the owning session's last activity
   (`Session.lastActivity`, the clock the Stuck rules already use), and the scheduled wake time. While the session is `working`, the verdict is null and the clock
   starts again (R1.4). The stall fires once it has run longer than the threshold.

`stopKey` is the recovery offer identity `recoveryChoicesFor` already uses (run, phase, round,
offer). Stalls use `run:stall:status:phase:round`. Dismissals, snoozes and card identity are
keyed on it.

**`workflowRunWaitsOnOperator` becomes this verdict's boolean (R1.2).** The daemon stamps
`attention` onto `WorkflowRunSummary`. The predicate returns `attention != null` when the field
is present, and falls back to today's state rule for a summary from an older daemon. All of
these read that one predicate:

- the dashboard Inbox fold;
- `computeInboxFigures` (tray, dock, `mctl`);
- headless `/dispatch/inbox`;
- the Line strip and the Review drawer.

`workflowRunAttentionSplit` keeps its two figures. "Needs you" becomes runs with attention, and
"stalled" stays blocked runs whose session is gone. The strip now counts stalls and failed runs,
and stops counting gone-session runs as owed. That count change is intended and called out in
the docs.

**Re-evaluation.** `WorkflowAttentionProjector` in `src/server/workflows/` re-evaluates a run in
three cases:

- on every `publishRun`, the hook the notifier already uses;
- on every owning-session state change;
- on the manager's existing 15-second maintenance tick (`startEngineAndMaintenance`), the one
  timer that already asks "has the bound session stopped?". The tick is the only thing that can
  notice a stall threshold being crossed.

It republishes `workflow_run_upsert` only when a fact it stamps changes: the verdict's `need`,
`stopKey`, `since` or `cause`, or the `publishable` fact (section 3). None of these change with
time alone, so a long stall does not republish on every tick. Clients never decide anything from
a clock, so the dashboard, the headless pane and the tray agree on which cards exist.

### 2. Moves: one builder, every surface

`workflowAttentionMoves(detail, facts)` in `src/shared/workflow-recovery-moves.ts` builds the
card's moves. It reads the verdict from `detail.summary.attention`, and `facts` carries
`publishable` and `canMessage`. It extends `recoveryChoicesFor`, which today covers only `blocked`, to
owed, stalled and failed runs. The Runs page, `get_workflow_run`, the Inbox card and the headless
fixes list all read it, so labels and order match everywhere.

- **Dashboard-only moves become runnable from the card (R1.5):**
  - **Fresh capture** takes the evidence packet as an inline input on the card, using the Runs
    page's evidence composer component.
  - **Skip judge** runs `set-nodes-disabled`. This also fixes `judgeSkipChoice` claiming that no
    typed action runs it.
  - **Mark delivered / Discard** run `workflow-deliveries/:id/resolve`.
- **No yes/no confirmations on the card (R2.3).** Only Grant rounds (a count input, defaulting
  as the Runs page does) and Fresh capture (the evidence packet) take input. The Runs page keeps
  its own confirmations.
- **Session moves the card can already make** reuse `POST /api/sessions/:id/inbox-message` and
  its fixed words: Continue and Tell it to push. Continue and Tell it to push are drawn only when
  the session can take messages.
- **Settings links (R2.10)** come from a per-phase map beside `BLOCKED_PHASE_CLAUSES`, for
  example `inspector_disabled` to Settings > Trust and `provider_token_exhausted` to the
  provider's settings. A phase with no entry shows its cause only.
- **Open run** opens the run in the Runs page.

### 3. Cancel and open PR

The new route is `POST /api/workflow-runs/:id/cancel-and-publish {requestId, publish?: boolean}`,
backed by a new manager operation `cancelAndPublish`. It is idempotent by `requestId`.

1. **The server decides whether to publish.** `publish` defaults to true. The card's one cancel
   move sends `{requestId}` only. An explicit `publish: false`, for example from an MCP caller
   that wants a plain cancel, opts out. At request time the server probes the checkout afresh:
   commits the remote has not seen, through `readUnpushedCommits` (`src/server/git/unpushed.ts`),
   or a dirty working tree, through the `git status --porcelain` probe in
   `src/server/workflows/unchanged-repository.ts`, extracted into a shared helper. It publishes
   only when `publish` is not false, the probe finds work, and `canMessage` is true. The
   response reports whether it published, and why not.
   - **The label is advisory (R3.2).** The card labels the move from a cached `publishable`
     fact that the projector keeps fresh on its tick, for runs with a verdict only, and
     republishes when it flips (section 1). Rendering a card never reads the checkout. Because
     the server probes again, a stale label cannot drop work. A **Cancel run** click on a tree
     that has since gained commits still hands the agent the PR packet.
   - **When there is nothing to publish,** the action is labelled **Cancel run**. It cancels the
     run and detaches the binding, and nothing is queued (P1).
   - **When the session cannot take messages** (`canMessage` is false), the action is also
     **Cancel run** (R3.3). It cancels and detaches, and nothing is queued (P1).
2. **Build the PR packet the way the PR stage does (R2.2).**
   - The packet uses the session's resolved `PULL_REQUEST_SKILL` command and the built-in
     `pull-request` session action (`PULL_REQUEST_SESSION_ACTION_ID`), so an operator's
     customised PR skill or action is honoured.
   - It is rendered through `renderPrHandoff` (`src/server/workflows/feedback.ts`), with the
     run's reviewed pull request when one exists. `reviewedPullRequest` is already optional, and
     without it the packet falls back to the binding's repository slot, so a run cancelled
     before review publishes the checkout as it stands. The strict `preparePr` preconditions
     (Inspector gate, latest submission) do not apply. `cancelAndPublish` calls the renderer
     directly.
   - A fixed Mission Control preface says the operator cancelled the run and detached the
     workflow, that the workflow no longer owns publication, and that the agent should push and
     then open or update the PR with the skill. This overrides a plan task's "the workflow owns
     the PR" handoff, explicitly.
3. **Detach the binding (R3.1).** `store.archiveBindingAndCancel` cancels this run and archives
   this binding only (R3.4). It records the ended reason `operator_cancel_and_publish`, or
   `operator_cancel` for a plain Cancel run. Both values are appended to
   `WORKFLOW_RUN_ENDED_REASONS`.
4. **Hand the packet off durably.** In the same transaction as step 3, the operation writes a
   row to a new table, `workflow_publish_handoffs`. The row holds the run id, the `requestId`
   (unique), the session id, the `noteKey`, the rendered packet, an outcome (`none`, `pending`,
   `queued` or `abandoned`) and the attempt count. A repeated `requestId` returns the stored
   outcome. The packet is then submitted to the session through `PendingTurnManager`'s durable
   outbox (`src/server/pending-turns.ts`), as Mission Control's words, so it never becomes the
   session's Goal, and the row becomes `queued`. A failed submit leaves it `pending`.
   `PublishHandoffRetrier`, driven by the manager's 15-second maintenance tick, retries pending
   rows. It reads only that table and the session registry, never the verdict or the binding,
   because by then the run is ended and its binding is archived. A row whose session was
   evicted, or whose `noteKey` no longer matches, becomes `abandoned` and records a
   `publish_handoff_abandoned` run event. Every attempt is recorded in run history.

**Tell it to open a PR** on a failed run runs steps 2 to 4 without the cancel (P2).

**Agents can run it too (P5).** `trigger_workflow_action` in `src/shared/workflow-mcp.ts` gains
`cancel-and-publish`, which proxies to the same route as every other action. It follows the
existing ownership and Control other sessions checks, and the `recovery_offer_stale` refusal
for an offer the run has moved past.

### 4. The Inbox card

- **Fold row.** A new `AttentionItem` kind, `workflow_run`, goes in `src/shared/inbox/fold.ts`,
  modelled on `pipeline_halt` (a server-derived, run-level row with inline verbs).
  - Its id is `workflow-run:<runId>`.
  - It carries the summary, the attention and the moves.
  - It sits after `session_reviews` and before `session_control_request` in
    `INBOX_SECTION_ORDER`.
  - Hard, owed and failed rows sort before stalls. Within a class, rows sort oldest `since`
    first.
  - The row claims its session from the `session_blocked` backstop, so the
    `total >= need you` invariant holds.
- **Category (R1.8).** `workflowRuns` joins `INBOX_CATEGORIES` and `INBOX_CATEGORY_OF_KIND`. It
  is published as `inbox.categories.workflowRuns` and is on by default. Each row counts one in
  `total`, `need you`, the tray, the dock and the headless banner.
- **Card.** The card is `WorkflowRunCard.tsx`, drawn in `AttentionInbox.tsx` and the split view.
  It shows:
  - the workflow name and the session's name;
  - the repository, for a task with runs in several repositories (R3.4);
  - the cause sentence (`blockedPhaseClause`, or a stall sentence such as "waiting for the pull
    request"), and for a stall the elapsed time the card renders from `since`, as in "for 22
    minutes";
  - the round budget when relevant;
  - the moves, then Open run, Remind me later and Dismiss.

  A failed move shows its error under the card, as Stuck rows do. A move that succeeds changes
  the run, the projector clears or rekeys the verdict, and the card leaves, or is replaced by
  the next stop's card.
- **Dismiss and Remind me later (R1.9).**
  - Both are keyed by `stopKey`, through `src/server/attention-dismissals.ts` and
    `src/server/attention-snoozes.ts`. Dismissals are already generic (`itemId` plus an
    occurrence). Snoozes take a `rule` from `ATTENTION_SNOOZE_RULES`, so that list gains
    `workflow-run`.
  - A new stop has a new key, so it shows again.
  - Snoozed workflow rows appear on the Snoozed tab with Show now, as Stuck rows do.
  - Both are deleted when the run ends or its session is evicted.
- **Session control requests are untouched.** Questions agents file stay in `session_reviews`.

### 5. Automatic withdrawal and attribution

Withdrawal is not a separate path. The card exists exactly while the verdict does. Any actor's
move changes the run, `publishRun` runs the projector, the verdict clears or gets a new
`stopKey`, and `workflow_run_upsert` carries it to every window, the headless pane and the
figures. That holds whether the actor is a Resident, Foreman, MCP, the Runs page or the headless
pane.

A session that starts working clears a stall verdict the same way, through the session-state
re-evaluation.

**Attribution (R1.10).** Every recovery route records a `recovery_move` run event with these fields:

- `move`;
- `actor`: `operator`, `session:<id>`, `resident:<name>` or `foreman`;
- `surface`: `inbox`, `runs`, `session-tab`, `mcp`, `headless` or `foreman`.

Today's `headless_fix_run` event is the precedent. The card shows no notice when it withdraws.

### 6. The notifier, Stuck, Idle and alerts

- **Notifier (R1.1, R2.13, R3.6).** With the flag on, `recoveryChoicesFor(...).ask` is null.
  - `recoveryNoteText` gains a sentence telling the agent that the operator has been asked in
    the Mission Control Inbox, and that it should not file a recovery question.
  - When the flag turns on, the notifier withdraws every open marked ask with "Replaced by the
    workflow card in the Inbox".
  - The 409 `recovery_offer_stale` refusal stays for agents still on the old path.
- **Stuck and Idle (R1.7).** In `src/shared/stall.ts`, a session whose parked run has a
  workflow verdict does not raise `workflow-parked`. Idle's Stalled card (`StalledTileFacts.tsx`)
  replaces its run facts with "In your Inbox" and a link that opens the Inbox on that card.
  "Idle with work open" and the other rules are unchanged.
- **Alerts (R1.11, R2.6, P3).** A new setting, `inbox.workflowRuns.alerts`, takes `off` (default),
  `hard` or `all`. While the flag is on:
  - `hard` delivers today's workflow alerts (a run turning blocked or failed, an uncertain
    delivery, Inspector enablement) and the new verdict alert for an owed run, since owed waits
    are treated as hard blocks (R2.9).
  - `all` also delivers the verdict alert for a stall.
  - The verdict alert, `workflow-attention`, is a new arm of `detectAlerts`
    (`src/shared/alerts.ts`). It fires when a run gains an owed or stall verdict, or that
    verdict's `stopKey` changes, comparing `attention` between snapshots. Hard and failed
    verdicts already raise today's alerts, so it does not repeat them. The parked-run Stuck
    alert is not a source, because the card suppresses it for runs with a verdict. With the
    flag off, summaries carry no `attention`, so the arm never fires.
  - One shared filter applies the setting at the two desktop delivery points,
    `src/web/useNotifier.ts` and the Away watcher's notifications. The Away digest buffer keeps
    every alert, so the digest lists workflow cards whenever the Workflow runs category is on.
- **Stall threshold (R1.3).** `inbox.workflowRuns.stallMinutes`, default 15, range 5 to 240.

The three settings follow the setting onboarding contract (`CONTRIBUTING.md`, "Onboard a setting"):

- the control entry in `src/shared/settings-controls.ts`;
- the owner adapter, with operator-only write and session read;
- the coverage inventory.

### 7. Headless parity (R3.5)

- `src/shared/home-dispatch-inbox.ts` reads the same predicate, so Needs you includes owed,
  stalled and failed runs.
- `src/server/home-dispatch/fix-offer.ts` lists `workflowAttentionMoves` instead of
  `recoveryChoicesFor`.
- `POST /dispatch/workflow-fixes` accepts the new fix ids, including `cancel-and-publish` and
  `skip-judge`.
- Fresh capture with an image evidence packet stays listed with its reason in the pane. A
  terminal pane cannot compose a packet. This is the one move the pane cannot run.
- The `headless_fix_run` event becomes a `recovery_move` event with `surface: "headless"`.

### 8. Flag

`workflow-inbox-cards` is a preview flag, per `docs/feature-flags.md`. With it off, no behaviour
in this plan changes: no verdict stamp, no `publishable` fact, no fold row, no category, no
notifier change, no stall suppression, no alert gating, no `cancel-and-publish` route and no
`recovery_move` events (headless fixes keep recording `headless_fix_run`). Today's behaviour is
unchanged.

A few additions are always present because they are inert on their own:

- the optional `bindingState` and `wakeAt` summary fields, which nothing reads while the flag is
  off;
- the empty `workflow_publish_handoffs` table, created by its migration;
- the dirty-tree helper extracted from `unchanged-repository.ts`, a refactor with no change in
  behaviour.

When the flag retires, the agent ask path is deleted:

- `recoveryChoices.ask`;
- the `request_input` recovery marker registration;
- `withdrawStale`.

## Flow

```mermaid
flowchart LR
  A[Run state change<br/>publishRun] --> P[WorkflowAttentionProjector]
  S[Session state change] --> P
  T[15 s maintenance tick<br/>stall threshold] --> P
  P -->|stamped facts changed| U[workflow_run_upsert<br/>summary.attention]
  U --> F[Inbox fold<br/>workflow_run row]
  U --> G[computeInboxFigures<br/>tray, dock, mctl]
  U --> H["/dispatch/inbox<br/>headless Needs you"]
  F --> C[Card moves]
  H --> X["/dispatch/workflow-fixes"]
  C --> R[Run routes<br/>resubmit, retry, grant, skip,<br/>cancel-and-publish]
  X --> R
  M[Resident, Foreman,<br/>MCP, Runs page] --> R
  R --> A
```

Every actor ends in the same run routes, and every route ends in `publishRun`. So withdrawal
needs no list of actors: the verdict recomputes and the card follows it.

## Verification plan

Each implementation phase proves its part:

- **Verdict (unit, `test/`).** A table test of `workflowRunAttention` over every row of the
  inventory above:
  - gone-session nulls;
  - self-healing holds;
  - stall clock reset while working;
  - scheduled wake times;
  - `stopKey` stability.

  Also a test that `workflowRunWaitsOnOperator` agrees with the verdict and falls back for a
  summary without `attention`.
- **Projector (unit).** It republishes only when a stamped fact changes, including a
  `publishable` flip, and never for time alone. The sweep crosses the threshold exactly once. A
  session starting work clears a stall.
- **Moves (unit).** `workflowAttentionMoves` labels and order match `recoveryChoicesFor` for
  blocked runs. Owed, stall and failed moves are tested, and so is the `publishable` relabel.
- **Cancel and open PR (in-process HTTP).**
  - It cancels and archives only that binding.
  - It queues a packet naming the session's resolved PR skill.
  - It is idempotent by `requestId`.
  - When the fresh probe finds nothing, or the session cannot take messages, it cancels and
    detaches and queues nothing. A stale **Cancel run** label on a tree with new commits still
    publishes.
  - A failed submit is retried by `PublishHandoffRetrier` after the binding is archived, and
    abandoned when the session is gone.
  - MCP `trigger_workflow_action` `cancel-and-publish` reaches the same route, with ownership
    and Control other sessions checks.
- **Fold and figures (unit).** The section order holds, the category filters, `total >= need you`
  holds, dismiss and snooze work by `stopKey`, and parked-run Stuck rows are suppressed.
- **Notifier and alerts (unit).** `ask` is null with the flag on, and the open asks are
  withdrawn when it turns on. `workflow-attention` fires once per owed or stall `stopKey`, and
  the filter delivers owed under `hard` and stalls only under `all`.
- **Headless (unit).** The inbox and fixes list agree with the dashboard moves.
- **E2E (`e2e/specs/`).** The faked agent binaries spend no tokens. The specs cover:
  - a blocked run's card appearing;
  - Grant rounds from the card;
  - Cancel and open PR leaving the card and detaching;
  - a Runs-page Resubmit withdrawing the card and dropping the Inbox mark's figure;
  - a stall card appearing after a shortened threshold;
  - Dismiss and its return on a new stop;
  - the Line strip counting a blocked run as Needs you, and as stalled once its session ends;
  - a `recovery_move` line on the run timeline after a Runs-page move;
  - the Workflow runs category toggle, the stall threshold control and the alert setting
    control, each visible and persisted.

  A spec for a new inline input region calls `expectContentClearsBorder`.
- **Docs.** `docs/attention-and-alerts.md` changes in four places: a new Workflow runs section;
  the Stuck "Workflow run parked" handoff; removing "There is no Cancel on any inbox card"; and
  the alert setting. Also updated:
  - `docs/workflows.md`: Recovery from a session, the predicate, and attribution;
  - `docs/headless-mode.md`: the fix list;
  - `docs/feature-flags.md`;
  - `docs/session-settings-inventory.md`.

  The `grant_operator_only` copy becomes true.

## Suggested sequencing

The phased implementation plan (`phased-plan.md` beside this file) owns the final phases. The
dependency shape is:

1. **Verdict and projector.** The shared module, the summary field, the predicate change and the
   tick, behind the flag. No UI.
2. **Moves and Cancel and open PR.** The shared builder, the `cancel-and-publish` route, the
   `publishable` fact, the MCP action and `recovery_move` attribution. Depends on 1.
3. **Inbox card.** The fold row, category, settings, card, dismiss and snooze, figures, the Stuck
   and Idle handoff, and E2E. Depends on 2.
4. **Notifier and alerts.** Depends on 3, because agents must not stop asking before the card
   exists.
5. **Headless parity.** Depends on 2. It can run beside 3 and 4.

Docs land in each phase with the behaviour they describe.

## Risks

- **Line strip counts change.** Owed and stall runs are counted now, and gone-session runs are
  not. This is intended. It is documented, and the split test pins it.
- **Stall false positives** on a slow GitHub Inspector. Mitigations: the threshold setting, the
  scheduled-wake rule, and the working-session reset.
- **The unreviewed PR handoff** publishes work no workflow has reviewed. This is intended, because
  the operator chose to cancel, and the preface says so in the PR packet. Because of P5, an agent
  with control of the run can make the same choice. The `recovery_move` event names it.
- **Two paths coexist** while the flag is in preview. The notifier's withdrawal on flag-on and
  the stale-offer refusal keep them from producing two cards for one stop.
