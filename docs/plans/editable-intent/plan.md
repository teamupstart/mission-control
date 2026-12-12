# Editable intent

## Scope of this task

This is a plan. It ships no product code. The implementation is described here for the phase
tasks that follow it, and the section "What the phases must deliver" states their targets, not
this task's.

## Problem

Foreman and the Intent Conformance judge both decide whether work is done by comparing it with
the session's intent. That intent already exists as the session **Goal**: a versioned objective
that a background classifier rewrites as the operator steers. The operator cannot edit it, can
read the full text in one place only (the Foreman drawer, when Foreman is invited), and has two
ways to correct it: send another message and hope it is classified as intended, or press
**Accept objective as is**, which confirms the text without changing it.

When the classifier misreads a message the intent strays. Foreman then holds completion, or a
workflow run fails round after round against a contract the operator no longer wants, and
nothing on screen says what the contract is or how to fix it.

## Goal

The operator can always find the intent a session is judged against, edit it in a large text
box, and approve or decline proposed changes to it from the inbox. An approved change is the
highest authority: Foreman and a workflow run in progress both judge against it. Small changes
keep applying on their own, and every change is logged with who or what made it.

## What exists today

Verified against the checkout on 2026-12-10.

| Fact | Where |
|---|---|
| The Goal row: `objective`, `objective_version`, `prompt_revision`, `resolved_prompt_revision`, `relationship`, `pending_prompts`, `opening_prompt` | `session_goals`, `src/server/db.ts` |
| The classifier (goal refiner): one model call per accepted human message, at most one per minute per session, labelling it `initial`, `steer`, `amend`, `replace` or `unclear` | `src/server/goal/refiner.ts`, `src/server/goal/prompt.ts` |
| The objective's writers: the first-prompt seed and the refiner, plus a confirmed relayed amendment | `Registry.captureAcceptedPrompt`, `Registry.resolveGoal`, `Registry.prepareConfirmedAmendment` in `src/server/registry.ts` |
| A person's confirm-without-change exit | `POST /api/sessions/:id/goal/accept`, `Registry.acceptGoalObjective` |
| The resolved intent Foreman verifies against, and its episode key | `resolvedSessionIntent` in `src/shared/goal.ts` |
| Foreman's verifier reply shape | `QueueVerdictSchema` in `src/server/foreman/queue-verify.ts` |
| A run copies the intent at creation and reviews every round against the copy | `workflow_runs.intent_json`, `readWorkflowIntentSnapshot` in `src/server/workflows/context.ts`, `readRunIntent` in `src/server/workflows/store.ts` |
| An open question holds prompted completion, workflow resumption and automatic evidence preparation | `questionHoldsCompletion` in `src/shared/async-input.ts`, `Registry.completionHeldByQuestion` |
| An inbox card comparing Current Goal and Proposed Goal, filed only for a controlling session, desktop click required, behind the `relayed-goal-amendments` preview | `src/server/goal/relayed-amendment.ts`, `src/web/components/ReviewModal.tsx` |
| **Approve all future bundles**: stored per task, no revoke | `managed_plan_standing_approvals`, `src/server/plans/publication.ts` |
| The full objective is shown in the Foreman drawer's **Current intent** section | `IntentSummary` in `src/web/components/ForemanDrawer.tsx` |
| The one-line Goal under the session title | `GoalLine` in `src/web/components/session-bits.tsx`, mounted by `src/web/components/layouts/ConsoleDetail.tsx` |
| The task's saved prompt, editable from the backlog | `tasks.intent`, `UpdateTaskSchema` in `src/shared/protocol.ts` |

Two repository contracts govern this area and are changed by this plan:
`docs/agent-guides/change-contracts.md`, sections "Who may change a Goal's objective" and
"A run reviews the intent it froze".

## Decisions recorded from the interview

The operator answered three rounds of questions on 2026-12-10. Each row is the answer given.

