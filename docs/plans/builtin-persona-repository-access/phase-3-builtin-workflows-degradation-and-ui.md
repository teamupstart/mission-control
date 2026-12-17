# Phase 3: Built-in Workflow Activation, Preview Degradation, and Dashboard UI

Source plan: [plan.md](plan.md)
Phased index: [phased-plan.md](phased-plan.md)
Repository: `mission-control` (single-repository phase)

## 1. Outcome and Engineering Value

Ship the complete user-facing vertical slice enabling read-only repository MCP access across **all 6 shipped built-in workflows** and **all 14 review built-in Personas** behind the `persona-repository-access` preview flag, while keeping default users (flag OFF) completely unbroken:

- **Default-`"read"` built-in review Personas:** All 14 review built-in Personas default to `repositoryAccess: "read"` (keeping `sidekick` and `copilot` at `"none"`), and operators can explicitly override any built-in Persona back to `"none"` for custom workflows.
- **New immutable version on all 6 built-in workflows:** `No-Mistakes Review` (v25), `General Review` (v5), `Bug Fix Review` (v5), `Documentation Review` (v4), `Plan Validation` (v5), and `Local Plan Validation` (v3) enable `repositoryAccess: "read"` on every judge node while every historical version stays 100% byte-identical at `"none"`.
- **Safe preview-flag degradation (built-in only) + live kill-switch:** When `persona-repository-access` is OFF, built-in workflows skip Persona repository capture and run cleanly via tool-less `LlmRunner`, while custom `read` workflows stay fail-closed. Flipping the flag OFF mid-round aborts active MCP workloads immediately and lets built-in retries degrade cleanly to prompt-only while releasing unused claims and shared views.
- **Honest Dashboard UI, Docs & E2E verification:** `WorkflowRuns`, `WorkflowVersionHistory`, `PersonaEditor`, feature-flag copy, docs, and Playwright E2E specs reflect both degraded and active repository-access states accurately.

## 2. Entry Criteria and Direct Phase Dependencies

- **Direct prerequisites:**
  - Planning PR merged (`docs/plans/builtin-persona-repository-access/*`).
  - [Phase 1: Shared Refcounted Materialized View](phase-1-shared-materialized-view.md) merged (guarantees 1x-per-round lazy shared view across 8 parallel/sequential judges and between-round teardown).
  - [Phase 2: Persona Workload Spend, Auth Retry, and MCP Guidance](phase-2-persona-workload-parity-and-guidance.md) merged (guarantees `workflow:persona` spend telemetry, OAuth rotation retry, and `buildPersonaPrompt(..., readRepository)`).

## 3. Scope and Explicit Non-Goals

### In scope
- `src/shared/builtin-workflow.ts`: add `isBuiltinWorkflowId(id: string): boolean`.
- `src/shared/workflow.ts` & `src/shared/protocol.ts`: `workflowAllowsPreviewDegradation()`, `personaRepositoryAccessEnabled` on submission evidence + `workflowCapturedPersonaRepositoryAccess()`, `workflowRequiresRepositoryCapture` persona-flag parameter, and effective degraded marker on attempt output/metadata.
- `src/server/workflows/builtin-personas.ts`: default `"read"` on the 14 review built-in Personas (`sidekick`, `copilot` stay `"none"`).
- `src/server/workflows/store.ts`: fix `resolvedBuiltins()` (`override ? override.repository_access : persona.repositoryAccess`) and verify backup/restore round-trips.
- `src/server/workflows/builtin-workflows.ts`: `appendRepositoryAccessVersion()` freezing all prior versions at `"none"` and appending `"read"` versions for all 6 built-in workflows.
- `src/server/workflows/manager.ts`, `engine.ts`, `repository-review.ts`: submission posture capture, built-in flag-OFF degradation vs custom fail-closed, mid-round flag-OFF kill-switch + clean retry degradation + unused claim release, and passing runtime `readRepository` to `buildPersonaPrompt(...)`.
- `src/shared/feature-flag-registry.ts`, `src/web/workflows/WorkflowRuns.tsx`, `WorkflowVersionHistory.tsx`, `PersonaEditor.tsx`: honest degraded vs active access labels, `persona_login_refreshed` display, built-in override guidance, and preview flag copy.
- `docs/repository-review-workloads.md` and `docs/workflows.md`: update documentation to match shipped behavior.
- Unit, integration, built-in snapshot, and Playwright E2E tests (`e2e/specs/workflow-persona-repository-access.spec.ts`).

