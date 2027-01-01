# Phase 1: the gate and its settings

Read [plan.md](plan.md) for the goal and decisions, and [phased-plan.md](phased-plan.md) for the
contracts. This file is the proposed route. Where the code disagrees, use your judgment and record
the difference in the pull request.

## Outcome

With the `voice-wake-word` preview flag and **Require a wake word** on, Always-on speech without the
wake word is silent: nothing is routed, shown, typed or kept. "Houston, Steve, check the build"
reaches Steve. With either one off, nothing changes.

## Entry criteria

The planning pull request is merged. There are no other prerequisites.

## Scope

In scope: the shared rule, the flag, the two settings and their checks, the gate on finished phrases,
live words, dictation, forms and conversations, Recently heard labels, docs, and the proof.

Not in scope, and known gaps until the phase named:

| Gap after this phase | Closed by |
| --- | --- |
| Indicators and the tray still say "Listening" | 2 |
| Practice lines and speaking hints do not show the word. Typed practice lines work without it | 2 |
| A call sign or reference name that sounds like the word can still be saved. The word wins when both match | 2 |
| The Mac listener corrects a misheard agent name only as the first word | 3 |
| "Houston", a short breath, then the message, during a countdown, is lost | 3 |

Do not change the listener directive in this phase.

## What the code does today

- `POST /voice/utterances` (`src/server/voice/routes.ts:1203`) corrects custom words, handles
  "heard while speaking" (`:1251`) and cut-off phrases (`:1262`), offers the phrase to a conversation
  (`:1333`) and then to forms (`:1391`), and calls `VoiceRouter.accept`.
- `VoiceRouter.accept` (`src/server/voice/router.ts:904`) handles "Inbox", then a focused text field,
  then the separator word, then `route` (`:1157`).
- `POST /voice/listener/speech` (`routes.ts:1054`) reports the start of speech, dictation previews and
  the capture limit. `POST /voice/listener/transcript` (`:758`) carries live words to
  `reportTranscript` (`src/server/voice/state.ts:1120`). `POST /voice/listener/form-activity`
  carries live words for forms.
- `probeDictationCapture` (`router.ts:724`) claims a text field and releases the speech reservation
  that holds a countdown open for a possible "cancel".
- `setVoiceConfig` (`src/server/voice/config.ts:139`) is the one place voice settings are saved. The
  config route and `src/server/session-settings-specialized.ts` both call it.

## Steps

### 1. The shared rule

Create `src/shared/voice-wake-word.ts`:

- `VOICE_WAKE_WORD_FLAG`, `VOICE_WAKE_WORD_DEFAULT` ("Houston") and a window of three words.
- `WakeWordSchema` and `wakeWordProblem(word, { separator, names })`. Reuse the separator word's
  format and length rules. Refuse the separator's reserved words, focus, switch, swap, inbox,
  dispatch, settings, fillers and openers, the separator word, and any word that sounds the same as an
  agent's name, including the reserved practice names. Compare sound with equal `phoneticKey` values.
- `wakeWordWarning(word)` names an everyday word from `VOICE_COMMON_WORDS` with the same sound.
- `matchWakeWord(text, words, wakeWord)` returns:
  - `{ kind: "heard", text, words }`, holding what follows the word, with leading punctuation removed;
  - `{ kind: "near", text, words }`, for a word one letter away (`editDistance` of 1);
  - `{ kind: "none" }`.

Look at the first three spoken words only. Check all three for a match before checking for a near
miss. A match has the same spelling, ignoring case and accents, or the same `phoneticKey`. Do not use
`keysSoundAlike`: it also accepts keys one sound apart. Reject a possessive ("Houston's", whose key is
the same) and a word that `relayedAt` says follows a relay word.

`voice.ts` must import the schema, and `voice-routing.ts` imports `voice.ts` at run time. Move
`spokenWords` and `relayedAt`, with the constants they use, to `voice-heard-words.ts` and re-export
them from `voice-routing.ts`. The new module then has no import cycle.

### 2. The flag and the settings

- Register the flag in `src/shared/feature-flag-registry.ts`: stage `preview`, session setting
  `read-write`, not opt-in.
- Add `wakeWordRequired` (default `false`) and `wakeWord` to the voice config and its patch in
  `src/shared/voice.ts`. A stored word this build cannot read falls back to the default.
- Follow `separatorWord` through `app-config-entries.ts`, `settings-controls.ts` (two controls,
  `voice-wake-word-required` and `voice-wake-word`, each with the flag), and
  `session-settings-specialized.ts` (both readable and writable while the flag is on).
