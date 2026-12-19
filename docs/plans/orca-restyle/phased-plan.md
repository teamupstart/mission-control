# Phased Implementation Plan: Orca-Inspired Visual Restyle

## Source Plan & Adopted Decisions

- **Source plan:** [plan.md](plan.md) (approved revision 1, updated with adopted decisions in revision 2)
- **Adopted decisions carried as requirements:**
  1. Keep `Default` as the default skin for untouched profiles; append `orca-dark` and `orca-light` to `SKINS` in `src/shared/skins.ts`.
  2. Enforce a **per-phase Mockup Review Gate**: each phase renders self-contained Dark & Light HTML mockups under git-ignored `docs/mockups/orca-restyle-phase-<n>/` for every unmocked screen it owns and obtains operator sign-off via `request_input` before editing production UI code.
  3. Ship incrementally directly on `main` with no parallel CSS feature flag.
  4. Add `lucide-react` and bundle offline `Geist-Variable.woff2` (68 KB) locally in the Vite web bundle.
  5. Schedule all 5 UI implementation tasks in Mission Control with `claude` / `claude-opus-5-5` per repository standing instructions.

## Repository Investigation Findings

Direct inspection of the repository established these load-bearing constraints that every phase must honor:

1. **Monolithic stylesheet & token tests:** `src/web/styles.css` is 49,809 lines with 94 `:root` variables. Four strict unit tests gate every edit:
   - `test/style-literals.test.ts`: bans raw hex, `rgb()`, `hsl()`, named colors, and system colors outside the leading `:root` block (apart from the narrow `ALLOWED` list).
   - `test/styles-tokens.test.ts`: fails if any `var(--foo)` in `styles.css` is undefined (without fallback or `SET_FROM_JS` entry), and fails on unclosed comments.
   - `test/styles-contrast.test.ts`: requires `:root` text ramp (`--fg`, `--muted`, `--dim`) and workflow state tones to clear 4.5:1 on `--bg`, `--bg-2`, `--panel`, `--panel-2`, bans `prefers-color-scheme: light` in `styles.css`, and pins non-color workflow cues (`.workflow-runtime-fail .workflow-node::before`, `stroke-dasharray`, `.wf-run-pruned`, `.workflow-node:focus-within`, `.lib-chip.is-danger .lib-chip-v { font-weight }`).
   - `test/skins.test.ts` & `test/skin-decoration.test.ts`: require every skin in `src/shared/skins.ts` to have a matching `src/web/skins/<id>.css` imported in `src/web/skins/index.css` in registry order; require all `SURFACES` (`--bg`, `--panel`, `--panel-2`) and `AA_TONES` (`--fg`, `--muted`, `--dim`, `--working`, `--idle`, `--attention`, `--danger`, `--held`, `--achievement-ink`) to resolve to **6-digit hex values** clearing 4.5:1 (`--exited` 3:1); and restrict non-token decoration rules in skin files strictly to paint properties (no padding, height, font-size, filter, or animation).
