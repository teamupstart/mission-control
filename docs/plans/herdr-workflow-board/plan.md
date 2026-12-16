# The workflow board in the Herdr app

Status: in progress on `feat/herdr-app-headless`. Ships with Headless mode (`headless-mode`), as
every Herdr app panel does; see [Mission Control in the Herdr app](../../herdr-app.md).

## Goal

A person following a task's after-work run from the Herdr app can see, without hovering or opening
the dashboard:

- which stage is running, and the parallel steps inside every stage;
- which steps passed, failed, errored, were carried or are waiting;
- the round the run is on, out of its budget, and what happened in every earlier round;
- why a step failed, with the tail of its command output or the reviewer's summary;

and can act on a stuck run from the same place: rerun an errored step, retry the run, grant more
rounds, open the worker's session, or cancel.

## Decisions (from the operator, one question at a time)

| Question | Decision |
|---|---|
| Where it lives | Both: a dense tree in the Sessions row, and a detail pane |
| Rounds | Full history: every round's stages and steps |
| Look | Hybrid: a monospace tree in the row; a rounds × stages grid in the pane |
| A failed step | Reason, output tail, and actions |
| Actions | Retry run, Grant rounds, Open session, Cancel, Rerun one step |
| Sequencing | All at once, in reviewable commits |
| The pane opens | As a split beside the worker's terminal; a second click focuses it |
| Inline density | Every stage fans out every step |
| Rerun scope | Errored steps only (see below) |

### Why "Rerun one step" reruns errored steps only, through the existing retry

A failed check or reviewer is not a resting state. Its fail edge into Session's
`return_for_changes` parks the round at once (`engine.ts` `advanceStructure`): the run moves to
`waiting_for_session / persona_feedback`, queued siblings are cancelled, and
`scheduleWaitingDelivery` sends the failure to the agent. The repair round then reruns the graph from
Session anyway. Receipts are immutable per (submission, edge) and joins are never recomputed, so
superseding a fail verdict would need invalidation the engine does not have.

An infrastructure error is the one resting failure: the run is `blocked`, its submission `failed`,
and nothing is delivered. `POST /api/workflow-runs/:id/retry` already accepts `nodeAttemptId`
(`manager.retry`) and reruns that step in the same round (attempt + 1, no round spent), including a
session action whose session went away or whose packet was refused. **Rerun step calls that route
with the step's attempt id.** No new engine path, no second retry transaction. Like every manual
retry it also re-queues any other step whose latest attempt errored, because the round cannot
advance past an errored step; in practice a blocked run has one.

## What changes

### 1. Shared, browser-safe (`src/shared/`)

- `walkWorkflowStages(detail, submissionId = null)`: walk a chosen submission. Every existing caller
  passes nothing and keeps the latest.
- `workflow-run-board.ts`: `workflowRunBoard(detail)`, the board's one view model, and its Zod
  schema. One column per round (its last segment), each with the walker's stages and members, and per
  step: `nodeId`, `attemptId`, `kind`, `tone`, `label`, `reason`, a verdict summary for a reviewer,
  the attempt's command artifact for a check, and `rerun` (the latest round, an `error` attempt, and
  `retry` among the run's recovery operations). Run-level actions are read off
  `run.recovery` (`retry`, `grant-rounds` with `grantRounds`, `cancel`). The pane decides nothing the
  daemon has not decided.

### 2. Daemon

- The inbox's `run` block gains `runId` (optional and additive), so a row can name its run.
- Two token-carrying reads under `/dispatch` (Headless mode, loopback, token), in
  `src/server/home-dispatch/workflow-board.ts`:
  - `GET /dispatch/workflow-runs/:id/board`: `workflowRunBoard` over the manager's run detail.
  - `GET /dispatch/workflow-runs/:id/attempts/:attemptId/tail`: the last lines of the step's
    retained command output, read by a new `CommandArtifacts.readTail` that reads the final bytes
    (one bounded read, UTF-8 aligned) rather than paging 2 MiB through curl. Its answer is
    `WorkflowStepTailSchema`.
  - Both are entries in `HOME_DISPATCH_ROUTES`, the `/dispatch` inventory in
    `src/shared/home-dispatch.ts`, with canned replies in the fake daemon
    (`test/helpers/home-dispatch-fakes.ts`).
- Actions stay on the dashboard's own routes with no token: `retry` (with or without
  `nodeAttemptId`), `grant-rounds`, `cancel`, and `POST /api/sessions/:id/focus`.

### 3. The Herdr app panels

- **Sessions row.** The folded line, round pips, circles, arrows and hover popover are replaced by a
  monospace tree, always fanned out once unfolded:

  ```
  No-Mistakes · Round 2 of 5 · Review 2/4        ⧉
  ✓ Checks
  │ ├─ ✓ typecheck
  │ └─ ✓ unit tests
  ⠹ Review
  │ ├─ ⠹ Security reviewer
  │ ├─ ✕ Test reviewer          failed
  │ └─ · Docs reviewer
  · Ship
    └─ · Prepare PR
  ```

  The spinner is a native `.frames` braille sequence, never a timer. Tones use the theme's
  `done`, `working`, `blocked` and `dim`. The fold rule stays: a run that fails or needs the person
  unfolds by itself. A click on the head line opens the board.
- **The board pane** (`mission-control-workflow`), a mod pane split to the right of the worker's
  terminal (`pane.split {pane, direction: "right", mod, props: {runId, taskId, session}}`), named
  after its run so a second click focuses it instead of opening another. It polls the board every
  2 s while the window shows and stops while hidden. Top: Workflow, status, `Round N of M` with a
  meter. Middle: the grid, rounds as columns and stages as rows, each cell a segmented bar with one
  segment per parallel step; the current round is outlined. Bottom: the selected round's stages
  fanned out as in the row; selecting a step shows its reason, its output tail or verdict summary,
  and its actions. Footer: the run's actions, drawn only when the daemon offers them. Cancel asks
  once more in place ("Cancel the run? Yes / No").
- The install writes the new mod, and Setup counts it in "installed".

## Tests

- `test/workflow-run-board.test.ts`: rounds, carried steps, the current stage, `rerun` only on an
  errored attempt in the latest round with `retry` offered, actions off `recovery`.
- `test/workflow-stage-status.test.ts`: the walker reads a chosen submission.
- `test/command-artifacts-tail.test.ts` (or the existing artifact test): the tail is the last bytes,
  UTF-8 safe, refused for pruned or unavailable output.
- `test/home-dispatch-workflow-board.test.ts`: both routes, 404 for an unknown run, the flag gate.
- `test/herdr-panels-sessions.test.ts`: the tree's lines and glyphs, the fan-out, the open call.
- `test/herdr-panels-workflow.test.ts`: the grid, selection, each action's request and body, the
  confirm, polling stops while hidden, an older daemon reads "Update Mission Control".
- Install tests count the new mod.
- `e2e/specs/herdr-workflow-board.spec.ts`: a real daemon with a run blocked on an infrastructure
  error; the generated board mod, driven through the panel harness against that daemon, shows the
  round, the errored step and Rerun step, and Rerun step posts `retry` with the step's attempt id.
- `herdr-app check` passes on every generated mod.

## Docs

`docs/herdr-app.md`: the Sessions tree, the board pane, and the two routes in "What the panels call".
