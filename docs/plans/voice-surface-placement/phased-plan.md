# Phased Implementation Plan: Independent Voice Surface Placement

## Governing Revision, Source Plan, and Adopted Decisions

- **Governing revision**: **Revision 6** of managed plan `6c6ca77b-f357-4b49-beac-2d581c965cf0` and committed [mockup-unified-screen-map.html](mockup-unified-screen-map.html). Explicitly supersedes Revision 3 (frozen at Plan Validation v4 Run `7aaaa285-a5ae-4c2a-8fd0-0a4bdaf99fe1` start prior to Repair Round 1), Revision 4 (after Repair Round 1), and Revision 5 (partial Repair Round 2 draft), authorized by Plan Validation v4 Repair Rounds 1-2, the operator's standing bundle approval, and an intent-change proposal filed via `propose_intent_change` to update the stale Revision 3 workflow-start pin. Because this plan uses repository storage mode, scheduled phase tasks carry checkout-relative Markdown paths (`docs/plans/voice-surface-placement/*.md`, `planInputs: []`, `planPrerequisites: []`) gated by `dependsOnCurrentSession: true`, so upon PR merge all three phases consume **Revision 6** on the default branch.
- **Source plan**: [plan.md](plan.md)
- **Selected mock-up (committed alongside plan)**: Option B - Shared Screen-Zone Map + Native Setting Rows ([mockup-unified-screen-map.html](mockup-unified-screen-map.html))
- **Adopted human decisions**:
  - 3 independent groups: `countdown` (Send countdown & receipts), `notices` (Errors & small notices + mute-failure alerts), `picker` (Recipient picker & larger cards + Held cards).
  - 6 positions per group: `top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-right`, `tray-popover`.
  - macOS desktop floating scope: only `top-center` (pill window) and `tray-popover` float system-wide; all four corners stay inside the Mission Control window.
  - Corner-placed recipient picker / held cards while Mission Control is unfocused (unified away-alert contract): stay in-window without stealing focus; on macOS, when Mission Control is unfocused and desktop notifications are enabled and granted, a silent native notification alerts you without stealing focus (click reveals window; schema owned by Phase 1, runtime/Electron handler owned by Phase 3); existing `whenUnsure === "ask"` spoken prompts (`src/server/voice/speech.ts`) remain unchanged and continue playing when enabled, even if desktop notifications are off.
  - Errors & small notices at `top-center`: compact horizontal pill/bar style for short errors/notices, automatically expanding to a card when preserved words, `Relaunch` / `Start a follow-up task` offers, or multi-part details need room.
  - Browser / non-floating fallback: `top-center` renders inside the window below the top bar; `tray-popover` falls back to `top-right`.
  - Live transcript: stays in its own settings group with generalized collision lifting across bottom corners.
  - Migration & defaults: saved `ui.voice.confirmation` maps to all 3 groups on upgrade; brand-new installs default uniformly to `top-center`.
  - Scheduling preference: schedule every phase task as **Gemini 4 Neon (High effort)** (`agent: "gemini"`, `model: "gemini-4-neon-high"`, `effort: "high"`).

---

## Repository Findings and Discrepancies Resolved

Deep inspection of the current codebase verified every seam and resolved the following findings:

