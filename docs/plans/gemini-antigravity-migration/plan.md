# Gemini on Antigravity: migrating the Gemini harness from the Gemini CLI to `agy acp`

Status: approved (revision 1, 2026-12-10); revision 2 records the review decisions and the phasing change in section 8; revision 3 folds the former Phase 4 into Phase 3 so no merge loses a capability (section 8); revision 4 gives the fake `agy` fixture a single owner so Phases 1 and 2 stay concurrent (section 8); revision 5 names the sign-in method signal for pricing, gives `interactive-prompt` one owner and states the `gemini` executable retirement rule consistently. Storage: `docs/plans/gemini-antigravity-migration/plan.md`.
Supersedes parts of `docs/plans/gemini-integration/plan.md` (listed in section 9).

## 1. Outcome

When the `gemini-integration` preview flag is on, a Gemini session runs on Google's Antigravity CLI (`agy acp`) and signs in with the operator's own Google login. It should behave as much like a Claude Agent SDK session as agy allows: dispatch, a streamed transcript with tool calls, approvals in the Attention Inbox, Mission MCP tools, skills, usage, model and effort, plan mode, interrupt, resume, Residents and Ensembles. Offline LLM jobs can also run on that login. When agy reaches parity, the Gemini CLI code is deleted. Everything stays behind the existing flag until then.

## 2. Why: evidence from the scout

Source: the Scouts archive report "Gemini CLI personal sign-in moved to Antigravity: impact on Mission Control's Gemini integration" (scout task "Is the Gemini integration built on a dead path?", 2026-12-08). Its test numbers (T1 to T12) are cited below. This plan reuses that research and does not redo it.

| Finding | Status | Source |
| --- | --- | --- |
| From 2026-06-18 the Gemini CLI refuses personal Google accounts (free, AI Pro, Ultra). The server answers "This client is no longer supported for Gemini Code Assist for individuals ... migrate to the Antigravity suite". Signing in again cannot fix it. | Verified | T4; Google Developers Blog 2026-05-19; gemini-cli README |
| The Gemini CLI still works with a paid API key, Vertex or a Code Assist licence, "during the transition window", with no end date. Its README says it is "Not optimized for Gemini 4+". | Verified (announced) | T10, T12a; geminicli.com |
| `agy acp` (1.5.25) speaks ACP protocol 1. It supports `loadSession` and session resume, close, load, list, additionalDirectories and fork, plus `_meta.antigravity.systemPrompt.append`, `autoReview` and `tier`. It offers four auth methods: `oauth-personal`, `oauth-business`, `gemini-api-key` and `agent-platform`. | Verified | T7 initialize frame |
| agy has headless `-p` with `--output-format json\|stream-json`, `--input-format stream-json`, `--model`, `--effort`, `--mode accept-edits\|auto\|plan` and `--disable-telemetry`, plus MCP, plugins, skills, hooks, `agy usage --json` and `agy models`. | Verified (help text only) | T5, T6, T11 |
| Nothing after `session/new` was exercised on agy: prompts, permission requests, usage over ACP, MCP calls and transcript location are unknown. | Not established | Scout section 8 |
| agy keeps its login outside `~/.gemini`, probably in the macOS keychain. | Inferred | T8 |
| agy is closed source (a 262 MB Mach-O binary) and ships about weekly (1.5.26 on 2026-12-08). The only SDK is Python (`google-antigravity` 0.1.24, alpha). | Verified | T11; scout section 3 |
| Mission Control's diagnosis calls the refusal "authentication" and tells the operator to "Run gemini in a terminal to sign in", which cannot help. | Verified | T9; `src/server/harness/gemini/auth-diagnosis.ts`, `src/shared/harness-capabilities.ts:1206` |
| A saved `selectedType: oauth-personal` makes `gemini --acp` print an OAuth prompt on the ACP stdout and hang until the 60 s initialize timeout. | Verified (CLI), inferred (Mission Control) | T12b |

