# Phase 2: Embedded ACP SDK driver and inbox approvals

Part of [the phased plan](phased-plan.md) for [Gemini CLI and SDK integration](plan.md).

## Outcome

Operators can run dispatched Gemini sessions on the embedded `sdk` runtime (`gemini --acp` over the Agent Client Protocol) with no terminal pane required. Embedded Gemini sessions stream assistant messages, reasoning thoughts, and tool activity into the conversation view, route tool/command/file permission prompts (`session/request_permission`) to the Attention Inbox and Foreman as correlated `SessionRequest` cards, support mid-turn cancellation (`session/cancel`), automatically retry transient provider capacity errors, survive daemon restarts (`session/load`), run Foreman Work Queue batches on both runtimes, and transfer cleanly to an interactive terminal via `gemini --resume <sessionId>`.

## Entry criteria and dependencies

- Direct phase prerequisites: **[Phase 1](phase-1-terminal-harness-and-flag.md)** merged.
- Independent of [Phase 4](phase-4-offline-llm-runner.md) (may run and merge in either order).

## Scope

- ACP protocol verification in `scripts/probe-gemini-harness.ts` and recorded JSON-RPC fixtures under `test/fixtures/gemini/acp/`.
- Adding `@agentclientprotocol/sdk` (or a schema-pinned JSON-RPC 2.0 stdio transport in `src/server/harness/gemini/acp/`, matching `src/server/harness/codex/app-server/`) and verifying server bundle / `electron-builder.yml` packaging compatibility.
- Dependency injection seam (`src/server/harness/gemini/sdk-deps.ts` and `sdk-types.ts`) supporting deterministic scripted transports in unit tests and `MISSION_GEMINI_SDK_MODULE` / fake ACP stdio fixtures in Playwright E2E.
- Full `SdkSpec` implementation (`src/server/harness/gemini/sdk.ts`, `answersRequests: true`) behind `SdkSupervisor`:
  - `initialize`, `session/new`, and `session/load` (resume/restore) binding `agentSessionId`, `transcriptPath`, and child `pid` (`sdkDriverStoppable: true`).
  - `session/prompt` (text and base64/file image attachments), streaming `session/update` notifications, and `session/cancel` (`interrupt()`).
  - `session/request_permission` server-to-client request correlation (`"Yes"`, `"Yes, and don't ask again"`, `"No"`), dismissal, and teardown cleanup.
  - Reusing Phase 1's Gemini capacity-error classification (`isProviderCapacityMessage` in `src/server/llm/provider-failure.ts`) so `SdkSupervisor`'s capacity retry backstop covers Gemini turns.
- Promoting `HARNESS_CAPABILITIES.gemini`: `runtimes: ["terminal", "sdk"]`, `interrupt: { runtimes: ["terminal", "sdk"] }`, `workQueue: { uninstrumentedWhy: "..." }`, and `DEFAULT_HARNESSES_SESSION_RUNTIMES.gemini = "sdk"`.
- Verifying `SessionTransferCoordinator` ("Continue in terminal") and `ResidentManager.launch` flag gating for Gemini SDK sessions.

### Non-goals

- Mission MCP registration (`gemini mcp add`, launch-scoped ACP `mcpServers` wiring, and `gemini-mcp-trust` remain Phase 3; `session/new` passes `mcpServers: []` in Phase 2 unless `opts.mcp` stubbing is required).
- `~/.gemini/skills` installation, `--include-directories` multi-repo grants, `usage_ledger` billing (`HARNESSES.gemini.usage` remains `null` in Phase 2; `geminiSdk` reports live `SdkUsage` without `turnId`/`models` per Cross-Phase Contract 5), and Resident `mcpSelection` / `residentCompaction` (Phase 3).
- Offline `LlmRunner` (`LLM_RUNNER_IDS` and `@google/genai` belong to Phase 4).

## Repository findings and inherited contracts

- From Phase 1: `AGENT_TYPES` contains `"gemini"`, `locateExecutable("gemini")` resolves `MISSION_GEMINI_BIN`, `geminiDetect.background.flags` already excludes `--acp` and `--experimental-acp` from terminal `ps` discovery, and `geminiTranscript.locate` resolves the `~/.gemini/` session file.
- `test/harness-sdk.test.ts` requires `HARNESS_CAPABILITIES.gemini.runtimes.includes("sdk")`, `HARNESS_CAPABILITIES.gemini.interrupt.runtimes.includes("sdk")`, and `HARNESSES.gemini.sdk !== null` to land in the same commit.
- `foremanAutomationAuthorized` (`src/server/harness/index.ts`) authorizes SDK sessions when `harness.workQueue !== null` and `harness.sdk?.answersRequests === true`, and terminal sessions when `harness.hooks !== null` and `session.hooksSeen` (or `scope === "machine"`). Because Phase 1 landed `geminiHooks` and Phase 2 lands `answersRequests: true`, enabling `workQueue` in Phase 2 safely unlocks both runtimes at once.
- `ClaudeSdkDeps` (`src/server/harness/claude/sdk-deps.ts`), `CodexSdkDeps` (`src/server/harness/codex/sdk-deps.ts`), and `PiSdkDeps` (`src/server/harness/pi/sdk-deps.ts`) establish the mandatory adapter boundary: vendor SDK / subprocess spawning lives solely in `sdk-deps.ts`, and `sdk.ts` speaks only `SdkEvent`, `SessionRequest`, and `SdkSessionHandle`.
- `src/server/pause/freezer.ts` freezes child processes when `sdkDriverStoppable` is `true` and `bound` reports a non-null `pid`. Spawning `gemini --acp` in its own process group (`detached: true` where required by freezer semantics, matching Claude and Codex SDK children) satisfies pause/resume out of the box.
- `ResidentProfileRevisionSchema` (`src/shared/residents.ts`) admits harnesses declaring `"sdk"`. `ResidentManager.launch` must check `featureEnabled(GEMINI_INTEGRATION_FLAG_ID)` alongside `TaskManager.create` / `Dispatcher.dispatch` so turning the preview flag off also blocks new Gemini Resident launches while leaving `mcpSelection: null` enforced cleanly until Phase 3.

