# Phase 2: Persona Workload Spend, Auth Retry, and MCP Guidance

Source plan: [plan.md](plan.md)
Phased index: [phased-plan.md](phased-plan.md)
Repository: `mission-control` (single-repository phase)

## 1. Outcome and Engineering Value

Bring the Persona repository-workload execution path to full production parity with Local Inspector and add lightweight, role-aware repository MCP guidance before built-in workflows turn it on:

1. **LLM spend visibility (`reportLlmSpend`):** Every `persona_review` repository workload (Claude and Codex) reports token usage and cost to `usage_ledger` under `role: "workflow:persona"`, closing the spend blind spot when `LlmRunner` is bypassed.
2. **Mid-review OAuth token-rotation resilience (`ReviewCredentialMemory`):** Persona repository workloads recover automatically with one fresh credential read when another Claude Code or Codex process rotates an OAuth token mid-round, recording a `persona_login_refreshed` timeline note instead of blocking the run.
3. **Disciplined, role-aware MCP guidance (`prompt.ts`):** Read-enabled Personas receive compact shared MCP usage discipline plus role-specific hints (emitted only when `readRepository` is true), curbing redundant re-reads of complete diff files while keeping existing safety budgets as upper bounds.

## 2. Entry Criteria and Direct Phase Dependencies

- **Direct prerequisites:** Planning PR merged (`docs/plans/builtin-persona-repository-access/*` present on default branch).
- **Code prerequisites:** None. Runs concurrently with [Phase 1](phase-1-shared-materialized-view.md).

## 3. Scope and Explicit Non-Goals

### In scope
- Generalizing `reportInspectorSpend` in `src/server/workflows/repository-review.ts` into `reportRepositorySpend(purpose, execution, result)` for both `inspector_review` and `persona_review`.
- Wiring `ReviewCredentialMemory` mid-review authentication retry into Persona repository execution in `src/server/workflows/engine.ts` with a fresh `workflow_llm_calls` row per retry and `persona_login_refreshed` timeline logging.
- Adding an explicit optional `readRepository = persona.repositoryAccess === "read"` parameter to `buildPersonaPrompt()` / `renderPersonaPrompt()` in `src/server/workflows/prompt.ts` and replacing the single-line MCP footer with compact shared + role-aware MCP guidance across all 14 review built-in Persona roles.
- Focused unit and integration tests for spend reporting, auth-rotation retry, and prompt guidance/budget compliance.

### Explicit non-goals
- Changing `workflow_repository_shared_views` or lease materialization (owned by Phase 1).
- Changing `personas/*.md` guidance documents, `builtin-personas.ts`, `builtin-workflows.ts`, preview-flag degradation, or dashboard React components (owned by Phase 3).
- Tightening per-role MCP call/byte/time budgets (settled decision: keep existing 128 calls / 32 MiB / 10 min upper bounds).

## 4. Repository Findings and Inherited Contracts

- `src/server/workflows/repository-review.ts:295` currently guards spend reporting with `if (request.accounting.purpose === "inspector_review") reportInspectorSpend(request.execution, terminal.result);`, leaving `persona_review` omitted from `usage_ledger`. `reportLlmSpend` (`src/server/llm/spend.ts`) never throws and deduplicates on `providerRunId`.
- `src/server/workflows/engine.ts:2243-2278` (`reviewLocally` + `noteRefreshedLogin`) already implements the exact `ReviewCredentialMemory` 1-retry loop for `inspector_review`, recording `local_inspector_login_refreshed`. By contrast, `engine.ts:1547-1553` calls `this.repositoryReview.run(...)` with no `credentials` argument and no authentication retry.
- `src/server/workflows/engine.ts:1376-1435` tracks per-attempt `workflow_llm_calls` rows via `observer.start` / `observer.finish` inside `runStructured`. Because `workloadId` equals `callId` (and `workflow_repository_workloads.id` is primary-keyed by `workflow_llm_calls.id`), an auth-refresh retry MUST allocate a fresh `callId` / `workflow_llm_calls` row inside the retry loop without spending the outer `claimed.reviewInput` verdict-correction budget!
- `src/server/workflows/prompt.ts:77` and `261` currently check `persona.repositoryAccess === "read"` directly. Adding optional `readRepository = persona.repositoryAccess === "read"` preserves backward compatibility now and lets Phase 3 suppress MCP guidance cleanly on degraded built-in runs.

## 5. Implementation Steps (Execution Order)

