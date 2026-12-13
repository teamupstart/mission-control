# Phase 5: New-arrival tag

## 1. Outcome

With the `trusted-folders` flag on, a repository that appears in a trusted folder (cloned in a
terminal, by a script, or by an agent) carries a **new** tag in Trust until the operator marks it
seen. This is the only arrival signal: no inbox notice and no exclusion, by decision.

## 2. Entry criteria

Phase 3 merged (folder rows, nested rows, `useTrustedFolders`), which implies phases 1 and 2.

## 3. Scope and non-goals

In scope: first-seen tracking in the daemon, `coveredRepos[].firstSeenAt` in the folders view, an
acknowledgement stored in UiConfig, and the tags. Not in scope: notices, Exclude, a new
`ServerEvent`, a file watcher, any change to the matcher.

## 4. Findings and inherited contracts

- A completed walk replaces `cache` in `refresh()` (`src/server/repos.ts:311-316`); the previous
  `cache.repos` is available there. Compare only when the scan keys match (`scanKeyFor`, `:150-152`),
  or an index edit would mark a whole new root as new. After a restart the persisted snapshot seeds
  `cache` (`:176-204`), so arrivals across a restart are still found; a missing or older snapshot
  means the first walk records nothing.
- Walks are read-driven; phase 1's focus re-read sends a `rescan`, so a clone is found when the
  operator returns to the window.
- Operational state precedent: `wholeEntry(key, schema, "operational", null)` in
  `src/shared/app-config-entries.ts` (`costOtelLastSeen` at `:519`); `getAppConfig`/`setAppConfig`
  (`src/server/db.ts`). A null backup domain keeps it out of snapshots and restores.
- UiConfig fields: `UI_CONFIG_DEFAULTS` and `UiConfigSchema` (`src/shared/protocol.ts:4798,4987`);
  the patch schema follows automatically.
- Phase 2 reserved `coveredRepos[].firstSeenAt: number | null`; phase 3 reserved `isNew` on nested
  rows.

## 5. Implementation steps

1. **Entry.** Register `repoIndex.firstSeen` as `z.record(z.string(), z.number())`, operational,
   no backup domain.
2. **Record.** In `refresh()`, when a walk completes and its key equals the previous cache's key,
   set `firstSeen[repo] = startedAt` for each repository not in the previous list, and delete keys
   for repositories no longer listed. Write only when something changed. Do nothing on the first
   walk of a key. Keep the write synchronous and outside the walk itself.
3. **Serve.** `listTrustedFolders()` fills `firstSeenAt` from the entry for covered repositories.
4. **Acknowledge.** Add `trustFoldersSeenAt: number` (default 0) to UiConfig. A covered repository
   is new when `firstSeenAt > trustFoldersSeenAt`.
5. **Tags.** Nested rows show the existing `.trust-new-tag` "new" when new. The folder row shows a
   "+N new" chip and a **Mark seen** button that sets `trustFoldersSeenAt` to now. The Add pane's
   group lists new covered repositories first, tagged.
6. **Refresh.** Phase 3's `useTrustedFolders` already re-reads when `useIndexedRepos`'s `revision`
   changes, so the tag appears on the same focus that found the clone. Verify it, do not duplicate it.

## 6. Data, API and compatibility

One operational app-config entry and one UiConfig field; both default empty, so upgrades show no
tags until something arrives. The view shape is unchanged; only `firstSeenAt` gains values.

## 7. Tests and verification

- Unit (`test/repos-first-seen.test.ts` or beside the existing repos tests): first walk records
  nothing; a later walk of the same key records the new repository; a key change records nothing;
  removed repositories are pruned; a restart with the persisted snapshot still detects an arrival.
- Unit: the "new" rule against `trustFoldersSeenAt`; render test for the chip and tag.
- Playwright: extend `e2e/specs/trust-folders.spec.ts` (or a sibling spec): trust the workspace,
  `seedRepo` a new repository, focus the window, see "+1 new" on the folder row and "new" on the
  nested row; **Mark seen** removes both, and a reload keeps them removed.
- Run touched unit files alone with the preload, `npm run typecheck`, `npm run lint`,
  `npm run konsistent`, `npm run build`, the spec.

## 8. Merge and exit criteria

Arrivals are tagged and acknowledgeable end to end; no tags appear on upgrade by themselves; CI
green.

## 9. Downstream handoff

Phase 6 relies on tags working with the flag at default-on. Later work may add other arrival
signals but must read `repoIndex.firstSeen` rather than tracking arrivals separately.

## 10. Cross-phase audit

- Against phase 1: depends on its focus rescan and `revision`; no change to the hook's contract.
- Against phase 2: fills the reserved field; no shape change.
- Against phase 3: sets the reserved `isNew`; adds the chip and **Mark seen** to the folder row.
- Against phase 4: no shared files.