Verified in this planning session against the code: the Gemini driver takes its transcript and usage from Gemini CLI chat files, not from the ACP stream (`src/server/harness/gemini/sdk.ts:53,86,562`). Instructions travel through a private `GEMINI_CLI_HOME` (`home-overlay.ts`, standing-instruction mechanism `gemini-home-memory`). Managed skills are linked into `~/.gemini/skills` (`harness-capabilities.ts:1248`). Setup registers MCP with `gemini mcp add` into `~/.gemini/settings.json` (`harness-capabilities.ts:1268-1275`). The driver runs ACP over the shared `AppServerClient` (`sdk.ts:9`).

## 3. Recorded decisions (grilling, 2026-12-10)

These were settled with the operator in two rounds before drafting. They are requirements of this plan.

| # | Decision | Operator's answer |
| --- | --- | --- |
| D1 | How Antigravity enters Mission Control | Keep one **Gemini** agent (agent id `gemini`) and switch its engine to `agy acp`. Delete the Gemini CLI paths once agy reaches parity. |
| D2 | Sign-in methods | Support and diagnose all four (Google login, Gemini Enterprise, API key, Vertex ADC). Test live with Google login only. |
| D3 | Where the operator signs in | In a terminal (`agy acp --login` or plain `agy`). Mission Control detects a missing login and shows the exact command. |
| D4 | How sessions get MCP tools, instructions, hooks and permissions | Per session over ACP (`mcpServers`, system-prompt append, launch flags). Mission Control never writes `~/.gemini` or agy config files. |
| D5 | Terminal (tmux) runtime for agy | ACP sessions only. A terminal runtime is a later, optional phase. |
| D6 | Offline LLM jobs | Keep the `@google/genai` API-key transport and add an `agy -p` headless transport on the operator's login. |
| D7 | Live prompts in the spike | Allowed: a handful of tiny prompts, after the operator signs in, recorded as fixtures. |
| D8 | Telemetry | Always launch agy with `--disable-telemetry`. (Phase 2 measured that only `agy acp` accepts the flag and `agy -p` rejects it; Phase 6 chooses the offline route. See `spike-findings.md` answer 24.) |
| D9 | Plan location | This new plan, which names what it supersedes in `docs/plans/gemini-integration`. |
| D10 | Choosing between engines | A hard flip: switch to agy in the phase where the agy driver lands, with no switch back. |
| D11 | Sessions saved under the Gemini CLI | Leave them as they are. Their resume simply fails. |
| D12 | Shipped Gemini terminal runtime | Delete it with the other Gemini CLI code. Gemini is ACP-only until an optional agy terminal phase. |
| D13 | If agy accepts hooks only from config files | Use the ACP event stream (tool calls, permission requests, turn end) in place of hooks. |
| D14 | If agy reports no token usage over ACP | Read token counts from agy's own transcript files, and show quota from `agy usage --json`. |
| D15 | agy's `auto` mode | Offer it. Map default, accept-edits, plan and auto, and mark auto-approved calls in the transcript from `autoReview` metadata. |
| D16 | agy versions | Require a minimum version (the one the spike records), refuse older versions with the `agy update` command, and allow newer ones. |
| D17 | Managed skills location (review O1) | Link them into agy's user skills directory, owned entries only, as `~/.gemini/skills` is handled today. This is the one narrow exception to D4: skill links, never config files. The spike confirms the directory. |
| D18 | First slice (review O2) | Separate PRs: the Phase 1 diagnosis fix lands now; the Phase 2 spike runs once the operator has signed in to agy. |
| D19 | After approval (review O3) | Create the phased implementation plan. |

## 4. Target and rationale

**Recommendation: build on `agy acp` (ACP over stdio), with `agy -p --output-format json` for offline jobs. Keep `@google/genai` for API-key offline jobs.**

| Option | Verdict | Tradeoff |
| --- | --- | --- |
| **`agy acp`** (chosen) | Same protocol version as the shipped driver (T7). It has first-class resume, fork, close and system-prompt append, which the Gemini driver had to work around. It accepts the operator's Google login. | Closed binary; `_meta.antigravity` extensions may change weekly. Behaviour past `session/new` is unmeasured, so the spike (Phase 2) comes first. |
| `agy -p --output-format stream-json` for sessions | Rejected for interactive sessions | One process per turn, and no permission round-trip to the Inbox. It is used for offline jobs only (D6). |
| Python `google-antigravity` SDK | Rejected | Alpha, Python-only, and it wraps the same agy process. It would add a Python runtime to the daemon for no extra capability. |
| Gemini API or Vertex through `@google/genai` or ADK | Rejected for sessions | Mission Control would own the agent loop, tools, sandbox and compaction (already rejected in `gemini-integration/plan.md`). Kept for offline jobs on an API key (D6). |
| Keep the Gemini CLI alongside | Rejected (D1, D10) | Its personal login is refused, and Google calls its remaining access a "transition window". |

