# Phase 2: Harden the inbox resolve route

Source plan: `docs/plans/remote-control-sdk-sessions/plan.md` (section 8.3, decision D10).
Index: `docs/plans/remote-control-sdk-sessions/phased-plan.md`.

## 1. Outcome

Only the operator's dashboard can answer an inbox card as `human` through
`POST /api/reviews/:id/resolve`, and only a token-carrying caller can answer as `foreman`. A
session's shell (or any bare local client) that posts to the route is refused. This closes the
gap before Phase 5 lets the phone answer cards through its own guarded route.

## 2. Entry criteria

None. Runs concurrently with Phases 1 and 3.

## 3. Scope

In scope: the resolve route's caller check, its tests, and `docs/security.md`.

Non-goals: any Remote Control code; a new operator credential; other mutating routes (record
them in the PR as follow-ups if found unguarded the same way).

## 4. Findings and inherited contracts

- The route is in `src/server/routes.ts` (`app.post("/api/reviews/:id/resolve", ...)`, built on
  `createReviewResolver`). Today the only guard is the global `requireLoopback` Host check.
- `by` comes from `sessionControlActor(c.req.raw) ?? parsed.data.by`; `AnswerActorSchema` in
  `src/shared/protocol.ts` is `"human" | "foreman"`.
- `isAgentCaller`, `isOperatorDashboardRequest` and `sessionControlCallerRefusal` live in
  `src/server/session-control.ts`. `isOperatorDashboardRequest` is a documented context check,
  not authentication (`docs/workflows.md`).
- `checkToken` in `src/server/auth.ts` validates `x-harness-token`.
- Voice answers already carry a native claim (`VOICE_FORM_CLAIM_HEADER`, `isIntentOperator`,
  `trustedLoopbackJsonRequest`); workflow decisions check `trustedLoopbackJsonRequest` and
  `sessionControlCallerRefusal`.

## 5. Steps

1. Find every caller of the route before changing it: the dashboard (`src/web/`), voice, Foreman
   (`x-mission-operation-actor: foreman`), the desktop shell, `mctl`/headless clients
   (`src/modv2/`), and tests. List them in the PR.
2. Add one guard at the top of the handler, after parsing:
   - `by === "human"`: allowed when `isOperatorDashboardRequest(c)` or the existing native voice
     claim path applies; otherwise 403 with "Only the Mission Control dashboard can answer this
     card." A caller that already proves the operator another way (the headless client, if it
     exists) keeps working through its existing proof; do not widen the check for it.
   - `by === "foreman"`: requires `checkToken(c.req.header("x-harness-token"))`; otherwise 403.
   - `by` starting with `session:`: allowed unchanged. Only `/mcp/session-control/act` sets it,
     on its own in-process request, after checking the caller's **Control other sessions**
     grant. Guard on the computed `by` (after `sessionControlActor`), never on
     `parsed.data.by`: the delegated request's body says `human`, so a guard on the body would
     refuse every `control_session` answer. The operator relies on this path for residents
     answering inbox cards (`docs/plans/resident-inbox-answers/plan.md`).
3. Keep the voice, workflow-decision and managed-plan branches unchanged after the guard.
4. Update `docs/security.md` with the rule and its limit (a local process that forges browser
   headers is not stopped; source plan 8.3).

## 6. Data and compatibility

No schema change. A caller that relied on posting as `human` without being the dashboard breaks
by design; the PR names any such caller found in step 1 and how it was moved.

## 7. Tests and verification

- New `test/review-resolve-caller.test.ts` (in-process HTTP, `node:test`): dashboard request
  (same-origin `Sec-Fetch-Site`) answers; bare request without browser headers is 403; request
  with `x-harness-token` as `human` is 403; `foreman` with the token answers; `foreman` without it
  is 403; a voice-claimed answer still answers; a delegated `control_session` answer
  (`session:<id>`) still answers.
- The delegated-answer tests in `test/session-control.test.ts` pass unchanged, in particular
  "review answers preserve delegation, ownership, structured choices and continuation delivery"
  and "a delegated answer sent as selections alone reaches the asker as the chosen options, not
  '(no answer given)'". Do not edit them to fit the guard.
- Run the existing review and inbox unit tests that touch the route, by file. Run the inbox e2e
  specs that answer cards (`e2e/specs/inbox-decision-forms.spec.ts` and any spec that resolves a
  card) after `npm run build`.

## 8. Merge and exit criteria

Tests above pass; `npm run typecheck`, `npm run lint`, `npm run konsistent` pass; the PR lists
every caller and its outcome.

## 9. Downstream handoff

Phase 5 relies on: `POST /api/reviews/:id/resolve` refusing agent and bare callers that claim
`human` or `foreman`. A session can then answer a card only two ways: Phase 5's token-guarded
remote-inbox route with its acceptance rule (recorded as the operator), or `control_session` with
a **Control other sessions** grant (recorded as `session:<id>`, never as the operator). Later
phases must not add a bypass to this guard, and must not remove the second path.

## 10. Cross-phase audit

- No file overlap with Phases 1, 3, 4, 6 except `src/server/routes.ts`, where Phase 3 adds new
  routes elsewhere in the file (textual rebase only).
- Phase 5 records answers with `by: "human"` plus `via`; it goes through the review manager
  directly, not this route, so this guard does not block it.