1. **Generalize spend reporting (`src/server/workflows/repository-review.ts`):**
   - Replace `reportInspectorSpend` with `reportRepositorySpend(purpose, execution, result)`:
     - Select `role: purpose === "inspector_review" ? "inspector:review" : "workflow:persona"`.
     - Preserve `codexTokenSplit` for `execution.provider === "codex"` and Claude token mapping (`input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `total_cost_usd`).
     - Call `reportRepositorySpend(request.accounting.purpose, request.execution, terminal.result)` unconditionally at line 295 once `terminal` is accepted (including failed terminal results that returned provider usage, matching `inspector_review`).

2. **Wire `ReviewCredentialMemory` retry for Persona repository workloads (`src/server/workflows/engine.ts`):**
   - Extract or mirror the credential retry loop from `reviewLocally` for the `readRepository` branch in `executePersona`:
     - Allocate one `ReviewCredentialMemory` instance per `runStructured` execution of `readRepository` (so a refused token digest is never sent twice).
     - Inside the `runStructured` callback when `readRepository` is true:
       - Compute `deadline = Date.now() + Math.min(PERSONA_TIMEOUT_MS, remainingMs)`.
       - Use the initial `callId = callIds.get(index + 1)!` on the first try.
       - If `this.repositoryReview.run(..., this.checkShutdown.signal, credentials)` throws `ProviderFailure` with `kind === "authentication"` AND `!this.checkShutdown.signal.aborted && Date.now() < deadline && credentials.takeRetry()`:
         - Mark the failed `callId` finished in `workflow_llm_calls` (`state: "failed"`, `errorCode: "provider_authentication_required"`).
         - Mint a new `retryCallId = randomUUID()`, update `callIds.set(index + 1, retryCallId)` so `observer.finish` finalizes the retry row cleanly, insert the new `workflow_llm_calls` row (`purpose: "persona_review"`, same `nodeAttemptId`, next call attempt sequence or incremented attempt number), log `persona_login_reread`, and call `this.repositoryReview.run(...)` once more against the same `deadline` and `credentials`.
         - On success after refresh, log `persona_login_refreshed` and call `this.store.appendEvent(run.id, "persona_login_refreshed", { nodeId: claimed.nodeId, attemptId: claimed.id, submissionId: submission.id, provider: repositoryProvider!, reason: "the provider rejected the login this review copied, so the review read the login again and completed" }, this.now())`.
       - Ensure this auth retry does NOT consume the outer contract-correction retry (`index` stays at the same logical execution) and surfaces the exact `ReviewCredentialMemory` repair message if the fresh read returns the same digest, is expired, or is refused twice.

3. **Shared + role-aware MCP guidance (`src/server/workflows/prompt.ts`):**
   - Update `buildPersonaPrompt` and `renderPersonaPrompt` signatures to accept optional `readRepository = persona.repositoryAccess === "read"` as the final parameter, and use `readRepository` at both lines 77 and 261 (instead of checking `persona.repositoryAccess === "read"` directly).
   - Add a small, typed `REPOSITORY_MCP_ROLE_HINTS: Readonly<Record<string, string>>` lookup keyed by built-in `sourcePersonaId` (`builtin:code-risk-reviewer`, `builtin:code-quality-judge`, `builtin:code-design-reviewer`, `builtin:test-coverage-judge`, `builtin:root-cause-regression-judge`, `builtin:test-evidence-auditor`, `builtin:intent-conformance-judge`, `builtin:documentation-steward`, `builtin:documentation-consistency-judge`, `builtin:conciseness-reference-judge`, `builtin:slop-filter`, `builtin:plan-consistency-judge`, `builtin:phase-dependencies-judge`, `builtin:plan-feasibility-judge`).
   - When `readRepository` is true, append a compact `# Repository MCP guidance` section containing:
     - **Shared discipline (full & brief-safe):**
       - Start from `workflow-diff`, check outcomes, and submitted evidence; do not re-read files whose relevant content is already complete in `workflow-diff`.
       - Use repository MCP (`read`, `search`, `glob`, `git_diff`, `git_status`, `git_show`, `git_log`, `git_blame`) when the diff is truncated or when checking callers, types, tests, or adjacent files would confirm or rule out a finding.
       - Prefer bounded `read` line ranges and narrowed `search` globs over broad scans; page truncated results only when needed.
       - History is bounded (`HEAD` + `base`); respect `history_boundary` and `revision_out_of_range`. Shell, writes, host files, and network are unavailable.
       - Cite returned repository items using only `{kind: "repository", operationId, evidenceHandleId}` copied verbatim from that query.
     - **Role-aware hint (1 concise sentence when `persona.sourcePersonaId` matches the registry):**
       - Code Risk / Quality / Design: trace callers, shared contracts, error handling, and module boundaries outside the diff before raising or clearing a finding.
       - Test Coverage / Root Cause & Regression: inspect full test files, fixtures, and tested implementation branches when the diff hides setup, mocks, or edge cases.
       - Test Evidence Auditor: cross-check claimed test files and assertions against the captured checkout when command logs leave scope ambiguous.
       - Intent Conformance: check referenced plans, interfaces, or untouched code in the checkout when the diff alone does not show whether a criterion is satisfied.
       - Documentation Steward / Consistency / Conciseness: verify cross-file links, referenced symbols, CLI flags, and adjacent docs directly in the checkout.
       - Slop Filter: rely primarily on the diff; inspect full changed files via `read` only to confirm dead code, duplicate helpers, or unused exports.
       - Plan Consistency / Phase Dependencies / Plan Feasibility: verify cited file paths, schemas, existing symbols, and cross-plan references directly against the captured checkout.
   - Keep the entire MCP section compact (under ~900 chars full, ~500 chars under `evidenceNotes === "brief"`) so prompts stay comfortably within `PERSONA_WORKLOAD_PROMPT_CHARS`.

4. **Tests:**
   - Add focused tests in `test/workflow-repository-persona-parity.test.ts` (or extend existing `test/workflow-engine.test.ts` / `test/workflow-local-inspector.test.ts` patterns) covering spend reporting, OAuth retry, and prompt guidance.

## 6. Data, API, and Compatibility Details

- **No database migrations** in Phase 2.
- **Event compatibility:** `persona_login_refreshed` uses the exact payload shape of `local_inspector_login_refreshed` (`nodeId`, `attemptId`, `submissionId`, `provider`, `reason`).
- **Prompt backward compatibility:** `buildPersonaPrompt` defaults `readRepository = persona.repositoryAccess === "read"`, so all existing callers continue compiling and behaving cleanly until Phase 3 passes runtime `readRepository`.

## 7. Tests and Verification Commands

Add focused test cases covering:
1. **Spend telemetry:** Claude and Codex `persona_review` repository workloads both emit `reportLlmSpend` with `role: "workflow:persona"`, correct token splits, and `providerRunId` dedup; `inspector_review` keeps `role: "inspector:review"`.
2. **OAuth token-rotation retry:**
   - First Persona repo workload fails with `ProviderFailure(..., "authentication")` after provider launch -> `ReviewCredentialMemory` retries once with a fresh credential and fresh `workflow_llm_calls` row inside the same attempt deadline -> succeeds -> appends `persona_login_refreshed` event and records no error/blocker.
   - Fresh read returning the same rejected token digest fails immediately with the exact repair guidance (no second launch).
   - Second consecutive auth refusal fails with `credentialRejectedTwiceRepair` and does not loop.
   - Auth retry does not consume the Persona's contract-correction retry budget.
3. **Prompt guidance:**
   - `readRepository = false` emits zero MCP guidance even when `persona.repositoryAccess === "read"`.
   - `readRepository = true` emits shared discipline plus the matching role-aware hint for each of the 14 built-in review Persona IDs, and shared discipline only for custom Personas.
   - Largest built-in Persona prompt with full evidence + MCP guidance fits within `PERSONA_WORKLOAD_PROMPT_CHARS` (both full and `brief` modes).

Run:
```sh
node --test --import ./test/setup-state.mjs --import tsx test/workflow-repository-persona-parity.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-engine.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-local-inspector.test.ts
npm run typecheck
npm run lint
npm run konsistent
```

## 8. Merge and Exit Criteria

- All new parity and prompt tests plus existing engine/inspector tests pass.
- `npm run typecheck`, `npm run lint`, and `npm run konsistent` pass with zero errors.
- `reportLlmSpend` receives `workflow:persona` reports for repository-access Personas without breaking tool-less Personas or Local Inspector.
- `buildPersonaPrompt` accepts optional `readRepository` cleanly and keeps prompt-only prompts unchanged.

## 9. Downstream Handoff

- **Phase 3** passes runtime `readRepository` (after built-in preview-flag degradation) into `buildPersonaPrompt(..., readRepository)` in `engine.ts:1339` so degraded built-in attempts omit MCP guidance.
- **Phase 3** may render `persona_login_refreshed` in `WorkflowRuns.tsx` (if custom timeline formatting exists) and update `docs/repository-review-workloads.md` to remove *"Personas with read access do not retry yet"*.
- Downstream phases must preserve `role: "workflow:persona"` spend reporting and `ReviewCredentialMemory` single-retry semantics.

## 10. Cross-Phase Audit Record

- **Audit vs. Source Plan:** Satisfies Decisions 8 and 9 (`reportLlmSpend` for `workflow:persona`, `ReviewCredentialMemory` OAuth retry, and lightweight shared + role-aware MCP guidance keeping existing safety budgets).
- **Audit vs. Phase 1:** Zero file overlap (`repository-review.ts`, `engine.ts`, `prompt.ts` vs. `db.ts`, `repository-artifact/*`, `local-ownership.ts`, `store.ts`). Safe to execute and merge in parallel.
- **Audit vs. Phase 3:** Explicit `readRepository` parameter on `buildPersonaPrompt` pre-aligns Phase 2 with Phase 3's built-in flag-OFF degradation so degraded runs never leak MCP instructions into tool-less prompts.
