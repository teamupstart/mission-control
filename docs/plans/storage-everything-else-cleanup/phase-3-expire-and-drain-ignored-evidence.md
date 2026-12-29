# Phase 3: Expire and drain ignored evidence in existing WorktreeSweep

**Plan index:** [phased-plan.md](phased-plan.md)  
**Root plan:** [plan.md](plan.md)  
**Repository:** `mission-control`  
**Direct prerequisites:** Phase 2 ([phase-2-filter-disposable-ignored-inflow.md](phase-2-filter-disposable-ignored-inflow.md)) and planning PR merge

---

## 1. Outcome and value

Expires newly preserved `worktree-ignored-evidence` copies and guards the drain of the 52 legacy copies inside the existing `WorktreeSweep` using the existing `worktrees.automaticCleanup.holdDays` setting and `on` / `dry-run` / `off` modes (no second sweeper). Enforces "dry-run listing first" in code so an operator who enabled `worktree-evidence-cleanup` after Phase 2 (with Automatic cleanup already On) loses **zero** legacy copies before Phase 4's listing UI ships and they explicitly approve draining the complete paginated listing. Protects any copy whose checkout is still restorable in `worktree-holding`, journals crash-safe purges, and exposes paginated listing and legacy-approval endpoints.

---

## 2. Entry criteria and direct dependencies

- **Direct dependencies:** Phase 2 merged (supplies `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID`, `IgnoredEvidenceManifestSchema`, and `writeEvidenceManifest`).
- **Concurrency:** Independent of Phase 1 (may run concurrently with Phase 1).
- **Unlocks:** Phase 4 (Storage Overview and Automatic cleanup dry-run + legacy-approval UI).

---

## 3. Scope and explicit non-goals

### In scope
- Implement `IgnoredEvidenceStore` (in `src/server/worktrees/disposable-ignored.ts` or companion `src/server/worktrees/ignored-evidence-store.ts`):
  - Scans `MISSION_HOME/worktree-ignored-evidence/<checkout-name>/<batch>/` safely (verifying `realpath`, refusing symlinks at root/slot/batch level).
  - Distinguishes **manifested copies** (`.manifest.json` present, created by Phase 2+) from **legacy copies** (no `.manifest.json`).
  - Resolves `createdAt` from `.manifest.json` when present, or parses `<epochMs>-` from legacy `<epochMs>-<uuid>` batch folder names (falling back to directory `mtimeMs`).
  - Computes `purgeAt = createdAt + holdDays * RETENTION_DAY_MS`.
  - Computes a deterministic SHA-256 `listingFingerprint` over the sorted `(checkoutName, batchName, createdAt)` tuples of all currently due unprotected legacy copies (`null` when zero due legacy copies exist).
  - Protects any copy whose `checkoutName` matches `basename(held.originalPath)` or whose `originalCheckoutPath` matches `held.originalPath` for any entry in `holding.list()` or `holding.listStuck()`.
  - Crash-safe purge: checks `acting()` before each copy, atomically journals `state: "purging"` in `.manifest.json` (creating it for legacy batches), rechecks `acting()` (reverting to `"held"` if mode/flag changed), removes payload via `removeTree` / `unlink`, removes `.manifest.json`, and `rmdir`s empty batch and checkout parent folders.
  - Reconcile helper: resumes interrupted `state: "purging"` batches ONLY when `acting()` is true; leaves them untouched in `dry-run` and `off` (reporting them in `dry-run`).
- Enforce the **dry-run-first gate for legacy copies** in `WorktreeSweep`:
  - Persist `legacyEvidenceDrain: { acknowledgedAt: number; listingFingerprint: string } | null` (default `null`) in `SweepStateSchema` (`APP_CONFIG_ENTRIES.worktreeSweep`).
  - **Manifested copies** expire normally on `holdDays` whenever `automatic-worktree-cleanup` is ON, `worktree-evidence-cleanup` is ON, and `mode === "on"`.
  - **Legacy copies** NEVER purge in `on` mode until `legacyEvidenceDrain?.listingFingerprint === currentListingFingerprint` (set only by explicit operator call to `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`). While unacknowledged, legacy copies remain report-only (`legacyPendingApproval: true`) with zero deletions, even when `mode === "on"` and both flags are ON.
