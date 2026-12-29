# Phase 1: Reboot-safe workflow snapshot cleanup

**Plan index:** [phased-plan.md](phased-plan.md)  
**Root plan:** [plan.md](plan.md)  
**Repository:** `mission-control`  
**Direct prerequisites:** Planning PR merge only (runs concurrently with Phase 2)

---

## 1. Outcome and value

Released workflow repository snapshots under `MISSION_HOME/workflow-repositories/digests/` survive macOS reboots that reassign APFS `st_dev` numbers, draining the 35 stuck `cleanup_pending` (`deletion_failed`, ~6.1 GiB) snapshots automatically without weakening protection against deleting a replaced folder or mounted volume. Ships unconditionally as a bugfix (no feature flag), allowing the operator to retire the hand-installed `local.mission-control.workflow-snapshot-cleanup` LaunchAgent once the backlog drains.

---

## 2. Entry criteria and direct dependencies

- **Direct dependencies:** None beyond the planning PR merging this document to the default branch.
- **Concurrency:** Completely disjoint from Phases 2, 3, and 4; may execute and merge in any order relative to them.

---

## 3. Scope and explicit non-goals

### In scope
- Fix all TypeScript-layer persisted `st_dev` comparisons in `src/server/workflows/repository-artifact/`:
  - `ownership.ts`
  - `detached-directory.ts`
  - `storage.ts`
  - `service.ts`
- Verify same-volume (`fstat(dir_fd).st_dev === fstat(parent_fd).st_dev`), persistent `st_ino`, and cryptographic/ownership provenance (`manifest.json` SHA-256 == `digest` for digest directories; live `owner.json` hard-link identity + `marker.nonce` for `pending/` and `leases/` tickets) whenever `st_dev` differs from the persisted value.
- Rebind persisted `device` / `published_device` in SQLite to the live boot's `st_dev` once provenance passes so downstream calls into `native/state-lock/` receive live device numbers.
- Add focused unit/integration tests for changed `st_dev` (both safe drain and foreign/replaced/cross-volume refusal).
- Document reboot-safe snapshot cleanup and LaunchAgent retirement guidance in `docs/workflows.md`.

### Non-goals
- Do **not** modify `native/state-lock/` C++ files (`state_lock.cc`, `cleanup_receipt.h`, `cleanup_payload.h`).
- Do **not** clean up or alter the 349 zero-byte `publication_missing` rows in `workflow_repository_artifacts`.
- Do **not** delete or modify anything in the operator's live `~/.mission-control` or unload their LaunchAgent from code.
- Do **not** touch worktree cleanup or Settings > Storage.

---

## 4. Repository findings and inherited contracts

- On macOS APFS, `st_dev` changes across reboots (`16777232` -> `16777229` on 2026-12-26) while `st_ino` is persistent.
- Every persisted `st_dev` comparison in `src/server/workflows/repository-artifact/`:
  1. `ownership.ts`:
     - `recordPublication` (lines ~265-272): compares `m.published_device` and `m.published_inode` against `published` and `prior.rollback`.
     - `adoptAbandonedPublication` (lines ~285-297): matches `device` and `inode` against `workflow_repository_manifest_objects.published_device` / `published_inode`.
     - `reserveRemoval` (line 341): `if (published?.published_inode != null && (device !== published.published_device || inode !== published.published_inode)) unavailable();` (direct cause of the 35 stuck snapshots).
     - `reserveCorruptPublication` (line 375): `m.published_device=? AND m.published_inode=?`.
     - `transferDisplacedCharge` (line 407): `WHERE digest=? AND device=? AND inode=?`.
  2. `detached-directory.ts`:
     - `identity(fd)` (`${stat.dev}:${stat.ino}`) used for `transit_guard` (`matchesInitialGuard`, `settleDetach`, `finishSlot`, `finalize`, `closeGuard`).
     - `DetachedDigestDirectory.matches(device, inode)` (line 60) called from `open`, `replaceWithReceipt`, `finishSlot`.
     - `removeFiles` (lines 285-315): `workflow_repository_removal_files.inventory_json` holds `RemovalFileIdentity` strings formatted as `<st_dev>:<st_ino>:<size>:<mtime>:<birthtime>` from `native/state-lock/state_lock.cc`.
  3. `storage.ts`:
     - `restoreAbandoned` (line 179): `if (staged && (String(staged.dev) !== rollback.device || String(staged.ino) !== rollback.inode)) return;`.
  4. `service.ts`:
     - `removalReceipt` (line 127), `matchesTicketDirectory` (line 171), `readRemovalTicket` (line 214), `marked` (line 462), `publicationEntry` (line 672), `recoverAbandonedPublication` (lines 839, 845, 852, 854, 860, 874), `recoverPromotion` (lines 932, 949), `removeDetachedDirectory` (line 1345), `handoffReaderLease` (line 1366), `drainReaderLease` (lines 1382, 1402).
