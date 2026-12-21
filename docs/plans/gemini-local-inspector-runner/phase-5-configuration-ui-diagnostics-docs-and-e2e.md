# Phase 5: Configuration UI, Readiness Status, Documentation, and Playwright E2E

## 1. Outcome and Engineering Value

Make Gemini Local Inspector configuration transparent and self-diagnosing in the dashboard: keep Gemini selectable (D3), surface read-only inline readiness warnings and D5 model-fallback disclosures in `Settings > Models` and `Settings > GitHub Inspector`, verify actionable blocked-run diagnostics in `WorkflowRuns`, update operator documentation to match the shipped behavior, and cover the UI end-to-end with fixture-backed Playwright specs.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** **Phase 4** ([phase-4-gemini-agy-headless-local-inspector-provider.md](phase-4-gemini-agy-headless-local-inspector-provider.md)) merged (both `sdk` and `headless` Gemini Local Inspector transports are live and verified).
- **Target repository:** `mission-control` (default).
- **Recommended model (standing instruction):** **Claude Opus 5.5 (`claude-opus-5-5`)** because this phase modifies UI components and adds Playwright E2E specs.

---

## 3. Scope and Explicit Non-Goals

### In scope
1. **Daemon readiness projection (`src/shared/types.ts`, `src/server/inspector/config.ts`, `src/server/routes.ts`):**
   - Extend `InspectorStatus` with optional `localReviewCapability`:
     ```ts
     localReviewCapability?: {
       status: "ready" | "warning" | "unavailable";
       transport: GeminiTransport | null;
       message: string | null;
       detail: string | null;
     };
     ```
   - Compute `localReviewCapability` in `src/server/inspector/config.ts` (called by `GET /api/inspector/status`) strictly read-only with **zero model calls and zero token spend**:
     - When `runner.unknown` (e.g., `gemini` saved while `gemini-integration` flag is off): `unavailable` with exact flag/provider message.
     - When `runner.id === "gemini"` and `transport === "sdk"`: check `geminiGenAiAuth(executableChildEnv(process.env))` -> `ready` if present, else `unavailable` with `GEMINI_SDK_NO_CREDENTIAL`.
     - When `runner.id === "gemini"` and `transport === "headless"`: check `locateExecutable("agy")` + `requireAgyVersion` -> `unavailable` if missing (`AGY_NOT_INSTALLED_REMEDY`) or outdated (`AGY_TOO_OLD_REMEDY`); if installed and configured `model.id` is not in the cached/shipped `agy` catalog (e.g., `gemini-2.5-pro`), return `warning` disclosing that `agy` will use its account default model per D5; otherwise `ready`.
     - When `runner.id` is `"claude"` or `"codex"`: `ready` (`transport: null`, `message: null`, `detail: null`).
2. **Browser state & Settings UI (`src/web/useInspector.ts`, `src/web/components/LlmSettingsPanel.tsx`, `src/web/components/InspectorSettingsPanel.tsx`):**
   - Propagate `localReviewCapability` from `/api/inspector/status` in `useInspector.ts`.
   - In `LlmSettingsPanel.tsx`:
     - Keep Gemini selectable in `ProviderSelect` (D3).
     - Call `void inspector.refresh()` when `GeminiTransportGroup` commits a `geminiTransport` change so `InspectorModelGroup` updates its readiness note immediately without waiting for a poll tick.
     - Render the `localReviewCapability` inline note beneath the Inspector row in `InspectorModelGroup` whenever `inspector.config?.localReview` is enabled (and `status !== "ready"`).
   - In `InspectorSettingsPanel.tsx`:
     - Update the outdated provider hint copy (which currently says only Claude and Codex) so it accurately describes Claude, Codex, and Gemini (diff-only for GitHub Inspector on Codex/Gemini; read-only repository MCP tools for Local Inspector on Claude, Codex, and Gemini).
     - On the **Local review** card (shown when `localInspectorPreview` is enabled), display an inline warning/notice whenever `localReview` is enabled and `localReviewCapability.status !== "ready"`, with a direct `"Open it in Models ->"` button navigating to `("models", "models/inspector")`.
3. **Workflow Runs diagnostics check (`src/web/workflows/WorkflowRuns.tsx`):**
   - Verify blocked Local Inspector runs display the full actionable Gemini capability/auth/quota diagnostic text without truncation or misleading copy, adjusting layout/wording if needed.
4. **Documentation updates:**
   - Update `docs/repository-review-workloads.md` (document Gemini `headless` and `sdk` Local Inspector support, D6 `agy acp` best-effort ACP permission-denial posture vs. Claude/Codex sandboxes, `persona_review` still Claude/Codex, and quota/billing behavior).
   - Update `docs/configuration.md` and `docs/inspector-and-shipping.md` (document Gemini Local Inspector runner setup, `headless` vs. `sdk` prerequisites, D5 model fallback disclosure, and troubleshooting).
