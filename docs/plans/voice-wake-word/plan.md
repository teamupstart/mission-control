# Wake word for Always-on listening

Status: your decisions are applied. No choices are open. Planning only: no product code changes here.
Code references were checked at `4185b3abe`. The work is split in [phased-plan.md](phased-plan.md).

## Goal

Always-on keeps listening, but it stays silent until it hears one special word. With the wake word
on, "Houston, Steve, check the build" goes to Steve. "Steve, check the build" does nothing: no
message, no card, no live transcript, and no row in Recently heard.

The order is: wake word, agent's name, message.

## What you will notice

The wake word is off until you turn it on. These rows assume it is on and nothing is waiting for you.

| You say | What happens |
| --- | --- |
| "Houston, Steve, check the build" | The live transcript appears, the voice indicator lights up, and Steve's card counts down |
| "Steve, check the build" | Nothing |
| "Um, okay, Houston, Steve, check the build" | Goes to Steve. The word can be the first, second or third word |
| Other talk, then "Houston, Steve, check the build" with no pause | Nothing. Stay quiet for the End-of-speech delay first, two seconds by default |
| "Hewston, Steve, check the build" | Goes to Steve. A word that sounds the same counts |
| "Youston, Steve, check the build" | Nothing is sent. It is listed in Recently heard, and "Houston, send that to Steve" resends it |
| "Houston, check the build" | Asks "Who is this for?" |
| "Houston" and nothing else | Nothing. Say the word and the message together |
| "Houston, Steve, check the build, bagel, Carol, report status" | Two messages. One wake word covers both |
| "Houston, Steve, check the build" with a text field focused | Types "Steve, check the build" in the field |
| Holding the Push-to-talk key | Works as today. The key replaces the wake word |

### What still works without the word

| When | What works |
| --- | --- |
| A message or answer is counting down | "cancel" |
| "Who is this for?" is open, on screen or asked aloud | A name that answers it |
| You are in a conversation you started | Everything you say. The live transcript also shows |
| An inbox question or plan is focused | Any speech that is not addressed to an agent answers it, as today |
| Any time | "Inbox" and "focus Steve" |
| No text field is focused | "Dispatch ..." and "Settings ..." |
| You opened a form by voice | Everything, until the form closes or voice filling ends |

None of these can start a message to another agent. An answer goes only to the agent whose card is
focused, and conversation speech goes only to the agent you are talking to.

## Your decisions

Settled on 2026-12-30, in three rounds of questions and your review of the first draft.

| Topic | Decision |
| --- | --- |
| Turning it on | Optional. It starts off, even once the preview flag is on |
| Default word | Houston |
| Changing it | Any one word, tuned by you in Custom words |
| Position | Within the first three words of the phrase only. After other talk with no pause, the word is not looked for |
| Sound-alikes | Count when they sound the same, whatever the spelling. "Hewston" counts; "history" and "host" do not |
| Speech without the word | Nothing is kept, except a near miss of the wake word |
| Text fields | Nothing is typed without the word. With it, the rest is always typed, even when it starts with an agent's name |
| Without the word | "cancel" during a countdown, a name that answers "Who is this for?", a conversation you started, the focused inbox card, and screen commands |
| Answers to the focused card | Any speech, as today |
| Live transcript without the word | Only during a conversation |
| Voice forms | No further wake word until the form closes or voice filling ends |
| Next message | Needs the word again. There is no grace period |
| Separator word | One wake word covers both messages |
| No agent name after the word | Ask "Who is this for?" |
| The word alone | Nothing |
| Push-to-talk | Unaffected |
| Feedback | The live transcript appears and the voice indicator lights up |
| Agents and settings | Agents may change every wake word setting when asked |
| Proof | With nothing waiting, speech without the word does nothing. Each allowed case is then tested on its own |

You also accepted these eleven readings:

1. After the wake word, the rest follows the rules of a Push-to-talk hold. The name can be anywhere
   in the next five words, an unclear name asks, and "um" alone does nothing.
2. The wake word is never part of the message or the typed text.
3. Saying the wake word before something that does not need it, such as "Houston, cancel", also works.
4. "Steve, stop" and "send that to Luna" need the wake word.
5. With a text field focused, "cancel" and "focus Steve" still work without the word and are not typed.
6. Without the word, a screen command acts only when it is clear. "focus Orion" with no such agent,
   or a name two agents share, does nothing and opens no card.
