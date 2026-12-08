# Resend a lost voice message

Status: revision 6, with the operator's decisions of 2026-12-07 adopted (review `bd66fba6`, and the
conversation that settled decision 4), phased in `phased-plan.md`, and with the source rules made
exact after the planning pull request's first reviews (see "Review record"). Planning only: no product code changes here. Code references
were checked at `355402a6b`, the head of `main` on 2026-12-07.

## Goal

When a voice message never reached anyone, the operator says "send that last message to Luna" and
Mission Control delivers the words of that earlier utterance to Luna through the ordinary voice
delivery path: a confirmation card with its cancel window, a spoken turn in the outbox, receipts,
Foreman's hold, conversion of a blocking question, hibernation resume and the not-running card.
No source is resent twice, a spoken "that" reaches only a message heard in the last two minutes,
and the card shows the words, when they were heard and what happened to them before they go.

## Source and scope

- Request: the operator's planning task of 2026-12-07 ("Resend a lost voice message by voice").
- Parent design: `docs/plans/voice-addressing-for-agents/plan.md` (V9, V11, V16 to V21, V18) and its
  phases 3, 5, 6, 7 and 12. Current behaviour: `docs/voice.md`.
- Precedents followed: the prefix-recovery routing corpus (`test/fixtures/voice-prefix-corpus.ts`)
  and its native audio spec, and the heard log (schema 116).

Out of scope, by decision or by design:

- A click path (Send to... on Recently heard rows or cards). Voice only for now (decision 8a).
- Telling the agent that the words were resent (decision 6).
- Resending a message that was delivered, as a forward or copy (decision 1b).
- More than one recipient per command ("send that to Luna and Steve").
- A command with no recipient ("send that again"). It needs its own recipient rule.
- Reading text back from the heard log on disk (decision 2).
- A model step to recognize the command (decision 4).
- Any listener, shell or Linux-specific change. The feature is daemon and dashboard only.

## Requirements

| Id | Requirement |
| --- | --- |
| R1 | A whole-utterance command in the grammar of decision 4 ("send that to Luna" and its variants) sends the words of the last undelivered voice message to the named agent. |
| R2 | The words sent are the original message words, verbatim, with the spoken address removed. No resend-specific note or marker is added for the agent; the ordinary spoken notes (open questions, unseen reports) apply as for any spoken message. |
| R3 | Delivery is the ordinary spoken path: pending card, cancel window, Cancel and Send now, spoken "cancel", outbox spoken turn, receipts, Foreman hold, question conversion, hibernation resume, not-running card. |
| R4 | The resend card shows the words, when they were heard and what happened to them first, and always counts down, even with the Cancel window Off (decision 5). |
| R5 | A source has at most one resend that is choosing a recipient, pending, queued, held or sent. A retried capture and a second command start no second one. Whenever a resend becomes cancelled, failed or not running, at any point in its life, the source is free for another try. |
| R6 | A spoken "that" never selects a message captured more than two minutes before the command (decision 3). |
| R7 | Only `<name>, stop` interrupts (V18). A stop is never resent. |
| R8 | An utterance whose first word is exactly a roster name is a message to that agent. "Steve, send that last message to Luna" goes to Steve as today. |
| R9 | Every refusal is listed in Recently heard with its rule, and shown on a notice card that says why, except an unknown recipient in Always-on, which shows no card (ambient speech). |
| R10 | Recently heard links a source to its resend and a resend to its source. |
| R11 | Resending writes speech to disk only where a routed message already does: the heard log, while it is on, keeps the command like any utterance, and the outbox row and delivered turn keep the resent words. No schema change. |
| R12 | It is part of the `voice` preview, with no flag of its own (decision 8b), and works for every listener backend and through the text-utterance route. |

## What exists today

Each claim the request relied on, checked against the code.

