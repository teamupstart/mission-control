# Conversation mode in Mission Control

Talk to one running session as if you were on a call. You can put the screen away, interrupt a spoken reply, ask a follow-up and hear the result of work that takes a while. The session keeps its full written transcript.

**Default experience.** Say “talk to Finch” or use the session’s Conversation button. Hear “Finch here. I’m checking the build.” Ask “What failed?” without repeating a name. Say “talk to Luna” to switch, or “end conversation” to hang up. Tapping the active button ends the call too. Other sessions wait silently in the inbox.

**Optional experience.** With contextual routing enabled, hear “Steve has a question” between turns. “What does he need?” can give Steve the floor for one question. “Keep checking the build” stays with Finch. If the intended recipient is unclear, hear “Finch or Steve?” Choosing Finch sends your original message once. Choosing Steve opens his question. Hear it first, then give your answer.

## What Jordan decided

Jordan approved the root plan at revision 1 and selected **Create phased implementation plan**. The follow-up covers dependency-linked implementation tasks after review of the complete bundle.

The December 13, 2026 operator brief and four interview rounds govern this feature. The examples use call signs, never permanent routing keys. The final routing decision below supersedes the earlier unconditional interruption preference.

| Decision | Adopted behavior |
| --- | --- |
| 1.1 · Recipient | While talking to Finch, “Steve, check the build” goes intact to Finch. A name alone in the sentence does not change the target. An explicit switch or the optional question exchange below can change it. |
| 1.2 · Editing | Conversation takes priority even with a focused field. Preserve the draft and restore normal dictation when the conversation ends. |
| 1.3 · Timing | Submit the completed turn immediately, without the ordinary cancellation countdown. |
| 1.4 · Busy work | Steer live where supported. Otherwise queue once and say so. Stopping playback leaves work running. |
| 1.5 · Decisions | Accept ordinary inbox answers after spoken readback and confirmation. Approvals, plans and ambiguous choices remain in the inbox. |
| 1.6 · Other voices | Only new requests for attention may interrupt between turns. **Superseded in part by round 4**. This permission now applies only after opt-in. |
| 1.7 · Silence | Stay connected through idle periods and long jobs until ended or the connection is lost. |
| 1.8 · Missing speech | Ask the same session once for a spoken summary. Announce failure if it still cannot provide one. |
| 2.1 · Natural answer | Recognize a natural reply to the ordinary question just heard. Allow discussion without submitting an answer. |
| 2.2 · Confirmation | A simple “yes” confirms the answer being read back. Silence never submits. |
| 2.3 · Temporary exchange | Offer a temporary exchange with the other session under the round 4 opt-in. |
| 2.4 · Mute or phone call | End the conversation on Voice mute or detection of another call. A new start is required. |
| 2.5 · Listener support | Require reliable speech interruption for Always-on. Explain unavailable support and offer Push-to-talk without changing the saved mode. |
| 2.6 · End of turn | Use about one second of silence, extending to about 2.5 seconds total for an unfinished thought. |
| 2.7 · Joining work | Identify the session and briefly describe current work. Use verified state if details are unavailable. |
| 3.1 · Taking a question | Moved to discussion, then settled by the operator’s opt-in routing proposal and round 4. Infer intent from recent replies without requiring a special acceptance phrase. |
| 3.2 · Return | One question with room for clarification and correction. Announce the return to the original session. |
| 3.3 · Interruption | **An early yes counts** during readback, superseding any requirement to hear the whole line. |
| 4.1 · Candidates | Consider the current session and sessions with announced questions only. An explicit “talk to” can always select another running session. |
| 4.2 · Cost | Routing is off by default. Disclose extra usage and charges before opt-in. Ask the model only on a plausible change of recipient. |
| 4.3 · Uncertainty | Hold the original words and ask who they were for. Resolve the turn once, either as a message to the current session or as a request to hear the guest’s question. Never guess on timeout. |

## From microphone to reply

**Today** the listener sends recognized speech to Voice. A focused editor can claim it before named routing. Ordinary messages may count down before the outbox delivers them. The speech manager plays verified replies while the Mac listener closes capture.

