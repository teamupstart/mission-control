# Phase 2: Preview flag and filter disposable ignored-file inflow

**Plan index:** [phased-plan.md](phased-plan.md)  
**Root plan:** [plan.md](plan.md)  
**Repository:** `mission-control`  
**Direct prerequisites:** Planning PR merge only (runs concurrently with Phase 1)

---

## 1. Outcome and value

Stops the ~10 GiB/day inflow into `MISSION_HOME/worktree-ignored-evidence`: when the new `worktree-evidence-cleanup` preview feature flag is ON, disposable Git worktree removal deletes recognised regenerable ignored entries (`node_modules`, `dist`, `.build`, `test-results`, `.evidence`, `.pipeline`, `.tmp*`) in place using symlink-safe and mount-safe guards, and moves only unrecognised ignored entries into `worktree-ignored-evidence` beside an atomic `.manifest.json`. When the flag is OFF, legacy behavior is preserved verbatim.

---

## 2. Entry criteria and direct dependencies

- **Direct dependencies:** None beyond the planning PR merging this document to the default branch.
- **Concurrency:** Completely disjoint from Phase 1; runs concurrently with Phase 1.
- **Unlocks:** Phase 3 (sweep expiry and legacy backlog drain).

---

## 3. Scope and explicit non-goals

### In scope
- Register the shared `preview` feature flag `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup"` in `src/shared/feature-flag-registry.ts`.
- Extend `REGENERABLE_IGNORED_DIRECTORIES` in `src/server/worktrees/orphaned-task-checkout.ts` with `".build"` and export one shared helper `isRegenerableIgnoredPath(relativePath: string): boolean` reused by `orphaned-task-checkout.ts`, `leftovers.ts`, and `disposable-ignored.ts`.
- Update `preserveDisposableIgnored` (`src/server/worktrees/disposable-ignored.ts`) and its caller in `src/server/tasks.ts` so when `worktree-evidence-cleanup` is ON:
  - Recognised regenerable entries are deleted in place safely (symlinks unlinked without following; directories checked for same device, no mounted volume via `mountWithin`, and no nested `.git`, then removed via `removeTree`; regular files unlinked).
  - Unrecognised ignored entries are moved to `worktree-ignored-evidence/<checkout-name>/<timestamp>-<uuid>/` with an atomic `.manifest.json` (`{ version: 1, createdAt, checkoutName, originalCheckoutPath, state: "held" }`, mode `0o600`).
  - If all ignored entries were recognised regenerable (zero unrecognised entries), no empty batch directory is created in `worktree-ignored-evidence`.
- Focused tests in `test/disposable-ignored.test.ts` and `test/task-worktree-return.test.ts`.
- Update `docs/feature-flags.md` and `docs/worktrees-and-checks.md`.

### Non-goals
- Do **not** add sweep expiry or legacy backlog drain yet (owned by Phase 3).
- Do **not** modify Settings > Storage or any React components (owned by Phase 4).
- Do **not** modify `src/server/workflows/repository-artifact/` (owned by Phase 1).

---

## 4. Repository findings and inherited contracts

- `src/server/worktrees/orphaned-task-checkout.ts:41-45` already defines:
  ```ts
  export const REGENERABLE_IGNORED_DIRECTORIES: readonly string[] = [
    "node_modules", "dist", "test-results", ".evidence", ".pipeline",
  ];
  export const REGENERABLE_IGNORED_PREFIX = ".tmp";
  ```
  and `src/server/worktrees/leftovers.ts:228` imports both and defines `regenerableName(name)`.
- `src/server/worktrees/lease-output.ts` already exports `mountWithin(root, mountPoints?)`, which checks `/sbin/mount` on macOS (with `/System/Volumes/Data` aliases) and `/proc/self/mountinfo` on Linux.
- `src/server/util/remove-tree.ts` exports `removeTree(path)` using `/bin/rm -rf` (required by Oxlint `repository/tree-removal` in `src/server/worktrees/`, avoiding Electron `.asar` hangs on `node_modules/electron`).
- `src/server/tasks.ts:8959-8972` invokes `preserveDisposableIgnored(path, inventory.roots, blocker)` inside the `disposableIgnored` teardown extension; `inventory.roots` comes from `worktreeReturnBlocker` (`git status --porcelain=v2 --ignored=matching`).

---

## 5. Implementation steps (in execution order)

