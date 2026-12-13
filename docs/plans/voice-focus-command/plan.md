# Focus a session by voice

Status: decisions adopted from the operator's review of 2026-12-07 (review `75a8f64f`); phased in
`phased-plan.md`. Planning only: no product code changes here. The planner's readings of the review,
listed under [Readings of the review](#readings-of-the-review), are confirmed at final approval.
Revision 4 repairs the dictation exception after pull request review, at the operator's direction
(question `efe51428`, 2026-12-07): a phrase is held back from its field only while a focus request is
on its way to the window, and the live-words hold covers the whole grammar.

## Goal

Saying "focus Steve" or "focus potato" opens that agent's conversation in the dashboard and puts
the caret in its message box, so the next thing the operator types or dictates lands in that draft.
It keeps working through noise and filler, as routing to a named agent does: "hey, focus Steve",
"um, focus potato", "hmm, focus Steve". The names are the roster names routing uses. The command
moves the view and sends nothing. It ships under the `voice` preview flag, with no flag of its own.

## Source and scope

- Source: the operator's brief for this plan task, 2026-12-07, and the operator's decisions in
  review `75a8f64f-1583-43ac-bb01-a75eac741dd0` the same day.
- Code references were checked at `355402a6b`, the head of `main` when this was written.
- Conventions follow `docs/plans/voice-addressing-for-agents/` (requirements with ids, numbered
  decisions, phases, mock-ups, verification) and its phases 3, 6, 7, 12 and 13.
- Related plan in flight: "Resend a lost voice message by voice", branch
  `harness/resend-a-lost-voice-message-by-v-f29e34`. When this was written it had three mock-ups
  in its worktree and no saved plan. This plan does not depend on it. See
  [Compatibility with the resend plan](#compatibility-with-the-resend-plan).
- The voice-addressing plan lists "switching the dashboard to an agent that reports back" as a
  non-goal of its spec. This feature is different: the operator asks for the switch by name, and
  nothing switches on its own.

Out of scope:

- A message in the same breath. "focus Steve, check the build" keeps today's routing; it does not
  type "check the build" into the draft.
- Name-first "Steve, focus". It stays a message to Steve, as today.
- Sending by voice. Return or the Send button stay the only ways a draft is sent.
- Opening a dashboard window that is not running, resuming a hibernated agent, or relaunching a
  stopped one by voice.
- Other view commands ("show the diff", "open files").

## Requirements

Each requirement has an id so a phase can own it.

| Id | Requirement |
| --- | --- |
| F1 | Saying the command opens the named agent's conversation in a dashboard and puts the caret in its message box. |
| F2 | Words before the verb, within the first five words, do not stop it: fillers and openers ("um", "hey"), and phrases such as "we need to". |
| F3 | The names are the roster names routing uses: a session's call sign, a resident's reference name or else its profile name. |
| F4 | Speech that carries more than a name after the verb ("we need to focus Steve on the build") is not the command, and keeps today's outcome. |
| F5 | The command sends nothing, and it never clears or replaces a draft. Whenever no focus happens, its words are typed into the field as dictation would have typed them. |
| F6 | It works while the caret is in any text field, so voice can move from one conversation to the next. |
| F7 | After a focus, speech dictates into the draft; nothing is sent until the operator sends it. |
| F8 | No card on success; a spoken confirmation, on by default, with at least eight phrasings; clear notices for failures; a Recently heard rule for every focus command. |
| F9 | A name in doubt asks on an unsure card. No model, timing or recognizer confidence picks the agent. |
| F10 | It is gated by the `voice` preview flag alone. With `voice` off nothing changes. With `voice` on, the outcomes that change are exactly those in [What changes for a voice user](#what-changes-for-a-voice-user). |
| F11 | It behaves the same from the macOS and Linux listeners, the text utterance route, the browser dashboard and the desktop shell, in Always-on and Push-to-talk. |
| F12 | Mission Control never takes focus from another app unless the operator turns that on in Voice settings. |
| F13 | It stays compatible with the resend plan without depending on it. |
| F14 | It is measured against a labeled corpus: zero wrong agents, and the false triggers and misses counted. |
| F15 | `docs/voice.md`, `docs/event-stream.md` and `docs/session-settings-inventory.md` describe it. |

## Reference verification

The brief made six claims about today's code. Each was checked.

| Claim in the brief | What the code says |
| --- | --- |
| Routing starts from an opening known name plus a short pause. | Partly. The opening name is the whole first word, exact first, then by sound (`routeOpening`, `src/shared/voice-routing.ts:338`). The pause is measured for Recently heard only and never gates routing ("Timing is descriptive only", `docs/voice.md:566`). |
| Prefix recovery gives one bounded second look past up to two skipped words, each a known filler or opener, and records `recovered-prefix`. | Out of date. On 2026-12-04 the operator replaced the two-word rule with the address window: the earliest exact call sign within the first five words, with any words before it, guarded against relay words and possessives (`VOICE_ADDRESS_WINDOW_WORDS = 5`, `voice-routing.ts:493`; `addressInWindow`, `:640`). The bound of one or two known fillers or openers now applies only to a spoken Cancel (`recoverCancel`, `:678`). A route records `recovered-prefix` and an ask records `suggested-prefix` (`src/server/voice/router.ts:965-973`). The flag is a preview, off by default (`src/shared/feature-flag-registry.ts:223`). |
| No timing, recognizer confidence or model picks a recipient. | True inside the address window (`docs/voice.md:687`). Outside it, the model step's "Who" question can choose between two first-word sound-alikes when a decision rung runs (`docs/voice.md:729`). The focus command never asks a model. |
| Name-first commands exist: "Steve, mark read", "Steve, nudge", "Steve, stop", "cancel". | True. "Cancel" is bare, not name-first (`voice-routing.ts:349`). "Stop" is `addressedCommand` (`:182`); mark read and nudge are named inbox commands (`router.ts:1105`). |
| While listening, Voice types dictation into the focused text field. | True, and stronger than stated. While any editor holds focus, every final phrase is dictated before routing runs (`VoiceRouter.accept`, `router.ts:728-735`), so names and "cancel" are draft text (`docs/voice.md:21`). Routing needs every connected dashboard to confirm no editor has focus (`VoiceOpenCards.dictationField`, `src/server/voice/questions.ts:171-200`). |
| Names are call signs, reference names and display names. | The roster only. A resident answers to its reference name, else its profile name; a session answers to its task's call sign; a task title is never a spoken name (`docs/voice.md:1478-1481`, `src/server/voice/names.ts`). A session without a call sign cannot be focused by voice. |

## Findings that change the design

1. **Dictation claims every phrase while an editor is focused.** After "focus Steve" the caret is
   in Steve's box, so a second "focus Luna" would be typed into Steve's draft. The command needs an
   exception to dictation (D8).
2. **The live preview types the phrase while it is spoken.** `probeDictationCapture`
   (`router.ts:544-556`, called from `src/server/voice/routes.ts:617-618`) sends each preview to the
   focused field. Without a hold, "focus Luna" would flash into the field before the final.
3. **The address window already reads these words.** With prefix recovery on, "focus Steve" records
   `no-message` today (Steve is in the window with nothing after him), and "we need to focus Steve
   on the build" sends "on the build" to Steve, a cost the operator accepted on 2026-12-04. With
   the flag off both are ignored. The command claims only a name after the verb, so the second
   keeps its current outcome.
4. **The macOS listener rewrites only the first word.** Its roster correction applies to word one
   (`native/voice-listener/Sources/VoiceListener/Recognizer.swift:90-148`, `range.lowerBound == 0`)
   and refuses to rewrite a bare Cancel (`:95`). Nothing stops it rewriting "focus" into a roster
   name, and the name after the verb is never corrected.
5. **Several words sound like "focus".** By the repo's own rule (`keysSoundAlike` over
   `phoneticKey`), "fix", "fox", "fax", "folks", "focused", "Fokus" and the automatic call sign
   "Phoenix" all sound like "focus" (key `FKS`). A sound-alike verb would reach them, and adding
   "focus" to `VOICE_CONTROL_WORDS` would fail the dictionary test for Phoenix
   (`src/shared/voice-call-signs.ts:21`).
6. **The separator cannot reserve "focus" safely.** The stored Voice config reads the separator
   through `SeparatorWordSchema` with `.catch("bagel")` (`src/shared/voice.ts:159`). Reserving
   "focus" would silently reset a separator already saved as "focus". So it is not reserved: a
   separator spelled "focus" splits first in Always-on, which the docs say and a test pins.
7. **The dashboard already has the steps.** `openSessionOnFleet(sessionId)`
   (`src/web/App.tsx:2501`) selects a session and drills the board in; `openResidentDetail`
   (`App.tsx:2514`) does it for a resident; `requestComposerFocus(sessionId)`
   (`src/web/lib/composer-focus.ts:22`) parks a 3-second request that `ConsoleDetail` takes
   (`useComposerFocusRequest`, `src/web/components/layouts/ConsoleDetail.tsx:452`) and
   `TranscriptPanel.focusReply` serves by focusing the box with the caret at the end of the
   re-hydrated draft (`src/web/components/TranscriptPanel.tsx:881-889`). "Chat about it" uses this
   pair (`App.tsx:6136-6141`).
8. **A disabled box fails silently.** The box is disabled when the session cannot be messaged or a
   session menu is open (`TranscriptPanel.tsx:1753-1761`). `focus()` then does nothing, while
   `ConsoleDetail.focusReply` still returns true (`ConsoleDetail.tsx:382-387`). Success has to be
   read from `document.activeElement`.
9. **Navigation can be held.** `navigate` reports whether a leave dialog let it move
   (`App.tsx:5346` uses `navigate(route, allowed => ...)`); `focusSession` ignores that.
10. **The desktop can reveal its window, not take focus from another app.**
    `revealVoiceDashboard` (`src/preload/index.ts:56`) is accepted from the main window only and
    runs `showWindow`: restore, show and focus (`src/main/window.ts:233-242`). It serves a click in
    the floating pill, when Mission Control is already the active app. Taking focus from another
    app on macOS needs Electron's `app.focus({ steal: true })`, which nothing calls today.
11. **A dashboard action already has a round trip.** `voice_inbox_action` carries a request id;
    the dashboard calls `POST /api/voice/inbox-actions/:id/claim` and `/complete`
    (`routes.ts:542-551`, `router.ts:1137-1175`) within `VOICE_INBOX_ACTION_TIMEOUT_MS`, 5 seconds.
    The focus request copies it.
12. **The bare-name matcher is inline.** `routeOpening` matches names in
    `voice-routing.ts:362-404` and answers a bare name with `no-message`, without saying whose. This
    plan and the resend plan both need "which roster entry is this name" on its own.
13. **Rule names are permanent.** A Recently heard `rule` is a free string kept for 7 days in the
    heard log (`src/shared/voice-heard-log.ts`); labels live in
    `src/web/components/RecentlyHeard.tsx:17`. A rule name cannot be renamed once shipped.
14. **Spoken lines share one queue and pause capture.** Routing questions, samples and
    announcements share `VoiceSpeechManager` (`src/server/voice/speech.ts:121`), whose job
    purposes are `ask`, `audition` and `announcement` (`src/shared/voice-speech.ts:22`). Ask aloud
    reaches it through the router's speech port (`routes.ts:521-527`). A line pauses capture while
    it plays; speech heard then is recorded as `while-speaking` and not routed (`routes.ts:672-676`).
15. **The everyday-words list covers pronouns.** `src/shared/voice-common-words.ts` holds "it",
    "me", "here" and the like, but not words such as "testing".

## Adopted decisions

The operator's choices in review `75a8f64f` (2026-12-07). Where the choice differs from the
recommendation the plan offered, the row says so. The operator's notes are quoted verbatim.

| Decision | Adopted |
| --- | --- |
| D1. Verbs | "focus" and "focus on". As recommended. |
| D2. Words around the command | Any words before the verb within the first five words, as the address window reads names. Differs from the recommendation (fillers and openers only). |
| D3. Misheard verb | Exact "focus" only. Phase 2's audio run counts how the recognizer writes the verb; a spelling that recurs can later be added as a measured alias. As recommended. |
| D4. Name in doubt | An exact name, or a name several agents share with one running owner: focus. One sound-alike: focus, and Recently heard says "by sound". A one-edit near miss of a single name, or a name that matches several agents: an unsure card, "Focus which?". No model. As recommended. |
| D5. Gating | On with the `voice` flag alone: no flag of its own. Differs from the recommendation. `voice` is itself a preview flag (`feature-flag-registry.ts:199`), so the feature still lands behind a preview flag. |
| D6. Window and background | The same window choice (the dashboard that holds focus, else the one focused most recently that is still connected), but never take focus from another app. Operator note: "Make A an option (to bring it forward)". So a Voice setting, off by default, brings Mission Control forward. Differs from the recommendation. |
| D7. Agents that are not running | Notices; a stopped resident's notice has the existing Relaunch button; nothing starts by voice. As recommended. |
| D8. Caret already in a text field | The command works from any editor. Differs from the recommendation (message boxes only). |
| D9. Speaking after a focus | Ordinary dictation into the draft; nothing sends until Return; "cancel" and names are draft text while the box has the caret. As recommended. |
| D10. Unknown name | Push-to-talk: a notice. Always-on: a notice only for one word that is not an everyday word ("focus Orion"); "Focus on it." is a Recently heard row. As recommended. |
| D11. Confirmation | No card; the moved view is the confirmation. Operator note: "optional (defaulted enabled) voice response that says one of several 8+ similar phrases so it's not too repetitive, like "You're talking to Steve", or "Focused on Steve", etc." Differs from the recommendation. |
| D12. macOS first-word correction | Guard only: never rewrite the verb; measure the name misses after it. As recommended. |
| D13. Phases | Two: the command end to end, then the listener guard and the audio measurement. As recommended. |
| Follow-up | Create the phased implementation plan. |

### Readings of the review

Where an adopted choice left a detail open, or two choices met, the plan takes the reading below.
Each is presented for confirmation at final approval.

1. **D2 keeps the address window's guards and the closing courtesy words.** "As the address window
   reads names" includes its relay guard: a relay word earlier in the verb's own phrase ("tell Luna
   to focus Steve") means it is not the command. The closing "please", "thanks", "thank you" and
   "now" stay allowed after the name.
2. **D6 option A is the setting "Bring Mission Control forward"** in Settings > Voice, off by
   default.
3. **D6 and D11 together: a notice when the moved view cannot be seen.** "No card" holds when the
   dashboard the operator is looking at moved. When the view was prepared behind another app
   (bring forward off) or in a browser tab that is not in front, a notice says where to look, as the
   D6 option itself said ("switch to Mission Control to type").
4. **D8 never loses words.** When the window cannot move (an open dialog, a held navigation, a
   missing session), the phrase is typed into the field as dictation would have typed it, and a
   notice says why. So inside a dialog the command does not move the caret.
   Revision 4 extends this, at the operator's direction (question `efe51428`), to every case in
   which no focus request reaches the window: an unknown name, an agent that is not running, a
   "Focus which?" card, a request that times out or is replaced before the window claims it. See
   [The dictation exception](#the-dictation-exception).
5. **D10 under D2: the Always-on notice also needs nothing but fillers and openers before the
   verb.** With any words allowed before the verb, ambient speech such as "We should focus on
   testing." would otherwise show "No agent answers to “testing”" (finding 15). It stays a Recently
   heard row.
6. **D11's spoken line uses Mission Control's own voice**, the one that asks routing questions and
   plays samples, as a new speech purpose. It follows **Speak replies aloud** and the mute and call
   rules, and its capture pause applies: words said while it plays are recorded as `while-speaking`.
   The setting is "Say who you focused", on by default.

## What changes for a voice user

With `voice` on, these outcomes differ from today, whatever the prefix-recovery flag says. Nothing
else does.

- An utterance of the command's shape (below) focuses the named agent, or asks, or shows a notice,
  instead of today's outcome (ignored, `no-message`, or a message sent).
- With the caret in any editor, a phrase of the command's shape shows its live preview only up to
  the verb. When it sends a focus request, the window either moves or types the phrase as before;
  every other outcome types the phrase as before (reading 4).
- With "Say who you focused" on, a successful focus speaks one short line.
- Two new Voice settings appear: "Bring Mission Control forward" and "Say who you focused".

## Design

### The command

```text
utterance = [lead] verb [","] name [courtesy] [end]
lead      = up to four words, so the verb is within the first five words, with no relay word
            (tell, ask, said, let, ping, ...) in the verb's own phrase
verb      = "focus" | "focus on"
name      = the rest, at most four words, matched whole against the roster
courtesy  = [","] "please" | "thanks" | "thank you" | "now"
end       = sentence punctuation
```

- Matching ignores case and the punctuation at each word's edges. A comma after the verb is allowed
  ("Focus, Steve."). The words are counted as the address window counts them
  (`VOICE_ADDRESS_WINDOW_WORDS`, `SPOKEN_WORD`), and a relay word is read with its `relayedAt`.
- The lead words are dropped and kept as the entry's `prefix`, shown in Recently heard as
  "dropped: Um," or "dropped: We need to", as prefix recovery shows them.
- The name is the whole remainder. `matchSpokenName` (extracted from `routeOpening` in Phase 1,
  with no change to routing) returns the exact match, a sole running owner of a shared name, a
  sound-alike, a one-edit near miss, or nothing.
- If a roster name is spelled "focus", the utterance is not the command and routes to that agent
  as today, as a call sign spelled like the separator word still addresses its agent.
- The command is checked first in `VoiceRouter.route`, before `routeUtterance`. A focus command
  never reaches the address window, the model step, the inbox commands or the Push-to-talk
  recipient picker. A separated capture ("focus Steve, bagel, Luna, run the tests") is checked part
  by part, so the first part focuses and the second opens its usual card.
- Everything that is not the shape falls through to today's routing unchanged.

| Utterance | Prefix recovery off | Prefix recovery on |
| --- | --- | --- |
| focus Steve | Focus Steve | Focus Steve |
| Um, focus Steve. | Focus Steve, "Um," dropped | the same |
| Hey, focus on Steve, please. | Focus Steve | the same |
| okay so focus potato | Focus Potato | the same |
| Okay so um focus Steve | Focus Steve | the same |
| We need to focus Steve. | Focus Steve, "We need to" dropped | the same |
| one two three four five focus Steve (verb is the sixth word) | Ignored, as today | Ignored, as today |
| Tell Luna to focus Steve. (relay word) | Ignored, as today | Ignored, as today |
| We need to focus Steve on the build. | Ignored, as today | Sends "on the build." to Steve, as today |
| focus Steve, check the build | Ignored, as today | Sends "check the build" to Steve, as today |
| Steve, focus | Sends "focus" to Steve, as today | the same |
| folks Steve | As today | As today |
| focus Steven (Steve on the roster, no Stevie) | Focus Steve, by sound | the same |
| focus Luka (one letter from Luna, not a sound-alike) | Unsure card offering Luna | the same |
| focus Steven (Steve and Stevie running) | Unsure card offering both | the same |
| focus Orion (no such agent) | Notice: no agent answers to "Orion" | the same |
| Focus on it. (Always-on) | Recently heard row only ("it" is an everyday word) | the same |
| We should focus on testing. (Always-on) | Recently heard row only (reading 5) | the same |
| focus. | As today (no name) | As today |

### The request flow

The listener posts the final phrase as it does today. The router recognizes the command, resolves
the name against the roster it captured, chooses a dashboard window, and sends that window a
`voice_focus_session` event. The window claims the request, opens the conversation, focuses the
box, and completes the request with a result. The router then records Recently heard, publishes a
notice if one is due, and queues the spoken line if it is on. On the desktop, the window first asks
the shell to come forward when the operator's setting allows it.

```mermaid
flowchart LR
  L[Listener or text POST] --> U[POST /voice/utterances]
  U --> R[VoiceRouter: dictation check, focus command, roster]
  R -->|voice_focus_session| W[Dashboard window]
  W -->|desktop, setting on| S[Shell: bring forward]
  W -->|claim, complete| R
  W --> C[Conversation open, caret in box]
  R -->|spoken line, notice, Recently heard| O[Operator]
```

- The router never waits for the window inside the utterance request: like an inbox action, the
  request settles on its own timer, 5 seconds after the event, or 5 seconds after the claim.
- A window that disconnects before it completes leaves the request to its timer, which settles it
  as unconfirmed.
- One live focus request per window. A newer one replaces an older one in the same window; the older
  settles quietly with "Replaced by a later focus" in Recently heard. So the request map is bounded
  by the connected windows, and nothing still refers to a replaced request.
- A request that carries a dictated phrase follows the ownership rule in
  [The dictation exception](#the-dictation-exception) whenever it times out, is replaced or is
  refused, so its words reach the field.
- Requests live in memory only. A reconnecting window never replays one, a daemon restart drops
  them, and the reconnect snapshot carries none. Only the Recently heard row and its heard-log copy
  outlive the request.

### The dictation exception

Today both the live preview and the final phrase go into the field that holds the caret, so a
spoken "focus Luna" ends up as text in that field. With `voice` on:

```mermaid
flowchart TB
  P[Phrase spoken while a field holds the caret] --> Q{Verb within the first five words, and at most six words after it?}
  Q -->|no| D[Preview typed, as today]
  Q -->|yes| H[Preview stops at the verb]
  H --> F{Final phrase}
  F -->|not the command, or a command that sends no request| T[Whole phrase dictated, as today; any notice or card still shows]
  F -->|a command that sends a focus request| W[Window decides once it claims]
  W -->|can move| X[Preview removed; the named agent is focused]
  W -->|cannot move| K[Phrase typed into the field; notice says why]
```

- The hold reads only the words so far. Once the verb appears within the first five words, the
  preview stops updating while the words after it could still complete the grammar: a name of up
  to four words and a closing "please", "thanks", "thank you" or "now", so at most six words ("on"
  in "focus on" is part of the verb). A dictated phrase with "focus" near its start therefore shows
  its later words a pass late, or only at the final. That is the whole cost of the hold.
- The router holds a final phrase back from its field only when it sends a focus request for it:
  an exact or sound-alike match to a running agent, with the field's window to send to. Every other
  outcome of the command's shape (an unknown name, a hibernated or stopped agent, a "Focus which?"
  card) dictates the whole phrase into the field as today, and its notice or card still appears. A
  pick on that card later focuses the agent; the dictated words stay where they were typed.
- When the router sends a request, the `voice_focus_session` event carries the phrase's capture
  key and final text to the window that owns the field. The phrase then has exactly one owner at a
  time:
  - **Until the window's claim succeeds, the router owns it.** If the request is never claimed
    (it times out, is replaced by a newer request, or its window disconnects), the router dictates
    the phrase into the field itself, as it would have without the exception, and refuses any later
    claim of that request. A window that has gone took its field with it; the phrase is still in
    the Recently heard entry.
  - **Once the claim succeeds, the window owns it.** If it can move, it removes the phrase's live
    preview (the lead words it showed) and moves. If it cannot, it types the final phrase into the
    field as dictation would have, and reports why. A newer request arriving before this one
    completes waits until the window has settled this phrase, so a replaced request's words are
    typed back too.
  - Turning Voice off drops a request and its phrase, as it drops any capture still in flight.
- Words are never lost while the field and Voice are still there (reading 4).
- Removing a preview is a new `DictationEditor.retract(capture)`: it deletes that phrase's span and
  the space it added. A span the operator edited is already protected (`null`) and stays as edited.
- Any editor qualifies (D8): message boxes, search, settings fields and rename fields. Leaving a
  settings or rename field can commit or cancel its edit, as clicking away does. A field inside an
  open dialog keeps the words (reading 4).

### Choosing the window

In order: the window that owns the claimed field (the dictation exception), else the dashboard that
holds focus (`VoiceOpenCards.current`), else the dashboard focused most recently that is still
connected (`VoiceOpenCards` records each window's last focus time), else none. The floating pill
and tray popover are not dashboards. With none, the router publishes the "no dashboard" notice on
the confirmation surfaces.

### The dashboard step

In `src/web/lib/voice-focus.ts`, with the decision as a pure function, as `conversationReveal` is:

1. Claim the request. A refused claim (stale, already taken back by the router, or voice is off)
   stops here, and the window does nothing with its phrase.
2. If an overlay is open (`OverlayHost.anyOpen`), the result is `dialog-open`.
3. Find the session among the window's sessions, or the resident's open session. Missing:
   `unavailable`.
4. On the desktop, and only when the request's `activate` is true (the daemon sets it from
   "Bring Mission Control forward"), call `revealVoiceDashboard({ activate: true })`. The shell runs
   `app.focus({ steal: true })` on macOS, then `showWindow`. With the setting off nothing is raised.
5. `navigate({ page: "fleet" }, allowed => ...)`. Held by a leave dialog: `stayed`.
6. `openSessionOnFleet` for a session, `openResidentDetail` for a resident. Both drill the board in
   or select it in Console.
7. `requestComposerFocus(sessionId)` with a result callback. The taker reports `focused` only when
   `document.activeElement` is that session's box. A disabled box reports `box-unavailable` with the
   box's own reason: the `messageBlockReason` sentence, or "Waiting on a menu".
8. If the page is hidden or not focused (another app in front, or a browser tab behind others), the
   result is `background`.
9. If the request carried a dictated phrase: on `focused` or `background`, retract its preview; on
   any other result, type the final phrase into the field. A newer request for this window waits
   until this step has run.
10. Complete the request with the result.

### Outcomes and copy

Every outcome, what the operator sees or hears, and what Recently heard records. The rule is
`focus` unless stated. "Spoken" means the line plays only with "Say who you focused" on.

| Case | Shown or spoken | Recently heard |
| --- | --- | --- |
| Focused, view in front | No card. Spoken: one of the confirmation lines. | Outcome Control, detail "Focused Steve" |
| Focused by sound | The same | Matched "Steve, by sound" |
| Already in Steve's box | The same | The same |
| `background` | Notice: "Steve is ready in Mission Control. Switch to it to type." Spoken: "Ready for Steve. Switch to Mission Control to type." | Outcome Control, detail "Focused Steve in the background" |
| Name in doubt | Unsure card "Focus which?", one row per candidate with role and state; "Say the name again, or click a row. Nothing is sent." Cancel. | Rule `focus-unsure`, "Asked: Steve or Stevie" |
| Picked from that card | As Focused | Detail "picked" |
| Unknown name | Notice "Not focused. No agent answers to “Orion”." in Push-to-talk, and in Always-on per D10 and reading 5 | Outcome Not routed, the same detail |
| Hibernated | Notice "Steve is hibernated. Resume it in the Backlog, then say it again." | Outcome Not running |
| Stopped resident | Notice "“Sage” isn't running. Relaunch, then say it again." with Relaunch | Outcome Not running |
| Stopped or finished session | Notice "Steve isn't running. Nothing to focus." | Outcome Not running |
| No dashboard | Notice "Open the Mission Control dashboard, then say it again." | Outcome Failed |
| `dialog-open` | Notice "Close the open dialog, then say it again." | Outcome Failed |
| `stayed` | Notice "Mission Control stayed on this page. Say it again after you leave it." | Outcome Failed |
| `box-unavailable` | Notice "Steve's conversation is open. Its message box is unavailable: " and the reason | Outcome Failed |
| Unconfirmed (timeout) | Notice "Mission Control could not confirm Steve's message box opened." | Outcome Failed |
| Replaced | Nothing | Detail "Replaced by a later focus" |

- With the caret in a field, the rows that send no focus request (name in doubt, unknown name,
  hibernated, stopped) also type the phrase into the field as dictation does today. The rows that
  come back from the window follow its result (step 9), and an unconfirmed or replaced request
  follows the ownership rule in [The dictation exception](#the-dictation-exception).
- A focus has no cancel window and no chime. Notices are `state: "cancelled"` cards with the
  `focus-notice` reason and the sentence as `detail`, like the Push-to-talk "Not sent" notices; the
  unsure card is an ordinary unsure card with the `focus-unsure` reason. No card is published for a
  focus that succeeded in front.
- A spoken "cancel" after a focus has nothing of the focus to cancel. Outside an editor it acts on
  the newest pending action as today; with the caret in a field it is draft text (D9).
- Recently heard labels: `focus` reads "focus command", `focus-unsure` reads "focus: which agent?".

### The spoken confirmation

- Ten lines, each naming the agent by its spoken name (a reference name as said, without quotes):
  "You're talking to Steve.", "Focused on Steve.", "Switched to Steve.", "Now on Steve.",
  "Over to Steve.", "Here's Steve.", "Opened Steve's conversation.", "Ready for Steve.",
  "Talking with Steve now.", "Go ahead with Steve." One is chosen at random, never the one spoken
  last.
- No line starts with a roster name, the verb or a control word, so even an echo that slipped past
  the capture pause could not address an agent or start a focus.
- It plays in Mission Control's own voice (the one that asks routing questions) as a new speech
  purpose, `confirmation`, at interactive priority. It needs **Speak replies aloud** on, the
  `speech-output` capability, no mute and no call. A focus decided at a push-to-talk release plays
  after the release. A line that cannot play is skipped silently; the view has already moved.
- It pauses capture while it plays, as every spoken line does: words said during it are recorded
  as `while-speaking` and not dictated. The lines are three to five words, about a second.
- "Say who you focused" (`voice.focusSpoken`, default on) turns it off.

### Settings

Two Voice settings, both stored in `VoiceConfig`, so a config saved before this change reads them
at their defaults.

| Setting | Key and default | Where | Row text |
| --- | --- | --- | --- |
| Bring Mission Control forward | `voice.focusBringsForward`, off | Settings > Voice > Names & routing, beside Plan forms by voice | "When you say “focus” and a name while another app is in front, bring Mission Control forward with the cursor in that message box. Off: the conversation is prepared and a notice says to switch." |
| Say who you focused | `voice.focusSpoken`, on | Settings > Voice > Spoken replies, below Speak replies aloud | "After a voice focus, say one short line such as “You're talking to Steve.” in Mission Control's voice." |

Each is onboarded as `CONTRIBUTING.md` requires for a setting: a `settings-controls.ts` entry
(`voice-focus-bring-forward`, `voice-focus-spoken`), a `field("voice", ...)` in
`src/server/session-settings-specialized.ts` with read-write access, `"setting"` in
`src/shared/app-config-entries.ts`, the patch schema, the Settings row, and a row in
`docs/session-settings-inventory.md`.

### Cursor and drafts

- The caret lands at the end of the session's draft (`focusReply`). Nothing is cleared, replaced or
  sent. Drafts are per session (`readDraft(sessionId, "reply")`), so leaving Luna's box for
  Steve's keeps Luna's draft as it was.
- If the operator is typing in another field when the command lands, focus moves (D8) unless that
  field is in an open dialog. Keys typed after the move go into the focused box as typed keys always
  do.
- Dictation after a focus uses the existing editor path (`DictationEditor`), which inserts at the
  caret and writes the draft through the box's own change handler.

### Gating

- Gated by `voice` alone (D5). Every new route is behind the voice gate and returns 404 when it is
  off; turning `voice` off ends every live focus request, and a late claim gets 404.
- There is no switch for the command itself; the two settings change how it confirms and whether
  it brings the app forward.
- Unchanged by this plan, with `voice` on or off: the `matchSpokenName` and lead-word extraction
  changes no routing outside the command's shape (the existing routing tests pin it); "focus" joins
  neither `VOICE_CONTROL_WORDS` nor the reserved separator words (findings 5 and 6).

### Parity

| Surface | Behaviour |
| --- | --- |
| macOS listener (FluidAudio) | The router decides, so it works as is. Phase 2 adds the verb guard to the first-word correction. |
| Linux listener (sherpa-onnx) | The router decides. Sherpa has no first-word rewrite; it applies roster hotwords outside a field and none inside one. |
| Text route `POST /voice/utterances` | The same router path; the end-to-end specs drive it with `say()`. |
| Desktop shell | Focuses the box in its window. Brings the app forward over another app only with the setting on. |
| Browser dashboard | Focuses the box in its own tab. A tab behind others is prepared and the notice says to switch to it. |
| Always-on | The full shape. A separated capture is read part by part; a separator spelled "focus" splits first (finding 6). |
| Push-to-talk | The same shape, decided at key-up. A hold with an unknown name gets the notice instead of the "Who is this for?" picker. |
| Floating pill and tray popover | Show the notices and the unsure card; never targets of a focus. |

### Compatibility with the resend plan

The resend plan's mock-ups show a verb-first command ("send that to Luna"), a "resend command" rule,
`resend-*` notice reasons and an unknown name noticed only in Push-to-talk. The two commands use
different verbs ("send" is already a relay word), so neither can claim the other's utterance. They
share these files:

| Touchpoint | This plan | How the two avoid conflicts |
| --- | --- | --- |
| `src/shared/voice-routing.ts` | Extracts `matchSpokenName` from `routeOpening`, and exports the word counting and relay guard of the address window for the command's lead. | The first plan to merge extracts them; the second imports them. No behaviour change, pinned by the routing tests. |
| New `src/shared/voice-commands.ts` | A small registry of verb-first commands: `{ id, couldStart(words), parse(text, roster) }`, with "focus" its first entry. | The first to merge creates it; the second adds an entry. One call site in the router reads it. |
| `src/server/voice/router.ts` | One check at the top of `route`, one branch in `accept` for the dictation exception, the focus request map and its claim and complete. | Both read the registry from the same call site, so neither rewrites the other's branch. |
| `RecentlyHeard.tsx` `ruleLabels`, `VoiceCardView.tsx` reasons | Adds `focus`, `focus-unsure`, `focus-notice`. | Separate entries in each list; any conflict is adjacent lines. |
| `src/shared/voice.ts` `VoiceConfig` and `voice-speech.ts` purposes | Adds `focusBringsForward`, `focusSpoken` and the `confirmation` purpose. | Separate fields and union members. |
| `docs/voice.md` | A new section, "Focus a session by voice", after "Act on an inbox card by voice", and "Focus command measurements" after "Prefix recovery measurements". | Separate sections; no shared sentence is rewritten. |
| Recently heard rule names | `focus`, `focus-unsure`. | Distinct names, never renamed (finding 13). |
| Unknown-name feedback | Per D10 and reading 5. | If the resend plan keeps a different rule, the second plan to merge aligns the two in its own review. |

### Data, events and routes

- `ServerEvent` gains `voice_focus_session { windowId, requestId, sessionId, resident, activate,
  dictation? }`, where `activate` is the "Bring Mission Control forward" setting when the request
  was made and `dictation` is `{ capture, target, text }` for a phrase that escaped a field. It is handled
  in `src/web/useEventStream.ts` for the matching window only.
- `POST /api/voice/focus-requests/:id/claim` and `POST /api/voice/focus-requests/:id/complete
  { result }`, behind the voice gate. `result` is one of `focused`, `background`, `dialog-open`,
  `stayed`, `box-unavailable` (with `reason`) and `unavailable`. Request bodies parse through
  `parseBody` with a Zod schema. A claim of a request the router has already settled (timed out,
  replaced, or its phrase taken back) answers 409, as a stale inbox action does.
- `VoiceConfig` and its patch schema gain `focusBringsForward` (default false) and `focusSpoken`
  (default true). A stored config without them reads the defaults.
- `VoiceSpeechJob.purpose` gains `confirmation`.
- `VoiceCard.reason` gains `focus-unsure` and `focus-notice`. No new card state, outcome or
  `VoiceAddressedCommand`.
- The desktop preload's `revealVoiceDashboard` takes an optional `{ activate: boolean }`. Older
  callers send nothing and keep today's behaviour.
- No database change. The new config fields have defaults, so nothing stored before this change
  needs a migration.

## Mock-ups

The mock-ups are embedded in the HTML page of this plan and kept as files in
`docs/mockups/voice-focus-command/`, which is git-ignored and exists only in this planning worktree.
This plan is the specification: the Outcomes table, the spoken lines and the Settings table hold
every word they show.

1. The spoken confirmation lines and the background notice.
2. The unsure card: "Focus which?" with Steve and Stevie rows, their roles and states.
3. Notices: unknown name, hibernated, stopped resident with Relaunch, stopped session, no
   dashboard, an open dialog, a disabled box, unconfirmed.
4. The dashboard after "focus Luna": Console layout, Luna selected, the Conversation tab, and the
   caret at the end of the existing draft "half a thought".
5. Recently heard rows: a focus, a focus by sound with dropped words, an ask, and unknown names.
6. The two Settings rows.

## Phases

Two mergeable phases (D13). `phased-plan.md` and its phase files hold the steps.

**Phase 1: the focus command.** Owns F1 to F10, F11 except the macOS listener guard, F12, F13, F15,
and the text corpus for F14.

**Phase 2: listener guard and measurement.** Owns the macOS listener part of F11 and the audio
measurement for F14. Depends on Phase 1.

## Test plan

### Unit tests (`test/`)

- `test/voice-focus-command.test.ts`: the grammar against every row of the corpus, the five-word
  bound, the relay guard, the closing words, the four-word name bound, a roster name spelled
  "focus", `couldStart` for the preview hold (still holding after a four-word name and "thank
  you", released at the seventh word after the verb), and the unknown-name rule with reading 5.
- `test/voice-routing.test.ts`: `matchSpokenName` returns what `routeOpening` decided before, on the
  existing cases; the address window's outcomes are unchanged.
- `test/voice-router-focus.test.ts`: the router path with a fake dashboard: the request event, claim
  and complete, each result's notice and Recently heard entry, the 5-second timeouts, one request per
  window, a separated capture, a Push-to-talk hold, the unsure card and a spoken pick, the dictation
  exception for any field with the phrase carried to the window, the phrase dictated as today for
  every outcome that sends no request (unknown name, hibernated, stopped, "Focus which?"), the
  phrase dictated by the router when a request times out unclaimed, is replaced before its claim or
  loses its window, a refused claim after that, the model never called, voice off mid-request, and
  the spoken line queued only with its setting and speech available.
- `test/voice-focus-dashboard.test.ts`: the dashboard's pure decision for each layout, overlay,
  session state, setting and result, including typing the phrase back on a refusal, and a newer
  request waiting until the older one's phrase is settled.
- `test/voice-dictation-editor.test.ts` (or the existing dictation test): `retract` removes a span
  and its space, and leaves an edited span alone.
- `test/voice-focus-lines.test.ts`: ten lines, none starting with a roster name, the verb or a
  control word, never the same line twice in a row, each within the spoken-line budget.
- The settings tests `CONTRIBUTING.md` names: `test/session-settings-inventory.test.ts`,
  `test/typed-settings-owners.test.ts`, `test/mcp-settings.test.ts`, and the voice config tests for
  defaults on an old stored config.

### The labeled corpus (F14)

`test/fixtures/voice-focus-corpus.ts` holds labeled cases with the prefix-recovery roster
(`PREFIX_AUDIO_ROSTER`: Steve, Will, Willow, Luna, Atlas, Nova, Quinn, Rowan, Sage, Release Captain,
Carol and Max), plus Stevie and Potato for the sound-alike and the brief's example:

- commands: clean, after fillers and openers, after other lead words ("we need to", "let's"), with
  "please" and the closing words, with "focus on", multi-word names, reference names and a
  resident's profile name;
- names in doubt: sound-alikes, one-edit near misses, a shared name;
- unknown names of one and of several words, including everyday words ("Focus on it.");
- misheard verbs: "folks", "force", "focused", "Fokus", "fix";
- mentions and ambient speech: "We need to focus Steve on the build.", "focus Steve on the build",
  "focus Steve, check the build", "Steve, focus", "I can't focus.", "Focus group at three.",
  "Tell Luna to focus Steve.", "We should focus on testing.";
- noise-written words before the command: "Fish. focus Steve.", "The. Focus Steve.".

Each case is scored by what it did: focused which agent, asked, noticed, routed or nothing. The bar:
zero wrong agents and every clean command focused. A lead phrase that is ordinary speech and ends in
a roster name ("We need to focus Steve.") focuses by the operator's D2 decision; the corpus labels it
so and counts it separately. A false trigger moves the view and the caret, and the speech after it
is typed into a draft, never sent. A miss costs the operator one repeat. Both are reported by
category.

Phase 2 adds the audio run, built like the prefix-recovery measurement (`docs/voice.md`, "Prefix
recovery measurements"): the development set, and a holdout written after the rules are fixed with
no sentence repeated, spoken by macOS voices and the operator's own recordings when supplied
(`MISSION_FOCUS_COMMAND_HUMAN_WAV`), played through the release Swift listener in Always-on. It
writes labels, recognized text and scores, never audio, to `e2e/.artifacts/voice-focus-command/`,
and needs `MISSION_LONG_VOICE_MODELS`.

### End-to-end (`e2e/specs/voice-focus-command.spec.ts`)

The spec uses `runningAgent`, `say()`, `startSpeech()`, `submitDirectHold()` and `beSpeaker()` from
`e2e/fixtures/voice.ts` and `voice-cards.ts`, keeps every agent faked, and asserts which box holds
the caret with `toBeFocused()` on the box found by its placeholder or label.

1. Voice off: "focus Steve" changes nothing.
2. "Um, focus Steve." with no field focused: Steve's conversation is shown, his box is focused, no
   card appears, and Recently heard shows "focus command" with "dropped: Um,".
3. "We need to focus Luna.": Luna's box is focused and Recently heard shows the dropped words.
4. Draft kept: Luna's box holds "half a thought"; after "focus Luna" it is focused, holds the same
   text, and the caret is at its end.
5. Box to box: with Steve's box focused, the previews "focus" and "focus Luna" and the final
   "Focus Luna." never change Steve's draft, and Luna's box ends up focused.
6. Another field: with the fleet search holding "release", "focus Luna" focuses Luna's box and the
   search still reads "release".
7. A dialog: with the Dispatch dialog's prompt focused, "focus Luna" leaves the dialog open, the
   phrase in its prompt, and shows "Close the open dialog, then say it again."
8. Dictation after a focus: a following phrase lands in Luna's draft and no message is sent.
9. Mentions: "We need to focus Steve on the build." moves nothing; with prefix recovery on, it opens
   the ordinary card for Steve, as today.
10. Board layout: from the overview, the drill-in opens on the conversation with the box focused.
11. A resident: "focus Sage" opens the resident's detail with its box focused.
12. In doubt: "focus Steven" with Steve and Stevie running opens "Focus which?"; saying "Stevie"
    focuses Stevie and nothing is sent.
13. Notices: an unknown name in Push-to-talk and in Always-on per D10 and reading 5, a hibernated
    task, a stopped session, and a disabled box.
14. Push-to-talk: a direct hold "focus Steve" focuses at key-up.
15. Separator: "focus Steve bagel Luna, run the tests" focuses Steve and opens Luna's card.
16. Two dashboards: the one that holds focus is the one that moves.
17. Spoken line: with a speaker fixture, a focus queues one `confirmation` job whose text is one of
    the ten lines; with "Say who you focused" off, none.
18. Settings: both rows appear in Settings > Voice and are found by Settings search.
19. Words kept when nothing is sent: with the fleet search focused, "focus Orion" (no such agent)
    and "focus Steven" (Steve and Stevie running) each leave the whole phrase in the search, and the
    notice or the "Focus which?" card still appears.
20. A long name with a closing phrase: with Steve's box focused and "Release Captain" running, the
    previews of "focus Release Captain, thank you" never show any of it in Steve's draft, and the
    final focuses Release Captain.

### Desktop

`test/voice-focus-reveal-electron.test.ts`: the main window's `revealVoiceDashboard({ activate:
true })` calls `app.focus({ steal: true })` before `showWindow`, and another frame's call is
refused, as today. Manual checks on a signed build: with another app in front and "Bring Mission
Control forward" on, "focus Steve" brings Mission Control forward with the caret in Steve's box;
with it off, Mission Control stays behind and the notice appears on the floating pill.

## Docs updates

- `docs/voice.md`: "Focus a session by voice", with the grammar, the examples, the dictation
  exception, the outcomes, the spoken lines, the two settings and the Recently heard rules; one
  sentence in the opening section's dictation paragraph naming the exception; a note under the
  separator word that a separator spelled "focus" splits first; "Focus command measurements" in
  Phase 2.
- `docs/event-stream.md`: `voice_focus_session` in the Voice section.
- `docs/session-settings-inventory.md`: the two settings.

## Defaults adopted without a question

- A focus has no cancel window and no chime: it sends nothing.
- The command is never sent to a model.
- "focus" is not a control word for names and not a reserved separator word (findings 5 and 6).
- A roster name spelled "focus" routes as a name, not as the command.
- One live focus request per window; the newest wins.
- Focusing the box that already holds the caret focuses it again and speaks the line.
- Recently heard rule names: `focus` and `focus-unsure`.
