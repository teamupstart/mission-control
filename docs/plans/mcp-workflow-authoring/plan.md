# Workflow authoring through MCP

## Outcome

A session can do the whole workflow authoring loop through Mission Control's MCP server, with
no Workflow Builder involved. It can:

- read workflows, their versions and the catalogs a workflow refers to;
- duplicate a built-in into a draft it can change;
- create and edit drafts, Personas and Session Actions;
- validate a draft and receive structured errors and warnings;
- ask to publish or republish, which a human approves from the Inbox.

Every write goes through the same daemon managers, store transactions and shared validation the
Library uses. A workflow written through MCP therefore opens cleanly in the builder, and
published versions stay frozen. Approval cards apply only on a human's answer, and every write
leaves an audit record.

One new MCP tool, `workflow_library`, carries all of this. It adds about 1 to 1.5 KB to every
session's tool list, and a contract test caps it there.

## Decisions from the interview

The operator settled these over three Grill rounds before drafting. The plan follows each one.

| Topic | Decision |
|---|---|
| Write scope | Sessions may write workflows, custom Personas and custom Session Actions. Every catalog is readable. |
| Tool surface | One progressive-discovery tool. A `describe` operation returns schemas on demand, and per-operation tags gate reads and writes separately. |
| Read results | Compact by default: a stage list without positions. Full graphs and full Persona or Action text are returned only on request. |
| Draft edits | A stage list for linear workflows, or a full graph for anything else. The daemon fills in missing positions. |
| Draft writes | Direct, with no gate beyond the preview flag. Writes carry revision checks, leave an audit record and refresh any open builder. |
| Edit scope | Any custom workflow that is not archived. A built-in must be duplicated first. |
| Publish and republish | A card the daemon raises for each publish. Only a human's answer counts; Foreman and standing approvals cannot answer it. |
| Publish wait | The call returns a pending receipt at once. When a human approves, the daemon publishes the exact revision requested, and the outcome reaches the session as a message. |
| Other lifecycle writes | Deleting a never-published draft, archive and restore, and built-in repair round limits are all in scope. |
| Archive and restore | Direct, with an audit event. |
| Built-in round limits | A human card for each change. |
| Bindings after publish | The caller may move its own binding to the new version as part of the publish request. The card says its active run will be cancelled and rebound. |
| Refreshing snapshots | A session may republish an unchanged draft to pick up changed Persona or Action content, through the same card. |
| Persona writes | Creating is direct. Editing, archiving or changing repository access is direct unless the Persona is in use; then a human card is needed. |
| Persona "in use" | A resident profile names it, or a task that is not done or cancelled names it. |
| Persona repository access | Settable to `read` through MCP, behind the Library's existing flag. |
| Persona import | No import from a file path. A session supplies guidance text. |
| Session Actions | Custom Actions are edited directly. Editing or resetting the built-in Grill needs a human card. |
| How carded writes settle | All four carded writes (publish, round limits, in-use Persona edits, Grill edits) return a receipt, and the daemon applies the exact change when a human approves. This reuses the resident-proposal pattern. |
| Requester gone | If the requesting session has ended or its binding has changed, the approved write is still applied. The rebind is skipped, and the outcome says so. |
| Second request | A new carded request for the same target closes the earlier card and replaces it. |
| Self-modification | Allowed. The publish card says when the caller is bound to the workflow. |
| Audit | A session event for every write, plus "published by" on each version, shown in Version history. |
| Warnings | Shared, non-blocking warnings that both MCP results and the builder show. |
| `resumptionPolicy` | Shown read-only in the builder's Workflow settings. |
| Copilot | Full access. Reads at any time; writes only on turns the operator starts. |

At the first plan review (revision 1), the operator chose **Create phased implementation plan**
as the follow-up. The phase documents sit beside this plan. The operator approved revision 3.
Revision 4 answers four review findings on the plan's pull request. Each tightens a contract and
none changes a decision above.

## What exists today

The research behind the interview found the following.

**No MCP access to definitions.** No MCP tool reads or writes workflow definitions, Personas,
Session Actions or the Command catalog. The five workflow tools in `src/mcp/server.ts`
(409-496) act on runs only, and `docs/workflows.md` says definition authoring "remain[s] in the
Library."

**How the Library writes.**
- Library writes go through `/api/workflows*` (`src/server/routes.ts` 3132-3459), then
  `WorkflowManager` (`src/server/workflows/manager.ts`), then `WorkflowStore`
  (`src/server/workflows/store.ts`).
- Write schemas are in `src/shared/protocol.ts`: `CreateWorkflowSchema` 8248 and
  `UpdateWorkflowSchema` 8278.
- Every write carries `expectedDraftRevision`. A conflict returns 409 with a `workflow_<reason>`
  code.

**Where the rules are enforced.**
- PATCH replaces whole fields, and an invalid draft can be saved.
- `validateWorkflowGraph` (`src/shared/workflow-graph.ts` 237) returns diagnostics
  `{code, severity, message, nodeId?, edgeId?}`. A draft is valid when it has no error. Publish
  runs this check inside its transaction.
- Some rules live only in routes:
  - archive and delete are refused while the workflow is a task-kind default;
  - the judge-repair flag gates round limits;
  - the repository-access flag gates Persona writes.

