# Built-in Workflow Persona Repository Access - Phased Implementation Plan

Source plan: [plan.md](plan.md)
Repository: `mission-control` (`repo-01`, single-repository implementation)
Feature flag: `persona-repository-access` (`stage: "preview"`)

## Incorporated Human Decisions

All 10 decisions from Grill Rounds 1-2 and the final plan review are binding requirements across these phases:

1. **All 6 shipped built-in workflows** (`No-Mistakes Review (High Rigor)`, `General Review`, `Bug Fix Review`, `Documentation Review`, `Plan Validation`, `Local Plan Validation`) get a new immutable version enabling `repositoryAccess: "read"` on all Persona judge nodes.
2. **Built-in Persona catalog defaults** flip to `"read"` for all 14 review built-in Personas while `sidekick` and `copilot` remain `"none"` and explicit local overrides back to `"none"` are honored.
3. **Preview-flag rollout** stays behind `persona-repository-access` (`stage: "preview"`). Shipped built-in workflows degrade cleanly to prompt-only when the flag is OFF (captured per submission, keeping the 250ms live kill-switch on mid-round flag-OFF); operator-published custom `read` workflows remain fail-closed.
4. **Shared refcounted read-only materialized view** replaces per-judge loose-object leases: lazy 1x materialization on the first reader (after Stage 1 checks pass), warm across sequential stages within a round, and cleaned up between review rounds once submission claims and active readers settle.
5. **Claude Code and Codex only** remain fail-fast with clear guidance (Gemini adapter is out of scope).
6. **Parity fixes** wire both `reportLlmSpend` (`role: "workflow:persona"`) and `ReviewCredentialMemory` mid-review OAuth token-rotation retry for Persona repository workloads.
7. **Prompt guidance** keeps current safety budgets (`128` calls / `32 MiB` / `10 min` / `1 MiB` per call) as upper bounds and adds compact shared + role-aware MCP guidance emitted only when repository MCP is active.
8. **Phased implementation** breaks the approved plan into merge-aware phases with dependency-linked backlog tasks.

---

## Repository Verification Findings & Resolved Discrepancies

Direct inspection of the codebase surfaced five concrete facts that shape the phase contracts:

| Finding | Exact Code Location | Resolution in Phases |
| --- | --- | --- |
| `workflow_repository_local_owners.lease_id` has a `UNIQUE` constraint (1:1 workload-to-lease). | `src/server/db.ts:1925` | **Phase 1** adds an additive `workflow_repository_shared_views` table + non-unique `shared_view_id` / `shared_view_released` columns on `workflow_repository_local_owners`, preserving legacy `lease_id` recovery untouched. |
| `WorkflowStore.resolvedBuiltins()` ignores `persona.repositoryAccess` when no override row exists (`override?.repository_access === "read" ? "read" : "none"`). | `src/server/workflows/store.ts:3520` | **Phase 3** changes it to `override ? override.repository_access : persona.repositoryAccess` so default-`"read"` built-ins work and operators can override any built-in back to `"none"`. |
| `isBuiltinWorkflowId` does not exist yet (`src/shared/builtin-workflow.ts` only exports `BUILTIN_WORKFLOW_ID_PREFIX` and `parseBuiltinWorkflowVersionId`). | `src/shared/builtin-workflow.ts:8` | **Phase 3** adds `isBuiltinWorkflowId(id: string): boolean` beside `BUILTIN_WORKFLOW_ID_PREFIX` and uses it inside `workflowAllowsPreviewDegradation()`. |
| `buildPersonaPrompt()` gates MCP instructions and prompt-room tightening on `persona.repositoryAccess === "read"`, which stays `"read"` on degraded built-in attempts. | `src/server/workflows/prompt.ts:77,261` | **Phase 2** adds an optional `readRepository = persona.repositoryAccess === "read"` parameter to `buildPersonaPrompt()` and `renderPersonaPrompt()`; **Phase 3** passes runtime `readRepository` so degraded built-in runs get zero MCP text. |
| Existing E2E spec selects `personas.find(row => row.builtin)!` (`code-design-reviewer`) and asserts initial `repositoryAccess === "none"`. | `e2e/specs/workflow-persona-repository-access.spec.ts:60-64` | **Phase 3** updates the spec to assert default `"read"` on review built-ins, `"none"` on non-review/custom Personas, and round-trip overrides back to `"none"`. |

---

## Effort Sizing & Phase-Count Rationale

**Estimated gross non-test production code:** **1,045 - 1,220 LOC** across SQLite migrations, crash-safe filesystem/storage cleanup, workload supervisor, engine retry/degradation state machine, prompt builder, built-in catalogs, dashboard React surfaces, and docs.

- **Phase 1 (~430-500 non-test LOC):** Shared refcounted materialized view (`db.ts`, `repository-artifact/ownership.ts`, `repository-artifact/service.ts`, `persona-workload/local-ownership.ts`, `store.ts` claim-release hook). High concurrency, crash-recovery, native cleanup, and storage-accounting complexity.
- **Phase 2 (~205-250 non-test LOC):** Persona repository spend telemetry (`repository-review.ts`), mid-review OAuth token-rotation retry (`engine.ts`), and shared + role-aware MCP prompt guidance (`prompt.ts`). Cleanly independent and completely file-disjoint from Phase 1.
- **Phase 3 (~410-470 non-test LOC + Playwright E2E):** Built-in Persona defaults, all 6 built-in workflow versions, preview-flag degradation + live kill-switch, dashboard UI updates (`WorkflowRuns.tsx`, `WorkflowVersionHistory.tsx`, `PersonaEditor.tsx`), docs, and Playwright E2E specs.

