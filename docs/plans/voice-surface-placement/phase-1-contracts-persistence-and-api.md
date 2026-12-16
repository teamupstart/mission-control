# Phase 1: Contracts, Persistence, and API

## 1. Outcome and Value

Establish the preview feature flag (`voice-surface-placement`), shared browser-safe placement/classification contracts, durable SQLite `ui.voice.placements` persistence with lossless upgrade migration and downgrade safety, optimistic-concurrency HTTP route (`PUT /api/voice/placements`), `mission_settings` onboarding, backup/restore coverage, and web `uiConfig` mutation client. Once merged, every downstream UI and runtime phase builds on one tested, authoritative contract with zero behavior regression while the preview flag is off.

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites**: Planning session pull request merged to the default branch (publishes `docs/plans/voice-surface-placement/*`).
- **Repository scope**: `mission-control` only.

## 3. Scope and Non-Goals

### In scope
- Register `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` (`stage: "preview"`).
- Define `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, `VoiceSurfacePlacementsSchema`, `VoiceSurfacePlacementsPatchSchema`, `legacyPlacementToSurface`, `surfaceToLegacyPlacement`, `resolvedVoicePlacements`, `voiceCardSurfaceCategory`, and `resolveEffectivePlacement` in `src/shared/voice.ts`.
- Extend `VoiceCardNoticeSchema` in `src/shared/voice-routing.ts` with optional `kind?: "countdown" | "picker"` (default `"countdown"`).
- Add `migrateVoicePlacements`, `setVoicePlacements`, `setVoiceConfirmation` synchronization, and `voiceIndicatorVersion` update in `src/server/ui-config.ts`.
- Add `PUT /api/voice/placements` in `src/server/voice/routes.ts` and preserve backwards-compatible `PUT /api/voice/confirmation`.
- Register `ui.voice.placements.{countdown,notices,picker}` in `src/shared/settings-controls.ts` and `src/server/session-settings-specialized.ts` under the `ui` backup domain.
- Add `api.setVoicePlacements` in `src/web/lib/api.ts` and `updateVoicePlacements` (plus `placements` propagation in `applyVoiceIndicatorSelection` / `commitVoiceSelection`) in `src/web/lib/uiConfig.ts`.
- Add comprehensive unit, migration, HTTP route, backup/restore, and `mission_settings` tests in `test/voice-surface-placement.test.ts`.

### Non-goals
- Do not change `VoiceCardPlacement.tsx` or any Settings UI rendering (Phase 2).
- Do not partition `VoiceCardHost` or alter runtime card positioning, CSS, or Electron windows/notifications (Phase 3).
- Do not modify `docs/voice.md` yet (Phase 3 ships user-facing docs once UI and runtime exist).

## 4. Repository Findings and Inherited Contracts

- `src/shared/feature-flag-registry.ts` owns the `FEATURE_FLAGS` array (`src/shared/feature-flags.ts` imports it). Voice flags live near line 411 (`VOICE_FLAG`, `VOICE_CUSTOM_WORDS_FLAG`, `VOICE_SPOKEN_REPLIES_FLAG`).
- `src/shared/voice.ts` must remain 100% browser-safe (Oxlint bans `node:` imports under `src/shared/`).
- `src/server/ui-config.ts` runs raw-record migrations inside `getUiConfig` (`migrateRetiredLayout`, `migrateHiddenLineDensity`, `migrateGuidedTour`, `migrateOnboarding`) before `UiConfigSchema.parse`. Follow that exact pattern for `migrateVoicePlacements`.
- `src/server/voice/routes.ts` requires request JSON parsing via `parseBody` (`repository/parse-request-body`) and uses `voiceIndicatorVersion` + `writeId` for lost-reply 409 retry on `PUT /api/voice/confirmation`.
- `src/server/session-settings-specialized.ts` registers `ui.voice.confirmation` using `scalarIntent` with `reaffirm: true`.

## 5. File- and Component-Level Implementation Steps

1. **Feature flag & shared voice contracts (`src/shared/voice.ts`, `src/shared/feature-flag-registry.ts`)**:
   - Export `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` from `src/shared/voice.ts`.
   - Register it in `FEATURE_FLAGS` in `src/shared/feature-flag-registry.ts` (`stage: "preview"`, label `"Independent voice surface placement"`, concise description, keywords `["voice", "placement", "countdown", "picker", "errors", "toast", "pill", "corner"]`).
   - Define `VOICE_SURFACE_CATEGORIES = ["countdown", "notices", "picker"] as const` and `VOICE_SURFACE_PLACEMENTS = ["top-left", "top-center", "top-right", "bottom-left", "bottom-right", "tray-popover"] as const`.
   - Define `VoiceSurfacePlacementsSchema` (each key `.default("top-center").catch("top-center")`) and strict `VoiceSurfacePlacementsPatchSchema` (`partial().strict()` requiring at least one key).
   - Extend `VoiceUiConfigSchema` with optional `placements?: VoiceSurfacePlacements` (keep `confirmation` and `indicators` unchanged).
   - Export `legacyPlacementToSurface`, `surfaceToLegacyPlacement`, `resolvedVoicePlacements(voice)`, `voiceCardSurfaceCategory(card)`, and `resolveEffectivePlacement(placement, desktopFloating)`.
2. **Away-notification schema extension (`src/shared/voice-routing.ts`)**:
   - Add `kind: z.enum(["countdown", "picker"]).default("countdown")` (optional on input) to `VoiceCardNoticeSchema`, and allow `remainingMs` to be omitted when `kind === "picker"` (or keep a bounded positive default/union) while keeping all existing countdown payloads valid unchanged.
3. **Daemon persistence & migration (`src/server/ui-config.ts`)**:
   - Add `migrateVoicePlacements(raw)` in `getUiConfig`: when a stored `ui.voice` object exists with `confirmation` and without `placements`, populate `{ countdown, notices, picker }` from `legacyPlacementToSurface(confirmation)`.
   - Update `voiceIndicatorVersion(voice, committed)` to include `resolvedVoicePlacements(voice)` in the version key.
   - Add `setVoicePlacements(patch: Partial<VoiceSurfacePlacements>): UiConfig["voice"]` that merges `patch` onto `resolvedVoicePlacements(current)` and syncs `confirmation` (`allEqual ? surfaceToLegacyPlacement(same) : surfaceToLegacyPlacement(next.countdown)`).
   - Update `setVoiceConfirmation(confirmation)` to also write uniform `placements` derived from `legacyPlacementToSurface(confirmation)`.
   - Ensure `storedVoiceUi()` preserves `placements` on read.
4. **HTTP route (`src/server/voice/routes.ts`)**:
   - Add `PUT /api/voice/placements` using `gate`, `observePlacement`, `limitBody`, and `parseBody`:
     - Return 404 when `!featureEnabled(VOICE_FLAG) || !featureEnabled(VOICE_SURFACE_PLACEMENT_FLAG)`.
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
- **Downgrade**: `ui.voice.confirmation` stays valid (`"pill" | "toast" | "popover"`) on every write, and `.catch("top-center")` prevents unknown future placement values from crashing schema parse.
- **Flag off**: `PUT /api/voice/placements` returns 404; `mission_settings` hides the three new keys; `PUT /api/voice/confirmation` continues working unchanged.

## 7. Tests and Verification Commands

Add `test/voice-surface-placement.test.ts` covering:
- `voiceCardSurfaceCategory` across every `VoiceCard` state (`pending`, `resolving`, `unsure`, `held`, `sent`, `queued`, `cancelled`, `failed`, `not-running`) and every notice/error reason (`not-sent`, `capture-limit`, `focus-notice`, `question-notice`, `form-not-open`, `form-incomplete`, `unaddressed-hold`, `VOICE_RESEND_RULES`, split part `outcome === "held"`).
- `resolveEffectivePlacement` across all 6 positions for `desktopFloating: true` and `desktopFloating: false`.
- `getUiConfig` migration from stored `"pill"`, `"toast"`, and `"popover"`, fresh-install uniform default, downgrade sync of `confirmation`, and unknown-placement `.catch` tolerance.
- `PUT /api/voice/placements` flag gating (404 off, 200 on), partial merge, strict 400 validation, and 409 / `writeId` lost-reply retry; `PUT /api/voice/confirmation` updating all three placements.
- `mission_settings` find/get/set for `ui.voice.placements.*` and `ui` backup/restore round-trip.

Run:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/voice-surface-placement.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/ui-config-store.test.ts
npm run typecheck
npm run lint
npm run konsistent
```

