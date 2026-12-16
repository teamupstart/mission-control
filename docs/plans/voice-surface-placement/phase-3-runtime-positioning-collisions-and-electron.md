# Phase 3: Runtime Positioning, Collisions, Electron Focus/Notifications, and Preview Release

## 1. Outcome and Value

Wire independent voice surface placement end-to-end across the dashboard runtime and Electron shell so operators experience simultaneous split placement (for example, countdowns, settled receipts, and compact error bars floating at Top center while ambiguous recipient pickers stay inside Mission Control at Bottom right), with automatic overlap avoidance across Live transcript, Speaker overlay, Floating mic, Status line, and narrow/short viewports, silent away-mode notifications for corner pickers (preserving existing `whenUnsure === "ask"` spoken prompts), cross-window `⌘⌥V` priority focus (including settled notices with `Relaunch` / `Start a follow-up task` offers), updated Voice documentation, and removal of the Phase 1-2 pre-release gate to expose `voice-surface-placement` as an operator-selectable preview flag.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites**: Phase 2 merged (`phase-2-settings-screen-zone-map-ui.md`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Partition live `voiceCards` in `src/web/App.tsx` by resolved target (`floating-pill`, `floating-popover`, or in-window zone `top-left` | `top-center` | `top-right` | `bottom-left` | `bottom-right`) when `voice-surface-placement` is enabled; preserve legacy single-host behavior verbatim when the flag is off.
- Lift per-card operation state (`busy`, `feedback`, retry timer/attempt ref) above the partitioned `VoiceCardHost` instances so live category transitions (`unsure -> pending`, `queued -> held`) and live Settings placement changes never drop in-flight actions.
- Implement Top-center compact pill/bar styling for short errors and notices (automatically expanding to `356px` cards for preserved words, `Relaunch` / `Start a follow-up task` offers, or multi-part failures), and route mute-failure `.vi-window-feedback` alerts into the `notices` target.
- Generalize collision avoidance and responsive layout across all 6 zones (`src/web/voice-cards.css`, `src/web/styles.css`, `src/web/components/VoiceIndicators.tsx`): Topbar/edge-light clearance, Top-right `.speaker-overlay` / `.settings-voice[data-settled]` offset, Bottom-left `.vi-status-line` / `.vi-floating` offset, generalized `useTranscriptClearsToasts` across both bottom corners and Floating capsule (always lifting Live transcript above corner-anchored cards), short-viewport height squeezing (`< 600px`), and narrow-viewport clamping (`< 760px`).
- Implement the unified away-alert contract (`src/main/voice-card-notification.ts`, `VoiceCardHost.tsx`):
  - **New deliverable**: corner-placed `unsure` / `held` cards opened while Mission Control is unfocused and notifications are enabled/granted fire a silent native macOS notification (`kind: "picker"`, click reveals Mission Control without stealing focus beforehand; dismisses on resolution or focus).
  - **Existing behavior preserved**: keep existing `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) untouched and verify corner placement does not suppress Ask-aloud playback.
- Replace the single focus callback in `src/main/menu.ts` / `src/main/menu-template.ts` / `src/main/voice-windows.ts` / `src/preload/voice-surface.ts` / `src/preload/index.ts` / `src/web/mission-desktop.d.ts` with a cross-window `⌘⌥V` priority focus coordinator (`Countdown -> Picker -> Held -> Settled`) with explicit control targets (including settled notices offering `Relaunch` or `Start a follow-up task`).
- Remove the Phase 1-2 pre-release operator gate (`VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST`, and the hide filter in `FeatureFlagsView.tsx`) so `voice-surface-placement` is released to operators as a normal `stage: "preview"` flag in **Settings > Feature flags**.
- Update `docs/voice.md` to document independent surface placement, 6 positions, silent away notifications alongside existing Ask-aloud speech, browser fallbacks, and `⌘⌥V` priority.
- Add Electron geometry/focus/away tests and extend `e2e/specs/voice-surface-placement.spec.ts` (running without any test-only env var) with both the split-placement scenario and an explicit browser `tray-popover` -> `top-right` fallback scenario clearing `.speaker-overlay`.

### Non-goals
- Do not make corner placements float system-wide above other apps on macOS.
- Do not build new speech-synthesis behavior for away pickers (existing `whenUnsure === "ask"` playback is preserved unchanged).
- Do not change **Live transcript** settings controls or add pixel drag-and-drop placement.
- Do not graduate `voice-surface-placement` past `stage: "preview"` in this phase (follow normal flag graduation separately per `docs/feature-flags.md`).

## 4. Repository Findings and Inherited Contracts

- Inherits from Phase 1: `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_PLACEMENT_RELEASED` / `MISSION_VOICE_SURFACE_PLACEMENT_TEST` (to remove upon release), `voiceCardSurfaceCategory`, `resolveEffectivePlacement`, `resolvedVoicePlacements`, and `VoiceCardNoticeSchema` (`kind: "countdown" | "picker"`).
- Inherits from Phase 2: Option B Settings UI controls and `e2e/specs/voice-surface-placement.spec.ts`.
- **Status-notice & offer focus rule (`src/web/components/VoiceCardView.tsx`, `src/preload/voice-surface.ts`)**: Required-action buttons (`Cancel`, `Send now`, `Open question`, `Cancel message`, `Stop`) set `offersAction = true` (excluding click-dismissal via `dismiss = settled && !offersAction`). Post-outcome offers (`Relaunch <Resident>`, `Start a follow-up task`) use `offer(...)` / `draw(...)` with `offersAction = false`, so those settled notices **remain status notices with `button.vc-dismiss`**. `src/preload/voice-surface.ts` focuses `button.vc-cancel:enabled ?? button.vc-dismiss ?? button:enabled ?? card`, so `⌘⌥V` focuses `Dismiss` first and `Tab` reaches `Relaunch` / `Start a follow-up task` / `Recently heard`.
- `src/web/mission-desktop.d.ts` requires every newly added preload method to be optional (`?`) and guarded at call sites.
- `src/web/components/VoiceCardHost.tsx` renders `<CountdownAnnouncement>` inside an `aria-live="polite"` region; deduplicate announcements across partitioned hosts so each active countdown announces exactly once.

## 5. File- and Component-Level Implementation Steps

1. **Partitioned card state & routing (`src/web/App.tsx`, `src/web/components/VoiceFloatingSurface.tsx`, `src/web/components/VoiceCardHost.tsx`)**:
   - When `voice-surface-placement` is on, compute resolved targets for `countdown`, `notices`, and `picker` via `resolveEffectivePlacement(placements[cat], desktopVoice && voiceCapable(voice, "floating-windows"))`.
   - Warm `useVoiceSurface("pill", ...)` only if at least one category resolves to `{ kind: "floating", surface: "pill" }`; warm `useVoiceSurface("popover", ...)` if at least one resolves to `{ kind: "floating", surface: "popover" }` or `trayHistory && historyOpen`.
   - Partition `voiceCards` into a map keyed by resolved target (`"floating-pill"`, `"floating-popover"`, or `"in-window:<zone>"`). Categories sharing one resolved target merge into the same host/window.
   - Lift per-card `operation` state (`busy`, `feedback`, retry timer/attempt ref) into a shared hook/store keyed by `card.id` so transitioning a card across targets (`unsure` -> `pending`, `queued` -> `held`, or changing placement in Settings) preserves in-flight operations.
   - Render one `<VoiceCardHost>` per active target (passing `surface="pill" | "popover"` for floating windows, `zone` for in-window stacks, and deduplicating `<CountdownAnnouncement>` at one top-level polite live region).
2. **Compact vs. expanded Top-center errors & mute-failure routing (`src/web/components/VoiceCardView.tsx`, `src/web/components/VoiceIndicators.tsx`)**:
   - Add a pure helper `isCompactTopCenterNotice(card)` returning true for short settled error/notice cards with no preserved `<Transcript>`, no `Relaunch` / `Start a follow-up task` offer, and no split parts.
   - When rendered at `surface === "pill"` or in-window `zone === "top-center"`, render compact notices with `data-pill` + `.vc-notice-pill` styling; otherwise expand to standard card layout (`min(356px, calc(100vw - 24px))`).
   - Expose a portal/context slot from the `notices` target so `VoiceWindowProvider`'s `showFailure` mute-error alert renders in the operator's configured `notices` placement (keeping `role="alert"` and `Dismiss`), while transient `"Muting voice…"` live status stays non-dismissible.
3. **6-zone CSS & generalized collision clearance (`src/web/voice-cards.css`, `src/web/styles.css`, `src/web/components/VoiceIndicators.tsx`)**:
   - Style `.voice-card-stack[data-zone="top-left" | "top-center" | "top-right" | "bottom-left" | "bottom-right"]` with:
     - Topbar + edge-light offset for top zones;
     - Dynamic `--voice-tr-offset` on `top-right` via ResizeObserver over `.speaker-overlay` and `.settings-voice[data-settled]`;
     - Dynamic `--vi-status-h` / `--vi-fab-offset` clearance on bottom zones (`bottom-left` clears `.vi-floating` and `.vi-status-line`; `bottom-right` clears `.vi-status-line`);
     - Narrow-viewport width clamping (`min(356px, calc(100vw - 24px))`) and deterministic z-index priority (`countdown > picker > notices`);
     - Respect `prefers-reduced-motion: reduce`.
   - Generalize `useTranscriptClearsToasts` in `VoiceIndicators.tsx` to observe all bottom-anchored `.voice-card-stack[data-zone^="bottom-"]` containers, lifting `--vt-lift` above whichever overlaps the active transcript (`Corner card` or `Floating capsule`) and squeezing `--voice-stack-max` on short viewports (`< 600px`).
4. **Unified away-alert handling (`src/main/voice-card-notification.ts`, `src/web/components/VoiceCardHost.tsx`)**:
   - In `registerVoiceCardNotifications`, handle `kind === "picker"` by showing a silent native notification with `subtitle: "Click to open Mission Control"` and no Send/Cancel action buttons; clicking calls `owner.show()` without stealing focus prior to click, and `mission:voice-card-dismiss` (or window focus) closes it immediately.
   - In `VoiceCardHost.tsx`, trigger `showVoiceCardNotice({ kind: "picker", ... })` when an in-window corner `unsure` or `held` card is mounted while `!document.hasFocus()` and notifications are enabled/granted (dismiss on card resolution, unmount, or window focus).
   - Preserve existing `whenUnsure === "ask"` spoken prompt playback (`src/server/voice/speech.ts`) untouched; do not gate or suppress it based on corner placement or window focus.
5. **Cross-window `⌘⌥V` priority focus coordinator (`src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts`, `src/web/App.tsx`)**:
   - Replace the single `focusVoiceConfirmation` callback with a prioritized registry supporting `floating-pill`, `floating-popover`, and `dashboard` (in-window corners), ordered strictly by highest active card priority reported by the renderer:
     1. Active `pending` countdown -> `button.vc-cancel:enabled` (`Cancel`)
     2. Open `unsure` recipient picker -> first enabled candidate row (`button.vc-roster:enabled`) or `button.vc-cancel:enabled` (`Cancel`)
     3. Active `held` card -> first enabled action (`Open question` / `Cancel message` via `button:enabled`)
     4. Settled status notice (including stopped-agent notices offering `Relaunch` or `Start a follow-up task`, which keep `offersAction = false` and therefore render `button.vc-dismiss`) -> `button.vc-dismiss` first (with `Tab` reaching `Relaunch`, `Start a follow-up task`, or `Recently heard`), falling back to `button:enabled ?? card` for any settled card without `vc-dismiss`.
   - Add optional preload bridge helpers (`reportVoiceFocusTarget?`, `onFocusVoiceConfirmation?`) declared optional (`?`) in `src/web/mission-desktop.d.ts`.
   - When `⌘⌥V` triggers, focus the owning window (calling `win.show()` on the floating window or revealing the main dashboard window for an in-window corner card) and focus the resolved control on the winning card.
6. **Release preview flag to operators (`src/shared/voice.ts`, `src/shared/feature-flag-registry.ts`, `src/server/feature-flags/index.ts`, `src/web/components/FeatureFlagsView.tsx`)**:
   - Remove `VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST`, and the pre-release hide filter in `FeatureFlagsView.tsx` (and drop the Phase 1-2 `optIn: true` pre-release guard if standard preview rollout applies per `docs/feature-flags.md`), making `voice-surface-placement` a normal operator-selectable `stage: "preview"` flag in **Settings > Feature flags**.
7. **Documentation (`docs/voice.md`)**:
   - Document `Settings > Voice > On screen > Voice surfaces placement` (Option B), the 3 independent groups, 6 positions, floating vs. in-window scope, silent away notifications alongside preserved Ask-aloud speech, Top-center compact vs. expanded errors, browser fallbacks, Live transcript & overlay clearance, and `⌘⌥V` cross-window priority (including settled notices with offers).

## 6. Data, API, Migration, and Compatibility Details

- Consumes Phase 1 & Phase 2 contracts verbatim; introduces no database or HTTP schema changes.
- Preload bridge additions are strictly optional (`?`) in `src/web/mission-desktop.d.ts`, preserving mixed-version desktop update safety.
- With `voice-surface-placement` off, `App.tsx` and `VoiceCardHost.tsx` run the original single-surface code path untouched.

## 7. Tests and Verification Commands

1. **Unit tests**: extend `test/voice-surface-placement.test.ts` with:
   - `isCompactTopCenterNotice` cases (short notice vs. preserved transcript vs. `Relaunch` offer vs. split);
   - Cross-window priority selection and initial control target tests, including a settled stopped-agent notice offering `Relaunch` (asserting `button.vc-dismiss` is present and selected first, with `Tab` order reaching `Relaunch`, and `button:enabled ?? card` fallback for any settled card without `vc-dismiss`);
   - Confirmation that `voice-surface-placement` is selectable via normal `applyFeatureFlagIntent` without any test-only env var, and that corner placement does not interfere with `whenUnsure === "ask"` speech dispatch.
2. **Electron shell test** (`test/electron/` or existing Electron voice geometry suite):
   - Simultaneous floating `pill` + in-window `bottom-right` rendering;
   - `⌘⌥V` focusing the highest-priority card across windows (countdown -> picker -> held -> settled notice with `Relaunch`, verifying `Dismiss` receives initial focus and `Tab` reaches `Relaunch`);
   - Away-mode `kind: "picker"` silent native notification click-to-reveal without prior focus steal, while preserving existing `whenUnsure === "ask"` playback when enabled.
3. **Playwright E2E spec** (update `e2e/specs/voice-surface-placement.spec.ts` to run without any test-only env var, enabling `voice-surface-placement` through normal **Settings > Feature flags**, using faked voice events, zero model tokens, and zero `data-testid`):
   - **Scenario A (Split placement & collisions)**: Configure `countdown = top-center`, `notices = top-center`, `picker = bottom-right` in Settings > Voice > On screen. Emit simultaneous faked countdown, settled `sent` receipt, short `not-sent` error, expanded `not-running` card with `Relaunch`, and `Who is this for?` picker. Assert rendered bounding rectangles: Top-center stack sits below the top bar; Bottom-right picker sits in the bottom-right corner; Live transcript lifts above the picker with zero overlap; narrow/short viewport (`720x560`) clamps widths and scrolls candidate list cleanly; click-to-dismiss, drag-selection preservation, and keyboard `Tab` to `Dismiss` / `Relaunch` work cleanly.
   - **Scenario B (Browser Tray-popover fallback clearing `.speaker-overlay`)**: In the browser environment (no Electron floating windows/tray), configure `notices = tray-popover` in Settings > Voice > On screen, activate `.speaker-overlay`, emit a faked error/notice card, and assert that `tray-popover` falls back to the in-window `top-right` stack positioned below `.speaker-overlay` with zero overlap.
4. **Repository gates**:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-surface-placement.test.ts
node scripts/check-doc-links.mjs
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
npm run test:electron
npx playwright test e2e/specs/voice-surface-placement.spec.ts
```

## 8. Merge and Exit Criteria

- **Release condition**: The Phase 1-2 pre-release gate (`VOICE_SURFACE_PLACEMENT_RELEASED` / `MISSION_VOICE_SURFACE_PLACEMENT_TEST`) is removed only once partitioned runtime routing, Top-center compact/expandable errors, mute-failure routing, 6-zone collision clearance, silent away picker notifications (preserving Ask-aloud speech), and cross-window `⌘⌥V` focus are implemented and passing all tests without any test-only env var.
- All unit, Electron, and Playwright E2E tests (both Scenario A split placement and Scenario B browser Tray-popover fallback) pass; visual/runtime behavior verified on desktop and narrow/browser viewports.
- `node scripts/check-doc-links.mjs`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- `docs/voice.md` matches the shipped behavior.
- Ask the developer during implementation PR handoff whether this user-facing feature should receive a "what's new" card (per `AGENTS.md`).

## 9. Downstream Handoff

Final implementation phase. After merge, the complete feature is live for operators behind the `voice-surface-placement` preview flag and ready for normal preview -> default-on -> retirement flag progression per `docs/feature-flags.md`.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Verified every source-plan requirement and operator decision is owned by exactly one phase with zero circular dependencies or CSS selector overlaps.
- **Rev 3 audit**: Verified Option B visual reference is committed at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` and accessible from the pushed branch for Phase 2.
- **Rev 4 audit (Workflow validation repair)**:
  - Defined explicit `⌘⌥V` focus target for settled notices offering `Relaunch` or `Start a follow-up task` (`button.vc-dismiss` first because `offer(...)` leaves `offersAction = false`, `Tab` reaches the offer button, `button:enabled ?? card` fallback otherwise) and added shortcut verification.
  - Added explicit browser `notices = tray-popover` Playwright scenario (Scenario B) to exercise the Top-right fallback clearing `.speaker-overlay`.
  - Unified the away-alert contract across plan, index, Phase 3, and mock-up (silent native `kind: "picker"` notification is the new deliverable; existing `whenUnsure === "ask"` spoken prompts are preserved unchanged and verified not suppressed).
  - Tied removal of the Phase 1-2 pre-release operator gate explicitly to Phase 3's exit criteria once runtime routing and verification pass.
