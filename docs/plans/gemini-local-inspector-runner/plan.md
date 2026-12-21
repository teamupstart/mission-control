# Gemini as a Local Inspector Runner

## 1. Executive Summary

Recent workflow runs blocked with opaque capability errors whenever Inspector resolved to Gemini (either explicitly pinned on Inspector or inherited from the app-wide LLM provider). The installed build already includes prior oversized-diff and quota fixes for Local Inspector, yet `REPOSITORY_REVIEW_PROVIDERS` in `src/shared/repository-access.ts` remains hardcoded to `["claude", "codex"]`.

This plan designs end-to-end support for **Gemini as a Local Inspector runner** across both of Mission Control's Gemini offline transports - **Antigravity CLI (`headless`, `agy acp`)** and **Gen AI SDK (`sdk`, `@google/genai`)** - covering ordinary single-shot reviews, large serial unit reviews, automatic recovery, quota and capacity handling, spend attribution (including failed multi-turn runs), cancellation/timeout boundaries, and operator-facing diagnostics in Settings and Workflow Runs. Repository-reading workflow Personas (`repositoryAccess: "read"`) stay explicitly gated behind clear diagnostics until image-input and citation parity are addressed separately.

---

## 2. Recorded Design Decisions (Grill Interview and Plan Review)

Every load-bearing product, security, rollout, and follow-up choice was settled with the operator:

| ID | Decision Area | Settled Choice |
| --- | --- | --- |
| **D1** | Gemini transport scope | Support **both** Antigravity CLI (`headless`, `agy acp`) and Gen AI SDK (`sdk`, `@google/genai`). |
| **D2** | Workload scope | **Local Inspector first** (ordinary single-shot + large serial unit reviews); repository-reading Personas (`repositoryAccess: "read"`) remain explicitly gated with clear diagnostics. |
| **D3** | Unsupported/unavailable configs | Keep Gemini selectable in Settings, show inline capability/readiness warnings in Settings, and fail closed in workflows with actionable diagnostics (never silently fall back to Claude or Codex). |
| **D4** | Rollout feature-flag gating | Reuse existing `gemini-integration` and `local-inspector-review` (plus `inspector-recovery`) preview flags alongside a measured capability/build gate. |
| **D5** | Model catalog & ID alignment | Keep the shared `MODEL_CATALOG.gemini` catalog and allow `agy` (`headless`) to fall back to the account's default model when the configured ID is not offered by `agy` (recording actual model identity in execution/spend metadata and disclosing fallback). |
| **D6** | `agy acp` isolation bar | Best-effort ACP permission denial: empty `cwd`, private `--gemini-dir`, client `fs`/`terminal` capabilities disabled, `default` ACP mode, and `session/request_permission` approving only `repository` MCP operations while rejecting all other asks. |
| **D7** | `agy acp` structured output | Schema in prompt + strict JSON extraction + at most one bounded in-session repair turn within the same deadline (and serial units continue using existing automatic recovery). |
| **D8** | Quota, capacity & spend attribution | Strict quota-vs-capacity split (no retry loops on quota exhaustion; bounded backoff on transient capacity/503/rate-limit) + honest billing across completed and failed multi-turn runs (only confirmed metered API/Vertex `billing: "api"` runs are priced at Standard API rates; consumer `g1-*`/OAuth `"quota-only"`, unclassified `"unknown"`, and omitted Gemini billing all fail closed to unpriced USD). |
| **D9** | Implementation follow-up | **Create phased implementation plan** (approved on revision 1 review and confirmed in Intent Version 2): decompose into 5 merge-aware phase documents beside `plan.md` and schedule dependency-linked backlog tasks. |

---

## 3. Root-Cause Trace (Current System Behavior)

Tracing the exact failure path in the current codebase explains both why workflows blocked and why the error message misled operators:

1. **Inspector runner resolution (`src/server/inspector/config.ts`):**
   - `inspectorRunner()` resolves `inspector.runner` -> `llmRunnerChoice()` (`llm.runner` -> `MISSION_LLM_RUNNER` -> `"claude"`), gated by `liveLlmRunnerAvailable`.
   - When `gemini-integration` is enabled, `"gemini"` is honoured as a valid `LlmRunnerId` for Inspector.
   - `inspectorModel()` resolves against `MODEL_CATALOG.gemini` (`providerModelDefault("gemini", "deep")` -> `"gemini-2.5-pro"`), and `resolveLlmEffort("gemini", model, effort)` checks `HARNESS_CAPABILITIES.gemini.effort.levelsFor(model)`.
2. **Hard provider allowlist (`src/shared/repository-access.ts`):**
   - `REPOSITORY_REVIEW_PROVIDERS` is `["claude", "codex"] as const`.
   - `PersonaWorkloadRequestSchema.execution.provider` enforces `z.enum(REPOSITORY_REVIEW_PROVIDERS)`.
   - `LocalPersonaWorkloadExecutor` (`src/server/workflows/persona-workload/executor.ts`), `REPOSITORY_PROVIDERS` (`providers.ts`), `repositoryProviderEnvironment` (`credentials.ts`), and `localRepositoryExecutor` (`repository-review.ts`) only type and implement `"claude" | "codex"`.
3. **Serial / automatic Local Inspector refusal (`src/server/workflows/local-inspector-serial.ts:184` & `local-inspector.ts:181-198`):**
   - `runSerialInspector` checks `!review.supportsInspectorUnits() || !comparison.head || resolved.runner.unknown || !isRepositoryReviewProvider(provider)` and throws `new ReviewGap("capability")`.
   - `runLocalInspector` maps an unrecognized automatic reason `"capability"` to the generic fallback branch:
     - `"Local Inspector could not verify the review (capability). Merge remains on hold. Check the missing evidence and submit a fresh snapshot. Gap <hash>."`
   - The message never mentions Gemini, never mentions `Settings > Models`, and misdirects the operator to "missing evidence" and "submit a fresh snapshot".
4. **Ordinary single-shot Local Inspector refusal (`src/server/workflows/engine.ts:2407`):**
   - `reviewLocally` checks `!isRepositoryReviewProvider(provider)` and throws `"Local Inspector reviews read the repository, which only Claude Code and Codex can do. Choose one of them for the Inspector in Settings > Models."`
5. **Persona repository-access refusal (`src/server/workflows/engine.ts:1384-1389`):**
   - `repositoryProvider` checks `isRepositoryReviewProvider(execution.runner.id)` and fails the Persona attempt with `"This Persona reads the repository, which only Claude Code and Codex can do..."`
6. **Silent UI blind spot (`src/web/components/LlmSettingsPanel.tsx` & `InspectorSettingsPanel.tsx`):**
   - `Settings > Models` allows picking Gemini for Inspector (or inheriting an app-wide Gemini default) with zero indication that Local Inspector cannot run on it or that the active Gemini transport lacks prerequisites.
   - `InspectorSettingsPanel.tsx` copy still describes only Claude and Codex.
