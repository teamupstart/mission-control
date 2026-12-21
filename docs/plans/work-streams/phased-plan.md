# Work streams delivery map

Group tasks across repositories, keep attention visible and archive finished work. The first usable release is the Phase 2 dashboard behind the `work-streams` preview. Phase 3 extends that release to automation. Phase 0 design selection completed on 2026-12-21 with all 30 Orca Dark & Light winners published in `docs/plans/work-streams/mockups/` and all three waiting successor intents updated; merging the Phase 0 change releases Phase 1.

[Product plan](plan.md) · [Design gate](phase-0-designs.md) · [Foundation](phase-1-foundation.md) · [Dashboard](phase-2-dashboard.md) · [Automation](phase-3-automation.md)

## Merge order

All four ship tasks change **mission-control only**. Cross-repository membership is data in this daemon. No other checkout needs a change. Every row directly requires the **Work streams phased plan** pull request to merge and these two ship tasks to merge.

- **Orca Visual Restyle - Phase 3: Triage & Interactive Overlays**
- **Orca Visual Restyle - Phase 4: Authoring & Execution Pages**

Both are direct prerequisites on every row so the mock-ups and shipped UI use the operator's chosen Orca styling after it lands. The [Orca plan](../orca-restyle/phased-plan.md) fans out after Fleet Core Chrome. Foundation, Fleet and Settings have landed in [#2537](https://github.com/teamupstart/mission-control/pull/2537), [#2549](https://github.com/teamupstart/mission-control/pull/2549) and [#2559](https://github.com/teamupstart/mission-control/pull/2559). The completed mock-up chat cannot substitute for either remaining merge.

| Phase and task suffix | Additional direct merges | Result that unlocks the next step | Gross production lines |
|---|---|---|---:|
| [0 · Operator-selected Orca designs](phase-0-designs.md) | None | **Selections complete (2026-12-21); merge required to release Phase 1:** 30 picks published in `mockups/`, selected files and revised plan merged (D27-D29), all three waiting intents verified | 0 |
| [1 · Membership and lifecycle](phase-1-foundation.md) | 0 | Complete daemon contract and automatic inheritance, gated, no dashboard workflow yet | 2,000–3,100 |
| [2 · Dashboard and voice](phase-2-dashboard.md) | 0, 1 | First usable preview, including spoken selection | 2,100–3,300 |
| [3 · Automation and command line](phase-3-automation.md) | 0, 2 | Agents, CLI, scheduled and imported work, palette provider | 1,100–1,900 |

The planning merge and the two Orca merges can land in any order. Then **0 → 1 → 2 → 3**. The explicit **0 → 2** and **0 → 3** edges preserve D23. No work stream phase runs concurrently. No stack-ready signal, plan approval, finished review or open PR releases a merge gate. This supersedes the original no-prerequisite wording for Phase 0.

Create in that order as `Work streams - Phase N: <suffix>` with Claude, `claude-opus-5-5`, high effort, `builtin-workflow:no-mistakes-review`, `work-streams` label and backlog autopilot enabled. Read every task back for the repository, configuration and exact pending edges. Phase 0 locates its successors by title and dependencies. Keep runtime task identifiers out of the source documents.

## Why four merge units

Estimate **5,200–8,300** gross non-test production lines, excluding design files and docs. Assume reuse of task transactions, the existing router, voice form, modal, palette and CLI infrastructure. The chief uncertainties are lifecycle races, the number of independent creation adapters, and what the picks require in compact layouts. These are planning ranges, not diff targets.

- **0 before 1** preserves the human gate even for data shapes. Combining them would allow implementation before selections are published.
- **1 before 2** isolates SQLite upgrades, attribution, concurrent writes and reconnect behavior behind a testable API. Splitting those contracts further could leave a writer able to bypass archived-stream checks. Coupling them to every layout would bury the transaction review.
- **2 before 3** gives the operator a complete dashboard release before expanding the callers. The second release changes permission boundaries, cursor identity and persistent automation settings. It consumes the same picker, delete handling and route state. Splitting the dashboard or running the palette and settings in parallel would duplicate those decisions and violate the source order.
- The former “Later” list is unscheduled. No grouping, caps, Sitrep grouping, telemetry, automatic completion, descriptions, Dispatch defaults, default-on or retirement work enters these tasks.

## Source, decisions and verification against main