**During a conversation** the listener sends a completed turn to the daemon’s Voice router. Local controls and pending confirmations take precedence. The router either delivers directly, asks the optional decision provider for a recipient, or holds the words for clarification. One session receives the user message through the existing delivery path. Its verified spoken marker goes through the speech manager to the listener. The full answer goes to the transcript. A genuine interruption stops playback locally and starts the next turn.

### One owner across every window

- Add a live, default-off conversation preview alongside Voice and Spoken inbox announcements. Require Voice, the spoken-reply infrastructure, enabled playback, a usable assigned voice and a compatible connected listener. Respect source mute, privacy controls, microphone permissions and call detection. Explain missing prerequisites without silently enabling settings. Conversation requests short answers and work updates regardless of ordinary direct-answer intent or notification preferences. Outside the call those preferences remain unchanged.
- The daemon owns a single transient conversation under Voice state. Use a generation, stable session and work-episode identity, capture owner and current exchange. Resolve call signs using the existing roster. Check reachability with shared capabilities across terminal and SDK sessions, including residents and ensemble members. Offer the button for unnamed sessions. Do not wake a dormant task or launch a replacement. Reject ambiguous or unavailable targets audibly when possible and preserve a valid existing call on a failed switch.
- Put a labelled toggle beside the session’s speaker controls, reachable from Console and Board. Show who has the floor, listening state and an accessible End action. Synchronize the existing Voice snapshot and event stream across windows. A dashboard reconnect reflects current state without replay. Closing a dashboard alone need not break a working desktop listener.
- A successful switch atomically retires prior audio, guidance, partial captures, question state, timers and outstanding model results before admitting new input. End likewise on explicit exit, mute, call detection, disabled prerequisites, lost listener, loss of the target or daemon restart. Require a fresh start. Block speech immediately on loss of eligibility. Use Registry removal for durable session cleanup. Preserve work, accepted messages and open inbox items. Never replay conversation lines as held call audio.

## Deliver speech once

Recognize whole-utterance start, switch and end controls before draft insertion. Suppress live field previews during the call and retract only provisional command text on entry. Keep partial recognition out of drafts, form filling and ordinary name, separator, split and resend rules. Preserve all unrelated voice behavior outside the call. A capture has one owner from onset through final delivery, even across a switch.

Route ordinary speech as the operator’s verbatim message, with the usual identity, attribution, ordering, receipt and transcript protections. On busy sessions, use a capability-checked steering attempt tied to that same delivery. Today `expeditePendingTurn` in `src/server/db.ts` excludes spoken rows. Add a narrowly scoped conversation path without unlocking manual expedite for ordinary speech. Queue on known refusal or unavailable steering. Reconcile an indeterminate result before retrying. Never both steer and enqueue a second message. Say when queued, blocked or failed. Preserve existing attention gates and pending tool receipts.

## What the session says

Give the running session temporary, clearly scoped guidance on activation and on relevant deliveries. Include it through the harness’s supported live context or a separate control instruction when needed. For an already busy session without live injection, speak verified current state immediately and attach the guidance at its next safe input. End the scope on switch or exit, withdraw pending instructions and explicitly revoke where needed. Historical transcript text may remain. Never edit repository instructions or the operator’s saved prompts. The daemon also checks the active generation before accepting speech.

> Assume the listener cannot see the screen. Answer aloud in one to three short sentences. Give the actual result and ask one question at a time. Summarize code, paths, diffs, logs and lists in plain language. Offer detail on request. Never refer the listener to the screen or transcript. Put only the words meant to be heard in one `<spoken>…</spoken>` block. Keep writing the full answer normally.

Use the configured operator name occasionally when available. Omit the name when absent. The name setting and speaker overlay belong to separate work.

