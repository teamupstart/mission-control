# Phase 4. Reply and follow-up from a Reply

## Outcome and entry

After Phase 2 merges, a Reply offers the same answers a report does. While its agent can take a message, **Send reply** delivers the operator's words through the agent's outbox and removes the row at once. Once a standard session has ended, **Start a follow-up task** files and dispatches a task in the recorded repository. A resident that is not running is named in text. The agent's answer to an inbox reply is filed as a fresh row under the default scope. This completes D4 and D5. It is gated by the same `voice-inbox-replies` flag. Entry: Phase 2 merged and this plan published. Direct dependency: Phase 2. It may run concurrently with Phase 3. Mission Control is the only repository.

## Scope and non-goals

In scope: the reply and follow-up routes and card controls, the restating message, the handled-on-accept rule, scope inheritance for the request a reply sends, the follow-up state machine shared with reports, the "reply, ..." and "{name}, follow up, ..." voice forms on Reply cards, and docs. Not in scope: filing rules, storage, Play, Mark read and mute (Phase 2); answer length (Phase 3); any change to how reports reply or follow up, beyond moving that logic into a shared module.

## Repository findings and inherited contracts

- `ReportManager.reply` resolves `replyTarget` (`src/shared/reports.ts`), submits through `SubmitOperatorTurn`, and marks the report read with `reply` once the outbox accepts. `ReportManager.followUp` and `runFollowUp` hold the follow-up state machine: one task per report recorded as it is created, dispatch, **Retry** on a failed dispatch, a resident refused with relaunch text, and reconciliation when the task is cancelled, deleted or fails to launch (`reconcileFollowUp`, `forgetFollowUpTask`). Its tests are `test/reports-reply.test.ts`, `test/reports-reply-http.test.ts` and `test/reports-follow-up-http.test.ts`.
- `INBOX_ACTIONS` in `src/shared/inbox.ts` already declares `reply` ("{name}, ..." and "reply, ...") and `follow-up` ("{name}, follow up, ..."). The voice router matches them over open cards of the allowed kinds.
- Inherited from Phase 2: `ReplyManager` as the only writer of `voice_replies`, the scope resolver, `voice-replies-routes.ts`, the `reply` voice-card kind, and the handled states.

## Implementation order

1. **Shared follow-up module.** Move the follow-up state machine out of `ReportManager` into `src/server/follow-ups.ts`, parameterized by the owning row's identity, how it is stamped, how it is marked handled, and how it is reopened. `ReportManager` uses it with no behavior change; the existing report tests pass unchanged before any Reply code uses it.
2. **Reply.** `ReplyManager.reply(id, words, submit)`: refuse a Reply already handled; resolve `replyTarget` from the Reply's copied author fields; submit an operator message that names and restates the Reply ("Reply to your answer, filed 12 minutes ago", then the written reply, then the operator's words); on acceptance mark it handled by `reply` and publish `voice_reply_remove` at once. A target that cannot take the message refuses and the Reply stays.
3. **Scope inheritance.** Add nullable `voice_replies.reply_request_id` with `addColumn` and record the request id the outbox assigned. Extend Phase 2's scope resolver: a request whose id is a Reply's `reply_request_id` is in scope whenever that Reply's own request was. Its answer then files as a fresh row under the normal rules.
4. **Follow-up.** `ReplyManager.followUp(id, words, port)` uses the shared module: words required, offered only when a standard session has ended and a repository was recorded, refused for a resident with the relaunch text, created once and dispatched, **Retry** on a failed dispatch. A dispatched follow-up marks the Reply handled by `follow-up`. A cancelled or never-started deleted task reopens it if its cap has not passed. The task's intent is the operator's words followed by the written reply.
5. **Routes and card.** In `voice-replies-routes.ts`: `POST /api/voice/replies/:id/reply` and `POST /api/voice/replies/:id/follow-up`, bodies parsed through `src/server/http-body.ts`. Reply cards offer `reply` or `follow-up` (or the not-running text) by the same rule as report cards, reusing the report card's reply box and follow-up box. The voice router accepts "reply, ..." and "{name}, follow up, ..." on `reply` cards.
6. **Docs.** `docs/attention-and-alerts.md`: answering a Reply, beside "Answering a report". `docs/voice.md`: the Reply forms in "Act on an inbox card by voice".

## Data, migration and compatibility

| Case | Behavior |
| --- | --- |
| Flag off | Routes 404 and no Reply cards render, as in Phase 2. Report reply and follow-up behave exactly as before the extraction. |
| Upgrade | One nullable column. Replies filed before this phase have no `reply_request_id` and offer the new controls. |
| Restart | A follow-up task recorded on a Reply is found again by id. A reply accepted by the outbox before a restart stays handled. Scope inheritance reads the stored column. |
| Expiry | The Phase 2 sweep deletes a handled Reply at its cap; a follow-up task outlives it. |

## Verification and exit

Owns R3 from the root plan. node:test: the report suites pass unchanged after the extraction; Reply reply to a live session, a busy session (queued), a session that cannot take it, a resident run that is up and one that is not; refusal of a handled Reply; scope inheritance under each scope value, including a typed inbox reply under `voice-and-cued`; follow-up create, dispatch, failed dispatch and Retry, cancel and delete reconciliation, and a Reply past its cap; restart with a recorded follow-up. Playwright, through fake harnesses: R3, follow-up from a Reply after the session exits, the resident not-running text, and "reply, ..." with a Reply card focused.

- `node --test --import ./test/setup-state.mjs --import tsx test/reports-reply.test.ts test/reports-reply-http.test.ts test/reports-follow-up-http.test.ts test/voice-inbox-actions.test.ts` plus the new Reply reply, follow-up and scope tests.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and the new and touched specs (`e2e/specs/voice-inbox-replies-answer.spec.ts`, `e2e/specs/reports-reply.spec.ts`) under `npm run test:e2e`.

Merge when a Reply can be answered and followed up with the report rules, its answer files as a fresh row, and every report reply and follow-up test is unchanged and green.

## Downstream contract

This phase ends the Replies work. It leaves `ReplyManager` the only writer of `voice_replies`, and `src/server/follow-ups.ts` the one follow-up state machine for reports and Replies.

## Cross-phase audit

- Created in the phased-plan audit from the approved revision 1 Phase 2 (its Reply, follow-up and scope-inheritance steps), so Phase 2 stays reviewable. D4 and D5 are unchanged; they are delivered across Phases 2 and 4 under one flag.
- The approved draft recorded a scope origin on the delivery row. This phase records `reply_request_id` on the Reply instead, so `operator_request_deliveries` gains no column here, and Phase 3's `answer_level` column is the only delivery-row change after Phase 1.
- Does not edit `src/shared/voice-replies.ts`, `src/server/voice/speech.ts` or `direct-answer-playback.ts`, which Phase 3 edits, so Phases 3 and 4 can merge in either order.
