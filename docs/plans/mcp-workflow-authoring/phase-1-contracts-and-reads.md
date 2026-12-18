# Phase 1: contracts and reads

Part of [phased-plan.md](phased-plan.md) for [plan.md](plan.md). Contracts C1 to C5 and C8 are
defined in the index. This phase creates C1 to C4. It creates the `workflow-mcp-authoring` flag
that C8 gates on, and the `validate` operation that C5's warnings later reach.

## 1. Outcome

A session with the preview flag on can call one new MCP tool, `workflow_library`, to:

- discover operations with `describe`;
- list and read workflows and their published versions, built-ins included;
- read Personas, Session Actions and the Command catalog;
- validate a stored draft or a candidate draft, and get structured errors.

Nothing is written. A later phase adds each write operation by appending it to the registry.

## 2. Entry criteria and dependencies

- The planning session's pull request has merged, so the paths above resolve on the default
  branch.
- There are no phase prerequisites.

## 3. Scope and non-goals

**In scope:**
- the preview flag;
- the tool registration and the daemon route;
- the operation registry and `describe`;
- every read operation in the source plan's operations table: `describe`, `list_workflows`,
  `get_workflow`, `get_version`, `validate`, `list_personas`, `get_persona`,
  `list_session_actions`, `get_session_action` and `list_commands`;
- the shared layout module and the draft-input resolver;
- `PersonaManager.uses`;
- Copilot read tags;
- documentation for reading.

**Not in scope:**
- `get_proposal`, which Phase 4 adds;
- any write;
- warnings, which come in Phase 2;
- builder UI changes;
- version attribution.

## 4. Repository findings and inherited contracts

- **Tool registration.**
  - Tools register through the wrapped `server.registerTool` in `src/mcp/server.ts` (400-419).
  - They forward with `http(path, "POST", input, true)`, which sends the machine token, the
    caller credential and the `mcp` surface and `agent` actor headers.
  - The name must be a string literal, because `test/mission-mcp.test.ts` (225) scrapes
    `registerTool("...")`.
- **Smoke check.** `npm run smoke` (`scripts/smoke-bundles.mjs` 430-520) compares `tools/list`
  with the quoted names in `MISSION_MCP_TOOLS` (`src/server/mission-mcp.ts` 64).
- **Caller checks.** `callerFor` in `src/server/workflows/mcp.ts` (27-33) checks the machine
  token, giving 401, and `sessionControlCaller`, giving 403 with no code. Export it, reuse it
  rather than copy it, and map its 403 to `caller_required`.
- **Result size.** The stdio size guard is `WORKFLOW_RUN_MCP_RESULT_MAX_BYTES` in
  `src/mcp/server.ts` (422-435), and is not exported. Move it next to
  `workflowRunTooLargeResult` in `src/shared/workflow-mcp.ts`, so the client and the daemon
  route share it.
- **Flags.**
  - Entries live in `FEATURE_FLAGS` in `src/shared/feature-flag-registry.ts` (189), each with an
    exported id constant.
  - The daemon checks a flag with `featureEnabled(id)` (`src/server/feature-flags/index.ts` 93).
  - `sessionSetting` is `"read-write"` or a refusal sentence.
- **Per-action tags.** `MISSION_MCP_PER_ACTION_TOOLS` (`src/shared/mission-mcp-calls.ts` 24)
  maps a tool to the field whose value forms the `tool:action` tag.
- **Layout.**
  - `autoLayoutWorkflow` (`src/web/workflows/WorkflowCanvas.tsx` 336-377) is pure, but lives in
    a module that imports React.
  - Its literals (60, 280, 170) equal `LAYOUT` in `src/shared/workflow-stages.ts` (209).
  - Its only caller is `WorkflowLibrary.tsx` (1049).
- **Snapshot staleness.** `personaSnapshotIsOutdated` and `sessionActionSnapshotIsOutdated`
  already exist in `src/shared/workflow.ts`.
- **Data behind `PersonaManager.uses`.**
  - A resident's Persona is in `resident_profile_revisions.settings_json`
    (`ResidentPersonaSectionSchema`, `src/shared/residents.ts` 136).
  - A task's Persona is in `tasks.persona_id`.
  - `TASK_STATUSES` is in `src/shared/types.ts` (2383).

## 5. Implementation steps

1. **Flag.** Add `workflow-mcp-authoring` (`WORKFLOW_MCP_AUTHORING_FLAG_ID`) as a `preview`
   entry. Its `sessionSetting` is a refusal sentence, so only the operator can change it.
2. **Byte limit.** Move `WORKFLOW_BODY_MAX_BYTES` from `src/server/routes.ts` (1064) into
   `src/shared/workflow.ts` beside `WORKFLOW_LIMITS`, and import it back into `routes.ts`.
3. **Layout.** Create `src/shared/workflow-layout.ts`:
   - move `autoLayoutWorkflow` there unchanged in behavior, on `LAYOUT`;
   - add `layoutMissingPositions(graph, previous)`, which keeps each existing position, gives a
     node that existed in `previous` its old position, and puts each new node on the next free
     grid cell;
   - point `WorkflowLibrary.tsx` at the new module;
   - fix the comment at `workflow-stages.ts` 208, which names the wrong function.
