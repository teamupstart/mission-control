# Built-in Workflow Persona Repository Access Plan

Status: Approved for phased implementation
Repository: `mission-control` (`repo-01`)
Target slug: `builtin-persona-repository-access`
Feature flag: `persona-repository-access` (remains `stage: "preview"`)
Phased index: [phased-plan.md](phased-plan.md)

## Executive Summary

Enabling repository MCP access for all built-in workflow Persona judges is **not a simple toggle today**, although 80-90% of the underlying runtime (`src/repository-mcp/server.ts`, `WorkflowRepositoryArtifactService`, `LocalPersonaWorkloadExecutor`, and `RepositoryReview`) is already built and shipped behind the `persona-repository-access` preview flag.

Today, turning `persona-repository-access` ON does **not** activate repository reads for No-Mistakes Review or any other shipped built-in workflow because:

1. All 14 shipped review Personas default to `repositoryAccess: "none"`, and `WorkflowStore.resolvedBuiltins()` ignores any non-`"read"` override fallback.
2. Shipped built-in workflow versions in `src/server/workflows/builtin-workflows.ts` are immutable app data compiled at module load with `repositoryAccess: "none"` frozen into every Persona snapshot. Even overriding all built-in Personas in the UI only affects duplicated custom workflows.
3. Flipping a built-in workflow's nodes to `repositoryAccess: "read"` without a degradation path would hard-block every run whenever `persona-repository-access` is OFF (`src/server/workflows/manager.ts:9629`).
4. While all judges in a submission already share **one** sealed content-addressed snapshot (`workflow-repositories/digests/<digest>` - no Git worktree is cloned), each individual judge currently materializes its **own full duplicate loose-object lease directory** (`leases/<leaseId>`) by re-verifying, zlib-compressing, and writing every object. Across 8 No-Mistakes judges (2-3 running in parallel) sharing a single 2 GiB temporary storage allowance, this wastes I/O and risks `artifact_storage_limit` failures.
5. Two production parity gaps exist on the Persona repository-workload path compared to Local Inspector: Persona repository reviews never report LLM spend to `usage_ledger` (`reportLlmSpend` is gated to `inspector_review`), and they lack mid-review OAuth token-rotation retry (`ReviewCredentialMemory`).

This plan resolves every gap above across all 6 shipped built-in workflows, refactors per-judge lease duplication into one lazy, shared, refcounted read-only materialized object view per digest (cleaned up between review rounds), adds safe flag-off degradation for built-in workflows while preserving fail-closed semantics for custom workflows, closes both spend and auth-rotation parity gaps, and adds lightweight shared plus role-aware MCP guidance.

---

## Codebase Investigation Findings

### What Works Today vs. What Does Not

