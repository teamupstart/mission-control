# Storage

**Settings > Storage** shows how much disk Mission Control uses on this machine, warns before
it uses too much or leaves the volume short of free space, and limits the two things that grow
without bound on a busy machine: full-database backups and the warm caches native worktree
pools keep between leases. It has five tabs.

Nothing on this page deletes anything because a limit was crossed. Limits warn. Backup limits
delete copies the limits no longer keep when they are saved and after every capture, and the
page shows exactly which copies before you save. The idle-cache budget only chooses what a
cleanup preview offers, and nothing is removed until that preview is executed.

## Overview

The **Problems** list comes first. It shows failed or overdue backups, low free space and the storage limit, each
with a button to the tab where it is fixed.

Under **Disk use**, **Measure now** shows when the request is starting and when the scan
is running. The button and status stay above the results as they update. Two bars follow.

- **Volume**: the volume holding the state directory, split into Mission Control, everything
  else on the volume, and free space, with the free-space floor marked.
- **Mission Control**: the state directory by category, drawn against the storage limit when one
  is set, with the warning point marked.

The table lists each category, what it is, its size and share, the limit that applies to it, and
how much that limit would reclaim now. For Database backups that is the disk space of the copies
the saved limits delete at the next prune, from the same plan as the Backups tab. Copies outgrow
the limits between prunes as they age past an age limit, so the row reads "Within limits" only
when that plan deletes nothing. The categories are `STORAGE_CATEGORIES` in
`src/shared/storage-health.ts`:

| Category | Entries in the state directory | Limit |
|---|---|---|
| Native worktree pools | `worktree-pools/` | Idle-cache budget |
| Database backups | `backups/database/` | Count, age and size limits |
| App updates | `app-src/`, `update-runtimes/`, `update-downloads/`, `install-attempts/` | Managed by the updater |
| Live database | `harness.db` and its WAL | Never removed |
| Workflow evidence and output | `workflow-evidence/`, `workflow-command-output/` | Follows its run |
| Disposable and check worktrees | `worktrees/`, `check-worktrees/`, `workflow-v2-checkouts/` | Removed with its owner |
| Archives | `archives/`, `scouts/` | Not cleaned here |
| Everything else | whatever no category names | Not cleaned here |