- Expose **complete paginated listing** and **legacy-drain acknowledgement** routes in `src/server/routes.ts` (mirroring `GET /api/worktrees/automatic-cleanup/held?offset=`):
  - `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=` (default page size `IGNORED_EVIDENCE_PAGE_SIZE = 50`, max `100`): returns `{ items, offset, total, legacyDueCount, legacyPendingApproval, listingFingerprint }` covering **all** due copies (e.g., all 52+ legacy copies across pages without truncation).
  - `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`: parsed via `parseBody` (`{ listingFingerprint }`), gated on `automatic-worktree-cleanup` and `worktree-evidence-cleanup`; verifies `listingFingerprint` matches the current live scan (returning `409` if the legacy due set changed since listing), persists `legacyEvidenceDrain`, and emits `worktrees_changed`.
- Integrate `IgnoredEvidenceStore` into existing `WorktreeSweep` (`src/server/worktrees/automatic-cleanup.ts`) and `createDaemonWorktreeSweep` (`src/server/worktrees/automatic-cleanup-daemon.ts`):
  - Gate strictly on BOTH `automatic-worktree-cleanup` AND `worktree-evidence-cleanup` flags ON, matching `worktree-holding` (`on` purges eligible copies, `dry-run` lists/tallies without deleting, `off` or either flag off skips).
  - Reconcile interrupted `purging` evidence entries on the exclusive cleanup queue alongside `holding.reconcile(...)`.
  - Expose `ignoredEvidenceSummary()` and `ignoredEvidencePage(offset, limit)` and `acknowledgeLegacyEvidenceDrain(listingFingerprint)` on `WorktreeSweep`.
- Extend shared contract `AutomaticCleanupView` (`src/shared/worktree-automatic-cleanup.ts`) with optional `ignoredEvidence` summary (`totalCount`, `totalBytes`, `nextPurgeAt`, `protectedCount`, `dueCount`, `dueBytes`, `legacyDueCount`, `legacyPendingApproval`, `listingFingerprint`, `dueEntries` holding the first page of `50` entries).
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
- **Existing sweep and pagination architecture:**
  - `WorktreeSweep.sweep()` (`src/server/worktrees/automatic-cleanup.ts`) already owns `acting()`, exclusive `holding.reconcile`, `holding.purgeDue`, `holding.due`, and `heldPage(offset, limit = HELD_PAGE_SIZE)` (where `HELD_PAGE_SIZE = 50`).
  - `src/server/routes.ts:2523` already exposes `GET /api/worktrees/automatic-cleanup/held` using `offset` query pagination and `parseBody` (`src/server/http-body.ts`) for JSON POST bodies (required by Oxlint `repository/parse-request-body`).
  - `createDaemonWorktreeSweep` (`src/server/worktrees/automatic-cleanup-daemon.ts`) constructs `WorktreeHolding` with `removeTree` and `measureLeftoverBytes` - reuse those exact dependencies for `IgnoredEvidenceStore`.

---

## 5. Implementation steps (in execution order)

1. **Extend shared contract (`src/shared/worktree-automatic-cleanup.ts`):**
   - Add `IGNORED_EVIDENCE_PAGE_SIZE = 50`.
   - Define `IgnoredEvidenceDueEntry` (`{ id: string; checkoutName: string; batchName: string; createdAt: number; purgeAt: number; bytes: number | null; legacy: boolean; interruptedPurge?: boolean }`), `IgnoredEvidencePage` (`{ items: IgnoredEvidenceDueEntry[]; offset: number; total: number; legacyDueCount: number; legacyPendingApproval: boolean; listingFingerprint: string | null }`), and `IgnoredEvidenceSummary` (`{ totalCount: number; totalBytes: number; nextPurgeAt: number | null; protectedCount: number; dueCount: number; dueBytes: number; legacyDueCount: number; legacyPendingApproval: boolean; listingFingerprint: string | null; dueEntries: IgnoredEvidenceDueEntry[] }`).
   - Add `AcknowledgeLegacyEvidenceRequestSchema = z.object({ listingFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict()`.
   - Add optional `legacyEvidenceDrain: z.object({ acknowledgedAt: When, listingFingerprint: z.string().regex(/^[0-9a-f]{64}$/) }).strict().nullable().default(null)` to `SweepStateSchema` (defaults safely to `null` for existing saved state).
   - Add optional `ignoredEvidence?: IgnoredEvidenceSummary` to `AutomaticCleanupView`.

