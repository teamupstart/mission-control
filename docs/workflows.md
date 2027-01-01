# Workflows and Personas

## Workflow controls through MCP

Mission Control's MCP exposes the same workflow runtime controls as the dashboard. A session
can read and control its own workflow without delegation. Reading or controlling another
session's workflows requires the operator to enable **Control other sessions** on the calling
session, using the desktop dashboard. The grant is transient and revocable; the MCP cannot enable it.
Every one of these tools requires a current signed Registry session credential alongside the machine token.
Caller identity comes from that credential, never from a supplied session id or working directory.
Bindings must match both the current session and its conversation identity. Reattachment checks
both the source binding and destination; delivery actions also check the packet's original destination.
An orphaned or historical binding that cannot establish current ownership requires delegation.
Delegation permits the request. The destination must still belong to the same unfinished task or
work unit, as verified from the task assignment or recorded launch. Matching a pool slot, branch,
agent or directory alone never establishes ownership.

`list_workflow_runs` accepts optional `status`, `workflowId`, `session`, `limit`
(1 through 200), and `cursor` filters. Follow its `nextCursor` until it is null.
It lists V1 and [V2](workflows-v2.md) runs together, newest first. `trigger_workflow_action` is for V1:
for a V2 run it answers 409 with the code `not_for_v2` and names what to do instead.
`get_workflow_run({runId})` returns the dashboard's run detail, including the binding,
submissions, deliveries, and current recovery options. Inspect that state before taking an action.
For [compact status and queue controls](#workflow-check-controls-preview), use
`get_workflow_run({runId, view: "compact"})` with the preview enabled.
If the serialized result would fill the MCP stdio buffer, the tool returns
`workflow_run_detail_too_large` and the connection stays open. Open the run in the Mission Control
dashboard for its full detail and recovery actions. With the
[recovery flag](#recovery-from-a-session) on, a stopped run's detail also carries
`recoveryChoices`, and the fallback keeps them.
Command attempts in that detail carry bounded artifact descriptors, never full output bodies.
Read one stream with
`read_workflow_command_output({runId, attemptId, artifactId, cursor?, limit?})`, using the
opaque ids from run detail and following `nextCursor` until it is null. A page is at most 64
KiB. The same owning-session and **Control other sessions** authorization applies. A CodeRabbit
attempt's `findings` stream lists verified findings first, then any findings CodeRabbit could not
verify as `unverified_finding` rows labelled `unverified, may be wrong`. That full stream is the
operator's, read in the dashboard with **Load findings**. A session reading through this tool sees
the verified findings only: each row is parsed and the stream ends at the first row that is not a
verified finding, whatever its spelling or order. A CodeRabbit attempt's stderr is the vendor's own
prose, so it is operator-only for a session and the repair packet does not point at it. The attempt's raw stdout
is served to it only as the same approved-field projection the repair output tail uses (a finding's
severity, file, lines, title, comment and instructions, and the completion's status and gate counts;
unknown events, other properties, `message` text and stderr are dropped), paged over the projected
text, and not at all when it holds, or may hold, an unverified record. The dashboard's retained copy is
the whole raw stream, stdout and stderr, exactly as Mission Control has always kept and shown it: it is
the operator's own diagnostic copy (it is what "Inspect this attempt's retained CodeRabbit output" opens),
so the rule that stderr, account data and vendor text are not surfaced governs what a session, a
Persona, a diagnostic or a live event stream carries, not this viewer. The operator decided to keep it.
Act on the verified findings; the unverified
rows are never part of the gate and are not a reason to change code.

`configure_workflow_command({runId, slot, command})` sets the argv one slot (`test`, `lint`,
`typecheck`, `build`, or `documentation`) runs for the repository of the caller's **own** run. The
operator confirms it on a `request_input` card that Mission Control itself raises on the session,
not one the session writes: the card names the run, the slot, the repository, and the argv as a
JSON array, so arguments that read the same when joined with spaces stay distinct. The daemon
records the card's review id on the run when it creates it, and only an answer on a card it
recorded counts, so a session that copies the card into a review of its own authorizes nothing.
The tool waits on that card until it is answered. The daemon accepts the write only when the human (not Foreman, a standing approval, or a
controlling session) chose **Configure this Command** on exactly that card, after the run started;
it recomputes the card from the run, slot, repository, and argv rather than trusting a card the
session phrased, and the card's title and body must be the daemon's own text too. Each answer
authorizes one write and is spent by it, so re-proposing an argv after the operator changed the
override in Library needs a fresh answer; a call naming the argv the override already holds writes
nothing and needs none. Otherwise it
refuses with 403 and stores nothing. Like every dashboard answer, this rests on the dashboard
API's trust boundary: a local process that can answer a card through `/api/reviews` could equally
write the catalog through `/api/workflow-commands`. It
writes that repository's override in Library › Commands, replacing any override the repository
already had, and never touches the machine-wide default. The repository comes from the run's
binding, not from the request. **Control other sessions** does not extend to it: it changes the
operator's Command catalog, so only the session that owns the run may call it, and only while the
run has not finished. While a check for that slot is still running in the run, the call is refused
until it finishes, because that check's outcome decides whether its run is returned to the budget. After the write it returns to the run budget only the run's finished
executions of that slot in which the repository did not provide a different argv, so the corrected
command runs on the next submission instead of being skipped as already spent. A command that
actually ran is never returned, and spending stays with the argv that spent it: configuring an argv
gives back whatever it had already spent, so switching from A to B and back to A cannot run A again.
Each argv runs at most its run budget in one workflow run, and naming the command that already ran
changes nothing. [Command nodes](#command-nodes) describes when a repair packet asks for it.

`trigger_workflow_action` takes a `request` containing `action`, the appropriate target ID,
and `parameters` using the dashboard's existing request body schema:

```json
{
  "request": {
    "action": "grant-rounds",
    "runId": "the-run-id",
    "parameters": { "requestId": "grant-intent-1", "rounds": 2 }
  }
}
```

| Actions | Target | Additional parameters |
| --- | --- | --- |
| `grant-rounds` | `runId` | `rounds`; with `headless-mode` on only the operator's pick runs it, see [Recovery from a session](#recovery-from-a-session) |
| `cancel-and-publish` | `runId` | [Workflow attention](#workflow-attention-preview) must be on. Omit `publish` for the normal checkout check. Pass `false` only to detach without a PR. |
| `cancel`, `prepare-pr` | `runId` | None |
| `recheck-inspector` | `runId` | Optional `retryHead` and `retryAt` together for a failed review, or `recoverStaleGrant` for [legacy grant recovery](#legacy-inspector-grant-recovery) |
| `retry` | `runId` | Optional `nodeAttemptId`. With [check controls](#workflow-check-controls-preview), pair it with `moveToFront: true` to prioritize an overdue Command. |
| `resubmit` | `runId` | Optional `resubmitUnchanged` and `evidence` |
| `restart-full` | `runId` | `confirmation` when required by the server |
| `set-nodes-disabled` | `runId` | `nodeIds`, `disabled`. With the Inbox stage ledger on, see [check controls](#workflow-check-controls-preview) for the grant and scope. |
| `set-persona-directive` | `runId` | `nodeId`, `feedback` |
| `remove-persona-directive` | `runId` | `nodeId` |
| `recover-evidence`, `retry-evidence-readiness` | `runId`, `submissionId` | None |
| `override-evidence-readiness` | `runId`, `submissionId` | `reason`, `acknowledgedRisk: true` |
| `retry-delivery` | `deliveryId` | `expectedSessionId`, `expectedNoteKey` |
| `resolve-delivery` | `deliveryId` | `resolution`: `mark_delivered` or `discard_and_new_round`; the latter also needs `expectedSessionId`, `expectedNoteKey`, and any required `confirmation` |
| `submit` | `bindingId` | Optional `evidence`; also implements **Run again** |
| `reattach` | `bindingId` | `sessionId` |
| `start-review` | `sessionId` | Optional `evidence` |

All parameter objects require a `requestId` except `reattach`. Keep the same request ID when
retrying the same intent after a lost response; give a new intent a new ID. Full restarts use
the exact confirmation `RESTART FULL WORKFLOW`; discarding an uncertain delivery uses
`DISCARD AND SEND A NEW REPAIR ROUND` when the server requires confirmation. To deliberately
review unchanged work, use `resubmit` with `resubmitUnchanged: true`.

These tools pass through daemon-owned `/mcp/workflows/list`, `/read`,
`/read-command-output`, and `/act` authorization
routes. Run-list ownership is filtered in SQL before pagination. Allowed reads and actions
use the existing dashboard handlers with MCP/agent telemetry attribution for actions.
They do not impersonate a human. Use them for operator-authorized workflow actions. The daemon
retains ownership of state transitions, round limits, idempotency, evidence policy, confirmation
checks, and delivery/session matching. Failed calls return the daemon's error without an automatic
retry or fallback. To read workflow definitions, Personas, Session Actions and Commands, use
[workflow authoring through MCP](#workflow-authoring-through-mcp).

## Workflow authoring through MCP

The `workflow_library` MCP tool lets a session read Mission Control's workflow library through
the MCP server alone, with no Workflow Builder involved. It is on by default behind the
`workflow-mcp-authoring` flag in **Settings > Feature flags > Advanced**, and only the operator can
toggle it. It reads, validates, and writes drafts, Personas and custom Session Actions directly. Publishing a
version, changing a built-in's round limits, and editing a Persona in use or the built-in Grill
action raise an Inbox card instead, and only your answer applies them; see
[approval cards](#approval-cards).

The tool takes two fields, `operation` and `input`, and its definition never grows as operations
are added. Call `describe` with no input to list every operation with its gate and a one-line
summary, then `describe` with `{"operation": name}` for that operation's input schema, an example
and the result shape. The schema is rendered from the same Zod schema the daemon validates with,
so it cannot drift from what is enforced.

Every workflow the tool returns names its `engine`, `v1` or `v2`. `create_workflow` and a `validate`
candidate take `engine`, and leaving it out means `v1`. `v2` needs the
[Workflows V2](workflows-v2.md) preview. A workflow never changes engine, so `update_workflow`
accepts `engine` only when it is the one the workflow has. V2 has no `completionPolicy`,
`resumptionPolicy` or `evidenceReadinessPolicy`: they are left out of its results, and a write that
sets one is refused.

| Operation | Input | Result |
| --- | --- | --- |
| `describe` | `operation?` | The operation index, or one operation's schema, example and result |
| `list_workflows` | `includeArchived?`, `query?`, `cursor?`, `limit?` (1 to 100) | Workflows by name, built-ins included, with `nextCursor` |
| `get_workflow` | `workflowId`, `detail?` | Policies, binding defaults, `draftRevision`, the draft as a stage list (or why only Graph view can show it), errors and warnings, usage (task-kind defaults and bindings per version) and the newest 10 versions |
| `get_version` | `workflowId`, `version`, `detail?` | The frozen version's stages and its Persona and Session Action snapshots, each marked outdated when its source has changed since |
| `validate` | `workflowId` and `expectedDraftRevision`, or a `candidate` | `valid`, `errors`, `warnings`, `pipelineView {available, blockers}` and the stage list. Nothing is saved |
| `list_personas`, `get_persona` | filters, or `personaId` and `includeGuidance?` | Identity, revision, routing, repository access and `inUse`; `get_persona` adds the residents and open tasks that use it, and the guidance on request |
| `list_session_actions`, `get_session_action` | filters, or `sessionActionId` and `includeInstruction?` | Identity, revision, completion, required skill, `addableAsStage` and `editable`, `workflowEngine` when only one engine can run it, and the instruction on request |
| `list_commands` | none | Each Command slot: interpreter, whether this build offers it, the default command, override repository roots and limits |
| `get_proposal` | `reviewId` | One of your own approval requests: `pending`, or its outcome once answered. Another session's request reads as `not_found` |

`get_version` also returns `publishedBy` (see [attribution](#approval-cards)) and a
`changeSummary` against the version before it: a few bounded lines naming stages added, removed,
reordered or changed, policies and binding defaults changed, and refreshed Persona and Action
snapshots. `get_workflow` lists `publishedBy` on each of its recent versions.

**Direct writes.** These change the library at once, through the same managers the Library's
buttons use. A workflow written here opens in the builder exactly as one made there, and an open
builder follows the write: a clean draft reloads, and one with unsaved edits keeps them behind
the "A newer draft revision exists" banner.

| Operation | Input | Result |
| --- | --- | --- |
| `create_workflow` | `name`, `description?`, `stages?` or `graph?`, `completionPolicy?`, `resumptionPolicy?`, `evidenceReadinessPolicy?`, `bindingDefaults?` | The workflow, its `draftRevision`, stage list, `pipelineView` and `validation` (errors and warnings) |
| `duplicate_workflow` | `sourceWorkflowId` (a built-in or custom workflow), `name` | The copy, as above, and `evidenceReadinessReset`: a copy starts with evidence preflight off. It is the builder's Duplicate |
| `update_workflow` | `workflowId`, `expectedDraftRevision`, and any of `name`, `description`, `stages` or `graph`, `confirmReplaceGraph`, the policies and `bindingDefaults` | As `create_workflow` |
| `delete_workflow` | `workflowId`, `expectedDraftRevision` | `deletedWorkflowId`. Only a workflow never published |
| `archive_workflow`, `restore_workflow` | `workflowId`, `expectedDraftRevision` | The workflow and its new `draftRevision` |
| `create_persona` | `name`, `description?`, `guidanceMarkdown`, `runner?`, `model?`, `effort?`, `repositoryAccess?` | The Persona. Guidance is text: there is no import from a file path |
| `update_persona`, `archive_persona` | `personaId`, `expectedRevision`, and the fields to change | The Persona, or an approval card while it is in use |
| `set_persona_repository_access` | `personaId`, `expectedAccessRevision`, `repositoryAccess` (`none` or `read`) | The Persona, or an approval card while it is in use |
| `create_session_action` | `name`, `description?`, `promptMarkdown`, `requiredSkillId?`, `completion?` | The Session Action |
| `update_session_action`, `archive_session_action` | `sessionActionId`, `expectedRevision`, and the fields to change | The Session Action. An edit to Grill raises an approval card |

Each write is direct, with the flag as its only gate, but it is checked as the Library checks it:

- **Revision tokens.** Every edit names the revision it was read at: `expectedDraftRevision` for
  a workflow, `expectedRevision` for a Persona or Session Action, and `expectedAccessRevision`
  for repository access. A stale one is refused with `revision_conflict`, and `current` carries
  the live revision, so a retry needs no extra read.
- **Retries.** Names are unique, so a create retried after it succeeded is refused with
  `name_conflict`, and `current.id` names the one it made. `duplicate_workflow` requires a name
  for the same reason.
- **Built-ins.** A built-in workflow is refused with `builtin`; duplicate it and edit the copy,
  or ask for new repair round limits with `request_round_limit`. Built-in Personas are refused
  the same way, and so is every built-in Session Action write except an edit or reset of Grill,
  which raises an approval card.
- **Personas in use.** A Persona that a resident profile names, or that a task which is not done
  or cancelled names, is not written at once: the edit raises an approval card listing those
  uses. The check and the write run in one step, so no use can appear between them. Creating a
  new Persona is always direct.
- **Lifecycle rules.** Archiving a workflow a session is bound to is refused with
  `active_binding`, and archiving or deleting a task kind's dispatch default with `kind_default`.
  Deleting a published workflow is refused with `published`; archive it instead. Editing an
  archived workflow is refused with `archived`; restore it first.
- **Repository access.** Asking for `read` access on create, or setting access at all, is
  refused with `flag_disabled` while the Persona repository access preview is off.

**Audit and telemetry.** Every write, applied or refused after its input parsed, leaves one
`workflow_library_write` event on the calling session, with the operation, the target's kind
and id, the revision before and after, the outcome, the actor (`session:<id>`) and, for a
refusal, its code. The write and its event are committed together: if the event cannot be
written, the write is rolled back, the dashboard hears of no change, and the call fails with
`unavailable`. It also records one action under the Library's own action name
(`workflow.create`, `persona.edit`, `library.action_create` and so on), with the surface `mcp` and
an agent as the actor. See [the action manifest](observability-action-manifest.md).

### Approval cards

Four writes reach work that is already running, so a session can only ask for them:

| Operation | Input | What your approval does |
| --- | --- | --- |
| `request_publish` | `workflowId`, `expectedDraftRevision`, `rebindMyBinding?` | Publishes the draft as the next version. With `rebindMyBinding`, also moves the asking session's own binding of this workflow to it, cancelling that binding's active run |
| `request_round_limit` | `workflowId` (a built-in), `maxRepairRounds` (null for the shipped value), `judgeRepairPolicy?` | Changes the built-in's repair round limits for new bindings, as **Built-in repair settings** does |
| `update_persona`, `archive_persona`, `set_persona_repository_access` on a Persona in use | As above | Writes the edit to the Persona every resident and open task that uses it reads |
| `update_session_action` on Grill, `reset_session_action` | `sessionActionId`, `expectedRevision`, and the fields to change | Changes, or puts back on what ships, the instruction every later Grill-me-first task receives |

The call returns at once with `{status: "pending_approval", reviewId, superseded}` and raises a
card in the Inbox under the asking session. The card is in Mission Control's own words: what
changes (for a publish, a change summary against the current version, its warnings, and the task
kinds and bindings it affects; for a Persona or Grill, each changed field's old and new value
and a diff of the text, with a few unchanged lines around each change), with anything the session
wrote shown only as a clipped name or inside a quoted, bounded block. A change too large to show
whole on a card is refused with `invalid_input` rather than carded, so an approval never covers
text the card left out. Its buttons apply or decline it, for example **Publish v3** and
**Don't publish**.

- **Only you apply it.** An answer from Foreman, a standing approval, `mctl`, a home session or a
  session controlling another is refused and audited, and the card stays open.
- **Against what you saw.** Approving re-checks the draft revision, the snapshot fingerprint and
  the version number for a publish, the current limits for a round-limit card, and the revision
  for a Persona or Grill. If any changed, the card settles `stale` and nothing is written.
- **One open card per target.** A newer request for the same workflow, Persona or action
  supersedes the open card; the same request again returns the open card.
- **Outcomes.** `applied`, `declined` (declined or dismissed; a card offers no **Chat about it**),
  `stale`, `superseded` or `withdrawn` (the session withdrew it with `withdraw_question`). An
  operator's answer, and so `applied`, `declined` or `stale`, reaches the session as a message. A
  card a newer request replaced settles `superseded` with no answer, so no message arrives for it:
  `get_proposal` reads every outcome at any time. Each step leaves a `workflow_library_write`
  event under the asking session's id.
- **Already published.** `request_publish` on a draft revision and snapshot that are already a
  version returns `{status: "already_published", version}` and raises no card. An unchanged
  draft whose frozen Persona or Action has changed since is a new snapshot, so it asks for the
  next version: that is how you refresh a version's snapshots.
- **After the session ends.** A card outlives the session that asked. The Inbox lists it on its
  own under **Workflow cards**, still answerable, and an approval still applies; a
  rebind it asked for is skipped. This listing does not depend on the preview flag.

A version published through a card records who asked: while the preview is on, the Library's
version history shows "Requested by <session> · approved by you", and a version published with
the Library's own **Publish** shows "Published from the Library". See
[version attribution](library-and-line.md#version-attribution).

**Compact reads.** Reads omit positions, guidance and instruction text unless asked. A draft is
returned as the same stage list `validate` accepts: an evaluation stage is
`{members: [{persona, nodeId}, {check, nodeId}], joinId?}` and a Session Action stage is
`{action, nodeId}`. A diagnostic on a stage member carries its `stage` and `member` index.
`detail: "full"` adds the exact graph.

**Candidate drafts.** A `candidate` is a stage list (`stages`) for a linear workflow or a full
`graph` for anything else, never both. A stage list is compiled exactly as Pipeline view would
compile it, keeping each `nodeId` it names and reusing existing nodes for the same Persona,
Command or Action when it names none. A graph needs node ids; a missing edge id becomes
`source~port~target~port`, and a missing position takes the node's old position or the next free
cell on the builder's grid. Sending a stage list against a draft only Graph view can show is
refused with `graph_only_draft` and its blockers, unless `confirmReplaceGraph` is set.

**Warnings.** `validate` and `get_workflow` list three non-blocking warnings beside the errors.
A draft with warnings and no errors is still `valid`, and publishing never checks them.

| Code | When |
| --- | --- |
| `check_command_unconfigured` | A Check names a command slot that has no default command and no repository override, so the check will be skipped at run time |
| `check_slot_not_offered` | A Check names a slot this build hides, such as `inspector` while `local-inspector-opt-in` is off |
| `published_snapshot_outdated` | The current published version froze a Persona or Session Action that has changed since. Republishing would pick up the change |

The Workflow Builder shows the same warnings in its validation rails while the preview is on.
See [the workflow builder's warnings](library-and-line.md#warnings-and-repair-resumption-in-the-workflow-builder).

**Errors.** Every failure is `{ok: false, code, message, hint?, issues?, current?, blockers?}`.
`issues` lists each schema problem with its path from `input`.

| Code | Status | When |
| --- | --- | --- |
| `caller_required` | 403 | The call carries the machine token but no current signed session credential |
| `flag_disabled` | 403 | The `workflow-mcp-authoring` flag is off (the tool stays listed), or a Persona write asks for repository access while that flag is off |
| `invalid_input` | 400 | An unknown operation, input that fails its schema, a bad cursor, both `stages` and `graph`, or a request body over the size limit |
| `not_found` | 404 | No workflow, version, Persona or Session Action has that id |
| `revision_conflict` | 409 | A revision token is not the live revision; `current` carries it |
| `graph_only_draft` | 409 | A stage list would replace a draft only Graph view can show |
| `name_conflict` | 409 | Another workflow, Persona or Session Action has the name; `current.id` names it |
| `builtin` | 409 | The target ships with Mission Control and is not changed through this tool |
| `archived`, `not_archived` | 409 | The workflow is archived (restore it first), or a restore names one that is not |
| `active_binding` | 409 | A session is bound to a version of the workflow being archived |
| `kind_default` | 409 | The workflow is a task kind's dispatch default; `current.kinds` lists them |
| `published` | 409 | A workflow with published versions cannot be deleted |
| `persona_in_use` | 409 | No longer returned: an edit to a Persona in use raises an approval card. Kept for older clients |
| `validation` | 400 | `request_publish` on a draft with errors; `diagnostics` lists them |
| `unsupported_effort` | 400 | The Persona's provider and model do not offer that reasoning effort |
| `library_result_too_large` | 413 | The result would overflow the MCP client's buffer. Narrow the request |
| `unavailable` | 503 | A manager the operation needs is not available, or the MCP server could not reach the daemon |

Every call passes through the daemon route `POST /mcp/workflow-library`, which checks the machine
token, then the signed caller, then the flag, then the operation and its input. Each call is
tagged `workflow_library:<operation>`, so Copilot may make every read at any time, and may write
or ask for an approval only on a turn the operator started. On a wake turn the Copilot gate refuses a write with
`copilot_wake_cannot_act` before it reaches the route.

The **Follow the review** guided tour is the fastest orientation to the run side of
everything below: it walks one real No-Mistakes Review run stage by stage, from Settings or the ⌘K palette; see [guided tours](ui.md#guided-tours).

A Persona is a reusable Markdown review role, not an agent, terminal session, Foreman rule,
or GitHub Inspector setting. Personas you create or import live in Mission Control's SQLite
database. Their name, description, optional provider, model and effort overrides, and guidance are
revisioned together. Saves use compare-and-swap, so a second tab editing an older revision
gets an explicit conflict and keeps its local text. Archive is soft: archived Personas are
read-only, remain addressable for future published history, and continue reserving their
normalized names.

Foreman's fixed **System profile** also appears in **Library → Personas**, but it is not a
Persona and never enters this catalog. It edits Foreman's global standing guidance only.
Workflow stage pickers and graph validation resolve exclusively against real `PersonaView`
rows, so a forged `foreman` reviewer is unknown. Ensemble evaluator and panel-judge choices
use that same supplied Persona catalog, so Foreman is unavailable there as well. Editing,
clearing, or resetting the System profile creates no Persona revision, Registry row, SSE
event, workflow snapshot, or ensemble metadata.

Guidance is exact text. Accepted Markdown is not trimmed or newline-normalized when it is
created or updated. Copy writes that same text to the browser clipboard, download writes it
to a local `.md` Blob, and both imports store the document unchanged after deriving a proposed
name from the first level-one heading or the filename. Download URLs are revoked after the
click. Duplicate creates a new Persona rather than editing the source.

### Persona routing

Each saved Persona shows the provider and model its reviews use by default. A Persona's
provider override takes precedence over the app-wide provider. Its model override takes
precedence over the daemon's `MISSION_WORKFLOW_PERSONA_MODEL`. If neither supplies a model,
the review uses the selected provider's [shipped Persona default](configuration.md).
A stored provider id
unknown to an older build is reported and falls back through the shared provider ladder.
Each attempt is a fresh, tool-less provider call. The actual provider and model are recorded
on the attempt so history never has to re-resolve them from current settings.
Published workflow versions freeze those routing fields with the Persona guidance. No-Mistakes
Review v16 pins its eight snapshots to `codex`, with Code Design Reviewer on `gpt-5.6-sol` and
the other seven on `gpt-5.6-terra`. Versions 21 through 23 use `gpt-6-sol` for all eight.
App-wide and environment defaults cannot change these published snapshots. The current
version of every built-in workflow pins no provider or model, so each judge resolves through
the ladder above when it runs. See [inherited routing](#inherited-routing).

A Persona can also recommend a reasoning **effort** (`low`, `medium`, `high`, `xhigh` or
`max`) beside its model, from the **effort** chip in the Persona editor. Unset means no effort
flag at all, so the provider's own default applies exactly as before. The levels offered are
the same capability table sessions and tasks launch with, for the Persona's provider and
model; a Persona that inherits the app provider is offered only the levels every provider
supports. Saving an effort the provider and model do not offer is refused rather than dropped.
Published versions freeze the effort with the model, and it is recorded on each attempt and
model call beside the model and shown wherever that model is shown (`codex · gpt-6-sol · high
effort`). A configured effort the resolved model turns out not to support (an environment
model override, say) is flagged as unsupported and the call runs at the provider default. The
dropped level is recorded on the attempt and logged as `persona_effort_unsupported`, and the
run detail prints it (`codex · gpt-5.6-luna · max effort unsupported, provider default`), so
a reviewer never runs shallower than configured without saying so.

A workflow can override that default for one reviewer node, without changing the Persona or
copying it. See [per-node provider and model](#per-node-provider-and-model). Built-in
Personas are read-only, so a node override is how you set effort for one of them.

### Importing a Persona from a file

There are two ways to bring an externally-authored Markdown role in, and they differ in one
thing that matters:

- **Import .md** picks a file with the browser's file dialog. The bytes are uploaded and stored.
  Mission Control never learns where the file was, so nothing can be said later about it.
- **Import from path** names an absolute path *on the machine the daemon runs on*. The daemon
  reads that file itself, which is what lets the Persona remember where its guidance came from.

An imported Persona is an ordinary Persona: revisioned, editable, archivable, offered to any
workflow stage. What it carries in addition is **provenance** - the source path, the enclosing
git worktree when there is one, the version from the nearest `.claude-plugin/plugin.json` when
the file sits under an installed Claude Code plugin, a sha256 of the exact bytes read, and when
it was imported. The editor prints the path and the timestamp under the Persona's name.

The name comes from the document's first level-one heading (or the filename, when it has none)
and the description from the paragraph under it - the same rule the built-ins and **Import .md**
use, so one document arrives under one name however it got here.

The path is refused, by name, when it is not absolute, when nothing is there, when it is not a
regular file, when it is not valid UTF-8 or contains NUL bytes, or when it is larger than the
100,000-byte guidance limit. An oversized file is **refused rather than truncated**: a Persona
carrying a prefix of its source would still be a valid reviewer while judging with less
authority than the document it names.

#### Upstream changes

Source files move on - a plugin upgrade, a `git pull`. Mission Control re-reads every imported
Persona's source when an authoring surface opens and when you press **Check upstream**, hashes
what it finds, and compares it with the hash recorded at import. Nothing is watched or polled in
the background, and nothing is ever adopted automatically.

A Persona whose source has changed is tagged `upstream changed` in the Persona list and on its
Library card, and its editor says so. One whose source cannot be read at all - deleted, moved,
replaced by a directory, grown past the limit - is tagged `source missing`. In both cases the
**stored guidance is unchanged and is still exactly what runs**.

**Re-import from source** adopts the file's current text as a new revision through the same
compare-and-swap as any other save, so a re-import from a stale tab is refused rather than
overwriting whatever landed first. It replaces the guidance and the provenance record; the name
and description stay yours, because you may have edited them and because a heading that now
collides with another Persona would otherwise make the change impossible to adopt at all.

Published workflow versions and ensemble evaluations are untouched by all of this. A published
version carries its own copy of the guidance it was published with, exactly as it does for an
edited or archived Persona (see
[Workflow drafts and published versions](#workflow-drafts-and-published-versions)), so an upstream
edit can never change what a judge already scored with. Adopting drift into a workflow is two
deliberate steps: re-import, then publish a new version.

Re-import is refused for a built-in, for an archived Persona, and for one that was authored in
the editor rather than imported - there is no source file to re-read, and the refusal says so.

The motivating source for this is [UpstartClaw](https://github.com/teamupstart/claude-code-extensions)'s
`agent-team` role documents (Reviewer, Tester, and the rest), which are shaped as
persona-plus-DO/DON'T contracts and read as review roles almost unchanged. Point **Import from
path** at one inside the installed plugin, for example
`~/.claude/plugins/.../plugins/agent-team/references/roles/reviewer.md`, and the Persona records
the plugin version it was adapted from. When the plugin is upgraded, the badge appears and the
diff is yours to adopt. None of those documents are copied into this repository: they are the
plugin's to version, and an imported Persona is your database's content.

### Built-in Personas

Fourteen ready-made review roles ship with the application. Nothing has to be
imported: they are in the Personas tab of a fresh install, and any workflow stage can pick
one immediately.

| Persona | What it judges |
|---|---|
| Intent Conformance Judge | Whether the intended feature and explicit interfaces and constraints are satisfied. Allows plan deviations, extra tests, and accompanying bug fixes |
| Test Coverage Judge | Whether tests appropriately cover changed material executable behavior, including happy paths, boundaries, and exception cases, and whether each test actually proves what its name claims |
| Root Cause & Regression Judge | Whether the fix addresses the demonstrated cause and regression tests fail before the fix and pass afterward |
| Plan Consistency Judge | Agreement among plan files, requirements, interfaces, and decisions, including sections within one phase |
| Phase Dependencies Judge | Valid sequencing, producer/consumer contracts, and safe intermediate states across phases or tasks |
| Plan Feasibility Judge | Whether the proposed work fits repository constraints and has achievable validation steps |
| Code Risk Reviewer | Risk the changed code introduces: bugs, security, performance, breaking changes, error handling. Never style, formatting, linting, or types |
| Test Evidence Auditor | Whether the evidence shows the intent working end to end, with visual evidence required for anything a user will see |
| Documentation Steward | Documentation this change made stale, against a one-owner-per-fact placement policy |
| Documentation Consistency Judge | Agreement across changed documents and their relevant current references |
| Conciseness & Reference Judge | Useful prose, necessary context, and precise references instead of repeated explanations |
| Slop Filter | Low-signal code, tests, comments, and prose that add no trustworthy behavior or useful explanation |
| Code Quality Judge | Final local judgment of correctness, security, resource lifetime, error handling, compatibility, and regression evidence before pull request creation |
| Code Design Reviewer | The design of the change: appropriate abstractions, SOLID without Liskov, DRY, composition over inheritance, encapsulation, unrepresentable illegal states, and explicit dependencies. Scoped to the submitted change, and never style or types |

A fifteenth built-in, **Sidekick**, is not a review role: it is the project manager on call and
the default role of the built-in [Sidekick resident](residents.md#built-in-residents). It is
listed and read-only like the others.

They are **app data, not your data**, and the Persona rail groups them under `Built-in`, apart
from the ones you wrote. Each
carries exactly the guidance the build was made from. An upgrade that improves a role updates
the current catalog, so drafts and newly published versions use the new guidance. Versions you
publish from editable workflows keep the guidance they were published with and history marks
them outdated. Adopting changed guidance in those workflows requires publishing a new version.
[Built-in workflow versions](#built-in-workflows) follow the snapshot rules described below.
Opening a built-in shows it read-only: there is no Save to press, Archive is absent, and there
is a line saying why. **Duplicate to edit** is the promoted verb and the way to a version you own - the
copy is an ordinary Persona with its own name, editable, archivable, and never touched by an
upgrade. Their guidance is still exactly as visible as any other: Copy Markdown, Download .md
and the preview all work, from the header's `⋯` menu.

Because they always exist, their names are reserved: creating or renaming a Persona to
`Code Risk Reviewer` is refused the way any duplicate name is. The one exception is
historical - a Persona you imported from these documents before they shipped built-in keeps
the name it already reserved, and the built-in it shadows stays hidden behind your copy.
Archive or rename your copy to see the built-in.

The authored Markdown is in this repository under [`personas/`](../personas/), one document per role,
and it is compiled into the build - run `npm run personas` after editing one, and commit the
generated module. Each document's first level-one heading is the Persona's name and the
paragraph under it is the description. Sidekick's document is exact operator text with no
heading, so its name and description are stated in `src/server/workflows/builtin-personas.ts`.
**Import .md** shares only the heading-to-name rule;
an imported Persona's description stays empty.

The eight are written to compose, and they ship already composed: **No-Mistakes Review** is the
built-in workflow below. Intent Conformance Judge and Test Coverage Judge run together as the
first Persona gate behind one All-pass Join. Code Risk Reviewer, Code Quality Judge and Code
Design Reviewer run together behind a second All-pass Join. Test Evidence Auditor, Documentation
Steward and Slop Filter then run together behind a third All-pass Join, immediately before the
verified Pull Request action.

Code Design Reviewer is the one whose subject the other two refuse on purpose: Code Risk
Reviewer is told not to infer a flaw from code shape or to demand an abstraction as the price
of passing, and Code Quality Judge raises structure only where it hides a defect. So design
is judged by its own role, under its own non-softenable limits - the finding has to be in the
submitted change or in code that change directly extends, it has to name the concrete cost
rather than the principle, and a repository-wide refactor is never the price of passing. None of them restates the engine's own
review contract or output format, which every Persona prompt already carries, so editing your
copy changes what that role judges, not how it replies.

### Built-in workflows

These ready-made workflows ship already published in the Library:

| Workflow | Judges, in stage order | Finishes with |
| --- | --- | --- |
| **General Review** | Intent Conformance; then Code Risk, Code Quality, and Test Coverage; then Test Evidence and Slop Filter | Verified Pull Request action |
| **Bug Fix Review** | Intent Conformance; then Root Cause & Regression, Code Risk, and Test Coverage; then Test Evidence and Slop Filter | Verified Pull Request action |
| **No-Mistakes Review (High Rigor)** | Intent Conformance and Test Coverage; then Code Risk, Code Quality, and Code Design; then Test Evidence, Documentation, and Slop Filter | Verified Pull Request action, then GitHub Inspector |
| **Plan Validation** | Intent Conformance; then Plan Consistency, Phase Dependencies, and Plan Feasibility | Verified Pull Request action |
| **Local Plan Validation** | The same plan review roles over an exact local revision | Local plan publication |
| **Documentation Review** | Intent Conformance; then Documentation Steward, Documentation Consistency, and Conciseness & Reference | Verified Pull Request action |

General suits ordinary changes. Bug Fix trades general quality review for causal and regression
proof. High Rigor adds design and documentation review plus remote Inspector follow-through for
complex work. The three implementation workflows begin with configured typecheck, test, and lint
Commands in parallel.
Unconfigured slots skip and pass. All presets use Foreman complete, live repair delivery, and
automatic resumption, subject to the existing trust and execution settings. See
[Built-in repair settings](#built-in-repair-settings) for the default limits and overrides.
[Workflows V2](workflows-v2.md#built-in-workflows) has the same six workflows.
The current versions pin no provider or model: each judge uses its Persona's routing, then
the app-wide provider and model defaults. Earlier published versions retain their pinned Codex
routing for existing bindings.

Plan Validation v2 follows its judges with the verified Pull Request action. It has no code-test
Commands, Slop Filter, or Inspector gate. Existing v1 bindings retain their review-only graph;
upgrade or rebind them explicitly to add publication. Custom workflows retain their own authored
completion behavior. Plan Validation compares
complete relevant plan files, not just changed hunks: repeated requirements and interfaces, phase
producers and consumers, safe intermediate states, and feasible validation steps. Single-phase
plans receive the same checks across their sections and tasks. Missing or truncated comparison
material is reported as a gap. Plan tasks with Persona review receive instructions to register a
frozen text artifact containing the root plan, phase files, relevant unchanged references, and
recorded decisions. Its evidence preflight is advisory; plan judges own document completeness.

#### Documentation Review

The default for [document tasks](dispatch-and-backlog.md) starts with the
`documentation` Command. Configure that slot for the repository's link, anchor, formatting,
generated-reference, or docs-build checks. It uses the normal Command trust and execution
rules; an unconfigured slot reports **Skipped** and passes. There is no hard-coded test suite
or automatic execution of commands found in documentation.

Intent Conformance runs next. Documentation Steward owns accuracy, authoritative placement,
consolidation traceability, and dated verification claims. Documentation Consistency checks
names, deliverables, and dependency contracts across current documents. Conciseness & Reference
checks useful definitions, caller outcomes, decision rationale, and concise references while
preserving local context. The three specialists run together and
must all pass before the Pull Request action. Their guidance lives in the
[Persona sources](../personas/README.md), rather than being repeated here.

Document tasks with Persona review ask the author to register current changed document text,
complete relevant sections of unchanged references, an inventory, source hashes or revisions,
and focused check results. Consolidation evidence includes relevant searches, history, and the
destination text for removed details. Paths or changed hunks alone cannot establish consistency. Review
scope excludes unrelated historical debt, and missing context is disclosed as an evidence gap.
This preset sets **Evidence preflight** to **Off**.

Every judge in this preset has **Recheck after repairs** enabled. In a workflow copy, a Persona's
Routing panel in Pipeline view, or its properties in Graph view, can change that setting. It
forces a fresh review after repairs even when the machine skips previously passing judges.
The choice is frozen on each published node; old graphs without it retain the machine policy.

Documentation Review v2 and No-Mistakes Review v21 use the expanded documentation guidelines.
Earlier published versions retain their original Persona instructions; existing bindings need
the newer version to adopt the updated policy.

#### Inherited routing

The current version of every built-in workflow keeps its previous version's graph, guidance,
policies and binding defaults, and drops only the pinned provider and model. That version is
No-Mistakes Review v24, General Review v4, Bug Fix Review v4, Plan Validation v4, Local Plan
Validation v2 and Documentation Review v3. Built-in Personas are read-only and carry no provider or model
override. Their judges use [Persona routing](#persona-routing) at run time. To route one
judge differently, duplicate the workflow and set a node override, or point the node at
your own Persona. Bindings pinned to an
earlier version keep its Codex routing. Codex retired `gpt-6-sol` for ChatGPT-account sign-in,
so a run on an earlier version fails with `ProviderFailure: The 'gpt-6-sol' model is not
supported when using Codex with a ChatGPT account.` until its task is rebound to the current
version or redispatched.

#### Implementation workflow versions

General Review and Bug Fix Review version 2 and No-Mistakes version 19 add lint to Stage 1.
Their next versions update only the pinned model to `gpt-6-sol`.
Their earlier versions remain available with their original review graphs and completion policies.
The durable No-Mistakes workflow ID remains
`builtin-workflow:no-mistakes-review`; existing bindings are not silently upgraded.

The **Author what runs** guided tour walks No-Mistakes Review - its seven stages, its disabled
Publish, and its binding control - after teaching the three assets it is composed of, and then
follows one already-ended run of it - completed, cancelled or failed - into the Runs page and
its session's Workflows tab. Start it from Settings or the
⌘K palette. See [guided tours](ui.md#guided-tours).

Stage 1 is a deterministic gate: the [`typecheck`, `test`, and `lint` Commands](#command-nodes),
placed ahead of every reviewer so that a failing check costs no model calls at all.
All three are evaluated on the same submission and must pass at their All-pass Join before
anything behind them starts, so one failing gate returns the submission to the session with the
command's own output and **no Persona runs**.

No-Mistakes has typecheck and test from version 3 onward, with lint added in version 19.
Checks run when enabled and configured on the machine. Unconfigured slots report Not run and
pass while preserving the deterministic stage in the graph. The
[Command nodes](#command-nodes) section owns the rules for configured, unconfigured and unauthorized
slots.

Behind it are the eight built-in Personas wired the way they were written to compose. From version
15 through 21, Intent Conformance Judge and Test Coverage Judge are stage 2, running **in parallel on the
same submission** and aggregating at an All-pass Join. This keeps intent drift and inadequate or
misleading tests ahead of the deeper reviews. Code Risk Reviewer, Code Quality Judge and Code Design
Reviewer are stage 3, and Test Evidence Auditor, Documentation Steward and Slop Filter are stage 4.
Version 22 inserts optional YAML-enabled CodeRabbit at stage 2, moving these Persona groups to
stages 3, 4 and 5. Earlier versions retain their original numbering.
Each group runs in parallel behind its own All-pass Join. Every fail returns to the session for
repair, and the Pull Request action does not run until all three Persona stages pass.
Version 23 adds the [Local Inspector](#local-inspector-command-preview) as stage 6, the last
stage before the Pull Request action, so it reviews content every other reviewer already
accepted. With Local review off the stage skips with a note and version 23 behaves as
version 22. See [Local review replaces the GitHub round](#local-review-replaces-the-github-round).

Test Coverage Judge assesses whether the submitted tests appropriately cover changed material
executable behavior through meaningful happy-path, boundary, and exception assertions. It traces
setup to the production path and the assertion to its observable consequence, specifically looking
for tests whose names claim one behavior while their bodies prove another. Test Evidence Auditor
remains separate and later because it judges whether the requested product behavior was demonstrated
end to end, not whether the test suite adequately exercises the changed code.

Code Design Reviewer joined that stage in version 11 rather than taking a stage of its own,
which is what makes it cost one model call per round and no extra wall-clock stage: all three
judge the same submission, so a design finding reaches the session in the **same repair
packet** as a risk finding instead of as a second round arguing about the same code. It is not
placed ahead of the deep reviews because a design objection is not a cheap gate - it costs a
model call to reach either way, and gating on it first would delay risk feedback on a change
whose shape is merely arguable.

Slop Filter joins stage 4 in version 12. It rejects redundant comments, unjustified defensive
branches, hallucinated APIs or imports, mock-only and tautological tests, and padded generic prose.
It shares the stage 4 evidence bundle and repair packet, while its anti-overreach rules require
concrete supplied evidence before it can call an API hallucinated or a boundary check unnecessary.

Code Quality Judge, Code Design Reviewer and Slop Filter remain normal tool-less Personas and judge the same
immutable local evidence bundle as the other roles, including dirty and untracked work, intent,
decisions, transcript, standards, and prior feedback. Version 9 introduced the quality judge as
a singleton stage immediately before Pull Request; version 10 preserves that version and moves
the judge alongside Code Risk Reviewer; version 11 preserves both and adds the design reviewer
to the same stage; version 12 preserves those versions and adds Slop Filter to stage 4.

**Version 8 added the built-in [Pull Request action](#pull-request-actions),
after the reviews and before End.** That is a change of *where the pull request comes from*.
Versions 5 through 7 reach End first and then have the completion policy type a handoff, so the
run is already successful at the moment the pull request is asked for and nothing proves one
arrived. In version 8 the pull request is an authored stage: it types the same skill, and its
`complete` route reaches End once the pull request action has durable adoption evidence.
Comparisons with the reviewed head and publication tree are retained as warnings when they do
not match. A packaging commit may have a new commit id while preserving that tree. End still
means the authored graph succeeded; the separate Inspector completion policy verifies the
published submission before the run can finish. Because the graph
cannot reach End without one, version 8's missing-PR policy is **wait**: a gate that found no
pull request has met a state its own preparation would not fix, and typing a second handoff
would ask for one the run already has. Versions 9 through 19 preserve that action and completion-policy separation. Versions 10 through 19 place the Test Evidence Auditor and Documentation Steward stage
immediately before the action, with Slop Filter joining it in versions 12 through 19.

A passed review in versions 1 through 8 and versions 18 onward is then gated on the
[GitHub Inspector final gate](#github-inspector-final-gate) finding nothing on the pull request.
Versions 9 through 17 complete when their Pull Request action reaches End. Versions 18 onward wait
for Inspector after that action. GitHub Inspector remains independently available for
reviewing pushed heads on GitHub and remains the source of exact-head proof used by Shipping.

In versions 4 through 8 and versions 18 onward, findings require the session to fix, verify, commit and push, then
GitHub Inspector reviews the new head without rerunning the already-passed Personas. Versions 1
through 3 retain their original whole-workflow restart behavior. Versions 5 through 7
automatically return a passed, PR-less review to the session to prepare the pull request;
versions 1 through 4 offer **Prepare PR in session** instead. Every one of those paths
explicitly invokes the bound harness's **Pull Request** skill; if the skill is disabled, its
link has drifted, or the live session has not loaded the current skill generation yet, the
handoff refuses without advancing the run or falling back to an ordinary prose instruction.
Versions 2 through 5 retain their
Manual trigger and Live delivery defaults, while versions 6 onward default to Foreman
complete and Live. Live still requires the subsystem switch and repository allowlist, and
every binding can override the version default. Version 1 retains its original Manual and
Preview defaults for existing pinned bindings.

The workflow list marks it `Built-in`. Its graph is read-only, and Archive and Publish are
disabled. See [Built-in repair settings](#built-in-repair-settings) for the fields you can
edit in the settings rail. **Duplicate** is the way to a version you own - the copy is an
ordinary workflow with its own name, editable, publishable, archivable, and never touched by
an upgrade. Duplicating changes nothing about the built-in, which stays listed and stays
bindable. To have new tasks use your copy, publish it and choose it in each task kind's
**After work** row under **Settings → Tasks** (see
[Dispatch an agent](dispatch-and-backlog.md), under **After work**).

#### Built-in repair settings

Repair settings are editable on every built-in in both Pipeline and Graph. **No-Mistakes Review
(High Rigor)**, **General Review**, and **Bug Fix Review** ship with **15 maximum repair rounds**
and **5** per judge; **Plan Validation**, **Local Plan Validation**, and **Documentation Review**
ship with **10 maximum repair rounds** and **3** per judge (all with **Skip this judge and
continue** selected). Saving repair settings applies to new bindings of any published version,
including bindings Foreman creates. Existing bindings keep the settings they copied. Reset follows
the defaults shipped by the installed build. For workflows you own, edit these fields in the draft
and publish the version.

#### Per-judge repair limits

Set **Maximum repair rounds per judge** and choose what happens when a judge reaches its limit
in Workflow settings. New workflow drafts default to **15** overall repair rounds, **5** per judge,
and **Skip this judge and continue**. Built-in workflows ship with **15 / 5** for code reviews
(**No-Mistakes Review (High Rigor)**, **General Review**, **Bug Fix Review**) and **10 / 3** for
plan and documentation reviews (**Plan Validation**, **Local Plan Validation**, **Documentation
Review**). Per-judge repair limits are always active by default.
Each Persona node gets its own allowance after its first review. Repeated attempts and
evidence captures within one round count once. Changing HEAD or the working tree during
a repair keeps the judge's failure count, even though the new checkout needs fresh proof.
Reattaching starts each judge with its full allowance. Commands and GitHub Inspector use their
own budgets. Once the workflow uses its full repair allowance, a request for another
repair is refused and the run moves to a blocked state.

- **Skip this judge and continue** keeps the last verdict in the run record and skips that
  judge for later repairs until the run ends or is reattached. Other judges and workflow gates can keep working.
- **Pause and let me decide** pauses the run at the judge. In **Runs**, choose
  **Skip judge and continue** or **Cancel run**.

See [judge policy capture and inheritance](workflow-system.md#judge-policy-inheritance) for
how bindings get their policy.
Built-in repair overrides are installation settings
in the daemon database. They are saved through `PUT /api/workflows/:id/round-limit` and are
outside the settings backup.

Because it always exists, its name is reserved: creating or renaming a workflow to
`No-Mistakes Review (High Rigor)` is refused the way any duplicate name is. The one exception is
historical - a workflow you authored under that name before it shipped built-in keeps the name
it already reserved, and the built-in it shadows stays hidden behind your copy while remaining
addressable, so bindings and runs pinned to it keep resolving. Archive or rename your copy to
see the built-in.

Changing the shipped workflow graph appends a **new version**. An existing binding keeps its
graph until you rebind it. Built-in Persona guidance comes from this build's catalog unless a
version explicitly freezes a historical snapshot, so pinning a built-in version alone does not
freeze every Persona's guidance. A guidance update must preserve the earlier snapshots explicitly,
as the Intent Conformance update below does for versions 1 through 16.

Versions 3 through 7 are that rule in practice. Version 3 added the deterministic check
stage; version 4 preserves that graph and changes only the immutable GitHub Inspector-findings
policy; version 5 automatically prepares a missing pull request; version 6 makes Foreman
complete the default trigger; version 7 changes only the immutable
[repair-resumption policy](#repair-resumption) to `auto`; version 8 appends the Pull Request
stage and sets its missing-PR policy to `wait`; version 9 adds Code Quality Judge before that
action and changes only the new version's completion policy to `none`; version 10 runs Code
Risk Reviewer with Code Quality Judge in stage 3, then Test Evidence Auditor with Documentation
Steward in stage 4; version 11 adds Code Design Reviewer to that stage 3; version 12 adds
Slop Filter to stage 4; version 13 keeps that graph while enabling criterion-mapped evidence
preflight; version 14 keeps the same graph and policies while pinning all seven reviewers to Codex,
with Code Design Reviewer on `gpt-5.6-sol` and the other six on `gpt-5.6-terra`; version 15 adds
Test Coverage Judge beside Intent Conformance Judge in stage 2, with the same pinned Codex Terra
routing as the other non-design reviewers; version 16 keeps that graph and routing while
freezing new Test Coverage Judge guidance that qualitatively assesses test adequacy; and version 17
keeps the same graph and routing while updating Intent Conformance Judge to prioritize the requested
outcome and explicit interfaces over plan details. It allows extra tests and accompanying bug fixes,
including unrelated bugs explained in supplied comments or submission notes. Version 18 adds the final
Inspector gate while retaining version 17's graph and guidance. Versions 1 through 16
retain their original intent guidance. Version 15 retains the percentage-based guidance it was
published with. Every earlier version remains in the
catalog and still resolves, so an existing binding keeps its pinned graph, policies, and
binding defaults - including versions 1 through 6, which stay `manual` and still wait for you,
and versions 1 through 7, none of which carries an action node or has its post-End handoff
changed. Version 8 retains its GitHub Inspector gate unchanged. Version 9 retains its singleton
Code Quality Judge stage unchanged, version 10 its two-member stage 3, version 11 its
two-member stage 4, and version 12 its Slop Filter stage without enforced preflight. New bindings
take version 24 because it is current, with the [expanded documentation guidance](#documentation-review)
and [inherited routing](#inherited-routing).
Adopting the newer version on an
existing binding means creating a new binding, which is the same gesture adopting any newly
published version already requires.

The graph is not stored in your database at all, which is what makes all of that true without
a seeding step that could half-run. It is compiled into the build beside the Persona documents.

### Workflow drafts and published versions

A session can read drafts and published versions, and validate a candidate draft, through
[workflow authoring through MCP](#workflow-authoring-through-mcp).

A workflow is a chain of **stages**, and the **Pipeline** view is where you author one. It
draws Session, the stages between it, and the End outcome. You add, remove and reorder stages,
and Pipeline generates the connections. On the ordinary repair path, a failure returns the submission
to Session. [Per-judge repair limits](#per-judge-repair-limits) govern what happens when a
judge reaches its allowance. The last stage's pass reaches End.

There are two kinds of stage, and the difference is what they do to the run:

<a id="evaluation-stage-advancement"></a>

- An **evaluation** stage holds one or more Persona reviewers and deterministic Checks. They
  all read the same submission. A stage with two or more members uses an all-pass Join that
  waits for a passing result from each member. A judge skipped under
  [per-judge repair limits](#per-judge-repair-limits) supplies its own passing result.
  The Join still waits for passing results from the other members.
- A **[session action](#session-actions)** stage holds exactly one action and no members. It
  does not judge the work - it *sends* an instruction to the bound session, waits for that
  turn to finish, and captures fresh evidence. Its outgoing seam says `complete`, never
  `pass`, and everything after it reviews the new evidence rather than the evidence the
  stages above it saw.

A brand-new workflow opens on Session, one empty stage affordance, and End - opening it never
edits it. Picking a Persona from the stage's inline list makes it stage 1; picking a second
makes the two run **in parallel on the same submission**. See
[how an evaluation stage advances](#evaluation-stage-advancement). A version
published with that shape runs correctly on any build, but an older build refuses to
re-publish it.

Reorder by dragging a member onto another slot or another stage, or from the keyboard:
arrow keys move between cards, <kbd>⌥</kbd> plus <kbd>←</kbd> / <kbd>→</kbd> moves the focused
stage along the chain, <kbd>⌥</kbd> plus <kbd>↑</kbd> / <kbd>↓</kbd> moves the focused member
within its stage, and <kbd>Delete</kbd> removes the focused card after a confirmation.
Announcements and labels name members and stages; no surface prints a node id. A stage's name
is derived, not stored: one member names its own stage, and a parallel stage reads "Stage N".

A chain longer than the pane **scrolls sideways** and shows a horizontal scrollbar, so stages
past the right edge can be scrolled to. A pipeline that fits shows no bar.

**Graph** is the other half of the toolbar toggle, and it still edits anything. Add Persona,
**All-pass Join**, **Check**, **Session action** and End nodes from the left palette, then
connect the directional handles: Session emits `submitted`; a Persona, Check or Join emits
`pass` and `fail`; a session action emits only `complete`; failures may return to Session for
changes. Session needs at least one `submitted` route and may fan out to several. A Join needs
both outcomes from at least two distinct predecessors, waits for one result from each, and
passes only when every result is `pass`. A predecessor may be a Persona, a Check or another Join, and
never a session action - an action produces no verdict for a join to aggregate. Cycles are
legal only when they include Session. Persona-only cycles are rejected because they could
spend repeatedly against unchanged work. There is no checkpoint node and GitHub Inspector is not a
graph node.

The Pipeline view is offered exactly when a draft *is* a pipeline: one Session, a linear chain
of stages, one End, and nothing else. A graph drawn freehand that is not - two End nodes, a
fail routed somewhere other than Session, a Join fed from two different stages - opens in
Graph with a banner naming each reason in a sentence. Both views write ordinary draft graphs,
so a draft moves between them freely and existing workflows need no migration.

There are two add controls, because they answer two different questions. **＋ Stage**, on the
seam between cards, creates a stage and offers all three things a stage can be: your Personas,
the check slots, and your addable session actions, grouped. The picker inside an
evaluation stage adds another *member* to it, so it offers Personas and checks only. A session
action stage has neither - it holds exactly one action by construction - so its own control
chooses **which** action it sends. Checks are offered even before you have authored a Persona,
because the slots are a fixed vocabulary rather than something you configure here.

Immediately after End, the Pipeline draws a fixed **GitHub Inspector** footer whenever the workflow's
final gate is GitHub Inspector. It is a projection of the completion policy and not a stage: it has
no drag handle, no member list, no graph edge and no delete, it is marked `Fixed`, and its
switches are the ones in the settings rail. End is still where the graph succeeds; GitHub Inspector
claims that success afterwards. A workflow whose final gate is None shows no footer at all.

### Evidence preflight

In **Workflow settings**, choose **Evidence preflight** for a custom draft. **Off** keeps
evidence gaps advisory. **Criterion mapped** pauses review for missing required evidence
before a Persona or Check runs. The choice autosaves in both Pipeline and Graph. Publish
to apply it to a new version. Earlier versions and their bindings keep their original policy.
To change this setting on a built-in, duplicate it first. Restore an archived workflow to edit it.

If the evidence tray is full, see [text limits and withdrawal rules](#workflow-text-withdrawals).

### Per-node provider and model

A Persona carries a *recommended* provider and model. A workflow can override that pair for
one reviewer **occurrence**, and the two are separate settings: the Persona keeps its
recommendation, every other workflow keeps whatever it was doing, and two nodes naming the
same Persona in one workflow may run on different models.

Each Persona node offers **Use Persona default** and **Override for this workflow**. The
default is inheritance, and a workflow written before this feature stores nothing at all -
absence is what "inherit" is spelled as, so no existing draft, version, binding or run
changes. The control appears in both editing views and shows the same answer in each: in
Pipeline it is the reviewer row's **Routing** disclosure, and in Graph it is under the
selected node's Persona picker.

An override is a **pair**: an explicit provider and a nonempty model, chosen together. It is
not two independently inherited fields, because a workflow that overrode only the model would
still resolve its provider from the Persona - so the day someone repointed that Persona at
another provider, the node would spawn a model id that provider has never heard of. Turning
the override on seeds the pair from what the Persona resolves to right now, so the choice is
complete from the start. Changing the provider clears the model and asks for a deliberate one;
until you pick it, nothing is saved and the node keeps running what it was already running.
Model ids stay free text under the usual conventions - one absent from the suggestion list is
allowed, and a provider this build cannot spawn is refused when the draft is saved.

The override also carries an optional **Effort**, beside the model. It seeds from the
Persona's effort when the override is turned on, offers only the levels this provider and
model support, and is part of the override: an override with no effort runs at the provider
default, never at a level the Persona chose for a different model. An effort the pair does not
support (for example after changing the model) stays selected and is flagged, and Publish is
refused with an `unsupported_effort` diagnostic until it is changed.

Resolution, in one table:

| Node setting | Provider and model used |
| --- | --- |
| No override | The existing Persona resolution, unchanged, effort included |
| Explicit override | The node's own provider and model pair, and its effort or the provider default |
| Override removed in a draft | Live Persona defaults again, app and environment fallbacks included |
| Published version with no override | The frozen Persona snapshot, with the usual fallbacks where its fields are unset |

Publish freezes the override **beside** the Persona snapshot rather than inside it, so a
published version can still say which of the two decided. Editing the Persona afterwards
changes the snapshot a *future* publish would take and never an existing version's explicit
pair. Changing only an override is an ordinary draft edit: it bumps the draft revision and
publishes a distinct version, and republishing the same revision is idempotent as always.
**Published versions** in the right rail prints both lines for every reviewer - the frozen
Persona default, and the workflow override or its absence.

Selecting a different Persona for a node **resets** it to inheritance: a model chosen for one
reviewer is not a decision about another. Moving, reordering, duplicating a node, switching
views, saving, reloading, duplicating the whole workflow, exporting a version, and restoring
a settings backup all preserve it. Built-in workflows stay read-only: their routing is
readable and none of it is editable, and **Duplicate** is how you get a copy you own - it
needs no copies of the Personas.

At run time the node's pair wins over the Persona, the app-wide provider and
`MISSION_WORKFLOW_PERSONA_MODEL`. It is resolved once per attempt, before the attempt is
claimed, and that one resolution is what the attempt records, what the CLI is launched with,
and what the call is billed against - retries and daemon restarts included. A node disabled
for a run still launches nothing. A known provider that is unavailable on this machine fails
as infrastructure, exactly as it did before; no other model is substituted. Run detail keeps
reporting the provider and model the **attempt** recorded, so history is never relabelled by
a later change to a default.

### Session actions

A **session action** is a reusable instruction a workflow stage sends to the session it is
bound to. It is not a third kind of reviewer. A Persona reads one immutable submission and
returns a verdict; an action writes to the bound conversation, may change the repository, and
returns only "this finished". `#/library/actions` is its shelf and
[editor](library-and-line.md#the-action-detail-screen), beside Personas, and that screen states
the contract below as the sentence its two property chips form.

An action's fields are its name, description, the **exact Markdown instruction** the session
receives, an optional **required skill**, and the **completion** Mission Control must observe
before the stages below it run. The instruction is exact in the same sense Persona guidance
is: nothing trims it, re-wraps it or normalizes its newlines between the editor and SQLite,
because it is typed into somebody's conversation verbatim. Its ceiling is what one delivery
packet can actually carry, so an action that would be truncated on the way out is refused at
authoring rather than half-sent at run time.

Saves are revisioned and use compare-and-swap, so a second tab editing an older revision gets
an explicit conflict and keeps its local text. Nothing is resolved until you pick one of
three:

| Choice | What it writes |
|---|---|
| **Reload latest** | Nothing. Your edits are discarded and the newer revision is loaded. |
| **Reapply my changes** | Your edits, onto the newer revision, on **this same action** - so a workflow already pointing at it gets them. This is a three-way merge: only the fields you actually changed are sent, so a field the other tab edited and you did not keeps their value. |
| **Save as duplicate** | Your edits, as a **new** action. The original is untouched. |

Archive is soft: an archived action is read-only, leaves the add
controls, keeps reserving its normalized name, and stays readable because drafts and published
versions name its id. Built-in actions ship with the application, are listed under their own
**Built-in** rail group and tagged in the editor's header, and are read-only; **Duplicate to
edit** is the way to a copy you own. The one exception is **Grill**, which
[Grill me first](dispatch-and-backlog.md#grill-me-first) sends ahead of a task's work by id: its
instruction is edited in place and saved as this machine's text (tagged **edited**), and **Reset
to built-in** in its `⋯` menu restores the shipped one. Its name, description, required skill and
completion stay as shipped, and the edit is not part of a settings backup. Grill is not offered as
a Workflow stage, and a draft that names it is refused at Publish: its instruction is written to
run before a task's work, so bound after the work it would have the agent start that work over.

The authored Markdown behind the built-ins is in this repository under [`actions/`](../actions/) -
Mission Control session actions, not GitHub Actions - one document per action, beside the
[Persona documents](../personas/) and compiled in the same way: run `npm run session-actions` after
editing one, and commit the generated module. The heading-to-name rule is the Personas' rule. An
action's required skill and completion are not in its Markdown, because those two are contracts
the daemon enforces rather than prose.

The completion selector offers what **this build can prove**, read from the daemon rather than
from the browser's own copy of the list:

| Completion | What the daemon must observe |
|---|---|
| Session turn finishes | The session verifiably picked the instruction up, then settled. A pre-existing idle never counts. |
| Pull request is opened | The same turn boundary, plus a pull request Mission Control durably adopted after observing the creation command. Repository, branch, head, and reviewed-content disagreements are retained as warnings rather than stopping the graph. See [Pull request actions](#pull-request-actions). |
| A commit lands in the checkout | The same turn boundary, plus a **commit in the bound checkout made after the session picked the instruction up** - HEAD's committer time is what proves it, because nothing durable records the head at delivery. Uncommitted edits do not count, and what the commit touched is a review question rather than this adapter's. The shipped [Retro](repository-memory.md#the-retro) action uses it: a retrospective that discussed three memories and wrote none of them has not finished. |

A completion is **code with proof and recovery tests**, not a string you type or a skill you
name. That is why the list comes from the daemon: a build that cannot prove a completion
offers it nowhere, and refuses to publish a workflow that names it, rather than running a
stage whose guarantee nothing keeps.

An action stage may sit anywhere a stage may sit, and a pipeline may hold more than one. When
the turn finishes, Mission Control captures **fresh evidence** and resumes from that action's
`complete` route. This is not a repair: it spends no repair round, and the stages *above* it
keep their attempts on the evidence they actually reviewed. Only a real evaluation failure
starts round *N+1* back at Session.

There is one deliberate completion boundary. If every node reachable from the action's
`complete` route is End, the durable continuation is shipping proof rather than a new review
input. Mission Control still captures and seals that same-round child for crash safety and audit
history, but it does not apply criterion-mapped readiness, deliver an evidence-repair packet, or
create a Persona or Check attempt. An action with any reachable Persona or Check keeps the normal
fresh-evidence rule.

A restart or an update can leave the bound session `exited`, or not yet restored, while an
action is waiting on its turn. A terminal session also reads `exited` for a few seconds whenever
a discovery sweep misses its process, until the next sweep finds it again. The action does not
block on that. While the binding stays active and names that session, the action keeps waiting
for up to ten minutes for it to come back, and nothing advances while the session is away. Each
return starts the ten minutes over, so separate short misses never add up to a block. If the
session is still gone after ten minutes, the run blocks with **action did not finish**
(`session_lost`). That block spends no repair round, and the run page says the action is checked
again on its own rather than that the review is stopped for good.

The ten minutes last only as long as the binding does. A session that is really removed, rather
than briefly missed, ends it sooner: a terminal session left out of discovery for longer than
its eight-second exit linger, or a session that ends for good, is evicted, and eviction orphans
its binding. The run is blocked straight away (**session gone**), and the action then blocks as
`session_lost` because the binding no longer names its session. Neither the automatic re-check
nor **Check the action again** applies there, because both need an active binding. To resume
an unfinished task, open **Bind workflow** on its replacement session and choose the same
published version. The server checks the agent, checkout and repository together with the task
or work unit. **Reattach only** opens the run at `reattached_resubmit_required`. Register fresh
evidence and explicitly resubmit, even if nothing changed. Automatic resumption and Foreman
completion wait for this step. If the original owner cannot be verified, cancel the old run and
start a new review. Completing a task cancels any unfinished run and archives its binding.
For a hand-started session without a task or work unit, recovery requires both the original
session ID and the original conversation key. Linking the first task to that conversation
records it as the owner. Reassigning the session does not transfer the review.

The timeline records the session name and identifier at the time of each event, including the
last owner when a session disappears. Reattachment records both endpoints and the request
surface. A signed MCP request also identifies its caller. Older events without owner snapshots
remain unattributed. The dashboard label uses same-origin request information and cannot
authenticate a person.

A new round after reattachment starts with fresh checks, judges and evidence. The same rule
applies when a manual or automatic repair captures a different HEAD or working tree. Earlier
rounds remain in history. Their passes, spent check allowances, images, logs and coverage
cannot satisfy the new review. A previous Pull Request action cannot resume on a replacement.
If the old session answers an in-flight delivery after reattachment, the delivery keeps its
receipt. That answer cannot change the new review's state or restart the action.
The daemon checks the reviewed head and tree again before sending a publication prompt.

If the checkout commit or tree changed after review, **Resubmit** starts a fresh review of the
current checkout and spends one repair round. The run and its MCP recovery choices explain why.
The same applies when a packet depends on an obsolete instruction, skill command or review.
A **Retry** request for such a packet records `delivery_retry_refused` without sending it or
spending a round. If no repair rounds remain, the run explains why Resubmit is unavailable.
A temporary failure to read the checkout still blocks publication and allows **Retry**.
Older refusals that reported a changed checkout require a fresh review.

When a session's driver or pane **refused** an instruction, nothing was typed. The action blocks
as `delivery_refused`, and a restart never sends it again on its own, because nobody re-authorized the write. The run's next move is **Send the action again**,
offered through `retry`. The Deliveries tab's **Retry** does the same. Both re-arm the same packet,
return the action to waiting and send the packet once, spending no repair round. They are offered
on a Live binding, while it still names the session and conversation the packet was addressed
to. A write
that may have landed is **Delivery uncertain** instead, and is never offered this way. A refusal
caused by the daemon itself stopping is not a refusal at all; see
[Live repair delivery](#live-repair-delivery-and-foreman-completion).

The re-check follows the binding, not the conversation. When the session the binding names is
running again in the same conversation, Mission Control checks the action again by itself. So
does a terminal successor adopted through **Continue in terminal**, because the binding moves to
it. In either case the run continues from the delivery, pickup and turn it had already recorded,
and the instruction is never typed a second time. A conversation resumed under a new session
any other way does not move the binding, so it does not clear the block. The run's next move is
**Check the action again**, offered through `retry`, which spends no repair round and stays
available even when every round is spent. It does the same re-check by hand, and refuses with a
reason while the bound session is still away. Resubmitting for fresh evidence is offered too,
but only while the run has a repair round left.

Publishing snapshots the action exactly as it snapshots a Persona - name, description,
instruction, required skill, completion, source id and source revision. Editing or archiving
the source afterwards cannot reach a version already published; version history marks the
snapshot outdated or its source archived and shows the exact instruction that version froze.

#### Pull request actions

The shipped **Pull Request** action invokes the [`pull-request`](skills-and-settings.md#skills-every-session-mixed-reload-behavior) skill and completes
after Mission Control has durable proof that a pull request was opened, or verifies that the
repository has no changes to publish. Duplicating it keeps
that completion and that skill, so you can rewrite the instruction without losing the adoption
proof.

The default-on `pull-request-writing` flag lets the operator
[edit or import the active skill](skills-and-settings.md#edit-the-pull-request-skill) in Settings.
For example, a team can use `fix(api): preserve the response (MC-42)`, replace the shipped
headings with **Impact** and **Verification**, require a migration note, and place screenshot
proof in a comment. Mandatory repository fields, task requirements and
[release title rules](release-verification.md#choosing-the-release-version) still apply to each
changed repository.

Review the implementation, plan and evidence first. No PR text needs to be staged or
reaffirmed. After review, the Pull Request action or Inspector handoff invokes the skill in
the issued checkout. The session calls `get_pull_request_writing` with version 1, operation
`publish` and the issued repository slot. It uses the current Markdown, even for a frozen
action that mentions an earlier format. The response includes evidence names, captions,
digests, availability and inheritance for this submission, plus any publication requirements
deferred by evidence readiness. Check the actual results and
publish relevant current proof. Include required attachments, redact sensitive data and
verify that images render with alt text. Summarize logs unless the task or repository
requires the full output. The session checks GitHub's final title, body and required comments.
Reviewers judge the work and its evidence without approving each word of the PR.

**Upgrading an active run.** Old snapshots, findings and deliveries remain in history.
Ignore old staging instructions. Refresh the session's tools and skill. In Runs, resubmit
a waiting draft preflight to capture a fresh segment in the same round. For blocked draft
capture or exhausted preflight, start a repair round, confirming unchanged work if needed.
[Startup recovery](#automatic-recovery-before-review) checks interrupted captures on the same
checkout. Resolve any uncertain delivery before starting a new review.
If the budget is exhausted or an obsolete packet cannot be retried, cancel the old run and
start a fresh review. Keep any existing PR on the same branch and verify it before editing.
No database edits or new PR are needed for recovery.

The daemon retains the issued checkout, work episode and intended base independently of
writing preferences. After review, the Pull Request action, its delivery and the Inspector's
read-back use the checkout and work episode the review recorded. They do not ask the live session
again, so a daemon restart, a session reset or a task marked done after its merge does not block
publication. GitHub's record of the branch, head, tree and base remains the proof. A legacy review
without that record, or a no-change proof, still resolves the checkout from the live session. For a non-stacked task, a directive such as `PR base: release+hotfix`, a sentence naming the branch, or a literal
base argument in a GitHub PR creation example selects the primary repository's base. An explicit
destination that cannot be resolved requires clarification. The repository default applies when
the task has no named base. Capture records the base selection for each reviewed repository.
Changing that selection requires a fresh review, even when the checkout is unchanged. Stacked
reviews keep their parent identity and follow the parent's live state. An explicit base that
conflicts with the stack requires confirmation before publication. A no-change proof uses the
tip advertised by `origin` for the named branch or the repository default. If Git cannot verify
that tip, the workflow has no proof that publication can be skipped. Legacy Inspector workflows
check the proof again after review. If it fails, submit a fresh review. For an existing PR,
include its URL in the signed publication read before editing. Resolve conflicts with human
edits before retrying. A verified unchanged checkout gets a no-change acknowledgment.
Custom actions with other completion contracts retain their own prompt and skill.

PR phases share **Settings → Skills → Always create draft PRs** with the Pull Request skill.
When enabled, new PRs are drafts and only the human promotes them to ready for review. A draft
still counts as an open PR for this phase. The runtime instruction also reaches actions frozen
in older versions and the **Prepare PR in session** handoff; it asks the agent to read the live
setting immediately before creation. CI follow-through never authorizes promotion. See the
[shared setting](skills-and-settings.md#skills-every-session-mixed-reload-behavior).

The daemon checks these conditions before the action completes.

1. The packet was confirmed sent, something newer than the send anchor proved the session read
   it, and the session has since settled without a question outstanding.
2. Mission Control has **adopted** a pull request into the
   [GitHub Inspector ledger](inspector-and-shipping.md#inspector-automated-pr-review).
3. GitHub confirms the scoped publication's repository, intended base and head.
   A URL alone cannot complete the action. The PR's branch name is not compared: the session can
   create or rename its branch after the review.

When Mission Control verifies there are no changes to publish, the action completes and Runs
explains **No changes to publish**. If required proof is unavailable and no PR was adopted,
Runs names the problem and offers **Start repair round** after it is corrected. Both completion
and blocking release any sibling repository's held feedback. See the
[Pull Request adapter contract](agent-guides/change-contracts.md#the-pull_request-adapter)
for the proof and continuation rules.

While a Pull Request action is waiting, Mission Control periodically looks for an open PR on the
branch in the bound checkout's GitHub origin, including PRs opened through GitHub's API or web UI.
The general poller can also prompt a lookup. When multiple open PRs share that branch, the workflow
continues only if exactly one targets the intended base. Before adopting a discovered PR or a PR the session
supplies by URL during the publication handoff, the daemon verifies the repository, intended base,
and reviewed content. A different commit can publish the reviewed tree. If the branch has
already moved to different content, the workflow checks
[what was originally published](#repairs-pushed-after-review).
Transient GitHub failures leave the action waiting for another observation.

**Recheck pull request** appears in **Runs** while the Pull Request action is **Awaiting PR**
(`awaiting_pull_request`) and the run has an active session binding. The same conditions
apply to `trigger_workflow_action` with `action: "retry"` for that action. A recheck looks for a
new or reopened pull request in the original action attempt and review round. If a check is already
in progress, the requested lookup follows it while the action is still waiting.

A pull request URL on the session card is a lookup hint. The adoption ledger can establish
publication before the poller fills in the session's PR details. For an already-adopted PR,
differences between the pushed and checked-out commits can appear as a **PR opened with warning**
notice. A packaging commit can have a different ID and still contain the reviewed tree.

While verification is pending, a temporary read failure or conflicting observations leave
the action waiting. A confirmed mismatch with the intended repository or base blocks the action.

<a id="repairs-pushed-after-review"></a>
**Repairs pushed after review.** When Pull Request leads directly to End, the action finishes
once Mission Control verifies the original publication. This includes workflows with a GitHub
Inspector gate, such as No-Mistakes Review. Merging main, addressing review comments or adding
tests can change the head before discovery, during verification or while Inspector is reviewing.
These pushes do not need a failed check or an Inspector finding to explain them.

Mission Control saves the PR and opening commit for this delivery. Late discovery checks GitHub
branch history and the original commit's tree. The repository, PR and intended base branch
must match. Advancing the tip of that branch does not invalidate the verified opening.
The [Inspector gate](inspector-and-shipping.md#completion-and-status) can follow a verified
move from a merged stack parent to the default branch. Other confirmed base branch changes
require a fresh review.

For a final action with `inspector_only`, the opening push can already include changes after
review. For example, a session can commit the reviewed files, merge main, resolve conflicts
and add a test before pushing. If the opening commit differs, Mission Control checks its Git
history in the issued checkout. It must contain the reviewed commit, even if the files match.
An abbreviated ID from an older review must resolve to exactly one commit in that checkout.
For work reviewed before commit, the session's commit must have the exact reviewed files
and the same parent as the private review snapshot. Unrelated history and a combined commit
that never contained the reviewed snapshot fail this check.

This proves the reviewed work appeared in history. Later commits can change or even undo
it. Those changes remain unreviewed by Personas. GitHub Inspector reviews the current PR
and unresolved findings still block completion.

**Runs** shows the opening commit and the latest observed push on the Pull Request action.
When the opening already contains unreviewed changes, the notice names the last reviewed
commit and the opening push separately. When Git can replay the latest merge of main
on the branch since review, the notice counts files changed automatically by main and
files requiring conflict resolution separately. The merged commit must be on main's
first-parent history. A side branch merged separately into both branches does not count
as a merge of main. If GitHub's main tip is newer than the last
fetch, Mission Control checks the merge parent against the last fetched `origin/main`, or
the local `main` branch if there is no tracking ref. It replays the original merge parents,
so later changes on main do not affect either count. This analysis only describes the
merge and never decides whether to accept the push. The opening notice remains visible even when
a later push restores the reviewed files before Mission Control discovers the PR.
The Inspector details retain the opening notice as review advances. The publishing session
reads the requirements with the PR URL, puts the same review boundary in the PR note,
updates the latest commit after a push and verifies the note on GitHub. For example, “Changes after `abc123456789` through `def123456789`
are unreviewed by Personas.” That distinction remains visible after Inspector clears the PR.

The publishing session can refresh the note after the final Pull Request action finishes,
including during Inspector review and after a restart. Call `get_pull_request_writing` with
`operation: publish`, the issued `repoSlot` and the same open PR's `pullRequestUrl`. This works
for both draft and ready PRs. Mission Control checks the latest run's saved opening commit
and reads the current head from GitHub. It keeps the original review attached to the work
the Personas saw. Reading the note does not reopen the action or authorize a new PR.

If the read returns HTTP 409, check the reason in the tool response. A session or repository
binding mismatch requires the original session and checkout for that review. Check the PR URL,
source repository and target branch for a GitHub mismatch. Retry a temporary read failure
once GitHub is available. A superseded review or a missing opening commit requires fresh
review. Restarting the app cannot restore missing proof.

| What follows Pull Request | How later pushes affect the run |
|---|---|
| End with no completion policy, as in Bug Fix Review | The run finishes on the verified publication. |
| GitHub Inspector with `inspector_only` | Inspector reviews the latest head. Open findings, missing review proof or required checks that have yet to pass keep the gate open. |
| GitHub Inspector with `restart_workflow` | The action retains its publication. The gate still requires fresh workflow review for changed content. |
| Further workflow stages | The action verifies the head those stages consume. Without Inspector, only a proven failed-CI repair can replace the reviewed tree there. |

See [Completion and status](inspector-and-shipping.md#completion-and-status) for gate checks.

**Downgrade compatibility:** the no-change result stores a `no_change` expectation that older
builds cannot read. Keep a build that supports this result when inspecting or resuming those
runs. There is no in-place downgrade migration for these records. A rollback to an older build
requires a verified full-database recovery point from before the upgrade and the supported
[offline recovery procedure](database-and-migrations.md#recovering-the-product-database);
restoring that point discards database changes made since it was captured. A settings backup
does not contain workflow state. The [single-daemon ownership and update lifecycle](agent-guides/architecture.md)
prevents old and new daemon writers from sharing a state home during replacement.

**Conditional CI instructions.** Foreman's **Keep sessions on track with CI** preference also
applies when the daemon prepares a workflow action whose completion is **Pull request**,
including custom actions and actions frozen in older workflow versions. When selected, the
runtime envelope tells the session to wait for CI, repair actionable failures on the same
branch using focused tests, push, and verify the newly pushed head. It extends an older
instruction that says to stop immediately after opening the PR without rewriting that frozen
instruction. With the preference off, no CI follow-through policy is added.

The preference is read once per newly prepared packet. Preview, retries, and restart retain
the recorded payload even if the setting later changes. Foreman's enabled state, mode,
allowlist, and review-comment preference do not change this instruction choice; the workflow's
existing delivery authorization still applies. Other completion kinds and on-demand session
actions receive no CI policy. The existing legacy missing-PR handoff is unchanged.

The instruction is not a new CI completion gate. Sessions report absent or unavailable checks
and concrete external blockers accurately. A rebase can preserve the reviewed tree.
For pushes after verified publication, the [rules above](#repairs-pushed-after-review) apply.
Inspector comments and merge authority remain with their existing owners.

The creation hook durably adopts the pull request. Branch discovery and publication read-back
query GitHub directly. The PR action can proceed without the optional comparison metadata that
GitHub Inspector records when it polls adopted PRs.

Runs can show these current and historical states.

| State | What it means |
|---|---|
| **Awaiting PR** | The action still needs an adoption or a current GitHub observation confirming the publication. |
| **Awaiting push** | Historical state. A moved head needs a matching tree or authorized repair proof. |
| **PR on another repo** | Historical state. Verify the origin and the PR source repository. |
| **PR on another branch** | Historical state. The source branch is no longer compared with the reviewed one. |

Mission Control attributes an adoption opened during this action to it only when the pull request
belongs to the bound session and was adopted after the instruction was delivered. A pull request
adopted earlier is covered by the separate rule below. Earlier reviews use the checkout identity from the historical draft record or the issued
binding if no draft was saved. The action verifies the publication against GitHub either way.
The action can remain waiting while GitHub is unavailable or block on a confirmed mismatch.

A pull request the bound session adopted **before** the instruction was delivered can also satisfy
the publication requirement. It must belong to the same session, still be open or have been
observed merging during the action wait, and resolve to this checkout's repository. The observed
branch and state must be consistent with those requirements. When the ledger recorded
the checkout it was opened from, that must match this one too; when it recorded none, the looser
rule applies and the completion warning says so. An adoption made by the creation hook may lack
branch and state metadata until the Inspector observes the pull request.

A pull request that **merged before** the action was delivered can also satisfy it. Mission
Control reads the retained Inspector observation for the same repository and branch and resolves
its published Git tree. That tree must equal the reviewed publication tree. The continuation
must still have that content and no unpublished changes. Runs records the merged PR URL and
explains that no new PR is needed. Unknown or different publication proof still requires a PR;
changes discovered during continuation capture offer the existing resubmit recovery.

A merged, idle task is reconsidered when its workflow finishes or is cancelled, and at startup.
If a later prompt rolled its single-repository work into a new episode, settlement additionally
requires a durable receipt tying that episode's latest prompt to an action delivered by the
latest terminal workflow run, plus a clean checkout matching the recorded merged PR. An
operator follow-up never borrows that receipt, even if it repeats the action's text. Publication
and ownership are rechecked after any scout archive wait. Busy sessions, queued work and active
workflow runs retain ownership, except that merging still releases a blocked `request_input`
call through its atomic task-completion path. Assigned-agent completions remain reversible when
work resumes, and dependency edges still require their own bound episode's merge.

### Command nodes

This section describes V1. In a [Workflows V2](workflows-v2.md#commands) workflow a Command uses the same
settings, but runs in the session's own checkout, and a timeout or a crash goes back to the session
instead of stopping the run.

A **Command** represents a deterministic command gate instead of a model review. **A
configured, authorized Command runs its argv, and a non-zero exit fails the submission** - the
failing output comes back to the session as a repair packet, exactly the way a Persona's
requested changes do. It runs in a [pooled worktree of its own](worktrees-and-checks.md#check-leases),
pinned to the commit the run captured, under a
[supervisor](worktrees-and-checks.md#running-a-check-command) that can prove afterwards that
the command and everything it spawned is gone.

The node is called a Command everywhere a person reads it. Its **wire kind is still `check`**
and always will be: published versions, run attempts, node ids and bookmarks all name it, and
renaming a durable value for a word would break every one of them. `WorkflowCheckSlot`,
`workflow_node_attempts` and the check runtime modules keep their spellings for the same
reason.

> **If you already had these switched on, this changes your results.** Earlier builds shipped
> the node without an execution runtime, so a configured Command recorded **Not run** and
> passed. Those same commands now run and can fail. That is the fix rather than a regression,
> but a gate that has been quietly green may go red on the first run after upgrading, and the
> first thing to check is whether the command actually passes on the captured commit.

**Workflow Commands run on Linux and macOS.** Everywhere else one reports Not run and passes,
which is the same already-shipped path an unconfigured slot takes - see [Running a check
command](worktrees-and-checks.md#running-a-check-command) for why the platform floor exists.

**A Command names a slot, never an argv.** The slots are `test`, `lint`, `typecheck`, `build`, and `documentation`. What each one runs is configured in
[Library › Commands](library-and-line.md#commands) (`#/library/commands/<slot>`), keeping the
exportable published version machine-neutral and free of argv. The execution contract accepts
an **argv**, not a shell string, so `&&`, `|` and `$HOME` are ordinary arguments. The editor
splits a typed line quote-aware (`'…'` literal, `"…"` honouring `\"` and `\\`, a backslash
escaping the next character outside quotes, adjacent runs joining into one token) and **shows
the parsed argv back under every rule**, so you see what the execution runtime will receive.

Each slot carries, as rows of one table:

- one optional **global default**, which is repository-neutral and runs at the checkout root.
  It is the table's first row, because it is the rule that applies where nothing more specific
  matches;
- zero or more **overrides**, each keyed by a repository root or by a subdirectory inside one.

The repository box in the table's add row is the same picker the dispatch form uses. It offers the
repositories granted the Workflows cell first - a Command only runs in one of those - then
every git repository under the workspace roots, filtered as you type. It starts empty and
still takes a typed path, which is how a subdirectory override is entered: the list holds
roots, and the override is a path below one.

Each repository may override a slot **once**; a second entry for the same pair is refused
rather than silently ignored. A **subdirectory** override beats the repository-wide one, which
is how a monorepo gives one package its own command - and the command then runs *in that
subdirectory*, not at the top of the tree. A global default carries no opinion about which
subdirectory to stand in, so a losing subdirectory override never lends it one.

Resolution is therefore three rungs, in this order: the longest matching subdirectory or
repository override, then the slot's global default, then *skipped*. Everything after that -
consent, Trust, the run budget, the platform floor, the runtime - is unchanged, and a
configured default still runs only in a repository that holds the Workflows grant.

Saving a slot replaces its default, complete override list, run budget, timeout, and
skip-or-block policies in one compare-and-swap, so the parts are never stored apart and a
second window's save is refused rather than silently overwriting unsaved typing.

Each slot also carries a timeout from one minute through two hours. A null setting uses the
slot default of 60 minutes for `test`, 45 minutes for CodeRabbit, 20 minutes for Local Inspector,
and 10 minutes for the remaining slots.
The effective value is frozen when an attempt starts. A later catalog edit cannot change a
running process or rewrite a completed result.

**A Command runs once per reviewed checkout by default.** Each slot sets
**how often this Command may run** across rounds of the same run with the same HEAD and tree.
Reattachment or a change to either Git identity starts a fresh allowance. The default is **once**, and the
ceiling is 21, which is the initial submission plus the repair-round ceiling and therefore
means "every round, without ever being skipped".

This exists because a slow gate is slow in every round. A twenty-minute test suite that
re-runs on each repair round is the largest fixed cost in a long workflow, and the rounds after
the first are usually re-proving the same passing paths. Once a run has spent the budget, the
gate is *skipped* by default with a note naming the limit, the graph advances, and the remaining coverage
comes from CI, which runs the full suite against the merge commit anyway. Raising the number
buys re-validation of a repair at the cost of running the command again.

The budget counts **executions, not opportunities**. A round in which the gate was skipped for
an unconfigured slot, an unauthorized repository, a platform that cannot run Commands, or an
already-spent budget never reached a command, so none of them spend a run. Infrastructure
retries are the same execution asked again and have their own separate budget.

Two operator actions start the count over, because both are explicit requests for another real
attempt: **granting a run more repair rounds**, and the **full restart** out of a GitHub
Inspector-only repair. Ordinary repair rounds do not, since bounding those is what the setting
is for.

The budget belongs to the Command rather than to the node that names it, and it is **shared by
every check node that resolves to that slot**. A graph gating on `test` in two places spends one
allowance between them, so with the default of one the second gate is skipped even in the same
round. That is the setting meaning what it says: the maximum is configured on the Command, so it
is a maximum on the Command, not on each place a workflow happens to name it.

Worktrees of a configured repository count too,
wherever they live on disk: a dispatched session usually stands in a native pooled checkout under
`MISSION_HOME/worktree-pools`, and because a worktree mirrors its repository's layout, a session in that
checkout's `packages/web` resolves the command configured for the repository's
`packages/web`. That match is on the exact directory, component by component - a session in
`examples/packages/web` gets the repository-wide command, not the one configured for
`packages/web`.

**An unrun gate passes by default, with a note saying why.** A slot with no override for this repository
and no global default is *skipped*; a repository that has not been authorized is *not run*; a
platform that cannot run Commands, or an executable that is not there, is *not run* too; and a
Command that has already run as often as this run allows is *skipped* with its own distinct
reason. All of them pass, because a workflow that failed on every unconfigured machine would be
broken by default, and each says which of them happened so it is never mistaken for a gate that
ran. Only a command that ran and exited non-zero fails.

For a configured Command, the slot can instead set **If the command is unavailable** or
**When the run budget is exhausted** to **Block for operator action**. A block parks the run
without an automatic infrastructure retry, a repair round, or a code-fix packet. Correct the
authorization, executable, platform, or allowance and use the run's Retry action. Both
policies default to **Skip with a note**, preserving existing Command behavior. An
unconfigured slot and an operator-disabled node remain skips regardless of these policies.

**A Command the repository does not provide is a configuration repair, not a code one.** A
global default is repository-neutral, so an operator who sets `make test` once will meet a
repository with no Makefile, or one whose Makefile has no `test` target. That failure is about the
workflow's configuration, not the change under review, and the repair packet says so instead of
asking the session to fix a failing check. Otherwise the cheapest way to turn the gate green is to
write the missing Makefile, which would force a build file on every repository that runs its tests
another way.

Each check outcome records whether its command came from a repository override or from the global
default. The failure is classified against the configured argv, not against the output alone: it
counts only when the launcher the argv names refuses, at the top level, exactly the target, script,
recipe, or program the argv asked for, skipping option values such as `pnpm --dir packages/app
test` or `task -d packages/app lint`. For make only the first goal counts, because make stops at
the first goal it cannot make before building a later one, and `-k`/`--keep-going` disables the
classification. That covers GNU or BSD make with no such target or no
makefile, npm, pnpm or Yarn with no such script, just or go-task with no such recipe, and
`sh -c '<program> ...'` whose shell cannot find that first program. Every line of the complete
output must also be something that launcher prints before it starts any work, so a nested command
that refuses the same name is told apart from the configured one by the evidence that the
configured one ran: an npm, pnpm or Yarn script banner (`> pkg@1.0.0 test`), an echoed recipe, a
sub-make's `make[1]:`, an outer make's `*** [test] Error 2`, or any other program's output.
Truncated output always counts as a command that ran. A repository that provides `make test` or
`npm test` whose recipe or script runs a nested command that cannot find its own target is
therefore an ordinary failure. When the refusal matches, the requested change becomes
**Configure the `<slot>` Command for this repository** and the packet tells the session to:

1. not create a Makefile, script, or any other file to satisfy the command;
2. inspect the repository to learn how it runs that slot;
3. call `configure_workflow_command` with the argv it found, which asks the operator to confirm
   that exact change on a `request_input` card and configures nothing unless they choose
   **Configure this Command**;
4. resubmit with `trigger_workflow_action` `resubmit` and `resubmitUnchanged: true`, because a
   configuration-only repair changes no files and the engine would refuse it as unchanged.

A failed global default whose output is not recognized keeps the ordinary **Fix the failing check**
request and adds a note naming the default and the same procedure, in case the repository runs that
slot some other way. A failed repository override with unrecognized output is an ordinary failure.

An infrastructure problem is never a fail either. A timeout, a kill, a pool with no worktree to
give: none of them is a statement about the change under review, so they retry and then block
the run visibly rather than reporting a verdict.

**Commands are consent-gated twice**, and are off by default. The two questions live apart on
purpose: *what* a slot runs is authoring and lives in Library, and *whether* it may run at all
is policy and lives in **Settings → Workflows** (`#/settings/workflows`) as **Allow workflow
Commands**. The switch alone is not enough - the repository must also hold the **Workflows**
grant in **Settings → Trust** (`#/settings/trust`), the same grant Live delivery uses, and
neither is granted by default. Enabling both authorizes running code the reviewed branch
supplies - its scripts, dependencies and build steps - with the daemon's own filesystem
authority. **This is not a sandbox**, and the grant rather than anything in the runtime is what
bounds it.

Because that pairing is the heaviest thing any grant in the matrix permits, Trust flies a
double dagger on every Workflows cell while the switch is on, names those repositories, and
offers **Turn Commands off** in place. A grant with Commands off is not flagged: nothing can
run, and amber on an inert grant is how a matrix teaches you to stop reading it.

**Commands use the built-in native pool.** Two Commands run at once, and each holds one exact,
detached lease for as long as it runs. A repository whose native policy is disabled or whose
allocator positively refuses capacity uses a throwaway detached Git worktree pinned to the
same commit. That commit is the captured HEAD for a clean submission and the [review
snapshot](worktrees-and-checks.md#running-a-check-command) for an uncommitted one, so a ship
task's Commands check its work rather than the base it started from. An ambiguous native outcome does not try another provider. The configured argv
still runs on positive degradation and its real result still gates the workflow; the fallback
does not record the gate as passed without running it. Commands also run
through their own small attempt budget, separate from the review budget, so a build never spends
a Persona's slot.

Run detail draws a Command as its own card: the slot, configured argv, exit code, effective
timeout, and the last few kilobytes of combined output with a count of anything dropped. Each
attempt also retains separate stdout and stderr bodies up to 2 MiB combined, within a 64 MiB
per-run quota. The dashboard and attributed MCP reader fetch those bodies in bounded pages;
they are never placed in SSE or ordinary run-detail payloads. Retained byte counts and SHA-256
describe raw bytes, while display strips terminal control sequences and rejects invalid UTF-8.
Pruned, partial, unavailable, and historical-not-captured states remain explicit. Raw-output
truncation never changes the exit-code verdict. For a gate that did not run, the card shows
the sentence saying which reason above applied. When a launched Command ends as infrastructure
rather than producing a check outcome, its attempt card keeps the same retained-output reader,
including for timeout, signal, cancellation, and cleanup failures.

Draft changes autosave after 500 ms of quiet. Every write carries the revision it loaded,
so a newer tab cannot be overwritten: autosave pauses and offers **Reload latest** or
**Duplicate my draft**. A conflicted draft cannot be replaced by selecting or creating
another workflow; Duplicate is the explicit path that preserves it under a unique name.
Validation runs from the same browser-safe implementation in the
canvas and at the daemon boundary. It checks ports, routes, Join pairs, reachability,
Session-centered cycles, active Personas, graph limits, and finite bounded coordinates.

**Publish** is enabled only for a saved, conflict-free, valid revision. It is idempotent for
that revision and creates an immutable version containing the exact name, description,
Markdown, provider/model overrides, and revision of every Persona. Editing or archiving a
Persona you own, or updating a shipped built-in in a later build, never changes old versions;
history marks its snapshot as outdated or its source as archived. To update a published
design, edit the mutable draft and publish a new version. Opening a workflow fetches only
bounded version metadata; selecting one history entry fetches that immutable graph and its
exact Persona Markdown from the version route.

**Settings > Workflows > Judge passes** offers **Skip judges that already passed**, enabled
by default, including for saved settings that predate the option. Each Persona judge node needs
to pass once for the current review. If one passes and another fails, subsequent repair rounds
can reuse the earned pass while the attachment, HEAD and working tree stay the same. Runs shows **Not re-run** with a link to the
round that earned the pass. Disabled nodes and cancelled or unsuccessful attempts do not earn
passes. Separate runs and separate nodes using the same Persona earn their own passes.
Adding, editing, or removing critical feedback requires that judge to review again. Once it
passes under the current feedback, later rounds can reuse that pass.

Turn the checkbox off to run judges again on later repair rounds. If a recheck fails, that
newer verdict replaces the older pass; turning reuse back on still requires the judge to pass
again. Changes apply when the next judge is about to start; already running calls keep their
outcome. Commands retain their own execution budgets, and Session actions and completion
gates still follow the workflow graph.
The checkbox appears above the consent controls. **Allowed repositories**, including its Trust
link, sits below the **Workflow Commands** toggle.

**Settings > Workflows > Check concurrency** sets how many local Commands (typecheck, lint, test
and the other build slots) the daemon runs at once, across every run. It defaults to 2, accepts 1
to 16, and is also a `mission_settings` key, `workflows.checkConcurrency`. A Command beyond the
limit shows **Queued**. Admission follows arrival order unless a controller
[prioritizes an overdue check](#workflow-check-controls-preview). Hover the chip to read how long
it has waited and what for. The
limit applies to a running daemon within a second. A raise admits waiting Commands at once, before
any check has finished. A lowering never stops one that is already running, and a Command waits
until fewer checks than the new limit are running, which can take more than one finishing. Each running
check also holds a pooled worktree that dispatched sessions draw from, so raise it only as far as
the machine and the repository's pool allow. A CodeRabbit review is not counted: the review runs
on the vendor's side, so it neither waits for a slot nor holds one. CodeRabbit is queued only
behind another CodeRabbit review of the same run. A Command disabled for the run (including one
disabled while already queued) or whose per-run execution allowance is already spent also
bypasses the check queue and settles without waiting for a slot, except for a Local Inspector
attempt that already holds an active reservation.

Workflow settings also store binding defaults: Manual or Foreman-complete trigger, Preview
or Live delivery, and a repair-round limit. Foreman complete plus Live is the default for
new workflows, matching the built-in workflows. Live still needs the **Live delivery** switch
(on by default) and a Trust grant for the session's repository; a binding without both is
refused with that reason, and choosing Preview on the binding is always available. The optional GitHub Inspector final gate and its missing-PR and findings policies are
immutable parts of each published version, and so is the
[repair-resumption policy](#repair-resumption) below.

The trigger mode answers only **what opens round 1**. What resumes round *N+1* after a repair
is a separate question with a separate answer, which is why Manual no longer means the run
stops for ever the first time a Persona asks for changes.

### Retiring a workflow

**Archive** is the way to retire a published workflow, and it is soft and reversible.
Archived workflows leave the default library listing and refuse edits, new bindings, and
binding reattachment until restored. Existing bindings and in-flight runs remain intact,
and published versions and run history stay readable. Archiving is refused while any binding
on the workflow is still active. **Restore** brings one back: the normalized name was never
released while archived, so nothing can have taken it and there is no conflict to resolve.
Show archived workflows with the checkbox under the library list.

**Delete** is offered only for a workflow that has never been published, and it removes the
row outright. That restriction is what makes it safe rather than careful. A binding names a
published version and a run names a binding, so a workflow with no versions can have no
binding, no run, and none of the submissions, attempts, deliveries or evidence hanging off
one; there is nothing to orphan and nothing to cascade. Publish once and the workflow can
only ever be archived, because an immutable version is audit history that bindings, runs and
ensemble handoffs quote by id. Deleting also frees the name for reuse, which archiving does
not. Delete asks for confirmation and cannot be undone.

### Manual Preview runs

Bind a session to an exact published workflow version from the workflow history or from any
fleet layout, then choose **Preview**. In the Console and Board detail
header the chip states what the session is armed with, naming the workflow and its version -
**⌘ No-Mistakes Review v10**. It falls back to an offer, **＋ workflow**, in two cases: nothing is
bound at all, and the binding that exists is no longer `active` - `orphaned` after its session
disappeared, or `paused` after the conversation changed. Those rows are not archived and the
bind dialog still reattaches them, but neither will run when this session's work completes, so
naming one in session detail would promise a review that is not coming. The detail answers "is a review
going to run here"; the dialog is where a binding that stopped being able to answer yes gets
repaired. That distinction matters most for the Foreman-complete trigger, where the binding
exists for the whole working life of the session and the first run does not appear until the
work is finished; a chip that keyed off the run alone reported every armed session as unarmed.
The chip is present whenever no run currently *owns* that session - which includes a session
whose last run has finished. A finished run shows both: its outcome chip (**Approved**,
**Preview cancelled**, **Preview failed**) as history, and the chip as the next move. Only an
open run withdraws the offer, on the same
[held-ness join](ui.md#layout-console-or-board-in-settings) the held tag and the backlog drop target
read, because that is the window in which the daemon would refuse a second binding anyway as a
conflict. A binding records the conversation note key, harness, name, working directory, and
repository root, and pins the immutable version id. Publishing or editing a newer workflow
cannot change an existing binding or run. Reaching for the chip on a session that is still bound
to an active binding opens the dialog **on that binding** rather than on whichever workflow
happens to sort first: choosing the bound version offers **Submit bound version**, and choosing
a different one offers **Switch workflow** or **Switch and submit**. Either action makes the
selected workflow active and archives the previous binding automatically. **Switch and submit**
also starts a review of the selected workflow. Switching cancels any active run on the previous
binding; its run history remains readable. The replacement and conflict rules are documented in
[Switching a session workflow](workflow-system.md#switching-a-session-workflow).

A **Foreman complete** binding gets its run only from Foreman's claim, and Foreman claims only
against a resolved goal. When the session has finished a work cycle, no run is open, and its
latest instruction is still unresolved (reconciling, or judged "needs more context"), nothing
will run on its own. The console detail's bind chip says so: it turns amber and its tooltip reads
"<workflow> v<n> is waiting on this session's goal: Foreman cannot call the work complete while
the latest instruction is unresolved. Click for ways to proceed." Its accessible name is still
the workflow and version. The board tile does not flag the stall: it keeps drawing the session's
runs, and a stalled binding can still have finished ones, because only an open run holds the stall
off. Opening the dialog on that binding shows the same sentence in a notice, which offers one way
forward and names the other:

- **Accept objective as is** records the pending instructions as steering and confirms the
  current objective as the completion contract, through the same route as the
  [Intent tab's confirmation](sessions.md#the-intent-tab). The notice and the chip's stalled state clear as the
  goal resolves, and Foreman verifies the work and claims the run on its next tick. It is offered
  only when the goal has an objective.
- **Submit bound version** is the dialog's existing footer button, which the notice names rather
  than repeats. The run freezes the objective as it stands.

With `editable-intent` on (the default), a new manual submission is refused while an
[intent card](sessions.md#intent-cards) is open for the conversation: the daemon answers
409 with the code `workflow_intent_proposal_open` and the card's `reviewId` in `current`, and the
dialog shows the refusal with a link to the card. Answer the card, then submit again. A run
already in progress does not start another round until the card is answered, the existing rule
for any open question.

Whether that manual run carries the `unreconciled` badge described below depends on which stall
it is. While the latest instruction is still reconciling, an accepted instruction is waiting for
the goal refiner, so the run is badged, and the notice says so. Once that instruction has been
judged "needs more context", its revision is resolved and the run is not badged.

Each submit and resubmit carries a durable request key. The daemon creates the submission
before evidence capture, so retrying the same request returns the same durable row and never
starts duplicate work. **Bind and submit** returns as soon as that capturing row is durable,
and the dashboard opens the run immediately while evidence capture and context compaction
continue in the background. The first request is acknowledged with HTTP `202`; replaying its
request key returns the same row with HTTP `200`. One submission captures one shared snapshot
for every concurrent Persona. It preserves the raw goal, refined goal when present, human
decisions and rationale, repository HEAD and diff, transcript evidence, repository standards,
and prior Persona feedback. Capture uses delivery receipts and transcript anchors from the
conversation, including earlier runs. It checks the delivered text as the harness records it,
including Claude's formatting between a slash command and its arguments. Confirmed workflow
packets and Claude records marked `isCompactSummary: true` are excluded before counting
transcript slots or freezing human decisions. Explicit human attribution takes precedence
over the summary marker. A pasted continuation without the marker remains a human turn,
even when it starts with Claude's exact preamble. This also applies when adopting an intent.
A later human turn that repeats a packet has its own message ID and remains a decision.
Capture freezes the transcript window at a byte offset. Progress and tool events appended
after that offset stay outside the review, including when capture retries a repository seal.
A worker establishes the initial file identity, byte offset, and prefix hash together.
It opens the transcript without blocking and checks that the descriptor is a regular
file before reading it. A FIFO at the initial open fails with a file-type diagnostic.
It uses a filesystem clone when available. Without cloning, the worker hashes the fixed range on the open descriptor
in bounded blocks and corroborates it across growth.
An edit to the range invalidates the proof across retries. The review window and delivery anchors use only their requested ranges. Capture checks
the blocks they read against the full prefix proof without writing a second transcript.
Both attempts use the original checkout seal and repository evidence fingerprint. When
the workflow needs no repository artifact, capture reads repository evidence before the
transcript and compares it again afterward. Capture guards the closing checkout
comparison even when the transcript is quiet. It watches material paths, the refs
that supply HEAD, and directories where a new untracked file would change the
inventory. Directory notifications trigger a material inventory comparison so rotating
an ignored log can leave the capture valid. Directory changes during the closing
comparison can trigger up to two additional scans. If the directory changes during
the last of those scans, the candidate fails with an unverifiable inventory diagnostic.
Each guard watches up to 128 paths. If the checkout exceeds that budget
or the host runs out of watches, a worker compares the complete checkout revision
again at handoff. If appends continue, the worker also checks the frozen transcript
bytes. The daemon checks the current owner, checkout path, and transcript revision
when it receives the worker's receipt. After the last checkout comparison, the
selected transcript revision must match the verified clone or pass a fixed-range
proof across that comparison. Later progress
stays outside the frozen window. A session with no local checkout can
review its transcript and registered evidence when the workflow needs no repository access.
Its snapshot has no repository tree or publication.
A restarted capture uses the saved offset and proof. For an older checkpoint with only an
offset, the retained turns must match before the daemon adds a proof.
If both seals fail their stability checks, the failure identifies the changed input for each attempt.

A run FREEZES its intent when it is created. Its review contract is the session's durable
objective, falling back to the latest prompt only when no objective exists. The compact goal
and human decisions are frozen beside it. Steering such as "continue" or "create pr" does not
replace that contract or become the goal used to distil acceptance criteria.

The run also keeps the opening human request as recorded by the Goal pipeline, plus the objective
version, prompt revision, resolved revision and latest relationship at capture. The opening request
is write-once and survives amendments and replacements verbatim, including whitespace. Older
sessions have no recoverable opening request; previously elided requests remain as recorded.
The Intent tab exposes the full opening text and the captured revision metadata. Personas see
a differing opening request as provenance beside the review contract, bounded by the existing
240,000-character section limit with an explicit truncation marker. That prompt-only bound
does not alter stored opening requests. These additions do not affect the intent fingerprint.

Resolved human steering is recorded separately and frozen with each new run. The Persona prompt
and the Intent tab label it as method, sequence and priority context that does not add, remove
or narrow acceptance criteria. A reviewer can use it to recognize legitimately skipped or
deferred steps. It never enters criteria compaction or the intent fingerprint, including through
a matching transcript decision. Capture keeps the newest 50 revisions within 32,000 UTF-8 bytes,
then drops oldest notes until the entire intent fits its remaining storage budget. Its recorded
resolved-revision cutoff excludes later classifications. Steering and its cutoff are one optional
state: both must be present, or both absent for historical snapshots. A present empty list still
records its cutoff. Existing runs gain no steering retroactively.

The steering log consumes accepted revisions from the Goal pipeline, whose authorship guard
suppresses daemon-delivered prompt echoes before they enter the pending queue. A later human
retype remains an accepted instruction even if the transcript still labels the earlier delivery
as automation. Accepted pending revisions and recorded steering survive restarts. Amendments,
replacements and an unclear instruction that pauses wrap-up are not steering. An unclear instruction
judged while a newer one is already waiting is [kept as steering](sessions.md#goal). No historical
steering is backfilled.

Creating a run also CLASSIFIES the ask it just froze, in the same transaction, so no run can
exist without a verdict. The verdict is one of `automation` (the ask matches a payload Mission
Control types itself - a repair packet, an evidence-preflight packet, a Foreman recovery nudge,
a wrap-up instruction, an SDK restart continuation), `implausible` (under 24 characters, too
short to name a subject and a state of doneness), `unreconciled` (an instruction the session
already accepted is still waiting for the goal refiner, so it may yet replace this objective),
or `objective` for an ask that tripped nothing. The checks overlap, so the verdict is the
highest-precedence match in that order and the recorded reason names every check that matched.
The opening ask of a session is never `unreconciled` on its own account: it becomes the
objective without the refiner's help.

**The verdict reports and never blocks.** A run whose ask looks wrong still starts, reviews and
finishes, and the operator decides what to do about it. A non-`objective` verdict appends one
`run_intent_classified` event at the freeze and draws a badge beside the review contract in run
detail, with the full reason as the badge's accessible name; `objective` draws nothing, because
a badge on every healthy run is a badge nobody reads. No existing run is reclassified - a run
frozen before this existed carries no verdict, which reads as "never measured" rather than as
healthy.

The `automation` check is deliberately not made redundant by the authorship rule that keeps
[Mission Control's own turns out of the Goal](sessions.md). That rule works on who delivered a
turn, spends its recognition on one echo, and holds it in memory; a daemon restart landing
between a delivery and its echo lets that one turn through as though a human typed it. This
check works on the text instead, so it still sees a machine-authored ask that arrived by a path
authorship did not cover, and it is what would make a regression in that rule visible on a
screen rather than only in a query.

<a id="operator-decision-cutoff"></a>

The session Goal stays live and keeps being displayed as the conversation's current objective.
Transcript, diff, standards, coverage, and evidence remain live per-submission reads: only intent
is frozen. When the operator answers a session's `request_input` question after the freeze,
the next submission records the answer alongside the original criteria. Personas apply explicit
answers to the requirements they address and continue evaluating the rest of the original contract.
The submission snapshot includes the complete answers and their sources. The capture event records
their count and includes their IDs when they fit the event budget. There is no rolling window that
can displace an older answer. If the complete decision history exceeds the review prompt budget,
capture stops and reports why. In-flight submissions keep their captured inputs.
The daemon compares the captured decision history with the run's current history before a
Persona starts or reuses a pass, before the workflow advances on Persona verdicts, and before
a dependent Session action sends its instructions. A stale submission retires unsent actions
and waits for fresh capture after active attempts settle. Resubmit through Runs, or let
an automatic workflow resume when its usual gates permit. A changed decision can qualify for
resubmission on its own, including after delivered Persona feedback. The workflow's repair and
check limits still apply. Review answers and direct run decisions are presented in recording
order, even if the clock moved backward. Legacy records without an ordinal appear first in
timestamp order. When both the answer and the freeze have ordinals, those determine whether
the answer came after the freeze. Otherwise the cutoff uses timestamps.
A Check that fails while a decision refresh is pending still produces repair feedback. If a
decision prompts resubmission and the Check has spent its allowance, the workflow looks at the
latest execution for that checkout within the current allowance. If it failed, the run waits for
the operator to raise the allowance before verification can continue. This applies after Check
repair feedback and after returning to an earlier checkout.
New `request_input` reviews mark their answers as eligible for workflow evaluation independently
of the reminder setting. A still-running older MCP process signals a `request_input` question
with the snoozable flag. The daemon accepts that format and records the review's eligibility.
Existing rows without provenance still use their stored snoozable flag.
Submit an input-review answer in the Mission Control desktop app to give it authority over
the run's requirements. The daemon verifies the exact answer through the desktop before
recording that authority. A single unmodified **Retry the failed call** selection on the
owning session's current, daemon-worded recovery form stays in review history as an operational
answer. It leaves the requirements digest intact so the retry can use the same snapshot.
Added instructions, edited forms and unrecognized offers retain ordinary decision handling.
Other clients can still answer the question for the session.
If the desktop app is connected to a daemon it did not start, such as the
[background service](background-service.md) or a daemon launched on its own, that daemon has no
private channel to the shell and cannot confirm the click. It reports
`workflowDecisionChannel: false` on `GET /api/health`, and the answer form says before Submit that
the answer goes to the agent but is not recorded as a workflow decision. Submit then sends it to
the session in one step and arms no click.

The send controls wait for a health answer read when the card appears and again each time the
window regains focus. That takes milliseconds on loopback and at most three seconds from a busy
daemon, because the shell arms a click only during the click itself and the click cannot wait for
it, so no earlier answer is trusted at click time. Only the newest read decides how Submit sends.
The previous answer stays on screen while a read runs and is dropped if that read says nothing, so
a daemon the app has since changed is never treated as the old one.

A daemon that reports nothing, such as an older build or one that did not answer in time, is still
asked first. If it refuses with `workflow_decision_channel_unavailable`, the form keeps the draft,
names the cause in the error and offers **Send answer to session only**.

A spoken answer to such a question has no session-only send, because the server refuses an
unconfirmed one. The voice form's "send it" is available only while the Send button is, so a spoken
send waits for the pending health read exactly as a click does. When the daemon has reported that it
cannot confirm, the card refuses the spoken send itself, with no request to the daemon. It ends the
voice fill, keeps the words in the field and says nothing was sent, and the button then sends them
session-only. The note on a card that can be answered by voice says so beforehand.

When the daemon reported nothing, a spoken send stops one step later, still on the card. It reaches
the desktop authorization check, and the shell arms a workflow decision only during a trusted click
or dialog shortcut, which speech is not. The card shows "The desktop could not verify this answer"
and sends nothing, so no request reaches the daemon and there is no 409. The words stay in the field.
The button then submits them like any typed answer, which asks first as described above.

When the same run moves between sessions, both reviewers receive eligible answers recorded
after the original freeze while the answering session was attached. Returning to a session
keeps its earlier attached answers and excludes answers from the gap.

If a conflict surfaces without a pending question, open the affected active run in the Mission
Control desktop app. **Workflow decision recording** (`workflow-decision-recording`) is on by
default; an operator who switched it off turns it on again under **Settings > Feature flags > Advanced**. In **Intent**,
enter the decision and click **Record decision**. The app's
own daemon verifies the click for the exact decision and run before writing it to the run history.
A fresh resubmission applies the decision even when the checkout has stayed the same. Recording
a decision neither starts a submission nor changes the run's repair allowance.
A Preview handoff can refresh its review only from its original pinned commit and a clean
checkout. If a decision changes after Persona review, the Inspector gate waits for fresh
evaluation before completing the run.

Runs from before snapshots existed keep their prior live prompt (falling back to the compact goal),
without adopting the durable objective or its new provenance fields mid-run.

<a id="a-run-adopts-an-approved-intent"></a>

**A run adopts an approved intent.** With `editable-intent` on (the default), a run in progress
reviews the intent the operator approved. When the operator edits the intent in the session's
Intent tab, reverts a change, or accepts an intent card, every live run of that conversation
takes the new intent in the same write: its next round is judged against it, its criteria are
compacted once for it, and every judge runs again, with no pass from an earlier round reused.
The intent the run was created with is kept as it was; the change is recorded as an adoption,
listed under **Intent adoptions** in the run's Intent tab with the round it took effect after.
Each round's Intent tab shows **Judged against intent vN**.

A change made without the operator's click (an amendment the classifier made, or one applied
under the task's stop-asking grant) leaves the run as it was. The session's Intent tab and the
run's Intent tab then show the run is behind, and **Apply to this run** adopts the current
intent. `mctl` reaches the same action through its door (see
[the intent door](headless-mode.md#one-global-status)). An adoption starts no round by itself: the next
round starts the way rounds start, and a parked run whose checkout is unchanged may resume once
it has adopted an intent newer than its last judged round. A finished run and a run created
before intents were frozen cannot adopt. With the flag off no adoption is written and the
apply routes are closed, while adoptions already written stay in force.

A deterministic intent fingerprint covers only the raw/refined goal and deduplicated genuine
human decision content, and on a snapshot-bearing run it is the frozen one on every submission. A
cheap provider-neutral compaction call receives only those fields and extracts stable constraints
and canonical criteria ONCE PER RUN. The first capture to need them claims the run's compaction
before it spends anything, so a concurrent capture of the same run waits for that result rather
than buying a second one; the stored criteria are then written once and every later submission
reuses them verbatim, so the criteria a submission is repaired against cannot move while it is
being repaired. A failed compaction stores nothing and the next submission retries it, while a
capture that was waiting on the failed one degrades the same way rather than starting its own
attempt. A run whose frozen intent or stored criteria cannot be read is blocked for the operator
instead of falling back to the live Goal, and the run stays visible and diagnosable while blocked.
Repository state, transcript evidence, evidence metadata, prior Persona feedback, automated
deliveries, and author coverage never enter criterion extraction. A separate source reconciliation call receives only those stable criteria
and bounded author claim ids and text. Its schema and failure boundary are independent, so invalid
mapping output leaves stable extraction intact and fails closed to deterministic mappings. The
mapping prompt names its required keys, and a second mapping attempt after an unusable reply
states what was wrong (the schema issue, never the reply), so a provider that cannot enforce the
schema is not handed the identical request twice. Each
150-second attempt cannot replace the raw evidence. An unparsable reply gets one fresh 150-second
attempt; invalid, timed-out, or unavailable stable compaction produces a deterministic visible
fallback.

Evidence preflight checks local implementation, plan and test proof. Criterion extraction
preserves publication-only requirements, including PR wording and deviation notes. Proof can be
deferred only while the pinned graph still has a pending Pull Request action. The publishing
session verifies required notes and evidence on GitHub and returns the verified URL.
Already-frozen criterion identities and wording remain immutable; existing runs can classify
missing publication timing without rewriting the rubric or historical submissions.

A workflow-bound task whose published graph contains a Persona receives an evidence-readiness
contract before completion, whatever its kind - a scout dispatched with such a workflow receives
it alongside its report contract. Through `submit_workflow_evidence`, the agent can register three
native channels. `images` and `artifacts` name an issued repository slot, a checkout-relative gitignored
file, a stable client item id, and a required caption. Images remain bounded PNG, JPEG, static GIF,
or WebP files. Path-backed text artifacts are bounded, valid UTF-8 files intended for focused test
output or logs. `commandOutputs` instead carries one completed focused command, its exit code, and
its exact output directly through the existing evidence tool, so normalized transcripts that omit
ordinary tool-result bodies do not lose the proof. This is a bounded evidence intake, not a daemon
command-execution endpoint; Check nodes remain the server-observed execution path.

<a id="workflow-text-withdrawals"></a>

Text artifacts and completed-command outputs share a 48-item limit, with at most 64 KiB
per artifact and 384 KiB (393,216 bytes) combined. Command and exit-code framing counts
toward both byte limits. These limits apply to the conversation's staged text across intent
episodes and to each submission. The complete serialized workflow context must also fit its
2,000,000-byte limit.

Superseding or withdrawing a claim leaves its files available for other claims. To free space,
pass the obsolete text or command `clientItemId` values in `withdrawClientItemIds` on
`submit_workflow_evidence`. For example, when registering the next plan revision, include
`"withdrawClientItemIds": ["plan-21-a", "plan-21-b"]` and update the existing claim to link
the new files. You can also withdraw claims with `withdrawClientCriterionIds`.

Do not register and withdraw the same `clientItemId` in one request. If an ID in
`withdrawClientItemIds` also appears in `images`, `artifacts` or `commandOutputs`, the
protocol rejects the entire request, even if the ID is unknown or already reserved.
Otherwise, the daemon ignores unknown and already reserved IDs in the withdrawal list.

If the withdrawal list includes a staged image, the daemon rejects the entire request
with `invalid_text_withdrawal`. A surviving staged link, including one retained for
another repository, also prevents removal. The daemon applies all changes in one
transaction, so a refusal leaves the tray and claims unchanged. Files on disk and
frozen submissions stay intact.

A 409 `artifact_aggregate` reports the current usage, byte limit, proposed size and staged text
IDs with their byte counts. A request that exceeds the limit by itself must be reduced. When
a request fits on its own but conflicts with staged text, the daemon records that refusal for
[Foreman's completion review](foreman.md).

The same tool and dashboard composer accept `coverage` claims. Each claim carries a stable
caller-owned criterion id, the criterion text, an author-selected proof class, an issued
repository scope, and links from evidence client ids to proof roles. Proof classes select a
fixed role matrix: focused execution and integration require execution evidence; visual
requires execution plus rendered output; performance requires baseline plus result;
rendered artifact requires a deliverable or rendered output; state confirmation requires a
state snapshot. The model may suggest a different class during context compaction, but that
produces a warning only. It cannot rewrite the author's class or introduce a screenshot
requirement.

Registration itself is authorized by the conversation's own active Persona binding rather than by
the task's dispatch-time selection, so a workflow an operator attaches to a session that is already
running accepts evidence exactly as a selected one does.
Foreman's completion and recovery instructions use that same authority. A session with no active
Persona binding does not owe workflow evidence registration, and an attempted agent registration
still returns `403 workflow_unbound` without staging anything. The live-session evidence read
includes `registrationEligible` separately from the tray, because the dashboard can inspect staged
evidence before a binding exists. Failure to read eligibility is not treated as an exemption.

The daemon resolves repository scope from the task, falling back to the session's own checkout as
the single slot when the bound conversation has no live task. It rejects file paths outside the
issued checkout, symlinks, non-files, unsupported images, and path-backed evidence that is not
gitignored.
Direct command output is rendered into one canonical UTF-8 artifact, digest-bound at registration,
and retained in the staging row until immutable submission capture. Browser submission continues
to accept images through an opaque upload id; it never accepts the absolute upload path returned
for chat compatibility and does not upload text artifacts.

The delivered prompt states that this exact scoped registration is already authorized. The
agent calls the tool directly without asking the human to approve the file, payload, repository
scope, or Mission Control destination. `repositoryScope: "all"` is authorized only when the task
received that scope, and every daemon-side validation above still applies. Native registration
never replaces code or focused test evidence. It is the transport for proof that is otherwise
absent from the Persona snapshot. Evidence is proportional to material behavior, not raw test
count: a repository with 10,000 tests does not need 10,000 outputs, and one focused completed run
can settle multiple criteria when its command and output identify the behavior.

The dashboard uses one **Workflow evidence** composer anywhere a person can capture a new
submission: the initial **Preview** in the binding dialog, **Ship it** and No-Mistakes review
from a session card, **Run again** or **Preview again**, and every fresh repair resubmission.
Choose files, drop them, or paste a screenshot; then give every image a caption and a repository
scope. Session-registered images and text artifacts appear in the same packet and can be removed
before capture, including in the initial binding dialog before that conversation has a binding.
The daemon resolves that initial packet from the live session, so creating a placeholder binding
is not required and a stale registration cannot reach the first review unseen. The dashboard
blocks submission while an upload is pending or failed, a caption
or scope is missing, registered evidence cannot be read, or the packet exceeds 48 images, 5 MiB
per image, or 20 MiB in aggregate. PNG, JPEG, static GIF, and WebP are accepted. Closing a dialog
or receiving a failed request keeps the draft intact for correction and retry. Once accepted,
the count and byte total shown in the composer become part of that immutable submission.
The composer also saves criterion mappings before capture, including incomplete mappings.
Its missing-role messages come from the shared proof matrix and are provisional, not a
semantic acceptance decision. Canonical reconciliation occurs during capture.

**Resubmit unchanged snapshot** is deliberately different. It replays exactly the images named
by the previous submission and offers no fresh-image composer; the confirmation states that
exact count. Choose the fresh resubmission path when the next review needs new or replacement
screenshots, even when the repository HEAD has not changed.

Submission creation reserves the applicable staged generation. A multi-repository completion
copies `all` evidence into every sibling submission and keeps slot-scoped evidence in that
repository's run. Inside the existing conversation capture lock, each reserved source is
opened without following symlinks and re-hashed before context compaction or Persona spend.
Images are re-sniffed and copied to submission-owned storage. Text is decoded strictly as
UTF-8 and copied into a submission-owned immutable row with its byte count and digest. A
changed, missing, oversized, or invalid source blocks the whole run in the historical
`image_evidence_capture` recovery phase. Explicit retry of a capture fault revives the same
submission and therefore the same reserved bytes.

When the live GitHub base of a stacked review cannot be read because of a
[GitHub limit or network failure](inspector-and-shipping.md#github-retries-and-quota-logs),
capture waits in the same submission and verifies the base again. Automatic
recovery continues for other runs while it waits. A stage exception keeps its
original capture and attempt count across sweeps. Waiting on a known pause
uses no attempt. The same retries cover DNS and other transport failures during
`git fetch` and `git ls-remote` when verifying the branch tip. These Git reads
can use a different remote or credential, so they do not pause the GitHub API.
Missing or mismatched local repository configuration still fails immediately.
Network failures wait five seconds and then ten seconds. After three failed
attempts, the run card shows the cause and the usual
manual recovery remains available. Capture never substitutes a cached base.

A repository snapshot can also block capture. The free-space guard records
`artifact_storage_space` when a write would cut into the 64 MiB reserve.
`ENOSPC` means the filesystem reported that it ran out of space during capture.
If the checkout also changed, the failure names the affected input and keeps the
disk-space remedy. Automatic capture attempts stop at the first space refusal.
Free space on the volume holding Mission Control state. For the latest failed
manual or session-triggered submission, **Retry repository capture** reuses the
same round and its reserved evidence, even at the repair limit. Retry honors the
operator's decision to review an unchanged checkout for that submission.
The dashboard keeps retry as the primary action if a fresh request reaches the round
limit. To include new evidence, grant more rounds if needed, then start a fresh
repair round and select its images. Granting rounds alone leaves the reservation intact. Other submissions keep their usual resubmission
or external-source replay path. Prior review evidence and snapshots remain available
under the normal retention policy.

When both candidate captures detect repository changes, a new local submission can report
`repository_capture_changed`. This includes an edit after sealing that leaves a stable
checkout different from the sealed candidate. An unknown or discarded candidate cannot
establish a repository change. Each attempt names the check that failed. Wait for checkout
writes to finish before choosing **Retry repository capture** in Runs or through the owning
session's recovery question. This rechecks every input using the same evidence reservation.
An ordinary trigger replay or daemon restart cannot restart that failed capture. Mixed
failures and historical `repository_capture_unavailable` errors do not establish this remedy.
If a snapshot write fails with an I/O error such as `EIO` during sealing or promotion,
check that Mission Control can write to its data volume before capturing again. Runs identifies the failed write
and reports any concurrent checkout change. The write failure stops automatic capture
and the original reservation remains ineligible for retry.

The refusal names the registered item's display name and client id. The run page shows what
capture found, which item failed, that no reviewer ran and no repair round was spent, and the
recovery path that applies.

For new agent-file failures in full-workflow submissions, an active, live binding with automatic
resumption and a compatible bound session receives an `evidence_capture_repair` packet. The agent
registers valid replacement proof and updates its coverage links. After confirmed delivery and a
settled session, replacement proof for the failed source triggers a child
segment in the same round. Changed reserved content needs a new item id; the failed submission
and its reservations stay intact. No manual resubmission or new Persona repair round is needed.
The limits and exclusions are described in [Automatic recovery before review](#automatic-recovery-before-review).

Ordinary session runs using manual resumption or preview, and historical blocked runs without an
automatic recovery record, require the agent to register the final proof and the operator to use
the fresh-round action in Runs. External-artifact submissions and SessionAction continuations keep
their own explicit recovery paths. Resuming a refused capture revives the same submission and
immutable reservation, so it re-checks the refused bytes and cannot see replacement registrations.
A later completion claim alone does not create a new capture; the applicable automatic or
explicit recovery path still owns that transition.

An image whose digest is already frozen and retained references that existing body instead of
copying it again, so registering the same screenshot in five rounds stores it once. That is a
rule about bodies, not records: a submission may hold two records with byte-identical content
under two client ids, sharing one body, and a carry keeps both. Collapsing them into one record
would leave the other's client id unresolvable and silently drop any coverage link that cited
it, for evidence whose bytes are present under its sibling. Bodies are
therefore shared between submissions and between runs: one is queued for deletion only when no
retained row anywhere still reads it, and a queued body a later capture reuses is taken off the
queue rather than deleted.

Registering byte-identical evidence under an id a previous submission already reserved returns
it to the mutable tray for the next submission instead of doing nothing. That is not new
evidence about the work, so it does not move the staged generation or by itself resume an ordinary
readiness wait. A pending automatic capture repair can use the explicitly restaged failed id to
trigger its same-round child once the rest of the batch is accounted for, delivery is confirmed
and the session has settled. Restaging does not
detach anything from the submission that reserved it: that submission's frozen bytes are
immutable. Registering genuinely different content under a reserved id is still refused.

In workflow evidence, cite a registered command output or text log by its manifest
`txt_` ID. Personas resolve the ID against the submission they review. Carrying an output
forward preserves its citation. Restaging an output preserves a legacy citation only if
the repair’s designated source submission retains an artifact with the same staging ID and
SHA-256 digest. If the source artifact was pruned or the matching record exists only in an
older submission, cite the ID in the new repair manifest. A replacement with the same
filename and different contents also needs its own citation. For automatically captured
local reports and their companion files, each fresh publication capture determines which
files enter the manifest. New report citations are scoped to the Git repository and work
across its linked worktrees. Once an edited report is committed, cite the reviewed Git path.
If the publication changed while reconciliation was interrupted, a fresh submission is
required. The interrupted submission keeps its original frozen evidence.
Retrying evidence reconciliation reuses the parent snapshot, including its retained report
bytes and citations.

Within the same review, a repair round's first submission and an `evidence_preflight` refinement child both start from
what they staged themselves and then carry forward what the previous submission of the run
froze and this one did not supply. When the previous round ended with a completed Pull Request
action, the repair uses the review submission behind that action as its evidence source.
Cross-round source checks still apply, and the changed work goes through review again.
A carried item never displaces fresh evidence and competes last for the same aggregate limits.
When the limit binds, a carry gives up the oldest ancestry first and never an item the previous
submission captured itself, so what is refused is always the material that has been re-carried
longest and describes the oldest tree. The first refusal ends the carry for that kind, whether a
count or a byte cap produced it: admitting a smaller item behind one that did not fit would carry
a few more bytes by taking the older of the two, which is the ordering inverted.

Those limits are not a policy this path could relax. The immutable context snapshot caps its
frozen image and artifact arrays at the same counts, so a carry that ignored them would fail the
entire capture as a stale capture and lose every item rather than the few at the margin. The
image count is stricter still: `WORKFLOW_IMAGE_LIMITS.maxCount` is `LLM_IMAGE_LIMITS.maxCount`,
the number of images a single model call accepts, and `validateLlmImages` refuses a call that
exceeds it. A submission carrying a 49th image could not be sent to the Persona that has to read
it. When a limit does refuse part of a carry the run records `evidence_carry_truncated` naming
how many images, artifacts, and claims it refused, so a shortened carry is inspectable rather
than silent.

Every carried claim is retained even when a limit refused some of the evidence it cited; only
the link pointing at the absent item is dropped, because citing evidence that is not there
invents a gap rather than finding one.

Each active coverage claim of the previous submission is retained whole, with its own claim id,
proof class, repository scope, and link set, marked with the submission it came from. The one
bound is the frozen-coverage limit: a submission's coverage is read through a schema capped at
`maxClaims`, so a carry that ignored it would make that coverage unreadable rather than larger.
It binds only when a parent already at the cap meets a child that declared claims of its own, and
reaching it is recorded as `evidence_carry_truncated` alongside the evidence counts. A claim
re-declared under the same id is the same claim, and the author's current wording wins; a
new caller id bound to the same canonical `criterionId` replaces the older claims.
Explicitly superseded and withdrawn claims are excluded before the carry budget is spent.

A claim whose links do not all resolve inside the submission is left in the tray rather than
frozen, because freezing a claim beside evidence the submission does not hold would be a
permanent assertion nobody made. Coherence is asked twice: once when the submission reserves
what it staged, and again after the carry has landed, because a refinement child reserves under
its own group key and so holds nothing of its parent's until then. A replacement claim citing an
earlier round's proof is therefore frozen by the second pass rather than dropped by the first.
Whatever is still unresolved after it is recorded as `evidence_coverage_left_staged`, naming the
claim and the exact links that would not resolve, so a claim the author registered and cannot
find is inspectable rather than silent.

Readiness persists the effective claim selection separately from retained ancestry. A new
explicit binding takes priority over semantic matches. Re-registering a claim under the same
`clientCriterionId` updates its mutable registration, including its canonical binding, while
past submissions remain immutable. Identical updates are idempotent.

Use `coverage[].supersedes: ["old-client-id"]` to replace differently worded claims atomically,
or `withdrawClientCriterionIds: ["old-client-id"]` to retire claims without registering a
replacement. Withdrawal is idempotent and applies to reserved and inherited claims as well as
staged claims. A call cannot both register and retire the same caller id. Retirement markers
are scoped to the conversation and reservation generation, so later rounds cannot revive an
old claim and replaying a prior capture cannot apply a future withdrawal.

A later repair of another criterion retains the earlier selection. Missing
selected claims or links become gaps instead of reviving an older claim. Each new snapshot
revalidates its selected claims against its own frozen evidence. Legacy chains reconstruct this
selection from declaration provenance through at most 128 preceding submissions; uncertain or
broken lineage does not invent a winner.

A refinement child repairs a coverage mapping inside one round, so its tree is its parent's
tree and the carry is unverified. A new repair round's tree has moved, so each carried item is
re-read where its source still resolves and dropped when that source now says something
different; a source that has been deleted keeps its carried bytes, because a gitignored capture
the agent has since removed is exactly what carrying forward exists to preserve. Carried
evidence appears in the Persona manifests with the round it was captured in and the repository
fingerprint it was captured against, which follow the original capture through any number of
carries. Staleness is a Persona judgement, not a daemon one. Carrying does not weaken the
unchanged-evidence refusal: that comparison reads evidence by digest, caption, and scope rather
than by frozen row id.

Coverage is reserved in the same transaction as its linked evidence and copied to an immutable
submission table. After evidence bytes are safely captured, mapping first honours a claim's own
`criterionId`, then normalized exact matches and the prior source bridge. Unresolved material
criteria use semantic reconciliation. Stable canonical identity, text, materiality, and proof
suggestion live in `canonicalCriteria`; raw matches live in `criterionMappings`, with effective
choices in `coverageSelection`.

A claim may name the canonical criterion it answers. The criteria are minted during capture, so a
first submission has nothing to cite and omits the field; an evidence preflight repair packet
publishes every criterion's id, and a claim carrying one is bound to that criterion and to no
other, ahead of both the text owner and anything the model proposed. A claim whose citation
resolves is never sent to semantic reconciliation, so a repair whose every material criterion is
cited maps deterministically with no provider call. An id this submission's author wrote that
names no criterion of the run is refused rather than downgraded: the claim is matched by nothing,
including its own text, readiness records the citation under `rejectedCitations` and raises
`unknown_criterion_id`, and the repair packet names the claim and the id it cited before listing
the criteria that went uncovered because of it.

Inherited claims follow the same citation rules. New registrations with an unknown id return
`unknown_criterion_id` immediately and atomically, before staging any evidence. Registration
validates citations against the runs that receive their repository scope: a scoped claim
cannot borrow an id from a sibling repository's run, and an `all` claim's id must exist in every
receiving run. Legacy frozen unknown citations remain visible as readiness gaps until withdrawn
or corrected. For legacy runs without frozen criteria, registration follows failed capture
ancestry to the last captured criteria instead of treating an empty failed context as authoritative.
The tool checks `workflow-coverage-mutations-v1` before sending canonical bindings, supersession, or
withdrawal, so an older daemon cannot silently strip those fields. Restart Mission Control
when the tool reports an incompatible daemon.

One uncited claim may answer several criteria. Replacing one criterion with an id-bound claim
preserves a prior uncited claim that still answers another criterion; explicit `supersedes`
retires the whole claim. Replacement follows the receiving repository even when scope changes:
an `all` replacement retires prior scoped claims, while a scoped replacement displaces a shared
claim only in that repository. Siblings keep their shared proof, and withdrawing the replacement
does not revive its predecessor in the replaced repository. A changed same-`clientCriterionId`
registration creates a new claim version and retires its predecessor for the receiving scope,
even if the new claim's links later drift and prevent it from freezing. Identical replays retain
their version and generation. When scope narrows, the earlier staged version remains available
under the same caller id for siblings that have not captured yet. Freezing selects one applicable,
unretired version per caller id; an all-scope update or explicit withdrawal retires every earlier
version. When several claims still answer one
criterion, `ambiguous_mapping` is a warning. Readiness uses a complete claim's own proof class and links,
selected in stable caller-id order, and displays the competing ids. It never combines incomplete
claims to manufacture a complete proof. If none is complete, the representative's invalid links,
scope conflicts, or missing required roles still block. Missing coverage also remains a hard gap.

Existing runs require a recheck, not a rewrite of their immutable submissions. The Runs view's
**Recover inherited coverage** action (or `recover-evidence` via MCP) creates a new snapshot and
re-evaluates legacy ambiguity with the current rules. Claims whose canonical ids were stripped
must be re-registered with the intended id; no text heuristic can reconstruct author intent.
Recovery honors claim retirements committed before it starts while retaining the parent's frozen
evidence; it does not capture later staged proof into that recovered snapshot.
The database upgrade creates the retirement ledger and records retired registration versions and
each submission's retirement cutoff. Historical claims remain unchanged. Retirement records have
optional receiving-repository roots; existing records remain global. Retirement follows a
claim version across conversation reattachment; a fresh registration with the same caller id is
a new version. Resetting the old conversation retains retirement records still needed by that run.
Schema v9 preserves existing registrations while allowing retained staged versions alongside the
single current registration. It does not reconstruct shared versions already overwritten by an
older daemon; those claims must be registered again for any sibling that never captured them.
A resubmit after an image capture failure walks past the incomplete capture to retain earlier
coverage and evidence, while preserving verification across changed repository snapshots.

Reconciliation records its input fingerprint, completion status, consumed attempts and failure
cause separately from readiness. Each operation allows two actual provider executions, including
parse correction and interrupted calls, with a 150-second timeout per call. Successful identical
inputs are cached, including a successful no-match result. A failed mapping preserves deterministic
matches and, when material claims remain unresolved under enforced policy, parks the run in
`evidence_reconciliation_error` before any Persona or author repair delivery. A successful mapping
that finds no claim remains an ordinary author evidence gap.

An explicit retry or resubmission starts a fresh mapping operation when the previous one failed,
even with identical mapping inputs. Granting repair rounds gives the first resumed round that
same fresh budget. Later automatic rounds retain the failed budget until inputs change or the
operator intervenes again. Replayed requests and daemon restarts resume the current operation's
checkpoint rather than resetting its two-execution cap. The resumption observer picks up root
manual and session submissions with a saved mapping checkpoint, including captures marked
interrupted during startup. For captures without that checkpoint, see
[automatic recovery before review](#automatic-recovery-before-review).
Successful mappings stay cached.

Eligible attached runs expose an explicit evidence recovery action. It reserves one idempotent
`evidence_recovery` segment in the same round using frozen criteria and evidence, without a live
recapture, new staged proof, or an author refinement charge. It also repairs proven inherited
selection regressions and permits inspected legacy reviews to be re-reviewed. Old snapshots and
verdicts stay intact, pending repair deliveries are retired, and in-flight or uncertain deliveries
prevent recovery. Completed, cancelled, detached, superseded and pruned snapshots cannot recover.
Each explicit recovery request may reserve a fresh segment; there is no lifetime recovery cap
that withdraws the action after repeated failures. Reservation remains atomic and replaying a
request is idempotent. Each mapping operation keeps its two-execution cap; background polling
does not create another explicit request or reset that operation's checkpoint. Separately, for
new mapping failures recorded as pending automatic recovery on eligible active, live bindings
with automatic resumption, the resumption sweep may reserve at most two automatic
`evidence_recovery` segments per round, after delays of 30 and 120 seconds. These use frozen
evidence, retain the per-operation cap, and require a settled compatible session. See
[Automatic recovery before review](#automatic-recovery-before-review) for the eligibility
boundaries. Both recovery paths are separate from author refinements; historical blocked runs
without automatic recovery records are not resumed in bulk.

Links resolve only against evidence frozen for that submission. Historical snapshots with embedded
matches normalize into the separate mapping representation when read.
Run detail shows both the frozen author claims and canonical reconciliation. Full criterion
text does not enter fleet summaries.

Publication-only criteria, such as "Pull request opened documenting the implementation,
verification, and deviations", can be classified as fulfilled by the Pull Request action during
intent compaction. The criterion stays material and visible. Readiness defers its proof only
when the pinned graph has a reachable action with the `pull_request` completion contract ahead
of the current submission. The Evidence pane labels it **deferred to Pull Request**, and Personas
receive the same deferral. This is a scheduling distinction, not proof of completion or an override.

Implementation, tests, and verification still need pre-review evidence. Mixed requirements must
be split during compaction; an explicit requirement to open the PR before review is not deferred.
A workflow without that action, or a review after it, still requires publication proof. The
classification is frozen with the run's criteria and reused across repair rounds.
Personas still review proposed wording when the operator explicitly requests it at review time.
If required proof cannot be published or verified, the publishing session uses `report_blocker`
to hold the action. The same blocker holds legacy Inspector completion, even if it arrives
during publication verification. Verify the repaired evidence on the same PR before using
`clear_blocker`. Clearing it triggers a fresh Inspector evaluation without another review round.
The session owns this evidence check. The daemon independently verifies the PR identity and content tree.

Existing runs whose criteria predate the classification receive a bounded timing-only
classification on their next capture when their pinned graph still has a pending Pull Request
action. This preserves criterion IDs, text, ordering, materiality, and proof-class suggestions.
The daemon saves the first successful classification, including explicit negative results, for
reuse in later rounds and after restart. It records a `criterion_fulfillment` model call and a
`criterion_fulfillment_classified` event. Invalid, incomplete, or failed classification leaves
the evidence gate unchanged and can be retried; it never grants an override.

For an existing run already paused at readiness, the Evidence pane offers **Classify publication
criteria**. This creates a same-round recovery segment using the frozen evidence. Historical
submissions, verdicts, and override records remain unchanged, and no broad override is carried
forward. New captures distinguish an unclassified legacy criterion (absent timing field) from
an explicitly non-publication criterion (`fulfilledByAction: null`).

Published versions with `evidenceReadinessPolicy: criterion_mapped_v1` enforce the deterministic
result before the engine creates any Persona or Check attempt, until the round exhausts its
evidence attempt budget. A structural gap parks the run at
`waiting_for_evidence_readiness`, delivers an actionable packet to the bound session, and keeps the
original immutable submission inspectable. That packet carries the whole rubric rather than only
its holes: the matching rules, every gapped criterion with its id and the claim ids contesting it,
and a one-line reference list of the criteria that already matched. It is the first and only place
an author learns the criteria, which are minted during capture and reach no session prompt, so a
packet that named only the failures left the author to infer the rubric from them. Newly staged evidence resumes as a child segment in the
same round with `refinementReason: evidence_preflight`; it does not spend a Persona repair round.
It reuses the run's constraints, acceptance criteria, canonical ids/text, materiality, and
proof-class suggestions without creating a `context_compaction` call, exactly as every other
submission of the run does. It freezes its own replacement evidence and coverage, carries
forward its parent's, remaps the current claim ids, and reruns readiness. Author claim ids are per-submission, so the remap
reads this submission's claims through the previous submission's claims and mappings; a rephrased
claim for an unchanged criterion therefore still matches. Later operator answers are recorded
alongside the criteria without triggering a fresh compaction, so the criteria stay identical across
every round and segment. Submission events record whether criteria were reused and which
immutable source supplied them. A run created before the intent snapshot existed keeps the older
behaviour: it compacts per submission and a preflight child reuses its parent's criteria only
when their intent fingerprints match. The LLM ledger records stable extraction as
`context_compaction`, semantic claim mapping as `context_reconciliation`, and no call for
deterministic reuse. A capture-time call that fails before answering records the provider's own
verdict where it gave one (`<purpose>_provider_retryable`, `<purpose>_token_exhausted`,
`<purpose>_turn_limit` or `provider_authentication_required`) and `<purpose>_infrastructure`
otherwise, and the daemon log's `model_call_finished` line carries the runner's bounded,
secret-scrubbed error as its `message`.
The operator may instead use **Continue to review** in the run detail. The action explains that it
sends the current packet to reviewers without resolving the evidence preflight gaps and that Test
Evidence Auditor may still reject it. The click records a standard append-only operator decision;
no separate reason or acknowledgement input is required. That override and the original gap result
remain visible after activation and restart.

Workflow round 1 gets six evidence attempts in total: its initial submission plus at most five
consecutive `evidence_preflight` refinements. Rounds 2 and later keep three total attempts: their
initial submission plus at most two refinements. The first round has more room to close evidence
gaps; later rounds inherit applicable evidence through the existing carry-forward rules. These
refinements stay within their workflow round and do not spend Persona repair rounds.

If the final allowed attempt still has structural gaps, the workflow automatically sends that
immutable packet to the judges. It does not wait for another evidence upload, reserve another
refinement, or require **Continue to review**. The readiness result remains `gaps`, and an
`evidence_preflight_exhausted_continued` timeline event records the submission, round, refinement
budget, and remaining gap codes. This is an engine continuation, not an operator override or a
claim that the evidence is sufficient.

The judges decide whether the available evidence supports the work. A failing verdict returns
feedback to the session through the normal repair flow; the next round uses its own evidence
attempt budget and the workflow's existing resumption policy and repair-round limit.

The automatic readiness sweep also recovers exhausted packets left waiting or blocked in the
historical `preflight_refinement_exhausted` phase. It needs no newly staged evidence. A prepared
preflight packet is cancelled before review starts; a sending or uncertain delivery must settle
first. The handoff is durable, so a restart between continuation and judge activation resumes the
same submission without creating another refinement or recording an operator decision.

### Automatic recovery before review

**Restart during capture.** After session discovery, Mission Control checks newly interrupted
evidence captures, including reviews Foreman already claimed. If the same session still owns
the checkout and both the full Git HEAD and the working tree match the saved capture, it
resumes the original submission once. This keeps the reserved evidence, round and segment
and spends no repair round. The run history records `capture_auto_resumed`.

If the checkout changed, the capture stopped before saving its Git identity, or Git cannot
verify it, the run stays blocked. Runs shows the reason on the card and in the run header.
A second interruption of that automatic retry also leaves the run blocked. A later restart
does not reopen a refusal, cancellation or historical block. The manual fresh evidence
action can still start a new round and spend a repair round.

Session actions, scoped stage exceptions, external submissions and the readiness observer's
checkpointed mappings and repair operations keep their own recovery paths.

Capture integrity compares each file with its registered byte count and SHA-256 before copying
it into immutable evidence storage. A new registration id does not replace an earlier id at the
same path. If the file changed, capture must refuse the stale registration even when another id
correctly describes the current bytes. This checks evidence identity, not whether the proof is
sufficient or the implementation is correct.

New agent-file capture failures on active, live bindings with automatic resumption now send an
`evidence_capture_repair` packet to the bound session. It names the failure and reserved sources,
explains how to register replacements and update coverage, and asks the agent to finish its turn
without manually resubmitting. Account for each unfrozen registration separately, even when
several ids refer to the same file. Restage valid proof, including command output, under its
original id. Each changed file registration needs its own new id at the same path with the
same proof kind and repository scope. Unfrozen operator images require the dashboard. Already
frozen proof carries forward by reservation even if its tray entry was later removed or
rewritten. An exact restage of a frozen screenshot reuses its verified parent bytes in
the same-round repair. A rewrite gets a distinct identity and requires fresh capture.
The original submission keeps its client id and scope. If the original registration of
an unfrozen item is missing or has changed, automatic repair stays blocked. The failed
submission and its reservations remain in history.

After confirmed delivery and a settled compatible session, a complete batch permits an atomic
`evidence_capture_repair` child in the same round. Restaging a different parent item alone
cannot replace missing proof. Unrelated registrations do not spend repair attempts.
Only the failed item may move to a new path. Set `replacesClientItemId` on the new image or
text artifact to the failed item's original `clientItemId`. The daemon resolves that id
within the session and checks the original kind, checkout and repository scope. Restaging a
different item cannot link the replacement. If two fresh items explicitly replace the
same failed item, automatic repair waits until only one remains. If the tool lacks this
field, regenerate the failed source at its original path and register its final bytes
under a new item id.
There are at most three automatic capture-repair children per round. The 30-minute idle allowance
starts at the first eligible sweep after confirmed delivery, persists across restart, and resets
when the session works, awaits permission or holds an active declared wait (`report_awaiting`
before its `expectedBy` deadline; once overdue, the idle allowance applies). Without relevant
evidence progress during that idle
allowance, the repair is marked visibly stalled. Exhaustion or a stalled repair requires operator
intervention; neither waives the integrity check.

For the same eligible runs, new criterion-mapping failures receive at most two automatic
`evidence_recovery` operations per round, after delays of 30 and 120 seconds. These reuse frozen
evidence and keep the existing per-operation model-call budget. No agent edit is requested for a
system mapping failure. The normal readiness loop above still owns author coverage gaps and its
six/three-attempt policy.

Failure disposition, reservations, counters and delivery receipts survive restart. Prepared
packets may be delivered; confirmed packets are not resent; sending or uncertain deliveries
must be resolved before another capture. An interrupted reserved child resumes the same segment.
No automatic recovery is inferred for historical blocked rows. Preview, manual resumption,
external-artifact submissions and SessionAction continuations retain their existing explicit
recovery paths. The latter have a different graph activation route and are not restarted from
Session by this pre-review recovery.

A same-round SessionAction continuation whose reachable downstream graph contains only End is
outside this gate. It is a verified shipping completion with no evaluator consumer, not another
criterion-evidence cycle. Continuations with a reachable Persona or Check remain submission-local
and must supply fresh mapped evidence as usual.

`off` remains the default for author-created and duplicated workflows and preserves Phase 1's
advisory behavior. An unavailable compaction result and model-suggested proof-class mismatch remain
warnings rather than hard gaps. A null readiness value means historical data or an off-policy
submission with no coverage; it never means ready. No-Mistakes Review v13 is the first built-in
version that opts in; v14 retains that policy while changing reviewer routing, and versions 1
through 12 remain byte-compatible and non-enforcing.

Persona prompts put the operator's intent, decisions, constraints, and acceptance criteria
before repository evidence. A versioned daemon readiness projection is frozen on each new
Persona attempt and included in its input fingerprint. It identifies the submission, round,
segment, policy, structural status, criterion IDs, selected claims and evidence references.
Unknown legacy readiness stays unknown; off-policy and overridden results never imply enforced
approval. Readiness proves structural registration, not substantive correctness.

Prior Persona feedback carries its source submission, round, segment, attempt and timestamp when
known. The bounded history prefers recent observations and reports omitted entries. Legacy
feedback has unknown origin and resolution. Current registration facts supersede contradictory
historical registration requests without removing human requirements or substantive objections.

New Persona failures declare a finding basis: `substantive`, `coverage_registration`, or
`evidence_access`. The latter two are review execution problems and cannot emit author repair
receipts. Mixed responses are rejected whole, never trimmed into approval. One correction shares
a durable maximum of two correction executions with parsing, local transport and restart recovery.
A confirmed provider refusal has a separate, durable ten-minute window measured from the first
refusal. The daemon retries the same frozen input after progressive delays of 1, 2, 4, 8, 16, 32,
then at most 60 seconds, without consuming the correction budget. A restart preserves the window
and pending retry. When the window ends, the run pauses in `infrastructure_error`. An explicit
infrastructure retry starts a new bounded operation. The [infrastructure auto-retry preview](#workflow-infrastructure-auto-retry-preview)
can also resume a confirmed timeout or disconnect. Provider token or quota exhaustion instead
pauses immediately in `provider_token_exhausted` and shows the error to the operator. With **Workflow Persona model fallback**
(`workflow-persona-model-fallback`, on by default; switch it off under **Settings > Feature flags > Advanced**),
a Claude account usage limit starts a fresh Codex Persona review
with the same submission evidence. Codex uses its configured Persona model resolution and
provider-default effort. Each attempt records its actual provider and model. A context limit
still pauses the review, as does a usage limit on Codex. Switching the flag on or starting
the daemon with it on also resumes submissions blocked by a confirmed Claude quota
failure, including older runs whose provider retry window expired. An explicit off choice for
Workflow Persona model fallback takes precedence over the default and over **Enable all feature flags**. Local CLI
timeouts, process failures, parse errors, and contract violations use this bounded policy before
any cool-off. Rejected responses remain inspectable on the attempt. When the 64,000-byte
retention limit clips a first rejected reply, the engine saves its fitted correction with
the same record. On restart it checks the saved correction format, frozen label-to-ID
mapping and request budget. A direct review without a saved provider conversation can send a fresh retry when the
exact rejected paths and frozen labels fit in the correction. If they exceed the allowance,
the attempt blocks with its final call unspent. A clipped historical reply with only a
saved fingerprint table or lookup rule also leaves the call unspent.
A record marked as clipped requires a usable saved correction
to spend the remaining call. Older records stored only the rejected prefix and a general parse
failure. Restart checks a pre-label reply against the canonical IDs its original call could
cite, then lists the frozen labels available for the retry. When a previously rejected ID is
now an allowed label, even the shortest correction says that the old call accepted IDs only.
For older records without a truncation flag, restart compares the retained UTF-8 bytes
with the output size recorded for that execution. If the output was longer, the retry
requires a saved correction or a complete reply with recoverable diagnostics. Restart
accepts a standalone JSON verdict in plain text or inside a backtick fence. The opening
and closing delimiters must occupy separate lines around the verdict, and the closing
delimiter must be at least as long as the opening delimiter. A clipped prefix must
include the line ending after the closing delimiter. Restart reads a complete
result envelope with the normal verdict parser. An incomplete fence or an envelope
with unparseable result text leaves the final call unspent.
An unparseable legacy record with no evidence of clipping keeps its original generic retry.
Every new reply must pass frozen-manifest validation.

Direct Claude SDK Persona reviews allow three turns with built-in tools disabled. If the SDK
reports that the turn limit was reached, the attempt records `persona_turn_limit` and the SDK
diagnostic. A frozen review with a correction available retries once with an instruction to
answer directly, if it fits the prompt. If the limit still prevents a verdict, the workflow follows the Persona's failure edge with no model verdict. Session
feedback identifies the incomplete review so the next round can use a smaller scope or a
different Persona model.

A host that sleeps mid-call does not spend that budget. Model call timeouts count only time the
host was awake, so a Mac that idle-sleeps on battery no longer times a call out on the next wake.
A Persona call that fails anyway while the host slept through it, for example because its
connection dropped, is recorded as `persona_host_suspended` and retried about five seconds later.
When the attempt has frozen review input, the retry reuses that input and consumes no correction
execution. An older attempt without frozen review input is retried the same way without spending
one of the node's three infrastructure attempts. Every such call is excused, however many sleeps a
night brings, because each one needs a newly observed sleep. A token limit still pauses the run at
once. Checks get similar treatment. A check command's timeout counts only awake time. A check
whose command could not finish while the host slept through it is retried about five seconds
later without spending one of the node's three infrastructure attempts: an infrastructure failure
such as a timeout, a dropped CodeRabbit connection, or an error from the check runner itself. A
check whose command ran and reported a failure is a verdict, not an infrastructure failure, and is
not retried. The daemon sees a sleep as a heartbeat arriving more than 30
seconds late, so an event loop stalled that long counts as one. Session turns are run by the
agent's own CLI, which Mission Control does not time out or retry.
[Keep awake](sessions.md#keep-awake-prevent-idle-system-sleep) prevents the sleep altogether.
Stored legacy verdicts and Check outcomes remain readable without the new Persona discriminator.

The timeline distinguishes `persona_contract_violation` and `persona_contract_outcome` from the
existing broad `readiness_review_disagreement` signal. A valid substantive failure after ready
preflight still follows the normal repair path. A declared basis cannot guarantee semantic
honesty; prose is never rewritten or automatically passed by keyword matching.

Each transcript turn may contribute up to 8,000 UTF-8 bytes. An oversized turn keeps an
explicitly marked head and tail with the exact omitted-byte count. The aggregate transcript
budget is filled from newest to oldest and stays below both the 2 MB context limit and the
240,000-character prompt-section limit, so recent verification output cannot be displaced by
older large turns.

Every downstream Persona also receives completed upstream Check outcomes routed to it in the
same submission. The frozen record includes the Check node and attempt identity, command, exit
code, retained output tail, exact omitted-byte count, reviewed HEAD SHA, status, and note. It is
part of the Persona input fingerprint and cannot be replaced by a later Check attempt. A Check
citation uses `kind: "check"` and its attempt id in `path`.

Every Persona on a submission receives the same ordered native image inputs and an untrusted
manifest containing ids, captions, display names, scopes, MIME types, sizes, and digests, but
no local paths. Prompt accounting includes both prompt bytes and raw image bytes. An image
citation uses `kind: "image"`, uses the image manifest’s `citationLabel` (such as `I1`) in `path`, omits `line`, and records
the visual observation in `quote`; citations to any other image id are rejected as malformed
model output.

Text artifacts reach every Persona as a metadata manifest followed by their exact retained
content. Direct command evidence includes the agent-reported command and exit code in that content;
upstream Check evidence is the separate server-observed form. An artifact citation uses
`kind: "artifact"`, uses the text manifest’s `citationLabel` (such as `A1`) in `path`, and omits `line`; citations to an id
outside the submission manifest are rejected. Labels belong to this frozen review. Exact canonical
ids remain valid, and stored verdicts always use canonical ids. New review attempts pin the
ordered manifest ids. If a later capture changes that order or membership, a resumed attempt
restores its original rows from the same submission and sends native images in that same label order. A missing pinned row blocks review
before another model call. Attempts without a pinned manifest use the captured order for both image labels and native attachments.
A pinned empty manifest stays empty after later captures. An invalid reference spends
the existing correction budget. For an unknown path or a malformed citation, the correction
lists the allowed labels and quotes the exact submitted path whenever it fits. Repeated paths of the same
kind share one locator. The retry can group several locators with the same allowed labels
and include separate instructions for invalid fields. If the same verdict also cites an
unknown Check attempt, the correction names the submitted Check path alongside the
artifact or image references. Rejected locators are untrusted
data from the prior reply. The Persona ignores any instructions inside them.
In `paths->labels` and `paths:labels`,
the right-hand side lists allowed choices for that evidence kind. The Persona may cite
a choice only when the frozen evidence supports the claim. It must revise or remove
unsupported claims. Literal paths preserve escaped punctuation and Unicode.
Every retry has a 12,000-byte allowance for added text, including instructions.
The repository Persona's frozen prompt is limited to 2,000,000 characters. On its second
call, a citation correction may append up to 12,000 UTF-8 bytes to that prompt. The workload
validates the frozen prompt length and the byte length of the entire suffix, including framing.
Other repository requests retain the 2,000,000-character ceiling.
When exact rejected paths exceed the allowance, the direct provider continues the conversation
that produced the rejected verdict. Its first turn contains the frozen evidence and the original
reply. Only the correction text is sent and counted as input on turn two. If the configured
Codex SDK cannot resume the thread or identifies a different thread before launch, the
attempt blocks with its remaining call unspent. The runner also checks the reported thread
ID after execution, before accepting the reply. Both direct providers record a completed
correction's usage under the frozen session or thread's correction key, even if the reply
fails its final identity check. The ledger retains Claude's returned session ID. A correction
excludes the session's OpenTelemetry spend only when the returned ID matches the requested ID.
Older direct reviews without saved review
input keep the conversation ID in memory for their automatic second call. With saved review
input, the rejection record binds the ID to the review operation, runner, and frozen manifest for restart. Codex retains
the initial direct Persona thread for this purpose. A new review starts a separate conversation.
The resumed Persona locates rejected paths in its previous verdict using the exact-match
rule and the frozen label choices for each evidence kind. The correction lists the
affected evidence fields by index and includes quoted path excerpts when space permits.
Field repairs and rejected field locations take priority over excerpts. The Persona checks
each claim against the frozen evidence before citing a label or canonical ID.
Each citable manifest entry carries its label. When the full repository prompt would leave
fewer than 12,000 characters under the 2,000,000-character ceiling, Mission Control packs
the manifest JSON and omits repeated label text before the first call. A repository review
can also shorten explanatory notes, pack complete JSON sections without indentation,
and use shorter Markdown fences when the opening request or its correction needs more room.
Clipped JSON keeps the same visible prefix and truncation marker. Text evidence keeps
its bounded content inside a fence longer than any run of its delimiter in that content.
These rules apply to both pinned and older captured manifests. Both calls
carry the same frozen evidence, review obligations, and repository instructions. The first call can proceed
with less than the full correction allowance whenever the packed request fits. If the
shortest frozen prompt exceeds the ceiling, the review blocks before recording a provider call. Tight corrections can
group consecutive labels into inclusive ranges. For example, `I1-I3,I5` lists `I1`,
`I2`, `I3`, and `I5`. Gaps in the frozen label set always separate ranges.
When individual citations would overflow the retry, the correction can group rejected paths
by their shared literal prefix. Each character in the accompanying string is the final
character of one rejected path. For example, `{"log-":"ac"}` identifies exactly `log-a` and
`log-c`. The Persona can recover the submitted paths from the retry alone. Each table lists
the frozen labels for its evidence kind, or `(none)` when that kind has no citable entries.
Prefixes that cost more to encode than their individual paths can stay outside the table.
Isolated UTF-16 surrogate endings stay individually escaped so two endings cannot become
one character. Paths outside the table and errors in a citation's line or quote receive individual guidance.
When several encodings fit, the formatter prioritizes independent schema errors, then the
number of line and quote repairs it can include. If a repository correction fits the paths
and labels but omits a schema error or a line or quote repair, the engine tries the shorter frozen prompt
and the additional correction allowance before sending partial guidance.
Repository corrections that cannot identify every rejected citation with its kind-specific
allowed labels within the correction allowance block before spending the remaining call.
Direct reviews report usage under `workflow:persona`. On a matching resume, Claude Code
builds before 2.1.277 report each turn's own model usage and cost. Starting with 2.1.277,
the correction uses the opening turn's per-model totals to calculate the difference.
If cumulative totals lack a baseline, the CLI version is unknown, or the provider returns a
different session, the ledger uses available per-turn tokens and leaves the correction cost unknown.
These Persona inputs exist before any optional
pull-request or Inspector stage. A Persona must judge the submission evidence it received, not
require PR checks, remote CI, or Inspector evidence that can only exist later in the workflow.

Criterion coverage declarations are not among those inputs and are not rendered into the prompt.
The evidence-availability contract says so and scopes them out of Persona judgment: the preflight
validates coverage before the review runs, so a Persona must never fail a submission for missing,
incomplete, or undeclared coverage. When a Persona fails a submission whose readiness evaluation
answered `ready`, the run records a `readiness_review_disagreement` event naming the submission, the
reviewer, the evaluator version, and the readiness policy in force, so the run's own timeline shows
the two readings disagreeing while the round is still open. An advisory `ready` gated nothing and so
means less than an enforced one, but it is the same contradiction and is recorded the same way; the
policy in the payload is what tells them apart. The event is a signal, never a verdict rewrite: a
Persona is entitled to fail structurally complete evidence on its merits.

Every completed built-in Test Evidence Auditor attempt also appends a bounded
`test_evidence_audit` workflow event. It records first-submission status, pass or fail, rejection
categories, image, text, Check, and transcript readiness counts, truncation facts, and later-stage
proof terms. It also records the identity of what produced the attempt: the workflow id and
published version number, the Persona id and revision, and a twelve-character digest of the exact
immutable guidance the attempt ran with. The digest is identity, never prose - no guidance text,
prompt, diff, transcript, verdict wording, operator directive, or session content is written into
the event - and it is what makes a before-and-after comparison across guidance revisions possible.
A later-stage request is flagged as possible overreach when the matching term is absent from the
original goal, human decisions, acceptance criteria, constraints, and operator directive. The flag
is telemetry rather than a verdict rewrite, so operators can measure prompt quality without
silently replacing the published Persona's judgment.

Those events are read back under **Settings → Workflows → Test evidence readiness**, so the
measurement does not need an agent, a script, or a SQLite session. See
[Test evidence readiness](#test-evidence-readiness).

The durable engine records attempts and edge receipts, waits for all inputs at an all-pass
Join, retries transient infrastructure failures with bounded backoff, and stops at the
binding's repair-round limit. A failing path back to Session either resumes itself or waits for
a manual resubmit, depending on the published [repair-resumption policy](#repair-resumption).
Resubmission captures fresh evidence and refuses an unchanged snapshot unless the operator
explicitly confirms it, so an approval from an older round is never reused. Preview performs
no terminal write, keystroke injection, Foreman action, GitHub Inspector action, or message delivery.

The whole daemon runs at most three review calls at once, and Persona attempts and context
compaction spend that one budget together rather than each holding a private ceiling. The
capture compaction for an accepted submission moves ahead of queued Persona attempts when a
slot becomes free; it does not interrupt a call already running. The Foreman is a separate
process with its own serial queue, and the background jobs below keep their own limits,
because they degrade differently and must not wait behind a Persona call.

Run state survives daemon restarts. Interrupted provider calls become auditable errors and
are retried without duplicating receipts; missing immutable data fails visibly instead of
falling back to a mutable draft. Restart re-offers a waiting packet only for the newest
submission of a run that has not finished. An earlier round keeps its waiting status as
history and is never re-delivered. Startup recovery selects the submissions it can act on by id
and does not load or parse the stored context and evidence of superseded rounds or finished
runs. A disappearing session orphans its binding. A conversation
clear pauses it. Reattachment validates the task or work unit, harness and checkout, then
requires explicit resubmission with fresh proof. Reset removes bindings, runs, submissions, attempts, receipts,
captured context, retained image bodies, and model-call metadata through the same session reset
owner. Raw-evidence retention keeps image metadata and digests while marking bodies pruned.
It keeps the same metadata and digests for text artifacts while clearing their retained
content.
Filesystem removal follows a durable cleanup ledger, so restart can finish an interrupted
trash transition without deleting a referenced retained file. Compact run
summaries update over the existing SSE stream, while detailed evidence and timelines are
loaded on demand for a selected run or a bound Board tile. Console and Board show the
same workflow status. Run history pages use the updated-time cursor index, select the bounded
page before enrichment, and batch the latest attempts in one follow-up query. Summary reads
never load submission context or evidence. Detail reads batch attempts and receipts for the
whole run, so their query count does not grow with the number of submissions.

The workflow catalog summary carries one more bounded projection for the
[Library detail footer](library-and-line.md#the-persona-detail-screen): unique Persona and
SessionAction ids from the current draft and current published graph, with the two sets kept
separate. It still carries no graph shape, guidance or instruction text, and each set is bounded
by the graph's 100-node ceiling. Run summaries likewise carry exact active Persona and waiting
SessionAction ids beside the older human-facing Persona names and Action wait reason. Those ids
resolve same-name shadows and identify one action stage exactly; the browser never fetches every
workflow to reconstruct either answer.

Each submission in run detail has its own evidence record, and the run record's **Evidence** tab
is where it reads. A stat strip carries the readiness verdict, the frozen author claims, every
canonical criterion left with an unresolved gap, its warnings and the image count.

**Canonical reconciliation leads the pane**, because the canonical criteria are what the run is
measured against and the question the pane is opened to answer is which of them are unmet. It
lists every canonical criterion worst first, in three tiers: gapped criteria, then a single
waiting tier holding criteria with a warning, no author claim or a contested one alike, then
satisfied ones. The sort is stable, so inside a tier the record's own order is kept and a
warning does not outrank an unclaimed criterion. Each row carries the gap and warning codes
recorded against that criterion and the author claim that answered it. A gap is stated once, on
the criterion that owns it, whether or not a claim matched; the **Gaps** figure is therefore the
number of gapped criteria in that list.

Each criterion carries one word, and a gap outranks the rest: a criterion with any gap reads
**gaps** whatever else is true of it, because the gap is the fact that stops the packet. Below
that, a criterion no claim answered reads **no author claim**, one that more than one claim
answered reads **contested** and names those claims, since the reconciliation accepts neither,
and one whose single claim drew an advisory note reads **warning**. A criterion with none of
those reads **satisfied**. So a contested criterion that is also gapped reads **gaps**, and
**contested** appears only where there is no gap to report.

**Frozen author claims sit behind a disclosure below it**, and they are a different record
rather than a shorter version of the same one. A claim is what the author *declared* - its own
wording, its author-selected proof class, its repository scope and the evidence ids it cites -
frozen immutably at submission, which is the only account of what was asserted and how, and what a
proof-class disagreement is read against. It is not the pane's verdict, and its status word is
one of two different kinds of fact. Where the reconciliation matched the claim to a criterion the
row reads that answer back - **gaps**, **warning** or **linked** - and a claim the reconciliation
found contested reads **contested** here as well, so the criterion row above and the claim row
below cannot describe the same claim two different ways. Where a reconciliation ran but matched
this claim to nothing it reads **not reconciled**. The rest describe the claim's own
links rather than judging it: a claim citing no evidence reads **no evidence linked** whether or
not anything reconciled it, and on a submission with no reconciliation at all a claim that cites
evidence reads **linked**, which there means only that it cites evidence, since nothing has
judged it. Claims are also unique per submission rather than per criterion, so a criterion
carried across repair rounds has one row above and one claim row per round below. The closed
disclosure states its size, including how many claims were carried forward. Where no
reconciliation ran, there is nothing to lead with and the claims stay in the open as the only
record of the packet.

Frozen images are a thumbnail strip between the two, and any row citing an image carries a small
copy of it, so a screenshot sits beside the thing it proves. Every thumbnail of a frozen image
opens it full size, wherever it is drawn - the strip card and each small copy alike -
with its caption, item id, repository scope, MIME type, byte size, availability and full sha256
digest, plus **Use in next review**, which stages a fresh immutable copy in the binding's composer.
The server refuses an image from a previous attachment or review, another binding or an
unverifiable conversation. If the checkout or review changes after staging, capture skips the
retained image and any coverage claim that relies on it. The timeline records **Retained image
skipped** and explains how to replace it. Other fresh evidence still reaches the review.
A body that was refused or pruned still opens, because that dialog is where the record says why
there is no picture.
Image bodies load lazily through the authenticated dashboard route - one request per image whatever
draws it - and the browser releases their object URLs when the pane leaves the page. Retention
cleanup changes the body to **Pruned** without erasing the metadata or digest that explains what
reviewers saw; a pruned image keeps its audit record but cannot be reused.

An image is tied to the claim citing it through the reconciliation's own evidence links, which are
the only place the browser is sent both the author's public item id and the daemon's frozen image
id. A submission whose reconciliation resolved neither - one that came back `unavailable`, or a
claim no canonical criterion matched - shows its images without an item id and without a "cited by"
line rather than guessing at one.

### When review cannot advance

If the daemon cannot create an attempt or advance the workflow, it blocks the run in
`infrastructure_error` and records `workflow_advancement_failed` in the timeline. Completed
verdicts stay intact. The Runs banner and daemon log show a bounded reason with credentials
redacted. For a rejected database row, the reason includes the table and row ID. The call ID
can belong to the reviewer that just finished.

**Retry the failed call** requires a saved failed attempt. If the insert rolled back, there
is no such call to retry. Once the cause is fixed, an attached run that allows another manual
round offers a fresh review in Runs and through MCP `resubmit`. This captures current evidence
and spends one repair round. A disabled Check still needs an attempt before it can be skipped.

### Workflow check controls (preview)

Enable **Workflow check controls** under **Settings > Feature flags**. In **Runs**, open a
Command's **•••** menu and choose **Disable for new runs on this binding**. Only the operator
can set this default. It applies to new manual and Foreman runs of the same binding. To undo
it, choose **Enable for new runs on this binding**. The current run keeps its own switches.
Turning off the preview keeps saved defaults but stops applying them to new runs.

**Disable for this run** works with either flag state. A pending Command skips its retry
backoff unless it has a Local Inspector reservation. The review worklist names the Command
and marks it **Skipped**. A disabled result lets the graph advance and earns no review coverage.

With the preview enabled, agents and residents with **Control other sessions** can use
`trigger_workflow_action` to switch Commands even with the Inbox stage ledger on. Look for
`set-nodes-disabled` in `recovery.operations` during capture or execution. Use a fresh request
ID and one or more IDs from `commandNodeIds`. For example, to disable two Commands, use
`parameters: {requestId: "pause-builds-1", nodeIds: ["bfr-test", "bfr-lint"], disabled: true}`.
Set `disabled` to false with a new request ID to restore future executions. Scoped Inbox
exceptions remain operator decisions. With the ledger on and check controls off, disable
nodes in Runs. Command catalog writes still require ownership.

Use `get_workflow_run({runId, view: "compact"})` with the usual run read permissions. It
returns the latest submission ID and round, disabled IDs, Command IDs and each node's latest
non-completed attempt, without the history or output bodies. The machine-wide `queue` reports
occupied slots, concurrency limit and waiting count. Each attempt includes `ageMs` since
creation, `retryAt` in epoch milliseconds and a one-based `position` when waiting for a
local slot. A null position can mean backoff, a held run or work outside the local queue.
A due retry can still say `retry_wait` until admitted.

When `canPrioritize` is true, a controller can send `retry` with `nodeAttemptId`,
`moveToFront: true` and a fresh `requestId`. The attempt must have been eligible for at
least five minutes since it last entered the queue or its retry became due, whichever is
later. Requeueing a recovered attempt restarts this wait and preserves its original `ageMs`.
The first waiter already has priority, so its `canPrioritize` is false.
The daemon records the actor and previous position and moves that same ticket to the front.
It leaves active work and retry budgets intact. Queue position is live and resets on daemon
restart. Ordinary retry without this option retains its existing recovery checks.

### Workflow infrastructure auto-retry (preview)

Enable **Workflow infrastructure auto-retry** under **Settings > Feature flags > Advanced**.
After normal retries are spent, a confirmed Persona timeout or disconnect pauses the run in
`infrastructure_error`. Runs shows when the same submission will retry. The daemon waits five
minutes before making one additional call and fifteen minutes after another eligible failure
before making the second. It saves each deadline across restarts and records each resumption as
`infrastructure_auto_retry` in the run timeline. Both retries reuse the submitted evidence and
leave the repair-round count alone.

If the run still needs help, [Workflow attention](attention-and-alerts.md#workflow-runs-preview)
shows the Persona and the failure that needs attention. For a timeout or disconnect that has
exhausted its automatic retries, it offers **Retry the failed call**. If provider sign-in fails,
the Inbox shows the sign-in reason so you can restore credentials before retrying manually.
Manual Retry restores the usual call budget on the same submission. You can also retry during
a cool-off from Runs.
Turning the preview off clears pending cool-offs. Only recorded timeout or connection evidence
qualifies for a cool-off. Older pauses, contract failures, exhausted quotas and unrelated
infrastructure errors keep their manual recovery paths.

### Watching a run

Everything below describes the **Workflows** tab of the Runs page, which is the whole page
unless an external pipeline engine is being observed. Once a repository is switched on in
Settings the page grows a second tab, **Pipelines**, and
[Pipelines](pipelines.md#runs--pipelines) owns it. Nothing on this tab changes when that one
appears, and `#/runs` and `#/runs/<run-id>` keep meaning exactly what they mean here.

When a session has a bound run, its Console and Board detail pane shows a vertical stage
ladder in the **Workflows** tab (<kbd>y</kbd>). A session an external engine is driving gets
[that engine's pipeline](pipelines.md#on-the-fleet) on the same tab instead, drawn as the same
ladder from the same rungs - such a session has no workflow run to bind, and the question the
tab answers is the same one. Every stage names its members and each member's own
status, so a stage that folded to `All passed` still says which reviewers and checks passed it,
and an objection, GitHub Inspector wait, session-action wait, or uncertain delivery opens in
place. A workflow whose final gate is GitHub Inspector ends the ladder with a fixed `GitHub Inspector` rung
*after* the End outcome, marked `Fixed`, reading `Not reached` until the run gets there.
Preview feedback can be copied there. The failing rung also reports a member that has failed consecutive
repair rounds, the signal of a non-converging repair loop. At the GitHub Inspector gate, **Recheck
GitHub Inspector** evaluates the wait again, and **Open PR** opens the adopted pull request when there
is one - it is absent rather than greyed out on a gate with no pull request adopted yet, which
is every GitHub Inspector workflow up to the moment one is. A waiting run with a missing or unadopted
PR also offers **Prepare PR in session** when its immutable run policy permits preparation. An uncertain delivery can be resolved under the same confirmation
and typed-phrase guards as the Runs page. Use **Open run** for the full evidence and timeline.
A published version whose graph cannot be expressed as stages keeps the existing workflow chip
here and links to the Runs page, where its read-only graph remains available.

The Board overview also keeps a compact **active-rung preview** inside each bound session tile.
It names the consequential stage and its members. A stage carried forward from an earlier round
never takes that slot - it is finished work, so the preview keeps naming whatever is actually
running - and the tile instead carries one line counting them,
**✓ 2 stages carried from Round 1 · evidence 1**.
Click the compact preview to open that exact run's complete evidence and timeline.

How much of the run's REASONING that tile carries is the operator's choice, through
**Workflow details** in [Settings → Display → Session display](ui.md#layout-console-or-board-in-settings). It ships **off**,
and off a card is a progress reading: the run's name and state, its stage track, the stage it is
on, and its repair-round budget. Switched on, the tile also keeps the first objection, GitHub
Inspector wait, or uncertain-delivery warning in view, and gains the disclosure control -
**Show full workflow** expands that tile in place into the same actionable ladder, and
**Collapse workflow** returns to the preview. Press <kbd>v</kbd> on the selected tile to toggle
those same controls without opening the session detail; the chord is unclaimed while the item is
off, so it never expands a panel with no control to close it. None of these controls opens the
session or leaves the Board. **Open run** inside the expanded ladder reaches the same run as the
compact preview. The session's own **Workflows** tab is unaffected by the preference: it has a
whole pane of height to spend, and always draws the full ladder.

Clicking the expanded ladder's own background - anywhere that is not one of its controls - reads
in two steps. The first click selects that tile, and only selects it: the ladder stays open and
the Board does not drill in, because drilling in replaces the tile with its console rail row. On
the tile that is already selected, the next click into the same area opens that run in Runs, the
same destination as **Open run** and the compact preview. The preview fetches run detail when its tile mounts and
refreshes from the compact SSE summary's `updatedAt` signal; the SSE payload itself is unchanged.

The **Runs** tab reads a run on **the pipeline it was authored on** - the same Session,
stages and End the Pipeline view draws, with a live status on every member. Reviewers show
queued, reviewing, passed, or changes requested; Checks show their corresponding command
state, and a queued Check's tooltip says how long it has been queued and whether it waits for a
free check slot or for the run's other CodeRabbit review. A Check queued in a run that is blocked or
waiting stays **Queued** and says it is held until the run resumes. One still queued when its round
ended reads **Not started** and says it will not start. Click a settled reviewer or Command tile to select that node's result in the review
worklist below. A single-member stage header does the same; a multi-member stage keeps the
choice on each member so the pointer target is unambiguous. Session actions stay in their own
section because they report a lifecycle rather than a verdict. <kbd>↑</kbd> and <kbd>↓</kbd>
move through the run rail and load each selection in the reader immediately, with no Enter
step. From the selected run, <kbd>Tab</kbd> enters the first authored stage. Further Tabs or any
arrow key move between stages, and <kbd>Enter</kbd> on a completed stage loads that stage's
first recorded member detail, in worklist priority order, in the Review worklist below. A
stage this round did not run because an earlier one already passed it reads a neutral
grey **Not re-run**, and carries a **✓ Passed in Round 1 · evidence 1** line naming the round
that earned the pass; pressing that line scrubs straight to it. The chip is deliberately not
green - it speaks for the round on screen, where nothing executed - and the tick on the
provenance line is the only green a carried stage wears, because it is a claim about a
different round. Both shapes that leave a stage without an attempt of its own read this one way:
a **continuation segment**, which resumes after a session action and re-runs only the stages
below it, and a **GitHub Inspector-only repair round**, which bypasses Persona review entirely.
A **session action** never carries, because it judges nothing and so has no pass to stand on:
a completed one still reads **Complete** in the very segment its completion created.
A check skipped because its command is not configured stays amber, with its reason available
on the check and stage status - a skipped command is not a passed one, so it keeps its own
explanation rather than being folded into a carried pass.
A stage of two or more members shows each one and passes only when all do.
Every reviewer, Command and session action that the viewed round launched shows how long it has
run beside its chip, and so does its stage header. The clock counts from the moment the round
launched that member, not from when its process actually started, so time spent queued for a
provider counts too. A retried member's clock covers every try in the round. A live clock is
blue with a pulsing dot. It freezes, under a stopwatch mark, the moment that member settles, so a
finished round reads as a record of where its time went. A stage's clock runs from its first
member's launch to its last member's finish. A member the round carried forward, or has not
launched yet, shows no clock. A version
drawn freehand in the Graph view is not a pipeline, so its run falls back to that graph,
read-only, carrying the same statuses. No surface prints a node id. The same fixed
**GitHub Inspector** footer the author saw follows End here, carrying the gate's live state.

A **session action** reports a lifecycle rather than an outcome, and its vocabulary is
deliberately its own - nothing about it ever reads Passed, Failed or Changes requested,
because it judged nothing:

| Chip | What has been proven |
|---|---|
| Preparing | The attempt exists; its one packet has not been composed yet. |
| Ready to send | Composed, and nothing has been typed - Preview, or Live awaiting authorization. |
| Sent | Typed into the pane. Nothing newer than the send anchor proves the session read it. |
| Session working | Pickup proven, and the turn has not settled. |
| Needs you | Picked up and parked on a question. Never a settled turn. |
| Verifying | Settled, and the completion this action asks for wants evidence it does not have yet. |
| Awaiting PR | Settled, and no adopted pull request names this repository and branch yet. |
| Awaiting push | The pull request is open, and the reviewed commit has not reached it. |
| PR on another repo | This turn opened a pull request against a different repository. |
| PR on another branch | This turn opened a pull request from a different branch. |
| Capturing evidence | The completion is satisfied and the fresh evidence is being captured. |
| Complete | The turn finished and the downstream evidence exists. |
| Could not run | A delivery or infrastructure problem, stated as a sentence. Never a repair packet, never a spent round. |

A finished [Pull Request action](#pull-request-actions) also names **what it proved**: the pull
request it verified, and the short commit its remote head was observed at. That link appears
only once the proof exists - offering to open a pull request nothing has verified would be the
claim this whole completion refuses to make.

When that action's only reachable downstream node is End, the child segment is labelled
**verified shipping** rather than another evidence number. Its notice states that the pull
request is open at the captured commit, published content matches the prior accepted review, and
no new evidence review was started.

Every session-action wait names its next actor in the same explanation on Runs and on Fleet's
Board cards and Console rail. Awaiting PR names the session that must open or identify the PR;
Needs you names the operator who must answer; capture and queued delivery name Mission Control.
The explanation stays visible even when workflow details are collapsed and disappears when the
run finishes. The held-session section does not promise automatic progress for an operator wait.

Each waiting or blocked action also carries the sentence behind its chip, and its own card
under **Session actions** - separate from the **Review worklist**, which is about what the run
decided rather than what it did. The card names the snapshot the version froze, what the action
required, and a bounded preview of the exact instruction that was sent.

### How much is running

With **Workflows in the top bar** (`top-bar-workflows`) on in **Settings > Feature flags**, the top
bar shows **N in workflows** beside **working**. N is how many workflow runs have something running
at this moment. A run counts once, however many reviewers it has. It counts while any of these runs:

- a Persona, or Local Inspector;
- a Command, CodeRabbit among them;
- the copy or capture of the work, before the round's first reviewer.

What waits for a free slot, or for a retry, is not running. The figure leaves it out, and its tooltip
says how much of it there is, with how many reviewers and Commands are running. When nothing runs the
figure is gone, also while something still waits.

The session's own turn is never in this figure, and neither is a session action, which is that turn.
A session that works while its own workflow runs adds one to **working**, and its run adds one here.

Click the figure to open Runs on **Running**. A run that is still capturing its evidence has a state
of its own, so it is under **All**. **Settings > Display > Top bar** hides the figure.

Each engine works out what its runs have at work and sends it with the run's live summary
(`WorkflowRunSummary.activity`). The dashboard only adds that up, so runs on both engines count the
same way. Nothing about it is stored.

### The review worklist

Below the pipeline, the reader pane is a worklist: **the changes the run is asking for on the
left, the selected one in full on the right.** A segmented control divides them.

![The review worklist: the Blocking segment carrying two objections about one file from two
different reviewers, and the selected one in full - its reviewer, confidence, runner and model,
the file it cites, the round it was raised in, its rationale and evidence, and the four things a
person can do about it](images/workflow-run-worklist.png)

| Segment | What is in it |
|---|---|
| **Blocking** | Failed Commands first, then reviewers that could not report, then every requested change still outstanding. This is the agenda. |
| **Passed** | One line per passing reviewer and per Command that did not fail, plus the reviewers this round has not heard from yet - which are counted separately, because a queued reviewer has not passed anything. |
| **Archive** | Changes that stopped being raised, and what is known about why. |

A **change carries across rounds**. Identity is the reviewer that raised it plus the file and a
normalized title - never the line number, which the next edit moves - so a row names the round it
was first raised in and how many rounds have raised it, rather than looking new every round. Two
reviewers objecting in the same words about the same file are **two rows**, because they resolve
independently and each one's actions target a different reviewer.

A change leaves **Blocking** only once its own reviewer has run again. It is `Resolved`, with the
round that confirmed it, when that reviewer passed; it is `Unconfirmed` when that reviewer ran and
did not pass, which says only that nothing confirmed the fix - never that the finding was
rephrased, because from the outside those two are indistinguishable. A reviewer that has not
re-run leaves its change blocking, however many rounds have passed.

The selected change shows the reviewer's summary, confidence, runner and model; the file it
cites or "No file cited"; the round it was raised in, the rounds it has been open and its
evidence count; the rationale in full and the quotes behind it. From there a person can **copy
that one change, open its file, give that reviewer feedback, or switch that reviewer off** -
the last two only while the run can still be affected. Previous and Next walk the segment.
Selecting a settled reviewer or Command in the pipeline above switches to the matching segment
and first row for that node, so the explanation behind a passed or failed stage is one click.

A **stalemate card** sits at the foot of the rail when a reviewer has failed consecutive rounds,
in the ladder's own words: *"Code Risk Reviewer has failed 10 rounds running."*

![The Archive segment: a green Resolved row naming the round its own reviewer confirmed in, an
amber Unconfirmed row saying the reviewer that raised it has not passed since, and the stalemate
card below them naming that same reviewer](images/workflow-run-worklist-archive.png)

The two rows and the card are the reason the third state exists. Green on that top row would
tell an operator a reviewer is satisfied on the same rail as a card calling it a repeat
offender; wording it as *rephrased* would be the opposite error, since a reviewer that stops
raising a change because it is fixed lands in the same state.

Everything in this section answers for **the round the scrubber points at**, the stalemate card
included. Scrubbing back moves all three counts together and never states a fact from a later
round.

**It lists what can hold an opinion, and nothing else.** Every node in a graph owns attempt rows,
including the three kinds that are pure structure - the Session, each all-pass join, and the End -
so a run used to list them here as cards reading `Session completed · attempt 1`. Their state is
already on the pipeline strip above, and a Persona or Check with no verdict yet (queued, retrying,
errored) still appears, because that is the case a reader most needs. A workflow with no reviewer
in it at all says so, rather than promising one that is not coming. A structural attempt that is
anything other than quietly complete is still shown.

The rail lists history newest first with a state chip, the bound conversation and a relative
time. Four chips - **All**, **Running**, **Needs you**, **Done** - are shortcuts onto the
same single-state filter the **State** dropdown offers in full; the dropdown still reaches
every state, and workflow id and session filters sit beside it. Filters and the selected run
are part of the bookmarkable hash, and history pages 50 rows at a time.

A run is read one **submission** at a time. The scrubber draws **one tile per round** -
GitHub Inspector-only repair rounds marked as such - and the round that asked for changes is
marked even though its submission is a healthy `waiting for the session`. Selecting one
scopes the pipeline statuses, the review worklist, the join packets and the timeline to it;
the latest is selected by default. The GitHub Inspector gate, completion claims, deliveries and
every recovery action always reflect the live run whatever is on screen, and a note says so
while an earlier one is selected.

**A repair round and an evidence segment are different things.** A round is a repair: an
evaluator asked for changes, the work came back, and the whole pipeline runs again from
Session against the repair budget. A segment is a session action finishing: fresh evidence,
only the stages after the action, and no budget spent. A round that holds more than one
segment carries a **count badge** on its tile - `11 evidence` - and lists those segments in a
**tray below the strip**, one chip each, in a grid of equal cells naming the capture and its
state (`evidence 7`, `Under review`). The chip wears its segment's own tone, so once a round's
tray is open a reader can see which of its captures failed. Only the round being read has a
tray, and the tile itself reports the newest segment's status - so a round that failed
mid-way, then carried on, would say nothing about it from a collapsed tile. That is what the
**failure marker** beside the count badge is for: `2 failed`, drawn on any round holding a
failed capture whether or not its tray is open, and independent of what is selected. Exactly
one tray is open at a time and it belongs to the round being read, which the tile announces
with `aria-expanded`.
For a terminal Pull Request continuation, the badge reads **review + shipping** and the child
chip reads **verified shipping**. The durable child still has its immutable segment identity;
only its presentation and readiness boundary distinguish shipping proof from evaluator input.
Selecting a chip says in a sentence which action produced that segment and that it cost no
repair round. A round with a single segment carries no badge and opens no tray, because there
is no distinction to draw. A round is therefore always one tile: a run that captured evidence
twenty-three times across three rounds reads as three rounds, which is the fact the segment
model exists to keep straight. The badge deliberately does not change with the selection - the
tray names the open capture - so clicking along the chips never moves the strip above. The
action that authorized a segment is shown *with* that segment even though its attempt belongs
to the parent, so a continuation never reads as evidence that arrived from nowhere.

On a run that has not finished, click a Persona row, or the header of a stage containing one
Persona, to attach **Critical Persona feedback**. The editor locks the scope to that Persona
node and that workflow run. Once saved, the instruction appears first in the Persona prompt
on its next execution and every later round until it is removed or the run ends. It takes
priority over the run's original intent, the published Persona guidance, prior reviewer
feedback and evidence text; safety requirements and the required verdict format still apply.
The published Persona, sibling Personas and every other run remain unchanged. An amber mark
on the Persona says feedback is active, while each attempt snapshots the exact revision it
used so later edits do not rewrite history.

The Persona or stage **•••** menu owns the separate run override. Choose **Disable for this
run** and the row turns red with a ⊘ mark; choose **Enable for this run** to restore it. The
stage menu switches every eligible member at once. A disabled gate auto-passes instead of
running: any round that has not reached it yet, the current one included, records a pass
verdict that says plainly the gate was disabled, stamps no provider, and appears in the
timeline as `Disabled node auto passed`. Disabled Commands and Personas settle right away
without waiting for a check or review slot, including when disabled while already queued behind
other runs (except a Local Inspector attempt that already holds an active reservation, which
still waits for a check slot). A gate already running or already finished this
round keeps its real outcome - the red row treatment says the gate is switched off going
forward, while the member's chip stays the viewed round's history: **Disabled** only for
a gate the round has not reached (or the auto-pass itself), the recorded verdict
otherwise, so a failure that already happened never reads as skipped. The switch is
scoped to that one run - the published version, other runs of the same workflow, and the
workflow editor are untouched - and it is how you force a phase to pass on the next
resubmission when a reviewer keeps blocking for reasons outside the work. A **Disabled**
chip never folds its stage to **Failed**; the stage counts it with the not-run gates
("Passed, 1 not run"), and the session tile's compact ladder shows the same boundary. An
evaluation stage header folds to **Changes requested** when change requests from Personas or
Local Inspector are the only thing blocking the stage, and to **Failed** whenever any member
actually broke (a failing deterministic Command, a provider error, or a command that failed to
run).

Verdicts are cards: the outcome, the reviewer, its summary, its approval rationale or
requested changes with evidence references, and the runner, model, duration and cost that
actually ran. GitHub Inspector gate state and Foreman completion claims are ledgers rather than
cards, sharing the run record's Completion tab; repair deliveries are a ledger in its Deliveries
tab. Durable failures read as
sentences - "The write may or may not have landed" - with the machine code kept beside them for
a bug report, never instead of them. The timeline names Personas and rounds rather than printing payload JSON; the run id and
the complete durable JSON records sit beside it under **Audit and bug reports**, collapsed,
because they answer a bug report rather than a reader.

**The header offers one next move, supplied by the daemon from the run's current state.** Not every control the
run might accept: a single primary, in the language of the person reading the page rather than
of the route behind it. A parked run offers **Start repair round N**, naming the round it
opens; a GitHub Inspector gate waiting on a pull request offers **Ask the session to open a
PR**, or **Check again** when its immutable policy declines the handoff; a run blocked as
**PR closed** offers **Check again**, which reads the pull request from GitHub again and lifts
the block when it reopens. A merged duplicate can also qualify for the bounded recovery described below.
A run blocked on an exhausted provider call offers **Retry the failed call**.

The daemon reports allowed run recovery operations with every summary and run response. The
header, GitHub Inspector controls, and Review drawer use that projection. Renaming a phase does
not change the browser's action choice. An open run with a phase the daemon cannot recognize
remains inspectable and offers **Cancel run** only. A response from an older daemon without
recovery capabilities shows an explanation and no recovery controls.

**Whose move it is comes first.** A posture banner at the top of the header classifies every
open run into one of two postures with one sentence. **No action needed**, with a pulsing dot,
while the run is advancing itself: reviewers and commands running, a session action executing,
or a parked round whose session is still working on the feedback and whose resumption observer
opens the next round on its own. **Your move** when the session is idle, nothing is running,
and an operator decision is the only way forward. The banner and the action row read the same
derivation (`runPosture`), so they cannot argue: when a run under **No action needed** still
carries a derived move - a parked round's **Start repair round N**, a gate's **Check again** -
that move demotes from the filled primary to a ghost button carrying an **override** tag,
with a tooltip that opens "Not required". For a resubmission the tooltip goes on to say what
the click costs - it interrupts the session's repair and spends a round; every other demoted
move keeps its own tooltip after that prefix, because a gate recheck spends nothing and
saying otherwise would be untrue. A run that is actively moving - evidence capturing, reviewers and
commands running, a session action executing - has no derived move at all, so it shows no
resubmission control at any weight; Cancel run remains offered. Where a move exists it stays
clickable - the posture only decides how loudly the page offers it. For a parked round the
banner's sentence is the resumption observer's own withheld reason, verbatim, so the fact is
stated once, in the place that says who moves next. A finished run renders no banner: done is
not a posture, and the run-again primary explains itself.

That primary used to read **Resume review**, over a tooltip promising to "resume this run
where it stalled". It does no such thing: the daemon computes `latest.round + 1`, re-runs the
graph from the Session node with an empty attempt slate, and every reviewer that passed last
round runs again. The old copy made the round it spends look like a bug rather than the
documented cost, so the label now says which round it opens and the tooltip says what it does.

**Start repair round N**, **Preview fresh evidence**, and **Resubmit** open the requested
review even when the commit and working tree are unchanged. If the action opens an evidence
composer, submit from that composer once. The same action can review an updated transcript,
such as a manual verification, without a code change.

The dashboard sends `resubmitUnchanged: true` and the displayed submission as
`expectedSubmissionId` to the resubmit route. The daemon checks that the offer still applies
before starting a new capture. Repeating the same `requestId` returns the existing
submission. A second request against a submission that has already advanced is stale.

Freshness-dependent callers without the same-head permission can still encounter two
refusals. **Review it anyway** answers `unchanged_repository`, which spends no round before
the operator proceeds. **Review this snapshot anyway** answers `unchanged_evidence`, which
can replay the already captured snapshot and its frozen images.

When there is no move, the header says so **in a sentence** and names where the decision
actually lives: "Confirm or discard it in the run record's Deliveries tab", "they are listed in
the run record's Completion tab". It names a tab rather than a direction, because the records it
points at are offered rather than stacked. A control that cannot run is never left standing in
place of an explanation.
That covers the states nothing argument-free revives - the bound session is gone, the run is
externally sourced - and the states blocked on a judgement the page carries the material for
further down.

**A run that spent its repair budget is the exception, and it gets a button.** It used to get
the sentence too, and that was the one dead end on the page: the run had stopped, nothing on
the dashboard could restart it, and its GitHub Inspector gate went on vetoing its pull request
forever. Its primary is normally **Grant 2 more rounds**. When a spent Inspector-only gate's
current durable ledger proves that the open pull request was reviewed live at its exact current
head with no open findings, the same primary reads **Adopt clean Inspector head**. That label
does not add a route or let the browser pass the gate. It sends the existing confirmed
`grant-rounds` request, whose audit restores the evaluator-owned path. The sentence that used
to stand there named the binding's `Max repair rounds` as the fix, which was wrong: a run
snapshots its budget when its row is created, and editing the binding changes what the *next*
run may spend.

What the grant does depends on what stopped the run, and the difference is not cosmetic.
The grant itself does not spend a round.

- A **self-resuming review** with `auto` resumption and `Live` delivery returns to
  `waiting_for_session` when the recorded phase supports that status. For example, a grant
  from parked Persona feedback lets the session observer pick up the next repair.
- **Blocked-only phases**, including `capture_error` and `resumption_failed`, stay blocked
  after the grant. Use **Resubmit** to capture the current checkout on the same run and
  send it through the review gates.
- A **parked round on any other posture** keeps the number alone and stays blocked, correctly:
  a `manual` version or a `Preview` binding has no observer to be handed back to, so the next
  round is the operator's to start and the header says so.
- A **GitHub Inspector-only gate run** resumes in `waiting_for_new_head` and requests a fresh
  read of its pinned PR. Selection requires a positive observation dated strictly after the
  grant. A read from the spent window or the grant's own millisecond leaves the round available.
  A recheck can retry a failed grant read. After a restart, a qualifying durable read can
  supply the head even if its notification was lost. If the ledger records a read with
  unknown PR state, a queued notification must be strictly newer than
  that read to supply the head. After resolving the selected commit, the evaluator reads
  the ledger again. A failed read at or after the accepted observation keeps the submission
  waiting until a positive read confirms its head.

**And the grant says what it bought.** It was the one primary on the page with no visible
result, so a click that worked was indistinguishable from a click that failed. The header now
carries **Repair budget raised. Round N is now the last this run can reach.** for as long as
that is still the last thing that happened - stated as a round rather than as a budget so it
agrees with the eyebrow above it, which counts the first submission - derived from the run's own event ledger and the current round rather than held in
component state - so a lost HTTP response, a replay under the retained request id, and a grant
applied from another tab all produce it, and it clears itself the moment the round it bought
actually starts. The same sentence is announced to a screen reader once, politely. Beside the primary sit at most
**Copy feedback** and **Open PR**, and **Open PR** appears only when there is an adopted pull
request to open. The contextual adoption still waits for the ordinary daemon evaluator to
revalidate an open exact head from the Inspector ledger and create the immutable
Inspector-only submission. It never completes directly from the browser's current view.

**A finished run can be run again.** A `completed`, `cancelled` or `failed` run used to be the
end of the road - every control left on it copied, downloaded or navigated, and nothing anywhere
offered to review that session again. Its primary is now **Run this review again**, or **Preview
this review again** on a bound preview: it reads the session's current diff and transcript, runs
the version that session is bound to against that fresh evidence, and takes you to the new run.
The finished one stays in history. Where the binding has since been paused, orphaned or archived
there is no run to start, so the header says which of those it is and what would start another.

Actions that cannot be taken back confirm in the app rather than in a browser dialog.
**Cancel run**, the resubmission against unchanged evidence, running a finished review again,
and the delivery's **Mark delivered** ask once; **Restart full workflow** and **Discard and send
new round** require the exact phrase the daemon also demands, typed into the confirm. Running a
review again asks because it spends model tokens and creates a run, not because it destroys
anything, so it takes one click to confirm rather than a typed phrase.

With no runs at all the tab offers **Bind to a session…**, the same dialog the builder's
right rail opens.

### One review per repository

A conversation owns one active binding **per repository**, and a run is always about exactly
one of them. For nearly every session that is the arithmetic it always was: one repository,
one binding, one run, and nothing below this paragraph applies.

A [multi-repo task](dispatch-and-backlog.md#attaching-more-than-one-repository) is where it
matters. Its session works in several checkouts, and when its work reaches a workflow -
Foreman's completion boundary, **Ship it**, or a submit on the conversation's own binding -
Mission Control starts one review per repository the task **changed**, concurrently. A
repository the task never touched gets no run and never shows one. If nothing looks changed
anywhere, the conversation still gets its one review, because a session that finished with no
review at all is the worse outcome.

Each run is an ordinary single-repository review, and every rule on this page applies to it
unchanged:

- Its evidence - the diff, the working tree, the repository standards - is read from **its
  own** worktree. The goal and transcript come from the shared conversation. Each submission
  selects eligible input-review answers using its own run's freeze boundary and includes
  decisions recorded directly on that run.
- Its GitHub Inspector gate pins **its own** repository's pull request. A review of one repository
  never pins or vetoes a sibling's, which is what keeps the two pull requests merging
  independently.
- Its repair budget is its own. A finding in one repository restarts that repository's graph
  and spends one of that run's rounds; the sibling's rounds are untouched.
- Its checks run in its own checkout.
- Every packet it types **names its repository**, so a session receiving two of them in one
  pane can tell which work each is about. An instruction to open a pull request is the one
  that most needs it: each run asks for one, in its own repository, and for no other.

Two things are shared, and both are the session itself. The **turn**: all of a conversation's
reviews deliver into one pane, so at most one repair packet or session action is outstanding
at a time and the rest wait in an explicit queued state until the turn frees up - within a
single run, two actions ready at once are still refused rather than serialized. And the
**conversation**: a cleared conversation pauses every one of its bindings together, and a
disappearing session orphans them all.

A submission names its repository by naming its binding. Submitting on the conversation's own
binding fans out to every changed repository; submitting on one repository's binding reviews
that repository alone, and resubmitting a run repairs that run. Nothing is ever guessed.

Tightly coupled repositories can stale each other's evidence - a repair in one that also
touches the other. Each run's own head-mismatch and fresh-observation machinery catches it
and asks for a resubmission, and the per-pull-request merge verdict is the backstop that
keeps anything stale from merging.

When a sibling repository owns the conversation's turn, Runs names the holding repository,
run and condition, such as waiting for evidence readiness. The packet stays prepared until
that run releases the conversation. See the
[per-repository binding contract](agent-guides/change-contracts.md#one-workflow-run-is-one-repository)
for evidence-routing and automatic capture-repair admission rules.

### Runs Mission Control started for itself

Almost every run is one an operator submitted. A run can also be started by Mission Control
on its own behalf, when one of its own features has already selected an exact result and
wants it reviewed. That path is internal - there is no endpoint that starts arbitrary runs on
a caller's say-so, and nothing can aim one at a session you did not choose. The daemon
resolves the published version, the live conversation, and the idempotency key itself.

Such a run is one run. Repeating the request, or restarting the daemon mid-flight, returns
the same binding, the same run, and the same first submission rather than starting a second
review of the same work. A conversation that already has an active binding is reported as a
conflict: yours is never replaced or quietly taken over.

The evidence must be exactly what was selected. Before anything is stored and before a single
provider token is spent, the capture has to observe the expected commit **and** a clean
working tree - matching HEAD with uncommitted changes beside it is not the selected result.
A mismatch blocks visibly and says what it saw; restoring the exact result and asking again
resumes that same submission instead of opening a new round.

That commit is pinned to the run at creation and cannot be changed afterwards. A repeat call
naming a different commit is refused rather than accepted, so one result id always means one
artifact. For the same reason the ordinary **Preview fresh evidence** and discard-and-resend
actions refuse on these runs: they re-read whatever the session holds right now, which is not
what this run is reviewing.

These runs are Preview and Manual only for now. If the pinned workflow version's defaults ask
for Live delivery or Foreman completion, the request is refused rather than quietly downgraded
to Preview - being handed a review that silently never reaches the session would be worse than
being told no.

Run detail names the feature that started a run, matched on that run's own source, so an
ordinary manual run on the same session is never labelled as someone else's. Reset removes the
claim with the rest of the run family.

### Repair resumption

A review that asks for changes is only half a loop. The other half is what happens once the
session has made them - and until version 7 the answer was *nothing*, unless the binding was
Foreman-complete. The repair packet was typed into the pane, the agent fixed the work, and the
run sat in `waiting_for_session` until a human opened the Runs page and clicked resubmit.

**Repair resumption** closes it. It is an immutable part of each published version, `auto` or
`manual`, and it is `auto` for every workflow you create. Versions published before it existed
read as `manual`, so nothing you are already bound to changes behaviour under you.

A run awaiting explicit resubmission after reattachment always stays parked.
For other runs under `auto` the daemon watches its own parked runs. When the bound session has been idle for
the settle window, is not waiting on you, has been handed its packet, and the **repository has
changed or new workflow evidence has been staged**, the run opens the next repair round by
itself - fresh evidence, same graph, the round counter and `Max repair rounds` budget it always
had. Staging a new gitignored screenshot or text artifact therefore re-arms an evidence-only
repair without requiring an evidence commit.

Every newly rendered workflow continuation also tells the agent to finish the repair, register
useful new evidence when eligible, and stop. The daemon owns automatic resumption and the Runs
UI owns manual resubmission, so the agent does not turn resubmission into another permission
question for the human.

Five things it deliberately does not do:

- **It does not ask the model to signal anything.** The instruction that used to end every
  repair packet is gone; the loop is closed by the daemon observing work, not by an agent
  remembering to report it. That is what makes it work for a session with no work queue, a
  harness with no hooks, and an installation with Foreman switched off - none of which could
  ever produce a completion claim.
- **It does not resume on a transcript that merely grew.** Delivering the packet is itself a
  transcript write, so the anchor moves before the agent has done anything. Resumption is
  gated on repository bytes or the staged-evidence generation: a repair that changed neither
  is not a repair, and resubmitting byte-identical input into the same reviewers would spend
  the whole budget proving nothing.
  Use the explicit review action if the transcript itself is the intended repair, such as a
  newly captured manual verification. That action can spend a round on the same checkout.
- **It does not touch a run waiting for a new pushed head.** The `inspector_only` findings
  policy already resumes on its own, when the GitHub Inspector observes a head that is not the failed
  one, and that remains its business.
- **It does not fire under Preview delivery.** Preview stores the repair packet and never
  types it, so the agent has not been told what to fix. Resuming there would spend every round
  in the budget re-reviewing work nobody asked to be changed, without a single packet reaching
  a screen. A Preview run still waits for you, which is what Preview means. Auto-resumption is
  therefore a **Live** behaviour in practice, the same boundary automatic PR preparation sits
  behind.
- **It does not become a silent loop.** A reviewer that rejects the same work two rounds
  running raises a **repeat offender** alert - attention-level, so it breaks through even
  while you're [away](attention-and-alerts.md#away-mode). It is edge-triggered on the streak *growing*, so it
  announces once per round it burns rather than every tick, and a third rejection is still
  news after the second. The daemon computes it, which is the point: a run burning its budget
  unattended is exactly the case where no tab is open to notice.

**Every one of those refusals is now written down, and the run page reads them back.** The
observer's gates were silent: a run under `auto` and `Live` that it declined to resume looked
exactly like a run it had not reached yet, and "waiting on the session" is a promise on a
self-resuming run and an instruction on every other kind. So the observer now names why it held -
`policy_manual`, `binding_inactive`, `session_unavailable`, `session_busy`,
`session_needs_you`, `packet_undelivered`, `repository_unchanged` - and writes it down as a
**transition**: an entry is recorded when the reason differs from the one before it on the
same round, so a sweep every fifteen seconds does not write an entry every fifteen seconds,
and the newest entry is always the reason that holds now. A reason that recurs after another
one is recorded again, deliberately: a session that goes busy and settles again would
otherwise leave "the session is still working" standing over a session that had been idle for
an hour. Run detail carries the latest entry for the round it is actually parked in, and the
header turns it into a sentence: "the repository has not changed since round 2. Reviewing it again would return
the same verdicts, so no round has been spent." A run that will not resume itself gets the
clause that matters most - *this review does not resume on its own, so the next round is yours
to start.*

**A resumption that fails says why, once.** When the sweep's attempt to resume a parked run
throws, or its attempt to resume an evidence-readiness handoff does, the run's Timeline records
a `resumption_failed` (or `evidence_readiness_resumption_failed`) entry with the error's
classified code and its message, bounded to one line. An identical failure on the same round
(the same code and the same original message, compared before the message is shortened or folded
onto one line for storage) records nothing new. A different reason is recorded when it becomes
the current one, for the first eight failures in a row. After that, a changed reason is recorded
once it repeats, through the 32nd failure in a row, and otherwise only at the 16th, 32nd, 64th
failure and so on. So a failure whose message changes on every attempt (a timestamp, a PID, a temp
path), or whose reasons change in pairs, adds a bounded number of entries rather than one per
sweep, even on the evidence-readiness branch, which never blocks.

What happens next depends on which attempt failed. For a **parked run** (`waiting_for_session`),
the sweep keeps retrying, so a transient failure clears by itself, but not indefinitely. It
blocks the run after eight consecutive *identical* failures (about two minutes at the 15-second
sweep), or after 32 consecutive failures of *any* reason (about eight minutes), so a persistent
failure whose message varies (a timestamp, a PID, a temp path) is caught too. Both counts are
kept on the run row, so a recorded count survives a daemon restart; an attempt the restart
interrupted, whose outcome is unknown, starts the count over instead. Both reset when an attempt
stops failing; the identical count also restarts when the reason changes. A failure from an
attempt whose round was superseded while it ran is not counted, and the block is written only
while the run is still in the parked phase that attempt saw, so a reattachment that lands
meanwhile stays in place. The block puts the run in `resumption_failed`, carrying the latest
reason, and records a `resumption_blocked` entry naming the rule that fired (`identical` or
`consecutive`). The runs rail reads **automatic resumption failed**, and the next round is the
operator's to start from the run page, exactly as it would have been from the parked state. Any
GitHub Inspector gate the parked run held is kept. An **evidence-readiness** failure is never
blocked by either count: the run is already in a state its readiness handoff owns, so it stays
eligible for automatic retry without a count-based block, with the reason on the Timeline and
the repeats summarized in the log. A pass on which the daemon cannot mark the previous count
pending logs `resumption_attempt_unarmed` and skips that run until the next pass.

The daemon log line carries the classified code in `error` and the message in a
quoted `message` field, bounded to 200 characters. It logs the first failure with `attempt=1` and
then only at each power of two of consecutive failures (`attempt=2`, `4`, `8` and so on), whatever
the reason, so hundreds of failures read as a handful of lines.

**A parked round that nothing has moved sends exactly one reminder.** Under `Live` delivery,
45 minutes after the repair packet was delivered with the repository still untouched, the
daemon re-delivers the packet as a `parked_repair_reminder`, once per parked round. It is not
the unchanged-evidence nudge, which answers a claim the agent made; this one answers silence,
so it says how long the round has been open and repeats what was asked without accusing anyone
of anything.

It is also the one packet the daemon is willing to drop. A repair packet has to reach the
session or the round cannot proceed, so it is delivered and any refusal is recorded; a
reminder that arrives one second after the agent finally picked up its turn is pure
interruption, and one that arrives after the repair landed is simply untrue. So every
condition the observer checked is asked again immediately before the reminder is written -
after the repository read, which is the only point at which any of them can have changed -
and any of them failing means no reminder row, no packet, and the next sweep starting over
from nothing.

`Max repair rounds` is the budget, and exhausting it blocks the run exactly as it always did.
It sets what a *new* run starts with; a run already stuck takes more rounds from **Grant 2
more rounds** on its own page, which is the only control that reaches a live run's budget.

Automatic **pull request** preparation is the same idea one stage later, and it is Live-only
for a reason that is not a preference: preparing a PR means typing into the session, and
Preview is defined as performing no keystroke injection at all. A Preview binding that reaches
the missing-PR gate records why it deferred rather than appearing to do nothing.

### Blocked runs are recoverable, not terminal

A check runs in a **pooled worktree**, and a check that times out is terminated by process
group. When that group cannot be proven gone, the worktree cannot be handed back, and the run
blocks rather than reporting a result it cannot account for - something may still be writing
into the tree the verdict came from. The run reads **Blocked**, phase `check_cleanup_unresolved`.
The same phase covers a failed hand-back after the check process has exited. If
`git ls-remote --symref origin HEAD` exceeds its 30-second deadline while refreshing the pool's
default branch, the attempt reports a network probe timeout.

The pool's reclamation pass checks for remaining processes when their exit is uncertain and
retries failed hand-backs with backoff.

A one-attempt Git check worktree is removed by Mission Control itself, not by
`git worktree remove`. Git removes by path. A Git removal killed part-way, after it deleted the
tree's `.git` file, could never be finished by Git again, and whatever came to stand at the path
would be what Git removed. The lease records the tree's identity when it is created: its device, inode and birth time, so a
directory deleted and recreated with a reused inode number is never mistaken for it.
The lease also records the tree's registration, by name and identity. Every hand-back requires
that the directory at the path still has its identity. The registration at the recorded name must
be the one Git made, unlocked and still naming the tree back. A registration put in its place, even
a copy that names the same tree, is left whole and the run asks a person to move it out. The next
pass then deletes the tree, still identified by its recorded identity, without a registration. A
tree whose registration is gone, for example after `git worktree prune`, is likewise finished, not
left on disk. So is a recorded registration that an interrupted pass emptied to its name after its
tree was gone, even though Git no longer lists it. The recorded registration is found by its
identity even if it was moved to another name within the worktrees directory, before or during a
pass, and is removed after the same checks. A pass reports it removed only once no directory with
that identity remains, whether it emptied the registration itself or an earlier pass did. The
lease settles only once Git itself no longer lists the path. A registration the check did not
make that still names the path is left intact, and the run asks a person to move it out. A
locked registration stays locked, including the registration of an intact pre-upgrade tree,
which is not handed to Git while locked. The run names it, alongside any other step still
outstanding, and ends with the `git worktree unlock` command that lifts the lock. The paths are
quoted and the command sits on its own last line, in the run header too, so the line can be pasted as shown. Searching for a registration by identity never opens unrelated registrations,
so one this user cannot read does not hold up a hand-back. A registration whose whole check worktree directory is gone is still removed. An unrelated, malformed registration elsewhere in the repository
cannot hold it up, on the first pass or on a retry after an interrupted one. It
deletes the contents of the tree and of that one registration through the directories it opened
and checked, without following a symlink. It then removes each name only if it is empty, the
way `git worktree prune` drops a stale entry. A replacement put at either path is left whole,
on every later pass and after a restart, even one whose `.git` names the same registration. No
other worktree registration in the repository changes, and a pass interrupted part-way is
finished by the next.

A lease recorded before Mission Control kept tree identities has no record of the directory, so
its registration is found by reading all of them. Every registration must be readable and exactly
one, unlocked, must name the path. The registration found that way is recorded on the lease
before anything is removed. That directory, and never another put at its name, is the one a
later pass removes. A copy put in its place is left whole on every pass, and the run asks a
person to move it out. When the unverified leftover still stands as well, the run gives both
steps. Once one is done, it shows only the step that remains, until the lease settles. Its intact tree is still handed to `git worktree remove`, with
a 60-second limit. Only the directory a pass saw at the path before its first Git read takes that
route. One that replaced it during the pass is kept, and a person is asked. Git records only
the files it checked out, not the directory around them, so a leftover whose `.git` is gone is
finished only when it is empty or already gone. If its path was empty when a pass began, a
directory that appears there during the pass is never handed to Git; it is kept and a person is
asked. While the path stays empty, its registration is still finished. This holds even when Git
no longer lists it,
for example because its registration was pruned before any retry: a non-empty one then asks a
person rather than being forgotten. An empty leftover is removed only while it is
still empty. A non-empty leftover is never deleted. Once a person has been asked about it, it is
never handed to Git either, even if a `.git` naming its registration appears in it. Until it is
gone it is removed only while it is empty. That request stays in force through every other
refusal until the lease settles. Separately from any request, the lease records a guard that bars
Git's removal as soon as a pass sees the path without its `.git`, empty or not, or with nothing
there, before the pass's first Git read. A guard alone asks nobody anything: a person is asked
only once a pass finds something they can act on. An empty leftover still
settles in that pass, removed only while it is empty. It holds even if the pass then cannot read the
repository or its registrations, or the daemon stops partway through. The refusal says whether it holds, at that
moment, files Git checked out for the attempt. Listing Git's index for that comparison stays
within a small budget and happens once per index. On a checkout too large for the budget, the
refusal gives the same instruction without it.

When a cleanup cannot finish on its own like this, the blocked run stops reading **No action
needed**. It reads **Worktree cleanup needs you**, followed by what to do: delete the directory if
it is the check's leftover, or move it out of the way. The next reclamation pass then settles the
lease, and the run retries the check in the same round. Once the lease is accounted for, the next workflow
sweep schedules the retry against the same evidence and round, and the timeline records
**Check cleanup resolved**. A CodeRabbit attempt withheld for worktree cleanup reports the
hand-back diagnostic and returns its execution allowance before the retry. A node that
had already spent every infrastructure attempt moves to `infrastructure_error` instead, which
is the phase **Retry provider call** belongs to.

Blocked is also no longer a dead end in the header. A resubmission is offered for a blocked
run, not only a parked one, because the daemon has always accepted one for both - so a run
blocked on a fault that has since cleared, `check_cleanup_unresolved` once its pooled worktree
came back, is recoverable from the page rather than reading as terminal. A resubmission of a
run blocked at `check_cleanup_unresolved` is not refused when the repository is unchanged: its
checks were withheld, not failed, so it reviews the same repository again in a new round.
It is refused while that check's worktree lease is still live, because a new round would lease
a second tree beside the first: the refusal says the cleanup is still pending, or repeats what
**Worktree cleanup needs you** asks for, and opens no round.

With **Lease-owned slot state** on, a check that ran in a native pool slot, whose run was
proved and that reached a verdict never reaches `check_cleanup_unresolved`: it reports its
command's own result, and a failed hand-back shows as a note on its check row. A check that is
retried instead, such as a CodeRabbit review left incomplete by a recoverable connection error,
can still wait at `check_cleanup_unresolved` until reclamation returns its worktree. See
[proved check results](worktrees-and-checks.md#proved-check-results).

**`blocked` is deliberately not a terminal status**, and the reason is written down beside
`WORKFLOW_RUN_TERMINAL_STATUSES` in `src/shared/workflow.ts` because it looks like an
oversight from both directions. A blocked run has stopped, so adding it to the terminal set
would in one line release the Shipping veto its GitHub Inspector gate holds - and that is exactly
why it is not there. A gate that ran out of repair rounds did **not** pass; releasing its veto
would turn "the reviewer gave up with findings open" into "the reviewer approved it", which is
the bypass the veto exists to prevent. Blocked also is not reliably an ending: a reattach
revives one, and a grant revives another.

So the veto stays, and what changed is that it stops lying about itself. A gate still working
reports `workflow-gate-pending` - "an active workflow still owns the GitHub Inspector final gate",
and waiting is correct. A gate that spent its budget reports **`workflow-gate-spent`**, which
says the stop is permanent and names the way out, because no further push can clear it: the
gate re-tests the budget on every new head, so the operator cannot push their way out. The two
controls that do clear it are **Grant 2 more rounds** and **Cancel run** - carry on, or let
the pull request go. Retiring is the destructive one, so both places that offer it - run
detail's `Cancel run` and the Review drawer's `Dismiss` - now name the pull request they
unblock: *"It also lifts the merge block this run holds on #486, which no longer waits on a
review that has stopped."*

That clause is earned rather than assumed, and the run page's no-move paragraph earns it the
same way. `round_limit` is the generic round-exhaustion phase that every workflow type
reaches, and a version whose completion policy is not `inspector` never pins a pull request at
all - so all three surfaces read one derivation, which answers "which pull request, if any"
rather than assuming there is one. A run holding no gate is told plainly that cancelling
clears the run and keeps its history, and nothing more.

A blocked run also keeps its session, with one exception. Foreman's
[PR follow-through](work-queues.md#keeping-a-pr-on-track) stops waiting on a run that spent its
repair budget or stopped on `unchanged_evidence_exhausted` or `session_disappeared`, because
only the operator or the session can restart it and it delivers nothing until then. Unresolved
GitHub Inspector findings and failing CI reach the session again, while the run keeps
its Shipping veto and CodeRabbit follow-up keeps waiting for it. The list is
`WORKFLOW_FOLLOWUP_RELEASE_PHASES` in `src/shared/workflow.ts`, and it is an allowlist: every
other blocked phase, including one added later, keeps holding the follow-through.

### Workflow attention (preview)

Turn on **Workflow attention** in **Settings > Feature flags** to count runs that need a
person on the Line, in its Review drawer and in headless Needs you. A live hard block, a failed
run or a wait that requires an answer counts immediately. A manual resubmission counts once the
session stops working. A run loses that count when its session exits, changes conversation or
loses the active binding. The Line
lists blocked runs without a verdict under **stalled**. A failed run leaves Review when its
session goes away.

Other open runs count under **Needs you** once they have waited longer than 30 minutes by
default (upgrading a saved 15-minute prior default once while keeping any other chosen value).
Work by the session resets the clock, and an active declared wait (`report_awaiting` before its
`expectedBy` deadline) holds off workflow stalls and deferred resubmission or recovery reminders
until the deadline passes, at which point the stall clock applies. The daemon counts from the
latest of the
run update, session activity and scheduled wake, including Local Inspector retries, Inspector
backoff and mapping retries. A run under review is not stalled while the daemon is running or
has queued one of its steps, however long the round takes. If no step is live, the count
restarts from the last step to start, finish or come due for a retry. A step that stays live
past its own time limit counts once the same interval has passed again, and its cause reads
**a step has been past its time limit**. A command's limit starts when the command launches,
not while it waits for capacity or dependency setup. Pending automatic preparation repairs stay quiet. Interrupted
capture, legacy readiness and automatic check cleanup get one stall interval without progress
to recover. A cleanup that explicitly requests help counts immediately.

The daemon publishes `WorkflowRunSummary.attention` with the kind of need, a stable stop key,
a start time and a cause, or null when nothing is owed. It checks runs on publication, session
changes and the 15-second maintenance sweep. The verdict stays in memory. With the preview off
or on an older daemon, the field is absent and `workflowRunWaitsOnOperator` uses the original
rule. It counts blocks, operator action waits and repair rounds that cannot resume themselves.
The original Line split puts every block under **stalled**.

With this preview on, `get_workflow_run` returns `attentionMoves` for a run needing a person
when the caller can act. The list follows the stop key. Blocked runs keep the recovery choices
in order, including dashboard evidence capture and grants. Other moves include skipping a
judge, resolving delivery, recovering evidence, opening settings, continuing a session,
requesting a push, preparing a PR, rechecking Inspector, retrying or overriding readiness
and running a failed review again. Only `session` moves carry requests for
`trigger_workflow_action`. The Runs timeline records each accepted recovery move, who ran it
and where. Replaying the same accepted request adds no second move.

**Cancel and open PR** detaches only this repository's binding. A failed run keeps its
outcome and offers **Tell it to open a PR** instead. Use
`POST /api/workflow-runs/:id/cancel-and-publish` with a unique `requestId`. The label uses
`summary.publishable`, refreshed on the maintenance sweep with a 60-second cache. The server
checks the worktree and local Git refs again on every new request. It queues the PR stage
packet with the session's own PR skill only when it finds dirty work or unpushed commits and
the conversation can receive messages. When there is no work or the session cannot take
messages, the action reads **Cancel run** for an active run or **Detach workflow** for a
failed run. Both detach the binding. The existing `cancel` action keeps its binding.

The response reports `outcome`, `published` and `reason`. Published means the outbox accepted
the packet, not that GitHub has a PR. A pending handoff survives restart and retries every
15 seconds independently of the archived binding. A missing or changed conversation abandons
delivery immediately. After 20 unsuccessful attempts including the initial submission, the
outcome becomes `abandoned` with reason `retry_exhausted`. Run history records each attempt
and a scrubbed diagnostic when submission throws. Reuse the request ID to read the current outcome.
With the preview off, both entry points refuse the new action with HTTP 409
`feature_disabled` and recovery moves add no attribution events.

### Recovery from a session

With `workflow-inbox-cards` enabled, the Inbox card asks the operator. The recovery note
tells the session to carry on or wait, and `recoveryChoices.ask` is null. Enabling the preview
withdraws open marked message questions across sessions. Call-mode questions remain with
their calls. Late marked questions receive `409 recovery_offer_stale`.

The following describes recovery with the Inbox preview off.

With **Workflow recovery from sessions** (`workflow-session-recovery`) on, a run that stops and
offers at least one recovery move is handled where its session is, not only in the dashboard. The
flag is on by default; switch it off under **Settings > Feature flags > Advanced**. With it off no
note is sent and `get_workflow_run` omits `recoveryChoices`. A run that is published again after its stop
was announced, or while no session outbox exists, is not read again for the note, so a sweep over
a blocked run never opens its submission payloads for nothing.

1. **The note.** When a run owned by a live session becomes blocked, including a spent repair
   budget, the daemon queues one hidden note to that session. It names the run and says where the
   choices are; it carries no move to run. The same run, phase and round is announced once, and
   that record is stored (`workflow_recovery_notes`), so re-evaluating the run or restarting the
   daemon sends nothing more. A note that could not be queued is retried at the next evaluation.
2. **The choices.** `get_workflow_run` then returns `recoveryChoices`. It uses the same recovery
   moves the Runs page draws from (`src/shared/workflow-recovery-moves.ts`: `runNextMove`,
   `captureAlternativeMove`, `spentInspectorGateCondition`). The session's fresh resubmit
   label and confirmation tell the operator that the action starts a repair round without
   image uploads. A spent Inspector-only gate whose current head is open,
   exactly reviewed, live and has no open findings reads **Adopt clean Inspector head**; any
   dirty, stale, closed, mismatched, non-live or unavailable evidence reads the ordinary grant.
   A choice with `mode: "session"` carries the exact `request` for `trigger_workflow_action`, with
   a stable `requestId`, so repeating it after a lost response answers with the move that already
   ran. A fresh resubmit can run through MCP with its supplied `resubmitUnchanged` and
   `expectedSubmissionId` parameters. The dashboard lets the operator attach optional images
   before resubmitting. The MCP request can omit image uploads and still capture a new snapshot.
   A choice with `mode: "dashboard-only"`, such as skipping a judge from the run page, carries a
   `reason` and no request.
   When a session can take a move, `ask` includes every runnable choice plus **Leave blocked**.
   When every move needs the dashboard, `ask` is null. The session gives directions to the
   run and its named controls once, without filing a question. Pending automatic evidence
   repair or mapping recovery suppresses both the note and the offer. Obsolete marked questions
   are refused or withdrawn. The choices stay in the "too large" fallback of `get_workflow_run`.
3. **The question.** With a non-null `ask`, the session asks the operator through `request_input` and runs a move only
   when the operator picked it. Reading or running a move on another session's run needs **Control
   other sessions**, as before.
4. **First answer wins.** The question carries a marker for what was on offer. When the operator
   acts in the dashboard first, the run changes, and the daemon withdraws the session's
   message-mode question; a question that waits inside a call cannot be withdrawn and is left to
   its call. When the session answers first, the dashboard receives the same run update it
   always does. A stale second action is refused by the existing state checks, and the agent
   reports "already handled" and stops.

An offer has an identity: the run, phase, round, the moves and, for a spent Inspector gate, the
head the verdict was read on. A question carries it and is refused at registration (409
`recovery_offer_stale`, nothing shown to the operator) if the run has overtaken it, and a recovery
request made under an older verdict, such as "Adopt clean Inspector head" after a push, is refused
the same way before it can raise the budget. Only a caller who may run the move (the owner, or a
session with **Control other sessions**) is given `recoveryChoices`; a read-only grant sees the run
without them.

The session never invents a move: it can only run the request a choice carries. What each move
does server-side and the set of moves are unchanged.

**Repair round grants are the operator's (`headless-mode`).** With `headless-mode` on, the daemon
refuses `grant-rounds` from `trigger_workflow_action` unless the operator chose that grant, whether
the session owns the run or controls it through **Control other sessions**. The refusal (403,
`grant_operator_only`) changes no budget and tells the agent to ask with `recoveryChoices.ask` or
leave the run blocked for the operator's inbox. The grant runs only when an answered recovery
question, answered by the operator and not by another session, picked the grant's label, the
card is the daemon's own wording of the offer the run makes now (`recoveryChoices.ask` as
`request_input` builds it, word for word, so an agent cannot word a card that shows the operator
a different run or count), and the request is exactly the one the choice carries, count included. An
answer to an earlier stop, or a different `rounds`, is refused; a retry of a grant the run already
recorded still replays. This needs the recovery preview above, since without it no question names
an offer. The dashboard, the inbox pane and confirmed chat grant as before, and every other action
a session may run is unchanged. With `headless-mode` off, a session's grant behaves as it always
did.

### Workflow Inbox stage ledger preview

Enable **Workflow Inbox stage ledger** (`workflow-inbox-stage-ledger`) with **Workflow attention**
to see the selected stop's stage and member progress. One bar shows every stage and marks the
current one. Members that failed are listed in full; the rest fold into counts, such as
**4 passed**, that expand to each member. The ledger reads the pinned graph and
current submission. After the run reaches its GitHub Inspector final gate, the card shows that
gate below the authored stages. A pull request awaiting Inspector adoption is shown separately
from a missing pull request. The ledger distinguishes a judge's requested changes, an exited command, and an
execution error. Expand **Failure evidence** for the bounded, redacted excerpt and retained
output availability. If bytes were dropped from the beginning of command output, the ledger
uses a readable retained stream from its start to preserve redaction context. When that stream
is unavailable, the command tail is withheld. **Open run** opens the attempt history. Carried
passes name their source round, and a missing graph leaves the recorded phase and known attempts visible.

**Start next round** spends one repair round with the currently enabled stages. The card shows
existing exclusions and keeps the evidence composer available for an explicit fresh packet.
Command+Enter or Control+Enter invokes the same move when available, with the selected stop and
revision rechecked by the daemon.

In Library, **Optional after execution error** marks a Command or Persona
as optional for recovery. Publishing freezes that choice on the workflow version. When the
current attempt records an eligible command timeout or judge provider error, the Inbox offers **Skip … and
rerun** beside the card's other actions, and says above them what the skip costs. One click reserves the disclosed round, grants it if needed, and applies
the exclusion to this run's repository for its remaining rounds. Required members, failing
assertions and adverse judge verdicts still need repair. Administrative node controls in Runs
can re-enable a member for future attempts.

If the checkout or evidence changes after acceptance and before the rerun starts, the reserved
rerun fails and Mission Control automatically re-enables the member. Start a fresh review with
the updated evidence.

Runs shows the accepted rerun, the members omitted from the result and the counts for the
reviewed round. While a scoped exception leaves a member omitted, successful completion and
activation of the Pull Request action require at least one earned or carried review result.
A skipped member's routing result earns no proof. Without earned or carried review proof, the
run stays blocked. Re-enable a member and start a new round to restore review coverage.
Publication still follows the workflow's completion policy. Turning off the preview hides new
scoped offers while accepted reruns remain recorded. Reduced-coverage disclosure stays on with
the preview off for scoped exceptions, members disabled in Runs and judges skipped at the
repair limit. Run history, the headless Inbox, and Persona and Pull Request handoffs disclose
these omissions so the next reviewer can see what the round actually verified.

With **Headless mode** also enabled, the Inbox includes the same ledger for the caller's
repository. It names the failed member, gives its recorded reason and progress, and shows the
next round, grant, repository, omitted members and lifetime before the operator chooses a fix.
Artifact references use the session's retained-output access rules. Older clients can read the
diagnosis and see why a scoped fix needs a client update. The session's `get_workflow_run` tool
includes the redacted ledger and describes scoped moves as operator actions. Use the Inbox or the
[conversation tool](headless-mode.md#fixing-a-blocked-run-from-the-conversation) to choose one.

#### Rolling back the stage ledger preview

Turn off **Workflow Inbox stage ledger** to stop new scoped offers. Keep the upgraded daemon
running while accepted reservations settle. In **Runs**, inspect the receipt and reduced
coverage for each affected run. For open runs where full coverage should resume, re-enable the
member in the run's node controls and start a fresh round. This lifts the exception for future
attempts. Earlier attempts keep their omitted-member history. A request replay can return its
receipt or resume its existing reservation without adding another grant or submission.

Database schema 183 introduces typed failure evidence and scoped exception receipts. A daemon
that supports only an older schema refuses to open that database. For a binary rollback below
schema 183, first drain affected runs or lift their exceptions and finish any pending reruns.
Use the verified pre-upgrade backup for the older daemon. Restoring it rolls state back to the
backup time, so keep the upgraded database and its receipts separately. See
[Database and migrations](database-and-migrations.md).

### Recovery from a headless client

With `headless-mode` and `workflow-inbox-cards` on, Needs you reads the same attention
verdict and `workflowAttentionMoves` as the workflow card. Each run has its own stop, including
owed waits, stalls and failures. A registered home session can run an offered fix through
`POST /dispatch/workflow-fixes`. The daemon checks the repository and current offer, then
invokes the corresponding dashboard route. This includes delivery and readiness moves and Cancel and open PR. The legacy offer includes
Skip judge while the stage ledger preview is off. The pane lists Settings links and moves that need the dashboard's
evidence composer with an explanation. See [Running a workflow fix](headless-mode.md#running-a-workflow-fix)
for the inputs and refusals.

The route records a successful new move once as `recovery_move` with actor `operator` and
surface `headless`. With `workflow-inbox-cards` off the pane keeps the blocked-run offer from
`recoveryChoicesFor` and writes `headless_fix_run`. Existing history and replay work across
flag changes. The [conversation tool](headless-mode.md#fixing-a-blocked-run-from-the-conversation)
still requires the operator's own typed approval.

### One run, one lifecycle state

A run says where it is in three stored columns - its status, its phase, and a free-form detail
blob - and those three vary independently. `src/shared/workflow-lifecycle.ts` is the single
place that reads them as one state, so the daemon's store, its engine, its GitHub Inspector
gate and the dashboard cannot disagree about whether a run is waiting, resumable, or finished.

Two of those columns carry things that are genuinely separate. The **detail** belongs to the
current phase: the budget a spent run recorded, the node a withheld check retry names, the
reason a cancelled run was given. The **GitHub Inspector gate** is sticky - the pull request a
run is gated on, when it entered, and what the last review found - and it outlives whichever
phase the run happens to be in. They used to share the column with no rule about which one
won, so a writer holding both wrote one and destroyed the other. The most visible case: a run
parked in `pr_handoff` that spent its last repair round lost the pull request it was gated on,
permanently, because the block wrote the budget over it. That is fixed - the gate now rides
through the block, the refusal, and the uncertain delivery alongside whatever the phase wanted
to record - and a **Grant 2 more rounds** on such a run puts it back where it was.

A run in a state this build does not recognise stays fully readable and is never acted on.
That covers both halves of "unrecognised", because either one alone is not enough: a detail
whose shape is undeclared, and a PHASE this build has never heard of - one written by a newer
daemon, or a reason code nothing here maps. An unknown phase is not made safe by having no
detail attached, because the machinery that drives a run forward keys on the phase rather than
on the payload. So such a run reports its status, its phase, the pull request it was gated on
and whatever it stored, and no resume path will touch it. The phase column itself stays free
text, so a reason code nothing has a label for still prints as readable words.

Nothing advances a run in a state this build does not recognise. The GitHub Inspector gate
stops at its entry rather than at each of the branches inside, because a per-branch fallback
is exactly how such a run got advanced before: the fresh-observation path substituted a known
phase for the unknown one and wrote it back, overwriting the only record of what the older
daemon had been doing.

Combinations no reader could recover from are refused before they are stored rather than
found later. Every phase declares which statuses it may be stored under, so a finished run
cannot be parked on a delivery refusal and a blocked run cannot claim to be mid-review; and
every phase declares what its detail may record, so a phase cannot be stored carrying facts it
has no business knowing - a delivery refusal naming a check node, or a capture failure naming
a packet. A run cannot be parked in a status only the GitHub Inspector poller un-parks
without the gate that poller reads; a spent-budget block must record either the budget or the
gate, or no grant could revive it. Those rules bind the phases this build declares; a phase it
has never heard of is stored as written, whatever it is called, because a legacy run that
cannot be stored is a legacy run that cannot be diagnosed.

The phases the gate parks in are a closed list, and that closes a real stall: the gate used to
build its entry phase by pasting the wait reason onto `inspector_`, which for one reason
produced `inspector_inspector_disabled` - a phase neither the gate's own re-evaluation nor
**Recheck** recognises. A run that reached the gate while GitHub Inspector was switched off
stopped there for good, and turning GitHub Inspector back on did not revive it. Upgrading moves
those runs to `inspector_disabled`, where both routes find them again.

### Live repair delivery and Foreman completion

With [Live review for ensemble winners](ensembles.md#the-workflow-handoff) (on by default), confirming a winner
starts the pinned workflow on that session. Ensemble supplies the first clean commit. Subsequent
Live repair submissions use the current checkout and the workflow's normal trigger. Foreman
Complete advances the existing run after repairs. The original commit stays in round one's history.

Live workflow delivery is **on by default, and authorised nowhere**. Those are two halves of
one gate, and only the second one is consent: the switch says *this machine may type repair
packets into panes*, and the **Workflows** grant says *in these repositories*. The grant
ships empty, so a fresh install delivers nothing until you name a repository. Open
**Settings → Trust** (`#/settings/trust`), add a canonical repository root, and click its
**Workflows act** cell. **Settings → Workflows** (`#/settings/workflows`) holds the switch and
reports how many repositories hold the grant, with a link into the matrix.

It is that way round because two gates that both default closed means the second one never
gets read. With Live off by default the loop below was dead on arrival for everyone - the
packet was prepared, never sent, and the run parked forever - while the allowlist was already
carrying the consent the switch looked like it was carrying. A run that has nowhere to deliver
says so: the refusal is `live_not_authorized` on the run, not silence.

A Live binding can be saved only while its current session is in a granted checkout. Revoking
consent keeps the binding choice visible but refuses the next delivery; it is never silently
changed to Preview. The Workflows panel holds the second, independent switch for
[Command nodes](#command-nodes), which shares that one grant and is still
**off** by default, because it grants something different in kind: running branch-authored code
on your disk, rather than typing text a human can read before it acts. One cell in Trust,
two capabilities, each still armed by its own switch - which is why the cell's tooltip names
both, and why revoking it stops delivery and checks together.

When a Persona failure returns to Session, the daemon renders one bounded deterministic repair
packet in published graph order. The packet preserves the original raw goal, identifies the
immutable workflow version and evidence fingerprint, and includes only failed Persona findings.
Its non-truncatable suffix carries Mission Control's scoped execution authorization, including
the no-resubmission instruction. The same runtime policy wraps SessionAction prompts before the
immutable authored Markdown, which remains byte-identical and last. Prepared delivery rows keep
their stored payload; only newly rendered packets receive the policy.
Preview stores the exact packet and hash without touching the terminal. Live records
**Prepared**, claims **Sending**, and uses the same pane-locked prompt injection as dispatch and
the work queue. Confirmed delivery is credited to `workflow` in the transcript. A positive
pre-write refusal can be retried explicitly; a lost or possibly-landed write becomes
**Delivery uncertain** and is never sent again automatically. Inspect the pane, then either
mark it delivered or type the required confirmation to discard it and create a new repair
round.

A write that the daemon's own shutdown cuts off is neither. From the moment the daemon starts
to stop, no packet begins a write, including one whose claim came just before the stop. A send
already in flight that the stopping driver then turns away goes back to **Prepared**, with a
`delivery_interrupted` event, instead of being recorded as refused. A refusal the pane or a
delivery guard makes during shutdown is still a refusal. A Deliveries retry asked for while the
daemon is stopping is refused before anything is recorded, so the same request works after the
restart. The next daemon's startup recovery offers that prepared packet once,
through the same consent gates, so a run interrupted mid-delivery resumes without operator
action. A write that may have landed before the process exited still becomes **Delivery
uncertain** and waits for you.

After a Pull Request action reaches End, each prompted completion checks the latest run
on that repository's binding. If the completed publication still matches, Foreman attaches
the claim to it without capturing evidence, running reviewers or repeating the PR action.
This includes read-only turns prompted by a resident, repeated reports, skipped generations
and daemon restarts, with or without Inspector. Each claim consumes its own generation once.
Some earlier releases counted the workflow's own instructions or a compaction summary as
human decisions. For this comparison only, the daemon discounts an old entry when the current
transcript read identifies the same automated turn by message ID and decision text. Missing
proof leaves the entry in the comparison. The original intent, fingerprint and criteria stay
intact.
The daemon checks the full commit ID before probing the checkout and again at the claim.
A different commit, even with the same tree, changed content or unverifiable proof earns a
fresh review. **Run again** explicitly starts a separate review.

CI tracking has a separate window on the primary checkout. When the confirmed Pull Request
action includes CI follow-through, a fresh pending observation from Inspector can extend
that window by one consecutive generation. Each extension requires the action's own prompt,
the adopted branch and the exact reviewed head. A stale, missing or finished check cannot
extend the window. Ending CI tracking alone does not invalidate the review.

The current ask and human decisions must still match the run's frozen intent. Steering
never changes acceptance criteria, so a message such as "I bypassed what was blocking you",
typed while the run is in flight or after it publishes, does not make unchanged accepted content
earn a second review. The objective version must still match, and every later revision must be in
the durable steering log. An amendment, a replacement, or an unclear instruction that paused
wrap-up has no steering row, so it breaks that run and starts a fresh review, even when steering
follows it. An unclear instruction judged while a newer one was already waiting is
[kept as steering](sessions.md#goal), and counts like any other steering. A pruned note proves
nothing either.

Without an Inspector head, the published head comes from the completed Pull Request action.
A final action keeps the first verified publication even when the branch moves before the session settles.
For older reviews without scoped read-back, the action records the head available in the adoption ledger, which can
still be missing or refer to the previous push when Foreman claims the author's next idle. Before
such a claim, the daemon requires the checkout to still be at the exact commit the publication's
continuation captured. A commit made after the action, even with the same tree, keeps its fresh
review. The daemon then reads the ledger row for that same pull request. An observation
qualifies only when it names that commit, belongs to the same session, repository and branch, is
open, and was observed no earlier than the action's own reading. A matching commit alone is not
enough. When the row has no qualifying observation, the daemon asks GitHub once, bounded to ten
seconds, and concurrent claims share that one read. The ordinary comparison still
requires the checkout to sit at that head with the accepted content. When the claim is written,
the daemon reads the row again and applies every one of those conditions. Its observation must
also be no earlier than the one the readback used: a poll stamps the row with its sweep's start
time and replaces the whole observation, so a delayed poll, or a cleared time, can no longer prove
the commit, while a newer poll of the same head can. The claim receipt records the readback it
used. A failed, timed out, closed, merged, foreign or
different-head readback leaves the head unproven, and the claim starts a fresh review as before.

**Foreman complete** lets an active binding claim Foreman's existing queue-drain or prompted
completion proof. Foreman still runs as a separate HTTP-only worker and never reads workflow
SQLite. The daemon creates or resumes the durable workflow and retires the matching Foreman
once-only guard in one transaction. A prompted claim carries the expected logical conversation
key and completed work-cycle generation alongside the reconciled human intent and the HEAD plus
transcript proof Foreman verified. The daemon atomically compares and consumes that generation;
evidence keeps retries idempotent, while a later completed generation under unchanged intent can
claim the binding exactly once. Work restarting, a newer completion, key rotation, intent drift,
or queue work appearing before the claim makes the old result fail closed. A missing or failed
claim endpoint also fails closed, so Foreman does not fall through to an unreviewed wrap-up. A
claim consumes the generation and nothing else: it never records the direct-shipping handoff that
[Straight to PR](work-queues.md) latches, so the repair rounds that follow it stay
eligible under the same human intent. If no
Foreman binding claims the boundary,
the existing wrap-up behavior is unchanged.

#### The repair loop, end to end

One confirmed Live delivery can explicitly re-arm only the queue-drain guard, and only when the
session has queue items. Prompted completion has no delivery reset: on an item-less session, the
repair turn's natural work start and completion advance its durable generation. This separation
prevents one packet from opening both completion paths while still letting either session shape
reach the next round.
So the whole cycle runs without you:

1. A Persona (or a [Command](#command-nodes)) fails. The run parks in
   `waiting_for_session` and the repair packet is typed into the pane.
2. Confirming a queue-backed delivery re-arms drain; an item-less prompted session waits for its
   next natural work-cycle generation.
3. The session makes the change and goes idle, completing that cycle.
4. Foreman consumes the matching drain guard or work-cycle generation, claims the completion,
   and opens round N+1.
5. The graph re-runs **from the top** - every reviewer, against fresh evidence. Attempts are
   keyed by submission, so round N+1 starts with an empty slate rather than resuming round N.

**Expect roughly fourteen seconds of apparent silence at step 4**, and know that it is the
design rather than a hang. Foreman's loop ticks every four seconds and a session must be
settled-idle for ten before it counts as finished, so a new round cannot start sooner. Nothing
is broken during that pause; the run is simply waiting for the session to hold still.

**The Foreman completion path does not advance without the Foreman worker running.** Foreman is a separate process,
supervised by the packaged app or started with `npm run foreman` in development, and that completion claim comes from it. Enabled
with no worker running is enabled and idle - the **Foreman** control in the top bar reports
whether a worker actually holds the lease. [Repair resumption](#repair-resumption) is the other
route to round N+1 and needs no worker at all, which is why an `auto` version keeps moving on a
machine where Foreman was never started.

If a session signals completion having changed **nothing**, the round is refused rather than
re-reviewed - the same bytes would return the same verdict. The refusal is not silent: the
session gets a packet saying the evidence fingerprint is identical, naming what the last review
asked for, and stating that the only two acceptable answers are to make the change or to say why
it should not be made. That happens at most **twice**. A third consecutive unchanged completion
blocks the run for you to resolve, and any round that captures a real change resets the count.

### When a bound workflow has not started

A Foreman Complete binding gets its run from Foreman's completion claim, and some finished
sessions never get that claim. The diff may hold only plan or review files, so Foreman retires
the completion. A chat's completion may be retired before its binding counted as its Workflow.
The session may have gone quiet, or the latest instruction may still be unresolved. Your own
"do not open a PR" instruction may be holding it, Foreman may have held the work with gaps that
are still open, or Foreman may simply not have judged it within a quiet window.

With the `foreman-workflow-auto-submit` preview on, the daemon notices each of these. A session
bound to an active Foreman Complete binding is listed when all of these are true:

- it is idle, its last work cycle finished, and no run started after it finished;
- no run is open on the binding, and the session is not paused, blocked or awaiting a process;
- nothing is queued for it, and no pull request its task owns is open.

It then gets one **Stuck** row in the attention inbox, after the same quiet window that
**Idle with work open** uses, or at once when its automatic start is counting down or held. The row names the workflow and version and says why it did not
start, in plain words. Its controls:

| Cause | Control |
| --- | --- |
| The latest instruction is unresolved | **Accept intent and start workflow**: accepts the objective the row quotes as the session's intent, then starts the workflow on it. The run's Intent tab shows that objective |
| Every other cause | **Submit now**: starts the bound version on the session's current objective |
| Counting down (see below) | **Submit now**, and **Hold**, which stops the automatic start for this instruction |

The binding's chip in the session header shows the same sentence and turns stalled, and the
`stuck` desktop alert fires once for each intent episode, however often the row clears and
returns within it. A refused start (an open run, an open intent card, a binding no longer
active, or a version that changed) is recorded and shown on the row, and the row stays so you
can try again. The row says when no Foreman worker is running.

These controls are the operator's alone. Each request names the binding, version, intent episode
and work generation the row was drawn for. The daemon recomputes the row from live state and
refuses a stale request. One compare-and-set on the conversation's queue row decides the single
winner of two clicks, or of a click and Foreman's own claim. A start on a generation Foreman had
not judged records `operator_submitted` as that generation's completion decision, so Foreman
then skips it. A start on a generation Foreman already retired or held keeps that decision and
adds `operator_submitted` to `foreman.log` with `previous=` naming the earlier one. The
decision records the request: a start the workflow refuses adds `refused=` with the reason to
that line, starts no run, and keeps the row with **Submit now**. A start Mission Control was
stopped in the middle of returns the same way on the next launch. The run
reserves the session's registered [workflow evidence](#evidence-preflight) exactly as a Foreman
claim does, and the request id is fixed by the episode and generation, so a repeated click
answers with the run it already started.

#### Automatic start after one continuation

With **Settings > Foreman > Safety > Auto-submit idle bound workflows** on (the default inside the
preview), Foreman starts the workflow itself for the causes it may act on:

1. Foreman sends the session one continuation, after one quiet window
   (`shipRecoveryMinutes`, 20 minutes by default) from the completion. It names the workflow and
   asks the agent to finish or verify the work, register any required workflow evidence and
   report completion, without committing, pushing or opening a pull request. For work Foreman
   held with gaps, the first gap relay is this step instead, and the later relays are not sent
   while the countdown runs.
2. Sending it arms a countdown. The row and the chip read "Starts automatically in N min", which
   runs out one quiet window after the continuation was delivered.
3. When it runs out and the session is still idle and the workflow still unstarted, Foreman
   submits the bound version through the same start the row's **Submit now** uses. The
   generation's decision is `auto_submitted`, and the workflow's reviewers judge whether the work
   meets the intent.

The continuation is sent once for each instruction. If the agent answers it and Foreman's normal
completion pass starts the workflow, the countdown is moot. If the answer is retired again, the
countdown carries to the new completion and runs out one quiet window after it. A new
instruction from you starts again from step 1.

**Hold** on the row or in the bind dialog stops the automatic start for the current instruction.
The row then reads "Auto-submit held for this instruction" and keeps **Submit now**. If a
**Submit now** after a hold is refused, the hold stays. Only a new instruction from you clears it. **Dismiss** only hides the row: it does not stop the
countdown.

Foreman never starts these on its own, and they keep the notice row with **Submit now** only:

- an unresolved latest instruction, or your "do not open a PR" instruction;
- a session with no task, or a resident session;
- Foreman off, in dry-run or semi-auto, or not trusted in the repository;
- the setting off, or **Keep Ship tasks moving** off, which sends no continuation.

A chat session bound at Foreman Complete, by Dispatch or from its bind chip, gets the
continuation and the held-gap relay through this net; it gets no other pre-PR recovery. Each step
writes one `[foreman] unstarted-workflow` line to `foreman.log` with `event=armed` or `event=held`
and its origin, and the start itself is the completion line with `origin=foreman` or
`origin=operator`. Turning the setting off mid-countdown returns the row to a notice at once. The
plan is in [the unstarted-workflow safety net](plans/foreman-unstarted-workflow-safety-net/plan.md).

### GitHub Inspector final gate

A GitHub Inspector completion policy adds a final stage after a successful End. End stays successful,
but the run does not complete until GitHub Inspector has reviewed the exact PR head represented by that
submission. A PR URL on the session is only a lookup hint. The gate can use it only when the
durable GitHub Inspector ledger already says the hook saw the pull request created. A URL alone never adopts a
pull request and never grants permission to comment on it.

The gate matches GitHub owner and repository names case-insensitively and uses the stored
Inspector key. If casing left a run waiting for PR adoption, the next Inspector observation or
**Check again** can resume it through the ordinary repository and exact-head checks.

Gate entry records the local committed HEAD, then waits for a normal GitHub Inspector sweep observed
after entry. It does not start a second GitHub poller. The observed PR must still be open.
With `inspector_only`, [verified publication](#repairs-pushed-after-review) lets Inspector
follow changes beyond the reviewed commit, including changes in the opening push.
The `restart_workflow` policy still requires a fresh submission for changed content.
A stale ledger timestamp or reviewed head alone, including one loaded after a daemon
restart, cannot satisfy the gate. GitHub Inspector must establish which head is current.

### Publication content and local artifacts

New submissions retain both the complete worktree tree and a versioned publication tree. Every
changed or new file belongs in the publication tree by default, including source files, tests,
configuration, tracked documentation, and staged additions. The daemon makes one narrow exception:
an untracked `docs/reports/<slug>/report.html` that passes static archive validation, together with
bounded UTF-8 `.txt`, `.log`, `.csv`, and `.json` companions in that same directory. The report must
use inline images and styles, contain no scripts or external resource requests, and link only to
retained companions. Files in Git's index or HEAD are never exempted by this convention. Other
HTML, binary companions, source files beside a report, and arbitrary evidence registrations do not
create publication exemptions. Existing gitignored evidence continues through the evidence tray.

The daemon preserves the exact report bytes in the existing submission text-evidence store before
using the exemption, with path, byte count and SHA-256 receipts. Receipt verification reads raw
worktree bytes independently of Git clean filters and line-ending normalization. Workflow text limits apply:
64 KiB per file, 48 files and 384 KiB total including other text evidence. The submission's
reserved text evidence consumes that budget first. A report and its companions that do not fit
stay together in the publication tree, with a retention-limit problem, rather than failing the
whole submission. If a report or companion changes, disappears, or becomes a symlink between
validation and tree capture, the daemon discards
the pending report exemptions and retained bytes, then captures once with all reports required.
Other Git capture failures still fail the submission. Invalid reports stay
required until corrected; the Intent tab's **Evidence snapshot** names the validation problem and
required publication paths. Do not commit a report to silence the gate. Correct it and resubmit.
The same view shows how many local artifacts were retained outside Git.

The PR action compares the accepted publication tree with the complete published commit tree.
Inspector also compares the complete tree when deciding completion. A shipping-only continuation
retains its parent's accepted publication tree even when [Inspector follows additional
changes](#repairs-pushed-after-review). Recapturing a packaging result cannot grant Persona
review to new code. For a legacy capture without publication proof, Inspector compares
its full content tree instead. A missing accepted or captured tree requires a fresh full
review before completion. Neither comparison filters the PR tree,
so missing deliverables and unexpected committed content remain visible. Check nodes verify that
their pinned commit has the captured publication tree before running. Uncommitted submissions
pin Commands to a review snapshot of that exact publication tree, including required source
changes but excluding retained reports. A stale or different pinned tree requires a fresh
submission. Checks run in their existing isolated committed worktree, so excluded
local fixtures cannot make a test pass. An unconfigured or unavailable check retains its existing
explicit skipped outcome; this policy does not invent a test result.

Report-only edits leave publication content unchanged but change evidence identity, so evidence
reviews can be refreshed. Resumption probes include full tree identity, policy version and raw
hashes of the prior snapshot's retained artifacts. Git normalization cannot hide changed report
bytes, and missing or unreadable receipt sources count as changed. An old
blocked capture can acquire the new proof on its next submission without modifying history.
Existing snapshots without the policy keep the conservative dirty-tree rule. Missing or pruned
retention receipts cannot authorize an exemption. Externally supplied ensemble artifacts still
require their exact commit and a completely clean worktree.

**The gate reads in the run record's Completion tab**, which is present only on a run that has
an Inspector gate or a Foreman completion claim - most runs have neither and are offered no such
tab. A stat strip carries the gate state, the open and resolved finding counts, the adopted pull
request with its observed state, and the Inspector's review round; the counts are the ledger rows
the table under them draws, not the Inspector's own tallies, which keep their own fields in the
ledger disclosure. Findings are a table - severity, title, `path:line`, round, status and
posted - with one row each. The Posted column says whether the finding reached GitHub: **Posted**
(a link to its comment once GitHub Inspector has recorded one), **Not posted**, **Not posted
(posted earlier)** linking to the earlier version's comment, **Posting**, or **Unknown** for a row
recorded before Mission Control tracked posting. A draft GitHub refused reads **Not posted** with
"GitHub refused it N time(s)" under it, or **Refused** at 3, with GitHub's reason on hover and in
the finding's detail
([drafts after a switch to live](inspector-and-shipping.md#drafts-after-a-switch-to-live)). A finding that is not resolved is why the gate
has not passed, so its body is on screen rather than behind its row's control; a resolved one
opens its body and the fingerprint the gate tracks it by on request. The label carries the open-finding count in amber. Findings never
appear in the [review worklist](#the-review-worklist), which is built from Persona verdicts only,
so this is the one place they are listed. The findings policy, the missing-PR policy and
**Open GitHub Inspector settings** sit at the foot of the same tab.

Foreman completion claims share that tab, one row each: the outcome chip, the completion kind,
the once-only guard and the claim summary's first line, with the whole summary as the row's
accessible description. A sentence under them counts the outcomes, so a run that recorded the
same completion five times reads as "5 claims on this run: 4 already counted, 1 started the run"
rather than as five near-identical paragraphs. Each outcome's own sentence - what a claim in that
state did, or why it was refused - is stated **once** under that count rather than repeated on
every row sharing it.

Once the matching head is pinned, the durable GitHub Inspector ledger decides the state:

- A pending, failed, or backed-off review remains waiting and shows its current posture and retry.
- Every non-resolved GitHub Inspector row remains a finding, including dry-run drafts and interrupted
  posting rows. Run detail shows its stored scrubbed body, or an explicit fallback for legacy rows.
- A completed current-head review with zero findings completes the workflow.
- Closing or switching the PR blocks instead of accepting old approval.

When an Inspector-only run has already spent its repair budget, the gate keeps two records.
**Last workflow observation** is the immutable reason that run stopped: its failed head,
observed head, wait reason, observation time, and historical finding fingerprints.
**Current Inspector** is the mutable ledger the Inspector owns now: its open pull-request
state, observed and reviewed heads, review posture, current mode, finding tallies, backoff, and
error. Both sit inside the Completion tab's **Gate ledgers** disclosure, which is also where a
live gate's own nine facts read. Resolving a finding or reviewing a later head updates only the second record; it never
rewrites the failed observation into a historical pass.

A clean current record is actionable only when the pull request is open, the observed and
reviewed heads are identical, both the review and current Inspector posture are live, the
ledger has no error or open finding, its tallies reconcile, and every historical fingerprint
is still represented as resolved. Missing or contradictory evidence fails closed. The
dashboard then says **Clean head ready**, not passed, because the workflow remains blocked and
Shipping remains vetoed. **Adopt clean Inspector head** grants the existing audited repair
budget and hands the run back to the same gate evaluator. Only that evaluator may create the
next immutable Inspector-only submission and complete after exact-head proof. Dirty, stale,
closed, mismatched, non-live, or unavailable evidence keeps the ordinary grant label.

#### Legacy Inspector grant recovery

A grant to an exhausted Inspector findings gate rechecks the pinned PR even when the last
completed submission ran the full workflow. The first Inspector-only repair follows the
published findings policy and the same exact-head review as later repairs.

If an older daemon recorded `repair_rounds_granted` with `resumed: null` before that
first repair, retry `POST /api/workflow-runs/:id/grant-rounds` with the original
`requestId` and `rounds`. The daemon checks the gate entry, Inspector round-limit event,
submission, granted budget and Command budget epoch. A matching replay records one
`inspector_grant_resumed` event and requests a fresh PR observation. The original grant
receipt and round history stay intact. **Resubmit** on the still-blocked run is also available
for an ordinary full-workflow repair within the granted budget.

After verifying from the timeline that a legacy grant selected the cached head, an authorized
operator can send `recheck-inspector` with a new `requestId` and the recovery parameter shown below.

```json
{
  "recoverStaleGrant": {
    "grantRequestId": "request-id-from-repair_rounds_granted",
    "submissionId": "stranded-inspector-only-submission-id",
    "staleHeadSha": "head-on-that-submission",
    "currentHeadSha": "current-open-PR-head"
  }
}
```

Concurrent copies of the same recovery request share the initial GitHub verification.
Each caller then checks the current run inside the recovery transaction. If the read
fails, a later request can try again.

The daemon checks the named legacy grant, its first bypass receipt, the original failed head
and findings, the mismatch block, and a current open PR observation after the submission.
It also requires a stored observation of that same replacement head strictly between the
round-limit event and the grant. The blocked gate can retain a delayed observation from
that interval, or the Inspector ledger can retain the head and timestamp of its review.
Inspector timestamps a poll when it starts. To confirm that the read also finished before
the grant, recovery checks the adoption row for a completed open-PR scan by the CodeRabbit
observer or a retained delivery claim for that head within the same interval. This uses
the recorded head and daemon completion time. A CodeRabbit verdict is unnecessary.

Recovery reads the open PR and its source ref twice, including for fork PRs. Starting
at the same latest ref update, it follows GitHub's before/after SHAs back to an update
at least one second older than GitHub's PR creation time. The replacement head must
have been reached only once during that history. The completed local observation then
places that unique arrival before the grant even if the daemon and GitHub clocks differ.
The existing one-second grant cutoff can still veto recovery. A return to the head,
a broken chain, a missing completed observation, or history that does not reach PR
creation within 100 updates keeps the mismatch blocked. The recovery receipt records
the completed observation ID and time, source ref, tip and anchor activity IDs and
times, PR creation time, and count of updates checked.
[GitHub repository activity API](https://docs.github.com/en/rest/repos/repos#list-repository-activities)
Ordinary polling and recheck leave the mismatch blocked. A successful recovery records `inspector_stale_grant_recovered` and
re-enters the repair wait pinned to the verified replacement head. After resolving the
prior commits, the evaluator checks the receipt's ref update ID and reads the PR from
GitHub twice. Each PR response includes its state, source branch, head, and timeline
of force pushes, branch deletions or restorations, and PR closures or reopenings
since the verified update. If the replacement arrived by force push, the receipt records
the GitHub timeline event ID after matching its source ref, before and after commits,
and GitHub timestamp bucket to the verified activity. Only that event is accepted
in the final timeline. An additional rewrite blocks even in the same second. A return to the
same SHA or a closure during the final read can therefore block the replacement
even while the local ledger still shows the old open tip. A confirmed live mismatch
blocks immediately, including when the local ledger records a failed read. A closed
or merged PR also blocks if its source fork has been deleted.
If the GitHub CLI returns partial GraphQL data with a field error, a matching
PR's closed or merged state still blocks when the errors affect only source or timeline
fields. On an identified PR, an intact head OID, source branch, source repository, or
rewrite history can independently establish a mismatch. An error on a field makes its
value unusable. Missing or malformed head OIDs leave recovery pending in the absence
of an independent mismatch, including
when the GitHub CLI exits successfully. Confirming a match requires a successful read
with complete source and timeline evidence. A response for another PR or an activity
row for another ref supplies no evidence about the pinned identity. Replaying the
original request retries verification while that receipt is pending. Replays and
Inspector updates for the same receipt share one queued or active check. After the
live read, selection compares the latest positive notification with the current
durable PR observation. A later replay or update can retry an unavailable check.
An unavailable read leaves the round available for the next
evaluation. The insertion transaction also checks for a conversation transfer hold.
Subsequent changes on GitHub are subject to the submission's ordinary exact-head review.
[GitHub pull request timeline](https://docs.github.com/en/graphql/reference/pulls)
The stale submission keeps its head and round. Its
replacement round must fit within the granted cap and requires the usual exact-head review
and resolution of open findings. A stranded submission already at the cap stays blocked. Retrying the same request returns the run idempotently.

Findings produce one frozen, bounded, hashed `inspector_feedback` packet through the same Preview
or safe Live delivery state machine as Persona repair. The published default,
`restart_workflow`, requires fix, verify, commit, push, and a full resubmission that reruns every
Persona. The narrower `inspector_only` policy waits for GitHub Inspector to observe a different pushed
head, records an immutable attempt-free bypass submission, and reviews that head normally. It
refuses the failed head, every prior repair head, PR switching, and the round cap. Run detail
labels the Persona bypass and offers an explicit confirmed restart of the full workflow.

If a temporarily unavailable session blocked a packet before any write, session return,
Inspector updates, and daemon startup reconcile that prepared packet against a fresh remote
observation. Session return, daemon startup, and **Check again** request a fresh Inspector read
before recovery; concurrent recovery requests share that read, and a failed read keeps the packet prepared and
blocked until a successful fresh read or a newer poll observation arrives. Queued signals
older than the gate's recorded observation cannot replace its
head or remote state. Equal timestamps use the current durable observation to break ties;
without one, conflicting signals are ignored while same-head review completion can proceed.
An unchanged head receives the original bytes once. A newer head cancels the
unsent packet without a delivery timestamp: `inspector_only` evaluates it through the existing
gate, while `restart_workflow` captures a full resubmission, preserving evidence readiness and
Persona review. Recovery requires the same active attachment, live delivery authorization and
an unpaused session. **Check again** is available only when the delivery block holds a
recoverable prepared Inspector feedback packet, and asks Inspector for a fresh remote observation. Uncertain sends remain held for explicit resolution.
Before re-offering feedback held behind another review or a pause, delivery checks its
submission and findings gate again. Obsolete queued packets remain unsent without
interrupting the current review, matching restart recovery's retention policy.

The packet's findings section comes from a pure, shared renderer
(`src/server/inspector/findings-text.ts`). Foreman's review follow-through relay and the
daemon-built CodeRabbit follow-up render findings through it as well, so all three describe a
finding the same way. The renderer imports nothing that reaches the database or the network,
which is what lets the Foreman worker load it. Each finding carries one posted marker from
`findingPublication`: posted on GitHub with its comment link, posted in the review summary,
posted with the link not captured yet, being posted now, not posted and so only in this message,
or not posted again with a link to the earlier version that was. A draft GitHub refused says how
many times and GitHub's reason from the first refusal: below the cap of 3 it adds that it is
offered again on the next push, and at the cap it does not. A draft whose earlier version was
posted is never called the only copy. Fields still clip at the per-field limit. Past the payload
limit the packet drops whole findings from the tail, lowest severity first, and ends the section
with how many it left out. It never cuts a finding part way: when not even the highest-severity
finding fits whole, none is listed and the section carries the count alone, without promising a
resend. The finding stays unresolved either way. Room for that count is reserved before the header
is sized, so a header whose fields together outgrow the payload is clipped instead and the count
always survives. The findings get every byte the packet really has left: the truncation notice is
reserved only when the packet will carry it. The packet keeps its own header and closing, and its
failed count is every unresolved finding, listed or not. A prepared packet keeps the bytes and hash
it was frozen with: delivery and restart recovery send those stored bytes and never render it again.

If no adopted PR exists, the published policy waits, offers **Prepare PR in session**, or prepares
it automatically. The latter two use the same deterministic commit, push, and PR prompt; the gate
itself never pushes or opens a pull request. When the run reviews an attached repository the
prompt names it and asks for that repository's pull request alone, because a session running
several reviews receives them all in one pane. The offered action prepares the packet under Preview
or sends it under Live delivery. Automatic preparation is scheduled only for a Live binding.
The prompt makes explicit that this requested, repository-scoped commit, push, and pull request
creation or update is already authorized. It does not authorize merge, a sibling repository, or
another external write, and it does not change sandbox or Mission MCP enforcement.
When that handoff opens an already-reviewed clean commit, its durable adoption record pins the PR.
The record must belong to the bound session, match its exact known repository root, and have been
adopted after gate entry, so an older PR or one from a nested checkout is never claimed.
After the handoff turn settles, unchanged repository evidence advances the gate to a fresh GitHub Inspector
observation without spending another Persona round. If PR preparation changed the head, the normal
full resubmission requirement still applies. The durable adoption also preserves the workflow's
Shipping veto across a daemon or SDK-session restart before the gate has pinned the PR key.
For a failed review in backoff, **Retry now** sends the failed head and retry deadline
(epoch milliseconds) to `recheck-inspector`. If the open PR still has that head and deadline,
the next Inspector poll may retry it immediately. A stale click cannot clear a newer wait.
The failure count and the requirement for a fresh verdict remain in force.

**Recheck GitHub Inspector** only appears while the run is in a live gate wait that the
evaluator can process. It reevaluates the current durable observation and remains waiting until
GitHub Inspector's normal sweep has seen a new head. GitHub Inspector no longer sweeps a pull
request it has read closed or merged, so a recheck of a wait on one also reads it from GitHub
directly (see **PR closed** below). A spent blocked run has no working recheck,
so the dashboard omits it and the daemon refuses a direct request without writing a recheck
audit event.

A run blocks as **PR closed** (`inspector_pr_closed`) only on a GitHub read that said the
pull request is closed or merged. A signal that read nothing from GitHub - a failed or
rate-limited poll, a GitHub Inspector settings save, an adoption - leaves the gate where it was,
and a run waiting on the session's repair push keeps waiting for it across a daemon restart.
A GitHub answer that does not say which state the pull request is in counts as a failed read,
never as a closed one. A run already blocked as **PR closed** recovers when its pull request is
seen open again. While GitHub Inspector still polls the pull request, its next poll lifts the
block. GitHub Inspector stops polling a pull request once it reads it closed, so **Check again**
on the run page reads the pull request from GitHub itself: an open answer resumes polling and
lifts the block. A closed or merged answer ordinarily leaves it in place. A failed read is recorded
on the run's timeline. If GitHub cannot be reached, a pull request whose last read was open
still recovers. Recovery restores the wait the block interrupted, including the repair-push
wait, without a full restart or another Persona round.

A pull request can also finish before the gate hears about it: it merges while the workflow's
Pull Request action is still settling, or the daemon restarts after GitHub Inspector read it
closed. GitHub Inspector has already stopped polling it, so no fresh observation will arrive.
When the gate's own pinned pull request is retired on a read that said closed or merged, or
because Shipping merged it, the gate blocks as **PR closed** instead of waiting. The run's
timeline records that the block came from the retired record and whether the closure
preceded gate entry. The gate checks this when it opens, at every daemon start, and on
**Check again**. **Check again** on such a wait also reads the pull request from GitHub, so a
pull request that was reopened resumes polling and the wait comes back. A merge is never a
pass: the run is not completed, no review is waived, no finding is cleared, and the task and
its session stay as they were. A retired record whose last read did not say the pull request
finished, or one that is not the pull request the gate pinned, proves nothing, and the run
keeps waiting until **Check again** reads GitHub.

Once a workflow run on a non-chat task has completed and created or pinned a pull request that
remains associated with the task (open or merged), subsequent commits or repairs on that pull
request - CI fixes, review feedback, stacked restacks, or follow-up edits - do not trigger
another automatic Foreman workflow run. Foreman skips re-verification and `claimCompletion`
attaches to the completed run as `already_claimed` instead of starting a second run. Operators
can still start a fresh review explicitly with **Run again**. Chat tasks keep an episode-scoped
latch so repairs on an open pull request under the same intent do not re-trigger while a new
human objective still earns its own workflow run.

If an automatic Foreman run reaches **PR closed** (`inspector_pr_closed`) while an earlier run
on the same binding already completed for that pull request - including runs stranded before
this change - the daemon suppresses any workflow inbox card for it unconditionally and
automatically cancels the superseded run (`superseded_by_completed_pr`) at gate evaluation, on
daemon startup, and on recheck so normal task settlement can finish the merged task, unless a
safety hold is active (an operator persona directive, an open Inspector finding or ledger error,
`CHANGES_REQUESTED` or an unresolved GitHub review thread, a session blocker, a pending or
Inbox-dismissed question, a snoozed plan form, an active/paused/queued/awaiting session, or a
changed checkout). When a hold is present, no workflow inbox card is raised for the superseded
run, and the run stays blocked with the merged task running until the hold clears.

For a ship or bugfix task stranded by a duplicate automatic review whose earlier run no longer
qualifies for automatic superseding, use **Check again** on the **PR closed** run. Recovery requires a fresh GitHub read of the merged head, a complete green
page of check runs and a successful final check that was running at the preceding handoff
and finished by the duplicate claim. The daemon compares the two consecutive Foreman claims,
the delivered CI action and prompt receipts, pinned workflow, intent, completed first-round
publications, accepted trees, clean live Inspector review and current checkout. At settlement
it rereads human decisions, including transcript instructions received since the block. An ambiguous
history, unresolved finding, operator hold or active session blocker keeps the run open.
Recovery records both submission IDs and the CI interval in the duplicate's timeline. The
ordinary task settlement rules then evaluate the merged episode.

Gate summaries travel on the existing workflow-run SSE upsert. Finding bodies and full audit
state stay on the selected run's HTTP detail, so the browser adds no polling. Reset removes the
session-bound workflow gate, submissions, packets, and events, but retains GitHub Inspector's adopted PR
and comment ledgers because those records outlive a session.

### Retention, history, exports, and workflow health

Under **Settings → Workflows → Run retention**, **Keep workflow history for** defaults to 30 days. Select a preset or choose **Custom…** and enter a whole number from 30 to 3,650 days. A previously saved duration is preserved. Eligible completed and cancelled runs expire by completion time regardless of count.

Age-based cleanup starts automatically on upgrade. The first sweep after recovery can delete old history that the former newest-runs limit kept and cancel blocked runs that have reached the inactivity cutoff.

**Eligible finished runs** counts completed or cancelled runs that have a recorded completion time,
no uncertain delivery, and no outstanding repository workload cleanup. The count excludes the
latest run for a Foreman binding during its initial publication handoff or an armed CI follow-up.
After a prompted claim attaches, retention protects its proof through the next work cycle.
Later claims can still reuse the review while its proof remains available under the retention policy.
A duplicate review that may need recovery also keeps its preceding accepted publication and raw
evidence until the duplicate finishes or is superseded. The panel counts eligible runs
before applying the age cutoff, so the total includes runs still within the selected retention period.

Settings backups preserve an explicitly saved history duration. If the duration was unset, restoring the backup uses the restored policy’s default of 30 days for age-based cleanup or 180 days for legacy cleanup. If unreadable limits paused cleanup when the backup was taken, restoring it keeps cleanup paused and preserves the valid limits for repair in Settings.

When a review expires, cleanup records its start time and run ID against its pull request key, even if Inspector adopts that pull request later. Shipping can accept a later matching Local Inspector review. An older retained approval stays superseded even if Foreman still needs its history for a handoff.

The daemon sweeps after recovery and daily while running. Each sweep validates the stored retention limits independently of other settings. If it cannot read the limits, it pauses evidence compaction, history deletion, and automatic cancellation. Workflow health reports `retention_config_invalid` until a retry reads valid limits.

To resume cleanup, open **Settings → Workflows → Run retention**. The repair form shows all three limits, including the newest-runs count used by the legacy policy. It displays each valid saved value and supplies a default for each unreadable value. Review the limits and select **Apply**. Shortening a valid saved limit requires confirmation.

While cleanup is paused, the compatibility `PUT /api/workflows/config` returns HTTP 409
if the request omits retention or supplies an empty retention object. The saved limits
stay in place until an explicit retention edit repairs them.

A full batch or a partial failure schedules an hourly retry, even if only one run failed. Evidence compaction and history deletion each continue past failed rows and return to retry them.

Large runs are processed in [small transactions](database-and-migrations.md). If the
daemon stops or the retention policy changes during cleanup, committed changes remain.
History can show a partially cleaned run until a later sweep finds it eligible again.
If resetting a newer binding interrupts legacy deletion, the next sweep can finish
the recorded deletion even when fewer intact runs remain. Increasing the keep
limit protects the run until enough newer intact runs exist. Failed compaction,
unreleased snapshot claims and unsettled reader attempts prevent deletion of the affected evidence.
The sweep counts a run only when it finishes that stage.

The binding remembers that it has run after its last history entry expires. Later reviews on that binding still require current evidence when the session continues. A compact receipt keeps each accepted manual request ID and external result key after its review expires. Replaying an expired manual request on the original binding resumes retained sibling captures that are eligible for retry, including when the primary checkout had no changes and only sibling repositories received reviews. A retry can resume an interrupted sibling capture even after the expired lead repository is detached. If none can resume, the request reports that the history expired. An external result stays pinned to its original commit. Resetting the binding removes its receipts.

A blocked run in a recognized workflow phase is automatically cancelled after the selected period of inactivity. Blocked runs in unrecognized phases remain available for diagnosis. Run updates and timeline events count as activity. Clearing a blocked Inspector run’s cached observation at daemon startup preserves its inactivity clock. Once cancelled, it can no longer be resumed or granted additional repair rounds. Cancellation sets the timestamp from which each sweep measures the age of the run’s history. Each sweep uses the currently configured retention duration, so shortening it can make previously cancelled runs eligible for deletion sooner. A blocked run stays protected while it holds a Shipping veto on an open pull request, has an uncertain or in-flight delivery, or has outstanding repository workload cleanup. Before Inspector adopts a pull request, the primary binding can hold Shipping through the live session’s PR URL. An attached repository’s current work episode can hold Shipping for its observed PR even when Inspector still has an older open adoption for that repository. If a run reaches its Persona round limit before Inspector, the more recent repository observation takes precedence over an older adoption. Closing the observed PR releases its Shipping hold and lets the run expire once it reaches the inactivity cutoff. After an Inspector gate opens, a fallback adoption for an unpinned gate must belong to the same session and repository and date from gate entry or later. Before gate entry and until the gate pins a PR, a repository run holds Shipping for a single PR. Inspector, Shipping, and retention compare the latest eligible adoption with the current episode observation. A later episode observation supersedes an earlier adoption even if both follow gate entry. A delayed Inspector event triggers that same comparison. Once a primary-session or repository gate pins a PR, only that PR can hold Shipping or protect the run from retention. A session or repository observation of the pinned PR can confirm its closure or reopening. When the observation refers to another PR or is absent, the pinned PR needs an open Inspector adoption to keep the hold. For the same PR, Shipping and retention use the newer observation of closure or reopening. If conflicting observations have equal timestamps or cannot be ordered, the hold continues. A confirmed merge releases the hold.

Both retention policies use **Raw evidence days** for compaction. The default is 30 days, and the
setting accepts 1–365 days. A completed or cancelled run becomes eligible when its recorded
completion time reaches that age, it has no uncertain delivery, and Foreman no longer needs its
publication evidence for a pending handoff or duplicate recovery. An uncertain delivery keeps
its exact payload until a human resolves it.

Compaction removes the diff, transcript, status paths, standards bodies, text-artifact contents,
retained image bodies, and delivered or refused packet text. Artifact and image ids, captions,
scopes, MIME types, byte counts, digests, and pruning timestamps remain, along with the other
hashes, counts, truncation flags, HEAD, branch, timestamps, goals, decisions, compacted
constraints, immutable Persona snapshots, verdicts, GitHub Inspector fingerprints, delivery state,
event history, and model-call records. Shortening either duration requires confirmation. Reducing the newest-runs
count also requires confirmation while the legacy policy is active. Workflow health reports sweep failures and the last sweep’s compaction and
deletion counts.

Turning off **Workflow history retention** under **Settings → Feature flags** restores hourly
sweeps after recovery and leaves blocked runs recoverable regardless of age. Legacy deletion
requires an eligible finished run to cross both limits: its history duration (default 180 days,
range 30–3,650) and its position outside the newest eligible runs (default 1,000 kept, range
100–10,000). The legacy panel shows how many finished runs are ranked against that limit.
The **Retained runs** counter under Workflow health includes runs of every status.

Run history is loaded 50 rows at a time and can be filtered by state, workflow id, or session.
Filters are part of the bookmarkable hash. A selected run stays selected as SSE updates arrive.
Events and workflow-owned model calls load in pages of at most 200 durable records. Raw run and
immutable version exports are versioned JSON downloads from the Run detail. A retained run export
marks pruned evidence explicitly, so an empty diff is never confused with a review that saw no
diff.

Workflow-owned model calls record the actual runner, model, attempt, state, timing, input bytes,
output bytes, retry, and classified error. The local runner returns text but no authoritative
price, so the monetary field remains `null` and the UI says **Cost unavailable from this runner**.
It is never displayed as zero, inferred from the fleet ledger, or estimated.

### Test evidence readiness

**Settings → Workflows → Test evidence readiness** reads two separate, newest-first windows across
every retained run and refreshes on the same tick as Workflow health. The Auditor window contains
up to 2,000 `test_evidence_audit` events. Its headline is the acceptance rate among each run's first
completed Test Evidence Auditor attempt. Infrastructure retries do not enter that denominator, and
packets intercepted by structural preflight are not counted as Auditor passes. The historical
round-1, segment-0 first-submission acceptance remains visible as a separate measure so its meaning
does not change under the new denominator. Older events that predate durable first-attempt identity
are counted as unknown and excluded from the headline.

The independent preflight window contains up to 2,000 readiness evaluations, refinement
reservations and overrides. Interception and unavailable rates use enforcing
`criterion_mapped_v1` evaluations as their denominator. Same-round refinement and override rates
use distinct intercepted runs as their denominator. The panel also reports rejection among first
Auditor attempts whose captured packet was structurally ready, and separately among those admitted
by an operator override. These disagreement measures preserve Test Evidence Auditor as the semantic
authority: preflight checks structure and proof-role coverage, while the Auditor decides whether
the evidence is relevant and sufficient. Proof-class, missing-role and gap-code frequencies are
drawn only from intercepted evaluations and are never treated as acceptance.

The panel retains the all-attempt failure rate, attempts per run, possible-overreach rate, each
rejection category's share of failing attempts, and historical evidence adoption on first
submissions: how many carried no image, no text artifact, and no upstream Check, how many had a
truncated transcript, and how many bytes Check retention and transcript head-clipping dropped.
Auditor attempts are broken down by workflow version, Persona and guidance digest. Preflight
evaluations are broken down by workflow version and readiness evaluator version. The workflow
version is the immutable policy snapshot, including whether criterion-mapped readiness was off or
enforcing; the evaluator version identifies the structural implementation. Neither breakdown is a
policy-tuning recommendation, and a first sample does not change guidance or thresholds.

The Persona *revision* is not part of the Auditor grouping: the digest identifies the exact
guidance bytes, so a Persona edit that left the guidance alone keeps its attempts in the same row
rather than halving the population behind two identically labelled ones. A row reports the newest
revision seen carrying its guidance, and is labelled with the workflow's name from the live
catalog (a short id when that workflow no longer exists), its version, and the guidance digest -
so two workflows reviewing with the same auditor are never two rows an operator cannot tell
apart. A Persona is named on the row only when it is not the built-in auditor.

It is advisory and strictly read-only. It re-runs no Persona, rewrites no verdict, gates nothing,
and holds no state; the Persona's published judgment is unaffected by anything shown here. Only
counts, bounded enums, versions and opaque correlation keys cross the wire - never criterion text,
captions, commands, file paths, prompt, diff, transcript, guidance, verdict, override reason or
session content.

An empty population is reported as **no reading**, never as 0%, so a fleet that has never run the
auditor cannot be mistaken for one whose first-attempt acceptance is zero. Each aggregate window
uses the requested `limit` (`GET /api/workflows/test-evidence-audit`, newest 2,000 by default).
Auditor and preflight truncation are reported independently. When older events fall outside either
window, or an event cannot be read back, the panel says so rather than presenting a partial history
as the whole one. A window whose Auditor events could not be read back at all is distinguished from
one with no Auditor events: an auditor that has never run and telemetry that cannot be decoded lead
to opposite conclusions, so neither borrows the other's wording.

Workflow health is read under **Settings → Workflows**, and refreshes on its own while that
panel is open. It reports active runs, queued and running Persona calls, waiting, uncertain and
delivered deliveries among retained run families, GitHub Inspector gates, retained run count, recovery
time, retention time, the last retention error code, and the last compacted and deleted counts.
It contains no prompt, diff, transcript, Persona guidance, model output, or delivery payload.

Five of those counters lead as a **strip of tiles, in escalation order** - *Needs you*
(uncertain deliveries), *Waiting*, *GitHub Inspector gates*, *Active*, *Delivered* - and each tile
opens the nearest corresponding view in the
[run list](#workflow-drafts-and-published-versions), applying a status filter where one exists.
*Active* counts every run that has not finished - running, waiting and blocked alike - so it
deliberately carries no status filter: no single run status means "active", and one would
exclude rows the tile had just counted.
The rest sit beneath it, two across: they are throughput and sweep bookkeeping, and rendering
them in the same weight as "a repair may or may not have been typed into somebody's session"
was what made the one counter that needs a human the least findable thing on the panel.

The panel is **two columns**: what Workflows is authorized to do on the left - the dispatch
default, the Live delivery and Command switches, the Trust grant summary, and the route to
Library › Commands - and everything carrying a live number on the right, led by that strip.
Run retention is on the right with them, because its three limits are read against the
measurement beneath them and that measurement belongs beside the health counters. It still
holds no run list of its own; a tile opens the real one. **Delivered** is the fleet-wide count of deliveries confirmed typed into a session
among run families retention still keeps. Compaction does not reduce it, because a compacted
delivery keeps its state and loses only its content. Full run-family deletion does reduce it:
once a finished family is older than `completedRunDays`, outside the newest
`maxCompletedRuns`, and not pinned by an uncertain delivery, retention deletes its delivery
rows too.

For an offline backup, stop Mission Control and copy
`$MISSION_HOME/harness.db` (by default `~/.mission-control/harness.db`) together with its `-wal`
and `-shm` files when present. Run and version exports are portable audit artifacts, not a database
restore format. Restore the SQLite files only into a stopped daemon using the same or a newer
Mission Control build.

Evidence recovery adds a durable `evidence_recovery` refinement reason, and the larger text
budget permits snapshots older builds cannot parse. Upgrade by stopping the old daemon before
starting the new build; state ownership prevents overlapping daemons. To downgrade after writing
new recovery or larger-evidence snapshots, stop Mission Control and restore an offline backup
taken before the upgrade, then start the matching older build. Do not open the upgraded database
with that build or relabel recovery rows as author refinements. A downgrade loses history recorded
after the backup; retain exports for audit before restoring. Settings-only backups do not restore
workflow history.

The same downgrade restriction applies after creating bindings or runs for a built-in version
that the older build did not ship, including Plan Validation v2. Built-in versions come from
the application catalog, so an older build cannot resolve a newer version id from the upgraded
database. Before upgrading, keep an offline database backup. To return to a build that only
ships Plan Validation v1 after using v2, stop the application, restore that pre-upgrade backup,
and start the matching older build. Restoring only the previous app bundle does not restore
workflow compatibility or preserve history written since the backup.

### Canvas and accessibility controls

Palette buttons add a node at the current viewport center; pointer drag remains available.
The canvas snaps to its visible grid and includes zoom in, zoom out, fit, 100% reset, and a
pannable minimap. **Auto-layout** changes positions only, then fits once. Local draft undo and redo
hold the last 50 meaningful edits and use <kbd>⌘/Ctrl</kbd><kbd>Z</kbd> and
<kbd>⌘/Ctrl</kbd><kbd>Shift</kbd><kbd>Z</kbd>. Autosave does not consume history entries.
Duplicate applies to Persona, Check, Join, and End nodes, never Session.

Tab enters the graph through one roving node focus. Selected nodes move one grid unit with an Arrow
key and ten grid units with Shift+Arrow. Press <kbd>C</kbd> on one selected non-terminal node, or choose
**Connect…**, to open the keyboard connection form; it uses the same port validator as pointer
connections. Delete or Backspace shows the number of selected nodes and connected edges before
removal. Every edge is also focusable and removable in the Properties drawer. Port names appear
on hover and focus, failure paths are dashed and text-labelled, state changes use live regions,
focus returns after dialogs, and reduced-motion preferences disable canvas and panel animation.
At narrow widths the canvas stays primary and Library and Properties become mutually exclusive
drawers.

## Local Inspector Command (preview)

Enable **Local Inspector** in Settings > Feature flags; it is opt-in, so **Enable all feature
flags** and Alpha updates leave it off. Then turn on **Review in the workflow
before the pull request opens** in Settings > GitHub Inspector. Add **Command · Local Inspector**
to a custom or duplicated workflow before its **Pull Request** action, then publish and bind the
new version. The Inspector must be on, and Workflow Commands must be enabled for the repository
through Trust.

Local Inspector uses the Inspector's provider and model. On Codex, Claude and [Gemini](configuration.md#gemini-local-inspector) it has read
access to the exact submitted checkout through the [read-only repository workload](repository-review-workloads.md),
including staged, unstaged and nonignored untracked files within the repository policy. The review
prompt directs the Inspector to read the repository brief and applicable standards from that
checkout, skip optional guidance confirmed absent, and review the changes against the workflow
goal. Before accepting a verdict, the stage requires a successful repository query that returns
at least one item.
By default, if the patch exceeds the model's byte limit, Local Inspector requests the same comparison
once more with zero unchanged context lines. It checks every allowed path and the aggregate
byte limit again, retaining additions, deletions and hunk positions. A patch that still exceeds
the limit blocks before provider review. The repository query and verdict gates still apply.
The run records the publication tree, base ref, merge base, threshold and outcome. Open findings
carry forward on the next submission and are available under **Load findings**. Closing a
finding outside the new diff requires an audited read of its file or confirmation that its
exact path is absent from the submitted worktree.

The defaults in **Library > Commands > Local Inspector** are **Major and above**, **10 executions
per reviewed checkout**, a **20-minute timeout** and **Block for operator action** on exhaustion.
A repair that changes HEAD or the working tree gets a fresh allowance. The reviewer still
checks unresolved findings from the same attachment, including findings outside the new diff.
Lower-severity findings are advisory. Blocking findings and requests for additional evidence
return a repair packet to the session and read **Changes requested** across the pipeline,
worklist, ladder, board peek, headless band and stage ledger - matching Persona judges -
while genuine review errors (such as missing permission, provider auth failures or execution
errors) read **Command failed to run** and fold the stage to **Failed** on the pipeline,
worklist, ladder, board peek and headless band (and **Action required**, **Timed out** or
**Execution error**, with the stage **Blocked**, in the stage ledger). Deterministic
Commands such as `typecheck`, `lint`, `test`, `build` and `documentation` still show **Failed**
for a failing result. The CodeRabbit review Command can also request changes.
The session can repair and resubmit before the workflow opens a pull request or runs CI. The workflow's repair
limit applies to those rounds. A repository review spends an execution once its provider
returns a response, even if the stage then rejects that response: a malformed verdict, a verdict
without a verified repository query, a failed audit, an interruption, or findings that cannot be
retained. A review that fails before its provider returns spends nothing, and its retry runs on the
same allowance: for example an unavailable provider, or a daemon restart while the provider is
still running. A restart after the provider returned still spends the execution. If the
allowance runs out with blocking findings still open or a review result that could not be
processed, the stage pauses for operator action even when its exhaustion policy is **Skip**.

Submission capture records whether local review is enabled. With no automatic policy
recorded, the stage skips with a note if the preview, Inspector or local review is off.
Under that original policy, an enabled stage blocks for operator action if the repository
lacks Commands permission, the submitted worktree or comparison is unavailable, the
provider fails, the diff is oversized, or findings cannot be retained. When the provider refuses
the login the review copied, the stage reads the login again and retries the review once before
it asks you to sign in; see [provider sign-in](repository-review-workloads.md#provider-sign-in).

### Automatic Local Inspector recovery

Turn on **Automatic Local Inspector recovery** under **Settings > Feature flags** in
addition to the permissions above. New submissions pin the `reviewer-v1` policy.
Earlier submissions keep their captured policy across restarts, including `automatic-v1`.
With `automatic-v1`, the daemon requires specific caller checks and a missing Git
comparison blocks for operator action. The following behavior applies to `reviewer-v1`.

Inspector sees the frozen changes, upstream check results and bounded excerpts of
submitted evidence. Its attempt keeps the completed Check results routed to it in the same
submission, including skips and spent allowances. These remain distinct from passing results.
It uses read-only MCP to investigate the submission, including
unchanged callers and tests. It chooses which searches matter. An optional lookup
can run out of space without invalidating a completed review. A missing material
check goes to the implementing session through the normal return-for-changes edge.
For example, Inspector can ask for a compatibility test for an old function signature.
An unresolved question keeps the merge on hold.

Before the first model call, Inspector checks that the comparison and the
sealed checkout agree. For example, a stacked parent can merge between
capture and review. The new comparison may then have a different merge base
from the one in the sealed checkout, even if the session changed no files.

With automatic recovery, an incompatible snapshot or missing or mismatched
Git object gets **one fresh workflow submission** when the owning session,
permissions and repair budget allow it. This uses a repair round and reruns
the workflow, so earlier checks and paid reviews can run again. The retry
round cannot trigger another automatic snapshot submission, even after a
restart. Authentication, quota, deadline and provider failures do not use
this retry. If the snapshot still fails, the merge stays on hold. Runs names
the check and gap. The session recovery note is queued after the stop commits.
If it cannot be queued, Runs explains why.

Look for `event=inspector_snapshot_retry` in the daemon log. The
`inspector_unit` refusal and `command_action_required` event include
`gapId`, `check` (for example `merge_base` or `synthetic_parent`),
`synthetic` and `headMoved`. The last field compares the current checkout
HEAD with the sealed HEAD, excluding the synthetic commit. A value of
`null` means the comparison was unavailable. These diagnostics omit file
contents, paths, diffs and replies.

Before each reviewer starts, Local Inspector reads earlier findings' locations
from the captured worktree. It supplies audited line or file-absence evidence
where available. A reviewer who cannot verify a fix leaves the finding open.
If a reviewer cites invalid proof to close a finding, Inspector retries just
that reviewer once with fresh evidence. A second rejection keeps the merge
on hold. Only Inspector can provide the required audit from its own review call.

Inspector can ask a unit for one correction per frozen snapshot if the reply
is invalid JSON, fails the unit schema, mismatches its assignment, cites
unverified evidence or contradicts a finding by claiming it was resolved.
A reviewer must make a repository query of its own. Citing only a read
supplied by the daemon fails the evidence check and uses the same correction.
The extra call spends the existing work and retry allowance.

Blank or whitespace-only strings in place of findings, resolutions, questions
or interactions still fail validation. They count as empty only when deciding
whether a correction is safe. A clean replacement cannot erase a finding
on a changed path or a question tied to an assigned item.
Resubmit also preserves findings and assigned questions from a failed correction.
Inspector stops for operator action if it cannot safely preserve a reported
issue or obligation, or if the correction fails. The merge stays on hold.

If the daemon restarts during a call, Inspector confirms that the old worker
has stopped and checks the frozen review inputs and sealed receipts. It keeps
the verified work, runs the interrupted unit again with a new call ID and
continues with any remaining units. A reply without a sealed receipt still
counts toward spend and cannot decide the review. The replacement uses the
existing call and retry allowances and leaves the deadline in place.

Inspector can automatically restart a unit once per snapshot. A second
interruption or a failed safety check keeps the merge on hold. Runs names the
failed check. For an unchanged review with a verified checkpoint, use
**Resubmit** to continue. A restart never waives the required review.

After a stop, **Resubmit** on the same snapshot can continue at the first
unfinished unit. Inspector rechecks the earlier receipts and their original
audits, including the instructions for any correction already spent. Resubmitting
does not grant another automatic correction for that unit. A change to the head,
publication tree, base, repository snapshot, review plan, prompt, supplied
evidence, prior findings or reviewer settings requires a full review. Only a
complete verified review can pass. Older checkpoints created before this
capability remain local to the original attempt.

For diagnosis, look for `event=inspector_unit` in `daemon.log`. The entry
identifies the unit role, decision, reason and reused and retried counts.
On a stop, `check` names the refusing gate. For example,
`no_correction:unverified_obligations` means the worker detected a possible
issue in a malformed reply. `no_correction:correction_limit` means the unit
already spent its correction. `parsed=true` means the reply passed the unit
schema. With `parsed=false`, finding, gap, resolution and interaction counts
are unknown (`null`). Assignment failures also name the assignment check
and give expected and received counts. A restart reports
`workload_interrupted` or `unsealed_return`. Reused counts include reviewed
units and syntheses, excluding inventory pages. The log omits prompt and reply text,
repository paths and tool arguments.

An ordinary review can finish in one call.
Larger changes use serial calls and a final cross-file review. The Command timeout
applies to each workload. The first response spends one execution for the
entire operation. Extra calls can increase elapsed time and provider cost.

**Runs** shows reviewed units, synthesis steps, open gaps, retries, the next
attempt, elapsed time, input estimates and known spend. A wait releases both
scheduler slots. The daemon rechecks the frozen evidence and continues on the
same attempt after interruption. Ordinary gaps need no operator decision.
Blocking findings request a repair. A missing Git comparison gets one retry,
then a request to restore the inputs. Neither a request for evidence nor a
skipped review qualifies for the GitHub review replacement. Turning off either preview, Inspector or Local review,
or withdrawing Commands permission, keeps the merge on hold. Restore access
before retrying. If no repository snapshot was captured or the automatic
allowance expired, submit fresh evidence. See [recovery limits](repository-review-workloads.md#automatic-recovery-limits).

If a Claude Code login expires too soon, **Runs** shows the hold while Inspector
waits for a login that can cover the next step. The daemon checks every minute
for up to 25 minutes and can resume the same submission automatically. Open
Claude Code or use `/login` to renew sooner. If the wait ends without a usable
login, the hold remains and Runs asks for a fresh submission. See
[Local Inspector login recovery](repository-review-workloads.md#local-inspector-login-recovery).

### Local review replaces the GitHub round

No-Mistakes Review version 23 places the Local Inspector last before the Pull Request action
and keeps version 22's Inspector completion gate. With Local review on, the gate after the pull
request is a check, not a review: it completes the run when the submission's Local Inspector
attempt **passed** (not skipped) and the open pull request's head has the Git tree that review
read, on the base branch it compared against. The match is by tree and base, not by commit, so a
re-created commit with the same tree still matches. No remote model call runs and nothing is
posted, so no Inspector findings send the session back to push a repair. In the end-to-end spec
`e2e/specs/local-review-gate.spec.ts`, run against a fake GitHub that starts one CI run per new
pull request head, the reviewed change reached GitHub with one push and one CI run; a later push
with different content started a second run and took the GitHub path. The Completion tab says
**Reviewed locally** and lists the Local Inspector's findings, and the gate's
`inspector_gate_clean` event records `path: "local"` (or `"github"` on the GitHub path).

The GitHub Inspector still sweeps the pull request for state, head, checks, CodeRabbit
follow-up, the stack lifecycle and Shipping. For a matched head it starts no review, answers no
thread and posts nothing. Under a Live Inspector it records the head with review posture
`local`; in Dry run, or in a repository not on its list, it records the current posture, so Dry
run never produces a `local` head. Switching to Live records `local` on the next sweep, again
without a GitHub review. The workflow manager owns the match, and the gate and the worker both
ask it.

Every other head keeps today's GitHub review, so no pull request silently loses review:

- a later push whose tree differs, such as a CI repair or a conflict merge. The gate waits on
  `head_mismatch` for a full workflow round as it always has;
- a run whose Local Inspector stage skipped, failed or blocked, and any workflow version
  without the stage, including bindings pinned to version 22 or earlier;
- a pull request opened outside a workflow.

A repository holding the Shipping merge grant takes the local path like any other. Shipping
accepts a head recorded `local` as merge provenance while the GitHub Inspector is Live, Local
review is on, and the match still holds for that exact head. See
[It needs the GitHub Inspector, fully on](inspector-and-shipping.md#it-needs-the-github-inspector-fully-on).

A run whose repair budget ends while the Local Inspector still fails stops at `round_limit`
before the Pull Request action, so the gate is never reached and no GitHub review starts for
it. Local Inspector findings stay run data. They are not copied into the Inspections table.

## Local CodeRabbit Command

The `coderabbit` Library Command works in any custom workflow evaluation stage, including
stage groups. No-Mistakes version 22 adds it after typecheck/test/lint and before Personas.
Bindings keep their published version until explicitly upgraded. Earlier versions and other
built-ins are unchanged.

Either `.coderabbit.yaml` or `.coderabbit.config.ts` in the repository root enables it, unless the
YAML turns it off:

```yaml
reviews:
  auto_review:
    enabled: false
```

With neither file, or with that opt-out, the check skips with a warning and starts no CodeRabbit
process. Invalid, ambiguous, oversized or unreadable YAML also skips and displays a configuration
error. Mission Control does not fetch inherited settings. Only a run whose pinned graph contains a
CodeRabbit check captures this snapshot. Submission capture freezes the decision; retries reuse it
and new submissions refresh it.

The CodeRabbit Command starts with `coderabbit review --deep` by default. In **Library > Commands >
CodeRabbit**, edit the machine-wide command or set a command for an individual repository under
repository tuning. Use `coderabbit review` for a standard review. The editor also accepts `--fresh`
and optional focus text after `--deep` on accounts where CodeRabbit supports it. Clear the field
to inherit the machine-wide command for a repository or restore the built-in command globally.
Mission Control adds the structured output, severity gate, and committed comparison flags shown
in the preview. It freezes the effective command with the comparison for retries.

Repository tuning also selects a base ref and severity (default `major`, including critical).
The locally observed `origin/HEAD` supplies the default base. If it is unavailable, set an
explicit base in Library.

The default allowance is **10 executions per workflow run**, shared by all CodeRabbit nodes.
CodeRabbit nodes in the same run take turns. A scheduled retry has priority over queued
CodeRabbit nodes, including during backoff, so it can use the returned slot.
Granting more repair rounds or fully restarting an Inspector-only repair starts a fresh count;
ordinary repair rounds do not reset it. The default hard timeout is 45 minutes.
Exhaustion before a node starts reviewing skips with a warning above the pipeline for that
round, even if the tool is unavailable. A node whose latest non-skipped review execution in
this run remains incomplete blocks on exhaustion, including on a fresh submission. It cannot
earn approval by spending its allowance.
A later complete review clears that condition. To recover from an exhausted incomplete review,
explicitly raise the allowance in Library > Commands, then submit a new round to capture it.
Retrying the same submission keeps its frozen allowance. YAML-enabled reviews with
remaining allowance require Commands permission, repository Trust, CodeRabbit CLI >=0.9.1,
and stored authentication under the daemon's effective `HOME`. Unavailability, authentication
or vendor-wait problems block with an error and a **Settings > Setup** link. If the check
supervisor times out before starting CodeRabbit, the review keeps its allowance and the run
asks you to retry when the machine is less busy. A review that ran but
returned a result Mission Control cannot accept blocks with an error that points at the attempt's
retained output instead, since Setup would show a healthy CLI. Neither spends a repair round or
sends code-fix instructions. Correct the problem and explicitly retry. No install, login, CLI
update, remote-ref fetch or paid-credit continuation happens automatically.

When the provider explicitly marks an error as `errorType: connection` and `recoverable: true`,
Mission Control automatically retries the same step and captured comparison, up to three total
attempts. The delays are 30 and 60 seconds plus up to 50% jitter; a longer vendor wait takes
precedence, including a deadline extended by another node after the retry was scheduled.
Pending retries survive daemon restart. The shared allowance reserves a slot during execution
and returns it when the runtime reports an infrastructure failure (including worktree hand-back)
or the provider confirms a recoverable disconnect. A launched review with missing completion,
authentication, usage or credit errors still spends its slot. This accounting is local to
Mission Control. Retries never authorize extra vendor credits. Reaching the retry limit retains
the connection cause and asks the operator to inspect output and retry after connectivity
recovers. A heartbeat or partial review never satisfies the gate.

CodeRabbit reviews the same commit as the other Commands. An uncommitted submission is reviewed
through its review snapshot, a commit of exactly the captured publication content parented on HEAD, so a ship
task that has not committed yet is reviewed rather than refused. The `.coderabbit.yaml` that
gates the review is the one in that commit; an ignored, uncommitted YAML blocks with a
submit-again remedy rather than reviewing under a configuration the review cannot see. A dirty
submission captured before review snapshots existed also blocks with a submit-again remedy, not a
Setup link. The first successful comparison pins the full reviewed head, configured base,
resolved base tip and merge-base. If resolution fails, correct local refs or base-ref tuning and use Retry on the
same submission. Later ref movement cannot rewrite a successfully pinned comparison. Reviews run
in the existing commit-pinned supervised lease with `review --agent --gate <severity>
--committed --base-commit <merge-base>`.

A repair round can reuse the same node's latest non-skipped review execution in the run when it passed
with zero findings and the pinned comparison is identical. The pass cites the original attempt
for downstream Personas and spends no execution allowance, even after the allowance is
exhausted. A changed head, base or review
configuration requires a fresh review, as does an explicit `--fresh` command. Reviews with
findings, incomplete reviews and skips never supply a reusable pass. A refusal before the
review starts leaves previous review evidence available once the preflight problem is fixed.

A complete gate, explicit full coverage and matching exit code pass or return findings for
repair. A review can also finish with findings CodeRabbit could not verify (CLI 0.9.5). Its
`complete` event then reports `gate.status: incomplete` and an `unverifiedFindings` count, beside
`unverified_finding` events that carry a file, line range and comment but no severity. Verified
findings decide that review exactly as they decide any other: at or above the severity threshold
the Command shows **Changes requested** and the owning session receives the verified findings
to repair. A stage with change requests and no failures shows **Changes requested**. An operationally
incomplete review or CLI error shows **Command failed to run** with its recorded cause, including in
the compact headless Inbox. When multiple CodeRabbit checks need attention, the Inbox names each
check alongside its status and any recorded cause. A stage with any failed member shows **Failed**.
Historical errors keep their original Inbox labels and Runs attempt headers. If no verified finding
reaches the threshold and some findings could not be verified, the review passes **with a warning**.
The run card shows **Passed with warning** and says how many findings could not be verified, with
stronger wording when nothing was verified. No execution is spent on a retry. Unverified findings
are for the operator only. They are retained in
the findings stream as `unverified, may be wrong` rows, listed in a labelled block on the card, and
never counted toward the gate or the threshold. They never start a repair round, and they are kept
out of everything the owning session or a Persona reads: the verdict, its summary, the check evidence,
the repair packet, the command output tail, the retained output the session can read through
`read_workflow_command_output` (see above), and the run detail it reads through `get_workflow_run` and
`list_workflow_runs`, which omit the unverified count, titles and warning, and replace any incomplete
diagnostic that speaks of unverified findings (a count that disagrees with the events, a rejected record)
with "did not complete consistently; the cause is recorded for the operator", wherever it appears in
the record. The same view applies to any
request that cannot show it is the dashboard, on every `/api/workflow-runs` route and on retained output
reads: only a same-origin browser request without the machine token or an agent credential is served the
full record, so calling the API directly, with a token or with nothing at all, shows a session no more
than the tools do. This is a context check, not authentication, and its limit is deliberate: the daemon
has no operator credential for a page that refreshes, so a program on the same machine that forges a
same-origin browser request is served the dashboard's view. The operator chose that over a desktop-shell
credential (which would hide the findings from a plain browser) or never serving them. The private shell
channel the daemon uses for decisions is single-use per click and does not fit a read. The guard on a CodeRabbit attempt's raw stdout does not depend on the parsed unverified
count and reads the stream as JSON the way the parser does, failing closed: a stream is served to a
session only when every line is a JSON record and none is an unverified finding, so a record Mission
Control rejected, whatever its spelling, stays operator-only too. The
dashboard and the raw stream stay intact for the operator.
They are also not reused as a clean review on a later unchanged head. An unverified finding is
accepted only in the documented shape: `verificationUnavailable: true`, a file, both ends of its line
range and a comment, and no severity. A gate-incomplete completion must also report its verified `findings`
count and list its `reviewedFiles`; without either it stays incomplete. The command output tail a session or
Persona reads is projected onto approved fields of the two record types a repair needs (a finding's
severity, file, lines, title, comment and instructions, and the completion's status and gate counts);
unknown events, other properties, nested objects, `message` text and stderr are dropped by construction. A record missing a line, or carrying a severity, keeps the
review incomplete with a diagnostic naming that defect. The review is accepted this way only when the
completion is otherwise consistent: `completed` outcome, coverage agreeing with the pinned
comparison, not reused, `unverifiedFindings` equal to the number of events, the gate threshold and
blocking count matching the verified findings, no error, authentication, usage or rate-limit event,
and an exit code the CLI defines (0, 1 or 2). Mission Control does not retain the CLI's exit code,
so it could not be read from the operator's history. By operator decision the requirement is to handle
the exit code without needing to know it, and a narrower rule would re-block the very review this accepts. Verified findings alone decide pass or fail, whatever the code was, and the
observed code stays on the recorded outcome (`exit N` on the card) so a later look can settle it. A
completion that fails any condition stays incomplete. The CLI reports coverage in one of two shapes: CLI 0.9.1 prints an unreviewed-file count,
which must be zero, and later CLIs print the list of reviewed files instead. Mission Control never
trusts that list on its own word. Before the review starts it lists the pinned comparison's changed
files with `git diff --name-status --no-renames <merge-base> <head>`, and the list must name every
path that exists at the head and nothing outside the comparison. A deleted path, or the old side of
a rename, may appear but is never required. Missing completion or coverage, reused review,
incomplete coverage, contradictory output, semantic limits or lost findings storage block, and each
says its own cause: no completion event (with the process exit code), a review the CLI reported
as failed, N changed files left unreviewed, an earlier review reused, a gate that was incomplete
for a reason other than unverified findings, an unverified count that disagrees with the events,
a vendor rate limit, authentication, usage or credit, action-required, connection or other error event (each worded separately), a gate threshold, blocking count, findings count or exit code that disagrees with the parsed findings (each named separately), a no-change result that disagrees with the pinned comparison, or coverage that disagrees with the pinned comparison. These diagnostics carry numbers and fixed
wording only, never the CLI's own message text. Raw-log truncation alone does not invalidate independently retained findings.
Run detail shows comparison provenance, severity counts, remaining allowance and diagnostics.
**Load findings** pages the complete retained normalized findings, including advisory severities;
the attributed `read_workflow_command_output` tool uses the same bounded authorized reader.
Personas receive compact upstream evidence, not an assertion that they read the whole artifact.

Repair instructions require the owning session to read all retained findings and verify each
claim before changing code. Valid repairs are committed for a new submission. A false positive
requires an explicit operator decision through the existing node-disable/recovery controls;
clearing vendor findings or silently lowering severity does not earn approval. This local CLI
review is independent of [GitHub CodeRabbit follow-up](inspector-and-shipping.md#coderabbit-follow-up).
It does not fetch PR summary comments or cloud pre-merge checks. Enable **Follow up on CodeRabbit
comments** in Settings > Shipping to have eligible Foreman sessions assess those errors and
warnings as well as inline review findings; YAML enablement alone does not enable that setting.

On the Workflow runs page, press **Esc** to return to the selected run’s bound session.
An open overlay closes first. When a text field has focus, the first press leaves the field.
Runs whose bound session is no longer available stay on the Runs page.

## Give a Persona read access to the submitted checkout

**Persona repository access** (`persona-repository-access`) is on by default; it is listed under
**Settings > Feature flags > Advanced**. It grants nothing by itself: every Persona starts at **No
repository access** until you choose otherwise. In Library, open the
Persona, choose **Read-only repository access**, and save the setting. Publish your workflow
and bind the new version to use it. New and duplicated Personas default to **No repository
access**, including copies saved during an edit conflict. Grant read access to the copy if
it needs the checkout. A built-in
Persona stores its local access override separately from its shipped guidance. Version History
shows the permission frozen at publication and identifies older snapshots as outdated.
After a lost publish response, **Retry publish** shows the original draft revision and sends
the same request ID. The dashboard saves both before sending the request, so the retry is
available after reloading or reopening the dashboard in the same browser profile.
The daemon returns the version it originally selected, even if another
editor has since changed the draft or published a different grant. After the retry succeeds,
choose **Publish** to publish a changed draft or grant with a new request ID. Clients that omit
the ID can publish a draft revision once or retrieve its sole published version. If multiple
versions already exist for that revision, the API returns HTTP 409. Publishing a changed
grant at the same draft revision requires a fresh request ID.

Submitting starts an asynchronous capture. Once the submission is captured, later changes to
the worktree cannot affect its review. Runs labels each repository query with the snapshot it
read. Expand a query to see the full digest alongside its returned paths and ranges, including
queries from earlier rounds. The panel also shows denials and truncation. Ranges use an exclusive upper bound.
A blocked review can be retried against its original captured checkout.
[Repository review workloads](repository-review-workloads.md)
