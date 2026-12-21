# Phase 1: Gemini Repository Feasibility Spike and Contract Fixtures

## 1. Outcome and Engineering Value

Replace the Phase-1-owned wire, protocol, auth, and bundling assumptions in [plan.md](plan.md#4-proven-behavior-vs-assumptions) with measured evidence, redacted fixtures, automated contract tests, and strict per-transport release verdicts (`PASS`, `DEGRADED_WITH_FALLBACK`, or `BLOCKED`) before production Gemini Local Inspector adapters are written in Phases 3 and 4. Full serial repository-evidence obligation testing (`read` byte `[offset, offset+1)`, `glob`, `verifyAbsence`, base-layer `oldRanges`, untruncated `search` within `attemptCalls` and `INSPECTOR_UNIT_REPLY_BYTES`) is explicitly owned by Phases 3 and 4, with an optional `--live` single-unit sanity check included here when live credentials are available.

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
   - **Opt-in live checks (`--live`, when credentials/login are present):**
     - `agy acp`: `call_mcp_tool { ServerName: "repository", ToolName, Arguments }` permission payload in `default` mode, which built-ins execute without `session/request_permission` under empty `cwd` + private `--gemini-dir`, out-of-workspace read / shell denial via `reject_once`, exact `Resets in ...` text shape if observed, native JSON Schema field check, and a single-unit serial sanity check.
     - `@google/genai`: whether live Gemini 2.5 / 3.x models accept `tools: [{ functionDeclarations }]` simultaneously with `responseMimeType: "application/json"` + `responseJsonSchema` or require two-stage finalization, plus a single-unit serial sanity check.
2. Save redacted JSONL/JSON recordings in `test/fixtures/gemini-repository-review/` (zero secrets, tokens, emails, or real user paths):
   - Mandatory SDK request/response fixture (`sdk-function-declarations-and-schema.json`).
   - ACP handshake / `session/new` / `session/close` / `.seal` fixture (`agy-acp-handshake-teardown.jsonl`) - **mandatory whenever `headless` verdict is `PASS` or `DEGRADED_WITH_FALLBACK`**; omitted only when `spike-findings.md` explicitly records `headless: BLOCKED` (which halts Phase 4 until an authenticated `agy` host captures the fixture and updates the verdict).
3. Record exact measurements, strict per-transport release verdicts (`PASS`, `DEGRADED_WITH_FALLBACK`, or `BLOCKED`), and concrete engineering prescriptions in `docs/plans/gemini-local-inspector-runner/spike-findings.md` (mirroring `docs/plans/gemini-antigravity-migration/spike-findings.md`).
4. Add contract tests in `test/gemini-repository-review-contract.test.ts` pinning the recorded SDK fixture shapes, pinning the ACP fixture shapes whenever `headless` is not `BLOCKED` (and asserting `spike-findings.md` declares `headless: BLOCKED` if ACP fixtures are absent), and verifying the Gemini schema-compatibility predicate.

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
   - Implement `--no-prompts` (default mandatory offline checks) and `--live` (opt-in live checks).
   - Ensure every temp directory is created via `mkdtemp(join(tmpdir(), ...))` and cleaned up in `finally`.
   - Scrub all outputs through `scrubSecrets` before writing any fixture file.
2. **Run the probe locally (`--no-prompts` mandatory; `--live` when local login/API key is available):**
   - Measure all Phase-1-owned assumptions from `plan.md` Section 4 and classify each transport (`sdk` and `headless`) with an explicit verdict (`PASS`, `DEGRADED_WITH_FALLBACK`, or `BLOCKED`).
3. **Commit redacted fixtures in `test/fixtures/gemini-repository-review/`:**
   - Mandatory `@google/genai` request/response fixture verifying `functionDeclarations` + `responseJsonSchema` envelope.
   - Redacted ACP session handshake / `call_mcp_tool` permission / `session/close` recording (mandatory for `headless: PASS` or `DEGRADED_WITH_FALLBACK`).
4. **Write `docs/plans/gemini-local-inspector-runner/spike-findings.md`:**
   - Tag every finding `M` (measured), `E` (exploration), `D` (documented), or `UNVERIFIED_LIVE` (live check unavailable in this environment).
   - Record the mandatory **Per-Transport Release Gate Table** (`sdk` verdict + `headless` verdict) and concrete prescriptions for Phases 3 and 4.
5. **Add `test/gemini-repository-review-contract.test.ts`:**
   - Offline `node:test` + `node:assert/strict` tests pinning the committed fixture schemas (enforcing the exact ACP fixture presence rule tied to the `headless` verdict in `spike-findings.md`) and verifying that `providerJsonSchema(InspectorWorkloadProviderResultSchema)` and `providerJsonSchema(InspectorUnitProviderResultSchema)` pass the verified Gemini schema-compatibility predicate.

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
- Redacted fixtures in `test/fixtures/gemini-repository-review/` contain zero secrets or operator data (SDK fixture mandatory; ACP fixture mandatory unless `headless: BLOCKED`).
- `test/gemini-repository-review-contract.test.ts`, doc-link check, `typecheck`, `lint`, and `konsistent` all pass.

### Per-transport release gate governing Phases 3, 4, and 5
- **Gen AI SDK (`sdk`, gates Phase 3 and Phase 5 activation):**
  - `BLOCKED` (stops Phase 3): `build:repository-mcp` bundling fails or `@google/genai` cannot serialize `RepositoryOperationSchemas` / verdict schemas even after sanitization -> revise SDK design before Phase 3 proceeds.
  - `DEGRADED_WITH_FALLBACK` (releases Phase 3 with explicit fallback + pre-activation live gate): live `GEMINI_API_KEY` check was unavailable or live models reject combined `tools` + `responseJsonSchema` -> Phase 3 **must** implement the guaranteed-safe two-stage finalization path (tool turns without `responseJsonSchema`, then one schema-enforced finalization turn with no tools) **AND** a passing live run of `scripts/probe-repository-providers.mjs --gemini-sdk` must be recorded in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true`.
  - `PASS`: live check confirmed combined `tools` + `responseJsonSchema` on Gemini 2.5 + 3.x models -> Phase 3 may use direct single-stage mode and `sdk` is live-verified for Phase 5.
- **Antigravity CLI (`headless`, gates Phase 4 and Phase 5 activation):**
  - `BLOCKED` (stops Phase 4 from starting or activating `headless`): applies whenever **any** of the following holds: (a) `agy` binary is absent or below the minimum version on the spike host, (b) `agy` is unauthenticated (`-32000 Authentication required` / interactive login prompt) so `HOME`/Keychain posture and `audit.jsonl.seal` teardown could not be measured and no redacted ACP fixture could be captured, (c) `agy acp` cannot authenticate under any non-leaking `HOME` + private `--gemini-dir` posture, (d) `session/close` + EOF fails to flush `audit.jsonl.seal`, or (e) `agy` refuses `repository` MCP `call_mcp_tool` in `default` mode. Phase 4 remains blocked until an authenticated `agy` host resolves the blocker, captures redacted ACP fixtures, and updates `spike-findings.md` to `PASS` or `DEGRADED_WITH_FALLBACK`. (Phase 3 `sdk` is independent and may still proceed.)
  - `DEGRADED_WITH_FALLBACK` (requires passing `--no-prompts` handshake + `audit.jsonl.seal` teardown + committed ACP fixture, when live prompt checks for `default`-mode built-ins or `Resets in ...` wording were `UNVERIFIED_LIVE`): Phase 4 may implement using conservative defaults (deny every non-`repository` permission ask, log unexpected built-in `tool_call` notifications, tolerant `Resets in` regex) **AND** a passing live run of `scripts/probe-repository-providers.mjs --gemini-headless` must be recorded in `spike-findings.md` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true`.
  - `PASS`: all `agy acp` wire, auth, confinement, and teardown checks verified and redacted ACP fixtures committed.

---

## 9. Downstream Handoff

- **Phase 3 consumes:** `sdk` release verdict (`PASS` vs. `DEGRADED_WITH_FALLBACK`), schema sanitizer rules, `thinkingConfig` effort mapping, and bundling confirmation. Phase 3 owns full `sdk` serial repository-evidence obligation verification, failed-turn spend telemetry, and `scripts/probe-repository-providers.mjs --gemini-sdk`.
- **Phase 4 consumes:** `headless` release verdict (`PASS` vs. `DEGRADED_WITH_FALLBACK`; blocked if `BLOCKED`), `agy acp` `HOME`/Keychain/`--gemini-dir` env rules, confirmed minimum `agy` version floor, `call_mcp_tool` permission payload, built-in observations, `session/close` -> `audit.jsonl.seal` teardown behavior, and redacted ACP fixtures. Phase 4 owns full `headless` serial repository-evidence obligation verification, failed-turn spend telemetry, and `scripts/probe-repository-providers.mjs --gemini-headless`.
- **Phase 5 consumes:** `spike-findings.md` confirmation that BOTH `sdk` and `headless` have recorded live verification (`PASS` in Phase 1 or passing Phase 3/4 live probe) before flipping `GEMINI_LOCAL_INSPECTOR_READY = true`.
- **Must not change without updating fixtures:** Redacted fixture files pinned by `test/gemini-repository-review-contract.test.ts` (record new versioned fixtures rather than silently mutating historical ones).

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified complete file-set disjointness with Phase 2 (Wave 1 concurrency valid).
- **Revision 3 audit (Plan Validation Repair Round 2):** Explicitly assigned serial repository-evidence obligation testing to Phases 3 and 4 and added per-transport release verdicts (`PASS` / `DEGRADED_WITH_FALLBACK` / `BLOCKED`).
- **Revision 4 audit (Plan Validation Repair Round 4):** Closed the Phase 1 `headless` gap by explicitly mandating `headless: BLOCKED` (halting Phase 4) whenever `agy` is absent, outdated, or unauthenticated (`-32000`) such that handshake/teardown and redacted ACP fixtures cannot be captured; added symmetric pre-activation live verification (`--gemini-sdk`) for `sdk: DEGRADED_WITH_FALLBACK` before Phase 5 flips `GEMINI_LOCAL_INSPECTOR_READY = true`.
