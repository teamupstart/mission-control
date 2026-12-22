# Worktree cleanup that stays resolved

**Approved direction** · Give the operator one stable Inbox case per problem, a durable result for every attempt and an explicit way to permanently remove all selected eligible worktrees. When the checkout is gone, offer record repair or archive recovery instead of another delete.

[Review the five implementation phases and their merge order](phased-plan.md)

## What brought the alert back

**I observed the same dismissal stop matching twice.** A full sweep included a cancelled scout whose archive capture still fails. The lighter check dropped that scout because its checkout was missing. Both views retained a quarantined slot. Dismissal applies to the combined list, so changing between one and two rows changes whether the whole card is visible.

| UTC on 21 Dec 2026 | Persisted issues | Saved dismissal matched |
| --- | --- | --- |
| 00:59:53 | Pool slot | Yes |
| 01:00:21 | Pool slot + archive task | No |
| 01:00:31 | Pool slot, same sweep time | Yes |
| 01:01:21 | Pool slot + archive task | No |
| 01:01:23 | Pool slot, same sweep time | Yes |

I sampled the live database read-only every half second for 90 seconds and recomputed the Inbox occurrence from the stored rows. The two increases coincide with logged task-end sweeps reporting zero reclaimed. The decreases happened between sweeps. The dismissal was recorded at 00:18:57 UTC. At the earlier 00:59 check, all 64 retained summaries back to 22:24 UTC included both blockers. Those 64 summaries record sweep observations. They cannot count user actions. The table predicts visibility with the category enabled. It does not measure delivery to an OS notification center.

### Two different problems

| Case | Evidence at inspection | What follows |
| --- | --- | --- |
| Completed chat, native pool | The checkout directory was absent and the main repository listed no such Git worktree. The pool marker and task lease still matched. The slot was quarantined for unknown occupancy after a process listing omitted a PID. Retention was observing an unreadable path. | The lease and quarantine still exist. The old PID diagnostic cannot establish current use. Pool reconciliation only scans existing paths, then treats a missing scan result as unknown or occupied. The pool still reported that at 01:01 UTC. |
| Cancelled scout, disposable Git checkout | Both the target directory and registration were missing. The branch remained. The failed capture job recorded 231 attempts and reported that the checkout was unavailable. The source scout had a separate partial archive with zero artifacts. | The archive obligation is real. Git branch existence does not prove report recovery. Startup logged a failed resume at 00:15:58. The job last tried at 00:39:19. Retention independently recorded an attempt at 11:32 UTC on Dec 20 with retry due Dec 21 at 11:32 UTC. |

These are distinct counters. Capture can run during startup or teardown. A retention retry uses its own backoff. Reading the last failure on a sweep does neither. No attempt ledger links a particular Inbox click to that capture, to a specific pool refusal or to successful removal. The logs do not establish who removed either checkout or when. No cleanup was run to test a theory.

**Historical duplicates.** There were 31 legacy reports titled “Worktree cleanup needs you”, with 20 distinct bodies, 27 mentioning both blockers and zero unread. The newest was at 05:32 UTC on Dec 20. Identical text recurred historically. It does not explain two new report deliveries in this sample. The live fold creates at most one cleanup card. Repeated state events and renewed visibility are different from duplicate report rows or confirmed duplicate desktop alerts.

**Evidence boundary.** Both affected task records had no current session link. Control other sessions initially timed out. After access became available I checked the two affected sessions and the five prior planning and phase sessions. Mission Control returned “No such other live session” for all seven. No historical conversation was available through that reader. The account above uses task and cleanup records, archive jobs, report history, Git registration, directory checks and daemon logs. Operator identifiers, paths and transcripts are omitted.

## What shipped and where it breaks

