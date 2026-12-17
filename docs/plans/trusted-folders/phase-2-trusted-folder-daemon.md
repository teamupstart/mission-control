# Phase 2: Trusted-folder daemon

## 1. Outcome

The daemon can trust and stop trusting a folder safely: one validated folder entry is written to
the Foreman, Workflows and GitHub Inspector allowlists, the folder is indexed if it is not already,
and broad folders are refused. All of it sits behind the preview flag `trusted-folders`. No UI.

## 2. Entry criteria

None beyond the merged plan. Runs alongside phase 1.

## 3. Scope and non-goals

In scope: the flag, a shared module, the route family, validation, allowlist and index writes,
the folder view, the protected settings key, client helpers, the broad-entry refusal in the
existing allowlist writers, and a short preview note in the docs.
Not in scope: any dashboard surface (phase 3), the per-repository trust route (phase 4), first-seen
tracking (phase 5), seeding defaults (phase 6), any change to `src/shared/allowlist.ts`.

## 4. Findings and inherited contracts

- Stores: `getForemanConfig`/`setForemanConfig` (`src/server/foreman/config.ts:133,145`),
  `getWorkflowPolicy`/`patchWorkflowPolicy` (`src/server/workflows/config.ts:87,175`),
  `getInspectorConfig`/`setInspectorConfig` (`src/server/inspector/config.ts:31,37`). Synchronous;
  no lock is needed because each read-modify-write has no await.
- Post-save effects are `buildApp` closures: `applyWorkflowPreferences` (`routes.ts:3044-3052`),
  `applyForemanSettings` (`:8499-8510`), `applyInspectorSettings` (`:8813-8825`),
  `applyRepoIndexSettings` (`:4841-4845`). Pass them to the sub-router as dependencies.
- Precedent for a server-side append with a full-list guard: `autoTrustRepository`
  (`src/server/home-dispatch/trust.ts:29-55`).
- Index writes: `setRepoIndexConfig` (`src/server/repo-index.ts:35`), at most 16 directories,
  refused while `MISSION_WORKSPACE_DIRS` (or its older names) manages the index
  (`repositoryIndexEnvironmentOverride`, `src/server/repo-index-config.ts`).
- Broad-root guard: `resolvesAtOrAboveHome` (`src/server/repo-index-config.ts:64-72`). Roots to
  refuse: `STATE_DIR`, `WORKTREES_DIR`, `WORKTREE_POOLS_DIR`, `CHECK_WORKTREES_DIR`
  (`src/server/config.ts:19-28`). `insideManagedPath` (`src/server/recovery/worker.ts:863-875`) is
  a private realpath and dev:ino comparison worth extracting.
- Repository probe: `probeRepoPath` and `resolveRepoRoot` (`src/server/repos.ts`).
- Sub-router pattern: `registerOutcomeLedgerRoutes` (`src/server/outcome-ledger/routes.ts:12-13`,
  gated with `requireFeature`). Body parsing: `parseBody` (`src/server/http-body.ts`).
- Protected keys: `operatorSetting(key, controlId, reason, label)`
  (`src/server/session-settings-protected.ts:4-7,47-49`); the control id must exist, so reuse
  `trust-grants` here. Inventory: `docs/session-settings-inventory.md`.

## 5. Implementation steps

1. **Flag.** Add `TRUSTED_FOLDERS_FLAG_ID = "trusted-folders"` and its `FEATURE_FLAGS` entry
   (`src/shared/feature-flag-registry.ts`), stage `preview`, label "Trusted folders", a
   description naming the three grants, `sessionSetting` text, and keywords (trust, folder, code,
   workspace, allowlist).
2. **Shared module** `src/shared/trusted-folders.ts` (browser-safe, no `node:` imports):
   `TRUSTED_FOLDER_GRANTS`, the request schemas (`TrustedFolderAddSchema { path }`,
   `TrustedFolderRemoveSchema { path, keepRepositories?: boolean }`), the view types from the
   phased plan's contracts, and the pure helper `indexedRootFor(repo, roots)` (the deepest root
   that covers the repository, by `cwdAllowlisted`), which phases 3 and 4 both use. Make `DEFAULT_ADD_GRANTS` in `src/web/lib/trust.ts` an alias of
   `TRUSTED_FOLDER_GRANTS`.
3. **Validation** `src/server/trust/folder-validation.ts`: expand `~`, require an absolute path,
   canonicalize with realpath, then refuse, each with its own sentence: not an existing directory;
   at or above home; `/`; equal to, inside, or containing any Mission Control root named in the
   findings; itself a repository root, meaning the top level of a git work tree or a bare
   repository ("this is a repository; add it in Add repositories"). A folder that only sits inside
   another work tree is allowed, for example `~/code` when the home directory is a dotfiles
   repository: the gates match working directories and repository roots by prefix, so the entry
   covers what is beneath it and nothing above. Export `broadAllowlistEntryRefusal(entry)` for the
   checks every allowlist writer shares: at or above home, `/`, and equal to or containing a
   Mission Control root. Folders add the inside-a-root check; a repository inside a worktree pool
   is an ordinary grant.
