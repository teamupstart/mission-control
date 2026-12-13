# Editable intent: phased implementation plan

## Source plan

[`plan.md`](plan.md) in this directory, as approved on 2026-12-10 and revised here to record
decision D25 and the findings below. The Markdown files are authoritative. Each phase is one
pull request in this repository.

## Incorporated decisions

D1 to D25 in `plan.md` are requirements for the phases, not open questions. The ones that set
phase boundaries:

- D1, D2: the intent is the Goal's `objective`. No phase adds a second record.
- D14, D15: only a clicked change reaches a run in progress, and every judge runs again.
- D19: only judged sessions get cards.
- D23: every operation has a daemon door `mctl` can reach. The `mctl` commands are not built.
- D24: the Intent tab is second, after Conversation.
- D25: the operator chose a phased implementation plan.

## Investigated findings

Read from the checkout on 2026-12-10. Each one changed the route, and `plan.md` was revised
where it described behaviour.

| # | Finding | Decision |
|---|---|---|
| F1 | `/api` routes that use `sessionControlCallerRefusal` refuse the harness token, which is how `mctl` authenticates. `mctl` reaches the daemon only through `/dispatch/*` (`src/server/home-dispatch/routes.ts`) | Each operation is one function taking actor and surface, with an `/api` door and a `/dispatch` door. Phases 1, 2 and 3 each add the door for what they build |
| F2 | The desktop click schema is strict and its only Goal hook is `goalAmendmentReviewId` (`src/shared/session-control-authorization.ts`, matcher in `src/main/session-control-authorization.ts`) | Phase 1 adds one optional field, `intentClick`, to that schema, armed with a session id. It only labels `surface`; it authorizes nothing (C7) |
| F3 | `upsertSessionGoalWithSteering` and `upsertSessionGoalWithSteeringNotes` open `BEGIN IMMEDIATE` unconditionally, and a review resolution already runs inside a transaction (`ReviewManager.settle`) | Phase 1 makes the Goal upserts join an open transaction, the way `upsertTask` does, and splits the writer into persist and publish |
| F4 | `Registry.completionHeldByQuestion` guards prompted consumption, workflow resumption, evidence preparation and hibernation. It does not guard manual submit (`prepareSubmit`) or Foreman's claim (`claimCompletion`) in `src/server/workflows/manager.ts` | Phase 2 adds an explicit refusal to both |
| F5 | A card the daemon files is call-mode, so the session gets no answer message, and a pending call-mode review looks like an open tool call | Intent cards are call-mode and excluded from `hasPendingReviewCall`. The session is told through the intent notice from phase 1 |
| F6 | The refiner offers the head of the queue again on every poll (`dueForRefine` in `src/server/goal/refiner.ts`), and forces `initial` on revision 1 | Phase 2 adds the open-card skip before the head is read. Phase 5 lifts the forced `initial` for a carried-over conversation |
| F7 | There is no two-string diff in the repository. `DiffView` takes unified git diff text | Phase 1 adds a small pure line differ. No dependency is added |
| F8 | `readRunIntent` is a pure parser reached through `parseWorkflowRunRow`, which has no database handle, and `readWorkflowIntentSnapshot` reads the live Goal | Phase 3 selects the newest adoption in the run row query and gives the snapshot reader an optional Goal override |
| F9 | Pass reuse is decided in `src/server/workflows/engine.ts` from `priorPassedJudge`, and the intent fingerprint is equal for equal text | Phase 3 floors reuse on the adoption's round, not on the fingerprint |
| F10 | A parked run is withheld from resuming when its checkout is unchanged (`resumeParkedRun`) | Phase 3 treats a newer adoption like updated decisions for that one check |
| F11 | The Foreman worker reads no feature flags and never opens SQLite | Phase 4 reads the flag over the existing `GET /api/feature-flags` and the mismatch state over a new route |
| F12 | Held gaps reach a session only through the worker's recovery (`src/server/foreman/ship-shepherd.ts`), which needs the `keepShipTasksMoving` setting | Phase 4 leaves the recovery budget unchanged. A Keep answer makes the daemon send the card's gaps once in an intent notice, with or without that setting |
| F13 | `useIntent` in `ConsoleDetail.tsx` fetches only while the Foreman drawer is open | Phase 1 gives the Intent tab its own read |
| F14 | A schema version is one integer (`CURRENT_DATABASE_SCHEMA_VERSION`, 122 today), so two concurrent phases cannot both bump it | Migrations are placed so no two concurrent phases bump it (see Cross-phase contracts) |