| Capability | Current state in codebase | Gap to enable for built-in workflows |
| --- | --- | --- |
| Repository MCP server (`src/repository-mcp/server.ts`) | Built and smoked (`dist/repository-mcp/server.mjs`). Exposes 8 read-only tools (`read`, `search`, `glob`, `git_status`, `git_diff`, `git_show`, `git_log`, `git_blame`), path deny policy, secret scrubbing, cursors, handles, and audit seals. | None. Already strictly read-only against `objectDirectory`. |
| Sealed exact-state snapshot (`WorkflowRepositoryArtifactService`) | Already seals **one** content-addressed snapshot per submission (`digests/<digest>`) capturing `HEAD`, `index`, `worktree`, nonignored untracked files, and `base` with sensitive blobs omitted. | None for capture/sealing itself; all judges and Local Inspector already share the digest. |
| Cleanup between review rounds | Already implemented (`releaseUnusedRepositoryClaims` in `store.ts` + async verified deletion in `service.ts`). Returning changes to the author releases the round's claim as soon as active readers settle; terminal runs and startup recovery clean up leftovers. | Extend cleanup trigger so the new shared materialized view tears down together with claim/reader release between rounds. |
| Materialized object view per judge | **Gap:** `materialize()` (`service.ts:1080`) allocates a separate `leases/<leaseId>` directory per workload and re-verifies, zlib-compresses, and writes every object (`format.ts:208-231`). | Refactor to one shared, refcounted read-only materialized object directory per digest, lazily created on first reader and torn down when claims and readers release. |
| Built-in Personas & Workflows | **Gap:** All 14 review Personas in `builtin-personas.ts` default to `"none"`; `store.ts:3520` hardcodes `"none"` when no override row exists; all 6 built-in workflows freeze `"none"`. | Flip the 14 review built-in Personas to `"read"` (keeping `sidekick` and `copilot` at `"none"`), fix `resolvedBuiltins()`, and append a new immutable version to each of the 6 built-in workflows while freezing prior versions at `"none"`. |
| Feature-flag gate (`persona-repository-access`) | **Gap:** `stage: "preview"` (default OFF). `manager.ts:9629` and `engine.ts:1531` hard-block any workflow containing `read` nodes when OFF. | Capture flag state per submission for built-in workflows; degrade built-in `read` nodes cleanly to prompt-only when OFF, keep live kill-switch on flag-off, and keep custom `read` workflows fail-closed. |
| Spend telemetry (`reportLlmSpend`) | **Gap:** `repository-review.ts:295` reports spend only when `purpose === "inspector_review"`. `persona_review` bypasses `LlmRunner` and drops spend from `usage_ledger`. | Report `role: "workflow:persona"` through `reportLlmSpend` for both Claude and Codex Persona repository workloads. |
| OAuth token-rotation retry | **Gap:** `engine.ts:2243` wires `ReviewCredentialMemory` only for Local Inspector; `engine.ts:1547` passes no credential memory for Persona workloads. | Wire `ReviewCredentialMemory` into Persona repository execution with one fresh-read retry inside the attempt deadline. |
| Prompt guidance | **Gap:** `prompt.ts:261` appends one generic sentence for `repositoryAccess === "read"`. Built-in Persona Markdown was written for prompt-only diffs. | Add compact shared MCP usage discipline plus lightweight role-aware guidance in `prompt.ts` without bloating prompt-only runs. |

### Clarifying the Worktree Mental Model

The repository MCP server does **not** clone or check out a Git worktree (unlike deterministic `typecheck`/`test`/`lint` commands, which lease detached worktrees via `src/server/workflows/check-lease.ts`). Instead:

1. **At submission capture** (`manager.ts`), `WorkflowRepositoryArtifactService` seals one content-addressed snapshot directory under `workflow-repositories/digests/<digest>` containing uncompressed verified Git object files and `manifest.json` (with sensitive-path blobs excluded).
2. **At judge execution** (`persona-workload/git.ts`), `repositoryGit` creates a tiny disposable bare Git wrapper in `tmpdir()` per command, points `GIT_OBJECT_DIRECTORY` at the materialized loose-object directory with `--no-optional-locks` and `GIT_OPTIONAL_LOCKS=0`, and reads `shallow` if present. It **never writes** into `objectDirectory` (all object files are mode `0o400`).
3. Because `objectDirectory` is strictly read-only, all 8 judges across Stages 2, 3, and 4 plus Local Inspector can safely read from **one shared materialized object directory per digest** while each judge retains its own isolated provider home, credentials directory, stdio MCP process, budgets, cursor HMAC secret, and audit journal.

### Compromises, Trade-offs, and Operational Challenges

