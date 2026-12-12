# Phase 2: proposal cards, holds and stop-asking

Part of [`phased-plan.md`](phased-plan.md). Source: [`plan.md`](plan.md) sections 4, 4a, 4b,
5, 8 and 9.

## Outcome

With the preview on, a message the classifier reads as `replace` or `unclear` in a judged
session files one inbox card. The operator edits the proposed text and presses **Accept**, or
presses **Keep current intent**. A session can propose a change with a tool. While a card is
open, Foreman's completion and workflow submission wait and the session keeps working. A
checkbox on the card, and a switch in the Intent tab, stop the prompts for that task.

## Entry criteria and dependencies

Phase 1 merged. This phase uses contracts C1, C2, C4 and C6 to C11 as written.

## Scope

- Tables `intent_proposals` and `intent_standing_approvals` (C5).
- The proposal store, filing and answering, and the edit route closing an open card.
- The refiner's branch for a judged session.
- The holds, including manual submit and Foreman's claim (finding F4).
- The card in the review modal, the tab's pip, the banner and the stop-asking switch.
- MCP tools `get_intent` and `propose_intent_change`.
- The `mctl` doors for a card answer and for stop-asking.

## Non-goals

Run adoption (phase 3). Foreman filing a card (phase 4): this phase stores the columns that
phase needs and builds no Foreman path. The fleet-wide list (phase 5).

## Repository findings

- The relayed amendment is the template: `fileAmendment` and `resolveGoalAmendment` in
  `src/server/goal/relayed-amendment.ts`, its table and hydration in `rowToReview`
  (`src/server/db.ts`), and its hook in `createReviewResolver` (`src/server/resolve-review.ts`).
- `ReviewManager.create` hydrates details for the first published frame only when
  `persistWith` is supplied, and returns an identical pending review without calling it.
- `questionHoldsCompletion` (`src/shared/async-input.ts`) sees `decisions`, not details, so the
  new predicate keys on the decision id.
- Amendment special cases to mirror: `countPending`, `completionHeldByQuestion`,
  `hasPendingReviewCall` and the flag-flip refresh in `src/server/registry.ts`; `reviewShapeOf`
  in `src/server/home-dispatch/approval.ts`.
- `classifyPending` in `src/server/foreman/pending.ts` treats any pending `input` review as
  answerable by Foreman.
- After a restart every pending review is marked detached, so `deliversContinuation`
  (`src/shared/review-item.ts`) and its SQL twin `loadReviewContinuationCandidates` would send
  a generic answer message.
- The refiner (`src/server/goal/refiner.ts`): `dueForRefine` reads the queue head; `refine`
  has the final `relationship` just before its one `registry.resolveGoal` call.
  `startGoalRefiner(registry)` is called once from `src/server/index.ts`.
- Judged: `session.foremanInvite !== null`, or
  `WorkflowStore.activeBindingsForNote(noteKey).length > 0`.
- `DecisionForm` cannot host a text box; the modal draws amendment details itself in
  `src/web/components/ReviewModal.tsx`. `api.resolveReview` takes positional arguments, and
  `ReviewDraft` in `src/web/lib/review-drafts.ts` is what survives a reload.
- MCP: tools are registered in `src/mcp/server.ts`, listed as bare literals in
  `MISSION_MCP_TOOLS` and pre-approved per kind through `KIND_MISSION_MCP_TOOLS`
  (`src/server/mission-mcp.ts`). `OPERATOR_INPUT_TOOLS` must stay two tools.
  `/mcp/reviews` shows the session lookup (`findSessionByEnv`).

## Implementation steps

1. **Schema.** `intent_proposals`: `review_id` (primary key), `note_key`, `session_id`,
   `task_id`, `source`, `objective_version`, `prompt_revision` (classifier), `relationship`
   (classifier), `episode_key`, `mismatch_trigger` and `gaps` (Foreman, unused here), `instruction`,
   `proposed`, `alternatives` (JSON, at most three of `{ source, text, instruction }`),
   `outcome` (`accepted`, `kept`, `superseded`, null while open), `answered_at`, `created_at`.
   A unique index on `(note_key, episode_key)` where `source = 'foreman'`.
   `intent_standing_approvals`: `task_id` (primary key), `granted_by`, `surface`, `review_id`,
   `granted_at`. One schema version (C10).
2. **Shared.** In `src/shared/intent.ts`: `INTENT_PROPOSAL_DECISION`, `isIntentProposalReview`
   and `IntentProposalDetails` (source, current version, instruction, proposed text,
   alternatives, whether the task can stop asking). Add `ReviewItem.intentProposal` and hydrate
   it in `rowToReview`. `ResolveReviewSchema` gains `intentText` (at most `INTENT_MAX`),
   `stopAskingIntent` and `intentClick`.
