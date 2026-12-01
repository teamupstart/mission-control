# Spoken answers and announcements from sessions and residents

“Finch, did CI pass?” can get a spoken answer: “Two checks failed. The details are in the test report.” The written reply stays in the conversation. A typed question ordinarily gets text. To hear it, say or type “answer aloud” as an instruction, or select **Answer aloud** on the outgoing message. That choice applies to this message only.

## What plays on first use

Roll out behind a new, default-off preview that requires Voice addressing and the existing **Speak replies aloud** master switch. Enabling the preview opts into the defaults below for future events. Show the defaults and inbox disclosure beside the controls. Never read a backlog on enable, unmute, reconnect or model installation.

| Independent Voice control | Initial setting | Trigger and example |
| --- | --- | --- |
| Direct answers | On | A qualifying operator message receives its own final answer. “The build passed.” |
| Inbox questions | On | A session or resident files an actionable question or decision form. “I need your choice of release date in the inbox.” |
| Report publication | On | A new report successfully reaches the inbox. “I published ‘Build status’ in your inbox.” |
| Work started | Off | The recipient takes the work sent in this message. “I’m on it.” |
| Completion acknowledgment | Off | The agent delivers its final reply to this request. “My review is ready.” |

Put the five switches in **Settings > Voice > Spoken replies**, with one mute per session and one per resident profile across launches. A source mute wins over explicit requests. Keep delivery, written replies and inbox actions available under every speech opt-out. Preserve the existing global voice selection for routing clarification and samples. Label speaker identity and speech eligibility separately.

## Which requests get an audible answer

Offer **Explicit requests only** and **Addressed spoken messages**. In the latter mode, offer **Questions only** (default) and **Any message that invites a reply**. Changing either preference affects future requests. Turning the direct-answers switch off also silences explicit requests. Display the effective setting and the per-message control’s disabled reason.

- With Questions only, “Did CI pass?” and “Tell me whether CI passed” qualify. “Fix CI”, a quoted question, dictation into an inbox card, a spoken option selection and routing clarification do not. An explicit answer-aloud instruction on a work request can request a spoken result.
- The broader mode also covers “Take a look at CI” when the addressed operator message invites a substantive reply. Typing the same words still requires explicit intent. A mention inside another message, background resident wake, cancelled capture or unattended automation creates no answer intent.
- Resolve the addressed recipient before classifying. For split messages bind each delivered part independently. Match the explicit instruction only in a command position, outside quotations or pasted material. Preserve the original message for the operator. Under ambiguous intent or attribution, leave the written response available and stay quiet.
- Use the structured reply from the responding agent to distinguish information requests from other work within the selected mode. The daemon owns source, recipient, policy and final delivery checks. An agent cannot expand the set of eligible sources or bypass a disabled control.

## Events and speech content

**Work started.** Confirm actual processing for the originating request. Use a mapped runtime turn start or a steer receipt that proves the recipient took that message. If a runtime lacks that signal, accept a session-bound structured start tied to the delivered request. Queue insertion, transport submission, a dashboard “working” indicator and a cancelled send are insufficient. A fast final reply supersedes a start still waiting to play.

**Completion.** The operator selected final reply as the boundary. A final reply can say “I opened the PR. CI is still running.” A blocked reply can identify the blocker. Never turn either into “The work succeeded.” Idle, session exit, task closure, a PR merge, a resident iteration ending, progress updates and unrelated outputs do not independently qualify. A direct answer and completion for the same final reply share one playback opportunity, with the answer preferred. A disabled direct-answer switch must not leak the answer through the completion cue.

**Inbox questions.** Speak once at filing for a blocking or asynchronous question, a new plan decision form, or a revision that asks for a fresh decision. Use a short speech-safe topic with a template. A multi-question form gets one line for the form. Superseded, withdrawn or resolved questions drop from the playback queue. Reminders, focus, snooze and reopening stay quiet.

**Reports.** Enqueue after the initial inbox publication commits. Anchor it to the report chain’s root. If replaced before playback, use the latest eligible title for the pending notice. Updating an announced report, opening it, marking it read or publishing it as a scout creates no further announcement. Drop an already-handled report before playback. Keep author identity available for an eligible pending item even if its session exits.

**Length and privacy.** Generate notices from bounded templates and use a short agent-authored takeaway for answers. All new spoken lines, including inserted titles, may contain at most two sentences and 25 words total. Prefer one sentence. Validate the entire rendered line on the daemon before synthesis. On missing, malformed or over-budget answer text, speak a generic reply-ready cue when eligible and preserve the full reply in text. Do not crop a result mid-claim. For inbox notices allow only a short plain-text topic or title suitable for speech. Use a generic cue if unavailable, overlong or containing code, links, paths, credentials or other visibly sensitive material. **Private inbox announcements** always uses generic wording, even for an ordinary title. Explain that titles and topics may otherwise be audible to people nearby. Never read form choices, free-text answers, report bodies or attachments automatically. Keep speech text and WAV data out of diagnostic logs, replay ledgers and analytics.

