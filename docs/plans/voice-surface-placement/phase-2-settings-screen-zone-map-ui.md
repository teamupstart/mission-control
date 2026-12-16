# Phase 2: Settings Screen-Zone Map UI (Option B)

## 1. Outcome and Value

Deliver the **Option B: Shared Screen-Zone Map + Native Setting Rows** controls on **Settings > Voice > On screen** behind `voice-surface-placement`. While the Phase 1 pre-release gate keeps the preview hidden from operators until Phase 3 wires runtime card routing, Phase 2 builds and thoroughly verifies the complete Settings UI (Shared Screen-Zone Map with live ghost landmarks for **Live transcript**, **Speaker overlay**, **Floating mic button**, and **Status line**, plus three accessible native `.kb-row` `<optgroup>` `<select>` controls, keyboard-accessible failed-save retry recovery, and exact stacking/away/fallback callouts) using static tests and a test-gated Playwright E2E spec.

## 2. Entry Criteria and Direct Dependencies

- **Governing revision**: **Revision 6** (`6c6ca77b-f357-4b49-beac-2d581c965cf0`, explicitly superseding Revisions 3, 4, and 5), consumed from the default branch alongside committed `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.
- **Direct prerequisites**: Phase 1 merged (`phase-1-contracts-persistence-and-api.md`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Implement Option B inside `src/web/components/VoiceCardPlacement.tsx` (matching the committed visual reference [mockup-unified-screen-map.html](mockup-unified-screen-map.html) at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`) when `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)` is true; preserve the existing 3-radio `Confirmation card` picker verbatim when the flag is off.
- Wire live `VoiceConfig` (`showTranscript`, `transcriptStyle`, `transcriptCorner`, `spokenReplies.speakerOverlay`) and `desktopFloating` capability (`window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")`) from `src/web/components/VoiceSettingsPanel.tsx` into `VoiceCardPlacement`.
- Add dedicated `.vsm-*` styles in `src/web/voice-cards.css` supporting dark and light skins, responsive narrow settings panes, inline failed-save recovery alerts, and high-contrast focus outlines.
- Add static markup unit tests (`test/voice-card-placement-ui.test.ts`) and a Playwright E2E spec (`e2e/specs/voice-surface-placement.spec.ts`) exercising Option B (enabling the preview on a `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` daemon via authenticated `PUT /api/feature-flags` before navigating to Voice Settings), asserting keyboard recovery from a failed Settings save, and asserting that a default daemon without that test env var keeps the preview unavailable to operators.

### Non-goals
- Do not remove the Phase 1 pre-release gate (`VOICE_SURFACE_PLACEMENT_RELEASED = false` / `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`); operators must not see or enable split placement controls until Phase 3 wires live runtime routing and merges.
- Do not modify **Live transcript** or **In the window** controls (only read their active state for ghost landmarks on the map).
- Do not change runtime card routing in `App.tsx`, `VoiceCardHost.tsx`, `VoiceCardView.tsx`, `VoiceIndicators.tsx`, or Electron main/preload files (Phase 3).
- Do not update `docs/voice.md` yet (Phase 3 updates user docs once runtime behavior matches the Settings UI).

## 4. Repository Findings and Inherited Contracts

