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

In scope: fresh-install seeding and its marker, the offer routes and the existing-install offer
card, the flag stage, the specs that assumed the flag was off, and the docs.
Not in scope: retiring the flag (phase 7), new grant behavior, any change to which directories are
indexed by default.

## 4. Findings and inherited contracts

- A fresh database is known only inside `createAppConfig` (`src/server/db.ts:585-606`): no schema
  version and no rows. It already seeds the Inspector and Workflows rows there, inside the schema
  transaction. There is no later "installed" marker; the Workflows row's `autoTrustRepos` is the
  precedent for a row whose presence tells a fresh install from an existing one.
- The fresh-install marker must not live in the `ui` record. `getUiConfig` migrates any stored
  record (`src/server/ui-config.ts:155-172`), and `migrateAnnouncedTours` (`:123-127`) reads a
  record without `announcedTours` as one from an older build, so a `ui` row written at creation
  would owe a fresh install every announced tour.
- Default indexed directories: `DEFAULT_INDEXED_DIRECTORIES` (`src/shared/repo-index.ts:5-10`).
- Seeding must obey phase 2's validation, so a default directory that is missing, a repository, at
  or above home, or a Mission Control root is skipped.
- Setup: families in `src/shared/setup-catalog.ts` (Repositories at `:124-128`); special cards sit
  before a family's rows (`SetupPanel.tsx:1385-1390`, e.g. `PiExtensionInstall`).
  `RepositoriesPanel` already shows a conditional offer (`RepositoriesPanel.tsx:221-223`).
- Test fixtures: the e2e daemon sets `MISSION_WORKSPACE_DIRS` by default
  (`e2e/fixtures/daemon.ts:495`); `MC_E2E_USE_REPO_INDEX_DEFAULTS` removes it and points `HOME` at
  the temp home (`:437,483,703-707`). Four specs start that way: `bare-repository-discovery`,
  `dispatch-repo-picker-cache`, `session-settings` and `settings-repository-index`. Unit tests open
  fresh databases through the preload (`test/setup-state.mjs`).
- An existing install is simulated in e2e the way `e2e/specs/inspector-defaults.spec.ts` does it:
  `daemon.shutdown()`, delete the fresh-install row with `withDaemonDb` (`e2e/fixtures/daemon-db.ts`),
  then `daemon.restart()` on the same home and database.
