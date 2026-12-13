# Phase 2: listener guard and measurement

Part of `docs/plans/voice-focus-command/phased-plan.md`. Source plan: `plan.md` beside this file.
Owns the macOS listener part of F11 and the audio measurement for F14.

## 1. Outcome

The macOS listener never rewrites the focus verb into a roster name, and the command's real-world
behaviour is measured: how the recognizer writes "focus" and the names after it, how often a spoken
command is missed, and whether anything focuses the wrong agent or focuses on ordinary speech. The
results are in `docs/voice.md`, so the operator can decide on verb aliases (D3) from evidence.

## 2. Entry criteria

Phase 1 has merged. A Mac with Apple silicon, the release Swift listener build and the installed
FluidAudio models (`MISSION_LONG_VOICE_MODELS`), as the prefix-recovery measurement used. The
operator's own recordings are optional (`MISSION_FOCUS_COMMAND_HUMAN_WAV`).

## 3. Scope and non-goals

In scope: the listener guard and its Swift test, the holdout cases, the audio test and its fixtures,
and the measurement section of `docs/voice.md`.

Not in scope: changing the grammar, labels, rule names or corpus roster that Phase 1 fixed; adding a
verb alias (a new operator decision); correcting the name after the verb (D12 chose the guard only);
a Linux audio run (the Linux listener has no first-word rewrite, and the router decides for both).

## 4. Repository findings and inherited contracts

As of `355402a6b`:

- `Recognizer.applyAddressCorrection`
  (`native/voice-listener/Sources/VoiceListener/Recognizer.swift:90-148`) rewrites only the
  capture's first word toward a roster name, and returns early for a bare Cancel (`:95`) and for an
  Always-on capture that opens with the separator word (`:96-99`). Its cases are tested in
  `native/voice-listener/Tests/VoiceListenerTests/ListenerTests.swift`.
- The prefix-recovery audio measurement is the model to copy: the second test of
  `e2e/specs/voice-prefix-recovery.spec.ts` (gated on `MISSION_LONG_VOICE_MODELS`, `:264`), its
  playlist builder in `e2e/fixtures/voice-prefix-fixtures.ts`, the corpus and scoring helpers in
  `test/fixtures/voice-prefix-corpus.ts`, and its write-up in `docs/voice.md`, "Prefix recovery
  measurements".
- From Phase 1: the grammar in `src/shared/voice-commands.ts`, the corpus format in
  `test/fixtures/voice-focus-corpus.ts`, the Recently heard rules `focus` and `focus-unsure`, and the
  roster `PREFIX_AUDIO_ROSTER` plus Stevie and Potato.

## 5. Implementation steps

1. In `applyAddressCorrection`, return early when any word the correction would replace (the words
   in its `range`, which always starts at word one) is "focus", compared with `bareWord`, as it
   returns early for a bare Cancel. So a CTC suggestion can never replace the verb, alone or as
   part of a longer replacement ("um focus, Steve" rewritten as a two-word name). Every other
   correction applies as before, including a misheard name at the start of an ordinary message
   that happens to contain "focus" ("Luka, focus on the failing test" still becomes "Luna, ...").
   A lead word before the verb needs no protection: the router drops the lead words, so rewriting
   one cannot change who is focused. Add `ListenerTests.swift` cases: "focus Steve" with a roster
   suggestion for word one is unchanged; "um focus, Steve" with a two-word suggestion over "um
   focus" is unchanged; "Luka, focus on the failing test" is corrected to Luna; an ordinary
   misheard first name without "focus" is still corrected.
2. Write the holdout in `test/fixtures/voice-focus-corpus.ts` now that Phase 1 has fixed the rules:
   at least 40 cases, no sentence repeating a development case, across the same labels (commands
   with and without lead words, names in doubt, unknown names, misheard verbs, mentions and ambient
   speech, noise before a command). Include name-first messages that contain "focus" ("Luna, focus
   on the failing test"), labelled as mentions and expected to route to that agent as today, so the
   audio run shows the guard leaves them alone. Leave the development cases unchanged.
3. Add `e2e/fixtures/voice-focus-fixtures.ts` that builds playlists as the prefix-recovery fixtures
   do: macOS voices for the written cases, the operator's recording when supplied, and the same room
   noises before a command.
4. Add an audio test to `e2e/specs/voice-focus-command.spec.ts`, gated on
   `MISSION_LONG_VOICE_MODELS`: play each playlist through the release Swift listener into an
   isolated daemon in Always-on with fourteen call-signed sessions, the whole corpus roster
   (`PREFIX_AUDIO_ROSTER` plus Stevie and Potato), so the doubt cases ("focus Steven" with Steve and
   Stevie) and the Potato example run against the names they need. Read each case's outcome from the
   Recently heard entries in its window, and score it with the corpus helper. It requires zero wrong
   agents and no action outside every case's window. It writes labels, recognized text and scores,
   never audio, to `e2e/.artifacts/voice-focus-command/`.
5. Run it on the Mac and record in `docs/voice.md` a "Focus command measurements" section after
   "Prefix recovery measurements": the date, models and roster; misses and false triggers by label
   for the development set and the holdout; every spelling the recognizer gave the verb and how
   often; and what the run did not establish.

## 6. Data, API and compatibility

No data, API or schema change. The guard only skips a rewrite; a correction whose range does not
include the word "focus" is applied exactly as before. The audio test skips without the models, so
CI is unchanged.

## 7. Tests and verification

```sh
cd native/voice-listener && swift test --filter ListenerTests
node --test --import ./test/setup-state.mjs --import tsx test/voice-focus-command.test.ts
MISSION_LONG_VOICE_MODELS=<models dir> npm run test:e2e -- e2e/specs/voice-focus-command.spec.ts
```

The Swift build needs Swift 6.2 or newer and the macOS SDK; see
`CONTRIBUTING.md#macos-voice-build-and-tests`. The pull request attaches the run's score files from
`e2e/.artifacts/voice-focus-command/` (never committed).

## 8. Merge and exit criteria

- The Swift tests pass, including the new cases.
- The holdout scores zero wrong agents and zero focuses on mention and ambient cases that the grammar
  does not claim; every case the grammar claims by D2 is counted separately.
- `docs/voice.md` holds the measurement section with both sets' results and the verb spellings seen.

## 9. Downstream handoff

The measurement is the evidence for any later verb alias (D3) or name correction after the verb
(D12). Neither is made here; each needs the operator's decision.

## 10. Cross-phase audit record

- Written after Phase 1. Uses Phase 1's grammar, corpus format, rule names and roster unchanged, and
  adds only holdout cases, a fixture file, one audio test and one docs section.
- Revision 5, after pull request review: the guard skips only a correction whose range includes
  the verb, which is exactly D12 ("never rewrite the verb"). Revision 4 skipped every capture with
  "focus" in its first five words, which also stopped the correction of a misheard name in an
  ordinary message such as "Luka, focus on the failing test". Lead words need no guard because the
  router drops them. The audio run uses the full fourteen-name corpus roster.
