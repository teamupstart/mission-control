# Phase 2: Clone service

## 1. Outcome

The daemon can clone a GitHub repository by `owner/name` through the user's `gh`, safely, into
the clone folder the user chose, index it, and apply the trust the operator asked for, with a
visible job that can be cancelled or retried. This is the one place a repository arrives; every
later surface (card, Repo field, GitHub group, `mctl clone`) is a client. Behind the
`repository-clone` preview flag; no UI in this phase.

## 2. Entry criteria

Phase 1 merged: `parseGitHubRepositoryReference`, which every resolve uses (G1).

## 3. Scope and non-goals

In scope: the flag, the shared contracts, the `repoClone.directory` setting and D3's suggestion,
resolve, clone jobs with streaming progress, cancel, failure cleanup, the restart sweep, indexing,
trust on success, the repository-config notice data (G6), the caller rule, the event, client
helpers and docs. Not in scope: any dashboard surface (phases 3 to 5), the GitHub listing route
(phase 5), the CLI (phase 6), a new allowlist writer, GitHub Enterprise.

## 4. Findings and inherited contracts

- `run()` buffers output and accepts an `AbortSignal` (`src/server/util/exec.ts:202`); the
  executable seam is `ghBin()` (`src/server/config.ts`) resolved through
  `executableLocator.resolveCommand` (`src/server/executables/locator.ts:405`).
- Trust writers shipped with Pixel's plan: `trustRepository(repoRoot)` and `trustFolder(path)`
  (`src/server/trust/folders.ts:366`, `:158`); `trustFolder` also indexes an uncovered folder.
- Index: `getRepoIndexConfig`, `resolvesAtOrAboveHome`, `repositoryIndexEnvironmentOverride`
  (`src/server/repo-index-config.ts`), `setRepoIndexConfig` (`src/server/repo-index.ts:35`),
  `invalidateReposCache` and `listRepos` (`src/server/repos.ts`); `announceRepoIndexChanged` is
  private to `routes.ts:1968`, so it is passed in as a route dependency.
- Origins: `checkoutGitHubOrigin` (`src/server/github/repository.ts:51`). SSO wording:
  `classifyGitHubSsoRefusal` (`src/shared/github-sso.mjs:31`).
- Operator test: `sessionControlCallerRefusal` (`src/server/session-control.ts:149`). It is a
  header convention, not a credential (plan section 3.7.1).
- Parser from phase 1: `parseGitHubRepositoryReference`.
- Flag shape: entries in `src/shared/feature-flag-registry.ts` carry `sessionSetting` text, as
  `trusted-folders` does at `:604-611`.

## 5. Implementation steps

1. **Flag.** Add `REPOSITORY_CLONE_FLAG_ID = "repository-clone"`, stage `preview`, label "Clone
   repositories from GitHub", a description naming clone, index and trust, `sessionSetting`
   "Only the operator can turn on cloning, which writes into folders that may be trusted.", and
   keywords (clone, github, repository, first run).
2. **Contracts** `src/shared/repo-clone.ts` (browser-safe): the types named in `phased-plan.md`
   ("Cross-phase contracts"). `RepoCloneResolution` carries `owner`, `name`, `visibility`,
   `isFork`, `parent`, `archived`, `diskUsageKb`, `defaultBranch`, `viewerPermission`,
   `ownedByViewer`, `onDisk` (`{ path } | null`) and `destination` (`{ directory, path,
   collision: null | "same-repository" | "other", alternative }`). `RepoCloneJob` carries `id`,
   `owner`, `name`, `directory`, `destination`, `state`, `percent`, `phaseText`, `trust`,
   `trusted`, `error` (`{ code, message, authorizeUrl? }`), `agentConfig`, `startedAt`, `endedAt`.
   Pure `suggestCloneDirectory({ repos, existingDefaults, home })`: count the parent folder of
   each repository root, skip a parent at or above home, take the largest count, break ties by
   fewer path segments then by name; with no repositories, the first existing default indexed
   directory in `DEFAULT_INDEXED_DIRECTORIES` order, else `<home>/code`. Returns
   `{ path, source: "most-checkouts" | "first-default" | "fallback" }`.
3. **Setting** `src/server/repo-clone/config.ts`, following `repo-index-config.ts`: one app-config
   entry holding `directory` (absolute, or empty until confirmed). Validation shared with every
   write: expand `~`, absolute, not at or above home, not `/`, not inside `STATE_DIR`, not inside a
   git work tree; when `MISSION_WORKSPACE_DIRS` manages the index, the folder must be one of those
   directories or inside one. Declare `repoClone.directory` in the owner's session-settings
   adapter as read-only to sessions, add `operatorSetting("repoClone.directory", "repository-clone",
   "Decides where operator clones land, which may be a trusted folder.", "Clone folder")` to
   `src/server/session-settings-protected.ts`, and add its row to
   `docs/session-settings-inventory.md`. Add the control's entry to `ALL_SETTINGS_CONTROLS`
   (`src/shared/settings-controls.ts`, beside `repository-index-add`): id
   `repository-clone-folder`, label "Clone folder", category `setup`, anchor
   `setup/repositories-clone-folder`, keywords (clone, folder, github, repository, directory),
   kind `jump`, `featureFlag: "repository-clone"`, and backup coverage declared the way the
   `repo-index` entries declare theirs. Phase 3 draws the row at that anchor.
4. **Viewer** `src/server/repo-clone/viewer.ts`: the signed-in login (`gh api user --jq .login`) and
   organization logins (`gh api user/orgs --paginate --jq '.[].login'`), cached 10 minutes, with
   missing, signed-out and SSO answers classified. Phase 5 reuses it.
