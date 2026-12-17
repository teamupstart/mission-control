# Phase 3: direct writes and audit

Part of [phased-plan.md](phased-plan.md) for [plan.md](plan.md). It consumes C1 to C6 and
creates C7 and C9. It applies the Phase 3 side of C10.

## 1. Outcome

A session with the flag on can do these directly through `workflow_library`:

- create, duplicate, edit, delete, archive and restore custom workflows;
- create Personas, and edit Personas that are not in use;
- create, edit and archive custom Session Actions.

Every write:

- goes through the same managers as the Library;
- checks revisions;
- refreshes an open builder;
- leaves a `workflow_library_write` audit event;
- records a telemetry action.

## 2. Entry criteria and dependencies

Phase 2 has merged, which provides `workflowDuplicateInput`, the C6 manager reasons, the
managers' post-write effects and the warnings.

## 3. Scope and non-goals

**In scope.** These registry entries, all with gate `direct`:
- `create_workflow`, `duplicate_workflow`, `update_workflow` and `delete_workflow`;
- `archive_workflow` and `restore_workflow`;
- `create_persona`, `update_persona`, `archive_persona` and `set_persona_repository_access`;
- `create_session_action`, `update_session_action` and `archive_session_action`.

**Also in scope:**
- the audit helper and the telemetry table;
- Copilot write tags;
- documentation.

**Not in scope:**
- publishing, round limits, `reset_session_action` and `get_proposal`, which Phase 4 adds;
- cards of any kind. Until Phase 4, an in-use Persona edit and an edit of `builtin:grill` are
  refused, as C10 says.

## 4. Repository findings and inherited contracts

- **Workflow writes.** `WorkflowManager.create`, `update`, `archive`, `unarchive` and `remove`
  (`manager.ts` 1582-1638) call the store's CAS writes. They publish `workflow_upsert` and
  `workflow_remove` themselves. That is how an open builder already reloads a clean draft and
  shows the conflict banner on a dirty one (`useWorkflowDraft.ts` 117-130 and 288-297).
- **Persona writes.** The `PersonaManager` methods (`personas.ts`) are:
  - `update(id, {expectedRevision, ...})`;
  - `archive(id, expectedRevision)`;
  - `setRepositoryAccess(id, {expectedAccessRevision, repositoryAccess})`.

  They publish `persona_upsert`.
- **Session Action writes.** The `SessionActionManager` methods (`session-actions.ts`) are
  `update`, `archive` and `reset`, and they publish `session_action_upsert`. `builtin:grill` is
  the only editable built-in (`builtin-session-actions.ts` 76).
- **Telemetry.**
  - `PRIMARY_ACTION_ROUTES` (`src/shared/telemetry-sources/primary-actions.ts`) maps one route
    to one action, and `ACTION_EXCLUSIONS` lists routes left out on purpose.
  - The scan in `test/telemetry-primary-actions.test.ts` (171) does not read
    `src/server/workflows/`.
  - `primaryActionTelemetry` (`src/server/telemetry/primary-actions.ts` 39) records an action
    with surface and actor taken from headers.
- **Copilot lists.** `COPILOT_WAKE_REFUSED_TOOLS` (`mission-mcp.ts` 309) holds per-action tags,
  and the gate refuses them with `copilot_wake_cannot_act`.
- **Summary refresh.** A Persona or Action change can alter a workflow's diagnostics. Since
  Phase 2, the managers' post-write effects refresh workflow summaries after every write (C6),
  so a write through a manager needs nothing more.
- **Audit precedent.** `logEvent(sessionId, ts, kind, payload)` is in `db.ts` (8747). Its
  workflow MCP examples are at `workflows/mcp.ts` 202 and 249. It inserts a `session_events` row
  keyed by session id, and needs no live session.

## 5. Implementation steps

1. **Registry entries.** Append the in-scope entries to `WORKFLOW_LIBRARY_OPERATIONS`. Their
   inputs follow the source plan's operations table, and each one bounds every collection.
2. **Dispatch.** In `library-mcp.ts`, add a dispatch for each write:
   - **Workflows.**
     - `create_workflow` and `update_workflow` turn `stages` or `graph` into a graph through
       `resolveWorkflowDraftInput` (C3), then call `WorkflowManager.create` or `update`.
     - A built-in is refused with `builtin`, and an archived workflow with `archived`.
     - Each result includes the new `draftRevision` and the `validate` result, warnings
       included.
   - **`duplicate_workflow`.** It takes a source workflow (built-in or custom) and a required
     name. It calls `workflowDuplicateInput`, then `WorkflowManager.create`, and returns
     `evidenceReadinessReset`.
   - **Workflow lifecycle.** `delete_workflow`, `archive_workflow` and `restore_workflow` call
     `remove`, `archive` and `unarchive`. The store refuses a published workflow (`published`)
     and an active binding (`active_binding`). The manager refuses a task-kind default with
     `kind_default` (C6).
   - **Personas.**
     - `create_persona` takes guidance text only, with no file path. Repository access is
       refused with `flag_disabled` under C6.
     - `update_persona`, `archive_persona` and `set_persona_repository_access` call
       `PersonaManager.uses` (C4) in the same synchronous call as the write, with no `await`
       between them. When it returns any use, they refuse with `persona_in_use` and list the
       uses.
   - **Session Actions.**
     - `create_session_action`, `update_session_action` and `archive_session_action` act on
       custom Actions.
     - Any write to a built-in is refused with `builtin`, including `builtin:grill` (C10).
   - Do not call `refreshSummaries()`. The managers' post-write effects already do (C6).
3. **Error mapping.** Map each store or manager reason to its C2 code. `current` carries the
   live revision and summary after a `revision_conflict`.
