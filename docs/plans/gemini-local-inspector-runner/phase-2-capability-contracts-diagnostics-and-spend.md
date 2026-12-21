# Phase 2: Shared Capability Contracts, Readiness Helper, Failure Telemetry, Orchestration Seam, Diagnostics, and Spend Plumbing

## 1. Outcome and Engineering Value

1. Immediately eliminate the misleading `"Local Inspector could not verify the review (capability)... Check the missing evidence and submit a fresh snapshot"` blocker by replacing opaque capability failures with structured, actionable operator diagnostics across both ordinary and serial Local Inspector.
2. Establish the shared, backward-compatible contracts for Gemini repository workloads (`isRepositoryReviewProvider(value, purpose = "persona_review")`, `execution.transport`, `actualModel`, `billing`, canonical 5-field `GeminiWorkloadUsage`, `ProviderFailure.telemetry` propagation for failed multi-turn usage accounting, append-only `RepositoryCapabilityReason`, fail-closed `quotaOnly` spend ledger attribution for any non-`"api"` Gemini billing, `gemini-pro-orchestrator-*` 1M context window, and the shared read-only `LocalReviewCapability` model with `blocksExecution` separating hard preflight checks from the advisory `headless` auth-failure latch).
3. Install the clean `REPOSITORY_PROVIDERS.gemini` dispatch seam, staged-accurate Persona diagnostics, and internal merge-train activation gate (`GEMINI_LOCAL_INSPECTOR_READY = false`) so Phases 3 (`sdk`) and 4 (`headless`) plug in as complete, tested vertical slices without creating an unwarned intermediate release window before Phase 5 ships D3/D5 Settings UI readiness.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** Planning session PR merged (publishes [plan.md](plan.md), [phased-plan.md](phased-plan.md), and this file).
- **Concurrency:** Independent of Phase 1 (Wave 1 concurrent); touches `src/shared/`, `src/server/`, `test/`, and a focused browser diagnostic spec under `e2e/specs/` with zero file overlap with Phase 1.
- **Target repository:** `mission-control` (default).

---

## 3. Scope and Explicit Non-Goals

### In scope
1. **Shared repository-access contracts (`src/shared/repository-access.ts`):**
   - Add `WORKLOAD_PROVIDERS = ["claude", "codex", "gemini"] as const` (`WorkloadProvider`), `INSPECTOR_REPOSITORY_PROVIDERS = ["claude", "codex", "gemini"] as const`, and `PERSONA_REPOSITORY_PROVIDERS = ["claude", "codex"] as const`.
   - Standardize the exact signature:
     `isRepositoryReviewProvider(value: string, purpose: "inspector_review" | "persona_review" = "persona_review"): value is WorkloadProvider`
     - When `purpose` is omitted, it defaults fail-closed to `"persona_review"` (`["claude", "codex"]`), preserving compatibility for existing callers while keeping repository-reading Personas strictly gated under D2.
     - Explicit `"inspector_review"` permits `"claude" | "codex" | "gemini"`.
   - Extend `PersonaWorkloadRequestSchema.execution` with `provider: z.enum(WORKLOAD_PROVIDERS)` and `transport: z.enum(["headless", "sdk"]).optional()`, plus refinements enforcing:
     - `provider === "gemini"` requires `transport` and requires `accounting.purpose === "inspector_review"`.
     - `provider !== "gemini"` forbids `transport`.
   - Append to `RepositoryCapabilityReason`: `"unsupported_provider"`, `"unsupported_transport"`, `"missing_binary"`, `"unsupported_purpose"`.
   - Define the canonical 5-field snake_case `GeminiWorkloadUsage` type (`{ input_tokens: number; output_tokens: number; reasoning_output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number }`) emitted by both Gemini adapters on completed results and failure telemetry.
   - Add optional `actualModel: id.optional()` and `billing: z.enum(["quota-only", "api", "unknown"]).optional()` to both `completed` and `failed` arms of `PersonaWorkloadResultSchema`.
