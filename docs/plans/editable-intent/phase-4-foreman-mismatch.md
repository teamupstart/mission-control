# Phase 4: Foreman mismatch card

Part of [`phased-plan.md`](phased-plan.md). Source: [`plan.md`](plan.md) sections 4c and 4d.

## Outcome

When Foreman's verifier judges that the intent itself looks out of date, or Foreman has spent
its repair attempts and would escalate, the operator gets one inbox card: Foreman's reason, the
gaps it found, the current intent and a drafted replacement in an editable box. **Accept**
applies the box. **Keep intent and send the gaps to the session** tells Foreman the intent
stands. After the operator's answer, Foreman does not raise the same question again for that
episode, and its verifier is told the operator confirmed the intent.

## Entry criteria and dependencies

Phase 2 merged. Uses `fileIntentProposal` with source `foreman`, the `intent_proposals`
columns `episode_key`, `mismatch_trigger`, `gaps` and `outcome`, the card, the resolver, and
contracts C2, C4, C8 and C10. Its two routes are the Foreman-only routes C9 names. Phase 3 is not required.

## Scope

- The verdict's `intentStale` field and the verify prompt's two additions.
- One model call that drafts a proposed intent.
- The mismatch read and file routes, and the worker's two branches.
- The Foreman wording of the card.

## Non-goals

No schema version (C5). No change to how a queued work item is verified. No change to the
recovery budget. Stop-asking never suppresses this
card.

## Repository findings

- `processPromptedWrapup` in `src/server/foreman/worker.ts` reads the Goal, calls
  `verifyItem`, then consumes the verdict: blocking gaps lead to a `held` outcome through
  `consumePromptedCycle`, and with `keepShipTasksMoving` on to `deliverShipRecovery`.
- The verdict has two definitions that must both change: `QueueVerdictSchema` in
  `src/server/foreman/queue-verify.ts` and `interface QueueVerdict` in
  `src/server/foreman/queue-machine.ts`. Provider schemas need an optional key wrapped in
  `nullAsAbsent`. `verifyItem` is also used for queued work items.
- `buildVerifyPrompt` in `src/server/foreman/queue-prompt.ts` has a trusted region above
  `EVIDENCE_START`. Its policy text already says a materially replaced objective means
  `complete=false`.
- The budget: `SHIP_RECOVERY_ATTEMPT_LIMIT = 3` in `src/server/foreman/ship-shepherd.ts`, where
  `decideShipShepherd` returns `escalate` past it. Nothing on the daemon applies the limit. Held gaps reach a
  session only through that recovery, which needs the `keepShipTasksMoving` setting.
  `resolveShipRecoveryCandidate` already reads the Goal and its episode key.
- The worker reads no feature flags and never opens SQLite. `GET /api/feature-flags` exists.
  `ForemanClient.send` in `src/server/foreman/client.ts` marks its calls as Foreman's.
- `reviewShipRecovery` in `src/server/foreman/ship-recovery-review.ts` is the template for a
  structured model call with `observeModel` and `roleModelOptions`. A spend role must be in
  `LLM_SPEND_ROLES` and `LLM_SPEND_ROLE_LABELS` (`src/shared/llm-spend.ts`).
- The episode key is `intent:<objectiveVersion>:<promptRevision>` (`src/shared/goal.ts`), so
  it changes exactly when the intent version changes or a new instruction is accepted.

## Implementation steps

1. **Verdict.** Add optional `intentStale: { reason }` to `QueueVerdictSchema` (through
   `nullAsAbsent`) and to `QueueVerdict`. Add `VerifyInput.intentReview` and
   `VerifyInput.operatorConfirmed` (`{ at, version }`). Only when `intentReview` is true does
   the policy ask for `intentStale` when the transcript shows the operator changed the outcome
   after the stored intent. Only when `operatorConfirmed` is given does the prompt add, above
   `EVIDENCE_START`, that the operator confirmed this intent at that time and no earlier
   message may be treated as changing it. The verdict stays incomplete in both cases. Queued
   work items pass neither input and ignore the field.
2. **Daemon routes** in `src/server/routes.ts`, behind the flag, accepted only from Foreman's
   own client and only for a session Foreman is invited to:
   - `GET /api/sessions/:id/intent/mismatch` returns `{ episodeKey, state, answeredAt }` for
     the Goal's current episode. `state` is `open` while `openIntentProposal` returns a card of
     any source for the conversation, so a stale card does not read as open; otherwise `kept` when the episode's Foreman card was answered Keep,
     `closed` when it ended another way, and `none` when the episode has no Foreman card.
     With no resolved intent there is no episode and the route answers 409.
   - `POST /api/sessions/:id/intent/mismatch` takes `{ expectedIntent, trigger, reason, gaps,
     proposedIntent }` with bounded strings and a bounded `gaps` array; `trigger` is `stale`
     or `budget_spent`. It answers 409 when `sessionIntentMatches` fails, 409 with the state
     when the state is not `none`, and otherwise files the card through
     `fileIntentProposal` and answers its review id.
3. **Client.** Add `featureFlags()`, `intentMismatch(sessionId)` and
   `fileIntentMismatch(sessionId, body)` to `ForemanClient`. The worker reads the flags once
   per pass. A disabled-feature 404 from either mismatch route is treated as the preview off.
