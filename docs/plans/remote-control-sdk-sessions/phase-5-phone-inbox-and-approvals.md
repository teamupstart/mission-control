# Phase 5: Answer inbox cards and approve tools from the phone

Source plan: `docs/plans/remote-control-sdk-sessions/plan.md` (section 6; decisions D7, D11 to
D14, D22, D28, D29). Index: `docs/plans/remote-control-sdk-sessions/phased-plan.md`. Mock-up:
`docs/plans/remote-control-sdk-sessions/mockups/picks.md` (view 6, inbox history line).

## 1. Outcome

From the phone, the operator works through inbox cards one at a time and approves tool calls,
inside turns their phone messages started. Questions never block a remote-enabled session, and
every phone answer is recorded as the operator's, "via Remote Control".

## 2. Entry criteria

Phase 2 merged (the resolve route refuses non-dashboard human answers) and Phase 4 merged
(`Registry.currentRemoteTurn` and the driver's remote-turn state).

## 3. Scope

In scope: MCP tools `remote_inbox_list` and `remote_inbox_answer`; the token-guarded route
`/api/mcp/remote-inbox/`; the acceptance rule; `ReviewItem.via`; `decideWaitMode` with `remote`;
decline-and-relay in `canUseTool` with one-time grants; the appended system-prompt section for
remote-enabled sessions; the inbox history line; fake CLI support; tests; docs.

Non-goals: residents' profile and lifecycle (Phase 6); any change to the resolve route from
Phase 2.

## 4. Findings and inherited contracts

- MCP tools are registered in `src/mcp/server.ts` (`request_input` posts to the token-guarded
  MCP review channel; `authed(c)` in `src/server/routes.ts`).
- `decideWaitMode` in `src/shared/async-input.ts` returns `call` for non-snoozable kinds.
- `ClaudeSdkSession.canUseTool` in `src/server/harness/claude/sdk.ts` projects a card and holds
  the call; `abandon` resolves with a denial.
- The ask channel (`src/server/ask-channel-prompt.ts`) appends to the system prompt through
  `systemPrompt.append`.
- Reviews and their resolution live in `src/server/reviews.ts`; managed-plan approvals and
  workflow decisions read `by` (`AnswerActorSchema` in `src/shared/protocol.ts`).
- From Phase 4: `Registry.currentRemoteTurn(sessionId)` and the driver's current remote turn.
- `control_session` `resolve_review` and `submit_options` (`src/server/session-control.ts`) are a
  second, existing way a session answers cards: any session holding **Control other sessions**,
  in any turn, recorded as `session:<id>`. The operator chose this as how residents answer inbox
  cards on their behalf (`docs/plans/resident-inbox-answers/plan.md`). It is out of this phase's
  scope and must keep working unchanged: no acceptance-rule check, no remote-turn requirement,
  no change to `CONTINUATION_ACTOR_POLICY` (`session:` stays in `anyWait`) or to the
  "Delegated response from session" prefix in `reviewToolResult`.
- `withAnswerText` (`src/server/review-answer-text.ts`) writes a form's response text from its
  selections when an agent answer carries none. The asking agent reads only `response`.

## 5. Steps

1. Route `/api/mcp/remote-inbox/list` and `/answer`, guarded like the MCP review channel, each
   finding the calling session by env as `createMcpReview` does.
2. List: cards in scope (D11: a session whose task kind launches as a resident, `TASK_KIND_BEHAVIOR[kind].launch === "resident"` in `src/shared/task.ts`, sees every pending card;
   any other session only cards it filed), each with id, kind, title, question, options and the
   filing session's name; record "shown in remote turn <commandUuid>" per card. Step 6 records each approval card it files
   the same way.
3. Answer: enforce source plan 6.2 (flag on; Remote Control `on`; current turn remote with known
   text, read from `currentRemoteTurn`; card shown in a remote turn of this session, by a list
   or by being filed there; in scope; pending). Every kind is allowed
   (D13). Pass the resolution through `withAnswerText` first, so an answer sent as selections
   alone reaches the asker as the chosen options. Resolve through the review manager with `by: "human"` and `via`, so workflow decision
   verification, managed-plan approval and Foreman treat it as the operator. Refusals return a
   sentence the agent can relay.
4. Tools in `src/mcp/server.ts` that call those routes; while the flag is off or Remote Control
   is off they refuse with one sentence.
5. Wait mode: `decideWaitMode` gains `remote`; when true and the session can take a message, every
   kind returns `message` (D14). A call already blocked when Remote Control turns on stays blocked
   (D29); document it.
6. Approvals (D22): in a remote turn, `canUseTool` files the card, records it as shown in the current remote turn (step 2),
   resolves at once with `deny`
   and the relay message of source plan 6.4; an approving answer stores a one-time grant keyed by
   session, tool name and canonical input JSON (sorted keys), expiring after 10 minutes or first
   use (D28); a matching later call consumes it and returns `allow`. Dashboard-started turns keep
   today's held approval.
7. System prompt: while Remote Control is on, append one short section: phone prompts are the
   operator; use the two inbox tools to work through cards on request; relay declined approvals.
8. Inbox history line "Answered via Remote Control (Android)" with the prompt, per the mock-up.
9. Fake CLI: a phone turn that calls a tool needing approval, so a spec can drive decline, answer
   and retry.
10. Docs: `docs/sessions.md` (phone inbox, approvals, D29) and checklist steps 3 and 4;
    `docs/security.md` (acceptance rule and grants).

## 6. Data and compatibility

`ReviewItem.via` is a new optional field; persist it where review resolutions are persisted
(nullable column or JSON field, with a migration beside its upgrade path if a column is needed).
Grants are in memory; a daemon restart drops them, which fails closed.

## 7. Tests and verification

- Unit: each acceptance condition refuses alone; scope for resident and task sessions; every
  kind accepted; `via` recorded and read as the operator by workflow and plan approval; wait mode
  with `remote`; grants match, expire, single use, deny stores nothing, input mismatch refused;
  a phone answer sent as selections alone delivers the chosen options to the asker.
- Regression: the delegated-answer tests in `test/session-control.test.ts` pass unchanged. Add
  one where the asking session has Remote Control on: its question waits in message mode, and
  the `session:` answer still arrives through the continuation outbox with the chosen options.
- E2E (`e2e/specs/remote-control-phone-inbox.spec.ts`): a scripted phone turn lists and answers a
  card and the inbox shows "Answered via Remote Control"; a scripted approval is declined,
  answered, and the retry runs once.
- Focused runs only; typecheck, lint, konsistent. Run checklist steps 3 and 4 with the built app
  and record the results in the PR.

## 8. Merge and exit criteria

Tests pass; from a real phone the operator answers a `request_input` card and approves one
command.

## 9. Downstream handoff

Phase 6 relies on the tools, the system-prompt section and the scope rule (residents see the
whole inbox) applying to resident sessions without change.

## 10. Cross-phase audit

- Does not touch the Phase 2 guard; answers go through the review manager, not the resolve route.
- Leaves `control_session` answering as it is (section 4): the remote-inbox rule governs only the
  remote-inbox route.
- Uses Phase 4's remote-turn state read-only.
- PR #2526 review: an approval card filed in a remote turn counts as shown, so the first phone
  answer is accepted without a list call.
- Resident scope is decided by task kind here, so Phase 6 adds no inbox logic.