- Add `wakeWordConfigProblem(next, roster)` for checks between settings: the wake word against the
  separator word and every name on the voice roster. Run it only while the `voice-wake-word` flag is on,
  when a patch changes `wakeWord`, turns `wakeWordRequired` on, or changes `separatorWord` while
  `wakeWordRequired` is on. With the flag off, a separator word is accepted as it is today, even if
  `wakeWordRequired` is still saved as on. An unrelated save must never fail because of this check. The
  config route answers 409 with the sentence. Session settings return the same sentence.
- A conflict that arrives another way, such as a restored backup or a change made while the flag was off,
  does not disable the gate. The wake word is matched before any name.

### 3. When the gate applies

Add `wakeWordGate()` to `VoiceStateStore`. It returns the wake word when the flag is on, the word is
required, the mode is `listening` and no conversation is active. Otherwise it returns `undefined`.
Every path below reads it. A phrase released from a held key never uses it.

Create `src/server/voice/wake-phrases.ts` with `WakePhrases`. It records whether each phrase is
undecided or open. The key is the listener, the capture grant without its timing suffix, and the
speech start. Bound it to 100 phrases, as `TranscriptPreview` does. An open phrase stays open. Clear
it when the phrase finishes, when capture stops, and when the gate stops applying.

### 4. Finished phrases

Match after custom words are applied and before any path reads the text.

**Heard.** Use only the text and timings after the word everywhere, including the Recently heard row.
If nothing or only a filler remains, stop with no trace. Otherwise:

- offer it to a conversation start and to forms as today;
- with a text field focused, type it, even when it starts with an agent's name. "Inbox", a focus
  command that can act, and "cancel" while something counts down still act instead;
- split at the separator word. Remove a wake word that opens a later part;
- route every part with `localHold` and `prefixRecovery` on, whatever the prefix flag says. Keep the
  Recently heard mode as Always-on.

**Not heard.** Check in this order and stop at the first that applies:

| Step | Condition | Reuse |
| --- | --- | --- |
| 1 | A voice form is open and does not leave the phrase to "Inbox" or a focus command | `finishFormCapture` |
| 2 | "cancel", including "um, cancel", with something counting down | `routeUtterance`, `cancelLatestAt` |
| 3 | "Inbox", or a focus command with one running agent and only fillers before the verb | `isUnaddressedInboxCommand`, `parseVoiceVerbCommand`, `leadOnlyFillers`, `focusRequestTarget` |
| 4 | A text field is focused: type nothing, list a near miss or a phrase that opened live, stop | |
| 5 | Words that open a form or page | `finishFormCapture` |
| 6 | A name that picks a recipient on an open "Who is this for?" card | the `pick` control |
| 7 | A near miss, or a phrase that opened live: list it, stop | |
| 8 | An inbox card is focused and no agent is addressed | `cardFill`, `routeInbox`, `routeQuestion` |
| 9 | Drop it | |

Step 8 needs a focused card. An unfocused question must not turn "reply yes" into a card. An addressed
phrase, a name near miss, a suggestion and "send that to" all count as addressed.

A dropped phrase returns `accepted: true`, is remembered by id so that a retry is ignored, and leaves
no Recently heard row, log row, notice, resend source, model call or logged words.

Rows for steps 4 and 7 use the rules `near-wake-word` and `wake-word-unconfirmed`. They show the phrase as
heard, so that you can see what voice wrote. "Send that to" sends the text after the near miss, or
the whole phrase if the word was not in it. Add labels in `src/web/components/RecentlyHeard.tsx`, and
reword "push-to-talk without a clear recipient", which now also covers a phrase with the wake word.

**Around routing.** Keep the "heard while speaking" and "cut off" rows only for a phrase with the word,
a near miss, or a phrase that opened live. At the capture limit, show the notice only if the phrase
opened live. Still cancel the card the phrase was holding back, as today, because the lost words may
have been "cancel".

### 5. Speech start and dictation

- At speech start, keep reserving a possible "cancel" as today.
- While a phrase is undecided, do not claim a text field and do not release that reservation. Answer
  the listener's focus check with `accepted: false`.
- Once the phrase is open, claim the field and type previews of the text after the word.
- If the finished phrase does not have the word, take back the previews with `retractPreviews`. Step 4
  above then lists the phrase in Recently heard.
- Offer `commandPreview` to a conversation start only for an open phrase, with the text after the
  word. The same applies to `call.input.command` when no conversation is active.

### 6. Forms

- Match live form words by text alone. Pass on the text after the word, and mark the update as having
  had the wake word. A live "Houston" with nothing after it yet is empty text.
- While a form is open, `formSpeechProtected` leaves a phrase to routing only if it had the wake word
  or is "Inbox" or a focus command. "Steve, check the build" without the word is form text.