## Speaker identity

- Allocate a uniformly random member of M1–M5 or F1–F5 to each ordinary session once. Repeats across sessions are valid. Persist the built-in voice ID against durable session identity. Resume, rename, reconnect, restore and daemon restart preserve it. A distinct new session draws again. Assign legacy sessions once through an atomic create-if-absent operation.
- Put a ten-voice picker in the resident profile editor. Initialize a profile without a choice once with a random built-in voice. Persist explicit selection in the versioned profile and pin it to the launch. A change affects the next launch, including its inbox speech. The current run keeps its voice. Related resident mute is a live preference independent of launch pinning.
- Resolve the assigned built-in ID against the existing Supertonic 3 catalog and eligible local playback target. If unavailable, keep the ID, show the reason and offer the existing model setup path where applicable. Stay silent even if a system voice is available. Future eligible events resume in that voice when ready. Selection alone must never trigger speech. Existing global Automatic, system voice, audition and routing-prompt behavior retain their present semantics.

## How the events reach the player

Operator delivery or inbox publication → daemon correlation and policy checks → existing Voice speech manager → local listener with microphone suppression.

The current router delivers addressed speech with an utterance identity. Pending turns and steer receipts distinguish a queued item from one the agent actually received. Reports commit before broadcasting and retain a replacement chain. Resident launches pin a profile revision. The existing speech manager admits bounded jobs, resolves a target during preparation, verifies it before handoff, and records playback holds for recovery. Its current purposes are routing questions and auditions. Extend those owners for session speech. A dashboard event subscription alone would replay snapshots and could produce one announcement per window.

1. Carry an opaque originating request ID from composer, dispatch or addressed voice delivery through the outbox, recipient and final reply. Retain it on retries and give separate sends distinct IDs even for identical text. Record input channel, explicit intent and resolved recipient. Associate reported outcomes with authenticated session/run and an actually delivered request. An inbox notice uses the canonical item identity, plus originating request when known. An unsolicited report needs no invented message.
2. Give supported harnesses a common structured response contract for request ID, response kind, finality and optional speech-safe takeaway. Stage final wording until the corresponding written final reply is delivered. Handle multiple outstanding requests independently, including steering, cancellation and retry. If a runtime cannot establish ownership or finality, suppress that event. A single “latest message” per session is insufficient.
3. Record a durable, unique logical event at the daemon owner. Key start and final separately by recipient and request. Key questions by actionable filing or renewed decision revision, and reports by publication root. One atomic claim covers both answer and completion. Repeated producer calls must carry the same operation identity so a transport retry cannot create another audible logical item. Independent intentional filings remain distinct.
4. Extend the existing bounded scheduler and target resolver to carry source voice and event identity. Finish the active line, then serve routing prompts and direct answers ahead of pending background notices, in arrival order within a priority. Under capacity pressure discard stale starts and obsolete notices first. Recheck enabled state, mute, privacy, item validity, expiry and voice availability before synthesis and handoff. Rebuild or drop prepared audio when a policy change invalidates its content. Stop remains available during playback.
5. Persist an at-most-once handoff claim before the listener can receive playable output. Retry transient preparation failure only while fresh and provably before handoff, with bounded attempts. After uncertain handoff, stop/recover the existing holder and skip replay. Never reconstruct speech from the dashboard snapshot. Keep consumed IDs through the producer’s replay horizon or use a durable processed watermark. Retain only metadata needed for correlation and deduplication.
6. Manual microphone mute, detected calls, disabling the feature or playback, and source mute stop affected speech and drop pending items. Releasing push-to-talk after a request still permits the response. Use the existing capture pause, holder lease, confirmed stop and delayed-transcript suppression on every playback path. A muted microphone and the temporary capture hold taken for playback are different signals. Do not stop a job because it acquired its own hold.

## Repository integration and alternatives considered

Use the browser-safe Voice contracts in src/shared/voice.ts and src/shared/voice-speech.ts, the catalog in src/shared/voice-models.ts, and the daemon owners in src/server/voice/{router,state,speech}.ts. Coordinate delivery and correlation with src/server/pending-turns.ts, src/shared/message-delivery.ts and each harness adapter. File questions and reports at their existing write owners, including src/server/reviews.ts and src/server/reports.ts. Give additive fields and migrations backward-compatible defaults. Register stable searchable settings keys, validation, access policy and live mutation effects at their owners. Extend VoiceSettingsPanel and ResidentProfileEditor, with accessible labels and scoped updates for multiple windows. Document controls and the privacy preview in the Voice and resident guides.

