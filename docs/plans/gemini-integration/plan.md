# Gemini CLI and SDK integration

## Outcome

Mission Control can launch, supervise, resume, automate, and account for Google Gemini sessions alongside Claude Code, Codex, and Pi, and can run its own offline model workloads on Gemini models.

The integration spans both model axes in Mission Control:

1. **Interactive coding sessions (`AGENT_TYPES` + `HARNESSES` + `SdkSpec`)**: Operators can dispatch and supervise Gemini CLI (`gemini`) sessions in both the `terminal` runtime and the embedded `sdk` runtime (`gemini --acp` over the Agent Client Protocol), stream transcripts, answer tool-permission and operator-input prompts in the attention inbox, hand a session from SDK to terminal with `gemini --resume`, attach Mission MCP tools and skills, and track token/cost usage.
2. **Offline background calls (`LLM_RUNNER_IDS` + `LLM_RUNNERS`)**: Operators can select Gemini globally or per job for Foreman (triage, review, queue verify, backlog planning, ship recovery), Workflow Personas, context compaction, Goal refinement, task titling, Away digests, Ensemble judges, and (once sandboxed `denyPaths` enforcement is verified) GitHub Inspector reviews.

Authentication remains entirely owned by Gemini CLI and standard Google credentials (`gemini` Google OAuth login, `GEMINI_API_KEY`, or Vertex AI environment configuration). Mission Control never prompts for, stores, logs, or backs up Google API keys or OAuth tokens.

## Decisions