- Note: **Live same-boot checks** (such as `inside.dev === linked.dev && inside.ino === linked.ino`, or `held.dev === identity.dev` within one syscall sequence) MUST stay strict because both stats come from the same running boot.

---

## 5. Implementation steps (in execution order)

1. **Add a shared directory-identity helper** in `src/server/workflows/repository-artifact/format.ts` (or a small internal helper module `identity.ts` inside `repository-artifact/`):
   - `sameVolumeInode(stat: { dev: bigint; ino: bigint }, parentDev: bigint, recorded: { device: string | null; inode: string | null }): { matched: boolean; deviceChanged: boolean }`:
     - Requires `stat.dev === parentDev` (same mounted volume as its live parent namespace directory) AND `recorded.inode !== null && String(stat.ino) === recorded.inode`.
     - Reports `deviceChanged: recorded.device !== null && String(stat.dev) !== recorded.device`.
   - `guardInodes(guardKey: string): string[] | null`: extracts the inode components from `<dev>:<ino>[/<dev>:<ino>...]` so `transit_guard` replay across a reboot can verify that all held guard/entries/parent descriptors share the live parent volume AND match every persisted inode.
   - `stripDeviceFromFileIdentity(identity: string): string`: strips the leading `<dev>:` prefix when comparing `RemovalFileIdentity` across a reboot only after SHA-256 content verification passes.

2. **Update `ownership.ts` (`RepositoryOwnership`):**
   - In `reserveRemoval(digest, identity, files, options?: { verifiedRebootRebind?: boolean })`:
     - When `published?.published_inode != null`:
       - Require `inode === published.published_inode`.
       - If `device !== published.published_device`: require `options?.verifiedRebootRebind === true` (caller has already proved `stat.dev === parent.dev` AND authenticated `manifest.json` SHA-256 == `digest` and all files via `inspectRemovalFiles`). When true, update `workflow_repository_manifest_objects.published_device` to the live `device` in the same SQLite transaction before inserting the removal ticket with the live `device`.
       - Otherwise throw `unavailable()` as before.
   - Add `rebindRemovalDevice(id: string, liveDevice: string, liveTransitGuard?: string | null)` and `replaceRemovalFiles(id: string, files: RemovalFile[], verified: boolean)` so `removeDetachedDirectory` / `retireRollbackPayload` can durably refresh a pre-reboot removal ticket once same-volume + inode + manifest/content proofs pass.
   - Update `recordPublication`, `adoptAbandonedPublication`, `reserveCorruptPublication`, and `transferDisplacedCharge` to match on `inode` (with same-volume check supplied by the caller and manifest proof when `device` differs) rather than rejecting a reboot-changed `published_device`.

3. **Update `detached-directory.ts` (`DetachedDigestDirectory`):**
   - Pass/read the live parent `fstatSync(parent, { bigint: true }).dev` when opening/verifying entries.
   - Add reboot-aware verification to `DetachedDigestDirectory.open`: allow `deviceChanged` ONLY when `this.stat.dev === parentDev` AND `String(this.stat.ino) === ticket.inode` AND `options?.allowDeviceRebind` is set (after provenance check).
   - Update `matchesInitialGuard`, `settleDetach`, and `finishSlot` so a `transit_guard` persisted before a reboot still matches when every directory in the guard tuple is on the live volume and matches its recorded inode, rebinding `transit_guard` to the live `dev` tuple in SQLite.
   - In `removeFiles`: if `inventory.files` has a `st_dev` prefix differing from `fstatSync(this.fd).dev`, force full SHA-256 content verification (`verifyFileContents` against `removalFileHashes`) and refresh `workflow_repository_removal_files` with live `RemovalFileIdentity` values before calling `stageRemovalFile` / `unlinkEntryAt`.