- Opening a form keeps today's rules, with or without the word.

### 7. Live words

- While the gate applies, accept the audio report even when `showTranscript` is off, so the listener
  keeps decoding. Publish nothing for an undecided phrase, including the "Audio detected" phase.
- When live words contain the wake word, open the phrase and publish the words after it. If a later
  report no longer includes the word, because the listener sends only the last 100 words, publish the
  report as it is.
- With `showTranscript` off, still open the phrase but publish no text.
- Pass the finished words to `reportTranscript` only when they had the wake word.

### 8. Settings rows and docs

- Create `src/web/components/VoiceWakeWordRow.tsx` with both rows, under **Settings > Voice >
  Listening** in a "Wake word" group. Follow `VoiceSeparatorRow.tsx` for saving, refusals and the
  Push-to-talk explanation. Show the everyday-word warning and a link to Custom words. An empty field
  restores "Houston".
- Update `docs/voice.md`, `docs/feature-flags.md` and `docs/session-settings-inventory.md`.

## Data and compatibility

There is no database change. The two settings live in the existing voice config, and an older build
ignores them. Turning the flag or switch off restores today's behavior at once and keeps the word.
The published voice state and the listener directive gain no field in this phase.

## Tests

| File | Covers |
| --- | --- |
| new `test/voice-wake-word.test.ts` | Each of the three positions and the fourth, sound-alikes, "history" and "host", near misses, possessives, relay words, punctuation, timings, a custom word, word problems and warnings |
| new `test/voice-wake-word-http.test.ts` | The proof below, through the real routes with fake delivery and decision ports. Also a phrase whose live words had the word but whose finished words did not, with and without a text field focused: it is listed, not sent or typed |
| new `test/voice-wake-word-settings.test.ts` | Both save paths, checks between settings, no such check with the flag off and `wakeWordRequired` still saved as on, an unrelated save with a conflict present, backup, older stored config |
| new `e2e/specs/voice-wake-word.spec.ts` | Settings, both halves of the proof in the dashboard, dictation, a form, the separator word, near miss and resend |

**The proof, first half.** With nothing waiting, send each phrase as live words and as a finished
phrase, with and without a text field focused: a named message, "Steve, stop", unnamed speech, "send
that to Luna", "talk to Steve", "focus Orion", a name two agents share, two messages with the
separator word, talk past the capture limit, speech during a spoken reply, "history" and "host"
openings, and "Houston, Steve" after a long sentence in the same phrase. Assert no delivery, no
queue entry, no model call, no card event, no published transcript or phase, no typed text, and no
Recently heard or log row. Record every published state and event, not only the last.

**Control.** Send each phrase again with "Houston" in front and assert that it acts.

**Second half.** For each row of "What still works without the word" in the plan, one test shows it
works. Another shows that in the same state "Steve, check the build" and "send that to Luna" start no
message to Steve or Luna.

**Unchanged behavior.** With the flag off, and with the switch off, assert that the directive and voice
state equal those without the feature. Run the existing voice tests listed below without editing them.

Run, and leave the full suites to CI:

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-wake-word*.test.ts \
  test/voice-routing.test.ts test/voice-prefix-recovery.test.ts test/voice-separator*.test.ts \
  test/voice-utterances-http.test.ts test/voice-state.test.ts test/voice-form-owner.test.ts \
  test/voice-resend*.test.ts test/voice-config-http.test.ts test/settings-backup-coverage.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npm run test:e2e -- voice-wake-word.spec.ts voice-separator.spec.ts voice-dictation.spec.ts \
  voice-live-transcript.spec.ts voice-card-fill.spec.ts voice-form-dispatch.spec.ts
```

## Exit criteria

- Both halves of the proof pass, and the control shows that they can fail.
- Existing voice tests pass unedited, apart from the one reworded label.
- Screenshots of the settings rows are attached to the pull request, in light and dark.
- The docs describe the feature as a preview and list the known gaps above.

## Handoff

Phases 2 and 3 may rely on every contract in [phased-plan.md](phased-plan.md). They must not add a
second matching rule, a second check of whether the gate applies, or a second per-phrase store. They
run `test/voice-wake-word-http.test.ts` without changing its expected results.

## Cross-phase audit

- The live transcript half moved here from phase 2, so the main promise holds when this phase merges.
- Checks on the word itself are here. Checks on agent names are in phase 2, because they touch task and
  resident code this phase does not need.
- Joining phrases is in phase 3. `WakePhrases` is keyed so that phase 3 can start the next phrase open.
- After review of the pull request, step 4 of the "Not heard" table also lists a phrase that opened live,
  and the checks between settings need the flag as well as the switch.
