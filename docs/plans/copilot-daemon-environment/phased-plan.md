# Copilot daemon environment visibility: phased implementation

**Source plan:** [`plan.md`](plan.md), managed plan `9a3e5f3a-07e4-4688-a9a9-40676b6867e5`
(issue [#2625](https://github.com/teamupstart/mission-control/issues/2625)). The operator
approved decisions D1 through D4 on review `7cfd1540-d036-4b51-a6d9-fc748bc39936` and
selected **Create phased implementation plan** (D4). This index and the Phase 1 guide are
the complete implementation route.

## Incorporated decisions

| # | Decision | Requirement owned by |
| --- | --- | --- |
| D1 | Scope: daemon coordinates (`stateDir`, `daemon`, `host`), daemon `homeDir`, allowlisted non-secret override variable names (presence only, never raw values), and explicit visibility boundaries; zero subprocesses and zero secret reads | Phase 1 |
| D2 | Host and account identity: short hostname (domain suffix stripped before the first `.`) and daemon OS username (`os.userInfo().username`, `null` if unavailable), alongside `platform`, `arch`, and `runtimeOrigin` | Phase 1 |
| D3 | Feature flag policy: gate under the existing `copilot` flag alone (`requireFeature(COPILOT_FLAG_ID)`), with no separate preview flag or Settings UI surface, recording the exception in `docs/feature-flags.md` beside `voice-practice` | Phase 1 |
| D4 | Post-plan follow-up: create phased implementation plan and schedule dependency-linked tasks | This index and the scheduled Phase 1 task |

## Investigated repository findings

Every assumption in `plan.md` was verified directly against the current repository before
sizing and writing Phase 1:

- **Frozen `STATE_DIR` and `envVar` precedence:** `src/server/index.ts` imports
  `./migrate-state.ts` first, then `src/server/config.ts` freezes `STATE_DIR = stateDir()`.
  In `src/shared/harness-runtime.mjs`, `envVar("HOME", env)` checks `MISSION_HOME`,
  `FLEET_HOME`, then `HARNESS_HOME` using `??`, and `resolveStateDir` checks `if (override)`,
  so an empty string falls through to default `.mission-control` / `.fleet-control` /
  `.ai-harness` resolution.
- **Packaged Electron passes `MISSION_HOME` equal to default:** As documented in
  `src/server/skills/reconcile.ts` and pinned in `test/skills-default-home.test.ts`, the
  packaged macOS desktop app launches the daemon with `MISSION_HOME` pointing at
  `~/.mission-control`. `isDefaultStateHome` uses `statSync(..., { bigint: true })`
  `dev:ino` identity plus canonical path fallback to distinguish the real default home from
  a custom override. Extracting `isDefaultStateHome` to `src/server/state/default-home.ts`
  lets both `src/server/skills/reconcile.ts` and `src/server/copilot/environment.ts` share
  one source of truth.
- **Serving runtime origin:** `servingRuntime()` in `src/server/owned-runtime.ts` already
  computes `origin: "bundled" | "electron-development" | "standalone"` from
  `process.execPath`, `process.versions.electron`, `process.parentPort`, and module path.
  The tool exposes only `origin` (omitting `executable`).
- **Container-safe OS account lookup:** `src/server/state/isolation.ts` guards
  `os.userInfo()` with `try/catch` because containers without an `/etc/passwd` entry throw.
  `readCopilotDaemonEnvironment` must apply the same fallback (`user: null`).
- **Restricted-only Copilot tool contract:** `test/achievements-agent-invisibility.test.ts`
  enforces that every new `copilot_*` tool in `COPILOT_MISSION_MCP_TOOLS` must be listed in
  `MISSION_MCP_RESTRICTED_ONLY_TOOLS` (`src/shared/mission-mcp-calls.ts`), which
  `COPILOT_MISSION_MCP_TOOLS` already spreads in `src/server/mission-mcp.ts`. Adding
  `"copilot_get_daemon_environment"` there automatically hides it from ordinary sessions,
  exposes it to Copilot's restricted server and bundle probe, and includes it in
  `copilotRequirementTools()` for both Claude Code and the Codex fallback
  (`test/codex-sdk-adapter.test.ts`).
- **Bare string literal requirement:** `src/server/mission-mcp.ts` notes that
  `test/mission-mcp.test.ts` scrapes `registerTool("...")` literals from `src/mcp/server.ts`
  and `scripts/smoke-bundles.mjs` resolves exported constants through a hand-maintained map.
  `"copilot_get_daemon_environment"` must be written as a bare string literal in
  `MISSION_MCP_TOOLS`, `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, `COPILOT_WAKE_REFUSED_TOOLS`,
  and `server.registerTool(...)`.
- **Telemetry route accounting:** `test/telemetry-primary-actions.test.ts` scans
  `src/server/copilot/routes.ts` for all `app.post(...)` routes and fails unless every route
  has an owner or an entry in `ACTION_EXCLUSIONS`
  (`src/shared/telemetry-sources/action-exclusions.ts`).
- **Schema collection bounds:** `test/request-collection-bounds.test.ts` walks every schema
  passed to `parseBody` and every MCP tool's `tools/list` JSON Schema. Both
  `CopilotDaemonEnvironmentInputSchema` (`z.strictObject({})`) and
  `CopilotDaemonEnvironmentSchema` (bounded arrays/strings, no `z.custom` or bare
  `z.record`) satisfy it cleanly.
- **Generated personas, knowledge budget, and auto-rollout:** `npm run personas` regenerates
  `src/server/workflows/builtin-personas.generated.ts` (`test/builtin-personas.test.ts`),
  and `npm run copilot-knowledge` regenerates `src/server/copilot/knowledge.generated.ts`
  (`test/copilot-knowledge.test.ts`). `copilot/rules.md` currently uses roughly 500 of its
  1,400-token manifest budget, leaving ample headroom. Because `copilotLaunchInputsHash` in
  `src/server/copilot/supervisor.ts` hashes `COPILOT_DIGEST_HASH`, `SERVICE_VERSION`, and
  Copilot's Persona guidance, live Copilot runs restart cleanly on upgrade at their next
  idle turn.

## Sizing and phase-count rationale

**Estimated gross non-test production code:** **170 to 250 lines** (excluding tests, docs,
and generated outputs):

- `src/shared/copilot-environment.ts`: ~60-80 lines (input/output schemas, allowlisted
  override names, TypeScript types)
- `src/server/state/default-home.ts` + import swap in `src/server/skills/reconcile.ts`:
  ~30-40 lines
- `src/server/copilot/environment.ts`: ~65-90 lines (injectable collector, hostname/user
  sanitization, `stateDir` classification, strict output parse)
- `src/server/copilot/routes.ts` + `src/server/routes.ts` wiring: ~20-25 lines
- `src/shared/mission-mcp-calls.ts`, `src/server/mission-mcp.ts`, `src/mcp/server.ts`,
  `src/shared/telemetry-sources/action-exclusions.ts`: ~25-35 lines

Assumptions:

- No SQLite schema migration is needed.
- No dashboard UI changes or Playwright specs are owed under D3 (`copilot` flag alone).
- Persona, rules, docs, and generated module updates are counted as prose/generated content
  rather than hand-written production logic.

**Why one phase (one-shot):** The estimate sits right at the ~200-line one-shot threshold,
touches a single repository (`mission-control`), has zero migrations and zero UI work, and
forms one tight vertical slice from shared schema through daemon route, MCP tool, Persona
guidance, docs, and tests. Splitting layers into separate PRs would either ship an unused
endpoint without Copilot guidance or split closely coupled registry and contract tests
without improving reviewability or safety.

## Phases

| Phase | File | Repository | Outcome | Direct prerequisites | Flag | Effort |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | [`phase-1-copilot-daemon-environment.md`](phase-1-copilot-daemon-environment.md) | `mission-control` | Add `copilot_get_daemon_environment` (`POST /mcp/copilot/environment`), shared `isDefaultStateHome`, strict allowlist/redaction and Copilot-only non-wake auth, Copilot Persona/rules/docs updates, regenerated assets, and full unit/contract/smoke verification | Planning PR merge | `copilot` (D3) | S |

```mermaid
flowchart LR
  Plan[Planning PR merge<br/>docs/plans/copilot-daemon-environment/] --> P1[Phase 1: Safe daemon environment tool and Copilot guidance]
```

### Concurrency and merge order

- **Single merge unit:** Phase 1 is the only implementation phase. There are no parallel
  sibling phases.
- **Release gate:** Phase 1 depends directly on this planning session (`dependsOnCurrentSession: true`)
  so it stays in the backlog until this plan's Markdown artifacts merge to the default branch.

## Cross-phase contracts

These contracts govern Phase 1 and any future extensions that read or expand Copilot's
daemon-environment visibility:

1. **C1. Tool and route identity.** The MCP tool is the bare literal
   `"copilot_get_daemon_environment"` in `MISSION_MCP_TOOLS`,
   `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, `COPILOT_WAKE_REFUSED_TOOLS`, and
   `src/mcp/server.ts`. Its daemon route is `POST /mcp/copilot/environment`.
2. **C2. Strict allowlist schema.** `src/shared/copilot-environment.ts` owns
   `CopilotDaemonEnvironmentInputSchema` (`z.strictObject({})`),
   `CopilotDaemonEnvironmentSchema` (`z.strictObject(...)`), and
   `COPILOT_ALLOWED_OVERRIDE_ENV_NAMES`. No raw `process.env` dump and no secret-file bytes
   may ever enter the response.
3. **C3. Shared default-home rule.** `src/server/state/default-home.ts` is the single owner
   of `isDefaultStateHome`, imported by both `src/server/skills/reconcile.ts` and
   `src/server/copilot/environment.ts`.
4. **C4. Defense-in-depth authorization.** Access is restricted to Copilot's live system
   resident on operator turns only, enforced simultaneously by
   `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, `COPILOT_WAKE_REFUSED_TOOLS` + `copilotToolGate`,
   and route-level `requireFeature(COPILOT_FLAG_ID)` + `checkToken` + `copilotCaller` +
   `copilotWakeTurn` + `parseBody`.
5. **C5. Telemetry exclusion.** `POST /mcp/copilot/environment` is listed in
   `ACTION_EXCLUSIONS` (`src/shared/telemetry-sources/action-exclusions.ts`) so daemon paths
   and host identifiers never enter Mission Control telemetry.
6. **C6. Generated artifact and bundle freshness.** Editing `personas/copilot.md`,
   `copilot/rules.md`, or `src/mcp/server.ts` requires running `npm run personas`,
   `npm run copilot-knowledge`, and `npm run build` + `npm run smoke` before completion.

## Requirement ownership

| Requirement (`plan.md` / issue #2625) | Owner |
| --- | --- |
| Resolved `stateDir` (`path`, `canonicalPath`, `configuredBy`, `isDefaultLocation` via shared `isDefaultStateHome`) (D1) | Phase 1 |
| Daemon metadata (`serviceVersion`, `runtimeOrigin`, loopback `listen`) and host context (`platform`, `arch`, short `hostname`, OS `user`, `homeDir`) (D1, D2) | Phase 1 |
| Allowlisted non-secret override variable names only (`configOverrides.active`) and explicit `visibility` flags (D1) | Phase 1 |
| Zero raw `process.env` exposure, zero secret reads, strict Zod validation, control-character sanitization | Phase 1 |
| Copilot-only restricted MCP tool, non-wake enforcement, `copilot` flag gate only (D3), Codex fallback parity, telemetry exclusion | Phase 1 |
| Copilot Persona, rules, generated modules, and docs (`docs/copilot.md`, `docs/security.md`, `docs/feature-flags.md`) covering Factory Droid walkthrough | Phase 1 |
| Phased plan index, Phase 1 document, and scheduled backlog task (D4) | Planning session (this bundle) |

## Final verification strategy

Phase 1 is verified locally with:

- Focused unit, route, redaction canary, and contract tests via
  `node --test --import ./test/setup-state.mjs --import tsx ...` covering
  `test/copilot-environment.test.ts` and all impacted contract suites listed in Phase 1.
- Static and doc checks: `npm run typecheck`, `npm run lint`, `npm run konsistent`, and
  `node scripts/check-doc-links.mjs`.
- Runtime bundle verification: `npm run build` and `npm run smoke`.
- Full test suite runs on CI via the pull request.
