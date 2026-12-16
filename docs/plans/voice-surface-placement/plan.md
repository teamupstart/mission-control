# Independent Voice Surface Placement

## Governing Revision and Supersession

- **Governing revision**: **Revision 6** of managed plan `6c6ca77b-f357-4b49-beac-2d581c965cf0` and its committed visual reference [mockup-unified-screen-map.html](mockup-unified-screen-map.html) (`docs/plans/voice-surface-placement/mockup-unified-screen-map.html`).
- **Explicit supersession**: Revision 6 supersedes Revision 3 (frozen at the start of Plan Validation v4 Run `7aaaa285-a5ae-4c2a-8fd0-0a4bdaf99fe1` before Repair Round 1 required five consistency and dependency repairs to the plan and mock-up), Revision 4 (after Repair Round 1), and Revision 5 (partial Repair Round 2 draft).
- **Authority, pin update & phase handoff**: Authorized by Plan Validation v4 Repair Rounds 1 and 2 (`7aaaa285-a5ae-4c2a-8fd0-0a4bdaf99fe1`) and the operator's standing bundle approval for this task, with an explicit intent-change proposal filed via `propose_intent_change` to update the stale Revision 3 workflow-start pin so the latest approved revision governs across repair rounds. Because this plan uses repository storage mode, all three scheduled implementation tasks cite checkout-relative Markdown paths (`docs/plans/voice-surface-placement/*.md`, with `planInputs: []` and `planPrerequisites: []`) and wait on this planning PR merge (`dependsOnCurrentSession: true`); upon merge, Phases 1 through 3 consume **Revision 6** and the committed `mockup-unified-screen-map.html` on the default branch.

---

## Summary

Allow operators to independently configure on-screen placement for three distinct Voice UI surface groups in **Settings > Voice > On screen**:

1. **Send countdown & receipts** - active send timers plus `Sent`, `Queued`, and `Cancelled` receipts settling in place.
2. **Errors & small notices** - `Not sent`, `Failed to send`, capture-limit, focus/resend/question notices, stopped-agent offers (`Relaunch` / `Start a follow-up task`), and mute-toggle error alerts.
3. **Recipient picker & larger cards** - ambiguous recipient prompts (`Who is this for?`, `Focus which?`, `Which question?`), `resolving`, and blocking-question `Held` cards.

Each surface group can be placed at any of six positions: **Top left**, **Top center**, **Top right**, **Bottom left**, **Bottom right**, or **Tray popover**. On macOS Desktop, **Top center** and **Tray popover** float above other apps while the four corners stay inside the Mission Control window. The Settings experience uses **Option B: Shared Screen-Zone Map + Native Setting Rows** (committed visual reference: [mockup-unified-screen-map.html](mockup-unified-screen-map.html); rejected exploratory variants `visual-surface-cards.html` and `preset-and-custom-rows.html` remain uncommitted in git-ignored `docs/mockups/voice-surface-placement/`).

Existing behavior and saved preferences are preserved: saved `ui.voice.confirmation` (`pill`, `toast`, `popover`) migrates across all three groups on upgrade, brand-new installs default uniformly to `Top center`, **Live transcript** remains in its own settings group with generalized collision lifting, and the feature ships behind a preview flag (`voice-surface-placement`) that stays unavailable to operators until Phase 3's runtime routing lands on `main`.

See [phased-plan.md](phased-plan.md) for the three-phase merge-aware implementation breakdown.

---

## Recorded Human Decisions

Every design and scheduling decision below was explicitly settled by the operator:

| Round | Decision | Operator Answer |
| --- | --- | --- |
| Grill Round 1 (`104af0e9-6a54-4d87-8a77-fdee8d02a2a3`) | Placement choices per surface | **Screen positions (corners + top center) plus Tray popover** |
| Grill Round 1 | Grouping of neighboring cards | **3 groups: Countdown + receipts, Errors + small notices, Recipient picker + larger cards** |
| Grill Round 1 | macOS desktop floating scope for corners | **Keep corner positions inside the Mission Control window (only pill & tray float system-wide)** |
| Grill Round 1 | Live transcript placement scope | **Keep Live transcript in its own settings group and coordinate collision behavior** |
| Grill Round 1 | Existing saved preferences & new defaults | **Preserve saved preference across all categories; keep uniform Top center default for new users** |
| Grill Round 2 (`a49be9c5-9077-4854-bf11-ea9afdad5fdb`) | Exact screen positions offered | **6 positions: Top left, Top center, Top right, Bottom left, Bottom right, and Tray popover** |
| Grill Round 2 | Corner-placed Recipient picker when Mission Control is unfocused/minimized | **Stay inside Mission Control without stealing focus, plus a desktop notification / spoken prompt when away** |
| Grill Round 2 | Visual shape for Errors & small notices at Top center | **Compact pill/bar style for short errors & notices at Top center, expanding to a card when needed** |
| Grill Round 2 | Browser / non-floating fallback for Top center and Tray popover | **Render Top center inside the window (below the top bar), and fall back Tray popover to Top right** |
| Mock-up Selection (`332d0a94-c94c-49cc-8e85-025f965a307b`) | Settings UI organization | **Option B: Shared Screen-Zone Map + Native Setting Rows** ([mockup-unified-screen-map.html](mockup-unified-screen-map.html)) |
| Root Plan Review (`ea8036d5-09c9-443e-9de1-d0f976366123`) | Implementation follow-up | **Create phased implementation plan**, scheduled as **Gemini 4 Neon (High effort)** (`agent: "gemini"`, `model: "gemini-4-neon-high"`, `effort: "high"`). Final bundle approved with standing approval granted for subsequent repair revisions. |

---

## Current Architecture Findings

Investigation of the current implementation (`src/web/components/VoiceSettingsPanel.tsx`, `VoiceCardPlacement.tsx`, `VoiceCardHost.tsx`, `VoiceCardView.tsx`, `VoiceFloatingSurface.tsx`, `VoiceIndicators.tsx`, `src/web/App.tsx`, `src/main/voice-windows.ts`, `src/main/voice-card-notification.ts`, `src/main/menu.ts`, `src/main/menu-template.ts`, `src/preload/index.ts`, `src/preload/voice-surface.ts`, `src/web/mission-desktop.d.ts`, `src/shared/feature-flag-registry.ts`, `src/server/feature-flags/index.ts`, `src/shared/voice.ts`, `src/server/ui-config.ts`, `src/server/voice/routes.ts`) established:

