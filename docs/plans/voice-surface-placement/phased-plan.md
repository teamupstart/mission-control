# Phased Implementation Plan: Independent Voice Surface Placement

## Source Plan and Adopted Decisions

- **Source plan**: [plan.md](plan.md) (managed plan `6c6ca77b-f357-4b49-beac-2d581c965cf0`, repository mode)
- **Selected mock-up (committed alongside plan)**: Option B - Shared Screen-Zone Map + Native Setting Rows ([mockup-unified-screen-map.html](mockup-unified-screen-map.html))
- **Adopted human decisions**:
  - 3 independent groups: `countdown` (Send countdown & receipts), `notices` (Errors & small notices + mute-failure alerts), `picker` (Recipient picker & larger cards + Held cards).
  - 6 positions per group: `top-left`, `top-center`, `top-right`, `bottom-left`, `bottom-right`, `tray-popover`.
  - macOS desktop floating scope: only `top-center` (pill window) and `tray-popover` float system-wide; all four corners stay inside the Mission Control window.
  - Corner-placed recipient picker while Mission Control is unfocused/minimized: stay in-window without stealing focus, plus a silent native desktop notification (click reveals window) and optional spoken prompt.
  - Errors & small notices at `top-center`: compact horizontal pill/bar style for short errors/notices, automatically expanding to a card when preserved words, `Relaunch` / `Start a follow-up task` offers, or multi-part details need room.
  - Browser / non-floating fallback: `top-center` renders inside the window below the top bar; `tray-popover` falls back to `top-right`.
  - Live transcript: stays in its own settings group with generalized collision lifting across bottom corners.
  - Migration & defaults: saved `ui.voice.confirmation` maps to all 3 groups on upgrade; brand-new installs default uniformly to `top-center`.
  - Scheduling preference: schedule every phase task as **Gemini 4 Neon (High effort)** (`agent: "gemini"`, `model: "gemini-4-neon-high"`, `effort: "high"`).

---

## Repository Findings and Discrepancies Resolved

Deep inspection of the current codebase verified every seam and resolved two discrepancies from the initial draft plus the mock-up publication boundary:

1. **Feature flag registry location**: Feature flag definitions live in `src/shared/feature-flag-registry.ts` (imported by `src/shared/feature-flags.ts`), not directly in `feature-flags.ts`. Phase 1 registers `VOICE_SURFACE_PLACEMENT_FLAG` in `src/shared/voice.ts` and appends its `FeatureFlagDefinition` to `FEATURE_FLAGS` in `src/shared/feature-flag-registry.ts`.
2. **Preload partial-update guard**: `src/web/mission-desktop.d.ts` intentionally declares newer bridge methods optional (`?`) so an older preload beside a newer dashboard bundle never throws at mount. Phase 3 keeps any new desktop focus or notification bridge members optional (`?`).
3. **Existing Electron window contract**: `src/main/window.ts` only allows `mission-voice-pill` and `mission-voice-popover` child windows on `darwin`; because all four corners stay in-window, no new Electron `BrowserWindow` types are needed, avoiding macOS window-management churn.
4. **CSS ownership**: Both the Option B Settings Screen-Zone Map (Phase 2) and the 6-zone runtime containers/error pill styles (Phase 3) live in `src/web/voice-cards.css`, and Phase 3's end-to-end Playwright spec drives the Phase 2 Settings UI. Sequencing Phase 3 after Phase 2 eliminates CSS merge conflicts and avoids duplicate E2E scaffolding.
5. **Committed visual reference (Rev 3 repair)**: The selected Option B mock-up was moved from git-ignored `docs/mockups/voice-surface-placement/unified-screen-map.html` to `docs/plans/voice-surface-placement/mockup-unified-screen-map.html` and committed alongside the plan so Phase 2 agents starting from the default branch can directly inspect it.

---

## Sizing Estimate and Phase-Count Rationale

**Estimated total non-test production code**: **1,150 to 1,450 lines** across shared schemas, daemon SQLite/API/MCP settings, web Settings UI (Option B), partitioned React runtime portals, DOM ResizeObserver collision math, Electron main/preload IPC, and `docs/voice.md`.

| Phase | Estimated Non-Test Lines | Why This Boundary |
| --- | --- | --- |
| **Phase 1**: Contracts, Persistence, and API | ~300 - 350 lines | Locks the preview flag, shared classification/resolution pure functions, SQLite migration & downgrade sync, HTTP API (`PUT /api/voice/placements`), `mission_settings`, backup coverage, and web `uiConfig` client with full unit/HTTP tests. Merging this first gives all UI and runtime consumers stable, tested contracts while keeping the preview flag off by default. |
| **Phase 2**: Settings Screen-Zone Map UI (Option B) | ~380 - 450 lines | Delivers the complete operator-facing Settings > Voice > On screen Option B redesign (Shared Screen-Zone Map + live ghost landmarks + 3 native `.kb-row` `<optgroup>` `<select>` rows + contextual callouts + flag-off fallback), verified by static markup tests and a Playwright settings E2E spec. Combining Phase 2 with Phase 3 would create a ~1,000-line multi-process PR mixing Settings UI, multi-portal runtime refactoring, and Electron main-process IPC. |
| **Phase 3**: Runtime Positioning, Collisions, and Electron Focus/Notifications | ~550 - 650 lines | Wires partitioned multi-surface card mounting, lifted per-card operation refs, Top-center compact/expandable errors, mute-failure alert routing, generalized 6-zone collision clearance (Live transcript, Speaker overlay, Floating mic, Status line, narrow/short viewports), cross-window `⌘⌥V` priority focus, away-mode picker notifications, `docs/voice.md`, Electron tests, and end-to-end Playwright runtime/a11y coverage. |

