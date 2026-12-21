# Phase 0 · Operator-selected Orca designs

**Outcome.** Jordan chooses what every affected view will look like before any production work, including migrations. The merge carries the actual selected designs and the contracts they require.

**Entry.** Mission Control only. Read [the source](plan.md) and [the index](phased-plan.md). Verify the planning merge and both Orca implementation merges named in the index on main. No phase predecessor. This is a design and documentation ship task. No production code, flags, migrations or implementation tests.

## Inventory before drawing

1. Recheck main after the restyle. Use the mockups skill, [Orca decisions](../orca-restyle/phased-plan.md), current `src/shared/skins.ts`, actual light and dark tokens, Geist type, Icon sizes, button variants, spacing, borders and focus states. Examine compact windows as well as the desktop. Do not restyle the application or change its default skin.
2. Walk each entry point in `src/web/App.tsx`, `components/`, `components/layouts/`, `lib/board-card.ts` and `lib/palette-index.ts`. Include popovers, settings and dialogs. Extend the table for every separate affected view discovered. An alternate layout or distinct screen gets its own row. Do not count themes, sizes, error states or copy changes as separate designs.
3. Produce **at least five distinct designs for every view**. Use one self-contained side-by-side comparison page per view under `docs/mockups/work-streams/`. Confirm each file is ignored before writing. Use stable view and option names. Show light and dark for each alternative and include its important states. The rows below are a floor, never a cap.

| View | What Jordan must be able to compare | Build owner |
|---|---|---|
| Fleet top-bar switcher | Search, All, Default first among streams, hidden attention counts including later pages, active filter and clear | 2 |
| Filtered Board | Cross-repository results, residents, empty results, keyboard selection | 2 |
| All-streams card marker | Colour, accessible name, Default omission and hidden preference | 2 |
| Filtered Console rail | Order, selection, resident visibility and compact widths | 2 |
| Dispatch | Filter seed, explicit Default, Add to backlog, edit and guided pass | 2 |
| Inline creation | Name, swatch, duplicate and archived-name refusal | 2 |
| Voice Dispatch selection | Spoken open name, Default, ambiguity and confirmation | 2 |
| Session detail | Chip, filter and Move entry in Board and Console | 2 |
| Move picker | Current membership, Default and stale target refusal | 2 |
| Backlog | Chip, filter, hibernated section and selection | 2 |
| Bulk edit | Move, mixed values and atomic rejection | 2 |
| Work streams page | Paged open list beyond 50, counts, repositories, attention and actions | 2 |
| Completed history | Paging, history and Reopen including cap refusal | 2 |
| Create and edit | Picker, rename, colour, validation and open limit | 2 |
| Delete | Never-used confirmation, history refusal and referenced refusal with reassignment | 2 base, 3 references |
| Mark complete | Blockers, backlog move or cancel, optional closes, stale data and partial failure | 2 |
| Reopen notice | Reason, dismiss and keyboard access | 2 |
| Invalid filter notice | All fallback for archived, deleted and unknown links | 2 |
| Display settings | Marker visibility in board customization | 2 |
| Feature flag control | Preview entry and off state in Settings | 1 |
| Command palette | Manage navigation, filter results and New action | 2 navigation, 3 provider |
| Recurring mission editor | Default, open selection and existing archived reference | 3 |
| Task source settings | GitHub and Jira defaults, reassignment and retained disabled sources | 3 |
| Ensemble Dispatch | Initial choice and first wave | 2 |
| Schedule detail | Retained reference and recovery path | 3 |
| Modv2 launcher | Stream choice and draft | 3 |
| Home draft and approval | Explicit target, confirmation and stale selection | 3 |
| CLI listing | Stream column, compact output and watch | 3 |

Check additional surfaces such as settings search and separate layout variants against the actual proposed UI. Inventory any touched companion view, including a changed terminal presentation, with the same five-design rule. No substitute samples or representative-only approvals.

## Selection and merge gate

1. Present each comparison path through the Files viewer. Use `request_input` in the attention inbox for one explicit selection per view, identifying the alternatives, tradeoffs and recommendation. Keep a ledger of view, comparison, chosen option, human refinements, final path, owning phase and required fields. A receipt, dismissal or missing answer leaves that row open. Revise and re-review a changed choice.
2. Extract only the winners into self-contained files beside the source, for example `docs/plans/work-streams/mockups/<view>.html`. Verify there are no dependencies on ignored alternatives. These are product design inputs, separate from planning HTML and PR screenshots. Keep rejected pages ignored.
3. Rewrite section 5 of [plan.md](plan.md) to match the picks. Add the ledger and links, record every decision, and reconcile the API, phases and tests before handoff. The chosen mock-up controls visual differences. Take any conflict with settled behavior to Jordan. Do not let implementation begin while a conflict remains.
4. Use `list_tasks` and `get_task` to identify the unique three waiting Work streams successors by title, repository and direct dependency on this task. Each must still be backlogged. Use `update_task` with only the revised intent for each. Preserve the existing brief and **name the selected paths view by view** for its scope. Add matching the picks as explicit acceptance criteria in the intent. Phase 1 must name the data and route requirements each design imposes, including the preview entry. A technical guide may be adapted, a visual deviation requires Jordan's prior `request_input` approval.
5. Read each task back. Compare the paths and criteria to the ledger, confirm the same model, effort, workflow, label, enabled state, planning and Orca dependencies and all phase edges. If any update fails or a task is missing, blocked from edit or already dispatched, stop the handoff and report it. Never duplicate a task or release an edge manually.

## Verification and exit

- Run `git check-ignore -v docs/mockups/work-streams/*.html`, `git status --short --untracked-files=all`, `node scripts/check-doc-links.mjs` and `git diff --check`. Check each candidate individually against the ignore result. Compare the ledger against actual file counts and inspect every comparison and winner offline in both themes. Resolve all links and check compact layouts for clipping.
- Commit only the winners, plan and reconciled guides. Verify their exact paths in the pushed commit. Attach the inventory and evidence of the decisions and successful task readbacks without committing evidence. No full unit or end-to-end suite locally. CI owns full coverage.
- Open a reviewable PR only after all rows and successor updates are complete. Its merge releases Phase 1. Phase 2 and Phase 3 retain their other merge waits. Later discoveries of a new view must receive the same five-way selection and plan update before that view is built.

**Cross-phase audit.** D22 covers all eleven original views and every additional surface. D23 makes both the picks and the backlog edits mandatory. Every successor directly waits on this merge, including the foundation. The source's section 5 remains provisional until this task replaces it.

## Completed outcome (2026-12-21)

- Audited `main` after both Orca merges (`#2562`, `#2566`) and the planning merge (`#2563`), extending the 28-row floor to **30 views** by adding two companion layouts discovered in the repository: **Board drill-in rail** (`05-board-drill-in-rail`) and **Top bar & left-rail display settings** (`22-topbar-display-settings`).
- Produced five distinct Orca Dark & Light designs for every view (ten for View 01 after adding five thin left-column alternatives per Jordan's review) under git-ignored `docs/mockups/work-streams/`.
- Collected Jordan's explicit selection for all 30 views through `request_input`, extracted only the 30 self-contained winners into `docs/plans/work-streams/mockups/`, recorded the full selection ledger and decisions D27-D29 in [plan.md](plan.md), reconciled [phase-1-foundation.md](phase-1-foundation.md), [phase-2-dashboard.md](phase-2-dashboard.md), and [phase-3-automation.md](phase-3-automation.md), and updated and verified all three waiting backlog tasks.