| Decision | Contract |
| --- | --- |
| Harness identity | Append `"gemini"` to `AGENT_TYPES` in `src/shared/types.ts` and `"gemini"` to `LLM_RUNNER_IDS` in `src/shared/llm.ts`. Both tuples are append-only persisted vocabularies and are never reordered or renamed. |
| Feature flag rollout | Ship behind a `preview` feature flag `gemini-integration` (`GEMINI_INTEGRATION_FLAG_ID`) in `src/shared/feature-flag-registry.ts` following [Feature flags](../../feature-flags.md). Persisted schemas and registries recognize `"gemini"` unconditionally so historical rows and downgrades remain readable, while dashboard pickers, Setup diagnostics, new dispatches, Resident profile creation, and new `LlmRunner` executions check the live flag. Turning the flag off blocks new Gemini launches without deleting or stranding active or historical sessions. |
| Interactive SDK transport | Drive embedded Gemini sessions through `gemini --acp` (JSON-RPC 2.0 over `stdio`) using `@agentclientprotocol/sdk` behind `src/server/harness/gemini/sdk-deps.ts`. Do not import private `@google/gemini-cli-core` internals into the daemon process and do not build a Mission-owned coding-agent tool loop on raw `@google/genai`. |
| Subprocess ownership | Resolve the `gemini` binary exclusively through `ExecutableLocator` (`EXECUTABLE_IDS` += `"gemini"`, override `MISSION_GEMINI_BIN`). Embedded ACP runs as a daemon-owned child process (`sdkDriverStoppable: true`), enabling process-group pause/freeze (`src/server/pause/freezer.ts`) and clean teardown. |
| Terminal and resume parity | Every `AgentType` must support `"terminal"` (`test/harness-sdk.test.ts`). Terminal and ACP share Gemini CLI's local session store under `~/.gemini/`, allowing `SessionTransferCoordinator` to hand an embedded session to a terminal via `gemini --resume <sessionId>` with its permission posture re-asserted. |
| Offline `LlmRunner` transports | Mirror `CLAUDE_TRANSPORTS` and `CODEX_TRANSPORTS` with `GEMINI_TRANSPORTS = ["headless", "sdk"]` (`MISSION_GEMINI_TRANSPORT`). Default to `"headless"` (`gemini -p --output-format json` over stdin, zero extra auth setup beyond `gemini` CLI login). Offer `"sdk"` via `@google/genai` for low-overhead, schema-validated (`responseJsonSchema`) text and multimodal (`LlmImageInput`) calls when `GEMINI_API_KEY` or Vertex AI credentials are configured. |
| Inspector tool sandbox | Declare `sandbox: null` on `geminiRunner` until Gemini CLI's policy engine (`policyEngineConfig` + read-only tool allowlist + provider-enforced `denyPaths`) passes `test/llm-runner-contract.test.ts`. Never approximate `denyPaths` via prompt prose. |
| Capability measurement | Run a real installation probe (`scripts/probe-gemini-harness.ts`) against a pinned `@google/gemini-cli` version before setting any optional slot in `HARNESS_CAPABILITIES.gemini` non-null. Unverified capabilities start as `null` per [Change contracts](../../agent-guides/change-contracts.md#harness-changes). |

## Why ACP (`gemini --acp`) + `@google/genai` is the right SDK boundary

Google's ecosystem exposes three programmatic surfaces with distinct responsibilities:

| Surface | Level | Fit for Interactive `SdkSpec` | Fit for Offline `LlmRunner` |
| --- | --- | --- | --- |
| `gemini --acp` + `@agentclientprotocol/sdk` | Agent Client Protocol (JSON-RPC 2.0 over stdio to `gemini` CLI) | **Primary choice.** Directly analogous to Codex `app-server`: supports `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, streaming `session/update` frames, MCP server injection, and `session/request_permission` callbacks with correlation IDs. Shares `~/.gemini/` auth and session storage with terminal `gemini`. | Overkill for stateless one-shot prompts. |
| `@google/gemini-cli-core` | Internal TypeScript implementation of Gemini CLI | **Rejected.** Couples the daemon to internal classes that are not version-stabilized as a public embedding contract, runs in-process (`sdkDriverStoppable: false`), and risks auth/config drift from the user's installed `gemini` CLI. | Unnecessary dependency coupling. |
| `gemini -p --output-format json` | One-shot headless CLI | Cannot answer interactive permission prompts mid-turn or hold an interruptible multi-turn handle without context hazards. | **Primary default (`headless`).** Reuses the operator's existing `gemini` OAuth/API login with fresh context per spawn. |
| `@google/genai` | Official Google Gen AI inference SDK (Gemini Developer API + Vertex AI) | Has no built-in coding tools, shell sandbox, `.gemini` skills, MCP client, or transcript persistence. Using it here would force Mission Control to author its own coding agent. | **Secondary opt-in transport (`sdk`).** Provides native `responseJsonSchema` (`guaranteesInputShape: true`), native inline image blocks, and `AbortSignal` cancellation with no subprocess spawn. |

This pairing follows Mission Control's exact precedent:
- Claude uses `@anthropic-ai/claude-agent-sdk` (stdio stream-json subprocess) for `SdkSpec` and `claude -p` / one-shot SDK for `LlmRunner`.
- Codex uses `codex app-server` (stdio JSON-RPC subprocess) for `SdkSpec` and `codex exec --json` / `@openai/codex-sdk` for `LlmRunner`.
- Gemini uses `gemini --acp` (stdio JSON-RPC subprocess) for `SdkSpec` and `gemini -p --output-format json` / `@google/genai` for `LlmRunner`.

## Architecture

### Interactive coding sessions (Terminal and ACP SDK)

```mermaid
flowchart LR
  Operator[Operator] -->|gemini login or env auth| GeminiAuth["~/.gemini auth & settings"]
  Picker[Mission Control Dispatch / Residents] -->|model + runtime| Dispatch[Shared Dispatcher]
  Dispatch -->|terminal| Term["gemini CLI in pane + hooks"]
  Dispatch -->|sdk| Supervisor[SdkSupervisor]
  Supervisor --> Adapter["geminiSdk adapter (SdkSpec)"]
  Adapter -->|JSON-RPC stdio| ACP["gemini --acp child process"]
  ACP --> GeminiAuth
  Term --> GeminiAuth
  ACP -->|session/update + request_permission| Adapter
  ACP -->|writes chat log| Store["~/.gemini session transcript"]
  Term -->|writes chat log| Store
  Store --> Reader[geminiTranscript & geminiUsage]
  Adapter -->|SdkEvent + SessionRequest| Supervisor
  Supervisor --> Registry[Registry & SSE]
  Registry --> UI[Board / Console / Attention Inbox / Foreman]
```

### Offline background model calls (`LlmRunner`)

```mermaid
flowchart LR
  Jobs["Foreman / Personas / Goal / Titler / Digest"] --> RunJob["runJob / runJobStructured"]
  RunJob --> Runner["geminiRunner (LlmRunner)"]
  Runner -->|headless default| CLI["gemini -p --output-format json"]
  Runner -->|sdk opt-in| GenAI["@google/genai GoogleGenAI"]
  CLI --> Spend[reportLlmSpend -> usage_ledger]
  GenAI --> Spend
```

## Registry and contract mapping

### 1. Compiler-enforced `AgentType` records

Appending `"gemini"` to `AGENT_TYPES` in `src/shared/types.ts` intentionally triggers exhaustive TypeScript errors in the six records guarded by `test/session-compiler-agent.test.ts`:

1. `AGENT_IDENTITY.gemini` (`src/shared/agent.ts`): `{ label: "Gemini CLI", speaker: "gemini", accent: "#06b6d4" }` (distinct cyan-teal accent contrasting with Claude `#d97757`, Codex `#10a37f`, Pi `#4d7cfe`, and Foreman purple; no agent names in `styles.css` per `test/agent-accent.test.ts`).
2. `MODEL_CATALOG.gemini` (`src/shared/model.ts`): Shipped synchronous fallback rows (`gemini-2.5-pro`, `gemini-2.5-flash`, `gemini-2.5-flash-lite`, plus current Gemini 3 preview/stable IDs verified during Phase 0) and a `gemini-*` family formatter in `modelLabel()`.
3. `COST_UNSUPPORTED.gemini` (`src/shared/cost.ts`): `null` once `geminiUsage` + `geminiSdk` report token/cost telemetry (or an honest explanatory sentence during Phase 1 before Phase 3 lands, paired with tests).
4. `GOAL_UNSUPPORTED.gemini` (`src/shared/goal.ts`): `null`, paired with non-null `geminiTranscript.messages` (`test/harness-transcript.test.ts`).
5. `HARNESS_CAPABILITIES.gemini` (`src/shared/harness-capabilities.ts`): Pure browser-safe capabilities.
6. `HARNESSES.gemini` (`src/server/harness/index.ts`): Server-side transcript, usage, hooks, detect, bin, live model discovery, TUI, control, SDK, and resume specs.

### 2. Permission modes and launch/resume safety

Gemini CLI supports `--approval-mode <default|auto_edit|plan|yolo>`. Rather than overloading Claude-only tokens onto Gemini argv without guards:

- Map Gemini's modes cleanly onto `PermissionMode` (`"default"`, `"acceptEdits"`, `"plan"`, `"bypassPermissions"` or dedicated Gemini tokens if semantics diverge during Phase 0 probing), bridging CLI spelling inside `HARNESS_CAPABILITIES.gemini.permissionModes.launchArgs` exactly as Claude bridges `"default"` to `"manual"`.
- Guard `geminiResumeModeArgs(permissionMode)` with an explicit `GEMINI_MODES` allowlist (matching `CLAUDE_MODES` in `src/server/harness/index.ts` and `codexPosture`), so a foreign mode never produces an invalid `gemini --resume` flag.
- Set `onDispatch: "auto_edit"` or `"yolo"` based on measured parity with Mission Control's "auto mode on dispatch" contract.

### 3. Structured requests and Attention Inbox routing

Per `AGENTS.md`, all session-initiated requests for operator input or approval route to the attention inbox and keep decision controls out of the conversation window:

- **Tool/command/file approvals**: In ACP mode, `session/request_permission` arrives with a JSON-RPC request ID, tool call metadata (title, kind, locations/diffs, command), and `options` (`allow_once`, `allow_always`, `reject_once`, `reject_always`). `geminiSdk` projects these into Mission Control's standard three-row `SessionRequest` (`"Yes"`, `"Yes, and don't ask again"`, `"No"`), correlates answers by request ID, and cancels pending promises cleanly on `interrupt()`, `stop()`, or replacement.
- **Operator questions and plan decisions**: Mission MCP tools (`request_input`, `request_plan_decisions`) provide structured multi-question and multi-select inbox cards identically across Claude, Codex, and Gemini, reinforced by `sdkAskChannel` standing instructions at launch.
- **Foreman eligibility**: Because `geminiSdk` surfaces correlated `SessionRequest` items and emits deterministic `state` and `turn_done` transitions, `geminiSdk.answersRequests` is `true`, enabling Foreman Work Queue automation on embedded Gemini sessions (`foremanAutomationAuthorized`). Terminal Gemini sessions require observed hooks (`session.hooksSeen` or machine-scoped hooks) before queue automation is authorized.

### 4. Usage and spend accounting (`usage_ledger`)

- Enforce the single-writer rule per session mode (`docs/agent-guides/change-contracts.md#persisted-identifiers`):
  - If Gemini's local session transcript records per-request token counts for both terminal and ACP runs (Codex/Pi pattern), `HARNESSES.gemini.usage` (`writer = 'rollout'`) is the single ledger writer and `geminiSdk` reports `SdkUsage` for live session context/chip state without `turnId`/`models` so turns are never double-billed.
  - If ACP reports authoritative per-turn usage not written to the local file (Claude pattern), `geminiSdk` writes with `writer = 'driver'` and any passive ingest yields via `sdkOwnedNoteKey`. Phase 0 pins which invariant Gemini CLI follows.
- Normalize Gemini token fields (`promptTokenCount`, `candidatesTokenCount`, `thoughtsTokenCount`, `cachedContentTokenCount`) to `usage_ledger`'s non-overlapping convention (`input` excludes cached tokens; `reasoningOutput` holds `thoughtsTokenCount`).
- Author a versioned Gemini API-equivalent pricing table in `src/server/harness/gemini/pricing.ts` (`input`, `cacheRead`, `output` inclusive of thinking tokens per Google's billing rules), returning `null` for unknown models rather than guessing `$0`.

## Phased implementation plan

See [`phased-plan.md`](phased-plan.md) for the merge-aware four-phase breakdown ([Phase 1](phase-1-terminal-harness-and-flag.md), [Phase 2](phase-2-acp-sdk-driver.md), [Phase 3](phase-3-mcp-skills-usage-and-residents.md), and [Phase 4](phase-4-offline-llm-runner.md)), where the empirical CLI/ACP probe steps below are folded directly into Phases 1 and 2 so every PR lands working vertical-slice behavior.

### Empirical CLI and ACP probe scope (executed inside Phases 1-3)

Before locking capability declarations, build and run a deterministic developer probe script (`scripts/probe-gemini-harness.ts`, modeled on `scripts/probe-resident-mcp.ts`) against an installed `@google/gemini-cli` release to record exact wire evidence for:

1. **Transcript format and path resolution**: Verify `~/.gemini/tmp/<project_hash>/chats/` file naming, whether modern Gemini CLI writes JSON or JSONL, how `session_id` and `transcript_path` map to `TranscriptSession`, and whether ACP (`gemini --acp`) writes the identical session file that `gemini --resume <id>` reopens.
2. **ACP protocol handshake and events**: Capture real JSON-RPC frames for `initialize`, `session/new` (including `mcpServers` and workspace directories), `session/load`, `session/prompt` (text and image blocks), `session/update` (message deltas, thought deltas, tool call status, token usage), `session/cancel`, and `session/request_permission`.
3. **Hooks and TUI grammar**: Measure `.gemini/settings.json` / `~/.gemini/settings.json` hook payloads (`SessionStart`, `BeforeAgent`, `BeforeTool`, `AfterTool`, `AfterAgent`, `Notification`, `SessionEnd`), terminal prompt glyph, paste collapse behavior (`ControlSpec`), `/clear`, and `/skills` reload behavior.
4. **Headless CLI flags**: Confirm `gemini -p --output-format json` envelope fields, exit codes on capacity/auth failures, and policy-engine `denyPaths` behavior.

**Exit gate**: Recorded fixture transcripts and ACP frames committed under `test/fixtures/gemini/` so all subsequent phases test against real wire shapes without requiring `gemini` installed in CI.

### Phase 1: Preview flag, executable locator, terminal harness, hooks, transcripts, and model catalog

Deliver Gemini as a discoverable, dispatchable terminal harness behind the `gemini-integration` preview flag, satisfying every compile-time harness contract.

- **Feature flag**: Add `gemini-integration` (`preview`) to `src/shared/feature-flag-registry.ts`. Gate UI harness pickers, Setup's `gemini-cli` row, and `POST /api/dispatch` / task-creation validation when `"gemini"` is requested while the flag is off.
- **Executable locator & Setup**:
  - Append `"gemini"` to `EXECUTABLE_IDS` (`src/shared/executables.ts`) and add `EXECUTABLE_SPECS.gemini` (`src/server/executables/catalog.ts`, override `GEMINI_BIN`).
  - Append `"gemini-cli"` to `SETUP_DEPENDENCY_IDS` (`src/shared/setup-catalog.ts`) with detection and installation guidance in `src/server/setup/`.
- **Core harness adapter (`src/server/harness/gemini/`)**:
  - `bin.ts`, `detect.ts` (`commands: ["gemini"]`, `argvSignatures: ["@google/gemini-cli"]`, background exclusions for `--acp`, `-p`, `--prompt`, `mcp`), and `control.ts` (measured `settleMs` and `pastePlaceholder`).
  - `transcript.ts`: `locate`, `locateByConversation`, `passiveRead`, and `messages` (`window`, `since`, `size`, `initial`, `before`, `after`, `appended`, `narration`) over captured Phase 0 fixtures.
  - `hooks.ts` + hook bridge (`hooks/`): Map Gemini CLI lifecycle hooks to `HookReading` and `WorkCycleSignal` (`work_started`, `turn_completed`), plus `promptText` / `submittedPromptText`.
  - `model-catalog.ts` + `MODEL_CATALOG.gemini`: Shipped fallback tiers, `modelLabel()` formatting for `gemini-*` IDs, and live model discovery (`discoversModels` + `modelProviderSignIn` guidance).
  - `resume`: `gemini --resume <agentSessionId>` plus `geminiResumeModeArgs`.
  - `sdk: null` and `runtimes: ["terminal"]` in Phase 1 so `test/harness-sdk.test.ts` stays green while Phase 2 is built.
- **Tests**: Extend `test/session-compiler-agent.test.ts`, `test/executable-contracts.test.ts`, `test/harness-transcript.test.ts`, `test/harness-hooks.test.ts`, `test/harness-model-catalog.test.ts`, `test/feature-flags.test.ts`, and add `e2e/specs/gemini-flag-and-dispatch.spec.ts` using a fake `gemini` binary fixture.

**Dependencies**: Phase 0.

### Phase 2: Embedded ACP SDK driver (`geminiSdk`), structured approvals, Work Queue, and terminal handoff

Add `@agentclientprotocol/sdk` (or a zero-dependency typed JSON-RPC stdio client generated/validated against the ACP schema, matching `src/server/harness/codex/app-server/`) to power embedded `"sdk"` Gemini sessions.

- **Dependency seam (`src/server/harness/gemini/sdk-deps.ts` & `sdk-types.ts`)**: Isolate subprocess spawning (`locateExecutable("gemini")` with `["--acp", ...]`) behind `GeminiSdkDeps` and `MISSION_GEMINI_SDK_MODULE` / fake ACP stdio transport for E2E tests.
- **Adapter (`src/server/harness/gemini/sdk.ts`)**:
  - Implement `SdkSpec.launch(opts)` returning `SdkSessionHandle`.
  - New session (`session/new`) vs resume (`session/load` on persisted `agentSessionId`), binding `transcriptPath` and child `pid` (`sdkDriverStoppable: true`).
  - Prompt & multimodal turns (`session/prompt` with text and base64/resource image blocks), mid-turn interrupt (`session/cancel`), context reset, live model/mode updates where ACP supports `session/set_mode` / `session/set_model`, and capacity-retry classification (`isProviderCapacityMessage` for Gemini 429 / `RESOURCE_EXHAUSTED` / 503 errors).
  - Map `session/request_permission` server-to-client calls into `SessionRequest` (`answersRequests: true`) and wire answer resolution, dismissal, and shutdown cleanup so no ACP request promise ever leaks.
  - Subagent / tool narration projection onto `SdkEvent` and `SubagentEmitter` if Gemini CLI emits subagent tool frames.
- **Runtime promotion**: Update `HARNESS_CAPABILITIES.gemini.runtimes` to `["terminal", "sdk"]`, wire `HARNESSES.gemini.sdk = geminiSdk`, verify `SessionTransferCoordinator` ("Continue in terminal"), and enable `workQueue` on both runtimes.
- **Tests**: `test/gemini-sdk.test.ts` (scripted ACP JSON-RPC frames covering launch, streaming, permission allow/always/deny, capacity retry, daemon restart restore, interrupt, and error redaction), `test/harness-sdk.test.ts`, and `e2e/specs/gemini-sdk-session.spec.ts` (dispatch embedded Gemini session, stream reply, answer permission prompt in inbox, interrupt, and transfer to terminal).

**Dependencies**: Phase 1.

### Phase 3: Mission MCP, skills, multi-repo dispatch, usage ledger, and Resident profiles

Bring Gemini sessions to full ecosystem parity across Mission Control's orchestration features.

- **MCP integration**:
  - `HARNESS_CAPABILITIES.gemini.mcp`: `gemini mcp add -s user mission-control ...` with `migration` reader for `~/.gemini/settings.json` (`mcpServers`), plus `gemini-mcp-trust` in Setup.
  - Launch-scoped Mission MCP registration (`missionTools: { mechanism: "mcp-client", scope: "launch" }`): pass Mission's stdio MCP descriptor in `session/new` for ACP sessions and via launch-scoped settings/config for terminal dispatches, gated by the existing `MISSION_MCP_TOOLS` handshake check.
- **Skills installation**:
  - `HARNESS_CAPABILITIES.gemini.skills`: `dirEnvVar: "GEMINI_SKILLS_DIR"`, `homeDir: [".gemini", "skills"]`, `isolatedDirName: "gemini-skills"`, plus measured `invoke` / `reference` / `reloadCommand` behavior.
- **Multi-repository tasks & standing instructions**:
  - `multiRepoDispatch`: `{ kind: "flags", launchArgs: (dirs) => dirs.flatMap((d) => ["--include-directories", d]), sdk: true }` (passing additional workspace directories to ACP `session/new` as well).
  - `standingInstructions`: Out-of-band system-instruction channel (`GEMINI_SYSTEM_MD` or ACP system prompt append, verified in Phase 0 so repository `GEMINI.md` files are preserved, not overwritten; otherwise empty `outOfBand` record falling back cleanly to `prompt-prefix`).
- **Usage & cost ledger (`src/server/harness/gemini/usage.ts` & `pricing.ts`)**:
  - Incremental cursor-based reader and API-equivalent pricing snapshot; set `COST_UNSUPPORTED.gemini = null`.
- **Residents & Ensembles**:
  - Verify Resident profile creation, `mcpSelection` isolation (probe `GEMINI_CLI_HOME` overlay in `scripts/probe-resident-mcp.ts` before enabling `HARNESS_CAPABILITIES.gemini.mcpSelection`), `residentCompaction`, and mixed-harness Ensembles (`Claude + Codex + Gemini` best-of-N and panel strategies).
- **Tests**: `test/skills-multi-harness.test.ts`, `test/ensemble-mixed-harness.test.ts`, `test/gemini-usage.test.ts`, `test/resident-mcp.test.ts`, and E2E coverage for MCP-backed plan/question tools in a Gemini session.

**Dependencies**: Phase 2.

### Phase 4: Offline background LLM runner (`LLM_RUNNER_IDS` += `"gemini"`)

Enable Mission Control's internal model jobs to run on Gemini.

- **Shared LLM contracts (`src/shared/llm.ts`, `src/shared/model.ts`)**:
  - Append `"gemini"` to `LLM_RUNNER_IDS`.
  - Add `GEMINI_TRANSPORTS = ["headless", "sdk"]`, `DEFAULT_GEMINI_TRANSPORT = "headless"`, and `MISSION_GEMINI_TRANSPORT`.
  - Extend `providerModelDefault` (`deep` -> `gemini-2.5-pro`, `balanced` -> `gemini-2.5-flash`, `cheap` -> `gemini-2.5-flash-lite`) and `guardProviderModel` so switching providers never hands a `claude-*` or `gpt-*` model ID to Gemini or vice versa.
- **Runner implementation (`src/server/llm/gemini.ts` & `src/server/llm/gemini-sdk.ts`)**:
  - **`headless` transport**: Spawn `locateExecutable("gemini")` with `-p "" --output-format json --model <id>`, writing the prompt to stdin, stripping pane identity (`headlessEnv()` + `MISSION_HEADLESS=1`), enforcing fresh stateless context (never `--resume`), tracking child process groups in `live` for `killLiveRuns()`, classifying `ProviderFailure` (token limit, quota/capacity, auth), and reporting `LlmSpendReport` when `opts.role` is set.
  - **`sdk` transport (`@google/genai`)**: Optional direct client supporting `responseJsonSchema` (`structuredOutput: { guaranteesInputShape: true }`), validated `LlmImageInput` inline parts (`validateLlmImages`), `thinkingConfig` mapped from `opts.effort` / `opts.thinking === "off"`, `systemInstruction` from `opts.systemPrompt`, and `AbortSignal` cancellation.
  - **Litter sweep (`litter`)**: If `gemini -p` writes chat files under `~/.gemini/tmp/`, either pass Gemini CLI's ephemeral/no-session flag if verified in Phase 0 or declare `LlmLitterSpec` so `goal/prune.ts` sweeps headless artifacts safely.
  - **Inspector tool sandbox (`sandbox`)**: Keep `sandbox: null` initially so `grantRefusal` fails closed if an operator selects Gemini for GitHub Inspector before provider-enforced `denyPaths` is proven; unlock `{ tools: ["ReadFile", "FindFiles", "SearchText"], enforcesDenyPaths: true }` (mapped from Mission's neutral grant vocabulary) only if Phase 0/4 proves Gemini CLI's policy engine strictly blocks `denyPaths` globs under `test/llm-runner-contract.test.ts`.
- **Dashboard Settings > Models**: Surface Gemini in the app-wide and per-job provider pickers and transport selector when `gemini-integration` is enabled; preserve and report fallback if the flag is later turned off.
- **Tests**: Extend `test/llm-runner-contract.test.ts` (fresh context, headless env isolation, orphan group kill, error non-leakage, image validation, spend reporting, grant refusal/enforcement), `test/llm-config.test.ts`, `test/llm-jobs.test.ts`, `test/llm-panel.test.ts`, and `e2e/specs/settings-models-gemini.spec.ts`.

**Dependencies**: Phase 1 (can proceed in parallel with Phase 3 once `EXECUTABLE_SPECS.gemini` and `pricing.ts` exist).

## Affected modules

| Area | Files |
| --- | --- |
| Shared contracts & flags | `src/shared/types.ts`, `src/shared/agent.ts`, `src/shared/feature-flag-registry.ts`, `src/shared/harness-capabilities.ts`, `src/shared/model.ts`, `src/shared/cost.ts`, `src/shared/goal.ts`, `src/shared/executables.ts`, `src/shared/setup-catalog.ts`, `src/shared/llm.ts` |
| Executables & Setup | `src/server/executables/catalog.ts`, `src/server/setup/service.ts`, `src/server/setup/mcp-trust.ts`, `hooks/` |
| Gemini harness & ACP SDK | `src/server/harness/index.ts`, `src/server/harness/resume-tools.ts`, `src/server/harness/gemini/{bin,detect,control,launch,transcript,hooks,tui,model-catalog,usage,pricing,sdk,sdk-deps,sdk-types}.ts` |
| Offline LLM runner | `src/server/llm/index.ts`, `src/server/llm/config.ts`, `src/server/llm/gemini.ts`, `src/server/llm/gemini-sdk.ts`, `src/server/llm/provider-failure.ts` |
| Web UI | Harnesses panel, Models panel, Dispatch & Resident pickers, Setup panel (reading shared registries + `useFeatureFlag(GEMINI_INTEGRATION_FLAG_ID)`) |
| Documentation | `README.md`, `docs/feature-flags.md`, `docs/configuration.md`, `docs/sessions.md`, `docs/models.md` |

## Verification strategy

All automated unit, integration, and Playwright E2E tests must run offline against deterministic fixtures and fake `gemini` / ACP / `@google/genai` seams, spending **zero model tokens** and never reading `~/.gemini` from the host machine (`test/setup-state.mjs` isolation).

1. **Compiler & contract gates**: `npm run typecheck`, `npm run lint`, `npm run konsistent`, `test/session-compiler-agent.test.ts`, `test/executable-contracts.test.ts`, `test/request-collection-bounds.test.ts`, and `test/style-literals.test.ts`.
2. **Harness & SDK unit suites**: Transcript paging/boundary invariants (`test/harness-transcript.test.ts`), hook work-cycle transitions (`test/harness-hooks.test.ts`), runtime/SDK agreement (`test/harness-sdk.test.ts`), resume argv safety (`test/harness-resume.test.ts`), ACP request/approval lifecycle and daemon-restart recovery (`test/gemini-sdk.test.ts`), and usage/pricing accuracy (`test/gemini-usage.test.ts`).
3. **LLM runner contract suite**: Full parity in `test/llm-runner-contract.test.ts` across both `headless` and `sdk` transports.
4. **Build, bundle smoke, and Playwright E2E**: `npm run build`, `npm run smoke`, and `npm run test:e2e` covering live feature-flag toggling across two windows, terminal and ACP SDK session dispatch, inbox approval resolution, terminal resume handoff, and Settings > Models provider selection.
5. **Documentation link gate**: `node scripts/check-doc-links.mjs`.

## Delivery shape

Estimated non-test production change across all phases: **2,200 to 3,100 lines** (split into four independently reviewable, mergeable PRs after the Phase 0 probe):

- **Phase 0**: ~250 lines (probe script + recorded wire fixtures).
- **Phase 1**: ~700 to 950 lines (flag, locator, terminal harness, transcript reader, hooks, model catalog).
- **Phase 2**: ~650 to 900 lines (ACP client/deps seam, `geminiSdk` handle, structured approvals, transfer handoff).
- **Phase 3**: ~350 to 500 lines (MCP registration, skills, multi-repo flags, usage reader, pricing, Resident probes).
- **Phase 4**: ~450 to 650 lines (`geminiRunner` headless + `@google/genai` transports, structured output, multimodal input, Models panel wiring).

## Non-goals

- Storing, refreshing, or proxying Google OAuth credentials, `GEMINI_API_KEY` secrets, or Service Account JSON keys inside Mission Control's database or settings backups.
- Building a custom file-editing or bash-execution agent loop directly on `@google/genai` in place of Gemini CLI.
- Integrating Google Antigravity (`agy` / `ConversationService`) in this plan (if desired later, `agy` would enter as its own measured harness evaluation rather than conflating two distinct CLIs under `"gemini"`).
- Enabling GitHub Inspector read-only tool grants on Gemini before provider-enforced `denyPaths` passes the strict `llm-runner-contract` test suite.
- Removing or altering existing Claude, Codex, or Pi behavior.
