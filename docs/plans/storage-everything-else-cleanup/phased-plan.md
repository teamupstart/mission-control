# Phased Implementation Plan: Automated cleanup of Settings > Storage "Everything else"

**Source plan:** [plan.md](plan.md) (root plan, `storage-everything-else-cleanup`, revision 5)  
**Repository:** `mission-control` (all four phases target this single repository)

---

## 1. Incorporated human decisions

All six design decisions from Grill Round 1 and the root plan review approval are fixed requirements across these phases:

1. **Recognised regenerable entries at disposable worktree removal:** Reuse `REGENERABLE_IGNORED_DIRECTORIES` (`node_modules`, `dist`, `test-results`, `.evidence`, `.pipeline`) + `REGENERABLE_IGNORED_PREFIX` (`.tmp`) **plus `.build`**. Everything else stays preserved in `worktree-ignored-evidence`.
2. **Legacy backlog drain (52 existing copies):** Expire entire legacy copies by existing folder timestamp (`<epochMs>-<uuid>`, fallback `mtime`) + `holdDays`, skipping any copy whose worktree is still restorable in `worktree-holding`, with a dry-run listing first.
3. **Expiry gate when Automatic worktree cleanup is Off / Dry run / flag disabled:** Match `worktree-holding` exactly (purge only when `automatic-worktree-cleanup` is ON, `worktree-evidence-cleanup` is ON, and `mode === "on"`; `dry-run` reports without deleting; `off` or either flag off skips purges).
4. **Feature flag rollout:** Snapshot reboot fix ships **unconditionally** (bugfix); **one shared `preview` flag** (`worktree-evidence-cleanup`) gates both ignored-evidence cleanup and the Storage Overview category/breakdown changes.
5. **macOS reboot `st_dev` fix scope:** Fix all TypeScript-layer persisted device checks in `src/server/workflows/repository-artifact/` using live same-volume verification (`dir.dev === parent.dev`) + persistent `st_ino` + verified `manifest.json` SHA-256 digest when `st_dev` changed (leaving `native/state-lock/` C++ unchanged).
6. **Settings > Storage "Everything else" UI:** Expandable disclosure under the `Everything else` row listing up to the top 10 entries (name, allocated size, share).
7. **Follow-up approval:** Operator approved revision 1 and selected **Create phased implementation plan** (review `7d239dcc-41b4-4dd1-bc74-6cc12f23c005`), and re-approved the phased bundle with the post-revision-1 additions below (review `aacf0a9c-466e-43ac-9713-67d93dfcd1e1`). Revision 5 reconciles the Phase 4 `removedWorktrees` schema and limit-column copy from Plan Validation review.

### Post-revision-1 safety additions (not part of Grill Round 1; approved on re-approval)

The following additions were introduced after revision 1 during completion-review repair (not selected in Grill Round 1) and approved on re-approval:

- **Persisted legacy-drain acknowledgement gate:** `SweepStateSchema.legacyEvidenceDrain`, `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence` (`409` on fingerprint drift), and the **Approve legacy drain** control in Phase 4 (`AutomaticCleanupSettings.tsx` and `worktrees/CleanupTab.tsx`), so legacy copies stay report-only in Phase 3 even when both flags are ON and `mode === "on"` until reviewed and confirmed in Phase 4.
- **Paginated dry-run listing:** `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=` (`IGNORED_EVIDENCE_PAGE_SIZE = 50`) and **Show more** in Phase 4 so all 52+ legacy copies are reachable instead of capped at 50.
- **Updated Phase 3 and Phase 4 backlog task intents** reflecting these added contracts.

---

## 2. Investigated repository findings and reconciliations

Inspection of the repository verified every touchpoint and surfaced five concrete details incorporated into the phase contracts:

1. **Single shared regenerable matcher:** `REGENERABLE_IGNORED_DIRECTORIES` and `REGENERABLE_IGNORED_PREFIX` live in `src/server/worktrees/orphaned-task-checkout.ts` and are already imported by `src/server/worktrees/leftovers.ts`. Adding `".build"` and exporting `isRegenerableIgnoredPath(relativePath)` there gives `orphaned-task-checkout.ts`, `leftovers.ts`, and `disposable-ignored.ts` one source of truth.
2. **Two Worktrees settings panels exist:** Both `src/web/components/AutomaticCleanupSettings.tsx` (classic layout) and `src/web/components/worktrees/CleanupTab.tsx` (when `worktrees-split-view` is ON) render `AutomaticCleanupView` and already paginate `worktree-holding` 50 items at a time via `GET /api/worktrees/automatic-cleanup/held?offset=` with **Show more**. Phase 3 and Phase 4 mirror that exact pagination pattern for `ignoredEvidence` so all 52+ legacy copies are reachable without truncation.
3. **Upgrade safety between Phase 2, Phase 3, and Phase 4:** Because `worktree-evidence-cleanup` is shared across Phases 2-4 and `automaticCleanup.mode` defaults to `"on"`, an operator who enables the flag after Phase 2 to stop inflow would otherwise lose ~50 overdue legacy copies on the first Phase 3 sweep before Phase 4's listing UI exists. Phase 3 therefore enforces a persisted dry-run-first acknowledgement gate (`legacyEvidenceDrain` in `SweepStateSchema` + `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence` bound to `listingFingerprint`) so legacy copies remain strictly report-only until explicitly confirmed from the complete paginated listing.
4. **Rollback-safe `storage_retained_walk`:** `StorageLedgerStore.readRetainedWalk()` (`src/server/storage-ledger-store.ts:70`) validates `categories` against `z.enum(STORAGE_CATEGORY_IDS)`. While `storage_units` stores raw unit keys (re-folded live by `StorageLedger.fold()`), `storage_retained_walk` would reject a new category ID on rollback to an older daemon binary unless serialized in the legacy 8-category shape during `preview` and re-folded from `retainedUnitBytes` in memory. Phase 4 enforces this invariant explicitly.
5. **Exact existing test files:** Repository-artifact tests live in `test/workflow-repository-artifact-cleanup.test.ts`, `test/workflow-repository-artifact-removal.test.ts`, and `test/workflow-repository-artifact.test.ts`. Worktree tests live in `test/task-worktree-return.test.ts`, `test/worktree-automatic-cleanup.test.ts`, and `test/worktree-holding.test.ts`. Storage tests live in `test/storage-ledger.test.ts`, `test/storage-usage.test.ts`, `test/storage-health.test.ts`, `test/storage-settings-panel.test.ts`, `e2e/specs/storage.spec.ts`, and `e2e/specs/automatic-worktree-cleanup.spec.ts`.

---

## 3. Sizing estimate and phase-count rationale

**Gross non-test production code estimate:** **~860 to 1,280 lines** across four independent risk boundaries:

- **Phase 1 (~180-260 lines):** `src/server/workflows/repository-artifact/{ownership,detached-directory,storage,service}.ts` + `docs/workflows.md`. Complex crash-safe filesystem/SQLite invariants, completely disjoint from worktrees and Storage, and ships unconditionally with no feature flag.
- **Phase 2 (~140-210 lines):** `src/shared/feature-flag-registry.ts`, `src/server/worktrees/{orphaned-task-checkout,leftovers,disposable-ignored}.ts`, `src/server/tasks.ts`, docs. Introduces the shared preview flag, shared regenerable matcher, symlink/mount/nested-`.git`-safe deletion in place, and `.manifest.json` creation.
- **Phase 3 (~240-360 lines):** `src/shared/worktree-automatic-cleanup.ts`, `src/server/worktrees/{disposable-ignored,automatic-cleanup,automatic-cleanup-daemon}.ts`, `src/server/routes.ts`, docs. Adds `IgnoredEvidenceStore`, legacy timestamp parsing, `worktree-holding` companion protection, crash-safe `purging` journal, enforced dry-run-first legacy approval gate (`POST .../acknowledge-legacy-evidence`), paginated listing route (`GET .../ignored-evidence`), and `WorktreeSweep` integration.
- **Phase 4 (~300-450 lines):** `src/shared/storage-health.ts`, `src/server/storage-*.ts`, `src/server/retained-storage-walk.ts`, `src/server/index.ts`, 3 React components + CSS, Playwright E2E specs, docs. All UI work is isolated here and assigned **Claude Opus 5.5 or higher** (`claude-opus-5-6`).

**Why four phases instead of fewer:**
- Separating **Phase 1** lets the unconditional reboot bugfix land and drain the 6.1 GiB of stuck snapshots immediately, in parallel with Phase 2, without coupling it to the preview feature flag or worktree code.
- Separating **Phase 2** (inflow filtering + manifest contract) from **Phase 3** (sweep expiry + enforced legacy dry-run gate + crash recovery + paginated API) keeps each destructive filesystem boundary small, independently reviewable, and independently testable.
- Separating **Phase 4** (all UI, Storage ledger folding, retained-walk rollback safety, paginated dry-run + legacy-drain approval UI, and Playwright E2E) isolates every UI component into one dedicated Claude Opus 5.5+ phase that consumes finalized Phase 3 contracts.

---

## 4. Phase table and dependency graph

| Phase | File | Direct prerequisites | Can run concurrently with | Model | Est. prod lines |
|---|---|---|---|---|---|
| **Phase 1** | [phase-1-reboot-safe-workflow-snapshots.md](phase-1-reboot-safe-workflow-snapshots.md) | Planning PR merge only | Phase 2, Phase 3, Phase 4 | Default | ~180-260 |
| **Phase 2** | [phase-2-filter-disposable-ignored-inflow.md](phase-2-filter-disposable-ignored-inflow.md) | Planning PR merge only | Phase 1 | Default | ~140-210 |
| **Phase 3** | [phase-3-expire-and-drain-ignored-evidence.md](phase-3-expire-and-drain-ignored-evidence.md) | Phase 2 | Phase 1 | Default | ~240-360 |
| **Phase 4** | [phase-4-storage-visibility-and-dry-run-ui.md](phase-4-storage-visibility-and-dry-run-ui.md) | Phase 3 | Phase 1 | **Claude Opus 5.6** (`claude-opus-5-6`) | ~300-450 |

