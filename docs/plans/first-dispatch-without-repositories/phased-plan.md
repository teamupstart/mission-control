# First dispatch without repositories: phased implementation

Source plan: [plan.md](plan.md) (revision 5: the approved revision 3 design with GitHub Inspector's round 1 fixes). Every phase below is one mergeable pull request in
this repository (`mission-control`). No phase touches another repository. Phase files cite
`main` at `b24324575`.

## Incorporated human decisions

From review `2b2accfa-8c2b-4379-9476-1eb18fccea9e` (2026-12-12) and Jordan's D3 answer of
2026-12-15:

- **D1:** option C (first-run card) with option B's slug or URL field first, then option A's
  GitHub list in the picker, then option E (`mctl clone`) for headless mode. Not option D.
- **D2:** the GitHub CLI is the only GitHub client; `gh auth login --web` becomes one click.
- **D3:** a user-configured clone folder (`repoClone.directory`). Until saved, the suggestion is
  the folder that directly holds the most checkouts (ties to the shallower folder), or, with
  nothing indexed, the first default indexed directory that exists, otherwise `~/code`. Saved on
  first confirmation; a required selection on the first-run card; shown with a change control in
  the picker and `mctl clone`. Layout `<folder>/<name>`, `<owner>-<name>` on a collision, one
  folder for every owner.
- **D4:** an inline trust box at clone time, ticked when the owner is the signed-in account or one
  of its organizations, unticked otherwise; a trusted folder covers a clone without asking.
  Never YOLO merges.
- **D5:** the first-run flow shows only while no repository is indexed.
- **D6:** empty states, clone service, card, picker, `mctl clone`, default-on, retire.
- **D7:** the agent-trust path is its own task (**Operator-only trust writes: agents must not
  grant trust with the harness token**); this plan's clone route is operator-only from its first
  pull request.
- **DP1** (Jordan's approval of revision 3, review `aca028fd-5123-4a81-9bd0-58d5d9e376fb`, chose the recommended option, which the phases implement): a caller
  identified as an agent or a CLI may clone with `trust: "none"` only; `mctl clone --trust` grants
  through the call `mctl trust` already makes.

## Findings that shape the phases

- **Pixel's plan has shipped** (#2232, #2236, #2241, #2249, #2273, #2284, #2324). `trustFolder`
  (`src/server/trust/folders.ts:158`) validates, indexes when needed and writes the three
  `TRUSTED_FOLDER_GRANTS` lists; `trustRepository` (`:366`) writes one repository's grants. The
  `trusted-folders` flag is `default-on` (`src/shared/feature-flag-registry.ts:604-611`). No phase
  adds an allowlist writer. **Decision recorded:** revision 2's "shared append helper" and its
  per-repository fallback before Pixel landed are dropped.
- **Dispatch already has Pixel's `DispatchTrustCard`** (`src/web/components/DispatchTrustCard.tsx`,
  used at `DispatchModal.tsx:4367-4378`). It owns the Live-delivery refusal; the form cannot know a
  workflow's delivery mode before submit (`WorkflowSummary`, `src/shared/workflow.ts:4237`).
- **`/api` writes carry no credential:** `requireLoopback` checks only `Host`
  (`src/server/routes.ts:2121-2125`); `sessionControlCallerRefusal`
  (`src/server/session-control.ts:149`) marks a request as an agent's only when it carries
  `x-harness-token`, a scout credential or the agent actor header. The caller rule (phase 2) is
  therefore a convention against Mission Control's own agent and CLI clients until the security
  task lands. **Decision recorded:** phases state this rather than claim a boundary.
- **`mctl` always sends the harness token** (`src/cli/daemon-call.ts:64`), hence DP1.
- **No clone or GitHub listing code exists;** `run()` buffers output (`src/server/util/exec.ts:202`),
  so cloning needs a streaming spawn through `executableLocator.resolveCommand`
  (`src/server/executables/locator.ts:405`).
- **Existing seams to reuse:** `parseGitHubRemoteUrl` (`src/shared/github-repository.mjs:24`),
  `checkoutGitHubOrigin` (`src/server/github/repository.ts:51`), `setRepoIndexConfig`
  (`src/server/repo-index.ts:35`), `invalidateReposCache` (`src/server/repos.ts`),
  `useIndexedRepos` (`src/web/useIndexedRepos.ts`), `classifyGitHubSsoRefusal`
  (`src/shared/github-sso.mjs:31`), Setup row anchors (`setupRowAnchor`,
  `src/shared/setup-catalog.ts:1077`) and the settings jump (`src/web/App.tsx:1117-1125`).
- **A new `ServerEvent`** touches `src/shared/types.ts` (union at `:4164`), `src/server/sse.ts`,
  `src/server/registry.ts`, `src/web/useEventStream.ts` and `src/web/lib/api.ts`, as
  `repo_index_changed` does.
- **The e2e fake `gh`** is generated in `e2e/fixtures/fake-agents.ts` and dispatches on the
  command prefix (`auth status`, `repo view`, `api graphql`); phases 3 to 5 extend it rather than
  add a second fake.

## Sizing

Estimated non-test implementation lines, all layers: **2,450 to 3,600.**

| Phase | Estimate | Main cost |
|---|---|---|
| 1 | 150 to 250 | reference parser, four copy and link changes, banner anchor |
| 2 | 650 to 900 | clone jobs, streaming spawn, resolve, config and suggestion, caller rule, event, setting |
| 3 | 500 to 700 | card in two places, clone row and jobs hook, trust box, notice, gh sign-in |
| 4 | 300 to 450 | resolve row in the Repo field, Clone and dispatch, Add to backlog after clone |
| 5 | 450 to 650 | listing and search route with cache and budget, grouped combobox |
| 6 | 250 to 400 | `mctl clone`, setup step, headless refusal copy |
| 7 | 100 to 200 | stage change, default-behaviour tests, docs |
| 8 | net removal | flag gates and off paths |

Why not fewer phases: phase 1 ships alone without a flag by decision (D6). Phase 2 owns the clone
safety contract (G1 to G4, the caller rule, cleanup) and is reviewable alone; merged with phase 3
it would be 1,150 to 1,600 lines across daemon and UI. Phase 4 adds option B to every user's
picker, a different surface from phase 3's first-run card. Phase 5 (option A) carries its own
daemon route and scale budget; combined with phase 4 it would pass 750 to 1,100 lines, and phase 4
is the clone row phase 5 feeds into. Phase 6 is a different client (the CLI). Phases 7 and 8 are
the second and third flag pull requests `docs/feature-flags.md` requires.

## Phases

| # | Phase | Direct prerequisites | Scheduled |
|---|---|---|---|
| 1 | [Honest empty states](phase-1-honest-empty-states.md) | none | yes |
| 2 | [Clone service](phase-2-clone-service.md) | 1 | yes |
| 3 | [First-run card](phase-3-first-run-card.md) | 2 | yes |
| 4 | [Clone from the Repo field](phase-4-clone-from-the-repo-field.md) | 3 | yes |
| 5 | [GitHub group in the picker](phase-5-github-group-in-the-picker.md) | 4 | yes |
| 6 | [`mctl clone`](phase-6-mctl-clone.md) | 2 | yes |
| 7 | [Default-on and docs](phase-7-default-on-and-docs.md) | 5, 6 | yes |
| 8 | [Retire the flag](phase-8-retire-the-flag.md) | 7, plus a release | no, see below |

Every scheduled task also depends on this planning session, so none starts before the plan
merges. **Decision recorded:** phase 8 is written but not scheduled, because
`docs/feature-flags.md` requires a release at default-on first and a task would start the moment
phase 7 merges.

```mermaid
flowchart LR
  P1[1 Honest empty states] --> P2[2 Clone service]
  P2 --> P3[3 First-run card]
  P2 --> P6[6 mctl clone]
  P3 --> P4[4 Clone from the Repo field]
  P4 --> P5[5 GitHub group]
  P5 --> P7[7 Default-on and docs]
  P6 --> P7
  P7 -.->|after a release| P8[8 Retire the flag]
```

Concurrency: 6 runs alongside 3, 4 and 5 once 2 merges: it touches only
`src/cli/`, `src/server/home-dispatch/drafts.ts` and `docs/headless-mode.md`. 1 and 2 are serial
because phase 2's server-side resolve parses through phase 1's reference parser (G1). 3, 4 and 5
are serial because each edits `DispatchModal.tsx` and builds on the previous phase's component.

Merge order: 1; 2; then 3, 4 and 5 in that order; 6 any time after 2; then 7.

## Cross-phase contracts

- **Reference parser** (phase 1): `parseGitHubRepositoryReference(text)` in
  `src/shared/github-repository.mjs`, returning `{ owner, repo }` (the module's `GitHubRepositoryIdentity`, the shape
  `parseGitHubRemoteUrl` returns) or `null`, browser-safe. Every
  later surface parses through it; none parses URLs itself.
- **Flag** (phase 2): `REPOSITORY_CLONE_FLAG_ID = "repository-clone"`, label "Clone repositories
  from GitHub", stage `preview`, moved to `default-on` in phase 7, retired in phase 8. Every route
  and surface from phases 2 to 6 is gated. Phase 1 is not.
- **Contracts module** (phase 2): `src/shared/repo-clone.ts` with `RepoCloneTrust`
  (`"none" | "repository" | "folder"`), `RepoCloneResolveSchema`, `RepoCloneResolution`,
  `RepoCloneStartSchema`, `RepoCloneJob` and its `state`
  (`queued | resolving | cloning | finishing | done | failed | cancelled | interrupted`),
  `RepoCloneConfigView` (`directory`, `suggested`, `source`, `indexManagedBy`) and the pure
  `suggestCloneDirectory`. Later phases add fields only.
- **Routes** (phase 2), behind the flag: `GET` and `PUT /api/repos/clone/config`,
  `POST /api/repos/clone/resolve`, `POST /api/repos/clone`, `GET /api/repos/clones`,
  `POST /api/repos/clones/:id/cancel`. Phase 5 adds `GET /api/github/repositories`.
- **Caller rule** (phase 2): requests `sessionControlCallerRefusal` marks as non-operator may
  resolve, list and start clones with `trust: "none"` only, and may not `PUT` the config.
- **Event** (phase 2): `repo_clone_changed { id }`, content-free, plus `invalidateReposCache` on
  success. No other new event.
- **Setting** (phase 2): `repoClone.directory`, protected (`operatorSetting`), empty until
  confirmed, with the searchable control `repository-clone-folder` at
  `setup/repositories-clone-folder`, which phase 3 draws in Setup > Repositories.
- **Browser pieces** (phase 3): `useCloneJobs()` in `src/web/useCloneJobs.ts` and `CloneJobRow`
  in `src/web/components/CloneJobRow.tsx`; phases 4 and 5 reuse them and add no second row.
- **Client helpers** (phase 2) in `src/web/lib/api.ts`: `fetchCloneConfig`, `saveCloneDirectory`,
  `resolveClone`, `startClone`, `fetchCloneJobs`, `cancelClone`. Phase 5 adds
  `fetchGitHubRepositories`.

## Final verification

After phase 7, on a fresh install with no checkouts and `gh` signed in (fixture daemon, fake
`gh`): the empty Dispatch shows the first-run card; cloning `owner/name` with the card's
suggested folder confirmed clones into `<folder>/<name>`, indexes it, trusts the folder, and the
default ship dispatch is accepted. On an install with repositories the card never shows, the Repo
field resolves a typed slug, and the GitHub group lists recent repositories after one GitHub call.
`mctl clone owner/name` in a fixture home clones without trust and grants Workflows trust only
with `--trust`. Each phase's own Playwright spec and unit tests stay green in CI.
