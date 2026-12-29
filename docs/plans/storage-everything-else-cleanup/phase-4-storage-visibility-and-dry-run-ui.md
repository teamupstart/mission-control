# Phase 4: Settings > Storage visibility, Automatic cleanup dry-run UI, and Playwright E2E

**Plan index:** [phased-plan.md](phased-plan.md)  
**Root plan:** [plan.md](plan.md)  
**Repository:** `mission-control`  
**Assigned model:** **Claude Opus 5.5 or higher (`claude-opus-5-6`)** (UI implementation phase)  
**Direct prerequisites:** Phase 3 ([phase-3-expire-and-drain-ignored-evidence.md](phase-3-expire-and-drain-ignored-evidence.md)) and planning PR merge

---

## 1. Outcome and value

Makes every GiB of `Everything else` visible in **Settings > Storage > Overview** and surfaces the complete paginated dry-run listing and explicit legacy-drain approval control for `worktree-ignored-evidence` copies in **Settings > Worktrees > Automatic cleanup** (both classic and split views), all live-gated on the shared `worktree-evidence-cleanup` preview flag without breaking saved storage ledgers, retained walks, or older clients.

- New **Removed worktrees** category (`worktree-ignored-evidence` + `worktree-holding`) with hold period (`Keep ${holdDays} days` or `Automatic cleanup off`), next purge time, and an **Open** button jumping to Settings > Worktrees > Automatic cleanup.
- `workflow-repositories` moved into **Workflow evidence and output**.
- Inline expandable disclosure (`Show largest entries`) under **Everything else** showing up to the top 10 entries (name, allocated size, share) with zero extra disk walk.
- Complete paginated dry-run listing (**Show more** loading 50 at a time across all 52+ copies) and explicit **Approve legacy drain** action bound to `listingFingerprint` in both `AutomaticCleanupSettings.tsx` and `worktrees/CleanupTab.tsx`.

---

## 2. Entry criteria and direct dependencies

- **Direct dependencies:** Phase 3 merged (supplies `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID` transitively from Phase 2, plus `AutomaticCleanupView.ignoredEvidence`, `WorktreeSweep.ignoredEvidenceSummary()`, `GET /api/worktrees/automatic-cleanup/ignored-evidence`, and `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`).
- **Concurrency:** Independent of Phase 1 (may run concurrently with Phase 1).
- **Model requirement:** Must be executed by **Claude Opus 5.5 or higher** (`agent: "claude"`, `model: "claude-opus-5-6"`).

---

## 3. Scope and explicit non-goals

### In scope
- Shared storage schema & categories (`src/shared/storage-health.ts`):
  - Add `"removed-worktrees"` category metadata and support flag-aware active category sets (8 legacy categories when `worktree-evidence-cleanup` is OFF; 9 categories with `workflow-repositories` under `evidence` when ON).
  - Add optional `otherEntries?: Array<{ key: string; bytes: number }>` (max 10) on `StorageUsageSchema` and optional `removedWorktrees?: { holdDays: number; nextPurgeAt: number | null; heldCount: number; evidenceCount: number; automaticCleanupMode: AutomaticCleanupMode | "disabled" }` on `StorageHealthSchema`.
- Daemon storage pipeline (`src/server/storage-ledger.ts`, `src/server/storage-usage.ts`, `src/server/storage-ledger-store.ts`, `src/server/retained-storage-walk.ts`, `src/server/storage-health.ts`, `src/server/index.ts`):
  - Compute `categories` and top-10 `otherEntries` dynamically from the live `worktree-evidence-cleanup` flag in both ledger mode (`StorageLedger.fold`) and walk-only mode (`measuredSizes`) with zero extra disk walk.
  - Subscribe `onFeatureFlagsChanged` in `src/server/index.ts` so toggling `worktree-evidence-cleanup` immediately refolds and publishes `storage_health`.
  - Guarantee upgrade AND rollback safety for `storage_retained_walk` (re-fold from `retainedUnitBytes` in memory when flag is ON; serialize persisted `storage_retained_walk.categories` in the legacy 8-category shape while in `preview` stage so an older daemon binary never fails `savedMeasurement.parse()` on rollback).
  - Wire `removedWorktrees` summary (`{ holdDays, nextPurgeAt, heldCount, evidenceCount, automaticCleanupMode }`, setting `automaticCleanupMode` to `"disabled"` when `automatic-worktree-cleanup` is OFF or to the live `AutomaticCleanupMode` `"on" | "dry-run" | "off"` when ON) from `WorktreeSweep` + `WorktreeHolding` into `StorageHealthService`.
