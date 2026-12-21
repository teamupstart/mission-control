# Phase 1: Gemini Repository Feasibility Spike and Contract Fixtures

## 1. Outcome and Engineering Value

Replace the four unverified runtime assumptions in [plan.md](plan.md#4-proven-behavior-vs-assumptions) with measured evidence, redacted fixtures, and automated contract tests before production Gemini Local Inspector adapters are written in Phases 3 and 4. This guarantees that both `sdk` (`@google/genai`) and `headless` (`agy acp`) adapters are engineered against actual wire behavior rather than guesses.

---

## 2. Entry Criteria and Direct Dependencies

- **Direct prerequisites:** Planning session PR merged (publishes [plan.md](plan.md), [phased-plan.md](phased-plan.md), and this file).
- **Concurrency:** Fully independent of Phase 2; touches only `scripts/`, `test/fixtures/gemini-repository-review/`, `test/`, and `docs/plans/gemini-local-inspector-runner/spike-findings.md`.
- **Target repository:** `mission-control` (default).

---

## 3. Scope and Explicit Non-Goals

### In scope
1. Create an opt-in standalone probe script `scripts/probe-gemini-repository-review.mjs` that exercises:
   - **Antigravity CLI (`agy acp --disable-telemetry`):**
     - Auth under a private `--gemini-dir` when `HOME` is rewritten to an isolated temp dir vs. when `HOME` stays the real user home (macOS Keychain check).
     - `session/new` with stdio `repository` MCP (`dist/repository-mcp/server.mjs` via `env -i`), confirming tool discovery and exact `session/request_permission` payload for `call_mcp_tool { ServerName: "repository", ToolName, Arguments }`.
     - Which built-in tools (if any) execute in `default` mode without `session/request_permission` under empty `cwd` + private `--gemini-dir`, and confirming that out-of-workspace file reads and shell commands ask permission and fail when answered `reject_once`.
     - `session/close` + stdin EOF teardown timing to confirm `dist/repository-mcp/server.mjs` drains and atomically writes `audit.jsonl.seal` before the provider exits.
     - Whether `agy acp` (installed `1.6.1`) exposes any native JSON Schema output parameter, and recording `_meta.antigravity.tier` and quota-refusal `Resets in ...` text shape if observed.
   - **Gen AI SDK (`@google/genai` `3.6.1` + `@modelcontextprotocol/sdk/client`):**
     - Localhost mock HTTP endpoint verifying `@google/genai`'s exact serialized request wire shape when passing `tools: [{ functionDeclarations }]` alongside `responseMimeType: "application/json"` + `responseJsonSchema` (using `providerJsonSchema(InspectorWorkloadProviderResultSchema)` and `providerJsonSchema(InspectorUnitProviderResultSchema)`).
     - Verifying whether `strictify`'s JSON Schema features (`type: ["integer", "null"]`, `additionalProperties: false`, `const`, `minLength`, `maxItems`) serialize cleanly through `@google/genai` or need a Gemini-safe projection helper, plus verifying `thinkingConfig` serialization.
     - Verifying `esbuild` bundling (`npm run build:repository-mcp`) can bundle `@google/genai` and `@modelcontextprotocol/sdk/client` cleanly without runtime/CJS errors (measured via a scratch dry-run or standalone probe bundle check without modifying production `src/repository-mcp/provider.ts`).
2. Save redacted JSONL/JSON recordings in `test/fixtures/gemini-repository-review/` (zero secrets, tokens, emails, or real user paths).
3. Record exact measurements and engineering prescriptions in `docs/plans/gemini-local-inspector-runner/spike-findings.md` (mirroring the proven pattern of `docs/plans/gemini-antigravity-migration/spike-findings.md`).
4. Add contract tests in `test/gemini-repository-review-contract.test.ts` pinning the recorded fixture shapes so Phases 3 and 4 build against verified contracts.

### Explicit non-goals
- Do **not** modify production runtime files under `src/shared/` or `src/server/` (those belong to Phases 2, 3, and 4).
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
   - Support flags `--no-prompts` (zero token spend: tests `agy` auth/HOME isolation, `session/new` MCP startup, `session/close` + `.seal` teardown, `@google/genai` localhost HTTP request inspection, and `esbuild` bundling probe) and `--live` (opt-in live verification against signed-in `agy` and/or `GEMINI_API_KEY` if explicitly invoked by an operator).
   - Ensure every temp directory is created via `mkdtemp(join(tmpdir(), ...))` and cleaned up in `finally`.
   - Scrub all outputs through `scrubSecrets` before writing any fixture file.
2. **Run the probe locally (`--no-prompts`, and targeted live check only if authorized/needed):**
   - Measure all 4 assumption groups from `plan.md` Section 4:
     1. `agy acp` Keychain auth with confined `HOME` vs. real `HOME` + private `--gemini-dir`.
     2. `agy acp` `default`-mode built-in behavior and `call_mcp_tool` permission payload for `repository`.
     3. `agy acp` stdio MCP teardown timing and `audit.jsonl.seal` verification.
     4. `@google/genai` `tools` + `responseJsonSchema` + `strictify` schema compatibility + `thinkingConfig` + `esbuild` bundling check.
3. **Commit redacted fixtures in `test/fixtures/gemini-repository-review/`:**
   - Redacted ACP session handshake / `call_mcp_tool` permission / `session/close` recording.
   - Redacted `@google/genai` request/response fixture verifying `functionDeclarations` + `responseJsonSchema` envelope.
4. **Write `docs/plans/gemini-local-inspector-runner/spike-findings.md`:**
   - Document each measured question with `M` (measured), `E` (exploration), or `D` (documented) tags.
   - State concrete prescriptions for Phase 3 (`sdk`: single-stage vs. two-stage `responseJsonSchema`, any schema projection needed, `thinkingConfig` effort mapping) and Phase 4 (`headless`: exact `HOME` / Keychain env rule, confirmed minimum `agy` version floor, exact `call_mcp_tool` permission matching, any built-in tools observed in `default` mode).
5. **Add `test/gemini-repository-review-contract.test.ts`:**
   - Offline `node:test` + `node:assert/strict` tests pinning the committed fixture schemas and verifying that `providerJsonSchema(InspectorWorkloadProviderResultSchema)` and `providerJsonSchema(InspectorUnitProviderResultSchema)` pass whatever schema-compatibility predicate Phase 1 verified for `@google/genai`.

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

## 8. Merge and Exit Criteria

- `scripts/probe-gemini-repository-review.mjs` runs cleanly offline (`--no-prompts`) without spending model tokens.
- `docs/plans/gemini-local-inspector-runner/spike-findings.md` explicitly resolves every unproven item listed in `plan.md` Section 4 with concrete prescriptions for Phases 3 and 4.
- Redacted fixtures in `test/fixtures/gemini-repository-review/` contain zero secrets or operator data.
- `test/gemini-repository-review-contract.test.ts`, doc-link check, `typecheck`, `lint`, and `konsistent` all pass.

---

## 9. Downstream Handoff

- **Phase 3 consumes:** `@google/genai` `tools` + `responseJsonSchema` mode (single-stage vs. two-stage), schema projection rules for `strictify` + `RepositoryOperationSchemas`, `thinkingConfig` effort mapping, and `esbuild` bundling confirmation.
- **Phase 4 consumes:** Exact `agy acp` `HOME` / Keychain / `--gemini-dir` env requirements, confirmed minimum `agy` version floor, exact `call_mcp_tool` permission payload for `repository`, built-in tool observations in `default` mode, and `session/close` -> `audit.jsonl.seal` teardown behavior.
- **Must not change without updating fixtures:** Redacted fixture files pinned by `test/gemini-repository-review-contract.test.ts` (record new versioned fixtures rather than silently mutating historical ones).

---

## 10. Cross-Phase Audit Record

- **Initial audit (plan revision 2):** Verified complete file-set disjointness with Phase 2 (Wave 1 concurrency valid). Confirmed all four assumption groups from `plan.md` Section 4 map to concrete measurements and handoffs to Phases 3 and 4.
