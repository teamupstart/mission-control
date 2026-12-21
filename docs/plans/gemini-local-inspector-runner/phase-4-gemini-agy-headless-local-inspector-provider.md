# Phase 4: Antigravity CLI (`headless` / `agy acp`) Gemini Local Inspector Provider and Live Probe

## 1. Outcome and Engineering Value

Deliver complete, production-ready end-to-end Local Inspector support for Gemini's default **`headless` transport (`agy acp --disable-telemetry`)** across ordinary and large serial reviews (including full verification of serial repository-evidence obligations), honoring D5 (account-default model fallback with `actualModel` attribution), D6 (best-effort ACP permission denial: empty `cwd`, private `--gemini-dir`, disabled client `fs`/`terminal`, `default` mode, approving only `repository` MCP tool calls), D7 (schema in prompt + strict JSON extraction + at most one bounded in-session repair turn), and D8 (strict quota-vs-capacity split + canonical 5-field `GeminiWorkloadUsage` fail-closed billing across completed and failed multi-turn runs where only `"api"` is priced while `"quota-only"` and `"unknown"` remain unpriced), wiring Phase 2's non-blocking advisory `headless` auth-failure latch (with an explicit re-auth recovery test), extending `scripts/probe-repository-providers.mjs` with `--gemini-headless` (verifying live `call_mcp_tool` permission exchange whenever Phase 1 was `DEGRADED_WITH_FALLBACK`), and running full Claude/Codex compatibility regressions.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** **Phase 3** ([phase-3-gemini-sdk-local-inspector-provider.md](phase-3-gemini-sdk-local-inspector-provider.md)) merged (transitively depends on Phases 1 and 2, including `spike-findings.md` and shared `credentials.ts` / `executor.ts` structure).
- **Phase 1 `headless` release verdict check:**
  - If `BLOCKED` in `docs/plans/gemini-local-inspector-runner/spike-findings.md` (including because `agy` was absent, below floor, or unauthenticated during Phase 1): **do not start or activate `headless`**; halt until an authenticated `agy` host completes the Phase 1 `--no-prompts` handshake/teardown measurements, commits `agy-acp-handshake-teardown.jsonl`, and updates the verdict to `PASS` or `DEGRADED_WITH_FALLBACK`.
  - If `DEGRADED_WITH_FALLBACK` (`agy-acp-handshake-teardown.jsonl` committed; `agy-acp-live-permission-exchange.jsonl` omitted because `--live` was unavailable in Phase 1): proceed using conservative defaults (deny all non-`repository` permission asks via `agyMcpCall`, log unexpected built-in `tool_call` notifications, tolerant `Resets in` regex) and **require running the opt-in live probe (`scripts/probe-repository-providers.mjs --gemini-headless`) to verify live `call_mcp_tool` permission exchange, confirm zero release-blocking built-in confinement failures per Phase 1 Section 8's confinement boundary, and verify `audit.jsonl.seal`**, recording the passing result in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true` (if a release-blocking built-in confinement failure is observed during `--gemini-headless`, update `spike-findings.md` to `headless: BLOCKED` and do not activate `headless`).
  - If `PASS` (both `agy-acp-handshake-teardown.jsonl` and `agy-acp-live-permission-exchange.jsonl` committed): proceed directly with the measured wire/auth/permission rules.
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
     - If invalid AND `!launch.signal.aborted` AND `request.deadline - Date.now() > 15_000`, run **at most one** bounded in-session repair `session/prompt` listing schema validation error path(s) (never secrets or repo content), denying all tool calls during repair, and summing its `PromptResponse.usage` into the canonical 5-field `GeminiWorkloadUsage`.
     - If still invalid, return `{ verdict: undefined, usage, providerRunId, actualModel, billing }` so `LocalPersonaWorkloadExecutor` records `persona_returned` (spent) and fails with `invalid_verdict` (triggering serial `correct` recovery where applicable).
   - **Quota, context overflow, advisory auth latch, canonical failed-turn usage telemetry, billing, and cancellation (D8):**
     - Determine `billing` via `agyBilling(session._meta?.antigravity?.tier)`: `"api"` (API-key/ADC) -> priced USD; `"quota-only"` (consumer `g1-*`/OAuth) and `"unknown"` (unclassified tier) both fail closed to unpriced USD (`quotaOnly: true`) in `reportInspectorSpend`.
     - Sum `PromptResponse.usage` across initial + repair turn via `normalizeAgyPromptUsage` into the canonical 5-field `GeminiWorkloadUsage` (`accumulatedUsage`: `{ input_tokens, output_tokens, reasoning_output_tokens, cache_read_input_tokens, cache_creation_input_tokens }`, defaulting any unreported component to `0`); whenever a failure occurs after a completed turn with usage, attach `telemetry: { usage: accumulatedUsage, actualModel, billing }` on the thrown `ProviderFailure`.
     - Detect `isAgyQuotaRefusal(text)` when `usage` is absent on `end_turn`, parse optional `Resets in <Xh><Ym><Zs>` into `resetAt` epoch ms, and throw `ProviderFailure(..., "usage_limit_reached", "token_exhausted", resetAt, telemetry)` (zero transport retries).
     - Map `stopReason === "max_tokens"` / prompt-overflow errors -> `ProviderFailure(..., "max_output_tokens", "token_exhausted", null, telemetry)` (split-eligible in serial).
     - Map `stopReason === "max_turn_requests"` -> `ProviderFailure(..., null, "turn_limit", null, telemetry)`.
     - Map 429 capacity / 503 / `RESOURCE_EXHAUSTED` -> `ProviderFailure(..., null, "retryable", null, telemetry)`.
     - Map `-32000` / auth / `GeminiInteractivePromptError` / `isGeminiUnsupportedAccountText` -> worker throws `ProviderFailure(..., "unauthenticated", "authentication", null, telemetry)` with Gemini remedies; because `gemini-agy-provider.ts` runs in the separate provider worker process, the **daemon** (`executor.ts` / `repository-review.ts`) updates Phase 2's **advisory** daemon-side auth state (`recordGeminiAuthFailure("headless", ...)` on terminal `authentication` failure; `recordGeminiAuthVerified("headless")` on terminal `completed` `PersonaWorkloadResult`) so retrying after `agy login` always invokes `agy acp` and recovers cleanly.
     - On abort/deadline/completion: send `session/cancel` (if mid-turn), bounded `session/close`, close stdin, wait for `agy` exit (letting `repository-mcp` flush `audit.jsonl.seal`), and escalate to `processLifetime.killTree` if grace expires.
