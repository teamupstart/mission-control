# Workflow authoring through MCP: phased implementation

Source plan: [plan.md](plan.md) (`docs/plans/mcp-workflow-authoring/plan.md`, managed plan
`49553719-99e1-420e-ba96-0642092045d1`). This index splits it into four merge units and owns the
contracts between them. Each phase file stands on its own for the agent that implements it.

## Incorporated decisions

- Every Grill decision recorded in the source plan's "Decisions from the interview" table.
- First plan review (revision 1): **Create phased implementation plan**.
- Phasing decisions made here, after reading the code. Each is reflected in the source plan.
  1. The tool's `operation` field is a bounded string, not an enum. An enum grows with every
     operation, which breaks the "fixed definition" rule and the 1.5 KB budget test. The daemon
     checks the name against the registry.
  2. Builder-visible additions render only while the `workflow-mcp-authoring` preview flag is on:
     the warnings in the validation rail, the read-only `resumptionPolicy` line and the Version
     history attribution line. The repository requires new user-facing behavior to land behind a
     preview flag, and this keeps the whole feature on one flag.
  3. The shared layout module and the draft-input resolver move to Phase 1, because the read
     operation `validate` accepts a candidate draft in the same form `update_workflow` will.
     `personaUses` also moves to Phase 1, because `list_personas` reports `inUse`.
  4. A rebind after an approved publish writes its binding inside the review transaction. It
     stops the cancelled run's checks and publishes events after commit. `createBinding` stops
     check attempts right after its store write, and the answer's continuation text is built
     inside `reviews.resolve`, before any post-commit hook runs.
  5. The publish card's version number N is re-checked when the answer is applied. A built-in
     round-limit card has no revision, so it is re-checked against the values it showed.
  6. An open authoring card is not orphaned when its requester ends, unlike the session's other
     reviews. The operator decided that an approved write still applies when the requester is
     gone, and an orphaned card could not be answered. Phase 4 therefore also lists such a card
     in the Inbox as its own item.

## What the investigation found

| Finding | Where | Effect on the phases |
|---|---|---|
| No diagnostic has severity `warning` today. The type allows it, and the store already counts `warningCount`. | `src/shared/workflow-graph.ts` 167-171, `src/shared/workflow.ts` 2421 | Phase 2 adds the first warnings. |
| The Graph rail counts errors only ("Validation · N errors"). Pipeline view drops warnings in `pipelineValidationSentences`. | `src/web/workflows/WorkflowProperties.tsx` 348-356, 516, 729-734 | Phase 2 changes both views. |
| `autoLayoutWorkflow` is pure, but lives in a React module. Its constants equal `LAYOUT` in `workflow-stages.ts`. | `WorkflowCanvas.tsx` 336-377, `workflow-stages.ts` 209 | Phase 1 moves it to shared code and reuses `LAYOUT`. |
| Snapshot staleness helpers already exist, and only Version history uses them. | `personaSnapshotIsOutdated` and `sessionActionSnapshotIsOutdated` in `src/shared/workflow.ts` | Phases 1 and 2 reuse them. No new comparison code is needed. |
| The three route-only rules return bodies without a `code`: kind default 409, judge-repair 404 `disabledFeatureResponse`, repository access 403. | `src/server/routes.ts` 3396-3443, 2893, 2957 | Phase 2 moves each rule into its manager as a reason, and the routes keep today's status and body. |
| Managers publish `*_upsert` events straight after their store writes. | `manager.ts` 1650-1656, `personas.ts` 426-456, `session-actions.ts` 78-83 | Phase 4 calls store writes inside the review transaction, and runs the manager's events after commit. |
| `createBinding` stops the replaced run's check attempts straight after its store write. | `manager.ts` 1919-1931 | Phase 4 splits the replacement path in two (decision 4). |
| The primary-action manifest maps one route to one action, and its scan test does not read `src/server/workflows/*`. | `src/shared/telemetry-sources/primary-actions.ts`, `test/telemetry-primary-actions.test.ts` 171 | Phase 3 adds an operation-keyed action table and extends the scan. |
| The Inbox groups questions by session and drops those of a session that is settling or gone. | `src/shared/inbox/fold.ts` 757-760 | Phase 4 lists an open card whose requester has gone as its own item (decision 6). |
| `npm run smoke` compares `tools/list` with `MISSION_MCP_TOOLS`, scraped as quoted names from `mission-mcp.ts`. Tool names must be string literals in `registerTool`. | `scripts/smoke-bundles.mjs` 430-520, `test/mission-mcp.test.ts` 225 | Phase 1 registers `"workflow_library"` as a literal and lists it. |
| `refreshSummaries()` runs in 11 route handlers after Persona and Action writes, never in the managers. | `routes.ts` 2122 and 2895-3087 | Phase 2 moves it into the managers' post-write effects (C6), so later phases never call it themselves. |
| Publishing without a `requestId` treats one version per draft revision as idempotent. With a `requestId`, it reuses a version only when both the draft revision and the snapshot fingerprint match. | `store.ts` `publishWorkflow` (5276) | Phase 4 always passes the review id, and its publish preview follows the same `requestId` rule. Republishing an unchanged draft to refresh snapshots therefore raises a card and creates a new version. |

