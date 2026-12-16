# Phase 2: Settings Screen-Zone Map UI (Option B)

## 1. Outcome and Value

Deliver the **Option B: Shared Screen-Zone Map + Native Setting Rows** controls on **Settings > Voice > On screen** behind `voice-surface-placement`. While the Phase 1 pre-release gate keeps the preview hidden from operators until Phase 3 wires runtime card routing, Phase 2 builds and thoroughly verifies the complete Settings UI (Shared Screen-Zone Map with desktop- and browser-accurate effective chip placement and live ghost landmarks for **Live transcript**, **Speaker overlay**, **Floating mic button**, and **Status line**, plus three accessible native `.kb-row` `<optgroup>` `<select>` controls whose labels reflect desktop vs. browser behavior while preserving saved values, keyboard-accessible failed-save retry recovery, and exact stacking/away/fallback callouts) using static tests and a test-gated Playwright E2E spec.

## 2. Entry Criteria and Direct Dependencies

- **Governing revision**: **Revision 20** (`6c6ca77b-f357-4b49-beac-2d581c965cf0`, explicitly superseding Revisions 3 through 19 under Intent Version 3), consumed from the default branch alongside committed `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.
- **Direct prerequisites**: Phase 1 merged (`phase-1-contracts-persistence-and-api.md`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Implement Option B inside `src/web/components/VoiceCardPlacement.tsx` (matching the committed visual reference [mockup-unified-screen-map.html](mockup-unified-screen-map.html) at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` on macOS Desktop, and communicating effective in-window placements in browsers while preserving saved values) when `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)` is true; preserve the existing 3-radio `Confirmation card` picker verbatim when the flag is off.
- Wire live `VoiceConfig` (`showTranscript`, `transcriptStyle`, `transcriptCorner`, `spokenReplies.speakerOverlay`) and `desktopFloating` capability (`window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")`) from `src/web/components/VoiceSettingsPanel.tsx` into `VoiceCardPlacement`.
- Add dedicated `.vsm-*` styles in `src/web/voice-cards.css` supporting dark and light skins, responsive narrow settings panes, inline failed-save recovery alerts, and high-contrast focus outlines.
- Add static markup unit tests (`test/voice-card-placement-ui.test.ts`) and a Playwright E2E spec (`e2e/specs/voice-surface-placement.spec.ts`, run via `npm run test:e2e -- e2e/specs/voice-surface-placement.spec.ts`) exercising Option B (enabling the preview on a `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` daemon via authenticated `PUT /api/feature-flags` before navigating to Voice Settings), asserting desktop vs. browser effective labels/map chips/accessible summary, asserting keyboard recovery from a failed Settings save, and asserting that a default daemon without that test env var keeps the preview unavailable to operators.

### Non-goals
- Do not remove the Phase 1 pre-release gate (`VOICE_SURFACE_PLACEMENT_RELEASED = false` / `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`); operators must not see or enable split placement controls until Phase 3 wires live runtime routing and merges.
- Do not modify **Live transcript** or **In the window** controls (only read their active state for ghost landmarks on the map).
- Do not change runtime card routing in `App.tsx`, `VoiceCardHost.tsx`, `VoiceCardView.tsx`, `VoiceIndicators.tsx`, or Electron main/preload files (Phase 3).
- Do not update `docs/voice.md` yet (Phase 3 updates user docs once runtime behavior matches the Settings UI).

## 4. Repository Findings and Inherited Contracts

