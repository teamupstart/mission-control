# Phase 1: resend the last unsent voice message

Part of `docs/plans/voice-resend-last-message/phased-plan.md`. Source plan: `plan.md` beside this
file (managed plan `f5ca56e3-b227-4894-85f6-5e9860bb2788`). This is the only phase. It owns every
requirement of the source plan, R1 to R12, and every adopted decision.

## 1. Outcome

While Voice is on, the operator says "send that to Luna" (or any phrase in the tolerant grammar) and
the words of the last voice message nobody received go to Luna through the ordinary spoken path,
after a confirmation card that always counts down. Every refusal says why. Recently heard links the
source and the resend. Nothing is added to disk and nothing tells the agent the words were resent.

## 2. Entry criteria

The planning pull request that adds `docs/plans/voice-resend-last-message/` has merged. No other
phase or task is a prerequisite.

## 3. Scope and non-goals

In scope: the grammar, the source picker, the router wiring, the resend card and notices in the
existing card component, Recently heard labels and links, the reserved separator words, the corpus,
unit, HTTP, rendering and Playwright tests, resend cases measured through the native listener, and
the docs.

Not in scope (adopted decisions): a click path such as Send to... (D8a), any note or marker for the
agent and any schema change (D6), a feature flag of its own (D8b), a model step (D4), reading the
heard log as a source (D2), resending a delivered message (D1b), more than one recipient, a command
with no recipient, and any listener, shell or Linux change.

## 4. Repository findings and inherited contracts

Read at `355402a6b`. Line numbers drift; find the code by name.

- **Routing order.** `routeUtterance` calls `routeOpening`, which checks a bare "cancel"
  (`src/shared/voice-routing.ts:349`), then spoken picks (`:350-360`), then the opening name
  (`:362-404`). The exact and phonetic name matching, `preferRunning` and the possessive rule live
  inside `routeOpening` (`:362-397`). `messageAfterAddress` (`:268-301`) splits an address from its
  message. `VOICE_PREFIX_FILLERS` and `VOICE_PREFIX_OPENERS` are at `:496-503`; `RELAY_WORDS`
  includes "send" (`:506-509`).
- **Today's handling of the phrase**, which this phase changes: prefix recovery guards a name after
  the relay word "send"; a push-to-talk hold with prefix recovery offers "Who is this for?" with the
  literal words (`src/server/voice/router.ts:1002-1026`); and because `phoneticKey` gives `SNT` for
  send, Cindy and Sandy, "Send that to Luna" is addressed to a Cindy on the roster by sound.
- **The router.** `route` records the `HeardEntry` (`router.ts:922-927`), lets `routeInbox` and
  `routeQuestion` claim it (both return false for a decision that is neither `addressed`, nor
  `needs-model`, nor a "reply" or "no" phrase: `:1031-1035`, `:1203-1208`), then handles each kind
  (`:934-980`). `openCard` (`:1528-1562`) registers a card in `pendingVoiceActions`, and
  `releasePending` (`:1569-1591`) sends at once when the Cancel window is Off. `pick`
  (`:1659-1743`) rewrites a picked card's reason to `picked` or `split`. `settleUnsent`
  (`:1625-1657`) and `publishDelivery` (`:1762-1778`) write the entry's outcome. `syncQueuedTurns`
  restores held outbox turns as cards with reason `outbox` (`:1884-1924`). `RecentlyHeard` keeps 50
  entries and 50 receipts in memory (`:89`, `:112-168`); `clearHistory` leaves open cards
  (`:690-693`); `clearActionsAndHistory` runs on Voice off and `reset` on shutdown (`:1939-1976`).
- **The heard log** writes a fixed set of columns (`changing()`, `src/server/voice/heard-log.ts`),
  so new optional `HeardEntry` fields never reach disk unless that list changes. It must not.
- **Delivery.** The deliverer (`src/server/routes.ts:9819-9845`) handles not running, hibernated
  resume, stop and `submitSpoken` (`src/server/pending-turns.ts:458-460`), whose turn id is
  `voice:<id>`; `createPendingTurn` reuses a replayed row and `spoken_outbox_ids` refuses a reused id
  after delivery (`src/server/db.ts:17538-17554`). Notes are composed at the first claim
  (`pending-turns.ts:1102-1105`).