## 8. Merge and Exit Criteria

- All focused unit/contract tests pass (`test/voice-surface-placement.test.ts` and existing voice/ui-config/settings-onboarding tests).
- `npm run typecheck`, `npm run lint`, and `npm run konsistent` pass with zero errors.
- No UI behavior changes when `voice-surface-placement` is off.
- PR merges cleanly to release Phase 2.

## 9. Downstream Handoff

Phases 2 and 3 may rely on and must not break:
- `VOICE_SURFACE_PLACEMENT_FLAG`, `VOICE_SURFACE_CATEGORIES`, `VOICE_SURFACE_PLACEMENTS`, `resolvedVoicePlacements`, `voiceCardSurfaceCategory`, `resolveEffectivePlacement` in `src/shared/voice.ts`.
- `VoiceCardNoticeSchema`'s optional `kind` field in `src/shared/voice-routing.ts`.
- `updateVoicePlacements` and `useUiConfig().voice.placements` in `src/web/lib/uiConfig.ts`.
- `PUT /api/voice/placements` request/response shape and `voiceIndicatorVersion` synchronization.

## 10. Cross-Phase Audit Record

- **Initial audit (Rev 2)**: Confirmed `src/shared/feature-flag-registry.ts` is the real registry owner, `VoiceCardNoticeSchema` lives in `src/shared/voice-routing.ts`, and putting `updateVoicePlacements` + `VoiceCardNoticeSchema` extension in Phase 1 keeps Phases 2 and 3 cleanly decoupled from server/shared schema churn.
- **Rev 3 audit**: No changes required in Phase 1 after moving Option B mock-up to `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.
