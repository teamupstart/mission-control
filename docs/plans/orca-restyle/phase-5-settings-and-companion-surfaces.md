# Phase 5: Settings & Companion Surfaces (Settings, Residents, Copilot, Achievements & Tours)

## 1. Outcome & Value

Completes the global Orca restyle across the remaining configuration and companion screens: brings **Settings** (~25 panels) to Orca's clean `SettingsGroup` form density, refines **Residents** (page, drawer, dock, profile editor), polishes **Copilot Console**, **Achievements**, **Guided Tours** (`.mc-tour`), and **Voice Practice**, leaving zero legacy unstyled pockets in the product.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 2 merged to `main` ([phase-2-fleet-core-chrome.md](phase-2-fleet-core-chrome.md)).
- **Concurrency:** Group C (may run in parallel with Phases 3 and 4; disjoint TSX files and `styles.css` section banners).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Settings Shell & All ~25 Panels (`SettingsPage.tsx`, `AppearancePanel`, `DisplaySettingsPanel`, `WorktreeSettingsPanel`, `HarnessesPanel`, `ForemanSettingsPanel`, `InspectorSettingsPanel`, `ShippingSettingsPanel`, `WorkflowSettingsPanel`, `VoiceSettingsPanel`, `CostSettingsPanel`, `TaskSettingsPanel`, `LlmSettingsPanel`, `StorageSettingsPanel`, `TelemetrySettingsPanel`, `UpdateSettingsPanel`, `RestoreSettingsPanel`, `FeatureFlagsPanel`, `SettingsMatrix`, `KeyboardPanel`):**
   - Adopt Orca's settings grammar from Orca's `docs/STYLEGUIDE.md`: clean left category rail with subtle active row, centered `<= 720px` reading column where appropriate, `15px` semibold section headings outside hairline-bordered `SettingsGroup` cards, `~44px` form rows with `1px` internal row rules, `28px` compact selects, `12.5px` muted help descriptions, and `<Icon />` category icons.
   - Refine `AppearancePanel` skin thumbnails so all 7 skins (including `Orca Dark` and `Orca Light`) look crisp and immediately distinguishable.
   - Restyle Worktrees capacity bars, Foreman/Inspector/Shipping control cards, and Settings rail search trigger (`.settings-rail-search*`, leaving `.pal*` Command Palette panel to Phase 3).
2. **Residents (`src/web/residents/*.tsx`: `ResidentsPage`, `ResidentsDrawer`, `ResidentsDock`, `ResidentProfileEditor`, `ResidentMcpServers`, `ResidentSkillSources`):**
   - Restyle profile rail, profile editor card grid, Residents drawer/edge tab, and topbar dock popover using Orca hairlines, flat cards, `<Icon />`, and subtle resident marker accents (keeping resident marker colors distinct from session-state hues).
3. **Copilot Console (`src/web/copilot/CopilotConsole.tsx`, `CopilotHighlight.tsx`, `CopilotMemory.tsx`):**
   - Align docked Copilot console (bottom/left dock, message turns, composer, header bar) with Orca's native chat canvas, `10px`-radius composer, and hairline borders.
4. **Achievements, Guided Tours & Voice Practice (`src/web/achievements/*.tsx`, `src/web/tour/*.tsx`, `VoicePracticePage.tsx`):**
   - Restyle Achievements career track cards/emblems, Driver.js `.mc-tour` popover (replacing heavy orange gradient/shadow with crisp hairline surface + clean progress rail), and Voice Practice page.
5. **Playwright E2E coverage (required by `AGENTS.md`):**
   - Add or extend Playwright specs covering Phase 5 surfaces (e.g., extending `e2e/specs/a11y-settings.spec.ts` and `e2e/specs/achievements-page.spec.ts` or adding `e2e/specs/orca-settings-companions.spec.ts`) asserting visible controls, preserved accessible names on icon-only buttons, Settings category/group navigation and skin thumbnails, Residents, Copilot Console, Achievements, and Tour/Voice Practice states.

### Explicit Non-Goals
- Do **not** modify any setting key, validation schema, access policy, or settings backup/restore behavior.
- Do **not** touch `.pal*` (Command Palette) or `/* ---- public product feedback ---- */` (owned by Phase 3).
- Do **not** touch Fleet core (Phase 2), Overlays (Phase 3), or Library/Runs/Ensembles/Scouts (Phase 4).

## 4. Repository Findings & Inherited Contracts

