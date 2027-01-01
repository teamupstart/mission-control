# Workflows, personas, actions, and ensembles

The workflow system turns a repeatable review or delivery process into durable runs. A
workflow has versioned definitions and nodes. Nodes can invoke a persona, run a check, or
perform a session action. The [workflow manager](../src/server/workflows/manager.ts) owns
run orchestration and recovery; its [store](../src/server/workflows/store.ts) owns the
durable workflow records.

The machine policy `skipPassedJudges` defaults to true. At claim time the engine looks up the
latest executed, completed verdict for the same Persona node in an earlier round of the same
run. Only a pass is reusable: an explicit recheck that fails supersedes an older pass even if
reuse is enabled again. The engine records a completed attempt with `reusedPassAttemptId` and
atomically emits the usual pass receipts without a model call. The original attempt remains
the authority, including after daemon recovery; no second pass ledger is stored. Runs resolves
that reference to display the original round. Checks and Session actions continue through
their existing execution paths.

<a id="judge-policy-inheritance"></a>

Ordinary new bindings capture the version's [per-judge repair limits](workflows.md#per-judge-repair-limits)
policy (or the application default when an older authored version has none).
Legacy bindings saved without a judge policy keep ordinary repair behavior.
Reattached bindings and sibling repository bindings inherit the anchor binding's policy,
including an absent policy.

The engine counts distinct earlier rounds in which the same Persona node returned a failing
verdict since the latest attachment. The initial failure can request a repair. Failure after
the configured number of repairs triggers the exhaustion action.
A skip records the original verdict alongside an effective pass receipt and is carried through
later repairs. Both the count and the skip use `attachment_start_round`. A changed HEAD or
tree advances `review_start_round` for reusable proof while leaving repair limits in force.
Reattachment advances both rounds. A pause withholds the receipt until the operator disables that judge for this run
or cancels it. The attempt record is the durable source of the skip or pause, including when
the daemon restarts between finishing the attempt and advancing the graph.

A Persona node with `recheckAfterRepair: true` bypasses pass reuse. The optional flag survives
stage edits and publication beside the Persona snapshot; omission preserves legacy behavior.
Documentation Review enables it for every judge.
Reuse also requires the current directive to match the earned attempt's snapshot, including
revision, timestamps, and text. This applies changed feedback once without making an unchanged
directive force perpetual rechecks; removing and recreating a directive cannot revive a pass
from its earlier revision sequence.
A Persona node also carries an optional `executionOverride` - one explicit
`{ runner, model, effort? }` choice made by the workflow rather than by the reviewer. The
override lives on the node in both the draft and published graph JSON, is frozen beside the
Persona snapshot at publish rather than folded into it, and is absent when the node inherits,
so no migration touches an existing graph.
[`resolveWorkflowNodeExecution`](../src/server/workflows/personas.ts) composes it over
`resolvePersonaExecution`, which keeps the app and environment fallback ladder in its
existing single owner and leaves every non-workflow Persona caller unchanged.
Effort, on the override and on the Persona, uses the shared `THINKING_LEVELS` vocabulary and
is checked with `personaEffortLevels`, which reads the same `launchEffortLevels` capability
table sessions and tasks use. An unsupported override level is an `unsupported_effort` graph
diagnostic rather than a parse failure, so stored graphs stay readable. The Persona's own
`effort` is frozen into its snapshot only when set, so a Persona with none publishes
byte-identically to a pre-effort version.

Personas and session actions are editable catalogs managed by
[`personas.ts`](../src/server/workflows/personas.ts) and
[`session-actions.ts`](../src/server/workflows/session-actions.ts). The repository's builtin
Markdown sources are compiled into generated modules by
[`scripts/builtin-personas.ts`](../scripts/builtin-personas.ts) and
[`scripts/builtin-session-actions.ts`](../scripts/builtin-session-actions.ts), so installed
defaults and operator-managed copies remain distinct.