5. **Playwright E2E specs (`e2e/specs/`) & static render tests (`test/`):**
   - Add focused Playwright E2E coverage (new spec or additions to `e2e/specs/settings-models-gemini.spec.ts` and `e2e/specs/local-inspector.spec.ts`) exercising:
     - Selecting Gemini (or inheriting app-wide Gemini) for Inspector in `Settings > Models` with `localReview` on: verifying inline `unavailable` warning when `sdk` lacks `GEMINI_API_KEY` or `headless` lacks `agy`, verifying warning updates live when switching `Gemini transport`, and verifying D5 fallback notice when `headless` is active with an API model ID.
     - Viewing the inline Local review readiness warning and `"Open it in Models ->"` navigation in `Settings > GitHub Inspector`.
     - Running a mocked/fixture-backed Local Inspector workflow with Gemini (passing review AND blocked capability/quota review displaying the exact actionable diagnostic in `WorkflowRuns`).
   - Follow `AGENTS.md` E2E rules strictly: **never spend model tokens**, **never add `data-testid` or `getByTestId`** (select by role/label/text), and call `expectContentClearsBorder` if any modal is opened.
   - Update `test/inspector-status.test.ts` and `test/inspector-panel.test.ts` (`renderToStaticMarkup`) for the new `localReviewCapability` projection and copy.

### Explicit non-goals
- Do **not** add a new preview feature flag (D4 reuses existing flags).
- Do **not** add browser polling channels or new topbar page segments.
- Do **not** add a "What's new" card unless the developer explicitly says yes after implementation finishes (per `AGENTS.md` rule).

---

## 4. Repository Findings and Inherited Contracts

- `src/web/useInspector.ts` polls `/api/inspector/config`, `/api/inspector/prs`, and `/api/inspector/status`, and exposes `refresh: reread` specifically so sibling panels (`LlmSettingsPanel.tsx`) can trigger immediate status refreshes after mutating `llm` config.
- `src/web/components/LlmSettingsPanel.tsx:216-222` currently calls `void update({ geminiTransport })` without calling `inspector.refresh()` - fixing this keeps Inspector's readiness note live immediately after toggling transport.
- `src/web/components/InspectorSettingsPanel.tsx:346-350` currently reads: `"Claude receives read-only tools scoped to the worktree; Codex reviews the supplied diff without repository tools."` (outdated once Gemini is supported).
- `scripts/check-doc-links.mjs` runs in CI gates; every doc link edited must resolve cleanly and prose must contain zero em dashes.

---

## 5. Implementation Steps (Execution Order)

1. Extend `InspectorStatus` in `src/shared/types.ts` and implement read-only `localInspectorCapability` resolution in `src/server/inspector/config.ts`, wired into `GET /api/inspector/status` (`src/server/routes.ts`).
2. Update `src/web/useInspector.ts` to store and expose `localReviewCapability`.
3. Update `src/web/components/LlmSettingsPanel.tsx` (refresh `inspector` on `geminiTransport` change + render inline `localReviewCapability` note in `InspectorModelGroup`).
4. Update `src/web/components/InspectorSettingsPanel.tsx` (updated copy + inline warning on `Local review` card) and verify `src/web/workflows/WorkflowRuns.tsx` blocked-run diagnostic rendering.
5. Update `docs/repository-review-workloads.md`, `docs/configuration.md`, and `docs/inspector-and-shipping.md`.
6. Update `test/inspector-status.test.ts` and `test/inspector-panel.test.ts`, build (`npm run build`), run `npm run smoke`, and run focused Playwright E2E specs (`npx playwright test ...`).

---

## 6. Data, API, and Compatibility Details

- **Additive HTTP response field:** `InspectorStatus.localReviewCapability` is optional; older clients ignore it safely.
- **No `SettingsStatus` tuple change:** `InspectorStatus` is served on `/api/inspector/status` (separate from SSE `SettingsStatus`), so no SSE reconnect budget increase occurs.
- **No DB migrations or persisted preference changes.**

---

## 7. Tests and Verification Commands

```sh
npm run build
npm run smoke
node --test --import ./test/setup-state.mjs --import tsx \
  test/inspector-status.test.ts \
  test/inspector-panel.test.ts
npx playwright test \
  e2e/specs/settings-models-gemini.spec.ts \
  e2e/specs/settings-foreman-inspector-models.spec.ts \
  e2e/specs/local-inspector.spec.ts
node scripts/check-doc-links.mjs
npm run typecheck
npm run lint
npm run konsistent
```

---

## 8. Merge and Exit Criteria

- `GET /api/inspector/status` returns accurate, zero-token `localReviewCapability` across Claude, Codex, and Gemini (`headless` and `sdk`, ready / warning / unavailable).
- `Settings > Models` and `Settings > GitHub Inspector` keep Gemini selectable, show accurate copy, and update inline readiness notices live when switching provider or `Gemini transport`.
- Blocked and passing Gemini Local Inspector workflow runs render accurately in `WorkflowRuns`.
- Playwright E2E specs pass against the built daemon/dashboard with zero live tokens and zero `data-testid` attributes.
- Docs, doc-link check, `npm run build`, `npm run smoke`, `typecheck`, `lint`, and `konsistent` all pass.

---

## 9. Downstream Handoff

- Final implementation phase of `gemini-local-inspector-runner`. Once merged, ask the developer `"Should this feature get a 'what's new' card?"` per `AGENTS.md` before adding any entry to `src/server/whats-new-registry.ts`.
- Future follow-up (explicitly out of scope per D2): enabling Gemini for repository-reading workflow Personas (`persona_review`, `repositoryAccess: "read"`) once native image-evidence parity and Persona citation verification are planned.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified direct dependency on Phase 4 guarantees UI copy and readiness indicators ship only after both Gemini transports (`sdk` and `headless`) are live and tested. Verified `create_task` schedules this phase on `claude` / `claude-opus-5-5` per repository UI standing instructions.