**What the builder expects.**
- Every node needs a position. Nothing lays out on load. `autoLayoutWorkflow` exists only in
  the browser (`src/web/workflows/WorkflowCanvas.tsx` 336).
- Pipeline view opens only when `stageBlockers` is empty. The shared `compileStages`
  (`src/shared/workflow-stages.ts` 654) lays out a pipeline and keeps its node and edge ids.
- Duplicate has no route. The UI copies a workflow client-side through `POST /api/workflows`
  (`useWorkflowDraft.ts` 436-462) and forces `evidenceReadinessPolicy` to off.

**What publishing does.**
- `publishWorkflow` (`store.ts` 5276) freezes Persona and Action snapshots. Check slots resolve
  at run time.
- Publishing never touches existing bindings. With a `requestId`, it reuses a version only when
  both the draft revision and the graph fingerprint match, and otherwise inserts a new one.
  Without a `requestId`, any version already cut from the draft revision counts as published.
- Task and dispatch auto-binds pin the current version.
- Replacing a binding cancels its active run (`replaceBindingAndCancel`, `store.ts` 5654).

**Personas and Actions.**
- Personas are read live at task launch (`dispatcher.ts` `launchPersona`) and by resident
  profiles. A resident's Persona changes only on a human's answer to a proposal
  (`src/server/residents/instruction-changes.ts`).
- Custom Session Actions take effect only through a published snapshot. The built-in Grill is
  edited in place and goes to every Grill-me-first task (`src/server/grill-first.ts`).

**Audit today.** No record says who edited or published a definition. The tables carry only
timestamps and revisions.

**Precedent for approval cards.**
- `configure_workflow_command` raises a card the daemon writes itself, recomputes it when the
  answer arrives, and accepts only a `human` answer.
- Resident instruction proposals store the proposal next to its review. They apply it inside
  the resolve transaction (`src/server/resolve-review.ts` 61) and return an outcome through
  `reviews.addContinuationAddendum` (`routes.ts` 2128).

**Tool definitions cost context.**
- A build from 7 December publishes 48 Mission Control tools totalling about 97 KB.
- `trigger_workflow_action` alone is 11.2 KB, because it carries 18 typed schemas.
  `mission_settings` is about 1 KB, because it describes settings on demand.
- Pi passes every tool's JSON Schema to the model up front (`docs/pi-extension.md`).

## Architecture

### Request flow

```mermaid
flowchart LR
  S[Session or Copilot] -->|workflow_library operation, input| M[MCP stdio server]
  M -->|POST /mcp/workflow-library + signed caller + tag| G[Daemon gates: Copilot gate refuses wake-turn writes, then the route checks caller and flag]
  G --> R[Operation registry: shared Zod schema per operation]
  R -->|reads| Q[Compact projections]
  R -->|direct writes| W[WorkflowManager / PersonaManager / SessionActionManager]
  R -->|carded writes| P[Authoring proposal store + daemon-raised review]
  W --> DB[(SQLite store)]
  W -->|workflow_upsert, persona_upsert, session_action_upsert| B[Open Workflow Builder]
  W --> A[session_events audit]
```

The adapter calls the same manager methods the `/api` routes call. It does not re-issue HTTP:
an approved proposal has to apply inside the review's transaction, where a nested HTTP call
cannot run. To keep a single source of truth, the three rules that today live only in routes
become standalone checks in `src/server/workflows/authoring-rules.ts`:

- refusing to archive or delete a task-kind default;
- the judge-repair flag gate on round limits;
- the repository-access flag gate on Persona writes.

The manager write methods call these checks, so the routes and direct writes reach them there.
A card never calls a manager write method, so the card request and its apply call the same check
directly. No other module restates a rule. For the same reason, the workflow summary refresh
that routes run today after a Persona or Action write moves into those managers' post-write
effects.

A parity test asserts that both surfaces refuse the same request for each rule. `/api` keeps
today's status and body, and MCP returns its own error code.

### One tool: `workflow_library`

The fixed input schema is deliberately small, and does not grow as operations are added:

```ts
{
  operation: string,   // an operation name from describe: 1-40 characters of a-z and _
  input?: { ... }      // JSON object, validated by the daemon
}
```

**How `input` is checked.**
- The daemon looks the operation name up in the registry, and refuses an unknown name with
  `invalid_input`. It is a bounded string rather than an enum, so the tool's definition does
  not grow as operations are added.
- The daemon parses `input` against that operation's shared Zod schema. The shared module is
  `src/shared/workflow-library-mcp.ts`, which is new.
- The schema-level property cap and a byte cap satisfy `test/request-collection-bounds.test.ts`.
  The byte cap is `WORKFLOW_BODY_MAX_BYTES`, which moves from `src/server/routes.ts` (1064)
  into shared code beside `WORKFLOW_LIMITS`, so the MCP client, the daemon route and the
  Library routes all use the same constant.

**How an agent discovers an operation.**
- `describe` with no input lists every operation with a one-line summary and its gate.
- `describe({operation})` returns that operation's JSON Schema. The schema is produced by
  `z.toJSONSchema` from the same Zod schema the daemon validates against, so the description
  cannot drift from what is enforced. It also returns a short example and the result shape.

