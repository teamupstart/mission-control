# Agent setup for a repository (preview)

Mission Control answers one question about any repository, deterministically and with no model
call and no network: **has this repository run agent setup?** It remembers, per repository,
whether you said **Not now** (quiet for 7 days) or **Never for this repository**, and every
setup task it files. It folds all of that into one answer, the view, that every surface is to
draw as it is.

**What exists today.** The backend and the contract: the check, the stored choices, the
routes, the `repo_setup_changed` event, the Claude Code registration block and
[the setup task](#the-setup-task) that Start files. On top of them, the dashboard draws the note
in the new-task form and the Settings list ([In the dashboard](#in-the-dashboard)), and the v2 mod
draws [a row above the Claude Code prompt](headless-mode.md#the-agent-setup-row-preview), all
built on the contract below.

**What the flag gates.** The `repo-setup` preview flag ("Agent setup prompts" in
[Feature flags](feature-flags.md)), off by default, gates the routes and the registration block.
With it off, the routes answer 404 and the Claude Code registration answer carries no
`repoSetup` block, so nothing anyone sees changes. The `/dispatch` route and the registration
answer sit behind `headless-mode` too, which is checked first (see [Routes](#routes)). Not gated, because none of it changes what
anyone sees: the schema 171 migration, which creates three empty tables; the shared
contract in `src/shared/repo-setup.ts`; the gatherer's `checkRepositorySetup` entry point; the
move of the tree readers to `src/server/util/git-tree.ts`; and `deleteTask` saving a setup
task's unmerged pull request URLs. Only Start files a setup task, and Start is gated, but a task
it filed stays a setup task after the flag goes off: deleting it still saves its URLs, and its
launch recheck, dispatch-door skill gate, requeue lock and Pull Request stage checks still apply,
because they follow the task's `repo_setup_tasks` row, not the flag.

## The setup check

`checkRepositorySetup(repoRoot, { signal })` is the second entry point of the
[repository-files gatherer](task-shaping.md#the-built-in-gatherer)
(`src/server/shaping/builtin/repository-files.ts`), beside the one shaping calls. It reads fixed
paths from a committed tree, never a working copy, and runs only when a gated route or a
Claude Code registration asks for it. It needs no shaper, no `task-shaping` flag and no shaping
run.

A repository needs setup when its default branch has no `AGENTS.md` or no
`.agents/memory/MEMORY.md` (the [memory index](repository-memory.md#the-convention)). The facts
file, `.agents/repo-facts.json`, is not read: the check never looks at facts or their age.

**Setup no longer proposes flat facts.** The setup skill used to ask the person to confirm a flat
facts file and write `.agents/repo-facts.json`. That step is retired, with no flag, and the
removal takes effect for every user when it merges. Setup now writes `AGENTS.md` files, the
patterns the person chooses and the memory index, and, only when [the guidance
review](#the-setup-check) runs, `.agents/guidance-decisions.json`. It writes nothing else. A file it does not write,
such as an existing `.agents/repo-facts.json`, is left byte for byte and never reported as a
conflict. What stays and what goes:

- The `repository-files` gatherer's `facts` option and `parseFacts` still read an existing flat
  facts file, and the gatherer can supply those facts to `route_skills`, so a repository whose
  gatherer is configured for it keeps the routing input it had.
- Setup no longer creates the file. Whether flat facts reach skill routing for a repository
  depends on configuration, not on setup: a registered `repository-files` gatherer whose `facts`
  option names a file that exists in the worktree and parses as flat facts (the conventional name
  is `.agents/repo-facts.json`), and a router that is switched on. Setup does not change that
  configuration, and a repository set up from now on has the conventional file only if someone
  else adds it. That is the one routing-input change of the retirement.
- The 45-day `verified_at` expiry that an earlier plan gave the facts file is retired. A timestamp
  in an existing file expires nothing and seeds nothing.
- The `facts-stale`, `no-repo-facts` and `repo-facts-invalid` reasons stay declared in
  `REPO_SETUP_REASONS`, which is append-only, and are not produced.

**The guidance review.** When the `guidance-matching` preview flag is on and a selector's manifest
opts in, the setup skill adds one step: it reviews which shared guidance the repository belongs
to and saves the answers in `.agents/guidance-decisions.json`, a file of its own beside the flat
facts file. With either switch off, or outside Mission Control, setup runs only its generic steps
and never mentions the review. The setup check above and its previous-run pull request detection are unchanged: the new file is
not part of "needs setup" and is not one of the files that mark a pull request as a setup run. See
[Guidance matching](task-shaping.md#guidance-matching).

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
| `POST /api/repos/setup` `{ repoRoot, choice }` | `later`, `never` or `reset`: 200 `{ view, outcome: "recorded", receipt }`. `start` files [the setup task](#the-setup-task): 200 `{ view, outcome: "filed" \| "existing", receipt, task }`, or a refusal in the shared shape. A browser write: a request that is not `application/json`, or carries a foreign `Origin`, is refused 403 before its body is read. |
| `GET /api/repos/setup/never` | `{ repos: [{ repoRoot, repoName, neverAt }] }`, newest first. |
| `POST /dispatch/repo-setup` `{ sessionId, choice }` | The Claude Code row's door, also behind `headless-mode`. The repository is the registered session's, never the body's. `later` and `never` answer 200 `{ choice, outcome: "recorded", receipt }`; `start` files the same setup task, stamped `home-session`, and answers `{ choice, outcome, receipt, task }` or the same refusals. `reset` is the dashboard's alone. |
| `POST /dispatch/repo-setup/pending` `{ sessionId }` | The one read after a registration answered `repoSetupPending: true` (see below), also behind `headless-mode`. The repository is the registered session's, never the body's. It waits until the setup view the registration let finish is done, capped at 8 s so the answer stays inside the mod's 10 s request deadline, and answers 200 `{ repoSetup }` with the same block a registration carries only when that view finished and says `show`. Every other case answers 200 `{}`: the view says hide or failed, it has not finished within the 8 s cap, its short-lived result is gone, the session's registration was not eligible, the session is not registered, or it registered again from another repository while the read waited. A read that answers `{}` for want of a view ends the entry (any other read waiting on it answers `{}` too), which aborts the view's git calls; a child still running after the abort is sent SIGKILL through its own handle, and the read waits at most 0.5 s for the children to exit. That wait is bounded to keep the answer inside the deadline, so a child whose exit is not seen within it (one that cannot exit even after SIGKILL, such as a process in uninterruptible kernel sleep, or one slow to exit) can remain when the read answers. It answers 404 `{ "feature": "repo-setup" }` while `repo-setup` is off, whatever the session. |

Every recorded choice emits `repo_setup_changed { repoRoot }`, content-free, naming the
repository's main checkout. In the browser the event stream turns it into a per-repository
revision (`src/web/lib/repo-setup-signal.ts`: `useRepoSetupRevision`,
`subscribeRepoSetupChanged`). The dashboard's note re-reads its view when it moves (see
[In the dashboard](#in-the-dashboard)).

A Claude Code session's registration (`POST /dispatch/sessions`) carries an optional
`repoSetup` block `{ repoName, reasons, line }` only while the flag is on, only on the
registration that created the session's row from an interactive `startup` before its first
prompt, and only when the view says `show`. The view has 500 ms inline: the launcher waits for
this answer, so a failed check omits the block and never fails the registration. A view still
running at the deadline is not aborted. The answer carries `repoSetupPending: true` instead of
the block, the view finishes in the daemon, and its result is kept in memory under the session's
id for 38 s (`src/server/repo-setup/pending-view.ts`: 30 s for the read to arrive plus its whole 8 s wait); only an eligible first registration stores
one. The mod makes one read, `POST /dispatch/repo-setup/pending`; its wait, answers and cleanup are specified in the Routes table above. No count evicts or refuses an
entry: the 38 s are the ordinary lifetime, and no count shortens it, so every eligible session gets its read even in a burst of
registrations. The lifetime itself does not end an entry while a read waits on it: an expired entry stays until no read is waiting on it, counting a read that begins after it expired, and each read is bounded by its own 8 s cap, at which it ends the entry. The operator accepted the cost: views are not limited or shared, so a very large burst
of sessions starting inside 38 s runs one check each at once. The entry leaves when the 38 s end (after any read still waiting), when a read answers `{}` for want of a view, or when a new eligible
registration under the same id replaces it; every git call the view still has
running is then aborted (the Routes table gives the bounded wait for children to exit). Finding the main checkout is covered
too: the view and the check resolve it with
`mainRepoRootAsync`, whose file reads are asynchronous and whose one git fallback (a config only
Git can parse, such as one with an `include`) the entry's end stops, so nothing on this path
blocks the event loop past the budget. The budget bounds what the block adds; the registration's own
repository lookup (`resolveRepoRoot`), which runs before it with the flag on or off, is unchanged.
The v2 mod draws the block, or the pending read's block, as a row above the prompt, with Start,
Not now and Never posting to `POST /dispatch/repo-setup`; see
[the agent setup row](headless-mode.md#the-agent-setup-row-preview) in headless mode.

## The setup task

**Start** files one separate `ship` task per repository, titled `Set up agent context in
{repoName}` and labelled `agent-setup`, that runs the setup skill (`skills/setup`) and ends in a
draft pull request on its own branch, or, when it leaves the checkout unchanged, completes with
none (see **The Pull Request stage** below). Both Starts, the dashboard's `POST /api/repos/setup` and
Claude Code's `POST /dispatch/repo-setup`, call one filer, `fileRepoSetupTask` in
`src/server/repo-setup/task.ts`, which is the only writer of `repo_setup_tasks`.

**One filing at a time.** The filer holds a per-repository lock, keyed by the main checkout, from
its first check through the dispatch door's answer, so two Starts for one repository from either
surface run one after the other and the second is decided by what the first left. A requeue of a
setup task (`POST /api/tasks/:id/requeue`) and every launch decision take the same lock, so a
requeue lands before or after a filing or launch decision, never between its check and what it
decides.

**The preflight.** The first step that answers decides:

| Step | Answer |
| --- | --- |
| The check is `not-applicable`, or the repository has no commit | 409 `not-applicable` or `no-commits` |
| The check is `error` | 503 `unavailable` |
| The check says `set-up`, even while a setup task is open | 409 `set-up` |
| A setup task for the repository is open | 200 `existing` with that task, nothing filed |
| `origin` is missing or not on GitHub | 503 `unavailable`: "Agent setup needs a GitHub origin to check for an earlier setup pull request" |
| An earlier setup run's pull request is open on GitHub | 409 `open-pr` with its URL |
| `gh` fails or times out, lists 1000 open pull requests with no match, or cuts one pull request's file list (GitHub returns at most 100 files) with no match | 503 `unavailable` |
| The setup skill cannot run for the harness, or the workflow cannot be armed | 503 `unavailable` with the fix |
| The task cannot be created | 503 `unavailable`, no `task` |

The pull request lookup (`findPreviousSetupRun` in `src/server/repo-setup/open-pr.ts`) lists the
open pull requests of origin's repository once
(`gh pr list --repo github.com/<owner/name> --state open --limit 1000 --json url,headRefName,body,files,changedFiles`;
named with its host, because gh's own choice in a fork with an `upstream` remote is the parent,
and an unqualified name follows an inherited `GH_HOST`)
and counts one as an earlier setup run when any of four signals holds (one table,
`REPO_SETUP_PR_SIGNAL_RULES`, states each signal once as a field, an operator and an operand; the
daemon's matcher and the agent's jq filter are both generated from it): its URL is one Mission
Control recorded for a setup task, its description carries the `mission-control-agent-setup`
marker, its head branch starts with `harness/set-up-agent-context-in-`, or it changes a setup
file (`AGENTS.md` or `CLAUDE.md` at any depth, `.agents/repo-facts.json`, or anything under
`.agents/memory/`). A recorded URL alone never refuses, because the record reads a pull request
closed unmerged as open. A pull request whose listed files fall short of its `changedFiles` count
may hide a setup file past GitHub's first 100, so with no other match it makes the list
unreadable (`list-cut`), never clear.

**Filing.** The `repo_setup_tasks` row is written first, under a new task id, and the task is then
created under that id as a backlog task, so no setup task exists without its row. Its workflow is
the operator's `ship` default, V1 or [V2](workflows-v2.md), when that workflow's current version has
a Pull Request action, and otherwise the built-in No-Mistakes Review, V1's or, once you
[chose V2](workflows-v2.md#make-v2-the-default), V2's. Start then dispatches it. A launch the dispatch door
holds (the launch hold, the setup skill gate) leaves the task in the backlog, and Start still
answers 200 `filed` with a receipt naming the hold.

**The launch recheck.** Before anything is provisioned, every launch of a setup task asks again,
under the lock: the setup skill gate, that the task's repository is still the one it was filed
for (a backlog edit that moved it is refused, so the lock, the open-task exclusion and the lookup
always name one repository), then the same lookup with the task's own open status left
out and its own recorded pull request kept as a candidate. Another open setup task, a matching
pull request, or a lookup that cannot answer lands the task in `failed` with the reason on its
card and no worktree. Otherwise turn one carries a block with the same lookup as one `gh` command,
and the task's first step runs it and stops with `report_blocker` if it prints a URL or
`list-cut`.

**The Pull Request stage.** For a setup task only, the Pull Request action:

- fails before any push when `origin` is no longer on GitHub ("Agent setup opens its draft pull
  request on GitHub only; the changes are on the task branch");
- fails before any push when origin's push destination is not its own GitHub repository: every
  URL `git remote get-url --push --all origin` reports (separate push URLs included) must name
  it;
- fails before any push when the branch it would name is origin's advertised HEAD branch or the
  local default branch, and fails closed when origin cannot be asked. The check runs when the
  packet is prepared and again when a held packet is sent later (after a pause, a restart or a
  retry), so a stored push instruction is never typed after origin changed. The later check
  validates the branch recorded with the prepared action, the one its instruction names, and
  refuses the packet when the checkout is no longer on that branch. A held setup packet prepared
  by an earlier build, with no push recorded, is refused rather than sent unchecked;
- asks for a draft and names only the task's branch, whatever the workflow and `alwaysDraftPr`
  (the pull request policy reader answers `alwaysDraftPr: true` for a setup task's session);
- when it publishes a pull request, completes only on a draft ("Agent setup pull request must be
  a draft"; the no-change case below completes with none); while
  GitHub does not say whether it is one, the stage asks again, and fails after 10 minutes,
  counted from that first unanswered read;
- fails, beside that draft or as unchanged, when setup work reached origin's default branch
  outside a pull request. This is read by content, not by the task's commit ids, which a
  cherry-pick or rebase changes: every commit on the default branch since the task's base that
  changed a setup file (a merge commit counts when its change against its first parent touches
  one, as a conflict resolution that writes `AGENTS.md` does) must have been brought there by a
  pull request's merge commit, one that is itself on the default branch and that the commit was
  not already on the default branch before. The task's own merged pull requests come from
  Mission Control's record; anyone else's from GitHub (`gh api repos/{repo}/commits/{sha}/pulls`,
  merged into the default branch), each confirmed in git the same way, so another person's
  `AGENTS.md` change merged through their own pull request does not block the task. A direct
  push, a cherry-picked copy, a checkout reset after a push, a change GitHub lists only in a later
  pull request, or one excused only by a merge into another branch fails the stage. Upstream
  commits the task merged or rebased onto do not count unless they changed a setup file. When
  GitHub, git or a recorded merge commit cannot answer, the stage waits, then fails. A known
  limit, accepted: GitHub records only the last commit of a "rebase and merge" as its merge
  commit, so when another person's pull request with several setup-file commits is
  rebase-merged while a setup task runs, its earlier commits read as outside a pull request and
  the stage fails with that reason, for the operator to clear. It never passes quietly;
- completes an unchanged checkout with no pull request, once that content check finds no setup
  work on the default branch. It does not ask whether the head moved: a head fast-forwarded or
  rebased onto newer upstream commits with nothing written is unchanged too. An unchanged
  outcome says only that the checkout has nothing to publish, not why: the skill may have had
  nothing to write, or may not have written anything.

Each refusal parks the run in Runs, **Needs you**. Every status change of a setup task, and its
removal, emits `repo_setup_changed` for its repository (`src/server/repo-setup/task-events.ts`).

## Contract

`src/shared/repo-setup.ts` is browser safe and changes only additively, each change in its own
`contract:` commit:

- `REPO_SETUP_FLAG_ID`, `REPO_SETUP_REASONS` (append-only; the three facts reasons `facts-stale`, `no-repo-facts` and
  `repo-facts-invalid` stay declared and are not produced), `REPO_SETUP_CHOICES`, `REPO_SETUP_QUIET_MS`, `REPO_SETUP_PR_MARKER`
  and `REPO_SETUP_TASK_LABEL`.
- The schemas: the check, the view, the choice request and answer, the refusal shape for 409 and
  503 (`not-applicable`, `set-up`, `open-pr`, `no-commits`, `unavailable`), the never list, the
  `/dispatch/repo-setup` request and answer, the registration block, and the
  `/dispatch/repo-setup/pending` request and answer. The registration answer's optional
  `repoSetupPending: true` (in `src/shared/home-dispatch.ts`) stands in for the block while the
  view is still running.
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

## In the dashboard

With `repo-setup` on, the new-task form (**Dispatch**) draws the view's answer as a note, directly
under the standing instructions note (`src/web/components/RepoSetupNote.tsx`). With it off,
nothing renders and nothing is fetched.

- **One row per attached repository** whose view says `prompt.show`, naming the repository and
  what is missing, in the words of `repoSetupCopy`: `demo-repo is not set up for agents: no
  AGENTS.md · no memory index`. Three buttons follow: **Start agent setup** (the primary), **Not
  now** (hover: "Hide for 7 days") and **Never for this repository**. The row reads the view
  after the repository field settles (250 ms), and again on every `repo_setup_changed` for that
  repository, dropping any read that a newer one overtook. It keeps no "already shown in this
  window" memory, so a later visit shows it again for as long as the daemon's view calls for it:
  the check says setup is needed and no Not now, Never or open setup task hides it. Setup files
  committed in the meantime, without any choice, end it.
- **A note, never a gate.** Start files a separate setup task. Nothing here reads or writes the
  form's own fields or its Submit, and the buttons are disabled only while a request is in flight.
- **Not now and Never** post their choice and the row leaves.
- **Start** replaces the row with the answer's shared receipt, with an **Open** link to the task
  whenever the answer names one (started, held in the backlog with its reason, or the one already
  open). A refusal (409, 503) shows its receipt the same way, with a link to the pull request for
  `open-pr`. A receipt with a link stays until the form closes, so the link can be followed; one
  with no link is a status notice and hides on a click (not a drag that selects its words) or
  through its **Dismiss** button, and the choices return if the daemon's view (read again after a refusal) still calls for them, so a failed request can be tried again. Following **Open** closes the form, which keeps its draft, unless a dispatch or an Ensemble launch is in flight: the form then stays open so it can report its outcome.
- **Settings > Dispatch** lists the repositories marked Never, newest first, each with when it
  was marked and **Ask again**, which clears the stored Not now and Never for it. Whether the note then shows is the daemon's view to say: it returns in the next form only when nothing else hides it, such as an open setup task. It is
  operational state read from `GET /api/repos/setup/never`, not a setting.
