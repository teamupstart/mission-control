# Implementation phases for voice replies in the inbox and spoken answer length

The source of truth is [the root plan](plan.md). Jordan settled D1 to D10 on 2026-12-09, and in this plan's first review (c9a0dbe0, the same day) chose O1 option A (the agent attests `covers: true`, the daemon vetoes), approved revision 1, and asked for a phased implementation plan. This index records how that plan is split into merge units. It changes no decision.

## Findings from the repository

- The managed plan store refuses a new plan in the tracked legacy directory, so the plan has its own directory and extends `docs/plans/session-and-resident-spoken-replies/` without editing it.
- Phase 1's suspected causes are read from `direct-answer-records.ts` and are hypotheses until its measurement step counts them on a read-only database copy.
- No announcement job reports how playback ended today. The outcome hook belongs in Phase 1, so neither later feature owns the other's contract.
- Report reply, follow-up and mute live in `ReportManager`. Reusing its follow-up state machine for Replies means extracting it, which is the riskiest edit in the Replies work. It moves with Reply and follow-up into their own phase.
- The `mark-read` inbox action already declares "{name}, mark read". Reply cards that offer it must make the voice command work in the same phase, or the card lists a dead phrase.
- The supervised macOS listener is the only audio player. The protocol change is additive behind an `audioParts` hello field, so an older listener keeps single-part playback.
- A saved plan cannot drop or rename an earlier revision's Markdown file, so the new phase is numbered 4 and Phase 3 keeps its name.

## Sizing and phase count

Estimate 2,900 to 4,200 gross added or materially changed non-test lines. That assumes the existing scan, speech manager, inbox fold, report card components and voice settings remain the owners. The estimate excludes tests and docs.

| Phase | Estimate | Why it is its own phase |
| --- | --- | --- |
| 1. Confirmation gaps | 350 to 600 | D8 puts it before Replies ship. Its fixes depend on measurement whose results are unknown, and it changes what the existing preview speaks; combined with Phase 2 it would mix an investigation with a 1,200-line feature. |
| 2. Reply filing and the Replies section | 1,200 to 1,600 | The smallest slice that files, shows, plays, clears and expires a Reply. Splitting it further would leave storage without a surface. |
| 3. Spoken answer length | 900 to 1,300, about 200 of them Swift | A separate flag, a listener protocol change and native tests. Combined with Phase 2 it would pass 2,000 lines across two features. |
| 4. Reply and follow-up from a Reply | 450 to 700, about 200 of them moved | Moves the follow-up state machine out of `ReportManager` with the report tests as its guard. Kept apart from Phase 2 so that refactor is reviewed alone. |

Revision 1 had three phases. This audit split its Phase 2 into Phases 2 and 4, because together they came to about 1,700 to 2,200 lines with the report refactor inside. Each phase leaves the repository working with its flags off and on.

## Dependency graph and merge order

Every phase task also waits for this planning session's publication by merge.

- Phase 1: no implementation prerequisite.
- Phase 2: Phase 1.
- Phase 3: Phase 2.
- Phase 4: Phase 2.

Merge order: Phase 1, then Phase 2, then Phases 3 and 4 in either order. Phases 3 and 4 form the only concurrency group. Phase 3 edits `src/shared/voice-replies.ts`, `direct-answer-playback.ts`, `speech.ts`, `voice-direct-answers.ts`, `voice-announcements.ts`, `voice-speech.ts`, the voice routes, the settings panel and the macOS listener. Phase 4 edits `src/server/voice-replies.ts`, `voice-replies-routes.ts`, `reports.ts`, a new `follow-ups.ts`, the Reply card and the voice router's Reply forms. They share only one `addColumn` line each in `src/server/db.ts` and separate sections of `docs/voice.md`. Whichever merges second rebases those lines.

## Cross-phase contracts

| Contract | Owner | Consumers | Must not change |
| --- | --- | --- | --- |
| `OnWrittenFinal(sessionId, requestId, evidence, { recordId, text })`, `final_evidence`, `unstaged-single-input` | Phase 1 | Phase 2 | No second settlement path; no transcript reads outside the scan |
| `AnnouncementJob.settled`, `finished` meaning the last part ended without a stop | Phase 1 | Phases 2 and 3 | Its meaning across parts |
| `ReplyManager`, `voice_replies`, `reply_mutes`, events and snapshot | Phase 2 | Phases 3 and 4 | No writer outside the owner |
| The O1 function and `replyPlaybackVersion` in `src/shared/voice-replies.ts`; the rendered-version report from `admitWrittenAnswer` | Phase 2 | Phase 3 | The O1 meaning and the filing table |
| The `reply` speech purpose and Play route | Phase 2 | Phase 3 (honors the level) | Repeatable, no claim, never clears |
| `src/server/follow-ups.ts` | Phase 4 | reports and Replies | Report follow-up behavior |
| `audioParts`, `part`, `last`, `part-ended` | Phase 3 | the macOS listener | Old listeners get single parts |

## Final verification

There is no integration phase. The only behaviors that cross features, filing after a multi-part outcome and Play at length, belong to Phase 3 and are tested there against Phase 2's merged code. Phase 4's reply flow does not interact with answer length. Each phase runs its focused node:test files with the repository preload, its Playwright specs through fake harnesses and the speech fixture, and the gates in AGENTS.md (typecheck, lint, konsistent, build, smoke), and CI runs the full suites. Every phase states its flag-off, upgrade and restart behavior in its own table, and the root plan's table summarizes them. Implementation pull requests carry their own runtime evidence; this bundle supplies designs and acceptance criteria only.
