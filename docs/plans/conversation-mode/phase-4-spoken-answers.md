# Phase 4 · Spoken answers and confirmation

[Approved plan](plan.md) · [Implementation index](phased-plan.md) · Mission Control only

**Entry.** The planning session has published these guides. Wait for [Phase 2](phase-2-working-sessions.md) and [Phase 3](phase-3-always-on.md) to merge. Read the root decisions and shared contracts first. The checkout owns implementation details. Preserve the approved outcomes and explain deviations in the pull request.

## Outcome and scope

Answer a single ordinary inbox question away from the screen. Hear the proposed answer, correct it or confirm with “yes” even while it is being read. Own 1.5, 2.1, 2.2 and 3.3 for the active session. Leave all other sessions silent. No guest selection, authorization changes, plan filling or general-purpose voice approvals.

## Bind an exchange to the question

1. Join the Phase 2 question hook to the Phase 3 normalized playback and onset events. Trace `src/server/routes.ts` through `voiceQuestion`, `VoiceQuestions.forSession` and `resolve`. Today the filter accepts input reviews with at most one decision and excludes stored intent. Use it as an upper bound. Validate a still-pending ordinary question and the owner’s supported answer semantics. Exclude approvals, plan decisions, pane and manual-only prompts, ambiguous items and requests requiring protected action. A model cannot classify a protected prompt as safe. If the type or authority is unclear, explain the manual action aloud and preserve the inbox. Never bypass a plan gate.
2. Implement one transient exchange under the Voice coordinator, keyed by generation, target, work identity, review ID, immutable question version or content fingerprint, proposal sequence and playback job. Retain only bounded state through asking, listening, reading back, awaiting yes and committing. Source new questions from the existing filing owner. Use stable order for multiple questions. Speak only one at a time, identify the session and ensemble context, state the question plainly and offer choices in short groups. Respect privacy restrictions. Recheck the same review before accepting a natural answer. For a guest, require a fresh answer begun after the guest’s question finishes playing. Compare the physical onset or hold press with successful playback completion for that question and version. Delayed recognition cannot make an earlier capture eligible. Neither the held words nor the recipient choice may stage an answer. If playback was interrupted, repeat the question before accepting an answer. A different focused card cannot steal the exchange.
3. Reuse `src/server/voice/questions.ts` option matching and allowed free text. Require clarity before staging a proposal. Support ordinary language, exact choices, “let’s discuss”, clarification and “no, use …”. Keep discussion attached to the current question without resolving it or queuing unrelated work. If uncertain, ask again or keep the question in the inbox. An option literally named Yes is an answer first and requires its own readback. Reject readback that cannot safely convey the complete proposed meaning. Keep review data and confirmations separate from arbitrary session speech.
4. Read the proposal and ask for confirmation through contract C. Arm yes on actual readback start, never while queued. Match an affirmative captured during that job or while its same proposal is still awaiting confirmation. A Push-to-talk press during readback can stop audio before recording starts. Preserve the press association through release. Always-on uses the authenticated near-end onset. An early yes is valid even if it cut off the line. A playback stop alone is never assent. Suppress echoed words and stale captures. Corrections disarm the previous version before replacement. No, timeout, unresolved input, manual edits, replacement, resolution elsewhere, speaker loss, mute or exit cannot submit. Expire to an open inbox item without a default answer.
5. Skip the ordinary `VoiceRouter` countdown for this path even when the configured window is zero. Commit once via the existing `ResolveReviewSchema` and `resolveReview` human-answer path. Check version, owner, action and pending state at commit. Synchronize simultaneous voice and dashboard attempts through the review owner. Only a committed result earns a spoken success. Preserve the manual draft on failure. Update the existing attention-inbox presentation and Voice state as needed without putting decision controls into the conversation. Keep question text out of the global projection.
6. Publish a terminal exchange outcome for later guest return. A dismissal of the temporary exchange leaves the underlying review pending unless separately resolved through its usual action. Clean up all listeners and bounded proposal data on retirement. Turning the preview off must restore ordinary timer-based Voice behavior without converting outstanding proposals to timers.

## Exit and handoff

Merge when both modes can ask, correct, read back and confirm without a visible dashboard, including early yes, with exactly one review result. Document the confirmation boundary, privacy restrictions and inbox fallback. Phase 5 may offer this exchange only to a validated guest and must use its genuine terminal outcome.

## Focused verification

Use Node 24 or newer. Add the new suites named below, or extend equivalent focused coverage. Use the repository preload, fake harnesses and fake providers. Inspect the built dashboard in both layouts where applicable. Read `e2e/README.md` before writing specs.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-conversation-answers.test.ts test/voice-answer-http.test.ts test/voice-answer-routing.test.ts test/voice-inbox-actions.test.ts test/voice-inbox-announcements.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- voice-conversation-answers.spec.ts voice-answer-card.spec.ts voice-answer-handoff.spec.ts voice-plan-form.spec.ts
node scripts/check-doc-links.mjs
```

Exercise delayed recognition crossing a correction, yes before playback, yes during playback, ordinary yes after playback, synthetic echo, stale guest-like targets, concurrent manual submission, cancel, silence, expired and replaced review, unclear option and non-eligible prompt. Verify both listening modes through real daemon and fake player events. Check that the attention inbox changes once and no generic notice repeats the question.

In the answer suite, simulate a guest question using the exchange interface alone. Deliver an earlier capture after playback completes. Assert no proposal, readback or resolution. A fresh answer must trigger readback and stay pending until a separate explicit “yes” after readback starts.

## Cross-phase audit

Phase 2 supplies the unique filing event and current identity. Phase 3 supplies playback and physical onset attribution. Phase 1’s ordinary turn handler runs only when this exchange has no claim. A valid user interruption does not retire the proposal before the corresponding capture is classified. Contract E reserves held speech for routing. The guest exchange starts without a proposed answer. Phase 5 cannot reinterpret a bound yes or reuse the normal auto-submit timer.
