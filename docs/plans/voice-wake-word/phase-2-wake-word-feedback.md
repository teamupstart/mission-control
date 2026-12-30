# Phase 2: indicator, practice and hints

Read [plan.md](plan.md), [phased-plan.md](phased-plan.md) and
[phase-1-wake-word-gate.md](phase-1-wake-word-gate.md). This file is the proposed route. Where the code
disagrees, use your judgment and record the difference in the pull request.

## Outcome

- The voice indicator says it is waiting for "Houston", and lights up when it hears the word.
- Voice practice and the on-screen speaking hints show the word where a phrase needs it.
- A new agent name cannot sound like the wake word, and Custom words warns about a form that would
  replace it.

## Entry criteria

Phase 1 is merged. Phase 3 is not needed.

## Scope

In scope: the voice state field, five window indicators, the tray, voice practice, speaking hints, name
refusals and the Custom words warning.

Not in scope: the matching rule, the order of checks, what is routed or shown in the live transcript,
the listener directive, Swift, and joining phrases. Do not ask about a "what's new" card. Phase 3 does.

## What the code does today

- `modes` in `src/web/components/VoiceIndicators.tsx:158` holds the label, hint and icon for each voice
  mode. All five indicator styles use it. The composer hint is in the same file.
- `src/main/voice-tray.ts:32` holds the tray text. `src/main/voice-state-schema.ts` lists the voice state
  fields the desktop shell reads.
- Practice lines come from `tours/voice-practice.md`, which generates `src/web/tour/content.generated.ts`.
  `practiceCopy` in `src/web/lib/voice-practice.ts:105` fills in the names. Typed lines go through
  `acceptTyped` (`src/server/voice/router.ts:998`).
- `callSignReservationRefusal` checks a call sign set by hand (`src/server/tasks.ts:4103`, `:5489`).
  `residentSpokenNameRefusal` checks a reference name (`src/server/residents/manager.ts:345`).
  `chooseAutoCallSign` picks automatic call signs (`src/shared/voice-call-signs.ts:72`).
- `customWordWarnings` is in `src/shared/voice-custom-words.ts:342`.

## Steps

### 1. The voice state field

Add optional `wakeWord: { word, heard }` to `VoiceState`. It is present only while `wakeWordGate()`
returns a word. `heard` is true while `WakePhrases` holds an open phrase, and turns false when that
phrase finishes, is dropped or expires. Publish when it changes. Add it to the desktop shell's schema as
optional, so an older shell still works.

The field must never carry what was said, only the configured word.

### 2. Indicators and tray

| State | Label | Hint |
| --- | --- | --- |
| Waiting | Waiting for "Houston" | Say "Houston", a name, then your message. |
| Heard | Listening, in a lit style | None |

- Apply both to the status line, top bar, floating button, edge light and composer microphone. Use the
  saved word, not a fixed "Houston". Follow the app's quote style.
- The waiting state must look dimmer than today's Listening state, and the difference must not depend on
  color alone. Keep the mute and Setup actions as they are. Respect reduced motion.
- Do not announce each change to screen readers. The control's accessible name says the state.
- The tray says it is waiting for the word instead of "listening for names".
- The composer hint becomes: or say "Houston, Steve, …".
- Every other mode, and a conversation, look as they do today.

### 3. Speaking hints

Add one helper to `src/shared/voice-wake-word.ts` that puts the word in front of an example. Use it only
where the phrase needs the word and the hint is for Always-on:

| Hint | Change |
| --- | --- |
| "Steve, submit", "Steve, pick A" and similar, in `VoiceAnswerFooter.tsx` and router notices | Add the word |
| "A call sign starts a message." on unnamed cards | Say that the wake word and a call sign start a message |
| "Say 'send that to' and a name" on Always-on rows and cards | Add the word |
| "Steve, stop" in resend notices | Add the word for Always-on |
| The separator word example in Settings | Add the word while the flag is on and it is required |
| "cancel", "focus Steve", unnamed answers, "send it" in a form | No change |
| Any hint for a held key | No change |

Search for other examples that name an agent, and treat them by the same rule.

### 4. Voice practice