## Sizing estimate

Non-test production lines added or materially changed, counting server, shared and web code
together. Assumptions: the Intent view reuses `Markdown`, `ConsoleTable` and the review modal;
no new dependency; documentation and tests are excluded.

| Phase | Estimate | Largest parts |
|---|---|---|
| 1 | 900 to 1,200 | Writer refactor, change log, edit service and doors, notice, Intent view |
| 2 | 1,000 to 1,300 | Proposal store and resolver, refiner branch, holds, card, tools, stop-asking |
| 3 | 700 to 900 | Adoption store, row query, criteria and reuse, two UI surfaces |
| 4 | 500 to 700 | Verdict field, draft call, mismatch routes, worker branch, card variant |
| 5 | 350 to 500 | Carry-over seed, refiner exception, ledger read and table |
| Total | 3,450 to 4,600 | |

## Phase count rationale

The estimate is far above the one-phase threshold, and the work crosses four controlled areas
with different reviewers' concerns: Goal ownership in the registry, the review system, workflow
run freezing, and the Foreman worker.

- **1 and 2 are separate** because phase 1 changes who may write an objective and is usable by
  itself (read, edit, history). Phase 2 changes classifier behaviour for judged sessions, which
  needs the writer's persist and publish split to exist and be reviewed first.
- **3 is separate** because it rewrites the run freeze contract. Combining it with phase 2
  would put the review-system change, a contract rewrite and two schema versions in one review.
- **4 is separate** because it is the only phase that changes the Foreman worker's decisions
  and a model prompt, and it needs nothing from phase 3.
- **5 is separate** because it needs only phase 1 and can run beside phase 2. Folding it into
  phase 1 would push that phase past 1,500 lines.

No phase is preparation only. Each ends with behaviour an operator can use behind the preview.

## Phases

| Phase | File | Outcome | Direct prerequisites |
|---|---|---|---|
| 1 | [`phase-1-change-log-and-intent-tab.md`](phase-1-change-log-and-intent-tab.md) | One writer, the change log, the edit and its `mctl` door, the intent notice, the Intent tab with History and Revert, the preview flag | none |
| 2 | [`phase-2-proposal-cards.md`](phase-2-proposal-cards.md) | Classifier and session proposals as inbox cards, the holds, stop-asking, the two session tools | 1 |
| 3 | [`phase-3-run-adoption.md`](phase-3-run-adoption.md) | A run adopts a clicked change, **Apply to this run**, every judge runs again | 2 |
| 4 | [`phase-4-foreman-mismatch.md`](phase-4-foreman-mismatch.md) | Foreman's mismatch card and the operator-confirmed rule | 2 |
| 5 | [`phase-5-carry-over-and-fleet-list.md`](phase-5-carry-over-and-fleet-list.md) | Carry-over to a new conversation and the fleet-wide list | 1 |

## Dependency graph and concurrency

```mermaid
flowchart LR
  P1[Phase 1: change log and Intent tab] --> P2[Phase 2: proposal cards]
  P1 --> P5[Phase 5: carry-over and fleet list]
  P2 --> P3[Phase 3: run adoption]
  P2 --> P4[Phase 4: Foreman mismatch]
```

Concurrency groups: phase 1 alone, then phases 2 and 5 together, then phases 3 and 4 together
once phase 2 has merged. Phases in a group consume nothing from each other and can merge in
either order. They do edit some of the same files (`src/server/goal/refiner.ts`,
`src/web/components/IntentView.tsx`, `test/fixtures/route-surface.json`), so the second to
merge rebases and regenerates the route fixture.

