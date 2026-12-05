# Phase 1: Shared inbox fold

Source: `docs/plans/inbox-title-bar/plan.md` (sections 3, 4 and 9), plus `phased-plan.md`.

## 1. Outcome

The inbox fold, the Board's column assignment and two new pure functions, `inboxFigures` and
`boardColumnCounts`, live in browser-safe shared code at `src/shared/inbox/`. The dashboard
behaves exactly as before. The daemon (Phase 4) and the title-bar mark (Phase 3) can now
compute the same figures from the same code.

## 2. Entry criteria

The planning session's pull request has merged. There are no phase dependencies.

## 3. Scope

**In scope:**

- Move the fold and the column functions.
- Add `inboxFigures`, `boardColumnCounts` and the category type.
- Keep web re-exports.
- Add tests.

**Non-goals:**

- No feature flag.
- No UI change.
- No setting.
- No daemon use.
- No behaviour change.

`categories` is an accepted input but nothing passes it yet.

## 4. Repository findings

- `foldAttention` and its types are in `src/web/lib/attention.ts`, which imports:
  - `stateDisplay` from `./format.ts`;
  - `asQuestionAgent`, `pausedResidentSessionIds` and `stoppedOnQuestions` from
    `./async-questions.ts` (which imports React at line 8);
  - `ObservedStall` from `./stalls.ts` (a React hook module).
- `fleet-order.ts` imports:
  - `pipelineSessionDisplay` from `./attention.ts`;
  - `./held.ts`, `./awaiting.ts`, `./stalled.ts` and `./tone.ts`;
  - the `Tone` type from `./format.ts`.
- `src/shared/` must not import `node:` (Oxlint `no-restricted-imports`). It must also stay
  React-free, so the daemon can load it.

## 5. Implementation steps

1. Create `src/shared/inbox/` with focused modules:
   - `fold.ts`: `foldAttention`, `AttentionItem`, `AttentionInput`, `AttentionFold`,
     `INBOX_SECTION_ORDER`, `attentionDismissalKeys`, `stallDismissalKey`, `isStallDismissed`
     and `pipelineSessionDisplay`;
   - `tone.ts`: the tone derivation the fold and the columns read. This is the `tone` branch of
     `stateDisplay`, plus `Tone`, `TONE_ORDER` and `groupByTone`. `src/web/lib/format.ts` keeps
     the display strings and calls the shared tone.
   - `questions.ts`: the pure parts of `async-questions.ts`. Those are `questionAgentStatus`,
     `questionWait`, `stoppedOnQuestions`, `asQuestionAgent`, `pausedResidentSessionIds` and
     `relativeTime`, if needed; otherwise inject a formatter. The React context and hooks stay
     in `src/web/lib/async-questions.ts`, which re-exports the moved names.
   - `columns.ts`: `orderSessions`, `fleetColumns`, `fleetColumnOf`, `stalledInOrder`,
     `inboxStalls`, plus the pure helpers from `held.ts`, `awaiting.ts` and `stalled.ts` that
     these need. Use a plain `Stall`-shaped type from `@shared/stall.ts` instead of the hook
     module's `ObservedStall`.
   - `figures.ts`: the new `inboxFigures` and `boardColumnCounts`.
   - `categories.ts`: `InboxCategory` and `INBOX_CATEGORIES`. The categories are
     `sessionControl`, `parkedMenus`, `ensembleGates`, `pipelines`, `stuck`, `waitingOnYou` and
     `reports`.
   - `index.ts`: the barrel.
2. Leave `src/web/lib/attention.ts`, `fleet-order.ts`, `stalled.ts` and `async-questions.ts` as
   thin modules that re-export the shared names and keep only web-only code (hooks, React
   context, display formatting). Do not edit call sites beyond imports that would otherwise
   break.