1. **Feature flag registry, pre-release gating & branch release order (Rev 4 - Rev 6 repairs)**: Feature flag definitions live in `src/shared/feature-flag-registry.ts` (consumed by `src/shared/feature-flags.ts` and `src/server/feature-flags/index.ts`), and `FeatureFlagsView.tsx` exposes every registered flag to operators. Because Phase 3 is the first phase that honors independent positions at runtime, Phases 1 and 2 keep `voice-surface-placement` unavailable to operators via `optIn: true` + `VOICE_SURFACE_PLACEMENT_RELEASED = false` (hidden in `FeatureFlagsView.tsx`, forced `false` and non-writable in `src/server/feature-flags/index.ts`, 404 on `PUT /api/voice/placements`, hidden in `mission_settings`) unless `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` is set on the daemon. When `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` is set, Phase 1 accepts authenticated `PUT /api/feature-flags` with `{ kind: "flag", id: "voice-surface-placement", enabled: true }`, which Phase 2's Playwright E2E calls before navigating to **Settings > Voice > On screen**. On the Phase 3 implementation branch, Phase 3 removes the temporary pre-release gate **before running final verification**, updates the inherited Phase 1 and Phase 2 pre-release gate assertions to verify the released opt-in preview contract (no test-only env var), and runs full verification so operators only receive the released preview after Phase 3 verification passes and merges to `main`.
2. **Status-notice offers vs. required actions (Rev 4 repair)**: In `VoiceCardView.tsx`, post-outcome offers (`Relaunch`, `Start a follow-up task`) call `offer(...)` without setting `offersAction = true`, so those settled notices keep `button.vc-dismiss`. `⌘⌥V` focuses `button.vc-dismiss` first (with `Tab` reaching `Relaunch` / `Start a follow-up task` / `Recently heard`), falling back to `button:enabled ?? card` for any settled card without `vc-dismiss`.
3. **Settings failed-save keyboard recovery & runtime competing-stack reflow / mid-flight host moves (Rev 6 repair)**: Phase 2 defines explicit `committedPlacements` revert + inline `role="alert"` with keyboard-focusable **Retry** and **Dismiss** buttons (tested via failed HTTP 500 -> keyboard Retry -> reload persistence). Phase 3 defines `useVoiceStackCollisions` vertical non-overlapping reflow for narrow-viewport competing stacks (tested at `480x800` by pointer and keyboard) and `useVoiceCardOperations` keyed by `card.id` preserving `{ busy, feedback, attemptId / requestId, retryTimer }` across host moves (tested by delaying an HTTP action across a live host move and verifying resolution + retry `requestId` identity).
4. **Preload partial-update guard**: `src/web/mission-desktop.d.ts` declares newer bridge methods optional (`?`) so an older preload beside a newer dashboard bundle never throws at mount. Phase 3 keeps any new desktop focus or notification bridge members optional (`?`).
5. **Existing Electron window contract**: `src/main/window.ts` only allows `mission-voice-pill` and `mission-voice-popover` child windows on `darwin`; because all four corners stay in-window, no new Electron `BrowserWindow` types are needed.
6. **CSS ownership**: Both the Option B Settings Screen-Zone Map (Phase 2) and the 6-zone runtime containers/error pill styles (Phase 3) live in `src/web/voice-cards.css`, and Phase 3's end-to-end Playwright spec drives the Phase 2 Settings UI. Sequencing Phase 3 after Phase 2 eliminates CSS merge conflicts and avoids duplicate E2E scaffolding.
7. **Committed visual reference (Rev 3 - Rev 6 repairs)**: The selected Option B mock-up is committed at `docs/plans/voice-surface-placement/mockup-unified-screen-map.html`, with its split scene (Countdown + Sent receipt + Compact Error at Top center; Picker anchored at Bottom right beneath lifted Live transcript), accessible summary, and exact macOS away-notification conditions kept 100% consistent with Phases 2 and 3.

---

## Sizing Estimate and Phase-Count Rationale

**Estimated total non-test production code**: **1,150 to 1,450 lines** across shared schemas, daemon SQLite/API/MCP settings, web Settings UI (Option B), partitioned React runtime portals, DOM ResizeObserver collision math, Electron main/preload IPC, and `docs/voice.md`.

