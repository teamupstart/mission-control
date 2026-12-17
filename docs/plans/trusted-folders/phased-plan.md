# Trusted folders: phased implementation

Source plan: [plan.md](plan.md). Every phase below is one mergeable pull request in
this repository (`mission-control`). No phase touches another repository.

## Incorporated human decisions

From review `53af0559-4dc1-4ba6-afb8-a69dd6be6358` and Jordan's in-session answer on 2026-12-12
("go with your recommendations"):

- A trusted folder grants Foreman, Workflows and GitHub Inspector (the Add repositories set), never
  YOLO merges. Coverage is nested at any depth.
- New installs trust every default indexed directory that exists, silently. Existing installs get
  a one-time offer, as a Setup card; nothing is applied on upgrade.
- A repository newly seen in a trusted folder gets only a "new" tag in Trust.
- The setting is **Trusted folders**, key `trust.folders`.
- Design B + C: folder groups with a switch in Add repositories; a typed folder path trusts and
  indexes it; each trusted folder is one collapsible matrix row (collapsed by default, nested
  repositories, remove button); a Dispatch card only when missing trust would block or hold the
  task, with **Trust ~/x (N repositories)** and **Trust only this repository** in place of the
  **Grant it in Trust** link.
- Phase order: stale-list fix, daemon, Trust UI, new-arrival tag, defaults and default-on, retire
  the flag. The Dispatch card is its own phase after the Trust UI.

## Findings that shape the phases

- Every gate uses one prefix matcher (`src/shared/allowlist.ts:20-27,94-100`), so a folder entry
  in an allowlist already covers nested repositories. No phase changes the matcher.
- The allowlist stores are synchronous and the daemon is the only writer:
  `setForemanConfig` (`src/server/foreman/config.ts:145`), `patchWorkflowPolicy`
  (`src/server/workflows/config.ts:175`), `setInspectorConfig` (`src/server/inspector/config.ts:37`).
  Their post-save effects are closures in `buildApp` (`routes.ts:3044-3052`, `:8499-8510`,
  `:8813-8825`), so a sub-router receives them as dependencies.
- Allowlists hold at most 500 entries (`REPO_ALLOWLIST_MAX`, `src/shared/protocol.ts:2545`).
- Flags: `featureEnabled` and `requireFeature` (`src/server/feature-flags/index.ts:63-86`),
  `useFeatureFlag` (`src/web/useFeatureFlag.ts:6`).
- `settings_config_changed` (`registry.emitSettingsConfigChanged`, `registry.ts:2144`) makes the
  Foreman, Inspector and Workflows hooks re-read at once; otherwise they poll every 4 to 5 s.
- The dispatch form learns of the Live-delivery block only from the POST refusal
  (`DispatchModal.tsx:2904-2909`, `:3953-3971`); it has no Foreman allowlist today.
- Only a fresh database is distinguishable at creation (`createAppConfig`, `db.ts:586-605`).
- The settings-search test needs every control's anchor rendered by a panel
  (`test/settings-search.test.ts:207-235`), so the search control lands with the UI (phase 3).
- **Decision recorded:** the plan's broad-folder rule is enforced when an entry is saved. An entry
  the folder routes write stores the resolved path, so it cannot widen later. The existing
  allowlist writers store entries as given and gain only the save-time refusal; a broad folder
  entry saved before it is flagged `unsafe` in the folder view rather than ignored when read.
- **Decision recorded:** `trust.folders` is protected like the allowlist keys: findable, refused to
  sessions for reads and writes.
- **Decision recorded:** a fresh install marks the existing-install offer as done in its own
  app-config row, written in `createAppConfig`'s fresh branch like the Workflows row
  (`db.ts:585-606`). It does not go in the `ui` record: `getUiConfig` migrates any stored record
  (`src/server/ui-config.ts:155-172`), and `migrateAnnouncedTours` (`:123-127`) reads a record
  without `announcedTours` as one from an older build, so a `ui` row written at creation would owe
  a fresh install every announced tour.
- **Decision recorded:** phase 7 (retire the flag) is written but not scheduled.
  `docs/feature-flags.md` requires a release at default-on first; a task would start the moment
  phase 6 merges.

## Sizing

Estimated non-test implementation lines, all layers: **1,500 to 2,450**.

| Phase | Estimate | Main cost |
|---|---|---|
| 1 | 40 to 90 | one hook, one panel change, one doc line |
| 2 | 350 to 550 | route family, validation, three allowlist writes, index coupling, client helpers |
| 3 | 500 to 800 | grouped Add pane, folder rows, coverage-aware trust helpers, confirmation |
| 4 | 200 to 350 | dispatch card, pre-flight autopilot check, per-repository trust route |
| 5 | 150 to 250 | first-seen tracking, acknowledgement, tags |
| 6 | 250 to 400 | seeding and marker, offer routes and Setup card, stage change, spec updates, docs |
| 7 | net removal | flag gates and off paths |

