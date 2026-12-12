# Pooled slots that own nothing between leases

- **Status:** Approved 2026-12-10 (revision 2); phased in `phased-plan.md`
- **Date:** 2026-12-10
- **Source:** [#2088](https://github.com/teamupstart/mission-control/issues/2088)
- **Scope:** Design. It changes what a pool slot may carry from one lease to the next and how a
  slot recovers. Implementation follows in phases.

## The rule above every other rule

**Nothing waits for a person.** A Mission Control user never configures, inspects, recovers or
destroys a pool slot to keep work moving, and never notices slot upkeep at task launch. Every
slot is either usable or being rebuilt in the background. A slot whose state cannot be proved is
destroyed and recreated automatically. Quarantined or orphaned slots do not accumulate and do not
hold disk. Repeated rebuilds in one pool raise a notice to read, never an action to take.

The one hold that remains protects work nobody has saved yet. It is described under
**Self-healing slots** below.

## The problem

A pool slot is reused across leases, and Git-ignored state a lease leaves behind stays in the
slot. Hand-back then tries to tell good leftovers from bad ones, one path at a time: it lists
every ignored entry, walks each candidate tree file by file, keeps dependency roots it can prove,
moves the rest into `<pool>/.ignored-evidence/`, and quarantines the slot when anything is
surprising or the walk runs out of budget. Every new kind of leftover becomes a new way to
quarantine a slot or withhold a passing check.

### What the code does today

Verified in this checkout at `9ca8f26cd`.

| Step | Where | Behavior |
| --- | --- | --- |
| Ignored inventory | `src/server/worktrees/ignored-sweep.ts` `sweepIgnored` | `git ls-files --others --ignored --exclude-standard --directory`, then `sweepInventory` classifies every entry against tracked markers (`package.json` -> `node_modules`, and so on) and saved **Preserved dependency paths**. |
| Budget | `createSweepBudget`, same file | 250,000 visits or 30 seconds per pass. Exceeding it throws "Ignored entry inventory exceeded its observation budget", an **observation** finding. |
| Move | `sweepIgnored` | Each candidate tree is walked twice (`inspectMoveTree` at inventory and again at the rename boundary), renamed into evidence, then the whole inventory runs again to prove nothing is left. A failure part way logs `status: "incomplete"`. |
| Refusal | `src/server/worktrees/manager.ts` `returnSweepRefusal`, `checkInputRefusal` | `state` findings quarantine through the contamination breaker; `observation` findings quarantine as observation. |
| Check verdict | `src/server/workflows/check-runtime.ts` (the `cleanup.ok` branch after `settle`) | Any unresolved cleanup turns the check into `infrastructure` with "its result is withheld because its pooled worktree could not be accounted for", even when the command exited 0. |
| Legacy scan | `src/server/worktrees/check-inputs.ts` `inspectPooledCheckInputs` | With **Sweep ignored worktree files** off, check acquisition scans ignored trees for Go sources and needs per-package allowlists (#1837, #1913). |

Why the observed failures follow from this:

- A check command that runs `yarn install --immutable` recreates a `node_modules` of about
  141,000 files and a `.yarn` cache every time. `.yarn` is not a marker root, so it is a move
  candidate and is walked file by file, twice, and the post-move inventory walks again. The
  budget is exhausted, the sweep reports `incomplete`, the slot is quarantined, and the check that
  exited 0 is withheld. A retry recreates the same tree, so it cannot pass.
- The Go quarantines come from the legacy scan reading inside dependency trees. Any allowlist is
  always one package behind.
- `.env.local`, `.env.test.local`, `.evidence`, `dist`, `.next` and Python caches are moved one
  by one because nothing says whose they are.

### Measurements on the reporting Mac, 2026-12-10

| Operation | Size | Time |
| --- | --- | --- |
| Write a fresh copy of Mission Control's tracked files (`git archive HEAD` into a folder) | 6,105 files | 1.07 s |
| Copy-on-write clone of Mission Control's `node_modules` (`cp -c -R`) | 58,673 files, 1.8 GB | 9.83 s |
| Delete that clone (`rm -rf`) | 58,673 files | 5.76 s |

The data volume was 97% full with 15 GiB free.

## The adopted model

```mermaid
flowchart LR
  subgraph Before
    A1[Lease returns] --> B1[List every ignored entry]
    B1 --> C1[Walk each tree file by file, keep proven dependency roots]
    C1 --> D1{Budget or surprise?}
    D1 -- yes --> E1[Quarantine slot, withhold check verdict]
    D1 -- no --> F1[Move rest to evidence, walk again, reset]
  end
  subgraph After
    A2[Lease returns] --> B2[Reset tracked files]
    B2 --> C2[Delete every top-level ignored entry outside the prepared layer]
    C2 --> D2[Slot available, layer kept by fingerprint]
    C2 -. state cannot be proved .-> R2[Destroy and recreate slot in background]
    A2 -. check verdict reported once the run is proved .-> V2[Run continues]
  end
```

A slot has exactly two kinds of ignored content:

1. **The prepared layer.** What the pool's setup command and dependency claim produced, recorded
   by top-level path when the claim finishes, plus any saved **Preserved dependency paths**, which
   may sit inside a top-level entry (`.next/cache` inside `.next`). It
   is owned by the pool, reused while the claim fingerprint matches, and never inventoried.
2. **Lease output.** Every other ignored entry. It belongs to the lease that made it and is
   deleted, as whole top-level entries, when that lease returns, whatever kind of lease it was.
   Only a top-level entry that contains a layer path is opened, and only along that path.
   There is no per-file walk and no classification. `removeTree` runs `rm -rf`, which never
   follows a symbolic link, so the escaping-link and changed-parent checks the per-file walk
   exists for are not needed.

What is removed: the per-file ignored inventory with its budget and re-inventory, the legacy Go
scan and its allowlists, the `.ignored-evidence` batches, and operator-held quarantine for any
state the allocator can rebuild.

What stays: process-occupancy proof, lease identity, detached exact HEAD at grant, tracked
cleanliness at grant, the task completion archive of tracked and untracked work, and recovery
diffs for ended sessions.

## Adopted decisions

### 1. What a slot owns between leases: the prepared layer only

Every ignored entry outside the layer is lease output and leaves with its lease. Tracked-marker
roots are no longer inferred at hand-back. Build output such as `dist` and `.next` is lease
output, so the first build in each lease starts cold.

### 2. Where reused dependencies live: inside the slot, trusted by fingerprint

The layer stays in the slot and is reused while the claim fingerprint matches. It heals itself:

| What happens | What the pool does, automatically |
| --- | --- |
| A session changes the lockfile or `package.json` | Tracked files are reset at return. At the next lease the claim sees a different fingerprint and reinstalls. |
| A session edits a file inside `node_modules` but not the lockfile | The next lease reuses it. This is the accepted cost of keeping dependencies in the slot. |
| The claim fails (registry down, bad lockfile) | The layer is deleted and the next lease installs again. |
| The layer record is missing, unreadable or disagrees with the disk | The layer is deleted and reinstalled. |

None of these quarantine a slot or need a person. **Rebuild layer** in Settings > Worktrees is a
convenience and is never required.

### 3. Checks: pooled warm slots, cleaned and rebuilt in the background

A check borrows a warm slot. Its lease output is deleted after its result is reported. Slot
rebuilding follows **Self-healing slots** below.

### 4. Lease output from every owner is deleted

Task, manual and check leases are treated alike. Task completion still archives tracked and
untracked work first; ignored files are not archived.

### 5. Evidence comes only from registration; env files are provisioned automatically

`submit_workflow_evidence` freezes registered content at registration, so an `.evidence` folder
left in a slot is ordinary lease output.

Env files need no configuration. When a lease is granted, the pool lists the Git-ignored files in
the main checkout whose name is `.env` or starts with `.env.`, at any depth, without descending
into ignored directories. It copies each regular file into the slot at the same relative path,
keeping its mode, and skips symbolic links and any file over 1 MiB. Copied files are lease output
and are deleted at return. A lease whose main checkout has none gets none. No list has to be
filled in.

### 6. A check's verdict stands once its run is proved

A check's result is reported when its command exited, its process group is proved empty, and its
lease identity and pinned HEAD are proved unchanged for the whole run. A later hand-back failure
becomes a pool finding handled by self-healing, never a run block. The result is withheld only
when lease identity or HEAD cannot be proved, or a process outlived the command.

### 7. Rollout: preview flag, then default-on, then retirement

Behind **Lease-owned slot state** (preview), per `docs/feature-flags.md`. When on, the new
return path replaces the sweep and the legacy scan. After default-on, the per-file sweep, the Go
scan and allowlists, and the retired-scan recovery in `store.ts` are removed.

### 8. After approval: phased implementation

Write merge-aware phase plans beside this plan and schedule dependency-linked tasks.

## Self-healing slots

Any slot that holds no active lease and whose state cannot be proved, or that a reset, setup,
claim or return could not complete, is **rebuilt**: removed with its Git registration and
recreated at the same ordinal in the background. This covers every state and transition finding
today's allocator holds for an operator, including a moved HEAD, unknown Git state, an occupied
or dirty available slot, and a missing path or registration. Observation findings keep their
existing automatic recovery, and an observation that keeps failing is rebuilt the same way.

- A rebuild never runs while a process occupies the slot. It waits for the process to leave.
- A slot whose last lease was a task is rebuilt only after that task's completion archive is
  captured. If the archive cannot be captured, the slot is held, does not count against the
  pool limit, retries the archive on the maintenance cadence, and raises a notice. This is the
  only hold. It exists to protect work that is not saved anywhere else.
- Launches never wait on a rebuild. They take another available slot or a new one.
- Every rebuild is logged on the slot with its finding. Three rebuilds of one pool within a day
  raise a pool notice in Settings > Worktrees.
- Existing quarantined slots, including the ones the blocked run left for inspection, are
  rebuilt by the first maintenance pass after the flag is turned on. Their `.ignored-evidence`
  directories are deleted with them.

## Acceptance criteria

1. A check whose command installs dependencies (for example `yarn install --immutable` creating
   140,000+ files) returns its slot available, with no quarantine, on every retry.
2. No slot is quarantined or held for a person because of state a previous lease created; the
   only held slot is one whose task archive could not be captured.
3. A new dependency package never needs an allowlist or marker entry.
4. A check that exited 0 with a proved run reports `passed` even when hand-back of its slot fails.
5. Return time does not grow with the size of the prepared layer.
6. A lease starts with the main checkout's ignored `.env` files and leaves without them, with no
   setting filled in.
7. A slot with unprovable state is rebuilt automatically and the next launch is not delayed by it.

## Phases

1. **Prepared layer record.** Record the layer when setup and the claim finish; migrate the claim
   row; delete and reinstall the layer whenever its record is missing or disagrees with the disk;
   show it in Settings > Worktrees with **Rebuild layer**.
2. **Whole-entry return.** Behind the flag: reset tracked files, then delete every top-level
   ignored entry outside the layer, for every owner. Replaces `sweepIgnored` on the return and
   acquisition paths.
3. **Proved check verdicts and self-healing slots.** Report proved verdicts through hand-back
   failure; rebuild slots as described above; the pool notice; rebuild existing quarantines.
4. **Automatic env files.** Detect and copy at grant; delete at return.
5. **Retirement.** After default-on: remove the per-file sweep, the Go scan and allowlists, and
   update `docs/worktrees-and-checks.md`.

## Risks

- **An agent patches a file inside the prepared layer.** The next lease with the same
  fingerprint inherits it, as it does today. A changed lockfile or **Rebuild layer** clears it.
- **A tool writes outside the layer and expects to find it next time** (for example a `.next`
  cache). It is rebuilt each lease. Adding it to Preserved dependency paths keeps it warm.
- **A pool with no claim has an empty layer.** A check command that installs its own
  dependencies installs cold on every lease, as the repository in the report does with
  `yarn install --immutable`. That is correct but slower; moving the install into the pool's claim
  keeps it warm.
- **Rebuilding hides a recurring cause.** Each rebuild is logged, and repeated rebuilds raise the
  pool notice.
- **A main checkout's env file is wrong.** Every lease gets the same wrong file; fixing it in the
  main checkout fixes every later lease.
