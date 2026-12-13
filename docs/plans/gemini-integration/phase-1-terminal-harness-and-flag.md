# Phase 1: Terminal harness, preview flag, and catalog

Part of [the phased plan](phased-plan.md) for [Gemini CLI and SDK integration](plan.md).

## Outcome

Enabling the **Gemini CLI and SDK** (`gemini-integration`) preview flag in **Settings > Feature flags** exposes Gemini CLI across **Settings > Setup**, **Settings > Harnesses**, **Dispatch**, **Backlog**, **Schedules**, and **Task Sources**. Operators can dispatch terminal Gemini CLI (`gemini`) sessions, discover operator-started `gemini` processes in panes, stream conversation transcripts and runtime metadata, observe `.gemini/settings.json` lifecycle hooks (`work_started` / `turn_completed`), select shipped or live-discovered Gemini models, and resume existing conversations via `gemini --resume <sessionId>`. While the preview flag is off (the default), Gemini is hidden from new-selection UI controls and refused at dispatch, while stored configurations and historical rows remain readable.

## Entry criteria and dependencies

- The planning pull request containing `plan.md`, `phased-plan.md`, and the four phase documents has merged (or these files exist in the target branch).
- Direct phase prerequisites: **none**.

## Scope

- Empirical verification script (`scripts/probe-gemini-harness.ts`) and committed wire fixtures (`test/fixtures/gemini/`) for Gemini CLI transcripts, hooks, CLI flags, and TUI prompt/paste behavior.
- Preview feature flag `GEMINI_INTEGRATION_FLAG_ID = "gemini-integration"` in `src/shared/feature-flag-registry.ts` plus live flag-aware agent filtering helpers (`visibleAgentTypes`, `pickableAgentTypes`).
- Executable registration (`EXECUTABLE_IDS` += `"gemini"`, `EXECUTABLE_SPECS.gemini` with `GEMINI_BIN` override) and Setup check (`SETUP_DEPENDENCY_IDS` += `"gemini-cli"`).
- Appending `"gemini"` to `AGENT_TYPES` and satisfying all six compiler-enforced `Record<AgentType, ...>` registries (`AGENT_IDENTITY`, `MODEL_CATALOG`, `COST_UNSUPPORTED`, `GOAL_UNSUPPORTED`, `HARNESS_CAPABILITIES`, `HARNESSES`) plus `HarnessesConfigSchema`, `ForemanConfigSchema.backlogDefaultModel`, and `session-settings-owners.ts`.
- Shared Gemini token-pricing snapshot (`src/shared/gemini-pricing.ts` and `src/server/harness/gemini/pricing.ts`) and Gemini capacity/auth/token-limit patterns in `src/server/llm/provider-failure.ts` so Phases 2, 3, and 4 share them without file contention.
- Server-side terminal harness modules under `src/server/harness/gemini/` (`bin.ts`, `detect.ts`, `control.ts`, `launch.ts`, `transcript.ts`, `hooks.ts`, `tui.ts`, `model-catalog.ts`) and hook bridge plumbing under `hooks/`.

### Non-goals

- Embedded ACP SDK driver (`geminiSdk` and `"sdk"` in `runtimes` belong to Phase 2; Phase 1 sets `sdk: null` and `runtimes: ["terminal"]`).
- Foreman Work Queue automation on Gemini (`workQueue: null` in Phase 1 until Phase 2 verifies correlated request answering alongside terminal hooks).
- Mission MCP registration (`mcp: null`, `missionTools: null`), `~/.gemini/skills` installation (`skills: null`), `--include-directories` multi-repo dispatch (`multiRepoDispatch: null`), `usage_ledger` ingestion (`usage: null`), and Resident profile selection (Phase 3).
- Offline background `LlmRunner` (`LLM_RUNNER_IDS` remains `["claude", "codex"]` until Phase 4).

## Repository findings and inherited contracts