- Specs that run without setting the `trusted-folders` flag, and so change behaviour when it
  becomes default-on: `dispatch-live-delivery-trust-link` (it clicks the **Grant it in Trust**
  door that phase 4's card replaces), `trust-batch-add`, `trust-matrix-scroll`,
  `trust-workflows-grant` and `backlog-trust-alert`.
- Flag stages and the three-PR rule: `docs/feature-flags.md` ("Three pull requests per flag").

## 5. Implementation steps

1. **Seeding.** In `createAppConfig`'s fresh branch, compute the folders to seed: each
   `DEFAULT_INDEXED_DIRECTORIES` entry, expanded and canonicalized, that exists and passes phase 2's
   validation. Seed only when the index is the saved configuration: when an environment variable
   manages the index (`repositoryIndexEnvironmentOverride`), seed nothing, because the operator
   named the directories explicitly. Write the resolved paths into the Foreman, Workflows and
   Inspector rows (adding `repoAllowlist` to the two rows already seeded and creating the Foreman
   row with only `repoAllowlist`). Keep the logic in a pure, injectable function next to the phase 2
   validation and call it from `createAppConfig`, so tests can supply the home directory. In the
   same fresh branch, whether or not anything was seeded, insert the `trustedFoldersOffer` row with
   the value `"done"`. Register it in `src/shared/app-config-entries.ts` as operational with no
   backup domain. An existing database never gets the row from this branch, which is what tells
   the two apart.
2. **Deterministic tests.** Make sure fresh test databases do not pick up the developer's real
   `~/code` or `~/workspace`: give the seeding function the home from the test state, or keep it
   off when no saved index exists yet in tests. Choose the mechanism, apply it in
   `test/setup-state.mjs` or the fixture, and record it in the pull request. Existing tests that
   assume empty allowlists must pass on machines with and without those folders.
3. **Offer state, owned by the daemon.** Add to phase 2's router module, flag-gated:
   - `GET /api/trust/folders/offer` answers `{ show, folders: { path, displayPath, repoCount }[] }`.
     `show` is true only when the `trustedFoldersOffer` row is absent, no trusted folder exists,
     and the step 1 seeding function would choose at least one folder holding one or more indexed
     repositories on this machine now. `folders` lists those folders.
   - `POST /api/trust/folders/offer { trust: string[] }` refuses a path that is not in the current
     `folders`, trusts each listed path through `trustFolder`, then writes the row as `"done"`.
     `trust: []` is **Not now**. If a trust write is refused, it answers with that refusal and
     leaves the offer pending.
   - Update `test/fixtures/route-surface.json`.
4. **Offer card.** In Setup > Repositories, before the rows, the card renders when `show` is true.
   It lists the folders with repository counts and ticked checkboxes, and offers **Trust selected
   folders** and **Not now**. Copy names the three grants and that YOLO merges stay per repository.
5. **Stage.** Change the flag entry to `default-on`. Off stays off for anyone who turned it off.
6. **Specs that assumed the flag was off.** Before changing the stage, run these specs with the
   flag on and treat each one as listed:
   - `dispatch-live-delivery-trust-link`: pin the flag off with `PUT /api/feature-flags`. It is
     the flag-off contract for the **Grant it in Trust** door until phase 7 retires the flag.
   - `trust-folders` (phase 3): its flag-off case already sets the flag off explicitly, and its
     flag-on cases set it on. `dispatch-trust-card` (phase 4) sets the flag on and has no flag-off
     case. No change to either.
   - `trust-batch-add`, `trust-matrix-scroll`, `trust-workflows-grant` and `backlog-trust-alert`:
     these now run on the flag-on path, which is what operators see by default. Rewrite any
     assertion the grouped Add pane or folder rows change. Do not pin them off.
   - `bare-repository-discovery`, `dispatch-repo-picker-cache`, `session-settings` and
     `settings-repository-index`: their fresh daemon now starts with the temp home's workspace
     trusted. Rewrite any assertion that expects an empty allowlist or untrusted behaviour for the
     seeded state.
   - Any other spec that fails with the flag on gets one of these three treatments, named in the
     pull request.
7. **Docs.** Expand the phase 2 preview note into the full feature description in
   `docs/configuration.md`; update `docs/dispatch-and-backlog.md` ("Resolve missing repository trust
   for autopilot": a folder grant covers it; the Dispatch card), `docs/headless-mode.md` ("Workflow
   trust": not the same as Trusted folders), `docs/setup-guide.html` (Trust section) and
   `docs/setup.md` (Repositories and the offer card). Do not edit `CHANGELOG.md`.

## 6. Data, API and compatibility

New installs gain folder entries in three existing allowlists and the `trustedFoldersOffer` row.
Upgrades gain nothing until the operator answers the card, then that row. Turning the flag off
later hides the surfaces but, by `docs/feature-flags.md`, deletes no grants: seeded folder entries
keep covering their repositories until removed in Trust.

## 7. Tests and verification

- Unit: seeding on a fresh database with a temp home holding `~/code` and `~/workspace` (both
  seeded), with only one, with a default that is a repository (skipped), with an environment-managed
  index (nothing seeded), and on an existing database (nothing). Every fresh database gets the
  `trustedFoldersOffer` row, the environment-managed one included; an existing database does not.
- Unit (in-process routes): the offer is shown on an existing database whose default folder holds
  a repository; hidden on a fresh database, including after its seeded folders are revoked; hidden
  once any folder is trusted. **Trust selected folders** trusts only listed paths and marks the
  offer done; **Not now** marks it done; a refused trust leaves it pending. Render test for the card.
- Playwright `e2e/specs/trusted-folders-defaults.spec.ts`. Every describe uses
  `MC_E2E_USE_REPO_INDEX_DEFAULTS=1` and sets no flag, which is the default-on check:
  - Fresh install: the workspace is already trusted in Trust with no click, and Setup shows no
    offer card. After stopping trust in the workspace in Trust, Setup still shows no card.
  - Upgraded install: stop trusting the workspace in Trust, then `daemon.shutdown()`, delete the
    `trustedFoldersOffer` row with `withDaemonDb`, and `daemon.restart()`, as
    `inspector-defaults.spec.ts` does. Setup shows the card; **Trust selected folders** trusts the
    workspace, and the card does not return after a reload.
  - The same upgraded setup with **Not now**: nothing is trusted, and the card does not return after
    a reload.
- The specs in step 6 pass in CI with the treatment listed for each; run them locally only as
  focused specs.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.

## 8. Merge and exit criteria

Fresh installs are seeded and never see the offer, upgrades are offered and never applied, the
flag is default-on, every spec in step 6 has its listed treatment, docs match, and CI is green.

## 9. Downstream handoff

Phase 7 deletes the flag after a release has shipped this stage. It relies on every gate being
reachable through `TRUSTED_FOLDERS_FLAG_ID`, so phase 7's typecheck finds them all, and on step 6
naming every spec pinned off, so phase 7 can delete or rewrite each.

## 10. Cross-phase audit

- Against phase 2: seeding reuses its validation and writes the same lists; the offer routes join
  its router module.
- Against phase 3: the card reuses the folder-group copy, and phase 3's flag-off case already pins
  the flag off.
- Against phase 4: default-on makes the Dispatch card the default; step 6 pins
  `dispatch-live-delivery-trust-link` off.
- Against phase 5: upgrades show no tags by themselves because `repoIndex.firstSeen` starts empty.
