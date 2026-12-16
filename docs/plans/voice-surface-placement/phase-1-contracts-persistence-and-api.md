# Phase 1: Contracts, Persistence, and API

## 1. Outcome and Value

Establish the preview feature flag (`voice-surface-placement`, kept unavailable to operators via a pre-release gate until Phase 3's runtime routing lands), strict write vs. lenient read placement schemas, shared browser-safe placement/classification contracts, typed away-notification schema extension (`VoiceCardNoticeSchema`) with a minimal compatibility guard in the existing countdown notification handler, durable SQLite `ui.voice.placements` persistence with lossless upgrade migration and downgrade safety, optimistic-concurrency HTTP route (`PUT /api/voice/placements`), `mission_settings` onboarding, backup/restore coverage, and web `uiConfig` mutation client. Once merged, Phases 2 and 3 build on one tested, authoritative contract while operators see zero unfinished controls or broken countdown notifications.

## 2. Entry Criteria and Direct Dependencies

- **Governing revision**: **Revision 8** (`6c6ca77b-f357-4b49-beac-2d581c965cf0`, explicitly superseding Revisions 3 through 7 under Intent Version 2), consumed from the default branch once this planning PR merges.
- **Direct prerequisites**: Planning session pull request merged to the default branch (publishes `docs/plans/voice-surface-placement/*`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Define `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` and pre-release gate constant `VOICE_SURFACE_PLACEMENT_RELEASED = false` in `src/shared/voice.ts`, and register the flag in `src/shared/feature-flag-registry.ts` (`stage: "preview", optIn: true`).
- Enforce the pre-release operator gate in `src/server/feature-flags/index.ts` and `src/web/components/FeatureFlagsView.tsx`:
  - While `!VOICE_SURFACE_PLACEMENT_RELEASED && process.env.MISSION_VOICE_SURFACE_PLACEMENT_TEST !== "1"`: hide `voice-surface-placement` from **Settings > Feature flags**, force its resolved value to `false`, and refuse operator `applyFeatureFlagIntent` writes for it so no operator can enable independent placements before Phase 3's runtime routing exists.
  - When `process.env.MISSION_VOICE_SURFACE_PLACEMENT_TEST === "1"`: accept `PUT /api/feature-flags` with `{ kind: "flag", id: "voice-surface-placement", enabled: true }` (authenticated with the daemon's token, via `applyFeatureFlagIntent`) and publish `resolved["voice-surface-placement"] = true` over `/api/snapshot` and SSE so Phase 1 HTTP tests and Phase 2 Playwright E2E can enable the preview cleanly before navigating to **Settings > Voice > On screen**.
- Define `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, plain strict `VoiceSurfacePlacementSchema`, strict nonempty write schema `VoiceSurfacePlacementsPatchSchema`, lenient persisted-read schema `VoiceSurfacePlacementsSchema`, `legacyPlacementToSurface`, `surfaceToLegacyPlacement`, `resolvedVoicePlacements`, `voiceCardSurfaceCategory`, and `resolveEffectivePlacement` in `src/shared/voice.ts`.
- Extend `VoiceCardNoticeSchema` in `src/shared/voice-routing.ts` as a typed union (sole schema owner for the away-alert contract: legacy inputs omitting `kind` default to `kind: "countdown"` with required `remainingMs: number`, while `kind: "picker"` omits/does not require `remainingMs`) AND add the minimal compatibility guard (`if (parsed.data.kind !== "countdown") return null;`) in `src/main/voice-card-notification.ts` (`registerVoiceCardNotifications`) so `remainingMs` remains narrowed to `number` and picker notices cannot enter the countdown timer or construct `Cancel`/`Send now` actions until Phase 3 adds picker display/click handling.
- Add `migrateVoicePlacements`, `setVoicePlacements`, `setVoiceConfirmation` synchronization, and `voiceIndicatorVersion` update in `src/server/ui-config.ts`.
- Add `PUT /api/voice/placements` in `src/server/voice/routes.ts` and preserve backwards-compatible `PUT /api/voice/confirmation`.
- Register `ui.voice.placements.{countdown,notices,picker}` in `src/shared/settings-controls.ts` and `src/server/session-settings-specialized.ts` under the `ui` backup domain.
- Add `api.setVoicePlacements` in `src/web/lib/api.ts` and `updateVoicePlacements` (plus `placements` propagation in `applyVoiceIndicatorSelection` / `commitVoiceSelection`) in `src/web/lib/uiConfig.ts`.
- Add comprehensive unit, migration, strict validation, countdown-notification-guard, pre-release-gate, HTTP route, backup/restore, and `mission_settings` tests in `test/voice-surface-placement.test.ts`.

### Non-goals
- Do not expose `voice-surface-placement` to operators yet (Phase 3 removes the pre-release gate on its branch before final verification and releases it upon merge).
- Do not change `VoiceCardPlacement.tsx` or any Settings > Voice > On screen UI rendering (Phase 2).
- Do not partition `VoiceCardHost`, alter runtime card positioning/CSS, or implement picker native notification display/click handling in Electron (Phase 3; Phase 1 only adds the minimal `kind !== "countdown"` compatibility guard in `src/main/voice-card-notification.ts`).
- Do not modify `docs/voice.md` yet (Phase 3 ships user-facing docs once UI and runtime exist).

## 4. Repository Findings and Inherited Contracts

- `src/shared/feature-flag-registry.ts` owns the `FEATURE_FLAGS` array (`src/shared/feature-flags.ts` imports it). Voice flags live near line 411 (`VOICE_FLAG`, `VOICE_CUSTOM_WORDS_FLAG`, `VOICE_SPOKEN_REPLIES_FLAG`).
- `src/server/feature-flags/index.ts` owns `resolveFeatureFlags` caching, `featureEnabled`, and `applyFeatureFlagIntent`; `PUT /api/feature-flags` invokes `applyFeatureFlagIntent`; `src/web/components/FeatureFlagsView.tsx` renders operator toggles.
- `src/shared/voice.ts` must remain 100% browser-safe (Oxlint bans `node:` imports under `src/shared/`) and already separates strict write enums (400 on unknown values) from lenient stored-read schemas (`.default(...).catch(...)`).
- `src/main/voice-card-notification.ts` (`registerVoiceCardNotifications`) parses `VoiceCardNoticeSchema.safeParse(input)` and passes `remainingMs` directly into `Math.min(VOICE_CANCEL_WINDOW_SECONDS.max * 1000, remainingMs)` before constructing `Cancel`/`Send now` notification actions; widening `VoiceCardNoticeSchema` without a `kind !== "countdown"` guard would break type safety and leak picker notices into the countdown timer.
- `src/server/ui-config.ts` runs raw-record migrations inside `getUiConfig` (`migrateRetiredLayout`, `migrateHiddenLineDensity`, `migrateGuidedTour`, `migrateOnboarding`) before `UiConfigSchema.parse`. Follow that exact pattern for `migrateVoicePlacements`.
- `src/server/voice/routes.ts` requires request JSON parsing via `parseBody` (`repository/parse-request-body`) and uses `voiceIndicatorVersion` + `writeId` for lost-reply 409 retry on `PUT /api/voice/confirmation`.
- `src/server/session-settings-specialized.ts` registers `ui.voice.confirmation` using `scalarIntent` with `reaffirm: true`.

## 5. File- and Component-Level Implementation Steps

1. **Feature flag, pre-release operator gate & shared voice contracts (`src/shared/voice.ts`, `src/shared/feature-flag-registry.ts`, `src/server/feature-flags/index.ts`, `src/web/components/FeatureFlagsView.tsx`)**:
   - Export `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` and `VOICE_SURFACE_PLACEMENT_RELEASED = false` from `src/shared/voice.ts`.
   - Register the flag in `FEATURE_FLAGS` in `src/shared/feature-flag-registry.ts` (`stage: "preview", optIn: true`, label `"Independent voice surface placement"`, concise description, keywords `["voice", "placement", "countdown", "picker", "errors", "toast", "pill", "corner"]`).
   - In `src/server/feature-flags/index.ts`, add `voiceSurfacePlacementGateOpen()` returning `VOICE_SURFACE_PLACEMENT_RELEASED || process.env.MISSION_VOICE_SURFACE_PLACEMENT_TEST === "1"`:
     - When `false`: force `resolved[VOICE_SURFACE_PLACEMENT_FLAG] = false` and have `applyFeatureFlagIntent` reject writes targeting `VOICE_SURFACE_PLACEMENT_FLAG` (`{ ok: false, error: "unknown_flag" }`).
     - When `true` (test daemon with `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`): allow `PUT /api/feature-flags` with `{ kind: "flag", id: "voice-surface-placement", enabled: true }` through normal `applyFeatureFlagIntent`, publishing `resolved["voice-surface-placement"] = true` to connected dashboards.
   - In `src/web/components/FeatureFlagsView.tsx`, filter `VOICE_SURFACE_PLACEMENT_FLAG` out of the operator-visible list while `!VOICE_SURFACE_PLACEMENT_RELEASED`.
   - Define `VOICE_SURFACE_CATEGORIES = ["countdown", "notices", "picker"] as const` and `VOICE_SURFACE_PLACEMENTS = ["top-left", "top-center", "top-right", "bottom-left", "bottom-right", "tray-popover"] as const`.
   - Define the strict write enum and strict write patch schema separately from the lenient persisted-read schema:
     - `VoiceSurfacePlacementSchema = z.enum(VOICE_SURFACE_PLACEMENTS)` (no `.default()`, no `.catch()`).
     - `VoiceSurfacePlacementsPatchSchema = z.object({ countdown: VoiceSurfacePlacementSchema.optional(), notices: VoiceSurfacePlacementSchema.optional(), picker: VoiceSurfacePlacementSchema.optional() }).strict().refine((patch) => Object.keys(patch).length > 0, { message: "At least one surface placement is required." })`, strictly rejecting `{}` and invalid values for known keys (`"invalid-zone"`) as HTTP `400`, never coercing them to defaults.
     - `StoredVoiceSurfacePlacementSchema = VoiceSurfacePlacementSchema.default("top-center").catch("top-center")` and `VoiceSurfacePlacementsSchema = z.object({ countdown: StoredVoiceSurfacePlacementSchema, notices: StoredVoiceSurfacePlacementSchema, picker: StoredVoiceSurfacePlacementSchema })` (persisted read schema inside `VoiceUiConfigSchema` only).
   - Extend `VoiceUiConfigSchema` with optional `placements?: VoiceSurfacePlacements` (keep `confirmation` and `indicators` unchanged).
   - Export `legacyPlacementToSurface`, `surfaceToLegacyPlacement`, `resolvedVoicePlacements(voice)`, `voiceCardSurfaceCategory(card)`, and `resolveEffectivePlacement(placement, desktopFloating)`.
2. **Away-notification schema extension & countdown consumer compatibility guard (`src/shared/voice-routing.ts`, `src/main/voice-card-notification.ts`)**:
   - In `src/shared/voice-routing.ts`, define `VoiceCardNoticeSchema` as a typed union covering:
     - `VoiceCountdownNoticeSchema` (`kind: z.literal("countdown").default("countdown")`, existing `id`, `title`, `body`, required `remainingMs`, `scope`), so legacy payloads omitting `kind` parse to `kind: "countdown"` with `remainingMs: number` unchanged; and
     - `VoicePickerNoticeSchema` (`kind: z.literal("picker")`, `id`, `title`, `body`, optional `remainingMs` omitted on picker payloads).
   - In `src/main/voice-card-notification.ts` (`registerVoiceCardNotifications`), immediately after `if (!parsed.success) return null;`, add the minimal compatibility guard `if (parsed.data.kind !== "countdown") return null;` so `parsed.data.remainingMs` is type-safely narrowed to `number`, legacy countdown notifications keep working identically, and `kind: "picker"` payloads cannot enter `Math.min(..., remainingMs)` or display `Cancel`/`Send now` actions until Phase 3 adds picker display and click-to-reveal handling.
3. **Daemon persistence & migration (`src/server/ui-config.ts`)**:
   - Add `migrateVoicePlacements(raw)` in `getUiConfig`: when a stored `ui.voice` object exists with `confirmation` and without `placements`, populate `{ countdown, notices, picker }` from `legacyPlacementToSurface(confirmation)`.
   - Update `voiceIndicatorVersion(voice, committed)` to include `resolvedVoicePlacements(voice)` in the version key.
   - Add `setVoicePlacements(patch: Partial<VoiceSurfacePlacements>): UiConfig["voice"]` that merges `patch` onto `resolvedVoicePlacements(current)` (preserving unmentioned categories) and syncs `confirmation` (`allEqual ? surfaceToLegacyPlacement(same) : surfaceToLegacyPlacement(next.countdown)`).
   - Update `setVoiceConfirmation(confirmation)` to also write uniform `placements` derived from `legacyPlacementToSurface(confirmation)`.
   - Ensure `storedVoiceUi()` preserves `placements` on read.
4. **HTTP route (`src/server/voice/routes.ts`)**:
   - Add `PUT /api/voice/placements` using `gate`, `observePlacement`, `limitBody`, and `parseBody` with `{ placements: VoiceSurfacePlacementsPatchSchema, expectedVersion?: VoiceRevision, writeId?: string }`:
     - Return 404 when `!featureEnabled(VOICE_FLAG) || !featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG)`.
     - Return 400 without modifying saved state when `placements` is `{}` or contains an invalid placement string or unknown key.
     - Check `expectedVersion` against `voiceIndicatorVersion(storedVoiceUi())`, returning 409 with `{ ...current, voiceIndicatorVersion: version, writeId }` on mismatch.
     - Persist via `setVoicePlacements(parsed.data.placements)`, record `lastPlacementWrite`, and return `{ ok: true, ...voice, voiceIndicatorVersion: saved }`.
5. **Settings catalog & `mission_settings` onboarding (`src/shared/settings-controls.ts`, `src/server/session-settings-specialized.ts`, `src/shared/settings-backup-domains.ts`)**:
   - Add three jump entries in `src/shared/settings-controls.ts` (`voice-placement-countdown`, `voice-placement-notices`, `voice-placement-picker`, category `"voice"`, anchor `"voice/confirmation"`, `featureFlag: VOICE_SURFACE_PLACEMENT_FLAG`, `backup: backupDomains("ui")`).
   - Add three `scalarIntent` descriptors in `src/server/session-settings-specialized.ts` for `ui.voice.placements.countdown`, `ui.voice.placements.notices`, and `ui.voice.placements.picker` (gated by `featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG)`, `reaffirm: true`, `choices: () => choices(VOICE_SURFACE_PLACEMENTS)`).
   - Verify backup/restore domain tests include `ui.voice.placements`.
6. **Web API & UI config store (`src/web/lib/api.ts`, `src/web/lib/uiConfig.ts`)**:
   - Add `api.setVoicePlacements(placements, expectedVersion, writeId, signal)` targeting `PUT /api/voice/placements`.
   - Extend `applyVoiceIndicatorSelection`, `commitVoiceSelection`, and `reconcileVoiceIndicators` in `src/web/lib/uiConfig.ts` to keep `current.voice.placements` synchronized from SSE and HTTP snapshots.
   - Add `updateVoicePlacements(patch: Partial<VoiceSurfacePlacements>): Promise<boolean>` mirroring `updateVoicePlacement`'s exact `writeId` lost-reply 409 retry behavior.

## 6. Data, API, Migration, and Compatibility Details

- **Upgrade**: Stored `ui.voice.confirmation === "toast"` migrates cleanly to `{ countdown: "bottom-right", notices: "bottom-right", picker: "bottom-right" }`; `"pill"` -> all `"top-center"`; `"popover"` -> all `"tray-popover"`.
- **Fresh install**: Uniform `"top-center"` for all three categories (matches today's default `"pill"`).
- **Downgrade**: `ui.voice.confirmation` stays valid (`"pill" | "toast" | "popover"`) on every write, and `StoredVoiceSurfacePlacementSchema`'s `.catch("top-center")` prevents unknown future stored values from crashing read-time schema parse while strict `VoiceSurfacePlacementsPatchSchema` rejects invalid writes with HTTP 400.
- **Intermediate notification compatibility**: Between Phase 1 and Phase 3 merges, `registerVoiceCardNotifications` ignores `kind: "picker"` payloads cleanly (`return null`) while keeping all legacy countdown notifications completely intact.
- **Operator safety before Phase 3**: Without `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`, `voice-surface-placement` is hidden from **Settings > Feature flags**, cannot be turned on by operators or `Enable all` / Alpha updates, `PUT /api/voice/placements` returns 404, and `mission_settings` hides `ui.voice.placements.*`.

## 7. Tests and Verification Commands

Add `test/voice-surface-placement.test.ts` covering:
- `voiceCardSurfaceCategory` across every `VoiceCard` state (`pending`, `resolving`, `unsure`, `held`, `sent`, `queued`, `cancelled`, `failed`, `not-running`) and every notice/error reason (`not-sent`, `capture-limit`, `focus-notice`, `question-notice`, `form-not-open`, `form-incomplete`, `unaddressed-hold`, `VOICE_RESEND_RULES`, split part `outcome === "held"`).
- `resolveEffectivePlacement` across all 6 positions for `desktopFloating: true` and `desktopFloating: false`.
- **Strict write validation vs. lenient read schema**: `VoiceSurfacePlacementsPatchSchema` rejects `{}` and `{ countdown: "bogus" }` and unknown keys; `PUT /api/voice/placements` returns HTTP `400` on `{}` and invalid placement values without modifying saved values, and a one-key patch (`{ picker: "bottom-right" }`) preserves the other two groups untouched; persisted-read `VoiceSurfacePlacementsSchema` still `.catch("top-center")`es corrupt stored values on read.
- **Notification schema & countdown handler compatibility**: `VoiceCardNoticeSchema` accepts legacy countdown payloads (omitting `kind`, defaulting to `"countdown"`) and `kind: "picker"` payloads omitting `remainingMs`; direct unit test against `registerVoiceCardNotifications` confirms legacy countdown payloads create the countdown notification with `Cancel`/`Send now` actions while `kind: "picker"` payloads return `null` without constructing a notification, countdown timer, or Send/Cancel actions.
- Pre-release operator gate: without `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`, `featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG)` is `false` even when `enableAll` is true or an override exists, `PUT /api/feature-flags` / `applyFeatureFlagIntent` rejects enabling it, `PUT /api/voice/placements` returns 404, and `mission_settings` hides `ui.voice.placements.*`.
- With `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1`: `PUT /api/feature-flags` with `{ kind: "flag", id: "voice-surface-placement", enabled: true }` succeeds and publishes `resolved["voice-surface-placement"] = true`, `getUiConfig` migrates stored `"pill"`, `"toast"`, and `"popover"`, fresh installs default uniformly to `"top-center"`, downgrade sync preserves `confirmation`, `PUT /api/voice/placements` handles 200/400/409 + `writeId` retry, `PUT /api/voice/confirmation` updates all three placements, `mission_settings` find/get/set works, and `ui` backup/restore round-trips cleanly.

Run:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-surface-placement.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/ui-config-store.test.ts
npm run typecheck
npm run lint
npm run konsistent
```

