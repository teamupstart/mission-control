# Phase 3: Gen AI SDK (`sdk`) Gemini Local Inspector Provider

## 1. Outcome and Engineering Value

Deliver complete, production-ready end-to-end Local Inspector support for Gemini's **`sdk` transport (`@google/genai`)** across both ordinary single-shot reviews and large serial unit reviews (including full verification of serial repository-evidence obligations), with strict API/Vertex credential isolation, zero OS/web built-in tools, exact 8-tool `repository-mcp` inventory verification, bounded turn/deadline enforcement, atomic audit-seal teardown, canonical 5-field `GeminiWorkloadUsage` API-equivalent spend attribution (including failed multi-turn usage telemetry), automatic recovery, and a live `--gemini-sdk` probe option in `scripts/probe-repository-providers.mjs` - while keeping default production activation behind Phase 2's internal `GEMINI_LOCAL_INSPECTOR_READY` gate until Phase 5 delivers D3/D5 Settings UI readiness.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:**
  - **Phase 1** ([phase-1-gemini-repository-feasibility-spike.md](phase-1-gemini-repository-feasibility-spike.md)) merged - inspect the `sdk` verdict in `docs/plans/gemini-local-inspector-runner/spike-findings.md`:
    - If `BLOCKED`: stop and escalate before implementing Phase 3.
    - If `DEGRADED_WITH_FALLBACK`: implement the guaranteed-safe **two-stage finalization strategy** (tool turns without `responseJsonSchema`, followed by one schema-enforced finalization turn with `responseJsonSchema` and no tools) **AND** satisfy the mandatory pre-activation live probe requirement (`scripts/probe-repository-providers.mjs --gemini-sdk`) recorded in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true`.
    - If `PASS`: direct single-stage `tools` + `responseJsonSchema` mode is permitted.
  - **Phase 2** ([phase-2-capability-contracts-diagnostics-and-spend.md](phase-2-capability-contracts-diagnostics-and-spend.md)) merged - supplies shared contracts, canonical 5-field `GeminiWorkloadUsage`, `ProviderFailure.telemetry`, `GEMINI_LOCAL_INSPECTOR_READY`, `quotaOnly` spend ledger support, and stubbed `gemini-sdk-provider.ts`.
- **Target repository:** `mission-control` (default).

---

## 3. Scope and Explicit Non-Goals

### In scope
1. **Gemini SDK credentials (`src/server/workflows/persona-workload/credentials.ts`):**
   - Add Gemini credential key allowlist: `["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_APPLICATION_CREDENTIALS"]`.
   - In `repositoryProviderEnvironment("gemini", ...)`, read only those keys from the daemon executable environment (`executableChildEnv(process.env)`), validate via `geminiGenAiAuth(env)` (for `transport === "sdk"`), record digest in `ReviewCredentialMemory`, and fail closed with `ProviderFailure(GEMINI_SDK_NO_CREDENTIAL, "unauthenticated", "authentication")` when absent.
   - Ensure `local-ownership.ts` keeps every Gemini credential key outside `PUBLIC_LAUNCH_KEYS` so all secret values are redacted from stderr diagnostics.
2. **Optional CLI binary for `sdk` (`executor.ts`, `repository-review.ts`):**
   - When `request.execution.provider === "gemini"` and `request.execution.transport === "sdk"`, do not call `locateExecutable("agy")` (API-key/Vertex operators must not be blocked by an absent `agy` CLI). Pass `binary: ""` cleanly to the worker.
3. **Full `sdk` provider implementation (`src/server/workflows/persona-workload/gemini-sdk-provider.ts`):**
   - Spawn `launch.mcp` (`env -i ... dist/repository-mcp/server.mjs`) via `@modelcontextprotocol/sdk/client` (`Client` + `StdioClientTransport`).
   - Call `mcpClient.listTools()`, verify exact equality with `REPOSITORY_OPERATION_IDS` (8 tools, no extras, no missing), throwing `RepositoryCapabilityError("tool_inventory")` on mismatch.
   - Translate tool schemas to `@google/genai` `FunctionDeclaration[]` using the Phase 1 verified sanitizer, plus clean `repositoryOutputSchema(request)` projection if Phase 1 found any keyword adjustments needed.
   - Run a bounded in-worker agentic loop (capped at `request.budgets.attemptCalls + 3` turns, matching Claude's `maxTurns`) racing every SDK call against `launch.signal` and `request.deadline` (`untilAborted`, protecting against Vertex ADC hangs).
   - Apply the Phase 1 verified structured-output strategy (direct single-stage only when Phase 1 recorded `PASS`, else the guaranteed-safe two-stage finalization turn).
   - Map `request.execution.effort` to `thinkingConfig` per Phase 1 spike findings (omitting cleanly when unsupported by the selected model).
   - Dispatch every model `functionCall` strictly through `mcpClient.callTool` only when `REPOSITORY_OPERATION_IDS.includes(call.name)` (refusing unknown names immediately as tool errors).
   - **Multi-turn canonical usage accumulation & failed-turn telemetry:** Accumulate `usageMetadata` after **every** completed `generateContent` turn via `normalizeGeminiTokenUsage` into the canonical 5-field `GeminiWorkloadUsage` (`accumulatedUsage`: `{ input_tokens, output_tokens, reasoning_output_tokens, cache_read_input_tokens, cache_creation_input_tokens }`, setting `cache_creation_input_tokens: 0` when unreported by `@google/genai`). Return `{ verdict, usage: accumulatedUsage, providerRunId, actualModel: request.execution.model, billing: "api" }` on success, and attach `telemetry: { usage: accumulatedUsage, actualModel: request.execution.model, billing: "api" }` on **any** `ProviderFailure` thrown after at least one turn has returned usage (e.g., turn 1 completed a tool call and turn 2 hits `MAX_TOKENS`, quota exhaustion, 503/429, `blockReason`, or abort).
   - Error classification (in worker) and daemon-side advisory SDK auth state:
     - `promptFeedback.blockReason` -> non-retryable `ProviderFailure` (carrying `telemetry`).
     - `finishReason === "MAX_TOKENS"` or HTTP 400 context-overflow wording -> `ProviderFailure(..., "max_output_tokens", "token_exhausted", null, telemetry)` (matches `isContextExhaustion` so serial Local Inspector triggers binary unit `split`).
     - HTTP 401 / 403 -> worker throws `ProviderFailure(..., "unauthenticated", "authentication", null, telemetry)`. Because `gemini-sdk-provider.ts` runs in the separate provider worker process, the **daemon** (`executor.ts` / `repository-review.ts`) updates Phase 2's in-memory `recordGeminiAuthFailure("sdk", "unauthenticated", result.error, credentialDigest)` when handling that terminal `failed` (`category === "authentication"`) `PersonaWorkloadResult` (`blocksExecution: false`, so rotating credentials and retrying re-verifies automatically without deadlocking).
     - On a terminal `completed` `sdk` `PersonaWorkloadResult`, the **daemon** (`executor.ts` / `repository-review.ts`) calls `recordGeminiAuthVerified("sdk", credentialDigest)` using the credential digest resolved in `credentials.ts`, transitioning `resolveLocalInspectorCapability()` from `authState: "unverified"` (or latched `"missing"`) to `authState: "verified"` for the active credential digest.
     - HTTP 429 quota exhaustion (`isUsageExhaustion`) -> `ProviderFailure(..., "usage_limit_reached", "token_exhausted", resetAt, telemetry)` (zero transport retries).
     - HTTP 429 transient rate limit or HTTP 503 -> `ProviderFailure(..., null, "retryable", resetAt, telemetry)` (honors `transportWake` backoff).
   - **Guaranteed teardown:** `finally { await mcpClient.close().catch(() => {}); }` so `dist/repository-mcp/server.mjs` receives stdin EOF, drains reads, and writes `audit.jsonl.seal` atomically before `LocalPersonaWorkloadExecutor` verifies `journal.finish()`.
4. **Live SDK verification probe (`scripts/probe-repository-providers.mjs`):**
   - Add `--gemini-sdk` support to `scripts/probe-repository-providers.mjs` (running with `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1`) exercising the real `runGeminiSdkRepositoryWorkload` end-to-end against live `@google/genai` (selected single-stage or two-stage finalization strategy), real `dist/repository-mcp/server.mjs`, and `audit.jsonl.seal`.
   - Whenever Phase 1 recorded `sdk: DEGRADED_WITH_FALLBACK`, run `--gemini-sdk` against a live Gemini API key / Vertex ADC credential and record the passing result in `docs/plans/gemini-local-inspector-runner/spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true`.
5. **Coordinated activation preserved:**
   - Keep `GEMINI_LOCAL_INSPECTOR_READY = false` in `providers.ts`; exercise full live `sdk` execution in automated tests and `--gemini-sdk` probe via `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1`.
6. **Bundle and smoke verification (`package.json` / `dist/repository-mcp/provider.mjs`):**
   - Verify `npm run build` and `npm run smoke` succeed with `@google/genai` and `@modelcontextprotocol/sdk/client` bundled into `dist/repository-mcp/provider.mjs` and running on Mission Control's own Node/Electron runtime.
7. **Comprehensive unit & integration tests (including serial repository-evidence obligations & failed-turn spend):**
   - Test with an injected fake `@google/genai` client driving the **real** `dist/repository-mcp/server.mjs` over stdio!
   - Cover: ordinary `inspector_verdict` review, full serial `inspector_unit_v1` repository-evidence obligations (`read` byte `[offset, offset+1)` anchor read, `glob` / `verifyAbsence` worktree absence check, base-layer `oldRanges` read, and mandatory untruncated `search` within `attemptCalls` and `INSPECTOR_UNIT_REPLY_BYTES = 16,000`), **failed-turn accounting after a completed billable turn** (turn 1 returns tool call + canonical 5-field `GeminiWorkloadUsage` -> turn 2 fails with `MAX_TOKENS` / 429 / abort -> failed `PersonaWorkloadResult` preserves all 5 turn-1 usage fields, `actualModel`, `billing: "api"`, and `usage_ledger` records the spent API-equivalent tokens), **SDK auth readiness lifecycle** (env key present starts `authState: "unverified"` -> HTTP 401/403 latches advisory `status: "unavailable", authState: "missing", blocksExecution: false` -> retry with valid key succeeds and transitions to `authState: "verified"`), tool-inventory mismatch refusal, invalid JSON / spent `persona_returned` accounting, missing credentials refusal + credential redaction, quota hold vs. transient 503/429 retry, `MAX_TOKENS` / context overflow triggering serial unit split, mid-turn `AbortSignal` / deadline cancellation + clean `audit.jsonl.seal` / lease release, and API-equivalent (`billing: "api"`) spend recording in `usage_ledger`.

### Explicit non-goals
- Do **not** implement the `headless` (`agy acp`) adapter (Phase 4 keeps `gemini-agy-provider.ts` returning `unsupported_transport`).
- Do **not** flip `GEMINI_LOCAL_INSPECTOR_READY = true` or implement Settings UI changes (Phase 5).

---

## 4. Repository Findings and Inherited Contracts

- `@google/genai` `3.6.1` and `@modelcontextprotocol/sdk` `^1.31.0` are already direct dependencies in `package.json`.
- `src/server/llm/gemini-sdk.ts` already implements `geminiGenAiAuth`, `untilAborted`, `geminiAcceptsZeroThinking`, and `usageRows` (`normalizeGeminiTokenUsage`). Reuse shared helpers rather than duplicating auth/usage logic.
- `src/server/workflows/persona-workload/local-ownership.ts` runs `dist/repository-mcp/provider.mjs` under `spawnCheckProcess` with `REPOSITORY_CONFINED_PATH`, so `gemini-sdk-provider.ts` must make no assumptions about operator PATH or host Node.js.
- `test/executable-contracts.test.ts` scans all production `node:child_process` calls: `StdioClientTransport` from `@modelcontextprotocol/sdk/client/stdio.js` spawns `launch.mcp` internally without adding a direct `node:child_process` import to `gemini-sdk-provider.ts` (verify `test/executable-contracts.test.ts` passes!).

---

## 5. Implementation Steps (Execution Order)

1. Read `docs/plans/gemini-local-inspector-runner/spike-findings.md` from Phase 1, verify `sdk` is not `BLOCKED`, and adopt its exact schema, structured-output (`PASS` single-stage vs. `DEGRADED_WITH_FALLBACK` two-stage), and `thinkingConfig` findings.
2. Update `src/server/workflows/persona-workload/credentials.ts` to add Gemini SDK credential allowlist and `geminiGenAiAuth` validation (preserving `ReviewCredentialMemory` digest tracking and Claude/Codex login paths unchanged).
3. Update `src/server/workflows/persona-workload/executor.ts` and `src/server/workflows/repository-review.ts` so `providerBinary` is skipped for Gemini `sdk` transport and so the **daemon** updates `recordGeminiAuthFailure("sdk", ..., credentialDigest)` / `recordGeminiAuthVerified("sdk", credentialDigest)` from the worker's terminal `PersonaWorkloadResult` and daemon-held credential digest (never inside the provider worker process).
4. Implement `runGeminiSdkRepositoryWorkload` in `src/server/workflows/persona-workload/gemini-sdk-provider.ts` with canonical 5-field `GeminiWorkloadUsage` accumulation, `ProviderFailure.telemetry` propagation, and dependency injection (`createClient`, `createMcpClient` optional overrides) for deterministic offline testing.
5. Extend `scripts/probe-repository-providers.mjs` with `--gemini-sdk` for live end-to-end verification (and run + record in `spike-findings.md` if Phase 1 was `DEGRADED_WITH_FALLBACK`).
6. Verify `npm run build` and `npm run smoke` build and validate `dist/repository-mcp/provider.mjs`.
7. Write focused unit and integration tests (`test/gemini-sdk-repository-provider.test.ts`, plus serial obligation, failed-turn spend, and recovery integration cases in `test/local-inspector-serial.test.ts`, `test/local-inspector-accounting.test.ts`, and `test/repository-review-local-executor.test.ts` under `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1`).

---

## 6. Data, API, and Compatibility Details

- **No DB migrations.**
- **Result contract:** Always emits canonical 5-field `GeminiWorkloadUsage` (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`), `actualModel: request.execution.model`, and `billing: "api"` on completed results and on `ProviderFailure.telemetry` when any turn consumed tokens.
- **Spend:** Recorded in `usage_ledger` as `role: "inspector:review"`, `agent: "gemini"`, priced via `geminiRunner.price` at `GEMINI_PRICE_VERSION` (`api-equivalent`), for both completed and failed multi-turn runs with usage.
- **Rollout gate:** `GEMINI_LOCAL_INSPECTOR_READY` remains `false` in production until Phase 5 flips it alongside Settings readiness UI.
- **Claude & Codex:** Untouched; existing credential, executor, and serial tests must pass without modification.