- Dashboard API & UI (`src/web/lib/api.ts`, `src/web/components/StorageSettingsPanel.tsx`, `src/web/styles.css`, `src/web/components/AutomaticCleanupSettings.tsx`, `src/web/components/worktrees/CleanupTab.tsx`):
  - Render `Removed worktrees` row with swatch `.storage-seg-removed-worktrees`, limit text (`Keep ${holdDays} days` when `automaticCleanupMode` is `"on"` or `"dry-run"`, or `Automatic cleanup off` when `"off"` or `"disabled"`), next purge / dry-run due count, and **Open** button (`onNavigate("worktrees", "worktrees/automatic-cleanup")`).
  - Render `workflow-repositories` in `Workflow evidence and output`'s roots caption.
  - Render an accessible expandable disclosure (`Show largest entries` / `Hide largest entries`, using standard semantic `<button aria-expanded>` and no `data-testid`) beneath the `Everything else` row listing up to the top 10 entries (name, size, share).
  - Add API client helpers for `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=` and `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`.
  - Render the ignored-evidence summary, paginated due listing (`Showing N of M`, with **Show more** loading 50 at a time until all 52+ copies are shown, mirroring `held`), and when `legacyPendingApproval` is true, an explicit **Approve legacy drain** button submitting `listingFingerprint` (refreshing the list with an inline notice on `409` stale fingerprint without deleting anything) in both `AutomaticCleanupSettings.tsx` and `worktrees/CleanupTab.tsx`.
- Unit tests (`test/storage-ledger.test.ts`, `test/storage-usage.test.ts`, `test/storage-health.test.ts`, `test/storage-settings-panel.test.ts`).
- Playwright E2E specs (`e2e/specs/storage.spec.ts` and `e2e/specs/automatic-worktree-cleanup.spec.ts`) covering live flag toggle (including second-window sync per `docs/feature-flags.md`), Storage Overview categories + `Everything else` disclosure, and Automatic cleanup paginated dry-run listing (>50 items) + legacy-drain approval + drain.
- Documentation updates (`docs/storage.md`, `docs/worktrees-and-checks.md`, `docs/feature-flags.md`).
- **"What's new" card check (per `AGENTS.md`):** Because Phase 4 is the final implementation phase of a planned user-facing feature, ask the operator once (through `request_input`): *"Should this feature get a 'what's new' card?"* and add one entry to `src/server/whats-new-registry.ts` only if they say yes.

### Non-goals
- Do **not** promote `worktree-evidence-cleanup` to `default-on` or retire it in this PR (separate post-rollout PRs per `docs/feature-flags.md`).
- Do **not** add `data-testid` or `getByTestId` anywhere (Oxlint `repository/no-test-ids`).
- Do **not** spend model tokens in Playwright specs (use faked fixtures only).

---

## 4. Repository findings and inherited contracts

- **Inherited from Phases 2 & 3:**
  - `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup"` (`src/shared/feature-flag-registry.ts`).
  - `IGNORED_EVIDENCE_PAGE_SIZE`, `IgnoredEvidencePage`, `AutomaticCleanupView.ignoredEvidence` (`src/shared/worktree-automatic-cleanup.ts`), `WorktreeSweep.ignoredEvidenceSummary()`, `GET /api/worktrees/automatic-cleanup/ignored-evidence`, and `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`.
- **Storage & Worktrees codebase findings:**
  - `STORAGE_CATEGORIES` in `src/shared/storage-health.ts:24-89` is used by `storage-ledger.ts`, `storage-usage.ts`, and `StorageSettingsPanel.tsx`.
  - `storage_units` in SQLite stores raw keys (`worktree-ignored-evidence`, `worktree-holding`, `workflow-repositories` are already depth-1 keys in `src/server/storage-unit-key.ts`), so `StorageLedger.fold()` can map them to either 8 or 9 categories live with zero DB migration.
  - `StorageLedgerStore.readRetainedWalk()` (`src/server/storage-ledger-store.ts:70`) strictly parses `categories: z.array(StorageCategoryUsageSchema)` where `id: z.enum(STORAGE_CATEGORY_IDS)`.
  - `src/web/styles.css:7837-7847` defines `.storage-seg-<id>` swatch and meter bar colors.
  - Both `src/web/components/AutomaticCleanupSettings.tsx` and `src/web/components/worktrees/CleanupTab.tsx` already implement `Showing X of Y` + **Show more** pagination for `worktree-holding`.

---

## 5. Implementation steps (in execution order)

