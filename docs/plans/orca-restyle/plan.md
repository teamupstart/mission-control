# Orca-Inspired Visual Restyle (Global Chrome + Light & Dark Skins)

## Summary & Adopted Decisions

This approved plan upgrades Mission Control's visual language globally using the design system extracted from Orca IDE (`stablyai/orca` v1.4.214) and adds two new selectable themes (**Orca Dark** and **Orca Light**) to **Settings > Appearance** alongside the five existing skins.

### Adopted Human Decisions (Revision 1 Approval)

1. **Default skin policy:** Keep `Default` as the stored default for untouched profiles and add `Orca Dark` and `Orca Light` as selectable skins in Settings > Appearance. Existing users keep their chosen palette on the upgraded chrome and icons.
2. **Mockup review cadence:** Run a **mockup review gate at the start of each phase**. Before editing production UI code, each phase generates self-contained Dark & Light HTML mockups under git-ignored `docs/mockups/` for its surfaces and requests operator sign-off via `request_input`, iterating until approved.
3. **Rollout strategy (explicit operator waiver of preview feature flag):** Ship each phase incrementally directly on `main` without a parallel CSS feature flag. Although `AGENTS.md` and `docs/feature-flags.md` require preview feature flags for new user-facing features (with no built-in visual-restyle exemption), the operator explicitly waived that requirement in Revision 1 review (`67dafb71-fbd1-4b65-ae93-f5c84c3e64fa`) because (a) `Orca Dark` and `Orca Light` are already opt-in skins while `Default` remains the default for untouched profiles, and (b) duplicating a 49,809-line CSS stylesheet behind a runtime flag would introduce severe drift risk for pure chrome and iconography changes with zero behavioral or API changes. Every merged phase keeps all existing skins, unit tests, Electron geometry tests, and Playwright E2E specs green.
4. **Icon and font dependencies:** Install `lucide-react` for uniform 10-16px vector chrome icons and bundle the OFL-licensed `Geist-Variable.woff2` (68 KB) locally so the dashboard renders offline with zero network requests.
5. **Implementation follow-up:** Decompose into merge-aware phase plans ([Phased Implementation Plan](phased-plan.md)) and schedule dependency-linked implementation tasks.

## Why Multi-Phase (5 Phases) Instead of One-Shot

- **Codebase surface area:** `src/web/styles.css` is **49,809 lines** spanning **250+ TSX components** across **10+ routes and overlay families** (`#/fleet`, `#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts`, `#/settings/*`, `#/residents`, `#/achievements`, `#/voice-practice`, plus Attention Inbox, Dispatch, Command Palette, Recurring Missions, Roundup, Copilot, and Voice cards).
- **Automated geometry & E2E guards:** The repository enforces **677 Playwright E2E specs**, **20+ Electron geometry tests**, three measured responsive ladders (`topbarLadder.ts`, `detailHeadLadder.ts`, `detailTabsLadder.ts`), and strict skin/literal guards (`test/skins.test.ts`, `test/skin-decoration.test.ts`, `test/style-literals.test.ts`, `test/styles-contrast.test.ts`, `test/styles-tokens.test.ts`).
- **Per-screen visual sign-off:** Splitting into 5 screen-grouped phases keeps each pull request reviewable and lets the operator inspect and refine mockups for every remaining view before production edits start.

## Approved Baseline Surface Specification

The initial investigation secured operator approval for the Orca visual direction using HTML mockups that were first drawn in the planning worktree. At the operator's request in Phase 1, the three approved mockups are kept with this plan so every phase's worktree can open them: [console-dark.html](mockups/console-dark.html), [console-light.html](mockups/console-light.html) and [before-after-components.html](mockups/before-after-components.html). Every phase uses them as the **visual reference** for its surfaces, alongside the committed specification below. Where the two disagree, the phase raises it at its mockup review gate. The planning worktree's styling audit report stays uncommitted, because repository policy keeps Mission Control `report.html` artifacts out of Git.

### Core Orca Design Principles Adopted

1. **Monochrome and quiet chrome:** Neutral surfaces carry ~95% of the UI; color is reserved for compact semantic status marks (working, needs input, idle/done, held, error) and git diffs.
2. **Pure achromatic light & dark skins:**
   - **Orca Dark:** `#0a0a0a` canvas (`--bg`), `#141414` chat/inset surface (`--bg-2`), `#171717` card/panel (`--panel`), `#262626` raised control (`--panel-2`), `#1e1e1e`-`#242424` shell frame (`--shell-frame`), `rgb(255 255 255 / 0.08)` hairlines, `#f0f0f0` primary text, `#acacac` muted text, `#969696` dim text, inverted `#e5e5e5` / `#171717` primary CTA.
   - **Orca Light:** `#f5f5f5` shell frame/bg (`--bg`), `#fafafa` secondary nav (`--bg-2`), `#ffffff` canvas/card (`--panel`), `#f0f0f0` raised control (`--panel-2`), `#e5e5e5` hairlines, `#0a0a0a` primary text, `#525252` muted text, `#5e5e5e` dim text, inverted `#171717` / `#fafafa` primary CTA.