- Inherits from Phase 1: `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` + `PUT /api/feature-flags` (`{ kind: "flag", id: "voice-surface-placement", enabled: true }`) test-only enablement producer, `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, `resolvedVoicePlacements`, `resolveEffectivePlacement`, `useUiConfig().voice.placements`, and `updateVoicePlacements`.
- `VoiceSettingsPanel.tsx` renders `<VoiceCardPlacement />` inside the `screen` (`On screen`) tab between the `voice/transcript` group and `<VoiceIndicatorSettings />`. `voice/confirmation` is already registered in `VOICE_SETTINGS_TABS` (`src/web/lib/voice-settings-tabs.ts`), so deep-link jumps from Settings search and `mission_settings` land on the section automatically.
- Visual reference `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` is committed beside this phase document on the default branch. Its desktop split example places **Countdown & receipts** and **Errors & small notices** at **Top center** (showing active countdown, Settled receipt, and compact Error pill) and **Recipient picker** anchored at **Bottom right** with **Live transcript lifted above it**, and states the exact macOS away-notification eligibility conditions and browser fallback rules.
- Per `AGENTS.md` and `e2e/README.md`: never add `data-testid` or `getByTestId`; select controls by accessible role and label; and run focused browser specs through `npm run test:e2e -- e2e/specs/<spec>.spec.ts` so `e2e/playwright.config.ts`, temp-dir sweeps, transform cache, and host lease apply.

## 5. File- and Component-Level Implementation Steps

1. **Props & context plumbing (`src/web/components/VoiceSettingsPanel.tsx`)**:
   - Pass live context props to `<VoiceCardPlacement />`: `voiceConfig={config}`, `desktopFloating={!!window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")}`. Keep props optional with safe defaults so existing call sites/tests stay compatible.
2. **Option B component (`src/web/components/VoiceCardPlacement.tsx`)**:
   - Gate on `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)`: when false (always true for operators until Phase 3 merges), render the existing 3-radio `Confirmation card` fieldset unchanged.
   - When true, render `<section className="settings-group vsm-section" data-anchor="voice/confirmation" aria-labelledby="voice-surfaces-heading">`:
     - **Header**: `<h3 id="voice-surfaces-heading" className="settings-group-label">Voice surfaces placement</h3>`, brief lead text, and `<button type="button" className="btn rh-btn-sm">` **Reset all to Top center** (disabled when all 3 categories are already `"top-center"` or while saving).
     - **Shared Screen-Zone Map (Desktop & Browser-Accurate)**:
       - Compute each category's rendered target on the map via `resolveEffectivePlacement(placements[category], desktopFloating)` so the map always matches runtime behavior:
         - When `desktopFloating === true` (macOS Desktop): `"top-center"` renders its chip in the floating Top center zone and `"tray-popover"` renders its chip in the menu-bar **Tray popover** zone; all four corners render inside their respective window cells.
         - When `desktopFloating === false` (browsers / non-floating shells): `"top-center"` renders its chip inside the in-window `Top center` cell (below the window top bar); `"tray-popover"` renders its chip inside the in-window `Top right` cell (below the `Speaker overlay` ghost, badged `From Tray popover`) while the dimmed menu-bar tray slot displays `Tray popover · browser -> Top right` with no live chip. The underlying saved value in `<select>` remains `"top-center"` or `"tray-popover"` so browser sessions never overwrite desktop preferences.
       - `role="img"` container with a dynamic `aria-label` that accurately reflects both effective surface positions and stacking order relative to ghost landmarks:
         - On macOS Desktop (split example): `"Preview map: Send countdown and Errors at Top center floating; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."`
         - In a browser (`desktopFloating === false`): state `"Preview map (browser): ..."` with each surface's effective in-window zone and saved fallback note when applicable (for example: `"Preview map (browser): Send countdown at Top center inside window; Errors (saved as Tray popover) at Top right inside window below Speaker overlay; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."`). Never claim a surface floats over other apps in browser mode, and never describe a corner surface as above Live transcript when Live transcript lifts above it.
       - Top strip representing the macOS menu bar with the **Tray popover** zone.
       - 3-column x 3-row spatial canvas (`Top left`, `Top center`, `Top right`; center `Mission Control workspace` watermark; `Bottom left`, `Status line` indicator when `"status-line"` is enabled, `Bottom right`).
       - Color-coded chips (`--working` for Countdown & receipts, `--danger` for Errors & small notices, `--attention` for Recipient picker & larger cards) inside their effective zones.
       - Dimmed ghost landmarks derived from current config, ordered in the exact visual stacking order (Live transcript above corner chips in bottom corners; Speaker overlay above chips in Top right; Floating mic button below chips in Bottom left):
         - `Live transcript (lifts)` (`Bottom right`, `Bottom left`, or bottom-center `Floating capsule`) when `voiceConfig?.showTranscript !== false`.
         - `Speaker overlay` (`Top right`) when `voiceConfig?.spokenReplies.speakerOverlay !== false`.
         - `Floating mic button` (`Bottom left`) when `voice.indicators.includes("floating")`.
     - **Three native `.kb-row` controls**:
       - **Send countdown & receipts** (`id="voice-placement-countdown"`): description `"Active send timers plus Sent, Queued, and Cancelled receipts settling in place."`
       - **Errors & small notices** (`id="voice-placement-notices"`): description `"Not sent, Failed, capture-limit, stopped-agent offers, and mute errors. Compact bar at Top center; expands when needed."`
       - **Recipient picker & larger cards** (`id="voice-placement-picker"`): description `"\"Who is this for?\", \"Focus which?\", \"Which question?\", and Held behind a question cards."`
       - Each `<select className="settings-select">` keeps exact persisted `<option value="...">` values (`"top-center"`, `"tray-popover"`, `"top-left"`, `"top-right"`, `"bottom-left"`, `"bottom-right"`) while adapting `<optgroup>` labels, option captions, and inline scope badges to `desktopFloating`:
         - When `desktopFloating === true`: `<optgroup label="Floats over all apps (macOS)">` (`Top center (pill)` / `(compact)` / `(card)`, `Tray popover`) and `<optgroup label="Inside Mission Control">` (`Top left`, `Top right`, `Bottom left`, `Bottom right`), with inline scope badge `Floats` vs `In window`.
         - When `desktopFloating === false`: `<optgroup label="Inside Mission Control (desktop floating options)">` (`Top center (in window, below top bar)`, `Tray popover (renders at Top right in browser)`) and `<optgroup label="Inside Mission Control">` (`Top left`, `Top right`, `Bottom left`, `Bottom right`), with inline scope badges `In window (browser)` for `top-center`, `Top right (browser fallback)` for `tray-popover`, and `In window` for the four corners.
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

- Consumes `updateVoicePlacements`, `resolveEffectivePlacement`, and `useUiConfig().voice` from Phase 1; introduces no new wire fields or routes.
- While `VOICE_SURFACE_PLACEMENT_RELEASED` remains `false`, real operator installs continue seeing the legacy 3-radio `Confirmation card` picker and cannot activate split placement controls until Phase 3 ships runtime routing and merges.

## 7. Tests and Verification Commands

1. Add `test/voice-card-placement-ui.test.ts` using `renderToStaticMarkup`:
   - Flag off renders the legacy 3-radio `Confirmation card` picker.
   - Flag on (`desktopFloating: true`) renders the Screen-Zone Map (`role="img"` summary confirming Live transcript is lifted above the bottom-right picker, matching `mockup-unified-screen-map.html`), all 3 labeled `<select>` controls with `<optgroup label="Floats over all apps (macOS)">` and `<optgroup label="Inside Mission Control">`, live ghost landmarks toggling with `showTranscript`/`speakerOverlay`/`indicators`, exact away-alert eligibility copy (macOS unfocused + notifications enabled and granted + Ask-aloud preserved even if notifications are off), failed-save `role="alert"` markup with keyboard-focusable **Retry** and **Dismiss** buttons, and Reset button disabled state.
   - Flag on (`desktopFloating: false`, browser mode) renders `<optgroup label="Inside Mission Control (desktop floating options)">` (never `"Floats over all apps (macOS)"`), option captions `Top center (in window, below top bar)` and `Tray popover (renders at Top right in browser)`, inline badges `In window (browser)` and `Top right (browser fallback)`, places a `"tray-popover"` chip inside the in-window `Top right` map cell below the `Speaker overlay` ghost (with the menu-bar tray slot empty of live chips and showing `Tray popover · browser -> Top right`) while preserving `<select>` value `"tray-popover"`, and renders the browser `aria-label` describing the effective in-window locations.
2. Add `e2e/specs/voice-surface-placement.spec.ts` (Settings coverage; Phase 3 removes the test env var on its branch and switches flag enablement to normal **Settings > Feature flags**):
   - **Default-daemon operator check (without `MISSION_VOICE_SURFACE_PLACEMENT_TEST`)**: assert `voice-surface-placement` is not shown in **Settings > Feature flags** and **Settings > Voice > On screen** keeps the legacy 3-radio `Confirmation card` picker.
   - **Test-gated Settings & browser effective-preview check**: launch the disposable E2E test daemon with `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`, call authenticated `PUT /api/feature-flags` with `{ kind: "flag", id: "voice-surface-placement", enabled: true }` (using the test harness daemon helper) BEFORE opening **Settings > Voice > On screen**, then:
     - Configure `Send countdown & receipts = Top center`, `Errors & small notices = Tray popover`, `Recipient picker & larger cards = Bottom right` using role/label selectors (`getByLabel`).
     - Assert browser `<optgroup>` / option labels never claim floating over apps, the **Errors & small notices** `<select>` retains saved value `"tray-popover"`, its scope badge reads `Top right (browser fallback)`, the Screen-Zone Map places the Errors chip inside the in-window `Top right` cell below `Speaker overlay`, and the `role="img"` `aria-label` communicates the effective browser locations (`Top center inside window`, `Top right inside window below Speaker overlay`, `Bottom right inside window with Live transcript lifted above it`).
     - Switch `Errors & small notices` to `Top center`, verify contextual stacking/away note includes the enabled/granted notification condition and preserved Ask-aloud behavior, reload and assert all 3 selections persist, and click **Reset all to Top center** to restore uniform Top center.
   - **Failed-save keyboard recovery check**: intercept the first `PUT /api/voice/placements` request to return HTTP `500`, change `Recipient picker & larger cards` to `Bottom right` using keyboard navigation, assert the inline `role="alert"` appears and the `<select>` value reverts to the committed server value (`top-center`), Tab to the **Retry** button and press `Enter` (allowing the retried `PUT /api/voice/placements` to succeed), assert the alert clears, the `<select>` and Screen-Zone Map update to `Bottom right`, and `page.reload()` preserves `Bottom right`.

Run:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-card-placement-ui.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:e2e -- e2e/specs/voice-surface-placement.spec.ts
```

## 8. Merge and Exit Criteria

- Static markup unit tests and Playwright Settings E2E spec pass cleanly via `npm run test:e2e -- e2e/specs/voice-surface-placement.spec.ts` with zero `data-testid` attributes, including verification that operators cannot enable the preview before Phase 3, that browser labels/map chips/accessible summary match `resolveEffectivePlacement` while preserving saved values, and that keyboard Retry recovers cleanly from a failed Settings save.
- Visual verification confirms Option B layout, split example, accessible summary, and away-alert copy match `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` cleanly in dark and light skins and at narrow widths.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- PR merges cleanly to release Phase 3.

## 9. Downstream Handoff

Phase 3 may rely on and must not break:
- The accessible labels on the 3 `<select>` controls (`Send countdown & receipts`, `Errors & small notices`, `Recipient picker & larger cards`), their browser/desktop `<optgroup>` labels and persisted `<option value>` values, the `Reset all to Top center` button, and the failed-save `role="alert"` **Retry** / **Dismiss** controls in `VoiceCardPlacement.tsx`.
- `.vsm-*` CSS selectors in `src/web/voice-cards.css`.
- `e2e/specs/voice-surface-placement.spec.ts` as the single E2E spec file to update on the Phase 3 branch (removing `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` and the `PUT /api/feature-flags` test workaround when Phase 3 removes the pre-release gate before final verification) and extend with runtime positioning, standalone mute-failure placement, browser Tray-popover fallback, logical-zone height-budgeted collision reflow (including top-only `.vi-floating` clearance) + idempotent compact lane preserving `.vi-floating` across resting/hover/focus and same-viewport remeasurement (C1-C8), `Relaunch` host-move idempotency & isolated roster-driven auto-dismissal (D1-D3), and accessibility scenarios.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Confirmed Phase 2 relies exclusively on Phase 1's exported contracts and isolates its CSS to `.vsm-*` rules.
- **Rev 3-10 audits**: Committed Option B visual reference, aligned away-alert copy, browser effective labels/map chips/accessible summary, authenticated `PUT /api/feature-flags` test producer, and failed-save keyboard Retry/Dismiss recovery.
- **Rev 11-18 audits (Repair Rounds 6-12)**: Aligned governing revision, documented `npm run test:e2e -- e2e/specs/voice-surface-placement.spec.ts` entry point, and Scenario C1-C8 handoff through Revision 18 under Intent Version 3.
- **Rev 19 audit (Repair Round 13)**: Aligned governing revision to Revision 19 under Intent Version 3.
- **Rev 20 audit (Repair Round 14)**: Aligned governing revision to Revision 20 under Intent Version 3.
