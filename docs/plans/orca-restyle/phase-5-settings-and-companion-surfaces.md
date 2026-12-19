# Phase 5: Settings & Companion Surfaces (Settings, Residents, Copilot, Achievements & Tours)

## 1. Outcome & Value

Completes the global Orca restyle across the remaining configuration and companion screens: brings **Settings** (~25 panels) to Orca's clean `SettingsGroup` form density, refines **Residents** (page, drawer, dock, profile editor), polishes **Copilot Console**, **Achievements**, **Guided Tours** (`.mc-tour`), and **Voice Practice**, leaving zero legacy unstyled pockets in the product.

## 2. Entry Criteria & Direct Prerequisites

- **Direct prerequisite:** Phase 2 merged to `main` ([phase-2-fleet-core-chrome.md](phase-2-fleet-core-chrome.md)).
- **Concurrency:** Group C (may run in parallel with Phases 3 and 4; disjoint TSX files and CSS sections).
- **Recommended agent/model:** `claude` / `claude-opus-5-5`.

## 3. Scope & Explicit Non-Goals

### In Scope
1. **Settings Shell & All ~25 Panels (`SettingsPage.tsx`, `AppearancePanel`, `DisplaySettingsPanel`, `WorktreeSettingsPanel`, `HarnessesPanel`, `ForemanSettingsPanel`, `InspectorSettingsPanel`, `ShippingSettingsPanel`, `WorkflowSettingsPanel`, `VoiceSettingsPanel`, `CostSettingsPanel`, `TaskSettingsPanel`, `LlmSettingsPanel`, `StorageSettingsPanel`, `TelemetrySettingsPanel`, `UpdateSettingsPanel`, `RestoreSettingsPanel`, `FeatureFlagsPanel`, `SettingsMatrix`, `KeyboardPanel`):**
   - Adopt Orca's settings grammar from Orca's `docs/STYLEGUIDE.md`: clean left category rail with subtle active row, centered `<= 720px` reading column where appropriate, `15px` semibold section headings outside hairline-bordered `SettingsGroup` cards, `~44px` form rows with `1px` internal row rules, `28px` compact selects, `12.5px` muted help descriptions, and crisp Lucide category icons.
   - Refine `AppearancePanel` skin thumbnails so all 7 skins (including `Orca Dark` and `Orca Light`) look crisp and immediately distinguishable.
   - Restyle Worktrees capacity bars, Foreman/Inspector/Shipping control cards, and Settings search input.
2. **Residents (`src/web/residents/*.tsx`: `ResidentsPage`, `ResidentsDrawer`, `ResidentsDock`, `ResidentProfileEditor`, `ResidentMcpServers`, `ResidentSkillSources`):**
   - Restyle profile rail, profile editor card grid, Residents drawer/edge tab, and topbar dock popover using Orca hairlines, flat cards, and subtle resident marker accents (keeping resident marker colors distinct from session-state hues).
3. **Copilot Console (`src/web/copilot/CopilotConsole.tsx`, `CopilotHighlight.tsx`, `CopilotMemory.tsx`):**
   - Align docked Copilot console (bottom/left dock, message turns, composer, header bar) with Orca's native chat canvas, rounded-lg composer, and hairline borders.
4. **Achievements, Guided Tours & Voice Practice (`src/web/achievements/*.tsx`, `src/web/tour/*.tsx`, `VoicePracticePage.tsx`):**
   - Restyle Achievements career track cards/emblems, Driver.js `.mc-tour` popover (replacing heavy orange gradient/shadow with crisp hairline surface + clean progress rail), and Voice Practice page.

### Explicit Non-Goals
- Do **not** modify any setting key, validation schema, access policy, or settings backup/restore behavior.
- Do **not** touch Fleet core (Phase 2), Overlays (Phase 3), or Library/Runs/Ensembles/Scouts (Phase 4).

## 4. Repository Findings & Inherited Contracts

- Inherits Phase 1 shared role tokens, `Icon.tsx`, `Geist` font, and `orca-dark` / `orca-light` skins, plus Phase 2's `--topbar-h` geometry.
- `src/web/styles.css` sections owned by Phase 5: Driver.js `.mc-tour` (~lines 262-580), Settings > Worktrees (~lines 582-1237), Residents Drawer (~lines 15200-16012), Resident Profiles (~lines 19492-20027), Settings Page & all settings panels (~lines 23977-29614, ~39066-39622), Standing Instructions (~lines 44250+), plus Copilot & Achievements sections.
- `test/copilot-console-electron.test.ts`, `test/residents-dock-electron.test.ts`, and `e2e/specs/a11y-settings.spec.ts` / `e2e/specs/settings-skins.spec.ts` / `e2e/specs/achievements-page.spec.ts` cover geometry and accessibility here.

