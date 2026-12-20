# Phase 2: Fleet Core Chrome (Topbar, Line, Console, Board, Diff & Files)

## 1. Outcome & Value

Delivers the primary day-to-day Mission Control experience specified in [plan.md](plan.md): a compact `36-40px` top bar with Lucide icons, a framed Console workspace with quiet selection wash and pill detail tabs, flat hairline Kanban Board lanes and tiles, and restyled Line Strip/Drawers, Files, and Diff surfaces.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 1 merged to `main` ([phase-1-foundation-icons-primitives-orca-skins.md](phase-1-foundation-icons-primitives-orca-skins.md)).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Topbar (`Topbar.tsx`, `SpendChip`, `AlertBar`, `KeepAwakeControl`, `LostTasksControl`, `FleetPauseControl`, `InboxMark`, `topbarLadder.ts`):**
   - Slim `.topbar` from `66px+` (`padding: 18px 22px`) down to a crisp `36-40px` single-row chrome bar on `--shell-frame`.
   - Replace `999px` pill clusters (`.page-seg`, `.filter-box`, `.pulse`) with `6px` (`--radius-sm`) flat controls and subtle `1px` hairlines.
   - Replace Unicode glyphs (`⌕`, `◷`, `☺`, `✦`, `⚙`, `✕`, `＋`) with `<Icon icon={...} size="md" />` from `src/web/components/Icon.tsx`.
   - Sole owner of global `.dispatch-btn` restyling using `--primary-fill` / `--primary-ink` (monochrome inverted in Orca skins, clean primary everywhere; preserve `neon-dusk.css`'s intentional gradient override).
   - Preserve macOS desktop traffic-light `padding-left` and every `.is-desktop ... -webkit-app-region: no-drag` rule.
   - Re-tune `topbarLadder.ts` rungs and `test/topbar-ladder.test.ts` for the sleeker bar metrics.
2. **The Line & Stage Dock (`LineStrip.tsx`, `LineDrawer.tsx`, `IntakeDrawer`, `BacklogDrawer`, `ReviewDrawer`, `DecideDrawer`, `ShippedDrawer`, `NextUpPlanner`):**
   - Replace Unicode stage glyphs (`⇊ ☰ ▶ ⌁ ⧉ ⚑`) with `<Icon icon={...} size="sm" />` / `size="md"`.
   - Flatten stage cards and drawer headers with hairline borders and clean spacing while staying within `test/line-strip-electron.test.ts` height/fold savings contracts (or updating documented height budgets cleanly if condensed height tightens).
3. **Console & Session Detail (`ConsoleView.tsx`, `RailRow.tsx`, `ConsoleDetail.tsx`, `TranscriptPanel.tsx`, `ActionBar.tsx`, `session-bits.tsx`, `ModePicker.tsx`, `EffortPicker.tsx`):**
   - Apply the committed Console baseline specification from [plan.md](plan.md): `--shell-frame` surround + floating `8px`-radius workspace card (`.console-detail`) separated from the rail by `1px` hairline seams.
   - Replace `.rail-row.selected`'s `2px solid var(--select)` neon box outline with `--surface-active` + `1px solid var(--surface-active-border)` (retaining a crisp keyboard `:focus-visible` ring for accessibility).
   - Convert `.detail-tabs` from blue-underlined text tabs to `26px` `--radius-sm` pill tabs inside a `36px` strip; convert launcher/toolbar glyphs to `<Icon icon={...} size="md" />`; update `detailHeadLadder.ts` and `detailTabsLadder.ts`.
   - Restyle `TranscriptPanel` messages, tool activity rows, and `ActionBar` composer into a `10px`-radius hairline composer with circular primary send button and inline permission/model controls.
4. **Board View (`BoardView.tsx`, `SessionTile.tsx`, `BacklogColumn.tsx`, `SubagentChip`, `SubagentTree`):**
   - Style `.board-col` after Orca's `WorkspaceKanbanStatusLane` (`--radius-sm`, `1px` hairline border, `2px` semantic top accent bar, `36px` header with `<Icon icon={...} size="md" />` + muted count badge).
   - Sole owner of global flat `.tile` restyling in `styles.css` (remove linear gradient, `24px` shadow, and `20px` amber/green outer halos; keep `1px` hairline border, hover border lift, and quiet keyboard focus/selection ring via `--ring` / `--select`).
5. **Files & Diff Tabs (`FileWorkspace.tsx`, `FileWindow.tsx`, `FilePicker.tsx`, `FileEditor.tsx`, `DiffViewer.tsx`, `DiffLineComments.tsx`):**
   - Replace file-tree and diff toolbar Unicode glyphs with `<Icon />`; tighten split headers, file-list rows, and inline comment cards to `1px` hairlines and compact `26-28px` toolbar buttons.
6. **Playwright E2E coverage (required by `AGENTS.md`):**
   - Add or extend Playwright specs covering Phase 2's UI changes (e.g., extending `e2e/specs/a11y-sessions-board.spec.ts` or adding `e2e/specs/orca-fleet-chrome.spec.ts`) to assert preserved accessible names on icon-only Topbar, Line, Console, and Board controls, active rail selection and pill tab states, and visible Board lane/tile layout across skins.

### Explicit Non-Goals
- Do **not** restyle Attention Inbox, Dispatch Modal, Command Palette, Recurring Missions, Roundup, or Voice cards (owned by Phase 3).
- Do **not** touch `#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts` (Phase 4) or `#/settings`, `#/residents`, Copilot, Achievements (Phase 5).
- Do **not** add or remove topbar page segments (see `.agents/memory/topbar-page-segment-guards.md`).

## 4. Repository Findings & Inherited Contracts

- Inherits `<Icon />` / `ICON_SIZES` from `src/web/components/Icon.tsx`, `lucide-react`, bundled `Geist` font, shared role tokens, and `orca-dark` / `orca-light` skins from Phase 1.
- `test/line-strip-electron.test.ts` enforces `HEIGHT_BUDGET` (70-110px expanded), `CONDENSED_BUDGET` (28-52px condensed), and `MIN_FOLD_SAVING` (>= 35px) across every registered skin.
- `test/topbar-ladder.test.ts`, `test/detail-head-ladder.test.ts`, `test/detail-tabs-ladder.test.ts`, `test/conversation-rail-tabs-electron.test.ts`, `test/transcript-scroll-electron.test.ts`, and `test/line-drawer-electron.test.ts` verify non-wrapping single-row bars and pinned composer reachability in Electron.
- `e2e/specs/settings-skins.spec.ts` checks `DECORATED_SKINS` against Default's topbar/Line/Dispatch geometry; because these chrome changes are global in `styles.css`, every skin inherits identical box metrics automatically.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Follow the committed **Approved Baseline Surface Specification** in [plan.md](plan.md) for Topbar, Console, and Board.
   - Generate Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-2/` for the unmocked Phase 2 views (and optionally include a confirmation frame of Topbar/Console/Board if any detail needs visual sign-off):
     - `line-and-drawers.html` (Expanded & Condensed Line Strip + open Backlog/Review drawer in Dark & Light)
     - `files-and-diff.html` (Session Detail Files workspace + Diff viewer with inline comment thread in Dark & Light)
   - Request operator approval via `request_input` and iterate until signed off.
2. **Restyle Topbar & Responsive Ladder:**
   - Swap Unicode glyphs in `Topbar.tsx` and topbar controls for `<Icon icon={...} size="md" />` (preserving every `aria-label`, `aria-current`, tooltip, and keyboard hint).
   - Update `.topbar`, `.page-seg`, `.filter-box`, `.pulse`, `.dispatch-btn`, and ladder rung rules in `src/web/styles.css`. Verify `topbarLadder.ts` and `test/topbar-ladder.test.ts`.
3. **Restyle Line Strip, Stage Dock & 5 Line Drawers:**
   - Replace `LINE_STAGE_GLYPHS` Unicode strings with `<Icon />` in `LineStrip.tsx`; update drawer headers and rows in `src/web/components/line/*.tsx` and `styles.css`.
4. **Restyle Console Rail, Session Detail, Transcript & Composer:**
   - Update `ConsoleView`, `RailRow`, `ConsoleDetail`, `TranscriptPanel`, `ActionBar`, and their `styles.css` blocks (`/* ---- console: rail + always-open detail ---- */`, `/* ---- console detail ... ---- */`, `/* ---- formatted chat turns ---- */`): shell-frame card inset, quiet selection wash, `26px` pill detail tabs, `10px`-radius composer, `<Icon />` toolbar buttons.
   - Verify `detailHeadLadder.ts`, `detailTabsLadder.ts`, and pinned composer scroll geometry.
5. **Restyle Board View, Session Tiles & Backlog Column:**
   - Update `BoardView.tsx`, `SessionTile.tsx`, `BacklogColumn.tsx`, and their `styles.css` blocks (`/* ---- board: a column per state ... ---- */`, `/* ---- board tile ---- */`, `/* ---- backlog column ---- */`, leaving `/* ---- backlog bulk edit dialog ---- */` to Phase 3): `border-top: 2px` lane headers, flat hairline tiles, clean metadata chips, `<Icon />`.
6. **Restyle FileWorkspace & DiffViewer:**
   - Update `FileWorkspace.tsx`, `FileWindow.tsx`, `FilePicker.tsx`, `DiffViewer.tsx`, `DiffLineComments.tsx`, and their `styles.css` blocks (`/* ---- session file workspace ---- */`, `/* ---- checkout file picker ---- */`, `/* ---- diff ---- */`, `/* ---- diff viewer ---- */`).
7. **Write/extend Playwright specs and run full Phase 2 verification:**
   - Add or extend Playwright E2E specs asserting preserved accessible names on icon-only controls, active rail selection, pill tab switching, and Board lane/tile visibility across skins.
   - Run unit, Electron geometry, and targeted Playwright tests and fix any layout/selector regressions.

## 6. Data, API & Compatibility

- Zero API, SSE, or SQLite changes. `--topbar-h` continues to be published dynamically on `document.documentElement` by `topbarLadder.ts`.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/topbar-ladder.test.ts test/topbar-items.test.ts test/detail-head-ladder.test.ts test/detail-tabs-ladder.test.ts test/skins.test.ts test/skin-decoration.test.ts test/style-literals.test.ts test/styles-contrast.test.ts test/styles-tokens.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/line-strip-electron.test.ts test/line-drawer-electron.test.ts test/conversation-rail-tabs-electron.test.ts test/transcript-scroll-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/settings-skins.spec.ts e2e/specs/board-column-width.spec.ts e2e/specs/a11y-sessions-board.spec.ts
```
(Also run any newly added Phase 2 Playwright spec file.)

## 8. Merge & Exit Criteria

- Operator approved Phase 2 mockups before code edits; zero uncommitted mockups staged.
- Topbar, Console, Board, Line Strip/Drawers, Diff, and Files match the committed baseline specification in [plan.md](plan.md) and approved Phase 2 mockups across Orca Dark, Orca Light, and all 5 existing skins.
- New/extended Phase 2 Playwright spec, all Electron geometry tests, and targeted Playwright specs pass; redacted Dark & Light PR screenshots attached.

## 9. Downstream Handoff (Contracts for Phases 3-5)

- **May rely on:** Finalized `--topbar-h` height, `--shell-frame` app wrapper geometry, pill tab strip styling, flat card hairline pattern, and `<Icon />` usage conventions.
- **Must not change:** Do not modify `Topbar.tsx`, `LineStrip.tsx`, `ConsoleView.tsx`, `BoardView.tsx`, or their ladder rules in Phases 3-5.

## 10. Cross-Phase Audit Record

- Revision 2: Audited against Phase 1 contracts and confirmed zero TSX overlap with Phases 3-5.
- Revision 3 (Inspector round 1 reconciliation): Added mandatory Playwright spec step per `AGENTS.md`; aligned all icon usage to `<Icon icon={...} size="..." />`; confirmed Phase 2 is sole owner of global `.dispatch-btn` and `.tile` rules (no duplicate Phase 1 skin overrides); anchored CSS ownership to section banners and pointed Topbar/Console/Board baseline to the committed specification in `plan.md`.