```mermaid
flowchart LR
  P0["Planning PR<br/>(docs/plans/storage-everything-else-cleanup/*.md)"]
  P1["Phase 1: Reboot-safe<br/>workflow snapshots<br/>(unconditional bugfix)"]
  P2["Phase 2: Preview flag &amp;<br/>filter disposable inflow"]
  P3["Phase 3: Expire, legacy gate &amp;<br/>paginated listing in WorktreeSweep"]
  P4["Phase 4: Storage visibility &amp;<br/>dry-run/approval UI (Claude Opus 5.6)"]

  P0 --> P1
  P0 --> P2
  P2 --> P3
  P3 --> P4
```

### Concurrency groups and merge order

- **Wave 1 (parallel after planning PR merges):** Phase 1 and Phase 2 touch completely disjoint files and run concurrently.
- **Wave 2:** Phase 3 starts as soon as Phase 2 merges (may overlap with Phase 1).
- **Wave 3:** Phase 4 starts as soon as Phase 3 merges (may overlap with Phase 1).
- **Suggested merge order:** Phase 1 can merge at any point (ideally first to immediately unblock the 35 stuck snapshots and retire the LaunchAgent); Phases 2 -> 3 -> 4 merge strictly in order.

---

## 5. Cross-phase contracts

| Contract | Owner phase | Consumers | Fixed shape / invariant |
|---|---|---|---|
| `WORKTREE_EVIDENCE_CLEANUP_FLAG_ID = "worktree-evidence-cleanup"` | Phase 2 | Phase 3, Phase 4 | `stage: "preview"`, exported from `src/shared/feature-flag-registry.ts`, live-toggleable via `featureEnabled` / `onFeatureFlagsChanged` / `useFeatureFlag`. |
| `REGENERABLE_IGNORED_DIRECTORIES` + `isRegenerableIgnoredPath(relativePath)` | Phase 2 | `orphaned-task-checkout.ts`, `leftovers.ts`, `disposable-ignored.ts` | Includes `node_modules`, `dist`, `.build`, `test-results`, `.evidence`, `.pipeline` and prefix `.tmp`. Segment-level match on Git-ignored roots only. |
| `.manifest.json` in `worktree-ignored-evidence/<checkout-name>/<batch>/` | Phase 2 | Phase 3 | `{ version: 1, createdAt: number, checkoutName: string, originalCheckoutPath: string, state: "held" \| "purging" }`, written atomically (temp + rename, mode `0o600`). |
| `AutomaticCleanupView.ignoredEvidence`, `GET /api/worktrees/automatic-cleanup/ignored-evidence?offset=&limit=`, `POST /api/worktrees/automatic-cleanup/acknowledge-legacy-evidence`, `WorktreeSweep.ignoredEvidenceSummary()` | Phase 3 | Phase 4 (Storage Overview + both Worktrees Automatic cleanup panels) | First page of 50 due entries (`IGNORED_EVIDENCE_PAGE_SIZE = 50`) plus exact `dueCount` / `legacyDueCount` / `legacyPendingApproval` / `listingFingerprint`, full pagination across all 52+ items, and fingerprint-checked legacy-drain acknowledgement (`409` on drift). Legacy copies never purge until acknowledged. |
| `StorageUsageSchema` optional extensions (`otherEntries`, `removedWorktrees`) + rollback-safe `storage_retained_walk` | Phase 4 | Dashboard & future flag promotion/retirement PRs | Original 8 categories when flag OFF; 9 categories (`removed-worktrees` + `workflow-repositories` under `evidence`) + top-10 `otherEntries` when flag ON; persisted `storage_retained_walk.categories` stays legacy-parseable during preview. |

---

## 6. Final verification strategy

1. **Per-phase verification:** Focused `node --test --import ./test/setup-state.mjs --import tsx ...`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `node scripts/check-doc-links.mjs` (when docs change).
2. **Phase 4 UI verification:** `npm run build`, focused Playwright E2E specs (`e2e/specs/storage.spec.ts`, `e2e/specs/automatic-worktree-cleanup.spec.ts`) with faked fixtures (zero model tokens, zero `data-testid`), and live visual inspection of Storage Overview, paginated Automatic cleanup dry-run listing (**Show more** past 50 items), and legacy-drain approval.
3. **Post-Phase-1 operator action:** Confirm `cleanup_pending | deletion_failed` drops to `0` in SQLite, then bootout and remove `local.mission-control.workflow-snapshot-cleanup`.
4. **Post-Phase-4 rollout:** Enable `worktree-evidence-cleanup` (safe even if already On after Phase 2), review all 52 legacy copies in Settings > Worktrees > Automatic cleanup, and click to approve legacy drain. Follow with the standard `default-on` and retirement PRs per `docs/feature-flags.md`.
