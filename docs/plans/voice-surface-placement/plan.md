# Independent Voice Surface Placement

## Summary

Allow operators to independently configure on-screen placement for three distinct Voice UI surface groups in **Settings > Voice > On screen**:

1. **Send countdown & receipts** - active send timers plus `Sent`, `Queued`, and `Cancelled` receipts settling in place.
2. **Errors & small notices** - `Not sent`, `Failed to send`, capture-limit, focus/resend/question notices, stopped-agent offers (`Relaunch` / `Start a follow-up task`), and mute-toggle error alerts.
3. **Recipient picker & larger cards** - ambiguous recipient prompts (`Who is this for?`, `Focus which?`, `Which question?`), `resolving`, and blocking-question `Held` cards.

Each surface group can be placed at any of six positions: **Top left**, **Top center**, **Top right**, **Bottom left**, **Bottom right**, or **Tray popover**. On macOS Desktop, **Top center** and **Tray popover** float above other apps while the four corners stay inside the Mission Control window. The Settings experience uses **Option B: Shared Screen-Zone Map + Native Setting Rows** (committed visual reference: [mockup-unified-screen-map.html](mockup-unified-screen-map.html); rejected exploratory variants `visual-surface-cards.html` and `preset-and-custom-rows.html` remain uncommitted in git-ignored `docs/mockups/voice-surface-placement/`).

Existing behavior and saved preferences are preserved: saved `ui.voice.confirmation` (`pill`, `toast`, `popover`) migrates across all three groups on upgrade, brand-new installs default uniformly to `Top center`, **Live transcript** remains in its own settings group with generalized collision lifting, and the feature ships behind a preview flag (`voice-surface-placement`) that stays unavailable to operators until Phase 3's runtime routing lands.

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
| Root Plan Review (`ea8036d5-09c9-443e-9de1-d0f976366123`) | Implementation follow-up | **Create phased implementation plan**, scheduled as **Gemini 4 Neon (High effort)** (`agent: "gemini"`, `model: "gemini-4-neon-high"`, `effort: "high"`). Final bundle approved. |

---

## Current Architecture Findings

Investigation of the current implementation (`src/web/components/VoiceSettingsPanel.tsx`, `VoiceCardPlacement.tsx`, `VoiceCardHost.tsx`, `VoiceCardView.tsx`, `VoiceFloatingSurface.tsx`, `VoiceIndicators.tsx`, `src/web/App.tsx`, `src/main/voice-windows.ts`, `src/main/voice-card-notification.ts`, `src/main/menu.ts`, `src/main/menu-template.ts`, `src/preload/index.ts`, `src/preload/voice-surface.ts`, `src/web/mission-desktop.d.ts`, `src/shared/feature-flag-registry.ts`, `src/server/feature-flags/index.ts`, `src/shared/voice.ts`, `src/server/ui-config.ts`, `src/server/voice/routes.ts`) established:

- **Single global surface choice**: `ui.voice.confirmation` (`"pill" | "toast" | "popover"`, default `"pill"`) routes every `VoiceCard` in `VoiceCardHost` to one target: either the `mission-voice-pill` Electron window (`480px`, top center), the `mission-voice-popover` Electron window (`356px`, tray), or the in-dashboard `.voice-card-stack` (`bottom: 12px; right: 12px`, `300px`/`356px`).
- **Feature flag registry ownership**: Flag definitions live in `src/shared/feature-flag-registry.ts` (consumed by `src/shared/feature-flags.ts` and `src/server/feature-flags/index.ts`), and `FeatureFlagsView.tsx` renders every registered flag in Settings > Feature flags unless gated.
- **Status-notice offers vs. required actions**: In `VoiceCardView.tsx`, required-action controls (`Cancel`, `Send now`, `Open question`, `Cancel message`, `Stop`) call `button(...)` which sets `offersAction = true`, excluding click-dismissal (`dismiss = settled && !offersAction`). Post-outcome offers (`Relaunch <Resident>`, `Start a follow-up task`) call `offer(...)` / `draw(...)` without setting `offersAction`, so those settled notices remain status notices carrying `button.vc-dismiss` alongside their offer button. `src/preload/voice-surface.ts` focuses `button.vc-cancel:enabled ?? button.vc-dismiss ?? button:enabled ?? card`.
- **Single desktop focus hook**: `setVoiceConfirmationFocus` in `src/main/menu.ts` registers one floating window callback at a time for `⌘⌥V` (**View > Focus Voice Confirmation**). Any new preload methods added in `src/preload/index.ts` must be declared optional (`?`) in `src/web/mission-desktop.d.ts` for partial-update safety.
- **Hardcoded mute error overlay**: `.vi-window-feedback` in `VoiceIndicators.tsx` is hardcoded at `top: calc(var(--topbar-h, 0px) + 4px); right: 8px; z-index: 11`.
- **Bottom-right-only transcript collision**: `useTranscriptClearsToasts` in `VoiceIndicators.tsx` observes a single `.voice-card-stack` element to set `--vt-lift` and `--voice-stack-max`.
- **Away alerts**: `VoiceCardHost.tsx` + `src/main/voice-card-notification.ts` currently fire native notifications only for `state === "pending"` countdown cards when unfocused, whereas `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) already speak candidate names aloud independently of window focus.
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
    A_Cfg["ui.voice.placements { countdown, notices, picker }"] --> A_Router["voiceCardSurfaceCategory + resolveEffectivePlacement"]
    A_Mute["Mute-failure alert"] --> A_Router
    A_Router -->|"Desktop: top-center"| A_Pill["Floating Pill Window (480px, compact pills + expandable error cards)"]
    A_Router -->|"Desktop: tray-popover"| A_Pop["Floating Tray Popover (356px, under menu bar)"]
    A_Router -->|"Corners + Browser fallbacks"| A_Win["In-Window Corner / Top-Center Stacks (collision-aware)"]
    A_Router -->|"Corner picker while unfocused"| A_Notif["Silent Native Notification (new, click reveals window); existing Ask-aloud preserved"]
    A_Pill & A_Pop & A_Win --> A_Focus["Cross-Window Focus Coordinator (Cmd+Opt+V priority)"]
  end
```

