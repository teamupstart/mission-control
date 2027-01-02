# Harnesses and terminal backends

Mission Control supports several coding agents and terminal environments without spreading
vendor-specific conditionals through the application. A harness describes an agent's
capabilities. Terminal backends describe how Mission Control can discover, focus, capture,
or write a concrete pane.

For the machine's current binary presence and terminal composition, open **Settings > Setup**.
Each ready executable row shows the absolute path and where Mission Control found it. The same
resolved path and child environment are then used for detection, model discovery, installation
probes, and launch. The panel only links to or copies remedies; it never installs them itself.

## Linux process discovery

On Linux, passive session discovery recognizes Claude Code's `claude` command, its native
version-manager path under `~/.local/share/claude/versions/`, and the npm CLI path. A process
must have a controlling terminal, typically `pts/N`, to appear as an interactive session; a
headless CLI process is not a terminal session. This is separate from **Settings > Setup**, which
can report that Claude Code is installed even when no interactive session is running.

A terminal backend is not required for a discovered process to appear. Without a correlated pane,
Mission Control names the session from the agent and PID and records no terminal handle, so
terminal actions that need a pane remain unavailable. This also keeps a headless Linux host's
missing GUI terminal app from hiding an otherwise detectable Claude Code session.

The daemon initializes one executable environment before it opens state or starts discovery. This
happens for direct CLI and LaunchAgent starts, Electron-spawned daemons, Electron-adopted compatible
daemons, and the separate Foreman worker. Resolution has a fixed order:

1. A per-tool `MISSION_`, `FLEET_`, or `HARNESS_` override, followed by retained legacy names.
2. Supported absolute application locations, including `/Applications` and `~/Applications`.
3. Absolute directories from `MISSION_EXECUTABLE_PATHS` and its legacy prefix forms.
4. Supported per-user tool locations: `~/.local/bin`, mise shims, asdf shims, Volta's bin,
   and `~/go/bin`, in that order.
5. The PATH inherited by the process, then one bounded login-shell PATH reading.
6. Supported OS locations.
7. Any `node_modules/.bin` directory found in step 5, ranked last.

Per-user locations precede inherited and login-shell directories so a Finder or Dock launch
with `/usr/bin` first cannot shadow managed toolchains. Children inherit the same ordering,
including hooks whose `#!/usr/bin/env ruby` shebang must find the managed Ruby. Explicit
operator search directories still take priority.

<a id="github-cli-resolution"></a>

For GitHub CLI, Mission Control checks the login shell's PATH before the default search
order so a discovered shim cannot shadow the CLI selected by the shell. `MISSION_GH_BIN`
and `MISSION_EXECUTABLE_PATHS` still take priority. Setup and screenshot reporting use
the same selection.

Step 7 is a demotion, not an extra search path. A package manager puts the project's own
`node_modules/.bin` at the front of the PATH it gives a lifecycle script, so a daemon started
with `make start` or `npm run dev` inherits that checkout's bundled agent CLI ahead of the one
you installed. Mission Control moves those entries below every real installation instead, so
the daemon drives the Codex, Claude, or Pi build you actually maintain even when it was
launched from a checkout whose dependencies lag. They stay reachable at the bottom of the
ladder, because a project-only tool has nowhere else to be found.

No step scans the filesystem. Login-shell reads time out after five seconds, concurrent reads
coalesce, and misses share a 30-second negative cache. An explicit Setup re-check forces a new
snapshot, so an install or shell PATH change becomes visible without restarting the daemon. The
resolver honors `XDG_DATA_HOME`, `MISE_DATA_DIR`, `MISE_SHIMS_DIR`, `ASDF_DATA_DIR`, and `VOLTA_HOME`
before their standard per-user locations.

The platform's locations in steps 2, 4 and 6, and the command that reads the login-shell PATH,
come from one per-platform table in
[`src/server/platform/executable-environment.ts`](../src/server/platform/executable-environment.ts).
No platform registers a row of its own yet, so every platform uses the POSIX row: the locations
above, and an interactive login shell taken from `SHELL`, falling back to `/bin/zsh`.

The browser-safe capability registry lives in
[`src/shared/harness-capabilities.ts`](../src/shared/harness-capabilities.ts). The daemon's
[harness registry](../src/server/harness/index.ts) adds process, filesystem, transcript,
hook, and SDK adapters. Callers ask for a capability instead of branching on an agent name.

`missionTools` describes how Mission Control's own tools reach a model, independently of
`mcp`, which describes the vendor's MCP client. Claude and Codex use launch-scoped MCP
registrations reported by their launch builders. Pi declares a machine-scoped installed
extension route and keeps `mcp: null`. The [Pi extension](pi-extension.md) bridges the built
MCP server and reports machine-scoped hooks. When the availability probe fails, Pi plan and
scout requests are refused during repository preparation. Existing backlog tasks,
workflow evidence requirements, and caller-required tools are checked again before dispatch
acquires any worktree. The task keeps the integration refusal in its error field.

The installation decision lives in [`mission-tools.ts`](../src/server/mission-tools.ts).
Its `piExtensionInstalled` probe temporarily checks `piExtensionPath()` for the built artifact.
The installer remains a separate phase, and the later Setup phase replaces this probe with
the authoritative environment reading. A launch that carries tools
still passes the separate MCP bundle `initialize` and `tools/list` verification.

### Factory Droid SDK probe