2. **Implement `IgnoredEvidenceStore` (`src/server/worktrees/disposable-ignored.ts` or `src/server/worktrees/ignored-evidence-store.ts`):**
   - Serialized promise chain (mirroring `WorktreeHolding`) so reconcile, scan, and purge never overlap.
   - `parseLegacyBatchTimestamp(batchName: string): number | null`: matches `/^(\d{10,16})-[0-9a-f-]{8,}$/i` and validates finite epoch ms.
   - `scan(input: { holdMs: number; protectedCheckouts: ReadonlySet<string>; protectedPaths: ReadonlySet<string>; measureBytes?: boolean })`:
     - Safely enumerates `<root>/<checkoutName>/<batchName>` without following symlinks (`lstat`, skipping non-directories or symlinks).
     - Reads `.manifest.json` if present (`legacy: false`); otherwise derives `createdAt` from `parseLegacyBatchTimestamp(batchName)` or `Math.floor(batchStat.mtimeMs)` (`legacy: true`).
     - Computes `purgeAt = createdAt + holdMs` and checks protection against `protectedCheckouts` / `protectedPaths`.
     - Sorts **all** due unprotected entries oldest `purgeAt` first (tie-breaking by `checkoutName`, `batchName`) with **no hard truncation** in the store.
     - Computes `listingFingerprint`: SHA-256 over the sorted `(checkoutName, batchName, createdAt)` list of all due unprotected legacy entries (or `null` if zero due legacy entries exist).
     - Computes `nextPurgeAt` (minimum `purgeAt` among unprotected entries still in `held` state), `protectedCount`, `dueCount`, `dueBytes`, `legacyDueCount`, and full ordered `dueEntries` array (sliced to pages by `view()` and `ignoredEvidencePage(offset, limit)`).
   - `reconcile(allowed: () => boolean)`:
     - Finds every batch whose `.manifest.json` has `state === "purging"`.
     - When `allowed()` is true, finishes purging it (removing remaining children, `.manifest.json`, batch dir, and empty checkout dir); otherwise counts it as `unpurged` without deleting anything.
   - `purgeDue(input: { holdMs: number; protectedCheckouts: ReadonlySet<string>; protectedPaths: ReadonlySet<string>; allowLegacy: boolean; allowed: () => boolean })`:
     - Iterates eligible unprotected due entries (`purgeAt <= now`, `state !== "purging"`).
     - **Enforced legacy gate:** Skips any entry with `legacy === true` when `input.allowLegacy === false`.
     - Before each eligible entry: checks `allowed()`; writes `.manifest.json` with `state: "purging"` atomically; rechecks `allowed()` (reverting to `"held"` if `false` and stopping); removes each payload child via `unlink` (for symlinks/files) or `removeTree` (for directories), unlinks `.manifest.json`, `rmdir`s batch dir, and attempts `rmdir` on parent `<checkoutName>` (ignoring `ENOTEMPTY`).
     - Reports `{ count, bytes, failed, skippedLegacy }`.

