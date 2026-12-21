# Phase 5: Configuration UI, Readiness Status, Documentation, Playwright E2E, and Activation Cutover

## 1. Outcome and Engineering Value

Make Gemini Local Inspector configuration transparent and self-diagnosing in the dashboard and complete the coordinated rollout cutover: expose Phase 2's shared read-only `resolveLocalInspectorCapability()` (including `authState`, `blocksExecution`, and Phase 4's non-blocking advisory `headless` auth-failure latch) on `GET /api/inspector/status`, keep Gemini selectable (D3), surface inline readiness warnings, unknown-auth disclosures, and D5 model-fallback notices in `Settings > Models` and `Settings > GitHub Inspector`, verify actionable blocked-run diagnostics in `WorkflowRuns`, update operator documentation, cover the UI end-to-end with fixture-backed Playwright specs (including re-auth latch recovery), and atomically flip `GEMINI_LOCAL_INSPECTOR_READY = true` once both transports have recorded live verification in `spike-findings.md`.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** **Phase 4** ([phase-4-gemini-agy-headless-local-inspector-provider.md](phase-4-gemini-agy-headless-local-inspector-provider.md)) merged.
- **Mandatory pre-activation live verification gate:** Before flipping `GEMINI_LOCAL_INSPECTOR_READY = true`, confirm `docs/plans/gemini-local-inspector-runner/spike-findings.md` records live verification for **both** transports:
  - `sdk`: `PASS` in Phase 1, OR a passing live `scripts/probe-repository-providers.mjs --gemini-sdk` run (testing the selected two-stage or single-stage finalization strategy against live Gemini 2.5 / 3.x models) recorded in `spike-findings.md`.
  - `headless`: `PASS` in Phase 1, OR a passing live `scripts/probe-repository-providers.mjs --gemini-headless` run (verifying live `call_mcp_tool` permission exchange, built-ins, and `audit.jsonl.seal`) recorded in `spike-findings.md`.
  - If either transport lacks recorded live verification, do **not** activate that unverified transport (keep it gated until verified).
- **Target repository:** `mission-control` (default).
- **Recommended model (standing instruction):** **Claude Opus 5.5 (`claude-opus-5-5`)** because this phase modifies UI components and adds Playwright E2E specs.

---

## 3. Scope and Explicit Non-Goals

### In scope
1. **Expose shared daemon readiness projection (`src/shared/types.ts`, `src/server/routes.ts`):**
   - Attach Phase 2's `LocalReviewCapability` (`status`, `transport`, `authState`, `blocksExecution`, `message`, `detail`) to `InspectorStatus` as `localReviewCapability?: LocalReviewCapability`.
   - Wire `GET /api/inspector/status` (`src/server/routes.ts`) directly to Phase 2's shared `resolveLocalInspectorCapability()` (zero model calls, zero token spend), guaranteeing Settings UI and workflow preflight share identical readiness semantics:
     - `runner.unknown` -> `unavailable` (`authState: "not_applicable"`, `blocksExecution: true`).
     - Gemini `sdk`: credentials present -> `ready` (`authState: "verified"`, `blocksExecution: false`); absent -> `unavailable` (`authState: "missing"`, `blocksExecution: true`, `GEMINI_SDK_NO_CREDENTIAL`).
     - Gemini `headless` (`agy`):
       - Missing `agy` -> `unavailable` (`authState: "missing"`, `blocksExecution: true`, `AGY_NOT_INSTALLED_REMEDY`).
       - Outdated `agy` -> `unavailable` (`authState: "not_applicable"`, `blocksExecution: true`, `AGY_TOO_OLD_REMEDY`).
       - Advisory latched `signed-out` / `interactive-prompt` / `unsupported-account` failure from the last `headless` run -> `unavailable` (`authState: "missing"`, `blocksExecution: false`, exact Gemini remedy + detail noting that retrying a review after `agy login` re-verifies automatically and clears this warning on success).
       - Binary + version verified with no latched auth failure -> `authState: "unverified"`, `blocksExecution: false` (`warning` when D5 fallback applies; `ready` otherwise with `detail` noting binary/version verified and Antigravity sign-in/account eligibility checked at run).
     - Claude / Codex -> `ready` (`transport: null`, `authState: "not_applicable"`, `blocksExecution: false`).