| Phase | Estimated Non-Test Lines | Why This Boundary |
| --- | --- | --- |
| **Phase 1**: Contracts, Persistence, and API | ~310 - 360 lines | Locks the preview flag (behind the pre-release operator gate), shared classification/resolution pure functions, `VoiceCardNoticeSchema.kind` (sole owner), SQLite migration & downgrade sync, HTTP API (`PUT /api/voice/placements`), `mission_settings`, backup coverage, and web `uiConfig` client with full unit/HTTP tests. Keeps operators completely isolated from incomplete behavior until Phase 3 merges. |
| **Phase 2**: Settings Screen-Zone Map UI (Option B) | ~380 - 450 lines | Delivers the complete Option B Settings > Voice > On screen UI (Shared Screen-Zone Map + live ghost landmarks + 3 native `.kb-row` `<optgroup>` `<select>` rows + exact away-alert/fallback callouts + keyboard-accessible failed-save Retry/Dismiss recovery + flag-off fallback), verified via static markup tests and Playwright E2E (launching with `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` and calling `PUT /api/feature-flags` before opening Voice Settings) while operators still see the legacy 3-radio picker until Phase 3 merges. |
| **Phase 3**: Runtime Positioning, Collisions, and Electron Focus/Notifications | ~550 - 650 lines | Wires partitioned multi-surface card mounting, lifted `useVoiceCardOperations` store keyed by `card.id` (verified across mid-flight host moves), Top-center compact/expandable errors, mute-failure alert routing, generalized 6-zone overlay clearance + narrow-viewport competing-stack vertical reflow, cross-window `⌘⌥V` priority focus, silent away-mode picker notifications (when notifications are enabled/granted, preserving existing Ask-aloud speech even when notifications are off), `docs/voice.md`, Electron tests, full Playwright E2E (Scenarios A-D), removes the pre-release gate on the Phase 3 branch before final verification (updating inherited Phase 1-2 gate assertions), and exposes the preview to operators upon merge. |

---

## Phase Table and Dependency Graph

All phases target this repository (`mission-control`, single-repository plan) and consume **Revision 6** once the planning PR merges.

| Phase | File | Direct Prerequisites | Concurrency Group | Deliverable |
| --- | --- | --- | --- | --- |
| Phase 1 | [phase-1-contracts-persistence-and-api.md](phase-1-contracts-persistence-and-api.md) | Planning session merge (Rev 6) | Group 1 | Preview flag (pre-release gated from operators, test-enabled via `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` + `PUT /api/feature-flags`), shared classifier/resolver, `VoiceCardNoticeSchema.kind`, `ui.voice.placements` persistence/migration, `PUT /api/voice/placements`, `mission_settings`, `uiConfig.ts` client, unit/API tests |
| Phase 2 | [phase-2-settings-screen-zone-map-ui.md](phase-2-settings-screen-zone-map-ui.md) | Phase 1 | Group 2 | Option B Settings > Voice > On screen UI (Screen-Zone Map + 3 `.kb-row` selects + ghost landmarks + exact away-alert/fallback callouts + keyboard-accessible failed-save Retry/Dismiss recovery), static & Playwright settings E2E (enabled via `PUT /api/feature-flags` under test env; hidden from operators) |
| Phase 3 | [phase-3-runtime-positioning-collisions-and-electron.md](phase-3-runtime-positioning-collisions-and-electron.md) | Phase 2 | Group 3 | Partitioned runtime hosts, lifted `useVoiceCardOperations` store, compact/expanded Top-center errors, mute-error routing, 6-zone overlay clearance + competing-stack narrow-viewport vertical reflow, Electron `⌘⌥V` priority focus & silent away notifications (when enabled/granted, preserving Ask-aloud even when notifications are off), `docs/voice.md`, Electron & full Playwright E2E (Scenarios A-D), removal of pre-release gate on Phase 3 branch before final verification + updated inherited gate assertions |

```mermaid
flowchart LR
  Plan["Planning PR Merge (Rev 6: docs/plans/voice-surface-placement/*)"] --> P1["Phase 1: Contracts, Persistence & API (pre-release gated)"]
  P1 --> P2["Phase 2: Settings Screen-Zone Map UI (pre-release gated)"]
  P2 --> P3["Phase 3: Runtime Positioning, Collisions, Electron & Preview Release"]
```

- **Concurrency groups**: Strictly serial (`Group 1 -> Group 2 -> Group 3`).
- **Merge order**: Planning PR (Rev 6) -> Phase 1 -> Phase 2 -> Phase 3.

---

## Cross-Phase Contracts

