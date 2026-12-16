# Phased Implementation Plan: Independent Voice Surface Placement

## Governing Revision, Source Plan, and Adopted Decisions

- **Governing revision**: **Revision 17** of managed plan `6c6ca77b-f357-4b49-beac-2d581c965cf0` and committed [mockup-unified-screen-map.html](mockup-unified-screen-map.html). Under **Intent Version 3** ("Revision 9 (and any newer approved repair revision) and its committed Option B mock-up govern across Plan Validation repair rounds"), **Revision 17** governs and explicitly supersedes Revisions 3 through 16, authorized by Plan Validation v4 Repair Rounds 1-11 and the operator's standing bundle approval. Because this plan uses repository storage mode, scheduled phase tasks carry checkout-relative Markdown paths (`docs/plans/voice-surface-placement/*.md`, `planInputs: []`, `planPrerequisites: []`) gated by `dependsOnCurrentSession: true`, so upon PR merge all three phases consume **Revision 17** on the default branch.
- **Source plan**: [plan.md](plan.md)
- **Selected mock-up (committed alongside plan)**: Option B - Shared Screen-Zone Map + Native Setting Rows ([mockup-unified-screen-map.html](mockup-unified-screen-map.html))
- **Adopted human decisions**:
  - 3 independent groups: `countdown` (Send countdown & receipts), `notices` (Errors & small notices + standalone mute-failure alerts), `picker` (Recipient picker & larger cards + Held cards).
  - 6 positions per group: `top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-right`, `tray-popover`.
  - macOS desktop floating scope: only `top-center` (pill window) and `tray-popover` float system-wide; all four corners stay inside the Mission Control window.
  - Corner-placed recipient picker / held cards while Mission Control is unfocused (unified away-alert contract): stay in-window without stealing focus; on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you without stealing focus (click reveals window; schema + countdown compatibility guard owned by Phase 1, picker runtime/Electron handler owned by Phase 3); existing `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) remain unchanged and continue playing when enabled, even if desktop notifications are off.
  - Errors & small notices at `top-center`: compact horizontal pill/bar style for short errors/notices, automatically expanding to a card when preserved words, `Relaunch` / `Start a follow-up task` offers, or multi-part details need room.
  - Browser / non-floating fallback: `top-center` renders inside the window below the top bar; `tray-popover` falls back to `top-right`, and Settings labels, map chips, and accessible summaries reflect those effective in-window locations while preserving saved selections.
  - Live transcript: stays in its own settings group with generalized collision lifting across bottom corners.
  - Migration & defaults: saved `ui.voice.confirmation` maps to all 3 groups on upgrade; brand-new installs default uniformly to `top-center`.
  - Scheduling preference: schedule every phase task as **Gemini 4 Neon (High effort)** (`agent: "gemini"`, `model: "gemini-4-neon-high"`, `effort: "high"`).

---

## Repository Findings and Discrepancies Resolved

Deep inspection of the current codebase verified every seam and resolved the following findings:

1. **Strict write validation & countdown notification compatibility (Rev 7 - Rev 17 repairs)**:
   - `VoiceSurfacePlacementsPatchSchema` uses plain strict `VoiceSurfacePlacementSchema` (no `.default()`/`.catch()`) plus an explicit nonempty `.refine(...)` so `{}` and invalid placements return HTTP `400` without mutating saved state, matching `src/shared/voice.ts`'s strict-write / lenient-read convention.
   - Because Phase 1 widens `VoiceCardNoticeSchema` to allow `kind: "picker"` without `remainingMs`, Phase 1 adds a minimal compatibility guard (`if (parsed.data.kind !== "countdown") return null;`) in `src/main/voice-card-notification.ts` (`registerVoiceCardNotifications`) so `remainingMs` remains narrowed to `number` and picker notices cannot enter the countdown timer or construct `Cancel`/`Send now` actions before Phase 3 implements picker display/click handling.
2. **Feature flag registry, pre-release gating & branch release order (Rev 4 - Rev 17 repairs)**: Feature flag definitions live in `src/shared/feature-flag-registry.ts`, and `FeatureFlagsView.tsx` exposes every registered flag to operators. Phases 1 and 2 keep `voice-surface-placement` unavailable to operators via `optIn: true` + `VOICE_SURFACE_PLACEMENT_RELEASED = false` unless `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` is set on the daemon (accepting authenticated `PUT /api/feature-flags` for Phase 1 HTTP tests and Phase 2 Playwright E2E before navigating to Voice Settings). On the Phase 3 implementation branch, Phase 3 removes the temporary pre-release gate **before running final verification**, updates inherited Phase 1-2 gate assertions to verify the released opt-in preview contract (no test-only env var), and exposes the preview to operators only after verification passes and merges to `main`.
3. **Browser-accurate Settings preview & failed-save keyboard recovery (Rev 6 - Rev 17 repairs)**: Phase 2 places Screen-Zone Map chips via `resolveEffectivePlacement`, adapts `<optgroup>` labels, option captions, scope badges, and `aria-label` when `desktopFloating === false` while preserving exact saved `<option value>` strings, and specifies `committedPlacements` revert + inline `role="alert"` keyboard **Retry** / **Dismiss** recovery.
4. **Runtime standalone mute-failure activation, overlay-aware height budgeting + operable viewport-clamped `.vi-floating`-preserving compact lane, `in-window:top-center` `⌘⌥V` focus, and separated `Relaunch` idempotency + roster-driven dismissal tests (Rev 6 - Rev 17 repairs)**:
   - A resolved target activates whenever it holds cards **or** is the `notices` target with an active standalone mute-failure alert (tested with zero active `voiceCards`).
   - `useVoiceStackCollisions` groups conflict columns under an `8px`-padded horizontal intersection test (`a.left < b.right + 8 && b.left < a.right + 8`), deducts active fixed-overlay clearances into `[columnTop, columnBottom]` before budgeting scrollable `--voice-stack-max-h`, and requires `columnUsableHeight >= N_total * 72 + 8 * max(0, N_total - 1)` for separate stacks (guaranteeing every stack gets `>= 72px`, never `0px`). Whenever fixed overlays or ultra-short viewports leave less space, competing stacks in that column collapse into `.voice-card-stack[data-compact-lane="true"]` under three exhaustive operability-preserving sub-cases enforcing a hard `MIN_OPERABLE_LANE_HEIGHT = 44` floor without viewport-bottom clipping (never building a `1px` strip above `.vi-floating`): **Case 2a** places the lane inside `[columnLeft, columnRight]` above interactive `.vi-floating` when `heightA >= 72px` (or reclaims top space within `[8, viewportHeight - 8]` when `!intersectsFloatingMic` has `< 44px` safe band); **Case 2b** shifts `laneLeft >= floatingMic.right + 8` whenever `viewportRight - (floatingMic.right + 8) >= 72px` (`MIN_OPERABLE_LANE_WIDTH`), unconditionally clamping `laneWidth <= viewportRight - laneLeft` once no unmerged right neighbor blocks the edge (covering both `240x180` -> `[56, 228]` and `160x160` -> `[56, 148]`) and guaranteeing `laneHeight >= 44px` inside `[8, viewportHeight - 8]` (reclaiming top space above the side-shifted lane if needed); and **Case 2c** (ultra-narrow `< 140px` viewports) reclaims top space (`compactTop = 8`) and unconditionally docks `.vi-floating` to `bottom: 8px; left: 12px` via `data-voice-compact-mic-bottom="true"` whenever `floatingMic.top - 16 < 44px` (whether `.vi-status-line` is on or off) so the lane sits strictly above `.vi-floating` with `>= 44px` height for every `H >= 104px` (exact `44px` at `130x104` with status line off) and zero overflow. Only passive `pointer-events: none` overlays (`.speaker-overlay`, passive Live transcript) may sit beneath the lane; the lane, neighboring stacks, and `.vi-floating` all remain unobstructed and operable by pointer and keyboard (Scenario C1-C8).
   - Cross-window `⌘⌥V` focus registers `dashboard` for **all five in-window zones** (`top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-right`, plus the consolidated lane when active), explicitly covering non-floating Electron shells (`desktopFloating === false`) where `top-center` renders in-window.
   - `useVoiceCardOperations` lifts both per-card operation state AND `VoiceCardView.tsx:125`'s per-target `launchIds` (`Map<string, string>` -> `actions.relaunch(target, requestId)` -> `launchResident` -> `ResidentManager.launch`'s `residentRunIdentityByRequest` deduplication in `src/server/residents/manager.ts:746-781`). Scenario D separates D1 (lost-reply `Relaunch` retry across a host move), D2 (isolated roster-driven auto-dismissal on a moved card without clicking **Relaunch**, so `VoiceCardView.tsx:177` cannot mask `VoiceCardView.tsx:137-140`), and D3 (delayed-success settlement).
5. **Status-notice offers vs. required actions (Rev 4 repair)**: Post-outcome offers (`Relaunch`, `Start a follow-up task`) keep `offersAction = false` and retain `button.vc-dismiss`; `⌘⌥V` focuses `button.vc-dismiss` first with `Tab` reaching post-outcome offers.
6. **Preload partial-update guard & CSS ownership**: `src/web/mission-desktop.d.ts` keeps new bridge methods optional (`?`). Phase 2 owns `.vsm-*` rules and Phase 3 owns runtime `.voice-card-stack[data-zone=...]` / `.vc-notice-pill` / `[data-compact-lane="true"]` rules in `src/web/voice-cards.css`.
7. **Committed visual reference**: Option B mock-up is committed at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`.

