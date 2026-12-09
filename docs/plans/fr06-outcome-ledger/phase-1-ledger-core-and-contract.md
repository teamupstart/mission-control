# Phase 1: ledger core, endpoints and contract

Part of [the FR-06 outcome ledger plan](plan.md); the index is [phased-plan.md](phased-plan.md). This file is the proposed route for one pull request to `main`. Where the repository disagrees with a step, follow the repository and record the deviation in the pull request.

## 1. Outcome

With the `outcome-ledger` preview flag on, every task completion writes one `task_outcomes` row. A clean run reads `no-lesson` with reason `clean`, with no model turn. A run a human steered, or one with resolved Inspector findings, reads `outcome: null` with reason `retro-pending` and its `retroReasons`. `GET /api/outcomes`, `GET /api/outcomes/:id` and `GET /api/lessons` answer the full contract of plan section 6, and `src/shared/outcome-ledger.ts` holds every schema in it. FR-05 (Ife's side) can build its `/dispatch/` wrappers against real rows from this merge on. `lessons` is always empty until phase 2.

## 2. Entry criteria and dependencies

- Direct dependency: the planning session's pull request has merged, so `docs/plans/fr06-outcome-ledger/` is on `main`.
- No implementation phase precedes this one.

## 3. Scope and non-goals

In scope: the flag, one migration (three tables), the pure classification, the completion write, the durable transcript-correction signal, the read module, the two read routes, the shared contract, the docs and the tests.

Not in scope: the `report_retro_outcome` tool, retro reports and lesson rows (phase 2); the approval key, lesson states beyond what the schema declares, and merge sha capture (phase 3); any `/dispatch/` route, pane or `mctl` surface (FR-05); a dashboard view; backfill of completions before the flag was on.

## 4. Repository findings and inherited contracts

Read on `main` at `f486081d5` (schema 120). Re-check each against the base you branch from.

- **Two writers of `done`.** `TaskManager.runCompletion` ends in `finishCompletion` (`src/server/tasks.ts`). The managed end route, `TaskManager.completeManagedEpisode`, calls `endManagedEpisode`, whose `endManagedEpisodeInTransaction` (`src/server/managed-episodes.ts`) writes `done` inside its own transaction, with `upsertTask`, without `finishCompletion`. `finishCompletion` also calls `endManagedEpisodeInTransaction` inside its own transaction when it closes the episode's session; there the task is already `done` and that function writes nothing. A search of `src/server` for `status: "done"` finds only these two writers. `finishCompletion` assembles `join` from `input.joinCompletion` and, for stated completions, `resolvesStackedPrs`. It then takes one of three branches: `completeTaskWithSessionClosure(updated, closure, join?.persist)`; the joined `inTransaction` branch; or plain `this.registry.upsertTask(updated)` when there is no episode, no worktree and no join.
- **Worthiness rule.** `retroSummary({ corrections, resolvedFindings })` in `src/server/retro-worthiness.ts` is pure and is the one place the two halves are combined, in a fixed reason order. `Registry.retroSummaryFor` calls it.
- **Worthiness evidence.** `Registry.retroCorrections` is in memory. `recordRetroCorrections(sessionId)` adds to it from the transcript poller and from `recordRetroHumanReview`. `hasHumanResolvedReview(sessionId)` in `src/server/db.ts` is the durable review half. Resolved findings come from `loadInspectorInspection(prKey).resolvedFindings`, keyed by `parsePrUrl(url).key`.
- **The work pull request.** `primaryRepoPrForTask(taskId)` gives the primary URL and `mergedAt`. `workEpisodeRepoPrsForTask(taskId)` gives the secondary repositories' rows. `taskWorkEpisodeForTask(taskId)` gives the current episode binding. The Inspector's `mergeCommitSha` is on its inspection row when it watched the pull request.
- **Exclusions.** Residents are `task.kind === "resident"`. A post-merge retro follow-up has a `retroFollowupForTask(task.id)` relation. Tour demo tasks match `isTourDemoTask` (`src/server/achievements/exclusions.ts`).
- **Origin.** `taskOriginOf(taskId)` in `src/server/home-dispatch/caller.ts` reads `tasks.origin_surface`.
- **Flags and routes.** A preview flag is one entry in `src/shared/feature-flag-registry.ts` (see `storage-ledger` and `ACHIEVEMENTS_FLAG_ID`). Routes gate with `requireFeature(id)`, and GET queries parse with `Schema.safeParse(c.req.query())`, as `/api/achievements` and the model catalog route do.
- **Migrations.** New tables are created in `migrate()` beside their upgrade path, like `achievement_pr_observations`, with the version comment above `CURRENT_DATABASE_SCHEMA_VERSION`.

## 5. Implementation steps

1. **Flag.** Add `OUTCOME_LEDGER_FLAG_ID = "outcome-ledger"` to `src/shared/feature-flag-registry.ts`, with a preview entry: label "Outcome ledger", a description such as "Record a learning outcome for every finished task, for headless mode and other harnesses to read", an operator-only `sessionSetting`, and keywords (`ledger`, `retro`, `lesson`, `outcome`). Update any flag-list test or e2e count that enumerates previews.
2. **Contract.** Create `src/shared/outcome-ledger.ts` with every constant, schema and type in plan section 6.1: `TaskOutcomeSchema`, `LessonRecordSchema`, `TaskOutcomeQuerySchema` and `LessonQuerySchema` (string query values coerced: `pending` and `limit`, `updatedAfter` as epoch ms), the page and single-outcome response schemas, and `OUTCOME_LEDGER_FLAG_ID` re-exported. Browser safe. The file header states rule 6.4.6: additive changes only after this merge, in `contract:` commits.
3. **Migration.** At the next schema number, create `task_outcomes`, `task_outcome_lessons` and `session_retro_corrections` exactly as plan 4.1 lists them, with `UNIQUE (task_id, completed_at)` and the `outcome` and `change`/`state` CHECK constraints. Add indexes on `task_outcomes (repo_root, completed_at)`, `(updated_at)` and `(task_id)`, and on `task_outcome_lessons (repo_root, updated_at)`. Bump `CURRENT_DATABASE_SCHEMA_VERSION` and add its comment line.
4. **Store.** `src/server/outcome-ledger/store.ts`: insert an outcome (`INSERT OR IGNORE` on the unique key), map rows to the shared types, list with filters and a cursor over `(completed_at, id)` (lessons over `(updated_at, id)`), get one by id, record a session correction (`INSERT OR IGNORE`), and prune corrections older than 180 days.
5. **Classification.** `src/server/outcome-ledger/classify.ts`, pure: input `{ kind, tourDemo, retroFollowup, corrections, resolvedFindings }`, output either `skip` or `{ outcome, reason, retroReasons }`, following plan 4.2. `retroReasons` come from `retroSummary({ corrections, resolvedFindings })`, and a null summary is `clean`. The ledger adds only its exclusions, and phase 2's report rule, around that call. It never combines the halves itself. Write it so phase 2 can add a `report` input as the first rule without reordering the others.
6. **Evidence.** `src/server/outcome-ledger/evidence.ts` gathers the classification input and the row's snapshot fields for a task at completion, using synchronous database reads only. It reads the session as `task.sessionId`, else the binding's. Corrections are true when any of three sources says so: a `session_retro_corrections` row, the live registry flag, or `hasHumanResolvedReview`. These are the inputs the registry's own flag is fed from. The live flag is read through a new read-only `Registry.hasRetroCorrections(sessionId)`, which the ledger module is given once at daemon start, so either writer of `done` can read it. Findings are summed over the episode's primary and secondary pull requests. It also reads the work pull request, the Inspector's merge sha when present, and the origin.
7. **Completion write.** Add one function, `recordCompletionOutcome(task)`, to `src/server/outcome-ledger/`, and call it from both writers of `done` while `featureEnabled(OUTCOME_LEDGER_FLAG_ID)`:
   - `finishCompletion` composes it into the `join` it already assembles.
   - `endManagedEpisodeInTransaction` calls it right after its `upsertTask(updated)`.

   It runs `SAVEPOINT outcome_ledger`, classifies, inserts and releases. On any throw it rolls back to the savepoint, releases, logs `[outcome-ledger]` with the task id, and returns, so the completion still commits. It returns an after-commit step that is empty in this phase; there is no server event. `finishCompletion` runs that step from its join's `publish`. `completeManagedEpisode` runs it after `publishPersistedTask`, carried back on `endManagedEpisode`'s result. The `(task_id, completed_at)` key makes a second call for the same completion a no-op. With the flag off no join is added, so every branch is exactly today's. With the flag on, a completion that today takes the plain `registry.upsertTask` branch takes the joined branch; a test asserts the persisted task and the `task_upsert` it emits are the same as before.
8. **Durable corrections.** In `Registry.recordRetroCorrections`, on the first add for a session and while the flag is on, call the store's record function inside a try/catch that logs and continues. The offer predicate and `Session.retro` are unchanged: the registry does not read these rows back.
9. **Prune.** At daemon start, while the flag is on, prune `session_retro_corrections` rows older than 180 days.
10. **Read module and routes.** `src/server/outcome-ledger/read.ts` exports `listTaskOutcomes`, `getTaskOutcome`, `listLessons` and `outcomeLedgerEnabled` as plan 6.3 names them. `src/server/outcome-ledger/routes.ts` registers `GET /api/outcomes`, `GET /api/outcomes/:id` and `GET /api/lessons` behind `requireFeature(OUTCOME_LEDGER_FLAG_ID)` as thin wrappers, with 400 on an invalid query and 404 `{ error: "no such outcome" }`. `src/server/routes.ts` gains one registration call.
11. **Docs.** Write `docs/outcome-ledger.md`: what is recorded and when, the evidence, the flag and its ungated parts, and plan section 6 as the FR-05 contract. Link it from `docs/README.md`, add the flag to the list in `docs/feature-flags.md`, and in `docs/repository-memory.md` replace "Nothing about retro worthiness is persisted" with the one durable correction row the ledger keeps while the flag is on.

## 6. Data, API and compatibility

- **Fresh and upgraded databases** both create the three tables and indexes; reopening is idempotent.
- **Completions before this phase, or while the flag is off,** have no row and none is created later.
- **Sessions that flipped before this phase** have no durable correction row. If such a session is gone by the time its task completes after the upgrade, the completion reads `clean` unless a human-resolved review or resolved findings exist. This is documented, not repaired.
- **A deleted task** keeps its rows; the snapshot fields keep them readable.
- **Ungated:** the migration's empty tables only.

## 7. Tests and verification

Focused files under `test/`, using `tempDir` and the preload; fake agents only, no model tokens:

- `test/outcome-ledger-migration.test.ts`: fresh and upgraded databases, idempotent reopen, schema version.
- `test/outcome-ledger-classify.test.ts`: every row of the plan 4.2 table and each exclusion. For every combination of corrections and findings, the reasons equal `retroSummary()`'s, in the same order.
- `test/outcome-ledger-completion.test.ts`: through `TaskManager`, cover clean, human-review steered, transcript-corrected (including a fresh `Registry` standing in for a restart), findings, resident, follow-up and tour skips, reopen then complete again (two rows), a replayed completion (no second row), an injected ledger failure (task still `done`, no row), flag off (no row, plain branch unchanged), and the flag-on plain-branch equivalence. Cover the second writer too: a managed episode ended through `TaskManager.completeManagedEpisode` writes one row, and a `finishCompletion` that closes the episode's session in the same transaction writes exactly one row.
- `test/outcome-ledger-http.test.ts`: 404 with the flag off; each route's body parses with its shared schema; every filter, the cursor and limits; 400; unknown id.
- `e2e/specs/outcome-ledger.spec.ts` (read `e2e/README.md`; see `feature-flags.spec.ts` and `retro-offer.spec.ts`): turn **Outcome ledger** on in Settings > Feature flags by its label, complete a fake task, and read its row through `page.request.get("/api/outcomes")` as `no-lesson`/`clean`.

Commands:

```sh
node --test --import ./test/setup-state.mjs --import tsx test/outcome-ledger-completion.test.ts
command npm run typecheck && command npm run lint && command npm run konsistent
command npm run build && command npm run smoke
command npm run test:e2e -- e2e/specs/outcome-ledger.spec.ts
```

Run the other new test files the same way. Leave the full unit and E2E suites to CI.

## 8. Merge and exit criteria

- A clean fake run's completion writes `no-lesson`/`clean`, whether it completes through `finishCompletion` or through the managed end route. A run with a human-resolved review, a transcript correction (including after a simulated restart), or resolved findings writes `retro-pending` with its reasons. Residents, follow-up tasks and tour tasks write nothing.
- An injected ledger failure leaves the completion `done`. With the flag off, nothing is written and the routes answer 404.
- The routes answer the contract shapes, with filters and paging.
- CI is green and the pull request names the ungated part.

## 9. Downstream handoff

Phase 2 may rely on: the three tables and their keys (this phase writes no `task_outcome_lessons` row; phase 2 writes them only when a report attaches to an outcome row, so `outcome_id` always names an existing row), `src/shared/outcome-ledger.ts` with its enums, the store functions, the classification module (to add `report` as its first rule), the evidence module, and `recordCompletionOutcome`, which both writers of `done` call. Phase 2 extends what it does inside the transaction, and phase 3 fills its after-commit step. Do not change: enum values, response shapes, route paths, the `(task_id, completed_at)` key, or the SAVEPOINT rule. FR-05 may rely on section 6 of the plan exactly as merged here.

## 10. Cross-phase audit

- Written first. It owns every contract schema, including the lesson fields phases 2 and 3 fill, so later phases never change a shape (plan 6.4.6).
- `task_outcome_lessons` is created here with its full column set, including the receipt columns, so phase 3 adds no column to it. Phase 3's only schema change is `merge_commit_sha` on the pull request tracking tables.
- Phase 2 adds `retro_outcome_reports` in its own migration, because nothing in this phase reads it.
- Plan Validation round 1 asked how a lesson row gets an `outcome_id` when its report comes before completion. The `task_outcome_lessons` key stays `(outcome_id, repo_root, path)`. Phase 2 holds the lesson fields in the report until it attaches to an outcome row, so this phase's schema is unchanged.
- Tour demo tasks are excluded here, a repository finding the plan did not name; phases 2 and 3 inherit the exclusion through the classification.
- PR #2072 review, applied in revision 6 by the operator's decision:
  - The managed end route is a second writer of `done`, so both writers now call `recordCompletionOutcome` (step 7). That phase 2's attachment and phase 3's after-commit step need no second hook.
  - The classification reuses `retroSummary()` instead of re-implementing worthiness (step 5).
