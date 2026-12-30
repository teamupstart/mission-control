# Repository review workloads

Workflow versions can grant a Persona read access to the submitted checkout. The default
access mode is `none`. One or more read-enabled Personas in a published graph select a single
repository capture for the submission.
Commands and the Inspector gate still pin their existing review commit and publication tree.

## Ownership and data flow

```mermaid
flowchart LR
  Harness[Workflow engine and repository review supervisor] --> Executor[LocalPersonaWorkloadExecutor]
  Executor --> Materializer[Injected artifact materializer]
  Materializer --> Lease[Verified sparse view lease]
  Executor --> Provider[Claude, Codex or Local Inspector Gemini worker]
  Provider <-->|stdio tools and repository bodies| MCP[Standalone repository MCP]
  MCP --> Reader[Shared policy and bounded reader]
  Reader --> Git[Private bare Git wrapper]
  Git --> Lease
  MCP -->|body-free audit and shutdown seal| Executor
  Executor -->|ordered events and terminal result| Harness
```

`src/shared/repository-access.ts` owns the strict version 1 contracts. The terminal result
kind is append-only: `persona_verdict` is the sole current member. Later work can append
`inspector_verdict` without replacing the transport. Resolved provider, model and effort live
in `request.execution`; the frozen Persona remains separate. Prompt, daemon-owned images,
call-ledger identity and returned usage survive this boundary. The daemon records the model call, terminal usage and ordered query metadata.
The executor emits `persona_returned` as soon as the provider returns, before it checks usage,
the audit seal or the verdict, and a completed terminal result is accepted only after that
event. The daemon's Command accounting reads the recorded event, so a Local Inspector reply
that is rejected after it returned still counts as an execution. The in-process executor
also hands that event and its ordered event history to a supervisor sink in the same tick the
reply arrives. The daemon applies the stream's identity, sequence and event-order checks to it
and records it there, before the event stream carries it. If the sink fails, the stream still
carries the return. A daemon that dies right after the
return has already recorded the spent execution. If a shutdown, a rejected
event or an expired grant stops the supervisor before it records that return in order, it reads
the closed workload's replay and records the return anyway. The replay must pass the same
identity, sequence and event-order checks as the live stream and ends at a terminal result,
so a return reported before the provider started or after the terminal result is never
recorded. That record only spends the execution and never accepts a
verdict.

`WorkflowRepositoryArtifactService.forRoot` gives the manager and supervisor the same
daemon-owned materializer for a canonical artifact directory. The supervisor can install
or revoke its current workload lookup using `setActiveRequestLookup`. The service checks submission, workload, attempt,
locator and digest, and requires the active SQLite claim and ready artifact before opening
the artifact directory. For Persona reviews, the lookup also checks the live preview flag
before opening the checkout and again before returning the lease. The executor checks the
returned identities again.
If the supervisor rejects an event or the stream ends without a terminal result, it requests
cancellation from the executor and waits for cleanup before the review attempt can retry.
If cancellation fails, the supervisor records the pending cancellation and blocks the run.
A daemon restart also puts running external workloads into pending cancellation.
A retry asks the executor about that workload ID and reissues the same cancellation
generation if it is still running. For a local reviewer, the daemon records the checkout
lease ID and nonce, the temporary provider home's filesystem identity, and the provider
supervisor's PID and start identity. The supervisor opens its launch gate only after the
daemon persists that process identity. On startup, the daemon verifies the group is empty
and removes the matching lease and home before another reviewer can start. An unidentified
group or a mismatched lease stays pending. Older pending rows without a local ownership
record still require confirmation from their executor. Once cleanup finishes, accepting
a verdict requires the preview to be enabled and the attempt to still own the workload.

## Sealing and retention

`prepare` takes the selected checkout, the Workflow diff's source base and an abort signal.
Each stable-capture attempt samples the exact checkout before reading prompt evidence.
The prepared candidate must match that initial fingerprint and a final live sample.
An index-only edit between the prompt read and preparation therefore discards the
candidate and retries the entire read, even when HEAD, worktree bytes and porcelain
status all stay the same. A cleanup failure on a rejected candidate is logged.
Reconciliation retries removal, and the boundary check keeps its original outcome.
Submissions whose pinned graph only uses prompt evidence leave the callback absent.

The version 1 directory contains a canonical JSON manifest and flat files named by Git
object id. Each object file holds its Git type and size header followed by its original
bytes. The SHA-256 of the manifest identifies the artifact. Its sorted object table
authenticates every object's type, size, Git id and SHA-256. Original tree bytes preserve
path spelling, mode and gitlink identity. The path table uses hex for raw filename bytes.
Phase 1 can address only canonical UTF-8 paths. A sensitive or unaddressable path keeps
its tree reference and classification while its blob body is omitted. If an allowed and
a denied path share a nonempty blob, capture fails closed. They can share Git's empty
blob, which has zero payload bytes. The sensitive path still denies reads.

Capture reads index entries and Git's nonignored untracked enumeration with optional locks
disabled. It constructs the layer trees from file bytes, literal link targets and gitlinks.
A checked-out nested repository supplies only its HEAD object ID. Capture fails if that ID
uses a different hash width from the parent repository's tree format.
Each regular worktree file and each Git object read for capture may be at most 64 MiB.
The daemon checks the open file's size before allocating its read buffer and retries
capture if the file grows or shrinks during the read. For Git objects, it requests the
type and size before requesting any payload, including objects needed only by the index,
HEAD or source base. An oversized required payload fails the whole capture.
The private Git process also limits individual allocations during packed delta
reconstruction, including intermediate results and bases larger than the selected
object. The allocation ceiling allows one extra byte for Git's trailing NUL.
Loose Git objects are opened under a held descriptor for the source object directory
and inflated from that file. The private Git process reads packs and indexes through
inherited file descriptors. It has no source object directory or alternates to follow.
Capture can pin up to 256 pack/index pairs. This bounds the file descriptors held for
a single capture, including when the checkout and artifact are on different volumes.
An abbreviated base must identify one distinct object across loose files and pinned packs.
All unique Git objects required by the base, HEAD, index and worktree share a 512 MiB
storage allowance, including their Git headers. Capture checks the combined blob sizes
before copying any blob. Both the boundary sample and sealing count unique allowed
working blobs as they are read and stop at the first blob that exceeds the allowance.
Independently, each worktree scan reads at most 512 MiB of payload across all paths.
Denied files, repeated content and literal link targets all consume this allowance.
During sealing, a staged blob read to check automatic CRLF conversion also consumes
the scan allowance. Capture checks its declared size before reading the payload
and reuses the result for other paths with the same staged content.
Sealing makes two bounded passes, one to measure the checkout and one to copy it.
Pending candidates and private reader leases share a 2 GiB
allowance for object files, manifests and lease data. Each write reserves its bytes
before it starts. A candidate or lease holds its share until its directory is removed.
Recovery keeps an earlier writer's rollback directory charged to its pending allocation.
It journals the verified directory and file identities before the background removal
worker disposes of them. A substituted file keeps both the allocation and its retry
charge, including across restart.
When an expected object contains corrupt bytes, a verified capture of the same
digest can replace the published directory. Existing readers can open the replacement.
The suspect directory keeps its own charge until its contents authenticate and removal
completes. A surviving sealed candidate from an older rollback also goes through
background file verification and removal before the pending allocation is released.
Sealing records the candidate's digest, directory identity, and full temporary charge.
Discard, startup recovery, and successful publication that reuses or repairs an existing
copy hand the surviving candidate to a worker. Discard returns once the disposal
ticket is durable and the worker is scheduled. Publication can return its claim
while the worker verifies and removes the files. Worker failures stay on the ticket
for maintenance to retry. The charge survives restart until removal and the parent
directory sync finish.
If publication stopped before the first claim committed, recovery charges the byte
count from the durable seal and looks for its device and inode in the pending and
published directories. A missing inode keeps its charge, and a different directory
at the published name stays in place. Recovery verifies the original files before
moving them into a vacant pending slot. The charge survives a deferred move.
If another claim adopts the same published directory, its verified device and inode
transfer the charge to that claim. A distinct copy keeps a separate charge.
A confirmed removal rules out adoption against the old publication record even
if a later directory reuses the inode before the final parent sync.
After restart, capture and materialization wait for reconciliation. It measures the
payload left in each owned candidate or lease that cleanup could not remove. If it
cannot measure that payload, new writes wait for a successful measurement or cleanup.
Writes also leave 64 MiB free on the state volume and account for in-flight filesystem
allocations.
An absent skip-worktree path takes its indexed mode and object ID in the worktree layer.
Files present on disk supply their actual contents, including edits outside a sparse cone.
With `core.fileMode=false`, tracked regular files retain their indexed executable bit,
including intent-to-add entries. Untracked regular files retain their on-disk mode.
With `core.symlinks=false`, a regular file representing an indexed symlink supplies
its literal target bytes and retains symlink mode. Changing either setting invalidates
a pending stable capture.
An index entry marked assume-unchanged supplies its staged value to status and Git
comparisons. Reads still see the submitted worktree contents, and an absent file
with a staged change still appears in status. Changing the flag invalidates a pending capture.
If a file or symlink disappears or is replaced between inspection and opening it, stable
capture reads the submission again.
When a symlink replaces a tracked directory, capture records its literal target and
the deletion of the directory's tracked children, including when the link forms a loop.
Status compares HEAD, the index and the worktree. A deletion already committed between
the selected base and HEAD appears in the base-to-HEAD diff. Staging a deletion and
recreating the path reports both the deletion and the new working file. The reader can
read the recreated bytes. When a directory replaces a file
or a file replaces a directory, the reader gets the missing deletion records from the
verified path manifest. They appear in `git_status` alongside the replacement files and
grant no content access. An intent-to-add path removed before capture appears as an
unstaged deletion even though neither tree contains a file. The same status-only records carry deletions when the live
worktree array is full. Their allowance covers the union of deleted HEAD and index
paths, up to twice the per-layer entry limit. Directory replacements are also recovered for previously sealed
v1 artifacts.
Worktree reads return literal submitted bytes, including CRLF. For status and diffs,
capture applies Git's built-in text line-ending rules from attributes and
`core.autocrlf`. When normalization changes bytes, the artifact also seals a
comparison tree. Like Git porcelain, status can report a modified file whose size
differs from the nonzero size cached in the index, even when its normalized diff
is empty. Both trees obey the same sensitive-path and storage limits.
Capture never runs repository filters or textconv to produce status. An unmerged
index has no single tree and fails capture.