## Implementation steps

1. **ACP protocol probe and fixtures (`scripts/probe-gemini-harness.ts`, `test/fixtures/gemini/acp/`)**:
   - Extend the probe script to spawn `gemini --acp`, record exact JSON-RPC 2.0 request/response/notification frames (`initialize`, `session/new`, `session/load`, `session/prompt`, `session/update`, `session/cancel`, `session/request_permission`), verify whether `--acp` or `--experimental-acp` is the canonical flag on the pinned `@google/gemini-cli` release, and confirm that `gemini --resume <sessionId>` reopens an ACP-created conversation cleanly.
2. **Transport and dependency seam (`package.json`, `src/server/harness/gemini/sdk-types.ts`, `src/server/harness/gemini/sdk-deps.ts`)**:
   - Add `@agentclientprotocol/sdk` (or a minimal typed JSON-RPC 2.0 stdio transport verified against ACP schemas) and confirm `esbuild` / `electron-builder.yml` bundling passes `npm run build && npm run smoke`.
   - Implement `defaultGeminiSdkDeps` in `sdk-deps.ts`: resolves `locateExecutable("gemini")`, applies `agentSubprocessEnv`, `withWorkUnit`, and `withAgentTraceContext`, strips inherited terminal pane env vars (`dropPaneIdentityEnv`), and supports `MISSION_GEMINI_SDK_MODULE` in E2E environments.
3. **Embedded `geminiSdk` adapter (`src/server/harness/gemini/sdk.ts`)**:
   - Implement `SdkSpec` (`answersRequests: true`):
     - **Startup & restore**: Perform `initialize`, then call `session/load` when `opts.resumeSessionId` is supplied or `session/new` for fresh dispatches (passing `cwd` and initial permission posture). Emit `bound` with `{ agentSessionId, transcriptPath, pid }`. Reject (throw) rather than silently degrading if a requested `resumeSessionId` or model cannot be honored.
     - **Turns & multimodal**: Implement `send(turn)` via `session/prompt`, encoding `turn.images` as validated base64 image blocks (matching `claude/sdk.ts` and `pi/sdk.ts` MIME checks) and appending `sdkAskChannel` guidance on turn one when appropriate.
     - **Streaming projections**: Map `session/update` notifications onto `SdkEvent` (`state: "working"`, bounded tool/thought `activity` ticker strings, `SubagentEmitter` frames if present, and live `SdkUsage` token/context readings without `turnId`/`models` so `usage_ledger` is untouched in Phase 2). Emit `turn_done` with `SdkTurnFailure` when a turn fails.
     - **Structured approvals (`session/request_permission`)**: Project incoming permission asks onto `SessionRequest` with Mission Control's canonical labels (`"Yes"` -> `allow_once`, `"Yes, and don't ask again"` -> `allow_always`, `"No"` -> `reject_once`), correlate `answer(requestId, choice)` by exact request ID, and reject/cancel pending promises cleanly on `interrupt()`, `stop()`, or subprocess exit so no promise hangs.
     - **Controls**: Implement `interrupt()` via `session/cancel`, `setModel` / `setPermissionMode` where ACP exposes live session setters (refusing cleanly where unsupported), `clear()` via fresh `session/new` rebind when supported, and `stop()` draining stdio and reaping the child process group.
   - Add Gemini auth/quota diagnostics (`src/server/harness/gemini/auth-diagnosis.ts`, modeled on `claude/auth-diagnosis.ts`) consuming Phase 1's `isProviderCapacityMessage` (`src/server/llm/provider-failure.ts`) for capacity-retry handoffs.
