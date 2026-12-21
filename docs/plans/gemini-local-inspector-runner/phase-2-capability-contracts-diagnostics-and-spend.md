# Phase 2: Shared Capability Contracts, Readiness Helper, Orchestration Seam, Diagnostics, and Spend Plumbing

## 1. Outcome and Engineering Value

1. Immediately eliminate the misleading `"Local Inspector could not verify the review (capability)... Check the missing evidence and submit a fresh snapshot"` blocker by replacing opaque capability failures with structured, actionable operator diagnostics across both ordinary and serial Local Inspector.
2. Establish the shared, backward-compatible contracts for Gemini repository workloads (`purpose`-aware gating, `execution.transport`, `actualModel`, `billing`, append-only `RepositoryCapabilityReason`, fail-closed `quotaOnly` spend ledger attribution for any non-`"api"` Gemini billing, `gemini-pro-orchestrator-*` 1M context window, and the shared read-only `LocalReviewCapability` / `resolveLocalInspectorCapability()` model).
3. Install the clean `REPOSITORY_PROVIDERS.gemini` dispatch seam and internal merge-train activation gate (`GEMINI_LOCAL_INSPECTOR_READY = false`) so Phases 3 (`sdk`) and 4 (`headless`) plug in as complete, tested vertical slices without creating an unwarned intermediate release window before Phase 5 ships D3/D5 Settings UI readiness.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** Planning session PR merged (publishes [plan.md](plan.md), [phased-plan.md](phased-plan.md), and this file).
- **Concurrency:** Independent of Phase 1 (Wave 1 concurrent); touches `src/shared/`, `src/server/`, and `test/` with zero file overlap with Phase 1.
- **Target repository:** `mission-control` (default).

---

## 3. Scope and Explicit Non-Goals

### In scope
1. **Shared repository-access contracts (`src/shared/repository-access.ts`):**
   - Add `WORKLOAD_PROVIDERS = ["claude", "codex", "gemini"] as const` (`WorkloadProvider`), `INSPECTOR_REPOSITORY_PROVIDERS = ["claude", "codex", "gemini"] as const`, and `PERSONA_REPOSITORY_PROVIDERS = ["claude", "codex"] as const`.
   - Update `isRepositoryReviewProvider(value: string, purpose?: "inspector_review" | "persona_review")` so `inspector_review` allows `"claude" | "codex" | "gemini"` while `persona_review` remains `"claude" | "codex"` (D2).
   - Extend `PersonaWorkloadRequestSchema.execution` with `provider: z.enum(WORKLOAD_PROVIDERS)` and `transport: z.enum(["headless", "sdk"]).optional()`, plus refinements enforcing:
     - `provider === "gemini"` requires `transport` and requires `accounting.purpose === "inspector_review"`.
     - `provider !== "gemini"` forbids `transport`.
   - Append to `RepositoryCapabilityReason`: `"unsupported_provider"`, `"unsupported_transport"`, `"missing_binary"`, `"unsupported_purpose"`.
   - Add optional `actualModel: id.optional()` and `billing: z.enum(["quota-only", "api", "unknown"]).optional()` to both `completed` and `failed` arms of `PersonaWorkloadResultSchema`.
2. **Model context window fix (`src/shared/model.ts`):**
   - Update `defaultWindowForModel` to recognize `gemini-pro-orchestrator-*` as `1_048_576` (matching `agyContextWindowSize` in `src/server/harness/gemini/meta.ts`).