4. **Registry.** Create `src/shared/workflow-library-mcp.ts`, browser-safe with no `node:`
   imports:
   - `WORKFLOW_LIBRARY_OPERATIONS` (C1) with the read entries;
   - `renderLibraryDescribe(operation?)`, using `z.toJSONSchema`;
   - the compact result types;
   - `resolveWorkflowDraftInput` (C3).

   `resolveWorkflowDraftInput` behaves as follows:
   - **Stages:** map them onto `projectStages(current)`, keeping `nodeId`s, then call
     `compileStages(pipeline, current)`.
   - **Graph:** fill edge ids with `${source}~${port}~${target}~${port}`, then call
     `layoutMissingPositions`.
   - **Flattening guard:** refuse `stages` on a draft with stage blockers unless
     `confirmReplaceGraph` is set.
   - **Both given:** refuse `stages` and `graph` together.

   Every collection carries a `.max` bound, so `test/request-collection-bounds.test.ts` holds.
5. **Persona uses.** Add `PersonaManager.uses(personaId)` (C4).
6. **Route.** Create `src/server/workflows/library-mcp.ts` with
   `registerWorkflowLibraryMcpRoute(app, deps)`, and mount it in `routes.ts` beside
   `registerWorkflowMcpRoutes` (2703).
   - It follows the C2 order, and parses the body with `parseBody`, as the
     `repository/parse-request-body` lint rule requires.
   - Read handlers project from the store and managers:
     - workflow lists are sorted by name and paged by cursor;
     - `get_workflow` returns the compact draft through `projectStages` and `stageBlockers`,
       diagnostics from `WorkflowManager.validate`, usage (bindings and task-kind defaults), and
       the newest 10 version metadata;
     - `get_version` marks each snapshot with the existing staleness helpers;
     - `list_commands` reports each slot as offered or not, using `local-inspector-opt-in` for
       `inspector`.
   - Results larger than the stdio budget return `library_result_too_large` (413).
7. **Tool.** Register `"workflow_library"` in `src/mcp/server.ts` with the C1 schema and a
   description under 600 bytes. Check the byte bound on the client side before forwarding. Add
   the tool to `MISSION_MCP_TOOLS` and `workflow_library: "operation"` to
   `MISSION_MCP_PER_ACTION_TOOLS`.
8. **Copilot.** Add every read tag (`workflow_library:describe` and the others) to
   `COPILOT_MISSION_MCP_TOOLS`.
9. **Docs.**
   - In `docs/workflows.md`, replace "Workflow definition and Persona authoring remain in the
     Library" (line 121) with a link to a new section, "Workflow authoring through MCP". That
     section covers the tool, `describe`, the read operations and the errors, and says writes
     are coming. Link the section from "Workflow drafts and published versions" (line 587).
   - Add the flag to `docs/feature-flags.md`.
   - Run `npm run copilot-knowledge`.

## 6. Data, API and compatibility

- Nothing is persisted and there is no migration.
- The `/api/workflows*` shapes do not change.
- The `WORKFLOW_BODY_MAX_BYTES` value does not change.
- `autoLayoutWorkflow` output is identical before and after the move. A unit test pins it on a
  fixture graph.

## 7. Tests and verification

**New unit files:**
- `test/workflow-library-registry.test.ts`:
  - every entry has a schema, a gate, a summary and an example;
  - `describe` output is deterministic.
- `test/workflow-layout.test.ts`:
  - `autoLayoutWorkflow` parity;
  - `layoutMissingPositions` keeps positions and never overlaps.
- `test/workflow-draft-input.test.ts`:
  - ids are preserved;
  - `graph_only_draft`;
  - both inputs given;
  - edge ids are filled.

**Extended contract files:**
- `test/mission-mcp.test.ts`:
  - the tool is listed;
  - its serialized `tools/list` definition is at most 1.5 KB;
  - the definition is unchanged when a fixture appends an operation.
- `test/request-collection-bounds.test.ts`.
- `test/copilot-tool-gate.test.ts`: read tags are allowed on wake turns.

**New integration file:** `test/mcp-workflow-library-reads.test.ts`, built on the
`test/mcp-workflow-actions.test.ts` harness. It covers:
- each read, for a custom workflow and for a built-in;
- `caller_required` without a credential;
- `flag_disabled`;
- `invalid_input`, with issue paths;
- a too-large result;
- `inUse` for a resident, an open task and a failed task;
- a candidate `validate` with stages, and with a graph that has no positions.

**Commands:**
- `npm run typecheck`, `npm run lint` and `npm run konsistent`;
- `npm run build` and `npm run smoke`;
- the files above, run with `node --test --import ./test/setup-state.mjs --import tsx <file>`.

## 8. Merge and exit criteria

- With the flag on, every read operation works through stdio.
- With the flag off, every call from a signed caller returns `flag_disabled`, and the tool is
  still listed.
- The smoke check passes.
- The builder's Auto-layout button behaves as before.

## 9. Downstream handoff

Later phases may rely on all of the following, and must not change any of it:

- the C1 input schema and description;
- the C2 route, check order and envelope;
- `resolveWorkflowDraftInput` and the layout functions (C3);
- `PersonaManager.uses` (C4);
- the compact projection shapes returned by `get_workflow` and `get_version`. Later phases may
  add fields to them, but not rename or remove any.

Phase 2 adds the warning inputs to `validate`. Phases 3 and 4 append operations.

## 10. Cross-phase audit record

- **Placed here (index decision 3):** the layout module and the draft-input resolver, because
  `validate` accepts candidate drafts; and `personaUses`, because `list_personas` reports
  `inUse`.
- `operation` is a bounded string rather than an enum, so the tool's definition stays fixed
  (index decision 1).
- Checked against Phases 2 to 4: none of them redefines the route, the envelope or the resolver.
