# Phase 2: Setup task (FR-03 phase 2)

Source: [plan.md](plan.md) section 4.3; index: [phased-plan.md](phased-plan.md). Builder: Jordan. Target merge: 2026-12-18.

## 1. Outcome

One click, from the dashboard or a Claude Code session, files exactly one separate setup task per repository. The task runs the setup skill and ends in a draft pull request on its own branch. Mission Control never files a second setup task while one is open, never files one while a previous setup run's pull request is still open (found by Mission Control's own record confirmed against GitHub, the marker, the setup branch prefix or a change to `.agents/repo-facts.json`), and never lets setup work that reached the default branch outside a pull request pass quietly.

## 2. Entry criteria and dependencies

- Phase 1 has merged: the `repo-setup` flag, `src/shared/repo-setup.ts`, `repo_setup_prompts`, both routes with `start` answering 503, and the receipts.
- The setup skill itself (Deepak's phase 1 of FR-03, target 2026-12-17) is not a merge prerequisite. Until it is in the catalog, the skill gate refuses with its fix. The end-to-end check with the real skill (section 7) runs once it has merged.

## 3. Scope and non-goals

In scope: `fileRepoSetupTask` and its preflight; `start` on `POST /api/repos/setup` and `POST /dispatch/repo-setup`; the additive shared exports for the task; the setup skill gate; the Pull Request stage check; docs.

Not here: any dashboard component (phase 3), any `src/modv2/` file (phase 4), the setup skill's content, a git-level push guard for any kind, and a new task kind.

## 4. Repository findings and inherited contracts

- **Task creation.**
  - Every creator ends in `TaskManager.create` (`src/server/tasks.ts`).
  - The dashboard path is `createTaskFromDispatch` in `src/server/routes.ts`. It uses `prepareTaskRepositories`, `tasks.prepareCreationPolicy` and the workflow dispatch block.
  - Home dispatch files through the module-private `fileTask` in `src/server/home-dispatch/drafts.ts`. It starts with `deps.tasks.dispatch(id, { overrideDisabled: true })` and stamps `stampTaskOrigin("home-session", ...)`.
  - Do not add a third copy of that sequence. Extract what both need into one helper the filer calls, or call `createTaskFromDispatch`'s pieces directly.
- **Skill gate.** The required-skill pattern is `planDispatchBlock` (`src/server/plans/skills.ts`) with `skillInvocationForAgent` (`src/server/skills/invoke.ts`), which also renders a skill's invocation for each harness. Catalog skills live in `skills/<id>/SKILL.md` (assumption A1: id `setup`).
- **Running `gh`.** `src/server/pr.ts` runs `gh pr list --head <branch>` in the repository root. The previous-run lookup follows its runner and timeout style, but lists every open pull request once and matches three signals.
- **Branch names and tracked pull requests.** `slugify` (`src/server/dispatcher.ts`) cuts a title to 32 characters, so the git-fallback branch of a task titled `Set up agent context in {repoName}` always starts `harness/set-up-agent-context-in-`; a native lease names its own branch. `primaryRepoPrForTask` (`src/server/db.ts`) gives a task's tracked pull request, but derives `prState` from the binding, so a pull request closed unmerged still reads `open`; only GitHub can say it is open.
- **Pull Request stage.** In `src/server/workflows/manager.ts`, the `pull_request` session action reads `readUnchangedRepository(root, headOid)` (`src/server/workflows/unchanged-repository.ts`). That proof counts a clean head contained in the default branch as unchanged. This is the seam for R8's check.
- **Empty diff.** Foreman decides an empty diff without a model call (`src/server/foreman/worker.ts`).
- **Inherited from phase 1.** Every name and shape in `src/shared/repo-setup.ts` (including `REPO_SETUP_TASK_LABEL`), the `outcome` vocabulary, `repoSetupReceipt`, `repo_setup_changed`, `openPreviousSetupRun`, and the `setup_task_id` column, which this phase is the only writer of.

## 5. Implementation steps

1. **Shared, additive** (its own `contract:` commit) in `src/shared/repo-setup.ts`:
   - `repoSetupTaskTitle(repoName)` (`Set up agent context in {repoName}`).
   - `REPO_SETUP_TASK_BRANCH_PREFIX` (`harness/set-up-agent-context-in-`).
   - `repoSetupPrCheckCommand()`, the `gh pr list` command in plan 4.3 step 4 with a `--jq` filter for the three signals a pull request itself carries, which prints the URL of each match.
   - `repoSetupTaskIntent({ repoName, invocation })`, the intent in plan 4.3. Shared code cannot render a skill invocation, so the server passes in `invocation`, rendered by `skillInvocationForAgent`. The intent carries the first-step check, the skill run, the draft rule, the marker lines and the push rule.
2. **Previous-run lookup.** Add `src/server/repo-setup/open-pr.ts`.
   - Mission Control's own record first, through phase 1's `openPreviousSetupRun(repoRoot)`: a setup task that is not done, cancelled or failed is `existing`. The other setup tasks' recorded, unmerged pull request URLs are candidates, never refused on the record alone.
   - Then, when `origin` is a GitHub remote, list open pull requests once (`--limit 1000 --json url,headRefName,body,files`) with a bounded deadline and an injectable runner. A pull request matches when its URL is a candidate, its body holds the marker, its head branch starts with `REPO_SETUP_TASK_BRANCH_PREFIX`, or its files include `.agents/repo-facts.json`.
   - Answer `{ kind: "none" }`, `{ kind: "existing", task }`, `{ kind: "open", url, signal }` or `{ kind: "unknown", reason }`. A failure, a timeout or a list of 1000 for a GitHub repository is `unknown`.
3. **Filer.** Add `src/server/repo-setup/task.ts` with `fileRepoSetupTask({ repoRoot, origin, start })`, following plan 4.3 steps 1 to 6:
   - `set-up` answers 409.
   - An `existing` lookup answers 200 `existing`.
   - An `open` lookup answers 409 `open-pr` with its URL; `unknown` answers 503.
   - A disabled skill refuses through the gate.
   - Otherwise create the `ship` task with the title, label and intent, write `setup_task_id`, emit `repo_setup_changed`, and dispatch when `start` is true. A refused launch leaves the task in the backlog, and the answer's receipt carries the refusal.
4. **Wire `start`.** Replace the phase 1 503 in `POST /api/repos/setup` (dashboard origin) and in `src/server/home-dispatch/repo-setup.ts` (home-session origin, repository from `requireHomeSession`, `stampTaskOrigin`). Answers keep the phase 1 shapes.
5. **Pull Request stage check.** In the `pull_request` session action, for a setup task (`setup_task_id` matches, exposed as `isRepoSetupTask(taskId)` in `state.ts`), fail the stage with the reason "Agent setup work reached the default branch without a pull request" instead of accepting it as unchanged when all three hold. A head equal to the provisioned base stays unchanged (nothing to do).
   - The unchanged proof holds.
   - The head differs from the base the task was provisioned from (the lease's `baseSha` or the fallback worktree's base; confirm where it is recorded).
   - Mission Control recorded no pull request for the task.
6. **Docs.** Extend `docs/repo-setup.md` with the setup task, the preflight and the stage check. Add a pointer from `docs/dispatch-and-backlog.md`.

## 6. Data, API and compatibility

- No migration. Writes `setup_task_id` and emits the existing event.
- No new route. `start` changes from 503 to the shapes phase 1 declared.
- The stage check applies only to tasks recorded as setup tasks; every other `pull_request` action behaves as today.
- Tasks are ordinary `ship` tasks with a label, so an older build shows them as normal tasks.

## 7. Tests and verification

- `test/repo-setup-task.test.ts`, with temporary repositories, an injected `gh` runner and fake agents:
  - Start files one task with the title, label and intent.
  - A second Start returns `existing`.
  - A marked open pull request answers 409 with its URL and files nothing.
  - An unmarked open pull request on the setup branch prefix answers 409, and so does one that changes `.agents/repo-facts.json`.
  - An unrelated open pull request does not match.
  - A cancelled setup task whose recorded pull request is in the fake open list answers 409 with that URL; one whose recorded pull request is absent from the list (closed unmerged) files a new task.
  - A list of 1000 open pull requests answers 503.
  - A failing or timed-out `gh` for a GitHub remote answers 503 and files nothing.
  - A repository with no GitHub remote skips the lookup.
  - A set-up repository answers 409.
  - A disabled skill is refused.
  - A home-session Start stamps `origin_surface = home-session`.
  - A refused launch stays in the backlog with its reason.
- `test/repo-setup-routes.test.ts` gains `start` on both routes.
- `test/workflow-repo-setup-pr-stage.test.ts`, through the manager's injectable `readUnchangedRepository` and repository-head readers:
  - a setup task whose head is on the default branch, past its base, with no recorded pull request, fails with the reason;
  - a head equal to the base stays unchanged;
  - a non-setup task is unaffected.
- Foreman's empty-diff path completes a setup task that changed nothing, with no pull request.
- After FR-03 phase 1 merges: one by-hand run on a scratch repository with the real skill, flag on, through the dashboard route. Record the result in the pull request; it is not a merge gate if phase 1 is late.
- Commands: each new or changed test file with `node --test --import ./test/setup-state.mjs --import tsx <file>`, then `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build` and `npm run smoke`. No UI changes, so no Playwright spec. CI runs the full suites.

## 8. Merge and exit criteria

All exit criteria in plan section 6.2. Phases 3 and 4 rebase onto this merge before they merge.

## 9. Downstream handoff

- Phases 3 and 4 may rely on `start` returning `filed` or `existing` with `task` and `receipt`, 409 `set-up` and `open-pr` with `receipt`, and 503 with `receipt`.
- They must not file setup tasks any other way, change the intent, or add another lookup.
- The task label, title, branch prefix and marker are fixed after merge.

## 10. Cross-phase audit record

- 2026-12-12, phasing: the plan's completion after-check (a durable blocker) is replaced by the Pull Request stage check. Session blockers are cleared when a task ends, and the unchanged proof would otherwise accept a push to the default branch (plan 4.3 updated).
- 2026-12-12, phasing: `repoSetupTaskIntent` takes the rendered invocation instead of the agent, because shared code cannot import the server's skill rendering.
- 2026-12-12, phasing: receipts come from phase 1's `repoSetupReceipt`; this phase adds no wording beyond the task title.
- 2026-12-13, repair round 1 (Intent Conformance): the previous-run check no longer rests on the marker alone. It reads Mission Control's own record of its setup tasks and their tracked pull requests, then matches open pull requests on the marker, the setup branch prefix or a change to `.agents/repo-facts.json` (plan 4.3 steps 3 and 4).
- 2026-12-13, revision 5: a recorded pull request is a candidate that step 2 confirms against GitHub's open list, not a refusal on the record alone, because `primaryRepoPrForTask` reads a pull request closed unmerged as `open` (plan 4.2, 4.3 steps 3 and 4).