3. **Fail-closed quota-only spend support (`src/shared/llm-spend.ts`, `src/server/spend-ledger.ts`, `src/server/workflows/repository-review.ts`):**
   - Add optional `quotaOnly?: true` to `LlmSpendModelUsage` (`src/shared/llm-spend.ts`).
   - Update `recordSpendReport` (`src/server/spend-ledger.ts`) so `m.quotaOnly === true` records normalized tokens with `costUsd: null`, `basis: "unpriced"`, `pricingVersion: ""` instead of calling `runner.price(m)` (D8).
   - Update `reportInspectorSpend` (`src/server/workflows/repository-review.ts`) with a `"gemini"` branch that reads normalized non-overlapping Gemini tokens (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`), uses `result.actualModel ?? execution.model` as `modelId` (D5), and **sets `quotaOnly: true` whenever `result.billing !== "api"`** (so `"quota-only"`, `"unknown"`, and omitted Gemini billing all fail closed to unpriced USD; only confirmed metered `"api"` runs are priced via `geminiRunner.price` at Standard API rates).
4. **Shared read-only readiness model (`src/shared/types.ts`, `src/server/inspector/config.ts`):**
   - Add `LocalReviewCapability`:
     ```ts
     export interface LocalReviewCapability {
       status: "ready" | "warning" | "unavailable";
       transport: GeminiTransport | null;
       authState: "verified" | "unverified" | "missing" | "not_applicable";
       message: string | null;
       detail: string | null;
     }
     ```
   - Implement `resolveLocalInspectorCapability()` in `src/server/inspector/config.ts` (zero model calls, zero token spend) plus an in-memory `headless` auth-failure latch (`recordHeadlessAuthFailure(kind, message)` / `clearHeadlessAuthFailure()`, consumed by Phase 4 and reset on provider/transport change):
     - Claude / Codex -> `ready`, `transport: null`, `authState: "not_applicable"`.
     - `runner.unknown` (e.g., `gemini` while `gemini-integration` off) -> `unavailable`, `authState: "not_applicable"`.
     - Gemini while `GEMINI_LOCAL_INSPECTOR_READY` is `false` (and test override unset) -> `unavailable`, `authState: "not_applicable"`, naming Gemini, transport, and `Settings > Models`.
     - Gemini `sdk` -> `geminiGenAiAuth(executableChildEnv(process.env))` present => `ready`, `authState: "verified"`; absent => `unavailable`, `authState: "missing"` (`GEMINI_SDK_NO_CREDENTIAL`).
     - Gemini `headless` -> missing `agy` => `unavailable`, `authState: "missing"` (`AGY_NOT_INSTALLED_REMEDY`); outdated `agy` => `unavailable`, `authState: "not_applicable"` (`AGY_TOO_OLD_REMEDY`); latched `signed-out` / `interactive-prompt` / `unsupported-account` => `unavailable`, `authState: "missing"` with exact Gemini remedy; otherwise binary/version verified with `authState: "unverified"` (`warning` when D5 model fallback applies, disclosing both model fallback and runtime auth check; `ready` otherwise with `detail` noting sign-in/account eligibility is checked at run).
5. **Orchestration seam, internal activation gate, and provider stubs (`providers.ts`, `executor.ts`, `credentials.ts`, `contracts.ts`, `local-ownership.ts`, `repository-review.ts`):**
   - Widen provider types in `contracts.ts`, `executor.ts`, `providers.ts`, `credentials.ts`, `local-ownership.ts`, and `repository-review.ts` from `"claude" | "codex"` to `WorkloadProvider`.
   - Export `GEMINI_LOCAL_INSPECTOR_READY = false` and `isGeminiLocalInspectorActive(env = process.env)` (`GEMINI_LOCAL_INSPECTOR_READY || env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST === "1"`) in `providers.ts`, shared by both `resolveLocalInspectorCapability()` and workflow dispatch.
   - Add thin stub modules `src/server/workflows/persona-workload/gemini-sdk-provider.ts` and `src/server/workflows/persona-workload/gemini-agy-provider.ts` exporting `runGeminiSdkRepositoryWorkload` and `runGeminiAgyRepositoryWorkload` that throw `new RepositoryCapabilityError("unsupported_transport")` until Phases 3 and 4 replace them.
   - Route `REPOSITORY_PROVIDERS.gemini` by `launch.request.execution.transport` (failing closed with `RepositoryCapabilityError("unsupported_transport")` when `!isGeminiLocalInspectorActive()`).
   - Propagate `actualModel` and `billing` through `RepositoryProviderResult`, `LocalRepositoryWorkloadOwnership.runProvider`, `repositoryWorkerResult`, and `LocalPersonaWorkloadExecutor` terminal results.
   - Update `local-inspector-serial.ts` and `engine.ts` (`reviewLocally`) to include `transport: geminiTransportChoice()` in `execution` when `provider === "gemini"` (automatically binding `transport` into the serial `identity` digest in `local-inspector-serial.ts`).
6. **Actionable workflow diagnostics (`local-inspector.ts`, `local-inspector-serial.ts`, `engine.ts`):**
   - Replace the generic `"capability"` fallback in `local-inspector.ts` with explicit, actionable operator messages for:
     - `resolved.runner.unknown` (naming when `gemini` is turned off by `gemini-integration` vs. unknown provider, pointing to `Settings > Feature flags` or `Settings > Models`).
     - `missing_binary` (`agy` missing -> `AGY_NOT_INSTALLED_REMEDY` + switching transport/provider in `Settings > Models`).
     - `unverified_build` (`agy` too old -> `AGY_TOO_OLD_REMEDY`).
     - `unsupported_transport` / `capability_mismatch` (naming the provider and active Gemini transport + `Settings > Models`, never blaming "missing evidence" or "submit a fresh snapshot").
     - `authentication` (provider-specific repair copy: Gemini SDK vs. Antigravity login/unsupported account, never Claude/Codex login advice).
     - `token_exhausted` (reset time when present + `agy usage` / switch-model guidance for Gemini).
   - Update Persona `repositoryAccess: "read"` refusal in `engine.ts:1384-1389` to state clearly that Local Inspector supports Gemini while repository-reading Personas currently require Claude Code or Codex.

### Explicit non-goals
- Do **not** implement the `@google/genai` MCP tool loop (Phase 3) or the `agy acp` provider adapter (Phase 4).
- Do **not** expose `InspectorStatus.localReviewCapability` over HTTP or edit React Settings components (Phase 5).
- Do **not** alter Claude Code or Codex execution behavior.

---

## 4. Repository Findings and Inherited Contracts

- `src/server/workflows/local-inspector-serial.ts:184` currently collapses `!review.supportsInspectorUnits()`, `!comparison.head`, `resolved.runner.unknown`, and `!isRepositoryReviewProvider(provider)` into a single `new ReviewGap("capability")` with no detail.
- `src/server/workflows/local-inspector.ts:181-198` maps any unrecognized `result.reason` in automatic mode to `"Local Inspector could not verify the review (" + result.reason + "). Merge remains on hold. Check the missing evidence and submit a fresh snapshot."`
- `src/server/workflows/local-inspector-ledger.ts` already passes `gap.detail` when `gap.code === "authentication"`; extending `repair` propagation safely for daemon-authored capability/quota diagnostics (never raw provider text or repository data) keeps secret safety intact.
- `test/request-collection-bounds.test.ts` and `test/external-collection-limits.test.ts` enforce bounded schemas on all Zod schemas - ensure every added field in `repository-access.ts` is bounded (`id` has `.max(200)`).

---

## 5. Implementation Steps (Execution Order)

1. Update `src/shared/repository-access.ts` with purpose-aware `WORKLOAD_PROVIDERS` / `isRepositoryReviewProvider`, `execution.transport`, append-only `RepositoryCapabilityReason`, and optional `actualModel` / `billing` on `PersonaWorkloadResultSchema`.
2. Update `src/shared/model.ts` (`defaultWindowForModel` for `gemini-pro-orchestrator-*`), `src/shared/types.ts` (`LocalReviewCapability`), and `src/shared/llm-spend.ts` + `src/server/spend-ledger.ts` (`quotaOnly`).
3. Update `src/server/workflows/persona-workload/` types (`contracts.ts`, `credentials.ts`, `providers.ts`, `executor.ts`, `local-ownership.ts`), add `GEMINI_LOCAL_INSPECTOR_READY = false` / `isGeminiLocalInspectorActive()`, and add the two stub files (`gemini-sdk-provider.ts`, `gemini-agy-provider.ts`).
4. Implement `resolveLocalInspectorCapability()` and the in-memory `headless` auth-failure latch in `src/server/inspector/config.ts`.
5. Update `src/server/workflows/repository-review.ts` (`binary` lookup helper accepting `"agy"`, `reportInspectorSpend` Gemini branch setting `quotaOnly: true` whenever `result.billing !== "api"`, structured error propagation).
6. Update `src/server/workflows/local-inspector-serial.ts`, `src/server/workflows/local-inspector.ts`, and `src/server/workflows/engine.ts` (`reviewLocally` and Persona `repositoryAccess: "read"`) to pass `transport` for Gemini and emit actionable, daemon-authored diagnostics for every capability/auth/quota refusal.
7. Update and add focused unit tests covering all new contracts, `resolveLocalInspectorCapability()` auth/readiness states, spend attribution for all four Gemini billing states (`"api"`, `"quota-only"`, `"unknown"`, omitted), diagnostics, and Claude/Codex compatibility.

---

## 6. Data, API, and Compatibility Details

- **No SQLite migration required.**
- **Append-only ID rule (`docs/agent-guides/change-contracts.md`):** Only append new literals to `RepositoryCapabilityReason`; never rename or reorder existing literals.
- **Backward compatibility:** Existing `PersonaWorkloadRequest` payloads for `claude` and `codex` without `transport` remain 100% valid; existing `PersonaWorkloadResult` payloads without `actualModel`/`billing` remain 100% valid.
- **Safety:** Only daemon-authored diagnostic strings reach workflow blocker reasons; raw provider text and credentials remain scrubbed/redacted.

---

## 7. Tests and Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx \
  test/persona-workload-contract.test.ts \
  test/local-inspector-serial.test.ts \
  test/local-inspector-accounting.test.ts \
  test/workflow-local-inspector.test.ts \
  test/gemini-pricing.test.ts \
  test/inspector-diff-bytes.test.ts \
  test/inspector-status.test.ts \
  test/request-collection-bounds.test.ts \
  test/external-collection-limits.test.ts
npm run typecheck
npm run lint
npm run konsistent
```

---

## 8. Merge and Exit Criteria

- `PersonaWorkloadRequestSchema` accepts `gemini` + `transport` for `inspector_review` and refuses `gemini` for `persona_review`.
- Serial and ordinary Local Inspector configured on Gemini (or with `gemini-integration` disabled) fail closed with exact, actionable diagnostics naming the cause and `Settings > Models` / `Settings > Feature flags` (never `"Check the missing evidence and submit a fresh snapshot"`).
- `reportInspectorSpend` + `recordSpendReport` record Gemini tokens priced when `billing: "api"` and **unpriced (`costUsd: null`, `basis: "unpriced"`)** for `"quota-only"`, `"unknown"`, and omitted billing.
- `resolveLocalInspectorCapability()` accurately computes `status` and `authState` across Claude, Codex, `runner.unknown`, inactive gate, `sdk` verified/missing, and `headless` missing/outdated/latched-auth-failure/fallback/`unverified`.
- `defaultWindowForModel("gemini-pro-orchestrator-neon")` returns `1_048_576` (`longContext: true`).
- All Claude and Codex Local Inspector tests pass unchanged; `typecheck`, `lint`, and `konsistent` pass.

---

## 9. Downstream Handoff

- **Phase 3 owns:** Replacing the stub in `src/server/workflows/persona-workload/gemini-sdk-provider.ts`, adding Gemini SDK credential keys to `credentials.ts`, and making `providerBinary` optional for `transport === "sdk"`, tested via `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1` while `GEMINI_LOCAL_INSPECTOR_READY` remains `false`.
- **Phase 4 owns:** Replacing the stub in `src/server/workflows/persona-workload/gemini-agy-provider.ts`, calling `recordHeadlessAuthFailure` / `clearHeadlessAuthFailure` on auth failures vs. success, applying Phase 1 `agy` env/isolation findings in `credentials.ts` and `local-ownership.ts`, and registering `spawn` in `test/executable-contracts.test.ts`.
- **Phase 5 owns:** Exposing `resolveLocalInspectorCapability()` as `InspectorStatus.localReviewCapability`, rendering inline Settings/Workflow UI notices, running Playwright E2E, and flipping `GEMINI_LOCAL_INSPECTOR_READY = true` (removing the temporary test override).
- **Must not change in later phases:** `execution.transport` contract, `RepositoryCapabilityReason` literal names, fail-closed `billing !== "api"` -> `quotaOnly: true` semantics, `LocalReviewCapability.authState` semantics, or `persona_review` Gemini refusal without an explicit scope expansion.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified zero file overlap with Phase 1 (Wave 1 concurrent). Confirmed contracts consumed by Phases 3, 4, and 5 are defined cleanly here.
- **Revision 3 audit (Plan Validation Repair Round 2):** Added fail-closed D8 accounting for `billing: "unknown"` and omitted Gemini billing (`billing !== "api"` -> `quotaOnly: true`), introduced shared `LocalReviewCapability` / `resolveLocalInspectorCapability()` with `authState` and the `headless` auth-failure latch, and added the internal `GEMINI_LOCAL_INSPECTOR_READY` merge-train gate so Phases 3 and 4 never expose an unwarned intermediate rollout window ahead of Phase 5.