- `test/session-compiler-agent.test.ts` proves that adding an ID to `AGENT_TYPES` (`src/shared/types.ts`) fails `tsc` until `src/shared/agent.ts`, `src/shared/cost.ts`, `src/shared/goal.ts`, `src/shared/model.ts`, `src/shared/harness-capabilities.ts`, and `src/server/harness/index.ts` all carry concrete entries.
- `test/harness-sdk.test.ts` enforces that every `AgentType` includes `"terminal"` in `HARNESS_CAPABILITIES[agent].runtimes` and that `runtimes.includes("sdk")` equals `HARNESSES[agent].sdk !== null`.
- `test/harness-transcript.test.ts` enforces `(GOAL_UNSUPPORTED[agent] === null) === (HARNESSES[agent].transcript?.messages !== null)`.
- `test/harness-resume.test.ts` enforces `HARNESS_CAPABILITIES[agent].resumes === (HARNESSES[agent].resume !== null)`.
- `test/harness-model-catalog.test.ts` enforces `HARNESS_CAPABILITIES[agent].discoversModels === (HARNESSES[agent].models.discover !== null)`.
- `HarnessesConfigSchema` (`src/shared/protocol.ts`), `HarnessesConfigPatchSchema`, and `LEGACY_SESSION_RUNTIMES` (`src/server/harnesses.ts`) spell `claude`, `codex`, and `pi` explicitly on `defaultModel`, `defaultEffort`, `sessionRuntime`, `terminalBackend`, and `advisor`.
- `src/web/components/HarnessesPanel.tsx`, `src/web/components/SkillsPanel.tsx`, and `src/shared/settings-controls.ts` currently compute `AGENT_TYPES`-derived lists at module load; these must become functions taking `FeatureFlagsConfig` / resolved booleans so live toggles in **Settings > Feature flags** update open windows immediately without reload (`docs/feature-flags.md`).
- `src/main/integrations.ts` and `src/main/migration-integrations.ts` iterate `AGENT_TYPES`; keeping `HARNESS_CAPABILITIES.gemini.mcp = null` and `skills = null` in Phase 1 ensures desktop install/migration inventories skip Gemini cleanly without special-case branches.

## Implementation steps