- **Session speech.** Accept one complete, bounded, plain-text block per authenticated assistant reply or update. Bind it to the live session, request or work generation and event. Reject malformed, duplicated, nested, quoted, code, tool, user, stale and unsafe content. Preserve the full written response. Never synthesize the unmarked remainder. Use existing `spoken_reply` verification, native parent or receipt matching and speech claims for finals. Add an attributed live update path for interim speech, which ordinary direct-answer verification currently excludes. Do not scrape terminal pixels.
- **Timing.** Speak on work start, blocker or input request and completion. Use normalized Registry work transitions and inbox events to trigger or corroborate cues. Have the agent report material milestones in its own words, at most once every three minutes per active work episode. Skip duplicate, stale and generic “still working” updates. Start, blocker and final are independent of the progress limit. Coalesce repeated events and suppress overlapping generic announcements, direct replies and completion acknowledgments. Preserve ordinary inbox filing and never claim interrupted speech was fully heard.
- **Recovery.** For a verified final with absent or invalid speech, issue one correlated summary-only request, without repeating work or recursively triggering retries. Cancel on supersession. If unavailable, rejected, timed out or invalid again, say “I couldn’t get a spoken answer.” Never retry a user-interrupted line. System cues such as connection, queue status, readback and failure use bounded trusted wording. They cannot read arbitrary assistant prose.

## Hearing the next turn

**Push-to-talk.** Reuse the press-to-stop handshake, capture grant, decoding drain and release boundary. The current microphone opens after playback stops. Measure first-word retention after the stop handshake. Do not add silence checks or recipient calls just because a key is down.

**Always-on.** The Mac listener closes capture in `Listener.swift` while playback is busy. Existing onset reports and a fixed silence setting cannot by themselves distinguish an interruption from speaker echo. Add a negotiated listener capability for simultaneous local speech detection and playback. Use playback reference or platform echo cancellation, near-end speech detection and a short in-memory lead-in. Stop the remaining audio locally on confirmed human speech, report the stop and preserve the beginning of the new utterance. Bind the overlap to the current player, job, grant and generation. Keep the existing rejection of unrelated playback-time audio. Reject echo, noise, coughs and music. No cloud round trip may be needed to stop speech.

At about one second of silence, finalize clear endings. For uncertain fragments use a fast, bounded complete-or-continue check through the configured decision chain. Resume on new speech and invalidate the old result. End by about 2.5 seconds of continuous silence, including provider time, even if the check fails. Use local timing when providers are disabled or unavailable. Keep normal Voice delay and Push-to-talk settings intact. Explain separately that this check can share partial text and consume usage even with optional recipient routing off.

## Answering an ordinary question

The attention inbox remains the owner. Speak one eligible question with enough context to answer it, including choices in short groups on request. Identify the source and any ensemble member context. Bind a natural option or short free-text answer to the exact question just heard. Let “let’s discuss” and corrections keep it open. Ask again on ambiguity. Never treat general speech as authorization for a plan, approval, manual-only prompt, pane dialog or unrelated question. Explain any required manual action aloud.

Read back the proposed answer and ask for confirmation. The ordinary Voice timer can submit automatically today. This path must wait for an explicit yes, including one that interrupts playback **after readback has begun**. Bind the onset to the current proposal. A correction invalidates the previous yes window and starts a new readback. No, silence, expiry, question revision, manual resolution, loss of ownership or switch cannot submit. Revalidate and resolve exactly once through the existing question owner. Keep controls in the attention inbox.

## Optional routing between sessions

**Off** means no guest alerts, no recipient inference and no transfer of conversation context for routing. Keep ordinary inbox items available. **On** permits only fresh, allowed requests for attention between turns. Routine updates from other sessions stay silent. Do not interrupt a question awaiting an answer, readback, clarification, active capture or another guest exchange. Respect source mute and private announcement policy.

1. Offer a separate searchable Voice setting, proposed key `voice.conversationRouting`, default false. Explain the selected provider, possible fallback, shared text, added latency and potential API charges or subscription usage before enabling. Only the operator can enable it. A key, preview rollout, restore or session action cannot grant consent. Turning it off cancels pending routing, closes any guest exchange and restores the original target without submitting.
2. Keep the current session and a bounded set of actually announced, still-open ordinary questions in memory. When a recent alert, reference or answer makes a change plausible, send only the necessary recent spoken context, current words and allowed candidates to the configured provider. No continuous stream, raw audio, full transcripts or arbitrary fleet search. Resolve unambiguous local controls and bound confirmations locally. “Yes” to a readback cannot be reassigned.
3. Accept only a validated, confident choice from that set. Recheck target and question identity before handing over. A timeout, refusal, invalid candidate or uncertain result holds one utterance in memory. Ask “Finch or Steve?” Resolve a clear spoken selection locally. For the current session, deliver the original words once. For a guest, consume the turn only to open the question. Discard on cancellation, expiry or invalidation and say why when possible. Never send a late result.
4. Introduce the guest by name and play the question. Whether routing was inferred or clarified, only a fresh answer begun after the guest’s question finishes playing can stage a proposal. Neither the held words nor the recipient choice can stage an answer, trigger readback or confirm it. Read back the fresh answer and require a separate explicit “yes” once readback starts. Confine the exchange to the question, clarification, readback and correction. Pause the original speaker without stopping its work. No nested guests or unrelated task dispatch. After submission, dismissal, expiry or guest loss, announce the return and surface any still-relevant blocker or result from the original session. An explicit switch replaces the conversation instead of returning.