---

## Contracts, Schema, and Persistence

### 1. Shared Placement, Classification & Pre-Release Gate Contracts (`src/shared/voice.ts`, `src/shared/feature-flag-registry.ts`)

Add browser-safe constants and schemas (no `node:` imports):

- `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` exported from `src/shared/voice.ts` and registered in `src/shared/feature-flag-registry.ts` as `stage: "preview"` (active only while `voice` is enabled).
- **Pre-release operator gate through Phases 1 and 2**: Because Phase 3 is the first phase that routes live cards to independent positions, Phases 1 and 2 keep `voice-surface-placement` unavailable to operators via `optIn: true` plus `VOICE_SURFACE_PLACEMENT_RELEASED = false` (`FeatureFlagsView.tsx` hides the toggle, `src/server/feature-flags/index.ts` forces the resolved flag `false` and rejects operator flag writes, `PUT /api/voice/placements` returns 404, and `mission_settings` hides `ui.voice.placements.*`). Automated Phase 1 and Phase 2 tests enable the preview explicitly via the test-only daemon env var `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` (or `FeatureFlagsContext` in static tests). Phase 3 removes the pre-release gate once runtime routing and its verification are complete, releasing `voice-surface-placement` as a normal operator-selectable preview flag.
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
5. **Contextual Stacking & Fallback Callouts**: concise inline notes describing active collisions (for example, Live transcript lifting above Bottom right), silent away notifications (noting existing Ask-aloud speech continues when enabled), and browser fallback behavior.

---

## Runtime Positioning, Visual Shapes, Overlaps, and Accessibility