- **Single global surface choice**: `ui.voice.confirmation` (`"pill" | "toast" | "popover"`, default `"pill"`) routes every `VoiceCard` in `VoiceCardHost` to one target: either the `mission-voice-pill` Electron window (`480px`, top center), the `mission-voice-popover` Electron window (`356px`, tray), or the in-dashboard `.voice-card-stack` (`bottom: 12px; right: 12px`, `300px`/`356px`).
- **Feature flag registry ownership**: Flag definitions live in `src/shared/feature-flag-registry.ts` (consumed by `src/shared/feature-flags.ts` and `src/server/feature-flags/index.ts`), and `FeatureFlagsView.tsx` renders every registered flag in Settings > Feature flags unless gated.
- **Status-notice offers vs. required actions**: In `VoiceCardView.tsx`, required-action controls (`Cancel`, `Send now`, `Open question`, `Cancel message`, `Stop`) call `button(...)` which sets `offersAction = true`, excluding click-dismissal (`dismiss = settled && !offersAction`). Post-outcome offers (`Relaunch <Resident>`, `Start a follow-up task`) call `offer(...)` / `draw(...)` without setting `offersAction`, so those settled notices remain status notices carrying `button.vc-dismiss` alongside their offer button. `src/preload/voice-surface.ts` focuses `button.vc-cancel:enabled ?? button.vc-dismiss ?? button:enabled ?? card`.
- **Single desktop focus hook**: `setVoiceConfirmationFocus` in `src/main/menu.ts` registers one floating window callback at a time for `⌘⌥V` (**View > Focus Voice Confirmation**). Any new preload methods added in `src/preload/index.ts` must be declared optional (`?`) in `src/web/mission-desktop.d.ts` for partial-update safety.
- **Hardcoded mute error overlay**: `.vi-window-feedback` in `VoiceIndicators.tsx` is hardcoded at `top: calc(var(--topbar-h, 0px) + 4px); right: 8px; z-index: 11`.
- **Bottom-right-only transcript collision**: `useTranscriptClearsToasts` in `VoiceIndicators.tsx` observes a single `.voice-card-stack` element to set `--vt-lift` and `--voice-stack-max`.
- **Away alerts**: `VoiceCardHost.tsx` + `src/main/voice-card-notification.ts` currently fire native notifications only for `state === "pending"` countdown cards when unfocused and notifications are enabled/granted, whereas `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) already speak candidate names aloud independently of window focus or notification settings.
- **Browser fallback**: `App.tsx` currently forces all non-desktop or non-`floating-windows` sessions to `"toast"` (bottom right), discarding top-center spatial intent.

---

## Architecture and Rendering Flow

### Before -> After Flow

```mermaid
flowchart LR
  subgraph Before["Before (Single Global Placement)"]
    B_Cfg["ui.voice.confirmation (pill | toast | popover)"] --> B_Host["Single VoiceCardHost"]
    B_Host --> B_One["One target: pill window OR popover window OR bottom-right .voice-card-stack"]
    B_Err[".vi-window-feedback (mute error)"] --> B_TR["Hardcoded top-right"]
  end

  subgraph After["After (Independent Surface Placement)"]
    A_Cfg["ui.voice.placements { countdown, notices, picker }"] --> A_Router["voiceCardSurfaceCategory + resolveEffectivePlacement + useVoiceCardOperations"]
    A_Mute["Mute-failure alert"] --> A_Router
    A_Router -->|"Desktop: top-center"| A_Pill["Floating Pill Window (480px, compact pills + expandable error cards)"]
    A_Router -->|"Desktop: tray-popover"| A_Pop["Floating Tray Popover (356px, under menu bar)"]
    A_Router -->|"Corners + Browser fallbacks"| A_Win["In-Window Corner / Top-Center Stacks (overlay clearance + competing-stack reflow)"]
    A_Router -->|"Corner picker/held while unfocused & notifications enabled/granted"| A_Notif["Silent Native Notification (Phase 1 schema, Phase 3 runtime; click reveals window); existing Ask-aloud preserved"]
    A_Pill & A_Pop & A_Win --> A_Focus["Cross-Window Focus Coordinator (Cmd+Opt+V priority)"]
  end
