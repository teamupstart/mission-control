# Voice-filled forms

Say “Dispatch fix the login bug in Mission Control, kind bugfix, label it auth”. Dispatch opens on the first word. After a short pause the repository, description, kind and labels appear in the ordinary draft. Change the repository by hand, say “also cover expired links”, then say “send it” on its own. The primary action runs once, with the correction and the last phrase included.

**Scope** · One opt-in capability in teamupstart/mission-control. Release behind a new, default-off `voice-form-fill` preview requiring Voice. Declare `optIn: true`. Only an explicit per-flag choice enables it, even with Enable all or Alpha updates on. Roll out Dispatch first, then Inbox, then Settings and finally Achievements. Preserve the existing behavior of every unregistered or disabled surface.

## What Jordan chose

These decisions from both interview rounds refine the December 13 brief. They supersede the example wherever it differs.

| Decision | Adopted behavior |
| --- | --- |
| Activation | Match a leading keyword outside an editor in Always-on or push-to-talk. Inside a message box “Dispatch fix login” stays text. Keep the existing standalone Inbox shortcut and focus commands. |
| Dispatch fields | Fill the primary repository, task description, task kind and labels for a single task. Keep additional repositories and advanced controls manual. |
| Dispatch action | Use the current primary action, normally Dispatch now or Schedule after dependencies. Only the exact available “Add to backlog” command chooses backlog. |
| Submit grammar | Only a standalone command bypasses the countdown. Embedded words such as “fix the submit button” are content. |
| Inbox target | Use the already focused eligible form or the sole eligible form. With several and no deliberate focus, wait for a selection. |
| Approvals | Apply the same inferred-intent countdown to every eligible form, including one containing a permission or final approval. Preserve existing authorization requirements. |
| Provider capability | Choose the first provider that can produce the whole patch. A pause needing prose goes to a subscription runner. |
| API fallback | Only Automatic may try both configured decision APIs. A named selection stays exclusive among APIs. Off skips both. |
| Other panels | Open Achievements by voice after Settings navigation. |
| Existing draft | Resume and visibly identify the existing Dispatch draft. Keep filled values unless the speaker clearly changes them. |
| Labels | Accept explicitly spoken labels, including new ones. Never invent labels from the description. |
| Pending send | Finish the last phrase and submit once. Stop or a new edit invalidates that send. A failed or unresolved change leaves the form open. |
| Standing approval | A separate explicit spoken command may check “Approve all future bundles for this task”. The existing manual checkbox remains available. |

Jordan approved the exact root plan in revision 1 and selected “Create phased implementation plan”. This authorizes a dependency-linked breakdown and scheduling after review of the complete bundle and verification of the pushed files.

## One owner for each utterance

Today the listener feeds dictation, Inbox commands and session addressing. With the preview on, the daemon first resolves who owns the speech. A registered keyword opens the target in one foreground dashboard and starts a form session immediately. The dashboard provides its draft and choices. On each pause the daemon asks one capable provider for changes and returns a validated patch to that dashboard. Only the form’s existing action can submit.

- Use the authenticated listener, custom-word corrections, capture grant, revision, onset and fresh window focus reports. Match normalized whole words locally. Protect named messages, practice, focused editors and existing commands. An uncertain owner cannot start a fill. Consume the keyword once and keep all following words, including those spoken before the form is ready.
- Claim a capture before ordinary routing. Reserve its previews and final together so nothing is typed, addressed or answered twice. The form keeps follow-up speech through its own autofocus. A changed recognition that retracts the keyword invalidates speculative work without replaying it elsewhere.
- Derive a pause from actual speech activity, targeting 750 ms within 0.5 to 1 second. Flush remaining words on a final or key-up. Reconcile cumulative previews and revised finals by capture and sequence. Repeated samples, music, silence and filler cannot create a turn or send. Do not infer silence from slow decoding.
- Keep pause detection independent of transcript visibility, truncation and the normal end-of-speech setting. Extend the listener contract with optional activity and pause signals where needed, including pauses during a held push-to-talk capture. Preserve grant checks and release semantics. A held capture may preview changes but cannot commit an action until the release is authorized. Older listeners can use final-only turns. Indicate that limitation while connected.