- While the flag is on, the word is required and the listening mode is Always-on, show the word on the
  practice lines that need it. Lines that work without it stay as they are. In Push-to-talk, nothing
  changes.
- Mark which lines need the word in `tours/voice-practice.md`, and regenerate the content file. Do not
  guess from the wording.
- Apply the gate to typed lines in `acceptTyped` under the same condition, even when voice itself cannot
  listen. Use `matchWakeWord` and phase 1's order of checks. When a typed line is dropped because it has
  no wake word, say so under the box: Start the line with "Houston".

### 5. Agent names

While the `voice-wake-word` flag and `wakeWordRequired` are both on, refuse a name with the same
`phoneticKey` as the wake word. With either one off, accept these names as today:

- a call sign set by hand, when a task is created or edited;
- a resident's reference name;
- a separator word. Phase 1 already does this;
- an automatic call sign, which skips the name and takes the next one.

Name the wake word in the refusal and say where to change it. Check only when the name changes, as the
existing rules do. A saved name that already conflicts keeps working for everything else, and an
unrelated edit still saves. The wake word is matched first, so the gate is not affected.

### 6. Custom words

While the flag and `wakeWordRequired` are both on, add a warning when a "heard as" form of another word is
the wake word, because it would be replaced before the wake word is looked for. As with the other
warnings, it does not block saving.

### 7. Docs

Update `docs/voice.md`: the indicator states, hints, practice and name rules. Remove the gaps this phase
closes from the known-gaps list there.

## Data and compatibility

There is no database change. The new voice state field is optional. With the flag or switch off it is
absent, and every label, hint, tray text and practice line equals today's. No name is refused or skipped,
and no warning is shown, because of the wake word.

## Tests

| File | Covers |
| --- | --- |
| `test/voice-state.test.ts` | The field is absent when the gate does not apply; waiting, heard, waiting again; it never carries spoken words |
| `test/voice-indicators.test.ts`, `test/voice-tray.test.ts` | Labels, hints and accessible names, with the default and a custom word |
| `test/voice-practice.test.ts`, `test/voice-practice-http.test.ts` | Lines with and without the word; typed lines; Push-to-talk unchanged |
| `test/voice-call-sign.test.ts`, `test/voice-call-sign-allocation.test.ts`, `test/voice-roster-settings.test.ts` | Refusals, an unrelated edit of a conflicting name, automatic names that skip it; none of these with the flag off and `wakeWordRequired` still saved as on |
| `test/voice-custom-words.test.ts` | The warning, and no warning with the flag off |
| new `e2e/specs/voice-wake-word-feedback.spec.ts` | Below |

The browser spec covers:

- waiting, then heard, then waiting again in the status line, and the other four styles;
- speech without the word never lights the indicator. Record every state shown, not only the last;
- the indicator still lights with the live transcript turned off;
- a changed wake word appears in the label at once;
- a practice step with the word, and a typed line without it;
- a refused call sign and the Custom words warning.

Run, and leave the full suites to CI:

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-wake-word*.test.ts \
  test/voice-state.test.ts test/voice-indicators.test.ts test/voice-tray.test.ts \
  test/voice-practice*.test.ts test/voice-call-sign*.test.ts test/voice-roster-settings.test.ts \
  test/voice-custom-words.test.ts test/voice-resend*.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npm run test:e2e -- voice-wake-word-feedback.spec.ts voice-wake-word.spec.ts \
  voice-indicators.spec.ts voice-practice.spec.ts voice-call-sign.spec.ts
```

## Exit criteria

- The tests above pass, and `test/voice-wake-word-http.test.ts` passes with its expected results
  unchanged.
- Screenshots of the waiting and heard states in all five styles are attached to the pull request, in
  light and dark.

## Handoff

Later work may rely on the `wakeWord` voice state field and the hint helper. Phase 3 needs neither.

## Cross-phase audit

- This phase reads `wakeWordGate()` and `WakePhrases` and adds no rule of its own. Practice uses its own
  condition because typed lines must work when voice cannot listen.
- The refusal for the wake word itself, against existing names, is in phase 1. The reverse is here.
- This phase does not touch the listener directive, so it can merge before or after phase 3.
- After review of the pull request, the name refusals and the Custom words warning state that they need the
  flag as well as the switch.