### Explicit non-goals
- Promoting `persona-repository-access` from `stage: "preview"` to `default-on` (remains `preview` until real-world metrics are collected).
- Adding a Gemini repository-MCP workload adapter (Gemini remains fail-fast with clear guidance when flag is ON).
- Modifying shared-view storage mechanics (owned by Phase 1) or MCP server tool policy.

## 4. Repository Findings and Inherited Contracts

- **Inherited from Phase 1:** `WorkflowRepositoryArtifactService.materialize()` reuses one lazy shared read-only object directory per digest across Stages 2-4 + Local Inspector and tears it down when `store.releaseUnusedRepositoryClaims(runId)` releases the last submission claim and active readers settle.
- **Inherited from Phase 2:** `reportRepositorySpend` records `workflow:persona` spend; `ReviewCredentialMemory` retries once on OAuth token rotation and appends `persona_login_refreshed`; `buildPersonaPrompt(..., readRepository)` suppresses `# Repository MCP guidance` when `readRepository` is `false`.
- **Verified repo specifics:**
  - `src/shared/builtin-workflow.ts` exports `BUILTIN_WORKFLOW_ID_PREFIX = "builtin-workflow:"` and `parseBuiltinWorkflowVersionId` (no `isBuiltinWorkflowId` yet).
  - `src/server/workflows/store.ts:3520` hardcodes `override?.repository_access === "read" ? "read" : "none"` instead of falling back to `persona.repositoryAccess`.
  - `src/shared/workflow.ts:5156` & `src/shared/protocol.ts:7898` carry `localInspectorEnabled?: boolean` on `WorkflowContextSnapshot.evidence`, populated at `manager.ts:9623` and `9903-9905`.
  - `src/web/workflows/WorkflowRuns.tsx:702-707` (`useFrozenAccessLabel`) currently derives the label strictly from `attempt.persona.repositoryAccess === "read"` and would mislabel degraded built-in attempts without reading the effective execution state.
  - `e2e/specs/workflow-persona-repository-access.spec.ts:60-64` selects the first built-in Persona (`code-design-reviewer`) and expects initial `"none"`; this spec must be updated for default-`"read"` review built-ins.

## 5. Implementation Steps (Execution Order)

1. **Shared predicates & wire contracts (`src/shared/builtin-workflow.ts`, `src/shared/workflow.ts`, `src/shared/protocol.ts`):**
   - Export `isBuiltinWorkflowId(id: string): boolean` (`id.startsWith(BUILTIN_WORKFLOW_ID_PREFIX)`) in `src/shared/builtin-workflow.ts`.
   - In `src/shared/workflow.ts`:
     - Export `workflowAllowsPreviewDegradation(version: Pick<WorkflowVersion, "workflowId">): boolean` returning `isBuiltinWorkflowId(version.workflowId)`.
     - Update `workflowNodeReadsRepository(node, localInspectorEnabled, personaRepositoryAccessEnabled = true)` and `workflowRequiresRepositoryCapture(graph, localInspectorEnabled = false, submission?, personaRepositoryAccessEnabled = true)` so degraded built-in submissions skip Persona capture while still capturing for Local Inspector when enabled.
     - Add `personaRepositoryAccessEnabled?: boolean` to `WorkflowContextSnapshot["evidence"]` and `WorkflowContextSnapshotSchema` (`src/shared/protocol.ts`), plus `workflowCapturedPersonaRepositoryAccess(evidence: WorkflowJson): boolean` (mirroring `workflowCapturedLocalInspector`, defaulting to `true` only when explicitly `true`, and `undefined` -> legacy custom behavior).
     - Add an additive optional field (e.g., `repositoryAccessDegraded?: boolean`) on `WorkflowNodeAttempt` / attempt `reviewInput` or `output` (verify the cleanest persisted surface in `workflow.ts` / `protocol.ts` that survives reload without breaking strict schemas) so the UI knows whether a `"read"` attempt actually ran with MCP or degraded to prompt-only.

