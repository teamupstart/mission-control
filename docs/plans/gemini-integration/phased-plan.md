# Gemini CLI and SDK integration: phased implementation plan

Source plan: [`docs/plans/gemini-integration/plan.md`](plan.md). Every phase file beside this index is the proposed route for one pull request; the source plan's outcome and recorded human decisions are the requirements.

## Incorporated decisions

| Decision | Adopted | Owning phase |
| --- | --- | --- |
| Target agent runtime | Google Gemini CLI (`gemini` + `gemini --acp` over Agent Client Protocol) as a 4th harness in `AGENT_TYPES`, matching Claude Code and Codex | 1 (terminal), 2 (ACP SDK), 3 (ecosystem) |
| Target surfaces | Both interactive coding sessions (`AGENT_TYPES` + `SdkSpec`) and offline background model jobs (`LLM_RUNNER_IDS` for Foreman, Personas, Inspector, Goal refiner, Titler, Digest) | 1-3 (interactive), 4 (offline `LlmRunner`) |
| Rollout posture | Full-parity phased plan gated behind preview feature flag `gemini-integration` (`GEMINI_INTEGRATION_FLAG_ID`) | 1 (flag & harness gates), 4 (LLM runner gates) |
| Credentials & auth | Owned entirely by Gemini CLI (`~/.gemini` Google OAuth) and standard Google environment variables (`GEMINI_API_KEY`, Vertex AI); zero Google secret storage in Mission Control | all |
| Offline `LlmRunner` transports | `GEMINI_TRANSPORTS = ["headless", "sdk"]` defaulting to `"headless"` (`gemini -p --output-format json`), with opt-in `"sdk"` (`@google/genai`) for direct schema-validated text and multimodal calls | 4 |
| Inspector sandbox | `sandbox: null` until Gemini CLI's policy engine proves provider-enforced `denyPaths` under `test/llm-runner-contract.test.ts` | 4 |

## Findings that change the route