1. **Extend `src/shared/storage-health.ts`:**
   - Export `storageCategoriesFor(expanded: boolean)` (pure function taking the resolved flag boolean, per `docs/feature-flags.md`):
     - When `expanded === false`: returns the exact original 8 categories (`pools`, `backups`, `updates`, `database`, `evidence` without `workflow-repositories`, `worktrees`, `archives`, `other`).
     - When `expanded === true`: returns the 9 categories, inserting `{ id: "removed-worktrees", label: "Removed worktrees", roots: ["worktree-ignored-evidence", "worktree-holding"], description: "Ignored files and restorable checkouts held after worktree removal", policy: "Automatic cleanup hold", cleanup: null }` and adding `"workflow-repositories"` to `evidence.roots`.
   - Include `"removed-worktrees"` in `STORAGE_CATEGORY_IDS` (and export `LEGACY_STORAGE_CATEGORY_IDS` for retained-walk serialization compatibility).
   - Add `STORAGE_OTHER_ENTRIES_LIMIT = 10`, `StorageOtherEntrySchema = z.object({ key: z.string(), bytes: byteCount })`, and optional `otherEntries: z.array(StorageOtherEntrySchema).max(STORAGE_OTHER_ENTRIES_LIMIT).optional()` to `StorageUsageSchema`.
   - Add optional `removedWorktrees` summary schema (`{ holdDays: number; nextPurgeAt: number | null; heldCount: number; evidenceCount: number; automaticCleanupMode: AutomaticCleanupMode | "disabled" }`) on `StorageHealthSchema`.

2. **Update daemon storage folding and compatibility (`storage-ledger.ts`, `storage-usage.ts`, `storage-ledger-store.ts`, `retained-storage-walk.ts`, `storage-health.ts`, `index.ts`):**
   - `categoryOf(key, expanded = false)` and `StorageLedger.fold(measuredAt, durationMs, partial, { expanded })`:
     - Uses `storageCategoriesFor(expanded)` to sum categories.
     - When `expanded` is true, aggregates units whose category is `"other"` by top-level key (ignoring the empty `""` state-dir inode key when 0 bytes, or labeling it clearly if non-zero), sorts descending by `bytes` then alphabetically by `key`, and attaches the top 10 as `otherEntries`.
   - `measuredSizes(listing, rootFileBytes, { expanded })` in `storage-usage.ts`: performs the identical categorization and top-10 `otherEntries` extraction for walk-only mode with zero extra disk I/O.
   - `StorageUsageMonitor`:
     - Accepts `expandedCategories?: () => boolean` (wired in `src/server/index.ts` to `() => featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID)`).
     - Adds `setExpandedCategories(enabled: boolean)` called from `onFeatureFlagsChanged` in `src/server/index.ts` to immediately refold the active view and trigger `onChange()` -> `storageHealth.recompute()`.
   - `storage-ledger-store.ts` & `retained-storage-walk.ts`:
     - `saveRetainedWalk`: while `worktree-evidence-cleanup` is a `preview` flag, normalize persisted `categories` to the 8 legacy category IDs (folding `removed-worktrees` into `other` and `workflow-repositories` into `other` in the persisted JSON while retaining exact unit bytes in `retainedUnitBytes`), so rolling back to an older daemon never fails `savedMeasurement.parse()`.
     - `readRetainedWalk` / `RetainedStorageWalk`: when `expanded` is true, re-derive the 9-category view and `otherEntries` from `retainedUnitBytes` in memory (gracefully defaulting missing categories to 0 for older snapshots without `retainedUnitBytes`).
   - `StorageHealthService`: wire optional `removedWorktrees` provider from `WorktreeSweep` + `WorktreeHolding` when `worktree-evidence-cleanup` is ON, populating `{ holdDays, nextPurgeAt, heldCount, evidenceCount, automaticCleanupMode }` (where `automaticCleanupMode` is `"disabled"` if `automatic-worktree-cleanup` is OFF, or the live `"on" | "dry-run" | "off"` mode when ON).