## Size and phase count

The non-test production code is estimated at **2,900 to 4,300 lines**. The estimate assumes:

- the Zod schemas for about 25 operations;
- one daemon route, with reads, writes and compact projections;
- the proposal store and its card renderer;
- small UI changes in three components.

| Phase | Estimate | Why it is not combined with its neighbour |
|---|---|---|
| 1 | 900 to 1,300 | It is the contract every later phase consumes. Adding Phase 2 would put a large UI and refactor slice into the same review as a new MCP surface. |
| 2 | 400 to 600 | Its UI and manager-rule changes are reviewable without the write paths. Phase 3's writes need the manager-owned rules and the shared duplicate it delivers. |
| 3 | 700 to 1,000 | Together with Phase 4 it could reach 2,400 lines. The approval store is also a separate transactional design, and needs its own review. |
| 4 | 900 to 1,400 | This is the last unit. |

A mid-tier model can implement each phase alone. The phases form a strict chain, because each one
consumes something the one before it delivers:

- Phase 2 gates its UI on Phase 1's flag, and wires warnings into Phase 1's `validate`.
- Phase 3 needs Phase 2's manager-owned rules and shared duplicate.
- Phase 4 extends Phase 3's write paths and audit helper.

## Phases

| Phase | File | Delivers | Direct prerequisites |
|---|---|---|---|
| 1 | [phase-1-contracts-and-reads.md](phase-1-contracts-and-reads.md) | The preview flag, the tool and its daemon route, the operation registry and `describe`, every read operation, the shared layout module, the draft-input resolver, `personaUses`, Copilot read tags, and docs for reading. | Planning session merge |
| 2 | [phase-2-builder-authoring-core.md](phase-2-builder-authoring-core.md) | The three warnings and the builder rail, read-only `resumptionPolicy`, shared duplicate, and route-only rules as standalone checks the managers call, and the summary refresh moved into the managers, with a parity test. | Phase 1 |
| 3 | [phase-3-direct-writes-and-audit.md](phase-3-direct-writes-and-audit.md) | Workflow, Persona and custom Action writes; audit events; per-operation telemetry; Copilot write tags and wake refusals. | Phase 2 |
| 4 | [phase-4-human-approved-writes.md](phase-4-human-approved-writes.md) | The proposal store and resolve hook; publish (with rebind), round-limit, in-use Persona and Grill cards; `get_proposal`; `published_by_json` and Version history attribution. | Phase 3 |

```mermaid
flowchart LR
  P0[Planning session PR merged] --> P1[Phase 1: contracts and reads]
  P1 --> P2[Phase 2: builder authoring core]
  P2 --> P3[Phase 3: direct writes and audit]
  P3 --> P4[Phase 4: human-approved writes]
```

There is no concurrency group. The phases merge in numeric order, and each phase task also depends
on this planning session.

## Cross-phase contracts

Each contract is stated here once. The phase files refer to it by number.

