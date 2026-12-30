# Give Copilot safe visibility into the daemon environment

Plan for [issue #2625](https://github.com/teamupstart/mission-control/issues/2625).

Copilot cannot currently inspect the daemon's resolved configuration or host context when
helping an operator with setup. When asked where to create the Factory Droid API key file,
Copilot inferred the daemon state directory from resident workspace and skill paths rather
than reading the daemon's actual configured state directory. That inference breaks on custom
`MISSION_HOME` installations, symlinked state homes, and remote daemons accessed from a
separate browser machine.

This plan adds a narrowly scoped, read-only, Copilot-only Mission MCP tool
(`copilot_get_daemon_environment`) backed by `POST /mcp/copilot/environment`, together with
Copilot Persona, rules, and documentation updates so Copilot reports exact daemon paths and
clearly distinguishes facts read directly from the daemon from unobserved browser-machine
context.

The operator reviewed revision 1, adopted decisions D1 through D4 below, and selected
**Create phased implementation plan** (D4). The implementation route is in
[`phased-plan.md`](phased-plan.md) and
[`phase-1-copilot-daemon-environment.md`](phase-1-copilot-daemon-environment.md) beside this
plan. Nothing here is implemented yet.

## Contents

1. [Decisions recorded](#decisions-recorded)
2. [Problem and goals](#1-problem-and-goals)
3. [Architecture and data flow](#2-architecture-and-data-flow)
4. [Tool and route contract](#3-tool-and-route-contract)
5. [Access controls, redaction, and privacy](#4-access-controls-redaction-and-privacy)
6. [Copilot behavior and Factory Droid walkthrough](#5-copilot-behavior-and-factory-droid-walkthrough)
7. [Affected files and change contracts](#6-affected-files-and-change-contracts)
8. [Verification plan and risks](#7-verification-plan-and-risks)

## Decisions recorded

The operator resolved all plan decisions on revision 1 (review `7cfd1540-d036-4b51-a6d9-fc748bc39936`):

| # | Decision | Operator's choice |
| --- | --- | --- |
| D1 | Scope of daemon environment data (`environment-scope`) | **Daemon coordinates, home directory, and allowlisted non-secret override names** (`coordinates-and-overrides`): return resolved `stateDir` (`path`, `canonicalPath`, `configuredBy`, `isDefaultLocation`), daemon `homeDir`, host/runtime context, allowlisted non-secret override variable names (presence only, never raw values), and explicit visibility boundaries. Zero subprocesses and zero secret reads. |
| D2 | Host and account identification (`host-identity-level`) | **Short hostname (domain stripped) and daemon OS username** (`short-host-and-user`): strip any domain suffix after the first `.` and return `os.userInfo().username` (`null` if unavailable) alongside `platform`, `arch`, and `runtimeOrigin`. |
| D3 | Feature flag policy (`feature-flag-policy`) | **Gate under the existing `copilot` flag alone** (`copilot-flag-only`): reuse `requireFeature(COPILOT_FLAG_ID)` with no separate preview flag or Settings UI row, recording the exception in `docs/feature-flags.md` beside `voice-practice`. |
| D4 | Post-plan follow-up (`implementation-follow-up`) | **Create phased implementation plan** (`phased-plan`): investigate the repository, write merge-aware phase plans beside this source plan, and schedule dependency-linked implementation tasks. |

## 1. Problem and goals

### Why Copilot guesses today

Copilot runs as the built-in system resident `builtin:copilot` with a strict read-only tool
boundary:

- On Claude Code, Mission Control removes all built-in harness tools except `ToolSearch`
  (`COPILOT_BUILTIN_TOOLS` in `src/shared/copilot.ts`), so Copilot cannot run shell commands
  or inspect the filesystem.
- On its Codex fallback, Copilot runs inside a read-only, no-network sandbox with its
  Mission Control server restricted to `COPILOT_MISSION_MCP_TOOLS`.
- Copilot's standing instructions (`src/server/residents/launch.ts`) intentionally carry only
  a stable, cacheable knowledge prefix (`COPILOT_DIGEST` + `SERVICE_VERSION`) plus the
  generic resident section naming `RESIDENT_STATE_DIR`
  (`<realpath(STATE_DIR)>/residents/profiles/builtin:copilot/state`).
- Copilot's existing Mission MCP tools expose docs (`copilot_search_docs`, `copilot_read_doc`),
  saved settings (`mission_settings`, which is also gated behind **Settings > Trust**),
  tasks, schedules, workflow runs, plans, learner memory, achievements, and dashboard
  highlighting (`copilot_show`). None expose the daemon's resolved state directory or host
  context.
- Dispatched agent subprocesses also receive an isolated disposable `MISSION_HOME` under
  `<stateDir>/runtime/agent-state/session-*` (`src/server/agent-subprocess-env.ts`), and
  packaged desktop launches explicitly set `MISSION_HOME` to `~/.mission-control`
  (`src/server/skills/reconcile.ts`), making heuristic guesses from resident paths or env
  assumptions fragile.

When an operator asks a setup question such as where to create `FACTORY_API_KEY`, Copilot
has no authoritative source to query. It falls back to trimming `RESIDENT_STATE_DIR` or
guessing `~/.mission-control`, and has no structured host context to alert a remote operator
that the file belongs on the daemon host and account rather than the browser machine.

### Goals

1. **Direct daemon coordinates (D1):** Expose the daemon's actual resolved state directory
   (`STATE_DIR`), canonical physical path, how it was selected (default, legacy default, or
   `MISSION_HOME` / `FLEET_HOME` / `HARNESS_HOME` override, accurately distinguishing a custom
   override from a packaged launch that sets `MISSION_HOME` to the default path), daemon
   `homeDir`, and the active names from a closed allowlist of non-secret path/executable
   override variables.
2. **Daemon-host context (D2):** Expose `platform`, `arch`, `runtimeOrigin`, `serviceVersion`,
   loopback `listen`, short `hostname` (domain suffix stripped), and daemon OS `user` so an
   operator can distinguish a remote or standalone daemon from their browser machine and get
   file ownership right for `0600` secret files.
3. **Explicit visibility boundaries:** Return explicit flags declaring what the daemon
   cannot observe (`browserHostVisible: false`, `rawEnvironmentExposed: false`,
   `secretContentsReadable: false`) so Copilot clearly states what it read directly versus
   what it infers or cannot verify.
4. **Strict least privilege and redaction (D3):** Gate under `copilot` alone with no new UI
   surface; keep the tool read-only, invisible to all other agents, refused on daily wakes,
   excluded from telemetry, and constructed strictly from an allowlist with zero raw
   `process.env` reads, zero subprocess spawns, and zero secret-file content reads.
5. **Grounded setup guidance:** Update Copilot's Persona, rules, knowledge pack, and docs so
   Copilot calls the tool for setup and path questions instead of guessing from resident
   paths.

### Non-goals

- Reading, validating against upstream providers, or transmitting any API key, daemon token,
  or credential file contents.
- Exposing `process.env` wholesale, arbitrary filesystem paths, raw override values other
  than the resolved `stateDir`, or other sessions' environments.
- Running Setup probes or spawning external subprocesses on this read.
- Probing or claiming to verify the operator's browser machine (a loopback SSH tunnel makes
  the browser connection appear local to the daemon; the daemon reports its own host context
  honestly instead).
- Opening this endpoint to non-Copilot sessions or other built-in residents.

## 2. Architecture and data flow

### Why a dedicated Copilot-only MCP tool

Two alternatives were considered and rejected:

- **Embedding host metadata in Copilot's standing instructions:** Rejected because standing
  instructions are Copilot's prompt-cached prefix (`docs/plans/copilot/plan.md`). Adding
  machine-specific data would transmit host paths and identifiers to the external model
  provider (Anthropic or OpenAI) on every unrelated turn and every daily wake.
- **Adding a read-only key to `mission_settings`:** Rejected because `POST /mcp/settings`
  serves all sessions and requires **Settings > Trust** (`sessionSettingsAccess` in
  `src/server/session-settings.ts`) even for reads. Daemon-host coordinates must work for
  Copilot setup help when Settings > Trust is off, and must remain hidden from all other
  agents.

A dedicated Copilot-only read-only tool (`copilot_get_daemon_environment`) matches the
established pattern of `copilot_get_learner` and `copilot_get_achievements`: it runs only on
demand when the operator asks a relevant question, keeps Copilot's prompt prefix unchanged,
and stays completely absent from every non-Copilot session's `tools/list`.

### Request, trust, and redaction flow

```mermaid
flowchart LR
  Op[Operator in Browser<br/>local or SSH-tunneled] -->|1. Setup question| Cop[Copilot Session<br/>human turn only]
  Cop -->|2. copilot_get_daemon_environment| Mcp[Restricted Mission MCP Child<br/>MISSION_MCP_ALLOWED_CALLS + signed caller]
  Mcp -->|3. POST /mcp/copilot/environment| Gate[Daemon Gate & Route Auth<br/>copilot flag + token + copilotCaller + non-wake]
  Gate -->|4. Authorized| Col[Allowlisted Env Collector<br/>STATE_DIR, homeDir, servingRuntime, short host, OS user<br/>never process.env dump or secret files]
  Col -->|5. Strict Zod JSON| Cop
  Cop -.->|Prompt context to Anthropic/OpenAI<br/>excluded from MC telemetry| Prov[(Model Provider)]
  Cop -->|6. Exact path + host context<br/>direct facts vs unobserved browser| Op
```

**Before this change:** Copilot had no step 2-5 path; it guessed `MISSION_HOME` by parsing
`RESIDENT_STATE_DIR` or assuming `~/.mission-control`, with no daemon-host context.

**After this change:** Copilot queries the daemon directly on demand during operator turns,
receives strictly allowlisted daemon-host facts validated by a closed schema, and answers
with exact paths and clear boundaries.

## 3. Tool and route contract

### Registration and endpoint

| Surface | Value | Notes |
| --- | --- | --- |
| MCP tool name | `copilot_get_daemon_environment` | Bare string literal in `MISSION_MCP_TOOLS`, `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, and `server.registerTool(...)` (matching `test/mission-mcp.test.ts` and `scripts/smoke-bundles.mjs`) |
| HTTP route | `POST /mcp/copilot/environment` | Registered by `registerCopilotEnvironmentRoutes` in `src/server/copilot/routes.ts` and wired in `src/server/routes.ts` |
| Input schema | `z.strictObject({})` | Empty strict object; unexpected fields return 400 (`parseBody` + `test/request-collection-bounds.test.ts`) |
| MCP annotations | `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, `openWorldHint: false` | Read-only local daemon inspection |
| Caller attribution | `withCaller = true` | Restricted MCP server refuses to send until signed session credential is readable (`missionMcpCallRefusal`) |

### Adopted response schema (D1 + D2)

`src/shared/copilot-environment.ts` owns the browser-safe Zod schemas
(`CopilotDaemonEnvironmentInputSchema` and `CopilotDaemonEnvironmentSchema`, both
`z.strictObject`) and the closed allowlist constant
`COPILOT_ALLOWED_OVERRIDE_ENV_NAMES`:

```json
{
  "daemon": {
    "serviceVersion": "2.8.0",
    "runtimeOrigin": "standalone",
    "listen": {
      "host": "127.0.0.1",
      "port": 7317
    }
  },
  "host": {
    "platform": "linux",
    "arch": "x64",
    "hostname": "devbox-04",
    "user": "ubuntu",
    "homeDir": "/home/ubuntu"
  },
  "stateDir": {
    "path": "/srv/mission-control",
    "canonicalPath": "/srv/mission-control",
    "configuredBy": "MISSION_HOME",
    "isDefaultLocation": false
  },
  "configOverrides": {
    "active": ["MISSION_HOME", "MISSION_DROID_BIN"]
  },
  "visibility": {
    "browserHostVisible": false,
    "rawEnvironmentExposed": false,
    "secretContentsReadable": false
  }
}
```

### Field resolution rules and edge cases

1. **`stateDir.path` and `stateDir.canonicalPath`:**
   - Read from the daemon's own `STATE_DIR` (`src/server/config.ts`, the exact directory locked
     by `acquireStateOwnership`, opened by `openDb`, and checked by `readFactoryApiKey(STATE_DIR)`).
   - `path` is `path.resolve(STATE_DIR)` (ensuring relative overrides become absolute).
   - `canonicalPath` is `realpathSync(STATE_DIR)`, falling back to `path` if `realpathSync`
     fails on an uncreated test fixture. Exposing both makes macOS `/var` -> `/private/var`
     or symlinked volumes transparent without hiding the path the operator configured.
2. **`stateDir.configuredBy` and `stateDir.isDefaultLocation`:**
   - `configuredBy` is one of `"MISSION_HOME" | "FLEET_HOME" | "HARNESS_HOME" | "default" | "legacy-default"`,
     following the exact precedence of `envVar("HOME")` and `resolveStateDir` in
     `src/shared/harness-runtime.mjs` (treating empty string as unset). When no override is
     active, `"default"` means the current `.mission-control` directory and `"legacy-default"`
     means an existing unmigrated `.fleet-control` or `.ai-harness` directory.
   - `isDefaultLocation` shares the filesystem-identity comparison `isDefaultStateHome`
     extracted from `src/server/skills/reconcile.ts` into `src/server/state/default-home.ts`.
     Because the packaged Electron desktop app launches the daemon with `MISSION_HOME`
     explicitly set to `~/.mission-control`, `isDefaultLocation` accurately reports `true`
     while `configuredBy` reports `"MISSION_HOME"`, preventing Copilot from falsely telling
     desktop users they have a custom state directory.
3. **`daemon.runtimeOrigin`, `daemon.serviceVersion`, and `daemon.listen`:**
   - `runtimeOrigin` comes from `servingRuntime().origin` in `src/server/owned-runtime.ts`:
     `"bundled"`, `"electron-development"`, or `"standalone"`. `process.execPath` is
     intentionally omitted.
   - `serviceVersion` comes from `SERVICE_VERSION` (`src/server/version.ts`).
   - `listen` reports `{ host: HOST, port: PORT }` (loopback bind coordinates only, never
     external interfaces or IPs).
4. **`host` fields (D1 + D2):**
   - `platform` (`process.platform`) and `arch` (`process.arch`).
   - `hostname` reads `os.hostname()`, trims whitespace, strips any domain suffix after the
     first `.` (avoiding internal corporate FQDNs), strips ASCII control characters and VT
     escape sequences, caps at 64 characters, and returns `null` if empty or unavailable.
   - `user` reads `os.userInfo().username` inside `try/catch` (returning `null` in containers
     without an `/etc/passwd` entry, matching `src/server/state/isolation.ts`), strips control
     characters and VT sequences, and caps at 64 characters.
   - `homeDir` returns `path.resolve(os.homedir())` so Copilot can expand daemon-host `~`
     paths such as `~/.local/bin/droid` even when `MISSION_HOME` is outside `~`.
5. **`configOverrides.active` (D1):**
   - Checks the closed, static allowlist `COPILOT_ALLOWED_OVERRIDE_ENV_NAMES`:
     `MISSION_HOME`, `FLEET_HOME`, `HARNESS_HOME`, `MISSION_PORT`, `MISSION_WORKSPACE_DIRS`,
     `MISSION_EXECUTABLE_PATHS`, `MISSION_DROID_BIN`, `MISSION_CLAUDE_BIN`,
     `MISSION_CODEX_BIN`, `MISSION_AGY_BIN`, `MISSION_PI_BIN`, `MISSION_GH_BIN`,
     `CLAUDE_SKILLS_DIR`, `CODEX_SKILLS_DIR`, `GEMINI_SKILLS_DIR`, `PI_SKILLS_DIR`.
   - Returns **only the variable names** whose daemon environment value is non-empty after
     trimming - never their raw values (except the resolved `stateDir` above), and never any
     API key, token, or unlisted variable. Bounded by `.max(COPILOT_ALLOWED_OVERRIDE_ENV_NAMES.length)`.
6. **`visibility` boundaries:**
   - Fixed booleans `{ browserHostVisible: false, rawEnvironmentExposed: false, secretContentsReadable: false }`
     reinforcing that the payload reflects only allowlisted daemon-host facts.

The MCP tool handler in `src/mcp/server.ts` calls `POST /mcp/copilot/environment` with a
10-second timeout and `withCaller = true`, returning the pretty-printed JSON payload plus a
one-line note reminding Copilot that these values come directly from the daemon host and do
not show the operator's browser machine.

## 4. Access controls, redaction, and privacy

| Layer | Mechanism | Enforcement |
| --- | --- | --- |
| 1. MCP server advertisement | `MISSION_MCP_RESTRICTED_ONLY_TOOLS` in `src/shared/mission-mcp-calls.ts` | Only Copilot's restricted server (`MISSION_MCP_ALLOWED_CALLS`) and the daemon's own bundle probe (`MISSION_MCP_PROBE=1`) list `copilot_get_daemon_environment`. Ordinary sessions and other residents (Sidekick, Shepherd, Bug Fix Inspector) never see it in `tools/list`. |
| 2. Copilot tool gate | `copilotToolGate` (`src/server/copilot/tool-gate.ts`) + `COPILOT_WAKE_REFUSED_TOOLS` | Allowed for Copilot on operator turns; refused with 403 `copilot_wake_cannot_act` on daily wake turns so host metadata never leaves the machine during unattended wakes. |
| 3. Route authorization | `POST /mcp/copilot/environment` in `src/server/copilot/routes.ts` | Checks in order: (a) `requireFeature(COPILOT_FLAG_ID)` (D3) -> 404; (b) machine token (`checkToken`) -> 401; (c) live system resident (`copilotCaller`) -> 403 for any other caller, forged credential, or token-only request; (d) `copilotWakeTurn` -> 403 `copilot_wake_cannot_act` (defense in depth); (e) `parseBody` with strict empty schema -> 400. |
| 4. Allowlist & redaction | `readCopilotDaemonEnvironment` (`src/server/copilot/environment.ts`) + `CopilotDaemonEnvironmentSchema.parse` | Constructs output strictly from typed, allowlisted fields; never iterates `process.env`; never reads or returns contents of `FACTORY_API_KEY`, `token`, `voice/decision-key.json`, or any credential; strips control characters from OS strings; validates output through `z.strictObject` before serialization. |
| 5. Telemetry & provider disclosure | `ACTION_EXCLUSIONS` (`src/shared/telemetry-sources/action-exclusions.ts`) + docs | Route is excluded from Mission Control action telemetry so daemon paths and host labels never enter telemetry. `docs/copilot.md` and `docs/security.md` explicitly note that tool results enter Copilot's prompt sent to its configured model provider (Anthropic or OpenAI) when invoked on a human turn. |

### Codex fallback parity

Copilot's Codex fallback runs with the same restricted `MISSION_MCP_ALLOWED_CALLS` list and
per-tool launch approvals derived from `COPILOT_MISSION_MCP_TOOLS` (`docs/copilot.md#model-fallback`).
Because `COPILOT_MISSION_MCP_TOOLS` spreads `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, adding
`copilot_get_daemon_environment` there automatically enables and pre-approves it on both
Claude Code and the Codex fallback without widening Codex's sandbox or network access.

## 5. Copilot behavior and Factory Droid walkthrough

### Guidance updates

- **`personas/copilot.md`:**
  - Add `copilot_get_daemon_environment` to `## Your boundaries`.
  - Add a focused section (`## Check the daemon environment for setup questions`):
    - Call `copilot_get_daemon_environment` before stating daemon-host paths (such as
      `FACTORY_API_KEY`, `MISSION_HOME`, log/backup/plan locations, or host-specific CLI
      instructions) instead of inferring paths from `RESIDENT_STATE_DIR`, resident workspace
      paths, or skill directories.
    - State clearly what you read directly from the daemon (resolved state directory,
      canonical path if different, runtime origin, platform/arch, short hostname, daemon
      user, home directory, and active override names) versus what you cannot observe
      (whether the operator's browser is on the same machine, or the contents of any secret
      file).
    - Never ask the operator to paste API keys, tokens, or secret file contents into chat;
      instruct them to create or update the file directly on the daemon host with owner-only
      permissions (`0600`).
- **`copilot/rules.md`:**
  - Add a concise rule reinforcing that host/state-directory setup answers must call
    `copilot_get_daemon_environment` and separate directly observed daemon facts from
    inferences or unobserved browser context.
- **Regeneration and rollout:**
  - Run `npm run personas` to update `src/server/workflows/builtin-personas.generated.ts`.
  - Run `npm run copilot-knowledge` to update `src/server/copilot/knowledge.generated.ts`.
  - Because `copilotLaunchInputsHash` in `src/server/copilot/supervisor.ts` hashes
    `COPILOT_DIGEST_HASH`, `SERVICE_VERSION`, and Copilot's Persona guidance, upgrading
    automatically restarts live Copilot sessions on the updated Persona and digest at their
    next idle moment.

### Factory Droid walkthrough (issue #2625 example)

1. Operator asks: *"Where do I create the Factory Droid API key file?"*
2. Copilot calls `copilot_get_daemon_environment` and (if needed) `copilot_read_doc` for
   `docs/feature-flags.md#factory-droid-readiness-preview`.
3. Suppose the daemon runs on a remote Linux host with custom `MISSION_HOME=/srv/mission-control`,
   user `ubuntu`, short host `devbox-04`, `runtimeOrigin: "standalone"`.
4. Copilot replies:
   - **Direct daemon facts:** This daemon is running standalone on `devbox-04` (`linux/x64`)
     as user `ubuntu`, with its resolved Mission Control state directory set via
     `MISSION_HOME` to `/srv/mission-control`.
   - **Exact path:** Create `/srv/mission-control/FACTORY_API_KEY` on `devbox-04` as a
     regular file (not a symlink), owned by `ubuntu`, with mode `0600`, containing only the
     Factory API key. Do not put it in Agent environment, shell profiles, or settings JSON,
     and do not paste the key in chat.
   - **What Copilot cannot verify directly:** Copilot cannot see the machine your browser is
     running on, so make sure you create the file on the daemon host (`devbox-04`), not your
     browser machine if they differ. Copilot also cannot read the key file's contents.
   - **Next step:** Open **Settings > Setup > Factory Droid** (`#/settings/setup`) and press
     **Re-check**.
   - **Citation:** `docs/feature-flags.md#factory-droid-readiness-preview`.

## 6. Affected files and change contracts

| File | Responsibility | Change contract |
| --- | --- | --- |
| `src/shared/copilot-environment.ts` (new) | Browser-safe input/output Zod schemas, `COPILOT_ALLOWED_OVERRIDE_ENV_NAMES`, bounded lengths | No `node:` imports; strict schemas with bounded arrays/strings (`test/request-collection-bounds.test.ts`) |
| `src/server/state/default-home.ts` (new) | Shared `isDefaultStateHome` filesystem-identity helper extracted from `src/server/skills/reconcile.ts` | Single source of truth for whether a state home equals the account's default state directory |
| `src/server/skills/reconcile.ts` | Import `isDefaultStateHome` from `../state/default-home.ts` | Preserves existing skills isolation semantics with zero duplication |
| `src/server/copilot/environment.ts` (new) | Injectable `readCopilotDaemonEnvironment(deps?)` collector and sanitizer | Single owner of daemon environment reflection; uses `STATE_DIR`, `servingRuntime()`, `isDefaultStateHome`; never iterates `process.env` or reads secrets |
| `src/server/copilot/routes.ts` and `src/server/routes.ts` | Register `POST /mcp/copilot/environment` with `requireFeature(COPILOT_FLAG_ID)`, `checkToken`, `copilotCaller`, `copilotWakeTurn`, `parseBody` | Matches existing `registerCopilot*` route structure; no new feature flag (D3) |
| `src/shared/mission-mcp-calls.ts` | Append `"copilot_get_daemon_environment"` to `MISSION_MCP_RESTRICTED_ONLY_TOOLS` | Satisfies `test/achievements-agent-invisibility.test.ts` and hides tool from non-Copilot servers |
| `src/server/mission-mcp.ts` | Append `"copilot_get_daemon_environment"` (bare literal) to `MISSION_MCP_TOOLS` and `COPILOT_WAKE_REFUSED_TOOLS` | Keeps launch pre-approval, gate, wake refusal, `test/mission-mcp.test.ts`, and `scripts/smoke-bundles.mjs` aligned |
| `src/mcp/server.ts` | Register `copilot_get_daemon_environment` calling `POST /mcp/copilot/environment` | Rebuilt into `dist/mcp/server.mjs` by `npm run build` |
| `src/shared/telemetry-sources/action-exclusions.ts` | Exclude `POST /mcp/copilot/environment` from action telemetry | Satisfies `test/telemetry-primary-actions.test.ts` and keeps host paths out of telemetry |
| `personas/copilot.md`, `copilot/rules.md`, generated modules | Update Persona and rules; regenerate `builtin-personas.generated.ts` (`npm run personas`) and `knowledge.generated.ts` (`npm run copilot-knowledge`) | `test/copilot-knowledge.test.ts` and `test/builtin-personas.test.ts` verify freshness and token budget |
| `docs/copilot.md`, `docs/security.md`, `docs/feature-flags.md` | Document tool contract, access controls, privacy/provider disclosure, and the `copilot`-flag-only exception (D3) | Checked by `scripts/check-doc-links.mjs` |

Under D3 (`copilot` flag alone), no dashboard UI controls, modals, Settings rows, or views
are added or changed, so no new Playwright E2E spec is owed.

## 7. Verification plan and risks

### Focused verification

1. **New unit and route suite (`test/copilot-environment.test.ts`):**
   - State directory resolution across default `~/.mission-control`, legacy `~/.fleet-control`
     and `~/.ai-harness`, custom `MISSION_HOME` / `FLEET_HOME` / `HARNESS_HOME`, packaged
     `MISSION_HOME` pointing at the default location (`isDefaultLocation: true`), relative
     overrides, and symlinked `STATE_DIR` (`path` vs `canonicalPath`).
   - Host context formatting: `platform`, `arch`, `runtimeOrigin` (`bundled`,
     `electron-development`, `standalone`), loopback `listen`, `homeDir`, short hostname
     domain stripping and control-character sanitization, and graceful `null` when
     `userInfo()` throws.
   - Allowlisted override detection: active names returned in deterministic order, empty or
     whitespace-only overrides ignored, unlisted env vars ignored, raw override values never
     echoed in `configOverrides.active`.
   - **Secret non-leakage canary test:** Inject distinctive canary values into `process.env`
     (`FACTORY_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`,
     `JIRA_API_TOKEN`, `MISSION_API_TOKEN`, `MISSION_SCOUT_SESSION_LOCATOR`, `CUSTOM_SECRET`)
     and write canary files (`FACTORY_API_KEY`, `token`) into the fixture `stateDir`; assert
     no canary string appears anywhere in the serialized response.
   - **Authorization matrix:** 401 without daemon token; 403 for token-only, forged
     credential, ordinary session, and non-system residents (Sidekick, Agent Shepherd, Bug
     Fix Inspector); 403 `copilot_wake_cannot_act` on Copilot wake turns; 404 when the
     `copilot` flag is off; 400 on unexpected request body keys; 200 on Copilot human turns.
2. **Existing contract suites:**
   - `test/copilot-mcp-restricted.test.ts` (tool offered on Copilot's restricted server,
     tagged and signed POST to `/mcp/copilot/environment`, absent from unrestricted servers).
   - `test/copilot-tool-gate.test.ts` (human turn passes, wake turn returns 403
     `copilot_wake_cannot_act`).
   - `test/achievements-agent-invisibility.test.ts`, `test/mission-mcp.test.ts`,
     `test/mcp-settings.test.ts`, `test/codex-sdk-adapter.test.ts`,
     `test/telemetry-primary-actions.test.ts`, `test/request-collection-bounds.test.ts`,
     `test/copilot-knowledge.test.ts`, `test/builtin-personas.test.ts`,
     `test/skills-default-home.test.ts`, and `test/skills-reconcile.test.ts`.
3. **Build, smoke, and static gates:**
   - `npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs`.
   - `npm run build` and `npm run smoke` (verifying built `dist/mcp/server.mjs` publishes the
     tool under probe mode and hides it on ordinary sessions).

### Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| Accidental exposure of secrets or internal DNS names to Copilot's external model provider | Strict allowlist-only collector; never iterates `process.env` or reads secret files; strict Zod output validation; short-hostname domain stripping (D2); canary-secret regression tests; explicit provider-transmission disclosure in docs. |
| Desktop users falsely told they have a custom `MISSION_HOME` | Share filesystem-identity `isDefaultStateHome` helper (`src/server/state/default-home.ts`) so `MISSION_HOME=~/.mission-control` reports `isDefaultLocation: true`. |
| Non-Copilot agents or unattended Copilot wakes calling the endpoint | Four independent gates: `MISSION_MCP_RESTRICTED_ONLY_TOOLS`, `COPILOT_WAKE_REFUSED_TOOLS`, `copilotToolGate`, and route-level `copilotCaller` + `copilotWakeTurn`. |
| Stale MCP bundle or drifted tool registries | `npm run build` + `npm run smoke` + existing drift tests (`mission-mcp.test.ts`, `copilot-mcp-restricted.test.ts`, `achievements-agent-invisibility.test.ts`). |
| Copilot still guessing paths despite having the tool | Explicit instructions in `personas/copilot.md` and `copilot/rules.md`, automatic Copilot restart via `copilotLaunchInputsHash`, and framing note in tool output reminding Copilot not to infer browser-machine identity. |
