# Troubleshooting

Start with the symptom you can see. The linked feature pages are the authoritative
reference when you need the underlying behavior or configuration.

## The daemon will not start because port 7317 is already in use

Mission Control's daemon uses port 7317 by default. First run `make status` to find the
process id listening on that port. It does not say which checkout started that daemon, so check
with `lsof -a -p <pid> -d cwd`. To replace only that daemon, stop it with `kill <pid>`, then
start the service again. `make down` and `make up` stop the background daemons of every
checkout, because they match any `src/server/index.ts` process. Use `make logs` when the daemon
did not bind so you can see its startup error.

Do not casually start a second daemon on another port. The default port bind is also
not the state ownership boundary; a daemon with an isolated home and a different port can
still discover and write to the same local sessions. See
[Configuration](configuration.md) and [Skills and settings](skills-and-settings.md#the-daemon-is-no-longer-strictly-reactive).

## The daemon says the state home is already owned

Mission Control locks `$MISSION_HOME/daemon.lock` before it opens SQLite. The startup error
names the owning daemon's PID and API port. Stop that daemon if this start is meant to replace
it, or set `MISSION_HOME` to a genuinely independent state directory if both daemons are
intentional. Do not delete `daemon.lock`: the file is durable metadata, while the kernel-held
lock is the ownership authority and is released automatically after a crash.

## The dashboard freezes for seconds or minutes at a time

A dialog stuck on its progress label, or a list that stops updating and then catches up all at
once, can mean the daemon's event loop stopped, not that the action failed. Every request that
arrives during the stall waits for it to end. `Voice shell report failed status=unavailable` lines
in `daemon.log` can be another symptom: in the incident behind issue #1843 one appeared while the
loop was stopped. Whether they always mean a stall has not been established, so the watchdog's own
lines below are what confirm one.

A `[sqlite] checkpoint worker failed; checkpointing inline` line means the daemon's write-ahead
log checkpoints moved back onto the event loop. The daemon keeps working, but on a busy disk single
commits can then stall it for hundreds of milliseconds. See
[the architecture guide](agent-guides/architecture.md#process-boundaries).

The daemon runs an event-loop watchdog. A worker thread watches a heartbeat from the main thread,
and when the main thread goes `MISSION_LOOP_STALL_MS` (default 5 seconds) without yielding, the
worker counts it as a stall. If no capture was attempted within the cooldown (five minutes by
default, `MISSION_LOOP_STALL_COOLDOWN_MS`), it then tries to start an inspector CPU profile of the
main thread and take one snapshot of its JavaScript stack; within that cooldown it only logs and
counts the stall. With the worker not running, no capture is attempted at all, and the main thread
notices the stall afterwards from timer drift. The snapshot pauses the main thread, typically for a
millisecond or two. If the inspector does not confirm the resume within 10 seconds, the watchdog
disconnects its session, which releases the thread. The watchdog resumes only pauses it requested:
a breakpoint or exception pause is never taken as its own. While the daemon has an inspector server
open, as when started with `--inspect`, another debugger's explicit pause would look the same as
the watchdog's, so the snapshot is skipped and the capture rests on the profile. Every line the
daemon writes to `daemon.log` starts with an ISO-8601 UTC timestamp, the same format as the
Electron main process's own lines, so a gap in the log is a gap in time you can measure. Look in
`daemon.log` for:

```text
2026-11-29T13:50:14.700Z [watchdog] event_loop_blocking ms=5003 since=2026-11-29T13:50:09.697Z capture=started report=/Users/me/.mission-control/diagnostics/loop-stalls/loop-stall-2026-11-29T13-50-09-697Z-4242.json
2026-11-29T13:52:41.100Z [watchdog] event_loop_blocked ms=151400 started=2026-11-29T13:50:09.697Z p99_ms=151392 max_ms=151392 capture=captured report=/Users/me/.mission-control/diagnostics/loop-stalls/loop-stall-2026-11-29T13-50-09-697Z-4242.json top="blockingFunction (file:///Applications/Mission%20Control.app/Contents/Resources/app/dist/server/index.mjs:48211:9)"
```

The worker tries to write the first line while the stall is still happening, so it can appear even
if the daemon is killed before it recovers. A full or closed output pipe drops it. The stall may
still be recorded elsewhere, but none of it is certain: the second line is written only when the
loop comes back, and the same pipe can drop it too; a report exists only when a capture was
attempted (not `rate_limited`) and its report could be written and kept within the size budget;
telemetry records the stall on recovery, only when collection is on, and only once the worker's
result reaches the main thread: a shutdown that stops the watchdog first discards a capture still
in progress. On the second line, `top` is the snapshot's innermost frame, or, when the snapshot has
no usable frame (it is missing, failed, or landed after the stall and kept none), the innermost
frame of the profile's hottest stack.

A capture is a `.json` report and, when the profile could be saved, a `.cpuprofile` beside it under
the same name. The report holds up to 40 of the snapshot's innermost frames and the profile's five
hottest call paths, each with its share of the samples, which shows whether one call or a series of
calls held the loop. Any of it can be missing. When the report exists, its `error` says why: the
snapshot or the profile failed, or the profile was too large for the size budget, in which case its
hottest call paths are still in the report. A profile that cannot be shown to have started inside
the stall, for example because a long native call delayed its start until the stall was over, is
marked `stale: true` in the report: its samples are not taken as the stall's, so it neither counts
as a capture nor supplies `top`. The snapshot's heartbeat check is made while the main thread is
still paused, so `stale` on the snapshot means the pause itself came after the stall. The
watchdog's stall ends at the first heartbeat after it, which fires at the first timers phase the
main thread reaches, with no idle time before it. Work that ran in between, after the call that
caused the stall, including other timers that fell due first, cannot be told apart from the stall
and counts as part of it. When `boundedToStall` is true, the profile's hottest call paths cover the
stall only: samples taken after that heartbeat are counted in `samplesAfterStall` instead. When it
is false, the end of the stall could not be placed on the profile's clock, so nothing was separated
out: its hottest call paths may include work from after the stall, and the profile then neither
counts as a capture nor supplies `top`. The profile's clock is not the heartbeat's: on a Mac, V8's
profile clock stops while the machine sleeps and `process.hrtime` does not, so they differ by every
second slept since boot. The watchdog measures that offset when the profile stops and places the
stall's end with it. Each measurement round starts and stops a short profile between
`process.hrtime` reads. On a machine busy enough to stall the daemon, one round can be preempted
too long to place the offset closely enough, so the watchdog takes up to five rounds and combines
their readings. When the offset still cannot be measured, or it does not hold for the whole profile,
for example because the Mac slept while the profile ran, `error` says so and `boundedToStall` is
false. Either way, the `.cpuprofile` keeps every sample. When the
report itself could not be written or kept, there is no report to say so: the recovery line shows
`report=none` and carries the `error`, when that line can be written. The `.cpuprofile` is the
whole profile. Open it in Chrome DevTools: **Performance**, then **Load profile**. It is meant to
stop 10 seconds after the profiler starts, which can be a little after detection, but it stops only
when the main thread next takes the inspector's interrupt, and a stall can delay that to its own
end.

Two limits of the profile, with what supports each. The measurements are recorded with the pull
request that added the watchdog (issue #1843); the causes given are inferred and were not confirmed
in V8's source.

- **A loop already running when the profile starts can be missing from it.** Measured on
  2026-11-30 with the watchdog itself: a function that spins in one loop for 3 seconds, called from
  a timer, in Node 26.7.0 (3 runs) and in an Electron 43.8.4 utility process with Node 24.22.1 (2
  runs). Every run put all of the profile's JavaScript samples on the function's anonymous caller
  (`(anonymous) <- listOnTimeout`, share 1), and the snapshot named the function itself. A profile
  started before the same loop began did not name it either: it put the samples on the calling
  function. The likely cause is that V8 had already optimized the loop, compiling it on-stack or
  inlining it into its caller, so the profiler attributes its time to the caller. In these runs
  the snapshot named the loop, so check the snapshot first when the report has one. It can be
  absent, if it failed or was not taken, or have no frames, if it landed after the stall ended
  (`stale: true`); then only the profile remains, and its hottest stack may name only the loop's
  caller.
- **The profile can run past its cap.** `Profiler.stop`, like every inspector message, reaches
  the main thread only when it next runs JavaScript. This is measured for a stall that is one long
  native call: the watchdog's inspector session could not even open until the call returned. A
  stop that falls due during such a call lands only after it. For JavaScript loops this is not
  measured: one test run on 2026-11-29 saw a stop answered 2.5 seconds after the cap while the
  main thread polled the file system, but 28 runs on 2026-11-30 (20 standalone, 8 under the test
  runner, with that loop and with a plain spin) all stopped within about 50 milliseconds of the cap.

Reading the recovery line and the report:

- `capture=rate_limited` means a capture was attempted for another stall within the cooldown (five
  minutes by default), whether or not that attempt succeeded. The stall is still logged and
  counted, without a new report.
- `capture=failed` means neither the profile nor the snapshot recorded JavaScript inside the stall,
  or the report could not be written or kept within the size budget. The line's `error` says why. A
  report that could not be written or kept shows `report=none`. A stall that is one long native
  call, such as a single large `node:sqlite` statement or an `execSync`, ends this way: neither the
  profile nor the snapshot can reach the main thread until the call returns, so both land after the
  stall and are marked `stale`, or, if the call outlasts the inspector's 10-second request timeout,
  are missing from the report with a timeout in its `error`. The stall's duration, log line and
  telemetry are still recorded.
- `capture=unavailable` means the watchdog's worker was not running: it could not start, or it
  failed or exited later. The stall was noticed afterwards from timer drift, with no stack. An
  earlier `[watchdog] capture worker did not start`, `capture worker failed` or `capture worker
  exited with code` line says why.
- A large `pauseLatencyMs` on the snapshot, or `startLatencyMs` on the profile, means the main
  thread took the inspector's interrupt late, possibly only after the stall ended. Check `stale`
  before using either: a stale snapshot keeps no frames, and a stale profile is not taken as the
  stall's. One cause is a long native call, such as one `node:sqlite` statement. When that call is
  the whole stall, both land after it and are stale, as described under `capture=failed`, so the
  report has no frames for it. Only when more of the stall follows the call can the snapshot still
  land inside it, and then its frames show JavaScript that ran after the call returned. A
  JavaScript loop that goes seconds without taking the interrupt would have the same effect; that
  was seen once and has not reproduced (see above).

While the watchdog's worker is running, a host sleep is not reported as a stall; with the worker
down, the timer-drift fallback can record a long sleep as a `capture=unavailable` stall. Retention
keeps up to the newest ten captures by default (`MISSION_LOOP_STALL_REPORTS_KEPT`), fewer when the
byte cap, 8 MiB by default (`MISSION_LOOP_STALL_REPORTS_MAX_BYTES`), is reached first. It runs
after each write of a capture's report, during a stall as well as after it, and, when its deletions
succeed, brings the watchdog's capture files back within the cap. Other files in the directory are
outside that budget: retention neither counts nor removes them. While a file is being written, and
between a profile write and the report write that follows it, the capture files can briefly exceed
the cap. A capture's `.tmp` file, left by a write the daemon did not finish because it was killed,
never counts toward the cap, and every retention pass, including the one when the watchdog starts,
tries to delete it. A deletion that fails is skipped silently and tried again on the next pass. A
profile too large to fit is summarised in its report and not saved, and the report's `error` says
so. Every 15 minutes the daemon also logs `[watchdog] loop p50_ms=… p99_ms=… max_ms=… stalls=…` for
that window. With [telemetry](observability.md#daemon-diagnostics) on, each stall is also a
`mission.daemon.loop_stall` fact with its duration and delay percentiles but no stack.

## Chrome is blank when forwarding a Linux daemon to a Mac

Use the **built daemon** for a one-port forward. It serves the dashboard, `/api/*`, and
`/events` on the same loopback port. Do not change its bind address to `0.0.0.0`, expose it
through an EC2 security group, or disable the loopback Host guard. Anyone who can access the
forward can control the daemon as you, so keep the Mac listener private too.

### Isolated verification

On Linux, in the checkout you want to verify, use Node.js 24 or newer:

```sh
node --version
npm ci
npm run build
# A fresh home and disabled discovery avoid adopting the host's live sessions.
STATE_DIR=$(mktemp -d /tmp/mission-forward-check.XXXXXX)
mkdir -p "$STATE_DIR/workspace"
MISSION_HOME="$STATE_DIR" MISSION_PORT=17317 MISSION_POLL_MS=0 \
  MISSION_WORKSPACE_DIRS="$STATE_DIR/workspace" node dist/server/index.mjs
```

Leave that process running. From another Linux terminal:

```sh
curl -i http://127.0.0.1:17317/
curl -i -H 'Host: localhost:27317' -H 'Origin: http://localhost:27317' \
  http://127.0.0.1:17317/api/health
```

Both should return `200`. The first must be HTML containing an `/assets/` module script,
not a Vite source entry or a 404. `MISSION_WEB_DIR`, if set in your environment, overrides
which build is served; unset it before launching this check unless intentional.

On the Mac, with AWS CLI credentials, the Session Manager plugin, and permission to start
an SSM session on the instance:

```sh
aws ssm start-session --target <id> \
  --document-name AWS-StartPortForwardingSession \
  --parameters '{"portNumber":["17317"],"localPortNumber":["27317"]}'
```

Keep the session open. In another Mac terminal:

```sh
curl -i http://localhost:27317/api/health
open http://localhost:27317/
```

Repeat with `http://127.0.0.1:27317/`. Expect the dashboard and its Dispatch button, a
successful `/events` request with snapshot frames, and no uncaught Console errors. Open
Settings and confirm it loads. Unequal local and remote ports are intentional. For equal
ports, change `localPortNumber` to `17317` and open `http://localhost:17317/`. An SSH
alternative is `ssh -N -L 127.0.0.1:27317:127.0.0.1:17317 <user>@<host>`.
Stop the daemon and tunnel with Ctrl-C when finished. The temporary state home is not your
normal Mission Control state. Do not dispatch real agents just to verify page rendering.

### If it still fails

Open Chrome DevTools before reloading and retain the first Console error plus the failed
Network request's URL, status and Content-Type. Do not share session payloads, tokens or
unredacted logs. The HTML now reveals loading instructions if the dashboard has not replaced
them within two seconds, including when the entry script never runs;
a failed application import or uncaught React error replaces an empty root with recovery
instructions. Details stay in Console, not on the page.

These are ranked hypotheses, **not confirmed causes of the reported Mac failure**:

1. **A stale, missing, blocked or mismatched JavaScript asset.** Reload with DevTools cache
   disabled after a completed build. A requested `.js` receiving HTML can mean a missing
   asset fell through to the SPA index route. Ensure the daemon serves the same checkout's
   `dist/web`, including any `MISSION_WEB_DIR` override. Avoid rebuilding while testing.
2. **Forwarding the wrong surface or port.** The default daemon is `7317`; this isolated
   check explicitly uses `17317`. Vite development uses `5173` and proxies API/SSE to the
   daemon. Forwarding only the daemon does not serve Vite's source dashboard. If deliberately
   testing development, forward Vite's port, point its `MISSION_PORT` at the correct daemon,
   and check HMR's WebSocket URL separately. A failed HMR connection alone does not prove
   why initial rendering failed. The built dashboard needs no HMR or second forwarded port.
3. **An initialization/render exception or browser-specific interference.** Try an Incognito
   window without extensions, and preserve the first error. No Electron preload is required
   to paint the browser dashboard, although desktop-only actions remain unavailable.
4. **Using an EC2/custom hostname instead of local loopback.** API/SSE intentionally reject
   non-loopback Host headers. Plain HTTP custom names can also lack secure-context APIs.
   `localhost` and `127.0.0.1` are secure contexts in Chrome; a correctly addressed forward
   does not lose `crypto.randomUUID` merely because its remote endpoint is Linux.

The Linux Chromium regression covers a byte-preserving, different-port TCP tunnel on both
loopback names, snapshot delivery, and a browser POST carrying the forwarded Origin. It does
not reproduce a failure on that path. Actual AWS SSM transport, Mac Chrome and the failing
operator profile still require the human check above. Keep security restrictions intact until
an observed refusal identifies a specific problem.

## A Claude session stays grey, or its status looks stale

`instrumented: true` means the daemon has fresh hook evidence for that session. Install
the Claude integrations from a durable checkout with `npm run install-hooks`, then start
a new Claude Code session. Claude reads its hook configuration when a session starts, so
an already-running session will not begin reporting until it is restarted. In the new
session, run an action and confirm the card changes to **working**; the session endpoint
also exposes the `instrumented` field.

If `~/.claude/settings.json` runs the hook shim and `~/.mission-control/bin/harness-hook` is
missing or not executable on this machine, every hook exits without reporting and nothing
prints an error. The **Claude Code hooks** row in Settings -> Setup says so; re-run
`npm run install-hooks` to write the shim again.

Codex differs: its hooks are launch-scoped, so only a Mission Control-dispatched Codex
session receives them. See [precise session status](sessions.md#precise-status-claude-hooks) and
[the Codex hook behavior](sessions.md#precise-status-for-codex-hooks-that-ride-on-the-dispatch).

### A hook arrives but binds to no session

When a hook reaches the daemon and matches no session, `daemon.log` carries one
`[registry] hook <event> from <agent> session <id> matched no session (<reason>[, cwd <path>]); further hooks from it are counted, not logged`
line per retained agent session id, not per event. `ambiguous_cwd` means several sessions share the hook's directory and
the cwd fallback refused to guess; `no_match` means nothing matched at all. Both point at broken
session binding. A session hidden by discovery (`terminals.externalSessions` off) is counted
under `hidden_by_admission` and never logged, because that is by design. The record is capped at
256 agent session ids; the oldest leaves first, and an id that was evicted warns again on its next miss.

## Every Claude turn prints a hook error with `MODULE_NOT_FOUND`

```
UserPromptSubmit hook error
Error: Cannot find module '/Users/you/workspace/ai-harness/hooks/harness-hook.mjs'
code: 'MODULE_NOT_FOUND'
```

The desktop app's **Install Claude integrations** bakes an absolute path into
`~/.claude/settings.json`, and `npm run install-hooks` bakes one into the shim
`~/.mission-control/bin/harness-hook` that the settings file runs (older versions wrote it
into the settings file directly). The path does not follow a checkout that is
later renamed, moved, or deleted, so Claude Code goes on running it for every event, in
every session on the machine, and every one of them fails. Nothing in the stack names
Mission Control or the settings file, and the sessions report no state while it lasts.

Mission Control reports this itself rather than leaving you to read the stack. The
**Claude Code hooks** row in Settings -> Setup names the dead path and how many events run
it, the setup banner raises it as a required gap, and the Dispatch form repeats the note
before an agent goes out on the machine.

In the desktop app, the fix is the row's **Install** button, which rewrites the hooks to the
app's own satellite and re-checks the row. From a checkout, re-run the installer from one that
still exists:

```sh
cd <your durable clone> && npm run install-hooks
```

Run it from a durable clone rather than a pooled worktree. An install from a pool slot
bakes a path the pool will reclaim, which is this same outage with a shorter fuse, and the
installer refuses one outright for that reason. Either installer replaces the other's
entries rather than stacking a second bridge beside them.

## An MCP server I added is missing from a dispatched Claude session

A user-added MCP server with HTTP transport, usually one that needs a browser login, can be
absent from a Claude session that Mission Control dispatched. It does not show up at all,
not even as "needs authentication", and it can be missing from your own new sessions too.

Mission Control is not what removes it. A dispatch passes Mission Control's own MCP server and
filters none of yours, in both the terminal and the Agent SDK runtimes, and an SDK dispatch
loads your user, project and local settings. See [It already composes](upstart.md#it-already-composes).

The cause is in the `claude` binary, and this part comes from an earlier investigation
rather than from this repository's code. A server recorded in
`~/.claude/mcp-needs-auth-cache.json` can be skipped without a connection attempt; the
binary logs `Skipping connection (cached needs-auth)`. That file is shared by every Claude
session on the machine, so an entry written by one session can hide the server from all of
them. What writes an entry, and how long it lasts, is not known.

To check, open `~/.claude/mcp-needs-auth-cache.json` and look only at the server names and
their timestamps, to see whether your server is listed. Do not paste the file's contents into
a chat, ticket or pull request.

To fix it, run `/mcp` in a terminal and log in to the server again. A successful login should
clear its entry. If the server is still missing after a successful login, the entry may not
have cleared, so check the file again (names and timestamps only). Then dispatch again.

One related limit: a local-scoped server (the default for `claude mcp add`, stored under the
repository's path in `~/.claude.json`) is keyed by that path, so a dispatched session in a
worktree at a different path may not see it. A project-scoped server in the repository's
`.mcp.json` reaches a worktree only when that file is committed or otherwise present in the
checkout. A user-scope server has no such limit, so add it there if every worktree needs it.

## Playwright cannot find Chromium

If the end-to-end run reports `browserType.launch: Executable doesn't exist`, install
the browser once on this machine:

```sh
npx playwright install chromium
```

Then rebuild before rerunning the suite. The end-to-end tests drive `dist/`, not source:

```sh
npm run build
npm run test:e2e
```

See the [browser end-to-end test guide](../e2e/README.md).

## iTerm2 is installed but sessions are missing or actions are denied

First confirm iTerm2 is open. Mission Control intentionally does not address a closed iTerm2
during Setup or discovery because AppleScript application addressing would launch it. If the
app is open, inspect **System Settings → Privacy & Security → Automation**, expand Mission
Control or the terminal host that started a source daemon, and enable its **iTerm2** toggle.
Then retry the action or use **Settings → Setup → Re-check**.

If access was denied, the Automation entry is missing, or you need to revoke or reset access,
follow [iTerm2 Automation and permission recovery](sessions.md#iterm2-automation-and-permission-recovery).

## The end-to-end suite has no build to serve

Run `npm run build` before `npm run test:e2e`. The daemon used by the suite serves the
built dashboard from `dist/`; without that build it cannot serve the application the
browser tests exercise. The required command order is in the [browser end-to-end test guide](../e2e/README.md).

## A scout or ensemble dispatch is refused, or the daemon says the MCP bundle is behind

Run `npm run build` (or just `npm run build:mcp`).

Symptoms, all of which are the same cause:

- The daemon logs at startup:
  `[mission-control] Mission Control's MCP server at …/dist/mcp/server.mjs does not publish submit_scout_artifacts …`
- A scout or ensemble dispatch fails with `this claude session requires the Mission MCP tools
  …`, or assigning a scout is refused before its checkout is reset.
- `npm run smoke` fails with `MISSION_MCP_TOOLS declares … which the MCP bundle does not publish`.

Dispatched agents are handed the **built** `dist/mcp/server.mjs`, never `src/mcp/server.ts`.
That file is rebuilt only by `npm run build` and is gitignored, so a `git pull` that brings you
a new MCP tool never brings you a bundle that serves it - and `npm run dev` reloads the daemon
from source without touching the bundle. The refusal is deliberate: a scout that cannot call
`submit_scout_artifacts` can never mark its task **done**, so failing the launch is better than
an agent that finishes its work and has nowhere to put it. See [Adding or changing a tool means
rebuilding the bundle](sessions.md#review-channel-mcp).

## A legacy Treehouse task or check cannot clean up

New work never needs Treehouse. A cleanup error naming provider `treehouse` refers to a persisted
resource from an older Mission Control. Run `treehouse status --json` in the recorded repository
if the binary is available. Mission Control conditionally returns only a v2.1.1+ lease whose
persisted lease ID, path, and holder still match and whose checkout is clean and unoccupied.

A missing or older binary, null lease ID, changed identity, foreign lease, dirty checkout, or
uncertain occupancy keeps the row and worktree intact. Resolve unverifiable or foreign resources
with Treehouse itself after confirming their current owner. Do not convert them to Git worktrees or
delete their directories behind Treehouse's bookkeeping. See
[Legacy Treehouse compatibility](worktrees-and-checks.md#legacy-treehouse-compatibility).

Settings no longer lists these rows. An exact row still returns through its owning task or
check, and unverifiable, foreign, and unreadable rows have no Force button. Treehouse can be
removed only after `GET /api/worktrees` reports an empty `legacy.items` list (no durable
Mission Control lease remains) and you have separately reviewed every foreign lease.

## A Worktrees action says the preview is stale

Nothing was changed. A short-lived preview is bound to the exact owner, slot version, Git and
process observations, and fixed target set it displayed. Refresh the preview and review the new
facts. This commonly happens when a task finishes, a process exits, Git state moves, another
dashboard changes policy, or reconciliation repairs a slot between preview and Execute.

An unknown-process blocker is different: it cannot be acknowledged. Restore the host's process
inspection, stop the owning task or check through its normal control, and use **Reconcile**. Do not
delete the directory or Git registration by hand; uncertainty is why Mission Control kept it.

## A session says exited but its task or workflow has not settled yet

**Exited** is the temporary presentation state at the start of session eviction, not the
durable cleanup boundary. The Registry waits through its linger window and then publishes
`session_remove`; tasks, workflows, reviews, and drafts reconcile from that removal event.
For a dispatched task, the session's disappearance normally settles the task after that
eviction path, while preserving its worktree for an explicit cleanup or re-dispatch.

Wait for removal before treating the session as fully gone, then inspect the task row for
its recorded outcome and cleanup choice. See [session lifecycle](session-lifecycle.md#from-observation-to-removal)
and [when a task's agent goes away](dispatch-and-backlog.md#when-a-tasks-agent-goes-away).


## Resource protected by organization SAML enforcement

GitHub refused a call because the repository it named belongs to an organization that enforces
SAML SSO, and your gh token is not authorized for that organization. Mission Control reports
this as one sentence instead of gh's raw GraphQL line: the repository it tried, the
organization that refused, gh's "Authorize" link, and what to change. Following the link
authorizes the token for that organization, which is your choice and happens outside Mission
Control. The rest of this entry is for when you did not mean to reach that organization at all.

**Which repository was tried.** Mission Control never lets `gh` choose a repository. Left to
choose, `gh` prefers a remote called `upstream`, which in a fork checkout is the parent. Every
call names one, resolved from the checkout: its gh default pin (`remote.<name>.gh-resolved`,
which `gh repo set-default` writes) when the pin names a GitHub remote, otherwise `origin`. See
[which repository a source names](dispatch-and-backlog.md#which-repository-a-source-names).

**The pin.** In a checkout with more than one GitHub remote and no pin, Mission Control pins
gh's default to `origin` itself, so bare `gh` calls from agents and your terminal stop
reaching the parent too. It never overwrites a pin you set. A pin on another remote therefore
wins, and the message says so, for example "GitHub refused `owner/name` (this checkout's gh
default pin, not origin)". Run `git config --get-regexp 'gh-resolved$'` in the checkout to see
the pin. See [Mission Control pins gh's default repository to
origin](dispatch-and-backlog.md#mission-control-pins-ghs-default-repository-to-origin).

**What to change, by surface:**

- **A GitHub issues task source**: its sweep, **Check it works**, **Create GitHub issue**,
  write-back and linked-issue reads. "To use your fork instead, set Repository on this source
  or pin `gh repo set-default`." A filled-in **Repository** is used as written. A blank one
  follows the pin, so `gh repo set-default <your fork>` in the checkout moves it. A write-back
  or linked-issue read whose issue names its own repository, by its `owner/repo#123` id or its
  URL, goes to that repository whatever Repository or the pin say, so its message offers only
  the authorize link.
- **Product reports** from the Feedback form: "Forks: set `MISSION_PRODUCT_ISSUES_REPO`." See
  [Configuration](configuration.md).
- **The updater** and `scripts/install-app.mjs`: updates always come from
  `teamupstart/mission-control`, so the only remedy is authorizing the token.
- **The GitHub Inspector**: the pull request's URL names its repository, so no remedy is
  offered beyond authorizing.

## A desktop binary update is unavailable or fails verification

Use **Check again** to refresh the stable release or exact-main-SHA alpha offer. A release without
a complete manifest, ZIP and DMG is not ready. An alpha may still be publishing or may have expired;
the updater never substitutes an older alpha or compiles source. An intact local prepared binary
can still be installed in the current session. Native GitHub CLI authentication is required, but
host Node, npm and a source clone are not.

The download bar measures bytes. Archive and signature checks show their stage without a guessed
percentage. Cancellation waits for the worker and owned subprocesses to stop before retry appears.
Wrong signer, digest, architecture, OS requirement or helper protocol leaves the installed app and
receipt unchanged. Free enough space for the archive, expanded app and measured runtime/recovery
copies, then retry. See the bounded, redacted `update.log` for diagnostics.

If the app cannot update itself, use the [signed binary installer](desktop-and-packaging.md#binary-installation-and-manual-recovery)
to replace the existing destination without host Node. Preserve the state home, receipt and
recovery directories. A failure after receipt commitment needs forward recovery; do not manually
launch an older app against potentially migrated state. Signed publication and real packaged
qualification remain required before this route can be declared release-ready.

### `update.log` says `invalid requirement specification`

The banner reads **Binary verification failed**, and `update.log` shows `codesign ... -R anchor
apple generic ...` failing with `No such file or directory` and `invalid requirement
specification`. The installed app was built from `main` after #1216 and before #1225. Its
updater passes the publisher requirement without the leading `=`, so `codesign` reads it as a
file path and never checks the signature. The downloaded build is not at fault. **Retry** cannot
succeed, because the updater that fails is part of the installed app.

Quit Mission Control and run the installer command from the [README](../README.md#installation)
once, with `--channel alpha` if you follow `main`. It replaces the app in the same folder and
keeps the state home. Later in-app updates use the corrected check. Installs from before #1216
update from source and are unaffected.

## Mission Control quits right after an update, or an update keeps rolling back

An in-place update that fails before the new build opens rolls itself back. While the update
helper is still running, opening the app brings up its progress dialog. Once the helper has
exited, opening the app starts recovery: it shows **Mission Control is restoring the previous
version after an interrupted update. It will reopen on its own.** and quits so the bundle can be
restored. Wait for it to reopen. `update-outcome.json` and the dialog then say why the update did
not commit.

- **The message says there is not enough free disk space.** Mission Control backs up its database
  before upgrading it, which takes twice the database's size plus a margin while the backup is made. The
  margin is 10% of the database's size or 64 MiB, whichever is larger. The message gives the space
  needed and available. Free up that much, then install the update again. The previous version and
  your data are unchanged. If the startup screen says this instead, free the space and leave the
  app open: it continues on its own. After rolling back, the restarted daemon also raises a
  **Database backup** alert under **System alerts** in the Attention Inbox (while
  `system-notifications` is on) with **Fix with agent**, **Open backup settings**, **Retry**, and
  **Acknowledge**; scheduled backup failures raise the same kind of alert automatically.
- **The outcome says Mission Control could not reopen it automatically.** The previous version
  was restored and verified; only the reopen failed. Open Mission Control from Finder or the Dock.
- **The update error says LaunchServices still lists an old instance that is still running (pid
  N).** That pid is a running copy of the app. Quit it, then retry the update. A row whose process
  has already exited blocks no launch: not an in-place update, the installer, or a recovery.
- **Recovery says the arguments of a Mission Control process could not be read.** Recovery could
  not prove that the update's new build never started, so it signalled nothing and changed
  nothing. Quit that process (`ps -p N`), then open Mission Control again to rerun recovery.

Opening the app again is always the next step after an interrupted in-place update. There is no
separate system app to reopen. Do not delete `install-migration.json`, `install-receipt.json` or
the `install-attempts` recovery copy. Recovery needs them.

An in-place update runs the update helper of the build you are leaving, so a build from before
this recovery behavior can still fail its update the old way. The new build's recovery then
restores the previous version on the next open. If in-place updates keep rolling back, quit
Mission Control and run the installer command from the [README](../README.md#installation) once,
with `--channel alpha` if you follow `main`. It runs the downloaded build's own installer, keeps
the state home, and later updates use the new checks. The installer steps past the leftover
LaunchServices row of the app you quit, so it does not wait on processes your agent sessions left
running.

## The Dock offers "Stop running in background" for an app I quit

`lsappinfo list` shows the app's row ending `(exited-with-subordinates)`. macOS keeps a quit app's row for as long as any process the app started is alive, even
after its parent exited and launchd adopted it. Mission Control's agent sessions start such
processes: dev servers (`next dev`, `storybook`), `jest` runs, a `git push` held in a pre-push hook,
headless browsers. They also keep holding their ports, such as 3126 or 6026.

A current build stops them when it quits. After the daemon has stopped its embedded sessions it
signals each process that the kernel puts in the app's coalition, that is no longer attached to the
app, that works inside a checkout one of those sessions ran in, and that is not a terminal
multiplexer or the update helper. Agents in tmux, Herdr, WezTerm or cmux panes are left running. The daemon log says
`[sdk] stopped N processes that session agents left running`. See
[Updates from the installed app](desktop-and-packaging.md#updates-from-the-installed-app) for the
exact rules.

What a quit left running before this, or after a crash, is not swept. You can leave it: those processes
block no update, the installer or a recovery, which step past the row.

The Dock's **Stop running in background** stops EVERYTHING that app started and still runs, which is
more than the sweep stops. That can include what Mission Control means to outlive Quit: an update helper
that is still installing a build, and a tmux or Herdr server together with the agents in its panes.
Use it only when none of those is running. It is not a way to stop just the agent leftovers.

If you want to look first, the commands below only find CANDIDATES. `ps` has no coalition column, and
`lsappinfo`'s `coalition:` line lists at most 80 members, so neither says who started a process. An
orphan whose directory is a worktree can just as well be a dev server you started in a terminal, which
has the same shape and belongs to another coalition:

```sh
lsappinfo list | grep -A8 'exited-with-subordinates'   # confirms a dead app's row is being held
ps -axo pid,ppid,etime,command | awk '$2 == 1' | grep -E 'next|storybook|jest|chrome-headless'
lsof -a -d cwd -p 3230,3291   # the candidates' working directories
```

Those are clues, not proof. A server another tool started in the same checkout during the same hours can
match all of them. Neither is a session's transcript or work log proof: it shows that the session ran a
command, not that the process running now is that one, because a terminal or another tool can run the same
command in the same checkout after the session's own copy has exited. What links a live process to a session
is a record of that exact process: a pid the session printed or recorded when it started the process, together
with a start time (`ps -o lstart= -p <pid>`) that matches the moment the session started it. Mission Control
does not keep those pids for what an agent's tools start. If you cannot establish that link, leave the process
running. Never stop processes by pattern.

## Mission Control is not open anymore, or an update relaunch fails

A Dock error saying **The application "Mission Control" is not open anymore**, especially with
an unresponsive update notice still visible, can mean that the window belongs to a process
macOS did not launch or register normally. The update notice is not the launch failure.

Start with `daemon.log` and `update.log` in your configured `MISSION_HOME` (normally
`~/.mission-control`). Main-process entries identify renderer hangs/exits and each update dialog's
send, delivery and answer by ID. `update-outcome.json` distinguishes an installed bundle from a
verified relaunch; a new successful outcome carries `launchVerified: true`. A failed outcome is
kept until acknowledged. A verified success also remains on disk until answered, so a renderer
that hangs after receiving the notice cannot hide that outcome on the next launch.

Inspect the current macOS registration and launch jobs:

```sh
lsappinfo list
launchctl list
launchctl print "gui/$(id -u)/com.mission-control.recovery-20260918"
ps -axww -o pid,ppid,stat,comm
```

Use the actual job label reported by the update error. In `lsappinfo list`, look for
`bundleID="com.mission-control.app"`, your exact bundle path, the matching PID and
`type="Foreground"`. A row whose PID no longer appears in `ps` is stale and harmless: macOS can
keep a quit app's row for a while after the app exits, and every launch (updates, the installer and
recoveries) ignores it. See [The Dock offers "Stop running in background"](#the-dock-offers-stop-running-in-background-for-an-app-i-quit)
for why it lingers. A process with state `T` is stopped. A running process whose executable
is the app's `Contents/MacOS/Mission Control` but has no matching Foreground registration is an
unmanaged start. Electron helper processes normally have no separate Foreground entry.

A launchd job whose program or shell arguments execute that binary can respawn it every time it
exits and race the updater. Inspect the job before removing it. For the historical recovery label:

```sh
launchctl bootout "gui/$(id -u)/com.mission-control.recovery-20260918"
```

The failure message supplies the exact command for the job actually found, including shell quoting.
Mission Control does not run it for you. Review and remove or disable any persistent LaunchAgent
configuration through its owner if it would reinstall the job at login. A normal runningboard-owned
application job is not itself evidence of a stray respawner. Do not reuse old `kill` commands from
recovery logs: both PIDs and process-group numbers can belong to unrelated processes later.

After resolving the respawner, quit the unmanaged instance and launch the installed `.app` from
Finder or the Dock. Do not directly execute `Contents/MacOS/Mission Control`. Retry the update only
when the ordinary launch is responsive and registered. An update refuses to replace a bundle while
any executable beneath it remains alive. If a separately managed daemon uses that bundle's helpers,
stop it through its normal owner as well.

If `open` still leaves a stopped app, or other applications also cannot open, LaunchServices may be
wedged system-wide. Restart macOS, then verify a normal launch before retrying. Do not keep starting
more copies or delete state, receipts or the database to clear the update modal. A relaunch failure
retains the prior bundle and receipt under `failed-update/` when possible; if automatic rollback was
blocked by an unrelated live process, the failure explains that recovery is still pending.

See [update relaunch safeguards](desktop-and-packaging.md#update-relaunch-safeguards) for the
verification, retry and rollback boundaries.

## A repository-enabled Persona is blocked

Open the run and inspect the failed reviewer and Repository queries. A snapshot failure during
capture means a stable submitted state could not be sealed. Resubmit after the checkout is
stable. A workload failure after capture uses the original artifact on retry. Check the
provider executable, its supported build, and the preview setting before choosing **Retry
the failed call**. A denied path or a history boundary can be an ordinary query outcome.
If the error is `artifact_unavailable`, choose **Cancel run**, then submit the checkout
again to capture a new artifact. Confirm the checkout contains the work you want reviewed.
[Provider isolation and the executable gate](repository-review-workloads.md#provider-isolation-and-the-executable-gate)

## SDK sessions, checks or Git subprocesses run slowly on macOS

Mission Control launches managed SDK agents and workflow check supervisors with
`/usr/sbin/taskpolicy -c utility`. Their commands inherit that priority. This lets them yield CPU
to interactive work while reducing startup delays on a busy Mac. Repository Persona workers and
background Git readers still use `taskpolicy -b`. The policies apply at launch. Relaunch existing sessions
or run a new check to pick up the change.

On macOS a nonzero exit, signal or timeout includes the launch policy (utility or direct),
the supervisor's `ps` priority at launch when available, and the system's 1, 5 and 15 minute
load averages at failure. Look in the failed command summary or the attempt error in Runs.
A command can change its priority after launch. High load can help explain a timeout but
does not establish its cause. The command's own output is unchanged.

If a check reports **the check supervisor did not start within 30000ms**, its command never
started. The supervisor has 30 seconds of awake time to report ready. If the run blocks, let
other builds finish and retry the failed step. This timeout does not indicate a missing tool
or a CodeRabbit sign-in problem.

Builds and tests at utility priority can run on the performance cores. The Mac voice listener
runs live previews and final recognition at user-interactive priority, above that work.
If dictation still feels slow while sessions are busy, look in `daemon.log` for
`event=phrase-decoded` lines (see [Voice](voice.md)). Large `decodeMs` values mean the recognition call itself was slow.
Small ones rule out only that call: a released hold can also wait behind an earlier hold and for
vocabulary priming before it decodes, and for the POST and the daemon afterwards.

To compare performance without either policy, restart Mission Control with
`MISSION_DISABLE_BACKGROUND_QOS=1` (see [Configuration](configuration.md)).
If macOS lacks or denies a particular mode, Mission Control launches those processes
directly. Linux and Windows always skip both policies.
