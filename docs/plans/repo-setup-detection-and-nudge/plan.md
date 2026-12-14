# Repository setup: detection, nudge and setup task (FR-03 setup skill, phases 2 to 4)

| | |
|---|---|
| What this plan delivers | The design, the contract and the merge-aware phases for the three Mission Control pieces around the FR-03 setup skill: the setup task that runs the skill on a repository (phase 2), the deterministic setup check and the dashboard nudge (phase 3, split into 3a and 3b), and the Claude Code nudge in the v2 mod (phase 4). One pull request per phase, to `main`. |
| Why now | FR-03 requires that a repository that has not run setup is detected and the user is nudged, in the Mission Control UI and in the CLI, to run a separate setup task (Jordan, 2026-12-10: detection and the nudge are in v1 scope). Deepak builds phase 1, the skill, from 2026-12-11 and does not take phases 2 to 4. Q4 ends 2026-12-31, the holidays fall inside it, and Deepak is out 2026-12-18 to 2026-12-28. |
| Sources | Commonroom, workspace Meta Harness: "FR-03 Setup skill" version 4 (owner Deepak, published 2026-12-11), sections 2 to 9 and open questions Q5, Q6, Q8 to Q10; "FR-02 Task and context shaping" version 15, sections 2b, 3.1, 3.6, 5 and 5a. The brief's copy of the FR-03 excerpts. Repository: `docs/repository-memory.md`, `docs/task-shaping.md`, `docs/headless-mode.md`, `docs/plans/fr06-outcome-ledger/` (plan shape), `docs/plans/task-shaping/plan.md`, `docs/plans/modv2-launcher/plan.md`, and the code named in section 2. |
| Base | `main` at `97de065a5` (v2 mod PR 9 of 9, [#2154](https://github.com/teamupstart/mission-control/pull/2154)), database schema 131 (`CURRENT_DATABASE_SCHEMA_VERSION` in `src/server/db.ts`). No setup check, setup task, nudge or `.agents/repo-facts.json` reader exists. |
| Reused, not redesigned | Task creation (`TaskManager.create` and the shared repository and policy preparation), the `ship` kind and its contract, the after-work workflow and its Pull Request action, the home-session rules and `/dispatch` route table, the registration answer's additive blocks, `insideWorkTree`, `mainRepoRoot`, `sourceRef`, the `repository-files` gatherer and its facts definition, the dispatch form's per-repository note pattern, and the required-skill dispatch gate. |
| Not done here | No code. Phase 1 (the skill), FR-06 steps 3 to 5, the headless API wrappers and any CODEOWNERS edit are out of scope (section 9). |
| Revision | 13. Answers repair round 8 of the Plan Validation workflow. What each revision changed is recorded in `phased-plan.md` sections 1 and 2 and in each phase file's audit record. |

## 1. The answer in brief

- **One check, one answer, in the gatherer.** The `repository-files` gatherer gains a second entry point, `checkRepositorySetup`, that answers "has this repository run setup?" from three fixed paths, with no model call and no network. Jordan's triggers call it on demand (D1). It reads the repository's committed default branch (the local `sourceRef`, such as `origin/main`), not someone's working copy, so a feature branch or an uncommitted file cannot change the answer. A checkout with no such ref reads its `HEAD` commit, and one with no commit yet has nothing committed, so it is missing every file and gets the nudge. Not set up means no `AGENTS.md`, no `.agents/repo-facts.json` (or one that is not valid flat facts), or no `.agents/memory/MEMORY.md`. "Facts older than the standards version" needs a version stamp that does not exist yet (D6).
- **The daemon decides whether to show it; the surfaces only draw it.** Beside the check, a small per-repository table holds the 7-day quiet period and the "never ask" choice (Q9 and Q10, decided), and an append-only table records every setup task Mission Control files. The daemon combines the check and that state into one `show` answer, the way it computes `inThisRepo` for the pane, so the dashboard and the CLI never disagree when they read it. A choice is stored at once and every later read reflects it. An open dashboard form refetches on `repo_setup_changed`, so it updates at once; a Claude Code session reads the view at registration, so the next session reflects it. A CLI row already drawn is not withdrawn: it leaves at its first prompt as usual, and a key pressed on it is answered from the current state (4.5).
- **The setup task is a `ship` task.** Kind `ship` fits: its contract already says implement, verify and stop, and Mission Control owns commit, push and the pull request. A new kind would add a permanent persisted id and about twenty exhaustive registries, and would still not give a forced draft or a push guard, because no kind has those (section 4.3). Before any model turn, the daemon refuses to file a second setup task when one is open for the repository, or when a previous setup run's pull request is open: every setup pull request changes a file the setup skill writes, so that signal finds it from any machine and on any branch. The daemon reruns the lookup before every launch, the task's first step repeats it, and the pull request is a draft.
- **Dashboard.** A note in the new-task form, beside the standing-instructions note, for each attached repository that needs setup: "Start agent setup", "Not now" (7 days) and "Never for this repository". It never changes the user's own task: it files a separate one.
- **CLI.** A row above the Claude Code prompt, drawn by the v2 mod from an optional `repoSetup` block on the registration answer, with the same three choices posted to one new `/dispatch/repo-setup` route. Section 5 is the contract Ife builds against (D3).
- **Four pull requests, all by about 2026-12-23 (D5).** 3a (check, state, contract and read routes) first; then 2 (setup task), 3b (dashboard nudge) and 4 (CLI nudge) build in parallel, and 3b and 4 merge after 2. If time forces a cut, the order is 3a, 2, 3b, 4 and the cut comes from the end (D4).

## 2. What exists today

Read on `main` at `97de065a5`, not assumed.

| Area | What is there | Where |
|---|---|---|
| The gatherer | `repository-files` reads only the paths its options name, from a task's worktree, at the `gather` stage of shaping. Nothing ships configured: the default shaping config is empty, a registered shaper is stored switched off, and the `facts` path is whatever the operator types (the docs example is `.mission/facts.json`). It sits behind the `task-shaping` preview flag, off by default. | `src/server/shaping/builtin/repository-files.ts`, `src/shared/shaping.ts`, `docs/task-shaping.md` ("The built-in gatherer"), `src/shared/feature-flag-registry.ts` |
| When shaping runs | Inside `Dispatcher.dispatch`, after the task exists and after its worktrees are provisioned, as the one awaited call before turn one. A Claude Code home session that works in place never shapes. The task-shaping plan lists "a nudge or a task that hydrates missing repository facts" as a non-goal. | `src/server/dispatcher.ts`, `src/server/shaping/launch.ts`, `docs/plans/task-shaping/plan.md` |
| Facts definition | One JSON object of strings or string lists, at most 64 names, at most 64 KiB, parsed by `parseFacts` and `ShapingFactsSchema`. | `repository-files.ts`, `src/shared/shaping.ts` |
| Memory index | `hasRepoMemory()` tests for `.agents/memory/MEMORY.md` as a regular file inside the tree; a symlink out of the repository is ignored everywhere. | `src/server/memory.ts`, `src/shared/memory.ts`, `docs/repository-memory.md` |
| Standards version | Nothing. No code or doc stores a standards version for a repository. FR-02's `version` is the content release tag a selector may pin; FR-03 section 3 keeps the facts file flat with "no metadata keys". | Search of `src`; FR-02 3.6; FR-03 section 3 |
| Git checkout test | `insideWorkTree()` answers `worktree`, `not-worktree` or `unknown`. `resolveRepoRoot` folds "not a repository", "Git did not answer" and "missing" into null and counts a bare repository. `mainRepoRoot` maps a linked worktree to its main checkout. | `src/server/repos.ts`, `src/server/util/git.ts` |
| Default branch, locally | `sourceRef()` reads `refs/remotes/origin/HEAD`, then `origin/main`, `origin/master`, `main`, `master`, with no network. Dispatch itself asks the remote (`remoteDefaultRef`). | `src/server/diff.ts`, `src/server/git/remote-default.ts` |
| Repository list | No registry table and no "repository added" event. The list is a directory scan (`scanRepos`, cached in `repo-index-cache.json`); saving the index emits only `repo_index_changed`. | `src/server/repos.ts`, `src/server/routes.ts` |
| Per-repository state | Lists inside `app_config` blobs (allowlists, `ui.trustStaged`). The nearest precedent for "hidden until" is the `attention_snoozes` table (daemon clock, one row per item). | `src/server/db.ts`, `src/server/attention-snoozes.ts` |
| Task kinds | `TASK_KINDS` is append-only. `ship` defaults to No-Mistakes Review, whose last stage is the verified Pull Request action. The ship contract withholds commit, push, pull request and CI from the first turn. A repository's `.claude/skills/ship/SKILL.md` is appended to turn one only with the `headless-mode` flag on. | `src/shared/types.ts`, `src/shared/task.ts`, `src/server/task-contract.ts`, `src/server/instructions/repo-task-skill.ts`, `src/server/dispatcher.ts` |
| Draft and push | Draft is the machine-wide `alwaysDraftPr` (default off); when off, the Pull Request skill follows the task's own instructions. No guard refuses a push to a default branch for any kind: safety is by construction (a fresh `harness/<slug>-<id>` branch, or a detached native lease) and by the ship contract. | `src/shared/protocol.ts`, `skills/pull-request/SKILL.md`, `src/server/dispatcher.ts` |
| Open pull request lookup | The pull request poller asks `gh pr list --head <branch>`, keyed on one branch, so it cannot find a previous run's pull request on another branch. | `src/server/pr.ts` |
| Empty diff | Foreman decides an empty diff without a model call (`outcome: "empty"`), and a workflow has an unchanged-repository proof. | `src/server/foreman/worker.ts`, `src/server/workflows/unchanged-repository.ts` |
| Required skill gate | Dispatch refuses with "Enable Skills and the {id} skill" when a required catalog skill is off (`planDispatchBlock`, `skillInvocationForAgent`). | `src/server/plans/skills.ts`, `src/server/skills/invoke.ts` |
| Task creation | Every creator ends in `TaskManager.create`. The dashboard posts `/api/tasks`; home dispatch files through `fileTask` in `drafts.ts` (no title or labels, `stampTaskOrigin("home-session")`). | `src/server/tasks.ts`, `src/server/routes.ts`, `src/server/home-dispatch/drafts.ts` |
| Dispatch form notes | `StandingInstructionsNote` follows every attached repository, debounces 250 ms, aborts stale reads and renders a `dispatch-wait-note`. The machine-level environment notes sit above it with "Fix in Setup". | `src/web/components/DispatchModal.tsx`, `src/web/components/StandingInstructionsNote.tsx` |
| Existing "setup" surfaces | Settings > Setup (machine checks, a "Repositories" family), the first-run "Machine setup needs attention" banner with "Open Setup", the dispatch form's environment checks with "Fix in Setup", the UpstartClaw core check that names "the setup skill", and `mctl setup` / `mctl doctor` (headless mode). None checks a repository's own agent context. | `src/web/components/SetupPanel.tsx`, `SetupBanner.tsx`, `src/shared/environment-checks.ts`, `src/server/environment/upstartclaw.ts`, `src/cli/setup-steps/` |
| Stalled-workflow nudge | An inbox message typed into a stuck session from the Stuck and Stalled cards, and the workflow engine's `unchanged_evidence_nudge`. Both are about one session's progress. | `src/shared/inbox.ts`, `src/web/components/StuckCard.tsx`, `src/server/workflows/manager.ts` |
| Registration (CLI) | `POST /dispatch/sessions` derives the repository from `cwd` itself, stores it, auto-trusts it on the registration that created the row, and answers with additive optional blocks (`trust`, `global`, `banner`). The v2 mod renders the `trust` block as toasts (`trust-notice.ts`) and ignores `banner`. | `src/server/home-dispatch/sessions.ts`, `src/shared/home-dispatch.ts`, `src/modv2/hooks/` |
| CLI carriers | The v2 banner card is pinned at three rows and can be hidden. The start menu holds only new work and Just chat (modv2-launcher decision 8), shows for 1.5 s on a fresh start and stores nothing when left. Toasts have no actions. Pane items must be tasks. The band above the prompt already draws a button (`1 Open`). Every v2 mod commit is Ife's. | `src/modv2/hooks/banner.ts`, `launcher.ts`, `register.ts`, `src/shared/launcher-menu.ts`, `docs/plans/modv2-launcher/plan.md` |
| Mod call rule | The mod calls only `/api/health` and `/dispatch/*` (7.10). A `/dispatch` route needs an entry in `HOME_DISPATCH_ROUTES`, a delegating registration in `routes.ts`, and the repository from `requireHomeSession`, never the body. A new flag id containing `headless` or `dispatch` fails `test/home-dispatch-routes.test.ts`. | `src/mod/allowed-calls.json`, `src/server/home-dispatch/routes.ts`, `sessions.ts` |

Two consequences shape the design:

- **The spec's mechanism, kept and adapted to D1.** FR-03 section 8 puts the check "in the Mission Control repository-files gatherer that already reads the facts file". As shipped, that gatherer reads only operator-configured paths, is off by default, and runs only inside shaping: after a task and its worktree exist, and never for a home session. So the check becomes a second entry point of the gatherer, with fixed paths, and the D1 triggers call it directly instead of waiting for a configured shaper or a shaping run (4.1). Section 8 of the spec is marked PROPOSED; Deepak should see this adaptation.
- **The live spec lags two decisions.** FR-03 v4 still marks Q9 and Q10 PROPOSED. The brief records that Jordan decided both on 2026-12-11 ("with the defaults"). This plan treats them as decided; the spec text is Deepak's to update.

## 3. Requirements

| # | Requirement | Source |
|---|---|---|
| R1 | Detect a repository that has not run setup deterministically, with no model call, in the repository-files gatherer: no AGENTS.md, no `.agents/repo-facts.json`, no `.agents/memory/` layout, or facts older than the standards version. | Brief; FR-03 sections 6 and 8 |
| R2 | One result, rendered by both the Mission Control UI and the Claude Code mod. | FR-03 section 8 |
| R3 | The nudge offers a separate setup task next to the user's own task, never opens a pull request by itself, is dismissible, and is not the stalled-workflow nudge. | Brief; FR-03 section 8 |
| R4 | A dismissal is stored per repository in Mission Control local state and keeps the nudge quiet for 7 days. | Q9, decided by Jordan 2026-12-11 |
| R5 | No nudge for a directory that is not a git checkout; a "never ask for this repository" choice. | Q10, decided by Jordan 2026-12-11 |
| R6 | The setup task runs the setup skill on the repository, as kind `ship` unless a better kind is justified; Mission Control opens a draft pull request. | Brief; FR-03 section 4 |
| R7 | The setup task first checks for an open pull request from a previous run and stops if one exists (no mass pull requests). | Brief; FR-02 2a.4 and section 5; FR-03 sections 4 and 8 |
| R8 | The setup task never pushes to a default branch. | Brief; FR-03 section 2 step 6 |
| R9 | Phase 4 is buildable by Jordan or Ife, with what Ife's side needs stated. | Brief |
| R10 | Say what can merge by about 2026-12-23 and what carries to Q1. | Brief |
| R11 | Nothing Upstart-specific in Mission Control code. | FR-02 section 2b |
| R12 | New user-facing behavior behind a preview flag, with the ungated parts named; every UI change has a Playwright spec. | `AGENTS.md`, `docs/feature-flags.md` |

## 4. Design

### 4.1 The setup check, in the repository-files gatherer (phase 3a)

The gatherer's own module, `src/server/shaping/builtin/repository-files.ts`, exports a second entry point beside `callRepositoryFiles`:

```ts
checkRepositorySetup(repoRoot: string, opts?: { signal?: AbortSignal }): Promise<RepoSetupCheck>
```

It is part of the gatherer, not a copy of it. It validates the facts file with the gatherer's own `parseFacts` and `REPOSITORY_FACTS_MAX_BYTES`, and applies the gatherer's rule that a link out of the repository is not the file. It reads a committed tree rather than a worktree, so the gatherer gains a tree reader beside `readWorktreeFile`: `gitTreeEntries` and `gitBlobPrefix` move from `src/server/standards.ts` to `src/server/util/git-tree.ts`, which both import. The gatherer's shaping behavior (`callRepositoryFiles`, its options, its reply) does not change. Jordan's triggers (D1) reach the check through `src/server/repo-setup/state.ts` (4.2); none waits for a configured shaper, the `task-shaping` flag or a shaping run.

1. **Is it a checkout?** `insideWorkTree(repoRoot)`. `not-worktree` gives `{ state: "not-applicable", why: "not-a-checkout" }`; `unknown` gives `why: "unknown"`. Neither ever nudges (R5). A bare repository is `not-worktree`. The key is `mainRepoRoot(repoRoot)`, so every worktree of one repository shares one answer and one dismissal.
2. **Which commit?** `sourceRef(root)`, local only. When it finds no default-branch ref (no `origin/HEAD` and no `main` or `master`, for example a local repository whose only branch is `trunk`), the main checkout's `HEAD` commit stands in for it. A repository with no commit at all (an unborn `HEAD`) has nothing committed, so the check answers `needed` with `no-agents-md`, `no-repo-facts` and `no-memory-index`, and `ref` and `baseOid` null, without reading a tree. It is a git checkout missing every setup file, and Q10 excludes only directories that are not git checkouts. Start refuses it until its first commit (4.3 step 1).
3. **Read the tree once.** `git ls-tree -z --long <ref> -- AGENTS.md .agents/repo-facts.json .agents/memory/MEMORY.md`, bounded like `gitTreeEntries` in `src/server/standards.ts`. A path counts only as a regular blob (`100644` or `100755`). For `AGENTS.md` only, a symlink blob whose target is a relative path inside the repository that the tree also holds counts too, because linking `AGENTS.md` and `CLAUDE.md` is common. The memory index must be a regular blob, matching `docs/repository-memory.md`.
4. **Read the facts file** when present, at most `REPOSITORY_FACTS_MAX_BYTES` (64 KiB), with `gitBlobPrefix`, and validate it with the gatherer's `parseFacts`, so "what a valid facts file is" has one definition.
5. **Answer.**

| Result | When |
|---|---|
| `{ state: "set-up", ref, baseOid }` | All three present and the facts file valid |
| `{ state: "needed", ref, baseOid, reasons }` | One or more reasons below. `ref` and `baseOid` are null for a repository with no commit. |
| `{ state: "not-applicable", why }` | `not-a-checkout`, `unknown` |
| `{ state: "error", reason }` | Git failed or timed out after the checkout test passed. Never nudges. |

`REPO_SETUP_REASONS`, append-only: `no-agents-md`, `no-repo-facts`, `repo-facts-invalid`, `no-memory-index`, `facts-stale`. `facts-stale` is declared now so the contract never changes shape, and is produced only once a stamp exists (D6).

**Cost and caching.** Each read runs `rev-parse` on the ref (milliseconds). A miss adds one `ls-tree` and, when present, one `cat-file`. Results are cached in memory by `(root, baseOid)` (`baseOid` `unborn` for a repository with no commit, so its first commit misses the cache), at most 256 entries, so a repeated read for an unchanged default branch costs one `rev-parse`. The next fetch moves `baseOid` and the cache misses by itself. Every git call has a 15-second deadline and honors the caller's signal.

**Scope.** Only the repository root is checked. Per-package scopes in a monorepo wait for Q5.

### 4.2 Per-repository state and the show decision (phase 3a)

Two new tables, created beside their upgrade path at the next schema number when 3a merges (132 at the time of writing):

**`repo_setup_prompts`**

| Column | Meaning |
|---|---|
| `repo_root` | Primary key: the canonical main checkout root (`mainRepoRoot`) |
| `quiet_until` | Epoch ms on the daemon's clock, or null. "Not now" sets now + 7 days when none is running (R4). Cleared by "Ask again". |
| `never_at` | When "Never for this repository" was first chosen, or null (R5). Cleared only by "Ask again". |
| `updated_at` | Last change |

Mission Control local state, as Q9 decided: the daemon's SQLite, on this machine only, never in the repository and not backed up as a setting. An expired `quiet_until` is ignored when read, so no sweep or timer is needed.

**Repeated choices and Ask again.** `later` sets `quiet_until` to now + 7 days only when no quiet period is running; a repeated Not now while one runs keeps the first `quiet_until`. `never` sets `never_at` only when it is null; a repeated Never keeps the first. `reset` (Ask again) clears both `never_at` and `quiet_until`, so the nudge returns at once unless the check or an open setup task hides it. Start changes neither. Both routes apply this rule, so a repeated choice from either surface changes nothing.

**`repo_setup_tasks`**, append-only: one row per setup task Mission Control files (phase 2), never updated or deleted.

| Column | Meaning |
|---|---|
| `task_id` | Primary key: the setup task |
| `repo_root` | The repository it was filed for (`mainRepoRoot`), indexed |
| `filed_at` | When it was filed |

A row is a setup task's one durable identity. `isRepoSetupTask(taskId)` in `state.ts` is true when the task has a row, whatever its status and however many setup tasks the repository has had since. The previous-run lookup, the launch recheck and the Pull Request stage check (4.3) all use it. The `agent-setup` label is for people to filter by, not the identity, because an operator can edit labels.

`openPreviousSetupRun(repoRoot, { launching? })` in `state.ts` is the local record reader, with no network call. It reads those rows and answers `{ openTask, candidates }`. `openTask` is the newest setup task for the repository that is not done, cancelled or failed, leaving out `launching`. `candidates` are the recorded, unmerged pull request URLs of every setup task for the repository, `launching` included, from a new reader, `unmergedPrUrlsForTask(taskId)` in `src/server/db.ts`: every URL on the task's current and historical bindings that no binding records as merged. `primaryRepoPrForTask` is not used here, because it returns one URL and prefers a merged one, which would hide a current open pull request behind an earlier merged one. The view calls this reader directly; the filer and the launch recheck reach it through phase 2's full lookup, `findPreviousSetupRun` (4.3).

`src/server/repo-setup/state.ts` calls the gatherer's `checkRepositorySetup` and folds its answer and the row into one view. Renderers draw `prompt.show` and never recompute it:

```ts
interface RepoSetupView {
  repoRoot: string;
  repoName: string;
  check: RepoSetupCheck;
  prompt: {
    show: boolean;
    hiddenBecause: "set-up" | "not-applicable" | "error" | "quiet" | "never" | "task-open" | null;
    quietUntil: number | null;
    setupTask: { id: string; title: string; status: TaskStatus } | null;
  };
}
```

`show` is true only when the check says `needed`, no quiet period is running, "never" is not set, and `openPreviousSetupRun` finds no `openTask` (when it finds one, `prompt.setupTask` is that task). The first matching reason, in that order, fills `hiddenBecause`. A `ship` task stays open until its pull request merges, so the usual open setup pull request already hides the nudge through its open task. A finished setup task's recorded pull request does not hide it: `primaryRepoPrForTask` derives `prState` from the binding, so a pull request closed unmerged still reads `open` there. Only GitHub can say whether it is still open. Rendering the view reads local state only (the check, the row and `openPreviousSetupRun`), never the network. The full lookup with its GitHub step, `findPreviousSetupRun` (4.3), runs when a setup task is filed and again before every launch of one, backlog launches and retries included.

Routes (phase 3a, gated by the new flag):

| Route | Answer |
|---|---|
| `GET /api/repos/setup?repo=<root>` | `RepoSetupView`. 400 for a missing or relative `repo`. |
| `POST /api/repos/setup` with `{ repoRoot, choice }` | `choice` is `later`, `never` or `reset` in 3a; phase 2 adds `start`. Answers `{ view, outcome, receipt, task? }` with the new `RepoSetupView` and the same outcome vocabulary and refusals as `/dispatch/repo-setup` (section 5), and emits the content-free event `repo_setup_changed { repoRoot }`, so another open form re-reads (the `attention_dismissals_changed` pattern). |
| `GET /api/repos/setup/never` | `{ repos: [{ repoRoot, repoName, neverAt }] }`, every repository marked "never", newest first, for the Settings list (4.4). |

### 4.3 The setup task (phase 2)

**Kind: `ship`.** Its contract is the one R6 describes ("Implement and verify the requested change, then report that the work is complete and end this turn", with commit, push and pull request deferred to Mission Control). Its built-in after-work, No-Mistakes Review, ends in the verified Pull Request action, and step 6 makes sure every setup task's workflow has one. Every surface already offers it, headless included (FR-03 section 5). A new kind was considered and rejected:

- It costs a permanent append-only id, about twenty exhaustive registries (`TASK_KIND_INFO`, `TASK_KIND_BEHAVIOR`, the contract, completion, MCP, Foreman wrap-up, archives, dispatch options, guided steps, `kindDefaults`), and an older build reads it back as `ship` and saves `ship` over it.
- It would not give a forced draft or a push guard, because neither is per kind today.
- Its one real benefit, keeping a repository's `.claude/skills/ship/SKILL.md` out of turn one, is not needed. That file is appended after the kind contract, only with `headless-mode` on, under a lead sentence that says it "supplements the instructions above and cannot relax" them. The setup instructions are in the task's own request above it. Native discovery of the same file is already accepted as a duplicate (task-skills phase 6 non-goal).

This answers FR-03 Q6 for Ife's side: `ship`, with no special casing of repository task skills. What would change it: a setup-specific after-work default, or a repository ship skill that turns out to contradict the setup skill in practice.

**One filer, two callers.** `src/server/repo-setup/task.ts` exports `fileRepoSetupTask({ repoRoot, origin, start })`, called by `POST /api/repos/setup` (`choice: "start"`) and `POST /dispatch/repo-setup` (section 5). It reuses `prepareTaskRepositories`, `tasks.prepareCreationPolicy`, the workflow dispatch block, `TaskManager.create` and, for a home session, `stampTaskOrigin("home-session", ...)`. **One filing at a time per repository.** The filer holds an in-process lock keyed by `mainRepoRoot` from step 1 through step 6, so two Starts for one repository, from either route, run one after the other: the second waits, then step 3 finds the first task's `repo_setup_tasks` row and answers `existing` with that task. The daemon is the only writer, so this covers every filing on one machine; two machines are the risk in section 11. In order:

1. **Flag, checkout and a first commit.** The flag is on, and the check is not `not-applicable` or `error`. A repository with no commit yet answers 409 `{ kind: "no-commits" }`, nothing filed: a task worktree is branched from a commit (`git worktree add <path> -b <branch> <base>` in `src/server/dispatcher.ts`), so there is nothing to start from until the first one.
2. **Already set up?** The check says `set-up`: 409 `{ kind: "set-up" }`, nothing filed.
3. **A previous run in Mission Control's own record?** Steps 3 and 4 are one function, `findPreviousSetupRun(repoRoot, { launching? })` in `src/server/repo-setup/open-pr.ts`, answering `none`, `existing`, `open` or `unknown`. It first calls the local reader `openPreviousSetupRun` (4.2) with the same `launching`, which reads every `repo_setup_tasks` row for this repository, whatever the task's status.
   - An `openTask`: the internal result `{ kind: "existing", task }`, which both routes answer as 200 `{ outcome: "existing", task, receipt }` (below); nothing filed. A `ship` task stays open until its pull request merges.
   - The `candidates`, every setup task's recorded, unmerged pull request URL, cancelled and failed tasks included, go to step 4. None is refused on the record alone, because the record reads a pull request closed unmerged as `open`.
4. **A previous run's open pull request on GitHub, from any machine?** When the repository's `origin` is on GitHub, list its open pull requests once, in the repository root as `src/server/pr.ts` runs `gh`: `gh pr list --state open --limit 1000 --json url,headRefName,body,files`. A pull request counts as a previous setup run when any one of these holds, so none is relied on alone:
   - its URL is one of step 3's candidates, Mission Control's own record of a setup task this machine filed;
   - its description carries the marker line (below);
   - its head branch starts with `harness/set-up-agent-context-in-`, the prefix Mission Control's git-fallback branch name (`harness/<slugify(title)>-<id>`) gives a setup task; a native lease names its own branch, which the other signals cover;
   - it adds, changes or deletes a setup file: `AGENTS.md` or `CLAUDE.md` at any depth, `.agents/repo-facts.json`, or anything under `.agents/memory/` (`isRepoSetupPath` in `src/shared/repo-setup.ts`). These are the only files the setup skill writes (FR-03 sections 2 and 3; assumption A3), and a setup run that changed nothing ends with no pull request (Foreman's empty-diff rule). So every open pull request a previous setup run produced changes at least one of them, from any machine, on any branch name, with or without the marker. This signal alone carries the guarantee; the other three name the run more precisely.

   A match gives 409 `{ kind: "open-pr", url }`, nothing filed. If `gh` fails or times out for a GitHub repository, or returns 1000 pull requests (the list may be cut), the answer is 503 with the reason and nothing is filed: refusing is cheap, a duplicate pull request is not. A repository with no GitHub remote has no pull request to find and skips this step.
5. **Skill gate.** The setup skill must be enabled for the harness the task will run, through the required-skill pattern (`skillInvocationForAgent`): "Enable Skills and the setup skill before starting an agent setup task."
6. **File.** `TaskManager.create` with kind `ship`, title `Set up agent context in {repoName}`, the task label `agent-setup`, an explicit `workflowId`: the operator's `ship` default (`taskDefaultWorkflowId` in `src/shared/task.ts`) when that workflow's current version has a session-action stage whose `completion.kind` is `pull_request`, and otherwise the built-in No-Mistakes Review (`NO_MISTAKES_REVIEW_WORKFLOW_ID` in `src/shared/builtin-workflow.ts`), so every setup task has a Pull Request action to open the draft pull request R6 promises, and the intent below. Then add its `repo_setup_tasks` row. With `start`, dispatch it through the same path the dashboard and `drafts.ts` use. What a refused launch leaves behind is in the refusal table below.

**How both routes answer.** The kinds in steps 1 to 5 are the filer's and `findPreviousSetupRun`'s internal results, and both routes serialize them the same way: `existing` becomes 200 `{ outcome: "existing", task: { id, title }, receipt }` (with `view` on `/api/repos/setup` and `choice` on `/dispatch/repo-setup`); `set-up`, `no-commits` and `open-pr` become 409 in the refusal shape (section 5); `unknown` and the skill gate become 503 `unavailable`. The launch recheck's `existing` maps the same way for a Start that filed and launched at once.

**Again at every launch.** In `src/server/dispatcher.ts`, beside the pinned base and the planning-skill resolution that already run before anything is provisioned, a task with a `repo_setup_tasks` row (`isRepoSetupTask`) calls the same step 3 and 4 lookup, `findPreviousSetupRun(repoRoot, { launching: taskId })`, with all four signals: its own open status does not count, another open setup task does, and its own recorded pull request is a candidate. A row never moves, so an older setup task retried after a newer one was filed is checked the same way. Another open setup task, a matching pull request or an `unknown` answer throws there, so the task lands in `failed` with the reason and the pull request's URL on its card, before any worktree or model turn. This covers a task that waited in the backlog, a retry, and a dispatch from any surface. A Start with `start: true` runs the lookup at filing and again at launch, a few seconds apart; the cost is one more `gh` call.

**Where each refusal lands.** Each refusal leaves one task state and gives one receipt:

| Refused by | Refusals | Task | Start answers |
|---|---|---|---|
| The filer, steps 1 to 5 | `no-commits`, `set-up`, an open setup task, a previous run's open pull request, a `gh` failure, the skill gate | None filed | 409 with its `kind`, 200 `existing`, or 503 `unavailable` (a `gh` failure, or the skill gate with its fix as the receipt) |
| `TaskManager.dispatch`'s door, before `dispatch` runs (`src/server/tasks.ts`: the launch hold, a disabled agent, dependency blockers) | The door's own reason | Filed and left in the backlog with that reason | 200 `filed` with `task`, and a receipt that names the refusal |
| The launch recheck inside `dispatch` | Another open setup task, a previous run's open pull request, or a `gh` failure | Filed, then `failed` with the reason and URL on its card | 200 `existing` with the other open setup task, 409 `open-pr` with `url` and `task`, or 503 `unavailable` with `task`; each receipt names the failed task |

Every Start answer, 200, 409 or 503, carries `receipt` from `repoSetupReceipt`, and both surfaces show it as it is (4.4, 4.5). A setup task launched later, from the backlog, a schedule or a retry, has no Start answer; its card carries the same reason.

**The intent**, built by one browser-safe function, `repoSetupTaskIntent({ repoName, invocation })` in `src/shared/repo-setup.ts`, with the skill invocation rendered by the server for the task's harness, so the dashboard and home dispatch file identical tasks:

- First step: run `repoSetupPrCheckCommand()`, the list in step 4 with a `--jq` filter for the three signals a pull request itself carries (marker, branch prefix, setup files), the last of which finds every setup pull request. If it prints any pull request, call `report_blocker` with its URL and stop without editing anything. This is R7's "first checks", for a task that waited in the backlog or was retried.
- Run the setup skill (invocation rendered by `skillInvocationForAgent`, never hand-written) on this repository, and leave every change in the worktree. Change no file the setup skill does not write.
- Rules for the later pull request step: open it as a draft; put the marker line `<!-- mission-control-agent-setup -->` and the visible line `mission-control-agent-setup` (both from `REPO_SETUP_PR_MARKER`) in its description; push only this task's own branch, never the default branch.

**Draft.** The Pull Request skill follows the task's own instructions when `alwaysDraftPr` is off and forces a draft when it is on, so either way the setup pull request opens as a draft.

**Never pushing to a default branch (R8).** No kind has a git-level push guard today, and this plan does not add one: it would apply to every kind and needs its own design (section 9). The guarantee rests on five things:

- **Construction.** The task works on its own `harness/` branch or a detached lease, and the ship contract forbids any push in the work turn.
- **Instruction.** The only push Mission Control ever asks for, in the Pull Request action, is the task branch, and the intent forbids any other.
- **A check before the push, in phase 2.** Before the Pull Request action asks a setup task to push, phase 2 compares the branch the action would name with the repository's default branch (the branch `sourceRef` resolves). When they match, the stage fails with the reason below and no push is asked for, so the only branch a setup task is ever asked to push is its own.
- **The skill's own rule.** FR-03 section 2 step 6.
- **A deterministic check in phase 2, in the Pull Request stage.** The stage's publication proof (`readUnchangedRepository` in `src/server/workflows/unchanged-repository.ts`) treats a checkout whose head is already contained in the default branch as unchanged, which would let a push straight to the default branch pass quietly. For a setup task, that case fails the stage instead when all three hold: the unchanged proof holds, the head differs from the base the task was provisioned from, and Mission Control recorded no pull request for the task. It fails with the reason "Agent setup work reached the default branch without a pull request", so the run parks where the operator sees it (Runs, Needs you). A session blocker would not do: blockers are cleared when a task ends.

**Nothing to do.** The skill is idempotent. If it changes nothing (the repository was set up on a branch the check did not see), Foreman's empty-diff rule completes the run without a model call and no pull request opens. The check above leaves this case alone: a head equal to the task's provisioned base has nothing of the task's on it, so it stays unchanged. Phase 2 tests both paths.

### 4.4 The dashboard nudge (phase 3b)

- **Where.** `RepoSetupNote` inside the new-task form body, directly under `StandingInstructionsNote`, following every attached repository the way that note does (250 ms debounce, aborted stale reads, one `GET /api/repos/setup` per repository). The modal shell supplies the inset. One row per repository whose `prompt.show` is true. It shows on every visit until a choice is made (D2): each time a new-task form has the repository selected.
- **What it says.** `{repoName} is not set up for agents: no AGENTS.md · no repo facts · no memory index`, listing only the reasons present (shared copy, section 4.7). Three buttons: **Start agent setup** (primary), **Not now** (tooltip "Hide for 7 days") and **Never for this repository**.
- **What the buttons do.** Each posts `POST /api/repos/setup`. Start files the separate setup task and replaces the row with the answer's shared `receipt` (`repoSetupReceipt`), with an Open link whenever the answer carries `task`. The receipt says what happened: the task started; it was filed but held in the backlog, naming the hold (for example the launch hold); an open setup task already exists; or a refusal, with the pull request link for `open-pr`. A 200, 409 or 503 answer renders the same way. The user's own task, its fields and its Submit are never touched.
- **Not a status notice.** The note draws controls, so it does not hide on click (`AGENTS.md`, status-notice rule). Receipts follow the same rule by what each draws. A receipt with no link (a refusal such as `set-up`, `no-commits` or `unavailable` before anything was filed) is a status notice: it hides on click and has one Dismiss button for the keyboard. A receipt with an Open link or a pull request link drew a control, so a click on it does not hide it; the link opens the task or pull request, and the receipt stays until the form closes or its repository leaves the form.
- **"Ask again".** Settings > Dispatch gets a short list, "Repositories that never show the agent setup note", each row with **Ask again** (`choice: "reset"`). It reads `GET /api/repos/setup/never`; it is operational state, not a `mission_settings` key.
- **Not in v1.** The resident and ensemble dispatch forms, the board, and the task detail.

### 4.5 The CLI nudge (phase 4)

- **Carrier: a row in the band above the prompt,** drawn by the v2 mod as a third child of the `AbovePrompt` render, under the band, with three buttons: **s Start agent setup**, **l Not now**, **n Never for this repo**. Letters, because the start menu holds digits and the banner holds `i`.
- **Why this carrier:**
  - The banner card is pinned at three rows, can be hidden, and v2 ignores the daemon's `banner` lines.
  - The start menu stores nothing when left, has no place for "not now" or "never", and modv2-launcher decision 8 keeps it to new work and Just chat.
  - `mctl` shows nothing inside the session.
  - Toasts have no actions, and pane items must be tasks.
  - The band already draws a button, and the `trust` block shows the pattern: the daemon decides, the mod draws.
- **When.** The registration answer carries `repoSetup` only when the view says `show`, the session `created` its row, the source is `startup`, the session is interactive, and no prompt has been sent yet. Every Claude Code session started in the repository is a visit (D2). The mod draws the row once per process (a `/clear` registers a new session id and must not redraw it), never while the start dialog is open, and drops it at the first prompt or a choice.
- **Choices.** Each button posts `POST /dispatch/repo-setup` with `{ sessionId, choice }`. The daemon takes the repository from the stored session (`requireHomeSession`), runs the same filer or state change as the dashboard, and answers with a `receipt` line, which the mod toasts.
- **A choice made elsewhere.** The row reads the view once, at registration. A choice made on the dashboard afterwards does not withdraw a row already drawn; the row still leaves at the first prompt. A key pressed on it is answered from the current state: Start files the task or returns the existing one, and Not now or Never changes nothing, because a repeated choice keeps the first `quiet_until` or `never_at` (4.2). The next session in the repository reflects the choice, and Not now in the CLI updates an open dashboard form at once through `repo_setup_changed`.
- **Attention inbox rule.** `AGENTS.md` routes session-initiated requests for input to the attention inbox. This row is not one: no agent session asks anything. It is Mission Control's own proposal, drawn where the user starts work, like the start dialog. If the phase 4 reviewer reads the rule differently, the fallback is a toast plus the same three choices behind `/mission-dispatch setup`.

### 4.6 The flow

```mermaid
flowchart LR
  DF[Dashboard new-task form] -->|GET /api/repos/setup| V[Setup view: check + state]
  REG[Claude Code session registers] -->|POST /dispatch/sessions| V
  V --> C[repository-files gatherer: checkRepositorySetup, default branch tree, no network]
  V --> S[(repo_setup_prompts and repo_setup_tasks)]
  V -->|show| NOTE[RepoSetupNote in the form]
  V -->|repoSetup block| ROW[v2 mod row above the prompt]
  NOTE -->|POST /api/repos/setup| CH[Choice: start, later, never, reset]
  ROW -->|POST /dispatch/repo-setup| CH
  CH -->|later, never| S
  CH -->|start| F[fileRepoSetupTask]
  F -->|previous setup task or its PR open?| S
  F -->|previous run's PR open?| GH[gh pr list: record, marker, branch prefix, setup files]
  F -->|ship task| W[Launch recheck, then the worker runs the setup skill]
  W -->|after-work| PR[Draft pull request on the task branch]
```

### 4.7 Words

The nudge shares no words with the existing setup surfaces. It never says "Setup" alone, "Open Setup", "Fix in Setup", "setup check", "Machine setup", "setup reminder", "Re-check", "Repositories" or "mctl setup", and it never names "the setup skill" bare, which the UpstartClaw check already does. It always names the repository. All copy comes from one shared function, `repoSetupCopy(view)` in `src/shared/repo-setup.ts`, used by the dashboard and the mod.

### 4.8 The preview flag, and what is not gated

A new preview flag, `repo-setup` ("Agent setup prompts"), off by default. Its id avoids `headless` and `dispatch` (route test). It gates the check routes, the choice routes, the filer, the `repoSetup` registration block, the dashboard note and the Settings list. With it off, `/api/repos/setup` answers 404 through `requireFeature`, `/dispatch/repo-setup` answers 404 with `feature: "repo-setup"`, and the registration answer carries no `repoSetup` block. The CLI also needs `headless-mode`, like every `/dispatch` route.

Not gated, and named so no phase claims otherwise:

- The migration, which creates an empty table.
- The shared schemas, the reasons tuple and the copy function.
- The v2 mod's row code, which is inert while the block is absent.
- The gatherer's `checkRepositorySetup` entry point, which only the gated routes call; the gatherer's shaping behavior does not change.
- Moving `gitTreeEntries` and `gitBlobPrefix` into `src/server/util/git-tree.ts`, which changes no behavior of `src/server/standards.ts`.

Default-on and retirement are later pull requests (`docs/feature-flags.md`, "Three pull requests per flag").

## 5. Contract for phase 4

Phase 3a lands every shape below unchanged, in its own `contract:` commit, and Ife builds phase 4 against it (D3). Later changes only add.

**Shared, `src/shared/repo-setup.ts`** (browser safe, no `node:` imports):

```ts
export const REPO_SETUP_FLAG_ID = "repo-setup";
export const REPO_SETUP_REASONS = ["no-agents-md", "no-repo-facts", "repo-facts-invalid",
  "no-memory-index", "facts-stale"] as const;           // append-only
export const REPO_SETUP_CHOICES = ["start", "later", "never", "reset"] as const;
export const REPO_SETUP_QUIET_MS = 7 * 24 * 60 * 60 * 1000;
export const REPO_SETUP_PR_MARKER = "mission-control-agent-setup";
export const REPO_SETUP_TASK_LABEL = "agent-setup";
export function repoSetupCopy(input: { repoName: string; reasons: RepoSetupReason[] }):
  { line: string; start: string; later: string; never: string };   // line fits 72 columns
```

**Registration answer**, one optional block on `HomeSessionRegistrationAnswer`:

```ts
repoSetup?: {
  repoName: string;
  reasons: RepoSetupReason[];       // non-empty
  line: string;                     // repoSetupCopy(...).line, worded by the daemon
}
```

Absent whenever the view's `show` is false or the registration conditions in 4.5 do not hold.

**Route**, one entry in `HOME_DISPATCH_ROUTES`, delegating to a handler module:

| Route | Body | Answer |
|---|---|---|
| `POST /dispatch/repo-setup` | `{ sessionId, choice: "start" \| "later" \| "never" }` | 200 `{ choice, outcome: "filed" \| "existing" \| "recorded", receipt, task?: { id, title } }`, where `existing` returns the open setup task instead of filing another. 409 and 503 share one refusal shape, `{ error, kind, url?, task?, receipt }`. With 409, `kind` is `set-up`, `open-pr` or `no-commits`. With 503 it is `unavailable`: the pull request check could not answer, the setup skill is off, or `start` before phase 2. `task` is present when a filed task's launch was refused (4.3). Every answer carries its receipt, which the surface shows as it is. 404 with the flag off. |

`reset` is dashboard-only. The repository is always the stored session's, never the body's. Every write from this route emits `repo_setup_changed { repoRoot }`, as `POST /api/repos/setup` does, so an open dashboard form refetches (4.5).

**What Ife's side needs:**

- The 3a contract commit to review, and the shared copy function (the mod already bundles `@shared`).
- A fake registration answer with and without `repoSetup` in `test/helpers/home-dispatch-fakes.ts`, which 3a adds.
- Phase 2 merged, so `start` files a real task (until then the route answers 503 `start is not available in this build`).
- Engine tests for the row: drawn once per process, not while the start dialog is open, gone after the first prompt or a choice, each button posting its choice and toasting the receipt. The mod has no E2E harness (`docs/plans/modv2-launcher/plan.md`), so engine tests stand in, as for the launcher.
- No change to `allowed-calls.json` (`/dispatch/` is already allowed) and no new mod flag.
- Every `src/modv2/` file stays Ife's (one owner per file, headless plan rule 8.1); phases 3a and 2 change no file there.

## 6. Phases

One pull request per phase, to `main`, branched from `main`. Phases 2, 3b and 4 start once 3a merges; 3b and 4 merge only after 2, so their Start buttons file real tasks when they land (`phased-plan.md`).

| Phase | Delivers | Size (non-test lines) | Builder | Target merge | Merges after |
|---|---|---|---|---|---|
| 3a. Setup check, state and contract | Flag; `checkRepositorySetup` in the repository-files gatherer, with its tree reader; `repo_setup_prompts`, `repo_setup_tasks` and their migration; the view and the show decision; `GET`/`POST /api/repos/setup` (`later`, `never`, `reset`); `repo_setup_changed`; the registration answer's `repoSetup` block; `POST /dispatch/repo-setup` for `later` and `never`; `src/shared/repo-setup.ts`; `GET /api/repos/setup/never`; `docs/repo-setup.md` | 450 to 600 | Jordan | 2026-12-16 | The planning pull request |
| 2. Setup task | `fileRepoSetupTask` with its preflight (Mission Control's record and the four-signal pull request lookup), rerun at every launch; the `start` choice on both routes; `repoSetupTaskIntent`; the skill gate; the Pull Request stage check for a push outside a pull request; docs | 400 to 550 | Jordan | 2026-12-18 | 3a |
| 3b. Dashboard nudge | `RepoSetupNote` in the new-task form; the receipt; the Settings > Dispatch list; a Playwright spec | 350 to 500 | Jordan | 2026-12-22 | 2 |
| 4. CLI nudge | The v2 mod row, its three buttons and receipts; engine and unit tests | 250 to 400 | Ife (D3) | 2026-12-23 (D5) | 2 |

Phase 2 builds against the skill name assumed in section 8 and can merge before phase 1 does: until the skill is in the catalog, the skill gate refuses with its fix. Its end-to-end check with the real skill runs once phase 1 merges (Deepak's target, 2026-12-17).

### 6.1 Phase 3a: setup check, state and contract

Goal: one deterministic answer per repository, the per-repository choices, and the final contract, so phases 2, 3b and 4 build in parallel.

- Register `repo-setup` in `src/shared/feature-flag-registry.ts` as a preview flag.
- Add `src/shared/repo-setup.ts` with every shape in section 5, in its own `contract:` commit.
- Add `checkRepositorySetup` to the gatherer module (4.1), move the tree helpers to `src/server/util/git-tree.ts`, and add `src/server/repo-setup/state.ts` (the table and the view, 4.2) and the `/api` routes through `parseBody`.
- Add the migration at the next schema number and its upgrade test.
- Add the `repoSetup` block to `registerSessionHandler`, and `POST /dispatch/repo-setup` for `later` and `never` (`start` answers 503 until phase 2), with the route table, `routes.ts`, the route-surface fixture and the schema-table rows.
- Add `GET /api/repos/setup/never` for the Settings list.
- Add `repo_setup_changed` to `ServerEvent` with its exhaustive `useEventStream` case, and decide its `LINE_INPUT_EVENTS` membership.
- Write `docs/repo-setup.md` with its check, state, routes and contract sections (phases 2 and 3 each add one section of their own), add the setup check to "The built-in gatherer" in `docs/task-shaping.md`, and link `docs/repo-setup.md` from `docs/README.md`, `docs/repository-memory.md`, `docs/headless-mode.md` and `docs/feature-flags.md`.

Exit:

- A temporary repository missing each file in turn reports exactly that reason, and an invalid facts file reports `repo-facts-invalid`.
- A complete one reports `set-up`.
- A plain directory, a bare repository and an unanswered git report `not-applicable` and never `show`.
- A repository with no commits reports `needed` with all three presence reasons and shows; one whose only branch is `trunk`, with no remote, is read at its `HEAD` commit.
- A file present only on a feature branch or uncommitted does not count.
- `later` hides the nudge until 7 days pass on a faked clock; `never` hides it until `reset`.
- A repeated `later` keeps the first `quiet_until`, a repeated `never` keeps the first `never_at`, and `reset` with both set clears both, so `show` is true again at once.
- An open setup task hides the nudge. A cancelled setup task with a recorded pull request does not, because the record cannot say whether that pull request is still open.
- A linked worktree shares its main checkout's answer.
- An older setup task keeps `isRepoSetupTask` after a newer one is filed, and `openPreviousSetupRun` with `launching` leaves out that task's open status but keeps its recorded pull request among the candidates.
- A setup task with an earlier merged binding and a current open pull request keeps the open URL among the candidates (`unmergedPrUrlsForTask`).
- The registration block appears only under the 4.5 conditions.
- The gatherer's existing shaping tests and the standards reader's tests pass unchanged.
- Flag off: 404 and no block.

### 6.2 Phase 2: setup task

Goal: one click files exactly one separate setup task per repository, which runs the skill and ends in a draft pull request on its own branch.

- Add `fileRepoSetupTask` (4.3) with steps 1 to 6 and the launch recheck, and wire `choice: "start"` into both routes.
- Add `repoSetupTaskIntent` to `src/shared/repo-setup.ts` (additive). It and the pull request lookup use phase 3a's `REPO_SETUP_PR_MARKER`, which this phase does not redefine.
- Add the skill gate for the setup skill, and the Pull Request stage check (4.3).
- Add the "The setup task" section to `docs/repo-setup.md`, and the one pointer from `docs/dispatch-and-backlog.md`.

Exit:

- Start files one `ship` task with the title, label, intent and an explicit workflow: the operator's `ship` default when it has a Pull Request action, otherwise the built-in No-Mistakes Review, so a default without one still ends in a draft pull request.
- A second Start returns the same task, and both routes answer it as 200 `{ outcome: "existing", task, receipt }`.
- Two Starts for one repository at the same time, one from each route, file one task; the later answer is `existing` with the first task's id.
- A fake `gh` listing a marked open pull request refuses with its URL and files nothing.
- An unmarked open pull request on the setup branch prefix refuses the same way, and so does one on any other branch, with no marker and no record, that changes any setup file; an open pull request that changes none of them does not.
- A repository with no commit refuses Start with `no-commits`.
- A setup task launched from the backlog while a previous run's pull request is open lands in `failed` with that pull request's URL, before any worktree.
- An older setup task retried after a newer one was filed is rechecked at launch, and a retry whose own recorded pull request is the only match is refused.
- The Pull Request action for a setup task names only its own branch, and a push run as asked leaves the default branch where it was; an action that would name the default branch fails before any push is asked for.
- A retry whose only match is a current open pull request, on a task that also has an earlier merged binding, is refused.
- With the launch hold on, Start leaves the filed task in the backlog and says so. A pull request that opens between filing and launch leaves the task `failed`, and Start answers 409 `open-pr` with the task.
- A cancelled setup task whose recorded pull request is in GitHub's open list refuses with that URL, with no marker, setup branch or facts change needed; one whose recorded pull request was closed unmerged does not refuse.
- A list of 1000 open pull requests answers 503.
- A failing `gh` for a GitHub repository files nothing and says why; a repository with no GitHub remote skips that step.
- A set-up repository refuses.
- The skill gate refuses when the skill is off.
- A fake worker that changes nothing completes through the empty-diff rule with no pull request.
- A setup task whose head is contained in the default branch and differs from its provisioned base, with no recorded pull request, fails the Pull Request stage with its reason instead of passing as unchanged. A head equal to its provisioned base stays unchanged and completes through the empty-diff rule. The check before the push has its own exit above.
- A home-session Start stamps `origin_surface = home-session`.

### 6.3 Phase 3b: dashboard nudge

Goal: the nudge in the new-task form, with its three choices and its receipt.

- Add `RepoSetupNote` beside `StandingInstructionsNote`, the receipt, and the Settings > Dispatch list with Ask again.
- Add `e2e/specs/repo-setup-nudge.spec.ts`: a fixture repository with no AGENTS.md shows the note. Not now hides it and survives a reload. Never hides it and Ask again brings it back. Start files a second task while the user's own task submits unchanged, and the row shows the shared receipt; with the launch hold on, the receipt names the hold. A receipt with no link hides on click; one with an Open or pull request link does not, and its link opens its target. A set-up fixture, a plain directory and flag off show nothing. Fake agents only, no model tokens.

Exit: the spec above passes, with a screenshot of the note in light and dark attached to the pull request.

### 6.4 Phase 4: CLI nudge

Goal: the same nudge above the Claude Code prompt.

- Draw the row from `answer.repoSetup` in `src/modv2/hooks/`, under the band, following 4.5.
- Post the choice to `/dispatch/repo-setup` and toast the `receipt`.
- Engine tests in `src/modv2/engine-tests/`, a unit test of the row model, and the banner, launcher and trust tests unchanged.

Exit: the engine tests in section 5 pass; the bundle's allowed-call scan and `mctl doctor`'s `mod-calls` check stay green.

## 7. Calendar

| Date | What |
|---|---|
| Fri 2026-12-11 | This plan filed for review |
| Mon 12-14 to Wed 12-16 | 3a built and merged (Jordan) |
| Wed 12-16 to Fri 12-18 | Phase 2 built and merged (Jordan) |
| Thu 12-17 | Phase 1 (the skill) targets merge (Deepak) |
| Wed 12-16 to Tue 12-22 | 3b built from the 3a contract, merged after phase 2 (Jordan) |
| Wed 12-16 to Wed 12-23 | Phase 4 built from the 3a contract, merged after phase 2 (Ife, D3) |
| Fri 12-18 to Mon 12-28 | Deepak out; nobody covers the skill. A skill defect found by phase 2's end-to-end run waits until 12-29. |

## 8. Dependencies and assumptions

| # | Assumption | If wrong |
|---|---|---|
| A1 | Phase 1 publishes the skill in this repository's catalog as `skills/setup/SKILL.md`, id `setup`, default-on like other catalog skills, in the Mission Control app bundle (FR-03 section 7). | One constant, `SETUP_SKILL_ID`, changes; invocation is rendered, never hand-written. |
| A2 | The skill leaves changes in the worktree and never commits, pushes or opens a pull request (FR-03 section 2 step 6). | The ship contract still holds the first turn; the Pull Request stage check catches a push. |
| A3 | The skill writes only `AGENTS.md` and `CLAUDE.md` (at the root and per package), `.agents/repo-facts.json` and `.agents/memory/` (FR-03 sections 2 and 3), and nothing else writes `.agents/repo-facts.json`. | The check's three paths change in one place, and a new file the skill writes joins `isRepoSetupPath` in one place. A pull request from someone else that edits these files stops setup, and the refusal names it (section 11). |
| A4 | No version stamp exists (D6). | The `facts-stale` reason is produced once one does; no contract change. |
| A5 | The skill's interview reaches the operator through the attention inbox, like any dispatched task's questions. | Phase 1's concern; the setup task needs no change. |

## 9. Out of scope

- Phase 1, the setup skill itself (Deepak).
- FR-06 steps 3 to 5, the headless API wrappers, and any CODEOWNERS edit.
- A git-level push guard for any task kind.
- Per-package checks in a monorepo (Q5).
- The resident and ensemble dispatch forms, the board, and the task detail.
- `mctl` commands for the nudge (`mctl run` is still a stub).
- Registering a `repository-files` gatherer by default, and anything Upstart-specific.
- Updating the Commonroom spec, which is Deepak's (section 2 lists what it should say).

## 10. Decisions

Already decided, and not reopened here:

- Detection and the nudge are in v1 of the setup skill (Jordan, 2026-12-10).
- The nudge never opens a pull request by itself, is dismissible, and is not the stalled-workflow nudge (brief).
- Q9: the dismissal is stored per repository in Mission Control local state, quiet for 7 days (Jordan, 2026-12-11).
- Q10: no nudge outside a git checkout, and a "never ask for this repository" choice (Jordan, 2026-12-11).
- Phases 2 to 4 planned now as one plan with those defaults (Jordan, 2026-12-11).

Settled by this plan, with the reason in the section named:

- The check is a second entry point of the repository-files gatherer, called on demand (4.1).
- The check reads the committed default branch, not a working copy (4.1).
- The setup task is kind `ship` (4.3).
- A previous run's open pull request is found by a change to any setup file, which every setup pull request has, and also by Mission Control's own record confirmed against GitHub's open list, the marker or the setup branch prefix; the daemon reruns the lookup at every launch (4.3).
- A git checkout with no commits, or with no default-branch ref, is checked and nudged; Start refuses until the first commit (4.1, 4.3).
- Dismissal and "never" live in a daemon table, not in a setting (4.2).
- The dashboard nudge renders in the new-task form (4.4); the CLI nudge is a row above the prompt (4.5).
- Phase 3 splits into 3a and 3b so the contract lands first (6).

Adopted on 2026-12-12 in review `c88741fd-72c6-4685-9d94-ad31dfd91a3b`. The alternatives offered are not carried forward:

| Id | Question | Adopted |
|---|---|---|
| D1 | Where the check runs | On demand where work starts: the new-task form with a repository selected, and a Claude Code session's registration (recommended). |
| D2 | Once per session or every repository visit | Every repository visit until a choice is made (recommended). |
| D3 | Who builds phase 4 | Ife, against the 3a contract (recommended). |
| D4 | Phase order if time forces a cut | 3a, then 2, then 3b, then 4; cut from the end (recommended). |
| D5 | What merges by about 2026-12-23 | All four phases. Not the recommended option: phase 4 must start when the 3a contract merges (target 2026-12-16) for this to hold. |
| D6 | "Facts older than the standards version" | Ship the three presence checks in v1, declare `facts-stale` in the contract, and settle a stamp with Deepak in Q1 (recommended). |
| D7 | After approval | Create the phased implementation plan: `phased-plan.md` and four phase files beside this plan, one task per phase. |

## 11. Risks

| Risk | Mitigation |
|---|---|
| Two machines file setup tasks for one repository at once | The GitHub check runs at filing, again at launch, and again as the task's first step; the after-work Pull Request action updates an open pull request for the same branch. A rare duplicate is one draft pull request, closed by hand. |
| A previous run's pull request lacks the marker, and came from another machine on a branch the native lease named | Still found: it changes a setup file, which every setup run's pull request does, because those are the only files the skill writes (A3) and a run that changed nothing opens no pull request (4.3 step 4). The launch recheck finds it too for a task that waited in the backlog. |
| A previous setup run's pull request was closed without merging | Mission Control's record still reads it `open`, because `prState` is derived from the binding. It neither hides the nudge nor refuses Start; Start refuses only while GitHub lists it open (4.2, 4.3 steps 3 and 4). |
| An open pull request edits `AGENTS.md`, `CLAUDE.md` or `.agents/` without being a setup run (a hand edit) | Setup refuses with that pull request's link. That is the intended stop: setup would rewrite the same files, so the two would conflict. Start works again once it merges or closes. |
| More than 1000 open pull requests | The list may be cut, so the lookup answers 503 and names the limit rather than file a possible duplicate. |
| `gh` is not signed in | Filing refuses with the reason rather than risking a duplicate. |
| The default branch's cache is behind (no recent fetch) | The nudge may show for a repository set up upstream; Start's preflight reads the same ref, and the skill's idempotence plus the empty-diff rule mean no pull request opens. |
| A setup task pushes to the default branch despite the rules | Detected by the Pull Request stage check, which parks the run with its reason; prevention is by construction and instruction (4.3). |
| Deepak's absence 12-18 to 12-28 | Phases 2 to 4 build against assumptions A1 to A3; a defect in the skill waits for 12-29. |
| Three phases in parallel from 2026-12-16 | Each owns different files (`phased-plan.md`, section 4); 3b and 4 rebase onto phase 2 before merging. |
| Phase 4 cannot start on 2026-12-16 (Ife's holiday availability) | D5 needs it to; if it slips, D4 cuts phase 4 first, it carries to Q1, and the dashboard nudge stands alone. |
| The registration call gets slower | One cached `rev-parse` on a hit and two git reads on a miss. At registration the check has a 500 ms budget, and a timeout omits the block, so the launcher is never held up (phase 1). |

## 12. Verification

Each phase adds focused `test/` coverage using `tempDir` and the preload: the check against temporary repositories, the migration on fresh and upgraded databases, the routes through `parseBody`, the route table and schema table, and the filer with a fake `gh` and fake agents. Phase 3b adds one Playwright spec (6.3), and phase 4 adds engine tests. No phase spends model tokens. Each pull request runs typecheck, lint, konsistent, build and smoke, and relies on CI for the full unit and E2E suites.