**How calls are gated.**
- `MISSION_MCP_PER_ACTION_TOOLS` (`src/shared/mission-mcp-calls.ts`) maps `workflow_library`
  to `operation`. Each call is therefore tagged `workflow_library:<operation>`. This is the
  gating key that the Copilot gate and restricted servers already use.

**Keeping the fixed cost down.**
- The tool description stays under about 600 bytes. It tells the agent to call `describe`
  before an operation it has not used, and to follow `nextCursor`.
- A contract test serializes `tools/list` and fails if `workflow_library`'s definition grows
  past 1.5 KB.

### Operations

| Operation | Gate | Input (summary) | Result (summary) |
|---|---|---|---|
| `describe` | read | `operation?` | Operation index, or one schema, example and result shape |
| `list_workflows` | read | `includeArchived?`, `query?`, `cursor?`, `limit?` (1-100) | Compact summaries, `nextCursor` |
| `get_workflow` | read | `workflowId`, `detail?: "compact" \| "full"` | Policies, binding defaults, `draftRevision`, stage list or graph-only notice, diagnostics, usage, newest 10 version metadata |
| `get_version` | read | `workflowId`, `version`, `detail?` | Frozen version: stages, snapshot sources and revisions, outdated flags, attribution |
| `validate` | read | `workflowId` + `expectedDraftRevision`, or a `candidate` draft (with optional `workflowId` to compile against) | `valid`, `errors[]`, `warnings[]`, `pipelineView {available, blockers[]}` |
| `list_personas` / `get_persona` | read | filters / `personaId`, `includeGuidance?` | Identity, revision, built-in flag, archived, runner, model, effort, repository access, `inUse` / plus guidance on request |
| `list_session_actions` / `get_session_action` | read | filters / `sessionActionId`, `includeInstruction?` | Identity, revision, completion, required skill, `addableAsStage`, `editable` / plus instruction on request |
| `list_commands` | read | none | Each check slot: name, interpreter, whether it is offered (flag), default argv, override repository roots, limits |
| `get_proposal` | read | `reviewId` | Status and outcome of one of the caller's own carded requests |
| `create_workflow` | direct | `name`, `description?`, `stages?` or `graph?`, policies?, `bindingDefaults?` | Workflow summary, `draftRevision`, validation |
| `duplicate_workflow` | direct | `sourceWorkflowId` (built-in or custom), `name` (required) | New workflow, validation |
| `update_workflow` | direct | `workflowId`, `expectedDraftRevision`, any of name, description, `stages` or `graph`, the four policies, `bindingDefaults`, `confirmReplaceGraph?` | Summary, new `draftRevision`, validation |
| `delete_workflow` | direct | `workflowId`, `expectedDraftRevision` | Removed id (never-published only) |
| `archive_workflow` / `restore_workflow` | direct | `workflowId`, `expectedDraftRevision` | Summary |
| `create_persona` | direct | `name`, `description?`, `guidanceMarkdown`, `runner?`, `model?`, `effort?`, `repositoryAccess?` | Persona |
| `update_persona` / `archive_persona` / `set_persona_repository_access` | direct, or carded when in use | `personaId`, `expectedRevision` (or `expectedAccessRevision`), fields | Persona, or `{status: "pending_approval", reviewId, uses[]}` |
| `create_session_action` / `update_session_action` / `archive_session_action` | direct (custom) | Action fields with `expectedRevision` | Action |
| `update_session_action` / `reset_session_action` on Grill | carded | `expectedRevision`, instruction | `{status: "pending_approval", reviewId}` |
| `request_publish` | carded | `workflowId`, `expectedDraftRevision`, `rebindMyBinding?` | `{status: "pending_approval", reviewId, version: N, fingerprint}`, or `already_published` |
| `request_round_limit` | carded | built-in `workflowId`, `maxRepairRounds \| null`, `judgeRepairPolicy? \| null` | `{status: "pending_approval", reviewId}` |

**Concurrency.** Writes use the existing revision tokens: `expectedDraftRevision`,
`expectedRevision` and `expectedAccessRevision`.

**Idempotency.**
- A create retry is safe because names are unique. A second attempt returns `name_conflict`
  naming the existing id.
- `duplicate_workflow` requires a name for the same reason.
- Carded writes are idempotent through their proposal: the review id becomes the publish
  `requestId`.
- `already_published` means a version of the workflow already has this draft revision and this
  exact snapshot fingerprint, the rule a publish with a `requestId` follows. An unchanged draft
  whose frozen Persona or Action has changed is not already published, so `request_publish`
  raises a card for the refreshed version.

### Draft input: a stage list or a graph

**A stage list** suits linear workflows. A stage is either:

- an evaluation stage `{members: [...]}`, where each member is
  `{persona, executionOverride?, recheckAfterRepair?, nodeId?}` or `{check: slot, nodeId?}`;
- an action stage `{action: sessionActionId, nodeId?}`.

The daemon projects the current draft with `projectStages` and maps the input to a
`StagePipeline`, keeping a `nodeId` when one is given. It then calls
`compileStages(pipeline, currentDraft)`. That keeps node and edge identity and places every node
on the builder's grid, so the result opens in Pipeline view. Compact reads return each member's
`nodeId`, so an agent can pass it back.

**A graph** carries nodes and edges for shapes Pipeline view cannot express:

