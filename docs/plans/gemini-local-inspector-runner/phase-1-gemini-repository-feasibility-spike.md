# Phase 1: Gemini Repository Feasibility Spike and Contract Fixtures

## 1. Outcome and Engineering Value

Replace the Phase-1-owned wire, protocol, auth, and bundling assumptions in [plan.md](plan.md#4-proven-behavior-vs-assumptions) with measured evidence, distinct mandatory offline vs. conditional live redacted fixtures, automated contract tests, and strict per-transport release verdicts (`PASS`, `DEGRADED_WITH_FALLBACK`, or `BLOCKED`) before production Gemini Local Inspector adapters are written in Phases 3 and 4. Full serial repository-evidence obligation testing (`read` byte `[offset, offset+1)`, `glob`, `verifyAbsence`, base-layer `oldRanges`, untruncated `search` within `attemptCalls` and `INSPECTOR_UNIT_REPLY_BYTES`) is explicitly owned by Phases 3 and 4, with an optional `--live` single-unit sanity check included here when live credentials are available.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** Planning session PR merged (publishes [plan.md](plan.md), [phased-plan.md](phased-plan.md), and this file).
- **Concurrency:** Fully independent of Phase 2; touches only `scripts/`, `test/fixtures/gemini-repository-review/`, `test/`, and `docs/plans/gemini-local-inspector-runner/spike-findings.md`.
- **Target repository:** `mission-control` (default).

---

## 3. Scope and Explicit Non-Goals

### In scope
1. Create an opt-in standalone probe script `scripts/probe-gemini-repository-review.mjs` supporting `--no-prompts` (mandatory zero-token offline gate) and `--live` (opt-in live verification when signed-in `agy` and/or `GEMINI_API_KEY` are available):
   - **Mandatory offline checks (`--no-prompts`, zero model tokens):**
     - `esbuild` bundling dry-run confirming `build:repository-mcp` bundles `@google/genai` `3.6.1` and `@modelcontextprotocol/sdk/client` `1.31.0` cleanly without runtime/CJS issues (without modifying production `src/repository-mcp/provider.ts`).
     - Localhost mock HTTP endpoint verifying `@google/genai` `3.6.1`'s exact serialized request wire shape for `tools: [{ functionDeclarations }]`, `responseMimeType: "application/json"` + `responseJsonSchema` (using `providerJsonSchema(InspectorWorkloadProviderResultSchema)` and `providerJsonSchema(InspectorUnitProviderResultSchema)`), `strictify` keyword compatibility, and `thinkingConfig` serialization.
     - `agy acp --disable-telemetry` handshake & teardown check: probe `locateExecutable("agy")` + `requireAgyVersion`; when `agy` (`1.6.1`+) is installed and authenticated, execute `initialize` + `session/new` with stdio `dist/repository-mcp/server.mjs` (`env -i`) + `session/close` + stdin EOF (zero prompts sent), measuring `HOME` vs. private `--gemini-dir` Keychain posture, `_meta.antigravity.tier`, and atomic `audit.jsonl.seal` flush before exit. When `agy` is absent, below floor, or unauthenticated (`-32000`), record the exact diagnostic and explicitly mark `headless: BLOCKED` (never skip silently or mark `PASS`).
   - **Conditional opt-in live checks (`--live`, when credentials/login and quota are present):**
     - `agy acp`: live `call_mcp_tool { ServerName: "repository", ToolName, Arguments }` permission payload in `default` mode, which built-ins execute without `session/request_permission` under empty `cwd` + private `--gemini-dir` (explicitly verifying whether any built-in can bypass `repository-mcp` / workspace confinement without asking permission or despite `reject_once`), out-of-workspace read / shell denial via `reject_once`, exact `Resets in ...` text shape if observed, native JSON Schema field check, and a single-unit serial sanity check.
     - `@google/genai`: whether live Gemini 2.5 / 3.x models accept `tools: [{ functionDeclarations }]` simultaneously with `responseMimeType: "application/json"` + `responseJsonSchema` or require two-stage finalization, plus a single-unit serial sanity check.
2. Save redacted JSONL/JSON recordings in `test/fixtures/gemini-repository-review/` (zero secrets, tokens, emails, or real user paths), keeping offline handshake fixtures strictly distinct from conditional live permission fixtures:
   - **Mandatory offline SDK fixture:** `sdk-function-declarations-and-schema.json` (always committed).
   - **Mandatory `--no-prompts` ACP handshake/teardown fixture:** `agy-acp-handshake-teardown.jsonl` (`initialize` + `session/new` + `_meta.antigravity.tier` + `session/close` + `audit.jsonl.seal`, zero prompts) - **mandatory whenever `headless` verdict is `PASS` or `DEGRADED_WITH_FALLBACK`**; omitted only when `spike-findings.md` explicitly records `headless: BLOCKED`.
   - **Conditional `--live` ACP permission-exchange fixture:** `agy-acp-live-permission-exchange.jsonl` (recording the live `call_mcp_tool` permission request/approval and built-in tool notifications) - **mandatory ONLY when `headless` verdict is `PASS`**; omitted when `--live` prompt checks are unavailable (`headless: DEGRADED_WITH_FALLBACK`), in which case live `call_mcp_tool` permission verification is explicitly handed off to Phase 4's `scripts/probe-repository-providers.mjs --gemini-headless` before Phase 5 activation.
3. Record exact measurements, strict per-transport release verdicts (`PASS`, `DEGRADED_WITH_FALLBACK`, or `BLOCKED`), and concrete engineering prescriptions in `docs/plans/gemini-local-inspector-runner/spike-findings.md` (mirroring `docs/plans/gemini-antigravity-migration/spike-findings.md`).
4. Add contract tests in `test/gemini-repository-review-contract.test.ts` enforcing:
   - `sdk-function-declarations-and-schema.json` is always present and valid, and the Gemini schema-compatibility predicate passes.
   - `agy-acp-handshake-teardown.jsonl` is present and valid whenever `spike-findings.md` records `headless: PASS` or `headless: DEGRADED_WITH_FALLBACK` (and asserts `headless: BLOCKED` if absent).
   - `agy-acp-live-permission-exchange.jsonl` is present and valid whenever `spike-findings.md` records `headless: PASS` (and asserts `headless` is `DEGRADED_WITH_FALLBACK` or `BLOCKED` if absent).

### Explicit non-goals
- Do **not** modify production runtime files under `src/shared/` or `src/server/` (those belong to Phases 2, 3, and 4).
- Do **not** claim Phase 1 completes full serial repository-evidence obligation coverage across all unit types (that is explicitly verified by Phases 3 and 4 against real `dist/repository-mcp/server.mjs`).
- Do **not** commit live credentials, operator data, or unredacted transcripts.
- Do **not** spend real model tokens in automated tests (`test/` must run offline against the committed redacted fixtures and localhost HTTP doubles).

---

## 4. Repository Findings and Inherited Contracts

- Existing probe patterns to follow:
  - `scripts/probe-antigravity.ts` and `docs/plans/gemini-antigravity-migration/spike-findings.md` (recorded `agy 1.5.28` ACP shapes).
  - `scripts/probe-repository-providers.mjs` (localhost HTTP fixture server + real `dist/repository-mcp/server.mjs` + `audit.jsonl.seal` check).
- Existing schemas to test against `@google/genai`:
  - `providerJsonSchema(InspectorWorkloadProviderResultSchema)` and `providerJsonSchema(InspectorUnitProviderResultSchema)` from `src/shared/repository-access.ts` and `src/server/llm/json-schema.ts`.
  - `RepositoryOperationSchemas` + `repositoryReadSchema` from `src/shared/repository-access.ts`.
- Executable resolution must use `initializeExecutableEnvironment()` and `locateExecutable("agy")` / `locateExecutable("git")` (never `which`).

---

## 5. Implementation Steps (Execution Order)

1. **Create `scripts/probe-gemini-repository-review.mjs`:**
   - Implement `--no-prompts` (default mandatory offline checks) and `--live` (conditional opt-in live checks).
   - Ensure every temp directory is created via `mkdtemp(join(tmpdir(), ...))` and cleaned up in `finally`.
   - Scrub all outputs through `scrubSecrets` before writing any fixture file.
2. **Run the probe locally (`--no-prompts` mandatory; `--live` when local login/API key is available):**
   - Measure all Phase-1-owned assumptions from `plan.md` Section 4 and classify each transport (`sdk` and `headless`) with an explicit verdict (`PASS`, `DEGRADED_WITH_FALLBACK`, or `BLOCKED`).
3. **Commit redacted fixtures in `test/fixtures/gemini-repository-review/`:**
   - `sdk-function-declarations-and-schema.json` (always mandatory).
   - `agy-acp-handshake-teardown.jsonl` (`--no-prompts` handshake, `session/new`, `_meta.antigravity.tier`, `session/close`, `.seal` - mandatory for `headless: PASS` or `headless: DEGRADED_WITH_FALLBACK`).
   - `agy-acp-live-permission-exchange.jsonl` (`--live` `call_mcp_tool` permission exchange and built-in observations - conditional on `--live` availability; mandatory ONLY for `headless: PASS`).
4. **Write `docs/plans/gemini-local-inspector-runner/spike-findings.md`:**
   - Tag every finding `M` (measured), `E` (exploration), `D` (documented), or `UNVERIFIED_LIVE` (live check unavailable in this environment).
   - Record the mandatory **Per-Transport Release Gate Table** (`sdk` verdict + `headless` verdict) and concrete prescriptions for Phases 3, 4, and 5.
5. **Add `test/gemini-repository-review-contract.test.ts`:**
   - Offline `node:test` + `node:assert/strict` tests enforcing the exact fixture presence and schema rules tied to `sdk` and `headless` verdicts in `spike-findings.md`.

---

## 6. Data, API, and Compatibility Details

- No persisted database tables, wire schemas, or public HTTP routes change in Phase 1.
- Ensure `scripts/check-doc-links.mjs` passes for all new Markdown links in `docs/plans/gemini-local-inspector-runner/spike-findings.md`.
- Remember `AGENTS.md`: never use em dashes in project prose; in `test/`, use `tempDir` from `test/temp-root.mjs` (never bare `tmpdir()`), `node:test`, and `node:assert/strict`.

---

## 7. Tests and Verification Commands

```sh
npm run build:repository-mcp
node --import tsx scripts/probe-gemini-repository-review.mjs --no-prompts
node --test --import ./test/setup-state.mjs --import tsx test/gemini-repository-review-contract.test.ts
node scripts/check-doc-links.mjs
npm run typecheck
npm run lint
npm run konsistent
```

---

## 8. Merge, Exit Criteria, and Downstream Release Gate

### Mandatory Phase 1 merge criteria
- `scripts/probe-gemini-repository-review.mjs --no-prompts` passes offline with zero model tokens spent (bundling dry-run, `@google/genai` localhost HTTP serialization, and `agy` handshake/teardown verdict check).
- `docs/plans/gemini-local-inspector-runner/spike-findings.md` explicitly records every Phase-1-owned assumption from `plan.md` Section 4 with a clear per-transport verdict (`PASS`, `DEGRADED_WITH_FALLBACK`, or `BLOCKED`).
- Redacted fixtures in `test/fixtures/gemini-repository-review/` contain zero secrets or operator data and match the verdict rules (`sdk-function-declarations-and-schema.json` always; `agy-acp-handshake-teardown.jsonl` for `headless: PASS` or `DEGRADED_WITH_FALLBACK`; `agy-acp-live-permission-exchange.jsonl` for `headless: PASS`).
- `test/gemini-repository-review-contract.test.ts`, doc-link check, `typecheck`, `lint`, and `konsistent` all pass.

### Per-transport release gate governing Phases 3, 4, and 5
- **Gen AI SDK (`sdk`, gates Phase 3 and Phase 5 activation):**
  - `BLOCKED` (stops Phase 3): `build:repository-mcp` bundling fails or `@google/genai` cannot serialize `RepositoryOperationSchemas` / verdict schemas even after sanitization -> revise SDK design before Phase 3 proceeds.
  - `DEGRADED_WITH_FALLBACK` (releases Phase 3 with explicit fallback + pre-activation live gate): live `GEMINI_API_KEY` check was unavailable or live models reject combined `tools` + `responseJsonSchema` -> Phase 3 **must** implement the guaranteed-safe two-stage finalization path (tool turns without `responseJsonSchema`, then one schema-enforced finalization turn with no tools) **AND** a passing live run of `scripts/probe-repository-providers.mjs --gemini-sdk` must be recorded in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true`.
  - `PASS`: live check confirmed combined `tools` + `responseJsonSchema` on Gemini 2.5 + 3.x models -> Phase 3 may use direct single-stage mode and `sdk` is live-verified for Phase 5.
- **Antigravity CLI (`headless`, gates Phase 4 and Phase 5 activation):**
  - **Built-in confinement boundary (D6 vs. `plan.md` Section 8.1):**
    - *Acceptable (non-blocking) built-ins:* `agy`'s internal metadata/schema reads strictly inside `<workloadRoot>/agy-gemini-dir` (e.g., generated `<gemini-dir>/antigravity-cli/mcp/repository/*.json`) or the empty `<workloadRoot>/provider` `cwd`, and non-mutating internal bookkeeping tools that neither read/write outside `<workloadRoot>`, access the target repository bypassing `repository-mcp`, run shell commands, nor make outbound network requests.
    - *Release-blocking confinement failures:* any built-in tool observed executing **without** a `session/request_permission` prompt (or continuing after `reject_once`) that can (i) read or list files outside `<workloadRoot>` (including the target repository worktree or operator home files, bypassing `repository-mcp`, `INSPECTOR_DENY_PATHS`, or secret scrubbing), (ii) write or modify files outside `<workloadRoot>`, (iii) execute shell commands, or (iv) perform outbound web/network fetches.
  - `BLOCKED` (stops Phase 4 from starting or activating `headless`): applies whenever **any** of the following holds: (a) `agy` binary is absent or below the minimum version on the spike host, (b) `agy` is unauthenticated (`-32000 Authentication required` / interactive login prompt) so `HOME`/Keychain posture and `audit.jsonl.seal` teardown could not be measured and `agy-acp-handshake-teardown.jsonl` could not be captured, (c) `agy acp` cannot authenticate under any non-leaking `HOME` + private `--gemini-dir` posture, (d) `session/close` + EOF fails to flush `audit.jsonl.seal`, (e) `--live` was run and `agy` refused `repository` MCP `call_mcp_tool` in `default` mode, or (f) `--live` observed any release-blocking built-in confinement failure defined above. Phase 4 remains blocked until an authenticated `agy` host resolves the blocker (and for confinement failures, a revised isolation/allowlist mechanism or `agy` build closes the bypass), captures the required fixtures, and updates `spike-findings.md` to `PASS` or `DEGRADED_WITH_FALLBACK`. (Phase 3 `sdk` is independent and may still proceed.)
  - `DEGRADED_WITH_FALLBACK` (requires passing `--no-prompts` handshake + `audit.jsonl.seal` teardown + committed `agy-acp-handshake-teardown.jsonl`, while `--live` prompt checks for `call_mcp_tool` permission exchange, `default`-mode built-ins, and `Resets in ...` wording were `UNVERIFIED_LIVE` and `agy-acp-live-permission-exchange.jsonl` is absent): Phase 4 may implement using conservative defaults (deny every non-`repository` permission ask via `agyMcpCall`, log unexpected built-in `tool_call` notifications, tolerant `Resets in` regex) **AND** Phase 4 MUST run `scripts/probe-repository-providers.mjs --gemini-headless` against live `agy`, verify the live `call_mcp_tool` permission exchange, confirm zero release-blocking built-in confinement failures per the boundary above, and verify `audit.jsonl.seal`, recording the result in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true` (any observed release-blocking confinement failure blocks Phase 5 `headless` activation).
  - `PASS`: all `--no-prompts` and `--live` `agy acp` wire, auth, `call_mcp_tool` permission-exchange, confinement (zero release-blocking built-in bypasses), and teardown checks verified with both `agy-acp-handshake-teardown.jsonl` and `agy-acp-live-permission-exchange.jsonl` committed.

---

## 9. Downstream Handoff

- **Phase 3 consumes:** `sdk` release verdict (`PASS` vs. `DEGRADED_WITH_FALLBACK`), `sdk-function-declarations-and-schema.json`, schema sanitizer rules, `thinkingConfig` effort mapping, and bundling confirmation. Phase 3 owns full `sdk` serial repository-evidence obligation verification, failed-turn spend telemetry, and `scripts/probe-repository-providers.mjs --gemini-sdk`.
- **Phase 4 consumes:** `headless` release verdict (`PASS` vs. `DEGRADED_WITH_FALLBACK`; blocked if `BLOCKED`), `agy-acp-handshake-teardown.jsonl` (mandatory), `agy-acp-live-permission-exchange.jsonl` (when `PASS`; if absent under `DEGRADED_WITH_FALLBACK`, Phase 4 owns live `call_mcp_tool` permission-exchange verification via `--gemini-headless` before Phase 5 activation), `HOME`/Keychain/`--gemini-dir` env rules, minimum `agy` version floor, and teardown behavior. Phase 4 owns full `headless` serial repository-evidence obligation verification and failed-turn spend telemetry.
- **Phase 5 consumes:** `spike-findings.md` confirmation that BOTH `sdk` and `headless` have recorded live verification (`PASS` in Phase 1 or passing Phase 3/4 live probes) before flipping `GEMINI_LOCAL_INSPECTOR_READY = true`.
- **Must not change without updating fixtures:** Redacted fixture files pinned by `test/gemini-repository-review-contract.test.ts` (record new versioned fixtures rather than silently mutating historical ones).

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified complete file-set disjointness with Phase 2 (Wave 1 concurrency valid).
- **Revision 3 audit (Plan Validation Repair Round 2):** Explicitly assigned serial repository-evidence obligation testing to Phases 3 and 4 and added per-transport release verdicts.
- **Revision 4 audit (Plan Validation Repair Round 4):** Mandated `headless: BLOCKED` when `agy` is absent, outdated, or unauthenticated (`-32000`) and added symmetric pre-activation live verification (`--gemini-sdk`) for `sdk: DEGRADED_WITH_FALLBACK`.
- **Revision 5 audit (Plan Validation Repair Round 5):** Separated mandatory `--no-prompts` `agy-acp-handshake-teardown.jsonl` (required for `PASS` and `DEGRADED_WITH_FALLBACK`) from conditional `--live` `agy-acp-live-permission-exchange.jsonl` (required only for `PASS`), aligning `test/gemini-repository-review-contract.test.ts` and explicitly handing off live `call_mcp_tool` permission-exchange verification to Phase 4 (`--gemini-headless`) when Phase 1 records `headless: DEGRADED_WITH_FALLBACK`.
- **PR #2591 Inspector review update:** Added explicit acceptable vs. release-blocking built-in confinement criteria to the `headless` release gate (criterion (f)) so any built-in tool bypassing `repository-mcp` / `<workloadRoot>` confinement without permission blocks `headless` release and activation.