7. **Spend and context-window gaps:**
   - `reportInspectorSpend` (`src/server/workflows/repository-review.ts:587-607`) only handles Codex (`codexTokenSplit`) and Claude (`input_tokens` / `cache_read_input_tokens` / `cache_creation_input_tokens`).
   - `recordSpendReport` (`src/server/spend-ledger.ts:59-72`) always calls `LLM_RUNNERS[runner].price(m)`, which would price consumer `g1-*` or unclassified Antigravity runs at API rates unless non-`"api"` runs are explicitly marked unpriced.
   - `defaultWindowForModel` (`src/shared/model.ts:440-458`) recognizes `gemini-2.5*`, `gemini-3+`, and `gemini-4*` as `1_048_576` (`longContext: true`), but omits `gemini-pro-orchestrator-*` (which `agyContextWindowSize` in `src/server/harness/gemini/meta.ts:41` treats as `1_048_576`).

---

## 4. Proven Behavior vs. Assumptions

Every architectural assumption not already proven in the repository is assigned an explicit verification owner and release rule before production activation:

| Surface | Proven Behavior (Codebase / Prior Measurements) | Unproven Assumptions | Verification Owner & Release Rule |
| --- | --- | --- | --- |
| **Runner & config resolution** | `inspectorRunner()`, `inspectorModel()`, `liveInspectorExecution()`, `geminiTransportChoice()`, and `liveLlmRunnerAvailable` resolve per call; `gemini-integration` gates Gemini visibility and execution. | None - fully proven in `src/server/inspector/config.ts` and `src/server/llm/config.ts`. | Already proven. |
| **Workload & audit transport** | `LocalPersonaWorkloadExecutor` launches `dist/repository-mcp/provider.mjs` via `spawnCheckProcess` on Mission Control's own Node/Electron runtime (`repositoryNodeRuntime`), pairs it with `dist/repository-mcp/server.mjs` via `env -i`, verifies `audit.jsonl` + `.seal`, and enforces `LocalRepositoryWorkloadOwnership` process-group teardown. | Confirm `esbuild` bundle `build:repository-mcp` cleanly bundles `@google/genai` (v3.6.1) and `@modelcontextprotocol/sdk/client` (v1.31.0) into `dist/repository-mcp/provider.mjs` without native/CJS bundling issues or excessive startup latency. | **Phase 1** (mandatory offline `--no-prompts` gate; blocks Phase 3 if failing) + **Phase 3** (`npm run build && npm run smoke`). |
| **`agy acp` binary & protocol** | Installed `agy` is `1.6.1` (`AGY_MINIMUM_VERSION = "1.5.28"`). Measured on `1.5.28`: `agy acp --disable-telemetry` supports stdio `mcpServers` at `session/new`, calls MCP tools through `call_mcp_tool { ServerName, ToolName, Arguments }`, asks `session/request_permission` in `default` mode for MCP calls and out-of-workspace reads, isolates `~/.gemini/config/mcp_config.json` via `--gemini-dir`, returns non-overlapping `PromptResponse.usage`, streams `"⚠ Individual quota reached..."` on `end_turn` with no usage, and supports `session/cancel` and `session/close`. | (1) Whether `agy acp` 1.6.1 authenticates via macOS Keychain when `HOME` is rewritten to the workload temp dir (`cwd`), or requires real `HOME` while `--gemini-dir` stays private. (2) Live `call_mcp_tool` permission payload and which built-in tools execute without `session/request_permission` in `default` mode under empty `cwd` + private `--gemini-dir` (specifically whether any built-in can bypass `repository-mcp` / `<workloadRoot>` confinement). (3) Whether `agy acp` 1.6.1 cleanly closes its spawned stdio `repository` MCP child on `session/close` / stdin EOF so `audit.jsonl.seal` lands before worker exit. (4) Exact `Resets in ...` text format on quota refusal and whether `agy acp` 1.6.1 added any native JSON Schema field. | **Phase 1** splits two fixtures cleanly: `agy-acp-handshake-teardown.jsonl` (`--no-prompts`: (1) + (3) + `_meta.antigravity.tier`) and `agy-acp-live-permission-exchange.jsonl` (conditional `--live`: (2) + (4)). If `agy` is absent, below floor, unauthenticated (`-32000`), or if `--live` observes any release-blocking built-in confinement failure (reading/writing outside `<workloadRoot>`, accessing the repo bypassing `repository-mcp`, running shell commands, or making outbound network fetches without permission or despite `reject_once`), `headless` MUST be recorded as **`BLOCKED`** (halting Phase 4 and activation). If (1)/(3) pass with `agy-acp-handshake-teardown.jsonl` committed while `--live` prompt checks (2)/(4) are unavailable, `headless` is **`DEGRADED_WITH_FALLBACK`** and assigns live `call_mcp_tool` permission-exchange and confinement verification to **Phase 4** (`scripts/probe-repository-providers.mjs --gemini-headless`, recorded in `spike-findings.md`) before Phase 5 activation. |
| **Gen AI SDK (`@google/genai`)** | `@google/genai` 3.6.1 is already installed and used in `src/server/llm/gemini-sdk.ts` for stateless `generateContent` with `responseMimeType: "application/json"`, `responseJsonSchema`, `abortSignal`, `thinkingConfig`, API-key / Vertex AI auth (`geminiGenAiAuth`), and `normalizeGeminiTokenUsage`. | (1) Whether Gemini 2.5 / 3.x models accept `tools: [{ functionDeclarations }]` simultaneously with `responseMimeType: "application/json"` + `responseJsonSchema`, or require a two-stage finalization call (tool turns without `responseJsonSchema`, then final JSON turn with `responseJsonSchema` and no tools). (2) Whether `providerJsonSchema(InspectorWorkloadProviderResultSchema)` and `providerJsonSchema(InspectorUnitProviderResultSchema)` (`strictify` output) serialize cleanly through `@google/genai`'s `responseJsonSchema` and `functionDeclarations`, or need a Gemini-safe schema projection. (3) Exact mapping of `effort` (`low`/`medium`/`high`/`xhigh`) to `@google/genai` `thinkingConfig` across Gemini 2.5 vs. Gemini 3 models. | **Phase 1** (mandatory localhost mock HTTP check for (2)/(3); opt-in `--live` API check for (1)). Schema/bundling failure records `sdk: BLOCKED` (halting Phase 3). Unavailable or rejected live combined-mode records `sdk: DEGRADED_WITH_FALLBACK`, releasing **Phase 3** with the safe two-stage finalization path AND requiring a passing live probe (`scripts/probe-repository-providers.mjs --gemini-sdk`) recorded in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true`. |
| **Serial unit verification & recovery** | `local-inspector-serial.ts`, `local-inspector-plan.ts`, `local-inspector-evidence.ts`, and `local-inspector-recovery.ts` are provider-agnostic once a provider executes `repository` MCP queries and returns `InspectorUnitSchema`-valid JSON. `isContextExhaustion` triggers unit splitting (`split`); `invalid_verdict` triggers 1-shot `correct`; `retryable` triggers `transportWake` (up to 2 replacements); `token_exhausted` holds without retrying. | Confirm `agy` and `@google/genai` reliably satisfy serial unit anchor reads (`read` byte `[offset, offset+1)` / `glob` / `verifyAbsence`), base-layer `oldRanges` reads, and untruncated `search` obligations in practice without exceeding `attemptCalls` or `INSPECTOR_UNIT_REPLY_BYTES` (16,000 bytes). | **Phases 3 (`sdk`) & 4 (`headless`)** own full verification via automated real-`dist/repository-mcp/server.mjs` integration suites and opt-in live probes (`scripts/probe-repository-providers.mjs --gemini-sdk` / `--gemini-headless`); Phase 1 `--live` runs an optional single-unit sanity prompt when credentials are present. |
| **Quota & billing** | `agyBilling` (`src/server/harness/gemini/pricing.ts`) distinguishes `quota-only` (`g1-*` / `oauth-personal` / `oauth-business`) vs `api` (`GEMINI_API_KEY` / ADC) vs `unknown`. `agyQuotaWindows` reads `agy usage --json`. | Confirm `_meta.antigravity.tier` is still returned by `agy acp` 1.6.1 in a fresh private `--gemini-dir` for both Google OAuth and API-key/ADC launches. | **Phase 1** (`--no-prompts` `session/new` metadata check) + **Phases 2, 3 & 4** (accounting tests across completed and failed multi-turn runs confirming only `"api"` is priced while `"quota-only"`, `"unknown"`, and omitted fail closed to unpriced USD). |