5. **Resolve** `src/server/repo-clone/resolve.ts`: parse, then
   `gh repo view owner/name --json nameWithOwner,visibility,isFork,parent,isArchived,diskUsage,defaultBranchRef,viewerPermission,owner`
   (20 s), then `ownedByViewer` from step 4 (case-insensitive), `onDisk` by comparing the origin of
   indexed repositories whose folder name is `name` or `<owner>-<name>` only, and `destination`
   under the saved folder or the suggestion. Error codes: `gh-missing`, `gh-outdated`, `gh-auth`,
   `not-found` ("not found, or `<login>` cannot read it"), `sso` (with `authorizeUrl`), `unparseable`.
6. **Jobs** `src/server/repo-clone/jobs.ts`: start or join (same `owner/name` while active); clone
   into `<directory>/.<name>.mission-clone-<id>` with a streaming spawn added beside `run()` in
   `src/server/util/exec.ts` (same locator and environment, line callbacks, `AbortSignal`):
   `gh repo clone owner/name <hidden> -- --progress --config protocol.file.allow=never`, with
   `GIT_TERMINAL_PROMPT=0` and `GH_PROMPT_DISABLED=1`, no submodules. Parse `Receiving objects` and
   `Resolving deltas` percentages. Timeout from size: 10 minutes plus 1 minute per 100 MB, at most
   2 hours. Success: rename into place; add the folder to the index with `setRepoIndexConfig` when
   no indexed directory covers it; `invalidateReposCache`; trust (`repository` calls
   `trustRepository`, `folder` calls `trustFolder` and is refused while `trusted-folders` is off);
   detect agent configuration (`.claude/settings.json` and whether it defines `hooks`, `.mcp.json`,
   `AGENTS.md`, `CLAUDE.md`, `.codex/`, each read at most 64 KiB). Cancel and failure remove the
   hidden folder; failures classify `network`, `sso`, `not-found`, `disk-full`, `timeout`,
   `gh-missing`, `gh-auth`. Keep the last 20 finished jobs in memory. At daemon start, remove stale
   `.*.mission-clone-*` folders in the saved clone folder.
7. **Routes** `src/server/repo-clone/routes.ts`, `registerRepoCloneRoutes(app, deps)`, registered in
   `buildApp`, every route behind `requireFeature(REPOSITORY_CLONE_FLAG_ID)` and parsed with
   `parseBody`: the six routes in `phased-plan.md`. Caller rule: a request
   `sessionControlCallerRefusal` marks as non-operator may resolve and start with `trust: "none"`
   only (403 with "Only the operator can grant trust while cloning.") and may not `PUT` the config.
   An operator start whose `directory` equals the unsaved suggestion saves it (D3's first
   confirmation).
8. **Event.** Add `repo_clone_changed { id }` to `ServerEvent` (`src/shared/types.ts`), emit through
   `src/server/registry.ts` and `src/server/sse.ts`, and handle it exhaustively in
   `src/web/useEventStream.ts`, as `repo_index_changed` is handled.
9. **Client helpers** in `src/web/lib/api.ts`: the six named in `phased-plan.md`.
10. **Docs.** A "Clone repositories from GitHub (preview)" section in `docs/configuration.md` (the
    flag, the folder rule, the guard rails, the caller rule and its limit) and the flag's row in
    `docs/feature-flags.md`. Update `test/fixtures/route-surface.json`
    (`MISSION_UPDATE_ROUTE_SURFACE=1`).

## 6. Data, API and compatibility

One app-config entry, empty on every install, so nothing changes on upgrade. No database
migration. With the flag off every route answers 404 through `requireFeature`. A non-github.com
reference is refused before any process starts.

## 7. Tests and verification

- `test/repo-clone-suggest.test.ts`: most checkouts, tie by depth, parent at home skipped, empty
  index with and without existing defaults.
- `test/repo-clone-service.test.ts` with `tempDir` and a fake `gh` script that answers
  `repo view` and performs `repo clone` as `git clone` of a fixture bare repository with progress
  lines: success indexes and trusts; join; cancel and failure leave no hidden folder; collision and
  same-repository cases; env-managed index refusal; restart sweep; agent-config detection.
- `test/repo-clone-routes.test.ts`: flag off 404; caller rule for a request carrying
  `x-harness-token`; validation sentences; first-confirmation save.
- `test/session-settings-inventory.test.ts`, `test/typed-settings-owners.test.ts`,
  `test/mcp-settings.test.ts`, `test/route-surface-oracle.test.ts`.
- Each test file alone with `node --test --import ./test/setup-state.mjs --import tsx <file>`;
  `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.

## 8. Merge and exit criteria

All routes work end to end against the fake `gh` with the flag on and are absent with it off;
nothing is left on disk after a cancel or failure; CI is green.

## 9. Downstream handoff

Phases 3 to 6 call these routes and helpers and must not add a second clone or trust path. They may
add fields to the contracts, never rename one. The caller rule stays until the security task
replaces it with a real operator credential.

## 10. Cross-phase audit

- Against phase 1: imports `parseGitHubRepositoryReference`, hence the direct dependency; no shared files otherwise.
- Against phase 5: `viewer.ts` is phase 5's identity source; the listing route joins this router.
- Against phase 6: the caller rule is what lets `mctl clone` clone without trust (DP1).
- Against phase 3 (D3 final audit): D3 says Settings can change the folder after the first run,
  so this phase declares the searchable `repository-clone-folder` control and phase 3 draws it;
  the card stays the only required confirmation.
