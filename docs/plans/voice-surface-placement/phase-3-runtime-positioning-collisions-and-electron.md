# Phase 3: Runtime Positioning, Collisions, and Electron Focus/Notifications

## 1. Outcome and Value

Wire independent voice surface placement end-to-end across the dashboard runtime and Electron shell so operators experience simultaneous split placement (for example, countdowns and compact error bars floating at Top center while ambiguous recipient pickers stay inside Mission Control at Bottom right), with automatic overlap avoidance across Live transcript, Speaker overlay, Floating mic, Status line, and narrow/short viewports, silent away-mode notifications for corner pickers, cross-window `⌘⌥V` priority focus, and updated Voice documentation.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites**: Phase 2 merged (`phase-2-settings-screen-zone-map-ui.md`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Partition live `voiceCards` in `src/web/App.tsx` by resolved target (`floating-pill`, `floating-popover`, or in-window zone `top-left` | `top-center` | `top-right` | `bottom-left` | `bottom-right`) when `voice-surface-placement` is enabled; preserve legacy single-host behavior verbatim when the flag is off.
- Lift per-card operation state (`busy`, `feedback`, retry timer/attempt ref) above the partitioned `VoiceCardHost` instances so live category transitions (`unsure -> pending`, `queued -> held`) and live Settings placement changes never drop in-flight actions.
- Implement Top-center compact pill/bar styling for short errors and notices (automatically expanding to `356px` cards for preserved words, `Relaunch` / `Start a follow-up task` offers, or multi-part failures), and route mute-failure `.vi-window-feedback` alerts into the `notices` target.
- Generalize collision avoidance and responsive layout across all 6 zones (`src/web/voice-cards.css`, `src/web/styles.css`, `src/web/components/VoiceIndicators.tsx`): Topbar/edge-light clearance, Top-right `.speaker-overlay` / `.settings-voice[data-settled]` offset, Bottom-left `.vi-status-line` / `.vi-floating` offset, generalized `useTranscriptClearsToasts` across both bottom corners and Floating capsule, short-viewport height squeezing (`< 600px`), and narrow-viewport clamping (`< 760px`).
- Extend Electron away-mode notifications (`src/main/voice-card-notification.ts`, `VoiceCardHost.tsx`) so corner-placed `unsure` / `held` pickers opened while Mission Control is unfocused fire a silent native notification whose click reveals Mission Control without stealing focus beforehand.
- Replace the single focus callback in `src/main/menu.ts` / `src/main/menu-template.ts` / `src/main/voice-windows.ts` / `src/preload/voice-surface.ts` / `src/preload/index.ts` / `src/web/mission-desktop.d.ts` with a cross-window `⌘⌥V` priority focus coordinator (`Countdown -> Picker -> Held -> Settled`).
- Update `docs/voice.md` to document independent surface placement, 6 positions, away notifications, browser fallbacks, and `⌘⌥V` priority.
- Add Electron geometry/focus tests and extend `e2e/specs/voice-surface-placement.spec.ts` with full runtime placement, collision, narrow-viewport, and accessibility coverage.

### Non-goals
- Do not make corner placements float system-wide above other apps on macOS.
- Do not change **Live transcript** settings controls or add pixel drag-and-drop placement.
- Do not retire `voice-surface-placement` preview flag in this phase (follow normal flag graduation separately).

## 4. Repository Findings and Inherited Contracts

- Inherits from Phase 1: `VOICE_SURFACE_PLACEMENT_FLAG`, `voiceCardSurfaceCategory`, `resolveEffectivePlacement`, `resolvedVoicePlacements`, and `VoiceCardNoticeSchema` (`kind: "countdown" | "picker"`).
- Inherits from Phase 2: Option B Settings UI controls and `e2e/specs/voice-surface-placement.spec.ts`.
- `src/web/components/VoiceCardView.tsx` enforces the repository status-notice invariant (`dismissible = settled && !offersAction`): preserve this single rule across all six placements, keeping drag-selectable text and Tab-reachable `Dismiss`.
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
4. **Away-mode picker notifications (`src/main/voice-card-notification.ts`, `src/web/components/VoiceCardHost.tsx`)**:
   - In `registerVoiceCardNotifications`, handle `kind === "picker"` by showing a silent native notification with `subtitle: "Click to open Mission Control"` and no Send/Cancel action buttons; clicking calls `owner.show()` without stealing focus prior to click, and `mission:voice-card-dismiss` (or window focus) closes it immediately.
   - In `VoiceCardHost.tsx`, trigger `showVoiceCardNotice({ kind: "picker", ... })` when an in-window corner `unsure` or `held` card is mounted while `!document.hasFocus()` and notifications are enabled/granted (dismiss on card resolution, unmount, or window focus).
5. **Cross-window `⌘⌥V` priority focus coordinator (`src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts`, `src/web/App.tsx`)**:
   - Replace the single `focusVoiceConfirmation` callback with a prioritized registry supporting `floating-pill`, `floating-popover`, and `dashboard` (in-window corners), ordered strictly by highest active card priority reported by the renderer: `1. pending countdown -> 2. unsure picker -> 3. held card -> 4. settled notice`.
   - Add optional preload bridge helpers (`reportVoiceFocusTarget?`, `onFocusVoiceConfirmation?`) declared optional (`?`) in `src/web/mission-desktop.d.ts`.
   - When `⌘⌥V` triggers, focus the owning window (calling `win.show()` on the floating window or revealing the main dashboard window for an in-window corner card) and focus the target control (`Cancel`, first candidate, `Open question`, or `Dismiss`).
6. **Documentation (`docs/voice.md`)**:
   - Document `Settings > Voice > On screen > Voice surfaces placement` (Option B), the 3 independent groups, 6 positions, floating vs. in-window scope, away-mode picker notifications, Top-center compact vs. expanded errors, browser fallbacks, Live transcript & overlay clearance, and `⌘⌥V` cross-window priority.

## 6. Data, API, Migration, and Compatibility Details

- Consumes Phase 1 & Phase 2 contracts verbatim; introduces no database or HTTP schema changes.
- Preload bridge additions are strictly optional (`?`) in `src/web/mission-desktop.d.ts`, preserving mixed-version desktop update safety.
- With `voice-surface-placement` off, `App.tsx` and `VoiceCardHost.tsx` run the original single-surface code path untouched.

## 7. Tests and Verification Commands

1. **Unit tests**: extend `test/voice-surface-placement.test.ts` with `isCompactTopCenterNotice` cases and cross-window priority selection tests.
2. **Electron shell test** (`test/electron/` or existing Electron voice geometry suite): verify simultaneous floating `pill` + in-window `bottom-right` rendering, `⌘⌥V` focusing the highest-priority card across windows, and away-mode `kind: "picker"` notification click-to-reveal.
3. **Playwright E2E spec** (extend `e2e/specs/voice-surface-placement.spec.ts` using faked voice events, zero model tokens, zero `data-testid`):
   - Configure `countdown = top-center`, `notices = top-center`, `picker = bottom-right` in Settings > Voice > On screen.
   - Emit simultaneous faked countdown, short `not-sent` error, expanded `not-running` card with `Relaunch`, and `Who is this for?` picker.
   - Assert rendered bounding rectangles: Top-center stack sits below the top bar; Bottom-right picker sits in the bottom-right corner; Live transcript lifts above the picker with zero overlap; Top-right fallback clears `.speaker-overlay`; narrow/short viewport (`720x560`) clamps widths and scrolls candidate list cleanly.
   - Assert click-to-dismiss, drag-selection preservation (dragging text does not dismiss), and keyboard Tab to `Dismiss`.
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

- All unit, Electron, and Playwright E2E tests pass; visual/runtime behavior verified on desktop and narrow/browser viewports.
- `node scripts/check-doc-links.mjs`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- `docs/voice.md` matches the shipped behavior.
- Ask the developer during implementation PR handoff whether this user-facing feature should receive a "what's new" card (per `AGENTS.md`).

## 9. Downstream Handoff

Final implementation phase. After merge, the complete feature is live behind `voice-surface-placement` and ready for normal preview -> default-on -> retirement flag progression per `docs/feature-flags.md`.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Verified every source-plan requirement and operator decision from Grill Rounds 1 & 2 and Mock-up Selection is owned by exactly one phase:
  - Phase 1: flag, 3 categories, 6 positions, classifier, resolver, migration, uniform Top center default, downgrade sync, HTTP API, `mission_settings`, backup, `uiConfig` client, `VoiceCardNoticeSchema.kind`.
  - Phase 2: Option B Shared Screen-Zone Map + 3 native `.kb-row` selects + live ghost landmarks + contextual notes + Settings E2E.
  - Phase 3: multi-surface partitioning, lifted card state, Top-center compact/expanded errors, mute-failure routing, 6-zone CSS & collision avoidance, away-mode picker notifications, cross-window `⌘⌥V` focus priority, `docs/voice.md`, Electron + full E2E.
  - Confirmed zero circular dependencies, zero CSS selector collisions between `.vsm-*` (Phase 2) and runtime `.voice-card-stack[data-zone=...]` (Phase 3), and full backward compatibility when `voice-surface-placement` is off.
- **Rev 3 audit**: Verified Option B visual reference is committed at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` and accessible from the pushed branch for Phase 2.