2. **Offline Vite + Electron font bundling:** `vite.config.ts` sets `root: src/web` and emits into `dist/web`. Putting `@font-face` in a dedicated `src/web/fonts.css` (imported before `./styles.css` in `src/web/main.tsx`) pointing at `./assets/fonts/Geist-Variable.woff2` bundles the 68 KB font cleanly offline in Vite dev, production daemon, and Electron without triggering `style-literals.test.ts` or Electron `asar` issues.
3. **Measured responsive ladders & Electron geometry tests:** `Topbar`, `ConsoleDetail` header, and `ConsoleDetail` tabs use `measuredLadder.ts` (`topbarLadder.ts`, `detailHeadLadder.ts`, `detailTabsLadder.ts`). Changing topbar padding or tab geometry requires updating `test/topbar-ladder.test.ts`, `test/detail-head-ladder.test.ts`, `test/detail-tabs-ladder.test.ts`, `test/line-strip-electron.test.ts`, `test/line-drawer-electron.test.ts`, `test/conversation-rail-tabs-electron.test.ts`, and `test/transcript-scroll-electron.test.ts` in the same PR (Phase 2).
4. **Disjoint CSS ranges for Phases 3, 4, and 5:** In `src/web/styles.css`, Phase 3 owns overlay/modal blocks (~lines 7935-9160, 13087-15199, 41772+, plus `src/web/voice-cards.css`); Phase 4 owns Runs/Ensembles/Library/Workflows/Ship Log/Scouts (~lines 1592-3131, 16927-23976, 43101-43789); Phase 5 owns Worktrees/Residents/Settings/Copilot/Achievements/Tours (~lines 582-1237, 15200-16012, 19492-20027, 23977-29614, 39066-39622, 44000+). Their React trees and E2E suites are completely disjoint, enabling safe parallel execution after Phase 2.
5. **E2E selector stability (677 specs):** All Playwright specs locate controls by ARIA role, label, or placeholder (never `data-testid`). Every Unicode glyph replaced with a Lucide SVG must keep `aria-hidden="true"` and preserve the button's accessible name verbatim.

## Sizing Estimate & Phase-Count Rationale

- **Estimated gross non-test production code changed or added:** **3,400 to 5,200 lines** across `src/shared/skins.ts`, `src/web/fonts.css`, `src/web/skins/*.css`, `src/web/components/Icon.tsx`, `src/web/styles.css`, `src/web/voice-cards.css`, and ~120 TSX components (excluding unit, Electron, and Playwright test updates).
  - Phase 1: ~650-950 lines (font/icon setup, 2 new skin CSS files, shared token additions, global primitive rules)
  - Phase 2: ~900-1,400 lines (Topbar, Line Strip/Dock + 5 Drawers, Console, Rail, Detail, Board, Tiles, Files, Diff)
  - Phase 3: ~650-1,000 lines (Inbox, Dispatch, Guided Dispatch, Palette, Missions, Roundup, Confirm modals, Voice cards)
  - Phase 4: ~650-1,000 lines (Library + 4 editors, Runs + Pipelines, Ensembles, Ship Log, Scouts)
  - Phase 5: ~600-950 lines (Settings + ~25 panels, Residents page/drawer/dock, Copilot, Achievements, Tours, Voice Practice)
- **Why 5 phases (and why adjacent phases should not be combined):**
  - Combining Phase 1 and Phase 2 would mix dependency/skin-registry/token contracts with high-risk Electron geometry and responsive-ladder changes across the entire Fleet shell (~1,600-2,350 LOC plus 7 Electron/ladder test suites), making review and regression isolation fragile.
  - Combining Phase 2 with Phases 3-5 would exceed a reliable single-session context window, break the operator's screen-by-screen mockup review workflow, and produce a multi-thousand-line PR spanning every subsystem.
  - Splitting Phases 3, 4, and 5 by disjoint route/overlay domain gives three bounded ~650-1,000 LOC PRs that touch non-overlapping TSX trees and CSS sections and can merge in any order after Phase 2.

## Phase Table

| Phase | File | Direct Prerequisites | Concurrency Group | Estimated Non-Test LOC | Repository |
| --- | --- | --- | --- | --- | --- |
| **Phase 1** | [phase-1-foundation-icons-primitives-orca-skins.md](phase-1-foundation-icons-primitives-orca-skins.md) | Planning PR merge | Group A (serial) | 650-950 | current repo |
| **Phase 2** | [phase-2-fleet-core-chrome.md](phase-2-fleet-core-chrome.md) | Phase 1 | Group B (serial) | 900-1,400 | current repo |
| **Phase 3** | [phase-3-triage-and-overlays.md](phase-3-triage-and-overlays.md) | Phase 2 | Group C (parallel) | 650-1,000 | current repo |
| **Phase 4** | [phase-4-authoring-and-execution-pages.md](phase-4-authoring-and-execution-pages.md) | Phase 2 | Group C (parallel) | 650-1,000 | current repo |
| **Phase 5** | [phase-5-settings-and-companion-surfaces.md](phase-5-settings-and-companion-surfaces.md) | Phase 2 | Group C (parallel) | 600-950 | current repo |