| # | Question | Answer |
|---|---|---|
| D1 | What the intent record is built on | Extend the existing Goal objective |
| D2 | File or record | A record in Mission Control, shown and edited as a Markdown document |
| D3 | Lifetime | Per conversation. A new conversation for the same task starts from the last approved intent |
| D4 | A change approved while a run is in progress | The run adopts the new intent at its next round |
| D5 | Which automatic changes ask first | Replace and unclear ask. Amend applies on its own |
| D6 | When Foreman asks about a mismatch | When it judges the intent itself looks out of date, or when its repair attempts run out |
| D7 | What the stop-asking checkbox covers | Changes from the operator's messages and the session's own proposals. Foreman mismatches still ask |
| D8 | Checkbox scope | This task only, with an off switch in the Intent view |
| D9 | While a proposal waits | The session keeps working. Foreman completion and the start of a new workflow run wait |
| D10 | A direct edit | The session is always sent the new intent as a marked notice |
| D11 | Naming | Goal stays the one-line summary. Intent names the full editable document |
| D12 | What is editable | The intent text only |
| D13 | Who writes the proposal card for a steering message | The classifier. The session's tool is for what only the session can see |
| D14 | Which changes reach a run in progress | Only the operator's own edit or click on a card. Anything applied without a click waits, with an **Apply to this run** button |
| D15 | Earned passes after a run adopts a new intent | Every judge runs again in the next round |
| D16 | After the operator's decision | The same rules continue: amend applies, replace and unclear ask |
| D17 | The Foreman mismatch card | Foreman drafts a proposed intent, shown beside the current one and the gaps it found |
| D18 | Where an intent can be edited or a proposal accepted | Desktop app and browser dashboard. The command line may need it too. Every intent change is logged so changes made without the operator can be traced |
| D19 | Which sessions get intent cards | Sessions something judges: Foreman is invited or a workflow is bound |
| D20 | Editing a proposal | The proposed text is an editable box. One **Accept** button accepts whatever is in the box. **Keep current intent** declines |
| D21 | Carry-over when the task's saved prompt was edited after the intent last changed | Whichever was changed most recently |
| D22 | Where the change log is read | A History list in each session's Intent view, plus one fleet-wide list of changes applied without the operator's click |
| D23 | Command line | Build the daemon side so `mctl` can call it and is logged as its own actor. The `mctl` commands are a follow-up |
| D24 | Where the Intent view opens in the conversation window | An Intent tab, placed second, right after Conversation |
| D25 | What happens after the plan is finalized | Create a phased implementation plan. The phases are indexed in `phased-plan.md` beside this file |

## Vocabulary

- **Intent**: the full text a session is judged against. It is the Goal's `objective`. No new
  record is created for it (D1, D2).
- **Goal**: the one-line summary under the session title. Unchanged (D11).
- **Judged session**: a session whose conversation has Foreman invited or has an active
  workflow binding. Only judged sessions get intent cards (D19).
- **Clicked change**: an intent change made by the operator's own edit or by the operator's
  answer to a card, from the desktop app, the browser dashboard or `mctl`. Every other change is
  an **unclicked change**.

## Design

### 1. One writer and a change log

Every change to a Goal's `objective` goes through one new method, `Registry.applyIntentChange`.
It writes the Goal row and one change-log row in the same transaction, then publishes the Goal
to its live sessions. The existing writers call it for their objective changes: the first-prompt
seed, each objective change the refiner makes (its `initial`, `amend` and `replace` verdicts and
the handoff restriction line it adds or lifts), and a confirmed relayed amendment. The new
writers below call it too.

The log is a new table, `session_intent_changes`:

| Column | Meaning |
|---|---|
| `id` | Primary key |
| `note_key`, `session_id`, `task_id` | The conversation, the session at the time, and the task when there is one |
| `objective_version`, `previous_version` | The version after and before. Equal for a stop-asking grant or revoke |
| `objective`, `previous_objective` | The text after and before, each at most `INTENT_MAX` (8,000 characters) |
| `origin` | `opening`, `amend_auto`, `replace_auto`, `handoff_update`, `operator_edit`, `proposal_accepted`, `proposal_auto_approved`, `relayed_amendment`, `carry_over`, `revert`, `stop_asking_granted`, `stop_asking_revoked` |
| `source` | For a proposal: `classifier`, `session`, `foreman` or `relayed` |
| `actor` | `human`, `mctl`, `classifier`, `session:<id>` or `daemon` |
| `surface` | `desktop`, `browser` or `mctl` for a clicked change, otherwise null |
| `clicked` | 1 for a clicked change, 0 otherwise |
| `instruction` | The message or reason that caused it, clamped like other stored prompts |
| `review_id`, `reverted_change_id` | The inbox card and the reverted row, when there is one |
| `notice` | `sent` or `skipped` once an intent notice was due and attempted, otherwise null. Set once, after the delivery attempt |
| `created_at` | When it was applied |