## Merge order

1, then 2 and 5 in either order, then 3 and 4 in either order. Every phase leaves the
repository passing with the preview off and on.

## Cross-phase contracts

Stated once here. Phase files refer to these and do not restate them differently.

**C1. Names in `src/shared/intent.ts` (phase 1 creates the file).**
`INTENT_CHANGE_ORIGINS` holds the twelve origins in the order `plan.md` lists them. Later
phases use the values already there; a new value is appended. Types `IntentChangeOrigin`,
`IntentProposalSource` (`classifier`, `session`, `foreman`, `relayed`), `IntentActor`,
`IntentSurface` (`desktop`, `browser`, `mctl`) and `SessionIntentChange` (one log row) live
there. Phase 2 adds `INTENT_PROPOSAL_DECISION = "decide-intent-proposal"` and
`isIntentProposalReview`.

**C2. The writer (phase 1).**

```ts
prepareIntentChange(id: string, input: IntentChangeInput, now?: number): PreparedIntentChange | null
applyIntentChange(id: string, input: IntentChangeInput, now?: number): SessionGoal | null
```

`PreparedIntentChange` is `{ goal, change, persist(), publish() }`. `persist()` writes the Goal
row, any steering notes and one log row, opening a transaction only when none is open.
`publish()` updates the in-memory Goal and its sessions. `applyIntentChange` is prepare, persist
and publish in one call. `mergeGoal` throws on an objective change that carries no change
metadata. `insertSessionIntentChange` in `src/server/db.ts` is the one INSERT into the log;
phase 2 calls it directly for stop-asking rows, which change no objective.

**C3. Who extends `persist()`.** Phase 3 adds one seam, `Registry.setIntentAdoptionWriter`,
called while preparing a clicked change that alters the text. Its result runs inside
`persist()`. No other phase adds work to `persist()`.

**C4. The intent notice (phase 1).** `sendIntentNotice(sessionId, text, changeId?)` in
`src/server/intent/notice.ts` is the one sender of a turn with origin `intent`. The texts and
their fixed leads live in `src/shared/intent.ts`: phase 1 adds the text for a changed intent,
phase 2 the text for a kept proposal, phase 4 the text for a kept intent with Foreman's gaps.
Phase 5 reuses phase 1's text. A busy session gets the notice queued behind its current turn.
When given a log row, `sendIntentNotice` records `sent` or `skipped` on it through
`markIntentNotice`.

**C5. Schema versions.** Phase 1 takes the next free version for `session_intent_changes`,
`session_goals.operator_confirmed_at`, `session_goals.operator_confirmed_version` and
`tasks.intent_edited_at`. Phase 2 takes the next for `intent_proposals` and
`intent_standing_approvals`; `intent_proposals` already carries the columns phase 4 needs.
Phase 3 takes the next for `workflow_run_intent_adoptions`. Phases 4 and 5 add no schema.
Phase 1 landed as schema **127**: `main` took 123 to 126 (`merge_commit_sha`, the lease-owned
slot layer, held voice replies and voice replies in the inbox) while phase 1 was open, so phases 2
and 3 take the next free version after 127.
Phase 2 takes **131**: phase 1 took 127, and `main` took 128 for spoken answer length, 129 for voice Reply answers and 130 for lease-owned slot state.
`tasks.intent_edited_at` is written from phase 1 and first read in phase 5, so the timestamp
is accurate for edits made between the two.

**C6. The Intent read.** `GET /api/sessions/:id/intent` returns `{ goal, history, opening,
steering }` in phase 1. Phase 2 adds `proposal` and `stopAsking`. Phase 3 adds `runs`. Fields
are only added.

**C7. The desktop click.** The click schema's `intentClick` (phase 1) is armed with a session
id. A request body carries that click's request id in a field also named `intentClick`. The
daemon consumes it against the session the operation belongs to: the route's session, the
`sessionId` a task route's body names, or a run's bound session. It labels `surface` for each
operator intent operation in each phase. A request without a granted click is logged as
`browser`.