2. **Failed-execution usage telemetry contract (`src/server/llm/provider-failure.ts`, `src/repository-mcp/provider.ts`, `local-ownership.ts`, `executor.ts`, `repository-review.ts`):**
   - Add optional `telemetry?: { usage?: Record<string, unknown>; actualModel?: string; billing?: "quota-only" | "api" | "unknown" }` to `ProviderFailure`.
   - Update `repositoryWorkerResult` (`src/repository-mcp/provider.ts`), `LocalRepositoryWorkloadOwnership.runProvider`, and `LocalPersonaWorkloadExecutor` to forward `telemetry.usage`, `telemetry.actualModel`, and `telemetry.billing` onto the `failed` `PersonaWorkloadResult` arm when a provider throws `ProviderFailure`.
   - Update `repository-review.ts` so `reportInspectorSpend` is invoked for **both `completed` and `failed` workload results** whenever `result.usage` is present (using the exact same canonical mapping and D8 fail-closed billing rule below).
3. **Model context window fix (`src/shared/model.ts`):**
   - Update `defaultWindowForModel` to recognize `gemini-pro-orchestrator-*` as `1_048_576` (matching `agyContextWindowSize` in `src/server/harness/gemini/meta.ts`).
4. **Fail-closed quota-only spend support (`src/shared/llm-spend.ts`, `src/server/spend-ledger.ts`, `src/server/workflows/repository-review.ts`):**
   - Add optional `quotaOnly?: true` to `LlmSpendModelUsage` (`src/shared/llm-spend.ts`).
   - Update `recordSpendReport` (`src/server/spend-ledger.ts`) so `m.quotaOnly === true` records normalized tokens with `costUsd: null`, `basis: "unpriced"`, `pricingVersion: ""` instead of calling `runner.price(m)` (D8).
   - Update `reportInspectorSpend` (`src/server/workflows/repository-review.ts`) with a `"gemini"` branch that reads the canonical 5-field `GeminiWorkloadUsage` (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) and maps them deterministically onto `LlmSpendModelUsage` (`input`, `output`, `reasoningOutput`, `cacheRead`, `cacheWrite`), uses `result.actualModel ?? execution.model` as `modelId` (D5), and **sets `quotaOnly: true` whenever `result.billing !== "api"`** (so `"quota-only"`, `"unknown"`, and omitted Gemini billing all fail closed to unpriced USD; only confirmed metered `"api"` runs are priced via `geminiRunner.price` at Standard API rates).
