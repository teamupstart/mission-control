# Phase 3: Gen AI SDK (`sdk`) Gemini Local Inspector Provider

## 1. Outcome and Engineering Value

Deliver complete, production-ready end-to-end Local Inspector support for Gemini's **`sdk` transport (`@google/genai`)** across both ordinary single-shot reviews and large serial unit reviews, with strict API/Vertex credential isolation, zero OS/web built-in tools, exact 8-tool `repository-mcp` inventory verification, bounded turn/deadline enforcement, atomic audit-seal teardown, API-equivalent spend attribution, and automatic recovery (context-overflow splitting, transient 503/429 backoff, immediate quota hold).

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:**
  - **Phase 1** ([phase-1-gemini-repository-feasibility-spike.md](phase-1-gemini-repository-feasibility-spike.md)) merged - supplies `spike-findings.md` prescriptions for `@google/genai` `tools` + `responseJsonSchema`, schema sanitization, `thinkingConfig`, and `build:repository-mcp` bundling.
  - **Phase 2** ([phase-2-capability-contracts-diagnostics-and-spend.md](phase-2-capability-contracts-diagnostics-and-spend.md)) merged - supplies shared contracts, orchestration seam, `quotaOnly` spend ledger support, and stubbed `gemini-sdk-provider.ts`.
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
   - Apply the Phase 1 verified structured-output strategy (direct `responseMimeType: "application/json"` + `responseJsonSchema` alongside tools if supported, or tool turns followed by a single schema-enforced finalization turn with `responseJsonSchema` and no tools).
   - Map `request.execution.effort` to `thinkingConfig` per Phase 1 spike findings (omitting cleanly when unsupported by the selected model).
   - Dispatch every model `functionCall` strictly through `mcpClient.callTool` only when `REPOSITORY_OPERATION_IDS.includes(call.name)` (refusing unknown names immediately as tool errors).
   - Sum `usageMetadata` across all turns via `normalizeGeminiTokenUsage` into the workload result's `usage` record (`input_tokens`, `cache_read_input_tokens`, `output_tokens`, `reasoning_output_tokens`) and return `actualModel: request.execution.model`, `billing: "api"`, and `providerRunId` (last response ID or fresh UUID).
   - Error classification:
     - `promptFeedback.blockReason` -> non-retryable `ProviderFailure` / failure (not capacity retry).
     - `finishReason === "MAX_TOKENS"` or HTTP 400 context-overflow wording -> `ProviderFailure(..., "max_output_tokens", "token_exhausted")` (matches `isContextExhaustion` so serial Local Inspector triggers binary unit `split`).
     - HTTP 401 / 403 -> `ProviderFailure(..., "unauthenticated", "authentication")`.
     - HTTP 429 quota exhaustion (`isUsageExhaustion`) -> `ProviderFailure(..., "usage_limit_reached", "token_exhausted", resetAt)` (zero transport retries).
     - HTTP 429 transient rate limit or HTTP 503 -> `ProviderFailure(..., null, "retryable", resetAt)` (honors `transportWake` backoff).
   - **Guaranteed teardown:** `finally { await mcpClient.close().catch(() => {}); }` so `dist/repository-mcp/server.mjs` receives stdin EOF, drains reads, and writes `audit.jsonl.seal` atomically before `LocalPersonaWorkloadExecutor` verifies `journal.finish()`.
4. **Bundle and smoke verification (`package.json` / `dist/repository-mcp/provider.mjs`):**
   - Verify `npm run build:repository-mcp` and `npm run smoke` succeed with `@google/genai` and `@modelcontextprotocol/sdk/client` bundled into `dist/repository-mcp/provider.mjs` and running on Mission Control's own Node/Electron runtime.
5. **Comprehensive unit & integration tests:**
   - Test with an injected fake `@google/genai` client driving the **real** `dist/repository-mcp/server.mjs` over stdio!
   - Cover: ordinary `inspector_verdict` review, serial `inspector_unit_v1` review (anchor byte read, worktree absence check, base-layer `oldRanges` read, mandatory untruncated search), tool-inventory mismatch refusal, invalid JSON / spent `persona_returned` accounting, missing credentials refusal + credential redaction, quota hold vs. transient 503/429 retry, `MAX_TOKENS` / context overflow triggering serial unit split, mid-turn `AbortSignal` / deadline cancellation + clean `audit.jsonl.seal` / lease release, and API-equivalent spend recording in `usage_ledger`.