The [built-in workflow catalog](workflows.md#built-in-workflows) uses the same Check,
Persona, All-pass Join, and Session action primitives as operator-authored workflows.
Published versions remain immutable. Repository Plan Validation includes PR publication;
Local Plan Validation ends without a PR. Documentation Review adds the dedicated documentation
Command and the documentation review roles without a new graph node kind or database table.
Persona calls cannot read checkout files, so document and plan contracts request current
registered text and the relevant unchanged comparison material.

Task workflow defaults resolve through `taskDefaultWorkflowId` in `src/shared/task.ts`, used by
the dispatch form, the Recurring Mission editor, and server task creation. It reads the
operator's per-kind rows (`WorkflowPolicy.kindWorkflowDefaults`, edited in each kind's After
work row under Settings → Tasks) and falls back to `BUILTIN_WORKFLOW_DEFAULTS`, V1's set or V2's, as `builtinWorkflowDefaults` in
`src/server/workflows/config.ts` [decides](workflows-v2.md#make-v2-the-default): Ship defaults to
No-Mistakes Review, Bugfix to Bug Fix Review, Document to Documentation Review, Plan to Plan
Validation, and Scout and Chat to None. A plan pinned to local storage always resolves to Local
Plan Validation. Pipeline always resolves to None. Explicit IDs and null opt-outs win. The map
replaced the single `defaultWorkflowId`, which `StoredWorkflowPolicySchema` migrates into the
Ship row on read (a stored No-Mistakes reads as the built-in), including for settings backups
written before it. `PUT /api/workflows/config` still accepts the old field as a deprecated alias
that sets the Ship row by the same rule, ahead of any Ship key in the same body's map. Each save
also stores `defaultWorkflowId` as the effective Ship row, so rolling back to a build from before
per-kind defaults keeps the Ship choice; this build ignores it whenever the map is present.
Bugfix and Document share Ship's deferred publication, automatic wrap-up, backlog eligibility, and recovery
through the existing registries and `isShippingTaskKind` predicate.

Ensembles coordinate multiple agent attempts and hand a selected result back through
workflow and task seams. The [ensemble manager](../src/server/ensembles/manager.ts) owns
that coordination. The extension surface, strategies, and limits already have their own
authoritative guide: [Multi-agent ensembles](ensembles.md).

For product behavior, see [Workflows, Personas, and session actions](workflows.md). Before
changing persisted IDs, workflow evidence, action adapters, or registries, follow the
[change contracts](agent-guides/change-contracts.md#persisted-identifiers) and
[session-action contract](agent-guides/change-contracts.md#session-actions) rather than
copying their rules here.

## Switching a session workflow

The binding dialog submits a new published version with the id of the active binding it
observed. `WorkflowManager.createBinding` validates the selected version, live session, and
binding modes before `WorkflowStore.replaceBindingAndCancel` takes the database write lock.
The store verifies that the expected binding still owns the conversation, archives it and
any active repository siblings, cancels their active runs, and inserts the new binding in
one transaction. A failed insert rolls the archives back. The manager publishes the old
binding and run changes and the new binding only after the transaction commits. A stale
binding id returns a conflict so another session's workflow is never silently replaced.

## Session loss and review ownership

A binding stores its original task assignment and launch work unit independently of its
session address. Session removal preserves the last address for history. The daemon
archives bindings of completed tasks on task updates and startup. For unfinished work,
the binding picker and the store both require a verified owner. The store checks again
inside the transaction that changes the address and records the previous and next sessions.

Reattachment parks an active run until explicit resubmission. The next round is the first
eligible source of judge passes, checks, coverage and evidence. A changed HEAD or worktree
tree starts the same boundary during capture. Round numbers continue for audit and repair
limits. See [workflow recovery](workflows.md) for the operator steps.

## Runtime continuity

Continue in terminal transfers every active binding of the same native conversation,
including each repository sibling, while preserving binding IDs, published version pins,
repository scopes, active runs, rounds, segments and frozen evidence. An existing capture
finishes before the source stops; new captures wait for verified ownership and reread the
binding. Evaluators may finish immutable work while transport is held.

Only prepared delivery destinations move. Delivered, refused, cancelled and uncertain
packets retain their attribution and acknowledgement policy. A transfer does not authorize
retry, resubmit, a new workflow publication, or manual reattach. Historical delivery observers
follow committed successor links, while ordinary consent and delivery gates still run before
an unsent packet can cross the terminal boundary.

Source removal and first discovery both honor the durable reservation. On definite failure,
the existing orphan policy applies. Unknown launch, ownership conflict or missing proof stays
visible in Sitrep without manufacturing a replacement workflow or agent. Evidence registration
returns a retryable `handoff_awaiting_discovery` refusal until the live successor is verified;
then the existing active Persona binding and issued checkout-scope checks apply unchanged.

### Persona infrastructure cool-offs

The [infrastructure auto-retry preview](workflows.md#workflow-infrastructure-auto-retry-preview)
classifies a timeout or connection error at the Persona call boundary. An exhausted submission
parks with the failed attempt and deadline in the `infrastructure_error` lifecycle detail.
The workflow maintenance sweep revisits due stops and rechecks the binding, submission, and
attempt before reviving. The new attempt and its `infrastructure_auto_retry` event commit in
one transaction. Each dispatch starts one fresh call on the frozen submission. Concurrent
eligible failures share its two retry slots. Once a retry succeeds, an eligible sibling can
use the remaining slot after the next cool-off. A sibling that requires manual recovery
keeps the submission blocked and becomes the target of the recovery offer. Interrupted
Persona siblings can recover their existing operations during the pause, and the submission
stays blocked until the scheduled retry.
Pending deadlines suppress the run's attention projection until it needs manual recovery.
If a newer attempt supersedes the scheduled failure, the automatic claim is refused. The
manual recovery offer names and targets a current failed attempt in the latest submission.
An automatic call that ends in a provider refusal outside the eligible transport classes
retains its failed attempt and diagnostic, including across a restart. Authentication failures
keep the existing credential-repair path. Manual Retry opens a fresh operation with the
ordinary call budget on the same submission.

## Per-Persona repository access

Publication hashes the normalized frozen graph together with the draft revision for idempotence.
Changing a Persona’s access can therefore produce a new immutable version without editing the
workflow. An access-free graph follows ordinary prompt capture and review. A read-enabled
review receives the submitted artifact through its active claim. Node execution overrides,
review-contract corrections, provider retry windows and token exhaustion use the existing
Persona engine. Query metadata is paged separately from the run timeline.
[Repository review workloads](repository-review-workloads.md)