5. **Shared read-only readiness model with zero-token model inventory and non-blocking advisory auth state (`src/shared/types.ts`, `src/server/inspector/config.ts`):**
   - Add `LocalReviewCapability`:
     ```ts
     export interface LocalReviewCapability {
       status: "ready" | "warning" | "unavailable";
       transport: GeminiTransport | null;
       authState: "verified" | "unverified" | "missing" | "not_applicable";
       blocksExecution: boolean;
       message: string | null;
       detail: string | null;
     }
     ```
   - Implement `resolveLocalInspectorCapability({ offeredAgyModelIds } = {})` in `src/server/inspector/config.ts` (zero model calls, zero token spend) plus shared daemon-process per-transport in-memory advisory auth state (`recordGeminiAuthFailure(transport, kind, message, credentialDigest?)` / `recordGeminiAuthVerified(transport, credentialDigest?)` / `clearGeminiAuthState(transport?)`, updated strictly in the **daemon** from `LocalPersonaWorkloadExecutor` / `repository-review.ts` using the worker's terminal `PersonaWorkloadResult` and daemon-held credential digest, never called inside the separate provider worker process, and reset on provider/transport change or SDK credential-digest change):
     - **Zero-token `agy` model inventory source:** `offeredAgyModelIds?: readonly string[]` is supplied from the daemon's existing `HarnessModelCatalogService.cachedModelIds("gemini")` (populated asynchronously by zero-token `discoverAgyModels` / `agy models` in `src/server/harness/gemini/model-catalog.ts`; never spawns a live ACP session on status reads). Match the configured model after normalizing via `normalizeHarnessModelSelection("gemini", model.id, effort).model`:
       - When `offeredAgyModelIds` is non-empty and includes the normalized model ID -> no fallback expected (`status: "ready"` when prerequisites pass).
       - When `offeredAgyModelIds` is non-empty and does NOT include the normalized model ID -> `status: "warning"` explicitly disclosing that `agy` does not offer `<model>` on this account and will fall back to its account default model per D5.
       - When `offeredAgyModelIds` is empty/unavailable (cold start before first `agy models` discovery or discovery unavailable): if the normalized model ID is absent from `AGY_SHIPPED_MODELS` (e.g., all `MODEL_CATALOG.gemini` API IDs such as `gemini-2.5-pro` / `gemini-3.1-pro-preview`), return `status: "warning"` disclosing D5 account-default fallback; if the normalized model ID IS in `AGY_SHIPPED_MODELS` (e.g., `gemini-4-neon`), still return `status: "warning"` (never a false-positive `ready`) disclosing that the account's offered Antigravity model list is not yet cached so `agy` may fall back to its account default if this account does not offer `<model>`.
     - **Status & auth-state matrix:**
       - Claude / Codex -> `ready`, `transport: null`, `authState: "not_applicable"`, `blocksExecution: false`.
       - `runner.unknown` (e.g., `gemini` while `gemini-integration` off) -> `unavailable`, `authState: "not_applicable"`, `blocksExecution: true`.
       - Gemini while `GEMINI_LOCAL_INSPECTOR_READY` is `false` (and test override unset) -> `unavailable`, `authState: "not_applicable"`, `blocksExecution: true`, naming Gemini, transport, and `Settings > Models`.
       - Gemini `sdk` ->
         - Missing credentials (`!geminiGenAiAuth(executableChildEnv(process.env))`) => `unavailable`, `authState: "missing"`, `blocksExecution: true` (`GEMINI_SDK_NO_CREDENTIAL`).
         - Credentials present + advisory latched `sdk` auth failure (HTTP 401/403 on last `sdk` run with unchanged credential digest) => **`unavailable`, `authState: "missing"`, `blocksExecution: false`** with Gemini SDK auth remedy and `detail` noting that retrying a review after updating credentials re-verifies automatically.
         - Credentials present + prior `sdk` run succeeded with matching credential digest => `ready`, `authState: "verified"`, `blocksExecution: false`.
         - Credentials present + no verified run yet (or credential digest changed) => **`ready`, `authState: "unverified"`, `blocksExecution: false`** with `detail` noting SDK credentials are present and verified on first review run (never reporting mere env presence as verified authentication).
       - Gemini `headless` ->
         - Missing `agy` => `unavailable`, `authState: "missing"`, `blocksExecution: true` (`AGY_NOT_INSTALLED_REMEDY`).
         - Outdated `agy` => `unavailable`, `authState: "not_applicable"`, `blocksExecution: true` (`AGY_TOO_OLD_REMEDY`).
         - Advisory latched `signed-out` / `interactive-prompt` / `unsupported-account` failure => **`unavailable`, `authState: "missing"`, `blocksExecution: false`** with the exact Gemini remedy and `detail` noting that retrying a review after `agy login` re-verifies automatically (ensuring workflow preflight NEVER deadlocks recovery).
         - Binary/version verified + no latched auth failure => `authState: "verified"` if a prior `headless` run succeeded without config change, else `authState: "unverified"`, `blocksExecution: false`, with `status` (`"ready"` vs. `"warning"`) determined by the zero-token `offeredAgyModelIds` / `AGY_SHIPPED_MODELS` check above.
   - Workflow preflight refuses execution **only when `blocksExecution === true`** (never on an advisory `headless` or `sdk` auth latch).
6. **Orchestration seam, internal activation gate, and provider stubs (`providers.ts`, `executor.ts`, `credentials.ts`, `contracts.ts`, `local-ownership.ts`, `repository-review.ts`):**
   - Widen provider types in `contracts.ts`, `executor.ts`, `providers.ts`, `credentials.ts`, `local-ownership.ts`, and `repository-review.ts` from `"claude" | "codex"` to `WorkloadProvider`.
   - Export `GEMINI_LOCAL_INSPECTOR_READY = false` and `isGeminiLocalInspectorActive(env = process.env)` (`GEMINI_LOCAL_INSPECTOR_READY || env.MISSION_GEMINI_LOCAL_INSPECTOR_TEST === "1"`) in `providers.ts`, shared by `resolveLocalInspectorCapability()`, workflow dispatch, and staged Persona diagnostics.
   - Add thin stub modules `src/server/workflows/persona-workload/gemini-sdk-provider.ts` and `src/server/workflows/persona-workload/gemini-agy-provider.ts` exporting `runGeminiSdkRepositoryWorkload` and `runGeminiAgyRepositoryWorkload` that throw `new RepositoryCapabilityError("unsupported_transport")` until Phases 3 and 4 replace them.
   - Route `REPOSITORY_PROVIDERS.gemini` by `launch.request.execution.transport` (failing closed with `RepositoryCapabilityError("unsupported_transport")` when `!isGeminiLocalInspectorActive()`).
   - Propagate `actualModel` and `billing` through `RepositoryProviderResult`, `LocalRepositoryWorkloadOwnership.runProvider`, `repositoryWorkerResult`, and `LocalPersonaWorkloadExecutor` terminal results (both completed and failed).
   - Update `local-inspector-serial.ts` and `engine.ts` (`reviewLocally`) to pass explicit `"inspector_review"` to `isRepositoryReviewProvider`, include `transport: geminiTransportChoice()` in `execution` when `provider === "gemini"` (automatically binding `transport` into the serial `identity` digest in `local-inspector-serial.ts`), and keep Persona `repositoryAccess: "read"` on `"persona_review"`.
7. **Actionable workflow diagnostics (`local-inspector.ts`, `local-inspector-serial.ts`, `engine.ts`):**
   - Replace the generic `"capability"` fallback in `local-inspector.ts` with explicit, actionable operator messages for:
     - `resolved.runner.unknown` (naming when `gemini` is turned off by `gemini-integration` vs. unknown provider, pointing to `Settings > Feature flags` or `Settings > Models`).
     - `missing_binary` (`agy` missing -> `AGY_NOT_INSTALLED_REMEDY` + switching transport/provider in `Settings > Models`).
     - `unverified_build` (`agy` too old -> `AGY_TOO_OLD_REMEDY`).
     - `unsupported_transport` / `capability_mismatch` (naming the provider and active Gemini transport + `Settings > Models`, never blaming "missing evidence" or "submit a fresh snapshot").
     - `authentication` (provider-specific repair copy: Gemini SDK vs. Antigravity login/unsupported account, never Claude/Codex login advice).
     - `token_exhausted` (reset time when present + `agy usage` / switch-model guidance for Gemini).
   - Update Persona `repositoryAccess: "read"` refusal in `engine.ts:1384-1389` using `isGeminiLocalInspectorActive()`:
     - When `!isGeminiLocalInspectorActive()` (Phases 2-4): `"This Persona reads the repository, which currently requires Claude Code or Codex. Choose Claude Code or Codex in Settings > Models."` (never falsely claiming Gemini Local Inspector is already active while adapters remain gated).
     - When `isGeminiLocalInspectorActive()` (Phase 5+ and test opt-in): `"Repository-reading Personas currently require Claude Code or Codex (Gemini is supported for Local Inspector reviews only). Choose Claude Code or Codex for this Persona in Settings > Models."`
8. **Focused Playwright browser coverage for Phase 2's user-visible workflow diagnostics (`e2e/specs/local-inspector-gemini-diagnostics.spec.ts`):**
   - Per `AGENTS.md` (every user-visible copy/behavior change visible in the dashboard requires a Playwright spec in `e2e/` before it lands), add a focused, fixture-backed Playwright spec (zero model tokens, zero `data-testid`) verifying against the built daemon/dashboard that:
     - A Local Inspector workflow run configured on Gemini while gated (or with `gemini-integration` disabled) displays the exact actionable capability diagnostic in `WorkflowRuns` (naming Gemini and `Settings > Models` / `Settings > Feature flags`, and NOT `"Check the missing evidence and submit a fresh snapshot"`).
     - A repository-reading Persona configured on Gemini displays the staged-accurate Persona refusal copy in `WorkflowRuns`.

### Explicit non-goals
- Do **not** implement the `@google/genai` MCP tool loop (Phase 3) or the `agy acp` provider adapter (Phase 4).
- Do **not** expose `InspectorStatus.localReviewCapability` over HTTP or edit React Settings components (Phase 5 owns Settings UI components and Settings E2E specs).
- Do **not** alter Claude Code or Codex execution behavior.

---

## 4. Repository Findings and Inherited Contracts

- `src/server/workflows/local-inspector-serial.ts:184` currently collapses `!review.supportsInspectorUnits()`, `!comparison.head`, `resolved.runner.unknown`, and `!isRepositoryReviewProvider(provider)` into a single `new ReviewGap("capability")` with no detail.
- `src/server/workflows/local-inspector.ts:181-198` maps any unrecognized `result.reason` in automatic mode to `"Local Inspector could not verify the review (" + result.reason + "). Merge remains on hold. Check the missing evidence and submit a fresh snapshot."`
- `src/server/workflows/local-inspector-ledger.ts` already passes `gap.detail` when `gap.code === "authentication"`; extending `repair` propagation safely for daemon-authored capability/quota diagnostics (never raw provider text or repository data) keeps secret safety intact.
- `test/request-collection-bounds.test.ts` and `test/external-collection-limits.test.ts` enforce bounded schemas on all Zod schemas - ensure every added field in `repository-access.ts` is bounded (`id` has `.max(200)`).

---

## 5. Implementation Steps (Execution Order)

1. Update `src/shared/repository-access.ts` with `isRepositoryReviewProvider(value, purpose = "persona_review")`, `WORKLOAD_PROVIDERS`, `GeminiWorkloadUsage`, `execution.transport`, append-only `RepositoryCapabilityReason`, and optional `actualModel` / `billing` on both arms of `PersonaWorkloadResultSchema`.
2. Update `src/shared/model.ts` (`defaultWindowForModel` for `gemini-pro-orchestrator-*`), `src/shared/types.ts` (`LocalReviewCapability` with `blocksExecution`), `src/shared/llm-spend.ts` + `src/server/spend-ledger.ts` (`quotaOnly`), and `src/server/llm/provider-failure.ts` (`telemetry` attachment).
3. Update `src/repository-mcp/provider.ts` and `src/server/workflows/persona-workload/` (`contracts.ts`, `credentials.ts`, `providers.ts`, `executor.ts`, `local-ownership.ts`) to propagate `telemetry` onto failed results, add `GEMINI_LOCAL_INSPECTOR_READY = false` / `isGeminiLocalInspectorActive()`, and add the two stub files (`gemini-sdk-provider.ts`, `gemini-agy-provider.ts`).
4. Implement `resolveLocalInspectorCapability({ offeredAgyModelIds })` and the per-transport advisory auth state (`recordGeminiAuthFailure` / `recordGeminiAuthVerified` / `clearGeminiAuthState`, `blocksExecution: false`) in `src/server/inspector/config.ts`, using `offeredAgyModelIds` (sourced from `HarnessModelCatalogService.cachedModelIds("gemini")`) with `AGY_SHIPPED_MODELS` uncached-catalog fallback semantics and `sdk` `"unverified"`-until-run semantics.
5. Update `src/server/workflows/repository-review.ts` (`binary` lookup helper accepting `"agy"`, `reportInspectorSpend` mapping canonical 5-field `GeminiWorkloadUsage` to `LlmSpendModelUsage` on both completed and failed results with `usage` and setting `quotaOnly: true` whenever `result.billing !== "api"`, structured error propagation).
6. Update `src/server/workflows/local-inspector-serial.ts`, `src/server/workflows/local-inspector.ts`, and `src/server/workflows/engine.ts` (`reviewLocally` and staged-accurate Persona `repositoryAccess: "read"` refusal) to pass explicit purpose, pass `transport` for Gemini, gate preflight only on `blocksExecution === true`, and emit actionable diagnostics.
7. Update and add focused unit tests covering `isRepositoryReviewProvider` omitted/explicit purposes, canonical 5-field `GeminiWorkloadUsage` + `ProviderFailure.telemetry` -> `reportInspectorSpend`, `resolveLocalInspectorCapability()` (covering `offeredAgyModelIds` cached match, cached mismatch, empty-cache API ID warning, empty-cache shipped-ID advisory warning, `sdk` present-but-`unverified` vs. post-run `verified` vs. advisory latched auth failure with `blocksExecution: false`, and `headless` latched auth failure with `blocksExecution: false`), both states of the Persona refusal message (`isGeminiLocalInspectorActive()` `false` vs. `true`), all four Gemini billing states (`"api"`, `"quota-only"`, `"unknown"`, omitted), diagnostics, and Claude/Codex compatibility.
8. Add `e2e/specs/local-inspector-gemini-diagnostics.spec.ts` (zero model tokens, zero `data-testid`), run `npm run build`, and verify the new workflow failure diagnostics render as expected in the dashboard's `WorkflowRuns` view.

---

## 6. Data, API, and Compatibility Details

- **No SQLite migration required.**
- **Append-only ID rule (`docs/agent-guides/change-contracts.md`):** Only append new literals to `RepositoryCapabilityReason`; never rename or reorder existing literals.
- **Backward compatibility:** Existing `PersonaWorkloadRequest` payloads for `claude` and `codex` without `transport` remain 100% valid; existing callers of `isRepositoryReviewProvider(value)` without `purpose` default fail-closed to `"persona_review"`.
- **Safety:** Only daemon-authored diagnostic strings reach workflow blocker reasons; raw provider text and credentials remain scrubbed/redacted.

---

## 7. Tests and Verification Commands

```sh
npm run build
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
npx playwright test e2e/specs/local-inspector-gemini-diagnostics.spec.ts
npm run typecheck
npm run lint
npm run konsistent
```

---

## 8. Merge and Exit Criteria

- `isRepositoryReviewProvider("gemini")` and `isRepositoryReviewProvider("gemini", "persona_review")` both return `false`; `isRepositoryReviewProvider("gemini", "inspector_review")` returns `true`; `PersonaWorkloadRequestSchema` enforces the same.
- Serial and ordinary Local Inspector configured on Gemini (or with `gemini-integration` disabled) fail closed with exact, actionable diagnostics naming the cause and `Settings > Models` / `Settings > Feature flags` (never `"Check the missing evidence and submit a fresh snapshot"`).
- Persona `repositoryAccess: "read"` refusal copy is unit-tested in both states: while `isGeminiLocalInspectorActive()` is `false`, it does not claim Gemini Local Inspector is active; when `true`, it states Gemini is supported for Local Inspector reviews only while repository-reading Personas require Claude Code or Codex.
- Canonical 5-field `GeminiWorkloadUsage` and `ProviderFailure.telemetry` propagate onto `completed` and `failed` `PersonaWorkloadResult`, and `reportInspectorSpend` maps all 5 fields into `LlmSpendModelUsage` (`"api"` priced; `"quota-only"`, `"unknown"`, and omitted unpriced).
- `resolveLocalInspectorCapability({ offeredAgyModelIds })` accurately computes `status`, `authState`, and `blocksExecution` across every case: cached `offeredAgyModelIds` match vs. mismatch, empty-cache API ID and shipped-ID advisory warnings (never false-positive `ready` when account availability is unknown), `sdk` credential presence reported as `authState: "unverified"` until a run succeeds (and `status: "unavailable", authState: "missing", blocksExecution: false` on advisory auth failure), and latched `headless` auth failure reporting `status: "unavailable", authState: "missing", blocksExecution: false` so workflow retries are never deadlocked.
- `e2e/specs/local-inspector-gemini-diagnostics.spec.ts` passes against the built daemon/dashboard (zero model tokens, zero `data-testid`), confirming the operator-visible workflow failure diagnostics render accurately in `WorkflowRuns`.
- `defaultWindowForModel("gemini-pro-orchestrator-neon")` returns `1_048_576` (`longContext: true`).
- All Claude and Codex Local Inspector tests pass unchanged; `npm run build`, `typecheck`, `lint`, and `konsistent` pass.

---

## 9. Downstream Handoff

- **Phase 3 owns:** Replacing `gemini-sdk-provider.ts`, emitting canonical 5-field `GeminiWorkloadUsage` on completed results and `ProviderFailure.telemetry`, wiring daemon-side `recordGeminiAuthFailure("sdk", ..., credentialDigest)` / `recordGeminiAuthVerified("sdk", credentialDigest)` in `executor.ts` / `repository-review.ts` from the worker's returned `PersonaWorkloadResult` and `credentials.ts` digest, adding Gemini SDK credential keys to `credentials.ts`, making `providerBinary` optional for `sdk`, and adding `scripts/probe-repository-providers.mjs --gemini-sdk`, tested via `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1` while `GEMINI_LOCAL_INSPECTOR_READY` remains `false`.
- **Phase 4 owns:** Replacing `gemini-agy-provider.ts`, emitting canonical 5-field `GeminiWorkloadUsage` on completed results and `ProviderFailure.telemetry`, wiring daemon-side `recordGeminiAuthFailure("headless", ...)` / `recordGeminiAuthVerified("headless")` in `executor.ts` / `repository-review.ts` from the worker's returned `PersonaWorkloadResult` (plus re-auth recovery test), applying Phase 1 `agy` env/isolation findings, registering `spawn` in `test/executable-contracts.test.ts`, and adding `scripts/probe-repository-providers.mjs --gemini-headless`.
- **Phase 5 owns:** Passing `modelCatalogs?.cachedModelIds("gemini")` into `resolveLocalInspectorCapability()`, exposing it as `InspectorStatus.localReviewCapability`, rendering inline Settings/Workflow UI notices, running Settings & activated-Gemini Playwright E2E, verifying activated Persona refusal copy, and flipping `GEMINI_LOCAL_INSPECTOR_READY = true` once both transports have recorded live verification.
- **Must not change in later phases:** `isRepositoryReviewProvider` fail-closed default, canonical 5-field `GeminiWorkloadUsage`, `execution.transport` contract, `ProviderFailure.telemetry` contract, fail-closed `billing !== "api"` -> `quotaOnly: true` semantics, `LocalReviewCapability.blocksExecution` non-blocking latch and `authState: "unverified"`-until-run semantics, or `persona_review` Gemini refusal.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified zero file overlap with Phase 1 (Wave 1 concurrent).
- **Revision 3 audit (Plan Validation Repair Round 2):** Added fail-closed D8 accounting for `billing: "unknown"`, shared `LocalReviewCapability`, and internal `GEMINI_LOCAL_INSPECTOR_READY` gate.
- **Revision 4 audit (Plan Validation Repair Round 4):** Standardized `isRepositoryReviewProvider(value, purpose = "persona_review")`, added `blocksExecution` to prevent auth-latch recovery deadlocks, and added `ProviderFailure.telemetry` propagation.
- **Revision 5 audit (Plan Validation Repair Round 5):** Standardized the canonical 5-field snake_case `GeminiWorkloadUsage` representation mapped deterministically to `LlmSpendModelUsage` by `reportInspectorSpend`, and gated Persona `repositoryAccess: "read"` refusal copy on `isGeminiLocalInspectorActive()` (with unit tests for both states) so Phases 2-4 never claim Gemini Local Inspector is active ahead of Phase 5 cutover.
- **PR #2591 Inspector review update:** Grounded D5 fallback readiness in the zero-token `HarnessModelCatalogService.cachedModelIds("gemini")` inventory (with `AGY_SHIPPED_MODELS` advisory warning when uncached), represented `sdk` credential presence as `authState: "unverified"` until a run succeeds (with shared per-transport advisory auth failure latch), and added focused Playwright coverage (`e2e/specs/local-inspector-gemini-diagnostics.spec.ts`) to Phase 2 for its user-visible workflow diagnostic copy changes.
