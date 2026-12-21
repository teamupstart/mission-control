# Phase 4: Antigravity CLI (`headless` / `agy acp`) Gemini Local Inspector Provider and Live Probe

## 1. Outcome and Engineering Value

Deliver complete, production-ready end-to-end Local Inspector support for Gemini's default **`headless` transport (`agy acp --disable-telemetry`)** across ordinary and large serial reviews, honoring D5 (account-default model fallback with `actualModel` attribution), D6 (best-effort ACP permission denial: empty `cwd`, private `--gemini-dir`, disabled client `fs`/`terminal`, `default` mode, approving only `repository` MCP tool calls), D7 (schema in prompt + strict JSON extraction + at most one bounded in-session repair turn), and D8 (strict quota-vs-capacity split + quota-only consumer billing vs. API-estimated metered billing), plus extending `scripts/probe-repository-providers.mjs` for opt-in Gemini live verification and running full Claude/Codex compatibility regressions.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** **Phase 3** ([phase-3-gemini-sdk-local-inspector-provider.md](phase-3-gemini-sdk-local-inspector-provider.md)) merged (transitively depends on Phases 1 and 2, including `spike-findings.md` and shared `credentials.ts` / `executor.ts` structure).
- **Target repository:** `mission-control` (default).

---

## 3. Scope and Explicit Non-Goals

### In scope
1. **Binary resolution and version floor (`repository-review.ts`, `executor.ts`, `gemini-agy-provider.ts`):**
   - Resolve `agy` via `locateExecutable("agy")` for `provider === "gemini"` with `transport === "headless"` (missing binary -> `RepositoryCapabilityError("missing_binary")`).
   - Validate version via `requireAgyVersion` (applying any version floor confirmed in Phase 1 `spike-findings.md`; outdated binary -> `RepositoryCapabilityError("unverified_build")`).
2. **Environment & credential handling (`credentials.ts`, `local-ownership.ts`, `executor.ts`):**
   - Apply the exact minimal `HOME` / Keychain / `GEMINI_API_KEY` / `AGY_ADC_AUTH` posture validated in Phase 1 `spike-findings.md` for `headless`, while keeping `--gemini-dir` strictly private inside `<workloadRoot>/agy-gemini-dir` (mode `0700`) and keeping Mission Control secrets out of the worker environment.
   - Update `PUBLIC_LAUNCH_KEYS` in `src/server/workflows/persona-workload/local-ownership.ts` only for non-secret launch keys (e.g., private `--gemini-dir` path if passed via env), ensuring every credential remains redacted from stderr.
   - Register the `spawn` call in `src/server/workflows/persona-workload/gemini-agy-provider.ts` inside `test/executable-contracts.test.ts` with `contract: "resolved-path-parameter"`.
