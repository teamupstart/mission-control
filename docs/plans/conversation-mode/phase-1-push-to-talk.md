# Phase 1 · Push-to-talk conversations

[Approved plan](plan.md) · [Implementation index](phased-plan.md) · Mission Control only

**Entry.** The planning session has published these guides. No implementation prerequisite. Read the root decisions and shared contracts first. The checkout owns implementation details. Preserve the approved outcomes and explain deviations in the pull request.

## Outcome and scope

A person can start, switch and end a real Push-to-talk conversation with any reachable running session. A released hold reaches the one selected session without a name or countdown. Its short reply plays once. The full transcript remains available. Own decisions 1.1 to 1.3, 1.7, 1.8, 2.4 and 2.7. Keep busy messages queued with an audible explanation until Phase 2. Preserve any still-needed manual inbox interaction. Explain the Push-to-talk limitation in the preview. No automatic Always-on capture, voice submission of questions, work narration or guest routing yet.

## Build the call from input to sound

1. **Define ownership.** Extend `src/shared/feature-flag-registry.ts` and shared Voice contracts with a default-off preview, proposed `voice-conversation`. Gate with Voice, spoken replies, playback and source availability. Use the shared runtime predicates, roster and speaker identity. Test gates live, including off during a pending start. Keep shared imports browser-safe. No new operator preference or database column is needed for transient call state.
2. **Make one coordinator.** Under `src/server/voice/`, have Voice state own the coordinator in contract A. Use idle, connecting, connected and retiring transitions. A generation change invalidates partial captures, pending model work, unplayed speech, retry timers and guidance. Expose immutable current target, eligibility, turn and playback observations through contracts A to D. Keep listener eligibility and normalized event conversion in a dedicated adapter so Phase 3 can add support without editing delivery. Permit only capable Push-to-talk for now. Subscribe to registry removal, speaker and config changes, listener lease and detected calls. Stop on target unavailability without removing a session. Never restore a call on restart or expire a healthy one on silence.
3. **Connect controls.** Add authenticated, gated start and end mutations under the existing Voice routes, using shared schemas and `parseBody`. Validate expected generation and target before changing state. A repeated start on the same target must be idempotent. A failed switch leaves the old target intact. Publish only bounded target, mode, status and generation in `VoiceState`. Update canonical comparison, off state, snapshot and live rendering via the existing voice event. Reuse `src/web/lib/api.ts`, `SpeakerToggle.tsx` placement in `layouts/ConsoleDetail.tsx` and the Board session surface in `BoardCardPanel.tsx` or its shared detail. Offer a labelled toggle, active recipient, End, and reasons when unavailable. An unnamed session is reachable by button. No new overlay or microphone preference.
4. **Claim the capture before dictation.** Trace `src/server/voice/routes.ts` from speech onset and preview through `/voice/utterances` to `VoiceRouter.accept`. Reserve whole commands “talk to [call sign]” and “end conversation” before field insertion, including command-prefix preview suppression and rollback of only the owned preview. Use the existing name matcher without waking a hibernated task. Check stable session and work identity at commit. Preserve manual edits. While connected, bypass field, form, split, name, separator, cancel countdown, ordinary stop and resend routing. Capture end or switch even over pending speech. Discard retired onset tokens before any fallback. Retain the press-to-stop handshake, key-up drain and exactly one completed hold. Preserve the interrupted job and physical press identity through release.
5. **Deliver and guide.** Follow `src/server/routes.ts` into `pending-turns.ts`, `submitSpoken` and `delivery-ledgers.ts`. Use one utterance ID, request and original spoken words. Associate the call at submission in bounded memory. Inject the root’s guidance as scoped control context at activation and when preparing a still-current turn. Preserve the operator’s original words separately. Use harness capabilities for a safe live update, otherwise attach at next input. Do not manufacture a work request to start a call. On exit cancel queued guidance and revoke active scope via supported context or a neutralizing control at the next safe boundary. A previously queued message survives without stale instructions. Introduce a busy session immediately using only verified Registry status. Use the operator-name setting if present, never infer a name.
6. **Verify the answer.** Extend `voice/direct-answer-policy.ts`, `direct-answer-records.ts` and `direct-answer-playback.ts` at their existing request and final boundaries. Ensure a conversation request receives attribution even if normal direct answers are restricted. Keep the native receipt or parent proof and exact proposed final checks. Parse one top-level, complete `<spoken>…</spoken>` block from the verified assistant message only. Reject nested tags, multiple blocks, quoted or fenced examples, unsafe text, excessive length and fragments. Require one to three concise sentences within the existing speech budget. Preserve normal transcript and reply filing. For missing or invalid content issue one bounded summary-only follow-up bound to the original response, with no work replay, tool actions or recursive retry. On failure say so. Never recover from interrupted playback by speaking again.
7. **Arbitrate sound.** Use the existing speech manager, assigned voice and announcement claims. Reserve the request final once, suppress competing generic announcements and every other session while connected. Keep their inbox records. A trusted system cue can identify, announce a queue, refusal or failure. Revalidate eligibility at admission, audio fetch and handoff. Stop the whole job on press, mute, call, switch or exit. Suppress delayed or held replay. Distinguish actual start from enqueue and completion from interruption. Keep ordinary inbox rules for unheard replies. Expose the same bounded lifecycle observations to future producers.

## Exit and handoff

Merge only when the complete Push-to-talk loop works with preview on, off restores existing Voice unchanged and all supported terminal and SDK examples preserve identity. Document prerequisites, current limits, draft protection and flag rollback in README, Voice and feature flag guidance. Provide independently usable input and delivery interfaces. Separate work-event producers from listener negotiation. Reserve a hook for the active question and guard automatic session notices at admission and again before playback. Keep question review controls in the inbox.

## Focused verification

Use Node 24 or newer. Add the new suites named below, or extend equivalent focused coverage. Use the repository preload, fake harnesses and fake providers. Inspect the built dashboard in both layouts where applicable. Read `e2e/README.md` before writing specs.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-conversation.test.ts test/voice-delivery.test.ts test/voice-spoken-replies-http.test.ts test/voice-call-hold-direct-answers.test.ts test/voice-state.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- voice-conversation.spec.ts voice-dictation.spec.ts voice-spoken-message.spec.ts spoken-answer-adapters.spec.ts
node scripts/check-doc-links.mjs
```

Exercise two windows, both layouts, an unnamed session, resident and ensemble identity, stale same-name switch, mid-hold exit, draft correction, mute and call detection, pending queue, unavailable speaker, duplicate finals, injection attempts and exactly one fallback. Prove there is no second delivery and no next-session speech. Capture the rendered controls and fake audio job sequence.

## Cross-phase audit

The base exposes contracts A to D together. Phase 2 can add a busy dispatch decision and an announcement producer without touching listener grants. Phase 3 can attach native events without owning the queue. Preserve physical press timing for Phase 4’s early yes. Phase 5 alone may relax suppression of other sessions.
