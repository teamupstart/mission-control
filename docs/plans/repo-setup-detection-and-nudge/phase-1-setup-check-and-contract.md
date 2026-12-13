# Phase 1: Setup check, state and contract (FR-03 phase 3a)

Source: [plan.md](plan.md) sections 4.1, 4.2, 4.5, 4.8 and 5; index: [phased-plan.md](phased-plan.md). Builder: Jordan. Target merge: 2026-12-16.

## 1. Outcome

The `repository-files` gatherer gains an entry point that answers, for any repository, whether it has run setup, with no model call and no network, and Jordan's on-demand triggers call it (D1). Mission Control remembers each repository's "Not now", "Never" and open setup task. Every shape the later phases consume lands here unchanged, so phases 2, 3 and 4 can start the day this merges. Nothing user-visible changes with the `repo-setup` flag off.

## 2. Entry criteria and dependencies

- The planning pull request has merged (this file, `plan.md` and `phased-plan.md` are on `main`).
- No implementation phase precedes this one.

## 3. Scope and non-goals

In scope: the `repo-setup` preview flag; `src/shared/repo-setup.ts`; `checkRepositorySetup` in `src/server/shaping/builtin/repository-files.ts`, with the tree helpers moved to `src/server/util/git-tree.ts`; `src/server/repo-setup/state.ts`; the `repo_setup_prompts` migration; `GET /api/repos/setup`, `POST /api/repos/setup` (`later`, `never`, `reset`) and `GET /api/repos/setup/never`; the `repo_setup_changed` event; the registration answer's `repoSetup` block; `POST /dispatch/repo-setup` (`later`, `never`); test fakes; `docs/repo-setup.md` and the gatherer section of `docs/task-shaping.md`.

Not here: filing the setup task and the `start` choice (phase 2), any dashboard component (phase 3), any `src/modv2/` file (phase 4), any change to the gatherer's shaping behavior (`callRepositoryFiles`, its options and its reply), and producing `facts-stale` (declared only, D6).

## 4. Repository findings and inherited contracts

- `insideWorkTree()` (`src/server/repos.ts`) answers `worktree`, `not-worktree` or `unknown`; `resolveRepoRoot` counts a bare repository, so use `insideWorkTree`. `mainRepoRoot` is in `src/server/util/git.ts`.
- `sourceRef()` (`src/server/diff.ts`) resolves the default ref locally with no network. It returns null for a repository with no commit, and for one with no `origin/HEAD`, `main` or `master`; the check then reads `HEAD`, or answers `needed` with every presence reason when there is no commit (plan 4.1 step 2).
- `gitTreeEntries` and `gitBlobPrefix` in `src/server/standards.ts` are module-private. Move them to `src/server/util/git-tree.ts`, imported by `standards.ts` and the gatherer, rather than copying them.
- The gatherer module (`src/server/shaping/builtin/repository-files.ts`) owns `parseFacts`, `REPOSITORY_FACTS_MAX_BYTES` and the skip vocabulary. The setup check is added to this module so it uses them directly (FR-03 section 8 places the check in this gatherer). Its existing tests are in `test/shaping-builtin-repository-files.test.ts`.
- `registerSessionHandler` (`src/server/home-dispatch/sessions.ts`) builds the answer from additive optional blocks (`trust`, `global`). The v2 launcher waits about 1.5 s for this answer (`MENU_WAIT_MS`), so the check here must never delay it noticeably.
- A `/dispatch` route needs an entry in `HOME_DISPATCH_ROUTES` (`src/shared/home-dispatch.ts`), a delegating registration in `src/server/home-dispatch/routes.ts`, the repository from `requireHomeSession`, and updates to `test/home-dispatch-routes.test.ts` (route count), `test/fixtures/route-surface.json` (regenerate with `MISSION_UPDATE_ROUTE_SURFACE=1`) and `test/home-dispatch-schema-table.test.ts`. A flag id containing `headless` or `dispatch` fails the route test.
- `ServerEvent` (`src/shared/types.ts`) is handled exhaustively in `src/web/useEventStream.ts`; a new event also needs a `LINE_INPUT_EVENTS` decision (`src/server/registry.ts`, `docs/agent-guides/change-contracts.md`).
- The `attention_snoozes` table is the precedent for a "hidden until" row on the daemon's clock.

## 5. Implementation steps