3. **Update Settings > Storage UI (`src/web/components/StorageSettingsPanel.tsx` and `src/web/styles.css`):**
   - Read `const expandedStorage = useFeatureFlag(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID);` and render `storageCategoriesFor(expandedStorage)`.
   - Add `.storage-seg-removed-worktrees` color token in `src/web/styles.css` (distinct from existing 8 category colors, accessible in light and dark themes).
   - For the `removed-worktrees` row:
     - Limit column: `Keep ${holdDays} days` when `automaticCleanupMode` is `"on"` or `"dry-run"`, or `Automatic cleanup off` when `automaticCleanupMode` is `"off"` or `"disabled"`.
     - Reclaimable column: show held + evidence count and next purge time (`untilTime(nextPurgeAt, now)`, dry-run due count when `automaticCleanupMode === "dry-run"`, or `None scheduled`).
     - Open button: `Open` (`aria-label="Open Removed worktrees"`), calling `onNavigate("worktrees", "worktrees/automatic-cleanup")`.
   - For the `other` (`Everything else`) row when `expandedStorage` is ON and `usage.otherEntries?.length`:
     - Add an inline toggle button (`Show largest entries` / `Hide largest entries`, `aria-expanded={showOtherEntries}`).
     - When expanded, render a compact breakdown row/list directly beneath `Everything else` listing each entry (`key`, `formatBytes(bytes)`, share `%` of `usage.totalBytes`), up to 10 entries, largest first.

4. **Update Settings > Worktrees > Automatic cleanup UI (`src/web/lib/api.ts`, `src/web/components/AutomaticCleanupSettings.tsx`, and `src/web/components/worktrees/CleanupTab.tsx`):**
   - Add `fetchIgnoredEvidencePage(offset, limit)` and `acknowledgeLegacyEvidenceDrain(listingFingerprint)` in `src/web/lib/api.ts`.
   - When `view.ignoredEvidence` is present (both `automatic-worktree-cleanup` and `worktree-evidence-cleanup` ON):
     - Show total ignored-evidence copies and size, protected count (copies guarded by restorable held worktrees), and next purge time.
     - When `view.ignoredEvidence.dueCount > 0`, render the due list starting with `view.ignoredEvidence.dueEntries` (first 50) plus `Showing N of M` and a **Show more** button calling `fetchIgnoredEvidencePage(items.length)` so every single copy (all 52+ legacy copies) is inspectable before approval.
     - When `view.ignoredEvidence.legacyPendingApproval && view.ignoredEvidence.listingFingerprint`: render an explicit **Approve legacy drain** control (clearly stating how many legacy copies and bytes will drain on the next `On` sweep, and that copies whose worktrees remain in `worktree-holding` stay protected) calling `acknowledgeLegacyEvidenceDrain(listingFingerprint)`. On `409`, refresh the listing and show an inline message explaining that the list changed and must be reviewed again.

5. **Update documentation (`docs/storage.md`, `docs/worktrees-and-checks.md`, `docs/feature-flags.md`):**
   - Update the category table and Overview prose in `docs/storage.md` (including `Removed worktrees`, `workflow-repositories` under `Workflow evidence and output`, and the `Everything else` top-10 disclosure, gated by `worktree-evidence-cleanup`).
   - Update `docs/worktrees-and-checks.md` for the paginated Automatic cleanup dry-run listing and legacy-drain approval flow.
   - Confirm `docs/feature-flags.md` accurately describes both cleanup and Storage Overview effects of toggling `worktree-evidence-cleanup`.

6. **Ask the operator about a "What's new" card (per `AGENTS.md`):**
   - Ask once via `request_input`: *"Should this feature get a 'what's new' card?"*
   - Only if they answer yes, add one entry to `src/server/whats-new-registry.ts` with a new id, shipping version, flag `worktree-evidence-cleanup`, title, and 1-2 sentence body.

---

## 6. Data, API, and compatibility details

- **Wire format:** All new fields (`otherEntries`, `removedWorktrees`) are optional on `StorageUsageSchema` / `StorageHealthSchema`. With `worktree-evidence-cleanup` OFF, the payload matches the legacy 8-category contract byte for byte.
- **Ledger & rollback safety:** `storage_units` requires no migration; `storage_retained_walk` serializes legacy-safe category IDs during preview and folds dynamically in memory from `retainedUnitBytes`.
- **Browser compatibility:** Unrefreshed older tabs are unaffected while the flag is OFF; refreshing loads the updated category list and CSS swatch.

---

## 7. Tests and verification

1. **Unit & static rendering tests:**
   - `test/storage-ledger.test.ts`: folding with `expanded: false` (8 categories, no `otherEntries`) vs `expanded: true` (`removed-worktrees` combines `worktree-ignored-evidence` + `worktree-holding`, `workflow-repositories` under `evidence`, `otherEntries` capped at 10 sorted largest-first).
   - `test/storage-usage.test.ts`: live toggling `worktree-evidence-cleanup` refolds without a new disk walk; upgrade from legacy 8-category `storage_retained_walk`; rollback check asserting serialized `storage_retained_walk.categories` parses cleanly under `LEGACY_STORAGE_CATEGORY_IDS`.
   - `test/storage-health.test.ts`: verify `removedWorktrees` emits `{ holdDays, nextPurgeAt, heldCount, evidenceCount, automaticCleanupMode }` across `"on"`, `"dry-run"`, `"off"`, and `"disabled"`.
   - `test/storage-settings-panel.test.ts`: static markup checks (`renderToStaticMarkup`) for flag OFF vs ON, `Removed worktrees` row (`Keep ${holdDays} days` for `"on"`/`"dry-run"` and `Automatic cleanup off` for `"off"`/`"disabled"`), and `Everything else` disclosure.
