# Phase 3: Expire and drain ignored evidence in existing WorktreeSweep

**Plan index:** [phased-plan.md](phased-plan.md)  
**Root plan:** [plan.md](plan.md)  
**Repository:** `mission-control`  
**Direct prerequisites:** Phase 2 ([phase-2-filter-disposable-ignored-inflow.md](phase-2-filter-disposable-ignored-inflow.md)) and planning PR merge

---

## 1. Outcome and value

Expires newly preserved `worktree-ignored-evidence` copies and drains the 52 legacy copies inside the existing `WorktreeSweep` using the existing `worktrees.automaticCleanup.holdDays` setting and `on` / `dry-run` / `off` modes (no second sweeper). Protects any copy whose checkout is still restorable in `worktree-holding`, journals crash-safe purges, and exposes a bounded dry-run listing and next-purge summary on `AutomaticCleanupView` so operators can inspect due copies in Dry run before switching to On.

---

## 2. Entry criteria and direct dependencies

- **Direct dependencies:** Phase 2 merged (supplies `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID`, `IgnoredEvidenceManifestSchema`, and `writeEvidenceManifest`).
- **Concurrency:** Independent of Phase 1 (may run concurrently with Phase 1).
- **Unlocks:** Phase 4 (Storage Overview and Automatic cleanup UI).

---

## 3. Scope and explicit non-goals

### In scope
- Implement `IgnoredEvidenceStore` (in `src/server/worktrees/disposable-ignored.ts` or companion `src/server/worktrees/ignored-evidence-store.ts`):
  - Scans `MISSION_HOME/worktree-ignored-evidence/<checkout-name>/<batch>/` safely (verifying `realpath`, refusing symlinks at root/slot/batch level).
  - Resolves `createdAt` from `.manifest.json` when present, or parses `<epochMs>-` from legacy `<epochMs>-<uuid>` batch folder names (falling back to directory `mtimeMs`).
  - Computes `purgeAt = createdAt + holdDays * RETENTION_DAY_MS`.
  - Protects any copy whose `checkoutName` matches `basename(held.originalPath)` or whose `originalCheckoutPath` matches `held.originalPath` for any entry in `holding.list()` or `holding.listStuck()`.
  - Crash-safe purge: checks `acting()` before each copy, atomically journals `state: "purging"` in `.manifest.json` (creating it for legacy batches), rechecks `acting()` (reverting to `"held"` if mode/flag changed), removes payload via `removeTree` / `unlink`, removes `.manifest.json`, and `rmdir`s empty batch and checkout parent folders.
  - Reconcile helper: resumes interrupted `state: "purging"` batches ONLY when `acting()` is true; leaves them untouched in `dry-run` and `off` (reporting them in `dry-run`).
- Integrate `IgnoredEvidenceStore` into existing `WorktreeSweep` (`src/server/worktrees/automatic-cleanup.ts`) and `createDaemonWorktreeSweep` (`src/server/worktrees/automatic-cleanup-daemon.ts`):
  - Gate strictly on BOTH `automatic-worktree-cleanup` AND `worktree-evidence-cleanup` flags ON, matching `worktree-holding` (`on` purges, `dry-run` lists/tallies without deleting, `off` or either flag off skips).
  - Reconcile interrupted `purging` evidence entries on the exclusive cleanup queue alongside `holding.reconcile(...)`.
  - Include purged evidence count/bytes in sweep `purged` tally and expose `ignoredEvidenceSummary()` on `WorktreeSweep` for both `AutomaticCleanupView` and Phase 4's Storage Overview.
- Extend shared contract `AutomaticCleanupView` (`src/shared/worktree-automatic-cleanup.ts`) with optional `ignoredEvidence` summary (`totalCount`, `totalBytes`, `nextPurgeAt`, `protectedCount`, `dueCount`, `dueBytes`, `dueEntries` bounded to 50 entries).
- Focused tests in `test/disposable-ignored.test.ts` and `test/worktree-automatic-cleanup.test.ts`.
- Update `docs/worktrees-and-checks.md`.

### Non-goals
- Do **not** add a second background timer or second sweeper.
- Do **not** edit React components, CSS, or Settings > Storage backend/UI (owned by Phase 4).
- Do **not** touch `manual-worktree-backups` or `worktree-cleanup-recovery`.

---

## 4. Repository findings and inherited contracts

- **Inherited from Phase 2:**
  - `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup"` in `src/shared/feature-flag-registry.ts`.
  - `IGNORED_EVIDENCE_MANIFEST`, `IgnoredEvidenceManifestSchema` (`version`, `createdAt`, `checkoutName`, `originalCheckoutPath`, `state: "held" | "purging"`), and `writeEvidenceManifest` in `src/server/worktrees/disposable-ignored.ts`.
