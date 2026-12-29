# Automated cleanup of Settings > Storage "Everything else"

**Status:** Proposed plan revision 5 (Grill Round 1 decisions incorporated; post-revision-1 legacy-drain approval gate and pagination submitted for operator re-approval; Phase 4 schema and copy reconciled)  
**Scope:** Small, fast-shipping cleanup fix covering `worktree-ignored-evidence`, stuck `workflow-repositories` snapshots after macOS reboots, and Settings > Storage visibility. Plan only; no files in `~/.mission-control` are modified by planning.

---

## 1. Problem and live reconciliation

On 2026-12-28, **Settings > Storage** reported **118.60 GiB** (`127,341,744,128` bytes) under **Everything else**. The scout report reconciled that figure to the byte and identified two automated cleanup gaps. Live figures in `~/.mission-control` were rechecked read-only on **2026-12-28 at 20:52 local time** (the operator's pending one-off build-output deletion had not run):

| Entry under `~/.mission-control` | Scout report (20:43) | Live recheck (20:52) | What owns it | Status today | In scope? |
|---|---:|---:|---|---|---|
| `worktree-ignored-evidence` | 108.81 GiB (52 copies) | 108.81 GiB (52 copies) | `preserveDisposableIgnored` (`src/server/worktrees/disposable-ignored.ts`) | Moves every Git-ignored entry on disposable worktree removal; nothing expires it; grows ~10 GiB/day | **Yes** |
| `workflow-repositories` | 6.66 GiB | 6.30 GiB (36 digest dirs) | `WorkflowRepositoryArtifactService` / `RepositoryOwnership` | 35 released snapshots stuck in `cleanup_pending` (`deletion_failed`) because the Dec 26 reboot changed `st_dev` (`16777232` -> `16777229`) while inodes match; 1 `ready`; 349 zero-byte `publication_missing` rows | **Yes** (35 stuck + reboot resilience; 349 zero-byte rows out of scope) |
| `manual-worktree-backups` | 1.19 GiB | 1.19 GiB | No code in repository | Hand-made backups from Dec 16, 22, 28 | **No** (operator's decision) |
| `worktree-holding` | 0.35 GiB | 0.35 GiB (4 entries) | `WorktreeHolding` (`src/server/worktrees/holding.ts`) | Already expires on `holdDays` (4 days on this machine); 2 entries have companion copies in `worktree-ignored-evidence` | **Yes** (visibility + companion protection) |
| `worktree-cleanup-recovery` | 0.21 GiB | 0.21 GiB | No code in repository | Hand-made archives from Dec 15 | **No** (operator's decision) |
| Remaining entries (`voice`, `residents`, `daemon.log`, `plans`, etc.) | ~1.38 GiB | ~1.38 GiB | Various subsystems | Managed by their own owners or intentionally retained | **Visibility only** (top 10 under Everything else) |

### Breakdown of `worktree-ignored-evidence` (108.81 GiB across 52 copies)

All 52 copies are from finished tasks (51 `done`, 1 `cancelled`), dated 2026-12-17 to 2026-12-28 (50 are already older than the 4-day hold):

- `node_modules`: **68.40 GiB** (4 of 50 are symlinks into the main checkout)
- `native` (almost entirely `native/voice-listener/.build`): **32.61 GiB**
- `dist`: **4.70 GiB**
- `.tmp`: **3.03 GiB** (voice training files, headless Chromium, test frames)
- Other files (`.evidence`, `.pipeline`, `test-results`, PR drafts, check logs, screenshots, mock-ups): **0.06 GiB**

### External LaunchAgent observed live

`local.mission-control.workflow-snapshot-cleanup` is still loaded in `launchctl` and runs `~/.mission-control/maintenance/workflow-snapshot-cleanup.py` every 15 minutes (last run `2026-12-29T01:41:37Z`: `eligible: 0, removed: 0`). It only deletes snapshots whose claims are still `active`, so it cannot clear the 35 released snapshots and deletes directories outside the daemon. Once Phase 1 drains the 35 stuck snapshots, the operator should retire it (instructions in Section 6).

---

## 2. Settled decisions (from Grill Round 1)

Every open design choice was settled with the operator before drafting this plan:

| # | Decision | Operator's choice | Rationale and tradeoff |
|---|---|---|---|
| 1 | **Recognised entries deleted in place at disposable worktree removal** | Reuse existing `REGENERABLE_IGNORED_DIRECTORIES` (`node_modules`, `dist`, `test-results`, `.evidence`, `.pipeline`) + `REGENERABLE_IGNORED_PREFIX` (`.tmp`) **plus `.build`** | Single source of truth shared with orphan reclaim and leftover cleanup; eliminates >99% of observed inflow (including `native/voice-listener/.build` and `.tmp`). Anything not matching stays preserved in `worktree-ignored-evidence`. |
| 2 | **Legacy backlog drain (`52` existing copies)** | Expire entire legacy copies by existing folder timestamp (`<epochMs>-<uuid>`, fallback `mtime`) + `holdDays`, **skipping any copy whose worktree is still restorable in `worktree-holding`**, with a **dry-run listing first** | Simple, uniform rule with no separate migration clock; operator previews the full drain list before draining. |
| 3 | **Expiry behavior when Automatic worktree cleanup is Off, Dry run, or flag disabled** | Match `worktree-holding` exactly: purge only when `automatic-worktree-cleanup` is ON, the new preview flag is ON, and `mode === "on"`; `dry-run` reports due copies without deleting; `off` or either flag off skips purges | Honors operator safety controls with zero surprise deletions; inflow filtering keeps growth tiny even when purges are paused. |
| 4 | **Feature flag rollout** | **Snapshot reboot fix unconditional** (bugfix); **one shared `preview` flag** (`worktree-evidence-cleanup`) gates both ignored-evidence cleanup and Storage Overview breakdown | Stops the 36/hour snapshot failure loop immediately while giving all new cleanup and UI surfaces a single preview -> default-on -> retire lifecycle per `docs/feature-flags.md`. |
| 5 | **Scope of macOS reboot `st_dev` fix in `workflow-repositories`** | Fix **all TypeScript-layer persisted device checks** in `src/server/workflows/repository-artifact/` using same-volume check (`dir.dev === parent.dev`) + persistent `inode` + manifest digest proof on `st_dev` change | Unblocks all 35 stuck snapshots and protects future post-reboot removals and crash-recovery replays without risking native C++ ABI/format changes in `native/state-lock/`. |
| 6 | **Settings > Storage "Everything else" breakdown UI** | **Expandable disclosure** under the `Everything else` row showing up to the **top 10 entries** (name, allocated size, share) | Keeps the Overview table compact while making any large uncategorized folder immediately inspectable in one click, with zero extra disk walk. |

### Post-revision-1 additions (approved in revision 4, retained in revision 5)

These additions were **not** part of Grill Round 1 or the approved revision 1 root plan. They were added after completion review flagged a cross-phase upgrade gap between Phase 2, Phase 3, and Phase 4 and a 50-item truncation cap, and were submitted for explicit operator re-approval:

1. **Code-enforced legacy-drain approval gate:** Persisted `legacyEvidenceDrain` acknowledgement in `SweepStateSchema`, a new `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence` endpoint (bound to `listingFingerprint`, returning `409` on drift), and an **Approve legacy drain** button in Phase 4 (`AutomaticCleanupSettings.tsx` and `worktrees/CleanupTab.tsx`). Because `worktree-evidence-cleanup` is shared across Phases 2-4 and `automaticCleanup.mode` defaults to `"on"`, this prevents an operator who enables the flag after Phase 2 to stop inflow from losing ~50 overdue legacy copies on the first Phase 3 sweep before Phase 4's listing UI ships.
2. **Full pagination across 52+ due copies:** A new paginated `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=` endpoint (`IGNORED_EVIDENCE_PAGE_SIZE = 50`, matching `worktree-holding`) and a **Show more** control in Phase 4 so all 52+ legacy copies are inspectable without truncation.

---

## 3. Architecture and changed flows

### Flow 1: Disposable Git worktree removal and ignored-evidence expiry (Before -> After)

```mermaid
flowchart LR
  subgraph Before
    B1["Finished task teardown<br/>(disposable Git worktree)"] --> B2["preserveDisposableIgnored<br/>moves ALL ignored entries"]
    B2 --> B3["worktree-ignored-evidence/<br/>(grows ~10 GiB/day, never expires)"]
  end

  subgraph After["After (worktree-evidence-cleanup ON)"]
    A1["Finished task teardown<br/>(disposable Git worktree)"] --> A2{"Segment matches<br/>REGENERABLE_IGNORED_DIRECTORIES<br/>(incl. .build) or .tmp*?"}
    A2 -- "Yes (verified same-dev,<br/>no mount, no nested .git)" --> A3["Delete in place<br/>(unlink symlink or removeTree)"]
    A2 -- "No (unrecognised)" --> A4["Move to worktree-ignored-evidence<br/>with .manifest.json (held)"]
    A4 --> A5["Existing WorktreeSweep<br/>(uses worktrees.automaticCleanup.holdDays)"]
    H1["worktree-holding<br/>(restorable checkouts)"] -. "protects companion copy" .-> A5
    A5 -- "On &amp; past holdDays<br/>(legacy requires dry-run approval)" --> A6["Journal purging -> removeTree"]
    A5 -- "Dry run or unapproved legacy" --> A7["Report due count, bytes &amp; paginated listing"]
    A5 -- "Off or flag disabled" --> A8["Skip (keep files)"]
  end
```

### Flow 2: Workflow snapshot deletion across macOS reboot (Before -> After)

```mermaid
flowchart LR
  subgraph Before2["Before"]
    S1["Released snapshot<br/>(cleanup_pending)"] --> S2["reserveRemoval compares<br/>stat.dev === published_device"]
    S2 -- "macOS reboot changed st_dev<br/>(16777232 != 16777229)" --> S3["unavailable() -> deletion_failed<br/>(stuck forever, 36 warnings/hr)"]
  end

  subgraph After2["After (unconditional bugfix)"]
    T1["Released snapshot<br/>(cleanup_pending)"] --> T2["Verify same volume as parent<br/>(dir.dev === digestsParent.dev)<br/>&amp; stat.ino === published_inode"]
    T2 -- "dev changed since publish" --> T3["Verify manifest.json SHA-256 == digest<br/>&amp; file inventory matches manifest objects"]
    T3 -- "Proof passes" --> T4["Rebind device in SQLite &amp;<br/>proceed through detached removal"]
    T3 -- "Mismatch / foreign dir" --> T5["Refuse (unavailable())<br/>protect replaced folder"]
  end
```

---

## 4. Detailed design by subsystem

### 4.1 Reboot-safe `workflow-repositories` cleanup (unconditional bugfix)

**Root cause:** macOS APFS assigns `st_dev` dynamically at boot (mount order). `workflow_repository_manifest_objects.published_device`, `workflow_repository_digest_removals.device`, `transit_guard`, and `pending`/`leases` `marker.json` files persist `st_dev` across restarts. After the 2026-12-26 reboot (`16777232` -> `16777229`), `reserveRemoval` (`src/server/workflows/repository-artifact/ownership.ts:341`) and every other persisted `dev` equality check failed with `artifact_unavailable` / `deletion_failed` even though `st_ino` matched.

**Invariant to preserve:** Never delete a directory that was replaced by another folder or mount point.

**Replacement check across the TypeScript layer (`src/server/workflows/repository-artifact/`):**

1. **Same-volume guard (live):** Every opened directory descriptor MUST satisfy `fstat(dir_fd).st_dev === fstat(parent_fd).st_dev` against its live namespace parent (`digests/`, `pending/`, `leases/`, `removals/`, `detaching/`). This blocks cross-volume mount swaps without relying on a stale persisted `st_dev`.
2. **Persistent inode match:** `String(stat.ino) === recordedInode` remains mandatory everywhere.
3. **Provenance re-verification when `st_dev` differs from the persisted value:**
   - **`ownership.ts` (`reserveRemoval`, `recordPublication`, `adoptAbandonedPublication`, `reserveCorruptPublication`, `transferDisplacedCharge`):** Accept a verified `reboundDevice` when `stat.ino === published_inode` AND `stat.dev === parent.dev` AND the caller positively proved `manifest.json` inside the held directory fd hashes to `digest` (via `verifiedManifestFromFd` / `inspectRemovalFiles`, which already validates every published filename and SHA-256 object hash!). On acceptance, update `published_device` / ticket `device` to the current boot's `stat.dev` in the same SQLite transaction so downstream native-addon calls receive the live `st_dev`.
   - **`detached-directory.ts` (`DetachedDigestDirectory.matches`, `matchesInitialGuard`, `finishSlot`, `replaceWithReceipt`):** When resuming a removal ticket whose persisted `device` differs from `parent.dev` (reboot mid-removal), verify `dir.stat.dev === parent.dev` and `String(dir.stat.ino) === ticket.inode` (and for `transit_guard`, match the inode tuple of `guard`/`entries`/`parent` on the live volume rather than the stale `st_dev` prefix). For `workflow_repository_removal_files`, if `inventory.files` carries stale `st_dev:` prefixes from before a reboot, re-authenticate every file's content via the existing `verifyFileContents` SHA-256 path (and re-record live `RemovalFileIdentity`) before staging/unlinking.
   - **`storage.ts` (`restoreAbandoned`) and `service.ts` (`publicationEntry`, `recoverAbandonedPublication`, `recoverPromotion`, `removeDetachedDirectory`, `removalReceipt`, `readRemovalTicket`, `handoffReaderLease`, `drainReaderLease`):** Apply one shared helper `matchesPersistedDirectory(stat, parentDev, recorded, allowRebootRebind)` instead of scattered `String(stat.dev) === recorded.device` checks. For `pending/` and `leases/` tickets whose filenames embed `<id>.<dev>.<ino>...`, match `inode` + `owner.json` hard-link identity (`inside.dev === linked.dev && inside.ino === linked.ino`, live!) + `marker.nonce`, and rebind the live `dev` before invoking `native/state-lock/` bindings.
4. **Native addon (`native/state-lock/`) unchanged:** Every call into `nativePlanFiles()` and `cleanupBinding()` receives the live boot's `stat.dev` once TypeScript has verified same-volume + inode + manifest/owner provenance. Zero C++ ABI or native-addon rebuild risk.

### 4.2 Stopping the inflow in `preserveDisposableIgnored`

- **Single shared matcher:** Add `".build"` to `REGENERABLE_IGNORED_DIRECTORIES` in `src/server/worktrees/orphaned-task-checkout.ts` (making it `["node_modules", "dist", ".build", "test-results", ".evidence", ".pipeline"]`) and export a shared `isRegenerableIgnoredPath(relativePath: string): boolean` helper checking whether any path segment matches `REGENERABLE_IGNORED_DIRECTORIES` or starts with `REGENERABLE_IGNORED_PREFIX` (`.tmp`). Reuse this helper in `orphaned-task-checkout.ts`, `leftovers.ts`, and `disposable-ignored.ts` so there are no parallel lists.
- **Flag-gated behavior in `preserveDisposableIgnored` (`src/server/worktrees/disposable-ignored.ts`):**
  - When `worktree-evidence-cleanup` is **OFF**: unchanged legacy behavior (move every ignored entry to `worktree-ignored-evidence/<checkout-name>/<timestamp>-<uuid>/`, no manifest).
  - When `worktree-evidence-cleanup` is **ON**:
    1. Partition `entries` (the collapsed Git-ignored roots from `worktreeReturnBlocker`) into **recognised regenerable** (`isRegenerableIgnoredPath(entry)`) and **unrecognised** (everything else).
    2. For each **recognised regenerable** entry:
       - Recheck `blocker()` before each deletion (honoring ownership changes and `worktreeCleanupReportOnly()` / `pauseRetention`).
       - Verify path safety (`realpath(dirname(source)) === dirname(source)`, no `..`, no `.git` segment).
       - Call `lstat(source)`:
         - If **symbolic link** (e.g., symlinked `node_modules` pointing to the main checkout): call `unlink(source)` only - **never** follow the symlink or delete its target.
         - If **directory**: verify `info.dev === checkoutStat.dev`, verify `mountWithin(source) === null` (refuse mounted volumes), verify no nested `.git` entry inside before deleting (reuse/share the bounded nested-`.git` check so an ignored nested repo is moved to evidence or refused rather than silently deleted), then delete in place with `removeTree(source)` (satisfying `repository/tree-removal` lint rule and avoiding Electron `.asar` hangs).
         - If **regular file**: call `unlink(source)`.
    3. For **unrecognised** entries:
       - If there are none, create **no** directory in `worktree-ignored-evidence` at all (avoiding empty batch folders).
       - If any exist, create `worktree-ignored-evidence/<checkout-name>/<timestamp>-<uuid>/`, write `.manifest.json` atomically (temp file + rename, mode `0o600`) with `{ version: 1, createdAt, checkoutName, originalCheckoutPath, state: "held" }`, and rename each unrecognised entry into the batch folder as today.

### 4.3 Expiring and draining `worktree-ignored-evidence` in the existing `WorktreeSweep`

No second sweeper is added. `WorktreeSweep` (`src/server/worktrees/automatic-cleanup.ts`) already runs on the retention schedule, after task ends, and on manual **Run now**, and already owns `WorktreeHolding` and `worktrees.automaticCleanup.{mode, holdDays}`.

- **Evidence store helper (`src/server/worktrees/disposable-ignored.ts`):**
  - Scans `MISSION_HOME/worktree-ignored-evidence/<checkout-name>/<batch>/` (verifying `realpath` and directory type, never following symlinks).
  - Resolves each batch's `createdAt`: reads `.manifest.json` if present; otherwise parses the leading `<epochMs>-` from legacy `<epochMs>-<uuid>` batch names (falling back to directory `mtimeMs` if unparseable).
  - Computes `purgeAt = createdAt + holdDays * RETENTION_DAY_MS`.
  - **Restorable held worktree guard:** Accepts the set of active/stuck held checkouts from `holding.list()` and `holding.listStuck()`. Any batch whose `<checkout-name>` matches `basename(held.originalPath)` (or whose manifest `originalCheckoutPath` matches `held.originalPath`) is marked `protectedByHolding: true` and skipped from expiry until that held worktree is purged or restored.
  - **Crash-safe purge:** Before deleting a due batch in `on` mode:
    1. Check `acting()` (stops immediately if switched to `dry-run`/`off` or either feature flag turned off mid-sweep).
    2. Atomically write `.manifest.json` with `state: "purging"` (creating it if this is a legacy batch without one) so a crash part-way through `removeTree` leaves a durable marker.
    3. Recheck `acting()` right after journaling; if no longer acting, revert state to `"held"` and stop.
    4. Remove all payload entries inside the batch with `removeTree` (or `unlink` for symlinks/files), remove `.manifest.json`, `rmdir` the batch directory, and `rmdir` `<checkout-name>` if now empty.
    5. On startup/sweep reconcile (on the exclusive cleanup queue, alongside `holding.reconcile`), any batch found in `state: "purging"` is resumed only when `acting()` is true (`on` mode + both flags on); in `dry-run` or `off`, it stays untouched (reported in `dry-run` as an interrupted purge waiting for `on`).
- **Enforced dry-run-first gate for legacy copies (no accidental drain before review):**
  - Pre-existing **legacy copies** (batches without `.manifest.json`) stay **report-only** even when `worktree-evidence-cleanup` is ON, `automatic-worktree-cleanup` is ON, and `automaticCleanup.mode === "on"`, until the operator reviews the dry-run listing and explicitly acknowledges legacy drain via `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence` with the exact `listingFingerprint` of the due legacy set (persisted in `worktreeSweep` state; `409` if the legacy set changed since the listing was read).
  - This guarantees that an operator who enables `worktree-evidence-cleanup` after Phase 2 to stop the 10 GiB/day inflow (with `mode === "on"`) loses **zero** legacy copies when upgrading to Phase 3 before the Phase 4 listing UI ships.
  - New **manifested copies** (created after Phase 2 with `.manifest.json`) expire normally on `holdDays` in `on` mode without needing legacy approval.
- **Complete paginated dry-run listing (no 50-item truncation):**
  - Mirror `WorktreeHolding`'s `HELD_PAGE_SIZE = 50` pagination (`GET /api/worktrees/automatic-cleanup/held?offset=`):
    - `AutomaticCleanupView.ignoredEvidence` carries `{ totalCount, totalBytes, nextPurgeAt, protectedCount, dueCount, dueBytes, legacyDueCount, legacyPendingApproval, listingFingerprint, dueEntries }` where `dueEntries` holds the first page of `50` entries (oldest `purgeAt` first) and `dueCount` / `legacyDueCount` report the exact full totals.
    - `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=` paginates through **all** due entries (`50` at a time, so all 52 existing legacy copies or any larger backlog are inspectable via **Show more** with zero truncation).
- **Flag and mode matrix:**

| `worktree-evidence-cleanup` | `automatic-worktree-cleanup` | `automaticCleanup.mode` | Inflow (at disposable worktree removal) | Sweep expiry (manifested) | Legacy backlog drain (no manifest) |
|---|---|---|---|---|---|
| **OFF** | any | any | Legacy: moves all ignored files to evidence | Disabled | Disabled |
| **ON** | **OFF** | any | Deletes recognised entries in place; moves unrecognised with manifest | Disabled (keeps existing evidence untouched) | Disabled |
| **ON** | **ON** | **`off`** | Deletes recognised entries in place; moves unrecognised with manifest | Skipped (no sweep, nothing purged) | Skipped |
| **ON** | **ON** | **`dry-run`** | Deletes recognised entries in place; moves unrecognised with manifest | Lists due copies without deleting | Lists all due legacy copies (paginated) without deleting |
| **ON** | **ON** | **`on`** | Deletes recognised entries in place; moves unrecognised with manifest | Purges due copies respecting `worktree-holding` protection | **Report-only** until operator acknowledges `listingFingerprint`; once acknowledged, drains respecting `worktree-holding` protection |

*(Note: `pauseRetention` / `MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` continues to block disposable worktree teardown itself before `preserveDisposableIgnored` runs, unchanged.)*

### 4.4 Settings > Storage visibility, ledger compatibility, and older clients

- **Category changes (gated on `worktree-evidence-cleanup`):**
  1. **New category `removed-worktrees` ("Removed worktrees"):** owns `["worktree-ignored-evidence", "worktree-holding"]`. Description: *"Ignored files and restorable checkouts held after worktree removal"*. Limit column: shows the configured hold period (`Keep ${holdDays} days` when `automaticCleanupMode` is `"on"` or `"dry-run"`, or `Automatic cleanup off` when `"off"` or `"disabled"`). Reclaimable column: shows held/evidence count and next purge time (e.g., `Next purge in 2 days` or `50 due in Dry run`). **Open** button navigates to Settings > Worktrees > Automatic cleanup (`onNavigate("worktrees", "worktrees/automatic-cleanup")`).
  2. **`evidence` ("Workflow evidence and output"):** adds `"workflow-repositories"` alongside `"workflow-evidence"` and `"workflow-command-output"`.
  3. **`other` ("Everything else"):** retains everything no other category names. Under the `Everything else` table row, renders an expandable disclosure button (e.g., `Show largest entries`) that expands inline to list up to the **top 10 entries** (entry key, allocated size, share of total), sorted largest first. After moving `worktree-ignored-evidence`, `worktree-holding`, and `workflow-repositories` out, `Everything else` drops from **118.6 GiB** to ~**2.8 GiB** (`manual-worktree-backups` 1.19 GiB, `voice` 0.67 GiB, `residents` 0.55 GiB, `worktree-cleanup-recovery` 0.21 GiB, `daemon.log` 0.06 GiB, `plans` 0.06 GiB, etc.).
- **Zero extra disk walk for `otherEntries`:**
  - In **ledger mode** (`StorageLedger.fold`), all top-level keys and unit keys are already in memory in `this.units`. `fold()` aggregates entries assigned to `"other"` by their top-level key and returns the top 10 (`otherEntries`).
  - In **walk-only mode** (`measuredSizes`), `listing.directories` and `rootFileBytes` already contain top-level directory and root file sizes; top 10 `other` entries are collected in the same pass.
- **Saved storage ledger & older client compatibility:**
  - **`storage_units` (SQLite):** Stores raw keys (`worktree-ignored-evidence`, `worktree-holding`, `workflow-repositories`), never category IDs. `StorageLedger.fold(measuredAt, durationMs, partial, { expandedCategories })` computes the 8-category or 9-category view dynamically from the live flag. No SQLite migration is needed; toggling the flag off/on immediately recomputes and publishes `storage_health`.
  - **`storage_retained_walk` (`measurement_json`):** Currently validates `categories` with `z.enum(STORAGE_CATEGORY_IDS)`.
    - **Upgrade safety:** `readRetainedWalk()` accepts saved rows with the older 8-category list (missing `removed-worktrees`) and re-folds from `retainedUnitBytes` when available (or defaults missing categories to 0).
    - **Rollback / downgrade safety:** Because `storage_retained_walk` is only written as a fallback on ambiguous walks, serialize `storage_retained_walk.categories` using the legacy 8-category shape while the preview flag is in `preview` stage (storing `worktree-ignored-evidence`, `worktree-holding`, and `workflow-repositories` inside `retainedUnitBytes`, which is an open `Array<[string, number]>` tuple list) and derive the 9-category view in memory from `retainedUnitBytes` when the flag is on. That guarantees rolling back to an older daemon binary will **never** throw a ZodError in `savedMeasurement.parse()`.
  - **`storage_reconciles`:** `detail.byCategory` uses `z.record(z.string(), z.number())` (arbitrary string keys), so existing and future history rows are fully forward- and backward-compatible.
  - **Older browser clients (unrefreshed tab across daemon upgrade):**
    - While `worktree-evidence-cleanup` is OFF (the default in `preview`), the daemon emits the exact original 8 categories and omits `otherEntries` - zero wire change for un-opted-in sessions.
    - When `worktree-evidence-cleanup` is ON, `otherEntries` and `removedWorktrees` are optional fields on `StorageUsageSchema` that older tabs ignore. A refreshed dashboard receives the updated `STORAGE_CATEGORIES` and CSS swatch `.storage-seg-removed-worktrees`.
  - **Settings > Storage unit keys:** Check `storage-unit-key.ts` - `worktree-ignored-evidence`, `worktree-holding`, and `workflow-repositories` are already tracked at depth 1 as top-level directories, which gives exact category totals without exploding `storage_units` row counts.

---

## 5. Phased implementation plan

Each phase is small, merges independently, and can be rolled back on its own without data loss or schema breakage.

| Phase | Goal | Key files | Model requirement | Rollback |
|---|---|---|---|---|
| **Phase 1** | Reboot-safe workflow snapshot cleanup (unconditional bugfix) + LaunchAgent retirement docs | `src/server/workflows/repository-artifact/{ownership,detached-directory,storage,service}.ts`, `test/workflow-repository-artifact*.test.ts`, `docs/workflows.md` | Standard | Revert PR (no DB migration) |
| **Phase 2** | Add `worktree-evidence-cleanup` preview flag + delete recognised regenerable entries in place at disposable worktree removal (stop inflow) | `src/shared/feature-flag-registry.ts`, `src/server/worktrees/{orphaned-task-checkout,leftovers,disposable-ignored}.ts`, `src/server/tasks.ts`, `test/task-worktree-return.test.ts`, `test/disposable-ignored.test.ts`, `docs/feature-flags.md`, `docs/worktrees-and-checks.md` | Standard | Toggle flag OFF or revert PR |
| **Phase 3** | Expire manifested copies and guard legacy `worktree-ignored-evidence` drain in existing `WorktreeSweep` (manifest, legacy timestamp parsing, `worktree-holding` protection, crash-safe purge, enforced dry-run-first legacy approval gate, paginated listing API) | `src/shared/worktree-automatic-cleanup.ts`, `src/server/worktrees/{disposable-ignored,automatic-cleanup,automatic-cleanup-daemon}.ts`, `src/server/routes.ts`, `test/worktree-automatic-cleanup.test.ts`, `test/disposable-ignored.test.ts` | Standard | Toggle flag OFF / switch sweep to Dry run or Off / revert PR |
| **Phase 4** | Settings > Storage new `Removed worktrees` category, `workflow-repositories` under `Workflow evidence and output`, expandable top-10 `Everything else` disclosure, paginated Automatic cleanup dry-run listing + legacy-drain approval UI, Playwright E2E specs, docs | `src/shared/storage-health.ts`, `src/server/{storage-ledger,storage-usage,storage-ledger-store,retained-storage-walk,storage-health,index}.ts`, `src/web/components/{StorageSettingsPanel,AutomaticCleanupSettings}.tsx`, `src/web/components/worktrees/CleanupTab.tsx`, `src/web/styles.css`, `e2e/specs/storage.spec.ts`, `e2e/specs/automatic-worktree-cleanup.spec.ts`, `docs/{storage,worktrees-and-checks,feature-flags}.md` | **Claude Opus 5.5 or higher** (UI work) | Toggle flag OFF or revert PR (rollback-safe retained walk) |

### Post-rollout flag lifecycle (per `docs/feature-flags.md`)

1. **Preview (Phases 2-4):** `worktree-evidence-cleanup` ships with `stage: "preview"`. Even if enabled right after Phase 2 with `mode === "on"`, legacy copies remain report-only in Phase 3 until the operator reviews the complete paginated dry-run listing in Phase 4 and clicks to approve legacy drain.
2. **Default-on (follow-up PR):** Change `stage` from `"preview"` to `"default-on"` after verifying clean operation on live state.
3. **Retirement (final PR):** Remove the flag definition, add `"worktree-evidence-cleanup"` to `RETIRED_FEATURE_FLAG_IDS`, and remove off-state branches.

*(Per `AGENTS.md`: on Phase 4, the final implementation phase of this planned feature, ask the operator once: "Should this feature get a 'what's new' card?" and add an entry to `src/server/whats-new-registry.ts` only if they say yes.)*

---

## 6. Verification and test plan

Every phase runs focused `node --test --import ./test/setup-state.mjs --import tsx ...`, `npm run typecheck`, `npm run lint`, `npm run konsistent` (and `node scripts/check-doc-links.mjs` when docs change). UI changes in Phase 4 also run `npm run build` + focused Playwright E2E specs with faked fixtures (never spending model tokens, never using `data-testid` / `getByTestId`).

### Required test scenarios across phases

1. **Changed device number (Phase 1):**
   - Simulate a persisted `published_device` differing from the live directory's `st_dev` while `st_ino` matches and `dir.dev === parent.dev` with a valid `manifest.json` matching `digest` -> `reserveRemoval` succeeds, rebinds `published_device`, and drains the snapshot completely.
   - Simulate a changed `st_dev` with a **mismatched `st_ino`**, a **cross-volume directory** (`dir.dev !== parent.dev`), or a **tampered/foreign `manifest.json`** -> refused (`artifact_unavailable`), directory untouched.
   - Simulate an interrupted removal ticket (`workflow_repository_digest_removals`), rollback ticket, and reader-lease ticket replayed after a `st_dev` change -> recovers safely with valid provenance and refuses foreign replacements.
2. **Symlinked `node_modules` and unrecognised files (Phase 2):**
   - Disposable worktree with a **symlinked `node_modules`** pointing to an external/main-checkout directory: `preserveDisposableIgnored` unlinks the symlink only and leaves the target directory and its contents completely intact.
   - Disposable worktree with nested `native/voice-listener/.build`, `dist`, `.tmp-run`, `.evidence`, `.pipeline`, `test-results`: all deleted in place via `removeTree`/`unlink`; no empty evidence batch created if nothing else was ignored.
   - Disposable worktree with **unrecognised ignored files** (e.g., `notes/scratch.md`, `docs/mockups/draft.html`, `.env.custom`): moved to `worktree-ignored-evidence/<checkout>/<timestamp>-<uuid>/` with `.manifest.json` (`state: "held"`), never deleted in place.
   - Refusal tests: nested `.git` inside a regenerable directory, mounted volume inside a regenerable directory, `worktreeCleanupReportOnly()` / `pauseRetention`, and `worktree-evidence-cleanup` flag OFF (falls back to legacy move-all).
3. **Crash part-way through a purge, restorable held worktree, enforced dry-run gate, and >50 pagination (Phase 3):**
   - **Crash mid-purge:** Seed a batch whose `.manifest.json` is in `state: "purging"` with partial payload remaining -> in `on` mode, next sweep finishes purging it and drops empty parent; in `dry-run` and `off` modes, files remain untouched and `dry-run` reports it without deleting.
   - **Restorable held worktree:** Seed a `worktree-holding` entry (valid `held` manifest) AND a companion `worktree-ignored-evidence` copy older than `holdDays` -> sweep skips the evidence copy while the held worktree is restorable; once the held worktree is purged, the next `on` sweep purges the companion evidence copy.
   - **Enforced dry-run-first gate + pagination past 50:** Seed 52 overdue legacy copies (no `.manifest.json`) with both flags ON and `mode === "on"` -> first sweep deletes **zero** legacy copies and reports `legacyPendingApproval: true` with `total: 52`; page 1 returns 50 entries and `offset=50` returns entries 51-52; stale `listingFingerprint` returns `409`; valid acknowledgement unlocks drain on the next `on` sweep while still respecting `dry-run`/`off`/`worktree-holding` and halting mid-sweep on mode/flag change.
   - **Off / flag disabled matrix:** Verify no evidence copy is deleted when `automatic-worktree-cleanup` is OFF, `worktree-evidence-cleanup` is OFF, or `mode === "off"`.
4. **Storage visibility, ledger compatibility, and Playwright E2E (Phase 4):**
   - Unit tests (`test/storage-ledger.test.ts`, `test/storage-usage.test.ts`): ledger folding with flag OFF (8 categories) vs ON (9 categories: `removed-worktrees`, `workflow-repositories` under `evidence`, top-10 `otherEntries`); upgrading from an old 8-category `storage_retained_walk`; rollback compatibility verifying serialized `storage_retained_walk` still parses cleanly under the legacy 8-category schema.
   - Playwright E2E (`e2e/specs/storage.spec.ts`, `e2e/specs/automatic-worktree-cleanup.spec.ts`):
     - Toggle `worktree-evidence-cleanup` live in Settings > Feature flags (verify Settings > Storage updates without reload and across a second window).
     - Verify `Removed worktrees` row displays combined `worktree-ignored-evidence` + `worktree-holding` size, hold period (`Keep ${holdDays} days`), next purge time, and **Open** navigates to Settings > Worktrees > Automatic cleanup.
     - Verify `Workflow evidence and output` includes `workflow-repositories`.
     - Verify `Everything else` disclosure expands to show the top 10 entries largest-first and collapses cleanly.
     - Verify Automatic cleanup with 52 overdue legacy copies in `on` mode deletes zero before approval, **Show more** loads entries 51-52, and approving legacy drain clears eligible copies while keeping a companion `worktree-holding` copy protected.

### Operator post-Phase-1 checklist: retiring the LaunchAgent

After Phase 1 deploys and restarts the daemon, verify the 35 stuck snapshots have drained:

```sh
sqlite3 -readonly ~/.mission-control/harness.db \
  "SELECT state, cleanup_error, count(*) FROM workflow_repository_artifacts GROUP BY state, cleanup_error;"
```

Once `cleanup_pending | deletion_failed` reaches `0` (reclaiming ~6.1 GiB), retire the hand-installed LaunchAgent so nothing deletes snapshot folders outside the daemon:

```sh
launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/local.mission-control.workflow-snapshot-cleanup.plist
rm -f ~/Library/LaunchAgents/local.mission-control.workflow-snapshot-cleanup.plist
rm -f ~/.mission-control/maintenance/workflow-snapshot-cleanup.py ~/.mission-control/maintenance/workflow-snapshot-cleanup.json
```

---

## 7. Coordination with related work

- **PR #2716 (merged):** Scheduled database backup space (`backups/database`). Separate category and owner; no overlap.
- **PR #2709 (merged):** Select all, delete, and snooze on the Inbox worktree cleanup card. Acts on flagged active/leftover worktrees; does not touch `worktree-ignored-evidence` or `workflow-repositories`.
- **Backlog task: Plan: one automatic worktree lifecycle so worktrees and pools never sprawl:**
  - **Left to that plan:** Unified worktree ownership model, native pool lifecycle/simplification, quarantine redesign, and collapsing multiple observers into a single reconciler.
  - **What that plan can treat as settled by this plan:**
    1. Disposable worktree teardown deletes recognised regenerable ignored entries (`REGENERABLE_IGNORED_DIRECTORIES` including `.build`, plus `.tmp*`) in place using symlink-safe/mount-safe removal instead of moving them to `worktree-ignored-evidence`.
    2. Unrecognised ignored entries in `worktree-ignored-evidence` carry `.manifest.json` metadata and expire on `worktrees.automaticCleanup.holdDays` through the existing `WorktreeSweep` (protecting copies whose checkouts remain restorable in `worktree-holding`), with no second sweeper.
    3. The existing `worktree-ignored-evidence` backlog drains under those same rules only after operator acknowledgement of the complete paginated dry-run listing.
    4. `workflow-repositories` snapshot deletion is reboot-safe across macOS `st_dev` changes, allowing the external LaunchAgent to be retired.
    5. Settings > Storage categorizes `worktree-ignored-evidence` + `worktree-holding` under **Removed worktrees**, includes `workflow-repositories` under **Workflow evidence and output**, and exposes the top 10 entries of **Everything else** via an expandable disclosure.
- **Explicitly out of scope (operator's decision):** `manual-worktree-backups` (1.19 GiB), `worktree-cleanup-recovery` (0.21 GiB), and the 349 zero-byte `publication_missing` rows in `workflow_repository_artifacts`.