`origin` values are persisted identifiers: later work may append to the list and must not
rename or reorder it.

`surface` is `desktop` when the request carries the desktop click authorization that the
relayed amendment confirmation already uses (`authorizeSessionControl` in
`src/server/routes.ts`), and `browser` otherwise. A process on the operator's machine that
imitates a browser request is not prevented by this plan. It is logged as `browser`, which is
the traceability D18 asks for.

Reads are bounded: a conversation's history returns its newest 100 rows and the fleet-wide list
returns the newest 100 unclicked rows other than `opening` seeds. Rows that carry a `task_id` are kept while the task
exists. Rows for a session with no task are removed when that conversation's Goal row is
removed. The phase that adds the table pins both rules in a test.

The log records from the phase that adds it, whether the preview flag is on or off, so History
is complete when the flag is turned on. It is not a user-facing surface by itself.

### 2. The operator edits the intent directly

`PUT /api/sessions/:id/intent` takes `{ objective, expectedObjectiveVersion }` and an optional
desktop click authorization.

- **Who may call it:** the operator from the desktop app or a browser dashboard (D18). A
  request that carries the marks of an agent, a Foreman operation or a session acting through
  session control is refused with 403, using the same test as `reviewOperatorActor` in
  `src/server/routes.ts`. `mctl` reaches the same operation through its own door (section 9).