| Claim | At `355402a6b` | Verdict |
| --- | --- | --- |
| The daemon routes an utterance that starts with a known name and a short pause | `routeOpening` matches the first one or two words exactly or by sound (`src/shared/voice-routing.ts:338-475`). `observedPause` is recorded only. `docs/voice.md:566-568`: "Timing is descriptive only"; `:1144`: "An exact opening name routes with or without a pause" | **Outdated.** No pause is required. With the `voice-prefix-recovery` preview a name within the first five words also routes (`:477-491`) |
| Other utterances are listed with an outcome and rule, not delivered | `route` records every capture, then returns for `ignored` without a card (`src/server/voice/router.ts:922-941`) | Matches. Exception: a push-to-talk hold with prefix recovery opens "Who is this for?" (`:1002-1026`) |
| Recently heard is an in-memory ring of 50 entries (time, text, outcome, rule, matched name, pause, detail) | `RecentlyHeard.entries`, `HISTORY_LIMIT = 50` (`router.ts:89`, `:112-168`); `HeardEntry` also has `matchedKey`, `matchedReferenceName`, `prefix`, `suggested` (`voice-routing.ts:58-74`) | Matches |
| V9: everything except routed utterances is discarded and not written to disk | Since 2026-12-05 (commit `8c50dfc46`, schema 116) the heard log saves the text of every Recently heard entry in `voice_heard_log`, on by default, 7 days, at most 5,000 rows (`src/server/voice/heard-log.ts`, `docs/voice.md:1146-1193`). Audio is still never stored | **Superseded in code, not in the parent plan.** Finding 1 |
| Clearing Recently heard, turning Voice off or restarting clears it and the receipts | Clear: `DELETE /api/voice/heard` clears the list, receipts and the heard log (`src/server/voice/routes.ts:733-737`). Voice off: `emitVoiceState` calls `clearActionsAndHistory` (`src/server/registry.ts:2001`, `router.ts:1939-1967`). Restart and shutdown: `reset` (`src/server/index.ts:1316`) | Matches for memory. Voice off and restart leave the heard log on disk |
| Delivery goes through an outbox row, cancel window and cards with outcomes queued, held, sent, cancelled, failed, not-running, candidate-unavailable | Delivery outcomes are `sent`, `queued`, `held`, `not-running`, `failed` (`voice-routing.ts:21`); cards add `pending`, `resolving`, `unsure`, `cancelled` (`:31`). The deliverer queues through `submitSpoken` (`src/server/routes.ts:9819-9845`, `src/server/pending-turns.ts:458-460`) | Matches, except `candidate-unavailable`: it is a Recently heard rule for a spoken pick whose candidate left the roster (`router.ts:951-954`), not a delivery outcome |
| A failed delivery card points to the transcript in Recently heard | One failure does: the unverified-Cancel onset check, "Find your words in Recently heard and send them again if needed" (`router.ts:641`). The unsure card has a Recently heard link (`src/web/components/VoiceCardView.tsx:234`) | Matches for that case. It is the case this feature closes |
| A spoken "cancel" exists | `controlPhrase === "cancel"` (`voice-routing.ts:349`); newest pending action first (`router.ts:651-666`) | Matches |

Further facts the design depends on:

- **Spoken turns are idempotent by capture.** The turn id is `voice:<capture id>`. A replay while the
  row exists reuses it, and `spoken_outbox_ids` refuses the same id after the row has gone
  (`src/server/db.ts:17538-17554`).
- **Notes are composed once, at the first claim**: `spokenMessageText(words, { openQuestions,
  unseenReports })` (`src/shared/voice-delivery.ts`, `pending-turns.ts:1102-1105`,
  `db.ts:17640-17643`). The parent plan's post-a-report line is no longer appended
  (`docs/voice.md:817-819`).
- **"send" and "message" are relay words** (`voice-routing.ts:506-509`). With prefix recovery on,
  "Send that to Luna" leaves Luna guarded: not routed in Always-on, and in a push-to-talk hold a
  "Who is this for?" card that would send the literal words "Send that to Luna". Finding 3.
- **"send" sounds like Cindy.** `phoneticKey` gives `SNT` for send, Cindy and Sandy, and
  `keysSoundAlike` is true for each pair, so with Cindy on the roster "Send that to Luna" is
  addressed to Cindy by sound today, with the message "that to Luna". Finding 3.
- **"Steve, send that last message to Luna"** has an exact first word and a later name, so it asks
  the model split or mention (`voice-routing.ts:470-473`, `docs/voice.md:713-719`). R8 keeps that.