Before reading the index or history, capture verifies where Git stores the checkout's
metadata. A linked worktree needs its own registration under the common directory and
a backlink to its `.git` file. Other separate Git directories need a local
`core.worktree` setting naming the submitted checkout. Capture holds the validated
directories open while reading and opens the object store relative to the common
directory handle. Replacing a directory invalidates capture even when all Git
contents match. Capture watches the Git administrative and common directories
themselves for moves and attribute changes, including when they share one directory.
A status poll can create and release `index.lock` without changing the submitted index.
If Git replaces the index during a stat refresh, capture compares all parsed metadata once
more and requires the replacement to stay stable. A real index edit, a restored swap
or a second replacement rejects the sample. If a read fails, capture checks the held
directories and Git administrative files, including a linked checkout's shared Git
config, for changes before releasing the handles.
Stable inputs preserve the original read error. Capture still checks HEAD, checkout ownership
and working bytes. A group or permission change
invalidates the sample even if it is reversed before capture finishes. Packing
shared refs can proceed during the read on supported local filesystems. On Linux
network and unrecognized filesystems, capture retains both Git directories'
ctime checks because inotify can miss changes from another client. Ref maintenance
on these mounts can invalidate a sample. Directory identities travel only in the
local stability fingerprint.

New captures seal the pinned base and HEAD commits and their trees, along with the
submitted index and worktree. History queries retain only HEAD (zero commits for an
unborn checkout). HEAD's original parent IDs mark the shallow boundary. To detect
nonempty submitted blobs that previously appeared at a denied path, capture checks
ancestor commit and tree metadata. The check visits up to 2,048 commits and reads
up to 64 MiB of additional unique metadata, subject to path expansion limits and
shallow boundaries. It compares blob IDs without requesting historical file bodies.
Finding a matching denied-path blob in the inspected history refuses capture.
Reaching a scan limit ends inspection and allows capture to proceed with the
remaining ancestry unchecked.
Only the submitted layers and their anchors are published. A distinct base remains
available for diffs. Changing the source's shallow boundary
still changes the stability fingerprint. HEAD supports up to 100 parents.

For a non-root HEAD, log and blame report truncated history. Calling `git_show`
with `{"revision":"HEAD","patch":true}` returns `history_boundary`. Naming the
omitted parent by commit ID returns `revision_out_of_range`. Older artifacts
keep their recorded history policy, revisions and frontier when reopened.

**Rollback compatibility.** New manifests use history policy version 2. A daemon
that only understands version 1 can mark these artifacts unavailable during
verification. To preserve post-upgrade snapshots, use a daemon that can verify
both history policies for as long as version 2 artifacts are retained. To roll
back to a version 1-only daemon, stop the daemon and restore the workflow
database and its `workflow-repositories/` directory together from the same
consistent pre-upgrade backup before starting the older build. This restores
workflow state and artifact claims to the backup point.

Each tree walk can expand up to 200,000 entries and 64 MiB of raw path names. A
streamed index and untracked listing enforces the same limits before opening working
files. The listing counts implicit directories, sensitive names and unaddressable names.
A subtree mounted at two paths contributes both sets of names. An oversized HEAD or selected base fails capture.

`promote` publishes a verified candidate under its digest and attaches a provisional claim
after capture guards pass. Verification syncs the manifest and every object file before
opening the claim transaction. The service flushes the recovery intent and syncs the
directories that name the candidate and published digest before SQLite commits the claim.
A sync failure leaves the submission able to retry. `WorkflowStore.commitRepositoryCaptureActivation` makes the
claim active and the submission running in the same transaction that persists the
captured context, evidence, both fingerprints and readiness result. Multiple submissions can
independently own the same bytes. Verification marks a missing or corrupt digest as failed
for all its claims, including when materialization discovers the damage. A transient source
read error or a failure writing a private lease leaves the digest ready so any holder can retry.
If the shared digest directory is missing or invalid, every ready digest in the store
becomes unavailable. Affected submissions can still resume or retry.
Promoting a fresh, verified copy of the same digest can repair a missing directory or
missing objects for its existing claims. It authenticates the surviving files against
the manifest, links missing files from the sealed candidate into the existing directory,
and verifies the completed directory and the identities of its surviving files. An
unrecognized file stays in place and the snapshot stays charged. If a verified copy
appears at the published name with a different directory identity, publication keeps
the displaced generation charged until its removal can be confirmed. A rejected candidate can
be discarded while foreign entries stay in place. If publication is interrupted, reconciliation replays the recorded intent for
existing holders. It verifies the published copy or, if the directory is still missing,
verifies and installs the pending copy with a no-replace rename. A directory that appears
during verification keeps its name and contents. The interrupted submission acquires a claim only
through a successful promotion transaction.
Each lease reconstructs a private loose Git object store
from verified files, along with the layer descriptor used by the MCP. This works after both
the checkout and its Git common directory have disappeared.

A completed Local Inspector pass releases the run's superseded repository claims and its
current claim once the submitted segment has no remaining repository readers or evidence
decisions that can require the snapshot. A downstream Persona deciding on ready evidence
can trigger same-round re-review even when it has no repository access. Only a completed
Persona verdict can trigger that re-review. An Inspector
on an unselected branch holds no claim once the recorded routing decision excludes it.
The Pull Request action, post-PR gate and Shipping use the recorded review and tree/base
provenance. A shipping-only action continuation needs no repository capture.

When a review returns changes to the author, the round releases its repository claims
as soon as its last reader settles, even while the author is still making repairs.
If the daemon stops after recording the return, reconciliation cancels queued readers
and scheduled retries in finished rounds. A reader already running can finish on its original snapshot.
The next round captures the current checkout. A retry or an evidence-recovery segment
that can resume the unfinished review keeps its frozen input. Reattaching a session requires
a fresh submission, so the parked round releases its claim once its last reader settles.
Feedback from that round can still be delivered to the replacement session. Confirming
delivery leaves same-round evidence recovery closed, including after a daemon restart.
Terminal runs release unused
claims across all rounds, including failed verdicts and reviews without Local Inspector.
At End, queued repository readers and scheduled retries are cancelled even if the run
continues to the GitHub Inspector gate. Readers already running keep their input until they settle.
Verdicts, findings, evidence and publication provenance keep their own retention policies.

The last claim release schedules asynchronous deletion. Other workflows sharing the digest
and outstanding reader leases keep the bytes available until their own release. Startup
reconciles finished rounds using the same rules, independently of the raw evidence window.
After cleanup, query history retains the submission's snapshot digest, retained commit count
and history boundary. Its snapshot state reads `released`.