2. **Playwright E2E tests (`e2e/specs/storage.spec.ts` and `e2e/specs/automatic-worktree-cleanup.spec.ts`):**
   - Live toggle of `worktree-evidence-cleanup` in **Settings > Feature flags** updates **Settings > Storage** in place and syncs to a second open window without reloading (per `docs/feature-flags.md`).
   - With flag ON: `Removed worktrees` row shows combined size, `Keep ${holdDays} days`, next purge, and **Open** navigates to Settings > Worktrees > Automatic cleanup; `Workflow evidence and output` includes `workflow-repositories`; clicking **Show largest entries** under `Everything else` reveals the top 10 entries in descending size order and collapses cleanly.
   - In **Settings > Worktrees > Automatic cleanup** (seeded with **52** overdue legacy `worktree-ignored-evidence` copies plus a restorable `worktree-holding` companion, with `mode === "on"` and both flags ON): verify **zero** legacy copies are deleted before approval, **Show more** loads items 51-52 so all 52 are visible, clicking **Approve legacy drain** and running the sweep drains eligible copies while keeping the companion `worktree-holding` copy protected.
   - Select strictly by accessible role/label/text (zero `data-testid` / `getByTestId`); use faked fixtures only (zero model tokens).

**Verification commands:**
```sh
node --test --import ./test/setup-state.mjs --import tsx \
  test/storage-ledger.test.ts \
  test/storage-usage.test.ts \
  test/storage-health.test.ts \
  test/storage-settings-panel.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
npm run build
npx playwright test e2e/specs/storage.spec.ts e2e/specs/automatic-worktree-cleanup.spec.ts
```

---

## 8. Merge and exit criteria

- All unit tests, `typecheck`, `lint`, `konsistent`, `check-doc-links`, `build`, and focused Playwright E2E specs pass.
- Runtime visual verification confirms both light and dark rendering of the `Removed worktrees` swatch, `Everything else` expandable disclosure, and paginated Automatic cleanup dry-run + legacy-drain approval UI.
- "What's new" card question asked once and honored.
- No unrelated edits; no files in `~/.mission-control` modified.

---

## 9. Downstream handoff

After Phase 4 merges and the operator reviews the complete paginated dry-run listing and approves legacy drain on live state:
- Follow-up PR 1 (per `docs/feature-flags.md`): promote `worktree-evidence-cleanup` from `preview` to `default-on`.
- Follow-up PR 2: retire `worktree-evidence-cleanup` into `RETIRED_FEATURE_FLAG_IDS` and delete off-state branches.
- Backlog task **Plan: one automatic worktree lifecycle so worktrees and pools never sprawl** can treat disposable ignored-file filtering, `worktree-ignored-evidence` expiry/drain, reboot-safe snapshot cleanup, and Storage visibility as settled.

---

## 10. Cross-phase audit record

- **Reconciliation from Plan Validation repair (revision 5):** Unified `removedWorktrees` on `StorageHealthSchema` to `{ holdDays, nextPurgeAt, heldCount, evidenceCount, automaticCleanupMode: AutomaticCleanupMode | "disabled" }` across Scope, steps 1-3, and tests, and aligned the Removed worktrees limit-column copy to `Keep ${holdDays} days` (matching `plan.md` Section 4.4).
- **Reconciliation from completion review (added after revision 1; approved on re-approval):** Consumes Phase 3's paginated `GET /api/worktrees/automatic-cleanup/ignored-evidence` (**Show more** across all 52+ entries) and explicit `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence` (`409` stale-list handling) in both `AutomaticCleanupSettings.tsx` and `worktrees/CleanupTab.tsx`, with Playwright E2E verifying 52-copy pagination and zero pre-approval legacy deletion in `On` mode.
- **Whole-set audit:** All 6 Grill Round 1 decisions, the post-revision-1 legacy-drain approval gate and pagination additions, all required test scenarios, feature-flag rules, doc-link checks, and Claude Opus 5.5+ UI assignment are owned by exactly one phase with clean merge boundaries.