1. **Flag.** Register `repo-setup` ("Agent setup prompts") as a preview flag in `src/shared/feature-flag-registry.ts`, with its row in `docs/feature-flags.md`.
2. **Contract commit** (its own `contract:` commit). `src/shared/repo-setup.ts`, browser safe:
   - `REPO_SETUP_FLAG_ID`, `REPO_SETUP_REASONS` (`no-agents-md`, `no-repo-facts`, `repo-facts-invalid`, `no-memory-index`, `facts-stale`, append-only), `REPO_SETUP_CHOICES` (`start`, `later`, `never`, `reset`), `REPO_SETUP_QUIET_MS` (7 days), `REPO_SETUP_PR_MARKER` (`mission-control-agent-setup`), `REPO_SETUP_TASK_LABEL` (`agent-setup`).
   - Zod schemas: `RepoSetupCheckSchema`, `RepoSetupViewSchema` (plan 4.2), `RepoSetupChoiceRequestSchema` (`{ repoRoot, choice }`), `RepoSetupChoiceAnswerSchema` (`{ view, outcome, receipt, task? }`), `RepoSetupRefusalSchema` (`{ error, kind: "set-up" | "open-pr" | "no-commits" | "unavailable", url?, task?, receipt }`, for 409 and, with `unavailable`, for 503), `RepoSetupNeverListSchema`, `HomeRepoSetupRequestSchema` (`{ sessionId, choice: "start" | "later" | "never" }`), `HomeRepoSetupAnswerSchema`, and `RepoSetupRegistrationBlockSchema` (`{ repoName, reasons, line }`).
   - `outcome` is `filed`, `existing` or `recorded`.
   - `repoSetupCopy({ repoName, reasons })` returns `{ line, start, later, never }`, with `line` at most 72 columns.
   - `repoSetupReceipt(...)` returns one receipt sentence for each outcome and refusal (filed, existing, later, never, set-up, open-pr, no-commits, unavailable); a receipt names the task when one was filed and its launch refused, and the hold when a filed task was left in the backlog.
   - Add `repoSetup: RepoSetupRegistrationBlockSchema.optional()` to the registration answer schema in `src/shared/home-dispatch.ts`. Copy follows plan 4.7.
3. **Check, in the gatherer.** Add `checkRepositorySetup(repoRoot, { signal })` to `src/server/shaping/builtin/repository-files.ts` beside `callRepositoryFiles`, exactly as plan 4.1. It uses the module's `parseFacts` and `REPOSITORY_FACTS_MAX_BYTES` and the tree helpers moved to `src/server/util/git-tree.ts`. Cache by `(root, baseOid)`, at most 256 entries. Every git call has a deadline and honors the signal. `callRepositoryFiles`, the gatherer's options and its reply stay as they are.
4. **Migration.** Create `repo_setup_prompts` and the append-only `repo_setup_tasks` (plan 4.2) beside their upgrade path at the next schema number, and bump `CURRENT_DATABASE_SCHEMA_VERSION`.
5. **State and view.** `src/server/repo-setup/state.ts`: read and write the row (key `mainRepoRoot`), and call the gatherer's `checkRepositorySetup` and fold its answer plus the row into `RepoSetupView` with `show` and `hiddenBecause` in the plan's order. Add `isRepoSetupTask(taskId)` (the task has a `repo_setup_tasks` row) and `openPreviousSetupRun(repoRoot, { launching? })`, which reads the repository's `repo_setup_tasks` rows and answers `{ openTask, candidates }`. `openTask` is the newest setup task not done, cancelled or failed, leaving out `launching`. `candidates` are the recorded, unmerged pull request URLs of every setup task for the repository, `launching` included, from a new reader, `unmergedPrUrlsForTask(taskId)` in `src/server/db.ts`: every URL on the task's current and historical bindings that no binding records as merged. `primaryRepoPrForTask` is not used, because it returns one URL and prefers a merged one. The view hides with `task-open` only on an `openTask`, which is `prompt.setupTask`: the record reads a pull request closed unmerged as `open`, so a recorded URL is only a candidate, which phase 2 confirms against GitHub. `openPreviousSetupRun` makes no network call. Phase 2's full lookup, `findPreviousSetupRun`, and its Pull Request stage check read the record only through these two functions. Phase 2 writes `repo_setup_tasks`; here it is only read.
6. **Routes.** In `src/server/routes.ts`, behind `requireFeature(REPO_SETUP_FLAG_ID)`, parse every body and query through `parseBody` and the shared schemas. Each write emits `repo_setup_changed { repoRoot }`.
   - `GET /api/repos/setup?repo=`.
   - `POST /api/repos/setup` for `later`, `never` and `reset`; `start` answers 503 `{ kind: "unavailable", receipt }` in the refusal shape until phase 2.
   - `GET /api/repos/setup/never`.
7. **Event.** Add `repo_setup_changed` to `ServerEvent` and its exhaustive case in `useEventStream.ts`. Expose it as a signal phase 3 can subscribe to; here it does nothing else in the browser.
8. **Registration block.** In `registerSessionHandler`, when the flag is on and the session `created` its row with source `startup`, `interactive` and `beforeFirstPrompt`, compute the view for `repoRoot` with a 500 ms budget. Attach `repoSetup` only when `show` is true. A timeout or error omits the block and never fails registration.
9. **Home route.** Add `POST /dispatch/repo-setup` to `HOME_DISPATCH_ROUTES` and `routes.ts`, with its handler in `src/server/home-dispatch/repo-setup.ts`. The repository comes from `requireHomeSession`. `later` and `never` record state and answer `{ choice, outcome: "recorded", receipt }`. `start` answers 503 until phase 2. With the flag off it answers 404 `{ feature: "repo-setup" }`.
10. **Standards reader.** Point `src/server/standards.ts` at the moved tree helpers, with no change to what it reads or returns.
11. **Fakes.** Add registration answers with and without `repoSetup` to `test/helpers/home-dispatch-fakes.ts` for phase 4.
12. **Docs.** Write `docs/repo-setup.md` (the check, the state, the routes, the contract), and add the setup check to "The built-in gatherer" in `docs/task-shaping.md`. Link `docs/repo-setup.md` from `docs/README.md`, `docs/repository-memory.md`, `docs/headless-mode.md` and `docs/feature-flags.md`.

