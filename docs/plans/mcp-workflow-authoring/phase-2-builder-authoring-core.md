# Phase 2: builder authoring core

Part of [phased-plan.md](phased-plan.md) for [plan.md](plan.md). It consumes contracts C1 to C3
from Phase 1 and creates C5 and C6. It also applies C8 to every builder change it makes.

## 1. Outcome

**In the builder.** While the preview flag is on, the builder shows the three new non-blocking
warnings and the workflow's `resumptionPolicy`. A check whose Command will report "unavailable" is
visible before it runs.

**In the library tool.** `validate` and `get_workflow` return the same warnings.

**Shared groundwork for Phase 3.** Duplicating a workflow has one shared definition. The three
rules that only the routes enforce today become standalone checks that the managers call, and
the workflow summary refresh moves from the routes into the managers' post-write effects. No
`/api` response changes.

## 2. Entry criteria and dependencies

Phase 1 has merged: the flag, the route, `validate` and the layout module exist.

## 3. Scope and non-goals

**In scope:**
- the C5 warnings;
- the Graph and Pipeline validation rails;
- the read-only `resumptionPolicy` line;
- `workflowDuplicateInput`, with the builder switched over to it;
- the C6 rule checks and the catalogs' post-write effects, with tests showing that `/api` is
  unchanged;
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
- **Summary refresh.**
  - After every Persona or Session Action write, the route calls
    `workflows?.refreshSummaries()` (`routes.ts` 2895-3087). The resident hook does the same
    after `personas.announce` (`routes.ts` 2122). The managers never do.
  - `PersonaManager` publishes every write through its private `publish` (`personas.ts`
    445-458), and a write committed elsewhere through `announce` (441).
    `SessionActionManager` publishes `session_action_upsert` inline (`session-actions.ts` 78
    and 83).
  - Both managers are constructed before `WorkflowManager` (`index.ts` 600-718), so they cannot
    take it as a constructor argument.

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
10. **Rule checks (C6).** Add `src/server/workflows/authoring-rules.ts` with one standalone
    check per rule, each returning a refusal or null. Flags are read through `featureEnabled`.
    - `kindDefaultRule(workflowId, kindDefaults)` returns reason `kind_default` with the kinds.
      `WorkflowManager` takes a `kindDefaults(workflowId)` dependency, built from
      `kindsDefaultingToWorkflow` (`src/shared/task.ts` 901) as `routes.ts` 3143 does, and
      passes it in.
    - `judgeRepairRule(change)` returns `flag_disabled` for a `judgeRepairPolicy` while
      `workflow-judge-repair-limits` is off.
    - `repositoryAccessRule(operation, repositoryAccess)` returns `flag_disabled` under today's
      `persona-repository-access` conditions: on create only when access is `read`, and always on
      a set.
    - `WorkflowManager.archive` and `remove`, `setBuiltinRoundLimit`, and `PersonaManager.create`
      and `setRepositoryAccess` call their check before writing.
    - Each route maps the reason back to today's exact status and body, and its inline check is
      deleted.
11. **Catalog post-write effects (C6).**
    - Add `SessionActionManager.announce(action)`, which publishes `session_action_upsert` for a
      write committed elsewhere, as `PersonaManager.announce` already does. Route the Action
      manager's own upserts through one private publish path.
    - Give both managers a `setCatalogChangeListener(fn)`. Each manager's private publish path
      and its `announce` call the listener once, after their upserts. That covers create,
      update, archive, repository access, import, reimport and reset.
      `PersonaManager.refreshExecution` is not a write and does not call it.
    - In `index.ts`, once `WorkflowManager` exists, set both listeners to
      `workflows.refreshSummaries()`.
    - Delete the 11 route calls to `refreshSummaries()`. The resident hook's `publishPersona`
      becomes `personas.announce(persona)` alone.
    - The events and their order are unchanged: the upsert, then one `workflow_upsert` per
      workflow.
12. **Docs.** In `docs/library-and-line.md`, describe the warnings in the rail and the read-only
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
  - each `authoring-rules.ts` check on its own, with the flag on and off;
  - each C6 reason from the manager;
  - each `/api` route still returns today's status and body.
- `test/workflow-catalog-effects.test.ts`:
  - a Persona or Action write through its manager, with no route involved, publishes its
    upsert and then one `workflow_upsert` per workflow;
  - `announce` does the same for a write committed elsewhere;
  - `/api` Persona and Action writes publish the same events, in the same order, as before.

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
- The three rules live in `authoring-rules.ts` and are called from the managers, and every
  `/api` response is unchanged.
- The summary refresh runs from the managers' post-write effects, and no route calls it.

## 9. Downstream handoff

**Phase 3 relies on:**
- `workflowDuplicateInput`;
- the C6 manager reasons;
- the managers' post-write effects, which refresh summaries after every Persona and Action
  write;
- the warnings in `validate`.

**Phase 4 relies on:**
- `judgeRepairRule` and `repositoryAccessRule`, which its card request and `persist` call;
- `PersonaManager.announce` and `SessionActionManager.announce`, which its `publish()` calls;
- the warnings, for the publish card.

**Phases 3 and 4 must not:**
- move a C6 rule back into a route, or restate one outside `authoring-rules.ts`;
- call `refreshSummaries()` themselves;
- make the store's `validateDraft` emit warnings.

## 10. Cross-phase audit record

- **MCP half of the parity test:** this phase pins `/api`, and Phase 3 adds the MCP comparison
  for archive, delete and repository access. Phase 4 adds it for the judge-repair round limit,
  because that is where those writes first exist.
- **E2E ownership:** this phase owns specs 1 and 2, which set up through `/api`. Spec 3, which
  needs an MCP-authored workflow, belongs to Phase 3.
- **Flag gating (index decision 2):** each builder addition renders only while the flag is on.
- **Rules as standalone checks (revision 4, Inspector finding on the plan's pull request):** a
  card never calls a manager write method, so C6 exports each rule from `authoring-rules.ts`.
  The manager methods, Phase 4's card request and its `persist` all call the same check.
- **Summary refresh (revision 4, same review):** the refresh moved from 11 route handlers into
  the managers' post-write effects. Phase 3's dispatch and Phase 4's `publish()` therefore get it
  without calling it.