Publication records the directory's device and inode. macOS can give the same volume another
device number after a restart, so a recorded device number identifies an entry only until then.
The inode does not change. For every recorded identity, cleanup requires the recorded inode on
the disk that holds the artifact store now. A replaced directory or an entry on another disk is
refused, even if that disk now has the recorded device number. For a published snapshot, cleanup
also verifies file contents and refuses changed ones. Staging and lease directories have no such
check, because an interrupted capture can stop before it has a manifest to compare with. There
cleanup relies on the directory identities and the ownership marker. Startup and each hourly sweep move the device numbers in
SQLite to the store's current one, so a snapshot that an earlier daemon could not delete
recovers without a manual step. Ownership markers, cleanup ticket names and the staging journal
keep the number they were written with. There it is a label that connects a ticket to its journal.

Replacing a missing generation
keeps its original charge even while other runs use the new copy. If the directory is missing when
the final claim and reader lease are released, cleanup records a failure and keeps its
byte charge through restart. A publication that predates recorded directory identities
has no evidence that tells deletion from displacement once its name, or the whole digest
directory, is absent. When it has
no removal journal, cleanup logs `repository_digest_missing` once, records
`publication_missing` and keeps its charge. Later sweeps leave it quiet until a directory
returns to the published name, which cleanup then removes normally. A fresh capture of the same digest takes a separate charge.
Before the first rename, cleanup syncs the private staging
directory and its parent so the slot remains reachable after a storage crash. It
records the identity of the directory containing the vacant slot for this ticket. It holds the source open and verifies the
moved inode in that slot before moving it to the public retirement name. If a different
entry moved, cleanup can restore it to a vacant published name, even after a daemon restart.
The move stays journaled until both rename parents have been synced.
An occupied name preserves both entries and keeps the snapshot bytes charged for retry. A new capture can
publish and read the same digest while the old files are being removed. Each detached
copy stays charged until its files are gone and the parent directory has been synced.
The worker moves the retired snapshot into a reserved private slot and verifies its device
and inode. Only the manifest and object IDs listed by that snapshot's verified manifest
are eligible for removal. Cleanup checks the SHA-256 of each file through its open
descriptor. An unexpected file or different contents keep the snapshot charged for retry.
The file inventory stops at the verified manifest count and fails on the first extra entry.
A corrupt generation shares the temporary storage allowance with captures and reader leases.
Its reservation survives restart and is released only after verified removal and directory sync.
Cleanup records the regular files and their identities, moves them into
private sibling slots, and verifies each moved file before unlinking any of them.
A replacement made through an old snapshot directory handle survives. The ticket
and its byte charge remain until every recorded file has been removed and synced. After an interrupted
move, the worker can return a displaced entry only to a vacant retirement name. An atomic
rename replaces the empty directory with a receipt whose inode is recorded in SQLite.
The receipt proves removal if the daemon stops before it records success. A missing
detached name without a verified slot, receipt or recorded removal leaves the bytes
charged for retry.
Startup replays interrupted removals by directory identity. Worktrees, command output
and other workflow evidence keep their own retention policies.

Failed capture, submission deletion and evidence retention also release claims. Cleanup
records a deletion error for the affected copy so maintenance can retry. Every sweep retries, and
logs `repository_digest_cleanup` once for each copy and error code until the daemon restarts or
the copy is deleted. A capture or reader lease that cannot be removed follows the same rule.
Startup releases provisional
claims and reclaims marked pending and lease directories. A submission still capturing
after restart can replace its released claim in a new promotion transaction, even when
another active submission holds the original digest. An evidence-recovery child reuses its
parent's frozen digest. Replaying inheritance keeps an existing provisional claim or
restores a released claim for that same digest before activation. A publication intent beside the
candidate identifies a rename interrupted before database commit. If installing an owner
marker fails, the allocator removes the temporary directory it just created. The marker
records the allocation directory's device and inode before payload storage is charged.
Before sealing or writing a lease, the allocator flushes the marker and syncs the allocation directory
and its parents through the directory containing the artifact root. Failed seal and
materialization attempts relinquish their temporary directories even if removal fails.
A cleanup ticket links the owner marker outside the directory until removal completes.
For current allocations, creating a ticket requires a directory that matches the identity in the marker.
A moved allocation stays charged even if its replacement carries a hard link to the marker.
Before deleting payload, the worker walks the full tree and records each directory's
name, parent, device and inode. Replay uses this inventory to validate nested
directories before touching their contents. It moves emptied directories into private storage and
verifies what moved. A replacement or missing original keeps the ticket and charge
pending across restart. When a daemon inherits a cleanup ticket, it reserves the
full temporary storage allowance before replay. New temporary writes wait until
cleanup confirms deletion. A daemon retrying its own ticket retains the reservation
it recorded before removal began. If replay reports an identity mismatch
(`ESTALE`), it reserves the full allowance because some original bytes may have moved.
The worker creates a receipt exclusively in private storage and records its inode
before moving it to `.receipt` in the staging directory. Publication refuses an
occupied name. After interruption, only the recorded receipt can advance cleanup.
Before removing payload, cleanup records the device and inode of both the journal
and its completed inventory in the withdrawn ownership ticket, then syncs the parent
directory. Each worker requires both identities. If the journal disappears or its
contents move elsewhere, replay keeps the ticket and storage charge until the
original records return. Only
a ticket in the initial binding phase can create a journal.
It creates a fresh receipt source if a prior attempt left an unrecorded directory
at the requested name. Replay leaves that directory intact.
The deletion worker verifies the captured payload journal and moves the receipt
behind a separate search-permission barrier. Before cleanup proceeds, the worker
checks that its effective credentials cannot search the closed gate. It makes
the same check when sealing a receipt source or relying on its seal during replay.
The daemon probes the same gate before allocating a candidate or reader lease and
before promoting a candidate. Privileges or a filesystem ACL that allow search
through mode `0600` prevent admission. Existing tickets and storage charges
stay pending until cleanup runs with the barrier enforced.
The worker links the ownership ticket into
the journal and syncs that record before renaming the protected receipt over the
verified original. If the daemon exits after the rename, replay checks the link
and installed receipt and completes confirmation automatically. A receipt moved
before the worker recorded custody leaves the ticket and charge pending. To retry
an overwrite that did not complete, the worker takes the original back into
custody and retires the old authorization before reopening the receipt source.
After confirmation, the worker verifies the journal, its captured directories and
the receipt named in its `issued` record. That receipt also identifies the
completed inventory, which records the full set of directory identities before
removal starts. Replay verifies the set even if both a held directory and its
individual inventory entry disappear. It keeps the ticket and charge while an
identity is missing. Each directory's deletion record survives until the
worker confirms the whole journal has drained. The worker syncs the journal's `.drained` disposition before unlinking
`issued`. An empty journal without either record keeps its charge. To prove deletion of the empty journal across a restart,
the worker renames a second issued receipt over the verified journal inode.
Replay can verify the installed receipt and its authorization before opening
the seal. Only then can the ticket advance to `.retired`. A missing journal
without that proof keeps the ticket and charge pending. When downgrading to a
daemon that predates these tickets, stop the daemon and restore the workflow
database and artifact store together from a consistent pre-upgrade backup.
The older writer cannot finish pending cleanup in the new journal format.
Older markers without a directory identity can still use an existing ticket that records
the original device and inode. A filesystem worker reads the promotion intent relative to
the verified staging directory and checks that the opened file is a regular file.
After accounting for abandoned allocations, replay verifies the observed digest again
before acting on it. It awaits directory lookups and file-size checks in staging
and the digest store. Moves between them run on a filesystem worker using the verified staging descriptor.
Each move refuses occupied destinations. The service serializes publication and replay
and reserves space before queuing a move into staging.
Before rolling a digest back, replay opens the digest directory and holds it through
the rename. It verifies the manifest, lists entries and reads each object relative
to that descriptor. The verified file lengths determine the transfer's charge.
Before the move, SQLite records the digest directory’s device, inode and byte count.
The worker verifies the directory it actually moved. Replay also recognizes a
rollback identity link left by an earlier writer. An unexplained replacement
stays in place and the reservation survives.
Repair of an active digest keeps verified surviving files in place and quarantines damaged generations. Replay syncs both rename parents before retiring the intent.
A verified reader records its lease directory identity, digest and temporary byte charge.
Release persists a link to that marker and hands the loose objects to a background worker.
The charge and digest stay held through removal and the final parent directory sync.
Maintenance replays the marker after failure or restart.
Maintenance can then retry cleanup using their ownership markers. Periodic maintenance
skips live candidates and leases. Discard relinquishes a candidate before replaying its
publication intent, so maintenance can retry a failed replay in the same daemon.
Reconciliation inspects existing directories and leaves
unused artifact storage absent. Its failures log `repository_reconcile_failed` independently
of Workflow retention results. Artifact operation logs record the underlying error code
or class, including failures to clean up a digest or an abandoned candidate or lease.
Callers receive `artifact_unavailable`. A failed seal retains its original error as the
in-process cause. Unknown filesystem entries are counted for investigation.
The cleanup transaction rechecks ownership before removing digest files.

