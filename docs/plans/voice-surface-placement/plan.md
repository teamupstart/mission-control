# Independent Voice Surface Placement

## Governing Revision and Supersession

- **Governing revision**: **Revision 12** of managed plan `6c6ca77b-f357-4b49-beac-2d581c965cf0` and its committed visual reference [mockup-unified-screen-map.html](mockup-unified-screen-map.html) (`docs/plans/voice-surface-placement/mockup-unified-screen-map.html`).
- **Explicit supersession**: Under **Intent Version 3** ("Revision 9 (and any newer approved repair revision) and its committed Option B mock-up govern across Plan Validation repair rounds"), **Revision 12** governs and explicitly supersedes Revisions 3 through 11.
- **Authority & phase handoff**: Authorized by Intent Version 3, Plan Validation v4 Repair Rounds 1-7 (`7aaaa285-a5ae-4c2a-8fd0-0a4bdaf99fe1`), and the operator's standing bundle approval for this task. Because this plan uses repository storage mode, all three scheduled implementation tasks cite checkout-relative Markdown paths (`docs/plans/voice-surface-placement/*.md`, with `planInputs: []` and `planPrerequisites: []`) and wait on this planning PR merge (`dependsOnCurrentSession: true`); upon merge, Phases 1 through 3 consume **Revision 12** and the committed `mockup-unified-screen-map.html` on the default branch.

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
| Intent Version 3 | Governing plan revision across repair rounds | Revision 9 and any newer approved repair revision (**Revision 12**) of `voice-surface-placement` and committed `mockup-unified-screen-map.html` govern, explicitly superseding all earlier revisions. |

---

## Current Architecture Findings

Investigation of the current implementation (`src/web/components/VoiceSettingsPanel.tsx`, `VoiceCardPlacement.tsx`, `VoiceCardHost.tsx`, `VoiceCardView.tsx`, `VoiceFloatingSurface.tsx`, `VoiceIndicators.tsx`, `src/web/App.tsx`, `src/main/voice-windows.ts`, `src/main/voice-card-notification.ts`, `src/main/menu.ts`, `src/main/menu-template.ts`, `src/preload/index.ts`, `src/preload/voice-surface.ts`, `src/web/mission-desktop.d.ts`, `src/shared/feature-flag-registry.ts`, `src/server/feature-flags/index.ts`, `src/shared/voice.ts`, `src/shared/voice-routing.ts`, `src/server/ui-config.ts`, `src/server/voice/routes.ts`, `src/server/residents/manager.ts`) established:

- **Single global surface choice**: `ui.voice.confirmation` (`"pill" | "toast" | "popover"`, default `"pill"`) routes every `VoiceCard` in `VoiceCardHost` to one target: either the `mission-voice-pill` Electron window (`480px`, top center), the `mission-voice-popover` Electron window (`356px`, tray), or the in-dashboard `.voice-card-stack` (`bottom: 12px; right: 12px`, `300px`/`356px`).
- **Strict write vs. lenient read schemas**: `src/shared/voice.ts` keeps strict write schemas (plain `z.enum(...)`, returning HTTP 400 on invalid inputs) separate from lenient persisted-read schemas (`.default(...).catch(...)`).
- **Feature flag registry ownership**: Flag definitions live in `src/shared/feature-flag-registry.ts` (consumed by `src/shared/feature-flags.ts` and `src/server/feature-flags/index.ts`), and `FeatureFlagsView.tsx` renders every registered flag in Settings > Feature flags unless gated.
- **Status-notice offers, verified `Relaunch` idempotency & dual dismissal paths**: In `VoiceCardView.tsx`, required-action controls (`Cancel`, `Send now`, `Open question`, `Cancel message`, `Stop`) call `button(...)` which sets `offersAction = true`, excluding click-dismissal (`dismiss = settled && !offersAction`). Post-outcome offers (`Relaunch <Resident>`, `Start a follow-up task`) call `offer(...)` / `draw(...)` without setting `offersAction`, so those settled notices remain status notices carrying `button.vc-dismiss` alongside their offer button. For **Relaunch**, `VoiceCardView.tsx:125` allocates `requestId` per `target.key` via `launchIds = useRef(new Map<string, string>())`, passes it to `actions.relaunch(target, requestId)` -> `launchResident(profile.id, { ..., requestId, answerWhen: "accepted" })` (`src/web/App.tsx:5747-5753`), and `ResidentManager.launch` (`src/server/residents/manager.ts:746-781`) deduplicates replays via `residentRunIdentityByRequest(input.requestId)` -> `this.replay(...)`. `VoiceCardView.tsx` has TWO distinct dismissal paths for a stopped-resident card: `if (result.ok) dismissCard?.(card.id)` on line 177 when the offer click itself succeeds, AND `if (relaunched) dismissCard?.(card.id)` on lines 137-140 whenever `actions.roster` reports `state === "running"` externally.
- **Single desktop focus hook**: `setVoiceConfirmationFocus` in `src/main/menu.ts` registers one floating window callback at a time for `⌘⌥V` (**View > Focus Voice Confirmation**). Electron desktop builds without `floating-windows` capability (where `desktopFloating === false`) still have the Electron menu shortcut and render `top-center` as `{ kind: "in-window", zone: "top-center" }` inside the main dashboard window. Any new preload methods added in `src/preload/index.ts` must be declared optional (`?`) in `src/web/mission-desktop.d.ts` for partial-update safety.
- **Hardcoded mute error overlay**: `.vi-window-feedback` in `VoiceIndicators.tsx` is hardcoded at `top: calc(var(--topbar-h, 0px) + 4px); right: 8px; z-index: 11` and can fire from `VoiceWindowProvider` even when `voiceCards` is empty.
- **Bottom-right-only transcript collision**: `useTranscriptClearsToasts` in `VoiceIndicators.tsx` observes a single `.voice-card-stack` element to set `--vt-lift` and `--voice-stack-max`.
- **Away alerts**: `VoiceCardHost.tsx` + `src/main/voice-card-notification.ts` (`registerVoiceCardNotifications`) currently parse `VoiceCardNoticeSchema`, pass `remainingMs` straight into `Math.min(VOICE_CANCEL_WINDOW_SECONDS.max * 1000, remainingMs)`, and fire countdown notifications with `Cancel`/`Send now` actions, whereas `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) already speak candidate names aloud independently of window focus or notification settings.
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
    A_Mute["Standalone Mute-failure alert (activates notices target)"] --> A_Router
    A_Router -->|"Desktop: top-center"| A_Pill["Floating Pill Window (480px, compact pills + expandable error cards)"]
    A_Router -->|"Desktop: tray-popover"| A_Pop["Floating Tray Popover (356px, under menu bar)"]
    A_Router -->|"All 5 in-window zones (4 corners + Top center)"| A_Win["In-Window Stacks (overlay-aware height budget + ultra-short consolidated scrollable lane)"]
    A_Router -->|"Corner picker/held while unfocused & notifications enabled/granted"| A_Notif["Silent Native Notification (Phase 1 schema + countdown guard, Phase 3 picker runtime; click reveals window); existing Ask-aloud preserved"]
    A_Pill & A_Pop & A_Win --> A_Focus["Cross-Window Focus Coordinator (Cmd+Opt+V priority across pill, popover, and all 5 dashboard in-window zones)"]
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
- **Strict write schema vs. lenient persisted-read schema**:
  - `VoiceSurfacePlacementSchema = z.enum(VOICE_SURFACE_PLACEMENTS)` (strict enum, no `.default()` or `.catch()`).
  - `VoiceSurfacePlacementsPatchSchema = z.object({ countdown: VoiceSurfacePlacementSchema.optional(), notices: VoiceSurfacePlacementSchema.optional(), picker: VoiceSurfacePlacementSchema.optional() }).strict().refine((patch) => Object.keys(patch).length > 0, { message: "At least one surface placement is required." })`, strictly rejecting `{}` and invalid placement values with HTTP `400` without mutating saved state, while accepting 1-to-3 valid keys.
  - `VoiceSurfacePlacementsSchema` (persisted read schema inside `VoiceUiConfigSchema`) applies `.default("top-center").catch("top-center")` per field so unknown future stored values degrade safely on read without crashing startup.
- Legacy mapping helpers:
  - `legacyPlacementToSurface(p: VoiceConfirmationPlacement): VoiceSurfacePlacement`: `"pill" -> "top-center"`, `"toast" -> "bottom-right"`, `"popover" -> "tray-popover"`.
  - `surfaceToLegacyPlacement(p: VoiceSurfacePlacement): VoiceConfirmationPlacement`: `"top-center" -> "pill"`, `"tray-popover" -> "popover"`, any corner -> `"toast"`.
- Pure card classifier `voiceCardSurfaceCategory(card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates">): VoiceSurfaceCategory`:
  - **`picker`**: `card.state === "unsure"`, `card.state === "resolving"`, `card.state === "held"`, or `card.parts.some((p) => p.outcome === "held")`.
  - **`notices`**: `card.state === "failed"`, `card.state === "not-running"`, or `card.state === "cancelled"` with a notice/error reason (`"not-sent"`, `"capture-limit"`, `"focus-notice"`, `"question-notice"`, `"form-not-open"`, `"form-incomplete"`, `"unaddressed-hold"` with empty `candidates`, or any `VOICE_RESEND_RULES` entry).
  - **`countdown`**: `card.state === "pending"` (single, split, mention, voice-answer, inbox-action) and settled delivery receipts (`"sent"`, `"queued"`, and user-cancelled `"cancelled"` not matching notice reasons).
- Pure target resolver `resolveEffectivePlacement(placement: VoiceSurfacePlacement, desktopFloating: boolean)`:
  - When `desktopFloating === true`: `"top-center"` -> `{ kind: "floating", surface: "pill" }`; `"tray-popover"` -> `{ kind: "floating", surface: "popover" }`; all four corners -> `{ kind: "in-window", zone: corner }`.
  - When `desktopFloating === false` (browsers and non-floating desktop shells): `"top-center"` -> `{ kind: "in-window", zone: "top-center" }`; `"tray-popover"` -> `{ kind: "in-window", zone: "top-right" }`; all four corners -> `{ kind: "in-window", zone: corner }`.

### 2. Persisted Schema, Migration, and Downgrade Safety (`src/shared/voice.ts`, `src/server/ui-config.ts`)

- Extend `VoiceUiConfigSchema` with optional `placements` (`VoiceSurfacePlacementsSchema`) and add `resolvedVoicePlacements(voice: VoiceUiConfig): VoiceSurfacePlacements` deriving uniform placements from `legacyPlacementToSurface(voice.confirmation)` when `voice.placements` is absent.
- **Upgrade migration (`migrateVoicePlacements` in `src/server/ui-config.ts`)**:
  - Runs in `getUiConfig` alongside `migrateRetiredLayout` / `migrateGuidedTour`: if a stored `ui.voice` record has `confirmation` and no `placements`, populate all three `placements` keys from `legacyPlacementToSurface(confirmation)`.
  - Brand-new profiles without stored `ui` config resolve to `{ countdown: "top-center", notices: "top-center", picker: "top-center" }`.
- **Downgrade & backward compatibility**:
  - Keep `ui.voice.confirmation` synchronized on writes (`surfaceToLegacyPlacement(placements.countdown)` when split, or the exact matching legacy value when all three match) so older builds open cleanly on downgrade.
  - Extend `voiceIndicatorVersion` in `src/server/ui-config.ts` to include `voice.placements` so optimistic revision concurrency covers both endpoints.

### 3. HTTP Routes & Setting Onboarding (`src/server/voice/routes.ts`, `src/shared/settings-controls.ts`, `src/server/session-settings-specialized.ts`)

- Add `PUT /api/voice/placements` gated by `VOICE_FLAG` and `VOICE_SURFACE_PLACEMENT_FLAG`:
  - Validates `{ placements: VoiceSurfacePlacementsPatchSchema, expectedVersion?: VoiceRevision, writeId?: string }` via `parseBody` (returning HTTP `400` on `{}` or invalid placement values without changing saved state).
  - Preserves 409 conflict / `writeId` lost-reply recovery matching `PUT /api/voice/confirmation`.
  - Merges only provided keys into `ui.voice.placements` (preserving unmentioned groups) and syncs `ui.voice.confirmation`.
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
3. **Shared Screen-Zone Map (Desktop & Browser-Accurate)**: scaled desktop + window visual diagram showing the macOS menu bar with **Tray popover**, a 3x3 window grid (`Top left`, `Top center`, `Top right`, workspace watermark, `Bottom left`, `Status line`, `Bottom right`), color-coded chips for all three surfaces, and live dimmed ghost landmarks (`Live transcript`, `Speaker overlay`, `Floating mic button`, `Status line`).
   - Place each chip using `resolveEffectivePlacement(placements[category], desktopFloating)`: on macOS Desktop (`desktopFloating === true`), `top-center` and `tray-popover` chips render in the floating Top center and Tray popover zones; in browsers or non-floating shells (`desktopFloating === false`), saved `"top-center"` renders in the in-window `Top center` cell (below top bar) and saved `"tray-popover"` renders in the in-window `Top right` cell (below the `Speaker overlay` ghost, badged `From Tray popover`) while the dimmed menu-bar tray slot shows `Tray popover · browser -> Top right` with no live chip.
   - Its dynamic `role="img"` accessible summary states the exact effective location and stacking order (desktop split: `"Preview map: Send countdown and Errors at Top center floating; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."`; browser with Tray fallback: `"Preview map (browser): Send countdown at Top center inside window; Errors (saved as Tray popover) at Top right inside window below Speaker overlay; Recipient picker anchored at Bottom right inside window with Live transcript lifted above it."`).
4. **Three Native `.kb-row` Controls**: color-dot label, one-line description, inline scope badge, and a `<select className="settings-select">` preserving exact saved `<option value="...">` strings (`"top-center"`, `"tray-popover"`, `"top-left"`, `"top-right"`, `"bottom-left"`, `"bottom-right"`) while adapting `<optgroup>` labels, option captions, and scope badges to `desktopFloating`:
   - `desktopFloating === true`: `<optgroup label="Floats over all apps (macOS)">` (`Top center (pill)` / `(compact)` / `(card)`, `Tray popover`) + `<optgroup label="Inside Mission Control">` (`Top left`, `Top right`, `Bottom left`, `Bottom right`), badges `Floats` vs `In window`.
   - `desktopFloating === false`: `<optgroup label="Inside Mission Control (desktop floating options)">` (`Top center (in window, below top bar)`, `Tray popover (renders at Top right in browser)`) + `<optgroup label="Inside Mission Control">` (`Top left`, `Top right`, `Bottom left`, `Bottom right`), badges `In window (browser)` for `top-center` and `Top right (browser fallback)` for `tray-popover`.
5. **Contextual Stacking & Fallback Callouts**: concise inline notes describing active collisions (for example, Live transcript lifting above Bottom right), exact macOS away-notification conditions (on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you for corner pickers and held cards without stealing focus, while existing Ask-aloud speech still plays when enabled even if notifications are off), and browser fallback behavior.
6. **Failed-Save State & Keyboard Recovery**: keep `committedPlacements` (server-confirmed state) separate from `failedSave` (`{ surface, targetPlacements, targetLabel, message } | null`). When `updateVoicePlacements` fails or times out, revert the `<select>` and Screen-Zone Map preview to `committedPlacements` (so unsaved state is never misrepresented and re-selecting the failed option still fires `onChange`) and render an inline `role="alert"` region directly below the affected control containing the failure message plus keyboard-focusable **Retry** (re-submitting `targetPlacements`) and **Dismiss** buttons.

---

## Runtime Positioning, Visual Shapes, Overlaps, and Accessibility

1. **Partitioned Card Mounting, Standalone Mute-Failure Target Activation & Lifted Operation Store (`src/web/App.tsx`, `VoiceCardHost.tsx`, `VoiceFloatingSurface.tsx`)**:
   - Compute resolved targets for `countdown`, `notices`, and `picker` via `resolveEffectivePlacement`. A target (`"floating-pill"`, `"floating-popover"`, or `"in-window:<zone>"`) is active (mounting its `<VoiceCardHost>` and warming/showing its floating surface on desktop if floating) whenever **either** (a) at least one card in `voiceCards` maps to that target, **or** (b) `target === noticesTarget` AND a standalone mute-failure alert (`VoiceWindowProvider`'s `failure` state) is active. Same-target categories merge into one host/window; dismissing a standalone mute failure when no cards remain tears down the `notices` target cleanly.
   - Lift both per-card operation state (`busy`, `actionFeedback`, `lastAttempt`, `retryTimer`, keyed by `card.id`) AND per-target `launchIds` (`Map<string, string>` keyed by `card.id` -> `target.key`, preserving `VoiceCardView.tsx:125`'s `Relaunch` idempotency scope) into `useVoiceCardOperations` above the partitioned hosts, releasing entries only when `card.id` is evicted from `voiceCards`. Moving a live card between hosts (or into/out of the ultra-short consolidated lane) mid-flight preserves `busy`, applies the resolving response once on the destination host, and reuses the exact same `requestId` (`launchIds.get(target.key)`) across a lost-reply retry of `Relaunch` (`launchResident` -> `ResidentManager.launch`'s `residentRunIdentityByRequest` deduplication).
2. **Top-Center Compact vs. Expanded Error Shape (`VoiceCardView.tsx`, `voice-cards.css`)**: short settled errors/notices and mute-failure alerts render as compact horizontal pills/bars at Top center, expanding cleanly to `min(356px, calc(100vw - 24px))` cards when preserved transcript words, `Relaunch` / `Start a follow-up task` offers, or multi-part details need room. Route `.vi-window-feedback` mute-failure alerts into the `notices` target (including when `voiceCards` is empty), keeping `role="alert"` and `Dismiss`, while transient `"Muting voice…"` live status stays non-dismissible.
3. **Unified Away-Alert Contract**:
   - **Schema & countdown compatibility guard owner (Phase 1)**: extend `VoiceCardNoticeSchema` in `src/shared/voice-routing.ts` as a typed union where legacy inputs omitting `kind` default to `kind: "countdown"` with required `remainingMs: number`, while `kind: "picker"` allows `remainingMs` to be omitted; add the minimal compatibility guard (`if (parsed.data.kind !== "countdown") return null;`) in `src/main/voice-card-notification.ts` (`registerVoiceCardNotifications`) so `remainingMs` stays narrowed to `number` and picker payloads cannot enter the countdown timer or construct `Cancel`/`Send now` actions before Phase 3 lands.
   - **Picker display, renderer trigger & verification owner (Phase 3)**: in `VoiceCardHost.tsx` and `src/main/voice-card-notification.ts`, when a corner-placed `unsure` or `held` card opens on macOS Desktop while `!document.hasFocus()` AND Mission Control desktop notifications are enabled and granted, display a silent native macOS notification (click reveals Mission Control without stealing focus beforehand; dismisses on resolution or window focus).
   - **Existing behavior preserved (no new speech implementation)**: existing `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) remain unchanged and continue playing aloud when enabled regardless of corner placement, window focus, or whether desktop notifications are disabled; Phase 3 tests confirm disabling desktop notifications suppresses the native notification while leaving Ask-aloud playback intact.
4. **Overlapping Surfaces, Overlay-Aware Height Budget & Ultra-Short Consolidated Lane Fallback (`voice-cards.css`, `VoiceIndicators.tsx`)**:
   - **Fixed-overlay clearance**: top zones clear topbar and edge light; Top right clears `.speaker-overlay` and `.settings-voice[data-settled]`; Bottom left clears `.vi-status-line` and `.vi-floating`; generalized `useTranscriptClearsToasts` observes all bottom-anchored stacks and lifts Live transcript (`--vt-lift`) above corner-anchored cards within the remaining safe band.
   - **Overlay-aware unified viewport height budgeting + column-anchored ultra-short consolidated scrollable lane (`useVoiceStackCollisions`)**: measure active in-window stacks AND fixed overlays in viewport coordinates (`y = 0` at top, increasing downward) inside `useLayoutEffect` / `ResizeObserver`, using `MIN_STACK_HEIGHT = 72` (minimum height for an operable card header + action control inside a scrollport) and an `8px`-padded horizontal conflict test (`a.left < b.right + 8 && b.left < a.right + 8`):
     - Group stacks into connected horizontal conflict columns under that `8px`-padded horizontal relation so distinct columns' horizontal bounding spans `[columnLeft, columnRight]` are pairwise separated by at least `8px`. For each conflict column of `N_total = N_top + N_bottom` stacks, compute the column's overlay-cleared vertical bounds `[columnTop, columnBottom]` (`columnTop = max(safeTop, max_{top}(baseTop_i))`, `columnBottom = min(safeBottom, min_{bottom}(baseBottom_i))`, `columnUsableHeight = max(0, columnBottom - columnTop)`) and the minimum height required for separate non-overlapping stacks: `requiredForSeparate = N_total * MIN_STACK_HEIGHT + 8 * max(0, N_total - 1)`.
     - **Separate-stacks mode (`columnUsableHeight >= requiredForSeparate`)**: every stack is guaranteed at least `MIN_STACK_HEIGHT` (`>= 72px`, never `0px`). With `avail = columnUsableHeight - 8 * max(0, N_total - 1) >= N_total * MIN_STACK_HEIGHT`, assign each stack `i` a floor `min(110px, floor(avail / N_total))` (`>= 72px`) and distribute remaining height proportionally to stacks exceeding the floor (favoring `countdown > picker > notices`), producing scrollable `--voice-stack-max-h` caps whose budgeted heights strictly satisfy `sum(h_i) + 8 * max(0, N_total - 1) <= columnUsableHeight`. Recompute top-down (`columnTop`, `max_{j < i}(top_j + h_j) + 8`) and bottom-up (`columnBottom`, `min_{j < i}(bottom_j - h_j) - 8`) anchors atomically strictly inside `[columnTop, columnBottom]`.
     - **Column-anchored ultra-short consolidated-lane fallback (`columnUsableHeight < requiredForSeparate`)**: whenever fixed overlays and/or an ultra-short viewport leave too little space for `N_total` separate `>= 72px` stacks, never budget zero-height stacks and never recenter a side column into a neighboring stack. Instead, collapse that conflict column into **one single scrollable in-window container** (`.voice-card-stack[data-compact-lane="true"]`) anchored strictly within that column's own horizontal bounding span `[columnLeft, columnRight]`: `laneWidth = min(max_{i in column}(width_i), columnRight - columnLeft, viewportWidth - 24)` and `laneLeft = clamp(round(columnLeft + (columnRight - columnLeft - laneWidth) / 2), columnLeft, columnRight - laneWidth)`, spanning `[safeTop, safeBottom]` with `max-block-size: min(calc(100vh - 16px), max(72px, safeBottom - safeTop))` (`overflow-y: auto; overscroll-behavior: contain`, layered above passive overlays `.speaker-overlay` and `.vi-floating` within its own horizontal span). Because `[laneLeft, laneLeft + laneWidth]` is a subset of `[columnLeft, columnRight]`, a collapsed side column stays horizontally separated by at least `8px` from any neighboring independent stack (and a post-collapse fixed-point guard merges any two columns whose measured lane width later comes within `8px` horizontally of another column). Inside the lane, render every active card (and any active standalone mute-failure alert) in strict priority order (`countdown` -> `picker` -> `notices`), retaining lifted `useVoiceCardOperations` state and `launchIds` by `card.id`; both the lane and any neighboring independent stack stay completely unobstructed and operable by pointer and keyboard (`Tab` / `Enter` / `⌘⌥V` with `scrollIntoView({ block: "nearest" })`). As soon as the viewport grows or overlays close so `columnUsableHeight >= requiredForSeparate + 16`, independent stacks automatically restore with zero state loss.
5. **Cross-Window Keyboard Focus & Accessibility (`src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts`, `src/web/App.tsx`)**:
   - **Shortcut-capable shells & in-window `Top center` coverage**: `⌘⌥V` (**View > Focus Voice Confirmation**) is an Electron application menu shortcut active on all Electron desktop shells, including non-floating Electron shells (such as non-macOS desktop builds or desktop sessions where `voiceCapable(voice, "floating-windows")` is false) where `"top-center"` resolves to `{ kind: "in-window", zone: "top-center" }` and `"tray-popover"` resolves to `{ kind: "in-window", zone: "top-right" }` inside the main `dashboard` window. Replace the single `focusVoiceConfirmation` callback with a priority coordinator across `floating-pill`, `floating-popover`, and `dashboard` (**all five in-window zones**: `top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-right`, plus the consolidated lane when active). Browser shells have no Electron menu accelerator and reach all in-window stacks (including `in-window:top-center` and the consolidated lane) via standard DOM `Tab` order.
   - Select the winning card and its exact initial focus control in strict priority order:
     1. **Active `pending` countdown** -> `button.vc-cancel:enabled` (`Cancel`)
     2. **Open `unsure` recipient picker** -> first enabled candidate row (`button.vc-roster:enabled`) or `button.vc-cancel:enabled` (`Cancel`)
     3. **Active `held` card** -> first enabled action (`Open question` / `Cancel message` via `button:enabled`)
     4. **Settled status notice** (including stopped-agent notices offering `Relaunch` or `Start a follow-up task`, which use `offer(...)` without setting `offersAction = true` and therefore retain `button.vc-dismiss`) -> `button.vc-dismiss` first (with `Tab` reaching `Relaunch`, `Start a follow-up task`, or `Recently heard`), falling back to `button:enabled ?? card` for any settled card that omits `vc-dismiss`.
   - Preserve the single shared `dismissible = settled && !offersAction` rule across all placements, selectable drag-safe text, deduplicated polite countdown announcements, and `prefers-reduced-motion`.

---

## Implementation Scope and File Map

| Layer | Files | Responsibilities |
| --- | --- | --- |
| Shared contracts & flags | `src/shared/feature-flag-registry.ts`, `src/shared/voice.ts`, `src/shared/voice-routing.ts`, `src/shared/settings-controls.ts`, `src/shared/settings-backup-domains.ts` | `voice-surface-placement` flag + pre-release gate constant (removed on Phase 3 branch before final verification), strict write schema (`VoiceSurfacePlacementsPatchSchema`) vs. lenient read schema, `voiceCardSurfaceCategory`, `resolveEffectivePlacement`, legacy conversion helpers, away-notification `VoiceCardNoticeSchema` typed union (Phase 1), searchable setting definitions |
| Daemon persistence, flags & API | `src/server/feature-flags/index.ts`, `src/server/ui-config.ts`, `src/server/voice/routes.ts`, `src/server/session-settings-specialized.ts` | Pre-release test-only env gate accepting `PUT /api/feature-flags` when `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` (removed on Phase 3 branch), `migrateVoicePlacements`, `setVoicePlacements`, `PUT /api/voice/placements`, backwards-compatible `PUT /api/voice/confirmation`, `voiceIndicatorVersion` update, `mission_settings` bindings |
| Electron shell | `src/main/menu.ts`, `src/main/menu-template.ts`, `src/main/voice-windows.ts`, `src/main/voice-card-notification.ts`, `src/preload/voice-surface.ts`, `src/preload/index.ts`, `src/web/mission-desktop.d.ts` | Phase 1: minimal `kind !== "countdown"` compatibility guard in `registerVoiceCardNotifications`. Phase 3: multi-host `⌘⌥V` priority focus coordinator (covering `floating-pill`, `floating-popover`, and `dashboard` across all 5 in-window zones including `in-window:top-center`), away-mode picker silent native notification (`click` reveals window without stealing focus beforehand) |
| Web state & Settings UI | `src/web/lib/uiConfig.ts`, `src/web/lib/api.ts`, `src/web/components/FeatureFlagsView.tsx`, `src/web/components/VoiceCardPlacement.tsx`, `src/web/components/VoiceSettingsPanel.tsx` | Pre-release hide guard in `FeatureFlagsView` (removed on Phase 3 branch), `updateVoicePlacements` optimistic revision client, Option B Shared Screen-Zone Map (effective browser placements & labels) + 3 `.kb-row` selects + live ghost landmarks + contextual stacking/away/fallback notes + keyboard-accessible failed-save Retry/Dismiss recovery |
| Web runtime positioning | `src/web/App.tsx`, `src/web/components/VoiceCardHost.tsx`, `src/web/components/VoiceCardView.tsx`, `src/web/components/VoiceFloatingSurface.tsx`, `src/web/components/VoiceIndicators.tsx`, `src/web/voice-cards.css`, `src/web/styles.css` | Partitioned host rendering across floating windows & in-window zones (including standalone mute-failure activation of `notices`), lifted `useVoiceCardOperations` store (`busy`/feedback/retry + per-target `launchIds`) keyed by `card.id`, compact-vs-expanded Top-center error shape, routed mute-failure alerts, generalized overlay clearance, and `useVoiceStackCollisions` overlay-aware height budget + ultra-short consolidated scrollable lane fallback |
| Documentation & tests | `docs/voice.md`, `test/voice-surface-placement.test.ts`, `test/voice-card-placement-ui.test.ts`, `e2e/specs/voice-surface-placement.spec.ts` | Updated Voice docs, unit & static markup tests (including Phase 1 strict 400 validation & countdown notification guard), Electron geometry/focus/away-notification tests (including `in-window:top-center` focus), Playwright E2E spec covering Settings (browser effective preview + failed-save keyboard retry), split placement + standalone mute-failure alert, browser Tray-popover fallback, overlay-aware height-budgeted reflow & column-anchored ultra-short consolidated lane (C1-C7), and host-move `Relaunch` idempotency + isolated roster-driven auto-dismissal (D1-D3) |

---

## Verification Plan

1. **Focused unit & contract tests** (`node --test --import ./test/setup-state.mjs --import tsx ...`): card classification, desktop vs. browser resolver, strict write validation (`{}` and invalid placements -> 400 without mutating saved state; 1-key patch preserves other two groups), `VoiceCardNoticeSchema` + `registerVoiceCardNotifications` compatibility guard (legacy countdown payloads succeed; `kind: "picker"` returns `null` in Phase 1), migration & downgrade sync, pre-release gate (Phases 1-2) and released opt-in preview assertions (Phase 3), 409/retry concurrency, backup/restore, `mission_settings`, Option B static rendering (desktop vs. browser `<optgroup>` labels, effective map chips, browser `aria-label`, exact away-alert copy, failed-save Retry/Dismiss markup), `⌘⌥V` control focus priority across `floating-pill`, `floating-popover`, and `dashboard` (including `in-window:top-center` and settled notices offering `Relaunch`), and disabling notifications preserving Ask-aloud speech.
2. **Electron shell test** (`npm run test:electron` scoped): simultaneous floating Top center + in-window Bottom right geometry; `⌘⌥V` focusing the highest-priority card across windows (including settled `Relaunch` notice `Dismiss` -> `Tab` -> `Relaunch`) AND a non-floating desktop shell case (`desktopFloating === false`) where a card sits in `in-window:top-center` and `⌘⌥V` reveals the main dashboard window and focuses its winning control; away-mode silent picker notification click-to-reveal when notifications are enabled/granted; and confirmation that disabling notifications suppresses the native notification while leaving existing `whenUnsure === "ask"` spoken prompts intact.
3. **Playwright E2E spec** (`e2e/specs/voice-surface-placement.spec.ts` after `npm run build`, zero model tokens, zero `data-testid`):
   - **Settings, browser effective preview & failed-save keyboard recovery (Phase 2, updated on Phase 3 branch)**: Option B flow + browser `<optgroup>` labels, effective Screen-Zone Map chip placement (`tray-popover` chip in `Top right` below `Speaker overlay`, saved value preserved as `"tray-popover"`), browser `aria-label`, exact away-alert eligibility copy, failed `PUT /api/voice/placements` HTTP 500 reverting `<select>` to committed value, inline `role="alert"`, keyboard Tab -> `Enter` on **Retry** succeeding and persisting across reload + Reset.
   - **Scenario A (Split placement, overlay collisions & standalone mute-failure activation)**: `countdown = top-center`, `notices = top-center`, `picker = bottom-right` verifying Top-center countdown/receipt/compact-error stack, expanded stopped-agent card, Bottom-right picker below lifted Live transcript, narrow/short viewport (`720x560`) clamping/scrolling, and click/keyboard dismiss; plus a standalone mute-failure check with **zero active `voiceCards`** verifying the configured `notices` target activates on its own with `role="alert"` and a reachable `Dismiss` control.
   - **Scenario B (Browser Tray-popover fallback)**: `notices = tray-popover` with `.speaker-overlay` active verifying the notice renders in the in-window `top-right` stack cleanly below `.speaker-overlay`.
   - **Scenario C (Overlay-aware height budgeting & column-anchored ultra-short consolidated lane across 7 sub-cases)**:
     - **C1**: Overflowing same-edge top stacks (bottom empty) at `480x420`.
     - **C2**: Unequal bottom-edge stacks at `480x800` (`.vi-floating` active, zero overlap via `min(higher.top)`).
     - **C3**: Opposing-edge narrow, short viewport at `480x420`.
     - **C4**: Mixed 2-same-edge + 1-opposing-edge narrow, short viewport at `480x420`.
     - **C5**: Active fixed overlays (`.speaker-overlay` + `.vi-floating`) combined with competing stacks in a short viewport (`480x420`) where `columnUsableHeight >= requiredForSeparate`, verifying overlay-deducted budgeting preserves `>= 8px` clearance from overlays and sibling stacks with pointer + keyboard reachability.
     - **C6 (Single-column ultra-short consolidated scrollable lane fallback)**: Ultra-short narrow viewport (`480x240`) with `.speaker-overlay` and `.vi-floating` active alongside 3 competing surfaces (`countdown`, `notices`, `picker`) where `columnUsableHeight < N_total * 72 + 8 * (N_total - 1)`, asserting the consolidated lane (`[data-compact-lane="true"]`) mounts with operable non-zero height (`>= 72px`, strictly within viewport), displays all active surfaces in priority order (`countdown` -> `picker` -> `notices`) with scrollable pointer + keyboard (`Tab` + `Enter`) reachability for each surface, and restores independent stacks cleanly when resized back to `1280x800`.
     - **C7 (Side-column compact lane beside an independent neighboring stack, at `720x220`)**: Short medium-width viewport (`720x220`) with `.vi-floating` active (bottom-left), `countdown = top-left`, `notices = bottom-left`, and `picker = bottom-right` (a layout where globally centering the left lane would overlap the `bottom-right` picker), asserting the left column collapses into a left-anchored `[data-compact-lane="true"]` staying strictly inside `[columnLeft, columnRight]` (`lane.right + 8 <= pickerStack.left`), the `bottom-right` picker remains an independent stack with zero 2D overlap, interactive controls in both the compact lane and the neighboring picker are operable by pointer and keyboard (`Tab` + `Enter`), and resizing to `1280x800` restores all 3 independent stacks cleanly.
   - **Scenario D (Host-move `Relaunch` idempotency, isolated roster-driven auto-dismissal & delayed success across 3 sub-cases)**:
     - **D1**: Lost-reply `Relaunch` retry across host move sending identical `requestId` (`id1`) to real `POST /api/residents/:id/launch` (`ResidentManager.launch` `residentRunIdentityByRequest` replay), recording exactly one daemon run.
     - **D2**: Isolated roster-driven auto-dismissal on a moved card without clicking **Relaunch** (so `VoiceCardView.tsx:177`'s `if (result.ok)` path never runs), asserting the card is visibly mounted immediately before an external daemon launch and disappears solely due to `VoiceCardView.tsx:137-140` when `voice_roster` transitions to `state: "running"`.
     - **D3**: Delayed-success `Relaunch` across host move applying once without stale unmount errors.
4. **Repository gates**: `node scripts/check-doc-links.mjs`, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`.

---

## Non-Goals

- No implementation changes are part of this planning task.
- **Live transcript** keeps its own settings group and controls unchanged; only its collision observer generalizes to all bottom-corner stacks.
- Corner placements do not spawn floating system-wide windows on macOS (settled in Grill Round 1).
- No new speech-synthesis behavior is added for away pickers (existing `whenUnsure === "ask"` speech is preserved unchanged).
- Free-form pixel dragging or per-display coordinate pinning are out of scope for this design.