- Node ids are required.
- Positions and edge ids are optional. A missing edge id becomes
  `${source}~${port}~${target}~${port}`, the convention built-ins already use.
- A new shared `layoutMissingPositions(graph, previousGraph)` in `src/shared/workflow-layout.ts`
  fills in missing positions. A node that already existed keeps its old position, and a new
  node takes the next free cell on the grid `autoLayoutWorkflow` uses.
- `autoLayoutWorkflow` moves into the same module, and `WorkflowLibrary.tsx`, its only caller,
  imports it from there, so there is one layout grid.

**Guard against flattening a graph.**
- Sending `stages` to a draft that only Graph view can show would flatten it. The daemon refuses
  that with `graph_only_draft`, listing the blockers, unless the call sets
  `confirmReplaceGraph: true`.
- Sending both `stages` and `graph` returns `invalid_input`.

### Compact results

A compact read returns names, ids, revisions, policies, the stage list or a graph summary (node
and edge counts plus the reasons it is graph-only), diagnostics and usage. It omits positions,
guidance and instruction text.

`detail: "full"` adds the exact draft or version graph. `includeGuidance` and
`includeInstruction` add the text a person reads in the Library. List results are paged with
`cursor` and `nextCursor`.

Every result is checked against the stdio buffer. A result that would overflow returns
`library_result_too_large` and tells the agent to narrow the request, following
`workflowRunTooLargeResult`.

### Validation and warnings

Validation reports errors and warnings in separate lists. Each diagnostic keeps
`{code, severity, message, nodeId?, edgeId?}`. When the draft can be shown as a pipeline, it also
gets a `stage` and `member` locator, so an agent edits the right entry.

Three new warning codes join `WORKFLOW_DIAGNOSTIC_CODES` (`src/shared/workflow.ts` 2382). They are
emitted by shared validation through three new optional inputs, `commands`, `offeredSlots` and
`staleSnapshots`. Leaving an input out turns its warning off:

| Code | When |
|---|---|
| `check_command_unconfigured` | A check node's slot uses an exit-code interpreter and has no default command and no repository override, so it will report "unavailable" at run time. |
| `check_slot_not_offered` | A check node uses a slot this build hides, such as `inspector` while `local-inspector-opt-in` is off. |
| `published_snapshot_outdated` | The current published version froze a Persona or Action that has since changed, so republishing would refresh it. |

Warnings never block publish, because a draft is valid exactly when it has no error. The builder
shows them in the same rail list as errors, under "Validation · N errors · M warnings", and
lists them after the errors in Pipeline view. It does so only while the preview flag is on.
Pipeline-view availability is returned as `pipelineView`, not as a diagnostic, because the
builder already explains it in its Graph banner.

### Errors

Every failure returns `{ok: false, code, message, hint?, issues?, diagnostics?, current?}` with
`isError` set.

- `issues` lists Zod problems with their JSON paths into `input`.
- `current` carries the live revision and summary after a conflict.
- Most codes reuse the store's reasons: `invalid_input`, `not_found`, `revision_conflict`,
  `name_conflict`, `builtin`, `archived`, `not_archived`, `active_binding`, `kind_default`,
  `published`, `validation`, `graph_only_draft`, `unsupported_effort`.
- Codes for the new rules: `flag_disabled`, `caller_required`, `library_result_too_large`,
  `already_published`.
- A write on a Copilot wake turn never reaches the route. The existing Copilot gate middleware
  refuses it first, with its existing `copilot_wake_cannot_act` body, and the route adds no wake
  check of its own.

## Authority model

### Caller and flag

**Who may call.**
- Every operation, reads included, requires the machine token and a live signed Registry
  caller, resolved by `sessionControlCaller` as in `src/server/workflows/mcp.ts` `callerFor`. A
  call carrying only the machine token is refused with `caller_required`.
- Authoring is not scoped to one session, so there is no cross-session grant. The only
  session-owned objects are proposals, which only the requesting session can read through
  `get_proposal`.

**The preview flag.**
- A new preview flag, `workflow-mcp-authoring`, gates the whole tool in the daemon. Its
  `sessionSetting` is operator-only.
- With the flag off, every operation from a signed caller returns `flag_disabled`. The tool stays listed, because
  the bundled server registers every tool for every session.

### Gate for each operation

| Write | Gate |
|---|---|
| Reads, `describe`, `validate` | Caller and flag only |
| Workflow create, duplicate, update, delete (never published), archive, restore | Direct, with revision checks and the existing store refusals |
| Persona create | Direct |
| Persona update, archive, repository access | Direct while not in use. A human card when in use. |
| Custom Session Action create, update, archive | Direct |
| Grill update or reset | Human card |
| Publish or republish (optional rebind of the caller) | Human card |
| Built-in round limits | Human card |

### Human-approved writes

```mermaid
sequenceDiagram
  participant S as Session
  participant D as Daemon
  participant I as Inbox (operator)
  S->>D: request_publish(workflowId, expectedDraftRevision, rebindMyBinding)
  D->>D: validate, compute version N, fingerprint, diff, impact
  D->>D: store proposal; close any pending proposal for this target
  D->>I: daemon-authored review card
  D-->>S: pending_approval(reviewId); the answer comes later as a message
  I->>D: human answers "Publish vN"
  D->>D: resolve transaction: re-check revision and fingerprint, publish, rebind if still valid
  D-->>S: answer message with outcome addendum
  D->>I: workflow_upsert, version history shows "Requested by ... approved by you"
```