### Explicit non-goals
- Do **not** implement the `headless` (`agy acp`) adapter (Phase 4 keeps `gemini-agy-provider.ts` returning `unsupported_transport`).
- Do **not** implement Settings UI changes (Phase 5).

---

## 4. Repository Findings and Inherited Contracts

- `@google/genai` `3.6.1` and `@modelcontextprotocol/sdk` `^1.31.0` are already direct dependencies in `package.json`.
- `src/server/llm/gemini-sdk.ts` already implements `geminiGenAiAuth`, `untilAborted`, `geminiAcceptsZeroThinking`, and `usageRows` (`normalizeGeminiTokenUsage`). Reuse shared helpers rather than duplicating auth/usage logic.
- `src/server/workflows/persona-workload/local-ownership.ts` runs `dist/repository-mcp/provider.mjs` under `spawnCheckProcess` with `REPOSITORY_CONFINED_PATH`, so `gemini-sdk-provider.ts` must make no assumptions about operator PATH or host Node.js.
- `test/executable-contracts.test.ts` scans all production `node:child_process` calls: `StdioClientTransport` from `@modelcontextprotocol/sdk/client/stdio.js` spawns `launch.mcp` internally without adding a direct `node:child_process` import to `gemini-sdk-provider.ts` (verify `test/executable-contracts.test.ts` passes!).

---

## 5. Implementation Steps (Execution Order)

1. Read `docs/plans/gemini-local-inspector-runner/spike-findings.md` from Phase 1 and adopt its exact schema, structured-output, and `thinkingConfig` findings.
2. Update `src/server/workflows/persona-workload/credentials.ts` to add Gemini SDK credential allowlist and `geminiGenAiAuth` validation (preserving `ReviewCredentialMemory` digest tracking and Claude/Codex login paths unchanged).
3. Update `src/server/workflows/persona-workload/executor.ts` and `src/server/workflows/repository-review.ts` so `providerBinary` is skipped for Gemini `sdk` transport.
4. Implement `runGeminiSdkRepositoryWorkload` in `src/server/workflows/persona-workload/gemini-sdk-provider.ts` with dependency injection (`createClient`, `createMcpClient` optional overrides) for deterministic offline testing.
5. Verify `npm run build` and `npm run smoke` build and validate `dist/repository-mcp/provider.mjs`.
6. Write focused unit and integration tests (`test/gemini-sdk-repository-provider.test.ts`, plus serial/recovery integration cases in `test/local-inspector-serial.test.ts` and `test/repository-review-local-executor.test.ts`).

---

## 6. Data, API, and Compatibility Details

- **No DB migrations.**
- **Result contract:** Always returns `actualModel: request.execution.model` and `billing: "api"`.
- **Spend:** Recorded in `usage_ledger` as `role: "inspector:review"`, `agent: "gemini"`, priced via `geminiRunner.price` at `GEMINI_PRICE_VERSION` (`api-equivalent`).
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

- Ordinary and large serial Local Inspector reviews succeed end-to-end on Gemini `sdk` transport using real `dist/repository-mcp/server.mjs` and verified `audit.jsonl.seal`.
- Missing credentials, tool-inventory mismatch, quota exhaustion, transient 503/429, `MAX_TOKENS` overflow, and cancellation all classify and recover per `plan.md` Section 5.2 and D8.
- `npm run build`, `npm run smoke`, `test/executable-contracts.test.ts`, `typecheck`, `lint`, `konsistent`, and all Claude/Codex Local Inspector regression tests pass.

---

## 9. Downstream Handoff

- **Phase 4 relies on:** `credentials.ts` Gemini allowlist structure (Phase 4 extends `repositoryProviderEnvironment("gemini", ...)` with any `headless`-specific env handling proven in Phase 1 without breaking `sdk` credential validation), `executor.ts` transport-aware binary resolution, and the `build:repository-mcp` bundle verified here.
- **Must not break:** `runGeminiSdkRepositoryWorkload` behavior, `sdk` credential isolation, or `dist/repository-mcp/provider.mjs` smoke checks.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified exact alignment with Phase 1 spike deliverables (`spike-findings.md`), Phase 2 contracts (`execution.transport`, `actualModel`, `billing`, `quotaOnly`), and Phase 4 handoff (`credentials.ts`, `executor.ts`).