```

---

## Contracts, Schema, and Persistence

### 1. Shared Placement, Classification & Pre-Release Gate Contracts (`src/shared/voice.ts`, `src/shared/feature-flag-registry.ts`)

Add browser-safe constants and schemas (no `node:` imports):

- `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` exported from `src/shared/voice.ts` and registered in `src/shared/feature-flag-registry.ts` as `stage: "preview"` (active only while `voice` is enabled).
- **Pre-release operator gate through Phases 1 and 2, released on the Phase 3 branch**:
  - Because Phase 3 is the first phase that routes live cards to independent positions, Phases 1 and 2 keep `voice-surface-placement` unavailable to operators via `optIn: true` plus `VOICE_SURFACE_PLACEMENT_RELEASED = false` (`FeatureFlagsView.tsx` hides the toggle, `src/server/feature-flags/index.ts` forces the resolved flag `false` and rejects operator flag writes, `PUT /api/voice/placements` returns 404, and `mission_settings` hides `ui.voice.placements.*`).
  - When the test-only daemon env var `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` is set, Phase 1 allows authenticated `PUT /api/feature-flags` with `{ kind: "flag", id: "voice-surface-placement", enabled: true }` so Phase 1 HTTP tests and Phase 2 Playwright E2E enable the flag before navigating to **Settings > Voice > On screen** (while static unit tests inject `[VOICE_SURFACE_PLACEMENT_FLAG]: true` via `FeatureFlagsContext`).
  - On the **Phase 3 implementation branch**, once runtime routing and all Phase 3 behaviors are implemented, Phase 3 removes `VOICE_SURFACE_PLACEMENT_RELEASED`, `MISSION_VOICE_SURFACE_PLACEMENT_TEST`, and the hide filter in `FeatureFlagsView.tsx` **before running final verification**, updates the inherited Phase 1 and Phase 2 pre-release gate assertions to verify the released opt-in preview contract (no test env var), and runs the full verification suite on the branch. Operators only receive the released preview flag once Phase 3 verification passes and its PR merges to `main`.
- `VOICE_SURFACE_CATEGORIES = ["countdown", "notices", "picker"] as const` (`VoiceSurfaceCategory`).
- `VOICE_SURFACE_PLACEMENTS = ["top-left", "top-center", "top-right", "bottom-left", "bottom-right", "tray-popover"] as const` (`VoiceSurfacePlacement`).
- Legacy mapping helpers:
  - `legacyPlacementToSurface(p: VoiceConfirmationPlacement): VoiceSurfacePlacement`: `"pill" -> "top-center"`, `"toast" -> "bottom-right"`, `"popover" -> "tray-popover"`.
  - `surfaceToLegacyPlacement(p: VoiceSurfacePlacement): VoiceConfirmationPlacement`: `"top-center" -> "pill"`, `"tray-popover" -> "popover"`, any corner -> `"toast"`.
- Pure card classifier `voiceCardSurfaceCategory(card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates">): VoiceSurfaceCategory`:
  - **`picker`**: `card.state === "unsure"`, `card.state === "resolving"`, `card.state === "held"`, or `card.parts.some((p) => p.outcome === "held")`.
  - **`notices`**: `card.state === "failed"`, `card.state === "not-running"`, or `card.state === "cancelled"` with a notice/error reason (`"not-sent"`, `"capture-limit"`, `"focus-notice"`, `"question-notice"`, `"form-not-open"`, `"form-incomplete"`, `"unaddressed-hold"` with empty `candidates`, or any `VOICE_RESEND_RULES` entry).
  - **`countdown`**: `card.state === "pending"` (single, split, mention, voice-answer, inbox-action) and settled delivery receipts (`"sent"`, `"queued"`, and user-cancelled `"cancelled"` not matching notice reasons).
- Pure target resolver `resolveEffectivePlacement(placement: VoiceSurfacePlacement, desktopFloating: boolean)`:
  - When `desktopFloating === true`: `"top-center"` -> `{ kind: "floating", surface: "pill" }`; `"tray-popover"` -> `{ kind: "floating", surface: "popover" }`; all four corners -> `{ kind: "in-window", zone: corner }`.
  - When `desktopFloating === false` (browsers / non-floating shells): `"top-center"` -> `{ kind: "in-window", zone: "top-center" }`; `"tray-popover"` -> `{ kind: "in-window", zone: "top-right" }`; all four corners -> `{ kind: "in-window", zone: corner }`.

### 2. Persisted Schema, Migration, and Downgrade Safety (`src/shared/voice.ts`, `src/server/ui-config.ts`)

- Extend `VoiceUiConfigSchema` with optional `placements` (`countdown`, `notices`, `picker`, each `z.enum(VOICE_SURFACE_PLACEMENTS).default("top-center").catch("top-center")`) and add `resolvedVoicePlacements(voice: VoiceUiConfig): VoiceSurfacePlacements` deriving uniform placements from `legacyPlacementToSurface(voice.confirmation)` when `voice.placements` is absent.
- **Upgrade migration (`migrateVoicePlacements` in `src/server/ui-config.ts`)**:
  - Runs in `getUiConfig` alongside `migrateRetiredLayout` / `migrateGuidedTour`: if a stored `ui.voice` record has `confirmation` and no `placements`, populate all three `placements` keys from `legacyPlacementToSurface(confirmation)`.
  - Brand-new profiles without stored `ui` config resolve to `{ countdown: "top-center", notices: "top-center", picker: "top-center" }`.
- **Downgrade & backward compatibility**:
  - Keep `ui.voice.confirmation` synchronized on writes (`surfaceToLegacyPlacement(placements.countdown)` when split, or the exact matching legacy value when all three match) so older builds open cleanly on downgrade.
  - Extend `voiceIndicatorVersion` in `src/server/ui-config.ts` to include `voice.placements` so optimistic revision concurrency covers both endpoints.

### 3. HTTP Routes & Setting Onboarding (`src/server/voice/routes.ts`, `src/shared/settings-controls.ts`, `src/server/session-settings-specialized.ts`)

- Add `PUT /api/voice/placements` gated by `VOICE_FLAG` and `VOICE_SURFACE_PLACEMENT_FLAG`:
  - Validates `{ placements: Partial<VoiceSurfacePlacements>, expectedVersion?: VoiceRevision, writeId?: string }` via `parseBody` with a strict Zod schema.
  - Preserves 409 conflict / `writeId` lost-reply recovery matching `PUT /api/voice/confirmation`.
  - Merges only provided keys into `ui.voice.placements` and syncs `ui.voice.confirmation`.
- Keep `PUT /api/voice/confirmation` functional: writing a legacy `confirmation` updates both `confirmation` and all three `placements` keys to `legacyPlacementToSurface(confirmation)`.
- Onboard searchable settings in `src/shared/settings-controls.ts` and `src/server/session-settings-specialized.ts` (`mission_settings` find/get/set, backup domain `ui`, gated by `VOICE_FLAG && VOICE_SURFACE_PLACEMENT_FLAG`):
  - `ui.voice.placements.countdown` - **Send countdown & receipts placement** (anchor `voice/confirmation`)
  - `ui.voice.placements.notices` - **Errors & small notices placement** (anchor `voice/confirmation`)
  - `ui.voice.placements.picker` - **Recipient picker & larger cards placement** (anchor `voice/confirmation`)
- Keep `ui.voice.confirmation` registered for legacy compatibility and when `voice-surface-placement` is off.

---

## Settings Panel Design (Option B: Shared Screen-Zone Map + Native Setting Rows)

Implements the selected mock-up ([mockup-unified-screen-map.html](mockup-unified-screen-map.html)) inside `src/web/components/VoiceCardPlacement.tsx` on **Settings > Voice > On screen** between the unchanged **Live transcript** and **In the window** groups:

1. **Flag Gate**: renders the existing 3-radio `Confirmation card` fieldset when `voice-surface-placement` is off; renders **Voice surfaces placement** under `data-anchor="voice/confirmation"` when on.
2. **Section Header**: heading **Voice surfaces placement**, concise subtitle, and a **Reset all to Top center** button (disabled when all three categories are already `top-center`).
3. **Shared Screen-Zone Map**: scaled desktop + window visual diagram showing the macOS menu bar with **Tray popover**, a 3x3 window grid (`Top left`, `Top center`, `Top right`, workspace watermark, `Bottom left`, `Status line`, `Bottom right`), color-coded chips for all three surfaces, and live dimmed ghost landmarks (`Live transcript`, `Speaker overlay`, `Floating mic button`, `Status line`). Its dynamic `role="img"` accessible summary states the exact stacking order (for example, `"Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."`), matching both the rendered map and runtime layout.
4. **Three Native `.kb-row` Controls**: color-dot label, one-line description, inline scope badge (`Floats` vs `In window`, or `In window (browser)` outside Electron), and a `<select className="settings-select">` with `<optgroup>` sections for *Floats over all apps (macOS)* and *Inside Mission Control*.
5. **Contextual Stacking & Fallback Callouts**: concise inline notes describing active collisions (for example, Live transcript lifting above Bottom right), exact macOS away-notification conditions (on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you for corner pickers and held cards without stealing focus, while existing Ask-aloud speech still plays when enabled even if notifications are off), and browser fallback behavior.
6. **Failed-Save State & Keyboard Recovery**: keep `committedPlacements` (server-confirmed state) separate from `failedSave` (`{ surface, targetPlacements, targetLabel, message } | null`). When `updateVoicePlacements` fails or times out, revert the `<select>` and Screen-Zone Map preview to `committedPlacements` (so unsaved state is never misrepresented and re-selecting the failed option still fires `onChange`) and render an inline `role="alert"` region directly below the affected control containing the failure message plus keyboard-focusable **Retry** (re-submitting `targetPlacements`) and **Dismiss** buttons.

---

## Runtime Positioning, Visual Shapes, Overlaps, and Accessibility

1. **Partitioned Card Mounting & In-Flight Operation Store (`src/web/App.tsx`, `VoiceCardHost.tsx`, `VoiceFloatingSurface.tsx`)**: partition live `voiceCards` by resolved target (merging same-target categories into one window/container), warm floating windows only when assigned, and lift per-card operation state (`useVoiceCardOperations` keyed by `card.id`, holding `{ busy, feedback, attemptId / requestId, retryTimer }`) above the partitioned hosts, releasing an entry only when `card.id` is evicted from `voiceCards`. Moving a live card between hosts mid-flight (via category transitions like `unsure -> pending`, `queued -> held`, or a live Settings placement change) preserves `busy`, applies the resolving response once on the destination host, and reuses the same `requestId` / idempotency token on retry.
2. **Top-Center Compact vs. Expanded Error Shape (`VoiceCardView.tsx`, `voice-cards.css`)**: short settled errors/notices and mute-failure alerts render as compact horizontal pills/bars at Top center, expanding cleanly to `min(356px, calc(100vw - 24px))` cards when preserved transcript words, `Relaunch` / `Start a follow-up task` offers, or multi-part details need room. Route `.vi-window-feedback` mute-failure alerts into the `notices` target.
3. **Unified Away-Alert Contract**:
   - **Schema owner (Phase 1)**: extend `VoiceCardNoticeSchema` in `src/shared/voice-routing.ts` with optional `kind: "countdown" | "picker"` (default `"countdown"`), allowing `remainingMs` to be omitted when `kind === "picker"`.
   - **Runtime trigger, native notification handler & verification (Phase 3)**: in `VoiceCardHost.tsx` and `src/main/voice-card-notification.ts`, when a corner-placed `unsure` or `held` card opens on macOS Desktop while `!document.hasFocus()` AND Mission Control desktop notifications are enabled and granted, display a silent native macOS notification (click reveals Mission Control without stealing focus beforehand; dismisses on resolution or window focus).
   - **Existing behavior preserved (no new speech implementation)**: existing `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) remain unchanged and continue playing aloud when enabled regardless of corner placement, window focus, or whether desktop notifications are disabled; Phase 3 tests confirm disabling desktop notifications suppresses the native notification while leaving Ask-aloud playback intact.
4. **Overlapping Surfaces, Competing-Stack Reflow & Responsive Viewport Rules (`voice-cards.css`, `VoiceIndicators.tsx`)**:
   - **Fixed-overlay clearance**: top zones clear topbar and edge light; Top right clears `.speaker-overlay` and `.settings-voice[data-settled]`; Bottom left clears `.vi-status-line` and `.vi-floating`; generalized `useTranscriptClearsToasts` observes all bottom-anchored stacks and lifts Live transcript (`--vt-lift`) above corner-anchored cards while capping stack height (`--voice-stack-max`) on short viewports (`< 600px`).
   - **Competing-stack collision reflow (`useVoiceStackCollisions`)**: whenever two or more simultaneously rendered in-window stacks along the same horizontal edge (`top-left`, `top-center`, `top-right` along top; `bottom-left`, `bottom-right` along bottom) horizontally intersect on narrow viewports (even with `min(356px, calc(100vw - 24px))` width clamping), `useVoiceStackCollisions` measures active sibling stack rects via `ResizeObserver` / `getBoundingClientRect()` in `useLayoutEffect` and vertically offsets lower-priority stacks by the higher-priority stack's height plus `8px` (`--voice-stack-collision-top` downward for top stacks; `--voice-stack-collision-bottom` upward for bottom stacks, with Live transcript lifting above the highest occupied bottom stack). Priority order is `countdown > picker > notices` (tie-breaking `top-center -> top-right -> top-left`), so zero active controls are ever obscured by another stack; `z-index` remains a first-paint tie-breaker only.
5. **Cross-Window Keyboard Focus & Accessibility (`src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts`, `src/web/App.tsx`)**:
   - Replace the single `focusVoiceConfirmation` callback with a priority coordinator for `⌘⌥V` across floating windows (`pill`, `popover`) and the main dashboard window (in-window corners), selecting the winning card and its exact initial focus control in strict priority order:
     1. **Active `pending` countdown** -> `button.vc-cancel:enabled` (`Cancel`)
     2. **Open `unsure` recipient picker** -> first enabled candidate row (`button.vc-roster:enabled`) or `button.vc-cancel:enabled` (`Cancel`)
     3. **Active `held` card** -> first enabled action (`Open question` / `Cancel message` via `button:enabled`)
     4. **Settled status notice** (including stopped-agent notices offering `Relaunch` or `Start a follow-up task`, which use `offer(...)` without setting `offersAction = true` and therefore retain `button.vc-dismiss`) -> `button.vc-dismiss` first (with `Tab` reaching `Relaunch`, `Start a follow-up task`, or `Recently heard`), falling back to `button:enabled ?? card` for any settled card that omits `vc-dismiss`.
   - Preserve the single shared `dismissible = settled && !offersAction` rule across all placements, selectable drag-safe text, deduplicated polite countdown announcements, and `prefers-reduced-motion`.

---

## Implementation Scope and File Map

| Layer | Files | Responsibilities |
| --- | --- | --- |
| Shared contracts & flags | `src/shared/feature-flag-registry.ts`, `src/shared/voice.ts`, `src/shared/voice-routing.ts`, `src/shared/settings-controls.ts`, `src/shared/settings-backup-domains.ts` | `voice-surface-placement` flag + pre-release gate constant (removed on Phase 3 branch before final verification), placement enums & schemas, `voiceCardSurfaceCategory`, `resolveEffectivePlacement`, legacy conversion helpers, away-notification `kind` (Phase 1), searchable setting definitions |
| Daemon persistence, flags & API | `src/server/feature-flags/index.ts`, `src/server/ui-config.ts`, `src/server/voice/routes.ts`, `src/server/session-settings-specialized.ts` | Pre-release test-only env gate accepting `PUT /api/feature-flags` when `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` (removed on Phase 3 branch), `migrateVoicePlacements`, `setVoicePlacements`, `PUT /api/voice/placements`, backwards-compatible `PUT /api/voice/confirmation`, `voiceIndicatorVersion` update, `mission_settings` bindings |
| Electron shell | `src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/main/voice-card-notification.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts` | Multi-host `⌘⌥V` priority focus coordinator, away-mode picker silent native notification (`click` reveals window without stealing focus beforehand) |
| Web state & Settings UI | `src/web/lib/uiConfig.ts`, `src/web/lib/api.ts`, `src/web/components/FeatureFlagsView.tsx`, `src/web/components/VoiceCardPlacement.tsx`, `src/web/components/VoiceSettingsPanel.tsx` | Pre-release hide guard in `FeatureFlagsView` (removed on Phase 3 branch), `updateVoicePlacements` optimistic revision client, Option B Shared Screen-Zone Map + 3 `.kb-row` selects + live ghost landmarks + contextual stacking/away/fallback notes + keyboard-accessible failed-save Retry/Dismiss recovery |
| Web runtime positioning | `src/web/App.tsx`, `src/web/components/VoiceCardHost.tsx`, `src/web/components/VoiceCardView.tsx`, `src/web/components/VoiceFloatingSurface.tsx`, `src/web/components/VoiceIndicators.tsx`, `src/web/voice-cards.css`, `src/web/styles.css` | Partitioned host rendering across floating windows & in-window zones, lifted `useVoiceCardOperations` store keyed by `card.id`, compact-vs-expanded Top-center error shape, routed mute-failure alerts, generalized transcript / speaker-overlay / floating-mic clearance, and `useVoiceStackCollisions` narrow-viewport competing-stack vertical reflow |
| Documentation & tests | `docs/voice.md`, `test/voice-surface-placement.test.ts`, `test/voice-card-placement-ui.test.ts`, `e2e/specs/voice-surface-placement.spec.ts` | Updated Voice docs, unit & static markup tests, Electron geometry/focus/away-notification tests, Playwright E2E spec covering Settings + failed-save keyboard retry, simultaneous split placement, browser Tray-popover fallback clearing `.speaker-overlay`, narrow-viewport competing-stack reflow & control reachability, and in-flight host-move survival |

---

## Verification Plan

1. **Focused unit & contract tests** (`node --test --import ./test/setup-state.mjs --import tsx ...`): card classification, desktop vs. browser resolver, migration & downgrade sync, pre-release gate (Phases 1-2) and released opt-in preview assertions (Phase 3), 409/retry concurrency, backup/restore, `mission_settings`, Option B static rendering (including exact away-alert eligibility copy and failed-save Retry/Dismiss markup), `⌘⌥V` control focus priority (including settled notices offering `Relaunch`), and disabling notifications preserving Ask-aloud speech.
2. **Electron shell test** (`npm run test:electron` scoped): simultaneous floating Top center + in-window Bottom right geometry, cross-window `⌘⌥V` priority focus (including settled `Relaunch` notice `Dismiss` -> `Tab` -> `Relaunch`), away-mode silent picker notification click-to-reveal when notifications are enabled/granted, and confirmation that disabling notifications suppresses the native notification while leaving existing `whenUnsure === "ask"` spoken prompts intact.
3. **Playwright E2E spec** (`e2e/specs/voice-surface-placement.spec.ts` after `npm run build`, zero model tokens, zero `data-testid`):
   - **Settings & failed-save keyboard recovery (Phase 2, updated on Phase 3 branch)**: Option B flow + Screen-Zone Map visual/aria parity + exact away-alert eligibility copy + failed `PUT /api/voice/placements` HTTP 500 reverting `<select>` to committed value, showing inline `role="alert"`, keyboard Tab -> `Enter` on **Retry** succeeding and persisting across reload + Reset (using `PUT /api/feature-flags` under `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` in Phase 2, switched to normal **Settings > Feature flags** with no test env var on the Phase 3 branch).
   - **Scenario A (Split placement & collisions)**: `countdown = top-center`, `notices = top-center`, `picker = bottom-right` verifying Top-center countdown/receipt/compact-error stack, expanded stopped-agent card, Bottom-right picker below lifted Live transcript, narrow/short viewport (`720x560`) clamping/scrolling, and click/keyboard dismiss with selectable text.
   - **Scenario B (Browser Tray-popover fallback)**: `notices = tray-popover` with `.speaker-overlay` active verifying the notice renders in the in-window `top-right` stack cleanly below `.speaker-overlay`.
   - **Scenario C (Narrow-viewport competing stacks)**: At `480x800`, open two simultaneously active top-edge stacks (`countdown = top-center` and `notices = tray-popover` -> `top-right` fallback, or `picker = top-right`), assert zero bounding-box overlap via vertical reflow, and exercise a control in each stack by both pointer click and keyboard.
   - **Scenario D (In-flight action survives host move)**: Delay an action HTTP request on an active card, move that live `card.id` to a different host via live placement change while the request is in flight, verify the destination host preserves `busy` state, applies the delayed response once, and preserves the same `requestId` / idempotency token across a failure retry.
4. **Repository gates**: `node scripts/check-doc-links.mjs`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.

---

## Non-Goals

- No implementation changes are part of this planning task.
- **Live transcript** keeps its own settings group and controls unchanged; only its collision observer generalizes to all bottom-corner stacks.
- Corner placements do not spawn floating system-wide windows on macOS (settled in Grill Round 1).
- No new speech-synthesis behavior is added for away pickers (existing `whenUnsure === "ask"` speech is preserved unchanged).
- Free-form pixel dragging or per-display coordinate pinning are out of scope for this design.