4. **Audit (C7).** Add `src/server/workflows/library-audit.ts` with `logLibraryWrite({sessionId,
   actor, operation, targetKind, targetId, revisionBefore, revisionAfter, proposalReviewId?,
   outcome})`. It depends only on `logEvent` and shared types.
   - The route calls it with the caller's session id and actor `session:<id>`, for every
     accepted write (`applied`) and every refusal after input parsing (`refused`).
   - Keep it free of route and caller types, so Phase 4 can call it from the review path.
5. **Telemetry (C9).**
   - Add `WORKFLOW_LIBRARY_ACTIONS` to `src/shared/workflow-library-mcp.ts`. It reuses the
     `workflow.*` and `persona.*` action ids from `src/shared/workflow-actions.ts`, and adds
     `session_action.create`, `session_action.edit` and `session_action.archive`.
   - Record each write's action with surface `mcp` and actor `agent`, through the telemetry
     module that `primaryActionTelemetry` uses.
   - List `/mcp/workflow-library` in `ACTION_EXCLUSIONS`, with the reason "actions recorded
     per operation by WORKFLOW_LIBRARY_ACTIONS".
   - Extend the scan in `test/telemetry-primary-actions.test.ts` to read
     `src/server/workflows/library-mcp.ts`.
   - Add an MCP operations table to `docs/observability-action-manifest.md`.
6. **Copilot.** Add every write tag from this phase to `COPILOT_MISSION_MCP_TOOLS` and to
   `COPILOT_WAKE_REFUSED_TOOLS`.
7. **Docs.**
   - In `docs/workflows.md`, add the write operations, revision tokens, refusals, direct writes
     and the audit event to "Workflow authoring through MCP".
   - In `README.md`, add one sentence to the workflow MCP paragraph.
   - Run `npm run copilot-knowledge`.

## 6. Data, API and compatibility

- **Persisted data:** rows in the existing workflow, Persona, Session Action, `session_events`
  and telemetry tables. No table or column is added, so there is no migration.
- Manager and store signatures do not change.
- The `/api` routes do not change.
- **Idempotency:**
  - create retries are safe, because a repeated name returns `name_conflict` with the existing
    id;
  - updates are safe through their revision tokens.

## 7. Tests and verification

**Integration tests.** Add `test/mcp-workflow-library-writes.test.ts`, on the Phase 1 harness. It
covers:
- the duplicate, edit (stages and graph), validate and archive loop;
- a graph edit that only Graph view can show, with positions filled in;
- `graph_only_draft`, and its success with `confirmReplaceGraph`;
- these refusals: a built-in, an archived workflow, `active_binding`, `kind_default`, a revision
  conflict, `invalid_input`, `persona_in_use`, Grill (`builtin`), and repository access with
  the flag off;
- one audit row and one telemetry action per write.

**Unit tests:**
- extend `test/workflow-manager-refusals.test.ts`: archive, delete and repository access are
  refused through both surfaces. `/api` keeps today's status and body, and MCP returns the
  mapped C2 code;
- extend `test/copilot-tool-gate.test.ts`: write tags are refused on wake turns and allowed on
  operator turns;
- extend `test/telemetry-primary-actions.test.ts`.

**E2E specs.** Extend `e2e/fixtures/fake-claude.mjs` with a prompt marker that posts a JSON body
to `/mcp/workflow-library` with its credential, the way its `/mcp/scouts/submit` call does.
3. `e2e/specs/workflow-mcp-authored-pipeline.spec.ts`:
   - with the flag on, a fixture session creates a workflow from a stage list that has one
     Persona stage and one `test` check stage;
   - opened in the Library, it shows Pipeline view with every member, and the rail shows the
     `check_command_unconfigured` warning.
4. `e2e/specs/workflow-mcp-builder-refresh.spec.ts`:
   - with the builder open and clean, a fixture session's `update_workflow` reloads it;
   - with unsaved local edits, the banner "A newer draft revision exists. Autosave is paused."
     appears and the local edits remain.

**Commands:**
- `npm run typecheck`, `npm run lint` and `npm run konsistent`;
- `npm run build` and `npm run smoke`;
- the files above;
- the two specs.

## 8. Merge and exit criteria

- Every direct write works through stdio with the flag on, and is refused with `flag_disabled`
  while it is off.
- Each write leaves one audit row and one telemetry action.
- Copilot wake turns cannot write.

## 9. Downstream handoff

Phase 4 relies on:
- `logLibraryWrite` in `library-audit.ts`, called with an explicit session id and actor, so card
  outcomes can be logged after the requester has gone;
- `WORKFLOW_LIBRARY_ACTIONS`;
- the write dispatch functions;
- the `persona_in_use` and Grill `builtin` refusals, which Phase 4 replaces with cards.

Phase 4 must not change:
- the direct path for a Persona that is not in use;
- the direct path for custom Actions.

## 10. Cross-phase audit record

- **`personaUses`** comes from Phase 1 (index decision 3).
- **`reset_session_action`** moves to Phase 4, because it only applies to Grill, which is
  carded.
- **Telemetry:** the manifest is keyed by route, so per-operation actions go through
  `WORKFLOW_LIBRARY_ACTIONS`, and the route is listed in `ACTION_EXCLUSIONS` (index finding).
- **E2E ownership:** this phase owns specs 3 and 4 in the index.
- **Audit helper (revision 4, Inspector finding on the plan's pull request):** C7 takes the
  requesting session id and an actor, not the MCP caller, and lives in its own module. Phase 4
  logs `refused_actor`, `declined`, `stale`, `applied`, `withdrawn` and `superseded` from the
  review path, where no MCP caller exists, without reshaping the helper.
- **Summary refresh (revision 4, same review):** Phase 2 moved it into the managers, so this
  phase's dispatch no longer calls it.