1. **Governing Revision**: Revision 6 (`6c6ca77b-f357-4b49-beac-2d581c965cf0`) committed on this branch supersedes Revisions 3, 4, and 5; all three scheduled tasks read the merged repository Markdown files on the default branch.
2. **Flag ID & Pre-Release Gate**:
   - `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` (owned by Phase 1; never renamed).
   - `VOICE_SURFACE_PLACEMENT_RELEASED = false` + `optIn: true` + test-only `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` (introduced in Phase 1, enabling authenticated `PUT /api/feature-flags` for Phase 1 HTTP tests and Phase 2 Playwright E2E before opening Voice Settings; removed on the Phase 3 implementation branch before running final verification, updating inherited Phase 1-2 gate assertions to test the released opt-in preview contract before merging to `main`).
3. **Enums & Shapes**:
   - `VOICE_SURFACE_CATEGORIES = ["countdown", "notices", "picker"] as const`
   - `VOICE_SURFACE_PLACEMENTS = ["top-left", "top-center", "top-right", "bottom-left", "bottom-right", "tray-popover"] as const`
   - `VoiceSurfacePlacements = Record<VoiceSurfaceCategory, VoiceSurfacePlacement>`
4. **Pure Functions** (owned by Phase 1 in `src/shared/voice.ts`, consumed unmodified by Phases 2 & 3):
   - `voiceCardSurfaceCategory(card)`
   - `resolveEffectivePlacement(placement, desktopFloating)`
   - `resolvedVoicePlacements(voice)`
   - `legacyPlacementToSurface(confirmation)` / `surfaceToLegacyPlacement(placement)`
5. **Client Mutation Seam** (owned by Phase 1 in `src/web/lib/uiConfig.ts`, consumed by Phase 2):
   - `updateVoicePlacements(patch: Partial<VoiceSurfacePlacements>): Promise<boolean>` with 409/`writeId` optimistic revision recovery.
6. **CSS Ownership**:
   - Phase 2 owns `.vsm-*` classes in `src/web/voice-cards.css` for the Settings Screen-Zone Map, rows, and inline failed-save recovery alert.
   - Phase 3 owns `.voice-card-stack[data-zone=...]`, `.vc-notice-pill`, and runtime clearance/reflow variables (`--voice-tr-offset`, `--voice-stack-collision-top`, `--voice-stack-collision-bottom`, `--vt-lift`, `--voice-stack-max`) without altering `.vsm-*` styles.
7. **Away-Alert & Focus Contracts**:
   - **Phase 1 owns the schema**: optional `kind?: "countdown" | "picker"` on `VoiceCardNoticeSchema` in `src/shared/voice-routing.ts` (default `"countdown"`).
   - **Phase 3 owns runtime & verification**: silent native `kind: "picker"` notifications on macOS when unfocused and desktop notifications are enabled and granted; existing `whenUnsure === "ask"` spoken prompts preserved unchanged even when notifications are off; `⌘⌥V` priority focus (`Cancel -> Candidate/Cancel -> Open question -> Dismiss`, with `Tab` reaching post-outcome offers).

---

## Final Verification Strategy

Each phase runs focused unit/contract tests plus `npm run typecheck`, `npm run lint`, and `npm run konsistent`. Phases 2 and 3 additionally build (`npm run build`), run `npm run smoke`, and run Playwright E2E coverage (`e2e/specs/voice-surface-placement.spec.ts`); Phase 2 verifies the test-enabled Option B UI (including failed-save keyboard Retry recovery, enabling the flag via `PUT /api/feature-flags` on a `MISSION_VOICE_SURFACE_PLACEMENT_TEST=1` daemon before navigating to Voice Settings) and that the preview stays hidden from operators without that env var, while Phase 3 removes the pre-release gate on its branch before final verification, updates inherited Phase 1-2 gate assertions, runs without any test-only env var (enabling the released preview via Settings > Feature flags), executes Playwright Scenarios A-D (split layout, browser Tray-popover fallback, narrow-viewport competing-stack vertical reflow with pointer + keyboard reachability, and in-flight host-move survival with preserved `requestId`), verifies disabling notifications leaves Ask-aloud speech intact, runs scoped Electron focus/away tests, and runs `node scripts/check-doc-links.mjs` after updating `docs/voice.md`. Full-suite CI runs on each phase's pull request.