**The proposal store.**
- Add `src/server/workflows/authoring-proposals.ts` and a new table,
  `workflow_authoring_proposals`. It is created in `openDb()` and needs no migration, because it
  is a new table.
- Columns: `review_id` (primary key), `session_id`, `kind` (`publish`, `round_limit`,
  `persona_edit`, `grill_edit`), `target_id`, `target_revision`, `payload_json`,
  `expected_fingerprint`, `outcome_json`, `created_at`, `settled_at`.
- A partial unique index on `(kind, target_id)` covers unsettled rows, which enforces one
  pending proposal per target.

**How the card is raised.**
- The daemon creates an `input` review attributed to the caller, with one decision. Options are
  `apply` and `decline`. The card's wording is the daemon's own, computed from the stored
  proposal. Session-written text appears only inside a bounded, quoted diff, so a session cannot
  frame the question.
- The review is created in message mode, the way a `request_input` receipt is. The call
  returns at once, and the answer reaches the session later as a message.
- Before raising a card, the daemon applies the flag rules the matching direct write would, so a
  card cannot bypass them.

**What each card says.**

| Kind | Contents |
|---|---|
| Publish | Workflow name and version N. Requesting session. A bounded change summary against the current version. Warnings. Impact: which task kinds default to it, so new tasks of those kinds pin version N, and how many active bindings remain on older versions. Whether the caller is bound to this workflow. When `rebindMyBinding` is set: that it cancels the requesting session's active run and rebinds it to version N, naming the session. |
| Round limit | Current and proposed values. That the change applies to every new binding of the named built-in, and that existing bindings keep the values they captured. |
| Persona edit | Which Persona. The uses that triggered the card (residents, open tasks). A bounded diff of the guidance and changed fields. |
| Grill edit | A bounded diff of the instruction, and "every later Grill-me-first task receives this text". |

The change summary comes from a new pure helper, `summarizeWorkflowChange(previous, candidate,
catalogs)` in `src/shared/workflow-change-summary.ts`. It reports stages added, removed or
reordered, members changed, policies and binding defaults changed, and snapshots that would be
refreshed.

**How an answer settles.**
- `AuthoringProposals.resolution()` plugs into `src/server/resolve-review.ts` beside the
  resident hook, and returns `persist` and `publish` the same way.
- An answer whose actor is anything other than `human` is refused with 403 before the review
  settles, so the card stays open for the operator. Refused actors include Foreman,
  `standing-approval`, `session:*` and `home*`.
- A decline or dismissal records the outcome and writes nothing. Any actor that may dismiss a
  review today may dismiss a card, because a dismissal writes nothing.

**What `persist` checks inside the review transaction.**
- For publish:
  - the draft revision still matches;
  - the freshly resolved graph fingerprint equals `expected_fingerprint`;
  - the next version number is still N.
- For a Persona or Grill edit: the target's revision still matches.
- For a round limit, which has no revision: the current values still equal the values the card
  showed.
- For a round limit or a repository-access edit: the flag rule that a direct write follows still
  allows it.
- A mismatch settles as `stale` and writes nothing.

`persist` then calls the store method the Library uses. The store's `transaction` helper
already nests inside an outer transaction.

**Publish outcome.**
- The store publishes with `requestId = review_id` and records attribution `{source: "session",
  sessionId, sessionName, reviewId, approvedBy: "human"}`.
- The rebind applies only when all of these hold:
  - the requesting session is still registered, with the same binding note key;
  - its active binding is still the one named on the card;
  - that binding is on an older version of this workflow.
- It replaces the binding through the same path `createBinding` uses with `replaceBindingId`,
  keeping the binding's trigger and delivery modes. The binding is written inside the
  transaction. Stopping the cancelled run's checks and publishing the run and binding events
  happen after commit.
- When any condition fails, the outcome says the rebind was skipped and why.

**After the commit.**
- `publish` emits `workflow_upsert`, `persona_upsert` or `session_action_upsert`, and writes the
  audit event. After a Persona or Grill edit it also refreshes workflow summaries, as the `/api`
  routes do.
- `reviews.addContinuationAddendum` appends the outcome text to the answer message.

**Superseding.** A new request for the same target closes the pending review and marks its
proposal `superseded`. The session can still withdraw its own card with `withdraw_question`,
which records `withdrawn`.

**Requester gone.** Unlike the session's other reviews, an open card is not orphaned when its
requester ends. An approved write still applies, and only the rebind depends on the session.

### Persona "in use"

**What counts as in use.** A shared predicate, `personaUses(personaId)`, reports:

- non-archived resident profiles whose `settings.persona.personaId` names the Persona;
- tasks whose `personaId` names it and whose status is neither `done` nor `cancelled`. A
  `failed` task counts, because a retry launches it again with the live Persona.

Published versions and ensembles hold frozen copies and do not count.

**When it is checked.** The check and a direct write run in one synchronous call, so no use can
appear between them. An edit to a Persona in use is routed to a card, and the card's revision
check covers it from then on.

**Overlap with resident proposals.** `propose_resident_instruction_changes` stays the resident's
own path for its role. A Persona edit card and a resident proposal for the same Persona are
independent reviews, and whichever settles second is refused as `stale` by the revision check.