| Category | Compromise or Challenge | Impact & Mitigation in This Plan |
| --- | --- | --- |
| **Provider compatibility** | Repository MCP workloads only support **Claude Code** (`>= 2.1.319`) and **Codex** (`>= 0.166.0`). **Gemini** is hard-blocked (`src/shared/repository-access.ts:476`, `engine.ts:1306`). | Kept fail-fast by design (no unverified tool lockdown for Gemini). Operators running Gemini keep `persona-repository-access` OFF (built-ins stay prompt-only) or assign Claude/Codex to review roles. Gemini adapter remains a separate follow-up. |
| **Cost & token amplification** | Each judge shifts from 1 single-turn tool-less call to an isolated CLI + stdio MCP session capable of multi-turn tool calls (up to 128 calls / 32 MiB / 10 min per judge). | Shared + role-aware MCP guidance steers judges to inspect `workflow-diff` first and call MCP selectively. Wiring `reportLlmSpend` gives immediate cost visibility before promoting the preview flag. |
| **Wall-clock latency** | Subprocess cold start (`--version`, `codex mcp list --json`, Node MCP spawn) plus multi-turn tool loops increase per-round duration across 3 sequential Persona stages in No-Mistakes Review. | Lazy 1x-per-round shared materialization removes 7-8 redundant verify/compress/write cycles per round (and avoids materializing at all when Stage 1 checks fail). |
| **Upfront snapshot sealing cost** | Sealing happens during submission capture (before Stage 1 `typecheck`/`test`/`lint`) so the exact dirty checkout matches the captured diff and transcript even if files change later. | Invariant preserved; submissions failing Stage 1 still skip materialization (lazy on first reader) and release their claim promptly. |
| **Storage & capture hard ceilings** | Capture fails closed on: unmerged index, any file > 64 MiB, > 512 MiB unique required blobs, > 512 MiB worktree scan, > 200,000 entries, or a nonempty blob shared with a sensitive path in the last 2,048 commits. Shared temp pool is 2 GiB. | Shared materialized views cut concurrent Stage 3/4 temporary storage footprint by 3x per run (and up to Nx across concurrent runs sharing a digest). Capture ceilings remain unchanged as security/memory bounds. |
| **Prompt size & retry contract** | Read-enabled Personas enforce a finite `PERSONA_WORKLOAD_PROMPT_CHARS` limit (falling back to `"brief"` evidence notes if needed) and disable `direct_conversation_v1` citation-correction resume (`engine.ts:1466`). | Keep shared + role-aware MCP guidance compact so prompts stay comfortably below `PERSONA_WORKLOAD_PROMPT_CHARS`. |
| **Strict CLI build & token lifetime** | Requires exact non-prerelease CLI version banners (`codex-cli >= 0.166.0`, `Claude Code >= 2.1.319`) and OAuth access tokens that do not expire before the 10-minute attempt deadline (copied tokens cannot self-refresh). | Adding `ReviewCredentialMemory` fixes mid-round rotation by another CLI process; pre-expired logins still surface clear repair guidance. |
| **Existing bindings & custom workflows** | Appending new built-in workflow versions does not retroactively mutate existing pinned bindings. Flipping review `BUILTIN_PERSONAS` to `"read"` means existing custom workflows referencing them will show as outdated in Version History and gain `"read"` on their next publish unless overridden. | Explicitly preserved as operator-controlled: historical built-in versions stay byte-identical at `"none"`, and operators can override any built-in Persona back to `"none"` via `persona_builtin_overrides`. |

---

## Adopted Decisions (from Grill Interview & Final Review)

Every decision below was explicitly settled by the operator across Grill Rounds 1-2 and the final plan review, and is binding for implementation:

1. **Workflow and judge scope (Round 1 + Round 2):** Enable repository MCP access across **all 6 shipped built-in workflows** - `No-Mistakes Review (High Rigor)`, `General Review`, `Bug Fix Review`, `Documentation Review`, `Plan Validation`, and `Local Plan Validation` - for all judge nodes in each workflow.
2. **Rollout gate (Round 1):** Keep gated behind the `persona-repository-access` preview feature flag (`stage: "preview"`), degrading built-in `read` nodes to prompt-only when the flag is OFF.
3. **Flag-off degradation boundary & mid-round behavior (Round 2):** Degrade **shipped built-in workflows only** when `persona-repository-access` is OFF (captured per submission for round consistency, while keeping the live kill-switch when the flag is flipped OFF mid-round); keep operator-published custom `read` workflows fail-closed.
4. **Shared materialized view architecture (Round 1):** Refactor per-judge loose-object leases into **one shared, refcounted read-only materialized object directory per digest** across all judges (and Local Inspector) in the round.
5. **Shared materialized view lifecycle (Round 2):** Materialize **lazily on the first reader** (so Stage 1 check failures pay zero materialization cost) and keep the shared view warm across sequential stages within a round until the round's submission claim and all active readers release (1x materialization per round, cleaned up between review rounds).
6. **Built-in Persona catalog defaults (Round 2):** Flip the default `repositoryAccess` on all 14 review `BUILTIN_PERSONAS` to `"read"` (leaving non-review built-ins `sidekick` and `copilot` at `"none"`, while allowing explicit local overrides back to `"none"`).
7. **Unsupported providers (Round 1):** Keep the fail-fast Claude Code / Codex requirement with clear operator guidance (no silent Gemini fallback; Gemini adapter remains a separate follow-up).
8. **Parity fixes (Round 1):** Include **both** LLM spend telemetry (`reportLlmSpend`) and mid-review OAuth token-rotation retry (`ReviewCredentialMemory`) for Persona repository workloads.
9. **Prompt guidance and budgets (Round 1):** Keep current safety budgets (`128` calls / `32 MiB` / `10 min` attempt / `1 MiB` per call) as upper bounds and add lightweight shared plus role-aware MCP guidance.
10. **Implementation follow-up (Plan Review):** Create phased implementation plan (`phased-plan`) and schedule dependency-linked implementation tasks.

