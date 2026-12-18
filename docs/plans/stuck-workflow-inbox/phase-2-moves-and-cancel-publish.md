# Phase 2: Recovery moves and Cancel and open PR

## Outcome

Every run with a verdict has one ordered list of moves that the card, `get_workflow_run` and
headless all read. A new `cancel-and-publish` route cancels the run, detaches the binding, and
hands the agent the existing PR stage packet with the session's own PR skill. Agents can call it
through MCP. Every recovery move records who ran it and from where.

## Entry criteria

Phase 1 has merged: the verdict, the projector and the flag.

## Scope

- `workflowAttentionMoves(detail, facts)` in `src/shared/workflow-recovery-moves.ts`. It reads
  the verdict from `detail.summary.attention`, and `facts` carries `publishable` and
  `canMessage`.
- The `publishable` summary fact, computed by the projector.
- The manager operation `cancelAndPublish`, its route and its MCP action.
- The durable PR handoff: the `workflow_publish_handoffs` table and `PublishHandoffRetrier`.
- The `recovery_move` attribution event on every recovery route, and its timeline line.

**Non-goals:** the Inbox UI, notifier changes, alerts, headless route changes (Phase 5 consumes
this builder).

## Repository findings

- **`recoveryChoicesFor` is limited today.** It covers `blocked` runs only, returns null while
  preparation recovery is pending, and marks capture moves dashboard-only through
  `dashboardOnlyReason`.
- **Skip judge has no typed move.** `judgeSkipChoice` claims no typed action runs it, but the
  Runs page uses `set-nodes-disabled`.
- **The PR renderer is reusable.** `renderPrHandoff(input)` (`src/server/workflows/feedback.ts`)
  takes an optional `reviewedPullRequest`. `preparePr` (`manager.ts`) shows how to resolve
  `requireSkill(session, PULL_REQUEST_SKILL)` and the binding's repository slot.
- **The store can record a reason.** `store.archiveBindingAndCancel(id, now, endedReason?)`
  writes `ended_reason` when one is given.
- **The MCP action map.** `WorkflowActionRequestSchema` and `workflowActionPath` live in
  `src/shared/workflow-mcp.ts`. The handler in `src/server/workflows/mcp.ts` proxies to the
  route in process, and `src/mcp/server.ts` describes the tool.
- **No dirty-tree helper is exported.** The probe is inline in
  `src/server/workflows/unchanged-repository.ts`.

## Implementation steps

1. **Write `workflowAttentionMoves`.** It is a superset of `recoveryChoicesFor` for blocked
   runs: same ids, labels and order, so existing callers are unchanged. It adds moves for the
   other classes, following the source plan's inventory:

   | Class | Moves |
   | --- | --- |
   | Owed | Resubmit, Continue, Tell it to push |
   | Stall | Continue, Tell it to push, Prepare PR, Recheck Inspector, Retry or override readiness, Resubmit |
   | Failed | Run again, Tell it to open a PR |

   It also adds these to every class:
   - **Skip judge** as a typed `set-nodes-disabled` move;
   - **Mark delivered / Discard** for `delivery_uncertain`;
   - **Settings links** from a per-phase map placed beside `BLOCKED_PHASE_CLAUSES`;
   - **Cancel and open PR**, or **Cancel run**.

   Each move carries an `input` field, `grant-count`, `evidence-packet` or none, for the card.
   Do not change `recoveryChoicesFor`'s `ask`. Phase 4 owns that.
2. **Add the `publishable` fact.**
   1. Extract `isWorkingTreeDirty(root)` from `unchanged-repository.ts` into
      `src/server/git/working-tree.ts`.
   2. The projector computes `publishable` for runs with a verdict on the tick, rate-limited per
      run (60 s TTL, like the unpushed observer). It is true for unpushed commits or a dirty
      tree.
   3. It is stamped on the summary, and added to the projector's change comparison from
      Phase 1, so a flip republishes the run and the card's label follows within one tick
      after the TTL.
   4. The label is advisory. Step 3 makes the server probe again before it decides.
