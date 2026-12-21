# Gemini as a Local Inspector Runner - Phased Implementation Index

## 1. Source Plan and Recorded Decisions

- **Source plan:** [plan.md](plan.md) (`gemini-local-inspector-runner`, repository storage mode, `commitPlanHtml: false`).
- **Incorporated operator selections:**
  - **D1:** Support both Antigravity CLI (`headless`, `agy acp`) and Gen AI SDK (`sdk`, `@google/genai`).
  - **D2:** Local Inspector first (ordinary + serial unit reviews); repository-reading Personas (`repositoryAccess: "read"`) remain explicitly gated with clear diagnostics.
  - **D3:** Keep Gemini selectable in Settings, show inline readiness/fallback warnings in Settings, and fail closed in workflows with actionable diagnostics (no silent fallback to Claude or Codex).
  - **D4:** Reuse existing `gemini-integration` and `local-inspector-review` (plus `inspector-recovery`) preview flags alongside a measured capability/build gate.
  - **D5:** Keep shared `MODEL_CATALOG.gemini`; allow `agy` (`headless`) to fall back to the account's default model when unoffered, recording `actualModel` in execution/spend metadata and disclosing fallback.
  - **D6:** Best-effort ACP permission denial on `headless`: empty `cwd`, private `--gemini-dir`, disabled client `fs`/`terminal`, `default` ACP mode, and `session/request_permission` approving only `repository` MCP calls.
  - **D7:** Schema in prompt + strict JSON extraction + at most one bounded in-session repair turn on `headless` (plus existing serial automatic recovery).
  - **D8:** Strict quota-vs-capacity split (zero retries on quota exhaustion; bounded backoff on transient capacity/503/rate-limit) + honest billing (only confirmed metered API/Vertex `billing: "api"` runs are priced at Standard API rates; `"quota-only"`, `"unknown"`, and omitted Gemini billing all fail closed to unpriced USD).
  - **D9:** Operator selected **Create phased implementation plan** on revision 1 approval and confirmed scheduling all 5 implementation phase tasks in Intent Version 2.

---

## 2. Repository Investigation Findings and Discrepancies Reconciled

Direct inspection of the repository confirmed the following concrete details that shape phase boundaries:

1. **No database migration required:** `workflow_repository_workloads`, `workflow_inspector_operations`, `workflow_inspector_units`, and `usage_ledger` have no provider `CHECK` constraints blocking `"gemini"`.
2. **`test/executable-contracts.test.ts` call-level registry:** Any new `node:child_process` `spawn`/`execFile` call in `src/server/workflows/persona-workload/gemini-agy-provider.ts` must be explicitly registered in `test/executable-contracts.test.ts` (matching `providers.ts` and `gemini-agy.ts`).
3. **`spend-ledger.ts` unconditional pricing:** `recordSpendReport` (`src/server/spend-ledger.ts:59-72`) currently invokes `LLM_RUNNERS[runner].price(m)` unconditionally. Implementing D8 requires an explicit `quotaOnly?: true` field on `LlmSpendModelUsage` (`src/shared/llm-spend.ts`) honored by `recordSpendReport`, set whenever Gemini `result.billing !== "api"` (so `"quota-only"`, `"unknown"`, and omitted all fail closed to unpriced USD).
4. **`defaultWindowForModel` gap:** `src/shared/model.ts:440-458` recognizes `gemini-2.5*`, `gemini-3+`, and `gemini-4*` as `1_048_576`, but omits `gemini-pro-orchestrator-*` (which `agyContextWindowSize` in `src/server/harness/gemini/meta.ts:41` recognizes).
5. **Opaque serial capability refusal:** `local-inspector-serial.ts:184` throws `new ReviewGap("capability")`, which `local-inspector.ts:181-198` renders as `"Local Inspector could not verify the review (capability). Merge remains on hold. Check the missing evidence and submit a fresh snapshot."` - hiding the real provider/setup cause.
6. **Already installed packages:** `@google/genai` `3.6.1` and `@modelcontextprotocol/sdk` `^1.31.0` are already in `package.json`; `build:repository-mcp` bundles `src/repository-mcp/server.ts` and `src/repository-mcp/provider.ts` via `esbuild`.
7. **Consolidating from 6 draft phases to 5 merge units with coordinated activation:** Placing the shared readiness helper (`resolveLocalInspectorCapability()`), provider dispatch seam, and internal merge-train activation gate (`GEMINI_LOCAL_INSPECTOR_READY = false` in Phases 2-4, flipped to `true` in Phase 5) in Phase 2 lets Phase 3 (`sdk`) and Phase 4 (`headless`) each ship a complete, tested vertical slice while eliminating any intermediate release window lacking D3 Settings warnings or D5 fallback disclosures.

