# Phase 2: Setup task (FR-03 phase 2)

Source: [plan.md](plan.md) section 4.3; index: [phased-plan.md](phased-plan.md). Builder: Jordan. Target merge: 2026-12-18.

## 1. Outcome

One click, from the dashboard or a Claude Code session, files exactly one separate setup task per repository. The task runs the setup skill and ends in a draft pull request on its own branch; without a GitHub origin none is filed or launched (plan 4.3, D8): once steps 1 and 2 pass, Start answers `existing` while one is open, and 503 otherwise. Mission Control never files or launches a setup task while another is open (a requeue may return one to the backlog, where its launch recheck refuses it), never files or launches one while a previous setup run's pull request is still open (plan 4.3 steps 3 and 4), and never lets setup work that reached the default branch outside a pull request pass quietly.

## 2. Entry criteria and dependencies

- Phase 1 has merged: the `repo-setup` flag, `src/shared/repo-setup.ts`, `repo_setup_prompts`, `repo_setup_tasks` and `repo_setup_prs` with `deleteTask`'s copy into it, both routes with `start` answering 503, and the receipts.
- The setup skill itself (Deepak's phase 1 of FR-03, target 2026-12-17) is not a merge prerequisite. Until it is in the catalog, the skill gate refuses with its fix. The end-to-end check with the real skill (section 7) runs once it has merged.

## 3. Scope and non-goals

In scope: steps 1 to 8 below, with the requeue lock and the setup skill gate.

Not here: any dashboard component (phase 3), any `src/modv2/` file (phase 4), the setup skill's content, a git-level push guard for any kind, and a new task kind.

## 4. Repository findings and inherited contracts

- **Task creation.** Every creator ends in `TaskManager.create` (`src/server/tasks.ts`): the dashboard through `createTaskFromDispatch` (`src/server/routes.ts`), home dispatch through the private `fileTask` (`src/server/home-dispatch/drafts.ts`, `overrideDisabled: true`, `stampTaskOrigin`). Extract one shared helper.
- **Skill gate.** `planDispatchBlock` (`src/server/plans/skills.ts`) with `skillInvocationForAgent` (`src/server/skills/invoke.ts`), which renders the invocation per harness; catalog skills live in `skills/<id>/SKILL.md` (A1: id `setup`).
- **As plan 4.2 and 4.3 use them.** `src/server/pr.ts`'s `gh` runner; `slugify` (`src/server/dispatcher.ts`); `primaryRepoPrForTask` (`src/server/db.ts`); Foreman's empty-diff rule (`src/server/foreman/worker.ts`); the launch refusals of `dispatch` and of `TaskManager.dispatch`'s door (`src/server/tasks.ts`).
- **Durable producers.** The plain `InternalCreateOptions` `{ id }` (`src/server/tasks.ts`), which ensemble members use, admits `ship` (`KIND_CREATOR`, `KIND_ALLOWS_BACKLOG` in `src/shared/task.ts`) unchanged (plan 4.3 step 6).
- **Pull Request stage.** The `pull_request` session action (`src/server/workflows/manager.ts`) reads `readUnchangedRepository`, the seam for R8's check (plan 4.3).
- **Workflow default.** The `pull_request` stage kind is in `src/shared/workflow.ts`; plan 4.3 step 6 names the default and built-in workflow ids.
- **Inherited from phase 1.** Every name and shape in `src/shared/repo-setup.ts` (including `REPO_SETUP_TASK_LABEL` and `REPO_SETUP_PR_MARKER`), the `outcome` vocabulary, `repoSetupReceipt`, `repo_setup_changed`, `isRepoSetupTask` and `openPreviousSetupRun` (both in `src/server/repo-setup/state.ts`), and the `repo_setup_tasks` table, which this phase is the only writer of.

## 5. Implementation steps

1. **Shared, additive** (its own `contract:` commit) in `src/shared/repo-setup.ts`:
   - `repoSetupTaskTitle(repoName)` (`Set up agent context in {repoName}`).
   - `REPO_SETUP_TASK_BRANCH_PREFIX` (`harness/set-up-agent-context-in-`).
   - `isRepoSetupPath(path)`: true for `AGENTS.md` or `CLAUDE.md` at any depth, `.agents/repo-facts.json`, and anything under `.agents/memory/`.
   - `repoSetupPrCheckCommand(candidates)`, plan 4.3's first-step list command over all four signals.
   - `repoSetupFirstStepBlock(candidates)`, the turn-one block the launch recheck writes from its `none` answer: the list command over those candidates.
   - `repoSetupTaskIntent({ repoName, invocation })`, the intent in plan 4.3, whose first step points to that block. The server passes in `invocation`, rendered by `skillInvocationForAgent`. The intent carries the first-step check, the skill run, the draft rule, the marker lines, built from phase 1's `REPO_SETUP_PR_MARKER`, and the push rule.
2. **Previous-run lookup.** Add `findPreviousSetupRun(repoRoot, { launching? })` in `src/server/repo-setup/open-pr.ts`, exactly as plan 4.3 steps 3 and 4 define it, with a bounded deadline and an injectable `gh` runner. It reads the record through phase 1's `openPreviousSetupRun` with the same `launching`, then lists open pull requests once and matches the four signals: a candidate URL (never refused on the record alone), `REPO_SETUP_PR_MARKER`, `REPO_SETUP_TASK_BRANCH_PREFIX` and `isRepoSetupPath`. It answers `{ kind: "none", candidates }` (the current candidates it checked), `{ kind: "existing", task }`, `{ kind: "open", url, signal }` or `{ kind: "unknown", reason }`; a failure, a timeout or a list of 1000 with no match is `unknown`, and a match is `open` even in a list of 1000. Without a GitHub origin it answers `unknown` with the GitHub-origin reason (plan 4.3 step 4, D8).
3. **Filer.** Add `src/server/repo-setup/task.ts` with `fileRepoSetupTask({ repoRoot, origin, start })`, following plan 4.3 steps 1 to 6. It holds an in-process lock keyed by `mainRepoRoot` from step 1 through step 6, the launch included, so two Starts for one repository run one after the other, and the second is decided by the repository's state when it takes the lock (plan 4.3): steps 1 and 2 first, then `existing` with whichever setup task is open, whatever `origin` is, or, with none open, the remaining checks (the GitHub-origin check among them), filing only if all pass. Its results become answers by plan 4.3's one mapping, which both routes use. It reserves the `repo_setup_tasks` row, then creates the `ship` task under that id as a backlog task with the title, label, intent and explicit `workflowId` of plan 4.3 step 6, emits `repo_setup_changed`, and dispatches when `start` is true. Every answer carries `repoSetupReceipt`'s receipt. It exports the lock as `withRepoSetupLock(repoRoot, fn)`, and `TaskManager.requeue` (`src/server/tasks.ts`) runs inside it for a task `isRepoSetupTask` reports, so a requeue never lands between a Start's open-task check and its filing.
4. **Wire `start`.** Replace the phase 1 503 in `POST /api/repos/setup` (dashboard origin) and in `src/server/home-dispatch/repo-setup.ts` (home-session origin, repository from `requireHomeSession`, `stampTaskOrigin`). Answers keep the phase 1 shapes.
5. **Pull Request stage checks.** In the `pull_request` session action, for a task `isRepoSetupTask` reports (however many setup tasks were filed after it), as plan 4.3 states them:
   - **GitHub origin.** The last guard: with `origin` missing or not on GitHub (changed after launch), the stage fails first, before any push, with plan 4.3's "No GitHub origin" reason.
   - **Before the push.** The branch the action would name must not be a protected branch: origin's advertised HEAD branch (`git ls-remote --symref origin HEAD` and `parseSymrefHeadBranch`, `src/server/git/remote-default.ts`), plus the local `sourceRef` branch when it differs. A match fails the stage with "Agent setup work reached the default branch without a pull request"; an unanswered remote fails it with "Agent setup could not confirm the repository's default branch, so no push was asked for".
   - **The draft line.** The Pull Request action's packet for a setup task carries one added line asking for a draft pull request (`gh pr create --draft`), whatever the workflow and `alwaysDraftPr`.
   - **After publication.** The pull request the stage completes on must be a draft (`gh pr view --json isDraft`), or the stage fails with "Agent setup pull request must be a draft".
   - **Unchanged proof.** The stage fails with the first reason instead of passing as unchanged when the unchanged proof holds, the head differs from the base the task was provisioned from (the lease's `baseSha` or the fallback worktree's base; confirm where it is recorded), and Mission Control recorded no pull request for the task. A head equal to the provisioned base stays unchanged.
6. **Launch recheck.** In `dispatch` (`src/server/dispatcher.ts`), exactly as plan 4.3 "Again at every launch" defines it: for any task `isRepoSetupTask` reports, `findPreviousSetupRun(repoRoot, { launching: taskId })` before anything is provisioned, a throw on `existing`, `open` or `unknown` (the task lands in `failed`), the decision inside `withRepoSetupLock`, and `repoSetupFirstStepBlock(candidates)` on `none`. The skill gate (plan 4.3 step 5) joins `planDispatchBlock` at `TaskManager.dispatch`'s door, with the same check in `dispatch` as the backstop.
7. **Status events.** Add `src/server/repo-setup/task-events.ts`, subscribed through `Registry.subscribe` at daemon start. For a `task_upsert` whose task `isRepoSetupTask` reports and whose status changed, or a `task_remove` of one, it emits `repo_setup_changed { repoRoot }` with the task's `repo_setup_tasks` row's `repo_root`. The label plays no part, so an operator editing it changes nothing.
8. **Docs.** Add the "The setup task" section to `docs/repo-setup.md` (the setup task, its workflow, the preflight, the launch recheck and the stage check), and the one pointer from `docs/dispatch-and-backlog.md`. No other section of either file.

## 6. Data, API and compatibility

- No migration: phase 1 created `repo_setup_tasks`. This phase writes one row per filed setup task and emits the existing event.
- No new route. `start` changes from 503 to the shapes phase 1 declared.
- The stage check and the launch recheck apply only to tasks recorded as setup tasks; every other `pull_request` action, launch and requeue behaves as today.
- Tasks are ordinary `ship` tasks with a label, so an older build shows them as normal tasks.

## 7. Tests and verification

- `test/repo-setup-task.test.ts`, with temporary repositories, an injected `gh` runner and fake agents:
  - Start files one task with the title, label and intent.
  - A second Start returns `existing`, and both routes answer 200 `{ outcome: "existing", task, receipt }` with the first task's id.
  - Two Starts for one repository at the same time, one through `POST /api/repos/setup` and one through `POST /dispatch/repo-setup`, with a slow fake `gh`, file exactly one task; the later answer is `existing` with that task's id.
  - The same overlap where the first launch recheck cannot reach GitHub: the first task ends `failed`, and the later Start runs afresh, answering 503 while the fake `gh` still fails and filing a new task once it answers.
  - The same overlap where the first launch recheck finds another open setup task (the launch-time `existing` hook): the first task ends `failed`, and the later Start answers `existing` with that other task's id and files nothing.
  - With a `ship` default whose workflow has no Pull Request action, or no default, the filed task's `workflowId` is the built-in No-Mistakes Review; with a default that has one, the default is used.
  - A marked open pull request, or an unmarked one on the setup branch prefix, answers 409 with its URL and files nothing.
  - An unmarked open pull request on any other branch, with no record, answers 409 when it changes `AGENTS.md`, `CLAUDE.md`, `.agents/repo-facts.json` or a file under `.agents/memory/`, each case on its own.
  - A repository with no commit answers 409 `no-commits` and files nothing; a `trunk`-only repository with commits never does. With a github.com `origin` and no fetched remote refs, Start files when its `HEAD` lacks a setup file and answers 409 `set-up` when it holds all three; with no `origin` it is still `needed` at `HEAD`, and Start answers 503 as below.
  - Precedence: a repository whose checked ref holds all three files while a setup task is still open answers 409 `set-up`, not `existing`, on both routes.
  - An unrelated open pull request does not match.
  - With steps 1 and 2 passing, an open setup task whose recorded pull request was closed unmerged answers 200 `existing` with that task; once cancelled, the rules below apply.
  - Requeuing an older failed setup task while another is open returns it to the backlog; dispatching it fails it with `existing`, so no second setup task launches.
  - Requeue overlapping a Start, or a backlog launch or retry: a requeue issued while either waits on a slow fake `gh` completes only after that filing or launch decision, and the requeued task fails with `existing` when dispatched; a requeue that takes the lock first makes the Start answer `existing` with it (filing nothing) or the launch fail with `existing`.
  - A cancelled setup task whose recorded pull request is in the fake open list answers 409 with that URL; one whose recorded pull request is absent from the list (closed unmerged) files a new task.
  - A list of 1000 open pull requests with no match, or a failing or timed-out `gh` for a GitHub remote, answers 503 and files nothing; a list of 1000 holding a match answers 409 `open-pr` with its URL on both routes, at filing and at the launch recheck.
  - With no setup task open and `origin` missing or not on GitHub, both routes answer 503 `unavailable` with the GitHub-origin receipt and file nothing, with or without a recorded candidate, and also when another machine's setup pull request exists unrecorded (the fake `gh` is never asked); the launch recheck fails such a task the same way.
  - Precedence without a GitHub origin: a setup task held in the backlog, then `origin` removed (and, separately, moved off GitHub): both routes answer 200 `{ outcome: "existing", task, receipt }` with its id and file nothing, the fake `gh` never asked; dispatching it then fails it with the GitHub-origin reason, no worktree.
  - `repoSetupPrCheckCommand()` on a fake list prints only a match's URL, `list-cut` for 1000 entries with no match, and nothing when the only open pull request matches no signal; the fake worker stops with `report_blocker` on the first two and on a `gh` failure, and runs the skill on the third.
  - The skill gate, on both routes: off at filing gives 503 with no `task` and files nothing; turned off, or the harness changed, between filing and the immediate launch (a test hook) gives 200 `filed` with the backlog `task` and the gate's receipt, no worktree; turned off between the door and `dispatch` gives 503 with the failed `task`.
  - A home-session Start stamps `origin_surface = home-session`.
  - A deleted setup task whose open recorded pull request matches no other signal in the fake list still answers 409 `open-pr` with that URL on both routes; an unused reservation adds no candidate.
  - Reserve first: `create` failing once after the row is written (an injected fault) gives 503 `unavailable` with no `task` on both routes and a skipped row, and the next Start files one task under a new id; `create(input, { id })` makes a `ship` backlog task under the reserved id, returns it for the same id and input, and throws `TaskIdCollisionError` for another; a filer stopped after `create` (a test hook) leaves the task in the backlog with its row, which the next Start answers `existing` with and whose dispatch runs the launch recheck.
  - A candidate recorded between filing and launch (the Start held by the launch hold) is in the launch recheck's lookup and the turn-one block; one matched only by URL, closed at the recheck and open at the fake worker's first step, makes the worker call `report_blocker` with its URL and edit nothing.
  - A GitHub `origin` that dispatch cannot fetch for its base leaves the filed task `failed` with the reason, provisions no worktree, and both routes answer 503 `unavailable` with `task` and a receipt naming it.
  - With the launch hold on, Start files the task, leaves it in the backlog and answers 200 `filed` with a receipt naming the hold.
  - A previous run's pull request that opens between filing and launch (the fake `gh` answers differently on its second call) leaves the task `failed`, and Start answers 409 `open-pr` with `url` and `task`.
- `test/repo-setup-task-events.test.ts`: a setup task's status change, and its removal (found by its row after the task is gone), emit `repo_setup_changed` for its repository, also after its label was removed; a non-setup task, or an upsert with no status change, emits nothing.
- `test/repo-setup-routes.test.ts` gains a launch-time `existing` case on both routes: a test hook files another open setup task after the Start's filing and before its launch recheck, so the new task ends `failed` and Start answers 200 `{ outcome: "existing", task, receipt }` with the other task's id (not the failed one's) and a receipt that names the failed task.
- `test/repo-setup-routes.test.ts` gains `start` on both routes, including a directory that stopped being a git checkout (409 `not-applicable`) and a git failure in the check (503 `unavailable`), each with its receipt.
- `test/repo-setup-launch-recheck.test.ts`, through the dispatcher with an injected `gh` runner and fake agents: a setup task dispatched while a previous run's pull request is open lands in `failed` with its URL and provisions no worktree; `unknown` refuses the same way, and so does another open setup task for the repository; with neither it launches; an older setup task retried after a newer one was filed is still checked; a retry whose own recorded pull request is open, with no marker, no setup branch and no setup file in the fake list, is refused on its URL alone, including when the task also has an earlier merged binding; a task that is not a setup task makes no lookup.
- `test/workflow-repo-setup-pr-stage.test.ts`, through the manager's injectable `readUnchangedRepository` and repository-head readers:
  - a setup task whose head is on the default branch, past its base, with no recorded pull request, fails with the reason;
  - a head equal to the base stays unchanged;
  - a non-setup task is unaffected;
  - for both workflow choices (the operator's default with a Pull Request action, and the built-in No-Mistakes Review) and both `alwaysDraftPr` values: the Pull Request action's packet for a setup task carries the draft line, a fake worker that follows it runs `gh pr create --draft`, and with a fake `gh` a pull request that is not a draft still fails the stage while a draft completes it;
  - for a setup task on its own branch, the action names that branch, and a fake worker running the push as asked creates only the task branch in a temporary bare repository, leaving its default branch alone; the fixture's `origin` fetch URL is `https://github.com/example/setup-fixture.git` (passing the GitHub-origin check), `git remote set-url --push origin <bare>` routes the push, and the advertised-HEAD probe is the injected fake;
  - an action that would name the default branch fails the stage before any push is asked for;
  - with origin advertising `trunk` while the local `sourceRef` resolves `main`, actions naming `trunk` and `main` both fail before any push, and one naming the task branch proceeds;
  - when `ls-remote` cannot reach origin, the stage fails with the could-not-confirm reason and no push is asked for;
  - with `origin` changed after launch to none, or to one not on GitHub, the stage fails with "Agent setup opens its draft pull request on GitHub only; the changes are on the task branch" before any push, the branch keeps the changes, and nothing is pushed.
- Foreman's empty-diff path completes a setup task that changed nothing, with no pull request.
- After FR-03 phase 1 merges: one by-hand run on a scratch repository with a GitHub `origin` and the real skill, flag on, through the dashboard route. Record the result in the pull request; it is not a merge gate if phase 1 is late.
- Commands: each new or changed test file with `node --test --import ./test/setup-state.mjs --import tsx <file>`, then `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build` and `npm run smoke`. No UI changes, so no Playwright spec. CI runs the full suites.

## 8. Merge and exit criteria

All exit criteria in plan section 6.2. Phases 3 and 4 rebase onto this merge before they merge.

## 9. Downstream handoff

- Phases 3 and 4 may rely on `repo_setup_changed` for every status change of a setup task (step 7), and on `start` returning `filed` or `existing` with `task` and `receipt` (`existing` with an open setup task after plan 4.3 steps 1 and 2, which answer first, and before the GitHub-origin check), and every refusal in plan section 5's shape (409 `not-applicable`, `set-up`, `open-pr` and `no-commits`; 503 `unavailable`), each with `receipt`. A 409 `open-pr` or a 503 also carries `task` when the task was filed and its launch refused. The skill gate answers by where it runs: 503 with no `task` at filing, 200 `filed` with the backlog `task` at the dispatch door, 503 with the failed `task` inside `dispatch`.
- They must not file setup tasks any other way, change the intent, or add another lookup.
- The task label, title, branch prefix and marker are fixed after merge.

## 10. Cross-phase audit record

- 2026-12-13, Plan Validation repair rounds 1 to 28, 30 to 34 and 36, each recorded in `phased-plan.md` section 2: they changed sections 1, 4 and 6, steps 1 to 8 (lookup, filer and its lock, stage checks, launch recheck, status events, docs), the tests in section 7 and the handoff in section 9. The steps above are the current text.
- 2026-12-14, decision D8 (review `6598bdda-1000-4849-bf92-de06fdae6d7a`): v1 is GitHub only; the refusal in steps 2 and 5 is that decision.