For truncated history, the materializer supplies a `shallow` file containing exactly the
frontier commit ids, one per line. Blame checks this boundary before walking. A merge at the
frontier can still have a retained first parent: `git_show` compares that explicit parent,
while blame conservatively stops at the shallow commit. A source base outside retained
history is usable only by the approved layer diffs.

### Recover a legacy allocation without a cleanup ticket

The old writer could delete part of a pending snapshot and exit with only its
original `owner.json` and the remaining payload. If the directory's original
identity was never recorded, the expected recovery outcome is retention. Startup
and subsequent reconciliation leave the marker and remaining payload in place,
log `legacy_pending_identity_required`, and reserve the full temporary-storage
allowance. The marker contains the allocation ID and nonce, but a replacement
directory can hold the same marker.

For a confirmed interrupted removal, obtain the **original directory's device
and inode** in decimal from an independent record made before the interruption,
such as a filesystem inventory of the allocation. Reading today's staging path
cannot establish its earlier identity. Set `namespace` to the artifact store's
`pending` directory for a snapshot or `leases` directory for a reader lease.
Set `id` and `nonce` to the allocation's recorded values, and
`owner` to the authentic marker file on the original volume. If there is already
a cleanup ticket for this ID, allow reconciliation to replay it. Otherwise use
the recorded device and inode to supply a hard link to the marker.

```sh
ln "$owner" "$namespace/$id.$original_dev.$original_ino.$nonce.cleanup.recover"
```

Cleanup requires the directory to have the recorded inode on the disk that holds the
artifact store now. The recorded device number can predate a restart and does not have
to match. Cleanup also checks the hard link against the marker inside the directory.
When a pending snapshot has a publication intent, reconciliation first recovers the
interrupted publication. If verification fails, the proof, rollback copy and storage
reservation remain available for another attempt. Cleanup can issue its removal ticket
after publication recovery succeeds. For a supervisor-owned lease, maintenance holds the
reservation until the supervisor confirms the provider group is empty and releases the
lease using its recorded nonce. A missing original, a replacement carrying the genuine
marker, or a copied marker leaves the request pending and the bytes reserved.

Two pending recovery proofs can each hold the full temporary allowance. If both
publications need additional space to quarantine a damaged digest, both can
remain pending. Each proof identifies its own staging directory. Restoring one
published digest from an independently verified copy lets replay verify it and
finish that staging cleanup, freeing capacity for the other repair.

Startup also accounts for outstanding supervisor leases missing from the filesystem.
Before issuing or replaying a removal ticket for a supervisor-owned lease, the
daemon claims cleanup in the database while the provider group is empty. A
provider can open its launch gate only while the lease is unclaimed. Startup resumes a claimed cleanup even if the daemon exited
before creating the ticket. Once the ticket is durable, the supervisor waits for
deletion outside the publication queue. Admission probes and individual native
cleanup operations take turns using the shared filesystem lock.
When verified cleanup completes, the daemon records deletion on the supervisor's
lease record before unlinking the final ticket. Repeated closure can then recognize
that deletion across restarts.

The pre-upgrade supervisor stored a lease ID and nonce. Its process-group
identity describes the provider processes. Neither record identifies the lease
directory inode. If the original device and inode are unavailable after the
group closes, supervisor cleanup leaves the lease pending. Startup reserves the
full shared temporary-storage allowance for that lease, which can block new
repository captures and materializations. An independently recorded original
identity permits the verified recovery above.

### Confirm a legacy deletion that left its ticket behind

The old writer could exit after removing an empty directory and before unlinking
its `<id>.<device>.<inode>.cleanup` ticket. Replay keeps the ticket and the full
storage reservation because a moved directory also leaves its old path vacant.

When independent evidence confirms deletion of the directory identified by that
ticket, the operator can record that decision in the artifact store. Set `ticket`
to the existing legacy ticket's full path and rename it in place.

```sh
mv -n "$ticket" "$ticket.deletion-confirmed"
```

Replay requires the ticket to be the marker's last link and the only entry
for that allocation. It syncs the parent, retires the ticket and releases the
charge. A surviving directory or another ticket keeps the confirmation pending.

For an older receipt writer, a `.confirmed` ticket establishes deletion of the
staging directory. Replay still needs the recorded identity of any payload
journal it must retire. A journal without that proof stays in place and the
allocation stays charged. If independent evidence establishes that both the
original and all journaled payload were already deleted and no journal remains,
the operator can record that disposition by renaming the exact `.prepared`
or `.confirmed` ticket to `.retired` without overwriting another ticket.

## Repository capabilities and security

The separate `dist/repository-mcp/server.mjs` bundle publishes exactly `read`, `search`,
`glob`, `git_status`, `git_diff`, `git_show`, `git_log`, and `git_blame`. It has no Mission MCP,
HTTP client, bearer token, Registry, or database import. Its launch runs through `env -i`,
receiving only the descriptor path and executable PATH. Provider credentials never enter it.

All operations share canonical POSIX path validation, case-insensitive sensitive segment
policy and Inspector's secret scrubber. Inspector's historical deny grant remains identical.
Symlinks expose only their target blob bytes; submodules are metadata, never traversed.
Binary content is metadata-only in diffs and unavailable as text. Byte reads are refused if
scrubbing would change the immutable bytes. Multiline scrubbing preserves line coordinates.
A private key header with no footer also withholds the body. Blame checks the
complete blob before requesting attributed lines and refuses a scrubbed file.
Worktree `read` calls can set `verifyAbsence` to confirm that an exact allowed path is
absent from the captured view. The reader returns an `absent: true` metadata item and
records its path in the audit. Local Inspector uses this behavior for ordinary worktree
reads and can continue after reading a deleted path. An empty read, a denied path, or an
unavailable blob does not confirm removal.

Git receives closed argv arrays and only descriptor-derived object ids. A disposable bare
wrapper points at the verified object directory without reading its Git configuration.
Global/system config, hooks, external diff/textconv, credential helpers, lazy fetching,
pagers, optional locks and network protocols are disabled. Alternates and grafts are refused.
Blame disables rename following and ignored-revision files, then validates returned paths
and commit membership. Its evidence ranges describe the actual returned lines, including
Git's end-of-file clamping.

Diffs resolve names before reading any body. They return bounded full-file replacement hunks
constructed from explicitly allowed blobs, with separate old/new half-open line intervals.
This intentionally differs from Git's minimal context patches: it avoids executing content
drivers and permits pagination without making a larger unrestricted patch. Each hunk carries
its literal path and modes; binaries and gitlinks carry metadata only. Log path filtering
compares retained parent entries and includes deletions; a boundary remains explicit.

Each attempt allows 128 calls and 32 MiB of serialized successful results. Persona repository
attempts have a 15-minute ceiling. Local Inspector repository access shares the Inspector
Command deadline (20 minutes by default). Per-call defaults are 1 MiB, 100 items and 10 seconds.
The per-call byte limit applies to what a call returns, not to the size of the file it reads.
The reader loads a blob up to 64 MiB, the largest object capture admits, then scrubs the
whole text and cuts the requested line or byte window from it. A small window into a large
file is served with the same coordinates, handles and paging as any other read. Other Git
command output stays bounded at 1 MiB. A blob over 64 MiB returns `oversized`, which fails
only that call: the review continues and still needs a usable query.
Search skips oversized, binary and invalid UTF-8 blobs. Diffs report those paths as
metadata. A missing allowed blob still fails the query. A result that
cannot fit one item fails explicitly. Partial pages carry a
limit and HMAC cursor bound to the snapshot, operation, normalized request and policy. Cursors
cannot cross attempts. When a call times out after making progress, search resumes at the
interrupted file and line, and log resumes at the interrupted revision. A time-limited
page can have zero matches and a continuation cursor. Failed, denied, cancelled and omitted items never mint handles.
Each admitted call uses one audit slot, including a call cancelled before it reads anything.
Once the call budget is full, queued requests return `budget_exhausted` before admission.
For a serial Inspector unit, the sealed journal also records the first search,
worktree read or assigned base read refused at this boundary. That single metadata-only record
performs no repository access and blocks acceptance of the unit. The reader, MCP
server, journal and reconciliation event bound use the same refusal policy.