- **Answers:** 404 without a session, 409 without an objective, 409 with the current Goal when
  `expectedObjectiveVersion` is out of date, 409 while a handoff instruction is still being
  reconciled (the accept route's existing answer), 400 when the text is empty, unchanged or
  longer than `INTENT_MAX`, and 200 with the full `SessionGoal`.
- **What it writes:** the new `objective`, `objectiveVersion + 1`, the one-line `text` derived
  with `goalLine`, `relationship: "replace"`, a rationale that starts `Edited by you:`,
  `resolvedPromptRevision = promptRevision`, and the new fields `operatorConfirmedAt` and
  `operatorConfirmedVersion`. Instructions still waiting to be classified are recorded as
  steering notes with the rationale `Superseded by your edit:`, through the list writer the
  accept route already uses. `promptRevision` and `openingPrompt` are left as they were.
- **An open proposal** for that conversation is closed as superseded by the edit.
- **Revert** in History is this same route naming the row to undo. It restores that row's
  previous text and is logged with origin `revert`. It is offered on a conversation's newest
  text-changing row when that row is unclicked and has a previous text, so not on a
  conversation's first row. A revert is a clicked change like any edit.

`GET /api/sessions/:id/intent` returns the Goal, the history page, the open proposal if any,
the stop-asking state for the task, and for each live workflow run the intent version it is
reviewing and whether **Apply to this run** is available.

`POST /api/sessions/:id/goal/accept` keeps its contract, with two additions while the preview
is on: from an operator it also sets the operator-confirmed fields, and it answers 409 while
an intent card is open for the conversation, because the card is where that decision is made.
The Intent view offers it as **Accept intent as is** while the Goal is reconciling with no card
open, for example when the classifier's provider is unavailable.

### 3. The session is told

Every clicked change that alters the text (except a confirmed relayed amendment, below),
every revert and every carry-over seed sends the session one notice turn carrying the new
intent and its version (D10). The turn is authored by
Mission Control with a new `TurnOrigin` value, `intent`, so the Goal pipeline recognizes it as
its own and discards it, the way it discards Foreman and workflow packets today. The
conversation labels it **Intent notice**. It is delivered through the path other daemon turns
use. A busy session gets the notice queued behind its current turn. When the session cannot
be messaged at all, the notice is skipped and the change-log row records that.

Automatic changes from the operator's own message send no notice: the session received that
message itself. A confirmed relayed amendment sends none either, because its instruction is
already delivered to the session.

### 4. Proposals and their cards

A proposal is a pending change waiting for the operator. It rides the existing review system
as an `input` review with one fixed decision, `decide-intent-proposal`, and a new
`ReviewItem.intentProposal` details field, following the relayed amendment's pattern. Its data
is a new table, `intent_proposals`, keyed by `review_id`, holding the conversation, task,
`source`, the intent guard it was based on, the instruction, the proposed text, alternative
wordings, and for Foreman the gaps.

**The card** shows the trigger, the current intent read-only, and the proposed intent in an
editable box. **Accept** applies whatever is in the box (D20). **Keep current intent**
declines. `ResolveReviewSchema` gains `intentText` (at most `INTENT_MAX`),
`stopAskingIntent` and the optional desktop click id `intentClick`. Accept with text equal to the current intent is treated as Keep, and so
is dismissing the card. The answer is the operator's or `mctl`'s; any other actor is refused
with 403.

**One open proposal per conversation.** A proposal that arrives while one is open joins that
card: its wording is added as an alternative the operator can load into the box (at most three
alternatives), and its instruction is appended. Foreman's mismatch does not join: it waits
until no card is open (section 4c).

**A card can go stale.** A card is current while the intent version it was based on is still
the Goal's, and for a classifier card while its instruction is still next in the queue. A
stale card releases its hold, cannot be accepted, and is closed as superseded the next time it
is read or answered. A card stays open and answerable if its session later stops being
judged.

**Holds (D9).** `questionHoldsCompletion` treats an open intent proposal like any open
question, so prompted completion, workflow resumption and automatic evidence preparation
refuse while it is open, and the session keeps working. Manual submission of a bound workflow
and Foreman's completion claim are refused with the same reason, and the refusal a person sees
links to the card. A run already in progress therefore
does not start another round until the card is answered, which is the existing rule for any
open question.

#### 4a. The classifier proposes (D5, D13, D16)

With the preview on, the refiner changes in three ways here, plus the carry-over handling in
section 7. In a session nothing judges it behaves as today, whether or not the task has a
grant, unless a card filed while it was judged is still open or section 7 applies.

First, for a judged session without a stop-asking grant:

| Verdict | Today | With this plan |
|---|---|---|
| `steer` | Focus changes, objective unchanged | Unchanged |
| `amend` | Objective extended | Unchanged, and logged as `amend_auto` |
| `replace` | Objective replaced | A proposal card is filed with the refiner's text. The objective does not move until the operator answers |
| `unclear` | Wrap-up pauses silently | A card is filed with the box holding the current intent |

While a classifier card is open, its instruction stays unresolved, so `resolvedSessionIntent`
returns null and Foreman skips the session as it does today for a reconciling Goal. The refiner
classifies no further instructions for a conversation while any intent card is open for it,
the classifier's own, a session's or Foreman's. That is the second change. Later messages
wait in the existing queue in order, including one that restricts or releases automatic
handoff, and the tactical focus still updates at once.

- **Accept** calls `applyIntentChange` with origin `proposal_accepted`, resolves the
  instruction's revision and sets the operator-confirmed fields.
- **Keep current intent** records the card's own instruction as one steering note with a
  rationale that starts `Kept by you:`, through the single-note writer the refiner uses for a
  steer verdict. It resolves that revision, sets the operator-confirmed fields and leaves
  later instructions queued. It does not call the accept route, which would record every
  waiting instruction as steering.

The queue then resumes. Messages sent after the decision are classified under the same rules
(D16).

Third, for a judged session with a stop-asking grant: `replace` applies as today and is
logged as `replace_auto`, and an `unclear` instruction is kept as steering
automatically, so a task that asked not to be prompted does not pause. That write has the
shape **Keep current intent** makes, with a rationale that starts `Kept automatically:` and
without the operator-confirmed fields, because nobody clicked.

A message that restricts or releases automatic handoff keeps today's handling in every
session: it never files a card and is logged as `handoff_update`. While a card is open it
waits in the queue like any other message.

#### 4b. The session proposes

Two new MCP tools, registered in `src/mcp/server.ts` and added to `MISSION_MCP_TOOLS` in
`src/server/mission-mcp.ts`:

- `get_intent` returns the current intent, its version, and whether a proposal is open.
- `propose_intent_change({ proposedIntent, reason })` files a proposal with source `session`.

Launch guidance tells a session to propose when the work shows the intent cannot or should not
be met as written, and not to restate the operator's steering, which the classifier handles.

The first matching row applies.

| Situation | Result |
|---|---|
| A card is already open for the conversation | Joins that card as an alternative wording, with or without a grant |
| Judged session, no grant | A card is filed. The tool returns a receipt and the answer arrives later as a message |
| Judged session, stop-asking grant (D7) | Applied at once, logged as `proposal_auto_approved` with actor `session:<id>` and `clicked = 0`. The tool returns that it was approved automatically |
| Session nothing judges | Refused. The tool says nothing judges this session and the intent was left unchanged |

On Accept the session receives the intent notice. On Keep it is told the operator kept the
current intent and not to propose the same change again.

#### 4c. Foreman proposes on a mismatch (D6, D17)

`QueueVerdictSchema` gains an optional `intentStale` field with a reason. The verify prompt in
`src/server/foreman/queue-prompt.ts` asks for it when the transcript shows the operator
changed the outcome after the stored intent. The verdict is still incomplete.

Foreman files a mismatch card in two cases: the verdict carries `intentStale`, or the
pre-PR recovery budget for the episode is spent and Foreman would escalate. The worker first
reads the episode's mismatch state from `GET /api/sessions/:id/intent/mismatch`, so it drafts
only when no card was filed for the episode and no intent card of any source is open. It then drafts a proposed intent with one model
call and posts the trigger, its reason, the blocking gaps, the draft and the
`SessionIntentGuard` it judged to `POST /api/sessions/:id/intent/mismatch`. The daemon checks
the guard is still current and files the card. The Foreman worker still reads and writes
through HTTP and never opens SQLite.

- **At most one mismatch card per intent episode.** After the operator answers one, Foreman
  files no other until the intent version changes or a new instruction from the operator is
  accepted.
- **Accept** applies the box text with source `foreman`. The new version is a new episode, so
  Foreman verifies again with a fresh recovery budget.
- **Keep intent and send the gaps to the session** sets the operator-confirmed fields and
  sends the session the card's gaps once, in an intent notice from the daemon. Foreman's
  recovery budget is unchanged: if the work is held again with the budget spent, Foreman
  escalates as it does today, without another intent card. Dismissing the card is the same
  answer.
- The stop-asking grant does not cover this card (D7).

This applies to prompted completion. A queued work item is still verified against its own
text.

#### 4d. The operator's decision outranks older messages

The verify prompt gains a trusted line when `operatorConfirmedVersion` equals the current
version: the operator confirmed this intent at that time, and no message before that time may
be treated as changing it. Together with the one-card-per-episode rule, Foreman cannot keep
re-raising a mismatch the operator has already decided.

### 5. Stop asking (D7, D8)

A new table, `intent_standing_approvals`, keyed by `task_id`, with who granted it, from which
surface, the card it was ticked on if any, and when.

- **Grant:** the checkbox on a classifier or session card, honoured with either answer, or the
  switch in the Intent view.
- **Revoke:** the same switch. Revoking deletes the row.
- Both go through `PUT /api/tasks/:id/intent-stop-asking` or the card answer, are limited to
  the operator and `mctl` (through its door, section 9), and are logged as
  `stop_asking_granted` and `stop_asking_revoked`.
- A session with no task shows no checkbox and no switch.

### 6. A run in progress adopts an approved intent (D4, D14, D15)

`workflow_runs.intent_json` stays write-once: it is the intent the run was created with. A new
append-only table, `workflow_run_intent_adoptions`, keyed by `(run_id, sequence)`, holds each
later intent the operator applied to the run: the full snapshot built by
`readWorkflowIntentSnapshot` and frozen by `freezeWorkflowRunIntent`, its criteria once
compacted, the change-log row that caused it, the actor, the surface and the time.

- `readRunIntent` returns the newest adoption when there is one and the creation snapshot
  otherwise. Every consumer of the run's intent reads through it, including
  `duplicatePublicationProof` in `src/server/workflows/duplicate-publication.ts`.
- **A clicked change that alters the text** writes an adoption for every live run of that
  conversation, in the transaction that applies the change. The snapshot is built before the
  transaction from the Goal about to be written, as run creation reads its snapshot before
  inserting today. A run whose conversation cannot be read at that moment gets no adoption and
  shows as behind.
- **An unclicked change** writes none. The Intent view and the run's Intent tab show that the
  run is behind and offer **Apply to this run**, which calls
  `POST /api/workflow-runs/:id/adopt-intent` with the expected intent version. The operator may
  call it, and `mctl` through its door (section 9).
- **The next round** is judged against the adopted intent. Acceptance criteria are compacted
  once per adoption, under the same claim-then-store discipline the run's criteria use today.
  No judge pass earned before the adoption is reused: every judge runs again (D15). The run's
  history records the adoption, and each round shows the intent version it was judged against.
- An adoption does not start a round by itself. The next round starts the way rounds start
  today. One existing check is adjusted: a parked run is not withheld from resuming only
  because its checkout is unchanged, when an adoption is newer than its last judged round.
- A finished run cannot adopt. A run created before intent freezing existed keeps its current
  behaviour.
- A relayed amendment keeps its existing rule that none is filed once a bound workflow has
  started, so it writes no adoption.

### 7. Carry-over to a new conversation (D3, D21)

A new column, `tasks.intent_edited_at`, records when the task's saved prompt was last changed
through `UpdateTaskSchema`.

When the first instruction of a new conversation is accepted for a session that belongs to a
task, and that conversation has no objective yet, the daemon looks up the newest change-log
row for the task from another conversation, other than a stop-asking row.

- If that row is newer than the task's saved prompt (`intent_edited_at`, or the task's creation
  when it was never edited), the new conversation's objective is seeded from the row's text,
  logged with origin `carry_over`, and the session is sent the intent notice.
