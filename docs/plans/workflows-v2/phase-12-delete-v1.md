# Phase 12. Delete V1

Builds the last step of section 15 of [the plan](plan.md). [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

One workflow engine. V1's code, screens, tables, settings, flags and tools are gone, about 108,000 lines, and nothing you use changes.

## 2. Before you start

**Needs:** phase 11, no open V1 run, and V1's kept runs expired (45 days here after the last one ended). This task waits in the backlog until you start it.

**First, check this file** against the code, as in phase 10. V1 keeps changing until phase 11, so make the lists below again from the code instead of trusting them.

## 3. Scope

**In:** saving old runs, moving shared code out, deleting V1, dropping its tables, and removing the V1 and V2 labels. Also people who skip phase 11's release, or restore an old settings backup.

**Out:** renaming V2. Its folders, tables and routes keep their names, because stored data and links use them.

## 4. What the code looks like today

Counted on December 29, 2026.

- V1's folders hold code the whole app uses: `useWorkflowRoute.ts` (the app's only router), `pipeline-bits.tsx`, `commit-id.ts`, `check-env.ts`, `check-lease.ts`, `feedback.ts`, `graph-fingerprint.ts`, `session-redaction.ts` and `builtin-personas.ts`. `library.ts` lists only what V2 uses, not these.
- About 60 server files, 44 browser files, 3 scripts and `src/repository-mcp` import something from V1's folders.
- 55 tables start with `workflow_`. Six stay: definitions, versions, Commands, Command overrides, built-in round limits and authoring proposals. V1 also has code outside its folders, such as `delivery-ledgers.ts`.

## 5. Steps

Keep these as separate commits, in this order. The app builds after each.

1. **Move what must survive** to folders of its own: the shared files above, and everything behind `library.ts`. Nothing else in this commit.
2. **Save old runs.** Your runs have expired by now, but someone else's may not have. At the first start, write every V1 run still kept to a JSON file under `workflow-v1-runs/` in the state folder. If one can't be written, V1's tables stay for now, the daemon starts anyway, and Settings says so.
3. **Delete its edges:** the routes under `/api/workflow-runs/:id` and V1's session and MCP routes; the tools `submit_workflow_evidence` and `trigger_workflow_action`; the settings `completionPolicy`, `evidenceReadinessPolicy`, `resumptionPolicy`, `optionalForRecovery`, `autoSubmitUnstartedWorkflows` and `inbox.workflowRuns`; and V1's built-in workflows.
4. **Delete V1's engine and screens:** `src/server/workflows/`, V1's files in `src/web/workflows/` and `src/shared/`, the V1 adapter, their tests and browser specs. Callers use V2's port directly, the SQL that used the two views reads V2's tables, and the router goes. Move phase 11's conversion to `src/server/workflows-v2/from-v1.ts`.
5. **Drop the tables** in a step of its own, after `migrate()` and after the save, so it can wait for the next start if the save failed. First run phase 11's move if it never ran on this machine, even when the save failed. A V1 run that is still open is saved like the others, and its session is bound to the copy, which reviews it again. Point finished tasks at the copies, so their cards keep a workflow name. Then drop the 49 tables, the two views, and V1's rows in the tables that stay. V1's tables also leave the base schema, and their old upgrade steps run only on a database that still has them. V1's Command checkouts (`CHECK_WORKTREES_DIR`) go through the existing cleanup.
6. **Flags.** Remove V1's seven: `foreman-workflow-auto-submit`, `workflow-inbox-cards`, `workflow-inbox-stage-ledger`, `workflow-infrastructure-auto-retry`, `workflow-session-recovery`, `workflow-decision-recording` and `local-inspector-recovery`. Add the ids to `RETIRED_FEATURE_FLAG_IDS`. Phase 11 already removed `workflows-v2`.
7. **Old settings backups** still restore. `from-v1.ts` converts their V1 workflows.
8. **Text.** The V1 and V2 labels and V2 next to V1 go. The skills `html-plans` and `phased-plan`, and the repository's agent memory, name only `submit_work`. Replace V1's guides with V2's, then regenerate the generated files.

## 6. Data

The schema version goes up, so an older version can't open the database afterwards, as with every schema change. The saved JSON files are the only copy of old V1 runs.

## 7. Tests and checks

- An upgrade from the last release with V1 runs still kept, with none, and with a folder that can't be written. An upgrade from the release before phase 11, with an open V1 run.
- An old settings backup with V1 workflows restores as V2.
- A source check that nothing names a V1 table, route, tool, setting or flag, except saving and dropping old runs, `from-v1.ts`, the old upgrade steps in `db.ts` and the retired flag list.
- V2's tests and browser specs pass unedited, apart from labels. The full suites run in CI.
- Then typecheck, lint, konsistent, build, smoke, and `npm run package`, because the bundle changes a lot.

## 8. Done when

- The source check finds nothing.
- An upgraded copy of this machine's database starts, and shows the same workflows, missions and V2 runs as before.
- The app has one Runs page, one builder and one set of built-in workflows.

## 9. What later work relies on

One engine in `src/server/workflows-v2/`, its port, and the closed lists that keep it small.

## 10. Audit

- `read_workflow_command_output` and `configure_workflow_command` stay, because phase 4 made them work for V2.
- The plan said the code behind `library.ts` is what must survive. App-wide files in V1's folders aren't in it, so step 1 moves both.