---

## Sizing Estimate and Phase-Count Rationale

**Estimated total non-test production code**: **1,150 to 1,450 lines** across shared schemas, daemon SQLite/API/MCP settings, web Settings UI (Option B), partitioned React runtime portals, DOM ResizeObserver collision math, Electron main/preload IPC, and `docs/voice.md`.

| Phase | Estimated Non-Test Lines | Why This Boundary |
| --- | --- | --- |
| **Phase 1**: Contracts, Persistence, and API | ~320 - 370 lines | Locks the preview flag (behind the pre-release operator gate), strict write vs. lenient read placement schemas, shared classification/resolution pure functions, `VoiceCardNoticeSchema` typed union + minimal countdown compatibility guard in `registerVoiceCardNotifications`, SQLite migration & downgrade sync, HTTP API (`PUT /api/voice/placements`), `mission_settings`, backup coverage, and web `uiConfig` client with full unit/HTTP tests. |
| **Phase 2**: Settings Screen-Zone Map UI (Option B) | ~390 - 460 lines | Delivers the complete Option B Settings > Voice > On screen UI (Shared Screen-Zone Map with effective desktop/browser chip placement + live ghost landmarks + 3 native `.kb-row` `<optgroup>` `<select>` rows with browser-accurate labels + exact away-alert/fallback callouts + keyboard-accessible failed-save Retry/Dismiss recovery + flag-off fallback), verified via static markup tests and Playwright E2E while operators still see the legacy 3-radio picker until Phase 3 merges. |
| **Phase 3**: Runtime Positioning, Collisions, and Electron Focus/Notifications | ~580 - 680 lines | Wires partitioned multi-surface card mounting (including standalone mute-failure activation of `notices`), lifted `useVoiceCardOperations` + `launchIds` store (verified across D1-D3), Top-center compact/expandable errors, overlay-aware height budgeting + operable viewport-clamped `.vi-floating`-preserving column-anchored compact lane fallback (C1-C8 including `240x180`, `160x160`, and `130x104`), cross-window `⌘⌥V` priority focus (including `in-window:top-center`), silent away-mode picker notifications (preserving Ask-aloud speech even when notifications are off), `docs/voice.md`, Electron tests, full Playwright E2E, removes the pre-release gate on the Phase 3 branch before final verification, and exposes the preview upon merge. |