- Otherwise the first instruction seeds the objective, as today.

When the carried intent is used, the first instruction does not overwrite it. If it is the
task's own dispatched prompt it is recorded as steering, because the timestamps already decided
the carried intent is newer. Any other first message is classified against the carried intent
like a later instruction. The carry-over notice is queued behind the first turn.

The task's saved prompt is not rewritten by intent changes. The opening request is still
recorded verbatim.

### 8. The dashboard

**The Intent view** is the body of the Intent tab:

- the intent rendered as Markdown, its version, and who or what last changed it;
- **Edit**, which swaps the document for one large text box and **Save intent**;
- a banner when a proposal is open, linking to its card;
- a banner per live run saying which version it is reviewing, with **Apply to this run** when
  the run is behind;
- the **Stop asking about intent changes for this task** switch;
- **History**: version, time, what changed it, a **your click** or **no click** tag, **Diff**,
  and **Revert** where section 2's rule allows it;
- read-only context: the opening request, steering notes and decisions on record.

**Where it opens (D24).** The Intent view is a new tab in the session detail's tab row, placed second, directly after
Conversation: Conversation, Intent, Work queue, Workflows, Scouts, Diff, Files. It is a new
`DetailTabId` in `src/web/lib/detailTabs.ts`, so the strip, the Tab and Shift+Tab stepper and
the keycap all pick it up from the one table, and it carries its own rebindable chord as every
tab does. The tab's pip shows 1 while a proposal is open for the session, so a waiting card is
visible without opening the inbox. The Intent view fills the tab's pane. With the preview off
the tab is absent.