---

## 5. Target Architecture

### 5.1 End-to-End Execution Flow (Before vs. After)

```mermaid
flowchart LR
  subgraph Before["Before (Current)"]
    B_Cfg["inspectorRunner() -> gemini"] --> B_Gate["isRepositoryReviewProvider\n[claude, codex] only"]
    B_Gate --> B_Err["Serial: ReviewGap('capability')\nOpaque 'missing evidence' block"]
  end

  subgraph After["After (Planned)"]
    A_Cfg["liveInspectorExecution() +\ngeminiTransportChoice()"] --> A_Cap["Purpose-aware gate +\nhard preflight check"]
    A_Cap --> A_Exec["LocalPersonaWorkloadExecutor\n(spawnCheckProcess + audit.jsonl + .seal)"]
    A_Exec --> A_Worker["dist/repository-mcp/provider.mjs"]
    A_Worker --> A_Claude["Claude Agent SDK\n(unchanged)"]
    A_Worker --> A_Codex["Codex SDK\n(unchanged)"]
    A_Worker --> A_Agy["Gemini headless\nagy acp --disable-telemetry\nprivate --gemini-dir + empty cwd\nallow repository MCP only"]
    A_Worker --> A_Sdk["Gemini sdk\n@google/genai + MCP client\nin-worker tool loop +\nresponseJsonSchema"]
    A_Agy <--> A_Mcp["dist/repository-mcp/server.mjs\n(env -i, 8 read-only ops)"]
    A_Sdk <--> A_Mcp
    A_Mcp --> A_Seal["Audit journal + atomic seal"]
    A_Exec --> A_Spend["Spend ledger\n(completed + failed usage;\napi priced; quota-only/unknown unpriced)"]
  end
```

### 5.2 Failure, Quota, and Recovery Classification Flow

```mermaid
flowchart TD
  Run["Gemini Local Inspector Call"] --> Pre{"Hard Preflight\nflag / activation gate / binary /\nversion / SDK creds / purpose\n(advisory headless auth latch never blocks retry)"}
  Pre -- "Fail" --> CapBlock["Fail closed immediately\nActionable diagnostic naming\nprovider, transport, and exact fix\n(0 retries, 0 runs spent)"]
  Pre -- "Pass" --> Exec["Provider Execution\n(agy acp or @google/genai)"]
  Exec --> Outcome{"Provider Outcome"}
  Outcome -- "Valid JSON + Verified Audits" --> Accept["Accept verdict / serial unit\nClear headless auth latch\nRecord spend (api priced; other unpriced)"]
  Outcome -- "Invalid JSON (agy)" --> Repair{"1 bounded in-session\nschema repair turn\n(within deadline)?"}
  Repair -- "Still invalid" --> InvVerdict["persona_returned (spent) +\ninvalid_verdict\nSerial: 1-shot correct recovery"]
  Outcome -- "Quota reached /\nAPI quota exhausted" --> Quota["ProviderFailure(token_exhausted, resetAt, telemetry)\nHold immediately, 0 transport retries\nRecord accumulated spend + reset hint"]
  Outcome -- "Context overflow /\nMAX_TOKENS" --> Overflow["ProviderFailure(token_exhausted, telemetry)\nRecord accumulated spend;\nSerial: binary unit split"]
  Outcome -- "503 / Overloaded /\nTransient 429" --> Retry["ProviderFailure(retryable, resetAt, telemetry)\nRecord accumulated spend;\nSerial: transportWake backoff (max 2)"]
  Outcome -- "401 / 403 / -32000 /\nSigned out / Unsupported acct" --> Auth["ProviderFailure(authentication, telemetry)\nUp to 1 fresh credential reread;\nlatch advisory headless auth state for Settings UI"]
  Outcome -- "Abort / Deadline /\nShutdown drain" --> Cancel["session/cancel + abortSignal +\nkillTree + confirmClosed\nRecord accumulated usage + clean lease"]
```

---

## 6. Detailed Subsystem Design

### 6.1 Capability Contracts and Purpose Gating (`src/shared/repository-access.ts`)

1. **Purpose-aware provider matrix (D2):**
   - Introduce explicit purpose-keyed sets:
     - `WORKLOAD_PROVIDERS = ["claude", "codex", "gemini"] as const` (`WorkloadProvider`) for `PersonaWorkloadRequestSchema.execution.provider`.
     - `INSPECTOR_REPOSITORY_PROVIDERS = ["claude", "codex", "gemini"] as const` (purpose `"inspector_review"`).
     - `PERSONA_REPOSITORY_PROVIDERS = ["claude", "codex"] as const` (purpose `"persona_review"`).
   - Standardize one exact predicate signature across the entire codebase:
     `isRepositoryReviewProvider(value: string, purpose: "inspector_review" | "persona_review" = "persona_review"): value is WorkloadProvider`
     - **Fail-closed default:** When `purpose` is omitted, it defaults strictly to `"persona_review"` (`["claude", "codex"]`), preserving 100% backward compatibility for existing callers and tests while guaranteeing repository-reading Personas can never accidentally permit `"gemini"` under D2.
     - Local Inspector call sites (`local-inspector-serial.ts`, `engine.ts` `reviewLocally`, `repository-review.ts`) explicitly pass `"inspector_review"` (`["claude", "codex", "gemini"]`).
   - Enforce the purpose constraint in `PersonaWorkloadRequestSchema.refine(...)` as well: a `"persona_review"` workload with `provider: "gemini"` fails schema validation fail-closed before dispatch.