3. **Full `headless` (`agy acp`) provider implementation (`src/server/workflows/persona-workload/gemini-agy-provider.ts`):**
   - Spawn `launch.binary` with `["acp", "--disable-telemetry", "--gemini-dir", geminiDir]`, `cwd: launch.cwd` (empty temp dir), `processLifetime.treeRootOptions` on POSIX, and drained stderr (redacted, never echoed into verdicts).
   - Reuse `AppServerClient` + `readFrames` framing (matching `src/server/llm/gemini-agy.ts` and `src/server/harness/gemini/sdk.ts`).
   - Send `initialize` with `AGY_HEADLESS_CLIENT_CAPABILITIES` (`fs: false`, `terminal: false`), then `session/new` with `cwd: launch.cwd` and `mcpServers: [{ name: "repository", command: launch.mcp.command, args: launch.mcp.args, env: [] }]`.
   - Assert `default` mode (`session/set_mode` if `currentModeId !== "default"`).
   - **Permission allowlist (D6):** On `session/request_permission`, inspect `agyMcpCall(params.toolCall)`. Answer `allow_once` **if and only if** `mcp?.server === "repository"` AND `REPOSITORY_OPERATION_IDS.includes(mcp.tool)` AND not currently in a schema-repair turn. Answer `reject_once` (else `cancelled`) to all other permission asks, and return JSON-RPC `-32601` to all other client RPC requests.
   - **Model selection and fallback (D5):** Check `offeredModels(session)` using `normalizeHarnessModelSelection("gemini", request.execution.model, request.execution.effort ?? null)`:
     - If offered, call `session/set_model` and record `actualModel = requestedModel`.
     - Otherwise keep `agy`'s opened account default model, record `actualModel`, and emit a structured warning log (`local_inspector_model_fallback`).
     - Apply `thought_level` via `session/set_config_option` only when offered for the active model.
   - **Structured output and bounded repair turn (D7):**
     - Prompt with strict schema instructions naming `repositoryOutputSchema(request)` (`{ result: { kind: "inspector_verdict" | "inspector_unit_v1", verdict: ... } }`).
     - Extract final JSON from `replyText(turn)` (raw JSON or single unambiguous fenced JSON block) and validate against `repositoryResultContract(request).providerSchema`.
     - If invalid AND `!launch.signal.aborted` AND `request.deadline - Date.now() > 15_000`, run **at most one** bounded in-session repair `session/prompt` listing schema validation error path(s) (never secrets or repo content), denying all tool calls during repair, and summing its `PromptResponse.usage`.
     - If still invalid, return `{ verdict: undefined, usage, providerRunId, actualModel, billing }` so `LocalPersonaWorkloadExecutor` records `persona_returned` (spent) and fails with `invalid_verdict` (triggering serial `correct` recovery where applicable).
   - **Quota, context overflow, auth, billing, and cancellation (D8):**
     - Determine `billing` via `agyBilling(session._meta?.antigravity?.tier)` (`"quota-only"` for `g1-*` / OAuth, `"api"` for API-key/ADC, `"unknown"` otherwise).
     - Sum `PromptResponse.usage` across initial + repair turn via `normalizeAgyPromptUsage` into `usage` fields matching `reportInspectorSpend`.
     - Detect `isAgyQuotaRefusal(text)` when `usage` is absent on `end_turn`, parse optional `Resets in <Xh><Ym><Zs>` into `resetAt` epoch ms, and throw `ProviderFailure(..., "usage_limit_reached", "token_exhausted", resetAt)` (zero transport retries).
     - Map `stopReason === "max_tokens"` / prompt-overflow errors -> `ProviderFailure(..., "max_output_tokens", "token_exhausted")` (split-eligible in serial).
     - Map `stopReason === "max_turn_requests"` -> `ProviderFailure(..., null, "turn_limit")`.
     - Map 429 capacity / 503 / `RESOURCE_EXHAUSTED` -> `ProviderFailure(..., null, "retryable")`.
     - Map `-32000` / auth / `GeminiInteractivePromptError` / `isGeminiUnsupportedAccountText` -> `ProviderFailure(..., "unauthenticated", "authentication")` with Gemini remedies.
     - On abort/deadline/completion: send `session/cancel` (if mid-turn), bounded `session/close`, close stdin, wait for `agy` exit (letting `repository-mcp` flush `audit.jsonl.seal`), and escalate to `processLifetime.killTree` if grace expires.
4. **Extend live feasibility probe (`scripts/probe-repository-providers.mjs`):**
   - Add `--gemini-only` / Gemini support to `scripts/probe-repository-providers.mjs` exercising Gemini repository review + cancellation + lease cleanup + audit seal verification alongside existing Claude and Codex checks.
5. **Comprehensive scripted-ACP and integration tests:**
   - Scripted fake `agy acp` binary driving **real** `dist/repository-mcp/server.mjs` over stdio!
   - Cover: ordinary + large serial reviews, non-`repository` permission rejection (file read, shell command, foreign MCP server), D5 model fallback + `actualModel` spend attribution, D7 repair turn (recovering on turn 2, and failing spent as `invalid_verdict` when turn 2 still fails), D8 quota refusal with `Resets in` parsing (immediate hold, 0 retries) vs. transient 503/429 backoff (`transportWake`), `max_tokens` context overflow triggering serial binary unit split, consumer `g1-*` `quota-only` unpriced spend vs. API-key `api-equivalent` spend, mid-turn abort + process-group cleanup + restart checkpoint replay, and full Claude + Codex regression tests.

### Explicit non-goals
- Do **not** modify Settings UI or `InspectorStatus` (Phase 5).
- Do **not** widen `persona_review` (`repositoryAccess: "read"`) to Gemini (remains gated per D2).

---

## 4. Repository Findings and Inherited Contracts