Clicking the Goal line reveals the Intent tab. The Foreman drawer's **Current intent** section
becomes a short summary that links to it, so there is one place to edit. With the preview off,
the drawer keeps today's section and its **Accept objective as is** button.

**The inbox** shows the three cards in section 4 among the session's questions, titled so they
read as intent cards.

**The fleet-wide list (D22)** is a new **Intent changes** ledger under Settings, Foreman. It
lists unclicked changes across all sessions, newest first, drawn with `ConsoleTable` from
`src/web/components/settings-console.tsx` as the ledger contract requires. Each row opens its
session's Intent view and offers Diff, and Revert where section 2's rule allows it.

**The Runs page** Intent tab shows, per round, the intent version it was judged against, each
adoption, and **Apply to this run**.

The desktop app and the browser dashboard show the same controls (D18).

### 9. Command line (D23)

Each operation (edit, card answer, stop-asking, adopt) is one daemon function that takes its
actor and surface. The `/api` route is the operator's door. It refuses a request carrying the
harness token, which is how `mctl` authenticates, so `mctl` gets a second door in the
`/dispatch` route group (`src/server/home-dispatch/routes.ts`, behind the `headless-mode`
flag), addressed by task. That door calls the same function with the `mctl` actor the daemon
already assigns to command-line answers (`src/server/home-dispatch/answers.ts`) and surface
`mctl`. A home session answering through that group is an agent and is refused. The group uses
POST for every write, as its existing routes do. The `mctl`
commands that call these doors are a follow-up outside this plan.

