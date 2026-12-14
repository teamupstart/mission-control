# Repository setup: phased implementation

The implementation index for [the repository setup plan](plan.md). Each phase is one pull request to `main`, delivered by one Mission Control task that points at its phase file. File numbers are the build order; the plan's own names (FR-03 phases 3a, 2, 3b and 4) are kept beside them.

| Phase | Plan name | File | Builder | Target merge | Starts after | Merges after |
|---|---|---|---|---|---|---|
| 1. Setup check, state and contract | 3a | [phase-1-setup-check-and-contract.md](phase-1-setup-check-and-contract.md) | Jordan | 2026-12-16 | The planning pull request | The planning pull request |
| 2. Setup task | 2 | [phase-2-setup-task.md](phase-2-setup-task.md) | Jordan | 2026-12-18 | Phase 1 | Phase 1 |
| 3. Dashboard nudge | 3b | [phase-3-dashboard-nudge.md](phase-3-dashboard-nudge.md) | Jordan | 2026-12-22 | Phase 1 | Phase 2 |
| 4. CLI nudge | 4 | [phase-4-cli-nudge.md](phase-4-cli-nudge.md) | Ife | 2026-12-23 | Phase 1 | Phase 2 |

## 1. Source and decisions

- Source: `docs/plans/repo-setup-detection-and-nudge/plan.md`, managed plan `a6d193a9-cfda-4c6e-a929-de6a63e46143`. Revision 2 was approved as filed. Revision 3 recorded the decisions below, added the phase files, and was approved in review `68cf487e-b816-4cfb-8b50-cfa9c9542506`. Revisions 4 to 13 answer the Plan Validation workflow's repair rounds; section 2's rows that start "Repair round" record each change, and revision 7 rendered every page in full.
- Decisions D1 to D7, submitted on 2026-12-12 in review `c88741fd-72c6-4685-9d94-ad31dfd91a3b`, are in `plan.md` section 10, and the requirements in `plan.md` section 3. This index applies them unchanged: Ife builds phase 4 (D3), the cut order is 3a, 2, 3b, 4 (D4), and all four phases target about 2026-12-23 (D5).

## 2. What the repository showed during phasing

Read on `main` at `97de065a5`. Each finding is the reason for a choice in a phase file. The first four changed `plan.md` in revision 3; the rest came from the repair rounds.

| Finding | Consequence |
|---|---|
| Session blockers are cleared when a task ends, and the Pull Request stage's `readUnchangedRepository` proof counts a head already in the default branch as unchanged | Phase 2 checks in the `pull_request` session action (`src/server/workflows/manager.ts`) instead of after completion: a setup task past its base, on the default branch, with no recorded pull request, fails the stage with its reason (plan 4.3) |
| The Settings "never" list needs a read the plan did not name | Phase 1 adds `GET /api/repos/setup/never`, so phase 3 stays browser-only (plan 4.2) |
| A Start button needs the filed task and its receipt, not only the view | Phase 1's `POST /api/repos/setup` answers `{ view, outcome, receipt, task? }`, the same vocabulary as `/dispatch/repo-setup` (plan 4.2) |
| `mainRepoRoot` is in `src/server/util/git.ts` | Plan section 2 corrected |
| `gitTreeEntries` and `gitBlobPrefix` in `src/server/standards.ts` are private | Phase 1 moves them to `src/server/util/git-tree.ts`, imported by `standards.ts` and the gatherer, instead of copying them |
| The launcher waits about 1.5 s for the registration answer | Phase 1 gives the registration check a 500 ms budget and omits the block on timeout |
| Home dispatch's `fileTask` in `drafts.ts` is private, and the dashboard's `createTaskFromDispatch` repeats the same sequence | Phase 2 extracts one helper both callers share instead of a third copy |
| Shared code cannot render a skill invocation | Phase 2's `repoSetupTaskIntent` takes the rendered invocation from the server |
| Receipt wording is needed by both surfaces and both routes | Phase 1 owns `repoSetupReceipt`; no later phase writes its own wording |
| Repair round 1: the check belongs in the repository-files gatherer | `checkRepositorySetup` joins that module, on demand (plan 4.1) |
| Repair round 1: the previous-run check must not rest on the marker | Phase 2 also matches the record, the branch prefix and setup files (plan 4.3) |
| `primaryRepoPrForTask` reads a pull request closed unmerged as `open` | Revision 5: a recorded pull request is only a candidate that GitHub confirms (plan 4.2, 4.3) |
| Repair round 2: every previous run's open pull request must stop the task | Phase 2 matches any pull request that changes a setup file and rechecks at every launch (plan 4.3) |
| Repair round 2: a checkout missing setup files must be nudged, even with no commit | Phase 1 reads `HEAD` and answers `needed`; phase 2 refuses Start with `no-commits` (plan 4.1, 4.3) |
| Repair round 4: setup-task identity, the launching task's own pull request, refusal states, the marker owner, dismissal checks | `repo_setup_tasks` and `launching` (phase 1), the refusal table (plan 4.3), phase 1's marker, section 6 |
| Repair round 5: one name for two lookups, a merged-first pull request reader, no 503 shape, no push-step test | `findPreviousSetupRun` over `openPreviousSetupRun`, `unmergedPrUrlsForTask`, one refusal shape and the dashboard receipts, the push-target check (plan 4.2 to 4.4) |
| Repair round 6: the lookup's timing, receipt dismissal and the default-branch exit disagreed between files | The view stays local, and the full lookup runs at filing and before every launch (plan 4.2); receipts follow the status-notice rule by what they draw (plan 4.4, phase 3); plan 4.3 and 6.2 carry the stage check's full condition and its no-change exception |
| Repair round 7: a `ship` default without a Pull Request action, when each surface reflects a choice, and two phases editing the same docs | Setup tasks name their workflow explicitly (plan 4.3 step 6); a choice is stored at once, an open form refetches, and the next session reads it (plan 1, 4.5); section 4 gives each shared file's parts one owner |
| Repair round 8: a repeated Not now would extend the quiet period, Ask again cleared only `never_at`, the internal `existing` result had no route mapping, and two simultaneous Starts were unspecified | One rule for repeated choices and `reset` (plan 4.2); both routes serialize `existing` the same way (plan 4.3); the filer files one repository at a time (plan 4.3, phase 2) |