---

## Phase Table and Dependency Graph

All phases target this repository (`mission-control`, single-repository plan) and consume **Revision 17** once the planning PR merges.

| Phase | File | Direct Prerequisites | Concurrency Group | Deliverable |
| --- | --- | --- | --- | --- |
| Phase 1 | [phase-1-contracts-persistence-and-api.md](phase-1-contracts-persistence-and-api.md) | Planning session merge (Rev 17) | Group 1 | Preview flag (pre-release gated from operators, test-enabled via `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` + `PUT /api/feature-flags`), strict patch validation vs. lenient read schema, shared classifier/resolver, `VoiceCardNoticeSchema` union + countdown handler compatibility guard, `ui.voice.placements` persistence/migration, `PUT /api/voice/placements`, `mission_settings`, `uiConfig.ts` client, unit/API tests |
| Phase 2 | [phase-2-settings-screen-zone-map-ui.md](phase-2-settings-screen-zone-map-ui.md) | Phase 1 | Group 2 | Option B Settings > Voice > On screen UI (desktop & browser-accurate Screen-Zone Map + 3 `.kb-row` selects + ghost landmarks + exact away-alert/fallback callouts + keyboard-accessible failed-save Retry/Dismiss recovery), static & Playwright settings E2E |
| Phase 3 | [phase-3-runtime-positioning-collisions-and-electron.md](phase-3-runtime-positioning-collisions-and-electron.md) | Phase 2 | Group 3 | Partitioned runtime hosts (including standalone mute-failure target activation), lifted `useVoiceCardOperations` + `launchIds` store, compact/expanded Top-center errors, overlay-aware height budgeting + operable viewport-clamped `.vi-floating`-preserving column-anchored compact lane fallback (C1-C8 including `240x180`, `160x160`, and `130x104`), Electron `⌘⌥V` priority focus (including `in-window:top-center`) & silent away picker notifications, `docs/voice.md`, Electron & full Playwright E2E (Scenarios A-D, including isolated roster-driven dismissal D2), removal of pre-release gate on Phase 3 branch before final verification + updated inherited gate assertions |

