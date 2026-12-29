# Phase 6. The rest of Mission Control

Builds the rows of section 10.3 of [the plan](plan.md) that are still missing after phase 5. [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

V2 works everywhere V1 does: local plans, ensembles, moving a session to a terminal, putting it to sleep, repository setup, Claude Code dispatch, `mctl`, and the tools agents use to look at runs.

## 2. Before you start

**Needs:** phase 5. Phases 4, 7 and 9 can be built at the same time.

**Nothing to settle first.** Each part is small, and separate from the others. Work in one commit per row of the table in section 5.

## 3. Scope

**In:** the rows below.

**Out:** the dashboard's own screens (7), the built-in V2 workflows and the default switch (8), and any change to how these parts work with V1.

## 4. What the code looks like today

- Phase 1 already sends these parts to the router, but only their V1 path has run. Until now V2 answers "not yet" for local plans, ensembles, moving and sleeping.
- `plans/publication.ts` reads V1's submission and compares the evidence with the saved plan word for word. Its receipts store a `submissionId`.
- An ensemble hands its winner over through four calls (`EnsembleWorkflowHandoffDeps`), and expects the checkout to still be at the winner's commit.
- `matchChoice` in `src/cli/present/choices.ts` refuses a name that two workflows share.
- `home-dispatch/workflow-band.ts` and `reviewers.ts` draw a run's stages from V1's details and tables.
- Changing the request during a V1 run offers **Apply to this run**, because V1 freezes the request.

## 5. Steps

| Part | What to build |
|---|---|
| Local plans | At the start of a round, attach the saved revision's Markdown as evidence, marked with its plan and revision. `localWorkflowCompatible` accepts a V2 workflow with no commit or pull request step. Publishing needs a V2 run that finished (Passed, with notes, or Accepted) and whose last round had the approved revision. The receipt's `submissionId` holds the round's id. If a newer revision is approved after the run finished, the plan's status says to press **Review again** |
| Ensembles | V2's version of the four calls, picked by the workflow version's id. `resolveEnsembleWorkflowVersion` at launch and `externalRestoreIssue` on a retry ask the router too. The first round starts at once, with a summary that names the ensemble. The ensemble still resets the winner to its commit first. V2 compares nothing with it. `started_by` keeps the ensemble's key, so a restart finds the same run |
| Continue in terminal, sleep and wake | V2's `WorkflowMovePort`. A session isn't put to sleep while its run is open. When it moves, the binding, open card and waiting messages move in the caller's transaction |
| Recurring missions, task sources | They already work through `launchBlock`. Check that a mission with a V2 workflow runs on schedule, and that saving one with an unknown workflow says so |
| Repository setup | `repoSetupWorkflowId` asks the router whether the ship default opens a pull request, so a V2 one is accepted |
| Claude Code dispatch, `mctl` | List V2 workflows while the flag is on, as "Name (V2)" with a slug that ends in `-v2`, so the two never clash. The status band and `run-watch` use V2's stages and `label`. Move the SQL in `reviewers.ts` behind the router |
| Agents' run tools | `list_workflow_runs` lists both engines. `trigger_workflow_action` says V2 runs don't need it. (Phase 2 does `get_workflow_run`, and phase 4 the two Command tools) |
| Changing the request | A card about a changed request says it applies from the next round. **Apply to this run** isn't offered for V2 |
| Telemetry, achievements, alerts | V2 reports today's run, round, review and finding events with its engine. The Workflow author achievement counts V2 runs. Away alerts use the run list's `label`, and V2's `repeatOffenders` |

Then open the three doors marked 6 in the index's section 5.5, take `reviewers.ts` and the achievements file off phase 1's caller list, and update `docs/managed-plans.md`, `docs/ensembles.md`, `docs/sessions.md` and `docs/workflows-v2.md`.

## 6. Data

No schema change. The plan's identity goes in the evidence row's `item_key`, and the ensemble's in the round's `started_by`. Receipts and hand-overs made with V1 stay valid.

## 7. Tests and checks

- `test/workflow-v2-local-plan.test.ts`: publish after a finished run, refuse after a stopped one, a newer revision during and after a run.
- `test/workflow-v2-ensemble.test.ts`: hand over, restart in the middle, and a winner whose checkout has moved on.
- `test/workflow-v2-move.test.ts`: move during each state, with an open card and with a message waiting.
- `test/workflow-v2-surfaces.test.ts`: two workflows with the same name in Claude Code dispatch and `mctl`, and each agent tool on a V2 run.
- The shared port tests cover `move` on both engines now.
- Browser spec `workflows-v2-integrations.spec.ts`: a local plan is approved, reviewed and published on V2, and a session with an open run continues in a terminal.
- The existing tests of each part pass unedited for V1. Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- Every row of the plan's section 10.3 has a test on a V2 run, in this phase or an earlier one. The Command tools (4) and settings backups (8) may follow. List them in the pull request.
- No door in the index's section 5.5 is still closed, except those of phases 4 and 7 if they haven't merged.

## 9. What later phases rely on

Phase 8 may point every kind of task at V2, local plans included. Phase 11 may move missions, queued tasks and ensembles without new code in them.

## 10. Audit

- Reading a run with `get_workflow_run` moved to phase 2, because phase 2's shortened findings point to it.
- Names in the dashboard's pickers are phase 7's. This phase covers only lists outside the dashboard, so the two can merge in any order.