- **Cards.** `VoiceCard` and `HeardEntry` are in `voice-routing.ts:29-74`. `VoiceCardView`
  (`src/web/components/VoiceCardView.tsx`) draws a detail-only notice for reasons in
  `DETAIL_REASONS` (`:43`), the pending title `To <name>` and the pill line, the unsure body and the
  receipts. The toast, pill and popover all render `VoiceCardView`.
- **Recently heard.** `RecentlyHeard.tsx` maps rules to labels (`:17-25`) and draws table and compact
  rows in `HeardRow` (`:31-70`).
- **Separator.** `VOICE_SEPARATOR_RESERVED` (`src/shared/voice-separator.ts:14`); an invalid saved
  separator reads back as the default through `.catch` (`src/shared/voice.ts:159`).
- **Fixtures.** `say(daemon, text)` (`e2e/fixtures/voice.ts:243`), `runningAgent`
  (`e2e/fixtures/voice-cards.ts:31`), a stopped resident created through
  `POST /api/residents/profiles` as in `e2e/specs/voice-outcome-cards.spec.ts:190`. The native
  audio path is `nativeListener`, `heard` and `prefixPlaylist` in
  `e2e/specs/voice-prefix-recovery.spec.ts:205`, `:34` and `e2e/fixtures/voice-prefix-fixtures.ts:68`,
  skipped without `MISSION_LONG_VOICE_MODELS` on macOS (`:262-265`).

## 5. Implementation steps

1. **Shared name matcher.** Lift the exact-then-phonetic matching out of `routeOpening` into an
   exported helper in `voice-routing.ts` that, given one or two heard words and the roster, returns
   the candidates and whether the match was exact or by sound, with `preferRunning` and the
   possessive rule as today. `routeOpening` calls it, with no change in behaviour; the existing
   routing and prefix-recovery tests prove that.
2. **Grammar.** In a new browser-safe `src/shared/voice-resend.ts`, `recognizeResend(text, roster)`
   returns null or `{ recipient: { kind: "one", target } | { kind: "ask", candidates } | { kind:
   "none", heard } }`. It accepts a whole utterance of, in order: up to two openers or fillers; a
   verb (send, resend, re-send, re send, we send, forward, pass); an object (that, it, this, that
   message, that last message, the last message, my last message, my message, the last one, my last
   one, what I just said, what I said); an optional particle (over, on, along, across); "to"; one
   recipient of one or two words; an optional tail of up to three words from please, instead, now,
   again, too, as well, for me, thanks, thank you; and sentence punctuation. Fillers may stand between
   any two parts; commas and sentence marks between words are ignored. It returns null when the
   first word is exactly a roster name, when the utterance is quoted (the cancel rule's wrapper
   handling), or when any word after the recipient is outside the tail list. The recipient is `one`
   for a single exact or sound-alike match, `ask` for several or for a one-edit near miss to exactly
   one name, and `none` otherwise. Export the word lists as constants.
3. **The decision.** Add `{ kind: "resend"; recipient: ... }` to the `Decision` union. `routeOpening`
   calls `recognizeResend` right after the bare "cancel" check and returns its decision when it
   matches. Prefix recovery and the push-to-talk picker are never reached for a match.
4. **Source picker.** In `voice-resend.ts`, `resendSource(entries, commandTime, historyStart)` walks
   the Recently heard entries captured at or before the command, newest first, and takes the first
   entry that carries `message`. That field is the only test: no rule names are listed, so an entry
   without it (any command or notice, including ones added later) is passed over. It then applies
   the source plan's evaluation order exactly, stopping at the first rule: no message entry
   (`resend-nothing`), a stop (`resend-stop`), a part on its way or an open split-or-mention card
   (`resend-in-flight`), a `resentBy` mark (`resend-duplicate`), every part sent
   (`resend-delivered`), two undelivered parts (`resend-two-parts`), older than
   `VOICE_RESEND_MAX_AGE_MS = 120_000` from `HeardEntry.time` (`resend-expired`), and otherwise the
   one undelivered part's words. The refusal carries what its sentence needs: the first recipient
   and its state, the age, the mark's state and recipient, or the `historyStart` reason.