- **Existing sweep architecture (`src/server/worktrees/automatic-cleanup.ts`):**
  - `WorktreeSweep.sweep()` already defines `acting = () => mode === "on" && this.deps.enabled() && this.deps.config().mode === "on"`, runs `this.deps.exclusive(() => this.deps.holding.reconcile(...))` first, returns `null` when `mode === "off"`, runs `holding.purgeDue(acting)` in `on` mode, and runs `holding.due()` in `dry-run` mode.
  - `createDaemonWorktreeSweep` (`src/server/worktrees/automatic-cleanup-daemon.ts`) constructs `WorktreeHolding` with `removeTree` and `measureLeftoverBytes` - reuse those exact dependencies for `IgnoredEvidenceStore`.

---

## 5. Implementation steps (in execution order)

1. **Extend shared contract (`src/shared/worktree-automatic-cleanup.ts`):**
   - Add `IGNORED_EVIDENCE_DUE_LIMIT = 50`.
   - Define `IgnoredEvidenceDueEntry` (`{ id: string; checkoutName: string; batchName: string; createdAt: number; purgeAt: number; bytes: number | null; legacy: boolean; interruptedPurge?: boolean }`) and `IgnoredEvidenceSummary` (`{ totalCount: number; totalBytes: number; nextPurgeAt: number | null; protectedCount: number; dueCount: number; dueBytes: number; dueEntries: IgnoredEvidenceDueEntry[] }`).
   - Add optional `ignoredEvidence?: IgnoredEvidenceSummary` to `AutomaticCleanupView` (optional so existing callers/tests without it remain backward compatible).

2. **Implement `IgnoredEvidenceStore` (`src/server/worktrees/disposable-ignored.ts` or `src/server/worktrees/ignored-evidence-store.ts`):**
   - Serialized promise chain (mirroring `WorktreeHolding`) so reconcile, scan, and purge never overlap.
   - `parseLegacyBatchTimestamp(batchName: string): number | null`: matches `/^(\d{10,16})-[0-9a-f-]{8,}$/i` and validates finite epoch ms.
   - `scan(input: { holdMs: number; protectedCheckouts: ReadonlySet<string>; protectedPaths: ReadonlySet<string>; measureBytes?: boolean })`:
     - Safely enumerates `<root>/<checkoutName>/<batchName>` without following symlinks (`lstat`, skipping non-directories or symlinks).
     - Reads `.manifest.json` if present; otherwise derives `createdAt` from `parseLegacyBatchTimestamp(batchName)` or `Math.floor(batchStat.mtimeMs)` with `legacy: true`.
     - Computes `purgeAt = createdAt + holdMs` and checks protection against `protectedCheckouts` / `protectedPaths`.
     - Computes `nextPurgeAt` (minimum `purgeAt` among unprotected entries still in `held` state), `protectedCount`, `dueCount`, `dueBytes`, and `dueEntries` (oldest `purgeAt` first, capped at `IGNORED_EVIDENCE_DUE_LIMIT`).
   - `reconcile(allowed: () => boolean)`:
     - Finds every batch whose `.manifest.json` has `state === "purging"`.
     - When `allowed()` is true, finishes purging it (removing remaining children, `.manifest.json`, batch dir, and empty checkout dir); otherwise counts it as `unpurged` without deleting anything.
   - `purgeDue(input: { holdMs: number; protectedCheckouts: ReadonlySet<string>; protectedPaths: ReadonlySet<string>; allowed: () => boolean })`:
     - Iterates eligible unprotected due entries (`purgeAt <= now`, `state !== "purging"`).
     - Before each entry: checks `allowed()`; writes `.manifest.json` with `state: "purging"` atomically; rechecks `allowed()` (reverting to `"held"` if `false` and stopping); removes each payload child via `unlink` (for symlinks/files) or `removeTree` (for directories), unlinks `.manifest.json`, `rmdir`s batch dir, and attempts `rmdir` on parent `<checkoutName>` (ignoring `ENOTEMPTY`).
     - Reports `{ count, bytes, failed }` and notifies `onChanged` / storage sink when entries are removed.