---

## 3. Sizing Estimate and Phase-Count Rationale

- **Estimated gross non-test production code:** **1,160 to 1,510 lines** across shared schemas, daemon orchestration, spend accounting, two distinct provider runtimes (`@google/genai` + MCP client loop and `agy acp` stdio protocol/permission/repair adapter), and React Settings/Workflow UI + status endpoint.
  - Phase 1 (Feasibility spike script + spike doc): ~180 - 240 lines
  - Phase 2 (Shared capability contracts, readiness helper, internal activation gate, orchestration seam, diagnostics, spend): ~220 - 290 lines
  - Phase 3 (`sdk` `@google/genai` provider + credentials + bundling): ~280 - 360 lines
  - Phase 4 (`headless` `agy acp` provider + auth latch + live probe extension): ~300 - 380 lines
  - Phase 5 (Settings/Workflow UI, `InspectorStatus` readiness, docs, activation cutover): ~180 - 240 lines
- **Why 5 phases (not 1, not 6):**
  - Exceeds the 200-line one-shot threshold by ~6x and spans four genuinely independent technical risk domains (live wire-protocol spike, shared contract/diagnostic/spend foundation, two distinct provider runtimes with different isolation/auth/schema semantics, and browser UI + Playwright E2E).
  - **Phase 1 vs. Phase 2:** Touch disjoint files (`scripts/` + `test/fixtures/` vs. `src/shared/` + `src/server/`), so they run concurrently immediately after plan merge. Phase 2 delivers immediate production value by fixing the misleading `ReviewGap("capability")` diagnostic and establishing fixed contracts before either adapter starts.
  - **Phase 3 (`sdk`) before Phase 4 (`headless`):** Both adapters touch `credentials.ts`, `local-ownership.ts`, and `providers.ts`; serializing Phase 3 -> Phase 4 eliminates merge conflicts, proves the end-to-end Gemini Local Inspector pipeline on the simpler strictly-isolated `sdk` transport first (exercised under `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1` while `GEMINI_LOCAL_INSPECTOR_READY` remains `false`), and lets Phase 4 verify both transports together in `scripts/probe-repository-providers.mjs` and the full regression suite.
  - **Phase 5 (UI + Docs + E2E + Activation Cutover):** Depends on Phase 4 so `InspectorStatus.localReviewCapability`, `InspectorSettingsPanel.tsx` copy, Playwright E2E, and flipping `GEMINI_LOCAL_INSPECTOR_READY = true` all land atomically once both `sdk` and `headless` are verified, avoiding any intermediate window without D3/D5 Settings readiness behavior. Because Phase 5 modifies UI components, it is scheduled on **Claude Opus 5.5** (`claude-opus-5-5`) per repository standing instructions.

---

## 4. Phase Table and Dependency Graph

