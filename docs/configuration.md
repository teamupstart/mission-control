# Configuration

`MISSION_SCOUT_SESSION_LOCATOR` is an internal SDK launch secret, not an operator setting.
The daemon supplies it only to the matching session's MCP bridge and strips inherited values
from ordinary child launches. Terminal bridges use their OS parent process identity instead.
Changing the public `MISSION_SESSION_ID` never selects another session's report credential.
See [archive submission authentication](archives.md) for the live-binding checks.

| Env | Default | Meaning |
|-----|---------|---------|
| `MISSION_PORT` | `7317` | daemon / dashboard port |
| `MISSION_HOME` | `~/.mission-control` | state dir (db, token, logs, `runtime/` session homes, resume leases, and agent capabilities, logical settings snapshots, native worktree pools, disposable Git worktrees, and the [shapers folder](#the-shapers-folder) the operator fills) |
| `MISSION_EXECUTABLE_PATHS` | unset | colon-separated absolute directories searched before version-manager locations and inherited PATH. Use this escape hatch for a private tool directory that is not exported by the login shell. `FLEET_EXECUTABLE_PATHS` and `HARNESS_EXECUTABLE_PATHS` remain compatible fallbacks. Relative entries are ignored, and Mission Control never scans below a listed directory |
| `MISSION_DISABLE_BACKGROUND_QOS` | unset (enabled on macOS) | Set to `1`, `true`, `yes`, or `on` (case-insensitive) to disable both macOS scheduling policies for troubleshooting. Managed SDK agent processes, workflow check supervisors and their commands use `taskpolicy -c utility`. Repository Persona workers and background Git readers (worktree activity, persona workloads and repository artifact capture) use `taskpolicy -b`. Neither policy applies to voice helpers, the daemon or Electron. Each policy falls back to a direct launch if unavailable or denied. Inert on Linux and Windows. Compatible fallbacks are `FLEET_DISABLE_BACKGROUND_QOS` and `HARNESS_DISABLE_BACKGROUND_QOS`. |
| `MISSION_WORKSPACE_DIRS` | unset | colon-separated launch-time override for the **Repositories** family in **Settings → Setup**. While set, it is the effective repository-index list and the saved list stays read-only. Without it, the removable saved defaults are `~/workspace`, `~/code`, `~/dev`, and `~/upstart` |
| `MISSION_REPOS_MAX_DEPTH` | unset | optional non-negative integer limit below each indexed directory; the indexed root is depth 0. Unset, blank, or invalid values scan all depths. Discovery stops at repository boundaries, skips dependency directories and descendant symlinks, and recognizes bare repositories including `.bare` layouts |
| `MISSION_REPOS_CACHE_MS` | `30000` | age at which a repository-index read starts a rescan behind the answer it gives. Ordinary reads never wait on it. Settings → Repositories after a change or **Rescan now** waits for a scan inside it, and the Dispatch form's second read on each open waits for a scan started after the request whatever its value. `0` turns the cache off, so every read waits for a current scan. A value that is not a number, or is negative, falls back to the default |
| `MISSION_REPOS_SCAN_TIMEOUT_MS` | `60000` | how long one repository-index walk may run. Walks of the same directories never overlap, so past this bound a stuck walk (a stalled network mount, a wedged FUSE directory under an indexed root) is abandoned and logged, and the queue moves on; every read then answers from the last completed scan of those directories, and only when there is none is it told the scan is unavailable - **Settings → Setup → Repositories** still opens, with the count marked unknown, so the stalled directory can be removed. Its blocked read cannot be cancelled, so no new walk of the same directories starts until it returns - a stalled mount pins one pool thread, not one per Dispatch open - and removing the stalled directory from the index recovers at once. A value that is not a number, or is negative or zero, falls back to the default |
| `MISSION_POLL_MS` | `1500` | discovery interval. `0` turns terminal discovery off entirely, including the sweep that finds Mission Control's own terminal launches, so it is not a way to hide sessions started outside Mission Control: that is the **Show sessions started outside Mission Control** setting under **Settings > Setup > Terminals**, off by default |
| `MISSION_LOOP_STALL_MS` | `5000` | how long the daemon's event loop may go without yielding before the [event-loop watchdog](troubleshooting.md#the-dashboard-freezes-for-seconds-or-minutes-at-a-time) counts it as a stall: it logs the stall and attempts a CPU profile and a snapshot of the main thread's JavaScript stack, written to `$MISSION_HOME/diagnostics/loop-stalls/`. Either can be missing: a capture is skipped within the cooldown (`MISSION_LOOP_STALL_COOLDOWN_MS`) of the last attempt, even a failed one, and a failed or over-budget capture keeps what it could. When the report exists, its `error` says what is missing and why; a failed capture's log line carries the error too, and is the only place it appears when the report itself could not be written or kept. Diagnostic only: a stall is logged and recorded, never cancelled; the stack snapshot pauses the main thread briefly, typically for a millisecond or two. `0` or `off` turns the watchdog off. A value that is not a whole number of at least `1000` keeps the default and logs a warning at startup |
| `MISSION_LOOP_STALL_COOLDOWN_MS` | `300000` | the [event-loop watchdog](troubleshooting.md#the-dashboard-freezes-for-seconds-or-minutes-at-a-time)'s capture cooldown: after a capture is attempted, stalls within this many milliseconds are logged and counted as `capture=rate_limited` without a profile or snapshot. `0` attempts a capture for every stall. A value that is not a whole number of at least `0` keeps the default and logs a warning at startup |
| `MISSION_LOOP_STALL_REPORTS_KEPT` | `10` | the most watchdog captures kept in `$MISSION_HOME/diagnostics/loop-stalls/`; older ones are pruned first, and fewer are kept when `MISSION_LOOP_STALL_REPORTS_MAX_BYTES` is reached. A value that is not a whole number of at least `1` keeps the default and logs a warning at startup |
| `MISSION_LOOP_STALL_REPORTS_MAX_BYTES` | `8388608` | the byte budget for the watchdog's capture files in `$MISSION_HOME/diagnostics/loop-stalls/`. Each retention pass brings them back within it when its deletions succeed; other files in the directory are not counted. A profile that would not fit beside its report is summarised there and not saved. A value that is not a whole number of at least `1048576` keeps the default and logs a warning at startup |
| `MISSION_AGENTS_SHADOW_MS` | `0` (off) | how often to take a [shadow reading](sessions.md#shadow-reading-claudes-own-session-state) of `claude agents --json` and log where it disagrees with our own discovery. Diagnostic only - it never feeds the registry. `0` or any non-positive value disables it; anything under `5000` is clamped up, since one reading spawns the full `claude` binary |
| `MISSION_WORKTREE_SWEEP_MS` | `300000` | how often the daemon reconciles native worktree slots and reclaims eligible task and check leases. `0` (or any non-positive value) turns recurring reconciliation off; startup reconciliation still runs. An unparseable value falls back to the default, values under `30000` are clamped up, and values over `604800000` (7d) are clamped down. It does **not** govern [task worktree retention](worktrees-and-checks.md#task-worktree-retention): the configurable retention window runs on its own fixed six-hour internal cadence, so setting this to `0` quietens native pool maintenance and leaves retention exactly as it was |
| `MISSION_DISPATCH_READY_MS` | `30000` | dispatch: how long to wait for the agent's pane to be discovered before failing |
| `MISSION_DISPATCH_SETTLE_MS` | `2000` | terminal-runtime dispatch: how long a discovered pane with no usable hook readiness signal must remain live before dispatch continues. This starts immediately for Pi, whose positional launch message needs no pane injection, and after a hook wait times out for a still-live session. An observed exit fails instead. Agent SDK dispatch does not use a settle delay |
| `MISSION_DISPATCH_HOOK_READY_MS` | `20000` | terminal-runtime dispatch: how long to wait for the exact discovered session's first hook when that launch can produce one. Hook silence falls back to the settle above if the session is still live; an observed exit ends the wait immediately. The wait is skipped for hookless harnesses such as Pi and when a particular Codex launch could not install its [hook bridge](sessions.md#precise-status-for-codex-hooks-that-ride-on-the-dispatch) |
| `MISSION_TASK_TITLE_MODEL` | `claude-haiku-5-5` | [dispatch](dispatch-and-backlog.md#dispatch-an-agent): the model that names a task whose Title was left blank. **Settings → Models → Task title** wins where it is set, then this, then the shipped default |
| `MISSION_WORKFLOW_CONTEXT_MODEL` | provider's cheap model | [Workflows](workflows.md#workflows-and-personas): compacts one Preview submission's preserved raw evidence, with one fresh 45-second attempt after an unparsable reply and deterministic fallback on failure. **Settings → Models → Workflow context** wins where it is set, then this, then the selected provider's cheap default |
| `MISSION_WORKFLOW_PERSONA_MODEL` | `claude-sonnet-5-5` (Claude), `gpt-6.2-sol` (Codex) | Model for workflow Persona reviews. See [Persona routing](workflows.md#persona-routing) for precedence. |
| `MISSION_WORKFLOW_PERSONA_TIMEOUT_MS` | `600000` | [Personas](workflows.md#workflows-and-personas): hard cap on one Persona call. Sized with the `MISSION_INSPECTOR_TIMEOUT_MS` of the time (600000, before reviews moved to `xhigh` effort) rather than with the 120s default below, because a Persona reads the same shape of evidence - a diff and a transcript window - and the cost of the budget being too small is paid three times: a timeout is an infrastructure failure, and the engine retries one twice more before failing the submission. Counted in awake time: a host sleep does not spend it ([host sleep](workflows.md#automatic-recovery-before-review)) |
| `MISSION_PUBLICATION_REVISION_BUDGET_MS` | `500` | [Workflows](workflows.md#workflows-and-personas): how long the synchronous git read behind a publication comparison may block the daemon, a whole number of milliseconds from 1 to 30000 (anything else keeps the default). It is wall-clock, so a daemon on a busy machine can miss it without the checkout having changed; a miss takes the safe path (the comparison is abandoned, so the work is reviewed afresh instead of being recognised as already published). For test daemons on loaded runners; production keeps the default. |
| `MISSION_ENSEMBLE_COMPARISON_MODEL` | provider's cheap model | [Ensembles](ensembles.md#multi-agent-ensembles): the model behind every ensemble evaluation - the Best-of-N comparison, the Consensus divergence pass, and each Panel-vote judge's ballot. An explicit evaluator or judge model wins, then a judging Persona's model override; otherwise **Settings → Models → Ensemble evaluation**, then this variable, then the provider's cheap default |
| `MISSION_VOICE_ROUTING_MODEL` | latest Haiku (`claude-haiku-5-5`), Luna (`gpt-6-luna`), or Hydrogen (`gemini-4-hydrogen`) per provider | [Voice addressing](voice.md#the-model-step): the model behind the `voice-routing` job (with thinking fixed off). **Settings → Models → Voice routing** wins where it is set, then this variable, then the provider's latest fast routing model |
| `OPENAI_API_KEY` | unset | After [explicit Voice opt-in](voice.md#the-model-step), **Automatic** can use this key for OpenAI Decisions on [ambiguous spoken requests](security.md#voice-routing). The shipped default grants no consent. Read as spelled without a `MISSION_` prefix. Saved keys take priority. **Off** skips key providers |
| `TYPESAFE_API_KEY` | unset | After [explicit Voice opt-in](voice.md#the-model-step), **Automatic** can use this key for Jev. A saved key of either provider and `OPENAI_API_KEY` come first |
| `MISSION_TASK_TITLE_TIMEOUT_MS` | `15000` | dispatch: hard cap on one titling attempt - a timeout isn't retried, so a missing or slow `claude` costs this once and the first-line title stands. Sized above Haiku's measured 7-8s; a successful call returns as soon as the model does, so lowering it only buys a faster failure |
| `MISSION_LLM_RUNNER` | `claude` | [Models](models.md): which provider does the app's own offline work when nothing nearer has chosen - the background jobs, each of Foreman's four roles, and the GitHub Inspector's review. A provider chosen under **Settings → Models → Default provider** outranks this; left on *Default*, that control follows this variable and says so. A job, a Foreman role, or the Inspector that names its own provider outranks it; Foreman's roles have one further rung between them, its **All roles** value. An id this build does not have falls back to the default rather than failing, and the panel names what it dropped. `gemini` is accepted while the default-on `gemini-integration` flag is on; while it is off a stored or environment `gemini` is treated the same way, kept as written and reported, and the next rung down runs instead |
| `MISSION_CLAUDE_TRANSPORT` | `sdk` | Claude's headless wire protocol: `sdk` uses one fresh Agent SDK `query()` with deterministic setting sources and AbortController cancellation; `print` uses `claude -p`. Tool-less calls keep every tool disabled, and a `print` call that names neither an MCP tool nor `ToolSearch`, in its tool list or its pre-approvals, also loads no MCP server (`--strict-mcp-config`), because `--tools ""` removes tool search and any server that loaded would send every definition on every request, and a `print` call that names an MCP tool in either always keeps tool search (`ToolSearch` is added when the caller's list leaves it out), so the native servers it loads stay deferred except for tools a server marks always-load or a server configured with `alwaysLoad: true`; the account's claude.ai connectors load only for a `print` call that names a claude.ai connector tool, so a `ToolSearch`-only call discovers user, project and plugin servers but not claude.ai connectors; GitHub Inspector reviews and replies keep their existing `Read,Grep,Glob` grant and provider-enforced deny rules. The stored `llm.claudeTransport` choice wins where set, then this environment fallback, then `sdk`. The daemon resolves that ladder and shares the result with the separate Foreman worker over `/api/llm/status`, so Foreman's review, queue verify, backlog planner, and Tier 1 triage calls follow the same choice without opening the database. Pin `print` to diagnose an SDK compatibility problem or temporarily roll back the transport while preserving every caller above it |
| `MISSION_SKILLS_DIR` | app's `skills/` | [skills](skills-and-settings.md#skills-every-session-mixed-reload-behavior) catalog dir (the symlinks' target) |
| `MISSION_FOREMAN_INSTRUCTIONS` | app's `personas/FOREMAN.md` | the seed for [Foreman's standing instructions](foreman.md#its-standing-instructions-foremanmd). Only the DEFAULT - once saved through the API the stored value wins, and this is what a reset restores |
| `MISSION_MCP_SERVER` | app's `dist/mcp/server.mjs` | path to the bundled MCP server that dispatched sessions are pointed at through [the ask channel](sessions.md#the-ask-channel)'s `--mcp-config`. What a bad path costs depends on what the launch asked for. An ordinary dispatch degrades quietly: the channel is skipped entirely and the session keeps Claude's built-in menu. A launch that **requires** Mission MCP tools - every scout, every ensemble member - is refused before the agent spawns instead, because a session that cannot submit its result cannot finish its normal task contract. A human may later confirm closing a scout without its report, but dispatch does not start work expecting that exception. Both launch failures are refusals: a path that does not exist, and a bundle that exists but does not publish a required tool. The daemon also reports the second at startup - see [Adding or changing a tool means rebuilding the bundle](sessions.md#review-channel-mcp). The Pi extension bakes this resolved absolute path at build time and honors the override at runtime |
| `MISSION_GH_BIN` | `gh` | the GitHub CLI used by every GitHub subprocess, including [public product issue reporting](sessions.md#review-channel-mcp), task sources, pull-request polling, and GitHub Inspector. Mission Control passes fixed arguments directly and stores no GitHub credential; authentication remains in the CLI selected here. Product-report screenshots require version 2.99.0 or newer; text-only product reports remain available on older versions |
| `MISSION_JIRA_BIN` | `jira` | the [Jira CLI](dispatch-and-backlog.md#jira) used by every `jira` subprocess: a Jira task source's sweep, and the comment, remote link and transition its [write-back](dispatch-and-backlog.md#jira) sends. Mission Control passes fixed arguments and stores no Jira credential; the CLI keeps its own. Point it at a wrapper script to change how it is invoked - and note that this is the seam the browser suite redirects at a fake, because a write-back **moves an issue** on somebody's board and an unfaked binary on a machine that ran `jira init` would do it for real |
| `MISSION_ACLI_BIN` | `acli` | the [Atlassian CLI](dispatch-and-backlog.md#jira) used by acli Jira sources for auth status, sweeps, preflight and linked reads. Uses acli's own OAuth login; no Jira environment variables or stored Mission Control credential. Read per call, empty means unset. The browser suite redirects this seam at a recording fake |
| `MISSION_DROID_BIN` | unset | executable override for the [Factory Droid readiness preview](feature-flags.md#factory-droid-readiness-preview). Without an override, Mission Control checks `~/.local/bin/droid` before searching PATH. `FLEET_DROID_BIN` and `HARNESS_DROID_BIN` are compatibility fallbacks |
| `MISSION_PROFILES_BIN` | `/usr/bin/profiles` | macOS's configuration-profile tool. Mission Control runs only `profiles status -type enrollment`, read-only and bounded, to recognize a Mac its [organization manages](observability.md#organization-defaults). Never run on other platforms |
| `MISSION_FEATURE_FLAGS_SEED` | unset | Flags a fresh install starts with switched off, as JSON: `{"overrides":{"copilot":false}}`. Stored once, when the daemon creates a new state database, exactly as switching those flags off in [Settings > Feature flags](feature-flags.md#operator-controls) would store them; ignored on an existing database. It can only switch flags off: a value that switches one on, sets `enableAll`, or is not valid is ignored with a warning. The end-to-end fixtures normally start each daemon with Copilot, Achievements and Voice switched off. Specs for untouched installations set `shippedFlagDefaults` to skip the seed. Not a Settings control |
| `MISSION_ORGANIZATION` | unset | Diagnostic override for [organization defaults](observability.md#organization-defaults). `none` turns organization detection off. An organization id (`upstart`) forces that organization, bypassing detection, but only together with a loopback `MISSION_ORGANIZATION_ENDPOINT`. Otherwise the force is ignored and logged. Not a Settings control |
| `MISSION_ORGANIZATION_ENDPOINT` | unset | The collector a forced `MISSION_ORGANIZATION` sends to, replacing the organization's own endpoint. Must be an `http(s)` URL on this machine, so a forced organization can never reach a real gateway |
| `MISSION_MANAGED_SETTINGS_ROOT` | `/` | Prefixes the three paths Mission Control reads Claude Code's macOS managed settings from, to name a policy that [redirects or disables Claude Code's metrics](sessions.md#when-a-managed-policy-decides-where-metrics-go) in **Settings > Cost**. Exists so tests use a fixture directory instead of the real `/Library` policy. Under the test runner, nothing is read unless it is set |
| `MISSION_PRODUCT_ISSUES_REPO` | `teamupstart/mission-control` | the one public GitHub repository [product reports](ui.md#report-product-feedback) may target, from the dashboard's Feedback form and from the agent tool alike. The value must be an exact `owner/name` and exists for downstream forks and isolated tests. A fork of an organization that enforces SAML SSO should set it to the fork: otherwise every report targets the upstream repository, and GitHub refuses any token not authorized for that organization's SSO. Preflight then names the refusing organization and gh's authorize link. A report request cannot override the repository, labels, source, assignee, project, or milestone. The target must already carry all eight labels - `bug`, `feature-request`, `documentation`, `usability`, `other`, `status:needs-triage`, `source:dashboard`, `source:agent` - or preflight refuses and names the missing ones |
| `MISSION_TASK_SOURCE_TICK_MS` | `30000` | [Task sources](dispatch-and-backlog.md#task-sources-pulling-work-into-the-backlog): how often the sweeper wakes to ask which sources are due. Not the sweep interval - that is per source, and clamped to 1 minute - 24 hours. Floored at `5000` |
| `MISSION_TASK_SOURCE_TIMEOUT_MS` | `60000` | Task sources: hard cap on one sweep, so a hung source cannot wedge its own schedule. Floored at `5000` |
| `MISSION_TASK_SOURCE_WRITEBACK_TICK_MS` | `20000` | Task sources: how often the write-back worker wakes to deliver what a swept task owes its upstream item. Floored at `5000` |
| `MISSION_TASK_SOURCE_WRITEBACK_SETTLE_MS` | `300000` | Task sources: how long the write-backs that assert a task finished - the completion comment and the optional resolve - wait before either may be delivered. The pause exists because a completion inferred from an idle agent can be reversed; the worker re-checks the live task when the window expires and cancels both if the work resumed. The pull-request comment is not delayed, because a pull request that opened stays opened. A value that is not a finite number falls back to the default rather than becoming `NaN` |
| `MISSION_CONDUCTOR_BIN` | `conduct-ts` | [Pipelines](pipelines.md): the external SDLC engine binary the detection probe resolves. Follows the usual `MISSION_` / `FLEET_` / `HARNESS_` chain, so pointing it at a wrapper - or at a fake, as the browser suite does - is honoured everywhere the engine is reached |
| `MISSION_PIPELINE_TICK_MS` | `5000` | [Pipelines](pipelines.md): how often the watcher re-reads the state files of every repository an operator consented to. Floored at `1000`. Inert while nothing is enabled - a tick then reads one config value and returns |
| `MISSION_PIPELINE_PROBE_TTL_MS` | `30000` | Pipelines: how long a cached engine probe answers the Settings route before it is re-run. Cached because a probe spawns a subprocess and the panel polls; the panel's **Check again** bypasses it. Floored at `1000` |
| `AI_CONDUCTOR_REGISTRY` | `~/.ai-conductor/registry.json` | [Pipelines](pipelines.md): where the engine's project registry is read from when its CLI cannot answer. Read **bare**, without the `MISSION_` prefix, because it is the variable ai-conductor itself reads - a machine already configured for it needs nothing new. Names the FILE, not its directory, and a whitespace-only value counts as unset |
| `JIRA_API_TOKEN` | unset | [Jira task sources](dispatch-and-backlog.md#jira): the API token the local REST fallback authenticates with when the selected method is **Jira CLI or API token** and the `jira` CLI is not on the daemon's `PATH` (or cannot answer). Read **bare**, without the `MISSION_` prefix, because it is the same variable `jira-cli` and Atlassian's own shell helpers already use - so a machine set up for either needs nothing new. Never stored in Mission Control's database; read from the daemon's environment when it sweeps, so a variable exported after the daemon started needs a restart to reach it |
| `JIRA_EMAIL` | unset | Jira task sources: the account the token belongs to. Jira basic auth is the **pair** - one without the other is reported by name in the source's preflight rather than failing as a bad password |
| `JIRA_ALLOWED_HOSTS` | unset (Jira Cloud only) | [Jira task sources](dispatch-and-backlog.md#jira): extra hosts the REST rung may send `JIRA_API_TOKEN` to, comma-separated; `*.example.internal` allows a whole domain. Without it the credential goes only to `*.atlassian.net`, so a lookalike host - or a config written by something other than you, since the config route is localhost-reachable and dispatched agents share the machine - cannot aim the token elsewhere. Read bare, like the credential itself: widening the target and holding the token are then the same act of trust. Does not affect the `jira` CLI, which uses its own credentials |
| `MISSION_SCOUT_RECONCILE_MS` | `60000` | [Archives](archives.md): how often the daemon rescans `$MISSION_HOME/archives`, and the legacy `$MISSION_HOME/scouts`, for new, changed, or removed bundles. The scan is the AUTHORITY - a filesystem watcher runs beside it as a latency hint, and watchers drop events on exactly the synchronised directories foreign bundles arrive through. Each pass is jittered by up to 20% so several daemons, or a daemon and a sync tool, do not settle into lockstep. An unchanged bundle costs one `stat`, so the steady-state cost is proportional to the number of archives rather than their size. `0` (or any non-positive value) turns recurring reconciliation off, leaving only the bootstrap pass and the watcher; an unparseable value falls back to the default |
| `MISSION_RESIDENT_LAUNCH_WAIT_MS` | `120000` | [Residents](residents.md): how long a resident launch request waits for its session to start before answering "still starting". Dispatch asks to be answered once the launch is accepted, meaning its task exists, and closes then; that wait has its own bound and is not shortened by this value. The launch carries on either way, and the dock keeps its request id and replays it until the launch settles, so a lower value never creates a second resident. Non-negative integers only; anything else uses the default |
| `MISSION_SKILLS_SETTLE_MS` | `10000` | skills: how long a session must sit idle before the daemon types `/reload-skills` into it |
| `MISSION_SNOOZE_SWEEP_MS` | `15000` | How often the daemon's snooze sweep brings back snoozed questions and, under the `inbox-title-bar` flag, [snoozed Stuck rows](attention-and-alerts.md#inbox-categories) whose time has passed. It also sweeps once at startup. Positive whole numbers of milliseconds only; anything else uses the default. Read once at launch. Exists so browser specs can wait out an automatic expiry |
| `MISSION_ATTENTION_SNOOZE_DELAY_MS` | unset | When set to a positive whole number of milliseconds, the length of every Stuck **Remind me later** preset under the `inbox-title-bar` flag, in place of the preset's own. Question snoozes are unaffected. Read once at launch and never from a request. Exists so browser specs can snooze for seconds rather than minutes |
| `MISSION_RETRO_SCAN_MS` | `10000` | [Repository memory](repository-memory.md#when-the-dashboard-offers-one): how often to look for a human turn beyond a live session's opening brief, which is half of whether the dashboard offers that session a retro. Far cheaper than the interval suggests: a session that has already flipped is never read again, and one whose transcript has not grown costs a single `stat`. `0` switches transcript scanning off entirely - the other half of the condition, resolved GitHub Inspector findings, comes out of a ledger query that runs anyway and keeps working |
| `CLAUDE_SKILLS_DIR` | `~/.claude/skills` | skills: where Claude's symlinks are written; set, it wins outright. With the default `session-scoped-skills` flag on, this and the three directories below are written only when Settings > Skills > **Also install for sessions Mission Control didn't start** is on, and otherwise hold none of Mission Control's links ([session-scoped skills](skills-and-settings.md#session-scoped-skills)). Overridable so tests never touch your real one - though setting `MISSION_HOME` is the better isolation, because it covers every harness at once and so covers the ones added later. Left unset, a daemon on an explicit `MISSION_HOME` writes to `<MISSION_HOME>/claude-skills` instead - it doesn't own the machine's shared dir, and reconciling that dir against an isolated daemon's own Skills selection could change the real install's links. That applies only to a `MISSION_HOME` that is not the default state dir: the packaged app is launched with `MISSION_HOME` naming `~/.mission-control` (or the older-named dir it still uses), and that daemon writes to `~/.claude/skills` like one with nothing set, because its Skills selection is the real install's. On its first start after upgrading it removes the links an older build left in `<MISSION_HOME>/claude-skills` and the other per-harness folders there, which no harness ever read. Under the `node --test` runner a reconcile pass over any of the three real directories below is **refused outright**, whatever the config says: pinning one variable and forgetting the others is how `npm run test` came to silently uninstall the machine's live Codex and Pi skills on every run |
| `CODEX_SKILLS_DIR` | `~/.agents/skills` | the same override for Codex's skills directory; on an explicit `MISSION_HOME` other than the default state dir it falls back to `<MISSION_HOME>/codex-skills`, for the same reason. Point both at one path and the reconciler still walks it once |
| `GEMINI_SKILLS_DIR` | `~/.gemini/skills` | the same override for Antigravity's skills directory; on an explicit `MISSION_HOME` other than the default state dir it falls back to `<MISSION_HOME>/gemini-skills`. Reconciled while the default-on `gemini-integration` flag is on; turning the flag off removes Mission Control's links from it |
| `PI_SKILLS_DIR` | `~/.pi/agent/skills` | the same override for Pi's skills directory; on an explicit `MISSION_HOME` other than the default state dir it falls back to `<MISSION_HOME>/pi-skills`. Pi loads SKILL.md skills from the same standard as Claude and Codex, so the reconciler links the catalog into this dir too. Identity-bound Pi sessions dispatched by Mission Control receive `/reload` when idle; operator-started Pi sessions need a launch or restart |
| `MISSION_CLAUDE_BIN` | `claude` | Claude CLI path override - for dispatched agents and every headless Claude call, whether its wire transport is `claude -p` or Agent SDK `query()` (Foreman's review and Tier 1 router, the [Goal](sessions.md#goal) refiner, the untitled-[dispatch](dispatch-and-backlog.md#dispatch-an-agent) titler, the [GitHub Inspector](inspector-and-shipping.md#inspector-automated-pr-review)'s review and reply) |
| `MISSION_CLAUDE_TIMEOUT_MS` | `120000` | default hard cap on a single headless Claude call through either transport; callers that set their own budget (the Tier 1 router, the Goal refiner, the dispatch titler, the GitHub Inspector - see `MISSION_INSPECTOR_TIMEOUT_MS`) pass it instead |
| `MISSION_INSPECTOR_POLL_MS` | `90000` | [GitHub Inspector](inspector-and-shipping.md#inspector-automated-pr-review): how often to look at the adopted PRs. Slow by design - a review is expensive and a push isn't frequent. Also the base of the retry backoff: a PR that keeps failing is retried at twice the previous delay, up to six hours. A new push cuts that wait short for the first few failures, after which it waits like any other attempt - unless the failure is one only a push can fix (a diff too large to buffer), where the next push always cuts it short. The tick runs when GitHub Inspector or Shipping CodeRabbit follow-up is enabled. With only CodeRabbit enabled it observes without Inspector reviews or GitHub writes |
| `MISSION_INSPECTOR_MODEL` | `claude-sonnet-5` | GitHub Inspector: the model both the review and the follow-up replies run on. **Settings → Models** wins where it is set, then this, then the shipped default. Named rather than left to the `claude` CLI: an unset `--model` inherits whatever that CLI defaults to, which is the priciest tier available and is not recorded anywhere |
| `MISSION_INSPECTOR_TIMEOUT_MS` | `1200000` | GitHub Inspector: hard cap on one review. Far larger than the Foreman reviewer's 120s because this one has tool round-trips inside it: a 10KB five-file diff measured 225s on Opus and 272s on Sonnet, so a wire near either is a guaranteed failure rather than a safety net - the run is killed, the head never advances, and the PR climbs the retry backoff having produced nothing. Those timings are at default effort; a review now runs at `xhigh`, which is unmeasured, so the cap was doubled from 600000 |
| `MISSION_INSPECTOR_REPLY_TIMEOUT_MS` | `300000` | GitHub Inspector: hard cap on one follow-up reply - a smaller job than a review, but the same shape (the diff in the prompt, the same read-only tools), so it was sized from the same measurements as the review's ceiling. It runs at the provider's default effort, so it did not move when the review cap doubled for `xhigh` |
| `INSPECTOR_MAX_DIFF_BYTES` | `400000`, or `1000000` for at least 1M context tokens | Both Inspectors count UTF-8 **bytes**. With only the model ID from **Settings → Models**, they assume a context window of at least 1M tokens for GPT Terra, Sol and Astra, all Claude models, and Gemini 4 and later. Known Gemini 2.5 and 3 models also qualify. An explicit size marker such as `[200k]` takes precedence over the family default. Smaller or unknown windows get `400000` bytes. These estimates do not set output limits or override runtime measurements. Set this variable to override the model default. The `MISSION_`, `FLEET_` and `HARNESS_` forms take precedence over the bare name, in that order. By default Local Inspector blocks oversized submissions before review. With [Automatic Local Inspector recovery](workflows.md#automatic-local-inspector-recovery), the planner first checks the whole patch against the configured cap. If it divides the change, the patch portion of each initially packed content unit is limited to the smaller of that cap and `400000` bytes. Raising the cap above `400000` can admit a larger whole patch without raising this packing limit. The complete rendered assignment must also fit separate prompt and transport limits. Evidence queries have their own budget. The same configured provider may receive multiple timed requests. GitHub Inspector truncates at a character boundary and tells the reviewer. Its separate 16 MB buffer ceiling parks larger PRs until a later push shrinks the diff. |
| `MISSION_CODEX_BIN` | `codex` | Codex CLI path override - both for dispatched agents and for every headless `codex exec` the app runs when Codex is the selected [provider](models.md) |
| `MISSION_CODEX_TRANSPORT` | `exec` | Codex's headless wire protocol, the mirror of `MISSION_CLAUDE_TRANSPORT`: `exec` spawns `codex exec` and decodes its `--json` stream by hand; `sdk` drives the same binary through `@openai/codex-sdk` and reads typed thread events instead. The stored `llm.codexTransport` choice wins where set, then this environment fallback, then `exec`. **This is a parsing choice, not a faster path.** The SDK spawns the same executable, so both transports pay the identical model round trip - measured on `gpt-5.6-luna`, a title call is 4.5-7.7s wall of which only ~0.3-0.6s is the process. Pinning `sdk` buys typed events and a supported cancellation path; it does not buy latency, and it must not be chosen to fix a slow dispatch. The SDK is always pinned to the same binary `MISSION_CODEX_BIN` names, because installing it drops a second, differently versioned `codex` into `node_modules` and an unpinned SDK would silently run that one instead. Tool grants and image attachments are refused on `sdk` rather than dropped |
| `MISSION_CODEX_TIMEOUT_MS` | `120000` | hard cap on a single headless `codex exec`, the mirror of `MISSION_CLAUDE_TIMEOUT_MS`. A caller that sets its own budget (the GitHub Inspector, the Goal refiner, the dispatch titler) passes it instead |
| `MISSION_GEMINI_TIMEOUT_MS` | `120000` | hard cap on a single headless Antigravity CLI (`agy`) or Gen AI SDK call when Gemini is the selected [provider](models.md), the mirror of `MISSION_CODEX_TIMEOUT_MS`. A caller that sets its own budget (the GitHub Inspector, the Goal refiner, the dispatch titler) passes it instead |
| `MISSION_PLUGIN_SDK_DIR` | `dist/plugin-sdk/v1` | Folder holding the two files [plugin pages](plugins.md#write-a-page) load, `mission-control.js` and `mission-control.css`. For tests |
| `MISSION_PI_EXTENSION` | `dist/pi-integration/extension.js` | Pi integration build target and daemon artifact probe override; use `extension.js` beside its MCP bridge and manifest. Building does not install; Setup copies and verifies an app-owned generation |
| `MISSION_PI_BIN` | `pi` | Pi (`@earendil-works/pi-coding-agent`) CLI path override for dispatched agents. Pi is a discovered/dispatched harness, not one of the app's own headless model providers |
| `MISSION_AGY_BIN` | `agy` | Google Antigravity CLI path override. With the default-on `gemini-integration` flag on, Setup reads its version (`agy --version`) and its sign-in (`agy usage --json`, read-only, no prompt sent). Without an override, Mission Control checks `~/.local/bin/agy` before searching PATH. With the flag on, every Gemini session runs on it as `agy acp --disable-telemetry` (agy 1.5.28 or newer), along with live model discovery (`agy models`). `FLEET_AGY_BIN` and `HARNESS_AGY_BIN` are compatibility fallbacks |
| `MISSION_GEMINI_TRANSPORT` | `headless` | How the app's own offline calls reach Gemini when Gemini is the selected [provider](models.md) and the default-on `gemini-integration` flag is on. `headless` runs the prompt through the Antigravity CLI (`agy`, see `MISSION_AGY_BIN`) as a one-shot `agy acp --disable-telemetry` session, because `agy -p` does not accept `--disable-telemetry`. Each run gets its own empty working directory and its own `--gemini-dir`, both deleted when it ends, so none of the operator's agy MCP servers, skills, hooks, permission grants or settings apply and the run never appears in the operator's agy conversations. For one-shot jobs it passes no MCP server, offers agy no file system or terminal, stays in agy's `default` permission mode and refuses every permission request agy sends. That lockdown covers only the calls agy asks about: agy's `default` mode reads inside the empty working directory without asking, and asks before a read or listing outside it (measured on agy 1.5.29), so those are refused. It needs agy 1.5.28 or newer and bills through agy's saved Google login. `sdk` instead calls `@google/genai` in-process: it needs `GEMINI_API_KEY` (or `GOOGLE_API_KEY`), or Vertex AI through `GOOGLE_GENAI_USE_VERTEXAI` with `GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION`, in the daemon's own environment, and in return validates structured replies against their schema and accepts image evidence, which `headless` refuses. An ACP prompt has no schema slot, so `headless` states a caller's JSON Schema at the end of the prompt instead; the reply's shape is still not guaranteed, and callers keep their parse retry. A reply cut off at the output token limit fails the call after its spend is recorded. Mission Control never prompts for, stores, logs, or backs up a Google API key or OAuth token. The stored `llm.geminiTransport` choice (Settings → Models → Gemini transport) wins where set, then this environment fallback, then `headless`. GitHub reviews use the diff only. [Gemini Local Inspector](#gemini-local-inspector) uses a separate repository worker on either transport. Repository-reading Personas require Claude Code or Codex |
| `MISSION_CODEX_HOOK` | app's `dist/satellites/codex-hook.mjs` | path to the bundled [Codex hook bridge](sessions.md#precise-status-for-codex-hooks-that-ride-on-the-dispatch) the dispatcher points a Codex launch at. If the path doesn't exist the hook overrides are dropped entirely and the session runs uninstrumented rather than failing to launch |
| `WEZTERM_BIN` | auto | wezterm CLI path override |
| `GHOSTTY_BIN` | `/Applications/Ghostty.app/Contents/MacOS/ghostty` | [Ghostty](sessions.md#which-terminal-you-use-is-declared-not-assumed) path override, for a non-standard install location. It answers *is Ghostty installed* and is never executed - the app drives the GUI through AppleScript, not this binary. There is deliberately no bare `ghostty` on `PATH` fallback: on Linux that binary is normally present and this integration cannot work there at all, so it would report "installed" on the one platform where every call must fail |
| `MISSION_MACOS_TERMINAL_BIN` | `/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal` | Overrides Terminal.app detection for the [macOS Terminal](harnesses-and-terminals.md#macos-terminal) target. Mission Control controls the app by its AppleScript bundle ID |
| `ITERM_BIN` | `/Applications/iTerm.app/Contents/MacOS/iTerm2` | [iTerm2](sessions.md#iterm2-automation-and-permission-recovery) app-bundle binary override for a non-standard installation. Availability reads only this path. Mission Control never runs it for discovery or actions; it controls an already-running iTerm2 through AppleScript, and passive checks do not launch the app |
| `CMUX_BIN` | auto | cmux CLI path override. The default looks inside the app bundle (`/Applications/cmux.app/Contents/Resources/bin/cmux`) before PATH, because the cask does not symlink it |
| `HERDR_BIN` | `herdr` | [Herdr](harnesses-and-terminals.md#herdr) CLI path override. Initial support requires stable Herdr 0.8.2 or newer on protocol 20 or newer, controls only the default local server, and is allowlisted to macOS and Linux |
| `MISSION_HERDR_APP_BIN` | auto | [Herdr Desktop](harnesses-and-terminals.md#herdr-desktop) CLI path override. The default tries `~/.local/bin/herdr-app`, then the `Herdr.app` bundle, then PATH. Used only while the opt-in `herdr-desktop` preview is on, and only on macOS |
| `MISSION_HERDR_CORE_BIN` | auto | herdr-core (`hc`) path override for Herdr Desktop. The default tries `~/.local/bin/hc`, then `~/.local/share/herdr-core/current`, then PATH. The daemon reaches the core on its socket; `HC_SESSION`, `HC_SOCKET` and the XDG homes select which core, as they do for `hc` |
| `MISSION_RESUME_GUARD` | bundled `dist/satellites/resume-guard.mjs` | Managed terminal lease guard override for isolated fixtures. An unusable guard refuses resume before stopping the SDK |
| `FOREMAN_CLAUDE_BIN` | `claude` | legacy alias for `MISSION_CLAUDE_BIN`, still honored so existing setups keep working - and honored for the same things, dispatched agents included, since both now resolve through one chain; `MISSION_CLAUDE_BIN` wins when both are set |
| `FOREMAN_REVIEW_TIMEOUT_MS` | `120000` | Foreman: hard cap on one session review before it's abandoned - and the legacy alias for `MISSION_CLAUDE_TIMEOUT_MS`, which wins when both are set |
| `FOREMAN_EVAL_DEBOUNCE_MS` | `60000` | Foreman: minimum wall-clock gap between evaluations of the same session |
| `FOREMAN_REVIEW_MODEL` | `claude-opus-5-5` | Foreman [models](foreman.md#which-model-foreman-runs-as): the full reviewer (the `reviewModel` config wins over this) |
| `FOREMAN_VERIFY_MODEL` | `claude-opus-5-5` | Foreman [models](foreman.md#which-model-foreman-runs-as): the work-queue verifier (the `verifyModel` config wins over this) |
| `FOREMAN_TRIAGE_MODEL` | `claude-haiku-5-5` | Foreman [cheap tier](foreman.md#the-cheap-tier): Tier 1 router model (the `triageModel` config wins over this) |
| `FOREMAN_TRIAGE_TIMEOUT_MS` | `30000` | Foreman cheap tier: hard cap on the Tier 1 router; a timeout just routes up to the full review |
| `FOREMAN_BACKLOG_MODEL` | `claude-sonnet-5` | [Backlog autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet): the model that reads the backlog's dependencies (the `backlogModel` config wins over this) |
| `FOREMAN_BACKLOG_TIMEOUT_MS` | scales with the backlog | Backlog autopilot: hard cap on one dependency read. Unset, the budget is `60s + 20s` per backlog item, capped at 10 min - the reply carries one written entry per task, so a fixed cap silently stops working once the backlog outgrows it. Set it to pin a flat ceiling instead. Three failures in a row and Foreman schedules serially |
| `FOREMAN_BACKLOG_RETRY_MS` | `600000` | Backlog autopilot: how long serial mode lasts before the dependency read is retried, so a transient outage doesn't degrade scheduling until a restart |
| `FOREMAN_BACKLOG_STORE_BACKOFF_MS` | `15000` | Backlog autopilot: first wait after the daemon refuses to store a plan, doubling per consecutive failure up to 10 min - a broken route can't cost a model call per tick, and after three it schedules one task at a time rather than stopping |
| `FOREMAN_QUEUE_SETTLE_MS` | `10000` | how long a session must sit idle before its work counts as settled - shared by the work queue's verify step, the PR follow-up, and the backlog autopilot's "is this agent free?" test |
| `MISSION_GOAL_MODEL` | `claude-haiku-5-5` | [Goal](sessions.md#goal): the model that reconciles each instruction with the durable objective. **Settings → Models → Goal** wins where it is set, then this, then the shipped default |
| `MISSION_AWAY_POLL_MS` | `5000` | Time in milliseconds to batch [Away mode](attention-and-alerts.md#away-mode) input changes. The daemon checks time-based stall thresholds after one quiet minute. |
| `MISSION_AWAY_DIGEST_MODEL` | `claude-haiku-5-5` | [Away mode](attention-and-alerts.md#away-mode): the model that writes the return digest's narrative. **Settings → Models → Away digest** wins where it is set, then this, then the shipped default |
| `MISSION_AWAY_DIGEST_TIMEOUT_MS` | `20000` | Away mode: hard cap on the digest call; on a timeout the deterministic rollup stands alone |
| `CLAUDE_SETTINGS_PATH` | `~/.claude/settings.json` | which settings file the hook / statusLine / [cost telemetry](sessions.md#cost-telemetry) installers edit. Overridable so tests never touch your real one |

**`WORK_UNIT_ID` is set, never read.** Mission Control does not take it as a setting. When an
agent starts, Mission Control sets it in that agent's environment to the task's
[work unit](work-units.md#the-launch-environment) id, so MCP config that references it sends the
`x-work-unit-id` header. A value in the daemon's own environment, or
in the shell of the terminal server a pane runs in, is removed from every process Mission
Control starts: an agent carries only its own launch's value, or none.

Every configurable built-in command is declared in the executable catalog. Its override uses
`MISSION_<TOOL>_BIN`, then the compatible `FLEET_` and `HARNESS_` forms. This applies to agent
CLIs, `gh`, Git, Node.js, npm, Jira, Atlassian CLI, Conductor, the legacy Treehouse bridge, terminal backends,
desktop launchers, and the bounded process utilities Mission Control invokes. Existing raw `WEZTERM_BIN`, `CMUX_BIN`,
`GHOSTTY_BIN`, and `ITERM_BIN` values remain supported after the prefixed chain, as does
`FOREMAN_CLAUDE_BIN` for Claude. An override may be an absolute executable or a command name
resolved in the shared executable environment. **Settings > Setup** shows the selected absolute
path and its source. See [Harnesses and terminal backends](harnesses-and-terminals.md) for the
complete deterministic resolution order and refresh behavior.

**Go build cache for agent processes.** Mission Control supplies a default `GOCACHE` in its
shared child-process environment,
including terminal dispatch, Codex app-server, Claude SDK sessions and workflow checks.
It uses `<temporary directory>/mission-control-go-build-<user id>`, where the temporary
directory is Node's `os.tmpdir()` (normally `$TMPDIR` on macOS and `/tmp` on Linux).
Creation requests mode `0700` (owner-only permissions). Existing directories are checked
for directory type and, where UID ownership is available, matching user ownership; their
permission bits are neither checked nor changed. The cache is shared across tasks and
worktrees for that user.
It lives outside disposable session state, so finishing a task does not delete another
task's cache. Go handles concurrent use and trims old entries as the cache is reused.

Sandbox writability was verified on 2026-11-13 with `codex-cli 0.166.0` on macOS
(Apple Silicon). A token-free `codex sandbox` probe in `workspace-write` mode used the
production SDK and terminal launch environment builders to write Node-created files into
the cache, reuse them after session cleanup, and write with a multi-repository
`writable_roots` override. Go was unavailable, so this probe did not run `go build` or
`go test`. These results do not establish writability on other platforms or Codex versions.

A nonempty `GOCACHE` in the child environment takes precedence, including `off`. Terminal
launch wrappers also preserve a nonempty value inherited from the terminal's shell unless
an explicit launch override was supplied. Codex's own `shell_environment_policy` and
Claude's settings still apply after launch; Mission Control does not rewrite those settings.
If you exclude temporary directories from Codex's sandbox or filter `GOCACHE` out of its
shell environment, configure a cache location and write access consistent with that policy.
This default does not change multi-repository writable-root overrides or remove historical
task-created cache folders. Existing sessions pick it up on relaunch.

**Your dashboard settings are stored per machine, not per browser.** Layout, keyboard
shortcuts, alert delivery, and message formatting all live in the
daemon's database (`app_config`), alongside the Foreman, Skills, Harnesses, Task sources, Models, Conductor, and
Cost settings - so they are the same in every tab, on `localhost` and `127.0.0.1` alike, in the
desktop app and in a browser, and they survive an upgrade. The browser keeps a copy in
`localStorage`, but only as a cache so the dashboard paints your layout in the first
frame; deleting it costs one request, not a preference.

### Gemini Local Inspector

Enable **Gemini via Antigravity CLI** and **Local Inspector** in **Settings > Feature flags**.
In **Settings > GitHub Inspector**, turn on Inspector and **Local review**. In **Settings > Models**,
choose **Gemini** for Inspector or inherit it from **Default provider**. **Gemini transport**
applies across app-owned Gemini calls and overrides `MISSION_GEMINI_TRANSPORT`.

- **Antigravity CLI (headless)** uses `agy acp`. Install version 1.5.28 or newer, run
  `agy update` if needed and sign in with `agy acp --login`. Set `MISSION_AGY_BIN` if the
  daemon cannot locate it. If your account's `agy models` list omits the configured model,
  the review uses the account default. Mission Control records the model ID when Antigravity
  reports it. Otherwise, it records the model as `unknown` and leaves the usage unpriced.
  See [Gemini Local Inspector usage and pricing](repository-review-workloads.md#gemini-local-inspector-workers).
- **Gen AI SDK (sdk)** needs no CLI. Set `GEMINI_API_KEY` or `GOOGLE_API_KEY` in the daemon
  environment. For Vertex AI use `GOOGLE_GENAI_USE_VERTEXAI=true`, `GOOGLE_CLOUD_PROJECT`,
  `GOOGLE_CLOUD_LOCATION` and Application Default Credentials accessible to the worker.
  Restart the daemon after changing its environment.

Settings checks local prerequisites without a model call. An unverified sign-in is checked on
the first review. After an authentication failure, correct the credentials and retry the review.
A successful review clears the warning. See [Local Inspector troubleshooting](inspector-and-shipping.md#local-inspector-preview).

### Repository standing instructions

One box per repository, in your own words, that every session Mission Control opens into
that checkout is told before it starts work - *"never run the E2E suite locally, it only
runs in CI"*, *"always prove a bug with a failing test first"*.

Machine-local and per-repository, which is the gap nothing else fills: a repository's
committed `AGENTS.md` reaches every teammate on every machine, and Foreman's standing
guidance is machine-local but global and never reaches a session at all.

| | |
|---|---|
| Stored under | the `instructions.standing` key in `app_config` |
| Shape | one machine-wide `default`, plus a map of repository path to text |
| Per-box limit | 8,000 characters |
| Repository limit | 200 configured repositories |
| Reaches | only sessions Mission Control launches - dispatch, and a task assigned into one of them. Never a session it merely discovered |

A repository is matched by its **longest** configured path, so a rule on
`~/ws/mono/packages/api` beats one on `~/ws/mono`, and matching is on the path boundary -
`/repo-backup` never inherits `/repo`'s rule. The machine-wide default is always sent first,
followed by the matching repository's instructions. An **empty** repository box adds nothing
and keeps the default. Removing an entry can reveal a shorter matching repository key.
Existing saved entries follow these additive rules for new sessions without a migration;
running sessions retain their launch snapshots.

A dispatch that attaches several repositories sends **all** of their rules, since it hands the
agent write access to all of them. The default appears once at the top, followed by repository
additions. Identical additions share one block; additions that govern only part of the launch
are labelled with their checkouts. Each saved block retains its own 8,000-character allowance.

How the text reaches the agent depends on the harness and the runtime, and it is delivered
exactly once either way:

| Harness · runtime | Carried as |
|---|---|
| `claude` · terminal | one `--append-system-prompt`, composed with the ask-channel redirect |
| `claude` · Agent SDK | `systemPrompt.append` on the Claude Code preset |
| `codex` · Agent SDK | `developerInstructions`, merged with whatever you configured in Codex. That channel replaces your configured value, so when Codex cannot report it the merge is skipped rather than overwriting it - and the instructions are sent as prose instead, so they are never dropped. On a fresh launch that is turn one, with the block in the same slot the rows below put it; on a resume after a daemon restart it is the block by itself, because that conversation's request is already in the transcript being reopened |
| `codex` · terminal | turn one, above the request |
| `pi` · terminal | `--append-system-prompt`, a repeatable flag kept separate from Claude's single-value composition |

**A session keeps the standing instructions it launched with.** An edit takes effect on the
next session, not a running one - a live agent's system prompt cannot be rewritten, so the
alternative would be edits reaching two of those five pairs and not the other three. What
each session actually received is recorded at launch and read back unchanged - the only
thing that can move afterwards is which channel carried it, when a restart forces the Codex
fallback above, because a later assignment repeats a rule that rode prose and never repeats
one still installed on the process.

[Cost telemetry](sessions.md#cost-telemetry) is not configured by the environment - it is a switch in
**Settings → Cost** (or `npm run install-telemetry`), which writes these keys into your
`~/.claude/settings.json` `env` block so that every Claude Code session on the machine
inherits them, including ones this app never launched:

| Key | Written as | Meaning |
|-----|-----|---------|
| `CLAUDE_CODE_ENABLE_TELEMETRY` | `1` | turns Claude Code's own metrics on |
| `OTEL_METRICS_EXPORTER` | `otlp` | export over OTLP |
| `OTEL_EXPORTER_OTLP_PROTOCOL` | `http/json` | JSON, so the daemon takes no protobuf dependency |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | `http://127.0.0.1:<MISSION_PORT>` | the daemon; the SDK appends `/v1/metrics` |
| `OTEL_EXPORTER_OTLP_HEADERS` | `x-harness-token=…` | the same per-machine token the hooks present |
| `OTEL_METRIC_EXPORT_INTERVAL` | `15000` | how often each session reports, in ms (5s-60s, set in Settings) |

`OTEL_METRICS_INCLUDE_SESSION_ID` is deliberately **not** written: it defaults to true and
must stay true, because with it false every datapoint arrives with no session id and none
of it can be attributed. If you have set it to `false` yourself, the daemon says so at
startup and the Cost panel says so on screen.

On every daemon start, Mission Control also reconciles this owned telemetry block from the
persisted Cost intent. The edit is idempotent and best-effort. This repairs a file that drifted or
was copied with the state database, while an unreadable settings file is left untouched and logged
for the operator to fix.

> **Upgrading from Fleet Control (`FLEET_*`) or ai-harness (`HARNESS_*`)?** Nothing to do.
> Both older env prefixes are still honored as fallbacks - `MISSION_*` wins where more than
> one is set - so a hook or MCP server installed under an older name keeps reporting without
> being reinstalled. On its first start the daemon renames an existing `~/.fleet-control`
> (or `~/.ai-harness`) state dir to `~/.mission-control`, keeping your db, token, and
> uploads; if that move can't happen the old dir keeps working exactly as before. Persisted
> legacy Treehouse resources keep their recorded provider and fail closed when exact lease
> identity is unavailable. Prefer the `MISSION_*` names going forward.
>
> Dashboard settings (layout, shortcuts, alerts, formatting) are read out of the browser
> once, under whichever product name last wrote them, and saved into the daemon - after
> which the rename can't reach them again. This only runs when the daemon has no settings
> of its own, so it can never overwrite ones you are already using. Settings left behind by
> an older **desktop app** are the exception: renaming the app gave it a new Electron
> profile, and the new one cannot read the old one's storage.
>
> Two things do need a re-run, because they registered a name with something outside this
> repo: `npm run install-service` (the launchd label becomes `com.mission-control.daemon`;
> the installer unloads the old one for you) and, if you use the review channel,
> re-adding the MCP server under its new name (`claude mcp add -s user mission-control …`).

## Enterprise package catalog

The daemon reads `enterprise-packages.json` in `MISSION_HOME` for the
[Enterprise package recommendations preview](enterprise-packages.md). The file replaces the
bundled recommendations for Claude Code, Codex and Pi. **Re-check** applies edits immediately.

## Task shaping references

A [remote shaper](task-shaping.md#remote-shapers)'s header values hold references, never
secrets. Each is resolved when the call is made and never stored, logged or sent to the
dashboard, and every resolved value, caller values included, is redacted from what the shaper
sends back.

| Reference | Resolves to |
| --- | --- |
| `{caller.user}` | The identity declared in `app_config.shaping.caller.user`. Free text, unverified, not a secret |
| `{caller.agent}` | The task's harness: `claude`, `codex` or `pi` |
| `{caller.conversation}` | The task id |
| `{env:NAME}` | The daemon's own environment variable `NAME`, read at call time |

A reference that resolves to nothing, an empty value included, fails closed: the shaper is not
called and its outcome is `unavailable`, naming the reference. `{env:NAME}` never resolves
Mission Control's own API token, its token file, its scout credentials, or its state directory
under any name, and never a value that carries the daemon's token. `GET /api/shaping` reports
every referenced name as `set` or `unset`, never its value, and so it does for each variable a
`command` shaper or a locally started MCP server passes through in its `env` list.

**Where the daemon's environment comes from.** `{env:NAME}` reads the daemon process's
environment and nothing else: not your login shell, and not a file. What that environment holds
depends on how the daemon was started:

- From a terminal (`npm run dev`, `make start`, or `npm start`), it inherits that shell's
  exports. Export the variable before starting the daemon.
- The desktop app and the `npm run install-service` LaunchAgent are started by `launchd`,
  which does not read your shell's profile, so an `export` in `~/.zshrc` never reaches them.
  Set the variable for your login session with `launchctl setenv NAME value`, then quit and
  reopen the app, or restart the service.

The daemon reads its environment once, when it starts, so a variable set or changed afterwards
reaches shapers only after a restart. `GET /api/shaping` reports it as `unset` until then.


## Timed live runs

Start the daemon with `MISSION_LIVE_DURATION=1h30m npm start` to opt into a timed run.
The daemon reads the environment variable at startup. It accepts composed integer `h`,
`m`, `s` units, such as `45s`, `90m`, `2h` or `1h30m`, from one second through 30 days.
An invalid value prevents startup. Leave the variable unset for an unbounded run.
Only the operator can configure the duration through the process environment. The setting applies
to the daemon being started. A desktop window that attaches to an existing daemon or to the
[background service](background-service.md) does not set or change its duration.
When its daemon refuses a timed launch, the desktop shows the configuration error and
leaves the daemon stopped. The exact reason is recorded in `daemon.log`.

One monotonic deadline bounds the instance's admission window from process startup.
Restarting an internal scheduler does not renew it. At expiry, `/api/health` reports
`liveRun: "draining"` and the daemon logs that it is draining. Queued tasks, workflow
attempts, pending messages and capacity retries stop starting. Launch preparation rechecks
the deadline before handing work to a runtime. Queued and retryable work remains available
for the next daemon startup; expiry does not fail or complete it.

Active turns and workflow executions finish, record their ordinary results and release
resources. Ensemble finalizations already in progress save their results or recovery state.
Foreman uses the daemon's deadline for model calls, queued deliveries and automatic queue wrap-up.
The daemon waits while Foreman records an admitted result or restores a refused delivery to its
prior queue state. A workflow check still preparing its checkout defers a dependency claim that has
yet to begin. A terminal prompt submitted before expiry can still await acknowledgement from its
worker. Initial task dispatch keeps observing that worker even after its last acknowledgement
timeout, until the worker acknowledges the prompt, exits, or the operator settles the task.
If the operator already started a turn in a terminal whose task prompt was deferred, the
terminal and its checkout are kept. A failed cleanup can also leave a checkout on the queued
task. Reclaim any retained terminal or checkouts before dispatching or assigning the task
again, or before changing its repositories.
Once those operations have settled, the daemon follows its existing clean
shutdown path, including when idle at expiry. A standalone daemon exits 0. When the desktop app
owns the daemon, the app quits after the daemon exits. There is no forced drain timeout.
A task waiting for human input can therefore keep a run draining indefinitely. Terminal
completion evidence is consumed once per physical submission, including a submission made by an
explicit retry. Repeated observations of one completed turn do not settle another submission. This is
conservative lifecycle accounting, not exact transcript attribution.
If uncertain writes coalesce into one native turn, or a conversation rekey leaves no fresh
completion evidence, a remaining hold needs further evidence or the existing reset/session-removal
path; Retry and Mark sent do not prove completion.
SIGINT, SIGTERM and desktop Quit retain their existing immediate shutdown behavior.


## Shaper sign-in storage

A shaper's sign-in is kept in the macOS Keychain, or in the daemon's memory where there is
no Keychain. An operator signs a shaper in and out from **Settings > Task shaping**, behind the
`shaper-sign-in` preview flag, which needs `task-shaping` on too
([Signing in from Settings](task-shaping.md#signing-in-from-settings)). The shaper's row says
which store holds its sign-in. [Where a shaper sign-in is kept](security.md#where-a-shaper-sign-in-is-kept)
says what is stored and how to remove it.

| Env | Default | Meaning |
| --- | --- | --- |
| `MISSION_SHAPER_SIGN_IN_STORE` | unset | `memory` keeps every shaper sign-in in the daemon's memory only, so none outlives a restart and nothing is written to the Keychain. Unset or `keychain`, the daemon uses the Keychain on macOS when its Keychain addon loads, and memory otherwise. Any other value is read as `memory`, the choice that keeps nothing. Letter case and surrounding spaces are ignored. Follows the usual `MISSION_` / `FLEET_` / `HARNESS_` chain. Read once, the first time the daemon opens the store, which is when both flags are first on |

Off macOS the store is always memory, whatever this says.

## Desktop update channel

**Alpha updates** at the top of **Settings → Setup** opts a managed desktop app into
updates from the latest commit on `main`. It defaults off. Alpha checks about every five
minutes and on **Check for updates**; stable mode retains its six-hour release checks.
Both modes require an explicit **Update Now**, followed by **Restart and Install**. Stable selects
complete signed release assets; alpha pins the exact observed main SHA. While the newest build is
still being signed, either channel offers the newest complete build that is still newer than the
installed app, or reports up to date and names the build in progress. A build that is published
but cannot update this installation still reports pending or unavailable. Neither channel requires
host Node/npm or compiles locally.
A channel change clears an unaccepted offer; an accepted download keeps its immutable identity.
Cancel waits for owned work to stop before another attempt can start.

The desktop shell owns `update-preferences.json` in `MISSION_HOME`, containing
`{"alpha":false}` by default. The preference survives updates and restarts and is separate
from daemon settings snapshots, so repair updates do not depend on a healthy daemon.
Missing or invalid preferences select stable mode. Change this setting through the desktop
UI; browser-only dashboards do not offer application updates. See
[alpha updates](desktop-and-packaging.md#alpha-updates) for binary identity and channel changes.

## Automatic settings snapshots

After the daemon successfully starts serving, it ensures one logical snapshot for the current
local calendar date. It rechecks through the day and writes no second generation for that date.
A date when the daemon never runs has no fabricated backup; the next launch captures the current
date and current settings.

Snapshots live at `$MISSION_HOME/backups/settings/`, which is
`~/.mission-control/backups/settings/` by default. An isolated `MISSION_HOME` therefore gets an
isolated snapshot library and never reads or writes the default one. The directory is mode `0700`
and each JSON file is mode `0600`. The files contain private machine configuration, including
absolute repository paths and imported Persona provenance, so treat copies with the same care as
the rest of `MISSION_HOME`.

Format v1 includes normalized values for every registered setting, including schema defaults,
plus every active or archived operator-owned Persona, session action, Workflow definition, its
immutable published versions, and all five Command slots, including timeout and skip-or-block
policies. Built-in catalog items are supplied by
the application and are not copied. Snapshots also exclude tasks, queues, schedules, sessions,
workflow bindings and runs, reviews, telemetry and spend history, operational away or lease state,
derived reload generations, credentials, tokens, and environment secrets.

Skills snapshots include the catalog-wide default and explicit row choices. Restoring an older
snapshot with no catalog default keeps its previous opt-in meaning, so absent row choices stay off.

Database backup counts and interval (the `database-backups` domain) were added after format v1
shipped. Restoring a snapshot taken before them leaves the current backup settings unchanged.

The daemon publishes a sibling temporary file atomically, verifies its schema and SHA-256 digest,
then applies retention. It keeps the newest 90 `daily` files and, independently, the newest 10
`pre_restore` safety files.

Open **Settings → Restore** to see the owner-only history. The browser receives bounded metadata,
compatibility, catalog counts, and a redacted preview. It never receives a resolved filesystem
path, a snapshot envelope, or raw setting and catalog values. Corrupt, unreadable, and newer-format
files stay visible with an explanation but cannot be selected.

A restore requires selecting a verified snapshot, previewing it, and typing
`RESTORE SETTINGS` in the final dialog. Immediately before the transactional commit, Mission
Control captures a `pre_restore` safety snapshot of the current settings. The restore then replaces
registered configuration and reconciles the reusable Library catalogs. Immutable Workflow versions
already present are retained. Operational state remains untouched, including tasks, queues,
schedules, sessions, bindings and runs, reviews, repository and worktree state, archives, telemetry
history, credentials, tokens, and environment secrets.

The window that confirmed the restore hydrates its browser cache from the daemon and reloads, so
daemon-backed settings and first-paint preferences restart from one source. Other open windows do
not reload automatically. They keep unsaved drafts and show a persistent **Reload now** notice so
the operator chooses when to adopt the restored state.

## The shapers folder

With the `task-shaping` preview on, the daemon discovers task shapers in
`$MISSION_HOME/shapers/` (`~/.mission-control/shapers/` by default): one folder per shaper,
each holding a `shaper.json`. The daemon reads the folder at start, when Settings > Task
shaping opens and at every shaping run, and never creates or writes it. An isolated
`MISSION_HOME` therefore has its own folder and never sees the default one. Settings snapshots
carry only the on or off choice stored for a folder shaper's id, never the folder's files.
Which folder shapers run, and when, is in [the shaper folder](task-shaping.md#the-shaper-folder).

## Commands

```sh
make init              # one-time bootstrap (deps, build, hooks)
make session           # ask the running daemon for a durable manual worktree lease
make session ARGS="--return <lease-id>" # return a clean manual lease by durable ID
npm run dev            # daemon + web (dev)
npm start              # daemon serving built UI
npm run foreman        # Source-development Foreman worker; the packaged app starts its own
npm run build          # build web, daemon, Foreman, Electron, MCP, and satellite bundles
npm test               # full test suite, including real Electron GUI geometry checks
npm run test:workflow-evidence # focused evidence transport and Test Evidence audit checks
npm run test:electron  # focused Electron GUI checks (see AGENTS.md for macOS Seatbelt guidance)
npm run test:e2e       # Playwright: drive the real dashboard against a real daemon (after build)
npx playwright install chromium # one-time setup for test:e2e (npm install does not fetch it)
npm run smoke          # boot the built bundles, and check the MCP one publishes every declared tool (after build)
npm run demo           # token-free demo daemon + dashboard on ~/.mission-control-demo (after build)
npm run typecheck      # tsrs --noEmit --fast (also: make check)
npm run lint           # oxlint over src, hooks, test, scripts, e2e (also: make lint)
npm run install-hooks  # wire Claude hooks
npm run install-statusline # + wrap the status line (terminal model / thinking / context %, plan meters)
npm run install-telemetry  # + cost telemetry env block (see Cost telemetry)
npm run install-service# LaunchAgent (macOS)
npm run personas       # recompile the built-in Personas from personas/*.md (commit the result)
npm run session-actions # recompile the built-in session actions from actions/*.md (commit the result)
node scripts/codex-app-server-bindings.mjs  # regenerate app-server types from the installed Codex
npx tsx scripts/measure-inspector-prompt.ts # size the GitHub Inspector review prompt on this checkout
```

On macOS, `npm test` and `npm run test:electron` validate Electron's framework link before
starting their suites. If a copied dependency tree contains the complete framework payload
but is missing either canonical framework link, the pretest restores that link. If the payload
itself is absent, the command-line pretest re-runs Electron's installer before asserting the
links; the runtime integrity probe that follows still verifies the installed binary before any
test starts. Direct callers of the framework inspection function remain fail-closed and name
Electron's installer as the repair instead of manufacturing a payload.

The same lease and pool policy are visible under **Settings > Worktrees**. The panel can set
default and per-repository native enablement, maximum capacity, and an operator-authored setup
argv for new slots and prepared layer rebuilds. Capacity reductions are future-only until a separately previewed
safe Prune or right-size operation runs. See [Worktree settings and operations](worktrees-and-checks.md#settings--worktrees).

The `make` wrappers for the build and verification commands - `make build`, `make test`,
`make lint`, `make check`, `make smoke` - install dependencies first, through a stamp file
(`node_modules/.install-stamp`) that carries `package.json` and `package-lock.json` as its
prerequisites. So they install in a tree that has never been installed, re-install after a
pull or a branch switch moves either manifest, and do nothing at all the rest of the time.
`make test` runs the tsrs typecheck first, then the Node test suite. The compiler
probes within the test suite use tsrs as well.

After that link check, the pretest probes the installed Electron binary in Node mode. This
loads the platform framework rather than trusting only the installer marker files. If the
generated runtime is truncated or otherwise cannot load, the pretest replaces that package's
`dist` directory from Electron's checksum-verified download cache and probes it again. An
operator-supplied `ELECTRON_OVERRIDE_DIST_PATH` is never modified; a broken override fails with
a diagnostic instead.

The stamp is what makes the second of those work: make is satisfied by any target that
exists, and `node_modules/` exists forever once anything has been installed into it - so
depending on the directory would install once and then silently run the gates against stale
dependencies. The stamp lives inside `node_modules/` so `rm -rf node_modules` invalidates it
too, and is touched only after a successful install, so a failed one is retried rather than
recorded as done.

A never-installed tree is routine rather than exotic: a [workflow Command](workflows.md#command-nodes) runs
its command in a freshly leased [pool worktree](worktrees-and-checks.md#check-leases), and `node_modules/` is
gitignored, so every check starts from a tree with no dependencies at all. Without this it
fails with `TS2688: Cannot find type definition file for 'node'`, which reads like a type
error in the diff under review and is really just a missing `@types/node`. The `npm run …`
forms are unchanged and assume an installed tree.

`npm run test:e2e` is the browser layer: it boots the built daemon against a throwaway state
dir, loads the built dashboard in Chromium, and drives real flows - dispatching an agent,
typing into a conversation - end to end. It spends no model tokens, because every agent
binary is redirected at a local fake through the `MISSION_*_BIN` chain that the daemon
already resolves for operators. See [e2e/README.md](../e2e/README.md) for the isolation
contract and for what to do (and not do) when adding a spec.

It needs two things a fresh checkout does not have: a build, and the browser. `npm install`
deliberately does not fetch Chromium - that would tax every contributor for a suite most
runs never touch - so run `npx playwright install chromium` once per machine. Without it the
run fails with `browserType.launch: Executable doesn't exist`.

Running a single test file has its own command, because the suite's state isolation rides on
a `--import` preload that `npm test` supplies and a hand-typed `node --test` does not. The
command and the contract behind it live in [AGENTS.md](../AGENTS.md#commands), which owns
contributor execution mechanics; they are deliberately not restated here.

`measure-inspector-prompt` prints the review prompt's byte size for the current source and
for a pre-fix revision beside it, so a change to what the GitHub Inspector carries can be shown in
bytes rather than asserted. It reads the older source out of git and never touches the
working tree, so it is safe to run on dirty state.

## Binary desktop installation

See [Binary installation and manual recovery](desktop-and-packaging.md#binary-installation-and-manual-recovery)
for installer options, recovery behavior, and qualification limits.


Shipping stores `codeRabbitAutoResolve` as a default-true boolean in its existing config blob.
Upgrading an install to database schema 38 switches it on once, even if it had stored the old
default-off value, and every other Shipping setting is kept. Turning it off afterwards is an
ordinary stored choice that survives restarts and later upgrades. Settings snapshots include it;
restoring a snapshot applies the value it recorded, and one taken before the setting existed
restores it on. It authorizes only
CodeRabbit follow-up observation and prompts through Foreman, independently of `autoMerge` and
Inspector consent. See [CodeRabbit follow-up](inspector-and-shipping.md#coderabbit-follow-up).

Shipping also stores the [Stacked pull requests](inspector-and-shipping.md#stacked-pull-requests)
pair. `stacking` is `merge` (wait for the prerequisite to merge) or `stack` (start on its open
pull request), and it has **no stored default**: an absent key means the shipped default,
which is `stack`, so an install that never chose stacks eligible same-repository dependencies.
An explicit `merge` is kept. Only an explicit choice on the
Shipping card writes it, and saving another Shipping card leaves it absent. `maxStackDepth` is
an integer from 1 to 10, default 3. Settings snapshots include both, and a snapshot taken before
an explicit choice restores with `stacking` still absent. A dependency edge's own `mode`
(`merge` or `stack`, absent meaning inherit) overrides `stacking` for that edge.

### CodeRabbit workflow reviews

`MISSION_CODERABBIT_BIN` (with the existing `FLEET_`/`HARNESS_` compatibility prefixes) selects
the CodeRabbit executable through the shared locator. Supported locations include
`~/.local/bin/coderabbit` and `~/.coderabbit/bin/coderabbit`. Setup reports selected path/source,
version and stored-auth readiness. Managed probes and reviews disable CLI auto-update with
`CODERABBIT_CLI_DISABLE_AUTO_UPDATE=true`. Credentials are never accepted in visible Command argv;
use stored CLI authentication in the daemon's effective HOME. Check environment credential
stripping remains in force, while proxy and locale settings are preserved.

Root `.coderabbit.yaml` explicit boolean enablement is frozen with each submission. Optional
Library repository-root base/severity tuning shares the normal CAS catalog, settings backups
and legacy-write preservation. Defaults are major, observed origin/HEAD, 45 minutes and ten
executions. Enabled unavailable reviews block with Setup diagnostics; exhausted allowance
always warns and skips. See [workflow behavior](workflows.md#local-coderabbit-command).

## Trusted folders

**Trusted folders** (`trusted-folders`) trusts a whole folder such as `~/code` instead of one
repository at a time. It is on by default. Turning it off in **Settings > Feature flags** hides
the controls below and refuses the routes, but removes no grant: a folder entry already stored
keeps covering its repositories until you stop trusting it in Trust. Not the same as **Trust
repositories Claude Code starts in** (`workflows.autoTrustRepos`), which adds one repository at a
time to the Workflows allowlist only.

### Defaults on a new install and on an upgrade

A **new install** trusts every default indexed directory that exists when its database is
created: `~/workspace`, `~/code`, `~/dev` and `~/upstart`, only those that are on disk, silently.
Each one is written into the Foreman, Workflows and GitHub Inspector allowlists, as trusting it in
Trust would. A default that does not exist yet is never trusted in advance, so an agent cannot
create `~/code` later and clone into a folder nobody chose. Each default must pass the same
checks as a folder you trust yourself (listed under
[Trusting a folder in Trust](#trusting-a-folder-in-trust)), so one that is a repository, at or
above your home directory, or inside Mission Control's state is skipped. Nothing is seeded when
`MISSION_WORKSPACE_DIRS` sets the indexed directories, because you named them yourself, or when a
`MISSION_FEATURE_FLAGS_SEED` first-run seed switches `trusted-folders` off.

An **existing install** trusts nothing on upgrade. Instead **Settings > Setup > Repositories**
shows a one-time **Trust your repository folders** card above the Repositories rows. It lists
each default indexed directory that exists and passes those checks - the same folders a new
install trusts, an empty one included - with its repository count ("no repositories yet" for an
empty one) and a ticked checkbox. Trusting an empty folder covers each repository later cloned
into it. **Trust selected folders** trusts
the ticked folders and **Not now** trusts nothing; either answer retires the card for good. The
card is shown only while it is unanswered and no folder is trusted yet, and never on a new
install, even after you stop trusting the folders it seeded. It is never shown while
`MISSION_WORKSPACE_DIRS` sets the indexed directories either: as on a new install, the defaults
are not indexed then, so there is nothing to offer. If a folder you picked is refused,
nothing is trusted, the card stays with the daemon's sentence, and you can try again. The routes
are `GET` and `POST /api/trust/folders/offer`; the answer is recorded in the `trustedFolders.offer`
app-config row, which settings backups never restore.

### Trusting a folder in Trust

In **Settings > Trust**, **Add repositories** lists repositories under one group per indexed
directory that exists, each with a **Trust every repository in …** switch. Turning it on trusts
the whole directory. Repositories the trusted folders give all three grants stay listed in their
group as "trusted by folder" and can no longer be picked; one a folder grants only partly stays
pickable for the grants it lacks (see below), and one with its own row is listed as "in the
matrix". **N available** counts only the ones that can be picked. Typing a
folder path into the path field trusts that folder and indexes it in one step. Only a repository
root (a work tree's top level, a linked worktree's included, or a bare repository) is added as a
repository; any other folder is trusted as a folder, including one inside another repository's
work tree, such as `~/code` under a dotfiles repository at home. The daemon's refusal sentence
appears under the field when it cannot be trusted, and the path stays there to fix. Repositories outside
every indexed directory keep the plain list.

The **Trusted** matrix draws each trusted folder as one row, collapsed by default: its path (its
resolved path on hover), how many indexed repositories it covers, dashed **folder** pills for
Foreman, Workflows and GitHub Inspector, and "per repo" under YOLO merges. Opening the row lists
the covered repositories under it. A dashed cell is the folder's grant and is not a toggle; a
solid cell is the repository's own grant and toggles as on any row, so a covered repository's
YOLO merges cell is one click. A folder entry saved before the broad-entry check existed is drawn
amber and offers only removal, and a folder whose path now resolves somewhere else says where.
The filter matches folder paths and the repositories nested under them, and opens a folder whose
repository matches. YOLO on a covered repository whose folder grants GitHub Inspector is not
flagged as a blind spot, and the ‡ Commands note names each trusted folder once.

A folder entry can hold fewer than the three grants, for example one saved through Foreman's own
allowlist. Grants from overlapping folders add up: a repository counts as trusted by folder only
when the folders covering it give it all three between them, and a group's switch reads on only
when they do. So a partial folder under a folder that gives the rest reads on. Otherwise its
switch reads off, and switching it on completes the entry. Its repositories stay pickable for
the grants they lack, except one that already has its own row in the matrix: the group lists it
as in the matrix, and it takes the missing grants from its own row's cells instead.

While the flag is on, every Trust write to the Foreman, Workflows or GitHub Inspector allowlist
(an add, a cell click, removing a row, Grant the review) is sent to `POST /api/trust/grants` as
entries to add and entries to remove, never as a replacement list. The daemon applies them to
the lists as it holds them, all in one transaction, under the same broad-entry refusal and
500-entry cap as every other writer. So a change sent this way never drops an entry another
change saved meanwhile, such as a folder's. That protection covers only the changes this route
applies. A writer that still replaces a whole list can overwrite an entry saved after it read
the list: Trust with the flag off, which writes each list whole as before, or a client that
sends a subsystem its whole configuration. A refused change writes nothing, and the pane shows
the daemon's sentence; the write can be tried again. The matrix draws the lists the daemon answers
at once, so a grant just saved is on screen even while a subsystem's next status read is slow.

Until the pane has a folder view read against each of the three allowlists as it currently holds
them, it cannot tell a folder entry from a repository or say which grants a folder gives. That
covers the first read, and any change to any one list since the view was read: a new entry, or a
path already in one list added to another. Every control that writes a grant is paused
meanwhile, and the pane says why. A failed read, the first or a refresh, is retried every few
seconds until one answers.

The folder row's remove button and switching its group off ask first. Folder trust writes are
sent one at a time, so their answers are applied in order. The confirmation covers every
repository the pane knows the folder covers, including ones listed under a trusted folder inside
it. It names which lose all trust, which lose some grants (and which grants), and which keep
every grant, from grants of their own or another trusted folder. That list is only as complete as
the pane's last view. When the repository scan behind it did not answer, the confirmation says
which repositories are inside is unknown right now, never that none are, and that every one of
them loses the trust the folder gives. When the newest read of the folders failed, it keeps the
last list and warns that it may be missing repositories added inside the folder since. It always
offers **Stop trusting …** and
**Cancel**. It adds **Keep each as its own grant instead** only when that would change something
and can be done safely: the list of covered repositories is known (not after a scan that failed),
at least one listed repository would lose a grant, and the entry is not one too broad to be
allowed today. Settings search finds
the folder groups as **Trusted folders**.

Trusting a folder writes its resolved path once into the **Foreman**, **Workflows** and **GitHub
Inspector** allowlists, the same grants **Add repositories** gives one repository. Every
repository inside the folder, at any depth, is covered the moment it exists on disk, including one
an agent clones there later. A trusted folder never grants **YOLO merges**. If no indexed
directory covers the folder, it is added to the indexed directories in the same write. When it
cannot be, because 16 directories are already indexed or `MISSION_WORKSPACE_DIRS` sets them and
does not cover the folder, the folder is refused and nothing changes. Indexing a directory never
trusts it.

The daemon refuses, each with its own sentence:

- a relative path, a path that does not exist, or one that is not a folder;
- the filesystem root, your home directory, or anything above it;
- Mission Control's state directory or its worktree roots, a folder inside them, and a folder
  that contains them;
- a repository itself, the top level of a work tree or a bare repository. Add it in **Add
  repositories** instead. A folder that only sits inside another work tree, such as `~/code` under
  a dotfiles repository at home, is allowed.

While the flag is on, the root, home and Mission Control root refusals also apply to every
newly added entry in the Foreman, Workflows, GitHub Inspector and Shipping allowlists, to `mctl
trust`, and to **Trust repositories Claude Code starts in**. Entries already stored are left
alone. With the flag off those writers behave as before. Those writers still store each entry
as given. A folder trusted through the trusted-folders routes is stored as its resolved path, so
re-pointing a symlink later never moves or widens that folder's trust.

Stopping trust removes the folder's entry from all three lists. **Keep each as its own grant**
first gives every covered repository its own entry, and is refused while the repository scan
cannot answer. Covered means found by the scan taken just before the write, so a repository cloned while you
confirm still keeps its own grant and one deleted since the last scan gets none; if that scan
cannot finish, what an earlier scan in the request found counts too. A write that would take any list past 500 entries is refused before any list
changes, and every write commits in one transaction, so a failure part-way changes nothing.
If the repository scan cannot answer after a write has committed, the write still succeeds and
its answer carries `repositoryScanError`: the covered repositories are then unknown, not none.
Removing a folder whose path now resolves to another folder removes only the entry you named.
Removal goes by the stored entry, not by what the path holds today, so a trusted folder that has
since become a Git repository can still be removed; Shipping's list is never changed. The routes are `GET`, `POST` and
`DELETE /api/trust/folders`, `POST /api/trust/grants` and `GET` and `POST /api/trust/folders/offer`;
with the flag off they answer 404, and folder entries already stored are still honoured. Sessions cannot change trusted folders: `mission_settings` refuses the
`trust.folders` key for reads and writes.

### New arrivals

A repository that lands in a trusted folder, whether cloned in a terminal, by a script or by an
agent, is trusted the moment it exists on disk. Trust tags it **new** so you can see it arrived.
This tag is the only arrival signal: no inbox notice is raised, and no repository inside a
trusted folder can be excluded. Only an arrival into a folder that is trusted when the repository
landed is tagged, and only a folder entry counts: a repository's own grant is never a trusted
folder, so a clone nested inside a granted repository is not tagged. A walk never looks inside a
repository either, so a repository nested in one is the baseline, not an arrival, when the one
above it stops being a repository. The same holds inside a folder a walk skips (`node_modules`,
`vendor` and other build output, and hidden folders): a walk of the directory above never looks
there, so it neither tags nor drops what an index root inside one finds. A repository cloned into an indexed folder before you trust it is not tagged
when you do, and one cloned while a folder is trusted stays tagged if you stop trusting the
folder and trust it again. Trust takes a walk just before it trusts or stops trusting a folder,
so a clone made since the last walk is judged by the trust it landed under. That walk also covers
the folder itself, as deep as walks have gone there before, when the index does not reach that far
inside it: out of the index, or below a depth limit lowered since. If part of the folder that was
searched before cannot be read just then, or a folder above it cannot, trusting it is refused,
naming what could not be read. Stopping trust is never refused for that. It marks the folder, if a trusted folder still covers it then:
the next walk that searches all of it - every part readable, as deep as walks have gone there
before - treats anything new it finds there as having landed while the folder was trusted. That
covers a part that could not be read, and a clone made after the walk passed its directory but
before the change landed. It errs toward tagging: a clone made just after trust is removed, before
that next walk, is tagged too if you trust the folder again. Trusting a folder errs the same way,
on purpose: a clone made after the walk passed its directory but before the grant is written is
tagged. Nothing can tell it from a clone made just after the grant, it was not in the scope you
confirmed, and leaving it untagged would leave such a clone silently trusted. If what the walk finds cannot be saved, trusting a folder is refused with that reason and
nothing changes, while stopping trust still goes ahead, since removing trust matters more than the
tag; arrivals there since the last saved walk are then not tagged. If the walk cannot run at all,
as on a stalled mount, either change goes ahead. Trusting then errs toward tagging, as it does
for a clone made while the grant is written: a repository that landed since the last saved walk
is tagged once a walk reaches it, since nothing recorded whether it came before the grant. A `POST /api/trust/grants` that both adds and
removes folder entries applies its removals even when its additions are refused, and answers the
refusal with the lists as they now stand. To keep one out, move it out of the folder or stop trusting the
folder.

The tag appears in three places until you mark that arrival seen:

- The folder's row in the **Trusted** matrix shows **+N new** beside its count, even while
  collapsed, and a **Mark seen** button.
- Each arrival's own row under the folder carries **new**. Hover it to see when it was first seen.
- In **Add repositories**, the folder's group lists its arrivals first, each tagged **new**.

**Mark seen** marks every arrival the **Trusted** matrix is showing as seen, under every folder
and inside collapsed ones, and a reload keeps them cleared. With the matrix filter in use it
marks only the arrivals the filter keeps, and each folder's **+N new** counts the same ones. Each arrival is marked by itself, so one Trust is not showing is never
cleared with them: an arrival whose directory is out of the index at that moment, for example,
is still tagged when the directory is indexed again. If the daemon cannot save it, the tags stay
and Trust says so under the matrix; press **Mark seen** again.

An arrival is found by the next repository walk of the indexed directories. Trust asks for a
walk when it opens and whenever the window regains focus, so a clone made in another terminal is
tagged when you come back to the window. Mission Control keeps a baseline across walks: every
repository a walk has listed, and how far each directory has been walked (up to the deepest
`MISSION_REPOS_MAX_DEPTH` limit it was walked to). A repository a walk lists is recorded as
arriving when the walk started if an earlier walk reached where it is and it is not in the
baseline. So a clone into a trusted folder is tagged whatever happens before the next walk:
another indexed directory added or removed, a restart, or the folder itself out of the index
while the clone landed, in which case it is tagged when the folder is indexed again. What a
directory walked for the first time or a raised depth limit reveals was already there, and is
not tagged. The same goes for a folder no walk has been able to read yet: what the first walk
that can read it finds there is not tagged. That is the one limit: a walk of a place no walk has
searched before cannot tell a fresh clone from a repository that was always there, so a repository cloned into a folder
before its first walk, or below the depth limit before the limit is raised, is not tagged. The
first walk of a newly trusted folder runs as soon as Trust or the dispatch form next reads the
repositories. An arrival stays tagged until you mark it seen, even if its directory leaves the
index or a lower depth limit hides it for a while: it is tagged again when the walk reaches it.
It is dropped from the record only when a walk that reaches where it was, and searches there, no
longer finds it, because it is gone from disk. A walk does not look inside a repository or a
folder it cannot read, so an arrival whose own folder cannot be read, or one below such a folder - a parent folder that has since become a
repository, say - keeps its tag until it can be seen again. One that is gone from disk and
comes back arrives again, tagged. After the upgrade that brings this in, the baseline starts from the last walk the previous version saved, so a
repository cloned since then is tagged and one that was already there is not. Only a fresh
install, with no earlier walk at all, starts from its first walk and records nothing then. The baseline is stored, so a repository cloned while Mission
Control was not running is still tagged. If the record cannot be saved, the walk still answers
and the daemon logs the failure once; the arrival is recorded by the next walk that can save,
including when the first save after the upgrade is the one that fails, and across a restart
before it succeeds. A record that exists but cannot be read, or is not valid, is never written
over: walks, **Mark seen** and stopping trust leave it exactly as it is and the failure is
logged, Trust shows no tags meanwhile, and once it reads again its unseen arrivals are tagged
as before and the next walk records what arrived in between.

The record of arrivals, which of them you have marked seen, and the baseline is kept on this
machine only, in `repo-arrivals/state.json` in the state directory beside the repository scan
cache, never in the database: walks run behind read-only requests, which must not write to it. Settings backups do not include it, and a restore never adds or clears
tags. `GET /api/trust/folders` reports each covered repository's `firstSeenAt` while it is an
arrival not yet marked seen, and null otherwise. No two arrivals are ever recorded at the same
time: one found in the same millisecond as another is stamped a millisecond later. **Mark seen**
sends `POST /api/trust/folders/arrivals/seen` with each shown arrival and the time it was shown
with, so an arrival that has since left and arrived again is never marked by it. One request takes at most 10,000
arrivals, so Trust sends more in batches. A write that fails answers 500 and marks nothing. With
the flag off it answers 404.

### Fixing trust from Dispatch

With the flag on (the default), the dispatch form fixes missing trust where you meet it instead of sending
you to **Settings > Trust**. A card appears in two cases:

- A workflow that uses Live delivery is refused because this repository is not granted ("This
  workflow uses Live delivery, which is not granted for this repository"). The card replaces the
  **Grant it in Trust** link. After a trust write, a refusal that saved nothing clears, so
  **Dispatch now** works on the next press. When the task was already saved, the form says
  "Trusted. The saved task can launch from the backlog." The machine-wide **Turn on Live
  delivery** link is unchanged, because that is a switch in Settings, not a grant.
- Before you submit, Foreman is enabled, Live and running with backlog autopilot on, the draft
  keeps **Allow backlog autopilot** on, and one of its repositories is not trusted for Foreman.
  A repository the picker lists is judged at once. A path you type that the picker does not list
  is judged once the field has stopped changing for half a second, and the card appears only
  after the daemon confirms it is a repository, so a path still being typed raises no card. Each
  repository is judged as the main checkout the daemon resolves it to, the one a trust grant
  names and a filed task carries, so a subdirectory or a linked worktree is held, and cleared, as
  its main checkout. If the daemon cannot answer for a repository, the form retries, backing off
  to every 30 seconds while the form stays open, and leaves that repository out meanwhile rather
  than hiding the card for the others. The card appears in the dispatch form, above its buttons, with the backlog's own sentence
  ("Autopilot cannot schedule this task: … Manual launch still works."). It shows even while
  **Backlog details**, which holds the autopilot switch, is collapsed. With several untrusted
  repositories it offers them one at a time, and it leaves once Foreman's allowlist covers every
  repository.

The card offers **Trust ~/code (N repositories)** when an indexed directory covers the repository
and the daemon would accept it as a trusted folder, and **Trust only this repository**, which
writes the same Foreman, Workflows and GitHub Inspector grants **Add repositories** writes, never
YOLO merges. A list that already covers the repository through a folder is left alone. If the
daemon cannot yet say which folder to offer, the card offers only the repository and keeps asking,
on the same backoff, while it is shown; the folder button appears once the daemon answers. A
closed form stops asking. Pressing the folder button first asks the daemon for a fresh scan of
the folder and compares it with what the card shows:

The outcomes, in the order they are checked:

- If the request itself fails (no answer, or the daemon refuses it), nothing is trusted, the card
  keeps the offer it showed and says the scope could not be confirmed and why. It asks you to try
  again only when the failure may clear (no answer, a server error, a timeout or a rate limit).
  A new scan that stalls or is refused does not fail the request: the daemon answers with the
  folder's count unknown, and the count rules below decide.
- If the folder is no longer offered, nothing is trusted and the card says so.
- If the card showed a count but the scan cannot count the folder it now names (including a scan
  that stalled or was refused), whether that is the same folder or a different one, nothing is
  trusted, the card keeps the offer it showed and says the folder could not be counted.
- If the scan names a different folder or a different count, nothing is trusted, and the card
  shows the new offer to press again.
- If it names the same folder with the same count, the folder is trusted. That includes a folder
  the card showed without a count (**Trust ~/code**, because the daemon could not count it) that
  the scan still cannot count, for example because it stalled again: no count was offered, so
  there is none to contradict.

The comparison is made when you press, and trusting the folder is a separate request after it. A
repository that lands in the folder in between, or at any time afterwards, is trusted too: a
trusted folder covers whatever it holds, which is what trusting a folder means.

The card
never disables or blocks a dispatch: you can still send or shelve the task untrusted. A refusal
from the daemon is shown inside the card. The routes are `GET /api/trust/repositories?path=`, which
answers which grants already cover the repository and the folder it may offer, and
`POST /api/trust/repositories`. Both expand `~` and resolve the path to the main checkout of the
repository it belongs to, so a subdirectory or a linked worktree trusts the repository that owns
it. They refuse a path that is not inside a repository and a checkout whose main checkout cannot be
proven, such as one whose Git metadata was relocated outside `<root>/.git`, and the write also refuses every entry the broad-entry rule above refuses. When git
cannot answer whether the path is a repository, both answer 503 and the write changes nothing. With the flag off both answer 404 and the **Grant it in Trust**
link works as before.

This is not **Trust repositories Claude Code starts in** (`workflows.autoTrustRepos`), which adds
one repository at a time to the Workflows allowlist when a Claude Code session first starts in it.

## Clone repositories from GitHub

**Clone repositories from GitHub** (`repository-clone`) gives the daemon one safe way
for a repository to arrive: clone a GitHub repository by `owner/name` through your own `gh`
into your clone folder, index it, and apply only the trust you chose. Every surface (the
first-run card, the Repo field, the GitHub group in the picker, `mctl clone`) is a client of the
routes below; none clones or trusts on its own.

The flag is on by default. An installation that never touched it gets every surface below:
the first-run card while no repository is indexed, the Repo field's clone row, the **On GitHub**
group in the Repo picker, Setup's **Sign in with gh** and the **Clone folder** row, and `mctl clone`.
An installation that switched it off keeps it off, and so does an upgrade of one: a stored choice
wins over the default. Switch it under **Settings > Feature flags > Advanced**. With the flag off
every route answers 404 and no clone can start, and each surface draws what it drew before
(see [the first-run steps in Setup](setup.md#your-first-repository)). The one thing that still
runs is the cleanup at daemon start, which removes the partial folders an interrupted clone left
behind (see **Jobs** below). Turning the flag back on needs the operator: sessions cannot,
because a clone writes into folders that may be trusted.

**What an upgrade changes.** The first-run card draws only while the index holds no repository,
so an install whose index holds a checkout never sees it. (Checkouts in folders that are not indexed do
not count; **My checkouts are elsewhere** on the card indexes one.) It does get the clone row under the Repo field when
a GitHub name is typed there, the **On GitHub** group in the picker, **Sign in with gh** in place
of the guide link on a signed-out **GitHub authentication** row, the **Clone folder** row in
Setup, and `mctl clone`. Nothing is cloned, saved or trusted until someone presses a button: the
clone folder stays unsaved until you confirm one (**Use this folder** or **change** and save, on the
card, in the Repo field's clone row or in Setup, or by starting a clone from the dashboard with the
suggestion; `mctl clone` never saves it), and trust is a box ticked or not in the same click as
the clone.

**The clone folder** (`repoClone.directory`) is where clones land. One clone folder serves
every owner, and each checkout gets its own folder inside it: `<folder>/<name>`, or
`<folder>/<owner>-<name>` when that name is taken by something else. It is
empty until you confirm one, and until then Mission Control suggests the folder that directly holds
the most indexed checkouts (a tie goes to the shallower folder, then the name), or, with nothing
indexed, the first of `~/workspace`, `~/code`, `~/dev` and `~/upstart` that exists, otherwise
`~/code`. Starting a clone as the operator with exactly the suggested folder saves it. The folder
is created by the first clone, and removed again if that clone is cancelled or fails and left it
empty. Every save and every clone checks it: absolute after `~`, not the filesystem root, not at or
above your home directory, not inside Mission Control's state, not inside a git repository's work
tree, and an existing folder rather than a file. While `MISSION_WORKSPACE_DIRS` sets the indexed
directories it must be one of them or inside one, because a clone the index cannot see would be
invisible. The setting is protected: sessions cannot read or change it through `mission_settings`,
and its **Clone folder** control is found by Settings search and jumps to the **Clone folder** row
in Setup > Repositories, which shows the saved folder (or the suggestion, marked "suggested, not
saved yet") with a **change** control that saves through `PUT /api/repos/clone/config` and says why
a folder is refused. The folder is also saved by confirming the suggestion when starting a clone.
It names a folder on this machine, so settings backups neither capture nor restore it.

**The first-run card.** While the index holds no repository, Dispatch's Repo step (in Guided and
plain modes), Setup > Repositories and the empty fleet lead to one card. **Clone from GitHub**
takes a name or a `github.com` address, asks `gh` about it once typing pauses, and shows what it
found: owner, visibility, size and where the clone would land. **Clone into** is a required choice
on this card: the suggestion is shown and **Clone** stays disabled until the folder is confirmed
with **Use this folder** or changed. While `MISSION_WORKSPACE_DIRS` sets the index, the card still clones: the folder must be one of the indexed directories or inside one, and any other is refused in a sentence beside the control. Trust is offered in the same click: with Trusted folders on,
"Trust every repository in `<folder>`" (`trust: "folder"`), otherwise "Trust this repository". The
box starts ticked only when the owner is the signed-in account or one of its organizations, and is
unticked with "You are not a member of `<owner>`" otherwise; a folder an existing trusted folder
already covers shows "Covered by the trusted folder X" and asks nothing. There is no YOLO option.
Progress, **Cancel clone**, a failure's sentence with **Retry**, the SSO authorize link and **Sign
in with gh** appear on the one shared clone row. A finished clone says what was trusted and lists
the agent configuration it carries (see step 5 above), and in Dispatch the checkout becomes the
Repo field while the row and its notice stay under it until the form is submitted or closed;
Guided resumes at Kind. **My checkouts are elsewhere** indexes a folder through the same route as
the directory editor, and the card leaves once the index holds a repository, except while it holds
a clone, so the clone's own success does not remove its notice. With cloning switched off none of
this draws, and the Repo field shows the empty-index note and its **Set up repositories** door
instead.

**Clone from the Repo field.** On any install, not only a first run (where the first-run card
stays beside the field), a GitHub name or address typed or pasted into Dispatch's Repo field, in a Single or an Ensemble dispatch, is
asked about once typing pauses, and a row under the field shows what `gh` found and where it will
land: **Clone into** the saved folder, or the suggestion marked "suggested, not saved yet", with
**change**, which saves a folder through `PUT /api/repos/clone/config`. Starting a clone with the
unsaved suggestion saves it, as above. The row's trust box offers that one repository ("Trust this
repository"), ticked for your own account and organizations, or says "Covered by the trusted folder
X". While the row is resolved, **Dispatch now** reads **Clone and dispatch**, **Add to backlog**
reads **Clone and add to backlog** (**Clone and save** when editing a backlog task, **Clone and
schedule after dependencies** while dependencies are unmet), and pressing one, or ⌘↵, starts the
clone and shows its progress row. In an Ensemble, **Review launch** reads **Clone and review
launch**: the clone runs, then the launch plan is reviewed against the checkout, and **Launch** stays
the second press on the reviewed plan it always is. When it is done the checkout becomes the Repo value; a clone that
carries no agent configuration is then sent as the button said, and one that carries any stops at
its done row with the notice, the button back to its own label, so the notice is read before the
first agent loads the repository's settings. A clone that fails or is cancelled leaves the draft as
it was, with the row's **Retry**, and a Retry from the row clones only; so does a clone that
Mission Control refuses to start, whose reason is said under the row. Changing the Repo field while
a clone starts or runs lets go of it: the clone carries on and is listed in Setup > Repositories,
but it neither replaces what the field now holds nor sends the operation it was started for, even
if the field has come back to the same name by the time the clone is answered; a new press clones or
uses it afresh. Nothing is ever filed against
the name itself: every button stays disabled while `gh` is being asked, a clone is running or the
row is refused, and voice cannot send the form while it holds a name to clone. A repository already
on this machine is offered with **Use it**, which makes that checkout the Repo value (a checkout
whose origin git cannot read, kept under a folder named neither `<name>` nor `<owner>-<name>`, is
skipped, so it can be missed and cloned again; see **Where it lands** below); a destination
holding something else offers the `<owner>-<name>` folder. Closing the form leaves the clone running;
reopening it with the same name shows the clone's progress. A clone that finished meanwhile is
taken back, its checkout made the Repo value with its done row, only if the repository is still
where it landed; if that checkout was removed or replaced, the name resolves afresh instead. Either
way the form waits for a press. Attached secondary repositories keep today's behaviour. With
cloning switched off the field shows the GitHub-name note ("That is a GitHub repository...").

**The GitHub group in the picker.** In Dispatch's Repo field only (Trust's **Add repositories** and
every other picker stay flat and never ask GitHub), the list opens with **On this machine** first,
drawn at once from the index, and **On GitHub** under it, headed "signed in as `<login>`". With
nothing typed it shows the 30 repositories you most recently pushed to, across your account, the
repositories you collaborate on and your organizations, from one GitHub call when the list opens,
kept ten minutes and refreshed behind the answer. Typed text shaped like a name or `owner/name`
searches GitHub, scoped to your account and organizations, once it has two characters, 300 ms after
typing stops; the search shows at most 20 rows and is kept five minutes per query. Each row
shows a badge when the repository is not public, a fork or archived, and either "already on disk" or
where it would be cloned. Taking a row writes `owner/name` into the field, and the field's clone row
takes it from there; a row already on disk writes its checkout's path instead. Mission Control never indexes or mirrors your GitHub list: it asks `gh` for one small
answer on demand. The group tells you in a line when it cannot answer, rather than failing on every
keystroke: GitHub's rate budget low (**GitHub search paused until** a time), an organization that
enforces SAML SSO (with **Authorize**, which opens GitHub's own page), more organizations than one
search covers ("Type owner/name to search one"), or `gh` missing or signed out (with **Sign in with
gh**). The local rows are never held up by GitHub. Off, the picker is the flat local list and
`GET /api/github/repositories` answers 404.

**Sign in with gh.** Unless cloning is switched off, Setup's **GitHub authentication** row offers **Sign in
with gh** in place of its guide link: the daemon opens `gh auth login --web --hostname github.com`
in the visible terminal you pick, with the daemon's own `HOME` so the sign-in lands where Setup's
`gh auth status` check reads it. A failed clone row whose reason is `gh-auth` offers the same action.

**What a clone does, in order.**

1. **Resolve.** The reference goes through the same parser as every surface
   (`parseGitHubRepositoryReference`), which accepts only `github.com` and refuses any other host,
   a local path and a URL carrying credentials before any process starts. Then `gh repo view`
   proves the repository exists and the signed-in account can read it, and supplies its owner,
   visibility, fork parent, archived state, size and your permission. A repository `gh` cannot
   read is "not found, or `<login>` cannot read it", with `gh auth switch` as the remedy; an
   organization that enforces SAML SSO answers `sso` with gh's authorize link. The other codes are
   `gh-missing`, `gh-outdated` (older than 2.100.0), `gh-auth` and `unparseable`.
2. **Where it lands.** If an indexed checkout whose origin git can read already has the
   repository's GitHub origin, nothing is cloned and the job ends as done at that path. Folders named `<name>` or `<owner>-<name>` are
   checked first; when none of them is the repository, every other indexed checkout is checked too,
   eight at a time, so a checkout kept under a name of its own is still found. Origins are read
   afresh on every lookup and never cached, because git's answer can change without the checkout's
   own `.git/config` changing (an included config file). What is read is the configured `origin`
   URL, included files followed, not the URL a `url.<base>.insteadOf` rewrite would fetch from: a
   mirror changes where git connects, not which repository the checkout is. A read git does not
   answer (a timeout or a failure) is tried once more and is never remembered. When no checkout
   matches and a folder named `<name>` or `<owner>-<name>` could still not be read, it is very likely
   the repository, so the clone is refused with `origin-unread`, naming that checkout, and **Retry**
   asks again once git answers there. An unreadable checkout under any other name is skipped, so one
   broken checkout in the index never refuses every clone. A destination whose origin cannot be read is
   refused without offering the `<owner>-<name>` folder, for the same reason. A destination holding the same repository that is not indexed yet is used
   and indexed. A destination holding anything else is refused, never overwritten or merged into,
   and `<folder>/<owner>-<name>` is offered.
3. **Clone.** `gh repo clone owner/name <hidden> -- --progress --config protocol.file.allow=never`
   into `<folder>/.<name>.mission-clone-<id>`, which the scanner never enters, with
   `GH_HOST=github.com`, `GH_PROMPT_DISABLED=1` and `GIT_TERMINAL_PROMPT=0`, git's repository
   selectors removed, and no submodules. Full history. The percentage follows git's own
   `Receiving objects` (0 to 90) and `Resolving deltas` (90 to 100) lines. The timeout is 10
   minutes plus one per 100 MB of repository, at most two hours.
4. **Finish.** The folder joins the index when no indexed directory covers it (refused up front
   when the index is full or managed by the environment), the hidden folder is renamed into
   place, and every window is told the index moved. Then the trust you chose is applied through
   the same writers and post-save effects as Trust: `repository` gives that checkout Foreman,
   Workflows and GitHub Inspector; `folder` trusts the clone folder and is refused while Trusted
   folders is off. Never YOLO merges, and indexing never grants. A trust write that is refused
   leaves the clone in place with the reason on the job.
5. **Say what it configures.** The done job lists the agent configuration the clone carries, with
   absolute paths: `.claude/settings.json` and `.claude/settings.local.json` (and whether each
   defines `hooks`, which run shell commands on the first dispatch), `.mcp.json`, `AGENTS.md`,
   `CLAUDE.md` and `.codex/`. A symlink is never followed and a file is read at most 64 KiB, but a
   symlinked entry is still listed, marked as a link, and a symlinked settings file is reported as
   defining hooks, since a harness reads it through the link. It is a notice, not a gate.

**Jobs.** A clone is a job with a state (`queued`, `resolving`, `cloning`, `finishing`, `done`,
`failed`, `cancelled`, `interrupted`), a percentage and a phase. A second request for the same
`owner/name` while one is running joins it, and an operator's trust request upgrades a job started
without trust until it is finishing. Cancel stops `gh` and every process it started, then removes
the hidden folder, before the job reads as cancelled. A failure does the same and keeps its reason
(`network`, `sso`, `not-found`, `disk-full`, `timeout`, `gh-missing`, `gh-auth`); **Retry** is a
new job. Jobs are in memory and the last 20 finished ones are kept. Each hidden clone folder is
written to a small journal in the state directory (`repo-clone-journal.json`, folder paths only)
before anything is cloned into it (a clone whose entry cannot be saved is not started and fails
with the reason), and struck off once it is renamed into place or removed. When
the daemon starts it removes stale `.*.mission-clone-*` folders in the saved clone folder, in the
suggestion while cloning is on, and in every folder the journal names, wherever the caller chose
to clone and whether or not cloning is still on. An entry whose folder could not be removed
stays on the journal for the next start. A window that asks sees each swept folder as `interrupted`.

**Routes** (all behind the flag; writes need `application/json` and a loopback origin):

| Route | Does |
|---|---|
| `GET /api/repos/clone/config` | The folder in use, whether it is `saved` or `suggested`, the suggestion and why, and `indexManagedBy` |
| `PUT /api/repos/clone/config` | Save the folder (operator only) |
| `POST /api/repos/clone/resolve` | What `gh` proved and where a clone would land |
| `POST /api/repos/clone` | Start or join a clone: `{ repository, directory?, layout?, trust?, requestId? }`; 202 for a new job |
| `GET /api/repos/clones` | Active jobs, then the last finished ones |
| `POST /api/repos/clones/:id/cancel` | Stop a job and remove what it wrote |
| `POST /api/repos/clone/requests/:requestId/cancel` | Stop the job a start with that `requestId` made or joined; with none yet, remember the id so the start is refused |

**Request ids.** A client may send `requestId` (8 to 100 letters, digits, `.`, `-` or `_`) with a
start. Every job lists the ids of the starts that made or joined it in `requestIds`, so a client
that never received the answer can tell its own job in the list from anyone else's, without
guessing from the repository, folder or time. Sending the same id again answers the job the first
start made (`joined: true`) rather than beginning a second clone, for as long as the daemon still holds
that job: while it runs and among the last 20 finished jobs, in memory. The guarantee does not
survive a daemon restart (a job swept as `interrupted` lists no ids) or the job falling out of the
last 20, after which the same id starts a new clone. `POST
/api/repos/clone/requests/:requestId/cancel` stops the job that id made, as cancel by job id does,
and answers `{ job, cancelled, marked }`. When no job carries the id yet, the daemon remembers it
and refuses a start that arrives with it: 409 with the code `cancelled`, so a cancel does not lose
a race with a start that is still on its way. That note is bounded and held in memory only. It is
forgotten after ten minutes, the oldest is dropped once 200 are held, and all of them are lost when
the daemon restarts, so a start that arrives after any of those is not refused. A cancel also
stops a job only while cancelling can undo it: a clone that is already finishing lands, and the
answer says `cancelled: false` with the job as it stands. A job lists at most 20 request ids,
and a start that would join it past that is refused with 409 (`collision`) instead of being accepted
without an id its client could never find or cancel it by. Both are
optional and additive: a start without an id behaves as before. `mctl clone` sends one on every
run.

Each change to a job emits the content-free `repo_clone_changed` event carrying only its id; see
[Event stream](event-stream.md).

**Who may grant trust.** A request that carries the harness token, a scout credential or the agent
actor header is treated as an agent or a CLI, by the same rule session control uses. It may
resolve, list, cancel and start a clone with `trust: "none"` only, and may not save the clone
folder; asking it for trust is refused with 403 "Only the operator can grant trust while cloning."
That is a convention against Mission Control's own agent and CLI clients, not a boundary: every
`/api` route is protected by a loopback check alone, so a local process that omits those headers is
treated as the operator, as it is on every other dashboard write. A real operator credential is the
job of the agent-trust security task, which replaces this rule. Agents can still clone with their
own tools; Mission Control grants those clones nothing.

## Mission Control MCP trust

After installing the Mission Control MCP integration, open **Settings > Setup > Agent
extensions** and use **Trust Mission Control in Claude Code**, **Trust Mission Control in
Codex**, or (when `gemini-integration` is on) **Trust Mission Control in Gemini (Antigravity)**.
Each row reads the current user settings; viewing Setup never changes them.

- Claude Code adds `mcp__mission-control__*` to `permissions.allow` in
  `~/.claude/settings.json` (honoring `CLAUDE_CONFIG_DIR` and the installer's
  `CLAUDE_SETTINGS_PATH` override). Existing allow, ask and deny rules remain.
- Codex sets `default_tools_approval_mode = "approve"` in the existing
  `[mcp_servers.mission-control]` table in `~/.codex/config.toml`, honoring `CODEX_HOME`.
  It requires an installed server registration and preserves per-tool overrides.
- Gemini (Antigravity) adds `mcp(mission-control/*)` to `permissions.allow` in
  `~/.gemini/antigravity-cli/settings.json` (the `agy-mcp-trust` row, gated by
  `gemini-integration`). Gemini sessions receive Mission Control's MCP server per session over
  ACP, so no machine-wide MCP registration in `~/.gemini/config/mcp_config.json` is needed.
  Antigravity parses `settings.json` as strict JSON (comments and trailing commas are refused as
  Unknown and left untouched), evaluates rules as `Deny > Ask > Allow`, and leaves unrelated MCP
  servers untouched. Because `agy acp` reads `settings.json` once at process startup, already-running
  Gemini sessions must be restarted or resumed to pick up the change; newly launched sessions
  (including launches using a private `--gemini-dir`, which links `antigravity-cli` back to
  `~/.gemini/antigravity-cli`) apply it automatically. The retired `gemini-mcp-trust` row is not
  reused, and any `mission-control` entry an earlier build wrote into `~/.gemini/settings.json`
  is left untouched.

These are server-specific defaults, including for auto mode. They do not change sandboxing,
global approval policies, other MCP servers, Mission Control's own authorization checks (such as
`Control other sessions`), operator decision prompts (`request_input` and
`request_plan_decisions`), or explicit restrictions. Managed and project settings can take
precedence. Restart agent sessions after applying the change. Ready means the user-level default
is present, not that every effective policy permits every tool.

Repairs preserve comments and unrelated settings and keep the previous file in a private
`<settings-file>.mission-migration-<id>/attempt-*/original` recovery copy. Repeating a
satisfied repair writes nothing. Invalid files are reported as Unknown and left untouched.
Repairs that would change a symlinked settings file are refused before creating recovery files;
an already satisfied symlinked file remains Ready.
Codex TOML with a custom dotted or inline server layout may require setting the value
manually in the server table.

The settings follow the upstream [Claude MCP permission syntax](https://code.claude.com/docs/en/permissions#mcp)
and [Codex configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference).

### Task worktree retention

**Settings > Worktrees > Task worktree retention** stores `worktrees.taskRetentionDays` in the
daemon-owned configuration. It defaults to **7 days** and accepts whole days from **1 to 90**.
Invalid writes are rejected, out-of-range numeric stored values are clamped, and missing or
nonnumeric stored values use 7. A short window brings the deadline of uncommitted and unpushed work
closer; a shortened window still leaves at least six hours of grace after the next observation. The daemon adopts changes without a restart and recomputes
deadlines on successful observation. The observation cadence is independent of
`MISSION_WORKTREE_SWEEP_MS`.

The same retention clock also covers disposable task checkouts Git no longer recognizes and tasks
whose terminal home is proved absent. See
[orphaned task checkouts](worktrees-and-checks.md#orphaned-task-checkouts). For a finished task's
native pool slots, the window works differently: they can return before it ends, and local files
no longer hold them past it. See
[Pool slots of finished tasks](worktrees-and-checks.md#pool-slots-of-finished-tasks).

`MISSION_WORKTREE_CLEANUP_PREVIEW=report-only` selects a read-only trial: retention evaluates
every class, records what it would do as the retention blocker, and never archives, fetches,
resets or deletes. Any other nonempty value except `enforce` also selects report-only. `enforce`,
or no value, is the normal behavior.

With the automatic worktree cleanup flag on, **Pause task worktree retention** in the same section
also selects report-only retention. It holds returns while the clocks keep running, in every sweep
mode. Resuming retention restores the daemon's configured policy.

See [task worktree retention](worktrees-and-checks.md#task-worktree-retention) for deadline
recomputation, grace periods, and the destructive cleanup boundary.

### Automatic worktree cleanup

While [Automatic worktree cleanup](worktrees-and-checks.md#automatic-worktree-cleanup)
(on by default) is on, **Settings > Worktrees > Automatic cleanup** stores `worktrees.automaticCleanup` in
the same daemon-owned configuration:

- `mode` is `on` (the default), `dry-run` or `off`.
- `pauseRetention` backs the separate switch under **Settings > Worktrees > Task worktree retention**.
  `true` selects report-only retention in all sweep modes. `false` is the default and follows the
  daemon's retention policy. A saved `null` is accepted and also follows the daemon policy.
  Existing settings and older settings backups keep their effective retention state. A legacy Yes
  starts with the switch off in On mode, and with the switch on in Dry run or Off.
- `holdDays` is how long a removed checkout or leftover stays in the holding area before it is purged. It
  defaults to **3 days** and accepts whole days from **1 to 30**.

A damaged stored value falls back to these defaults. The dashboard and `mission_settings` share
validation and persistence. A patch that names one field keeps the others. The bounded run history
behind the summary is operational state (`worktrees.sweep`) and is not part of a settings backup.

### Recovery diff retention

**Settings > Worktrees > Recovery diffs** stores `worktrees.recoveryDiffRetentionDays` in the
daemon-owned configuration. It controls how long a managed session's
[recovery diff](worktrees-and-checks.md#recovery-diffs-for-ended-managed-sessions) stays
restorable. It defaults to **14 days** and accepts whole days from **1 to 365**. The dashboard and
`mission_settings` share its validation, persistence and access policy, the same as task worktree
retention. Invalid writes are rejected without a change. A damaged stored value reads as 14. A
change applies to recovery diffs saved afterwards: each saved diff keeps the expiry it was given.
The panel shows the setting while `managed-session-completion` is on, as it is by default.

## Agent environment

In Settings > Harnesses, find **Agent environment** below the per-harness model and effort
controls. Enter a name and select **Add variable**. Each addition
is saved immediately. Select **Delete** beside a name to remove it from future launches. For example, a repository can reference `MY_TOKEN` in a
Claude MCP header or as a Codex `bearer_token_env_var`.

Each managed launch or managed resume reads the listed names from the daemon, then probes the
login shell for any empty or unset names. Each attempt has a five-second limit. If the read
fails, Mission Control logs the failure reason and retries once after 250 milliseconds. If both attempts fail, it
uses any values last read successfully for the current list and shell in this daemon process.
A successful read picks up changed or removed shell exports. Settings reports presence and source.
Missing names and names the daemon could not read produce distinct warnings in the session
details. The launch continues in either case. A running terminal session keeps its launch
warning across daemon restarts. The setting and its backups contain only names. `CODEX_HOME` is
reserved because Mission Control selects the Codex profile for each session.

If another Settings tab saves a different list first, the older tab reloads the saved names
and shows a conflict message. You can then edit the current list.

Agent environment adds selected variables to the usual launch environment. Terminal launches
transfer them through a private one-use Unix socket. The pane must present the random ticket
delivered with its launch command. An invalid ticket leaves the handoff available to the pane.
The terminal backend and processes that can inspect its launch command are trusted. A pane has two minutes to collect its
environment. If the handoff expires, the pane reports the failure and you can start a new
launch. Resuming an unmanaged terminal conversation skips the lookup. Embedded Pi receives
the variables in its shell tool environment. Residents continue to use profile secrets.

## Voice listener backend

Set `MISSION_VOICE_BACKEND` to `auto`, `fluidaudio` or `sherpa-onnx` to override
the stored voice backend for the daemon process. The development launcher also
accepts `--backend`. See [Voice addressing](voice.md) for model setup and file input.

## Storage usage ledger

With **Storage usage ledger** (`storage-ledger`, on by default) enabled, `MISSION_STORAGE_PACE_DIVISOR` divides the unit-walk rests, leased-checkout rotation tick, per-unit intervals, file-change quiet and deadline timers, and storage-limit warning clearance period. The daemon reads this positive integer at startup. It defaults to 1. The full-check schedule, volume and directory inventory checks, five-second watcher reports, persistence and publish timers, and five-minute unit walk timeout keep their usual timing.

With **Storage usage ledger** enabled, `MISSION_STORAGE_WATCH=off` selects
timed rotation. The default enables recursive file-change tracking on macOS.
`MISSION_STORAGE_WATCH=on` explicitly enables it on another platform, including
for small test fixtures. On Linux Node implements recursive watching by
traversing directories.

## Focused Inbox preference

With the `focused-inbox` flag on, as it is by default, `ui.inbox.writtenDetail` (`concise` by default, or
`detailed`) and `ui.inbox.automaticSummaries` (`true` by default, with operator opt-out) are
stored per machine inside the `ui` app-config record and backed up with the `ui` settings backup
domain. Partial updates to `inbox.categories`, `inbox.writtenDetail`, and
`inbox.automaticSummaries` preserve sibling values, and restoring an older or partial backup that
omits `inbox.automaticSummaries` preserves an explicit local `false` opt-out. The
`MISSION_INBOX_SUMMARY_MODEL` environment variable overrides the model used by the
`inbox-summary` job within each conversation's verified original provider (provider overrides are
refused). See the [session settings inventory](session-settings-inventory.md) for session
read/write access policy and [Focused Inbox](attention-and-alerts.md#focused-inbox) for
dashboard behavior.