1. **Standalone preparation-only Phase 0 is folded into Phases 1 and 2.** The source plan sketched a separate ~250-line Phase 0 probe before Phase 1. Under the phased-plan sizing rubric, preparation-only or fixture-only phases are avoided; probe scripts and captured wire fixtures belong in the phase whose runtime behavior they validate (`scripts/probe-gemini-harness.ts` lands with terminal/transcript/hook fixtures in Phase 1 and extends to ACP JSON-RPC frames in Phase 2). This yields **four** mergeable vertical-slice phases instead of five.
2. **`HarnessesConfigSchema` names each agent explicitly rather than deriving from `z.record`.** In `src/shared/protocol.ts` (`defaultModel`, `defaultEffort`, `sessionRuntime`, `terminalBackend`, `advisor`), `HarnessesConfigPatchSchema`, `DEFAULT_HARNESSES_SESSION_RUNTIMES`, `DEFAULT_HARNESSES_TERMINAL_BACKENDS`, and `LEGACY_SESSION_RUNTIMES` (`src/server/harnesses.ts`), `claude`, `codex`, and `pi` are explicit object properties with `.prefault(...)` defaults so pre-existing `app_config.harnesses` rows upgrade without migrations. Phase 1 must extend all five object shapes and `LEGACY_SESSION_RUNTIMES` together (`sessionRuntime.gemini` defaulting to `"terminal"` in Phase 1, then promoting new-install default to `"sdk"` in Phase 2 while keeping `"terminal"` in `LEGACY_SESSION_RUNTIMES`).
3. **Several browser surfaces freeze `AGENT_TYPES` derivations at module load.** `src/web/components/HarnessesPanel.tsx` (`HARNESS_CARDS`, `AUTO_AGENTS`, `AUTO_EXCLUDED`, `AUTO_SDK_ONLY`, `AUTO_MODE_LABEL`), `src/web/components/SkillsPanel.tsx` (`UNSKILLED`), and `src/shared/settings-controls.ts` (`HARNESS_CONTROLS`) compute arrays from `AGENT_TYPES` at import time. Because feature flags update live without reloading (`docs/feature-flags.md`), Phase 1 replaces bare `AGENT_TYPES` iteration in UI surfaces with pure flag-aware helpers (`visibleAgentTypes(flags)` and `pickableAgentTypes(flags, retainedValue)` in `src/shared/harness-capabilities.ts`) computed inside render/selectors rather than frozen at module load.
4. **Retained `<select>` options are mandatory when `gemini-integration` is switched off.** Per `docs/agent-guides/change-contracts.md` ("Nameable is wider than addable"), hiding `"gemini"` unconditionally when the preview flag turns off would cause `<select>` controls editing an already-saved Gemini task, schedule, task source, or kind default to paint another option as selected and silently overwrite the stored `"gemini"` choice on the next edit. `pickableAgentTypes(flags, current)` and `pickableLlmRunners(flags, current)` keep `"gemini"` in the option list as a retained choice whenever `current === "gemini"`, while refusing *new* Gemini dispatches and falling back cleanly at runtime resolution.
5. **Desktop integration and migration inventories iterate `AGENT_TYPES`.** `src/main/integrations.ts` and `src/main/migration-integrations.ts` (including `inventory.mcp.length > AGENT_TYPES.length`) walk `AGENT_TYPES` automatically. Phase 1 keeps `HARNESS_CAPABILITIES.gemini.mcp = null` so app-move migration skips Gemini cleanly until Phase 3 wires `gemini mcp add` and `~/.gemini/settings.json` migration together.
6. **`SettingsStatus` requires explicit field-by-field comparison in `Registry.emitSettingsStatus`.** Adding `geminiTransport` to `LlmStatus` (`src/shared/types.ts`, `src/server/llm/status.ts`) in Phase 4 will silently fail to broadcast SSE updates and fail `test/settings-status.test.ts` unless `Registry.emitSettingsStatus` (`src/server/registry.ts`) compares `geminiTransport` alongside `claudeTransport` and `codexTransport`.
7. **Placing shared Gemini token pricing and provider-failure patterns in Phase 1 unlocks concurrency for Phase 4.** Both interactive session usage (`HARNESSES.gemini.usage` in Phase 3) and offline `LlmRunner` spend accounting (`src/server/llm/gemini.ts` in Phase 4) price Gemini token counts against the same versioned rate table (`src/shared/gemini-pricing.ts`, mirroring `src/shared/codex-pricing.ts` with 200k long-context multipliers and cached-input rates), and both `geminiSdk` (Phase 2) and `geminiRunner` (Phase 4) classify Gemini capacity/auth/token-limit strings through `src/server/llm/provider-failure.ts`. Landing `src/shared/gemini-pricing.ts` and the Gemini `provider-failure.ts` patterns alongside `MODEL_CATALOG.gemini` in Phase 1 removes all server-module contention between `(Phase 2 -> Phase 3)` and `Phase 4`, allowing Phase 4 to execute concurrently immediately after Phase 1 merges.
8. **`session-settings-owners.ts` auto-generates per-agent settings keys from `AGENT_TYPES`.** `src/server/session-settings-owners.ts` maps over `AGENT_TYPES` for `harnesses.*.<agent>` and `foreman.backlogDefaultModel.<agent>`. Phase 1 must update `ForemanConfigSchema.backlogDefaultModel` (`src/shared/protocol.ts` and `src/web/components/ForemanSettingsPanel.tsx`) and settings-owner tests in the same commit as `AGENT_TYPES` so `mission_settings` stays exhaustive.

## Sizing

Estimated gross production lines added or materially changed, excluding tests, captured fixtures, lockfile updates, and documentation: **2,300 to 3,200 lines**.

Assumptions: `ExecutableLocator`, `Registry`, `SdkSupervisor`, `SessionTransferCoordinator`, `PendingTurnManager`, `TaskManager`, `ResidentManager`, `WorkflowManager`, and `runStructured` require no structural redesign and are extended strictly through their existing `AgentType` and `LlmRunnerId` registries.

| Phase | Estimate (non-test LoC) | Why it is a separate merge unit |
| --- | --- | --- |
| 1 Terminal harness, preview flag, and catalog | 850-1,150 | Smallest vertical slice that satisfies every `Record<AgentType, ...>` compiler gate and delivers a working, flag-gated terminal Gemini session with transcripts, hooks, and model discovery. Combining Phase 2's ACP JSON-RPC driver here would double PR size and mix terminal discovery/TUI semantics with subprocess RPC state machines. |
| 2 Embedded ACP SDK driver and inbox approvals | 650-900 | Introduces `@agentclientprotocol/sdk` (`gemini --acp`), bidirectional `session/request_permission` correlation, capacity retries, daemon-restart session restore, Work Queue eligibility, and SDK-to-terminal transfer. High concurrency surface that benefits from isolated review on top of Phase 1's settled transcript and registry wiring. |
| 3 Mission MCP, skills, usage ledger, and Residents | 400-550 | Connects external config surfaces (`~/.gemini/settings.json` `mcpServers`, `~/.gemini/skills`, `--include-directories`, `GEMINI_CLI_HOME` Resident isolation, and `usage_ledger` rollout ingestion). Separating this from Phase 2 keeps secret-scrubbed Resident MCP probes and spend-ledger invariants in a focused, auditable PR. |
| 4 Offline `LlmRunner` (`headless` + `@google/genai`) | 400-600 | Extends an independent axis (`LLM_RUNNER_IDS`, `LlmConfigSchema`, `LlmStatus`, Foreman/daemon background jobs, and **Settings > Models**). Independent of `SdkSpec` and MCP/skills, so splitting it allows parallel execution after Phase 1 and isolates offline runner security contracts (`headlessEnv`, `killLiveRuns`, `grantRefusal`). |

