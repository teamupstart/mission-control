# Phase 3: Trust pane folders

## 1. Outcome

With the `trusted-folders` flag on, an operator can trust a whole folder from **Settings > Trust**,
see at a glance which folders are trusted and what each covers, and stop trusting one. This is
design B from the plan: folder groups with a switch in **Add repositories**, a typed folder path
that trusts and indexes in one step, and one collapsible matrix row per trusted folder.

## 2. Entry criteria

Phase 1 (`useIndexedRepos`) and phase 2 (routes, view, client helpers, `TRUSTED_FOLDER_GRANTS`)
merged.

## 3. Scope and non-goals

In scope: `TrustPanel.tsx`, `src/web/lib/trust.ts`, the Trust CSS, the search control, one hint
line in `WorkflowSettingsPanel.tsx`, and their tests. Not in scope: the Dispatch form (phase 4), **new** tags and first-seen data (phase 5), Setup
(phase 6). With the flag off the pane renders exactly as today.

## 4. Findings and inherited contracts

- `trust.ts` helpers compare paths exactly: `trustRows` (`:57`), `candidateRepos` (`:167`),
  `addRepositoriesPatch` (`:194`), `planBatchAdd` (`:226`), `grantPatch` (`:300`);
  `mergeBlindSpots` (`:99`) and `checkExecutionGrants` (`:118`) read row booleans. Tests:
  `test/trust-panel.test.ts`, `test/foreman-settings-render.test.ts`.
- TrustPanel receives the four subsystem states from `SettingsPage` (`SettingsPage.tsx:786-798`)
  and must not create second hooks for them (`TrustPanel.tsx:149-155`). `useRepoIndex`
  (`src/web/useRepoIndex.ts:28`) is not one of them and provides `directories[]` with `path`,
  `resolved`, `status`, `repoCount`, and `managedBy`.
- `repoOptionLabels` hints are ancestor names for colliding leaves only (`RepoCombobox.tsx:111-146`).
  No helper maps a repository to its indexed root; build one on `cwdAllowlisted`.
- Search: `ALL_SETTINGS_CONTROLS` (`src/shared/settings-controls.ts:200`, Trust entries at
  `:1620-1637`); the anchor must render under `renderToStaticMarkup` with flags on
  (`test/settings-search.test.ts:139-155,207-235`); backup coverage is pinned in
  `test/settings-backup-coverage.test.ts:335`.
- Existing grant pills and classes: `.settings-grant.is-on/.is-off`, `.trust-new-tag`
  (`src/web/styles.css:27720-28080`).

## 5. Implementation steps

1. **Data.** A small `useTrustedFolders(enabled)` hook (in `src/web/`) that reads
   `fetchTrustedFolders()` on mount, when `useIndexedRepos`'s `revision` changes (so a focus rescan
   is reflected), and when `useSettingsConfigRevision` bumps for `foreman`, `workflows` or
   `inspector`. TrustPanel calls it and `useRepoIndex(enabled)` only when
   the flag is on.
2. **Pure helpers** in `trust.ts`, each with unit tests:
   - Group repositories with phase 2's `indexedRootFor(repo, roots)` (resolved root paths).
   - `coverage(repo, folders)`: the trusted folder covering a repository, if any.
   - `trustRows`: take the folder list; drop folder entries from repository rows; mark each row's
     cells as `own`, `folder` or `off`; return folder rows separately, each with its covered rows.
   - `candidateRepos`: also drop repositories a folder covers.
   - `mergeBlindSpots` and `checkExecutionGrants`: treat a folder-covered Inspector or Workflows
     cell as granted, so YOLO on a covered repository is not a false blind spot and the ‡ note
     names folder rows.
   - `planBatchAdd`: a typed path inside a trusted folder is "already trusted by ~/code".
3. **Add repositories pane.** Group candidates under one header per indexed directory with status
   `ok`: path, count, and a switch labelled "Trust every repository in ~/code". Covered repositories
   stay listed in their group as "trusted by folder", not selectable. "N available" counts only
   uncovered repositories. Repositories outside every indexed directory keep today's flat list.
   The selectable checkboxes stay inside the list named "Repositories to add"
   (`TrustPanel.tsx:550`), which phase 1's spec and the existing Trust specs select by.
4. **Typed path.** In `add()`, when `resolveRepo` answers "not a git repository" and the flag is on,
   call `trustFolder(path)`; show the daemon's refusal sentence in the existing error line. A folder
   that cannot be indexed is refused (plan.md "Later decisions"), so `indexWarning` is always null. A repository path keeps today's behavior.