3. **Uniform vector iconography:** Replace Unicode chrome glyphs (`⌕ ⇊ ☰ ▶ ⌁ ⧉ ⚑ ◷ ⚙ ☺ ✦ ✕`) with `lucide-react` stroke icons via `src/web/components/Icon.tsx` (`xs: 10px`, `sm: 12px`, `md: 14px`, `lg: 16px`, `strokeWidth: 1.75`, always `aria-hidden="true"`).
4. **Typography & spacing discipline:** Bundle offline `Geist` variable sans + `SF Mono` on a clean `14 / 13 / 12 / 11 / 10px` scale and `4px` spacing grid.

### Per-Surface Approved Baseline Geometry & States

| Surface | Approved Geometry, Borders & States |
| --- | --- |
| **Shared Primitives** | Control heights `26px` (compact/tab), `28px` (toolbar/select), `32px` (form/modal CTA); `6px` (`--radius-sm`) corners on buttons/inputs/tabs, `8px` (`--radius-md`) on cards/panels, `10px` (`--radius-lg`) on dialogs/composer. Default `.btn` uses neutral `1px solid var(--border)` (never blue-tinted) with `--surface-hover` on hover. Primary CTA uses inverted monochrome `--primary-fill` / `--primary-ink` (`--primary-fill-hover` on hover). Back-out actions (`Cancel`, `Close`, `Remind later`) use quiet borderless ghost styling. Destructive solid red is reserved strictly for irreversible actions (`Kill`, `Delete`). Floating overlays/dialogs/toasts use `--dialog-surface`, `1px solid var(--dialog-border)`, inset top `--dialog-rim`, and `--elevation-floating`. |
| **Topbar** | Single-row `36-40px` chrome bar on `--shell-frame` with `1px` bottom hairline (`--border`). Flat `6px` page segments (`.page-seg`) and search/filter input (`.filter-box`) replace nested `999px` pill clusters. Compact `14px` Lucide icons for search, schedules, residents, copilot, settings, and alerts. Monochrome inverted `.dispatch-btn` CTA. Preserves macOS desktop traffic-light `padding-left` and all `no-drag` exemptions. |
| **Console View** | Outer surround on `--shell-frame`. Left session rail (`240-280px`) separated by a `1px` hairline seam; active `.rail-row.selected` uses quiet `--surface-active` fill + `1px solid var(--surface-active-border)` instead of a `2px` neon green outline (preserving a clear `:focus-visible` keyboard ring). Right session detail framed inside an `8px`-radius card on `--bg-2`/`--panel` with `1px` hairline border. `36px` detail header with `26px` `6px`-radius pill tabs (replacing blue bottom-border tabs) and `14px` Lucide toolbar actions. Bottom composer framed in a `10px`-radius hairline box with inline model/mode/effort controls and a circular monochrome primary send button. |
| **Board View** | Kanban lanes modeled on Orca's `WorkspaceKanbanStatusLane`: `6px` radius, `1px` hairline border, `2px` semantic top accent bar (`border-top`), `36px` lane header with `14px` Lucide status icon + muted count badge. Flat `.tile` cards on `--panel` with `1px` hairline border, subtle hover border lift, quiet keyboard focus/selection ring, and zero linear card gradient, zero `24px` drop shadow, and zero `20px` outer halo. |
| **Attention Inbox Split Dialog** | Centered `10px`-radius modal on `--dialog-surface` with `1px solid var(--dialog-border)`, inset `--dialog-rim`, and `--elevation-floating` (honoring `--modal-inset` / `.modal-bleed`). Compact header with pill filter tabs (`All`, `Questions`, `Plans`, `Held`), `1px` vertical divider between compact queue list and detail pane, flat selectable option cards (`1px` border lifting to `--border-strong` + crisp radio indicator + subtle `Recommended` badge when selected), quiet ghost `Remind later` / `Cancel`, and monochrome inverted `Submit` primary CTA. |

## Per-Phase Mockup Review Gate

```mermaid
flowchart LR
  M[Render Dark & Light HTML Mockups] --> R[Operator Review via request_input]
  R -->|Feedback| M
  R -->|Approved| I[Implement CSS, Icons & Components]
  I --> V[Write Playwright Specs & Verify Suite]
  V --> P[Merge Reviewable PR]
```

- Mockups stay git-ignored under `docs/mockups/orca-restyle-phase-<n>/` and are presented in both **Orca Dark** and **Orca Light**.
- Each phase uses the committed **Approved Baseline Surface Specification** above for already-approved views (and may include a confirmation frame alongside its unmocked screens if any detail needs visual sign-off during that phase's mockup gate).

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
- **Accessibility & E2E coverage:** Never add `data-testid` attributes (`repository/no-test-ids`). Keep every existing accessible role, label, placeholder, and `aria-current` intact. Per `AGENTS.md`, **every phase (Phases 1-5) adds or extends Playwright specs in `e2e/`** asserting its user-visible UI changes.
- **Modal inset & Electron drag regions:** Preserve `.modal`'s `--modal-inset` / `.modal-bleed` shell rule (`e2e/fixtures/modal-inset.ts`), macOS traffic-light clearance, and desktop `no-drag` exemptions.
- **No functional churn:** Visual styling, iconography, layout density, and skin tokens only; no daemon API, SQLite schema, SSE protocol, or orchestration behavior changes.
- **What's New card:** Because Group C phases (3, 4, and 5) can merge in any order, whichever Group C phase merges **last** asks the developer `"Should this feature get a 'what's new' card?"` and only adds an entry to `src/server/whats-new-registry.ts` if they say yes.
