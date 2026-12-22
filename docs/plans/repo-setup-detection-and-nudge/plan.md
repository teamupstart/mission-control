# Repository setup: detection, nudge and setup task (FR-03 setup skill, phases 2 to 4)

| | |
|---|---|
| What this plan delivers | The design, the contract and the merge-aware phases for the three Mission Control pieces around the FR-03 setup skill: the setup task that runs the skill on a repository (phase 2), the deterministic setup check and the dashboard nudge (phase 3, split into 3a and 3b), and the Claude Code nudge in the v2 mod (phase 4). One pull request per phase, to `main`. |
| Why now | FR-03 requires that a repository that has not run setup is detected and the user is nudged, in the Mission Control UI and in the CLI, to run a separate setup task (Jordan, 2026-12-10: detection and the nudge are in v1 scope). Deepak built FR-03 phase 1, the skill (#2170), and does not take phases 2 to 4. Q4 ends 2026-12-31, the holidays fall inside it, and Deepak is out 2026-12-18 to 2026-12-28. |
| Sources | Commonroom (Meta Harness): "FR-03 Setup skill" v4 (Deepak, 2026-12-11), sections 2 to 9 and Q5, Q6, Q8 to Q10; "FR-02 Task and context shaping" v15, sections 2b, 3.1, 3.6, 5 and 5a; the brief's FR-03 excerpts; the 2026-12-15 Meta-harness standup (Otter). Repository: #2170 (the skill), `docs/repository-memory.md`, `docs/task-shaping.md`, `docs/headless-mode.md`, `docs/plans/fr06-outcome-ledger/` (plan shape), `docs/plans/task-shaping/plan.md`, `docs/plans/modv2-launcher/plan.md`, and the code named in section 2. |
| Base | `main` at `97de065a5` (v2 mod PR 9 of 9, [#2154](https://github.com/teamupstart/mission-control/pull/2154)), database schema 131. No setup check, setup task, nudge or `.agents/repo-facts.json` reader exists. |
| Reused, not redesigned | Task creation, the `ship` kind, the home-session routes, the gatherer, the git helpers and the skill gate (section 2). |
| Not done here | No code; the out-of-scope items are in section 9. |
| Revision | 45, for D13 to D19 (2026-12-17). `phased-plan.md` section 2 lists earlier revisions. |

## 1. The answer in brief

- **One check, one answer, in the gatherer.** `checkRepositorySetup` in the `repository-files` gatherer reads two fixed paths on the committed default branch, with no model call and no network, on demand (D1): not set up means no `AGENTS.md` or no `.agents/memory/MEMORY.md` (4.1). The facts file and its expiry belong to the Upstart override, in Q1 (D10, D11).
- **The daemon decides whether to show it; the surfaces only draw it.** A per-repository table holds the 7-day quiet period and the "never ask" choice (Q9, Q10), and an append-only table records every setup task. The daemon folds the check and that state into one `show` answer that both surfaces follow (4.2, 4.4, 4.5).
- **The setup task is a `ship` task.** Its contract already says implement, verify and stop, and Mission Control owns commit, push and the draft pull request; a new kind would add cost and no guarantee (4.3). Before any model turn the daemon refuses a second setup task, or one while a previous run's pull request is open.
- **Dashboard.** A note in the new-task form for each attached repository that needs setup, with 4.7's three choices; Start files a separate task and never changes the user's own (4.4).
- **CLI.** A row above the Claude Code prompt, drawn by the v2 mod from an optional `repoSetup` registration block, posting the same three choices to `/dispatch/repo-setup`; section 5 is Ife's contract (D3).
- **Four pull requests by about 2026-12-23 (D5, D17).** 3a first, about 12-18; then 2, 3b and 4 in parallel, with 3b and 4 merging after 2; phase 4 merges then only if ready, otherwise in Q1 (D4). Q1 carries phase 5, the override's facts check (D10, D11) and other git hosts (D8).

## 2. What exists today

| Area | What is there | Where |
|---|---|---|
| The gatherer | `repository-files` reads only the paths its options name, from a task's worktree, at the `gather` stage of shaping. Nothing ships configured: the default shaping config is empty, and the `facts` path is whatever the operator types. It sits behind the `task-shaping` preview flag, off by default. Its facts file is one JSON object of strings or string lists, at most 64 names and 64 KiB (`parseFacts`, `ShapingFactsSchema`). | `src/server/shaping/builtin/repository-files.ts`, `src/shared/shaping.ts`, `docs/task-shaping.md` ("The built-in gatherer"), `src/shared/feature-flag-registry.ts` |
| When shaping runs | Inside `Dispatcher.dispatch`, after the task exists and its worktrees are provisioned, as the one awaited call before turn one; a home session working in place never shapes. | `src/server/dispatcher.ts`, `src/server/shaping/launch.ts`, `docs/plans/task-shaping/plan.md` |
| Memory index | `hasRepoMemory()` tests for `.agents/memory/MEMORY.md` as a regular file inside the tree. | `src/server/memory.ts`, `docs/repository-memory.md` |
| Standards version | Nothing stores one. FR-03 section 3 keeps the facts file flat with "no metadata keys"; phase 5 adds one key (D10). | Search of `src`; FR-02 3.6; FR-03 section 3 |
| Git checkout test | `insideWorkTree()` answers `worktree`, `not-worktree` or `unknown`. `resolveRepoRoot` folds several failures into null. `mainRepoRoot` maps a linked worktree to its main checkout. | `src/server/repos.ts`, `src/server/util/git.ts` |
| Default branch, locally | `sourceRef()` reads `refs/remotes/origin/HEAD`, then `origin/main`, `origin/master`, `main`, `master`, with no network. Dispatch asks the remote and fails closed. | `src/server/diff.ts`, `src/server/git/remote-default.ts` |
| Repository list | No registry table and no "repository added" event. The list is a directory scan; saving the index emits only `repo_index_changed`. | `src/server/repos.ts`, `src/server/routes.ts` |
| Per-repository state | Lists inside `app_config` blobs. The nearest precedent for "hidden until" is the `attention_snoozes` table (daemon clock, one row per item). | `src/server/db.ts`, `src/server/attention-snoozes.ts` |
| Task kinds | `TASK_KINDS` is append-only. `ship` defaults to No-Mistakes Review, ending in the verified Pull Request action; its contract and repository ship skill are in 4.3. | `src/shared/types.ts`, `src/shared/task.ts`, `src/server/task-contract.ts`, `src/server/instructions/repo-task-skill.ts`, `src/server/dispatcher.ts` |
| Draft and push | Draft is the machine-wide `alwaysDraftPr`; no kind has a push guard (4.3). | `src/shared/protocol.ts`, `skills/pull-request/SKILL.md`, `src/server/dispatcher.ts` |
| Pieces 4.3 reuses | The pull request poller's `gh pr list --head <branch>` is keyed on one branch, so it cannot find a previous run's pull request elsewhere. Foreman decides an empty diff without a model call, and a workflow has an unchanged-repository proof. | `src/server/pr.ts`, `src/server/foreman/worker.ts`, `src/server/workflows/unchanged-repository.ts` |
| Task creation | Every creator ends in `TaskManager.create`: the dashboard through `/api/tasks`, home dispatch through `fileTask` in `drafts.ts`. | `src/server/tasks.ts`, `src/server/routes.ts`, `src/server/home-dispatch/drafts.ts` |
| Dispatch form notes | `StandingInstructionsNote` follows every attached repository with debounced, abortable reads; the machine-level environment notes above it say "Fix in Setup". | `src/web/components/DispatchModal.tsx`, `src/web/components/StandingInstructionsNote.tsx` |
| Existing "setup" surfaces | Settings > Setup (machine checks, a "Repositories" family), the first-run "Machine setup needs attention" banner with "Open Setup", the dispatch form's environment checks with "Fix in Setup", the UpstartClaw core check that names "the setup skill", and `mctl setup` / `mctl doctor` (headless mode). None checks a repository's own agent context. | `src/web/components/SetupPanel.tsx`, `SetupBanner.tsx`, `src/shared/environment-checks.ts`, `src/server/environment/upstartclaw.ts`, `src/cli/setup-steps/` |
| Stalled-workflow nudge | An inbox message typed into a stuck session from the Stuck and Stalled cards, and the workflow engine's `unchanged_evidence_nudge`. Both are about one session's progress. | `src/shared/inbox.ts`, `src/web/components/StuckCard.tsx`, `src/server/workflows/manager.ts` |
| Registration (CLI) | `POST /dispatch/sessions` derives the repository from `cwd`, stores it, auto-trusts it on the registration that created the row, and answers with additive optional blocks (`trust`, `global`, `banner`); the v2 mod toasts `trust` and ignores `banner`. | `src/server/home-dispatch/sessions.ts`, `src/shared/home-dispatch.ts`, `src/modv2/hooks/` |
| CLI carriers | Banner card, start menu (1.5 s on a fresh start), toasts, pane items and the band above the prompt, which already draws a button (`1 Open`); 4.5 weighs each. | `src/modv2/hooks/banner.ts`, `launcher.ts`, `register.ts`, `src/shared/launcher-menu.ts`, `docs/plans/modv2-launcher/plan.md` |
| Mod call rule | The mod calls only `/api/health` and `/dispatch/*` (7.10). A `/dispatch` route takes its repository from `requireHomeSession`, never the body; phase 1 section 4 lists the registration steps. | `src/mod/allowed-calls.json`, `src/server/home-dispatch/routes.ts`, `sessions.ts` |

Two consequences shape the design:

- **The spec's mechanism, adapted to D1.** FR-03 section 8 puts the check "in the Mission Control repository-files gatherer that already reads the facts file"; as the table shows, that gatherer runs only inside shaping on configured paths, so the check is its second entry point with fixed paths, called by the D1 triggers (4.1). Section 8 is PROPOSED; Deepak should see this.
- **The live spec lags two decisions.** FR-03 v4 still marks Q9 and Q10 PROPOSED, which Jordan decided on 2026-12-11 (section 10); the spec text is Deepak's to update, with D8.

## 3. Requirements

| # | Requirement | Source |
|---|---|---|
| R1 | Detect a repository that has not run setup deterministically, with no model call, in the repository-files gatherer: no AGENTS.md, no `.agents/repo-facts.json`, no `.agents/memory/` layout, or facts older than the standards version. v1: the first and third (D11); facts and expiry in Q1 (D10). | Brief; FR-03 sections 6 and 8 |
| R2 | One result, rendered by both the Mission Control UI and the Claude Code mod. | FR-03 section 8 |
| R3 | The nudge offers a separate setup task next to the user's own task, never opens a pull request by itself, is dismissible, and is not the stalled-workflow nudge. | Brief; FR-03 section 8 |
| R4 | A dismissal is stored per repository in Mission Control local state and keeps the nudge quiet for 7 days. | Q9, decided by Jordan 2026-12-11 |
| R5 | No nudge for a directory that is not a git checkout; a "never ask for this repository" choice. | Q10, decided by Jordan 2026-12-11 |
| R6 | The setup task runs the setup skill on the repository, as kind `ship` unless a better kind is justified; Mission Control opens a draft pull request (v1 is GitHub only, D8). | Brief; FR-03 section 4 |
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

It reads no facts file in v1 (D11), and applies the gatherer's rule that a link out of the repository is not the file. It reads a committed tree rather than a worktree, so the gatherer gains a tree reader beside `readWorktreeFile`: `gitTreeEntries` and `gitBlobPrefix` move from `src/server/standards.ts` to `src/server/util/git-tree.ts`, which both import. Jordan's triggers (D1) reach the check through `src/server/repo-setup/state.ts` (4.2); none waits for a configured shaper, the `task-shaping` flag or a shaping run.

1. **Is it a checkout?** `insideWorkTree(repoRoot)`. `not-worktree` gives `{ state: "not-applicable", why: "not-a-checkout" }`; `unknown` gives `why: "unknown"`. Neither ever nudges (R5). A bare repository is `not-worktree`. The key is `mainRepoRoot(repoRoot)`, so every worktree of one repository shares one answer and one dismissal.
2. **Which commit?** `sourceRef(root)`, local only. When it finds no default-branch ref (no `origin/HEAD` and no `main` or `master`), the main checkout's `HEAD` commit stands in for it and is judged like a default branch: `set-up` when it holds both files, `needed` when it lacks one. A repository with no commit at all (an unborn `HEAD`) has nothing committed, so the check answers `needed` with `no-agents-md` and `no-memory-index`, and `ref` and `baseOid` null, without reading a tree. Otherwise `baseOid` is that ref's (or `HEAD`'s) commit, resolved once with `git rev-parse --verify <ref>^{commit}`; every later read names it, never the ref, so a fetch that moves the ref mid-check cannot mix two commits or cache one's answer under the other's id.
3. **Read the tree once.** `git ls-tree -z --long <baseOid> -- AGENTS.md .agents/memory/MEMORY.md`, bounded like `gitTreeEntries`. Without `-r`, `ls-tree` still descends into the directories a named path passes through, so it lists the nested file and nothing else. A path counts only as a regular blob (`100644` or `100755`); the memory index must be one, matching `docs/repository-memory.md`. For `AGENTS.md` only, a symlink blob (`120000`) also counts, because linking `AGENTS.md` and `CLAUDE.md` is common: its content, read with `gitBlobPrefix` by the blob id the listing gave, must be a relative target that stays inside the repository, and a second bounded `git ls-tree <baseOid>` on that one path must find a regular blob. An absolute, outside or missing target, or a link to a link, does not count.
4. **No facts in v1.** `.agents/repo-facts.json` is not read (D11); the override's check will read it, and its verified-at key (D10), with `parseFacts`.
5. **Answer.**

| Result | When |
|---|---|
| `{ state: "set-up", ref, baseOid }` | Both present |
| `{ state: "needed", ref, baseOid, reasons }` | One or more reasons below. `ref` and `baseOid` are null for a repository with no commit. |
| `{ state: "not-applicable", why }` | `not-a-checkout`, `unknown` |
| `{ state: "error", reason }` | Git failed or timed out after the checkout test passed. Never nudges. |

`REPO_SETUP_REASONS`, append-only: `no-agents-md`, `no-repo-facts`, `repo-facts-invalid`, `no-memory-index`, `facts-stale`. v1 produces `no-agents-md` and `no-memory-index`; the three facts reasons are declared now so the contract never changes shape, and only the override's check produces them (D10, D11).

**Cost and caching.** Each read runs `rev-parse` on the ref. A miss adds one `ls-tree`, and for an `AGENTS.md` link one more `cat-file` and `ls-tree`. The file result (state and reasons) is cached in memory by `(root, baseOid)`, the commit every read used (`baseOid` `unborn` for a repository with no commit, so its first commit misses the cache), at most 256 entries. `ref` is never cached: each answer carries the ref this read's `sourceRef` gave, so a hit after the selected ref changes at the same commit (`main` to `origin/main`) reports the new one. Every git call has a 15-second deadline and honors the caller's signal.

### 4.2 Per-repository state and the show decision (phase 3a)

Three new tables, created beside their upgrade path at the next schema number when 3a merges (132 at the time of writing):

**`repo_setup_prompts`**

| Column | Meaning |
|---|---|
| `repo_root` | Primary key: the canonical main checkout root (`mainRepoRoot`) |
| `quiet_until` | Epoch ms on the daemon's clock, or null (R4) |
| `never_at` | When Never was first chosen, or null (R5) |
| `updated_at` | Last change |

Mission Control local state, as Q9 decided: the daemon's SQLite on this machine, never in the repository or a setting. An expired `quiet_until` is ignored when read, so no sweep or timer is needed.

**Repeated choices and Ask again.** `later` sets `quiet_until` to now + 7 days only when no quiet period is running; a repeated Not now while one runs keeps the first `quiet_until`. `never` sets `never_at` only when it is null; a repeated Never keeps the first. `reset` (Ask again) clears both `never_at` and `quiet_until`, so the nudge returns at once unless something else hides it. Start changes neither. A different choice adds its own field and leaves the other: a Not now after Never sets `quiet_until` and keeps `never_at`, so the nudge stays hidden until Ask again.

**`repo_setup_tasks`**, append-only: one row per setup task Mission Control files, written just before the task under the id it reserves (4.3 step 6), never updated or deleted. `isRepoSetupTask` answers from the row alone, so it still names a task that was removed. A row whose task never existed (a stop between the two writes) is an unused reservation and contributes nothing below.

| Column | Meaning |
|---|---|
| `task_id` | Primary key: the setup task |
| `repo_root` | The repository it was filed for (`mainRepoRoot`), indexed |
| `filed_at` | When it was filed |

A row is a setup task's one durable identity. `isRepoSetupTask(taskId)` in `state.ts` is true when the task has a row, whatever its status and however many setup tasks the repository has had since. The previous-run lookup, the launch recheck and the Pull Request stage check (4.3) all use it. The `agent-setup` label is for people to filter by, not the identity, because an operator can edit labels.

**`repo_setup_prs`**, append-only `(task_id, pr_url)` rows, never updated or deleted. `deleteTask` (`src/server/db.ts`) deletes a task's pull request bindings, so in its transaction, first, it copies a setup task's unmerged binding URLs here.

`openPreviousSetupRun(repoRoot, { launching? })` in `state.ts` is the local record reader, with no network call. It reads those rows and answers `{ openTask, candidates }`. `openTask` is the newest existing setup task for the repository that is not done, cancelled or failed, leaving out `launching`. `candidates` are the recorded, unmerged pull request URLs of every setup task for the repository, `launching` included, from a new reader, `unmergedPrUrlsForTask(taskId)` in `src/server/db.ts`: every URL on the task's current and historical bindings that no binding records as merged and, once the task is deleted, the URLs `repo_setup_prs` saved for it. An unused reservation has neither. Not `primaryRepoPrForTask`, which returns one URL and prefers a merged one, hiding a current open pull request behind an earlier merged one.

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

`show` is true only when the check says `needed`, no quiet period is running, "never" is not set, and `openPreviousSetupRun` finds no `openTask` (when it finds one, `prompt.setupTask` is that task). The first matching reason, in that order, fills `hiddenBecause`. A `ship` task stays open until its pull request merges, so the usual open setup pull request already hides the nudge through its open task. Closing that pull request unmerged does not end the task (the poller in `src/server/pr.ts` only records the closed state), so it keeps hiding the nudge until cancelled; a Start meanwhile gets `existing` once steps 1 and 2 pass. A finished setup task's recorded pull request does not hide it: `primaryRepoPrForTask` reads one closed unmerged as `open`, and only GitHub can say. The view reads local state only, never the network; the full lookup with its GitHub step (`findPreviousSetupRun`, 4.3) runs at filing and before every launch.

Routes (phase 3a, gated by the new flag):

| Route | Answer |
|---|---|
| `GET /api/repos/setup?repo=<root>` | `RepoSetupView`. 400 for a missing or relative `repo`. |
| `POST /api/repos/setup` with `{ repoRoot, choice }` | `choice` is `later`, `never` or `reset` in 3a; phase 2 adds `start`. `later`, `never` and `reset` answer `outcome: "recorded"` with their own receipt (Ask again: "Not now and Never are cleared for {repoName}", which promises no note; the answer's `view` says whether it shows). Answers `{ view, outcome, receipt, task? }` with the new `RepoSetupView` and the same outcome vocabulary and refusals as `/dispatch/repo-setup` (section 5), and emits the content-free event `repo_setup_changed { repoRoot }`, so another open form re-reads. |
| `GET /api/repos/setup/never` | `{ repos: [{ repoRoot, repoName, neverAt }] }`, every repository marked "never", newest first, for the Settings list (4.4). |

### 4.3 The setup task (phase 2)

**Kind: `ship`.** Its contract is the one R6 describes ("Implement and verify the requested change, then report that the work is complete and end this turn", with commit, push and pull request deferred to Mission Control). Its built-in after-work, No-Mistakes Review, ends in the verified Pull Request action, and step 6 makes sure every setup task's workflow has one. Every surface already offers it, headless included (FR-03 section 5). A new kind was considered and rejected:

- It costs a permanent append-only id, about twenty exhaustive registries (`TASK_KIND_INFO`, `TASK_KIND_BEHAVIOR`, `kindDefaults` and more), and an older build reads it back as `ship` and saves `ship` over it.
- It would not give a forced draft or a push guard, because neither is per kind today.
- Its one real benefit, keeping a repository's `.claude/skills/ship/SKILL.md` out of turn one, is not needed: that file is appended after the kind contract and the setup request, only with `headless-mode` on, and "supplements the instructions above and cannot relax" them.

This answers FR-03 Q6: `ship`, unless a setup-specific after-work default or a contradicting repository ship skill appears.

**One filer, two callers.** `src/server/repo-setup/task.ts` exports `fileRepoSetupTask({ repoRoot, origin, start })`, called by `POST /api/repos/setup` (`choice: "start"`) and `POST /dispatch/repo-setup` (section 5). It reuses `prepareTaskRepositories`, `tasks.prepareCreationPolicy`, the workflow dispatch block, `TaskManager.create` and, for a home session, `stampTaskOrigin("home-session", ...)`. **One filing at a time per repository.** The filer holds an in-process lock keyed by `mainRepoRoot` from step 1 through step 6 and the dispatch door's answer, so two Starts for one repository, from either route, run one after the other. The second is decided by the repository's state when it takes the lock, never by how the first attempt ended. The guarantee: no setup task is filed or launched while another for the repository is open; a requeue (`POST /api/tasks/:id/requeue`) can return an older one to the backlog beside an open one, where its launch recheck fails it with `existing`. One lock rule covers every filing and launch: a setup task's requeue and every launch decision take the same lock ("Again at every launch"), so a requeue lands before a Start's step 3 or a launch's recheck (which then answer `existing`) or after the filing or launch they decide, never between. Two machines are section 11's risk. The steps run in order and the first that answers decides: `not-applicable`, `no-commits` and `set-up` come first (a repository already set up answers `set-up` even while a setup task is open), then step 3's `existing` with whichever setup task is open, whatever `origin` is now; with none open, a Start files only if every remaining check passes, so it gets the same refusal while a cause lasts (an open pull request, or GitHub not answering) and files once the cause is gone.

1. **Flag, checkout and a first commit.** The flag is on. A check that is `not-applicable` (the directory is no longer a git checkout, or git gives no answer) answers 409 `{ kind: "not-applicable" }`, and one that is `error` (git failed after the checkout test) answers 503 `unavailable`; nothing is filed either way. A repository with no commit yet answers 409 `{ kind: "no-commits" }`, nothing filed: a task worktree is branched from a commit (`src/server/dispatcher.ts`), so there is nothing to start from until the first one.
2. **Already set up?** The check says `set-up`: 409 `{ kind: "set-up" }`, nothing filed.
3. **A previous run in Mission Control's own record?** Steps 3 and 4 are one function, `findPreviousSetupRun(repoRoot, { launching? })` in `src/server/repo-setup/open-pr.ts`, answering `none`, `existing`, `open` or `unknown`. It first calls the local reader `openPreviousSetupRun` (4.2) with the same `launching`, which reads every `repo_setup_tasks` row for this repository, whatever the task's status.
   - An `openTask`: the internal result `{ kind: "existing", task }`, which both routes answer as 200 `{ outcome: "existing", task, receipt }` (below); nothing filed.
   - The `candidates`, every setup task's recorded, unmerged pull request URL, cancelled and failed tasks included, go to step 4. None is refused on the record alone, because the record reads a pull request closed unmerged as `open`.
4. **A previous run's open pull request on GitHub, from any machine?** When the repository's `origin` is on GitHub, list its open pull requests once, as `src/server/pr.ts` runs `gh`: `gh pr list --state open --limit 1000 --json url,headRefName,body,files`. A pull request counts as a previous setup run when any one of these holds, so none is relied on alone:
   - its URL is one of step 3's candidates, Mission Control's own record of a setup task this machine filed;
   - its description carries the marker line (below);
   - its head branch starts with `harness/set-up-agent-context-in-`, the prefix Mission Control's git-fallback branch name (`harness/<slugify(title)>-<id>`) gives a setup task; a native lease names its own branch, which the other signals cover;
   - it adds, changes or deletes a setup file: `AGENTS.md` or `CLAUDE.md` at any depth, `.agents/repo-facts.json`, or anything under `.agents/memory/` (`isRepoSetupPath` in `src/shared/repo-setup.ts`). These are the only files the setup skill writes (FR-03 sections 2 and 3; assumption A3), and a setup run that changed nothing ends with no pull request (Foreman's empty-diff rule). So every open pull request a previous setup run produced changes at least one of them, from any machine, on any branch name, with or without the marker. This signal alone carries the guarantee; the other three name the run more precisely.

   A match gives 409 `{ kind: "open-pr", url }`, nothing filed, even in a list that may be cut. If `gh` fails or times out for a GitHub repository, or returns 1000 pull requests none of which matches (the list may be cut), the answer is 503 with the reason and nothing is filed: refusing is cheap, a duplicate pull request is not. v1 is GitHub only (D8): with `origin` missing or not on GitHub, Mission Control has no supported way to see another machine's or host's setup pull request, so the answer is `unknown` and it fails closed: 503 with "Agent setup needs a GitHub origin to check for an earlier setup pull request", nothing filed ("No GitHub origin" below).
5. **Skill gate.** The setup skill must be enabled for the harness the task will run, through the required-skill pattern (`skillInvocationForAgent`): "Enable Skills and the setup skill before starting an agent setup task." It runs again before every launch, beside `planDispatchBlock` at `TaskManager.dispatch`'s door: a skill turned off since filing, or an invocation the task's harness no longer matches, leaves the task in the backlog with that fix; behind any other door the same check inside `dispatch` fails the task instead (refusal table below).
6. **File.** Reserve first: add the `repo_setup_tasks` row under a new task id, then create the task under that id through `TaskManager.create`'s durable-producer path (the plain `InternalCreateOptions` `{ id }` ensemble members use, unchanged; it admits a `ship` backlog task, and the filer never repeats an id), with kind `ship`, title `Set up agent context in {repoName}`, the task label `agent-setup`, an explicit `workflowId`: the operator's `ship` default (`taskDefaultWorkflowId` in `src/shared/task.ts`) when that workflow's current version has a session-action stage whose `completion.kind` is `pull_request`, and otherwise the built-in No-Mistakes Review (`NO_MISTAKES_REVIEW_WORKFLOW_ID` in `src/shared/builtin-workflow.ts`), so every setup task has a Pull Request action to open the draft pull request R6 promises, and the intent below. So no setup task exists without its row; a stop or a failed write leaves at most an unused reservation (4.2), and a failed `create` answers 503 `unavailable` with no `task`. With `start`, dispatch it through the same path the dashboard and `drafts.ts` use.

**How both routes answer.** This order and mapping answer every Start at filing, from either surface and however stale the control that sent it; what a launch refused after the door leaves is in the refusal table below. The kinds in steps 1 to 6 are the filer's and `findPreviousSetupRun`'s internal results, and both routes serialize them the same way: `existing` becomes 200 `{ outcome: "existing", task: { id, title }, receipt }` (section 5); `not-applicable`, `set-up`, `no-commits` and `open-pr` become 409 in the refusal shape (section 5); a check `error`, `unknown`, the skill gate at filing and a failed `create` become 503 `unavailable`. Start answers at filing and at the dispatch door, never later: `TaskManager.dispatch` starts the launch detached (`void this.dispatcher.dispatch(id, launch)`) and returns.

**Again at every launch.** In `src/server/dispatcher.ts`, beside the pinned base and the planning-skill resolution, a task with a `repo_setup_tasks` row (`isRepoSetupTask`, so an older setup task retried after a newer one is checked the same way) calls `findPreviousSetupRun(repoRoot, { launching: taskId })` with all four signals: its own open status does not count, another open setup task does, and its own recorded pull request is a candidate. Another open setup task, a matching pull request or `unknown` throws there, so the task lands in `failed` with the reason and URL on its card before any worktree or model turn. The recheck and its decision run inside `withRepoSetupLock` on every path, a Start's own launch included: a plain per-repository promise queue like `withRegistrationLock` (`src/server/workflows/check-lease.ts`), not re-entrant: the detached launch takes it after the filer releases it, for the check and decision only, never provisioning or shaping (the task is already `dispatching`, so later checks see it open). On `{ kind: "none", candidates }` it adds `repoSetupFirstStepBlock(candidates)`, built from that one answer, to turn one, beside the planning-skill block.

**Where each refusal lands.** Each refusal leaves one task state and gives one receipt:

| Refused by | Refusals | Task | Start answers |
|---|---|---|---|
| The filer, steps 1 to 6 | `not-applicable`, a check `error`, `no-commits`, `set-up`, an open setup task, a previous run's open pull request, a `gh` failure or no GitHub origin, the skill gate, a failed `create` | None filed (a failed `create` leaves an unused reservation) | As "How both routes answer" maps them; the skill gate's receipt is its fix, and a failed `create` has no `task` |
| `TaskManager.dispatch`'s door, before `dispatch` runs (`src/server/tasks.ts`: the launch hold, a disabled agent, dependency blockers, the skill gate) | The door's own reason (the gate's is its fix) | Filed and left in the backlog with that reason | 200 `filed` with `task`, and a receipt that names the refusal |
| The launch recheck inside `dispatch`, or dispatch's base (`resolveDispatchBase` cannot fetch `origin`) | Another open setup task, a previous run's open pull request, a `gh` failure, an unreachable `origin`, or the skill gate behind another door | Filed, then `failed` with the reason and URL on its card, no worktree | None: Start already answered `filed`; `repo_setup_changed` refreshes both surfaces |

Every Start answer, 200, 409 or 503, carries `receipt` from `repoSetupReceipt` (4.4, 4.5).

**The intent**, built by one browser-safe function, `repoSetupTaskIntent({ repoName, invocation })` in `src/shared/repo-setup.ts`, with the skill invocation rendered by the server for the task's harness, so the dashboard and home dispatch file identical tasks:

- First step: the previous-run check in the turn-one block the launch recheck writes from its own `none` answer ("Again at every launch"): `repoSetupPrCheckCommand(candidates)`, step 4's list filtered on all four signals with that answer's candidates. It prints each matching pull request's URL, or `list-cut` for a list of 1000 with no match. If it prints a URL, call `report_blocker` with it; on `list-cut` or a `gh` failure, call it naming that; either way stop without editing anything. An open pull request that matches no signal prints nothing, and setup goes on.
- Run the setup skill (invocation rendered by `skillInvocationForAgent`, never hand-written) on this repository, and leave every change in the worktree. Change no file the setup skill does not write.
- Rules for the later pull request step: open it as a draft; put the marker line `<!-- mission-control-agent-setup -->` and the visible line `mission-control-agent-setup` (both from `REPO_SETUP_PR_MARKER`) in its description; push only this task's own branch, never the default branch.

**Draft.** Whatever the workflow and `alwaysDraftPr`, phase 2 step 5 asks for a draft at creation and fails the stage on a setup pull request that is not one.

**No GitHub origin (D8).** Step 4 fails closed at filing and at every launch, so no setup task starts without one. The origin decides only what Start can do: the nudge follows 4.2's `show` rule like any repository's, its Start's receipt says why, and Never quiets it. An open setup task still answers Start first (step 3), and, if still in the backlog, fails its launch recheck with the GitHub-origin reason. If `origin` changes after launch, the Pull Request stage fails first, before any push, with "Agent setup opens its draft pull request on GitHub only; the changes are on the task branch", parking the run in Runs, Needs you (phase 2 step 5).

**Never pushing to a default branch (R8).** No kind has a git-level push guard today, and this plan does not add one: it would apply to every kind and needs its own design (section 9). The guarantee rests on five things:

- **Construction.** The task works on its own `harness/` branch or a detached lease, and the ship contract forbids any push in the work turn.
- **Instruction.** The only push Mission Control ever asks for, in the Pull Request action, is the task branch, and the intent forbids any other.
- **A check before the push, in phase 2.** The branch the Pull Request action would name must be neither origin's advertised HEAD branch nor the local `sourceRef` branch; a match or an unanswered remote fails the stage before any push is asked for (phase 2 step 5).
- **The skill's own rule.** FR-03 section 2 step 6.
- **A deterministic check in phase 2, in the Pull Request stage.** The stage's unchanged proof (`readUnchangedRepository` in `src/server/workflows/unchanged-repository.ts`) counts a head already in the default branch as unchanged, which would let a push straight to it pass. For a setup task the stage fails instead when that proof holds, the head differs from the task's provisioned base (`Task.baseSha`) and no pull request is recorded, with "Agent setup work reached the default branch without a pull request", so the run parks where the operator sees it (Runs, Needs you).

**Nothing to do.** If the idempotent skill changes nothing, Foreman's empty-diff rule completes the run without a model call and no pull request opens; a head equal to the provisioned base stays unchanged under the stage check. Phase 2 tests both paths.

### 4.4 The dashboard nudge (phase 3b)

- **Where.** `RepoSetupNote` inside the new-task form body, directly under `StandingInstructionsNote`, following every attached repository the way that note does (section 2), with one `GET /api/repos/setup` per repository. It rereads a repository on each `repo_setup_changed` for it (phase 2 also emits it for setup-task status changes) and drops a read older than the latest such event, so no event order leaves a stale view. One row per repository whose `prompt.show` is true. It shows on every visit until a choice is made (D2): each time a new-task form has the repository selected.
- **What it says.** `{repoName} is not set up for agents: no AGENTS.md · no repo facts · no memory index`, listing only the reasons present (shared copy, section 4.7). Its three buttons carry 4.7's labels, Start the primary.
- **What the buttons do.** Each posts `POST /api/repos/setup`. Start files the separate setup task and replaces the row with the answer's shared `receipt` (`repoSetupReceipt`), with an Open link whenever the answer carries `task`. The receipt names what happened: started, held in the backlog with its reason, an existing task, or a refusal with any pull request link. A 200, 409 or 503 answer renders the same way. The user's own task, its fields and its Submit are never touched.
- **Not a status notice.** The note draws controls, so it does not hide on click (`AGENTS.md`, status-notice rule). Receipts follow the same rule by what each draws: one with no link (such as `set-up`, `no-commits` or an `unavailable` before filing) hides on click and has one Dismiss button; one with an Open or pull request link stays until the form closes or its repository leaves it, and the link opens its target. After a refused launch the form that pressed Start keeps its `filed` receipt, whose Open link shows the failed task, in place of the controls, while every other open form, and the next one opened, follows the refreshed `prompt.show`: the note returns if the failed task was the only reason it was hidden, and stays hidden (`task-open`) while another setup task is open.
- **"Ask again".** Settings > Dispatch gets a short list, "Repositories that never show the agent setup note", each row with **Ask again** (`choice: "reset"`). It reads `GET /api/repos/setup/never`.

### 4.5 The CLI nudge (phase 4)

- **Carrier: a row in the band above the prompt,** drawn by the v2 mod as a third child of the `AbovePrompt` render, under the band, with 4.7's three buttons on keys `s`, `l` and `n`.
- **Why this carrier:**
  - The banner card is pinned at three rows, can be hidden, and v2 ignores the daemon's `banner` lines.
  - The start menu stores nothing when left, has no place for "not now" or "never", and modv2-launcher decision 8 keeps it to new work and Just chat.
  - `mctl` shows nothing inside the session.
  - Toasts have no actions, and pane items must be tasks.
  - The band already draws a button, and the `trust` block shows the pattern: the daemon decides, the mod draws.
- **When.** The registration answer carries `repoSetup` only when the view says `show`, the session `created` its row, the source is `startup`, the session is interactive, and no prompt has been sent yet. Every Claude Code session started in the repository is a visit (D2). The row has one life per process: never while the start dialog is open; once drawn, on every render until the first prompt or a choice the daemon answers (a transport failure leaves it for another press, phase 4 step 4); then never again in that process (a `/clear` registers a new session id and must not bring it back).
- **Choices.** Each button posts `POST /dispatch/repo-setup` with `{ sessionId, choice }`. The daemon takes the repository from the stored session (`requireHomeSession`), runs the same filer or state change as the dashboard, and answers with a `receipt` line, which the mod toasts.
- **A choice made elsewhere.** The row reads the view once, at registration, and a later dashboard choice does not withdraw it; it still leaves at the first prompt. A key pressed on it is answered from the current state: Start gets whatever 4.3's order answers then (a refusal, the open task or a new filing), and Not now or Never is recorded under 4.2's rule: a Not now during a quiet period keeps its deadline, after which a new visit can show the nudge, and only Never hides it until Ask again. The next session in the repository reflects the choice, and Not now in the CLI updates an open dashboard form at once through `repo_setup_changed`.
- **Attention inbox rule.** `AGENTS.md` routes session-initiated requests for input to the attention inbox. This row is not one: no agent session asks anything. It is Mission Control's own proposal, drawn where the user starts work, like the start dialog. If the phase 4 reviewer reads the rule differently, the fallback is a toast plus the same three choices behind `/mission-control-dispatch setup`.

### 4.6 The flow

```mermaid
flowchart LR
  DF[Dashboard new-task form] -->|GET /api/repos/setup| V[Setup view: check + state]
  REG[Claude Code session registers] -->|POST /dispatch/sessions| V
  V --> C[repository-files gatherer: checkRepositorySetup, committed tree, no network]
  V --> S[(repo_setup_prompts and repo_setup_tasks)]
  V -->|show| NOTE[RepoSetupNote in the form]
  V -->|repoSetup block| ROW[v2 mod row above the prompt]
  NOTE -->|POST /api/repos/setup| CH[Choice: start, later, never]
  ROW -->|POST /dispatch/repo-setup| CH
  CH -->|later, never| S
  SET[Settings > Dispatch: Ask again, dashboard only] -->|reset| S
  CH -->|start| F[fileRepoSetupTask]
  F -->|previous setup task or its PR open?| S
  F -->|previous run's PR open?| GH[gh pr list: record, marker, branch prefix, setup files]
  F -->|ship task| W[Launch recheck, then the worker runs the setup skill]
  W -->|after-work| PR[Draft pull request on the task branch]
```

### 4.7 Words

The nudge shares no words with the existing setup surfaces. It never says "Setup" alone, "Open Setup", "Fix in Setup", "setup check", "Machine setup", "setup reminder", "Re-check", "Repositories" or "mctl setup", and it never names "the setup skill" bare, which the UpstartClaw check already does. It always names the repository. All copy comes from one shared function in `src/shared/repo-setup.ts`, `repoSetupCopy({ repoName, reasons })`: the dashboard passes the view's `repoName` and `check.reasons`, the mod the registration block's `repoName` and `reasons`. It returns `line`, `start` ("Start agent setup"), `later` ("Not now"), `laterHint` ("Hide for 7 days", Not now's dashboard tooltip) and `never` ("Never for this repository"), which both surfaces show unchanged; the CLI adds its hotkey letters.

### 4.8 The preview flag, and what is not gated

A new preview flag, `repo-setup` ("Agent setup prompts"), off by default. It gates the check routes, the choice routes, the filer, the `repoSetup` registration block, the dashboard note and the Settings list. With it off, `/api/repos/setup` answers 404 through `requireFeature`, `/dispatch/repo-setup` answers 404 with `feature: "repo-setup"`, and the registration answer carries no `repoSetup` block. The CLI also needs `headless-mode`, like every `/dispatch` route.

Not gated, and named so no phase claims otherwise:

- The migration, which creates three empty tables.
- The shared schemas, the reasons tuple and the copy function.
- The v2 mod's row code, which is inert while the block is absent.
- The gatherer's `checkRepositorySetup` entry point, which only the gated routes call, and the move of the tree helpers to `src/server/util/git-tree.ts`; neither changes the gatherer's shaping or `src/server/standards.ts`.

Default-on and retirement are later pull requests (`docs/feature-flags.md`, "Three pull requests per flag").

## 5. Contract for phase 4

Phase 3a lands every shape below unchanged, in its own `contract:` commit, and Ife builds phase 4 against it (D3). Later changes only add.

**Shared, `src/shared/repo-setup.ts`** (browser safe, no `node:` imports):

```ts
export const REPO_SETUP_FLAG_ID = "repo-setup";
export const REPO_SETUP_REASONS = ["no-agents-md", "no-repo-facts", "repo-facts-invalid",
  "no-memory-index", "facts-stale"] as const; // append-only
export const REPO_SETUP_CHOICES = ["start", "later", "never", "reset"] as const;
export const REPO_SETUP_QUIET_MS = 7 * 24 * 60 * 60 * 1000;
export const REPO_SETUP_PR_MARKER = "mission-control-agent-setup";
export const REPO_SETUP_TASK_LABEL = "agent-setup";
export function repoSetupCopy(input: { repoName: string; reasons: RepoSetupReason[] }):
  { line: string; start: string; later: string; laterHint: string; never: string }; // line fits 72 columns
```

**Registration answer**, one optional block on `HomeSessionRegistrationAnswer`:

```ts
repoSetup?: {
  repoName: string;
  reasons: RepoSetupReason[]; // non-empty
  line: string; // repoSetupCopy(...).line, worded by the daemon
}
```

Absent whenever the view's `show` is false or the registration conditions in 4.5 do not hold.

**Route**, one entry in `HOME_DISPATCH_ROUTES`, delegating to a handler module:

| Route | Body | Answer |
|---|---|---|
| `POST /dispatch/repo-setup` | `{ sessionId, choice: "start" \| "later" \| "never" }` | 200 `{ choice, outcome: "filed" \| "existing" \| "recorded", receipt, task?: { id, title } }`, where `existing` returns the open setup task instead of filing another, and `filed` with `task` also answers a launch the dispatch door held, the skill gate included (4.3). 409 and 503 share one refusal shape, `{ error, kind, url?, receipt }`. With 409, `kind` is `not-applicable`, `set-up`, `open-pr` or `no-commits`. With 503 it is `unavailable`: the setup check or the pull request check could not answer (no GitHub origin included), the setup skill is off at filing, the task could not be created, or `start` before phase 2. A launch refused after the door reaches the task's card, not the answer (4.3). Every answer carries its receipt, which the surface shows as it is. 404 with the flag off. |

`reset` is dashboard-only. The repository is always the stored session's, never the body's. When the setup view misses the registration's 500 ms deadline, the daemon lets it finish and the registration answers `repoSetupPending: true` instead of the block; the mod then makes one read, `POST /dispatch/repo-setup/pending { sessionId }`, answering `{ repoSetup? }` (see `docs/repo-setup.md`). The mod reads once, so the daemon holds that read until the view finishes, within a cap that keeps the answer inside the mod's request deadline; the wait, the answers and the cleanup are specified at the route in `docs/repo-setup.md`. Every write from this route emits `repo_setup_changed { repoRoot }`, as `POST /api/repos/setup` does, so an open dashboard form refetches (4.5).

**What Ife's side needs:**

- The 3a contract commit to review, and the shared copy function (the mod already bundles `@shared`).
- A fake registration answer with and without `repoSetup` in `test/helpers/home-dispatch-fakes.ts`, which 3a adds.
- Phase 2 merged, so `start` files a real task (until then the route answers 503 `start is not available in this build`).
- Engine tests for the row, as phase 4 section 7 lists them. The mod has no E2E harness (`docs/plans/modv2-launcher/plan.md`), so engine tests stand in, as for the launcher.
- No change to `allowed-calls.json` (`/dispatch/` is already allowed) and no new mod flag.
- Every `src/modv2/` file stays Ife's (one owner per file, headless plan rule 8.1); phases 3a and 2 change no file there.

## 6. Phases

One pull request per phase, to `main`, branched from `main`. Phases 2, 3b and 4 start once 3a merges; 3b and 4 merge only after 2, so their Start buttons file real tasks when they land (`phased-plan.md`). Each phase's work is its row below, step by step in its phase file's section 5.

| Phase | Delivers | Size (non-test lines) | Builder | Target merge | Merges after |
|---|---|---|---|---|---|
| 3a. Setup check, state and contract | Flag; the check in the gatherer; the three tables; the view; the `/api/repos/setup` routes; the event; the `repoSetup` block; `POST /dispatch/repo-setup` for `later` and `never`; the shared contract; docs | 450 to 600 | Jordan | 2026-12-18 | The planning pull request |
| 2. Setup task | `fileRepoSetupTask`, its preflight and the launch recheck; `start` on both routes; the intent; the skill gate; the Pull Request stage checks; docs | 400 to 550 | Jordan | 2026-12-21 | 3a |
| 3b. Dashboard nudge | `RepoSetupNote` in the new-task form; the receipt; the Settings > Dispatch list; a Playwright spec | 350 to 500 | Jordan | 2026-12-23 | 2 |
| 4. CLI nudge | The v2 mod row, its three buttons and receipts; engine and unit tests | 250 to 400 | Ife (D3, D12) | 2026-12-23 if ready, else Q1 (D17) | 2 |
| 5. Facts verified-at key (Q1) | The setup skill writes the reserved key; task shaping drops it (6.5) | 30 to 60 | Deepak | Q1, before any facts expiry check | 3a |

FR-03 phase 1, the skill, merged on 2026-12-11 as #2170 (`skills/setup/SKILL.md`, id `setup`).

### 6.1 Phase 3a: setup check, state and contract

Goal: one deterministic answer per repository, the per-repository choices, and the final contract, so phases 2, 3b and 4 build in parallel.

Exit: every test in [phase-1-setup-check-and-contract.md](phase-1-setup-check-and-contract.md) section 7 passes, proving 4.1 and 4.2: each v1 reason and no facts read; committed files from one resolved commit; no nudge outside a checkout; the no-commit and no-default-branch cases; the choice rule and receipts; setup-task visibility and identity; the 4.5 block; unchanged gatherer and standards tests; flag off 404.


### 6.2 Phase 2: setup task

Goal: one click files exactly one separate setup task per repository, which runs the skill and ends in a draft pull request on its own branch.

Exit: every test in [phase-2-setup-task.md](phase-2-setup-task.md) section 7 passes. Together they prove 4.3: one open setup task at a time, each recorded before it exists, requeue under the one lock and Start in 4.3's order; no task or launch while a previous run's pull request is open (four signals, at filing and every launch); a workflow ending in a draft pull request; GitHub only (D8); no push to a default branch (the pre-push and stage checks); and one state and receipt per refusal.

### 6.3 Phase 3b: dashboard nudge

Goal: the nudge in the new-task form, with its three choices and its receipt.

Exit: every case and command in [phase-3-dashboard-nudge.md](phase-3-dashboard-nudge.md) section 7 passes, `npm run smoke` included (section 12), proving 4.4: the choices, the shared receipt rendering and dismissal rule, both forms after a refused launch, and the Settings list. Every Start the spec presses is on screen: `set-up` after a commit made once the note shows, `existing` from a form whose reread is held back.

### 6.4 Phase 4: CLI nudge

Goal: the same nudge above the Claude Code prompt.

Exit: the engine tests in section 5 pass; the bundle's allowed-call scan and `mctl doctor`'s `mod-calls` check stay green.

### 6.5 Phase 5 (Q1): facts verified-at key

Goal: a facts file that says when the user last confirmed it (D10), so the override can expire it. Owner: Deepak. Both changes are in this repository, so the dependency is across owners, not repositories: one pull request, with a task that points at this section and no phase file (D18).

- **The skill.** `skills/setup/SKILL.md` step 6 writes one reserved key, `verified_at` (an ISO 8601 UTC time, D16), on every run the user confirms, even when no fact changed. Its "no keys of your own" rule, and FR-03 section 3's "no metadata keys", gain that one exception. An override skill inherits the rule.
- **Task shaping.** `parseFacts` (`src/server/shaping/builtin/repository-files.ts`) drops the key before facts reach a shaper.

What breaks without it: if the skill does not write the key, expiry has no time to read. A missing key counted as expired nudges every repository and a rerun cannot clear it; counted as fresh, facts never expire. So no facts expiry ships before phase 5. If shaping does not drop the key, the shaper gets a fact named `verified_at` that matches no node and uses one of the 64 names.

## 7. Calendar

| Date | What |
|---|---|
| Fri 2026-12-11 | This plan filed for review |
| Thu 12-17 to Fri 12-18 | 3a built and merged (Jordan, D17) |
| Fri 12-18 to Mon 12-21 | Phase 2 built and merged (Jordan) |
| Fri 12-11 | FR-03 phase 1 (the skill) merged, #2170 (Deepak) |
| Fri 12-18 to Wed 12-23 | 3b built from the 3a contract, merged after phase 2 (Jordan) |
| Fri 12-18 to Wed 12-23 | Phase 4 built from the 3a contract, merged after phase 2 if ready, otherwise Q1 (Ife, D17) |
| Fri 12-18 to Mon 12-28 | Deepak out (section 11) |
| Q1 | Carries: phase 5 (Deepak), the override's facts check (D10, D11), other git hosts (D8), and phase 4 if not ready (D17) |

## 8. Dependencies and assumptions

| # | Assumption | If wrong |
|---|---|---|
| A1 | Confirmed by #2170: FR-03 phase 1 publishes the skill in this repository's catalog as `skills/setup/SKILL.md`, id `setup`, default-on like other catalog skills, in the Mission Control app bundle (FR-03 section 7). | One constant, `SETUP_SKILL_ID`, changes; invocation is rendered, never hand-written. |
| A2 | The skill leaves changes in the worktree and never commits, pushes or opens a pull request (FR-03 section 2 step 6). | The ship contract still holds the first turn; the Pull Request stage check catches a push. |
| A3 | The skill writes only `AGENTS.md` and `CLAUDE.md` (at the root and per package), `.agents/repo-facts.json` and `.agents/memory/` (FR-03 sections 2 and 3), and nothing else writes `.agents/repo-facts.json`. | The check's paths and `isRepoSetupPath` each change in one place; another pull request editing these files stops setup by name (section 11). |
| A4 | The facts file has no verified-at key until phase 5 (D10). | The override's `facts-stale` waits for it; no contract change. |
| A5 | The skill's interview reaches the operator through the attention inbox, like any dispatched task's questions. | FR-03 phase 1's concern; the setup task needs no change. |

## 9. Out of scope

- FR-03 phase 1, the setup skill itself (Deepak).
- FR-06 steps 3 to 5, the headless API wrappers, and any CODEOWNERS edit.
- A git-level push guard for any task kind.
- Per-package checks in a monorepo (Q5).
- The resident and ensemble dispatch forms, the board, and the task detail.
- `mctl` commands for the nudge.
- Registering a `repository-files` gatherer by default, and anything Upstart-specific: the facts check (presence, validity, expiry) is the override's, in Q1 (D11).
- Updating the Commonroom spec, which is Deepak's (section 2 lists what it should say).
- Setup for a repository whose `origin` is missing or not on GitHub: v1 is GitHub only (D8); other hosts are settled with Deepak in Q1.

## 10. Decisions

Already decided, and not reopened here:

- Detection and the nudge are in v1 of the setup skill (Jordan, 2026-12-10).
- The nudge never opens a pull request by itself, is dismissible, and is not the stalled-workflow nudge (brief).
- Q9: the dismissal is stored per repository in Mission Control local state, quiet for 7 days (Jordan, 2026-12-11).
- Q10: no nudge outside a git checkout, and a "never ask for this repository" choice (Jordan, 2026-12-11).
- Phases 2 to 4 planned now as one plan with those defaults (Jordan, 2026-12-11).

Settled by this plan, with the reason in the section named:

- The check is a second entry point of the repository-files gatherer, called on demand, and reads the committed default branch, not a working copy (4.1).
- The setup task is kind `ship` (4.3).
- A previous run's open pull request is found by any of four signals, a setup-file change among them, at filing and at every launch (4.3).
- A checkout with no commit is `needed` (Start: `no-commits`); one with no default-branch ref is checked at `HEAD` (4.1, 4.3).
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
| D5 | What merges by about 2026-12-23 | All four phases. Not the recommended option; re-dated by D17. |
| D6 | "Facts older than the standards version" | Ship the three presence checks in v1, declare `facts-stale` in the contract, and settle a stamp with Deepak in Q1 (recommended). Superseded in part by D10 and D11. |
| D7 | After approval | Create the phased implementation plan: `phased-plan.md` and four phase files beside this plan, one task per phase. |

D8, decided by Jordan on 2026-12-14 in review `6598bdda-1000-4849-bf92-de06fdae6d7a`: GitHub only in v1. Start files no setup task for a repository whose `origin` is missing or not on GitHub (503; once steps 1 and 2 pass, `existing` while one is open, 4.3), the nudge follows 4.2's `show` rule, and other hosts are settled with Deepak in Q1.

D9, decided by Jordan on 2026-12-14 in review `1f336710-7f81-4370-94f1-e82433fd1f8a` (Inspector, #2283): Start answers at filing and at the dispatch door; a launch refused after that reaches the task's card and both surfaces through `repo_setup_changed` (4.3).

Decided by Jordan on 2026-12-15 after the Meta-harness standup (review `5a17686b-5e64-4daa-8a08-7000d0bbb3f0` and its D10 follow-up):

- **D10.** The "facts last verified" time is a reserved key inside `.agents/repo-facts.json`, not a separate file. It needs phase 5 (6.5).
- **D11.** Generic checks only in v1: `AGENTS.md` and the memory index. The facts file and its expiry wait for the Upstart override.
- **D12.** Ife builds phase 4, as D3; Jordan builds the dashboard nudge.

Decided by Jordan on 2026-12-17 in review `4d317997-dc8b-4df7-a0f3-5a33753fb95a`:

- **D13.** Facts stay valid for 45 days; the Upstart override may change the period.
- **D14.** A rerun where only `verified_at` changed still opens a draft pull request.
- **D15.** Nothing generic expires in v1; finding packages that lack an `AGENTS.md` is a Q1 item.
- **D16.** The reserved key is `verified_at`.
- **D17.** The dates shift (sections 6 and 7); phase 4 merges by 12-23 only if ready, otherwise in Q1 (D4).
- **D18.** Phase 5's task is filed now and points at 6.5, with no phase file.
- **D19.** Phase 2's task no longer says the skill may land later.

## 11. Risks

| Risk | Mitigation |
|---|---|
| Two machines file setup tasks for one repository at once | The GitHub check runs at filing, at launch and as the task's first step, and the Pull Request action updates an open pull request for the same branch; a rare duplicate is one draft, closed by hand. |
| A previous run's pull request lacks the marker, and came from another machine on a branch the native lease named | Still found by its setup-file change, which every setup run's pull request has (A3, 4.3 step 4), at filing and at launch. |
| A previous setup run's pull request was closed without merging | Its task stays open and hides the nudge until cancelled; after that, GitHub decides (4.2, 4.3). |
| An open pull request changes a setup file (`isRepoSetupPath`, 4.3 step 4) without being a setup run (a hand edit) | Setup refuses with that pull request's link, the intended stop, since both edit the same files; Once it merges or closes it no longer blocks, and Start follows 4.3's order (a merge that set the repository up answers `set-up`, an open setup task `existing`). Another `.agents/` path is not a setup file and, with no other signal, never stops setup. |
| The default branch's cache is behind (no recent fetch) | The nudge may show for a repository set up upstream; the preflight reads the same ref, and the idempotent skill plus the empty-diff rule open no pull request. |
| A setup task pushes to the default branch despite the rules | Caught by the Pull Request stage check, which parks the run; prevention is by construction and instruction (4.3). |
| Deepak's absence 12-18 to 12-28 | A defect in the merged skill (#2170) waits for 12-29. |
| Three phases in parallel from about 2026-12-18 | Each owns different files (`phased-plan.md`, section 4); 3b and 4 rebase onto phase 2 before merging. |
| Phase 4 not ready by 2026-12-23 (Ife's holiday availability) | It carries to Q1 and the dashboard nudge stands alone (D17, D4). |

## 12. Verification

Each phase file's section 7 lists its focused tests and commands. No automated test spends model tokens. Three manual checks may run the real skill: phase 2's by-hand run with #2170, phase 4's by-hand Start, and the cross-surface pass in `phased-plan.md` section 6, which opens a real draft pull request. Each pull request runs typecheck, lint, konsistent, build and smoke, and relies on CI for the full unit and E2E suites.