4. **Draft.** `src/server/foreman/intent-draft.ts`: `draftProposedIntent(input, model,
   runnerId, effort)` returning the proposed intent, given the current intent, the reason, the
   gaps and the recent operator messages. Use the `review` model role and a new spend role
   `foreman:intent-draft`, appended to both tables.
5. **Worker, stale verdict.** In `processPromptedWrapup`, with the preview on, pass
   `intentReview` and, when the Goal's `operatorConfirmedVersion` equals its
   `objectiveVersion`, `operatorConfirmed`. On a verdict carrying `intentStale`: consume the
   cycle as `held` as today, then read the mismatch state. `none`: draft, file with trigger
   `stale`, record that an intent card was filed, and do not hand the gaps to recovery in this
   pass. `open`: do nothing more. `kept` or `closed`: ignore `intentStale` and continue as an
   ordinary held verdict.
6. **Worker, budget spent.** Where `decideShipShepherd` would return `escalate` for a pre-PR
   held-gap recovery, with the preview on, read the mismatch state first. `none`: draft and
   file with trigger `budget_spent` in place of the escalation. `open`: wait. `kept` or
   `closed`: escalate as today, but only for a held verdict newer than `answeredAt`, so a Keep
   is followed by at least one new verification before an escalation. The limit in
   `ship-shepherd.ts` is unchanged.
7. **Answers.** In `resolveIntentProposal`, a Foreman card ignores `stopAskingIntent`.
   **Accept** is the clicked change from phase 2 with source `foreman`; the new version is a
   new episode, so the budget starts again. **Keep**, or a dismissal, sets the operator-confirmed
   fields and outcome `kept`, then after commit sends the session one intent notice (C4)
   saying the operator kept the intent, followed by the card's stored gaps. That delivery
   comes from the daemon, so it does not depend on `keepShipTasksMoving` and does not count
   against the worker's budget. The session's next finished turn opens a new prompted cycle,
   which is when Foreman verifies again. It is the one notice for that answer: when a session's
   wording had joined the card, the same notice also says not to propose that change again,
   and phase 2's kept-proposal notice is not sent.
8. **Card wording.** In `src/web/components/ReviewModal.tsx`, a Foreman card shows the reason
   and the gaps above the two intents, labels its second button **Keep intent and send the
   gaps to the session**, and has no stop-asking checkbox.
9. **Docs.** `docs/foreman.md` (the card, the gaps sent on Keep, the confirmed line) and
   `docs/attention-and-alerts.md`.

## Data and compatibility

- No schema change. `foreman:intent-draft` is a new persisted spend role, appended.
- With the preview off the verify prompt is byte for byte today's, and the worker calls
  neither mismatch route.
- Cost: one draft call per filed card, and at most one card per episode, enforced by the
  unique index from phase 2. The row, its outcome and the index are in SQLite and are read
  over HTTP, so a daemon or worker restart changes nothing.

## Tests and verification

- `test/`: `test/queue-verify.test.ts` and `test/provider-json-schema.test.ts` (the field,
  absent and present); a prompt test (both additions appear only with their inputs, and the
  confirmed line is above `EVIDENCE_START`); `test/prompted-wrapup.test.ts` and
  `test/prompted-wrapup-worker-e2e.test.ts` (the four states for a stale verdict, no draft
  call unless the state is `none`, preview off unchanged);
  `test/foreman-ship-shepherd.test.ts` (unchanged budget; `kept` and `closed` escalate, `none`
  files, `open` waits, no escalation between a Keep and the next held verdict); the two routes (stale
  guard, second card for an episode refused, refused while another source's card is open, a caller
  that is not Foreman refused, flag off, state unchanged across a simulated restart); a task
  with a stop-asking grant still gets the card; Keep and a dismissal each send the gaps once
  with `keepShipTasksMoving` off;
  the spend role tables.
- `e2e/specs/intent-foreman-mismatch.spec.ts`: a Foreman-invited fake session whose verifier
  reply carries `intentStale` and whose draft reply is fixed (new markers in
  `e2e/fixtures/fake-claude.mjs`). One card appears with the reason, the gaps and the draft.
  **Keep intent and send the gaps to the session** closes it and no second card is filed for
  the episode. A second scenario accepts edited text and sees a new version tagged **your
  click** in History.
- Commands as in phase 1.

## Merge and exit criteria

- The Foreman sentence of target 4 in `plan.md` holds: with stop-asking on, a mismatch still
  files a card.
- No path sends a second card for an episode the operator answered.
- Targets 7 and 8 still hold.

## Downstream handoff

Nothing later depends on this phase.

## Cross-phase audit record

- 2026-12-10, first draft. Against phase 2: the columns and unique index this phase needs
  were moved into phase 2's schema version; the column is named `mismatch_trigger` in both
  files.
- 2026-12-10, against `plan.md`: section 4c revised for the mismatch read before the draft and
  for Keep sending the gaps from the daemon with the budget unchanged.
- 2026-12-10, after the independent review: the mismatch state gained `closed`, `open` covers
  a card of any source, and C9 names this phase's routes as Foreman-only.
- 2026-12-10, final audit: the worker learns the flag and the state over HTTP only, matching
  finding F11 and the boundary that the worker never opens SQLite.
