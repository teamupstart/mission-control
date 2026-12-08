# Phase 4: Offline background LLM runner

Part of [the phased plan](phased-plan.md) for [Gemini CLI and SDK integration](plan.md).

## Outcome

When `gemini-integration` is enabled, operators can select **Gemini** in **Settings > Models** (or via `MISSION_LLM_RUNNER=gemini`) as the app-wide offline model provider or per individual background job (Foreman triage/review/verify/backlog/ship-recovery, Workflow Personas, context compaction, Goal refiner, Dispatch titler, Ensemble comparative/panel judges, and Away digest). Operators can choose between two transports (`MISSION_GEMINI_TRANSPORT` or **Settings > Models**):
1. **`headless` (default)**: Spawns `gemini -p "" --output-format json --model <id>` through `ExecutableLocator`, reusing the operator's existing `gemini` Google OAuth / API login with stateless fresh context per call.
2. **`sdk` (opt-in)**: Calls `@google/genai` (`GoogleGenAI`) directly in-process when `GEMINI_API_KEY` or Vertex AI environment variables are configured, delivering schema-enforced structured JSON (`responseJsonSchema`, `guaranteesInputShape: true`), native inline `LlmImageInput` evidence blocks, and instant `AbortSignal` cancellation without subprocess overhead.

Turning `gemini-integration` off leaves stored `app_config.llm` preferences untouched while resolving active Gemini runner selections back to `DEFAULT_LLM_RUNNER_ID` (`"claude"`) and reporting `"gemini"` as currently unavailable in **Settings > Models**.

## Entry criteria and dependencies

- Direct phase prerequisites: **[Phase 1](phase-1-terminal-harness-and-flag.md)** merged (`GEMINI_INTEGRATION_FLAG_ID`, `locateExecutable("gemini")`, `MODEL_CATALOG.gemini`, `src/shared/gemini-pricing.ts`, and Gemini failure patterns in `src/server/llm/provider-failure.ts`).
- **Concurrent with [Phase 2](phase-2-acp-sdk-driver.md) and [Phase 3](phase-3-mcp-skills-usage-and-residents.md)**: neither consumes files or runtime state owned by this phase.

## Scope

- Appending `"gemini"` to `LLM_RUNNER_IDS` in `src/shared/llm.ts` and adding `GEMINI_TRANSPORTS = ["headless", "sdk"]`, `DEFAULT_GEMINI_TRANSPORT = "headless"`, `GEMINI_TRANSPORT_ENV`, `GEMINI_TRANSPORT_ENV_VAR = "MISSION_GEMINI_TRANSPORT"`, `isGeminiTransport`, `visibleLlmRunners`, and `pickableLlmRunners`.
- Extending `providerModelDefault` (`src/shared/model.ts`) for `"gemini"` (`deep` -> `gemini-2.5-pro`, `balanced` -> `gemini-2.5-flash`, `cheap` -> `gemini-2.5-flash-lite`) and confirming `guardProviderModel` isolates Claude, Codex, and Gemini model IDs across provider switches.
- Extending `LlmConfigSchema` and `LlmConfigPatchSchema` (`src/shared/protocol.ts`), `LlmStatus` (`src/shared/types.ts`, `src/server/llm/status.ts`), `Registry.emitSettingsStatus` (`src/server/registry.ts`), and `src/server/llm/config.ts` (`geminiTransportChoice`, flag-gated `llmRunnerChoice` / `llmJobRunner`, and `pinOutgoingProvider`).
- Implementing `geminiRunner` (`src/server/llm/gemini.ts`) and `@google/genai` adapter (`src/server/llm/gemini-sdk.ts`), registered in `LLM_RUNNERS` (`src/server/llm/index.ts`), plus process-local transport configuration in both the daemon (`src/server/index.ts`) and the HTTP-only Foreman worker (`src/server/foreman/worker.ts`).
- Updating **Settings > Models** (`src/web/components/LlmPanel.tsx`), Foreman model pickers, and Workflow Persona / Ensemble judge model selectors to offer Gemini when `gemini-integration` is enabled (retaining `"gemini"` on already-saved rows when off).
- Enforcing `sandbox: null` on `geminiRunner` initially so GitHub Inspector tool-grant requests fail closed via `grantRefusal` unless Gemini CLI's policy engine passes every read-only + `denyPaths` assertion in `test/llm-runner-contract.test.ts`.

