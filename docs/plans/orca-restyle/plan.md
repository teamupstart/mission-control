# Orca-Inspired Visual Restyle (Global Chrome + Light & Dark Skins)

## Summary & Adopted Decisions

This approved plan upgrades Mission Control's visual language globally using the design system extracted from Orca IDE (`stablyai/orca` v1.4.214) and adds two new selectable themes (**Orca Dark** and **Orca Light**) to **Settings > Appearance** alongside the five existing skins.

### Adopted Human Decisions (Revision 1 Approval)

1. **Default skin policy:** Keep `Default` as the stored default for untouched profiles and add `Orca Dark` and `Orca Light` as selectable skins in Settings > Appearance. Existing users keep their chosen palette on the upgraded chrome and icons.
2. **Mockup review cadence:** Run a **mockup review gate at the start of each phase**. Before editing production UI code, each phase generates self-contained Dark & Light HTML mockups under git-ignored `docs/mockups/` for its unmocked screens and requests operator sign-off via `request_input`, iterating until approved.
3. **Rollout strategy:** Ship each phase incrementally directly on `main` without a parallel CSS feature flag. Every merged phase keeps all existing skins, unit tests, Electron geometry tests, and Playwright E2E specs green.
4. **Icon and font dependencies:** Install `lucide-react` for uniform 12-16px vector chrome icons and bundle the OFL-licensed `Geist-Variable.woff2` (68 KB) locally so the dashboard renders offline with zero network requests.
5. **Implementation follow-up:** Decompose into merge-aware phase plans ([Phased Implementation Plan](phased-plan.md)) and schedule dependency-linked implementation tasks.

## Why Multi-Phase (5 Phases) Instead of One-Shot

- **Codebase surface area:** `src/web/styles.css` is **49,809 lines** spanning **250+ TSX components** across **10+ routes and overlay families** (`#/fleet`, `#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts`, `#/settings/*`, `#/residents`, `#/achievements`, `#/voice-practice`, plus Attention Inbox, Dispatch, Command Palette, Recurring Missions, Roundup, Copilot, and Voice cards).
- **Automated geometry & E2E guards:** The repository enforces **677 Playwright E2E specs**, **20+ Electron geometry tests**, three measured responsive ladders (`topbarLadder.ts`, `detailHeadLadder.ts`, `detailTabsLadder.ts`), and strict skin/literal guards (`test/skins.test.ts`, `test/skin-decoration.test.ts`, `test/style-literals.test.ts`, `test/styles-contrast.test.ts`, `test/styles-tokens.test.ts`).
- **Per-screen visual sign-off:** Splitting into 5 screen-grouped phases keeps each pull request reviewable and lets the operator inspect and refine mockups for every remaining view before production edits start.

## Approved Baseline Visual Reference

The initial investigation established and secured operator approval for the baseline Orca aesthetic across Console, Board, Attention Inbox, and core controls (uncommitted local artifacts in the authoring checkout):

- `docs/mockups/orca-theme/console-dark.html` (approved Console, Board, and Attention Inbox in Orca Dark)
- `docs/mockups/orca-theme/console-light.html` (approved Console, Board, and Attention Inbox in Orca Light)
- `docs/mockups/orca-theme/before-after-components.html` (approved Before vs. After component specimen)
- `docs/reports/orca-styling-audit/report.html` (complete Orca v1.4.214 CSS token and component audit)

### Core Orca Design Principles Adopted

1. **Monochrome and quiet chrome:** Neutral surfaces carry ~95% of the UI; color is reserved for compact semantic status marks (working, needs input, idle/done, held, error) and git diffs.
2. **Pure achromatic light & dark skins:**
   - **Orca Dark:** `#0a0a0a` canvas, `#141414` chat/inset surface, `#171717` card/panel, `#222222`-`#2a2a2a` shell frame, `#262626` secondary/muted controls, `rgb(255 255 255 / 0.08)` hairlines, `#f0f0f0` primary text, `#acacac` muted text, `#969696` dim text, inverted `#e5e5e5` / `#171717` primary CTA.
   - **Orca Light:** `#f5f5f5` shell frame/bg, `#fafafa` secondary nav, `#ffffff` canvas/card, `#f0f0f0` raised control, `#e5e5e5` hairlines, `#0a0a0a` primary text, `#525252` muted text, `#5e5e5e` dim text, inverted `#171717` / `#fafafa` primary CTA.
