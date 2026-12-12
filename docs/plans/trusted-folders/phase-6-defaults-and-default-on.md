# Phase 6: Defaults and default-on

## 1. Outcome

Trusted folders become the default. A new install trusts every default indexed directory that
exists, silently. An existing install trusts nothing on upgrade and instead sees a one-time Setup
card offering to trust those folders. The `trusted-folders` flag moves to `default-on`, and the
docs describe the finished feature.

## 2. Entry criteria

Phases 4 and 5 merged (which imply 1, 2 and 3): every flagged surface exists before the default
changes.

## 3. Scope and non-goals

In scope: fresh-install seeding, the existing-install offer card, the flag stage, and the docs.
Not in scope: retiring the flag (phase 7), new grant behavior, any change to which directories are
indexed by default.

## 4. Findings and inherited contracts

- A fresh database is known only inside `createAppConfig` (`src/server/db.ts:586-605`): no schema
  version and no rows. It already seeds the Inspector and Workflows rows there, inside the schema
  transaction. There is no later "installed" marker.
- Default indexed directories: `DEFAULT_INDEXED_DIRECTORIES` (`src/shared/repo-index.ts:5-10`).
- Seeding must obey phase 2's validation, so a default directory that is missing, a repository, at
  or above home, or a Mission Control root is skipped.
- Setup: families in `src/shared/setup-catalog.ts` (Repositories at `:124-128`); special cards sit
  before a family's rows (`SetupPanel.tsx:1385-1390`, e.g. `PiExtensionInstall`).
  `RepositoriesPanel` already shows a conditional offer (`RepositoriesPanel.tsx:221-223`). UiConfig
  "once" markers exist (`announcedTours`, `inboxCategoriesSeeded` in `src/shared/protocol.ts`).
- Test fixtures: the e2e daemon sets `MISSION_WORKSPACE_DIRS` by default
  (`e2e/fixtures/daemon.ts:495`); `MC_E2E_USE_REPO_INDEX_DEFAULTS` removes it and points `HOME` at
  the temp home (`:437,483,703-707`). Unit tests open fresh databases through the preload
  (`test/setup-state.mjs`).
- Flag stages and the three-PR rule: `docs/feature-flags.md` ("Three pull requests per flag").

## 5. Implementation steps

1. **Seeding.** In `createAppConfig`'s fresh branch, compute the folders to seed: each
   `DEFAULT_INDEXED_DIRECTORIES` entry, expanded and canonicalized, that exists and passes phase 2's
   validation. Seed only when the index is the saved configuration: when an environment variable
   manages the index (`repositoryIndexEnvironmentOverride`), seed nothing, because the operator
   named the directories explicitly. Write the resolved paths into the Foreman, Workflows and
   Inspector rows (adding `repoAllowlist` to the two rows already seeded and creating the Foreman
   row with only `repoAllowlist`). Keep the logic in a pure, injectable function next to the phase 2
   validation and call it from `createAppConfig`, so tests can supply the home directory.
2. **Deterministic tests.** Make sure fresh test databases do not pick up the developer's real
   `~/code` or `~/workspace`: give the seeding function the home from the test state, or keep it
   off when no saved index exists yet in tests. Choose the mechanism, apply it in
   `test/setup-state.mjs` or the fixture, and record it in the pull request. Existing tests that
   assume empty allowlists must pass on machines with and without those folders.
3. **Offer card.** In Setup > Repositories, before the rows, a card shown when: the flag is on, no
   trusted folder exists, at least one default indexed directory exists with one or more
   repositories, and `trustedFoldersOffer` in UiConfig is not `"done"`. It lists those directories
   with repository counts and ticked checkboxes, and offers **Trust selected folders** (calls
   `trustFolder` for each) and **Not now**. Either sets `trustedFoldersOffer: "done"`. Copy names
   the three grants and that YOLO merges stay per repository.
4. **Stage.** Change the flag entry to `default-on`. Off stays off for anyone who turned it off.
5. **Docs.** Expand the phase 2 preview note into the full feature description in
   `docs/configuration.md`; update `docs/dispatch-and-backlog.md` ("Resolve missing repository trust
   for autopilot": a folder grant covers it; the Dispatch card), `docs/headless-mode.md` ("Workflow
   trust": not the same as Trusted folders), `docs/setup-guide.html` (Trust section) and
   `docs/setup.md` (Repositories and the offer card). Do not edit `CHANGELOG.md`.

## 6. Data, API and compatibility

New installs gain folder entries in three existing allowlists; upgrades gain one UiConfig field and
nothing else. Turning the flag off later hides the surfaces but, by `docs/feature-flags.md`, deletes
no grants: seeded folder entries keep covering their repositories until removed in Trust.

## 7. Tests and verification

- Unit: seeding on a fresh database with a temp home holding `~/code` and `~/workspace` (both
  seeded), with only one, with a default that is a repository (skipped), with an environment-managed
  index (nothing), and on an existing database (nothing).
- Unit and render: the offer card's visibility rule and its two actions.
- Playwright `e2e/specs/trusted-folders-defaults.spec.ts` with `MC_E2E_USE_REPO_INDEX_DEFAULTS=1`:
  a fresh daemon whose temp home holds `workspace` shows the folder already trusted in Trust without
  any click. A second describe with the default fixture, whose environment-managed index skips
  seeding and so stands in for an upgraded install, shows the Setup card; **Trust selected folders** trusts the workspace, and the card does not return
  after a reload. A default-on check without setting the flag first.
- The full Trust, Dispatch and Setup spec set stays green in CI; run them locally only as focused
  specs.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.

## 8. Merge and exit criteria

Fresh installs are seeded, upgrades are offered and never applied, the flag is default-on, docs
match, and CI is green.

## 9. Downstream handoff

Phase 7 deletes the flag after a release has shipped this stage. It relies on every gate being
reachable through `TRUSTED_FOLDERS_FLAG_ID`, so phase 7's typecheck finds them all.

## 10. Cross-phase audit

- Against phase 2: seeding reuses its validation and writes the same lists.
- Against phase 3: the card reuses the folder-group copy.
- Against phase 4: default-on makes the Dispatch card the default; no change there.
- Against phase 5: upgrades show no tags by themselves because `repoIndex.firstSeen` starts empty.