---

## 7. Tests and Verification Commands

```sh
npm run build
npm run smoke
node --test --import ./test/setup-state.mjs --import tsx \
  test/gemini-sdk-repository-provider.test.ts \
  test/repository-review-local-executor.test.ts \
  test/local-inspector-serial.test.ts \
  test/local-inspector-accounting.test.ts \
  test/local-inspector-credential-retry.test.ts \
  test/executable-contracts.test.ts
npm run typecheck
npm run lint
npm run konsistent
```

---

## 8. Merge and Exit Criteria

- Ordinary and large serial Local Inspector reviews (explicitly exercising `read` byte `[offset, offset+1)`, `glob`, `verifyAbsence`, base-layer `oldRanges`, and untruncated `search` within `attemptCalls` and `INSPECTOR_UNIT_REPLY_BYTES = 16,000`) pass end-to-end on Gemini `sdk` transport using real `dist/repository-mcp/server.mjs` and verified `audit.jsonl.seal`.
- A multi-turn failure after a completed billable turn propagates canonical 5-field `GeminiWorkloadUsage`, `actualModel`, and `billing: "api"` onto the failed `PersonaWorkloadResult` and records API-equivalent spend in `usage_ledger`.
- Missing credentials, tool-inventory mismatch, quota exhaustion, transient 503/429, `MAX_TOKENS` overflow, and cancellation all classify and recover per `plan.md` Section 5.2 and D8.
- `scripts/probe-repository-providers.mjs --gemini-sdk` is implemented; if Phase 1 recorded `sdk: DEGRADED_WITH_FALLBACK`, a passing live `--gemini-sdk` run is recorded in `spike-findings.md` prior to Phase 5 activation.
- `GEMINI_LOCAL_INSPECTOR_READY` remains `false` (no premature production exposure without Phase 5 UI).
- `npm run build`, `npm run smoke`, `test/executable-contracts.test.ts`, `typecheck`, `lint`, `konsistent`, and all Claude/Codex Local Inspector regression tests pass.