2. **Built-in Persona defaults & override fix (`src/server/workflows/builtin-personas.ts`, `src/server/workflows/store.ts`):**
   - In `builtin-personas.ts`, declare the explicit set of non-review built-ins (`NON_REVIEW_BUILTIN_PERSONA_SLUGS = new Set(["sidekick", "copilot"])`) or explicit 14 review slugs, and set `repositoryAccess: NON_REVIEW_BUILTIN_PERSONA_SLUGS.has(source.slug) ? "none" : "read"` (guarded by a unit test verifying every built-in workflow Persona resolves to `"read"` and `sidekick`/`copilot` resolve to `"none"`).
   - In `store.ts:3520` (`resolvedBuiltins()`), change:
     `repositoryAccess: override ? (override.repository_access === "read" ? "read" : "none") : persona.repositoryAccess`
   - Audit `settings-backup` / restore (`store.ts:4395` `personaContent` and restore path) so a built-in Persona overridden to `"none"` restores as `"none"` and an unoverridden built-in restores to its catalog default `"read"`.

3. **Append repository-access version to all 6 built-in workflows (`src/server/workflows/builtin-workflows.ts`):**
   - Extend `BuiltinPersonaExecutionRouting` with optional `repositoryAccess?: PersonaRepositoryAccess`.
   - In `builtinPersonaSnapshot(personaId, routing)`: apply `repositoryAccess` cleanly (`const access = routing?.repositoryAccess ?? snapshot.repositoryAccess;`, omitting the key when `access === "none"` so historical versions remain byte-identical to `personaSnapshotOf` when `"none"`!).
   - Write `appendRepositoryAccessVersion(versions)`:
     - Maps every existing version in `versions` to explicitly freeze `repositoryAccess: "none"` (preserving every prior version's exact snapshot JSON and hash!).
     - Appends one new version with `repositoryAccess: "read"` and `sourceDraftRevision: previous.sourceDraftRevision + 1`.
   - Wrap all 6 built-in workflows (`no-mistakes-review` -> v25, `general-review` -> v5, `bug-fix-review` -> v5, `documentation-review` -> v4, `plan-validation` -> v5, `local-plan-validation` -> v3) with `appendRepositoryAccessVersion(...)` as the outermost transform.
   - Update built-in workflow descriptions where appropriate to mention read-only repository access when preview is enabled.

4. **Submission capture & runtime degradation (`src/server/workflows/manager.ts`, `src/server/workflows/engine.ts`, `src/server/workflows/store.ts`):**
   - In `manager.ts:9622-9632`:
     - Detect `hasReadPersona = version?.graph.nodes.some(n => n.kind === "persona" && n.persona.repositoryAccess === "read")`.
     - Compute `personaRepositoryAccessEnabled = hasReadPersona ? (priorCapture.data?.evidence.personaRepositoryAccessEnabled ?? featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)) : undefined`.
     - If `hasReadPersona && !personaRepositoryAccessEnabled`:
       - If `!workflowAllowsPreviewDegradation(version)` (custom workflow): keep throwing `"Persona repository access preview is off"`.
       - If `workflowAllowsPreviewDegradation(version)` (built-in): do NOT throw; pass `personaRepositoryAccessEnabled = false` into `workflowRequiresRepositoryCapture(...)` so Persona nodes do not force repository capture (Local Inspector still captures if enabled).
     - At `manager.ts:9903` (beside `localInspectorEnabled`), persist `personaRepositoryAccessEnabled` onto `captured.context.evidence` and `captured.raw.evidence`.
     - Update all `workflowRequiresRepositoryCapture` call sites in `manager.ts` and `store.ts` to pass `personaRepositoryAccessEnabled` derived from the submission's captured evidence (`version` + `evidence.personaRepositoryAccessEnabled !== false`, with built-in fallback when degraded).
   - In `engine.ts` (`executePersona`, around line 1304 & 1531):
     - Determine `wantsRepository = node.persona.repositoryAccess === "read"`.
     - Determine `canDegrade = workflowAllowsPreviewDegradation(version)`.
     - Determine `capturedAllowed = context.data.evidence.personaRepositoryAccessEnabled !== false`.
     - Compute `readRepository = wantsRepository && (!canDegrade || (capturedAllowed && featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)))`.
     - Record `degraded = wantsRepository && !readRepository` on the attempt so UI surfaces can display the truthful degraded state.
     - Pass `readRepository` into `buildPersonaPrompt(..., readRepository)` (Phase 2 contract) so degraded runs emit zero MCP instructions.
     - In the execution loop (`engine.ts:1531`), if `wantsRepository && !featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)`:
       - For custom workflows (`!canDegrade`): keep `handleInfrastructureFailure(..., "Persona repository access preview is off", true)`.
       - For built-in workflows (`canDegrade`): if an active MCP workload was killed mid-round by `RepositoryReview.current(id)` when the flag flipped OFF, let the retry degrade cleanly to `readRepository = false` (via `LlmRunner`) and call `this.store.releaseUnusedRepositoryClaims(run.id)` once no active MCP readers remain so the unused snapshot claim and Phase 1 shared view clean up immediately!
     - Keep Gemini fail-fast check (`if (readRepository && !repositoryProvider)`) untouched: when `readRepository` is `true`, Gemini fails fast with clear `Settings > Models` guidance; when degraded (`readRepository === false`), Gemini works normally as a tool-less prompt-only judge!

5. **Dashboard UI & Feature-Flag Copy (`src/web/workflows/`, `src/shared/feature-flag-registry.ts`):**
   - `src/web/workflows/WorkflowRuns.tsx`:
     - Update `useFrozenAccessLabel(attempt)` to return `"Prompt-only (repository access preview off)"` when `attempt.persona.repositoryAccess === "read"` AND the attempt recorded degraded execution, `"Read-only repository access"` when MCP ran, and `"No repository access"` when `none` (and preview is on).
     - Ensure `persona_login_refreshed` timeline events render cleanly with a clear label (matching `local_inspector_login_refreshed`).
   - `src/web/workflows/WorkflowVersionHistory.tsx`:
     - On line 92, when `node.persona.repositoryAccess === "read"` and `!accessPreview`, render `"Read-only repository access (runs prompt-only while preview is off)"` for built-in versions (`isBuiltinWorkflowId(version.workflowId)`) and `"Read-only repository access (requires preview flag)"` for custom versions.
   - `src/web/workflows/PersonaEditor.tsx`:
     - Update line 920's built-in explanation so it accurately explains that review built-in Personas default to read-only access on current built-in versions when the preview flag is enabled, and local overrides apply to operator-published workflows.
   - `src/shared/feature-flag-registry.ts`:
     - Update `PERSONA_REPOSITORY_ACCESS_FLAG_ID` description to note that turning on the preview enables read-only repository MCP access on current built-in review workflows as well as configured custom Personas.

6. **Documentation (`docs/repository-review-workloads.md`, `docs/workflows.md`):**
   - Update `docs/repository-review-workloads.md` to document:
     - Shared refcounted read-only materialized views (lazy 1x per round, cleaned up between rounds).
     - Built-in workflow preview degradation vs. custom fail-closed behavior and live kill-switch.
     - Persona `workflow:persona` spend reporting and mid-review OAuth token-rotation retry (replacing line 681 *"Personas with read access do not retry yet"*).
   - Update `docs/workflows.md` where built-in review workflows and Persona repository access are described.
   - Verify `node scripts/check-doc-links.mjs` passes.

7. **Tests & Playwright E2E:**
   - Update `test/builtin-personas.test.ts`, `test/builtin-workflows.test.ts`, `test/builtin-workflows-store.test.ts`, `test/builtin-workflows-web.test.ts` for the new built-in defaults, override-to-`none` round-trip, and 6 new immutable workflow versions (explicitly asserting historical versions stay byte-identical at `"none"`!).
   - Add degradation & kill-switch tests in `test/workflow-builtin-repository-access.test.ts` (built-in flag OFF -> prompt-only, custom flag OFF -> fail-closed, mid-round flag OFF -> kill-switch + clean degraded retry + shared view/claim cleanup, Gemini fail-fast when flag ON vs allowed when degraded).
   - Update and extend `e2e/specs/workflow-persona-repository-access.spec.ts` (zero model tokens, zero `data-testid`) to cover:
     - Built-in review Persona defaults to `"read"` and can be overridden to `"none"` and saved across reload (`PersonaEditor`).
     - Built-in review workflow with flag OFF displays the prompt-only preview note in `WorkflowVersionHistory` and runs prompt-only with the honest degraded label in `WorkflowRuns`.
     - Built-in review workflow with flag ON runs multiple judges against faked repository MCP sharing one materialized view, renders `"Read-only repository access"` and repository query audits in `WorkflowRuns`, and cleans up the shared view and digest after the round settles.

## 6. Data, API, and Compatibility Details

- **Historical built-in versions:** Every prior built-in workflow version (e.g., No-Mistakes v1-v24, General v1-v4, Bug Fix v1-v4, Documentation v1-v3, Plan Validation v1-v4, Local Plan Validation v1-v2) MUST remain 100% byte-identical so pinned bindings never change unexpectedly.
- **Additive wire fields:** `personaRepositoryAccessEnabled?: boolean` on `WorkflowContextSnapshot.evidence` and the attempt degraded marker are optional so historical runs parse cleanly.
- **No new `data-testid`:** Follow AGENTS.md (`repository/no-test-ids`); select controls by role/label in Playwright.

## 7. Tests and Verification Commands

```sh
node --test --import ./test/setup-state.mjs --import tsx test/builtin-personas.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/builtin-workflows.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/builtin-workflows-store.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/builtin-workflows-web.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/workflow-builtin-repository-access.test.ts
npm run typecheck
npm run lint
npm run konsistent
node scripts/check-doc-links.mjs
npm run build
npm run smoke
node --import tsx scripts/probe-repository-providers.mjs
npx playwright test e2e/specs/workflow-persona-repository-access.spec.ts
```

## 8. Merge and Exit Criteria

- All 14 review built-in Personas default to `"read"`, `sidekick`/`copilot` remain `"none"`, and explicit overrides back to `"none"` persist and round-trip through backup/restore.
- All 6 built-in workflows ship a new immutable `"read"` version while all prior versions stay byte-identical at `"none"`.
- Built-in workflows degrade cleanly to prompt-only when `persona-repository-access` is OFF; custom `read` workflows remain fail-closed; flipping the flag OFF mid-round triggers the live kill-switch and releases unused claims + shared view.
- Dashboard UI shows honest active vs degraded labels across `WorkflowRuns`, `WorkflowVersionHistory`, and `PersonaEditor`.
- Focused unit/integration tests, `typecheck`, `lint`, `konsistent`, `check-doc-links`, `build`, `smoke`, provider probes, and the Playwright E2E spec all pass.
- Ask the developer whether this feature should receive a "What's new" card in `src/server/whats-new-registry.ts` upon completion (per AGENTS.md).

## 9. Downstream Handoff

This is the final phase of the plan. After Phase 3 merges, operators can enable `persona-repository-access` in Settings > Features to test real multi-judge built-in reviews and gather the spend, latency, query-count, shared-view, and Gemini-demand metrics listed in [plan.md](plan.md) before deciding whether to promote the flag to `default-on` in a future follow-up.

## 10. Cross-Phase Audit Record

- **Complete Plan Coverage Audit:**
  - Decisions 1 & 6 (all 6 built-in workflows + 14 review built-in Persona defaults): owned by Phase 3.
  - Decisions 2 & 3 (preview flag + built-in degradation + custom fail-closed + live kill-switch): owned by Phase 3.
  - Decisions 4 & 5 (shared refcounted read-only view, lazy 1x per round, cleaned up between rounds): owned by Phase 1.
  - Decision 7 (Claude/Codex fail-fast): preserved across Phases 1-3, explicitly verified in Phase 3 tests.
  - Decisions 8 & 9 (`reportLlmSpend`, `ReviewCredentialMemory`, shared + role-aware MCP guidance): owned by Phase 2, wired into runtime degradation in Phase 3.
- **No Unowned Gaps or Circular Dependencies:** Every source-plan requirement is owned by exactly one phase; Phase 1 and Phase 2 are file-disjoint and merge-order-independent; Phase 3 depends directly on Phase 1 and Phase 2 and leaves the repository fully operable, documented, and E2E-verified.
