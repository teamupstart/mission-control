# Phase 1. Shared ground

Builds sections 10.1 and 10.2 of [the plan](plan.md). [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

Every part of Mission Control that asks about a workflow asks one router, and the router asks the engine that owns the answer. For now that is always V1, so nobody sees a difference.

This comes first because a caller that still asked V1 about a V2 session would hear "no workflow" and carry on. Foreman, for example, would tell the session to open a pull request in the middle of a review.

## 2. Before you start

- **Needs:** the planning pull request, merged. No other phase.
- V1 changes almost daily. Work in small commits, one group of callers at a time, and merge soon.

## 3. Scope

**In:** the engine marker, names per engine, two SQL views, the port, V1's adapter, the router, per-engine lists in the Registry, and moving the callers.

**Out:** V2's tables, its flag, `submit_work`, and anything on screen. V1 behaves exactly as before. Code that only ever serves V1 runs keeps calling V1's manager: its run page, its run actions (`/api/workflow-runs/:id/...`), its evidence routes and `/api/sessions/:id/workflow-review`.

## 4. What the code looks like today

- `WorkflowManager` is used outside its folder in `routes.ts`, `index.ts`, `managed-episode-resume.ts`, `workflow-unstarted.ts`, `session-settings-specialized.ts`, `plans/publication.ts`, `hibernation/manager.ts`, `session-transfers/coordinator.ts`, `repo-setup/task.ts`, `ensembles/` and `home-dispatch/` (all under `src/server/`).
- Some files open V1's `WorkflowStore` themselves: `intent/proposals.ts`, `intent/read.ts`, `goal/relayed-amendment.ts`, `tasks.ts`, `plans/publication.ts` and `session-transfers/coordinator.ts`.
- SQL on V1's binding and run tables also sits outside that folder: three checkout cleanup holds in `tasks.ts`, the direct shipping guard in `db.ts` (`consumePromptedGeneration`), a check in `session-transfers/coordinator.ts`, and reads in `home-dispatch/reviewers.ts` and `achievements/sources/record-queries.ts`.
- In the Registry, `initializeWorkflowRuns` and `initializeWorkflowBindings` replace the whole list, and `registerWorkflowReset` holds a single hook. A second engine would erase the first.
- Workflow names are unique across the whole table (`idx_workflow_definitions_normalized_name`, created in the base schema). Archived workflows keep theirs.
- `buildApp` takes `workflows?: WorkflowManager`, and many tests pass only that.

## 5. Steps

1. **Mark the engine.** In `migrate()` in `db.ts`, add `engine TEXT NOT NULL DEFAULT 'v1'` and `copied_from TEXT` to `workflow_definitions` with `addColumn`. Drop the old name index by name and create a unique one on `(engine, normalized_name)`. Take the old index out of the base schema, which runs before `migrate()`. The `idx_workflow_bindings_active_note` replacement is the pattern to copy.
2. **Carry it.** Add `engine` and `copiedFrom` to `WorkflowDefinition`, and `engine` to `WorkflowSummary`. Both are optional on the wire, and a missing engine means `v1`. Add them to `SettingsBackupWorkflowDefinitionSchema` with defaults in the same commit: that schema is strict, and taking a backup parses through it.
3. **Compare names within one engine** in the store's create and rename, the restore's collision check, `workflowsForDisplay`, and `nextWorkflowName` in the builder.
4. **Add the views** `workflow_owners` and `workflow_open_runs` (section 6). Drop them before the base schema runs and create them as the last step of `migrate()`, so a later table rebuild never meets a view over it.
5. **Point the shared SQL at the views:** the three cleanup holds, the direct shipping guard, and the "is anything using it" check in `archiveWorkflowCas`.
6. **Write the port and V1's adapter** in `src/server/workflow-engines/` (`port.ts`, `v1-adapter.ts`). The interface is in the index, section 5.1. The adapter only forwards to `WorkflowManager`, and changes no behavior.
7. **Write the router** (`router.ts`) with the "Who answers" rule from the index, section 5.1. It takes V1 and an optional V2.
8. **Split the Registry's lists by engine.** `initializeWorkflowRuns(engine, runs)` and its binding twin replace only that engine's rows. Reset hooks are registered per engine, and the first one that refuses wins. Readers still get one joined list.
9. **Move the callers,** in this order, each as its own commit:
   - First, the V1-only routes go from `routes.ts` to a file of their own.
   - `index.ts`: start, stop, in-flight work, the after-work skill hooks (`afterWorkUnboundWrapup` only when nothing owns the session), away alerts, evidence eligibility, workflow names, ending a managed session, and the merge gate.
   - `routes.ts`: launch checks, assignment, completion claims, evidence registration, plan publication, binding routes and lists, the check on default workflows, run ownership checks, resume, and pull request writing with its policy route and edit hook.
   - The files that open `WorkflowStore` themselves. Each asks the router who owns the session, and reads V1's store only if V1 does. `isJudgedSession` matters most: without it, a changed request would apply to a V2 session without a card.
   - Hibernation, session transfers and reset.
   - Repository setup, Claude Code dispatch (`home-dispatch/`), the workflow choices in `session-settings-specialized.ts`, ensembles and local plan publication. These get the router too, and only their V1 path runs for now.
   - V1 only, so not in the port: `completionOperatorAnswers`, `inspectorLocalReview` and `reconcileDispatchedTaskWorkflows`.
10. **One owner per session.** V1's `bindDispatchedTaskWorkflow` and `createBinding` ignore a workflow whose engine isn't `v1`. Today they would bind it. All three ways V1 takes a session (`createBinding`, the ensembles' `externalBindingEligibility`, and reattaching) refuse one that another engine owns.
11. **Keep old call sites working.** When `buildApp` gets only a `WorkflowManager`, it wraps it in a router, so V1's tests stay as they are.
12. **Docs:** the [architecture](../../agent-guides/architecture.md), [change contract](../../agent-guides/change-contracts.md) and [database](../../database-and-migrations.md) guides.

## 6. Data and compatibility

| View | Columns |
|---|---|
| `workflow_owners` | `engine, binding_id, workflow_version_id, note_key, session_id, session_cwd, repo_root, trigger_mode, state`. No workflow id: built-in versions aren't rows, so a view can't look it up. An empty `repo_root` marks a task's main binding, as in V1's table |
| `workflow_open_runs` | `engine, run_id, binding_id, note_key, session_id, session_cwd, repo_root`, only for runs that aren't finished |

- Take the next schema version when you merge. It was 194 on December 29 and had moved the same day.
- An older browser ignores the new optional fields. An older daemon refuses the newer database, as it does today.
- If the upgrade test shows the views aren't safe, each engine writes its owners and open runs to one small shared table instead. The column names stay, so callers don't change.

## 7. Tests and checks

- `test/helpers/workflow-engine-port.ts` holds one set of tests that takes an engine. Here it runs on V1's adapter: ownership, launch checks, claims, reset, cancel, moving a conversation, run lists and the merge gate.
- `test/workflow-engine-router.test.ts` uses a fake second engine: each kind of id goes to the right engine, lists are joined, "wait" from either engine holds a merge, a claim for a task that names a workflow of the second engine is answered by that engine even when nothing is bound, V1 leaves a task that names a workflow of the second engine alone, and no session gets two owners.
- `test/workflow-engine-migration.test.ts` upgrades a database from the version before this change, with published workflows, bindings, open and finished runs, and a settings backup. `test/repo-setup-migration.test.ts` is the pattern.
- `test/workflow-engine-callers.test.ts` reads the source. It fails when a file that isn't on its short list imports `WorkflowManager` or `WorkflowStore`, or names V1's binding or run tables. The list has V1's own folder, the adapter, `db.ts`, the V1-only routes, settings backups, telemetry and the two readers phase 6 moves.
- Run those four, the V1 tests of every caller you moved, `test/workflow-db.test.ts`, `test/db-schema-commits.test.ts`, then typecheck, lint, konsistent, build and smoke. The full suites run in CI.

## 8. Done when

- V1's tests pass without edits.
- The port tests pass on V1's adapter.
- A database from the version before upgrades with all its workflows marked `v1`, and both views return its real owners and open runs.
- The caller test passes with nothing unexplained on its list.

## 9. What later phases rely on

The port and router, the two views and their column names, `engine` on every definition and summary, per-engine lists in the Registry, and the shared port tests. Later phases add V2's side. They don't add new direct calls to V1.

## 10. Audit

- The plan's first version refused a completion claim whenever a task's workflow had no owner. That would have changed V1, and made Foreman repeat a paid check. Now the claim goes to the engine of the workflow the task names, so nothing changes for V1. V2's answers are in phase 2.
- Binding, moving a session, after-work skills and pull request writing were missing from the plan's port. They are in the index now.