---

## Architecture & Load-Bearing Flows

### Flow 1: Shared Refcounted Materialized View (Before vs. After)

```mermaid
flowchart LR
  subgraph Before["Before: Per-Judge Duplicate Leases (Up to 8-9x per round)"]
    D1["Sealed Digest\ndigests/<digest>"] --> L1["Lease A (copy+zlib)\nleases/<uuid-1>"]
    D1 --> L2["Lease B (copy+zlib)\nleases/<uuid-2>"]
    D1 --> L3["Lease C (copy+zlib)\nleases/<uuid-3>"]
    L1 --> J1["Judge 1\nProvider + MCP"]
    L2 --> J2["Judge 2\nProvider + MCP"]
    L3 --> J3["Judge 3\nProvider + MCP"]
  end

  subgraph After["After: 1x Lazy Shared Read-Only View per Digest"]
    D2["Sealed Digest\ndigests/<digest>"] -->|"Lazy 1x on first reader\n(after Stage 1 checks pass)"| SV["Shared Read-Only View\nleases/<viewId> (mode 0400)\nrefcounted by claims + readers"]
    SV -->|"Isolated home, creds,\nMCP, budgets, audit"| AJ1["Stage 2-4 Judges (8x)\n+ Local Inspector"]
    SV -.->|"Round ends or returns for repair:\nclaim + readers = 0 -> verified delete"| CL["Cleaned Up\nBetween Rounds"]
  end
```

### Flow 2: Built-in Submission Capture, Preview-Flag Degradation & Workload Execution

```mermaid
flowchart TD
  Sub["New Submission (Built-in vs Custom Workflow)"] --> CheckFlag{"persona-repository-access\nfeature flag ON?"}
  CheckFlag -->|"OFF + Custom read workflow"| Block["Fail closed:\nPersona repository access preview is off"]
  CheckFlag -->|"OFF + Built-in workflow"| Degrade["Record personaRepositoryAccessEnabled=false\nSkip repo capture (unless Local Inspector ON)\nRun Personas via tool-less LlmRunner"]
  CheckFlag -->|"ON"| Seal["Record personaRepositoryAccessEnabled=true\nSeal 1x digest + provisional/active claim"]
  Seal --> Stage1["Stage 1 Checks\n(typecheck / test / lint)\nNo materialization yet"]
  Stage1 -->|"Pass"| Reader["Persona Stage 2-4\n(or Local Inspector)"]
  Reader --> ProviderCheck{"Resolved provider in\nClaude / Codex?"}
  ProviderCheck -->|"No (e.g. Gemini)"| FailFast["Fail fast with clear\nSettings > Models guidance"]
  ProviderCheck -->|"Yes"| SharedMat["Acquire shared view for digest\n(1x materialize, single-flight)"]
  SharedMat --> Exec["Isolated Provider + stdio MCP\n+ ReviewCredentialMemory (1 auth retry)\n+ Live kill-switch on flag OFF"]
  Exec -->|"Terminal"| Spend["reportLlmSpend (workflow:persona)\n+ Verify repository citations\n+ Release reader ref"]
  Spend -->|"Round finishes or fails to author"| Release["releaseUnusedRepositoryClaims\n-> Teardown shared view + digest"]
```

---

## Detailed Design

### 1. Shared, Refcounted Read-Only Materialized View

**Goal:** Eliminate redundant per-judge loose-object verification, zlib compression, and disk writes across parallel and sequential judges while preserving every existing crash-recovery, storage-accounting, and isolation invariant.

#### Database Schema (`src/server/db.ts`)
Currently `workflow_repository_local_owners.lease_id` has a `UNIQUE` constraint (1:1 workload-to-lease directory). Add an additive table and non-unique reference column so upgrades and in-flight pre-upgrade rows remain intact:

1. Create `workflow_repository_shared_views`:
   - `id TEXT PRIMARY KEY` (UUID directory name under `workflow-repositories/leases/<id>`)
   - `digest TEXT NOT NULL REFERENCES workflow_repository_artifacts(digest) ON DELETE CASCADE`
   - `nonce TEXT NOT NULL`
   - `state TEXT NOT NULL CHECK (state IN ('creating','ready','releasing','deleted'))`
   - `device TEXT`, `inode TEXT`, `byte_count INTEGER NOT NULL DEFAULT 0`
   - `cleanup_claimed INTEGER NOT NULL DEFAULT 0`
   - `created_at INTEGER NOT NULL`, `deleted_at INTEGER`
   - Partial unique index: `CREATE UNIQUE INDEX IF NOT EXISTS idx_repository_shared_views_active_digest ON workflow_repository_shared_views(digest) WHERE state IN ('creating','ready')` so at most one active shared view exists per digest.
2. Add additive columns on `workflow_repository_local_owners`:
   - `shared_view_id TEXT REFERENCES workflow_repository_shared_views(id)` (nullable, non-unique, indexed on `shared_view_id`).
   - `shared_view_released INTEGER NOT NULL DEFAULT 0` (marks when this workload's reader reference to `shared_view_id` has been released after its provider process group is confirmed empty).
   - Keep existing `lease_id` / `lease_nonce` / `lease_cleanup_claimed` / `lease_deleted` untouched so pre-upgrade rows recover cleanly through the legacy path.

#### Single-Flight Lazy Materialization & Refcounting (`src/server/workflows/repository-artifact/service.ts` & `ownership.ts`)
1. **Materialize (`service.materialize(request, signal)`):**
   - Validate `checkRequest(identity)` (active submission claim + live flag/ownership check).
   - Look up an active shared view for `identity.digest` (in-memory single-flight map backed by `workflow_repository_shared_views`):
     - If a `ready` shared view exists and its verified directory identity (`dev`, `ino`) still matches, **reuse it immediately** without re-verifying or re-compressing objects.
     - If another concurrent judge (e.g., Stage 3's 3 parallel judges) is currently materializing `identity.digest`, **await the same in-flight promise** (single-flight), honoring this caller's `signal` without aborting the shared materialization while another waiter remains.
     - Otherwise, allocate one `leases/<viewId>` directory, verify `digests/<digest>` once, zlib-compress and write `objects/xx/yyyy` (mode `0o400`) and `shallow` once, record `device`/`inode`/`byte_count` in `owner.json` and `workflow_repository_shared_views` (`state = 'ready'`), and charge `RepositoryArtifactStorage` **once** for that digest.
   - Atomically attach the workload's reference in SQLite (`UPDATE workflow_repository_local_owners SET shared_view_id=?, shared_view_released=0 WHERE workload_id=? AND shared_view_id IS NULL`) before returning the `RepositoryViewLease` (for every resolved caller, whether initiator, single-flight waiter, or reuse caller).
   - Update `LocalRepositoryWorkloadOwnership.runProvider` (`local-ownership.ts:110`) launch gate so a workload using `shared_view_id` verifies `shared_view_id IS NOT NULL AND shared_view_released=0` (and legacy rows keep checking `lease_id IS NOT NULL`).
   - All per-attempt data (audit journal, descriptor JSON, provider `HOME`, `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `bin/node` symlink) remains inside the workload's own `mission-repository-workload-*` temp root.

2. **Reader Release & Between-Round Cleanup:**
   - When a judge finishes (`lease.release()` / `local.confirmClosed()`):
     - Confirm the provider process group is empty (`group_pid IS NULL`) and remove the workload's private `mission-repository-workload-*` home.
     - Mark `shared_view_released = 1` on `workflow_repository_local_owners` in SQLite.
     - Check whether `canRemoveSharedView(viewId)` is now true:
       - Zero active submission claims for `digest` (`workflow_repository_snapshot_claims WHERE digest=? AND state!='released'`), **AND**
       - Zero unreleased reader references (`workflow_repository_local_owners WHERE shared_view_id=? AND (group_pid IS NOT NULL OR shared_view_released=0)`).
     - While the round is still open (between Stage 2 -> Stage 3 -> Stage 4 -> Local Inspector), the submission claim is still `active`, so the shared view stays warm (1x materialization per round).
   - When a round returns changes to the author, completes, or terminates (`store.releaseUnusedRepositoryClaims(runId)` / `service.release(submissionId)`):
     - Releasing the last submission claim for `digest` checks BOTH `scheduleSharedViewCleanup(digest)` AND `scheduleDigestCleanup(digest)`.
     - Once all active readers settle (`shared_view_released = 1`), `drainSharedView(viewId)` transitions the shared view to `releasing`, removes `objects/` and `shallow` via the existing verified native file-removal worker (`drainReaderLease` pattern), marks `state = 'deleted'`, frees the `RepositoryArtifactStorage` charge, and triggers `scheduleDigestCleanup(digest)` (since `canRemove(digest)` also requires no undeleted shared views for `digest`).
   - **Startup & Maintenance Reconciliation (`reconcile()`):**
     - Recognizes shared-view directories via `workflow_repository_shared_views`, restores their byte charges into `RepositoryArtifactStorage`, cleans up any `creating` or unreferenced `ready`/`releasing` views whose claims and process groups are empty, and preserves legacy per-workload `lease_id` recovery unchanged.

---

### 2. Built-in Persona Defaults & Immutable Workflow Versioning

#### Built-in Persona Catalog (`src/server/workflows/builtin-personas.ts` & `store.ts`)
1. Flip default `repositoryAccess` to `"read"` for all **14 review built-in Personas** in `builtin-personas.ts`:
   - `intent-conformance-judge`, `test-coverage-judge`, `code-risk-reviewer`, `code-quality-judge`, `code-design-reviewer`, `test-evidence-auditor`, `documentation-steward`, `slop-filter`, `root-cause-regression-judge`, `documentation-consistency-judge`, `conciseness-reference-judge`, `plan-consistency-judge`, `phase-dependencies-judge`, `plan-feasibility-judge`.
   - Explicitly keep non-review resident Personas (`sidekick`, `copilot`) at `repositoryAccess: "none"`.
2. Fix `WorkflowStore.resolvedBuiltins()` (`src/server/workflows/store.ts:3520`):
   - Change `override?.repository_access === "read" ? "read" : "none"` to `override ? override.repository_access : persona.repositoryAccess`.
   - Verify `settings-backup` / restore (`store.ts:4395` `personaContent`) and `WorkflowLibrary.tsx:351` drift checks so `"read"` defaults and `"none"` overrides round-trip faithfully.

#### Built-in Workflow Versioning (`src/server/workflows/builtin-workflows.ts`)
1. Extend `BuiltinPersonaExecutionRouting` with an optional `repositoryAccess?: PersonaRepositoryAccess` override applied inside `builtinPersonaSnapshot()`.
2. Add an `appendRepositoryAccessVersion(versions)` helper that freezes `repositoryAccess: "none"` onto **every historical version** (100% byte-identical) and appends one new current version with `repositoryAccess: "read"` on all Persona nodes.
3. Apply `appendRepositoryAccessVersion(...)` as the outermost version transform on **all 6 shipped built-in workflows**:
   - `No-Mistakes Review (High Rigor)`: **v25** (8 judges)
   - `General Review`: **v5** (6 judges)
   - `Bug Fix Review`: **v5** (6 judges)
   - `Documentation Review`: **v4** (4 judges)
   - `Plan Validation`: **v5** (4 judges)
   - `Local Plan Validation`: **v3** (4 judges)

---

### 3. Preview-Flag Degradation (Built-in Only) & Live Kill-Switch

1. **Helper predicates (`src/shared/builtin-workflow.ts` & `src/shared/workflow.ts`):**
   - Add `isBuiltinWorkflowId(id: string): boolean` beside `BUILTIN_WORKFLOW_ID_PREFIX` in `src/shared/builtin-workflow.ts`.
   - Add `workflowAllowsPreviewDegradation(version: Pick<WorkflowVersion, "workflowId">)` returning `isBuiltinWorkflowId(version.workflowId)`.
2. **Submission-level posture capture (`src/server/workflows/manager.ts`, `src/shared/workflow.ts`, `src/shared/protocol.ts`):**
   - Mirror `localInspectorEnabled` on `WorkflowContextSnapshot.evidence`: add optional `personaRepositoryAccessEnabled?: boolean` captured at submission start from `featureEnabled(PERSONA_REPOSITORY_ACCESS_FLAG_ID)` when the graph has any `read` Persona node.
   - When `persona-repository-access` is OFF: built-in workflows skip repository capture for Personas (still capturing if Local Inspector needs it) and run Persona nodes via `LlmRunner`; custom workflows with `read` nodes fail closed with `"Persona repository access preview is off"`.
3. **Mid-round flag toggles (`src/server/workflows/engine.ts` & `repository-review.ts`):**
   - Flag OFF -> ON mid-round: current round finishes consistently on prompt-only; next submission/round uses MCP.
   - Flag ON -> OFF mid-round: `RepositoryReview.current(id)` preserves its 250ms live kill-switch and aborts active MCP workloads; on built-in workflows, retries and remaining nodes degrade cleanly to prompt-only and release unused snapshot claims + shared view; custom workflows remain fail-closed.
   - Record effective degraded status on the attempt so dashboard surfaces report honestly whether MCP was active or degraded.

---

### 4. Persona Repository Workload Parity Fixes

#### A. LLM Spend Telemetry (`src/server/workflows/repository-review.ts`)
- Generalize `reportInspectorSpend` (`repository-review.ts:495`) to `reportRepositorySpend(purpose, execution, result)`: map `purpose === "inspector_review" ? "inspector:review" : "workflow:persona"`, call it unconditionally once `terminal` is accepted for both Claude and Codex (`codexTokenSplit`), and keep `workflow_llm_calls.cost_usd` persistence intact.

#### B. Mid-Review OAuth Token-Rotation Retry (`src/server/workflows/engine.ts`)
- Wrap Persona repository workload dispatch at `engine.ts:1547` with `ReviewCredentialMemory` (mirroring `reviewLocally` at `engine.ts:2243-2267`): allow 1 fresh-read retry inside the same attempt deadline on `ProviderFailure` with `kind === "authentication"`, create a fresh `workflow_llm_calls` row for the retry, and record a `persona_login_refreshed` workflow event without raising an operator card.

---

### 5. Shared + Role-Aware Repository MCP Prompt Guidance

- Keep existing safety budgets (`128` calls / `32 MiB` / `10 min` / `1 MiB` per call / `10s` per call) as upper bounds.
- Keep `personas/*.md` untouched so historical built-in versions stay byte-identical and prompt-only runs receive zero extra bytes.
- Add an explicit optional `readRepository = persona.repositoryAccess === "read"` parameter to `buildPersonaPrompt()` (`src/server/workflows/prompt.ts`) so degraded built-in runs omit MCP guidance completely.
- Emit a compact `# Repository MCP guidance` block when `readRepository` is true containing shared discipline (check `workflow-diff` first, avoid re-reading complete diff files, prefer narrow `read`/`search`, respect `history_boundary`/`revision_out_of_range`, cite verbatim handles) plus lightweight role-aware hints keyed by `persona.sourcePersonaId` across all 14 review roles.

---

### 6. Dashboard UI Surfaces & Documentation

- `src/web/workflows/WorkflowRuns.tsx`: Display `"Prompt-only (repository access preview off)"` on degraded built-in attempts instead of `"Read-only repository access"`, and render `persona_login_refreshed` timeline events cleanly.
- `src/web/workflows/WorkflowVersionHistory.tsx`: Display `"Read-only repository access (runs prompt-only while preview is off)"` on built-in `read` nodes when `accessPreview` is OFF.
- `src/web/workflows/PersonaEditor.tsx` & `src/shared/feature-flag-registry.ts`: Update built-in override guidance and preview flag description for default-`"read"` review built-ins.
- `docs/repository-review-workloads.md` & `docs/workflows.md`: Document shared refcounted views, built-in preview degradation, Persona spend telemetry, and Persona login-refresh retry.

---

## Verification & Rollout

- Unit/integration tests for shared views, built-in catalog & 6 workflow versions, preview degradation & live kill-switch, spend & credential retry, and prompt guidance.
- Playwright E2E specs (`e2e/specs/workflow-persona-repository-access.spec.ts`) updated for default-`"read"` review built-ins, built-in flag-OFF degradation vs flag-ON faked MCP review, and overriding a built-in back to `"none"`.
- Build, smoke (`npm run build && npm run smoke`), `npm run typecheck`, `npm run lint`, `npm run konsistent`, and `node --import tsx scripts/probe-repository-providers.mjs`.
- Keep `persona-repository-access` at `stage: "preview"` until real-world spend, latency, query counts, shared-view teardown, and Gemini demand are evaluated.

*(At implementation completion, ask the developer whether this feature should receive a "What's new" card in `src/server/whats-new-registry.ts`.)*