### Copilot

**Access.** Every `workflow_library:<operation>` tag joins `COPILOT_MISSION_MCP_TOOLS`
(`src/server/mission-mcp.ts` 227).

**Wake turns.**
- Every write operation joins `COPILOT_WAKE_REFUSED_TOOLS` (309). On a wake turn, the existing
  Copilot gate middleware (`copilotToolGate`, `src/server/copilot/tool-gate.ts` 33) refuses such
  a write with `copilot_wake_cannot_act` before the route runs.
- Reads, `describe` and `validate` stay available on wake turns.
- Carded requests count as writes.

### Audit and attribution

**Session events.**
- Every accepted write, every proposal created, superseded or settled, and every refused carded
  answer writes a `session_events` row through `logEvent`.
- The event is `workflow_library_write`, with `{operation, targetKind, targetId,
  revisionBefore, revisionAfter, proposalReviewId?, outcome, actor}`.
- One helper, `logLibraryWrite` in `src/server/workflows/library-audit.ts`, writes it. It takes
  the requesting session's id and the actor explicitly rather than the MCP caller, so the review
  path can log a card's outcome after its requester has gone. The event is logged under the
  requester's session id, and `actor` names who caused the outcome.

**Who published each version.**
- `workflow_versions` gains a nullable `published_by_json` column through `addColumn` in
  `migrate()`.
- A Library publish records `{source: "library"}`.
- An approved MCP publish records the session attribution described above.
- Versions published before this change have no attribution and show none.
- Settings backup export and restore carry the column.

**Telemetry.**
- The primary-action manifest maps one route to one action. So each write operation records
  its own action from a new table, `WORKFLOW_LIBRARY_ACTIONS`, and `/mcp/workflow-library` is
  listed in the manifest's exclusions with that reason.
- The action names reuse `workflow.*` and `persona.*` from `src/shared/workflow-actions.ts`.
  They add `session_action.create`, `session_action.edit`, `session_action.archive` and
  `session_action.reset`, which do not exist yet.
- The surface is `mcp` and the actor is `agent`.

## Builder compatibility

Five rules keep MCP-written workflows identical to builder-written ones:

1. **Same shapes and limits.** Every draft that MCP writes passes `WorkflowDraftGraphSchema` with
   positions on every node. Stage-list input produces exactly the graph Pipeline view would.
2. **Shared duplicate.** Duplicating moves into a shared `workflowDuplicateInput(source, name)` in
   `src/shared/workflow.ts`. `useWorkflowDraft.duplicate` and MCP both call it. It keeps the
   evidence-preflight reset to off, and the result reports that reset.
3. **Builder refresh.**
   - An open builder already reloads a clean draft on a newer `workflow_upsert`.
   - A dirty draft gets the existing conflict banner, which keeps the operator's local edits.
   - No new presence or locking is added.
4. **`resumptionPolicy` is visible.** `WorkflowProperties.tsx` shows it read-only: "Resumes
   automatically" or "Waits for a manual resubmit", with a note that sessions and the API can
   set it.
5. **Attribution in Version history.** `WorkflowVersionHistory.tsx` shows "Published from the
   Library" or "Requested by" with the session's name and "approved by you" on each version that has attribution.

## Daemon and shared changes

| Area | Change |
|---|---|
| `src/shared/workflow-library-mcp.ts` (new) | Operation registry: names, gates, Zod input schemas, compact result types, `describe` rendering. Browser-safe, with no `node:` imports. |
| `src/shared/workflow-layout.ts` (new) | `layoutMissingPositions` and the moved `autoLayoutWorkflow`. |
| `src/shared/workflow-change-summary.ts` (new) | `summarizeWorkflowChange` for publish cards and `get_version`. |
| `src/shared/workflow-graph.ts` | Optional `commands`, `offeredSlots` and `staleSnapshots` inputs, and the three warning codes. |
| `src/shared/workflow.ts` | New diagnostic codes, `workflowDuplicateInput`, the `WorkflowVersion.publishedBy` type. |
| `src/shared/mission-mcp-calls.ts` | `workflow_library: "operation"` in `MISSION_MCP_PER_ACTION_TOOLS`. |
| `src/shared/feature-flag-registry.ts` | The `workflow-mcp-authoring` preview flag. |
| `src/server/workflows/library-mcp.ts` (new) | `POST /mcp/workflow-library`: caller and flag gate, operation dispatch, compact projections. The existing Copilot gate middleware refuses wake-turn writes before it runs. |
| `src/server/workflows/authoring-rules.ts` (new) | The three moved rules as standalone checks, called by the managers, the card request and the card's apply. |
| `src/server/workflows/library-audit.ts` (new) | `logLibraryWrite`, called by the route, the proposal store and the withdrawal path. |
| `src/server/workflows/authoring-proposals.ts` (new) | Proposal store, card rendering, `resolution()`, `continuationNote()`. |
| `src/server/workflows/manager.ts`, `personas.ts`, `session-actions.ts` | Call the three rule checks before writing. Own the workflow summary refresh in the Persona and Action post-write effects (`announce`). Add `personaUses` (`PersonaManager.uses`) and in-use routing for Persona writes. Split `createBinding`'s replacement path into a store write and post-commit effects. |
| `src/server/reviews.ts`, `src/shared/async-input.ts` | Accept message mode and the requester's withdrawal for the daemon's authoring cards (`isAgentAsk`). Add `closeSuperseded`. Exempt open authoring cards from orphaning, and settle a card's proposal when it is withdrawn. |
| `src/shared/inbox/fold.ts`, `src/shared/inbox/figures.ts`, `src/web/components/AttentionInbox.tsx` | A new Inbox item kind for an open authoring card whose requester is settling or gone. It is folded, counted, given dismissal keys and rendered answerable in place, whether or not the flag is on. |
| `src/shared/workflow-mcp.ts`, `src/server/workflows/mcp.ts` | Share the stdio result-size constant, and export `callerFor`. |
| `src/server/workflows/store.ts` | `published_by_json` read and write; publishing with an attribution. |
| `src/server/db.ts` | The proposals table, and the `published_by_json` column in `migrate()`. |
| `src/server/resolve-review.ts`, `routes.ts` | Register the proposal resolution and continuation addendum. Route rules now delegate to the managers, and routes no longer call `refreshSummaries()`. `index.ts` wires the managers' catalog-change listener to it. |
| `src/mcp/server.ts` | Register `workflow_library` with a fixed small schema. The client pre-checks the byte bound and forwards to the daemon. |
| `src/server/mission-mcp.ts` | `MISSION_MCP_TOOLS`, `COPILOT_MISSION_MCP_TOOLS`, `COPILOT_WAKE_REFUSED_TOOLS`. |
| `src/server/settings-backups/` | Carry `published_by_json` in export and restore. |