**C1. Tool and registry.**
- `src/mcp/server.ts` registers `"workflow_library"` with the input
  `{operation: string (1-40 chars, ^[a-z_]+$), input?: object}`. Neither the schema nor the
  description changes after Phase 1.
- `src/shared/workflow-library-mcp.ts` exports `WORKFLOW_LIBRARY_OPERATIONS`. Each entry is
  `{name, gate: "read" | "direct" | "carded" | "direct_or_carded", summary, input (Zod schema), example, result}`.
- Phases only append entries, and never rename or remove one. Phase 4 may change an entry's
  gate and summary when it adds a card path. Names and inputs never change.
- `describe` renders that registry and nothing else.

**C2. Route and envelope.**
- `POST /mcp/workflow-library` lives in `src/server/workflows/library-mcp.ts`, which exports
  `registerWorkflowLibraryMcpRoute`. `routes.ts` mounts it next to `registerWorkflowMcpRoutes`.
- Checks run in this order:
  1. the machine token (401);
  2. the caller, through `callerFor`, giving `caller_required`;
  3. the flag, through `featureEnabled`, giving `flag_disabled`;
  4. the operation name, giving `invalid_input`;
  5. the input, giving `invalid_input` with `issues`;
  6. dispatch.
- The Copilot gate middleware refuses wake-turn writes before the route runs, with its existing
  `copilot_wake_cannot_act` body. The route adds no wake check of its own.
- Success is `{ok: true, ...}`. Failure is `{ok: false, code, message, hint?, issues?, diagnostics?, current?}`.
- Status codes: 400 for input, 401 for the token, 403 for caller, flag and authority refusals,
  404 for `not_found`, 409 for conflicts and state refusals, and 413 for
  `library_result_too_large`.

**C3. Layout and draft input.**
- `src/shared/workflow-layout.ts` exports `layoutMissingPositions(graph, previous)` and
  `autoLayoutWorkflow(graph)`, both on the `LAYOUT` grid from `workflow-stages.ts`.
- `resolveWorkflowDraftInput(input, current, catalogs)` lives in
  `src/shared/workflow-library-mcp.ts`. It returns
  `{ok: true, graph, pipelineView} | {ok: false, code: "invalid_input" | "graph_only_draft", ...}`.
- `validate` (Phase 1) and the workflow writes (Phase 3) both call it. No other path turns stages
  into a graph.

**C4. Persona uses.**
- `PersonaManager.uses(personaId)` in `src/server/workflows/personas.ts` returns
  `{residents: Array<{profileId, name}>, tasks: Array<{taskId, title, status}>}`.
- It counts non-archived resident profiles and tasks whose status is not `done` or `cancelled`.
- The source plan calls this `personaUses`.
- Phase 1 reads it for `inUse`. Phase 3 refuses in-use edits with it, and Phase 4 routes them
  to a card.

**C5. Warnings.**
- `WorkflowGraphValidationInput` gains three optional fields: `commands`, `offeredSlots` and
  `staleSnapshots`. They produce `check_command_unconfigured`, `check_slot_not_offered` and
  `published_snapshot_outdated`, which are appended to `WORKFLOW_DIAGNOSTIC_CODES`.
- Warnings never change `valid`.
- Callers pass these inputs only where warnings are wanted: the builder while the flag is on, and
  the library route, including the publish card. The store's own `validateDraft` leaves them out.

**C6. Manager-owned rules and effects.**
- `src/server/workflows/authoring-rules.ts` exports one standalone check per rule. Each returns
  a refusal or null:
  - `kindDefaultRule(workflowId, kindDefaults)` refuses with reason `kind_default` and the
    kinds;
  - `judgeRepairRule(change)` refuses `flag_disabled` when `judgeRepairPolicy` is sent while
    `workflow-judge-repair-limits` is off;
  - `repositoryAccessRule(operation, repositoryAccess)` refuses `flag_disabled` under today's
    route conditions for `persona-repository-access`.
- The manager write methods call these checks: `WorkflowManager.archive` and `remove`,
  `setBuiltinRoundLimit`, and `PersonaManager.create` and `setRepositoryAccess`. Phase 4's card
  request and its `persist` call the same checks. No other module restates a rule.
