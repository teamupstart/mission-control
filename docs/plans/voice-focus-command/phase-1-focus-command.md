# Phase 1: the focus command

Part of `docs/plans/voice-focus-command/phased-plan.md`. Source plan: `plan.md` beside this file.
Owns F1 to F10, F11 except the macOS listener guard, F12, F13, F15, and the text corpus for F14.
Mock-ups: embedded in the plan's HTML page; the plan's Outcomes table, spoken lines and Settings
table hold every word they show.

## 1. Outcome

With Voice on, saying "focus Steve" (after any lead words within the first five) opens Steve's
conversation and puts the caret at the end of his draft, from anywhere in the dashboard, including
while the caret is in another field. Nothing is sent. A name in doubt asks on "Focus which?". A
failure shows a notice. Success shows no card and, by default, speaks one short line. Two Voice
settings control the spoken line and whether Mission Control may come forward over another app.

## 2. Entry criteria

The planning pull request that adds `docs/plans/voice-focus-command/` has merged.

## 3. Scope and non-goals

In scope: the grammar and its corpus, the router check and dictation exception, the focus request
round trip, the window choice, the dashboard step, notices and the unsure card, Recently heard, the
spoken line, the two settings, the desktop `activate` option, docs and tests.

Not in scope: the macOS listener guard and the recorded-audio measurement (Phase 2); aliases for a
misheard verb (a later operator decision); the plan's out-of-scope list (a message in the same
breath, "Steve, focus", sending by voice, starting agents, other view commands).

## 4. Repository findings and inherited contracts

As of `355402a6b`. The source plan's Reference verification and Findings sections cite the line
numbers; the ones this phase edits are:

- Routing: `routeUtterance` and `routeOpening` in `src/shared/voice-routing.ts:329-475`; the
  address window, `SPOKEN_WORD`, `relayedAt`, `VOICE_PREFIX_FILLERS` and `VOICE_PREFIX_OPENERS` at
  `:477-691`. `VOICE_COMMON_WORDS` in `src/shared/voice-common-words.ts:67`.
- Router: `VoiceRouter.accept` (`src/server/voice/router.ts:709`), its dictation branch
  (`:728-735`), `probeDictationCapture` (`:544`), `route` (`:892`), `openCard`, `pick` (`:1659`),
  the inbox request map and `claimInbox` and `completeInbox` (`:1137-1175`), `holdNotice`
  (`:988`). The speech port is the constructor's `speech` argument (`:421`), wired in
  `src/server/voice/routes.ts:519-527`.
- Open cards: `VoiceOpenCards` in `src/server/voice/questions.ts:50`, with `current` (`:311`),
  `dashboard` (`:321`) and `report` (`:86`). Dashboard events go out through `VoiceQuestions`
  (`questions.ts:7-24`), wired in `src/server/routes.ts:9850-9874`.
- Routes: `src/server/voice/routes.ts` holds the inbox-action routes (`:542-551`) and the utterance
  route (`:639-718`). Request bodies parse through `parseBody` (`src/server/http-body.ts`).
- Speech: `VoiceSpeechManager.open` (`src/server/voice/speech.ts:316`); purposes in
  `src/shared/voice-speech.ts:22`; the per-purpose target check in `src/server/voice/state.ts:205-208`;
  `askAloudPossible` in `voice-speech.ts:57`.
- Config: `VoiceConfigSchema` and `VoiceConfigPatchSchema` in `src/shared/voice.ts:141-215`;
  `voiceFields` in `src/shared/app-config-entries.ts:340`; the Voice fields in
  `src/server/session-settings-specialized.ts:201`; control entries in
  `src/shared/settings-controls.ts:813` (`voice-plan-forms` is the pattern).
- Dashboard: `openSessionOnFleet` (`src/web/App.tsx:2501`), `openResidentDetail` (`:2514`),
  `navigate(route, allowed => ...)` (`:5346`), the overlay host (`OverlayHost.anyOpen`,
  `src/web/components/Overlay.tsx:153`), `requestComposerFocus` and `useComposerFocusRequest`
  (`src/web/lib/composer-focus.ts`), `ConsoleDetail.focusReply` (`ConsoleDetail.tsx:382`),
  `TranscriptPanel` `focusReply` (`TranscriptPanel.tsx:881`) and its textarea (`:1745-1775`).
