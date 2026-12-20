# Agent setup for a repository (preview)

Mission Control answers one question about any repository, deterministically and with no model
call and no network: **has this repository run agent setup?** It remembers, per repository,
whether you said **Not now** (quiet for 7 days) or **Never for this repository**, and every
setup task it files. It folds all of that into one answer, the view, that every surface is to
draw as it is.

**What exists today.** This is the backend and the contract: the check, the stored choices, the
routes, the `repo_setup_changed` event and the Claude Code registration block. Nothing draws the
nudge yet. The setup task (Start), the dashboard's note in the new-task form with its Settings
list, and the Claude Code row above the prompt are later phases of
[the plan](plans/repo-setup-detection-and-nudge/plan.md), each built on the contract below.

**What the flag gates.** The `repo-setup` preview flag ("Agent setup prompts" in
[Feature flags](feature-flags.md)), off by default, gates the routes and the registration block.
With it off, the routes answer 404 and the Claude Code registration answer carries no
`repoSetup` block, so nothing anyone sees changes. The `/dispatch` route and the registration
answer sit behind `headless-mode` too, which is checked first (see [Routes](#routes)). Not gated, because none of it changes what
anyone sees: the schema 171 migration, which creates three empty tables; the shared
contract in `src/shared/repo-setup.ts`; the gatherer's `checkRepositorySetup` entry point; the
move of the tree readers to `src/server/util/git-tree.ts`; and `deleteTask` saving a setup
task's unmerged pull request URLs, which can only happen for a task a later phase filed.

## The setup check

`checkRepositorySetup(repoRoot, { signal })` is the second entry point of the
[repository-files gatherer](task-shaping.md#the-built-in-gatherer)
(`src/server/shaping/builtin/repository-files.ts`), beside the one shaping calls. It reads fixed
paths from a committed tree, never a working copy, and runs only when a gated route or a
Claude Code registration asks for it. It needs no shaper, no `task-shaping` flag and no shaping
run.

A repository needs setup when its default branch has no `AGENTS.md` or no
`.agents/memory/MEMORY.md` (the [memory index](repository-memory.md#the-convention)). The facts
file, `.agents/repo-facts.json`, is not read: checking facts and their age belongs to an
organization's own override.

1. **A checkout?** A plain directory and a bare repository are `not-applicable` with
   `not-a-checkout`; a git that never answers is `not-applicable` with `unknown`. Neither ever
   nudges. Every worktree of a repository shares one answer: the key is its main checkout.
   The check itself always reads the checkout the request named, so a worktree of a bare
   repository, whose key is the bare directory, is still checked as a checkout.
2. **Which commit?** The default branch as `sourceRef` resolves it locally (`origin/HEAD`, then
   `origin/main`, `origin/master`, `main`, `master`). A ref is skipped only when git reports it
   plainly absent; one ahead of the chosen ref that git cannot answer for, or reports as
   malformed or broken, makes the check an `error` rather than a fallback to a lower one. The
   check looks each one up by its full name (`refs/heads/main`, `refs/remotes/origin/main`), so a
   tag named `main` never stands in for the branch. With none of those, the main checkout's
   `HEAD` commit is checked instead, with `ref` `HEAD`. A repository with no commit at all needs
   setup, with both reasons and a null `ref` and `baseOid`. That answer needs proof that `HEAD`
   is unborn: it names a branch (`symbolic-ref`) that does not exist yet (`show-ref`). A `HEAD`
   that names a missing or damaged commit, detached or on a branch, is an `error`. The commit is resolved once, and
   every later read names it or a blob its listing returned, so a fetch that moves the branch
   mid-check cannot mix two commits.
3. **One tree read.** `git ls-tree -z <commit> -- AGENTS.md .agents/memory/MEMORY.md` lists
   both paths, the nested one included, without `-r`. It asks for no sizes, so it reads trees
   and never a file's contents. A path counts only as a regular file. `AGENTS.md` may also be a
   link, because linking it to `CLAUDE.md` is common. The target path the link stores (its blob)
   must be at most 4,096 bytes, relative, inside the repository, free of `..` segments, and not
   end in `/` or `/.`; the file it names must be a regular file in the same commit. A `..` is
   refused outright, because `missing/../CLAUDE.md` would normalize to a file a real checkout
   cannot reach. That file counts by its committed tree entry and mode alone; its contents are
   never read, so their size does not matter. An absolute, outside, missing or `..` target, a link
   to a link, or a stored target path longer than 4,096 bytes does not count, so the answer is
   `needed` with `no-agents-md`. A linked memory index never counts.

| Answer | When |
| --- | --- |
| `{ state: "set-up", ref, baseOid }` | Both files are present |
| `{ state: "needed", ref, baseOid, reasons }` | `no-agents-md`, `no-memory-index`, or both |
| `{ state: "not-applicable", why }` | `not-a-checkout` or `unknown` |
| `{ state: "error", reason }` | Git failed, timed out or was stopped after the checkout test |

**No network, and only the named repository and commit.** Every git call runs with
`GIT_NO_LAZY_FETCH=1`, `GIT_ALLOW_PROTOCOL` naming no real protocol (which overrides an inherited
`protocol.file.allow=always`) and `-c protocol.allow=never`; without replacement objects
(`--no-replace-objects`, `GIT_NO_REPLACE_OBJECTS`); with literal pathspecs
(`GIT_LITERAL_PATHSPECS`); and without an inherited `GIT_DIR`, `GIT_WORK_TREE` or other
repository-location variable (`OFFLINE_GIT_ARGS`, `OFFLINE_GIT_ENV` and `offlineGitEnv` in
`src/server/util/git-tree.ts`). A partial clone
that lacks an object the check needs answers `error` instead of fetching it from its remote. The
check needs the commit's trees, and, when `AGENTS.md` is a link, the link's own blob, which holds
its target's path. It never reads the target file's contents: the target counts by its tree entry
and mode alone. So a blobless clone has everything the check needs unless `AGENTS.md` is a link,
whose missing blob makes the answer `error`.

Each answer for a commit is kept in memory by repository and commit, at most 256 of them, so a
repeat check resolves the ref again and reads no tree. The `ref` is never cached: it is the one this read
resolved. Every git call has a 15-second deadline and stops when the caller's signal does.

## State

Three tables in the daemon's database, created by schema 171 and never in the repository or a
setting:

- **`repo_setup_prompts`**, one row per repository: `quiet_until` and `never_at`, on the
  daemon's clock. **Not now** starts a 7-day quiet period only when none is running, so a
  repeated Not now keeps the first deadline. **Never** is recorded once and kept. **Ask again**
  clears both. A different choice adds its own field and leaves the other, so Not now after
  Never stays hidden until Ask again. An expired quiet period is ignored when read; nothing
  sweeps it. A choice is recorded at the request's time, and the view it answers with reads the
  clock after the check, as `GET` does, so a quiet period that ends during the check reads as
  ended.
- **`repo_setup_tasks`**, append-only: one row per setup task Mission Control files, written
  just before the task under the id it reserves. It is a setup task's one identity
  (`isRepoSetupTask`), and outlives the task. The `agent-setup` task label is for filtering
  only.
- **`repo_setup_prs`**, append-only: when a setup task is deleted, the pull request URLs on its
  bindings that never merged, saved in the same transaction before the bindings go.

`openPreviousSetupRun(repoRoot, { launching? })` in `src/server/repo-setup/state.ts` reads that
record with no network call: `openTask` is the newest setup task for the repository that is not
done, cancelled or failed (leaving out `launching`), and `candidates` are every setup task's
recorded, unmerged pull request URLs (`unmergedPrUrlsForTask`), the launching task's included.
A candidate is never a refusal by itself: a pull request closed unmerged still reads as open in
the record.

The view folds the check and this state into one answer, which the surfaces will draw as it is.
Its shape is `RepoSetupViewSchema` in [`src/shared/repo-setup.ts`](../src/shared/repo-setup.ts):
the repository's main checkout and name, the check's answer, and a `prompt` saying whether the
nudge shows, why not (`hiddenBecause`, one of `REPO_SETUP_HIDDEN_REASONS`), the running quiet
period's end, and the open setup task, if any.

`show` is true only when the check says `needed`, no quiet period is running, Never is not set,
and no setup task is open. The first reason that holds, in that order, fills `hiddenBecause`.
An open setup task is reported in `setupTask` whatever else hides the nudge.

## Routes

All behind `repo-setup`. The three `/api` routes answer 404 `{ "feature": "repo-setup" }` while it
is off. `POST /dispatch/repo-setup`, like every `/dispatch/*` route, is gated by `headless-mode`
first: with headless mode off it answers that gate's 404, naming `headless-mode`
([Headless mode](feature-flags.md#operator-controls)), whatever `repo-setup` says. Only once it
passes that gate does it answer 404 `{ "feature": "repo-setup" }` while `repo-setup` is off.

| Route | Answer |
| --- | --- |
| `GET /api/repos/setup?repo=<root>` | The `RepoSetupView`. 400 for a missing or relative `repo`. |
| `POST /api/repos/setup` `{ repoRoot, choice }` | `later`, `never` or `reset`: 200 `{ view, outcome: "recorded", receipt }`. `start` answers 503 `{ error, kind: "unavailable", receipt }` until the setup task ships. A browser write: a request that is not `application/json`, or carries a foreign `Origin`, is refused 403 before its body is read. |
| `GET /api/repos/setup/never` | `{ repos: [{ repoRoot, repoName, neverAt }] }`, newest first. |
| `POST /dispatch/repo-setup` `{ sessionId, choice }` | The Claude Code row's door, also behind `headless-mode`. The repository is the registered session's, never the body's. `later` and `never` answer 200 `{ choice, outcome: "recorded", receipt }`; `start` 503 as above. `reset` is the dashboard's alone. |

Every recorded choice emits `repo_setup_changed { repoRoot }`, content-free, naming the
repository's main checkout. In the browser the event stream turns it into a per-repository
revision (`src/web/lib/repo-setup-signal.ts`: `useRepoSetupRevision`,
`subscribeRepoSetupChanged`). Nothing reads that revision yet; the dashboard's note will re-read
its view when it moves.

A Claude Code session's registration (`POST /dispatch/sessions`) carries an optional
`repoSetup` block `{ repoName, reasons, line }` only while the flag is on, only on the
registration that created the session's row from an interactive `startup` before its first
prompt, and only when the view says `show`. The view has 500 ms: the launcher waits for this
answer, so a slower or failed check omits the block, stops its git calls, and never fails the
registration. That covers finding the main checkout too: the view and the check resolve it with
`mainRepoRootAsync`, whose file reads are asynchronous and whose one git fallback (a config only
Git can parse, such as one with an `include`) the deadline stops, so nothing on this path blocks
the event loop past the budget. The budget bounds what the block adds; the registration's own
repository lookup (`resolveRepoRoot`), which runs before it with the flag on or off, is unchanged.
The mod does not draw the block yet; its row is a later phase. See
[headless mode](headless-mode.md).

## Contract

`src/shared/repo-setup.ts` is browser safe and changes only additively, each change in its own
`contract:` commit:

- `REPO_SETUP_FLAG_ID`, `REPO_SETUP_REASONS` (append-only; the three facts reasons are declared
  but never produced here), `REPO_SETUP_CHOICES`, `REPO_SETUP_QUIET_MS`, `REPO_SETUP_PR_MARKER`
  and `REPO_SETUP_TASK_LABEL`.
- The schemas: the check, the view, the choice request and answer, the refusal shape for 409 and
  503 (`not-applicable`, `set-up`, `open-pr`, `no-commits`, `unavailable`), the never list, the
  `/dispatch/repo-setup` request and answer, and the registration block.
- `repoSetupCopy({ repoName, reasons })`, the nudge's words: `line`
  (`{repoName} is not set up for agents: no AGENTS.md · no memory index`), `start`
  ("Start agent setup"), `later` ("Not now"), `laterHint` ("Hide for 7 days") and `never`
  ("Never for this repository"). `line` never passes 72 terminal columns, measured by display
  width (`src/shared/display-width.ts`), so a CJK character or an emoji in a repository name counts
  two: reasons that do not fit fold into `+N more`, and then a long name is clipped with an
  ellipsis, never inside a character. A tab, a newline, a terminal escape or a bidirectional
  control in the name is written out as a visible escape (`\t`, `\n`, `\u001b`), so the line is
  always one row; receipts do the same for every part they quote.
- `repoSetupReceipt(...)`, the one receipt sentence for every outcome and refusal, which both
  surfaces show as it is. A filed task held in the backlog names the hold, and Ask again's
  receipt confirms the cleared choices without promising the note.