| Phase | Title | File | Direct Prerequisites | Repository | Model Override | Est. Non-Test LOC |
| --- | --- | --- | --- | --- | --- | --- |
| **1** | Gemini Repository Feasibility Spike | [phase-1-gemini-repository-feasibility-spike.md](phase-1-gemini-repository-feasibility-spike.md) | Planning session | `mission-control` (default) | Default | 180 - 240 |
| **2** | Capability Contracts, Diagnostics & Spend | [phase-2-capability-contracts-diagnostics-and-spend.md](phase-2-capability-contracts-diagnostics-and-spend.md) | Planning session | `mission-control` (default) | Default | 220 - 290 |
| **3** | Gen AI SDK Local Inspector Provider | [phase-3-gemini-sdk-local-inspector-provider.md](phase-3-gemini-sdk-local-inspector-provider.md) | Phase 1, Phase 2 | `mission-control` (default) | Default | 280 - 360 |
| **4** | Antigravity CLI Local Inspector Provider | [phase-4-gemini-agy-headless-local-inspector-provider.md](phase-4-gemini-agy-headless-local-inspector-provider.md) | Phase 3 | `mission-control` (default) | Default | 300 - 380 |
| **5** | Configuration UI, Diagnostics, Docs & E2E | [phase-5-configuration-ui-diagnostics-docs-and-e2e.md](phase-5-configuration-ui-diagnostics-docs-and-e2e.md) | Phase 4 | `mission-control` (default) | `claude` / `claude-opus-5-5` (UI) | 180 - 240 |

```mermaid
flowchart LR
  Plan["Planning Session\n(PR merge publishes plan)"] --> P1["Phase 1\nFeasibility Spike\n& Fixtures"]
  Plan --> P2["Phase 2\nCapability Contracts,\nDiagnostics & Spend"]
  P1 --> P3["Phase 3\nGemini SDK Provider\n(@google/genai)"]
  P2 --> P3
  P3 --> P4["Phase 4\nGemini Headless Provider\n(agy acp + Live Probe)"]
  P4 --> P5["Phase 5\nSettings/Workflow UI,\nE2E & Activation Cutover"]
```

### Concurrency Groups and Merge Order