### Non-goals

- Interactive coding-session runtimes (`geminiSdk` ACP in Phase 2; MCP/skills/session usage in Phase 3).
- Persisting `GEMINI_API_KEY` or Vertex AI credentials inside Mission Control's database or settings backups.
- Prompt-only `denyPaths` workarounds for GitHub Inspector (`enforcesDenyPaths` must be provider-enforced or `sandbox` stays `null`).

## Repository findings and inherited contracts

- From Phase 1: `EXECUTABLE_SPECS.gemini` (`locateExecutable("gemini")`), `MODEL_CATALOG.gemini`, `src/shared/gemini-pricing.ts`, and Gemini patterns in `src/server/llm/provider-failure.ts` already exist.
- `LLM_RUNNERS` (`src/server/llm/index.ts`) is an exhaustive `Record<LlmRunnerId, LlmRunner>`, wrapped in `observedRunner(...)`, and `killLiveLlmRuns()` iterates `LLM_RUNNER_IDS` on daemon and Foreman shutdown.
- `src/server/llm/codex.ts` and `src/server/llm/claude.ts` use a process-local function pointer (`configureCodexRunnerTransport`) rather than importing `./config.ts` directly: importing `./config.ts` from a runner creates a module cycle (`config -> status/index -> runner`), and the separate Foreman worker (`src/server/foreman/worker.ts`) is forbidden from reading SQLite, learning the resolved transport over HTTP from `LlmStatus` instead. `gemini.ts` must follow that exact `configureGeminiRunnerTransport` pattern.
- `SettingsStatus` (`docs/agent-guides/change-contracts.md` lines 30-34): adding `geminiTransport` to `LlmStatus` requires adding `geminiTransport` to `Registry.emitSettingsStatus` (`src/server/registry.ts`) and `test/settings-status.test.ts`, or SSE frames silently drop transport changes.
- `guardProviderModel` (`src/shared/model.ts`) loops over `LLM_RUNNER_IDS` and checks `MODEL_CATALOG[provider]`, so appending `"gemini"` to `LLM_RUNNER_IDS` automatically prevents `claude-*` or `gpt-*` models from reaching `geminiRunner` and prevents `gemini-*` models from reaching `claudeRunner` or `codexRunner`.
- `resolveLlmEffort` (`src/shared/llm.ts`) calls `launchEffortLevels(runner, model)` (`src/shared/harness-capabilities.ts`). If `HARNESS_CAPABILITIES.gemini.effort` is `null` in Phase 1, `launchEffortLevels("gemini", model)` returns `[]` and `resolveLlmEffort` cleanly yields `{ level: null, unsupported }`; if the `@google/genai` `sdk` transport or `gemini` CLI supports effort/thinking budgets, `HARNESS_CAPABILITIES.gemini.effort` or runner-level thinking translation maps `opts.thinking === "off"` (`thinkingBudget: 0`) and `opts.effort` cleanly.

## Implementation steps

1. **Shared LLM contracts and provider model defaults (`src/shared/llm.ts`, `src/shared/model.ts`, `src/shared/protocol.ts`, `src/shared/types.ts`)**:
   - Append `"gemini"` to `LLM_RUNNER_IDS`.
   - Define `GEMINI_TRANSPORTS = ["headless", "sdk"] as const`, `GeminiTransport`, `DEFAULT_GEMINI_TRANSPORT = "headless"`, `GEMINI_TRANSPORT_ENV = "GEMINI_TRANSPORT"`, `GEMINI_TRANSPORT_ENV_VAR = "MISSION_GEMINI_TRANSPORT"`, and `isGeminiTransport`.
   - Export `visibleLlmRunners(geminiEnabled: boolean)` and `pickableLlmRunners(geminiEnabled: boolean, current?: string | null)` for UI pickers.
   - Update `providerModelDefault` in `src/shared/model.ts` so `provider === "gemini"` maps `deep` -> `"gemini-2.5-pro"`, `balanced` -> `"gemini-2.5-flash"`, and `cheap` -> `"gemini-2.5-flash-lite"`.
   - Add `geminiTransport` to `LlmConfigSchema`, `LlmConfigPatchSchema`, and `LlmStatus`.
