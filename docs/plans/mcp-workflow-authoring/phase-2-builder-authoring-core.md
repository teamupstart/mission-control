# Phase 2: builder authoring core

Part of [phased-plan.md](phased-plan.md) for [plan.md](plan.md). It consumes contracts C1 to C3
from Phase 1 and creates C5 and C6. It also applies C8 to every builder change it makes.

## 1. Outcome

**In the builder.** While the preview flag is on, the builder shows the three new non-blocking
warnings and the workflow's `resumptionPolicy`. A check whose Command will report "unavailable" is
visible before it runs.

**In the library tool.** `validate` and `get_workflow` return the same warnings.

**Shared groundwork for Phase 3.** Duplicating a workflow has one shared definition. The three
rules that only the routes enforce today move into their managers, without changing any `/api`
response.

## 2. Entry criteria and dependencies

Phase 1 has merged: the flag, the route, `validate` and the layout module exist.

## 3. Scope and non-goals

**In scope:**
- the C5 warnings;
- the Graph and Pipeline validation rails;
- the read-only `resumptionPolicy` line;
- `workflowDuplicateInput`, with the builder switched over to it;
- the C6 manager refusals, with tests showing that `/api` is unchanged;
- documentation for the builder changes.

**Not in scope:**
- any MCP write;
- making `resumptionPolicy` editable;
- warnings in the store's own `validateDraft`, which drives publish and the Library list counts.

## 4. Repository findings and inherited contracts

- **Diagnostics today.**
  - `diagnostic()` (`src/shared/workflow-graph.ts` 167-171) always returns `severity: "error"`.
  - `WorkflowDiagnostic` (`src/shared/workflow.ts` 2421) already allows `"warning"`.
  - `valid` means "no errors" (`workflow-graph.ts` 460).
- **The rails.**
  - In Graph view, the heading is `Validation · {errorCount} error{s}` (`WorkflowProperties.tsx`
    516 and 729-734). `DiagnosticList` (369-386) does not tell severities apart.
  - In Pipeline view, `pipelineValidationSentences` (348-356) keeps only errors.
  - The builder's validation comes from `workflowDraftValidation` (`WorkflowLibrary.tsx` 135 and
    345).
- **Inputs the warnings need.**
  - Command views: `GET /api/workflow-commands` (`routes.ts` 3304) lists every slot, and
    `WORKFLOW_COMMAND_INTERPRETERS` (`workflow.ts` 3380) gives each slot's interpreter.
  - Offered slots: `useWorkflowCommandSlots` reads `local-inspector-opt-in`.
- **Where `resumptionPolicy` appears.**
  - It is shown only in Version history ("Repair resumption", `WorkflowVersionHistory.tsx` 64).
  - Its values are `auto` and `manual`. The default is `auto`, and a NULL column reads as
    `manual` (`workflow.ts` 2466-2481).
  - Settings are rendered by `WorkflowSettingsFields` (`WorkflowProperties.tsx` 253-337).
- **Duplicate.**
  - `useWorkflowDraft.duplicate` (`useWorkflowDraft.ts` 436-462) posts the name, description,
    draft, `completionPolicy`, `resumptionPolicy` and `bindingDefaults`, and sets
    `evidenceReadinessPolicy: "off"`.
  - The name comes from `nextWorkflowName` (`WorkflowLibrary.tsx` 74-88 and 627-635).
- **The three route-only rules.**
  - The task-kind default refusal is at `routes.ts` 3410-3415 (archive) and 3438-3443 (delete).
    It returns 409 with an `error` string.
  - The judge-repair gate is at 3396-3399 and returns 404 through `disabledFeatureResponse`.
  - The repository-access gate is at 2893 (create, only when access is `read`) and 2957
    (always). Both return 403 with an `error` string.
  - No manager or store repeats any of these checks.

## 5. Implementation steps

1. **Warning codes.**
   - Append `check_command_unconfigured`, `check_slot_not_offered` and
     `published_snapshot_outdated` to `WORKFLOW_DIAGNOSTIC_CODES`.
   - Add a comment marking the list append-only.
   - Add a warning builder beside `diagnostic()`.
2. **Validation inputs.** Extend `WorkflowGraphValidationInput` with three optional fields (C5):
   - `commands?`: an array of `{slot, interpreter, hasDefaultCommand, overrideCount}`;
   - `offeredSlots?`: an array of slot names;
   - `staleSnapshots?`: an array of `{kind: "persona" | "session_action", sourceId, name}`.

   What each warning needs:
   - `check_command_unconfigured` is emitted for a check node whose slot uses the `exit_code`
     interpreter and has neither a default command nor an override. It carries that node's
     `nodeId`.
   - `check_slot_not_offered` is emitted for a check node whose slot is missing from
     `offeredSlots`. It also carries the `nodeId`.
   - `published_snapshot_outdated` is emitted once per stale snapshot, with no `nodeId`. The
     message names the Persona or Action.
   - Leaving an input out turns its warning off.
3. **Stale snapshots.** Add a shared helper, `staleSnapshotsOf(version, personas, actions)`. It
   builds the third input from the current published version, using
   `personaSnapshotIsOutdated` and `sessionActionSnapshotIsOutdated`.