- `src/server/llm/gemini-agy.ts` already implements `AGY_HEADLESS_ARGS`, `AGY_HEADLESS_MODE`, `AGY_HEADLESS_CLIENT_CAPABILITIES`, `refusePermission`, `offeredModels`, `thoughtLevel`, `agyRpcFailure`, and `replyText`; extract/share pure helpers rather than copy-pasting protocol logic.
- `src/server/harness/gemini/sdk.ts` already exports `agyMcpCall` and `src/server/harness/gemini/pricing.ts` exports `agyBilling`; reuse both directly.
- `test/executable-contracts.test.ts` strictly requires registering any direct `spawn` in production code.

---

## 5. Implementation Steps (Execution Order)

1. Read `docs/plans/gemini-local-inspector-runner/spike-findings.md` (Phase 1) and confirm exact `HOME`/Keychain env rules, `agy` minimum version floor, and MCP teardown behavior.
2. Extract any small shared ACP helpers from `src/server/llm/gemini-agy.ts` (if helpful) without changing offline `gemini-agy.ts` behavior.
3. Update `credentials.ts`, `local-ownership.ts`, `executor.ts`, and `repository-review.ts` for `headless` `agy` binary lookup, version gate, and minimal auth environment.
4. Implement `runGeminiAgyRepositoryWorkload` in `src/server/workflows/persona-workload/gemini-agy-provider.ts` and register its `spawn` call in `test/executable-contracts.test.ts`.
5. Extend `scripts/probe-repository-providers.mjs` with Gemini probe coverage.
6. Build, smoke-check, and write focused unit + serial/recovery + Claude/Codex regression tests (`test/gemini-agy-repository-provider.test.ts`, `test/local-inspector-serial.test.ts`, `test/repository-review-local-executor.test.ts`, `test/workflow-local-inspector.test.ts`).

---

## 6. Data, API, and Compatibility Details

- **No DB migrations.**
- **Billing honesty (D8):** Consumer `g1-*` / OAuth sessions emit `billing: "quota-only"` -> `quotaOnly: true` -> `costUsd: null, basis: "unpriced"` in `usage_ledger`; API-key/ADC sessions emit `billing: "api"` -> `api-equivalent` USD valuation.
- **Process cleanup:** Every `agy acp` process runs inside `spawnCheckProcess`'s supervised group (`LocalRepositoryWorkloadOwnership`), guaranteeing crash-safe termination and temp-home removal.

---

## 7. Tests and Verification Commands

```sh
npm run build
npm run smoke
node --test --import ./test/setup-state.mjs --import tsx \
  test/gemini-agy-repository-provider.test.ts \
  test/gemini-sdk-repository-provider.test.ts \
  test/repository-review-local-executor.test.ts \
  test/local-inspector-serial.test.ts \
  test/workflow-local-inspector.test.ts \
  test/local-inspector-accounting.test.ts \
  test/local-inspector-repository-timeout.test.ts \
  test/gemini-llm-runner.test.ts \
  test/executable-contracts.test.ts
npm run typecheck
npm run lint
npm run konsistent
```

---

## 8. Merge and Exit Criteria

- Both `headless` (`agy acp`) and `sdk` (`@google/genai`) transports pass ordinary and large serial Local Inspector reviews end-to-end with verified `audit.jsonl.seal`.
- D5 (fallback + `actualModel`), D6 (permission allowlist), D7 (1 bounded repair turn), and D8 (quota no-retry + honest `quota-only` vs. `api` spend) are all proven by automated tests.
- `test/executable-contracts.test.ts`, `npm run build`, `npm run smoke`, `typecheck`, `lint`, `konsistent`, and Claude/Codex regression tests all pass.

---

## 9. Downstream Handoff

- **Phase 5 relies on:** Both Gemini transports being fully operational in the daemon and `dist/repository-mcp/provider.mjs`, plus stable capability/readiness checks (`locateExecutable("agy")`, `requireAgyVersion`, `geminiGenAiAuth`) so `GET /api/inspector/status` and Settings UI report exact live readiness.
- **Must not break:** Either Gemini provider adapter, Claude/Codex compatibility, or `test/executable-contracts.test.ts`.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified direct dependency on Phase 3 avoids merge conflicts in `credentials.ts` and `local-ownership.ts` and enables combined two-transport recovery and probe validation before Phase 5 UI lands.