2. **Transport identity in workload execution:**
   - Extend `PersonaWorkloadRequestSchema.execution` with optional `transport: z.enum(["headless", "sdk"]).optional()`, required when `provider === "gemini"` and forbidden for `"claude"` and `"codex"`.
   - Including `execution` (now carrying `transport`) in `local-inspector-serial.ts`'s `identity` digest ensures switching Gemini between `headless` and `sdk` starts a clean serial operation rather than mixing checkpoints across transports.
3. **Append-only capability reasons, canonical Gemini usage shape & result metadata:**
   - Extend `RepositoryCapabilityReason` (append-only): `"unverified_build" | "tool_inventory" | "unsupported_effort" | "unsupported_provider" | "unsupported_transport" | "missing_binary" | "unsupported_purpose"`.
   - Define one canonical 5-field snake_case workload usage representation (`GeminiWorkloadUsage`) emitted by both Gemini adapters and carried on `PersonaWorkloadResult.usage` and `ProviderFailure.telemetry.usage`:
     ```ts
     export interface GeminiWorkloadUsage {
       input_tokens: number;
       output_tokens: number;
       reasoning_output_tokens: number;
       cache_read_input_tokens: number;
       cache_creation_input_tokens: number;
     }
     ```
     (All five integer fields are always populated, defaulting to `0` when a transport does not emit a component.)
   - Extend `PersonaWorkloadResultSchema` (both `completed` and `failed` arms, optional fields for backward compatibility):
     - `actualModel: id.optional()` - populated when `agy` ran a different model than `request.execution.model` (D5).
     - `billing: z.enum(["quota-only", "api", "unknown"]).optional()` - populated by Gemini adapters for honest spend attribution (D8: only `"api"` is priced in USD; `"quota-only"`, `"unknown"`, and omitted fail closed to unpriced).
   - **Failed-execution usage propagation contract:** Extend `ProviderFailure` (`src/server/llm/provider-failure.ts`) with an optional `telemetry?: { usage?: Record<string, unknown>; actualModel?: string; billing?: "quota-only" | "api" | "unknown" }` attachment. When any provider throws `ProviderFailure` after one or more turns have already consumed tokens, `repositoryWorkerResult` (`src/repository-mcp/provider.ts`), `LocalRepositoryWorkloadOwnership.runProvider`, and `LocalPersonaWorkloadExecutor` forward `telemetry.usage`, `telemetry.actualModel`, and `telemetry.billing` onto the `failed` `PersonaWorkloadResult` arm, and `repository-review.ts` invokes `reportInspectorSpend` on failed results whenever `usage` is present.
   - Keep `REPOSITORY_EVIDENCE_CAPABILITY = "repository_evidence_v1"` and `INSPECTOR_UNIT_CAPABILITY = "local_inspector_unit_v1"` unchanged so Claude, Codex, and existing tests/replays stay 100% compatible.

### 6.2 Model Selection, Context Windows, and Effort (D5)

1. **Shared catalog preserved (D5):**
   - `MODEL_CATALOG.gemini` (`src/shared/model.ts`) remains unchanged for `Settings > Models` and `resolveInspectorModel()`.
   - When Gemini runs on `sdk` (`@google/genai`), `request.execution.model` (e.g., `gemini-2.5-pro`, `gemini-3.1-pro-preview`) is passed directly to `client.models.generateContent`.
   - When Gemini runs on `headless` (`agy acp`), the adapter checks `offeredModels(session)` using `normalizeHarnessModelSelection("gemini", requestedModel, effort)` (exact same matching rule as `gemini-agy.ts:491-505`):
     - If offered, call `session/set_model` and record `actualModel = requestedModel`.
     - If not offered (e.g., saved `gemini-2.5-pro` when `agy` offers `gemini-4-neon`), keep `agy`'s opened account default model, log a structured warning (`local_inspector_model_fallback`), and return `actualModel` in `PersonaWorkloadResult` so spend rows and run diagnostics attribute the exact model that ran.
2. **Context window and diff/unit budget parity:**
   - Update `defaultWindowForModel` in `src/shared/model.ts` to also recognize `gemini-pro-orchestrator-*` as `1_048_576` (matching `agyContextWindowSize` in `src/server/harness/gemini/meta.ts`).
   - Result: all Gemini 2.5, 3.x, 4.x, and orchestrator models consistently evaluate `longContext: true`, receiving `LONG_CONTEXT_DIFF_BYTES = 1_000_000` in ordinary Local Inspector and `LONG_CONTEXT_SERIAL_WINDOW = 512_000` + `INSPECTOR_UNIT_LONG_CONTEXT_QUERY_BYTES = 128 KiB` in serial Local Inspector.
3. **Effort mapping:**
   - `inspectorExecution()` already computes `effort` via `resolveLlmEffort("gemini", model.id, inspectorEffortChoice(cfg.effort, "review"))`.
   - On `headless`, `thought_level` is sent via `session/set_config_option` only when the active model (after any D5 fallback) offers that level; unsupported levels for the fallback model are omitted cleanly rather than crashing the review.
   - On `sdk`, map `effort` to `@google/genai` `thinkingConfig` per the Phase 1 spike verification (leaving provider default when unsupported by the model).

### 6.3 Adapter A: Antigravity CLI (`headless` / `agy acp`) (D1, D6, D7, D8)

Lives in `src/server/workflows/persona-workload/gemini-agy-provider.ts` invoked from `REPOSITORY_PROVIDERS.gemini` when `request.execution.transport === "headless"`:

1. **Binary & version gate:**
   - Resolve `agy` exclusively through `locateExecutable("agy")` (already declared in `EXECUTABLE_SPECS.agy`; never `which` or a local PATH walk).
   - Validate version via `requireAgyVersion(launch.binary, launch.signal)` (reusing the shared `src/server/agy/version.ts` gate; raise floor or add a repository-review floor if Phase 1 spike proves 1.6.1+ is needed).
   - Missing binary -> `RepositoryCapabilityError("missing_binary")` (with `AGY_NOT_INSTALLED_REMEDY`); old binary -> `RepositoryCapabilityError("unverified_build")` (with `AGY_TOO_OLD_REMEDY`).