Recorded events alone reliably identify publication, but cannot explain the meaning of a free-form final reply. Inferring outcomes from transcript text risks attributing a new reply to the wrong pending request. The operator selected recorded events plus a structured agent reply. For wording, extracting an excerpt can read code or omit the conclusion. A second summarizer adds latency and another inference. The selected approach uses templates and the responding agent’s bounded takeaway. The defaults favor direct answers and actionable inbox items. Per-category controls and source mute give control over noise without a per-source matrix.

## Acceptance and verification

| ID | Scenario and required observation |
| --- | --- |
| A1 | With preview off, existing users hear no added audio. On first enable the five controls and both intent selectors match the defaults above. Toggle each independently, persist across restart and observe an update in another window. |
| A2 | Exercise the spoken question, implicit information request, broad instruction, typed question, quoted question, typed and spoken explicit requests and per-message control. Verify eligibility in all modes and after direct answers are disabled. |
| A3 | File blocking and asynchronous questions, a multi-decision form and a revision requiring fresh input. Hear one eligible line each. Dismiss, resolve, supersede, remind or reconnect before playback and verify only still-actionable new filings speak. |
| A4 | Post “Build status” from a session and from a resident. Verify exact title announcement, replace-before-play and replace-after-play behavior, failed publication, read, archive and reconnect. With private mode on, neither audio nor synthesis input contains the title or topic. |
| A5 | Queue, cancel, steer, deliver and retry two identical work messages. Each distinct accepted work request may speak one start. Pending or failed delivery and resident self-wakes stay silent. |
| A6 | Interleave two requests and reverse their final reply order. Check attribution for each, including a blocker and a PR still in CI. When answer and completion are both enabled, hear one response. Idle, unrelated task completion and session exit produce none. |
| A7 | Parameterize over all ten built-in IDs with a controlled random source. Verify one allocation under concurrent access, repeat IDs across sessions, legacy migration, reload, resume, rename, relaunch and restart. Each selected voice reaches synthesis with its exact catalog ID. |
| A8 | Select each built-in in the resident editor. Verify the current launch keeps its pinned voice and the next launch uses the edit. Confirm missing model, missing listener and recovery preserve identity and never substitute a system voice. Existing global samples and routing clarification still use their configured voice. |
| A9 | Exercise one and two sentences at 25 words, 26 words, a third sentence, empty text and unsafe titles. Hear the bounded result or safe fallback. Inspect synthesis inputs and diagnostic sinks for body, URL and secret leakage. |
| A10 | Force concurrent speakers, queue pressure, manual stop, a call starting mid-line, manual mute, preview disable and source mute. Verify a single audible holder, interactive priority, immediate stop of affected audio, dropped pending work and no microphone self-routing. Push-to-talk release alone still permits speech. |
| A11 | Crash before handoff, after handoff and before playback acknowledgment. Repeat producer submissions and reconnect multiple clients. Only a provably unplayed fresh event may retry. Verify text and inbox items survive every audio failure. |
| A12 | Browser tests cover changing settings, source mute, requesting an answer, filing inbox items and editing resident voice through the normal UI. Use fake harnesses and speech fixtures. Exercise supported macOS and Linux listener paths for hold, stop and recovery. |

Implementation verification includes focused node:test coverage with the repository preload, Playwright coverage of every changed UI surface after build, a two-window integration test and listener tests that observe capture pause and resumption. Run the repository typecheck, lint, konsistent, build and smoke gates. This review covers the plan. Runtime acceptance applies to the subsequent implementation.

## Operator decision record

The two interview rounds and subsequent clarification settled all product choices above. The operator chose spoken questions by default with explicit-only available, enabled answers and inbox items by default, five global switches plus source mute, short inbox topics with a private mode, final reply as the completion boundary, recorded events plus structured agent replies, and templated notices with short authored answers. Session assignment stays stable, resident edits take effect at launch, and unavailable voices remain silent. Finish current audio before prioritizing interaction. Prefer a missed notice to a duplicate.

The second round selected actual receipt for work starts, a single spoken response when answer and completion coincide, new items and renewed decisions for inbox triggers, and silence during manual mute or detected calls. The operator then allowed up to **two sentences within the same 25-word total**, superseding the earlier one-sentence limit, and chose **Questions only** as the initial scope with the broader option available. This plan extends existing Voice playback and inbox behavior. It does not replace the historical Voice playback, addressing or inbox plans.

The operator approved the root plan in revision 1 and selected a phased implementation plan with dependency-linked backlog tasks. The complete phased bundle receives its own review.
