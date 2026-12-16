# Phase 2: Settings Screen-Zone Map UI (Option B)

## 1. Outcome and Value

Deliver the **Option B: Shared Screen-Zone Map + Native Setting Rows** controls on **Settings > Voice > On screen** behind `voice-surface-placement`. While the Phase 1 pre-release gate keeps the preview hidden from operators until Phase 3 wires runtime card routing, Phase 2 builds and thoroughly verifies the complete Settings UI (Shared Screen-Zone Map with live ghost landmarks for **Live transcript**, **Speaker overlay**, **Floating mic button**, and **Status line**, plus three accessible native `.kb-row` `<optgroup>` `<select>` controls and contextual callouts) using static tests and a test-gated Playwright E2E spec.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites**: Phase 1 merged (`phase-1-contracts-persistence-and-api.md`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Implement Option B inside `src/web/components/VoiceCardPlacement.tsx` (matching the committed visual reference [mockup-unified-screen-map.html](mockup-unified-screen-map.html) at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`) when `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)` is true; preserve the existing 3-radio `Confirmation card` picker verbatim when the flag is off.
- Wire live `VoiceConfig` (`showTranscript`, `transcriptStyle`, `transcriptCorner`, `spokenReplies.speakerOverlay`) and `desktopFloating` capability (`window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")`) from `src/web/components/VoiceSettingsPanel.tsx` into `VoiceCardPlacement`.
- Add dedicated `.vsm-*` styles in `src/web/voice-cards.css` supporting dark and light skins, responsive narrow settings panes, and high-contrast focus outlines.
- Add static markup unit tests (`test/voice-card-placement-ui.test.ts`) and a Playwright E2E spec (`e2e/specs/voice-surface-placement.spec.ts`) exercising Option B with `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` and asserting that a default daemon without that test env var keeps the preview unavailable to operators.

### Non-goals
- Do not remove the Phase 1 pre-release gate (`VOICE_SURFACE_PLACEMENT_RELEASED = false` / `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`); operators must not see or enable split placement controls until Phase 3 wires live runtime routing.
- Do not modify **Live transcript** or **In the window** controls (only read their active state for ghost landmarks on the map).
- Do not change runtime card routing in `App.tsx`, `VoiceCardHost.tsx`, `VoiceCardView.tsx`, `VoiceIndicators.tsx`, or Electron main/preload files (Phase 3).
- Do not update `docs/voice.md` yet (Phase 3 updates user docs once runtime behavior matches the Settings UI).

## 4. Repository Findings and Inherited Contracts

- Inherits from Phase 1: `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` test-only gate, `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, `resolvedVoicePlacements`, `resolveEffectivePlacement`, `useUiConfig().voice.placements`, and `updateVoicePlacements`.
- `VoiceSettingsPanel.tsx` renders `<VoiceCardPlacement />` inside the `screen` (`On screen`) tab between the `voice/transcript` group and `<VoiceIndicatorSettings />`. `voice/confirmation` is already registered in `VOICE_SETTINGS_TABS` (`src/web/lib/voice-settings-tabs.ts`), so deep-link jumps from Settings search and `mission_settings` land on the section automatically.
- Visual reference `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` is committed beside this phase document on the default branch. Its split example places **Countdown & receipts** and **Errors & small notices** at **Top center** (showing active countdown, Settled receipt, and compact Error pill) and **Recipient picker** anchored at **Bottom right** with **Live transcript lifted above it**.
- Per `AGENTS.md`: never add `data-testid` or `getByTestId`; select controls by accessible role and label in Playwright specs.

## 5. File- and Component-Level Implementation Steps

1. **Props & context plumbing (`src/web/components/VoiceSettingsPanel.tsx`)**:
   - Pass live context props to `<VoiceCardPlacement />`: `voiceConfig={config}`, `desktopFloating={!!window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")}`. Keep props optional with safe defaults so existing call sites/tests stay compatible.
2. **Option B component (`src/web/components/VoiceCardPlacement.tsx`)**:
   - Gate on `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)`: when false (always true for operators until Phase 3), render the existing 3-radio `Confirmation card` fieldset unchanged.
   - When true, render `<section className="settings-group vsm-section" data-anchor="voice/confirmation" aria-labelledby="voice-surfaces-heading">`:
     - **Header**: `<h3 id="voice-surfaces-heading" className="settings-group-label">Voice surfaces placement</h3>`, brief lead text, and `<button type="button" className="btn rh-btn-sm">` **Reset all to Top center** (disabled when all 3 categories are already `"top-center"` or while saving).
     - **Shared Screen-Zone Map**:
       - `role="img"` container with a dynamic `aria-label` that accurately reflects both surface positions and stacking order relative to ghost landmarks (for example, in the split layout: `"Preview map: Send countdown and Errors at Top center floating; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."`). Never describe a corner surface as above Live transcript when Live transcript lifts above it.
       - Top strip representing the macOS menu bar with the **Tray popover** zone (shows assigned chips, or `Tray popover · empty`, or `Browser -> Top right` hint when `!desktopFloating`).
       - 3-column x 3-row spatial canvas (`Top left`, `Top center`, `Top right`; center `Mission Control workspace` watermark; `Bottom left`, `Status line` indicator when `"status-line"` is enabled, `Bottom right`).
       - Color-coded chips (`--working` for Countdown & receipts, `--danger` for Errors & small notices, `--attention` for Recipient picker & larger cards) inside their assigned zones.
       - Dimmed ghost landmarks derived from current config, ordered in the exact visual stacking order (Live transcript above corner chips in bottom corners; Speaker overlay above chips in Top right; Floating mic button below chips in Bottom left):
         - `Live transcript (lifts)` (`Bottom right`, `Bottom left`, or bottom-center `Floating capsule`) when `voiceConfig?.showTranscript !== false`.
         - `Speaker overlay` (`Top right`) when `voiceConfig?.spokenReplies.speakerOverlay !== false`.
         - `Floating mic button` (`Bottom left`) when `voice.indicators.includes("floating")`.
     - **Three native `.kb-row` controls**:
       - **Send countdown & receipts** (`id="voice-placement-countdown"`): description `"Active send timers plus Sent, Queued, and Cancelled receipts settling in place."`
       - **Errors & small notices** (`id="voice-placement-notices"`): description `"Not sent, Failed, capture-limit, stopped-agent offers, and mute errors. Compact bar at Top center; expands when needed."`
       - **Recipient picker & larger cards** (`id="voice-placement-picker"`): description `"\"Who is this for?\", \"Focus which?\", \"Which question?\", and Held behind a question cards."`
       - Each `<select className="settings-select">` groups options via `<optgroup label="Floats over all apps (macOS)">` (`Top center (pill)` / `(compact)` / `(card)`, `Tray popover`) and `<optgroup label="Inside Mission Control">` (`Top left`, `Top right`, `Bottom left`, `Bottom right`), accompanied by an inline scope badge (`Floats` vs `In window`, or `In window (browser)` when `!desktopFloating`).
     - **Dynamic contextual notes**:
       - Stacking & away note matching the unified away-alert contract: summarizes active shared zones (e.g., Top center stacks active countdowns above compact errors; Bottom right keeps the recipient picker anchored to the corner while Live transcript lifts above it; when Mission Control is unfocused, a silent desktop notification alerts you without stealing focus and existing Ask-aloud speech still plays when enabled).
       - Browser fallback note (`Top center` renders below the top bar inside the window; `Tray popover` falls back to `Top right`).
     - **Optimistic save & error recovery**: call `updateVoicePlacements({ [category]: next })` (or all 3 on Reset), display inline `role="alert"` error if save fails/times out, and allow retrying the selected value.
3. **Styling (`src/web/voice-cards.css`)**:
   - Add `.vsm-*` styles using existing semantic tokens (`--bg`, `--bg-2`, `--panel`, `--panel-2`, `--border`, `--border-soft`, `--fg`, `--muted`, `--dim`, `--working`, `--danger`, `--attention`, `--idle`) so every shipped skin (dark and light) passes contrast checks.
   - Ensure narrow settings panes wrap `.kb-row-controls` cleanly without horizontal overflow.

## 6. Data, API, Migration, and Compatibility Details

- Consumes `updateVoicePlacements` and `useUiConfig().voice` from Phase 1; introduces no new wire fields or routes.
- While `VOICE_SURFACE_PLACEMENT_RELEASED` remains `false`, real operator installs continue seeing the legacy 3-radio `Confirmation card` picker and cannot activate split placement controls until Phase 3 ships runtime routing.

## 7. Tests and Verification Commands

1. Add `test/voice-card-placement-ui.test.ts` using `renderToStaticMarkup`:
   - Flag off renders the legacy 3-radio `Confirmation card` picker.
   - Flag on (via `FeatureFlagsContext`) renders the Screen-Zone Map (`role="img"` summary confirming Live transcript is described as lifted above the bottom-right picker, matching `mockup-unified-screen-map.html`), all 3 labeled `<select>` controls with `<optgroup>` labels, live ghost landmarks toggling with `showTranscript`/`speakerOverlay`/`indicators`, browser fallback badges when `desktopFloating` is false, unified away-alert callout copy, and Reset button disabled state.
2. Add `e2e/specs/voice-surface-placement.spec.ts` (Settings coverage; Phase 3 removes the test env var and extends this same file with runtime placement & browser Tray-popover fallback tests):
   - Default-daemon check (without `MISSION_VOICE_SURFACE_PLACEMENT_TEST`): assert `voice-surface-placement` is not shown in **Settings > Feature flags** and **Settings > Voice > On screen** keeps the legacy 3-radio `Confirmation card` picker.
   - Test-gated check (disposable daemon launched with `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`): enable `voice-surface-placement`, navigate to **Settings > Voice > On screen**, configure `Send countdown & receipts = Top center`, `Errors & small notices = Top center`, `Recipient picker & larger cards = Bottom right` using role/label selectors (`getByLabel`).
   - Assert the Screen-Zone Map updates (chips + `aria-label` putting Live transcript lifted above Bottom-right picker), contextual stacking/away note matches, reload preserves all 3 selections, and **Reset all to Top center** restores uniform Top center.

Run:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-card-placement-ui.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npx playwright test e2e/specs/voice-surface-placement.spec.ts
```

## 8. Merge and Exit Criteria

- Static markup unit tests and Playwright Settings E2E spec pass cleanly with zero `data-testid` attributes, including verification that operators cannot enable the preview before Phase 3.
- Visual verification confirms Option B layout, split example, and accessible summary match `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` (Countdown + Settled receipt + Compact Error at Top center; Picker anchored at Bottom right beneath lifted Live transcript) cleanly in dark and light skins and at narrow widths.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- PR merges cleanly to release Phase 3.

## 9. Downstream Handoff

Phase 3 may rely on and must not break:
- The accessible labels on the 3 `<select>` controls (`Send countdown & receipts`, `Errors & small notices`, `Recipient picker & larger cards`) and the `Reset all to Top center` button in `VoiceCardPlacement.tsx`.
- `.vsm-*` CSS selectors in `src/web/voice-cards.css`.
- `e2e/specs/voice-surface-placement.spec.ts` as the single E2E spec file to update (removing the temporary `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` launch override once Phase 3 releases the preview flag) and extend with runtime positioning, browser Tray-popover fallback, collision, and accessibility scenarios.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Confirmed Phase 2 relies exclusively on Phase 1's exported contracts and isolates its CSS to `.vsm-*` rules so Phase 3 can add runtime zone rules cleanly without conflicts. Confirmed E2E coverage lands in the same phase that introduces the Settings UI per `AGENTS.md`.
- **Rev 3 audit (Foreman handoff repair)**: Moved the selected Option B visual reference from git-ignored `docs/mockups/voice-surface-placement/unified-screen-map.html` to committed `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.
- **Rev 4 audit (Workflow validation repair)**: Aligned Option B's rendered split scene (adding the Top-center compact error pill), `aria-label` (Live transcript lifted above Bottom-right picker), and away-alert callout with Phase 3; documented `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` test-only enablement so operators cannot see or save split layouts before Phase 3 wires live runtime routing.