2. **Isolation & environment posture (D6):**
   - `cwd` is the empty per-workload directory `<workloadRoot>/provider`.
   - Private `--gemini-dir` is `<workloadRoot>/agy-gemini-dir` (mode `0700`), completely empty of operator `mcp_config.json`, skills, hooks, and settings, and removed automatically when `LocalRepositoryWorkloadOwnership.confirmClosed` deletes `<workloadRoot>`.
   - Launch args: `["acp", "--disable-telemetry", "--gemini-dir", geminiDir]`.
   - Client capabilities: `AGY_HEADLESS_CLIENT_CAPABILITIES` (`fs: { readTextFile: false, writeTextFile: false }`, `terminal: false`).
   - Environment & authentication: apply the exact minimal credential/home posture validated by the Phase 1 spike, keeping Mission Control tokens/daemon env strictly absent, updating `PUBLIC_LAUNCH_KEYS` in `local-ownership.ts`, and registering the `spawn` call in `test/executable-contracts.test.ts`.
   - `session/new` passes `cwd` and `mcpServers: [{ name: "repository", command: launch.mcp.command, args: launch.mcp.args, env: [] }]` (the `repository` MCP server still starts via `env -i` with only `PATH` and `REPOSITORY_MCP_DESCRIPTOR`).
   - Assert `default` mode (`session/set_mode` if `currentModeId !== "default"`).