5. **Entry fields.** Add optional, memory-only fields to `HeardEntry`: `message { parts: { words,
   recipient, recipientKey?, outcome? }[], stop?: true }`, `resentBy { id, recipient: string | null,
   state: "choosing" | "pending" | "delivered" }`, `resendOf { id, heardAt, words }`. `RecentlyHeard`
   keeps `historyStart { at, reason: "daemon-start" | "voice-off" | "cleared", messageSeen }`:
   reset with `messageSeen` false when it is constructed, by `clear` (Clear in Recently heard) and by
   `clearActionsAndHistory` (Voice off), and `messageSeen` set true by the first entry recorded with
   `message` after that. Only message entries and stops get `message`; the router sets it where it
   decides: no-name (the whole text), near-miss (the text after the first word, through
   `messageAfterAddress`), an unaddressed-hold card, or its "Not sent" notice for no recipient
   running or the cards full (the whole text; the bare-name and ambiguous-pick notices get none),
   an unsure or
   suggest card (the message it holds), an addressed message or stop, a split or mention once
   resolved, and a pick. `publishDelivery` and `settleUnsent` update each part's outcome. Leave
   `changing()` in the heard log untouched.
6. **Router handling.** In `route`, a `resend` decision: record the entry with rule `resend` and the
   recipient as its matched name; run `resendSource`. On a refusal publish a `cancelled` card with
   reason `resend-<case>` and the sentence from the source plan's defaults as `detail`, and set the
   entry's rule to the same reason. For `none`: in a push-to-talk hold (`localHold`) the
   `resend-no-recipient` notice; otherwise rule `resend-no-recipient`, outcome `ignored`, no card.
   For `ask`: an unsure card with reason `resend-recipient`, `pickTargets` and the card's `resend`
   field, and the source's `resentBy` is `{ recipient: null, state: "choosing" }`. For `one`: a
   pending card with reason `resend`, one part (target and words) and `resend { sourceId, heardAt,
   firstRecipient?, firstOutcome }`, and the source's `resentBy` is `{ recipient, state: "pending" }`.
   Either way, set the command entry's `resendOf` and cancel an open source unsure card, with the
   detail `Resent to <name>` for the countdown card or "Resending: choose the recipient on the new
   card" for the recipient card. The card takes a slot like any card; at capacity return false as
   today and change nothing.
7. **Countdown.** `releasePending` gives a `resend` card the configured window, or 4 seconds when the
   window is Off, and never sends it at once. Separated captures keep their held-send ordering.
8. **Pick.** When `pick` opens the pending card from a `resend-recipient` card, keep reason `resend`
   and the `resend` field, and move the source's `resentBy` from choosing to pending with the picked
   recipient.
9. **Marks.** On every outcome change of a resend card or of its recipient card, not only the first
   settlement: queued, held or sent sets the source's `resentBy.state` to delivered; cancelled,
   failed or not running deletes `resentBy`. That covers a recipient card cancelled, replaced by a
   newer unsure card or cleared by Voice off without a pick, a countdown cancelled, a delivery that
   fails, and a queued or held resend recalled or failed later (`settleSpoken` reaches
   `publishDelivery`). Hook it where the router already writes outcomes (`settleUnsent`,
   `publishDelivery`). Look the source up by id; a source the list has evicted needs nothing.
   `resendSource` refuses a marked source as `resend-duplicate`. A held resend restored by
   `syncQueuedTurns` after a restart stays an ordinary held card; its source is gone with memory.
10. **Separator.** Add `send` and `resend` to `VOICE_SEPARATOR_RESERVED`, and the refusal text in
    Voice settings follows the list.
