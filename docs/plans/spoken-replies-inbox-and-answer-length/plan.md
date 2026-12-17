# Voice replies in the inbox, and spoken answer length

This plan adds two default-off features to spoken replies. **Replies** files the written reply to a voice request into a new inbox section when the reply was not fully spoken. **Spoken answer length** lets an agent answer aloud at Brief, Detailed or Extended length. It extends the legacy plan in [`docs/plans/session-and-resident-spoken-replies/`](../session-and-resident-spoken-replies/plan.md), which stays unchanged and whose three phases have shipped. The managed plan store refuses to save into that tracked directory, so this plan has its own directory and builds on the legacy plan's contracts: the final slot per recipient and request, the speech manager as the only path to a listener, and the claim recorded before handoff. Where this plan changes a legacy statement, it says so, and only while its own flag is on.

Source: the scout report "Voice replies: decided design for inbox Replies and spoken answer length" (scout archive, 2026-12-09, checkout 565e7d137). It revises "Voice replies: why 'My reply is ready' leaves the reply only in the conversation". Jordan made every product decision below across three review forms on 2026-12-09. The plan treats them as settled. The one question they left open, O1, was answered in this plan's first review the same day.

## Problem

No code files a reply to a voice request in the inbox. Only the agent's own `post_report` call reaches it, and #1756 removed the "post a report" request from spoken messages. "My reply is ready." (`DIRECT_ANSWER_FALLBACK` in `src/shared/voice-direct-answers.ts`) is the completion acknowledgment. It is also what `directAnswerLine` speaks when the takeaway is missing, expired (120 s in `src/server/voice/direct-answer-records.ts`), or rejected by the plain-text filter (`speechSafeTopic` rejects `#`, an em dash, `/`, `%` and the ellipsis character). The cue promises a reply the operator then has to find in a conversation.

Live data over 14 days (read-only aggregates in the scout report): 84 of 107 confirmed voice replies had no report from that session. Separately, 22 voice and 31 typed requests were staged (the agent called `spoken_reply`) but never confirmed, so they could not speak at all.

## Decisions (settled 2026-12-09)