3. **Strict permission allowlist on `session/request_permission`:**
   - Parse every incoming permission ask with `agyMcpCall(params.toolCall)`.
   - Approve (`allow_once`) **if and only if** `mcp?.server === "repository"` AND `REPOSITORY_OPERATION_IDS.includes(mcp.tool)`.
   - Reject (`reject_once`, else `cancelled`) **every** other permission request (file reads/writes outside `cwd`, shell commands, web/browser tools, other MCP servers, subagents) and refuse any non-permission client RPC method with JSON-RPC `-32601`.
   - Observe `tool_call` / `tool_call_update` notifications during the turn: record diagnostics if any unexpected non-`repository` built-in executes without asking (explicitly distinguishing `agy`'s internal `read_file` of `<gemini-dir>/antigravity-cli/mcp/repository/*.json` schema files).
4. **Structured output and bounded repair turn (D7):**
   - Compose the prompt with strict schema instructions naming the exact JSON Schema from `repositoryOutputSchema(request)` (`{ result: { kind: "inspector_verdict" | "inspector_unit_v1", verdict: ... } }`), instructing the model to inspect the repository using the `repository` MCP tools first and return ONLY one raw JSON object as its final message.
   - Extract the final reply (`replyText(turn)`), parse JSON (tolerating a single outermost fenced ```` ```json ... ``` ```` block only when there is no surrounding prose ambiguity, or strict raw JSON parse), and validate against `repositoryResultContract(request).providerSchema`.
   - If the first turn produced invalid JSON or failed schema validation AND `!launch.signal.aborted` AND remaining time before `request.deadline` exceeds a safety floor (e.g., 15 seconds):
     - Send **at most one** in-session repair `session/prompt` stating the schema validation error path(s) (never echoing secrets or repository bodies) and asking for ONLY the corrected JSON object.
     - During this repair turn, reject all tool permission requests and sum its `PromptResponse.usage` into the run's canonical `GeminiWorkloadUsage`.
   - If still invalid after the single repair turn, return `{ verdict: undefined, usage, providerRunId, actualModel, billing }` so `LocalPersonaWorkloadExecutor` records `persona_returned` (spent execution) and rejects as `invalid_verdict`.
5. **Quota, context exhaustion, auth latch, failed-turn usage, billing, and teardown (D8):**
   - Classify billing via `agyBilling(session._meta?.antigravity?.tier)`: `"api"` (API-key/ADC) -> priced USD; `"quota-only"` (consumer `g1-*`/OAuth) and `"unknown"` (unclassified tier) both fail closed to unpriced USD in `reportInspectorSpend`.
   - Maintain running `accumulatedUsage` (in the canonical 5-field `GeminiWorkloadUsage` shape), `actualModel`, and `billing` across the initial turn and optional repair turn; whenever a failure occurs after any completed turn with usage, attach `{ usage: accumulatedUsage, actualModel, billing }` as `telemetry` on the thrown `ProviderFailure`.
   - Detect `isAgyQuotaRefusal(text)` when `usage` is absent on `end_turn`, parse optional `Resets in <Xh><Ym><Zs>` into epoch ms `resetAt`, and throw `new ProviderFailure(safeDiagnostic, "usage_limit_reached", "token_exhausted", resetAt, telemetry)`.
   - Map `stopReason === "max_tokens"` and prompt-overflow RPC errors to `ProviderFailure(..., "max_output_tokens", "token_exhausted", null, telemetry)` (matching `isContextExhaustion`, enabling serial binary unit splitting).
   - Map `stopReason === "max_turn_requests"` to `ProviderFailure(..., null, "turn_limit", null, telemetry)`.
   - Map transient 429 / 503 / `RESOURCE_EXHAUSTED` capacity errors to `ProviderFailure(..., null, "retryable", null, telemetry)`.
   - Map `-32000`, `Authentication required`, `GeminiInteractivePromptError`, and `isGeminiUnsupportedAccountText` to `ProviderFailure(..., "unauthenticated", "authentication", null, telemetry)` with Gemini-specific remedies (`AGY_SIGNED_OUT_REMEDY` / `GEMINI_INTERACTIVE_PROMPT_REMEDY` / `GEMINI_UNSUPPORTED_ACCOUNT_REMEDY`). Because provider adapters run inside the separate `dist/repository-mcp/provider.mjs` worker process, the **daemon** (`executor.ts` / `repository-review.ts`) records the failure in its **advisory** in-memory Gemini auth state from the returned `PersonaWorkloadResult` (`recordGeminiAuthFailure("headless", ...)`; transitioned to `authState: "verified"` via `recordGeminiAuthVerified("headless")` on terminal completion, or cleared via `clearGeminiAuthState()` on provider/transport change). Because this latch is advisory for Settings UI only (`blocksExecution: false`), retrying a review after `agy login` automatically invokes `agy acp` and clears the latch on success.
   - On completion or abort: send `session/cancel` (if aborted mid-turn), bounded `session/close` (`SESSION_CLOSE_WAIT_MS`), close stdin, wait for `agy` to exit (so `repository-mcp` sees stdin EOF and writes `audit.jsonl.seal`), and escalate to `processLifetime.killTree` if grace expires.

### 6.4 Adapter B: Gen AI SDK (`sdk` / `@google/genai`) (D1, D8)

Lives in `src/server/workflows/persona-workload/gemini-sdk-provider.ts` invoked from `REPOSITORY_PROVIDERS.gemini` when `request.execution.transport === "sdk"`:

1. **Credential isolation (`src/server/workflows/persona-workload/credentials.ts`):**
   - Extend `credentialKeys` with `gemini`: `["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_APPLICATION_CREDENTIALS"]`.
   - Read from the daemon's executable environment (`executableChildEnv(process.env)`), validate via `geminiGenAiAuth(env)`, record digest in `ReviewCredentialMemory` (never log or leak values; `local-ownership.ts` redacts all non-public launch keys), and throw `ProviderFailure(GEMINI_SDK_NO_CREDENTIAL, "unauthenticated", "authentication")` when absent.
   - Because `sdk` needs no CLI binary, `providerBinary("gemini")` is bypassed/optional for `sdk`, avoiding any false `"Repository reviewer requires agy"` error for API-key-only operators.
2. **In-worker MCP client to standalone `repository-mcp`:**
   - Spawn `launch.mcp.command` + `launch.mcp.args` (`env -i ... dist/repository-mcp/server.mjs`) via `@modelcontextprotocol/sdk/client/stdio.js` (`StdioClientTransport`) + `Client`.
   - Call `mcpClient.listTools()` and verify the exact tool inventory equals `REPOSITORY_OPERATION_IDS` (8 tools, no extras, no missing) - throw `RepositoryCapabilityError("tool_inventory")` otherwise.
   - Convert each tool's `inputSchema` into a `@google/genai` `FunctionDeclaration` (using a deterministic schema sanitizer verified in Phase 1).
3. **Bounded agentic tool loop + strict JSON Schema output:**
   - Bound loop iterations to `request.budgets.attemptCalls + 3` turns (matching Claude's `maxTurns`) and enforce `launch.signal` + `request.deadline` via `untilAborted` (so Vertex ADC stalls cannot outlive the deadline).
   - Call `client.models.generateContent` with `model: request.execution.model`, `contents`, `tools: [{ functionDeclarations }]`, and `config.abortSignal`.
   - Apply the Phase 1 verified structured-output strategy: direct `responseMimeType: "application/json"` + `responseJsonSchema` only if Phase 1 recorded `PASS` on live Gemini 2.5 + 3.x models; otherwise default to the guaranteed-safe two-stage finalization path (tool turns without `responseJsonSchema`, followed by one schema-enforced finalization turn with `responseJsonSchema` and no tools, verified against live Gemini via `scripts/probe-repository-providers.mjs --gemini-sdk` before Phase 5 activation).
   - Execute each model `functionCall` strictly through `mcpClient.callTool` after validating `REPOSITORY_OPERATION_IDS.includes(call.name)`, and append `functionResponse` parts to `contents`.
   - Accumulate `usageMetadata` after **every** completed turn via `normalizeGeminiTokenUsage` into the canonical 5-field `GeminiWorkloadUsage` (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`); return `{ verdict, usage, providerRunId, actualModel: request.execution.model, billing: "api" }` on completion, and attach `{ usage: accumulatedUsage, actualModel: request.execution.model, billing: "api" }` as `telemetry` on any `ProviderFailure` thrown after at least one billable turn completed.
4. **Error classification & guaranteed cleanup:**
   - Map `promptFeedback.blockReason` to a non-retryable failure; `finishReason === "MAX_TOKENS"` and HTTP 400 token-limit errors to `ProviderFailure(..., "max_output_tokens", "token_exhausted", null, telemetry)` (split-eligible in serial); HTTP 401/403 to `ProviderFailure(..., "unauthenticated", "authentication", null, telemetry)`; HTTP 429 quota exhaustion (`isUsageExhaustion`) to `token_exhausted` vs. transient rate limit / 503 to `retryable` (carrying `telemetry`).
   - Always `await mcpClient.close()` in `finally` before returning so `dist/repository-mcp/server.mjs` receives EOF, drains in-flight reads, and publishes `audit.jsonl.seal` atomically before `LocalPersonaWorkloadExecutor` checks `journal.finish()`.

### 6.5 Spend Accounting (`src/server/workflows/repository-review.ts` & `src/server/spend-ledger.ts`)

1. Add optional `quotaOnly?: true` to `LlmSpendModelUsage` (`src/shared/llm-spend.ts`).
2. In `recordSpendReport` (`src/server/spend-ledger.ts`), when `m.quotaOnly === true`, record token counts with `costUsd: null`, `basis: "unpriced"`, `pricingVersion: ""` instead of calling `runner.price(m)`.
3. Update `reportInspectorSpend` (`src/server/workflows/repository-review.ts`) to support `"gemini"` across **both `completed` and `failed` workload results** whenever `result.usage` is present:
   - Read the canonical 5-field `GeminiWorkloadUsage` (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) from `result.usage` and map those fields deterministically onto `LlmSpendModelUsage` (`input`, `output`, `reasoningOutput`, `cacheRead`, `cacheWrite`).
   - Use `result.actualModel ?? execution.model` as `modelId`.
   - **Explicit D8 billing invariant:** Only confirmed metered API/Vertex runs (`result.billing === "api"`) are priced via `geminiRunner.price` at `GEMINI_PRICE_VERSION` Standard API rates. Whenever `result.billing !== "api"` - covering `"quota-only"`, `"unknown"`, and omitted `billing` on Gemini - set `quotaOnly: true` so unclassified or consumer Antigravity accounts fail closed to unpriced USD (`costUsd: null`, `basis: "unpriced"`, `pricingVersion: ""`) while still recording exact normalized token usage.
   - Leave Claude and Codex spend reporting byte-for-byte unchanged.

### 6.6 Actionable Diagnostics, Shared Readiness Model, and Configuration UI (D3)

1. **Single shared readiness model (`LocalReviewCapability`, owned by Phase 2, surfaced in Phase 5):**
   - Define `LocalReviewCapability` in `src/shared/types.ts`:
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
   - Compute `resolveLocalInspectorCapability({ offeredAgyModelIds })` in `src/server/inspector/config.ts` (strictly read-only, zero model calls, zero token spend) and share it between workflow preflight diagnostics and `GET /api/inspector/status`, with a strict separation between **hard preflight blockers (`blocksExecution: true`)** and the **advisory per-transport auth state (`blocksExecution: false`)** so authentication recovery can never deadlock:
     - **Claude / Codex:** `status: "ready"`, `transport: null`, `authState: "not_applicable"`, `blocksExecution: false`.
     - **`runner.unknown` (e.g., `gemini` saved while `gemini-integration` is off):** `status: "unavailable"`, `authState: "not_applicable"`, `blocksExecution: true`, pointing to `Settings > Feature flags` or `Settings > Models`.
     - **Gemini while internal activation gate is off (Phases 2-4 before Phase 5 cutover) or transport unimplemented:** `status: "unavailable"`, `authState: "not_applicable"`, `blocksExecution: true`, naming the active transport and `Settings > Models`.
     - **Gemini `sdk`:**
       - Missing credentials (`!geminiGenAiAuth(executableChildEnv(process.env))`) -> `status: "unavailable"`, `authState: "missing"`, `blocksExecution: true` (`GEMINI_SDK_NO_CREDENTIAL`).
       - Credentials present + advisory latched `sdk` HTTP 401/403 failure (for the current credential digest) -> `status: "unavailable"`, `authState: "missing"`, `blocksExecution: false` with Gemini SDK credential remedy and `detail` noting that retrying after updating credentials re-verifies automatically.
       - Credentials present + prior `sdk` run succeeded with matching credential digest -> `status: "ready"`, `authState: "verified"`, `blocksExecution: false`.
       - Credentials present + no verified run yet (or credential digest changed) -> `status: "ready"`, `authState: "unverified"`, `blocksExecution: false` with `detail` noting SDK credentials are present and verified on first review run (never reporting env-var presence alone as verified authentication).
     - **Gemini `headless` (`agy acp`):**
       - Missing `agy` binary -> `status: "unavailable"`, `authState: "missing"`, `blocksExecution: true` (`AGY_NOT_INSTALLED_REMEDY`).
       - Outdated `agy` binary -> `status: "unavailable"`, `authState: "not_applicable"`, `blocksExecution: true` (`AGY_TOO_OLD_REMEDY`).
       - Recent latched `headless` auth failure (`signed-out`, `interactive-prompt`, or `unsupported-account` recorded in daemon memory from the last `headless` run's returned `PersonaWorkloadResult`) -> **`status: "unavailable"`, `authState: "missing"`, `blocksExecution: false`** with the exact Gemini remedy (`AGY_SIGNED_OUT_REMEDY` / `GEMINI_INTERACTIVE_PROMPT_REMEDY` / `GEMINI_UNSUPPORTED_ACCOUNT_REMEDY`) and `detail` noting that running another review after signing in re-verifies Antigravity automatically. Because `blocksExecution` is `false`, workflow preflight permits the operator's next attempt to spawn `agy acp`; a successful run updates daemon state via `recordGeminiAuthVerified("headless")` from the returned `completed` result and clears the Settings warning, while a still-unauthenticated run fails closed and refreshes the latch. Changing provider or `geminiTransport` in Settings also clears the latch immediately via `clearGeminiAuthState()`.
       - Verified `agy` binary + version with no latched auth failure: `authState: "verified"` after a succeeding `headless` run (else `authState: "unverified"`), `blocksExecution: false`. Check D5 model availability against the zero-token `offeredAgyModelIds` inventory (`HarnessModelCatalogService.cachedModelIds("gemini")`, populated by `agy models`): return `status: "ready"` only when `offeredAgyModelIds` is non-empty and includes the normalized configured model ID; otherwise return `status: "warning"` disclosing either definite D5 account-default fallback (cached mismatch or non-`AGY_SHIPPED_MODELS` API ID) or unverified account model availability (when `offeredAgyModelIds` is not yet cached for a shipped `agy` model ID).
2. **Workflow runtime diagnostics (`local-inspector.ts`, `local-inspector-serial.ts`, `engine.ts`):**
   - Preserve specific structured failure reasons from `ReviewGap` and `RepositoryWorkloadFailure` through `runLocalInspector` instead of collapsing them into `"Check the missing evidence and submit a fresh snapshot"`:
     - Disabled `gemini-integration` flag while configured as Gemini
     - Inactive internal activation gate / unimplemented transport (`unsupported_transport`)
     - Missing `agy` binary (`missing_binary`) or outdated `agy` binary (`unverified_build`)
     - Missing `sdk` credentials / signed-out `agy` / interactive prompt / unsupported account (`authentication`)
     - Quota exhausted (`token_exhausted`) with reset time + `agy usage` / model-switch guidance
     - Repository-reading Persona on Gemini (`unsupported_purpose`): accurately gated on `isGeminiLocalInspectorActive()` so Phases 2-4 (`false`) state that repository-reading Personas currently require Claude Code or Codex (without claiming Gemini Local Inspector is active yet), while activated builds (`true`, Phase 5+) clarify that Gemini is supported for Local Inspector reviews only while repository-reading Personas currently require Claude Code or Codex.
3. **Settings & Workflow UI (`LlmSettingsPanel.tsx`, `InspectorSettingsPanel.tsx`, `WorkflowRuns.tsx`, Phase 5):**
   - Expose `localReviewCapability` on `GET /api/inspector/status` and propagate it through `useInspector.ts`; call `inspector.refresh()` when `geminiTransport` changes in `LlmSettingsPanel.tsx`.
   - Keep Gemini selectable in `ProviderSelect` (D3).
   - Render inline readiness/fallback/auth-state notes in `InspectorModelGroup` (`Settings > Models`) and on the `Local review` card in `InspectorSettingsPanel.tsx`.
   - Update outdated Claude/Codex-only copy in `InspectorSettingsPanel.tsx`, and verify blocked Local Inspector runs display exact remediation in `WorkflowRuns.tsx`.

---

## 7. Phased Implementation Plan

Following operator approval and selection of **Create phased implementation plan (D9)** (confirmed in Intent Version 2), the implementation is decomposed into **5 merge-aware phases** detailed in [phased-plan.md](phased-plan.md), with an internal merge-train activation gate (`GEMINI_LOCAL_INSPECTOR_READY`, false in Phases 2-4, flipped to `true` in Phase 5 only once both transports have recorded live verification) and a strict Phase 1 per-transport release gate (`PASS` / `DEGRADED_WITH_FALLBACK` / `BLOCKED`):

| Phase | Document | Direct Dependencies | Scope Summary |
| --- | --- | --- | --- |
| **Phase 1** | [phase-1-gemini-repository-feasibility-spike.md](phase-1-gemini-repository-feasibility-spike.md) | Planning session | Opt-in executable feasibility spike (`agy acp 1.6.1` + `@google/genai 3.6.1`), distinct mandatory handshake vs. conditional live permission fixtures, contract tests, and `spike-findings.md` with strict per-transport release verdicts (`headless: BLOCKED` when `agy` is absent or signed out). |
| **Phase 2** | [phase-2-capability-contracts-diagnostics-and-spend.md](phase-2-capability-contracts-diagnostics-and-spend.md) | Planning session (parallel with Phase 1) | Purpose-aware `isRepositoryReviewProvider(value, purpose = "persona_review")`, `execution.transport` / `actualModel` / `billing`, canonical 5-field `GeminiWorkloadUsage`, `ProviderFailure.telemetry` propagation, shared `LocalReviewCapability` (`blocksExecution` + non-blocking advisory `headless` auth latch), internal `GEMINI_LOCAL_INSPECTOR_READY` gate, `gemini-pro-orchestrator-*` window, fail-closed `quotaOnly` spend ledger support (`billing !== "api"`), orchestration seam, and staged-accurate diagnostics. |
| **Phase 3** | [phase-3-gemini-sdk-local-inspector-provider.md](phase-3-gemini-sdk-local-inspector-provider.md) | Phase 1, Phase 2 | Complete `sdk` (`@google/genai` + MCP client) Gemini Local Inspector provider honoring Phase 1's `sdk` verdict, canonical `GeminiWorkloadUsage` + failed-turn telemetry, strict credential isolation, `build:repository-mcp` verification, ordinary + large serial obligation + recovery tests, and `scripts/probe-repository-providers.mjs --gemini-sdk` live probe (required before Phase 5 activation if Phase 1 recorded `sdk: DEGRADED_WITH_FALLBACK`). |
| **Phase 4** | [phase-4-gemini-agy-headless-local-inspector-provider.md](phase-4-gemini-agy-headless-local-inspector-provider.md) | Phase 3 | Complete `headless` (`agy acp`) Gemini Local Inspector provider honoring Phase 1's `headless` verdict, private `--gemini-dir`, permission allowlist, D5 fallback, D7 repair turn, D8 canonical usage / quota / billing (including `"unknown"` -> unpriced and failed-turn telemetry), advisory auth-failure latch + re-auth recovery test, serial obligation tests, `scripts/probe-repository-providers.mjs --gemini-headless` live probe (verifying live `call_mcp_tool` permission exchange if Phase 1 was `DEGRADED_WITH_FALLBACK`), and Claude/Codex regression suite. |
| **Phase 5** | [phase-5-configuration-ui-diagnostics-docs-and-e2e.md](phase-5-configuration-ui-diagnostics-docs-and-e2e.md) | Phase 4 | `InspectorStatus.localReviewCapability` (including `authState` and non-blocking retry-after-login recovery), `Settings > Models` and `Settings > GitHub Inspector` inline readiness/fallback notices, `WorkflowRuns.tsx` diagnostics, docs updates, Playwright E2E specs, and atomic cutover setting `GEMINI_LOCAL_INSPECTOR_READY = true` once both transports have recorded live verification in `spike-findings.md`. |

---

## 8. Safety Boundaries, Compatibility, and Rollout

### 8.1 Safety and Isolation Invariants
- **Repository policy unchanged:** All repository reads flow through `dist/repository-mcp/server.mjs` (`env -i`), preserving canonical POSIX path validation, `INSPECTOR_DENY_PATHS` sensitive-path denial, `scrubRepositoryText` secret scrubbing, bounded paging/budgets (`attemptCalls`, `callBytes`, `attemptBytes`), and atomic `audit.jsonl.seal` verification.
- **Credential boundaries:** Provider credentials never enter `dist/repository-mcp/server.mjs`. Daemon credentials and `MISSION_*` secrets never enter the provider worker. All non-public env values are redacted from stderr diagnostics by `redactLaunchValues`.
- **Process and lease hygiene:** Every Gemini workload runs inside `spawnCheckProcess` with `LocalRepositoryWorkloadOwnership` persisting `group_pid`, `group_identity`, `lease_id`, `lease_nonce`, and `home_path`/`dev`/`ino`, guaranteeing restart reconciliation and process-group teardown on cancel, timeout, or daemon crash.
- **Explicit honesty and release-blocking boundary for `agy acp` confinement (D6):** Unlike Claude (`tools: []`) and Codex (`sandboxMode: "read-only"` + `networkAccessEnabled: false`), `agy acp` currently has `builtinToolAllowlist: null`. Documentation and Phase 1 spike notes explicitly record this best-effort ACP permission-denial posture. Acceptable built-ins are strictly limited to internal metadata/schema reads inside `<workloadRoot>/agy-gemini-dir` or the empty `<workloadRoot>/provider` `cwd` and non-mutating internal bookkeeping; any built-in tool observed during live spike or `--gemini-headless` verification bypassing `repository-mcp` / `<workloadRoot>` confinement (reading/writing outside `<workloadRoot>`, running shell commands, or performing outbound network fetches without permission or despite `reject_once`) records `headless: BLOCKED` and blocks Phase 5 `headless` activation.

### 8.2 Compatibility with Claude and Codex
- Claude Code and Codex execution paths (`runClaudeRepositoryWorkload`, `runCodexRepositoryWorkload`, `MINIMUM_PROVIDER_BUILDS`, `codexRepositoryConfig`, `ReviewCredentialMemory`, `codexTokenSplit`) remain untouched.
- Existing `workflow_repository_workloads`, `workflow_inspector_operations`, `workflow_inspector_units`, and `usage_ledger` tables require **no schema migration**.
- Existing `InspectorConfig` and `LlmConfig` blobs remain backward-compatible; no stored preferences are overwritten or cleared.

### 8.3 Rollout, Coordinated Activation, and Rollback
- **Feature-flag rollout (D4):** Ships behind the existing `gemini-integration` and `local-inspector-review` (plus `inspector-recovery` for automatic serial reviews) preview flags, gated additionally by the verified binary/version floor (`headless`) or credential check (`sdk`). No new user-facing preview flag is introduced.
- **Coordinated merge-train activation and pre-activation live verification:**
  - Phases 2, 3, and 4 keep default production Gemini Local Inspector activation behind an internal compile-time/runtime constant (`GEMINI_LOCAL_INSPECTOR_READY = false` in `src/server/workflows/persona-workload/providers.ts`), overridable only in automated tests and opt-in probes via `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1`.
  - Phase 2 immediately replaces the broken `"Check the missing evidence and submit a fresh snapshot"` error with actionable diagnostics naming Gemini and `Settings > Models`, while keeping Persona diagnostics accurate to `isGeminiLocalInspectorActive()`.
  - Phases 3 (`sdk`) and 4 (`headless`) merge complete, fully tested adapters into `main` without exposing an intermediate release window lacking D3 Settings warnings or D5 model-fallback disclosures. Whenever Phase 1 recorded `DEGRADED_WITH_FALLBACK` for either transport, its corresponding opt-in live probe (`scripts/probe-repository-providers.mjs --gemini-sdk` in Phase 3 and `--gemini-headless` in Phase 4, including live `call_mcp_tool` permission verification) MUST pass and be recorded in `spike-findings.md` before Phase 5 activation.
  - Phase 5 verifies both transports have recorded live verification (`PASS` in Phase 1 or passing Phase 3/4 live probe in `spike-findings.md`) and flips `GEMINI_LOCAL_INSPECTOR_READY = true` (removing the temporary test override) in the exact same merge that delivers `InspectorStatus.localReviewCapability`, inline Settings readiness/fallback warnings, updated `InspectorSettingsPanel` copy, operator docs, and Playwright E2E coverage.
- **Rollback:** Instant and lossless - operators can switch Inspector's provider back to Claude or Codex in `Settings > Models`, toggle `geminiTransport`, or disable `gemini-integration` / `local-inspector-review` without losing saved settings or migrating database rows.
