# Resend a lost voice message: phased implementation

Source: `docs/plans/voice-resend-last-message/plan.md` (managed plan
`f5ca56e3-b227-4894-85f6-5e9860bb2788`). Its adopted decisions are requirements here. This task
writes the plan and schedules the phase. It ships no product code.

## Decisions incorporated

From the operator's review `bd66fba6` of 2026-12-07 and the conversation that followed it:

| Decision | Adopted |
| --- | --- |
| D1a | The latest message entry, sent only if nobody received it; a delivered or in-flight one is refused, never skipped |
| D1b | Refuse when it was delivered to another agent |
| D2 | In memory only |
| D3 | Two minutes from capture |
| D4 | The tolerant deterministic grammar, no model ("Lets ship A+ tolerant for now and see how it goes") |
| D5 | Reuse the pending card; always count down; no new speech |
| D6 | No resend note or marker ("No note: the words alone"); the ordinary spoken notes still apply; no schema change |
| D7 | One notice card per case, plus a Recently heard rule |
| D8a | Voice only; clicks later |
| D8b | Under the existing `voice` preview, no flag of its own |
| D9 | Text-level tests plus resend cases measured through the native listener |
| Follow-up | Phase and schedule the work, after D4 was settled |

## Findings that shaped the phasing

- **No persistence.** Decisions 2 and 6 remove the only schema change the first draft had, so there
  is no storage foundation to land ahead of its consumers.
- **No flag.** Decision 8b means the router change is live for every Voice user at merge. There is
  no dark-launch boundary to split on.
- **The grammar alone would be a dead surface.** `recognizeResend` has no caller until the router
  handles the `resend` decision, and the source picker needs the `message` field the router records.
  A grammar-only phase would merge code nothing runs.
- **The card and Recently heard changes are small** (a title, one line, a tag, notice reasons and
  labels) and are needed for the feature to be legible; without them a resend card reads as an
  ordinary "To Luna" card and notices read "Cancelled".
- **The source plan proposed two phases** (grammar first, then routing and the card). They are
  combined here for the reasons above; revision 3 of the source plan points to this index instead.

## Sizing

Estimated non-test implementation: **550 to 800 lines**, assuming:

| Area | Lines |
| --- | --- |
| `src/shared/voice-resend.ts`: grammar, word lists, recipient resolution, source picker | 250 to 350 |
| `src/shared/voice-routing.ts`: lifted name matcher, the decision kind, card and entry fields | 50 to 90 |
| `src/server/voice/router.ts`: `resend` handling, notices, countdown override, pick, marks, `message` recording | 180 to 260 |
| `src/web/components/VoiceCardView.tsx` and `RecentlyHeard.tsx` | 60 to 90 |
| `src/shared/voice-separator.ts` | under 5 |

Tests (a corpus, unit, HTTP, rendering, one Playwright spec and a native measurement) will be larger
than the code. The work is above 200 lines, so the default of one phase was checked against the
rubric: the complexity sits in one place, the router's card lifecycle, and each surface is a few
dozen lines that the router's behaviour needs in the same pull request. One phase it is.

## Phases

| Phase | File | Outcome | Direct prerequisites |
| --- | --- | --- | --- |
| 1 | `phase-1-resend-last-message.md` | "send that to Luna" resends the last unsent voice message through the ordinary spoken path, with notices and Recently heard links | The planning pull request |

```mermaid
flowchart LR
  P[Planning PR merges] --> P1[Phase 1: resend the last unsent voice message]
```

Concurrency: none; one phase. Merge order: the planning pull request, then Phase 1.

## Cross-phase contracts

With one phase there is no internal contract to hand over. The names Phase 1 creates and later work
may build on are listed in its downstream handoff: `recognizeResend`, `resendSource`, the `resend`
decision kind, the `resend` card reason and `VoiceCard.resend`, the `resend-*` rule names and the
`HeardEntry` fields `message`, `resentBy` and `resendOf`. The rule names are stored in the heard log
and must not be renamed.

## Final verification

Phase 1's verification is the final verification: its focused tests, `npm run typecheck`,
`npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke` and its Playwright specs,
with CI running the full suites. The native measurement runs on a Mac with the models installed and
its result is recorded in `docs/voice.md`.

## Scheduling

One implementation task, created after the planning artifacts are committed and pushed, depending on
the planning session so it is released when the planning pull request merges. The task points at
`plan.md`, this file and the phase file, and states only the goal, the pointers, the boundaries and
the bar.