3. **Write `cancelAndPublish(runId, {requestId, publish})`** in the manager. The server alone
   decides whether to publish. `publish` defaults to true. The card sends `{requestId}` only,
   and only an explicit `publish: false` opts out.
   - It resolves the live session and binding. It is refused when the binding is not active.
   - It probes the checkout at request time, through `readUnpushedCommits` and
     `isWorkingTreeDirty`, rather than trusting the cached fact. If `publish !== false`, the
     probe finds work, and `canMessage(session)` holds, it renders the PR packet with a fixed
     Mission Control preface (R2.2). The preface says the operator cancelled the run and
     detached the workflow, that the workflow no longer owns publication, and that the agent
     should push, then open or update the PR with the skill.
   - It calls `archiveBindingAndCancel` with `operator_cancel_and_publish` when publishing, and
     `operator_cancel` otherwise (P1). Append both to `WORKFLOW_RUN_ENDED_REASONS`, which is
     append-only.
   - **Durable handoff.** In the same transaction as the archive, it writes a
     `workflow_publish_handoffs` row:
     - the run id, the `requestId` (unique), the session id and the `noteKey`;
     - the rendered packet, or none for a plain cancel;
     - the outcome (`none`, `pending`, `queued` or `abandoned`) and the attempt count.

     Add the table with a migration in `src/server/db.ts`, next to its upgrade path. It then
     submits the packet through `PendingTurnManager`'s durable outbox as Mission Control's
     words and marks the row `queued`. A failed submit leaves it `pending`.
   - **Retry owner.** `PublishHandoffRetrier` (`src/server/workflows/publish-handoff.ts`) runs
     on the manager's 15-second maintenance tick and retries `pending` rows. It reads only that
     table and the session registry. It must not depend on the verdict, the projector or the
     binding, because the run is ended and the binding is archived by then. A row whose session
     was evicted, or whose `noteKey` no longer matches, becomes `abandoned` and records a
     `publish_handoff_abandoned` run event. Each attempt is recorded in run history.
   - It is idempotent by `requestId`. A repeat returns the stored outcome, including
     `published: true|false` and the reason.
   - On an already-ended run (P2), it skips the cancel and still detaches the binding and
     publishes.
4. **Add the route** `POST /api/workflow-runs/:id/cancel-and-publish`, with the body parsed via
   `src/server/http-body.ts`.
5. **Add the MCP action (P5).** It is a `runAction("cancel-and-publish", ...)` entry with the
   tool description updated. It goes through the same ownership, Control other sessions and
   `recovery_offer_stale` checks as other actions.
6. **Add attribution.** A helper `recordRecoveryMove(runId, {move, actor, surface})` runs on
   every recovery route: resubmit, retry, grant, skip, prepare-pr, recheck, readiness, delivery
   resolve, cancel and cancel-and-publish.
   - `actor` and `surface` come from the request's existing MCP and surface headers. A dashboard
     request with no header is `operator` with `runs`. The Inbox sends `surface: inbox` from
     Phase 3.
   - The run timeline renders the event as one line.
   - It records only while the flag is on, so nothing changes with the flag off.
7. **Update `docs/workflows.md`:** the moves, Cancel and open PR, the MCP action list and
   attribution.

## Tests and verification

- `test/workflow-attention-moves.test.ts`:
  - blocked parity with `recoveryChoicesFor` across the inventory;
  - the owed, stall and failed lists;
  - the Cancel run relabel for a run that is not publishable or a session that cannot take
    messages.
- In-process HTTP, `test/workflow-cancel-and-publish.test.ts`:
  - it archives only this binding;
  - the queued packet names the session's resolved PR skill command;
  - it is idempotent;
  - plain cancel queues nothing;
  - a failed run takes the P2 path;
  - MCP reaches the same route, and a non-owner without Control is refused.
  - a stale **Cancel run** label on a tree that has gained commits still publishes;
  - a failed submit leaves a `pending` row that `PublishHandoffRetrier` delivers after the
    binding is archived, and abandons when the session is evicted.
- Projector: a `publishable` flip republishes the run, with no verdict change.
- Attribution: every route records `recovery_move` with the right actor and surface while the
  flag is on, and records nothing with it off.
- **E2E**, `e2e/specs/workflow-recovery-attribution.spec.ts`, with the flag on and a blocked run
  seeded through `e2e/fixtures/round-limited-run.ts`: a Runs-page move on the run draws one
  `recovery_move` line on its timeline, naming the operator and the Runs page.
- Commands: the focused `node --test ...` files, `npm run build`, then
  `npx playwright test e2e/specs/workflow-recovery-attribution.spec.ts`, `npm run typecheck`,
  `npm run lint`, `npm run konsistent`.

## Exit criteria

- With the flag on, `get_workflow_run` returns `workflowAttentionMoves` for runs with
  attention.
- The route and the MCP action work end to end in tests.
- With the flag off, the route and the MCP action answer 409 `feature_disabled`, no
  `recovery_move` is recorded, and behaviour is unchanged. The only always-present additions are
  the empty `workflow_publish_handoffs` table and the extracted dirty-tree helper.

## Downstream handoff

- The move shape (`id`, `label`, `request`, `input`, `link`, `mode`) and the route contract are
  fixed for Phases 3 and 5. Callers send `{requestId}`, plus `publish: false` only for a
  deliberate plain cancel.
- `publishable` stays on the summary.
- Phase 5 reuses `recordRecoveryMove` with `surface: "headless"`.

## Cross-phase audit

- Checked against Phase 1's `stopKey`. The move list's identity is the same `key`.
- Phase 3 is the only renderer of `input`.
- Phase 4 changes `ask` and leaves this builder alone.
- Revision 3, after review of the planning PR:
  - `publishable` joins the projector's change comparison;
  - the server owns the publish decision with a fresh probe;
  - the PR handoff gains a durable table and a retrier that does not depend on the verdict;
  - attribution is gated on the flag;
  - a timeline E2E spec is added.