Why not fewer phases: phase 1 is a reported defect that ships alone by decision. Phase 2 owns the
trust-safety contract (validation, refusals, protected key) and is reviewable on its own; merged
with phase 3 it would be 850 to 1,350 lines across daemon and UI. Phase 4 is a different surface
with its own refusal flows and runs alongside phase 3. Phase 5 adds daemon persistence that phase 3
does not need, and keeps the largest phase from growing further. Phases 6 and 7 are the second and
third flag pull requests that `docs/feature-flags.md` requires.

## Phases

| # | Phase | Direct prerequisites | Scheduled |
|---|---|---|---|
| 1 | [Fresh Add repositories list](phase-1-fresh-add-repositories-list.md) | none | yes |
| 2 | [Trusted-folder daemon](phase-2-trusted-folder-daemon.md) | none | yes |
| 3 | [Trust pane folders](phase-3-trust-pane-folders.md) | 1, 2 | yes |
| 4 | [Dispatch trust card](phase-4-dispatch-trust-card.md) | 2 | yes |
| 5 | [New-arrival tag](phase-5-new-arrival-tag.md) | 3 | yes |
| 6 | [Defaults and default-on](phase-6-defaults-and-default-on.md) | 4, 5 | yes |
| 7 | [Retire the flag](phase-7-retire-the-flag.md) | 6, plus a release | no, see above |

Every scheduled task also depends on this planning session, so none starts before the plan merges.

```mermaid
flowchart LR
  P1[1 Fresh list] --> P3[3 Trust pane folders]
  P2[2 Daemon] --> P3
  P2 --> P4[4 Dispatch card]
  P3 --> P5[5 New-arrival tag]
  P4 --> P6[6 Defaults and default-on]
  P5 --> P6
  P6 -.->|after a release| P7[7 Retire flag]
```

Concurrency: 1 and 2 can run together; 3 and 4 can run together. Merge order inside each pair does
not matter: 1 touches `TrustPanel.tsx` and a new hook, 2 touches the daemon, `src/shared`,
`src/web/lib/api.ts` and `src/web/lib/trust.ts`; 3 owns the Trust pane, 4 owns the dispatch form.

## Cross-phase contracts

- **Flag** `trusted-folders` (`TRUSTED_FOLDERS_FLAG_ID`), added in phase 2 at stage `preview`,
  moved to `default-on` in phase 6, retired in phase 7. Every route and surface below is gated.
- **Grant set** `TRUSTED_FOLDER_GRANTS = ["foreman", "workflows", "inspector"]` and the helper
  `indexedRootFor(repo, roots)` in `src/shared/trusted-folders.ts` (phase 2). `DEFAULT_ADD_GRANTS` in `src/web/lib/trust.ts` becomes
  an alias of it, so the two can never drift.
- **Routes** (phase 2): `GET`, `POST` and `DELETE /api/trust/folders`. Phase 4 adds
  `POST /api/trust/repositories` and phase 6 adds `GET` and `POST /api/trust/folders/offer`, all
  in the same router module.
- **Allowlist writes** (phase 2): every new entry, from every writer including phase 4's route,
  passes `broadAllowlistEntryRefusal`. Every write checks the 500-entry cap on each list it would
  change before changing any, so a refused write leaves all three lists as they were.
- **View shape** (phase 2): `TrustedFoldersView { folders: TrustedFolderView[]; indexManagedBy }`,
  `TrustedFolderView { path; displayPath; resolvedNow; drift; grants; indexed; coveredRepos;
  unsafe }`, `coveredRepos: { path: string; firstSeenAt: number | null }[]`. `firstSeenAt` is always
  null until phase 5 fills it; no phase changes the shape otherwise.
- **Client helpers** (phase 2) in `src/web/lib/api.ts`: `fetchTrustedFolders`, `trustFolder`,
  `untrustFolder`. Phase 4 adds `trustRepository`.
- **Index refresh hook** (phase 1): `useIndexedRepos(): { repos; revision }` in
  `src/web/useIndexedRepos.ts`, used by Trust in phases 1, 3 and 5; `revision` changes when a
  rescan finds a different list.
- **Events:** every trusted-folder write emits `settings_config_changed` for `foreman`,
  `workflows`, `inspector` and, when the index changed, `repoIndex`. No new `ServerEvent`.
- **Search control** `trusted-folders` (anchor `trust/folders`, category `trust`), phase 3.

## Final verification

After phase 6: on a fresh install with `~/code` present, the Foreman, Workflows and Inspector
allowlists hold `~/code`'s resolved path; a repository cloned into it is covered at once, appears
in Trust with a **new** tag on the next focus, and a Live-delivery dispatch to it is not refused.
On an upgraded install nothing is trusted until the Setup card is accepted. Each phase's own
Playwright spec stays green in CI.