2. **Config resolution, flag gating, and `SettingsStatus` (`src/server/llm/config.ts`, `src/server/llm/status.ts`, `src/server/registry.ts`)**:
   - Add `geminiTransportChoice(cfg)` in `src/server/llm/config.ts`.
   - Gate `llmRunnerChoice` and `llmJobRunner` on `featureEnabled(GEMINI_INTEGRATION_FLAG_ID)`: when `"gemini"` is configured (via `app_config.llm` or `MISSION_LLM_RUNNER`) while the preview flag is off, fall back to `DEFAULT_LLM_RUNNER_ID` (`"claude"`), preserve the stored config untouched, and populate `unknown: "gemini"` so the panel explains why it fell back.
   - Include `geminiTransport` in `llmStatus()` (`src/server/llm/status.ts`), filter `LlmStatus.runners` when `gemini-integration` is off (unless `"gemini"` is currently configured), and add `geminiTransport` to `Registry.emitSettingsStatus` (`src/server/registry.ts`).
3. **Direct `@google/genai` one-shot adapter (`package.json`, `src/server/llm/gemini-sdk.ts`)**:
   - Add `@google/genai` to `package.json` and isolate its import behind `GeminiGenAiDeps` so tests never make network calls.
   - Implement `runGeminiSdkOneShot(prompt, opts, deps)` and `killLiveGeminiSdkRuns()`:
     - Enforce `grantRefusal` immediately if `opts.grant` is non-null (`sandbox` is never available on the raw API client).
     - Validate any `opts.images` via `validateLlmImages` (`src/server/llm/images.ts`) and attach exact bytes as inline MIME parts.
     - Pass `opts.systemPrompt` via `config.systemInstruction`, `opts.schema` via `config.responseJsonSchema`, `opts.thinking === "off"` via `thinkingConfig: { thinkingBudget: 0 }`, and wire `opts.signal` + `setAwakeTimeout` to an `AbortController` tracked in a live set for `killLiveGeminiSdkRuns()`.
     - Extract response text, normalize `usageMetadata` (`promptTokenCount - cachedContentTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`, `cachedContentTokenCount`), price via `src/shared/gemini-pricing.ts`, and emit `reportLlmSpend` when `opts.role` is set.
     - Wrap API errors in `ProviderFailure` (scrubbing secrets and never echoing untrusted prompt/stderr payloads).
