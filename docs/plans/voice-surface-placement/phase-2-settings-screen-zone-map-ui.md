# Phase 2: Settings Screen-Zone Map UI (Option B)

## 1. Outcome and Value

Deliver the operator-facing **Option B: Shared Screen-Zone Map + Native Setting Rows** controls on **Settings > Voice > On screen** behind `voice-surface-placement`. Operators can see all three voice surface groups (`Send countdown & receipts`, `Errors & small notices`, `Recipient picker & larger cards`) alongside live ghost landmarks for their existing **Live transcript**, **Speaker overlay**, **Floating mic button**, and **Status line** in one compact spatial preview, and configure each group independently via accessible native `.kb-row` `<optgroup>` `<select>` controls.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites**: Phase 1 merged (`phase-1-contracts-persistence-and-api.md`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Implement Option B inside `src/web/components/VoiceCardPlacement.tsx` (matching the committed visual reference [mockup-unified-screen-map.html](mockup-unified-screen-map.html) at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`) when `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)` is true; preserve the existing 3-radio `Confirmation card` picker verbatim when the flag is off.
- Wire live `VoiceConfig` (`showTranscript`, `transcriptStyle`, `transcriptCorner`, `spokenReplies.speakerOverlay`) and `desktopFloating` capability (`window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")`) from `src/web/components/VoiceSettingsPanel.tsx` into `VoiceCardPlacement`.
- Add dedicated `.vsm-*` styles in `src/web/voice-cards.css` supporting dark and light skins, responsive narrow settings panes, and high-contrast focus outlines.
- Add static markup unit tests (`test/voice-card-placement-ui.test.ts`) and a Playwright E2E spec (`e2e/specs/voice-surface-placement.spec.ts`) covering Settings > Voice > On screen configuration, Screen-Zone Map updates, ghost landmarks, reset-to-Top-center, reload persistence, and keyboard accessibility.

### Non-goals
- Do not modify **Live transcript** or **In the window** controls (only read their active state for ghost landmarks on the map).
- Do not change runtime card routing in `App.tsx`, `VoiceCardHost.tsx`, `VoiceCardView.tsx`, `VoiceIndicators.tsx`, or Electron main/preload files (Phase 3).
- Do not update `docs/voice.md` yet (Phase 3 updates user docs once runtime behavior matches the Settings UI).

## 4. Repository Findings and Inherited Contracts

- Inherits from Phase 1: `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, `resolvedVoicePlacements`, `resolveEffectivePlacement`, `useUiConfig().voice.placements`, and `updateVoicePlacements`.
- `VoiceSettingsPanel.tsx` renders `<VoiceCardPlacement />` inside the `screen` (`On screen`) tab between the `voice/transcript` group and `<VoiceIndicatorSettings />`. `voice/confirmation` is already registered in `VOICE_SETTINGS_TABS` (`src/web/lib/voice-settings-tabs.ts`), so deep-link jumps from Settings search and `mission_settings` land on the section automatically.
- Visual reference `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` is committed beside this phase document on the default branch.
- Per `AGENTS.md`: never add `data-testid` or `getByTestId`; select controls by accessible role and label in Playwright specs.

## 5. File- and Component-Level Implementation Steps

1. **Props & context plumbing (`src/web/components/VoiceSettingsPanel.tsx`)**:
   - Pass live context props to `<VoiceCardPlacement />`: `voiceConfig={config}`, `desktopFloating={!!window.missionDesktop?.isDesktop && voiceCapable(voice, "floating-windows")}`. Keep props optional with safe defaults so existing call sites/tests stay compatible.
2. **Option B component (`src/web/components/VoiceCardPlacement.tsx`)**:
   - Gate on `useFeatureFlag(VOICE_SURFACE_PLACEMENT_FLAG)`: when false, render the existing 3-radio `Confirmation card` fieldset unchanged.
   - When true, render `<section className="settings-group vsm-section" data-anchor="voice/confirmation" aria-labelledby="voice-surfaces-heading">`:
     - **Header**: `<h3 id="voice-surfaces-heading" className="settings-group-label">Voice surfaces placement</h3>`, brief lead text, and `<button type="button" className="btn rh-btn-sm">` **Reset all to Top center** (disabled when all 3 categories are already `"top-center"` or while saving).
     - **Shared Screen-Zone Map**:
       - `role="img"` container with a dynamic `aria-label` summarizing where each of the 3 surfaces sits (and whether each floats or stays in-window).
       - Top strip representing the macOS menu bar with the **Tray popover** zone (shows assigned chips, or `Tray popover · empty`, or `Browser -> Top right` hint when `!desktopFloating`).
       - 3-column x 3-row spatial canvas (`Top left`, `Top center`, `Top right`; center `Mission Control workspace` watermark; `Bottom left`, `Status line` indicator when `"status-line"` is enabled, `Bottom right`).
       - Color-coded chips (`--working` for Countdown & receipts, `--danger` for Errors & small notices, `--attention` for Recipient picker & larger cards) inside their assigned zones.
       - Dimmed ghost landmarks derived from current config:
         - `Live transcript` (`Bottom right`, `Bottom left`, or bottom-center `Floating capsule`) when `voiceConfig?.showTranscript !== false`.
         - `Speaker overlay` (`Top right`) when `voiceConfig?.spokenReplies.speakerOverlay !== false`.
         - `Floating mic button` (`Bottom left`) when `voice.indicators.includes("floating")`.
     - **Three native `.kb-row` controls**:
       - **Send countdown & receipts** (`id="voice-placement-countdown"`): description `"Active send timers plus Sent, Queued, and Cancelled receipts settling in place."`
       - **Errors & small notices** (`id="voice-placement-notices"`): description `"Not sent, Failed, capture-limit, stopped-agent offers, and mute errors. Compact bar at Top center; expands when needed."`
       - **Recipient picker & larger cards** (`id="voice-placement-picker"`): description `"\"Who is this for?\", \"Focus which?\", \"Which question?\", and Held behind a question cards."`
       - Each `<select className="settings-select">` groups options via `<optgroup label="Floats over all apps (macOS)">` (`Top center (pill)` / `(compact)` / `(card)`, `Tray popover`) and `<optgroup label="Inside Mission Control">` (`Top left`, `Top right`, `Bottom left`, `Bottom right`), accompanied by an inline scope badge (`Floats` vs `In window`, or `In window (browser)` when `!desktopFloating`).
     - **Dynamic contextual notes**:
       - Stacking/away note summarizing active shared zones (e.g., countdown + errors stacked at Top center; Live transcript lifting above a shared bottom corner; away desktop notification for corner-placed picker).
       - Browser fallback note (`Top center` renders below the top bar inside the window; `Tray popover` falls back to `Top right`).
     - **Optimistic save & error recovery**: call `updateVoicePlacements({ [category]: next })` (or all 3 on Reset), display inline `role="alert"` error if save fails/times out, and allow retrying the selected value.
3. **Styling (`src/web/voice-cards.css`)**:
   - Add `.vsm-*` styles using existing semantic tokens (`--bg`, `--bg-2`, `--panel`, `--panel-2`, `--border`, `--border-soft`, `--fg`, `--muted`, `--dim`, `--working`, `--danger`, `--attention`, `--idle`) so every shipped skin (dark and light) passes contrast checks.
   - Ensure narrow settings panes wrap `.kb-row-controls` cleanly without horizontal overflow.

## 6. Data, API, Migration, and Compatibility Details

- Consumes `updateVoicePlacements` and `useUiConfig().voice` from Phase 1; introduces no new wire fields or routes.
- When `voice-surface-placement` is disabled, markup and behavior of `VoiceCardPlacement` remain byte-for-byte compatible with existing tests.

## 7. Tests and Verification Commands

1. Add `test/voice-card-placement-ui.test.ts` using `renderToStaticMarkup`:
   - Flag off renders the legacy 3-radio `Confirmation card` picker.
   - Flag on renders the Screen-Zone Map (`role="img"` summary), all 3 labeled `<select>` controls with `<optgroup>` labels, live ghost landmarks toggling with `showTranscript`/`speakerOverlay`/`indicators`, browser fallback badges when `desktopFloating` is false, and Reset button disabled state.
2. Add `e2e/specs/voice-surface-placement.spec.ts` (Settings coverage; Phase 3 extends this same file with runtime placement & collision tests):
   - Enable `voice-surface-placement`, navigate to **Settings > Voice > On screen**, configure `Send countdown & receipts = Top center`, `Errors & small notices = Top center`, `Recipient picker & larger cards = Bottom right` using role/label selectors (`getByLabel`).
   - Assert the Screen-Zone Map updates, contextual stacking note reflects Bottom right + Live transcript, reload preserves all 3 selections, and **Reset all to Top center** restores uniform Top center.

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

- Static markup unit tests and Playwright Settings E2E spec pass cleanly with zero `data-testid` attributes.
- Visual verification confirms Option B layout matches `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` cleanly in dark and light skins and at narrow widths.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- PR merges cleanly to release Phase 3.

## 9. Downstream Handoff

Phase 3 may rely on and must not break:
- The accessible labels on the 3 `<select>` controls (`Send countdown & receipts`, `Errors & small notices`, `Recipient picker & larger cards`) and the `Reset all to Top center` button in `VoiceCardPlacement.tsx`.
- `.vsm-*` CSS selectors in `src/web/voice-cards.css`.
- `e2e/specs/voice-surface-placement.spec.ts` as the single E2E spec file to extend with runtime positioning, collision, and accessibility scenarios.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Confirmed Phase 2 relies exclusively on Phase 1's exported contracts and isolates its CSS to `.vsm-*` rules so Phase 3 can add runtime zone rules cleanly without conflicts. Confirmed E2E coverage lands in the same phase that introduces the Settings UI per `AGENTS.md`.
- **Rev 3 audit (Foreman handoff repair)**: Moved the selected Option B visual reference from git-ignored `docs/mockups/voice-surface-placement/unified-screen-map.html` to committed `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` so Phase 2 agents checking out the default branch can inspect it directly.