## One contract for every form

Register a stable form ID, unique keywords, field definitions, live snapshot reader, validated edit handler, current actions and close behavior. A navigation target has no submit action. The dashboard owns the actual draft. The daemon owns a bounded, ephemeral session keyed to the window, target instance and generation. A second window cannot claim its results.

| Input or result | Contract |
| --- | --- |
| Fields | Stable field names, required state, and text, enum or multi-select types. Supply current IDs and readable labels for every fixed choice on every request. Dispatch labels use its existing free-entry parser. |
| Turn | Send only new words since the last accepted turn, plus current eligible values and edit versions. Supply the schema initially and whenever it changes. Treat field text and option labels as data. |
| Response | Strictly validate `set` for changed fields only, `unsure` for unresolved field names and `submitIntent` with boolean `wants` and finite confidence from 0 to 1. Reject unknown keys, conflicting changes, invalid types and choices outside the live list. |
| Uncertainty | Leave an empty field empty. Preserve an earlier value, mark the ambiguity in text and highlight the field. Clear the warning on resolution. Never silently choose a default to resolve doubt. |
| Overlap | A newer pause supersedes the older result, including its intent. Carry forward all unacknowledged words once. Compare live field versions before applying. Keep newer manual edits, apply independent valid changes and re-evaluate dependent choices. |

Serialize provider turns within a form and coalesce queued work. Discard or rebuild any context contaminated by a superseded turn. Recheck the draft after native validation and dependent effects settle. Close, target replacement, loss of ownership, disconnect, mute or flag removal disarms submission and releases resources. Preserve ordinary drafts on interruption. Never resume a countdown on reconnect.

## When a form can submit

A click follows the existing button. For voice, bind a single-use action to the visible form, draft version and current enabled control. Recheck required fields, unresolved changes, target, authorization and availability at execution. Prevent duplicate submissions across speech, clicks, retries and delayed responses. Keep errors visible and require fresh intent after failure.

- **Immediate.** Recognize “send it”, “submit” and the form’s exact available submit label locally on a complete standalone command. Normalize punctuation and case. Preserve meaningful action labels and share aliases across forms. Opening “Dispatch” cannot submit. Negations, quotations and dictated examples never count. If a turn is outstanding, drain it before committing the same action once.
- **Inferred.** Start a visible, accessible two-second countdown only for affirmative, confident intent on a ready draft. Use a proposed threshold of 0.98 confidence, matching the existing decision floor, and verify false sends against fixtures. Name the action and target. A lower score leaves the form open.
- **Stop.** Locally recognize stop intent such as “cancel”, “stop”, “wait”, “hold on”, “don’t send” and “do not submit”. During a countdown or queued send, disarm it immediately and keep the draft. Idle “cancel” closes the form using its normal close path. Only stop intent cancels by speech. Noise and “um” do nothing.
- **Correct.** Before inferred submission, require positive confirmation that all speech starts before the deadline have reached the daemon, then resolve each one. Always-on and daemon-directed holds need a new acknowledgement alongside the direct-hold check. Without proof, keep the draft open for explicit submission. Unrelated sound does not reset the deadline. A model correction restarts two full seconds on the corrected valid draft. A manual change invalidates the prior action. Missing proof of ownership, incomplete recognition or an unresolved correction blocks delivery. Never send a half-applied change.

## Which provider sees the words

Start one isolated conversation for the open form while the operator is talking. Prepare the eligible runner without sending draft content before the first pause. Keep context across turns, including across a change of provider. Show a small tag with the actual model behind the last accepted patch.

