# FR-06 outcome ledger: phased implementation

The implementation index for [the FR-06 outcome ledger plan](plan.md). Each phase is one pull request to `main`, delivered by one Mission Control task that points at its phase file.

| Phase | File | Target merge | Merges after |
|---|---|---|---|
| 1. Ledger core, endpoints and contract | [phase-1-ledger-core-and-contract.md](phase-1-ledger-core-and-contract.md) | 2026-12-16 | The planning pull request |
| 2. Retro outcome reporting | [phase-2-retro-outcome-reporting.md](phase-2-retro-outcome-reporting.md) | 2026-12-19 | Phase 1 |
| 3. Lesson receipt | [phase-3-lesson-receipt.md](phase-3-lesson-receipt.md) | 2026-12-23 | Phase 2 |

## 1. Source and decisions

- Source: `docs/plans/fr06-outcome-ledger/plan.md`, managed plan `bc212ef1-37b9-4923-aa4f-558073df704e`. Revision 2 records the decisions below; this bundle adds the phase files.
- Decisions submitted on 2026-12-09 in review `56467e10-e1de-4f1c-bb45-41b12201b098`, each the recommended option:
  - D1: keep today's Run retro offer, and a steered completion waits as `retro-pending`.
  - D2: published means the carrying pull request merged.
  - D3: `/api` read routes plus an in-process read module that FR-05 wraps in `/dispatch/`.
  - D4: one `outcome-ledger` preview flag gates writes and reads.
  - D5: three phases.
  - D6: leave FR-06 step 1's bootstrap fix out.
  - D7: create this phased plan.
- Requirements from the brief: one row per task completion; no model turn for a clean run; a migration in `src/server/db.ts`; read-only endpoints with a contract for FR-05 (owner Ife); the `approval:` key; the states `approved`, `committed` and `published`, driven by the existing pull request and merge tracking; reuse of the retro skill and the memory convention without redesign.

## 2. What the repository showed

Read on `main` at `f486081d5` (schema 120). Each finding is the reason for a choice in a phase file.

| Finding | Consequence |
|---|---|
| Two places write `done`. `finishCompletion` already assembles a `join` inside the completion's transaction. `endManagedEpisodeInTransaction` (the managed end route) writes `done` in its own transaction (found in PR review) | Phase 1 has both call one shared ledger write, in a SAVEPOINT so a ledger failure cannot block a completion, with one after-commit step |
| `retroSummary()` in `src/server/retro-worthiness.ts` is the one place the two worthiness halves are combined (found in PR review) | Phase 1's classification calls it rather than re-implementing it |
| A completion with no episode, no worktree and no join takes a plain `registry.upsertTask` branch | With the flag on, that branch becomes the joined one; phase 1 tests that the persisted task and its event are unchanged |
| The transcript half of retro worthiness is in memory only | Phase 1 persists it while the flag is on, because a completion often happens after its session has gone |
| Tour demo tasks exist (`isTourDemoTask`), and achievements already exclude them | Phase 1 excludes them from the ledger; the plan did not name them |
| The task origin is not on `Task`; `taskOriginOf` reads `tasks.origin_surface` | Phase 1 snapshots it into the row |
| `complete_retro_no_change` shows the narrow-tool pattern: the caller is attributed by session evidence, the tool takes no task id, and there are a constant, a vocabulary list, a smoke map and a test | Phase 2's `report_retro_outcome` copies it |
| Receipts and answer messages for `request_plan_decisions` already name the review id; a result that waited for its answer was not checked | Phase 2 confirms the waited result too, and adds the id if it is missing |
| A post-merge follow-up targets its source task, but its lessons ride its own pull request | Phase 2 stores `reporter_task_id` so phase 3 can find the carrying pull request |
| A lesson row keys on an outcome row, and the usual report is filed before completion writes one (found in Plan Validation, round 1) | Phase 2 holds a report's lesson fields in the report and writes lesson rows only when the report attaches to an outcome row |
| The session poller does not ask `gh` for the merge commit; the Inspector stores it only for pull requests it watches | Phase 3 adds `mergeCommit` to the poller and stores it beside `merged_at` |
| Squash and rebase merges do not keep the lesson commit as an ancestor | Phase 3 reads the file at the merge sha |

## 3. Size and phase count

Estimated non-test production lines, across shared contracts, migrations, server code and the skill text:

| Phase | Estimate | Main parts |
|---|---|---|
| 1 | 650 to 850 | Contract schemas (about 150), migration (about 60), store, classification, evidence and read module (about 350), shared completion write for both writers of `done` and registry signal (about 70), routes (about 60), flag and docs |
| 2 | 450 to 600 | Tool, route and schema (about 120), target, review and commit checks with git reads (about 250), settling and the no-change fallback (about 100), migration and skill text |
| 3 | 350 to 500 | Poller field and merge stamp threading (about 80), migration (about 20), approval and front matter checks (about 80), publication and sweep (about 180), skill text |
| Total | 1,450 to 1,950 | Assumes the existing helpers listed in each phase file are reused as found |

Why three phases and not fewer, beyond D5:

- **Phase 1 is a real merge boundary.** It works on its own: real rows through the final contract, which FR-05 builds against while phases 2 and 3 proceed. Folding phase 2 into it would push the first merge past the one-week target the brief sets.
- **Phase 2 and phase 3 change different hot paths.** Phase 2 changes every MCP-client launch's tool grant and the retro skill. Phase 3 changes the pull request poller and the merge stamp, and adds background git reads. Together they would be 800 to 1,100 lines with two unrelated risk surfaces in one review, and a defect in either would hold back the other.
- **No smaller phases.** Tests, docs and migrations stay with the behavior they support.

## 4. Dependency graph and order

```mermaid
flowchart LR
  P0[Planning pull request] --> P1[Phase 1: ledger core and contract]
  P1 --> P2[Phase 2: retro outcome reporting]
  P2 --> P3[Phase 3: lesson receipt]
  P1 -.->|contract| F5[FR-05 v2 dispatch routes, Ife]
```

- Merge order: the planning pull request, then phase 1, phase 2 and phase 3, each branched from `main` after its parent merges.
- No two phases run concurrently: each consumes the previous phase's tables or modules.
- FR-05's own work can run beside phases 2 and 3 once phase 1 has merged. It is outside this graph.

## 5. Cross-phase contracts

| Contract | Owner | Later phases |
|---|---|---|
| `src/shared/outcome-ledger.ts`: every enum, `TaskOutcome`, `LessonRecord`, the query and page schemas | Phase 1 | Only add new schemas in `contract:` commits (phase 2 adds `ReportRetroOutcomeSchema` and `RETRO_REPORT_RESULTS`); never change a field or an enum value |
| `task_outcomes` with `UNIQUE (task_id, completed_at)`, and `task_outcome_lessons` with every receipt column | Phase 1 | Write the declared columns; add none to these tables |
| The shared completion write, called by both writers of `done`, run in a SAVEPOINT, with one after-commit step | Phase 1 | Phase 2 attaches a waiting report and writes its lesson rows inside it; phase 3 uses its after-commit step |
| Worthiness reasons come from `retroSummary()` | Phase 1 | Never re-implemented in the ledger |
| `GET /api/outcomes`, `GET /api/outcomes/:id`, `GET /api/lessons`, and the read module's four functions | Phase 1 | Unchanged paths and signatures |
| `report_retro_outcome`, `/mcp/retros/outcome`, `retro_outcome_reports` with `reporter_task_id`, `lessons` and `outcome_id`, and the attach rule: lesson rows written only when a report attaches | Phase 2 | Phase 3 adds one refusal (a lesson the human did not approve: any answer but `add` or a free-text rewrite) and the approval-key check in `report.ts`, stores their results in the report's lesson fields, and queues publication for lessons attached after their pull request merged |
| Lesson states only move forward; `published` only from `committed` | Phases 1 and 3 | The later gate and proof phases rely on it |
| `merge_commit_sha` beside `merged_at` | Phase 3 | Later phases read it |

## 6. Final verification

When phase 3 has merged, the plan's requirements hold together:

1. With the flag on, a clean fake task's completion reads `no-lesson`/`clean`.
2. A steered fake task reads `retro-pending` until its retro reports.
3. A committed retro settles it as `lesson`, with lesson rows that reach `published` at the merge.
4. A dismissal reads `dismissed`.
5. A post-merge follow-up settles its source task's row.
6. FR-05 reads all of it through the read module.

Each phase proves its part with the focused tests and commands in its file. CI runs the full unit and E2E suites. The two-user proof (a later phase, plan 7.4) is the end-to-end acceptance test for FR-06 as a whole and is not part of this graph.