## Dependency Graph & Merge Order

```mermaid
flowchart LR
  P0[Planning PR Merge] --> P1[Phase 1: Foundation, Icons, Primitives & Orca Skins]
  P1 --> P2[Phase 2: Fleet Core Chrome]
  P2 --> P3[Phase 3: Triage & Overlays]
  P2 --> P4[Phase 4: Authoring & Execution Pages]
  P2 --> P5[Phase 5: Settings & Companion Surfaces]
```

- **Group A:** Phase 1 merges first. Leaves the app fully operable with `lucide-react`, offline `Geist`, modernized shared primitives, and working `Orca Dark` / `Orca Light` skins in Settings > Appearance.
- **Group B:** Phase 2 merges second. Upgrades the persistent Topbar, Line Strip/Drawers, Console, Board, Diff, and Files shell once shared primitives and tokens are locked.
- **Group C:** Phases 3, 4, and 5 may run concurrently once Phase 2 merges and may merge in **any order**. None consumes files, tokens, or components owned by the other two.

## Cross-Phase Contracts (Do Not Break)

1. **Shared Role Tokens (owned by Phase 1, read-only for Phases 2-5):** Phase 1 defines and locks the shared Orca semantic tokens in `:root` of `src/web/styles.css` (`--shell-frame`, `--surface-hover`, `--surface-active`, `--surface-active-border`, `--primary-fill`, `--primary-ink`, `--primary-fill-hover`, `--dialog-surface`, `--dialog-border`, `--dialog-rim`, `--elevation-floating`, `--radius-sm`, `--radius-md`, `--radius-lg`) and overrides them in `orca-dark.css`, `orca-light.css`, and existing light skins (`daylight.css`, `paper.css`). Phases 2-5 consume these tokens only and never introduce raw color literals.
2. **Icon Primitive Contract (owned by Phase 1):** `src/web/components/Icon.tsx` exports the canonical `lucide-react` sizing helper (`xs: 10`, `sm: 12`, `md: 14`, `lg: 16`, `strokeWidth: 1.75`, `aria-hidden="true"`). Phases 2-5 import icons exclusively through `lucide-react` and `Icon.tsx`; no second icon library and no new Unicode dingbats in chrome.
3. **Skin Registry & Contrast Contract (owned by Phase 1, preserved by all phases):** `SKINS` order is `["default", "daylight", "paper", "blueprint", "neon-dusk", "orca-dark", "orca-light"]`. Every skin passes `test/skins.test.ts`, `test/skin-decoration.test.ts`, `test/styles-contrast.test.ts`, and `e2e/specs/settings-skins.spec.ts`.
4. **Shell Chrome & Spacing Contract (owned by Phase 2, inherited by Phases 3-5):** `--topbar-h` stays measured dynamically via `topbarLadder.ts`; all full-page views (`#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts`, `#/settings`, `#/residents`, `#/achievements`) sit cleanly beneath `--topbar-h` inside `AppPageShell` / `.app-console` / `.app-board` without horizontal overflow or clipped drag regions.
5. **Accessible Names & Modal Inset Contract (all phases):** Zero `data-testid` attributes; preserve all ARIA roles, accessible labels, and `.modal` / `--modal-inset` / `.modal-bleed` geometry verified by `e2e/fixtures/modal-inset.ts`.
6. **Mandatory Mockup Review Gate (all phases):** Every phase presents git-ignored Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-<n>/` for its unmocked screens and receives operator approval via `request_input` before editing production code. Mockups are never committed to Git.

## Final Verification Strategy

Each phase runs targeted unit, Electron geometry, and Playwright E2E specs for its own surfaces locally (per repository standing instructions, relying on CI for the full 677-spec matrix), plus `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke`, and attaches redacted dark + light UI screenshots to its PR comment. After Phase 5 merges, ask the operator whether the completed restyle and Orca themes should get a What's New card in `src/server/whats-new-registry.ts`.
