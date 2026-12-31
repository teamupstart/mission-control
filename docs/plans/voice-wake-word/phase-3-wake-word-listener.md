# Phase 3: Mac listener and pauses

Read [plan.md](plan.md), [phased-plan.md](phased-plan.md) and
[phase-1-wake-word-gate.md](phase-1-wake-word-gate.md). This file is the proposed route. Where the code
disagrees, use your judgment and record the difference in the pull request.

## Outcome

- "Houston, Quinn, check the build" still reaches Quinn when the speech model writes "Queen". Today the
  Mac listener corrects this only when the name is the first word.
- The Mac listener never rewrites the wake word into an agent's name or a custom word.
- During a countdown, "Houston", a short breath, then "Steve, check the build" is one message.
- Recorded speech through the real listener proves the gate, and the real-microphone check is ready for
  the operator to run.

## Entry criteria

Phase 1 is merged. Phase 2 is not needed. This phase needs an Apple silicon Mac with Xcode, Swift 6.2
or newer and the installed speech model.

## Scope

In scope: the directive field, the Swift changes, joining phrases, native tests, recorded-speech
tests, and docs for them.

Not in scope: the matching rule, the order of checks, indicators, practice and hints.

## What the code does today

- `applyAddressCorrection` (`native/voice-listener/Sources/VoiceListener/Recognizer.swift:318`) corrects
  a name only at word 0. `transcribe` picks a replacement only if it starts there (`:595`).
- `applyCustomWords` (`:216`) never replaces the separator word or a word of an agent's name.
- `applyLiveEdit` (`Listener.swift:1377`) changes the delay, separator, preview hold and vocabulary
  without closing the microphone.
- The daemon builds the directive in `src/server/voice/state.ts:1280`. A separator edit keeps the same
  capture grant and changes only the timing suffix of the revision (`:1372`).
- During a countdown the delay is 500 ms (`:1303`).
- Finished phrases arrive with the capture start and speech start on the listener's clock, in
  `VOICE_CAPTURE_START_HEADER` and `VOICE_SPEECH_START_HEADER`, and word timings from the capture start.

## Steps

### 1. The directive field

- Add optional `wakeWord` to `VoiceListenerDirectiveSchema` in `src/shared/voice.ts`. Send it only for
  automatic capture while `wakeWordGate()` returns a word.
- Treat a change as a live edit, like the separator: wake waiting listeners, keep the capture grant.
- Leave the field out when the gate does not apply, so the directive equals today's. An older listener
  ignores the field. The recording listener needs no change.

### 2. The Mac listener

- Decode `wakeWord` in the directive, and carry it through `Capture`, `applyLiveEdit` and `transcribe`
  beside the separator.
- In `transcribe`, find the wake word among the first three words by exact spelling, using `bareWord`.
  Do not copy the sound rule into Swift. When the word was heard with another spelling, this
  correction is skipped, and the daemon still matches names by sound.
- If it is found, use the replacement that starts at the next word. Run `applyAddressCorrection` on the
  text and words after the wake word, then put the beginning back. All its existing checks then apply to
  what follows: "cancel", the separator word, focus verbs and exact names.
- Never accept an address or custom-word replacement that covers the wake word.
- Without `wakeWord`, behavior is unchanged.

### 3. Joining phrases

Add this to `WakePhrases`, and call it from `POST /voice/utterances` before routing.

**When to keep a phrase.** It had the wake word, it holds no message yet, and a countdown shortened the
delay. "No message yet" means nothing or only fillers after the wake word, or only an agent's name.
Answer the listener `accepted: true`.

**How long.** Until the next phrase starts, or the configured End-of-speech delay has passed since the
last spoken word. Measure on the listener's clock, from the last word's end to the next speech start.
Allow the transit time that `ONSET_TRANSIT_MS` already allows before giving up.

**When the next phrase starts in time.** Mark it open at once, so its live words show. When it
finishes, join the two texts with a space and shift the second phrase's word timings. Route the
result once, as a phrase with the wake word:

- use the second phrase's id and its own "cancel" reservation, and the first phrase's start time;
- remember the first phrase's id, so that a retry of it does nothing;
- if the result still has no message, keep it again under the same rule;
- if the second phrase has the wake word itself, finish the first one as if time ran out, and route the
  second alone.

**When time runs out.** Finish the kept phrase as phase 1 does: nothing for "Houston", and "Not sent. Say
a message after the name." for "Houston, Steve".

Drop a kept phrase with no trace when voice is muted or turned off, capture stops, the gate stops
applying, or the listener changes. Keep at most one.

### 4. Docs and the real-microphone check

In `docs/voice.md`, describe name correction, the pause rule and the recorded results, and remove the gaps
this phase closes from the known-gaps list. Add the steps for the operator's check, with an empty results
table:

- play 30 minutes of talk radio or a podcast; pass means no message, card or transcript;
- say 20 commands at normal distance; pass means at least 19 are heard.

Do not fill in results you did not measure. State in the pull request that the check is still to do and
is needed before the feature leaves preview.

Ask the operator once, through the attention inbox: "Should this feature get a 'what's new' card?" Add
an entry to `src/server/whats-new-registry.ts` only if they say yes.

## Data and compatibility

There is no database or settings change. A new daemon works with an older listener, without name
correction after the wake word. A new listener works with an older daemon, with behavior as today.

## Tests

| File | Covers |
| --- | --- |
| new `native/voice-listener/Tests/VoiceListenerTests/WakeWordTests.swift` | Correction after the word at each of the three positions, no wake word in the directive, protection from address and custom-word replacements, "Houston, cancel", focus verbs, the separator word, a live edit with the microphone open |
| `test/voice-listener-protocol.test.ts` | The field is present only while the gate applies; a change keeps the capture grant |
| new `test/voice-wake-word-pauses.test.ts` | 0.7 seconds between "Houston" and the message during a countdown; "Houston, Steve" then the message; time running out; a second wake word; "Houston" then "cancel"; mute while kept; a retry of each phrase; no countdown open |
| new `e2e/specs/voice-wake-word-recorded.spec.ts` | Synthesized speech through the production listener and daemon |

The recorded spec follows the native tests in `e2e/specs/voice-separator.spec.ts`: it uses
`MISSION_LONG_VOICE_MODELS` and is skipped elsewhere. It covers speech without the word, with it, after
other talk with no pause (must do nothing), and a short breath during a countdown. It records every
transcript and card, not only the last.

Run, and leave the full suites to CI:

```sh
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer swift test -c release \
  --package-path native/voice-listener \
  --cache-path "$PWD/native/voice-listener/.build/swift-cache" --disable-swift-testing
node --test --import ./test/setup-state.mjs --import tsx test/voice-wake-word*.test.ts \
  test/voice-listener-protocol.test.ts test/voice-state.test.ts test/voice-cancel-window.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npm run test:e2e -- --workers=1 voice-wake-word-recorded.spec.ts voice-separator.spec.ts
```

Report the recorded results in the pull request: clips run, and how many did what was expected. Say that
the voices are synthetic.

## Exit criteria

- Swift, unit and recorded tests pass on a Mac with the model installed.
- `test/voice-wake-word-http.test.ts` passes with its expected results unchanged.
- With the gate off, the directive equals today's.
- The docs hold the operator's steps and an empty results table.

## Handoff

After this phase and phase 2 merge, the feature is complete behind its preview flag. Moving it to
default-on is separate work, and needs the real-microphone results first.

## Cross-phase audit

- The matching rule stays in one place. Swift looks only for the exact spelling, to choose where name
  correction starts.
- Joining uses phase 1's `WakePhrases`, and changes only what happens to a phrase with no message.
- This phase adds no voice state field, so it can merge before or after phase 2.
- The "what's new" question belongs to this phase only.
