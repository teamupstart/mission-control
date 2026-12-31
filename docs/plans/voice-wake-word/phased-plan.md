# Wake word for Always-on listening: phased implementation

Source: [plan.md](plan.md) (managed plan `2bc3c25d-248b-45f1-a5b1-5cb71f1ae119`). Its decisions are
requirements here. This planning task ships no product code.

## Decisions incorporated

The full list is under "Your decisions" in [plan.md](plan.md): 19 topics, eleven readings and eight
details. The first plan review settled the last three choices:

| Question | Answer |
| --- | --- |
| Where the word can be when other talk runs into it | Only in the first three words of the phrase |
| The eight details | Use all eight |
| What happens next | Phase the work and schedule it |

## Phases

| Phase | File | Outcome | Needs |
| --- | --- | --- | --- |
| 1. The gate and its settings | [phase-1-wake-word-gate.md](phase-1-wake-word-gate.md) | With the wake word on, speech without it is silent: no routing, card, typing or live transcript. "Houston, Steve, check the build" reaches Steve | This plan merged |
| 2. Indicator, practice and hints | [phase-2-wake-word-feedback.md](phase-2-wake-word-feedback.md) | You can see that voice is waiting for the word and that it heard it. Practice and hints teach it. Agent names cannot sound like it | Phase 1 merged |
| 3. Mac listener and pauses | [phase-3-wake-word-listener.md](phase-3-wake-word-listener.md) | A misheard agent name after the word is corrected. A short breath after "Houston" during a countdown does not lose the message | Phase 1 merged |

```mermaid
flowchart LR
  P[Planning PR] --> P1[Phase 1: gate and settings]
  P1 --> P2[Phase 2: indicator, practice, hints]
  P1 --> P3[Phase 3: Mac listener, pauses]
```

Phases 2 and 3 can run at the same time and merge in either order.

Phase 3 is the only phase that asks the operator "Should this feature get a 'what's new' card?". It
asks once, whether it merges before or after phase 2.

## Size and why three phases

Estimate: 1,500 to 1,950 lines of production code, not counting tests or docs.

| Phase | Lines | Main parts |
| --- | --- | --- |
| 1 | 850 to 1,050 | Shared rule 140, settings and checks 260, routes and router 350, live words and phrase state 200 |
| 2 | 380 to 500 | Voice state and indicators 130, practice 120, hints 80, name refusals and warnings 120 |
| 3 | 270 to 400 | Swift 150, directive field 40, joining phrases 160 |

- **One phase** would put routing, React, tray and Swift work, and four kinds of test, in one pull
  request of nearly 2,000 lines. That is too much to review safely.
- **Phase 1 is not split further.** Without the settings the gate cannot be turned on. Without the
  live-word half, turning it on would still show a transcript of speech without the word.
- **Phases 2 and 3 are not combined.** They share no design. Phase 3 needs a Mac with the speech
  model and Xcode, and its risk is timing. Phase 2 is dashboard work.

## What the code showed

These points changed or sharpened the plan:

1. **An import cycle.** `voice.ts` needs the wake word's schema, and `voice-routing.ts` imports
   `voice.ts` at run time. The rule needs `spokenWords` and `relayedAt`, which live in
   `voice-routing.ts`. Phase 1 moves those two helpers to `voice-heard-words.ts` and re-exports them.
2. **Revisions change during a countdown.** Opening a countdown edits the listener's timing, which
   changes the revision suffix. Per-phrase state must be keyed by the capture grant without that
   suffix, or a phrase that spans the edit loses its state.
3. **Claiming a text field has a side effect.** `probeDictationCapture` also releases the hold that
   keeps a countdown open for a possible "cancel". An undecided phrase must not claim the field.
4. **The listener decides whether to decode from the reply to its audio report.** The gate must
   accept that report even with the live transcript turned off.
5. **Focus parsing already reports its lead words.** `VoiceFocusParse.leadOnlyFillers` is the check
   that detail 3 needs.
6. **Two code paths save voice settings**: the config route and session settings. Both call
   `setVoiceConfig`, so the checks between settings go in one function that both paths use.
7. **New commits on `main` up to `340e3d25e` do not change voice product code.** The line references
   in these files are for `4185b3abe`.

## Contracts between phases

Phase 1 owns these. Phases 2 and 3 use them and must not change them.

| Contract | Meaning |
| --- | --- |
| Flag `voice-wake-word` | Preview, off by default |
| `wakeWordRequired`, `wakeWord` in the voice config | Boolean, default `false`; one word, default "Houston" |
| `matchWakeWord` in `src/shared/voice-wake-word.ts` | The only matching rule: heard, near or none |
| `VoiceStateStore.wakeWordGate()` | The wake word while the gate applies, otherwise `undefined`. The only check of whether it applies |
| `WakePhrases` in `src/server/voice/wake-phrases.ts` | Per-phrase state: undecided or open |
| Rules `near-wake-word` and `wake-word-unconfirmed` | Stored in the 7-day log, so never renamed |

In every phase file, "the word is required" means that the `voice-wake-word` flag and `wakeWordRequired`
are both on. `wakeWordRequired` alone is never enough, because it stays saved when the flag is turned off.

Phase 2 adds the voice state field `wakeWord: { word, heard }`. Phase 3 adds the listener directive
field `wakeWord` and the joined-phrase state. Neither uses the other's addition.

Both phases edit `src/server/voice/state.ts`, `src/shared/voice.ts` and `docs/voice.md`, in different
places. Each adds its own browser spec file, so the specs do not conflict.

## Who owns each requirement

| Requirement | Phase |
| --- | --- |
| Optional, off by default, default word, editing, refusals and warnings for the word itself | 1 |
| First three words, sound-alikes, possessives, relay words, near misses | 1 |
| No routing, card, typing, record or live transcript without the word | 1 |
| Every case that works without the word, and conversation starts | 1 |
| "Who is this for?", word alone, separator word, text fields, forms | 1 |
| Live words heard but finished words not; long background talk | 1 |
| Push-to-talk unaffected; behavior with the flag or switch off unchanged | 1, and kept by 2 and 3 |
| Agents can change the settings; backup and search | 1 |
| Indicator, tray, practice, hints | 2 |
| Refusing agent names that sound like the word; Custom words warning | 2 |
| Name correction after the word; the word is never rewritten | 3 |
| A pause shorter than the End-of-speech delay | 3 |
| Recorded-speech tests; steps and results table for the real-microphone check | 3 |

## Verification across phases

- Phase 1 carries the main proof: a table of phrases without the word, sent as live words and as
  finished phrases, must leave no trace. The same phrases with "Houston" in front must act.
- Phases 2 and 3 run that test unchanged. A change to its expected results is a contract change, not a
  fix.
- With the flag or the switch off, the listener directive and the published voice state must equal
  today's.
- The real-microphone check needs the operator. It comes before the feature leaves preview and does
  not block any merge.

## Cross-phase audit

Checked over the complete set on 2026-12-30:

- Every decision, reading and detail in [plan.md](plan.md) has one owning phase in the table above.
- Phase 1 leaves a working, testable feature behind the flag. Its known gaps are listed in its file
  with the phase that closes each one.
- Phases 2 and 3 do not read each other's additions, so either can merge first.
- The first draft put the live transcript in phase 2. It moved to phase 1, for the reason under
  "Size and why three phases".
- After review of the pull request, two rules were made explicit: a phrase heard live but not confirmed is
  listed even when a text field is focused, and every refusal needs the flag as well as the switch.