### Flow: before and after

```mermaid
flowchart LR
  subgraph Before
    D1[Daemon ACP client] -->|spawn gemini --acp, GEMINI_CLI_HOME overlay| G[Gemini CLI]
    G -->|personal OAuth| X[Code Assist: REFUSED]
    D1 -.->|reads chat files| GT[~/.gemini/tmp chats]
    L1[LLM runner headless] -->|gemini -p| G
    L2[LLM runner sdk] -->|API key| API[Gemini API]
  end
  subgraph After
    D2[Daemon ACP client] -->|spawn agy acp --disable-telemetry; mcpServers + systemPrompt.append per session| A[agy]
    A -->|agy's own login| AG[Antigravity backend]
    D2 -.->|read-only, if usage or history needs it| AT[agy transcript files]
    L3[LLM runner headless] -->|agy -p --output-format json| A
    L4[LLM runner sdk] -->|API key| API2[Gemini API]
  end
```

## 5. Parity matrix against the Claude Agent SDK harness

Reference: `src/server/harness/claude/` (`sdk.ts`, `subagents.ts`, `hooks.ts`, `model-catalog.ts`, `auth-diagnosis.ts`). Statuses: **Supported**, **Partial**, **Workaround**, **Impossible**, **Unknown until spike**. Evidence: **V** = verified (scout test or code), **I** = inferred (help text, docs or changelog).

| Capability | Claude Agent SDK today | agy plan | Status | Evidence |
| --- | --- | --- | --- | --- |
| Session start | SDK `query` in the daemon | `initialize` then `session/new` with `cwd`, `mcpServers` and `additionalDirectories` | Supported | V (T7, up to the auth refusal) |
| Resume | SDK resume by session id | `session/load` or `resume` (advertised) | Supported | V capability (T7); I behaviour |
| Fork | SDK fork | `fork` session capability (advertised). The shipped Gemini driver has no fork. | Supported (new) | V capability; I behaviour |
| Streamed transcript | SDK stream + `~/.claude/projects` JSONL | Live view from ACP `session/update`. History from agy's transcript file, read-only (location from the changelog, unverified). If that is unstable, Mission Control keeps its own record of the stream. | Partial, unknown until spike | I (T11) |
| Tool calls | SDK tool events | ACP `tool_call` and `tool_call_update` (the shipped mapping `toolActivity` carries over) | Supported | I (ACP v1, T11) |
| Permission and approval prompts | `canUseTool` to the Attention Inbox | ACP `session/request_permission` to the Inbox (the shipped bridge carries over). In `auto`, `autoReview` marks auto-approved calls (D15). | Supported | I (T11 changelog) |
| Permission modes | default, acceptEdits, plan, bypass | default, accept-edits, plan, auto (D15). Bypass maps to `--dangerously-skip-permissions` at launch only if the existing bypass setting is enabled. | Partial (bypass is launch-time) | V flags (T6) |
| Mission MCP tools | `mcpServers` in SDK options | ACP `mcpServers` (stdio and http) per session (D4). The client servers load lazily via `call_mcp_tool` (1.5.26). | Supported, unknown until spike | I (T11) |
| Excluding the operator's own MCP servers (Residents) | strict MCP config | agy also loads its user config (`~/.gemini/config/mcp_config.json`). No per-session exclusion flag has been seen. | Workaround or impossible: spike decides | I |
| Skills | `~/.claude/skills` managed links | Managed skills linked into agy's user skills directory, owned entries only (D17); the directory is confirmed by the spike. Workspace `.agents/skills` keeps working as agy reads it. | Supported, directory unknown until spike | I (docs) |
| Hooks | SDK hook callbacks | The ACP event stream replaces hooks (D13). Pre-tool blocking is possible only through permission prompts. | Workaround | Decision D13 |
| Standing instructions | system prompt append | `_meta.antigravity.systemPrompt.append` on `session/new`. New standing-instruction mechanism id; `gemini-home-memory` is retained as a historical value. | Supported | V capability (T7) |
| Usage and tokens | SDK result usage to `usage_ledger` | ACP `PromptResponse.usage` if present, otherwise agy transcript token counts (D14). Quota from `agy usage --json`. | Partial, unknown until spike | I |
| Cost | Anthropic pricing | Login-plan usage is quota, not dollars. API-key and Vertex usage is priced with `src/shared/gemini-pricing.ts`. | Partial | I |
| Model catalog | SDK model list | `agy models` (CLI) and/or ACP model state; `session/set_model` (changelog) | Supported | V command (T6); I ACP |
| Effort | SDK effort | `--effort` at launch (verified flag). Per-turn change only if ACP exposes it, otherwise a relaunch with resume. | Partial | V flag (T6) |
| Plan mode | SDK plan mode | `--mode plan` / ACP `session/set_mode` | Supported | V flag; I ACP |
| Subagents | SDK subagent events (`claude/subagents.ts`) | agy has subagents (blog). Whether ACP reports them separately is unknown. Until then they show as ordinary tool calls. | Unknown until spike | I |
| Interrupt | SDK interrupt | ACP `session/cancel` (the shipped driver uses it) | Supported | I (ACP v1) |
| Compaction | SDK `/compact` | Only if agy exposes a compact command over ACP; otherwise the shared compaction fallback (`harness/compaction.ts`) | Workaround, unknown until spike | I |
| Close | process exit | `close` session capability | Supported | V capability |
| Residents | per-resident MCP, instructions | ACP `mcpServers` + system-prompt append (`resident-mcp.ts` carries over). Isolation depends on the MCP exclusion row. | Partial | I |
| Ensembles | harness-agnostic orchestration | Inherited once sessions, MCP and results work | Supported once the above holds | I |
| Offline LLM jobs | Claude CLI / SDK transports | `agy -p --output-format json` (new, D6) + `@google/genai` (kept) | Supported | V flags (T5); I envelope |
| Terminal runtime | tmux Claude | Removed for Gemini (D12). Optional later agy phase (D5). | Not offered | Decision |