## 5. Implementation Steps (Execution Order)

1. **Operator Mockup Review Gate (mandatory before code edits):**
   - Generate Dark & Light HTML mockups under `docs/mockups/orca-restyle-phase-5/` for:
     - `settings-panels.html` (Settings rail + Appearance/Display + Worktrees capacity + Foreman control cards)
     - `residents-and-copilot.html` (Residents page & editor + Residents drawer + docked Copilot console)
     - `achievements-and-tour.html` (Achievements track + Driver.js tour popover)
   - Present mockup paths and obtain operator sign-off via `request_input`; iterate until approved.
2. **Restyle Settings Page & Settings Panels:**
   - Update `SettingsPage.tsx`, `AppearancePanel.tsx`, `DisplaySettingsPanel.tsx`, `WorktreeSettingsPanel.tsx`, `ForemanSettingsPanel.tsx`, `HarnessesPanel.tsx`, and sibling settings panels + `styles.css` (~lines 582-1237, ~23977-29614, ~39066-39622).
3. **Restyle Residents Surfaces:**
   - Update `ResidentsPage`, `ResidentsDrawer`, `ResidentsDock`, `ResidentProfileEditor`, and `styles.css` (~lines 15200-16012, ~19492-20027).
4. **Restyle Copilot Console, Achievements, Tours & Voice Practice:**
   - Update `CopilotConsole`, `AchievementsPage`, `Celebrations`, `GuidedTourController`, `VoicePracticePage`, and their `styles.css` rules (~lines 262-580 and Copilot/Achievements blocks).
5. **Run unit, Electron, and targeted E2E tests**, then ask the operator whether the completed restyle and Orca themes should get a What's New card in `src/server/whats-new-registry.ts`.

## 6. Data, API & Compatibility

- Zero API, schema, or settings key changes. All `data-anchor` targets for Settings search and `copilot_show` remain identical.

## 7. Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/skins.test.ts test/style-literals.test.ts test/styles-tokens.test.ts test/styles-contrast.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/copilot-console-electron.test.ts test/residents-dock-electron.test.ts
npm run typecheck && npm run lint && npm run konsistent && npm run build && npm run smoke
npx playwright test e2e/specs/a11y-settings.spec.ts e2e/specs/settings-skins.spec.ts e2e/specs/achievements-page.spec.ts
```

## 8. Merge & Exit Criteria

- Operator approved Phase 5 mockups prior to coding; no mockups committed.
- All Settings, Residents, Copilot, Achievements, and Tour surfaces match the Orca visual system in both Orca Dark and Orca Light while preserving all 5 existing skins.
- Redacted Dark & Light PR screenshots of Settings, Residents, Copilot Console, and Achievements attached to the PR.
- Ask the developer: "Should this feature get a 'what's new' card?" (only add to `src/server/whats-new-registry.ts` if they say yes).

## 9. Downstream Handoff

- Final screen-coverage phase. Once Phases 3, 4, and 5 have all merged, the full Orca visual restyle is complete across every Mission Control route and overlay.

## 10. Cross-Phase Audit Record

- Complete-set audit across `plan.md`, `phased-plan.md`, and Phases 1-5:
  - Every approved human decision (keep Default, per-phase mockup gate, no feature flag, `lucide-react` + bundled offline `Geist`, 5-phase plan) is explicitly owned and non-overlapping.
  - Every Mission Control route (`#/fleet`, `#/library`, `#/runs`, `#/ensembles`, `#/shipped`, `#/scouts`, `#/settings/*`, `#/residents`, `#/achievements`, `#/voice-practice`) and overlay family (Attention Inbox, Dispatch, Palette, Recurring Missions, Roundup, Confirmations, Voice Cards, Copilot, Tours) is assigned to exactly one phase.
  - Group C phases (3, 4, 5) share only Phase 2 as prerequisite, touch disjoint TSX trees and `styles.css` sections, and can merge in any order.