1. **Declare the shared preview flag (`src/shared/feature-flag-registry.ts`):**
   - Export `export const WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup" as const;`.
   - Add its entry to `FEATURE_FLAGS` with `stage: "preview"`, `sessionSetting: "Only the operator can enable automatic cleanup of removed worktree ignored files and storage breakdowns."` (matching existing destructive/cleanup flags), clear label/description, and search keywords (`["storage", "everything else", "worktree", "ignored", "evidence", "cleanup", "node_modules"]`).
   - Verify any registry-count or settings-onboarding tests that enumerate `FEATURE_FLAGS` pass.

2. **Unify the regenerable path matcher (`src/server/worktrees/orphaned-task-checkout.ts` and `src/server/worktrees/leftovers.ts`):**
   - Add `".build"` to `REGENERABLE_IGNORED_DIRECTORIES` -> `["node_modules", "dist", ".build", "test-results", ".evidence", ".pipeline"]`.
   - Export `isRegenerableIgnoredSegment(name: string): boolean` and `isRegenerableIgnoredPath(relativePath: string): boolean` (splits on `/`, returns true if any segment satisfies `isRegenerableIgnoredSegment`, handling both top-level `node_modules` and nested `native/voice-listener/.build` or `packages/a/node_modules`).
   - Reuse `isRegenerableIgnoredSegment` / `isRegenerableIgnoredPath` in `orphaned-task-checkout.ts` and `leftovers.ts` so there is one single source of truth.

3. **Define the `.manifest.json` schema and update `preserveDisposableIgnored` (`src/server/worktrees/disposable-ignored.ts`):**
   - Export `IGNORED_EVIDENCE_MANIFEST = ".manifest.json"` and `IgnoredEvidenceManifestSchema`:
     ```ts
     export const IgnoredEvidenceManifestSchema = z.object({
       version: z.literal(1),
       createdAt: z.number().int().nonnegative(),
       checkoutName: z.string().min(1),
       originalCheckoutPath: z.string().min(1),
       state: z.enum(["held", "purging"]),
     }).strict();
     ```
     *(Including `"purging"` in the schema now avoids any Phase 3 schema change.)*
   - Export an atomic `writeEvidenceManifest(batchDir, manifest)` helper (write `.manifest.json.<uuid>` with mode `0o600`, rename over `.manifest.json`) for Phase 3 to reuse.
   - Extend `preserveDisposableIgnored` with an optional options/deps parameter (`{ filterRegenerable?: boolean; now?: () => number; mountPoints?: () => Promise<string[]>; remove?: (path: string) => Promise<void> }`, defaulting `filterRegenerable` to `featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID)`, `remove` to `removeTree`, `mountPoints` to `systemMountPoints`):
     - Validate `checkout` realpath & directory status and `entries` path safety (no `\uFFFD`, no `.` / `..` / `.git` segment) exactly as today.
     - If `!filterRegenerable`: run unchanged legacy move-all path.
     - If `filterRegenerable`:
       - Read `checkoutStat = await lstat(path)`.
       - Partition `entries` into `recognised` (`isRegenerableIgnoredPath(entry)`) and `unrecognised`.
       - For each `entry` in `recognised`:
         - Check `blocker()` before acting; if held, return it immediately.
         - Verify `realpath(dirname(source)) === dirname(source)`.
         - Call `info = await lstat(source)` (ignore `ENOENT`).
         - If `info.isSymbolicLink()`: call `await unlink(source)` ONLY (never follow or delete target!).
         - Else if `info.isDirectory()`:
           - Verify `info.dev === checkoutStat.dev` (otherwise refuse: another volume mounted).
           - Verify `(await mountWithin(source, mountPoints)) === null` (otherwise refuse: mounted volume beneath target).
           - Run a bounded non-following scan for any nested `.git` entry inside `source` (using `opendir` without following symlinks, bounded walk limit); if a nested `.git` is found or the scan is inconclusive, **do not delete** - move `entry` into `unrecognised` (or refuse) so a nested Git repository is never silently destroyed.
           - Delete in place with `await remove(source)` (`removeTree`).
         - Else (regular file/FIFO/etc.): call `await unlink(source)`.
       - If `unrecognised.length === 0`: return `null` without creating any folder under `worktree-ignored-evidence`.
       - Otherwise create `worktree-ignored-evidence/<basename(path)>/<now>-<uuid>/`, write `.manifest.json` (`state: "held"`, `createdAt: now`, `checkoutName: basename(path)`, `originalCheckoutPath: path`), and rename each unrecognised entry into the batch folder, rechecking `blocker()` before each rename.

4. **Check `src/server/tasks.ts` caller:**
   - Ensure `preserveDisposableIgnored` in `src/server/tasks.ts:8965` works seamlessly with the live `featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID)` default and `worktreeCleanupReportOnly()` blocker.

