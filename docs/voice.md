# Voice addressing

Voice addressing lets the operator talk to an agent by name, with speech recognized on this
machine. Its **Voice addressing** flag (`voice`) is on by default, with its switch under
**Settings > Feature flags > Advanced**. Listening on Mac requires a downloaded speech model
and microphone access. If you set both up previously, listening may resume after upgrade in
your saved mode. Mute the microphone or switch Voice addressing off to stop listening.
[Model routing](#the-model-step) requires explicit opt-in.
See [Voice is on by default](feature-flags.md#voice-is-on-by-default). The plan is in [`docs/plans/voice-addressing-for-agents/`](plans/voice-addressing-for-agents/plan.md).

While listening, Voice types into the focused text field in the active dashboard. This works in
Dispatch, session messages, comments, search and other editable fields. The live microphone
updates the draft as you speak, including while you hold push-to-talk. Email and numeric
fields accept live updates using their native editing rules. Before routing unclaimed speech,
the daemon asks connected dashboards which field currently has focus. A confirmed editor can receive
dictation while a background dashboard is unresponsive. Routing to a session requires every connected
dashboard to confirm that no editor has focus. Dictation replaces selected
text at the caret. You can focus a field after you start speaking or switch fields mid-phrase.
The next update puts the phrase so far in the focused field. The previous field keeps its last
preview. The final transcript goes to the field focused at recognition. Each phrase replaces
its own preview, even when the next phrase has already started. If you correct a preview,
later recognition for that phrase preserves your edit, including after you return to the field.
Once a field has claimed
a phrase, leaving the field keeps that phrase out of session routing. Start a new phrase outside
an editor to address a session. Names and commands such as “cancel” are ordinary draft text while editing.
One exception is a [focus command](#focus-a-session-by-voice) such as “focus Steve” or
“switch to Steve”: it still moves the caret from inside any field, and its words are typed only
when it cannot move it. Saying [“Inbox”](#open-the-inbox-by-voice) opens the Inbox from a field
and leaves the draft alone.

The daemon accepts text captures from a token-authenticated listener. It resolves spoken names,
settles ambiguous sentences with a model, holds each message for the configured cancel window,
and queues it to the addressed agent. On supported Apple silicon Macs, FluidAudio captures and
recognizes speech locally. You can speak for up to a minute, then pause in Always-on or release
push-to-talk to review the complete message. The standalone sherpa-onnx listener recognizes recordings on macOS
and Linux. The corner confirmation card names the recipient and shows the spoken words.
Long transcripts scroll inside the card so you can still see the recipient and reach Cancel or Send now.
Tab to an overflowing transcript and use the arrow keys or End to read it. The countdown bar and
seconds count down together. On a slow connection, `≤` marks the longest time that could
remain. You can still try Cancel, and the daemon confirms whether it arrived in time.
When several cards share the corner, open cancel windows stay nearest the corner, ahead of delivery results.
Click Cancel, say “cancel”, or click Send now. If the daemon is slow to answer, the card offers a retry while the original request can still reach it. A split offers
“Send both now” when both messages are waiting. With a mention or an already-issued stop,
the send button names the agent who will receive the remaining message. With the cancel
window off, delivery begins immediately. Sent and queued cards show the open question count. A queued receipt names the recipient. It mentions a current turn when the session is working and unpaused.
Countdowns use the time remaining on the daemon, including when a LAN dashboard’s clock differs.
When the dashboard reconnects, it recovers missed delivery outcomes from the daemon’s latest 50 receipts. A freshly opened dashboard starts with active cards. Clearing Recently heard, disabling Voice or restarting the daemon clears the receipt history.
A dashboard disconnected during a history clear can still recover deliveries that settle afterward on the same daemon.
With Sound enabled, the pending chime plays only while the card still offers Cancel.
A successful addressed stop displays “Stop sent to” and the recipient’s name. During the cancel window, an unfocused
dashboard repeats the spoken words in a desktop notification if notifications are enabled
in Mission Control, notification permission is granted, and the platform supports desktop
notifications. If you switch away while the card is counting down, the notification identifies the pending
message or answer. The card shows the live countdown. If you return before the desktop shows it, switching away
again can still show it before the deadline. A split card shows an immediate stop’s result as soon as it arrives. The
desktop notification identifies that stop separately and expires with the waiting
delivery. Its Cancel remaining and Send remaining now buttons control that delivery.
If a desktop action fails, the dashboard card names the unconfirmed action and shows
the reason. Its controls remain available for a retry while the cancel window is open.
The desktop measures the remaining interval on its own monotonic clock. Reloading or
closing the dashboard dismisses the native notice for that page.
The browser closes its notification at the cancel deadline even if its connection to the daemon drops.
If the clock estimate is uncertain, the card and notification allow at most one configured
cancel window from the first time the dashboard receives that pending delivery.
At the deadline the card removes its delivery controls. If the outcome has yet to arrive,
it shows “Awaiting delivery confirmation”.

A settled card stays visible while one of its controls has focus or its action is in
progress, including when the dashboard reconnects to the daemon. Once both end, the card
gives you another eight seconds to read the result or retry.
When a queued message changes to Sent, its reading interval starts again before the card fades.
Click anywhere on a card that only reports a status to dismiss it at once, on the dashboard, the pill or the tray popover.
That is every settled card with no action of its own: **Sent to**, **Queued**, **Cancelled** (including one that names
where a resend took its words, “Resent to Luna”), **Failed to send**, an unavailable recipient, a submitted voice answer
or inbox action, and every notice that leads with a sentence, such as “Not sent. No recipients are running.”, the other
push-to-talk **Not sent** notices, the resend, plan-form and focus notices and a capture that ran too long.
A card for a recipient that took nothing (“Nova has finished”, “Sidekick isn't running”) also dismisses on a click.
Its **Relaunch** or **Start a follow-up task** button is only an offer: pressing it runs that action without
dismissing the card first. The card closes as soon as the relaunch is accepted or the follow-up draft opens. A relaunch
that is refused keeps the card with its reason, so you can retry. A card for a stopped resident also clears itself
once that resident is running again, however it was started.
A notice that shows a hold's words keeps them selectable: drag across them to copy, and the drag does not dismiss the card.
The words also stay in Recently heard after the card closes. A **Recently heard** link on a notice opens it, not the dismissal.
Each of these cards is also one **Dismiss** button that Tab reaches, as does
**⌘⌥V** (**View > Focus Voice Confirmation**) on a floating card; press Return or Space.
Only that card closes: the cards around it close the gap and keep their own countdowns and
reading intervals. Cards that still need you do not dismiss on click: those counting down or sending, working out
or choosing a recipient (**Who is this for?**), held (**Open question**, **Cancel message**) or stopping. Every settled card also leaves on its own after its reading interval.
If a blocking question opens while the message is still queued, the dashboard shows a Held
card with **Open question** and **Cancel message**, even if the Queued card has already faded.
If you remove the task’s call sign, its held turn remains recallable after a daemon restart or after you switch Voice off and back on.
The restored card uses the session’s display name. **Open question** opens the question named on the card, even when the session has several pending requests.
Each Held card shows the spoken words its **Cancel message** button recalls and names
a question that still blocks delivery. A plan already filed for a later answer
can remain open while the agent receives the message.
If the daemon takes more than two seconds to confirm a held message’s recall, the card
shows that recall is unconfirmed and lets you retry or open the blocking question.
Each follow-up opens a fresh draft on the finished task’s repository. The regular Dispatch
draft stays available when the follow-up closes. If you leave the follow-up through a setup
or launch repair link, reopening Dispatch restores its instructions and attachments.

In **Settings > Voice > Listening**, choose **End-of-speech delay** to set how long the listener
waits for more speech. The default is 2 seconds. Speaking again before the delay elapses keeps
the words in the same utterance. Changes take effect while listening and persist after restart.
**Listening mode** defaults to **Always-on**. Choose **Push-to-talk** to keep the
microphone closed between holds. Hold the configured desktop hotkey to speak and
release it to finish the utterance, including during calls. Release is the only normal way
a hold's message ends: a pause while the key is down does not split it, so the words before and
after the pause stay together, in order, and nothing reaches Recently heard, a confirmation card
or a session until key-up. Each hold is a new message, routed on its own words, so two holds can
address two agents. The safeguards below still end a hold without sending it. A missing shortcut
or disconnected desktop keeps capture off. A missing key-up discards the hold
after 330 seconds with configurable macOS capture, or 120 seconds with an older peer.
The daemon publishes the watchdog duration in milliseconds to the desktop shell and includes
it in the listener’s local hold grant. Older grants without a duration use 120 seconds.
An input gap or capture overflow also discards the whole hold. Tap-to-mute, manual mute, call auto-mute, the automatic
end-of-speech delay and the separator word apply to Always-on. Switching back restores their saved values.
A saved **Auto-mute on calls** never withholds or ends a Push-to-talk hold, on the desktop or in the
daemon: another app using the microphone does not stop the hotkey from capturing.
While the key is down the indicator reads **Listening while held** only when the daemon authorizes
capture for that hold. Otherwise it reads **Not listening** with the reason, and the hold ends in a
**Not sent** row in Recently heard (see [A hold that captured nothing](#a-hold-that-captured-nothing)).

In Always-on, a **Separator word** (`separatorWord`, default **bagel**) ends one message and
starts the next without a pause. “Steve, check the build, bagel, Carol, give me a report on the
status of some project” sends “check the build” to Steve and “give me a report on the status of
some project” to Carol. Each message gets its own Recently heard entry, routing, confirmation
card and Cancel, and neither contains the separator. Set the word in **Settings > Voice > Listening**
beside End-of-speech delay. It persists with the other Voice settings. Use one word of letters,
numbers, apostrophes or hyphens. “Cancel”, “stop”, “reply”, “submit” and the one-word verbs of
the [resend command](#resending-a-lost-message) (“send”, “resend”, “re-send”, “forward” and
“pass”) are refused because they are already voice commands. A separator saved as one of the
resend verbs before they were reserved reads back as “bagel”. Clear the field to restore “bagel”, or press Escape to abandon an edit.
Only the standalone word separates, in any letter case and with attached sentence marks such as
“Bagel.”, so “bagels” and “bagel’s” stay ordinary words. A quoted “"bagel"” is also ordinary text.
Separators at either end or next to each other leave no empty message. A capture of only the
word sends nothing and appears in Recently heard as “separator word only”. A spoken “cancel”
after the separator cancels the message just before it, never an older pending one. If the part
before it opened no message, as in “Steve, check the build, bagel, then report status, bagel,
cancel”, Recently heard records “nothing to cancel” and Steve's message stays pending. If the word is also a call sign, a
capture that starts with it addresses that agent, and the word still separates everywhere else.
“focus”, “switch” and “swap” are not reserved words: a separator spelled like one of them splits
first, so a [focus command](#focus-a-session-by-voice) with that verb cannot be said in Always-on
until the separator is changed.

The daemon applies the separator to the final transcript, so it works with every listener
backend and the live transcript and dictation previews show what was said, separator included.
While a text field has focus, the word is ordinary draft text, like names and “cancel”. In
Push-to-talk, and during a held key in a call, the separator is ordinary speech: “Steve, check the
build, bagel, then run the tests” in one hold sends all of it, “bagel” included, to Steve. Key
release ends the utterance and the next hold starts another.

The separate **Cancel window** starts after routing.
While a delivery countdown is open, automatic capture uses a half-second pause so a spoken
“cancel” can reach the router before delivery. The selected delay resumes when the last countdown closes.
If a protocol 4.0 helper is still running during an upgrade, restart it with the updated listener
to use live delay changes.

Settings > Voice > On screen > Confirmation card previews the corner toast, floating pill and tray popover.
The bottom-right corner toast is the default. On macOS, the floating pill appears under the menu bar on the
display with the pointer, including while the dashboard is minimized. A floating card appears without taking
keyboard focus. From another app, use **⌘Tab** to switch to Mission Control. Press **⌘⌥V** or
choose **View > Focus Voice Confirmation** to focus Cancel on a pending message. Use Tab or
Shift-Tab to reach Send now. The tray popover hangs beneath the
Mission Control icon. Click Cancel or say “cancel” before time runs out. The countdown itself
also accepts a click to send immediately. Browsers and shells without floating windows show
the corner toast. Right-click the tray icon and choose **Recently Heard** for compact history.
History takes the place of the tray card while its countdown continues. Press Escape to return
to the card if it is still active. On a desktop with tray history and no floating-card support,
Recently Heard opens from the tray while the confirmation stays in the dashboard toast.
Closing a floating window leaves its card in the toast. The next confirmation or tray history
request can open the window again. Switching placement keeps the selected message and any action in progress.
An unsure card opens the same history from **Recently heard**, or the Voice settings table in a browser. If a save times out, select the placement you want to keep. You can select the checked placement again. A delayed request
cannot replace the newer saved choice, even when that save reaffirms the current placement.
If the daemon saved the first choice but its reply was lost, choosing again uses the confirmed revision to finish the new save.
Opening either reserved route (`#/voice/pill` or `#/voice/popover`) shows
cards regardless of the saved preference. Each
route gives an open cancel window priority over a newer outcome. When the displayed
countdown expires, it switches to another open window even if the event stream is disconnected.
With no countdown open or message selected, an address awaiting a recipient choice appears
ahead of delivery results, including messages held behind a question.
The floating pill shows every open countdown at once, one pill per message, oldest at the
top and newer ones beneath. Each pill keeps its recipient, its own countdown, Send now and
Cancel. “Say cancel to stop” appears once, under the newest pill, because a spoken “cancel”
acts on the newest message. When a message is sent, cancelled or reaches its deadline, its
pill leaves the stack and the pills below move up without restarting their countdowns. Once
no countdown is open, the pill returns to showing one card at a time.
When several messages remain on the tray popover, or on the pill after its countdowns close,
the Voice message selector lets you revisit their cards,
including individual turns held for the same agent. A new countdown takes priority even
when you selected another pending delivery. While its countdown is open, the pill you last acted on is
the one the popover shows when you switch placement. A stop receipt updates its own card and keeps
the current countdown selected. When the new window closes, the surface returns to your
selection if its card is still available and eligible.
If a countdown interrupts a relaunch, the standalone card keeps the result for up to one minute
while hidden. Returning to the card starts a fresh eight-second reading interval. Switching
between the dashboard and either standalone route preserves the relaunch progress and feedback.
Retrying uses the same launch request.

Setup also reports microphone permission and downloads and verifies the speech model.

With the flag off, gated voice endpoints on the server return HTTP 404 and the reconnect
snapshot omits the `voice` field. The dashboard redirects both `#/voice/pill` and
`#/voice/popover` to Fleet (`#/fleet`), including when the flag is turned off while either
view is open. It also hides the Voice settings category, the Voice setup family, and the
Call sign and Reference name fields. Saved names become available again when the flag is on.

### Independent voice surface placement (preview)

Enable **Independent voice surface placement** (`voice-surface-placement`, an
[opt-in preview](feature-flags.md#opt-in-flags) requiring **Voice addressing**) in
**Settings > Feature flags** to place three Voice UI surface groups independently under
**Settings > Voice > On screen > Voice surfaces placement**:

- **Send countdown & receipts** (`ui.voice.placements.countdown`): active send timers plus
  **Sent**, **Queued**, and user-**Cancelled** receipts settling in place.
- **Errors & small notices** (`ui.voice.placements.notices`): delivery errors, small status
  notices, stopped-agent offers (**Relaunch** / **Start a follow-up task**), and standalone
  mute-toggle failure alerts.
- **Recipient picker & larger cards** (`ui.voice.placements.picker`): ambiguous recipient prompts
  (**Who is this for?**, **Focus which?**, **Which question?**), resolving states, and
  blocking-question **Held** cards.

Each group accepts any of six positions: **Top left**, **Top center**, **Top right**,
**Bottom left**, **Bottom right**, or **Tray popover**. Existing saved `ui.voice.confirmation`
preferences migrate uniformly across all three groups on upgrade, and new installs default to
**Bottom right**. Turning `voice-surface-placement` off returns Settings and rendering to the
single **Confirmation card** (`ui.voice.confirmation`) setting while preserving saved independent
placements for when the flag is turned back on. The Settings preview map shows effective desktop or
browser positions alongside live ghost landmarks and reverts with a keyboard-accessible **Retry** /
**Dismiss** alert if a save fails.

- **Floating vs. in-window scope & browser fallbacks**: On macOS desktop with floating windows,
  **Top center** floats in the pill window and **Tray popover** hangs beneath the menu bar icon;
  the four corner positions stay inside the Mission Control window. In browsers and non-floating
  desktop shells, **Top center** renders inside the window below the top bar and **Tray popover**
  falls back to **Top right** below **Speaker overlay** while preserving the saved preference.
- **Compact Top-center notices & standalone mute-failure alerts**: Short settled errors, small
  notices, and mute-toggle failure alerts render as compact bars at **Top center** alongside
  stacked pending countdowns; notices with preserved spoken words, post-outcome offers, or
  multi-part details expand to full cards. A mute-toggle failure activates the configured
  **Errors & small notices** surface even when no other Voice cards are open, while transient
  "Muting voice..." status stays non-dismissible.
- **Silent away notifications for corner pickers**: Corner-placed **Who is this for?** and
  **Held** cards stay inside the Mission Control window without stealing focus. On macOS desktop,
  when Mission Control is unfocused and desktop notifications are enabled and granted, a silent
  click-to-reveal notification alerts you once while the card stays anchored in a corner while
  unfocused, stays intact across viewport consolidation/restoration, and dismisses when the card
  resolves, moves to a floating surface, Mission Control regains focus, or notifications are
  turned off. Existing **Ask aloud**
  (`whenUnsure: "ask"`) spoken prompts keep working regardless of corner placement, focus, or
  notification permission.
- **Collision clearance, operation preservation & cross-window `⌘⌥V` focus**: In-window stacks
  clear fixed chrome, **Speaker overlay**, **Status line**, the **Floating mic button**, and lift
  **Live transcript** above overlapping bottom stacks, collapsing into scrollable compact lanes on
  constrained viewports and preserving in-flight card actions (`busy`, feedback, and `Relaunch`
  idempotency) across host moves. In desktop shells, **⌘⌥V** (**View > Focus Voice Confirmation**)
  focuses the highest-priority active voice card across floating and in-window surfaces. See the
  [voice surface placement plan](plans/voice-surface-placement/plan.md) and
  [Phase 3 runtime positioning, collisions, and Electron](plans/voice-surface-placement/phase-3-runtime-positioning-collisions-and-electron.md)
  for the exact collision thresholds, compact-lane ordering, and `⌘⌥V` priority rules.

## Voice form fill (preview)

Enable **Voice addressing** and **Voice form fill** in Settings > Feature flags.
In the foreground dashboard, outside a text field, say “Dispatch fix login in demo repo,
kind bugfix, label it auth”. Always-on and push-to-talk both work. The keyword opens the
ordinary single-task draft locally. See [Filling Dispatch by voice](dispatch-and-backlog.md#filling-dispatch-by-voice)
for how to set and correct the task's model and effort.
Once it opens, continue speaking through the form's autofocus. A listener without activity
reports shows **Final speech only** and fills after each completed phrase.

On a pause, Voice sends the form conversation, eligible field values and current choices
(including repository paths and the draft's model and effort) to a capable provider. Fixed choices can use the Voice
decision provider. Free text uses a signed-in subscription runner. Automatic can try
both decision APIs, a named API stays exclusive among APIs, and Off skips those APIs.
When [Work streams](work-streams.md) is enabled, Dispatch also accepts spoken work stream
selection. The form snapshot includes only the currently selected work stream label (`Default` or
the chosen stream name) and never the catalogue of work stream names; Mission Control resolves the
verbatim spoken span locally across all open and archived stream pages, handling explicit spoken
Default locally before pagination, refusing exact archived-name matches before partial open-stream
matching, showing an in-modal candidate roster when ambiguous, and leaving the draft unchanged with
a warning when a name is archived, unknown, or cannot be loaded.
A model tag identifies the last accepted response. If a provider fails, Voice tries the
next eligible provider. If none can answer or the conversation reaches its limit,
finish manually. Attachments, dependency details and advanced settings stay out of the
request. Speech and draft exchanges live in memory for this form only.

A focused editor still receives ordinary dictation before activation. Voice practice,
Inbox and focus commands keep their own routing.

### Sending Dispatch by voice

Once the draft is ready, say “send it” or “submit” on its own to use the enabled primary
button, **Dispatch now** or **Schedule after dependencies**. You can also say the primary
button's full label on its own. Say “Add to backlog” on its own when that button is enabled.
A command waits for the last phrase to finish and applies its changes before sending. You
can also submit with the ordinary buttons or keyboard shortcut.

### Filling an Inbox answer

Outside an editor, say “Inbox” and continue with your answer. Voice uses the question or
plan you picked, or the only eligible one. When several are available, choose a numbered
form by mouse, keyboard or a separate “Choose form two”. Your words stay local until you
choose. Automatic highlighting never chooses between forms. Inside an editor, “Inbox”
on its own still opens Inbox and surrounding dictation stays text.

The selected questions, options and draft fields can go to the provider. Try “option B”,
“select A and C” on a checkbox question, or “first one A and C, second one B” on a plan for
local shortcuts. You can dictate Other and plan
notes, edit by hand and review highlighted choices. **Plan forms by voice** must be on
for plans. Switching rows, snoozing, closing or losing focus ends the voice session.
The next question needs a new “Inbox”. A desktop confirmation still requires the desktop.

Say “send it” or “submit” separately. Confident inferred sends use the same two-second
countdown for questions, permissions and final approvals. See the managed plans guide for
[standing approval of future bundles](managed-plans.md#exact-handoff-and-local-publication).

### Navigating by voice

With **Voice form fill** enabled, say “Settings format messages” outside an editor.
Settings opens immediately. After the phrase finishes, the control scrolls into view
and flashes. Say it again to repeat the jump. You can also say “Settings” alone and
give the name, category and name, or search keywords in the next phrase.

Voice searches the same index of visible settings as the command palette.
A unique match stays local. If several controls match, use the numbered category and
control buttons with the pointer or keyboard, or say “Choose setting two”. Moving
focus alone leaves the choice open. A broad search asks for more detail. If nothing
matches, try another name or use the sidebar or search. Say “stop” or use **Stop lookup**
to end the lookup. Say “cancel” to return to the fleet.
Changing pages or focusing an editor also ends the lookup.

For a description that needs interpretation, the provider can receive the spoken
lookup and up to twelve matching visible control IDs and names with their categories.
It gets no setting values, credentials or switch bindings. The model tag identifies
the response. An uncertain answer leaves the choice to you. Navigation cannot toggle
a switch, edit a setting or submit a form.

When [your track is available](achievements.md#page-and-settings), say “Achievements”
on its own outside an editor to open it. Both bare commands run locally and leave
achievement tracking unchanged.

### Stopping or correcting a submission

“Dispatch fix login in demo repo, kind bugfix, and send it” can start a countdown when the
draft is ready and Voice is highly confident you want to send it. Both Dispatch and Inbox display the
action and give you two seconds once **Stop voice submission** is visible. If the
button goes out of view during the countdown, Voice stops the send and keeps the draft open.
Say “stop”, “cancel”, “wait”, “hold on” or “don't send”, or choose **Stop voice submission**.
Stop also works while Voice is preparing the submission, until the daemon begins the write.
If Voice cannot confirm Stop, the form shows a warning while waiting for the response.
A “cancel” spoken during a pending
send keeps the draft open even if recognition finishes after the send was stopped or refused.
A fresh idle “cancel” closes the form and preserves the draft. A valid spoken correction
restarts a running countdown. During preparation, it keeps the corrected draft open for
a fresh send. Manual changes require a fresh instruction.

An inferred send needs a listener that can confirm it reported all speech starts before
the deadline. Voice waits for any earlier speech to finish, even after the countdown
reaches zero. Always-on supports this check with a compatible listener. Push-to-talk
supports explicit commands after verified key-up. If Voice cannot confirm coverage,
resolve a correction, or use the chosen action, review the draft and send it explicitly.
Closing Dispatch or Inbox, changing windows, disconnecting, muting or disabling either preview ends
voice filling and cancels any pending countdown.

### Registering a voice form

Declare a unique ID, whole-word keywords, eligible field metadata and action IDs in
`src/shared/voice-form-targets.ts`. The default action ID drives “send it”, “submit” and inferred
submission. Register action labels that should be recognized before the first snapshot.
Offer the target from its existing dashboard owner
only while eligible. Bind `useVoiceFormAdapter` to the mounted instance with live choices,
updates through its validators, disclosure of affected fields and current button states.
Targets with actions provide their normal submit handler. It performs preparation before
requesting a revocable claim. Register target-specific operation and claim binding validators
with the form. Dispatch requires a digest of the validated task body at claim admission.
The native task route matches the digest and operation before starting its checks. It
consumes the claim once, immediately before creating the task. The claim also binds the
target, action and live draft revision. A confirmed refusal releases the matching claim
so the operator can retry. The daemon acknowledges the
visible Stop control with the deadline used to display the countdown. Any additional
authorizations belong to the target's existing submission path.
For read-only navigation, register a target with empty fields and actions, no default
action and a navigation kind. Offer it with `offerNavigation` only while its existing
route is available. A `page` handles the bare command locally. For a `lookup`, register
a `VoiceLookup` under the target ID in the daemon. It owns choice and close commands,
the bounded enum of visible metadata and the provider result. Have the dashboard
require explicit selection for ambiguous or uncertain matches and recheck visibility
before using the existing jump handler. Give a new destination its own tests and
visibility checks before registering it.

The daemon uses one capture subscriber and one foreground owner. A window receives
a single-use reference over SSE and exchanges its projection and acknowledged edits via
`POST /api/voice/forms`. Keep data out of snapshots, the Line and event payloads.
Teardown releases the binding without clearing the draft.

## Listening from the desktop app

With the [background service](background-service.md) installed, open the desktop app for the microphone, hotkey and speech output. The service stays running when you open or quit the app. The app-owned daemon receives the shell verifier through its private Electron parent port. A launchd daemon instead accepts the public key on a private Unix socket after checking the macOS peer identity, executable, signature and launch mode. It pins the key for its lifetime. The HTTP token alone cannot grant supervisor authority.

In an isolated reproduction, both launchd jobs survived a restart with Headless Mode off. The old service daemon lacked the desktop verifier. Dropping a listener start response in the fixture left a shell slot without a PID and a pending signed exit. The original interruption is unknown. The service rejected the exit with HTTP 403, so Electron could not start a replacement listener and logged `pid=none` every five seconds. Push-to-talk had no listener to receive the key press. After `POST /api/service/uninstall` removed both jobs, the app took ownership, verified and cleared that same signed exit, and returned to `waiting-for-key`.

If the listener is unavailable while the microphone, shortcut and model are ready, check Settings > Setup > Background service. Restart the service or turn it off and wait for the app to reconnect. The listener must verify any outstanding signed exit before it can start again. Leave the recovery records in place. A failed verification is logged in daemon.log.

Voice addressing and its spoken-reply flags are on by default. In Setup, download the speech
model and choose **Ask macOS** to grant the microphone. The app also asks automatically when
the verified model and listener are available. If the request fails while permission is still
undetermined, the app retries with backoff. After a denial, **Open System Settings** opens
the microphone privacy pane. Allow Mission Control, then choose **Check again**. The desktop
app reads the current macOS permission and reports it to the daemon before Setup refreshes.

On macOS, the daemon publishes its voice port and public TLS certificate in its state directory
when Voice is enabled. The shell and its listener verify that certificate on their voice
connections. Losing the connection pauses capture. The shell reconnects if the initial snapshot
takes over 30 seconds, or if an established stream delivers neither events nor pings for 45 seconds.
After losing an enabled connection, the tray shows the struck microphone and **Voice: reconnecting**.
The shell reads the current daemon identity again before resuming from a fresh snapshot.
Turning Voice off restores the usual tray.

You can minimize the window while speaking. The menu-bar microphone means listening, and a
struck microphone means muted or unavailable. Right-click for the status and existing app
commands. Left-click to mute or unmute. While a change awaits confirmation, further clicks
are ignored. If confirmation fails, the menu opens with the last reported status and the action
to retry. The handset and microphone with waves represent the
call and push-to-talk modes when the daemon reports them. The need-you count stays beside the
icon in every mode. In `daemon.log`, the desktop app records the model revision at launch,
the child PID and exit status or signal at close, and the attempt number and delay for each
retry. A failed launch includes the OS error code. The first failed shell report in an
outage records its HTTP status when available.

## Running the listener on a development Mac

Build the helper with `npm run build:voice-listener`. Start the daemon, enable the four previews, download
the model in Setup and unmute Voice. From a terminal with microphone access, run
`npm run voice:listener`. Speak a running resident's reference name followed by “check the
build”. After the cancel window, look for “check the build” in the resident's conversation
and the routing outcome at `GET /api/voice/heard`. Muting stops the audio engine and
releases its microphone. If this was the only capture, the macOS orange dot goes out.

Any launcher can run `dist/native/voice-listener` directly with these three variables.

| Variable | Value |
| --- | --- |
| `MISSION_VOICE_DAEMON_URL` | The daemon's loopback HTTP origin for standalone development |
| `MISSION_VOICE_TOKEN_FILE` | Path to its token, sent as `x-harness-token` |
| `MISSION_VOICE_MODEL_DIR` | The model revision directory containing the two model repositories |

The desktop shell supplies an HTTPS origin and its pinned DER certificate in
`MISSION_VOICE_DAEMON_CERT` (base64). The managed listener requires both for its requests.

The development launcher reads the effective backend, model manifest and verified directory from
the running daemon. With the daemon set to `auto`, `--backend` can use either installed model.
If the daemon selects a specific backend, the launcher reports a conflicting override before
starting a helper. Change the daemon selection through `PUT /api/voice/config` or its
`MISSION_VOICE_BACKEND` environment, then verify the model in Voice Setup.
When macOS reports `not-determined` at startup, the helper
prints a terminal diagnostic, includes the reading in its hello and keeps the microphone
closed. Run the development command from a terminal app that already has microphone access.
An explicit denial is sent in the hello and exits with status 2. The first-time consent
prompt belongs to the desktop launcher in [phase 10](plans/voice-addressing-for-agents/phase-10-shell-and-tray.md).

On startup and every ten seconds, the helper posts to `/voice/listener/hello` with a 15-second
timeout regardless of whether a local push-to-talk hold is armed. Transient startup and heartbeat errors
(timeouts, connection drops, HTTP 408/429/5xx) retry with bounded exponential backoff instead of
exiting on a single stall; while audio playback is active, a terminal heartbeat exit is deferred
for up to 30 seconds before exiting. Non-retryable rejections (HTTP 401, 404, 409, or denied microphone access)
still exit promptly. Transient `POST /voice/listener/speech` boundary failures also retry with
bounded backoff before logging `"Voice listener could not report a speech boundary."`. The Swift
helper advertises version 4.3 when it has the desktop's private hold pipe and 4.2 otherwise, and
sets `boostsVocabulary` to receive [custom words](#custom-words-preview). The Linux listener sends the
daemon's own version, 4.4, with the same capability. The response carries the daemon's protocol version. With 4.2 on both sides, FluidAudio
can capture a minute and report overflow. Updated helpers also advertise `configurableCapture`.
A supporting daemon sends `captureSeconds` in their directives. Its absence keeps the original
negotiated limit. Changing the setting replaces the capture grant. Against a 4.0 or 4.1 daemon, the helper keeps
the 30-second total buffer limit, including closing silence, and settles a dropped
phrase with the legacy `finish` report.
Version 4 requires both monotonic capture bounds for released holds. Earlier protocols receive HTTP 409 at hello.
Standalone listeners generate a UUID per process. The desktop supervisor generates its own
UUID and passes it to each managed helper after the previous child exits. This lets its
replacement resume capture immediately after the daemon event stream reconnects.
Send the UUID in `x-voice-listener-id` on each hello, directive poll and utterance POST,
alongside the daemon token. The first compatible hello claims the listener lease.
While its microphone permission is granted, a listener with a different UUID
receives HTTP 409 `listener_in_use` and exits before
opening the microphone. A new process can normally claim capture 30 seconds after the owner's last
hello. A served Direct push-to-talk grant keeps its owner across that lapse while the daemon
can verify the same supervised launch or watched capture process. A new owner receives a fresh
revision even when settings are identical. The daemon checks
ownership again when a held poll completes and before routing each utterance.
A helper with undetermined, restricted or unknown permission can report its status to Setup
and poll with capture off. A granted listener can replace it immediately. The replacement
receives a fresh revision and the previous listener's next poll or heartbeat receives HTTP 409.
A helper reporting an explicit microphone denial releases capture immediately and exits
with status 2. Setup retains the permission reading, and a newly authorized helper can
start immediately.
Selecting a different backend releases the previous owner's lease and wakes its held poll.
Only the selected backend can acquire or renew the lease. A hello from another backend
receives HTTP 409 `backend_not_selected`. In `auto`, either backend can acquire a free lease.

Every utterance POST also requires a capture revision. Older protocol majors
receive HTTP 409 `unsupported_protocol` at hello. The helper sends one hello
at a time, so a loading heartbeat completes before it announces CoreML readiness.
The hello lists inputs by stable UID and reports built-in and Bluetooth transport. It
omits empty or oversized UIDs and limits display names to 256 UTF-16 code units.
The built-in selection falls back
to the system input when no built-in input exists. An unavailable explicit UID stops the
listener. The optional `primingAvailable` boolean reports whether the local CTC model loaded.
With only the TDT repository present, transcription continues with priming off.

Fetch `GET /voice/listener/directive` with both `x-harness-token` and `x-voice-listener-id`
on every poll. Use the same listener UUID that the daemon accepted at hello. The first poll returns
`{ capture, roster, inputDevice, endOfSpeechMs, pauseMs, revision }`. The roster is an array of spoken names.
After applying the directive, pass the opaque revision back as `?revision=...` to wait for a change or receive the current
directive after 25 seconds. A heartbeat with identical capture settings leaves the poll open.
Automatic capture directives also include a `captureRevision` that stays valid across
silence delay edits. Both listeners send that revision with automatic utterances. A 4.1 hello
advertises that the listener can update the open capture in place. A 4.0 listener keeps its
original directive throughout a capture, including when a countdown opens or expires, so its
microphone keeps the buffered phrase. A listener can also submit a previously issued poll
revision from the same automatic capture grant. Muting or changing the input or roster revokes
all revisions of that grant. A push-to-talk hold is not bound to the roster this way: see
[A hold that captured nothing](#a-hold-that-captured-nothing). The Swift listener
updates the open microphone's silence boundary in place. When a shorter delay closes a phrase
immediately, up to 150 ms of quiet audio after the new boundary supplies the next phrase's lead-in.
Sherpa reprocesses unfinished recording audio with the new delay. During silence it retains
only the onset lead-in for replay. A change in capture
authorization discards that audio, including a mute and unmute between polls.
`pauseMs` is optional and unused. This daemon sends null.

The live microphone helper posts display updates to `/voice/listener/transcript?revision=...`
with the same token and listener ID. It reports `ready` while the input is open and quiet,
`audio` with the detected onset in host microseconds, and `words` with that onset and the
current recognized text. Each update for an unfinished phrase replaces its previous words.
The daemon publishes the configured word window in voice state. Muting, disabling the overlay,
or losing the capture grant clears it. Six seconds without a fresh reading also clears it.
Quiet readings discard unfinished words and keep finalized words. In a short window, tab to
the overflowing text and scroll to read it while the status stays visible.
Only the completed utterance goes to the address router.

The Sherpa listener uses the same overlay protocol while reading its supported WAV input on
Linux and macOS. Quiet input reports ready. During detected speech it decodes growing PCM
prefixes for the display in the background, keeping only the latest waiting prefix.
The completed segment goes directly to recognition with the spoken roster for addressing.
Its final `words` update carries `final: true` to replace the last partial and retain those
words when the next phrase starts.

A FluidAudio 4.3 listener can receive `localHold: { session, grant }` in the directive.
Both values are UUIDs. Use `session` to match shortcut edges from the private pipe.
For each direct hold, set the `revision` query parameter on `POST /voice/utterances` to
`<grant>:<pressUs>`, using the grant UUID and the physical key-down time in decimal
monotonic host microseconds. Send the exact physical key-up time on that same clock in
`x-voice-local-release-us`. The daemon can admit the utterance before it receives shell key-up.

The daemon issues the grant when it serves the directive. If key-down occurs before
the listener receives it, the listener remembers the press and can open the microphone
on receipt if the shortcut is still held and the session matches. For direct delivery,
the daemon checks the original key-down timestamp. It rejects a press that predates
issuance even if the listener later opened the microphone. Daemon-directed capture for
that hold depends on the daemon processing the shell's key-down report while the hold is active.
If a grant is withdrawn during a direct hold, the microphone closes for the rest of that
press. A listener that heard speech in the hold ends it at that moment instead of discarding it:
it posts what it heard under the withdrawn grant's revision, with that moment as
`x-voice-local-release-us`, and logs `event=hold-ended reason=directive-change`. The daemon refuses
the revision and keeps the words in a **Not sent** row that the resend command can send. Release
the shortcut and say the rest in a new hold, which captures with the new input or mode.

A daemon-directed hold (Direct push-to-talk off, or a hold during an Always-on call auto-mute)
whose revision the daemon replaces or withdraws while the key is down is kept the same way: the
listener ends that capture at the change, posts what it heard under the old revision without a
key-up header, and logs `event=hold-ended reason=directive-change`. The daemon refuses it and keeps
the words in a **Not sent** row, in any listening mode. That includes the mode moving off Push-to-talk
while the shell still reports the same key down, such as a call ending during a call auto-mute hold: the
new directive carries no press, but the daemon records the old revision against the press still down
(`changed=mode:listening`). The listener keeps at most eight ended holds decoding, whatever ended them, a
key-up included: a ninth evicts the oldest, reported as not sent, or as unconfirmed when its upload was already in flight. When the new revision still captures, such
as after an input change, the listener opens the microphone again under it, so the rest of the
hold is heard and delivered at key-up as usual.

A released hold the daemon can no longer deliver, because its release was withdrawn before its
transcript posted (a spoken name passing to another agent, an input change, a lapsed shell lease),
keeps its words too, direct or daemon-directed and in any listening mode. The daemon logs
`push-to-talk released hold withdrawn`, keeps listing the revision in `x-voice-draining-revisions` so
the listener finishes decoding and posts it, and keeps sending its key-up in `x-voice-release-revision`
and `x-voice-release-host-ms` when the listener polls for it, so a release withdrawn before that poll
still ends its capture at key-up and none of the audio after it reaches the words, for as long as such a post could arrive (the hold limit
plus the dictation wait), then refuses the post into a **Not sent** row: “Not sent:
voice capture changed before this message could be delivered. Say “send that to” and a name to
resend it.” The same key-up reaches the
listener for a daemon-directed revision an input change replaced while the key was down, when the key
comes up before the listener polls again: that poll carries the key-up for the replaced revision too.
When the shell's key-up report reaches the daemon only after the listener ended that capture, its post
gets the same release headers and is clipped and retried before any words are kept. Its words are
kept only once a shell report covers the capture's end (`keyStateFor` in
`src/server/voice/state.ts`). A post that ended after the latest shell report, while the key still
reads down, waits for the next report, for as long as the shell's lease
(`VOICE_SHELL_REPORT_LAPSE_MS`). Its withdrawal record stays until the post is decided, even past the
record's own retention window, so expiring mid-wait cannot let the words through unconfirmed:
- A key-up, however late, clips it as above. Sending the listener back to clip restarts the record's
  retention window, so the clipped retry still finds the key-up and still counts as push-to-talk.
- The heartbeat still saying the key is down means the capture ended before key-up, so its words are
  kept whole.
- If no report arrives in that time, nothing says when the key came up. The notice reads “Not sent:
  Mission Control could not confirm when the talk key came up. Say it again.” and keeps no words,
  since some of them could have been spoken after it.

A mute or turning Voice
off is a request to stop listening: those still discard a released hold that has not posted, including
one already withdrawn and still decoding, which leaves the draining list at once. Every withdrawal the
daemon recorded goes with them, for holds still held as well as released ones, so a post that arrives
after an unmute is an ordinary refusal that keeps no words. The daemon also remembers when listening
last stopped: any speech that began by then keeps no words when its post arrives after listening
resumed, a direct hold with its key-up header included, so it is neither delivered nor kept. While muted or off,
every directive carries `x-voice-stop-listening: 1`, so the listener discards a released direct hold not
in `x-voice-draining-revisions` too, and a hold still open is discarded instead of being ended and
posted; the daemon keeps no words from a post that arrives anyway.

The listener can also submit live transcript samples under the served grant and press revision
while the shell key-down report is pending. On release or cancellation it posts
`{ phase: "closed" }` to the transcript endpoint for that revision to clear the overlay.
Late samples for the closed hold are ignored.

The daemon accepts a direct release under the currently valid grant it served to the listener,
or under a recently served grant in its bounded rolling window (up to eight grants for the same
listener) when an operational change rotated or cleared `localHold` after key-up (such as a
spoken-reply handoff, a transient push-to-talk session rotation, switching to unmuted Always-on,
or an unpolled replacement grant). For a retired grant, key-down must precede the grant's
withdrawal, and key-up must precede withdrawal or match it exactly when the daemon already
recorded that confirmed key-up (so an unconfirmed partial hold cut off mid-hold is never
delivered); playback conflict checks (`while-speaking`) still use the original grant's issuance time. Each retired grant keeps
its own roster binding from when it was retired, so a spoken name passing to another agent evicts
affected retired grants without blocking a newer grant from re-binding to the current roster.
Safety and configuration boundaries clear the rolling window immediately: an active grant's
spoken name passing to another agent, muting or turning Voice off, losing microphone permission,
changing the input device or capture length, opting out of Direct push-to-talk, switching to an
Always-on conversation, or replacing the listener. Active holds, live transcript previews, and spoken-Cancel onset checks remain bound
strictly to the currently armed grant. Key-down must be at or after grant issuance. Key-up must be
after key-down and no later than the current host time. Both the hold duration and the time from
key-up to submission must be less than the negotiated hold watchdog (330 seconds with configurable
capture, otherwise 120 seconds). A new hold's key-down must be strictly after
the most recent direct key-up the daemon has recorded. The daemon advances this boundary
when it validates the release, before it checks the audio cutoff or accepts the utterance
for delivery.

If the daemon has already recorded the hold, the submitted key-up must match its recorded
timestamp exactly. Without a matching record, the daemon rejects a hold if a reported
shell edge falls strictly between its key-down and key-up, or if its interval overlaps a
recorded hold. It also rejects a key-down at or before the newest shell edge discarded
from its key history.

If the release passes validation but the audio ends past key-up, the daemon returns
`{ accepted: false }` with the hold's revision in `x-voice-release-revision` and the release time rounded down to milliseconds
in `x-voice-release-host-ms`. When the revision matches, clip the audio at that cutoff,
decode it again, and retry with the same revision and exact original `x-voice-local-release-us`.
The clipped retry is valid only while this key-up is still the most recent direct release.
Validating a newer direct release or changing the timestamp by even one microsecond
invalidates the clipped retry. Once the daemon accepts
the utterance, it rejects further submissions for that hold.
If the upload itself times out, the listener retries the same encoded utterance and hold
identity within its three-attempt, 55-second delivery budget.
If the connection closes while the daemon is checking dictation focus, the listener can
retry with the same utterance ID as soon as the request is aborted. The same ID can
also retry after a card-capacity refusal while the grant and recorded hold remain valid.

A daemon-directed push-to-talk capture directive identifies its revision in the `x-voice-held-revision`
response header. During a hold the helper still ends a recognition phrase after 800 ms of
silence, so each decode stays within the recognizer's limit, but those phrases are internal. It
reports only the hold's first speech onset, retains the phrases in capture order, and after a
confirmed release decodes each one and posts their joined text as a single utterance. Its word
timings are measured from the first phrase's first sample, and its capture bounds run from that
phrase's start through the last phrase's end. If the Mac recognizer throws on a phrase, the
listener logs the failure and sends the other phrases together in order. Their timings still
include the skipped interval. The operator sees no notice for such a hold: only the log line
records the lost phrase, so the posted message can be missing words in its middle. If no words
survive a decode error, the listener reports `decode-failed`. A hold that decoded without errors
but produced no words reports `no-words`.
The live transcript and a dictation preview show
the whole hold so far under that one onset: the helper decodes each completed phrase once and
the open phrase on every pass. It can retain the configured message duration plus bounded lead-in and trailing quiet.
The first excess sample's timestamp lets the helper apply key-up before deciding overflow.
If the held audio exceeds the limit, the helper discards the entire hold and reports it on stderr.
When releasing push-to-talk returns Voice to waiting for the hotkey or to call auto-mute, the capture-off response includes
`x-voice-release-revision` (the held capture revision) and `x-voice-release-host-ms` (monotonic
host milliseconds). A helper applying that exact held revision uses key-up as the boundary for
the unfinished phrase. If its input tap still owes samples through that time, the helper
collects the pre-release portion of the last callback before closing. A stalled input
closes after 250 ms and delivers only phrases completed before the stall. Manual mute stops the input immediately. The helper can finish decoding and posting
the held audio with the original revision. If a direct press arrives before the previous tap's
last callback, the helper finishes that hold with the audio already buffered through key-up,
releases the tap and opens the next hold. Daemon-directed capture rechecks the directive after closure.
A second key press can record while the helper
finishes decoding previous holds in spoken order. The daemon lists up to eight authorized
released revisions in `x-voice-draining-revisions`, plus withdrawn releases it will refuse into
Recently heard and [Always-on captures a spoken reply ended](#always-on-listening-and-spoken-replies); `x-voice-stop-listening: 1` (muted or off) tells the listener to discard every released
capture not listed, direct holds included. A poll that missed an intervening key-up
also receives the release time for its queried revision. An ordinary capture stop discards unfinished work.
The native helper dates the samples from the input tap's audio timestamp on the shared host
clock, so a delayed callback still includes speech recorded before key-up. A gap in
the input timeline discards the interrupted utterance through the next silence boundary.
During push-to-talk the helper retains the interrupted prefix for up to two seconds.
If delayed key-up falls on or before the last contiguous sample boundary, the helper
can finish the phrase using only samples through release. A key-up in the gap discards it.
If the gap falls between utterances, the helper clears the lead-in and accepts the next phrase immediately.
Because a hold is one message, speech a hold loses to a gap or to the per-phrase capture limit
discards the whole hold rather than delivering the rest without it. The helper settles the
hold's onset once, with the capture-limit notice when that was the cause, and reports the discard on stderr.

The shell timestamps every snapshot, including idle heartbeats, at observation time with
`reportedAtHostUs`. This strictly increasing integer counts microseconds on the shared
monotonic host clock. Serialize snapshot creation and use distinct timestamps, including
across shell restarts. The desktop sends each hold and release immediately, even while a previous
shell report awaits its response. If key-up fails or stays unconfirmed for 500 ms, the desktop
retries it up to twice, after 100 ms and 250 ms respectively. A newer hold supersedes the retry.
Retried snapshots keep their original timestamp. The daemon ignores
older, duplicate, future-dated and expired snapshots before applying state. A dated
snapshot's 15-second lifetime starts when observed, including time spent in transit.
Once it has accepted an ordered snapshot, it also ignores reports with a missing or invalid observation time.
A fresh snapshot still renews that lifetime and updates call state, permissions and capabilities
when it repeats a key event older than the daemon’s last key transition.

On macOS use the Core Audio host clock (`mach_absolute_time` converted with its timebase).
Key events use the same microsecond clock. The daemon orders them at that precision and
rounds down to whole milliseconds only for the release boundary sent to the listener. During a hold send
`pushToTalk: true` and the original `pushToTalkPressedAtHostUs` when available. Otherwise
the first ordered down snapshot dates the press. A later press starts a fresh revision.
On release send `pushToTalk: false` and `pushToTalkReleasedAtHostUs`, retaining the last
release stamp on subsequent idle snapshots so a reordered heartbeat can confirm it.
If key-up predates an inferred press and cannot be identified as a replay of an older
physical event, the daemon closes capture and discards the hold.
A missing, invalid or future release stamp closes capture and discards the tail. Reports
without ordering metadata still carry shell capabilities and call state but cannot authorize
a hold. Legacy Unix key timestamps are accepted as input and have no delivery authority.

The default-input audio engine runs with voice processing off. It converts input to mono
16 kHz samples. A local WebRTC voice activity detector classifies 20 ms frames so
steady background noise can continue between utterances. Parakeet transcribes each segment
after the silence interval specified by the directive’s `endOfSpeechMs`. On macOS,
**Settings > Voice > Listening > Maximum message duration** offers one, two, or five minutes
(default five). The limit runs from speech onset through the last voiced
frame, including pauses inside the phrase. It spans internal phrase boundaries during a key hold. Five minutes of mono Float32 PCM
occupy 19.2 MB before allocator overhead, lead-in, closing silence, previews and inference.
The lead-in and closing silence have separate
budgets. FluidAudio processes the complete phrase in overlapping encoder windows, one at
a time, and merges their timed tokens before routing. Exceeding the limit produces a voice
card asking you to repeat the message in shorter parts. The same explanation appears in
Recently heard. Capture resumes after silence. During a key hold, the prefix remains
recoverable for two more seconds in case a delayed key-up timestamp falls within the limit.
When CTC is available, the helper uses the directive's roster to rescore the opening encoder window.
Only a correction aligned to the leading address can change the transcript and its timing
labels. The helper preserves a standalone “cancel” and its punctuation even when CTC suggests a roster name.
For automatic capture the directive's `separator` names the Always-on separator word. The helper
also preserves an opening separator, so “Bagel.” or “bagel Carol, check the build” reaches the
daemon intact, unless the suggested name is a call sign spelled the same way. A separator edit
issues a new directive revision with the same capture grant, so the open microphone keeps listening.
While a [wake word](#wake-word-preview) is required, automatic capture's directive names it in `wakeWord`,
and an edit to it is live in the same way. The helper then corrects a name right after that word
instead of at the start of the phrase. A listener too old to know the field ignores it.
The rest of the decoder transcript, including its punctuation, passes through verbatim.
Word timings come from the decoder. When a CTC correction changes the word count, the listener
divides the measured span evenly among the corrected words. Interior boundaries are estimates.
While listening, two completed phrases can wait in capture order behind a busy recognizer
or a pending POST. If that queue fills, the listener drops the incoming phrase and reports
the backlog on stderr. Only text, relative word timings and capture metadata reach the daemon. Samples and pending
utterances stay in memory. A directive that revokes capture without a matching push-to-talk release
discards buffered audio and cancels unfinished work. A later capture starts with a fresh audio engine.
If a hardware change stops the engine, the helper refreshes its directive and opens a new
input if capture is still enabled. Losing an explicitly selected UID produces an input error.
A failed directive poll closes the microphone and exits. The helper writes no recordings or
transcripts and logs no recognized words.

## Routing a text utterance

A listener posts `{ id, text, words, capturedAt, backend }` to `POST /voice/utterances?revision=...`
with both `x-harness-token` and `x-voice-listener-id`. Set the latter to the UUID from that
listener's accepted hello. For automatic speech, use the segment's `captureRevision` or its original
poll revision. For push-to-talk, use the direct hold's `<grant>:<pressUs>` revision or the
held directive revision for daemon-directed capture. The daemon
returns `{ accepted: false }` for a missing or revoked capture grant before the utterance reaches
Recently heard, a card or the queue. This also covers a mute and unmute while a POST is in flight.
Reassigning a spoken name or changing its target task or session issues a fresh revision,
even when the list of names sent to the recognizer stays the same.
Use a fresh ID per capture. Set `capturedAt` to the time of capture in Unix milliseconds
on the host clock shared by the listener and daemon. The helper dates the first sample
when it detects speech and carries that timestamp through clipping and transcription.
A UUID works. IDs can contain 1 to 128 ASCII letters, digits, periods, hyphens,
underscores or tildes. The card action routes reserve the complete segments `.` and `..`.
Each timing is `{ text, startMs, endMs }`. Missing timings are treated as an empty array.
An automatic capture that contains the [separator word](#voice-settings) routes as one utterance
per part, with IDs `<id>:1`, `<id>:2` and so on. A capture ID cannot contain `:`, so these never
collide with another capture. A later part is dated from its first word's `startMs` when that
part's timings spell its words, otherwise from the part before it. Parts route in spoken order and
stop at the first refused one, so a spoken “cancel” after the separator always follows the
message it cancels. The response is then `accepted: false`, and a retry of the same capture ID
routes from the refused part on with the original split, even if the separator word has changed.
The daemon keeps each separated capture's record of routed parts for seven minutes on its host
clock, so a retry never sends a part twice. An automatic capture whose host timing is older than
that is refused before the separator is read, so it can neither split again nor route as one
message after a separator edit. A capture dated only in Unix time is refused when it splits and is older than seven minutes. Turning Voice off or clearing Recently heard ends a separated capture and drops the
speech its waiting parts kept: a later retry opens none of its parts.
Every part is bound to the sessions on the roster when the capture arrived; if another session
takes over a call sign before a later part is delivered, that part reports `not-running`.
The response is `{ accepted }`. A terminal refusal produces a diagnostic without the
transcript, and the listener continues with later speech. While listening, the daemon can route a capture immediately.
A daemon-directed push-to-talk POST made while the key is held waits for the shell's key-up timestamp before
anything reaches Recently heard, a card or the queue. If the same key is still held after
25 seconds, the daemon returns `accepted: false` and its revision in `x-voice-held-revision`.
The listener retries the same POST and utterance ID after at least 250 ms. It drops that
segment after three attempts or 55 seconds, including time spent waiting for a response,
and continues with later speech. During auto-mute following key-up,
the daemon accepts the same owner's held revision for segments contained within the key interval.
The listener rounds the first sample down to host microseconds in `x-voice-capture-start-host-us`.
It also sends the first voiced sample in `x-voice-speech-start-host-us`. This optional
timestamp lies inside the posted audio interval. It orders speech against dashboard actions
even when the recorded lead-in began before a click. Clients that omit it use capture start.
It clips on 16 kHz sample boundaries and rounds the exclusive end up to host milliseconds
for `x-voice-capture-end-host-ms`. At key-up the detector tests a partial 20 ms frame
with silence padding. The recognizer receives only recorded samples through release.
A clipped prefix containing only quiet lead-in is discarded.

For sherpa WAV playback, the host times describe when the listener fed the first and last
sample windows of a detected phrase to the detector. A phrase read entirely during a hold
can finish decoding after key-up. The file listener uses the same retry budget and
utterance ID across held responses. A phrase that crosses key-up is discarded.
The daemon timestamps dashboard picks on the listener's host clock. On macOS it reads
`CLOCK_UPTIME_RAW`, the Core Audio clock in nanoseconds, and converts it to microseconds.
On Linux the host clock is `CLOCK_MONOTONIC`. The router uses these timestamps to order
commands, picks and cancels. Comparisons involving Unix-only captures use wall time.
Recently heard displays the original Unix `capturedAt`. If a POST races key-up
and extends past it, the daemon returns `accepted: false` and the release headers. The
helper transcribes the clipped PCM again before retrying. Successive key presses during the
same call preserve the release exception. Manual mute, a spoken name passing to another agent, a
change of listener or input, or leaving the call revokes it. Agents starting or finishing do not. A
revoked release that has not posted yet keeps its words in Recently heard, unless a mute revoked it. When the shell lease lapses, a new call cannot
restore an earlier call's released revisions.
With the window off the daemon acknowledges the capture as soon as it claims delivery.
The card reports the final outcome when the queue or interrupt handler finishes.
The capture must name the backend in the live listener’s hello and agree with any explicit
backend selection. During ordinary listening the daemon drops captures dated more than
one second ahead of its host clock, or its wall clock for Unix-only clients.
For released holds it checks the monotonic key interval,
so a backward wall-clock adjustment still lets pre-release speech reach the queue.
Accepted captures keep their listener timestamps for history, spoken picks and cancellations.
The listener posts captures in spoken order, waiting for each response before posting the next
capture (including a cancel or pick). This lets the daemon apply a control to an action that
has already opened. A cancel received with no pending action records `nothing-pending`.
The daemon starts each delivery deadline when it opens the pending card.
The Cancel button and new speech onsets close at that deadline. The native microphone
listener reports the first voiced sample before waiting for silence or decoding. The
daemon allows 250 ms for the final microphone buffer and its loopback onset report.
With a direct listener that advertises `reconcilesDirectOnsets`, the daemon then sends an
`x-voice-onset-check` identifier and the physical deadline in `x-voice-onset-deadline-us` on the
directive poll. The listener waits for outstanding speech boundaries that began under that grant before the deadline and echoes the identifier and their result in
`POST /voice/listener/onset-check` as `{ id, reported }`. The physical onset determines
whether the speech began before the deadline, even when the daemon processes it late.
Automatic delivery waits for this check. If a grant that could have heard speech during the
countdown is withdrawn, the check fails, or five seconds pass without acknowledgement,
the card reports a failed delivery and directs you to your transcript in Recently heard.
This keeps an unheard Cancel from becoming an automatic send. Ordinary Always-on
listening has no direct-hold grant and skips this check.
If speech began during the countdown, delivery of the selected message waits for
that segment's result. A bare “cancel” cancels that message even if recognition
finishes after the countdown. If that follow-up exceeds the FluidAudio capture limit,
the daemon cancels the reserved message and displays the retry notice. Other recognized
speech releases the message for delivery.
For other dropped or interrupted segments, the listener promptly reports completion
so the daemon can release the reservation.
If no completion arrives, the reservation expires after the negotiated capture duration plus
30 seconds. A fixed one-minute listener gets 90 seconds. Older FluidAudio listeners and Sherpa
get 35 seconds. An onset inside a push-to-talk hold adds its 330- or 120-second hold watchdog
to that budget, because the hold's transcript
arrives only after key-up: the countdown does not deliver a message the hold reserved while the
key is still down, and a Cancel the hold carries still reaches it. Send now still claims the
message immediately, during a hold or not.

“Will, grab the door” and “Will you grab the door” both address Will. Voice compares the whole
first word after normalizing case and boundary punctuation. The exact first word takes priority
over a longer call sign. A later mention alone (“Please ask Will”) is ignored.
A call sign heard twice in a row stays in the message, so “Deploy, deploy to staging” reaches
Deploy as “deploy to staging”. Only a card command after the repeat drops it: “Saffron Saffron,
first one A” fills the plan form and “Saffron Saffron, submit” submits it. With
[prefix recovery](#prefix-recovery-preview) on, a call sign within the first five words also
addresses, unless a relay word such as “ask” comes before it. Timing is
descriptive only. Recently heard measures from the last address word to the first message word,
skipping punctuation-only timing entries. Missing or mismatched words leave the pause empty.
Only whitespace can separate the two tokens of a call sign, both in an address and in a later mention.
For example, `Release. Captain, stop` does not address Release Captain. Punctuation spelled
inside a roster name such as `Dr. Ada` participates in exact matching.
Exact matching also ignores the spaces between words, because a recognizer can split or join
a call sign. “Bug fix, check the failing test” addresses Bugfix exactly, so the call sign is
never offered to a sound-alike of “Bug” such as Buck, and “Bug” is never dropped as a prefix. In
the same way, “Releasecaptain, cut it” addresses Release Captain. A shorter exact name still comes
first: with both Bug and Bugfix on the roster, “Bug fix the test” is for Bug. A possessive reads
the same way split or spelled: “Bug fix’s build broke” is about Bugfix, exactly as “Bugfix’s build
broke” is, and never for Buck. Two call signs that differ only by spacing, such as Anna and Ann A,
are one spoken name, read as a name several agents share: its sole running owner takes the
message, and otherwise the card stays unsure until a pick. Later mentions, the address
window, the resend recipient and the heard log's closest name use the same rule.
“Release Captain, run tests”
can address Release Captain, while “Release, Captain needs help” can address Release. A phonetic match such as “Steven” or
“Steve’s” can address Steve. If both Steve and Steve Captain sound like the start of the capture,
“Steven Captain, run tests” selects the longer phonetic match. “Will, ask Steve about the build” sends “ask Steve about the build” to Will.
A unique exact first word settles the address even when the message names another agent.
A spelling near-miss is ignored even when several names are one edit away. With prefix recovery
on, a near-miss that is one edit from a single name asks on an unsure card instead. A bare name selects
a candidate when exactly one option matches across open unsure cards captured by the time
the name was spoken. A final sentence mark is optional. `Will.` selects Will, while
`,Will`, `Will,` and `“Will”` leave the card open. An apostrophe within a name such as
`O’Neil` is part of the name. Multiple matches
leave the cards open and record `ambiguous-pick` in Recently heard. If the selected candidate has
left the roster, the card stays open and Recently heard records `candidate-unavailable`. A bare roster name with
no matching option records `no-message`. This includes “Release Captain” when both Release
and Release Captain are on the roster.
When a later name could start a second message, or the first name is in doubt, the
[model step](#the-model-step) resolves that question. A later name with nothing on one
side of it (“Steve and Will, check the build”, “Steve, ping Will”) leaves the whole
message with the first agent. So does a later name that only agents that
[cannot take a message](#who-can-be-addressed) answer to: with Steve running and the resident
Homer not running, “Steve, check the build, and Homer, review the PR” goes whole to Steve
with the ordinary cancel window, and Recently heard records it as `exact`, as if Homer were
not a roster name.

During the cancel window, the message stays in memory. After the countdown and any
in-window speech have settled, the daemon submits the remaining text as a spoken turn.
Turning the window off makes submission immediate. The card and Recently heard show the delivery outcome.
For example, `Will,"ship it"` queues `"ship it"` with both quotes, and
`Will, ???` queues `???`. Only one comma separates the address from the message,
so `Will,,,` queues `,,` and `Will,,,stop` queues `,,stop`.
Quotes and brackets around an address must close in matching pairs. For example,
`“Will”ship it` queues `ship it` even without a space after the closing quote.
`[Will, ) stop` queues `) stop` as message text. An unclosed wrapper also makes the body
ordinary message text. `[Will, stop` queues the word `stop`.
The pending card keeps the session ID selected when it opened. If that session ends or another
session takes over its roster entry, the card and Recently heard show `not-running`.
“Steve, stop” bypasses the cancel window and interrupts immediately. A bare command may end with sentence punctuation
such as `!` or `?`. Quoting the word in `Steve, "stop"` queues
the message `"stop"`. A bare “cancel” stops the newest action that
is still pending and was opened by the time the cancel was spoken. Quoting the word
in a standalone `“cancel”` leaves pending actions open. The daemon uses capture
timestamps when listener requests arrive out of order. For equal timestamps, the last action
opened wins. An unsure card has no deadline. The five most recent unsure captures stay open.
An older capture arriving after all five is cancelled. For tied capture times, the later arrival stays.
The router allows up to 50 open or delivering cards in total. At capacity a capture that
would open a new card returns `{ accepted: false }` and can be retried when a slot opens.
Existing cards keep their deadlines, and the operator can still pick or cancel them.
Picking a candidate opens the ordinary cancel window. A spoken pick has its own capture
timestamp and can select only choices the daemon had offered by then. A matching name on another
card that was resolving at capture time keeps the pick ambiguous, even if that card has since
settled or closed. The daemon retains the last 50 choice transitions and ignores spoken picks
older than the history it can verify. For a pick through the card API, the daemon records the host time when it applies
the pick. A cancel spoken before that instant leaves the picked card pending even if its POST
arrives after the pick.
The loopback card routes are `POST /api/voice/cards/:id/cancel`,
`/send-now` and `/pick` (body `{ id: candidateId }`). A stale action returns 409.
A finished card reads its stored task’s repository from `GET /api/voice/tasks/:id/follow-up`,
including tasks that have aged out of the dashboard’s recent list.

`GET /api/voice/heard` returns `{ entries, log }`: `entries` holds the 50 most recent captures,
sorted by capture time with the latest arrival first for ties, and `log` is the heard log's status.
[Reading it](#the-heard-log) covers that status and how to page the saved log. Entries include
ignored speech, cancellations, the routing rule and any observed pause. A failed delivery includes the reason in the entry’s detail. Muted and unavailable
captures leave no record. `DELETE /api/voice/heard` clears the list and the [heard log](#the-heard-log).
Apart from the heard log, captures, timings and
card history exist only in memory and disappear on daemon restart or disabling voice. Across a preview
toggle, the daemon remembers the last 50 accepted capture IDs so a retried “cancel” cannot dismiss
a newly opened card. A daemon restart clears those IDs. A message
actually submitted to the operator queue follows the queue’s normal durable delivery lifecycle.
After a restart, each spoken turn still queued behind a blocking question gets a held card
with its own recall control when the daemon restores its session.

### Prefix recovery (preview)

A cough, a knock or background noise the recognizer writes as a word (“Mm.”, “Yeah.”, “So”) leaves
“Yeah. Sidekick, check the build.” without an opening name, so the rule above drops it. The
**Voice prefix recovery** flag (`voice-prefix-recovery`, on by default, under Settings > Feature
flags > Advanced) looks for the call sign in the **address window**: the first five words of the capture,
`VOICE_ADDRESS_WINDOW_WORDS` in `src/shared/voice-routing.ts`. The rule is the same in Always-on
and Push-to-talk.

The window runs after the opening-name rule has returned `no-name` or `near-miss`, or has
matched the first word only by sound. An exact opening name, a spoken Cancel, a pick and
`no-message` are final. With the flag on, two first-word cases change:

- A possessive first word is a mention, as it is later in the window. “Steve's build broke” is
  not routed. With the flag off the opening rule still hears Steve in it.
- A first word that only sounds like a call sign is read like any other word in the window, so
  it is never sent by sound. The earliest exact call sign in the window wins. “Well, Luna, try
  the other branch.” goes to Luna, with “Well,” dropped, instead of asking Will or Willow.
  “Steven, check the build, Luna run the tests.” sends “run the tests.” to Luna. With no exact
  name in the window the sound-alike asks on an unsure card: “Steven, check the build.” offers
  Steve and sends nothing until a pick. It asks with or without punctuation after it, because the
  flag-off rule would send it. A filler that only sounds like a name (“Well, check the build.”) is
  offered only when nothing else in the window is a name. No model is asked.

Every other route that works today is unchanged. The window reads what follows the name
through the same matcher, without the open unsure cards. A pick still needs the name on its own.

**Operator decision (2026-12-04, review fefb544e).** A roster name within the first five words is
almost certainly an address. The operator accepted that speech which only mentions an agent there
can be sent to it. Agents rarely share names with people and can be renamed. The cancel countdown
catches a mistaken send, and muting is always available. For example, “So Steve said the build is
fine.” sends “said the build is fine.” to Steve. An addressed Stop has no countdown, so “Did Luna
stop?” stops Luna at once.

| Decision | When | Examples |
| --- | --- | --- |
| Route | The earliest exact roster name whose first word is among the first five words. Any words can come before it. The words before it are dropped and recorded, and the rest is the message, commas and joining words included. A name may begin at word five and end at word six. A multi-word call sign must still be separated only by spaces. A noise word glued to the name by punctuation (“Mm.Sidekick,”, “Yeah-Sidekick”) is dropped up to the name, and it still counts as a word: in “one two three four Mm.Sidekick, …” Sidekick is the sixth word. Words are counted as spoken, so a hyphenated filler such as “mm-hmm” is one word. The card is the ordinary one, with its cancel window. A later name still asks split or mention with the first target fixed, exactly as without the dropped words. | “Yeah. Sidekick, check the build.” · “Mm. Yeah. Okay. Sidekick, check the build and run the tests.” · “Um so Release Captain, tag it.” · “Well, Luna, try the other branch.” · “Steven, check the build, Luna run the tests.” |
| Ask | No exact name in the window, but a word in it, the first word included, is a sound-alike (“Steven” for Steve) or one edit from a single roster name (“Wil” for Will). In Always-on that word needs punctuation right after it, unless it is a first word the opening rule matched by sound. An unsure card waits for a pick and at most five are open, so ordinary speech that happens to contain such a word must not open one. In a push-to-talk hold the word asks wherever it is in the window. Also an exact name that several agents share when it resolves to no single owner (see [Who can be addressed](#who-can-be-addressed)). An unsure card offers the names. It holds the message after them and sends nothing until a pick. No model is asked. | “Uh, Steven, check the build.” · “Steven, check the build.” · “Hey sidekik, look at this.” · “Uh can zoom.” (Quinn, in a push-to-talk hold) |
| Bare name | The earliest name has nothing after it. In Always-on it is recorded as `no-message` with the dropped words. | “Mm. Sidekick.” |
| Cancel | A bare Cancel after one or two known fillers or openers (`um`, `uh`, `mm`, `okay`, `so`, `hey`, `yeah`…) is the Cancel control. | “Uh, cancel.” |
| Nothing to route | The whole capture is one or two of the same known fillers or openers and spells no roster name exactly. It opens no card and no notice in Always-on and Push-to-talk alike, and carries no message a resend could send. It is decided before every name rule, so a filler that sounds like a call sign (“Well, okay.” with Will on the roster) asks nobody either. Recently heard lists it as Not routed under `no-name`. `fillerOnlyCapture` in `src/shared/voice-routing.ts` decides it, with `VOICE_FILLER_ONLY_WORDS` (2) as the bound. | “Um.” · “Hmm, uh” · “Mm-hmm.” · “Uh-huh?” · “Yeah, okay.” |
| Leave dropped | No name in the window, or only guarded names. A relay word earlier in the name's own phrase guards it: `tell`, `told`, `ask`, `said`, `let`, `ping`, `remind`, `thanks` and the rest of `RELAY_WORDS`. A comma or a sentence or clause mark ends the phrase. A possessive (“Steve's”) guards it too, also as the first word. A later name in the window can still address. A filler or opener that only sounds like a name (“well” for Will) is not offered. In Always-on, neither is a later sound-alike or near miss with no punctuation after it. | “Tell Steve, check the build.” · “So I can see the build is green.” · “Uh Stevie check the build” · “I told Steve to check it” · “Uh Steve's build broke” · “Steve's build broke” · “one two three four five Steve, go” · “one two three four Mm.Sidekick, go” |

Two names in the window resolve as the opening rule resolves them without the dropped words. “Um,
Steve, ask Luna about the build.” fixes Steve and asks split or mention. “Um, Steve and Luna, check
the build.” sends “and Luna, check the build.” to Steve, as “Steve and Luna, check the build.” does.
A name several agents share goes to its sole running owner (PR 2016), or else to its sole owner that can take a message. The built-in Sidekick
resident and a running session call-signed Sidekick therefore route to the session.
No timing, recognizer confidence or model chooses a recipient.

**Push-to-talk never drops silently.** A verified local hold is speech captured under a direct
push-to-talk grant and released by its key. When such a hold has no name in its window, or only
guarded names, **Who is this for?** shows the whole transcript and lists running residents and
sessions. The most recently addressed recipient comes first. Click a recipient or say the name to
start the ordinary cancel window with the whole capture as the message. Nothing is sent until then.
Voice displays **Not sent** with the transcript instead when no recipient is running, when five
unsure cards are already open or when all 50 delivery slots are taken. A bare name with no message
(“Mm. Sidekick.”) and an ambiguous spoken pick also get a notice. A click on a notice hides it, and a
drag across its words selects them without hiding it. Recently heard keeps the words and records the rule
`unaddressed-hold` (“no clear recipient”). The same words in Always-on are
ignored, as before.

A hold of only one or two known fillers or openers (“Um.”, “Hmm, uh”, “Mm-hmm.”) is the exception:
it holds nothing to route, so it opens no **Who is this for?** card and no **Not sent** notice,
creates no outbox row and sends nothing. Recently heard lists it exactly as Always-on lists the
same words, Not routed under `no-name` (“no opening name”). Three or more fillers (“Um, uh, hmm.”) still ask, as does any hold with another word in
it, a bare name (“Mm. Sidekick.”), a sound-alike (“Uh can zoom”), a guarded name, and a filler
before Cancel, which stays the Cancel control. An agent whose name is itself a filler (“Hmm”) is
still a name: “Hmm.” gets the bare-name notice.

Recently heard records the rule `recovered-prefix` (“name within the first five words”) for a
route. It marks the name and shows the dropped words beneath the transcript, for example
“dropped: Yeah.”. The Matched column reads “Sidekick, after “Yeah””. An ask records
`suggested-prefix` (“possible name within the first five words”) with the names offered (“Asked:
Steve”). Its unsure card strikes through the dropped words and says “Not sent: something came
before the name.” A recovered Cancel keeps the rule `cancel`, and a bare name keeps `no-message`.
Both still show their dropped words.

### Wake word (preview)

With the `voice-wake-word` [preview flag](feature-flags.md) on, **Settings > Voice > Listening >
Wake word** offers **Require a wake word** (`wakeWordRequired`, off by default) and the word itself
(`wakeWord`, default **Houston**). With the switch on, Always-on listening starts a message to an agent
only when the word is heard in the first three words of a phrase. “Houston, Steve, check the build”
reaches Steve. “Steve, check the build” does nothing: no routing, card, typing, live transcript or
record. Push-to-talk is unaffected, because the key says the words are meant for voice. Turning the
switch or the flag off restores the rules above at once and keeps the saved word.

**What counts as the word.** The same spelling in any letter case, or any word that sounds the same:
“Hewston” counts, “history” and “host” do not. “Houston’s” and “tell Houston” talk about the word and
do not count. After other talk with no pause, the word is not looked for: “so we drove all day Houston,
Steve, check the build” does nothing. If voice keeps writing the word as something else, add that
spelling in [Custom words](#custom-words-preview). They are applied first.

**After the word.** The rest of the phrase is routed as if it had been said on its own, and no row, card
or transcript shows the word.

- With no agent name, **Who is this for?** opens, as it does for a held key.
- A focused text field takes everything after the word, even when it opens with an agent’s name.
  “Inbox”, a focus command for a running agent, and “cancel” during a countdown still act.
- One wake word covers every message in a phrase split by the separator word. A wake word that opens a
  later message is dropped.
- The word alone, or with only “um” after it, does nothing.
- The next phrase needs the word again.
- On macOS, a misheard agent name right after the word is corrected, as it is when the name comes first.
  The listener looks only for the word's exact spelling. When it wrote the word another way it corrects
  no name in that phrase, and the daemon still matches names by sound. The word itself is never
  rewritten into a name or a custom word.

**Pausing after the word.** While a message counts down, the listener ends a phrase after half a second
of silence so that “cancel” is quick. A breath after “Houston” would then split your message in two. So
a phrase that ends with only the word, or the word and a name, waits for the rest. “Houston”, a breath,
“Steve, check the build” is one message, and so is “Houston, Steve”, a breath, “check the build”.

- The rest must start within your **End-of-speech delay**, counted from the last word. You can pause more
  than once, and a cough does not end the wait.
- “Houston”, a breath, “cancel” stops the countdown.
- In a text field, a name waits where it was typed, and the rest takes its place there. If the caret moves to
  another field first, the name moves there with the rest. If it leaves for no field, the name stays where it
  is and nothing is sent.
- If the next phrase has the word itself, it is a message of its own.
- If nothing follows in time, the phrase ends as it does without a countdown: nothing for “Houston”, and
  “Not sent. Say a message after the name.” for “Houston, Steve”.
- Muting or turning voice off, turning the wake word off, choosing Push-to-talk or another microphone,
  or a listener restart drops the waiting phrase with no trace.

With no countdown nothing waits this way, because the listener already allows the whole delay.

**What works without the word.** None of these can start a message to another agent.

| When | What works |
| --- | --- |
| A message or answer is counting down | “cancel” |
| **Who is this for?** is open | A name that answers it |
| You are in a conversation you started | Everything you say |
| An inbox question or plan is focused, or is the only one open | Speech that is not addressed to an agent answers it |
| Any time | “Inbox”, and “focus Steve” for a running agent |
| No text field is focused | “Dispatch ...” and “Settings ...” |
| You opened a form by voice | Everything, until the form closes or voice filling ends |

**Recently heard** lists two kinds of phrase that did nothing, so you can see what voice wrote. A word
one letter away from the wake word records the rule `near-wake-word` (“near miss of the wake word”),
and “Houston, send that to Luna” sends the words after it. A phrase that had the word while you
were speaking but lost it in the finished text records `wake-word-unconfirmed` (“wake word not in the
finished text”), and anything it typed is taken back. Any other phrase without the word leaves no row,
no log entry and no words in the daemon’s output. That includes speech cut off by a spoken reply and
talk that runs past the capture limit.

**What you see.** While Always-on waits, every indicator reads **Waiting for "Houston"** and is drawn
quieter, with dashes where it has only an icon or a line. Hearing the word lights it as **Listening**
until the phrase ends, or for 15 seconds if its end never arrives. It stays lit through a breath during
a countdown, while the rest needs no word. Speech without the word never lights it, and it lights with
the live transcript off. The menu bar reads **Voice: waiting for “Houston”** throughout. Speaking hints
put the word in front wherever a phrase needs it, such as “Houston, Will, …” in the message box. They
keep the word while voice is muted or cannot listen, since it is needed again as soon as voice listens.
They stay plain in Push-to-talk and in a conversation.

**Practice.** [Voice practice](#voice-practice) shows the word in front of each line that names an agent.
A typed line needs it too, even while voice cannot hear you: “Echo, hello” is answered with “Start the
line with “Houston”.”

**New names.** While the word is required, in either listening mode, a new call sign or reference name is
refused when it or its first word sounds like the wake word. In Always-on, the name field shows why
as you type. An [automatic call sign](#automatic-call-signs) skips such a name. A name saved earlier
stays, and the word wins.

**Choosing a word.** Use one word, in the same form as the separator word. The page and the daemon
refuse fillers and openers, a word that ends in an apostrophe and s, and any word that sounds the same
as a voice command, the separator word, or an agent’s name or its first word. While the word is
required, a separator word that sounds the same is refused too. An everyday word is allowed with a
caution. Clear the field to restore “Houston”. A session can read and change both settings with
`mission_settings` (`voice.wakeWordRequired`, `voice.wakeWord`) and gets the same refusals.

A clash that arrives another way, such as a restored backup, does not turn the wake word off. The word
is matched before any name.

Known gap in this preview: nobody has measured it with a real voice in a real room. [The microphone
check](#wake-word-microphone-check) is needed before the feature leaves preview.

`VoiceState.wakeWord` carries the word and whether it has been heard, and is absent while none is needed.
`VoiceState.alwaysOnWakeWord` carries only the word, also while voice cannot listen, for the hints.

Three functions read the settings. Use the one that fits the question:

| Function | What it decides |
| --- | --- |
| `VoiceStateStore.wakeWordGate()` | Whether a spoken phrase needs the word. The only check that gates speech. By default it answers for a phrase still being spoken. `wakeWordGate("finished")` answers for one that has ended, which needs the word even if the mode changed while it waited |
| `VoiceStateStore.alwaysOnWakeWord()` | The word Always-on needs with the saved settings, whatever voice is doing now. For typed practice lines, notices that say what to say next, and the published `VoiceState.alwaysOnWakeWord` and `VoiceState.wakeWord`. Both are absent in a conversation, and `wakeWord` also needs voice to be listening. `wakeWordGate()` builds on it |
| `requiredWakeWord()` in `src/server/voice/config.ts` | The word while its flag and switch are on, in either listening mode. For refusing and skipping agent names |

`matchWakeWord` in `src/shared/voice-wake-word.ts` is the only matching rule. `WakePhrases` holds which
unfinished phrases have had the word, and the one finished phrase that waits for its message.
[`test/voice-wake-word-pauses.test.ts`](../test/voice-wake-word-pauses.test.ts) covers the wait.
[`test/voice-wake-word-http.test.ts`](../test/voice-wake-word-http.test.ts) sends each phrase through
the listener’s routes without the word and records every event, then sends it again with the word.

## The model step

By default, Voice offers choices for an unclear sentence. To let a model help, choose
**Settings > Voice > Names & routing > Allow model routing**. This saves the same explicit
`voice: true` choice as switching **Voice addressing** on in **Feature flags > Advanced**.
An existing explicit on still counts. The shipped default, **Enable all**, a saved or
environment key and a signed-in Codex session do not grant consent. Switching Voice addressing
off stops both Voice and model routing. Voice form fill keeps its separate opt-in.

After opt-in, a sentence the names alone could not settle goes to one model step, with a five-second budget
for the whole of it, process start included. It asks only what is left in doubt:

- **Split or mention.** “Steve, check the build, and Alice, review the PR” is one card with two
  parts: “check the build” to Steve and “review the PR” to Alice, each verbatim from the sentence
  with the joining “and” dropped. When a comma alone marks the boundary, a lone ambiguous “and”
  or “then” stays in the first message. In “Steve, echo done then, Alice, review the PR”, Steve
  receives “echo done then” and Alice receives “review the PR” after either a model split or a
  manual split pick. “Steve, ask Alice about the build” is a mention:
  the whole text goes to Steve and nothing to Alice. A name inside a quoted sentence stays in the
  dictated text. A quote around just the addressee can still start a separate command. Each possible split is considered in spoken
  order, including repeated uses of the same name. The first split determines the two messages.
  A “not sure” before that split leaves the card unsure. A sentence with more than eight possible
  split positions goes straight to manual selection, with every position available. A name shared
  by two agents counts once at each place it occurs in the sentence. A later name that only
  agents that cannot take a message answer to is not a split position, so it never reaches this step.
  On an unsure card, picking the first agent keeps the whole message with that agent. Picking a
  later occurrence confirms the split there, even when both messages go to the same agent.
  If several rows share a name, their details distinguish keeping the message whole from splitting
  at the words shown. Saying the shared name alone leaves the card unsure.
- **Who.** A first word that sounds like two names (“Steven” with Steve and Stevie on the roster) asks
  which was meant, judged by sound. If the rest of the sentence contains another possible command,
  the router settles its split points after choosing the first agent, within the original deadline. If the selected spoken name belongs to several agents, the card stays unsure. The operator can pick the intended session from the roster rows.
- **Option** questions, a loosely worded answer to a card, are part of the same contract for the
  phase that answers cards by voice.

An exact first-word name is never asked about: the model decides only split or mention, a name in
doubt and an option. The step is a ladder, and every rung's answer is checked against the
question's own choices before its confidence is read, since in the spike a model gave an option
that was not on the card a confidence of 1.0.

1. **A decision model**, when one is in use (see [Faster routing](#faster-routing)): one HTTPS
   request per batch to OpenAI Decisions (`POST /v1/decisions`, model `gpt-6-luna`) or Jev
   (`POST /v1/systemone`, model pinned to `jev-1.14.0`), carrying each question as a typed choice.
   Its two-second allowance covers the whole capture, including a follow-up split question.
   A valid “not sure”, a refusal, or
   confidence below 0.98 leaves routing unsure. An error, timeout, malformed reply, or choice
   outside the offered values falls to the next rung with the time remaining.
2. **The `voice-routing` job**, with thinking off and its own short system prompt, on the time
   left. It runs on Codex (defaulting to latest Luna, `gpt-6-luna`, floor 0.98) when every agent
   involved is a Codex session, on Claude (defaulting to latest Haiku, `claude-haiku-5-5`) when
   every one is a Claude session, and otherwise on the provider chosen for **Voice routing** (or
   background jobs) in **Settings > Models** (defaulting to latest Gemini Hydrogen,
   `gemini-4-hydrogen`, on Gemini). The model can be overridden in **Settings > Models** or via
   `MISSION_VOICE_ROUTING_MODEL`. The Haiku rung is **off**: its retest
   passed on accuracy and missed the five-second deadline once in 60 calls (see
   [the spike findings](voice-spike-findings.md#s7-addendum-haiku-retest)), so a sentence to
   Claude sessions skips this rung. Luna is never used in its place.
3. **None**: the daemon marks the card `unsure` and includes the candidates for an operator
   pick. A missing key or a disabled rung follows this same path.

The daemon opens the card at once and puts it in the cancel order, so “cancel” stops it while the
step runs. It is published as `resolving` only once the step has taken a second. When the step
answers, the card keeps its place in the cancel order and becomes `pending` (one target, or
two parts for a split, with the ordinary cancel window) or `unsure`. Picking a split requires
both captured sessions to still match the roster. An answer that comes after the budget, or after the card was
cancelled, is dropped: nothing is ever sent late. Once a split is confirmed, the daemon checks
each captured session immediately before delivering its part. Addressed stops interrupt as soon
as the split is confirmed. Ordinary message parts keep their cancel window and delivery order.
Cancelling the remaining message marks that part as cancelled. The card shows the other
recipient's stop as in progress until its result arrives. If a session
has left or been replaced, the other recipient can still receive their part. Recently heard
lists each recipient and delivery result. The card carries the worse of the two outcomes.
The `detail` also says which rung answered and what it decided, for example `job on codex answered: split`.

Phase 4 publishes these outcomes through `voice_card` and the `voiceCards` snapshot. The confirmation card draws the on-screen candidate picker, the stopped resident and finished
session with their respective actions, the message held behind a blocking question, and the
two-message split or one-message mention. A finished session opens a separate follow-up
draft on its repository. Reopening regular Dispatch restores the operator's original draft.
The unsure card offers clickable candidates and a Recently heard link. Spoken responses follow
the [Voice Response Options plan](plans/voice-spoken-responses/phased-plan.md). The roster
in Voice settings lists addressable agents independently of these outcomes.
[Selected routing-exceptions mock-up](plans/voice-addressing-for-agents/mockup-routing-exceptions.html#b)
· [Phase 6 outcome cards](plans/voice-addressing-for-agents/phase-6-confirmation-and-outcome-cards.md)
· [Phase 12 floating surfaces](plans/voice-addressing-for-agents/phase-12-floating-surfaces-and-ask-aloud.md)

For what each model receives, see [Voice routing in the Security guide](security.md#voice-routing).

`MISSION_VOICE_OPENAI_DECISIONS_URL` and `MISSION_VOICE_JEV_URL` replace each provider's base URL
(`https://api.openai.com`, `https://api.typesafe.ai`) for a test server or a gateway. The end-to-end
suite points both at a closed loopback port, and its daemons never inherit `OPENAI_API_KEY` or
`TYPESAFE_API_KEY`, so no spec reaches a real provider; a spec that drives the rung serves both
endpoints with `startDecisionServer()`.

## Push-to-talk conversations (preview)

Turn on [Push-to-talk conversations](feature-flags.md#push-to-talk-conversations)
in **Settings > Feature flags**. Make sure **Voice addressing** and **Spoken inbox
announcements** are on. In Voice settings, choose **Push-to-talk**, register
a shortcut, turn on **Speak replies aloud** and download the Mission Control voices.
Connect the desktop listener and allow microphone access. The session needs its own
available, unmuted speaker. The session toolbar shows why a call cannot start.

Hold the shortcut, say “talk to Finch” or “Finch, let’s talk” and release.
Use the whole phrase on its own. Voice skips leading fillers in “Um, hmm, Finch, let’s talk”.
“Finch, let’s talk about the build” is an ordinary message.

You can also open a running session from Console or Board and select **Conversation**
beside its speaker. The button works even without a call sign. Listen for the introduction.
The status line names the recipient in each window. Say “talk to Luna” or “Luna, let’s talk”
to switch, or select the other session's button.

If either command matches an ambiguous or unavailable call sign, Voice leaves the
current conversation in place and sends nothing.

For “Hmm Finch, let’s talk”, Voice tries **Finch** first. Only when Finch has no
match does Voice try the exact call sign **Hmm Finch**.
Say “talk to Hmm Finch” to choose the full name when both exist.

Voice first checks whether the words after “talk to” match a call sign. If they don't,
it still checks the name-first form. “Talk to Finch, let’s talk” can therefore reach
an agent named **Talk to Finch**. If neither form matches, the current session gets the
whole message, such as “Talk to the team.” Closing a window or staying silent does not hang up.

While you're connected, Voice sends ordinary speech as one message as soon as you
release the shortcut, with no cancellation countdown. Voice handles start, switch and
end commands without sending them as messages. “Steve, check the build” goes to Finch,
including Steve's name, until you switch. A focused draft stays intact.
A busy session can take a follow-up while it works. You hear a
queue notice only if the follow-up is still waiting when Mission Control hands
the audio to the listener. If the agent has already read the message or you’ve
recalled it, Mission Control skips the notice.

You can [answer ordinary questions aloud](#spoken-answers-in-a-conversation).
Approvals stay in the attention inbox. Other sessions stay silent by default.
Press the shortcut during playback to stop the line and begin the next hold once
the listener confirms silence. Work continues.

Say “end conversation”, select the active button again or choose **End conversation**
in the status line. Dictation and ordinary routing resume. Mute, detection of a phone
call, loss of the session, speaker or listener, disabling a prerequisite, switching off
the preview or restarting the daemon also ends the conversation. Start again explicitly.
An accepted message can still arrive after hangup if the session is doing the same work.
If the work episode changes before delivery, the message fails instead of going to the new episode.
Unplayed conversation lines are
discarded and never enter the held calls list.

### Always-on listener qualification

**No bundled audio route has passed live qualification yet.** The Conversation control
explains when a listener cannot isolate speech and points to **Push-to-talk** in Voice
settings. Your saved mode stays unchanged. Ordinary Always-on dictation and the standalone
Sherpa listener continue to use the configured silence delay.

Protocol 4.5 accepts a supervised FluidAudio listener that explicitly reports
`near-end-v1` for the selected input and current output. The native prototype compares
microphone frames with a synchronized playback reference, classifies the remaining
signal locally and keeps up to 480 ms of opening audio in memory while the first
part loads. Speech that starts during loading must continue past the first
physical playback start to interrupt the reply. The listener stops the player
locally. Between parts it keeps the same tap and grant, so speech confirmed
in the silent gap can cancel the rest of the reply before the next part starts.
Speech that begins in one part can also interrupt the next. The player reports the last part
that actually started, even if the next part is loading. The daemon checks the
listener, call generation, grant, job, part and physical times before admitting
the turn. The listener keeps the opening audio while the daemon acknowledges
the end of playback. Even a turn that finishes during that wait is delivered
only after the same call and capture grant resume. Changing the route ends the call.

In an active Always-on conversation, clear endings close after about one second of
silence. For an uncertain ending, Voice may send the last few words (up to 120 characters)
to a configured decision provider or eligible signed-in runner. This can consume API
credits or subscription usage even with recipient routing off. The check gets no
audio, session list or earlier dialogue. The active call status shows this disclosure
even when you start the call by voice. The check only decides whether to wait. It uses
the Voice model opt-in, provider order and availability checks. With Decision provider
set to Off, no opt-in, an uncertain answer or a timeout, local capture allows about
2.5 seconds of silence in total. Resuming speech cancels the check. A key release
in Push-to-talk never requests a pause check.

Before enabling a model pair and OS build, compare speaker-only playback with a
nearby speaker on both speaker and headset routes. Include soft initial consonants,
short “yes”, overlapping speech, assistant echoes, coughs, music, background noise
and route changes. Report only aggregate counts, missed speech, false stops, retained
first words, actual pause durations and onset-to-local-stop median and p95 per route.
Require zero echo turns or negative-clip stops and target p95 at or below 250 ms.
Automated fixtures do not qualify hardware.

### Spoken answers in a conversation

In Push-to-talk or qualified Always-on, listen for the active session to ask a
new inbox question. Voice identifies the speaker and ensemble member, then
reads choices in groups of up to three. Wait for the last group to finish.
Voice repeats the question after the first two interruptions. If you
interrupt a third time before the question finishes, Voice stops asking
and leaves it pending in the inbox. You can put the dashboard away.
Other sessions and focused cards cannot take your answer.

Say “let’s go with green”, “option B”, or give a short answer to an open
question. For a custom answer on a choice that allows one, say “my answer is”
and your words. Say “repeat” to hear the question again or “let’s discuss”
to hear available short, safe details. Voice keeps that discussion local to
the question. It doesn't start another task or ask a model to choose for you.

Voice reads the proposed answer back. **Say “yes” separately to send it.**
You can press the talk key or start speaking in Always-on as soon as readback
starts, even if you cut it short. A press or onset before that point cannot
confirm. If you chose an option called Yes, confirm it with a second yes.
Say “no, use blue” to replace the answer and hear a fresh readback.
Stopping playback alone sends nothing. The usual cancel window never submits
a conversation answer, even when set to zero.

Say “cancel” or “no” during readback to leave the item pending. You can
also edit the answer, cancel Voice or submit manually in the attention inbox.
Voice leaves your draft alone. If cancellation fails while the question is
waiting, choose **Retry cancellation**. If Voice has started asking it, choose
**Cancel voice answer** or end the conversation. The exchange expires after 90 seconds. A
changed question, a different work episode, a lost speaker or listener, mute,
switching sessions and ending the call all invalidate the proposed answer.
Only a successful inbox submission earns “Answer sent.”

Voice accepts simple information requests and direct preferences such as
“Do you prefer dark mode?” with Yes and No. For a list of choices, Voice
checks every label and any accompanying detail. A direct question such as
“Which city?” can offer short names such as “Boston” and “Seattle”.
The same applies to technical choices such as frameworks, libraries and
package managers. For “Which framework should I use?” with React and Vue,
say “Vue”, listen for the readback and say “yes” to send it. Say “let’s
discuss” to hear short details such as “Progressive framework.” Voice
reads some familiar package names aloud with the punctuation spelled out.
For example, “Next dot J S” selects “Next.js” and the inbox keeps the
original spelling. For a generic question such as “Which option?”, Voice
needs to recognize the values themselves, such as “Light blue”, “SQLite”
or “United States”.

Questions asking permission to act or leaving the purpose of a Yes unclear
stay in the inbox. Voice also checks the background and choices before
speaking. If a label says “Format disk” or the background says “Reinitialize
the selected database”, answer the whole question in the inbox. Voice
accepts only short descriptions it recognizes, so even a harmless question
with unfamiliar background or option details can need a manual answer.

Private announcements keep questions in the inbox. Plans, approvals,
workflow recovery, pane dialogs and other protected decisions still require
their usual controls. If a question or readback cannot be spoken safely in
full, use the inbox. Voice keeps the exchange in memory and omits the words
from global Voice state and live captions. Submitted answers enter the usual
review history. Turning the preview off discards any pending proposal and
restores ordinary Voice routing.

### Conversation routing

Calls stay with the selected session by default. For an occasional question from
another session, turn on **Settings > Voice > Listening > Conversation routing**
with the conversation preview active. Only you can turn it on. This machine keeps
the choice outside settings backups. Turn the same switch off to discard any held
message, stop guest playback and return without submitting an answer.

With inbox question announcements enabled and private announcements off, you can
hear “Steve has a question” between turns. Voice offers only fresh ordinary questions
from available, unmuted speakers with call signs. It remembers up to two fully heard
alerts for up to 45 seconds. Reports, protected decisions and old inbox items stay silent.
A name in an instruction such as “Steve, check the build” still goes to Finch.

After an alert, say “What does he need?” or give a possible answer. Wait for
“Finch or Steve?” Say one name. **Finch** sends the original words once.
**Steve** opens just his question. Listen through the last choice, then give a
fresh answer and confirm it with “yes” once readback starts. Say “cancel” to
leave the question in the inbox. You hear “Back to Finch” if Finch is still
available. An explicit “talk to Luna” switches the call instead. An unclear
recipient choice prompts again within the same 20 seconds. Expiry discards the words.

With [model routing](#the-model-step) allowed, a possible switch can share your
current words and the order of anonymous alerts. **Automatic** starts with the
first available key in the [Decision model order](#faster-routing). If that API
fails, Voice may send the same words to the other configured API for this decision.
Both OpenAI Decisions and Jev can charge for their requests. Choosing either by
name limits API requests to that provider.

If no eligible API is available or the requests fail, an eligible signed-in Codex
runner can receive the same words and use your subscription. An uncertain answer
ends the lookup. Voice allows up to 900 ms for the whole decision.
**Decision model > Off** keeps this choice local and skips Codex too.
The Always-on pause check is separate.

No provider has qualified for automatic handoff. A confident result can put a
name first, but Voice still asks you. Before enabling any provider and model pair,
measure calls per turn, latency distribution, abstentions, correct handoffs and
wrong deliveries on held-out dialogues covering pronouns, mentions, simultaneous
requests, unavailable speakers and changes of mind. Require zero wrong sends and
report both the sample size and the fraction handled automatically.

### Conversation delivery and privacy

Voice owns one in-memory recipient, work episode and listener generation. The press
and onset belong to that generation through key-up and decoding. The ordinary outbox
keeps the original words. Each still-current delivery adds guidance for this turn only,
including **Your name** when set. Joining produces no agent work. A busy introduction
uses the session's working state. The selected Voice mode controls microphone access.

The session writes its full reply and one standalone `<spoken>…</spoken>` paragraph.
The listener hears up to three short sentences and 25 words, even with ordinary direct
answers disabled. The daemon checks the authenticated proposal against the native final.
If the proposed block is missing or invalid, the same session gets one summary correction
through `spoken_reply` before sealing its final. This avoids a separate tool-capable
work turn. A failed correction produces a brief failure cue. Unverified prose never
plays. Interrupted lines do not replay. Ordinary Recently heard, heard-log and written
reply filing settings still apply.

## Spoken delivery

### During a conversation

A busy session can take a spoken follow-up immediately when its runtime supports
steering. Only the first queued message can do this, and only in the same call,
session, work episode and running turn. A pause, an outstanding tool call for review,
a dialog or a delivery hold still takes precedence. Terminal sessions wait for idle.
Conversation never interrupts the agent or expedites an ordinary spoken message.

The outbox tries the original row once. If the agent declines before accepting,
the same row waits for the session to become idle. If acceptance
is uncertain, check the session before retrying. A restart does not resend a
possibly accepted message. A steer earns its sent receipt when a matching user
record appears in the native transcript. If the SDK queues the follow-up, its
receipt stays queued across the current turn's end. The matching record binds
the follow-up to the turn that reads it. If that turn ends without a match,
Mission Control reports unconfirmed delivery and does not resend the message.
**What the agent received** shows the guidance separately from your words.

A working greeting counts as the start. For new work you can hear a start,
a blocker or request for input, and the result. Quick answers can finish before
the start plays. When a decision needs manual input, Voice directs you to the inbox.
A delivery receipt alone leaves the end-of-turn notice enabled. Each completed
turn gets a brief wait for a verified final, even if the next turn starts
immediately. The neutral notice says only that the turn ended. If the speech
queue refuses it, Mission Control retries once automatically. After that,
a session update can prompt another attempt while the call stays connected.

Each turn has one spoken outcome. The first verified final the speech queue
accepts takes precedence over progress and can replace the neutral notice
until the listener receives that notice for playback. A pending summary
correction gets time to finish first. If it times out and the queue accepts
“I couldn’t get a spoken answer,” that recovery cue becomes the turn’s outcome.

Once the queue accepts a final or recovery cue, or hands the neutral notice
to the listener, later replies for that turn stay in writing, even if verified.
If the queue refuses the final or recovery cue, the neutral notice remains
available. You can still hear the notice if the accepted audio expires before
handoff while the call stays connected. Capacity retries continue the same
work. Repeated events and interrupted audio do not replay.

If you switch sessions before a turn’s outcome reaches the listener, returning
to that session during the same call can restore the neutral notice. Ending
the call discards pending notices.

For a concrete milestone, the agent can use `spoken_reply` after its work-start
receipt, with the same request ID, `kind` set to `work`, and `final` set to false.
The `update` object carries `event` set to `progress`, a stable `milestone` key for
the change and a single marked `spoken` line under the same limits as a final.
The daemon checks the caller and native request again before handoff. It accepts
at most one new milestone every three minutes per work cycle, including across
a switch away and back. A new cycle starts with a fresh clock and can report
the same milestone again. Within a cycle a new key alone cannot repeat a line. The recent keys
and wording are compared by digest. Without live attribution you hear only
state-based cues. No transcript scan turns unmarked prose into an announcement.

### Outside a conversation

An idle agent starts a turn. A busy agent receives the message after its current turn ends.
Only non-spoken outbox rows offer **Steer now** and **Interrupt and deliver**.
When the agent is waiting inside a question or plan form, spoken delivery files the ask and releases
the tool call with its receipt. The message lists the agent’s open questions. A filed plan still gates
work on the plan. If any waiting child lacks conversion support, its call stays open and the message
waits behind it. Typed messages leave the call open. A hibernated task resumes its
conversation before the daemon queues the message. Messages that arrive while that task is waking
share the resume. Each message still has its own outbox row and receipt. Recently heard and the card show `queued` (or
`held` for a blocking question, including after resume) until the outbox confirms the handoff.
Replaying a capture while its outbox row exists reuses that row for the same conversation and spoken words.
Confirmation changes the outcome to `sent`. Recalling an unsent message changes it to `cancelled`.
An outstanding card still receives that outcome after its entry leaves Recently heard.
Once the outbox row has committed, the message counts as queued. If a later step of the handoff
fails, such as refreshing the session or filing a waiting question, the card and Recently heard
still show `queued` rather than `failed`. The row still delivers, and its receipt settles the
card, so such a message is never [resent](#resending-a-lost-message) while its row is still
on its way. A failure before the row commits is still `failed`, and its words can be resent.
If writing the delivery receipt fails, the card keeps its queue status while the daemon retries
the database write. A successful retry publishes the receipt without sending the message again.
A confirmed transport refusal requeues its outbox claim and withdraws its transcript reservation
in one transaction. If that write fails, the daemon retries the transaction without resending.
If transcript preparation fails before delivery, the daemon counts the attempt when it can
commit the queue update. After three failed preparations it reports the failure, releases
Foreman, and lets the following message proceed.
A stopped agent receives nothing. The
dashboard identifies the stopped agent and suggests relaunching a resident or starting a
follow-up task. A follow-up opens a separate Dispatch draft for the finished task’s repository.
If you exit the See the work tour during the repository lookup, the draft opens when the lookup
finishes. An already open follow-up stays available after tour exit.

At the first delivery attempt, the daemon sends your words with any open questions and
unseen-report reminders for the agent. Retries keep those words and the same context.
To request a report, include the request in your message. The conversation labels your words
**Spoken**. Open **What the agent received** to read the delivered payload.
After an SDK send is acknowledged, or an uncertain send is abandoned after a crash, the daemon
allows 24 hours for the client message ID and matching words to appear. Hourly cleanup checks live and persisted
conversations and the custom transcript paths saved at handoff. If the harness cannot discover a
default path, cleanup can still check the saved files. A missing saved file keeps the scan incomplete.
Cleanup scans from the beginning because a rewritten transcript can move a receipt.
It removes an unmatched payload only after reading the whole file. If the transcript is missing,
unreadable, or changes during the scan, cleanup tries again on a later sweep. If a runtime exits
mid-record, cleanup checks every complete record and reads through the unfinished line to EOF.
It waits until that file revision is at least 24 hours old before expiring unmatched receipts.
If a complete record exceeds the parser budget, cleanup can observe later receipts but keeps
unmatched payloads because it could not check that record.

A terminal delivery records the native file identity and a digest of the bytes through its delivery
offset. A worker hashes the history before the paste. The daemon checks the file revision and
the outbox claim at handoff. A matching native turn must have a timestamp at or after handoff,
within the 24-hour window, and the saved prefix must still belong to the file. A record outside
that window can precede a buffered turn inside it, so the reader checks each candidate.
Opening or updating a conversation searches
for an unbound receipt only when the displayed records could contain it. A later copy still
checks the history from handoff so the first eligible turn keeps its disclosure. If the reader
skips an oversized record, a later text match stays unlabelled. The daemon checks again when the
transcript changes. An exact SDK receipt can still identify its own record. If the proof worker
is unavailable or the record changes during verification, the dashboard shows the native transcript
and continues streaming new turns. It retries the disclosure in the background, including for pages
the operator scrolled back to. SDKs that accept client message IDs use that receipt.

Sending a typed, delegated, or review message leaves spoken transcript scans to the prepared
handoff, conversation reader, or cleanup. When a parser generates a different ID on a later
read, the daemon can identify the spoken turn by matching text and time only if the match is
unique in the file and occurs at or after the saved handoff offset.

A confirmed terminal delivery has a 24-hour window to match its transcript turn. Cleanup makes
one final binding pass and deletes the payload if it still has no match. If the transcript stays
unavailable, cleanup keeps the unbound payload for the daemon's orphan retention period (seven
days by default). A bound disclosure stays available in the conversation.

## Resending a lost message

When a voice message reached nobody, say **“send that to Luna”** and Mission Control sends the
words of that earlier message to Luna through the ordinary [spoken delivery](#spoken-delivery)
path. It is part of the `voice` preview and has no flag of its own. It works with every listener
backend and through `POST /voice/utterances` text. There is no click path: Recently heard rows
offer no actions.

**The command.** The daemon reads a whole utterance made of, in order: up to two openers or
fillers (“okay”, “so”, “um”); a verb (send, resend, re-send, re send, the recognizer's “we send”,
forward, pass); an object (that, it, this, that message, that last message, the last message, my
last message, my message, the last one, my last one, what I just said, what I said); an optional
particle (over, on, along, across); “to” and one recipient of one or two words; and an optional
tail of up to three words from please, instead, now, again, too, as well, for me, thanks and thank
you. Fillers may stand between any two parts, and commas and sentence marks between words are
ignored, so “send, uh, that to Luna” and “Resend that, um, to Luna.” both match. No model reads
the command (`recognizeResend` in `src/shared/voice-resend.ts`).

It is read right after a bare “cancel” and before every name rule. Anything else routes exactly as
before:

- An utterance whose first word (or first two) is exactly a roster name is a message to that
  agent: “Steve, send that last message to Luna” goes to Steve. A first word that only sounds like
  a name does not stop it, so with Cindy on the roster “Send that to Luna” is a resend rather than
  a message to Cindy by sound.
- A quoted command is text, as a quoted “cancel” is.
- Any word after the recipient outside the tail list leaves the utterance as it is: “send that to
  Luna and tell her to hurry” is not a resend, so no words are dropped silently.
- While a text field has focus the words are dictation.

The recipient is matched the way an opening name is, exactly or by sound. Several agents for the
name, or a name one letter from exactly one agent (“Bill” with Will), open a **Who is this for?**
card headed “Resending your last message”. A recipient no agent answers to is listed in Recently
heard as `resend-no-recipient` with no card in Always-on, so ambient “send it to me” opens nothing;
in a push-to-talk hold it shows “Not sent. No agent answers to “Orion”.”

**Which message.** The source is the latest message in Recently heard heard at or before the
command, in memory only. The heard log on disk is never read. A message is an entry the router
treated as one: an addressed message or stop, an unaddressed utterance, a near miss, an unsure or
recipient card, the push-to-talk “Not sent” notice for a hold nobody could be offered, or a
push-to-talk “Not sent” row that kept its words, such as a hold whose grant changed mid-hold.
Commands, picks, answers, plan-form fills, inbox actions, notices and resend commands are passed
over. That entry is then judged in this order, and the first rule that applies decides:

| Rule | When | Notice |
| --- | --- | --- |
| `resend-nothing` | Recently heard holds no message | “Nothing to resend. No unsent voice message since Mission Control started.” (or “since Voice was turned on”, “since Recently heard was cleared at 14:03”, or “in Recently heard” once its messages have aged out of the 50-entry list) |
| `resend-stop` | It is an addressed stop | “Not resent. Your last message was a stop. Say “Luna, stop” to stop Luna.” |
| `resend-in-flight` | A part is pending, resolving, queued or held, or a split card waits. A card counting down only to agents that cannot receive it (stopped, as delivery would find them now) is not in flight: its words are resent | “Still on its way. Your last message is counting down to Steve. Say “cancel” first, then send it again.” |
| `resend-duplicate` | It already has a resend choosing, counting down or delivered | “Already resent. That message was resent to Luna 20 seconds ago.” |
| `resend-delivered` | Every part was sent | “Already delivered. Your last message went to Steve. Nothing was sent to Luna.” |
| `resend-two-parts` | Two parts were not delivered | “Not resent. Your last message had two unsent parts. Say each again.” |
| `resend-expired` | It was heard more than two minutes before the command | “Nothing to resend. Your last unsent message is from 3 minutes ago. Say it again.” The words stay on the card |

Age is judged last, so a delivered, in-flight, stopped or already resent message is never reported
as too old. Restarting, turning Voice off and Clear in Recently heard each end what can be resent.

The words sent are the original message words with the spoken address removed:

| Undelivered message | Words resent |
| --- | --- |
| Not routed (`no-name`) | The whole utterance. One or two fillers alone (“Um.”) carry no message and are passed over |
| Near miss on the first word | The utterance after that word |
| Push-to-talk “Not sent” (no recipient running, or the cards full) | The whole utterance |
| An open **Who is this for?** card | The message it holds. The card closes as cancelled, “Resent to Luna” |
| Cancelled, failed, not running or unavailable | The card's message words |
| A card still counting down to a stopped agent (“Nova, check the build” with Nova stopped) | The card's message words. That card ends at once as not running, “Nova isn't running. Nothing was sent.” |
| A split with one part sent | The undelivered part's words |

**The card.** A resend card reads “Resend to Luna”, the words, and one line on where they came
from: “Heard 40 s ago · first for Steve, who isn't running” or “Heard 25 s ago · not routed”. It
is an ordinary pending card: Cancel, Send now and a spoken “cancel” stop or send it, and it takes
one of the 50 card slots. It always counts down, with the Cancel window or for four seconds when
the window is Off, because the daemon chose the words and you have not seen them yet. Mission
Control speaks nothing new. Its settled receipt carries a **resent** tag. Delivery is the ordinary
spoken path, as a spoken message's is: an idle agent starts a turn, a busy one queues it, a waiting
question converts or holds it, a hibernated task resumes, a stopped agent shows the not-running
card, and Foreman's hold applies. The agent receives exactly the words, plus the open-questions and
unseen-report notes any spoken message gets. Nothing tells it the words were resent. Its
conversation shows them with the ordinary **Spoken** mark. After a restart a held resend restored
from the outbox is drawn as an ordinary held card.

**Editing it before it arrives.** A resend, like any spoken message, that waits in a busy agent's
queue can be pulled back into the conversation's composer with **Edit** or Up Arrow. Sending that
draft, edited or not, is still your voice request: it goes out as a new `voice:` outbox row with
the voice answer policy and the **Spoken** mark, so the agent's `spoken_reply` finds it and its
answer plays. The draft carries the recalled row's id (`recalledTurnId` on `/send` and `/inject`),
and the daemon honors it only from the dashboard, once, for the conversation the row was queued
for (`PendingTurnManager.submitRecalled`). A recall the daemon no longer remembers, because it
restarted, more than 24 hours passed, or 200 newer recalls followed it, sends the draft typed. A recalled typed message stays typed.

A source has at most one resend that is choosing a recipient, counting down, queued, held or sent.
A retried capture of the command reuses its outbox row (`voice:<command capture id>`), and a second
command is refused as `resend-duplicate`. Whenever a resend is cancelled, fails or finds its agent
not running, at any point, including a queued or held resend recalled later, the source is free for
another try, so relaunching a resident and saying the command again works while the message is
under two minutes old. The resend card keeps its own copy of the words, so a source that leaves the
50-entry list while its resend counts down still sends the same words, and can no longer be resent.
Clear in Recently heard leaves an open resend card to deliver; turning Voice off cancels it.

**Recently heard.** The command's row reads **resend command** under Decided by and, under its
words, “Resends “check the build”, heard 40s ago”. The source's row adds “Resent to Luna 4s ago”
under its outcome (“Resending to Luna” while the card counts down). The tray popover shows the same
lines. Refusals are listed under their rule: nothing to resend, too old to resend, already delivered,
still on its way, already resent, a stop is not resent, two unsent parts, no such recipient.

**Privacy.** Nothing new about speech reaches disk and there is no schema change. The command is a
Recently heard entry like any other, so the [heard log](#the-heard-log) keeps it under its existing
rules and columns. The links between a command and its source live in memory only. The resent words
are written once, in the spoken outbox row and the delivered turn, exactly as a routed message's
words are. No decision model or routing job is asked.

**Recognizer spellings.** The second test in `e2e/specs/voice-resend.spec.ts` speaks the corpus's
resend and none phrases (`test/fixtures/voice-resend-corpus.ts`) in two macOS voices through the
production listener and writes how each was transcribed and routed. It needs the installed models
(`MISSION_LONG_VOICE_MODELS`) and skips without them. As of December 7, 2026, when the resend
command shipped (pull request #2048), it had not been run: the Mac the change was written and
verified on had no speech models installed, so the test skipped there and in CI. The measured
spellings and hit rate are still to be recorded here, with the date, models and voices of the
run. Phrases the grammar misses route as before, and the heard log shows them, so the grammar can
be widened from real data.

## Voice practice

Voice practice is a hands-on tour of everything voice does with an agent, on a page of its own at
`#/voice/practice`. Start it from **Explore Mission Control**, from the tour shortcuts in Settings, or
with **Start Practice voice** in the palette. All four paths check the same live Voice state before
starting the practice agents.

### Get ready for voice

If something is missing, **Get ready for voice** shows what to do next. **Open Voice setup**
takes you directly to **Settings > Setup > Voice**, even when Voice is off. Choose **Turn on
Voice addressing** there to enable it in all windows with your saved listening mode. The same
pane then shows **Download** for a missing speech model and the **Microphone access** check.
You can also return to practice without changing anything. Live desktop capture uses FluidAudio on Apple silicon
with macOS 14 or later. [Sherpa](#the-speech-model) accepts recordings only.

The page waits for the dashboard snapshot, model verification, a listener with the model
loaded and microphone permission, and a confirmed shortcut if you use Push-to-talk. The
listener reports its own microphone permission in `VoiceState.listenerMicrophone`. When the
daemon blocks capture because the desktop app reports a denial, the card shows the System
Settings remedy alongside any separate listener requirement. Otherwise the desktop report
is a fallback when the listener has no permission report. A desktop grant alone cannot
authorize capture.
If macOS has yet to ask for permission, choose **Ask macOS** in Voice setup. A device
restriction requires an administrator. For a denial, allow access in **System Settings**.
While the listener is waiting for microphone access, the status line shows **Not listening**
and opens Setup. The composer hides its spoken-name hint until the listener has access
and Voice is listening again.
A download, a slow check and a listener still loading
the model each have their own status. The page follows live updates and starts practice when
ready. Opening the card makes no changes, requests no permissions and launches no agents.

You can skip **Optional preferences** to keep your saved choices. Select **Listening mode**
or **Speak replies aloud** to open and highlight that control in **Settings > Voice**, even
when Voice is off. If the saved choices can’t be read, choose **Try again** or continue
with required setup. You can return without making changes. To edit a choice while Voice is
off, select **Turn on Voice addressing** there. The same control opens for editing.
A muted microphone or a call pause keeps typing available in a configured tour. If the
listener disconnects or loses microphone access during practice, the instructions switch
to typing. During a Push-to-talk hold, the status line can show another reason the hold
is blocked. Practice keeps the typing box open while permission is pending. When access
returns, the speaking prompts resume on the current step with the same practice agents
and saved progress. On **Make it yours**, you can choose **Finish** without speaking.

**Return to voice practice** stays in the Settings sidebar across categories and a reload in
the same tab, even after the tour picker closes. It returns you to the exact step you were
viewing, including a step you revisited with **Back**. The tab keeps this destination in
`sessionStorage` separately from saved progress. Leaving for the fleet clears the return
button. **Voice settings** is available from every step.
Returning after **Finish** keeps the tour finished. If the agents couldn’t be closed,
the warning and **Close them again** remain available after a Settings visit or reload
in the same tab. If you reload before cleanup finishes, the page reports that it could
not confirm closure. A retry targets only that run and its agents.

### Practice steps

The page asks for one thing at a time.

1. **Say the name first.** "Echo, hello". The step first shows how voice listens, Always-on or
   Push-to-talk, with Settings > Voice's own Listening mode control and, in Push-to-talk, its
   hotkey row, so the key can be bound before practising.
2. **Cancel before it sends.** "Echo, test", then "cancel" while its card counts down. In
   Push-to-talk the step says these are two separate inputs, one press of the key for each.
3. **Focus, then dictate.** "focus Echo" puts the caret in the page's message box, then a short
   spoken draft is typed there and Enter or the box's **Send** button sends it.
4. **Hear the answer.** "Echo, what time is it on the moon? Answer aloud." Echo's written answer
   appears on the page. With [Direct spoken answers](#direct-spoken-answers-preview) and Speak
   replies aloud on, you also hear it.
5. **Rescue a lost message.** "Nova, check the build" reaches nobody, then "send that to Echo"
   [resends it](#resending-a-lost-message).
6. **See what voice heard.** Recently heard is shown on the page. **I found it** goes on.
7. **Two messages in one breath.** "Echo, one, bagel, Echo, two", with the
   separator word from Settings > Voice. In Push-to-talk a bold note says the separator is an
   ordinary word there, and to skip this step.
8. **Answer a question.** "Echo, ask me a question" files a real question. The inbox opens with it
   selected, and "option B" [answers it](#answer-a-question-by-voice), or choosing Blue and
   submitting does. A practice agent's question takes the option alone even with
   [card fill](#card-fill-without-a-name-preview) off. Once Echo has the answer, the inbox closes
   and the page goes on to the last step.
9. **Make it yours.** A pointer to Settings > Voice and to call signs. **Finish** closes the
   practice agents.

### The practice agents

Starting a ready practice run launches two real chat tasks. Both carry the `tour-demo` and `voice-practice`
labels, a fixed title for their role, and an intent that starts with
`[Mission Control voice practice]`. All three marks must agree (`voicePracticeRole` in
`src/shared/voice-practice.ts`). They run on the Claude Agent SDK runtime, but the binary the SDK
starts is `dist/server/voice-practice-agent.mjs` (`src/server/voice-practice/agent.ts`), a scripted
player that speaks the same stream-json protocol and answers with fixed sentences
(`agent-script.ts`). No model runs and nothing the operator says costs tokens. The question card
and the spoken reply go through Mission Control's own MCP server, started from the `--mcp-config`
the SDK passes, so they are the real ones. The player writes its transcript where Claude Code
would, under `~/.claude/projects/` in the daemon's home, so the dashboard reads it like any other
session's.

**Echo** answers, focuses and asks. **Nova** says hello and is then stopped by the daemon, so the
roster lists a name that is not running for the resend step. The daemon stops Nova's session once
its launch is recorded and its greeting has ended, the way the operator's Stop does. A player that
left on its own could beat the dispatcher's bookkeeping, and a launch that ends before it is
recorded is a failed launch with no session, which the roster would not list. A chat whose agent
went away settles as `failed`, and Nova does too.

Echo and Nova (`VOICE_PRACTICE_CALL_SIGNS` in `src/shared/voice-practice.ts`) are reserved for the
practice agents. Only a practice agent answers to either, so the practice always launches Echo and
Nova and never has to pick another name or refuse to start over one:

- No other task is given one, automatically or by hand, and no resident takes one as its reference
  name (see [Call signs](#call-signs)).
- A practice agent is one because the practice start created it
  (`TaskManager.createVoicePracticeAgent`, the only creator allowed to write the practice
  identity). Copying its labels, title and intent does not make a task one: the Dispatch form,
  `POST /api/tasks`, MCP `create_task` and every other creator are refused with "Only voice
  practice creates its practice agents. Start Practice voice instead, or remove the voice-practice
  label." (`VOICE_PRACTICE_IDENTITY_REFUSAL`), and so is an edit that would give an existing task
  that identity. So a task that reads as a practice agent, and answers to Echo or Nova, is one the
  practice launched.
- The roster never lists anything but a practice agent under one, whatever its state: not a task
  that held the name from before the reservation, and not a resident whose reference name or,
  lacking one, profile name it is. A resident's reserved reference name gives way to its profile
  name on the roster and its card; a resident named only Echo or Nova answers to nothing until it
  is given a reference name.
- A task that is not a practice agent and still holds one from before the reservation
  (`heldPracticeCallSign` in `src/shared/voice-practice.ts`) is never renamed on its own, so an
  agent the operator is working with never changes name mid-work. It keeps the stored name and
  keeps working, but it does not answer to the name: the roster leaves it out and its card and its
  inbox row show no call sign. A failed chat's retry, filed as a new task, launches with a fresh
  automatic name instead; a backlog task retried in place is the same row, so it keeps the held
  name and still answers to nothing until it is given a new call sign.
  Settings > Voice, under "Who you can address", and the practice page say so for each unfinished
  one: "“<title>” was named Echo before Echo was kept for voice practice. It keeps working, but it
  does not answer to Echo until you give it a new call sign." Its **New call sign** button
  (`POST /api/tasks/:id/call-sign/replace`, `TaskManager.replacePracticeCallSign`) gives it a
  fresh [automatic call sign](#automatic-call-signs) chosen the way a launch chooses one, or none
  when no distinctive name is free, and says which. The route answers 409 for a task that holds
  no practice name and 404 for no such task. The work itself is untouched: a call sign is
  annotation. The name is chosen again in the same step that stores it, so two presses at once, or
  a launch in between, never leave two agents with one name. The button waits 30 seconds
  (`PRACTICE_CALL_SIGN_REQUEST_MS`); only the daemon's own refusal says the task kept its name, and
  a request that got no answer says the change could not be confirmed, since the list drops a task
  once it has a new name.

A practice agent the practice closed (`done` or `cancelled`) leaves the roster at once rather than
after the day a stopped agent's name is normally kept.

### Steps, progress and typed lines

A step passes on what the router itself recorded in Recently heard: a delivered message to Echo,
a cancelled one beside a spoken cancel, a resend of the message Nova missed, two delivered parts
of one capture. Focus passes when the page's box takes the caret and a draft is sent from it, the
reply step also waits for Echo's answer in its transcript, and the question step passes when Echo
thanks you for the answer, however it was given (`isPracticeAnsweredText`). See what voice heard
and Make it yours are confirmed with a button. **Next** and **Back** are on every step but the
last and the first: Next leaves a step that has not passed as skipped, and Back changes no
progress. After three misses on a step, or while voice cannot hear (not listening or muted),
Next is the primary button. Progress is kept in this
browser's `localStorage` under `mission-control.voice-practice.progress`, and **Reset progress**
clears it. Reopening a ready tour after exiting launches the agents again and resumes at the first
step neither passed nor skipped.

**Type instead**, and the typing box that is always shown while voice cannot hear, sends a line
to `POST /api/voice/practice/utterance { text }`. The line goes through the same router as speech,
but against a roster of the practice agents only, so a typed line never reaches a real agent.
Every rule that acts on an existing card or question is scoped the same way: a typed cancel, a
recipient or question pick, a "no, ..." correction, an unaddressed "reply" and the "Focus which?"
card a focus replaces touch only a card whose agents are all practice agents. A typed focus
replaces only a practice agent's pending focus request, never a real agent's. A typed resend sends
on only the practice's own words: a typed line, or a message whose every part was for a practice
agent. Recently heard marks those entries **typed**, and a typed
line's capture ID (`typed:<uuid>`, which no listener capture can carry) keeps the mark on the
stored row. The route answers 409 when voice is off, when no practice agent is running, when the
voice cards are full, or for a typed cancel with a real agent's message pending and nothing of the
practice's own to cancel. Speech on the practice page is routed as it is anywhere: a spoken real
name reaches that real agent, so the preview promises no tokens only for the practice agents.

"focus Echo" on the practice page keeps the page and puts the caret in its box instead of opening
the fleet.

### Starting and stopping

`GET /api/tours/voice-practice/preferences` returns only the saved listening mode and playback
switch for the setup card. It works while Voice is off, when the full Voice configuration is
unavailable. Reading it never starts practice.

`POST /api/tours/voice-practice/start { repoRoot, runId }` closes whatever an earlier run left
open, picks the call signs and creates both tasks. The page sends the repository of the first task
that has one, or else the first repository Mission Control knows, and a `runId` it mints for each
start. `POST /api/tours/voice-practice/stop { taskIds, runId }` closes the agents that page's run
launched: Finish, **Exit practice**, leaving the page and closing the window (with `keepalive`) all
send it, so a page closing in one window leaves alone a run another window started since. A page
that closes before its start answers knows only its run: a stop that arrives while the start is
still under way, or even before it, makes that start launch nothing, and one that arrives after
closes what the run launched. A start whose page has left sweeps nothing, so it never closes a run
another window started meanwhile, and a `runId` starts only once: a repeat answers 409. A run keeps
any agent a stop could not close, and its record outlives newer runs until that agent closes, so a
retry that names only the run still reaches it. The page waits at most a minute for either route,
or to list repositories, and a start that fails or never answers is followed at once by a stop for
its run, since the daemon may have launched agents whose IDs the page never received. A launch
that fails after start answered (the player is not built, say) is shown on the page in place of
"Waiting for Echo to join the fleet", and the page stops its run, so the other agent is closed too. Only an empty body closes every practice agent;
a body that cannot be read or parsed answers 400. Stop is not behind the voice flag, so turning
voice off never strands a running practice.

Closing records the task's outcome before it stops the session, so a stop that fails leaves a done
task whose session still runs. Both routes count that agent as still open and try its session
again. A launch still under way can have registered its embedded session before binding it to the
task; both routes find that session through its launch and stop it as well. Before the session
registers, the dispatcher stops it itself when it finds the task already closed. Stop answers `{ ok: true, closed }` with `closed` counting only the agents it closed, or 500
with `closed`, a `failed` list of `{ taskId, callSign, error }` and a server log line for each
agent it could not close. Start refuses with 409 while an earlier agent cannot be closed and names
it, because a new agent beside it would share its call sign.

Voice practice is gated only by the `voice` flag, not by a preview flag of its own; see the
[recorded exception](feature-flags.md#voice-practice-ships-behind-the-voice-flag-alone). While voice
is off the picker row, palette row and Settings shortcut are gone, the direct link shows
setup guidance, and the start route answers 404. Voice practice is listed in
`ANNOUNCED_TOURS`, so a profile saved before it shipped sees the startup picker once with
**Practice voice** featured. While voice is off the announcement stays owed, and it is made the
first time the picker opens with voice on. Starting the agents opens the
[achievements tour window](achievements.md#the-tour-window), and Finish counts toward Tour guide.

`test/voice-practice-entry.test.ts` covers readiness and `e2e/specs/voice-model-setup.spec.ts`
covers deep links, model download, permission, platform limits and return to practice.
`test/voice-practice.test.ts` covers the identity, call signs, the scripted replies and every
step's check; `test/voice-practice-http.test.ts` the typed route and the roster;
`test/voice-practice-start.test.ts` the start and stop routes, including Echo and Nova taken
whatever the roster lists; `test/voice-practice-launch.test.ts`
the scripted player's launch command, with the dispatcher, supervisor and real SDK transport cases
beside their own tests; and
`e2e/specs/voice-practice.spec.ts` every step spoken through the fixture listener, the typed
fallback with resume, the startup announcement, a resident named Echo that leaves the practice
agent the only Echo on the roster, and a task that kept Echo from before, named on the page and
renamed only when **New call sign** is pressed. `test/practice-name-holders.test.ts` covers which
tasks the notice lists and its markup.

## Turning voice on

**Voice addressing** is on by default. An explicit off under **Settings > Feature flags >
Advanced** stays off until you enable it again. Setup normally hides the Voice family while
it is off. [Voice practice](#get-ready-for-voice) can still open that pane to offer activation.
Setup re-reads the machine when the flag changes in any window.

The family has two rows, both optional, so neither raises the Setup banner:

- **Microphone access** reads the microphone permission from the latest listener hello or desktop
  shell report. A denial from either wins while its report is live, as it does for the mode
  line's `microphone` reason; otherwise the newest reading counts. A denial that has lapsed
  therefore gives way to a newer grant from the other source, so allowing Mission Control in System
  Settings and pressing **Check again** clears it, while a lapsed denial with nothing newer still
  stands. Until either has reported, the row reads **Not checked yet**.
  Its fix says where macOS keeps the switch (System Settings > Privacy & Security > Microphone) and
  **Check again** re-reads it. Asking macOS from the app belongs to the desktop shell's phase.
- **Voice speech model** downloads and verifies the speech model. See [The speech model](#the-speech-model).

## The speech model

Voice recognizes speech on this machine with NVIDIA Parakeet TDT 0.6B v2. Nothing is bundled with
the app: the **Voice speech model** row in **Settings > Setup > Voice** downloads it when the
operator presses **Download**.

What is downloaded is fixed by a manifest in this repository, `VOICE_MODELS` in
`src/shared/voice-models.ts`, keyed by listener backend. Every file names a Hugging Face URL pinned
to a commit, its exact size and its SHA-256 digest, measured by the voice spike
([`docs/voice-spike-findings.md`](voice-spike-findings.md)). A URL that names a branch rather than
a 40-character commit does not parse. The `fluidaudio` entry holds two models, 568,273,745 bytes
(about 542 MiB) together:

| Model | Repository and commit | Why |
| --- | --- | --- |
| Parakeet TDT 0.6B v2, Core ML | `FluidInference/parakeet-tdt-0.6b-v2-coreml` at `ee09c569f73759e6d44c9bd16766f477b2b36d39`: the Encoder, Decoder, JointDecision and Preprocessor models and `parakeet_vocab.json` | The recognizer |
| Parakeet TDT-CTC 110M, Core ML | `FluidInference/parakeet-ctc-110m-coreml` at `accdafd8cf8a2ff1cabe3c11e54416b405d409aa` | FluidAudio primes the roster's names with a vocabulary-boosting pass over this model |

The daemon verifies Hugging Face's certificate against Node's bundled roots, any
`NODE_EXTRA_CA_CERTS` it inherited, and the operating system's certificate store, so a download
through a TLS-inspecting proxy whose root the machine already trusts succeeds even when the daemon
was started from the Finder. Verification is never turned off. Adding the system store needs Node
24.5 or newer (the desktop app's runtime qualifies). On an older Node the daemon logs
`[tls] the system certificate store was not added` at startup and trusts only Node's own roots and
`NODE_EXTRA_CA_CERTS`.

On Apple silicon running macOS 14 or newer, `auto` selects FluidAudio.
Elsewhere it selects sherpa-onnx. Select either backend with `PUT /api/voice/config`
or set `MISSION_VOICE_BACKEND` when starting the daemon. Switching keeps the other
backend's verified files. The sherpa download includes the int8 Parakeet TDT 0.6B v2
recognizer (about 661 MB) and a Silero speech detector (2.2 MB).

The 2026-11-23 spike sampled the sherpa process's resident memory after each file on
an M4 Pro Mac. The highest reading with the production model was about 2.0 GB.
Memory use during a file could have been higher. [Sherpa spike findings](voice-spike-findings.md#s2-sherpa-onnx)

**Sherpa currently accepts recordings only. Live microphone capture is unverified.**
On macOS or Linux, build the helper, select sherpa in the daemon, download its model
in Setup, unmute, then run
`npm run voice:listener -- --backend sherpa-onnx --input-file sample.wav` from the
checkout. File input requires Sherpa. If the daemon selects FluidAudio, the development
launcher rejects the recording before starting a microphone, with or without a supervisor
credential. Use a 16 kHz mono WAV with 8-, 16- or 32-bit integer PCM or 32-bit float samples.
The 32 MiB file limit includes the header and metadata, allowing about 17 minutes at 16 bits.
The listener validates the recording before claiming
the daemon lease, so a rejected file can be corrected and retried immediately. With capture
permission from the daemon, it detects speech and posts timed utterances. When a field has
focus, Sherpa decodes the growing phrase during playback and replaces the preview with the
final transcript. Outside a field, it applies roster hotwords and routes the completed phrase. Custom
words are scored hotwords in both cases.
If the daemon cannot confirm editor focus, Sherpa skips that phrase and continues listening to the recording.
The selected pause still applies after 20 seconds of speech. If a command exceeds the 30-second
capture limit before the pause completes, Sherpa drops the command and resumes at the next phrase. During
playback the development listener reports its file input as granted and enumerates
zero microphones. Use ordinary listening mode for playback. After the file ends,
allow the listener’s 30-second lease to expire before launching another process. The packaged app excludes file playback. The desktop
shell starts FluidAudio for live capture. Linux supports the standalone recognizer path;
desktop capture, daemon launch, hotkeys and call detection belong to the Linux follow-on.

The dedicated Linux CI job tests the shipped addon layout against a loopback daemon with
a 16 kHz mono recording of “Steve, check the build”. The fixture uses the macOS Samantha
voice at 180 words per minute, with 400 ms of silence inserted between the name and
the message. The test checks the decoded words and their timings. Routing uses the
first word regardless of the measured gap. The pinned fp32 Parakeet 110M model
and detector cache occupy about 480 MB. Unit shards use a complete existing cache and
skip recognition on a cold cache. To run the required check locally, set
`MISSION_VOICE_RECOGNIZER_JOB=1` and run
`node --test --import ./test/setup-state.mjs --import tsx test/voice-sherpa-recognizer.test.ts`.
The cache lives in the machine temp dir, outside each worker's
[temp root](test-temp-dirs.md), so runs share it. `MISSION_VOICE_TEST_MODEL_DIR` overrides
that location.

### Download and verification

`VoiceModelManager` in `src/server/voice/models.ts` owns the files and `VoiceState.model`. It
works only while the `voice` flag is on.

- **Download** fetches each file uncompressed (`accept-encoding: identity`) to a temporary name
  beside its destination, hashes it while it writes, and refuses it if the server offers a
  different size, sends more or fewer bytes than the manifest pins, or the digest differs. A server
  that compresses anyway reports a compressed length, so that response is checked by its decoded
  bytes and digest alone. A refused file is deleted and the row reads the reason with **Retry**.
  Only a file that matches is renamed into place.
- While it runs, the row shows a progress bar with the bytes done, the rate and the time left, and
  **Cancel**. Progress reaches every window through `voice_state` at most four times a second.
- **Cancel** stops the download and removes the revision's directory, so nothing unverified is
  left behind. A Download pressed while that removal runs starts at once but writes nothing until
  the removal has finished, and a second Cancel stops it. If the directory cannot be removed, the
  row reads the reason with **Retry**.
- **Retry** downloads again. A file already on disk at its pinned size is hashed and kept when it
  matches, so a retry fetches only what is missing or wrong.
- A download that receives nothing for 60 seconds fails rather than hanging.
- **At start**, and whenever the flag is switched on or the backend changes, the manager reads the
  model on disk. A missing file reads `missing`, a file of the wrong size reads `failed`, and a
  model whose every file is the right size reads `verifying` while each is hashed again. It reads
  `ready` only when every digest matches. No stored record stands in for the hash, so a file
  edited without changing its size is refused at the next start.

`ready` covers the whole entry, both models: a revision directory holding the recognizer without
the CTC model reads `missing`, never a partial `ready`, so a listener is never handed a directory
it cannot prime names from. There is no "ready without priming" state.

`VoiceState.model` carries `status` (`missing`, `downloading`, `verifying`, `ready` or `failed`),
`backend`, `revision`, `totalBytes`, `doneBytes`, `bytesPerSecond`, `directory` (the verified
directory, set only while `ready`) and `error`. It says whether the model is on disk and verified.
Whether a listener has *loaded* it is the hello's `modelLoaded`, which is what the mode line's
`model` reason reads.

### Where it is kept

The files live under the state home, outside SQLite and outside settings backups:

```
<state home>/voice/models/<backend>/<revision>/<repository>/<file>
```

For example `~/.mission-control/voice/models/fluidaudio/parakeet-v2-ee09c569-ctc110m-accdafd8/parakeet-tdt-0.6b-v2-coreml/Encoder.mlmodelc/weights/weight.bin`.
A listener is given the revision directory. A new revision in the manifest downloads into its own
directory beside the old one, and the old one is removed only after the new one verifies.

### Attribution

Both models are licensed under CC-BY-4.0. They were created by NVIDIA
([parakeet-tdt-0.6b-v2](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v2),
[parakeet-tdt_ctc-110m](https://huggingface.co/nvidia/parakeet-tdt_ctc-110m)) and converted to
Core ML by FluidInference
([parakeet-tdt-0.6b-v2-coreml](https://huggingface.co/FluidInference/parakeet-tdt-0.6b-v2-coreml),
[parakeet-ctc-110m-coreml](https://huggingface.co/FluidInference/parakeet-ctc-110m-coreml)).
Mission Control uses the files unmodified. The same notice is in `NOTICE`.

### Test and mirror overrides

Two environment variables, read when the daemon starts:

- `MISSION_VOICE_MODEL_BASE_URL` replaces `https://huggingface.co` in every file's URL and keeps the
  pinned path, appended to the base URL's own path; a query string on the base URL (a mirror's
  token, say) is kept as a query. A mirror or a test server can serve the files this way. It must be an `http` or `https`
  URL. The end-to-end suite points every daemon at a closed loopback port, so a Download pressed
  without a fixture fails instead of reaching Hugging Face.
- `MISSION_VOICE_MODEL_MANIFEST` names a JSON file in the same shape as `VOICE_MODELS`, keyed by
  backend, whose entries replace the pinned ones. It exists so tests can serve small fixture
  files whose digests the real manifest cannot name. It is held to the same schema, so its URLs
  are pinned to commits too, and a file that does not parse is ignored with a warning.

## Your name

See [Your name in the README](../README.md#your-name) for the upgrade prompt and how to
change your name. The prompt appears even on upgrades with no saved dashboard preferences.
It waits for settings to load and opens before startup tours. Fresh installations start
with **Commander**. With Voice enabled, select the **Voice** family in **Settings > Setup**
to find **Your name**. This name is separate from the call signs you use to address agents.

The older name preference works independently of [Push-to-talk conversations](#push-to-talk-conversations-preview).
With spoken replies enabled, say "Steve, start conversation mode" using the session's
call sign. Keep addressing each message as usual. The session receives your saved name
and guidance to use it occasionally in spoken replies. Say "Steve, end conversation" to
stop. Repeating Start in the active session keeps the name it already has. To use an
edited name, end the conversation and start it again. Starting a conversation with
another session switches to that session and uses the latest saved name.

## Voice settings

**Settings > Voice** opens with the mode line: a dot, the mode in words and, when voice cannot
listen, every reason it cannot, with **Open Setup**. The mode line stays above five tabs, one per
job. The panel opens on **Listening**. Left and Right arrow keys move between tabs. A settings
search result opens the tab that holds its control before highlighting it.

| Tab | Groups and rows |
| --- | --- |
| **Listening** | **Microphone**: Listening mode, Input device, Mute hotkey (Push-to-talk hotkey in Push-to-talk), Auto-mute on calls. **Wake word** (while [its flag](#wake-word-preview) is on): Require a wake word, Wake word. **Ending a message**: End-of-speech delay, Separator word, Cancel window |
| **Names & routing** | Four section tabs, described in [Names & routing sections](#names--routing-sections): **Routing**, **Addressable names**, **Custom words** (while [its flag](#custom-words-preview) is on) and **Decision model** |
| **Spoken replies** | Five section tabs, described in [Spoken replies sections](#spoken-replies-sections): **Playback**, **Answers**, **Announcements**, **Inbox replies** and **Names & captions** |
| **On screen** | **Live transcript**, **Confirmation card**, **In the window** (the indicators) |
| **Recently heard** | **Heard log**: Keep a log of what voice heard, and Clear log. Then the utterances voice heard, how each was matched and what happened, Clear and Show older |

In Push-to-talk, the wake word rows, End-of-speech delay, Separator word and Ask aloud are
disabled and keep their saved values, and each says why: End-of-speech delay reads “Applies to
Always-on listening. Push-to-talk ends on key release.”, Separator word reads “Applies to Always-on
listening. In Push-to-talk the word is ordinary speech.”, and Ask aloud reads “Ask aloud requires
Always-on listening.”

**Auto-mute on calls** is on by default and pauses Always-on listening when another app
uses the microphone. Change it from either listening mode under **Listening > Microphone**.
Changes save immediately and carry across dashboard reloads and daemon restarts. Push-to-talk
still captures when you hold the shortcut during a call. The [spoken replies hold](#holding-spoken-replies-during-a-call-preview)
has its own switch under **Spoken replies > Playback**.

When the desktop reports that call detection is unsupported, the row explains why. You can
turn a saved on preference off. Turning it on again requires a desktop that supports detection.
A temporary polling error leaves the switch editable while the desktop retries.

**Input device** chooses the microphone (`inputDevice`): **Built-in microphone**
(`built-in`, the default), **macOS default input** (`system-default`), or one of the devices the
live listener lists in its hello. With no listener the menu offers the first two, and the row
says so. The one exception is a saved device that is not listed now (unplugged, or no listener):
it stays in the menu as **Saved device (not connected)**, so the menu never shows a choice that
was not made. `GET /api/voice/devices` returns `{ devices, listener }` for this menu; a listener
interprets the id.

**Separator word** (`separatorWord`, default `bagel`) follows End-of-speech delay under
**Listening > Ending a message**. In Always-on it ends one message and starts the next without a
pause, as described at the top of this page. It is disabled in Push-to-talk, where key release ends
the utterance and the word is ordinary speech.

**Cancel window** (`cancelWindow`) offers `0.5 s`, `1 s`, `2 s`, `3 s`, `4 s`, `5 s`, `6 s`,
`8 s`, `10 s`, `15 s`, `20 s`, `30 s` and **Off**. A saved length outside the preset list stays
offered in the menu (see [Voice configuration](#voice-configuration) for the default and accepted
range). Turning Cancel window **Off** keeps the saved duration so re-enabling it does not lose it.

| Row | Tab | Field | Default |
| --- | --- | --- | --- |
| Mute hotkey / Push-to-talk hotkey | Listening | `hotkey` | Control+Command+Option+V |
| Auto-mute on calls | Listening | `autoMuteDuringCalls` | on |
| Require a wake word (preview) | Listening | `wakeWordRequired` | off |
| Wake word (preview) | Listening | `wakeWord` | `Houston` |
| Separator word | Listening | `separatorWord` | `bagel` |
| Cancel window (duration or Off) | Listening | `cancelWindow { enabled, seconds }` | on, 4 seconds |
| When unsure (Ask or Show) | Names & routing > Routing | `whenUnsure` | `show` |
| Bring Mission Control forward | Names & routing > Routing | `focusBringsForward` | off |
| Custom words (preview) | Names & routing > Custom words | `customWords [{ word, heardAs, boost }]` | `Sidekick` (heard as `Side Kick`, boost `strong`) |
| Speak replies aloud | Spoken replies > Playback | `speech.playback` | on |
| Speech speed | Spoken replies > Playback | `speech.speedIncrease` | See [Speech speed](#speech-speed) |
| Work started (preview) | Spoken replies > Announcements | `spokenReplies.workStarted` | off |
| Completion acknowledgment (preview) | Spoken replies > Announcements | `spokenReplies.completionAcknowledgment` | off |
| Direct answers (preview) | Spoken replies > Answers | `spokenReplies.directAnswers` | on |
| When to answer aloud (preview) | Spoken replies > Answers | `spokenReplies.scope` | Addressed spoken messages |
| Addressed messages (preview) | Spoken replies > Answers | `spokenReplies.intent` | Questions only |
| Announce inbox questions (preview) | Spoken replies > Announcements | `spokenReplies.inboxQuestions` | on |
| Announce reports (preview) | Spoken replies > Announcements | `spokenReplies.reports` | on |
| Private inbox announcements (preview) | Spoken replies > Announcements | `spokenReplies.privateAnnouncements` | off |
| Speaker overlay (preview) | Spoken replies > Names & captions | `spokenReplies.speakerOverlay` | on |
| Live captions (preview) | Spoken replies > Names & captions | `spokenReplies.liveCaptions` | off |
| Always say the agent's call sign (preview) | Spoken replies > Names & captions | `spokenReplies.sayCallSign` | off |
| Mute spoken replies during calls | Spoken replies > Playback | `spokenReplies.muteDuringCalls` | on |
| Hold muted replies for after the call (preview) | Spoken replies > Playback | `spokenReplies.holdDuringCalls` | on, and only while muting is on |
| Plan forms by voice | Spoken replies > Answers | `planFormsByVoice` | on |
| Keep a log of what voice heard | Recently heard | `heardLog` | on |

### Names & routing sections

**Names & routing** shows one section at a time, using pill tabs under the Voice tabs (matching
[Spoken replies](#spoken-replies-sections)). The tab opens on **Routing** and keeps the section you
chose while you visit other Voice tabs. Left, Right, Home and End keys move between sections.
Badges on the pills summarize addressable names and warnings, saved custom words, and the active
decision model. A settings search result, a deep link, or **Fix a word** from Recently heard opens
the section that holds its control before highlighting or focusing it.

| Section | Groups and rows | Needs the flag |
| --- | --- | --- |
| **Routing** | **Unclear requests**: When unsure (Ask or Show) and a summary link to **Decision model**. **Voice focus commands**: Bring Mission Control forward | - |
| **Addressable names** | **Who you can address**: summary counts, the [roster](#who-can-be-addressed) table, and any agents holding a reserved practice name | - |
| **Custom words** | [Custom words](#custom-words-preview) list, Add word editor, Import or export, and Try a word | **Voice custom words** |
| **Decision model** | Active provider status banner and opt-in, **Provider selection** ([decision model](#faster-routing)), and **Provider API keys** (OpenAI Decisions, Jev) | - |

### Spoken replies sections

**Spoken replies** shows one section at a time. Its sections are pill tabs under the Voice tabs,
and a line under them says what the open section covers. The tab opens on **Playback** and keeps
the section you chose while you visit other Voice tabs. Left and Right arrow keys move between
sections and wrap at the ends. Until the Mission Control voices are downloaded, Announcements says
they are silent and links to **Download them in Playback**. A settings search result or a deep
link to a control opens the section that holds it before highlighting it. The result for the
whole tab keeps the section that is open. A section whose flag is off is not offered, and a
row whose flag is off is not drawn. If the open section's flag turns off, Playback opens. The
flags are under Settings > Feature flags > Advanced.

| Section | Rows | Needs the flag |
| --- | --- | --- |
| **Playback** | Speak replies aloud, the [voice picker](#mission-control-voices) with Play sample and the voice download, [Speech speed](#speech-speed), Mute spoken replies during calls, Hold muted replies for after the call | Hold muted replies for after the call needs **Spoken inbox announcements** and muting on. Mute spoken replies during calls is always offered, because muting applies to every spoken line, with or without that preview |
| **Answers** | Direct answers, When to answer aloud, Addressed messages, [Spoken answer length](#spoken-answer-length-preview). **Answering by voice**: Plan forms by voice | Every row but Plan forms by voice needs **Spoken inbox announcements**; Spoken answer length also needs **Spoken answer length** |
| **Announcements** | **Your task**: Work started, Completion acknowledgment. **New inbox items**: Announce inbox questions, Announce reports, Private inbox announcements, and Stop announcement while one plays | **Spoken inbox announcements** |
| **Inbox replies** | When to file, Which requests, Keep replies for (days), Muted replies | **Spoken inbox announcements** and **Voice replies in the inbox** |
| **Names & captions** | [Your name](#your-name), Always say the agent's call sign, Say who you focused, Speaker overlay, Live captions | Always say the agent's call sign needs **Spoken inbox announcements**; the overlay rows also need **Speaker overlay** |

With **Spoken inbox announcements** off, Spoken replies offers Playback, Answers and Names &
captions: Speak replies aloud, the voice picker, Speech speed, Plan forms by voice, Your name and
Say who you focused.

### Custom words (preview)

**Voice custom words** (`voice-custom-words`) is on by default, under Settings > Feature flags >
Advanced. While it is on, **Custom words** appears as a section pill on the **Names & routing** tab. It
lists words voice mishears and what speech-to-text writes instead, such as **MySQL** heard as
“my sequel”. New installs start with **Sidekick** (heard as “Side Kick”, boost **Strong**). Existing
installs receive that entry once on upgrade if they do not already have a **Sidekick** entry, without
duplicating or overwriting an existing one; editing or removing it persists across restarts and
upgrades. Voice writes the word wherever it hears one of its forms: in dictation into a focused
field, in routed messages, and in the live preview.

- **Add word** opens an editor with **Word**, **Heard as** (up to five forms, separated by
  commas) and **Boost** (**Gentle**, **Normal** or **Strong**, default **Normal**). **Edit** and
  **Remove** act on one row. The list holds at most 100 words; a word or form is 1 to 40
  characters of letters, numbers, single spaces and `' . + # & -`.
- The replacement is exact. A form matches whole words, case-insensitively, with nothing but
  spacing between its words. There is no fuzzy or phonetic matching, so “my sequels” and “my
  seequel” are left alone. Marks around a form stay where they were: “My sequel?” becomes
  “MySQL?”. A word with any capital is written exactly as spelled wherever it is heard, so “My
  sequel” and “my sequel” both become “MySQL”: speech-to-text capitalizes only sentence openings,
  and following its case would lowercase a name mid-sentence. An all-lowercase word takes a capital
  only where the heard form had one, so “Cube control get pods” becomes “Kubectl get pods” and
  “run cube control” becomes “run kubectl”. `+`, `#` and `&`
  are part of a spelling, never marks around it: a form “C++” matches only “C++”, and a form “c”
  never matches inside “C++” or “C#”. A form is compared with every character it holds, so a
  form “c-” matches “c-” and never a plain “c”. A longer form wins over a shorter one, and among forms of
  the same length the word higher in the list wins. Replaced text is never read again.
- “cancel” and the focus command's verbs (“focus”, “switch”, “swap”) are never replaced, so a
  form that contains one is refused, and a word that is one is refused too. A stored list that
  holds one anyway still never rewrites it.
- A correction that would create or erase a whole-utterance Inbox command is skipped. Custom
  words can still correct “inbox” as part of an ordinary message.
- **Check** warns, without blocking a save, when a form is how an agent is addressed, when the
  word is already a name in Who you can address, when a word or form is the separator word, when a
  form is the required [wake word](#wake-word-preview), when a form is an everyday word (`src/shared/voice-common-words.ts`), and when another word already
  claims the form.
- **Import or export** shows the list as text, one word per line, as `Word: heard as, heard as`.
  Copy it out, or paste lines and press **Import**: a line naming a listed word replaces its forms
  and keeps its boost, a new word is added, and nothing is removed. A refused line names its line
  number and nothing is imported. Blank lines and lines starting with `#` are skipped.
- **Try a word** runs the same replacement on what you type and shows what voice writes.
- In **Recently heard**, each row has **Fix a word**. Select the misheard words in the row, then
  press it: **Names & routing > Custom words** opens a new word with those words as its form, ready for the
  right spelling.

The daemon applies the list before anything reads a transcript, in `src/server/voice/custom-words.ts`:
the final transcript and its word timings on `POST /voice/utterances` (so the separator split,
routing, Recently heard, the decision model and dictation all see the corrected words), the
dictation preview on `POST /voice/listener/speech`, and the live transcript on
`POST /voice/listener/transcript`. `POST /voice/listener/dictation` carries only counts, never
words. A typed line in voice practice is not speech and is left alone. A replaced form of several
words becomes one timing spanning them, so the router's timing checks still line up.

The list is stored in the `voice` app config entry on this machine and included in settings
snapshots. It is never sent to a decision model, telemetry or an issue report; a decision model
sees only the corrected text. Sessions reach it through `mission_settings` as `voice.customWords`,
a versioned replacement of the whole list.

**Boost** also makes the listener favor the word while it listens, so a word the recognizer would
otherwise miss altogether can come out right; the exact replacements above still run afterwards.
The daemon sends the list in the listener directive as `vocabulary` (word, heard-as forms and
boost; protocol 4.4), only while the preview is on, the list has words, and the listener's hello
sets `boostsVocabulary`. The FluidAudio listener keeps reporting 4.3 or 4.2 because its minor
already names the local hold pipe, so the hello capability, not the version, says it boosts. An
older listener gets the directive it always got. An edit reaches an open Always-on capture as a
live edit, without closing the microphone, from its next phrase.

- **macOS (FluidAudio).** The listener primes the custom words beside the roster, each word with
  its heard-as forms as aliases, in one CTC rescoring session per boost level in use. Unlike the
  roster, which corrects only the opening address, the custom words rescore the whole phrase, in
  word-aligned windows of at most 15 seconds, for every phrase of a capture and for dictation into
  a field. The thresholds are dictation-safe, far stricter than FluidAudio's recall-first defaults
  (bias 4.5): **Gentle** needs the word to beat the heard words by 1 on acoustics alone with a
  spelling similarity of 0.8, **Normal** is FluidAudio's own dictation setting (bias 0, similarity
  0.7), and **Strong** allows a bias of 1 with similarity 0.6. A rescored word follows the same case
  rule and keeps the heard words' outer punctuation, and is never written over Cancel, a focus
  verb, the separator word, a roster name or the opening address the roster may correct. Live
  previews are not rescored.
- **Linux (sherpa-onnx).** Each word is appended to the decode's hotword string as written,
  lowercased and with its first letter in either case, scored `:1.0`, `:1.5` or `:2.0` for
  Gentle, Normal and Strong (roster names keep the default 1.5). Heard-as forms are never boosted.
  The hotwords apply to the routed final, the field-focused dictation decode, and live previews.

#### Custom word measurements

False replacements were measured before the preview shipped boosting, in a local run on
2026-12-11 on an Apple silicon Mac. The figures below are from that run. They are not checked by
CI, so measure again after changing a boost's thresholds or hotword scores.

The corpus is synthetic speech from `scripts/voice-custom-words/corpus.py`, written to the ignored
`.tmp/voice-custom-words/audio`: eight custom words with their heard-as forms (kubectl, Nginx,
MySQL, PyTorch, Supabase, Vercel, Hono, Zod) spoken in 32 clips by two macOS voices (Samantha and
Daniel), and 41 clips that name none. Those include sound-alikes such as “my sequel to the novel”,
“apple pie and a torch”, “an honor” and “lay the sod”, Cancel and focus commands, roster
addresses, and the recorded fixture `test/fixtures/voice/steve-check-the-build.wav`. Each clip is
decoded without and with the custom words at each boost. A control clip that decodes differently
counts as a false replacement, and so does a word clip that changes anything besides writing its
word. No word clip did, on either platform, at any boost.

To reproduce:

```sh
python3 scripts/voice-custom-words/corpus.py
# macOS: the release listener's recognizer, with the installed FluidAudio models. The subshell
# keeps the next command at the checkout root.
(cd native/voice-listener && MISSION_VOICE_MODEL_DIR=<fluidaudio model dir> \
  MISSION_CUSTOM_WORDS_CORPUS="$PWD/../../.tmp/voice-custom-words/audio" \
  MISSION_CUSTOM_WORDS_REPORT=/tmp/custom-words-macos.json \
  swift test --filter ListenerTests/testCustomWordFalseReplacementsOnRecordedSpeech)
# Linux path: sherpa-onnx with the listener's scored hotwords
node --import tsx scripts/voice-custom-words/sherpa-measure.ts <sherpa model dir> \
  .tmp/voice-custom-words/audio /tmp/custom-words-linux.json
```

On macOS (FluidAudio, Parakeet TDT 0.6b v2 with the CTC 110M rescoring model):

| Boost | Clips without a custom word changed | Clips with the word written (plain decode: 17 of 32) |
| --- | --- | --- |
| Gentle | 0 of 41 | 19 of 32 |
| Normal | 0 of 41 | 20 of 32 |
| Strong | 0 of 41 | 23 of 32 |

Boosting rescued spellings such as “super bass” and “supper base” (Supabase), “Varecell” (Vercel)
and “ho-no” (Hono). The remaining misses, such as “cube control”, are what the heard-as
replacement is for.

On the Linux path, the clips were decoded by the pinned test recognizer the Linux recognizer job
uses (NVIDIA Parakeet tdt_ctc-110m through sherpa-onnx):

| Boost | Clips without a custom word changed | Clips with the word written (plain decode: 12 of 32) |
| --- | --- | --- |
| Gentle | 0 of 41 | 18 of 32 |
| Normal | 0 of 41 | 19 of 32 |
| Strong | 0 of 41 | 19 of 32 |

In CI, the Linux recognizer job plays the recorded fixture with near-miss custom words (Stevia,
Bilder) at Strong and requires the transcript to stay unchanged
(`test/voice-sherpa-recognizer.test.ts`).

### Faster routing

On the **Names & routing** tab, the **Decision model** section chooses the decision model (`decisionProvider`) under **Provider selection** and holds a key for
each provider under **Provider API keys**, since a key belongs to a provider.

- The status reads **Model routing is off** until [explicit opt-in](#the-model-step).
  After opt-in, it names the active key provider or describes which rosters can use the routing job.
- **Decision model**: **Automatic** (null, the default), **Off** (`off`), **OpenAI Decisions**
  (`openai`) or **Jev** (`jev`). Automatic takes the first of four keys that exists, in a fixed
  order: a saved OpenAI Decisions key, a saved Jev key, `OPENAI_API_KEY` in the daemon's
  environment, `TYPESAFE_API_KEY` in it. Key selection only applies after opt-in.
  A provider chosen by name is used only with its own key; another provider's key is never sent
  to it. Off skips both key providers. After opt-in, the signed-in Codex job can still run.
- The **OpenAI Decisions key** and **Jev key** rows show **From the environment**, **Saved on
  this Mac** or **Not set**. Enter a key and choose **Save** to add or replace that provider's
  key. Choose **Remove** to delete its saved key. If that provider also has an environment key,
  its row then shows **From the environment**. Each action affects only the selected provider.
  If the daemon cannot read the key store, the rows flag the saved key status as unavailable.
  After opt-in the banner still names the provider receiving speech through an environment key, or
  describes the job and roster fallback when neither provider is in use.
  For storage and disclosure details, see [Saved voice decision keys](security.md#saved-voice-decision-keys).

`GET /api/voice/decision-key` returns `{ provider, keys: { openai: { source }, jev: { source } } }`
with `source` one of `settings`, `environment` or null. Before opt-in, the report includes
`routingOptInRequired: true` and `provider: null` even when a key is present. An unreadable store adds
`savedKeysUnavailable: true` and the report identifies the usable environment keys.
Dashboard reads of both config and key status carry the provider selection revision and the
order in which the daemon read the snapshot. A delayed poll can still show a new cancel-window
length, and an older result cannot make an already removed key appear saved again.
Config, device and key-status reads expire after 15 seconds. Saving or removing a key cancels
earlier key-status polls and refreshes the rows. Leaving Voice settings cancels outstanding reads.
If a save or removal goes unconfirmed for 15 seconds, the dashboard releases both rows and
reads the current key sources from the daemon.
The dashboard sends that deadline and the revision it read for the provider with each save or removal.
The daemon checks both before changing the key file. A late request cannot enable or disable routing
after the dashboard has reported the timeout.
`PUT /api/voice/decision-key` accepts
`{ provider, key }`. `DELETE /api/voice/decision-key?provider=openai` removes the saved OpenAI
Decisions key. Both operations return the updated report.

### Voice configuration

The settings are one `app_config` entry, `voice`, read with defaults so a field an older build
never wrote needs no migration.

| Field | Default | Meaning |
| --- | --- | --- |
| `listeningMode` | `always-on` | Select `push-to-talk` for held capture |
| `muted` | `false` | Always-on manual microphone mute, by the tray, the hotkey or the dashboard. Controls listening only and does not silence spoken playback. Operational: a settings restore leaves it alone |
| `hotkey` | `cmd+ctrl+alt+v` | The shared desktop shortcut in the format the Keyboard panel records, or null for none |
| `autoMuteDuringCalls` | `true` | Stop listening while another app uses the microphone |
| `endOfSpeechMs` | `2000` | Silence before automatic submission, in milliseconds (500, 800, 1000, 1500, 2000, 3000 or 5000) |
| `wakeWordRequired` | `false` | Always-on speech needs the [wake word](#wake-word-preview). Read only while `voice-wake-word` is on |
| `wakeWord` | `Houston` | The wake word. A stored word this build cannot use reads back as `Houston` |
| `cancelWindow` | `{ enabled: true, seconds: 4 }` | How long a routed message waits for "cancel" before delivery, or a pending voice answer waits before submission (0.5 to 30 seconds in 0.5-second steps) |
| `whenUnsure` | `show` | `show` the candidates, or `ask` aloud |
| `speech` | `voice: null`, `playback: true`, and the [speech speed default](#speech-speed) | `voice` is Automatic (null) or a saved engine and voice ID. `playback` false keeps every sample and question silent. `speedIncrease` controls the pace of Mission Control voices |
| `planFormsByVoice` | `true` | Whether speech may fill a plan-decision form |
| `heardLog` | `true` | Whether the text of what voice heard is kept on this Mac for seven days. See [The heard log](#the-heard-log) |
| `inputDevice` | `built-in` | `built-in`, `system-default`, or a device id from a listener |
| `decisionProvider` | `null` | Null for automatic, or `off`, `openai`, `jev` |
| `showTranscript` | `true` | Show the live transcript during capture |
| `transcriptStyle` | `capsule` | `card` or `capsule` |
| `transcriptCorner` | `bottom-right` | `bottom-left` or `bottom-right` |
| `transcriptWords` | `50` | Whole number from 1 to 100 |
| `backend` | `auto` | `auto`, `fluidaudio` or `sherpa-onnx` |

The settings snapshot backs them up under the `voice` domain, except `muted`.

The dashboard's half is `ui.voice` in the UI config: `confirmation` (`pill`, `toast` or
`popover`, default `toast`) and `indicators` (a list of indicator ids, default `["status-line", "edge"]`).
Upgrading from before schema 160 updates eligible saved `transcriptStyle`, `transcriptWords`, `ui.voice.confirmation`, and `ui.voice.indicators` fields once to these on-screen defaults while preserving unrelated preferences; omitted fields resolve through the current defaults, any row that cannot be read, validated against the historical field bounds, or rewritten safely is left untouched, and any changes saved afterward are kept.
The indicators are configured under **Settings > Voice > On screen > In the window**. Select any combination of the status line, top-bar segment, floating button, edge light and composer microphone, or clear all five. Each checkbox sends its own `{ id, enabled }` to `PUT /api/voice/indicators`, so edits to different indicators in different windows are kept. The save response, config read, reconnect snapshot and live indicator event carry the same daemon-scoped `voiceIndicatorVersion` for a given selection. Windows ignore older revisions. In Always-on, click any indicator to mute or unmute. In Push-to-talk, the floating indicator and status line display the hold hint while waiting and “Release to finish” during capture. Hover over or focus a compact indicator to read the same guidance. When voice is unavailable, the control opens Setup. A shortcut appears only while the shell reports a working hotkey.

If an indicator save takes over five seconds, Settings reports that the change is unconfirmed. You can use the checkboxes again while the dashboard refreshes the saved selection. If the write commits after that refresh, the daemon sends the final selection to every connected window. Reconnecting windows receive it in their snapshot.

While a mute or unmute request is pending, the dashboard shows its progress and disables the other mute controls in that window. If the daemon takes more than five seconds to confirm the change, the controls become available again. The indicators continue to show the daemon's latest mode, including a change that arrives after the timeout.

**Recently heard** shows the latest 50 utterances, newest first, including the match, deciding rule and outcome. An exact opening name routes with or without a pause. A name mentioned later alone does not address an agent. A read that takes over five seconds shows an error and keeps the last known rows until polling succeeds. Clear empties the daemon’s in-memory history and the heard log, even when the table is empty or cannot refresh. If Clear times out, the table reports that deletion is unconfirmed, resumes polling and lets you retry. While the heard log holds entries, **Show older** reads it 100 rows at a time below the recent rows, newest first, and hides any row the recent list already shows. See [Reading it](#the-heard-log) for how it pages. Audio is never stored.

### The heard log

The heard log keeps the text of what voice heard so you can see which speech was dropped and why,
and tune routing from it. It is on by default. Turn it off with **Keep a log of what voice heard**
under **Settings > Voice > Recently heard**; the row reads “Keeps the text of what voice heard on
this Mac for 7 days, never audio, to improve routing.” **Clear log** beside it deletes every saved
entry at once and leaves the in-memory list. Clear in Recently heard deletes both, and stays
available while the log holds saved text, even with nothing in the in-memory list. The footer under
Recently heard says where text is kept: saved for 7 days while the log is on, in memory only when it
is off, and that saved text stays until it ages out when the log is off but still holds entries.
Until the daemon has answered, it says only that audio is never stored.

**What is stored.** One row per Recently heard entry, whatever its outcome (sent, queued, held,
ignored, not running, unsure, cancelled, failed or control): when it was heard, whether the capture
was Push-to-talk or Always-on, the transcript text, the outcome, the deciding rule, the matched name,
the words prefix recovery looked past, and the roster name closest to the first five words, with its
word position and whether it matched exactly or by sound. Audio, word timings and the listener's
partial transcripts are never stored.

**How a row is written.** The row is inserted when voice records the capture. Every later change is
a rewrite of that row by the entry's ID: once the routing step that recorded it has run, each time
its card changes, when an answer settles without a card of its own (an answer sent or cancelled
from a question's footer, or one a correction such as "no, A" took over, whose card carries the
correction's ID), and when the entry leaves the in-memory list. A card that settles after the
in-memory list let its entry go, such as a delivery queued behind a busy agent for hours, rewrites
the row's outcome and detail from the card. A rewrite never adds a row, never deletes one and never
changes when the speech was heard, so a row that was pruned or cleared stays gone and a kept row
keeps its place. A write that fails, such as when the database cannot be written, is skipped: voice
keeps routing, Recently heard keeps the entry, and the daemon log gets a warning that names the error
and never the text.

**Where.** In the `voice_heard_log` table of the daemon's own database, `harness.db` in the state
home. Nothing in it leaves the machine: it is not sent to a decision model, a telemetry exporter or
an issue report, and the daemon log never prints its text. Only the gated voice routes read it.

**Retention.** The log keeps the newest 5,000 captures heard in the last seven days. Older rows are
deleted when a capture is saved, when the daemon starts, and by Clear, never by a rewrite. A capture
that arrives late, dated before the newest 5,000, is saved and deleted at once by design. A row past
seven days is no longer shown or counted and is deleted at the next save or daemon start. Deleted
text is overwritten in the database file, and Clear and Clear log also empty the database's
write-ahead log. Another connection reading the database, such as a backup being taken, holds the
write-ahead log open and makes that wait: the daemon tries again every five seconds while it runs,
so the deleted text stays in the write-ahead log only while such a read lasts. [Full-database backups](storage.md#backups)
copy `harness.db` whole, so a backup holds the heard log as it stood when the copy was taken. Clear
log does not change a backup already taken; it leaves under the backups' own count, age and size
limits. Turning the log off stops new rows and rewrites at once;
rows already kept stay readable until they age out or you clear them. Agents may turn the log off
through the settings tool. Only you can turn it on.

**Reading it.** `GET /api/voice/heard` returns `{ entries, log }`, where `log` is the status
`{ enabled, retentionDays, maxEntries, stored, epoch }`. Add `since` (milliseconds, inclusive), `limit`
(1 to 500, default 100), a `before` cursor (milliseconds, with `beforeId` for ties), or `ids` (up to
100 entry IDs, comma-separated, which keeps only those rows) and `log` also carries `entries`, newest first by heard time and then ID, each a Recently heard entry with
`mode` and `closest`, and `more` when older rows remain. The next page passes the last row's time
and ID as `before` and `beforeId`. Pages cover the log alone; the in-memory list never shifts them.
`epoch` changes whenever rows already read may be gone or have a row saved among them: when the
daemon starts, on Clear or Clear log, and when a capture is saved below the newest row. Rows read
under another epoch are read again from the newest, and a page read under an epoch older than the
latest one seen is never shown.
**Show older** reads these pages and hides, by ID, any row the recent list shows. While it holds
rows, each poll also reads the log from the oldest recent row, or the newest row it holds if that is
older, upward (`since`, up to 500 rows): rows saved since join the older rows above the newest one,
and rows read again replace their copies, so a row the recent list lets go of, however much speech
pushed it out, is already among the older rows. Held rows whose outcome can still change (pending,
resolving, unsure, held or queued) are all read again by `ids` on each poll, 100 to a read, so a
message queued behind a busy agent shows its outcome once it is delivered. A read that finds more than 500, or a new
epoch, drops the rows held, and Show older reads from the newest again. The rows held never exceed
the log's own limits: a row past seven days or past the newest 5,000 leaves them as it leaves the
log. Captures heard in the same
millisecond, late captures dated before the recent list, and new speech while the panel is open
neither repeat nor skip a row, and a clear from any window takes the older rows away at the next
poll. `DELETE /api/voice/heard/log` deletes the stored log only.

**Which dropped speech should have routed.** `scripts/voice-spike/heard-log-report.mjs` reads the
log and prints counts by outcome and rule, the dropped utterances with a roster name (exact or
sound-alike) within their first five words, their share of all dropped utterances, and a ranked
table of the words heard before the name with their position:

```sh
node --import tsx scripts/voice-spike/heard-log-report.mjs                  # the state home's log
node --import tsx scripts/voice-spike/heard-log-report.mjs --names Sidekick,Steve
curl -s 'http://127.0.0.1:7317/api/voice/heard?limit=500' > heard.json
node --import tsx scripts/voice-spike/heard-log-report.mjs --json heard.json --names Sidekick
```

`--db` names another `harness.db`, `--json` reads a saved `GET /api/voice/heard` answer (with or
without the log), `--names` gives the roster to match against (otherwise each row's stored nearest
name, then any name the router matched), `--since` limits the window, and `--format json` prints the
report as JSON. The database is opened read-only, and like the route it reads only rows heard in
the last seven days, even before the daemon's next prune deletes older ones.

With
`voice` off, `GET /api/ui/config` omits `voice` (the stored value is kept and returns with the
flag), and a `PUT /api/ui/config` that names `voice` is refused with 404 and saves nothing.

## Mission Control voices

On macOS and Linux, the daemon can synthesize speech locally with Supertonic 3.
F1 through F5 and M1 through M5 share a 145.3 MB download. Automatic selects F4
when the model has verified and the listener can play audio. The weights come
from Supertone and carry the BigScience OpenRAIL-M licence, including the
use restrictions in Attachment A. [Original model and licence](https://huggingface.co/Supertone/supertonic-3/blob/main/LICENSE)
and [pinned sherpa-onnx conversion](https://huggingface.co/csukuangfj2/sherpa-onnx-supertonic-3-tts-int8-2026-05-11/tree/cca5a0e6c96e1d2c720986bf7e75fcc81dee3ae4).

In **Settings > Voice > Spoken replies > Playback**, Automatic uses F4 once downloaded on a
listener that can play it. Until then it uses the best installed English voice
the Mac listener offers, preferring Premium, then Enhanced, then standard.
Without a playable voice, Mission Control shows the question on screen.
The supervised Mac listener advertises audio playback and its installed English
system voices.

**Speak replies aloud** (`speech.playback`, on by default) is the operator's switch for
all spoken output. Turn it off if the microphone picks up the spoken voice. While it
is off the daemon reports `speech-output` unavailable with the `speech_playback_off`
code, stops any sample or question already playing, and keeps questions on screen.
The picker still lists voices, so you can choose one or download the model first.

Choose any Mission Control voice to save the choice and start the shared
download, or stay on Automatic and press **Download**. Cancel keeps your
selection. Press **Download** to start again, or **Retry** after an error.
A saved voice that is missing stays selected and silent. Install a missing Apple
voice in System Settings > Accessibility > Read & Speak, or choose another voice.
**Play sample** uses the same listener and capture pause as a spoken question.
As soon as the daemon reports a live sample, **Stop** can end it, even while
the picker is waiting for the reply to its play request.

### Speech speed

With the **Voice addressing** preview enabled, **Speech speed** in **Settings > Voice >
Spoken replies > Playback** sets how fast Mission Control voices speak. It accepts whole percentages
from **0% (Normal)** to **100% faster (2×)**.
The default is **25% faster (1.25×)** for any profile that has yet to save a speed,
including profiles created before the slider was available.

The next reply, announcement, routing question, focus confirmation or voice sample uses
the saved speed. A reply already underway keeps its speed through its last part.
Apple voices use their usual speed.
While a speed change is saving, **Cancel sample** drops the queued sample and lets the speed
save finish.

### Direct spoken answers (preview)

With Voice addressing and the **Spoken inbox announcements** preview enabled, open
**Settings > Voice > Spoken replies > Answers**. **Direct answers** lets a session or resident
answer in its assigned voice. Under **Addressed spoken messages**, “Finch, did CI
pass?” can receive a brief spoken answer. **Questions only** uses the responder's
classification of your request. Choose **Any message that invites a reply** to
include addressed invitations such as “Finch, tell me what you think of the draft.”

Scope and intent changes apply to future sends. Choose **Explicit requests only** to
hear answers only when you ask. In either mode, type “Did CI pass? Answer aloud.” in
the conversation reply box or say “Finch, answer aloud: did CI pass?” An explicit
request also works for an instruction such as “Fix CI. Reply aloud.” Quoted commands,
commands inside code blocks, and pasted commands stay text. In the separate Send
box, check **Answer aloud** to request speech for one send, including pasted text.
Editing a queued message rechecks the edited words. The separate Send box also
restores its checkbox choice. Speaking into a focused field dictates a draft.
Answering an inbox question does not ask its author to speak.

The responder calls `spoken_reply` for the delivered request. When native parent
records identify the request, the daemon asks for an ordinary written final. For
a single-input Codex turn eligible for playback, it asks the responder to write the exact proposed answer
and retains a digest. A silent single-input turn uses an ordinary written final. If Codex accepts a steer before the responder sees it, that
plain final can still play. If the responder sees the steer first, it renews its
proposal before writing the final. When native binding is unavailable, for
example when several steers already share a Codex turn, the daemon asks
the responder to append a daemon-issued receipt. That line is visible in native
terminals and exported transcripts. The dashboard shows the full written
answer with the verified receipt hidden. It also hides the request line on the
operator turn that received it, from the turn's first draw: a delivery whose native record is
still being confirmed is hidden as well (`pendingRequestId`), so the line never flashes in the
conversation and then disappears. A line copied from a terminal into another
message stays visible and searchable. Each recipient of a split address has its own
request.

An operator turn carries the request line only while a session voice could speak the answer:
Voice addressing and **Spoken inbox announcements** on, **Speak replies aloud** on, a listener
that can play audio, and the Mission Control voices downloaded
(`VoiceStateStore.spokenAnswersUnavailable`). Mute, a call and a held talk key do not count, since a
held reply still plays after a call. Otherwise the agent receives your words alone and makes no
`spoken_reply` call, so an installation that has not set up spoken replies pays nothing for them.
An operator dispatch reserves its request ID before launch, and the agent's first prompt follows
the same rule. If Pi's terminal environment has too little room for the extra task context,
Pi falls back to the original prompt and keeps the preview's request line.
A queued request follows its conversation through **Continue in terminal**. A session
restored on the same SDK conversation and work episode can verify a staged receipt.
A confirmed interruption retires the pending answer. Interim updates, an unconfirmed send, a mismatched receipt, and a reply
from another resident run remain silent.

An eligible answer plays at most once. It uses the responder's takeaway of up to
two sentences and 25 words, or “My reply is ready.” if the takeaway is missing,
unsafe, or over budget. With [**Always say the agent's call sign**](#saying-the-call-sign-preview)
on, the speaker's call sign comes first. The source mute, call detection, **Speak replies
aloud**, and availability of that speaker's downloaded voice all apply at handoff. Microphone mute
controls listening only and does not silence spoken answers. An answer that a
detected call silences is [held for after the call](#holding-spoken-replies-during-a-call-preview).
While you hold push-to-talk, a verified answer waits for release and is checked again.
Reading the conversation in another window or reconnecting does not repeat it.

#### When a written final is confirmed

The daemon confirms a final by following its native records back to the delivered request.
For Claude, that path can branch: each of several parallel tool results hangs off its own tool
call, and hook results, reminders, environment notes and other records the CLI writes on its
own behalf sit in the path too. Any record that descends from the request continues it. Another
person's input breaks it, for example a steer, a background task's notice or a peer agent's
message. So do a compaction boundary and a record from another branch.

A request whose agent never called `spoken_reply` can still be confirmed, silently. Only the
daemon's once-a-second scan confirms it, and only while the request owns its native turn: the
Claude or Pi parent chain still descends from it, or the Codex turn holds no other input. The
final must be one the scan would accept for a staged reply on that same ownership, and it must
arrive within a day of delivery. The scan stops watching the request when its turn ends, when
another input joins the turn, when the chain is lost or when the request is cancelled. Nothing is
spoken for it, because the agent gave no reply kind.

A staged reply can stay unconfirmed for an expected reason, and its line then stays silent:

- The agent rewrote the exact prose it proposed.
- The agent left out the receipt line it was asked to append.
- One final carried the receipts of several requests, so it could not answer each alone.
- You interrupted the turn before the final.
- The final was written to a replaced transcript file.
- The session ended before the final.
- A relaunch changed the conversation that may answer.

The periodic scan records why it is not confirming a pending delivery as a code in
`operator_request_deliveries.settle_blocker`, with its time in `settle_blocker_at`. It writes a
code only when it changes. A read condition means the scan could not reach or read the
transcript; the next successful read of that delivery clears it, so the code names a current
cause. A final outcome means the scan saw a final and could not accept it; it stays until a later
final confirms the delivery. Confirmation clears every code. No code means no blocker was
recorded, not that the delivery is still watched: an unstaged request whose turn ended, or whose
turn another input joined, stops being watched without a code. Each confirmed final also records how it was
attributed in `final_evidence`: `receipt`, `exact-prose`, `parent-chain`, `turn-only` or
`unstaged-single-input`. The codes and the evidence kinds are metadata only and never hold
request or reply text. `SettleBlocker` and `WrittenFinalEvidence` in
`src/server/voice/direct-answer-records.ts` own both lists.

| Code | Kind | Meaning |
| --- | --- | --- |
| `session-gone` | Read condition | The session left the registry. Recorded only for replies staged in the last 24 hours. |
| `identity-changed` | Read condition | The session now answers as a different conversation, as after a relaunch. |
| `transcript-unavailable` | Read condition | The transcript could not be located or identified. |
| `file-replaced` | Read condition | The transcript file was replaced since the scan began reading it. |
| `transcript-shrunk` | Read condition | The transcript is shorter than the position the scan had reached. |
| `page-misaligned` | Read condition | A read did not line up with the scan position or the file changed during it. |
| `oversized-abandoned` | Read condition | A record too large to read in one pass could not be finished. |
| `scan-error` | Read condition | Reading the transcript failed. |
| `receipt-missing` | Final outcome | A final arrived without the receipt the reply was issued. |
| `prose-mismatch` | Final outcome | The final's prose differs from the exact prose the agent proposed. |
| `shared-turn` | Final outcome | The final could not be attributed to this request alone. A final that carries more than one receipt line settles none of their requests. |
| `cancelled` | Final outcome | The turn was interrupted or replaced before the final. |

### Speaker overlay (preview)

**Speaker overlay** (`voice-speaker-overlay`) is on by default, and needs **Voice addressing** and
**Spoken inbox announcements**. All three switches are under Settings > Feature flags > Advanced. In **Settings > Voice > Spoken replies > Names & captions**,
**Speaker overlay** shows the current session or resident in a small pill below the top right
of the title bar. On Fleet, the pill sits below the Line so its counts stay visible.
After a disconnect, the pill stays hidden until the dashboard receives a fresh snapshot.
It uses the call sign even when **Always say the agent's call sign** is off.
Without one, it uses the speaker's display name. Voice samples and Mission Control's own prompts
have no session speaker and do not show the pill.

**Live captions** starts off. Turn it on to follow the spoken words below the name. Only the
current audio part supplies captions. The Mac listener skips caption recognition on CPU-only
models, on numbered parts of a reply and while a capture is active or draining. This leaves
the recognizer available for dictation while the speaker prepares the next part. Always-on
interruption detection still uses the playing WAV as its echo reference.

When eligible, the listener can align the WAV already playing, even if you turn captions on
midway through it. It checks whole words in sequence against a second local speech
model before using the sound level to locate each later onset. Standalone punctuation stays
in the caption without taking a word's place. If recognition fails or matches only part of
the line, the listener tries once more on the same audio without replaying it. The listener
keeps the first pass if the new words conflict with the accepted prefix or their timings
would run backward after restoring the accepted word starts. If the two
models disagree on spelling, the listener checks the synthesis text against a competing
whole word at the same position and time. When the models group words differently,
the listener matches the full sequence against the caption segments and uses timed
tokens inside each segment. For Japanese, it can also match local phonetic readings
when both passes agree. A transient upload failure gets one separate retry.

When recognition is unavailable or matches only part of a line, the daemon uses
speech activity in the playing WAV to pace the remaining words. It detects when
speech resumes after silence and uses sustained rises in volume for connected
speech. These cues approximate word boundaries. Listener timings take precedence
as they arrive. If there are too few cues, the daemon spaces the words proportionally
across audible intervals in the synthesized WAV, skipping pauses and trailing silence.
These estimates follow the selected playback speed. On interruption, the caption keeps visible words
reached by either the listener or the audio cues. Late timing reports update
that cutoff against the original stop time.
Captions always use the original spoken text. Timings that
arrive during the fade can recover the spoken prefix without extending the one-second deadline.
The dashboard checks progress shortly after each part starts and when captions
are enabled during playback. With captions off, the check carries no caption text.
The dashboard uses the connection's initial clock reading to estimate the response delay.
If that reading is uncertain, it checks the daemon clock up to twice while the overlay is enabled.
If the first progress read fails or takes 200 ms or longer and the part is still playing,
the dashboard checks once more to catch up without repeating earlier words. The browser also
finds word boundaries in text without spaces, such as Japanese.
Timing resets at each new part and works even when the dashboard
and daemon clocks disagree. Written-only text stays out of captions. When playback finishes, the caption
shows the final words even if the dashboard fell behind. In either listening mode, the dashboard
keeps a request open for the current part even when only the call sign is visible.
It can start the fade on a normal finish
or freeze the visible words on interruption before the event stream catches up.
Switching listening modes keeps that request valid for the same daemon and audio part.
If the stop update arrives late, the dashboard removes words
scheduled to appear after the interruption. A progress check that confirms the same part has
stopped applies the cutoff immediately, even if the event stream is delayed.
If the progress check or open request finds a newer part playing, the overlay switches to its speaker and caption
immediately. Older events arriving afterward cannot bring back the previous speaker.
If the next speaker has already finished, the previous speaker disappears immediately,
even when only the call sign is visible.
Turning on captions during playback shows the current spoken words. Turning off captions clears
the words, and turning off the overlay hides the whole pill. The newest setting takes effect
as soon as the event stream, progress check or open request reports it. Older responses cannot
reverse that choice.
The name and caption stay for 800 ms and fade over 200 ms
from the end or interruption of playback. A late stop update shortens or skips the fade.
Turning off captions during the fade clears the words until speech starts again.
A new speaker takes over immediately. Turning off the overlay hides both and keeps your caption
preference for next time.

### Spoken inbox announcements (preview)

With the **Spoken inbox announcements** flag (`voice-spoken-replies`, on by default), Voice
addressing and **Speak replies aloud** all on, a session or resident says one short line when it
files something new for you:

| Event | Line | Switch |
| --- | --- | --- |
| A decision form is filed or revised | "I need your decisions in the inbox: Release date." | **Announce inbox questions**, on at first |
| A question is filed | "I need your answer in the inbox: Release date." | **Announce inbox questions**, on at first |
| A new report reaches the inbox | "I published “Build status” in your inbox." | **Announce reports**, on at first |

Only new items speak, once each. Turning the preview, a switch or a mute on, reconnecting a
listener or finishing the model download never reads out what is already in the inbox.
Reminders, snoozes, opening an item and Publish as scout are silent. A line waits at most two
minutes.

A line's cutoff is its **handoff**: the moment its audio is ready and offered to the listener,
which is shortly before it plays. Until then every change counts. A question answered, withdrawn
or replaced, or a report read, before the handoff drops the line, and a report replaced before
the handoff is announced by its newest title. At the handoff the words are fixed. A replacement
report after that does not change them, and a report already announced stays quiet when it is
replaced. An item answered, withdrawn or read after the handoff stops its line at the next voice
state update (a listener heartbeat, a setting, mute or call change) if it has not finished by
then; the inbox does not interrupt it directly. A question replaced by a retry is the one
exception, described below under **Order and recovery**.

**Wording and privacy.** A line is a fixed template with at most two sentences and 25 words. A
question topic or report title is said only when it is short plain text; one with code, a link
(with or without `https://`, such as `internal.example.com`), a path, an email or street address
("Home address 123 Main Street"), a credential-like word, a credential label such as "password", "API key" or
"token", a sensitive identifier label such as "SSN", "account number" or "date of birth", or a run
of six or more digits uses generic words instead ("I published a report in your inbox."). **Private inbox announcements** (off at first) always uses the generic words,
since titles and topics can otherwise be heard by people nearby. Form choices, answers, report
bodies and attachments are never read. Spoken words stay out of storage and logs, except a line
[held during a call](#holding-spoken-replies-during-a-call-preview), which is stored until it is
cleared so it can be read and played after the call. The daemon's
`voice_announcements` table stores claimed logical keys, claim timestamps and, for audio handed
to a listener, handoff timestamps.

**Speaker voices.** Each session is assigned one of the ten Mission Control voices at random
the first time it needs one, and keeps it across resume, rename, reconnect and restart; a session
that moves runtimes keeps its predecessor's voice, assigning the predecessor one at that moment
if it never needed one. Two sessions may share a voice. A resident speaks in the voice its launch
pinned (see [resident profiles](residents.md#resident-profiles)); only the session its run's task
is bound to speaks as the resident, and another session attached to the same task speaks as
itself.
These voices never fall back to the global voice or a system voice: until the Mission Control
voices are downloaded, or while the listener cannot play them, announcements stay silent and the
inbox items appear as usual. The global voice above still asks routing questions and plays
samples.

**Silencing.** The session toolbar's speaker menu shows the session's voice and mutes that
session; a resident's session shows and mutes its resident, which the resident editor also
offers. A source mute applies at once to lines waiting and playing, and lasts across launches. A
detected call while **Mute spoken replies during calls** is on (even with call auto-mute off), turning **Speak replies aloud** or the preview
off, or turning a switch off stops a line that is playing and drops what waits. Manual microphone
mute controls listening only and does not stop or suppress announcements. A detected call
keeps those lines instead while [**Hold muted replies for after the call**](#holding-spoken-replies-during-a-call-preview) is on too, and with
muting off a call changes nothing: lines play as they do outside one. While the
push-to-talk key is held a new line waits instead of starting, including one whose audio was
being prepared when the key went down, and plays when the key is released if it is still fresh
and eligible; releasing the key never stops a line. **Stop
announcement** in Spoken replies > Announcements stops the current line.

**Order and recovery.** Announcements share the one speech queue with spoken questions and
samples. The line already playing finishes; then a routing question or sample goes ahead of
waiting announcements, which play in arrival order. At most three wait, and the oldest is dropped
first. A question replaced by a retry before its line could be heard (still waiting, or offered to
the listener but its audio never fetched) has that line withdrawn, and the retry is announced in
its place; one whose audio the listener already fetched or started is not announced again. Each announcement uses the same capture pause, holder lease and stop confirmation as a
spoken question. Its handoff is claimed in the database before the listener can receive audio,
so a line is heard at most once: preparation may retry once before handoff, and a daemon that
stops mid-line recovers the listener's hold and does not replay it.

`GET /api/voice/speakers?session=<id>` or `?resident=<profile id>` returns `{ sourceKey, voiceId,
muted, unavailable }`, and `PUT /api/voice/speakers/mute` takes `{ sourceKey, muted }`. Both
answer 404 while the preview is off. The speaker summary also includes `directAnswersOff: true`
when direct answers are disabled. Direct answers use the same queue as inbox announcements.
A producer opens an announcement job with
its event key, voice, priority (`interactive` for a direct answer, served with routing questions;
`background` for notices) and policy checks, and the speech manager alone claims the key and
records the handoff (`src/server/voice/announcement-claims.ts`). A direct answer and a completion
acknowledgment share one final slot per recipient and originating request. An eligible direct answer takes precedence. A start acknowledgment uses a separate slot for the same recipient and request.
With **Work started** enabled, the recipient reports taking a delivered task through
`spoken_reply` with its request ID, kind `work` and `final: false`. Queued sends and ordinary
questions stay quiet. For a request anchored to a native transcript, the daemon waits for
the matching user record before accepting the start. For a steer sent to a busy session,
the native receipt must show that the agent read that input. Its final reply still requires
separate verification. The daemon rechecks turn ownership before handing the cue to the listener
and again when the listener first fetches its audio. If another input takes over the turn,
the queued start stays silent. When the turn ends normally, the daemon withdraws the cue if
the listener has yet to receive its audio. A listener that already received the audio can finish
playing it. A matching native abort can stop a cue already playing. A verified final also
withdraws an unplayed start.
**Completion acknowledgment** says “My reply is ready.” even when the final describes a blocker
or a PR waiting for CI. Turn off Direct answers and leave Completion acknowledgment on to hear
when a work reply arrives without speaking its contents. If you turn off Direct answers while
a direct answer to work is queued, you hear “My reply is ready.” only if Completion acknowledgment
was enabled when the verified final arrived and stays enabled through playback handoff.
Turning Completion acknowledgment back on applies to future replies. Information replies can speak only as direct answers.
Muting the source silences both cues.

The manager also applies the
spoken-line budget to every producer's rendered line before synthesis and again before handoff,
dropping a line over it rather than cropping it. The review and report owners are each handed
their announcer when they are constructed.

### Replies in the inbox (preview)

With the **Voice replies in the inbox** flag (`voice-inbox-replies`, on by default) on, along
with Voice addressing and **Spoken inbox announcements**, the written reply to a voice request is
filed under **Replies** in the inbox whenever it was not fully spoken. "Finch, fix CI." Finch
works and writes its final. If the line Mission Control speaks is the generic cue, it says "My
reply is in your inbox." and a row appears under **Replies** naming Finch's session beside its
call sign, with the age and the written reply. See
[Session names in the inbox](attention-and-alerts.md#session-names-in-the-inbox).

**When a reply counts as fully spoken.** The agent attests it: `spoken_reply` takes an optional
`covers: true` when the spoken version carries the whole reply, and the request line asks for it
only while this preview is on. The daemon vetoes that attestation only when the written final holds
a non-speakable visual block: a fenced code block, a Markdown table, an image, or strikethrough
(`~~`). Incidental written formatting (inline code, filenames, file paths, headings, lists, and
links) does not veto `covers: true`, so natural spoken replies paired with formatted written replies
suppress cleanly under **Only when not fully spoken** (`unspoken`). A reply is fully spoken only
when `covers` was attested for the staged spoken text, the line that played was the longest version
supplied rather than a shorter fallback or the generic cue, no visual block was vetoed, and the
line played unmuted to its end. One pure function decides this (`replyComplete` /
`evaluateReplyCoverage` in `src/shared/voice-replies.ts`), evaluated on the full written final
before the 64 KiB storage limit.

When [Focused Inbox](attention-and-alerts.md#focused-inbox) (`focused-inbox`) is on, the
request marker and Push-to-talk conversation guidance ask for `covers: true` only when the spoken
version carries every result, exception, remaining action and verification detail the operator
needs. Coverage evaluation applies the same visual-block veto without spoken-vs-written token
comparison, and strips only a single validated `<spoken>` transport paragraph in conversation mode.
Speech completion proves playback finished on a listener, never that a person heard it.
Under **Every reply** (`always`), speech never suppresses new confirmed in-scope finals (except when
a held answer was already verified under `unspoken` before you switched to **Every reply**; see
**Held playback and duplicate clearing** below); if saving or filing fails transiently, storage
recovery and delivery-failure notices apply as described under **Changes while a line waits**.

**The reply's brief.** While [Reply briefs](attention-and-alerts.md#focused-inbox)
(`reply-briefs`, on by default) is on with Focused Inbox and Replies in the inbox, `GET /mcp/reports/guidance` also answers
`replyBrief: true`, and a session started then has a `spoken_reply` that takes an optional `brief`
and asks for one with every final reply. It has the lines and limits of a report's brief (see
[Agent reports](sessions.md#agent-reports)): `outcome`, `needsYou`, and optionally `watchOut`. A brief over a limit is
refused with the limit, and a work update cannot carry one. The request line is unchanged, and a
session that started earlier keeps its tool, so its Replies show as written. The brief is written
to be read, so it is never spoken and never affects `covers`. If an agent calls more than once for
one request, the last brief it sent is kept. It is stored with the Reply, deleted with it, and
restated in your answer or follow-up task.

**Held playback and duplicate clearing.** When a call holds a spoken direct answer under
`focused-inbox`, Mission Control attempts to file the written fallback right away (scheduling
bounded storage recovery if that write fails) and binds server-only proof (request reference,
opaque conversation identity, spoken version, full-final coverage verdict, hold-time filing policy
and render fingerprint) to the held record. Proof fields are never sent to the browser. Later, when
**Play** or **Play all** finishes that held line completely, Mission Control clears only that
matching filed written Reply (or settles a matching confirmed unfiled Reply whose filing write
failed so storage recovery cannot create an unread duplicate, handled as `held-playback`) if the
filing policy is `unspoken` at both hold time and verified playback time, the preview and
generation remain live, the Reply is unexpired, the render fingerprint and stored version match,
and no follow-up task or sent reply conflicts. Once verified playback has been recorded under
`unspoken`, a later change to **Every reply** before retry or restart recovery still settles that
already-verified completion. **Clear all**, **Mark read** on held audio, queue eviction,
interrupted replay and ordinary Reply **Play** never clear written Replies. If verified playback is
still awaiting Reply settlement and its completion record cannot be preserved outside
`voice_call_holds`, **Clear all** fails and leaves the held audio in place rather than erasing that
proof. Listeners without
`audioParts` cannot play multi-part long answers from the held list and retain the written
fallback. Turning off `focused-inbox` invalidates held proofs immediately while keeping held audio
lines playable and existing filed Replies intact.

| Request outcome (in scope) | Filed? |
| --- | --- |
| Takeaway played to the end, fully spoken | No with **Only when not fully spoken**; yes with **Every reply** |
| Takeaway played to the end, not fully spoken | Yes |
| Generic cue, or a filtered, expired or over-budget takeaway | Yes |
| Stop, a talk-key press, a call, a source mute or a setting change mid-line | Yes |
| Playback off, a missing voice, no listener, a stale line, a refused admission | Yes |
| Daemon restart while the line's outcome was pending | Yes, at startup |
| The agent posted a report bound to this request | No; the report stands in |
| Request cancelled or never confirmed | No |

An unstaged agent (one that never called `spoken_reply`) files its final only when its native turn
held just this request; that Reply has no spoken version.

**What the line says.** With the preview on, the generic cue says where the reply is: "My reply
is in your inbox." when it will file and the agent's Replies are not muted, otherwise "My reply is
in the conversation." A takeaway that is not fully spoken keeps its words, and the speech manager
adds "More is in your inbox." after the budget check, the way it adds the call sign before the
line. With the preview off every line is unchanged.

**Settings.** **Settings > Voice > Spoken replies > Inbox replies** holds three settings, above the **Muted replies** list.
When [Focused Inbox](attention-and-alerts.md#focused-inbox) (`focused-inbox`) is on, **Settings > Inbox** exposes the same shared Reply filing, scope, retention, and muted-replies editor, warns before shortening retention so older stored Replies are not expired unexpectedly, and keeps **Spoken answer length**, spoken routing consent, and private announcement wording independent of **Written detail** and **Automatic Inbox summaries**.
`mission_settings` can find and read them, and only the dashboard changes them, because they
decide what operator reply text is stored and for how long.

| Setting | Key | Values | Default |
| --- | --- | --- | --- |
| When to file | `voice.spokenReplies.replyFiling` | **Only when not fully spoken** (`unspoken`), **Every reply** (`always`) | `unspoken` |
| Which requests | `voice.spokenReplies.replyScope` | **Spoken requests** (`voice`), **Spoken requests and typed ones that got a spoken cue** (`voice-and-cued`), **All operator requests** (`all`) | `voice` |
| Keep replies for (days) | `voice.spokenReplies.replyRetentionDays` | whole days, 1 to 30 | 7 |

By default only spoken requests are in scope, so a typed request on its own files no Reply even
when its line was spoken. A typed request is cued when its start or final line was handed to a
listener. **All operator requests** includes a dispatch's first prompt. A reply you send from a
Reply is typed, and inherits the scope of the Reply it answers: its answer is in scope whenever
that Reply's own request is in scope under the current setting. Under the default, the answer to
a typed inbox reply to a spoken request's Reply files, and so on down a chain of replies. A Reply
filed for a typed request under a wider scope passes nothing on once the setting is narrowed to
**Spoken requests**. A Reply deleted at its cap passes nothing on. The group also lists **Muted replies** with
**Unmute** for each agent.

The default was `voice-and-cued` when this preview first shipped. A stored scope is always kept,
and the new default applies only where none is stored. Every voice save stores the whole voice
config, defaults included. So an install whose scope was still the old default when it saved any
voice setting stores `voice-and-cued`, which cannot be told apart from a deliberate choice, and
keeps that scope until **Which requests** is changed. An install that had selected **Spoken
requests** or **All operator requests** stores that selection.

**On a Reply.** **Play** speaks the stored takeaway again in the voice recorded on the Reply,
through the speech manager's `reply` purpose: interactive, repeatable, and with no announcement
claim, so it never stops a later Play. **Speak replies aloud**, a call, the speaker's
mute and the voice's availability apply, and a disabled Play says why ("No spoken version was
written." when there is none). Press it again to stop. Play never marks a Reply read. **Mark read**
(Cmd+Enter) removes it. "Finch, mark read" works the way it does for reports: the open card first,
else that agent's only unread report or Reply, else "Open the report first." or "Open the reply
first.". **Mute Finch's replies** hides that agent's Replies from the section and the **to read**
figure without marking them read; filing continues. Report mutes never hide Replies. A Reply opens
and plays after its session exits. Replies raise no notification: the spoken line already named
the inbox.

**Answering a Reply.** A Reply is answered the way a report is (see
[Answering a Reply](attention-and-alerts.md#answering-a-reply)). While its agent can take a message,
**Send reply** delivers your words through its outbox as your own request, naming and restating
the Reply, and removes the Reply at once; the agent's answer files as a fresh Reply. Once a
standard session has ended, **Start a follow-up task** files and dispatches a task in the recorded
repository with your words and the written reply, and **Retry** dispatches it again after a failed
dispatch. A resident that is not running is named in text. The Reply records the follow-up task
and the request its reply became (`follow_up_task_id`, `reply_request_id`), so both survive a
restart.

**Report association and replacement.** When a session posts a report with `post_report`, it may
optionally pass the originating `requestId` from its `[mission-control:...]` request marker. With
`focused-inbox` off, a unique open operator request from the last 24 hours binds as a candidate,
filing no Reply and removing any Reply already filed for that request. With `focused-inbox` on,
Mission Control validates an explicit `requestId` against that caller's delivered uncancelled
request, native conversation, resident run, and 24-hour window (including a final just confirmed),
links a report that omits `requestId` only when a single open uncancelled request is uniquely established, and carries
a verified link across `replaces` only when the same identity, conversation, run, and 24-hour window continue.
Forged or unverifiable IDs are rejected without revealing other sessions while keeping an otherwise
authorized report standalone. Eligible written Replies are preserved rather than discarded and pair
with their single visible matching Report in **Additional details** (collapsing only exact repeats
under **Show original**), while competing roots, pre-upgrade candidates, and cross-run replacements
stay separate. When a verified visible Report supplies the inbox destination for an incomplete or
queued answer, spoken and held cues reflect that visible inbox Report; if a Reply or Report is
hidden, dismissed, or read independently, the other remains unaffected. A report alone never creates
a Reply, and turning `focused-inbox` off restores legacy substitution for new work only while
existing retained Replies stay accessible until handled or expired.

**Changes while a line waits.** Where the final line points is read at every render and handoff. If
**Which requests** narrows to spoken requests while a typed request's line waits, that request
files nothing and its line says the reply is in the conversation. Under `focused-inbox`, hiding the
**Replies** category or muting that speaker also switches the spoken cue away from promising an
inbox Reply while filing continues. If saving a confirmed final to SQLite fails transiently, Mission Control stops promising inbox
delivery, attempts to record a content-free failure marker (in SQLite or, if SQLite rejects the
write, in a fallback file) without logging reply text, and runs bounded retries: initial
confirm-time saves retry within the original outcome deadline, while any failed filing write
retries until the later of the original outcome deadline and a separate bounded storage recovery
window measured from the write failure. Recovery resolves that marker. Mission Control surfaces a content-free failure notice in the
inbox if retries are exhausted during normal operation, if the bounded retry queue evicts a
pending save, if an initial-save retry finds the delivery or session unavailable, or if the daemon
restarts while an initial save or failed filing write remains unresolved with an undismissed
failure marker retained in SQLite or in the fallback file. The notice offers **Open conversation**
and **Dismiss** while that conversation is live; once the conversation has ended, it explains that
the conversation is no longer open and still offers **Dismiss**. If Mission Control cannot save the
dismissal, the notice stays visible so you can try again. `covers` counts only for the version the line speaks: if the agent's first
staging call came while the preview was off and a retry attested a different version, the one
spoken is treated as not complete, so its Reply files.

**Stored, and for how long.** Mission Control stores the written reply (at most 64 KiB; a longer
one keeps its start and says the rest is in the conversation), the agent's takeaway and any brief in
`voice_replies`, owned by `src/server/voice-replies.ts`. Every row is hard-deleted once its filing
time, or its staging time for a row never filed, is older than **Keep replies for**, read or not.
The sweep runs when the daemon starts, every hour and right after the retention changes, with the
preview on or off, so turning it off never stretches retention. Lowering the setting deletes at
once; raising it extends only the rows still present. Deletes use SQLite secure delete, and about
a second later the write-ahead log is checkpointed and truncated, so the deleted text leaves the live
database files too. Another connection's read blocks that checkpoint; it is tried again every 30
seconds until it succeeds, and the daemon schedules one at every start, so a checkpoint the
previous daemon could not finish is not lost. Deleted text can remain in [full-database recovery points](database-and-migrations.md#full-database-recovery-points) until they rotate.
The sweep deletes only the `voice_replies` row. A Send reply restates the written reply in the
agent's conversation, and a follow-up task copies it into the task's intent; those copies belong
to the conversation and the task, so they outlive the cap.

| Content | Stored | Passes through | Never reaches |
| --- | --- | --- | --- |
| Written reply | `voice_replies`, until the cap. Copies outlive it: the restated reply a Send reply delivers stays in the agent's conversation, and a follow-up task's intent stays with the task | the inbox snapshot and events | logs, telemetry, `voice_announcements`, the heard log |
| Spoken version | `voice_replies`, until the cap | synthesis on a final line or Play | the dashboard, logs, telemetry, `voice_announcements` |
| Audio | nowhere | the listener | disk, logs |

With the preview off nothing is staged or filed, the section is hidden, and the routes under
`/api/voice/replies` answer 404. Filed Replies stay hidden and are deleted at their cap. A reply
not yet filed, staged or waiting for its line's outcome, is deleted when the preview turns off, so
it never files, even if the preview is on again before its line ends; that line keeps the legacy
words. Turning it on again lists the unexpired Replies and files nothing retroactively. After a restart,
every reply still waiting for its line's outcome files before the inbox is served.

### Saying the call sign (preview)

**Always say the agent's call sign** (`spokenReplies.sayCallSign`, off by default) sits under
**Your name** in **Settings > Voice > Spoken replies > Names & captions** while the **Spoken inbox announcements**
preview is on. Turned on, every line a session or resident speaks starts with its call sign, so you always
know who is talking. It covers every producer: direct answers and their fallback, Work started,
Completion acknowledgment, and inbox question, decision form and report announcements.

| Line | Off | On |
| --- | --- | --- |
| Direct answer | "CI passed on the branch." | "Finch: CI passed on the branch." |
| Fallback or Completion acknowledgment | "My reply is ready." | "Finch: My reply is ready." |
| Work started | "I’m on it." | "Finch: I’m on it." |
| Inbox question | "I need your answer in the inbox: Release date." | "Finch: I need your answer in the inbox: Release date." |
| Report | "I published “Build status” in your inbox." | "Finch: I published “Build status” in your inbox." |

The form is always `<call sign>: <line>`. The colon adds no word except the name, a speech voice
reads it as a short pause, and unlike "Finch, CI passed." it cannot sound like you addressing
the agent.

The name is the one the [roster](#who-can-be-addressed) knows the speaker by: a session's task
call sign, or a resident's reference name, else its profile name. A session that speaks as a
resident says the resident's name. A task title is never a spoken name, so a session whose task
has no call sign, or whose call sign another agent now answers to, speaks its line unchanged.
Mission Control never invents a name.

The daemon adds the name at playback, in the speech manager that every producer's line passes
through (`src/server/voice/speech.ts`), and the agent is never told about the setting. The
spoken-line budget of two sentences and 25 words applies to the line before the name is added,
so the name never counts against the agent's takeaway. A line that already starts with the name,
as a whole word in any case, is not prefixed again. The name is spoken in the speaker's own
voice, as part of the same line. Only the audio and the spoken line the speech manager prepares
change: the written final answer, its receipt and digest verification, and the dashboard's copy
of the reply stay exactly as the agent wrote them. Like the rest of the line, the spoken words
are never logged. They are stored only while [Replies in the inbox](#replies-in-the-inbox-preview)
is on, and only the takeaway and any [longer spoken answer](#spoken-answer-length-preview), in
`voice_replies` until its retention cap.

The choice is made when a line's audio is prepared. Turning the switch on or off applies from the
next line and never stops a line that is already prepared or playing.

### Spoken answer length (preview)

With the **Spoken answer length** flag (`voice-answer-length`, on by default), Voice
addressing and **Spoken inbox announcements** on, **Settings > Voice > Spoken replies > Answers** shows
**Spoken answer length** under **Addressed messages**:

| Length | What is spoken | Budget |
| --- | --- | --- |
| **Brief** (default) | The agent's takeaway, as before. | 2 sentences, 25 words |
| **Detailed** | An answer the agent writes for listening. | 5 sentences, 90 words |
| **Extended** | A longer answer written for listening, about 60 to 70 seconds aloud. | 10 sentences, 160 words |

The control is disabled, and says so, while **Direct answers** is off. The length is chosen for
a message when it is queued, from the setting then, and recorded with its delivery
(`operator_request_deliveries.answer_level`, schema 128). Changing the setting applies to later messages.

**"In detail" for one message.** Say or type "in detail" as the opening or closing instruction:
"Finch, in detail: what did you change?", "In detail what failed?", "What failed? In detail." That message gets the
Detailed answer even when the setting is Brief, and Extended stays Extended. It never shortens an
answer, and it does not by itself make a message one that is answered aloud: the message must
already be a direct-answer candidate, as an addressed question or an explicit "answer aloud" is.
"In detail" inside quotes, a code block or pasted text is ordinary text, as is "Explain it in detail".

**What the agent writes.** At Detailed or Extended the request line asks the agent, beside the
brief takeaway, for a `spokenAnswer` within that level's sentences and words, written for
listening: no links, paths or code, numbers said as words, and for work what it did and what is
blocked, never a success that did not happen. Mission Control adds no outcome words of its own.

**Checks and fallback.** Before the answer is spoken, a few symbols are spelled out:

| Written | Spoken |
| --- | --- |
| `#` before digits ("PR #2075") | "PR number 2075" |
| An em or en dash beside a word (not between two numbers: "10–20" is a range) | a pause (a comma) |
| `%` after a number | "percent" |
| `…` or `...` | a full stop |
| `/` in a recognized pair of alternatives ("pass/fail", "and/or", "yes/no", "on/off"; not "CI/CD", "TCP/IP" or a path such as "docs/readme") | "or" |
| `&` between words | "and" |

Paths, links, code, credentials, long digit runs, numeric ranges and acronym pairs are left as
written, so they still fail and the takeaway is spoken instead of a changed meaning.
Sentences are counted so that "e.g.", "i.e.", "etc.", "vs.", a title such as "Dr.", a single
initial and a dot between digits ("v2.3") do not end one. Each sentence then passes the same
plain-text checks as a takeaway. An answer over its budget, or one that fails a check, is never
cropped: the brief takeaway is spoken instead, and if that cannot be said either, the generic cue.
With the preview off nothing is normalized and the Brief counter is unchanged.

**Work completions.** At Detailed or Extended, with **Direct answers** and **Completion
acknowledgment** both on, the final of a work request speaks the agent's spoken answer. With
**Direct answers** off it stays the generic cue, so the completion slot never carries content.

**Sentence by sentence.** A Detailed or Extended answer plays as one job in parts, one sentence
each: one event key, one at-most-once claim, one handoff and one capture pause. Overly long single
sentences (more than 35 words or 220 characters) are split into balanced chunks at clause
boundaries (semicolons, colons, commas, conjunctions, whitespace, or internal
punctuation/character boundaries for a single overlong token) before synthesis
while keeping sentence-budget counting and abbreviation rules unchanged. The first part is
prepared within the usual preparation deadline; each later part is synthesized while the one
before it plays, with up to 15 seconds per attempt (`VOICE_SPEECH_PART_SYNTHESIS_LIMIT_MS`,
scaled higher if an individual chunk is unusually long) and one automatic retry
(`VOICE_SPEECH_PART_SYNTHESIS_ATTEMPTS = 2`) on timeout or helper failure while playback stays
active and uncancelled. The listener's inter-part wait (`VOICE_SPEECH_PART_WAIT_MS`, 48 seconds,
matching `Playback.defaultPartWaitMs`) covers both scaled synthesis attempts, transient daemon
stall lag, and the start margin so a retried part can finish without the listener abandoning the
job early. A part that still fails or
runs late after retry ends the answer after the last good part. The tail "More is in your inbox." is the last
part when [Replies in the inbox](#replies-in-the-inbox-preview) files the rest.

**Interruptions.** Pressing the talk key during a long answer, or during Play, stops it at once
(see [Push-to-talk and spoken replies](#push-to-talk-and-spoken-replies)). Stop, a
call, the speaker's mute and turning **Speak replies aloud** or a category off end the remaining parts. A routing question,
a voice sample or a focus confirmation admitted mid-answer waits for the part playing now, then
the answer ends and that line plays: it needs the speaker and the microphone. Every one of these
leaves the answer not fully spoken, so with Replies in the inbox on, its written reply files. A
daemon that stops mid-answer recovers the listener's hold and replays nothing.

**Which listener.** Only a listener whose hello advertises `audioParts` plays parts; the
supervised macOS listener does. Any other listener gets the brief takeaway in place of a long
answer, as one part. Play on a stored Reply speaks its spoken answer at the level it was written
for, in parts, while the preview is on and the listener plays parts; otherwise its takeaway.

Spoken answers, like takeaways, live in memory until the final is confirmed and are never logged.
A final confirmed after a daemon restart speaks the generic cue. With Replies in the inbox on, the
spoken answer and its level are stored with the Reply (`voice_replies.spoken_answer`,
`spoken_level`) until its retention cap, so Play can speak it later.

### Holding spoken replies during a call (preview)

Two switches at the end of **Settings > Voice > Spoken replies > Playback** decide what a detected
call does to spoken replies. They give three states, and playing during a call while also queueing
it is not one of them: the second switch is disabled while the first is off, and no write can store
both (the daemon answers 409 `hold_needs_mute`).

With **Spoken inbox announcements** off, the mute switch still works, since muting silences or plays every
spoken line, including **Play sample**. The hold switch is shown but disabled: with that preview off no session or
resident makes a spoken reply at all (replies are text, with or without a call), so there is nothing to hold, and
the stored hold value takes effect again when the preview is back on.

| State | Mute spoken replies during calls (`muteDuringCalls`) | Hold muted replies for after the call (`holdDuringCalls`) | During a call |
| --- | --- | --- | --- |
| **Mute and hold** (at first) | on | on | Nothing speaks, not a session, a resident or Mission Control's own voice. Every line a session or resident would have said is kept in a list to play after the call. |
| **Mute** | on | off | Nothing speaks, and nothing is kept. Every spoken line is silenced for the whole call, with **Auto-mute on calls** on or off: session and resident lines, focus confirmations, routing questions and **Play sample**, which is refused. A line already playing when the call starts is stopped. Replies still file in the inbox as text when [Replies in the inbox](#replies-in-the-inbox-preview) is on. |
| **Play** | off | off, and disabled | Everything plays as it does outside a call: announcements, direct answers, Work started and final lines, focus confirmations, **Play sample**, **Play** on a held line and **Play** on a stored Reply. The one exception, for routing questions, is explained under [Muting is separate from Auto-mute on calls](#holding-spoken-replies-during-a-call-preview). |

With muting off the settings show a note that replies play through the speakers and may be heard on
the call, so headphones are advisable. Mission Control does not try to detect headphones. Turning
muting back on never turns the hold on by itself: holding stores spoken words, so it is always your own choice, and
Mission Control keeps no memory of an earlier one.

Muting is separate from **Auto-mute on calls**. That switch mutes the listener and is unchanged:
with Play on, the microphone can still be muted for the call while replies are spoken. The one speech it still
affects is a routing question, which stops while the listener is muted for the call, whatever Mute spoken replies
during calls says, as it does when the microphone is muted by hand or the talk key is held.

**Upgrading from the single switch.** Until this change the one switch was "Hold spoken replies during
calls". On kept what a call silenced. Off dropped the replies of sessions and residents: they were not
spoken and not kept, which the label did not say. With [Replies in the inbox](#replies-in-the-inbox-preview)
on, a reply nobody heard was also filed there as text, as far as its reply scope and filing mode allow (a
typed request files only under scope **all** when no cue was spoken). It never silenced everything:
**Play sample** still played, and a routing question stayed silent only while **Auto-mute on calls** was on.
The stored value moves over once, decided by the absence of
`muteDuringCalls` in the stored settings: on becomes **Mute and hold**, and off becomes **Play**,
which is what "off" read as. Anyone who turned the hold off will now hear replies during calls, so
check the setting before the next one. A settings backup from before the split is read the same way
when it is restored.

The call is the one the desktop shell already detects for **Auto-mute on calls**: another app
holding the microphone. Mission Control does not tell one calling app from another, so the panel
says "Call detected", and any app that has the microphone running counts. The log names those
apps ([Reading a call from the log](#reading-a-call-from-the-log)). The hold follows the
detection whatever **Auto-mute on calls** says; that switch decides only whether listening turns
off too.

**What is held.** Every producer's line: direct answers and their fallback, Work started,
Completion acknowledgment, inbox question and decision form announcements, and report
announcements. A line already playing when the call starts stops through the listener's stop
handshake and is held whole; lines waiting behind it are held too. A line its producer would no
longer speak (stale, speaker muted, switched off, over the spoken-line budget) is not held, and nothing is
held while **Speak replies aloud** is off. Microphone mute does not prevent holding replies during a call.

Detailed and Extended answers keep their original words and length setting, even after a restart.
Play reads them sentence by sentence. If **Spoken answer length** is now off or the listener
cannot play parts, the answer stays unread and the panel explains why.

Each line keeps the speaker's call sign (or display name), the time, its words, an estimated play
length and one of the following kinds.

| Kind | Held for |
| --- | --- |
| Done | The final reply to a task |
| Update | Work started, or a new report in the inbox |
| Reply | The final reply to a question or anything else |
| Needs you | A question or decision form waiting in the inbox, shown with a red chip |

Routing questions and focus confirmations are not held: the routing question stays on its card,
and while muting is on **Play sample** answers "A call is in progress and spoken replies are muted. Play a sample after it ends."

**The tray and the panel.** While the call holds lines the menu bar title reads "4 held", and
after the call "4 to play". The tray menu adds **Held Replies: 4 held** (or **to play**), which
opens the tray popover with the held list above Recently heard. The same list shows at the top
of **Settings > Voice > Recently heard** in both the desktop and browser dashboards. From any
other Voice tab, choose **Held replies** beside the listening status. It appears during a hold,
even before the first reply, and stays while the list has entries. You can also search for
“held replies” and choose **Recently heard**. A browser alone cannot detect calls. The desktop
app reports microphone activity to the daemon that serves both dashboards.

During the call the panel says **Voice playback held**,
"Held since 12:41 - 4 replies, about 0:28 to play", and "Auto-listening is also off" when listening
is auto-muted; the play buttons are disabled. A call with nothing held shows the banner during the
call and nothing after it.

With muting on and the hold off, a call keeps nothing, so the panel appears only while lines from an
earlier call are waiting. It then says **Voice playback muted**, "new replies are not kept", and keeps
Play disabled. With muting off a call leaves Play enabled, and the panel says **Held replies**,
"Call detected, and replies play during calls", instead of **Call ended**.

**After the call nothing plays on its own.** The panel says **Call ended** and offers:

- **Play** on a line: plays it in its speaker's voice, with the call sign first when **Always say
  the agent's call sign** is on.
- **Play all**: plays every unread line oldest first, one after another. **Stop** ends it.
- **Mark read**: takes every line out of the count without playing it.
- **Clear all**: empties the list.

A line played to the end leaves the count and stays listed as read; a line stopped or cut off
stays unread. Played and read lines are removed when the next call starts. Playing is refused
during a call while muting is on (with muting off a call does not refuse it), while Speak replies aloud is off, or while the speaker's voice
is not ready, and the panel says why.

**Bound and restart.** The list keeps the newest 50 lines. Past that, a line already played or
read is removed first, then the oldest unread line, and the panel says how many were dropped. The
list, its read marks and that count are kept in the daemon's database (`voice_call_holds`,
`voice_call_hold_state`), so they survive a restart and a long call. The held words are deleted
by Clear all, by the bound and when the next call starts once read. They are never logged.
Turning Voice or the preview off deletes the whole list because no panel or route can then show
or clear it. The daemon also clears the list if it starts with either off. A session can turn **Mute spoken replies during calls** on and **Hold muted replies for after the call** off. Only the operator can turn muting off, because replies then play through the speakers and may be heard on the call, and only the operator can turn the hold on, because it is what stores the words.

#### Reading a call from the log

A hold that starts with no call you recognize, a line heard as its name alone, or a sample that
played during a call can be explained from `daemon.log`. These lines carry names of apps, counts,
durations and causes. They never carry a spoken word, a speaker's call sign or a title.

```sh
grep -E "Voice call|\[voice\] (call|speech)" ~/.mission-control/daemon.log
```

| Line | Written by |
|---|---|
| `Voice call detected apps=...` | The desktop, when the microphone check first sees another app with input running. `apps` lists up to eight distinct bundle identifiers or process names (`us.zoom.xos`; two processes of one app are one name; when more than eight apps hold the microphone, the eight that sort first, so the same holders always give the same list whatever order the system lists its processes in), or `unknown` when none could be read. A holder whose two name lookups (bundle identifier, then process name) both fail is left out of the list rather than given a stand-in name, so a call held only by such apps shows `unknown` and can never replace the last holder that was identified, which the end lines still name. The names come from the same scan that found the call, so they are the apps that held the microphone when it was seen. The log is private to your account (mode 0600), and only app names are written: no window title, no audio. |
| `Voice call apps changed apps=...` | The desktop, when a call goes on but a different set of apps holds the microphone. The same apps listed in another order are no change. |
| `Voice call cleared durationMs=... apps=...` | The desktop, when no other app has input running. Detection looks at the microphone every 500 ms and has no delay in either direction. |
| `Voice call detection failed, keeping callActive=...: ...` and `Voice call detection recovered callActive=...` | The desktop, once each, when the microphone query starts and stops failing. While it fails the last reading is kept, so a call can look stuck. The settings row says "Retrying microphone check". |
| `[voice] call detected muting=... holding=... muteSetting=... holdSetting=... autoMute=... detection=... apps=...` | The daemon, when it first sees a call in a fresh shell report. `muting` says whether the call silences spoken lines and `holding` whether they are kept (`muteSetting` and `holdSetting` are the two switches, `on` or `off`, as the rule read them), `detection` is `failing` while the shell's query fails, and `apps` is the holder list in that report (`callApps`, marked `last-known:` while `detection=failing`). A holders message sampled after that report is written as `confirmed=... apps=unattached:...`, as the hold lines below explain. The daemon keeps only letters, digits, `_`, `.`, `-` and space in a name, turning anything else into `?`, and ignores a list of more than eight names or a name over 100 characters, so a report cannot add a line or a field to the log. |
| `[voice] call cleared durationMs=... unread=... reason=... apps=...` | The daemon, when the call ends. `apps` is the last holder list the shell named during the call, which is not carried over from an earlier call. `unread` is the held list's unread count at that moment, whether or not lines were held when the call began. `reason=shell-report-lapsed` means the shell stopped reporting for 15 seconds, so the daemon ended the call itself. |
| `[voice] call mute started reason=... setting=... preview=...` and `[voice] call mute ended reason=... durationMs=... setting=... preview=...` | The daemon, each time a call starts or stops silencing spoken lines. With **Mute spoken replies during calls** off a call writes neither, so a call you can hear replies on is the one with no mute line. `reason` lists every condition that changed since the last publication, with the same names as the hold line (`call-started`, `mute-off`, `hold-off`, `preview-off`, `voice-off`, `startup`, `other`). `setting` is the mute switch and `preview` Spoken inbox announcements. Never a word of any line. |
| `[voice] call hold started reason=... unread=... apps=...` and `[voice] call hold ended reason=... durationMs=... unread=... apps=...` | The daemon, each time lines start or stop being held. A hold normally follows the call, but it can start or end on its own while a call continues, so it has lines of its own. `reason` lists every condition that changed since the last publication: `call-started` or `call-ended`, `mute-on` or `mute-off` (**Mute spoken replies during calls**), `hold-on` or `hold-off` (**Hold muted replies for after the call**), `preview-on` or `preview-off` (Spoken inbox announcements), `voice-on` or `voice-off`, joined with `+`, `startup` for the first publication, or `other` when the hold changed while none of those did. `apps` is who holds the microphone in the latest report while the call goes on, `unknown` when it names nobody or leaves the list out altogether (never an earlier call's or an earlier sample's name), `last-known:` followed by the names while the shell's microphone query is failing (it keeps its last reading then, so the names are not confirmed), and the last holder once the call has ended. A call whose shell report lapsed before a newer report arrived is ended in the log (`call cleared reason=shell-report-lapsed`, with the holder its last report or an earlier sample named, never a holder sampled after that report) before that report is applied, and the new report then has its own `call detected` line. Hold lines are written only when the held list itself starts or ends, so a hold that carries on across the late report has no hold line at that point and follows the same lifecycle it always did. The shell refreshes the list from every 500 ms sample while a call lasts, and carries it in every report the shell already sends (a change in the call or the capability, the hotkey, and the 5 second heartbeat). When only the holder changes while the call goes on, the shell sends the names alone in a holders message (`POST /voice/shell-holders`), never as a report, so call detection and holds last exactly as long as without the diagnostics. A line written while a call goes on, whether the call-start line or a hold line, names the holder in the latest report, unless the shell sampled a holders message after that report. Such a message cannot be told from one the next call sent while this call's report (a delayed start or a delayed end) is still in flight, so the line writes `confirmed=` followed by what the latest report itself read, then `apps=unattached:` followed by the newer names (`confirmed=us.zoom.xos apps=unattached:com.example.dictation`). `confirmed` is that report's own reading: `last-known:` followed by its names when its microphone query was failing, and `unknown` when it named nobody, never an older reading filling in. The next report covers the message, and later lines name it plainly. The lines that end a call keep their own rule below. Every holder reading, from a report or a holders message, is kept in the order the shell sampled it, and a call reads the readings inside it: from the report that started it to its end. A message from an earlier call, or one sampled after a lapsed call's last report, never names the call it was not sampled in, however late or early it arrives. One older than the report lifetime is dropped. The `last-known:` mark comes from the reading that supplied the names: a holders message is always a successful scan, so it is never marked. One that reaches the daemon before the report that starts the call is kept, since the shell may have sampled it after that report: it starts no call by itself and is read only while a report says a call is on. The last holder that the end lines name is likewise ordered by when the shell sampled it, not by when it arrived, so a heartbeat delayed behind a newer holders message does not put the earlier holder back. The daemon keeps the 32 newest readings and, beyond them, the newest identified one it dropped, so a call held for a long stretch of unresolved readings still names its last identified holder at its end, and the next call, which starts after that reading, never does. |
| `[voice] speech playback purpose=... outcome=... cause=... handedOff=... heard=... sinceStartMs=... durationMs=... textChars=... nameChars=... part=... voice=... kind=... speaker=... call=... job=...` | The daemon, once for every spoken line when it ends, with the `job` of its `started` line. A `handed` line with no `started` line means the listener never reported a start, which can be a line it did not play, one still waiting, or a report that did not arrive. A `started` line with no `playback` line yet may belong to a line that is still playing. One that never gets its `playback` line is consistent with the daemon having stopped before the line ended (a daemon start-up line after the `started` line would say so), but the log alone does not prove it. For a long answer, `heard`, `sinceStartMs` and `durationMs` describe the part named by `part=`, never an earlier part: a part stopped before the listener started it says `heard=no` after the earlier parts' own `started` lines. `heard=yes` means the listener reported that part started, so `heard=yes` with `outcome=stopped` is a line that started and was interrupted. `sinceStartMs` is the daemon's elapsed time from the started report of the part named by `part=` to the line being finalized; for a start the listener reported only in its end receipt, it is the interval that receipt records between the recovered start and the end, or `-` when the two times do not order. It is not audio time: it includes any wait for the listener to acknowledge a stop, but starts afresh at each part of a long answer, so it never includes the earlier parts or the gaps between them. `sinceStartMs` well under `durationMs` (the synthesized length of the current part) is consistent with a cut-off, but neither it nor the character counts can say which words were heard: `nameChars` and `textChars` are lengths, not a position in the audio. `outcome` is `finished`, `stopped`, `failed`, `timed-out` or `dropped`. `cause` says why the daemon ended it (`call-hold`, `call`, `call-auto-mute`, `no-longer-valid`, `text-changed`, `talk-key`, `muted`, `push-to-talk`, `playback-off`, `voice-off`, `withdrawn`, `card-closed`, `yielded-to-next-line`, `next-part-failed`, `handoff-not-ready`, `invalid-before-start`, `invalid-before-handoff`, `over-budget`, `no-target`, `listener-changed`, `claim-refused`, `conversation-ended`), or `-` when the listener or a timer ended it. A routing question that call auto-mute interrupts says `call-auto-mute`, apart from `muted` (the microphone mute) and `push-to-talk` (the listening mode), since only the first is the call detector's doing. |
| `[voice] speech opened purpose=... textChars=... call=... job=...` | The daemon, when a routing question, a sample or a focus line opens. These take no row in `voice_announcements`, so this line is their only record. `job` is the line's random identifier, shared with its `started` and `playback` lines and never derived from its words. |
| `[voice] speech handed purpose=... part=... voice=... durationMs=... textChars=... nameChars=... kind=... speaker=... call=... job=...` | The daemon, when a line is handed to the listener: the same moment `voice_announcements.handed_at` is written, and for every purpose, including routing questions and samples that write no row. A long answer logs one more `handed` line, with its own `part=`, as each later part is handed over; `handed_at` is written once, for the first handoff. It is written at that moment, so a handoff stays discoverable even if no start or outcome follows. It records only that the daemon offered the line to the listener: not that the listener fetched it, started it or played any of it. |
| `[voice] speech started purpose=... part=... voice=... durationMs=... textChars=... nameChars=... kind=... speaker=... call=... job=...` | The daemon, once when the listener first reports a line started (each later part of a long answer adds its own `started` line, with its own `part=`). It is written at that moment, so a daemon that exits before the line ends still leaves it. It records the listener's report that playback began and nothing more: not which words were audible, and not that audio came out. A start the listener reported only in its end receipt is logged when that receipt arrives, which can be after the call cleared, so it reads `recovered=yes startUs=<the receipt's start time> callAtReceipt=...` in place of `call=`: `callAtReceipt` is what the daemon saw when the receipt arrived, never the state when playback began. |
| `[voice] speech synthesis purpose=... part=... attempt=... reason=... retrying=... elapsedMs=... limitMs=... textChars=... words=... speed=... voice=... kind=... speaker=... job=...` | The daemon, whenever neural synthesis fails or times out for Part 1 or lookahead synthesis of Parts 2..N, noting `reason` (`timeout` or `error`), whether another attempt will run (`retrying=yes` or `no`), elapsed time, per-attempt limit, chunk length (`textChars`, `words`), playback `speed`, and the shared `job` identifier. Never logs spoken words or error prose. |
| `[voice] speech-synthesizer failed voice=... part=... attempt=... reason=... retrying=... elapsedMs=... timeoutMs=... textChars=... words=... speed=...` | The daemon's neural synthesizer helper wrapper, when a synthesis request times out (`reason=timeout`), loses its helper process (`helper-exit`, which retries once inside the wrapper), returns an explicit failure (`error`), or returns malformed audio (`invalid-response`). Never logs spoken words. |

`voice_announcements.handed_at` is written before the listener plays a line, so a row says a line
was handed to speech, not that it was heard. The playback line records what the listener reported
(that a line started, and how it ended) and the daemon's elapsed time between those two events. It
cannot show which words reached the operator, or that audio came out at all. When the listener itself
exits, its `Voice listener close pid=... code=...` line shows the same second.

`GET /api/voice/held` returns `{ summary, lines }`, oldest first. `POST /api/voice/held/play`
takes `{ ids? }` (all unread lines when absent) and answers 409 with a `reason` when it cannot
play. `POST /api/voice/held/stop`, `POST /api/voice/held/read` (`{ ids? }`) and
`DELETE /api/voice/held` each answer with the list. All of them answer 404 while the preview is
off. The voice state carries `callHold`: `active`, `since`, `unread`, `total`, `dropped`,
`playing`, `playError` and a `revision` that advances on every change, so a panel reads the list
again only when it changed. `src/server/voice/call-holds.ts` owns the list, and the voice state
(`src/server/voice/state.ts`) decides when a line is held and plays it back through the speech
manager.

### Signed Mac playback checklist

**Signed-helper capability check, November 25, 2026.** The probe ran
`codesign --verify` on the installed Mission Control 2.3.0 listener and the
checkout’s release helper (`dist/native/voice-listener`). It started each helper
against a disposable loopback server and recorded its first hello.
The recorded command `python3 /tmp/f35-voice-hello.py` exited 0 and printed
this line for both helpers. That 2.3.0 helper predates playback shipping on; current
helpers advertise `"audio": true` with their installed English voices.

```text
Protocol 4.1 backend fluidaudio speech {"audio": false, "systemVoices": []}
```

To find the probe in the voice picker review, match `installed-2-3-0-listener-check-command-output.txt`
and its SHA-256 digest `ff90abea7be2766ee02e0347df7fae7fbe6c8cca80e7ee92a6fa77c53e975526`.
Artifact IDs are specific to each snapshot. In round 8, segment 0, this transcript is
`txt_b380b7f45e3b55ee72e8350f75d0b98b`. For the speaker, microphone and on-screen fallback
results, see the [November 25 quiet-room trial](#november-25-2026-quiet-room-trial).

**Pending on hardware.** These picker checks require a signed listener that
advertises playback, with Speak replies aloud on. On that
build, select Always-on and Ask aloud with two named agents. Run each check
with downloaded F4 and an installed Apple voice.

- Play a picker sample, listen for the chosen voice, then use Stop during a
  second sample. Check Recently heard for any words captured from playback.
- Say something either agent could own. Listen for exactly one question and
  answer by name. Confirm that the selected agent receives the message.
- Tap the mute hotkey during a spoken question. Confirm speech stops and manual
  mute stays off. Mute before another question and confirm it stays silent.

With the Voice preview enabled, POST to `/api/voice/speech/model/download` to
start or resume. DELETE cancels an in-progress download. Each file must match
its pinned size and SHA-256, including after a daemon restart. The verified
directory is reported in `VoiceState.speech.model`.

The 2026-11-23 benchmark measured 516 to 539 MB with Supertonic 3 int8 loaded
on an Apple M4 Pro running macOS 26.6.2, Node 26.7.0 and `sherpa-onnx-node` 2.0.3
with two CPU threads. The range covers that Mac configuration only.
[Benchmark conditions and results](plans/voice-spoken-responses/plan.md#how-the-options-were-measured)

The helper loads on demand and exits after ten idle minutes or at daemon shutdown.
A synthesis request has a length-scaled timeout from a 15-second floor (`VOICE_SYNTHESIS_TIMEOUT_MIN_MS`,
aligned with `VOICE_SPEECH_PREPARE_LIMIT_MS`) up to 30 seconds (`VOICE_SYNTHESIS_TIMEOUT_MAX_MS`),
calculated at 1x synthesis cost regardless of playback `speed` and including one retry after an
unexpected helper crash. A resolving card can warm the helper
when Voice can ask aloud using a neural voice. Speech travels over private IPC as
16-bit mono PCM WAV. The daemon caches the last 32 text, voice and speed combinations in memory.

The daemon forks `dist/voice-speaker/synth.mjs` with the verified revision directory
as its argument. A `{ id, type: "warm" }` message is acknowledged after model load.
A `{ id, type: "synthesize", text, voice, speed }` message names a catalog voice such as
`supertonic-3/F4`. The helper synthesizes Supertonic 3 at 1x and applies pitch-preserving
time-stretching when `speed` differs from 1, so faster playback keeps every word without
clipping or shifting pitch. The reply carries the matching ID, WAV bytes and exact
`durationMs`, or `failed: true`.

## Spoken names

An agent is addressed by a name you can say. A [resident](residents.md) answers to its profile
name, or to its **reference name** when one is set. A session answers only when its task has a
**call sign**; a task title is never a spoken name. Any other session is answered through its open
card by starting with "reply".

### Call signs

**Dispatch > Advanced** has a **Call sign** field for every kind, below **Persona**. It is
optional: 1 to 40 characters, trimmed, with inner spaces collapsed. Closed, the fold's summary
names it (`Persona: none · Call sign: Alice`). Reopening a backlog task reads it back, and
clearing it saves `callSign: null`. See [Dispatch and the backlog](dispatch-and-backlog.md#a-call-sign-for-the-task).

A call sign is `Task.callSign`, stored in `tasks.call_sign` (schema 51, nullable, no backfill),
and carried to the session card as `TaskSummary.callSign` while the task has one. It is
annotation, like priority: nothing is provisioned from it, so an update may set or clear it while
the agent runs. `POST /api/tasks` and `POST /api/tasks/:id/update` accept it, and so do the MCP
`create_task` and `update_task` tools; `get_task` and `list_tasks` report it.

`Inbox` is reserved for the [spoken Inbox command](#open-the-inbox-by-voice) in any case and with
or without surrounding whitespace. You cannot assign
it as a call sign, and automatic allocation skips it. A task with a call sign saved before the
reservation keeps the stored value and leaves the voice roster until you give it a new name.

The [voice practice](#the-practice-agents) names, Echo and Nova, are reserved, compared the way the
roster compares names (any case or spacing). Giving any other task one is refused with "Echo is
reserved for the voice practice agents, so no other agent can take it. Choose another call sign."
The Dispatch form and the backlog editor show that message and keep the draft, `POST /api/tasks`
answers 400, `POST /api/tasks/:id/update` answers 409, and the MCP tools return it as an error
(`callSignReservationRefusal` in `TaskManager.create`, and any change to a reserved name in
`TaskManager.update`). Copying the practice identity to get past it is refused too (see
[The practice agents](#the-practice-agents)). A name
that only contains one, such as "Echo Base", is not reserved. A task that held one from before the
reservation keeps it, answers to nothing, and takes a new name only when the operator presses
**New call sign** (see [The practice agents](#the-practice-agents)).

A session card and its Console rail row are always titled by the session's own name, and its
Open button uses that name. While Always-on listens, and in Push-to-talk while the shortcut is
held, a session with a call sign draws it beside its title (see
[Call signs on cards](#call-signs-on-cards)). Push-to-talk between holds, muted, auto-muted for a
call, not listening and Voice off draw no call sign, as does a session without a call sign. The
fleet filter matches a call sign whenever Voice can hear you, including in Push-to-talk between
holds.
Resident cards are titled by their [reference names](#reference-names) both while Always-on
listens and in Push-to-talk (`voiceCardsShowSpokenNames` in `src/shared/voice.ts`).

### Call signs on cards

While Always-on is listening, or while the Push-to-talk shortcut is held, a session card keeps the
session's own title, and its Open button is named by that title (`voiceCardsShowCallSigns` in
`src/shared/voice.ts`). The call sign is drawn as a separate element in the style chosen under
**Settings > Display > Board card > Call sign**. That choice is one radio group, offered while the
`voice` flag is on, with a preview card beside it that redraws as you pick:

- **Subtitle line** (the default): a muted line under the title reads "Say Juniper", with the name
  in green. The title keeps its whole width, and each card is one short line taller.
- **Trailing badge**: a green pill after the title, before the jump key. A long title is cut a
  little sooner.
- **Leading chip**: a chip before the title.
- **Edge tab**: a tab on the card's top border, beside the task type tab.
- **Off**: the title alone. Only the element is hidden: the call sign stays saved, the fleet filter
  still matches it, and voice still routes to it.

The Console rail row has room for one compact pill after its title, which it draws for every
style but Off. The attention inbox draws the call sign its own way whatever the style: a chip
before the session's name in each row, and first on the line under the name in an open item's
header (see [Session names in the inbox](attention-and-alerts.md#session-names-in-the-inbox)). Each style reads "Call sign Juniper" to a screen reader. The choice is
`callSignCardStyle` in the UI config (`CALL_SIGN_CARD_STYLES` in `src/shared/protocol.ts`), stored
and searchable like the other Display choices, and applies to both listening modes. The decision and its
four variants were picked from mock-ups with the operator; the variants were kept as choices.

### Automatic call signs

A task launched without a call sign is given a safe one when one is available, so a session can
normally be addressed by voice. When every safe name is taken, the fallback below launches the
task without one. Assignment happens whether or not Voice is on, so the name is already settled
when Voice is turned on. A call sign you typed, or one set through `create_task` or `update_task`, is
always kept. The name is drawn from `AUTO_CALL_SIGN_DICTIONARY` in `src/shared/voice-call-signs.ts`:
100 everyday nouns of two syllables or more such as Badger, Juniper and Topaz, each of which passes
`validateSpokenName` on its own, and no two of which sound alike. A test holds both rules for every
entry. The dictionary excludes voice practice call signs and voice inbox command names, and
`chooseAutoCallSign` skips both even in a dictionary it is handed. When a reserved name is the
only one left, the task launches without a call sign.

The choice (`chooseAutoCallSign`) skips any name that draws a `validateSpokenName` warning
against a name already spoken for: a resident's name or reference name, the call sign of every
unfinished task, including one still launching or waiting in the backlog, and every call sign on
the roster. Sound-alikes are measured the way routing measures them. Each task starts at its own
point in the list, so concurrent launches spread out. If every name is taken, the choice falls back
in two steps:

1. It reuses the exact name of a finished task that is still listed as not running. That task
   leaves the roster at once, as it would for any agent that takes its name.
2. If no name can be reused safely, the task launches without a call sign. It is never given a
   name that could be heard as another agent's. You can still set one by hand.

The name is chosen in the same synchronous write that claims the launch (`Dispatcher.dispatch`,
and the claim that hands a backlog task to a running agent), so concurrent dispatches cannot take
the same name. It is stored in `tasks.call_sign` like a typed one, so it stays the same for the
task's life, across relaunches and daemon restarts. Clearing it and launching again runs the
choice again. That choice starts at the same point for the same task, so it picks the same name
when that name is still safe, and the next safe one when it is not. With Voice off the name is
still assigned and stored, but no card draws it and nothing routes by voice. Once Voice can hear you, cards show and route it like any call sign: beside the title
while Always-on listens or the Push-to-talk shortcut is held.

A resident's task takes no call sign: the resident answers to its profile's names, and the roster
would leave a call sign out while its card printed it. Creating or updating one with a call sign
is refused (`taskKindTakesCallSign` in `src/shared/voice-names.ts`), and the display name never
calls a resident by one.

### Reference names

A resident profile's **Identity** card pairs **Name** with an optional **Reference name**.
For example, a resident named "Release Captain" can answer to "Sage". The reference name
appears in double quotes on cards, identity labels, and the Voice roster. It
is `identity.referenceName` in the profile's revision JSON, optional with no
default, so a revision saved before it existed reads exactly as before. Clearing it saves it
blank, which means none: a save that left the key out would carry the previous revision's forward.

If Voice is switched off during an edit, saving the profile preserves its stored reference name.

`Inbox` is reserved for the [spoken Inbox command](#open-the-inbox-by-voice). If a resident
already has it as a reference name, Voice uses the profile name. A profile itself named Inbox
needs a different reference name to appear in the voice roster.

Echo and Nova are kept for the [practice agents](#the-practice-agents): saving one as a reference
name is refused with "Echo is reserved for the voice practice agents, so no other agent can take
it. Choose another reference name." A profile saved with one before the reservation still saves and
launches, but voice ignores that name (`activeReferenceName`), so the roster and its cards use the
profile name.

A reference name is a spoken name, not a launch setting, so it applies as soon as it is saved,
also to a resident that is running: the roster reads the profile as it stands, and so does the
display name a card prints. With no reference name, Voice follows the current profile name
as soon as the operator renames the resident. With Voice off, cards use the name pinned at launch.

### Checking a name

Dispatch previews "**Alice,** check the build" and the resident profile previews
"**Sage,** cut the release". Each field shows a four-step meter and one line per warning.
The meter lights four steps, less one per warning.
Warnings never block: Dispatch and Save stay enabled whatever they say. They come from one pure
function, `validateSpokenName(name, roster)` in `src/shared/voice-names.ts`, checked against the
other names on the roster, never against the agent's own entry:

| Warning | When |
| --- | --- |
| `control-word` | The name's first word is, or sounds like (`keysSoundAlike`, so Stopper is heard as stop), a word voice listens for on its own: cancel, stop, reply, answer, submit, option, no (`VOICE_CONTROL_WORDS`) |
| `sounds-like` | It sounds like another roster name, which the warning names |
| `symbols-only` | The name contains no letters or numbers in any script. |
| `common-word` | A one-word name on the bundled list of everyday words (`src/shared/voice-common-words.ts`), such as Will or Sage |
| `short` | A one-word name of one syllable and four letters or fewer, such as Bo |

"Sounds like" compares `phoneticKey(name)`, a Metaphone-style key with Double Metaphone's choices
for initial vowels and B: Steve and Stevie are both `STF`, and Steven is `STFN`. Two keys sound
alike when they are equal, or one edit apart and starting with the same sound: an added or dropped
sound from three codes, a swapped one from four. Two names also sound alike when their first words
do, because speech is routed by its first word. The router compares the same keys with the
same `keysSoundAlike`, so validation and routing agree. A name with no letters a to z, such as
サクラ, has no key: it draws only `sounds-like`, against a roster name it is identical to.

The field's verdict (Distinctive, or each warning's label) is also kept in a polite `role="status"`
region that stays mounted, so a screen reader hears the warnings change while the operator types.

### Who can be addressed

An entry **can take a message** when its state is `running` or `hibernated`: a hibernated task
resumes when a message is delivered to it. A `not-running` entry, such as a resident with no open
run or a session whose task stopped, cannot (`canTakeSpokenMessage` in `src/shared/voice-names.ts`).
Routing decides this once, from the roster state, and uses it for every chooser and second target:

- A duplicate can keep the built-in resident's reference name. For example, if only **Sidekick copy**
  is running, saying “Sidekick, check the build” addresses the copy. When only the built-in Sidekick
  is running, the same words address the built-in. A session call sign follows the same rule.
  Hibernated entries do not count as running for this step.
- With no sole running namesake, the namesakes that cannot take a message drop out. One left is
  addressed with no card. Two or more open the usual chooser with only those rows. When none can
  take a message, the chooser lists them all, as before.
- A later name in the sentence that only `not-running` agents answer to is message text, never a
  second target, so no split-or-mention question is asked about it. A stopped first name stays
  the target, and a message whose only target is stopped still reports that it isn't running.
- Different names that sound alike keep their usual routing even when only one of them can take a
  message: the “Who” question asks which name was said, and offers a stopped agent so the card can
  say it isn't running rather than send the words to another agent.

The daemon's `VoiceNameRegistry` (`src/server/voice/names.ts`) holds the roster, `VoiceState.roster`.
It reads the Registry's own catalogs (resident profiles, open runs, tasks and live sessions) and
recomputes when one of their frames can move it. Each entry is a `SpokenName { key, name, kind,
taskId, sessionId, role, colorId, agent, state }`:

- one per live resident profile, keyed `resident:<profileId>`: its reference name, else its profile
  name; its description as its role; its board colour; `running` while it has an open run, else
  `not-running`. It stays while the profile is live.
- one per task with a call sign that has launched, keyed `task:<taskId>`: its call sign; its title
  as its role; `running` while a live session runs it, `hibernated` while the task is hibernated,
  else `not-running`. A backlog task or an attempt still provisioning its first session cannot
  displace an agent that already answers to the name.

A task that is not running leaves the roster 24 hours after it stopped, or at once when another
agent answers to the same name: a resident, a task that is running or hibernated, or a task that
stopped later. Schema 52 adds the nullable `tasks.retired_call_sign` column to record displacement
without changing the configured call sign. The displaced name stays off the roster even if the other agent gives it up or the
daemon restarts. The task keeps its configured call sign and can answer again when it resumes.
A deleted task leaves at once, even one the Registry had already evicted from memory. Agents that are not running stay listed so the
dashboard can say "<name> isn't running".

When a task stopped is not always known across a daemon restart, so the 24 hours are not an
absolute bound:

- A finished task (done, failed or cancelled) counts from its stored completion time, so a restart
  does not change its 24 hours. That holds for a finished task the Registry no longer keeps in
  memory (it keeps the 50 most recent): while the daemon runs, an evicted named task is kept, and
  a restarted daemon reads the day's named finished tasks from storage
  (`loadFinishedTasksWithCallSign`), not only the 50 it reloads.
- A task that stopped without finishing (its session exited, the task still open) counts from when
  the daemon first saw it stopped, even when the call sign was added later. That moment is held in memory only, so a restart starts the
  clock again and the name can stay listed for longer than a day.

**Settings > Voice** draws the roster under **Names & routing > Addressable names**. Above the
table, a summary strip counts residents, running sessions, any name warnings, and spoken-name
coverage (whether every running session has a spoken name, or how many do not). The table shows the
agent (a resident's profile name in its board colour, a session's task title), its kind, what to
say, its state, and its check, "Distinct" or each warning. It lists every resident and only the
sessions running now; a hibernated or stopped session stays on the roster voice routes by but is
left out of the table. Past 20 rows the table scrolls under a header that stays in view. Under the
table, a note explains how to answer an unnamed session through its open card by starting with
"reply", and says that names are read-only here and set on a resident's profile or in Dispatch
under Advanced.

The roster reaches windows in the reconnect snapshot's `voice` field, on every `voice_state` frame,
and on its own `voice_roster` frame when it alone changes. See
[the event stream](event-stream.md#voice).

### Display names

Both names are the first rank of the display name the inbox plan defines (`agentDisplayName` in
`src/shared/display-name.ts`): with the `voice` flag on, a session with a call sign is
called by it on the review modal, question cards outside the inbox, alert titles, the Away digest
and a report's author, and a resident by its reference name in its board colour. The attention
inbox is the exception: [One name for an agent](attention-and-alerts.md#one-name-for-an-agent)
states how it prints the title with the spoken name beside it. They are voice's names,
so with `voice` off a saved one is kept but names nothing: `sessionDisplayNameInput` takes the flag
as `spokenNames`, off unless a caller passes it, and the ranks below answer as they did before.
Schema 53 adds nullable `author_spoken_name` columns to `reports` and `report_mutes`.
New reports capture both author labels when posted. Switching Voice changes which label is shown,
even after the session exits. Older reports with a single recorded label keep that attribution.
Away previews and return digests also select the label for buffered session events when read.

## The voice state

The daemon publishes one voice state. Its `mode` is one of:

| Mode | When |
| --- | --- |
| `off` | The `voice` flag is off |
| `unavailable` | At least one reason below holds |
| `waiting-for-key` | Push-to-talk is selected and the confirmed shortcut is idle |
| `muted` | Always-on is selected and manual mute is on |
| `auto-muted` | In Always-on, a live shell report says another app has the microphone, and auto-mute is on |
| `push-to-talk` | The desktop confirms a hold in Push-to-talk mode or during Always-on call auto-mute |
| `listening` | Otherwise |

`voiceMode(inputs)` in `src/shared/voice.ts` is the one rule, applied in that order. The reasons,
in the order they are listed:

- `listener`: no listener hello in the last 30 seconds;
- `model`: the listener's hello says no model is loaded;
- `microphone`: a hello or a live shell report says access is denied.
- `shortcut`: Push-to-talk is selected and the desktop has no current confirmation of the configured shortcut.

The state also carries `speech`, `capabilities`, `configuredHotkey`, `registeredHotkey`, `hotkeyError`, `model` and `roster`.
In Push-to-talk mode the state includes a fresh `pushToTalkSession` for the desktop to echo. A report from a prior mode or disconnected desktop cannot resume a hold.
The `push-to-talk` mode comes from the desktop's key-down alone. While that hold is down in dedicated
Push-to-talk and the daemon's listener directive authorizes no capture for it, the state also carries
`pushToTalkBlocked`, one of `VOICE_HOLD_BLOCKS` in `src/shared/voice.ts`: `grant` (the hold's grant was
revoked or never covered this press), `speaker` (a spoken reply still holds the speaker), `listener`
(no listener is ready to take a directed hold, no listener has polled a directive yet, or the desktop
could not hand this press to the listener) or `microphone` (no microphone access). It clears when
capture resumes for the same press and at key-up. The indicators read it; nothing else does.
`localHoldPolicy` is still published in dedicated Push-to-talk, with `autoMuteDuringCalls` always
`false` whatever is saved, because an older desktop requires that field and withholds a hold during a
call when it is true. A current desktop and daemon never read its value.
Every window receives the saved chord and current shell registration together when either changes.
The dashboard shows a shortcut only when the shell confirms the exact configured chord,
reports the hotkey capability and has no registration error. Until then the indicator shows its
click action. A missing or expired confirmation yields `registeredHotkey: null`. The capabilities and
`hotkeyError` are copied from the latest shell report and lapse with it; with no report they are
absent and `hotkeyError` is null. `listener` is the daemon's own reading, never the shell's: available while a
hello is live, unavailable with the reason while a hello was refused for its protocol version, and
absent otherwise. The daemon also owns `speech-output` and reports the reason while a listener cannot speak.
Its `speech_playback_off` code means Speak replies aloud is off and takes precedence
over every listener reason except an unconfirmed stop. Its `speech_playback_unsupported`
code means the listener cannot play audio. Both keep questions on screen. The
`speech_voice_unavailable` code means the listener supports playback but voice
selection found no match. The picker uses the choice and download state to
offer the appropriate remedy.
A missed speech stop confirmation makes the listener unavailable even while its hello is live.
The daemon sets `capabilities.listener.code` to `speech_stop_unconfirmed`, which tells the shell
to replace the helper after a brief 2-second grace (`VOICE_LISTENER_UNCONFIRMED_GRACE_MS`), so a
transient stall that clears as an in-flight `ended` report drains does not kill a healthy listener.
Routine `/voice/shell-report` posts use a 7-second timeout with one bounded retry (`SHELL_REPORT_TIMEOUT_MS`,
`SHELL_REPORT_RETRY_DELAYS_MS`) so brief daemon stalls do not lapse the 15-second shell lease.
The accompanying `reason` supplies the display text.
`model` is the speech model manager's reading (see [The speech model](#the-speech-model)), and
`roster` is [who can be addressed](#who-can-be-addressed).

### Routes

Dashboard routes live under `/api/voice/` behind the loopback gate:

- `POST /api/voice/speech/audition` returns the sample job ID when queued. It returns 409 when no voice is available, two jobs are already waiting, or playback is stopping. An immediate preparation failure returns 503. The `voice_state` event and the reconnect snapshot expose the most recent terminal audition result as `speech.lastAudition` with its `id` and `state`.
- `POST /api/voice/speech/stop` requests a stop. A card includes its job ID to avoid stopping a later job.
- `GET /api/voice/config` returns `{ config }`; `PUT` applies a patch and returns `{ config }`.
  Each ordinary dashboard edit gets 15 seconds from the time it leaves the local queue.
  The dashboard uses the request and response times of daemon snapshots to estimate expiry.
  A slow response preserves an earlier, more precise estimate. If the initial estimate is too
  imprecise, the dashboard requests another sample within the edit's original time budget.
  The daemon rejects an expired patch before changing any setting.
- The dashboard reserves a provider selection with `POST /api/voice/config/provider-intent`
  and sends the returned ticket in the config write's `x-voice-provider-ticket` header. A newer
  selection can commit immediately. An older write arriving afterwards receives 409.
  When a key report confirms a newer selection, the provider menu follows it even if
  the older write is still waiting for a response.
  A window with a stale view can retry Off when the daemon's last provider intent
  predates the click. An intervening reservation also invalidates that retry.
  An uncommitted reservation also counts when ordering clicks from different windows.
  Dashboard windows share the daemon's latest reservation receipt before submitting a write.
  A click carrying that receipt follows the reservation even if its response arrives much later.
  This protects a pending Off from a delayed opt-in and a pending provider from a delayed Off.
  A later opt-in can still switch providers if its window observed the current selection.
  The dashboard gives a provider change 75 seconds, including its reservation, write and any
  retry. If the change times out, it reads the current configuration and provider from the daemon.
  The daemon binds that deadline to the signed ticket and rejects a write that arrives after expiry.
  Fields replace, `cancelWindow` and `speech` merge per key, and an unknown field or out-of-range value is a 400.
- `GET /api/voice/mute` returns an uncached `{ state }` snapshot. Live captions use the elapsed
  playback time only when the speech job and part still match the caption on screen.
  With `?whileSpeaking=<playbackRevision>`, a request follows the playing part across listening-mode
  changes. The response includes `waitReason` (`playback`, `settings`, `cancelled` or `timeout`).
  A disabled overlay returns `settings` whether it was turned off before or during the wait.
  The dashboard renews a settings wait only if its newest confirmed settings still show the
  playing part. If the request fails, the dashboard retries once while that part is still active.
  A timeout reported by the daemon ends the wait without a retry.
- `POST /api/voice/mute { muted }` sets `muted` and returns `{ state }`. A hotkey tap sends `{ toggle: true }` so even successive taps before a state update toggle the current value. While voice is enabled,
  the reply and the event stream carry the same daemon-scoped `modeVersion`. The dashboard
  displays the newest confirmed mode whichever arrives first.
- `GET /api/voice/devices` returns `{ devices, listener }`: the live listener's input devices, empty
  with `listener: false` when no hello is live.
- `POST /api/voice/model/download` starts the download and answers 202 with `{ model }`. A download
  already running or a model already verified is not started again. With no model for the
  configured backend it answers 409 `model_unavailable` with the `reason`.
- `DELETE /api/voice/model/download` cancels a running download, removes what it wrote, and returns
  `{ model }` as the disk now reads.
- `POST /api/voice/practice/utterance { text }` routes one typed line among the voice practice
  agents only. See [Voice practice](#voice-practice).

Token routes live under `/voice/` and check `x-harness-token`, as the hook ingest does:

- `POST /voice/listener/supervised` records a supervisor’s start or confirmed exit.
- `GET /voice/speech/jobs/:id/audio` and `POST /voice/speech/jobs/:id/events` serve the holder’s WAV and accept its playback reports. These routes, listener hellos and directive polls use the private `x-mission-voice-instance` header. The hello body lists playback capabilities. Only its header identifies a speech target. The capture lease still uses `x-voice-listener-id`.

  A [qualified Always-on listener](#always-on-listener-qualification) sends a receipt with
  each playback event below. The table uses `start` for `{ generation, grant, part, startedUs }`.
  Copy the UUIDs from `conversation.generation` and `conversation.overlap.grant`. Use the
  one-based audible `part` (`1` for a single part) and its physical start time `startedUs`.
  All timestamps are integer microseconds on the same monotonic host clock. `...start`
  means to repeat those four fields directly in the receipt.

  | Event field | Receipt | When to send |
  | --- | --- | --- |
  | `started.playback` | `start` | When the player starts the part. |
  | `part-ended.finished` | `{ ...start, finishedUs }` | When a non-final part finishes naturally. Repeat `part` at the top level of the event. |
  | `ended.finished` | `{ ...start, finishedUs }` | When the last or only part finishes naturally, with `outcome: "finished"`. |
  | `ended.interruption` | `{ ...start, onsetUs, stoppedUs }` | When confirmed speech stops the reply, with `outcome: "stopped"`. |

  `finishedUs` is the physical end of the part. Keep the original speech onset in `onsetUs`
  even if it precedes this part. Use the confirmed local stop time for `stoppedUs`. Between
  parts, use the last audible part's start fields and the time the listener cancelled the
  remaining reply. The confirmed stop must occur within 500 ms of speech onset, and the
  daemon must receive the `interruption` receipt within 2 seconds of that stop. Both limits
  are inclusive. A stop without `interruption` cannot carry the turn into resumed capture.

  If `started` is still awaiting acknowledgment, either `finished` receipt or the
  `interruption` receipt can recover the playback start. The daemon verifies that the same capture
  owner and player instance fetched the current part under the same job, generation and
  grant at or before `startedUs`. An acknowledged start must match exactly.

  Before uploading a retained turn, wait for `capture: true` with the same
  `conversation.generation` and a `captureRevision` equal to the receipt's `grant`.

  - An accepted `ended.interruption` registers its `onsetUs` on that grant. Skip the
    separate speech start report for that onset.
  - After natural completion (`ended.finished`), the listener must register the retained
    onset. Once the grant resumes, send `POST /voice/listener/speech?revision=<grant>`
    with `{ phase: "start", speechStartUs: onsetUs }` before uploading the turn. Use the
    original speech onset, even if the turn ended while waiting for capture to resume.
- A listener with a loaded recognizer can add `timings=1` to the audio request. When the audio
  response or a later directive for the playing part includes `X-Mission-Caption-Timing: 1`,
  it reports a `timings` event with the one-based `part`
  and `words` containing `text` and `startMs` relative to the WAV. The daemon keeps only the start
  times of the matching prefix of the synthesis input and discards the recognition text. The
  response includes `matchedWords` and `complete` so the holder can retry an incomplete match.
  With captions enabled, the holder can set `includeReference` to receive the normalized words
  of that part as `reference` on a partial match. Repeating the last identical report returns
  its acknowledgement during playback or the original interruption fade. A longer report
  must preserve all accepted start times. While an interrupted part fades, the daemon
  still accepts extensions from that part's holder and
  publishes only the count of matched words that started by the original stop time.
- On `GET /voice/listener/directive`, `capture: false` and `speak: null` without
  `conversation.overlap` signal a microphone pause. Before the first playback part, a
  qualified Always-on listener may also receive `conversation.leadIn` with `{ job, from }`.
  `job` identifies the pending reply and `from` is the preceding ordinary capture grant's
  `captureRevision` UUID. The listener can preserve speech across this pause only when
  `conversation.generation` matches the current call and `from` matches the open tap.

  - If speech is already confirmed, finish the turn on that ordinary grant before
    acknowledging the pause. Keep polling with the previous directive revision while
    recording, decoding or submitting the turn.
  - If only an unconfirmed opening is buffered, save it in memory before closing the tap.

  Close the tap, then acknowledge the pause by sending the pause directive's `revision`
  on the next poll. Restore any saved opening on the new overlap grant only if the next
  directive offers part 1 of the same job with the same `conversation.generation` and
  `conversation.leadIn`. Otherwise discard the opening.
- Multi-part jobs ([Spoken answer length](#spoken-answer-length-preview)): a listener that sends
  `speech.audioParts: true` in its hello can receive an `audio` directive with `part` (1-based) and
  `last`. It fetches each part with `GET /voice/speech/jobs/:id/audio?part=N`, which serves only the
  part the directive names now, and posts `{ "type": "part-ended", "part": N }` when a part other
  than the last ends unstopped. A qualified Always-on listener adds the `part-ended.finished`
  receipt above. The job stays held between parts. While the next part is being prepared,
  a qualified listener can receive `capture: false` and `speak: null` with `conversation.overlap`.
  Keep the existing microphone tap open and retain its buffered audio only if `conversation.generation`
  matches the current call and the overlap's `job`, `part` and `grant` match the tap for the
  part that just finished. Never open a tap from this silent directive.
  `ended` closes the job and releases the hold. A `finished` outcome on `ended`
  before the last part counts as stopped. A listener without `audioParts` never receives part fields.
- `POST /voice/listener/hello { backend, version, devices, modelLoaded, microphone, speech?, reportsSpeechOnset?, interruption? }`,
  sent by a listener every 10 seconds. If present, `interruption` requires exactly three fields.
  Set `method` to `"near-end-v1"`, `inputDevice` to the selected input ID and `route` to a UUID
  identifying the current input and output route. Keep that UUID stable across hellos until
  the route changes. See [Always-on listener qualification](#always-on-listener-qualification)
  for eligibility. `version` is the listener protocol version. A hello with a different
  major version from this daemon's (`4`) is refused with 409 `unsupported_protocol`.
  If there is no other active owner, the state's `listener` capability says why.
- `POST /voice/listener/speech?revision=…` accepts `{ phase, speechStartUs }` from the
  listener that owns capture. A `start` reports speech onset. After push-to-talk
  release, the daemon still accepts an onset from that hold's revision if the sample falls
  between key-down (inclusive) and the release cutoff (exclusive). For a direct hold, FluidAudio
  keeps its dated onset request open for up to two minutes. Other captures wait up to one second. During speech, a `focus` request lets either listener
  discover an editor that gained focus after onset. When the acknowledgment includes
  `x-voice-dictation: 1`, the listener can send `preview` updates with the current transcript in `text`.
  The final utterance carries the same onset and capture revision.
  A `finish` releases a segment that produced no accepted transcript, including overlong
  audio once it can no longer be recovered at key-up.
- `POST /voice/listener/endpoint?revision=…` checks an uncertain pause in an Always-on turn.
  Use the turn's capture revision in the query and send `{ generation, onsetUs, lastVoiceUs, text }`.
  The `x-voice-listener-id` header must identify the current capture owner. Set `generation`
  to the active call's `conversation.generation` UUID. Use monotonic host microseconds for
  the registered speech onset (`onsetUs`) and the last voiced sample (`lastVoiceUs`).
  Send only the end of the partial transcript in `text` (1 to 240 UTF-16 code units after
  trimming). The daemon accepts one check per pause, starting at 900 ms of silence and
  ending just before 2.5 seconds. A new pause must have a later `lastVoiceUs`.
  `{ "complete": true }` allows early completion only if the same turn and pause are still
  current. Ignore the result if speech resumes, ownership or generation changes, or the
  deadline passes. On `{ "complete": false }` or a failed check, keep the local deadline.
- `POST /voice/shell-holders { callApps, reportedAtHostUs }` carries only who holds the microphone while a call lasts (at most eight bundle identifiers or process names, each limited to letters, digits, `_`, `.`, `-` and space, so the daemon log cannot be given a line or a field). It is not a shell report: the daemon never reads it for the call, the microphone permission or the key and it renews nothing a report renews, so it cannot lengthen a call or a hold. Only the daemon's call and hold log lines read it, and only when the shell sampled it after the latest report.
- `POST /voice/shell-report { capabilities, microphone, callActive, pushToTalk, pushToTalkSession?, reportedAtHostUs?, pushToTalkPressedAtHostUs?, pushToTalkReleasedAtHostUs?, pushToTalkUndelivered?, registeredHotkey, hotkeyError }`,
  sent by the desktop shell. `pushToTalkUndelivered: true` says the desktop could not write the dated
  press to the listener's hold pipe; it is sent only then and read only while `localHoldPolicy` is
  published. A daemon that predates the field drops it. A dated report lapses 15 seconds after observation. An
  accepted undated report lapses 15 seconds after arrival. Capability ids this build
  does not know are dropped rather than refused. When a shortcut trial fails, the desktop
  echoes its `pendingHotkeyId` in `hotkeyError.trialId`. Only a matching refusal ends that trial.

### Form capture protocol

The daemon has a private subscription for capture activity. It starts inactive and requires a
subscriber before it asks a listener for activity. Capable listeners send
`x-voice-form-capture: 1` on hello. The hello body stays compatible with older daemons.
A capable listener starts reporting only when its directive includes a `formCapture.stream`
ID. On the next directive poll, `formStream` echoes that ID, or an empty value if no stream
was offered. A changed stream wakes the poll independently of capture authorization.
The daemon can still expose authorized finals once to a subscriber for a legacy listener.
It identifies those captures as final-only.

`POST /voice/listener/form-activity?revision=…` accepts starts, pauses, cumulative words and
invalidations from the current capture owner. Updates use the capture grant or revision and
its first onset for identity. A start after a pause inside the same capture keeps that identity.
The listener measures the 750 ms pause in classified PCM. The overlay preference, decoder
latency and end-of-speech setting have their own clocks and rules. If ordinary capture ends
sooner, the listener can still report a classified pause while final recognition is pending.
The final settles any remaining speech. The daemon applies custom words to previews
before it offers them to a subscriber. Swift dates each preview at the end of its PCM
snapshot in monotonic host microseconds. Finals come through the existing utterance route and
replace earlier text when recognition changes. A held pause carries no release authorization.
The final must pass the same release and cutoff checks as ordinary dictation.
Swift enrolls a held capture for private activity only before its first onset. A stream
attached after that point receives the authorized final as final-only. A tap gap invalidates
the existing private capture for the rest of the hold. Ordinary capture still decides
which phrases can be joined and delivered at key-up.
Both listeners let later captures publish their own previews while an earlier preview finishes.
If Sherpa final recognition or upload fails, the started capture is invalidated.
Sherpa limits how long an ordinary final waits for queued form reports. A start still
waiting to be sent when a capture settles is dropped. If the ordinary final is delivered,
the daemon marks it final-only. If an invalidation overtakes a start, the daemon remembers
that identity through the capture timeout and refuses the late start.

The private stream holds up to 64 capture identities with up to 16,384 characters of cumulative
text per unresolved capture. It forgets final text after delivery. Drops, revocation,
unsubscribe and timeout invalidate unresolved captures. Overflow invalidates the stream when
it cannot make room by removing a terminal record. Form activity is ephemeral and travels
only between the listener, daemon and subscriber.

An Always-on deadline check binds a unique ID to the listener, live capture revision and host
deadline in microseconds. Swift advances coverage on contiguous, classified microphone frames.
Sherpa's development WAV path dates PCM when it enters the detector and waits for the 512 ms
onset lookback to clear the deadline. A confirmed start uses the first window in Silero's
confirmation interval, so earlier background audio above an amplitude threshold cannot date
the start. Sherpa cannot prove live-microphone coverage or extrapolate
past the recording. Both send an authenticated `form-coverage` acknowledgement only after
earlier boundary reports have completed. Confirmation returns any reserved capture IDs whose
speech started strictly before the deadline, even if recognition is still pending. A consumer
waits for each reserved capture's authorized final or terminal invalidation before using its
words. A confirmed empty set establishes quiet. An input gap, revoked capture, failed report or missing
acknowledgement makes the affected coverage unavailable. Swift and Sherpa can resume activity
and confirm a fresh deadline window after a refused report. If either listener's report queue fills,
it sends an invalidation for the affected capture after draining the queue if its start may have
reached the daemon. Sherpa withholds coverage while a discard is awaiting cleanup. Both listeners
retry failed cleanup before a later check can confirm. A later
onset can resume reporting on the same subscription. An acknowledgement must arrive before five
seconds have elapsed past the deadline, even when the daemon's expiry callback has yet to run.
When Sherpa receives overlapping checks, each retains its own deadline and acknowledgement.

Direct and daemon-directed push-to-talk both support held activity and verified finals.
Deadline checks for those modes return unavailable. The desktop hotkey callback and its reports
can carry a delayed press or release, and currently provide no guarantee that all physical edges
through a given timestamp have arrived. Ordinary message cancellation keeps its existing check.

### Desktop hotkey and microphone contention

Choose the hotkey row in **Settings > Voice**, then press a chord. Escape cancels recording.
In Always-on mode, a tap toggles manual mute from any app. If the daemon refuses the toggle or its reply is lost,
the tray opens with the result of a fresh status check. During call auto-mute, hold for 350 ms
to talk and release to resume auto-mute. If key-up is lost, capture closes when the negotiated hold watchdog expires
and the unfinished utterance is discarded. Manual mute takes priority. When macOS refuses a shortcut,
the warning names the chord still registered, or says when none is in force. Settings saves a
replacement only after the desktop confirms registration. While waiting, the row shows the
proposed chord. If confirmation takes longer than 15 seconds, the row identifies the edit
that expired and the shortcut that remains saved. Restarting the desktop after a refusal
restores the saved shortcut. If the trial expires, Voice releases its temporary binding
even when another app has since claimed the saved shortcut.
Settings waits for the desktop to release the shortcut for the current recording request.
Recording the same chord again keeps the binding without toggling mute. Setup and the
hold-to-talk hint continue to show a saved shortcut that the desktop confirms is still active.
When VoiceOver is on, Voice leaves Control+Command+Option+V available for VoiceOver’s next
visited link command. Choose a different mute shortcut in Settings to use both at once.
If you keep the default, Voice registers it again when VoiceOver turns off.
Typing and navigation keys require Command, Control, or Option.
On upgrade, the stored Phase 1 default Control+Option+M moves to Control+Command+Option+V.
Older saves could not distinguish choosing that exact chord from inheriting it. You can
select it again after upgrading. Voice remaps the shortcut when the keyboard layout changes.

On macOS 14.2 and later the shell samples CoreAudio running input every 500 ms. It excludes
the shell and its listener by process ID. Any other process using input, including a recorder,
can engage auto-mute. If a poll fails, Settings reports the error and Voice keeps the last
confirmed input state until a poll succeeds. You can still turn auto-mute off during a polling error. On November 23, 2026, CoreAudio reported Zoom 7.1.9 (88375) using input
in all eight polls while Zoom was muted during a call and in none of the eight polls after
leaving the call. Other call apps are untested. [S6 microphone observations](voice-spike-findings.md#s6-another-app-on-the-microphone)

Earlier macOS releases
show call detection as unavailable. Turning off the Voice preview releases the shortcut and
stops sampling. The desktop report includes the current registration and dates physical
key edges on the audio host clock.

### Following it

The dashboard and the desktop shell follow the state through the `voice` snapshot field and the
`voice_state` event. When each is sent, and the one frame that says voice is off, are in
[the event stream](event-stream.md#voice).

## Tests

On December 3, 2026, the release macOS listener received 4,800,000 mono samples at
16 kHz through its microphone tap at recording speed. Using the installed CPU FluidAudio
models, Always-on delivered all 985 addressed message words in order after closing silence.
Dedicated Push-to-talk delivered the same words after key release. Each run produced one
pending card and one session delivery receipt. With 302 seconds of input, each mode
reported the 300-second limit and produced zero receipts. The successful capture processes
peaked at 1.97 GB (Always-on) and 1.92 GB (Push-to-talk), including the CPU models,
XCTest and the in-memory audio fixture.

On November 25, 2026, the macOS long-message test ran under the installed Mission Control
2.3.0 desktop runtime with the release Swift listener and local CPU-only FluidAudio models
(`parakeet-v2-ee09c569-ctc110m-accdafd8`). It fed 60 seconds of synthesized speech
(960,000 samples at 16 kHz) into the microphone tap in real time. With either three
seconds of closing silence or a push-to-talk release, the dashboard showed one pending
message and the addressed SDK test session received all 197 message words in order
exactly once.

No-Mistakes Review run `a34548e5-84be-44e2-b104-df06c5fa0eff` retains the result as
`desktop-delivery-command-output.txt` (SHA-256
`7a37037f2d4076584e643d8460e75fbd3a2a5903208d3342817b9bdfb0d9f676`).
To repeat the measurement, follow
[macOS voice build and tests](../CONTRIBUTING.md#macos-voice-build-and-tests) and run the
[long-capture spec](../e2e/specs/voice-long-capture.spec.ts).

The [push-to-talk hold spec](../e2e/specs/voice-push-to-talk-hold.spec.ts) drives the same
release listener with two dedicated holds. The first holds through a 3.5-second pause, longer than
the saved one-second delay, and says “bagel”; the second addresses another agent. While each key
is down it samples Recently heard, the pending cards and the session receipts and requires that
none changes. It then checks one message per hold with every word in order, a live transcript that
kept the words from before the pause, delivery of each message to its own session, and the
disabled Always-on settings still holding their saved values. A second test plays the same kind of
audio in Always-on and checks that the delay still ends a message and the separator still splits one.
`native/voice-listener/Tests/VoiceListenerTests/HeldMessageTests.swift` covers the hold's single
onset, the joined message and its timings, the cached preview and the discard of a hold that lost speech
to an input gap or to a later phrase passing the capture limit, with the hold's onset settled once.
`test/voice-listener-lifecycle.test.ts` checks that the listener then reports the capture limit once
for the hold and posts nothing, and `test/voice-state.test.ts` that each hold's live transcript starts
empty, keeps its words through a pause and clears at key-up.

### First-preview hold measurements

[`e2e/specs/voice-first-preview-hold.spec.ts`](../e2e/specs/voice-first-preview-hold.spec.ts) checks
that a switched-off flag leaves the hold out of the directive, that its toggle changes the Always-on directive live without a new capture
grant, and then measures the hold through the real overlay. Each native test drives the release Swift
listener loop with a 16 kHz playlist at microphone callback pace, into an isolated daemon with three
call-signed sessions. It plays the playlist once with the flag off and once with it on, and records
every text the dashboard's live transcript overlay shows with its time. Both native tests require
that the final transcripts, their routes and their outcomes are identical in the two runs.

The synthesized test, whose windows are labeled, also requires in each run that Carol's confirmation
is cancelled and that the spoken "Cancel." after it is recorded as a control action. It then compares
two whole-run counts: the number of non-speech windows that showed words may not be higher with the
flag on, and the number of utterances that reached a useful preview, meaning a preview whose first
word is the word spoken, must be the same in both runs. Because the overlay draws finals too, it
also requires live previews on their own: in each run, at least 3 of the 9 utterances whose final
lands in their window must show the spoken word before that final. A final shows once, as its
window's last change, so a correct text that another change follows is a live preview. It asserts
nothing per window or per utterance; the per-window results below are measurements. Each run writes its counts, timings and
recognized text, never audio, to `e2e/.artifacts/voice-preview-hold/`. With `MC_E2E_EVIDENCE` set it
also films the overlay corner and writes captioned GIFs of the "Okay." reply and the "Yes." after
typing, with the flag off and on, for review, each with a single-frame sheet of the frames around
speech onset and every change of the overlay's text.

The synthesized playlist mixes macOS `say` speech with a synthesized room floor of about -44 dBFS.
It has 6 non-speech windows (room only, fast and slow typing, a knock, a breath, a knock and a
breath) and 11 utterances: five one-word replies ("Yes.", "No.", "Okay.", "Stop.", and "Yes." after
typing), five call signs ("Max, stop.", "Steve, check the build.", "Steve, stop." after a knock, a
quiet "Max, run the tests." and "Carol, run the tests."), and a spoken "Cancel.". On November 26,
2026, four off and on pairs on a Mac mini with the installed
`parakeet-v2-ee09c569-ctc110m-accdafd8` models gave:

| Summed over 4 pairs | Flag off | Flag on |
| --- | --- | --- |
| Non-speech windows that showed words | 15 of 24 | 3 of 24 (-80%) |
| Utterances that showed other words first ("Yeah." before "Yes.", "Mm-hmm." before "Okay.") | 18 of 44 | 4 of 44 (-78%) |
| Utterances that reached a useful preview | 44 of 44 | 44 of 44 |
| Finals, routes and outcomes identical | | every pair |

Latency is the time from speech onset to the first useful live preview, kept apart from the final,
because the overlay draws both. A useful text counts as a live preview when another overlay change
follows it in its window, when it differs from the final transcript, or when it appeared before the
phrase could have closed: the end-of-speech delay after onset, 2000 ms, or 500 ms for the Cancel that
the cancel window shortens. The spec scores each run this way (`medianMsToFirstUsefulLivePreview`).
Over eleven off and on pairs of the same playlist, 109 of 121 utterances with the flag off and 112
with it on had an established live preview; the rest showed the spoken word only as their final, or as a
preview identical to it and too late to tell apart, mostly the short synthesized "Yes." and "Cancel.".

| Eleven pairs, live previews only | Flag off | Flag on | Paired, on minus off |
| --- | --- | --- | --- |
| Median ms to the first useful live preview, all utterances | 876 (109) | 947 (112) | +107 ms, later in 66 of 105 |
| One-word replies | 880 (50) | 808 (51) | +83 ms, later in 28 of 48 |
| Call signs | 876 (55) | 1003 (55) | +117 ms, later in 36 of 55 |
| Spoken Cancel | 792 (4) | 975 (6) | +222 ms, later in 2 of 2 |

The paired column compares the same utterance in the same pair where both runs had a live preview.
The hold therefore adds about 110 ms to the first useful live preview at the median. The preview
loop samples every 800 ms from wherever the capture started, so any single utterance moves by up to
800 ms between runs, and only the paired medians over many runs show the shift. An earlier reading
of the same runs that counted finals as previews showed no median change; it was wrong because about
half of its first useful texts were finals. Finals, and with them routing and the effect of a spoken
Cancel, did not change.

The operator also recorded about 90 seconds of their own speech, with consent, on the room's webcam
microphone: room silence, typing, one-word replies, call signs, two Cancels and a quiet call sign. The
recording stays on that machine and is not in the repository. The test reads it from
`MISSION_PREVIEW_HOLD_HUMAN_WAV` and is skipped without it. It has no timed labels, so its test asserts
only that the finals, routes and outcomes are identical, and keeps each run's raw overlay timeline.
The readings below were taken from those timelines by hand. In three off and on pairs the finals,
routes and outcomes were identical, 8 captures per run, including Carol's confirmation cancelled by
voice. With the flag off the overlay showed 4, 5 and 4 fillers per run ("Okay.", "'Kay.",
"Mm-hmm.", "Yeah."), during room noise and just before "Carol" and both Cancels. With the flag on it
showed none of those. It showed one filler per run: a room-noise phrase that stayed open from about
7.5 s to 30 s finished as the final "Okay.", and the overlay showed that final, routed as ignored.
With the flag off the same final was not shown, because its earlier preview had already expired and
an expired phrase cannot reopen the overlay. That final then stayed as the overlay's first word while
the operator kept speaking.

What these runs did not establish:

- One room, one webcam microphone and one speaker. No headset, no other voices and no background conversation.
- In the noisy room, phrases stayed open through short pauses, so the operator's one-word replies
  merged into longer phrases and could not be measured on their own. That end-of-speech behavior,
  and noise that a final decodes into words, are outside this preview.
- The hold does not stop a noise phrase that builds up 300 ms of voiced frames, such as sustained
  typing: 3 of the 24 synthesized non-speech windows still showed a word.
- The 300 ms threshold was chosen on the scout's set, and these playlists are small.
- Push-to-talk and dictation into a focused editor were not measured; the Swift tests cover that
  Push-to-talk is never held and that an editor preview is held exactly like the overlay.
- The Linux listener does not read the hold.

- `test/voice-state.test.ts`: `voiceMode` for each mode, the reasons, a hello and a shell report
  lapsing, and a refused protocol version.
- `test/voice-prefix-recovery.test.ts`: the address window on the operator's reported utterances
  (each Sidekick message routes with its exact text, lone noise words stay ignored), names at word
  one through six, including a name glued to the fifth word, multi-word and glued names, the relay, possessive, shared-name and two-name
  rules, sound-alike asks, Cancel after a filler and the flag off. In Always-on, ordinary speech
  with a word that sounds like a name opens no card and cannot fill the unsure cards, while the same
  words in a push-to-talk hold ask. It also covers the scout's 70
  written cases and the holdout's transcripts: no route that works today changes except “Well,
  Luna, …”, which now reaches Luna, nothing goes to the wrong agent, and the exact mentions the
  window sends are listed. A sound-alike first word yields to the earliest exact name in the window and
  otherwise asks on an unsure card, and a possessive first word is not routed. The router tests cover the
  recovered card, the unsure card with its pick, the push-to-talk picker and its notices, and
  Recently heard's marking and dropped words. The audio spec's scoring helpers are checked against
  the router's own Recently heard records: a recovered Cancel is never a window route, an unintended
  Cancel is never excused, and a changed outcome is accepted only after a by-sound opening. The labeled corpora live in
  `test/fixtures/voice-prefix-corpus.ts`; see [Prefix recovery measurements](#prefix-recovery-measurements).
- `test/voice-routing.test.ts`: each routing rule, an exact first word with a later name asking
  split or mention with the target fixed, and where a split cuts the sentence.
- `test/voice-decide.test.ts`, with both real provider adapters over a fake `fetch` answering in
  each provider's documented reply shape and a scripted job: the key order (each source alone,
  both saved, a saved Jev key against `OPENAI_API_KEY`, a chosen provider, Off, a chosen provider
  with only the other's key), a provider error or timeout falling to the job on what is left of the
  budget, a job past the deadline, a low confidence, a choice that is not on the list at 1.0, a
  refusal, the job's provider following the agents, and the router's split, mention, unsure,
  `resolving` and cancel-while-resolving.
- `test/voice-decision-key-http.test.ts` covers saving and removing keys independently, each
  provider's reported source, and the credential protections in the security guide.
- `test/voice-utterances-http.test.ts`: the routes, the cancel order and delivery, with a scripted
  model step, including a split queued to each agent.
- `test/voice-config-http.test.ts`: defaults, patches, mute, the token routes, the frames, and
  HTTP 404 responses from gated server endpoints with the flag off.
- `test/setup-probes.test.ts`: the **Microphone access** and **Voice speech model** rows, and the
  family following the flag.
- `test/voice-models.test.ts`: the manifest's shape, that every URL is pinned to a commit, and that
  its sizes and digests are the spike's.
- `test/voice-model-download.test.ts`, against a local fixture server: a download that verifies, a
  digest mismatch, a short file, a wrong offered size, a stall, Cancel, Retry fetching only what
  failed, the start-up hash, a same-size edit refused at the next start, a new revision replacing
  the old, the flag switched off mid-download, and the routes.
- `test/voice-names.test.ts`: each warning, Steve against Stevie and Steven, control words
  including Stopper and Summit, a name with no letters a to z, the meter, the stored name's bounds,
  and a cleared reference name staying cleared.
- `test/spoken-name-field.test.tsx`: the field's verdict and its polite status region.
- `test/task-edit-patch.test.ts`: a call-sign edit is sent only while voice is on.
- `test/voice-registry.test.ts`: a resident launched and stopped, a call sign set by update, a
  task still waiting for its first launch, a session exiting, a hibernated task, the 24-hour and
  name-reuse removals, an evicted task, a named finished task read back from storage after a
  restart past the 50 reloaded, the `voice_roster` frames from the real Registry, and Echo and Nova
  listed only for practice agents, never for ordinary work in any state or a resident.
- `test/task-startup-cleanup.test.ts`: a call sign, priority or label edit landing while startup
  tears down a dead terminal home is kept.
- `test/voice-call-sign.test.ts`: the schemas, a call sign set and cleared on a running task, and
  one refused on a resident's task, created or updated; every practice name refused to an ordinary
  task by create, update and the dispatch route, an edit that re-sends a name held from before, and
  a practice task still taking its own only through `createVoicePracticeAgent`, while copying the
  practice identity on create or edit is refused; `POST /api/tasks/:id/call-sign/replace` renaming a holder
  only when called, with 409 for a task holding no practice name and 404 for none.
- `test/voice-call-sign-migration.test.ts`: a version 50 database gains `tasks.call_sign`.
- `test/voice-call-sign-allocation.test.ts`: every dictionary name passes validation and no two
  sound alike; no practice name is chosen, even as the only free one, and a launch with every other
  name held goes unnamed; work holding Echo or Nova from before keeps it and answers to nothing
  until `replacePracticeCallSign` gives it a fresh name, which refuses a practice agent, a task
  holding another name and a missing task; a claimed name or a sound-alike is skipped; a finished task's exact name is reused
  before a task goes unnamed; an explicit call sign is kept; eight concurrent launches take eight
  distinct names, each stored on its task row and kept when launched again. Through a real launch
  claim: with every name held the task is still claimed and its launch goes on with no call sign
  stored, and with one finished task's name free that exact name is reused.
- `test/task-assign.test.ts`: an unnamed task handed to a running agent takes a name in the assign
  claim, avoiding one another launch claimed while the prompt was typed; a named task keeps its own.
- `test/call-sign-card-style.test.ts`: which voice modes draw the call sign beside the title (Always-on
  and a held Push-to-talk shortcut, never Push-to-talk between holds); the stored default and its
  strict write; each style's markup with the title kept; a card with no call sign drawing no mark; the rail's compact pill; and the five-way radio group behind the flag with
  its preview following the choice.
- `e2e/specs/voice-always-on-call-sign-style.spec.ts`: three dispatched sessions keep their titles
  with "Say <call sign>" under them; Settings offers five radios with Subtitle line checked, and each
  pick moves the preview and every card; Off draws nothing while an utterance to the call sign still
  routes; the Console rail shows the pill.
- `e2e/specs/voice-auto-call-sign.spec.ts`: four concurrent dispatches through the real route,
  one with its own call sign, take distinct dictionary names that are stored and listed on the
  roster. A message addressed to one is routed to it, and in Push-to-talk the Board cards keep
  their session titles, drawing every name under them only while the shortcut is held, including
  after a reload. Words captured while
  the shortcut is held and addressed to another assigned name are sent to that agent on release.
- `test/display-name.test.ts`: a call sign and a reference name as the first rank, and a
  resident never named by its task's call sign.
- `e2e/specs/voice-call-sign.spec.ts`: "Will" draws the everyday-word warning with Dispatch still
  enabled and its verdict in the status region; dispatched as "Alice", the roster lists Alice
  running and the inbox row header names the session by its title with a quoted "Alice" badge; the
  split inbox draws the title and a quoted "Granite" pill in its list row and pane, and a resident's
  profile name in its board colour with a quoted "Scout" reference name; a shelved task's call sign survives a
  restart, stays off the roster while saved, is kept when voice goes off mid-edit, and clears; Echo
  is refused on the Dispatch form and Nova in the backlog editor, each with the reason shown; a
  task stored with Echo comes back from a restart still holding it, off the roster, explained in
  Settings > Voice, and takes a fresh automatic name only when **New call sign** is pressed.
- `e2e/specs/voice-reference-name.spec.ts`: a resident's reference name is checked as it is typed,
  survives a restart, is listed in the roster, and clears; Echo is refused as one with the reason
  shown.
- `e2e/specs/voice-stopped-namesake.spec.ts`: with Steve running and the resident Homer stopped,
  a sentence naming both opens a pending card to Steve with the whole message, no “Who is this
  for?” card, and Recently heard records `exact`; with both running the same sentence asks; and
  a message to Homer alone reports that Homer isn't running.
- `e2e/specs/voice-flag-and-settings.spec.ts`: the flag row toggles, the Voice category appears,
  a cancel window change persists across a reload, the Setup row's button turns the three flags on
  and the row passes, and the mode line reads unavailable, then listening once a listener says
  hello. `beListener(daemon)` in `e2e/fixtures/voice.ts` is that listener: it sends a hello with a
  loaded model and a granted microphone every few seconds under the token, so a spec reaches
  `listening` on any platform with no microphone.
- `e2e/specs/voice-model-setup.spec.ts`: the speech model row reads missing, Download shows the bar
  and its figures then reads verified with the files on disk, a corrupt file reads as the error
  with Retry, Cancel removes what was written, and a same-size edit is refused after a restart; the
  microphone row reads **Not checked yet** until a listener reports, and the input device menu
  offers the listener's devices. `startModelServer()` in `e2e/fixtures/voice.ts` stands in for
  Hugging Face with three small files and a manifest pinning them, so no spec downloads the real
  model.
- `e2e/specs/voice-decision-key.spec.ts` verifies manual choices before opt-in with both an environment
  key and a signed-in Codex job. After opt-in a saved OpenAI Decisions key reads **Saved on this Mac**
  and the group names OpenAI Decisions, the page never holds the key, and Remove clears it; with
  keys on both rows Automatic names OpenAI Decisions and choosing Jev names Jev, and a split
  sentence reaches Jev with its own key; with `OPENAI_API_KEY` in the daemon's environment the
  group names OpenAI Decisions and the row reads **From the environment**, and Off reads **Not
  set** while the suite's fake Codex answers the routing job for split and mention.
  `startDecisionServer()` in `e2e/fixtures/voice.ts` answers both providers' endpoints, and the
  suite's daemon never inherits either variable, so no spec reaches a provider.

### Prefix recovery measurements

[`e2e/specs/voice-prefix-recovery.spec.ts`](../e2e/specs/voice-prefix-recovery.spec.ts) has two tests.
The first drives the dashboard with posted transcripts. Switched off, the flag leaves “Um, Steve,
check the build.” unrouted. Switched back on under Settings > Feature flags > Advanced, it routes that capture
and each message the operator reported dropped as an ordinary card. It opens an unsure card for
“Fish. Steven, …” that sends only after a pick, and cancels with “Uh, cancel.”. With Will and Willow
running, “Well, Luna, try the other branch.” and “Steven, check the build, Luna run the tests.”
open Luna's card, and “Steven, check the build.” asks who it is for. A relay, a possessive first word, a
bare name, lone noise words, a name glued on as the sixth word and a mention that only sounds like a name
(“I think Stevie broke it again.”) open no card. Recently heard explains each and shows the dropped words.
[`e2e/specs/voice-local-holds.spec.ts`](../e2e/specs/voice-local-holds.spec.ts) covers Push-to-talk.
It checks the reported messages after a released hold, the **Who is this for?** picker, and the
**Not sent** notices with no recipient, a bare name and full cards. The same words in Always-on
are ignored.
[`e2e/specs/voice-notice-dismiss.spec.ts`](../e2e/specs/voice-notice-dismiss.spec.ts) covers dismissing those
notices on a click, on the dashboard, the pill and the tray popover, while a drag selects their words and a countdown
or **Who is this for?** card beside them ignores a click. It also covers a finished session's card and a stopped
resident's card: each hides on a click, a follow-up or accepted relaunch closes it, a refused relaunch keeps it with its
reason, and the resident's card clears once the resident runs again. “Uh Stevie check the build” asks for Steve in a hold, and opens no card in Always-on
until it is said with commas (“Uh, Stevie, check the build.”).
[`e2e/specs/voice-hold-without-capture.spec.ts`](../e2e/specs/voice-hold-without-capture.spec.ts) covers a dedicated hold during
a call and a hold whose grant is revoked while the key is down.

The second plays recorded audio through the release Swift listener loop into an isolated daemon,
in Always-on with a 2000 ms end-of-speech delay and a 12-second cancel window, with twelve
call-signed sessions: the scout's ten names plus Carol and Max. Each playlist runs once with the flag
off and once with it on. Each case is a window of the playlist, and the Recently heard entries whose
speech onset falls in it are its outcome. The test requires that the flag adds no wrong recipient.
On a transcript recognized the same way in both runs, a route made by an exact call sign as the first
word must not change. Any other outcome the flag changes must be the change the operator approved.
The flag-off entry's rule must show that its opening name was heard only by sound: `phonetic`, or
`ambiguous-name` or `second-name` with no exact call sign as the first word. With the flag on, an
exact call sign the address window found wins, or an unsure card offers the name the flag off sent
to, or a possessive first word is a mention. A send nobody addressed is allowed only as a route the
address window found (`recovered-prefix`, or `second-name` after dropped words), as the operator
decided. Outside the window the only exception is the development set's silent guess that the flag
off makes on the same transcript: “Steve and Luna, check the build.” goes to Steve by the opening
rule either way. The holdout allows none. A Cancel or other control nobody asked for is never
excused, even when both runs make it, or when it records dropped words as a recovered Cancel does.
No case that is not an address may open an unsure card (`needless-ask`).
The scoring helpers live in
`test/fixtures/voice-prefix-corpus.ts`. Each run writes its labels,
recognized text and scores, never audio, to `e2e/.artifacts/voice-prefix-recovery/`. It needs
`MISSION_LONG_VOICE_MODELS` and reads the operator's consented recording from
`MISSION_PREFIX_RECOVERY_HUMAN_WAV` or `MISSION_PREVIEW_HOLD_HUMAN_WAV`; without it the cases that
need that recording are skipped and listed.

- **Development set:** the scout's 70 written cases, verbatim, spoken by the four macOS voices the
  first-preview hold used. The rules were shaped on these cases.
- **Holdout:** 66 cases written for this change after the rules were set, in
  `test/fixtures/voice-prefix-corpus.ts`. No sentence repeats a scout case. Eight other macOS voices
  speak 56 of them. The other ten use the operator's own recorded “Steve, check the build.”, “Carol,
  run the tests.”, “Max, stop.”, quiet “Steve, stop.” and two spoken Cancels, some clips more than
  once: three as clean call signs, three with noise before them and four in Cancel sequences. By
  category, nine are clean call signs and ten place noise 80 to 200 ms before a clean call sign: a
  knock, a double knock, a cough, a door thump, mouse clicks, a breath, and the operator's own typing
  and desk tap. Sixteen are deliberate openers, sixteen ordinary mentions, and six have two
  recipients or a name that is not quite on the roster. The last nine are Cancel sequences: five
  spoken Cancels (two after a filler or opener, the first of them with nothing pending) and four
  commands spoken just before a Cancel, to give it a card to withdraw.

On 2026-12-04 the operator replaced the earlier rule, which looked past at most two filler or opener
words and dropped any recovered message with a comma or a joining word, with the five-word window,
and accepted mentions in it as addresses. On the written corpora, the window recovers all 37 of the
development set's prefixed addresses: 34 route and 3 ask. It sends 11 of its 19 mentions and 12 of
the holdout's 16. The one holdout route it changes is “Well, Luna, try the other branch.”, which now
goes to Luna instead of asking Will or Willow.

On December 5, 2026, the audio run was repeated under the window with the same installed models. The
operator's recording was not supplied, so the holdout's ten cases that need it were skipped and 56
ran. The test passed. With the flag on, the development set routed 31 of its 37 prefixed addresses,
asked for 3 and dropped 3. The holdout routed 24 of its 25 and dropped 1. Neither set sent anything
to a wrong agent, took a second action in a case's window or acted outside every case's window.
Every clean call sign kept its flag-off route. The mentions the window sent are the accepted cost:
11 of 19 in the development set, the same 11 as on paper, and 11 of 16 in the holdout. Four
development and four holdout cases with two names in the window went to the earliest exact name.
“Steve and Luna, check the build.” also goes to Steve, by the opening rule, with the flag off too.
The only flag-off route that changed is “Well, Luna, try the other branch.”, which went to Luna.
The asks are sound-alikes the recognizer wrote with punctuation after them: “quin”, “Stephen” and
“Stevie”. No case that is not an address opened a card. Two development drops are “we'll” for Will
with no comma after it (“Okay so we'll grab the logs.”, “Come, we'll check the build.”). In
Always-on such a word asks only with punctuation after it, so ordinary speech does not fill the
unsure cards; the first run of the day asked about both, and about the holdout's “Uh can see what”
(the recognizer's “Uh, cancel.”) for Quinn. A push-to-talk hold of the same words still asks. The
other two drops are recognition misses: “The the Luna, …” as “The Veluna run the tests” and
“Atlas, roll back the deploy.” after a breath as “And was rolled back to the play.”.

The table below predates the address window. It measures the earlier rule.

On November 27, 2026, on a Mac mini with the installed `parakeet-v2-ee09c569-ctc110m-accdafd8`
models, the run gave the outcomes below. Four rules were tightened after an earlier run on the same
audio, all toward leaving speech alone: a name with no punctuation after it no longer asks (it had
asked whether “Uh can zoom.”, the recognizer's “Uh, cancel.”, was for Quinn), a filler or opener
that only sounds like a name (“well” for Will) is never offered, two names are offered only with
punctuation after the second and never after a relay word (“Tell Steve and Luna, …”), and a
recovered message must be one plain clause: no comma, other than before a closing courtesy word (“please”, “thanks”, “thank you”, “okay”, “ok” or “now”), and no
“and”, “or”, “nor” or “&”. The last rule closes every sentence where a phrase set off by commas describes
the name (“So, Steve, who is on call, said …”, “Okay, Steve, our build lead, also approved it.”) or the
name begins a list (“Okay, Steve, my brother and Bob approved it.”). Its price is that a recovered
compound command, such as “Um, Steve, check the build, and Luna, run the tests.”, “Yeah, Rowan, go ahead
and merge.” or “Uh, Steve or Luna, whoever is free, check the build.”, is dropped, never sent. Besides the relative checks, the test requires, for every flag-on run, zero
wrong recipients, zero unintended sends or Cancels, no second action of any kind (route, ask, Cancel or other control) in a case's window, no action at
all from a Recently heard entry outside every case's window (matched by entry ID, so the lead-in, the tail
and the gaps are covered), and no silent guess in the holdout.

The table is the last full run with the operator's recording, made before the fourth rule took its
final form. Replaying every transcript from that run through the final rule changes three outcomes,
which the table includes. Two are in the development set, from an ask to a drop: “Ah, Steve or Luna,
whoever is free, check the build.” and “Bum, Steve, check the build, and Luna, run the tests.”. One is in
the holdout, from a route to a drop: “Yeah, Rowan, go ahead and watch.” (the recognizer's “… and
merge.”). Every other holdout outcome and every clip of the operator's voice is unchanged. The recording's temporary copy was
then lost, so the final rule was also run live on the holdout without it: 56 cases, the ten that need the recording skipped,
with the typing and desk tap synthesized. It passed with 0 wrong recipients, 0 unintended sends, no
extra action and no silent guess. Of its 25 addressed cases other than clean call signs (openers,
noise and the call signs before a Cancel) it routed 19, asked 2 and dropped 4. “A carol check the
coverage report.” was dropped in the recorded run too, and “Yeah, Rowan, go ahead and merge.” is the
compound command above. The other two are recognition differences in the changed background, not the rule:
“Alright, Steve, ship it.” was heard without its comma, and “Atlas, roll back the deploy.” after a
breath as “And was rolled back to the play.”.

| Recognized speech | Dev off | Dev on | Holdout off | Holdout on |
| --- | --- | --- | --- | --- |
| Addresses after a spoken prefix routed to the right agent | 3 of 37 | 18 of 37 | 1 of 17 | 13 of 17 |
| Asked, the right agent offered | 0 | 13 | 0 | 1 |
| Asked, other names offered (nothing sent) | 0 | 0 | 1 | 1 |
| Dropped | 34 | 6 | 15 | 2 |
| Noise before a clean call sign routed | | | 10 of 10 | 10 of 10 |
| Clean call signs routed as before | 5 of 5 | 5 of 5 | 9 of 9 | 9 of 9 |
| Ordinary mentions left unrouted | 19 of 19 | 19 of 19 | 16 of 16 | 16 of 16 |
| Two recipients or an off-roster name: asked, or dropped | 6 dropped | 3 asked, 3 dropped | 6 dropped | 5 asked, 1 dropped |
| Cancel after a filler or opener acted | 0 of 1 | 1 of 1 | 0 of 2 | 1 of 2 |
| Wrong recipients | 0 | 0 | 0 | 0 |
| Unintended sends | 0 | 0 | 0 | 0 |
| Silent guesses | 1 | 1 | 0 | 0 |

The development set's silent guess is “Steve and Luna, check the build.”, with no prefix: the
opening-name rule sends it to Steve with the flag off as well, and recovery leaves it alone. The
holdout's opener that offered other names, with the flag off as well as on, is “Well, Luna, try the
other branch.”: the opening-name rule hears “Well” as close to both Will and Willow and asks which.
That is the existing rule, not recovery. After opt-in with a decision key saved, the model step would choose
between Will and Willow for it.

What the recognizer wrote explains most of the rest. It usually put a comma after a spoken name,
which is what the Route tier needs. It wrote fillers as other words: “Hmm” as “Palm”, “Huh” as “Ha”,
“Um” as “Bum” or “Arm”, “Uh” as “Ah”, “Up” or “A”. A filler it rewrote as an unknown word asks
instead of routing, which is most of the development set's asks; “Ah” is a known filler and routes.
A prefix it wrote as a determiner or pronoun with no punctuation after it, such as “A carol check the
coverage report”, is dropped. Every noise in the holdout, including the operator's desk tap and
typing, decoded to nothing at all, so those call signs routed with the flag off too: the
noise-written words in these sets are the development set's spoken ones (“Fish.”, “Bye”, “Two,”,
“Cheers.”).

The zero wrong-recipient and zero unintended-send bar holds on both sets. On that evidence the
preview can be recommended for default enablement once the gaps below are accepted or closed. The
most useful next measurement is a short recording of the operator saying openers and fillers
before call signs, since the openers here are synthesized.

What these runs did not establish:

- The openers and fillers were spoken by macOS voices, which pause at every comma. Only the clean
  call signs, the Cancels and the noise came from a person or a room.
- No noise produced a word, so recovery after a real noise-written word was measured only on spoken
  stand-ins. The audio was fed digitally, at one level, with no other voices in the room.
- One recognizer and model revision, English only, Always-on only. Push-to-talk and the Linux
  listener were not run.
- The holdout is small: 66 cases, of which 17 are addresses after a spoken prefix.
- The listener's roster correction still starts only at the first word, so a misheard name after a
  prefix asks rather than routes; that adjacent change from the scout was not made.

### Wake word measurements

[`e2e/specs/voice-wake-word-recorded.spec.ts`](../e2e/specs/voice-wake-word-recorded.spec.ts) plays
synthesized speech through the release Swift listener and its speech model into an isolated daemon. It
records every live transcript, card and Recently heard row, not only the last. Five macOS voices
speak: Samantha, Daniel, Karen, Moira and Rishi. **These are synthetic voices with no room, microphone or
other people talking.** The spec needs `MISSION_LONG_VOICE_MODELS` and skips without it.

On December 30, 2026, on a Mac with an Apple M4 Pro and the installed
`parakeet-v2-ee09c569-ctc110m-accdafd8` models, both tests passed. An earlier run the same day gave the
same outcome for every clip. Nothing was heard, shown or sent outside a clip.

| What was played | Clips | Did what was expected |
| --- | --- | --- |
| Speech without the word, 7 of them opening with an agent's name | 10 | 10 did nothing |
| “And so we drove all day Houston, Steve, check the logs”, with no pause | 5 | 5 did nothing |
| The word, an agent's name and a message | 10 | 9 reached the agent |
| A message with a 0.7-second breath after the word, or after the name, during a countdown | 10 | 10 arrived as one message, to the right agent |
| The same countdown, without the word | 1 | 1 did nothing |

“Did nothing” means no transcript, card or Recently heard row. No message went to a wrong agent. The
miss was Rishi's “Houston, Quinn, check the build”, written as “to win, check the bill”, which opened **Who
is this for?**. One joined message kept its agent but had a word misheard: “logs” as “loves”. For the
breaths, the listener's own log shows 22 phrases for the 12 clips, so it did cut each of the 10 in two.

`WakeWordTests.testCorrectsNamesAfterTheWakeWordInSynthesizedSpeech` decodes “Houston, Steve, check the
build” with eight names in the same five voices, with and without the wake word in the directive. The
name was right in 38 of 40 clips without it and 39 with it (“Rouan” became “Rowan”), and no other word
changed. “Quinn” as “Kivin” was not corrected. This is one repaired name, so it shows that the correction
works on audio, not how often it helps. To repeat it, run that test with `MISSION_WAKE_WORD_SPEECH=1`
and `MISSION_VOICE_MODEL_DIR` set to the model directory.

The [microphone check](#wake-word-microphone-check) covers what this cannot.

#### Wake word microphone check

This is for a person to do, on their own Mac with their own microphone. **It has not been done.** The
feature needs these results before it leaves preview.

1. Turn on `voice-wake-word` in **Settings > Feature flags > Advanced**.
2. In **Settings > Voice > Listening**, choose Always-on, turn on **Require a wake word** and keep
   “Houston”. Start two or more agents with call signs.
3. In **Settings > Voice > Recently heard**, clear the list. Then leave the dashboard open.
4. **Talk that is not for voice.** Play 30 minutes of talk radio or a podcast through speakers, at the
   volume you would normally use. Watch for live transcripts and cards, then read Recently heard. Pass:
   no message, no card and no transcript. Note any row, near misses included.
5. **Commands.** From where you normally sit, say 20 commands, such as “Houston, Steve, check the build”.
   Use every agent, and wait for each card before the next command. Count a command as heard when its
   card names the right agent. Pass: at least 19 of 20.
6. Fill in the table, with what voice wrote for every miss.

| Date | Mac and microphone | Talk played | Messages, cards and transcripts (pass: 0) | Commands heard of 20 (pass: 19) | Misses, as voice wrote them |
| --- | --- | --- | --- | --- | --- |
| | | | | | |

### Focus command measurements

The last test in
[`e2e/specs/voice-focus-command.spec.ts`](../e2e/specs/voice-focus-command.spec.ts) plays the
labeled corpus in `test/fixtures/voice-focus-corpus.ts` through the release Swift listener loop
into an isolated daemon, as the prefix-recovery measurement does. It runs in Always-on with a
2000 ms end-of-speech delay, a 12-second cancel window, prefix recovery off (its default) and
**Say who you focused** off. Fourteen call-signed sessions make up the whole corpus roster: the
prefix-recovery twelve plus Stevie and Potato, so “focus Steven” has Steve and Stevie to choose
between. Each case is one window of a 16 kHz playlist
([`e2e/fixtures/voice-focus-fixtures.ts`](../e2e/fixtures/voice-focus-fixtures.ts)). The window
holds the Recently heard entries dated from 3 s before its speech onset to 3 s before the next
case's onset. A capture is dated where the voice detector opened, usually about 150 ms before the
first word and at most 2 s before it in these runs. After each case the test blurs the dashboard's
focused field, so every case is heard with no field focused. Otherwise a focus would leave the
caret in a message box and the next case would be dictated into it. An unsure card is withdrawn as
soon as it appears, so it cannot take the next case as its answer.

The test fails on any entry in any window that focuses the wrong agent, or focuses an agent when
none was meant. It also fails when a name-first message that contains the verb (“Luna, focus on
the failing test.”) goes to anyone but that agent, or when any entry outside every window acts.
A message sent from a case that was not a message to anyone is reported but does not fail the
test, because the address router's own sends are not this command's bar. Each run writes labels,
recognized text, entry offsets and scores, never audio, to `e2e/.artifacts/voice-focus-command/`.
It needs `MISSION_LONG_VOICE_MODELS`. `MISSION_FOCUS_COMMAND_SETS` picks the sets (`dev`,
`holdout`, `human`). `MISSION_FOCUS_COMMAND_HUMAN_WAV` names an operator recording: a 16 kHz mono
WAV with a cue sheet beside it at the same path ending in `.json`, mapping case ids to the
`[from, to]` seconds where each is said. The cued cases then play a third time, in the operator's
voice.

- **Development set:** Phase 1's 51 cases, spoken by the four macOS voices the prefix-recovery
  development set used.
- **Holdout:** 64 cases written after Phase 1 fixed the rules. No sentence repeats a development
  case, even ignoring case and punctuation (`test/voice-focus-command.test.ts` checks this). Eight
  other macOS voices speak them, and eight of its commands have a room noise 80 to 200 ms before
  them: a knock, a cough, a breath, mouse clicks, typing, a door thump, a double knock and a desk
  tap. By label: 15 commands, 10 with lead words, 5 names in doubt, 6 unknown names, 12 mentions
  (six of them name-first messages that contain “focus”), 7 ambient, 5 misheard verbs and 4 with a
  noise word written before the command.

The grammar test scores both sets on their written text, and every case scores as labeled. Two
misheard-verb cases are spellings, not words: “Fokus Steve” and “Fogus Max”. A voice says them as
“focus Steve” and “focus Max”, so the audio run scores them as those commands
(`FOCUS_AUDIO_SAID_AS`). “Fogus Max” was moved there after the first run focused Max on it.

On December 8, 2026, on a Mac with an Apple M5 Pro and the installed
`parakeet-v2-ee09c569-ctc110m-accdafd8` models, the run passed, and a second run of the same audio
gave the same transcripts and outcomes in every window. The operator's recording was not supplied,
so only the two written sets ran.

| Recognized speech | Development | Holdout |
| --- | --- | --- |
| Commands focused | 12 of 15 | 10 of 15 |
| Commands after lead words focused | 6 of 8 | 9 of 10 |
| Commands after a noise word focused | 2 of 2 | 2 of 4 |
| Spellings said as the verb focused | 1 of 1 | 1 of 1 |
| Names in doubt asked as labeled | 3 of 3 | 4 of 5 |
| Unknown names: notice or row as labeled | 3 of 5 | 4 of 6 |
| Mentions left to routing | 8 of 8 | 12 of 12 |
| Ambient speech left alone | 5 of 5 | 7 of 7 |
| Misheard verbs left alone | 4 of 4 | 4 of 4 |
| Wrong agents | 0 | 0 |
| Focus, ask or notice on speech that was not a command | 0 | 0 |
| Messages sent from a case that was not a message | 0 | 2 |

Every other miss is a recognition difference, and none moved the view to the wrong agent:

- **The name after the verb.** In the development set “Luna” was written “lunar” twice (Daniel,
  Moira), which asks “Focus which?” with Luna on it, and “Steve” once as “D”, a notice. In the
  holdout “Stevie” came out as “TV” and “Carroll” as “Terol” (notices), “Rowan” as “low and” (a
  row), and “Steph” as “step”, which nobody answers to, so it was a row instead of an ask. These are
  the cases a name correction after the verb would address (D12).
- **The verb.** Of the 104 cases that said the verb, the recognizer wrote “focus” in 99. The
  others: “focused” twice (“Okay, so I'm focused Steve.”, “Focused win.” for “Focus Quinn.”),
  “folk” once (“Folk has sadly snow.” for “focus Atlas now”, after typing), “folks” once (“Bye,
  folks Nova.”) and “phope” once (“Phope isorted.” for “focus Orchid”). No spelling recurs often
  enough to suggest an alias on this evidence. “focused” is also ordinary speech (“Stay focused.”),
  so as an alias it would trade these misses for false triggers.
- **Punctuation.** The recognizer put a sentence mark or comma inside two commands: “Focus release
  captain. Thank you.” and “Focus on release, Captain, please.”. The grammar reads neither as one
  name, so nothing happened.
- **Lead words.** “Um” was written “Arm” and “Hmm” “Hum”. Neither is a filler to the notice rule,
  so “Um, focus Orion.” and “Hmm, focus Jupiter.” were rows rather than notices. Commands after
  them still focused (“Hum, focus Steve.”).

The two messages sent from cases that were not messages:

- “Two. Focus Max.” was heard as “Steve 2. Focus Max.”. A roster name in the lead is an address, so
  “2. Focus Max.” went to Steve instead of focusing Max. The same audio decoded alone has no “Steve”
  (“2. Focus Max”), so the listener's first-word roster correction is the likely cause, but this run
  does not prove it. In a separate decode of the holdout clips, the correction rewrote “Cool, focus
  Luna.” to “Carol, focus Luna.”, which would send a message to Carol. The verb guard does not cover
  a word before the verb. The operator kept D12 (guard the verb only, 2026-12-08), so this is a
  measured risk, not a change.
- “Can you help me focus?” went to Quinn: the address router heard “Can” as Quinn by sound. That is
  today's opening-name rule, with the flag off too, not the focus command.

The guard leaves ordinary messages alone: all six name-first messages that contain the verb went
to the agent they name. Without the guard the correction could rewrite the verb itself, and
`ListenerTests.testRosterCorrectionNeverRewritesTheFocusVerb` then fails with “focus Steve”
written as “Steve Steve”.

What this run did not establish:

- Every case was spoken by a macOS voice. No operator recording was played, so the verb spellings
  and name misses of a real voice and microphone are not measured.
- One recognizer and model revision, English only, Always-on only, with no field focused. The
  dictation exception, Push-to-talk and the Linux listener were not run through audio.
- Prefix recovery was off. With it on, a name in the first five words routes, which can change the
  mention and lead-word cases.
- The sets are small: 26 and 30 cases that should focus. A miss rate measured on them is rough.
- Whether the first-word correction caused “Steve 2.” in the live run. The “Carol” rewrite was seen
  only in a separate decode of the same clip.
- “switch to” and “swap to”. They were added after this run, and the corpus says “focus” only. The
  grammar unit test replays every corpus case that focuses or asks with each new verb and each form
  of “to”, but no audio of them has been decoded.

### Ask aloud

When routing is unsure, **Ask aloud** asks one question using the two or three
candidate names. The card shows the question and a Stop button. The operator can
choose a row during playback or wait for playback to finish and answer aloud. Selecting a
candidate, cancelling the card, muting, or switching to Push-to-talk requests a stop.
Capture waits for the player to confirm silence. Asking requires Always-on listening and a supervised listener with a ready voice. The setting keeps
its saved value when unavailable and the usual on-screen choices still work.
A sample requested through the audition route can play while muted.

**Mac playback is on by default.** The supervised FluidAudio helper sends
`speech.audio: true` and its installed English system voices. The trials below never
showed the spoken question itself being recognized after the capture pause, but stray
words appeared after some playbacks and in silent controls alike. Turn off **Speak
replies aloud** in Settings > Voice > Spoken replies > Playback if a room's speakers and microphone
pick up the voice. Ask aloud then falls back to the on-screen candidate rows.

The macOS playback implementation consumes neural WAV bytes in memory and speaks system
voices live. Its voice catalog reads the installed English voices and their quality tiers,
including Enhanced and Premium. To install another voice, open System Settings >
Accessibility > Read & Speak and manage system voices. The helper closes input and discards
its recognition segment before playback. It holds capture through the player’s completion
or stop callback and another 250 ms before reporting the end. The next capture directive
starts a fresh segment. During a live job the mute shortcut requests a stop and preserves
the manual mute setting. If the daemon fails to acknowledge the stop while the same job
is active, the tray prompts you to try the shortcut again.

The original [S9 trials](voice-spike-findings.md#s9-system-speech-feedback) measured the
exit of `say`. On November 24, 2026, the new players repeated the comparison on a Mac mini
using its speakers and a NexiGo webcam microphone. Mission Control F4 and Samantha each
said “Will, check the build. Steve, run the tests.” A second supervised listener kept its
microphone open for the positive controls. In the paused trials only the playing helper
received capture after completion. Each measurement included four seconds after the
post-playback directive. A dash means the recognizer returned no words.

| Additional delay | Voice | Open controls recognizing the sentence | Words recognized after pause, by trial |
| --- | --- | --- | --- |
| None | F4 | 3/3 | “Yeah.” / – / “Okay.” |
| None | Samantha | 3/3 | “Yeah.” / – / – |
| 250 ms | F4 | 3/3 | – / – / – |
| 250 ms | Samantha | 3/3 | “Yeah.” / – / “Yeah.” |

All three silent controls in the delayed run returned no words. The repeated “Yeah.”
after Samantha was absent from the test sentence, but its source could not be established.
That result did not qualify playback for release.

On November 25, the same Mac, speakers and microphone were tested with the 250 ms
playback delay. Each player had three open-microphone trials and three paused trials.
After each paused trial, a silent control repeated the microphone stop and restart
without playing the question. At the end of each paused or silent observation
window, a separate process spoke “Purple bicycle” through the same speakers to
check that the freshly opened microphone could recognize speech.

| End-of-speech setting | F4 open controls recognizing both clauses | Samantha open controls recognizing both clauses | Paused trials with words before the probe | Silent controls with words before the probe | Probes recognized after reopening |
| --- | --- | --- | --- | --- | --- |
| 2 seconds (default) | 1/3 | 0/3 | 0/6 | 0/6 | 0/12 |
| 500 ms | 2/3 | 3/3 | 6/6 | 6/6 | 12/12 |

At 500 ms, the remaining F4 open control recognized the second clause. The resumed
listener recognized neither clause in any paused trial. It returned “Yeah” after
two of three Samantha playbacks and in all three matching silent controls. The
word can occur with no playback. Its source in the original trials remains unknown,
and the default setting missed too many controls to establish silence. Playback was
held back after these trials. It now ships on, with Speak replies aloud as the operator's
switch to turn it off.

<a id="november-25-2026-quiet-room-trial"></a>

In a quiet-room repeat on November 25, an isolated test sent the release helper the
actual question “Steve or Will?” with the same 250 ms playback delay and 500 ms
end-of-speech setting. The open microphone recognized the full question in all
three F4 and all three Samantha trials. After the normal pause, neither name was
recognized in any of the six trials. Other words appeared in one F4 trial, one
Samantha trial and four of the six matched silent controls. The resumed listener
recognized “Purple bicycle” in all twelve probe trials. In two Samantha trials
the probe appeared in a segment that began during the preceding silent observation
window. The source of the other words remains uncertain. The run did not qualify
playback. With Samantha explicitly selected, the unmodified daemon and release
helper offered Steve and Will on screen, accepted the Steve selection and issued
zero playback directives.

In a separate hands-on check the Mac asked “Steve or Will?” once and the operator’s
spoken “Steve” selected the card.
In a follow-up using AirPods and an isolated test daemon, both samples started and ended
as `finished`. The listener acknowledged a fresh capture directive after each sample and
manual mute stayed off. The operator heard both samples and pressed Control + Option +
Shift + K during the first. Speech continued and no stop request reached the daemon.
On a separate physical retry the Mac reserved that same chord. An untimed tap before
playback toggled mute. During audible playback the shell received both edges of a 190 ms
tap and posted the stop. The daemon accepted the stop request and the player's
`ended: stopped` report. Manual mute stayed off, and the listener acknowledged a fresh
capture directive. The cause of the first missed tap remains unknown.

In the disconnect-only retry, the player started on the AirPods. When the operator
disconnected them during speech, macOS selected Mac mini Speakers. The daemon accepted
the helper’s `ended: failed` report, manual mute stayed off, and the listener acknowledged
a fresh capture directive. This verifies capture recovery after Bluetooth output loss.

Neural preparation has a 15-second deadline per job once it reaches the front
of the queue. If it expires, the daemon fails that job, discards late audio and
starts the next waiting job. Cancelling active preparation aborts its request and
stops the synthesizer before another job starts. Capture is held only after audio
is ready for handoff.

If the current owner received a capture grant, its first playback-time poll
returns `capture: false` and `speak: null`. After closing microphone input,
it sends that directive's revision in the next poll. Only then does the daemon
offer the holder playback and serve its audio. Expiry or transfer of the lease
leaves the pause obligation with each listener that received a grant. During a
speech hold a former owner can receive a pause with an empty roster and
acknowledge it, and a verified supervisor exit retires its launch's grants.
A paused listener retries a 503 on the same directive revision with backoff.
A supervisor retries its signed exit on 503 until grant retirement succeeds.
Once the daemon records that exit, the launch can no longer renew its hello or
receive another capture grant.
The shipped capture-only clients also lock one byte of the empty, owner-only
`voice-capture.lock` beside the daemon token. The daemon assigns a fresh, random
byte offset to the listener's lease at hello. Before granting capture, it checks
that the kernel names
the reported process as the lock owner and opens a process-exit watch (kqueue
on macOS, pidfd on Linux). A mismatched owner or unavailable watch returns 409.
Before serving capture, the daemon saves the grant in an owner-only receipt under
`voice/capture-grants/`. On restart it restores each owner's pause obligation. A
standalone grant records the kernel-verified process birth and boot identity. A
different birth at the same PID, or a confirmed process exit, retires that grant.
A supervised grant can also be retired by its launcher's authenticated exit.
A missing heartbeat, unlocked file or reused PID cannot signal that watch.
An anonymous grant still requires the original listener's pause acknowledgement.
With every grant accounted for the holder can receive the job immediately.
Stop bypasses this wait. The directive
poll checks the capture lease or playback holder both on arrival and after
waiting for a change. An unrelated non-owner polling during a hold receives 409 with
`capture: false` and `speak: null`, without the roster or revision. Only the job's holder
receives the job or its stop request. A start overdue by 6 seconds
(`VOICE_SPEECH_START_LIMIT_MS`), a system voice running beyond 10 seconds
(`VOICE_SPEECH_SYSTEM_LIMIT_MS`), or audio running 5 seconds beyond its
duration (`VOICE_SPEECH_END_MARGIN_MS`, accounting for the 250 ms post-playout
decay sleep in `Playback.swift` for 4.75 seconds of net margin) triggers a stop
request. When the daemon observes an event-loop stall or timer overshoot of at
least 1.5 seconds (`VOICE_SPEECH_STALL_THRESHOLD_MS`) during an armed playback
or stop-confirmation window, it grants a single bounded 3-second grace extension
(`VOICE_SPEECH_STALL_GRACE_MS`) so queued HTTP callbacks and listener retries
can drain before declaring a healthy part timed out or unconfirmed. Otherwise,
the daemon checks elapsed time before serving a playback directive or WAV and
before recording a holder's completion. An overdue completion without a detected
stall confirms silence and records the job as timed out even when its timer
callback is delayed. A holder reporting `started` after Stop receives HTTP 409
with `{ ok: false, speak: { id, stop: true } }`. It must keep playback stopped
or stop it immediately, then report `ended` to confirm silence. Transient
`started` and `part-ended` POST failures retry with bounded backoff while
playback continues; only a non-retryable rejection stops an active player.
After 10 seconds (`VOICE_SPEECH_CONFIRM_LIMIT_MS`) without confirmation, the
daemon reports the listener unavailable and fails jobs still waiting to play. A late confirmation also checks this deadline
before advancing the queue, so waiting jobs cannot play after it expires. Capture resumes only after the holder
reports playback ended or its supervisor confirms process exit. Switching off
the preview still lets the holder poll for Stop and either party confirm silence,
including after a daemon restart. A supervisor can still retire its recorded launch
after the last playback hold ends. Switching Voice back on uses the daemon's
current holds, so an idle listener can resume capture immediately. A currently trusted supervisor can also report
an exit before its start arrives, even with the preview off. The daemon persists
that exit so a delayed start cannot register the dead child after re-enabling Voice.
New speech jobs require the preview to be on.
Recently heard records playback-time utterances only from the capture lease owner.
After restart, the first authorized poll that returns a capture grant establishes
the cutoff for buffered frames. A computed revision alone grants no capture.
The daemon keeps completed playback intervals for 390 seconds to identify delayed
utterances. A frame captured in the same millisecond playback ended can be routed
under the newly issued capture revision. A delayed frame from the playback revision
is still logged as heard while speaking. The daemon discards captures at or before
the end of an expired interval. If the wall clock steps backward during playback,
the daemon uses monotonic elapsed time to exclude ambiguous timestamps on both
sides of the step, including under a fresh capture revision. After 390 seconds
of monotonic time, the stale cutoff retains the interval's adjusted upper bound.

After a restart with prior speech use, the first capture-enabled directive also
sets a cutoff for buffered frames. Samples from before that grant cannot route
even if resubmitted with its new revision. Every routable utterance still needs
a valid capture revision.

After a restart, the daemon asks each recorded holder to stop. If the speech
ledger is missing or unreadable, it checks the launch inventory and supervisor
records. It asks each identifiable player to stop. If speech has been used and
the inventory is unavailable, capture stays paused even after every listener
with a surviving receipt confirms. When a supervisor report reveals another
player, the daemon persists its Stop request alongside the unidentified hold.
It records the player's confirmation so later reports and restarts do not ask
the same launch to stop again. Recovery needs a complete launch inventory
to account for players whose receipts may have disappeared. A fresh state home
with no launch history can capture immediately.

The daemon acknowledges silence only after it persists the updated hold ledger.
The configured state home may be a symbolic link. The daemon opens its target,
then opens recovery directories relative to that descriptor. It holds each
descriptor while reading, publishing, removing and syncing records. A linked
directory beneath the state home makes the transition unavailable until the
records can be accessed through their owned directories.
If that write fails, the end or exit report returns HTTP 503, the Stop directive
remains active, and the sender can retry. An accepted signed exit is final for
that launch instance. A delayed start for it returns HTTP 409 (`launch_exited`).
If the daemon crashes between recording an exit and clearing the ledger, it
verifies the original supervisor's signature for that launch before applying the
recorded exit at startup. Capture stays held until the reconciled
ledger has been saved and every other possible player has confirmed silence.

The supervisor authenticates both reports to `POST /voice/listener/supervised`.
The launch service provisions one durable Ed25519 key per supervisor. Each
launcher boot imports the same key through a dedicated inherited credential
descriptor before it starts a listener. At daemon startup the launcher supplies
the base64 DER SubjectPublicKeyInfo through
`MISSION_VOICE_SHELL_PUBLIC_KEY` or `MISSION_VOICE_DEV_PUBLIC_KEY`. Only an
instance signed by the configured launcher can be announced. The instance is
`<shell|dev>_<hex DER public key>_<hex nonce>`, with 32 fresh random bytes per
child. The listener receives the instance and ordinary listener credentials.

On daemon reconnect, the launcher calls the surviving child's `reannounce()`
to replay its original signed start. A hello alone renews only the capture
lease. Reannouncement restores speech eligibility and leaves any recovered
Stop in force until silence is confirmed. Sending a signal still allows a live
child to reannounce until the OS reports its exit. An accepted exit supersedes
replay. If a launch fails before a child exists, the caller gets its launch
error immediately. A start without an acknowledgement times out after five
seconds. The supervisor persists the signed exit and retries it in the
background, including after a reconnect or supervisor restart. It records its
own PID before announcement. Before releasing the listener on Linux, it persists
the host PID of the sandbox's namespace init as reported on Bubblewrap's private
`--info-fd`. This PID covers the player and its descendants. If the outer
monitor exits first, the live and restarted supervisors wait for the namespace
to exit before signing retirement. Legacy Linux watch records that identify
only a monitor cannot establish silence. On macOS the sandbox executes the
player in the watched child. A replacement launcher can retire a launch interrupted
between acknowledgement and spawn once the OS confirms the recorded PID is gone.
Once the watched lifetime ends, the supervisor queues its signed exit,
including for the first launch on a fresh state home.

The body is `{ instance, state }`. Alongside the harness token, the supervisor
sends `x-mission-voice-supervisor-proof`, a lowercase hex Ed25519 signature of
the UTF-8 string `mission-voice-confined/v1\nstarted\n<instance>` for a start
or `mission-voice-supervised/v2\nexited\n<instance>` for an exit (LF
separators, no trailing newline). The start binds the launcher's promise to
start this child with the daemon's recovery files protected by the OS.
Legacy unrestricted starts and invalid signatures return 403. The original
signer can retire a recorded instance even if a restarted daemon trusts another
key for new launches. A restarted launcher loads its provisioned identity,
reads the original process record, confirms the recorded child is gone, and
signs the exit for the original instance. It retries if durable confirmation
is unavailable. [Credential provisioning](storage.md#voice-supervisor-credentials)

The daemon acknowledges a start after recording the launch. If the inventory is
missing or unreadable during recovery, new starts receive 503 and can be retried
after it is restored. A signed exit can still clear that launch's exact hold.
The supervisor retries an exit on 503 if the daemon could not persist the exit,
remove its receipt or save the remaining holds.

An unreadable process slot can later name a replacement child. Recovery asks
that child to stop and keeps the original unidentified hold. A placeholder for
an immutable receipt can be matched by its launch digest. A mutable slot such
as `shell.json` requires independent evidence of the original player, such as
the original ledger recovered at restart. If recovery also lost the inventory,
a separate hold remains until all possible launches can be accounted for.

### Answer a question by voice

With a question card open in the focused dashboard, say “Steve, option B” or “Steve, my answer is Postgres”.
“Reply, neither yet” fills the text field of the focused question, including a question from an
agent without a spoken name. If several cards from one agent are open, focus the one you mean.

With voice on, the footer below the actions shows fixed commands for the choices on the card.
On an ordinary single-choice question, the footer shows “Steve, pick A” or “Steve, select A”
when a call sign is required. A checkbox question can take
“Steve, my answer is A C” to choose the first and third options together. With two options,
the example uses A and B. A question without a spoken name uses “reply” instead of the name.
When the question allows **Other**, the footer also explains how to dictate a custom answer.
Focus the Other field before speaking to enter text directly, without matching an option.

On Echo’s [voice practice](#voice-practice) card, follow the footer and say “option B” without
a call sign. The command stays the same whether
[Voice card fill without a name](#card-fill-without-a-name-preview) is on or off.

A bare answer matches a unique option label first. “Option two” always selects the second option.
“Pick B”, “choose option two”, “select the second one” and “I pick two” work like “option”. These
verbs count before option letters, a number or an ordinal, so “Steve, pick a name for the branch” stays a message. With no
open question, “Steve, pick B” goes to Steve as a message instead of showing a notice. Spoken numbers such as “option eleven” and “option twenty-one” work like digits.
For checkbox questions, “select A B C D” or “choose B and D” checks exactly the named options
without dictating into Other. Use “reply, select B and D” on the focused card, or omit “reply”
when filling the card without a name is enabled. With a call sign, a letter list stays a message
unless the agent's possible answer targets were all checkbox questions when speech began. If
the only question closes during transcription, the dashboard reports that there are no open
questions. Use “reply” to select on the focused checkbox card if that agent also has a pending
radio question.
Other wording uses the option matcher. If the lookup fails, the card asks you to try again and the question stays pending.
Asking for an unavailable option or a recommendation without a single recommended choice
shows “No matching option.” The Other field stays as you left it and no countdown starts.

From anywhere, “Steve, my answer is Postgres”, “Steve, option two” and “Steve, go with your
recommendation” can select an option on a pending question. For a free-text question,
“Steve my answer is Postgres” stages “Postgres” even with its card closed and no punctuation
in the transcript. Transcripts such as “Steve, answer: Postgres” also work. An instruction
such as “Steve answer the email” goes to Steve as a message. If Steve has no eligible
question, an explicit answer shows a notice and sends nothing. If an explicit answer matches
none of a closed question’s options, the dashboard shows “No matching option.” The question
stays pending and the agent receives no message. With several pending questions
and no target card, choose a question by clicking its row or saying its ordinal.
If the spoken name still matches several agents after checking which one is running, pick the recipient first. The original answer then applies to that agent’s eligible questions. If a question
closes while speech is being transcribed, the picker offers the remaining questions unless
the dashboard can confirm the intended question was already in focus. When a snoozed
question returns, speak again to start its countdown. “Steve, answer”
opens the question picker without supplying an answer. If the standalone picker asks you to
focus a dashboard, choose the question again there. The row stays available until the dashboard
reports that the selected question has focus. To dictate into Other, open the card before speaking.
Choosing an older spoken answer from the picker preserves any newer answer already staged for that question. Ordinary addressed speech, such as
“Steve, check the build”, goes to the agent as a message even while the question is open.

The selected option or written reply appears on the card for the configured cancel window.
“Cancel” stops the newest pending voice action. “No, A” switches the newest pending answer
and restarts its countdown. If that answer settles before the correction arrives, the other
questions keep their choices and deadlines. The footer's **Cancel** and **Submit now** act on that answer.
Editing the form requests cancellation and keeps the edit in your draft. Until cancellation is
confirmed, the footer shows the original voice answer and its deadline. Use **Retry cancel**
if the request fails or takes too long. If speech changes the pending answer, the footer shows
the revised choice and cancellation follows it. Your manual edit stays in the field. Giving a fresh spoken
answer starts its own countdown, even while cancellation of the previous answer is in flight. A pending answer can still submit at its deadline.
If the focused dashboard shows the question, its footer carries the countdown. When the
question closes or its dashboard loses focus or disconnects, a companion card shows the same
answer and deadline, along with the question title and the agent’s name when available. Returning to the question moves the controls back to its footer. Before accepting **Submit now**, the daemon checks that the submitting dashboard still shows the footer, or, for a companion or desktop notification, that no focused dashboard has taken it over.
Disabling the cancel window submits a matched answer immediately.

The daemon keeps pending answers in memory, includes them in reconnect snapshots, and
publishes changes with `voice_answer`. The focused dashboard reports its drawn question
cards to `PUT /api/voice/open-cards`. A focus timestamp in the request header orders reports
across windows. The dashboard also reports when the question became eligible on the daemon's
monotonic clock, so a delayed report can still accept speech captured while the card was visible.
The dashboard reports focus immediately and refines a slow clock sample with a second round trip.
A first sample taken while the daemon is busy can be usable but still wide. The dashboard keeps
sampling in the background, with growing pauses, until the interval is within 10 milliseconds.
Each narrower interval re-reports the current observation, so a reply spoken soon after a focus
change is not refused for the startup round trip.
Before starting the countdown, the daemon requests a fresh focus report for “reply” and for named
answers that depend on an open card. If the transcript overtakes a focus update, the daemon
checks the question that was drawn at capture against the newly confirmed report.
The daemon asks each connected reporting window, so a dashboard can confirm a reply after gaining focus or while its first card report is still in transit.
A confirmed foreground reply gives background windows 400 milliseconds to respond.
A suspended window must report its current state again before it can take over. Answering that
request, or any later one, resumes it. An unnamed reply asks every live dashboard, including a
suspended one, so a dashboard that missed one deadline can still receive the reply after it confirms.
A reply waiting for calibration stays bound to the observed question and can be cancelled.
Focusing a manual-only question prevents a reply from filling its neighbor. If speech falls within the
remaining timing uncertainty, it asks the operator to repeat the reply. Without a clock sample,
the daemon uses report receipt time. Choosing a question in the picker
acknowledges the choice immediately and publishes the matched answer when it is ready.
If two windows claim focus at the same instant, an unaddressed reply cannot answer either
question. Turning voice back on refreshes the report, even when the dashboard shows no questions.
A disconnected stream's report expires after ten seconds.
A window that cannot confirm its state during a companion submit must answer a fresh focus request before it can take over the footer. A dashboard already showing that footer keeps it. Restarting voice preserves the clock calibration for dashboards that stay connected.

### Card fill without a name (preview)

**Voice card fill without a name** (`voice-card-fill`, on by default, under Settings > Feature
flags > Advanced) lets you answer the focused card without a call sign. A [voice practice](#voice-practice)
agent's question takes an answer without a name with the flag off as well, and its card's hint
says so: the practice teaches “option B” as the answer to its own question. With a question or plan card focused in
the dashboard, speech that does not start with a call sign answers that card, as “reply, …” does:
“first one A, second one B”, “option two”, “pick B”, “Postgres” or “my answer is Postgres”, which
answers “Postgres”. On a plan card a plain “submit” sends the plan instead of filling it; an explicit answer never submits, so “my answer is submit” only fills. A choice phrase
without a position (“option two”, “pick B”) fills a plan only when it has one decision; with
several, the card says “No matching decision” and asks for the position. Fillers such as “Yeah.” go first. Before a choice phrase, up to two single-letter sounds
are skipped as well, so “S option A” selects A. Other leading words are never skipped, so “I will
submit” is not “submit”. A negated card command (“don't submit yet”, with a straight or curly
apostrophe, “not option B”, “do not pick B”, “never first one A”) does nothing to the card. While a
spoken answer is still pending, “no, option B” is the [correction](#answer-a-question-by-voice) that
switches it, not a negation. Other speech that opens with a negation is an
ordinary answer: “No.” or “No, keep SQLite” goes to the option matcher, and “Not yet” becomes the
written reply where the card accepts one. An option badge is one letter or two capitals, so “first
one an” matches an option labelled “An” rather than a badge.

Filling is hybrid. A fixed phrase fills the card at once, with no model. Any other speech goes to
the [decision model](#the-model-step) with the whole card: each radio decision is one question, and
each option of a checkbox decision is asked whether the speaker chose it, so “pick and select but
not choose” ticks two boxes. A decision the speech does not settle keeps its draft, and in a
checkbox decision an option the speech leaves unsure keeps the choice an earlier voice fill gave it:
only an option the speech rules out is removed. If the model
settles nothing, the card shows “No matching decision” and the draft stays. The model only fills:
a plan still sends only on a plain “submit” or a click.

With the preview on, a call sign always starts a message: “Steve, option B”, “Steve, first one A”
and “Steve, submit” go to Steve as messages and answer nothing. The footer hints drop the name.
Say “pick A” or “select A” for one choice, or “A C” for two checkboxes.
On a plan, say “first A, second C, third B” to fill three decisions in order. If the second
allows several choices, “second A C” selects A and C together. The footer uses only letters
available on each decision. These commands match locally without a model.
`cardFill` in `src/server/voice/router.ts` makes the choice, `cardFillText` in
`src/server/voice/plan-forms.ts` strips the leading words, and `modelCardFill` in
`src/server/voice/card-fill.ts` asks the model.

### Fill a plan form by voice

To see plan hints and answer by voice, enable Voice and check **Plan forms by voice**
under **Settings > Voice > Spoken replies > Answers**. This setting is on by default.
Turning it off hides the plan’s voice hints, ordinal badges and option letters. You keep your
manual selections and can still answer plans by hand, send addressed messages and use
other [spoken Inbox actions](#act-on-an-inbox-card-by-voice).

Open the plan form in the foreground dashboard. Say “Steve, first one B, second one A”.
The badges count decisions in display order, including a final approval question when present.
On a checkbox decision, say several letters to tick them together: “Steve, first one A C” or
“first one A, B and D” replaces that decision's choices. A radio decision refuses several letters
and keeps its draft. Before option letters the word “one” is optional, so “second A, third B”
works too. A position followed by other words still needs “one”, as in “first one the second option”.
A blue microphone badge marks a voice selection. Say the position again to change it, or
edit the same draft by hand. If you change a decision while a spoken choice is being matched,
your newer choice wins. Other decisions from the same utterance can still be filled.
A named command selects that agent’s open plan even when a Report
has focus. If the agent has multiple open plans, focus the one you want. With the form focused, “reply” works in place of the name.

Say “Steve, submit” or click Submit to send the current draft. If a spoken choice is still
being matched, wait for the selection to appear and say “Steve, submit” again. The same
retry is required if an earlier spoken choice reaches the form while Submit is in progress.
An incomplete form marks the
first unanswered decision in amber and shows how to fill it. Closing the inbox keeps the
draft. With the plan still pending, a named choice or submit while the form is closed asks
you to reopen it. The draft stays as it was, even if a Report reply box has focus.
The daemon must receive the dashboard’s submission before the five-second submit ID expires.
If it arrives too late, the plan stays pending.

### Act on an inbox card by voice

An open report, Reply or Stuck row lists its available phrases at the foot of the card. For example,
“Steve, mark read” marks Steve's open unread report, including one posted during an earlier
session of the same task. With his reports closed, the command marks his current session’s
only unread report. For a resident it uses the resident’s reports across runs. When the
target is ambiguous, open the intended report first.
“Steve, nudge” sends the Stuck row’s fixed status request even while Steve’s Report has
keyboard focus. If several open cards offer the same command, focus the one you mean.
A named inbox command that needs a visible control gives an unavailable notice when no
matching card is open, including when the inbox is closed.
Say “reply, …” with a card
focused to use its reply, follow-up, or message control. On a Reply card (`voice-inbox-replies`)
“reply, …” or “Steve, …” sends a reply while Steve can take one, and “Steve, follow up, …” starts a
follow-up task once its session has ended, each through the card's own button. A dictated reply or follow-up keeps
any different text you have typed in the report. The cancel window applies to
inbox actions. The voice card confirms the action after the dashboard invokes the button.
If the card closes or the control disappears before then, the voice card reports that the
action is unavailable. “Steve, stop” keeps its immediate interrupt behavior.

### Open the Inbox by voice

Say “Inbox” to open the operator's Inbox. “Uh inbox” and “Um, inbox” work too. Voice can skip
up to two leading fillers or bits of transcribed noise, such as “[noise],” “bzz,” or “zzzt.”
Outside an editor, an exact roster address takes precedence. If an agent answers to “Bzz,” saying
“Bzz, inbox” addresses that agent. “Echo, check the inbox” also follows ordinary recipient routing.
In a focused editor, Voice types “Bzz, inbox” into the field under the
[usual dictation rules](#voice-addressing).

The command opens on the current conversation's first pending item when available and keeps
your selection if the Inbox is already open. It works while you are editing a draft, sends no
message, and opens no voice card or recipient picker. In Always-on, just say it while Voice is
listening. In Push-to-talk, say it during the hold. If an ongoing call auto-mutes Always-on,
use a Push-to-talk hold as you would for other spoken commands.

### Focus a session by voice

Say “focus”, “switch to” or “swap to” and a name to open that agent's conversation and put the
caret at the end of its message box: “focus Steve”, “um, focus potato”, “we need to focus Luna”,
“hey, switch to Mango”, “swap to Luna, please”. The next thing you type or dictate lands in that
draft. The command sends nothing and never clears or replaces a draft. It needs only the `voice`
preview flag. “switch to” and “swap to” are there because a recognizer mishears “focus” more often,
depending on the speaker's accent.

“focus Copilot” is the one exception to opening a conversation in place of the page: Copilot's
conversation lives in the [Copilot console](copilot.md#the-console), so the console opens on the
page you are on, with the caret in its message box, and nothing navigates.

The grammar is `[lead] verb [","] name [courtesy] [end]`:

- **Lead**: up to four words before the verb, so the verb is within the first five words, as the
  address window counts them. A relay word in the verb's own phrase (“Tell Luna to focus Steve”,
  “Tell Luna to switch to Steve”) means it is not the command, and so does a roster name among the
  lead words (“Steve, focus on the build” and “Steve, switch to the other branch” stay messages to
  Steve). The lead words are dropped and shown in Recently heard as “dropped: Um,”.
- **Verb**: exactly “focus”, “focus on”, “switch to” or “swap to”. Speech-to-text often writes the
  “to” as “two”, “too” or “2”, so “switch two Steve” and “swap 2 Steve” are the verb too. The two
  words of a verb are separated by spaces only: “Switch. To Steve.” is not the command. A “switch”
  or “swap” with no “to” after it is not the verb (“switch Steve”). A misheard spelling such as
  “folks” or “focused” is not the verb.
- **Name**: the rest, at most four words, matched whole against the [roster](#who-can-be-addressed):
  a session's call sign, a resident's reference name or else its profile name. A name followed by
  more words (“focus Steve on the build”, “focus Steve, check the build”) is not the command and
  keeps today's routing.
- **Courtesy**: a closing “please”, “thanks”, “thank you” or “now”.

“switch to” and “swap to” are ordinary speech (“switch to the main branch”), so after them a name
nobody answers to is not the command: it gets no notice and no Recently heard focus row, and is
routed or dictated exactly as before. A later verb in the first five words is still read, as it was
when those words were only lead words: “switch to main, focus Steve” focuses Steve. An exact name,
a sound-alike or a one-edit near miss works after them as it does after “focus”: with Kit on the
roster, “swap to it” asks **Focus which?** as “focus on it” does. After “focus” a name nobody
answers to keeps the outcomes in the table below.

A roster name spelled like a verb word (“Focus”, “Switch” or “Swap”) addresses that agent as today,
and that verb is not read: with a call sign Switch, “Switch to Steve” is a message to Switch. The
other verbs still work.

| Heard | Outcome |
| --- | --- |
| An exact name, or a name several agents share with one running owner | Focus |
| One sound-alike (“focus Steven” with only Steve on the roster) | Focus, “by sound” in Recently heard |
| A one-edit near miss (“focus Luka” for Luna), or a name several agents share | **Focus which?** card, nothing sent |
| A name nobody answers to, after “focus” | Push-to-talk: a notice. Always-on: a notice only for one uncommon word after nothing but fillers and openers (“focus Orion”); “Focus on it.” and “We should focus on testing.” are Recently heard rows |
| A name nobody answers to, after “switch to” or “swap to” | Not the command: routed or dictated as before |

No model is ever asked. A focus has no cancel window and no chime. When it succeeds in the window
you are looking at, no card appears: the moved view is the confirmation. Otherwise a notice says why:

| Case | Notice |
| --- | --- |
| Prepared behind another app or browser tab | “Steve is ready in Mission Control. Switch to it to type.” |
| Hibernated | “Steve is hibernated. Resume it in the Backlog, then say it again.” |
| Stopped resident | “Sage isn’t running. Relaunch, then say it again.” with Relaunch |
| Stopped or finished session | “Steve isn’t running. Nothing to focus.” |
| No dashboard | “Open the Mission Control dashboard, then say it again.” |
| A dialog is open | “Close the open dialog, then say it again.” |
| A leave dialog held the page | “Mission Control stayed on this page. Say it again after you leave it.” |
| The box is disabled | “Steve’s conversation is open. Its message box is unavailable: ” and its reason |
| No reply from the window in time | “Mission Control could not confirm Steve’s message box opened.” |
| The window could not find the conversation | “Mission Control could not find Steve’s conversation. Say it again.” |

A notice names the agent as cards do: a resident that answers to a reference name has it in
straight quotation marks, as in `"Sage" isn’t running. Relaunch, then say it again.`

The dashboard that moves is, in order: the window whose field heard the command, while it is still
connected; else the one that holds focus; else the one focused most recently that is still
connected. The floating pill and tray popover show notices and the card but never move.
Mission Control never takes focus from another app unless **Bring Mission Control forward** is on.

**The dictation exception.** The command works with the caret in any field: a message box, a
search, a settings or rename field. While a phrase spoken in a field could still be the command
(the verb within the first five words and at most six words after it), its live preview stops at
the verb, so a dictated phrase that starts with “focus” shows its later words a pass late. A phrase
whose latest word is “switch” or “swap” is held too, since “to” may come next; once another word
follows instead, the preview resumes. The
final phrase is held back from the field only when a focus request goes to that field's window.
Every other outcome (an unknown name, an agent that is not running, **Focus which?**) types the
whole phrase into the field as dictation would have. When the window moves, the preview it showed
is removed; when it cannot (an open dialog, a held navigation, a disabled box), it types the
phrase. A request the window never claims (timed out, replaced by a newer focus, or its window
gone) has its phrase typed back by the daemon. After a focus, speech dictates into the new draft
as usual: “cancel” and names are draft text there, and nothing is sent until you press Return.

**The spoken line.** With **Say who you focused** on (the default), a successful focus says one of
ten short lines in Mission Control's own voice, never the one said last: “You're talking to Steve.”,
“Focused on Steve.”, “Switched to Steve.”, “Now on Steve.”, “Over to Steve.”, “Here's Steve.”,
“Opened Steve's conversation.”, “Ready for Steve.”, “Talking with Steve now.”, “Go ahead with
Steve.” A focus prepared in the background says “Ready for Steve. Switch to Mission Control to
type.” The line needs **Speak replies aloud**, a listener that plays speech, no held talk
key and no call; a focus at a push-to-talk release speaks after the release. It pauses capture
while it plays, as every spoken line does.

**Settings.** **Bring Mission Control forward** (`voice.focusBringsForward`, off) in **Names &
routing**, and **Say who you focused** (`voice.focusSpoken`, on) in **Spoken replies > Names & captions**.

**The macOS listener.** Its first-word roster correction never replaces the verb, alone or as part of
a longer name, so “focus Steve” is never rewritten into an address. The same holds for “switch” or
“swap” followed by “to”, “two”, “too” or “2”; without one of those, “switch” is an ordinary word and
is corrected as before. It still corrects a misheard
name that opens an ordinary message that contains the verb: “Luka, focus on the failing test.”
becomes “Luna, …”. A word before the verb can still be rewritten into a name; see
[Focus command measurements](#focus-command-measurements). The Linux listener has no first-word
correction.

**Recently heard.** A focus is recorded under the rule `focus` (“focus command”) and an ask under
`focus-unsure` (“focus: which agent?”), whichever verb was said. Both names are permanent. The name
after “switch to” or “swap to” is marked as it is after “focus”.

**Requests.** The daemon sends the chosen window `voice_focus_session`
([event stream](event-stream.md#voice)); the window calls
`POST /api/voice/focus-requests/:id/claim` and then `/complete` with its result, within 5 seconds
each. One request per window is live; a newer one replaces it. Requests live in memory only and are
never replayed to a reconnecting window.

### Live transcript

With Voice enabled, Settings > Voice lets you show the live transcript as a bottom-center floating capsule or a wrapping corner card. When using the corner card, you can place it at the bottom right or bottom left. Set **Maximum transcript words** to any whole number from 1 to 100. See [Voice configuration](#voice-configuration) for the shipped defaults.

Both styles appear when the listener recognizes words and hide five seconds after the last new word. New words extend that time or reopen a hidden overlay. The microphone can keep listening while the overlay is hidden. Screen readers still announce microphone readiness, audio detection, and transcription. Muting voice or losing capture hides it immediately. Partial words are for display only. Addressing uses the completed phrase.

The transcript never covers a corner toast. Where the two share the bottom of the window (the
bottom-right card always, the capsule and the bottom-left card in narrower windows), the
transcript rises above the toast's cards and returns to its place when they close. In a window
too short for both, the toast stack also gives up height and scrolls, so every countdown,
Cancel and Send now stays reachable. When the Attention Inbox or a Review modal is open, the
transcript stays visible above the modal backdrop in the bottom viewport gutter while the
modal reserves matching bottom clearance so Submit, Send answer, Dismiss, and footer controls
stay uncovered. If a short window cannot stack the transcript above overlapping confirmation
cards without shrinking the confirmation scroll area below a reachable control row, the
transcript moves beside the confirmation stack in that bottom gutter (compacting confirmation
cards in narrow windows when needed), and the dialog reserves bottom clearance for both
surfaces so Inbox actions, confirmation Cancel and Send now buttons, and transcript text stay
clear and reachable by pointer and keyboard. If confirmation cards remain pending after live
transcription ends (or appear while no transcript is active), the dialog keeps reserving bottom
clearance and caps the confirmation stack within that gutter until the cards close. The floating
pill and the tray popover are separate desktop windows above the dashboard and do not move the
transcript.

#### First-preview hold (preview)

Room noise, typing and a desk knock can open a phrase with no speech in it. The listener decodes
every open phrase every 800 ms for the live transcript, and the speech model tends to fill a short,
near-silent snapshot with a filler such as “Okay.”, “Yeah.” or “Mm-hmm.”. The final decode of the
same phrase is usually empty, so nothing is routed, but the filler flashes on screen.

The **Voice first-preview hold** flag (`voice-first-preview-hold`, on by default, under Settings >
Feature flags > Advanced) holds back a phrase's first live words until that phrase holds 300 ms of
audio the voice activity detector marked voiced. From then on its words update on every pass as
before. The count belongs to one phrase: a new phrase, after an end-of-speech pause, an input
interruption or a live delay edit that closes the open one, starts again from zero.

The hold changes only what the live preview publishes: the transcript overlay and the dictation
preview in a focused editor. It does not change:

- the final decode, the roster priming, or what is posted to `/voice/utterances`;
- routing, call signs, the separator word or spoken Cancel;
- the audio heartbeat and the focus check the listener sends while a phrase is open;
- Push-to-talk holds, which preview as before;
- the overlay's five-second expiry once words are shown.

The daemon sends `firstPreviewVoicedMs: 300` in the Always-on listener directive while the flag is
on, and omits it otherwise, so with the flag off the directive and the listener behave exactly as
before. Turning the flag on or off is a live directive edit: it keeps the open microphone and its
capture grant, like a separator edit, and applies from the next preview pass. A phrase whose words
are already on screen keeps showing them; one whose earlier passes showed no words, because the
hold was off but its decode found nothing or failed, or neither the overlay nor a focused editor took
its words, is held like a new one. The macOS listener reads the field. The Linux listener
ignores it and previews as before.

The 300 ms threshold comes from a scout that replayed synthesized speech and noise through a copy
of the listener's speech gate with a simulated preview loop. It reduced the non-speech phrases
that showed words by 72%, with no change in the median time to the first correct preview on its
room-microphone set. Measured against this build through the real overlay, the hold adds about
110 ms at the median to the first useful live preview; see [Tests](#first-preview-hold-measurements).

### Direct push-to-talk

On supported macOS desktops, selecting Push-to-talk automatically lets the shortcut open the FluidAudio listener's microphone over a private pipe. The microphone
stays closed between holds. While the daemon is busy, release still ends capture at the
keyboard timestamp. Once armed, the listener keeps handling shortcut edges over the open
pipe when a daemon heartbeat or directive poll times out. It retries the request and
applies any grant withdrawal it receives. A missed event-stream heartbeat also leaves the
shortcut available while the desktop reconnects to the same pinned daemon. A saved Always-on
mute takes effect again when switching back to Always-on. During a direct hold, the listener
can reserve a spoken Cancel before the daemon receives the shell key-down. Delivery still
requires the physical key-up and the daemon's grant, destination and audio checks. Losing
the private pipe, losing speech during capture or missing the release before the hold watchdog expires
discards the hold. **Settings > Feature flags > Advanced** lets you turn off Direct push-to-talk to use daemon-directed capture.

A call does not change any of this. Before this fix, with **Auto-mute on calls** saved on (the
default, and disabled in Push-to-talk so it could not be turned off there), the desktop stopped
forwarding the hotkey to the listener and the daemon withdrew the listener's grant whenever any
other process had microphone input running. The indicator still read **Listening while held**,
because the mode comes from the key-down, so the hold captured nothing and left no trace. It came
and went with other apps' input, which the desktop samples every 500 ms.

#### A hold that captured nothing

Every hold that ends without a message now says so in Recently heard, with the reason:

- **The daemon authorized no capture.** The hold's grant was revoked mid-hold (an input, capture
  length, mode or speech-model change, or a spoken name passing to another agent) or a reply held the
  speaker. Losing microphone permission revokes it too, but discards the words; that exception
  follows below. The indicator switches to **Not listening** with “Voice capture
  changed during this hold. Release, then press and hold again.” while the key is down: after release a
  dedicated hold waits for the key, so the next attempt starts with a new press. Words the listener
  already heard are kept: the Recently heard row and its notice show them under “Not sent: voice
  capture changed during this hold. Say “send that to” and a name to resend it.”, and “send that to
  Luna” sends them. When a spoken reply took the speaker it reads “Not sent: a spoken reply started
  during this hold. Say “send that to” and a name to resend it.” A hold that kept nothing still ends
  “Say it again.” (`VOICE_HOLD_KEPT_TEXT` and `VOICE_HOLD_BLOCK_TEXT` in `src/shared/voice.ts`). There are
  two exceptions. Losing microphone permission: the listener stops processing audio at once,
  discards the hold, including a released one still being transcribed, and exits. The hold's row
  says the microphone was not available, without words. And a mute or Voice turned off, which is
  the operator asking to stop listening rather than a change they did not make: the listener
  discards the open hold and any withdrawn one still decoding, and the daemon keeps no words from a
  post that arrives anyway, even after an unmute. A mode change the operator did not ask for, such
  as a call ending during a call auto-mute hold, keeps the words like any other change.
- **Agents starting or finishing never end a hold.** A hold keeps its grant while tasks start,
  finish or move to a new session elsewhere, before and after key-up, because the message is routed
  against the roster it finds when it is delivered. The names a held listener primes with change at
  key-up. Only a name that now reaches an agent it did not reach when the hold began withdraws the
  grant (`changed=roster-rebound`), so words meant for one agent never follow its name to another. A
  name that first appears during the hold is bound from then on, and a shared name losing one of its
  entries (a finished task leaving while the running one stays) keeps the hold. A name binds to the
  agents the router would reach with it, so for a shared name its running entries: the running entry
  switching from one agent to another withdraws the hold even though the same entries remain. Each
  roster step is also compared with the one just before it, so a shared name that narrows to one
  agent and then switches to the other withdraws a hold spoken while only the first answered. The
  binding holds for as long as a Direct push-to-talk grant is served, because the listener can be
  recording a hold before the shell's key-down reaches the daemon; a name that left the roster is
  unbound once it has been gone longer than any hold could still post (the hold limit plus the
  dictation wait), even when its return under a new owner is the first change the daemon sees. A name
  that comes back under its own owner ends that absence, so a later absence is timed afresh. A new
  name that sounds like a bound one (Steven beside Steve) is a rebound too when it reaches a different
  agent: the router prefers an exact name, so it could take an address that reached the bound agent by
  sound. Steve's own task renamed Steven keeps the hold, since both spellings reach that one agent. So
  is an exact name leaving while a name that sounds like it stays (Steve's task removed while Steven
  runs): "Steve, ..." would now reach Steven by sound, so the hold is withdrawn and the words wait in
  Recently heard for a resend. None of this applies in a
  connected Push-to-talk conversation: its holds go to the conversation, which binds a spoken switch to
  the roster at onset and says “I couldn’t switch.” when the call sign moved. Before
  this, any roster change withdrew a hold's grant, and the listener discarded the words already
  said: 14 of 16 such losses on one Mac between December 11 and 16, 2026 fell within 2.5 seconds of
  a session starting, a task completing or a workflow ending.
- **The listener could not take the press.** A direct hold opens on the hold pipe edge, so a press
  the desktop could not write to that pipe (no listener process, or its pipe closed) is never
  captured, whatever the directive says. The desktop logs it and marks that press
  `pushToTalkUndelivered` in its shell report. A hold before any listener has polled a directive is
  treated the same way. Both read **Not listening** with “The voice listener is not ready.” and end in
  “Not sent: the voice listener was not ready during this hold. Say it again.” after the same grace. At key-up the daemon waits `VOICE_HOLD_NOT_SENT_GRACE_MS` (1.5 seconds,
  longer while the listener still reports open dictation) for the listener's own outcome. If none
  names that press, it records one **Not sent** row, for example “Not sent: voice capture changed
  during this hold. Say it again.” The listener's own report of such a hold uses the same sentence.
- **The microphone heard nothing.** A released hold of 500 ms or longer with no speech onset and no
  phrase is reported as `no-speech`: “Not sent: no speech was heard during this hold. Say it again.”
  A shorter tap is logged only.
- **No dictation field could be confirmed.** A direct hold the daemon refuses because the dashboard
  could not confirm where to type it (two windows each report a focused field, or a window does not
  answer the focus probe within 3 seconds) keeps its words in a row that reads “Not sent: Mission
  Control could not confirm which field to type this into. Say “send that to” and a name to
  resend it.” A poster other than the
  native listener may retry the same utterance and gets the `x-voice-focus-unconfirmed` header alone.

Dictation into a focused dashboard field is typed into that field and is not a Recently heard row.
If a hold produced neither typed words nor a row, the `daemon.log` lines below say where it stopped.
Collect them around the time of the hold with
`grep -E "voice-listener|\[voice\]|Voice push-to-talk" ~/.mission-control/daemon.log`, together with
the Recently heard rows. None of them contains transcript text.

### Always-on listening and spoken replies

A spoken reply closes the microphone while it plays, so a reply that starts mid-sentence would cost
the operator that sentence. In Always-on:

- **A reply waits while you speak.** From the moment speech starts until its words are posted or
  dropped, the listener reports it as open speech (`x-voice-speech-open`, with the same sequence as
  the push-to-talk count). This covers the first sounds of a sentence, a finished phrase that is
  still decoding or posting, and a spoken form answer. A quiet open microphone is not counted, so an
  idle Always-on microphone still pauses for a reply at once.
- **The wait is at most 30 seconds in total for each reply** (`VOICE_ALWAYS_ON_SPEECH_WAIT_MS`),
  counted once from when speech first held that reply back, pauses included. Background noise or a
  long monologue cannot keep a reply from playing. The listener has its own backstop for a daemon
  that keeps waiting: it stops reporting one unbroken stretch of speech after the capture limit plus
  30 seconds, and reports again after a quiet moment.
- **A reply waits for the Cancel window and routing resolution.** While a message is still resolving
  its recipient or split asynchronously (`resolving`) or counting down in its Cancel window, playback
  would close the microphone and a spoken Cancel could not be heard. Replies wait seamlessly from
  `resolving` into the Cancel window (or release as soon as the card moves to `unsure`, cancels, or
  finishes without a countdown). The 30 seconds stop while resolving or a countdown runs, even if you
  keep talking, and continue when it ends. During an Always-on conversation the call's own
  turn-taking applies instead.
- **A reply that starts anyway keeps the phrases you finished.** Once the 30 seconds are over the
  microphone closes for the reply. Phrases that ended before that moment are still decoded, posted
  and routed as usual. The daemon accepts them for up to 60 seconds under the grant the reply ended,
  and only when the reply was the sole reason it ended: a mute, turning Voice off, or a change of
  mode, input device, capture length, microphone permission or session still discards them. So does a
  name passing to another agent, or an agent's run being replaced by a new one.
- **A sentence the reply cut off is never sent.** Its words are kept in Recently heard under the rule
  `cut-off` (“cut off by a spoken reply”), marked Not routed, with “Not sent: a spoken reply started
  before you finished. Say “send that to” and a name to resend it.”

Nothing heard while a reply plays is accepted; that check is unchanged.

### Push-to-talk and spoken replies

A message spoken with push-to-talk is never silently lost to a spoken reply. Three rules keep it:

- **A reply waits for dictation.** On every directive poll, and with a `POST /voice/listener/dictation`
  `{ open }` whenever it changes (retried with bounded backoff on transient transport errors,
  confirming the reported state only on success), the listener reports how many captures still hold dictation the
  daemon has not received: a hold whose microphone is open, and each released hold still decoding
  or posting (`x-voice-dictation-open`). Each observation carries a sequence (`x-voice-dictation-seq`,
  or `seq` in the report), so an older one, such as a poll retried after a 503, never replaces a newer. Even if a dictation report is missed, unsettled key-up releases recorded by the daemon also defer spoken replies until they settle, a fresh zero-open report arrives, or `VOICE_DICTATION_HANDOFF_GRACE_MS` elapses. An Always-on microphone, open between messages, is never
  counted here; its speech is counted separately
  (see [Always-on listening and spoken replies](#always-on-listening-and-spoken-replies)). While any is open, no spoken line of any purpose is handed
  to the listener. It keeps its place and starts once the count reaches zero. The wait is bounded
  by the hold limit plus 30 seconds (`VOICE_DICTATION_HANDOFF_GRACE_MS`), so a listener that stops
  reporting cannot silence replies. When a spoken line withdraws capture or `localHold` while `speak`
  is still deferred for the capture pause, the directive carries `x-voice-revoke-reason: speaker`
  (versus `grant` for non-speaker revocations) so the listener classifies the close as
  `speech-to-play` instead of `directive-change`. A line handed over while a hold is still open anyway (once that
  wait has expired, or by an older daemon) needs the speaker, so the microphone closes: a hold that
  heard speech ends there and posts its words (`event=hold-ended reason=speech-to-play`), and the
  daemon keeps them in a **Not sent** row that reads “Not sent: a spoken reply started during this
  hold. Say “send that to” and a name to resend it.” A hold that heard nothing is reported as before. In Push-to-talk a line also waits while a message is asynchronously resolving (`resolving`) or counting down in its
  cancel window: playback closes the microphone, so a spoken Cancel could not be heard, and handing
  it over would retire the hold's grant so the countdown could not prove Cancel was not said. Once
  push-to-talk dictation settles with no Cancel window or routing resolution active (such as focused-editor
  dictation), queued spoken replies (`announcement`) wait through a brief 700 ms post-dictation grace
  (`VOICE_POST_DICTATION_GRACE_MS`) so rapid back-to-back holds are not interrupted; starting another
  hold cancels the timer cleanly and re-defers the reply, while immediate operator and routing speech
  (`ask`, `confirmation`, `audition`, and explicit stored-reply playback) is not delayed. Time spent
  waiting specifically behind active operator dictation (a held talk key or draining dictation) is
  credited against the 2-minute announcement freshness TTL (`ANNOUNCEMENT_FRESH_MS`) and the
  `voice_replies` `outcome_deadline` through one shared `DictationFreshness` tracker, strictly bounded
  by `dictationWaitMs()`, so replies queued during a 2-5 minute hold still play cleanly without
  expiring at 120 seconds, triggering premature `deadline-expired` filing under `unspoken`, or spilling
  into the call-hold queue.
- **Pressing the key interrupts a reply.** A press while a line holds the speaker stops that line
  through the listener's stop handshake, including every remaining part of a long spoken answer. Lines still waiting keep their place. If a direct hold opened over the pipe before its shell key-down report reached the daemon and a speaker revocation closes it before any speech was heard, the listener preserves that held press across the pause and stop handshake without letting capture overlap playback. Once the stop is
  confirmed the daemon arms a grant that serves that same press, the microphone opens and the hold
  is delivered as usual. The microphone opens only after playback stops, about a third of a second
  after the press on an Apple silicon Mac, so start speaking once the reply goes quiet: words spoken
  over its last moment are not captured. Audio under a grant issued after a line ended is never
  treated as heard while speaking, even when clock skew dates its first frame a moment before the end.
- **What cannot be sent says why.** A hold the listener discards, or a push-to-talk message the
  daemon declines (including one heard while a reply played), shows a **Not sent** notice and a Recently heard row with the rule `not-sent`
  (“not sent”) and the reason. A declined message keeps its words, so a refusal the daemon decides
  ends “Say “send that to” and a name to resend it.” (`refusedHoldDetail` in
  `src/server/voice/routes.ts`); a hold that kept nothing ends “Say it again.” A released hold keeps decoding
  and posting through a grant change or a reply, because its audio is already captured. A hold
  past the hold limit gets the capture-limit notice, as Always-on speech past the capture limit
  does.

Every path that discards or ignores dictation writes one line to `daemon.log`, so a lost message
can be traced afterwards from the log alone. None carries transcript text:

| Line | Written by |
|---|---|
| `voice-listener pid=…: Voice listener dictation event=… reason=… revision=… holdMs=… phrases=… released=…` | The listener, forwarded by the desktop with every other listener stderr line, at most 30 lines in 10 seconds. `event` is `opened` (`reason=direct` or `directed`, when a hold's microphone opens), `speech-ended` (an Always-on microphone closed for a spoken reply with speech still open; its finished phrases are posted), `press-ignored` (including `reason=other-session` when the desktop's session is not the grant's), `press-deferred`, `hold-cancelled`, `hold-ended` (`reason=directive-change`: a withdrawn grant or replaced revision ended a direct or daemon-directed hold that heard speech, and its words are posted; `reason=speech-to-play` or `playback-busy`: a spoken reply took the speaker, likewise), `decode-cancelled`, `segment-dropped`, `decoded-empty`, `no-speech`, `clipped` or `posted` (`reason=accepted` or `declined`). |
| `voice-listener pid=…: Voice listener dictation event=phrase-failed reason=decode-failed revision=… phraseIndex=… phrases=… audioMs=… errorDomain=… errorCode=… errorType=…` | The Mac listener, forwarded by the desktop for each failed final decode. The index starts at one and the duration covers that phrase. Error descriptions and transcript text stay out of the log. A later `posted` event means other phrases survived. |
| `voice-listener pid=…: Voice listener dictation event=phrase-decoded reason=decoded revision=… phraseIndex=… phrases=… priority=… audioMs=… decodeMs=…` | The Mac listener, forwarded by the desktop for each final decode that succeeds. Previews are not logged. `priority` is the Swift task priority recognition ran at, 33 (user-interactive). `decodeMs` is the wall time of that phrase's recognition call: the model, custom-word and roster correction, any wait for a preview decode already using the recognizer, and, for a phrase that matches an inbox command after correction, the daemon's one-second inbox-rewrite check. `decodeMs` covers only that call. A released hold can first wait behind an earlier hold's decoding and for vocabulary priming, and then the POST and the daemon follow, so small `decodeMs` values on a late message rule out slow recognition and nothing else. Transcript text stays out of the log. A phrase that changes during the hold, such as one cut short by key-up, is decoded and logged again. |
| `Voice push-to-talk press not forwarded pressUs=… mode=… microphone=…` | The desktop, when a dedicated Push-to-talk press is not sent to the listener's pipe. |
| `Voice push-to-talk press not delivered to the listener pressUs=… listener=…` | The desktop, when it forwarded a press but no running listener could read it. |
| `[voice] push-to-talk grant withdrawn changed=… heldPressUs=… grant=… next=… revision=…` (or `replaced`) | The daemon, when a Direct push-to-talk grant it served stops covering the listener. `changed` lists what moved, comma-separated: `session`, `conversation`, `microphone`, `speaker`, `input`, `capture-length`, `mode:<mode>`, `roster-rebound`, `listener`, or `other`. `heldPressUs` is the press down at the time, or `none`; `next` is the grant that follows, or `none`, and `revision` the directive that carries it. |
| `[voice] push-to-talk hold revision replaced changed=… heldPressUs=… grant=… next=none revision=…` (or `withdrawn`) | The daemon, when the revision a daemon-directed hold was captured under is replaced (the new directive still captures) or withdrawn while the same key is down. `grant` is the old revision and `revision` the new one; `changed` uses the list above, plus `custom-words`. |
| `[voice] push-to-talk released hold withdrawn changed=… revision=… next=…` | The daemon, when a directive change takes the delivery right from a released hold that may still post (not after a mute or with Voice off). `revision` is the hold's, `next` the directive that withdrew it; `changed` uses the list above. Its post is then refused into a **Not sent** row with its words. |
| `[voice] push-to-talk hold has no capture reason=… pressUs=… changed=…` | The daemon, when a dedicated hold that is down loses capture, or never had it, with the `pushToTalkBlocked` reason. For `reason=grant` it adds the withdrawal's `changed`, `grant`, `next` and `nextRevision`, or `changed=none` when no served grant of this press was withdrawn (the press came before the grant was served). A key-down the daemon hears only after it withdrew the grant the listener was already recording under names that withdrawal: the grant whose served interval covered the press, even when later grants were served and replaced before the report arrived. |
| `[voice] push-to-talk hold not sent reason=… holdMs=… pressUs=…` | The daemon, when it records the **Not sent** row for such a hold. |
| `[voice] listener dropped dictation reason=… released=… holdMs=… phrases=… revision=…` | The daemon, for each discarded hold the listener reports. For `reason=directive-change` it adds what withdrew that hold's grant, as above, or `changed=none`. |
| `[voice] declined a push-to-talk utterance stage=… local=… revision=…` | The daemon, when it refuses a push-to-talk message. `stage` is `classify`, `after-focus`, `while-speaking` or `focus-unconfirmed`. |
| `[voice] speech handoff waited for dictation purpose=… waitedMs=… dictationOpen=… draining=…` | The daemon, when a spoken line was handed over after waiting for dictation, Always-on speech or a Cancel window, or with either kind of speech still open once its wait expired (`waitExpired=true`). `speechOpen=…` is added when Always-on speech was still open. |
| `[voice] kept an Always-on phrase a spoken reply cut off revision=…` | The daemon, when it records the `cut-off` row for an Always-on sentence a reply cut short. |
| `[voice] talk key interrupted a spoken reply pressUs=…` | The daemon, when a press stopped a reply. |

`e2e/specs/voice-always-on-reply-queue.spec.ts` covers the Always-on waits and the `cut-off` row with a
fixture listener. `e2e/specs/voice-dictation-handoff.spec.ts` drives the production listener, recognizer and
playback (`SpeechHandoffTests` in `native/voice-listener`) around a hold with the installed models
(`MISSION_LONG_VOICE_MODELS`), and checks the notices with a fixture listener on every run.