## Reuse and evidence

The related managed **Voice-filled forms** plan, revision 4, describes decision APIs before signed-in runners. Its full provider chain is ahead of this checkout. Reuse the shared implementation if it lands first. Otherwise extend the existing Voice decision owner for bounded choices. Respect Automatic, named provider and Off settings, existing key custody and enabled runner capabilities. Do not create a second credential store, enable disabled models or require the forms UI.

At checkout `bc3177da4`, `src/server/voice/decide.ts` selects a configured OpenAI Decisions or Jev adapter and can fall back to the existing routing job. Valid uncertainty ends the lookup. The current two-second API and five-second overall limits are too loose for turn detection. Apply separate short deadlines, cancel stale work and measure actual performance. The earlier synthetic test in `docs/voice-spike-findings.md` recorded a 3.16-second Luna runner median. Haiku routing is disabled after its deadline miss. That test did not establish contextual accuracy or direct API speed.

Use `src/server/voice/state.ts`, `router.ts`, `questions.ts`, `direct-answer-records.ts` and `speech.ts` as the existing owners. Extend shared Voice schemas and settings registration, validate through the same dashboard and session policy, and keep temporary state out of persisted settings. Preserve the existing spoken delivery ledger and outbox on upgrade. Bound and clear transient text. Keep provider secrets and dialogue out of diagnostics. Use existing privacy and heard-log controls.

## What must pass before release

| Check | Required evidence |
| --- | --- |
| Call lifecycle | Fake terminal and SDK sessions, two windows and both layouts demonstrate start by name and button, busy introduction, atomic switch, mute, detected call, restart, disconnect, flag removal and no stale audio or guidance. |
| Delivery | Focused draft stays unchanged. No countdown, duplicate steer, fallback resend or lost receipt. Explicit controls work. Ordinary Voice behavior returns on exit. |
| Speech | Verified markers, malformed and injected text, duplicate events, summary retry limit, three-minute progress clock, work boundaries and a long-running guest interruption all produce the expected audio sequence and complete transcript. |
| Questions | Natural answers, early yes, corrections, dismissal, stale questions, concurrent dashboard resolution, protected prompts and silence exercise exactly-once resolution or no submission. |
| Routing | Prove zero recipient calls while off or without plausible change. Use mocked providers for opt-in, context bounds, confidence, timeouts, clarification, stale replies, single guest and return. Measure calls per turn, latency and wrong deliveries on held-out conversations before enabling automatic handoff. |
| Audio | Test real speaker and headset paths on each supported listener with playback echo, ordinary speech, soft starts, coughs, music and noise. Record onset-to-stop latency, first-word retention, missed and false interruptions and one-second versus extended endings. Reject unsupported configurations. Fakes cannot establish acoustic performance. |
| Regression | Add focused Node and native tests, built-dashboard Playwright specs for every visible change, and runtime checks with fake agents and providers. Verify build, smoke, typecheck, lint, Konsistent and docs. Update Voice, feature flag, settings and privacy guidance with the behavior that ships. |

For the preview, aim for a local stop within 250 ms of sustained speech onset at the 95th percentile. Require zero self-triggered turns, false stops in the agreed negative recordings and wrong-recipient sends in the held-out test set. Report sample sizes and device conditions. These are proposed release checks, not measured results.

Ship as a preview. Keep human hardware trials and provider qualification separate from automated tests. Missing measurements stay explicit. There is no new name setting, speaker overlay, general multi-agent conference, automatic approval or persistent open microphone session in this work.