The 471-line source at [#2520](https://github.com/teamupstart/mission-control/pull/2520) was unchanged through main `3bf150022eb61bc53500e50f881b7f424823607c`. The file contains D23 as well as D1–D22. The operator chose repository-native files beside that source, with an Inbox review of the text and a static preview. Repository storage is enabled. The existing Git directory has no managed revision and cannot be adopted by `save_plan`. The product plan carries the added decisions and the corrected gates.

| Owner | Decisions and acceptance boundary |
|---|---|
| 0 | D22, D23, D27-D29. Jordan picked all 30 views (including thin 44px left-column rail, clean Session detail without chip, and expandable completed history). Winners published under `mockups/` and all three successors updated. |
| 1 | D1, D2, D4-D8, D13, D15, D16, D18, D19, D21, D29. One mutable membership, lifecycle rules, names and colours, history, completion, inherited reopen, and on-demand `GET /api/work-streams/:id/tasks` archived history read. Own automatic assignment on all current paths. |
| 2 | D3 (superseded by D27), D9-D11, D14, D17, D20, D25-D28. First usable release: 44px left-column hover-expand rail, neutral hairline card markers, clean Session detail with toolbar/context Move, collapsible Completed history accordions, voice selection, and fleet-wide attention. |
| 3 | D12, D24. Expose agent choice with operator-only lifecycle, CLI and automation controls, block referenced deletion and show what to reassign. Consume Phase 1 inheritance and access policy. |

### Contract corrections

| Observed on main | Consequence |
|---|---|
| `src/server/db.ts` is at 177. The upsert can join a caller transaction and returns displaced session bindings. | Use the next free version at implementation, retain a 170 fixture and exercise the immediate predecessor. Publish only after the outer commit. |
| `src/server/registry.ts` prunes only eligible finished tasks, with resource and PR exceptions. `activeTaskFor` also correlates by pipeline and cwd. | Use durable task counts, verify real session ownership and keep taskless sessions in Default. A cache eviction never erases history. |
| `isActiveTask` excludes backlog and hibernated tasks. | On enable or enabled startup, Phase 1 reopens archived streams containing any non-terminal member before publishing the projection. |
| Automatic reopen can exceed the manual limit indefinitely. | Phase 1 caps the reconnect field at 50 open and 20 archived summaries plus Default counts and metadata (72 KiB total). Phases 2 and 3 use paged reads and direct lookup to reach every stream. |
| `src/shared/protocol.ts` derives MCP schemas from task fields. `TaskManager.update` reads the hot map and bulk edits require backlog. | Exclude operator fields from agent schemas, support durable single moves after pruning and retain atomic backlog bulk edits. |
| `TaskManager.cancel` awaits cleanup. `complete-and-close.ts` can complete a task before closing its session. | Recheck between asynchronous actions. Never treat a partial cancellation as archive success or change a terminal outcome to close a session. |
| `REPO_PALETTE` lives in web code. `useWorkflowRoute.ts` owns Fleet hashes and `topbar-items.ts` owns segments. | Share the six swatches without importing web code into shared. Extend that router without adding a segment. |
| `voice-form-targets.ts` validates the field set and binds the submitted body. `stalledDrawn` uses a separate full-fleet ordering when search is active. | Support both flag states, preserve voice confirmation and keep attention independent of both filters. |
| The schedule store parses `template_json` explicitly. Task source defaults live in a whole-list `app_config` value. | Update both readers and writers. Check current references in the delete transaction, including disabled configurations. |

## Flow and verification

Operator or inherited creation → TaskManager → SQLite transaction → Registry after commit → gated snapshot and events → dashboard. The dashboard sends operator choices back through the routes. Agents and CLI use their own validated adapters. Foreman remains HTTP-only. Membership never changes work units, labels, scheduling order or session eviction.

Re-read [the source](plan.md) and all prior guides after each merge. Recheck the design manifest, previously published names, upgrade boundary and both flag states. Each phase owns its tests and documentation. Use the commands in its guide and run only impacted unit and browser specs locally. Full suites run in CI. For UI, compare both Orca skins against every chosen view and attach paired proof to the PR. Keep evidence untracked.

### Cross-phase audit

The final pass reconciled the Phase 0 inventory with voice, schedule, task source, launcher and CLI consumers. The preview setting appears with registration in Phase 1. Phase 2 owns the first dashboard workflow and the Manage shortcut. Phase 3 adds the dynamic provider and the first saved references, so its delete guard lands with those writers. This split keeps each intermediate merge usable. Every implementation phase inherits the selected designs directly and waits for its immediate technical predecessor.

The final audit follows one task from filtered Dispatch through delegation, movement and archive, then an inherited occurrence back into active work. Verify a second window, restart, open and archived pages beyond the snapshot, backlog-only and hibernated-only off/on transitions and denied agent mutations. The selected workflow owns the planning PR. The operator owns its merge.