Combining Phases 1+2 or 2+3 would exceed reviewable PR complexity and conflate persistence/migration safety, Settings visual polish, and Electron/runtime layout edge cases; splitting further (e.g., separate docs/test/Electron phases) would leave dead surfaces or untestable intermediate states.

---

## Phase Table and Dependency Graph

All phases target this repository (`mission-control`, single-repository plan).

| Phase | File | Direct Prerequisites | Concurrency Group | Deliverable |
| --- | --- | --- | --- | --- |
| Phase 1 | [phase-1-contracts-persistence-and-api.md](phase-1-contracts-persistence-and-api.md) | Planning session merge | Group 1 | Preview flag, shared classifier/resolver, `ui.voice.placements` persistence/migration, `PUT /api/voice/placements`, `mission_settings`, `uiConfig.ts` client, unit/API tests |
| Phase 2 | [phase-2-settings-screen-zone-map-ui.md](phase-2-settings-screen-zone-map-ui.md) | Phase 1 | Group 2 | Option B Settings > Voice > On screen UI (Screen-Zone Map + 3 `.kb-row` selects + ghost landmarks + callouts), static & Playwright settings E2E |
| Phase 3 | [phase-3-runtime-positioning-collisions-and-electron.md](phase-3-runtime-positioning-collisions-and-electron.md) | Phase 2 | Group 3 | Partitioned runtime hosts, lifted card refs, compact/expanded Top-center errors, mute-error routing, 6-zone collision clearance, Electron `⌘⌥V` priority focus & away notifications, `docs/voice.md`, Electron & full Playwright E2E |

```mermaid
flowchart LR
  Plan["Planning PR Merge (docs/plans/voice-surface-placement/*)"] --> P1["Phase 1: Contracts, Persistence & API"]
  P1 --> P2["Phase 2: Settings Screen-Zone Map UI (Option B)"]
  P2 --> P3["Phase 3: Runtime Positioning, Collisions & Electron"]
```

- **Concurrency groups**: Strictly serial (`Group 1 -> Group 2 -> Group 3`) because Phase 2 consumes Phase 1's flag/client/API contracts and Phase 3 shares `src/web/voice-cards.css`, extends the Playwright spec against Phase 2's Settings UI, and finalizes `docs/voice.md`.
- **Merge order**: Planning PR -> Phase 1 -> Phase 2 -> Phase 3.

---

## Cross-Phase Contracts

1. **Flag ID**: `VOICE_SURFACE_PLACEMENT_FLAG = "voice-surface-placement"` (owned by Phase 1; read by Phases 2 and 3; never renamed).
2. **Enums & Shapes**:
   - `VOICE_SURFACE_CATEGORIES = ["countdown", "notices", "picker"] as const`
   - `VOICE_SURFACE_PLACEMENTS = ["top-left", "top-center", "top-right", "bottom-left", "bottom-right", "tray-popover"] as const`
   - `VoiceSurfacePlacements = Record<VoiceSurfaceCategory, VoiceSurfacePlacement>`
3. **Pure Functions** (owned by Phase 1 in `src/shared/voice.ts`, consumed unmodified by Phases 2 & 3):
   - `voiceCardSurfaceCategory(card)`
   - `resolveEffectivePlacement(placement, desktopFloating)`
   - `resolvedVoicePlacements(voice)`
   - `legacyPlacementToSurface(confirmation)` / `surfaceToLegacyPlacement(placement)`
4. **Client Mutation Seam** (owned by Phase 1 in `src/web/lib/uiConfig.ts`, consumed by Phase 2):
   - `updateVoicePlacements(patch: Partial<VoiceSurfacePlacements>): Promise<boolean>` with 409/`writeId` optimistic revision recovery.
5. **CSS Ownership**:
   - Phase 2 owns `.vsm-*` classes in `src/web/voice-cards.css` for the Settings Screen-Zone Map and rows.
   - Phase 3 owns `.voice-card-stack[data-zone=...]`, `.vc-notice-pill`, and runtime clearance variables (`--voice-tr-offset`, `--vt-lift`, `--voice-stack-max`) without altering `.vsm-*` styles.
6. **Away Notice Wire Contract**:
   - Phase 1 adds optional `kind?: "countdown" | "picker"` to `VoiceCardNoticeSchema` in `src/shared/voice-routing.ts` (default `"countdown"`); Phase 3 implements the Electron handler and renderer trigger.

---

## Final Verification Strategy

Each phase runs focused unit/contract tests plus `npm run typecheck`, `npm run lint`, and `npm run konsistent`. Phases 2 and 3 additionally build (`npm run build`), run `npm run smoke`, and run Playwright E2E coverage (`e2e/specs/voice-surface-placement.spec.ts`); Phase 3 also runs the scoped Electron shell test and `node scripts/check-doc-links.mjs` after updating `docs/voice.md`. Full-suite CI runs on each phase's pull request.