- Inherits from Phase 1: `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` + `PUT /api/feature-flags` (`{ kind: "flag", id: "voice-surface-placement", enabled: true }`) test-only enablement producer, `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, `resolvedVoicePlacements`, `resolveEffectivePlacement`, `useUiConfig().voice.placements`, and `updateVoicePlacements`.
- `VoiceSettingsPanel.tsx` renders `<VoiceCardPlacement />` inside the `screen` (`On screen`) tab between the `voice/transcript` group and `<VoiceIndicatorSettings />`. `voice/confirmation` is already registered in `VOICE_SETTINGS_TABS` (`src/web/lib/voice-settings-tabs.ts`), so deep-link jumps from Settings search and `mission_settings` land on the section automatically.
- Visual reference `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` is committed beside this phase document on the default branch. Its split example places **Countdown & receipts** and **Errors & small notices** at **Top center** (showing active countdown, Settled receipt, and compact Error pill) and **Recipient picker** anchored at **Bottom right** with **Live transcript lifted above it**, and states the exact macOS away-notification eligibility conditions.
- Per `AGENTS.md`: never add `data-testid` or `getByTestId`; select controls by accessible role and label in Playwright specs.

## 5. File- and Component-Level Implementation Steps

1. **Props & context plumbing (`src/web/components/VoiceSettingsPanel.tsx`)**:
   - Pass live context props to `<VoiceCardPlacement />`: `voiceConfig={config}`, `desktopFloating={!!window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")}`. Keep props optional with safe defaults so existing call sites/tests stay compatible.
2. **Option B component (`src/web/components/VoiceCardPlacement.tsx`)**:
   - Gate on `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)`: when false (always true for operators until Phase 3 merges), render the existing 3-radio `Confirmation card` fieldset unchanged.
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
       - Stacking & away note matching the exact runtime eligibility conditions and `mockup-unified-screen-map.html`: `"Top center stacks active countdowns above compact errors. Bottom right keeps the recipient picker anchored to the corner while Live transcript lifts above it; on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you for corner pickers and held cards without stealing focus (and existing Ask-aloud speech still plays when enabled, even if notifications are off)."` (adapting the zone summary dynamically to whichever zones are occupied).
       - Browser fallback note (`Top center` renders below the top bar inside the window; `Tray popover` falls back to `Top right`).
     - **Save state & keyboard-accessible failure recovery**:
       - Keep `committedPlacements` (last server-confirmed placements from `useUiConfig()`) separate from `failedSave: { surface: VoiceSurfaceCategory | "all"; targetPlacements: Partial<VoiceSurfacePlacements>; targetLabel: string; message: string } | null`.
       - When `updateVoicePlacements` fails or times out:
         - Revert the `<select>` value and Screen-Zone Map preview back to `committedPlacements` so the UI never displays an unpersisted value as saved AND re-selecting the failed option in the `<select>` still fires a fresh `onChange` event.
         - Render an inline `role="alert"` banner (`.vsm-save-alert`) directly below the affected control (or below the Reset header when Reset fails) stating the attempted placement and failure reason (for example, `"Couldn't save Bottom right for Recipient picker & larger cards."`), accompanied by two keyboard-focusable buttons: `<button type="button" className="btn rh-btn-sm">` **Retry** (accessible name `Retry saving <targetLabel>` or `Retry`) and `<button type="button" className="btn rh-btn-sm">` **Dismiss**.
         - Activating **Retry** via keyboard (`Tab` -> `Enter`/`Space`) or pointer re-submits the exact `targetPlacements` patch through `updateVoicePlacements`, clears `failedSave` on success, updates the `<select>` and Screen-Zone Map, and persists cleanly. Starting any new successful save also clears `failedSave`.
3. **Styling (`src/web/voice-cards.css`)**:
   - Add `.vsm-*` styles (including `.vsm-save-alert`) using existing semantic tokens (`--bg`, `--bg-2`, `--panel`, `--panel-2`, `--border`, `--border-soft`, `--fg`, `--muted`, `--dim`, `--working`, `--danger`, `--attention`, `--idle`) so every shipped skin (dark and light) passes contrast checks.
   - Ensure narrow settings panes wrap `.kb-row-controls` cleanly without horizontal overflow.

## 6. Data, API, Migration, and Compatibility Details

- Consumes `updateVoicePlacements` and `useUiConfig().voice` from Phase 1; introduces no new wire fields or routes.
- While `VOICE_SURFACE_PLACEMENT_RELEASED` remains `false`, real operator installs continue seeing the legacy 3-radio `Confirmation card` picker and cannot activate split placement controls until Phase 3 ships runtime routing and merges.

## 7. Tests and Verification Commands

1. Add `test/voice-card-placement-ui.test.ts` using `renderToStaticMarkup`:
   - Flag off renders the legacy 3-radio `Confirmation card` picker.
   - Flag on (via `FeatureFlagsContext`) renders the Screen-Zone Map (`role="img"` summary confirming Live transcript is described as lifted above the bottom-right picker, matching `mockup-unified-screen-map.html`), all 3 labeled `<select>` controls with `<optgroup>` labels, live ghost landmarks toggling with `showTranscript`/`speakerOverlay`/`indicators`, browser fallback badges when `desktopFloating` is false, exact away-alert eligibility copy (macOS unfocused + notifications enabled and granted + Ask-aloud preserved even if notifications are off), failed-save `role="alert"` markup with keyboard-focusable **Retry** and **Dismiss** buttons, and Reset button disabled state.
2. Add `e2e/specs/voice-surface-placement.spec.ts` (Settings coverage; Phase 3 removes the test env var on its branch and switches flag enablement to normal **Settings > Feature flags**):
   - **Default-daemon operator check (without `MISSION_VOICE_SURFACE_PLACEMENT_TEST`)**: assert `voice-surface-placement` is not shown in **Settings > Feature flags** and **Settings > Voice > On screen** keeps the legacy 3-radio `Confirmation card` picker.
   - **Test-gated Settings check**: launch the disposable E2E test daemon with `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`, call authenticated `PUT /api/feature-flags` with `{ kind: "flag", id: "voice-surface-placement", enabled: true }` (using the test harness daemon helper) BEFORE opening **Settings > Voice > On screen**, then configure `Send countdown & receipts = Top center`, `Errors & small notices = Top center`, `Recipient picker & larger cards = Bottom right` using role/label selectors (`getByLabel`).
   - Assert the Screen-Zone Map updates (chips + `aria-label` putting Live transcript lifted above Bottom-right picker), contextual stacking/away note includes the enabled/granted notification condition and preserved Ask-aloud behavior, reload preserves all 3 selections, and **Reset all to Top center** restores uniform Top center.
   - **Failed-save keyboard recovery check**: intercept the first `PUT /api/voice/placements` request to return HTTP `500`, change `Recipient picker & larger cards` to `Bottom right` using keyboard navigation, assert the inline `role="alert"` appears and the `<select>` value reverts to the committed server value (`top-center`), Tab to the **Retry** button and press `Enter` (allowing the retried `PUT /api/voice/placements` to succeed), assert the alert clears, the `<select>` and Screen-Zone Map update to `Bottom right`, and `page.reload()` preserves `Bottom right`.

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

- Static markup unit tests and Playwright Settings E2E spec pass cleanly with zero `data-testid` attributes, including verification that operators cannot enable the preview before Phase 3, that the test-gated daemon enables it via `PUT /api/feature-flags`, and that keyboard Retry recovers cleanly from a failed Settings save.
- Visual verification confirms Option B layout, split example, accessible summary, and away-alert copy match `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` cleanly in dark and light skins and at narrow widths.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- PR merges cleanly to release Phase 3.

## 9. Downstream Handoff

Phase 3 may rely on and must not break:
- The accessible labels on the 3 `<select>` controls (`Send countdown & receipts`, `Errors & small notices`, `Recipient picker & larger cards`), the `Reset all to Top center` button, and the failed-save `role="alert"` **Retry** / **Dismiss** controls in `VoiceCardPlacement.tsx`.
- `.vsm-*` CSS selectors in `src/web/voice-cards.css`.
- `e2e/specs/voice-surface-placement.spec.ts` as the single E2E spec file to update on the Phase 3 branch (removing `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` and the `PUT /api/feature-flags` test workaround when Phase 3 removes the pre-release gate before final verification) and extend with runtime positioning, browser Tray-popover fallback, narrow-viewport competing-stack reflow, in-flight host-move survival, and accessibility scenarios.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Confirmed Phase 2 relies exclusively on Phase 1's exported contracts and isolates its CSS to `.vsm-*` rules.
- **Rev 3 audit**: Moved selected Option B visual reference to committed `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.
- **Rev 4 audit**: Aligned split scene, `aria-label`, and pre-release test gate with Phase 3.
- **Rev 5 audit**: Aligned Settings away-alert copy with Phase 3's exact macOS enabled/granted notification condition and preserved Ask-aloud behavior; specified authenticated `PUT /api/feature-flags` under `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` as the concrete producer enabling the hidden preview before Playwright navigates to Voice Settings.
- **Rev 6 audit (Repair Round 2 complete)**: Recorded Revision 6 as governing revision; specified exact failed-save revert (`committedPlacements`) + inline `role="alert"` keyboard **Retry** / **Dismiss** recovery and added a Playwright test case failing one `PUT /api/voice/placements` save, retrying via keyboard, and verifying reload persistence.