Existing contracts kept unchanged:

- The `/api/workflows*` request shapes, and their response shapes apart from an optional
  `publishedBy` on versions.
- Built-in workflow ids.
- The append-only diagnostic code list, extended only by appending.
- The rule that only the daemon writes SQLite.

## UI changes

These are the only visible changes. Each needs a Playwright spec. The first three render only
while the `workflow-mcp-authoring` preview flag is on, as the repository requires for new
user-facing behavior. The data underneath is written whether or not the flag is on.

- Validation rail: warnings listed beside errors with their counts.
- Workflow settings: `resumptionPolicy` shown read-only.
- Version history: attribution line per version.
- Inbox: the four daemon-authored card kinds render as ordinary `input` reviews with daemon text.
  The Inbox groups questions by session and drops those of a session that is settling or gone
  (`src/shared/inbox/fold.ts` 757-760). So a card whose requester has ended lists as its own
  item, answerable in place.

## Test strategy

**Pure unit tests** (`test/`, `node:test` with `node:assert/strict`):

- Operation registry: every operation has a schema, a gate and a description; `describe` output
  is deterministic.
- Stage-list compilation keeps node and edge ids and places nodes on the grid.
  `layoutMissingPositions` keeps existing positions and never overlaps.
- `workflowDuplicateInput` matches what the UI composes today for a custom workflow and for a
  built-in.
- The three warning codes, and that warnings never make a draft invalid.
- `summarizeWorkflowChange` cases: stage add, remove and reorder; policy changes; snapshot
  refresh.
- `personaUses` for residents, open tasks, failed tasks, finished tasks and archived profiles.
- Proposal settlement:
  - only `human` applies; Foreman, standing approval, session and home actors are refused;
  - a stale revision and a stale fingerprint both refuse;
  - superseding, withdrawal and decline;
  - an ended requester is applied with the rebind skipped;
  - a single answer applies exactly once.

**MCP contract tests** (extending `test/mission-mcp.test.ts`, `test/request-collection-bounds.test.ts`
and `test/copilot-tool-gate.test.ts`):

- `workflow_library` appears in `tools/list` and in `MISSION_MCP_TOOLS`.
- Its serialized definition is at most 1.5 KB, and unchanged when the operation registry grows
  in a fixture.
- The per-operation tags and the Copilot wake refusals hold.

**Daemon and stdio integration tests** follow the `test/mcp-workflow-actions.test.ts` harness:
a real `buildApp`, a registered SDK session, and a stdio MCP client.

- The full loop: duplicate a built-in, publish version 1 through the Library and bind the caller
  to it, edit with stages, validate, `request_publish` with `rebindMyBinding`, a human answer,
  then version 2 created
  with attribution, and the rebind cancels and rebinds the caller's binding.
- A graph edit that only Graph view can show, with positions filled.
- Refusals:
  - machine token without a caller;
  - flag off;
  - editing a built-in;
  - archived workflow;
  - archiving with an active binding;
  - archiving a task-kind default;
  - revision conflict;
  - invalid input, with `issues` paths;
  - a Persona in use routed to a card;
  - the Grill card;
  - a round-limit card;
  - an oversized result.
- Republishing to refresh snapshots: after version N, edit a Persona that version N froze. Then
  `request_publish` on the unchanged draft raises a card for version N+1 rather than returning
  `already_published`, and a human answer creates version N+1 with the new snapshot.
- A parity test: each rule that moved from a route refuses the same request through `/api` and
  MCP. `/api` keeps today's status and body, and MCP returns the mapped code.
- Telemetry and audit rows for each write.