- **Wave 1 (Concurrent):** Phase 1 and Phase 2 share only the planning-session prerequisite and touch completely disjoint file sets; they may execute and merge in either order.
- **Wave 2:** Phase 3 starts once both Phase 1 and Phase 2 have merged (honoring Phase 1's `sdk` release verdict).
- **Wave 3:** Phase 4 starts once Phase 3 has merged (honoring Phase 1's `headless` release verdict).
- **Wave 4:** Phase 5 starts once Phase 4 has merged and performs the atomic `GEMINI_LOCAL_INSPECTOR_READY = true` cutover alongside Settings UI readiness and E2E.

---

## 5. Cross-Phase Contracts (Immutable Once Merged)

| Contract | Owner | Consumers | Invariant |
| --- | --- | --- | --- |
| `WORKLOAD_PROVIDERS`, `INSPECTOR_REPOSITORY_PROVIDERS`, `PERSONA_REPOSITORY_PROVIDERS`, `isRepositoryReviewProvider(provider, purpose)` | Phase 2 (`src/shared/repository-access.ts`) | Phases 3, 4, 5 | `inspector_review` permits `claude`, `codex`, `gemini`; `persona_review` permits only `claude`, `codex`. Enforced in `PersonaWorkloadRequestSchema.refine`. |
| `PersonaWorkloadRequest.execution.transport` (`"headless" \| "sdk"`) | Phase 2 (`src/shared/repository-access.ts`) | Phases 3, 4, 5 | Required when `provider === "gemini"`, forbidden for `claude` and `codex`; hashed into serial unit `identity` digest in `local-inspector-serial.ts`. |
| `PersonaWorkloadResult.actualModel` & `billing` (`"quota-only" \| "api" \| "unknown"`) | Phase 2 (`src/shared/repository-access.ts`) | Phases 3, 4 | Optional fields on both `completed` and `failed` arms; backward-compatible with Claude and Codex. |
| `RepositoryCapabilityReason` append-only enum | Phase 2 (`src/shared/repository-access.ts`) | Phases 3, 4, 5 | Append `"unsupported_provider"`, `"unsupported_transport"`, `"missing_binary"`, `"unsupported_purpose"`; never rename or reorder existing values. |
| `LlmSpendModelUsage.quotaOnly` & D8 fail-closed billing | Phase 2 (`src/shared/llm-spend.ts`, `src/server/spend-ledger.ts`, `repository-review.ts`) | Phases 3, 4 | Applied whenever Gemini `result.billing !== "api"` (`"quota-only"`, `"unknown"`, and omitted fail closed to `costUsd: null`, `basis: "unpriced"`, `pricingVersion: ""` while recording full normalized tokens); only confirmed `"api"` runs are priced. |
| `LocalReviewCapability` & `resolveLocalInspectorCapability()` + `headless` auth-failure latch | Phase 2 (`src/shared/types.ts`, `src/server/inspector/config.ts`) | Phases 4, 5 | Single read-only readiness projection (`status`, `transport`, `authState: "verified" \| "unverified" \| "missing" \| "not_applicable"`, `message`, `detail`), zero model calls, zero token spend. Shared by workflow preflight and `GET /api/inspector/status`; Phase 4 updates/clears the in-memory `headless` auth latch on auth failure vs. success. |
| `GEMINI_LOCAL_INSPECTOR_READY` internal activation gate | Phase 2 (`src/server/workflows/persona-workload/providers.ts`) | Phases 3, 4, 5 | `false` in Phases 2-4 (overridable only in automated tests and opt-in probes via `MISSION_GEMINI_LOCAL_INSPECTOR_TEST=1`) so no intermediate release window runs Gemini Local Inspector without D3/D5 Settings UI readiness; flipped to `true` (and test override removed) atomically in Phase 5. |
| `REPOSITORY_PROVIDERS.gemini` transport dispatcher | Phase 2 (`src/server/workflows/persona-workload/providers.ts`) | Phases 3, 4 | Routes `"sdk"` to `gemini-sdk-provider.ts` and `"headless"` to `gemini-agy-provider.ts`; each module starts as a clean `RepositoryCapabilityError("unsupported_transport")` stub until its phase implements it. |
| Spike-verified wire & auth findings + release verdicts | Phase 1 (`docs/plans/gemini-local-inspector-runner/spike-findings.md` + fixtures) | Phases 3, 4 | Records explicit `PASS` / `DEGRADED_WITH_FALLBACK` / `BLOCKED` verdicts per transport; pins `agy acp 1.6.1` auth/confinement/teardown and `@google/genai 3.6.1` schema/tool rules; hands off full serial repository-evidence obligation testing to Phases 3 and 4. |
| `InspectorStatus.localReviewCapability` | Phase 5 (`src/shared/types.ts`, `src/server/routes.ts`) | Phase 5 UI & E2E | Exposes Phase 2's `resolveLocalInspectorCapability()` on `GET /api/inspector/status` with zero model calls and zero token spend. |

---

## 6. Final Verification Strategy

Across all phases:
- **Per-phase focused tests:** Every phase runs targeted `node --test --import ./test/setup-state.mjs --import tsx <tests>`, `npm run typecheck`, `npm run lint`, and `npm run konsistent`.
- **Serial repository-evidence obligation suites:** Phases 3 (`sdk`) and 4 (`headless`) verify `read` byte `[offset, offset+1)`, `glob`, `verifyAbsence`, base-layer `oldRanges`, and untruncated `search` within `attemptCalls` and `INSPECTOR_UNIT_REPLY_BYTES` (16,000 bytes) against real `dist/repository-mcp/server.mjs`.
- **Bundle & smoke gates:** Phases 3, 4, and 5 run `npm run build` and `npm run smoke` (confirming `dist/repository-mcp/provider.mjs` and `dist/repository-mcp/server.mjs` bundle and pass smoke checks).
- **UI & E2E gate:** Phase 5 adds and runs focused Playwright E2E specs (`e2e/specs/`) against the built daemon/dashboard using fixtures (zero model tokens, zero `data-testid`), covering `sdk` and `headless` readiness/auth-state/fallback states and flipping `GEMINI_LOCAL_INSPECTOR_READY = true`.
- **Live opt-in executable probe:** Phase 1 runs `scripts/probe-gemini-repository-review.mjs` and Phase 4 extends `scripts/probe-repository-providers.mjs` (`--gemini-only`) for opt-in verification against real `agy` and localhost HTTP fixtures (required before Phase 5 activation if Phase 1 live `headless` checks were `DEGRADED_WITH_FALLBACK`).
- **Full suite:** Relies on CI shards per repository standing instructions after focused local verification passes.
