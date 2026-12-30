# Phase 1: Safe daemon environment tool and Copilot guidance

Part of [Give Copilot safe visibility into the daemon environment](plan.md), indexed in
[`phased-plan.md`](phased-plan.md). Repository scope: `mission-control` only (single-phase
implementation delivering the entire plan).

## 1. Outcome

Copilot can safely inspect the daemon's resolved state directory and narrow daemon-host
context on operator turns through a new read-only, Copilot-only Mission MCP tool
(`copilot_get_daemon_environment`, backed by `POST /mcp/copilot/environment`).

User-visible and engineering value:

- When asked setup questions such as where to create `FACTORY_API_KEY` for Factory Droid,
  Copilot queries `copilot_get_daemon_environment` and reports the daemon's exact resolved
  state directory (and canonical path if symlinked), whether it is the default location or a
  custom override, the daemon's `homeDir`, `platform`/`arch`, `runtimeOrigin`, short
  hostname, daemon OS user, and active non-secret path-override variable names.
- Copilot clearly distinguishes facts read directly from the daemon from unobserved browser
  machine context and never guesses `MISSION_HOME` from `RESIDENT_STATE_DIR`, resident
  workspace paths, or skill directories.
- Non-Copilot sessions never see the tool; Copilot daily wakes are refused; no raw
  `process.env` or secret file content is ever read or transmitted; and the route is
  excluded from Mission Control telemetry.

## 2. Entry criteria and direct dependencies

- **Direct prerequisite:** This planning pull request must merge to the default branch so
  `docs/plans/copilot-daemon-environment/plan.md`, `phased-plan.md`, and
  `phase-1-copilot-daemon-environment.md` resolve on the base branch.
- **Prior implementation phases:** None (sole implementation phase).
- **Repository scope:** `mission-control` only.

## 3. Scope and non-goals

**In scope:**

- Shared browser-safe contract `src/shared/copilot-environment.ts` (C2).
- Shared filesystem-identity helper `src/server/state/default-home.ts` extracted from
  `src/server/skills/reconcile.ts` (C3).
- Daemon environment collector `src/server/copilot/environment.ts` (`readCopilotDaemonEnvironment`).
- Daemon MCP route `POST /mcp/copilot/environment` in `src/server/copilot/routes.ts`, wired
  in `src/server/routes.ts` (C1, C4).
- Restricted-only MCP registration across `src/shared/mission-mcp-calls.ts`,
  `src/server/mission-mcp.ts`, and `src/mcp/server.ts` (C1, C4).
- Telemetry exclusion in `src/shared/telemetry-sources/action-exclusions.ts` (C5).
- Copilot Persona (`personas/copilot.md`), rules (`copilot/rules.md`), regenerated
  `src/server/workflows/builtin-personas.generated.ts` and
  `src/server/copilot/knowledge.generated.ts` (C6).
- Documentation updates in `docs/copilot.md`, `docs/security.md`, and `docs/feature-flags.md`
  (recording the D3 `copilot`-flag-only exception).
- New unit/route/redaction test suite `test/copilot-environment.test.ts` and targeted updates
  to existing Copilot/MCP contract suites.

**Explicit non-goals:**

- Adding a new preview feature flag or any dashboard UI control (D3 chose `copilot` flag
  alone).
- Reading or returning contents of `FACTORY_API_KEY`, `token`, `voice/decision-key.json`, or
  any other secret file.
- Dumping `process.env` or returning raw values of override variables other than resolved
  `stateDir`.
- Spawning external subprocesses or running Setup checks on this endpoint.
- Opening the endpoint to non-Copilot sessions, other built-in residents, or Copilot daily
  wakes.
- Any SQLite schema migration.

## 4. Repository findings and inherited contracts

Findings verified in this repository:

- `src/server/config.ts` exports `STATE_DIR`, `HOST`, and `PORT`; `STATE_DIR` is frozen at
  module load after `src/server/migrate-state.ts` runs. `src/shared/harness-runtime.mjs`
  exports `envVar`, `resolveStateDir`, and `STATE_DIRS`.
