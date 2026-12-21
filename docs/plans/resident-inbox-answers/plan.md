# Residents answering inbox cards on the operator's behalf

Status: decided and partly shipped in the same change. Date: 2026-12-19.

## 1. Outcome

A resident the operator trusts can answer other sessions' inbox cards for them, and the asking
session receives the answer it was given, including the options chosen. Remote Control's
later phases keep this working.

## 2. Operator decisions

| ID | Decision | Answer | Source |
|---|---|---|---|
| R1 | New resident-only "answer my inbox" setting, or the existing grant | Use the existing **Control other sessions** grant. No new setting, profile field, tool or flag | Operator, 2026-12-19 (after dismissing the first grill round) |
| R2 | Fix the delivery bug now or inside a later feature | Fix it now, in this change | Operator, 2026-12-19 |
| R3 | Remote Control Phase 5 must not break this | Amend the Remote Control plan (root, Phase 2 and Phase 5) so both phases keep `control_session` answering working, with tests named as regressions | Operator, 2026-12-19 |

The first grill round (grant separation, lifetime, scope, interface, ordering) was dismissed.
Its questions are superseded by R1 and are not carried as open decisions.

## 3. How it works today (verified on main at 82f44de2b)

- **The grant.** A resident whose pinned profile turns on **Control other sessions**
  (`ResidentAuthoritySectionSchema.controlOtherSessions`, `src/shared/residents.ts`) receives the
  session-control grant from the operator's desktop **Launch** click or
  `mctl resident start --control-sessions`. The Registry holds it in memory, bound to the run's
  conversation identity; a resident run's grant is restored once after a daemon restart.
  The operator revokes it from the session's control menu. See `docs/security.md`,
  "Delegated session control" and "Resident launch grants".
- **Answering.** `control_session` with `resolve_review` (inbox cards) or `submit_options`
  (an SDK session's own question form) answers another live session's card. The daemon checks the
  caller's grant (`sessionController`), refuses the caller's own session ("No such other live
  session") and a card that is not the target's ("Review does not belong to the target
  session"), then sends the request through the dashboard's own handler with the actor
  `session:<resident session id>` set in-process (`src/server/session-control.ts`).
- **What the experiment misread.** `read_sessions` on one session returns the *target's*
  `Session` object, so `sessionControlEnabled: false` there was the target's flag, not the
  resident's. The resident did hold the grant.
- **Attribution.** The card is recorded `answered` with `resolvedBy: session:<id>`. It is not
  the operator's answer: it never counts as human approval (`isApprovingActor`), and the asking
  agent reads it prefixed `Delegated response from session <id>:`.
- **Cards a delegated answer can never settle**, because the server already refuses any
  non-operator actor: final managed-plan approval and "approve all future bundles", resident
  instruction changes, goal amendments, intent cards, project trust, operator-only prompts,
  workflow grants, and Remind me later.
- **Not resident-only.** The session menu can also grant control to an ordinary task session.
  R1 accepts that: the grant, not the session kind, is what allows answering.

## 4. The delivery bug (fixed in this change)

Cause: the asking agent receives only the card's `response` text (`reviewToolResult` in
`src/shared/review-item.ts`). The dashboard, voice and home sessions flatten a form's
selections into that text before resolving. A `control_session` answer that sent `selections`
(with notes) and no `response` stored `response: null`, so the asker read
"(no answer given)" while the choices sat unread in the record.

Fix: `withAnswerText` in the new `src/server/review-answer-text.ts` writes the response from the
selections, in the dashboard's exact wording (`formatResponse`, `decisionLead`, and
`restoreRequestInputText` under the inbox direct-answers flag), whenever an answer carries
selections and no text. Text the answerer wrote is kept as written. The session-control action
route applies it before delegating to the resolve route. Remote Control Phase 5's phone route
is told to apply it too (section 5).

Test: `test/session-control.test.ts`, "a delegated answer sent as selections alone reaches the
asker as the chosen options, not '(no answer given)'": a two-question plan form answered by
selections and a note is delivered as the formatted choices with the delegation prefix, and an
answer with written text keeps that text.

## 5. Remote Control reconciliation

The Remote Control plan (`docs/plans/remote-control-sdk-sessions/`) is amended in this change:

- **Phase 2, resolve-route hardening (running now).** Its guard must read the computed actor
  (`sessionControlActor(c.req.raw) ?? parsed.data.by`). A delegated request's body says
  `by: "human"`, so a guard on the body would refuse every `control_session` answer. A
  `session:` actor passes unchanged. The delegated-answer tests in
  `test/session-control.test.ts` must pass unedited. The handoff sentence that called Phase 5's
  route "the only way a session can answer a card" now names both paths.
- **Phase 5, phone inbox and approvals.** `control_session` answering is recorded as an existing
  contract the phase must leave unchanged: no acceptance-rule check or remote-turn requirement
  on it, `session:` kept in `CONTINUATION_ACTOR_POLICY.anyWait`, and the "Delegated response"
  prefix kept. Its `remote_inbox_answer` passes resolutions through `withAnswerText`, because it
  has the same selections-only gap. A regression test covers a delegated answer to a session that
  has Remote Control on (its question waits in message mode and the answer arrives through the
  continuation outbox).
- **Root plan.** Section 8.3 adds the delegated-actor bullet; section 6.1 states that the phone
  tools add a path and do not replace `control_session`.

Order: the bug fix lands independently of Phase 2. Phase 2's CI runs the delegated-answer tests,
so a guard that broke them fails before merge.

The running Phase 2 session started before these amendments; its task text does not include
them. The tests are the enforcement. The operator may also want to point that session at this
plan.

## 6. Not explained yet: the second experiment round

The asking session's second `request_input` never registered a card. Nothing found on main
explains it: the open-question limit returns an error rather than hanging, and only a call-mode
retry supersedes an earlier card. No logs from that run were available. If it recurs, capture
the asking session's MCP call and the `reviews` rows for that session at that time before
changing anything. It is not treated as related to the delivery bug.

## 7. Follow-ups, not scheduled

- A resident with control can approve or reject diff and plan review cards and answer any
  question card not listed in section 3, which includes high-impact ones. R1 keeps today's
  scope; narrowing it would be a separate decision.
- `docs/residents.md` could gain a short "answering your inbox" note pointing at the grant.

## 8. Verification

- `node --test --import ./test/setup-state.mjs --import tsx test/session-control.test.ts`
  (delegated-answer and review tests): pass.
- Oxlint on the changed files: clean. `npm run konsistent`: no findings in changed files. Doc link
  check: pass.
- Typecheck is left to CI: locally, both `npm run typecheck` and a typecheck of only the changed
  files timed out (20 and 15 minutes) under host load.
- No UI change, so no Playwright spec. No full unit or e2e suite run locally; CI covers it.