1. **Empirical CLI verification and fixture capture (`scripts/probe-gemini-harness.ts`, `test/fixtures/gemini/`)**:
   - Build a standalone developer probe script (never run automatically in CI) that exercises an installed `@google/gemini-cli` binary in an isolated temp home (`GEMINI_CLI_HOME` / `HOME`) to capture real session transcript files (`~/.gemini/tmp/<project_hash>/chats/...`), `.gemini/settings.json` hook stdin JSON payloads (`SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `Notification`, `SessionEnd`), `--approval-mode` flag behavior (`default`, `auto_edit`, `plan`, `yolo`), `--resume <id>`, and TUI composer/paste behavior.
   - Save sanitized, deterministic sample payloads under `test/fixtures/gemini/` to back unit tests.
2. **Feature flag registration (`src/shared/feature-flag-registry.ts`, `docs/feature-flags.md`)**:
   - Export `GEMINI_INTEGRATION_FLAG_ID = "gemini-integration" as const` and add its `preview` entry to `FEATURE_FLAGS` (clear label, description, `sessionSetting` policy, and search `keywords: ["gemini", "google", "harness", "agent", "sdk", "cli"]`).
3. **Executable locator and Setup (`src/shared/executables.ts`, `src/server/executables/catalog.ts`, `src/shared/setup-catalog.ts`, `src/server/setup/service.ts`)**:
   - Append `"gemini"` to `EXECUTABLE_IDS` and add `gemini: spec("gemini", "Gemini CLI", "gemini", "GEMINI_BIN")` to `EXECUTABLE_SPECS`.
   - Append `"gemini-cli"` to `SETUP_DEPENDENCY_IDS`, gated in `availableSetupDependencyIds` by `GEMINI_INTEGRATION_FLAG_ID` (matching `MACOS_TERMINAL_FLAG_ID`), and wire the `locateExecutable("gemini")` probe in `src/server/setup/service.ts`.
4. **Shared types, identity, model catalog, and token pricing (`src/shared/types.ts`, `src/shared/agent.ts`, `src/shared/model.ts`, `src/shared/gemini-pricing.ts`, `src/shared/cost.ts`, `src/shared/goal.ts`)**:
   - Append `"gemini"` to `AGENT_TYPES` (`["claude", "codex", "pi", "gemini"]`).
   - Add `AGENT_IDENTITY.gemini = { label: "Gemini CLI", speaker: "gemini", accent: "#06b6d4" }`.
   - Add `gemini-*` display formatting in `modelLabel()` (`gemini-2.5-pro` -> `"Gemini 2.5 Pro"`, `gemini-2.5-flash-lite` -> `"Gemini 2.5 Flash Lite"`, plus Gemini 3/4 family tokens) and populate `MODEL_CATALOG.gemini` with shipped fallback rows.
   - Create `src/shared/gemini-pricing.ts` and `src/server/harness/gemini/pricing.ts` (modeled on `src/shared/codex-pricing.ts`) holding `GEMINI_PRICE_VERSION`, `GEMINI_STANDARD_PRICES` (including `> 200_000` long-context multipliers and `cachedInputPerM`), and `estimateGeminiApiUsage`, returning `null` for unverified models.
   - Set `GOAL_UNSUPPORTED.gemini = null` and `COST_UNSUPPORTED.gemini = "Gemini CLI usage accounting is not enabled in this build yet."` (cleared to `null` in Phase 3 when `geminiUsage` lands).
   - Extend `isTokenExhaustion`, `isProviderCapacityMessage`, and `classifyProviderFailure` in `src/server/llm/provider-failure.ts` for Gemini error strings (`RESOURCE_EXHAUSTED`, `API_KEY_INVALID`, `UNAUTHENTICATED`, `model is overloaded`, and Gemini token-limit messages).
5. **Browser-safe harness capabilities and live flag helpers (`src/shared/harness-capabilities.ts`)**:
   - Declare `HARNESS_CAPABILITIES.gemini`: `id: "gemini"`, `sdkDriverStoppable: true`, `runtimes: ["terminal"]`, `resumes: true`, `discoversModels: true` (with `modelProviderSignIn` naming `gemini` sign-in / `GEMINI_API_KEY`), `permissionModes` mapped from `--approval-mode` (`default`, `acceptEdits` -> `auto_edit`, `plan`, `auto` / `bypassPermissions` -> `yolo` as verified by the probe), `clearContext: { command: "/clear" }` (if verified, else `null`), `interrupt: { runtimes: ["terminal"] }`, `standingInstructions: { outOfBand: {} }`, `artifactPublishing: { publishes: false, unavailable: "..." }`, and `null` for `skills`, `skillSelection`, `mcpSelection`, `extensions`, `workQueue`, `mcp`, `missionTools`, `effort` (unless CLI launch flag verified), `advisor`, `multiRepoDispatch`, and `steering`.
   - Export `visibleAgentTypes(geminiEnabled: boolean): readonly AgentType[]` and `pickableAgentTypes(geminiEnabled: boolean, current?: AgentType | null): readonly AgentType[]` so UI surfaces hide `"gemini"` when off unless displaying a retained `"gemini"` value.
6. **Config schemas and settings owners (`src/shared/protocol.ts`, `src/server/harnesses.ts`, `src/server/session-settings-owners.ts`)**:
   - Extend `HarnessesConfigSchema`, `HarnessesConfigPatchSchema`, `DEFAULT_HARNESSES_SESSION_RUNTIMES` (`gemini: "terminal"`), `DEFAULT_HARNESSES_TERMINAL_BACKENDS` (`gemini: null`), `LEGACY_SESSION_RUNTIMES` (`gemini: "terminal"`), and `ForemanConfigSchema.backlogDefaultModel` with `gemini`.
   - Verify `session-settings-owners.ts` exposes the matching `harnesses.*` and `foreman.backlogDefaultModel.gemini` keys cleanly.
7. **Server-side Gemini terminal harness (`src/server/harness/gemini/*.ts`, `src/server/harness/index.ts`, `src/server/harness/resume-tools.ts`, `hooks/`, `src/server/dispatcher.ts`)**:
   - `bin.ts`: `env: "GEMINI_BIN"`, `legacyEnv: []`, `command: "gemini"`.
   - `detect.ts`: `commands: ["gemini"]`, `argvSignatures: ["@google/gemini-cli"]`, `background: { subcommands: ["mcp"], flags: ["--acp", "--experimental-acp", "-p", "--prompt"] }`.
   - `control.ts` and `tui.ts`: measured `keystroke` settle/paste-placeholder spec and TUI dialog/footer spec (or `tui: null` if neither sub-capability is readable, honoring `test/harness-tui.test.ts`).
   - `transcript.ts`: bounded byte-offset transcript locator and reader (`locate`, `locateByConversation`, `passiveRead`, `messages` with `window`, `since`, `size`, `initial`, `before`, `after`, `appended`, `narration`) over Gemini CLI's local session files.
   - `hooks.ts` + `hooks/` bridge: launch-scoped `.gemini/settings.json` / environment hook wiring (`prepareGeminiLaunch` in `launch.ts`, analogous to `codex/launch.ts`) translating `SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `Notification`, and `SessionEnd` into `HookReading` and `WorkCycleSignal`.
   - `model-catalog.ts`: prompt-free / bounded model catalog discovery via `locateExecutable("gemini")` (or shipped-plus-auth check).
   - `HARNESSES.gemini`: wire all specs above, `sdk: null`, `usage: null`, `resume: { argv: (id, mode) => ["--resume", id, ...geminiResumeModeArgs(mode)] }` guarded by `GEMINI_MODES`.
   - Enforce `featureEnabled(GEMINI_INTEGRATION_FLAG_ID)` in `TaskManager.create` / `Dispatcher.dispatch` so API/MCP callers cannot launch new `"gemini"` tasks while the preview flag is off.
8. **Dashboard pickers and panels (`src/web/`)**:
   - Convert module-load `AGENT_TYPES` constants in `HarnessesPanel.tsx`, `SkillsPanel.tsx`, and `settings-controls.ts` to flag-parameterized helpers.
   - Use `pickableAgentTypes(geminiEnabled, currentAgent)` across `DispatchModal.tsx`, `BacklogBulkEditModal.tsx`, `TaskKindDefaults.tsx`, `TaskSourcesPanel.tsx`, `ScheduleEditor.tsx`, `EnsembleDispatch.tsx`, and `ForemanSettingsPanel.tsx`, and `visibleAgentTypes(geminiEnabled)` in `App.tsx`'s empty-state copy.

## Data, API, migration, and compatibility details

- **No SQLite schema migration is required.** `tasks.agent`, `sdk_sessions.agent`, `usage_ledger.agent`, `mission_schedules`, and `ensemble_*` columns store TEXT and decode through `AGENT_TYPES` (`readPersistedEnum` / `readOptionalEnum`).
- **`app_config.harnesses` and `app_config.foreman` upgrade in place** via Zod `.default(...)` and `.prefault(...)`; existing rows missing `gemini` keys hydrate cleanly with `null` / `"terminal"` defaults, and `partialPatch` preserves absent keys on write.
- **Downgrade and flag-off safety**: Turning `gemini-integration` off leaves stored `defaultModel.gemini`, saved tasks, and historical transcripts intact, hides Gemini from fresh pickers, keeps `"gemini"` visible as a retained `<option>` on records that already name it, and refuses new Gemini dispatches with HTTP 400 / a clear task launch error.

## Tests and verification

- Unit and contract tests:
  - `test/session-compiler-agent.test.ts` (update baseline `AGENT_TYPES_DECL` to include `"gemini"` while keeping `PROBE_AGENT` failing all 6 records).
  - `test/executable-contracts.test.ts` (`gemini` locator resolution and zero undeclared `child_process` calls).
  - `test/feature-flags.test.ts`, `test/harnesses-config.test.ts`, `test/harnesses-panel.test.ts`, `test/harness-capabilities.test.ts`, `test/harness-bin.test.ts`, `test/harness-control.test.ts`, `test/harness-hooks.test.ts`, `test/harness-transcript.test.ts`, `test/harness-resume.test.ts`, `test/harness-sdk.test.ts`, `test/harness-tui.test.ts`, `test/harness-model-catalog.test.ts`, `test/agent-accent.test.ts`, `test/style-literals.test.ts`.
  - New `test/gemini-harness.test.ts` covering transcript paging/boundaries, hook mapping, background process filtering (`--acp`, `-p`), `geminiResumeModeArgs` mode isolation, pricing tiers in `gemini-pricing.test.ts`, and flag-off dispatch refusal.
- Playwright E2E (`e2e/specs/gemini-flag-and-dispatch.spec.ts`):
  - Assert `gemini-integration` defaults off (Gemini absent from Dispatch and Settings > Harnesses).
  - Toggle `gemini-integration` on in Window A and assert Window B updates live without reload to show Gemini in Harnesses, Setup, and Dispatch.
  - Dispatch a terminal Gemini task against a fake `gemini` CLI script, verify discovery, hook state transitions, transcript rendering, and message delivery with zero model tokens spent.
- Run: `npm run typecheck && npm run lint && npm run konsistent && npm test && npm run build && npm run smoke && npm run test:e2e && node scripts/check-doc-links.mjs`.

## Merge and exit criteria

- All existing Claude, Codex, and Pi unit and E2E suites pass unchanged with previews off (the suite default).
- With `gemini-integration` on, terminal Gemini sessions can be dispatched, discovered, messaged, read via transcript SSE, and resumed via `gemini --resume`.
- Every one-fact-in-two-files harness contract test passes (`sdk: null` paired with `runtimes: ["terminal"]`).

## Downstream handoff

- **Phase 2** relies on `AGENT_TYPES` containing `"gemini"`, `GEMINI_INTEGRATION_FLAG_ID`, `locateExecutable("gemini")`, `geminiTranscript` (`locate` / `messages`), `GEMINI_MODES`, `HarnessesConfigSchema.sessionRuntime.gemini`, and Gemini capacity patterns in `src/server/llm/provider-failure.ts`. Phase 2 must flip `runtimes` to `["terminal", "sdk"]` and `HARNESSES.gemini.sdk` to `geminiSdk` in the same commit.
- **Phase 3** relies on `src/shared/gemini-pricing.ts` / `src/server/harness/gemini/pricing.ts` and `prepareGeminiLaunch` (`src/server/harness/gemini/launch.ts`).
- **Phase 4** relies on `GEMINI_INTEGRATION_FLAG_ID`, `locateExecutable("gemini")`, `MODEL_CATALOG.gemini`, `src/shared/gemini-pricing.ts`, and `src/server/llm/provider-failure.ts`, and may start immediately once Phase 1 merges.
- Later phases **must not** rename `"gemini"`, `"gemini-cli"`, or `"gemini-integration"`, and must not bypass `visibleAgentTypes` / `pickableAgentTypes` in UI components.

## Cross-phase audit record

- **Initial authoring audit against `plan.md` and `phased-plan.md`**:
  - Folded the source plan's standalone Phase 0 probe into Step 1 of this phase (terminal/transcript/hooks) so no fixture-only PR is created.
  - Added `src/shared/gemini-pricing.ts` and Gemini patterns in `src/server/llm/provider-failure.ts` to Step 4 (reconciled during Phase 4 audit) so Phase 2 (`geminiSdk` retries), Phase 3 (`geminiUsage`), and Phase 4 (`geminiRunner`) share pricing and error classification without colliding when Phase 4 runs concurrently after Phase 1.
  - Added explicit `HarnessesConfigSchema`, `ForemanConfigSchema.backlogDefaultModel`, `LEGACY_SESSION_RUNTIMES`, and module-load UI constant refactors discovered during repository inspection.