Cancelled query audits record `cancellationScope` as `call` or `workload`. For a call
cancellation, Local Inspector can issue a replacement query under the same repository grant,
deadline, and query budgets. The cancelled call contributes no evidence. The review still
needs a successful query with usable results, and resolving an off-diff finding still needs
a verified read or absence proof for its path. Workload cancellation ends the review.
Older cancellation audits without a scope remain readable. An unscoped cancellation
received during review ends the review.

The reader assigns an unpredictable `evidenceHandleId` to each returned item that has both
an approved repository path and a line, raw-byte, or diff range. For example, a verdict can
cite a text hunk from `git_show` using its operation ID and handle ID. The commit message
from the same query is readable metadata. It has no range or handle and cannot serve
as a repository evidence reference. The same rule applies to metadata-only
items such as `glob` and `git_status` entries, even when they include a path.

Only safe identity, path, range, hashes and counts cross the audit channel. Repository bodies
stay between MCP and provider. At shutdown the MCP publishes its complete audit seal by atomic rename.
The supervisor checks its count and hash before accepting success. Audit write failure fails closed.
Verdict repository references must match that attempt's audited operation and handle. The first
dispatch owns the local run. A replay observer can stop or abort its own stream while the owner
continues. Reconciliation returns cloned, ordered in-memory events. Cancellation generations
prevent older commands from reviving work, and late verdicts cannot become successful results.

## Provider isolation and the executable gate