### 10. Preview flag

A new preview flag, `editable-intent`, declared in `src/shared/feature-flag-registry.ts`.

With it off, behaviour is today's: the refiner applies `replace` itself, `unclear` pauses,
the Foreman drawer offers **Accept objective as is**, and the Intent view, the cards, the
notices, run adoption and carry-over are not available. The two session tools stay listed,
because the tool list is fixed at build time, and refuse with a message that the preview is
off. The change log still records.

Turning it off while a proposal is open releases that proposal's hold. The card stays for
reference and cannot be accepted while the preview is off (dismissing it then closes it with
no change to the intent), and the refiner classifies the
waiting instruction as it does today. If the preview is turned on again, a card that is still
current holds and can be answered again, and a stale one is closed as superseded. Adoptions
already written stay in force for their runs.

The `relayed-goal-amendments` preview is unchanged, including its desktop-only click. Its
confirmed write goes through `applyIntentChange`, so it appears in History.

## How a change travels

```mermaid
flowchart LR
  M[Your message] --> C[Classifier]
  C -->|steer| F[Focus only]
  C -->|amend| A[applyIntentChange]
  C -->|replace or unclear, judged session| P[Proposal card]
  S[Session tool] --> P
  FM[Foreman verifier] -->|stale or repairs spent| P
  P -->|Accept| A
  E[Your edit] --> A
  A --> G[Goal objective, judged live by Foreman]
  A --> L[Change log: History and the fleet-wide list]
  A -->|clicked change| R[Run adoption]
  A -->|clicked change| N[Intent notice to session]
```

## A run's intent, before and after

```mermaid
flowchart LR
  subgraph Before
    B1[Run created] --> B2[Intent frozen] --> B3[Every round judged against it]
  end
  subgraph After
    A1[Run created] --> A2[Intent frozen at creation]
    A2 --> A3[Rounds judged against it]
    A4[Operator click or Apply to this run] --> A5[Adoption appended]
    A5 --> A6[Next round: adopted intent, every judge runs again]
  end
```

## Contracts this plan changes

- **Who may change a Goal's objective.** The section is rewritten around
  `Registry.applyIntentChange` as the one path, listing its callers: the seed, the refiner, a
  confirmed relayed amendment, the operator edit route, an accepted or auto-approved proposal,
  and the carry-over seed. The accept route's rule that it never names `objective` stays. Phase 1
  rewrites the section with the callers that exist then; phases 2 and 5 add theirs.
- **A run reviews the intent it froze.** Becomes: a run reviews the intent it froze, or the
  newest intent an operator explicitly applied to it. The creation snapshot stays write-once,
  adoptions are append-only, and a run created with a frozen intent still does not read the
  live Goal.
- **Shared types and events.** `DetailTabId` gains `intent`. `TurnOrigin` gains `intent`. `ReviewItem` gains `intentProposal`.
  `SessionGoal` gains `operatorConfirmedAt` and `operatorConfirmedVersion`.
- **Database.** Four tables and three columns are added across three schema versions, each
  with an upgrade test: `session_intent_changes`, `intent_proposals`,
  `intent_standing_approvals`, `workflow_run_intent_adoptions`, `tasks.intent_edited_at`,
  `session_goals.operator_confirmed_at` and `session_goals.operator_confirmed_version`.

## Cost

- The classifier already runs once per accepted human message. This plan adds no call to it.
- Foreman's draft adds one model call per mismatch card, at most one card per intent episode.
- An adoption costs one criteria compaction and one full round of judges. It happens only on a
  clicked change or **Apply to this run**.
- Each intent notice is one short turn in the session.

## Phases

The phases are specified in [`phased-plan.md`](phased-plan.md) and one file each. Each phase is
one pull request.