3. **Uniform vector iconography:** Replace Unicode chrome glyphs (`⌕ ⇊ ☰ ▶ ⌁ ⧉ ⚑ ◷ ⚙ ☺ ✦ ✕`) with `lucide-react` stroke icons at `16px` (default/nav), `14px` (toolbar/headers), `12px` (tabs/badges/xs controls), and `10px` (micro-chips), always `aria-hidden="true"`.
4. **Compact, flat desktop geometry:** Slim the top bar from `66px+` toward `36-40px`, retire nested `999px` pill clusters in favor of `6px-8px` controls, replace `2px` neon green rail outlines with a quiet foreground wash, replace 24px tile shadows and 20px outer halos with flat 1px hairlines (reserving elevation strictly for floating popovers, dialogs, and toasts), and frame workspaces inside a clean `8px`-radius card.
5. **Typography & spacing discipline:** Bundle offline `Geist` variable sans + `SF Mono` on a clean `14 / 13 / 12 / 11 / 10px` scale and `4px` spacing grid.

## Per-Phase Mockup Review Gate

```mermaid
flowchart LR
  M[Render Dark & Light HTML Mockups] --> R[Operator Review via request_input]
  R -->|Feedback| M
  R -->|Approved| I[Implement CSS, Icons & Components]
  I --> V[Update Ladders, Unit, Electron & E2E Tests]
  V --> P[Merge Reviewable PR]
```

- Mockups stay git-ignored under `docs/mockups/orca-restyle-phase-<n>/` and are presented in both **Orca Dark** and **Orca Light**.
- **Already approved baseline views:** Console View, Board View, Attention Inbox split dialog, and shared button/icon/row/card specimens.

## 5-Phase Implementation Overview

See [Phased Implementation Plan](phased-plan.md) for the complete sizing estimate, dependency graph, cross-phase contracts, and verification matrix:

1. [Phase 1: Foundation, Icons, Primitives & Orca Skins](phase-1-foundation-icons-primitives-orca-skins.md)
2. [Phase 2: Fleet Core Chrome](phase-2-fleet-core-chrome.md)
3. [Phase 3: Triage & Interactive Overlays](phase-3-triage-and-overlays.md)
4. [Phase 4: Authoring & Execution Pages](phase-4-authoring-and-execution-pages.md)
5. [Phase 5: Settings & Companion Surfaces](phase-5-settings-and-companion-surfaces.md)

## Cross-Cutting Constraints

- **Skin compatibility:** All five existing skin IDs (`default`, `daylight`, `paper`, `blueprint`, `neon-dusk`) stay append-only in `src/shared/skins.ts` and retain their palettes and intentional decorations while inheriting cleaner chrome and Lucide icons.
- **Token & contrast guards:** Every chrome color resolves through `:root` role tokens (`test/style-literals.test.ts`), every `var()` is declared (`test/styles-tokens.test.ts`), and every skin clears WCAG AA 4.5:1 text/state contrast (`test/skins.test.ts`, `test/styles-contrast.test.ts`).
- **Accessibility & E2E stability:** Never add `data-testid` attributes (`repository/no-test-ids`). Keep every existing accessible role, label, placeholder, and `aria-current` intact.
- **Modal inset & Electron drag regions:** Preserve `.modal`'s `--modal-inset` / `.modal-bleed` shell rule, macOS traffic-light clearance, and desktop `no-drag` exemptions.
- **No functional churn:** Visual styling, iconography, layout density, and skin tokens only; no daemon API, SQLite schema, SSE protocol, or orchestration behavior changes.
- **What's New card:** When the final phase completes, ask the operator whether the restyle and Orca themes should get a What's New card in `src/server/whats-new-registry.ts`.