3. **Integrate into `WorktreeSweep`, `createDaemonWorktreeSweep`, and `src/server/routes.ts`:**
   - Add optional `evidenceCleanupEnabled?: () => boolean` and `ignoredEvidence?: IgnoredEvidenceStore` to `WorktreeSweepDeps` (wired in `automatic-cleanup-daemon.ts` to `() => featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID)` and a daemon `IgnoredEvidenceStore` rooted at `join(STATE_DIR, "worktree-ignored-evidence")`).
   - Compute `evidenceActing = () => acting() && Boolean(this.deps.evidenceCleanupEnabled?.())`.
   - Helper `isLegacyDrainApproved(currentFingerprint: string | null)`: returns `true` ONLY when `currentFingerprint !== null && this.deps.readState().legacyEvidenceDrain?.listingFingerprint === currentFingerprint`.
   - Inside `WorktreeSweep.sweep()`:
     - On the exclusive cleanup queue alongside `holding.reconcile`, run `ignoredEvidence.reconcile(evidenceActing)` when `evidenceCleanupEnabled?.()` is true.
     - Collect `protectedCheckouts` and `protectedPaths` from `holding.list()` and `holding.listStuck()` (fail-closed: if either throws, skip evidence purge for that sweep).
     - Scan current due evidence to obtain `listingFingerprint` and `legacyDueCount`.
     - In `on` mode when `evidenceActing()` is true:
       - `allowLegacy = isLegacyDrainApproved(scan.listingFingerprint)`.
       - Run `ignoredEvidence.purgeDue({ ..., allowLegacy, allowed: evidenceActing })` and add `{ count, bytes }` to `purged`.
       - If `!allowLegacy && scan.legacyDueCount > 0`, add an informational skip (`needsOperator: false`, `"legacy ignored-evidence copies await dry-run review in Settings > Worktrees > Automatic cleanup"`).
       - Once a sweep finishes with zero remaining legacy copies and `legacyEvidenceDrain !== null`, keep or clear cleanly without re-blocking future manifested expiry.
     - In `dry-run` mode when `evidenceCleanupEnabled?.()` is true: report due count/bytes without deleting.
     - In `off` mode or when either `automatic-worktree-cleanup` or `worktree-evidence-cleanup` is OFF: skip evidence scan/purge completely.
   - Add `ignoredEvidenceSummary()`, `ignoredEvidencePage(offset, limit)`, and `acknowledgeLegacyEvidenceDrain(listingFingerprint)` on `WorktreeSweep`:
     - `acknowledgeLegacyEvidenceDrain` rescans live under the store's chain, refuses with `{ ok: false, status: 409 }` if `currentFingerprint !== listingFingerprint`, otherwise writes `legacyEvidenceDrain: { acknowledgedAt: now(), listingFingerprint }` to `SweepState` and triggers `changed()`.
   - Wire routes in `src/server/routes.ts` (using `requireFeature(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID)` + checking `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID`, and `parseBody` for the POST route):
     - `GET /api/worktrees/automatic-cleanup/ignored-evidence`
     - `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`

4. **Update documentation (`docs/worktrees-and-checks.md`):**
   - Document expiry on `worktrees.automaticCleanup.holdDays`, the exact mode/flag matrix (`on`, `dry-run`, `off`, either flag disabled), the enforced dry-run-first legacy approval gate (protecting operators who enable `worktree-evidence-cleanup` after Phase 2), paginated listing across all copies, `worktree-holding` companion protection, and crash-safe `purging` recovery.

---

## 6. Data, API, and compatibility details

- **API:** `GET /api/worktrees` gains optional `automaticCleanup.ignoredEvidence` only when both `automatic-worktree-cleanup` and `worktree-evidence-cleanup` are ON. Two new routes (`GET /api/worktrees/automatic-cleanup/ignored-evidence` and `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`) answer 404 when either flag is OFF.
- **No DB migration:** `legacyEvidenceDrain` is an optional field with default `null` in `SweepStateSchema` (`app_config` entry `worktreeSweep`).
- **Fail-closed guards:** (1) Unacknowledged legacy copies NEVER delete even in `on` mode; (2) stale `listingFingerprint` refuses with `409`; (3) unreadable `WorktreeHolding` skips evidence purge for that sweep.

---

## 7. Tests and verification

Add focused tests in `test/disposable-ignored.test.ts` and `test/worktree-automatic-cleanup.test.ts`:

1. **Enforced dry-run-first legacy gate (Phase 2 -> Phase 3 upgrade safety):** Seed 52 overdue legacy copies (no `.manifest.json`) AND 1 overdue manifested copy (`.manifest.json` with `state: "held"`), with both flags ON and `mode === "on"`, and `legacyEvidenceDrain === null`:
   - Run sweep -> assert the 1 manifested copy IS purged, while **all 52 legacy copies remain untouched on disk** (`legacyPendingApproval === true`, `legacyDueCount === 52`).
   - Call `acknowledgeLegacyEvidenceDrain` with a stale/mismatched fingerprint -> assert `409` refusal and zero deletions.
   - Call `acknowledgeLegacyEvidenceDrain` with the live `listingFingerprint` -> verify in `dry-run` mode nothing deletes; switch to `on` mode and run sweep -> assert eligible legacy copies drain cleanly.