## 3. Size and phase count

Estimated non-test production lines across shared contracts, migrations, server code, browser code and mod code:

| Phase | Estimate | Main parts |
|---|---|---|
| 1 | 450 to 600 | Contract schemas and copy (about 150), the gatherer's setup check with tree and blob reads (about 140), migration, state and view fold (about 90), three `/api` routes, the home route and the registration block (about 120), event, flag, docs |
| 2 | 400 to 550 | Shared filing helper and filer (about 160), previous-run lookup over Mission Control's record and the four signals, with the launch recheck (about 140), intent builder (about 60), stage check (about 60), route wiring and docs |
| 3 | 350 to 500 | Note component and choices (about 200), Settings list (about 90), client functions, styles and docs |
| 4 | 250 to 400 | Row model (about 90), drawing and composition (about 80), choice posts and toasts (about 70), memory and docs |
| Total | 1,450 to 2,050 | Assumes the helpers named in each phase file are reused as found |

Why four phases and not fewer:

- **Phase 1 is the contract three builders need on the same day.** Merging it alone on 2026-12-16 lets phases 2, 3 and 4 run in parallel, which D5's date requires. Folded into phase 2 it would be 850 to 1,150 lines with two unrelated risk surfaces: git tree reads, and task filing with `gh`.
- **Phase 2 serves both nudges.** Folding it into phase 3 would make phase 4 wait on dashboard UI review, and would mix workflow-engine changes with a Playwright-tested UI.
- **Phase 4 has a different builder (D3), codebase (`src/modv2/`) and harness (engine tests).** Combining it with phase 3 would put one pull request across two owners.
- **No smaller phases.** Tests, docs and the migration stay with the behavior they support.

## 4. Dependency graph and order

```mermaid
flowchart LR
  P0[Planning pull request] --> P1[Phase 1: check, state, contract]
  P1 --> P2[Phase 2: setup task]
  P1 --> P3[Phase 3: dashboard nudge]
  P1 --> P4[Phase 4: CLI nudge]
  P2 -. merges before .-> P3
  P2 -. merges before .-> P4
```

- **Task dependencies** (what releases a task): phase 1 depends on the planning session; phases 2, 3 and 4 each depend on phase 1 and on the planning session.
- **Merge order** (stated in the phase files and in each pull request): 1, then 2, then 3 and 4 in either order. Phases 3 and 4 rebase onto phase 2 before merging, so their Start buttons file real tasks when they land. Until then the route answers 503 with the "unavailable" receipt, which both surfaces show like any refusal.
- **Concurrency:** phases 2, 3 and 4 build at the same time once phase 1 merges.
  - They change different files: phase 2 server and shared, phase 3 `src/web/`, phase 4 `src/modv2/`.
  - Shared files, each part with one owner: `src/shared/repo-setup.ts` (phase 1 creates it, phase 2 adds to it, phases 3 and 4 only read it); `docs/repo-setup.md` (phase 1 writes its check, state, routes and contract sections, phase 2 adds "The setup task", phase 3 adds "In the dashboard"); `docs/dispatch-and-backlog.md` (phase 2 alone adds the pointer); `docs/headless-mode.md` (phase 1 adds the link, phase 4 the start-up paragraph). A later phase adds only its own section, so concurrent pull requests touch different lines.
  - Phases 3 and 4 merge in either order.