5. **Update documentation:**
   - `docs/feature-flags.md`: document `worktree-evidence-cleanup` (`preview` stage) and what turning it off restores.
   - `docs/worktrees-and-checks.md` (`#ignored-files-in-disposable-git-checkouts`): document the preview flag's in-place deletion of recognised regenerable entries and `.manifest.json` preservation for unrecognised entries.

---

## 6. Data, API, and compatibility details

- **Feature flag:** `worktree-evidence-cleanup` starts at `stage: "preview"` (off by default unless opted in or `enableAll` is on). No DB migration (`featureFlags` is stored in `app_config`).
- **On-disk layout:** Unrecognised batches keep the exact existing path pattern `worktree-ignored-evidence/<checkout-name>/<epochMs>-<uuid>/` and add a single `.manifest.json` file beside the preserved entries. Existing legacy copies without `.manifest.json` remain untouched in Phase 2.
- **Lint rule:** Use `removeTree` from `src/server/util/remove-tree.ts` (never `fs.rm`) to satisfy `repository/tree-removal`.

---

## 7. Tests and verification

Add focused tests in `test/disposable-ignored.test.ts` and extend `test/task-worktree-return.test.ts`:

1. **Symlinked `node_modules`:** Create an external target directory with sentinel files, symlink `<checkout>/node_modules -> <external-target>`, run `preserveDisposableIgnored` with `filterRegenerable: true` -> assert symlink is removed, external target and its files are untouched, and no batch folder is created in `worktree-ignored-evidence`.
2. **Nested regenerable entries:** Checkout with `node_modules`, `dist`, `native/voice-listener/.build`, `.tmp-voice`, `.evidence`, `.pipeline`, `test-results` -> all deleted in place; no empty evidence directory created.
3. **Unrecognised files preserved with manifest:** Checkout with `node_modules` AND unrecognised ignored files (`notes/scratch.md`, `docs/mockups/draft.html`, `.env.local`) -> `node_modules` deleted in place; unrecognised files moved into `worktree-ignored-evidence/<checkout>/<timestamp>-<uuid>/` with valid `.manifest.json` (`version: 1`, `state: "held"`, `checkoutName`, `originalCheckoutPath`, `createdAt`).
4. **Nested `.git` guard:** Ignored `dist/subrepo/.git` is NOT deleted in place (preserved or refused safely).
5. **Mounted volume guard:** Injected `mountPoints` returning a mount inside `node_modules` refuses before deletion and leaves files intact.
6. **Flag OFF & `report-only` / `blocker`:** With `worktree-evidence-cleanup` OFF, `node_modules` is moved to evidence (legacy behavior, no `.manifest.json`); with `blocker()` returning a reason, deletion stops cleanly.
7. **Orphan/leftover parity:** Verify `.build` is also recognised as regenerable in `test/task-worktree-orphan-reclaim.test.ts` / `test/worktree-leftovers.test.ts`.

**Verification commands:**
```sh
node --test --import ./test/setup-state.mjs --import tsx \
  test/disposable-ignored.test.ts \
  test/task-worktree-return.test.ts \
  test/task-worktree-orphan-reclaim.test.ts \
  test/worktree-leftovers.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
```

---

## 8. Merge and exit criteria

- All focused tests above pass, including symlinked `node_modules`, unrecognised files, nested `.build`, nested `.git`, mounted volume, and flag OFF/ON tests.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `node scripts/check-doc-links.mjs` pass.
- No UI or Storage ledger files modified.

---

## 9. Downstream handoff

Phase 3 and Phase 4 rely on these stable Phase 2 exports (do not rename or break):
- `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup"` in `src/shared/feature-flag-registry.ts`.
- `IGNORED_EVIDENCE_MANIFEST`, `IgnoredEvidenceManifestSchema` (including `state: "held" | "purging"`), and `writeEvidenceManifest` in `src/server/worktrees/disposable-ignored.ts`.
- `REGENERABLE_IGNORED_DIRECTORIES` (containing `".build"`) and `isRegenerableIgnoredPath` in `src/server/worktrees/orphaned-task-checkout.ts`.

---

## 10. Cross-phase audit record

- **Reconciliation with Phase 3:** Included `"purging"` in `IgnoredEvidenceManifestSchema.state` and exported `writeEvidenceManifest` in Phase 2 so Phase 3 can journal crash-safe purges without altering Phase 2's manifest schema.
- **Audited against `plan.md` & `phased-plan.md`:** Covers Decisions 1 and 4 (preview flag declaration + inflow filtering). Zero file overlap with Phase 1 confirmed.