| Phase | File | Delivers | Depends on |
|---|---|---|---|
| 1 | [`phase-1-change-log-and-intent-tab.md`](phase-1-change-log-and-intent-tab.md) | The change log, `applyIntentChange`, the operator edit route and its `mctl` door, the Intent tab (read, edit, History, Revert), the intent notice, the preview flag, the first contract rewrite | none |
| 2 | [`phase-2-proposal-cards.md`](phase-2-proposal-cards.md) | Proposal cards for `replace` and `unclear`, the holds, the tab's pip and proposal banner, stop-asking with its switch, the two session tools | 1 |
| 3 | [`phase-3-run-adoption.md`](phase-3-run-adoption.md) | Run adoption, the run banners and **Apply to this run** in the Intent tab and on the Runs page, every judge re-running, the second contract rewrite | 2 |
| 4 | [`phase-4-foreman-mismatch.md`](phase-4-foreman-mismatch.md) | The Foreman mismatch card and the operator-confirmed rule | 2 |
| 5 | [`phase-5-carry-over-and-fleet-list.md`](phase-5-carry-over-and-fleet-list.md) | Carry-over to a new conversation and the fleet-wide list | 1 |

## What the phases must deliver

These are targets for the implementation phases.

1. With the preview on, an operator opens a session's Intent tab, edits the text, saves, and
   sees a new version in History tagged **your click**. The session receives an intent notice,
   and Foreman's next verification uses the new text.
2. A `replace` message in a judged session produces one inbox card. Accept with edited text
   applies that text. Keep leaves the intent unchanged and records the message as steering.
3. While that card is open, Foreman does not claim completion and no workflow run starts.
4. With stop-asking on for the task, a `replace` and a session proposal apply without a card
   and appear in the fleet-wide list. A Foreman mismatch still files a card.
5. A clicked change during a live run makes the run's next round judge against the new version
   with no reused passes. An unclicked change does not, until **Apply to this run** is pressed.
6. A new conversation for a task starts from the task's last applied intent unless the saved
   prompt was edited more recently.
7. Every objective change, by any path, has exactly one change-log row naming its origin, actor
   and surface.
8. With the preview off, behaviour matches today's.

## Tests the phases owe

- `test/`: the single writer and its log row per origin, the edit route's answers, the upgrade
  from a database without the new tables, the refiner's branch for a judged session, the
  one-open-proposal rule, the stop-asking grant and revoke, the adoption store and
  `readRunIntent`, pass reuse after an adoption, the verify schema's `intentStale`, carry-over
  ordering, and the preview off and on.
- `e2e/specs/`: editing an intent from the Intent tab, answering a proposal card with
  edited text, the stop-asking switch, **Apply to this run**, the Foreman mismatch card, and the
  fleet-wide list. A spec that opens a new modal calls `expectContentClearsBorder`.
- The tab table's existing tests are extended for the new tab's order, pip and chord.

## Documentation the phases owe

`docs/sessions.md` (Goal), `docs/foreman.md`, `docs/workflows.md`,
`docs/attention-and-alerts.md`, `docs/feature-flags.md`, `docs/glossary.md`,
`docs/headless-mode.md` (the `mctl` doors), `docs/session-settings-inventory.md` if a setting is added, and the two sections of
`docs/agent-guides/change-contracts.md` named above.

## Risks and limits

- **A forged browser request.** Allowing the browser dashboard (D18) means a local process can
  imitate it. The log records the surface, and the fleet-wide list covers unclicked changes,
  but a forged clicked change is listed only in that session's History.
- **A parked queue.** While a classifier card is open, later messages wait unclassified. An
  operator who ignores the card leaves that session's completion held, as any open question
  does today.
- **Judge spend.** Every adoption re-runs every judge. An operator who edits the intent
  repeatedly during a run pays a full round each time a round follows an adoption.
- **The handoff line.** An objective can carry the line `Automatic handoff: operator only`,
  which holds automatic completion. The editor shows that line like any other text, so removing
  it in an edit lifts the hold. The editor and the card's box warn when the text being saved
  drops that line, so that is not done by accident.
- **Classifier wording.** Proposal text for a steering message comes from the classifier's
  small model (D13). The editable box is the correction path.

## Out of scope

- Editing acceptance criteria directly (D12).
- A real `intent.md` file in the checkout or the state folder (D2).
- `mctl` commands (D23).
- A global setting for stop-asking (D8).
- Changing how a queued work item's own text is verified.