7. A near miss is a word one letter away from the wake word. It is listed in Recently heard and the
   7-day log like other rows, and you can resend it.
8. Settings refuses a wake word that is an agent's name or a voice command, and warns when it sounds
   like common words.
9. A pause shorter than your End-of-speech delay is never "too long" after the wake word.
10. Long background talk never shows the "capture exceeded" notice unless the wake word was heard.
11. Voice practice and the on-screen speaking hints include the wake word while it is on.

You also confirmed these eight details:

1. "Houston's" and "tell Houston" do not count as the wake word. Agent names already work this way.
2. Starting a conversation ("talk to Steve") needs the wake word. Ending or switching one does not,
   because you are already in it.
3. Without the word, only fillers may come before "focus". "Um, focus Steve" works, and "We should
   focus on Steve" does nothing.
4. While a voice form is open, "Steve, check the build" without the word is form text. With the word
   it goes to Steve.
5. A near miss never answers the focused card. It is only listed.
6. If the live transcript heard the word but the finished transcription did not, nothing is sent.
   The words are listed in Recently heard so that you can resend them.
7. Recently heard shows what followed the wake word, without the word itself.
8. "Houston, Steve" with no message shows "Not sent. Say a message after the name.", as
   Push-to-talk does.

## What exists today

| Fact | Where |
| --- | --- |
| The listener transcribes on this machine and posts live words and finished phrases to the daemon, which decides everything | `src/server/voice/routes.ts:758`, `:1054`, `:1203` |
| Always-on routes a phrase with an agent's name in its first five words | `src/shared/voice-routing.ts:394`, `:540` |
| The live transcript is published from the listener's live words, before any routing decision | `src/server/voice/state.ts:1120` |
| With the live transcript off, live words are decoded only for a focused text field or an open voice form | `src/server/voice/state.ts:1120`, `native/voice-listener/Sources/VoiceListener/Listener.swift:1074` |
| A focused text field takes Always-on speech as typing | `src/server/voice/router.ts:724`, `:904` |
| A Push-to-talk hold with no name asks "Who is this for?" | `src/server/voice/router.ts:1627` |
| With an inbox question or plan focused, any speech with no agent name answers it | `src/server/voice/router.ts:1673` |
| During a countdown the listener ends a phrase after half a second instead of your End-of-speech delay | `src/server/voice/state.ts:1303` |
| The Mac listener corrects a misheard agent name only when it is the first word | `native/voice-listener/Sources/VoiceListener/Recognizer.swift:318`, `:595` |
| The separator word is one word, checked, saved, sent to the listener and protected from correction | `src/shared/voice-separator.ts:30`, `src/server/voice/state.ts:1372` |

The last row is the pattern to copy for the wake word setting.

## Design

The daemon holds the gate. It already sees every live and finished transcript, and it owns custom
words, countdowns, inbox cards and forms, which the allowed cases need. Both listeners (macOS and
the recording listener) then behave the same, and the gate works without changing either.

### Before and after

```mermaid
flowchart LR
  subgraph Before
    A1[Listener] -->|live words| B1[Live transcript]
    A1 -->|finished phrase| C1[Routing] --> D1[Card or message]
  end
  subgraph After
    A2[Listener] -->|live words| G{Wake word gate}
    A2 -->|finished phrase| G
    G -->|word heard| B2[Live transcript]
    G -->|word heard, word removed| C2[Routing] --> D2[Card or message]
    G -->|no word, allowed case| E2[Cancel, pick, card answer, form, screen command]
    G -->|near miss| F2[Recently heard only]
    G -->|no word| H2[Dropped]
  end
```

### When the gate applies

It applies when the preview flag is on, **Require a wake word** is on, and the phrase is automatic
Always-on speech. It does not apply to a held key, including a hold during a call, or while a
conversation is active. When it does not apply, every path runs exactly as today.

### How the word is matched

A new shared module, `src/shared/voice-wake-word.ts`, holds the one rule. It takes a transcript after
custom words have been applied and returns one of three results:

- **heard**: the text and word timings after the wake word;
- **near**: a word one letter away, with the text after it;
- **none**.

It looks at the first three spoken words of the phrase and stops at the first match. It never looks
later in the phrase. A word matches when it is spelled the same or has the same sound key (`phoneticKey`, `src/shared/voice-names.ts:254`). The looser rule that
agent names use is not used. A possessive ("Houston's") and a word after a relay word ("tell
Houston") do not match.

The live transcript, dictation, forms and routing all call this module. None of them has its own
copy of the rule.

### A phrase with the wake word

The word and everything before it are removed. The rest is routed with the rules of a Push-to-talk
hold (`localHold`), with the five-word name window always on. The separator word then splits it, and
each part gets the same treatment. If a later part also starts with the wake word, it is removed
there too. If a text field is focused, the rest is typed instead. The exceptions are an Inbox
command, a focus command, and "cancel" while something is counting down.

### A phrase without the wake word

The daemon checks these in order and stops at the first that applies:

1. An open voice form takes it. As today, "Inbox" and "focus Steve" still act instead.
2. "cancel", if something is counting down.
3. "Inbox", or "focus", "switch to" or "swap to" with one clear, running agent.
4. A focused text field: nothing is typed. List a near miss, or a phrase whose live transcript had the
   word, then stop.
5. "Dispatch", "Settings" and the other words that open a form or page.
6. A name that answers an open "Who is this for?".
7. A near miss, or a phrase whose live transcript had the word: list it in Recently heard and stop.
8. An answer to the focused inbox card, by today's rules, if the phrase is not addressed to an agent.
9. Otherwise, drop it.

A dropped phrase leaves nothing behind:

- no message, card, notice or typed text;
- no row in Recently heard or the 7-day log, including the "heard while speaking" and "cut off by a
  spoken reply" rows;
- no source for "send that to";
- no call to a decision model;
- no words in a log file.

The listener still gets a normal "accepted" reply, so it does not retry. If a phrase that runs past
the capture limit was holding back a countdown, that card still ends as it does today, because the
lost words may have been "cancel".

### Live transcript and indicator

The gate keeps a small state for each phrase: undecided or open. While a phrase is undecided, the
daemon accepts the listener's audio signal so that live decoding continues, but publishes nothing:
no words, no "Audio detected", no screen reader announcement. Once a live decode contains the word,
the phrase is open. The words after the wake word appear and update as you speak. The state is kept by
capture and speech start, like the live transcript today. It is remembered rather than checked again,
because the listener sends only the last 100 words of a long phrase.

The listener decodes live words about every 0.8 seconds, so the transcript and indicator appear
roughly a second after you say the word.

The finished transcription decides routing. If it has the word but no live decode did, the phrase is
still sent. If a live decode had it but the finished one does not, nothing is sent and the words are
listed, as steps 4 and 7 above say.

With the live transcript turned off, live words are still decoded while the gate applies, so that
the indicator can light up. They are not shown.

The published voice state gains one optional field, `wakeWord: { word, heard }`, present only while
the gate applies. The status line, top bar, floating button, edge light, composer microphone and
tray read it:

| State | Label | Hint |
| --- | --- | --- |
| Waiting | Waiting for "Houston" | Say "Houston", a name, then your message. |
| Heard | Listening, in a lit style | None |

### Pauses during a countdown

While a message counts down, the listener ends a phrase after half a second so that "cancel" is
quick. "Houston" followed by a short breath would then arrive as two phrases.

When a phrase has the wake word but no message yet ("Houston" or "Houston, Steve"), the daemon keeps
it for the length of your End-of-speech delay. If the next phrase starts within that time, the two
are joined and routed as one. Otherwise the phrase ends as the tables above say. The gap is measured
from the last spoken word to the start of the next phrase, on the listener's clock.

### Mac listener

Two small changes, sent through one new optional directive field, `wakeWord`:

- After the wake word, correct a misheard agent name as it does today for the first word. Without
  this, that correction stops working. When I tested other candidate words, "Quinn" after the word was
  sometimes written "Queen".
- Never rewrite the wake word into an agent's name or a custom word. The separator word already has
  this protection.

An older listener ignores the field and still works. Changing the word or the switch is a live edit
that keeps the microphone open, like a separator edit.

### Settings

Under **Settings > Voice > Listening**, visible while the preview flag is on:

- **Require a wake word**: a switch, off by default (`wakeWordRequired`).
- **Wake word**: a text field, "Houston" by default (`wakeWord`), with a link to Custom words for
  tuning how it is heard.

Both are disabled in Push-to-talk, with a line that says why.

In this plan, the wake word is "required" only while the preview flag and the switch are both on.

| Check | Result |
| --- | --- |
| More than one word, or longer than 32 characters | Refused |
| A voice command, a filler such as "okay", or the separator word | Refused |
| The same as an agent's name, or sounds the same as one | Refused |
| Sounds the same as an everyday word, such as "Rover" and "river" | Saved, with a warning that names the word |

The checks run in the daemon, so they also apply when an agent changes the setting. The reverse
holds too: a separator word, call sign or reference name that sounds the same as the wake word is
refused while the preview flag is on and the wake word is required, and automatic call signs skip it.
With either one off, these names are accepted as they are today. If an existing agent
already has such a name when you turn the switch on, Settings refuses and names the agent.

Both settings are searchable, included in settings backups, and readable and writable through
`mission_settings`. That means an agent you ask can also turn the requirement off.

While the wake word is required, Custom words warns when a "heard as" form would replace it.

### Practice and hints

While the word is required in Always-on, voice practice shows it on the lines that need it, and typed
practice lines need it too. Speaking hints that name an agent, such as "Say 'Steve, submit'", add the word when the
phrase would need it. Hints for phrases that work without it stay as they are.

## False triggers and missed words

**False triggers.** In 33,076 sentences from this repository's docs, no sentence has a word that
sounds the same as "Houston" in its first three words. The looser agent-name rule would have matched
98 ("history", "host", "hidden"). Real talk about the city can still trigger it. The result is
"Who is this for?" or, if an agent's name follows, a card you can cancel.

**Talk running into the word.** You chose to count only the first three words of the phrase. Voice ends
a phrase after a quiet gap, so while people talk without a pause that long, "Houston" arrives in the
middle of a phrase and is missed. In a test of 60 such clips, with gaps of 0.2 and 0.7 seconds, this
rule misses all 60. Looking at the start of each sentence would have caught 54. That stays a small
change to one rule if you want it later.

**Missed words.** The Mac speech model wrote "Houston" correctly in all 25 test clips across five
synthetic voices, and the agent's name after it in 25 of 25. When it does miss, you see it at once:
the transcript does not appear and the indicator stays dim. A near miss is listed in Recently heard,
and you can add what voice wrote as a "heard as" form in Custom words.

These numbers come from synthetic voices in a quiet recording. They do not show how it behaves with
your microphone, room or accent. The real-microphone check below covers that.

## Alternatives considered

| Alternative | Why not |
| --- | --- |
| Gate in the listener, so other speech never reaches the daemon | The allowed cases depend on countdowns, cards and forms that only the daemon knows. It would also need two copies of the rule. All of it already stays on this machine |
| A dedicated wake word model that listens before transcription | It would save power, but needs a trained model per word, so you could not pick your own word |
| Treat the wake word as an agent name | It would share the loose sound rule and could not cover forms, dictation or the live transcript |

## Verification

### Speech without the word, with nothing waiting

One table-driven test posts live words and finished phrases through the real voice routes. It covers
a named message, "Steve, stop", unnamed speech, "send that to Luna", "talk to Steve", "focus Orion",
a shared name, the separator word, long talk past the capture limit, speech during a spoken reply,
and openings such as "history" and "host". It runs each with and without a text field focused.

For every phrase it asserts:

- no routing: nothing delivered or queued, and no decision model call;
- no confirmation card or notice of any kind;
- no live transcript: no published voice state ever carries its words;
- nothing typed, and nothing in Recently heard or the 7-day log.

The same phrases are then sent with "Houston" in front and must act. This shows that the test can
fail.

### Each allowed case on its own

For each row of "What still works without the word", one test shows that the case works. A second
shows that, in the same state, "Steve, check the build" and "send that to Luna" start no message to
Steve or Luna. In a conversation they go to the agent you are talking to, and in an open form they
are form text.

### Other tests

- **Matching:** position, a word after the third, sound-alikes, near misses, possessives, relay words, custom
  words, and a custom wake word.
- **Unchanged behavior:** with the flag or the switch off, the listener directive and the published
  voice state are identical to today's, and the existing voice tests pass unmodified.
- **Countdown pauses:** "Houston" and "Steve, check the build" 0.7 seconds apart during a countdown
  arrive as one message. "Houston" alone does nothing.
- **Mac listener:** Swift tests for name correction after the wake word, for never rewriting it, and
  for a live edit that keeps the microphone open.
- **Browser:** new specs in `e2e/specs/` cover the settings, both halves of the proof, the indicator,
  dictation, the separator word and practice. They record every transcript and card shown, not only
  the last one.
- **Recorded speech:** with the real Mac model installed, synthesized speech runs through the
  production listener and daemon: without the word, with it, and after other talk with no pause, which
  must do nothing.

### Real-microphone check

This needs you, takes about 40 minutes, and comes before the wake word leaves preview. It does not
block merging, because everything is behind the flag.

- Play 30 minutes of talk radio or a podcast in the room. Pass: no message, card or transcript.
- Say 20 commands at normal distance. Pass: at least 19 are heard.
- Record the results in `docs/voice.md`, next to the existing voice measurements.

## Rollout

- A new preview flag, `voice-wake-word`, off by default, under Settings > Feature flags. With it on,
  the switch still starts off.
- No database change. The two settings use the existing voice configuration, and an older build
  ignores them.
- Turning off the flag or the switch returns to today's behavior at once and keeps the saved word.
- The implementer of phase 3 asks you once whether this should get a "what's new" card.

## Files

| Area | Files |
| --- | --- |
| Shared rule and settings | new `src/shared/voice-wake-word.ts`; `src/shared/voice.ts`, `voice-separator.ts`, `voice-custom-words.ts`, `voice-call-signs.ts`, `voice-practice.ts`, `voice-practice-names.ts`, `voice-heard-words.ts`, `voice-routing.ts`, `feature-flag-registry.ts`, `settings-controls.ts`, `app-config-entries.ts` |
| Daemon | new `src/server/voice/wake-phrases.ts`; `src/server/voice/router.ts`, `routes.ts`, `state.ts`, `form-owner.ts`, `config.ts`, `call-sign-allocation.ts`; `src/server/session-settings-specialized.ts`, `tasks.ts`, `residents/manager.ts` |
| Dashboard and tray | new `src/web/components/VoiceWakeWordRow.tsx`; `VoiceSettingsPanel.tsx`, `VoiceIndicators.tsx`, `VoicePracticePage.tsx`, `VoiceCustomWords.tsx`, `VoiceAnswerFooter.tsx`, `RecentlyHeard.tsx`; `src/main/voice-tray.ts`, `voice-state-schema.ts` |
| Mac listener | `native/voice-listener/Sources/VoiceListener/Listener.swift`, `Recognizer.swift` |
| Docs | `docs/voice.md`, `docs/feature-flags.md`, `docs/session-settings-inventory.md`, `tours/voice-practice.md` |

## Phases

1. **The gate and its settings.** The shared rule, the flag, the settings and their checks, and the
   gate on finished phrases, dictation, forms, conversations and live words. It carries both halves of
   the proof. After it merges, speech without the word is silent.
2. **Indicator, practice and hints.** The "Waiting for Houston" and heard states, the tray, voice
   practice, speaking hints, and refusing agent names that sound like the wake word.
3. **Mac listener and pauses.** Name correction after the wake word, its protection, joining phrases
   during a countdown, the recorded-speech tests, and the steps for the real-microphone check.

Phases 2 and 3 both build on phase 1 and can run at the same time. The first draft put the live
transcript in phase 2. It moved to phase 1 so that turning the wake word on never shows a transcript
of speech without it.

## Out of scope

- A wake word for Push-to-talk.
- More than one wake word, or a phrase of several words.
- A grace period after a message.
- Finding the wake word later than the third word of a phrase.
- Changing how agent names, countdowns or spoken replies work when the wake word is off.
- Lower power use while waiting. Speech is still transcribed on this machine to find the word.
- A spoken reply still waits up to 30 seconds while someone talks in the room, as today.
