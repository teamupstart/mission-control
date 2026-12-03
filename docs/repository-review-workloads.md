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
  Executor --> Provider[One Claude or Codex SDK session]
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
contents match. Directory identities travel only in the local stability fingerprint.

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

Publication records the directory's device and inode. Replacing a missing generation
keeps its original charge even while other runs use the new copy. If the directory is missing when
the final claim and reader lease are released, cleanup records a failure and keeps its
byte charge through restart. A fresh capture of the same digest takes a separate charge.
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
records a deletion error for the affected copy so maintenance can retry. Startup releases provisional
claims and reclaims marked pending and lease directories. A submission still capturing
after restart can replace its released claim in a new promotion transaction, even when
another active submission holds the original digest. An evidence-recovery child reuses its
parent's frozen digest. Replaying inheritance keeps an existing provisional claim or
restores a released claim for that same digest before activation. A publication intent beside the
candidate identifies a rename interrupted before database commit. If installing an owner
marker fails, the allocator removes the temporary directory it just created. Before
sealing or writing a lease, it flushes the marker and syncs the allocation directory
and its parents through the directory containing the artifact root. Failed seal and
materialization attempts relinquish their temporary directories even if removal fails.
Once the payload is gone, a durable link to the owner marker survives outside the
directory until removal completes. Recovery checks the directory device and inode
before retrying a removal interrupted by daemon exit.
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

Per-attempt defaults are 128 calls, 32 MiB of serialized successful results and 15 minutes;
per-call defaults are 1 MiB, 100 items and 10 seconds. Blob/command buffering is also bounded
at 1 MiB. A direct read of a larger blob returns `budget_exhausted`, even for a small
requested window. Search skips oversized, binary and invalid UTF-8 blobs. Diffs report
those paths as metadata. A missing allowed blob still fails the query. A result that
cannot fit one item fails explicitly. Partial pages carry a
limit and HMAC cursor bound to the snapshot, operation, normalized request and policy. Cursors
cannot cross attempts. When a call times out after making progress, search resumes at the
interrupted file and line, and log resumes at the interrupted revision. A time-limited
page can have zero matches and a continuation cursor. Failed, denied, cancelled and omitted items never mint handles.
Each admitted call uses one audit slot, including a call cancelled before it reads anything.
Once the call budget is full, queued requests return `budget_exhausted` before admission.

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

The dedicated adapters use the installed Claude Agent SDK and Codex SDK. They start one session
in an empty temporary home and working directory, use native image inputs and structured output,
and close the provider/MCP before releasing the view. They do not widen `LlmRunner`.

The isolated provider environment accepts `OPENAI_API_KEY` for Codex or
`ANTHROPIC_API_KEY` and `CLAUDE_CODE_OAUTH_TOKEN` for Claude. The repository MCP receives
a separate environment with its descriptor and the configured Node executable.

Claude has no built-in tools or settings sources, uses strict launch-only MCP configuration,
and permits only the eight repository names. Its initialization inventory is checked.
Codex disables native action features and agents, uses read-only/never-approval settings, and
excludes `functions`, `clock`, and `collaboration` from the Code Mode callable registry.
Code Mode's transport wrappers remain, but their callable registry contains only the eight
repository tools. MCP annotations declare closed, non-destructive reads. A preflight rejects
any extra enabled MCP server.

Native inventories are not a stable SDK API. These adapters therefore fail closed unless
`<cli> --version` names a build at or above the oldest verified build for its provider:
`codex-cli 0.166.0` for Codex and `2.1.319 (Claude Code)` for Claude Code. The version is
parsed from that provider's own banner and compared numerically by major, minor and patch
component, so `2.1.1000` is newer than `2.1.319`. An older build, a prerelease suffix, or output
in any other shape fails with `unverified_build`. Newer builds are trusted to keep the read-only
repository tool setup, but the minimum does not replace the other isolation checks: every build
still faces the Claude initialization inventory check, the Codex MCP server preflight and the
effort checks, so a build that exposes an extra tool is refused with its own reason. To raise a
floor, run `node --import tsx scripts/probe-repository-providers.mjs` against the new build, then
update `MINIMUM_PROVIDER_BUILDS` in `src/server/workflows/persona-workload/providers.ts` after its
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

## Provider sign-in

Local Inspector and personas with read access resolve the selected provider's credentials before materializing the repository. Explicit daemon credentials take precedence. Claude accepts `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` and can reuse the current macOS user's standard Claude Code Keychain login. Codex accepts `OPENAI_API_KEY` and can reuse a ChatGPT file login from the daemon's Codex home. Each attempt gets a private Codex home with access and identity tokens. Refresh and rotation stay with the original CLI. The repository MCP receives a scrubbed environment.

If a login is missing or expired, sign in again with the named provider or configure its credential in the daemon launcher. Restart the daemon after changing its launcher environment, then retry the review. A GUI launch may have different environment variables from an interactive shell.