2. **Browser state & Settings UI (`src/web/useInspector.ts`, `src/web/components/LlmSettingsPanel.tsx`, `src/web/components/InspectorSettingsPanel.tsx`):**
   - Propagate `localReviewCapability` from `/api/inspector/status` in `useInspector.ts`.
   - In `LlmSettingsPanel.tsx`:
     - Keep Gemini selectable in `ProviderSelect` (D3).
     - Call `void inspector.refresh()` when `GeminiTransportGroup` commits a `geminiTransport` change (and clear Phase 2's advisory `headless` auth-failure latch on transport/provider change via the config route) so `InspectorModelGroup` updates its readiness note immediately without waiting for a poll tick.
     - Render the `localReviewCapability` inline note beneath the Inspector row in `InspectorModelGroup` whenever `inspector.config?.localReview` is enabled and either `status !== "ready"` OR `authState === "unverified"`.
   - In `InspectorSettingsPanel.tsx`:
     - Update the outdated provider hint copy (which currently says only Claude and Codex) so it accurately describes Claude, Codex, and Gemini (diff-only for GitHub Inspector on Codex/Gemini; read-only repository MCP tools for Local Inspector on Claude, Codex, and Gemini).
     - On the **Local review** card (shown when `localInspectorPreview` is enabled), display an inline status/warning notice whenever `localReview` is enabled and `localReviewCapability.status !== "ready"` or `authState === "unverified"`, with a direct `"Open it in Models ->"` button navigating to `("models", "models/inspector")`.
3. **Coordinated production activation cutover (`src/server/workflows/persona-workload/providers.ts`):**
   - After confirming both `sdk` and `headless` have recorded live verification in `spike-findings.md`, flip `GEMINI_LOCAL_INSPECTOR_READY = true` and remove the temporary `MISSION_GEMINI_LOCAL_INSPECTOR_TEST` override so both verified transports activate atomically alongside full D3/D5 Settings readiness UI (reusing existing `gemini-integration` + `local-inspector-review` preview flags per D4) and the activated Persona `repositoryAccess: "read"` refusal wording (`"Repository-reading Personas currently require Claude Code or Codex (Gemini is supported for Local Inspector reviews only)..."`).
4. **Workflow Runs diagnostics check (`src/web/workflows/WorkflowRuns.tsx`):**
   - Verify blocked Local Inspector runs (and blocked repository-reading Persona runs on Gemini) display the full actionable diagnostic text without truncation or misleading copy, adjusting layout/wording if needed.
5. **Documentation updates:**
   - Update `docs/repository-review-workloads.md` (document Gemini `headless` and `sdk` Local Inspector support, D6 `agy acp` best-effort ACP permission-denial posture vs. Claude/Codex sandboxes, `persona_review` still Claude/Codex, D8 fail-closed unpriced accounting for `"quota-only"` and `"unknown"` across completed and failed multi-turn runs, and shared `LocalReviewCapability` + non-blocking re-auth recovery semantics).
   - Update `docs/configuration.md` and `docs/inspector-and-shipping.md` (document Gemini Local Inspector runner setup, `headless` vs. `sdk` prerequisites, `authState: "unverified"` vs. advisory latched auth failures and automatic recovery after `agy login`, D5 model fallback disclosure, and troubleshooting).
6. **Playwright E2E specs (`e2e/specs/`) & static render / status tests (`test/`):**
   - Add focused Playwright E2E coverage (new spec or additions to `e2e/specs/settings-models-gemini.spec.ts` and `e2e/specs/local-inspector.spec.ts`) exercising:
     - Selecting Gemini (or inheriting app-wide Gemini) for Inspector in `Settings > Models` with `localReview` on: verifying inline `unavailable` warning when `sdk` lacks `GEMINI_API_KEY`, when `headless` lacks `agy`, or when `headless` has an advisory latched auth failure; verifying warning updates live when switching `Gemini transport`; verifying `warning` + `authState: "unverified"` D5 fallback notice; and verifying `ready` + `authState: "unverified"` note when `agy` binary is verified.
     - Viewing the inline Local review readiness warning and `"Open it in Models ->"` navigation in `Settings > GitHub Inspector`.
     - **End-to-end re-auth recovery flow:** fixture-backed `headless` auth failure latches `unavailable` notice in Settings -> subsequent workflow run is still permitted and succeeds -> Settings readiness clears back to `ready` / `warning` automatically.
     - Running a mocked/fixture-backed Local Inspector workflow with Gemini (passing review AND blocked capability/auth/quota review displaying the exact actionable diagnostic in `WorkflowRuns`).
   - Follow `AGENTS.md` E2E rules strictly: **never spend model tokens**, **never add `data-testid` or `getByTestId`** (select by role/label/text), and call `expectContentClearsBorder` if any modal is opened.
   - Update `test/inspector-status.test.ts` and `test/inspector-panel.test.ts` (`renderToStaticMarkup`) covering every `LocalReviewCapability` state (`sdk` ready/unavailable, `headless` missing/outdated/advisory-latched-auth-failure with `blocksExecution: false`/D5-warning/`ready`+`unverified`, Claude/Codex ready) and verify the activated Persona refusal copy once `GEMINI_LOCAL_INSPECTOR_READY = true`.

### Explicit non-goals
- Do **not** add a new user-facing preview feature flag (D4 reuses existing flags).
- Do **not** add browser polling channels, live token-spending auth probes on `/api/inspector/status`, or new topbar page segments.
- Do **not** add a "What's new" card unless the developer explicitly says yes after implementation finishes (per `AGENTS.md` rule).

---

## 4. Repository Findings and Inherited Contracts

- `src/web/useInspector.ts` polls `/api/inspector/config`, `/api/inspector/prs`, and `/api/inspector/status`, and exposes `refresh: reread` specifically so sibling panels (`LlmSettingsPanel.tsx`) can trigger immediate status refreshes after mutating `llm` config.
- `src/web/components/LlmSettingsPanel.tsx:216-222` currently calls `void update({ geminiTransport })` without calling `inspector.refresh()` - fixing this keeps Inspector's readiness note live immediately after toggling transport.
- `src/web/components/InspectorSettingsPanel.tsx:346-350` currently reads: `"Claude receives read-only tools scoped to the worktree; Codex reviews the supplied diff without repository tools."` (outdated once Gemini is supported).
- `scripts/check-doc-links.mjs` runs in CI gates; every doc link edited must resolve cleanly and prose must contain zero em dashes.

---

## 5. Implementation Steps (Execution Order)

1. Verify `docs/plans/gemini-local-inspector-runner/spike-findings.md` records live verification for both `sdk` (`PASS` or passing `--gemini-sdk`) and `headless` (`PASS` or passing `--gemini-headless`).
2. Attach `localReviewCapability?: LocalReviewCapability` to `InspectorStatus` in `src/shared/types.ts` and wire `GET /api/inspector/status` (`src/server/routes.ts`) to Phase 2's `resolveLocalInspectorCapability()`, clearing the advisory `headless` auth latch when provider/transport config changes.
3. Update `src/web/useInspector.ts` to store and expose `localReviewCapability`.
4. Update `src/web/components/LlmSettingsPanel.tsx` (refresh `inspector` on `geminiTransport` change + render inline `localReviewCapability` readiness/fallback/auth-state note in `InspectorModelGroup`).
5. Update `src/web/components/InspectorSettingsPanel.tsx` (updated copy + inline notice on `Local review` card) and verify `src/web/workflows/WorkflowRuns.tsx` blocked-run diagnostic rendering.
6. Flip `GEMINI_LOCAL_INSPECTOR_READY = true` (and remove `MISSION_GEMINI_LOCAL_INSPECTOR_TEST` override) in `src/server/workflows/persona-workload/providers.ts`.
7. Update `docs/repository-review-workloads.md`, `docs/configuration.md`, and `docs/inspector-and-shipping.md`.
8. Update `test/inspector-status.test.ts` and `test/inspector-panel.test.ts`, verify activated Persona refusal copy, build (`npm run build`), run `npm run smoke`, and run focused Playwright E2E specs (`npx playwright test ...`).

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
  test/inspector-panel.test.ts \
  test/workflow-local-inspector.test.ts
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

- `spike-findings.md` confirms live verification for both `sdk` and `headless` prior to activation cutover.
- `GET /api/inspector/status` returns accurate, zero-token `localReviewCapability` (`status`, `authState`, `blocksExecution`) across Claude, Codex, and Gemini (`sdk` verified/missing; `headless` missing/outdated/advisory-latched-auth-failure with `blocksExecution: false`/D5-warning/`ready`+`unverified`).
- `Settings > Models` and `Settings > GitHub Inspector` keep Gemini selectable, show accurate copy, update inline readiness/auth-state notices live when switching provider or `Gemini transport`, and clear a latched `headless` auth failure automatically after a succeeding review.
- `GEMINI_LOCAL_INSPECTOR_READY` is flipped to `true` (temporary test override removed), activating both live-verified Gemini Local Inspector transports atomically with the readiness UI and activated Persona refusal copy.
- Blocked and passing Gemini Local Inspector workflow runs render accurately in `WorkflowRuns`.
- Playwright E2E specs pass against the built daemon/dashboard with zero live tokens and zero `data-testid` attributes.
- Docs, doc-link check, `npm run build`, `npm run smoke`, `typecheck`, `lint`, and `konsistent` all pass.

---

## 9. Downstream Handoff

- Final implementation phase of `gemini-local-inspector-runner`. Once merged, ask the developer `"Should this feature get a 'what's new' card?"` per `AGENTS.md` before adding any entry to `src/server/whats-new-registry.ts`.
- Future follow-up (explicitly out of scope per D2): enabling Gemini for repository-reading workflow Personas (`persona_review`, `repositoryAccess: "read"`) once native image-evidence parity and Persona citation verification are planned.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified direct dependency on Phase 4 and `claude-opus-5-5` scheduling per UI standing instructions.
- **Revision 3 audit (Plan Validation Repair Round 2):** Consumed Phase 2's shared `resolveLocalInspectorCapability()` and assigned Phase 5 the atomic `GEMINI_LOCAL_INSPECTOR_READY = true` cutover.
- **Revision 4 audit (Plan Validation Repair Round 4):** Added pre-activation live verification entry criteria for both `sdk` and `headless`, and added end-to-end UI/E2E verification of the non-blocking `headless` auth-latch recovery flow.
- **Revision 5 audit (Plan Validation Repair Round 5):** Verified that flipping `GEMINI_LOCAL_INSPECTOR_READY = true` activates the updated Persona `repositoryAccess: "read"` refusal wording alongside both transports and verified it in `test/workflow-local-inspector.test.ts`.