1. **Partitioned Card Mounting & State Preservation (`src/web/App.tsx`, `VoiceCardHost.tsx`, `VoiceFloatingSurface.tsx`)**: partition live `voiceCards` by resolved target (merging same-target categories into one window/container), warm floating windows only when assigned, and lift per-card operation refs above the partitioned hosts so live category transitions (`unsure -> pending`, `queued -> held`) and Settings changes never drop in-flight actions.
2. **Top-Center Compact vs. Expanded Error Shape (`VoiceCardView.tsx`, `voice-cards.css`)**: short settled errors/notices and mute-failure alerts render as compact horizontal pills/bars at Top center, expanding cleanly to `min(356px, calc(100vw - 24px))` cards when preserved transcript words, `Relaunch` / `Start a follow-up task` offers, or multi-part details need room. Route `.vi-window-feedback` mute-failure alerts into the `notices` target.
3. **Unified Away-Alert Contract (`VoiceCardHost.tsx`, `src/main/voice-card-notification.ts`, `src/shared/voice-routing.ts`)**:
   - **New deliverable (Phase 3)**: extend `VoiceCardNoticeSchema` with optional `kind: "countdown" | "picker"`; when a corner-placed `unsure` or `held` card opens while `!document.hasFocus()` on Desktop and Mission Control notifications are enabled/granted, display a silent native macOS notification (click reveals Mission Control without stealing focus beforehand; dismisses on resolution or window focus).
   - **Existing behavior preserved (no new speech implementation)**: existing `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) remain unchanged and continue playing aloud when enabled regardless of corner placement or window focus; Phase 3 tests confirm corner placement does not suppress existing Ask-aloud speech.
4. **Overlapping Surfaces & Responsive Viewport Rules (`voice-cards.css`, `VoiceIndicators.tsx`)**: top zones clear topbar and edge light; Top right clears `.speaker-overlay` and `.settings-voice[data-settled]`; Bottom left clears `.vi-status-line` and `.vi-floating`; generalized `useTranscriptClearsToasts` observes all bottom-anchored stacks and lifts Live transcript (`--vt-lift`) above corner-anchored cards while capping stack height (`--voice-stack-max`) on short viewports (`< 600px`); narrow viewports (`< 760px`) clamp widths to `calc(100vw - 24px)` with deterministic z-index priority (`countdown > picker > notices`).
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
| Shared contracts & flags | `src/shared/feature-flag-registry.ts`, `src/shared/voice.ts`, `src/shared/voice-routing.ts`, `src/shared/settings-controls.ts`, `src/shared/settings-backup-domains.ts` | `voice-surface-placement` flag + pre-release gate constant (removed in Phase 3), placement enums & schemas, `voiceCardSurfaceCategory`, `resolveEffectivePlacement`, legacy conversion helpers, away-notification `kind`, searchable setting definitions |
| Daemon persistence, flags & API | `src/server/feature-flags/index.ts`, `src/server/ui-config.ts`, `src/server/voice/routes.ts`, `src/server/session-settings-specialized.ts` | Pre-release test-only env gate (removed in Phase 3), `migrateVoicePlacements`, `setVoicePlacements`, `PUT /api/voice/placements`, backwards-compatible `PUT /api/voice/confirmation`, `voiceIndicatorVersion` update, `mission_settings` bindings |
| Electron shell | `src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/main/voice-card-notification.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts` | Multi-host `⌘⌥V` priority focus coordinator, away-mode picker silent native notification (`click` reveals window without stealing focus beforehand) |
| Web state & Settings UI | `src/web/lib/uiConfig.ts`, `src/web/lib/api.ts`, `src/web/components/FeatureFlagsView.tsx`, `src/web/components/VoiceCardPlacement.tsx`, `src/web/components/VoiceSettingsPanel.tsx` | Pre-release hide guard in `FeatureFlagsView` (removed in Phase 3), `updateVoicePlacements` optimistic revision client, Option B Shared Screen-Zone Map + 3 `.kb-row` selects + live ghost landmarks + contextual stacking/fallback notes |
| Web runtime positioning | `src/web/App.tsx`, `src/web/components/VoiceCardHost.tsx`, `src/web/components/VoiceCardView.tsx`, `src/web/components/VoiceFloatingSurface.tsx`, `src/web/components/VoiceIndicators.tsx`, `src/web/voice-cards.css`, `src/web/styles.css` | Partitioned host rendering across floating windows & in-window zones, lifted per-card operation state, compact-vs-expanded Top-center error shape, routed mute-failure alerts, generalized transcript / speaker-overlay / floating-mic collision clearance |
| Documentation & tests | `docs/voice.md`, `test/voice-surface-placement.test.ts`, `test/voice-card-placement-ui.test.ts`, `e2e/specs/voice-surface-placement.spec.ts` | Updated Voice docs, unit & static markup tests, Electron geometry/focus/away-notification tests, Playwright E2E spec covering Settings, simultaneous split placement, browser Tray-popover fallback clearing `.speaker-overlay`, collisions, narrow viewports, and accessibility |

---

## Verification Plan

1. **Focused unit & contract tests** (`node --test --import ./test/setup-state.mjs --import tsx ...`): card classification, desktop vs. browser resolver, migration & downgrade sync, pre-release gate (Phases 1-2) and release removal (Phase 3), 409/retry concurrency, backup/restore, `mission_settings`, Option B static rendering, and `⌘⌥V` control focus priority (including settled notices offering `Relaunch`).
2. **Electron shell test** (`npm run test:electron` scoped): simultaneous floating Top center + in-window Bottom right geometry, cross-window `⌘⌥V` priority focus (including settled `Relaunch` notice `Dismiss` -> `Tab` -> `Relaunch`), away-mode silent picker notification click-to-reveal, and confirmation that corner placement does not suppress existing `whenUnsure === "ask"` spoken prompts.
3. **Playwright E2E spec** (`e2e/specs/voice-surface-placement.spec.ts` after `npm run build`, zero model tokens, zero `data-testid`):
   - Settings Option B flow + Screen-Zone Map visual/aria parity + reload persistence + Reset.
   - Split-placement runtime scenario (`countdown = top-center`, `notices = top-center`, `picker = bottom-right`) verifying Top-center countdown/receipt/compact-error stack, expanded stopped-agent card, Bottom-right picker below lifted Live transcript, narrow/short viewport (`720x560`) clamping/scrolling, and click/keyboard dismiss with selectable text.
   - Browser Tray-popover fallback scenario (`notices = tray-popover` with `.speaker-overlay` active) verifying the notice renders in the in-window `top-right` stack cleanly below `.speaker-overlay`.
4. **Repository gates**: `node scripts/check-doc-links.mjs`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.

---

## Non-Goals

- No implementation changes are part of this planning task.
- **Live transcript** keeps its own settings group and controls unchanged; only its collision observer generalizes to all bottom-corner stacks.
- Corner placements do not spawn floating system-wide windows on macOS (settled in Grill Round 1).
- No new speech-synthesis behavior is added for away pickers (existing `whenUnsure === "ask"` speech is preserved unchanged).
- Free-form pixel dragging or per-display coordinate pinning are out of scope for this design.