- Inherits Phase 1 shared role tokens, `<Icon />` / `ICON_SIZES`, `Geist` font, and `orca-dark` / `orca-light` skins, plus Phase 2's `--topbar-h` geometry.
- **Disjoint `styles.css` ownership (by banner & selector prefix):**
  - Driver.js `.driver-popover.mc-tour` and `/* ---- tour catalog ---- */` (`.mc-tour*`, `.tour-*`)
  - `/* ---- Settings > Worktrees ... ---- */`, `/* ---- Settings restore ---- */`, `/* ---- settings (topbar gear + keybindings editor) ---- */`, `/* ---- settings page ---- */`, `/* ---- settings search (Phase 5) ---- */` (`.settings-rail-search*` only; `.pal*` belongs to Phase 3), `/* ---- skills ... ---- */`, `/* ---- Harnesses ... ---- */`, `/* ---- Task sources ... ---- */`, `/* ---- Cost ... ---- */`, `/* ---- Foreman ... ---- */`, `/* ---- Models/Workflows/Inspector/Shipping/Conductor/Trust/Trusted folders ... ---- */`, `/* ---- settings: layout picker / skin picker / toggle row / Display ... ---- */`, `/* ---- Standing instructions ---- */`, `/* ---- Telemetry settings ---- */`, `/* ---- Settings > Voice ... ---- */`, `/* ---- Settings > Worktrees > Leftover checkouts / Automatic cleanup ---- */`, `/* ---- First-run clone card ... ---- */` (`.settings-*`, `.wt-*`, `.foreman-*`, `.si-*`)
  - `/* ---- Residents drawer ---- */`, `/* ---- resident profiles (#/residents) ---- */`, `/* ---- Residents: the board marker, the Console band and the top-bar dock ---- */`, Resident skill sources & MCP servers (`.resident-*`, `.residents-*`)
  - `VoicePracticePage` (`.vp-*`)
  - `/* ---- Achievements: the Career track ... ---- */` and `/* ---- Achievements: celebrations ---- */` (`.achievement-*`, `.achievements-*`, `.ladder-card-*`, `.celebration-*`)
  - `COPILOT CONSOLE` block + Copilot memory/highlight rules (`.copilot-*`)
- `test/copilot-console-electron.test.ts`, `test/residents-dock-electron.test.ts`, and `e2e/specs/a11y-settings.spec.ts` / `e2e/specs/settings-skins.spec.ts` / `e2e/specs/achievements-page.spec.ts` cover geometry and accessibility here.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Generate Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-5/` for:
     - `settings-panels.html` (Settings rail + Appearance/Display + Worktrees capacity + Foreman control cards)
     - `residents-and-copilot.html` (Residents page & editor + Residents drawer + docked Copilot console)
     - `achievements-and-tour.html` (Achievements track + Driver.js tour popover)
   - Present mockup paths and obtain operator sign-off via `request_input`; iterate until approved.
2. **Restyle Settings Page & Settings Panels:**
   - Update `SettingsPage.tsx`, `AppearancePanel.tsx`, `DisplaySettingsPanel.tsx`, `WorktreeSettingsPanel.tsx`, `ForemanSettingsPanel.tsx`, `HarnessesPanel.tsx`, and sibling settings panels + their owned `styles.css` banners.
3. **Restyle Residents Surfaces:**
   - Update `ResidentsPage`, `ResidentsDrawer`, `ResidentsDock`, `ResidentProfileEditor`, and their owned `styles.css` banners.
4. **Restyle Copilot Console, Achievements, Tours & Voice Practice:**
   - Update `CopilotConsole`, `AchievementsPage`, `Celebrations`, `GuidedTourController`, `VoicePracticePage`, and their owned `styles.css` banners.
5. **Add/extend Playwright specs and verify:**
   - Add or extend Playwright E2E specs asserting visible controls and states across Settings, Residents, Copilot Console, Achievements, Tours, and Voice Practice; run unit, Electron, and Playwright verification.
   - **Last Group C phase check:** Before finalizing the PR, check whether Phases 3 and 4 have already merged to `main`. If both have merged (so Phase 5 finishes the full restyle), ask the developer: `"Should this feature get a 'what's new' card?"` and only add an entry to `src/server/whats-new-registry.ts` if they say yes.

## 6. Data, API & Compatibility

- Zero API, schema, or settings key changes. All `data-anchor` targets for Settings search and `copilot_show` remain identical.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/skins.test.ts test/style-literals.test.ts test/styles-tokens.test.ts test/styles-contrast.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/copilot-console-electron.test.ts test/residents-dock-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/a11y-settings.spec.ts e2e/specs/settings-skins.spec.ts e2e/specs/achievements-page.spec.ts
```
(Also run any newly added Phase 5 Playwright spec file.)

## 8. Merge & Exit Criteria

- Operator approved Phase 5 mockups prior to coding; no mockups committed.
- All Settings, Residents, Copilot, Achievements, and Tour surfaces match the Orca visual system across Orca Dark, Orca Light, and all 5 existing skins.
- New/extended Playwright spec, Electron tests, and targeted E2E specs pass; redacted Dark & Light PR screenshots of Settings, Residents, Copilot Console, and Achievements attached to the PR.
- If Phases 3 and 4 have already merged to `main`, developer has been asked the What's New card question.

## 9. Downstream Handoff

- Disjoint from Phases 3 and 4. Once Phases 3, 4, and 5 have all merged (in any order), the full Orca visual restyle is complete across every Mission Control route and overlay.

## 10. Cross-Phase Audit Record

- Revision 2: Complete-set audit confirming every approved human decision and every Mission Control route/overlay is assigned to exactly one phase.
- Revision 3 (Inspector round 1 reconciliation): Added mandatory Playwright spec step; replaced stale `styles.css` line ranges with verified banner comments and selector prefixes explicitly covering Copilot Console, Achievements, Voice Practice, Driver.js tours, Settings (`.settings-rail-search*` only; `.pal*` and `public product feedback` belong to Phase 3), and Residents; pinned `<Icon />` API; moved the What's New card prompt from Phase-5-only to whichever Group C phase (3, 4, or 5) merges last.