5. **Matrix folder rows.** Before repository rows, one row per trusted folder: folder glyph, display
   path, "N repositories", dashed Foreman, Workflows and GitHub Inspector pills, "per repo" in the
   YOLO column, a disclosure button (`aria-expanded`, collapsed by default) and a remove button
   "Stop trusting ~/code". Expanded, it lists its covered repositories as nested rows: dashed cells
   where the folder grants, own pills where the repository has its own entry, and a working YOLO
   cell. Dashed cells are not toggles; their tooltip reads "Granted by ~/code". An `unsafe` folder is
   drawn with the existing amber warning style and only offers removal; `drift` adds a warning line.
6. **Revoke confirmation**, shared by the matrix remove button and switching a group off: an inline
   warning that names the repositories that lose all trust and those that keep their own grants,
   with **Stop trusting ~/code**, **Keep each as its own grant instead**
   (`untrustFolder(path, { keepRepositories: true })`) and **Cancel**.
7. **Search control** `trusted-folders`: category `trust`, anchor `trust/folders` rendered on the
   groups container even with no data, `featureFlag: "trusted-folders"`, keywords, and a `backup`
   declaration matching `trust-grants` (the data lives in the same allowlists). Update the backup
   coverage test.
8. **Copy.** Pane hint for groups: "Trusting a folder gives every repository inside it, at any
   depth, Foreman, Workflows and GitHub Inspector. YOLO merges stay per repository. Not the same as
   Trust repositories Claude Code starts in." Under **Trust repositories Claude Code starts in** in
   Workflows settings (`WorkflowSettingsPanel.tsx:839`), add the flag-gated hint "Adds one
   repository at a time. To trust a whole folder, use Trusted folders in Trust."

## 6. Data, API and compatibility

Consumes phase 2 only. Existing repository rows, staged rows and the four grant columns are
unchanged when no folder is trusted. Flag off: no groups, no folder rows, no extra reads.

## 7. Tests and verification

- Unit: every helper in step 2, including a repository with its own Inspector grant inside a
  trusted folder, YOLO on a covered repository, and nested indexed roots.
- Render (`renderToStaticMarkup`): folder row collapsed by default, `aria-expanded="false"`, remove
  button name, anchor present with no data.
- New Playwright spec `e2e/specs/trust-folders.spec.ts`, flag on through `PUT /api/feature-flags`:
  empty (group switch off, no folder row); trust the fixture workspace through its switch (folder
  row with count; expand shows the two seeded repositories; allowlists hold the folder, checked with
  `expect.poll` on the config routes); a repository created with `seedRepo` appears under the
  folder after a focus event; revoke from the row (confirmation names the repositories, then the
  row is gone and they return to Add repositories); **Keep each as its own grant instead** leaves
  per-repository rows. A second describe with `MC_E2E_USE_REPO_INDEX_DEFAULTS=1` types a folder path
  outside the index and sees it trusted and listed in Setup > Repositories. A third describe opens
  Settings > Workflows: with the flag on, the hint "Adds one repository at a time. To trust a whole
  folder, use Trusted folders in Trust." is visible under **Trust repositories Claude Code starts
  in**. The flag-off case sets the flag off explicitly through `PUT /api/feature-flags`, so it
  still tests the off path after phase 6 makes the flag default-on. It shows today's Trust pane and
  no Workflows hint.
- Run touched unit files alone with the preload, `test/settings-search.test.ts`,
  `test/settings-backup-coverage.test.ts`, `npm run typecheck`, `npm run lint`,
  `npm run konsistent`, `npm run build`, the new spec and the existing Trust specs.

## 8. Merge and exit criteria

All four mock-up states (empty, populated, newly cloned repository appears, revoke) are covered by
the spec; flag off is unchanged; CI green.

## 9. Downstream handoff

Phase 5 adds **new** tags to nested rows and a "+N new" chip with **Mark seen** to folder rows; it
relies on the folder row and nested-row components defined here. Phase 6's Setup card reuses the
revoke-free part of the group header copy. `indexedRootFor` stays in `src/shared/trusted-folders.ts`, shared with phase 4.

## 10. Cross-phase audit

- Against phase 1: uses `useIndexedRepos` unchanged.
- Against phase 2: uses `grants`, `coveredRepos`, `indexed`, `unsafe`, `drift` as defined; no new
  daemon fields. `DEFAULT_ADD_GRANTS` is already the shared alias.
- Phase 4 audit: both phases import `indexedRootFor` from phase 2's shared module, so they can merge
  in either order without touching each other's files.
- Phase 5 audit: nested rows take an optional `isNew` flag that phase 5 sets.