```mermaid
flowchart LR
  Plan["Planning PR Merge (Rev 17: docs/plans/voice-surface-placement/*)"] --> P1["Phase 1: Contracts, Persistence & API (pre-release gated)"]
  P1 --> P2["Phase 2: Settings Screen-Zone Map UI (pre-release gated)"]
  P2 --> P3["Phase 3: Runtime Positioning, Collisions, Electron & Preview Release"]
```

- **Concurrency groups**: Strictly serial (`Group 1 -> Group 2 -> Group 3`).
- **Merge order**: Planning PR (Rev 17) -> Phase 1 -> Phase 2 -> Phase 3.

---

## Cross-Phase Contracts

1. **Governing Revision**: Revision 17 (`6c6ca77b-f357-4b49-beac-2d581c965cf0`) committed on this branch supersedes Revisions 3-16 under Intent Version 3; all three scheduled tasks read the merged repository Markdown files on the default branch.
2. **Flag ID & Pre-Release Gate**:
   - `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` (owned by Phase 1; never renamed).
   - `VOICE_SURFACE_PLACEMENT_RELEASED = false` + `optIn: true` + test-only `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` (introduced in Phase 1, enabling authenticated `PUT /api/feature-flags` for Phase 1 HTTP tests and Phase 2 Playwright E2E before opening Voice Settings; removed on the Phase 3 implementation branch before running final verification, updating inherited Phase 1-2 gate assertions to test the released opt-in preview contract before merging to `main`).
3. **Enums & Schemas**:
   - `VOICE_SURFACE_CATEGORIES = ["countdown", "notices", "picker"] as const`
   - `VOICE_SURFACE_PLACEMENTS = ["top-left", "top-center", "top-right", "bottom-left", "bottom-right", "tray-popover"] as const`
   - `VoiceSurfacePlacementSchema = z.enum(VOICE_SURFACE_PLACEMENTS)` (strict write enum)
   - `VoiceSurfacePlacementsPatchSchema` (strict partial object from `VoiceSurfacePlacementSchema` + nonempty `.refine(...)` rejecting `{}` and invalid placements with HTTP 400)
   - `VoiceSurfacePlacementsSchema` (persisted read schema with `.default("top-center").catch("top-center")`)