1. **Decision APIs.** Reuse Voice settings and key custody. The provider called “Jevis” in the brief is Jev here. Under Automatic, prefer saved OpenAI Decisions, saved Jev, then their environment keys in that order, once per provider. Respect named and Off choices. Both adapters answer fixed questions. Batch only turns fully representable as choices, including uncertainty and submit intent. When coverage is unclear, use a runner capable of prose.
2. **Subscriptions.** Use existing signed-in runners in order, Claude Haiku, small Codex and Gemini Flash. Resolve available models through the catalog and harness gates. Require no new key or paid API opt-in. Keep tools disabled. Qualify each subscription transport through its production adapter against a fake endpoint before enabling it. Use schema-constrained output where supported and strictly validate every result before it reaches a draft.
3. **Failure.** Track health per provider and credential identity. Quota or rate limit waits until reset, or 15 minutes if unknown. Authentication failure waits for sign-in or credential change. Success restores health. Bound calls and skip unavailable, timed-out or malformed responses. Valid uncertainty is an answer. On fallback seed the replacement with the full form transcript to date, current values and options. If none succeeds, keep the editable draft and offer manual completion.

Use a dedicated form conversation interface on the existing runners. Retain native session handles where supported and the same logical session with explicit context replay for stateless transports. Never borrow another form’s thread or a Persona correction session. Keep context in memory with explicit limits. At a limit, stop filling visibly instead of silently dropping history. Exclude secrets, attachments, unrelated Inbox items and settings values. Explain provider disclosure in the preview. Keep raw content out of logs, telemetry, global snapshots and new durable storage.

## Where each surface connects

- **Dispatch.** Use the single-agent draft owner in `src/web/components/DispatchModal.tsx` and validation in `src/web/lib/task-draft.ts`. Map “ship type” to Kind and “description” to intent. Match only current repository choices. Show changed fields even in a collapsed section. Preserve attachment and dependency state. Never switch to an Ensemble, overwrite an edit of a backlog task or silently change the action.
- **Inbox.** Use `AttentionInbox`, `ReviewModal` and `review-drafts.ts` for request input, plan decisions, free text, Other, radio and multi-select. Preserve existing fixed choice shortcuts, per-card voice settings, manual corrections and option order. Distinguish deliberate focus from automatic first-row selection. Pin the pending review through submission and never carry speech to the next row. Preserve the existing human-only eligibility checks and five-second plan submit token. Issue it only when ready to send.
- **Standing approval.** Only the standalone visible checkbox wording may turn it on by voice. Show the changed checkbox and announce its effect. This command cannot select the current approval or submit. Exclude the checkbox from model output. The existing resolver grants standing approval only alongside approval of the current eligible bundle. A dismissal or request for revision grants nothing.
- **Settings.** Open Settings immediately and match the spoken destination against visible `settingsControls` by stable ID, label and category. Use `openSettingsAnchor` to reveal the control. Show choices on ambiguity. Never read out or change values.
- **Achievements.** Use the existing page route only when `achievementsShown` allows it. The bare keyword needs no model. Leave all other panels unregistered.

## Engineering checks and rollout

The checkout at `bc3177da4` has three important constraints. `VoiceStateStore.reportTranscript` gates display updates on the overlay preference. `VoiceRouter` already handles dictation and Inbox routing. `LlmRunner.runInThread` is currently unavailable. Extend these owners and the existing decision adapters. Keep global router preferences, review authority and ordinary background jobs unchanged. No new database table is required.

- Use shared strict schemas, authenticated routes and targeted events with exhaustive handling. Gate every entry and in-flight effect live. Verify the shipped Settings row and live opt-in changes in a second window without reloading. Document the new preview, provider behavior, spoken commands, model tag and fallback in the product guides.
- Exercise fake clocks, corrected transcripts, noisy countdowns, simultaneous windows, changing options, delayed results, auth recovery, malformed output and every fallback. Verify each target with focused Playwright specs against the built dashboard and fake providers. Check accessible feedback, keyboard parity, narrow layout and disabled-state behavior. Test listener changes on supported capture paths and verify no model calls for local commands.
- Ship each increment with focused tests, typecheck, lint, Konsistent, build and smoke where applicable. Leave full suites to CI. Require proof that a single command causes exactly one intended action and no unintended message, approval or setting change.

Conversation mode, speaker overlay, user naming, one-time announcements and broader form coverage remain separate work.