4. **Library route.** In `src/server/workflows/library-mcp.ts`, `validate` and `get_workflow`
   pass all three inputs:
   - the commands from `WorkflowCommandManager.list()`;
   - the offered slots from `featureEnabled`;
   - the stale snapshots for the workflow's current version.

   Each diagnostic gets a `stage` and `member` locator when the draft projects to a pipeline.
5. **Builder.** In `WorkflowLibrary.tsx`, pass the inputs only while `workflow-mcp-authoring` is
   on (C8):
   - the commands from `GET /api/workflow-commands`, through the existing web API module;
   - the offered slots from `useWorkflowCommandSlots`;
   - the stale snapshots from the current version, fetched from
     `GET /api/workflows/:id/versions/:version` when one exists.
6. **Graph rail.**
   - The heading becomes `Validation · N errors · M warnings`, with the warnings part only
     when M is above 0.
   - Each warning entry is labelled "Warning".
   - With no errors, "Ready to publish." stays and the warnings follow it.
7. **Pipeline view.** `pipelineValidationSentences` lists the warnings after the errors.
8. **Repair resumption.** In `WorkflowSettingsFields`, while the flag is on, add a read-only row
   "Repair resumption". It reads "Resumes automatically" for `auto` and "Waits for a manual
   resubmit" for `manual`, with the note "Sessions and the API can change this."
9. **Shared duplicate.** Add `workflowDuplicateInput(source, name)` to `src/shared/workflow.ts`.
   - It returns `{input, evidenceReadinessReset}`, where `input` is the exact body
     `useWorkflowDraft.duplicate` sends today.
   - `evidenceReadinessReset` is true when the source policy was not `off`.
   - Make `useWorkflowDraft.duplicate` call it. The UI keeps `nextWorkflowName` for the name.
10. **Manager refusals (C6).**
    - `WorkflowManager.archive` and `remove` return reason `kind_default` with the kinds.
      `WorkflowManager` takes a `kindDefaults(workflowId)` dependency, built from
      `kindsDefaultingToWorkflow` (`src/shared/task.ts` 901) as `routes.ts` 3143 does.
    - `setBuiltinRoundLimit` returns `flag_disabled` for a `judgeRepairPolicy` while
      `workflow-judge-repair-limits` is off.
    - `PersonaManager.create` and `setRepositoryAccess` return `flag_disabled` under today's
      `persona-repository-access` conditions.
    - Each route maps the reason back to today's exact status and body, and its inline check is
      deleted.
11. **Docs.** In `docs/library-and-line.md`, describe the warnings in the rail and the read-only
    Repair resumption row, and say that both need the preview flag.

## 6. Data, API and compatibility

- Nothing is persisted.
- `/api` responses are byte-for-byte unchanged, and a test pins each one.
- The diagnostic code list only grows by appending.
- Builds with the flag off render exactly what they do today.

## 7. Tests and verification

**Unit tests:**
- `test/workflow-graph-warnings.test.ts`:
  - each warning appears, with and without its input;
  - `valid` is unchanged when warnings are present.
- `test/workflow-duplicate-input.test.ts`:
  - parity with today's body, for a custom workflow and for a built-in;
  - `evidenceReadinessReset`.
- `test/workflow-manager-refusals.test.ts`:
  - each C6 reason from the manager;
  - each `/api` route still returns today's status and body.

  Phase 3 extends this file to MCP.

**Integration tests:** extend `test/mcp-workflow-library-reads.test.ts` so that `validate` and
`get_workflow` return each warning, with its locator.

**E2E specs** (fake fixtures, no `data-testid`):
1. `e2e/specs/workflow-builder-warnings.spec.ts`:
   - create a workflow through `POST /api/workflows` with a `test` check node whose slot has no
     command;
   - with the flag on, the Graph rail reads "1 warning" and shows the message, and Pipeline view
     lists it;
   - with the flag off, neither shows it.
2. `e2e/specs/workflow-resumption-policy.spec.ts`:
   - with the flag on, Workflow settings show "Repair resumption" and "Resumes automatically";
   - with the flag off, the row is absent.

**Commands:**
- `npm run typecheck`, `npm run lint` and `npm run konsistent`;
- `npm run build` and `npm run smoke`;
- the files above;
- the two specs, run with `npx playwright test <spec>` after the build.

## 8. Merge and exit criteria

- Warnings show in both rails and through MCP while the flag is on, and nowhere while it is
  off.
- The duplicate button still produces the same body.
- The three rules live in the managers, and every `/api` response is unchanged.

## 9. Downstream handoff

**Phase 3 relies on:**
- `workflowDuplicateInput`;
- the C6 manager reasons;
- the warnings in `validate`.

**Phase 4 relies on:**
- the `flag_disabled` round-limit reason;
- the warnings, for the publish card.

**Phases 3 and 4 must not:**
- move a C6 rule back into a route;
- make the store's `validateDraft` emit warnings.

## 10. Cross-phase audit record

- **MCP half of the parity test:** this phase pins `/api`, and Phase 3 adds the MCP comparison
  for archive, delete and repository access. Phase 4 adds it for the judge-repair round limit,
  because that is where those writes first exist.
- **E2E ownership:** this phase owns specs 1 and 2, which set up through `/api`. Spec 3, which
  needs an MCP-authored workflow, belongs to Phase 3.
- **Flag gating (index decision 2):** each builder addition renders only while the flag is on.