- **If time forces a cut** (D4): phase 4 slips first, then phase 3. Phases 1 and 2 stand alone, and phase 3 stands without phase 4.

## 5. Cross-phase contracts

| Contract | Owner | Consumers | Rule after its owner merges |
|---|---|---|---|
| `src/shared/repo-setup.ts`: flag id, reasons, choices, quiet period, marker, task label, schemas, `repoSetupCopy`, `repoSetupReceipt` | 1 | 2, 3, 4 | Additive only, in a `contract:` commit; reasons append-only |
| `checkRepositorySetup` in `src/server/shaping/builtin/repository-files.ts` | 1 | 2 (preflight), through `src/server/repo-setup/state.ts` | Returns `RepoSetupCheckSchema`; the gatherer's shaping reply is unchanged |
| `isRepoSetupTask` and `openPreviousSetupRun(repoRoot, { launching? })` in `src/server/repo-setup/state.ts` (the local record reader, no network: `{ openTask, candidates }`, candidates from `unmergedPrUrlsForTask`, the launching task's own included) | 1 | 2 (`findPreviousSetupRun`, Pull Request stage), 3a's view | One reading of the record; a candidate is never a refusal by itself |
| `findPreviousSetupRun(repoRoot, { launching? })` in `src/server/repo-setup/open-pr.ts` (the full lookup, record and GitHub: `none`, `existing`, `open`, `unknown`) | 2 | 2 (filer, launch recheck) | The one previous-run lookup |
| `repoSetupTaskIntent`, `repoSetupTaskTitle`, `REPO_SETUP_TASK_BRANCH_PREFIX`, `isRepoSetupPath`, `repoSetupPrCheckCommand` | 2 | (none) | Fixed |
| `repo_setup_prompts` and the append-only `repo_setup_tasks` tables and their migration | 1 | 2 (writes `repo_setup_tasks` rows) | No column renamed or reused; `repo_setup_tasks` rows never updated or deleted |
| `GET`/`POST /api/repos/setup`, `GET /api/repos/setup/never` | 1 (`start` by 2) | 3 | Shapes fixed |
| `POST /dispatch/repo-setup` and the registration `repoSetup` block | 1 (`start` by 2) | 4 | Shapes fixed; additive optional fields only |
| `repo_setup_changed` event | 1 | 3 | Content-free; payload fixed |
| Pull Request stage check for setup tasks | 2 | (none) | Applies only to recorded setup tasks |
| Every `src/modv2/` file | 4 | (none) | Owned by Ife (rule 8.1) |

## 6. Final verification

Each phase runs its focused tests and the gates its file names. CI runs the full unit and E2E suites. After phase 4 merges, one by-hand pass with the flag on and `mctl setup` done, on three scratch repositories with no `AGENTS.md`, so that each check starts with the nudge showing on both surfaces:

1. **Filing, repository A.** The dashboard note and the CLI row both show. Start files one setup task, and a second Start from either surface returns that task. While it is open, neither surface shows the nudge. The task opens a draft pull request carrying the marker.
2. **Dismissal, repository B.** With the note and the row both showing, Not now in the CLI hides the note in the open dashboard form at once (it refetches on `repo_setup_changed`), and a new Claude Code session in B draws no row. The 7-day expiry itself is phase 1's faked-clock test.
3. **Never, repository C.** With the note and the row both showing, Never in the dashboard hides the note at once, and a new Claude Code session in C draws no row; the session already open keeps its row until its first prompt, as plan 4.5 says. Settings > Dispatch lists C, and Ask again brings the note back at once and the row in the next session.

The pass is recorded in phase 4's pull request.

## 7. Final audit

- Every requirement in plan section 3 has exactly one owner: R1, R2, R4, R5, R11 and R12 in phase 1; R6, R7 and R8 in phase 2; R3 across phases 1 (copy and state), 3 and 4 (surfaces); R9 in phase 4 and section 5 of the plan; R10 in this index and plan section 7.
- Each submitted decision is applied: D1 in phase 1 (routes and registration); D2 in phases 3 and 4 (no per-window memory, and drawing once per process); D3 in phase 4; D4 and D5 in section 4; D6 in phase 1 (`facts-stale` declared, never produced); D7 is this index.
- Every consumer follows its producer: phases 2, 3 and 4 start after phase 1 and read only its shapes, and phases 3 and 4 merge after phase 2.
- Phases 3 and 4 merge in either order, because they share no file.
- The final state matches the plan with no undocumented cleanup. Default-on and retirement of the flag are later pull requests by the feature-flag rule.
