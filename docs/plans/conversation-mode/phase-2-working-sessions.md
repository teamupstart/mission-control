# Phase 2 · Working sessions and progress

[Approved plan](plan.md) · [Implementation index](phased-plan.md) · Mission Control only

**Entry.** The planning session has published these guides. Wait for [Phase 1](phase-1-push-to-talk.md) to merge. Read the root decisions and shared contracts first. The checkout owns implementation details. Preserve the approved outcomes and explain deviations in the pull request.

## Outcome and scope

Give a busy agent a new turn without stopping its work. Say when a message has to wait. Let the session speak once at work start, at a blocker or input request and on completion, with occasional meaningful milestones. Own 1.4 and proactive speech. This must work on the Phase 1 Push-to-talk build. Leave native capture, answering reviews and guest routing alone.

## Delivery and work events

1. Trace `src/server/routes.ts` spoken delivery through `pending-turns.ts` from `submitSpoken` to `nextDelivery`, claim and handoff. `db.ts` expressly restricts `expeditePendingTurn` to rows without spoken words. Keep that public guard and the ordinary voice queue unchanged. At the delivery decision, consult the live association from contract B for exactly the eligible queued row, revision, generation, session and episode. The Voice router must never issue its own transport send.
2. If busy, offer an immediate steer only when the shared harness/runtime capability, delivery order, current turn and existing review, pause, resident and safety gates permit. Use the ordinary claim, SDK or terminal delivery owner, spoken transcript preparation and steer receipt tracking. Never send raw keystrokes or escalate to interrupt. Track the attempt against the existing row. Clear eligibility on confirmed pre-acceptance refusal and let the same row drain normally. Announce a real wait once. Preserve the queue if unsupported. After ambiguous acceptance keep the same reservation and reconcile before further action. Confirm read evidence before claiming success. Reuse durable outbox claim state for crash recovery. Default any row without a live call binding to ordinary semantics. No new persisted delivery mode or migration is expected.
3. Connect normalized Registry work cycles to a dedicated conversation work observer in the daemon, wired beside `InboxAnnouncer` and written-answer scanning in `src/server/index.ts`. Correlate start, blocked, input-needed and completed events with the exact episode, cycle and request. Validate a live work start through `voice/direct-answer-records.ts` where available. Reuse `voice/announcements.ts` question filing and revision events. Expose a single handoff for Phase 4 to speak an eligible question instead of also playing its generic alert. Until then identify the need and explain the inbox action. Never resolve it here.
4. Extend the existing attributed reply path in `src/server/routes.ts` and its MCP schema and adapter owners to accept a bounded live marked update tied to the caller’s active work. Document its use in the scoped guidance. Require valid session, request or verified active cycle, event kind and deduplication key. Interim speech cannot claim a final or authorize another tool. Reject unbound text and historical transcript rescans. On runtimes without safe interim injection use only trusted, state-derived status cues for observed transitions. Never speak unmarked model prose. Provide the attributed milestone path for each supported runtime and verify its behavior on an already running job.
5. Admit each meaningful event through contract C. Allow a new progress line only for changed work evidence and at least three minutes after the previous progress line for that episode. Have the agent identify the concrete milestone. Repeated wording, polling and elapsed time alone are insufficient. Keep a bounded per-episode clock across target changes. A blocker, start or final uses its own slot. Coalesce repeated or superseded needs, capacity retry transitions and equivalent native and MCP signals. Favor the verified marked final over generic completion. Withdraw stale starts and progress at completion, preserving normal reply filing and Phase 1’s single recovery attempt.
6. Recheck ownership before playback. Keep the original work moving through interruption or a future guest exchange. Offer a way to revalidate the latest unresolved blocker or result when the floor returns. On permanent exit discard deferred cues and detach observers. Keep diagnostics free of answer content.

## Exit and handoff

Prove exactly-once delivery and truthful queue or refusal feedback for supported and unsupported busy sessions. Document work behavior, cue priority and the steering restriction in the Voice work guidance. A working session may now raise an ordinary question and publish the current state. Phase 4 will decide whether an answer can be spoken. Disabling the preview returns to existing queue and announcement policy.

## Focused verification

Use Node 24 or newer. Add the new suites named below, or extend equivalent focused coverage. Use the repository preload, fake harnesses and fake providers. Inspect the built dashboard in both layouts where applicable. Read `e2e/README.md` before writing specs.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-conversation-work.test.ts test/pending-turn-manager.test.ts test/pending-turn-db.test.ts test/voice-spoken-turn.test.ts test/voice-speech-announcements.test.ts test/voice-inbox-announcements.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- voice-conversation-work.spec.ts voice-spoken-receipt.spec.ts voice-spoken-announcements.spec.ts
node scripts/check-doc-links.mjs
```

Test confirmed refusal, indeterminate handoff, crash recovery, busy-to-idle race, two rapid turns, steering blocked by a pending review, changed episode, duplicate callbacks and a muted speaker. Advance a fake clock across 179 and 180 seconds, with and without changed evidence. Verify a new blocker bypasses throttling and completion speaks once. Check that the original ordinary spoken row still rejects manual expedite.

## Cross-phase audit

Compared with Phase 1’s single outbox and marked final. Live steering changes selection of one existing claim, never the user’s text or the manual action. Checked against the completed listener guide. Phase 3 consumes no work events and edits no pending-turn code. Both branches use contract C as published by 1. Phase 4 inherits the question handoff and Phase 5 can revalidate deferred results.