The provider reply is an object envelope, `{result: {kind: "persona_verdict", verdict: ...}}`,
with the append-only kind inside it. This satisfies the [structured-output object-root
contract](https://developers.openai.com/api/docs/guides/structured-outputs) while allowing
later result kinds. Null optional fields normalize to absence without changing stored Workflow
schemas. The repository's provider-schema registry tests both rendering and parsing.

The Claude and Codex adapters use the installed Claude Agent SDK and Codex SDK. They start one session
in an empty temporary home and working directory, use native image inputs and structured output,
and close the provider/MCP before releasing the view. They do not widen `LlmRunner`.

The isolated provider environment accepts `OPENAI_API_KEY` for Codex or
`ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` for Claude. The repository MCP receives
a separate environment with its descriptor and the configured Node executable.

The provider worker and the repository MCP run on Mission Control's own runtime, never on a
Node.js the operator installed. In the application that is the bundled Electron helper,
which runs as Node.js only with `ELECTRON_RUN_AS_NODE=1`; under `npm run dev` it is the
daemon's own Node.js. The bundles are built for that runtime, so no local install, version,
version-manager shim or PATH order changes which Node.js reviews a change, and the executable
locator is never asked for `node` on this path. The runtime's variables join the worker's
environment, so env-node launchers that resolve the private `bin/node` link inherit them,
and they are passed explicitly to the repository MCP, which starts from `env -i`. Without
its variable the helper starts as an application and waits instead of exiting, so before
leasing a checkout the daemon starts the runtime once with only `PATH=/usr/bin:/bin` and
those variables. A runtime that cannot start there fails the attempt with a message that
names it and the first error line it printed.

When the worker itself fails, the attempt names the cause: it could not start, it was
killed or timed out, it exited with a nonzero code, its reply exceeded the limit, it
returned nothing, or it returned an unreadable result. Exit failures carry the worker's
first error line from stderr, chosen by the same rule as the runtime check. An unreadable
result says whether the reply was JSON and, if it was, lists the failing field paths and
issue codes of the result contract without their values. Every launch value other than
PATH, HOME, CODEX_HOME, CLAUDE_CONFIG_DIR, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC and
ELECTRON_RUN_AS_NODE is redacted from that line, so a provider credential cannot reach the
run record or the daemon log.


Claude has no built-in tools or settings sources, uses strict launch-only MCP configuration,
and permits only the eight repository names. Its initialization inventory is checked.
Codex disables native action features and agents, uses read-only/never-approval settings,
disables image viewing through `features.view_image`, and excludes `functions`, `clock`,
`collaboration`, and `message_user` from the Code Mode callable registry.
Code Mode's transport wrappers remain, but their callable registry contains only the eight
repository tools. MCP annotations declare closed, non-destructive reads. A preflight rejects
any extra enabled MCP server. Codex 0.177.4 rejects the older `tools.view_image` override
and exposes an operator-input tool under `message_user` by default. The same configuration
passed the isolation and cancellation probe on 0.172.0, 0.174.0 and 0.177.4.

If Codex rejects an inventory configuration option, the startup diagnostic names the field.
Malformed TOML and unreadable configuration files get specific repair guidance without
disclosing the file path or contents.
Run `node --import tsx scripts/probe-repository-providers.mjs --codex-only` after
`npm run build:repository-mcp` to check the installed CLI against the localhost fixture.

Native inventories are not a stable SDK API. These adapters therefore fail closed unless
`<cli> --version` names a build at or above the oldest verified build for its provider:
`codex-cli 0.166.0` for Codex and `2.1.319 (Claude Code)` for Claude Code. The version is
parsed from that provider's own banner and compared numerically by major, minor and patch
component, so `2.1.1000` is newer than `2.1.319`. An older build, a prerelease suffix, or output
in any other shape fails with `unverified_build`. The Claude adapter passes the repository server
on `--mcp-config` (`mcpServersDelivery: "argv"`), which every accepted build reads; the SDK's
default stdin delivery would refuse builds older than 2.1.326 at startup. Newer builds are
trusted to keep the read-only repository tool setup, but the minimum does not replace the other
isolation checks: every build
still faces the Claude initialization inventory check, the Codex MCP server preflight and the
effort checks, so a build that exposes an extra tool is refused with its own reason. To raise a
floor, run `node --import tsx scripts/probe-repository-providers.mjs` against the new build, then
update `MINIMUM_PROVIDER_BUILDS` in `src/server/workflows/persona-workload/provider-build.ts` after its
isolation assertions pass.
An unsupported build, tool inventory or effort returns `capability_mismatch` with a closed
reason code. Script-based CLI launchers resolve `env node` through a private link to the
configured Node runtime.
There is no prompt-only, direct-file, or repeated-session fallback. Unsupported Claude `xhigh`
effort fails rather than silently changing the resolved execution.

After building the bundle, run `node --import tsx scripts/probe-repository-providers.mjs`.
It uses the real installed SDK/CLI paths against localhost model fixtures, spends no model
tokens, and verifies native images, multiple calls, exact callable inventories, matching line,
raw-byte and diff ranges, terminal results, cancellation and lease release. The source MCP and
reader tests run without provider binaries. `npm run smoke` verifies both built MCP entrypoints.

### Gemini Local Inspector workers

Ordinary and serial `inspector_review` workloads support both [Gemini transports](configuration.md#gemini-local-inspector).
Repository-reading Personas (`persona_review`) still require Claude Code or Codex. The worker
gets the repository MCP descriptor through the launch contract and the MCP process gets no
provider credentials. Both workers require audited repository evidence before accepting a pass.

- `sdk` uses `@google/genai` and the MCP client. It checks the eight-tool inventory, runs
  bounded tool turns and requests a final structured response without tools.
- `headless` runs `agy acp` in an empty working directory with a private `--gemini-dir`.
  It preserves the user's home for Google login, disables client filesystem and terminal
  capabilities and stays in default permission mode. Mission Control approves only allowed
  repository MCP requests. This is best-effort ACP permission denial. Unlike Claude's
  disabled built-ins or Codex's read-only sandbox, it depends on agy asking permission.
  The prompt carries the schema and a malformed verdict gets at most one repair turn.

`GET /api/inspector/status` returns `localReviewCapability` from the workflow preflight helper.
It checks local credentials or CLI availability and version, and reads cached model IDs without
calling a model. An uncached catalog cannot confirm availability. An unoffered headless model
falls back to the account default. Only `blocksExecution: true` stops preflight.
`authState: "unverified"` means the next review checks authentication. A failed login can
report `unavailable` with `blocksExecution: false`. After reauthentication a successful review
clears the warning. The daemon remembers these results in memory, invalidates them on provider
or transport changes and associates SDK results with the credential digest.

Completed and failed multi-turn workloads record known usage across turns against the actual
model when identified. Only confirmed `api` billing is eligible for Standard API pricing.
`quota-only`, `unknown` and missing billing remain unpriced (`costUsd: null`). Exhausted quota
blocks review without an automatic retry. Transient capacity failures can use bounded backoff.

## Provider sign-in

Local Inspector and personas with read access resolve the selected provider's credentials before materializing the repository. Explicit daemon credentials take precedence. Claude accepts `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` and can reuse the current macOS user's standard Claude Code Keychain login. Codex accepts `OPENAI_API_KEY` and can reuse a ChatGPT file login from the daemon's Codex home. Each workload reads the login again and copies only its access token, with identity tokens for Codex, into a private home. Refresh and rotation stay with the original CLI, and the refresh token is never copied. A copy must remain valid through the review deadline. The repository MCP receives a scrubbed environment.

### Local Inspector login recovery

For the standard macOS Claude Code login, Local Inspector can ask the installed CLI to run
its normal renewal once. It runs `claude auth status --json` outside the checkout with no
input, discarded output and an eight-second limit including version discovery. It requires
the same supported CLI build as review. This command starts no model turn. Claude Code
decides whether it can refresh. Only a fresh Keychain read can establish readiness.

- For an expired login, Inspector tries the CLI and rereads before dispatch. For a login
  that is valid now but expires before the deadline, it saves the CLI check for expiry.
  An earlier renewal can release the wait without starting the CLI.
- If Claude refuses a copied login, Inspector tries the CLI immediately as part of the
  existing single fresh read. A refused copy cannot launch again. The comparison uses
  an in-memory digest. A restart that loses that comparison leaves the rejection blocked.
- When the preflight still fails, the run stays visibly blocked. The daemon checks
  once a minute for up to 25 minutes, bounded by the serial operation deadline. An
  unavailable or unreadable Keychain alone permits passive checks only. Neither a
  CLI success code nor a failed lookup grants permission to start a provider.
- With a usable login, the engine queues the same attempt on its frozen submission.
  It rechecks live grants, owner, repository snapshot and normal review limits.
  Serial reviews verify their accepted prefix and run the missing work. No repair
  round or extra Command allowance is granted. Only a successful review can verify
  the change. Cancellation or a newer submission supersedes the wait.
- At exhaustion, the run remains blocked. Open Claude Code or sign in with `/login`.
  Submit fresh evidence for [automatic recovery](workflows.md#automatic-local-inspector-recovery).
  Under the original policy, retry if Runs offers that option.

Explicit daemon credentials, other providers, custom configuration directories and
repository-reading Personas never start this CLI check or login watch. A provider
refusal still earns at most one immediate reread within the original deadline. An
unchanged rejected credential or a second refusal leaves the stage blocked. For
Codex, sign in with `codex login`. If a daemon credential such as `ANTHROPIC_API_KEY`
was refused, update it in the daemon launcher and restart the daemon. A GUI launch
may have a different environment from an interactive shell.

## Local Inspector inventory contract

The Phase 1 planner in `src/server/workflows/local-inspector-plan.ts` prepares inputs only.
The opt-in serial coordinator uses these inputs for new submissions. GitHub Inspector and publication matching keep their current behavior. An inventory is never a
verdict or evidence that anyone read the code.

### Subject and proof

Use the existing reviewed commit precedence and freeze the comparison once. The optional
`streamingInventory` mode requires full IDs and tests tree equality without listing names.
The verified stacked base still wins. Supply `planLocalInspector` with the submission ID,
artifact digest, active materialized lease, comparison, reviewed commit and publication tree.
Keep the lease through iteration and call the plan's `close()` before releasing it. The
materializer owns active-claim validation. The planner checks the returned identity, sealed
merge base, commit hashes, tree and policy version. A synthetic commit outside the lease
requires its exact commit body, verified against the submitted ID and captured parent.
Only the sealed worktree tree or its normalized comparison tree can prove publication.
A different projection, including one that excluded local artifacts and has no matching
sealed tree, requires compatible capture. There is no fallback to a checkout or evidence diff.

Two isolated tree walks and a NUL-delimited raw diff must agree on every raw path, mode,
object ID and status. Renames are independent removals and additions. Symlinks supply
literal bytes. Submodules are never traversed. A nonzero exit, stderr, malformed record,
missing object, or incomplete walk refuses the operation. The planner never returns a
partial listing as an empty comparison.

### Disposition and replay

- `refused` names a failure class and, when known, an opaque entry ID.
- Under the original policy, `incomplete` has a paged inventory and explicit gaps. It releases no units. Unapproved,
  undecodable, colliding and tag-like names stay opaque. The planner checks whole blobs for
  secrets before slicing. Redacted content, binary or invalid text, gitlinks and LFS payloads
  need separate proof. There is no special-check bypass. Future checks must bind both
  object IDs, the policy and the consumer scope. Generated and vendored text takes the full
  text path. No generator, filter, hook or submitted tool runs.
- `planned` exposes `pages()` and a reproducible async `units()` iterator. The version 1
  root binds the frozen subject, policy, model, capacity, framing, entries and ordered unit
  digests. Under the original policy each entry identifies a directory group and obligations for consumers,
  registrations, schema pairs, tests and, where applicable, removals and surviving callers.
  These require later review against both sides, including unchanged consumers.
  `matchesPlan` compares complete inputs in any order. It cannot establish model coverage.

For eligible small inputs the isolated Git renderer uses the same `--minimal` alignment
as the count check, with ordinary or zero context as selected by the caller. It performs
no compact retry. It omits optional function labels from hunk headers before replay and
prompt sizing because only the coordinates are verified. Each aggregate patch section must
match the sealed paths, mode transition and abbreviated object IDs. A mode-only change
requires both mode lines even though it has no hunks. Every hunk is replayed against both
blobs, including skipped spans and final newline state. Only verified unchanged lines
separate edit blocks, even across hunk headers. If a block removes and adds the same
complete line, including its terminator, replay refuses the patch before counting its
ranges. A line can still move between separate blocks. When multiple blocks include
both removals and additions, the planner checks their totals against a separate
`git diff --minimal --numstat -z` of the two sealed blobs. This check binds both
object IDs and caps output at 256 bytes. It rejects extra edits hidden by matching
different copies of a repeated line before releasing ranges. Larger inputs use per-file edits
or full replacement extents for type changes and pathological pairs. Each core carries
a side, half-open byte offsets, one-based line, count of lines completed and content digest.
Packed prompt headers use the starting line and byte offsets of each piece.
An unterminated final line counts once. The planner reconciles packed intervals against the
inventory before exposing any unit. Replaying a unit verifies its exact digest.

### Bounds

- The existing tree and blob limits apply. Each Git stream has a 30-second deadline,
  a byte cap and a 64 KiB maximum inventory record. A timed-out stream fails even if
  Git then exits successfully. The reader sends SIGTERM, escalates to SIGKILL after
  500 ms if necessary and waits for the child to close before releasing the private
  Git wrapper. Initial planning allows ten minutes. Replay uses the operation's cancellation signal and bounded Git calls. Expanded blob pairs are capped at 1 GiB. Anonymous SQLite scratch space
  holds metadata only, with a 128 MiB limit and a 2 MiB page cache. Pages hold up to 128
  entries. The planner itself owns no durable checkpoints.
- At most 4 MiB of paired source enters a Git patch operation with at most 12 MiB of output.
  If a multi-file patch exceeds the output cap, the planner discards it and checks each
  modification separately. A modification over either cap uses both sealed replacement
  extents. Packing takes whole edits, then lines,
  then UTF-8 code points, with a positive advance or a refusal. At most 100,000 units
  are admitted. A unit uses the existing model byte cap for a fitting single patch,
  otherwise the lower of that cap and 400,000 bytes.
- Render the local prompt with actual prior findings and recheck UTF-16 length, UTF-8
  bytes and token headroom. Serialized prompt bytes are reported separately. Without
  trusted capacity, the planner budgets one token per UTF-8 byte in a 128,000-token
  window with 32,000 for tools and reads, 16,000 for reasoning and 8,000 for replies.
  These are planning bounds. The internal serial path measures the complete assignment and reserves room for its reply.

## Serial Local Inspector

[Automatic Local Inspector recovery](workflows.md#automatic-local-inspector-recovery)
pins `reviewer-v1` on new captures. Older `automatic-v1` submissions keep the original evidence contract. The injected test path also supports the original
shared deadline. A compact or ordinary patch that fits in one request starts with
one workload. The review can finish in that call if the first response provides
enough verified evidence. See [Automatic recovery limits](#automatic-recovery-limits)
for follow-up calls.

For larger patches, the planner supplies ordered content units and the
same configured reviewer assesses groups of up to four receipts at a time. The last
integration call covers all groups, including unrelated directories. Each child queues
separately on the daemon review scheduler. The entire operation shares one outer
deadline, one execution reservation and at most one copied-login reread.

### Evidence and limits

For `reviewer-v1`, the daemon verifies the submission, coverage of the assigned
patch and the origin of cited evidence. Inspector decides which dependencies
to investigate. The daemon never estimates mandatory work from declaration
counts or the number of matches for a module name.

- Each call receives up to 16 assignments and a bounded, scrubbed summary of
  upstream checks and submitted evidence. It includes the command, status, exit
  code, captured revision, evidence round and any omissions. Image captions
  provide context only. Inherited evidence and skipped checks cannot establish
  that a check passed on the current revision.
- Whole-blob scanning precedes slicing. A modified file with an unchanged
  sensitive fixture can supply verified edits only when zero-context replay
  succeeds and the edited lines are identical after scrubbing. Changed or
  ambiguous sensitive bodies, binary content, LFS pointers, gitlinks and denied
  paths receive explicit omission markers. Denied names remain opaque. MCP
  keeps its existing path, redaction and byte-read rules.
- A verdict names every assignment and cites a successful lookup from the same
  call and snapshot. Assignments may share a citation. A successful search with
  no matches can be cited by operation ID. A refusal can explain a request for more
  evidence, never a pass. Lost audits and mismatched identities still block.
- For single, content, group and integration calls the daemon uses the repository
  reader on the sealed worktree before provider dispatch. It requests one line
  at each distinct prior location (line one for a file-level finding), with
  absence verification. The daemon stores those queries and handles with the
  workload before sharing scrubbed results. They precede the sealed MCP journal
  in the receipt's audit digest. The reads and rendered evidence draw on the
  unit's tool allowance, reserving at least half the calls and half the
  query bytes for the reviewer's own MCP lookups.
  Missing, denied, redacted and over-budget lines provide no closure proof.
  If escaping a line makes it too large for the prompt, the lookup still
  counts against the budget and the audit retains no citable handle.
- To close an issue the reviewer must name its prior fingerprint and cite a
  successful direct worktree read in this call. The line handle must cover the
  earlier line on the exact path. For a file-level issue any line on that path
  qualifies. For an absent file only the exact absence operation ID qualifies.
  A line past the end of a shorter file does not prove the file is absent.
  A search hit, a diff, a byte handle or a previous call's ID cannot close it.
  Omitted findings carry forward even when the pre-read succeeded.
- Large reviews pass immediate assessments and summaries to the next reviewer.
  The daemon retains the full source tree, findings and resolution proofs.
  A clean integration reply cannot erase a child finding or question. Explicit
  gaps return through the Check's fail edge to the implementing session. Missing
  permission, failed authentication and unavailable providers still require
  operational recovery.

The following detailed search, anchor and confirmation rules describe the
original serial contract, including submissions pinned to `automatic-v1`.

- The supervisor requires both repository evidence and `local_inspector_unit_v1`.
  The strict `inspector_unit_v1` result names the unit, each assignment, evidence,
  interactions, findings, resolutions, gaps and saturation. A legacy clean reply cannot
  satisfy this contract. The validated request selects one shared result contract for
  provider schema generation, reply parsing and supervisor checks.
  The first provider return spends the shared Command execution even if validation
  fails. Each dispatch records its own duration, usage and known cost. Missing cost
  stays unknown.
- Phase 1 proves delivery of the exact old and new extents, including split lines.
  An assignment binds all of one path's extents in this call to their source digests
  and mode checks. The reviewer must also cite a fresh read of the assigned worktree
  byte, an exact absence operation for a deletion or an exact listing for an empty file.
  Ranges use the verified comparison tree. If a worktree blob differs, the planner
  checks that cleaning CRLF produces the exact comparison digest before mapping
  the anchor to a raw byte. An unexplained difference blocks the review.
  The search of each selective module name and indexed top-level or exported declaration must account for every hit,
  including unchanged consumers. Comments, string literals, non-code documents and indented local
  bindings are excluded from declaration seeding so prose and local variables do not trigger false
  mandatory searches. When assignments share a search term, each must
  report all handles from a complete, untruncated matching search. They can use separate searches.
  Every hit from every mandatory search needs a disposition. One audited
  hit can support several edits in one or more assignments. Report each
  combination of assignment, edit and handle once. Repeated declarations keep
  their offsets so each split assignment requests its own searches. Within a
  mixed assignment, one search covers a repeated name only when each declaring
  edit accounts for every hit. Module-only searches allow the reviewer to choose
  the responsible edit. The inventory seeds up to 32 distinct top-level or exported names and up to
  131,072 occurrence offsets per side of a file; additional declarations remain in the diff for review
  without aborting the operation.
  A failed search, including one initiated by the reviewer,
  requires a later complete search with the same inputs in the same call. A queued
  search keeps its normalized input hash even if cancelled before repository access.
  Exploratory searches and reads beyond the mandatory assignment may paginate without failing audit
  verification, and exploratory searches do not require listing every hit in interactions; any
  interaction reported from them is still validated against the audit journal.
  The supervisor checks journal availability and ownership. The serial verifier
  uses the ordered journal for both acceptance and recovery. A denied or
  unavailable worktree read needs a later successful read of the same normalized
  request with usable evidence. An empty result, a partial page, another window or a line read in
  place of a refused byte read cannot clear it. The daemon records unresolved
  searches and reads by input hash and operation ID. A reviewer may add links with
  fresh audited reads.
  The search seeds cannot identify every semantic dependency. Reviewers must flag
  inconclusive evidence. Unsupported special checks, truncated mandatory searches, conflicting
  dispositions and missing or foreign handles keep the review incomplete.
  Opposing dispositions conflict when they concern the same edit and overlap in
  the same consumer. A block is identified by its path and the number of unchanged
  bytes before it. Split pieces and both sides of a replacement share that position.
  Intervening context separates independent edits. Compare half-open byte ranges for two byte reads and line
  ranges otherwise. The reader uses the same Inspector unit descriptor for
  worktree byte-to-line coordinates, refusal auditing and assigned base ranges.
- Each group forwards every assignment's assessment through final integration,
  including clean conclusions without interactions or findings. The daemon pairs
  assessments by ID with their original anchors, range digests, modes, checks and
  searches. Group assessments retain their nested sources. The parent receives
  inherited interactions, findings and verified resolutions alongside the source tree.
  Each interaction names its originating assignment and one verified edit ID
  from its ranges. An assignment without ranges uses edit ID zero. New links
  discovered during synthesis cite the responsible nested assignment and edit.
  Child assignment IDs identify the assessments and confirmations due in that call.
  The daemon keeps call IDs and receipt hashes for replay and omits them from
  provider prompts.
  Group and integration calls can reopen an old range from a nested content assignment
  using repository read with layer `base` and unit `byte`. The reader restricts the
  window to one assigned extent and checks the entire extent's SHA-256 against the
  verified inventory before returning bytes from the sealed comparison base. These
  queries share the call's evidence budget. A failed or incomplete base read blocks
  publication. Base handles cannot prove a worktree anchor or close a prior finding.
  If a group needs more than 50 confirmations in a parent item or the bounded
  prompt cannot fit the evidence, the review stays incomplete. The confirmation limit
  applies separately to each child in final integration. Each reviewer confirms the
  assigned child interactions or reports
  a gap. A parent reopens an anchor for every child. Handles never grant access
  across calls. The root receipt carries the findings from each child and synthesis
  call in review order. Those findings drive both resolution conflicts and the
  aggregate verdict. Each resolution in the daemon
  carries the prior fingerprint, originating unit and call, audited operation
  and evidence IDs, and the worktree path with its line range or verified absence.
  Only resolutions carried into integration or verified in the final call can
  close a prior finding. Disputed resolutions require a gap.
  Only the aggregate applies the Command threshold and publishes retained findings.
  The Command artifact service encodes findings, checks the retained digest and
  reads the findings back for comparison. The aggregate records the verified
  artifact ID and digest. A clean review needs no findings artifact.
- Serial capacity scales with the configured model's context window. Unknown or standard-context
  models use a conservative 128,000-token envelope (counting UTF-8 bytes against 64,000 for the
  final prompt, 32,000 for tool framing and 24,576 result bytes, 16,000 for reasoning and 16,000
  for the reply). Long-context models (1M-token tier) use a 512,000-token envelope with 128 KiB
  of repository query result bytes (138,496 reserved for tools and framing, 16,000 for reasoning
  and 16,000 for the reply, leaving 341,504 bytes for the rendered prompt) and a proportionally
  raised serialized transport ceiling. Each content
  call takes up to eight paths and 64 core ranges. Before recording a unit, the planner
  uses the dispatch renderer to count the complete prompt, anchors and searches.
  Every call reserves reads for both brief candidates and for AGENTS.md and CLAUDE.md
  at the root. Single and content calls also reserve those two guidance reads in
  each distinct ancestor directory. An absence check costs a read. Synthesis uses
  the resulting assessments and can reopen disputed guidance within its own budget.
  It splits content to fit both the prompt and the 128-call reader budget.
  The planner counts matching lines for each candidate module and declaration search term across
  all verified regular text files in the sealed worktree (changed files first, then unchanged files),
  capped at the 50-interaction saturation ceiling. Any term that reaches 50 matches across the
  worktree or would overflow a single entry's interaction or query budget is demoted to
  `advisorySearches` so high-fan-out symbols and generic file stems do not block the review as
  `unsplittable`. Multi-file units whose combined selective mandatory interactions reach 50 still
  split across separate units before dispatch.
  A trusted override can change only the context window. Tool, reasoning and reply
  reserves stay fixed for explicit overrides. The plan identity binds the resulting prompt budget for
  sizing, content dispatch, group synthesis and final integration.
  The operation allows 32 MiB of checkpoints and 2,000 new finding
  rows within 4 MiB before deduplication. Storage and worker limits still apply.
  Exhaustion means incomplete. The provider stays fixed.

### Checkpoints

Schema 154 adds `workflow_inspector_operations` and `workflow_inspector_units`.
The operation stores the manifest root, snapshot and identity digests, generation,
deadline, allowance, progress, active call, retry count, gap and final receipt.
The supported call roles are single, content, group and integration. Page references are hashes and ordinals into the reproducible inventory.
Rebuilding it from the leased artifact avoids storing another copy of source text.
The daemon commits the audited unit receipt and workload completion in the same
transaction. Each receipt retains the bounded, validated result with its audit
and input digests. No prompt or provider reply goes in the workflow event log.

A driver can reopen an identical attempt and verify its committed prefix. A generation
change fences an old driver. The operation ledger checks the current claim inside
the workload insertion transaction. The internal Command result carries the accepted
aggregate's authorization check alongside its outcome. Publication rechecks the same policy,
frozen comparison, repository binding, running attempt, submission, run and ready
snapshot as receipt acceptance. That check and the Command receipts share one
transaction and require the same generation and exact accepted aggregate.
A rejected call settles in the transaction that records its gap or its bounded
continuation. If teardown is unconfirmed, the checkpoint keeps the outstanding
call and unit IDs. A copied-login retry shares the original step deadline.
Persistent refusals include sign-in guidance without exposing the provider
diagnostic. A call still in flight or
an unresolved gap requires reconciliation before any further work. A retained artifact can be reused only with
the matching digest. The Command sees a verdict only after the aggregate transaction
checks the ordered receipts, workload and spend records, audits and active authority.
Only a published aggregate pass qualifies for a Shipping match on the same tree
and base. An incomplete result never qualifies.

When reopening a version 1 reviewer on its original attempt, prefer the
current inventory. If the sealed page hashes differ after a redaction
upgrade, the planner can reproduce the earlier labels for unchanged context
on verified edits. It keeps the current redaction checks on edits and prompts.
It cannot restore a withheld body. The original manifest root, operation
identity and receipt inputs must still match exactly.

Version 2 automatic operations use a stable manifest and unit key. The prompt
labels the submission round as current. Text artifacts and image captions
keep their original capture round, so inheriting them on Resubmit leaves
the prompt unchanged.
The submission, round, segment and attempt still identify the writer. At a
stop the gap record seals the accepted chain, recovery instruction digests,
issues from the failed correction and any preceding attempt. An unchanged resubmission within the same review
of the same run and node may replay this prefix. The daemon verifies every
source chain before dispatch and again at publication. It replays each unit
through the verifier against its original call and audit, with the newly
computed input digest. Calls, cost and receipts remain on the original attempt.
No graph receipt or previous aggregate crosses submissions.

### Automatic recovery limits

Both automatic policies share the outer call and time limits below.
With [`reviewer-v1`](workflows.md#automatic-local-inspector-recovery), the reviewer
can finish after an optional query hits its budget. A material gap returns a
specific evidence request to the implementing session and holds publication.
The daemon retries a failed Git comparison once before requesting restoration.
An invalid closure uses the affected reviewer's one correction. Its replacement
gets fresh reads and handles. Completed units stay accepted, and the correction
retains new findings and questions from the rejected reply. Another invalid
closure stops with `resolution` and keeps the merge on hold for Inspector.
The same correction covers malformed replies, assignment mismatches and
conflicting closures. A later report of a previously closed issue requires
a fresh review of the contradiction and keeps the finding open. Only assigned
questions and findings on changed paths may carry forward. Unverifiable
obligations, including those detected while rejecting malformed structured
output, stop the review. A failed correction cannot buy another correction
through Resubmit. Earlier `automatic-v1` submissions retain the focused checks
described below.

Schema 155 adds progress and retry records alongside the existing operation.
For N admitted units, allow one binary subdivision each. Budget N refused
parents, up to 2N leaves and 2N - 1 reductions. For each of those 5N - 1 scopes,
budget an initial review, one clarification, two focused checks and two repeat
syntheses, plus one correction and two replacement calls shared between
transport retries and restarts after interruption. At most one of the two
can replace an interrupted call for a given unit on the same snapshot.
An unchanged Resubmit carries that restart count with the verified prefix.
Add one copied-login
reread for the operation. The hard launch limit is `9 × (5N - 1) + 1`. The
absolute deadline is the earlier of seven days and that limit times the Command
timeout from admission. Discovery and extra synthesis calls draw from this same
allowance. No child extends it. Each review retains the bounded query, interaction
and confirmation limits above. A context refusal must yield smaller prompts.
A lone range under 256 bytes cannot be split again.

For `automatic-v1`, a reported gap stays attached to the original assignment. A named caller check
must match exactly one removed declaration of that name. After packing or
subdivision, the assigned old range must contain the entire indexed proof
window. A window that crosses a child boundary keeps the merge on hold.
For a synthesis receipt, the daemon searches only the assignments
beneath that receipt and focuses on the unique matching source. A second
occurrence within the cited receipt keeps the request ambiguous, even if the
reviewer rereads one of the ranges. A single character can name a declaration.
The index preserves trailing dollar signs, so a search for `caller` cannot
verify a gap for `caller$`. An exact indexed name such as `review` takes
precedence over the filter for vague requests.
An unnamed request requires a single possible declaration before clarification
can identify it.
The focused review must reread the indexed base window containing the
declaration name, search for it by name and account for every surviving
caller. The window is at most 512 bytes so a large deletion can fit the
query budget. The reader still checks the digest of the entire assigned range.
A complete search can return zero hits. An unrelated search, an ambiguous edit
or a check without a verifier leaves the merge on hold. For example, a symbol
search cannot establish whether registration happens before initialization.
For each missing disposition, the verifier records the audited handle and
the responsible assignment and edit when known. Focused calls repeat required
searches and verify the same edit and consumer coordinates with fresh handles,
even when another edit already accounted for that caller.
The scope shares a two-pass ceiling even if the wording changes. The second
pass seeks counterexamples in a new context. Repeat synthesis includes the
accepted evidence. Unverifiable source, unknown ownership, unresolved conflicts
and exhausted budgets hold the review.

For an authorized automatic review, the supervisor commits a rejected verdict
and its correction or hold together. A restart can resume that correction
without spending another Command charge or extending the deadline.
The ledger checks the shared replacement allowance in the same transaction
that records a transport retry or an interruption. Transport waits persist a
due time and release the check and model slots.
The engine uses the ledger time to resume the same attempt, including on
startup. A missing retry time holds the review. Only an interrupted attempt
without a recorded delay can resume immediately. The engine confirms
cancellation before retrying an interrupted launch. Returned calls
without verified receipts remain charged. A replacement launch has a separate
call ID, and a provider may bill both. Verified receipts replay locally on the
same frozen operation. Changes to the snapshot or execution identity require a
fresh submission.
