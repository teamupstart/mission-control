# Phase 3 · Always-on listening and interruption

[Approved plan](plan.md) · [Implementation index](phased-plan.md) · Mission Control only

**Entry.** The planning session has published these guides. Wait for [Phase 1](phase-1-push-to-talk.md) to merge. Read the root decisions and shared contracts first. The checkout owns implementation details. Preserve the approved outcomes and explain deviations in the pull request.

## Outcome and scope

With Always-on selected, take a natural turn and interrupt a spoken reply without losing the first word. Reject echo, coughs, background noise and music. Own 2.5, 2.6 and acoustic qualification. Keep the existing Push-to-talk behavior. No changes to message selection, work producers, review semantics or optional recipient inference. This branch needs only Phase 1.

## Extend the listener safely

1. Trace `VoiceListenerHelloSchema`, `VoiceListenerDirectiveSchema` and capture revisions in `src/shared/voice.ts`, `src/server/voice/state.ts`, `capture-grants.ts` and `voice/routes.ts`. Today the listener closes capture on a speak directive or busy player and the daemon rejects playback-time utterances. Add an optional capability negotiated by both ends and a short-lived overlap permit bound to the exact listener, call generation, capture grant and playing job. Follow protocol version rules. Unknown or absent capability means no Always-on conversation. Keep normal Voice and Push-to-talk valid with older peers and the standalone Sherpa listener. Explain a refusal and offer Push-to-talk, without changing settings.
2. Prototype locally on a supported Apple silicon Mac before advertising the capability. In `native/voice-listener/Sources/VoiceListener/` integrate `Microphone.swift`, `Playback.swift`, `Recognizer.swift` and `Listener.swift`. Evaluate platform echo cancellation or a synchronized playback reference with local near-end speech detection. Use a bounded memory-only circular buffer for the lead-in. Compare with speaker-only output. Require evidence of genuine speech rather than amplitude alone. Keep detection during playback local. Never stream background audio to a model. Do not claim support for a device path that cannot isolate speech.
3. On qualified onset stop remaining playback locally at once, retain the onset and lead-in, and send the stop and physical timing through the existing player lifecycle. Correlate the job through its terminal acknowledgment even if recognition finishes later. Require matching permit, listener, grant and epoch at the daemon before admitting the interrupted turn. Preserve stop confirmation and hold-ledger safety for every other job. Revoke on mute, call, device or listener loss, ownership change, switch, invalid timing or replay. Never blanket-remove the while-speaking guard. Feed Phase 1’s normalized onset and completed-turn events. A delayed control from old audio cannot change a new call.
4. Scope endpoint changes to active Always-on conversation. Track the last real voiced sample on a monotonic clock. At about one second of continuous silence close a clear turn. For an uncertain fragment send only the minimum partial transcript for a complete-or-continue choice. Use `src/server/voice/decide.ts` with shared choice validation and schema support in `src/shared/voice-decide.ts`, `voice/decide-prompt.ts` and existing provider adapters. Use the shared forms provider policy if present. Respect provider and runner permission, time and health gates. Schedule a hard listener deadline about 2.5 seconds from the last speech, including all recognition and decision time. When unavailable or unsure allow the remaining local grace, then finalize. A resumed thought cancels the old check and extends the same turn. Never double-send on a late answer. Release still ends Push-to-talk without a completeness call.
5. Preserve platform capture limits, input-gap handling and existing off-call silence delay. Keep the current build path through `scripts/build-voice-listener.mjs` and `npm run build:voice-listener`. Rebuild generated protocols through their owner if needed. Add no new distribution target. Reflect availability and text processing disclosure in the call control and Voice listening documentation. This timing check is independent of paid recipient routing. Reuse contract D exclusively for all interruption events.

## Qualification, exit and handoff

Use deterministic playback and near-end audio fixtures with a known onset. On real supported hardware repeat speaker and headset trials with soft initial consonants, overlapping speech, short yes, noise, music, coughs, echoed assistant words and device changes. Record sample counts, device and OS, onset-to-local-stop p50 and p95, false stops, missed speech, first-word retention and actual pause duration. Target p95 at most 250 ms from sustained onset and require zero echo-triggered turns and false stops on the agreed negative clips. Inspect held-out positives for lost speech. Keep audio private and publish only aggregate results.

Require real qualification for the advertised path. If it fails, keep unsupported paths gated, report the gap and do not call the phase complete. Do not weaken the existing playback safeguards to pass. Phase 4 receives a reliable job identity and onset, including an interruption before a line finishes.

## Focused verification

Use Node 24 or newer. Add the new suites named below, or extend equivalent focused coverage. Use the repository preload, fake harnesses and fake providers. Inspect the built dashboard in both layouts where applicable. Read `e2e/README.md` before writing specs.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-conversation-listener.test.ts test/voice-listener-protocol.test.ts test/voice-speech-http.test.ts test/voice-state.test.ts test/voice-decide.test.ts test/voice-native-cancel.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- voice-conversation-listener.spec.ts voice-ask-aloud.spec.ts voice-push-to-talk-hold.spec.ts
node scripts/check-doc-links.mjs
```

On macOS run `npm run build:voice-listener` then `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test -c release --package-path native/voice-listener --cache-path "$PWD/native/voice-listener/.build/swift-cache" --disable-swift-testing --filter 'Conversation|PlaybackTests|SpeechHandoffTests|ContinuousSpeechTests'`. Include new conversation tests in that filter. Exercise delayed and failed checks, revoked permits, old protocol peers, replays, press-to-stop regression, ordinary fixed delay and the 300-second capture boundary. Automated providers and agent sessions must be fakes.

## Cross-phase audit

The adapter preserves Phase 1’s generation, job and onset contracts. Phase 2 consumes completed turns and emits work events through the other side of the same contract. No dependency on its storage, hooks or tests. Phase 4 requires this phase for interruption timing. Phase 5 may reuse the bounded choice facility without turning completeness into recipient inference.