While [Worktree evidence cleanup](feature-flags.md#worktree-evidence-cleanup)
(`worktree-evidence-cleanup`, a preview) is on, the table takes more out of **Everything else**:

| Category | Entries in the state directory | Limit |
|---|---|---|
| Workflow evidence and output | `workflow-evidence/`, `workflow-command-output/`, `workflow-repositories/` | Follows its run |
| Removed worktrees | `worktree-ignored-evidence/`, `worktree-holding/` | The holding period, such as `Keep 3 days`, or `Automatic cleanup off` |

- The **Removed worktrees** row's Reclaimable column counts the restorable checkouts and the
  ignored-file copies, and says when the next one is purged. In Dry run it says how many are due
  instead. Copies that still need the
  [legacy approval](worktrees-and-checks.md#when-kept-ignored-files-expire) are counted as awaiting
  approval and never shown as a scheduled purge. It reads "None scheduled" when nothing will be
  purged. **Open** goes to the list in **Settings > Worktrees**, where copies are reviewed and
  checkouts restored.
- **Show largest entries** in the **Everything else** row lists the ten largest files and folders
  counted there, with their size and share. Files a walk could only count together, and the state
  directory's own blocks, are one line.

Turning the preview on or off changes every open window at once and starts no walk. Measurements are
always counted and saved in the eight categories above, and the split is worked out from the same
measurement each time it is published, so going back to an older version finds nothing saved that it
cannot read. A measurement an older version saved has no sizes for these folders: until the next walk
they stay under **Everything else** and Removed worktrees reads 0 B.

While [Leftover checkouts](worktrees-and-checks.md#leftover-checkouts) is on, as it is by default,
the **Disposable and check worktrees** row's Reclaimable column reads what the leftover folders
nothing owns take up, such as `1.2 GiB in 14 leftovers`, "at least" while some are still being
measured, "No removable leftovers" when every listed one is held back, such as one in an unknown
repository, and "Not fully listed" instead of either when a worktrees folder could not be read to its
end, so leftovers it holds may be missing. Its **Open** button goes to **Settings > Worktrees > Leftover checkouts**. Storage
removes nothing there itself: the leftovers are previewed and removed in Settings > Worktrees, as
the pool-cache [Cleanup](#cleanup) hands its removals to the Worktrees dialog.

Ignored files kept from removed worktrees, in `worktree-ignored-evidence/`, and the worktrees that
can still be restored, in `worktree-holding/`, are counted under **Everything else**. Storage does
not clean them. Automatic worktree cleanup purges both after its holding period, the ignored files
only while [Worktree evidence cleanup](worktrees-and-checks.md#when-kept-ignored-files-expire)
is on.

The speech model voice addressing downloads lives in `voice/models/`, about 542 MiB for the
current model, and is counted under **Everything else**. It is removed only by the model manager,
which deletes an old revision once a new one verifies; see
[Voice addressing](voice.md#where-it-is-kept). Like everything outside SQLite, it is not in a
database or settings backup.

Supertonic 3 speech synthesis weights live under
`<state home>/voice/models/speech/<revision>/`. All ten voices share the seven
files (145.3 MB). The daemon verifies their SHA-256 digests and retires older
speech revisions after their replacement verifies. Settings backups exclude
these files. Synthesized speech stays in memory.

Measuring walks every file, which on a machine with large pools is millions of files and can
take minutes. A state directory reached through a symlink is resolved first, so the walk measures
what the link points at; symlinks inside it are never followed. The walk-only view re-sums the backup folder at completion to include late arrivals.
The ledger saves the backup allocation counted by `du`. A file found in the backup
folder at completion may have already been counted under a hard link in Archives.
A backup that arrived after `du` visited the folder is included at the next full walk. The daemon runs one `du -k -x -d 3` walk in a child process two minutes after it
starts and every six hours after that, and **Measure now** runs one on request. Nothing else starts
a walk: not lost free space, which swap and every other program on the volume also cause, and not
the age of the last measurement. A walk is millions of metadata reads, so it runs at the lowest
priority the platform offers: under the macOS `background` QoS clamp (`taskpolicy -c background`),
which throttles its disk I/O, or in the Linux idle I/O class (`ionice -c 3`). Where neither launcher
is installed it runs as plain `du`. With the **Storage usage ledger** flag off, between walks the measured total can trail the state directory
by up to six hours, and so can the storage limit warning, which is judged against it. The page shows
when the last measurement finished and how long it took, and keeps showing it while the next one
runs. A walk that cannot read some entries reports that its sizes may be low; one that fails
keeps the last good measurement. Between measurements the daemon adjusts the backups category when the backup
service adds or prunes copies, so saving a lower backup limit updates the totals at once. With the
flag off, slots a cleanup removed drop out of the totals as soon as they are gone. Free space is a `statfs` call,
checked every minute. A new reading replaces the shown one once it has moved 64 MiB, and at once,
however small the move, when it falls on the other side of the free-space floor, so the floor is
judged on every check. Between walks, the backups figure moves by exactly what the kept copies
gained or lost on disk, counted in the same allocated blocks the walk counts, so a sparse copy moves
it by the space it held rather than by its file size; anything else the walk measured in the backup
folder, such as a capture's temporary file, stays counted.

### Saved usage and walk history

With **Storage usage ledger** (`storage-ledger`, on by default) enabled, Settings shows the saved allocated
size immediately after restart, its age, and the next full check. After an orderly handoff, the daemon waits
until six hours after the most recent walk started, with at least two minutes of
startup grace. Within a daemon run, a monotonic clock measures the interval from
the start of each walk. At orderly shutdown, the daemon translates the remaining
interval to the current wall clock so the next daemon inherits the same deadline.
Walk history keeps the original start and finish timestamps.
The ledger remembers its last adoption even after 200 newer attempts
have replaced that walk in history. A newly created database gets its first check after
two minutes. SQLite saves the scheduling baseline together with each ledger walk's
start. The state-directory lock identifies each daemon launch. Only a baseline
handed off by the immediately preceding owner can set the inherited deadline. Starting
in walk-only mode requires no SQLite write. Turning the flag off under **Settings > Feature flags > Advanced** switches
measurement to walk-only immediately. The daemon flushes pending ledger updates
and attempts to clear its scheduling baseline. If SQLite rejects either write,
the daemon logs the error and Measure again still runs. At orderly shutdown, the daemon
stops accepting walks. In walk-only mode it retries pending ledger changes, logs
any failure, and proceeds with the scheduling handoff. The handoff saves the
final baseline and its marker in one write. If the daemon exits
before that handoff, a surviving baseline could predate an unrecorded walk.
The next daemon waits six hours from startup and shows the last saved size with its original age.
If SQLite rejects a walk-only history insert, the daemon also attempts to save
the observed start in `.storage-walk-start` in the state directory. This timestamp
can restore the last observed start independently of the scheduling baseline.
Measure again can start a check sooner. The saved size takes its age
from the latest saved ledger update. The last full check keeps its own time.
Switching the flag back on can initialize the ledger from a completed walk. The import saves
the original walk times, so the six-hour schedule survives a restart. Only adoption
or a saved unit change refreshes the age. If a check fails, Settings
shows its error and keeps the time of the last walk that produced a measurement.

Root files sharing a device and inode share one allocation. The live database
name owns the blocks when it has an alias. When a root file has links beyond
the root listing, the ledger walk visits root files before child directories
in one `du` process, so a nested alias cannot charge those blocks again.
A walk made with the preview off can count a shared file under either name.
If the preview turns off during a root-files-first walk, history records the
completed walk. Settings keeps the last walk-only figures and their measurement
time until a regular walk finishes. If none exist yet, Settings shows the
unmeasured state. Toggling the preview does not launch another walk.
In both preview modes, each full walk resolves the configured state directory
when it starts. If that directory is a symlink, retargeting it takes effect on the next
walk. The history comparison and any later import use root files from the
directory that walk measured.
When a walk finishes, the daemon records which figures it can retain on preview activation.
A later inventory can seed ledger units only if they reproduce those figures. An unverified total stays in walk history.
The preview uses the previous verified measurement if one exists. If a nested
alias prevents unit import or the later root inventory changes the total or a
category size, Settings uses that walk as its baseline. Backup capture and pruning
replace only the allocation for `backups/database`, and checkout measurements update the total,
category, and pool by the change in that checkout’s allocation. These figures
survive restart. For a Phase 1 snapshot, the saved Database backups figure supplies
the database directory’s baseline for the first capture or prune after upgrade.
Phase 1 saved a combined size for disposable and check worktrees. On upgrade,
Settings keeps that size while the daemon lists both worktree roots and measures
the remaining checkouts one at a time. Once every contribution is known, the
new category size updates both Settings and the storage-limit warning. Other
categories keep their running figures throughout.
The next full check stays scheduled from the original walk start. If SQLite
rejects the retained measurement, the preview stays active and still tries to
import the units. If the units cannot be imported either, Settings shows the
live measurement and a save error. The next ledger flush and shutdown retry
the latest pending snapshot. SQLite stores the resolved directory with
both adopted units and retained measurements. Each view checks its own
directory for removed slots, including after restart or a symlink change. After the
configured symlink changes target, a slot lookup in the new target has no measured
size until a unit walk or full check measures it there. Each newly sized checkout records its own measurement directory.
Older measurements without a recorded directory keep their figures until a
new walk supplies the directory. A partial walk of a different target can save only units it measured there.
A subsequent walk can count a new slot at the same path.

A saved partial measurement keeps its warning across restart. Settings shows
the next scheduled check even if the last walk's history could not be written.
If SQLite rejects a start transaction in ledger mode, the schedule stays
anchored to the last walk that actually began.

A walk-only scan still publishes its figures if it could not inventory the root
before running `du`. Its total remains in history and cannot seed the preview.
A slot file can gain a hard link elsewhere even after its size was measured.
When a slot disappears with a nonzero charge from a full walk, the ledger keeps that charge and its age
until the next full walk accounts for any surviving links. A zero-byte slot can
be forgotten immediately. With the preview off, Settings continues to subtract
a missing slot from the walk-only display.

Every full walk logs its start and finish to `daemon.log`. The log and history
record elapsed milliseconds from a monotonic clock, so adjusting the system
clock during a walk preserves its duration. Start and finish times use the system clock.
Settings orders recorded walks by their SQLite sequence, so a clock correction
between checks cannot cause a delayed response to put the old total back on screen.
GET `/api/storage/reconciles` returns the newest 200 attempts, including failed
and partial walks. The daemon records each start before launching the walk. Until
completion, its finish time is null and its provisional outcome is failed. An
interrupted attempt keeps that record and its place in the six-hour schedule.
If SQLite rejects adoption after the walk finishes, the daemon records the walk's
finish time, outcome and drift in a separate history update. The detail includes
the adoption error, and the previous ledger keeps its size and age.
Signed drift sums corrections to units. Absolute drift adds their magnitudes,
so growth and shrinkage in separately measured units cannot cancel. In both
preview modes, history counts changes to allocated root-file bytes. If the
closing inventory differs from the root bytes counted by `du`, history compares
the root group as a whole when comparable. A previously measured top-level
directory that disappears contributes its own loss to absolute drift, even when
the closing inventory finds a new file at the same path. If a file
replaces a directory after the walk, drift uses the directory sizes the walk
observed. The difference between the adopted and walked totals, including the
replacement, appears in `keptDeltaBytes`. When the baseline is a
retained measurement, history compares the walked total with the retained total.
It records their signed difference and its magnitude, leaving the category and
unit breakdowns empty. Kept units and the
difference they explain are reported separately. A walk in walk-only mode compares
against any saved units for its history record, leaving those units and their age
intact. If a walk-only scan can charge a root file's blocks to a nested hard
link, history compares the walked and saved totals and leaves the category and
unit breakdowns empty. In this case absolute drift is the magnitude of the net
change. The walk checks for shared root files before running `du` and again
at completion, so unlinking a nested alias after it was counted contributes
zero drift. If a root file gains a nested alias during a plain ledger walk,
the daemon records aggregate drift and keeps the previous ledger sizes and age.
A walk that visits root files first applies the same rule when a shared inode
cannot be traced to a root operand that `du` reported for that walk. The daemon
also checks the root bytes left after subtracting the walked directories against
the closing inventory. This catches a nested alias that disappears before the
inventory. If a root file operand became a directory, a descendant in the listing proves
that `du` visited the directory. Without that evidence, history compares totals
and Settings keeps its previous figures and age. A plain walk also compares each opening root file's identity and allocation
with its closing value. This detects a shrinking file that offsets a hard link's
change of attribution. If the same root files only grew and the plain walk's
root allocation falls between the opening and closing sums, Settings saves the
walked total and its measurement time even with an existing ledger. A plain
walk can also refresh the total after a root file shrinks if the walked root
remainder matches the closing allocation and unchanged-size files show no
evidence of a temporary alias. The daemon writes `harness.db` and its WAL files
in place throughout every walk and never renames or links them, so their change
times are not taken as such evidence, in either traversal, and the walked
remainder may include them at any size between their opening and closing
allocations. Unit sizes keep their last verified values.
When explicit operands omit a newly visible directory on the same filesystem,
history records a failed check and Settings keeps its saved figures. The daemon
compares inode identity and change times across the walk for top-level
directories in either traversal and for explicit file operands. If an operand
may have been swapped at its path, Settings keeps the prior figures and age.
If this was the first walk, its reported bytes remain in history and Settings
stays unmeasured. This also applies when the preview turns on during the walk.

When the first usable walk has ambiguous attribution,
the daemon commits its retained total and measurement time together with walk
completion. A plain walk retains its measured directories. If explicit file
operands make even the directory lines ambiguous, only the grand total is
retained. Unattributed bytes appear under Everything else until a later walk
can adopt individual units. A rejected retained write rolls back completion
and the daemon records the failed attempt with its walked bytes and timing.
A failed root-file inventory also uses this total-level comparison. With the
preview on, Settings reports the inventory error and keeps the previous size and
age. With the preview off, Settings publishes the walk-only measurement.
If the baseline is unavailable, drift is null. If SQLite rejects a history
write in walk-only mode, the daemon logs the error and Settings still receives
the measurement. With the preview on, the daemon requires a saved start before
launching the walk.

### Live measurements with the storage ledger preview

Before the first full measurement, Overview labels the running estimate and shows when it was updated. It also identifies estimates restored from a previous daemon run.

Creating, resetting or releasing a checkout queues a measurement of that checkout. Removing an independently sized checkout drops its unit charge immediately. Settings publishes changes together within five seconds. Under ordinary load these operations appear within about a minute. Backup capture and retention re-count the database backup directory. Multiple names for one file inside that directory count once. The minute check reads allocated blocks for database and other top-level files and checks directory modification times. A full walk still runs on its own schedule or through **Measure again**.

If the configured state directory is a symlink, checkout measurements and leased rotation follow its current target. A unit walk that finishes after the target changes is retried at the new target. If the target changes during a full check, Settings keeps the running figures and reports that the check failed.

With the storage ledger preview enabled, macOS reports changed paths to a worker.
It batches events every five seconds. The daemon sizes the affected checkout or
folder after 30 quiet seconds or two minutes of continuous activity, subject to
its pacing interval. Large changes and bursts reset the interval. A watcher
restart also queues the leased checkouts and top-level folders once because the
stream cannot replay writes made while it was down. Without a live watcher the
daemon resumes its timed rotation and gives folders with an outstanding
uncertainty warning an urgent measurement. If that measurement fails, rotation
retries it. The daemon logs the reason for an unexpected worker exit or a
failed start. Short-lived workers keep the increasing restart delay, up to five
minutes. After a worker stays ready for a minute, the next retry takes five seconds.

Near a storage threshold, urgent measurements go first. After three minutes an
outstanding measurement can contribute known net growth to the warning. A
burst or an unsized folder gets a prompt measurement even far below the limit.
Its three-minute warning deadline starts when estimated usage reaches the band
below the next threshold or crosses that threshold. The band is the larger of
1 GiB and 2% of the configured limit. Dropping below the band cancels a pending
deadline. If the deadline expires, Settings warns that the limit may have been
crossed until the folder can be sized.

Full checks start six hours apart. A complete check with absolute drift below
both 1 GiB and 1% of the walked total doubles the interval to 12 and then 24
hours if tracking stayed live since the previous check. A restart, loss of
tracking, or a check outside those bounds restores the six-hour interval.

Without a live watcher, a minute tick rotates through leased or provisioning slots, live session checkouts and live check worktrees. Each starts at two minutes. Small changes (under both 16 MiB and 1%) double its interval up to 15 minutes. Larger changes return it to two minutes. Within 1 GiB or 2% of the next storage threshold, whichever is larger, the cap is four minutes. A write from far below the warning point can take about 16 minutes plus queue time to appear. Lifecycle work goes first. Other walks rest for nine times the last walk duration, at least one second. A partial measurement can raise the running size. If removal follows an incomplete walk, the ledger retires a nonzero charge only if a complete unit walk confirmed that size at the same state directory. An unreadable checkout keeps its previous size. If a pool slot measurement fails or is partial, the daemon retries it at the backed-off interval even after release. When a native slot is released, the daemon records the measurement it owes before queueing it. A restart resumes outstanding measurements, including releases interrupted before their first result. The next complete measurement updates the idle-cache plan and clears the saved retry.

When the watcher is unavailable or off, changes in a leased checkout near a threshold normally appear in four to five minutes. In this mode, a change to a top-level directory's modification time queues a walk on its interval. Deeper writes that leave that timestamp unchanged wait for the next full check.

Hard links between independently measured checkouts can be counted by both until the next full check.

The storage-limit warning starts when the running total reaches the warning point. When usage drops below the warning point, the warning shows the lower reading. It clears after five continuous minutes below the threshold, so a brief dip and rebound share a notification. The idle-cache budget uses the latest size of each idle slot and shows the age of the oldest measured idle slot.

## Backups

The [full-database backups](sqlite-database.html#backup) and their limits: how many copies of
each kind are kept, how old each kind may grow, and a size budget for all copies together. Age
and size limits are off until set. The **Always kept** set (the newest scheduled copy, the two
newest pre-migration copies and the newest manual copy) is never deleted by an age or size
limit, so there is always a recent point to restore to. Each kind's own count still decides how
many copies it keeps, so a pre-migration count of 1 keeps and protects only the newest one; the
Always kept line follows the count you are editing.

When a scheduled backup lacks workspace, Mission Control checks the newest scheduled copies
for integrity until it finds a good one. It can then remove older scheduled copies, oldest
first, checking free space after each removal. This can shorten the history even if the new
capture fails. It never deletes the last verified scheduled copy, a manual copy or a
pre-migration copy to make room. Normal retention limits still apply after publication.

If there is still too little space, **Overview > Problems** and **Backups > Scheduled** show
how much space the attempt needed, how much was available and how much the backup folder
held. Free space on the volume holding the state directory. The daemon retries automatically.
Expand **Last failure** for the exact error. Failed scheduled backups (and failed pre-migration
upgrade backups reported after a rollback) also raise a
[System alert](attention-and-alerts.md#system-alerts-preview) in the Attention Inbox while the
`system-notifications` preview is on, with **Acknowledge**, **Retry**, **Open backup settings**,
and **Fix with agent**. A successful scheduled or manual backup clears the scheduled alert, while
a completed migration clears the pre-migration alert.

Both views also warn when more than two backup intervals have passed without a scheduled
success. On a new installation the clock starts when scheduling begins. Check disk space
and folder permissions. **Back up now** can give you a manual recovery point, but the
overdue warning remains until a scheduled backup succeeds or the saved interval makes it
current again.

While you edit, the tab says what saving would delete and how far back the scheduled and
pre-migration copies would still reach afterwards, and lists the exact copies it would delete,
each with its reason and the disk space it holds; the kept-copies table marks them too. The saving
is stated in disk space, which is what deleting frees; where copies are sparse and their file
sizes add up to more, that figure is named too, as the one the size budget counts. Fewer copies shorten the
recovery window. A strip of every kept copy, oldest to newest, marks the ones saving would delete
and the ones that are always kept.

Save sends that list with the limits. The daemon works out its own deletions against the copies
it holds at that moment and refuses the save, changing and deleting nothing, unless the two lists
match exactly, so a capture that lands between the preview and Save can never make Save delete a
copy you were not shown. After a refusal the tab reads the copies again and shows the new list.
The same rule holds for any other caller of `PUT /api/storage/backups/config`: a request without a
list is taken to expect no deletions, so one that deletes nothing (an interval, a raised count)
goes through, and one that would delete copies is refused with 409 and the exact list, which the
caller confirms by sending it back as `expectRemove`.

A save that passes has stored the limits; the prune runs after that, and if it fails the daemon
only warns and prunes again at the next backup or start. The tab therefore reads the copies back
after every save and reports what they show: the copies removed, or the ones still on disk.

## Pool caches

A released native slot stays on disk so the next lease in its repository starts warm, with its
ignored dependencies and build output in place (see [Native pools](worktrees-and-checks.md#native-pools)).
The **idle-cache budget** caps how much those idle slots may hold across every pool, and **Keep
warm in each pool** is how many of each pool's most recently used idle slots the budget never
chooses. The budget is off by default, and Keep warm defaults to 2.

The table shows each pool's slots (leased, idle, quarantined, and room to grow up to its
maximum), its measured size, its idle cache, and how many idle slots the budget would remove.
Pool maximums stay in **Settings > Worktrees**; lowering one still never deletes a slot.

Removing a warm slot makes a later session in that repository slower: it starts in a fresh slot
and installs its dependencies again.

## Cleanup

What the idle-cache budget would remove now, read on demand from `GET /api/storage/pool-caches`
because it observes every slot through Git. Within each pool the warm slots stay; the rest are
taken least recently used first, across pools, until the idle total fits the budget. Each one
must pass the same bar as Safe prune, judged against the same observation the preview is built from: available, unreferenced by any task or check lease
(task worktree retention included), clean, merged into the remote default, registered, and with
no process in it. A slot that fails is listed under **Blocked** with its reason and the next is
tried; so is a slot the last measurement did not size. An unsized slot is never counted as empty:
until every idle slot has been measured, the totals read "at least", the tab says whether the
caches fit the budget is unknown and offers **Measure now**, and Overview reads "Unknown until
measured" rather than reporting a fit. **Never touched here** names leased and
quarantined slots, the warm slots, backups and the categories Storage does not clean.

Only a plan read for the current limits, sizes and slots is offered. While a newer read is
pending, Preview removal waits; if the plan cannot be read again, it is dropped and nothing is
offered, so slots chosen under a budget that has since changed are never removed. The same holds
for a preview already open: when the plan it was built from changes (the budget, a size or a slot
moves), the dialog says so and Execute stays disabled until it is previewed again. The daemon checks
the same thing itself, whatever the browser has heard: a `trimIdle` preview names only slots the
saved budget removes from the preview's own observation, and Execute rebuilds that preview before
removing anything, so a budget saved after the dialog opened refuses the run on the daemon.

**Preview removal** builds a Worktrees preview of exactly the listed slots (the `trimIdle`
action) and opens the same dialog Settings > Worktrees uses. Execute queues it on the Worktrees
cleanup queue, which checks owner, processes and Git state again before each removal; a slot
that no longer qualifies blocks the preview rather than quietly leaving it. Each slot is removed
whole with `git worktree remove`. Storage never picks through a slot's ignored files one by one,
because `.env` files, local databases and editor state live there too. Progress and any failure
are listed in Settings > Worktrees.

## Warnings

- **Storage limit**: warn when Mission Control uses this much, starting at **Warn at** percent
  of it (90 by default). Off by default.
- **Free-space floor**: warn when the volume has less than this free. 10 GiB by default.
- **A banner on the fleet** (on by default) and **a desktop notification when a warning starts**
  (off by default, and only when the browser allows notifications).

The Storage rail dot always shows a standing warning: red for low free space or a failed backup,
amber near the storage limit. Each warning is one occurrence with an id built from when it began,
kept in the operational `storage.alerts` value, so a restart reports the same occurrence and a
warning that clears and returns is a new one. The daemon reads that value once at start and
then holds the occurrences in memory. A write that fails, as one can on a full disk, does not
start the warning again under a new id; the same occurrence is written again on the next
recompute. Dismissing the fleet banner hides the occurrences it showed; a new occurrence shows
again.

The limits and the idle-cache budget are the `storage.limits` setting, saved with
`PUT /api/storage/limits` and carried by settings snapshots in the `storage-limits` domain.

Before serving a capture-enabled directive, the daemon records the microphone owner in
an owner-only receipt under `voice/capture-grants/`. The receipt carries the launch
instance or verified process birth when available. A restart restores the pause
obligation before offering playback. Acknowledging a pause or verifying exit
removes the receipt.

The daemon atomically replaces `voice/speech-holds.json` in the state home with
an owner-only (0600) ledger before offering speech to a listener. Its entries
hold the job ID, purpose and private listener instance. Confirmation removes
the entry. Restart recovery may also record a supervisor name and job ID while
its process record under `voice/supervised/` is unreadable. This runtime file
contains no text or audio and stays outside settings exports.

Before handing off a job, the daemon also writes an owner-only `voice-speech-used`
marker containing only `true` at the root of the state home. It survives loss of
the entire `voice/` directory and remains after playback ends. If the ledger,
launch inventory and supervisor records all disappear, this marker distinguishes
the used state home from a first boot. Capture stays off while the daemon cannot
identify which listeners need to confirm silence.

#### Voice supervisor credentials

The packaged macOS shell can provision its own durable signing key for the daemon
it launches. When Voice is enabled or an earlier listener needs recovery, the shell
opens the key asynchronously using Electron safeStorage and the macOS Keychain.
The desktop window and daemon can start while a Keychain prompt is pending. If
the model and microphone are ready and there is no earlier listener to recover,
a capture-only helper can listen during the prompt. Once the key is available,
the shell waits for that helper to exit before transferring its capture lease
to a supervised helper. An owned daemon reads the public verifier over its
private Electron port when a supervisor report arrives. An adopted daemon keeps
its own trust settings. The encrypted value lives in the owner-only
`voice/shell-credential.json`. An external
launch service supplies `MISSION_VOICE_SHELL_CREDENTIAL_FD` or
`MISSION_VOICE_DEV_CREDENTIAL_FD` to the corresponding launcher and the matching
public verifier to the daemon. Pass the descriptor directly to the launcher process
(for development, `node --import tsx scripts/run-voice-listener.ts`). An unprovisioned
development listener supports capture only.

Each macOS supervisor atomically maintains `voice/supervised/shell.json` or
`voice/supervised/dev.json` (0600 in a 0700 directory). The record initially contains
the launch instance. Before the child can pass its startup gate it also contains
`pid` and `startedAt`, the OS process birth identity. The slot survives a daemon
outage until the daemon accepts that exact exit. It is machine-local runtime state.
Each supervisor holds its own advisory lock and can relay the other supervisor's
signed exit after checking the process has gone. A missing signature still requires
the originating launch service.

Provision a distinct Ed25519 private key once for each shell or dev supervisor.
Keep it in the launch service's protected credential store throughout launcher
and daemon restarts. Provisioning a new key for each launcher process strands
the old process's exit authority.

On each boot, the service passes the 48-byte DER PKCS#8 key to the launcher on
a dedicated inherited descriptor (3 or higher). It can send the key through a
private pipe and close the write end, or preopen a private file owned by a
different OS account before dropping privileges. Keep that file in a directory
inaccessible to the listener, with no group, other or ACL grants. The launcher
calls `createVoiceSupervisor(name, fd)` before spawning the listener. The import
closes the descriptor and clears its temporary buffer, including on failure.
A service with a protected key provider can supply a private Ed25519 KeyObject
directly. A missing credential must prevent a new speech announcement.

Only the public verifier is passed to the daemon. Every listener instance binds
that verifier to its launch nonce. Ordinary files owned by the listener's OS
account, including legacy keys in the Mission Control state home, cannot be
used as credential descriptors.

Use the supervisor's `launch(stateHome, executable, args, env, report)` for
speech-capable children. The report callback receives the instance, event and
signature, and resolves when the daemon acknowledges that report. It returns
`false` for a definitive refusal and throws when the outcome is unknown.
Before sending the start, the launcher resolves the state home and durably records its
own PID, boot identity and process start time. A signature binds these to the launch instance under `voice-retirements/`. It waits up to
five seconds for acknowledgement. On success it starts a confined shell that
waits on the launcher's pipe. The launcher records the sandbox child's PID and
signature before releasing the shell to exec the listener. Losing the launcher
before release closes the pipe and the listener never starts. Before releasing
the gate the launcher also subscribes to the child's OS exit event. That event
queues its signed retirement immediately. During a disconnect the exit stays
on disk for the next connection.

A replacement supervisor checks the recorded process with the OS. A missing process
or a different verified birth at the same PID establishes exit. It rereads the watch
and verifies the signature before reporting exit. A live process or an inconclusive
read keeps the launch pending. Older PID-only watches wait for that PID to disappear. The child can read the voice models and write to its own owner-only
`voice-retirements/scratch-announced-<digest>/` directory. The digest comes
from the recorded launch instance. On normal close the launcher removes its
scratch. After a launcher crash, retirement removes the same directory after
confirmed exit and retains the record until cleanup succeeds. Scratch cleanup
retries independently while the supervisor delivers other players' exits.
The child cannot read the other voice records or
write the daemon's ledger, launch inventory, receipts or exit evidence.
The macOS launcher uses `/usr/bin/sandbox-exec` and forbids spawning descendants.
Both macOS playback engines run inside the listener, so a child player cannot
outlive the process whose exit the supervisor reports. The Linux launcher requires
`/usr/bin/bwrap` and user namespaces. If confinement fails the player cannot
run. The launcher rejects a symlinked voice or model directory before announcing
the child and rechecks the directories before spawn. The supervisor uses the
instance it announced to report the child's exit. If the OS refuses to spawn
the child, pre-spawn validation fails after announcement, or the start
acknowledgement is lost, the launch helper returns the original error while
the supervisor delivers the signed exit independently. It replaces the PID record
with the instance and its exit signature in the same owner-only file hidden
from the listener. If storage is unavailable it
retains the exit in memory and retries the write. Each outstanding exit is
retried with backoff until the daemon acknowledges or definitively refuses it.
Each delivery attempt has five seconds to respond. A stalled transport leaves
the exit queued and allows delivery of the other launches' exits to proceed.
On service startup and daemon reconnect, call `retryPendingExits(stateHome, report)`
even when there is no child to launch. On disconnect or shutdown,
`pauseExitRetries()` cancels pending requests and timers. Forward the report
callback's optional fourth argument, an AbortSignal, to the HTTP request.
A capture-only listener can keep its existing launch path.

#### Voice launch receipts

Under `voice/supervised/`, the daemon writes one owner-only `announced-<digest>.json` per accepted start, by atomic rename. Its content is the private instance ID and its filename uses the SHA-256 digest of that ID. An authenticated exit removes only that instance’s file. These launch records survive the daemon and let it find possible players even before a launcher reconnects. The supervisor owns its separate process record in the same directory.

The daemon maintains an owner-only `voice/supervised-instances.json` by atomic replacement. It lists outstanding private instance IDs and can retain an unresolved record name during recovery. Keeping the inventory outside `voice/supervised/` lets the daemon ask every possible holder to stop if the directory disappears while the speech ledger is unreadable. A signed exit can clear its exact ledger hold even when the inventory is missing or unreadable. The exit marker also applies if the inventory is restored. Any separate hold for unknown launches still requires a complete inventory.

Before acknowledging a handoff or lifecycle write, the daemon syncs the staged
file, renames it and syncs the directory entries up to the state home. Receipt
removal also syncs its parent directories. A failed sync leaves the operation
unacknowledged.

Each accepted exit stores the instance and its supervisor's Ed25519 exit signature under `voice/supervised-exits/`, keyed by the launch receipt's digest. Recovery checks both the digest and the original issuer's signature before applying an exit. An older unsigned boolean marker requires a fresh signed exit. Records stay for the lifetime of the state home because signed start retries have no expiry and each launch instance is single-use.