4. **Pure Functions** (owned by Phase 1 in `src/shared/voice.ts`, consumed unmodified by Phases 2 & 3):
   - `voiceCardSurfaceCategory(card)`
   - `resolveEffectivePlacement(placement, desktopFloating)`
   - `resolvedVoicePlacements(voice)`
   - `legacyPlacementToSurface(confirmation)` / `surfaceToLegacyPlacement(placement)`
5. **Client Mutation Seam** (owned by Phase 1 in `src/web/lib/uiConfig.ts`, consumed by Phase 2):
   - `updateVoicePlacements(patch: Partial<VoiceSurfacePlacements>): Promise<boolean>` with 409/`writeId` optimistic revision recovery.
6. **CSS Ownership**:
   - Phase 2 owns `.vsm-*` classes in `src/web/voice-cards.css` for the Settings Screen-Zone Map, rows, and inline failed-save recovery alert.
   - Phase 3 owns `.voice-card-stack[data-zone=...]`, `.voice-card-stack[data-compact-lane="true"]`, `.vc-notice-pill`, and runtime clearance/reflow variables (`--voice-tr-offset`, `--voice-stack-collision-top`, `--voice-stack-collision-bottom`, `--voice-stack-max-h`, `--voice-compact-left`, `--voice-compact-width`, `--voice-compact-top`, `--voice-compact-max-h`, `--vt-lift`, `--voice-stack-max`) without altering `.vsm-*` styles.
7. **Away-Alert & Focus Contracts**:
   - **Phase 1 owns the schema & countdown compatibility guard**: typed union on `VoiceCardNoticeSchema` (`kind: "countdown"` default with required `remainingMs`; `kind: "picker"` with optional/omitted `remainingMs`) plus `if (parsed.data.kind !== "countdown") return null;` in `src/main/voice-card-notification.ts`.
   - **Phase 3 owns picker runtime & verification**: silent native `kind: "picker"` notifications on macOS when unfocused and desktop notifications are enabled and granted; existing `whenUnsure === "ask"` spoken prompts preserved unchanged even when notifications are off; `⌘⌥V` priority focus across `floating-pill`, `floating-popover`, and `dashboard` (all 5 in-window zones including `in-window:top-center` and the consolidated lane: `Cancel -> Candidate/Cancel -> Open question -> Dismiss`, with `Tab` reaching post-outcome offers).

---

## Final Verification Strategy

Each phase runs focused unit/contract tests plus `npm run typecheck`, `npm run lint`, and `npm run konsistent`. Phase 1 verifies strict 400 patch validation (`{}` and invalid values) and the `registerVoiceCardNotifications` compatibility guard. Phases 2 and 3 additionally build (`npm run build`), run `npm run smoke`, and run Playwright E2E coverage (`e2e/specs/voice-surface-placement.spec.ts`); Phase 2 verifies browser-accurate Option B labels/effective map chips/accessible summary, failed-save keyboard Retry recovery, and operator hiding without the test env var, while Phase 3 removes the pre-release gate on its branch before final verification, updates inherited Phase 1-2 gate assertions, runs without any test-only env var, executes Playwright Scenarios A-D (split layout + standalone mute-failure target activation, browser Tray-popover fallback, overlay-aware height-budgeted reflow & operable viewport-clamped `.vi-floating`-preserving column-anchored compact lane fallback C1-C8 including `240x180`, `160x160`, and `130x104` with status line off, and D1 lost-reply `Relaunch` idempotency + D2 isolated roster-driven auto-dismissal without clicking `Relaunch` + D3 delayed success), verifies disabling notifications leaves Ask-aloud speech intact, runs scoped Electron focus/away tests (including `in-window:top-center` focus), and runs `node scripts/check-doc-links.mjs` after updating `docs/voice.md`. Full-suite CI runs on each phase's pull request.