- Dictation: `DictationEditor` (`src/web/lib/voice-dictation.ts:91`), the `voice-dictation` listener
  in `useVoiceOpenCards` (`src/web/lib/voice-open-cards.ts:157-163`).
- Event stream: `voice_open_question` and `voice_dictation` handling in
  `src/web/useEventStream.ts:950-958`; `ServerEvent` in `src/shared/types.ts:4457-4479`.
- Cards: `VoiceCardView` (`src/web/components/VoiceCardView.tsx`), `DETAIL_REASONS` (`:43`) and the
  unsure title (`:218`). Recently heard labels in `src/web/components/RecentlyHeard.tsx:17`.
- Desktop: `revealVoiceDashboard` in `src/preload/index.ts:56`, the handler in
  `src/main/index.ts:243-246`, `showWindow` in `src/main/window.ts:234-242`, the type in
  `src/web/mission-desktop.d.ts:18`.

## 5. Implementation steps

### 5.1 Shared matcher and grammar

1. In `src/shared/voice-routing.ts`, extract the name loop of `routeOpening` (`:362-404`) into an
   exported `matchSpokenName(heardNames, roster, options)` that returns the exact candidates, the
   phonetic candidates, a single near miss, or none, with `preferRunning` applied as today. Make
   `routeOpening` call it. Export the address window's word counting (`SPOKEN_WORD` count before a
   position) and `relayedAt`. No routing outcome changes; the existing routing and prefix-recovery
   tests must pass unchanged.
2. Add `src/shared/voice-commands.ts` with a small verb-first registry, `VOICE_VERB_COMMANDS`, each
   entry `{ id, couldStart(text), parse(text, roster) }`, and "focus" as its first entry:
   - `parse` applies the grammar in the source plan's "The command" section and returns null or
     `{ prefix, leadOnlyFillers, nameText, match }`, where `match` is exact (one target),
     phonetic (one target), ask (candidates: a single near miss or several matches) or unknown.
     It returns null when a roster name is spelled "focus".
   - `couldStart(text)` is true while the words so far put the verb within the first five words
     and the words after it could still complete the grammar: a name of up to four words and a
     closing "please", "thanks", "thank you" or "now", so at most six words ("on" in "focus on" is
     part of the verb).
   - `unknownNameNotice(parse, localHold)` applies D10 and reading 5: always in a push-to-talk
     hold; in Always-on only when `leadOnlyFillers` and the name is one word not in
     `VOICE_COMMON_WORDS`.
3. Add `src/shared/voice-focus-lines.ts` with the ten confirmation lines and the background line
   from the source plan's "The spoken confirmation", and `focusConfirmationLine(name, previous)`
   choosing at random among lines other than `previous`.

### 5.2 Types and config

4. `src/shared/types.ts`: add `voice_focus_session { windowId, requestId, sessionId, resident,
   activate, dictation? }` to `ServerEvent`, with `dictation` `{ capture, target, text }`.
5. `src/shared/voice.ts`: add `focusBringsForward: z.boolean().default(false)` and
   `focusSpoken: z.boolean().default(true)` to `VoiceConfigSchema`, and both to
   `VoiceConfigPatchSchema`. `src/shared/app-config-entries.ts`: both as `"setting"`.
6. `src/shared/voice-speech.ts`: add `confirmation` to `VoiceSpeechJob.purpose`, and
   `focusLinePossible(config, state, callActive)`, true only when all of these hold: `focusSpoken`;
   **Speak replies aloud** on (`config.speech.playback`); the `speech-output` capability available;
   a mode that is listening or waiting for the push-to-talk key, so not muted, auto-muted or
   holding the talk key; and no detected call (`callActive`, from `VoiceStateStore.callActive()`,
   `state.ts:238`). These are the conditions `speakerUnavailable` (`state.ts:221-236`) applies to
   every other spoken line, so a confirmation never speaks with Speak replies aloud off, while
   muted or during a call.