4. **Headless CLI runner and registry (`src/server/llm/gemini.ts`, `src/server/llm/index.ts`, `src/server/index.ts`, `src/server/foreman/worker.ts`)**:
   - Implement `geminiRunner: LlmRunner`:
     - Export `configureGeminiRunnerTransport(resolver, sdkDeps)` following `codex.ts`, and wire it in both `src/server/index.ts` and `src/server/foreman/worker.ts` (reading `LlmStatus.geminiTransport` over HTTP in Foreman).
     - When transport resolves to `"sdk"`, delegate to `runGeminiSdkOneShot` with `structuredOutput: { guaranteesInputShape: true }`.
     - When transport resolves to `"headless"`, spawn `locateExecutable("gemini")` in a detached process group (`live` set + `killedRuns` WeakSet + `hookExitOnce`, matching `codex.ts`'s shell-wrapper race protection) with `headlessEnv()` (`MISSION_HEADLESS = "1"`, `dropPaneIdentityEnv`), `-p ""`, `--output-format json`, and `--model` when supplied; never pass `--resume`.
     - If `opts.images` are passed on `"headless"` and CLI headless image flags are unsupported, either route through validated workspace/temp file attachments if verified or fail closed with a clear error directing to the `"sdk"` transport; verify in `test/llm-image-input.test.ts`.
     - Declare `sandbox: null` (refusing `opts.grant` cleanly via `grantRefusal`) unless Gemini CLI's policy engine proves strict read-only tool allowlisting + provider-enforced `denyPaths` under `test/llm-runner-contract.test.ts`.
     - Declare `litter` (`LlmLitterSpec`) if `gemini -p` leaves session files under `~/.gemini/tmp/` when no ephemeral flag exists, so `goal/prune.ts` cleans them up safely.
   - Register `gemini: observedRunner(geminiRunner)` in `LLM_RUNNERS` (`src/server/llm/index.ts`).
5. **Settings > Models UI and documentation (`src/web/components/LlmPanel.tsx`, `docs/models.md`, `docs/configuration.md`, `README.md`)**:
   - Render Gemini in the app-wide and per-job provider pickers (`pickableLlmRunners`) and add the Gemini transport control (`headless` vs `sdk`) matching Claude and Codex's transport rows.
   - Document `MISSION_LLM_RUNNER=gemini`, `MISSION_GEMINI_TRANSPORT`, `GEMINI_API_KEY`, and GitHub Inspector's sandbox posture when Gemini is selected.

## Data, API, migration, and compatibility details

- **No SQLite schema migration is required.** `app_config.llm` (`LlmConfigSchema`) uses `.catch("")` and per-value `.catch("")` maps so older and newer builds round-trip `runner: "gemini"`, `runners[job]: "gemini"`, and `geminiTransport` without throwing on downgrade.
- **`pinOutgoingProvider` (`src/server/llm/config.ts`) works automatically**: switching the app-wide provider to or from `"gemini"` pins existing unpinned per-job model overrides to their outgoing provider so a Claude or Codex model override is never silently reinterpreted against Gemini.
- **Foreman process boundary preserved**: Foreman never reads `app_config` or `featureFlags` from SQLite; it receives resolved `LlmStatus` over HTTP from the daemon and posts `LlmSpendReport` back over HTTP.

## Tests and verification

- Unit and contract tests:
  - `test/llm-runner-contract.test.ts`: Extend the full contract matrix to `geminiRunner` across both `headless` (fake `gemini` shell binary with FIFO orphan-hold test) and `sdk` (injected fake `@google/genai` client): stateless empty context, `MISSION_HEADLESS=1` and stripped `TMUX_PANE`/`WEZTERM_PANE`/`ITERM_SESSION_ID`, group `SIGKILL` cleanup on timeout/abort/shutdown, operator-brief non-leakage on failure, `LlmSpendReport` emission for `role`-tagged runs, `grantRefusal` on `sandbox: null`, and `responseJsonSchema` forwarding on `sdk`.
  - `test/llm-image-input.test.ts`, `test/llm-config.test.ts`, `test/llm-job-execution.test.ts`, `test/llm-jobs.test.ts`, `test/llm-panel.test.ts`, `test/workflow-llm-calls.test.ts`, and `test/settings-status.test.ts` (asserting `geminiTransport` comparison in `emitSettingsStatus`).
- Playwright E2E (`e2e/specs/settings-models-gemini.spec.ts`):
  - Verify Gemini is hidden in **Settings > Models** when `gemini-integration` is off, appears live when toggled on, persists app-wide and per-job Gemini provider + transport selections, executes a faked background title/goal call cleanly, and falls back gracefully without erasing saved config when the preview flag is toggled back off.
- Run: `npm run typecheck && npm run lint && npm run konsistent && npm test && npm run build && npm run smoke && npm run test:e2e && node scripts/check-doc-links.mjs`.

## Merge and exit criteria

- Every background job site (`runJob`, `runJobStructured`, Foreman worker loops, Workflow Personas, Ensemble judges) executes cleanly on `geminiRunner` under fake transports with spend recorded in `usage_ledger`.
- `test/llm-runner-contract.test.ts` and `test/settings-status.test.ts` pass with zero exemptions.
- Merging Phase 4 before or after Phases 2 and 3 leaves `main` green with no cross-phase fixups needed.

## Downstream handoff

- Completes the offline `LlmRunner` Gemini track.
- If a later release enables GitHub Inspector read-only tool grants on Gemini, that change must supply a non-null `geminiRunner.sandbox` backed by provider-enforced `denyPaths` tests in `test/llm-runner-contract.test.ts`.

## Cross-phase audit record

- **Audit against `plan.md`, `phased-plan.md`, and Phases 1-3**:
  - Identified that both Phase 2 (`geminiSdk` capacity retries) and Phase 4 (`geminiRunner` `ProviderFailure` classification) need Gemini error patterns in `src/server/llm/provider-failure.ts`. Moved `provider-failure.ts` Gemini pattern updates into **Phase 1** so Phase 2 and Phase 4 touch strictly disjoint server modules (reconciled in `phased-plan.md`, `phase-1-terminal-harness-and-flag.md`, and `phase-2-acp-sdk-driver.md`).
  - Confirmed `Registry.emitSettingsStatus` (`src/server/registry.ts`) is updated here for `LlmStatus.geminiTransport` and untouched by Phases 1-3.