4. **Coordinated activation preserved:**
   - Keep `GEMINI_LOCAL_INSPECTOR_READY = false` in `providers.ts`; exercise both `sdk` and `headless` end-to-end in automated tests and `scripts/probe-repository-providers.mjs --gemini-headless` via `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1` so Phase 5 activates both transports atomically with D3/D5 Settings UI readiness.
5. **Extend live feasibility probe (`scripts/probe-repository-providers.mjs`):**
   - Add `--gemini-headless` support to `scripts/probe-repository-providers.mjs` (alongside Phase 3's `--gemini-sdk`) exercising live `call_mcp_tool` permission exchange, ordinary + serial repository-evidence obligations, cancellation, lease cleanup, and audit seal verification alongside existing Claude and Codex checks.
6. **Comprehensive scripted-ACP and integration tests:**
   - Scripted fake `agy acp` binary driving **real** `dist/repository-mcp/server.mjs` over stdio!
   - Cover: ordinary + large serial reviews (explicitly verifying `read` byte `[offset, offset+1)`, `glob`, `verifyAbsence`, base-layer `oldRanges`, and untruncated `search` within `attemptCalls` and `INSPECTOR_UNIT_REPLY_BYTES = 16,000`), non-`repository` permission rejection (file read, shell command, foreign MCP server), D5 model fallback + `actualModel` spend attribution, D7 repair turn (recovering on turn 2, and failing spent as `invalid_verdict` when turn 2 still fails), **canonical 5-field failed-turn spend accounting after a completed turn 1** (turn 1 completes with usage -> repair turn 2 fails with quota / `max_tokens` / abort -> failed `PersonaWorkloadResult` propagates all 5 canonical usage fields, `actualModel`, and `billing`, recorded priced for `"api"` and unpriced for `"quota-only"` / `"unknown"`), D8 quota refusal with `Resets in` parsing (immediate hold, 0 retries) vs. transient 503/429 backoff (`transportWake`), `max_tokens` context overflow triggering serial binary unit split, consumer `g1-*` (`"quota-only"`) AND unclassified (`"unknown"`) unpriced spend vs. API-key (`"api"`) priced spend, **non-blocking re-auth recovery cycle** (`signed-out` failure sets advisory latch -> `resolveLocalInspectorCapability()` reports `status: "unavailable", authState: "missing", blocksExecution: false` -> next workflow attempt still invokes `agy acp` -> succeeding run calls `recordGeminiAuthVerified("headless")` -> readiness returns to `verified` / `ready` or D5 `warning`), mid-turn abort + process-group cleanup + restart checkpoint replay, and full Claude + Codex regression tests.

### Explicit non-goals
- Do **not** flip `GEMINI_LOCAL_INSPECTOR_READY = true` or modify Settings UI / `GET /api/inspector/status` (Phase 5).
- Do **not** widen `persona_review` (`repositoryAccess: "read"`) to Gemini (remains gated per D2).

---

## 4. Repository Findings and Inherited Contracts

- `src/server/llm/gemini-agy.ts` already implements `AGY_HEADLESS_ARGS`, `AGY_HEADLESS_MODE`, `AGY_HEADLESS_CLIENT_CAPABILITIES`, `refusePermission`, `offeredModels`, `thoughtLevel`, `agyRpcFailure`, and `replyText`; extract/share pure helpers rather than copy-pasting protocol logic.
- `src/server/harness/gemini/sdk.ts` already exports `agyMcpCall` and `src/server/harness/gemini/pricing.ts` exports `agyBilling`; reuse both directly.
- `test/executable-contracts.test.ts` strictly requires registering any direct `spawn` in production code.

---

## 5. Implementation Steps (Execution Order)

1. Read `docs/plans/gemini-local-inspector-runner/spike-findings.md` (Phase 1), verify `headless` is not `BLOCKED` and `agy-acp-handshake-teardown.jsonl` exists (plus `agy-acp-live-permission-exchange.jsonl` if `PASS`), and confirm exact `HOME`/Keychain env rules, `agy` minimum version floor, and MCP teardown behavior.
2. Extract any small shared ACP helpers from `src/server/llm/gemini-agy.ts` (if helpful) without changing offline `gemini-agy.ts` behavior.
3. Update `credentials.ts`, `local-ownership.ts`, `executor.ts`, and `repository-review.ts` for `headless` `agy` binary lookup, version gate, minimal auth environment, and daemon-side `recordGeminiAuthFailure("headless", ...)` / `recordGeminiAuthVerified("headless")` updates derived in the daemon from the worker's returned `PersonaWorkloadResult` (never inside the worker process).
4. Implement `runGeminiAgyRepositoryWorkload` in `src/server/workflows/persona-workload/gemini-agy-provider.ts` with canonical 5-field `GeminiWorkloadUsage` accumulation and `ProviderFailure.telemetry` propagation, and register its `spawn` call in `test/executable-contracts.test.ts`.
5. Extend `scripts/probe-repository-providers.mjs` with `--gemini-headless` (and if Phase 1 was `DEGRADED_WITH_FALLBACK`, run it against live `agy` to verify the live `call_mcp_tool` permission exchange and record results in `spike-findings.md`).
6. Build, smoke-check, and write focused unit + serial obligation + failed-turn spend + re-auth recovery + billing (`"api"` / `"quota-only"` / `"unknown"`) + Claude/Codex regression tests (`test/gemini-agy-repository-provider.test.ts`, `test/local-inspector-serial.test.ts`, `test/repository-review-local-executor.test.ts`, `test/workflow-local-inspector.test.ts`, `test/local-inspector-accounting.test.ts`).

---

## 6. Data, API, and Compatibility Details

- **No DB migrations.**
- **Billing honesty (D8):** Emits canonical 5-field `GeminiWorkloadUsage` (`input_tokens`, `output_tokens`, `reasoning_output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`) across completed and failed multi-turn runs. Consumer `g1-*` / OAuth (`"quota-only"`) AND unclassified (`"unknown"`) sessions fail closed to `quotaOnly: true` -> `costUsd: null, basis: "unpriced"` in `usage_ledger`; confirmed API-key/ADC (`"api"`) sessions record `api-equivalent` USD valuation.
- **Process cleanup:** Every `agy acp` process runs inside `spawnCheckProcess`'s supervised group (`LocalRepositoryWorkloadOwnership`), guaranteeing crash-safe termination and temp-home removal.
- **Rollout gate:** `GEMINI_LOCAL_INSPECTOR_READY` remains `false` in production until Phase 5 flips it alongside Settings readiness UI.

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

- Both `headless` and `sdk` Gemini transports pass ordinary and large serial reviews (including anchor byte reads, absence checks, base-layer `oldRanges`, and untruncated `search` within `attemptCalls` and `INSPECTOR_UNIT_REPLY_BYTES = 16,000`) with verified `audit.jsonl.seal`.
- D5 (fallback + `actualModel`), D6 (permission allowlist), D7 (1 bounded repair turn), D8 (quota no-retry + canonical 5-field fail-closed billing for `"quota-only"` and `"unknown"` vs. priced `"api"`, including failed-turn usage telemetry after a completed turn 1), and the non-blocking re-auth recovery cycle (`signed-out` latch -> retry permitted -> success clears latch) are all proven by automated tests.
- If Phase 1 marked `headless` `DEGRADED_WITH_FALLBACK`, the opt-in live probe (`scripts/probe-repository-providers.mjs --gemini-headless`) passes - explicitly verifying live `call_mcp_tool` permission exchange, confirming zero release-blocking built-in confinement failures per Phase 1 Section 8's boundary, and verifying `audit.jsonl.seal` - and its findings are recorded in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true` (any observed release-blocking built-in confinement bypass sets `headless: BLOCKED` and halts activation).
- `GEMINI_LOCAL_INSPECTOR_READY` remains `false` until Phase 5.
- `test/executable-contracts.test.ts`, `npm run build`, `npm run smoke`, `typecheck`, `lint`, `konsistent`, and Claude/Codex regression tests all pass.

---

## 9. Downstream Handoff

- **Phase 5 relies on:** Both Gemini transports being fully operational and live-verified (`PASS` in Phase 1 or passing `--gemini-sdk` and `--gemini-headless` live probes recorded in `spike-findings.md`), Phase 2's shared `resolveLocalInspectorCapability()` + Phase 4's non-blocking advisory `headless` auth-failure latch wired cleanly, and `GEMINI_LOCAL_INSPECTOR_READY` ready to flip to `true` atomically alongside Settings UI, docs, and Playwright E2E.
- **Must not break:** Either Gemini provider adapter, Claude/Codex compatibility, or `test/executable-contracts.test.ts`.

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified direct dependency on Phase 3 avoids merge conflicts in `credentials.ts` and `local-ownership.ts`.
- **Revision 3 audit (Plan Validation Repair Round 2):** Bound Phase 4 entry to Phase 1's `headless` release verdict, enforced fail-closed unpriced accounting for `billing: "unknown"`, added serial obligation exit criteria, and preserved `GEMINI_LOCAL_INSPECTOR_READY = false`.
- **Revision 4 audit (Plan Validation Repair Round 4):** Added `ProviderFailure.telemetry` propagation + failed-turn spend accounting test, non-blocking re-auth recovery test, `--gemini-headless` probe flag alignment, and `headless: BLOCKED` gate.
- **Revision 5 audit (Plan Validation Repair Round 5):** Standardized on Phase 2's canonical 5-field `GeminiWorkloadUsage`, accepted Phase 1 `DEGRADED_WITH_FALLBACK` with `agy-acp-handshake-teardown.jsonl` alone (without requiring a live permission fixture from Phase 1), and explicitly assigned live `call_mcp_tool` permission-exchange verification to Phase 4's `--gemini-headless` probe before Phase 5 activation.
- **PR #2591 Inspector review update:** Aligned live `--gemini-headless` verification with Phase 1 Section 8's release-blocking built-in confinement boundary (blocking activation if a built-in bypasses `repository-mcp` / `<workloadRoot>` confinement) and unified daemon auth-state calls onto Phase 2's shared `recordGeminiAuthFailure` / `recordGeminiAuthVerified` helpers.