4. **Registry, capabilities, and transfer wiring (`src/shared/harness-capabilities.ts`, `src/shared/protocol.ts`, `src/server/harness/index.ts`, `src/server/residents/manager.ts`)**:
   - Update `HARNESS_CAPABILITIES.gemini`: `runtimes: ["terminal", "sdk"]`, `interrupt: { runtimes: ["terminal", "sdk"] }`, and `workQueue` with an honest `uninstrumentedWhy` message for hookless operator-started terminal sessions.
   - Set `DEFAULT_HARNESSES_SESSION_RUNTIMES.gemini = "sdk"` (`LEGACY_SESSION_RUNTIMES.gemini` stays `"terminal"`).
   - Wire `HARNESSES.gemini.sdk = geminiSdk`.
   - Gate `ResidentManager.launch` on `featureEnabled(GEMINI_INTEGRATION_FLAG_ID)` when `profile.agent === "gemini"`.
   - Verify `SessionTransferCoordinator` drains `geminiSdk` and launches `gemini --resume <agentSessionId>` with `geminiResumeModeArgs(permissionMode)` against the shared `~/.gemini/` transcript.

## Data, API, migration, and compatibility details

- **No SQLite migration is required.** `sdk_sessions` (`src/server/sdk/store.ts`) already persists `agent` decoded through `AGENT_TYPES`, `agent_session_id`, `transcript_path`, `permission_mode`, `turn_in_progress`, and `native_compaction_limit`.
- **Upgrade compatibility**: Installations that already wrote `app_config.harnesses` in Phase 1 retain their saved `sessionRuntime.gemini` value; brand-new installations default `sessionRuntime.gemini` to `"sdk"`, matching Claude and Codex.
- **Attention Inbox boundary**: All `session/request_permission` prompts route through `SdkSupervisor` into the Attention Inbox and never render inline decision buttons inside the conversation stream (`AGENTS.md`).

## Tests and verification

- Unit and integration tests:
  - `test/harness-sdk.test.ts` (passes automatically for `"gemini"` across runtime, driver, interrupt, and `foremanAutomationAuthorized` invariants).
  - New `test/gemini-sdk.test.ts` driving `geminiSdk` over scripted ACP JSON-RPC frames: fresh launch, `session/load` resume, streaming chunks and tool activity, `session/request_permission` allow/always/deny + concurrent cancellation, `session/cancel` interrupt, capacity-error retry handoff, auth failure redaction, and child exit cleanup.
  - `test/sdk-supervisor.test.ts` and `test/session-transfer.test.ts`: daemon restart restoration of an embedded Gemini session and SDK-to-terminal transfer via `gemini --resume`.
- Playwright E2E (`e2e/specs/gemini-sdk-session.spec.ts`):
  - Enable `gemini-integration`, dispatch an embedded (`sdk`) Gemini session backed by a fake ACP fixture, observe streaming output, answer a permission card from the Attention Inbox, queue and complete a Foreman Work Queue item, interrupt a running turn, and click **Continue in terminal** to verify pane adoption.
- Run: `npm run typecheck && npm run lint && npm run konsistent && npm test && npm run build && npm run smoke && npm run test:e2e && node scripts/check-doc-links.mjs`.

## Merge and exit criteria

- Embedded Gemini sessions pass all `SdkSupervisor` lifecycle, restart-recovery, pause/freeze, Attention Inbox approval, Foreman Work Queue, and terminal-transfer contracts.
- `npm run build && npm run smoke` confirms `@agentclientprotocol/sdk` (or the local ACP client) bundles cleanly with external Node and Electron packaging rules (`asar` remains disabled).

## Downstream handoff

- **Phase 3** inherits `geminiSdk` (`src/server/harness/gemini/sdk.ts`) and extends `session/new` / `sdk-deps.ts` to inject launch-scoped Mission MCP descriptors (`opts.mcp` and `opts.residentMcp`), additional multi-repo workspace directories (`opts.additionalDirs`), and Resident `GEMINI_CLI_HOME` isolation.
- **Phase 3** also inherits `geminiSdk`'s `SdkUsage` emission and settles whether `usage_ledger` rows for Gemini are written by `HARNESSES.gemini.usage` (`writer = 'rollout'`) or `geminiSdk` (`writer = 'driver'`).
- Phase 2 **must not** touch `src/shared/llm.ts` or `src/server/llm/*`, preserving clean concurrency with Phase 4.

## Cross-phase audit record

- **Audit against `plan.md`, `phased-plan.md`, and `phase-1-terminal-harness-and-flag.md`**:
  - Confirmed Phase 1 already adds `--acp` and `--experimental-acp` to `geminiDetect.background.flags`, preventing terminal `ps` discovery from double-registering Phase 2's ACP child processes.
  - Confirmed `SdkUsage` in Phase 2 omits `turnId` and `models` (Cross-Phase Contract 5) so Phase 3 can activate `usage_ledger` accounting without retroactive double-counting.
  - Verified `ResidentManager.launch` check on `GEMINI_INTEGRATION_FLAG_ID` closes the SDK-enabled Resident path while the preview flag is off.
  - **Phase 4 reconciliation**: Moved `src/server/llm/provider-failure.ts` Gemini pattern additions from Phase 2 into Phase 1 so Phase 2 and Phase 4 share zero `src/server/llm/` edits when executed concurrently.