3. **Integrate into `WorktreeSweep` and `createDaemonWorktreeSweep`:**
   - Add optional `evidenceCleanupEnabled?: () => boolean` and `ignoredEvidence?: IgnoredEvidenceStore` to `WorktreeSweepDeps` (wired in `automatic-cleanup-daemon.ts` to `() => featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID)` and a daemon `IgnoredEvidenceStore` rooted at `join(STATE_DIR, "worktree-ignored-evidence")`).
   - Compute `evidenceActing = () => acting() && Boolean(this.deps.evidenceCleanupEnabled?.())`.
   - Inside `WorktreeSweep.sweep()`:
     - On the exclusive cleanup queue alongside `holding.reconcile`, run `ignoredEvidence.reconcile(evidenceActing)` when `evidenceCleanupEnabled?.()` is true.
     - Collect `protectedCheckouts` and `protectedPaths` from `holding.list()` and `holding.listStuck()` (fail-closed: if `holding.list()` or `holding.listStuck()` throws, skip evidence purge for that sweep so no restorable worktree's companion evidence can ever be lost!).
     - In `on` mode when `evidenceActing()` is true: run `ignoredEvidence.purgeDue(...)` and add `{ count, bytes }` to `purged` (and record a skip if interrupted purges remain or any deletion fails).
     - In `dry-run` mode when `evidenceCleanupEnabled?.()` is true: scan due evidence copies without deleting and add `{ count, bytes }` to `purged` (matching how `holding.due()` reports in Dry run).
     - In `off` mode or when either `automatic-worktree-cleanup` or `worktree-evidence-cleanup` is OFF: skip evidence scan/purge completely.
   - Expose `ignoredEvidenceSummary()` on `WorktreeSweep` and populate `view().ignoredEvidence` whenever both `enabled()` and `evidenceCleanupEnabled?.()` are true.

4. **Update documentation (`docs/worktrees-and-checks.md`):**
   - Document expiry on `worktrees.automaticCleanup.holdDays`, the exact mode/flag matrix (`on`, `dry-run`, `off`, either flag disabled), `worktree-holding` companion protection, crash-safe `purging` recovery, and the dry-run listing flow for draining legacy copies.

---

## 6. Data, API, and compatibility details

- **API:** `GET /api/worktrees` (which embeds `automaticCleanup: AutomaticCleanupView`) gains the optional `ignoredEvidence` field only when both `automatic-worktree-cleanup` and `worktree-evidence-cleanup` are ON. Existing API consumers ignore unknown optional fields.
- **No DB migration:** Hold duration continues to come from `worktrees.automaticCleanup.holdDays`.
- **Fail-closed holding guard:** If `WorktreeHolding` cannot be read completely during a sweep, evidence expiry skips that pass rather than risking purging a companion copy of a restorable held checkout.

---

## 7. Tests and verification

Add focused tests in `test/disposable-ignored.test.ts` and `test/worktree-automatic-cleanup.test.ts`:

1. **Crash part-way through a purge:** Create a batch with `.manifest.json` in `state: "purging"` and leftover files/subdirs:
   - In `dry-run` and `off` modes: reconcile leaves files untouched and reports `unpurged: 1`.
   - In `on` mode (both flags ON): reconcile finishes removing payload, `.manifest.json`, batch dir, and empty `<checkout-name>` parent.
2. **Restorable held worktree protection:** Create a held worktree in `worktree-holding` AND a companion `worktree-ignored-evidence/<checkout-name>/<old-ts>-<uuid>/` past `holdDays`:
   - Sweep in `on` mode skips the companion copy (`protectedCount === 1`, files still present).
   - Once the held worktree is purged (or no longer in `worktree-holding`), the next `on` sweep purges the companion evidence copy.
   - If `holding.listStuck()` fails/throws, sweep skips evidence purging (fail-closed).
3. **Legacy backlog drain + dry-run listing first:** Seed legacy copies (no `.manifest.json`, `<epochMs>-<uuid>` timestamps older and newer than `holdDays`) plus a malformed folder name falling back to `mtime`:
   - `dry-run` sweep reports exact `dueCount`, `dueBytes`, and `dueEntries` (marked `legacy: true`) without deleting anything.
   - `on` sweep purges only the expired ones and keeps copies younger than `holdDays`.
   - Mid-sweep switch from `on` to `dry-run` or turning off `worktree-evidence-cleanup` stops after the current check and reverts an unstarted `purging` manifest back to `held`.
4. **Gate matrix:** Verify zero deletions when `worktree-evidence-cleanup` is OFF, when `automatic-worktree-cleanup` is OFF, or when `mode === "off"`.

**Verification commands:**
```sh
node --test --import ./test/setup-state.mjs --import tsx \
  test/disposable-ignored.test.ts \
  test/worktree-automatic-cleanup.test.ts \
  test/worktree-holding.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
```

---

## 8. Merge and exit criteria

- All focused tests above pass, including crash-mid-purge, restorable-held-worktree protection, legacy dry-run listing + drain, and mode/flag gate matrix.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `node scripts/check-doc-links.mjs` pass.
- No second sweeper or timer added.
- No React UI or Settings > Storage edits in this phase.

---

## 9. Downstream handoff

Phase 4 relies on these stable Phase 3 exports (do not rename or break):
- `AutomaticCleanupView.ignoredEvidence` (`IgnoredEvidenceSummary`) in `src/shared/worktree-automatic-cleanup.ts`.
- `WorktreeSweep.ignoredEvidenceSummary()` (and `WorktreeHolding` next-purge read) so Phase 4's `StorageHealthService` can populate `Removed worktrees` hold period and next-purge time without duplicating directory scans.

---

## 10. Cross-phase audit record

- **Reconciliation with Phase 2:** Consumes `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID`, `IgnoredEvidenceManifestSchema`, and `writeEvidenceManifest` directly with zero schema changes.
- **Reconciliation with Phase 4:** Exposes `WorktreeSweep.ignoredEvidenceSummary()` and `AutomaticCleanupView.ignoredEvidence` so Phase 4's Storage Overview and both Worktrees Automatic cleanup UI panels share one data source.
- **Audited against `plan.md` & `phased-plan.md`:** Covers Decisions 2, 3, and 4 (sweep expiry, legacy drain, mode/flag gating, restorable worktree protection).
