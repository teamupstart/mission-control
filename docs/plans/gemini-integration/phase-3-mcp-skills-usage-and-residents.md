# Phase 3: Mission MCP, skills, usage ledger, and Residents

Part of [the phased plan](phased-plan.md) for [Gemini CLI and SDK integration](plan.md).

## Outcome

Gemini CLI sessions achieve full Mission Control ecosystem parity across both `terminal` and `sdk` runtimes:
- **Mission MCP tools**: Scout tasks (`submit_scout_artifacts`), managed plan tasks (`get_plan_context`, `save_plan`, `read_plan`, `request_plan_decisions`), operator questions (`request_input`), Ensemble workers (`submit_ensemble_result`), and workflow/session-control tools work seamlessly inside Gemini sessions, backed by a `gemini-mcp-trust` check in **Settings > Setup**.
- **Managed skills**: Mission Control installs and reconciles skills into `~/.gemini/skills` (`GEMINI_SKILLS_DIR` / `gemini-skills` when isolated).
- **Multi-repository dispatch & standing instructions**: Multi-repo tasks grant secondary worktree write access via `--include-directories` (terminal) and ACP workspace roots (`sdk`), and repository/resident standing instructions travel out-of-band where verified without clobbering checkout `GEMINI.md` files.
- **Usage & cost accounting**: Session token and API-equivalent dollar spend is recorded once per turn into `usage_ledger`, clearing `COST_UNSUPPORTED.gemini` to `null`.
- **Residents & Ensembles**: Resident profiles support pinned MCP server isolation (once verified by `scripts/probe-resident-mcp.ts`) and between-iteration compaction on Gemini, and mixed-harness Ensembles can run Claude Code, Codex, Pi, and Gemini side by side.

## Entry criteria and dependencies

- Direct phase prerequisites: **[Phase 2](phase-2-acp-sdk-driver.md)** merged (which transitively includes [Phase 1](phase-1-terminal-harness-and-flag.md)).
- Independent of [Phase 4](phase-4-offline-llm-runner.md) (may run and merge in either order).

## Scope

