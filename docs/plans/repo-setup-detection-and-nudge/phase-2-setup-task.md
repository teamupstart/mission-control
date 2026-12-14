# Phase 2: Setup task (FR-03 phase 2)

Source: [plan.md](plan.md) section 4.3; index: [phased-plan.md](phased-plan.md). Builder: Jordan. Target merge: 2026-12-18.

## 1. Outcome

One click, from the dashboard or a Claude Code session, files exactly one separate setup task per repository. The task runs the setup skill and ends in a draft pull request on its own branch. Mission Control never files a second setup task while one is open, never files or launches one while a previous setup run's pull request is still open (plan 4.3 steps 3 and 4), and never lets setup work that reached the default branch outside a pull request pass quietly.

## 2. Entry criteria and dependencies

- Phase 1 has merged: the `repo-setup` flag, `src/shared/repo-setup.ts`, `repo_setup_prompts` and `repo_setup_tasks`, both routes with `start` answering 503, and the receipts.
- The setup skill itself (Deepak's phase 1 of FR-03, target 2026-12-17) is not a merge prerequisite. Until it is in the catalog, the skill gate refuses with its fix. The end-to-end check with the real skill (section 7) runs once it has merged.

## 3. Scope and non-goals

In scope: `fileRepoSetupTask` and its preflight; the launch recheck in `dispatch`; `start` on `POST /api/repos/setup` and `POST /dispatch/repo-setup`; the additive shared exports for the task; the setup skill gate; the Pull Request stage check; docs.

Not here: any dashboard component (phase 3), any `src/modv2/` file (phase 4), the setup skill's content, a git-level push guard for any kind, and a new task kind.

## 4. Repository findings and inherited contracts

- **Task creation.**
  - Every creator ends in `TaskManager.create` (`src/server/tasks.ts`).
  - The dashboard path is `createTaskFromDispatch` in `src/server/routes.ts`. It uses `prepareTaskRepositories`, `tasks.prepareCreationPolicy` and the workflow dispatch block.
  - Home dispatch files through the module-private `fileTask` in `src/server/home-dispatch/drafts.ts`. It starts with `deps.tasks.dispatch(id, { overrideDisabled: true })` and stamps `stampTaskOrigin("home-session", ...)`.
  - Do not add a third copy of that sequence. Extract what both need into one helper the filer calls, or call `createTaskFromDispatch`'s pieces directly.
- **Skill gate.** The required-skill pattern is `planDispatchBlock` (`src/server/plans/skills.ts`) with `skillInvocationForAgent` (`src/server/skills/invoke.ts`), which also renders a skill's invocation for each harness. Catalog skills live in `skills/<id>/SKILL.md` (assumption A1: id `setup`).
- **Running `gh`.** `src/server/pr.ts` runs `gh pr list --head <branch>` in the repository root. The previous-run lookup follows its runner and timeout style, but lists every open pull request once and matches four signals.
- **Branch names and tracked pull requests.** `slugify` (`src/server/dispatcher.ts`) cuts a title to 32 characters, so the git-fallback branch of a task titled `Set up agent context in {repoName}` always starts `harness/set-up-agent-context-in-`; a native lease names its own branch. `primaryRepoPrForTask` (`src/server/db.ts`) reads a pull request closed unmerged as `open` and returns one URL, preferring a merged one, so the candidates come from phase 1's `unmergedPrUrlsForTask` and GitHub confirms them.
- **Pull Request stage.** In `src/server/workflows/manager.ts`, the `pull_request` session action reads `readUnchangedRepository(root, headOid)` (`src/server/workflows/unchanged-repository.ts`). That proof counts a clean head contained in the default branch as unchanged. This is the seam for R8's check.
- **Workflow default.** `taskDefaultWorkflowId` (`src/shared/task.ts`) resolves a kind's default workflow; a session action marks a pull request stage with `completion.kind` `pull_request` (`src/shared/workflow.ts`); the built-in No-Mistakes Review is `NO_MISTAKES_REVIEW_WORKFLOW_ID` (`src/shared/builtin-workflow.ts`).
- **Empty diff.** Foreman decides an empty diff without a model call (`src/server/foreman/worker.ts`), so a setup run that changed nothing opens no pull request, and every setup pull request changes a file the skill writes.
- **Launch refusals.** `dispatch` in `src/server/dispatcher.ts` already resolves the pinned base and the planning skills before anything is provisioned; a throw there lands the task in `failed` with the reason on its card. The launch recheck joins them. `TaskManager.dispatch` (`src/server/tasks.ts`) refuses earlier, at its door (the launch hold, a disabled agent, dependency blockers), and leaves the task in the backlog with `{ ok: false, error }`.
- **Worktree base.** A task worktree is `git worktree add <path> -b <branch> <base>`, which needs a commit, so a repository with no commit cannot start a setup task.
- **Inherited from phase 1.** Every name and shape in `src/shared/repo-setup.ts` (including `REPO_SETUP_TASK_LABEL` and `REPO_SETUP_PR_MARKER`), the `outcome` vocabulary, `repoSetupReceipt`, `repo_setup_changed`, `isRepoSetupTask`, `openPreviousSetupRun`, and the `repo_setup_tasks` table, which this phase is the only writer of.

## 5. Implementation steps

1. **Shared, additive** (its own `contract:` commit) in `src/shared/repo-setup.ts`:
   - `repoSetupTaskTitle(repoName)` (`Set up agent context in {repoName}`).
   - `REPO_SETUP_TASK_BRANCH_PREFIX` (`harness/set-up-agent-context-in-`).
   - `isRepoSetupPath(path)`: true for `AGENTS.md` or `CLAUDE.md` at any depth, `.agents/repo-facts.json`, and anything under `.agents/memory/`.
   - `repoSetupPrCheckCommand()`, the `gh pr list` command in plan 4.3 step 4 with a `--jq` filter for the three signals a pull request itself carries (the marker, the branch prefix and `isRepoSetupPath`'s files), which prints the URL of each match.
   - `repoSetupTaskIntent({ repoName, invocation })`, the intent in plan 4.3. Shared code cannot render a skill invocation, so the server passes in `invocation`, rendered by `skillInvocationForAgent`. The intent carries the first-step check, the skill run, the draft rule, the marker lines, built from phase 1's `REPO_SETUP_PR_MARKER` (this phase defines no marker of its own), and the push rule.
2. **Previous-run lookup.** Add `findPreviousSetupRun(repoRoot, { launching? })` in `src/server/repo-setup/open-pr.ts`, the full lookup that the filer and the launch recheck both call.
   - Mission Control's own record first, through phase 1's `openPreviousSetupRun(repoRoot, { launching })`: an `openTask` is `existing`. The `candidates`, every setup task's recorded, unmerged pull request URLs with the launching task's own included, are never refused on the record alone. The filer passes no `launching`; the launch recheck (step 6) passes the task being launched.
   - Then, when `origin` is a GitHub remote, list open pull requests once (`--limit 1000 --json url,headRefName,body,files`) with a bounded deadline and an injectable runner. A pull request matches when its URL is a candidate, its body holds `REPO_SETUP_PR_MARKER`, its head branch starts with `REPO_SETUP_TASK_BRANCH_PREFIX`, or any of its files satisfies `isRepoSetupPath`. The last signal finds every setup pull request on its own; the others give a more precise `signal`.
   - Answer `{ kind: "none" }`, `{ kind: "existing", task }`, `{ kind: "open", url, signal }` or `{ kind: "unknown", reason }`. A failure, a timeout or a list of 1000 for a GitHub repository is `unknown`.
3. **Filer.** Add `src/server/repo-setup/task.ts` with `fileRepoSetupTask({ repoRoot, origin, start })`, following plan 4.3 steps 1 to 6:
   - A repository with no commit (the check's `needed` with a null `baseOid`) answers 409 `no-commits`.
   - `set-up` answers 409.
   - An `existing` lookup answers 200 `existing`.
   - An `open` lookup answers 409 `open-pr` with its URL; `unknown` answers 503 `unavailable`.
   - A disabled skill refuses through the gate: 503 `unavailable`, with the gate's fix as its receipt.
   - Otherwise create the `ship` task with the title, label, intent and an explicit `workflowId` (plan 4.3 step 6: the operator's `ship` default when its current version has a `pull_request` session-action stage, otherwise `NO_MISTAKES_REVIEW_WORKFLOW_ID`), add its `repo_setup_tasks` row, emit `repo_setup_changed`, and dispatch when `start` is true.
   - After dispatch, answer by plan 4.3's refusal table. A refusal at `TaskManager.dispatch`'s door (for example the launch hold) leaves the task in the backlog and answers 200 `filed` with a receipt that names the refusal. A launch recheck refusal leaves it `failed` and answers 200 `existing` with the other open setup task, 409 `open-pr` with `url` and `task`, or 503 `unavailable` with `task`. Every answer carries `repoSetupReceipt`'s receipt.
4. **Wire `start`.** Replace the phase 1 503 in `POST /api/repos/setup` (dashboard origin) and in `src/server/home-dispatch/repo-setup.ts` (home-session origin, repository from `requireHomeSession`, `stampTaskOrigin`). Answers keep the phase 1 shapes.
5. **Pull Request stage check.** In the `pull_request` session action, for a setup task (phase 1's `isRepoSetupTask(taskId)`: the task has a `repo_setup_tasks` row, however many setup tasks were filed after it), fail the stage with the reason "Agent setup work reached the default branch without a pull request" instead of accepting it as unchanged when all three hold. A head equal to the provisioned base stays unchanged (nothing to do).
   - The unchanged proof holds.
   - The head differs from the base the task was provisioned from (the lease's `baseSha` or the fallback worktree's base; confirm where it is recorded).
   - Mission Control recorded no pull request for the task.
   - Before the push is asked for: when the branch the action would name for a setup task is the repository's default branch (the branch `sourceRef` resolves), the stage fails with the same reason, so no push to it is ever requested.
6. **Launch recheck.** In `dispatch` (`src/server/dispatcher.ts`), beside the pinned base and the planning-skill resolution, a task that `isRepoSetupTask` reports as a setup task, however old, calls the step 2 lookup, `findPreviousSetupRun(repoRoot, { launching: taskId })`, before anything is provisioned: its own open status does not count, another open setup task does, and its own recorded pull request is a candidate. An `existing` or `open` answer, or `unknown`, throws with the reason and any URL, so the task lands in `failed` before any worktree or model turn.
7. **Docs.** Add the "The setup task" section to `docs/repo-setup.md` (the setup task, its workflow, the preflight, the launch recheck and the stage check), and the one pointer from `docs/dispatch-and-backlog.md`. No other section of either file.

## 6. Data, API and compatibility

- No migration: phase 1 created `repo_setup_tasks`. This phase writes one row per filed setup task and emits the existing event.
- No new route. `start` changes from 503 to the shapes phase 1 declared.
- The stage check and the launch recheck apply only to tasks recorded as setup tasks; every other `pull_request` action and every other launch behaves as today.
- Tasks are ordinary `ship` tasks with a label, so an older build shows them as normal tasks.

## 7. Tests and verification

- `test/repo-setup-task.test.ts`, with temporary repositories, an injected `gh` runner and fake agents:
  - Start files one task with the title, label and intent.
  - A second Start returns `existing`.
  - With a `ship` default whose workflow has no Pull Request action, or no default, the filed task's `workflowId` is the built-in No-Mistakes Review; with a default that has one, the default is used.
  - A marked open pull request answers 409 with its URL and files nothing.
  - An unmarked open pull request on the setup branch prefix answers 409.
  - An unmarked open pull request on any other branch, with no record, answers 409 when it changes `AGENTS.md`, `CLAUDE.md`, `.agents/repo-facts.json` or a file under `.agents/memory/`, each case on its own.
  - A repository with no commit answers 409 `no-commits` and files nothing.
  - An unrelated open pull request does not match.
  - A cancelled setup task whose recorded pull request is in the fake open list answers 409 with that URL; one whose recorded pull request is absent from the list (closed unmerged) files a new task.
  - A list of 1000 open pull requests answers 503.
  - A failing or timed-out `gh` for a GitHub remote answers 503 and files nothing.
  - A repository with no GitHub remote skips the lookup.
  - A set-up repository answers 409.
  - A disabled skill answers 503 with the gate's fix and files nothing.
  - A home-session Start stamps `origin_surface = home-session`.
  - With the launch hold on, Start files the task, leaves it in the backlog and answers 200 `filed` with a receipt naming the hold.
  - A previous run's pull request that opens between filing and launch (the fake `gh` answers differently on its second call) leaves the task `failed`, and Start answers 409 `open-pr` with `url` and `task`.
- `test/repo-setup-routes.test.ts` gains `start` on both routes.
- `test/repo-setup-launch-recheck.test.ts`, through the dispatcher with an injected `gh` runner and fake agents: a setup task dispatched while a previous run's pull request is open lands in `failed` with its URL and provisions no worktree; `unknown` refuses the same way, and so does another open setup task for the repository; with neither it launches; an older setup task retried after a newer one was filed is still checked; a retry whose own recorded pull request is open, with no marker, no setup branch and no setup file in the fake list, is refused on its URL alone, including when the task also has an earlier merged binding; a task that is not a setup task makes no lookup.
- `test/workflow-repo-setup-pr-stage.test.ts`, through the manager's injectable `readUnchangedRepository` and repository-head readers:
  - a setup task whose head is on the default branch, past its base, with no recorded pull request, fails with the reason;
  - a head equal to the base stays unchanged;
  - a non-setup task is unaffected;
  - for a setup task on its own branch, the action names that branch, and a fake worker that runs the push as asked against a temporary bare `origin` creates only the task branch and leaves the default branch where it was;
  - an action that would name the default branch fails the stage before any push is asked for.
- Foreman's empty-diff path completes a setup task that changed nothing, with no pull request.
- After FR-03 phase 1 merges: one by-hand run on a scratch repository with the real skill, flag on, through the dashboard route. Record the result in the pull request; it is not a merge gate if phase 1 is late.
- Commands: each new or changed test file with `node --test --import ./test/setup-state.mjs --import tsx <file>`, then `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build` and `npm run smoke`. No UI changes, so no Playwright spec. CI runs the full suites.

## 8. Merge and exit criteria

All exit criteria in plan section 6.2. Phases 3 and 4 rebase onto this merge before they merge.

## 9. Downstream handoff

- Phases 3 and 4 may rely on `start` returning `filed` or `existing` with `task` and `receipt`, 409 `set-up`, `open-pr` and `no-commits` with `receipt`, and 503 `unavailable` with `receipt`. A 409 `open-pr` or a 503 also carries `task` when the task was filed and its launch refused.
- They must not file setup tasks any other way, change the intent, or add another lookup.
- The task label, title, branch prefix and marker are fixed after merge.

## 10. Cross-phase audit record

- 2026-12-12, phasing: the plan's completion after-check (a durable blocker) is replaced by the Pull Request stage check. Session blockers are cleared when a task ends, and the unchanged proof would otherwise accept a push to the default branch (plan 4.3 updated).
- 2026-12-12, phasing: `repoSetupTaskIntent` takes the rendered invocation instead of the agent, because shared code cannot import the server's skill rendering.
- 2026-12-12, phasing: receipts come from phase 1's `repoSetupReceipt`; this phase adds no wording beyond the task title.
- 2026-12-13, Plan Validation repair rounds 1, 2, 4 and 5 and the revision 5 correction, each recorded in `phased-plan.md` section 2 and carried by the steps above:
  - `findPreviousSetupRun` is the full lookup, with four signals, and the setup-file signal alone finds every setup pull request (step 2);
  - a recorded pull request, from `unmergedPrUrlsForTask`, is a candidate that GitHub's open list confirms (step 2);
  - the launch recheck passes `launching`, so the task's own recorded pull request is a candidate (step 6);
  - every check identifies setup tasks by phase 1's `repo_setup_tasks` row (steps 2, 5 and 6);
  - each refusal has one task state and receipt (step 3, plan 4.3), with `no-commits` for a repository with no commit;
  - the marker is phase 1's constant (step 1), and the Pull Request stage checks the push target before any push is asked for (step 5).
- 2026-12-13, repair round 7 (Plan Consistency): the filer names the setup task's workflow explicitly, so a `ship` default without a Pull Request action still ends in a draft pull request (step 3). This phase owns the "The setup task" section of `docs/repo-setup.md` and the only pointer from `docs/dispatch-and-backlog.md` (step 7).