- `src/server/skills/reconcile.ts` contains `isDefaultStateHome(home: string)` (lines
  101-106) and `directoryIdentity(path: string)` (lines 282-285) using
  `statSync(path, { throwIfNoEntry: false, bigint: true })` plus `canonical(path)`.
  Packaged Electron launches set `MISSION_HOME` to `~/.mission-control`; `isDefaultStateHome`
  is what prevents treating that packaged default as a custom override.
- `src/server/owned-runtime.ts` exports `servingRuntime()` returning
  `{ origin: "bundled" | "electron-development" | "standalone", executable, node, electron? }`.
- `src/server/version.ts` exports `SERVICE_VERSION`.
- `src/server/state/isolation.ts` guards `userInfo()` with `try/catch` for containers with
  no `/etc/passwd` entry.
- `src/shared/mission-mcp-calls.ts` defines `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, which
  `COPILOT_MISSION_MCP_TOOLS` in `src/server/mission-mcp.ts` spreads. `test/achievements-agent-invisibility.test.ts`
  asserts that every `copilot_*` tool beyond `copilot_search_docs`, `copilot_read_doc`, and
  `copilot_show` is listed in `MISSION_MCP_RESTRICTED_ONLY_TOOLS`.
- `src/server/mission-mcp.ts` requires bare string literals in `MISSION_MCP_TOOLS` because
  `test/mission-mcp.test.ts` scrapes `registerTool("...")` literals from `src/mcp/server.ts`
  and `scripts/smoke-bundles.mjs` resolves constants via a fixed map.
- `src/server/copilot/routes.ts` registers Copilot MCP routes using `requireFeature(COPILOT_FLAG_ID)`,
  `refuseCaller(c, registry, what)` (`checkToken` + `copilotCaller`), `copilotWakeTurn`, and
  `parseBody`.
- `test/telemetry-primary-actions.test.ts` scans `src/server/copilot/routes.ts` for all
  `app.post(...)` routes and fails unless accounted for in `ACTION_EXCLUSIONS`.
- `test/request-collection-bounds.test.ts` validates that every schema passed to `parseBody`
  and every MCP tool input schema carries explicit collection bounds and compiles via
  `z.toJSONSchema`.
- `src/server/copilot/supervisor.ts` hashes `COPILOT_DIGEST_HASH`, `SERVICE_VERSION`, and
  Copilot's Persona guidance into `copilotLaunchInputsHash`, automatically restarting live
  Copilot runs on upgrade.

Inherited contracts from `phased-plan.md`: **C1** through **C6**, and decisions **D1**,
**D2**, **D3**.

## 5. Implementation steps (execution order)

### Step 1: Shared browser-safe schema (`src/shared/copilot-environment.ts`)

Create `src/shared/copilot-environment.ts` (zero `node:` imports):

- Export `COPILOT_ALLOWED_OVERRIDE_ENV_NAMES` as a `const` tuple of the 16 non-secret
  path/port/executable override variable names:
  ```ts
  export const COPILOT_ALLOWED_OVERRIDE_ENV_NAMES = [
    "MISSION_HOME",
    "FLEET_HOME",
    "HARNESS_HOME",
    "MISSION_PORT",
    "MISSION_WORKSPACE_DIRS",
    "MISSION_EXECUTABLE_PATHS",
    "MISSION_DROID_BIN",
    "MISSION_CLAUDE_BIN",
    "MISSION_CODEX_BIN",
    "MISSION_AGY_BIN",
    "MISSION_PI_BIN",
    "MISSION_GH_BIN",
    "CLAUDE_SKILLS_DIR",
    "CODEX_SKILLS_DIR",
    "GEMINI_SKILLS_DIR",
    "PI_SKILLS_DIR",
  ] as const;
  ```
- Export `COPILOT_STATE_DIR_SOURCES = ["MISSION_HOME", "FLEET_HOME", "HARNESS_HOME", "default", "legacy-default"] as const`.
- Export `COPILOT_RUNTIME_ORIGINS = ["bundled", "electron-development", "standalone"] as const`.
- Export `CopilotDaemonEnvironmentInputSchema = z.strictObject({})`.
- Export `CopilotDaemonEnvironmentSchema = z.strictObject({ ... })` with bounded strings and
  bounded arrays:
  - `daemon`: `z.strictObject({ serviceVersion: z.string().min(1).max(64), runtimeOrigin: z.enum(COPILOT_RUNTIME_ORIGINS), listen: z.strictObject({ host: z.string().min(1).max(64), port: z.number().int().min(1).max(65535) }) })`
  - `host`: `z.strictObject({ platform: z.string().min(1).max(64), arch: z.string().min(1).max(64), hostname: z.string().min(1).max(64).nullable(), user: z.string().min(1).max(64).nullable(), homeDir: z.string().min(1).max(4096) })`
  - `stateDir`: `z.strictObject({ path: z.string().min(1).max(4096), canonicalPath: z.string().min(1).max(4096), configuredBy: z.enum(COPILOT_STATE_DIR_SOURCES), isDefaultLocation: z.boolean() })`
  - `configOverrides`: `z.strictObject({ active: z.array(z.enum(COPILOT_ALLOWED_OVERRIDE_ENV_NAMES)).max(COPILOT_ALLOWED_OVERRIDE_ENV_NAMES.length) })`
  - `visibility`: `z.strictObject({ browserHostVisible: z.literal(false), rawEnvironmentExposed: z.literal(false), secretContentsReadable: z.literal(false) })`
- Export `type CopilotDaemonEnvironment = z.infer<typeof CopilotDaemonEnvironmentSchema>`.

### Step 2: Extract shared `isDefaultStateHome` (`src/server/state/default-home.ts`)

- Create `src/server/state/default-home.ts` exporting `isDefaultStateHome(candidate: string, home: string = homedir()): boolean`
  using the exact `statSync(..., { throwIfNoEntry: false, bigint: true })` `dev:ino` identity
  and `realpathSync`/`resolve` canonical fallback currently in `src/server/skills/reconcile.ts`,
  comparing `candidate` against `resolveStateDir({}, home)`.
- Update `src/server/skills/reconcile.ts` to import `isDefaultStateHome` from
  `../state/default-home.ts` (preserving `directoryIdentity` / `sameDirectory` for skills
  reconciliation or sharing `directoryIdentity` cleanly without changing any behavior).

### Step 3: Implement daemon environment collector (`src/server/copilot/environment.ts`)

Create `src/server/copilot/environment.ts` exporting `CopilotDaemonEnvironmentDeps` and
`readCopilotDaemonEnvironment(deps?: Partial<CopilotDaemonEnvironmentDeps>): CopilotDaemonEnvironment`:

- Injectable defaults:
  - `stateDir`: `() => STATE_DIR`
  - `env`: `() => process.env`
  - `homeDir`: `() => homedir()`
  - `platform`: `() => process.platform`
  - `arch`: `() => process.arch`
  - `hostname`: `() => osHostname()`
  - `username`: `() => { try { return userInfo().username; } catch { return null; } }`
  - `runtimeOrigin`: `() => servingRuntime().origin`
  - `serviceVersion`: `() => SERVICE_VERSION`
  - `listenHost`: `() => HOST`
  - `listenPort`: `() => PORT`
- Implementation details:
  1. Resolve `configuredPath = resolve(rawStateDir)` and `canonicalPath = safeRealpath(configuredPath)`
     (calling `realpathSync(configuredPath)` in `try/catch`, falling back to `configuredPath`).
  2. Determine `configuredBy`:
     - Follow `envVar("HOME", env)` precedence (`MISSION_HOME`, `FLEET_HOME`, `HARNESS_HOME`):
       find the first key where `env[key] !== undefined` (matching `??`), and if that value is
       truthy (non-empty), `configuredBy` is that variable name.
     - Otherwise, check whether `basename(configuredPath)` equals `STATE_DIRS[0]`
       (`".mission-control"`) -> `"default"`, else `"legacy-default"`.
  3. Compute `isDefaultLocation = isDefaultStateHome(configuredPath, resolvedHome)`.
  4. Sanitize `hostname`: strip VT escape sequences (`stripVTControlCharacters` from
     `node:util`), strip ASCII control chars (`[\x00-\x1f\x7f]`), trim, split on `"."` and
     take the first non-empty label (`shortHost`), cap to 64 characters, return `null` if
     empty or if `deps.hostname()` throws.
  5. Sanitize `user`: strip VT/control characters, trim, cap to 64 characters, return `null`
     if empty or unavailable.
  6. Compute `configOverrides.active`: iterate **only** over
     `COPILOT_ALLOWED_OVERRIDE_ENV_NAMES` (in its fixed deterministic order) and include
     `name` iff `typeof env[name] === "string" && env[name].trim().length > 0`. Never iterate
     `Object.keys(env)` and never read any file contents.
  7. Pass the assembled object through `CopilotDaemonEnvironmentSchema.parse(...)` before
     returning so any violation fails closed.

### Step 4: Register daemon route and telemetry exclusion

- In `src/server/copilot/routes.ts`:
  - Export `registerCopilotEnvironmentRoutes(app: Hono, registry: Registry, readEnvironment = readCopilotDaemonEnvironment): void`.
  - Register `app.post("/mcp/copilot/environment", requireFeature(COPILOT_FLAG_ID), async (c) => { ... })`:
    1. `const refused = refuseCaller(c, registry, "read the daemon environment"); if (refused) return refused;`
    2. `if (copilotWakeTurn(c, registry)) return c.json({ code: COPILOT_WAKE_CANNOT_ACT, error: "Copilot may not inspect the daemon environment on a wake turn: a wake only suggests." }, 403);`
    3. `const parsed = await parseBody(c, CopilotDaemonEnvironmentInputSchema); if (!parsed.ok) return parsed.res;`
    4. Recheck `if (!copilotCaller(c, registry))` (403) and `if (copilotWakeTurn(c, registry))` (403) after awaiting body read (matching `registerCopilotSettingsRoutes` and `test/copilot-tool-gate.test.ts`).
    5. Return `c.json(readEnvironment())`.
- In `src/server/routes.ts`:
  - Import and call `registerCopilotEnvironmentRoutes(app, registry)` alongside the existing
    `registerCopilotDocsRoutes`, `registerCopilotShowRoutes`, and `registerCopilotMemoryRoutes`
    calls (around line 11902).
- In `src/shared/telemetry-sources/action-exclusions.ts`:
  - Add `["POST", "/mcp/copilot/environment", "Read-only: Copilot reading allowlisted daemon-host coordinates (copilot_get_daemon_environment). Daemon paths and host labels never reach telemetry."]`
    beside the other `/mcp/copilot/*` exclusions.

### Step 5: Wire MCP tool registries and stdio server

- In `src/shared/mission-mcp-calls.ts`:
  - Append `"copilot_get_daemon_environment"` to `MISSION_MCP_RESTRICTED_ONLY_TOOLS`.
- In `src/server/mission-mcp.ts`:
  - Append bare string literal `"copilot_get_daemon_environment"` to `MISSION_MCP_TOOLS`.
  - Append `"copilot_get_daemon_environment"` to `COPILOT_WAKE_REFUSED_TOOLS`.
  - (Verify `COPILOT_MISSION_MCP_TOOLS` already picks it up via `...MISSION_MCP_RESTRICTED_ONLY_TOOLS`.)
- In `src/mcp/server.ts`:
  - Register `"copilot_get_daemon_environment"` with:
    - `title`: `"Read safe daemon host configuration"`
    - `description`: explain that it returns the daemon's resolved state directory (`MISSION_HOME` / default), daemon home directory, runtime origin, platform/arch, short hostname, daemon OS user, and active non-secret override variable names, without secrets or browser-machine visibility, for setup questions on operator turns only.
    - `inputSchema`: `{}`
    - `annotations`: `{ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }`
  - Handler posts `{}` to `"/mcp/copilot/environment"` with `withCaller = true` and
    `AbortSignal.timeout(10_000)`. On non-OK response return `textResult(\`Not read (${res.status}): ${body.error ?? "unknown refusal"}\`, true)`.
    Validate response shape or parse with `CopilotDaemonEnvironmentSchema.safeParse(body)` (or
    guard invalid shape) and return pretty-printed JSON prefixed or followed by a concise
    framing note: `"These facts come directly from the Mission Control daemon host. Mission Control cannot observe the operator's browser machine or read secret file contents."`

### Step 6: Update Copilot Persona, rules, generated modules, and docs

- **`personas/copilot.md`:**
  - Add `copilot_get_daemon_environment` to `## Your boundaries`.
  - Add a focused section `## Check the daemon environment for setup questions`:
    - Call `copilot_get_daemon_environment` before giving daemon-host paths (such as
      `FACTORY_API_KEY`, `MISSION_HOME`, logs, backups, plans, or host-specific CLI setup)
      instead of guessing from `RESIDENT_STATE_DIR`, resident workspace paths, or skill paths.
    - Report the exact resolved state directory (and canonical path if different) and host
      context directly from the tool.
    - Clearly separate what you read directly from the daemon from what you cannot see or
      are inferring, especially noting that you cannot see the operator's browser machine
      and cannot read secret file contents.
    - Never ask the operator to paste API keys, tokens, or secrets into chat.
- **`copilot/rules.md`:**
  - Add one concise bullet under `## Answer from the docs, and cite them` directing Copilot
    to call `copilot_get_daemon_environment` for host and state-directory setup paths rather
    than guessing from resident paths, and to state what it read directly versus what it
    cannot verify.
- **Regenerate committed modules:**
  - Run `npm run personas` (updates `src/server/workflows/builtin-personas.generated.ts`).
  - Run `npm run copilot-knowledge` (updates `src/server/copilot/knowledge.generated.ts`).
- **Update documentation (no em dashes):**
  - `docs/copilot.md`: add a concise subsection documenting `copilot_get_daemon_environment`
    (`POST /mcp/copilot/environment`), its exact allowlisted fields, what it omits, wake
    refusal, Copilot-only restriction, and model-provider prompt transmission; mention it
    under `## Lifecycle and cost` (`**Tools.**`).
  - `docs/security.md`: document the narrow allowlist, zero secret/env exposure,
    Copilot-only authorization, wake refusal, and telemetry exclusion under the Copilot
    security section.
  - `docs/feature-flags.md`: record the operator-approved D3 exception noting that
    `copilot_get_daemon_environment` ships gated under the existing `copilot` flag alone
    (matching the `voice-practice` precedent).

## 6. Data, API, and compatibility details

- **SQLite / migrations:** None. No database tables, columns, or `app_config` entries are
  added or changed.
- **Backward compatibility:** Existing Copilot sessions on older revisions or older digests
  automatically restart on the updated Persona and digest via `copilotLaunchInputsHash` in
  `src/server/copilot/supervisor.ts` at their next idle turn.
- **Codex fallback compatibility:** `COPILOT_MISSION_MCP_TOOLS` feeds
  `copilotRequirementTools()`, so Codex fallback launches and resumes automatically
  pre-approve `copilot_get_daemon_environment` inside the restricted Mission MCP server.
- **Edge cases:**
  - Relative `MISSION_HOME` (e.g. `./state`) resolves to an absolute path via `path.resolve`.
  - Symlinked `STATE_DIR` reports both `path` and `canonicalPath`.
  - Packaged Electron setting `MISSION_HOME=~/.mission-control` reports
    `configuredBy: "MISSION_HOME"` and `isDefaultLocation: true`.
  - Empty `MISSION_HOME=""` behaves as unset (matching `resolveStateDir`).
  - Containers where `os.userInfo()` throws return `host.user: null` instead of 500.
  - Hostnames containing dots (`devbox-04.corp.internal`) strip to `"devbox-04"`; hostnames
    with only dots/control chars return `null`.

## 7. Tests and verification

1. **Create `test/copilot-environment.test.ts`:**
   - Collector unit tests (`readCopilotDaemonEnvironment`):
     - Default `~/.mission-control` (`configuredBy: "default"`, `isDefaultLocation: true`).
     - Legacy unmigrated `~/.fleet-control` and `~/.ai-harness`
       (`configuredBy: "legacy-default"`, `isDefaultLocation: true`).
     - Custom `MISSION_HOME`, `FLEET_HOME`, `HARNESS_HOME` precedence, plus empty-string
       `MISSION_HOME=""` falling through to default.
     - Packaged Electron `MISSION_HOME` pointing at `~/.mission-control`
       (`configuredBy: "MISSION_HOME"`, `isDefaultLocation: true`).
     - Symlinked `STATE_DIR` reporting distinct `path` and `canonicalPath`.
     - `runtimeOrigin` values (`bundled`, `electron-development`, `standalone`), loopback
       `listen`, `homeDir`, short hostname stripping (`host.corp.example.com` -> `"host"`),
       control-character stripping, and `userInfo()` throwing -> `user: null`.
     - `configOverrides.active`: deterministic allowlist order, ignores empty/whitespace
       values and unlisted env vars, never includes raw override values.
     - **Canary secret non-leakage test:** Inject distinctive canary values in `process.env`
       (`FACTORY_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`,
       `JIRA_API_TOKEN`, `MISSION_API_TOKEN`, `MISSION_SCOUT_SESSION_LOCATOR`,
       `CUSTOM_SECRET`) and write canary files `FACTORY_API_KEY` (mode `0600`) and `token`
       inside the fixture `stateDir`; assert the serialized response contains none of the
       canary values.
   - Route & authorization tests (`POST /mcp/copilot/environment` mounted behind
     `copilotToolGate`):
     - 401 without `x-harness-token`.
     - 403 with machine token only, forged credential, ordinary task session, Sidekick, Agent
       Shepherd, and Bug Fix Inspector.
     - 403 `copilot_wake_cannot_act` on a Copilot wake turn (both through `copilotToolGate`
       and directly against the route, including a turn becoming a wake while body is read).
     - 404 when `COPILOT_FLAG_ID` is disabled.
     - 400 when unexpected request body properties are sent (`{ extra: true }`).
     - 200 with valid `CopilotDaemonEnvironmentSchema` payload on a Copilot human turn.
2. **Update and run existing contract tests:**
   - Update `test/copilot-mcp-restricted.test.ts` to cover calling
     `copilot_get_daemon_environment` (tagged `copilot_get_daemon_environment`, signed caller,
     POST `/mcp/copilot/environment`) and asserting an ordinary unrestricted server does not
     offer it.
   - Update `test/copilot-tool-gate.test.ts` to assert `copilot_get_daemon_environment` is
     allowed on a Copilot human turn and refused with `copilot_wake_cannot_act` on a wake
     turn.
   - Run all focused test files in one command:
     ```sh
     node --test --import ./test/setup-state.mjs --import tsx \
       test/copilot-environment.test.ts \
       test/copilot-mcp-restricted.test.ts \
       test/copilot-tool-gate.test.ts \
       test/achievements-agent-invisibility.test.ts \
       test/mission-mcp.test.ts \
       test/mcp-settings.test.ts \
       test/codex-sdk-adapter.test.ts \
       test/telemetry-primary-actions.test.ts \
       test/request-collection-bounds.test.ts \
       test/copilot-knowledge.test.ts \
       test/builtin-personas.test.ts \
       test/skills-default-home.test.ts \
       test/skills-reconcile.test.ts
     ```
3. **Run static, doc, build, and smoke gates:**
   ```sh
   npm run typecheck
   npm run lint
   npm run konsistent
   node scripts/check-doc-links.mjs
   npm run build
   npm run smoke
   ```
   (Per repository instructions, do not run the full unit or Playwright suites locally; rely
   on CI for full suite coverage.)

## 8. Merge and exit criteria

- Every test and gate command in Section 7 passes cleanly.
- `dist/mcp/server.mjs` is freshly built and passes `npm run smoke` (verifying
  `copilot_get_daemon_environment` is published under probe mode and hidden on ordinary
  servers).
- `src/server/workflows/builtin-personas.generated.ts` and
  `src/server/copilot/knowledge.generated.ts` are regenerated cleanly and committed.
- No secrets, evidence artifacts, or unrelated changes appear in `git status`.
- Since this is the sole implementation phase of a planned feature, check the `AGENTS.md`
  rule on asking the developer once: *"Should this feature get a 'what's new' card?"* before
  finalizing the PR (and add an entry to `src/server/whats-new-registry.ts` only if they say
  yes).

## 9. Downstream handoff

Future phases or follow-up work may rely on and must preserve:

- Tool name `"copilot_get_daemon_environment"` and route `POST /mcp/copilot/environment` (C1).
- Strict allowlist-only schema in `src/shared/copilot-environment.ts` and the hard invariant
  that `readCopilotDaemonEnvironment` never iterates `process.env` or reads secret files (C2).
- `isDefaultStateHome` in `src/server/state/default-home.ts` as the single shared rule for
  both skills reconciliation and daemon environment reporting (C3).
- Restricted-only visibility (`MISSION_MCP_RESTRICTED_ONLY_TOOLS`), wake refusal
  (`COPILOT_WAKE_REFUSED_TOOLS` + `copilotWakeTurn`), and telemetry exclusion
  (`ACTION_EXCLUSIONS`) (C4, C5).

## 10. Cross-phase audit record

- **Audit against `plan.md` (revision 3) and decisions D1-D4:**
  - D1 (`coordinates-and-overrides`): covered completely in Steps 1, 3, and Section 7
    (`stateDir`, `daemon`, `host`, `homeDir`, `configOverrides.active`, `visibility`, zero
    subprocesses, zero secret reads).
  - D2 (`short-host-and-user`): covered completely in Steps 1, 3, and Section 7 (domain
    stripping before first `.`, control-character sanitization, `try/catch` around
    `os.userInfo()`).
  - D3 (`copilot-flag-only`): covered completely in Steps 4 and 6 (`requireFeature(COPILOT_FLAG_ID)`
    only, no new flag/UI, recorded in `docs/feature-flags.md`).
  - D4 (`phased-plan`): satisfied by `phased-plan.md`, this guide, and the scheduled
    backlog task.
- **Repository discrepancy reconciliations applied:**
  - Verified `test/skills-default-home.test.ts` exists alongside `test/skills-reconcile.test.ts`
    and added both to the verification list.
  - Confirmed `test/telemetry-primary-actions.test.ts` scans `src/server/copilot/routes.ts`,
    making `ACTION_EXCLUSIONS` registration mandatory (C5).
  - Confirmed `test/achievements-agent-invisibility.test.ts` requires every new `copilot_*`
    tool to be in `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, which automatically feeds
    `COPILOT_MISSION_MCP_TOOLS` and Codex fallback per-tool approvals.
  - Confirmed `src/server/mission-mcp.ts` requires bare string literals in
    `MISSION_MCP_TOOLS` for `test/mission-mcp.test.ts` and `scripts/smoke-bundles.mjs`.
- **Completeness check:** All requirements have exactly one owner (Phase 1), no circular
  dependencies or undocumented cleanup remain, and the repository ends in a buildable,
  smoke-tested, operable state.