Reviewed at `3bf150022`. The unique matching managed bundle is `inbox-worktree-cleanup`, revision 4, plan `dad59d69-a123-46a7-9aa2-9b1ae82f1af4`. All six retained Markdown files verified against their manifest. The [merged source](https://github.com/teamupstart/mission-control/blob/3bf150022eb61bc53500e50f881b7f424823607c/docs/plans/inbox-worktree-cleanup/plan.md) and [phase index](https://github.com/teamupstart/mission-control/blob/3bf150022eb61bc53500e50f881b7f424823607c/docs/plans/inbox-worktree-cleanup/phased-plan.md) identify the same lineage but all six Git files differ from that retained revision. For example the merged phase 2 reuses manual reclaim instead of adding a holding bypass. Use merged contracts and current behavior as the baseline, keeping the historical bundle intact.

| Change | Contract and finding |
| --- | --- |
| [Plan #2494](https://github.com/teamupstart/mission-control/pull/2494) | Compact table, completed tasks selected, direct permanent cleanup with an inline warning, Q&A and six target kinds. The plan explicitly chose no second confirmation for ordinary cleanup. |
| [Projection #2503](https://github.com/teamupstart/mission-control/pull/2503) | In `automatic-cleanup.ts`, `classifyOwnedCheckouts` drafts an issue from the retention error even without a path on disk. `finishIssues` keeps it after failed previews. `revalidateNow` drops missing task paths, but keeps a qualifying slot by ownership and quarantine. Task and non-sweep worktree events schedule this check after two seconds. |
| [Direct API #2542](https://github.com/teamupstart/mission-control/pull/2542) | `WorktreeInboxCleanup.run` serializes fixed IDs against the current list. IDs alone do not bind a lease generation. A task-owned slot can reclaim all attached checkouts. Manual reclaim may stop a home, settle archives, then force Git removal or reset a lease. A failed archive gate stops teardown. A successful return can leave a reusable directory. |
| [Inspector #2539](https://github.com/teamupstart/mission-control/pull/2539) | A pending question intentionally hides the card. Completion restores selection and advances the answer revision. The sampled state had no pending question, no Q&A history and revision zero. |
| [Inbox #2552](https://github.com/teamupstart/mission-control/pull/2552) | Startup retires unread legacy notices. `AttentionInbox` already supplies Dismiss. `shared/inbox/fold.ts` keys the whole item by answer revision and sorted ID, reason and cleanability. A changed member invalidates the whole dismissal. |

The card calls an item removable based largely on terminal status. Only completed tasks default on, so selecting the default here can leave the cancelled scout untouched. A user who selects both can hit the archive gate. The API revalidates, may emit from the sweep and then emits again unconditionally. A timestamp alone is suppressed by the sweep. Two event sends do not themselves prove two alerts. `WorktreeCleanupInboxCard` clears feedback on full success and retains failures only in component state below the table. An intervening event can close the card and lose the explanation. The returned size is an estimate from the original issue and can overstate reclaimed bytes.

## What the operator can do today

1. Use **Dismiss** on the Worktree cleanup card to hide the current combination. It can return as membership changes. For reliable immediate quiet, disable **Settings → Inbox → Worktree cleanup** temporarily. This hides all cleanup asks, including new ones. It leaves cleanup policy and archive retries running. Re-enable it after review.
2. For the missing pool checkout, inspect **Settings → Worktrees** and the exact slot. Compare the owner, terminal, attached paths, pool marker and the main checkout’s `git worktree list --porcelain`. The current **Destroy** preview can distinguish a missing slot from an unregistered directory with files. Stop at preview. The existing owner path may stop a terminal and affect sibling repositories. If identity, occupancy or scope is uncertain, keep it quarantined. Use the proposed record repair after deployment.
3. For the scout, check Archives and independent backups for the exact submitted report and supporting files. Preserve any recovered copy outside the managed path. Do not assume a similarly named archive is equivalent. Keep the failed job for controlled recovery. Repeated cleanup cannot recreate a missing submission.
4. Capture the visible reason, time and changes in membership if another case appears. Avoid editing SQLite, recreating an empty checkout, global Git pruning or testing removal on live data. There is no verified safe one-click fix for both records in the current Inbox.

## Adopted interview decisions

- **Round 1.** “everything. the entire worktree can be removed” applies to the entire selected checkout, including ignored and local files. Use a separate destructive confirmation button for all selected worktrees. No typed name or mandatory backup. Keep branches, remotes and the main checkout outside its scope.
- **Round 1.** A dismissed case returns only for a material change. Limit temporary retries. On cleanup failure the Inbox should prompt for force removal.
- **Round 2.** Offer Force remove on the first failure alongside retry status. Remove the eligible targets even if another fails its final check. Show each result. The interview authorizes design only.
- **Root review.** The operator approved revision 1 and selected **Create phased implementation plan**. Publish the phase instructions with this plan and schedule dependent tasks. The complete revised bundle requires its own approval. No phase starts before the planning pull request merges.

## Proposed Inbox experience

Keep the compact table, previews, Q&A, active-task lock and one **To answer** entry. Put the outcome directly above the rows and beside each target. Show repository, exact path, owner, presence, blocker, last attempt and next step. Distinguish “Couldn’t check files” from “No changes found”. Keep local paths in the trusted UI. Add **Copy path**, **Open session** when available and **Inspect in Worktrees**.

| State | Example text and action |
| --- | --- |
| Ready | **Clean up selected (3)** and **Clean up all eligible (5)** name frozen targets. Completed safe rows may default on for ordinary cleanup. Active and unresolved rows explain their disabled state. |
| Temporary failure | “Git is busy. Retry 1 of 2 in 30 seconds.” Show **Retry now**, **Stop retries**, **Force remove selected…** and **Dismiss** on this first failure. |
| Local work | “Cleanup stopped. 3 changed files and 2 local commits.” Show the risk preview, a way to open the checkout and **Force remove selected…** immediately. |
| Unsafe | “Can’t verify whether this checkout is in use.” Show why force is unavailable, how to close the session or verify access, and **Check again**. |
| Already missing | “No checkout found. The pool still reserves this slot.” Offer **Review record repair**. For the scout show “Archive incomplete. The submitted report is missing.” Offer **Review archive recovery**. Explain why force cannot help. |
| Finished | “2 removed, 1 returned to pool, 1 skipped because the lease changed.” Give each path its own result. Link to **Settings → Worktrees → Cleanup history**, including dismissed cases and failed attempts. |

**Force remove selected…** is available for an explicit selection even before ordinary cleanup, and prominent after the first failure. Selecting all means all displayed eligible worktrees at that moment, never later arrivals. Expand multi-repository task rows into named paths. Let the operator select individual targets and select all. Do not silently carry ordinary defaults into destructive consent. Show the frozen list for review, including any skips, and require one final click for the eligible set. Never force via Enter on a default button.

> **Permanently remove 3 worktrees?**
>
> This deletes each listed checkout and everything inside it, including staged, unstaged, untracked and ignored files. Local settings and secrets may be lost. Detached commits may become unreachable. Nothing goes to the holding area. There is no Undo. Branches, remotes and the main checkout stay in place. Unsafe or changed worktrees will be skipped.
>
> **Cancel** · **Permanently remove 3 worktrees**

List the exact repository and path on each line with branch or detached HEAD, file and commit counts or explicit unknowns, risk of unlocking and any holding copy lost. Show selected, eligible and blocked totals separately. Disable confirmation at zero eligible. Use the existing modal shell, focus Cancel first, support Escape and keyboard activation, restore focus, announce progress and results, and keep paths and controls readable on narrow screens. A status notice can be dismissed by click or keyboard with selectable text. The confirmation and live progress stay open while they need attention.

## Execution and safety contract

**Today** · Sweep and revalidation → different issue sets → whole-card dismissal → transient client feedback.

**Proposed** · Inbox review → daemon preflight and reservation → domain owner → durable result → shared Inbox and history. Sweeps and revalidation feed the same classifier. Dropped responses recover through the operation ID.

### 1. Make every observation agree

In `src/server/worktrees/automatic-cleanup.ts` and `cleanup-attention.ts`, use one classifier for full sweeps, cheap revalidation, post-action refresh, Settings changes and boot. Join current durable tasks, retention, leases, archive obligations, leftovers and holding manifests. Use the registry’s existing ownership paths. A failed preview or incomplete inventory cannot prove absence.

- Distinguish present and registered, present but unregistered, missing with stale registration, missing without registration, and unknown. Require complete parent and Git observations for absence, checked against the recorded repository identity. A missing mount or permission error is unknown. A cheap pass that lacks evidence preserves the last proven state with an inspection warning and queues a bounded refresh.
- Key each physical target by its owning repository and resource generation, including task attempt and position, slot lease, entry identity or holding manifest as applicable. Coalesce task and slot aliases before counting or acting. Keep the same case through a failed attempt. A new checkout at the same path has a new generation. Preserve original detection time, filter selections by generation and reconcile resolution only after owner and filesystem checks agree.
- A missing checkout with remaining obligations stays a **repair** case through both passes. If neither resource nor obligation remains, close the case. Separate a failed archive from the stale checkout it once protected. Never count repaired metadata as a deleted worktree.

### 2. Bind actions to reviewed targets

Extend the shared cleanup schemas and `src/server/routes.ts` alongside the existing POST. Use `parseBody`, strict schemas, trusted loopback JSON, live feature checks and the existing 128-target bound after expansion. Use deterministic pages with explicit selection per page, no wildcard and no silent truncation. Return opaque target IDs and generations, never accept paths or command flags from the client.

- **Prepare** via `/api/worktrees/inbox-cleanup/preview`. Send action, request ID and unique selected targets with observed generations. Reuse the Settings safety revision and preview machinery in `operations.ts`. Return per-target consequences, skips and a short-lived single-use token bound to the exact action, selection, revisions, operator context and expiry. A two-minute review pause suspends pending ordinary retries on those targets. Cancel or expiry releases it. Never hold a filesystem lock while a person reads.
- **Execute** via `/api/worktrees/inbox-cleanup/execute`. Ordinary cleanup can prepare and execute in one interaction. Force requires the separate review and confirmation. Validate the action and token server-side. Atomically record acceptance and consume consent. Return an operation ID and progress. A repeated identical request returns the original receipt, conflicting reuse or invalid consent fails closed. No new work after token expiry, daemon restart or flag removal. Never resume an interrupted force by replaying deletion.
- **Follow** via a bounded operation read by ID, SSE and history. Distinguish a rejected request from an accepted operation with partial failures. On timeout query the receipt first. Report unknown if execution cannot be established. Distinguish removed, returned to pool, already absent, record repaired, blocked, failed, skipped after change and outcome uncertain. State what remains, including any registration or failed bookkeeping. Only report bytes as reclaimed if measured, otherwise show unknown.

### 3. Enforce the boundary in the owner

Use `WorktreeInboxCleanup` and `WorktreeOperationsService.exclusive`. Acquire the existing task, path, slot and holding reservations in their established order, once per owner. Recheck the generation after waiting, after asynchronous proofs and immediately before mutation. Serialize overlapping operations including Settings, retention, manual attempts and retries. A launch, transfer, cleanup claim or re-lease wins by making stale work skip. Do not stop a live session on the operator’s behalf.

**Hard stops for both modes.** Non-terminal task, active session or outstanding use/grant, occupied or unknown occupancy on a present target, unverified home or ownership, conflicting check or maintenance lease, changed selection evidence, repository mismatch, unsafe root, symlink substitution, mount boundary, nested independent checkout, unresolved mandatory archive or protected evidence. Use canonical containment and descriptor-relative no-follow checks, verify directory identity, Git registration, HEAD, status and loss inventory at execution. A changed target needs fresh review. Unknown safety cannot be waived. A stale diagnostic alone is insufficient to prove activity or safety.

**Ordinary cleanup requires the same identity guarantee.** [Phase 2](phase-2-safe-cleanup.md) must prove checkout deletion and pool reset separately before enabling either. A clean directory can be replaced after inspection, even between Git checkout and clean. Bind every write to the reviewed checkout, its Git registration and lease through completion. Require deterministic swaps and intact local work on unrelated replacements. Disable unproven operations in the card, server and retries. Keep uncertain slots unavailable for reuse.

**Force availability requires proof.** Before enabling force, [Phase 3](phase-3-force-removal.md) must demonstrate on each supported platform and filesystem that the reviewed directory and any linked Git registration remain the only objects subject to destructive changes. A final pathname check alone leaves a replacement race. Require deterministic swaps after that check and verify unrelated directories and registrations survive. If either guarantee is unproven, disable force for that target in the UI and server, explain why and continue with independently verified peers.

**Ordinary cleanup** may return a proved-safe lease or remove an eligible clean disposable checkout. Apply existing publication, local-work and preservation proofs including ignored data. Block risky deletion, unlock and irreversible purge until explicit force consent. Never silently fall through to the old destructive route. **Force removal** can override local-content, dirty, unpublished, unmerged and explicitly disclosed managed lock risks. Delete the entire eligible checkout, including ignored data, without a backup. Preserve shared Git data and unrelated resources. No recursive fallback after an unexplained Git failure, global prune, ref deletion or broad permission change.

| Owner | Required behavior |
| --- | --- |
| Task checkout | Extend `TaskManager` and provider teardown in `dispatcher.ts` with per-position accounting. Existing task-wide reclaim can stop an agent and widen scope. Do not call it for a subset. Keep uncovered siblings, terminal resources and retry obligations. If an owner cannot isolate a selection, skip it with the exact reason. |
| Native pool slot | Normal return can reset for reuse. Force must destroy the reviewed slot via manager lease and version checks, even if release would make it available. Prevent reuse between release and destroy. Account for replacement capacity separately. A missing slot uses orphan repair. |
| Direct leftover | Refresh inventory and prove ownerlessness, allowed root, exact directory and zero use. Remove only that child with the safe remover. |
| Registered leftover | Verify the main repository and linked registration. Require explicit disclosure for a managed unlock. Refuse foreign locks. Scope Git removal to the reviewed path. Report an unlock followed by failed removal and restore the lock if still safe. |
| Unknown repository | Keep ordinary removal blocked. Allow force only for a positively identified managed disposable child with proven containment and exclusion of the main checkout and other owners. If provenance cannot be proved, explain the refusal. |
| Holding entry | Keep normal restorable entries under holding policy. For a stuck entry recheck manifest, original and content identities under the holding chain. Confirm permanent loss of the held copy. Drop its manifest only after the exact deletion and registration outcome are verified. |

Re-read after each result. A partial task release clears only those positions positively accounted for. Retain or refresh the generation of remaining obligations. Delete retention only when all resources it tracks are settled. If files disappeared but metadata failed, the next action is reconciliation. A failure on one target never rolls back completed deletions or grants authority over a sibling.

## Recovery, retries and notifications

### Resolve the two stuck patterns

**Review record repair** rechecks the task, slot, pool marker, worktree list, path absence, terminal and all references under the same reservations. Use the manager’s orphan evidence, orphan release and absent-slot removal with version checks. If the path reappears or a home is live or unverifiable, stop. Clear only the stale lease, slot and matching task references after proof. Retire an obsolete registration only through an exact reviewed registration action. Show “Record repaired. No files deleted.” Never create a fake checkout to satisfy occupancy.

**Review archive recovery** opens the failed capture job and distinguishes a missing submission from a previously published archive. Offer validation of a recovered copy against the original job’s report and supporting file contract in a controlled staging root. Reject symlinks, incomplete or misattributed material and never overwrite a published archive. Use the archive manager to publish and verify the matching capture before releasing its hold. If no copy exists, persist “Source unavailable”, stop futile automatic attempts and allow dismissal or manual retry after evidence changes. Preserve the failed job and its recovery pointer even if separately repairing obsolete checkout references. No synthetic success or silent waiver of an archive. This design does not promise recovery of lost files.

### One retry owner per target

- On the first ordinary failure persist a typed reason and refresh the existing row immediately. Offer **Force remove selected…** beside retry status. If unsafe or absent, display the blocking reason and recovery action in its place. Never convert a retry into force.
- Proposed default for temporary contention, timeouts with a known no-change outcome or a transient Git lock is two further ordinary attempts at 30 seconds and two minutes after the failure. Persist count, due time and generation. The daemon rechecks safety each time. Never retry ambiguous effects before reconciliation, known use, missing evidence, archive refusal or permission and policy failures on a timer.
- Coordinate `task-worktree-retention.ts`, sweep, archive startup and the Inbox through one ownership check. Existing background schedules retain their scope. For a managed case the owner honors the same budget, pause and generation instead of launching a parallel attempt. A scan or restart cannot replenish the budget. Stop on success, exhaustion, generation change, dismissal, feature shutdown or **Stop retries**. **Retry now** consumes a remaining scheduled attempt in its place. After exhaustion a deliberate new ordinary request starts a new bounded sequence.
- Force review pauses queued retries. A running action must settle before review. Cancel or expiry restores only a previously scheduled safe retry if still current. Confirmation cancels it. Force never retries automatically, even after a crash. A later force attempt needs new consent. Dismissing a card does not cancel an already running action or disable unrelated retention policy.

### One dismissal per material problem

Replace aggregate cleanup dismissal with per-case occurrences in the existing attention dismissal service. **Dismiss** on the card hides its displayed cases, **Dismiss selected** hides only those reviewed and a row action hides one. Persist the exact rendered generations. Stale dismissals cannot cover a new case. Keep dismissed cases in Worktrees with **Show in Inbox** and their results. Dismissal changes no files or archive obligations.

Use a stable incident identity plus normalized blocker family, material safety state and recovery action. A materially new blocker, newly available remedy or different resource generation may surface once. Timestamps, raw PID churn, retries, count or order changes, preview refreshes, stale reads, reconnects and peers appearing or resolving do not rearm a dismissed case. An unrelated new case shows only itself. A failure of an explicitly requested operation always yields a receipt. For a dismissed case, a same-cause receipt remains in history without another ask.

Filter cases before the common fold and counts. Publish a single revisioned snapshot per semantic transition from the existing sweep/registry path. Remove the unconditional coordinator echo, suppress unchanged states and reject superseded async projections and stale client revisions. Use the same visible subset for list, detail, badge, tray and any notification delivery. Count one ask if nonempty. Do not post static reports or alert once per target, SSE event, retry or client. Persist delivery identity per material transition if an alert channel fires. A requested Q&A answer can reopen its answer view once without undoing case dismissals. Retain read-only inspection, secret exclusions, saved selection and startup pending-question recovery.

## Storage, migration and release

1. Keep `worktrees.sweep` as the bounded attention projection. In `src/server/db.ts`, add idempotent daemon-owned migrations for operation receipts, per-target outcomes and pending retry ownership. Store request identity, action, opaque generation, state, typed cause, timestamps, attempt budget and verified effects. Keep existing task, archive, lease and holding stores authoritative. Foreman never writes SQLite. Track partial progress before and after each mutation. On boot reconcile interrupted operations without guessing success or replaying force.
2. Add defaulted, tolerant fields to the shared types in `src/shared/worktree-automatic-cleanup.ts` and snapshot events. Keep strict old sweep blobs readable, including `noticeDigest`, history, restored paths and Q&A. Avoid a new incompatible top-level field that resets the entire history. Store bounded sanitized diagnostics, no command lines, secrets, absolute paths in telemetry or file contents. Retain the latest 100 completed batches for up to 30 days, with an idempotency tombstone through the replay window. Never expire pending obligations via history trimming.
3. On upgrade perform read-only reclassification before emitting. Import an old dismissal only if the legacy hash matches a provable prior set, including the retained pre-refresh snapshot. Transfer only those exact cases. Never guess membership from an unmatched digest. Surface unresolved ambiguity as one consolidated review. Do not synthesize attempts from sweep counts. Preserve read history and the existing legacy notice retirement. Seed no deletion, force consent or automatic retry from migration.
4. Add a default-off preview in `src/shared/feature-flag-registry.ts` under the live automatic cleanup gate. The earlier preview exception applied to the original feature. With preview on, reject old ID-only destructive posts with a refresh-required response. Older daemons cannot advertise force. With preview off, maintain the prior compatible UI and contract, hide new controls and reject new mutation routes. Invalidate tokens and stop pending new retries on rollback. Preserve records and refuse legacy mutation for in-flight or uncertain resources until reconciled. Keep Settings category visibility separate from execution policy.
5. Update `docs/worktrees-and-checks.md`, `docs/attention-and-alerts.md`, `docs/archives.md` and `docs/feature-flags.md`. Before wider rollout compare anonymous counts of refused attempts, repeated material alerts, stale repairs, unresolved operations and retry exhaustion. Stop rollout on any unexpected target, repeated force, false success or renewed unchanged dismissal.

**Supersession.** This proposal replaces the earlier phase 1 disagreement about missing paths, phase 2’s ID-only destructive authority and phase 4’s single-click permanent disposal and aggregate dismissal while the preview is enabled. Keep the earlier bounded selection, owner guards, single-card counting, category controls and phase 3 read-only Q&A. No implementation, worktree operation, archive mutation or merge is authorized by this document.

## Verification and acceptance

| Proof | Required result |
| --- | --- |
| Replay the incident in isolated fixtures | In `test/worktree-automatic-cleanup.test.ts`, seed the absent leased slot and missing submitted scout. Alternate 64 sweeps and revalidations, restart, reconnect and inject incomplete inventory. Both remain accurately classified. Dismiss one then both. No repeat ask until a material change. |
| Notification lifecycle | Extend `test/shared-inbox.test.ts`, `test/inbox-figures.test.ts` and registry tests. Verify 0 or 1 ask across clients, one semantic event, no static report, legacy hash migration, changed peer isolation, Q&A return and no duplicate delivery. |
| Execution and refusal | Extend `test/worktree-inbox-cleanup.test.ts` with real temporary Git worktrees and fake owner failures across all six kinds. Assert no mutation for forged, expired, stale, cross-origin, disabled, unselected, occupied, replaced, symlink, mount, nested repo and protected cases. Verify actual selected directories disappear, unrelated files and refs survive, returned slots differ from destroyed slots, and failed unlock or partial registration is reported. |
| Races and recovery | Fake clock for bounded retries, review pause, cancellation, double submit, lost response, multi-window action, Settings race, lease reuse, multi-repo partial failure and crash between removal and receipt. Verify no force replay. Test migrations twice, old snapshot reads, capture startup suspension and recovered-copy validation. |
| User-visible behavior | Extend `test/worktree-cleanup-inbox-card.test.ts` and `e2e/specs/inbox-worktree-cleanup.spec.ts`. Show the first-failure prompt during backoff, select all, cancel without mutation, confirm once, change one lease, display mixed outcomes after the last card closes, reload history, dismiss, restore and verify badges in two clients. Check keyboard, narrow layout, modal inset and readable warning. Fake agent and model paths. |

Implementation verification starts with the failing focused reproduction. Use the repository test preload and temporary roots. Run the affected tests with `node --test --import ./test/setup-state.mjs --import tsx` followed by the named files, then typecheck, lint, konsistent, build, smoke and `npm run test:e2e -- e2e/specs/inbox-worktree-cleanup.spec.ts`. Check documentation with `node scripts/check-doc-links.mjs`. Leave full suites to CI. The planning review verifies the evidence, managed Markdown, offline HTML and links. It does not claim these future product tests have run.
