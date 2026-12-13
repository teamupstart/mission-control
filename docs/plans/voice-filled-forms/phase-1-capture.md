# Phase 1 · Speech activity and capture

Give the daemon a reliable way to recognize a pause while the speaker is still holding push-to-talk or has hidden the transcript. Existing dictation, addressing and overlays must behave exactly as before.

**Entry** · teamupstart/mission-control only. Read the [product plan](plan.md) and [merge sequence](phased-plan.md). Requires the planning merge only. No prior code phase. This work can merge before or after Phase 2. It owns listener plumbing and the capture boundary. It does not add a visible flag, form, keyword, provider call or new delivery path.

## Why the current stream is insufficient

The Swift listener joins multiple phrases into one held message. Sherpa emits growing previews from its supported recording path. The overlay can trim words and `VoiceStateStore.reportTranscript` rejects samples when display is off. No change in recognized text is insufficient proof of silence. The daemon also handles direct local holds, whose final delivery requires an authorized key-up.

## Implementation order

1. Extend the listener types in `src/shared/voice.ts` and the corresponding listener directive and client codecs. Negotiate an optional activity capability independently of display. Keep the existing strict payloads valid. A new listener talking to an old daemon sends the old shape. Expose a daemon opt-in callback that defaults to inactive until Phase 3. Test it with an injected subscriber.
2. In `native/voice-listener/Sources/VoiceListener/Microphone.swift` derive an activity boundary from voiced and quiet samples. In `Listener.swift` emit the best cumulative words and a numbered pause after roughly 750 ms of actual quiet, once per speech interval. Preserve the first-preview hold, normal end-of-speech delay, duration caps and one joined held message. Flush on final or key-up even before the timer. Do not let a held pause simulate release.
3. Mirror the capability for the Sherpa recording path in `src/voice-listener/segments.ts`, `recording.ts` and `client.ts`. Preserve the detector’s onset clock and distinguish silence from a blocked decoder. Maintain parity for supported modes without adding a Linux desktop launcher.
4. In `src/server/voice/routes.ts` and `state.ts`, validate listener identity, token, revision or direct grant, press bounds and host time before observing any sample. Use strict shared schemas and `parseBody`. Feed the subscription corrected words before overlay truncation. Reuse the normal final utterance authorization. Do not publish hidden previews, put raw text in logs or duplicate the final route.
5. Give the router a bounded stream keyed by owner, grant or capture revision and onset. Each update carries increasing sequence, cumulative corrected text when available, activity or pause state, held status and whether the final release is verified. Mark superseded text as a replacement. Drop duplicate and old samples, preserve newer corrections and emit terminal invalidation on drop, owner loss, stale grant, mute, unsubscribe or overflow. Clear buffers and timers. Expose the existing pre-deadline onset evidence for later use. Report final-only capability for legacy peers.
6. Document negotiation, limits, compatibility and clock semantics in `docs/voice.md`. Verify the existing Swift and Sherpa builders in `scripts/build-voice-listener.mjs` and `scripts/build-voice-sherpa.mjs` pick up the changes. Preserve generated grammars and packaging configuration. No migration or persisted capture data.

## Verification

- Add `test/voice-form-capture.test.ts` and focused Swift cases in `VoiceListenerTests`. Test 500 to 1,000 ms boundaries, long uninterrupted speech, decoder stalls, a revised final, two pauses under one press, hidden overlay, cutoff, stale owner, direct and daemon-directed releases, legacy negotiation and inactive callback. Prove final-only delivery occurs exactly once and cannot be forged by a pause.
- Run `node --test --import ./test/setup-state.mjs --import tsx test/voice-form-capture.test.ts test/voice-listener-protocol.test.ts test/voice-utterances-http.test.ts test/voice-state.test.ts`. Use fake PCM and the existing Sherpa fixtures, with no live microphone required.
- On the supported Mac run `npm run build:voice-listener` then `DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test -c release --package-path native/voice-listener --cache-path "$PWD/native/voice-listener/.build/swift-cache" --disable-swift-testing --filter 'FormCapture|HeldMessage|FirstPreviewHold|SpokenCancel'`. Check Swift and SDK setup in CONTRIBUTING.md. Confirm both shipped listener paths with their focused fixtures.

Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, then `npm run smoke`. Use Node 24 or newer, isolated fixtures and fake models. Leave full suites to CI.

## Exit and handoff

Merge when a fixture subscriber receives ordered, authenticated boundaries independently of display, old peers still work and no new subscriber runs by default. Phase 3 can consume the stream and use capture identity to reserve the corresponding final. Phase 4 can prove speech began before a deadline. Neither may infer a pause from network silence.

## Cross-phase audit

Compared the root, index and capture contract. Phase 1 owns activity and release evidence only. No field schema, feature registration, model adapter or provider file is shared with Phase 2. The dependency join belongs to Phase 3.