2. **Full pagination past 50 items:** With 52 overdue legacy copies:
   - `view().ignoredEvidence.dueEntries.length === 50` and `dueCount === 52` and `legacyDueCount === 52`.
   - `ignoredEvidencePage(0, 50)` returns items 1-50 (`total: 52`); `ignoredEvidencePage(50, 50)` returns items 51-52 (`total: 52`), covering every single copy with zero truncation.
3. **Crash part-way through a purge:** Create a batch with `.manifest.json` in `state: "purging"` and leftover files/subdirs:
   - In `dry-run` and `off` modes: reconcile leaves files untouched and reports `unpurged: 1`.
   - In `on` mode (both flags ON): reconcile finishes removing payload, `.manifest.json`, batch dir, and empty `<checkout-name>` parent.
4. **Restorable held worktree protection:** Create a held worktree in `worktree-holding` AND a companion `worktree-ignored-evidence/<checkout-name>/<old-ts>-<uuid>/` past `holdDays`:
   - Sweep in `on` mode (even after legacy approval) skips the companion copy (`protectedCount === 1`, files still present).
   - Once the held worktree is purged, the next `on` sweep purges the companion evidence copy.
   - If `holding.listStuck()` throws, sweep skips evidence purging (fail-closed).
5. **Mid-sweep abort & gate matrix:** Switching `on` -> `dry-run` or disabling `worktree-evidence-cleanup` mid-sweep halts at the next copy and reverts an unstarted `purging` manifest back to `held`; zero deletions when either flag is OFF or `mode === "off"`.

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

- All focused tests above pass, including enforced dry-run-first legacy gate with 52 copies in `on` mode, >50 pagination, `409` stale fingerprint refusal, crash-mid-purge, restorable-held-worktree protection, and mode/flag gate matrix.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `node scripts/check-doc-links.mjs` pass.
- No second sweeper or timer added.
- No React UI or Settings > Storage edits in this phase.

---

## 9. Downstream handoff

Phase 4 relies on these stable Phase 3 exports and routes (do not rename or break):
- `IGNORED_EVIDENCE_PAGE_SIZE`, `IgnoredEvidenceDueEntry`, `IgnoredEvidencePage`, `IgnoredEvidenceSummary`, `AcknowledgeLegacyEvidenceRequestSchema`, and `AutomaticCleanupView.ignoredEvidence` in `src/shared/worktree-automatic-cleanup.ts`.
- `WorktreeSweep.ignoredEvidenceSummary()`, `WorktreeSweep.ignoredEvidencePage(offset, limit)`, and `WorktreeSweep.acknowledgeLegacyEvidenceDrain(listingFingerprint)`.
- `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=` and `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence` in `src/server/routes.ts`.

---

## 10. Cross-phase audit record

- **Reconciliation from completion review (added after revision 1; submitted for operator re-approval in revision 4):** Closed two gaps not chosen in Grill Round 1: (1) added the enforced code-level `legacyEvidenceDrain` acknowledgement gate (`listingFingerprint`-checked, `409` on drift) so enabling `worktree-evidence-cleanup` after Phase 2 with `mode === "on"` cannot purge overdue legacy copies on Phase 3 upgrade before Phase 4's listing UI exists; (2) replaced the 50-item hard cap with full pagination (`GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=`, page size 50) matching `worktree-holding` so all 52+ legacy copies are inspectable.
- **Reconciliation with Phase 2:** Consumes `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID`, `IgnoredEvidenceManifestSchema`, and `writeEvidenceManifest` directly with zero schema changes.
- **Reconciliation with Phase 4:** Provides both paginated listing and fingerprint-checked approval routes for Phase 4's UI.
- **Audited against `plan.md` & `phased-plan.md`:** Covers Decisions 2, 3, and 4.
