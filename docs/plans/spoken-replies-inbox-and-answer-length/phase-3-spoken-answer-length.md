# Phase 3. Spoken answer length

## Outcome and entry

After Phase 2 merges, an operator who turns on **Spoken answer length** (`voice-answer-length`) can choose Brief, Detailed or Extended, ask "in detail" for one message, and hear an agent-written answer sentence by sentence, stopped by push-to-talk. This phase implements D9 and the listener protocol change for multi-part playback. It needs Phase 1's `settled` outcome at runtime and works with the filing flag on or off. Entry: Phase 2 merged and this plan published. Direct dependency: Phase 2, because both change final-slot admission, `AnnouncementJob`, the `spoken_reply` schema and request line, and the Spoken replies settings group, and because Play at length extends Phase 2's Play. It may run concurrently with Phase 4. Mission Control is the only repository; the macOS listener lives in `native/voice-listener/`.

## Scope and non-goals

In scope: the flag and length setting, budgets and the sentence splitter, normalization, the spoken answer in the request line and schema, "in detail", rendering and fallback, multi-part playback in the speech manager, barge-in, the listener protocol and the macOS listener, Play at length, and their docs. Not in scope: Reply, follow-up and their voice forms (Phase 4); filing rules, storage and the sweep (Phase 2); follow-ups without the agent's name (a later plan); a Linux player.

## Repository findings and inherited contracts

- `SPOKEN_LINE_LIMITS`, `boundedSpokenLine`, `spokenSentences` and `speechSafeTopic` live in `src/shared/voice-announcements.ts`; `directAnswerLine` and the request line in `src/shared/voice-direct-answers.ts`. Today "e.g. CI" counts as two sentences, and `#`, an em dash, `/`, `%` and the ellipsis character all force the generic cue.
- `NeuralSynthesizer.request` aborts after 5 s (`src/server/voice/synthesizer.ts`); preparation has 15 s (`VOICE_SPEECH_PREPARE_LIMIT_MS`). The listener long-polls a `speak` directive, fetches `/voice/speech/jobs/:id/audio`, and posts `started` and `ended` to `/voice/speech/jobs/:id/events` (`src/server/voice/routes.ts`). `SpeechHelloSchema` carries `audio` and `systemVoices` only. The macOS listener (`native/voice-listener/Sources/VoiceListener/Playback.swift`) is the only player that advertises audio.
- `holdAnnouncements` is true while the voice state mode is `push-to-talk`, that is while the key is held (`src/server/voice/state.ts`, `src/shared/voice.ts`).
- Inherited from Phase 1: `settled`, with `finished` meaning the line ended without a stop. Inherited from Phase 2: the staging call accepts a spoken answer and level, `admitWrittenAnswer` reports the rendered version, the O1 function and `replyPlaybackVersion` in `src/shared/voice-replies.ts`, and the `reply` speech purpose.

## Implementation order

1. **Flag and setting.** Add `voice-answer-length` (preview, label "Spoken answer length") to `src/shared/feature-flag-registry.ts`, effective only while `voice` and `voice-spoken-replies` are on. Add `answerLength` (`brief` default) to the `spokenReplies` schema and declare it in `src/server/session-settings-specialized.ts`. In `VoiceSettingsPanel`, add the control under Direct answers, disabled with its reason while Direct answers is off.
2. **Budgets and counting.** In `src/shared/voice-announcements.ts`, add `SPOKEN_LENGTH_BUDGETS` (`brief` 2 sentences and 25 words, `detailed` 5 and 90, `extended` 10 and 160) and an abbreviation-aware sentence splitter that does not end a sentence at "e.g.", "i.e.", "etc.", "vs.", a single initial, or a dot between digits ("v2.3", "1.5"). Keep `spokenSentences` and `boundedSpokenLine` unchanged and add level-aware variants used only while the flag is on.
3. **Normalization.** A pure function, flag-on only, applied before `speechSafeTopic` runs on each sentence:

   | Input | Spoken as |
   | --- | --- |
   | `#` directly before digits ("PR #2075") | "number" ("PR number 2075") |
   | em dash or en dash between words | a comma |
   | `%` after a number | " percent" |
   | `…` or `...` | a full stop |
   | `/` between two plain words with no other slash or dot ("pass/fail") | " or " |
   | `&` between words | " and " |

   Paths, links, code, credentials and long digit runs are not normalized and still fail the check.