**Why 3 phases instead of 1 or 2:**
- Combining all 1,045-1,220 non-test LOC into one PR would mix high-risk filesystem/SQLite crash recovery (Phase 1) with workflow catalog versioning, runtime flag degradation, and React/Playwright UI work (Phase 3), creating an oversized, hard-to-review PR.
- Keeping Phase 1 and Phase 2 separate unlocks **parallel execution** (zero file overlap, independently testable and mergeable in either order) while ensuring Phase 3 never activates 8-judge built-in workflows until both the shared materialized view (Phase 1) and spend/auth-retry/guidance guardrails (Phase 2) are already merged on `main`.
- Keeping Phase 3 together as one vertical slice avoids landing built-in `"read"` versions without degradation or UI honesty, and avoids dead UI labels before built-in degradation exists.

---

## Phase Table

| Phase | Title | File | Direct Prerequisites | Est. Non-Test LOC | UI / E2E |
| --- | --- | --- | --- | --- | --- |
| 1 | Shared Refcounted Materialized View | [phase-1-shared-materialized-view.md](phase-1-shared-materialized-view.md) | Planning PR merge | 430-500 | No |
| 2 | Persona Workload Spend, Auth Retry, and MCP Guidance | [phase-2-persona-workload-parity-and-guidance.md](phase-2-persona-workload-parity-and-guidance.md) | Planning PR merge | 205-250 | No |
| 3 | Built-in Workflow Activation, Preview Degradation, and Dashboard UI | [phase-3-builtin-workflows-degradation-and-ui.md](phase-3-builtin-workflows-degradation-and-ui.md) | Planning PR merge, Phase 1, Phase 2 | 410-470 | Yes (Claude Opus 5.5) |

---

## Dependency Graph & Concurrency

```mermaid
flowchart LR
  Plan["Planning PR\n(docs/plans/builtin-persona-repository-access/*)"] --> P1["Phase 1\nShared Refcounted\nMaterialized View"]
  Plan --> P2["Phase 2\nSpend Telemetry, Auth Retry\n& Role-Aware MCP Guidance"]
  P1 --> P3["Phase 3\nBuilt-in Catalog, 6 Workflows,\nDegradation, UI & E2E"]
  P2 --> P3
```

- **Concurrency Group A (parallel after planning PR merges):** Phase 1 and Phase 2 share zero production files and zero schema migrations; they may run concurrently and merge in either order.
- **Concurrency Group B (fan-in):** Phase 3 starts only after both Phase 1 and Phase 2 merge to `main`.
- **Merge order:** Planning PR -> (Phase 1 || Phase 2, either order) -> Phase 3.

---

## Cross-Phase Contracts

| Contract | Owner | Consumers | Stability Rule |
| --- | --- | --- | --- |
| `WorkflowRepositoryArtifactService.materialize()` returns `RepositoryViewLease` backed by 1 shared refcounted `leases/<viewId>` per digest; `releaseUnusedRepositoryClaims()` triggers shared-view + digest teardown between rounds. | Phase 1 | Phase 3 (8-judge built-in runs), Local Inspector, existing custom `read` Personas | Do not alter `RepositoryViewLease` return shape or reintroduce per-judge object duplication. |
| `workflow_repository_shared_views` + `workflow_repository_local_owners.shared_view_id` / `shared_view_released` additive schema; legacy `lease_id` recovery preserved. | Phase 1 | Phase 1 maintenance/startup recovery | Append-only migration; never drop legacy `lease_id` columns or break pre-upgrade rows. |
| `reportRepositorySpend(purpose, execution, result)` emits `role: "workflow:persona"` and `role: "inspector:review"` to `reportLlmSpend`. | Phase 2 | Phase 3 built-in runs, Local Inspector | Keep non-throwing sink contract and `providerRunId` dedup. |
| `ReviewCredentialMemory` retry loop for `persona_review` repository workloads + `persona_login_refreshed` event. | Phase 2 | Phase 3 built-in runs & `WorkflowRuns.tsx` timeline | Keep single fresh-read retry inside the existing attempt deadline; never raise an operator card on recovery. |
| `buildPersonaPrompt(..., readRepository = persona.repositoryAccess === "read")` emits `# Repository MCP guidance` only when `readRepository` is true. | Phase 2 | Phase 3 (`engine.ts` passes runtime `readRepository` after degradation check) | Default preserves existing callers; passing `false` guarantees zero MCP bytes on degraded built-in runs. |
| `isBuiltinWorkflowId()`, `workflowAllowsPreviewDegradation()`, `personaRepositoryAccessEnabled` on `WorkflowContextSnapshot.evidence`, and built-in Persona/Workflow defaults (`v25`/`v5`/`v5`/`v4`/`v5`/`v3`). | Phase 3 | Dashboard UI (`WorkflowRuns`, `WorkflowVersionHistory`, `PersonaEditor`), E2E specs | Historical built-in workflow versions remain 100% byte-identical at `"none"`; custom `read` workflows stay fail-closed when preview flag is OFF. |

---

## Final Verification Strategy

Each phase runs focused unit/integration tests for its own scope plus `npm run typecheck`, `npm run lint`, and `npm run konsistent` locally (relying on CI for full suite coverage). Phase 3 additionally runs `npm run build`, `npm run smoke`, `node --import tsx scripts/probe-repository-providers.mjs`, and the Playwright E2E spec (`e2e/specs/workflow-persona-repository-access.spec.ts`) against the built dashboard and daemon.
