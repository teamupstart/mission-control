# Isolated worktrees

Running several agents in **one** working tree is a recipe for clobbering - one
agent's branch switch or edit lands under another's feet. Mission Control therefore gives every
new task, Workflow check, and approved manual development session an isolated checkout through
one daemon-owned native allocator.

The owner may be an ordinary checkout or a bare clone. A bare clone owns its native pool
through its physical Git directory, and tasks execute in linked working checkouts. The
disposable Git fallback supports the same owners. Bare metadata named `.git` is still the
owner itself, not its parent folder. For bare metadata named `.bare` or `.git`, pool and
checkout names use the containing repository folder's name so working checkouts are not
named like hidden metadata.

One tree per session, with one exception. A
[multi-repo task](dispatch-and-backlog.md#attaching-more-than-one-repository) is dispatched
with a worktree per attached repository. Each comes from that repository's native pool, or
from a disposable Git worktree when native allocation is disabled or positively cannot
reserve a slot, and all of them are handed to one session. Everything on this page then
applies per tree: each is leased, pinned and reclaimed on its own. Provisioning is
all-or-nothing, so a dispatch that cannot cut one of them hands back the ones it already took
rather than starting an agent with half its repositories.

### Where a dispatch starts

An ordinary task - one whose caller named no commit - freezes a base before anything is
provisioned. Mission Control proves whether the repository has a remote named exactly `origin`,
fetches it, then asks that remote for both halves of one answer: which branch it advertises as
HEAD, and the commit that branch is on. The frozen base is the commit the remote stated, and the
local remote-tracking ref has to agree with it - which is what proves the fetch brought that exact
object down. If the two commit IDs differ, dispatch and native Return fetch again and ask
origin for both the branch and its tip again. They try up to three times in total and stop
without using either commit if the IDs still disagree. Dispatch freezes every attached
repository before taking the first worktree, so a failure in the third repository leaves
no leases to unwind.

The refusals are deliberate. A configured `origin` that cannot be fetched, a remote HEAD that
cannot be proved, and a default branch that was advertised but not fetched all fail the dispatch
before any tree or agent exists. So does a `git remote` listing that never answered - only a
listing that succeeded and did not name `origin` establishes a repository with no remote, and only
that repository freezes its current local `HEAD` instead. The remote is asked rather than the
checkout's cached `refs/remotes/origin/HEAD`, because a fetch does not refresh that cache after a
server-side default-branch rename. When another fetch wins Git's remote-tracking-ref update race,
Mission Control retries that known-safe local refusal up to two times. Authentication, network,
timeout, overflow, and every other fetch failure still fail closed without an automatic retry.
A fetch stopped by its 30-second limit says so, with the limit, rather than reporting an exit
status Git never returned.

A repository with `origin` configured but no refs at all is refused before anything is fetched.
That is what a `git clone` looks like while it is still downloading, since it writes config and
`origin` first and its refs only once the whole pack has arrived. It is also what a repository
that was initialized and given a remote but never fetched looks like. Fetching either would
download the entire history inside a limit sized for an incremental update, beside any clone
still writing the same object store, and a large repository cannot finish. The task returns to
Backlog saying the repository has no commits yet: let a running clone finish, or run
`git fetch origin` in it once, then launch again.

Bare clones are fetched into `refs/remotes/origin/*` explicitly, since `git clone --bare`
does not create that fetch mapping. The same rule keeps mirror fetch configuration from
rewriting local branches used by linked worktrees. Remote-default freshness checks remain
the same as for ordinary clones, and the verified branch is recorded as `origin/HEAD` for
local status and reset operations.

An explicit pinned base bypasses all of this: it is verified to be a real full commit ID in that
repository and used unchanged, with no fetch. A pin names one commit in one repository, so a
task's attached repositories still resolve their own remote defaults.

### Native pools

Native pooling is enabled by default. The daemon lazily creates exact-commit, detached Git
worktrees beneath `MISSION_HOME/worktree-pools`, keyed by Git's physical common directory rather
than by the checkout path used to reach it. Released slot directories remain in place so ignored
content in the [prepared layer](#lease-owned-slot-state) stays warm for the next lease. Slot
counts bound a pool, and **Settings > Storage** measures them and offers an idle-cache budget whose removals run
through the same previews and queue as this page (the `trimIdle` action). See
[Storage](storage.md#pool-caches). A repository-specific disable uses a
cold disposable Git worktree beneath `MISSION_HOME/worktrees` instead. The setting governs future
acquisitions only: a slot already leased when you turn it off stays with its task, untouched,
until that task returns it, and a task that was granted a slot just before the change keeps it.

A task lease can pass over a slot whose preparation fails and try other capacity. Quarantined
slots do not count toward the limit while waiting for recovery, rebuild or a task archive. A
positive refusal can fall back to a cold disposable worktree. An unknown mutation outcome never
authorizes a second acquisition for the same attempt.

The allocator serializes new Git worktree creation within each repository. Distinct slot
paths still share Git registration metadata, and a concurrent creation can see a registration
before its `commondir` file exists. Slot reservations remain short; resets and setup commands
do not hold this creation lock.

#### The starting branch

After the pool grants a slot, dispatch creates the task's branch in it, at the task's base commit:
`harness/<title>-<task id>`. If that name is taken by an earlier attempt, the branch gets a number,
such as `-2`. If Git refuses the branch, the task starts detached and the daemon logs the reason. A
workflow check's slot stays detached.

The agent can keep this branch, rename it, or create its own. Moving to its own branch before it opens
a pull request does not end the task. The task records the branch it started on, so anything that needs
the current branch reads the checkout. When the slot is returned, the branch is deleted only if it still
points at the base commit and no checkout uses it. A branch that holds commits is kept.

A slot never crosses a task boundary holding a branch. Reset detaches the checkout at the exact
requested commit before it hard-resets and cleans, and both state transitions that hand a slot on
- finalizing a lease and marking a returned slot available - independently prove path, repository,
exact HEAD, cleanliness and detached HEAD from Git before they complete. An attached slot, or one
whose detached state cannot be proved, is quarantined rather than leased. That makes acquisition
repair a warm slot left attached by an older build on its next use.

Detaching releases the checkout, never the name: the previous occupant's branch ref stays exactly
where it was. The pool deletes ignored lease output after reset and keeps the prepared layer.

Every slot carries a random lease ID and an exact task, check, or manual owner. Task and check
rows persist that ID before work starts. Cleanup reads the recorded provider and lease ID rather
than deciding again from current configuration, and refuses a stale lease or any slot whose
process occupancy cannot be proved empty. Startup reconciliation uses the same fail-closed rules.

An observation read gets one retry before it counts as unknown. The process and cwd listings
behind occupancy and an owner lookup that throws each try once more in the same pass, 2 seconds
later and with double the timeout. A listing too large to buffer is not retried, because asking
again cannot make it smaller. So do `git worktree list` and each Git read of a slot
inspection when they timed out or were killed; a Git that exited with its own error is answered
at once, because it would say the same again. A PID that an otherwise healthy cwd listing
omitted is first re-read on its own, one at a time and stopping at the first re-read that does
not answer, and only one that is still unresolved, and still alive with the same start time,
leaves occupancy unknown. A read that fails twice records both attempts, for example "git status
timed out after 15 s, and after 30 s on retry". A command killed at its timeout is named as a
timeout, and one killed by another signal names that signal, so neither reads as "exit 1".

Git registration and slot-inspection reads discard inherited repository selectors so each read
targets the named checkout. A successful HEAD read must contain a full 40-character commit ID; malformed
output is an unknown observation and receives the same bounded retry. If an available slot's
HEAD differs from the recorded commit, reconciliation inspects it again under the slot lock.
Only the same mismatching HEAD from the same checkout and repository on both reads establishes
a moved-HEAD state quarantine. Disagreeing or failed reads produce a recoverable observation
quarantine without changing the recorded commit. The quarantine diagnostic includes the recorded,
observed and, when available, confirmation SHAs.

**Quarantine** takes a slot out of rotation, and records why, as which kind of fact, and when.
The kind is a persisted, append-only category that controls ordinary automatic recovery:

- **observation**: an observer did not answer - the process listing, a Git read, the
  registration list, or a domain-ownership lookup. Nothing is known to be wrong with the slot,
  so Reconcile returns it to available once it proves the slot idle again - provided it holds
  no lease. Recovery never releases a lease, so an observation quarantine taken while the slot
  was leased (its owner lookup did not answer) stays until its owner returns it or an operator
  destroys it.
- **state**: a positively observed fact makes the slot unsafe to hand out - dirty or untracked
  work, an occupant, a wrong path or common directory, a moved HEAD, a missing or unsafe
  registration, a pool marker that is absent, malformed or names another pool, or lease
  identity that is stale or incomplete. A marker read that does not answer is none of these:
  it defers the pass and quarantines nothing.
- **transition**: an allocator or setup mutation failed or its outcome could not be proven - a
  reset, a creation, the setup command, a dependency-claim record, a lease commit, a return, a
  removal, or an intent startup found interrupted.

Reconciliation first re-proves an observation quarantine in place. Recovery requires safe
registration, matching repository identity, a clean tree at its recorded detached commit merged
into the observed remote default, no owner reference and no occupant. Other quarantines are
handled by [background rebuilds](#self-healing-slots). The quarantine timestamp records entry
into quarantine and clears when the slot leaves it.

Acquisition quarantines only for positively bad facts: dirty or untracked work, an occupant, a
wrong path or common directory, an unsafe registration, or lease identity an available slot must
not carry. It screens every available slot, and a probe that does not answer for one of them
makes only that slot ineligible for this acquire. When no observed idle slot remains, the acquire
defers rather than adding a slot beside the unobserved ones or falling back to a disposable
worktree. If the occupancy recheck taken just after a slot was reserved does not answer, the
reservation is undone and the slot is available again exactly as it was screened, with its
release history; a process that did enter it is still quarantined.

Quarantines recorded before categories existed were classified once, when the database was
upgraded: a quarantine whose recorded reason was one only an unanswered observer produced became
an observation, and every other one has no category. Neither
kind has a recorded time. A legacy observation that still holds a lease - most often "slot
occupancy became unknown before reset", whose reservation an older build never undid - is shown
as **Needs operator action**: Destroy it, since recovery never releases a lease.

If acquisition fails while a slot is still reserved, quarantine drops that exact never-granted
lease in the same version-checked write and preserves the failure reason. For older quarantines,
**Destroy** previews a stale lease when the domain lookup positively proves it is no longer
referenced, including a deleted task. It removes only the selected slot and does not reclaim
that task's other worktrees. After the final process scan, Execute rechecks durable ownership
and clears the stale identity with its prune intent in one synchronous database transaction.
Referenced leases still use their owner's cleanup; unknown ownership or
process occupancy blocks removal. Dirty and unlanded work still require acknowledgement.

`make session` is a loopback client for that daemon-owned inventory:

```sh
make session                                  # acquire, warm, and open your shell
make session ARGS="--label review -- claude" # label it and launch a command
make session ARGS="--return <lease-id>"       # return one exact durable lease
make session ARGS="--return-lease <lease-id>" # explicit spelling of the same action
```

Under the hood (`scripts/new-session.mjs`):

1. **Acquire** a manual lease from the running daemon's loopback API. When the pool has a
   [dependency claim](#dependency-claims), this waits for the claim, as described below.
2. **Warm** it (`scripts/worktree-setup.mjs`): install dependencies so the session starts fast.
3. **Hand it over** with `MISSION_WORKTREE` and `MISSION_WORKTREE_LEASE_ID` set, opening your
   `$SHELL` or the command after `--` in the tree.

**Waiting on a claim: 202, then poll.** A claim can run far longer than one HTTP request: up to
its `timeoutMinutes`, which may be 240. Node's `fetch` gives up after 300 seconds without
response headers, and a lease granted after its caller gave up would belong to nobody. So
`POST /api/worktrees/manual/acquire` has two answers. `make claude` goes through the same script
and gets the same handling.

- **The pool has no claim.** The route answers `201` with `{path, leaseId, baseSha}` straight
  away, as it always has, so a `make session` from an older checkout keeps working against a
  newer daemon.
- **The pool has a claim.** The route pins `HEAD` as before, answers `202` with
  `{requestId, baseSha}`, and runs the acquire in the background, claim included, under the same
  `manual:<key>` owner. `make session` polls `GET /api/worktrees/manual/requests/<requestId>`
  every 2 seconds. Each poll gets one of three states:
  - `claiming`, with `elapsedMs` and the running `step` (its number, the step count, the
    command and its own `elapsedMs`). `step` is null while the slot is still being chosen,
    reset or set up. The script prints the step and the elapsed time as it goes.
  - `granted`, with the `lease` and, when the claim failed, a `claimWarning` with the failing
    step and its output tail. A failed claim still hands the slot over, so the script prints
    the warning and opens the session anyway.
  - `failed`, with the `reason` the acquire was refused or could not be proven. The script
    prints it and exits without launching anything.

Pending requests live in daemon memory, never in the database:

- **A restart.** A poll after a restart answers `404`, and the script reports that the daemon
  restarted during the claim. Startup reconcile recovers the slot the claim was preparing (see
  "Crash and restart recovery" under [Dependency claims](#dependency-claims)). A grant made before the restart and never picked
  up is an ordinary manual lease, which **Settings > Worktrees** shows and can Return.
- **The pickup window.** A poll that reads `granted` picks the lease up. A grant nobody picks up
  within 10 minutes is returned by the daemon through the ordinary owner-authorized return, with
  its clean and occupancy checks, so a lease nobody received does not leak. A slot that is dirty
  or has a process in it stays leased, and Settings can return it. A poll that arrives after the
  window answers `failed`, never the returned slot.
- **Brief outages.** Each poll gets 5 seconds to answer, headers and body together, so a daemon
  that accepts a poll and never answers cannot hold the script. The script rides out a daemon
  that stops answering for up to a minute, counted from the first unanswered poll, so a restart
  reaches the `404` above instead of a connection error.

The lease stays durable after the shell exits. Return it explicitly with either command above,
using the lease ID printed by `make session` or exported as `MISSION_WORKTREE_LEASE_ID`. A slot path
is reusable and never authorizes a return. If the daemon is unavailable, `make session` tells you
to start it and exits without allocating a standalone worktree. **Settings > Worktrees** reads
and acts on the same durable lease. The command is useful from a shell; the panel adds the safety
preview and the surrounding pool, Git, process, and owner state.

Native capacity and enablement are configuration policy. The shipped policy is enabled with 16
slots per physical repository. A repository override affects its next acquisition, never an
active lease.

#### Orphaned slots

A slot is **orphaned** when Git no longer recognizes it. That is a narrow, positive finding: the
pool's identity and marker hold, the slot path is the pool's exact path, a `git worktree list`
that answered does not name it, and what is on disk proves it is no worktree. Either nothing is
there at all, or the directory has no `.git` link, or its `.git` file names an administrative
directory that does not exist. The path must also resolve to exactly itself, with no symbolic
link at the slot or in any parent component. Re-cloning the main checkout in place, or moving it aside and
cloning again, leaves every slot like this: each link now resolves into a repository that never
registered it. A slot whose link still resolves somewhere, a `.git` directory, a symbolic link,
or any read that fails is never orphaned, and whatever blocked it still does.

No Git proof can pass for an orphaned slot, so none is waited for:

- Settings marks it **not a Git worktree**, explains why, offers **Destroy** (and **Return**
  while its owner still references its lease, including a slot a failed Git read quarantined
  mid-lease), and never offers **Recover**. Reconcile does not promise to bring it back.
- An owner-authorized release (a task's cleanup, a check's recovery, or a manual return) cannot
  reset it. It hands the exact lease back without touching the files and leaves the slot in a
  **state** quarantine for the operator, so the owner is never pinned to a slot that can never be
  returned.
- **Destroy** replaces the cleanliness and default-branch blockers with one acknowledgement:
  any uncommitted or unpushed work in the slot cannot be checked and will be deleted. Execute
  releases the owner through its usual cleanup, rechecks every fact under the slot lock, and
  deletes the exact slot directory itself, because `git worktree remove` cannot remove what Git
  does not know. A slot with nothing left on disk needs no acknowledgement; only its row goes.
  Process occupancy still blocks, and is checked again immediately before the delete. The
  acknowledgement covers only the slots that were unregistered when the preview was shown: a
  slot that loses its registration afterwards is refused and needs a fresh preview. A sibling
  slot reached through its task's cleanup is released, never deleted, and the preview says so.
  The pool-wide **Destroy fixed pool set** uses the same path for every orphaned slot in it.

Copy anything worth keeping out of an orphaned slot before destroying it: Git can no longer show
what in it was never committed or pushed.

#### How the daemon deletes a tree

Every recursive delete of an operator tree the daemon makes - an orphaned slot's Destroy, an
orphaned task checkout's reclaim, leftover seed staging from an older build, and archive staging
and deletion graves - goes through one helper, `removeTree` in `src/server/util/remove-tree.ts`. It
runs the platform's `/bin/rm -rf` as a child process rather than Node's `fs.rm`. The daemon runs
inside Electron, whose `fs` reads `.asar` files as virtual archives, and a checkout with
dependencies installed holds Electron's own
`node_modules/electron/dist/Electron.app/Contents/Resources/default_app.asar`. `fs.rm` there
neither deletes that file nor fails: it hangs, or reports `ENOTEMPTY` for every directory above
it. Turning Electron's `process.noAsar` off for the delete is not an option, because the flag is
process-global and every other file read in the daemon would see it while the delete ran.

Each delete has a deadline of five minutes, after which its process group is killed. An `rm`
that exits with an error, or exits cleanly while the path is still there, is retried twice, as
the `fs.rm` it replaced was, with a pause of 100 ms and then 200 ms; every attempt and pause
counts against the same deadline, and a Stop or the deadline ends the delete without a retry.
A delete that cannot finish, by its deadline or for any other reason, is a bounded, reported failure and
never a hang. The path is then checked again: an orphaned slot whose delete failed stays in a
**transition** quarantine, with the delete's own reason (for example `rm -rf exited with code 1`
and what `rm` printed), and Destroy can be retried. A failed reclaim renames the checkout back
to its slot, as described in [Orphaned task checkouts](#orphaned-task-checkouts). Registered
slots and check trees are removed by `git worktree remove`, which runs as its own process and
was never affected. Lint enforces the helper in `src/server/worktrees/` and `src/server/archives/`
(`repository/tree-removal`).

### Dependency claims

A warm slot keeps whatever its last occupant installed, which is not necessarily what the next
commit needs. A pool's **claim** closes that gap. It is an ordered list of dependency steps that
runs inside every task lease, every check lease and every manual lease, after the reset or add
and after the setup command on a new slot, and before the final proof. A dispatched task's slot,
a check's, and a `make session` slot therefore have dependencies for the commit they were leased
at. A check that falls back to a throwaway Git worktree runs the same claim there (see
[Check leases](#check-leases)). A manual lease waits on its claim through the 202-and-poll
described under [Native pools](#native-pools).

The claim is per pool, with no global default. It is stored beside `setupArgv` in that
repository's `worktrees` entry, so settings backups capture it, and it is set through
`PUT /api/worktrees/config`:

```json
{
  "repositories": {
    "/Users/me/code/web/.git": {
      "claim": {
        "steps": [
          { "argv": ["yarn", "install", "--immutable", "--mode=skip-build"], "env": ["ARTIFACTORY_AUTH_TOKEN"] },
          { "argv": ["yarn", "rebuild"], "env": [] }
        ],
        "timeoutMinutes": 10,
        "fingerprintPaths": ["yarn.lock", ".yarnrc.yml", "package.json", "apps/*/package.json", ".yarn/releases/**"]
      }
    }
  }
}
```

- `steps` holds 1 to 16 argvs, never a shell, each bounded like `setupArgv`. `env` lists up to 32
  variable **names**; Mission Control never stores a value. `PATH` and names starting with
  `MISSION_`, `FLEET_` or `HARNESS_` are refused, because those are the daemon's own.
- `timeoutMinutes` covers the whole claim, every step together, including the time spent
  building each step's environment and resolving its executable (either may wait on a
  login-shell read). A step only starts with time left, and gets only that remainder. It
  defaults to 10 and may be at most 240.
- `fingerprintPaths` holds up to 64 repository-relative globs. They are matched with Node's
  `path.matchesGlob`, so a wildcard does not match a segment that starts with a dot, and a
  dotfile directory is named literally (`.yarn/releases/**`). A glob that cannot be a
  repository-relative path is refused: a leading `/`, a `.` or `..` segment, an empty segment,
  or a backslash.
- A claim from an older build may still carry `seed`, the dependency seeding that was removed.
  It is accepted and dropped when the claim is read, so a stored claim or a settings backup that
  names one still loads.
- A patch's `claim` replaces the whole claim, and `"claim": null` removes it.

**Fingerprints.** Before a claim runs, Mission Control hashes three inputs:

- the Git object ids of every path at the leased commit that matches `fingerprintPaths`, read
  with `git ls-tree` from objects rather than from the checkout;
- every step's argv;
- every step's variable names.

The hash is recorded on the slot only after every step succeeds. When the next claimed lease
computes the same hash, the steps are skipped, so a slot that already matches costs nothing. Any
change to a matching file, an argv or a name runs the steps again. An empty `fingerprintPaths`
means the claim runs on every lease.

**The environment.** Each step gets the same scrubbed base a check command gets (see "A trimmed
environment" under [Running a check command](#running-a-check-command)), plus only the variables
its own `env` names:

- A named value comes from the daemon's environment, or else from the operator's login shell.
  The locator's login-shell read, the same one that reads `PATH`, captures the named variables
  alongside it. A value that is empty everywhere is missing, and so is one that carries the
  daemon's own token.
- A credential reaches only the step that names it and the setup command, which receives every
  name the claim lists, as described below. Another step and a check never receive it.
- Stdin is closed, so a step that stops to ask a question fails at once.

**The setup command's environment changed too.** Setup runs when a slot is created, and again
when its [prepared layer](#lease-owned-slot-state) needs to be rebuilt,
for every lease kind, with its 120-second limit. It now runs on the same scrubbed base, plus the
union of every name the pool's claim lists. A setup command that relied on a credential-shaped
variable from the daemon's environment, such as `NPM_TOKEN`, no longer receives it. List the name
on a claim step to give it back. A failed setup's reason has every value it received replaced with
`[NAME redacted]` before it is stored as the slot's quarantine reason and reported by the
inventory, as a claim step's tail is.

**Output, timeout and failure.**

- Each step's stdout and stderr stream into one 4,000-byte tail, the same bound checks use.
  Output size never fails a claim.
- A step may print the variables it was given. Before a failure is stored, reported by the
  worktree inventory or written into the agent's note, every value the step received is replaced in its tail and
  reason with `[NAME redacted]`. The tail keeps only the end of the output, so a tail that
  starts partway through a value has that leading piece redacted too, when it is at least four
  characters long. Every match is found in the original output before anything is replaced, so
  values that overlap or contain one another are all removed, and overlapping matches become one
  marker naming each variable, such as `[A_TOKEN, B_TOKEN redacted]`. A value the step transformed before printing, for example by encoding it,
  is not recognized.
- The slot row records a failure as a versioned JSON record: the step, the step count, the
  command (cut to 512 bytes), the reason, the tail and how many bytes the tail dropped.
  The worktree inventory reports those fields directly. A failure an earlier build stored as
  plain text reports only its first line, the command and the reason. Its output is never sent
  to the browser, because it was stored before redaction existed and may hold a value that
  cannot be recognized now, for example one since rotated. The inventory marks the output as
  withheld, and the slot's next claim replaces the record.
- A timeout sends SIGTERM to the step's process group, then SIGKILL after five seconds, and
  counts as a failed claim.
- A failure is a non-zero exit, a timeout, or a step that cannot start. The remaining steps do
  not run. The slot is **handed over with a warning and never quarantined for the exit code**.
  The slot's fingerprint stays cleared, so the next lease runs the claim again.
- The agent's launch prompt then opens with a "Dependency install warning" note. It names the
  failing step, its command cut to 512 bytes, and its output tail, so the agent can install or
  repair dependencies itself, and can tell a dependency failure from one its own change caused.
- Claim steps must not rewrite tracked files. A claim that leaves a tracked file modified, an
  untracked file Git does not ignore, or a branch attached fails the final proof, and the slot
  is quarantined as any other unproven materialization is. `yarn install --immutable` is one way
  to honor that.

**Crash and restart recovery.** Before anything touches the tree, one durable write records the
slot's `deps_state` as `claiming` and clears its fingerprint. Success then records `current` with
the new fingerprint, and failure records `failed` with the failing step and its tail. A daemon
that dies anywhere after that write leaves no fingerprint for a later lease to trust. Startup
finds the slot still `provisioning` and quarantines it as an interrupted provisioning intent,
exactly as it does after a restart during setup, and marks its `deps_state` as `interrupted`.
That marking happens on every reconciliation path, including one that quarantines the whole pool
because its identity or marker cannot be proven. If that slot ever returns to the pool, its next
claim runs every step.

An older build could also leave state behind from the dependency seeding that was removed, and
startup clears it:

- A slot whose `deps_state` is `seeding` is marked `interrupted`, like one found `claiming`.
- A seed source that a crash left leased to a `warm` owner is returned through the ordinary
  return path: the occupancy check, the reset to origin's default, and the clean, detached proof.
  It becomes available with its fingerprint intact. A source the return cannot prove, for
  example one a process is still inside, is quarantined.
- Seed staging under `<pool directory>/.seed-staging/` is removed by every reconciliation, first,
  before any check that can fail the whole pool. It is removed only when the pool's directory
  lies inside the daemon's pools directory and the staging root is a real directory there, never
  a symlink.

A claim step's process group that outlived the daemon still has its working directory inside
the slot. The occupancy check therefore sees it, and the slot is never handed out while it runs.

**Maintenance and shutdown.** The manager keeps an in-memory registry of the claims running
right now. Periodic maintenance skips a slot whose claim is running instead of waiting for it,
because a claim may run for hours. The pool's reconciliation record names the skipped slot, and
the next pass retries it. Shutdown kills every running claim's process group before anything
else stops, and grants no claimed lease from then on. The slot is left `provisioning` with
`deps_state = claiming`, and the next startup recovers it as above.

**Stop and task cancel.** A running claim can be stopped from the task card of the dispatch
waiting on it, which sends `POST /api/worktrees/:slotId/claim/stop` with the running claim's own
id, so a Stop can never land on a later claim in the same slot. The
manager finds the claim through its claim registry, sends SIGTERM to the step's process group
(SIGKILL after five seconds), and fails the claim with the reason "was stopped". The slot is
handed over as for any failed claim: the lease is granted with the warning, `deps_state`
becomes `failed`, and the next claim reruns the steps in place. The dispatch then continues and
launches its agent with the warning note. A route answer of 404 means that claim had already
finished. A manual lease's claim has no task card; the same route stops it, and `make session`
then receives the grant with the warning.

Cancelling a task whose dispatch is waiting on a claim stops that claim too, once the task is
recorded as cancelled. A cancel that finished while the dispatch was still on its way to the
acquisition stops the claim as it registers, before its first step. The stopped claim hands its slot over at once, the dispatch finds the
task settled, and it tears the tree down exactly as it does for any cancel it notices. A task
with attached repositories provisions them one at a time, and stops provisioning further
repositories once the task is no longer dispatching, so no later repository's claim starts in
place of the stopped one. A Stop, a cancel or the claim's timeout records `failed`, like any
failed claim, and the next claim reruns the steps in place. The lease is granted with the
warning only when the tree still passes the final proof. A tree the stopped step left with a
tracked file modified is quarantined and no lease is granted.

**What the task shows.** While a dispatch waits on a claim step, its placeholder in the Board's
and the Console rail's Working group says **Installing dependencies**, with the step, the
elapsed time and **Stop**, in place of "Provisioning its worktree". It is the task's
`provisioning` field, a projection of the claim registry that the daemon derives on every
`task_upsert` and re-sends as the claim starts a step or ends. It is never stored, so a restart
drops it with the claim. A dispatching task stays `dispatching` while it claims, so Foreman keeps
counting it against its session limit. After the lease, each failed claim is recorded on the task
as `claimWarnings` (the `tasks.claim_warnings` column, cleared by the next dispatch), and the
session's task band shows it as **Dependency install failed in `<repository>`**, with the step,
its reason, the command and the output tail.

**What the inventory reports.** `GET /api/worktrees` reports each pool's claim and, for each
claim variable name, only whether a step would receive a value and from where: the daemon's
environment, or the login shell. This is the same rule a step's environment uses, so the two
cannot disagree, and the value itself never leaves the daemon.

Each slot of a pool with a claim reports one dependency state:

| State | Meaning |
|---|---|
| never installed | No claim has run in this slot. Its next task or check lease runs every step. |
| current | The last claim succeeded, and its fingerprint matches the claim's fingerprint at the fetched default branch. Also shown when no default can be read, or when the claim lists no fingerprint paths, since neither is evidence of staleness. |
| stale | The last claim succeeded, but the fetched default branch's fingerprint differs from the slot's. The next lease runs the claim again. |
| installing | A claim is running in the slot right now, with its claim id, its step, its command and its start time. |
| failed | The last claim failed, timed out or was stopped, with the failing step, its reason, its command and the output tail, claim variable values redacted. |
| interrupted | A restart cut off the slot's last claim. Its next claim runs every step. |

It also names the commit the slot's fingerprint was taken at. **Stale is judged against the
last fetched `origin/<default>` ref**, the same cached ref the slot's "Default" relation uses.
Building the inventory never fetches. The default branch's fingerprint is read once per default
commit and claim with `git ls-tree` in the main checkout, and reused until either changes. A claim
publishes the ordinary `worktrees_changed` revision bump as it starts, as each step starts, and as
it settles, so a dashboard reading the inventory follows the claim as it runs.

### Settings > Worktrees

Open **Settings > Worktrees** to configure and inspect the allocator. The tunable settings come
first, then the ledger that answers one question - do I have room, and what is holding the rest? -
in this order:

- **Defaults** controls the default enablement and maximum, and affects future acquisitions only.
  **Task worktree retention** and, with managed session completion on, **Recovery diffs** follow it.
  These are the settings a person tunes, so they lead the page and never sit below the pool ledger.
  Each bar in Pools below is drawn against its own pool's *effective* maximum, which is **Default maximum
  slots** for every repository that has not set an override - so changing the default visibly
  reflows those bars, and leaves an overridden pool's bar where its own maximum puts it. Lowering
  a maximum below the pool's current count marks the difference **over the maximum** and offers a
  right-size preview; saving policy never deletes a slot.
- **Pools** follows the settings. Each repository gets one full-width capacity bar whose *track width is that
  pool's configured maximum*, so free capacity, leased slots, quarantine, and overflow read in one
  glance. The bar's segments are leased, available, and quarantined, and the hatched remainder is
  room to grow. Because the track is the maximum and not the occupancy, one slot is the same
  fraction of every bar sharing a maximum, and a bar cannot grow past its own ceiling. Over
  capacity is therefore not a fourth segment and not a wider bar: a pool past its maximum fills
  the track and spills, marked by an amber hatched cap at the track's end and counted in words
  beside it. The tradeoff, taken deliberately: when the slots that fit already consume the
  ceiling, a small trailing state has no width left to draw, so the legend - not the fill - is
  where every count is guaranteed to appear.

  Nothing on the bar is carried by colour, or by the absence of it: the legend beneath
  it names all four lifecycle counts as text in every state - **zeroes included**, because a state
  the track has no width to draw is still one you came here to ask about - the bar itself is an
  image with a composed label naming those same four counts and the maximum, and over capacity is
  spelled **over the maximum** in words. An over-capacity pool offers its right-size preview on
  that row.

  Opening a pool's disclosure shows its effective override, an optional setup argv, the maintenance
  actions, and the bounded slot detail. The argv is operator-authored, stored as separate arguments,
  and runs when Mission Control creates a new slot or prepares a replacement layer. It runs on the scrubbed environment described under
  [Dependency claims](#dependency-claims). Each slot carries its exact manager path, observed HEAD,
  relationship to the remote default, cleanliness, process count, disk estimate, and owner.
  A quarantined slot also shows its quarantine reason, how long ago it entered quarantine (hover
  for the exact time, or "Quarantine time not recorded" for one quarantined before the time was
  kept), and either **Reconcile returns it once re-proven** for an observation quarantine that
  holds no lease or the outcome described under [background rebuilds](#self-healing-slots).
  Slots with protected work or another removal blocker show **Needs operator action**. The time
  is the moment of the transition, so a slot
  observed many times since still shows when it was quarantined. An
  [orphaned slot](#orphaned-slots) is marked **not a Git worktree** and never offers **Recover**.
  It offers **Destroy**, and also **Return** while it holds a lease its owner still
  references, whether leased or quarantined. Return releases the lease and keeps the slot
  quarantined with its files.
  **Copy path** stays in the browser.
  **Open terminal** asks the daemon's registered terminal launcher to open a login shell in the
  manager-known path.

  The group states loading, empty, and unavailable separately, and never renders a heading over
  nothing. An inventory that could not be observed says so and offers Refresh; it is never drawn as
  zero pools.
- **Leftover checkouts** follows Pools while its flag is on, as it is by default. It lists what
  no task, check or slot owns. You can preview and remove folders, dead registrations and empty
  pool folders here. The list shows checkouts Git still registers, but only Git can remove them.
  See [Leftover checkouts](#leftover-checkouts).
- **Automatic cleanup** follows the retention settings while the default-on `automatic-worktree-cleanup`
  flag is on (turn it off under **Settings > Feature flags > Advanced**). It shows
  the sweep's mode and holding period, what the last sweep reclaimed and skipped, and the holding
  area. Once its checks pass, [automatic worktree cleanup](#automatic-worktree-cleanup)
  handles the same folders, registrations and empty pool folders. It can also move an unowned
  registered checkout into the holding area with `git worktree move`.

All mutations begin with a server preview. The dialog lists the fixed paths, owners, disk estimate,
risks, blockers, and consequences. The disk estimate has a short budget: a warm slot with its
dependency install can take seconds to measure, so a preview measures at most four paths at a
time within one budget for the whole set, and any path it could not measure in time reads
"size unknown" instead of holding the dialog. Dirty or unlanded exact targets require an explicit
acknowledgement.

**Execute runs in the background.** The daemon answers as soon as it has consumed the
short-lived token and checked that it is still allowed and that the acknowledgements are exactly
the ones the preview asked for. The dialog then closes, and the rest of the work goes into one
ordered queue: it observes the lease, task or check owner, processes, Git state, and slot version
again, then mutates. You can keep previewing and executing while earlier cleanups finish. Queued
and running cleanups are listed above the pools, and each affected slot shows the pending action
and offers no second one. A preview that names a slot which already has a cleanup queued is
blocked for that slot, and Safe prune leaves such a slot to its own cleanup, so no dialog offers
an Execute that could only be refused. At most 64 operations may be listed at once, counting queued and running
cleanups and failure reports you have not dismissed. Beyond that, Execute says so and leaves the
preview open, so it can be executed again once there is room. A failure report is never removed
to make room: it leaves only through **Dismiss** or an accepted retry.

A changed target fact or affected set refuses with a stale preview message. Because the recheck
runs after Execute has answered, that refusal appears in the same list above the pools, with
**Preview again** to build a new preview of the same request from current state, and **Dismiss**.
A report stays listed until you dismiss it or its **Preview again** is executed; cancelling that
retry keeps it. A stale refusal changes nothing on disk. A failure partway through a set of removals is reported
as **partly done**: it lists each worktree already removed, says how many were left in place, and
its **Preview again** asks only for the ones it left. A destroy is always retried as the fixed
set of slots it was accepted with, minus those already removed, so a pool destroy's retry never
picks up a slot that joined the pool after the failure. Process churn in unrelated slots and inventory reconciliation
timestamps do not invalidate an unchanged target. Unknown process occupancy is never
acknowledgeable.

The operations have deliberately narrow meanings:

- **Return** hands an active lease back through its owner. Task Return uses the ordinary task
  cleanup, including multi-repository accounting and required archive or snapshot capture. Its
  preview therefore lists every native, legacy, or disposable Git path that task cleanup will
  touch, even when Return began from one slot. Check Return uses the recorded check provider and
  process-group recovery. Manual Return uses the exact durable lease. A successful native Return
  resets to the freshly fetched remote default - the branch the remote advertises now, proved the
  same way dispatch proves it - leaves the slot detached and clean, and keeps the warm slot.
- **Return after an interrupted pre-upgrade sweep.** A slot can still say **returning** after an
  upgrade. Save any local or ignored output you want to keep outside the slot, and remove it from
  the checkout before retrying. Keep the checkout detached at the recorded return commit. In
  Settings > Worktrees, preview and execute **Return** for that slot. Once Mission Control verifies
  the exact lease and that there is no cleanup left to perform, it settles the lease in place.
  The obsolete cleanup list is never replayed. The next lease prepares a fresh layer around the
  saved preservation paths.
- **Prune** removes only the clean, merged, process-free, unreferenced available slots enumerated in
  its preview. Right-size is the same safety rule restricted to capacity above the configured
  maximum.
- **Reconcile** re-observes durable state, Git registration, ownership, and processes. It repairs
  only states whose result is positively proven. An unknown process scan, an unreadable Git
  registration list, or a pool marker whose read did not answer (an I/O error or a denied open)
  leaves slot states and lease versions intact and records a pool diagnostic; it authorizes no
  recovery or return, and acquisition, return and removal each refuse a pool whose marker they
  cannot verify. A marker that is positively absent, malformed, or names another pool is a
  **state** fact instead, and quarantines every slot in the pool. Acquisition also defers without fallback when idle-slot
  occupancy cannot be observed. Only an **observation** quarantine is automatically recoverable. Such a slot
  returns to available only when its pool identity, marker, exact path, safe Git registration,
  common directory, cleanliness, detached HEAD at exactly the commit the allocator last recorded
  for it, merge into the observed remote default, and empty process occupancy are proven again.
  It must carry no active lease identity, and any last-released lease must be complete and no
  longer referenced by its owner. The recovery is one compare-and-swap on the slot version that
  itself refuses any other category, an active lease, or a moved HEAD. Startup and maintenance
  use the same recovery. Recovery clears the old quarantine diagnostic and its time without
  resetting or deleting files, preserves release history, and leaves active, dirty, moved,
  attached, unmerged, missing, or unverifiable slots protected. A **state** or **transition**
  quarantine, and an uncategorized legacy one, may qualify for a [background rebuild](#self-healing-slots).
  For a held slot, operators can preview **Recover** when unleased or **Return** through its owner.
  After **Reconcile**, use **Preview safe prune** to review recovered slots;
  removal still checks safety again at execution. A new blocker appears in the pool's
  reconciliation diagnostic while the slot retains its original quarantine reason, category and
  time until recovery succeeds.
- **Recover** is offered on a quarantined slot with no active lease identity. Its preview shows
  the original reason, category and time and every recovery check, naming any failed or
  unavailable check. No acknowledgement overrides a failure. Execute uses the background queue,
  rejects stale previews, and repeats the same safety proof as automatic recovery before a
  version compare-and-swap. The operator may recover any category, including legacy quarantines.
  Success clears the diagnostic, preserves release history and warm dependencies without changing
  files, and logs `quarantine_recovered` with the operator authorization. Automatic recovery
  remains limited to observation quarantines. Recover shares the 64-operation queue limit.
- **Destroy** removes one exact manager-owned slot, the fixed slot set enumerated for one pool, or
  a bulk selection. Each destroyable slot has a checkbox, and a pool's **Select all slots** adds
  every destroyable slot in it; the selection may span pools. **Destroy selected** previews exactly
  the ticked slots as one fixed set, so one Execute queues the whole cleanup. The selection is
  exactly what you ticked and is never narrowed for you: a selected slot that has since
  disappeared stays in it, the selection bar counts it as no longer available, and the preview
  names it and is blocked until you clear or change the selection - even when every selected
  slot is gone. One selection holds at most 128 slots, the most one bulk request may name:
  **Select all slots** fills the remaining room and says how many did not fit, and an unticked
  slot cannot be added while the selection is full.
  Destroy may discard dirty or unlanded work only after those risks are acknowledged. It has no target
  meaning every pool and cannot override unknown identity, ownership, registration, or process
  state.
- **Return legacy lease** delegates to the task or check owner and then the conditional Treehouse
  adapter. Settings no longer lists historical rows. There is no force action for unverifiable or
  foreign resources.

Native slot cleanliness allows a narrow set of untracked ai-conductor scratch files at the
checkout root: `.pipeline/.memory-count-at-start`, `conduct-state.json`, `engineer-run.json`,
`HALT`, `HALT.class`, `DONE`, `events.jsonl`, and `.pipeline/gates/<step>.json` (all files are
under `.pipeline/`). Inspection leaves them in place. Safe removal cleans only those files,
then asks Git to remove the worktree without force. Tracked changes, symlinks, and unknown
untracked paths, including other files under `.pipeline/`, still block safe pruning. The
merge, process, lease, and owner checks apply as usual.

Inventory is an observation, not a second owner database. Open dashboards receive only a
content-free change signal and fetch the bounded view again. They do not receive raw process
commands, Git diffs, environment values, or unbounded errors.

#### Simpler Worktrees settings

With **Simpler Worktrees settings** (`worktrees-split-view`, on by default under **Settings >
Feature flags > Advanced**), the same page is split into three tabs. The daemon does exactly what
the rest of this section says either way: the previews, acknowledgements, background queue and
policies are shared, and turning the flag off brings the layout above back.

- **Repositories** lists every repository on the left with a search box and three filters: **All**,
  **Can clean up** and **Needs attention**. Repositories that need a decision come first, including
  any holding a worktree the last automatic cleanup left for you. Search
  matches each typed word against the name or path. Down Arrow moves from the box into the list, and
  Enter opens a repository. The chosen repository opens on the right with its counts, its worktrees
  and its own **Repository settings**. A row says what a worktree holds in words. Its folder, commit
  and process details open from its number. Ticked worktrees stay ticked as you move between
  repositories, and one bar deletes them together.
- **Cleanup** shows what automatic cleanup last did, what it left alone and why, leftover folders and
  folders that can still be restored. While `worktree-evidence-cleanup` is on, it also lists the
  [ignored files kept from removed worktrees](#when-kept-ignored-files-expire). Its tab counts what
  needs you.
- **Settings** holds the defaults for every repository, how long finished work is kept and the
  automatic cleanup mode.

A setting found with **Command+K**, **Storage**'s link to leftovers and the Inbox's Worktrees link
each open the tab that holds their target.

The labels name the result instead of the mechanism:

| Label | Operation described below |
|---|---|
| **Stop task and free**, **Stop check and free**, **Release**, **Free** | Return, named for what holds the worktree |
| **Delete**, **Delete all N worktrees** | Destroy, for one worktree, a selection or every worktree of a repository |
| **Delete N unused** | Safe prune |
| **Delete N to get under it** | Right-size prune |
| **Recheck status** | Reconcile |
| **Check and reuse** | Recover |
| **Reinstall dependencies** | Rebuild layer |
| **Preview only** | The Dry run cleanup mode |

The confirmation says what is deleted, what is kept and which tasks stop, using the exact set the
server previewed. The server's own statements stay under **Technical details**.

`test/worktrees-split-view.test.ts` and `e2e/specs/worktrees-split-view.spec.ts` cover it.

### Leftover checkouts

Deleting a task, re-cloning a main checkout or stopping a check before it records its lease can
leave files on disk without an owner. **Leftover checkouts** (`leftover-checkouts`) is on by
default. In **Settings > Worktrees**, listing these files removes nothing. Manual removal requires
Preview followed by Execute. Turn the list off under **Settings > Feature flags > Advanced**.
[Automatic worktree cleanup](#automatic-worktree-cleanup) has its own switch.
`GET /api/worktrees` then carries a bounded `leftovers` view, also served alone at
`GET /api/worktrees/leftovers`. While the flag is off the field is omitted and that route answers
404.

What is listed, all of it read without Git:

- **Folders** directly under `worktrees/` and `check-worktrees/` (the first 512 of each) that no
  task checkout, slot, check lease, managed session checkout or open managed return names. A
  check lease names its path in every state but `returned`, whose tree was confirmed back. Owned
  folders are only counted: their owner removes them. A folder a process is in, such as a shell
  left open there, is not listed at all until the process exits, and while the process table
  cannot be read every folder is listed as not removable, so the list never offers a folder in
  use. Each folder is one of:
  - **empty folder**: nothing in it but empty folders, such as an empty `observability/`.
  - **not a Git checkout**: no `.git` at all, but files. A check residue is usually this.
  - **orphaned checkout**: its `.git` file names an administrative directory that no longer
    exists, inside a repository Mission Control knows about. Re-cloning the main checkout leaves
    every disposable checkout like this.
  - **unknown repository**: orphaned the same way, but its link points into a repository Mission
    Control does not know about, such as a renamed old clone. Listed, never cleaned here.
  - **still registered** or **unreadable**: Git still lists it, it holds a repository of its own,
    or a read did not settle. Listed, never cleaned here. A folder whose `.git` link is gone but
    that a known repository still registers as a worktree is still registered too: remove it
    with `git worktree remove` in that repository.

  When `worktrees/` or `check-worktrees/` itself cannot be read, or holds more folders than are
  listed, the group says so and never reports nothing left over, because some folders in it are
  not listed.

  A folder whose modification time is less than ten minutes old is not offered yet, because a
  checkout being created looks the same for a moment. Sizes come from a background `du`, one
  folder at a time, and read "size not measured yet" until it finishes.
- **Dead registrations**: entries under `<git dir>/worktrees/` of a known repository whose `gitdir`
  file names a checkout that no longer exists, grouped by repository. A locked entry, which is
  what `git worktree add` holds while it creates one, is skipped, as Git's own prune skips it. One
  whose checkout a slot or task still names is listed and not offered: Destroy the slot instead.
- **Empty slot folders**: `<pool>/<n>/` directories with nothing in them that no slot row and no
  Git worktree registration of the pool's repository names. They appear in their pool's disclosure, beside **Destroy fixed pool set**, as
  **Remove N empty folders**.

Known repositories are the main checkouts of native pools and the repositories any task row
names. Nothing outside them is scanned or changed.

Each action uses the [Settings > Worktrees](#settings--worktrees) contract: a server preview that
lists the fixed paths, sizes, risks and blockers, then Execute on the background cleanup queue,
which builds the preview again and refuses it as stale if any safety-relevant fact it showed
changed: the paths, their owners, process occupancy, Git state, the local files to archive, the
risks or the blockers. The sizes are informational. They are measured once for the preview, are
not part of that comparison, and are not measured again at execution, so a folder that grew or
shrank since is not refused for that alone. A blocked preview cannot be executed and no
acknowledgement overrides a blocker.

- **Preview removal** (one folder) and **Preview removing all N** (every removable folder listed,
  as one fixed set) build a `removeLeftovers` preview. One preview holds at most 128 folders, so
  with more listed the button reads **Preview removing 128 of N** and previews the first 128. It is blocked for a folder that is now
  owned, no longer listed, queued already, occupied by a process or with unknown occupancy, or
  whose content cannot be read completely. A link, a special file or a nested repository among
  the files it would keep also blocks, as does a folder holding a bare repository (`HEAD`,
  `objects` and `refs` side by side), more files than one archive can keep (512 files or
  512 MiB), or one file over 64 MiB. The walk stops at the first limit it passes, before reading
  every file in full. Copy what you need and remove such a folder by hand.

  Files no commit holds are never deleted silently. For an orphaned checkout they are every file
  whose content differs from its repository's current `HEAD`, found the way an
  [orphaned task checkout](#orphaned-task-checkouts) is compared and with the same ignored-file
  rule; because the task row and its base commit are gone, this can include files the task never
  changed, and over-archiving is the safe side. For a folder with no Git link they are every
  regular file outside folders named `node_modules`, `dist`, `.build`, `test-results`, `.evidence`,
  `.pipeline` or starting with `.tmp`, which are dropped after a walk proves no repository is
  nested in them. A preview with such files requires the **local-files** acknowledgement. At
  execution the files are published as a [`checkout` archive](archives.md) (source
  `leftover-checkout`), and the bundle verified, from the folder where it stands. The folder is
  then renamed within its parent to a private name, its identity and content checked again, and
  it is deleted while the archive is held present and re-verified, so an archive deleted from the
  library meanwhile refuses the delete. Owners are read again after the archive is published,
  after the rename and right before the delete, so a task, check or managed session that starts
  naming the path meanwhile refuses it. Right before the delete its Git state and content are read
  a last time too: an orphan's `.git` must still name its repository's missing administrative
  folder, a folder with no Git link must still have none, the repository must not register a
  worktree at the path again, and the files must be the ones archived. Any refusal renames it
  back.
- **Preview prune** builds a `pruneRegistrations` preview of one repository's dead entries, at
  most 128 of them (**Preview prune of 128 of N** past that), and each entry's own **Prune**
  previews that entry alone. It is
  blocked for an entry whose administrative folder a process is in or whose occupancy is unknown.
  Execute reads each entry again - still unlocked, still naming the same missing checkout, with no
  process in its administrative folder - and removes
  only that administrative directory, the way `git worktree prune` drops a stale entry, but never
  any entry the preview did not show. Branches and commits are not touched.
- **Remove N empty folders** builds a `removeEmptyOrdinals` preview for one pool. It is blocked
  for a folder a process is in or whose occupancy is unknown. Execute reads each folder again
  right before it acts: it must still be a plain directory, no Git worktree registration of the
  pool's repository may name it or anything inside it (as one does while `git worktree add` is
  creating a checkout there), no process may be in it, and no slot row may name its ordinal. It is
  then removed with `rmdir`, which removes only an empty directory, so a folder that gained
  anything is refused too.

Turning the flag off hides the group, the pool control and Storage's link, and refuses new
previews and the execution of previews already accepted. It deletes nothing and leaves every
folder as it is.

### Automatic worktree cleanup

**Automatic worktree cleanup** (`automatic-worktree-cleanup`) is on by default (turn it off under
**Settings > Feature flags > Advanced**) and cleans up checkouts continually as tasks ship, without
opening Leftover checkouts. It
is one sweep over four classes of checkout, and each class is acted on by the code that already
owns it. The sweep is never a second remover.

| Class | What it is | Who acts, and how |
| --- | --- | --- |
| Finished task checkouts | A done, failed or cancelled task's checkout past its [retention window](#task-worktree-retention) | Task worktree retention, through the task's provider. A disposable checkout is moved into the holding area (below) with `git worktree move` instead of `git worktree remove`; its branch is kept. A pool slot is reset to the remote default and stays in its pool, but only once it is clean and published: one with local work or a local-only commit is held at its deadline and reported (see [after the window](#pool-slots-of-finished-tasks)) |
| Pool slot leases | A pool slot whose task ended, or whose running task's session is provably gone | Task worktree retention's [early return](#pool-slots-of-finished-tasks), which needs no window once the slot is proved clean and published. A running task whose session is provably gone is first settled through the same departure path session removal uses. A slot whose task was deleted is reported |
| Check worktrees | Folders under `check-worktrees/`, checkouts there that Git still registers, and dead registrations of checkouts there that a finished check left behind | [Leftover checkouts](#leftover-checkouts), automatically; a registered checkout through its own proofs (below) |
| Leftover folders and registrations | Folders under `worktrees/`, registered checkouts there, dead registrations elsewhere, and empty `<pool>/<n>/` folders nothing references | Leftover checkouts, automatically; a registered checkout through its own proofs |

**When it runs.** The sweep has no timer of its own. It runs after every
[task worktree retention](#task-worktree-retention) pass: every six hours, and in a targeted pass
a few seconds after a task finishes (done, failed or cancelled), its session leaves, a workflow
run changes or the worktree inventory changes. A task ending within a minute of the last sweep is deferred to the end of
that minute, once for the whole burst, and never dropped. A return retention just made is
counted at once. **Run now** in Settings runs
one at once. The sweep's own summary never schedules another: its `worktrees_changed` frame
carries `source: "automatic_cleanup"`, which the retention nudger ignores.

**What must be proved first.** A checkout is acted on only when every proof passes. The
proofs are the same ones the owner already runs, and each is pinned by a test:

- **Terminal task.** Retention looks only at done, failed and cancelled tasks.
- **No live user.** No live session, hidden discovery, workflow run, check lease, managed episode,
  session transfer or launch reservation works in the checkout (see the rule above), and the
  process occupancy scan finds nothing in it.
- **No dispatch race.** A launch or dispatch reserves its checkout synchronously, and a cleanup
  refuses an overlapping reservation in either direction. A leftover that a task starts naming
  between the preview and the move is refused and renamed back.
- **Window passed.** Retention's deadline has passed, or a pool slot is proved clean and
  published for early return. A leftover folder changed in the last ten minutes waits.
- **Clean, published.** No tracked or untracked changes, no hidden index changes, no unfinished
  Git operation, and every commit published to refreshed origin refs, or merged. A leftover
  holding any file no commit holds is uncommitted work: it is skipped, marked **needs you**, and
  left for an operator's previewed removal in Leftover checkouts, which archives such files.
- **Preserved paths.** The ignored file sweep moves ignored files to evidence, which has
  [its own end date](#when-kept-ignored-files-expire), and lease-owned
  slot state keeps a slot's prepared layer.
- **Inside the checkout.** A leftover holding a link, a special file or a nested repository is
  skipped. A slot whose files resolve outside it is quarantined by the pool, never released.
- **Crash safe.** Retention's claims reopen after a restart, and the holding area finishes or
  undoes a half-made move (below).

**A lease whose session is gone.** A pool slot of a task that is still `running` but that no
live session works in is released only once its agent is provably gone. The proof is positive:
an answer that is missing or unknown blocks it. Discovery must have completed, and the embedded
session supervisor must answer, definitely, that the task's agent is not live; "cannot tell" is
not "gone". A task whose agent ran in a terminal has no such answer, and is settled instead by
session removal when its session leaves. The task must record its session, since a task with
none names no agent whose absence could be shown. That session must be neither tracked, nor
launching, nor present as a runtime. No embedded session of the task may be live or able to
resume, and no session transfer, provider-owned completion, hibernation, completion or recovery
may still own the task. In On the sweep then settles the task through `agentWentAway`, the same path
session removal and restart reconciliation use: merged work reads `done`, anything else
`failed`, and the checkout is kept. Retention's proofs then decide whether the slot goes back,
exactly as for any finished task. Without that proof the slot is reported with its reason, and
Dry run reports what On would settle.

**A lease whose task was deleted** is reported rather than released. Nothing is left to prove
what the slot's last owner published, and a release is a reset to the remote default. **Return**
it in Settings > Worktrees, which runs that proof with you.

A pool over its configured maximum is not shrunk automatically either. A returned slot stays
warm in its pool, and **Preview right-size** stays the manual, previewed way to remove what is
over the maximum.

A checkout that fails any proof is **skipped and listed with its reason, never forced**.
Quarantined slots are reported and never cleared by the sweep. Reconcile already returns the one
category that is provably safe to clear, an observation quarantine re-proven clean.

**Reversible stage: the holding area.** While the preview is on, nothing the sweep or retention
removes is deleted straight away, with one exception: an empty `<pool>/<n>/` folder holds nothing to restore, so it
is removed outright with `rmdir`, which itself refuses a folder that gained anything. With the preview off there is no holding area: retention removes a
finished task's checkout with `git worktree remove` as described above, and nothing is
restorable. With the preview on, every other item is moved into `<state>/worktree-holding/<id>/` beside a manifest naming
where it came from, and purged when its hold ends: **Keep removed leftovers**, 3 days by
default, 1 to 30. Until then **Restore** moves it back, refusing if something now stands at that
path. A restore is the operator overruling a removal, so the sweep never takes that path again.
The path is recorded in the sweep's state before the move back, so a stop part-way still
protects it, and every later sweep leaves it alone and lists it as skipped, "you restored it".
Remove it in Leftover checkouts when you are done; the record is dropped once the path has been
gone for an hour. This covers:

- a finished task's disposable Git checkout. It moves with `git worktree move`, so Git still
  knows it and nothing reads its registration as dead, and Restore moves it back as a working
  worktree. A purge removes it with `git worktree remove`; its branch is kept. Retention's return
  guard (owners, process occupancy, Git state and the activity fingerprint) runs again inside the
  holding area, after its preparation and immediately before the move, so a process or a change
  arriving meanwhile refuses it and the checkout keeps its record;
- a finished task's orphaned checkout, one Git no longer knows, held as a plain folder under the
  slot it came from;
- an ownerless folder or orphaned checkout under `worktrees/` or `check-worktrees/`;
- a checkout there that Git still registers but nothing references, such as a finished check's
  worktree whose lease was returned or never written. Leftover checkouts lists it and never
  removes it, because that needs Git. The sweep moves it with `git worktree move`, so it stays a
  working worktree until its hold ends. The path is reserved for cleanup from the first proof to
  the move, so a launch, resume or dispatch that would claim it is refused meanwhile, and one
  already reserved refuses the cleanup. It moves only once every proof passes:
  - it is an ownerless registered leftover, read before the proofs and again right before the
    move;
  - it is settled for ten minutes;
  - no process is in it, read before the proofs and again right before the move;
  - its registration is not locked;
  - task worktree retention's own return proof holds. Against a freshly fetched `origin`, every
    commit is published, pushed or merged; a commit another local branch has does not count.
    The tree has no tracked changes or untracked files, the index hides nothing, and no Git
    operation is unfinished;
  - no link in it resolves outside it;
  - the last proofs run inside the holding area, after its own preparation (waiting its turn,
    measuring, writing the manifest) and immediately before `git worktree move`, because a
    process can arrive, write and leave while the earlier proofs and that preparation run. The
    owners are read again and the occupancy is scanned again. Then the tree is proved again
    locally: HEAD must be the commit the first proof saw, the return proof must still hold
    against the origin refs that proof just refreshed, and no link may escape. A change refuses
    the move as **needs you**, with the reason prefixed "it changed while it was being checked".
    A refused move leaves no holding entry behind.

  Otherwise it is skipped with the reason, marked **needs you** for local work, unpublished
  commits, an escaping link or a lock. A repository with no `origin` cannot prove publication,
  so its registered leftovers are skipped;
- a dead registration's administrative folder.

Moves into, out of and purges from the holding area run one after another. A **Restore** that
races a due purge therefore either takes the item back or refuses, never both.

A purge removes a held checkout through Git, with `git worktree remove`, so its registration goes
with its files. If Git refuses while the repository still stands, nothing is deleted: the entry
stays `purging` with its files, the sweep lists it as **needs you**, and the next purge tries
again. Only a repository positively shown to be gone, which took the registration with it, lets
the files go without Git. "Not found" is proof; a path that cannot be read, such as one behind a
folder the daemon may not enter, is not, and the files are kept.

One sweep attempts at most 64 leftover removals and 64 registered checkouts, chosen round-robin:
never-tried candidates first, then the least recently tried, in inventory order. However many
candidates keep failing a proof, such as folders holding local files, every candidate is tried
within `ceil(candidates / 64)` sweeps. What lies behind a blocked front, such as later
registrations and empty pool folders, therefore always gets its turn.

An empty `<pool>/<n>/` folder holds nothing to restore, so Leftover checkouts removes it with
`rmdir` and refuses one that gained anything. A returned pool slot is not removed at all: it is
reset in place after proving every commit is published and nothing local is left but ignored
files, which are preserved first, and it stays warm in its pool.

A move on one volume is atomic and costs no disk. Anything on another volume is refused, never
copied. The manifest is written before the move, in state `moving`. After a crash a `moving`
entry whose content arrived is kept, and one whose content did not is put back where it came
from. A checkout whose content arrived also needs its Git links, which `git worktree move`
rewrites after the rename, so recovery runs `git worktree repair` on it first. If the repair
fails, the checkout stays `moving` with its files untouched: it is not listed, offered for
Restore or purged, the sweep lists it as **needs you**, and the repair is tried again at every
sweep. **Restore** records the entry as `restoring` before it moves anything. A restore that
stopped part-way is finished on whichever side the item is: still in the holding area, it is
held again; back at its original path, its Git links are repaired with `git worktree repair` and
the entry dropped, with a failed repair kept and retried like any other. A `purging` entry is
purged again, but only in On, because that is the one destructive step recovery takes. In Dry
run or Off it waits with its files until the sweep is On. A folder Leftover checkouts set aside under its private
`.<name>.leftover-<id>` name before any manifest existed gets its own name back. This recovery
runs on the cleanup queue at every sweep, so no removal is in flight while it does. A purge
removes links, never what they point at.

The same sweep purges the [ignored files kept from removed worktrees](#when-kept-ignored-files-expire)
while that preview is on.

**Settings > Worktrees > Automatic cleanup** shows:

- the mode: **On**, **Dry run** or **Off**;
- the holding period;
- the last sweep's time, what started it and what it reclaimed per class, as a count and size.
  A returned pool slot frees no disk, because the slot stays in its pool;
- the last 24 hours: each sweep keeps its own end time and totals, so the figure counts exactly
  the sweeps that finished in the 24 hours before now. The one exception is a day of more than
  4,096 sweeps, far beyond what a sweep's own process scans allow. Then the oldest records fold
  into the next, so the figure may also count a sweep that finished just outside the window,
  but never drops one inside it;
- what it skipped, grouped by class and reason, with **needs you** on what only the operator
  can resolve;
- the quarantined slots;
- the holding area, with **Restore**. The newest 50 entries show at once and **Show more**
  loads older ones 50 at a time, so every held entry can be restored before its purge. Older
  entries stay shown when the panel refreshes after a restore or a sweep.

In **Dry run** the sweep runs every proof and reports what On would do, moving, settling and
purging nothing itself. In **Off** no sweep runs. Task worktree retention follows its own policy
in every sweep mode. A sweep reads the mode when it starts and asks again before
every destructive step: each settle, each move into the holding area (at the move itself, both
before and after a registered checkout's final proofs), each
empty pool folder's removal (immediately before its `rmdir`) and each purged entry. Switching to Dry run or Off, or turning the preview off, while a sweep runs
therefore stops it at the next step. What it had already done stays done. Whatever it had already
moved into the holding area stays restorable there. Two kinds of action never pass through the
holding area, so neither can be restored: an empty pool folder it already removed, and a pool
slot retention already returned, which was reset in place and stays in its pool. Its summary
lists "the sweep stopped acting" among what it skipped.

While the preview is on, a checkout retention removes goes to the holding area. With the preview
off, retention removes checkouts as described above and nothing else is swept.

When a sweep skips something only the operator can resolve, such as local work on a finished task,
a state quarantine, a lease whose task was deleted, an ownerless dirty leftover, an unknown
repository folder, or a stuck holding-area entry, it surfaces one live **Worktree cleanup** item
in the Attention Inbox under **To answer** (counting `1` in **to answer** / desktop tray asks).
Legacy static Markdown notices (`Worktree cleanup needs you` under Reports) are retired; on daemon
startup, any previously unread legacy cleanup notice is marked read automatically while keeping
report history intact.

#### Operator attention

##### Cleanup recovery preview

Enable **Worktree cleanup recovery** in Settings > Feature flags while automatic worktree
cleanup is enabled. The card then lists one line per worktree: its name, its pull request, what
deleting it would cost, and its size. Open a line for its files, commits, path, task status and
its other actions.

Lines are grouped by whether the code shipped. Each group with something to delete has its own
button.

| Group | What is in it | Group button |
| --- | --- | --- |
| **Shipped** | The task's pull request for that checkout merged. | **Delete shipped (n)** |
| **Finished without a merged PR** | Finished work with an open, closed or no pull request, and checkouts with no task. | **Delete these (n)** |
| **Stopped** | Cancelled or failed tasks whose pull request did not merge. | **Delete these (n)** |
| **In use** | A running task. | None |

A button over one worktree reads **Delete this (1)**, except **Delete shipped (1)**.

The pull request label comes from records that outlive the session: the task's work episodes, the
[outcome ledger](outcome-ledger.md), the attached repository's own record and Inspector. It reads
merged only when one of them says so. A merge that only the task's live session reports shows the
link with no state until it is recorded, so that line is not under **Shipped**. A squash merge can leave commits that look unpushed, so a
merged label never says the checkout's own commits shipped. The cost line still counts them.

**The cost line is the only warning.** Delete asks for no confirmation. The line is always
visible, and work with no other copy is highlighted.

| The line says | What Delete does |
| --- | --- |
| **local files**, **env files** or **unpushed commits** **are only here** | Loses them. Local files are changed or untracked files, and env files are ignored `.env` files, that are not in the main checkout or differ there in content or in being executable. A deletion is not counted. Past 100 changed files the rest are not compared and count. Commits are only here when no branch holds them. |
| **Ignored … may be only here** | Loses them. These are ignored files and folders, other than build output and env files, that the main checkout does not have byte for byte. Folders are not compared. |
| **unpushed commits stay on their branch** | Keeps them on the branch. |
| **Couldn’t check for local work**, **Couldn’t check for other local work**, **Couldn’t check env files**, **Couldn’t check ignored files** | Removes whatever is there, unread. **Other** appears beside something that was counted, such as in a folder with no Git repository, which is listed one level deep. |
| **Its archive was never saved** | Discards the unfinished archive with the checkout. |
| **The held copy is only here** | Purges the [holding area](#automatic-worktree-cleanup) copy. |
| **Only ignored files, like …** or **Nothing is only here** | Removes nothing that was listed as unique. |

Build output never warns, even a file you put there yourself. That is anything inside
`node_modules`, `bower_components`, `dist`, `build`, `.build`, `out`, `target`, `coverage`,
`.next`, `.nuxt`, `.turbo`, `.cache`, `.parcel-cache`, `.gradle`, `.venv`, `venv`,
`__pycache__`, `.pytest_cache`, `.mypy_cache`, `.ruff_cache`, `.tox`, `test-results`,
`playwright-report` or `.artifacts`, and `.DS_Store`, `.pyc` and `.tsbuildinfo` files.

| Card action | Result |
| --- | --- |
| **Select all** | Tick every listed worktree that is not in use. With all of them ticked it becomes **Clear selection**. It starts nothing. |
| **Delete all** | Delete every listed worktree that can be deleted. |
| **Check selected** | Look again for local files, unpushed commits and running tasks. It changes nothing in the worktree. |
| **Delete selected** | Delete the ticked worktrees that can be deleted. |
| **Dismiss** and **Dismiss selected** | Hide the whole card, or the ticked worktrees, for as long as you choose. No files are touched. |

The card never ticks a worktree for you. One flagged while the card is open arrives unticked, and
ticks from the older card are not carried over when you turn the preview on. If the preview was
already on, ticks saved by an earlier version are cleared once. The actions for a selection appear
once something is ticked.

**What Delete covers.** One click removes the worktree with everything in it, with no
confirmation, backup, holding copy or undo. Branches, remotes and the main checkout stay. Each
button counts exactly what it can delete:

- Checkouts of done, cancelled and failed tasks, and of deleted tasks.
- One checkout of a task with attached repositories. Its sibling checkouts stay.
- Quarantined pool slots, including after a Git timeout or over env files of unknown ownership.
- Checkouts an unfinished archive still reads. Delete tries the archive once more, then discards it.
  For a deleted task with no pool slot, Delete discards the archive, and a folder still there is then
  listed as a leftover.
- Slots whose pool record is missing or no longer matches the repository, leftover folders and holding
  entries.

Delete still refuses a worktree that is not finished or not what was listed: a running task, a live
session, a process inside the folder, a mounted volume, a Git lock, or a folder that was replaced
after it was leased or listed. A legacy Treehouse checkout goes back through Treehouse, so Delete also
refuses one with local changes. A restart can give a disk a new device number, which alone never
reads as a replacement. A checkout on another disk mounted at the path still does. The new number is
checked against the folder holding the entry, not against a volume ID, so a copy of a whole volume
mounted above both, keeping the same file numbers and times, reads as the same checkout.

Use is checked again just before anything is removed. A checkout whose folder is already gone is
cleared only once Git has forgotten it, so a Git lock on it still refuses. A folder put back at
that path while Delete runs is refused too. If the pool has taken a task's slot back and used it
again, Delete only clears the task's old record of it and leaves the slot's files alone.

A leased slot records which checkout it holds when the lease is granted. A slot leased before every
lease recorded this, other than a task's, has nothing to compare, so a folder put in its place
before you click is not detected until the slot is leased again. One swapped in while Delete runs is
still refused.

The list is fixed at the click, so a worktree flagged later is never included. Each one goes
through the same reviewed request as **Delete worktree** below, one at a time. A worktree that
was not deleted says why on its own line, with **Try again**. One whose removal started but could
not be confirmed reads **May be partly deleted**, folders with no task included, and keeps reading so if a second try is refused. A Delete can
release a finished task's pool lease and then fail: the line stays that task's, and keeps the
reason. A failed removal can also leave a registered folder that Git no longer registers, or a
folder whose `.git` file is already gone. The line stays, and **Try again** still removes it.
A sweep already running when you click does not clear the line. A later one, with automatic
cleanup On, may move what is left to the holding area, and the line then goes with the folder.
After a failure the daemon can rebuild the slot in the background: a Delete clicked meanwhile
waits for that rebuild rather than being refused. The notice at the foot of the card only counts,
for example "Deleted 5 worktrees, 1.9 GB freed. 1 was not deleted. The reason is on its row."
The batch keeps going if you close the Inbox. The card shows its progress and stays locked when you
reopen it, and the notice moves to the corner while the card is closed. The reasons on the lines
last until the dashboard reloads. Cleanup history keeps each attempt.

**Dismissing for a period.** Choose 1 day, 3 days, 1 week or 1 month, and the card or the
worktrees stay hidden for that whole time, across windows and restarts, whatever changes
meanwhile. A hidden card also holds back newly flagged worktrees. **Until something changes**
hides the current occurrence of every worktree the card counts instead, listed on it or not, and a new checkout or a
[material change](#when-a-dismissed-cleanup-case-returns) can bring it back. Neither changes
retention, and both stop scheduled checks of what they hide. To end either early, use the
buttons in Settings > Worktrees > Cleanup cases. **Show Worktree cleanup in Inbox** ends a period
set on the whole card. **Show in Inbox** ends one worktree's own dismissal, including one made by the
card's **Until something changes**. While the whole card is hidden for a period, that worktree
stays hidden with it until you end the card's period too. POST `snooze` under the cleanup route takes the
`target`, `card` or a list of case IDs, and a `delay` of `1d`, `3d`, `1w` or `1mo`. A null
`delay` ends the period. Only the operator can call it.

A line's details offer these actions. One click starts the operation on that worktree without
another confirmation. Save is offered only for a completed task with a single repository and a
verified registered checkout whose files were read, whose unpushed commits are on its checked-out
branch and, for a one-off checkout, which is on the task's branch.

| Row action | Result |
| --- | --- |
| **Save files & free slot** | Verify a copy of supported local files in [Archives](archives.md), then reset the pool slot for reuse. |
| **Save files & remove worktree** | Verify the local files, then remove the one-off Git checkout and its registration. |
| **Delete worktree** | Permanently delete the entire checkout, including ignored and untracked files. A pooled checkout loses its slot. There is no backup or undo. |

All three leave the main checkout, branches and remotes alone. Save keeps commits on their
branches. It archives regular changed and untracked files, including a local report, and
links the verified copy from the result and Cleanup history. No files means no new archive.
Save stops on conflicting index and working copies, special files or ignored files that the
pool cannot guarantee it will keep. It excludes ignored files from Archives and checks
that a lease-owned environment file still matches its original before discarding the copy.
On a one-off checkout, the row shows up to three ignored paths that block Save. Even a
dependency directory can contain local edits. Move ignored files somewhere safe and recheck.

If a checkout archive failed to publish, the next Save retries that capture using its original
file list and digests, and stops if the retry fails or another archive is pending. Delete also
retries it, then removes the checkout whether or not it published. Delete creates no new
backup. A successful Save result stays available even if another window dismisses the remaining
cases. Tab moves between the archive link and Dismiss after you close Inbox.

Close editors and stop other writers before clicking. The daemon reserves the checkout and checks
use and registration again. Save also holds the verified archive through cleanup. An outside
writer can still change a file after the final check. Active sessions, unverified ownership,
outstanding required archives, changed leases and attached repositories prevent Save. Delete is
stopped only by what [What Delete covers](#cleanup-recovery-preview) lists. Neither operation
retries automatically. Check history after an interruption.

For a read-only check, tick individual worktrees, or use **Select all** for the unlocked ones on
this page, and choose **Check selected**. An active task stays locked. Old clients
that post cleanup IDs receive HTTP 409 and must refresh.

**Cleanup history** in Settings > Worktrees lists the result for each selected path,
including the observed registration and a next step. History survives dismissal, Inbox
advancement, and daemon restarts. An unknown result means the daemon could not verify
the outcome. Consult history before trying again. A check never estimates freed space,
stops a session or clears a sibling checkout or lease.

**Temporary failures.** A competing cleanup, a Git index lock or a timeout reading
the index location can delay an otherwise verified check. The daemon never removes
a lock. The same receipt records up to two more ordinary checks, due 30 seconds
and two minutes after the first failure. **Retry now** uses the next one early.
**Stop retries** and dismissal cancel future checks. A check already running
still reports its result. The countdown runs locally. **Check again** refreshes
evidence only. After exhaustion, choose **Check selected** to start a new sequence.

The daemon persists ownership by physical directory and generation. Retention
wakes its existing queue at the earliest deadline. A restart keeps the original
deadlines. If both are past, only the second slot remains. Each check takes the
Settings cleanup queue and repeats the owner and selection proofs. A changed
checkout, local work, uncertain use, incomplete archive, failed inspection or
permanent refusal ends the sequence. Interrupted claims require reconciliation.
No retry can return a lease, remove a checkout, repair a record or publish a report.
The history records individual checks, including those made before a stop.

POST `retry` under the cleanup route takes the ordinary receipt's `requestId`,
target `id`, `generation`, scheduled `slot` and action `retry` or `stop`.
A duplicate or stale request reads the current receipt without using another slot.

Both checks are read-only. **Local storage blocks removal even for empty
folders.** Another process can replace the reviewed directory between the
last identity check and the move into staging. Local rename can prevent
overwriting the destination but cannot require a particular source directory.
A separate removal request also records a refusal without staging anything.

The daemon can give a more specific refusal by holding a directory open
while it checks ownership and use. This inspection requires all of the following.

- The leftover is an empty, unowned folder directly under the task or check
  root on Darwin filesystem type 26. Its last modification was at least ten
  minutes ago. The daemon can open the path without following symlinks and
  verify that the device and inode match the reviewed folder.
- The folder, its root and the root's parent are on the same device. The
  daemon user owns all three, and none has group or other write permissions.
- The folder has no known Git registration or unresolved cleanup. Any known
  task repository root or worktree pool rules out this inspection because it
  could supply a new registration, even if none currently names the folder.

Otherwise the check reports the applicable general refusal. Holding the
directory open cannot prevent another process from replacing it or changing
a Git registration.

**Limits of ordinary checks.** These checks cannot remove populated folders or Git
checkouts, reset pools or act on unverified filesystems. An open writer can change files after a private move or
after Git detaches in a pinned directory. Settings and retention keep their separate
authority. Turning off recovery restores the older direct Inbox action. Unresolved
ordinary removals still block conflicting leftover removal.

Under `/api/worktrees/inbox-cleanup`, POST `preview` freezes up to 128 projected
ID and generation pairs with a unique request ID and action `ordinary`. Each task
repository already has its own row. The two-minute token authorizes a check only.
Even a single-target preview requesting `removeEmpty: true` returns a refusal.
POST `execute` consumes the token on the cleanup queue and saves the result.
A changed position is skipped.
GET `operations/:id` uses the request ID to retrieve an accepted attempt after a lost
response. GET `history?offset=0` returns up to ten batches. Both preview gates must
be on. The Inbox category controls visibility only.

The card's Save and Delete use separate `save` and `delete` previews with one target and its
`checkoutRevision`. The revision binds the displayed evidence, the generation of that
repository's checkout, Git pointers and any lease version. The token only executes the chosen
action. A repeated request reads the original receipt. A changed target requires another click.
The dashboard waits up to five minutes for a Save or Delete preview or execution, then reads the
receipt of an execution that has not answered. It never sends the execution again.
A refused or failed Delete's receipt carries `detail`, the reason from whatever owns the
checkout or from the step that threw, with absolute paths removed. A preview that fails answers
with its reason the same way, and the row shows it.

**Force removal has a separate safety gate.** No shipped provider currently qualifies.
Enabling both previews cannot override these limits.
**Force remove selected…** appears only when at least one listed path qualifies.

| Storage and layout | Test result | Force removal |
| --- | --- | --- |
| macOS arm64, filesystem type 26, linked Git | Exclusive moves can capture a replacement checkout or registration. An open directory handle can replace a child after staging and the last identity check. | Disabled |
| Other macOS filesystems or layouts, Linux and other platforms | Exclusive access through deletion remains unverified. | Disabled |
| Isolated single-writer fixture, linked Git | The selected checkout and registration were removed. Other worktrees and refs survived. | Test only |

On 2026-12-22, the [Inbox cleanup tests](../test/worktree-inbox-cleanup.test.ts)
verified both linked Git cases on macOS arm64, filesystem type 26.
The `force custody prototype` test covers native replacement races and the single-writer
control. The `force confirmation blocks late reservations` test checks removal through
the isolated owner. Run both in disposable repositories from the project root.

```sh
node --test --import ./test/setup-state.mjs --import tsx --test-name-pattern='^force (custody prototype|confirmation blocks late reservations)' test/worktree-inbox-cleanup.test.ts
```

| Target | Required proof before enabling force |
| --- | --- |
| Task checkout | Isolate one position, verify departure and complete required archives. |
| Pool slot | Fence the exact lease and version against reuse through destruction. |
| Direct leftover | Prove managed root, ownership, absence of Git registration and exclusive access. |
| Registered leftover | Protect both link directions and the private registration. Reject foreign locks. |
| Unknown repository | Establish provenance and exclude main checkouts. |
| Stuck holding entry | Verify the manifest and both locations while excluding restore and purge. |

GET `force-choices` under the same route reports eligibility for each visible generation.
For a qualifying owner, select individual paths or all eligible paths on this page separately
from ordinary checks. **Force remove selected…** requests a new `force` preview. Review the
paths, branch or detached head, counts, lock and holding risks. **Permanently remove N
worktrees** authorizes loss of the entire eligible set, including hidden and ignored files,
without a holding copy or Undo. Cancel or Escape releases the review via POST `cancel`.
An ordinary token cannot confirm force. A review with no eligible paths cannot execute.

The daemon sets an in-memory retry pause marker for each eligible worktree generation
in a force review. The marker expires after two minutes or ends sooner on cancellation,
invalidation or completion. It prevents a second force review of the same generation.
A review waits for a running check, then pauses scheduled retries before returning
the review token. Cancel or expiry releases the pause without resetting the
deadlines. Confirmation stops retries even for selected paths later skipped.
A restart invalidates the review and never replays force.

POST `execute` rechecks each approved position. Changes skip that path. A blocked path
cannot join the batch later. For incomplete removal, Cleanup history shows what the
owner observed about the checkout and what remains, such as files, a pool slot or
a holding manifest. If the directory is gone but Git still lists it, history identifies
the stale registration. Incomplete outcomes stay uncertain and block another removal
until reconciliation. Recover a lost response by request ID. A new attempt requires
fresh review. Force never retries automatically.

The daemon stores requests and per-position receipts separately from the sweep.
Completed history retains the latest 100 batches for up to 30 days. A displaced request
keeps a replay marker through that window. Unfinished or uncertain outcomes stay on
record. Restart invalidates unused reviews, marks unstarted positions skipped and keeps
an interrupted mutation uncertain. It never repeats a filesystem operation.

A missing checkout can still have an outstanding archive capture or a reserved pool slot.
A capture covering multiple repositories keeps a case for each original source. A scoped
capture tracks only its selected repository. Each case shows whether Git still lists the
checkout. If the parent or repository cannot be verified, the case says so. An unreadable
preview cannot establish a clean checkout. Dismissal
stops future Inbox retries for that occurrence and leaves files, leases, archive jobs and unrelated retention schedules alone. Use **Show in Inbox** under
**Cleanup cases** in Worktrees to bring a case back. Worktrees pages through all cases,
including dismissed ones. Inbox shows up to 128 at once and advances as cases leave.

**Repair a missing native slot.** Use **Check again** to refresh the case without
running cleanup. When a terminal task's quarantined slot is missing and Git has no
registration, open **Review record repair**. Check the repository, path, slot,
lease and task position. Cancel leaves them unchanged. **Repair record** clears
the slot and the matching task checkout reference in one database transaction.
It preserves the task outcome, other positions, terminal resources and archive
obligations. It deletes no files and reports no freed bytes.

For a task with multiple repositories, the next successful scan after repair
can start a fresh [retention window](#task-worktree-retention) for the remaining
checkouts. They may occupy disk space longer, even if they were nearly due for
cleanup. The default window is seven days. Mission Control tracks activity
across all of a task's checkouts together. Once one disappears, the old record
cannot prove the others stayed unchanged. Later scans leave the new deadline
in place as long as the remaining checkouts stay unchanged.

Missing or changed parents, a changed pool marker, a remaining Git registration,
an unverified terminal, a competing owner or a different task attempt block the
repair. Restore access or resolve the conflicting use before checking again.
Do not recreate an empty worktree or prune unrelated registrations. After an
interruption, inspect **Cleanup history** and the current task and slot. An
uncertain repair blocks further checkout cleanup. You can still follow
[archive recovery](archives.md#recovering-a-missing-submission) for each
outstanding archive ID. Publishing the verified copy leaves the uncertain
repair on record.

The single-target actions `repair` and `recover` use the same preview, cancel,
execute and operation lookup routes with independent, non-interchangeable
consent. Turning off either preview gate cancels open reviews and removes these
controls. Existing holds and history survive rollback and restart.

The daemon keeps revisioned observations in `worktree_cleanup_projection` separately from
the original sweep history. Case identity and generation identify observations only.
The existing dismissal ledger compares the material occurrence and revision on each write,
including reopening. A matching earlier group dismissal transfers only when a holding
manifest ties the original entry to the same registered checkout. Legacy archive failures
did not record whether the checkout existed or whether Git listed it. Those cases appear
together for review, as do slots whose earlier lease cannot be verified.

Sweeps and rechecks retain an unlisted leftover while its directory or Git registration
remains or the inventory is incomplete. Dry run keeps an interrupted purge visible for
review without removing held files. Turn the preview off to return to the original
behavior below. Per-case decisions remain available when it is enabled again.

###### When a dismissed cleanup case returns

A dismissal for a period ends only when its time passes or you end it in Settings. The rules
below are for **Until something changes**, which covers one occurrence of one case. A new case can bring back the Inbox
card without reopening dismissed cases. For an unresolved case, a new occurrence
starts when Mission Control confirms a change in one of these fields.

- **Resource generation.** Replacing a checkout directory at the same path changes its
  generation, even when the original archive capture still needs that source.
- **Blocker category or interrupted holding operation.** A change from occupancy to
  quarantine counts. So does a change between a move, restore or purge of the same
  holding entry. Repeated failures of the same purge alone leave it dismissed.
- **Actionability.** The case moves between `locked` (an active task owns it), `recover`
  (an archive needs its source), `repair` (a checkout is missing) and `inspect` (other
  cases). Inbox remains read-only for cleanup.
- **Checkout presence and Git registration.** The checkout appears or disappears, Git
  starts or stops listing it, or a previously unknown state is verified for the first time.

An inconclusive checkout inspection alone preserves the last confirmed state for
dismissal. Risk flags, safety details and available remedies matter only if they change
one of the fields above. Updated previews, Q&A answers and changes to other cases
leave the dismissal intact.

If occupancy returns after quarantine, the earlier occupancy dismissal no longer applies.
Confirmed resolution also ends the occurrence. The same problem returning on the same
lease then needs fresh review.

##### Default behavior

Each sweep in On or Dry run keeps one structured record per thing only the operator can resolve,
so the Attention Inbox can name, inspect, and act on it directly. The daemon's `WorktreeSweep`
holds the one copy, persisted as `attention` in the `worktreeSweep` app config entry, at most
128 records. A record names its target by a deterministic id:

| Id | Target |
| --- | --- |
| `task:<taskId>` | A task's checkouts that retention refused for local work or unpublished commits. All of a multi-repository task's checkouts are one record. |
| `slot:<slotId>` | A pool slot in an operator quarantine, or leased to a deleted task. |
| `leftover:<root>/<name>` | An ownerless folder with files no commit holds. |
| `registered:<root>/<name>` | An ownerless checkout Git still registers, refused by its proofs. |
| `unknown:<root>/<name>` | An orphaned folder of a repository Mission Control does not know. |
| `holding:<id>` | A holding-area entry stuck mid-move, mid-restore or mid-purge. |

Each record carries its owner (the task's title, status, session and pull request, a deleted
task, or no owner), the repository, branch, path and size, the skip reason without absolute
paths, and a read-only preview: at most 10 blocking files, relative to the checkout, and at most
5 commits that `HEAD --not --remotes=origin` names, with totals. The previews run Git with
`--no-optional-locks` and `core.fsmonitor=false`, five seconds per command, and read as nothing
found on any failure, including a checkout whose `git status` fails or times out. Only a folder
with no `.git` lists its top-level entries instead. A record is cleanable only when it has no task or its task is `done`,
`failed` or `cancelled` (`isInboxCleanableTaskStatus`), and only a `done` task's record is
selected by default.

Between sweeps, a task change or removal, or a worktree change the sweep did not make, re-validates
the records within two seconds without Git: a record whose task was returned or proved, whose slot
left its quarantine, whose folder is gone or whose holding entry is no longer stuck leaves, and a
task's status and pull request are refreshed. A record leaves only on a read that proves it
resolved: a leftover whose proof threw or could not read process occupancy, a leftover under a root the inventory listed only in part
or could not read, and a holding entry while the holding area or its manifest cannot be read all
keep the record they already had. When the last record leaves, any question about
them, its answers and the saved selection go with it, and the Inbox item auto-withdraws
immediately. While anything is still flagged, a pending question stays pending and the saved
selection keeps only the records that are still cleanable. An answer re-validates the records
first. It is dropped when nothing is flagged any more or its question is no longer the pending one;
otherwise it keeps only the records that are still there. A question still pending when the daemon
starts is cleared, because the daemon that was answering it is gone.

The registry reads the records live into the SSE snapshot as `worktreeCleanupAttention` and
broadcasts every change as `worktree_cleanup_changed`, carrying the whole state. A sweep that
moves only `lastSweepAt` is stored without a broadcast; the next snapshot carries it. Both carry the
empty state while `automatic-worktree-cleanup` is off. Both the dashboard (`useEventStream().worktreeCleanupAttention`)
and the daemon's desktop inbox figures fold the same state under the **Worktree cleanup** category
in **Settings > Inbox** (`inbox.categories.worktreeCleanup`, on by default while
`automatic-worktree-cleanup` is on).

In the Attention Inbox, the live card groups its cases. Each case shows its task or worktree,
what it holds and its size. The selection count, the
actions and the question box stay at the bottom of the pane while the cases scroll. In a narrow
pane they follow the last case.

| Mode | Groups |
| --- | --- |
| **Worktree cleanup recovery** on | **Shipped**, **Finished without a merged PR**, **Stopped**, **In use** ([what each holds](#cleanup-recovery-preview)) |
| **Worktree cleanup recovery** off | **Would lose work**, **No local work listed**, **Skipped** |

With recovery off, the card works as follows:

- **Defaults and active-task lock:** Only completed (`done`) tasks are pre-checked by default;
  incomplete terminal (`failed` / `cancelled`) tasks and unowned/edge leftovers stay unchecked, and
  non-terminal (`running`, `dispatching`, `hibernated`, `backlog`) tasks render with a disabled
  checkbox, an **Open session** (or **Settings > Worktrees**) link, and are excluded from bulk
  cleanup.
- **Expandable details (zero LLM tokens):** Choosing a case opens it in place, in either mode, to
  show bounded blocking files, unpushed commit SHAs and subjects, the reason it was skipped and
  the worktree path. In recovery mode it also holds that case's repair, **Save**, **Delete
  worktree** and **Dismiss**.
- **Single-click direct cleanup:** **Clean up selected** and **Clean up all flagged (N)** call
  `POST /api/worktrees/inbox-cleanup` with the exact snapshot-bound list of rendered cleanable IDs
  (never a wildcard, and never touching newly flagged worktrees or active tasks). Removal executes
  directly without routing through the 3-day holding area and without a second confirmation click,
  accompanied by an inline red warning describing permanent removal.
- **Read-only Q&A (`Respond with question`):** Typing a freeform question illuminates **Respond
  with question** and binds **Cmd+Enter** (**Ctrl+Enter**). With no question typed, **Cmd+Enter**
  presses **Clean up selected** instead (and nothing while the box has focus and is empty).
  **Clean up all flagged** is never bound. Submitting calls
  `POST /api/worktrees/inbox-cleanup/question`, preserves checked rows, temporarily clears the card
  from **To answer** while the daemon runs read-only Git/FS inspection (excluding secret-bearing
  file contents) and the `worktree-cleanup-qa` daemon LLM job (falling back to deterministic Git/FS
  findings if the model is unavailable), and then resurfaces the card in **To answer** with the
  answer attached inline and selections restored.

The settings MCP reads and sets `worktrees.automaticCleanup.mode`,
`worktrees.automaticCleanup.holdDays` and `worktrees.automaticCleanup.pauseRetention`. It reads `worktrees.automaticCleanup.summary`, which is
read-only and path-free: the last sweep and the last 24 hours. `GET /api/worktrees` carries the
same view as `automaticCleanup`, with the newest 50 held entries.
`GET /api/worktrees/automatic-cleanup/held?offset=&limit=` pages through all of them, newest
first. `POST /api/worktrees/automatic-cleanup/run` and
`POST /api/worktrees/automatic-cleanup/held/:id/restore` back **Run now** and **Restore**. The
automatic cleanup routes answer only while the flag is on. Each sweep writes a `[worktrees]` `automatic_cleanup` JSON event
with its counts, and no paths.

**How it relates to the rest.** [Lease-owned slot state](#lease-owned-slot-state) decides
what a returned slot keeps between leases. The sweep decides when a finished task's slot goes
back, and never changes what a return does. [Leftover checkouts](#leftover-checkouts)
stays the manual surface for the same residue, with the same previews. An operator's removal
there archives local files and deletes. The sweep's removal holds instead. Both run on one
ordered cleanup queue, so they never race through one folder. The retention window, the
ignored file sweep and the pool settings keep their meanings: the sweep reads them and adds
none of its own except the holding period.

### Legacy Treehouse compatibility

Treehouse is not an installation, configuration, or runtime prerequisite. New tasks, checks,
and manual sessions never probe or acquire from it, and the repository has no `treehouse.toml`.
The persisted provider value remains valid only so upgraded databases can account for resources
that an older Mission Control acquired.

The compatibility bridge reads only repositories named by durable Treehouse task or check rows.
It never scans workspace roots or reaps an external pool in the background. Treehouse v2.1.1 or
newer supplies JSON status and conditional return. A return requires the persisted lease ID,
exact path, expected holder, a matching live status row, a clean checkout, and proven-empty
occupancy. It then passes both `--if-lease-id` and `--if-lease-holder` and confirms the lease
disappeared or changed before the task or check owner clears its fields.

Most historical rows predate lease-ID persistence. Those resources are reported as
`identityUnverifiable`; a path and familiar holder cannot distinguish the original lease from a
later same-holder lease. Missing binaries, old versions, malformed status, foreign status rows,
dirty trees, and uncertain occupancy are also read-only. Mission Control keeps their rows and
prints an actionable diagnostic instead of guessing. A missing Treehouse binary blocks only
cleanup of those historical resources. Native allocation continues normally.

To investigate one, run `treehouse status --json` in the recorded repository. Resolve foreign or
unverifiable leases with Treehouse itself after verifying their current owner. Remove the external
Treehouse pool and installation only after the daemon's `GET /api/worktrees` inventory reports an
empty `legacy.items` list, meaning every durable Mission Control lease has been returned, and you
have reviewed every foreign lease. Settings no longer shows these rows. `MISSION_POOL_REAP_MS` is retired and ignored; if it remains set, startup names
`MISSION_WORKTREE_SWEEP_MS` as the native maintenance replacement.

### Task worktree retention

A task [closed from Hibernated](sessions.md#hibernate-a-task-and-resume-it-later) keeps its
checkouts until explicit cleanup. No retention clock starts and no pool slot returns early.

Final completion records the outcome and closes the owned session. Kill requests a stop, and
the normal exit handling settles a task whose session disappears. All three paths leave the
checkout for background retention. A task that holds only native pool slots can leave sooner,
and its slots stop being held for ever once the window ends; see
[Pool slots of finished tasks](#pool-slots-of-finished-tasks). The initial handoff to a shipping workflow keeps the
checkout while the workflow owns the work.

The clock starts at the first verified owner-free observation after the last tracked session
leaves. Idle sessions and exiting cards still in their linger period hold their checkouts.
Board filters and folding do not change that inventory. Hidden discoveries, subdirectory users,
attached repositories, hibernation, and launch, resume and transfer reservations also count.
SDK sessions keep their additional checkout grants through exit linger and restart, including
sessions launched without a task binding.

A session, hidden discovery, launch, resume or transfer uses a checkout when it works **in** it:
its cwd or Git root is the checkout or a folder inside it. One that only contains checkouts does
not use them. An agent running at `/`, in the home folder or in the state directory does not
hold the checkouts beneath it. A process there that does have a file or its cwd inside a checkout
is still caught by the process occupancy proof that every removal runs. SDK grants and other
tasks' reservations still count in either direction, and so does every cleanup reservation, so
the destructive side stays the conservative one.
The rule lives in one place, `checkoutUseBlocker` in `src/server/worktrees/checkout-use.ts`.
Retention calls it with the daemon's live inventory, and the read-only cleanup report
(`scripts/worktree-cleanup-dry-run.ts`) calls it with a snapshot, so the two apply the same rule
to what each can see. They can still decide differently, because a snapshot sees less. It
cannot see SDK launches, terminal resources or homes in flight, so a session owns a task's
resources there only as the task's recorded session. It reads sessions and agent folders from
files captured at one moment rather than the live registry, and it runs no Git or process scan.
It also classifies retention rows and leases with its own summary rules. The report is
therefore an estimate for review, and retention's live proofs decide.

Before December 2026 an ancestor counted as a user, so an agent running at `/` or `~` held every
checkout on the machine for as long as it ran. What was observed and what was inferred:

- **Reproduced.** The ancestor tests in `test/task-worktree-return.test.ts` (a hidden discovery
  at the filesystem root, the state home or the checkout's parent, and a newly hidden ancestor)
  fail under the old rule: the ancestor held the checkout and reset the task's retention row to
  held with `cleanup_due_at 0`, so no window could elapse and no early pool return ran. They
  pass under the new rule.
- **Observed** in a read-only snapshot of one operator's state, taken 2026-12-15 at 03:50 UTC
  (a `VACUUM INTO` copy of the database and the running agents' cwds; the report is attached to
  pull request #2312). All 222 `task_worktree_retention` rows were `observing` with
  `cleanup_due_at 0`, and no cleanup attempt had ever been recorded. 205 rows recorded "checkout
  is in use or reserved for launch" and 17 "a tracked session still uses a checkout". Of 37
  running agent processes, one had its cwd at `/` and one at the home folder.
- **Inferred.** That those ancestor agents, held over time, are why every one of those rows was
  stuck and why finished tasks' pool leases outlived their sessions. The snapshot shows the
  state and the agents that cause it under the old rule, not each row's history.
If a session returns, it invalidates the deadline and any pending cleanup claim. Its next
verified departure earns a fresh window. Restart preserves a verified deadline. An older ledger
without a verified departure earns a full window on its first eligible observation.

One task has one deadline across its primary and attached repositories. Changes to HEAD, the
index, tracked files, or non-ignored untracked files grant a fresh window from observation.
Ignored file churn leaves the clock alone. When a disposable Git checkout reaches its deadline,
[disposable Git retention](#ignored-files-in-disposable-git-checkouts) preserves its ignored
entries before removal. The observer
runs every six hours, so the deadline is the earliest possible release.

At release, the daemon rechecks task and provider ownership, Git registration and activity,
and process occupancy. After occupancy and publication verification, it fingerprints
Git activity and confirms the published HEAD in a clean status scan that includes ignored
files. A final index check protects files hidden by Git index flags. The daemon verifies
publication against refreshed origin tracking refs, without applying the repository's configured
fetch mappings to local branches. An unfinished Git operation also blocks return.
Disposable Git worktrees must match the task's recorded branch. Initialized submodules and
retained submodule metadata block automatic removal. Missing metadata, unknown occupancy,
unpublished commits, tracked changes, non-ignored untracked files, or an unsettled required
archive hold a disposable checkout. Ordinary failures are retried
with backoff capped at a day. A partial return clears only the repos the provider returned,
and a surviving checkout with a changed resource generation gets a fresh window. Automatic
Git removal also preserves the local branch. Native leases return under the slot lock.
Explicit Cancel, Clean up and Delete keep their own rules. Workflow checks release their
own attempt leases after proving the process group empty.

The daemon writes a `[worktrees]` JSON retention event for each removal or hold, with the task ID
and a short blocker for a hold. The event carries no checkout path or claim details.

The window is the [configured retention](configuration.md#task-worktree-retention),
**Settings > Worktrees > Task worktree retention** (`worktrees.taskRetentionDays`), seven days
by default and adjustable from 1 to 90 days. The worker adopts a change on its next successful observation and checks the current
window again before returning a checkout. A provider operation already issued can finish.

With the automatic worktree cleanup flag on, **Pause task worktree retention** holds automatic
returns of finished tasks' checkouts and pool slots. It applies in **On**, **Dry run** and **Off**.
Retention keeps observing, so an eligible checkout can be returned on the next pass after resuming.

The daemon environment setting `MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` evaluates due
checkouts against read-only evidence, including locally available origin refs, and returns
nothing. An unrecognized nonempty value also selects report-only. `enforce`, or no value, is the
normal behavior. The pause switch and daemon environment can each hold retention returns.

The existing local `GET /api/worktrees` diagnostics include `retention` with eligibility times
and blockers, and `disposable` with a bounded, read-only census of the task and check roots.
Neither carries a checkout path or claim data: a census entry is named by its `root` (`task` or
`check`) and its directory `name`, and a retention entry by its task and each checkout's
repository `position`. The census reports checkout metadata and task or check provenance when
available. It provides
review evidence for unowned directories, check residue and broken Git links. Those entries
do not authorize cleanup. `retention.nativeLeaseReturn` reports `report-only` or `enforce` for
[pool slots of finished tasks](#pool-slots-of-finished-tasks), and `retention.orphanReclaim` the
same for the [orphaned-checkout class](#orphaned-task-checkouts). Each entry's `checkouts` list
gives every held checkout's `position`, `provider` and `class`: what is on disk there right now,
`registered`, `absent`, `dangling-link` or `no-link`. It is read from the filesystem for each
response and never cached, so it cannot describe an earlier task that used the same slot.
`dangling-link` is what an orphan looks like; the entry's blocker says whether its full proof
passed. A census entry's
`orphanEvidence` is `dangling-link` when its `.git` file names an administrative directory that
is gone, or `no-link` when it has no `.git` at all. Blockers are bounded sentences that never
carry a path or claim data.

#### Recovery diffs for ended managed sessions

When an operator ends an enrolled managed episode that owns a checkout, the checkout stays held.
Before the end request, history lists each owned checkout as held for guarded recovery. The daemon saves the unfinished local work as a recovery diff that the operator can restore to a
separate checkout from **Session history**. Capture itself never resets, removes or returns a
checkout; [guarded return](#guarded-return-of-ended-managed-checkouts) does that separately.
Production checkout providers do not offer guarded recovery admission, so only the isolated
test adapters reach this path today.

A resume launch receipt resolves when its lease is revoked or completed. An ending episode's
receipt also resolves when the terminal guard that claimed the lease has exited and no agent it
started remains. The claim is the lease's one use, so nothing can start from it again. The guard
completes its lease only after it accounts for every process it started, so a closed terminal, a
killed guard or a surviving descendant leaves the lease claimed with nothing left to complete it.
The guard's agent may outlive it without being adopted, while the episode still names its earlier
runtime. The guard records the PID of the agent it starts as soon as it starts it, so shutdown
first needs a complete process inventory, with births read in UTC, that shows neither that agent
nor any live process that names the conversation's native id in its arguments and started after
the lease. Every harness passes that id when it resumes, but an agent can retitle itself (Pi
reports `pi`), so the recorded PID is the identity that survives. The daemon then releases only the episode's receipt and keeps the lease and
its prepared home for inspection; shutdown still verifies the episode's runtime departure and
checkout occupancy. While the guard or its agent runs, **Session history** names its PID and
asks the operator to close the resumed agent in its terminal, then **Retry shutdown**. A guard
PID that still answers keeps the receipt held, including a reused PID and, on macOS, an unreaped
zombie. On Linux an unreaped zombie counts as exited.

Capture starts only after Phase 1's durable end request has a verified shutdown for the same
session incarnation, every resume launch receipt is resolved, and the checkout generation still
matches. An end request alone authorizes no fetch, pin, scratch write or publication. The worker
checks all three again, with the cleanup mode below and the grant's validity, when the provider's
grant arrives, before every read of the source, after each capture step and inside the
transaction that publishes the item or clean proof. A mode switched to report-only, a revoked
grant or a generation that changes while a grant is outstanding or during capture holds capture
with the reason, reads nothing more and publishes nothing. Inside each reading step the check runs
again before every Git command that can read the source or its object store, the index copy and
each working file, so a change that lands while one command runs stops the next read. That
includes commands launched from scratch that borrow the source's objects through an alternate:
the published-base fetch, its merge-base and object checks, the base-tree read and the private
checkout that proves a clean checkout's bytes. The cleanup mode is the shared
managed-cleanup mode (`src/server/managed-cleanup-mode.ts`).
`MISSION_WORKTREE_CLEANUP_PREVIEW` unset (configured) and `enforce` permit capture. Report-only
holds it, shows the reason in history and leaves the request queued. Recovery capture and
guarded provider return use the same predicate. The legacy retention window does not affect it.

The provider must then grant read-only maintenance access to the exact volume, keyed by
repository, episode, volume and checkout generation (`src/server/recovery/read-access.ts`). A
missing, stale or mismatched grant keeps capture pending with zero Git reads. The grant never
authorizes mutation.

Each attempt records its private staging path and item path before it creates anything. Capture
reads HEAD, the index and the non-ignored working files into trees in a private object store and
never writes to the source repository. It refreshes the published branch from origin into
maintenance storage. A local origin path written relative to the checkout is first resolved
against the checkout's top level the way Git resolves it, following a link before its `..`, so the
scratch fetch and a restored checkout's `origin` name the same repository. Credentials in the
origin URL are used for that fetch only: the stored URL and a restored checkout's `origin` drop an
http(s) URL's user information and any other URL's password. That branch is the upstream when it
tracks origin, otherwise origin's default branch. When the tracked upstream no longer exists on
origin, capture falls back to origin's default branch. Capture then requires one merge base. No origin, unrelated histories or an ambiguous base
holds capture with the reason. So do an unmerged index, a nested repository, an unreadable file
and uncommitted work inside a submodule, which its unchanged gitlink cannot represent. A
submodule commit recorded beyond the published base, by any unpublished commit, the index or the
working files, must be on one of that submodule's remote-tracking branches, because the item
carries only the gitlink; otherwise, or when the submodule is not initialized, capture holds.
Capture does not contact the submodule's remote: its remote-tracking branches reflect the last
fetch or push, so a commit later deleted from that remote still counts as published. An
intent-to-add entry (`git add -N`) holds capture too: a tree cannot carry that flag, so Restore
would leave the file untracked. Only a
missing or empty submodule directory counts as uninitialized. An unreadable one holds capture,
because it might contain that work.
The item is a self-contained Git repository under the state home's `recovery-diffs` directory,
outside archives, backups and logs. It holds the base snapshot, the original unpublished commits
from the base to HEAD, and commits for the saved index and the working files. The local commits
keep their own objects, so their messages, authors and order survive. Commits that history rests
on, the base and any older commit a merged side branch started from, are shallow boundaries with
full trees. Binary files, modes, deletions, staged-only edits and local commits all replay. Capture replays the item in isolation, checks all three
states and the source fingerprint again, and then publishes the item and its expiry in one
transaction. The fingerprint is read once more after the item is moved into place, so a source
edited during that last step holds capture instead of publishing an older state.

Capture reads the source repository's object format (SHA-1 or SHA-256) under the grant. The
scratch fetch, the recovery item and the clean-proof probe checkout use it, and Restore creates the
replayed checkout and its configuration probes in the item's format, so the restored commit keeps
its original object ID.

Capture and Restore never run a filter driver from the repository's or the user's Git
configuration. Every Git command that reads working files or writes an index runs with each
configured clean, smudge and process command set empty, so Git stores and writes the raw bytes.
Git still hashes working files through its built-in conversion (line endings, `text` and `eol`
attributes and `core.autocrlf`), so its trees can match while the bytes on disk differ. Capture
also records a digest of the raw working-file bytes and includes it in the source fingerprint.
A fresh checkout of the captured tree, done as Restore does it, must reproduce those bytes
exactly. That is the capture replay for a recovery item, or a private probe checkout for a
clean proof. Otherwise capture holds with the reason. Examples are a CRLF file under an
`eol=lf` attribute and a file written before its attribute was added.
Restore checks the same digest at the destination.

Capture also records the executable bit actually on disk, even when the repository sets
`core.filemode=false`. That setting would otherwise make Git treat a chmod-only edit as
unchanged. Such an edit becomes a mode change in the recovery diff, and Restore reproduces it
as an unstaged mode change. The byte digest includes each file's type and executable bit, so a
bit that Restore could not reproduce holds capture, and a later chmod makes a clean proof
ineligible.

A clean checkout at its verified published base gets a metadata-only proof with no item, link or
expiry, bound to the generation and fingerprint. The proof needs HEAD to be that base commit.
Unpublished commits that net to no change, such as a commit and its revert, leave every tree
equal to the base, but they are still unfinished work. They get a restorable item that carries
the commits, never a clean proof, and the guard Phase 3 uses refuses a stored proof whose HEAD
is not the base. Any later change, including an index-only one,
makes that proof ineligible. The recovery worker (`src/server/recovery/worker.ts`) is the one
owner of whether evidence permits a return: it answers with the held evidence or a typed refusal,
which is pending (no evidence yet), expired, unpublished commits under a clean proof, or failed
integrity (bytes missing or not matching their digest). Held evidence carries its complete
binding, including the digest the saved bytes were just verified against, and the return intent
records exactly that binding without reading the capture again. Evidence identity is one comparison,
`sameRecoveryEvidence` in `src/server/recovery/evidence-identity.ts`: the same capture, kind,
fingerprint and digest. Native and Git replay ask it through `intentBindsEvidence` against the
intent's recorded binding, or the interrupted return stays held. At every later provider boundary
(before reset, before publication, at the Git start gate) the coordinator asks the worker to
revalidate the evidence it holds (`revalidateEvidence`): still eligible, the same evidence by that
comparison, and, for a saved item, bytes on disk that still hash to the held digest. Admission and
revalidation verify a saved item through the same worker step. A native intent is reused, whether
or not the pool had already marked its slot returning, only when it binds the evidence held now. The reader
count only keeps the expiry sweep away, so the bytes are hashed again immediately before anything
destructive. The return coordinator only maps
each refusal to the hold it shows. A restart discards an interrupted attempt's staged or promoted bytes
before retrying.

**Restore** asks for a destination and creates an independent repository there with `origin` set
to the original remote. It puts a recovery branch at the original HEAD commit, with the
unpublished commits on the exact base, restores the saved index and leaves the working files
unstaged. Verification checks the HEAD commit and tree and that the base is an ancestor. The daemon replays and
verifies the result in a private directory. It then reserves the destination exclusively: it
makes an empty directory under a random private name in the destination's parent, held open, and
renames it to the destination without replacing anything there, so it knows exactly which
directory it created. If the parent no longer resolves to itself right after, only that
directory is removed again, through the held parent, and an occupant that took the path is never
touched. It then moves the checkout in with a single atomic exchange (`renameatx_np` with `RENAME_SWAP` on macOS,
`renameat2` with `RENAME_EXCHANGE` on Linux, from the daemon's native addon). That private directory is under the state home when
the destination is on the same filesystem. Otherwise it is a hidden `.mission-control-restore-<id>`
directory beside the destination, readable only by the operator. An exchange cannot cross
filesystems, so this keeps the move atomic on any volume. Before creating that directory, the
daemon checks again that the destination's parent still resolves to itself and is outside
managed checkouts, so a parent replaced by a link since the request cannot redirect replay writes. The attempt creates that directory
exclusively through its parent held open, the same way as the reservation, and records the
identity that creation proved with an empty manifest. Nothing is read back by path, so a directory
that takes the path in between is never adopted and a file put in the new directory is never
recorded as the attempt's. Replay's checkout is created exclusively in that directory,
held open: it is made under a random private name and renamed to `checkout` without replacing
anything, so replay never initializes or writes into a directory it did not create, and every Git
command in it runs only while both paths still name those directories. Replay initializes the repository with no template and
writes no reflogs, so every entry it creates is known: the captured working files and their
directories and the Git metadata its own commands write. Its private indexes go to scratch under
the state home, never into that directory, so the directory holds the replayed checkout and
nothing else. When replay finishes it records every entry of the checkout (inode, mode, size and
times) where the operator never sees it. After replay the attempt reads the directory once and
records that read as its manifest only when every entry in it is one of those, is exactly the
entry replay recorded, every file is proven to hold what replay wrote, and a second read equals
the first. The proof is read-only: the commit, index and working bytes verify, every object
hashes to its name (`git fsck --strict`), the object store holds exactly the item's objects, each
stored once, and HEAD, the branch, the shallow list and `.git/config` hold their exact bytes. The configuration is compared with one written by the same commands into a
probe on the checkout's filesystem before the checkout is written: the daemon's scratch when it
shares that filesystem, otherwise the workspace. Either is held open, and each of the two probes is
created exclusively through it under a random name; every probe Git command runs only while the
location and the probe still name those directories, so a location replaced by a link writes
nothing through it. Each probe must hold exactly what those commands create, with HEAD exactly
what initialization writes, unchanged while it is read, and the two configurations must be
identical. Only then is each removed, while it is the
directory created for it and under the per-entry removal proof. An edited probe is kept, and a
directory the operator puts in the workspace is never initialized or removed. A note added in `.git`, an added object
(even a valid one, or a second copy of one), an empty directory, an edited working file or
configuration, a file swapped for an identical copy, or any change while the proof runs keeps the
workspace unrecorded, so cleanup leaves it. Every later manifest is derived from one proven
read, never from a fresh one, including the manifest recorded when it reserves the destination. Verification writes nothing there; its scratch is a private
directory under the state home. Before reserving the destination and again just before the
rename, the attempt requires the directory and its `checkout` to still match what it recorded,
and the destination's parent, and the reservation once it exists, to still resolve to themselves
outside managed checkouts. A file added while the writer paused, a checkout replaced by a copy
or a parent replaced by a link blocks the restore, and nothing is moved. The exchange is made
between the workspace and the destination's parent, both held open and proven to be the
journaled workspace and the resolved parent, so it never replaces or unlinks what the
destination path names. It must hand back the attempt's own empty reservation and leave the
checkout in that parent, which must still be the one the destination path names. Otherwise, for
a reservation replaced by another directory or a parent moved or linked away in that instant, the
exchange is undone at once through the same two held directories, so a directory that took the
parent's path meanwhile is never reached. Both stay where they were and the restore is blocked.
When the undo cannot prove the two entries the exchange swapped are still there, it moves
neither and the restore is blocked with both paths to review. The reservation is then inside the
workspace. That state is journaled only from a read that shows the same reservation, still empty,
beside a workspace that is otherwise as journaled; a file put in it while the writer pauses keeps
the workspace unrecorded and blocks the restore. It is then removed through the workspace held
open, only while it is that reservation and empty; a directory that took its place is kept and
nothing is handed off. The reservation stops being named before it is removed,
so its inode is never freed while the journal names it, and a restart after a crash in between
recognizes it. Unnaming the reservation and journaling the swapped workspace are one update, so
no restart sees one without the other. Restart, expiry and handoff use or remove the directory only while its identity
and manifest still match. Removal deletes only the entries that read proved: a file or link while
its inode, mode, size, modification time and change time all still match, and a directory while
it is the same inode and mode and empty. Each entry is removed from its own directory held open,
which must be the recorded one. It is checked where it is, moved in one rename to a random private
name in the same directory, checked again there, and only then unlinked, so a file that replaces
it between the check and the removal is never unlinked: whatever the rename took is given its
name back. A file's bytes (a link's target) are read between two checks of every recorded field
and must still be the same after the rename, so a same-size rewrite whose times were put back in
between stays too. The removal root itself must be the directory whose ownership was proven, by
identity, both when it is opened and when it is removed. An entry rewritten in place, replaced or added meanwhile stops the removal and stays. A replaced directory, one whose identity was never
recorded, or one where anything was added, removed or rewritten, even deep inside `checkout` or
beside it, is kept whole. So is one left by a crash in the middle of a write. The restore is then
marked blocked, with the path to review. Only a durable handoff before expiry
exposes the path. Restore refuses an
occupied destination and a path inside a managed checkout or pool, checked after resolving
symlinks in the destination's parent and again after reserving it. Containment is checked by
directory identity too, so a differently capitalized spelling on a case-insensitive volume is
refused. It never writes to the original checkout. The restore route accepts only a JSON request
from a loopback origin, with a bounded body, and while the daemon is stopping it refuses new
restores (503) so shutdown drains every restore it admitted. A restart resumes an interrupted restore while the link is valid and aborts it
after expiry, removing only directories it can prove it created. A checkout already moved into
place counts as created only while its contents still match the manifest recorded at the move:
every path, including ignored files and `.git`, with its inode, mode, size, modification time
and change time. The change time catches an in-place edit whose modification time was put back,
because no program can reset it. If anything was added, removed or rewritten, the abort keeps the directory and history
shows the restore as blocked with the path to review. An abort, and a restart that would remove
an empty reservation, remove nothing through a destination whose parent no longer resolves to
itself; the restore is blocked instead. They remove the reservation through its parent held open,
only while it is the directory the attempt created and empty, with the same move-aside check, so
a different directory that took its path stays. Removing a matching checkout also deletes only the
entries the manifest check read, under the same per-entry rule, so a file written or rewritten
while removal runs stays and the restore is blocked. Verification only reads that checkout: it
compares private copies of the indexes in its private scratch directory and writes no object, so
the manifest recorded at the move stays the proof. Before verification, after it and again just
before the receipt, the handoff requires the same directory at the same resolved path, with
contents that still match the manifest. A replaced directory, or any added file, even one Git
ignores, keeps the checkout and blocks the restore, also when the deadline arrives meanwhile.
If a matching checkout cannot be removed, the restore is never recorded as aborted. What
remains is recorded for the retry only when every remaining entry was part of the proven checkout
and is unchanged, and the record is that same validated read, never a later one, so a file that
arrives after the check is not adopted. The restore then stays open with the path and reason in history, the item is
kept past its expiry, and the next sweep or restart retries the removal. A file that appears
while removal is stopped part way blocks the restore instead and is left in place. When a checkout that was already
moved into place fails verification after a restart, it is never handed off. Its contents sat at
the destination while the daemon was down, so the daemon keeps the directory and history shows
the restore as blocked, with the reason and the path to review. A new Restore to another location
still works. Settling a failed attempt as expired depends on the expiry itself, never on the
wording of a reason, so a hold that quotes a path containing "expired" is still kept as that hold.

At expiry, Restore is refused and a sweep removes the item and its pinned base, also after a
restart. History keeps an "expired" entry. A completed restore is independent and stays. An open
Session history reads recovery state on the recovery worker's clock, which decides expiry, and each
saved link reports the time it has left on that clock. The page re-reads at that expiry, measured
from the read, and at least once a minute while a link is saved, so Restore disappears without a
reload even when the browser's clock disagrees with the daemon's. The
retention period is [Recovery diff retention](configuration.md#recovery-diff-retention).

#### Guarded return of ended managed checkouts

After a recovery diff (or a verified clean proof) exists for an ended episode's checkout, the
daemon tries to give the checkout back to its provider: a native pool slot is reset and published
as available, and a disposable Git checkout is removed with `git worktree remove`. The coordinator
is `src/server/recovery/return.ts`. It runs on the same repository-serialized queue as task
cleanup, keyed by the episode and repository instead of a task, so a return and a task cleanup in
one repository never run together.

A return proceeds only while every guard holds, and each is checked again immediately before the
pool resets the slot, before it publishes availability, and before Git starts:

- A permitting cleanup mode. Report-only holds the return with a visible reason and performs no
  reset, removal, release or settlement, even when a slot already reached its final state.
- The same session incarnation's verified shutdown, with no unresolved resume launch.
- The episode still owns that exact checkout generation.
- Phase 2's evidence for that generation: a saved item whose bytes are present and unexpired
  (held present for the whole return), or a clean proof. The checkout's fingerprint must still
  match it. An expired diff never hands the checkout to the legacy retention sweep; it stays held
  until fresh verified evidence exists.
- Provider write exclusion for that generation (`src/server/worktrees/write-exclusion.ts`): nothing
  but the maintenance worker may write to the checkout, including through files and mappings that
  were opened before the fence, until the next tenant receives it.
- For a disposable checkout, also: Git still registers it at its path and it is not locked, no
  merge, rebase, cherry-pick, revert or bisect is in progress, it holds no ignored files and no
  submodule or nested repository, and no process is using it. A clean proof additionally requires
  a clean status and uses ordinary non-forced removal; only a saved item may force, and a Git
  refusal is never retried with force. The branch is always kept.

Before the first destructive command, the coordinator writes an intent (`managed_return_intents`)
naming the exact lease or Git registration, the fingerprint, and the evidence that authorized it.
A native return publishes availability and an immutable release receipt
(`managed_release_receipts`) in one transaction. The receipt is keyed by pool, slot, lease, owner
and generation, so a later tenant of the same slot never satisfies or overwrites it, and a replay
settles from the receipt without touching the slot. The pool's own startup reconciliation leaves a
slot that a managed intent is returning to that intent. When report-only or a failed guard stops a
native return after its final verification, the slot stays unavailable; a later permitting pass
finishes the accounting without another reset. Write exclusion ends with each attempt, so nothing
establishes what was written to a slot between an interrupted reset and its replay. A replay
therefore resumes only as accounting: it publishes the slot only when it is already clean at the
recorded target, with no lease output left to delete. Otherwise the slot stays
unavailable, every file in it is kept, the return is held, and the recovery link keeps restoring
the pre-reset state until it expires. A slot that released this lease without this obligation's
receipt is held for inspection and its current tenant is left alone.

A disposable removal records its Git worker's process group before Git can start: the worker
waits for a signal that is sent only after that record is durable, and exits without starting Git
if the daemon dies first or the record cannot be written. A worker that exits after its group is
recorded but before the signal closes its pipe; the failed write fails that return, never the
daemon, and Git does not start. A failed record or a closed gate leaves the intent authorized and
the path reserved, and the return is held with the failure until a retry. On restart, nothing is retried, settled or allocated at that path until
that process group has provably exited. The coordinator then reads what Git and the filesystem
hold. A path that is gone and unregistered settles once, provided the original administrative
registration is gone too. Gone is proven with `lstat`, right after Git and on replay: a dangling
symlink or any other entry left at the path is present, and a lookup that fails for another reason
holds; a checkout that was moved away, and that Git still registers elsewhere,
is held and kept as it is. A successful Git exit is not enough on its own: a path whose directory
is gone while Git still lists its registration is held, whether Git just reported the removal or a
replay finds it later, and so is a removal whose registrations cannot be read to confirm it. Paths are compared under their
symlink-resolved spelling, resolving the nearest existing parent when the directory itself is
gone. A registration is identified by its administrative directory's device, inode and birth
time, because a filesystem such as ext4 gives a removed directory's inode to the next one at
once. A different registration at the path,
with the original administrative registration provably gone, also settles once and the
replacement is never touched. Where the filesystem reports no birth time, or reports its change
time in its place, the birth time is not trusted: an equal identity proves nothing and a
same-inode directory is not proof of replacement, so replay holds the checkout instead of
resuming or settling the removal. Files that remain at an unregistered path are kept, and the path
stays reserved, until someone identifies them. When Git still registers the original checkout,
the removal resumes only if its fingerprint still matches the one the intent recorded. Any change
since authorization, including files a partial removal deleted or contents written before Git
started, is held: the original evidence covers only what the checkout held then, so every
remaining file stays in place, nothing is recaptured from it, and a saved item keeps restoring the
earlier state until it expires. While a removal intent is open, a new disposable checkout cannot be
created at that path, under either its configured or its symlink-resolved spelling.

Every Git command of a disposable return, the preflight reads (the registration listing, status
and index) and the removal itself, runs with the repository's fsmonitor, hooks and automatic
maintenance disabled on the command line, as the recovery reader's are. A non-forced removal runs
its own cleanliness check, so this covers that check too: nothing the repository configures can
write after verification. Git filter drivers cannot be switched off that way, and reading the
checkout's fingerprint already asks Git to hash its files through them. So before the first read on
every return path, including native replay before the pool inspects the slot, the coordinator
reads the configuration that applies to the checkout as NUL-delimited records (reading it runs
nothing; a value that spans lines stays one record). When a driver has a nonblank
`filter.<driver>.clean`, `smudge` or `process` value, it then lists the checkout's tracked and
unignored files (`ls-files`, which runs no filter) and asks `check-attr` which driver each one
selects. A checkout where any file selects a configured driver, or where the configuration, the
listing or the attributes cannot be read or parsed, is held in place before any intent or removal,
so a filter can never write bytes the recovery item does not cover. A driver that is configured
but selected by no file, such as a globally installed Git LFS in a repository that does not use
it, never runs and does not hold.
A checkout of either provider whose index lists a gitlink is refused from the index alone before
it is inspected, because inspecting it would run `git status` inside an initialized submodule
under that submodule's own configuration. Both checks form one preflight,
`gitInspectionHold`, that runs before fingerprinting and before native replay lets the pool
inspect a returning slot.
Verified shutdown for an end obligation has one owner,
`endObligationShutdownVerified` in `src/server/managed-episodes.ts`, which both recovery capture
and guarded return ask. Ownership is judged per checkout: the task must still be the episode's, the
generation must still be reserved, and the task must bind that generation at that path.

Settlement marks the checkout returned, retires its intent and receipt, clears the task's record
of that checkout, and gives up the reserved path so the next tenant can enroll there, in one
transaction. The task's record is cleared only while it still names the returned generation: a
replacement the task now binds at the same path keeps its record, and the old obligation still
settles. Each checkout of a multi-repository episode returns or holds independently.

**On ordinary storage every return is held.** A shared local filesystem cannot block writes
through a file descriptor that was already open, and neither a path lock, a rename, an occupancy
scan nor a final rehash can. So the production adapters refuse write exclusion for native pool
slots and disposable checkouts, Session history shows the checkout as held with that reason, and
the checkout, including any late write, stays exactly as it was. The adapter returns only the
storage refusal; the return coordinator (`src/server/recovery/return.ts`) adds the next steps, so
a provider never carries recovery instructions. Those steps say that anything written after the
session ended exists only in the checkout: stop whatever still writes to it, then inspect it and
keep any later changes before removing it by hand. A saved recovery diff is described as a
snapshot from when the session ended, to restore only when that earlier state is needed; a
checkout that held no unsaved work has no diff to fall back on. **Retry return** rechecks every guard. It first lets any pass already in progress
finish, so a hold that pass records cannot suppress the operator's attempt, then attempts that
episode's checkouts alone and answers when they have been tried. A held return is retried on a
schedule as well, so open Session history keeps refreshing while any return is pending or held. Because no provider passes this capability,
admission of checkout-owning managed episodes (`src/server/worktrees/episode-admission.ts`) stays
closed in production; capacity is not reclaimed for them. A provider qualifies only with a passing
probe bound to its backend and storage configuration, run on the real deployment, such as a pool
slot volume attached exclusively to one isolated guest and reattached only to the maintenance
worker for return.

#### Orphaned task checkouts

A disposable Git task checkout is **orphaned** when Git no longer recognizes it. Re-cloning the
main checkout leaves every one of them with a `.git` file that names
`<repo>/.git/worktrees/<taskId>`, an administrative directory the new clone never registered.
Every Git command in such a checkout fails, so the ordinary activity probe answers unknown and
the checkout would be held with `git rev-parse exit 128`. Retention therefore adds one narrow,
positive finding modelled on [orphaned slots](#orphaned-slots):

- The checkout's provider is `git` and its path is exactly the task's slot path.
- The path resolves to exactly itself, with no symbolic link at the slot or in any parent.
- Its `.git` is a regular file whose administrative directory does not exist, sits in the
  recorded repository's own `worktrees` directory, and has the name Git gives this slot's
  checkout. A link naming a sibling task's administrative directory is not this task's orphan.
- A `git worktree list` of the recorded repository answered and does not name it.

A link into another repository, a `.git` directory, a missing `.git`, a symbolic link, or any
read that fails is never orphaned, and the checkout is held with a bounded reason. Everything
else the retention clock already requires still applies: the task is terminal and no longer
owned, and no tracked session, lease, reservation or process is using the checkout.

No Git proof is possible inside an orphan, so the daemon proves from other read-only evidence
that nothing unrecoverable is there. It builds a throwaway bare repository under the system
temp directory that borrows the recorded repository's objects through `objects/info/alternates`,
reads a commit into a throwaway index, and compares the checkout with it. Only the work-tree
column and untracked files count; the index column describes the scratch repository, not the
checkout. The user's repository is never written.

1. If tracked and non-ignored untracked content equals the task's recorded `baseSha`, the
   checkout is provably disposable.
2. Otherwise, if the daemon recorded a **merged** pull request for exactly the task's branch in
   that repository (a record with no branch proves nothing), the content is compared with that pull request's recorded head commit. A head the
   repository lacks is fetched from its `origin` into the scratch repository, never into the
   user's. An unreachable host, a missing head, an unrecorded head or two different merged heads
   hold the checkout.
3. Anything that matches neither is local-only work: modified tracked files and untracked files
   such as a stray `report.html`, `evidence.csv` or script. These are never deleted silently.
   The same required-archive step task return uses publishes them as a
   [`checkout` archive](archives.md) and verifies the bundle again at the provider boundary. If
   the archive cannot settle, the checkout is held with that blocker and retried with backoff.
   Deleting that archive from the library before the checkout is removed holds it too: the
   daemon never recreates a bundle an operator deleted. At the delete itself the local-only set
   is computed again from the exact bytes about to be removed, and the delete runs under that
   set's archive lock after re-verifying the bundle and every file's digest, so a delete
   requested while the checkout is being removed waits until the removal has finished. Files
   under dot-prefixed directories such as `.github` are stored at an escaped bundle path and
   keep their original path in the manifest.

A tracked file missing from the checkout does not hold it: its content is in the proof commit.
A clean status is not trusted for a tracked path with the `ident`, `filter` or
`working-tree-encoding` attribute, because those conversions can make different bytes compare
equal (`ident` turns `$Id: anything $` into `$Id$`). Such a path's raw bytes are compared with the
commit's blob, and a difference is local-only work. A missing or unreadable base commit,
submodules in the proof commit, a nested repository, a symbolic link or special file among the
local-only paths, and a path that is not valid UTF-8 all hold.

Ignored files follow a deliberately different rule from registered checkouts. A registered
return holds on any ignored file, because it has no cache-disposal policy. An orphan cannot be
recovered any other way, so it tolerates ignored entries inside directories named
`node_modules`, `dist`, `.build`, `test-results`, `.evidence` or `.pipeline`, or whose name starts
with `.tmp`, at any depth, after walking each such directory without following links: a nested
repository inside one, whether a `.git` entry or a bare repository's own `HEAD`, `objects` and
`refs`, is not regenerable output and holds the checkout. Every other ignored
entry, such as `.env`, still holds it. As for registered checkouts, ignored content never moves
the retention clock; it holds the delete.

Removal deletes the exact slot directory, because `git worktree remove` cannot remove what Git
does not know. Under the retention claim, the daemon proves the orphan again, remembers the slot
directory's identity (device and inode), requires the exact content digest the claim was taken
against with no ignored file outside the regenerable directories, and checks process occupancy.
It then renames the slot, atomically and within its parent, to a private name, so nothing can
reach it by the slot path any more, and requires that what moved is the very directory it
proved rather than a byte-identical copy swapped in. On that set-aside directory it checks
occupancy, re-reads the content against the claimed digest and the ignored-file rule, and
requires the same `.git` link naming the same administrative directory. It then computes the
local-only files from those bytes and holds their archive as described above. Under that hold
it checks occupancy, re-reads the content and the ignored-file rule once more, checks occupancy
a final time, and deletes the directory. The task then releases the checkout and
the ledger row finishes through the ordinary claim and complete flow. A checkout that is
already gone, for example removed by hand, completes the same way with nothing to delete.

Any refusal, and a delete that fails part-way, renames the directory back to its slot first, so
a file written or a directory swapped in during these checks is never deleted and the task keeps
tracking whatever remains. If even that rename fails, the directory stays beside the slot under
its private name, and the slot is not treated as already gone while it is there: the task and
its ledger row are held with that blocker until the operator resolves it. Manual **Clean up**,
**Cancel** and **Delete** keep their own rules.

One residual is accepted: a writer that process occupancy cannot see - one holding a descriptor
it opened before the rename, or one that writes and exits during the final occupancy sample -
inside a directory reachable only by its private name.

**Terminal homes proved absent.** Retention also holds a terminal task while its terminal home
is present or its absence cannot be verified. A home with no `terminal_resource_id`, or one
whose multiplexer cannot be read, can never pass `homeAlive`: a title cannot identify a
resource, and a title miss after a rename must not undo `killHome`'s refusal. Such a home is
also treated as absent when the backend that recorded it positively answers that
its server is not running and no process of that backend runs for the current user. tmux must
report `no server running` for its default server, and Herdr's own status must report the
server stopped. Only then can no session or pane of any name carry the home. A backend that
cannot answer, a running server, any process of that backend, an emulator-axis home, and a
legacy home with no recorded backend all stay held, as before.

`MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` evaluates both classes from local objects only.
It records what it would do, such as
`report only: orphaned checkout would be removed after archiving 2 local-only file(s)`, and
never archives, fetches or deletes.

#### Pool slots of finished tasks

A native pool slot is a shared, bounded resource. Holding one for a finished task through the
whole retention window starves the pool: with ten slots, ten tasks that ended days ago leave
every new dispatch to fall back to a cold disposable worktree, and those are then held for the
same window. Retention therefore returns a finished task's slots sooner. It applies
only to a terminal task (done, failed or cancelled) whose every checkout is a native pool lease.
A task that also holds a disposable or Treehouse checkout waits for the ordinary retention window
for all of them. Each checkout then uses its provider's retention rules.

**What a slot's return keeps.** The allocator resets the slot to the remote default, deletes
[lease output](#lease-owned-slot-state) and keeps the prepared layer. The previous occupant's
branch ref stays where it was. Retention can return a slot with ignored files, including an
installed `node_modules`.

**Early return.** Once the daemon has verified, as for any retention clock, that the last
tracked user has left, it proves each slot read-only and right now:

- no tracked change, no untracked file that is not ignored, no unfinished merge or rebase, and
  no hidden index flag;
- no process in the slot and no live terminal home;
- every commit published: reachable from a ref of `origin` after a fresh fetch, or exactly the
  head the daemon recorded for a merged pull request on the task's branch. The second case
  covers a squash merge whose branch was then deleted, which leaves the commits on no `origin`
  ref at all.

A task that passes is claimed at once, with no window to wait out, and returned through the same
guarded reclaim as any retention cleanup, which proves everything again before it resets. A task
that does not pass is left exactly as it was: no claim is taken, no backoff is recorded, and its
deadline is the one it earned. The proof runs when a task reaches a terminal state or a session
leaves, a few seconds later and coalesced, as well as on the six-hourly pass, so a slot goes back
when its task ends and not up to six hours after.

**After the window.** When the deadline arrives and the slot still holds local work, retention
no longer holds it for ever. In order:

1. Retention archives tracked edits and non-ignored untracked work in a verified `checkout`
   archive in the [library](archives.md). It skips [verified env copies](#env-files) and
   untracked paths the pool can prove will survive return.
2. The activity guards that already bracket the provider, which hash the content of every
   modified and untracked file, confirm nothing changed since the claim's probe.
3. The allocator resets the slot, while the library holds the archive present and re-verified.
   An operator's delete of that archive waits until the reset has finished, and an archive that
   is gone or no longer holds the files stops the reset before it starts.

Commits are not archived: they stay on the slot's branch, which the reset keeps. A slot whose
unpublished commits are on a detached HEAD is therefore held, because after the reset nothing
would reference them. Also held, with a bounded reason that becomes the row's blocker: an
unresolved merge conflict, a nested repository, a symbolic link or special file that needs
archiving, a path that is not valid text, a file past the read limit, staged content that is not
also what is on disk (staged and then edited, or staged and then deleted), and a process in the
slot. A refused or failed archive resets nothing; the failure is retried on the ordinary 1 hour, doubling
to a day, schedule.

**While [automatic worktree cleanup](#automatic-worktree-cleanup) is on**, the window no
longer returns a slot over work that fails the sweep's proofs. At the deadline every native slot
must pass the same proof as an early return: clean, and every commit published against a
refreshed `origin`. A slot with local work or a local-only commit, even one on a named branch, is
held where it is, with nothing archived or reset, and the reason becomes the row's blocker and
the sweep's **needs you**. The deadline stays where it is, so publishing the work, or returning
the slot from Settings, lets it go. With the preview off, the archive-and-reset above applies.

The window is the one every task has: it starts at the verified departure, and a change to the
slot's Git-visible state starts it again. Two things never change. A disposable checkout with
local work is still held, and `MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` still returns,
archives and fetches nothing. Manual **Return** and **Destroy** keep
their own previews and acknowledgements.

### Check leases

A [Workflow check](workflows.md#workflows-and-personas) runs a build in an isolated worktree of its
own, pinned to the exact commit the run captured. New attempts acquire a native slot under
owner `check:<attemptId>` and persist the allocator's random lease ID before the supervisor
gate can release. A disabled repository or a positive native refusal uses a throwaway detached
Git worktree, still runs the configured command, and removes the tree afterwards. An ambiguous
native acquisition fails closed and never attempts a second provider. The gate never passes
merely because worktree allocation is unavailable.

A check has no session or task row standing in for its lifecycle. Its durable check row,
just-acquired pin, supervisor identity, process-group recovery, retries, and verdict rules remain
authoritative above the generic slot record. Cleanup first proves the process group empty, then
conditionally returns the exact native lease. A missing, stale, occupied, or uncertain lease is
kept for startup or maintenance reconciliation rather than guessed away. Native check leak
reclamation runs on the native maintenance cadence after slot startup reconciliation.

Check lease startup reconciliation does not hold the daemon back from listening. It pins every
live lease's tree synchronously, and a durable row keeps its tree while the pass runs: a native
slot stays leased to it until its return, and a Git fallback tree's path names its own attempt.
It then resolves each row in the background. Each release runs Git against the tree, and returning a
Git fallback tree removes the whole checkout, which takes a while for a large repository; a
failure is logged and retried by the next maintenance pass.

Git fallback trees of one repository create, read and remove their worktree registrations one
call at a time. Git does not lock its registration metadata, and `git worktree add` or
`git worktree list` can fail on a registration another check is removing at that moment, which
would leave the second check's lease unresolved. Pinning, the dependency claim and the Command
itself still run concurrently.

#### The dependency claim in a check lease

A check lease runs the pool's [dependency claim](#dependency-claims) under the same rules as a
task lease: the same steps, environment, deadline, fingerprint skip and final proof. The cold
fallback runs the same claim against its throwaway tree once that tree is recorded and pinned. It
runs whenever the repository's settings carry a claim, even with native pooling off, because the
claim describes the repository's dependencies, not the pool. The claim is looked up by the
repository's Git common directory, read from Git when the pool cannot identify the repository,
for example one whose metadata is relocated. A lookup that fails is infrastructure and the tree
is removed. Only settings that were read and carry no claim let the command run without one.
That tree has no slot row, so it has no recorded fingerprint, is always cold, and runs every
step. The final proof applies to
a claim that succeeded: a step that rewrites a tracked file, leaves an untracked file Git does
not ignore, moves HEAD or attaches a branch leaves a tree the command is never run in. A claim
that failed is reported as a dependency failure with its tail even if it also dirtied the tree,
because the tree is removed either way.

**A failed claim does not run the check's Command.** The tree goes straight back to the pool, or
is removed, before the attempt reports anything, and the attempt records a dependency failure
with the claim's output tail. Who owns the failure is decided by the claim's fingerprint paths:

- If any blob matching them differs between the check's head and its merge base with origin's
  default branch, the change owns it. The check **fails**,
  with the claim's tail as its output and a note naming the failing step and the changed inputs.
- If none differs, it is **infrastructure**, for example a registry outage or an expired token.
  The engine retries it as the same execution, up to its usual three attempts, and then blocks
  the run with `infrastructure_error`. The reason carries the tail.
- A claim with no fingerprint paths cannot trace a failure to the change, and neither can a
  merge base that cannot be read, so both count as infrastructure.

A failed claim never spends the Command's run budget, whichever way it is decided, because the
Command did not run. The comparison reads both trees from objects in the main checkout, never
from the worktree, and measures from the merge base rather than the default branch's tip, so a
lockfile the default branch changed after the branch was cut is not blamed on the change.

**How many checks run at once.** The daemon runs at most `checkConcurrency` check commands at
once across every run (Settings > Workflows > Check concurrency, default 2, range 1 to 16). A check
beyond the limit is admitted, in the order it asked, as soon as the limit allows another to start. The limit is read live: a raise admits waiting checks within a second, and a
lowering lets running checks finish before it holds new ones. A CodeRabbit review is not counted
and takes no slot, because its work runs on the vendor's side. It is decided, run and retried
without waiting for a slot, so a review skipped for a missing `.coderabbit.yaml` settles at once
instead of queuing behind another run's test suite.

**The check slot while claiming.** A counted check holds one of those slots. An attempt whose
claim runs gives its check slot up for as long as the claim runs, and takes one again before
anything else runs in its tree. A claim that may run for hours therefore never keeps another
check queued, and another check runs while the others claim. A claim skipped on a matching fingerprint
keeps its slot throughout. The order of the checks and the run-budget reservation taken before
the lease are unchanged. A CodeRabbit review installs and runs nothing from the tree, so it takes
its tree without a claim at all.

**Timeouts.** The Command's own timeout starts when it spawns, after the claim, so claim time
never counts against it. A slow install ends under the claim's own `timeoutMinutes`, as a
dependency failure, never as a timed-out check.

**Cancel.** Cancelling a run, including through archiving or replacing its binding, stops the
claims of its running attempts, in a pool slot or a fallback tree alike. That includes an attempt that has not reached its claim yet, for example
one still resolving its commit or resetting its slot: its claim stops before its first step the
moment it registers, and an attempt cancelled before it reaches its lease takes no worktree at
all. A stopped claim settles as a failed one: the slot records `failed` and goes back to the
pool, and the attempt is recorded as cancelled with the run. An attempt cancelled while it waits
to take its check slot back after its claim returns its tree and spawns nothing. A check command
that already spawned is not signalled by a run cancel; its result is recorded as audit-only.

#### Historical Treehouse check rows

Rows that already record provider `treehouse` keep their exact provider authority and
`mission-control-check-<attemptId>` holder. Check recovery runs on the native maintenance cadence
even when there are no native pools. It keeps the row and pin on every unreadable, unverifiable,
foreign, dirty, occupied, or conditional-return failure. Only an exact persisted lease ID and
matching holder can reach the compatibility return described above. No check code can acquire a
new Treehouse lease.

### Running a check command

This is what a [Command node](workflows.md#command-nodes) does once workflow Commands are
allowed and you grant the repository, which is the gate that ships closed. New installations
ship Commands allowed; a machine whose workflow settings were stored before that switch
existed keeps them off until you turn them on, and **Settings -> Workflows** is where either
one says which it is. What a Command does with your machine is worth stating plainly before
you grant a repository.

**Workflow Commands run on Linux and macOS.** On any other platform one reports Not run and
passes. That is not an oversight: the daemon has to be able to prove afterwards that a
command and everything it spawned is gone, before it hands the leased worktree back to the
pool. It does that by recording *which exact process* the supervisor was and asking the
operating system about it later, and neither Node nor any portable API answers that question -
it is read from `/proc` on Linux and from `ps` on macOS. Somewhere it cannot be read, a check
could be started but never proven finished, so the daemon declines to start one at all.

The recorded identity is a **composite**: an operating-system start time *and* a short digest
of the supervisor's command line, which carries the attempt id. The start time alone is not
enough, because the finest value either platform will tell us is whole seconds on macOS, and
process ids get reused - two different processes born in the same second would compare equal,
and the daemon would signal a stranger's programs believing they were the check's. Pairing it
with a command line that only one supervisor ever bears makes that vanishingly unlikely
instead: a false match would need the same reused pid, in the same second, running the
daemon's own supervisor, for an attempt only one supervisor is ever created for.

The command line is stored as a truncated SHA-256 rather than in full, because the raw line
carries a few kilobytes of the supervisor's own source and this value is written to a durable
row kept for audit. Only equality is ever asked of it, and equal command lines digest equally,
so the digest answers the same question in a fraction of the space - at the cost that the
guarantee is now collision resistance rather than a literal comparison. That is a trade worth
naming rather than glossing: it is not a proof, it is a very good bet, and the durable lease
row and startup recovery are what make a wrong bet recoverable rather than silent.

What a Command gets:

- **An argv, never a shell.** `&&`, `|`, `;` and `$(…)` reach the command as ordinary
  arguments, so there is no string for a repository's configured command to break out of.
- **The submitted content, in a pooled worktree**, not your own working copy - so a check never
  sees, and can never disturb, whatever you have open. A clean submission is checked at its
  captured commit. An uncommitted one - a ship task hands its work over before it commits - is
  checked at its *review snapshot*: the capture writes the complete tracked and nonignored
  worktree as a commit parented on HEAD, through a temporary index, and names it
  `refs/mission-control/workflow-reviews/<commit>`. No branch, index or file in your checkout
  moves, and the ref is pruned 30 days after capture. The tree is `reset --hard` to that exact
  commit. Native pool slots keep their [prepared layer](#lease-owned-slot-state) and delete
  ignored lease output before handing the slot out. The pool's [dependency claim](#dependency-claims)
  makes the layer current for the requested commit before the command runs. A subdirectory
  command runs in that subdirectory of the leased tree.
- **A trimmed environment.** The daemon's auth token is removed, along with any variable that
  overrides where its state directory lives and anything whose name reads like a credential
  (`…_TOKEN`, `…_SECRET`, `…_PASSWORD`, `…_KEY`, `…_CREDENTIALS`). `PATH`, `HOME`, `SHELL`, the
  locale and proxy variables and everything else a build needs are passed through. This stops a
  credential being *handed* to a check; it does not hide the daemon's default state directory,
  which sits in your home folder and which anything running as you can find whatever the
  environment says. make's recursion state (`MAKELEVEL`, `MAKEFLAGS`, `MFLAGS`, `MAKEOVERRIDES`)
  is removed too, so a daemon started under `make start` still runs each Command as a top-level
  make rather than as a sub-make carrying the parent's flags and jobserver descriptors.
- **A closed stdin**, so a command that stops to ask a question fails immediately instead of
  hanging until its timeout.
- **Bounded output.** The combined last 4,000 bytes remain inline because a failing build's
  useful lines are usually last. Separately, each attempt retains up to 2 MiB across stdout
  and stderr, and a workflow run retains at most 64 MiB of Command bodies. The daemon keeps
  draining after either cap, so log volume never terminates an otherwise healthy command.
  Run detail reports retained, observed, and dropped byte counts and reads each stream through
  a 64 KiB paged route. That reader remains available when timeout, signal, or cleanup failure
  leaves the attempt with infrastructure state and no check verdict. Storage failure is explicit
  and does not change the process verdict.

**This is not a sandbox, and the trimmed environment should not be read as one.** A check
command runs as you, with your filesystem access. Removing the token narrows what a build can
reach *back into*; it does not confine what it can do generally. That is why a repository must
be allowlisted before any of this happens - the allowlist, not the environment, is the boundary.

When a check is cancelled or times out, the whole process group is signalled: `SIGTERM` first,
then a few seconds' grace so a test runner can flush its output and clean up its own temporary
files, then `SIGKILL`. The daemon then keeps asking until the group is actually empty before
returning the worktree, because a build that leaves a server running behind it is common and
the leader exiting proves nothing about its children. A group it cannot prove is empty keeps
its lease rather than handing back a tree something may still be writing into. Test commands
get sixty minutes before this teardown begins; other Command slots keep the ten-minute default.
Library can configure a slot from one minute through two hours. The chosen value is frozen for
the attempt, and a timeout remains retryable infrastructure rather than a failed-code verdict.

**A daemon shutdown skips the grace and goes straight to `SIGKILL`**, deliberately. Stopping
Mission Control mid-build would otherwise wait out the rest of the command's timeout - up to
sixty minutes for one test suite - and the output a grace period buys is output nobody is left to
read, because the attempt ends as an infrastructure failure rather than a verdict either way.
The daemon still waits for the group to be proven empty afterwards, so the worktree goes back
to the pool on the way out; stopping a daemon with a check running takes well under a second.

**A check whose worktree cannot be accounted for does not report a verdict**, whatever its
command exited with. A group that will not go away, or a return that failed, means the gate has
not been shown to have run against the commit it claims - so it is recorded as an infrastructure
failure instead, the run blocks and says so, and it clears once the lease is reclaimed. The
command's own exit code is kept in the reason, so you can still tell "the build failed and then
cleanup broke" from "the build passed and then cleanup broke". A native slot's [proved run](#proved-check-results) reports its own result through a hand-back failure.

## Lease-owned slot state

A native pool slot keeps only its prepared layer between leases. Each lease owns the remaining
ignored output and gives it up when the slot returns.

**Upgrading from the ignored-file sweep.** Previously preserved native files are in
`<pool>/.ignored-evidence/<timestamp>-<uuid>/`, under the repository's pool in
`MISSION_HOME/worktree-pools`. Each batch keeps the original relative paths. Existing batches
stay on disk after upgrade, and their seven-day automatic expiry ends. If a preserved absolute
symlink still points into the old checkout, find the batch manifest in the slot's `ignored_sweep`
log entry. To locate a moved target, replace the checkout prefix recorded in `absoluteLinkSource`
with the manifest's `evidence` directory, keeping the rest of the link target's path.

A slot holds two kinds of ignored content:

- **The prepared layer.** What the pool's **Setup argv** and dependency claim produced, recorded
  by path once both succeed, plus any ignored path that a saved **Preserved dependency paths** glob
  names, such as `.next/cache` inside an ignored `.next`. It is kept while the claim fingerprint
  matches and is never walked.
- **Lease output.** Ignored output that falls outside the paths the pool keeps, from task,
  manual and check leases alike. Examples include build output such as `dist` and `.next`, caches
  such as `.yarn`, dependencies a check command installed, and `.evidence` folders. At return and
  before reuse, cleanup deletes whole entries as Git lists them. When an entry contains a path
  to keep, cleanup opens only the directories along that path.

Deciding what to delete therefore reads only the entries Git lists, the directories on a kept
path and the system's mount table, never the files inside a dependency tree, so no observation
budget can run out on a large install. The deletion itself, `rm -rf` of each whole entry, still
removes every file it deletes, and that part of a return grows with their number. A volume
mounted at or below an entry to delete refuses the whole deletion before it starts, and the slot
is quarantined with nothing deleted. A check whose command runs `yarn install --immutable`
and recreates a 141,000-file `node_modules` and a `.yarn` cache returns its slot available on
every attempt. A new dependency package never needs a marker or an allowlist.

On acquisition, the pool deletes the previous lease's output and checks the layer. It then copies
eligible [env files](#env-files) from the main checkout and lists the slot's ignored entries. After
setup and the claim run, the slot's ignored entries are listed again.
The new layer is the previous layer that still exists, plus what appeared between the two
listings, plus the paths matching **Preserved dependency paths**. Cleanup at acquisition and
return checks the saved paths before deleting ignored output. A matching ignored path survives
even if it is missing from the layer record, including during an upgrade or when it first appears
during a lease. A rule naming a directory also keeps ignored entries inside it when the directory
contains tracked files. The pool checks saved paths before checkout, so they survive even when
the next commit no longer ignores them. If checkout would replace a saved path with tracked
content, the pool refuses the reset and leaves the saved files in place.
Enter one repository-relative glob per line under **Preserved dependency paths**.
Wildcards match within one path segment and skip leading dots. A matching directory keeps its
contents.

The layer repairs itself without a person:

| What happens | What the pool does |
| --- | --- |
| A commit changes the lockfile or another fingerprint path | The next lease based on that commit computes a different fingerprint, so its claim reinstalls. |
| A reset can replace a path in the layer or change the ignore rules that protect it | The pool clears the layer record and claim fingerprint before the reset. Cleanup keeps configured preservation paths, and the next lease runs setup and the claim again. |
| A reset removes, renames or changes the mode of a tracked path, redirects a tracked symlink, or changes a submodule reference | The pool also clears the layer and claim fingerprint. A link in the layer can point anywhere in the checkout, so a tracked change like renaming an executable can break the link. The pool uses Git's change metadata for this decision. |
| A recorded layer path is missing | The layer is cleared around configured preservation paths before the claim runs, then its output becomes the new layer. |
| The claim fails | The layer is cleared around configured preservation paths and the current lease's env copies, and its record is dropped. The lease carries the claim warning, and the next lease installs again. An install failure does not quarantine the slot. |
| The record is unknown, as in a slot from an older installation | Cleanup keeps configured preservation paths. Setup and the claim run again and a fresh layer is recorded. |

A lease that changes the layer without a committed fingerprint change leaves that change for the
next lease with the same fingerprint. That includes a lease that edits the lockfile and reinstalls:
the return resets the lockfile, but the recorded fingerprint still matches it, so the next lease
skips the claim and inherits the other install. **Rebuild layer** clears the install around
saved preservation paths.

Settings > Worktrees lists each slot's layer. **Rebuild layer**, on an
available slot holding no lease, previews and then clears its layer around the current
**Preserved dependency paths**. Clearing the layer record makes the slot's next lease run setup
and the claim again. The pool first proves the slot is registered at its exact physical path.
It refuses to remove a layer path holding a tracked file or a mounted volume.

Before deleting anything, the pool checks each entry with `lstat` and the mount table. An entry on
another volume, a volume mounted anywhere below an entry, or a symbolic link where a directory
holding a layer path should be, holds the slot as a `state`
quarantine with nothing deleted. A deletion that leaves lease output behind is an `observation`
quarantine, which reconciliation recovers once every check passes. A symbolic link entry is
removed as a link and its target is never followed. A finished task's retention archive covers
local work and follows the [env-copy rules](#env-files). It skips untracked paths that a saved
preservation rule will keep, including paths Git stopped ignoring. Before checkout the pool
rechecks the target commit, saved rules, env copy record and omitted paths. If a saved
dependency path omitted from the archive has been staged, the pool refuses checkout
and keeps the lease active. It verifies that cleanup will still keep saved paths before
deleting lease output.

If a retention check stops a lease-owned return after checkout but before Git clean, the
slot stays unavailable. A retry checks archive coverage, access and ownership before Git
clean and requires the original env copy record and the same detached commit. It finishes
the clean without repeating checkout. The pool remembers saved paths omitted from earlier
archives through ignored-output cleanup, even if Git now ignores them. If a saved rule no
longer protects one, cleanup stops. An accounting-only retry leaves the files in place.

### Self-healing slots

A slot whose state cannot be proved is rebuilt when ownership and occupancy checks allow it.
Maintenance removes its Git registration and checkout, then provisions a replacement in the
background. This applies to old uncategorized quarantines as well as current ones.

- **When.** Maintenance runs the rebuild right after its reconciliation pass, every
  `MISSION_WORKTREE_SWEEP_MS` (five minutes by default), one slot at a time per pool. Reconcile
  no longer reports such a slot as needing operator action. An `observation` quarantine keeps its
  own automatic recovery first and is rebuilt only if it is still quarantined 30 minutes after it
  entered quarantine. If the record has no start time, the delay does not apply.
- **What it proves first.** The removal runs every check **Destroy** runs, under the slot lock:
  the pool marker, the exact slot path, the Git registration or a proved orphan, and no domain
  owner still referencing a lease on the slot. A check lease whose row has settled is stale and
  is cleared; a manual lease is its operator's and is never cleared. Process occupancy must be
  known and empty, so a rebuild never runs beside a process and waits for it to leave. An idle
  slot with local work written after its lease returned stays quarantined. The operator can save
  the work before using **Destroy**, and new leases can use other slots. An abandoned check lease
  can be rebuilt without observing the remote, as a return would discard its files. Removing a
  slot crosses mount points, so a slot with another volume mounted at
  or below its path is never rebuilt, and neither is any slot while the mount table cannot be
  read; such a slot stays quarantined for an operator's **Destroy**. The mount table is read
  under the slot lock, after the removal's Git checks and just before it commits to removing the
  slot, so a volume mounted while the rebuild waited still refuses it. A task's slot rebuilt
  after its archive is captured follows the same rule.
- **Replacement.** A `warm` lease on a new slot, with the pool's setup and dependency claim,
  returned straight away through the ordinary return, so the pool regains a warm, available slot.
  Ordinals are never reused, so the replacement takes the next ordinal. Replacements are made one
  at a time per pool, and every rebuild is owed one: a rebuild while a replacement is running
  is replaced after it. What a pool is owed is recorded on the pool before each rebuild
  removes its slot, and paid back if the slot is not removed, so neither a restart nor a crash
  during the removal loses a replacement; at worst it leaves one extra owed, which the pool's
  maximum caps. A replacement that fails before its slot exists, such as a worktree
  that cannot be created or a repository that cannot be identified, stays owed and is tried
  again on the next maintenance pass, after a restart included. So does one whose setup
  command fails: its new slot is quarantined before it ever served the pool, and the next pass
  removes it without owing another replacement or counting it as a rebuild. One made but not
  returned is left to reconcile, which returns its interrupted warm lease or quarantines the slot
  for the next rebuild. No replacement is made while the pool already has its maximum of slots
  counted toward capacity. Launches never wait
  on a rebuild or a replacement: they take another available slot or create one.
- **Capacity.** A quarantined slot uses none of its pool's capacity, so a launch can create a new
  slot beside it. Right-sizing counts slots the same way.
- **Task slots and archive holds.** A quarantined slot whose last lease was a task is rebuilt only
  through the terminal-task cleanup, after its task's completion archive is captured. Cleanup runs for a done, failed or cancelled task alike. If the archive cannot be
  captured, the slot is **held**: its card says why, it uses no capacity, and the cleanup retries
  on the retention cadence. A task's completion archive does not account for arbitrary edits in
  the checkout. Rebuild also holds slots with tracked changes or ordinary untracked work, even if
  the task was deleted. Save that work outside the slot before disposing of it. A slot held for
  [unverified env files](#env-files) waits for an operator.
- **A check hand-back that quarantines.** When the pool can rebuild a returned check's slot,
  the check lets the lease go and the pool rebuilds the slot in the background. A slot held for
  [unverified env files](#env-files) reports the recovery it needs and keeps its lease live so
  reclamation can retry the return after an operator resolves the hold. A
  [proved run](#proved-check-results) keeps its verdict in either case. A run that could not be
  proved has its result withheld and can retry on another slot once the lease is resolved.
- **Record and notice.** Every rebuild is logged with the finding behind it, and the pool keeps a
  day of them. Three or more in one pool within a day show a notice on the pool in Settings >
  Worktrees, such as "3 slots rebuilt automatically in the last day". It is a notice to read,
  never an action to take. Quarantined cards read **Rebuilt automatically in the background**
  instead of **Needs operator action**, or **Rebuilt once its task ends and its archive is saved**
  for a task's slot. A slot a manual lease still holds keeps **Needs operator action**: its
  operator returns the lease first. So does a slot held for local work, a slot with another volume mounted inside it, or any
  slot while the mount table cannot be read, because the rebuild refuses it.

**Destroy**, **Recover** and **Return** stay available. A slot whose active lease a domain owner
still references is never rebuilt, and neither is one an active manual lease holds: only their
owners release them. A stale active check lease, which no owner references any more, is cleared
by the rebuild, as described above.

### Proved check results

A check that ran in a native slot reports its command's own result once its run
is **proved**, even when handing the slot back then fails. After the command exits and before the
slot is handed back, the runtime proves four things:

1. the process group is empty;
2. the slot's HEAD is still the pinned commit;
3. the check lease row is still `held` by this attempt;
4. the pool still names this attempt's lease at this path.

A proved run whose hand-back fails keeps its lease live for reclamation's ordinary retries, and
its recorded outcome carries `handBack` with the failure. Its check row in the run reads, for
example, "Passed. Its worktree could not be handed back when the check finished. The result
stands; Settings > Worktrees shows the slot until its return or rebuild completes." The note
records what happened when the check finished, not the slot's current state: a return that keeps
failing, such as one whose `origin` no longer resolves, leaves the slot in Settings > Worktrees
for an operator. A proved run with a verdict is not blocked at `check_cleanup_unresolved`, and a
CodeRabbit review's findings are kept as complete. A review that is incomplete and retried, such
as one cut short by a connection error, can still wait there for its worktree to be reclaimed
before the retry starts. A run that cannot be proved, because the HEAD moved, the
lease was lost or a process outlived the command, keeps the withhold rule above. Disposable Git
and historical Treehouse checks keep it too.

### Env files

Each native lease receives fresh copies of the main checkout's eligible Git-ignored env files
that provisioning can copy. Provisioning runs automatically. When a lease is granted, the pool
asks Git for the ignored files in the main checkout (`git ls-files --others --ignored
--exclude-standard --directory`) and looks for files named `.env` or starting with `.env.` at any
depth. Git collapses an ignored directory into one entry, so a `.env` inside `node_modules` or
any other ignored directory is never copied. Copies keep their mode and relative path, such as
`.env`, `.env.local` or `apps/web/.env.test.local`. If a copy needs a parent directory, the pool
creates it inside the slot.

A file is skipped when it is a symbolic link or anything other than a regular file, when it is
over 1 MiB, when the slot already holds that path because the lease's commit tracks it, when the
lease's commit does not ignore that path, so a copy would leave the slot dirty, when a parent
directory in the slot is a symbolic link or resolves outside the slot, and when the copy would
have to create a directory the slot ignores whole. Git would list that new directory as one
ignored entry before setup and the claim run, so anything they installed inside it could not be
recorded as prepared layer. The daemon logs individual copy failures by relative path
(`env_provision_failed`) and skips those files. If the daemon cannot remove its staging directory,
it holds the slot instead of granting the lease. An `env_provisioned` event records the paths it
copied. File contents are never logged.

The main checkout is the pool's primary working checkout, even when the operator works in a
linked worktree of it. A pool whose repository is bare has no working files, so its leases get no
env files. A main checkout with no env files gives none.

The copies are placed before the slot's `before` listing and leave with the lease. Return removes
them before applying **Preserved dependency paths**, including rules that match a copy's parent
directory.

The prepared layer is recorded whole, by the paths described above. Env files that setup or the
claim put inside a layer directory, such as a `.env` a setup command generates or a `.env.example`
a package ships in `node_modules`, stay with the layer as setup output.

- At the grant, an existing env file covered by **Preserved dependency paths** takes precedence
  over the main checkout's file. This protection applies whether the slot is upgrading or already
  has a prepared layer. The main checkout's file can replace other env files in the prepared layer.
  The pool stages each replacement on the slot's volume and records its path before publishing it.
- At return, the pool uses the lease's saved copy paths. The record survives a restart and still
  identifies a copy if the source has been removed. Cleanup leaves tracked files and neighboring
  dependencies in place and requires real directories along the path to each copy. A failure logs `env_provision_failed`
  and keeps the slot unavailable. An interrupted return without exclusive access checks for
  remaining copies and keeps the slot unavailable while they remain. An authorized retry can
  clean a recorded copy even if the return target no longer ignores it. Unrelated untracked files
  still block the retry.
- Task retention skips an untracked env copy after verifying its path against the active lease's
  record, even if the task changed the ignore rules. Archive planning holds the lease if the
  target commit would overwrite the copy. Before forced checkout, the pool checks the Git
  index again and refuses return if an omitted copy has been staged or the index check fails.
  With lease-owned slot state on, checkout also checks the target commit again for the
  exact copies omitted from the archive. The target can start tracking a copy that was
  already ignored. The pool excludes all recorded copies from Git clean and rechecks
  the full ownership record after checkout when the return carries a retention plan.
- When a return carries a retention plan, env cleanup rereads the lease's ownership
  record before removing each copy. If the only local files are ignored env copies,
  archive collection produces no retention plan.
- At a recorded env path, retention skips a deletion made only in the working tree or
  staged with no further working-tree changes. The commit still contains the file.
  Other tracked or staged changes at that path hold the slot for review before archiving.
- For leases granted before the copy record existed, return and interrupted-slot recovery check
  for untracked env files, including `.env.example` inside an ignored dependency directory.
  A source file can disappear after a copy, so the main checkout cannot establish who owns the
  slot file. An unverified env file or a failed Git scan holds the slot for recovery. Inspect and
  save any files you need outside the slot before retrying return. Unattended removal checks
  registered slots with no copy record and holds unregistered directories for operator review.

When you correct a value in the main checkout, later leases that receive a copy of that file
get the corrected value.

### Ignored files in disposable Git checkouts

At the retention deadline, guarded cleanup clears the entries Git marks ignored out of the
checkout. By default it moves every one of them, including dependencies, to
`MISSION_HOME/worktree-ignored-evidence/<checkout-name>/<timestamp>-<uuid>/`.
Relative paths and symlink text are preserved. For an absolute symlink pointing into the old
checkout, strip the checkout directory from the start of the link target and look for the
remaining relative path in the same evidence batch. A partial move leaves saved entries in
evidence and leaves the checkout in place for a retry. If the checkout and evidence are on
different volumes, the rename fails and retention keeps the checkout. Before unforced removal,
the daemon rechecks publication, occupancy, Git activity and cleanliness. A new ignored file
holds that attempt. Report-only mode moves and deletes nothing. The evidence stays on disk until
you remove it, unless **Worktree evidence cleanup** below is on, which gives every copy an
end date.

#### Rebuildable files (preview)

**Worktree evidence cleanup** (`worktree-evidence-cleanup`, under **Settings > Feature flags**)
deletes rebuildable entries instead of keeping a copy. An entry is rebuildable only when all of this
holds:

- Git ignores it, and it is, or is inside, a directory named `node_modules`, `dist`, `.build`,
  `test-results`, `.evidence` or `.pipeline`, or whose name starts with `.tmp`, at any depth.
- Git tracks no file in that directory. In a repository that commits its `dist`, an ignored file in
  `dist` is kept.
- A directory to delete holds no Git repository, whether a `.git` entry or a bare repository. The
  exception is a `.build` beside a tracked `Package.swift` and holding `workspace-state.json`:
  Swift Package Manager clones dependencies into `.build/checkouts/<name>` and
  `.build/repositories/<name>`, and those clones are deleted with it, including any edit made in
  them. So is a bare repository at `.build/<cache>/repositories/<name>` when
  `.build/repositories/<name>` exists too, which is where a build that keeps its package cache
  inside `.build` puts its copy. A repository anywhere else in it, such as a clone's submodule, still keeps the whole folder.
- No folder above it in the checkout is a Git repository of its own.

Every other ignored entry is kept: it moves to evidence as before, in a batch with a
`.manifest.json` that records when it was made and which checkout it came from. A plain file named
`dist` or `.tmpnotes` is kept too. If everything was rebuildable, no batch is created. A volume
mounted in a rebuildable directory, or anywhere in the top-level folder that holds it, keeps the
checkout before anything is deleted. A volume mounted inside one after that check is not emptied: the deletion itself
does not enter another volume, so it fails and the checkout stays. When `node_modules` is a symbolic link, only the link is removed.

Before each deletion the daemon checks the task's ownership, process occupancy, Git activity,
report-only mode and the preview flag again. It also requires the list of ignored files, less the
entries it has already deleted, to be unchanged. If a check or a deletion fails part-way, the
checkout and whatever has not been cleared stay in place, and the next attempt takes a new inventory
and finishes the job. Turning the preview off returns to keeping everything.

The daemon log gets one `ignored_files` line per checkout, with the number of entries and allocated
bytes deleted and kept. Bytes are `null` when a size could not be measured.

##### When kept ignored files expire

With **Worktree evidence cleanup** and
[automatic worktree cleanup](#automatic-worktree-cleanup) both on, the automatic cleanup sweep also
purges the copies in `worktree-ignored-evidence`. A copy is due **Keep removed leftovers** days
after it was made. There is no second timer and no second setting, and changing the holding period
moves every end date.

| Preview flags | Mode | What happens to a due copy |
| --- | --- | --- |
| Either one off | any | Kept |
| Both on | Off | Kept. No sweep runs |
| Both on | Dry run | Kept, and counted in what On would purge |
| Both on | On | Purged. An older copy also needs your approval (below) |

With cleanup Off, copies collect until it is On again. They collect slowly, because rebuildable
files are still deleted with the worktree instead of kept.

**A worktree that can still be restored keeps its copy.** While the
[holding area](#automatic-worktree-cleanup) has an entry for the checkout, in any state, its copy is
not due, however old it is. The worktree is purged first and the copy at a later sweep. If the holding
area cannot be read, or one of its manifests does not parse, no copy is purged. The holding area is
read again right before each copy is deleted. Restoring the worktree ends this protection, so copy out any
ignored files you need when you restore.

**Older copies wait for you.** Copies made before this preview was on have no `.manifest.json` and
were kept under a promise that only you remove them. On never purges one until you have approved the
list of due older copies. Until then the sweep lists them under what it skipped.

**Ignored files from removed worktrees**, in **Settings > Worktrees > Automatic cleanup** (the
**Cleanup** tab with the simpler Worktrees settings on), shows how many copies are kept and their
size, how many are protected, when the next is due, and every due copy, oldest first. **Show more**
loads 50 at a time. **Approve legacy drain** stays disabled until every copy has been listed. If the
list changes before it is approved, nothing is approved or deleted: the list goes back to its first
page, says that it changed, and has to be reviewed again. The section uses these routes:

- `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=` lists every due copy, 50 at
  a time and at most 100, with its size, when it was made and when its hold ended. `listingFingerprint`
  names the exact set of due older copies.
- `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence` with that `listingFingerprint`
  approves that set. It deletes nothing itself: the next sweep in On does. It answers 409 if the set
  has changed since you read it.

An approval covers only the set you read. If another older copy becomes due before the sweep, nothing
older is purged until you approve the new list. A purge that stops part-way keeps its approval for
the copies still left. The age of an older copy is the timestamp in its folder name, or the folder's
modification time when the name has none.

**A purge is crash safe and stays in its folder.** It writes `purging` into the manifest first and
removes the manifest last. A purge that stopped part-way is finished by the next sweep in On, and
waits untouched in Dry run and Off, or while its worktree is in the holding area. The mode and both flags are asked again before each copy. A
symbolic link is removed as a link, never followed. A copy with a volume mounted in it is kept and
reported.

**Anything unexpected is left alone.** A link or a file where a copy's folder should be, a folder
that cannot be read and a manifest that does not parse are never removed. The sweep counts them as
skipped and marks them **needs you**.

What was purged, and its size, is part of the sweep's purged total and the last 24 hours.
`automaticCleanup.ignoredEvidence` in `GET /api/worktrees` gives the number and size of the copies
kept, due and protected, and the next end date.

[Restoring a held checkout](#automatic-worktree-cleanup) brings back its tracked files and branch,
never its ignored files. Reinstall its dependencies and rebuild before using it, and copy anything
else you need from its evidence batch.

## Residents without a repository

A resident launched with **No repository** uses a Mission-owned run directory instead of a
checkout. The [resident profiles change contract](agent-guides/change-contracts.md#resident-profiles)
defines the persisted workspace marker and shared repository predicate.

Worktree allocation, diffs, pull-request observation, repository grouping, and worktree retention
skip these runs. The run directory is removed after durable run completion and confirmed session
shutdown. The same cleanup scans ended runs at startup and retries failures. Daemon shutdown
alone does not end a run or remove its workspace.

### CodeRabbit comparisons

CodeRabbit uses the same supervised Check lease and retained-output reader. It reviews the
same commit the other Commands are pinned to - the captured head, or the review snapshot of an
uncommitted submission - against a frozen merge-base, resolving refs in the run's repository.
It never fetches refs. A dirty submission captured before review snapshots existed blocks with
a submit-again remedy. Missing/invalid YAML and exhausted allowance skip with
warnings before any availability probe. Complete normalized findings have their own 4 MiB /
1,000-finding bound within the shared 64 MiB run quota; raw stdout/stderr keep their independent
2 MiB cap. A semantic overflow or unavailable findings artifact blocks even on exit zero.

### Quarantined slots from terminal tasks

The daemon rebuilds a quarantined native pool slot once it verifies that its done, failed or
cancelled task held the exact lease, has left the checkout, and has a captured completion archive.
Each repository is checked independently, so a new owner of one slot keeps it while eligible
siblings can be rebuilt. For a released slot, the task claim, release history and terminal
settlement must refer to the same dispatch, even if the task already cleared its checkout
reference. Cleanup compares the physical Git
registration with the identity recorded at lease grant. A mismatch at the final
check holds the checkout. Older leases without that record stay quarantined.
That comparison allows for a restart giving the disk a new device number: every other identity
must match, and the entry must be on the same disk as the folder holding it. A quarantined slot
that stays held can still be removed with **Delete** on the
[cleanup card](#cleanup-recovery-preview). Terminal cleanup can proceed after the remote default disappears. After the last
Git preflight, the daemon rechecks checkout use before committing
the handoff and starting removal. Git resolves the checkout path in the removal
process. If an external process replaces the checkout after the daemon starts Git
and before Git resolves the path, Git can delete the replacement and its local
files.
A partial prune carries the observed fingerprint of the remaining checkouts forward so their deadline survives. A later edit starts the usual new retention window. The completion handoff remains task-wide until retention verifies departure. If Git unregisters a checkout but leaves files behind, Reconcile records the partial removal and points the operator to explicit Destroy.
The next dispatch can provision fresh capacity. Session discovery, process occupancy, workflow
ownership, task archives and cleanup reservations must all permit removal.
Report-only mode holds the slot. Existing retention deadlines still apply to other checkouts.