- The `/api` routes map these reasons to today's exact status and body. MCP maps them to C2
  codes.
- `PersonaManager.announce` and a new `SessionActionManager.announce` are the catalogs'
  post-write effects. Each publishes its upsert, then calls a catalog-change listener that
  `index.ts` wires to `WorkflowManager.refreshSummaries()`. Routes, the MCP dispatch and Phase
  4's `publish()` never call `refreshSummaries()` themselves.

**C7. Audit.**
- `src/server/workflows/library-audit.ts` exports `logLibraryWrite({sessionId, actor,
  operation, targetKind, targetId, revisionBefore, revisionAfter, proposalReviewId?, outcome})`.
  It logs a `workflow_library_write` session event under `sessionId`, with every other field in
  the payload.
- `sessionId` is the requesting session: the MCP caller for a direct write or a request, and the
  proposal's stored requester for every later card outcome, even after that session has gone.
- `actor` is a `ReviewActor` value. It is `session:<id>` for the caller of a direct write, a
  request, a withdrawal, or the request that supersedes an earlier card. It is the answering or
  dismissing actor for `applied`, `declined`, `stale` and `refused_actor`.
- `outcome` is one of `applied`, `refused`, `pending_approval`, `superseded`, `withdrawn`,
  `declined`, `stale` or `refused_actor`.
- The module depends only on `logEvent` and shared types, never on the route. `library-mcp.ts`,
  `authoring-proposals.ts` and `reviews.ts` can all call it without an MCP caller.
- Phase 3 introduces it, and Phase 4 reuses it unchanged.

**C8. Flag gate for UI.** Every builder addition in Phases 2 and 4 renders only while
`workflow-mcp-authoring` is on. The data underneath is written whether or not the flag is on.

**C9. Telemetry.**
- `WORKFLOW_LIBRARY_ACTIONS` maps each write operation to an action id.
- Phase 3 adds the direct operations and Phase 4 adds the carded ones.
- Actions are recorded with surface `mcp` and actor `agent`.

**C10. In-use and Grill routing.**
- Phase 3 refuses an in-use Persona edit with `persona_in_use`, and an MCP edit of
  `builtin:grill` with `builtin`.
- Phase 4 replaces both refusals with cards, and adds `reset_session_action` for Grill. No
  other Phase 3 behavior changes.

## Final verification

When Phase 4 merges, the source plan's test strategy holds in full:

- every unit, contract and integration file it lists;
- the six e2e specs (Phase 2 owns 1 and 2, Phase 3 owns 3 and 4, Phase 4 owns 5 and 6). A
  spec that needs a session to call the tool extends `e2e/fixtures/fake-claude.mjs` with a
  prompt marker that posts to `/mcp/workflow-library`. It sends the session's credential the
  same way the fixture's `/mcp/scouts/submit` call does (lines 1625-1650);
- `npm run smoke`.

Each phase runs:

- `npm run typecheck`, `npm run lint` and `npm run konsistent`;
- `npm run build` and `npm run smoke`;
- its own focused test files and named specs, following the repository's rule against running
  full suites locally;
- CI for everything else.

## Review reconciliation (revision 4)

GitHub Inspector's four findings on this plan's pull request each tightened a contract. None
changes an operator decision.

- **Republishing to refresh snapshots.** `publishPreview`'s `alreadyPublished` follows the
  `requestId` rule that the card's apply takes: a version with this draft revision and this
  exact snapshot fingerprint. Phase 4 adds an integration case that republishes an unchanged
  draft after a frozen Persona changed.
- **Audit outside the route.** C7's helper takes the requesting session id and an actor, not
  the MCP caller, and lives in its own module, so Phase 4 logs card outcomes from the review
  path without reshaping it.
- **One home per rule.** C6 exports each route-only rule as a standalone check that the manager,
  the card request and `persist` all call. The summary refresh moves into the managers'
  post-write effects.
- **One wake gate.** The source plan now matches C2: only the existing Copilot gate refuses
  wake-turn writes.