- **Dictation, mute and unavailable leave no record.** A capture while a text field has focus goes
  to the field and never reaches Recently heard (`router.ts:729-735`); muted captures are dropped
  (`docs/voice.md:630-631`).
- **Separated parts** each get their own entry `<capture>:<n>` (`router.ts:847-883`).
- **Control words** for name warnings are cancel, stop, reply, answer, submit, option, no
  (`src/shared/voice-names.ts:45`). The separator word refuses cancel, stop, reply, submit
  (`src/shared/voice-separator.ts:14`); a saved value that fails validation reads as the default
  (`src/shared/voice.ts:159`).
- **The model step** has a five-second budget; the decision-model rung gets about two seconds and
  needs a key, the Luna job rung measured 3.4 to 4.1 seconds, and the Haiku rung is off
  (`docs/voice.md:708-770`). Decision 4 keeps the command out of it.
- **Recently heard rows have no actions** today (`src/web/components/RecentlyHeard.tsx:31-70`).
- **Tests already speak by text**: `say(daemon, text)` (`e2e/fixtures/voice.ts:243`), and prefix
  recovery keeps a labelled corpus with a native audio spec that skips without installed models
  (`e2e/specs/voice-prefix-recovery.spec.ts:262-265`).

## Findings that change the design

1. **V9 has already been relaxed.** The heard log keeps the text of every utterance on disk for
   seven days, for routing analysis. This plan does not widen that: resending reads memory only, and
   the heard log stays a diagnostic that nothing delivers from (decision 2). The parent plan's V9
   row gains a note pointing at the heard log and this plan (docs updates).
2. **The words to resend are not on the heard entry.** `HeardEntry.text` is the whole capture,
   address included. The message words live on the card (`parts[].text`) or are implied by the
   rule (`near-miss`). The router has to record them when it decides.
3. **The command must be read before every name rule.** Prefix recovery, the push-to-talk picker,
   the opening-name rule's sound-alike match (Cindy) each mis-handle "Send that to Luna" today. The
   recognizer runs first, and yields only to an exact roster name in the first word (R8).
4. **The pause in the request's description is gone**, so the grammar cannot lean on timing either.
5. **A source can still be on its way.** `held`, `queued`, `pending` and `resolving` messages will
   or may arrive. Resending them would duplicate, so they are refused, not skipped (decision 1a).
6. **A stop is a command.** Resending one would let a phrase other than `<name>, stop` interrupt,
   against V18.

## Design

```mermaid
flowchart LR
  L[Listener or say fixture] -- text --> R{Router}
  R -- resend phrase --> S[Pick the source in Recently heard, memory only]
  R -- anything else --> N[Today's rules: name, prefix, picker]
  S -- eligible --> C[Resend card: words, heard when, first fate; always counts down]
  S -- not eligible --> X[Notice card and Recently heard rule]
  C -- deadline or Send now --> D[VoiceDeliverer: submitSpoken, the words only]
  D --> O[Outbox spoken turn voice:id] --> A[Agent receives the words]
```

### Recognizing the command

A pure `recognizeResend(text, roster)` in a new `src/shared/voice-resend.ts`, browser-safe and with no
model. While Voice is on, `routeUtterance` calls it after the bare "cancel" check and before the pick
rule and the opening-name rule. Under decision 4 (the tolerant grammar) it matches a whole utterance
made of, in order:

1. **Openers**: up to two of `VOICE_PREFIX_OPENERS` and `VOICE_PREFIX_FILLERS` ("Okay, so send that
   to Luna."), whatever the prefix-recovery flag says.
2. **A verb**: send, resend, re-send, re send; the recognizer's spelling "we send"; forward; pass.
3. **An object**: that, it, this, that message, that last message, the last message, my last
   message, my message, the last one, my last one, what I just said, what I said.
4. **An optional particle**: over, on, along, across ("send that over to Luna", "pass it along to
   Luna").
5. **"to" and one recipient**, matched by the opening-name matcher: exact (one or two words,
   reference names, call signs, a sole running owner of a shared name) or by sound.
6. **An optional tail** of up to three words from a fixed list: please, instead, now, again, too, as
   well, for me, thanks, thank you; then sentence punctuation.

Fillers from `VOICE_PREFIX_FILLERS` (um, uh, er, mm and the rest) may also stand between any two
of these parts, and commas and sentence marks between words are ignored: "send, uh, that to Luna"
and "Resend that, um, to Luna." both match. Openers such as "okay" or "so" count only before the
verb.

It does not match:

- when the first word is exactly a roster name (R8, as the separator word yields to a call sign). A
  first word that only sounds like a roster name does not stop it: with Cindy on the roster, "Send
  that to Luna" is a resend, where today it is addressed to Cindy by sound;
- inside quotes, as a quoted "cancel" is text;
- when any word after the recipient is outside the tail list, so no words are dropped silently:
  "send that to Luna and tell her to hurry" routes exactly as today;
- while a text field has focus: it is dictation, as today.

A match is a new decision kind, `resend`, which the inbox and question routes pass over. A non-match
routes exactly as today. The recipient resolves to one of:

- **one agent**: the command proceeds;
- **several**, or a near miss one edit from exactly one name ("Bill" with Will on the roster): an
  unsure card offering them, with "Resending your last message" above the words. Ask aloud follows
  "When unsure". No model step;
- **nobody**: in a push-to-talk hold a "Not sent" notice (`resend-no-recipient`); in Always-on the
  utterance is listed as not routed with that rule and no card, so ambient "send it to me" opens
  nothing.

`send` and `resend` join `VOICE_SEPARATOR_RESERVED`. A separator saved as either word before the
upgrade reads back as the default, "bagel", through the existing `.catch` on read
(`src/shared/voice.ts:159`), and Settings shows the refusal if it is typed again. No name warning is
added: a roster name that is exactly one of the verbs wins the first word, as above.

### Which message is "that"

The source is chosen from the in-memory Recently heard list, among entries heard before the command
(capture time, the same ordering "cancel" uses). Under decision 1a it is the latest **message
entry**, and a message entry is exactly an entry that carries `message`: the router sets that field,
in memory only, on every entry it treats as a message or a stop when it decides, with the words one
per part and each part's recipient and outcome. That includes one kind of notice: the push-to-talk
"Not sent" notice for a hold nobody could be offered (no recipient running, or the cards full) holds
an undelivered utterance, so it carries `message` with the whole text. Every other entry has no
`message` and is passed over: cancel, picks, answers, "no, A", plan-form fills and submits, inbox
actions, question and form notices, the push-to-talk notices for a bare name or an ambiguous pick,
resend commands and their notices. There is no list of command rules to keep in step: a command
added later is passed over because it carries no `message`.

The picker judges that one entry in this order and stops at the first rule that applies:

1. Recently heard holds no message entry: `resend-nothing`.
2. It is an addressed stop, whatever its outcome: `resend-stop`.
3. A part is still on its way (pending, resolving, queued or held), or it is an open split-or-mention
   card: `resend-in-flight`.
4. The source already has a resend (`resentBy`, choosing, pending or delivered): `resend-duplicate`.
5. No part is undelivered, so every part was sent: `resend-delivered` (decision 1b).
6. Two parts are undelivered: `resend-two-parts`.
7. It was captured more than two minutes before the command: `resend-expired`.
8. Otherwise its one undelivered part is resent.

Age is judged last, so a delivered, in-flight, stopped or already resent message is never reported
as too old, and `resend-expired` always describes an undelivered message whose words can be said
again. `resend-nothing` applies only when Recently heard holds no message entry at all. A part is
undelivered when its outcome is not routed, cancelled, failed or not running, or when it is the
message of an open "Who is this for?" card. The words resent:

| Undelivered message entry | Resent words |
| --- | --- |
| Not routed, `no-name` | the whole utterance |
| Not routed, `near-miss` | the utterance after the misheard first word |
| Push-to-talk "Not sent" notice (no recipient running, or the cards full) | the whole utterance |
| Open "Who is this for?" card (`ambiguous-name`, `suggested-prefix`, `unaddressed-hold`) | the message it holds |
| Cancelled, failed, not running, unavailable | the card's message words |
| A split with one part sent and one undelivered | the undelivered part's words |

The age check uses the entry's capture time (`HeardEntry.time`) and `VOICE_RESEND_MAX_AGE_MS`, two
minutes (decision 3). Recently heard also remembers when its list last started empty and why,
`historyStart { at, reason, messageSeen }`, with the reason `daemon-start`, `voice-off` or
`cleared`, and `messageSeen` set once any message entry is recorded after that start. A list with
no message entry left is then either one that never held one (`messageSeen` false) or one whose
message entries the 50-entry limit evicted (`messageSeen` true), and `resend-nothing` says which
(see the notice wordings). A resend sets
`resentBy { id, recipient, state }` on the source and `resendOf { id, heardAt, words }` on the
command's entry, where `state` is `choosing` while a recipient card waits for a pick (recipient
null), `pending` while the resend card counts down or is being delivered, and `delivered` once it is
queued, held or sent. `GET /api/voice/heard` returns `message`, `resentBy` and `resendOf`. The heard
log's columns are unchanged, so none of them reach disk (R11).

The resend card carries its own copy of the words and the source id. If the 50-entry list evicts the
source while its resend is pending, what is sent does not change, and an evicted source can no
longer be chosen, so it cannot be resent a second time. Clear in Recently heard empties the list but
leaves open cards, as it does today, so a pending resend still delivers; Voice off cancels it with
every other card.

### The resend card

An ordinary `VoiceCard` with reason `resend`, one part (the recipient and the words) and a new
optional `resend { sourceId, heardAt, firstRecipient?, firstOutcome }`. It enters
`pendingVoiceActions`, so a bare "cancel" stops it as the newest action. It always counts down
(decision 5): the configured Cancel window, or 4 seconds when the window is Off, because the daemon
chose the words and the operator has not seen them yet. The card reads "Resend to Luna", the words,
and one provenance line: "Heard 40 s ago · first for Steve, who isn't running" or "Heard 40 s ago ·
not routed". Mission Control speaks nothing new; Ask aloud still serves an unsure recipient.
Settled receipts carry a "resent" tag while the card is live. A held resend restored from the outbox
after a restart is drawn as an ordinary held card, since the outbox row carries no resend marker
(decision 6). Notices are `cancelled` cards with a `resend-*` reason drawn through
`DETAIL_REASONS`. The pill, toast and popover placements, the chime, the desktop notification and
receipt recovery are all unchanged, because the card is one more `VoiceCard`.

The card mock-up was reviewed with the operator in the planning session and is not committed, because
the repository keeps plan HTML out of Git; the wording in this plan is authoritative.

### Delivery and replay safety

The resend card delivers through `deliverPart` and the existing `VoiceDeliverer`, so each target
state behaves as any spoken message does:

| Target | Result |
| --- | --- |
| Idle | starts a turn; Sent |
| Working | queued behind the turn; Queued |
| Waiting inside a question or plan form | the ask is filed and released (conversion), or Held when the child cannot convert |
| Hibernated | resumes, then queues |
| Not running, finished, or unavailable | the not-running card with Relaunch or Start a follow-up task; nothing sent; the source stays eligible while it is under two minutes old |

The agent receives exactly what a spoken message delivers: the words, then the open-questions and
unseen-reports notes when they apply, composed at the first claim as today. Nothing tells it the
words were resent (decision 6), and its conversation shows them with the ordinary Spoken mark.
Foreman's voice hold applies unchanged, because the hold is the spoken row's existence.

When a resend opens either of its cards (the countdown card, or the recipient card for an
ambiguous name), an open "Who is this for?" card that is the source closes as cancelled, with the
detail "Resent to Luna", or "Resending: choose the recipient on the new card" when no recipient is
chosen yet. The source's words stay eligible, so if the resend later fails nothing is lost.

Idempotency has three layers:

1. The resend turn id is `voice:<command capture id>`, so a retried POST of the command reuses its
   row and `spoken_outbox_ids` refuses it after delivery.
2. The source's `resentBy` mark refuses a second command while the first is choosing, pending or
   delivered (`resend-duplicate`). Every transition of the resend into cancelled, failed or not
   running removes the mark, whenever it happens: a recipient card cancelled, replaced by a newer
   unsure card or closed by Voice off without a pick; a countdown cancelled; a delivery that fails;
   and a queued or held resend recalled or failed later. The operator can then try again.
3. Memory ends at restart, Voice off and Clear, so no stale mark can resend after them.

### Recently heard

The command's row reads "resend command" in Decided by and, under the words, "Resends “check the
build”, heard 40s ago". The source row adds "Resent to Luna 4s ago" under its outcome. The tray
popover shows the same two lines in its compact rows. Rows offer no actions (decision 8a).

The Recently heard mock-up was reviewed the same way and is not committed.

### Privacy

Nothing new about speech reaches disk, and there is no schema change. The command's own text is a
Recently heard entry like any other, so the heard log keeps it under its existing rules. The resent
words are written once, in the spoken outbox row and the delivered turn, exactly as a routed
message's words are. No decision model or routing job is asked: the command and its recipient are
recognized without the model step. The resent words go to the recipient agent, as any message does.

## Review record

GitHub Inspector's first review of the planning pull request raised three findings. All were
accepted and applied in this revision; none changes an adopted decision.

- **Command entries were a second list.** The picker skipped a hard-coded list of command rules while
  the router set `message` only on message entries. The presence of `message` is now the only test.
- **Refusal order and the empty-list sentence were undefined.** The picker now has a fixed evaluation
  order with age last, `resend-nothing` applies only when no message entry is in memory, and
  `historyStart` records why the list is empty.
- **The mark missed the recipient card and later cancels.** `resentBy` gains the `choosing` state, the
  source card's detail no longer needs a name that is not chosen, and every later transition into
  cancelled, failed or not running frees the source, including a held resend recalled.

CodeRabbit's review then found that R2 ("nothing else is added for the agent") and the D6 row read as
if the ordinary spoken notes were dropped, while "Delivery and replay safety" keeps them. Revision 5
words both as decision 6 meant them: no resend-specific note or marker, the ordinary notes as for
any spoken message.

CodeRabbit's review of revision 5 found two more gaps, applied in revision 6: `historyStart` alone
could not tell a list that never held a message from one whose messages were evicted, so it gains
`messageSeen`; and the rule that notices carry no `message` contradicted the push-to-talk "Not sent"
row, so the plan now names that notice as the one that carries it.

## Adopted decisions

The operator's choices from review `bd66fba6` (2026-12-07). Alternatives they replaced are not kept
here; the review record holds them.

| Decision | Adopted |
| --- | --- |
| D1a. What "that last message" means | The latest message entry, sent only if nobody received it. Commands are passed over; a delivered or in-flight latest message is refused, never skipped |
| D1b. Already delivered to another agent | Refuse: "Your last message went to Steve. Nothing was sent to Luna." |
| D2. Retention against V9 | In memory only: Recently heard and its receipts. Restart, Voice off and Clear end eligibility |
| D3. Age limit | Two minutes from capture |
| D4. Grammar and recognition | Discussed in conversation after the review; the operator chose the tolerant deterministic grammar: "Lets ship A+ tolerant for now and see how it goes". No model step |
| D5. Confirmation | Reuse the pending card; always count down; no new speech |
| D6. What the agent is told | "No note: the words alone": no resend note or marker, so the agent gets the words plus the ordinary spoken notes any spoken message gets. No schema change |
| D7. Failure wording | One notice card per case with a specific sentence, plus a Recently heard rule |
| D8a. Click parity | Voice only; clicks later |
| D8b. Flag | Under the existing `voice` preview, no flag of its own |
| D9. Recognizer coverage | Text-level tests plus resend cases in the native audio playlist |
| After the plan | Create the phased implementation plan, after decision 4 was settled |

Decision 4 in the operator's conversation: a model step was weighed for longer phrasings and noisy
transcripts. It would add two to four seconds, need a decision-model key or Codex sessions, and send
speech without an agent's name to a provider. The tolerant grammar covers mid-phrase fillers,
recognizer spellings, forward and pass, and a short tail at no cost; the heard log will show what it
misses.

Decision 8b in the repository's terms: the feature lands behind a preview flag, `voice`, as AGENTS.md
requires, but it cannot be switched off without switching Voice off.

## Defaults adopted without a question

- The command needs only the `voice` flag. With Voice off nothing changes. With Voice on, the
  recognizer is always active, so the utterances its grammar matches stop routing as they do today:
  "Send that to Luna" no longer reaches a Cindy by sound, no longer opens a push-to-talk "Who is
  this for?" card with the literal words, and no longer sits unrouted. Every other utterance routes
  as today. The two reserved separator words are the only other change.
- Notice wordings (decision 7):
  - `resend-nothing`: "Nothing to resend." followed, when `messageSeen` is false, by the
    `historyStart` reason: "No unsent voice message since Mission Control started", "since Voice was
    turned on" or "since Recently heard was cleared at 14:03". When `messageSeen` is true, the
    message entries were evicted from the 50-entry list, and the second sentence is "No unsent voice
    message in Recently heard".
  - `resend-expired`: "Nothing to resend. Your last unsent message is from 3 minutes ago. Say it
    again." The words stay on the card.
  - `resend-delivered`: "Already delivered. Your last message went to Steve. Nothing was sent to
    Luna."
  - `resend-in-flight`: "Still on its way. Your last message is counting down to Steve. Say
    “cancel” first, then send it again." Held: "is held for Steve behind a question. Cancel it on
    its card first." Open split card: "is waiting for you to choose on its card."
  - `resend-duplicate`: by the mark's state: "Already resent. That message was resent to Luna 20
    seconds ago." (delivered), "That message is being sent to Luna." (pending), or "Your resend is
    waiting for you to choose its recipient on its card." (choosing).
  - `resend-stop`: "Not resent. Your last message was a stop. Say “Luna, stop” to stop Luna."
  - `resend-two-parts`: "Not resent. Your last message had two unsent parts. Say each again."
  - `resend-no-recipient` (push-to-talk only): "Not sent. No agent answers to “Orion”."
- A resend to the original recipient is allowed, which is the relaunch-then-retry case.
- A resend in a separated capture follows the separator rules: "bagel, cancel" after it cancels it.
- The resend card takes one of the 50 card slots; at capacity the capture is refused for retry.
- The command row, source link and notices are listed in Recently heard and the heard log like any
  other entry, with the new rule names.

## Risks

- **Ambient speech in Always-on.** A colleague's "lunch?" after a misheard message becomes the latest
  not-routed entry. The card shows "lunch?" and counts down even with the window Off, and the
  two-minute limit keeps the window small. Push-to-talk has no ambient speech.
- **Relaunch then retry can outlast two minutes.** A slow relaunch makes the second command
  `resend-expired`; the card keeps the words to say again.
- **The tolerant grammar can still miss** fully free phrasing ("can you take what I said and get it
  to Luna"). The heard log records each miss, and the decision 9 measurements show the
  recognizer's spellings, so the grammar can be widened from real data.
- **"we send"** is accepted only as the whole command, so "We send that to Luna every week" is not a
  match (its tail is outside the list).
- **A roster name equal to a verb** ("Send") makes the phrase a message to that agent. Accepted,
  matching the separator word's rule; the auto call-sign dictionary holds no such word.

## Phases

One phase, `phase-1-resend-last-message.md`. `phased-plan.md` records the sizing and why the two
phases first proposed (grammar first, then routing and the card) were combined: the grammar alone
would merge code nothing calls.

## Test plan

- **Corpus**, `test/fixtures/voice-resend-corpus.ts`, labelled `resend:<name>`, `message:<name>`,
  `ask` and `none`, with a development set and a holdout written afterwards:
  - resend: "send that to Luna", "Resend my last message to Release Captain", "Okay, send it to
    Sage please.", "re-send that to Luna", "re send that to Luna", "We send that to Luna",
    "send, uh, that to Luna", "Resend that, um, to Luna.", "forward that to Sage", "pass it along to
    Luna", "send what I just said over to Luna thanks", "Send the last one to Steven" with only
    Steve on the roster (by sound);
  - resend where today routes by sound: "Send that to Luna" with Cindy on the roster;
  - message: "Steve, send that last message to Luna" (to Steve), "Luna, resend the report" (to
    Luna), an agent call-signed "Send";
  - ask: "send that to Steven" with Steve and Stevie on the roster (both sound alike); "send that
    to Bill" with Will (one edit, not a sound-alike);
  - none: "I'll send that to you later", "send that to the build channel" in Always-on, “send that
    to Luna” in quotes, "Tell Luna to send that to Steve", "send that to Luna and tell her to
    hurry", "We send that to Luna every week".
  - Scored with prefix recovery off and on, Always-on and push-to-talk.
- **Unit**, `test/voice-separator.test.ts` gains: "send" and "resend" are refused, and a config
  saved with either before the upgrade reads back as "bagel".
- **Unit**, `test/voice-resend.test.ts`: every step of the evaluation order and every row of the
  words table; the precedence cases, a message sent three minutes ago (`resend-delivered`, never
  `resend-expired`), a stop, an in-flight message and an already resent source each older than two
  minutes, and a split with one part sent and one in flight (`resend-in-flight`); the two-minute
  limit at 119 and 121 seconds; a split with one and two undelivered parts; an entry with no
  `message` passed over whatever its rule; ordering by capture time; words after a near miss; each
  `historyStart` reason with `messageSeen` false, the evicted-list sentence once `messageSeen` is
  true, and the push-to-talk "Not sent" notice resent while its bare-name and ambiguous-pick notices
  are passed over.
- **HTTP**, `test/voice-resend-http.test.ts` with the hello fixture: not running then resend to a
  running agent; idle, busy, hibernated, a pending call-mode ask, not running; the delivered text is
  the words plus the ordinary notes and nothing else; a retried command POST makes one row; a second
  command gets `resend-duplicate`, with the sentence for each mark state; a cancelled resend, a
  recipient card cancelled or replaced without a pick, and a held resend recalled later each free
  the source for the next command; a source evicted from the 50-entry list by later commands
  while its resend is pending still delivers the same words, and a later resend command gets
  `resend-nothing` with the evicted-list sentence; Clear while a resend is pending still delivers it, and Voice off cancels it;
  "cancel" stops the resend card; the window Off still counts down; restart, Voice off and Clear
  give `resend-nothing` with the right sentence; an utterance the grammar does not match routes as
  today.
- **Rendering**: `renderToStaticMarkup` for the resend card, each notice and the Recently heard rows.
- **Playwright**, `e2e/specs/voice-resend.spec.ts`, with `say()` and the fake agents, the `voice`
  flag on through `PUT /api/feature-flags`: say "Steve, check the build" to a stopped resident, then
  "send that to Luna"; the toast reads Resend to Luna with the words and "first for Steve"; after the
  window Luna's conversation has the words, marked Spoken; saying it again shows Already resent;
  "Steve, send that last message to Luna" goes to Steve; with nothing eligible the notice names the
  reason; Recently heard shows the source and command links.
- **Native audio**, decision 9: the corpus's resend and none phrases, spoken by macOS voices into a
  playlist built with the prefix-recovery playlist builder and played through the production
  listener, on a Mac with models installed and skipped without them as today; the measured
  spellings are recorded in `docs/voice.md`.
- The phase runs `npm run typecheck`, `npm run lint`, `npm run konsistent`, its focused tests and
  specs, and `npm run build` with `npm run smoke` where it changes runtime surfaces. CI runs the full
  suites.

## Docs updates

- `docs/voice.md`: a "Resending a lost message" section after Spoken delivery, with the grammar, the
  source table, the notices, the Recently heard rules and the privacy line; the separator word's
  reserved list; the measured recognizer spellings.
- `docs/event-stream.md`: `VoiceCard.resend`, the `resend` and `resend-*` reasons, and the new
  Recently heard entry fields. No new event type, so `useEventStream` is unchanged.
- `docs/plans/voice-addressing-for-agents/plan.md`: a note on V9 that the heard log keeps text on
  disk since schema 116 and that resend reads memory only.

## Verification for this plan

This plan was checked against the code at `355402a6b`; each claim above cites the file and line it
was read from, and the sound-alike examples were computed with `phoneticKey` and `keysSoundAlike`.
The mock-ups were rendered in a browser at 1280 pixels, checked for layout and reviewed with the
operator; they stay in the planning checkout's git-ignored `docs/mockups/`.