**C8. The preview flag.** `EDITABLE_INTENT_FLAG_ID = "editable-intent"` (phase 1). With it off
every new route answers the disabled-feature 404, the tab is absent, no card is filed, and
the log still records. A card already open stays listed for reference and does not count as
pending; an answer is refused and a dismissal closes it with no change to the intent. Each phase tests its own surfaces with the flag off and on.

**C9. Operator doors.** An operator intent route under `/api` (edit, card answer,
stop-asking, adopt) accepts a caller for whom the shared operator test (today's
`reviewOperatorActor`, moved to a helper in phase 1) returns `human`, and refuses anything
else with 403. A `/dispatch` door accepts only the `mctl` actor and uses POST for a write. Two `/api`
routes are not operator routes: phase 4's mismatch read and file routes accept only Foreman's
client. The Intent read and the fleet-wide read are plain dashboard reads.

**C10. Chores a phase repeats.** A phase that adds a mutating route registers it in the
telemetry manifest (`src/shared/telemetry-sources/primary-actions.ts` or
`src/shared/telemetry-sources/action-exclusions.ts`). A phase that adds a route regenerates
`test/fixtures/route-surface.json`. A phase that takes a schema version adds the numbered
comment and an upgrade test seeded at the previous version, and updates
`test/outcome-ledger-migration.test.ts`, which pins the current version. A phase that adds a
caller of the writer adds it to the callers listed in the contract section "Who may change a
Goal's objective".

**C11. Revert.** A row can be reverted when it is its conversation's newest text-changing row,
is unclicked, and has a previous text. Stop-asking rows change no text and are skipped when
finding the newest. A conversation's first row, an `opening` or `carry_over` seed, has no previous text. The
refiner's `initial` row is also logged as `opening`; it replaces the seed's text and can be
reverted while it is the newest. A revert is a
clicked change: it sets the operator-confirmed fields, sends the notice, and from phase 3
writes run adoptions like any clicked change.

## Where each requirement lands

| `plan.md` | Phase |
|---|---|
| Section 1 (writer, log), 2 (edit, read), 3 (notice), 9 (edit door), 10 (the flag and what is off with it) | 1 |
| Section 8: Intent tab, Goal line, Foreman drawer summary, History, Diff, Revert, the opening request and steering notes | 1 |
| Section 4, 4a, 4b, 4d fields set on card answers, 5, section 8 pip, banner, switch and the classifier and session inbox cards, section 9 (answer and stop-asking doors), section 10 open-proposal paragraph | 2 |
| Section 6, section 8 run banners, decisions on record and Runs page, section 9 (adopt door), section 10 adoptions staying in force | 3 |
| Section 4c, 4d verify line, section 8 Foreman inbox card | 4 |
| Section 8, the same controls in the desktop app and the browser | each phase: no control it adds is desktop-only |
| Section 7, section 8 fleet-wide list | 5 |
| Contract "Who may change a Goal's objective" | 1 |
| Contract "A run reviews the intent it froze" | 3 |
| Targets 1, 7, 8 | 1 (each later phase keeps 7 and 8 true for its own paths) |
| Targets 2, 3, and 4 except the Foreman sentence | 2 |
| Target 5 | 3 |
| Target 4, the Foreman sentence | 4 |
| Target 6, and target 4's fleet-wide list | 5 |

Target 4 says changes applied under stop-asking "appear in the fleet-wide list". Phase 2 logs
them as unclicked rows and shows them in History. Phase 5 builds the list that shows them
across sessions.

## Final verification strategy

Each phase runs its own focused tests, `npm run typecheck`, `npm run lint`,
`npm run konsistent`, `npm run build`, `npm run smoke` and its Playwright specs. After the last
phase merges, one manual pass with the preview on, against a fake-agent session: edit the
intent, answer a `replace` card with edited text, turn stop-asking on and off, apply an intent
to a live run, answer a Foreman mismatch card, start a second conversation for the task, and
read the fleet-wide list. Then the same session with the preview off, confirming today's
behaviour.