4. **Update `storage.ts` and `service.ts`:**
   - In `beginDigestRemoval`: already calls `inspectRemovalFiles(source, digest, stat)` (which verifies `manifest.json` SHA-256 == `digest` and every object's SHA-256!) and opens `parent` (`digests/`). Confirm `stat.dev === parentStat.dev` and pass `{ verifiedRebootRebind: true }` to `ownership.reserveRemoval` when `stat` came from the verified live directory.
   - In `removeDetachedDirectory`, `publicationEntry`, `recoverAbandonedPublication`, `recoverPromotion`, `retireRollbackPayload`, `storage.restoreAbandoned`: apply `sameVolumeInode`; when `deviceChanged`, verify manifest/owner provenance and rebind the ticket's `device` before entering `DetachedDigestDirectory.finalize` or native bindings.
   - In `removalReceipt`, `readRemovalTicket`, `marked`, `handoffReaderLease`, `drainReaderLease`: for `pending/` and `leases/` entries where `marker.directory`, `marker.reader`, or the ticket filename embeds a pre-reboot `dev`, verify `dir.dev === parent.dev`, `String(dir.ino) === recordedInode`, `marker.nonce`, and live `owner.json` hard-link identity (`inside.dev === linked.dev && inside.ino === linked.ino`), then pass live `dir.dev` into native bindings (`cleanupBinding()` / `nativePlanFiles()`).

5. **Update docs (`docs/workflows.md`):**
   - Briefly document that workflow repository snapshot cleanup binds snapshot identity by same-volume check, persistent inode, and manifest digest verification so macOS reboots changing `st_dev` do not strand released snapshots.
   - Note that no external cleanup LaunchAgent is needed and document how to retire a legacy `local.mission-control.workflow-snapshot-cleanup` agent once stuck rows drain.

---

## 6. Data, API, and compatibility details

- **SQLite schema:** No migration required. Existing `published_device` and `device` columns remain in place and are updated in-place to the current boot's `st_dev` on verified rebind.
- **Native addon:** Zero changes to `native/state-lock/`.
- **Backward compatibility / rollback:** Reverting this PR leaves SQLite valid; snapshots already rebound carry the current boot's `st_dev`.

---

## 7. Tests and verification

Add focused tests in `test/workflow-repository-artifact-cleanup.test.ts` and `test/workflow-repository-artifact-removal.test.ts` (following the existing fixture patterns):

1. **Changed device number (happy path):** Publish a snapshot, release its claim, mutate `workflow_repository_manifest_objects.published_device` in SQLite to a different numeric device id (simulating `16777232` -> `16777229` after a macOS reboot) while keeping `published_inode` intact -> run cleanup -> assert `reserveRemoval` succeeds, `published_device` is rebound, digest directory is deleted, and `workflow_repository_artifacts` row is removed.
2. **Replaced folder refusal (wrong inode):** Mutate `published_device` AND replace the digest directory with a newly created directory containing the same files (different `st_ino`) -> assert cleanup refuses with `deletion_failed` and leaves the replacement directory untouched.
3. **Tampered/foreign manifest refusal:** Mutate `published_device` AND alter a file or `manifest.json` inside the directory (same `st_ino`) -> assert cleanup refuses and leaves the directory untouched.
4. **Cross-volume refusal:** Simulate `dir.dev !== parent.dev` (via injected/mocked stat or unit test on `sameVolumeInode`) -> assert refused even when `st_ino` matches.
5. **Interrupted removal/rollback/reader-lease replay after reboot:** Seed a `workflow_repository_digest_removals` ticket (and `workflow_repository_removal_files` with a stale `dev:` prefix, plus a `transit_guard` with a stale `dev:` prefix) and a `leases/` receipt with a stale `dev` -> replay cleanup -> assert safe recovery when provenance holds and refusal when replaced.

**Verification commands:**
```sh
node --test --import ./test/setup-state.mjs --import tsx \
  test/workflow-repository-artifact-cleanup.test.ts \
  test/workflow-repository-artifact-removal.test.ts \
  test/workflow-repository-artifact.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
```

---

## 8. Merge and exit criteria

- All focused repository-artifact tests pass, including all 5 reboot/changed-device scenarios above.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `node scripts/check-doc-links.mjs` pass.
- No changes outside `src/server/workflows/repository-artifact/`, its tests, and `docs/workflows.md`.
- No files in `~/.mission-control` were modified.

---

## 9. Downstream handoff

- Phases 2, 3, and 4 do not depend on Phase 1's TypeScript APIs.
- After Phase 1 merges and deploys, the operator verifies `cleanup_pending | deletion_failed` reaches `0` and retires `local.mission-control.workflow-snapshot-cleanup`.

---

## 10. Cross-phase audit record

- **Audited against `plan.md` & `phased-plan.md`:** Covers Decision 5 (all TypeScript-layer persisted `st_dev` checks in `repository-artifact`, native C++ untouched) and Decision 4 (unconditional bugfix). Zero file overlap with Phases 2, 3, and 4 confirmed.