4. **Store module** `src/server/trust/folders.ts`:
   - `listTrustedFolders()`: entries in any of the three allowlists that are not repository roots.
     Skip the git probe for entries present in the current index repository list; probe only the
     rest. Build each `TrustedFolderView`: `grants` per list, `indexed`, `drift` (the display path now
     resolves elsewhere), `unsafe` (fails the broad-entry refusal, so an entry written before this
     phase is flagged), `coveredRepos` from `listRepos()` filtered by `cwdAllowlisted(repo, [path])`,
     each with `firstSeenAt: null`.
   - `trustFolder(path)`: validate. Then check every list that lacks the entry against the
     500-entry cap before writing any; if one would pass it, refuse with a sentence naming that
     list and write nothing, so the folder is never left trusted for some subsystems and not
     others. Only then append to each list that lacks it, in one synchronous pass with no await.
     Idempotent. If no indexed root covers the folder and the index is config-managed, add it to the
     indexed directories. Superseded by the decision recorded in plan.md under "Later decisions":
     a folder that cannot be indexed (the index is full, or the environment sets it without
     covering the folder) is refused and nothing is written; `indexWarning` stays in the write
     result and is always null.
   - `untrustFolder(path, { keepRepositories })`: with `keepRepositories`, first compute every
     covered repository's own entry that each list would gain, and check every list against the
     cap as it will be stored, with the folder entry removed and those entries added; if one would
     pass it, refuse before any write. Then, in one synchronous pass, append those entries and
     remove the folder entry from all three. (Changed in review from counting the folder entry as
     well: each list is replaced whole, so only its final size matters, and counting the folder
     refused a full list that swaps its folder for one repository and stays at 500.)
5. **Routes** `src/server/trust/folder-routes.ts`, `registerTrustedFolderRoutes(app, deps)`, every
   route behind `requireFeature(TRUSTED_FOLDERS_FLAG_ID)`, using the dashboard's action token like
   the other config writes: `GET /api/trust/folders`, `POST` (add), `DELETE` (remove, body schema
   above). Refusals answer 400 with the sentence; a cap breach answers 409. After each write run
   the post-save closures and emit `settings_config_changed` for `foreman`, `workflows`, `inspector`,
   plus `repoIndex` and `announceRepoIndexChanged` when the index changed. Register in `buildApp`.
6. **Existing writers.** In the Foreman, Workflows, Inspector and Shipping config routes and
   `POST /api/workflows/trust`, refuse a newly added entry that fails `broadAllowlistEntryRefusal`.
   Entries already stored are left alone.
7. **Protected key.** `operatorSetting("trust.folders", "trust-grants", "Folder grants cover every
   repository that lands in the folder, including ones an agent clones.", "Trusted folders")`, and
   its row in `docs/session-settings-inventory.md`.
8. **Client helpers** in `src/web/lib/api.ts`: `fetchTrustedFolders`, `trustFolder`,
   `untrustFolder`, returning the view or the refusal sentence.
9. **Docs.** A short "Trusted folders (preview)" section in `docs/configuration.md`: what it grants,
   the refusals, the flag, and that it is not **Trust repositories Claude Code starts in**.

## 6. Data, API and compatibility

No new stored keys: folder entries live in the existing allowlists, so backups, restores and
`mctl trust` keep working. With the flag off the routes answer 404; folder entries already stored
are still honored by the unchanged matcher, as today. Add the routes to
`test/fixtures/route-surface.json` (`MISSION_UPDATE_ROUTE_SURFACE=1`).

## 7. Tests and verification

- New `test/trusted-folders.test.ts` (in-process, pattern of `test/workflows-http.test.ts`): flag
  off gives 404; add writes the canonical path to all three lists and indexes the folder; repeat
  add is a no-op; each refusal (home, above home, `/`, state root, a folder containing the state
  root, a repository root, a bare repository, a missing path, a relative path); a plain folder
  inside a parent work tree is accepted; the 500 cap with one list full refuses and leaves all three
  lists unchanged; `keepRepositories` that would overflow a list refuses and leaves all three lists
  and the folder entry unchanged; an environment-managed index that does not cover the folder, and
  a full index, refuse it (superseded from `indexWarning`; see plan.md "Later decisions"); remove with and
  without `keepRepositories`; the view's `drift`, `unsafe` and `coveredRepos`;
  `settings_config_changed` is emitted.
- Extend the existing config-route tests with the broad-entry refusal.
- Run each touched test file alone with the preload, then the session-settings inventory,
  typed-owners and MCP settings tests named in CONTRIBUTING, `test/route-surface-oracle.test.ts`,
  `npm run typecheck`, `npm run lint`, `npm run konsistent`.

## 8. Merge and exit criteria

Routes, refusals and writes are covered by tests; flag off changes nothing observable; the
inventory and route-surface fixtures are updated; CI green.

## 9. Downstream handoff

Phases 3 to 6 rely on the routes, the view shape, `TRUSTED_FOLDER_GRANTS`, `indexedRootFor`, the
client helpers and the emitted events exactly as defined in the phased plan. They must not write folder entries any
other way. Phase 4 adds `POST /api/trust/repositories` to this router module; phase 5 fills
`firstSeenAt`; phase 6 reuses `trustFolder`'s validation for seeding and adds the offer routes.

## 10. Cross-phase audit

- Against phase 1: no shared files.
- Phase 3 audit: the view carries everything the grouped Add pane and folder rows need (`grants`,
  `coveredRepos`, `indexed`, `unsafe`, `drift`); no shape change required.
- Phase 4 audit: the per-repository route reuses this module's all-lists-first cap check,
  list-append logic and `broadAllowlistEntryRefusal`.
- Phase 5 audit: `coveredRepos[].firstSeenAt` is reserved here as null.
- Phase 6 audit: seeding calls the same validation, so a seeded folder obeys the same refusals.