From a source checkout with dependencies installed, export a disposable
`FACTORY_API_KEY` in a dedicated shell and run `node --import tsx scripts/probe-factory-sdk.ts`.
Install Droid separately. Pass its absolute path as the first argument to select
an exact binary. The probe uses the CLI's streaming JSON-RPC transport, not an
installed Factory Node SDK. [Droid Exec protocol](https://docs.factory.com/droid-exec/overview#interactive-stream-jsonrpc-mode)

The probe asks Droid for its model catalog, then opens, closes and resumes the same
native ID with autonomy off in an empty scratch directory. It sends no model
prompts and removes the scratch directory and private Droid home. It reports the
catalog count and the session round trip. A credentialed model turn provides a
separate check of account access. The probe is a development entry point for
[Factory dispatch support](https://github.com/teamupstart/mission-control/issues/1945).

#### Dispatch release gate

The [Factory release gate](https://github.com/teamupstart/mission-control/issues/2393)
is not yet met. No real CLI and protocol combination is certified for Dispatch.
The client sends protocol `1.406.0` and the required legacy API version `1.0.0`.

| Runtime and peer | Evidence | Not established |
| --- | --- | --- |
| Offline CLI fixture, standalone Node on Linux | Catalog, assigned cwd, same native ID, autonomy off, turns and interrupt. Resume bounds the history read; an oversized UTF-8 frame retires the connection. A timed-out approval cannot be answered or replayed. Shutdown stops the owned process group. | Vendor behavior or security isolation. |
| Droid `1.35.0`, Linux x64, peer protocol `1.473.0` | A disposable invalid sentinel produced `-32001` for catalog and initialization over client protocol `1.406.0`. The binary hash was unchanged for the probe; no turn was sent. | Authenticated catalog, settings, resume, interrupt, update behavior during an owned turn, or child credential isolation. |
| Droid `1.36.0`, Linux x64, peer protocol `1.475.0` | The real CLI ran a synthetic loopback model turn over client protocol `1.406.0`. Shell, home and plugin hooks, and home stdio MCP reached the sentinel even with folder trust required. | Factory authentication, signed macOS behavior, or the update guard during an owned authenticated turn. |
| Packaged macOS Electron | `node scripts/smoke-factory-sdk.mjs "/path/to/Agent Mission Control.app"` exercises the shipped bundle with a fake Droid. | No packaged macOS app or real CLI was exercised on the Linux test host. |

Droid starts with the [vendor auto-update guard](https://docs.factory.com/droid-cli/cli-reference)
and folder trust required. Those are not security boundaries. A private `HOME` plus an
allowlisted environment does not stop Droid or code running under the same account
from reading the key. A successful response likewise does not prove project configuration
was ignored. Before registration, verify a disposable credential with a real binary on
both hosts: inspect argv, logs, settings exports, transcripts/events, and run separate
sentinel checks for shell tools, hooks/plugins, and MCP children in both a private home and
a fixture checkout with inherited project configuration. Record only presence booleans and
version/results, never raw responses or key values. Verify a live opt-in turn, interrupt,
same-ID resume, and cleanup including descendants. The process group does not contain
children that create a new session. Until these checks pass and the credential boundary is
enforceable, keep Dispatch unavailable. Setup reports presence, not authenticated readiness.

**Offline exposure reproduction (Linux only).** With Python 3.10+, bubblewrap,
Git, and a trusted local Droid binary, run:

```sh
python3 scripts/repro-factory-credential-exposure.py /absolute/path/to/droid
```

The script creates a new network and PID namespace per trial, with temporary
filesystem state, no host HOME or daemon state, and a fake model on private loopback.
It generates its own invalid marker. Do not supply a key. It sends one synthetic
turn at autonomy off and approves only the fixed fixture command. It does not run
Mission Control or contact Factory. Output contains the binary SHA-256, versions,
and sanitized receipt outcomes, not CLI output, protocol bodies, or credentials.
Before shutting down Droid, the probe waits within the trial deadline for a
connecting MCP server to settle unless Droid explicitly reports a policy block.
If startup remains pending, the probe still prints the receipts it observed but
exits without an isolation result. An unlisted MCP server or a missing hook or
plugin receipt is inconclusive (`null`), not a verified block. Success means the
positive controls reproduced exposure, not that isolation passed. Run the
receipt-contract tests without Droid or bubblewrap with
`python3 test/factory-credential-receipts.test.py`.

- **Private home and folder trust required:** the approved shell, user hook,
  plugin hook, and user stdio MCP child inherited the marker and could read the
  same-owner `0600` key fixture. MCP also received the marker through explicitly
  configured environment expansion. The untrusted checkout's hook and MCP
  did not produce receipts.
- **Project positive control:** omitting folder trust only in the disposable
  fixture made that checkout's hook and MCP execute and reach the sentinel.
  This tests the probes, not what happens in an operator-trusted checkout.
- **System-managed extension deny:** the documented deny-all
  [managed settings](https://docs.factory.com/enterprise/hierarchical-settings-and-org-control)
  for hooks, enabled plugins, and MCP were installed in the fixture. The user MCP
  server was reported policy-blocked. No hook, plugin, or project MCP receipt was
  observed, but the probe cannot verify a policy block for those surfaces. The
  approved shell still inherited and read the marker. Extension policy alone
  is not a credential boundary.

Factory's [per-command sandbox](https://docs.factory.com/autonomy-and-safety/sandbox)
needs a host that can establish the vendor's OS sandbox inside the test boundary.
A tool that did not run is not a successful isolation test. The next experiment
needs active probes on a disposable macOS host with Seatbelt and packaged Electron,
and a Linux host that can run the vendor sandbox with outbound traffic restricted
to the loopback fixture. Require an active shell with no access to the credential
via environment, file, or owner process, and verify that inherited configuration
cannot start an extension outside the boundary. If the vendor sandbox cannot
separate the credential holder from those surfaces, ask Factory for a supported
credential handoff to an auth-only process and a way to verify effective policy
before project code loads. Independently verify the authenticated matrix and
update guard with an operator-provisioned disposable account on those hosts.

The server-side Factory session client keeps one verified Droid process open for
a bounded caller. The client can stream text from serial turns. A turn settles
after Droid acknowledges the prompt and reports a terminal outcome for its
message ID. The client retires the connection if the child exits. If the caller
aborts or completion times out, the client retires the connection and starts
shutting down Droid immediately, even while the caller's callback is still running.

Callers of `withFactorySession` can pass an exact `model` catalog ID, a
`reasoningEffort`, or both. The client checks Droid's account catalog for
enabled models and supported effort levels, then verifies the session settings
before the caller can send a turn. Custom IDs are eligible when Droid lists
them as enabled. With only an effort, the client checks it against the model
Droid selects. On resume, explicit settings must match the saved session.
Omit both options to use Droid's default or saved settings without a catalog
lookup. [Droid stream JSON-RPC reference](https://docs.factory.com/droid-exec/stream-jsonrpc-reference)

The [managed SDK driver](../src/server/factory-droid/sdk.ts) uses that same client.
Dispatch checks the [preview and private key](feature-flags.md#factory-droid-readiness-preview)
before acquiring a worktree. The driver checks again at startup and confirms any
pinned model and effort with Droid before sending turn one. An interrupted session
resumes the native conversation without sending a recovery prompt.

The driver can compact an idle owned session in place with native `droid.compact_session`
on the same transport, so no second writer exists. It reads `droid.get_context_stats`
before and after and reports success only when both are exact, the window is unchanged and
used context fell. It never infers context from `removedCount`. A changed native ID, an
estimated or malformed reply, a timeout, or a disconnect closes the session, gives no
receipt, and leaves the native ID resumable. A running turn, a pending approval or
question, or another compaction refuses it before anything is sent. The Mission display
transcript is not rewritten. Only the supervisor's existing compaction hook reaches this;
resident loops stay refused at launch and no UI control is offered. Verified offline
against a fake Droid only, not a real authenticated Droid (#2393).

Each native conversation keeps its private home and display transcript under
`factory-droid-<native UUID>` in the daemon state directory. Fresh startup failure
removes the just-created home after the child drains. A failed resume leaves the
original home untouched. Normal stop, daemon restart, worktree release and Registry
eviction all retain it. The supported Document task does not automatically publish
an Archives entry; capturing checkout files does not own the separate Droid home.
Do not remove that directory while its conversation is needed. Resume requires the
same home, the original checkout and autonomy off.
Interrupt stops the active turn without closing the session. A lost connection
ends the driver without reporting a completed turn.

#### Scoped Mission tools

A launch and every resume register Mission Control's existing MCP server with Droid through
`mcpServers` on `droid.initialize_session` and `droid.load_session`. Nothing is written to the
user's Droid configuration. The registration is bound to that Mission session (the same
credential that the session and work episode own) and carries only the calls in
`scopedMissionMcp` (`report_status`, `report_blocker`, `clear_blocker`) in
`MISSION_MCP_ALLOWED_CALLS`. Factory declares no `missionTools` vocabulary, so Chat, Plan, Scout,
Bugfix, Pipelines, Ensembles, Residents and Foreman stay unavailable. Document stays the only
dispatchable kind, and no tool is pre-approved: each call reaches the operator-only Attention
inbox as an MCP permission for that exact server and tool, and anything else is denied.

Before the driver can send a turn it checks the built bundle with the existing handshake. It then
polls `droid.list_mcp_servers` and `droid.list_mcp_tools` until the `mission-control` server is
connected from the runtime source and lists exactly the approved tools, all enabled. A failed,
disabled, shadowed, stale (extra tools), missing, or slow server stops the launch or resume with
a fixed message and no turn. Child environment overlay blanks `FACTORY_API_KEY`, and the driver
refuses a registration that contains the key. An agent can still read the same-owner key file
(see the credential gate above), so this is not isolation and Dispatch stays gated on #2393.
Factory's tool names and server source for a connected passed server are taken from the
documentation and verified only against the offline fake.

#### Live conversation and tool evidence

After Droid acknowledges a prompt, the conversation can show partial assistant prose
and observed tool activity while the turn is still running. Reopening the conversation
reads the current snapshot, not a replay of the deltas. Droid's final assistant message
replaces the corresponding streamed blocks. The daemon appends one display record for
the assistant side of each turn, also retaining accepted partial evidence on interrupt,
connection loss or orderly daemon shutdown. If a write reports an error after the complete
record reaches disk, the driver accepts it once. For an incomplete write, it removes
only a verified byte prefix of that record and retries the settled reply on close.
A changed file identity, shortened history or unexpected suffix stops recovery
without deleting unknown bytes. When the retry and transcript
close both succeed, the driver emits `turn_done` and reports any native failure or
interruption before exit. If the retry leaves partial bytes, close makes one final
attempt to remove them. If the retry or the file descriptor close fails, the driver
exits with a transcript error.
A hard daemon kill can lose the in-memory snapshot. Resume does not import native
history or replace old text-only records.

The driver matches notifications to the bound session and its one active send, then
matches progress and results to a tool invocation in that turn. Current JSON-RPC tool
notifications do not carry a turn ID. The driver ignores mismatched IDs when supplied
and keeps a bounded set of recent tool IDs to reject replays. Approval remains in
Attention; neither approval, output chunks nor turn completion proves a tool succeeded.
The conversation and Activity rail show a confirmed tool result or failure only with
matching native terminal evidence, including numeric Execute exit status when reported.
An unresolved invocation stays **Result unconfirmed** when the turn ends.

The display record omits tool arguments, raw output, private messages and model-only
content. Assistant prose is capped and screened for recognizable credential material;
live text holds the last unfinished word to avoid emitting a partial credential. This is
a display safeguard, not credential isolation or protection from arbitrary sensitive prose.
[Live-output coverage](https://github.com/teamupstart/mission-control/issues/2395) uses
fake Droid over the documented JSON-RPC transport and the real browser stream. It does
not verify a credentialed CLI or change the Dispatch release gate.

The driver forwards blocking AskUser questions and supported tool approvals to
the attention inbox. Only an operator can answer the current request. Execute,
Create and Edit requests must describe every action in full and offer both
one-time approval and denial. The driver declines unsupported actions, relayed
requests and nonblocking questionnaires. It never selects a persistent approval.
Interrupting cancels pending requests. A completed turn, timeout or disconnect
retires any outstanding answers. Probes and other noninteractive callers still
reject permission requests automatically.

### Terminal registry

Terminal mechanics are similarly collected in the [terminal registry](../src/server/terminal/registry.ts).
Multiplexer and emulator adapters can compose for one visible session. The binding layer
chooses the innermost pane for writing and capture, while focus walks outward to the
application that can show it to the operator.

The multiplexer registry contains tmux, Herdr, Herdr Desktop, and cmux in that order. The order
preserves an inner tmux pane as the most specific identity, then prefers a persistent Herdr
workspace over the outer self-hosting cmux surface when more than one backend can describe a
process. Herdr Desktop is opt-in: Automatic never picks it, so installing it does not move a
dispatch. See [Herdr Desktop](#herdr-desktop).

cmux needs two things from the machine beyond its CLI, both checked and repairable in
**Settings > Setup**: its app has to be running and listening on its control socket. Choose
**Open cmux** after installing or quitting it, including when an exit left a stale socket
reporting “Connection refused”. Separately, `automation.socketControlMode` has to be `allowAll`
rather than the shipped `cmuxOnly`,
which admits only processes cmux started itself. It is also the one backend whose paste submits.
cmux's typing method writes a leading ESC in a terminal write of its own, so bracketed-paste
markers written by hand reach the agent as an Escape keypress and the literal text `[200~`; its
real paste verb delivers them correctly and appends a carriage return that no parameter
suppresses. The adapter reports that the paste submitted and prompt delivery skips its own
Enter, which is why the paste result carries the fact rather than the caller assuming it.

## Background sub-agents from terminal hooks

A terminal session has no driver to read its background sub-agents from, so its hooks are the
source. Each harness's `HookSpec.subagentSignals` translates its own events into neutral signals
(started, launched, ended, the in-flight set, fold, reset), and
[`hook-subagents.ts`](../src/server/harness/hook-subagents.ts) reduces them into the same
`Session.subagents` summary an SDK driver produces. The registry applies them only to the
terminal runtime; an SDK session's driver owns its summary and its hooks' sub-agent signals are
ignored.

- **Claude.** `SubagentStart` names an agent's type and when it started, but cannot say whether
  it is in the background, so it is remembered and not counted. The Agent tool's `PostToolUse`
  with status `async_launched` counts it, with the short description the model gave the launch.
  `SubagentStop` ends it. `Stop` and `SubagentStop` also carry `background_tasks`, the session's
  whole in-flight set: a sub-agent entry no hook announced is added, and a counted agent missing
  from it was stopped. Shells, monitors and workflows in that list are not agents. The bridge
  forwards these as bounded `agentType`, `agentTool` and `backgroundTasks` fields, and never the
  agent's prompt. It forwards at most 50 in-flight tasks; when it has to cut the list it also
  sends `backgroundTasksTruncated`, and the daemon reads that list as a partial set that adds the
  agents it names and stops none it omits. `SubagentStart` is in the installed event list; hooks
  installed before it was added lack it until reinstalled, and Settings > Setup says so.
- **Codex.** Every child runs asynchronously, and no hook reports the `wait` that would make one
  foreground, so every child counts from its `SubagentStart` to its `SubagentStop`. The Codex
  bridge forwards `agent_id` and `agent_type` on those two events only. Its hooks are
  launch-scoped, so a new dispatch always carries both events.
- **Pi** has no sub-agent signal and never shows the indicator.

Both Claude and Codex fold finished agents on a `UserPromptSubmit`, and start again on a
`SessionStart` with source `startup` or `resume`. For Claude, a prompt raised inside a sub-agent
carries `agent_id` and does not fold. The Codex bridge forwards `agent_id` only on
`SubagentStart` and `SubagentStop`, so every Codex `UserPromptSubmit` folds. Hooks are separate processes that can land out
of order: an ended agent is remembered so a late launch or a late in-flight list cannot revive
it, an in-flight list only stops agents counted before it was taken, and a real `SubagentStop`
overrides a stop that was only inferred. The newest complete in-flight list is also remembered,
so a delayed launch or an older list cannot add an agent that list left out, and a
`SubagentStart` that lands after its launch still moves the agent's start time earlier. A
signal stamped before the newest process start or resume belongs to the previous process and is
ignored, so a late `Stop` or launch from it cannot bring its agents back. A `SessionStart` that
lands late forgets only what was stamped before it, so agents the new process already reported
stay listed. A stop stamped before the operator's latest prompt folds straight into the
"N finished" count when it lands, since that turn has already begun; a prompt that lands late
folds only agents that had finished by its own stamp.

Hooks carry an agent's type, state and timing, and for Claude its launch description, but no tool
or token counters and no last tool, so a terminal row omits those. See
[Background sub-agents](sessions.md#background-sub-agents) for what a session shows.

## Managed terminal resumes

`harness/resume.ts` prepares native resume arguments through `resumeArgvFor`, then uses the
harness's `resumeTools` renderer. It preserves the recorded permission mode and grants only
the task's existing primary and attached worktrees. Model and effort stay in the native
conversation. Claude receives a private atomic MCP config and required-tool allow rules;
Codex receives MCP overrides and its paired hook/trust configuration without dispatch auto
flags. Pi uses the installed extension's verified bridge.

Requirements combine task kind, ensemble membership and every active pinned Persona binding,
including manual, taskless and secondary repository bindings. SDK resumes conservatively
verify the complete Mission tool vocabulary because there is no persisted launch subset.
Unmanaged discovered conversations keep native resume semantics without becoming task owners.

One disposable home follows preparation through either terminal backend. Its lease lives
outside the credential home, under `<state>/runtime/resumes` (alongside `<state>/runtime/agent-state`
for ordinary launch homes and `<state>/runtime/agent-capabilities` for session and checkout
credentials), keeping live session files outside OS temporary directories so macOS `dirhelper`
never deletes them after three days. Pre-upgrade wrappers and leases under the legacy temporary
roots remain recognized across upgrades, and missing `loopback-token` or session capability files
for live sessions are restored automatically without restarting the session. No task, Workflow or
SQLite ownership lives there. Preparation writes a versioned lease before provisioning secrets. The packaged guard
must win an immutable claim/revoke decision before reading its launch config or spawning.
The initial lease record is staged outside the published journal and renamed into place
before any credentials are created. An interrupted staging write cannot block unrelated resumes.
Claim and revoke use atomic hard-link publication for cross-process exclusion without a stale lock file.
Only the daemon holding the exclusive state-home lock prepares leases. Conversation admission,
publication and the in-flight preparation reservation run synchronously, so concurrent session
aliases cannot prepare two launches for the same native conversation. Guards only claim or
complete existing leases; they never prepare a second one.

`spawnManagedResume` and `launchManagedAgentTerminal` take a `ManagedResumeLaunch`, whose
command, checkout and state home come only from `PreparedResume`. Their shared
`terminal/resume-launch.ts` helper records launch intent and owns refusal cleanup and
uncertain-result retention. Callers dispose preparation only if they abandon it before
invoking a managed launcher, for example when SDK stop fails. Ordinary dispatch and terminal
launch inputs remain separate and keep their existing disposable-home policy.

The start deadline is two minutes from external launch intent, after SDK drain. Startup and
the 30-second resource sweep revoke unclaimed expired attempts and finish interrupted cleanup.
Revoked or missing leases permanently refuse delayed wrappers. Acknowledgement alone never
authorizes deletion. Claimed homes are outside daemon exit cleanup; the guard releases them
after normal agent completion and a successful descendant lifetime check across process
groups. New processes must trace to an unrelated, still-live process from before the agent
started. New orphans, including detached and double-forked children, retain the home when
their origin cannot be proven. This may also retain a home for an unrelated new orphan or a
process adopted by a shared ancestor. Missing owners, recycled PIDs, incomplete ancestry and
failed inventory do not authorize cleanup. A crashed guard likewise retains an ambiguous
home for inspection, even after its observed child disappears. Terminal SIGHUP, SIGINT and
SIGQUIT reach the agent while its guard stays alive to observe exit and check descendants;
a terminal signal alone never authorizes credential removal.

`GET /api/sessions/:id/launch` rechecks without spawning and returns attempt IDs, deadlines,
claim states and exact observed wrapper lifetimes. Repeating a resume while an unresolved
lease exists reports that attempt rather than allocating another home. Close the exact
resumed agent normally to let its guard finish; use the discovered session's existing Stop
action when needed. An ambiguous crashed guard or malformed journal needs inspection, not
raw path deletion or a guessed pane kill. Records with foreign or symlinked paths fail closed.

The source guard is built by `npm run build:resume-guard` into
`dist/satellites/resume-guard.mjs`; `MISSION_RESUME_GUARD` redirects it for isolated fixtures.
Source tests build their own guard and MCP fixtures and require no pre-existing `dist/`.
Phase 2 must reuse this prepared value and lease rather than allocate credentials again.
Task adoption, pinned Workflow transfer and early-hook ownership remain Phase 2 work.

## Dispatch terminal preference

Each terminal-backed harness has a **Terminal** chooser under **Settings > Harnesses**. The
shipped value is **Automatic**, which preserves the existing launch policy: use installed
multiplexers in registry order when any are available, otherwise use installed terminal apps in
registry order. The detailed chooser groups those two axes, explains what each launch creates,
and leaves unavailable integrations visible with the reason they cannot be selected.

An explicit tmux, Herdr, Herdr Desktop, cmux, WezTerm, Ghostty, or iTerm2 choice is exact. The next dispatch for
that harness uses only the selected backend and reports a launch error if it is no longer
available rather than silently opening somewhere else. The setting is read at dispatch time, so
a change reaches the next launch without a daemon restart. It is retained while the harness uses
the Agent SDK runtime and becomes visible again if the runtime returns to Terminal.

The backend that created an explicitly selected terminal home is stored on the task beside its
home name. Liveness checks and cleanup use that durable backend identity, so changing the setting
later cannot re-aim an already-running task at another terminal. Historical and Automatic tasks
keep their existing registry-based lookup behavior.

## Multiplexer focus terminal

A session hosted in a multiplexer is detached. It has no window until someone asks for one,
and **Focus** is the ask. Each multiplexer whose sessions need a window carries its own
**Opens in** chooser on its row under **Settings > Setup > Terminals**, and Focus opens the
terminal app chosen there.

This is a different setting from the dispatch preference above, and the two coexist. That one
answers which backend *hosts* a dispatched session, is keyed per harness, and admits
multiplexers. This one answers which terminal app *shows* a session already living in a
multiplexer, is keyed per multiplexer, and offers terminal apps only - attaching tmux inside
cmux inside tmux is not a preference.

The shipped value is **Automatic** for every multiplexer, which preserves the previous
behavior exactly: the first terminal app that can open a window, in registry order. An explicit
choice is tried first and the registry order still follows it, so a chosen terminal that is
uninstalled or fails to open still ends with a window rather than an error. Focus now also
checks that a terminal app is installed before spawning it, so a machine with no terminal app
attempts nothing and reports the existing refusal.

The preference is read at focus time, so a change reaches the next Focus without a daemon
restart, and it is recorded in settings backups under the `terminals` domain.

Which rows carry a chooser is the adapter's answer, not the panel's: a multiplexer that draws
its own window declares no attach argv, and its row reads **Needs no terminal** instead. cmux is
the shipped example. A multiplexer that is not installed keeps the control, disabled, since
there is nothing to set a preference for yet.

## macOS Terminal

On macOS, the Terminal app built into macOS appears in terminal launch menus and in the **Opens in** chooser for detached
multiplexers. It opens a new window for each launch and can find and focus existing tabs by
their TTY. Use the Terminal window itself to type or read the screen for a directly hosted
session. For task dispatch, choose a multiplexer in **Settings > Harnesses** and set that
multiplexer to open in macOS Terminal under **Settings > Setup**. The multiplexer delivers the
initial prompt and retains its pane controls.

macOS may ask permission for Mission Control to control Terminal. Allow it in **System
Settings > Privacy & Security > Automation** if prompted. Passive discovery checks for a
running Terminal before sending Apple Events.

## Sessions started outside Mission Control

**Settings > Setup > Terminals** also holds **Show sessions started outside Mission Control**,
below the multiplexer rows. It is off by default for every install, including upgrades. On, it
also shows Claude, Codex, and Pi sessions started by hand in any terminal. The warning under the
switch is always shown, because those cards rely on the least reliable reads discovery makes.
It is stored in the `terminals` blob (`externalSessions`) and recorded in settings backups under
the `terminals` domain. Which sessions are shown while it is off is defined in
[sessions started outside Mission Control](sessions.md#sessions-started-outside-mission-control).

## Herdr

Mission Control supports stable Herdr 0.8.2 or newer on protocol 20 or newer. A newer protocol
generation is accepted: the response schemas, not the generation number, are what refuse a Herdr
that has actually changed. Set `HERDR_BIN` to an executable path to override the normal `herdr`
lookup on `PATH`. Setup, passive discovery, launch, and pane actions all use the same binary
contract.

The initial adapter is allowlisted to macOS and Linux. It uses a Unix socket and POSIX `env -u`
namespace scrubbing. Windows named-pipe transport and Windows-compatible environment scrubbing are
not yet supported, and other platforms have not been validated. Herdr stays visible but disabled
on those hosts with the reason **Herdr integration is supported on macOS and Linux only**.

This version controls only Herdr's default local server session. It deliberately clears inherited
Herdr session, socket, workspace, tab, and pane selectors for status, startup, and full-client
launches. Named Herdr servers are outside this compatibility boundary.

Through the common multiplexer controls, Mission Control can create and discover workspaces, write
text and keys, apply multiline bracket-aware paste without submitting it, capture visible pane
text, focus an agent inside Herdr, rename a workspace, close it, detach a client, and reattach a
normal full client. Passive discovery and actions on an existing pane never start a stopped
server. Workspace creation is the only path that may start the default server.

Creation verifies the returned workspace, tab and root-pane identities, the requested label,
and the root pane's cwd. Exact cwd spellings are accepted as before. Different absolute local
paths are equivalent only when both resolve to the same physical path, including macOS
`/var` and `/private/var` aliases. Relative paths and remote URI spellings are not resolved
against the daemon's cwd or filesystem. Differing paths that cannot be proved equivalent, or
an incomplete response, leave the creation outcome unknown. Mission Control does not retry the
creation or close a workspace on that uncertain result.

Herdr's socket API has no command parameter, so a dispatch is delivered by typing it into the new
workspace's login shell. Mission Control sends the command and its Enter as separate writes, and
then confirms the pane is running something other than that shell before it reports the launch as
successful. A launch that is delivered but never executed closes its workspace and reports
**Herdr accepted the launch command but the shell never ran it**, rather than succeeding and
surfacing thirty seconds later as a dispatch timeout. When Herdr cannot say what the pane is
running, the launch fails as uncertain and the workspace is left alone, because closing it could
close a live agent.

A pane whose process details cannot be read is listed with an unknown process id rather than
removing every other Herdr pane from the dashboard for that refresh.

For tty-less multiplexer panes, discovery matches the reported root PID to the representative
agent itself or its observed parent chain in the same process snapshot. This includes a shell
replaced with `exec`: the agent then is the pane root, at distance zero. A direct tty match still
takes precedence; otherwise only the unique closest PID match is accepted. Equal-distance
matches are ambiguous, missing process metadata stays unpaired, and parent cycles terminate
without revisiting the root. Matching a directory or display name cannot authorize this join.
The shared correlator supplies this contract to every multiplexer, independently of its host.

Stable Herdr does not expose attached-client tty identities. Mission Control can still select the
correct agent inside Herdr, but if no already-correlated terminal host can be raised, Focus opens a
normal full Herdr client through the existing terminal fallback. Repeated Focus may therefore open
another client. Mission Control never uses direct-attach takeover.

Detaching a normal Herdr client leaves the server-owned panes and their processes running, so a
later full client can reattach. Stopping the Herdr server is different: Mission Control does not
claim arbitrary pane processes survive a full server stop.

With the Herdr CLI installed and its default server stopped, passive discovery reports no Herdr
panes and logs nothing, exactly as tmux and cmux do when they are installed and idle. The state is
reported once, where it can be acted on: the Herdr row in **Settings > Setup** probes the server
and offers **Start the Herdr server**, which runs the daemon's own startup rather than opening a
terminal. See [First-run setup](setup.md).

The emulator registry currently contains WezTerm, Ghostty, and iTerm2 in that order. iTerm2
uses its built-in AppleScript dictionary behind the same capability contract. It enumerates
windows, tabs, and split sessions, addresses every action by the session's stable unique ID,
correlates by normalized TTY, writes text and keys, bracket-pastes prompts, captures visible
contents, focuses an exact split, opens a titled window in a requested worktree, and retitles
the containing tab. Working directory is best effort because iTerm2 reports it through the
shell-integration `path` variable. A missing value leaves `cwd` unknown and does not disable
the session.

An iTerm2 session running tmux composes without a special route. Writes and captures go to
the inner tmux pane. Focus selects that pane, joins the tmux client TTY to its outer iTerm2
session, and raises the exact iTerm2 split. If no client is attached, the existing focus
fallback opens a new iTerm2 window running tmux's attach argv.

iTerm2's app-bundle path proves installation, while the shared host-process gate proves the
GUI is already running before enumeration may use Apple Events. This separation is the
no-auto-launch contract: Setup and passive discovery can report a closed installation but
cannot open it. An explicit terminal launch is allowed to start iTerm2. See
[iTerm2 Automation and permission recovery](sessions.md#iterm2-automation-and-permission-recovery)
for the macOS permission lifecycle.

This is the technical counterpart to [Sessions and conversations](sessions.md). The rules
for adding a harness, preserving browser-safe shared code, and using capability predicates
are in the authoritative [harnesses and terminals contract](agent-guides/architecture.md#harnesses-and-terminals)
and [harness-change contract](agent-guides/change-contracts.md#harness-changes).

### Inventory availability and emulator launch identity

Every terminal adapter's `list` returns `TerminalInventory<T>`: an array for a completed
inventory, including `[]` for confirmed emptiness, or `null` when the inventory is unavailable
or malformed. `readInventory` preserves that distinction when an adapter throws and logs
the backend and original exception at most once per backend per minute across its callers. Discovery
passes the inventory snapshot alongside correlated sessions to Registry, including unavailable
and empty results. Registry uses that same snapshot when a task refreshes its session.
Home liveness and cleanup retain uncertainty.
tmux's definitive empty-server or missing-socket diagnostics count as completed empty
inventory even though the CLI exits nonzero. Timeouts, permission errors, partial output
and unrecognized diagnostics remain unavailable. Saved exact tmux sessions also have their
existing socket- and server-identity liveness check.
`homeAlive` returns `null` on unavailable inventory and only a completed inventory can
establish that a recorded resource is absent. Legacy records on either axis without an exact
resource return unknown, even after a completed inventory: a missing or reused title cannot
identify the original home. This includes externally renamed cmux workspaces. Cleanup preserves
their tracked resources for manual recovery rather than releasing a potentially live checkout.
Unknown observations do not authorize worktree release.

Emulator spawn results retain their pane address as `emulator:<backend>:<paneId>` in the
existing task `terminalResourceId`. Before dispatch adopts an agent, it requires the exact
observed pane or verifies the agent's process ancestry through the private launch wrapper,
checking the wrapper command and both process start times. If the initial wrapper lookup
is too early, adoption reads the private launch marker after session readiness. A captured
process identity still takes precedence over a later marker; the marker location is ephemeral
and is never persisted on the task. The task's
`terminalLaunch` pairs that resource with the exact process-lifetime session ID. It is stored
in an additive nullable `tasks.terminal_launch` JSON column. Existing tasks migrate with no
proof; an old resource selected by a cwd heuristic is not promoted into a verified binding.
Malformed proof is read as absent, and a new launch clears the previous binding.
`Registry.adoptTerminalLaunch` owns verification, durable proof construction, task/session
refresh and work-episode binding for dispatch, SDK handoff and explicit resume. It rechecks
the task's state, session owner and recorded resource after verification before adopting.
The adopted resource outranks the previously cached inventory until the next completed
discovery sweep. This freshness exception applies only to that exact resource, so adopting
a new pane does not restore a different pane whose absence was already confirmed.

Registry associates an enumerated emulator pane with its bound session by the proven UUID.
Launch projection replaces or removes only that backend's handle, preserving other backends.
A completed inventory that omits that UUID removes its handle. Without another usable handle,
the composer is disabled and writes are refused even while the process survives. Unavailable or unobserved inventory
allows restoration of the saved address, and only when the proof matches the bound session
and recorded resource and the adapter declares `restoreTarget`. Ghostty and iTerm2 use stable
UUID addresses; WezTerm declares this capability absent because its recyclable numeric IDs
need incarnation policy. That policy and later backends' native verification remain in their
own phases. No terminal ID encodings or append-only backend IDs change here.

Ghostty does not report a TTY. An external session therefore remains handleless unless an
independent exact correlation is available. Shell cwd, agent cwd, GUI ancestry, mutable
titles and a single unmatched pane do not prove a recipient. Exact TTY correlation and
multiplexer root-process ancestry continue to work unchanged. A verified dispatched Ghostty
session keeps its UUID during an inventory failure and after daemon restart, without a
global timeout increase or a second session-removal path.

### WezTerm mux lifetime and input safety

WezTerm reuses numeric pane IDs after its native mux server restarts. A discovered
`EmulatorTarget` therefore carries an optional `incarnation` alongside its pane and tab IDs.
WezTerm requires that proof for text, paste, keys, capture, focus and retitle. A stale or
legacy handle is refused until discovery supplies a current handle. Stable UUID backends
need no incarnation field, and their restoration behavior is unchanged.

The adapter first asks WezTerm to select its normal default endpoint with
`--no-auto-start` and the inherited `WEZTERM_UNIX_SOCKET` removed. The CLI's socket trace
locates that endpoint; its preliminary pane list does not establish target identity.
The adapter then hard-links the socket and enumerates through that private alias. Its
incarnation records device, inode and birth time. Every target operation repeats endpoint
selection, pins the socket, compares the incarnation and keeps the link until the command
finishes. A restart between validation and execution cannot redirect the alias to the new
socket. The alias is no longer than the original socket basename, to preserve Unix socket
path limits, and is removed in `finally`. A collision never overwrites another entry.

Only the explicitly pinned alias is supplied to the command's environment through the
fixed OS `env` executable. This does not restore inherited socket routing or permit auto
start. Spawn, retitle and the returned target lookup share one pin, so a restart cannot
turn a spawn result into a handle for a replacement pane. Unknown endpoint diagnostics,
non-socket endpoints, unavailable birth time and failed hard links are unavailable
inventory or refused operations, never confirmed emptiness or guessed identities.
The diagnostic format is an upstream compatibility dependency; an incompatible version
fails conservatively. Native verification used WezTerm 20240203-110809-5046fc22 on macOS.

The incarnation is an observation on a live handle, not a new task storage format.
Existing `terminalResourceId` values and Phase 5 launch-process proof remain compatible.
WezTerm still declares `restoreTarget: null`: a saved numeric resource is not sufficient
to recreate write authority after a daemon restart. Fresh discovery supplies that authority.
Neither an unavailable observation nor a refused operation creates an eviction or cleanup
path. Actions continue to own delivery policy; the adapter owns socket addressing.


## Herdr Desktop

Herdr Desktop is its own terminal backend (`herdr-app`), separate from the Herdr TUI above, behind
the opt-in **Herdr Desktop** preview (`herdr-desktop`). While the preview is off it is left out of
the **Terminal** chooser and Setup entirely. It is supported on macOS only; on other hosts it stays
visible but disabled with **Herdr Desktop integration is supported on macOS only**. It was built
against Herdr Desktop 0.1.21 and herdr-core (`hc`) 0.1.23, protocol generation 1. A core that
refuses generation 1 is reported as needing an update before anything is sent to a terminal.

It is never Automatic's choice. A harness dispatches to Herdr Desktop only when its **Terminal**
chooser names it, and an explicit choice that is unavailable fails the dispatch rather than
falling back to another backend.

Herdr Desktop is two programs. herdr-core runs the terminals and keeps them alive when the window
closes; the window shows them as spaces, tabs, and panes. Mission Control reads and types through
the core's JSON-RPC socket and drives the window through `herdr-app ls`, `status`, and `do`. It
finds the socket the way `hc` does: `HC_SOCKET`, then a top-level `socket` in
`$XDG_CONFIG_HOME/herdr-core/config.toml`, then
`$XDG_STATE_HOME/herdr-core/<session>/<session>.sock`, where the session is `HC_SESSION` or
`default`. It never runs `hc connect` or `hc server status`, because both start a stopped core and
passive discovery must not start one. Run the daemon with the same `HC_SESSION` as the window.

A space is the session, a tab the window, and a core terminal the pane. The pane id is the
terminal address and its root process id (`t7@4512`). Discovery lists only local live terminals
labelled with `herdr.space`, which are the ones the window shows. Unlabelled `hc` terminals and
remote SSH addresses (`machine/t7`) are skipped. The core reports no tty, so discovery joins agents
to panes by the terminal's root process. A terminal the core reports without a root process is not
listed, while liveness checks still count live pending terminals in the recorded space directly on
the core. Names come from the window, or from the core's `where` label while the window is closed.

A fresh core numbers terminals from `t1` again, and after a core restart the window restores each
terminal with its old address and space label but a new shell. So an address and label are not
identity. Before every write, screen read, and focus raise, the adapter re-reads the terminal
and requires it to be live, labelled with the recorded space, and running under the recorded
root process. Otherwise the action is refused with **no longer the
pane Mission Control recorded; refresh and try again**, and nothing is written.

A dispatch opens a new space with the worktree as its folder and the agent's argv, which Herdr
Desktop runs under the login shell. On one core connection, the adapter confirms that the new
terminal is on the core it reads and in the requested folder, then waits up to 15 seconds for the
program to take the pane's foreground; a window showing a different core (naming `HC_SESSION`), a
mismatched folder, or a program that never starts closes the space. When the core cannot say,
including when it reports no folder for the new terminal, the space is kept and the outcome is
reported as unknown, because closing a live agent is the worse mistake. With the window closed,
the dispatch fails with **Herdr Desktop is not open. Open it from Settings > Setup, then try
again.** The side pane is best effort.

Paste uses `terminal.send`, which pastes (bracketed when the program enabled bracketed paste) and
then presses Enter. No parameter holds the text unsent, so the paste reports that it submitted, as
cmux's does. The submit counts as verified only when the core reports that the program went to
work within a few seconds, which needs a program that reports its status, as Claude Code does.
Otherwise it stays unverified and pickup waits for the agent's hook. The core has no write that
types without pressing Enter, so plain text is typed key by key, and only text made of ASCII letters, digits, spaces, tabs, newlines and the punctuation
`'`, `,`, `-`, `.`, `/`, `;`, `=`, `[`, `]`, `\` and `` ` `` is accepted. Anything else is refused rather than approximated,
because a shifted symbol's key depends on a keyboard layout the core does not know. Named keys
map to the core's names (Escape is `esc`, Shift-Tab is `shift+tab`). Capture reads the visible
screen.

Focus verifies the pane on the core, runs a bare `herdr-app` detached to raise an open window or
open a closed one, waits up to 10 seconds for `herdr-app ls` to answer and up to 2 seconds for the
window to place the terminal in its recorded space, re-checks the pane, then calls `pane.focus`. A window that still
shows another space is refused with an error naming `HC_SESSION`. It needs no terminal app, so its
Setup row shows **Needs no terminal**. Rename renames the space, and close closes the space and
every terminal in it. With the window closed, close ends each of the space's terminals on the core
instead (skipping other machines' terminals), and the window no longer shows the space when it
opens. Rename still needs the window open.

The Herdr Desktop row in **Settings > Setup** is satisfied only when both `herdr-app` and `hc` are
found, the core Mission Control addresses answers, and the window is open and draws that core.
Space ids are random, so a window showing local terminals that the core does not place in the same
spaces is reported as showing another `HC_SESSION`. A mismatch counts only when a second read of
both sides repeats it, so a terminal opening or closing between the reads is not mistaken for
another core. A read that fails is reported, not taken as a match. A window showing no local
terminal is accepted. A closed window or a stopped core offers **Open Herdr Desktop**, which opens
the app and reports success only once that core answers, waiting up to 3 seconds for it, and the
window does not show another core. Mission Control never starts the core itself.

Not covered: other machines Herdr Desktop reaches over SSH, Linux and Windows hosts, `hc`
terminals the window does not show, and raising the window from another macOS Space.

## Dispatch-time model catalogs

Every model picker that can affect a dispatch reads one browser catalog. The browser starts with
the shipped choices, then reads the daemon's aggregate catalog once when the dashboard loads. It
does not poll and individual controls do not fetch their own lists. Claude Code continues to use
its shipped static choices; Codex and Pi discover theirs.

Pi's rows come from the configured local Pi installation and account, using the same binary
resolution as a Pi launch, including `MISSION_PI_BIN`. The daemon asks Pi for its available models
with one prompt-free RPC command in offline, no-session mode. It does not submit a prompt or call a
model provider. The browser preserves Pi's order and groups every returned row by its reported
provider. The selected value remains one exact provider-qualified string such as
`anthropic/claude-sonnet-5`; no separate provider field is stored.

**Amazon Bedrock is one of those providers, not a Mission Control feature.** Sign in to it from a
Pi session with `/login amazon-bedrock`, and Pi's next catalog answer lists whatever models that
account offers - `amazon-bedrock/deepseek.v3.2`, `amazon-bedrock/anthropic.claude-sonnet-4-5`, and
so on - grouped under `amazon-bedrock` like any other provider. Mission Control keeps no allowlist
of Bedrock models, no region, no profile name, and no AWS credential of any kind: the id is passed
through to Pi unchanged on both runtimes, and Pi makes the call. Refreshing an expired AWS session
is a Pi login, not a Mission Control setting.

Codex's rows come from the configured local Codex installation and account, resolved the same way
a Codex launch resolves it, including `MISSION_CODEX_BIN`. The daemon runs `codex app-server`,
completes the handshake, asks `model/list`, and exits. **It starts no thread and no turn**, so the
probe cannot spend anything, and it runs from a temporary directory so the answer describes the
installation rather than whichever repository triggered it. Codex reports no per-row provider or
context window, so its rows stay ungrouped and carry neither; rows Codex hides from its own picker
are excluded here too, and the selected value remains the exact model id such as `gpt-5.4`.

Discovering Codex's list means the picker can now offer a model Mission Control has no price for.
The [standard-price snapshot](sessions.md#cost-telemetry) recognizes a fixed set of ids and
intentionally leaves a new model unpriced rather than guessing its rate, so such a session runs
normally and simply reports no estimated cost.

The daemon caches a successful discovery for five minutes, per harness. A dashboard reload normally
consumes that cache. **Retry Pi models** and **Retry Codex models** force the same aggregate read
with `?refresh=1`. If refresh fails, the daemon serves that harness's last successful list when one
exists and otherwise returns its compact shipped fallback. A transport failure in the browser
likewise leaves its current choices in place. These degraded states show a bounded status message,
keep every picker and dispatch action enabled, and never expose the probe's process output. A Codex
too old to know `model/list` reports the same fallback as any other failure rather than an error.

One degraded state is not a failure at all and is named separately: both harnesses answer with the
models the account they are **signed in to** offers, so a signed-out installation replies
successfully with an empty list. The notice says the harness reported no available models and that
it is probably not signed in, and then names the step - open a Pi session and run
`/login <provider>` (`/login amazon-bedrock` for Amazon Bedrock), or set that provider's API key,
or run `codex login` in a terminal. Pi's sentence names the command rather than one vendor's
account, because Pi's catalog is whatever provider the operator configured. Retry alone cannot
resolve it, which is why the notice no longer offers only that.

A saved model absent from the current response is appended once as **not currently reported**. It
remains selected and submit-safe in Harnesses Settings, ordinary and guided dispatch, recurring
missions, Ensemble member rows and summaries, Personas, Foreman, the GitHub Inspector, and the
per-task-kind rows under [Settings → Models → Task kinds](models.md#task-kinds). Catalog absence is
therefore not revocation and never rewrites an operator's selection.

The per-harness **Default model** and **Default effort** on this page are the bottom of the
dispatch ladder rather than the whole of it: a task kind can name its own harness, model and
effort, and those sit one tier above these. See [Which model
wins](dispatch-and-backlog.md#default-model).

## Session skill delivery

`HARNESS_CAPABILITIES.sessionSkills` describes how each harness receives its private skill
folder on terminal and embedded launches. This delivery is on by default. The global link
column lists the folders each harness reads when global links are present, including when
**Also install for sessions Mission Control didn't start** is on.
The [Session-scoped skills guide](skills-and-settings.md#session-scoped-skills) explains the
feature flag and the global install switch.

| Harness | Terminal | Agent SDK | Reads global links of | Measured |
| --- | --- | --- | --- | --- |
| Claude | `--add-dir <folder>/claude` on launch and resume, plus a one-time folder-trust record for the folder root | `additionalDirectories` on launch, relaunch and restore | Claude (`~/.claude/skills`) | 2.1.341: skills load under their own names; additions and removals are picked up live and by `/reload-skills` (terminal sessions receive `/reload-skills`; SDK sessions rely on live folder watching) |
| Codex | A private `CODEX_HOME` on launch and resume: the bundle's `codex` folder, linking every entry of the operator's Codex home unchanged, with a real `skills` folder of links to the operator's own skills plus the copies | `skills/extraRoots/set` with `<folder>/codex/skills`, after `initialize` and before `thread/start` or `thread/resume` | Codex (`~/.agents/skills`) | 0.172.0 and 0.174.0: both list the skills under their frontmatter names, and Codex's watcher carries toggles, so neither needs a reload command. The extra root reports additions and removals; the private home's `skills` reports additions, while a removal was not reported within four seconds (a re-scan drops it) |
| Pi | `--skill <folder>/pi` on launch and resume; no trust record | `additionalSkillPaths` on launch, relaunch, clear and restore; read at launch (no reload) | Pi (`~/.pi/agent/skills`), Codex (`~/.agents/skills`) | 0.85.1 terminal: a `--skill` folder's skills are listed as `/skill:<name>` (RPC `get_commands`); SDK 1.8.0: `additionalSkillPaths` is merged on every loader load |
| Gemini (Antigravity) | None: Gemini has no terminal runtime | A private `--gemini-dir` (`agy-gemini-dir` in the launch's state home) on launch, relaunch and restore: links back to your `~/.gemini`, with a real `skills` folder of links to your own skills and the folder's copies, rebuilt at each launch and restore; read when a session opens (agy acp has no reload command) | Gemini (`~/.gemini/skills`), Codex (`~/.agents/skills`) | agy 1.5.28: `--gemini-dir` moves agy's user skills directory to `<gemini-dir>/skills` (`spike-findings.md`, answer 18); without it agy reads `~/.gemini/skills` (answer 20) |

## Resident skill isolation

`HARNESS_CAPABILITIES.skillSelection` handles resident skill selection separately from
delivery and invocation of the Mission Control catalog. Its value is `null` for Claude Code and Codex until a
real installation passes exact-set isolation at launch and resume, including native additions,
edits, deletions and built-in changes. Pi is outside the resident scope and also records `null`.

Measurements on Claude Code 2.1.310 and Codex 0.160.0 found these counterexamples:

| Harness | Proposed control | Observed limitation |
| --- | --- | --- |
| Claude | `CLAUDE_CONFIG_DIR` containing only a snapshot | Project `.claude/skills` still appears in the command list. |
| Claude | Launch `settings` plus snapshot plugin | `strictPluginOnlyCustomization: ["skills"]` in launch settings does not remove the project fixture; the plugin loads alongside it. |
| Claude | `--disable-slash-commands` | Removes the snapshot skill as well. |
| Codex | `CODEX_HOME` containing only a snapshot | Loads `~/.agents/skills`, project `.agents/skills` and system skills too. |
| Codex | Disable bundled skills and known native paths in `skills.config` | Known paths are disabled, but a skill added after constructing that list remains enabled. |

Reproduce with `node --import tsx scripts/probe-resident-skills.ts`. The script resolves the real
binaries through the executable registry, records their versions and hashes, creates disposable
fixture homes, and requests skill lists without sending a model turn. Its success means it
confirmed the counterexamples, not that either harness supports isolation. It stops at discovery
failure; invocation, resume, authentication and effective-settings preservation remain unproven.
What the probe cannot reach is a real stored login: its homes are disposable, so it holds none.
That was measured by hand on 2026-11-03 against Claude Code 2.1.317, with the production
resolver, snapshot and driver, the operator's own user-scope configuration and a loopback model
API. A user-scope `{ "type": "http", "url": "https://mcp.vercel.com" }` server the operator had
signed in to connected with that login, with all 241 of its tools, both inherited and selected;
forced through the launcher instead, the same server failed to connect. Claude Code keys the
login by the server's name and `sha256(JSON.stringify({ type, url, headers: headers || {} }))`
and reads it from the login keychain under `$USER`, which the daemon's environment carries. Under
another name, with the URL normalized to a trailing slash, or without `$USER`, it reported
`needs-auth`, and it then cached that verdict by name in `~/.claude/mcp-needs-auth-cache.json`.

The probe definitions are source code; captured output belongs in workflow evidence, never Git.

Claude documents `strictPluginOnlyCustomization` as
[managed policy](https://code.claude.com/docs/en/settings-reference#strictpluginonlycustomization),
which is a different scope from ordinary launch settings. Codex's
[skill rules](https://github.com/openai/codex/blob/main/codex-rs/config/src/skills_config.rs)
are per-name or per-path enablement. Neither reference replaces a measurement of a proposed
wider mechanism. Native name-by-name disabling alone cannot enforce the approved freeze policy.

The operator approved a wider isolation investigation on 2026-10-30. Reproduce those checks
with `node --import tsx scripts/probe-resident-skills-wider.ts`. The script uses the real
harnesses with disposable homes and local mock model endpoints, so it exercises skill
invocation without paid model calls. The additional measurements did not establish a
supported mechanism:

- Claude's SDK `skills` allowlist hides unlisted skills from the model's catalog and rejects
  their Skill tool calls, but a direct `/native-project` prompt still loads the native skill.
- Parent `managedSettings.strictPluginOnlyCustomization` excludes user and project fixtures,
  but plugin-provided skills and inline plugin commands still load. Combining it with the SDK
  allowlist does not block direct invocation of an unlisted inline plugin command. Wildcard
  skill overrides and plugin Skill permission denies also failed that invocation check.
- Codex's `skills.include_instructions=false` removes the automatic catalog, but an explicit
  `$native-project` still loads the native skill. `features.skills=false` did not remove the
  catalog. An enabled `skills.config` entry did not discover a folder outside native roots.
- On macOS, an outer filesystem sandbox allowing only snapshot `SKILL.md` files passed
  discovery, selected-skill invocation and selected-skill resume checks. It also retained a
  fixture file credential, six checked non-skill configuration keys, repository instructions
  and a fixture MCP tool. However, the harness's normal sandboxed `exec_command` failed with
  `sandbox-exec: sandbox_apply: Operation not permitted`; the same call without the outer
  sandbox succeeded. That candidate is rejected because normal tool operation must remain
  available with the operator's chosen permission mode.

These checks do not prove isolation for every built-in or plugin, all authentication methods,
all effective settings, or other operating systems. In particular, copied Codex built-ins were
listed but not each invoked. No production launch uses the experimental outer sandbox, no
permission mode is relaxed, and both resident skill-selection capability cells remain `null`.

After reviewing those results, the operator selected **Ship catalog only** through Mission
Control's structured decision form. Phase 4 therefore ships source registration, indexing and
browsing for both harnesses. Profile skill selection, effective-set snapshots and launch/resume
integration are deferred. This is an explicit scope reduction; it does not relax the frozen-set
policy or establish support for any unverified mechanism.

## Resident MCP isolation

`HARNESS_CAPABILITIES.mcpSelection` records how a resident run starts exactly its MCP snapshot
plus Mission Control's own server, at launch and on every resume. Unlike skill selection, each
harness below passed a real-installation check (`scripts/probe-resident-mcp.ts` for Claude Code and
Codex, `scripts/probe-antigravity.ts` for agy), so each carries a value; Pi has no MCP client and
records `null`.

| Harness | Mechanism | What it does |
| --- | --- | --- |
| Claude Code | `strict-mcp-config` | The SDK's `strictMcpConfig`, with Mission's server and the snapshot in `mcpServers`, plus `disableClaudeAiConnectors` in launch-scoped settings. The CLI reads no user, local, project or plugin MCP configuration for the run. A global remote server with no header, query, fragment or key-shaped path segment, on `https` or loopback `http`, is in `mcpServers` as configured (name, `type`, `url`, `headers: {}`), so Claude Code's own transport presents any OAuth login it holds for it; every other usable global server is a scoped-launcher entry. After start, `mcpServerStatus` is checked against the set: every server in it must be configured and connect, and one reported failed, disabled or needing a login refuses the start. So does a set Claude cannot confirm within 60 seconds: a status call that fails or goes unanswered, or a server still starting. The same check runs on the relaunch after an authentication failure. |
| Codex | `codex-home-overlay` | A per-run `CODEX_HOME` that links every entry of the operator's Codex home except `config.toml`, which it generates on every start: the operator's file with every MCP statement removed byte for byte, `sqlite_home` pointed at the operator's home, and the snapshot under quoted keys. Before `thread/start` or `thread/resume`, `config/read` with layers is checked. |
| Gemini (Antigravity) | `agy-gemini-dir` | A launch-private `--gemini-dir` that links every entry of the operator's `~/.gemini`, except that its `config` folder is a real folder leaving out `mcp_config.json`, the file agy loads into every session. The snapshot rides ACP `session/new` beside Mission's server: stdio and launcher entries as stdio servers, remote ones under their configured `http` or `sse` transport when `initialize` advertises it. Every process start, including the new process a compaction or a clear starts, mints its own launcher credentials. Pinned only: `allNativeSources` is `null`. |

A profile on [all native sources](residents.md#all-native-sources) opts out of this table on
purpose, and only where `mcpSelection.allNativeSources` is set. On Claude Code its mechanism is
`lift-strict-mcp-config`: the launch renders Mission's server and the snapshot (custom servers only)
in `mcpServers` exactly as above, but without `strictMcpConfig` or `disableClaudeAiConnectors`, so
Claude Code also loads its user, local, project and plugin servers and the account's claude.ai
connectors at every start. That is the MCP launch every other Agent SDK session makes, so there is
no isolation to probe. The post-start `mcpServerStatus` check still requires Mission's server and
every snapshot server to connect, and no longer refuses a server outside the snapshot.

Codex uses `codex-native-home` for profiles on all native sources. The app-server
stays on the normal Codex home, so native MCP configuration and OAuth remain owned by Codex.
Mission Control's server and the snapshot's custom servers ride launch-only overrides and are marked
required. Custom definitions use a TOML table with quoted names so dotted names stay intact.
Every custom server is represented by a scoped launcher entry, keeping its definition out of
the app-server arguments.
`config/read` checks active layers for custom name collisions and for fields that would merge into
Mission Control's registration. A standard Setup registration can coexist because launch flags
provide its command, arguments and environment. Native servers outside the snapshot are allowed to
start. Codex reads native configuration again when the run resumes.
Mission Control checks registrations and active layer versions before and after thread startup.
If the checks observe a change during startup, the resident stops before its first turn.

Checked on 2026-11-09 against Claude Code 2.1.319 and a real account's configuration, through the
production driver and without sending a prompt: a pinned launch reported only Mission's server.
The same launch on all native sources first reported a user-scope server and a plugin server, both
still pending; once settled it reported the user-scope server and the account's claude.ai
connectors (Slack among them), all connected, and no longer listed the plugin server. Mission's server,
passed in `mcpServers`, was the one that started (scope `dynamic`) even though the user scope also
defined a server named `mission-control`. The output is workflow evidence, not part of the
repository.

An overlay alone is not an exact set. Measured on Codex 0.160.0, a trusted project's
`.codex/config.toml` both adds servers and merges fields into a server of the same name, and
thread-level `config` overrides split keys on every dot, so they cannot address a server named
`foo.bar`.

Resident launches and resumes pass `project_root_markers=[]` to the app-server,
making the resident's working directory (its worktree root or private workspace) the project
discovery boundary. This is the resident launch contract: an ancestor's `~/.codex` must not
reenter as a project layer, even when trusted and containing Setup's registration. The overlay still
carries the operator's non-MCP configuration and linked user instructions. Workspace-local
`.codex` settings and instructions remain available; ancestor project settings and instructions
are outside this resident boundary in both MCP modes. Ordinary sessions keep native project discovery.

This ancestor exclusion was verified separately on **2026-11-17 (America/New_York)** with
**Codex 0.166.0**. The configuration-only native probe captured the production SDK's launch and
resume arguments and read `config/read` in disposable repository-free and worktree directories,
including a symlinked `CODEX_HOME`. The trusted home layer was absent with the boundary; user and
workspace settings survived, and workspace-local MCP conflicts still refused the start. The probe
started no threads, model calls or MCP servers. This measurement covers that Codex version.
The exact command was
`node --import tsx --input-type=module < e2e/.artifacts/codex-active-home-round-1/native-probe.txt`.
The source and output are retained as workflow evidence `codex-active-home-native-source-round-1`
and `codex-active-home-native-round-1` in run `6c8ae404-82a5-4870-8478-be9dff7649cd`;
the probe file is gitignored evidence, not a checked-in script.

The Codex check then:

- ignores layers with a nonempty `disabledReason`, which Codex reports for diagnostics but
  excludes from the effective configuration;
- switches off, from the overlay, a server that only another layer defines (written as
  `[mcp_servers."name"] enabled = false`), then reads the layers again;
- refuses the start when another layer adds a field to one of the run's servers, or sets
  `enabled = true` on a server the overlay switched off, naming the file;
- stops the session if Codex reports starting any server outside the set
  (`mcpServer/startupStatus/updated`).

MCP servers start only at `thread/start`, never at `initialize`, so the check runs before any
server loads. A layer edited between the check and the thread start (a few milliseconds) is the
remaining window; the startup-status watch catches any server it would add.

Reproduce with `npm run build:resident-mcp-launcher && node --import tsx scripts/probe-resident-mcp.ts`.
It drives the production drivers against the real binaries, with every home disposable, both model
APIs answered by loopback mocks and every agent environment built from scratch, so it spends no
tokens and reads no operator user configuration. Machine-managed policy still applies to the CLI.
Use a disposable test host or container whose policy permits the fixture MCP servers. [Claude Code settings precedence](https://code.claude.com/docs/en/settings#settings-precedence)

Measured on 2026-10-30 on Claude Code 2.1.310 and
Codex 0.160.0, at launch and on resume, 75 of 75 checks passing; the output is
[retained on pull request #1269](https://github.com/teamupstart/mission-control/pull/1269#issuecomment-6532974173).
Measured again on 2026-11-03 on Claude Code 2.1.317 and Codex 0.166.0, 75 of 75 passing, after
OAuth servers began reaching Claude Code directly; that output is retained on the pull request
that made the change. A later harness release is not covered until the probe is run against it:

- Fixture servers that record their own start, placed in every native source a fixture can reach
  (Claude: user, local, project and plugin; Codex: user and a trusted project, including a dotted
  name), never started. A server added natively after launch, and an argument, environment variable
  and timeout added to a snapshot server's native entry, did not reach the resume. Exactly Mission's
  server and the snapshot started, each with its snapshot definition.
- A project layer that adds a field to a snapshot server, or forces a foreign server on, refused the
  Codex launch before any server started.
- A global remote server behind an OAuth login, with no header or query value, whose endpoint
  publishes OAuth metadata and answers 401 with a Bearer challenge, was handed to Claude Code
  directly. With no stored login in the disposable home, Claude Code reported it `needs-auth` and
  the start was refused, naming it and saying it needs a login. An endpoint that publishes no
  metadata fails Claude Code's client registration and is reported `failed` instead.
- Sentinel secrets on a stdio server and an HTTP server, both through the scoped launcher, reached
  only their own server; the HTTP fixture received its header and query through the bridge. Neither
  they nor the launch tickets appeared in any process argument of the probe's own descendants, the
  agent's environment, the output of a shell command the agent ran (`env`, driven by the mock
  model), another server's environment, the generated configuration, the transcript or the logs.
  Every credential file was owner-only and gone after the start.
- The Codex overlay kept authentication, user instructions (`AGENTS.md`) and the session files
  linked to the operator's home, and created no database inside the overlay.

The probe definitions are source code; captured output belongs in workflow evidence, never Git.
Run `node --import tsx scripts/probe-resident-mcp.ts --codex-native` after building the launcher
to check native Codex launch and resume against disposable user and workspace configuration,
including a pre-existing Setup registration, custom servers and loopback fixtures. A separate
Codex app-server completes a synthetic OAuth login and saves it in the fixture home's file store.
The protected endpoint rejects an anonymous request and requires the saved bearer for successful
MCP initialization and tool listing in both fresh and resumed resident processes.
Not measured: system and managed Codex configuration, which a fixture cannot place without
administrator rights, and Claude Code's managed MCP file. The layer check and the startup watch
cover both at runtime by refusing a start rather than trusting them.

## Codex SDK background sub-agents

Codex app-server sessions report children from their native `thread/started`,
`subAgentActivity`, and `collabAgentToolCall` frames. The adapter projects only children
proven to belong to the current thread tree into the shared `Session.subagents` summary,
so the existing sub-agent display reads the same source as other harnesses. A child is
background work except while an in-progress `wait` names it. Overlapping waits keep it
hidden until all finish; a completed or interrupted sender turn also releases its waits.
The parent's own completion does not finish its children.

Role or nickname, spawn prompt or preview, and reported completion state populate the
rows. Receipt time supplies elapsed time; tokens, tool counts, last tool and launch links
stay absent because these frames do not provide them. `notFound` does not invent an end
state. Finished rows fold after the next accepted send, including steering, but not on an
unsolicited parent turn or a refused send. The send snapshots each finished child's run;
a child that restarts and finishes again before acknowledgement keeps its new result visible
until the following send. Context clearing drops the old summary, and
late frames from retired trees cannot repopulate it.

The summary lists at most 12 agents, running first, then newest finished; overflow finished
rows fold into the count. Adapter bookkeeping retains at most 512 child identities and
512 waits, forgetting the oldest beyond those limits. Summaries use the shared emitter's
immediate membership/state and five-second counter-change policy. This adds no persisted
state and changes no Codex frame routing, notification muting, or PR attribution.