## Phase table

| Phase | File | Direct prerequisites | Mergeable intermediate behavior |
| --- | --- | --- | --- |
| 1 | [phase-1-terminal-harness-and-flag.md](phase-1-terminal-harness-and-flag.md) | planning merge | Enabling `gemini-integration` reveals Gemini CLI in Setup, Harnesses, and Dispatch; operators can dispatch, discover, message, resume, and read transcripts/hooks for terminal Gemini sessions. |
| 2 | [phase-2-acp-sdk-driver.md](phase-2-acp-sdk-driver.md) | 1 | Operators can run Gemini sessions on the embedded `sdk` runtime (`gemini --acp`), answer tool permissions in the Attention Inbox, automate sessions with Foreman Work Queue, survive daemon restarts, and transfer live sessions to a terminal. |
| 3 | [phase-3-mcp-skills-usage-and-residents.md](phase-3-mcp-skills-usage-and-residents.md) | 2 | Gemini sessions receive Mission MCP tools, `~/.gemini/skills`, multi-repo `--include-directories` grants, accurate `usage_ledger` spend tracking, Resident profile isolation, and mixed-harness Ensemble participation. |
| 4 | [phase-4-offline-llm-runner.md](phase-4-offline-llm-runner.md) | 1 | Operators can select Gemini (`headless` CLI or `@google/genai` `sdk`) globally or per job in **Settings > Models** for Foreman, Workflow Personas, compaction, Goal refinement, titling, and Away digests. |

```mermaid
flowchart LR
  Plan[Planning PR merged] --> P1[1 Terminal harness & preview flag]
  P1 --> P2[2 Embedded ACP SDK driver]
  P2 --> P3[3 MCP, skills, usage & Residents]
  P1 --> P4[4 Offline LlmRunner]
```

## Concurrency and merge order

- **Phase 1** merges first because it owns `AGENT_TYPES` += `"gemini"`, `EXECUTABLE_IDS` += `"gemini"`, `GEMINI_INTEGRATION_FLAG_ID`, `MODEL_CATALOG.gemini`, `src/shared/gemini-pricing.ts`, and Gemini patterns in `src/server/llm/provider-failure.ts`.
- After **Phase 1** merges, **Phase 2** and **Phase 4** may run concurrently:
  - Phase 2 touches `src/server/harness/gemini/sdk*.ts`, `HARNESS_CAPABILITIES.gemini.runtimes` / `interrupt` / `workQueue`, `HARNESSES.gemini.sdk`, and `HarnessesConfigSchema.sessionRuntime.gemini`.
  - Phase 4 touches `src/shared/llm.ts`, `src/server/llm/*`, `LlmConfigSchema`, `LlmStatus`, `Registry.emitSettingsStatus`, and `src/web/components/LlmPanel.tsx` (Settings > Models).
  - Their only shared touchpoints are `package.json` / `package-lock.json` (`@agentclientprotocol/sdk` in Phase 2 vs `@google/genai` in Phase 4) and `src/shared/model.ts` (Phase 1 already adds `MODEL_CATALOG.gemini`; Phase 4 only updates `providerModelDefault` and `guardProviderModel`), making rebase in either merge order trivial.
- **Phase 3** depends directly on **Phase 2** (it wires launch-scoped MCP, multi-repo roots, and Resident `mcpSelection` into both the terminal launcher from Phase 1 and the ACP `session/new` driver from Phase 2) and remains independent of **Phase 4**.

## Cross-phase contracts