| ID | Decision |
| --- | --- |
| D1 | **Who files.** The daemon files at the existing confirmation point: `scanWrittenReplies` calling `admitWrittenAnswer` (`src/server/index.ts`). The scan callback also carries the confirmed final's text. Inbox writes go through one write owner. A report the agent posts for the same request replaces the Reply. |
| D2 | **When it files.** Only when the reply was not fully spoken. That is the default of a setting. Not fully spoken includes a generic cue, a filtered or expired takeaway, Stop or barge-in, mute, a call, playback off, a missing voice and a restart mid-line. |
| D3 | **Which requests.** A setting. Default: spoken requests only (`voice`), changed on 2026-12-14 at Jordan's request from spoken requests plus typed requests that got a spoken cue. Both wider scopes stay available. |
| D4 | **Placement.** A new Replies section with Play, Reply (through the agent's outbox, like report replies), Mark read (button, or "{name}, mark read"), and Start a follow-up task when the agent has ended. Each agent's Replies can be muted. Report mutes never hide Replies. |
| D5 | **What clears a Reply.** Mark read, a sent reply, or a dispatched follow-up task. Playback does not. A reply removes the row at once. The agent's next answer is a fresh row if it files. |
| D6 | **Storage and expiry.** Store a copy of the written reply and the agent's spoken version. Hard-delete both at a cap counted from filing, handled or not: a setting, default 7 days. Replies open and play after the session exits. Audio is never stored. Full-database recovery points keep deleted rows until they rotate. |
| D7 | **Unstaged agent** (never called `spoken_reply`). File its final only when its turn held just this request. |
| D8 | **Phase 1, before Replies ship.** Find and fix why staged replies are never confirmed. |
| D9 | **Spoken answer length.** Brief (today: two sentences, 25 words), Detailed (up to five sentences), Extended (about eight to ten sentences). "In detail" in command position overrides the level for one message. The agent writes a version meant for listening. The daemon normalizes symbols, then runs the existing sensitive checks. Over budget falls back to the brief takeaway, then the generic cue; never crop. Detailed and Extended work completions say what was done, blockers included, and never claim success they did not have. Push-to-talk stops the answer (barge-in). Synthesize sentence by sentence under one event key, one handoff claim and one capture hold, because the 5 s synthesis deadline (`src/server/voice/synthesizer.ts`) cannot fit 40 to 70 s of audio. |
| D10 | **Rollout.** Separate default-off flags for filing and for length. No interim wording fix. Follow-ups without the agent's name are a later phase, outside this plan. |

### O1 (decided 2026-12-09): when is a reply "fully spoken"?

A spoken version can play to the end and still leave out links, code or tables that the written reply holds. D2 needed a rule for "complete". Jordan chose **option A: the agent attests, the daemon vetoes.**

- `spoken_reply` takes an optional `covers: true` when the agent's spoken version carries the whole reply. Without it the reply files.
- `covers` describes the longest spoken version the agent supplied. If the daemon spoke a shorter fallback instead (the brief takeaway in place of a rejected spoken answer, or the generic cue), the reply is not complete.
- The daemon vetoes `covers: true` when the written final holds a link (with or without a scheme), a path, inline code, a fenced block, a Markdown table or an image. One browser-safe function decides this from the written text alone, so a restart decides the same way.
- A reply that was not played to the end is never complete.

Not chosen: B (the agent's attestation alone) and C (a daemon rule with no agent field). Every rule below that says "complete" means option A.

## What the operator gets

**Replies.** "Finch, fix CI." Finch works, then writes its final. If the line Mission Control speaks is the generic cue, it says "My reply is in your inbox." and a row appears under **Replies** with Finch's name, the age and the written reply. **Play** speaks the stored spoken version in Finch's voice. **Reply** sends a message through Finch's outbox and removes the row. **Mark read** removes it. After Finch's session ends, **Start a follow-up task** takes its place. The row and its stored text are deleted seven days after filing.

**Length.** With **Spoken answer length** set to Detailed, "Finch, why did CI fail?" gets up to five sentences written for listening. "Finch, in detail: what did you change?" gets the Detailed answer for that message even when the setting is Brief. Pressing push-to-talk during the answer stops it, and the reply files because it was not fully spoken.

## Flags and settings

| Item | Id or key | Default | Notes |
| --- | --- | --- | --- |
| Filing flag | `voice-inbox-replies`, "Voice replies in the inbox" | off (preview) | Effective only while `voice` and `voice-spoken-replies` are on. |
| Length flag | `voice-answer-length`, "Spoken answer length" | off (preview) | Same requirement. Independent of the filing flag. |
| When to file | `voice.spokenReplies.replyFiling`: `unspoken` or `always` | `unspoken` | D2. `always` files every in-scope reply. |
| Which requests | `voice.spokenReplies.replyScope`: `voice`, `voice-and-cued` or `all` | `voice` | D3. |
| Keep replies for | `voice.spokenReplies.replyRetentionDays`: whole days, 1 to 30 | 7 | D6. Counted from filing. |
| Answer length | `voice.spokenReplies.answerLength`: `brief`, `detailed` or `extended` | `brief` | D9. |
| Replies mute | per speaker source key, `reply_mutes` table | none | D4. Separate from report mutes and speaker mutes. |

Both flags are ordinary previews (`stage: "preview"`, not `optIn`), so Enable all and Alpha updates turn them on. The four settings are declared in `src/server/session-settings-specialized.ts` beside the existing `spokenReplies` fields, each available only while its flag is on. `replyFiling`, `replyScope` and `replyRetentionDays` decide what operator reply text is stored and for how long, so their writes are protected: `mission_settings` can find and get them, and only the dashboard sets them. The reason is recorded at the declaration, following the [setting onboarding contract](../../../CONTRIBUTING.md#onboard-a-setting).

## Design

### Confirmation (Phase 1)

`scanWrittenReplies` runs every second over rows in `operator_request_deliveries` for live sessions. It settles a final only when `staged_at` is set, and it stops watching an unstaged row once its user record is bound. Phase 1 measures why 53 staged rows never settled, using a metadata-only reason code the scan records, then fixes each defect it finds with a regression fixture. It also adds the D7 fallback: an unstaged row whose native turn held only this request (a `turn:` or `entry:` cursor) stays watched until that turn ends, and its final settles with the new evidence kind `unstaged-single-input`. A shared or steered turn never settles this way. The `onFinal` callback gains the confirmed final: its record id and its text with any receipt line removed.

Phase 1 also gives every announcement job a settled outcome. `AnnouncementJob` in `src/server/voice/speech.ts` gains `settled(outcome)`, called once per admitted job with `finished`, `stopped`, `failed`, `timed-out` or `dropped`. `finished` means the listener reported the line ended without a stop. Phase 2 reads it to decide D2. Phase 3 keeps it true across a multi-part job.

### Filing flow (Phase 2)

```mermaid
flowchart LR
  S[spoken_reply staged] --> C[final confirmed by scan]
  C --> Q{in scope?}
  Q -- no --> X[nothing filed]
  Q -- yes --> R{report bound to this request?}
  R -- yes --> X
  R -- no --> J{final-slot line queued?}
  J -- no --> F[file Reply now]
  J -- yes --> O[wait for settled outcome]
  O -- finished and complete --> X
  O -- anything else --> F
  F --> I[Replies section]
  I --> H[handled: read, reply, follow-up]
  F --> D[hard delete at cap]
  H --> D
```

1. **Staging.** While the filing flag is on, `stageWrittenReply` also stores the agent's spoken versions (the brief takeaway and, under Phase 3, the longer spoken answer) in a `voice_replies` row in state `staged`. The in-memory takeaway that speech uses is unchanged.
2. **Confirmation.** `admitWrittenAnswer` receives the final's text. The Reply owner computes scope and checks for a bound report. If no final-slot line will be queued, because the request is not eligible, playback is off, Voice is muted, a call is active, the source is muted, the voice is missing or the line is stale, it files at once.
3. **Outcome.** When a final-slot line is queued, the row moves to `awaiting-outcome` with a deadline of 2 minutes (`ANNOUNCEMENT_FRESH_MS`) plus the playback margin. `settled(finished)` with a complete reply and `replyFiling = unspoken` deletes the row: nothing is filed. Any other outcome, a refused admission (the key already claimed, a full queue) or the deadline passing files it. After a restart, every `awaiting-outcome` row files, because a line cut off mid-play was not fully spoken.
4. **Location in the line.** With the filing flag on, the generic cue says where the reply is: "My reply is in your inbox." when it will file and the speaker's Replies are not muted, otherwise "My reply is in the conversation." A takeaway that is not complete under O1 keeps its words, and the manager appends "More is in your inbox." after the budget check, as it does for the call sign. With the filing flag off, every line is unchanged.

| Request outcome (filing flag on, in scope) | Filed? |
| --- | --- |
| Takeaway or spoken answer played to the end, complete under O1 | No (`unspoken`); yes (`always`) |
| Same, not complete under O1 | Yes |
| Generic cue, filtered, expired or over-budget takeaway | Yes |
| Stop, barge-in, routing question cut-in, mute, call, source mute or setting change mid-line | Yes |
| Playback off, Voice muted, missing voice, no listener, stale line, refused admission | Yes |
| Daemon restart while awaiting the outcome | Yes, at startup |
| Agent posted a report bound to this request | No; the report stands in |
| Request cancelled, foreign, from a resident self-wake, or never confirmed | No |

**Scope (D3).** `voice` covers requests delivered by voice. `voice-and-cued` adds typed requests whose start or final line was handed to a listener: the `voice_announcements` row for its `start:` or `final:` key has a handoff time. `all` covers every delivered operator request with a confirmed final, including a dispatch's first prompt. A reply sent from a Replies row (Phase 4) inherits the scope of the Reply it answers, so the agent's answer to an inbox reply can file under the default scope.

**Report replacement (D1).** When a session posts a report, `ReportManager` asks the Reply owner whether the caller has exactly one delivered operator request whose final is not yet confirmed. If so, the report records that `request_id` (new nullable column). At filing, a bound report means the request is not filed. A Reply already filed when the report binds is marked handled by `report` and leaves the inbox. With no single open request, nothing binds and both stand.

### The Replies section (Phases 2 and 4)

A new fold kind, `voice_replies`, drawn as **Replies** directly before **Reports** in `INBOX_SECTION_ORDER` (`src/shared/inbox/fold.ts`). One row per agent, agents in the order of their oldest Reply, each Reply collapsed to its first line; opening one shows the written reply rendered like a report body and its controls. Replies count toward the neutral **to read** figure and never toward **need you**. Under the inbox categories preview they are their own category, `replies`. Replies raise no notification: the spoken line already named the inbox. Phase 2 delivers the section with Play, Mark read and mute; Phase 4 adds Reply and Start a follow-up task.

| Control | Behavior |
| --- | --- |
| **Play** | Speaks the stored spoken version in the voice recorded on the Reply, through the speech manager with a new `reply` purpose: interactive priority, repeatable, no announcement claim. Playback master, Voice mute, call, the speaker's mute and voice availability apply, and a disabled Play says why. Stop works. Play never clears the Reply. A Reply with no stored spoken version has Play disabled: "No spoken version was written." |
| **Reply** | Same target rule as reports (`replyTarget` in `src/shared/reports.ts`). Delivered through the session outbox as an operator message that names and restates the Reply, then the operator's words. The outbox accepting it marks the Reply handled at once. |
| **Start a follow-up task** | Offered when a standard session has ended and a repository was recorded, with the report follow-up rules: words required, created once, dispatched, **Retry** on a failed dispatch, a resident is told to relaunch. A dispatched follow-up marks the Reply handled. |
| **Mark read** | Button, or "{name}, mark read" with the same target resolution as reports: the open card first, else that agent's only unread item, else a notice asking to open the intended one. |
| **Mute {name}'s Replies** | Hides that agent's Replies from the section and the figure without marking them read. Filing continues. **Unmute** lives in **Settings > Voice > Spoken replies**. |

### Storage, retention and privacy (Phase 2)

One owner, `src/server/voice-replies.ts` (`ReplyManager`), is the only writer of `voice_replies` and `reply_mutes` and the only publisher of the new `voice_reply_upsert` and `voice_reply_remove` events and the snapshot's `voiceReplies` field. A row is keyed by the request id, which is unique in `operator_request_deliveries`, and records the session, caller identity and speaker source key. Like a report, it copies the author name, task, repository, resident profile and voice id at filing, so it opens and plays after the session exits. It stores the written final (at most 64 KiB; a longer final keeps its first 64 KiB and says the rest is in the conversation), the brief takeaway, the long spoken answer and its level, `covers`, state, and the staging, filing and handled times.

| Content | Stored | Passes through | Never reaches |
| --- | --- | --- | --- |
| Written reply | `voice_replies`, until the cap | the inbox snapshot and events, the outbox reply restatement | logs, telemetry, `voice_announcements`, the heard log |
| Spoken version | `voice_replies`, until the cap | synthesis on a final line or Play | logs, telemetry, `voice_announcements` |
| Audio | nowhere | the listener | disk, logs |

The sweep runs at daemon start, every hour, and right after a retention write. It hard-deletes every row whose filing time (or staging time, for a row never filed) plus the current retention is past. Lowering the setting deletes at the next sweep. Raising it extends the rows still present and never brings deleted text back. The sweep runs whether or not the flag is on, so turning the feature off never stretches retention. Deleted text can remain in full-database recovery points (`src/server/database-backups/`) until they rotate, and in SQLite free pages until they are reused; the docs say both. `operator_request_deliveries`, which holds no reply text, keeps its current retention.

Under the filing flag this supersedes two legacy statements: takeaways are no longer memory-only, and spoken words are stored, in `voice_replies` only.

### Spoken answer length (Phase 3)

| Level | Budget | Notes |
| --- | --- | --- |
| Brief (default) | 2 sentences, 25 words | Today's `SPOKEN_LINE_LIMITS`. |
| Detailed | up to 5 sentences, 90 words | The scout's proposed word cap. |
| Extended | 8 to 10 sentences, 160 words | Proposed; about 60 to 70 s of audio (inferred, not measured). |

- **The text.** The request line asks for the brief takeaway, as now, and at Detailed or Extended also for `spokenAnswer`: written for listening, with no links, paths or code, and numbers said as words. For work it asks the agent to say what it did and what is blocked, and never to say something succeeded unless it did. The daemon never writes outcome words of its own.
- **"In detail".** In command position, outside quotes and pasted text (the `commandText` rule of `explicitAnswerCommand`), it raises that message to Detailed, or keeps Extended when that is the setting. It never shortens an answer, and it does not by itself make a typed message eligible for speech.
- **Checks.** The daemon normalizes symbols (table in Phase 3), counts sentences with an abbreviation-aware counter, then runs `speechSafeTopic` on each sentence. A spoken answer over its budget or failing a check falls back to the brief takeaway, then to the generic cue. Nothing is cropped. Normalization and the new counter apply only while the length flag is on, so Brief lines are unchanged with it off.
- **Work completions.** At Detailed or Extended, with both Direct answers and Completion acknowledgment on, a work final speaks the agent's spoken answer. With Direct answers off it stays the generic cue, so no content leaks through the completion slot.

### Multi-part playback (Phase 3)

```mermaid
sequenceDiagram
  participant D as Daemon speech manager
  participant L as macOS listener
  D->>D: claim final key, synthesize part 1
  D->>L: speak id, part 1, durationMs (hold recorded, capture paused)
  L->>D: GET audio part 1, then started
  D->>D: synthesize part 2 while part 1 plays
  L->>D: part-ended 1
  D->>L: speak id, part 2, last
  L->>D: GET audio part 2, then ended finished
  D->>D: release hold, settled finished
```

One job keeps one event key, one handoff claim and one capture hold across all its parts. Part 1 is synthesized within the existing preparation deadline. Each later part is synthesized while the previous one plays, under its own 5 s synthesis deadline. If a later part fails or is late, the job ends after the last good part with outcome `stopped`. A listener advertises `audioParts: true` in its hello (`SpeechHelloSchema`). One that does not receives single-part jobs only, and a long answer falls back to the brief takeaway for it. The supervised macOS listener is the only player that advertises audio today; any other listener gets the fallback until it advertises parts.

Push-to-talk pressed during a final-slot answer, or during Play, stops it at once while the length flag is on. A routing question arriving mid-answer waits for the current part, then the answer ends: its capture hold cannot be shared with a question that needs the microphone. Stop, Voice mute, a call, source mute and turning a setting off end the remaining parts. Each of these is not fully spoken. After a crash, the existing hold recovery stops the listener and nothing replays.

## Flag-off, upgrade and restart

| | Phase 1 | Phases 2 and 4 (`voice-inbox-replies`) | Phase 3 (`voice-answer-length`) |
| --- | --- | --- | --- |
| Off behavior | No new flag. A fixed confirmation now lets a reply speak its eligible line under `voice-spoken-replies`, which is the intended fix. Unstaged single-input finals settle as metadata; nothing reads them until Phase 2. With `voice-spoken-replies` off nothing is spoken, as before. | No staging storage, no filing, no location words, no section, routes answer 404. Existing rows stay hidden and are deleted at their cap. | No new request-line wording, no normalization, Brief budget and counter, single-part jobs, push-to-talk behavior unchanged. |
| Upgrade | Additive columns on `operator_request_deliveries` (`settle_blocker`, `settle_blocker_at`, `final_evidence`). Old rows read as no blocker. Pending legacy rows are classified on their next scan. | New tables `voice_replies`, `reply_mutes`; nullable `reports.request_id` (Phase 2) and `voice_replies.reply_request_id` (Phase 4). A downgraded daemon ignores them and pauses the sweep; the next upgraded start deletes overdue rows first. | Old request lines still parse. New nullable `answer_level` on `operator_request_deliveries`; rows without it are Brief. The listener hello field is optional; an old listener gets single parts. |
| Restart | Scans resume from `scan_offset`; reason codes persist. | Rows awaiting an outcome file at startup. Staged, filed and handled rows keep their times; the startup sweep runs first. A follow-up task recorded on a Reply is found again by id. | A crash mid-answer recovers the hold without replay; if filing is on the reply files. |

## Acceptance

| ID | Layer | Scenario and observation |
| --- | --- | --- |
| C1 | node:test | Each settle-blocker reason has a fixture that produces exactly that code, and none stores content. |
| C2 | Playwright + node:test | The dominant unconfirmed cause reproduces through a fake harness (the final line never queues), then confirms after the fix; each other fixed cause has a regression fixture. |
| C3 | node:test | Unstaged single-input turn settles as `unstaged-single-input` with its text; shared, steered and cancelled turns do not; a restart mid-turn resumes. |
| C4 | node:test | Every terminal path calls `settled` once with the right outcome, including refusal, stop before handoff, listener stop and finish. |
| R1 | Playwright | Replies on, Brief. "Finch, fix CI" to a fake session: the cue names the inbox and one Replies row shows the written text. Mark read removes it in two windows. |
| R2 | Playwright | A complete takeaway plays in full and files nothing; stopped mid-line it files. |
| R3 | Playwright | Reply from the row reaches the outbox naming the Reply, the row leaves, and the agent's next answer arrives as a fresh row. |
| R4 | Playwright | After the session exits, the row opens and Play speaks the stored version in that agent's voice. |
| R5 | node:test | Expiry hard-deletes text and spoken version at the cap from filing, handled or not. Lowering deletes at the next sweep. Restart keeps timers. Flag off still sweeps. |
| R6 | node:test | One row per request across retries, steers and restarts. A bound report replaces it. Foreign or cancelled requests file nothing. |
| R7 | node:test | Unstaged single-input finals file; shared or steered turns do not. |
| R8 | node:test | Report mutes never hide Replies; the Replies mute does. Each scope value admits exactly its requests. |
| R9 | node:test | Restart while awaiting an outcome files at startup; flag off files nothing and shows nothing. |
| L1 | node:test | Budgets at each level: at the limit, one sentence over, one word over. "e.g." and "v2.3" count correctly. Normalized symbols pass; links, paths and credentials fall back. |
| L2 | node:test | Multi-part: part 1 within the deadline; a failure mid-answer stops after the last good part; no replay after a crash; barge-in, Stop, mute and call end the rest. |
| L3 | Playwright | Length setting in two windows, its disabled reason when Direct answers is off, Detailed and Extended parts through the fake speaker, a Brief request playing one part. |
| L4 | Listener tests | The macOS listener keeps one capture hold across a multi-part job, reports each part, and releases on stop. An old-protocol fixture gets single parts. |

## Phases

| Phase | Delivers | Flag | Depends on |
| --- | --- | --- | --- |
| [1. Confirmation gaps](phase-1-confirmation-gaps.md) | Reason codes, fixes, unstaged single-input fallback, final text in the callback, settled outcomes | none | this plan's publication |
| [2. Reply filing and the Replies section](phase-2-inbox-replies.md) | Settings, storage and sweep, filing, location words, report replacement, Replies section with Play, Mark read (button and voice) and mute | `voice-inbox-replies` | Phase 1 |
| [3. Spoken answer length](phase-3-spoken-answer-length.md) | Length setting, "in detail", spoken answers, normalization, multi-part playback and listener protocol, barge-in, Play at length | `voice-answer-length` | Phase 2 |
| [4. Reply and follow-up from a Reply](phase-4-reply-actions.md) | Reply through the outbox, scope inheritance, Start a follow-up task with the follow-up state machine shared with reports, their voice forms | `voice-inbox-replies` | Phase 2 |

Phase 3 needs only Phase 1's contracts at runtime, and its flag works with filing on or off. It follows Phase 2 because both change the final-slot admission in `direct-answer-playback.ts`, `AnnouncementJob`, the `spoken_reply` schema and request line, and the Spoken replies settings group, and because Play at length extends Phase 2's Play. Phases 3 and 4 touch disjoint owners and may run at the same time; [the phase index](phased-plan.md) records the sizing, graph and merge order. The approved revision 1 had three phases; the phased-plan audit split its Phase 2, moving Reply and follow-up into Phase 4, to keep each pull request reviewable. Every phase carries its own Playwright specs, node:test coverage including restart and expiry, docs, and the repository gates in AGENTS.md. Follow-ups without the agent's name are a later voice plan.

## Alternatives considered

- **Ask the agent to publish every reply** (not chosen): depends on compliance, costs tokens, reverses #1756 and keeps two copies of every reply.
- **Pass the full reply through `spoken_reply`** (not chosen): the agent writes every answer twice.
- **Read the transcript when the row is shown** (dropped): rows break when a transcript moves, Codex and Pi lookups are fragile, and expiry still needs a stored row.
- **Extend the reports table** (not chosen): reports are never deleted, their mutes must not hide Replies, and their title and body model does not fit a reply. A separate owner keeps both lifecycles simple.
- **Stream one long WAV** (not chosen): the listener plays whole buffers, and one synthesis call cannot meet the deadline for a long answer.

## Decision record

Jordan settled D1 to D10 in three review forms on 2026-12-09 ("inbox routing and spoken answer length"; "storage, retention and unconfirmed replies"; "when a reply leaves the inbox and when it is deleted"). In this plan's first review on 2026-12-09 (review c9a0dbe0), Jordan chose O1 option A, approved revision 1, and selected the phased implementation follow-up. The phased-plan audit that followed split revision 1's Phase 2 into Phases 2 and 4, with no change to any decision. That review also listed the choices made while drafting, and none was changed: "in detail" raises a message to Detailed and never shortens it; Replies raise no notification and count toward **to read**; retention is whole days from 1 to 30, and the filing, scope and retention settings are protected; an incomplete takeaway gets "More is in your inbox."; both flags are ordinary previews; a routing question mid-answer ends the answer and the reply files. The legacy plan's decisions stand. This plan supersedes, under its own flags only, the legacy statements that takeaways stay in memory and that spoken words are never stored.