### 5.3 Daemon

7. `VoiceOpenCards` (`questions.ts`): record each window's latest time it reported `focused`, and
   add `focusWindow(owner?)`: the given owner, else `current`, else the most recently focused window
   whose stream is still live, else undefined.
8. `VoiceQuestions`: add `focusSession(event)`, wired in `src/server/routes.ts` to
   `registry.emitQuestionEvent`.
9. `VoiceRouter`:
   - At the top of `route`, run the registry. For a focus parse, call a new `routeFocus` and
     return; otherwise continue as today.
   - `routeFocus` records the Recently heard entry (rule `focus`, `prefix`, `matchedName`), then:
     exact or phonetic: check the target's roster state (running: request; hibernated, stopped
     resident, stopped session: the matching notice from the Outcomes table); ask: open an unsure
     card with reason `focus-unsure`, the candidates as `pickTargets`, and a `focusPick` marker;
     unknown: a notice only when `unknownNameNotice` says so.
   - The request: choose the window with `focusWindow`; none gives the "no dashboard" notice.
     Keep at most one live request per window, replacing an older one ("Replaced by a later
     focus"). Emit `voice_focus_session` with `activate` from `getVoiceConfig().focusBringsForward`
     read through the router's config accessor. Settle on 5-second timers before and after claim,
     as the inbox request does.
   - `claimFocus(id)` and `completeFocus(id, result, reason?)` mirror `claimInbox` and
     `completeInbox`. A result updates the entry's outcome and detail, publishes the matching
     notice as a `state: "cancelled"`, reason `focus-notice` card (like `holdNotice`), and on
     `focused` or `background` calls the speech port's new `focused(target, background)`.
   - The dictated phrase's owner (source plan, "The dictation exception"): until `claimFocus`
     succeeds the router owns it. When a request carrying a phrase settles unclaimed (its timer,
     a replacing request, its window's stream closing), dictate the phrase into its field with
     `questions.dictate(windowId, target, text, capture, false)` and mark the request taken back,
     so a later claim answers 409. After a successful claim the window owns it.
   - `pick`: for an item with `focusPick`, take the item and run the request for the picked target;
     no cancel window.
   - `accept`: in the dictation branch, when the registry parses the final phrase as a focus command
     that `routeFocus` will send as a request (an exact or sound-alike match to a running agent),
     do not dictate; route it with the field's window as the owner and `dictation` set to the
     phrase's capture key, field target and text. For every other outcome of the command's shape
     (unknown name, hibernated or stopped agent, an ask), dictate the phrase as today and still run
     `routeFocus` for its notice or unsure card. Decide this from the same parse and roster
     `routeFocus` uses, so the two cannot disagree.
   - `probeDictationCapture`: when the preview satisfies `couldStart`, bind the field as today but
     do not send the preview.
   - Clearing actions and turning Voice off drop every focus request.
10. `src/server/voice/routes.ts`: add `POST /api/voice/focus-requests/:id/claim` and
    `/complete` behind `gate`, with a strict Zod body for `{ result, reason? }`; wire the speech
    port's `focused` to `voiceStateStore.speech.open("confirmation", line, null)` when
    `focusLinePossible`, keeping the last line chosen so the next differs.
11. `src/server/voice/state.ts`: accept the `confirmation` purpose in the speech target check with
    `focusLinePossible(config, state, this.callActive())`, using the global voice as `ask` does.
    The manager runs that target check again once the audio is prepared and before the listener
    receives it (`speech.ts:450`), so a call or mute that starts while the line waits silences it.

### 5.4 Dashboard

12. `src/web/useEventStream.ts`: handle `voice_focus_session` for the matching window by
    dispatching a `voice-focus-session` window event, as `voice_dictation` is handled.
13. `src/web/lib/composer-focus.ts`: let `requestComposerFocus` take an optional result callback
    and let the taker report `focused` or `box-unavailable` with a reason. Keep a registry of
    mounted message boxes by session. `TranscriptPanel.focusReply` reports focused only when
    `document.activeElement` is its textarea; otherwise the reason is `messageBlockReason` or the
    menu placeholder. `ConsoleDetail` keeps the callback across its tab switch so the result is the
    focus after the Conversation tab mounts. Existing callers pass no callback and are unchanged.
14. `src/web/lib/voice-dictation.ts`: add `DictationEditor.retract(capture)`. In
    `voice-open-cards.ts`, listen for a `voice-dictation-retract` window event next to
    `voice-dictation`.
15. Add `src/web/lib/voice-focus.ts`: a pure `voiceFocusStep(input)` for the decision in the source
    plan's "The dashboard step" (overlay, session found, layout, page visibility, result), and a
    hook used by `App` that claims the request, runs the steps with `openSessionOnFleet`,
    `openResidentDetail`, `navigate`, `requestComposerFocus` and `revealVoiceDashboard`, retracts or
    types back the dictated phrase (a `voice-dictation` event with the final text), and completes
    the request. A refused claim does nothing with the phrase, because the router has already typed
    it back. Requests for one window run one at a time: a newer request waits until the older one's
    phrase is retracted or typed back. Add the two calls to `src/web/lib/api.ts`.
16. `VoiceCardView.tsx`: render `focus-notice` cards from their `detail`, title an unsure card with
    reason `focus-unsure` "Focus which?" with the hint "Say the name again, or click a row. Nothing
    is sent.", and keep Relaunch on a stopped resident's notice.
17. `RecentlyHeard.tsx`: labels "focus command" and "focus: which agent?", and mark the matched name
    after the dropped words for rule `focus`.
18. `VoiceSettingsPanel.tsx`: the two rows with the source plan's row text, in Names & routing and
    Spoken replies.

### 5.5 Desktop and settings

19. `src/preload/index.ts`, `src/main/index.ts`, `src/web/mission-desktop.d.ts`:
    `revealVoiceDashboard(options?: { activate?: boolean })`. With `activate` on macOS, call
    `app.focus({ steal: true })` before `showWindow`. The main-frame check is unchanged.
20. Settings onboarding per `CONTRIBUTING.md` "Onboard a setting": `settings-controls.ts` entries
    `voice-focus-bring-forward` and `voice-focus-spoken`, `field("voice", "focusBringsForward",
    ...)` and `field("voice", "focusSpoken", ...)` with read-write access, and rows in
    `docs/session-settings-inventory.md`.

### 5.6 Docs

21. `docs/voice.md`: "Focus a session by voice" after "Act on an inbox card by voice", with the
    grammar, examples, dictation exception, outcomes, spoken lines, settings and Recently heard
    rules; one sentence in the opening dictation paragraph; a note under the separator word that a
    separator spelled "focus" splits first. `docs/event-stream.md`: `voice_focus_session` in Voice.

## 6. Data, API and compatibility

- New event, routes, config fields, speech purpose and card reasons as the source plan's "Data,
  events and routes" lists. No database change.
- A Voice config stored before this phase has neither field; the schema defaults apply on read
  (`focusBringsForward` false, `focusSpoken` true). A test reads an old stored config.
- A dashboard built before this phase ignores `voice_focus_session`; the request then times out as
  unconfirmed, with its notice. A shell built before this phase ignores the `activate` option and
  reveals as today.
- With `voice` off nothing here runs: the routes answer 404, no event is sent, no line is spoken.
  With `voice` on, the changes are exactly the source plan's "What changes for a voice user".
- Recently heard rule names `focus` and `focus-unsure` are permanent once merged.

## 7. Tests and verification

Unit tests (`test/`):

- `test/voice-focus-command.test.ts`: the grammar over every corpus case, the five-word bound, the
  relay guard, closing words, the four-word name bound, a roster name spelled "focus",
  `couldStart`, and `unknownNameNotice`.
- `test/voice-routing.test.ts` and `test/voice-prefix-recovery.test.ts`: unchanged outcomes after
  the extraction; a direct test of `matchSpokenName`.
- `test/voice-router-focus.test.ts`: request, claim and complete, each result's notice and Recently
  heard entry, both timeouts, one request per window, a separated capture, a push-to-talk hold, the
  unsure card and a spoken pick, the dictation exception for any field with the phrase carried to the
  owning window, the phrase dictated as today for every outcome that sends no request (unknown
  name, hibernated, stopped, an ask), the router typing the phrase back when a request times out
  unclaimed, is replaced before its claim or loses its window, and a 409 for a claim after that,
  the preview hold (held through a four-word name and "thank you"), no model call, Voice off
  mid-request, and the spoken line only with its setting and speech available.
- `test/voice-focus-dashboard.test.ts`: `voiceFocusStep` for each layout, overlay, session state,
  `activate` and result, including typing the phrase back on a refusal, doing nothing with the
  phrase on a refused claim, and a newer request waiting for the older one's phrase.
- A `DictationEditor.retract` test beside the existing dictation tests; `test/voice-focus-lines.test.ts`
  for the ten lines (no line starts with a roster name, the verb or a control word; never the same
  line twice in a row; within the spoken-line budget).
- `test/voice-config-http.test.ts`: defaults on an old stored config and patches of both fields;
  `test/session-settings-inventory.test.ts`, `test/typed-settings-owners.test.ts`,
  `test/mcp-settings.test.ts`.
- `test/fixtures/voice-focus-corpus.ts`: the development cases listed in the source plan's
  "The labeled corpus", with labels and the scoring helper.

End-to-end: `e2e/specs/voice-focus-command.spec.ts` with the twenty cases in the source plan's
"End-to-end" list, using `runningAgent`, `say()`, `startSpeech()`, `submitDirectHold()` and
`beSpeaker()`, and `toBeFocused()` on the box found by its placeholder or label.

Desktop: `test/voice-focus-reveal-electron.test.ts` for the `activate` option and the main-frame
check, next to `test/voice-windows-electron.test.ts`.

Commands (targeted runs only; CI runs the full suites):

```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-focus-command.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/voice-router-focus.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/voice-routing.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/voice-prefix-recovery.test.ts
npm run typecheck && npm run lint && npm run konsistent
npm run build && npm run test:e2e -- e2e/specs/voice-focus-command.spec.ts
```

Manual, on a signed build, recorded in the pull request: with another app in front and "Bring
Mission Control forward" on, "focus Steve" brings Mission Control forward with the caret in Steve's
box; with it off, Mission Control stays behind and the notice shows on the floating pill; the spoken
line plays once and capture resumes after it.

## 8. Merge and exit criteria

- Every listed test passes; the corpus scores zero wrong agents and every clean command focused.
- With Voice off, every existing voice spec passes unchanged.
- The routing and prefix-recovery tests pass unchanged after the extraction.
- The docs sections exist and match the behaviour.

## 9. Downstream handoff

Phase 2 relies on, and must not change: the grammar in `voice-commands.ts`, the corpus format and
labels, the Recently heard rules `focus` and `focus-unsure`, and the corpus roster. Phase 2 may add
holdout cases to the corpus file and a measurement section to `docs/voice.md`.

## 10. Cross-phase audit record

- Written first. The daemon sets `activate` from the setting because the dashboard does not hold
  the Voice config (index finding 2); the source plan's data section was updated to match.
- The audio measurement and the listener guard stay in Phase 2; nothing in Phase 1 depends on them.
- Revision 4, after pull request review and at the operator's direction (question `efe51428`):
  the dictation exception holds a phrase back only for an outcome that sends a focus request, the
  router types a phrase back when its request is never claimed, the window settles one request's
  phrase before the next, and `couldStart` covers a four-word name plus a closing phrase. Phase 2's
  contracts are unchanged: the grammar itself, the corpus format, the rule names and the roster.
- Revision 5, after pull request review: step 6 lists every condition `focusLinePossible` checks
  (Speak replies aloud, `speech-output`, not muted or holding the key, no detected call), matching
  the source plan's "The spoken confirmation" and reading 6, which it previously left partly
  implicit. No other step changed.