4. **Request line and schema.** When the effective level for a message is Detailed or Extended, the candidate request line also asks for `spokenAnswer`: the level's sentence and word budget, written for listening, no links, paths or code, numbers as words; and for work, what was done and what is blocked, never a success that did not happen. Add optional `spokenAnswer` (at most 2,000 characters) to `SpokenReplyInputSchema`. `parseRequestLine` accepts the new variants and every older one. Stage `spokenAnswer` beside the takeaway in memory, and, with the filing flag on, pass it and its level to Phase 2's staging call.
5. **"In detail".** Parse it in `src/shared/voice-direct-answers.ts` with the `commandText` rule ("In detail: what failed?", "What failed? In detail.", "Finch, in detail, what changed?"). It raises the message to Detailed, or keeps Extended, records the effective level in a new nullable `answer_level` column on `operator_request_deliveries` (added with `addColumn`), and never creates answer intent on its own.
6. **Rendering the final.** In `admitWrittenAnswer`: a valid `spokenAnswer` at the effective level speaks; otherwise the brief takeaway (`directAnswerLine`); otherwise the generic cue. A work final at Detailed or Extended speaks the spoken answer only when Direct answers and Completion acknowledgment are both on; with Direct answers off it speaks the generic cue. The daemon adds no outcome words. If the target listener does not advertise `audioParts`, the brief takeaway is used. `admitWrittenAnswer` reports "spoken answer" as the rendered version when it speaks one, so that, with the filing flag on, Phase 2's O1 rule applies `covers` only when the spoken answer itself played; a fallback is never complete.
7. **Speech manager.** Give `AnnouncementJob` an optional `budget` level; the manager validates the rendered line against it and splits it into parts with the step 2 splitter. One job keeps one event key, one claim (`claims.admit` and `claims.handOff` once), one hold and one capture pause. Synthesize part 1 under the existing preparation deadline and hand it off; synthesize each next part while the previous plays, each a separate `synthesize` call under its own 5 s deadline. A failed or late part ends the job after the last good part with outcome `stopped`. `settled(finished)` only when the last part ends finished. `revalidate`, Stop, Voice mute, call, source mute and setting changes stop the remaining parts. A routing question or sample admitted mid-answer ends the answer after the current part (outcome `stopped`), then plays. Per-part playback deadlines use `durationMs` plus `VOICE_SPEECH_END_MARGIN_MS`; `captureConflict` covers the whole job.
8. **Barge-in.** While the flag is on, a push-to-talk press reported to `src/server/voice/state.ts` while a final-slot job or a `reply` Play job is held stops it at once (outcome `stopped`). With the flag off, the current press behavior is kept and pinned by a test first.
9. **Listener protocol.** Add optional `audioParts: boolean` to `SpeechHelloSchema` (absent means false). For a listener that advertises it, the `audio` speak directive in `src/shared/voice-speech.ts` gains `part` (1-based) and `last`; `GET /voice/speech/jobs/:id/audio` takes `?part=`; the events route accepts `part-ended` with the part index, and `ended` still closes the job and releases the hold. A listener without the field never receives part fields. In `native/voice-listener/Sources/VoiceListener/Playback.swift`, play parts in order without releasing the capture pause, fetch the next part when its directive arrives, report each part, wait at most the part deadline for the next directive, and stop mid-part on a stop directive.
10. **Play at length.** Change `replyPlaybackVersion` in `src/shared/voice-replies.ts` to return the stored spoken answer and its level when this flag is on and the target listener advertises `audioParts`, and the brief takeaway otherwise. The speech manager honors that level for `reply` jobs through the same multi-part path. Phase 2's Play route needs no change.
11. **Docs.** `docs/voice.md`: the length setting, "in detail", the normalization table, fallback order, work-completion wording, barge-in, multi-part playback and the listener capability. Update the API notes for the hello field, directive fields and events.