## 6. Data, API and compatibility

- Additive only. An older v2 mod ignores the new optional block; an older daemon omits it. The route table grows by one entry.
- The migration creates an empty table; downgrade leaves it unread.
- `facts-stale` is in the tuple but never produced (D6).
- The gatherer's shaping behavior and the standards reader do not change; moving the tree helpers is a refactor.

## 7. Tests and verification

- `test/shaping-builtin-repository-files-setup-check.test.ts`, in `tempDir` repositories built with `git init` and commits:
  - each reason on its own;
  - an invalid facts file, a valid one and a complete repository;
  - a file only on a feature branch, and an uncommitted file;
  - a plain directory, a bare repository and an unanswered git (injected runner), all `not-applicable`;
  - a repository with no commits (`needed`, every presence reason, null `ref` and `baseOid`), and one whose only branch is `trunk` with no remote (read at `HEAD`);
  - an `AGENTS.md` symlink to `CLAUDE.md`, and a symlinked memory index (refused);
  - a linked worktree sharing its main checkout's key.
- The existing gatherer tests (`test/shaping-builtin-repository-files.test.ts`) and the standards reader's tests pass unchanged.
- `test/repo-setup-state.test.ts`: `later` expiry on a faked clock, `never` and `reset`, `hiddenBecause` order, an open setup task, a cancelled setup task with a recorded pull request, which does not hide the nudge and is returned as a candidate, `isRepoSetupTask` for an older setup task after a newer one was filed, and `launching`, which leaves out that task's open status and keeps its recorded pull request among the candidates; `unmergedPrUrlsForTask` for a task with an earlier merged binding and a current open pull request, which keeps the open URL.
- `test/repo-setup-routes.test.ts`: the three `/api` routes, flag-off 404, and invalid bodies 400.
- Migration upgrade test on a fresh and an upgraded database.
- `test/home-dispatch-sessions.test.ts` gains the registration block cases, including the 500 ms budget. The route, route-surface and schema-table tests are updated.
- `e2e/specs/repo-setup-flag.spec.ts`: turn the flag on in Settings > Feature flags and read `GET /api/repos/setup` for a fixture repository. Fake agents, no model tokens.
- Commands: `node --test --import ./test/setup-state.mjs --import tsx <each new or changed test file>`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, and the one new Playwright spec with `npx playwright test e2e/specs/repo-setup-flag.spec.ts`. CI runs the full suites.

## 8. Merge and exit criteria

All exit criteria in plan section 6.1, plus: the contract commit is separate and reviewable on its own; flag off changes no existing route, event or answer.

## 9. Downstream handoff

- Phases 2, 3 and 4 may rely on every name and shape in step 2, the gatherer's `checkRepositorySetup` (step 3), the routes in steps 6 and 9, the event in step 7, and the registration conditions in step 8.
- After merge, `src/shared/repo-setup.ts` changes only additively, each change in its own `contract:` commit.
- Phase 2 owns `start` on both routes and the writes to `repo_setup_tasks`, and uses `isRepoSetupTask` and `openPreviousSetupRun` rather than a second reading of the record. Phase 3 owns every browser use of the event and the views. Phase 4 owns every `src/modv2/` change.

## 10. Cross-phase audit record

- 2026-12-12, phasing: the receipt sentences moved into this phase's `repoSetupReceipt`. Phases 3 and 4 then show the same words, and phase 2 adds only the task title.
- 2026-12-12, phasing: `POST /api/repos/setup` answers `{ view, outcome, receipt, task? }`, not a bare view, so phase 3 can show the filed task (plan 4.2 updated).
- 2026-12-12, phasing: `GET /api/repos/setup/never` added here, so phase 3 stays browser-only.
- 2026-12-12, phasing: the registration check has a 500 ms budget because the launcher waits about 1.5 s for the answer.
- 2026-12-13, Plan Validation repair rounds 1, 2, 4 and 5 and the revision 5 correction, each recorded in `phased-plan.md` section 2 and carried by the steps above:
  - the check is `checkRepositorySetup`, in the repository-files gatherer (step 3);
  - a checkout with no default-branch ref is read at `HEAD`, and one with no commit is `needed`, with the `no-commits` refusal (steps 2 and 3);
  - the append-only `repo_setup_tasks` gives each setup task one identity (`isRepoSetupTask`);
  - `openPreviousSetupRun` is the local record reader: it returns recorded pull requests, from `unmergedPrUrlsForTask`, as candidates and takes `launching` (step 5);
  - one refusal shape covers 409 and 503 (`unavailable`) and may carry `task`, a receipt names a hold, and this phase alone defines `REPO_SETUP_PR_MARKER` (step 2).