**End-to-end Playwright specs** (`e2e/specs/`, fake fixtures, no model tokens, no
`data-testid`). They follow `workflow-builder-validation.spec.ts` for setup through `/api`. For a
session calling the tool, they extend `e2e/fixtures/fake-claude.mjs`, whose
`/mcp/scouts/submit` call shows how a fixture session reaches a daemon MCP route.

1. A check node whose slot has no command shows a `check_command_unconfigured` warning in the
   Graph and Pipeline rails while the flag is on, and none while it is off.
2. Workflow settings show the read-only `resumptionPolicy` row while the flag is on.
3. A workflow that a fixture session authors from a stage list opens in Pipeline view with every
   member visible.
4. With the builder open and clean, an MCP edit reloads it. With unsaved local edits, the
   conflict banner appears and keeps them.
5. `request_publish` raises the card in the Inbox with the daemon's text. Answering `apply`
   (labelled "Publish vN") creates the version, and Version history shows the attribution line.
   After the requesting session is removed, its card still lists and can be answered.
6. A Persona in use raises the Persona edit card, and approving it updates the Persona detail
   screen.

**Gates before each phase lands:**

- `npm run typecheck`, `npm run lint`, `npm run konsistent`;
- `npm run build` and `npm run smoke`, because the MCP bundle changes and the smoke check
  compares published tools;
- the focused unit and integration files;
- the named e2e specs.

Full suites run in CI.

## Documentation updates

- `docs/workflows.md`:
  - replace "Workflow definition and Persona authoring remain in the Library" with a new
    section, "Workflow authoring through MCP", covering the tool, operations, gates, cards and
    errors;
  - link the new section from "Workflow drafts and published versions";
  - regenerate Copilot knowledge with `npm run copilot-knowledge`, because those anchors are in
    `copilot/manifest.json`.
- `docs/security.md`: an authoring authority section beside "Resident instruction changes".
- `docs/library-and-line.md`: Version history attribution, the warnings in the rail, and the
  read-only `resumptionPolicy`.
- `docs/feature-flags.md`: the new preview flag.
- `docs/observability-action-manifest.md`: the MCP operations table.
- `README.md`: one sentence in the workflow MCP paragraph.
- `docs/pi-extension.md`: no change. Pi discovers the tool from the bundle.

## Phases

[phased-plan.md](phased-plan.md) holds the phase files, the contracts between them and the
reasons for each boundary. In summary:

| Phase | Delivers | Depends on |
|---|---|---|
| 1. Contracts and reads | The preview flag; the `/mcp/workflow-library` gate (caller, flag, tags, Copilot read tags); the operation registry and `describe`; every read operation, including dry-run `validate`; the shared layout module and the draft-input resolver; `personaUses`; the tool registration and the context-budget test; docs for reading. | none |
| 2. Builder-compatible authoring core | The three warnings in shared validation, the builder rails and `validate`; the read-only `resumptionPolicy` row; the shared duplicate (the UI switches to it); route-only rules as standalone checks the managers call, and the summary refresh moved into the managers, with tests that `/api` is unchanged. Two UI e2e specs. | 1 |
| 3. Direct writes and audit | Workflow create, duplicate, update, delete, archive and restore; Persona create and not-in-use edits; custom Action writes; audit events; telemetry; Copilot write tags and wake refusals. Two e2e specs. | 2 |
| 4. Human-approved writes | Proposal store and resolve hook; `request_publish` with fingerprint, supersede and rebind; round-limit, in-use Persona and Grill cards, including `reset_session_action`; `get_proposal`; `published_by_json` and Version history attribution; two e2e specs; security and workflows docs completed. | 3 |

Each phase leaves the flag off by default, so the work can land as several separate changes.

## Risks and edges

- **Context cost is still non-zero.** The tool is listed even with the flag off. The byte-budget
  test keeps it at or under 1.5 KB.
- **No client-side typing.** A harness cannot check `input` types before sending.
  - The daemon returns precise `issues` paths, and `describe` gives the exact schema.
  - An agent that skips `describe` will see more `invalid_input` round trips.
- **Prompt-injected authoring.** An agent reading untrusted text can still change drafts and
  custom Actions directly.
  - Drafts and custom Actions only reach a run through a human-approved publish, and that card
    shows the change summary.
  - Persona edits that reach live consumers, and Grill edits, are carded.
  - Persona creation is direct, but a new Persona has no consumers until something names it.
    Naming it on a task goes through task tools; naming it in a workflow goes through publish.
- **Loopback trust boundary.** As `docs/workflows.md` already says for
  `configure_workflow_command`, a local process able to answer `/api/reviews` could equally write
  through `/api/workflows`. These cards stop Mission Control's own agents, Foreman and delegated
  sessions from approving. They do not stop shell code running as the operator.
- **Flattening graphs.** `confirmReplaceGraph` keeps a stage-list call from silently flattening a
  graph that only Graph view can show.

## Out of scope

- A per-workflow change-log table or history view beyond version attribution.
- Upgrading other sessions' bindings, and editing a binding in place.
- Importing a Persona from a file path or reimporting one.
- Writing the Command catalog. `configure_workflow_command` remains the only session path.
- Editing shipped built-in workflow definitions; only their round limits are in scope. Built-in
  Personas and Actions stay read-only, apart from built-in Persona repository access and Grill.
- Presence or locking in the builder.