## Data, migration and compatibility

| Case | Behavior |
| --- | --- |
| Flag off (or `voice` or `voice-spoken-replies` off) | Request lines ask only for the brief takeaway; no normalization; today's counter and Brief budget; single-part jobs; push-to-talk behavior unchanged; Play uses the brief takeaway. A stored long answer is kept but not spoken. |
| Old listener | Never advertises `audioParts`: every job is single-part and long answers fall back to the brief takeaway. |
| Upgrade | Old request lines keep parsing; delivery rows written before this phase have no `answer_level` and are Brief. The hello field and directive fields are optional. |
| Restart | A crash mid-answer recovers the hold through the existing ledger and never replays. With the filing flag on, the reply files at startup (Phase 2 rule). In-memory spoken answers are lost as takeaways are today, so a final confirmed after a restart speaks the generic cue; a stored Reply keeps its spoken answer for Play. |

## Verification and exit

Owns L1 to L4 from the root plan. node:test: budgets at each level at the limit and one sentence or one word over; the splitter on "e.g.", "v2.3" and initials; each normalization row and the inputs that must still fail; the fallback order; "in detail" in and out of command position and inside quotes; work completions with Direct answers on and off; one claim and one hold across parts; part failure, lateness and crash with no replay; barge-in, Stop, mute, call, source mute and a routing question mid-answer; an old-protocol listener getting single parts; `settled` outcomes across parts; and, with the filing flag on, barge-in, a failed part and a routing cut-in each filing a Reply, a complete spoken answer played to the end filing nothing, and `covers` ignored when a fallback played. Listener tests in `native/voice-listener/Tests/VoiceListenerTests/PlaybackTests.swift` for ordered parts under one capture pause, per-part events, a missing next part and a stop mid-part, plus `test/voice-listener-protocol.test.ts` for the wire shape. Playwright through fake harnesses and the speech fixture: L3, and Play from a Reply at Detailed.

- `node --test --import ./test/setup-state.mjs --import tsx test/voice-speech.test.ts test/voice-listener-protocol.test.ts test/direct-answer-records.test.ts test/voice-config-http.test.ts` plus the new budget, normalization and multi-part tests.
- `swift test` in `native/voice-listener` with Swift 6.2 or newer, per [macOS voice build and tests](../../../CONTRIBUTING.md#macos-voice-build-and-tests).
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and the new specs (`e2e/specs/voice-answer-length.spec.ts` and any touched spec) under `npm run test:e2e`.

Merge when each level speaks within its budget through the listener in parts, every interruption ends the answer as not fully spoken, and the flag-off and old-listener paths are unchanged.

## Downstream contract

No phase of this plan depends on this one; Phase 4 runs beside it. It keeps one final slot per recipient and request, the claim before handoff, and `settled(finished)` as Phase 2 reads it, and it leaves `replyPlaybackVersion` returning the brief takeaway whenever this flag is off. Follow-ups without the agent's name are a later voice plan.

## Cross-phase audit

- Reconciled with Phase 2's split: Play stays in Phase 2, so Play at length here is a change to `replyPlaybackVersion` and the speech manager only. This phase does not edit `src/server/voice-replies.ts` or `voice-replies-routes.ts`, which Phase 4 owns, so Phases 3 and 4 can merge in either order. Both add one `addColumn` line to `src/server/db.ts` (this phase `operator_request_deliveries.answer_level`, Phase 4 `voice_replies.reply_request_id`) and edit different sections of `docs/voice.md`; whichever merges second rebases those lines.
- `settled(finished)` keeps Phase 1's meaning across parts: only the last part ending without a stop is `finished`.
- The scout report placed the playback outcome in this phase. Phase 1 owns it instead, so Phase 2 does not wait for this phase.