1. **Append-only persisted identifiers.** `"gemini"` is appended at the end of `AGENT_TYPES` (`src/shared/types.ts`), `EXECUTABLE_IDS` (`src/shared/executables.ts`), and `LLM_RUNNER_IDS` (`src/shared/llm.ts`); `"gemini-cli"` (Phase 1) and `"gemini-mcp-trust"` (Phase 3) are appended at the end of `SETUP_DEPENDENCY_IDS` (`src/shared/setup-catalog.ts`). None may ever be reordered, renamed, or removed.
2. **One preview flag, live everywhere.** `GEMINI_INTEGRATION_FLAG_ID = "gemini-integration"` in `src/shared/feature-flag-registry.ts` is the sole rollout gate across all four phases:
   - Persisted schemas (`HarnessesConfigSchema`, `LlmConfigSchema`, SQLite readers, SSE session projections) always accept `"gemini"` regardless of flag state.
   - Browser pickers use `visibleAgentTypes(flags)` / `pickableAgentTypes(flags, current)` (Phase 1) and `visibleLlmRunners(flags)` / `pickableLlmRunners(flags, current)` (Phase 4), retaining `"gemini"` only when displaying an already-stored choice while the flag is off.
   - Daemon action boundaries (`Dispatcher.dispatch`, `TaskManager.create`, `ResidentManager.launch`, and `llmRunnerChoice` / `llmJobRunner`) check `featureEnabled(GEMINI_INTEGRATION_FLAG_ID)` live per operation. Turning the flag off refuses new Gemini session launches with a clear message and falls back offline `LlmRunner` resolution to `DEFAULT_LLM_RUNNER_ID` (`"claude"`) while reporting `unsupported` / `unknown` without mutating stored preferences.
3. **Executable resolution through `ExecutableLocator` only.** Every spawn of `gemini` (discovery, model catalog probe, terminal launch, ACP `gemini --acp` child, MCP registration, and `gemini -p` headless runner) resolves through `locateExecutable("gemini")` (`MISSION_GEMINI_BIN` override chain) and never calls `which`, walks `PATH`, or spawns bare `"gemini"`.
4. **One-fact-in-two-files parity invariants.** Every phase preserves Mission Control's paired contract tests at its merge boundary:
   - `HARNESS_CAPABILITIES.gemini.runtimes.includes("sdk")` === `(HARNESSES.gemini.sdk !== null)` (`test/harness-sdk.test.ts`: both `false`/`null` in Phase 1; both `true`/non-null in Phase 2).
   - `HARNESS_CAPABILITIES.gemini.resumes` === `(HARNESSES.gemini.resume !== null)` (`test/harness-resume.test.ts`).
   - `HARNESS_CAPABILITIES.gemini.discoversModels` === `(HARNESSES.gemini.models.discover !== null)` (`test/harness-model-catalog.test.ts`).
   - `(GOAL_UNSUPPORTED.gemini === null)` === `(HARNESSES.gemini.transcript?.messages !== null)` (`test/harness-transcript.test.ts`).
5. **Single usage-ledger writer per session.** Token normalization (`input` excluding `cachedContentTokenCount`, `reasoningOutput` carrying `thoughtsTokenCount`) and Standard API rate lookup live once in `src/shared/gemini-pricing.ts` (Phase 1). Phase 2 emits live `SdkUsage` for card/context telemetry without writing `usage_ledger` rows until Phase 3 establishes the single authoritative session writer (`writer = 'rollout'` vs `'driver'` verified against real ACP transcript output) so no session turn is ever double-counted.
6. **Zero model tokens and zero host `~/.gemini` reads in tests.** Every unit, integration, smoke, and Playwright E2E test injects scripted fixtures (`GeminiSdkDeps`, fake `gemini` shell/Node scripts, and `MISSION_HOME` / `GEMINI_CLI_HOME` inside `tempDir`).

## Final verification

After all four phases merge:
1. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`, `npm run build`, `npm run smoke`, `npm run test:e2e`, and `node scripts/check-doc-links.mjs`.
2. Verify end-to-end under `npm run test:e2e` with fake Gemini CLI, fake ACP stdio server, and fake `@google/genai` deps:
   - Toggle **Gemini CLI and SDK** (`gemini-integration`) in **Settings > Feature flags** and confirm live appearance/removal across two open dashboard windows without reload.
   - Dispatch both a `terminal` and an `sdk` Gemini session, stream turns, resolve a `session/request_permission` approval in the Attention Inbox, run a Foreman Work Queue item, survive a daemon restart, and transfer the `sdk` session to a terminal via `gemini --resume`.
   - Select Gemini in **Settings > Models** (`headless` and `sdk` transports) and execute structured background jobs with spend recorded in `usage_ledger`.