## 6. Authentication

**How the operator signs in (D2, D3).** Mission Control never starts an OAuth flow and never stores Google credentials.

| Method | Operator does | Mission Control does |
| --- | --- | --- |
| Google login (personal, AI Pro or Ultra) | `agy acp --login` (or plain `agy`) in a terminal, once. Check with `agy usage --json`. | Launches `agy acp`. If `session/new` answers `-32000 Authentication required`, it shows "Not signed in to Antigravity. Run `agy acp --login` in a terminal, then try again." |
| Gemini Enterprise | Sign in with the Enterprise option of the same command | Same detection and remedy, naming "Log in with Gemini Enterprise" |
| Gemini API key | Set `GEMINI_API_KEY` in the daemon's environment and configure agy's model provider as agy's docs require (the docs say `"modelProvider": "gemini"`, unverified) | Passes the environment through. If the spike shows the client must call ACP `authenticate` with `gemini-api-key`, the driver calls it. Mission Control never writes agy settings (D4), so the remedy text names the setting. |
| Vertex (`agent-platform`) | `gcloud auth application-default login` + project and location environment | Same pass-through, with `authenticate` if required |

**Diagnosis contract** (in `auth-diagnosis.ts`, renamed for agy at the flip):

- `signed-out`: `Authentication required`, or agy's equivalent when the token is missing or revoked. Remedy: the login command.
- `unsupported-account`: a tier or eligibility refusal (agy's `tier` metadata or an `UNSUPPORTED_CLIENT`-style reason). Remedy: name the account type and point to the methods agy accepts.
- `capacity`: unchanged.
- `not-installed` / `too-old`: no `agy` on PATH, or a version below the minimum (D16). Remedy: the install URL / `agy update`.
- `interactive-prompt`: any non-JSON line on the ACP stdout before `initialize` answers ends the launch at once with "agy asked for an interactive login; run `agy acp --login` in a terminal". This fixes the T12b class of hang instead of waiting 60 s.

**Users still on the old Gemini CLI login.** Phase 1 fixes the existing Gemini CLI diagnosis now, before the flip. `IneligibleTierError` / "no longer supported for Gemini Code Assist for individuals" / `UNSUPPORTED_CLIENT` gets its own kind and the remedy: "Google stopped serving personal accounts in the Gemini CLI on 2026-06-18. Sign in to Antigravity (`agy acp --login`); Mission Control's Gemini sessions move to it." The headless runner also tags exit 41 "Please set an Auth method" as unauthenticated (`src/server/llm/gemini.ts:317`). After the flip, the Gemini CLI's `~/.gemini/oauth_creds.json` and `settings.json` are no longer read, and Mission Control leaves them untouched.

## 7. Keep, rework or delete: the shipped code

PRs #2040 (Phase 1 terminal harness and flag), #2053 (Phase 4 offline runner), #2055 (Phase 2 ACP driver), #2058 (Phase 3 MCP, skills, usage, Residents). Paths are under `src/server/harness/gemini/` unless stated.

| File | Shipped in | Action | Note |
| --- | --- | --- | --- |
| `acp-protocol.ts` | #2055 | **Keep** | Generic ACP v1 vocabulary. Add the session capabilities (resume, fork, close, list), `_meta.antigravity` and `autoReview` shapes. |
| `sdk.ts` | #2055 | **Rework** | Keep the state machine, permission bridge, queueing, cancel and `AppServerClient` use. Replace the launch, auth, home overlay and chat-file transcript hooks; add fork and close. |
| `sdk-deps.ts` | #2055 | **Rework** | Spawn `agy acp --disable-telemetry` (D8); drop the `GEMINI_CLI_HOME` env; add the version gate (D16). |
| `acp-launch.ts` | #2055 | **Rework** | Replace `GEMINI_CLI_TRUST_WORKSPACE`, `--skip-trust`, the `--policy` TOML and `--include-directories` with `additionalDirectories`, `--mode` and agy's permission flags. |
| `auth-diagnosis.ts` | #2055 | **Rework twice** | Phase 1: the Gemini CLI unsupported-account kind. Phase 3: the agy contract in section 6. |
| `home-overlay.ts`, `settings-path.ts` | #2055/#2058 | **Delete** (Phase 3) | Replaced by system-prompt append and per-session `mcpServers` (D4). |
| `resident-mcp.ts` | #2058 | **Keep, adjust** | Its ACP server conversion carries over. Drop the `--allowed-mcp-server-names` pinning; the isolation route comes from the spike. |
| `transcript.ts` (chat-file reader, 860 lines) | #2040/#2055 | **Replace** | A new agy transcript reader, or Mission Control's own stream record (spike decides). The chat-file reader is deleted in Phase 3. |
| `usage.ts` | #2058 | **Rework** | ACP usage or the agy transcript (D14), plus a quota read from `agy usage --json`. |
| `pricing.ts`, `src/shared/gemini-pricing.ts` | #2040/#2058 | **Keep** | Used for API-key and Vertex usage. |
| `model-catalog.ts` | #2040 | **Rework** | `agy models` / ACP model list instead of `gemini --list-models`. |
| `meta.ts` | #2040 | **Keep, adjust** | Context-window table; drop chat-file tail reading if unused. |
| `bin.ts`, `detect.ts`, `control.ts`, `tui.ts` | #2040 | **Rework / delete** | Point at the `agy` executable. Terminal process detection and the control spec go with the terminal runtime (D12). |
| `launch.ts`, `hooks.ts` | #2040 | **Delete** (Phase 3) | Terminal launch and Gemini CLI hooks (D12, D13). |
| `src/server/executables/catalog.ts:80` | #2040 | **Add** `agy` (override `MISSION_AGY_BIN`) | Append to `EXECUTABLE_IDS`. Keep `gemini` as a retired id, never removed (change contracts). |
| `src/shared/harness-capabilities.ts` (gemini block 1191-1310) | #2040-#2058 | **Rework** | Label "Gemini (Antigravity)". Sign-in hint copy, SDK-only runtime, skills home (D17), MCP integration `cli: "gemini"` removed (D4), new standing-instruction mechanism. |
| `src/server/llm/gemini.ts` | #2053 | **Rework** | The `headless` transport id stays and now runs `agy -p --output-format json` (D6). Fix exit-41 tagging in Phase 1. |
| `src/server/llm/gemini-sdk.ts` | #2053 | **Keep** | Untouched. |
| `src/server/skills/reconcile.ts` (Gemini branch) | #2058 | **Rework** | Link managed skills into agy's user skills directory (D17); remove the managed links in `~/.gemini/skills`. |
| `e2e/fixtures/fake-gemini.mjs` | #2040-#2058 | **Replace** with `fake-agy.mjs` | Shaped from the Phase 2 recorded frames. The scripts (`GEMINI_ASK`, `SLOWLY`, `GEMINI_MCP`) carry over. |
| `scripts/probe-gemini-harness.ts` | #2040 | **Delete** in Phase 3 | Superseded by `scripts/probe-antigravity.ts` (Phase 2). |
| Tests `test/gemini-*.test.ts` (13 files), specs `e2e/specs/*gemini*` (5) | all | **Update** in the phase that changes the behaviour | Tests that only cover Gemini CLI paths are deleted in the phase that deletes that code. |

### Migration of saved state

- **Preview flag.** `gemini-integration` stays the only gate, with no new flag. Its description changes to "Gemini via Antigravity CLI".
- **`harnesses.sessionRuntime.gemini`.** A saved `terminal` value resolves to `sdk` from the flip on (read-time coercion, no SQL migration). The terminal option is hidden for Gemini.
- **`llm` Gemini transport.** `headless` keeps its id and now means `agy -p`. `sdk` is unchanged. No rewrite of saved values.
- **Executable override.** `MISSION_GEMINI_BIN` / `GEMINI_BIN` are ignored after the flip. Setup shows the new `MISSION_AGY_BIN` override.
- **`~/.gemini` home overlay.** The daemon's private overlay directories under the Mission state home are deleted at startup from Phase 3 on. The operator's `~/.gemini` is never written.
- **Setup MCP registration.** The `mission-control` entry that `gemini mcp add` wrote into `~/.gemini/settings.json` is left alone. Mission Control stops managing it, and the docs tell the operator it can be removed.
- **Installed managed skills.** Owned links in `~/.gemini/skills` are removed by reconcile (owned entries only) and re-linked into agy's user skills directory (D17).
- **Old Gemini CLI sessions.** No handling (D11). Their resume fails with agy's own error.

## 8. Phases

Each phase merges on its own behind `gemini-integration`. Effort is in non-test lines of code (LoC). Rollback is a revert of that phase's PR unless stated.

Revision 2 change: the approved revision 1 had a separate Phase 7 that deleted the Gemini CLI paths after parity. With the hard flip (D10) that code is dead the moment its replacement merges, so each phase now deletes the Gemini CLI code it replaces, and the optional agy terminal runtime becomes Phase 7. This keeps cleanup with the behaviour it belongs to (phased-plan rule) and removes one merge unit. Details: `phased-plan.md`.

Revision 3 change: the hard flip in Phase 3 removes the Gemini CLI session path, home overlay and chat-file usage reader. If Mission MCP, Resident servers, managed skills and token usage waited for later PRs, a flag-on Gemini session would lose them between merges. Phase 3 therefore carries them (the former Phase 4 and the token part of Phase 5), and Phase 5 keeps only additive work: quota, the quota-only rule for Google logins, and effort. Phase numbers 5 and 6 are kept so scheduled tasks and links stay valid; there is no Phase 4. Rule: no phase leaves a flag-on Gemini session worse than before it merged.

```mermaid
flowchart LR
  P1[1 Diagnosis + agy detection] --> P3
  P2[2 agy spike + recorded frames + fake-agy] --> P3[3 Engine flip at parity: agy acp with MCP, skills, usage]
  P3 --> P5[5 Quota, pricing, effort]
  P1 --> P6[6 Offline agy -p transport]
  P2 --> P6
  P5 -.-> P7[7 Optional agy terminal runtime]
  P6 -.-> P7
```

| # | Phase | Depends on | Effort | Contents | Check before merge | Rollback |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | Sign-in diagnosis and agy detection | none | S, ~150-250 | Gemini CLI `unsupported-account` kind and remedy; fail fast on non-JSON ACP stdout (T12b); headless exit 41 tagged unauthenticated; catalog hint copy; `agy` executable id, version and "signed in?" status in Setup (read-only `agy --version`, `agy usage --json`) | unit tests on the T4, T9, T12b and T2 captured errors; e2e: Setup shows agy and its status from a fake `agy`; flag-off e2e unchanged | revert; no state written |
| 2 | Spike: agy frames and fake fixture | operator signed in to agy | S, ~200-350 (script and fixture) | `scripts/probe-antigravity.ts` records `initialize`, `session/new` with a stdio MCP server, one tiny prompt, a permission request, `set_mode`, `set_model`, `cancel`, `load`/`resume`, `fork`, `close`, the usage field, the sign-in method signal, transcript location and `agy -p` envelope into `test/fixtures/antigravity/acp/probe-<version>.jsonl`; `e2e/fixtures/fake-agy.mjs`; a findings note that fills the "unknown until spike" rows and the minimum version (D16) | the probe runs green against real agy (operator-run, D7); contract test replays the fixture; the findings note updates this plan's matrix | revert; no product code |
| 3 | Engine flip at parity: Gemini runs on `agy acp` | 1, 2 | L, ~900-1,300 | spawn, version gate, `--disable-telemetry`; agy auth diagnosis; modes incl. `auto` and `autoReview` marking (D15); `set_model`; cancel, load, resume, fork, close; system-prompt append and new standing-instruction mechanism; live transcript from ACP + history reader per spike; terminal runtime removed for Gemini (D12); hard flip, no switch (D10); deletes `launch.ts`, `hooks.ts`, `home-overlay.ts`, `settings-path.ts`, the chat-file transcript reader, the `--acp` mode of `fake-gemini.mjs` and `scripts/probe-gemini-harness.ts`; `agy models` catalog (session model ids must match agy); carries every capability a flag-on session has today: per-session `mcpServers` for Mission MCP and Resident servers (D4) with the spike's isolation route or a notice, Ensemble participation, skills linked into agy's user skills directory (D17), removal of the `gemini mcp add` integration and owned `~/.gemini/skills` links, and per-turn tokens into `usage_ledger` (D14) with the chat-file usage reader deleted | unit: driver against the recorded fixture, `mcpServers` builder, skills reconcile, token extraction; e2e on `fake-agy`: dispatch, stream, Inbox approval, interrupt, resume, plan mode, auto-approved marker, model picker, `request_input` through Mission MCP, residents-gemini, skills panel, a usage row; manual live checklist items 1-10 and 11 (model) | revert restores the Gemini CLI engine and its deleted files |
| 5 | Quota, pricing, effort | 3 | S-M, ~150-250 | quota from `agy usage --json` (D14); Google-login turns recorded quota-only, API-key and Vertex turns priced, with the method taken from the spike's sign-in method signal (no cost recorded when it is missing); `--effort` | unit: priced-or-quota rule, quota parser, effort mapping; e2e: usage panel shows quota, effort round-trips; live items 10 (quota) and 11 (effort) | revert; token rows from Phase 3 stay |
| 6 | Offline `agy -p` transport | 1, 2 | S-M, ~200-300 | `headless` runs `agy -p --output-format json` with the prompt delivered as the spike records, telemetry off, tool lockdown via agy's permission flags; `sdk` unchanged; deletes the `gemini -p` path, the rest of `fake-gemini.mjs`, and retires the `gemini` executable id once Phase 3 has also merged (whichever of 3 and 6 lands second does it) | `test/llm-runner-contract.test.ts` for Gemini; settings-models-gemini spec; live item 12 | revert restores `gemini -p` |
| 7 | Optional: agy terminal runtime | 5, 6 | M | Not scheduled (D5) | | |

Phases 5 and 6 can run concurrently, and Phase 6 can also run alongside Phase 3. Phases 1 and 2 are separate PRs (D18). Phase 2 needs the operator's agy login and spends a few tiny prompts (D7); it can run alongside Phase 1. The two share no file: Phase 1's Setup check uses its own small `agy` stub, Phase 2 owns the full `fake-agy.mjs` and its fixture registry entry, and Phase 3 replaces the stub with the full fake (revision 4).

## 9. What this supersedes in `docs/plans/gemini-integration`

| Superseded | Replaced by |
| --- | --- |
| plan.md: target runtime `gemini --acp`; "Credentials & auth owned by Gemini CLI (`~/.gemini` Google OAuth)"; Antigravity out of scope | Sections 4 and 6 |
| phase-1: terminal harness | D12 (removed in Phase 3); optional Phase 7 |
| phase-2: ACP driver on `gemini --acp`, `GEMINI_CLI_HOME`, `--policy` | Phase 3 |
| phase-3: `~/.gemini/settings.json` MCP registration, `~/.gemini/skills`, home overlay, chat-file usage | Phase 3 (quota and pricing in Phase 5) |
| phase-4: `headless` = `gemini -p` | Phase 6 (`agy -p`); `sdk` transport unchanged |

Still valid: the preview flag pattern, retained `<select>` options, `pickableAgentTypes`, `gemini-pricing.ts` and `provider-failure.ts` patterns.

## 10. Test plan

**Unit (`test/`, `node:test`).** Diagnosis classification over the captured T2, T4, T9 and T12b errors and agy's `Authentication required`. The driver replays `test/fixtures/antigravity/acp/probe-<version>.jsonl` (permission round-trip, mode mapping, `autoReview` marker, cancel, load, fork, close). Version gate. Usage extraction from the fixture and the transcript sample. The `agy -p` envelope parser. Settings coercion of `sessionRuntime.gemini = terminal`. Retained ids (`gemini` executable, `gemini-home-memory`).

**E2E (`e2e/specs/`, on `fake-agy.mjs`, zero tokens).** Flag on: Setup shows agy and signed-in / signed-out states. Dispatch a Gemini session, see streamed text and a tool call. Approve a permission in the Inbox. Interrupt with `SLOWLY`. Resume. Plan and auto modes, including the auto-approved marker. Mission MCP `request_input`. Resident session. Model picker. Settings > Models `headless` job. Flag off: no Gemini surfaces, retained selections intact.

**Manual live checklist (operator, once signed in to agy).**

1. `agy --version` is at least the recorded minimum; `agy usage --json` succeeds.
2. Turn on `gemini-integration`; Setup shows "Antigravity: signed in".
3. Dispatch a Gemini session "Reply with ok"; the reply streams in the conversation.
4. Ask it to create a file in default mode; approve in the Inbox; the file exists.
5. Interrupt a long answer; the session returns to idle.
6. Restart the daemon; resume the session; it continues.
7. Ask it to call Mission Control's `request_input`; the question reaches the Inbox.
8. Run a Resident on Gemini; it sees only its pinned MCP servers (or the documented limit).
9. A managed skill is listed in the session.
10. Usage shows tokens (or the documented quota-only fallback) after a turn.
11. Switch the model and effort; the next turn uses them.
12. Run an offline job (for example titling) on Gemini `headless`; it completes.
13. Sign out of agy; the next launch shows the login remedy, not a timeout.

## 11. Risks and open questions

| Risk or question | Impact | Mitigation |
| --- | --- | --- |
| agy is closed source and weekly; `_meta.antigravity` and transcript formats may change | Silent breakage | Version gate (D16), fixture contract tests, format guard on transcript reads |
| No per-session way to exclude the operator's own agy MCP servers | Residents are not isolated | Spike checks flags and `--process-per-session`; if impossible, document and show a warning on Resident sessions |
| Usage not on ACP and transcript lacks tokens | No per-session tokens | D14 quota fallback |
| Effort only at launch | Effort change needs a relaunch with resume | Use `--process-per-session` and resume |
| Free AI Studio keys and the Gemini CLI transition-window end date | Affects API-key users only | Out of scope after the flip |
| agy login is in the keychain | The daemon under a different user or launchd context may not see it | Live checklist item 2; the diagnosis names the cause |

**Review decisions.** The operator approved revision 1 on 2026-12-10 and answered the review's choices, recorded as D17 to D19 in section 3.