11. **Card view.** `VoiceCard` gains the optional `resend` field. In `VoiceCardView`: the pending
    title reads `Resend to <name>` and, under the words, the provenance line ("Heard 40 s ago · first
    for Steve, who isn't running" or "Heard 25 s ago · not routed"); the pill line and its accessible
    name read `Resend to <name>: <words>`; the unsure card adds "Resending your last message" above
    the words; settled receipts add a "resent" tag; every `resend-*` reason is in `DETAIL_REASONS`
    and `resend-expired` keeps the words under its sentence. The card mock-up the operator reviewed
    is drawn in the source plan's rendering and kept locally, not committed.
12. **Recently heard.** Labels: `resend` "resend command", and one per `resend-*` rule ("nothing to
    resend", "too old to resend", "already delivered", "still on its way", "already resent", "a stop
    is not resent", "two unsent parts", "no such recipient"). `HeardRow` shows
    `Resends “<words>”, heard <age> ago` under a command and `Resent to <name> <age> ago` under a source, in the table
    and the compact rows. Rows gain no actions. `GET /api/voice/heard` returns the new fields.
13. **Docs.** `docs/voice.md`: a "Resending a lost message" section after Spoken delivery (grammar,
    source table, notices, Recently heard rules, privacy line), the separator's reserved words in
    the Listening section, and the measured recognizer spellings (step 7 of the tests).
    `docs/event-stream.md`: `VoiceCard.resend`, the new reasons and entry fields.
    `docs/plans/voice-addressing-for-agents/plan.md`: a note on V9 that the heard log keeps text on
    disk since schema 116 and that resend reads memory only.

## 6. Data, API and compatibility

- No migration, no new table or column, no new event type, no new setting. `useEventStream` needs
  no change: `voice_card` already replaces a card by id.
- `VoiceCard.resend` and the three `HeardEntry` fields are optional additions; a dashboard that
  ignores them draws a resend card as an ordinary `To <name>` card.
- The heard log stores the command and notice rows like any entry, under new rule names, through
  its existing columns.
- A separator saved as "send" or "resend" before this change reads back as "bagel".
- With Voice off nothing changes. With Voice on, an utterance the grammar matches stops routing as it
  does today: it no longer reaches a sound-alike such as Cindy, no longer opens a push-to-talk "Who
  is this for?" card with its literal words, and no longer sits unrouted. Every other utterance
  routes as today; the routing and prefix-recovery suites prove it.

## 7. Tests and verification

1. `test/fixtures/voice-resend-corpus.ts`: the labelled cases listed in the source plan's test plan
   (`resend:<name>`, `message:<name>`, `ask`, `none`), a development set and a holdout written
   afterwards with other wording and names.
2. `test/voice-resend.test.ts`: the corpus through `routeUtterance` with prefix recovery off and on,
   Always-on and push-to-talk; every step of the evaluation order and every row of the words table
   through `resendSource`, including the precedence cases (a message sent three minutes ago gives
   `resend-delivered`, never `resend-expired`; a stop, an in-flight message and a marked source older
   than two minutes keep their own rule; a split with one part sent and one in flight is
   `resend-in-flight`); the limit at 119 and 121 seconds; a split with one and with two undelivered
   parts; an entry without `message` passed over whatever its rule; ordering by capture time;
   near-miss words; each `historyStart` reason with `messageSeen` false, and the evicted-list
   sentence once `messageSeen` is true; the push-to-talk "Not sent" notice resent and the bare-name
   and ambiguous-pick notices passed over.
3. `test/voice-routing.test.ts`: a bare "cancel" still wins; an exact first-word name wins over the
   phrase; the Cindy case now resends. The existing cases pass unchanged.
4. `test/voice-separator.test.ts`: "send" and "resend" are refused, and a config saved with either
   reads back as "bagel".
5. `test/voice-resend-http.test.ts` with the hello fixture: the HTTP cases in the source plan's test
   plan, including idle, busy, hibernated, a pending call-mode ask and not running; the delivered
   text is the words plus the ordinary notes and nothing else; a retried command POST makes one
   outbox row; `resend-duplicate` with each mark state's sentence; a cancelled countdown, a
   recipient card cancelled or replaced without a pick, and a held resend recalled later each free
   the source for the next command; a source evicted by later commands while its resend is
   pending still delivers the same words, and the next command gets `resend-nothing` with the
   evicted-list sentence;
   Clear while pending still delivers and Voice off cancels; "cancel" stops the resend card; the
   window Off still counts down 4 seconds; restart, Voice off and Clear each give `resend-nothing`
   with their sentence.
6. `test/voice-card-view.test.ts` and a Recently heard rendering test: the resend card, its pill,
   the unsure line, the receipt tag, each notice, the command and source rows.
7. Native audio: a second test in `e2e/specs/voice-resend.spec.ts`, skipped like the prefix-recovery
   native test, speaks the corpus's resend and none cases with two macOS voices through
   `prefixPlaylist` and the production listener (move `nativeListener` and `heard` into a fixture if
   both specs need them), and writes how each phrase was transcribed and routed to the artifacts
   directory. Record the spellings and the hit rate in `docs/voice.md`.
8. `e2e/specs/voice-resend.spec.ts`, Voice on through `PUT /api/feature-flags`, fake agents: say
   "Steve, check the build" to a stopped resident, then "send that to Luna"; the toast reads Resend
   to Luna with the words and "first for Steve"; after the window Luna's conversation has exactly
   the words, marked Spoken; saying it again shows Already resent; "Steve, send that last message to
   Luna" goes to Steve; with nothing eligible the notice names the reason; Recently heard shows both
   links. Assert the text a person reads; no test ids.
9. Run, from the repository root:
   - `node --test --import ./test/setup-state.mjs --import tsx test/voice-resend.test.ts test/voice-routing.test.ts test/voice-prefix-recovery.test.ts test/voice-separator.test.ts test/voice-resend-http.test.ts test/voice-utterances-http.test.ts test/voice-card-view.test.ts test/voice-heard-log.test.ts`
   - `npm run typecheck`, `npm run lint`, `npm run konsistent`
   - `npm run build`, `npm run smoke`
   - `npm run test:e2e -- e2e/specs/voice-resend.spec.ts e2e/specs/voice-confirmation-card.spec.ts e2e/specs/voice-recently-heard.spec.ts e2e/specs/voice-separator.spec.ts`
   CI runs the full suites.

## 8. Merge and exit criteria

- "send that to Luna" after an undelivered message delivers exactly that message's words to Luna
  after a countdown, and a second command does not send again.
- Every step of the source plan's evaluation order and every row of its words table produce the
  refusal or the words the plan names, with its card and Recently heard rule, and a source is freed
  on every transition of its resend into cancelled, failed or not running.
- Utterances outside the grammar route as before; the routing, prefix-recovery, separator and
  heard-log tests pass unchanged apart from the cases this phase adds.
- No schema, event or setting was added, and the heard log's columns are unchanged.
- The docs above describe what shipped, including the measured recognizer spellings or, when no Mac
  with models was available, a statement that the measurement is still to be run.

## 9. Downstream handoff

Later work may rely on `recognizeResend`, `resendSource`, the `resend` decision kind, the `resend`
card reason and field, the `resend-*` rule names and the `HeardEntry` fields. A future click path
(D8a deferred) should call `resendSource` for one chosen entry and open the same card. A future
model step for the grammar (D4 deferred) should run only after `recognizeResend` returns null. Do not
rename the rules or reasons: the heard log stores them.

## 10. Cross-phase audit record

- Single phase: there is no other phase to reconcile with. The source plan's two proposed phases were
  combined; `phased-plan.md` records why.
- The source plan's revision 3 replaced its "Proposed phases" section with a pointer to the index,
  and its mock-up links with local paths, since the repository's standing instruction keeps HTML out
  of Git.
- Planning pull request, GitHub Inspector round 1 (revision 4): step 4 no longer lists command
  rules (the presence of `message` is the only test) and applies the source plan's evaluation order
  with age last; step 5 adds `historyStart` for the `resend-nothing` sentences and the `choosing`
  mark state; step 6 marks the source for the recipient card and no longer needs a recipient name
  to close the source card; step 9 frees the source on every later transition into cancelled,
  failed or not running. Tests 2 and 5 cover each.
- Planning pull request, CodeRabbit (revision 6): step 5's `historyStart` gains `messageSeen`, so
  `resend-nothing` can tell a list that never held a message from one whose messages were evicted;
  step 5 names which push-to-talk notice carries `message`, matching the source plan's words table.
  Test 2 covers both.