- Extending `scripts/probe-gemini-harness.ts` and `scripts/probe-resident-mcp.ts` to verify Gemini CLI's exact `gemini mcp add` flags, launch-scoped MCP behavior, Resident `GEMINI_CLI_HOME` isolation, `~/.gemini/skills` hot-discovery, `--include-directories` write boundaries, and system-instruction append behavior alongside project `GEMINI.md`.
- Populating `HARNESS_CAPABILITIES.gemini.mcp`, `missionTools`, `skills`, `multiRepoDispatch`, `standingInstructions`, `mcpSelection` (if isolation passes), and `residentCompaction`.
- Adding `"gemini-mcp-trust"` to `SETUP_DEPENDENCY_IDS` (`src/shared/setup-catalog.ts`) and `src/server/setup/mcp-trust.ts`.
- Implementing `src/server/harness/gemini/usage.ts` (`UsageSpec` consuming Phase 1's `src/server/harness/gemini/pricing.ts`) or `geminiSdk` `writer = 'driver'` reporting, clearing `COST_UNSUPPORTED.gemini = null`.
- Wiring Resident MCP snapshot launch (`src/server/harness/gemini/resident-home.ts`, modeled on `codex/resident-home.ts`) and compaction (`CompactionCompletion`) into `geminiSdk`.
- Updating operator documentation (`README.md`, `docs/configuration.md`, `docs/sessions.md`, and `docs/security.md#resident-mcp-secrets` if `allNativeSources` is enabled).

### Non-goals

- Offline background `LlmRunner` (`LLM_RUNNER_IDS`, `gemini -p`, `@google/genai`, and **Settings > Models** belong exclusively to Phase 4).
- Promoting `gemini-integration` from `preview` to `default-on` (per `docs/feature-flags.md`, stage promotion happens in its own follow-up PR after preview soak).

## Repository findings and inherited contracts

- From Phase 1: `src/shared/gemini-pricing.ts` and `src/server/harness/gemini/pricing.ts` already exist, so Phase 3 implements `usage.ts` without modifying shared pricing contracts that Phase 4 also imports.
- From Phase 2: `geminiSdk` drives `gemini --acp` and currently omits `turnId` and `models` on `SdkUsage`. Phase 3 must enforce Cross-Phase Contract 5 (single ledger writer):
  - If Gemini CLI writes per-request token counts to the shared `~/.gemini/` transcript on both `terminal` and `--acp` runs (the Codex and Pi pattern), `HARNESSES.gemini.usage = geminiUsage` (`writer = 'rollout'`) is the sole writer and `geminiSdk`'s `SdkUsage` keeps omitting `turnId`/`models`.
  - If `--acp` does not write request-level token records to the local transcript, `geminiSdk` emits `turnId` + `models` (`writer = 'driver'`) and `geminiUsage` covers terminal transcripts while `sdkOwnedNoteKey` (`src/server/db.ts`) prevents overlap.
- `src/main/integrations.ts` and `src/main/migration-integrations.ts` inspect `HARNESS_CAPABILITIES[agent].mcp`. Setting `mcp: { cli: "gemini", scope: "user", envFlag: "-e", serverName: "mission-control", migration: { kind: "jsonc", homeFile: ".gemini/settings.json", key: "mcpServers" } }` (adjusted only if Phase 3's CLI probe shows `--env` instead of `-e`) automatically enrolls Gemini into desktop MCP installation and app-move retargeting.
- `src/server/skills/` reconciles across every harness declaring non-null `HARNESS_CAPABILITIES[agent].skills` (`skillsDirs()`), while `skillsAgents()` filters separately on `reloadCommand !== null`. Because Gemini CLI dynamically mounts skills per prompt from `~/.gemini/skills`, `reloadCommand: null` is first-class and requires no TUI keystroke nudge unless the probe proves otherwise.
- Per `docs/agent-guides/change-contracts.md` ("Resident profiles", rule 6), `HARNESS_CAPABILITIES.gemini.mcpSelection` must stay `null` unless `scripts/probe-resident-mcp.ts` proves that a launch starts **only** Mission's server plus the pinned Resident MCP snapshot (excluding user/project `~/.gemini/settings.json` and `.gemini/settings.json` MCP servers), and any `allNativeSources` option must be documented in `docs/security.md#resident-mcp-secrets`.

## Implementation steps

1. **Probe MCP, skills, multi-repo, standing instructions, and Resident isolation (`scripts/probe-gemini-harness.ts`, `scripts/probe-resident-mcp.ts`)**:
   - Measure `gemini mcp add` exact syntax (`-s user`, `-e` vs `--env`) and JSON structure in `~/.gemini/settings.json`.
   - Measure launch-scoped Mission MCP injection on both `gemini --acp` (`session/new` `mcpServers`) and terminal `gemini` (isolated config overlay vs machine registration) to pin `missionTools: { mechanism: "mcp-client", scope: "launch" | "machine" }` honestly.
   - Verify `--include-directories <dir>` grants write access to secondary task worktrees on terminal launches and workspace roots on ACP `session/new`.
   - Verify whether `GEMINI_SYSTEM_MD` / ACP system prompt options append to or replace repository `GEMINI.md` files; only declare `standingInstructions.outOfBand` for runtimes that preserve `GEMINI.md`.
   - Extend `scripts/probe-resident-mcp.ts` with a Gemini arm testing per-run `GEMINI_CLI_HOME` + ACP `mcpServers` snapshot isolation and scoped secret launcher tickets.
2. **Mission MCP and Setup trust (`src/shared/harness-capabilities.ts`, `src/shared/setup-catalog.ts`, `src/server/setup/mcp-trust.ts`, `src/server/harness/gemini/launch.ts`, `src/server/harness/gemini/sdk.ts`)**:
   - Set `HARNESS_CAPABILITIES.gemini.mcp` and `missionTools`.
   - Append `"gemini-mcp-trust"` to `SETUP_DEPENDENCY_IDS` (gated by `GEMINI_INTEGRATION_FLAG_ID` in `availableSetupDependencyIds`) and implement its read-only `~/.gemini/settings.json` verification in `src/server/setup/mcp-trust.ts`.
   - Wire `opts.mcp` (`MissionMcpDescriptor`) into `geminiSdk` (`session/new`) and `prepareGeminiLaunch` (when launch-scoped), passing `Dispatcher`'s pre-spawn `MISSION_MCP_TOOLS` handshake gate.
3. **Skills, multi-repo dispatch, and standing instructions (`src/shared/harness-capabilities.ts`, `src/server/harness/gemini/launch.ts`, `src/server/harness/gemini/sdk.ts`)**:
   - Set `HARNESS_CAPABILITIES.gemini.skills` (`dirEnvVar: "GEMINI_SKILLS_DIR"`, `homeDir: [".gemini", "skills"]`, `isolatedDirName: "gemini-skills"`, plus measured `reloadCommand`, `invoke`, and `reference`).
   - Set `HARNESS_CAPABILITIES.gemini.multiRepoDispatch = { kind: "flags", launchArgs: (dirs) => dirs.flatMap((d) => ["--include-directories", d]), sdk: true }` and pass `opts.additionalDirs` into `geminiSdk`.
   - Set `HARNESS_CAPABILITIES.gemini.standingInstructions` to the verified out-of-band mechanism(s), wiring `opts.standingInstructions` in `launch.ts` / `sdk.ts`.
4. **Usage reader and ledger accounting (`src/server/harness/gemini/usage.ts`, `src/server/harness/index.ts`, `src/shared/cost.ts`)**:
   - Implement `geminiUsage: UsageSpec` (`read` cursor with device/inode `fileId` and `discardPartial` recovery matching `codex/usage.ts`, plus `estimate` delegating to `estimateGeminiApiUsage` from `gemini/pricing.ts`).
   - Ensure `input` excludes `cachedContentTokenCount` and `reasoningOutput` records `thoughtsTokenCount`.
   - Wire `HARNESSES.gemini.usage = geminiUsage` (and/or `geminiSdk` `driver` writer per the single-writer verification above) and change `COST_UNSUPPORTED.gemini` from its Phase 1 placeholder string to `null`.
5. **Resident MCP selection, compaction, and Ensembles (`src/shared/harness-capabilities.ts`, `src/server/harness/gemini/resident-home.ts`, `src/server/harness/gemini/sdk.ts`)**:
   - If the Step 1 Resident probe passes, add `gemini-home-overlay` (or `strict-mcp-config` equivalent) to `McpSelectionSpec` and implement `prepareResidentGeminiHome` (`forStart()` single-use launcher ticket consumption, zero raw secrets in argv or `app_config`). Update `docs/security.md#resident-mcp-secrets` if `allNativeSources` is offered.
   - Configure `residentCompaction` (`betweenIterations` via `/compress` or ACP compaction method if verified, `nativeBackstop` if supported) using `CompactionCompletion`.
6. **Documentation (`README.md`, `docs/configuration.md`, `docs/sessions.md`, `docs/feature-flags.md`)**:
   - Document `MISSION_GEMINI_BIN`, `GEMINI_SKILLS_DIR`, Gemini CLI setup, MCP registration, multi-repo behavior, and Resident support.

## Data, API, migration, and compatibility details

- **Append-only tuple extension**: `"gemini-mcp-trust"` is appended at the end of `SETUP_DEPENDENCY_IDS`. If `McpSelectionSpec["mechanism"]` gains `"gemini-home-overlay"`, it is pure TypeScript union widening (`ResidentMcpSection` stores only `nativeSources` and server refs, never the mechanism name).
- **Secret isolation**: Resident MCP secrets continue to live solely in `resident_run_mcp_secrets` (already listed in `WRITE_ONLY_SECRET_TABLES` in `src/server/database-backups/publication.ts`) and reach Gemini only via single-use scoped launcher tickets (`forStart()`).
- **No double-billing**: `test/gemini-usage.test.ts` pins that one ACP turn and one terminal turn each produce at most one `usage_ledger` entry per model.

## Tests and verification

- Unit and integration tests:
  - `test/skills-multi-harness.test.ts` (reconciling `~/.gemini/skills` and isolated `gemini-skills` symlinks without touching real `~/.gemini` when `MISSION_HOME` is isolated).
  - `test/ensemble-mixed-harness.test.ts` (4-way mixed Ensemble compilation and execution including `"gemini"`).
  - `test/gemini-usage.test.ts` (cursor resumption across partial lines, file rotation via `fileId`, cached-token subtraction, `> 200k` long-context pricing, unpriced model returning `null`, and single-writer non-duplication).
  - `test/resident-mcp.test.ts` and `test/setup-mcp-trust.test.ts` for Gemini MCP snapshot rendering, ticket redemption, and Setup trust reporting.
- Playwright E2E (`e2e/specs/gemini-mcp-and-multi-repo.spec.ts`):
  - Dispatch a Gemini `scout` or `plan` task that requires `MISSION_MCP_TOOLS` (`request_input` / `submit_scout_artifacts`) and a secondary attached repository, answer the structured MCP question in the Attention Inbox, verify secondary checkout write access, and confirm session spend renders on the card.
- Run: `npm run typecheck && npm run lint && npm run konsistent && npm test && npm run build && npm run smoke && npm run test:e2e && node scripts/check-doc-links.mjs`.

## Merge and exit criteria

- Gemini tasks declaring required Mission MCP tools (`scout`, `plan`, `ensemble` member) pass the pre-spawn MCP handshake gate and complete end-to-end on both `terminal` and `sdk` runtimes (or on `sdk` + machine-installed `terminal` if terminal MCP scope is `"machine"`).
- `COST_UNSUPPORTED.gemini` is `null` and session + fleet spend totals include Gemini sessions accurately.
- All Resident secret-isolation and skill-reconciliation contract tests pass.

## Downstream handoff

- Completes the interactive Gemini harness track (Phases 1-3).
- Preserves `src/shared/gemini-pricing.ts` signatures unchanged so Phase 4 (whether merged before or after Phase 3) requires zero pricing edits.

## Cross-phase audit record

- **Audit against `plan.md`, `phased-plan.md`, `phase-1-terminal-harness-and-flag.md`, and `phase-2-acp-sdk-driver.md`**:
  - Reconciled `COST_UNSUPPORTED.gemini`: Phase 1 sets an explicit non-null unsupported string while `usage` is `null`; Phase 3 implements `usage.ts` and flips `COST_UNSUPPORTED.gemini` to `null`.
  - Confirmed `SETUP_DEPENDENCY_IDS` order: Phase 1 appends `"gemini-cli"`; Phase 3 appends `"gemini-mcp-trust"` after it (never reordering).
  - Confirmed zero overlap with Phase 4's `src/shared/llm.ts` and `src/server/llm/*` files.
