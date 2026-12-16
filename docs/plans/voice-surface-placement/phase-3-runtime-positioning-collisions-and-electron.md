# Phase 3: Runtime Positioning, Collisions, Electron Focus/Notifications, and Preview Release

## 1. Outcome and Value

Wire independent voice surface placement end-to-end across the dashboard runtime and Electron shell so operators experience simultaneous split placement (for example, countdowns, settled receipts, and compact error bars floating at Top center while ambiguous recipient pickers stay inside Mission Control at Bottom right), with automatic overlap avoidance across Live transcript, Speaker overlay, Floating mic, Status line, narrow-viewport competing stacks, and short viewports, preserved in-flight card actions across live host moves, silent away-mode notifications for corner pickers when notifications are enabled and granted (preserving existing `whenUnsure === "ask"` spoken prompts even when notifications are off), cross-window `⌘⌥V` priority focus (including settled notices with `Relaunch` / `Start a follow-up task` offers), updated Voice documentation, and branch-verified removal of the Phase 1-2 pre-release gate so `voice-surface-placement` ships to operators upon merge as a normal `stage: "preview"` flag.

## 2. Entry Criteria and Direct Dependencies

- **Governing revision**: **Revision 6** (`6c6ca77b-f357-4b49-beac-2d581c965cf0`, explicitly superseding Revisions 3, 4, and 5), consumed from the default branch once this planning PR merges.
- **Direct prerequisites**: Phase 2 merged (`phase-2-settings-screen-zone-map-ui.md`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Partition live `voiceCards` in `src/web/App.tsx` by resolved target (`floating-pill`, `floating-popover`, or in-window zone `top-left` | `top-center` | `top-right` | `bottom-left` | `bottom-right`) when `voice-surface-placement` is enabled; preserve legacy single-host behavior verbatim when the flag is off.
- Lift per-card operation state into a shared store (`useVoiceCardOperations` keyed by `card.id` holding `{ busy, feedback, attemptId / requestId, retryTimer }`) above the partitioned `VoiceCardHost` instances, cleared only when `card.id` is evicted from `voiceCards`, so live category transitions (`unsure -> pending`, `queued -> held`) and live Settings placement changes never drop in-flight actions or lose retry request identity.
- Implement Top-center compact pill/bar styling for short errors and notices (automatically expanding to `356px` cards for preserved words, `Relaunch` / `Start a follow-up task` offers, or multi-part failures), and route mute-failure `.vi-window-feedback` alerts into the `notices` target.
- Generalize fixed-overlay collision avoidance AND add competing-stack narrow-viewport vertical reflow (`src/web/voice-cards.css`, `src/web/styles.css`, `src/web/components/VoiceIndicators.tsx`, `useVoiceStackCollisions`):
  - Fixed overlays: Topbar/edge-light clearance, Top-right `.speaker-overlay` / `.settings-voice[data-settled]` offset, Bottom-left `.vi-status-line` / `.vi-floating` offset, generalized `useTranscriptClearsToasts` across both bottom corners and Floating capsule (always lifting Live transcript above corner-anchored cards), short-viewport height squeezing (`< 600px`), and narrow-viewport width clamping (`min(356px, calc(100vw - 24px))`).
  - Competing stacks: measure active sibling stacks along the same edge (`top-*` or `bottom-*`) via `ResizeObserver` / `getBoundingClientRect()` in `useLayoutEffect`; whenever two active stacks horizontally intersect, vertically offset the lower-priority stack by the higher-priority stack's height plus `8px` (`--voice-stack-collision-top` downward for top stacks, `--voice-stack-collision-bottom` upward for bottom stacks, lifting Live transcript above the highest occupied bottom stack) so every control stays visible and reachable by pointer and keyboard.
- Implement the runtime half of the unified away-alert contract (`src/main/voice-card-notification.ts`, `VoiceCardHost.tsx`, consuming `VoiceCardNoticeSchema.kind` from Phase 1):
  - **New runtime deliverable**: on macOS Desktop, when a corner-placed `unsure` or `held` card opens while `!document.hasFocus()` AND desktop notifications are enabled and granted, fire a silent native macOS notification (`kind: "picker"`, click reveals Mission Control without stealing focus beforehand; dismisses on resolution or window focus). When desktop notifications are disabled or ungranted, emit no native notification.
  - **Existing behavior preserved**: keep existing `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) untouched and verify corner placement and disabled desktop notifications do not suppress Ask-aloud playback.
- Replace the single focus callback in `src/main/menu.ts` / `src/main/menu-template.ts` / `src/main/voice-windows.ts` / `src/preload/voice-surface.ts` / `src/preload/index.ts` / `src/web/mission-desktop.d.ts` with a cross-window `⌘⌥V` priority focus coordinator (`Countdown -> Picker -> Held -> Settled`) with explicit control targets (including settled notices offering `Relaunch` or `Start a follow-up task`).
- **Branch release step (before running final Phase 3 verification)**: on the Phase 3 implementation branch, remove the temporary Phase 1-2 pre-release operator gate (`VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST`, and the hide filter in `FeatureFlagsView.tsx`), update the inherited Phase 1 (`test/voice-surface-placement.test.ts`) and Phase 2 (`e2e/specs/voice-surface-placement.spec.ts`) pre-release gate assertions to test the released opt-in preview contract without any test-only env var, and run full verification before merging to `main`.
- Update `docs/voice.md` to document independent surface placement, 6 positions, exact silent away-notification conditions alongside preserved Ask-aloud speech, browser fallbacks, narrow-viewport stack reflow, and `⌘⌥V` priority.
- Add Electron geometry/focus/away tests and extend `e2e/specs/voice-surface-placement.spec.ts` (running without any test-only env var, enabling the flag via **Settings > Feature flags**) with Scenarios A-D (split placement, browser Tray-popover fallback, narrow-viewport competing-stack vertical reflow with pointer + keyboard reachability, and in-flight host-move survival).

### Non-goals
- Do not make corner placements float system-wide above other apps on macOS.
- Do not build new speech-synthesis behavior for away pickers (existing `whenUnsure === "ask"` playback is preserved unchanged).
- Do not change **Live transcript** settings controls or add pixel drag-and-drop placement.
- Do not graduate `voice-surface-placement` past `stage: "preview"` in this phase (follow normal flag graduation separately per `docs/feature-flags.md`).

## 4. Repository Findings and Inherited Contracts

- Inherits from Phase 1: `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_PLACEMENT_RELEASED` / `MISSION_VOICE_SURFACE_PLACEMENT_TEST` (removed on the Phase 3 branch before final verification), `voiceCardSurfaceCategory`, `resolveEffectivePlacement`, `resolvedVoicePlacements`, and `VoiceCardNoticeSchema` (`kind: "countdown" | "picker"`, owned by Phase 1).
- Inherits from Phase 2: Option B Settings UI controls (including keyboard failed-save Retry/Dismiss recovery) and `e2e/specs/voice-surface-placement.spec.ts`.
- **Status-notice & offer focus rule (`src/web/components/VoiceCardView.tsx`, `src/preload/voice-surface.ts`)**: Required-action buttons (`Cancel`, `Send now`, `Open question`, `Cancel message`, `Stop`) set `offersAction = true` (excluding click-dismissal via `dismiss = settled && !offersAction`). Post-outcome offers (`Relaunch <Resident>`, `Start a follow-up task`) use `offer(...)` / `draw(...)` with `offersAction = false`, so those settled notices **remain status notices with `button.vc-dismiss`**. `src/preload/voice-surface.ts` focuses `button.vc-cancel:enabled ?? button.vc-dismiss ?? button:enabled ?? card`, so `⌘⌥V` focuses `Dismiss` first and `Tab` reaches `Relaunch` / `Start a follow-up task` / `Recently heard`.
- `src/web/mission-desktop.d.ts` requires every newly added preload method to be optional (`?`) and guarded at call sites.
- `src/web/components/VoiceCardHost.tsx` renders `<CountdownAnnouncement>` inside an `aria-live="polite"` region; deduplicate announcements across partitioned hosts so each active countdown announces exactly once.

## 5. File- and Component-Level Implementation Steps

1. **Partitioned card state & lifted per-card operation store (`src/web/App.tsx`, `src/web/components/VoiceFloatingSurface.tsx`, `src/web/components/VoiceCardHost.tsx`)**:
   - When `voice-surface-placement` is on, compute resolved targets for `countdown`, `notices`, and `picker` via `resolveEffectivePlacement(placements[cat], desktopVoice && voiceCapable(voice, "floating-windows"))`.
   - Warm `useVoiceSurface("pill", ...)` only if at least one category resolves to `{ kind: "floating", surface: "pill" }`; warm `useVoiceSurface("popover", ...)` if at least one resolves to `{ kind: "floating", surface: "popover" }` or `trayHistory && historyOpen`.
   - Partition `voiceCards` into a map keyed by resolved target (`"floating-pill"`, `"floating-popover"`, or `"in-window:<zone>"`). Categories sharing one resolved target merge into the same host/window.
   - Lift per-card operation state into a shared hook/store (`useVoiceCardOperations`) keyed by `card.id` above the partitioned hosts, holding `{ busy: boolean, feedback: string | null, attemptId / requestId: string | null, retryTimer: number | null }`. Do NOT clear an entry on `VoiceCardView` or `VoiceCardHost` unmount; clear it only when `card.id` is evicted from `voiceCards`. When an action resolves or fails after the card has moved to another host, update the shared store entry for `card.id` so the destination host applies the result once and any retry reuses the same `requestId` / idempotency identity.
   - Render one `<VoiceCardHost>` per active target (passing `surface="pill" | "popover"` for floating windows, `zone` for in-window stacks, the shared operation store accessor, and deduplicating `<CountdownAnnouncement>` at one top-level polite live region).
2. **Compact vs. expanded Top-center errors & mute-failure routing (`src/web/components/VoiceCardView.tsx`, `src/web/components/VoiceIndicators.tsx`)**:
   - Add a pure helper `isCompactTopCenterNotice(card)` returning true for short settled error/notice cards with no preserved `<Transcript>`, no `Relaunch` / `Start a follow-up task` offer, and no split parts.
   - When rendered at `surface === "pill"` or in-window `zone === "top-center"`, render compact notices with `data-pill` + `.vc-notice-pill` styling; otherwise expand to standard card layout (`min(356px, calc(100vw - 24px))`).
   - Expose a portal/context slot from the `notices` target so `VoiceWindowProvider`'s `showFailure` mute-error alert renders in the operator's configured `notices` placement (keeping `role="alert"` and `Dismiss`), while transient `"Muting voice…"` live status stays non-dismissible.
3. **6-zone CSS, fixed-overlay clearance & competing-stack vertical reflow (`src/web/voice-cards.css`, `src/web/styles.css`, `src/web/components/VoiceIndicators.tsx`)**:
   - Style `.voice-card-stack[data-zone="top-left" | "top-center" | "top-right" | "bottom-left" | "bottom-right"]` with:
     - Topbar + edge-light offset for top zones;
     - Dynamic `--voice-tr-offset` on `top-right` via `ResizeObserver` over `.speaker-overlay` and `.settings-voice[data-settled]`;
     - Dynamic `--vi-status-h` / `--vi-fab-offset` clearance on bottom zones (`bottom-left` clears `.vi-floating` and `.vi-status-line`; `bottom-right` clears `.vi-status-line`);
     - Narrow-viewport width clamping (`min(356px, calc(100vw - 24px))`);
     - Respect `prefers-reduced-motion: reduce`.
   - Add `useVoiceStackCollisions` observing all mounted in-window `.voice-card-stack[data-zone]` containers via `ResizeObserver` and viewport `resize` inside `useLayoutEffect`:
     - Group active stacks by edge: **top edge** (`top-left`, `top-center`, `top-right`) and **bottom edge** (`bottom-left`, `bottom-right`).
     - Order active stacks on each edge by highest contained card priority (`countdown > picker > notices`, breaking ties `top-center -> top-right -> top-left` for top and `bottom-right -> bottom-left` for bottom).
     - Whenever a lower-priority stack's horizontal bounding interval (`[left, right]`) intersects any already-placed higher-priority stack on the same edge, assign `--voice-stack-collision-top` (for top stacks: place `8px` below the max bottom of intersecting higher-priority stacks, compounding with `.speaker-overlay` / topbar clearance) or `--voice-stack-collision-bottom` (for bottom stacks: place `8px` above the max top of intersecting higher-priority stacks).
     - Keep `z-index` priority (`countdown > picker > notices`) solely as a defensive first-paint tie-breaker before layout measurement completes.
   - Generalize `useTranscriptClearsToasts` in `VoiceIndicators.tsx` to observe all bottom-anchored `.voice-card-stack[data-zone^="bottom-"]` containers (including their reflowed positions), lifting `--vt-lift` above the highest occupied bottom stack overlapping the active transcript (`Corner card` or `Floating capsule`) and squeezing `--voice-stack-max` on short viewports (`< 600px`).
4. **Unified away-alert runtime handling (`src/main/voice-card-notification.ts`, `src/web/components/VoiceCardHost.tsx`)**:
   - In `registerVoiceCardNotifications`, handle `kind === "picker"` (from Phase 1's `VoiceCardNoticeSchema`) by showing a silent native notification with `subtitle: "Click to open Mission Control"` and no Send/Cancel action buttons; clicking calls `owner.show()` without stealing focus prior to click, and `mission:voice-card-dismiss` (or window focus) closes it immediately.
   - In `VoiceCardHost.tsx`, trigger `showVoiceCardNotice({ kind: "picker", ... })` only when an in-window corner `unsure` or `held` card is mounted while `!document.hasFocus()` AND `notifications` is enabled AND `Notification.permission === "granted"` (dismiss on card resolution, unmount, or window focus).
   - Preserve existing `whenUnsure === "ask"` spoken prompt playback (`src/server/voice/speech.ts`) untouched; do not gate or suppress it based on corner placement, window focus, or disabled desktop notifications.
5. **Cross-window `⌘⌥V` priority focus coordinator (`src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts`, `src/web/App.tsx`)**:
   - Replace the single `focusVoiceConfirmation` callback with a prioritized registry supporting `floating-pill`, `floating-popover`, and `dashboard` (in-window corners), ordered strictly by highest active card priority reported by the renderer:
     1. Active `pending` countdown -> `button.vc-cancel:enabled` (`Cancel`)
     2. Open `unsure` recipient picker -> first enabled candidate row (`button.vc-roster:enabled`) or `button.vc-cancel:enabled` (`Cancel`)
     3. Active `held` card -> first enabled action (`Open question` / `Cancel message` via `button:enabled`)
     4. Settled status notice (including stopped-agent notices offering `Relaunch` or `Start a follow-up task`, which keep `offersAction = false` and therefore render `button.vc-dismiss`) -> `button.vc-dismiss` first (with `Tab` reaching `Relaunch`, `Start a follow-up task`, or `Recently heard`), falling back to `button:enabled ?? card` for any settled card without `vc-dismiss`.
   - Add optional preload bridge helpers (`reportVoiceFocusTarget?`, `onFocusVoiceConfirmation?`) declared optional (`?`) in `src/web/mission-desktop.d.ts`.
   - When `⌘⌥V` triggers, focus the owning window (calling `win.show()` on the floating window or revealing the main dashboard window for an in-window corner card) and focus the resolved control on the winning card.
6. **Remove temporary pre-release gate on the Phase 3 branch & update inherited gate tests (`src/shared/voice.ts`, `src/shared/feature-flag-registry.ts`, `src/server/feature-flags/index.ts`, `src/web/components/FeatureFlagsView.tsx`, `test/voice-surface-placement.test.ts`, `e2e/specs/voice-surface-placement.spec.ts`)**:
   - Once Steps 1-5 are implemented on the Phase 3 branch and **before running final Phase 3 verification**, remove `VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST`, and the pre-release hide filter in `FeatureFlagsView.tsx`, making `voice-surface-placement` a normal operator-selectable `stage: "preview"` flag (default off) in **Settings > Feature flags**.
   - Update the inherited Phase 1 (`test/voice-surface-placement.test.ts`) and Phase 2 (`e2e/specs/voice-surface-placement.spec.ts`) pre-release gate assertions on the Phase 3 branch so they verify the released preview contract instead: with the flag at its default `false` state (no test env var), `PUT /api/voice/placements` returns `404` and **Settings > Voice > On screen** keeps the legacy 3-radio picker; toggling `voice-surface-placement` on through normal **Settings > Feature flags** exposes the Option B UI, API, and live multi-surface runtime routing.
   - Operators only receive the released preview flag after final Phase 3 verification passes on this branch and the Phase 3 PR merges to `main`.
7. **Documentation (`docs/voice.md`)**:
   - Document `Settings > Voice > On screen > Voice surfaces placement` (Option B), the 3 independent groups, 6 positions, floating vs. in-window scope, silent away notifications when enabled and granted alongside preserved Ask-aloud speech, Top-center compact vs. expanded errors, browser fallbacks, Live transcript / overlay / narrow-viewport stack reflow, and `⌘⌥V` cross-window priority (including settled notices with offers).

## 6. Data, API, Migration, and Compatibility Details

- Consumes Phase 1 & Phase 2 contracts verbatim; introduces no database or HTTP schema changes.
- Preload bridge additions are strictly optional (`?`) in `src/web/mission-desktop.d.ts`, preserving mixed-version desktop update safety.
- With `voice-surface-placement` off, `App.tsx` and `VoiceCardHost.tsx` run the original single-surface code path untouched.

## 7. Tests and Verification Commands

Run all checks on the Phase 3 branch **after Step 6 removes the temporary pre-release gate** and with **no test-only env var**:

1. **Unit tests**: update and extend `test/voice-surface-placement.test.ts` with:
   - Updated released-preview assertions replacing the Phase 1 pre-release gate test (flag defaults to `false` returning 404, and normal `applyFeatureFlagIntent` enables `voice-surface-placement` without any test-only env var);
   - `isCompactTopCenterNotice` cases (short notice vs. preserved transcript vs. `Relaunch` offer vs. split);
   - Cross-window priority selection and initial control target tests, including a settled stopped-agent notice offering `Relaunch` (asserting `button.vc-dismiss` is present and selected first, with `Tab` order reaching `Relaunch`, and `button:enabled ?? card` fallback for any settled card without `vc-dismiss`);
   - Confirmation that disabling desktop notifications suppresses the native `kind: "picker"` notice while leaving existing `whenUnsure === "ask"` speech dispatch completely intact.
2. **Electron shell test** (`test/electron/` or existing Electron voice geometry suite):
   - Simultaneous floating `pill` + in-window `bottom-right` rendering;
   - `⌘⌥V` focusing the highest-priority card across windows (countdown -> picker -> held -> settled notice with `Relaunch`, verifying `Dismiss` receives initial focus and `Tab` reaches `Relaunch`);
   - Away-mode `kind: "picker"` silent native notification click-to-reveal without prior focus steal when notifications are enabled and granted, plus confirmation that disabling notifications suppresses the native notice while existing `whenUnsure === "ask"` playback remains intact.
3. **Playwright E2E spec** (update `e2e/specs/voice-surface-placement.spec.ts` to run without any test-only env var or `PUT /api/feature-flags` workaround, verifying default-off legacy 3-radio behavior and enabling `voice-surface-placement` through normal **Settings > Feature flags**, using faked voice events, zero model tokens, and zero `data-testid`):
   - **Settings & failed-save keyboard recovery** (retained from Phase 2, running against the released preview toggle).
   - **Scenario A (Split placement & overlay collisions)**: Configure `countdown = top-center`, `notices = top-center`, `picker = bottom-right` in Settings > Voice > On screen. Emit simultaneous faked countdown, settled `sent` receipt, short `not-sent` error, expanded `not-running` card with `Relaunch`, and `Who is this for?` picker. Assert rendered bounding rectangles: Top-center stack sits below the top bar; Bottom-right picker sits in the bottom-right corner; Live transcript lifts above the picker with zero overlap; narrow/short viewport (`720x560`) clamps widths and scrolls candidate list cleanly; click-to-dismiss, drag-selection preservation, and keyboard `Tab` to `Dismiss` / `Relaunch` work cleanly.
   - **Scenario B (Browser Tray-popover fallback clearing `.speaker-overlay`)**: In the browser environment (no Electron floating windows/tray), configure `notices = tray-popover` in Settings > Voice > On screen, activate `.speaker-overlay`, emit a faked error/notice card, and assert that `tray-popover` falls back to the in-window `top-right` stack positioned below `.speaker-overlay` with zero overlap.
   - **Scenario C (Narrow-viewport competing-stacks vertical reflow)**: Set the browser viewport to `480x800`, configure two competing top-edge placements (`countdown = top-center` and `notices = tray-popover` -> browser `top-right` fallback, or `picker = top-right`), emit active cards in both stacks simultaneously, assert zero bounding-box overlap between the two stacks (`lower.top >= higher.bottom + 8 - 1`), and exercise an interactive control in **each** stack by both pointer click and keyboard (`Tab` + `Enter` / `Space`) to confirm neither stack obscures the other.
   - **Scenario D (In-flight action survives host move)**: Emit an active card in one host (for example, a recipient picker or pending/failed card in `bottom-right`), intercept and hold its action HTTP request (e.g., recipient pick / cancel / resend), trigger a live placement change via `PUT /api/voice/placements` moving that live `card.id` to a different host (e.g., `top-center`) while the request is still pending, assert the destination host immediately renders the card in its `busy` state (preventing duplicate submission), release the delayed response and assert the outcome applies **once** on the destination host without stale unmount errors, and verify a delayed-failure + operator-retry path sends the **same** `requestId` / idempotency token preserved across the host move.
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

- **Branch release & verification order**: On the Phase 3 implementation branch, the temporary Phase 1-2 pre-release gate (`VOICE_SURFACE_PLACEMENT_RELEASED` / `MISSION_VOICE_SURFACE_PLACEMENT_TEST`) is removed and inherited Phase 1-2 gate assertions are updated to the released opt-in preview contract **before** running final verification; all unit, Electron, and Playwright E2E checks (Settings + failed-save keyboard retry, Scenarios A-D) pass on that branch with no test-only env var, and operators only receive the released preview flag after the verified Phase 3 PR merges to `main`.
- Visual/runtime behavior verified on desktop and narrow/browser viewports (including narrow-viewport competing-stack vertical reflow and mid-flight host moves).
- `node scripts/check-doc-links.mjs`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and `npm run smoke` pass.
- `docs/voice.md` matches the shipped behavior.
- Ask the developer during implementation PR handoff whether this user-facing feature should receive a "what's new" card (per `AGENTS.md`).

## 9. Downstream Handoff

Final implementation phase. After merge, the complete feature is live for operators behind the `voice-surface-placement` preview flag and ready for normal preview -> default-on -> retirement flag progression per `docs/feature-flags.md`.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Verified every source-plan requirement and operator decision is owned by exactly one phase with zero circular dependencies or CSS selector overlaps.
- **Rev 3 audit**: Verified Option B visual reference is committed at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.
- **Rev 4 audit**: Added settled-offer `⌘⌥V` focus rule, browser `notices = tray-popover` fallback E2E scenario, unified away-alert contract, and Phase 3 release condition.
- **Rev 5 audit**: Aligned away-notification schema ownership strictly to Phase 1 (Phase 3 consumes it for runtime & verification); added explicit verification that disabling desktop notifications suppresses the native `kind: "picker"` notification while keeping existing `whenUnsure === "ask"` spoken prompts intact.
- **Rev 6 audit (Repair Round 2 complete)**: Recorded Revision 6 as governing revision; removed release-gate circularity by specifying gate removal and inherited-test updates on the Phase 3 branch before final verification (exposing to operators only on merge); added `useVoiceStackCollisions` narrow-viewport competing-stack vertical reflow + Scenario C (`480x800` pointer & keyboard test); added explicit `useVoiceCardOperations` contract + Scenario D mid-flight host-move regression test verifying `busy`, single application, and preserved retry `requestId`.