3. Add `AttentionInput.categories?: Partial<Record<InboxCategory, boolean>>`. A missing key
   means on. A category set to `false` omits its rows:
   - `sessionControl`: `session_control_request` rows.
   - `parkedMenus`: `session_dialog` rows.
   - `ensembleGates`: `ensemble_decision` and `parked_finalization` rows.
   - `pipelines`: `pipeline_commission` and `pipeline_halt` rows.
   - `stuck`: `session_stuck` rows.
   - `waitingOnYou`: `session_blocked` rows.
   - `reports`: `agent_reports` rows.

   Omitting a category's rows also removes them from `total` and `toRead`. The questions
   section (`session_reviews`) is never filtered. A session whose only row was filtered out is
   still claimed as represented, so the backstop does not redraw it. This is the fold's
   attribution rule: a row set aside still claims its session. Phase 2 applies the same rule
   to snoozed and rule-dismissed Stuck rows.

   Reports are the exception. A report never claims a session, listed or not: the fold builds
   report rows after the backstop has chosen its sessions (`src/web/lib/attention.ts:687`,
   `:729`), and the move keeps that order. So `reports: false` removes the report rows and
   their `toRead`, and an amber session with no row besides its reports keeps its
   `session_blocked` row and its count in `total`.
4. Add `inboxFigures(fold, { session })`. It returns:
   - `asks = fold.total`. That is the total of the fold the caller built. Under the flag it is
     the preview fold, so `asks` follows source-plan section 3's count contract. Phase 1 callers
     pass no preview inputs, so here it equals today's `total`;
   - `stillWorking`: the number of question entries whose
     `questionWait(review, session) === "working"`;
   - `blocking = asks - stillWorking`;
   - `unreadReports = fold.toRead`;
   - `snoozed`: the snoozed-question count when it is passed, else 0.

   It also returns per-session `{ blocking, stillWorking }`, so Phase 3 can draw column dots.
5. Add `boardColumnCounts(sessions, orderInputs)`. It runs `orderSessions` over the given
   sessions and returns `{ [columnId]: { sessions, blockedLane } }`. Here `sessions` is the
   column's own cards (the header's primary pill) and `blockedLane` is the lane drawn in it.
   The caller decides which sessions to pass. Phase 3 passes the whole placed fleet.

## 6. Compatibility

- This is a pure refactor. The flag-off dashboard must produce byte-identical inbox rows,
  order and counts.
- No persisted IDs, wire contracts or events change.

## 7. Tests and verification

Run each focused file with
`node --test --import ./test/setup-state.mjs --import tsx test/<file>`:

- **Existing, unchanged:**
  - `attention-inbox.test.ts`
  - `fleet-order.test.ts`
  - `attention-pill-invariant.test.ts`
  - `pipeline-attention.test.ts`
  - `attention-dismissals.test.ts`
- **New `test/shared-inbox.test.ts`:**
  - `inboxFigures` on a session with 2 questions and 1 plan form gives `asks` 3.
  - A message-mode question whose agent is still working counts in `stillWorking`.
  - Pipeline rows count 1 each.
  - Each category set to `false` removes exactly its rows and figure.
  - Questions are never filtered.
  - With `reports: false`, an amber session with no row besides a report loses its report
    row and `toRead` drops, while its `session_blocked` row stays and `total` is unchanged.
  - `boardColumnCounts` equals the column lengths `orderSessions` produces for every
    `BlockedPlacement`, frozen sessions included.
  - An import scan proves `src/shared/inbox/**` imports neither `node:` nor `react`.

Then run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test` and
`npm run build`.

## 8. Exit criteria

- Every gate above passes.
- No user-visible change.
- The `@shared/inbox` barrel exports every name listed under the phased plan's cross-phase
  contracts.

## 9. Downstream handoff

**Later phases may rely on:**

- the export names and signatures above;
- the `categories` input semantics, including the attribution rule;
- the per-session split from `inboxFigures`.

**They must not:**

- move the fold back into `src/web/`;
- add React or `node:` imports to `src/shared/inbox/`;
- fork a second fold.

## 10. Cross-phase audit

- **Written first.** Phase 2 adds `snoozes` to `AttentionInput` and the snoozed count to
  `inboxFigures`. Phase 1 leaves room for both as optional fields.
- **Phase 3 and Phase 4 reconciliation.** Both call `boardColumnCounts` with the same order
  inputs. The `orderInputs` parameter is therefore an object type exported from
  `columns.ts`: `held`, `pinnedResidents`, `awaiting`, `stalls`, `pipelineCommissionById`,
  `pipelineRunByKey`, `blockedPlacement` and `groupByRepo`. That keeps the dashboard and the
  daemon passing the same shape.
