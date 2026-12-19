# Phase 4: Show phone messages as operator steering

Source plan: `docs/plans/remote-control-sdk-sessions/plan.md` (sections 4 and 7; decisions D6,
D23, D26). Index: `docs/plans/remote-control-sdk-sessions/phased-plan.md`. Mock-up:
`docs/plans/remote-control-sdk-sessions/mockups/picks.md` (view 6, transcript tag).

## 1. Outcome

A message typed on the phone into a remote-enabled session is recognised, recorded with its text,
shown in the transcript as "via Remote Control (Android)", counted as the operator's steering by
Goal and Foreman, and marks the session as working until its turn ends.

## 2. Entry criteria

Phase 3 merged.

## 3. Scope

In scope: the one rule of source plan section 4, the `remote_turn` event, `TurnOrigin` `"remote"`,
transcript attribution, Goal and Foreman readers, turn bookkeeping, hook-capture dedupe, the
transcript tag in the dashboard, fake CLI phone prompts, tests and docs.

Non-goals: inbox tools, approvals and wait mode (Phase 5); residents (Phase 6).

## 4. Findings and inherited contracts

- From Phase 3: Remote Control state on the driver and `Session.remoteControl`; the
  `remote_control` event; the manual checklist section in `docs/sessions.md`.
- `acceptTurn` in `src/server/harness/claude/sdk.ts` stamps `uuid: turn.clientMessageId` on
  Mission Control's own frames. `consume()` ignores `command_lifecycle` today, and an assistant
  frame already sets `turnActive` for a turn the CLI starts itself.
- `session.hooks()` registers `PreToolUse` and `PostToolUse` only.
- `TurnOrigin` in `src/shared/types.ts` is `"foreman" | "harness" | "workflow" | "session" |
  "resident" | "intent"`; `attributeTranscript` is in `src/server/transcript-attribution.ts`.
- Goal readers: `src/server/goal/prompt.ts`, `src/server/goal/refiner.ts`; capture through
  `Registry.captureAcceptedPrompt` and `Registry.captureHookGoalPrompt` (the operator's own
  settings hook also fires for phone prompts).
- Foreman readers: `src/server/foreman/verifier-transcript.ts`, `queue-verify.ts`,
  `intent-draft.ts` treat a user turn with no origin as the operator.
- Spike evidence (source plan 1.2): phone frames `command_lifecycle` queued, started, completed
  with `command_uuid`; SDK `UserPromptSubmit` callback with `prompt` and `prompt_id`; JSONL user
  row with `origin.kind: "human"`, `turnOrigin: "human"`, `clientPlatform`, `turnAttributionKey`.

## 5. Steps

1. Driver: keep a bounded set of sent `clientMessageId`s; parse `command_lifecycle`; track the
   current remote command; register a `UserPromptSubmit` hook callback that pairs text and
   `prompt_id` with it; after `result`, confirm from the JSONL row (`claudeSdkTranscriptPath`) by
   `turnAttributionKey`; emit `remote_turn` (source plan section 4, steps 1 to 5). Expose the
   current remote turn on the driver for Phase 5's approval hook.
2. Registry: handle `remote_turn`; keep `currentRemoteTurn(sessionId)`; set and clear
   `turn_in_progress` and the working state; capture the prompt as accepted operator steering
   with origin `remote`; dedupe the settings-hook capture by `prompt_id`.
3. `TurnOrigin`: append `"remote"` last; attribution marks the JSONL user row by
   `turnAttributionKey` with platform.
4. Goal and Foreman: treat `remote` as the operator in every reader listed above.
5. Dashboard: the transcript tag per the picked mock-up.
6. Fake CLI: a test hook that injects a phone prompt (lifecycle frames, the
   `UserPromptSubmit` hook request, the JSONL row, then a normal reply).
7. Checklist: add source plan 9.3 steps 2, 5 and 6 to `docs/sessions.md`; extend the manual
   harness to log the parsed remote turn.

## 6. Data and compatibility

No migration. `TurnOrigin` gains a value at the end; persisted ids are append-only, nothing is
renamed or reordered. When the hook is missing (older or newer CLI), the JSONL confirmation still
tags the transcript and `currentRemoteTurn` reports the text as unknown (Phase 5 fails closed).

## 7. Tests and verification

- Unit: own ids ignored; unknown id tagged; hook pairing; JSONL confirmation wins on mismatch;
  missing hook; phone message during a running dashboard turn; dedupe of the settings-hook
  capture; Goal and Foreman readers count `remote` as the operator.
- E2E (`e2e/specs/remote-control-phone-turn.spec.ts`): a scripted phone prompt shows the tag
  and the working state, then idles.
- Focused runs only; typecheck, lint, konsistent. Run checklist steps 2, 5, 6 with the built
  app and record the results in the PR.

## 8. Merge and exit criteria

Tests pass; a real phone message appears tagged in the transcript and in Goal.

## 9. Downstream handoff

Phase 5 relies on `Registry.currentRemoteTurn(sessionId)` returning `{ commandUuid, promptId,
text, clientPlatform, startedAt }` or null, and on the driver knowing, inside `canUseTool`,
whether the current turn is remote. Neither may be weakened later.

## 10. Cross-phase audit

- Uses Phase 3's event union and driver state without changing them.
- Phase 6 needs nothing from this phase except that resident sessions get the same behaviour,
  which they do because residents run on the same driver.
