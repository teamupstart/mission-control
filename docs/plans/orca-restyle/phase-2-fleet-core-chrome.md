# Phase 2: Fleet Core Chrome (Topbar, Line, Console, Board, Diff & Files)

## 1. Outcome & Value

Delivers the primary day-to-day Mission Control experience shown in the approved Orca Dark and Orca Light mockups: a compact `36-40px` top bar with Lucide icons, a framed Console workspace with subtle selection wash and pill detail tabs, flat hairline Kanban Board cards, and restyled Line Strip/Drawers, Files, and Diff surfaces.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 1 merged to `main` ([phase-1-foundation-icons-primitives-orca-skins.md](phase-1-foundation-icons-primitives-orca-skins.md)).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Topbar (`Topbar.tsx`, `SpendChip`, `AlertBar`, `KeepAwakeControl`, `LostTasksControl`, `FleetPauseControl`, `InboxMark`, `topbarLadder.ts`):**
   - Slim `.topbar` from `66px+` (`padding: 18px 22px`) down to a crisp `36-40px` single-row chrome bar on `--shell-frame`.
   - Replace `999px` pill clusters (`.page-seg`, `.filter-box`, `.pulse`) with `6px` (`--radius-sm`) flat controls and subtle `1px` hairlines.
   - Replace Unicode glyphs (`⌕`, `◷`, `☺`, `✦`, `⚙`, `✕`, `＋`) with `lucide-react` `14px` stroke icons via `Icon.tsx`.
   - Restyle `.dispatch-btn` to use `--primary-fill` / `--primary-ink` (monochrome inverted in Orca skins, clean primary everywhere; preserve Neon Dusk's gradient override via `neon-dusk.css`).
   - Preserve macOS desktop traffic-light `padding-left` and every `.is-desktop ... -webkit-app-region: no-drag` rule.
   - Re-tune `topbarLadder.ts` rungs and `test/topbar-ladder.test.ts` for the sleeker bar metrics.
2. **The Line & Stage Dock (`LineStrip.tsx`, `LineDrawer.tsx`, `IntakeDrawer`, `BacklogDrawer`, `ReviewDrawer`, `DecideDrawer`, `ShippedDrawer`, `NextUpPlanner`):**
   - Replace Unicode stage glyphs (`⇊ ☰ ▶ ⌁ ⧉ ⚑`) with `lucide-react` `12-14px` icons.
   - Flatten stage cards and drawer headers with hairline borders and clean spacing while staying within `test/line-strip-electron.test.ts` height/fold savings contracts (or updating documented height budgets cleanly if condensed height tightens).
3. **Console & Session Detail (`ConsoleView.tsx`, `RailRow.tsx`, `ConsoleDetail.tsx`, `TranscriptPanel.tsx`, `ActionBar.tsx`, `session-bits.tsx`, `ModePicker.tsx`, `EffortPicker.tsx`):**
   - Apply Orca's shell-frame + floating `8px`-radius workspace card (`.console-detail`) separated from the rail by `1px` hairline seams.
   - Replace `.rail-row.selected`'s `2px solid var(--select)` neon box outline with `--surface-active` + `--surface-active-border` (retaining a crisp keyboard `:focus-visible` ring for accessibility).
   - Convert `.detail-tabs` from blue-underlined text tabs to Orca's `26px` `--radius-sm` pill tabs inside a `36px` strip; convert launcher/toolbar glyphs to `lucide-react` `14px` icons; update `detailHeadLadder.ts` and `detailTabsLadder.ts`.
   - Restyle `TranscriptPanel` messages, tool activity rows, and `ActionBar` composer into Orca's rounded-lg (`10px`) hairline composer with circular primary send button and inline permission/model controls.
4. **Board View (`BoardView.tsx`, `SessionTile.tsx`, `BacklogColumn.tsx`, `SubagentChip`, `SubagentTree`):**
   - Style `.board-col` after Orca's `WorkspaceKanbanStatusLane` (`--radius-sm`, `1px` hairline border, `2px` semantic top accent bar, `36px` header with `14px` Lucide status icon + muted count badge).
   - Flatten `.tile` (remove linear gradient, 24px shadow, and 20px amber/green outer halos on default/Orca skins; keep subtle `1px` hairline border, hover border lift, and quiet keyboard selection ring via `--ring` / `--select`).
5. **Files & Diff Tabs (`FileWorkspace.tsx`, `FileWindow.tsx`, `FilePicker.tsx`, `FileEditor.tsx`, `DiffViewer.tsx`, `DiffLineComments.tsx`):**
   - Replace file-tree and diff toolbar Unicode glyphs with `lucide-react` icons; tighten split headers, file-list rows, and inline comment cards to match Orca's `1px` hairlines and compact `26-28px` toolbar buttons.

### Explicit Non-Goals
- Do **not** restyle Attention Inbox, Dispatch Modal, Command Palette, Recurring Missions, Roundup, or Voice cards (owned by Phase 3).
- Do **not** touch `#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts` (Phase 4) or `#/settings`, `#/residents`, Copilot, Achievements (Phase 5).
- Do **not** add or remove topbar page segments (see `.agents/memory/topbar-page-segment-guards.md`).

## 4. Repository Findings & Inherited Contracts

- Inherits `Icon.tsx`, `lucide-react`, `Geist` font, shared role tokens, and `orca-dark` / `orca-light` skins from Phase 1.
- `test/line-strip-electron.test.ts` enforces `HEIGHT_BUDGET` (70-110px expanded), `CONDENSED_BUDGET` (28-52px condensed), and `MIN_FOLD_SAVING` (>= 35px) across every registered skin.
- `test/topbar-ladder.test.ts`, `test/detail-head-ladder.test.ts`, `test/detail-tabs-ladder.test.ts`, `test/conversation-rail-tabs-electron.test.ts`, `test/transcript-scroll-electron.test.ts`, and `test/line-drawer-electron.test.ts` verify non-wrapping single-row bars and pinned composer reachability in Electron.
- `e2e/specs/settings-skins.spec.ts` checks `DECORATED_SKINS` against Default's topbar/Line/Dispatch geometry; because these chrome changes are global in `styles.css`, every skin inherits identical box metrics automatically.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Console and Board baseline mockups are already approved (`docs/mockups/orca-theme/console-dark.html`, `console-light.html`).
   - Generate Dark & Light mockups under `docs/mockups/orca-restyle-phase-2/` for the unmocked Phase 2 views:
     - `line-and-drawers.html` (Expanded & Condensed Line Strip + open Backlog/Review drawer in Dark & Light)
     - `files-and-diff.html` (Session Detail Files workspace + Diff viewer with inline comment thread in Dark & Light)
   - Request operator approval via `request_input` and iterate until signed off.
2. **Restyle Topbar & Responsive Ladder:**
   - Swap Unicode glyphs in `Topbar.tsx` and topbar controls for `Icon.tsx` Lucide icons (preserving every `aria-label`, `aria-current`, tooltip, and keyboard hint).
   - Update `.topbar`, `.page-seg`, `.filter-box`, `.pulse`, `.dispatch-btn`, and ladder rung rules in `src/web/styles.css`. Verify `topbarLadder.ts` and `test/topbar-ladder.test.ts`.
3. **Restyle Line Strip, Stage Dock & 5 Line Drawers:**
   - Replace `LINE_STAGE_GLYPHS` Unicode strings with Lucide icon components in `LineStrip.tsx`; update drawer headers and rows in `src/web/components/line/*.tsx` and `styles.css`.
4. **Restyle Console Rail, Session Detail, Transcript & Composer:**
   - Update `ConsoleView`, `RailRow`, `ConsoleDetail`, `TranscriptPanel`, `ActionBar`, and `styles.css` (lines ~32080-33420 and ~9915-12370): shell-frame card inset, quiet selection wash, `26px` pill detail tabs, rounded-lg composer, Lucide toolbar icons.
   - Verify `detailHeadLadder.ts`, `detailTabsLadder.ts`, and pinned composer scroll geometry.
5. **Restyle Board View, Session Tiles & Backlog Column:**
   - Update `BoardView.tsx`, `SessionTile.tsx`, `BacklogColumn.tsx`, and `styles.css` (lines ~33988-38900): `border-t-2` lane headers, flat hairline tiles, clean metadata chips, Lucide icons.
6. **Restyle FileWorkspace & DiffViewer:**
   - Update `FileWorkspace.tsx`, `FileWindow.tsx`, `FilePicker.tsx`, `DiffViewer.tsx`, `DiffLineComments.tsx`, and `styles.css` (lines ~5982-7110, ~16013-16526).
7. **Run unit, Electron geometry, and targeted E2E tests** and fix any layout/selector regressions.

## 6. Data, API & Compatibility

- Zero API, SSE, or SQLite changes. `--topbar-h` continues to be published dynamically on `document.documentElement` by `topbarLadder.ts`.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/topbar-ladder.test.ts test/topbar-items.test.ts test/detail-head-ladder.test.ts test/detail-tabs-ladder.test.ts test/skins.test.ts test/skin-decoration.test.ts test/style-literals.test.ts test/styles-contrast.test.ts test/styles-tokens.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/line-strip-electron.test.ts test/line-drawer-electron.test.ts test/conversation-rail-tabs-electron.test.ts test/transcript-scroll-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/settings-skins.spec.ts e2e/specs/board-column-width.spec.ts e2e/specs/a11y-sessions-board.spec.ts
```

## 8. Merge & Exit Criteria

- Operator approved Phase 2 Line/Drawers and Files/Diff mockups before code edits; zero uncommitted mockups staged.
- Topbar, Console, Board, Line Strip/Drawers, Diff, and Files match the approved Orca aesthetic in both Orca Dark and Orca Light while preserving all 5 existing skins.
- All Electron geometry tests and targeted Playwright specs pass; redacted Dark & Light PR screenshots attached.

## 9. Downstream Handoff (Contracts for Phases 3-5)

- **May rely on:** Finalized `--topbar-h` height, `--shell-frame` app wrapper geometry, `.tab-pill` / pill tab strip styling, flat card hairline pattern, and `Icon.tsx` usage conventions.
- **Must not change:** Do not modify `Topbar.tsx`, `LineStrip.tsx`, `ConsoleView.tsx`, `BoardView.tsx`, or their ladder rules in Phases 3-5.

## 10. Cross-Phase Audit Record

- Audited against Phase 1 contracts (`Icon.tsx`, shared role tokens, skin rules) and checked CSS section boundaries against Phases 3, 4, and 5 (zero file overlap with Phases 3-5).