## 8. Merge and Exit Criteria

- All focused unit/contract tests pass (`test/voice-surface-placement.test.ts` and existing voice/ui-config/settings-onboarding/feature-flag/notification tests).
- `npm run typecheck`, `npm run lint`, and `npm run konsistent` pass with zero errors.
- Operators cannot see or enable `voice-surface-placement` in production builds until Phase 3 removes the pre-release gate and merges to `main`, and existing countdown notifications remain 100% compatible.
- PR merges cleanly to release Phase 2.

## 9. Downstream Handoff

Phases 2 and 3 may rely on and must not break:
- `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_PLACEMENT_RELEASED`, `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, `VoiceSurfacePlacementSchema`, `VoiceSurfacePlacementsPatchSchema`, `resolvedVoicePlacements`, `voiceCardSurfaceCategory`, `resolveEffectivePlacement` in `src/shared/voice.ts`.
- `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` + `PUT /api/feature-flags` (`{ kind: "flag", id: "voice-surface-placement", enabled: true }`) test-only enablement producer in `src/server/feature-flags/index.ts` (consumed by Phase 2 Playwright E2E; removed on the Phase 3 branch before final verification).
- `VoiceCardNoticeSchema` typed union in `src/shared/voice-routing.ts` and the `kind !== "countdown"` compatibility guard in `src/main/voice-card-notification.ts` (Phase 3 replaces the early `return null` for `kind === "picker"` with silent native picker notification display and click-to-reveal).
- `updateVoicePlacements` and `useUiConfig().voice.placements` in `src/web/lib/uiConfig.ts`.
- `PUT /api/voice/placements` request/response shape and `voiceIndicatorVersion` synchronization.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Confirmed `src/shared/feature-flag-registry.ts` is the real registry owner and `VoiceCardNoticeSchema` lives in `src/shared/voice-routing.ts`.
- **Rev 3 audit**: No changes required in Phase 1 after moving Option B mock-up to `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.
- **Rev 4 audit**: Added `VOICE_SURFACE_PLACEMENT_RELEASED = false` + `optIn: true` + `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` pre-release operator gate.
- **Rev 5-6 audits**: Confirmed Phase 1 is the sole owner of `VoiceCardNoticeSchema.kind`; specified `PUT /api/feature-flags` under `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` as the concrete producer Phase 2 Playwright E2E uses.
- **Rev 7-8 audit (Repair Round 3)**: Separated strict `VoiceSurfacePlacementsPatchSchema` (plain `z.enum` + nonempty `.refine`, 400 on `{}` or invalid values without mutating saved state) from lenient persisted-read `VoiceSurfacePlacementsSchema`; added minimal `kind !== "countdown"` compatibility guard + tests in `src/main/voice-card-notification.ts` (`registerVoiceCardNotifications`) so widening `VoiceCardNoticeSchema` stays type-safe and behaviorally compatible between Phase 1 and Phase 3 merges; confirmed zero em dashes.