---

## 9. Downstream Handoff

- **Phase 4 relies on:** `credentials.ts` Gemini allowlist structure, `executor.ts` transport-aware binary resolution, `scripts/probe-repository-providers.mjs` Gemini probe structure (Phase 4 adds `--gemini-headless`), and the `build:repository-mcp` bundle verified here.
- **Phase 5 relies on:** Recorded live `sdk` verification (`PASS` in Phase 1 or passing `--gemini-sdk` run in `spike-findings.md`) before flipping `GEMINI_LOCAL_INSPECTOR_READY = true`.
- **Must not break:** `runGeminiSdkRepositoryWorkload` behavior, `sdk` credential isolation, `GEMINI_LOCAL_INSPECTOR_READY` coordination, or `dist/repository-mcp/provider.mjs` smoke checks.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified exact alignment with Phase 1 spike deliverables, Phase 2 contracts, and Phase 4 handoff.
- **Revision 3 audit (Plan Validation Repair Round 2):** Bound Phase 3 entry to Phase 1's `sdk` release verdict, added serial repository-evidence obligation exit criteria, and preserved `GEMINI_LOCAL_INSPECTOR_READY = false`.
- **Revision 4 audit (Plan Validation Repair Round 4):** Implemented `ProviderFailure.telemetry` propagation + failed-turn spend accounting test, and added `scripts/probe-repository-providers.mjs --gemini-sdk` pre-activation live verification gate.
- **Revision 5 audit (Plan Validation Repair Round 5):** Aligned `accumulatedUsage` strictly to Phase 2's canonical 5-field `GeminiWorkloadUsage` (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens: 0`).
- **PR #2591 Inspector review update:** Placed Phase 2's per-transport advisory auth state updates (`recordGeminiAuthFailure("sdk", ..., credentialDigest)` on terminal `authentication` failure and `recordGeminiAuthVerified("sdk", credentialDigest)` on terminal completion) strictly in the daemon (`executor.ts` / `repository-review.ts`) using the worker's returned `PersonaWorkloadResult` and `credentials.ts` digest (never inside the separate worker process), with test coverage verifying SDK `unverified` -> latched `missing` -> `verified` transitions.