3. **Store and rules.** `src/server/intent/proposals.ts`:
   - `isJudgedSession(registry, workflows, session)`.
   - `isInactiveIntentProposal(registry, review)`: true when the flag is off or the card is
     stale. A card is stale when its `objective_version` is not the Goal's, or, for a
     classifier card, the queue head is no longer its `prompt_revision`. A card filed for a
     judged session stays active if the session later stops being judged. When the flag
     returns, a card that is not stale is active again.
   - `supersedeIntentProposal(noteKey)`: marks an open card `superseded` and dismisses its
     review without running an answer. It is called for a stale card when one is read (an
     answer attempt, a new filing, the Intent read) and by `editIntent`. A session whose
     wording had joined the card is sent nothing.
   - `fileIntentProposal(input)`: joins the conversation's open card (adds an alternative,
     appends the instruction, refuses a fourth alternative; a filing with source `foreman`
     never joins and is refused while a card is open), otherwise creates a call-mode,
     not snoozable `input` review with the fixed decision (`accept`, `keep`) and inserts the
     row through `persistWith`.
   - `resolveIntentProposal(id, resolution, by, clicked)`: refuses any actor but `human` or
     `mctl` with 403; answers 409 for an inactive card, superseding it when it is stale and
     leaving it as it is when only the flag is off, except that a dismissal with the flag off
     supersedes it with no Goal write; writes nothing for a card whose row
     already has an outcome. **Accept** with
     changed text prepares the change (origin `proposal_accepted`, the card's source, clicked,
     operator-confirmed fields, the classifier instruction's revision resolved) and passes
     `persist` and `publish` to `reviews.resolve`. **Keep**, a dismissal, or Accept with
     unchanged text uses the new `Registry.prepareIntentKeep`: for a classifier card, one
     steering note for that revision with a rationale starting `Kept by you:`; for every card,
     the operator-confirmed fields. `stopAskingIntent` with either answer inserts the grant
     and its `stop_asking_granted` row in the same transaction. It is ignored for a Foreman
     card and for a session with no task.
   - After commit: an Accept sends the intent notice. A Keep on a card that carries a session's
     wording sends a notice that the operator kept the current intent and the session should
     not propose that change again.
   - `Registry.openIntentProposal(noteKey)` returns the active open card, if any.
4. **Resolver and doors.** Call `resolveIntentProposal` in `createReviewResolver` after the
   amendment hook. In `src/server/home-dispatch/`, let the `mctl` actor answer an intent card
   through the same function (option for the choice, text for the intent) and keep it
   dashboard-only for a home session. Skip intent cards in `classifyPending`. Exclude them
   from `deliversContinuation` and its SQL twin.
5. **Edit and accept.** `editIntent` calls `supersedeIntentProposal` in the same transaction
   as its write. The accept route answers 409 while an active intent card is open for the
   conversation.
6. **Refiner.** Pass the filing function to `startGoalRefiner`. In `dueForRefine`, skip a
   conversation while `openIntentProposal` returns a card (any source), and check again in
   `refine`'s staleness guard. Before the registry write, for a judged session with the flag
   on:
   - `replace`, no grant: file a classifier card with the refiner's text. Write nothing.
   - `unclear`, no grant: file a classifier card whose box holds the current intent.
   - `replace`, grant: unchanged (phase 1 logs it `replace_auto`).
   - `unclear`, grant: write the steering note with a rationale starting
     `Kept automatically:`, without the operator-confirmed fields.
   Handoff restriction and release file no card in any case. An unjudged session is
   unchanged, with or without a grant.
7. **Holds.** Add `isIntentProposalReview` to `questionHoldsCompletion`, and
   `isInactiveIntentProposal` beside each inactive-amendment check. Exclude intent cards in
   `hasPendingReviewCall`. Refuse in `prepareSubmit` and `claimCompletion`
   (`src/server/workflows/manager.ts`) with reason `intent_proposal_open` while
   `openIntentProposal` returns a card, and show that refusal with a link to the card in
   `src/web/workflows/WorkflowBindingDialog.tsx`.
8. **Stop-asking.** `PUT /api/tasks/:id/intent-stop-asking` with `{ enabled, sessionId,
   intentClick }`, operator only: inserts or deletes the grant and writes the log row (origin
   `stop_asking_granted` or `stop_asking_revoked`, versions equal, clicked) through
   `insertSessionIntentChange`. `POST /dispatch/tasks/:taskId/intent-stop-asking` is the `mctl`
   door, using the task's current conversation for the row and answering 409 when there is
   none.
9. **Session tools.** `POST /mcp/intent/read` and `POST /mcp/intent/propose`, and tools
   `get_intent` and `propose_intent_change({ proposedIntent, reason })` with bounded inputs.
   Results follow the table in `plan.md` section 4b, first matching row first, so an open card
   is joined even with a grant. Otherwise a grant applies the change with origin
   `proposal_auto_approved`, actor `session:<id>`, unclicked. Refuse with the preview off, with
   no objective, and when the same text was kept for the same version. Add both names to
   `MISSION_MCP_TOOLS` and to the pre-approval of every kind whose sessions can be judged. Add
   the launch guidance from section 4b where task contracts are appended
   (`src/server/task-contract.ts`), only when the flag is on at launch.
10. **Dashboard.** In `ReviewModal.tsx`: the trigger, the current intent read-only, the
    proposed intent in a text box, a button per alternative that loads it into the box,
    **Accept** and **Keep current intent** as two buttons, and the checkbox **Stop asking
    about intent changes for this task** when the details allow it. The box shows phase 1's
    warning when its text drops the handoff line. Keep the box and checkbox
    in `ReviewDraft`. Change `api.resolveReview` to carry the new fields. Add the pip input to
    `detailTabs()`, and to `IntentView.tsx` the open-card banner and the switch, hiding **Accept intent as is** while a
    card is open; the read
    gains `proposal` and `stopAsking` (C6).
11. **Docs.** `docs/sessions.md`, `docs/attention-and-alerts.md`, `docs/foreman.md` (the hold),
    `docs/headless-mode.md`, `docs/glossary.md` (judged session, clicked change), and this
    phase's callers in the contract section (C10).

## Data and compatibility

- One schema version, two tables, no backfill. The decision id and the `outcome` values are
  persisted identifiers.
- With the flag turned off while a card is open, the card is inactive: its hold is released,
  it cannot be accepted, and the refiner classifies the waiting instruction as today. When the
  flag returns, a card that is not stale is active again.
- Open cards are pending reviews, which the daemon loads from the database when it starts, and
  `openIntentProposal` reads them. A restart keeps the holds and the refiner skip with no
  extra state.

## Tests and verification

- `test/`: a proposals test (file, join, fourth alternative refused, each answer's writes and
  log row, 403 actors, stale and flag-off cards, edit closing a card, the grant
  with either answer, a dismissal and an unchanged Accept acting as Keep, a Foreman-sourced
  filing refused while a card is open, a card that survives the flag going off and on, a
  card whose session becomes unjudged, the holds and the skip after a simulated restart, the
  `mctl` answer and a home session's refusal); `test/goal-refiner.test.ts` (the four branches, the skip while a card
  is open, no model call during the skip, unjudged sessions unchanged); holds for prompted
  consumption, manual submit and the claim; `test/mission-mcp.test.ts`;
  `test/request-collection-bounds.test.ts`; the stop-asking route and its `/dispatch` door; the pip in
  `test/detail-tabs-ladder.test.ts`; the accept route's 409 while a card is open; the chores
  in C10.
- `e2e/specs/intent-proposal-card.spec.ts`: a Foreman-invited fake session, a classifier
  reply of `replace` (new marker in `e2e/fixtures/fake-claude.mjs`); one card appears and the
  tab pip shows 1; submitting the bound workflow is refused; edit the box and Accept; History
  shows the text tagged **your click**. The spec calls `expectContentClearsBorder` on the
  review modal.
- `e2e/specs/intent-stop-asking.spec.ts`: tick the checkbox with Keep; the switch is on; a
  second `replace` applies with no card and is tagged **no click**; turn the switch off.
- Commands as in phase 1.

## Merge and exit criteria

- Targets 2 and 3 of `plan.md` hold, and target 4 except its Foreman sentence and the
  fleet-wide list.
- Targets 7 and 8 still hold: each new path writes one log row, and the flag off matches today.

## Downstream handoff

Phase 3 may rely on `proposal_accepted` being a clicked change prepared through C2. Phase 4
may rely on `fileIntentProposal` accepting source `foreman` with `episode_key`,
`mismatch_trigger` and `gaps`, on the unique index, on `outcome`, and on the card and resolver handling a card whose
source is `foreman`; it adds the Foreman wording, the routes and the Keep notice that carries the gaps. Neither may add a second
answer path for the decision id.

## Cross-phase audit record

- 2026-12-10, first draft. Against phase 1: the card answers need persist and publish apart,
  which C2 provides; `prepareIntentKeep` is owned here because it changes no objective.
- 2026-12-10, after phase 4: added `episode_key`, `mismatch_trigger`, `gaps`, the unique index and
  `outcome` to step 1 so phase 4 needs no schema version.
- 2026-12-10, final audit: the refiner skip covers a card of any source, and `plan.md`
  section 4a was revised to say so.
- 2026-12-10, after the independent review: stale and flag-off cards are told apart, a
  Foreman filing never joins, the accept route refuses instead of closing a card, and the
  restart, dismissal and door tests were added.
