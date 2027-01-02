# How it works

Three layers, most-to-least automatic:

| Layer | Setup | Gives you |
|-------|-------|-----------|
| **Passive discovery** | none | inventory + names + branch + uptime, live - plus any [option menu](#answer-a-sessions-menu-from-the-dashboard) a session is parked on - for the terminal sessions [discovery admits](#sessions-started-outside-mission-control) by default, and for every session once outside sessions are shown |
| **Claude hooks** | `npm run install-hooks` | precise state (working / idle / needs-input) + activity |
| **MCP review channel** | `claude mcp add …` (see below) | agents push diffs / plans / questions for you to decide |

One long-lived **daemon** (`src/server`) serves the React SPA (`src/web`) plus a
JSON API and an SSE stream on `127.0.0.1:7317`. A ~1.5s poller sweeps `ps` plus
every terminal backend it knows about (today `tmux list-panes`, `cmux tree`,
`wezterm cli list`, and Ghostty through AppleScript) and reconciles an in-memory registry
that broadcasts changes over SSE. Reviews and dispatched tasks are persisted in SQLite
(`node:sqlite`).

That same sweep re-reads the mutable Git facts in each session's checkout, including its
branch. Sessions the daemon runs itself (Agent SDK
`runtime`) are never carded by that sweep: it skips every agent process inside the daemon's
own subtree, because those are the daemon's own subprocesses rather than somebody's session.
Without that rule an embedded session's CLI subprocess - which inherits the terminal the
daemon itself was started from, since the Agent SDK owns the spawn - would appear a second
time as a terminal session detail, named after the daemon's tab and claiming its session's branch and
PR. Their Git facts are instead read directly from their working directory at launch or
restoration and refreshed on the same cadence.
This keeps the **PR chip** honest without a terminal session sharing the checkout. A pooled worktree is often leased with no branch at
all, and the PR poller finds a session's pull request by asking
`gh pr list --repo <owner/name> --head <branch>`. The repository comes from the shared checkout
resolver (`checkoutGitHubRepository`): a gh default pin (`remote.<name>.gh-resolved`, which
`gh repo set-default` writes) when one names a GitHub remote, otherwise `origin` when it is on
GitHub. A remote is on GitHub when its URL is, either after git's `insteadOf` rewriting (so an
alias such as `gh:me/fork` counts) or as configured. A checkout with neither reads as a failed lookup that leaves the chip as it was, so `gh`
never chooses for itself and falls back to a fork's parent. Capturing either fact only once would leave live changes invisible.

### Sessions started outside Mission Control

By default the sweep admits the terminal sessions Mission Control started (dispatched tasks, the
agent button and terminal chooser, managed resume, and **Continue in terminal**), plus the
fallbacks described below, which include pipeline workers.
Agent SDK sessions never pass through the sweep: the daemon registers them itself when it starts
them, so they are shown whichever way the setting below is set. The sweep recognizes its own
terminal launches by the private wrapper each one runs beneath, read from the same process table
(`isMissionLaunchProcess` in `src/server/terminal/launch-process.ts`), so they stay on the
dashboard across a daemon restart. Fallbacks also admit a terminal session: being a running
task's session or holding a dispatch Foreman invite, working inside an observed
[pipeline run's](pipelines.md) worktree, since an external engine starts those workers, and
being owed a close by a finished task, so its teardown is never dropped while it still runs.

Any other `claude`, `codex`, or `pi` process is skipped before its pane is captured, its Git
facts are read, or its Codex rollout is looked up with `lsof`. One batched `lsof` still reads
every agent's working directory, because the pipeline rule needs it. A skipped session is
simply absent from the sweep, so a card it already had leaves through the ordinary exit and
eviction lifecycle, and a hook from it finds no card, as any unmatched hook does. It still counts
toward the hook's unique-directory fallback, so its hook is never bound to the one visible card
that shares its working directory.

**Settings > Setup > Terminals > Show sessions started outside Mission Control** turns the old
behavior back on, and the next sweep cards them again. It is off for every install, including
upgrades, and it carries a warning: on some setups those cards show the wrong state, name, or
pane, and sending to them can fail. It is stored in the `terminals` settings-backup domain. An
agent started from a shell inside a Mission-launched session, such as one opened by the
**Terminal** button, runs beneath that wrapper and counts as Mission-launched.

The chip is that one pull request: the one on the branch of the checkout the session is
standing in. A session running a
[multi-repo task](dispatch-and-backlog.md#attaching-more-than-one-repository) owns one in each
repository it changed, and the poller asks `gh` inside every attached worktree as well - still
one call per checkout. Those do not crowd the chip, which keeps naming the session's own
checkout; they appear as the session detail's per-repository lines, and it is those the completion
quorum and Foreman's [PR follow-through](work-queues.md#keeping-a-pr-on-track) read.

PR links are green while open, purple when merged, and red when closed without merging.
Closed links remain visible until the session moves to a branch with no matching PR.

A red triangle beside the chip (a `⚠` on the rail and the board tile) means a CI check on the
pull request's head commit is failing. It follows the latest run of each check, the way GitHub's
checks list and `gh pr checks` do. When a check runs again on the same commit - the title check
after the title is edited, a run cancelled and started over - the earlier run stops counting once
the later one has started, so a failure a later run re-checked does not hold the alert. The same
check means a GitHub Actions run of the same workflow file, triggering event and check name: the
`push` and `pull_request` runs of one job are two checks, whatever their timing, and a failure in
either still counts. So do two runs of one check that overlapped. Only GitHub Actions reports all
of that, so a failed check from any other app, or a failed commit status, stays failing until the
next push, as GitHub's own rollup reads it. `gh pr list` does not report the app or the event, so
before a failure is cleared the poller reads that commit's checks once more through GitHub's
GraphQL API, and keeps the failure unless that answer is complete and confirms the later run was
the same check.

### The title bar stays compact at half-screen

The **fleet pulse** is one readout, not a row of pills: the connection state leads it
(`live`, or `reconnecting`, which dims the figures beside it because they are then stale),
followed by the session counts and the **to answer** count, which is clickable and opens the
[attention inbox](attention-and-alerts.md#attention-inbox-one-place-to-drain-what-needs-you). It sits beside `need
you` and means something narrower: `need you` counts SESSIONS in an attention state, while `to
answer` counts the things you can actually settle - and it is the figure that has to match what
the click opens.

Select the leading connection segment to open the
[Keep awake](#keep-awake-prevent-idle-system-sleep) dropdown. The segment reports both the live
connection and the Keep awake state.

When the desktop window narrows, the bar progressively collapses secondary labels instead
of adding ragged rows. The filter becomes its **⌕** glyph; click it or press <kbd>/</kbd> to
reopen it, and it stays open while a filter is active. **Dispatch keeps its label at every
supported desktop width.** Collapsed controls keep their tooltips and accessible names.

The result stays on one row down to roughly half of a desktop screen. Narrower windows may
fall back to wrapping; phone layouts are not a supported target.

### Keep awake (prevent idle system sleep)

The pulse's leading **live** segment opens a compact **Keep awake** dropdown anchored to
the indicator. Its one switch keeps this Mac from going to sleep just because you stepped
away - so long-running agents, Recurring Missions catch-up, and the Foreman keep working
while the screen is dark.

What it does, exactly: the daemon owns an in-process IOKit
`PreventUserIdleSystemSleep` assertion, which prevents **user-idle system sleep** and
nothing else. The display still dims and locks on your normal schedule. Lid close,
choosing Sleep yourself, shutdown, power loss, and the thermal and low-battery safeguards
all still win - this is an idle-sleep inhibitor, not a wake scheduler, and it never keeps
the display awake or simulates activity. It does use more battery than letting the machine
sleep, and the dropdown says so.

While Keep awake is off, the indicator reads **`live · awake off`** with the green connection
dot. While it is on, it reads **`live · awake`** with a purple dot. The off words are the first
thing a narrowing title bar drops, so they never cost another control its label. When the title
bar collapses the label, hover over the indicator to read the state. The segment reads **`live`** while the
daemon reports a transition, the status is unknown, or the host has no Keep awake provider.

A native load failure makes the control unavailable for that daemon run. If assertion creation
or release fails, the indicator reads **`live · awake failed`** and the dropdown carries the
bounded error. Another explicit switch action retries, reconciling an exact retained handle
before reacquiring when a release failed.

The switch **stays where you leave it**. Mission Control saves your choice (the operational
`keepAwake` value in `app_config`) and applies it every time the daemon starts, so a restart
or an upgrade puts the Mac back in the state you chose: on stays on, off stays off. What
survives is the choice, never the assertion. The assertion belongs to the daemon process:
an orderly shutdown releases it, a crash releases it because IOKit assertions are owned by
the process, and the next daemon takes a fresh one once it is serving. Shutting down is not
switching the mode off, so it never changes the saved choice. The choice is saved when the
OS has confirmed the assertion (switching on) or when you switch it off, so an acquisition
the OS refused is not saved and cannot fail again on every boot.

The switch never shows a choice a restart would undo. If the daemon cannot write the choice
(a locked or full database), the request is refused with the reason in the dropdown and
nothing is left half-applied: a switch-on releases the assertion it just took and stays off,
and a switch-off leaves the assertion held and the switch on. Try the switch again once the
fault clears.

If the saved choice is on and the daemon cannot take the assertion at boot, the indicator
reads **`live · awake failed`** and the saved choice stays, so a later boot tries again; the
switch retries it right away. There is no automatic retry. The choice is deliberately outside
[settings backups](skills-and-settings.md): restoring a snapshot from another installation
never turns this Mac's keep-awake on or off. The first daemon after upgrading to the build
that added this has nothing saved yet, so switch it on once. Keep awake is also independent
of [Away mode](attention-and-alerts.md#away-mode) - alert delivery and host power are
different decisions, and neither implies the other.

Because the **daemon** owns the assertion (not the Electron shell), the switch behaves
identically in every launch mode: browser dashboard, desktop app, adopted daemon, or a
LaunchAgent. Unsupported platforms show **unavailable on this system** instead of drawing
an on state, and while the dashboard is `reconnecting` the switch is disabled - a stale
`on` must never read as a current claim about the OS. Every open window converges on the
same observed state over the live channel. The manual verification runbook, including the
`pmset -g assertions` receipts, is [docs/runbooks/keep-awake.md](runbooks/keep-awake.md).

### Which terminal you use is declared, not assumed

Discovery names no terminal. It asks each registered backend what panes it can see and
joins them to agent processes by controlling tty, so a session is named by the
**innermost** backend holding its pane: a multiplexer session name (tmux, cmux) if there
is one, else a terminal tab title (WezTerm, Ghostty, iTerm2), else `<agent> <pid>`. A session can
hold a handle from each - a tmux pane lives *inside* a WezTerm pane - and both are kept,
because writes go to the innermost while raising a window is the outer one's job.

**Supported today**: tmux and [cmux](https://cmux.com) on the multiplexer axis, and WezTerm,
Ghostty, and iTerm2 on the emulator axis. cmux needs two things beyond installation, and
**Settings -> Setup** now checks for both and offers to repair each: its app has to be running,
because the control socket exists only while it is, and `automation.socketControlMode` in
`~/.config/cmux/cmux.json` has to be `allowAll`. cmux ships `cmuxOnly`, which admits only
processes it started itself, and the daemon is not one. cmux applies a change to that file
without a restart. Without both your cmux sessions still appear, named `<agent> <pid>` like any
other unrecognised terminal. See [Setup](setup.md).

The two axes are separate for that reason. A **multiplexer** has named sessions that
outlive any window and a copy-mode that can swallow keystrokes; a **terminal emulator**
raises windows and has no persistence. Neither is a subset of the other, and a backend
declares what it genuinely cannot do rather than stubbing it.

A session therefore carries a **list** of the panes it is reachable through, one per
backend, rather than a field per vendor - so a backend the dashboard has never heard of
is drawn, typed into and torn down like any other. Pane mechanics such as Focus ask one
predicate over that list instead of naming particular terminals. Delivery features such as
the Send box, mode picker, work queue and Foreman ask the runtime-aware predicate described
below; for today's terminal sessions the two answers are identical.

The same declaration decides how a session is **typed into and read**. A reply, a queued
prompt, a menu keystroke, a <kbd>⇧</kbd><kbd>Tab</kbd> and a pane read are all handed to
the backend holding the innermost pane, which renders them in its own convention - tmux takes
key names, while WezTerm and iTerm2 render exact terminal byte sequences - so nothing above
that layer knows which terminal it is talking to. Everything you send through tmux, WezTerm,
or iTerm2 arrives as written, including a message that begins with a dash. tmux and WezTerm
pipe payload text on stdin. iTerm2 passes its AppleScript program and payload on
`osascript`'s stdin, then delivers the resulting text through iTerm2's session-writing
mechanism. Prompts carrying a whole plan or phase document are therefore not constrained by
a command-line size limit on any of those three backends. The cmux and Ghostty adapters
still carry text in command-line arguments and can refuse a payload that reaches the
operating system's argument limit;
that refusal is reported without claiming that any text reached the pane. A backend that
cannot be typed into at all refuses and names itself, rather than reporting that the
session has no terminal.

The same declaration decides a session's **lifecycle** - Focus, Rename, Kill, and where a
dispatched agent is launched in the first place. Focus is the clearest case, because it is
genuinely two steps on two axes: the multiplexer selects the pane, which decides what the
session *shows* and raises nothing, and then an emulator puts a window in front of you -
the tab already running a client for that session, else its own tab, else a fresh one
opened on the multiplexer's own attach command. A machine with a multiplexer and no
scriptable terminal still lands the first half and says plainly that it could not do the
second.

Rename and Kill split the same way *on the terminal runtime*. Renaming a multiplexer-hosted
session moves the session name *and* retitles every tab attached to it; renaming an
emulator-hosted one sets a tab title. An Agent SDK session sits outside this split entirely -
it has no home to move, so its name is a durable field of its own and no backend is consulted,
which is also why the characters tmux reserves are ordinary text in its title. Kill signals the selected agent. For tmux, it also closes the session when that agent's
pane is still the only pane in its only window. Other panes and windows are preserved,
including a convenience shell in a Mission Control-created session. The check runs inside
tmux immediately before closing, against a captured session ID and server identity. Renaming
a session, reusing its name, or restarting the server cannot redirect this close. If the
backend cannot verify the sole-pane condition, Kill only signals the agent. If a Mission
Control task was running in that session, killing it also settles the task - see
[when a task's agent goes away](dispatch-and-backlog.md#when-a-tasks-agent-goes-away).

Explicit task cleanup is a separate operation: it can close the task's recorded terminal
home, including its convenience shell. New tmux launches record the server and session
identity before discovery. Cleanup never resolves a saved name to a replacement session.
If closing fails, cleanup releases the checkout only after verifying that the recorded
resource is absent. A live resource or an unknown result keeps the checkout.
If an older task has only a name and that terminal is still open, close it manually before
retrying cleanup; Mission Control preserves its checkout when it cannot safely close the home.

**Dispatch follows whichever backend you actually have.** With a multiplexer installed you
get what you always got: a detached session with a shell pane split beside the agent. With
none, the agent is launched into a terminal tab rooted at the same worktree, so a machine
without tmux can still dispatch instead of failing with a bare `ENOENT`. What a name may
be follows the backend too - the characters tmux cannot hold in a target spec are tmux's
rule, applied when a name is cut from a task title and when you type one into Rename, from
one declaration rather than two half-copies.

You pay nothing for backends you do not use: a terminal whose binary is not installed is
skipped from the filesystem, without a process being spawned for it on any tick.

Each backend also declares which inherited environment variables to drop before its CLI
runs. WezTerm drops `WEZTERM_UNIX_SOCKET`: a daemon started from a WezTerm pane inherits a
socket pinned to that GUI, and when the GUI restarts the socket goes stale and every tab
would otherwise fall back to a `claude <pid>` name that Focus cannot raise. cmux drops
`CMUX_WORKSPACE_ID` / `CMUX_SURFACE_ID` / `CMUX_TAB_ID`, which are not a socket pin but a
default *target*: a daemon started inside a cmux terminal would aim anything untargeted at
that one workspace. tmux declares nothing to drop - its `TMUX` names a server that is alive
by definition, and it is the same server the app types into.

A backend can also declare that it cannot be trusted about something, which is not the same
as lacking it. cmux 0.64.20 mis-reports the controlling tty of a workspace holding more than
one terminal split - it hands the newer split's tty to the older surface - and the tty is
the only thing joining a process to a pane. Rather than pass that on and bind a session detail to a
pane its agent is not in, the adapter reports no tty for those workspaces: the session still
appears, named `<agent> <pid>`. For the same reason a session **dispatched** into cmux gets
no companion shell pane, since opening one is what would trigger it.

**Ghostty**, on macOS, is one of those backends. It has no CLI worth the name -
`ghostty +new-window` answers "not supported on this platform" - so it is driven through
its AppleScript dictionary, which lists windows, tabs and surfaces. The first time the
daemon asks it anything, macOS raises an Automation prompt ("Mission Control wants to
control Ghostty"); allow it once. **Deny it and enumeration returns nothing, silently.**
Your terminal keeps working and its sessions fall back to `claude <pid>` names, so a
Ghostty tab that never gets named is the symptom to take to *System Settings → Privacy &
Security → Automation*. Nothing is asked of Ghostty at all while it is not running -
asking would launch it, and a terminal window opening on your desktop every 1.5 seconds is
not a poll.

Ghostty puts no tty on a surface, and the tty is the join everything else is built on, so a
Ghostty tab is matched to a session through the ttys its own GUI process hosts - and only
where exactly one match is possible. Two Ghostty tabs open on the same directory with an
agent in each are ambiguous, and **neither is named** rather than one being guessed: a
wrong match would raise someone else's tab and type your next prompt into it.

A matched Ghostty session is discovered, named, **typed into** and **focused** - replies,
queued prompts, the send chord and Focus all reach the surface. Two things it cannot do, and
both are Ghostty's own limits rather than missing plumbing. **Rename** is not offered on a
Ghostty-only session because its titles are read-only on every window, tab and surface.
A dispatched card retains the task's launch name, including a later generated task title,
while the actual tab carries whatever the shell reports. Dispatched WezTerm and iTerm2
cards also retain their launch names across terminal-title changes and daemon restarts;
startup checks the recorded emulator pane identity instead of looking for the launch name
among tab titles. Successful dashboard renames update that retained name. Sessions Mission Control merely
discovers continue to follow the terminal title. A multiplexer inside Ghostty keeps its
own Rename capability. Ghostty's **screen cannot be read**, so
anything built on reading a pane back is unavailable on a Ghostty session rather than quietly
wrong: the permission-mode chip, dialog detection, and the read-back that confirms a pasted
prompt was actually submitted. Run the agent under tmux, inside a Ghostty window or anywhere
else, if you want those too.

#### iTerm2 Automation and permission recovery

iTerm2 is controlled through its built-in AppleScript dictionary. Mission Control uses the
session's global unique ID for discovery, input, capture, focus, and rename, so moving or
closing another tab cannot redirect an action by changing an index. The tab title supplies
the session name, the TTY supplies strong process and tmux correlation, and the shell
integration `path` variable supplies a best-effort working directory. A missing `path` keeps
the session available with an unknown directory.

Setup and passive discovery only check the app bundle and the existing process table. They
do not send an Apple Event while iTerm2 is closed, because addressing the application would
launch it. Choosing iTerm2 as a launch target is explicit and may start the app, open a new
window in the selected worktree, and run the requested argv.

The first action against a running iTerm2 may show a macOS prompt saying that Mission Control,
your terminal, or another host wants to control iTerm2. Choose **OK** to allow it. If you deny
the prompt, or later turn access off, only iTerm2 discovery and actions fail. WezTerm,
Ghostty, tmux, and SDK sessions continue working. A denied action reports the Automation
setting to repair; passive enumeration simply contributes no iTerm2 panes.

To recover or revoke access:

1. Open **System Settings → Privacy & Security → Automation**.
2. Expand the host named by the original prompt. For the packaged application this is
   **Mission Control**. For a source run it is usually the terminal application that started
   the daemon.
3. Turn **iTerm2** on to retry, or off to revoke access. Quit and reopen the host if macOS does
   not apply the toggle to its existing processes.
4. If the host or iTerm2 entry is missing and you need macOS to ask again, quit Mission Control
   and run `tccutil reset AppleEvents com.mission-control.app`, then reopen it and retry an
   explicit iTerm2 action. This resets all Apple Events decisions for the packaged Mission
   Control app. For a source run, use the bundle ID of the terminal host instead, such as
   `com.apple.Terminal`, understanding that this resets that host's Apple Events decisions.

No permission reset is needed after installing iTerm2 or changing `ITERM_BIN`. Availability
is not cached, so **Re-check** and the next discovery sweep see the new path.

### Session runtimes (terminal, or the Agent SDK)

Everything above answers "which terminal holds this session". A separate question is how
Mission Control *talks* to it at all. That is a session's **runtime**, and there are two.

- **Terminal** - what every session you start yourself always is, and the default for Pi.
  It remains an explicit choice for dispatched Claude, Codex and Pi sessions. Delivery is a
  bracketed paste and an Enter. Mission Control reads
  [permission menus](#answer-a-sessions-menu-from-the-dashboard) from the screen. cmux is
  the one backend where the paste carries its own Enter - its typing method writes a leading
  ESC in a terminal write of its own, so hand-written paste markers arrive as an Escape
  keypress followed by the literal text `[200~`, and its real paste verb appends a carriage
  return that cannot be suppressed. Mission Control uses that verb and skips the Enter it
  would otherwise send, rather than spending a second keystroke on whatever the agent's turn
  has already put on screen.
- **Agent SDK** - the daemon runs the agent itself: Claude Code through
  `@anthropic-ai/claude-agent-sdk`, Codex through `codex app-server` (JSON-RPC over stdio),
  Pi through `@earendil-works/pi-coding-agent`'s own session runtime, and, behind the
  default-on `gemini-integration` flag, Gemini through Google's Antigravity CLI as
  `agy acp --disable-telemetry` (the Agent Client Protocol over stdio). There is no pane.
  Claude, Codex and Gemini send the question and exact choices for each
  [permission prompt or approval](#answer-a-sessions-menu-from-the-dashboard) as structured data.

  The Claude Agent SDK runs the operator's own Claude Code (`MISSION_CLAUDE_BIN`, or `claude`
  on `PATH`), not the copy bundled inside the SDK package. Its MCP servers therefore reach that
  CLI on `--mcp-config` (`mcpServersDelivery: "argv"`), which every Claude Code build reads.
  Since SDK 0.3.333 the SDK's default sends them over stdin in the initialize request instead,
  and the SDK ends any session whose Claude Code is older than 2.1.326. Mission Control keeps
  the command-line form because that command line holds no secret: the daemon token reaches the
  Mission server as the path of an owner-only file, and each resident MCP credential as a
  single-use ticket in such a file.

  An embedded Claude session also starts with `CLAUDE_CODE_DISABLE_UNCHECKED_ACTIONS_ERROR=1`
  unless the operator set that variable. When auto mode cannot run its safety check on an
  action, for example during a classifier outage, Claude Code refuses that action and never runs
  it unchecked; it lists the refusal in the turn's `permission_denials` with
  `auto_mode_unchecked`, and the agent sees the denial. Since Claude Code 2.1.337 such a turn
  also ends with `is_error: true` and the SDK's query throws, which ends the embedded session.
  The variable removes only that error, so the session keeps going as it did on earlier builds,
  and the action stays refused. It is set in every permission mode because a running session can
  switch into `auto`, and the environment is fixed at launch; outside `auto` it has no effect.

Human messages from either conversation composer first enter Mission Control's **editable
outbox**, on both runtimes. The full message appears as a `You · queued` turn instead of a
count or a hidden driver queue. Press <kbd>↑</kbd> in an empty composer, or choose **Edit**,
to remove the newest queued message atomically and put its exact text back in the box. Other
queued messages stay in FIFO order.

Every multiline text box grows as text wraps or new lines are added. It keeps up to five
lines visible, including the end of the draft, then scrolls inside the box for longer input.
The field's original row count remains its empty-state floor.

Every message follows the same delivery policy. There is nothing to choose in the composer:

1. It waits for the current turn to finish, and stays editable while it waits.
2. One minute after it was queued, it steers into the running turn through the embedded
   driver's native input path.
3. Three minutes after it was queued, it stops the current turn, waits for confirmed idle and
   delivers. That may cancel a running tool; other queued messages are kept.

Both deadlines are measured from the moment the message was queued, never from the latest
output, so a turn that keeps talking cannot postpone them. They are derived from the queued
row itself rather than from a timer, so a daemon restart arrives at exactly the same instant.
A stage the session cannot perform is skipped: native steering is available on embedded
Claude, Codex and Pi sessions, so a terminal session waits out the three minutes and is
interrupted instead. A message stops at most one turn, however that attempt ends.

Each queued row also offers **Steer now**, where supported, and **Interrupt and deliver**,
for an operator who does not want to wait out the clock. These explicit actions can pass
messages that are still inside their quiet first minute; among messages whose stage is due,
enqueue order is kept. After 30 seconds, a row shows its elapsed waiting time and what is
about to happen to it.

No stage of this bypasses a permission or review question, reset, an ending session, or an
unresolved delivery. A queued message held by a question reads `You · queued · held`, with
**Held until you answer the review above** and a **Go to review** jump. A stopping or exited
session instead says **Held - this session is ending and will not receive it**. Recall still
works on held rows. Resolving a question releases eligible messages on the next drain.

An interruption attempt waits at most ten seconds for acknowledgement and confirmed idle. If
it fails, the message remains queued with an explanation and is not interrupted again
automatically. The operator can retry the explicit action. The ordinary Stop control keeps
its separate meaning: stop the current turn and discard safely queued messages.

A driver acceptance means the runtime accepted the input, not that the model read it or acted
on it. Accepted messages are never automatically replayed or interrupted merely because an
answer is slow. Steering joins the active turn and does not reserve a second turn completion.
A row is claimed before it crosses the runtime boundary, so Edit cannot race a delivery.
Next-turn messages are also checked for idleness at the driver's acceptance boundary.
A terminal
session uses the
same Stop and task-complete lifecycle signals, plus passive transcript or rollout state,
then waits for prompt-pickup evidence after pasting. A refusal before any terminal text was
written returns the row to `queued`. If text may have landed but pickup cannot be proved,
the row becomes `delivery uncertain` and offers **Retry** and **Mark sent** instead of
risking a duplicate.

A steered message stays on screen until the agent reads it. The agent takes a steer at its
next step and only then writes it to the transcript the conversation is drawn from, which
can be minutes after the driver accepted it. So the row is not removed at acceptance: it
changes in place to `You · steered · waiting for <agent> to read it`, with how long ago it
was sent. A terminal row waiting for pickup reads the same way,
`You · sent · waiting for <agent> to pick it up`. If you scroll up past these rows, a pill
pinned to the bottom of the log shows the oldest one, and **Jump to it** scrolls back down.
The daemon owns the receipt. While a steer is waiting, it reads what the agent's transcript
has appended since the steer was accepted, about twice a second. It retires the steer as
soon as it finds a user turn whose whole text is the steer, ignoring only whitespace, even
though the turn is still running. A longer message that merely contains the steer's words,
or one that differs only by tags the operator typed, is not its receipt.
The turn's timestamp may be up to five seconds earlier than the moment the driver accepted
the steer, because the agent can write the line just before that acknowledgement returns.
An older turn with the same words is an earlier message and never counts. A turn with no
timestamp counts. The daemon publishes which turn it matched, and the conversation marks
exactly that turn `✓ received by <agent>` for a few seconds, never an earlier one with the
same words. If no such turn appears, the steer still leaves when the turn ends, the
session resets, or the session exits. The dashboard's transcript and the daemon's receipt
check read the file on separate schedules, so the row and the turn that replaces it can
change hands up to about a second apart. Steered rows are kept in daemon memory only, so a
daemon restart drops them.

For Codex terminal sessions, passive rollout reads retain the start of the newest turn even
when it finishes between reads. A start at or after the message's write boundary confirms pickup;
the matching idle completion releases the next queued message. A completion without its start,
or a start from before delivery, does not confirm the message.

The outbox is stored in SQLite under the native conversation id when Mission Control knows
it, and otherwise under the discovered session id. It survives browser and daemon restarts.
A row that was being delivered when the daemon stopped recovers as `delivery uncertain` and
is never resent automatically. Reset discards rows that are still safely queued along with
the conversation drafts and work they described. If a claimed row may already have crossed
the runtime boundary, reset retains it as `delivery uncertain` for explicit resolution.
Work Queue automation, its explicit wrap-up send, and a human-approved Foreman draft retain
their direct acknowledged delivery path because their durable audit records claim the text
was delivered.

For dispatched Claude and Codex sessions, **Agent SDK is the recommended runtime**: it
replaces probabilistic paste-and-Enter delivery and screen-scraped questions with
acknowledged turns and structured requests. Terminal is not a deprecated operator surface:
sessions you start yourself are always terminal-backed, and terminal-runtime dispatch
remains an explicit per-harness choice. New installations default dispatched Claude and
Codex sessions to Agent SDK.

Pi offers both runtimes and **still ships on Terminal**, which is now a decision rather than
a gap: its managed runtime brings its own credential, project-trust and shell-isolation
posture, and moving every existing Pi dispatch onto it without anyone looking would not be a
kindness. The **Pi SDK** option stays disabled until **Settings → Setup** confirms both
the global Pi CLI and a healthy Mission Control Pi extension. Opening **Settings → Harnesses**
reads Setup again. While the option is disabled, the Pi card says why: the check is still
running, the check failed, the Pi CLI was not found, or what is wrong with the extension.
**Re-check** asks again. Setup offers the Pi package command and the extension installer.
Dispatch re-checks both prerequisites and refuses an SDK launch if either one later regresses.
Turn it on per harness when you want it. [What a managed Pi session does
differently](#what-a-managed-pi-session-does-differently) is below.

Gemini is enabled by default under the `gemini-integration` flag (turn it off under
**Settings → Feature flags → Advanced**). While it is on, a dispatched Gemini session runs on Google's Antigravity CLI (`agy`)
under your own agy login, on **Agent SDK** only: Gemini has no terminal runtime until the
migration's optional terminal phase ([Gemini and the terminal](#gemini-and-the-terminal)), and
a saved `terminal` choice is read as Agent SDK. Mission's server is passed to each ACP session it
launches, so nothing has to be registered on the machine first and nothing is written to
`~/.gemini`.
[What a managed Gemini session does
differently](#what-a-managed-gemini-session-does-differently) is below.

The runtime is chosen **per harness, in Settings → Harnesses**, and it is read at dispatch
time, so flipping it mid-batch reaches the next session you launch. New installations use
`sdk` for Claude, Codex and Gemini and `terminal` for Pi. There is no per-task override. It is also
scoped to dispatch, exactly like the model and effort defaults next to it: a Claude session
you started yourself is pane-backed whatever this says, because Mission Control does not own
your terminal.

When the resolved runtime is Terminal, the same harness card exposes a detailed **Terminal**
chooser. **Automatic** keeps the registry order and fallback behavior. Choosing tmux, Herdr,
cmux, WezTerm, Ghostty, or iTerm2 pins the next dispatch to that exact backend; unavailable
backends stay visible with an explanation and cannot be selected. The choice is retained while
the runtime is Agent SDK, but it has no effect until the harness returns to Terminal.

**What the Agent SDK runtime changes.** A dispatched session appears as a session detail with no
pane string under its title (it wears an `◈ Agent SDK` chip instead), and:

- the task's prompt is the conversation's first turn - there is no paste to verify, no
  settle window, and no retry that can make an agent read its task twice;
- [permission prompts and plan approvals](#answer-a-sessions-menu-from-the-dashboard)
  offer one-click choices in the inbox. A single `AskUserQuestion` keeps those one-click
  choice rows and adds a separate custom-answer
  field. Multi-question or multi-select asks show every question together and submit once.
  Each question accepts either its choice rows or non-empty custom text. Parallel asks
  for the same session appear one at a time. A task's Claude
  session only shows that form when it launched without the Mission MCP server, because
  otherwise it asks through `request_input` like a terminal session does
  ([the ask channel](#the-ask-channel));
- the permission-mode and reasoning-effort pickers control the live embedded conversation,
  just as they control a pane-backed one - though on Codex a reasoning-effort selection
  takes effect when the next turn starts rather than immediately, which the effort badge
  [says on its face](#levels-that-apply-on-the-next-turn);
- if a Claude SDK session reports that it is no longer logged in, authenticate Claude from
  any terminal. Its next Mission Control message replaces the stale SDK subprocess, resumes
  the same Claude conversation, and delivers that message with the credentials now on disk.
  A resident's next scheduled wake does the same. If Claude reports the failure but never
  closes its turn, Mission Control closes it after 30 seconds so the session returns to idle
  and that next message or wake can reach it. If the stale subprocess then ignores its input
  closing, it is stopped after 10 seconds instead of holding up the recovery.
  `/login` is not an interactive command in the embedded composer. If authentication fails
  before Claude reports a conversation id, there is nothing safe to resume; the session exits
  as unresumable so the operator can start a new conversation;
- the transcript still comes from the same session file the interactive CLI reads -
  `~/.claude/projects/…` for Claude, the `~/.codex/sessions/…` rollout for Codex, which
  `thread/start` hands the daemon directly. The human-authored task text from the first
  accepted prompt seeds Goal after the driver reports that native conversation id; launch
  manifests and execution contracts stay out of the displayed objective. Later accepted
  human turns enter the same Goal reconciliation queue. Automated Foreman and workflow turns
  do not replace it. Cost and PR state reach the same session detail fields through those files and the
  driver too;
- **Focus** is replaced by **Continue in terminal** (below).

**What it costs.** The subprocess is the daemon's child, so restarting the daemon interrupts
whatever turn was in flight. The supervisor resumes the same conversation on the next start,
before anything else runs, including its Mission MCP tools. When durable state says a turn
was unfinished, it sends a cautious continuation that tells the agent to inspect the checkout
and avoid repeating completed work; it never replays the original task prompt. Recovery is
at-least-once across the database and vendor process boundary. A restored session whose
durable turn flag is clear sends no prompt; its driver binding confirms it as idle even when
the harness emits no assistant or result frame during an empty-prompt resume. Fresh launches
and interrupted restores remain starting until their ordinary driver lifecycle advances them.

**Automation works here, and works better.** Foreman reviews, answers and drives the work
queue on an embedded session exactly as it does on a pane-backed one, over the same routes -
and the differences all fall the same way:

- a queue item is delivered by one acknowledged call, so an item either was delivered or
  definitively was not. There is no "it may be sitting unsubmitted in the composer" state to
  hand back to you, and no waiting out someone's scroll-back;
- Foreman answers a structured ask by naming the option, and a multi-question
  `AskUserQuestion` by filling the whole form in one submission. On a terminal that form is
  refused outright - pressing a row only ticks a box - so this is an ask it can now answer
  rather than escalate;
- prose is deliverable. A terminal menu discards typed characters, so an answer that named
  no row could not be sent at all; an embedded ask takes free text where a question invites
  it, and takes "no, and here is why" as an answer;
- an embedded session is instrumented by construction - the driver *is* the pickup and
  completion channel - so it never has to wait to have reported a hook before it can hold a
  queue;
- **Reset** clears the conversation through the driver, and the wrap-up skill and the
  skills-reload broadcast reach it the same way. Cost comes off the driver's own `result`
  frame rather than the exporter an interactive session uses, and is counted once either way -
  see [one writer per session](#one-writer-per-session-chosen-by-runtime).

(The full design and its tradeoffs are in `docs/plans/agent-sdk-sessions/plan.md`.)

#### What an embedded Codex session does differently

Codex speaks a different protocol, and two of its answers are its own rather than the
runtime's.

- **Approvals, not permission prompts.** Codex asks when a command needs to escape its
  sandbox - network access, a write outside the workspace. The inbox
  [approval menu](#answer-a-sessions-menu-from-the-dashboard) shows the command and its
  working directory. Choose **Yes**, **Yes, and don't ask again** or **No** to release the
  turn. If Codex also asks a question (`request_user_input`), it renders as a form exactly
  as Claude's does.
- **The permission profile is partly fixed for the life of a thread.** Approvals and the
  reviewer are per-turn settings, so switching between **Ask for approval** and **Approve
  for me** takes effect on the session's next turn. The *sandbox* is not: Codex cannot move
  a running thread between `read-only`, `workspace-write` and `danger-full-access`, so
  picking a profile that would need a different one is refused with a sentence saying to
  continue in a terminal and use `/permissions`. The session detail's profile chip is read back from
  the rollout either way. After the embedded driver accepts a same-sandbox change, the chip
  shows the selected next-turn posture immediately; the next rollout then confirms it.
- **Auto mode on dispatch** gives an embedded Codex the same posture it gives a terminal one
  (`workspace-write` with approvals on request), using Codex's native **Approve for me**
  reviewer. Requests that reviewer does not approve still arrive on the session detail.
- Codex's launch-scoped hooks are not injected: the event stream reports everything they
  did, so an embedded session needs neither them nor the
  `--dangerously-bypass-hook-trust` that rides with them. A Codex session dispatched in a
  terminal is unchanged.

The app-server protocol is experimental upstream. Its TypeScript bindings are generated from
the installed binary and committed (`src/server/harness/codex/app-server/protocol.ts`,
regenerated with `node scripts/codex-app-server-bindings.mjs`); a Codex upgrade that moves a
field is a regenerate-and-read-the-diff, not a hunt.

#### What a managed Pi session does differently

Pi is the third harness with a managed runtime and the first with **no subprocess at all**:
Mission Control imports `@earendil-works/pi-coding-agent` and drives Pi's own
`AgentSessionRuntime` inside the daemon. The session card therefore shows no pid worth
looking up, and everything below follows from that or from what Pi itself has.

- **Pi owns every credential.** Mission Control never reads, copies, stores or displays a
  provider secret, and there is no form here to paste one into. Sign in from a Pi session -
  `/login amazon-bedrock` for Amazon Bedrock, `/login <provider>` for anything else - and
  the managed runtime uses Pi's ordinary agent directory (`$PI_CODING_AGENT_DIR`, or
  `~/.pi/agent`). When a credential expires the session says so and names the login that
  repairs it; nothing is refreshed or rewritten on your behalf.
- **The model id reaches Pi unchanged.** A provider-qualified id such as
  `amazon-bedrock/deepseek.v3.2` is stored, dispatched and displayed verbatim on both
  runtimes. It is split exactly once, at its first `/`, only to ask Pi's own catalog for the
  model - so an id whose model half carries slashes keeps them. A model Pi does not offer is
  a launch failure with the id in it, never a quiet substitution onto a model nobody chose.
- **Structured questions appear on the session card.** Pi's `select`, `confirm`, `input`,
  and `editor` methods use the shared correlated question flow. Editors preserve initial
  text, newlines, whitespace and empty answers. Questions cancel on interruption, reset,
  stop, an extension abort signal, or timeout (at most five minutes). Concurrent questions
  appear in order. Late answers cannot settle a later request.
- **Project trust requires the operator.** Before project resources load, an undecided
  checkout presents a trust question. Allow and deny are remembered only through Pi's
  `ProjectTrustStore`; cancellation records no decision and skips local resources. Previously
  recorded decisions are honored. Foreman cannot approve project trust. A session can appear
  while startup is blocked on this question; a subsequent startup failure exits through the
  ordinary session lifecycle. A restart before Pi has created a durable conversation cannot
  resume that unfinished launch.
- **Work Queue supports managed Pi.** Questions block delivery; accepted sends, busy/idle
  state and one turn completion drive the shared queue. `/skill:<name>` invokes a Pi skill.
  Terminal Pi remains ineligible for Work Queue, including sessions reporting extension hooks.
- **PR attribution requires tool evidence.** A successful, correlated `bash` tool result must
  follow an observed pull-request create command (`gh pr create`, or the REST create in
  [Only our pull requests](inspector-and-shipping.md#only-our-pull-requests)) and contain a PR URL for a configured GitHub remote
  of the checkout. Assistant prose, failed tools and unrelated repositories do not count.
  No configured GitHub remote means no PR provenance is emitted.
- **Terminal presentation is unavailable.** Notifications and status text produce bounded
  diagnostics. Widgets, custom components, terminal input, editor manipulation and themes
  are not rendered. Unsupported value-returning methods cancel or reject promptly.
- **No permission modes or managed Mission MCP registration.** Pi's permission vocabulary
  is not mapped onto Mission Control. Managed launches requiring Mission MCP tools still
  refuse; the separate terminal Pi extension remains documented in [Pi extension](pi-extension.md).
- **Multi-repository tasks stay on the terminal runtime.** Pi has no write boundary to grant
  at all, but that was measured against the terminal path; the managed one declares `sdk:
  false` rather than inheriting the answer, and the driver refuses secondary worktrees to
  match. A dispatch that *requires* those tools (an ensemble member, a scout, a
  managed Pipeline host) is refused before it starts rather than left unable to report.
- **Its shell tools are isolated anyway.** With no subprocess there is no spawn boundary to
  scrub, so the driver applies the same environment isolation itself: Pi's `bash` tool runs
  with Mission Control's disposable state home and without the daemon's loopback bearer or
  terminal identity, exactly as a Claude or Codex child does. Five variables cross back on
  purpose - `PI_SESSION_ID`, `PI_SESSION_FILE`, `PI_PROVIDER`, `PI_MODEL` and
  `PI_REASONING_LEVEL` - because Pi populates them per turn and its own tooling reads them.
  They are carried by name, so nothing else the daemon happens to have exported under a
  `PI_` prefix reaches the shell your agent is directing.
- **Your repository standing instructions ride Pi's own system-prompt append**, the same
  channel `pi --append-system-prompt` spends on the terminal runtime - so the rules reach a
  Pi session the same way whichever runtime you dispatch it on, and they survive a Reset.
- **Reasoning effort applies from the next turn**, the same as Codex, and the effort badge
  [says so on its face](#levels-that-apply-on-the-next-turn).
- **The transcript reader owns spend accounting.** The driver reports per-turn usage for
  the card, while the existing Pi JSONL reader is the only writer to the spend ledger.
- **The transcript, the resume and the handoff are the same file.** Pi writes one JSONL
  session per conversation under its agent directory, and a managed session writes exactly
  the file `pi --session <id>` reopens. That is what makes **Continue in terminal** a
  handoff, and what lets a restart reopen the exact conversation rather than a look-alike.

The managed adapter pins `@earendil-works/pi-coding-agent` **0.85.1**. The
[Pi Bedrock plan](plans/pi-bedrock-models/plan.md) records the implementation scope.

#### What a managed Gemini session does differently

A Gemini session runs on the Antigravity CLI you already installed, started as
`agy acp --disable-telemetry` and driven over the Agent Client Protocol (JSON-RPC over stdio).
It is measured against agy 1.5.28, the minimum it accepts, and is gated by the default-on
`gemini-integration` flag. Offline Gemini jobs also use Antigravity in headless mode ([Models](models.md)).

Saved Gemini CLI conversations cannot reopen in Antigravity. Their original chat files
stay on disk. Mission Control omits their historical messages and model metadata after the switch.

- **agy owns every credential.** Sign in once with `agy acp --login` in a terminal. A launch
  that agy refuses as signed out says "Not signed in to Antigravity" and names that command,
  plus the Gemini API key (`GEMINI_API_KEY` with agy's `modelProvider` setting) and Vertex AI
  (`AGY_ADC_AUTH`) routes. Mission Control never writes agy's settings. A missing `agy`, or one
  older than 1.5.28, fails the launch with the install or `agy update` step, and Setup's
  Antigravity CLI row shows the same.
- **A spent quota is said, not retried.** agy reports a spent quota as reply text ("Individual
  quota reached") with no token usage. The card shows it, no usage row is written, and the
  supervisor does not retry the turn as it does a capacity failure.
- **[Permission prompts](#answer-a-sessions-menu-from-the-dashboard) arrive in the Attention Inbox**
  as **Yes** and **No** (agy's `allow_once` and `reject_once`). agy asks for every MCP tool
  call outside auto mode. Mission Control answers its own operator-input tools
  (`request_input`, `request_plan_decisions`)
  itself, so the question, not an approval card, reaches the inbox.
- **Modes.** Default, Accept edits, Plan and Auto map to agy's `default`, `accept-edits`,
  `plan` and `auto` modes at launch and live from the card. When Antigravity advertises the
  mode config option, Mission Control confirms the selection from its ACP reply. Older
  sessions without the option use `session/set_mode` and a mode notification. A dispatch with
  auto mode on requests native Auto before the first prompt. The session card follows Antigravity's mode
  notifications and config-option updates. A live change saves the selected mode once
  Antigravity confirms it. If a switch goes unconfirmed, the picker shows the latest
  mode reported during the switch. The mode is unknown if no report arrived, a config
  write only received an echo of its previous mode, or a notification could come from
  an earlier write whose reply reported a different mode or whose confirmation was superseded.
  A late echo of the pre-write mode leaves the mode unknown after an unconfirmed config write,
  including when the opening reply supplied that mode.
  A report matching the last confirmed mode restores the display after a delayed notification.
  If a timed-out write later replies with a different mode or without confirming the mode,
  the picker shows an unknown mode until it can confirm the effective mode again.
  After an unconfirmed switch, any subsequent selection in that conversation requires
  Antigravity to report the active mode in its reply. Notifications from unresolved writes
  cannot establish the active mode during that selection. Returning to a mode selected through
  `session/set_mode` also requires that reply, since a delayed duplicate can still report
  the earlier selection. If an older Antigravity version cannot confirm the change,
  start a new Gemini session and choose the required mode at launch.
  To update Antigravity first, run `agy update`.
  Bypass permissions starts agy with `--dangerously-skip-permissions`
  and cannot be switched to or from on a running session.
- **Auto can still ask.** Antigravity runs eligible commands automatically and can escalate a
  command for manual review. The Inbox shows an escalation and the reason when Antigravity
  supplies them, including a matching rule sent in a separate tool update. Choose **Yes** or
  **No** for that request, even if you switch modes while it
  is pending. If a harmless command regularly triggers review, check the matching Ask rule
  in Antigravity's `/permissions`. [Antigravity CLI permissions](https://antigravity.google/docs/permissions/?tab=cli)
- **Auto-approved activity.** The card counts completed calls that ran in Auto without a
  permission request. A running call gets the **Auto-approved** label when agy explicitly
  reports approval.
- **Mission tools ride the launch.** Mission Control passes its MCP server in every
  `session/new`, resume and fork, so scouts, managed plans, operator questions, Ensemble
  workers and workflow and session control all work here.
- **Several repositories, one process.** A task with attached repositories passes each
  secondary worktree in `additionalDirectories`, so the session can read and write every
  checkout.
- **Standing instructions stay out of the conversation.** They ride `session/new` as
  `_meta.antigravity.systemPrompt.append`, so turn one is the intent alone and a resumed
  conversation gets the block the same way. An agy that does not advertise the append gets them
  in the first message instead.
- **Your own MCP servers and skills.** agy loads the servers in
  `~/.gemini/config/mcp_config.json` into every session, and reads skills from
  `~/.gemini/skills`. A Resident, or a session with its own skill folder, runs from a private
  `--gemini-dir` in its disposable state directory: a folder of links back to your `~/.gemini`,
  whose `config` leaves out `mcp_config.json` for a Resident and whose `skills` is a real folder
  of links plus the session's own copies. The conversation store (`antigravity-cli`) is linked,
  so the transcript and any later resume land in your own store. The only things Mission
  Control writes under `~/.gemini` are its owned skill links.
- **An older `mission-control` entry is yours to remove.** Earlier builds registered Mission's
  server in `~/.gemini/settings.json` for terminal Gemini sessions. agy does not read that
  file's servers, and Mission Control leaves the entry untouched; delete it if you like.
- **Usage and quota.** Open **Spend** in the top bar to see the weekly and five-hour limits
  reported by `agy usage --json` for each model group. Meters show the percentage used.
  Disabled limits are hidden. A limit without a reset time has no projected runway.
  The driver records the non-overlapping tokens from each prompt response once. A refusal
  without usage records nothing. A recognized Google or Enterprise login shows **quota only**
  for the selected session. agy 1.5.30 omits the session tier for both paid methods. When
  the tier is absent, Mission Control checks `agy login --status` at session start.
  A confirmed Google OAuth login still counts as quota only. Only a
  confirmed Gemini API key or Application Default Credentials (Vertex) and a verified
  Google Standard rate produce an API-equivalent estimate. An unknown tier or inconclusive
  status leaves the price unknown. Fleet estimates show **partial** when any row lacks a
  dollar estimate.
- **Reasoning effort.** Choose an effort at dispatch or change it on the session header.
  Mission Control applies it through agy's `thought_level` after selecting the model, including
  on resume. Without an override, the header uses the level agy reports for the selected
  model and falls back to the level in its name. When switching back to a model without
  a level in its name, Mission Control asks agy to confirm the active settings so a late
  update cannot supply the previous selection's effort. If the level is unknown, choose
  **Set effort** in the header. The menu leaves every level unchecked until agy confirms
  your choice. Gemini 4 Neon and Hydrogen offer extra high (`xhigh`) alongside low,
  medium and high. Queued prompts wait for Mission Control to save the new model.
  Mission Control checks the model named in each effort confirmation, even when the
  level matches. If agy reports a different model or rejects the effort during a switch,
  Mission Control restores the previous model and effort. If restoration fails, select a model again. Queued
  messages wait and new prompts are refused until agy confirms the selection.
- **Resume, fork and close.** A daemon restart reopens the same conversation with
  `session/resume` (or `session/load` when resume is not offered), then selects the model
  again, because agy resets it on reopening. Fork opens a new conversation from the current
  one with the same settings. Stopping an idle session closes its conversation.
- **A Resident harness, behind the same flag.** A Gemini resident's pinned MCP set rides
  `session/new` from a private `--gemini-dir` without your servers. ACP has no compaction
  request, so compaction asks for a summary and continues in a new conversation seeded with it.
  See [Residents](residents.md#compaction-and-guardrails).
- **The transcript.** agy writes each conversation under
  `~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript_full.jsonl` (beside its
  compact `transcript.jsonl`), which the conversation view reads so long prompts and replies stay
  intact. Each tool call agy recorded there appears in the conversation and in the Activity rail: a
  shell command by its command name, a file tool by its file, and an MCP call by its server and
  tool, such as `mission-control:request_input`.

#### Continue in terminal

`⇧T`, or the button where **Focus** sits on a pane-backed session detail. It stops the driver and
reopens **the same conversation** in a terminal home in the same checkout -
`claude --resume <session id>`, `codex resume <thread id>` or `pi --session <session id>`,
whichever harness the session detail is. Gemini offers no handoff for now: see
[Gemini and the terminal](#gemini-and-the-terminal) below. All three vendors keep one session store across
their programmatic and interactive surfaces, which is what makes this a handoff rather than
a lost conversation. Mission Control reserves the running task and every active pinned
workflow before stopping the SDK. Discovery must prove the same native conversation,
checkout and launch resource before their ownership moves together to the terminal.
The task stays running, existing workflow versions and runs stay pinned, and staged and
frozen evidence stay with the same review. Merely opening a terminal does not prove transfer.
A [Workflows V2](workflows-v2.md#a-session-that-moves) run moves with its session too, together with
its open card and any message that hasn't arrived yet.

The permission mode crosses with it, where the harness has one - Pi does not, so nothing
rides along on its resume. An embedded session's mode lives in the driver's own options -
nothing on disk records it - so a bare resume would reopen a session you were running in
auto back in the CLI's default mode. The handoff therefore re-asserts the stored
mode on the command line: `--permission-mode` for Claude, and
`--sandbox` / `--ask-for-approval` (plus the approvals-reviewer override that separates **Ask
for approval** from **Approve for me**) for Codex. The same carry applies when an exited
session's session detail resumes its conversation. Model and reasoning effort are deliberately not
re-stated; the resumed conversation carries those itself.

Before stopping the SDK, Mission Control verifies its required tools and prepares a private
environment. Claude and Codex receive launch-scoped Mission MCP configuration; Pi uses its
verified installed extension. A missing bundle, tool, extension, executable, or unusable
configuration refuses the handoff while the SDK remains available. Attached worktrees keep
their existing write scope.

After verified handoff the terminal holds the conversation and the embedded detail goes away.
A detail still viewing the source follows its successor; navigating elsewhere keeps your focus.
An uncertain launch retains its prepared environment and blocks another resume of the same
conversation. **Sitrep → Terminal transfers** remains available after the source disappears
and after restart. **Check again** observes that same attempt and never launches another
agent. After two minutes without proof, the row explains that the terminal could not be
verified. A late, proven successor can still complete that transfer.

If **Cancel** reports an unfinished terminal transfer, open **Sitrep → Terminal transfers**
and choose **Check again**. If the source stopped and the launch lease disappeared, Mission
Control checks the recorded terminal and whether the machine restarted. If it cannot verify
that the terminal is gone, check for a running agent before confirming **End transfer**.
Ending the transfer does not stop the terminal. It releases the hold and settles the matching
task, keeping the checkout and its edits. A recognized merge can complete the task. Otherwise
an ordinary lost task moves to Recent outcomes as failed. **Clean up** is a separate action
that removes the checkout.

Queued messages and pending questions remain attached to the conversation. Delivery pauses
during transfer. Uncertain deliveries still require their existing explicit resolution and
are never replayed automatically. If no replacement could have started, the existing task
settlement and workflow orphan policies apply. A surviving SDK after a failed stop keeps its
original task. Do not downgrade Mission Control while a terminal transfer is unresolved.
This operation only continues the same native conversation; manual workflow reattach remains
the recovery action for a genuinely different conversation.

 An unclaimed attempt is fenced and cleaned after its two-minute start deadline;
a claimed or ambiguous owner keeps its credentials until proven completion. A bare manual
resume command does not include these managed Mission tools. See the
[resource lifetime and recheck contract](harnesses-and-terminals.md#managed-terminal-resumes).

##### Gemini and the terminal

Before Gemini moved to the Antigravity CLI, a Gemini session could also be continued in a
terminal, through the Gemini CLI's own terminal interface. That handoff is **deferred, not
dropped**. The [Gemini migration plan](plans/gemini-antigravity-migration/plan.md) runs Gemini
on `agy acp` only (its decisions D5 and D12), and a terminal runtime for agy, with this handoff,
is its optional Phase 7. Until then the **terminal** button and the conversation's resume
chooser are shown but disabled on a Gemini session, with the reason "Gemini (Antigravity) has no
terminal runtime to continue this conversation in." Everything else a Gemini session did before
carries on in the embedded driver, including
[hibernation](#hibernate-a-task-and-resume-it-later), which reopens the conversation through
agy's own `session/resume`.

### Interrupt: stop the turn without ending the session

<kbd>⌃</kbd><kbd>C</kbd> in the session detail. It has no button in the footer, so the chord
is the whole control; rebind it under **Settings → Keyboard**. It stops what the agent is
doing right now, drops every message still queued behind it, and puts the cursor in that
session's composer so the replacement instruction can be typed immediately.

The distinction from **Kill** is the whole point. Kill terminates the agent and settles its
task; the conversation, and all the context in it, is gone. Interrupt ends only the turn. The
session, its conversation, its checkout and its task are all still there a moment later, and
the next thing you type continues from everything the agent already knows.

The conversation records the stop as `[Request interrupted by user]` in both Chat and
Terminal views, across Claude Code, Codex and Pi on terminal and Agent SDK runtimes. Codex
and Pi store the interrupt as metadata; Mission Control reads that recorded outcome and
adds the marker after any partial response, including when Pi produced no text. The marker
survives reloading the conversation and also appears for interrupts made directly in a
terminal, regardless of the multiplexer or terminal integration.

The queue goes with it, and that is not incidental: a stop that left queued messages armed
would deliver them the moment the agent reported idle, restarting the work you just stopped.
Messages that have already left for the agent are kept, as are any whose delivery is marked
uncertain - the second kind is a question waiting for you, and interrupting is not an answer
to it.

The queue is dropped **only when a turn was genuinely stopped.** A session detail reports what it was
told a moment ago, so a turn can finish on its own between your keypress and the request
arriving - which is likeliest exactly when you press this, as a turn looks like it is
wrapping up. Nothing is stopped in that case and nothing is dropped, and the session detail says so:
"That turn had already finished, so nothing was stopped - anything queued will still be
delivered." Silently deleting queued messages there would destroy work that was about to be
delivered normally, not work anybody asked to restart.

**The key you press and the key the agent receives are not the same.** In the Claude Code,
Codex and Pi TUIs alike, <kbd>Esc</kbd> interrupts a running turn while <kbd>⌃</kbd><kbd>C</kbd>
clears the input line and, pressed twice, quits the CLI - so forwarding your literal
<kbd>⌃</kbd><kbd>C</kbd> into a terminal would kill the session it was meant to interrupt.
What Mission Control writes into a pane is <kbd>Esc</kbd>. An Agent SDK session is stopped
through its driver's own interrupt instead. One gesture, two mechanisms, and the session detail picks
the right one from the session's runtime.

Both runtimes are covered for Claude Code, Codex, and Pi. Managed Pi interrupts through
its Agent SDK driver, cancelling any pending extension question before aborting the turn;
terminal Pi receives the pane keystroke.

**A terminal interrupt is fire-and-forget.** Nothing on that path reports back that the turn
actually ended: the keystroke is written and the pane is not asked. The session detail shows an
optimistic "interrupting" that the next real reading of the session replaces. An Agent SDK
interrupt is confirmed by the driver, so it settles immediately.

**A pane in tmux copy-mode refuses, and says so.** Copy-mode routes every key to tmux instead
of the agent, so the interrupt is declined rather than silently swallowed - and it is not
cancelled on your behalf, because <kbd>Esc</kbd> is the key that *leaves* copy-mode. Sending
it there would pull you out of the scrollback you were reading and leave the agent running,
which is worse on both counts. Leave copy-mode (<kbd>q</kbd>, or scroll to the bottom) and
press again.

<kbd>⌃</kbd><kbd>C</kbd> is also Copy on Windows and Linux, which the desktop app inherits.
**Whenever text is selected the browser keeps the keystroke** and performs the copy - whether
that is a half-written draft in the composer or a transcript line, a diff hunk or captured
terminal output you have dragged across. With nothing selected, it stops the agent. Like
every other shortcut it is rebindable in **Settings → Keyboard**.

With nothing to stop - an idle agent - the chord does nothing, and the session keeps
everything it had.

### Pause and resume a session

Pausing stops an agent from using the machine and the network without ending it. The
conversation, the checkout and the task are untouched, and a resumed agent carries on exactly
where it stopped. There are three ways to pause:

- **One session**, from its card or its console. **Pause now** freezes it at once. **Pause
  after this turn** lets the current turn finish and freezes it then; a turn waiting on your
  answer to a question is not finished, so you can still answer it.
- **Pause all**, the two-bar button in the title bar. It pauses every live session at once.
  With nothing running it can still hold automatic launches, so the autopilot starts nothing.
  Its confirm can also hold automatic launches, so the backlog autopilot starts nothing new
  until you resume. It can also resume everything automatically in 1 hour, in 4 hours or
  tomorrow at 8:00 am. A banner under the title bar says what is paused and offers **Resume
  all now**.
- **Make priority**, from a session's pause menu. That session keeps running and every other
  live session pauses for it, which is how you give an urgent session (an oncall
  investigation, say) the whole machine. Automatic launches are held while it lasts. **End
  priority** resumes the sessions it paused.

**What a pause does.** From the moment you ask, nothing automated starts a turn in the
session: Foreman, workflow packets, the resident loop, the work queue and the outbox all hold
their work rather than failing it. The hold is in place before the daemon has finished reading
the process table, so nothing can slip a turn in while the freeze is being prepared. Pause all
and Make priority hold every session they take before freezing the first one. When the pause freezes, the daemon stops the agent's whole
process tree with `SIGSTOP`, including its running tools and background sub-agents. A stopped
process sends and receives nothing, which is what frees the network. Resume sends `SIGCONT`.
If the model's server dropped a request during a long pause, the agent retries it.

For a pane-backed agent started from an interactive shell, that shell is stopped first and
resumed last, so it never notices its foreground job stop and keeps the terminal.

**A process that will not stop is never called frozen.** If any process in the tree refuses
`SIGSTOP` (for example it belongs to another user), whatever did stop is continued again, the
session stays held but running, and the control that asked says which process refused. The
freeze is retried on a timer that backs off from 15 seconds to 5 minutes, never in a tight
loop. A **Pause now** keeps retrying even while its turn runs, including on an SDK session whose
driver process has not started yet or an agent, idle or not, that one read of the process table
missed;
only **Pause after this turn** waits for the turn to end. A
paused card and conversation say when the agent actually froze, which for an after-turn pause is
when its turn ended, not when you asked. After every stop the tree is read again, so a tool the agent started
in the instant before it stopped, or a process whose identity changed in that instant (it
replaced its own program, or its pid went to another process), is saved and stopped as a new
member; the session reads as frozen only once a read finds nothing new. While a **Pause now** is
being retried, its card and console say **Held - not frozen yet**, not "Pausing after this turn".
While any Pause all session is only held, its banner reads "Paused, but not everything is
frozen" and counts frozen and held sessions separately; a Pi session, which has nothing to stop, is always counted as held, never as frozen. A re-freeze after a restart
that cannot read the process table keeps the processes an earlier freeze stopped, so resuming
still continues them.

**A resume that does not complete says so.** If a stopped process refuses `SIGCONT`, the
session stays paused with only that process recorded, and Resume reports it, so pressing Resume
again finishes the job. A resume is saved as asked for before any `SIGCONT` is sent, and its
record stays until the processes have continued and that is saved too. So a restart in between
finishes the resume instead of freezing the session again, and never loses a process that
refused. Each stopped process is saved with a fingerprint of its start time and command line,
and checked against it immediately before every `SIGSTOP` and every `SIGCONT`, so a pid that an
unrelated process reused - in the instant between reading the tree and stopping it, or while
Mission Control was down - is never frozen or continued. A process whose identity changed in that
instant fails the freeze rather than being skipped, and the retry reads the tree again. Kill, Complete, Interrupt and Reset do nothing if the agent could not be thawed first,
and say why, because a stopped process cannot act on any of them.

**Nothing is stopped that is not saved first.** The processes a freeze is about to stop are
saved before the first `SIGSTOP`, so a daemon that exits straight afterwards leaves the next one
a record of what to continue. The next one also finishes that freeze at once, even though the
stopped agent still reports the turn it was in, and until it has, nothing is typed or sent into
those stopped processes. A pause that cannot be saved stops and holds nothing, and says so, and
a Pause all or priority that cannot be saved holds nothing either. Once a freeze has happened,
what it stopped is already saved, so a failure of the last save after it is not reported as a
pause that did not happen: the pause is reported as it stands and that save is retried on the
backing-off timer. Either way: no launch or delivery waits behind a
pause you were told did not happen. A resume
that cannot be saved continues nothing, because a restart would otherwise freeze again what you
resumed. A scheduled morning resume that cannot be saved leaves everything paused and tries
again on a timer that backs off from 15 seconds to 5 minutes. A Pi session
running inside Mission Control has no separate process to stop. It is held instead, and once
its current turn ends it starts nothing new until you resume.

**Who resumes what.** Every pause has one owner. Ending Pause all or priority is saved before
it is reported, even when there is nothing left for it to resume, so its launch hold does not
come back after a restart. Ending priority, Resume all and the scheduled
morning resume each lift only what they paused. If any of it will not continue, Pause all or
priority stays in force, banner and button included, and pressing it again retries just those. A session you paused yourself stays paused
until you resume it. Making a paused session the priority is saved before that session is
continued: if it cannot be saved, or the session would not continue, nothing changes. Pausing a
session that Pause all or priority already holds makes it yours
only once that is saved: if it cannot be, the control says so and the session stays theirs, so
Resume all still brings it back. Resuming one session lifts it whatever paused it.

**Messages wait.** While a session is paused, the reply box's **Send** reads **Queue**. A
message sent then waits in the session's outbox and is delivered when it resumes. Its steer
and interrupt deadlines count from the resume, not from when you typed it, so a message queued
overnight does not interrupt the turn it resumed. Foreman's work queue counts the same way: an
item delivered just before a pause gets its whole pickup window again after the resume, so it is
not resent or escalated for the time the agent spent paused. The resume time is saved, so a
daemon restart just after a resume keeps those deadlines too. Writing straight into a frozen agent is
refused, which includes answering a menu on its screen. Resume it first.

**Stopping a paused session thaws it first.** Kill, Complete, Interrupt and Reset all need an
answer from the agent, so they resume it before acting.

**Across a restart.** A frozen pane agent outlives the daemon, so quitting Mission Control
leaves it frozen, and the next start picks the pause back up without rescanning or signalling
it again. An Agent SDK session is the
daemon's own child: it is thawed so it can shut down cleanly, then frozen again once it is
restored. Until that new freeze succeeds the session reads as pausing, never as frozen, and a failed
attempt - including one made before the restored driver has started - is retried on the same
backing-off timer; the processes it listed before are kept for the resume. A paused session that does not come back is thawed and forgotten.

**Where the controls are.** Settings → Display → **Pause controls** chooses which pause
controls the cards and the console draw, each with its own preview. Any number of each can be
on, or none. On a card:

- **Corner buttons**: pause and priority buttons in the card's corner, shown when you point at it.
- **Run chip**: a Running, Paused or Priority chip that leads the runtime row and opens the pause menu. On by default.
- **Card menu**: a ⋯ menu, plus a Resume button on a paused card.

In the console:

- **Toolbar button**: a button beside session control in the tab row that opens the pause menu. On by default.
- **Message box button**: a button beside Send, plus a band above the reply box while paused.
- **State badge and band**: a pause half on the header's state badge, plus a band under the header while paused or while it is the priority session. On by default.

A paused session looks paused whichever controls are on. Its card has a hatched slate spine
and a flag that says why: **Paused · 14m**, **Fleet paused** or **Paused for priority**. Its
activity line says when it stopped and what it was doing, and its state reads `paused`.
Pause all can be hidden from the title bar under Settings → Display → **Top bar**. On the
narrowest title bar it gives way with the fleet pulse's words, and comes back as the window
widens; while Pause all or priority is on, the banner under the title bar keeps **Resume all
now** and **End priority** at every width.

### Hibernate a task and resume it later

Pause keeps the agent's process in memory. **Hibernate** ends it, so a low-priority task you
want to leave blocked for days stops using memory. The task, its conversation, its worktree and
local changes, and its recorded blocker are all kept. **Resume** starts a new agent process that
reopens the same conversation in the same worktree, under the same task.

It is the last row of the pause menu (the run chip, the card's ⋯ menu and the console's toolbar
button all open that menu).

**What can be hibernated.** An idle session of a running task, in a terminal or on the Agent
SDK, with Claude Code or Codex. A terminal Pi session can be hibernated too, and so can a Gemini
session on `agy acp`, which Resume reopens through agy's own `session/resume`. The row is offered
but disabled, with the reason on it, when:

- the agent is Pi on the Agent SDK, whose driver runs inside Mission Control, so there is no
  memory to free;
- it is mid-turn, starting, or waiting on your answer (finish the turn or answer the question
  first);
- it has messages still waiting to be delivered, or a question waiting for you;
- Mission Control has not yet seen the conversation's id, so it could not reopen it, or cannot
  read the checkout the session is running in;
- the task is a Pipeline, resident or ensemble-member task, which keeps its own lifecycle.

The priority session is not offered Hibernate at all, and the route refuses it: end priority
first. A session whose workflow run is still in progress is refused too, and the menu says so
before you click. An armed workflow
that has not started a run is kept: it is still attached when the task resumes. Both hold for V1
and [V2](workflows-v2.md) workflows.

**What Hibernate does.** The task is recorded as hibernated and unbound from its session first.
Then the agent is stopped, after lifting its pause if it had one. An Agent SDK session is stopped
and Mission Control waits until it has finished writing its conversation. A terminal agent is
stopped the way Kill stops it: it is sent `SIGTERM`, and its terminal session is closed if the
agent was the only thing in it. Hibernate then waits up to 10 seconds for the agent's process to
be gone. If it is still running, Hibernate says the stop is incomplete instead of reporting
success, and the task stays hibernated with that reason. Stop that session, or wait for it to
exit, then Resume. Because nothing is bound to the session when it leaves, nothing
settles the task as failed, clears its blocker or detaches its workflow. An Agent SDK session's
record is kept with the status `hibernated`, which no restart picks back up. If the agent will not
stop, the task goes back to running on its session and the menu says why.

**Where a hibernated task is.** It leaves the board. It waits at the top of the Backlog column,
in a **Hibernated** section, with its title, the blocker it was waiting on, how long it has been
hibernated, and **Resume**. In the Console layout, the Line's Backlog drawer shows the same
section, and its Backlog stage reads `1 hibernated` when nothing else is queued. A hibernated
task stays hibernated across a Mission Control restart until you resume or close it. Foreman's
backlog autopilot never starts it, a recurring mission treats it as still in flight, and a
blocker it carries is never pruned for age. Even a pull request that merges while it is
hibernated leaves it hibernated.

**Close without resuming.** Choose **Mark done** or **Cancel task** on the card, before or
after a failed Resume. Check the warning and confirm, or choose **Keep hibernated** to go
back. If an agent is still running, stop it first. Closing removes the card from Hibernated
and records **Closed without resuming** in Sitrep under **Recent outcomes**. It preserves the
saved conversation reference even if the transcript or checkout is missing.

Closing leaves every checkout in place and excludes it from automatic cleanup, including
early pool returns. Uncommitted changes, untracked files and Git-ignored files may exist only
there. Copy anything you need before choosing **Clean up** separately in Sitrep or rescheduling
a cancelled task. Either action can remove the checkout.

**Worktree protection while hibernated.** Every checkout a hibernated task holds (its primary
worktree, any attached repository worktrees, and its saved hibernation checkout) is protected
from manual and automatic cleanup, background sweeps, leftover removal, session resets, and slot
reassignment until the task is resumed, closed, or deleted. Settings -> Worktrees marks the
slot **Hibernated** with no cleanup or bulk-delete controls, the Attention Inbox and Session
history do not offer to clean up or end it, and a cleanup previewed or queued before the task
hibernates is refused at the point of removal. Deliberately deleting a hibernated task still
tears down its primary and attached worktrees, while closing it from its hibernated card keeps
its checkouts in place as described under **Close without resuming**.

**What Resume does.** No prompt is sent either way: the agent comes back idle where it left off,
still blocked if it was blocked, and the task is bound back to it and returns to the board.

- An **Agent SDK** session is relaunched under the same id, with its conversation, model, effort
  and permission mode, exactly as a daemon restart restores a session. The task is bound to it
  only once the driver itself reports that it reopened the saved conversation. A driver that
  reports a different conversation, or none within 30 seconds, is hibernated again, and the
  task stays hibernated with the reason. A freshly hibernated card
  lingers for a few seconds before it leaves, so a Resume pressed during that time is refused and
  can be retried a moment later.
- A **terminal** session is reopened with the managed terminal resume (the same one the
  conversation pane's agent launcher uses): the agent's own resume command for that conversation,
  in the task's worktree, with the permission mode it last ran in and Mission Control's tools, in
  a new terminal session. It opens in the backend the task last used, or the one Settings →
  Harnesses chooses for that agent. The agent is a new process with a new session id, so Resume
  waits up to a minute for it to report the hibernated conversation's own id, then moves the
  task, its work history and any armed workflow onto it. Only the process this Resume launched
  qualifies: the one in the terminal tab it opened, or descended from the launch that claimed its
  managed resume. If the agent it launched reports any other conversation, that launch is undone
  like any failed one. An agent in the same worktree that Resume did not launch is left alone,
  whatever conversation it reports. If something else opens the same conversation meanwhile, the
  task is given to neither and the launch is undone, so two processes never write one
  conversation.

Hibernate records the checkout the conversation ran in, as the filesystem identifies that
directory. Before Resume starts anything, it checks that the directory at that path is still
the same one. A worktree moved away and back passes. If the worktree was removed and another
directory now stands at its path, Resume refuses and says so, so the conversation is not
reopened in a different checkout. That rests on the filesystem's directory ids: APFS, on the
macOS Mission Control supports, does not hand a removed directory's id to a new one, but a
filesystem that does (such as Linux's ext4) can make a directory removed and recreated at once
look like the same checkout. The check is repeated just before a terminal agent is launched,
and once more immediately before the task is bound, so a checkout replaced during the launch is
caught too: the launch is undone, or an Agent SDK session is put back to sleep.

Resume refuses a conversation that is already open in another session, so two processes never
write one conversation at once. That includes the hibernated session's own agent: if it is still
running, because it has not exited yet or because Mission Control stopped while hibernating a
terminal session and the agent outlived it, Resume says so and launches nothing. Stop that
session, or wait for it to exit, then Retry. Ownership is checked again across every live
session immediately before the task is bound. If another session took the conversation while
the agent was starting, a terminal launch is undone and an Agent SDK session is hibernated
again, and the task stays hibernated with the reason. A launched terminal agent is bound only
if it is still live, in the saved checkout and on the saved conversation at that moment, and an
Agent SDK session only if its driver is still running and still on the saved conversation. A woken Agent SDK session whose driver
ends before the task is bound, for any reason, keeps the status `hibernated`, so Retry can still
reopen it. If the task itself was deleted, cancelled or completed while the agent was starting,
nothing is bound: an Agent SDK driver is stopped, and a terminal launch is undone the same way as
a failed one. Since there is no hibernated task left to record it on, an agent that could not be
stopped is named in the reply instead. If an
Agent SDK driver cannot be stopped again, the row says so, and the next Resume stops that driver
before it launches anything.

**When Resume fails.** If the worktree is gone, the agent cannot reopen its conversation, or a
resumed terminal agent does not report that conversation within a minute (its new terminal
session is closed again), the task stays hibernated. Its Backlog row turns red and says why, and **Retry** tries
again. Nothing about the worktree, its changes or the conversation is touched by a failed attempt. A failed terminal Resume undoes its launch: it cancels a launch that has not
started the agent yet, or closes the new terminal session and waits up to ten seconds for the
agent it started to exit. If that terminal cannot be closed, or its agent is still running after
it closed, the row says so and records it. So does a launch that failed to open its terminal
after its agent may already have started: with no terminal to close, Retry refuses until that
agent has ended. Retry first closes it (or finds it gone) and refuses to
launch another agent while it may still be running, and the record is kept through any other
failure in between. A launch that never started its agent but whose terminal would not close is
recorded too: Retry closes that terminal again, and since no agent is in it, reopens the
conversation either way.

### What each agent can do is declared, not assumed

Claude Code, Codex and Pi are not the same product, and several features below reach
only the harnesses that support them. Rather than testing "is this Claude?" at each place,
every agent **declares** what it has: permission modes, skills, work queues, reasoning
effort controls, a command that clears its context, an MCP client. Absent is a first-class
answer.

That is why the differences you see are consistent rather than piecemeal. A Codex session detail
draws its permission picker using Codex's native `/permissions` menu, while
<kbd>⇧</kbd><kbd>Tab</kbd> still does nothing because Codex has no mode cycle to walk; its
work-queue drawer is available once that session's launch-scoped hooks have reported, so
[Foreman](foreman.md#foreman-auto-responder) can observe and drive it; and the
[skills catalog](skills-and-settings.md#skills) delivers enabled skills through a private
folder for each session Mission Control starts or resumes. Where the capability
*is* there the branch disappears entirely: a **reset** of a Codex checkout clears its
context with the same `/clear` a Claude one gets, because Codex declares that command too.

The declarations move as the harness does, and a capability is filled in only after it has
been pointed at a real install. Several of Codex's were `null` on the strength of a
plausible-sounding claim and turned out to be wrong when someone checked - it draws
readable option menus, its session file parses into conversation turns, it speaks
`/clear`, and it has a skills directory of its own. Each of those was one entry in a
record, and correcting it lit the feature up everywhere at once with no component and no
stylesheet touched.

The dashboard is declaration-driven too, down to the paint. An agent states its own
name, transcript byline and brand colour (`AGENT_IDENTITY`, `src/shared/agent.ts`), and
the stylesheet mentions no agent at all - the colour arrives as one `--agent-accent`
custom property, so a new harness colours its dot and its transcript byline with no CSS
written. Everywhere a sentence has to say *which* agents a feature reaches - the dispatch
form's agent picker, the skills rows, the auto-mode switch, the empty fleet - that list is
computed from the capability, never typed out.

Adding a third agent means filling that declaration in. The types make it impossible to
add one and quietly inherit Claude's answers, and nothing about it needs a component or a
stylesheet edited to show up. **Pi** (`@earendil-works/pi-coding-agent`) is that third
agent, added as the migration's acceptance test: it discovers, names, focuses and takes
typed input, all from declaration alone. Its session format parses as rich conversation,
but an operator-started process supplies no identity that can safely bind it to one file.
Mission Control-dispatched Pi sessions receive an exact native session id and can use
transcript-derived state; operator-started ones visibly degrade to no transcript. It disables
what it lacks in the open: no MCP client, no work queue without hooks, and no permission-mode
chip, because its `manual`/`auto`/`readonly` approval modes are its own vocabulary rather than
the ones the chip is built for. The spike and the interface couplings it surfaced are written
up in `todo/pi-harness.md`.

### Precise status (Claude hooks)

Passive discovery can tell a session is *alive*, but process discovery alone cannot
say whether the agent is actively working, sitting idle, or waiting on you. Claude
Code **hooks** close that gap: a tiny bridge reports each lifecycle event to the daemon
so every session detail shows a live, precise state and a one-line activity. Codex can also
confirm working and idle passively from explicit lifecycle markers in its rollout file;
its hook-only safeguards remain separate, as described below.

**1. Install** (idempotent - it merges into `settings.json` in place, rewriting
only the hook arrays it changes, so your other settings, your own hooks, and
even comments are preserved; re-running when nothing changed doesn't touch the
file):

```sh
npm run install-hooks
```

Expected output:

```
Wired Mission Control hooks into /Users/you/.claude/settings.json
  events: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Notification, Stop, SubagentStop, PreCompact, SessionEnd, SubagentStart
  shim:   /Users/you/.mission-control/bin/harness-hook
  script: /Users/you/workspace/mission-control/hooks/harness-hook.mjs
```

This writes a small shim, `~/.mission-control/bin/harness-hook`, that runs
`hooks/harness-hook.mjs` with this machine's `node`, and adds one `command` hook per
event to `~/.claude/settings.json` that runs the shim with the event name:

```
[ ! -x "$HOME/.mission-control/bin/harness-hook" ] || "$HOME/.mission-control/bin/harness-hook" Stop
```

The bridge is fast, writes nothing to stdout, swallows every error, and always exits 0,
so a hook never blocks or fails the agent even when the daemon is down.

The settings file names no machine-specific path, so it can be shared between machines
(a dotfiles repo, a symlink into one). Each machine runs the installer for its own shim,
and the second install finds nothing to change in the shared file. A machine that shares
the file without running Mission Control has no shim, and the guard makes each hook exit
0 there. The shim lives under your home directory even when `MISSION_HOME` points
elsewhere, because the command has to name it by the same path on every machine.
The desktop app's **Install Claude integrations…** still writes absolute paths, so do not
use it on a machine whose settings file is shared.

The paths the shim bakes are absolute, and chosen to outlive the machine changing under
them. The `node` it writes is a stable alias (e.g. `/opt/homebrew/bin/node`) rather
than the versioned directory `process.execPath` resolves to, which the next
`brew upgrade node` deletes. And it refuses to run from a checkout inside a
native or legacy transient worktree pool: pool slots are reclaimed, and every hook baked from one
then fails every event in every session on the machine with `MODULE_NOT_FOUND`.
Install from a durable clone, or pass `--force` to override; `--uninstall` is
always allowed, so an abandoned slot can still clean up after itself.

Which events those are, and what each one means for a session detail, belongs to the agent rather
than to the installer: both live on `HARNESSES.claude.hooks`
(`src/server/harness/claude/hooks.ts`), which this script and the packaged app's
**Install Claude integrations…** both read. Only the payload mapping - Claude's hook JSON
keys - is in the bridge itself; the transport under it
(`src/shared/hook-bridge.mjs`) names no agent. An agent that reports nothing declares
`hooks: null` instead, and its session surfaces are read passively, off discovery and whatever its
own session file says. Claude and Codex report hooks - Codex by a different route,
[below](#precise-status-for-codex-hooks-that-ride-on-the-dispatch). Pi declares
`hooks: null`; only a Mission Control-dispatched Pi has the exact transcript binding needed
for passive working/idle state.

**2. Start a new Claude Code session.** Claude reads hook config when a session
starts, so **sessions already running when you install won't report until you
restart them.** This is the #1 reason a busy agent is stuck on grey "running"
right after installing - the fix is simply a fresh session (or a full Claude
restart), not a code change.

**3. Verify.** In a new session, run anything; its session detail should flip from grey
**running** to blue **working** within ~1s. Or ask the daemon directly:

```sh
curl -s http://127.0.0.1:7317/api/sessions | grep -o '"instrumented":[a-z]*'
# "instrumented":true  while the session has fresh hook evidence
```

**Uninstall** (removes only our entries and this machine's shim, leaves your other hooks
intact):

```sh
npm run install-hooks -- --uninstall
```

This also clears any `mission-*` and `fleet-*` skill links out of **every declaring harness's
skills directory** - `~/.claude/skills`, `~/.agents/skills`, `~/.pi/agent/skills`, and
`~/.gemini/skills` - as a
dev-teardown convenience, so a checkout you're walking away from leaves nothing loaded. It
does not turn the feature off: the config still says the skills are on, so a daemon
started from this checkout re-creates them. To switch skills off for good, use the
master switch in Settings → Skills.

<details>
<summary>What it writes to <code>settings.json</code></summary>

Tool events (`PreToolUse`, `PostToolUse`) get a `"*"` matcher; the rest match
every invocation. Each command names only the shim, through `$HOME`, so the file is the
same on every machine:

```jsonc
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "*", "hooks": [
        { "type": "command",
          "command": "[ ! -x \"$HOME/.mission-control/bin/harness-hook\" ] || \"$HOME/.mission-control/bin/harness-hook\" PreToolUse" }
      ]}
    ],
    "Stop": [
      { "hooks": [
        { "type": "command",
          "command": "[ ! -x \"$HOME/.mission-control/bin/harness-hook\" ] || \"$HOME/.mission-control/bin/harness-hook\" Stop" }
      ]}
    ]
    // ...one group per event: SessionStart, UserPromptSubmit, PostToolUse,
    //    Notification, SubagentStop, PreCompact, SessionEnd, SubagentStart
  }
}
```

The shim holds this machine's paths (a durable alias for your `node`, and this repo):

```sh
#!/bin/sh
exec "/usr/local/bin/node" "/Users/you/workspace/ai-harness/hooks/harness-hook.mjs" "$@"
```

Each fired hook POSTs `{ agent, event, sessionId, cwd, env }` to
`http://127.0.0.1:7317/hooks/<event>` with the `~/.mission-control/token`. The daemon
binds it to the right session detail via the terminal pane env (`TMUX_PANE`,
`WEZTERM_PANE`, or `ITERM_SESSION_ID`) and maps the event to a state (see the table below). `agent` is what says
whose event vocabulary `event` is written in: a pane outlives the agent in it, so an
event is only ever applied to a session detail running the harness that sent it. It defaults to
`claude` when absent, since a bridge installed by an older checkout predates any other.

</details>

### Precise status for Codex (hooks that ride on the dispatch)

Codex reports too, and its ten events are declared on its own harness
(`src/server/harness/codex/hooks.ts`): `SessionStart`, `UserPromptSubmit`, `PreToolUse`,
`PostToolUse`, `PermissionRequest`, `Stop`, `PreCompact`, `PostCompact`, `SubagentStart`
and `SubagentStop`. `PermissionRequest` is the one worth naming: it is Claude's
`Notification` by another name, the single event that means *a human has to answer this*,
so it maps straight to amber **needs input** rather than being swept into the working
fallback. Nothing else fires while a session is parked on it, which is exactly when a session detail
must not read as busy.

**There is nothing to install, and that cuts both ways.** Claude's hooks are written once
into `~/.claude/settings.json` and every session on the machine reports from then on.
Codex's are **launch-scoped**: the dispatcher builds one `-c hooks.<Event>=[…]` override
per event, pointing at the bundled bridge (`dist/satellites/codex-hook.mjs`, overridable
with `MISSION_CODEX_HOOK`), and passes them on the command line. So a **dispatched** Codex
session is instrumented from its first breath, and a Codex session **you** started
yourself sends nothing but still reports confirmed **working** and **idle** states from
explicit lifecycle markers in its rollout file. That passive evidence is enough to place
the session in the right board column and lets the editable outbox wait for confirmed idle
before delivering a human message. It does not enable task handover, work queues, or other
safeguards that specifically require live hooks. If the bridge bundle is missing because
`npm run build` never ran, the launch drops the overrides and runs uninstrumented rather
than failing.

Those overrides ride with `--dangerously-bypass-hook-trust`, and never without them.
Codex would otherwise stop at a trust prompt for hooks the dashboard itself just injected,
and a dispatched session has no human at the keyboard to answer it. The flag is
process-wide for that one launch, so it also clears hook trust for anything the dispatched
checkout's *own* Codex config declares - which is why it is spent only on a **dispatch**,
a launch you asked for into a repo you picked, and never on a session you started
yourself or on one the app merely discovered.

### Status line (optional)

Claude Code runs your `statusLine` command on every terminal render and pipes it a payload
the hooks never carry: the live model, thinking level, context window, and your
subscription's rate-limit windows. Wrapping that command lets the daemon read it too:

```sh
npm run install-statusline             # installs the hooks above, and wraps the status line
npm run install-hooks -- --uninstall   # unwraps it again (restoring your own command)
```

The wrapper delegates to whatever status line you already had - recorded in
`~/.mission-control/statusline-inner`, or `ccstatusline` if you had none - and prints only
that command's output, so your terminal looks exactly as it did. It is never installed for
you: a plain `npm run install-hooks`, and the packaged app's integrations, leave
`statusLine` untouched.

It makes the model / thinking / context figures on the session details exact (without it they come
from a passive transcript read), and supplies the [cost telemetry](#cost-telemetry) plan
meters for terminal Claude sessions. Embedded Claude SDK sessions have no terminal status
line; they fetch the same account windows through the SDK instead. Reasoning effort needs
no status line on either path: Claude writes the level each turn ran under onto that turn's
own transcript record, which is where an embedded session's badge comes from - it never
types `/effort`, so no slash-command echo would ever say. For the passive context
meter, Mission Control uses the window Claude reports. When that is missing, an explicit
size marker such as `[200k]` wins. A bare Claude model ID defaults to a 1M-token estimate.

For a live **Agent SDK** session, click the model badge in the Console detail or Board card
to open a dropdown, just like the effort picker. Choose a model from that harness's shared
model catalog. The choice applies to this session only and survives a daemon restart;
it does not change dispatch defaults. Until the conversation reports the selected model,
the badge marks it **selected**, including while runtime metadata is absent. Claude's `[1m]`
context marker does not make an otherwise matching model pending. A response already underway
can still report its previous model; rebinding does not replace the saved selection.
Claude also retains an accepted model selection when authentication recovery replaces its
subprocess and resumes the conversation, instead of replaying the original launch model.
If the driver refuses the change, the dropdown shows the error and keeps the previous
selection. If saving an accepted change fails, Mission Control restores the previously saved model,
including after repeated failed attempts.
If restoration is also unavailable, the dropdown shows the accepted runtime choice and warns
that it was not saved and a restart may revert it. Retry that selection to save it, including
after closing and reopening the dropdown.
Terminal sessions and stopped sessions keep a read-only model badge.

Codex's observed model and effort come from the newest turn in its rollout, even when
large tool output pushes that record out of the live tail. Polling retains verified turn
evidence for both terminal and SDK sessions and scans backwards across missed output after
a restart or a gap between reads. If the latest turn cannot be established within the bounded
16 MiB scan, its model remains unconfirmed rather than reverting to an older model from the log's
beginning. This observation never changes the model configured for future turns.
Before reusing a turn across file growth, the reader rechecks that turn's source record so
an in-place rewrite cannot retain a model from the replaced record. A stale explicit rollout
path falls back to discovery for the current session, with the usual lookup cache and retry delay.

When Mission Control can safely read and write the live session, its thinking badge is
also a picker: click it to see the effort levels Mission Control can safely apply to the
selected model and choose one for that session. A successful change uses the harness's
native session-only control; it never changes that harness session detail's **Effort** select in
**Settings → Harnesses** or what future sessions start with. Until the current model and
effort have a trustworthy passive baseline, or when the session cannot be written to at
all, the badge stays read-only. An embedded session has no pane and is still writable: its
driver applies the level directly. The same picker appears in Console detail and on Board
tiles.

#### Levels that apply on the next turn

Not every harness can move a conversation it is already having. Claude changes the running
conversation, so its badge simply reads the new level. **An embedded Codex session applies
reasoning effort when it STARTS a turn**, and a turn already under way cannot be moved onto
a new level - so a level chosen there takes effect on the next turn.

The badge says so rather than pretending either way. It reads `medium → high` with a
**next turn** tag and a dashed outline, meaning the conversation is running `medium` and
`high` is set for the turn after this one; the picker repeats the sentence above its
options. Two consequences are worth knowing:

- **A reply you send while the badge is pending joins the turn that is running**, and that
  turn keeps its old level. Wait for the session to go idle if you want the new level to
  apply to what you are about to ask for.
- **Nothing about the badge reverts on its own.** It stays pending until the session
  actually starts a turn, however long that takes and however often the rest of the session detail
  refreshes. When that turn starts, the badge settles on whatever the session really ran -
  normally the level you chose, or, if something else changed it in the meantime (a
  `/model` in a terminal on the same conversation, say), on that instead.

Changing your mind while a level is pending is a normal change: pick the level the
conversation is currently running and the pending one is dropped, so the next turn stays
where it is. Changing the model, clearing the context, or the session rebinding to a new
conversation all drop a pending level too - it was a promise about a conversation that no
longer applies. A pending level is not remembered across a daemon restart; the level itself
is (it is stored with the embedded session and re-asserted on the next turn), so the badge
settles as soon as that turn runs.

### Session status colors

Each session detail's status badge and its left edge stripe encode the session's state:

| Color | State | Meaning |
|-------|-------|---------|
| 🔵 blue | **working** | agent is actively running a prompt or tool |
| 🟢 green | **idle** | alive, waiting at an idle prompt |
| 🟠 amber | **needs input / needs review** | the agent (or a review item) is blocked on you |
| 🟠 amber | **needs an answer** | the session is parked on an [option menu](#answer-a-sessions-menu-from-the-dashboard) |
| ⚪ grey | **running** | alive, but precise state unknown - hooks aren't reporting |
| ⚫ dim | **exited** | the process is gone |

Blue / green needs a trustworthy lifecycle source: the [Claude
hooks](#precise-status-claude-hooks) you install once, the [Codex
hooks](#precise-status-for-codex-hooks-that-ride-on-the-dispatch) that ride on a dispatch,
or an exactly bound passive transcript such as a Mission Control-dispatched Pi session.
Without one, a session detail shows grey **running** - with one exception: **needs an answer** is read
off the terminal itself, so a session sitting on a menu goes amber whether or not it's
instrumented. That exception is the point: an uninstrumented session waiting on a
permission prompt is the most blocked thing on the board, and it used to report as grey
running forever. **Needs input / needs review** still comes from hooks or a review item.
The small colored dot next to each title is *not* a status - it's the brand color the agent
declares for itself (terracotta for Claude Code, green for Codex, blue for Pi).

Claude and Codex sessions carry a **permission mode** chip. Claude offers `manual`, `accept
edits`, or `plan` on the standard cycle, plus `bypass` / `auto` / `don't ask` for sessions
that enable them; <kbd>⇧</kbd><kbd>Tab</kbd> still cycles those modes. Codex offers its
native **Ask for approval**, **Approve for me**, **Full Access**, and **Read Only** profiles
through `/permissions`.
Clicking either chip opens the same dashboard picker and drives the harness's own control.
Like the thinking badge, it appears in Console detail and on Board tiles, so
triaging from the board does not mean opening a session to change its permissions. In
**Console detail it leads the header's runtime cluster** - mode, model, context, cost -
rather than sitting in the pane's footer: the posture governs the session, while the three
readings beside it are consequences of running under it. Before
Codex writes its first observable mode, the neutral `permissions` chip still opens the
picker. When the pane cannot be written the chip stays read-only.

### Background sub-agents

A session can launch sub-agents: Claude through its Agent tool, Codex through its
collaboration tools. One launched in the background keeps running after the parent's turn ends, so the parent can read as idle while
agents are still reading, editing and spending tokens under it. The board shows them beneath
the parent's card (see [the board](ui.md#layout-console-or-board-in-settings)), the parent's
conversation docks them in a tray above its reply box with a **Jump to launch** link per agent
(see [Background agents in a conversation](ui.md#background-agents-in-a-conversation)), and the
parent's activity line reads **idle · N agents still running**. That is the default treatment;
**Settings → Display → Board card → Background sub-agents → Chip and popover** shows the same
summary as a chip on the card and an **Agents** tab on the conversation rail instead (see
[Chip and popover](ui.md#chip-and-popover)).

Each source reduces its own sub-agent signal into one bounded summary on the session,
`Session.subagents`. An SDK driver sends it to the daemon whole as an `SdkEvent` of kind
`subagents`; a terminal session's comes from its hooks (below). `Registry.setSubagents` is its
only writer and it rides the existing `session_upsert`.
It is live state, rebuilt from the agent's stream: nothing is written to SQLite, a session
registered again starts without it, and a Claude process that is replaced starts from an empty
set. The summary lists at most twelve agents, running first and then the newest finished;
older finished ones fold into a count. Because running agents come first, a list with any
finished agent in it holds every running one. Only a list of twelve running agents can be cut
short, and `subagentCounts` reports that as `atLeast`, so every surface writes the count as
**12+** instead of understating it.

For a Claude Agent SDK session the source is the CLI's task stream. `background_tasks_changed`
is the full live set and decides who is running; an agent that leaves it without reporting an
end is shown as stopped. `task_started`, `task_progress`, `task_updated` and
`task_notification` add the type, description, tool and token counts, last tool, summary and
how it ended. Only `local_agent` tasks count: shells, MCP tasks, monitors, workflows, a
backgrounded main session and anything flagged `ambient` are left out. The flag counts
whichever frame carries it: a run marked ambient by its start or by the live set stays hidden
even when a later frame about the same run omits the field. The flag belongs to the run, so a
new run of the same agent starts unclassified.

A resumed agent keeps its task id. When the CLI reports run ids it also gets a new run id, but
any frame, the live set included, may omit one. The run ids a task has had are remembered for
the life of the CLI process, including after it leaves the live set and rejoins, and the rules
below read them:

- **What opens a run.** A run is new when the task reports an id it has not had before that
  differs from the current run's id. If the current run has no id, a newly reported id is taken
  as that run's own. Without run ids, a live set that names again an agent it had dropped opens
  a new run. A new run starts a fresh row with nothing carried over. Once a live set has been
  seen, a start counts only if the set names the agent, and it is refused when the set lists a
  different run for it or when it names a run the task already had. An agent that has ended
  then comes back only for a new run, so a repeated start without a run id does not revive it.
  A CLI that sends no live set is read from its start and update frames, by `is_backgrounded`.
- **What a progress, update or end frame can change.** These frames never open a run. One that
  names a run other than the run being shown, or a run the task already had, is a late frame and
  changes nothing. The second check covers a shown run that has no id of its own.

A foreground agent
counts only once it is moved to the background. Finished agents fold on the next turn you
send, not on a turn the agent starts for itself, because a finished agent's notification can
start one. A change to who is running or how one ended reaches the board at once; a change
that moves only counters is sent at most once every five seconds per session.

Each agent's `launchTurnId` is the id of the parent's tool call that launched it (Claude's
`tool_use` id), not a transcript record id: the SDK stream and the transcript file do not share
record ids, and the call id is the one both carry. The transcript reader keeps that id on each
`ToolCall`, and the browser finds the turn that made the call among the turns it has loaded,
paging older ones in when it is not there yet. An agent whose `launchTurnId` is null is found
by identity too. Claude Code answers an `Agent` call that went to the background with a tool
result naming the agent (`agentId`, in the result text and in the record's `toolUseResult`),
and that id is the task id the SDK reports, so `SubagentEntry.id`. The browser asks
`GET /api/sessions/:id/subagents/:agentId/launch`, and the harness's
`TranscriptSpec.subagentLaunch` reads the transcript FILE for the result naming that agent and
returns its `tool_use_id`; the browser then searches for that call id like any other. The read
is asynchronous and incremental: each file's launch results are indexed in awaited chunks, so a
long resident's transcript never holds the daemon's event loop, and a later lookup reads only
what was appended since. A file that shrinks, is replaced, or is rewritten in place (its last
indexed bytes changed, checked only when the file changed) is indexed again, and at most 32
files' indexes are kept. The file answers rather than the turns the browser holds because the
call and its result are written apart, so a live conversation receives them in separate appends
and paging can split them, while the file holds both once the result is written. Until then the
file names no call for the agent: the route answers `{ toolUseId: null }`, the link reports the
launch as not in the transcript, and a later click asks again. A description is never used to claim
a launch: agents can share one, and a folded agent's call stays behind. No page count limits a
search; it ends at the start, on a failed page, or when a page arrives without moving the
paging cursor back. A page that moves it while adding no turn, such as a stretch of pure tool
output, is progress and the search continues.

Claude and Codex terminal sessions have no driver, so their sub-agents are read from their
hooks, and only for the terminal runtime: an SDK session's hooks fire too, and are ignored
because its driver already owns the summary. Which events count, end or list an agent is
documented once, in
[Background sub-agents from terminal hooks](harnesses-and-terminals.md#background-sub-agents-from-terminal-hooks).
What a session shows as a result:

- A terminal row carries the agent's type, the launch description when Claude sent one, its
  state and elapsed time. Hooks carry no tool or token counters and no last tool, so those are
  left out, and `launchTurnId` stays null.
- Finished agents fold on the operator's next prompt, and the list starts again when the agent
  process starts or resumes.
- The state lives in memory, so a daemon restart forgets it, and a discovery sweep carries the
  summary forward because discovery itself cannot see sub-agents. What comes back after a
  restart differs by harness. A Claude session's next `Stop` lists the in-flight background
  tasks, so its still-running agents reappear then. Codex hooks carry no such list: a child that
  started before the restart is not shown again, and only children started afterwards appear.

Claude hooks installed before `SubagentStart` was added do not run for it until they are
installed again. Settings > Setup shows a **Claude Code hook events** row naming the missing
event, with an **Install** button in the desktop app; see [setup.md](setup.md#run-mission-control).

A Claude sub-agent's own activity cannot restart its parent. The two channels it arrives on are
handled separately:

- **The SDK stream.** A frame carrying `parent_tool_use_id` belongs to a sub-agent. While the
  parent's own turn is running, it updates the parent's activity line, since the session is
  working on that sub-agent's behalf, but it never opens a turn of its own. Once the parent's
  turn has ended, such a frame is dropped, so it cannot re-open a finished turn or flip an idle
  parent back to working.
- **Hooks.** A hook Claude raised inside a sub-agent carries `agent_id`; the bridge forwards it
  as `HookIngest.agentId`, and the daemon then leaves the parent's state, activity line and work
  cycle as they were, in the moment and in the hook reading that later discovery sweeps replay.
  SDK sessions run the machine's installed hooks too, so this matters for both runtimes.

For Codex terminal hooks the guard is narrower. The Codex bridge forwards `agent_id` only on `SubagentStart`
and `SubagentStop`, so a Codex child starting or stopping never re-arms an idle parent. Any other
hook Codex raises for a child carries no forwarded id, and reaches the parent as it did before
sub-agents were tracked.

### Open a terminal, or the agent's own CLI, on a session

Above every conversation sits the worktree that session is working in, and two buttons.

**Terminal** opens your login shell (`$SHELL`, else `/bin/sh`) in that worktree. Its menu
lists the five registered backends - **tmux**, **cmux**, **WezTerm**, **Ghostty**, and **iTerm2** - and
reports which this machine can use. An unavailable backend stays listed with a **sentence**
saying why, because "not installed" and "installed, but nothing here can show its windows"
are different things to go and fix. tmux is the second of those: `tmux new-session` opens
**detached**, so its row is enabled only when an emulator is present to raise it, and then
says which one it will use. A button that reported success and put nothing on screen would
be worse than no button.

The **agent button** puts you on that conversation. Its shape follows what is safe: it is a
plain button when a live pane can be focused, and otherwise opens the same terminal chooser
as **Terminal** so you can pick where the resumed CLI appears.

Its behavior changes with the session:

- The session **already runs in a terminal** - it has a pane. Then the button has no menu
  at all; it takes you to that terminal. Opening a second `--resume` beside a live pane would
  put two agent processes on one conversation file, which no harness arbitrates.
- The session is [embedded](#session-runtimes-terminal-or-the-agent-sdk). **Continue in
  terminal** opens the chooser, stops the live driver, then reopens that exact conversation
  through the existing handoff lifecycle in the backend you selected.
- The agent has **exited**, but its checkout and conversation id survive. Its old pane
  handles are stale, so the chooser resumes the CLI in the selected backend. The daemon
  claims that resume exclusively and transfers any active task and terminal-resource
  ownership before the replacement session appears.

A session whose checkout the daemon could not read renders **Terminal** disabled with the
reason. A handoff or resume is disabled until it has both a checkout and a conversation id;
a live pane remains focusable without either. If the harness cannot resume the conversation,
the disabled agent button says so.

This appears on **every layout that shows a conversation** - Console detail and the Board's
drilled-in pane - because it lives in the shared conversation panel.

### Answer a session's menu from the dashboard

You can approve or deny permission prompts directly in the **Attention Inbox**.
Session detail also shows the controls unless the request is **operator-only**.
For those requests, the controls appear only in the inbox and the conversation has no
approval buttons.

When a session pauses for a permission prompt, an `AskUserQuestion` clarification, a plan
decision or a folder-trust check, each single-choice option appears as a **button** below
the question, with its description underneath. Click a button to send your choice to the
session.

A **multi-select** `AskUserQuestion` renders as **checkboxes with a Submit button** instead,
because it is a form rather than a menu: in the terminal, Enter on one of its rows only
ticks that row's box, and nothing reaches Claude until its `✔ Submit` tab is confirmed. Tick
any number of rows, press **Submit answers**, and the daemon ticks what differs and walks
Claude's own submit path. If Claude has further questions, the next one takes the session detail's
place and you answer it the same way; if its review tab reports a question still unanswered,
the form is left up rather than sent half-filled.

**An answered question stays in the conversation.** The original pull request includes a
runtime capture of the form and the entry it leaves. Submitting an `AskUserQuestion` form on
an Agent SDK session writes the same gold entry a review answer writes - the questions
replayed with every option they offered, the ones you took marked, and any custom answer you
typed - placed at the point in time you answered. Permission prompts, plan approvals and
trust checks write nothing: an auto-mode session answers dozens of those an hour, none of
them chose between anything, and the next turn says what happened anyway. Foreman's answers
are recorded as Foreman's and stay out of your conversation, where they are already
[its own entry](foreman.md#foreman-auto-responder).

Without it the answer had nowhere to go. It reaches the agent by resolving the callback its
turn is blocked on, and the only trace in the transcript is a turn that is purely a tool
result - which every harness parser drops as machine noise. So the log showed the question as
a grey `AskUserQuestion` chip, then a silence, then the agent acting on a decision the reader
could not see, while the identical question asked over the review channel left a permanent
record.

This works for **Codex sessions too**, and that matters most for the ones nothing
instruments: Codex's hooks [ride on a
dispatch](#precise-status-for-codex-hooks-that-ride-on-the-dispatch), so for a Codex
session you started yourself a menu read off the pane is the *only* evidence Mission
Control can have that it has stopped and is waiting for someone. Its command-approval
prompt, its directory-trust check and its update prompt all render as buttons exactly like
Claude's. Each agent declares how its own screen reads (`harness.tui`), which is what lets
one grammar serve both - they differ, it turns out, by a single cursor glyph.

The menu is read straight off the pane on the same ~1.5s sweep that reads the permission
mode, so it needs **no hooks** and costs no extra work - and it clears the moment the menu
does. On a menu the session detail also marks the row the terminal's own cursor is on, so this view
and a tab open on the same session never disagree about what Enter would do. A dialog whose
pane stops being readable - the window closed, the tmux server restarted - clears within a
few sweeps rather than lingering as rows nothing can reach.

**The reply box is closed while a menu is up**, deliberately. A dialog isn't a text box: it
discards typed characters, and the Enter that follows confirms whichever row was already
highlighted. The outbox rechecks for a dialog at the terminal write boundary, so a queued
reply waits if a menu appears after the session detail's last refresh - and says so, in the
held wording under [Session runtimes](#session-runtimes-terminal-or-the-agent-sdk). The buttons are the only way to
answer one.

Because the session detail's copy of the menu is up to one sweep old, a click sends back the **label**
you were shown and the daemon re-reads the pane before pressing anything: if the screen has
moved on - the menu closed, the rows repainted, [Foreman](foreman.md#foreman-auto-responder) got there
first - the click is **refused and nothing is pressed** rather than landing on the wrong row.
That also makes racing Foreman safe, which is why every menu is offered rather than waiting
tens of seconds to see whether Foreman handles it.

### Scrolling a pane back pauses writes into it

Scroll a session's **tmux** pane back and tmux puts it in **copy-mode**, where it routes
every keystroke to itself: `send-keys` and `paste-buffer` both report success while the
agent receives nothing. So the daemon reads the pane's mode before it types and **refuses**
the write instead, naming the mode - a reply, a menu click, a
<kbd>⇧</kbd><kbd>Tab</kbd>, a queued item and a skills reload all wait rather than
vanishing. It refuses rather than dropping you out of copy-mode, because a pane in it is a
person reading their own scrollback. Leave it (<kbd>q</kbd>, or scroll back to the bottom)
and the write goes through on the next attempt; Foreman retries a parked queue item on its
own, and doesn't spend one of that item's delivery attempts on you.

The one case that isn't a clean no-op is scrolling *while* an item is being delivered: the
prompt is pasted, then the Enter that submits it is swallowed. The text is sitting in the
composer unsubmitted, and the error says exactly that - leave copy-mode and press
<kbd>Enter</kbd> yourself rather than re-sending, which would paste a second copy.

### Writing a longer message

The reply box is two lines tall, which is the right shape for a reply and the wrong one for
a correction with three numbered points, a spec, or a pasted stack trace with a question
around it. <kbd>⌃</kbd><kbd>G</kbd>, from inside the box, opens what you have written in a
full-size editor with room to read it.

**It never sends.** <kbd>⌘</kbd><kbd>Enter</kbd> - or <kbd>⌃</kbd><kbd>Enter</kbd>, on a
keyboard with no Command key - puts the text back in the reply box, unsent, with the cursor
at the end, so the message you spent time on is still a draft you read over and deliver
yourself, with the ordinary <kbd>Enter</kbd>, when you mean to.
<kbd>Enter</kbd> inside the editor is a newline, which is the whole reason it commits on a
chord. <kbd>Esc</kbd> or **Cancel** closes it and leaves the reply box holding exactly what
it had. Press <kbd>⌃</kbd><kbd>G</kbd> again to keep working on the staged text.

The keys are printed beside the box in the **terminal** rendering, which is the one with a
prompt line to carry them. The chat rendering keeps its placeholder and no legend, because a
legend there either takes width off the reply box or height off the transcript; look the
chord up in **Settings → Keyboard** if you read conversations as chat. Attachments stay on
the composer either way: the editor is text, and images you had dropped survive it untouched.

The chord is rebindable in **Settings → Keyboard**, with one constraint no other shortcut
has. This is the only action that fires while the cursor is already in a text field, so its
key has to be one a message could never contain: a <kbd>⌘</kbd> or <kbd>⌃</kbd>
combination, or a function key. The editor refuses a bare letter and says why, rather than
accepting a binding that would open a dialog every time you typed that letter. It also
refuses the text-editing commands, and <kbd>⌃</kbd><kbd>⌥</kbd> combinations, which are how
Windows and Linux report <kbd>AltGr</kbd> and type a character on many layouts. The editing
set is larger under <kbd>⌃</kbd> than under <kbd>⌘</kbd>: both cover copy, paste, cut, select
all, undo and redo, and <kbd>⌃</kbd> also covers the caret and deletion commands macOS text
fields inherit from emacs (<kbd>⌃</kbd><kbd>E</kbd>, <kbd>⌃</kbd><kbd>K</kbd>,
<kbd>⌃</kbd><kbd>H</kbd>, <kbd>⌃</kbd><kbd>B</kbd>, <kbd>⌃</kbd><kbd>F</kbd> among them).

### Reading a session's whole conversation

The Conversation tab opens on the session's **recent** turns, and scrolls back through the
rest on demand. A session detail open reads a bounded tail rather than the file - a long session's
transcript runs to tens of megabytes, most of it tool output - so the panel is quick to
open whatever the session has been doing.

Every dated row carries its local clock time on the speaker's line, pinned to the right
edge of the log - **You** on the left, **9:42 AM** on the right - so the times read as one
column instead of landing wherever each speaker's name happens to end. The message itself
still runs the full width beneath, so the clock costs the conversation no measure. Hover a
time for the complete local instant with weekday, date, seconds, and timezone; the date is
there rather than on every row, where it would repeat unchanged down a whole session. A
transcript record with no timestamp shows none rather than inventing one; a folded run of
tool calls shows when that run began. Inline Foreman entries use the same absolute clock,
while the Foreman history drawer keeps its relative age. The original pull request includes a
runtime capture of the rendered layout.

Four voices share the log, told apart by colour rather than by label alone: the agent's turns
in its own harness accent, your typed replies in blue, Foreman's entries in purple, and - in
gold - the answers you gave its questions, whether it asked through the
[review channel](#review-channel-mcp) or through its
[own question form](#answer-a-sessions-menu-from-the-dashboard). The gold entries are
not transcript turns; like Foreman's, they happened beside the conversation and are placed by
when they happened, so an agent that blocked on a question for an hour shows your answer
after the hour of work, not before it. The original pull request includes a runtime capture of
how the four read against each other.

A fifth voice appears only when another session is
[controlling this one](#let-a-session-steer-other-sessions): a message it sends is drawn in pink, under a
**Delegated session** tag followed by **from** and the sending session's name, whenever Mission
Control can tell which turn that message produced. The terminal rendering names the sender on the
shell host, as `<session-name>@session`. Hover the sender for its session id. When it cannot
tell - identical words sent by you, Foreman or a second controlling session while the first is
still on its way, so either turn could have arrived first - the message is left unlabelled
rather than credited to the wrong sender, and it then reads like an ordinary turn. See
[Let a session steer other sessions](#let-a-session-steer-other-sessions) for the exact cases.

A message you typed on the phone or on claude.ai/code into a [Remote Control](#remote-control)
session is still your voice: it stays under "you", drawn in the Remote Control cyan with a
**via Remote Control (Android)** tag naming the device, and `you@claude.ai` on the terminal
rendering's shell host.

A message you sent with a [plugin](plugins.md#what-a-plugin-can-change) is your voice too. It stays under "you" with a
**Sent with Acme Board** tag, from the moment it waits its turn, and counts as your own words everywhere. When the
same words were also sent another way while the first were on their way, the tag is left out rather than guessed.

What the CLI writes into the conversation on its own behalf is not one of those voices and
never reaches the dashboard: the note it leaves in place of a pasted image, the payload it
attaches when a skill loads, its own resume nudge. The CLI marks those records as its own
in the transcript file, and the daemon's transcript reader drops them on that marker as it
parses - so they are gone before the conversation is sent, and no browser has to decide
anything about their wording. They had no author the daemon could attribute, so they used
to arrive wearing your byline, which made the conversation claim you had typed
`[Image: original 2360x12932…]` or *Continue from where you left off.*

#### The first turn of a dispatched session shows your request, not the whole launch prompt

When Mission Control dispatches a task, the prompt it hands the agent is more than what you
typed: it composes your request with several pieces of platform-owned context, which
[dispatching an agent](dispatch-and-backlog.md) itemizes because it owns that composition.
The agent needs all of it. You do not want to read it every time you open a card, and for a
plan or scout task it is long enough to bury the reply underneath it.

So the conversation shows **only your task request** as that first turn. Nothing is deleted
and nothing is withheld:

- the agent received the complete composed prompt, exactly as it always did;
- the harness's own transcript file still holds that turn in full, byte for byte;
- every server-side reader still sees the full text - Foreman triage, Workflow evidence,
  the Scout archive, review windows, and retro worthiness;
- `GET /api/sessions/:id/transcript` serves the full turn, so an export or an audit is
  unaffected.

[Goal](#goal) is the one reader that treats the launch as a single event rather than as text
to read twice. A managed launch reaches it by two doors - the driver acknowledging your
request, and the harness prompt hook reporting the composed prompt that was built from it -
and it counts whichever arrives first. On a dispatch that is the driver, so your request is
what enters the reconciliation queue and the platform's own contract sections do not arrive
behind it as though you had amended yourself. The refiner's conversation window still reads
the transcript, so nothing about the turn is hidden from the model that derives the sentence.

The substitution is a display projection, applied in the browser and applied once, so the
Chat rendering, the Terminal rendering,
[find-in-conversation](#find-in-a-conversation) and the
[Yours rail](#the-rail-beside-the-conversation) all agree - the hidden text is not quietly
searchable from one of them.

It applies **only** to the turn that started a conversation Mission Control launched. It is
never applied to:

- a task assigned into a session that was already running - that turn is a message in an
  ongoing conversation, and it renders in full;
- anything you type yourself, including a follow-up whose wording resembles the launch;
- a Foreman entry or a Workflow repair instruction;
- an empty resume;
- a session Mission Control merely discovered rather than launched;
- the conversation after a `/clear`, which is a new conversation with no launch turn;
- any transcript recorded before this behavior shipped. There is no backfill and no
  guessing which historical turn was a launch instruction, so an older session reads
  exactly as it did before.

If a launch has no distinct request of yours to show, the turn is left out of the visible
log rather than rendered as platform instructions or replaced with invented prose.

It also applies to **one** turn, not to every turn that happens to carry the same text. The
first time the conversation is read, the launch turn is pinned by its own transcript id; if the
identical prompt arrives again later - a delivery Mission Control retried, or automation
resending it - that later turn is a real message and renders in full.

Scroll to the top of the log and the page above loads automatically, then the page above
that, back to the session's first turn. **Load older messages** does the same on click,
for when you would rather not scroll. Nothing appears once you reach the beginning: a
short session shows no control at all.

What you have scrolled back to is kept for recently viewed sessions, so switching to the
Diff tab and back or moving between sessions usually returns you to
the history you had - not to the tail again. The cache lasts for the browser tab; an
evicted entry can always be fetched again by scrolling up.

A dropped connection or a daemon restart costs you nothing either: the panel reconnects
by telling the daemon how far it already has, and gets back only the turns written while
it was away. Your place in the conversation does not move. It starts over from the recent
turns in two cases only - the transcript was cleared or replaced under it (a `/clear`), or
the agent wrote more than a reconnect can honestly be said to have missed. Both are the
honest answer rather than a continuation with an invisible hole in it, and scrolling up
re-reads whatever was dropped.

In both Chat and Terminal, the composer prompt reads `mission (s) >` with the operator's
resolved **Send message** binding in parentheses. Rebinding that action changes both
prompts too, and an unset action leaves the parentheses out rather than teaching a key
that no longer works.

### Reading a conversation as a terminal

A conversation can be drawn two ways. **Terminal**, the default, draws the conversation as
one stream, the way the session actually ran. **Chat** draws a byline per speaker, prose in
bubbles, and tool calls as grey chips. In Terminal:

- what you sent is a prompt line, `you@mission ~/repo ❯ ...`, naming whoever typed it - a
  turn Foreman sent reads `foreman@mission`, never as though you asked for it. Foreman's
  purple node, host and bounded message panel carry the same provenance as its chat entry;
  a completion review also separates its original request, findings, suggested fixes and
  safety note so the actionable part is scannable without leaving the terminal stream;
- what the agent said is a block of stdout under a `claude / stdout` header;
- a run of back-to-back tool calls folds into one record - *claude executed 3 commands* -
  which opens to the literal commands and paths, rather than becoming rows in the log;
- above it a titlebar names the window, the agent, and the tty the session is on (or its
  runtime, for a session with no terminal), with an indicator that says whether the
  dashboard is attached to the transcript right now;
- below it a status line carries the session's run state, its pid, its branch, how much of
  the context window it has used, and the shortcuts for reaching its terminal, its diff,
  and completing or killing it.

The shortcut row prints only keys that do something on **this** session, in your own
bindings: a session running in a pane is offered `focus`, a driver-run one `terminal`
(Shift+T), and a session with no checkout is not offered `diff`, because there is nothing
to compare. `complete` is always offered on a live session even without a task, since the
chord opens the same dialog either way and that dialog is what explains there is nothing to
mark done. A finished session is offered nothing, because there is nothing left to do to
it. The row disappears entirely if you have turned keyboard hints off, since teaching the
chords is all it does.

Everything else is unchanged, because it is the same panel: the same box replies, the same
attachments drop onto it, find works the same way, the Activity and Yours rail is still
beside it, [the step the current turn is on](#the-step-the-current-turn-is-on) is still the
last thing in the log - drawn as the stream's own last entry, spine and all - and Foreman's
decisions and your review answers still appear in place. Only the drawing differs.

The status line says nothing it cannot prove. A session that reports no pid shows no pid
rather than `pid 0`; a session off a checkout shows no branch; a context share appears once
a harness has reported one. The folded record is held to the same rule as the Observed
activity rail below: it lists the calls the transcript recorded, and claims no result,
no exit code and no duration for any of them. Where it shows an elapsed time, that is the
span between the run's first and last recorded turn, and its tooltip says so.

**Settings → Display → Conversation** chooses the default for every session. Any single
conversation can choose **Chat** or **Terminal** from the **Conversation view** icon menu
in the detail's tab strip in Console and Board, where it appears only while the
Conversation tab is the one you are reading. It
wins over that default for that session until you close the tab - so one agent can be
read as a chat log while the rest stay in the terminal stream. Nothing about the
per-session choice is stored; a reload starts over from the default.

### The step the current turn is on

While a session is working, the last row of the log is not a turn: it is one dimmed line
carrying the agent's own report of what it is doing this second - `running Bash` - behind a
turning marker. The next real turn replaces it, the way a typing indicator is replaced by
the message it promised.

It is drawn only while there is something to report. `activity` is written on every
lifecycle event rather than only the busy ones, so a settled session's copy of it is a
status word (`idle`, `ended (logout)`) that the state badge already carries - and a session
whose hook channel has gone quiet holds whatever it last saw, which is a claim about the
present sourced from an hour ago. Neither draws a row. A session with queued messages shows
the row **above** them: a queued message has not been delivered yet, so the step running now
comes first.

The line is held to one line and clipped, with the full text on hover. That is a
requirement rather than a preference - the log follows its tail only while you are near the
bottom of it, and a row free to wrap would push you out of that window and quietly stop the
conversation following itself. A change to the reported step leaves a reader at the bottom
of the log still at the bottom of it.

**The row carries a clock.** At its right edge is how long the current turn has been running,
counted from the prompt that started it - yours, Foreman's or a workflow's - and ticking once a
second: `42s`, `2m 14s`, `1h 03m`. A spinner says only that something is happening; the clock
says for how long, which is what lets you judge at a glance whether a step has run longer than
it should. The clock is part of the row and cannot be switched off. When a turn has run long enough that
its prompt is no longer in the loaded part of the log, the row draws no clock rather than a
smaller, wrong one.

**Two more marks are on by default**, under **Settings → Display → Session display → Working
indicator**. Uncheck either to drop it; with neither checked the conversation shows only the
row and its clock. The panel's preview shows each one as you check or uncheck it:

- **Pin the working row** keeps the row on the bottom edge of the log while you scroll back
  through the conversation. At the bottom of the log nothing changes - it is still the last
  line - but read a few turns back and the row stays in view instead of leaving with the tail.
- **Reply box progress bar** runs a thin moving bar along the top edge of the reply box (the
  prompt line, in the terminal drawing) while the session is working. It is readable at a
  glance without reading anything, and with reduced motion it holds still as a steady line.

Both appear and disappear with the row itself, so neither can say a session is working after
the row has stopped saying it.

**In the Console detail this replaced a band above the transcript.** The line used to sit in
fixed chrome at the top of the pane, where it cost the conversation its height whether or
not anything was running and described the present at the end of the pane furthest from
where the present arrives.

### The rail beside the conversation

A rail sits to the right of the transcript under two tabs: **Activity**, which lists the
tool calls recorded in the conversation, and **Yours**, which indexes the messages you
sent. It shares its column with find - while find is open its results own the space
([below](#find-in-a-conversation)), and closing find gives the rail back on the tab you
left it on.

To give its width back to the transcript, press **»** in the rail's header. The rail folds to
a thin strip on the right edge that still names the tab that is up and its count; click
anywhere on the strip to open it again. The fold is the same in the chat and terminal
renderings - in the terminal one the key legend under the rail moves beside **Send** while it
is folded - and it is remembered per machine, so it holds across sessions and restarts. Find
still opens its results in a full column while the rail is folded. On a narrow conversation,
where the rail is already a single row (below), there is nothing to fold and the control is
not shown.

#### Activity

Not to be confused with the row above, which is a different feature with a different
source: **Activity** is derived from the transcript and claims nothing about what
is running, while the in-progress row is the session's live self-report about exactly that.
One says what was recorded, the other says what is happening.

The **Activity** tab lists the tool
invocations recorded in it - the time each appeared, the tool, and what it was invoked on
(`bash ls`, `read styles.css`), through the same projection the inline tool chips use, so
the two can never disagree. It answers "what actions has this agent attempted?" at a
glance, without scrolling a long conversation for the grey chips - including calls made
mid-paragraph on turns that are mostly prose, which the log does not fold into a tool run.

The name is the contract: each row means an invocation was **observed in the loaded
transcript**, nothing more. The rail is not a process monitor and does not claim results -
no running, succeeded, or failed, no durations, no output. The transcript records that a
call was made; whether it finished or how it went is not something the record can prove,
so the rail does not say it. Its window is the transcript's too: what you have loaded is
what it lists, so scrolling back through older turns adds their invocations, and a session
whose transcript cannot be resolved shows none rather than inventing any.

On a narrow conversation the rail collapses to a single row under the log - the transcript
keeps its reading width and height - and opens on a click when you want the list. The tabs
stay on that row while it is shut, so choosing one is never blocked behind opening it
first, and choosing one opens it.

#### Yours

**Yours** answers a different question: *what did I actually ask for?* It lists the
messages you sent, newest last, with the time and the first two lines of each. Clicking one
takes the transcript to that turn, which flashes where it landed. The row you picked stays
marked in the rail; the flash on the turn fades, because it answers "you were taken here"
rather than saying the message is in some state.

It is an **index, not a filter**. Nothing is removed from the conversation - the agent's
replies, its tool runs and everything else stay exactly where they were, which is the
point: in a supervised session your messages are a few percent of the turns, so what sits
*between* two of them is most of what happened. Jumping to one of your messages lands you
in that context rather than replacing it.

**Turns you did not type are listed too, dimmed and below yours, each naming its author.**
Much of the `user` side of a supervised session is not the operator: Foreman delivers work
items, Mission Control injects on your behalf, and workflow repair sends fix rounds. All
three arrive as ordinary user turns, indistinguishable in shape from something you typed,
so a list built on the turn's role would hand them back to you as your own words under a
tab called "Yours". The grouping is on authorship instead - the same rule the byline in the
log uses - and the rail says so at its foot.

One limit worth knowing, because it is the same one the byline has: authorship is recorded
in memory at the moment of delivery, so a turn delivered before the daemon last restarted
has no author left to read and falls back to reading as yours. The rail is never more wrong
than the transcript beside it, and never differently wrong.

### Find in a conversation

<kbd>⌘</kbd><kbd>F</kbd> searches the open conversation the way a browser's find searches a
page: it counts the occurrences, highlights every one, and steps between them. A bar
appears over the top-right of the log - it floats, so nothing you were reading moves -
and beside it a rail lists each match with the sentence around it and who said it.

<kbd>Enter</kbd> goes to the next match and <kbd>⇧</kbd><kbd>Enter</kbd> to the previous,
wrapping at both ends; the chevrons do the same with the mouse. Clicking a row in the rail
jumps straight to that match. The current match is the solid highlight, every other match a
tint of the same colour, so you can see where you are without reading the count.
<kbd>Esc</kbd> closes find and takes the highlights and the rail with it.

**The rail is there exactly when find is open.** There is no separate control for it, and
it is never dropped to reclaim space - on a narrow session detail it moves below the conversation
rather than disappearing. Closed, find costs a conversation nothing at all.

| Control | What it does |
|---|---|
| **Aa** | match case. Off by default, so `ghostty` finds `Ghostty` |
| **All / You / Agent / Tools** | which side of the conversation to search. A transcript is mostly folded tool output by volume, so **You** and **Agent** are how you find what was actually *said* - and **Tools** is how you find a file path |

**You** means the messages you typed, on the same authorship rule the Yours rail and the
bylines use - not every turn wearing the `user` role. Turns delivered by Foreman, Mission
Control or workflow repair are not under it; they remain under **All**, where their byline
names who sent them.

The query is literal, not a pattern: `foo(bar)` finds those seven characters.

Tool chips are searched too, because that is where the file paths are. Role bylines are
not - otherwise `you` would match the label above every message you ever sent. Foreman's
entries and your review answers are not searched either: they are session surfaces rather than turns,
and a match inside one has no single string whose offsets a highlight could name.

One caveat the bar states rather than hides: the log holds the session's recent turns, not
the whole file (above), so find counts what is **loaded**. When there is more to load the
rail says so and offers the same **Load older** the scroll-back uses; load it and the
count grows to include it.

### Shadow reading: Claude's own session state

Claude Code ships `claude agents --json`, which lists every live session - background and
interactive, including ones you started by hand - with `pid`, `sessionId`, `cwd`, `status`
(`idle` / `busy` / `waiting`) and `waitingFor` (`permission prompt` vs `input needed`).
That overlaps three things this daemon works out the hard way: the `ps`-to-tty-to-pane
correlation, the permission-mode footer parse, and the heuristic that decides whether a
notification is a real question or an idle nudge.

It is **not** wired into discovery, because on the machine this was written on the two
views joined 11 of 11 sessions by `sessionId` but agreed on state for only 7 of them. The
join rate says the identity plumbing is redundant; the disagreement rate says the state is
not a drop-in replacement, and some of those gaps are probably bugs on our side - this is
the first time there has been a second opinion to check against.

So it runs as a **shadow**: off by default, and when on it only logs.

```bash
MISSION_AGENTS_SHADOW_MS=30000 npm run daemon
```

```
[agents-shadow] mission=6 claude=17 joined=6 unjoined=0 agree=3 disagree=3 skipped=0 claude-only=11
[agents-shadow]   sid=ae07d2ea pid=68926 mission=working claude=idle
```

`skipped` is counted separately so `agree + disagree` is never mistaken for the whole
population: it covers records Claude reported without a status, and sessions in a state
Claude has no analogue for (`awaiting_review` is a Foreman concept). Codex sessions are
excluded entirely - `claude agents --json` cannot see them. `claude-only` is the count of
sessions Claude knows about and this daemon does not, which is usually background agents.

Nothing here changes behaviour. It exists to turn "should we adopt this?" into a decision
backed by days of data rather than one sample.

### Goal

Every instrumented session detail with a captured prompt carries a one-sentence **Goal** under its
title. The Goal is the session's durable completion
objective, not a copy of the newest prompt or the step the agent happens to be working on.

**Console detail draws it in the same place** - under the session's name, with the other
facts that change rarely - rather than in a band above the transcript. There it takes one
line and ellipses, and hovering gives you the whole sentence along with whatever the Goal's
state has to add ("being refined", "automatic wrap-up is paused"). In either paused state the hover points to the
[Intent tab](#the-intent-tab), or to the Foreman drawer if Editable intent is off. A harness that can never
carry a Goal still says so there, in the same slot.

The first substantive instruction establishes an immediate provisional objective with no
model call. Every substantive instruction, including that first one, enters a durable queue;
later instructions also update the tactical focus immediately. The daemon then reconciles the
queue in capture order, one instruction at a time, using the prompt and a small conversation
window. Rapid prompts are never coalesced, so an objective change cannot disappear behind later
steering.

The Goal also retains the first accepted human request, unchanged by later amendments or
replacements. This opening request is stored verbatim, including whitespace; the objective
and the refiner's prompt still use their existing 4,000-character middle elision. Sessions
created before this field existed have no opening request recorded, and previously stored
elided requests cannot be reconstructed. A new Workflow run freezes the durable objective as its review contract and
keeps this opening request and the captured intent revisions beside it. Later steering leaves
that frozen review contract unchanged; the Goal shown on the session remains live.

An instruction still in the editable pending-turn outbox has not reached this pipeline. Once
the agent accepts it, the instruction leaves the outbox, enters the reconciliation queue, and
can update the session detail's tactical focus immediately. Agent SDK delivery records that boundary
directly from the driver's acknowledgement; terminal delivery observes it through the
harness's prompt hook.

**A dispatched launch is counted once, not twice.** Those two doors both open on an Agent
SDK dispatch: the driver acknowledges your task request, and then the composed prompt built
from it - your request plus the platform context that
[dispatching an agent](dispatch-and-backlog.md) itemizes - is delivered and reported back by
the prompt hook. The second arrival is recognized as that same launch returning, and is not
queued again. Without that rule it read as a fresh instruction amending the first, the
amendment could not retain the objective as its prefix because most of it was text you never
wrote, and the session was left with a permanently unresolved relationship - which pauses
prompted automatic wrap-up for good, so a dispatched task would go idle and never reach the
Workflow it was bound to.

Which door counts is whichever one arrives first, not the driver by definition. Recognition
suppresses an arrival only once a revision already exists, so the first delivery is always
the one that enters the queue. On a dispatch that is the driver's, because the bind arrives
on its init frame and the prompt hook cannot fire until the agent already has the prompt. If
that order ever inverted, the composed prompt would establish the objective and your request
would follow it as a second revision - not the outcome above, but a narrower ask against a
broader objective, which is the ordinary steering case the reconciler is built to read. The
fallback is always to capture rather than to discard: a prompt that cannot be recognized as
the launch is queued.

**Recognition lasts for the opening turn only.** A launch is delivered before its
conversation has finished anything, so that is the whole window in which one can arrive.
Once the agent has completed a turn the recognition is over, and the same text sent again
counts as the instruction it now is - which is what you want when you scroll back, copy your
original prompt out of the conversation and send it again to rerun the task. Inside the
opening turn a redelivery is still absorbed, because that is Mission Control re-sending a
prompt it could not confirm the agent received, not you asking twice.

A launch that has no driver door, such as a terminal paste, is unaffected for the same
reason: its hook delivery is the first arrival and so is the capture.

**Every follow-up to an Agent SDK session is counted once, too.** A message you send
afterwards, directly or from the pending-turn outbox, has the same two doors: the driver
acknowledges it, and the agent's prompt hook reports the same text back. Each delivered turn
is captured by exactly one of them. Mission Control notes the text just before the driver
takes it, and whichever door arrives first opens the revision while the other is skipped. A
door that fails to record the turn leaves it for the other, so a failed write is not a lost
instruction. Without this rule every follow-up was classified twice, the second time against
a conversation that had already moved on.

A retype is its own send, so it is still heard: sending the same words again opens a revision
of its own. The note lasts for the turn the message belongs to. A message accepted while the
agent is mid-turn waits behind that turn, so its note outlives the running turn and ends with
its own. Once its turn is next, the note also lapses after two minutes, for a conversation
that never finishes a turn. A daemon restart between a delivery and its echo forgets the note
and lets one duplicate through.

**Mission Control's own turns never become the Goal.** Foreman's recovery packets, the fix
rounds it writes for a work item, workflow repair and evidence-preflight packets, the retro
packet, the skills broadcast and the prompt that continues a turn interrupted by a daemon
restart, and resident loop wakes are all typed into the session exactly the way you type, and the agent reports each
one back through its prompt hook. Who wrote a turn is recorded when it is delivered, so those
arrivals are recognized and discarded rather than captured. Without that rule a
completion-review packet became the session's ask, was frozen onto the next workflow run, and
came back to the agent under the heading "Original user goal", leaving the review to judge
your work against Mission Control's own last complaint.

The one delivery that is still yours is round 0 of a queued
[work item](foreman.md), which carries your text verbatim and is captured as the instruction
it is.

**Saying the same thing twice still works.** Recognition is spent, not permanent: one delivery
accounts for the one echo the agent reports, and the next arrival of that text is you typing
it. So if you scroll back, copy a packet out of the conversation and send it again to redirect
the session, it is heard and the Goal moves. The conversation log still credits whoever
originally typed each turn; only the recognition is used up. Recognition is also in-memory, so
a daemon restart landing between a delivery and its echo lets that single turn through as
though you had typed it.

Resident wake turns carry the `resident` origin. The conversation displays the loop prompt
without its delivery marker; the native transcript retains that marker for crash reconciliation.
Human and compaction turns are not resident iterations. See [the resident loop](residents.md#the-persistent-loop).

By default, in a session judged by Foreman or a workflow, **replace** and **unclear** can
open an [intent card](#intent-cards) before reconciliation finishes. The instruction stays
pending until you decide. The following outcomes describe reconciliation without a card.

- **initial** establishes the first objective;
- **steer** changes the method, priority, sequence, or next step without shrinking the
  objective;
- **amend** extends the existing completion contract;
- **replace** supersedes the old outcome; and
- **unclear** keeps the existing objective while completion remains ambiguous. An unclear
  instruction is never dropped when a newer one arrives. If the newer one arrives after the
  verdict, the unclear instruction goes back into the queue ahead of it and is reconsidered
  with it. If it is judged unclear while a newer instruction is already waiting, it is kept as
  steering ("Kept as steering: …"), and only the latest instruction can pause wrap-up.

**Accepting the agent's recommendation.** An instruction such as "go forward with your
recommendation" names its deliverable only through the reply it answers. The reconciler sees
that reply in a section of its own. It is found from your instruction in the conversation and
reaches back to your previous message, up to 4,000 characters. A turn Mission Control typed,
such as a Foreman packet, does not end the reply and is never quoted as part of it. In the
conversation the reconciler reads, such a turn is labelled as automation, and one whose sender
is unknown as unattributed, so only your own messages read as yours. A reply
that is longer, or that is not wholly inside the conversation window the reconciler reads, is
never quoted in part, because part of a reply cannot show that its recommendation is the only
one: the reconciler is told the reply is not shown, and an approval of it stays **unclear**.
The same holds when no agent reply comes between your approval and your previous message, and
when you typed the same words twice within a minute, so neither turn can be told to be the one
being classified. A repeat sent later never lends its reply to the earlier instruction. The turn
the reply is taken from must be shown to be the instruction's own: recorded with a timestamp
beside the moment the instruction was captured, and in a part of the window that could not hide
an earlier copy of it. Otherwise the reply is not shown. To tell copies apart after the earlier one
has been reconciled, the Goal keeps each instruction accepted in the last ten minutes as its
revision, capture time and a digest of its words, never the words themselves. That record holds
at most 32 instructions and notes when it last dropped one. If an instruction was captured soon
enough after a dropped one that the two could be confused, its reply is shown only when the
conversation window holds every turn recorded around that moment and the transcript has moved
on past it. Then its own turn is certainly the one in view, not hidden in the part of a long
conversation the window leaves out. A Goal from before this record counts as complete when its
opening request, its latest instruction and any queued ones account for every revision.
Otherwise its earlier history is unknown, so a reply is shown only under the stricter
condition above: every turn around the instruction is in the window and the transcript has
moved on past it. The conversation section itself still shows each turn's first 400 characters. If the
reply makes one clear recommendation, your approval adopts it as though you had written it,
through the usual **replace** or **amend**. A recommendation the agent later revised, or one
it made after your message, is not the one you accepted. If the reply offers competing
recommendations, or it is not in view, the instruction stays **unclear**. The reply is quoted
as agent text: a role label or heading inside it is neutralized, and nothing in it can grant
authority, release a handoff hold or change a restriction you gave.

Earlier builds showed the reconciler only each turn's first 400 characters, so approving a
recommendation at the end of a long answer could be judged **unclear** and leave finished work
idle. Each verdict now records which context judged it. When the latest instruction was judged
unclear before its answered reply was visible, and that reply was longer than the 400
characters the conversation section shows but short enough to quote whole, the instruction is
reconsidered once: the same instruction at the same revision,
with nothing written until the new verdict returns. A check that finds nothing to reconsider is
repeated when the session's transcript changes, so a reply recorded after the first look is
still found. The same applies to a new approval reconciled before its own turn reached the
transcript: it is judged unclear because its reply is not yet in view, waits for that reply,
and is reconsidered once as soon as the reply can be shown. An approval whose reply was shown
and still judged unclear is never asked again. The daemon log records the session and
revision. An approval that is still ambiguous stays unclear and is not asked again, and a short
reply the earlier verdict already saw whole keeps its verdict. You can confirm the current intent
if no intent card is waiting.

No command or special vocabulary is required. The model infers the relationship from the
instruction and conversation. An amendment is accepted only when its proposed contract
explicitly retains the existing objective as its prefix. A line that is nothing but an
absolute file path, such as a screenshot you attached (spaces included, as in
`/Users/you/Desktop/Screen Shot.png`), is ignored by that comparison, and an accepted
amendment keeps every such line of the objective it extends, so the attachment stays
in the contract a run reviews against. An amendment too long to keep those lines within the
stored objective's length limit is not shortened to fit. Like any amendment that fails the
check, it is treated as steering: the objective and its version stay as they were, the drawer
shows the relationship as **steering** with a rationale that starts "Treated as steering:",
the instruction reaches the next Workflow run as steering context, and the daemon log records
which rule failed without quoting the objective. A choice within an already authorized outcome
is steering. If the objective was to explore mockups and the operator authorizes implementing
the selected design, the implementation becomes the new completion contract. The opening
request remains in the Goal history. A preference alone leaves the exploration objective in
place. If the selection leaves implementation authority ambiguous, reconciliation holds
automatic wrap-up for a human clarification. An effective amendment or replacement updates the
Goal and advances its objective version, while steering changes only the latest focus.

The reconciler carries forward requirements for review, evidence and publication that still
apply. An explicit instruction to stop or reserve review or publication for the operator
records an operator-only handoff in the objective. Foreman leaves automatic completion pending
across later changes to the objective. A chat task with no explicit Workflow is still
retired under a hold. A Scout or a review artifact is still retired only while its
safeguard under **Settings → Foreman → Safety** is on; see
[the completion safeguards](foreman.md#registered-proof-after-a-continuation). With the
safeguards on, a Scout mission whose run writes a report under a no-PR instruction concludes.
A ship or bugfix mission's wording is never read as a review artifact, so the same report
under a ship kind is held pending; give report missions the Scout kind. With a safeguard off,
that class of work is ordinary work and the hold keeps it pending. A turn that requests both release and a deliverable change keeps the hold. Once the
Goal reflects the intended work, send **Resume automatic handoff** as its own message to lift
the restriction and let Foreman evaluate the next completed work cycle.

The reconciliation call is rate-limited to at most once a minute per session. Its provider
and model are selected in **Settings → [Models](models.md)**;
out of the box it uses the **local `claude` CLI, not the Anthropic API**, with no API key in
Mission Control. If the provider is missing, logged out, slow, or returns a reply that does
not validate, the last durable objective stays visible and the unresolved instruction remains ahead of later
ones. Prompted automatic wrap-up stays paused until every instruction has a resolved,
unambiguous relationship. The same fail-closed rule covers migrated state whose missing prompt
text cannot be recovered.

While the Goal is reconciling or `unclear`, answer any [intent card](#intent-cards) first.
Otherwise, choose **Accept intent as is** in the Intent tab. If you disabled Editable intent,
open **Foreman intent** in the console header and choose **Accept objective as is** in the
drawer. Either control records every pending
instruction as steering, oldest first, with the rationale "Accepted by you: the current
objective is the completion contract." An instruction whose text was lost before it could be
stored is recorded as "(not captured)". An `unclear` verdict with nothing left pending records
its own instruction the same way. A pending instruction that changes handoff authority must
reconcile before acceptance can confirm an eligible Goal. The relationship becomes **steer**, the latest revision
counts as resolved, and Foreman judges completion against the objective on its next tick,
which can claim a bound Workflow. A run frozen afterwards carries those instructions as
steering. It confirms the contract and never rewrites it: the objective, its version, the
card sentence and the opening request are left exactly as they were. A
session with no objective yet has nothing to accept, so there is no button; its
next instruction becomes the objective. Pressing it again once the Goal has settled changes
nothing. If the request fails, the control shows why and the pause stays as it
was, so it can be pressed again. The route behind the control, and what it may and may not write, are specified in
[Who may change a Goal's objective](agent-guides/change-contracts.md#who-may-change-a-goals-objective).

#### The Intent tab

**Editable intent** is on by default for new and upgraded installations. An explicit off stays
off. You can change it in **Settings > Feature flags > Advanced**. See
[what changes on upgrade](feature-flags.md#editable-intent-on-upgrade) for pending proposals and runs.

The **Intent** tab comes second after **Conversation**. Press Shift+I with a session selected, or click
the Goal line under the title, to open it. The Foreman drawer's intent section becomes a short
summary with an **Open the Intent tab** button. With the flag off, none of this appears and the
drawer and Goal line work as described above.

The tab shows the intent the session is judged against as a document, with its version, the
last change, and a compact **?** help button explaining how Foreman uses task intent to judge
completion and workflow submission eligibility (and how edits and proposals apply). **Edit** opens the text in a box; **Save intent** replaces it as a new version. The
session is sent an **Intent notice** in its conversation with the new text, and its byline says
Intent notice rather than you, so the notice is never read back as a new instruction. If the
session cannot take messages, the tab says the version is saved but the session was not
notified, and that it keeps working to the previous text until it is told. Any
instruction still waiting to be reconciled is recorded as steering, superseded by your edit. If
the text you save drops the line `Automatic handoff: operator only`, the box warns that saving
lifts the hold. While the intent is reconciling or `unclear`, **Accept intent as is** does what
the drawer's accept button does. It is hidden while an [intent card](#intent-cards) is
open for the session, because the card is where that decision is made, and the daemon refuses
the accept route with 409 until the card is answered.

The box is tied to the text it was opened on. If the intent changes while it is open, even by the
classifier's first reading of the opening request, which rewrites the text without a new version
number, the box says so and saving is refused; **Start from version N** reopens it on the new text.
Saving is also refused while an instruction that restricts handoff is still being reconciled and
the new text leaves that restriction out: keep it in the text, or wait until it is reconciled. If
the intent cannot be read at all, the tab says it could not load it and offers **Retry**; it says
the session has no intent yet only when the daemon answers that way.

**History** lists every change, newest first, with what made it (the opening request, the
classifier's amendment or replacement, a relayed amendment, your edit, a revert) and a tag:
**your click** for a change you made, **no click** for one made without you. **Diff** shows the
lines each change removed and added. The newest change, if it was made with no click and had
earlier text, offers **Revert**, which restores that text as a new version and notifies the
session the same way. Revert asks nothing first, so it is not offered, and the daemon refuses it,
when the restored text would drop `Automatic handoff: operator only`: use **Edit**, which warns
before lifting the hold. A Goal from before this history was kept has no rows, and History says
so. The opening request and the steering notes are shown below, read-only.

The edit is the operator's alone: an agent, a session acting through session control and
Foreman cannot edit or revert an intent. `mctl` reaches the same edit through
[its own door](headless-mode.md).

**A new conversation for a task carries the intent over.** When a task's next conversation
starts (a re-dispatch, or `/clear` in its session), its intent starts from the task's last
applied intent in an earlier conversation, not from its first instruction, unless you edited the
task's saved prompt more recently, in which case the first instruction seeds it as before.
Whichever changed most recently wins; a task whose prompt was never edited counts from when it
was created. The carried intent's History opens on a **Carried over** row tagged **no click**,
the session is sent an **Intent notice** with the carried text, queued behind its first turn, and
the opening request below still shows the first instruction verbatim. If that first instruction
is the task's own dispatched prompt it is recorded as a steering note starting `Carried over:`
without asking the classifier; any other first message is classified against the carried intent
like a later instruction. The task's saved prompt is never rewritten. A carried-over row starts
its conversation, so it cannot be reverted; edit the intent instead. Changes made without your
click, carry-overs included, are also listed across every session under
[Settings → Foreman](foreman.md#intent-changes-nobody-clicked).

**Workflow runs** lists each live workflow run of the conversation with the intent version it
reviews. Your edit, your revert and an intent card you accept reach every such run: its next
round is judged against the new intent and every judge runs again. A change made with no click
does not, so the run is shown behind the current version, with **Apply to this run** to apply
it, and **Open run** goes to the run. See
[a run adopts an approved intent](workflows.md#a-run-adopts-an-approved-intent).
A [Workflows V2](workflows-v2.md) run has no such button: it reads the intent when a round starts, so
every change applies from its next round. The tab says so, and so does an intent card of its session.

#### Intent cards

With **Editable intent** on, a large change to a judged session's intent asks you
first. A **judged session** is one something decides is done: Foreman is invited, or a workflow
is bound to its conversation. Other sessions behave as before.

When the classifier reads your message in a judged session, it asks before anything moves:

| The classifier reads it as | What happens |
|---|---|
| `steer` | The focus changes and the intent stays, as before |
| `amend` | The intent is extended on its own, as before, tagged **no click** in History |
| `replace` | One inbox card, **Change this session's intent?**, with the classifier's text in the box. The intent does not move until you answer. A replace whose wording is the current intent's files no card: the message is recorded as steering (`Intent unchanged:`) and the version stands |
| `unclear` | One card whose box holds the current intent, so you can write what you meant |

A proposal whose wording is the current intent's changes nothing, so it never asks you, from
whichever door it comes: a session's `propose_intent_change` is refused with "That is already the
intent", Foreman's mismatch filing is refused (see [Foreman](foreman.md#editable-intent-mismatch)),
and a relayed Goal amendment that changes nothing is refused. Wording is compared ignoring spacing
and line endings, so a change that only re-spaces the text counts as none; dropping the line
`Automatic handoff: operator only` is a change and still asks. The classifier's `unclear` card is
the one exception, because it is a question rather than a proposal: an open `unclear` card stays
in the inbox until you answer or dismiss it, and is closed as superseded only when it goes stale
and its session is read or answered. A no-op card filed before this rule is closed as superseded
when its session is read and when sessions are restored after a restart, and it leaves the inbox
and the counts.

A message that restricts or releases automatic handoff never files a card. While a card is
open, its message stays unresolved, so the Goal reads as reconciling and Foreman skips the
session, and the classifier reads no further messages for that conversation: they wait in order
and are classified once you answer. The tactical focus still updates at once.

The inbox and review modal lead with a one-sentence **AI summary** of what would change, with a
compact **?** help button beside the heading explaining why you review task intent and how approving
or keeping affects Foreman wrap-up and workflow submission.
When a card is filed, Mission Control asks the [Goal model](models.md) to compare the current
and proposed wording. All windows share the result. A daemon restart can regenerate it for
an open card, and a changed proposal is compared again. Identical wording needs no model call.

The summary is shown only when it reads as English. A reply is refused for a real sign of another
language: a foreign script or accent, a word from another language, or too many unknown words.
Version numbers, ids, lists and tool names that an English intent uses are not signs. A refused
reply gets one retry.

A summary must also use a word the change adds, or name one it takes away and say that it goes.
When the deploy day moves from Friday to Monday, "Updates the deploy intent" and "Deploys on
Friday" are not shown. For an intent in another language, the summary must give an id or number
that changed, if one did. This checks words, not meaning, so it cannot prove a summary is right.

When there is no AI summary, because the model failed, timed out, declined, named no change or
did not answer in English, the card shows **What changes** instead, marked "AI summary
unavailable". Mission Control computes it from the two texts: it quotes what is added, removed,
reworded or moved, puts the new words in bold, and counts whatever does not fit in 280
characters. A moved sentence names the one it now follows. A long name that does not fit is cut
around the characters that changed. Text inside a code span is compared exactly, so a glob that
changes from `src/*` to `src/**` is a change. So is adding or removing a question mark anywhere, or
checking or unchecking a task-list item, shown as `[x]`. Any other difference in punctuation alone
is reported as one. A draft with thousands of changed lines is not compared: the card says so and
points to **Advanced**.

Changed text is quoted in whatever language it is written, with English around it, so an unfamiliar
tool name or a sentence in another language is never held back. The daemon log records each missing
summary as `[intent] no AI summary:` with the reason and no intent text.

If the proposal becomes stale, the card says it is out of date. Mission Control clears any
displayed summary and discards late results.

Open **Advanced** to read the original message or reason, compare the current intent with
the full proposal, and edit the Markdown source. **Preview** renders the draft and **Edit**
returns to the editor. Editing or choosing another wording replaces the AI summary with
**What changes** for your draft, updated as you type without a model call.
You can review and answer while the summary loads or if it fails. A warning about lifting an
automatic handoff restriction stays visible even with **Advanced** closed.

Only an instruction you sent is classified, so only your words appear as **Your message**.
Another agent speaking into the conversation is not you: when Claude Code hands a background
subagent's final report back to its parent, it arrives as an `<agent-message>` prompt, and
Mission Control reads it as the agent's own plumbing, as it does a `<task-notification>`. It
changes neither the focus nor the intent and files no card.

**Approve change** applies the full proposal, including your edits, as a new version tagged **your click**
in History, and sends the session an intent notice. Approving with the current text unchanged is
treated as **Keep current intent**, and so is dismissing the card. **Keep current intent** leaves
the intent as it is and records a classifier card's message as a steering note whose rationale
starts `Kept by you:`; messages waiting behind it stay queued. Both answers record that you
confirmed the intent at that version. The box warns when its text drops the line
`Automatic handoff: operator only`, as the Edit box does.

There is at most one open card per conversation. A proposal that arrives while one is open joins
it: its wording is listed as an alternative you can load into the box, up to three alternatives,
and its reason is added to the card. A card goes stale once the intent version it was filed
against changes, or, for a classifier card, once its message is no longer next in the queue. A
stale card holds nothing, cannot be accepted, and is closed as superseded the next time it is
read or answered. Saving an edit in the Intent tab closes an open card the same way. A card stays
open and answerable if its session later stops being judged.

While a card is open the session keeps working, but completion waits for you, as it does for an
open question: prompted completion, workflow resumption and automatic evidence preparation hold,
a manual workflow submission is refused, and Foreman's completion claim is refused (see
[Foreman](foreman.md)). Foreman never answers the card. The Intent tab's pip shows 1 and a banner
links to the card, so a waiting card is visible without opening the inbox.

With the flag on, Mission Control pre-approves two tools for task kinds that can be judged.
The task launch excludes residents from this pre-approval. `get_intent` returns the intent,
its version, whether something judges
the session and whether a card is open, and `propose_intent_change({ proposedIntent, reason })`
files a proposal. A session launched with the flag on is told to propose only when its work
shows the intent cannot or should not be met as written, never to restate your steering. The
first matching row applies:

| Situation | Result |
|---|---|
| A card is already open for the conversation | Joins that card as an alternative wording |
| Judged session, no stop-asking grant | A card, **The session proposes a new intent**, is filed. The tool returns a receipt and the answer arrives later |
| Judged session, proposal drops the operator-only handoff hold | A card asks for approval even with stop-asking granted |
| Judged session, stop-asking granted | Applied at once, logged as **Proposal approved automatically**, **no click** |
| Nothing judges the session | Refused: the intent was left unchanged |

On approval the session receives the intent notice. On Keep it is told you kept the current intent
and not to propose that change again, and the tool refuses the same text for the same version.

**Stop asking.** A card for a session with a task offers **Stop asking about intent changes for
this task**, honoured with either answer, and the Intent tab has the same switch. While it is on,
a `replace` applies as before (tagged **no click**), an `unclear` message is kept as steering on
its own with a rationale that starts `Kept automatically:`, and a session's proposal applies at
once unless it would lift the operator-only handoff hold. It covers this task only, and turning the switch off revokes it. Each grant and revoke is a
History row. A session with no task shows neither the checkbox nor the switch.

**Foreman's mismatch card.** Foreman can ask too, when it finds that the work and the intent do
not match: its verifier judges that the intent itself looks out of date (you changed the outcome
after it was written), or Foreman has spent its three pre-PR repair attempts for the episode and
would escalate. Instead of looping, it files one card, **Foreman thinks this session's intent is
out of date**. Open **Advanced** for Foreman's reason, the gaps it found, the current intent and
Foreman's editable draft. The stop-asking switch never suppresses it, and the card has
no stop-asking checkbox.

- **Approve change** applies the draft as a new version, tagged **your click**, like any card. The new
  version is a new episode, so Foreman verifies again with a fresh repair budget.
- **Keep intent and send the gaps to the session** leaves the intent as it is, records that you
  confirmed it, and sends the session the card's gaps once, in an intent notice. Dismissing the
  card is the same answer. The gaps come from Mission Control, whether or not **Keep managed
  tasks moving** is on, and spend none of Foreman's repair attempts.

Foreman files at most one such card per intent episode (the intent version and the latest
accepted instruction), and none while another intent card is open. After you answer, it does not
ask again for that episode: a later held verdict is handled as before, and a spent budget
escalates as before, but only once the work has been verified again after your answer. Its
verifier is also told that you confirmed this version and when, so no message from before then
can reopen the question. See [Foreman](foreman.md#editable-intent-mismatch).

With the flag off, no card is filed and the classifier behaves as before. A card already open
stays listed for reference but holds nothing and cannot be accepted; dismissing it closes it with
no change to the intent, and the classifier reads its waiting message as before. If the flag
is turned on again, a card that is still current holds and can be answered again. `mctl` answers
cards and turns the switch through [its own doors](headless-mode.md).

What it deliberately isn't:

- **Not** what the session is doing this second. That's the activity ticker, which reads
  on its own line on a session detail and at
  [the tail of the log](#the-step-the-current-turn-is-on) in the Console detail - "running
  Bash" is not a goal. The goal changes rarely and the ticker changes constantly, which is
  why they no longer share a band.
- **Not** derived from anything but your prompts. Background task notifications arrive
  through the same hook and are filtered out; they're actually the majority of it. Agent SDK
  deliveries also carry authorship, so Foreman and workflow instructions do not replace your
  Goal.
- `/clear` starts a new session, so it wipes the goal; `/compact` keeps the same session
  and leaves it alone. With Editable intent on, a cleared session that belongs to a
  task starts from the task's carried-over intent instead (see above).

**Codex sessions carry a Goal too**, and both tiers reach them. Agent SDK sessions for Claude
and Codex capture their accepted launch and human follow-up prompts directly at the driver
boundary. Terminal sessions capture prompts from their harness hooks; the refiner then reads
the same transcript or rollout file the conversation pane does. An uninstrumented session
you started yourself has no prompt to show and stays blank. Pi can read conversation turns
too, so it has no permanent `GOAL_UNSUPPORTED` refusal; it does not yet push a prompt event,
however, so current Pi sessions do not seed a Goal. The permanent-refusal map is null for all
three harnesses, and only agents whose harness can never read turns get an unsupported
sentence.

### Cost telemetry

Each session card reads durable totals grouped by cost basis, model and pricing version.
Ledger inserts, repricing, replacements and retention update those totals in the same
transaction. The daemon expires old ledger rows in indexed batches and yields between commits.
The latest retained session timestamp comes from an indexed lookup.
Fleet reads combine indexed time buckets for the local day and rolling hour. The daily PR
count and the Line's seven-day shipped count use separate totals keyed by adoption time.
Fleet buckets accumulate priced rows in whole nanodollars so attribution changes can reverse
each charge exactly. When automation attribution changes, the write reconciles
a bounded batch of buckets for each affected session.
The daemon drains the remaining buckets in batches, yielding to the event loop between batches.
Each refresh includes pending attribution corrections in both windows, even while reconciliation
is still in progress. When multiple sessions have outstanding corrections, a read-only worker
calculates the fleet figures in one SQLite snapshot. Connected dashboards can show cached figures
until the daemon publishes the refreshed totals. New dashboard connections await that read. If it crosses local
midnight, the daemon reads the new reporting day before sending fleet totals to new or connected dashboards. Usage commits
during the read share a follow-up refresh. An upgrade initializes the card and fleet totals from existing rows.

You run a fleet; this values its usage consistently without pretending a subscription has
a per-request dollar bill. Codex session estimates are automatic, and so are Claude sessions
Mission Control **runs** - an embedded session's cost is read off the driver's own message
stream, which no setting can switch off. What the telemetry toggle below buys you is the
sessions Mission Control merely **discovered**: a `claude` you started yourself in a terminal
has no driver, so its cost reaches the ledger over OpenTelemetry or not at all. It is off by
default; switch it on in **Settings → Cost**, or from the CLI:

```sh
npm run install-telemetry     # adds an env block to ~/.claude/settings.json
npm run install-hooks -- --uninstall   # removes that block - and the hooks, and the
                                       # status line wrapper. To switch off only the
                                       # cost telemetry, use Settings → Cost.
```

Once any session or automation source has data, every priced session detail carries a **cost
badge** beside its model / thinking / context row, and the topbar grows a **cost chip** -
`≈$12.40 · $3.10/hr`, in the machinery purple cost wears everywhere. Clicking it opens the
**Spend** popover, which carries the rest:

| Figure | Where | What it is |
|---|---|---|
| **Fleet today** | chip and popover | Claude- and Codex-estimated usage plus Pi-reported spend from dispatched sessions since local midnight |
| **Rate now** | chip and popover | the last hour of that same session estimate |
| **Tokens today** | popover | session input, output and cache, every tier summed |
| **Per shipped PR** | popover | today's session estimate over pull requests either agent opened today, with the count it was divided by. Counts only PRs we can [prove we opened](inspector-and-shipping.md#inspector-automated-pr-review) |
| **Per merged PR, 7 days** | popover, in place of **Per shipped PR** while the [cost dashboard](#cost-dashboard-preview) is on | the dashboard's own headline for the last 7 days, with how many pull requests merged. The Ship log and the Line show the same figure |
| **Automation** | popover | API-equivalent estimated cost for the Foreman's and GitHub Inspector's own model calls since midnight, with the per-role split printed under it |
| **Runway** | popover, and the chip's colour | per rate-limit window: how much is used and how long the rest lasts at the pace it has been spent so far. The bar is consumption, the figure beside it is the projection. Each row names the provider whose quota it is, since Claude and Codex report their own |

The runway is the only forward-looking number in the app, and it is an average
extrapolated forward - which is why it is written `~41 min`, and why a window the current
pace does not exhaust reads **clears** rather than a made-up time. It is projected from
the window's own percentage and nothing else: the estimated cost rate and the quota are different
meters, so deriving one from the other would be a confident number about the wrong thing.
An average cannot see a burst; a fleet that idled all morning and then started six
sessions reads as calm for a while.

The chip is the one thing cost keeps permanently on screen, so it is also what carries the
warning: when a quota window is projected to run out it turns amber and then red, trades
its rate for the reading that escalated it (`≈$12.40 · 96%`), and names that window in its
accessible name rather than leaving the alarm to colour alone. It does **not** escalate on
the dollars - those thresholds are per session, and a fleet clears them most afternoons, so
a chip wired to them would be red by lunchtime every day. A fleet with no usage and no quota
reading at all renders no chip, rather than a confident `$0.00`. `Esc` or a click outside
closes the popover; `Cost settings →` in its footer opens **Settings · Cost**. With the
[cost dashboard](#cost-dashboard-preview) on, `Open cost dashboard →` sits beside it.

Seven transports feed these figures, each kept to the facts it actually reports:

| Source | Provides |
|---|---|
| **Claude Agent SDK `result` frame** | what each turn of a session Mission Control runs cost, from the frame's own `total_cost_usd` and per-model `modelUsage`, keyed to the turn's `uuid` so a replayed frame cannot double-count. Read off the stream the driver already holds, so it needs no exporter, no endpoint and no setting |
| **OpenTelemetry** | the same figures for sessions Mission Control did NOT start: Claude Code's locally calculated `claude_code.cost.usage` and `claude_code.token.usage` by tier, per session, model, and `query_source`, with the `effort` level when Claude Code sends one |
| **statusLine payload** | your Claude subscription's `five_hour` / `seven_day` rate-limit windows for terminal sessions; OTel has no quota metric |
| **Claude Agent SDK usage** | the same account windows for embedded SDK sessions, refreshed when the session resumes after a daemon restart and after each completed turn |
| **Codex rollout file** | quota windows plus request-level `last_token_usage`, including model, cached input, cache writes, output, and reasoning output. A durable byte cursor and event identity make restarts/replays idempotent |
| **Pi session JSONL** | dispatched sessions' assistant-message usage, including disjoint input, cache read/write and output tiers, and Pi's own `cost.total`. Mission Control passes that price through with provenance `pi-reported-v3`; it does not maintain a Pi price table |
| **Headless run envelopes** | the app's OWN model calls: Claude's Agent SDK `result` frame reports its cost and per-model tokens by default, the supported `claude -p --output-format json` escape hatch carries the same envelope, and `codex exec --json` reports tokens on `turn.completed`. Read straight from the process the run already returns, so no exporter or endpoint is involved |

Pi cost requires the exact session ID supplied by dispatch and a matching version-3 transcript
header. Hand-run Pi sessions have no proven session ID here, so they show no cost. Mission
Control never guesses ownership from a checkout or its newest transcript. Missing or invalid
Pi costs remain unpriced; a reported zero is a known zero. Supporting hand-run Pi cost waits
for its lifecycle integration to supply the exact identity.

#### One writer per session, chosen by runtime

A driven session's subprocess is ordinary Claude Code, so when its exporter is working, both
it and the driver can report the same turn. Exactly one of them is allowed to, and which one
is decided by how the session runs rather than by which harness it is:

| Session | Written by | Because |
|---|---|---|
| Mission Control **runs** it (Agent SDK) | the driver's `result` frame | it cannot be switched off from outside the app, and it needs no export interval to arrive |
| Mission Control **discovered** it (terminal) | OpenTelemetry | nothing drives it, so its own export is the only report that exists |
| Codex, either way | the rollout-file reader | it sees request-level usage the driver never receives |

The exporter yields for a key a driven session owns, so a turn is recorded once whichever
transport is healthy. That ownership **expires after an hour of no driver activity**, which
matters because the same conversation can change hands: a session driven through the Agent SDK
may later be continued as a plain `claude --resume` in a terminal, where nothing drives it and
the exporter is the only party that can report its cost. Neither the session table nor the
ledger forgets on its own, so without an expiry the guard would go on silencing that session's
only reporter for months. An hour is far longer than the gap between a turn and its export
(capped at 60s), so it costs nothing in the case it exists for.

This replaced a rule that gave Claude a single writer - the exporter -
for every session. That rule had one failure mode and no error path for it: an exporter that
stops producing takes every Claude session's cost to zero, and because the ledger cannot tell
*nothing was spent* from *nobody wrote it down*, the dashboard reads `$0.00` with nothing
amiss anywhere. If that happens now, only discovered sessions are affected, and **Settings →
Cost** says so in as many words instead of leaving the gap to be inferred from a total that
looks complete.

That warning is judged on the export ARRIVING, recorded as each one lands rather than inferred
from the rows it produced. Both alternatives are unsound: a driven session's datapoints are
deliberately discarded, so a healthy exporter on an embedded fleet writes no row at all, and rows
live for 180 days, so "has one ever existed" would keep reporting healthy for months after the
exporter fell silent - the very regression the warning is for. It also has to see recent session
spend before it fires, because silence on a machine nobody is using reports nothing missing, and a
panel that warns about a quiet weekend is one you learn to scroll past.

#### When a managed policy decides where metrics go

An organization can manage Claude Code through a device management profile or a
`managed-settings.json` file, and **a managed policy always wins**. It outranks
`~/.claude/settings.json`, so the Cost switch's `env` block can be in place and still lose. The
usual case is a policy that sets `OTEL_EXPORTER_OTLP_METRICS_ENDPOINT` to the organization's own
collector. The OpenTelemetry SDK prefers that signal-specific variable to the generic
`OTEL_EXPORTER_OTLP_ENDPOINT` the switch writes, so every discovered session reports there and
never here. Mission Control never overrides, edits or writes a managed setting.

What it does is name the cause. While Cost is on, the daemon reads Claude Code's macOS managed
settings, highest precedence first:

1. `/Library/Managed Preferences/<user>/com.anthropic.claudecode.plist`, the per-user profile;
2. `/Library/Managed Preferences/com.anthropic.claudecode.plist`, the machine profile;
3. `/Library/Application Support/ClaudeCode/managed-settings.json`.

The highest-priority location that is present decides. **Settings → Cost** then shows, in
place of the generic warnings and without waiting for a week of silence:

| The policy | The panel says |
|---|---|
| sends metrics to a host other than this daemon | "Your organization's managed Claude Code policy sends metrics to `otel.example.com`, so the estimate covers only sessions Mission Control runs. Sessions you started yourself in a terminal are not counted." |
| sets `CLAUDE_CODE_ENABLE_TELEMETRY` to `0` or `false`, or `OTEL_METRICS_EXPORTER` to `none` | "Your organization's managed Claude Code policy turns Claude Code's metrics off, so the estimate covers only sessions Mission Control runs." |

On a Mac Mission Control recognizes as [managed by an organization](observability.md#organization-defaults),
that organization's name replaces "Your organization's". Sessions Mission Control runs are still
counted either way, because their cost comes off the driver's own stream.

The read is narrow. Only four `env` keys are kept - the two endpoints, `OTEL_METRICS_EXPORTER`
and `CLAUDE_CODE_ENABLE_TELEMETRY` - and only the endpoint's hostname ever leaves the reader:
never its scheme, port, path, query or credentials, and never any other key in the block.
Nothing is logged. Profiles are read with `plutil -extract env`, and the JSON file up to
64 KiB. A location that is not there gives way to the next, and so does a JSON file that parses
with no `env` key. A location that is present but cannot be read stops the read, because a
lower-priority file cannot speak for one Claude Code obeys first. That covers a failure, a
timeout, an oversized file, unparseable content, a file that cannot be stat'ed, and a profile
with no `env` key, which `plutil` reports the same way as a failure. Mission Control then claims
nothing, and the panel reads exactly as it does on an unmanaged machine. The answer is cached
and refreshed in the background - when a file's modification time or size changes, and
otherwise every minute - so the dashboard's poll never waits on it. `MISSION_MANAGED_SETTINGS_ROOT` moves the
root of all three paths, which is how the tests use fixtures instead of the real policy.
Claude Code's Linux managed path is not read.

#### What the app spends on itself

The Foreman and the GitHub Inspector call models on their own schedule, with nobody asking them
to. That spend is real - on a busy fleet it is the largest thing running when you are not
looking - and until it was attributed it was also invisible: a `codex exec --ephemeral` run
writes no rollout file and exports nothing, while a headless Claude run *does* export
OpenTelemetry, but under the fresh session id every headless run mints, so it landed in the
ledger under a key belonging to no session detail and was silently counted as session spend.

Both now report themselves per subsystem and role. The Foreman's triage, full review,
work-item verification, and backlog planning are separate from the GitHub Inspector's PR reviews
and follow-up replies. The app's own background jobs (session goals, task titles, the away digest,
workflow context, inbox summaries, ensemble comparison, voice routing and the worktree cleanup
check) report themselves too, each under its own `job:` role. The Spend popover adds them up as
one **Background calls** entry, because each is small. Hover **Automation today** for the split.
Keeping the roles separate is the point: it makes "is shadow triage worth what it costs" and "did that prompt fix
land" questions the app can answer, which one undifferentiated automation bucket could not.

**This is a separate line, not part of the fleet total.** Session cost is work you asked
for; this is the overhead of having that work watched, and it moves while nothing else is
happening - rolled together, a quiet morning with a busy GitHub Inspector would read as fleet
activity with no way to see which half moved. The two are each independently true and can
be added by anyone who wants one number.

The runs are valued exactly as everything else is: Claude runs carry the cost the CLI
calculated (`reported`), Codex runs are priced from the same versioned Standard API
snapshot an interactive Codex session uses (`api-equivalent`), and a model with no verified
rate stays honestly unpriced. Each row is keyed to the run's own id - Claude's
`session_id`, `codex exec`'s `thread_id` - so a retried report cannot double-count, and a
Claude run's OpenTelemetry twin is recognised by that same id and excluded from session
spend rather than billed twice.

Each automation charge also records what it was for, in the `spend_context` table: the task,
conversation, pull request, workflow, round and judge it belongs to, as far as the caller knows
them, plus the reasoning effort on its ledger rows. A finished workflow review records the
judge's own verdict on the one call that gave it, so a review that needed a retry still counts as
one review. A field the caller does not know stays empty. It is never guessed. No screen shows
these links yet.

Judge calls made before this was recorded are matched once, after an upgrade, before the first
cleanup of the workflow history that identifies them. A charge is matched only when exactly one judge call
by the same provider finished within the 50 ms after it, with the model telling apart several. A
failed call counts too, because it was also paid for, but only the accepted call of a finished
review carries a verdict. If two charges fit the same call, neither is matched. Matched rows are
marked `matched` instead of `exact`, and leave the task and pull request empty. A charge with no
single answer stays unmatched. Its cost is counted either way.

The Foreman worker never writes the database, so it reports over
`POST /api/usage/automation`; the daemon prices and records the report. Valid reports are
buffered durably in the state directory before delivery, retried with backoff, and recovered
after a worker restart. Because each entry represents spend from a run that already
finished, the buffer has no retention limit: it trades unbounded growth during a daemon
outage for never discarding spend, and its small entries drain as soon as the daemon
acknowledges them. **Waiting is the default for every failure**, and only a body the daemon
has definitively refused - a schema rejection, or a runner it has no pricing for - is set
aside - and only that daemon's own verdict counts, because only it is durable. A daemon
mid-rolling-upgrade that has no `/api/usage/automation` yet, a rate limit, a timeout, a
payload limit that may belong to a proxy rather than the daemon, a status nothing here
anticipated: all of those simply hold, and land by themselves once the condition clears,
with nobody involved. That direction is deliberate, because the
only unacceptable outcome is losing an already-paid-for run, and holding one costs a stalled
queue that resolves itself. A definitively rejected report is still not deleted: it moves to
a `foreman-spend-quarantine.<id>.json` file so it cannot stall the reports behind it, and
stays there for you to re-send. Nothing drains that file automatically, since re-queueing a
body the daemon has already refused would loop forever; the worker logs an error naming the
file when it puts something there. If that file is ever unreadable - corruption, a
hand-edit - its bytes are moved aside to a `.unreadable-*` name rather than replaced, since
every entry in it is a run that was already paid for. The daemon holds up the other end of that contract: it
acknowledges a report only when the row was written or there was genuinely nothing to write,
and answers 422 for one it cannot record at all - a runner a newer worker named that this
build has no pricing for - so the sender quarantines it instead of treating silence as
success. The buffers are not a second ledger, and duplicate
delivery is harmless because each row is keyed to the run's own id. Attribution deliberately reads the fresh
run's returned envelope instead of giving runs a reusable session id: the Foreman must review
many sessions without one conversation's context bleeding into the next.

Terminal Claude plan meters need the [opt-in statusLine wrapper](#status-line-optional)
(`npm run install-statusline`); embedded Claude SDK sessions repopulate them automatically.
That SDK lookup is optional live enrichment: a failure neither interrupts the session nor
clears the last valid account gauge, and it never writes cost - a driven session's cost comes
from its `result` frames and a discovered one's from OpenTelemetry, never from this lookup.
The estimated-cost figures don't need the wrapper, and Codex's windows need
neither - they ride in the exact rollout file reported by app-server and read by the same
runtime metadata poller that supplies model and context figures. Telemetry and the terminal
wrapper remain separate opt-ins because they are two different asks of your config - one adds
an `env` block, the other rewrites the command that draws your terminal line. Only `--telemetry`
adds the block and only `--uninstall` removes it: re-running `npm run setup` or any other
installer leaves an existing block exactly as it found it, so **Settings → Cost** stays the one
switch.

Claude's last reported windows are saved in the daemon database and restored automatically
after a restart, even when Claude cannot provide another report because its quota is exhausted
or usage lookup is unavailable. Each window shows when its value was recorded and its reset
countdown. Repeated identical reports keep that recording time; a partial report updates only
the window it carries. This saves reported percentages, never estimates quota from token cost.

After a Claude window resets, its saved bar remains visible as **last reported**, with
**Reset passed · awaiting update**. It no longer produces a quota warning or runway projection;
the current percentage is unknown until another usage report arrives. If Claude has never
reported usage, the Spend popover says **Claude utilization unavailable**, with no invented
zero-percent bar. The next valid report updates the display automatically. Codex windows still
disappear when their reset time passes.

Mission Control treats a report that carries the 7-day window but no 5-hour window as the
signal that the account has no 5-hour limit, and clears the saved 5-hour window on it, even one
whose reset has not passed. This is an interpretation, not a documented Claude guarantee. It
rests on two observations. Both transports read the two windows from one payload: the statusLine
`rate_limits` block and the SDK usage response. And as of 2026-11-13, Claude's pricing page lists
a 5-hour limit for Pro and Max but "No 5-hour limit" for verified Ultra (formerly Max 20x)
accounts. On Ultra the **Claude · 5-hr window** bar therefore goes away on the first 7-day-only
report instead of waiting for an update that will never come. Pro and Max are expected to keep
reporting both windows and keep their bar. If Claude ever sends one of those accounts a 7-day-only
report, its 5-hour bar disappears until the next report that includes the window. A 5-hour-only
report keeps the saved 7-day window, because every plan has a weekly limit.

**Every dollar figure is one API-equivalent estimate.** Session surfaces mark it `≈$`; so does
the cost chip, and the Spend popover says so once in its footer rather than five times.
**Automation** follows the valuation described above. Claude Code calculates its rows from request usage; Mission Control prices
Codex requests at an immutable snapshot of OpenAI Standard API rates, including cache and
long-context rules.
Estimator provenance remains on each session, but both values have the same economic
meaning: neither is Pro, Max, or ChatGPT plan spend, credits consumed, or an invoice. The
session and automation windows degrade independently. If any row in either window has no
verified price, that window reads **partial**; an incomplete session window also withholds
cost/PR rather than presenting a known subtotal as the complete estimate.

Enabling it writes six keys into your `~/.claude/settings.json` `env` block (see
[Configuration](configuration.md#configuration)); the edit is surgical, your other settings and comments
are left byte-for-byte intact, and switching it off removes only the keys it added. It
has to be a settings-level `env` rather than a per-spawn variable because Mission Control
sees sessions it didn't start.

Ledger rows are kept for **180 days**. Older rows are deleted a whole day at a time, once that
day's totals are final in the [cost summaries](database-and-migrations.md#cost-summaries), which are
kept. Nothing depends on whether the session is still open, because a finished session's cost is
exactly when the record starts being interesting.

Codex ingestion covers the main rollout only. Separate subagent rollouts are not assigned
to a parent by cwd or timing because that relationship is not proven. The standard-price
snapshot includes all shipped Codex choices, plus `gpt-6.3-astra`, and older OpenAI text/code
models (GPT-5, GPT-4.1, GPT-4o, and o-series). The exact supported ids and rates live in
`src/shared/codex-pricing.ts`, verified against [OpenAI pricing](https://developers.openai.com/api/docs/pricing)
and the linked model reference pages, most recently on December 27, 2026. Astra includes cached input,
cache writes, and the surcharge above 272,000 input tokens. GPT-5.6 rates reflect the current
published prices, including Sol's promotional rate, available at least through November 21,
2026. These are Standard rates; Fast, Batch, Flex, and regional uplifts are not applied.
Unknown model variants remain unpriced until their official rates are verified.
On daemon startup, previously unpriced rollout and automation rows are valued when the
installed snapshot now recognizes their model. Already-priced history keeps its original
snapshot and amount, and token counts and ingestion cursors do not change. Recovery failures
are logged and retried after one minute; live usage ingestion continues after the failed pass.
Each harness's recovery pass is synchronous and atomic: a large historical backlog can delay HTTP, SSE, and
live ingestion until that pass finishes. Batching is not implemented; introducing it would
require a resumable partial-commit contract in place of whole-pass rollback. Models without
a published cache rate remain unpriced when either cache reads or cache writes are reported.
Claude models,
including dated ids and long-context variants, use Claude Code's reported cost without a
model allowlist; a missing reported cost is never guessed.
Claude's estimate can include provider-priced server tools such as web search; Codex
rollouts do not currently expose every separately billed hosted-tool fee.

#### Cost dashboard (preview)

Switch on **Cost dashboard** in **Settings > Feature flags** and **Settings > Cost** opens on a
Dashboard tab. The page's own settings move to the **Settings** tab beside it.

The headline is what a merged pull request costs: everything ever spent on the pull requests that
merged in the period, on any day, over how many merged. Coding, Reviews and Foreman count. Tick
**Planning** to add each pull request's share of the plan it carried out.

| Section | Answers |
|---|---|
| **Cost per merged pull request** | The average, the median, the cost per changed line, each part, and the trend by week or month |
| **Insights** | What is worth looking at, with the numbers behind it. Select a card to show the figures it is about |
| **Breakdown** | Cost by any one or two of provider, model, effort, judge, workflow, work stream, repository, task type, size and part. Select a row to filter the page by it. **All spending** counts everything spent in the period, merged or not |
| **Reviews** | What each workflow and judge cost, how often a review failed, and what each failed review cost. Expand a judge to compare the models it ran on |
| **Pull requests** | Each merged or closed pull request with its cost, size and review rounds. Open one to see its cost by part and model. An **Outlier** costs more than three times the median for its size, once 20 of that size have a cost in view |
| **Where the money went** | Every dollar spent in the period, once, including work that led to no merged pull request |
| **Data quality** | How much has no known price, was matched to its pull request afterwards, or could not be linked |

The headline goes by the day a pull request merged, and **Where the money went** by the day of the
charge, so the two totals differ. **≈** marks a figure that includes charges matched to their owner
afterwards, and **Hide estimates** leaves those out. **+** marks a figure that leaves out charges
with no known price. Every filter is in the address, so a view can be bookmarked or shared between
windows.

**Insights** has at most one card for each of these, its largest. A rule with too little data shows
nothing.

| Card | Shown when |
|---|---|
| **Effort** | One model's median cost on one size of pull request is at least 25% higher at the higher of two effort levels, with 10 merged pull requests at each |
| **Models** | Two or more models each did most of the coding on 10 merged pull requests of one size. It names the one with the lowest median |
| **Judges** | A judge failed fewer than 5% of 50 or more finished reviews. Failing that, a judge costs at least 25% more for each failed review than the cheapest one |
| **Review rounds** | 10 merged pull requests needed a second round. It counts reviews only, because the coding between rounds is not recorded by round |
| **Outliers** | A pull request costs more than three times the median for its size |

They look at 90 days or more, because a shorter period rarely has enough pull requests to compare,
and each card names its days. Selecting a card widens a shorter page to match. A judge's card counts
its reviews whether or not their work merged, so it opens the breakdown of all spending. Some older spending
was shared evenly across several pull requests, which would make them look alike. The effort and
model cards leave out any part of the cost that has some, and say which parts they counted. The
cards describe what was spent and do not prove a cause: harder work may simply have been given
more effort.

While the dashboard is on, the Spend popover, the Ship log and the Line all show its cost per merged
pull request over the last 7 days, read again at most once a minute. They leave it out while past
charges are still being read, and in a week that merged nothing. Off, they show today's figure.

**Pull request sizes** at the foot of the page sets how many changed lines make a low or a medium
pull request (300 and 1,200 to start with), and which files do not count, such as lock files and
generated code. Documentation never counts. New limits apply at once. A new file list is worked in
within seconds, without asking GitHub again. Both are also available to sessions as
`costDashboard.sizeBands` and `costDashboard.ignoredPaths`.

After an upgrade the page fills in as past charges are read, and says how far it has got.

A session can ask the same questions with the read-only [`cost_report` tool](#review-channel-mcp).
Its answers come from the same summary, so they match the page.

### Remote Control

Remote Control lets you reach a running Claude Code session from
[claude.ai/code](https://claude.ai/code) and the Claude app on your phone. It is a preview
behind the `remote-control` [feature flag](feature-flags.md) and is off for every session until
you turn it on. It is turned on from the dashboard. No MCP tool turns it on, and the routes
refuse a caller that carries an agent marker (the machine token, a scout credential or an agent
actor header), which includes a phone user steering a session. They also refuse a request that
does not look like the dashboard's own page: a browser's `Sec-Fetch-Site: same-origin`, or an
`Origin` that names the daemon's address. That is a context check, not authentication, and it
asks for no desktop click. A local process that sends no agent marker and forges those headers is
served as the dashboard. See [security](security.md#remote-control).

**Agent SDK sessions.** A Claude session on the Agent SDK runtime shows a **Remote Control**
switch in its header, beside the permission mode. It shortens to **Remote** when the header is
narrow. Switching it on opens a confirmation every time. The confirmation names the session and
says who can reach it: anyone signed in to your claude.ai account, on any device. It also shows
the session's permission mode against what a phone user can do in each mode:

| Permission mode | What a phone user can do |
|---|---|
| Manual, Accept edits or Plan mode | Chat and steer. Tools that need approval are declined and relayed to the phone, where you can approve them. |
| Auto | Everything Auto mode allows without asking. |
| Bypass permissions (full access) | Run any tool, including shell commands, with no approval. |

A mode with no row (Don't ask, or a mode not observed yet) marks none. While it connects, a band
under the header says **Remote Control connecting…** for up to 60 seconds. Once it is on, the band
shows the time it came on, the link, **Open** and **Copy link**. If the CLI refuses, the band
shows the CLI's own message, **Try again** and **Turn off**, and the switch reads off in the
error tone.
Switching it off asks no confirmation. The board card's foot line shows **Remote** while it is
on, **Remote…** while it connects and **Remote failed** after an error.

It stays on across restarts. Each new Agent SDK query of the session (a daemon restart, a wake
from hibernation, a reopen, a preflight or sign-in recovery) re-enables it, reattaching the same
remote session, so the phone keeps working. When the CLI refuses to reattach, Mission Control
starts a new remote session and shows one notice: "Remote Control moved to a new link. The old
link no longer opens this session." Dismissing the notice hides it for that move in this
browser. It ends only with the session: when its task completes, is cancelled, rescheduled,
reclaimed or removed, when you Kill it, and when you **Continue in terminal**, whose
tooltip says so. Every other stop keeps it for the next launch, among them hibernation, daemon
and sign-in restarts, dispatch cleanups and a resident's relaunch. Copilot never offers it.

**Terminal sessions.** A Claude terminal session shows **Send /remote-control** in its header
instead. It types the CLI's own `/remote-control` command into the pane and works only while the
terminal is at its prompt; while a turn runs it is disabled with "Available when the terminal is
at its prompt". The result, "Sent: check the terminal for the link.", is a toast that stays until
you click it or Dismiss it. Mission Control does not track Remote Control in a terminal session.

**Messages from the phone.** A message you type on the phone or on claude.ai/code into a session
with Remote Control on is your own steering. The conversation shows it as yours ("you"), in the
Remote Control cyan, tagged **via Remote Control (Android)** with the device Claude Code names
(Android, iOS or Web). In the terminal view its host is `you@claude.ai`. The card works while
its turn runs and goes idle when the turn ends. Goal takes it as your instruction, and Foreman
reconciles it like a message you sent from the dashboard. What the CLI does with a phone
message sent while a turn is already running has not been checked on a real phone yet (step 5
below). Mission Control handles both shapes it could take: a turn of its own that starts after
the running one, or a queued message taken into the running turn, which is kept and tagged.
With the `remote-control` preview off the same turn reads as your plain message, untagged.

Mission Control tells a phone message from its own by the ids on what it sends: every message
the dashboard, the outbox or the daemon writes to the session carries one. A turn the CLI starts
for any other command is the phone's. Its text comes from the CLI's prompt hook while it runs and
from the transcript row Claude Code writes for it, which records it as typed by a person on
another device, once it ends. The row's words are the ones Goal keeps. If your own
`~/.claude/settings.json` prompt hook also reports the message, it is captured into Goal once.

The link is yours alone: it is never logged or written to reports, telemetry or evidence. Only
the dashboard's session list and event stream carry it; an agent, a script or any other reader
gets the state without it. See
[security](security.md#remote-control).

#### Working through the inbox from the phone

With Remote Control on, you can ask the session from the phone to go through your Mission
Control inbox ("anything waiting for me?"). The agent lists cards with `remote_inbox_list`,
shows them one at a time and records the answer you give in your next message with
`remote_inbox_answer`. A task session sees and answers only the cards it filed. A resident sees
the whole inbox. Every kind of card can be answered: questions, plan decisions, reviews, intent
cards and goal changes. A goal change can be kept from the phone, but confirming the new Goal
stays a click in the desktop app, as it is for every other surface.

The answer is recorded as yours, as if you had clicked it on the dashboard: the asking agent,
workflows, managed-plan approval and Foreman all read it as the operator's. The answered card
shows **Answered via Remote Control (Android)**, naming the device once the turn ends, followed
by the phone message that answered it.

Mission Control accepts a phone answer only when all of these hold, and otherwise the tool
returns one sentence saying why:

- the `remote-control` preview is on and Remote Control is on for the session;
- the call is made inside a turn you typed through Remote Control, and Mission Control has
  that turn's text;
- the card is still waiting, and the session may answer it;
- the card was first shown in an earlier Remote Control turn of this session, either by a list
  call or by being relayed as a tool approval card.

The last rule means the answer comes from a message you sent after the card was shown to you.
In the turn that shows a card, the agent cannot answer it, so text it reads while working (a
file, a web page) cannot make it approve its own call.

**Questions while Remote Control is on.** A question the session files with `request_input`,
`request_plan_decisions` or `request_review` while Remote Control is on does not hold the turn.
The tool answers at once that the question is filed, not answered, so the phone turn can end and
show it to you, and your answer arrives later as a message. A question answered from inside the
asking session's own phone turn is delivered by that tool call, so no second message follows.
Tools that act on your answer within the same call, such as proposing an intent change, still
wait for it. A call that was already waiting when Remote Control came on keeps waiting; answer
it on the dashboard or from the phone, and the waiting call receives the answer.

**Approvals.** In a turn you typed on the phone, a tool call that would otherwise stop and ask
for permission (in Manual, Accept edits or Plan mode) is declined at once instead of holding the
phone turn. Mission Control files an **Allow Bash?** card (named for the tool) showing your phone
message and the exact call, and the agent tells you what it wants to run and why. If you agree,
the agent answers the card with **Allow once** in your next message's turn and makes the same
call again, which runs. The
allow covers that one session, tool and input (in any key order), once, within 10 minutes; a
second identical call is declined again. If you say no, the agent answers the card with **Deny**.
**Deny**, or no answer, stores nothing. Repeating the same call before the card is answered
points at the same card rather than filing another. You can also
answer the card on the dashboard; the agent is then told whether to make the call again. Only
your answer allows the call: an approval by Foreman or by another session stores nothing. An
unanswered card leaves the session waiting on your answer, like any question it filed. A
daemon restart drops unused allows and disconnects pending approval cards from their tool calls.
Request the call again to get a fresh approval. Turns started from the dashboard keep holding their
approvals in the conversation as before, and the `AskUserQuestion` tool is never relayed.

The two tools are pre-approved, and the agent is given a short "Remote Control" section of
instructions, on Claude Agent SDK sessions launched while the preview is on. A session launched
before the preview was turned on gets them at its next launch; Copilot never does.

#### Checking Remote Control by hand

Real Remote Control cannot run in CI. `scripts/manual/remote-control-check.ts` drives the Agent
SDK directly on your own sign-in (it spends tokens): it enables, waits for phone turns, restarts
and reattaches, then disables, writing the link only to its own log. Then check the built app:

- **Step 1.** Turn Remote Control on for a real task session; the link opens the session on the
  phone.
- **Step 2.** From the phone, send "reply with pong". The conversation shows it tagged
  **via Remote Control (Android)**, the card works and then idles, and Goal and Foreman show it as
  your instruction.
- **Step 3.** Have the session file a `request_input` card from a dashboard turn, then ask from
  the phone "anything waiting for me?" and answer it. The card shows **Answered via Remote
  Control (Android)** with your message, and the agent continues with your answer.
- **Step 4.** In Manual mode, ask from the phone for a shell command (for example "run `ls`").
  It is declined, an **Allow Bash?** card appears, and the agent asks you on the phone. Say yes;
  the command runs once. Ask for it again and it is declined again.
- **Step 5.** Send a phone message while a dashboard turn runs; record what happens.
- **Step 6.** Send a dashboard message; record whether it shows on the phone.
- **Step 7.** Restart the daemon; the same phone session keeps working.
- **Step 8.** Launch a Claude Code resident whose profile has
  [Remote Control on while running](residents.md#remote-control), then **Restart on new
  profile**. Record whether the new run kept the same link or moved to a new one. Run the script
  with `--resident-relaunch` first: it resumes the conversation into a new agent session and
  reattaches the first remote session there.
- **Step 9.** Turn it off; record what the phone shows. Complete the task; the phone session ends.
- **Step 10.** On a terminal session, **Send /remote-control** at the prompt; it is refused while
  a turn runs.

The script logs each phone message as the daemon parses it (`remote turn ...` lines), and walks
steps 2, 5 and 6 at the SDK level before you check them in the app, and step 8 with
`--resident-relaunch`.

### Let a session steer other sessions

In the Mission Control desktop app, open a session's Conversation tab and open the **Session control** icon menu,
to the left of the chat/terminal view menu. Choose **On** under **Control other sessions**
to let that session act on your behalf across the other live sessions. It always starts off.
The grant belongs to the controller, so targets do not need their own control enabled. You can revoke it
at any time; subsequent reads and actions refuse immediately. An action already accepted
may finish. The grant lasts only for the current conversation, task and work episode in this
daemon run. A reset, replacement conversation, different task, session removal or Mission
Control restart requires another explicit opt-in. There is no global, dispatch or task default.
The one exception is a [resident](residents.md#session-control) whose profile turns
**Control other sessions** on: launched with a click in the desktop app, its run gets the grant,
and the grant survives a restart only when the conversation, task, working directory and work
episode all still match.

Changing this setting requires a real desktop click. Browser dashboards show the menu's options disabled.
The adjacent **Conversation view** icon menu lets you choose **Chat** or **Terminal** for this session.
The desktop app must own its daemon: if it reused a standalone daemon, stop that daemon and
reopen the app. Local HTTP requests cannot grant control, even with agent credentials or
forged browser headers.

#### When a session asks for control

A session that needs this grant can ask for it with the `request_session_control` tool, giving a
reason. The ask appears as a **Permission** card in the attention inbox,
showing the session's name and its reason verbatim, with **Decline** and **Accept**.
Sessions are guided through their operator-input instructions, `request_input`'s tool description,
and cross-session `403` refusals from `read_sessions`, `control_session`, and workflow tools to
call `request_session_control` rather than asking through `request_input` (answering a question
cannot grant access). Copilot and read-only inspection residents stay excluded from this hint.

- **Accept** gives the session exactly the grant the menu above gives, through the same real
  desktop click. A scripted click, a browser dashboard, an agent, Foreman or another session
  cannot accept it, and the browser shows Accept disabled. The ask is not a review, so it never
  appears among the session's reviews and no review answer can approve it.
- **Decline** works anywhere and grants nothing. The agent is told not to ask again unless you
  tell it to.
- Turning control on from the menu also answers a pending ask.

The tool blocks until you decide and then returns `granted`, `declined`, or why the ask ended
without a decision. `granted` records your decision when you made it, not current authority:
turning control off later, or a reset, ends the grant without changing that answer, and the
session's `read_sessions` and `control_session` calls then refuse. An ask lasts as long as the conversation that raised it: a reset,
replacement conversation, different task, the session ending or a daemon restart withdraws the
card. A session that already holds the grant is answered
at once, and a repeated call rejoins its one pending ask without changing the reason you are
reading.

The session uses two Mission Control tools:

- `read_sessions` lists other live sessions, each with a compact `blocker` summary (`null`
  when it has none). Pass `blocked: true` to list only blocked sessions. Supply `sessionId` to inspect a target's state,
  pending review prompts, native approval/question dialog, outbox and work queue. The top-level
  `queue` contains full items with their ids, revisions and proposed payloads, or is `null`
  when the target has no queue. Set `transcript: true` to include a bounded recent conversation window.
- `control_session` takes that target's `sessionId` and a typed `command`. It supports
  messages, interruption, native menu/form answers, review approval/rejection/answers/dismissal,
  outbox delivery/recall/retry/mark-sent, work queue add/edit/remove/approve/reorder, renaming,
  model, effort and permission-mode changes, and the two blocker actions
  `flag_blocker_reply` and `clear_blocker` (see [Blocked sessions](#blocked-sessions)), and
  `complete` (see below). Use current request ids, option labels and
  revisions from `read_sessions`; stale choices and unsupported runtime controls still refuse.
  `queue_approve` requires the inspected item revision. A changed proposal invalidates that
  revision and any earlier approval, so read the new text before approving it.

For example, after inspecting the target:

```json
{"sessionId":"sdk:target-id","command":{"action":"message","text":"Focus on the failing parser test first."}}
```

Messages are marked **Delegated session** in the live conversation, in their own pink colour
and with the controller named beside the tag (**from Controller**). The name is the one the
controller had when it sent the message, so it still reads after that session ends. Unlike the
other bylines, the sender is recorded durably, one row per delivery, and bound to the
transcript turn the first time the conversation is read, so a daemon restart does not hand the
message back to you, and identical words sent by two controllers each name their own sender
when the second is sent after the first one's message has arrived.
A later turn you type with the same words reads as yours, even when nobody had the target open
in between: each delivery claims the first turn with its words written to the transcript after
it was sent, so neither a turn you wrote just before it nor a later repeat is mistaken for it.
If you send the same words while the controller's message is still on its way, so that either
turn could be written first, neither is labelled: the message is never credited to the
controller when it might be yours, nor labelled as Foreman's. A draft you paste without
submitting counts as a send, because pressing Enter sends it. A send of yours that is refused
before anything reaches the session does not count as a race. The same holds between two controlling sessions: if both send
identical words before either message reaches the transcript, neither is labelled, because
either could have arrived first. A second controller sending after the first one's message has
arrived keeps both labels. Review answers retain
`session:<controller-id>` attribution and remain visible after reload. They are not recorded
as direct human approvals for managed plan publication. The daemon's session event ledger
records the controller, target, action and HTTP outcome without recording the message body.

`complete` is the **Complete** button, delegated. It records the target's current task as done
with the controller's `outcome` (`completed` when omitted) and then closes the target session,
in that order, through the same routes the dialog calls, so a stop that fails never leaves the
outcome unwritten. Its two confirmations mean what the dialog's do and are never implied:
`satisfyDependents: true` releases tasks declared to wait on this one without a merge, and a
scout whose report is not archived is refused with the exact problems until a repeat carries
`confirmIncompleteScout: true`. A target with no task refuses, as the dialog does.

```json
{"sessionId":"sdk:target-id","command":{"action":"complete","outcome":"Fix merged in #42"}}
```

These tools cannot change the controller grant or global settings, delete sessions, or reset
worktrees. A session closes only through `complete`, with its task recorded first. The target's normal runtime and resource guards continue to apply. See
[Security](security.md#delegated-session-control) for the caller identity and local trust boundary.

#### Confirming a relayed Goal amendment

**Relayed Goal amendments** (`relayed-goal-amendments`) is on by default (turn it off under Settings → Feature flags → Advanced). A controller with **Control other sessions** can use `read_sessions` on a running Ship or Bugfix session to read its resolved Goal. With `control_session`, choose `propose_goal_amendment`, supply the instruction in `text`, and specify the exact passage in `edit.replaces` and its new wording in `edit.replacement`. The passage must occur once, and the target's bound workflow must still be waiting for its first run. The delivery receipt includes `amendmentReviewId` when the daemon files the confirmation. If delivery succeeded but the request could not be filed, the receipt explains why in `amendmentError`.

In the desktop attention inbox, compare **Current Goal** and **Proposed Goal**. The sender and delivered instruction have separate fields. Expand **Delivery details** to inspect the target session and task. A pending amendment holds completion while the session remains available for addressed follow-ups. Select **Confirm amendment** and submit. That click advances the Goal revision for Foreman and the next workflow run. The opening ask and the controller's attribution stay in the record. If a workflow starts on the target conversation during delivery, the delivery receipt reports that no confirmation was filed, even if the binding has since been removed. If the proposal is already in the inbox when the workflow starts, the first submission freezes the current Goal. The proposal releases its Foreman hold and stays in the inbox for reference. Pausing, archiving, or removing that binding cannot revive the proposal. A proposal from an earlier preview that lacks a binding record also needs to be filed again before the operator can confirm it. A proposal also releases its hold if its Goal revision or target conversation changes, its task ceases to be the session’s running implementation task, or the flag is turned off. Re-enabling the flag restores the hold for proposals still eligible for confirmation. Other open questions keep their own completion holds. **Keep current Goal** closes a proposal with the current contract in force. If the target conversation, task or Goal has changed, request a fresh proposal to make a further amendment. Ordinary controller messages continue to deliver directly.

### Blocked sessions

A session that cannot go on because it is waiting on **someone or something other than you**
records a **blocker** with `report_blocker`: what it is waiting for (`reason`), who owns the
answer (`waitingOn`), the condition that unblocks it (`resumeWhen`), a `kind` (`question`,
`dependency`, `service` or `other`), an optional http(s) `referenceUrl` to where the question
lives, and optional Markdown `details`. There is no operator kind: a decision you can make goes
through `request_input`, and `report_blocker` is refused while the session is waiting inside a
`request_input` call of its own. A question filed with
[Ask without stopping](#asking-without-stopping) does not refuse it, because its agent kept working. It is also refused once the session's task has finished,
since nothing would clear a blocker stored against a done, failed or cancelled task.

The blocker is stored in SQLite under the session's note key, so it survives the turn ending,
an exit, a daemon restart and a `/clear`. It ends when the session calls `clear_blocker`, when
you or a controlling session clear it, when the task it was reported for reaches a terminal status
(merge settlement, Mark done, cancel, fail), or when no session has held its key for the goal
pruning window. A later `report_blocker` updates it and keeps its start time; after a reply was
flagged, it means "I checked, still blocked", clears the flag and records the check.

While it stands, every idle-triggered automation leaves the session alone without marking
anything complete: prompted completion (the work-cycle generation is not consumed, so it can
still complete after the blocker clears), queue drain and the wrap-up ask, pre-PR ship
recovery, review follow-through, backlog autopilot assignment, stack readiness for dependents,
workflow resumption and evidence-preparation recovery, and the stuck-session alerts. Your own
queued turns, delegated messages, restart continuations and merge settlement still run. The
daemon enforces the hold too: it refuses Foreman's free-text writes, the wrap-up ask, queue
items moving forward and ship-recovery claims for a blocked session. Foreman can still answer
a blocked session's review, menu or form, which can only respond to the question on screen.

On the Board a blocked card has a red spine and border and an always-drawn **Blocked · 3h**
flag. Its kind, reason, waiting-on, link and **Reply flagged** pill are optional
[Board card items](ui.md). An idle blocked session is drawn where **Settings → Display → Blocked
sessions** says: a lane under Needs you (the default), a red frame at the top of Idle, or a
Blocked column of its own. See [Layout](ui.md#layout-console-or-board-in-settings).
The Conversation tab opens with a red band: one row with the kind, the reason, how long it has
stood and two buttons. **Flag reply** marks a likely answer (with an optional note and link)
without clearing anything or messaging the session, and **Clear blocker** ends the hold. Click
the reason to expand the row in place to every other field and the collapsible details. A
flagged reply prints under the row either way. The band never shrinks to make room for a long
conversation, so its buttons are always in view.

Residents and other controlling sessions use `read_sessions` with `blocked: true` to find
blocked sessions, `control_session` with `{"action":"flag_blocker_reply","note":"...",
"referenceUrl":"..."}` to flag a likely reply, a `message` to tell the session to check, and
`{"action":"clear_blocker","resolution":"..."}` to clear it. Every set, re-report, flag and
clear writes one `session_events` row naming its actor: `session`, `operator`,
`session:<controller-id>`, `task` for a terminal task, or `prune` for the pruning window.
`session_blocker_set` also records the kind and reason. `session_blocker_updated` records the
kind, reason, time since the blocker started (`sinceMs`) and whether it followed a flagged reply
(`checked`). `session_blocker_reply_flagged` records `sinceMs`. `session_blocker_cleared` records
how long the blocker stood (`durationMs`) and any one-line `resolution`.

### Waiting for long-running local commands

Mission Control's dispatch instructions for Claude Code, Codex, and Pi favor a completion
notification or a wait that returns when the command exits. If a running command needs polling,
the agent should do independent work first, check near the expected finish, and space out
subsequent checks within the harness's limits. A command waiting for input or reporting an
error can need attention sooner.

The same instructions tell the agent to declare every wait on background work with
`report_awaiting` before it waits, so the card shows the wait and its estimate rather than
reading as idle or stuck. That covers ending a turn, or pausing inside one, for more than about
two minutes while a background test run or build, CI checks on a pull request it pushed, a
monitor, or a sleep or scheduled wakeup it set is still running. The agent gives a realistic
`expectedBy`, declares again with a new estimate when it wakes and the work is still running,
and calls `clear_awaiting` when the wait ends inside the same turn or it cancels the work.
`report_blocker` is for someone other than you, or for something that will not wake the session
when it is done; see [Sessions awaiting a background process](#sessions-awaiting-a-background-process).

Codex exposes separate controls for the code cell, the subprocess, and the turn.

- Code-mode `functions.wait` observes an existing cell. It accepts a `yield_time_ms` of
  `600000` (ten minutes). Codex 0.173.0 applies a host-supplied maximum when configured.
  Mission Control sets no limit on that wait.
  [Codex cell runtime](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/code-mode-runtime/src/service.rs)
- An empty `write_stdin` polls the command itself and can return when the command exits. In
  Codex 0.173.0, `background_terminal_max_timeout` caps each poll at five minutes by default.
  [Codex configuration schema](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/core/config.schema.json)
- When available, `clock.sleep` accepts up to 12 hours and can end early on new input.
  Use the command's wait or completion notification when you need to react as soon as it exits.
  [Codex sleep handler](https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/core/src/tools/handlers/sleep.rs)

### Sessions awaiting a background process

A session that has handed work to a background process and will resume on its own when it
reports back declares that with `report_awaiting`: CI checks on a pull request it pushed, a long
build or test run started in the background, a monitor watching a deploy, or a scheduled wakeup
it set for itself. The declaration carries `what` it waits for (one line), its `wakeSource`
(`command`, `monitor`, `wakeup` or `other`), a required `expectedBy` (when the process should be
done, as an ISO 8601 date-time with a time zone, which must be in the future and no more than 240
minutes after the daemon receives it), an optional http(s) `referenceUrl` and optional Markdown
`details`. The declaration relies on the harness or another wake source to resume the session
when the work finishes.

`report_awaiting` is refused while the session has a `request_input` question pending, while it
stands on a blocker, and once its task has finished. A question for you never hides behind a
wait: a `request_input` asked while a wait stands ends the wait, and so does a `report_blocker`,
because a human answer outranks a process. A second `report_awaiting` before the session wakes
moves the deadline and keeps the start time, under a new id, so a Clear sent from a view of the
earlier declaration is refused rather than ending a deadline its sender never saw. Every Clear
from the dashboard or a controlling session must name the wait it was sent from, so one that
names none is refused as well.

The wait is stored in SQLite under the note key, so it survives a daemon restart, and it moves
with the note key whenever that rotates, as a blocker does. It ends on the
session's own next turn: the turn that declared it is seen to end first, and a turn that starts
after that is the wake, so the label drops with nobody clearing it. When Mission Control already
read the session as idle at the moment it declared (a turn too short for a discovery sweep to
catch, or hooks that arrived after the call), the declaring turn ends the first time its hooks
or its transcript report it idle after the declaration, so the next turn is still the wake. A
`report_status` made during that turn does not end it.
Your own message to the session, or a controlling session's, counts as a wake too. Mission Control's own nudges do not:
past the deadline Foreman, a workflow or a resident may type into the session again, and a turn
that follows one of their deliveries leaves the wait standing until the next turn that nobody in
Mission Control started. Each delivery is recorded on the stored wait as it is claimed, with a
fingerprint of its text, and matched to the turn whose prompt it is: that turn is the nudge, and
a turn with any other prompt, such as your message arriving first, is the wake. So two deliveries
are two nudged turns, a delivery that never lands is not counted, and a daemon restart between a
delivery and its turn changes nothing. A message you or a controlling session send through
Mission Control in exactly the words of a delivery still pending contests that delivery: nothing
says which of the two turns of those words is whose, so the first of them is read as the wake.
A message of yours that provably never lands lifts that contest again, unless another send of the
same words still stands; one whose outcome is unknown keeps it. A delivery claimed just before the session declares the
wait, whose prompt has not come back yet, is carried into the wait too. A turn whose prompt
arrives after it starts is decided when it arrives, even across a restart; a turn that never
reports one is the session's own wake on a session whose hooks report prompts, and uses up the
oldest delivery on one that never does (a harness without hooks, or an SDK launch with no prompt
hook). A turn a session without hooks starts and finishes between two discovery sweeps is
still judged, from the turn marker its transcript records, compared with the last turn already
judged in the transcript's own time, so a sweep that reads a nudge's turn late does not hide a
real wake that began before that sweep. Only confirmed readings of the
session's state count:
rediscovering a session after a restart is never itself read as a wake, and a turn already
under way when the daemon comes back is judged once a hook or transcript confirms it. If the agent wakes and the process is still running, it declares again. A declaration made
during a turn that Mission Control could not yet attribute still lets that turn use up the
delivery that started it, so the agent's next real wake is not mistaken for it. It also ends on `clear_awaiting`, when you or a
controlling session clear it, when the task it was declared for reaches a terminal status
(including a reset that cancels it), and when the session is removed after its process exits or
has not been seen live for three minutes, because the wake source it declared was its own and is
presumed gone with it. The exited card a missed discovery sweep draws is not that removal: a
process the next sweep sees again keeps its wait.

While a wait stands and its deadline has not passed, the same idle-triggered automation a
blocker holds leaves the session alone: prompted completion (without consuming the work-cycle
generation), queue drain and the wrap-up ask, pre-PR ship recovery, review follow-through,
backlog autopilot assignment, stack readiness for dependents, workflow resumption (the run page
says the session is waiting on a background process it started), workflow stall and evidence
capture-repair idle checks, and the stuck-session idle
rules. The deadline is the safety net: once it passes the hold lifts, the session reads as
**Overdue**, and the normal handling, the stuck-session and workflow stall alerts included, applies again.

On the Board a waiting card stays in Idle, under an **awaiting background work** rule at the top
of the column, soonest due first, and the column head counts them (**1 awaiting**), a pinned
resident that is waiting included, though its card keeps its pinned place. The card shows
**Awaiting** and what it waits for, its due time, and a deadline track that fills from when the
wait was declared to when it is due. Past the deadline the track turns amber with the overrun
hatched after the due tick, the card reads **Overdue** and how late, and it leaves the Awaiting
section for plain Idle. A wait never enters Needs you and never counts as work you owe. The
console rail draws the same section and a short track beside the row's state. The Conversation
tab opens with a grey band, where a blocker's red band would be: the wait, how it wakes, how long it
has been waiting, the same track with declared, now and due marked, an **Open** link and **Clear**,
which ends the hold without sending the session anything. See [Sessions awaiting a background process](residents.md#sessions-awaiting-a-background-process)
for how residents read them.

Every declaration, re-declaration and clear writes one `session_events` row:
`session_awaiting_set` and `session_awaiting_updated` record what, the wake source and the
deadline; `session_awaiting_cleared` records the actor (`session`, `operator`,
`session:<controller-id>`, `wake`, `exit`, `task`, `input`, `blocker` or `flag`), how long the
wait lasted (`durationMs`) and whether it was overdue.

### Review channel (MCP)

```sh
npm run build                    # builds the MCP server bundle
claude mcp add -s user mission-control -- node /ABSOLUTE/PATH/dist/mcp/server.mjs
codex mcp add mission-control -- node /ABSOLUTE/PATH/dist/mcp/server.mjs
```

(`npm run install-hooks` prints the exact `claude` command with your paths. The desktop
app's **Install Claude integrations…** does both at once, because each harness declares its
own CLI, its own env flag and whether it even has a scope to register under - Codex has one
registration and no `-s user|project` to choose between. A harness with no MCP client at all
would be reported as such rather than silently skipped.)

> **Adding or changing a tool means rebuilding the bundle.** Both the registration above and
> the dispatched-session `--mcp-config` launch the *built* `dist/mcp/server.mjs`, never
> `src/mcp/server.ts` directly - so a new or edited tool in the source is invisible to every
> session until `npm run build` (or just `npm run build:mcp`) refreshes that file, after which
> you start a **new** session to pick it up. Re-running `claude mcp add` is not needed: the
> registration records the *path*, and the rebuild replaces the file it points at (re-add only
> when the server *name* changes). The dev stack is the same trap in disguise - `npm run dev` /
> `make start` auto-reload the daemon from source, but the MCP bundle is not on that watch, so
> an MCP tool change still needs a manual rebuild. `dist/` is gitignored, so a `git pull` that
> brings you a new tool never brings you a bundle that serves it.
>
> **The drift is reported rather than left to be noticed.** Three things watch for it, because
> the failure it produces is silent - a scout told to call `submit_scout_artifacts` cannot
> finish its task without it, and an absent tool ends the work with no error anywhere:
>
> - The daemon completes a real MCP handshake against the bundle at startup and logs
>   `Mission Control's MCP server at … does not publish …` when it is behind the source.
> - A dispatch or assignment that **requires** a tool - every scout, every ensemble member -
>   is refused before the agent spawns, naming the tool and `npm run build`.
> - `npm run smoke` fails if the built bundle's published tools do not match
>   `MISSION_MCP_TOOLS` exactly, in either direction.

This registers a stdio MCP server (`src/mcp/server.ts`) that each session launches. It exposes
the standard review, reporting, and status tools, plus task-scoped submission tools a session
receives only when its work needs one: [`submit_ensemble_result`](ensembles.md#multi-agent-ensembles) for an
ensemble member, [`submit_scout_artifacts`](archives.md) for a scout, and
`submit_workflow_evidence` for a workflow-bound task, of any kind, whose immutable graph
contains a Persona. The workflow tool registers contained gitignored screenshots and focused
UTF-8 text or log artifacts by issued repository slot or across all applicable repositories
before task completion. It never tells the agent to commit evidence. A task without such a
workflow keeps its prior Mission MCP launch and receives no evidence instructions. Registration
is authorized by the conversation's live Persona binding, so a workflow attached by hand to a
running session accepts evidence even though nothing selected one before dispatch.

Registered evidence is visible in the session detail's shared **Image evidence** composer before
**Ship it** or the built-in No-Mistakes review starts. A person can remove a stale registration,
add screenshots by choosing, dropping, or pasting, and assign captions and repository scopes
without moving the files into git. The same conversation-owned list appears in the initial
workflow binding dialog before a binding exists, so the first review cannot capture an unseen
stale item. The composer keeps unfinished uploads and edits across a
closed confirmation or a failed submission, then clears only after the daemon accepts the
review request.

Task ids are tool arguments, not names. The dashboard shows tasks only by title, so the server's
MCP instructions and the description of every task tool (`create_task`, `list_tasks`, `get_task`,
`update_task`, `cancel_task`, `delete_task`) tell the agent to name another task by its title, never its id,
whenever it mentions one to the human. An agent can still ignore that, so the daemon enforces it
on everything it sends the dashboard: every task id in an agent's conversation turns, its status
line, its blocker and its review or question cards arrives as the task's quoted title, including a
task that has left the live board. A task id is a random UUID, so it is titled wherever it sits and
in any case - `task-<id>`, `/tasks/<id>`, capitals and all - unless a letter or digit touches it.
The one exception is a checkout path (`…/worktrees/<id>/…`), the only name Mission Control builds
from a full task id, which is left as written so the path still opens its file. When titling would give two options of one question
the same label, the titled one is numbered (` (2)`). The Sitrep report reads the same titled view.
A diff review's patch is left byte for byte, and the human's own turns are shown exactly as typed.
What is stored, and what agents and Foreman read back, keeps the agent's own words.

The MCP tools are:

- `request_plan_decisions(title, plan, decisions, revises?)` - show a plan with selectable
  options (radios / checkboxes) as a **gate** until the human submits their choices or
  dismisses that decision set without an answer. The call returns a receipt at once and the
  answer arrives later as a message ([filed plan decisions](#filed-plan-decisions)), or waits for
  that answer where a receipt cannot be used; the agent stops on the form either way. Every decision also has an optional note
  box, so the human can pick an option and send instructions with it; a note returns to the
  agent as a `Note:` line under that decision, and never answers a decision on its own. Pass
  an empty `decisions` list to show a plan for approval with no open choices. Any decision
  can be [moved to chat](#chat-about-it) instead of answered. Pass `revises` with the review id
  of the agent's earlier filed plan form to file this plan as its
  [revision](#revising-a-filed-plan)
- `request_review(title, diff)` - show a diff and **block** for approve, changes, or dismissal
- `create_task(title, intent, ...)` - add a task to the backlog without launching it,
  returning its id, saved configuration, and canonical repository set so later tasks can carry
  durable dependency edges. Optional `agent`, `model`, `effort`, `kind`, `workflowId`, `enabled`,
  `priority`, `labels`, and `dependencies` use the same configuration rules as the backlog editor.
  Kind defaults to Ship; an omitted agent uses that kind's default. Omitted or null model and
  effort follow launch-time defaults. An omitted workflow uses the kind or machine default;
  explicit null opts out. Set `enabled: false` to park the task outside backlog autopilot.
  Use `dependsOnTaskIds` and `dependsOnCurrentSession` for the existing dependency shortcuts,
  or `dependencies` with `{type: "task", taskId}` / `{type: "session", sessionId}` entries.
  The combined dependency inputs are limited to 50. Omit `repository` and
  `additionalRepositories` to keep the calling repository as primary.
  Otherwise, each selector is an absolute local checkout path or a unique repository directory
  name; `repository` changes the primary and `additionalRepositories` attaches the rest. A linked
  worktree resolves to the **repo that owns it**, including an absolute path outside the configured
  workspace scan - see [A task's repo is the repo, not the
  worktree](dispatch-and-backlog.md#a-tasks-repo-is-the-repo-not-the-worktree). Ambiguous names
  are refused with their canonical candidates. Selector-bearing and configuration-bearing calls
  use versioned creation routes, so an older daemon returns 404 and creates nothing instead of
  ignoring the new fields. This validation proves local Git identity only: ordinary push and pull-request operations
  remain where Git and the repository host enforce write authority.
- `dispatch_task(taskId, overrideDisabled?, defaultModel?)` - launch a saved task, including one
  just filed with `create_task`. Shares the dashboard's dispatch path and its dependency,
  workflow, kind, and launch checks. Disabled backlog work needs `overrideDisabled: true`.
  The calling agent can set this override itself, without human approval; disabled is an
  autopilot hold, not a permission boundary against the agent. The operator's launch hold
  (Pause all, or a priority session) has no agent override: the launch is refused until it lifts.
  `defaultModel` fills only a task without a pinned model. Returns the task's current status:
  `dispatching` means accepted, so use `get_task` to confirm it reaches `running`. Uses the same
  daemon-token authority as task creation without a Control other sessions grant. Chat launches
  pre-approve task creation and dispatch so a conversation can delegate separate work.
- `list_tasks(...)` - **read-only** discovery of saved tasks, including running and finished
  work. Filter by `status` (`backlog`, `dispatching`, `running`, `done`, `cancelled`, `failed`,
  `hibernated`),
  `kind`, `repository` (primary or attached), `labels` (all supplied labels, exact matches),
  `priority` (`null` means unset), `enabled`, or `dependsOnTaskId` (direct prerequisite).
  Repository selectors accept an absolute checkout path or unique directory name; worktrees
  resolve to their owning repository. Omitted filters read all tasks. Returns `{tasks, nextCursor}`
  in descending creation-time order with descending task ID breaking ties. `limit` defaults to
  50, with a maximum of 100. Pass `nextCursor` as `cursor` with unchanged filters to continue.
  Pages are live rather than a frozen snapshot; newly inserted tasks before the cursor appear
  on a fresh listing. Intent is omitted unless `includeIntent: true` is supplied.
- `get_task(taskId)` - **read-only** access to full saved configuration, including intent and
  plan inputs, regardless of status or whether the task remains on the live board. Both read
  tools return saved dependencies, linked `sessionId`, `prUrl`, per-repository
  `repoPrs`, saved `outcomeUrl`, outcome/error and timestamps, and `shaping` (`state`,
  `sessionId` and a one-line `summary`) when [task shaping](task-shaping.md#the-record) added
  context to the launch the linked session received. Pull request references come from
  durable work-episode bindings, so running work can report a PR before completion. See
  [MCP task-read access](security.md#mcp-task-reads) for the security contract.
  Neither tool launches, modifies, or reorders work.
- `get_launch_context(task?, part?, shaper?)` - **read-only operator tool** that shows what
  Mission Control injected into a task's session at launch, as named parts: `standing`
  (standing instructions), `skill` (the repository task skill), `contract` (Mission Control's
  contract and manifest), `context` (a summary: state, entries, bytes, routed skill names and
  counts), `shapers` (every task shaper that ran, with label, stage, outcome, reason, entries,
  bytes, duration, truncated and whether a credential value was removed), `skills` (every
  routed skill with its state, lifecycle point, reason id, router, repositories, verified flag
  and why it was not announced), `after-work` (the skills that chose the After work and the
  After work prompt) and `text` (the delivered task context). `part` takes one name or a list;
  none returns every part. "Show me the task shapers that ran for Quasar and the injected
  context from the shapers" is one call with `part: ["shapers", "text"]`. The shaping parts
  read the stored record behind the dashboard's task context card (`GET /api/tasks/:id/shaping`)
  and never parse the delivered text. That text is stored as one section, so it is never split
  by shaper: `shaper` narrows `shapers` and `skills` to one shaper and `text` then carries the
  note "Mission Control stores the delivered context as one section, so this text includes every
  shaper's entries." `task` is a call sign, part of a title or an id. When it is missing or fits
  several tasks the answer is the candidates, not an error: running tasks only, newest launch
  first, each with call sign, title, status, repository and launch time, or the most recently
  finished tasks marked `finished` when nothing runs. The tool's description tells the model
  never to guess: offer the first 4 candidates through `AskUserQuestion` in Claude Code (its
  Other option covers anything else) and as a numbered list on other harnesses. It reads
  `GET /dispatch/launch-context`, the same route as [`mctl describe`](cli.md#mctl-describe), so
  it works from a hand-started Claude, Codex or Pi session that the registry does not track, for
  any task in any repository, with no live worker session. A part whose record is gone reads
  `not kept`, never `none`. It is refused inside a Mission Control worker and needs the Headless
  mode preview. In Claude Code the model receives every part in full as JSON and the mod
  redraws the row (see [Launch context row](headless-mode.md#launch-context-row)); Codex and Pi
  receive the same parts as labelled plain text.
- `update_task(taskId, ...)` - edit a task still in the backlog, using the same configuration
  fields and repository selectors as creation, plus `title` and `intent`. Only supplied fields
  change. Null `model` or `effort` restores inheritance; changing `agent` clears either override
  unless the same call supplies a replacement. Null `priority` clears it and null `workflowId`
  opts out of the workflow. `labels`, `dependencies`, and `additionalRepositories` replace their
  saved arrays; `[]` clears them. Use `dependencies`, rather than the creation-only shortcuts,
  to edit prerequisites. An empty title derives a new one from the intent. Invalid edits,
  dependency cycles, and edits to tasks that have left the backlog are refused. The tool returns
  the saved configuration and never launches the task.
- `cancel_task(taskId)` - cancel a saved task, including running work with no session id.
  Returns `{taskId, cancelled: true}` on success. See [task cancellation](tasks-and-scheduling.md)
  for lifecycle and cleanup behavior, and [MCP task access](security.md#mcp-task-reads) for
  authorization rules.
- `delete_task(taskId)` - delete one backlog or finished task using the dashboard's deletion
  rules. Running and dispatching tasks must be cancelled with `cancel_task` first. Archive preservation and resource
  cleanup run before the record is removed; a cleanup refusal keeps the record and returns the
  reason. The tool returns `{taskId, deleted: true}` on success and reports a missing task as an error.
- `request_input(question, context?, options?, meanwhile?)` - ask a question. It files the
  question and returns at once (see [Asking without stopping](#asking-without-stopping)), or
  **blocks** for an answer or dismissal where a receipt cannot be used. The human can always type an answer. With `options` the card also shows radios
  (or checkboxes with `multiSelect`), and text sent alongside a choice is included as context.
  Use `question` for the decision itself, which becomes the card's heading. The card prints
  `context` (up to 4000 characters) beneath it, preserving line breaks. Include what the human
  needs to decide on their own, including why the decision came up, what the agent found, and the tradeoffs.
  Each option's `detail` states that option's tradeoff, and `recommended` marks the agent's
  pick. The rule also asks the agent to write `context` as Markdown, and says nothing about how
  to lay it out: that choice stays with each operator and their own agent's instructions. The
  card renders it as [Markdown](#markdown-questions).
  The tool description carries this rule for every harness (`src/shared/decision-asks.ts`),
  and the dispatch-scoped Claude and Codex prompts repeat it in the same words. Either shape
  can be dismissed without sending an answer, or [moved to chat](#chat-about-it). An ask its
  card could not carry is refused
  before anything is shown: an empty question, an option with an empty label, or two options
  with the same label (compared ignoring case and surrounding spaces), since the answer
  comes back as the chosen label. The tool returns `Not asked: <reason>` as an error, and
  nothing waits on the human
- `report_product_issue(type, title, details, attachmentUploadIds?, expectedTarget?)` - prepare a draft when the user
  requests a Mission Control report. Launching the built-in Bug Fix Inspector is a standing request
  for drafts on that run's first and scheduled passes. For each issue, **block** on a dashboard review containing the exact daemon-derived repository, labels, body,
  and safe environment summary. The only publishing choice is **Submit public issue**; Dismiss
  and any non-human or malformed answer publish nothing. `attachmentUploadIds` may contain up to
  five unique daemon-issued image locators, never filesystem paths; screenshots require `gh`
  2.99.0 or newer. Success returns the exact issue URL. A non-zero attachment result that prints
  an issue URL matching the fixed target repository is a created issue with a warning. An
  attachment failure without that matching URL is unknown and blocks retry; only a text-only
  refusal without a URL says retrying is safe
- `report_status(activity)` - update the session's activity line
- `report_blocker(kind, reason, waitingOn, resumeWhen, referenceUrl?, details?)` - record that
  this session is waiting on someone or something other than the operator. See
  [Blocked sessions](#blocked-sessions)
- `clear_blocker(resolution?)` - clear this session's own blocker. A session with none is a
  no-op success
- `cost_report(view?, period?, from?, to?, by?, basis?, filters?, parts?, exact?, state?, order?, offset?, limit?)` -
  **read-only** cost figures, the same ones the [cost dashboard](#cost-dashboard-preview) shows.
  `view: "breakdown"` groups cost by one or two dimensions, and `view: "prs"` lists merged or closed
  pull requests with their links. Every figure is an API-equivalent estimate, not a bill, and each
  answer says so. It also gives the share of charges with no known price and the share of cost that
  is estimated. An answer holds at most 32 KiB: `cut` says when rows were left out, and `nextOffset`
  asks for more pull requests. It never returns titles, prompts, conversation text, or the ids of
  tasks and sessions. It covers everything Mission Control has recorded, not only the caller's
  work. With the **Cost dashboard** preview off it answers that it is unavailable
- `respond_to_file_comments(commentId, body, addressed?)` - answer one line comment a human
  left on a file, in the thread it was written in (non-blocking). `commentId` is the handle
  the delivered message printed - `MC-a41f.2`, the comment's per-session short id plus which
  delivery of it this answers - and never a uuid, because the handle is the only comment
  identifier an agent is ever shown. The answer appears in that thread, on that line, without
  a refresh, and it releases the next comment in the review. It is resolved inside the session
  the call arrived from, so the same handle in two sessions reaches each session's own comment.
  A reply naming an earlier delivery is still filed - it is a real answer - but advances
  nothing. `addressed` says the agent actually changed the code or document; it marks the
  thread handled and never closes it, because only a person resolves a comment. See
  [Comments go to the agent as you send them](ui.md#comments-go-to-the-agent-as-you-send-them)
- `submit_workflow_evidence(images?, artifacts?)` - register bounded gitignored screenshots
  and UTF-8 text or log files for the selected Persona workflow. Every item supplies a stable
  client id, caption, checkout-relative path, and `repositoryScope` set to an issued repository
  slot or `all`. At least one item is required. The daemon resolves and re-hashes the source;
  the caller never supplies an absolute path, digest, submission id, or storage location
- `report_retro_outcome(result, reviewId?, commits?)` - the retro skill's last step: tell the
  [outcome ledger](outcome-ledger.md#retro-reports) what the retro produced. Granted beside the
  operator input tools in every MCP-client launch. It names no task: the daemon attributes the
  session, checks the review and reads the memory commits itself

Mission Control-authored task and workflow execution prompts carry a standing, conditional
authorization for already-scoped work. If the task or current workflow asks for a pull request,
the agent may commit the scoped work, push its task branch, and create or update that pull
request in the issued repository without asking for another confirmation. This is not an
instruction to create a pull request, an explicit no-PR instruction still wins, and merge,
other repositories, and other external writes remain unauthorized. Prompt authorization is
also separate from sandbox approval posture and does not widen it.

A newly delivered ship task narrows that standing authorization for its initial implementation
turn. The agent implements and verifies the change, reports that the work is complete, and
stops without committing, pushing, opening or updating a pull request, or waiting for pull
request CI. That settled completion is the handoff to Foreman. Foreman either starts the
selected workflow or sends the direct pull-request follow-up; a workflow can later deliver its
own Pull Request action. Only that later Foreman or workflow instruction starts the commit,
push, pull-request, and CI work. This keeps a bound workflow ahead of shipping without taking
away the standing authorization the later instruction needs.

When `submit_workflow_evidence` is exposed, the prompt likewise authorizes the exact
server-validated call for task-produced, checkout-relative files and issued repository scopes.
That includes `repositoryScope: "all"` only when Mission Control issued it. The agent calls the
tool directly instead of asking for approval of the payload or Mission Control destination.
Repository resolution, path and symlink checks, type and size limits, UTF-8 validation, and
live-session attribution remain authoritative. Workflow resubmission belongs to Mission
Control's engine or the Runs UI, so an agent completes the repair and does not ask the human to
resubmit it.

Because the MCP server is a child of the agent, it inherits the terminal env and
binds every call to the correct session automatically.

Each blocking review request is independent. Dismiss resolves only that review, persists
without a fabricated answer or verdict, and releases its blocked tool call. These reviews keep
the session under **Needs you** while any request remains pending; answering, deciding, or
dismissing the final request clears that review-based signal.

**A blocking tool waits as long as you do, and asking twice does not queue twice.** Every tool
marked **block** above is waiting on a person, which can be minutes or hours. The MCP client in
front of it does not wait that long on its own: it abandons the tool call on its own timeout and
hands the model an error for a question that is still on screen and still answerable, and the
model's natural recovery is to ask again word for word. Two things keep that from reaching you:

- While it waits, the daemon's long poll reports in to the client after every round trip, as a
  standard MCP **progress notification** against the token that client supplied. A client may
  restart its timeout when one arrives, but the protocol still recommends a maximum request
  lifetime. A client that asks for no progress gets none.
- If a retry happens anyway - a client that ignores progress, a dropped connection, a daemon
  restart - **an identical ask from the same session, while the first is still unanswered,
  re-attaches to the question that is already open** rather than opening a second one. You see
  one session detail, you answer it once, and every call still listening is released by that one answer.

The re-attach is deliberately narrow: it matches only a **pending** review with the same kind,
the same wording, and the same offered options. A question you already answered is never reused,
so an agent that legitimately asks the same thing again later gets a fresh session detail; a different
  session's identical question is never folded into yours; and changing the options makes it a
  different question, because the options are what you are choosing between.

**A reworded retry replaces the question it retries.** Agents usually do not retry word for
word. Codex's client gives up on a blocking call after five minutes without telling Mission
Control, and the model then reissues the decision in new words ("The previous prompt timed
out..."). When a session's new `request_input` question is a retry of an older one from that
same session that is still waiting on you, the older card is withdrawn and leaves the queue,
so you answer the decision once. The older one is recorded as `superseded`, which is nobody's
answer, so it is not shown in the conversation and nothing is sent to the agent.

A new question counts as a retry of an older one when it asks the same decision, judged in
two ways:

- **It says it is a retry in its question** (a sentence that is not itself a question mentions
  that an earlier request or prompt timed out or was interrupted, or that the decision is still
  unresolved), and it shares at least 35% of its wording with the older question, counting the
  question and its context. A reference in the context alone, such as **See previous request.**,
  is not an announcement. The `request_input` tool description asks agents to say so when they
  ask again.
- **It does not say so, but restates the older question almost word for word**: at least 80% of
  its wording is shared.

Either way, a new question that swaps what the older one is about is a different decision, and
both cards stay: a number under the same label changes (**Phase 1** to **Phase 2**, **PR #101**
to **PR #102**), a capitalised name is replaced (**grant Alice access** to **grant Bob
access**), or one word is replaced, by up to three words or with up to three words, inside at
least three identical words on each side (**should I grant alice access to the production
repository** to **...grant bob access...** or **...grant bob temporary access...**). The questions are
also compared whole, after setting aside a sentence that only announces the retry. A question
edited in one place keeps both cards however little wording surrounds the edit: one subject
changed (**Grant alice access?** then **The earlier request timed out. Grant bob access?**), or
wording added or removed (**Should I deploy to production?** then **Should I deploy to
production and delete the database?**), since approving the newer one would authorize something
else. Targets swapped in several places count the same way when every other difference is just
as small (**deploy to staging and notify alice** then **deploy to production and notify bob**). The context beneath the question is read the same way: the same question over **Deploy to
staging.** and then over **Deploy to production.** keeps both cards, while a retry that restates
its background in its own words does not. A question that gains or loses a negation is a
different decision too (**should I grant alice access** to **should I not grant alice access**,
a **shouldn't**, or **deploy with backups** to **deploy without backups**), and so is one that keeps the same words but moves its negation to another
action (**should I not deploy to staging and deploy to production** to **should I deploy to
staging and not deploy to production**): approving one means the opposite of approving the
other. Only the question is read for negation, not its context, which a retry restates freely,
and not the retry announcement (**The previous prompt was not answered.** is about the last
call). A retry that only leaves a number or a name out still counts as the same
decision.

The choices must be identical, because the options are what you are choosing between. Every
option's label and detail, and how many options there are, must match the older question
exactly; only case, punctuation and a **(Recommended)** marker are ignored. Only the question
itself may be reworded. A **Ship** option whose detail goes from **deploy to staging** to
**roll out to production** is a different choice, and so is one that merely rewords its detail:
no wording rule could tell a restatement from a changed action, so both keep two cards.

That is the operator's decision for issue #1527, made after its consequence was laid out:
removing a different decision is worse than leaving two cards. Agents that retry usually reword
their options as well as their question, and every retry in Mission Control's own history
reworded at least one option, including the Codex retry behind issue #1527. Those retries still
show two cards, as an accepted result of that decision rather than an open defect. The
`request_input` tool description asks an agent that re-asks to offer the same options, which is
what lets its retry collapse to one card.

The matching reads wording, so it has one known edge, accepted as a product decision for this
feature (issue #1527): a paraphrase that shares too little of the question's wording keeps both
cards, for example **Which linter should this repository use?** then **Choose a linting tool for
this project.** The options never count toward that wording, because they already have to be
identical; two different questions offering the same long options are not made alike by them.
The same goes for numbers: **PR #101**, **pull/101** and **pull request 101** are one pull
request, so **#101** then **pull/102** is a different one, and a sign is part of a number
(**+5** and **-5** are different settings).

A card withdrawn by mistake is a question you never see again, while a card kept by mistake is
one extra answer, so where the rules are unsure they keep the card.

Any other new question leaves every older one in place, however similar it looks.
Two kinds of question are never withdrawn at all:

- Questions asked together in one batch of parallel tool calls, which reach Mission Control
  less than 30 seconds apart. The agent is still waiting on all of them.
- A question you chose **Remind me later** on, even after it comes back. You parked it on
  purpose.

Plan approvals, diff reviews, and other tools' confirmations are not affected.

If the client cancels the blocking call before you answer, Mission Control marks that result
channel detached. Your eventual answer is then queued through the same durable pending-turn
outbox as a message you type into the session. The review id makes that fallback idempotent, so
a daemon restart can finish the handoff without delivering the answer twice. A pending review
restored after restart is treated as detached because the stdio request owned by the old daemon
process cannot have survived it.

An answer given with a [plugin](plugins.md#what-a-plugin-can-change) is stored as yours and releases the same work.
The entry still says "you answered", with **Answered by Acme Board** below it.

**Your answer stays in the conversation.** Submitting a review writes a gold entry into that
session's conversation, at the point in time you answered (or, for an answer delivered as a
message, where the agent received it; see [Asking without stopping](#asking-without-stopping)).
What the entry shows depends on how you were asked:

| You answered | The entry shows |
|---|---|
| **A question with options** (`request_input` with `options`, or `request_plan_decisions`) | the question replayed as a form - every option it offered, with the one(s) you took marked - plus any free-text **Other** and any **Note** you added |
| **A direct-text question** (`request_input` with no options) | the text you submitted |
| **A diff** (`request_review`) | what you did - approved, or requested changes - and the note you left, if any |
| **A dismissal** | that you closed it without choosing, and nothing more |

It is a record, not a control: nothing on it can be clicked, and a resolved review cannot be
answered twice. The original pull request includes a runtime capture of both shapes rendered in
a conversation, beside an ordinary user turn and a Foreman one.

This exists because the answer had nowhere else to go. It reaches the agent as an MCP tool
result, and a transcript turn that is purely a tool result is dropped by every harness parser
as machine noise - so the log used to show the agent's question as a grey tool chip, then a
silence, then the agent carrying on as though something had been decided. Where there were
options, the entry is rendered from the choices as stored rather than from the answer string
sent to the agent, because that string names only what you picked and cannot say what you
picked it from. Where there were none, that string *is* the whole answer, so it is shown as
you wrote it.

Only **your** resolutions appear there. Foreman resolves reviews through the same channel,
and its answers are already in the conversation as [its own entry](foreman.md#foreman-auto-responder),
so they are not also shown as yours. Answers recorded before this shipped carry no actor and
are left out rather than credited to you on the strength of their status.

A review is bound to the session that asked it, so **the agent going away settles it too**.
When a session is evicted - killed, its terminal closed, or simply gone by the time the
daemon comes back up - anything it was blocked on is recorded as `orphaned` rather than left
pending. It keeps its question and body in the history; it stops being counted as somebody
waiting on you. That is deliberately not the same status as a dismiss: you declining to
choose and the agent no longer being there to hear a choice are different facts, and only
the first is evidence of your intent.

Registering it by hand as above covers sessions **you** start. Sessions the dashboard
dispatches get it automatically - see [The ask channel](#the-ask-channel).

#### Markdown questions

The part of a `request_input` question printed beneath its heading, usually its `context`, renders as Markdown
with the renderer plans use. Bullets become a list, headings and code read as written, and a
single newline is still a line break, so a plain-text context looks as it always did. A path in
the session's checkout still opens the file in Files. The same rendering applies wherever that
text appears: the review card, the attention inbox, and the question's entry in the conversation.
Raw HTML is shown as text and never rendered.

#### Chat about it

Every question with options, on a `request_plan_decisions` card or an option-carrying
`request_input` card, has a **Chat about it** row below the agent's options. An open-ended
`request_input`, which has no options, has a **Chat about it** button beside **Send answer**
instead. Use it when you need more context before choosing. A moved question
counts as answered, so you can still pick options for the others; Submit then reads
**Submit & chat (N)**, and a form with several questions also offers **Chat about all**. Picking
the row clears that question's options, and picking an option takes it back out of chat. A note
typed beside a moved question, or text already in an open-ended answer box, goes along as what
is unclear.

Submitting resolves the review as answered, so the agent unblocks with one tool result: the
real answers, `→ Chat about it` under each moved question, and an instruction not to decide the
moved questions or ask them again, to act on the other answers only where they stand alone, and
to explain each moved question in its next message before ending its turn. The dialog closes
and the cursor lands in the session's message box. In the attention inbox a submit that moves
questions to chat is settled like any other: the inbox moves on to the next item and closes only
when nothing is left (see [Moving on](attention-and-alerts.md#unified-split-inbox)), so open the
conversation yourself to read the agent's explanation. The conversation's record of the answer
marks each moved question **Moved to chat** rather than **No option chosen**. The structured
answer carries `chat: true` on each moved decision. A product-issue confirmation moved to chat
publishes nothing and returns `outcome=cancelled reason=chat published=false`.

#### Remind me later

Every question an agent asks through the `request_input` tool has a **Remind** button (with a
clock icon, labelled "Remind me later") beside **Dismiss**, on its card in the review modal and in
the attention inbox. Use it when you
cannot decide yet but do not want the agent to stop. The button opens a short sheet in place of
the answer form with two choices:

- **Ask me again in** 15 minutes, 1 hour, 2 hours, 4 hours or 1 day. The daemon adds the delay to
  its own clock.
- **Meanwhile, the agent should** use its best judgment (the default), go with one of the
  question's options as a provisional answer, or hold the work that depends on the answer and do
  everything else first.

**Remind me at …** parks the question with the status `snoozed`, and the agent's blocking call
returns at once. The tool result says the question is not answered, gives the instruction you
picked, tells the agent not to ask again, and says the answer will arrive later as a message.
If that call had already ended before you chose, because the agent's MCP client stopped waiting,
the same instruction reaches the agent as a message instead, so it is never left without it.
Anything you had typed or picked on the card stays in its draft for when the question returns.

While a question is snoozed it does not count as waiting on you, so its session is not amber.
The attention inbox and the top bar list it apart from what needs an answer now; see
[Snoozed questions](attention-and-alerts.md#snoozed-questions). The session's conversation shows
a blue **Snoozed** entry at the point you snoozed it, with **Answer now**, which brings the
question back at once.

At the chosen time the daemon puts the question back to pending. It checks every 15 seconds, and
a question that fell due while the daemon was down comes back as soon as the daemon starts again.
The returned card carries a **reminder** tag and a line saying when you snoozed it and what the
agent has been doing since. You can snooze it again: the new delay applies, and the agent keeps
the instruction it was given the first time, because the first snooze is the only time it is
told anything. When you resolve it, the agent hears through the same continuation path as any
resolution given after its wait ended. The message says whether you answered or dismissed the
question it carried on without: an answer comes with the instruction to reconcile what it did
meanwhile, and a dismissal with the instruction to keep what it chose. A snoozed question whose
session goes away is settled as `orphaned`, like a pending one.

A question filed with [Ask without stopping](#asking-without-stopping) has an agent that never
waited on it, so the sheet reads differently. Its first **Meanwhile** choice is **Keep doing what
it said**, which quotes the agent's own `meanwhile` line and stays the default. Choosing it sends
the agent nothing: it was already told to carry on when it filed the question. A provisional
option or **Hold work that depends on this** changes what the agent does, so either is sent as a
message, as for any question whose call has ended. Because "Keep doing what it said" tells the
agent nothing, it does not count as the one time the agent is told: when the question comes back
and you snooze it again, the Meanwhile choice is offered again, and a provisional option or Hold
chosen then is still sent. The button's hint and the sheet follow the
card's status line: while the agent is still working they say it keeps working, and once it has
stopped on the question they say so, and that it hears nothing unless you choose a provisional
option or **Hold**. The snoozed row and the reminder line on the returned question say what you
chose. For **Keep doing what it said** that is "You left it to do what it said it would when it
asked", never a claim that the agent kept working: by the time the question comes back it may have
stopped, which the card's own status line says.

Only `request_input`'s own questions offer this, and filed plan forms
([Remind me later on a filed plan](#remind-me-later-on-a-filed-plan)). Other cards drawn
the same way act on what you select and have no agent told how to carry on: a public product issue confirmation, a
workflow Command override and a resident's proposed instruction changes. The operator alone can
snooze or bring a question back early. Session control has no snooze command. The daemon refuses
both from any other actor, such as a controlling session or Foreman, and from any request that
carries an agent's marks: the machine token, a signed agent credential, an agent-labelled
operation or a page from another origin. The question stays open.

#### Asking without stopping

With **Ask without stopping**, `request_input` files the question and returns at once with a
receipt instead of waiting inside the call:

- The receipt says the question is filed and not answered. The agent keeps doing every part of
  its task that does not depend on the answer, proceeds only on choices that are easy to reverse
  where the work does depend on it, holds anything irreversible or outward-facing, and does not
  ask again or poll. An agent with nothing else to do says what is waiting on the question and
  ends its turn.
- The question appears in the attention inbox and the review modal exactly as before, with
  Answer, Dismiss, Chat about it and Remind me later. The agent may pass `meanwhile`, one line of
  at most 300 characters saying what it does while the question is open.
- Your answer reaches the agent as a message in its conversation through the same outbox as a
  message you type: an idle session gets a new turn, and a busy one is steered after 60 seconds
  where the runtime supports it and interrupted after 180 seconds. An answer Foreman gives, or a
  standing approval, is delivered the same way.
- That message is Mission Control's, not yours, whoever answered. It is never captured as a new
  Goal prompt for the session and is not drawn as a turn you typed. Its first line is a marker,
  `[mission-control:answer review=<id>]` (or `reviews=<id>,<id>` when several answers travel
  together), followed by a blank line and the answer text; the agent reads both. A **Remind me
  later** instruction carries `[mission-control:remind-later review=<id>]`. An answer to a
  question that waited inside the call and lost it, and a Remind me later instruction sent as a
  message, carry the line too.
- In the conversation, the message is drawn as the gold answer entry, once, at the point the agent
  received it, with **Delivered to the agent** and its time, and the agent's reply directly below.
  Until the outbox delivers it, the entry stays where you answered and reads **On its way to the
  agent**. Several answers delivered together draw one entry each on that one turn. A delivered
  Remind me later instruction is drawn as the blue **Snoozed** entry rather than as its text.
  **What the agent received** on the entry opens exactly the text the agent read, and find in
  conversation searches it. This holds after a daemon restart and on a reload of an old
  conversation.
- Only a turn Mission Control recorded delivering is drawn this way. The daemon records each
  delivery before it sends it and binds it to the turn it wrote, so a message you type that
  starts with the same marker line, or a copy of a delivered message you send, stays your own
  visible message and still moves the Goal. If another send of the same words races a delivery,
  neither turn is drawn as an entry. A delivered message naming a question the dashboard can no
  longer find (after a database restore, say) is still drawn as an entry, reading **This question
  is no longer available**, with the delivery time and **What the agent received**. While the
  conversation's history is still loading, or a read of it failed and is being retried (backing
  off, for a few minutes at most), the same entry reads **Loading the question…** instead. If
  those retries run out without an answer, or the daemon refuses the read (it no longer holds the
  session), it reads **Couldn't load the question**: the question may still exist, so **This
  question is no longer available** is kept for a history that was read.
- While the agent works past its question, its session is not amber. Once it stops with the
  question still pending, it is amber and reads **waiting on your answer**, and it holds queue
  sends and backlog assignment like any session that needs you. A resident is the exception: it
  keeps iterating on its cadence while its questions wait in the inbox.
- Every new question alerts. The title says whether the agent **has a question, still working**
  or **needs your answer**.
- The question's card, its conversation entry and its session's state badge say which; the board
  tile and the Residents drawer show it by the colour the session already wears. The card, in the
  inbox and the review modal, carries a line under the title: **Still working** with the agent's `meanwhile` line, or
  **Stopped, waiting on this answer**, and how long ago it was asked. While the agent works, the
  state badge reads **N questions open** in the working colour and opens them, as **e** does once
  every stopped session has been reached (or at once, when it is the selected session); a board tile carries the same count as a flag, which opens them as the badge does. The
  conversation shows an **Asked** entry where the question was filed. While it is open, the entry
  says **Still working** or **Stopped, waiting on this answer** and offers **Answer**; once it has
  ended, the entry says how instead: answered (your answer is the gold entry, where its agent
  received it when it went as a message, or where you gave it when the call returned it; see
  "Your answer stays in the conversation" under [Review channel (MCP)](#review-channel-mcp)), dismissed, **Closed unanswered: pull request merged**, closed unanswered, or **Withdrawn by
  the agent** with its reason. A question that waited in a call and was closed by a merge shows the
  same merge line in a **Closed** entry: in place of its Snoozed entry if it had been snoozed, or
  at the moment the merge closed it if it never was. All of these entries come back after a
  reload.

Each answer restates the full question and context, the agent's `meanwhile` plan, and the elapsed
time since the ask. It tells the agent to reconcile its work and resume anything interrupted;
a dismissal tells it to keep its provisional choice. Message-mode answers for the same
conversation coalesce into one message only at the unclaimed answer tail of the queue, without
passing an intervening message. Claimed deliveries keep their original text, and call-mode
answers keep their existing delivery behavior.

A session may have at most ten open `request_input` questions in either wait mode, including
snoozed ones. Existing questions above the limit are retained, but new asks cannot grow the set.
An exact
duplicate reattaches to the existing question even at the limit: message mode returns its
receipt, while call mode waits on that question through the existing call path. A new ask beyond
the limit returns an error with the open titles and tells the agent to work on what it can or
end its turn.
`list_open_questions` lists the caller's pending and snoozed `request_input`
questions in either wait mode, including id, title, asked time and `meanwhile`.
`withdraw_question(id, reason)` settles the caller's own open message-mode question as
`withdrawn`, records the reason, and sends no answer. It releases that question's completion
hold. Questions belonging to other sessions and call-mode questions cannot be withdrawn.
The receipt names the question id and both tools; listing is for housekeeping, not polling.

The daemon decides how each ask waits and says so in its response. A question is filed this way
only when the ask is `request_input`'s own, the MCP child is new enough to accept a receipt, and
the session can receive a message. Everything else waits inside the call: the other review tools
apart from [plan decisions](#filed-plan-decisions) (diff review, the confirmations other tools
raise), an MCP child from an older build, and a session no message can reach, such as a
Pipeline engine session or a terminal session with no writable pane.

Two completion rules apply to **every outstanding `request_input` question** of a session, meaning
one that is pending or snoozed, whether it waits in a call or was filed:

- **It holds completion.** Foreman's prompted completion, workflow resumption and automatic
  evidence preparation refuse while the session has one, whatever the session is doing. This
  includes a snoozed question, which turns nothing amber. A resident is not held.
- **A merge still completes the task.** A merged pull request is your own conclusion, so
  merge-driven completion is not held. Every outstanding question is closed at that moment, with
  the status `orphaned` and the recorded reason `merged`, and leaves the inbox. The agent, if it
  is still waiting inside a call, is told the pull request merged before anyone answered.

Operator messages, workflow repair rounds and `report_blocker` are not held by a filed question.

#### Filed plan decisions

With a current MCP child and a session that can receive a message, a `request_plan_decisions`
form is filed and the tool returns a receipt at once, so no call is held open and nothing can
time out. Otherwise it waits inside the call.

The form is still a gate:

- The receipt says the plan is filed and not answered. The agent may do read-only preparation,
  makes no edits, commits, pushes, task creation or other outward action, does not file the form
  again or poll, keeps holding if you choose **Remind me later**, then says what is waiting and
  ends its turn. Nothing enforces read-only at the
  tool level; it is an instruction, as `request_input`'s receipt is.
- The session is amber and the form counts in **to answer** from the moment it is filed, while
  the agent is still finishing its turn and after it stops. The session reads **to review**, and
  the "needs review" alert fires once, at filing. A resident with a filed form is held too.
- The form is the one a blocking plan form uses: the inbox row, the review modal, Submit and
  Dismiss, and the check that keeps a half-filled form from being submitted. It also offers
  **Remind me later** (see [Remind me later on a filed plan](#remind-me-later-on-a-filed-plan)).
  Its status line
  reads **Waiting on your decisions**, never "Still working". The conversation shows a **Plan filed** entry where it was filed, with an **Open**
  button while it is open and how it ended afterwards.
- Your answer reaches the agent as one message through the same outbox as a filed question's
  answer. It names the form and how long ago it was filed, the plan's title, an excerpt of the
  plan of about 2,000 characters cut at a line, every decision with what you chose (notes and
  "Chat about it" included), and what to do next. A dismissal says nothing was selected or
  approved. A form bound to a managed plan also names the plan and revision it approved or did
  not.
- Nothing completes the task past an open filed form except a merge. Prompted completion,
  workflow resumption and automatic evidence preparation refuse while it is open. A merge closes
  it as `orphaned` with the reason `merged`, shown as **Closed unanswered: pull request merged**.
- `list_open_questions` lists the caller's filed forms with its questions, each with its kind,
  and `withdraw_question(id, reason)` takes one back with a reason, for example when you message
  the agent that the scope changed; the agent then files the revised plan, linked with
  `revises` (see [Revising a filed plan](#revising-a-filed-plan)). A withdrawal sends no answer
  and never approves. Only the asking session can withdraw its own form, and a form that waits
  inside a call cannot be withdrawn.
- Plan forms take no slot in the ten-question limit, and are never refused by it. There is no
  limit across sessions.

Managed final-bundle approval works on the filed path. The form is bound to its plan revision at
filing, exactly as a blocking one is, and the approval, **Approve all future bundles**,
`publish_plan` and the workflow freeze read the settled answer as before. A standing approval that
covers the bundle with nothing else to ask still returns the approval as the tool result; with
other decisions left, only those are filed, and the receipt says the bundle is already approved.

Operator messages, typed or spoken, still reach an agent behind a filed form.

One thing does turn a filed form into a blocking one. If an MCP child from an older build re-asks
the same form word for word, it cannot read a receipt and waits in its call, so the form becomes a
form that waits inside that call, like any call-mode plan form. Its session stays amber, it still
blocks completion, and its answer becomes that call's result. It is no longer listed or
withdrawable, and a merge leaves it open, as with any call-mode plan form. If that call ends without
being cancelled, the form stays attached to it until a daemon restart, after which its answer arrives
as a message.

##### Remind me later on a filed plan

A filed plan form has **Remind** (with a clock icon, labelled "Remind me later") beside **Dismiss**, on its card in the review modal and in the attention
inbox, as a question does. Use it for a plan you cannot decide yet. It defers when you are asked,
never the gate.

- The sheet offers the same **Ask me again in** delays, 15 minutes to 1 day. It offers no
  **Meanwhile** choice. A plan is never acted on before you approve it, so none of its options can
  stand as a provisional answer, and the form's first decision speaks for none of the others.
  Instead the sheet says what the agent does: only read-only preparation, holding everything that
  depends on the plan, which is what its filing receipt told it. The daemon refuses any other
  choice.
- **Remind me at …** parks the form with the status `snoozed`. The agent's call returned when the
  form was filed, so its receipt comes at once as a message, with the
  `[mission-control:remind-later review=<id>]` marker: the plan is not approved, when you will be
  asked again, what it does meanwhile (only read-only preparation, holding everything that depends
  on the plan), not to file the form again or poll, and that the answer arrives later as a message.
  It is sent once, on the first snooze: snoozing it again moves only the time. In the conversation
  the delivered message is drawn as the blue **Snoozed** entry. If the agent files the same form
  again while it is snoozed, the result says the same. A snooze is never approval. It records no selection, so `publish_plan` and the workflow
  freeze still find no approval and a managed final bundle stays unapproved.
- Anything you had picked or typed on the form stays in its draft for when it returns.
- While it is snoozed, the session is not amber, the form is not counted in **to answer**, and the
  inbox and the top bar list it apart as a **Snoozed plan**; see
  [Snoozed questions](attention-and-alerts.md#snoozed-questions). The conversation shows the blue
  **Snoozed** entry with **Answer now**, and the **Plan filed** entry reads **Snoozed: it comes
  back to you later**, without **Open**.
- Every hold of an open filed form stays. Prompted completion, workflow resumption and automatic
  evidence preparation refuse, so a plan task cannot complete and its phase tasks, which wait on
  it, are not released. Hibernation refuses, so its session is not closed. A resident is still
  held off its cadence. Foreman sends nothing into the session (no ship recovery, queue item, pull
  request follow-up or wrap-up), no backlog task is assigned to it, by Foreman or by hand, a
  workflow session action reads it as waiting on you, and the
  **idle with work unfinished** Stuck rule does not fire on it. A merge still closes it as
  `orphaned` with the reason `merged`.
- At the chosen time the daemon puts the form back to pending, on the same 15-second check and
  after downtime too. The session turns amber again, the form counts in **to answer**, and its card
  carries the **reminder** tag and a line saying when you snoozed it and that the plan is still not
  approved. You can snooze it again: the new delay applies. Its return is silent, as a question's
  is (see [Spoken inbox announcements](voice.md#spoken-inbox-announcements-preview)), and voice
  fills only a pending form, so a snoozed one is not a voice target until it comes back.
- Your answer or dismissal reaches the agent as the filed form's usual message, described above.
- The agent can still take a snoozed form back with `withdraw_question`, or revise it with
  `revises`, which withdraws it in the same step as it does an open one.
- Only a filed form offers it. A plan form that waits inside its call does not: one from an older
  MCP child, one in a session no message can reach, and a filed form that an older child re-asked.
  Its agent is blocked in that call, and returning the call would end the form's completion hold,
  while a session no message can reach could never hear the answer. The planning sessions of plan
  workflows such as Plan Validation file their managed final bundle with `request_plan_decisions`,
  so the same rule applies to them: filed, the form offers **Remind** beside **Dismiss**
  and **Approve all future bundles for this task** beside **Submit**; waiting in a call, it does
  not.

##### Revising a filed plan

When scope changes after a plan is filed, the agent files the revised plan with
`request_plan_decisions` and `revises` set to the earlier form's review id. The receipt of every
filed form says so. You then see one card, tagged **Revision 2** (then 3, and so on), never two
cards for one plan.

- The earlier form may be still open, pending or snoozed, or already withdrawn by its agent with
  `withdraw_question`.
  An open one is withdrawn in the same step as the revision is filed, with the reason "Revised:
  replaced by revision N of this plan.", through the same write path `withdraw_question` uses. If
  filing fails, neither happens.
- The new form's number is the earlier form's number plus one, and a form that revised nothing
  is revision 1. A form can be revised once, so the agent always revises the latest form.
- **Earlier version**, beside the tag on the card, in the review modal, the inbox and the
  conversation entry, shows the form it replaced read-only: its title, when it was filed, how it
  ended and why, its plan and its decisions, with no Submit. The conversation keeps that form as
  a withdrawn **Plan filed** entry.
- A revision never carries an approval or an answer forward. A revised managed bundle is a new
  plan revision with its own binding; the withdrawn earlier form stays an unapproved record. If a
  standing approval covers the revised bundle outright, the recorded approval carries the link
  and an open earlier form is still withdrawn.
- The new form waits however this ask is decided now: filed, or inside the call when it cannot
  be filed. Only the earlier form must be a filed form.

`revises` is refused with its reason, and nothing is filed or withdrawn, when the review it names:

- is unknown, or belongs to another session, including a form that session's agent withdrew;
- is not a plan form, such as a `request_input` question;
- waits inside a call, whether it was asked that way or an older MCP child re-asked a filed form
  and so turned it into one. Its call returns the answer;
- was answered, dismissed, closed by a merge, closed when its session went away (an eviction or a
  runtime-transfer settle), or replaced as a reworded retry;
- is withdrawn but not by its own agent;
- was already revised, including a form a revision replaced. The refusal names the latest form.

An agent on an older MCP bundle cannot send `revises` and keeps the earlier flow: withdraw, then
file a new, unlinked form.

### The ask channel

Every newly dispatched session, including residents, receives guidance to use
`request_input` for questions, clarifications and decisions that need your answer. The
guidance points agents to `request_plan_decisions` for selectable plan decisions and plan
approval. Both tools send requests to the attention inbox. The guidance asks agents to
include context, tradeoffs and a recommendation when offering options. It also tells
sessions to fix straightforward bugs and clear defects directly, while escalating review or
judge findings that would materially change feature behavior, significantly increase scope,
complexity, or effort, or only guard against deep corner cases unlikely to surface in
practice through `request_input` with options, tradeoffs, and a recommendation.

Every MCP-client launch is also granted `report_retro_outcome`, the retro's reporting step,
because any session can be given a retro. It is not an input tool, so the Codex filter check
below does not require it.

Claude pre-approves both tools and disallows its built-in `AskUserQuestion`. On the
terminal runtime, `--mcp-config` registers the server, `--allowed-tools` pre-approves the
tools, `--disallowed-tools` removes the built-in, and `--append-system-prompt` carries the
guidance. The Agent SDK applies the same policy in its query options and places the guidance
before any standing instructions in `systemPrompt.append`.

Codex Agent SDK appends the guidance after the operator's effective configured developer
instructions. If the configuration can be read but the developer instruction field is invalid,
the guidance follows the launch prompt, so a skill invocation such as `$engineer` keeps its first
position. A failed effective-config read refuses a fresh Codex launch and defers an SDK restore.
Codex terminal uses a startup hook to add the Plan Mode routing rule separately from the
configured developer instructions. Codex loads those instructions from their original location.
If folder trust disables a project config that could disable the hook, change the Mission
Control MCP server, or change permissions the inbox tools rely on, terminal dispatch asks you
to resolve the project configuration before launch.
Codex refuses a launch if its MCP filters exclude either input tool. Terminal Codex also
requires both tools to run without a native approval prompt. With Auto mode on dispatch off,
Codex's configured Full Access and Never approval policy satisfy this check. To approve just
these tools, set `approval_mode = "approve"` for `request_input` and `request_plan_decisions`.
Settings > Setup can also approve the Mission Control server's tools.
Pi delivers the guidance through the system prompt and calls the tools through its extension.
In both runtimes, guidance and pinned standing instructions follow the native system prompt
and `APPEND_SYSTEM.md`. Terminal dispatch passes the absolute Setup extension path. Pi dispatch
checks that the extension is healthy before provisioning a worktree on either runtime.

Claude and Codex launches that cannot register the Mission Control MCP server are refused.
Claude and Codex dispatch verify that the MCP bundle publishes both input tools. On Agent SDK
restore, the input-tool check fails the session if the bundle is verified to be missing either
tool. When this check cannot get a conclusive handshake, it leaves the session suspended for
the next restore, up to three consecutive deferrals. A successful restore resets the count.
Managed Pipeline restores check their reporting tools first and can fail before reaching this check.

For Claude terminal launches, if **anything** prevents the full set - the MCP bundle is missing (`npm run build` never
ran), or the state directory cannot be written - then **none** of them are passed and the
dispatch is refused, naming the condition it hit. The flags are still all or nothing: an
agent with the built-in removed and nowhere to ask is worse than one with a menu. But a
session that kept the built-in would ask its decisions outside `request_input`, without the
context and tradeoffs a decision needs, so a Claude task never starts that way either.

A launch that **requires** another Mission tool is checked further. A scout with no
`submit_scout_artifacts` and an ensemble member with no `submit_ensemble_result` have no way
to finish their task at all. So those launches are
checked twice before the agent spawns - that the registration reached the argv, and that the
bundle it names actually **publishes** the tools, established by a real MCP handshake against
that exact file. Either check failing fails the dispatch, names the tool and points at
`npm run build`, and tears the worktree down for a clean retry. See
[Adding or changing a tool means rebuilding the bundle](#review-channel-mcp) for why a bundle
can be present and still be behind the source.

The redirect is not optional. Measured on live sessions, `--disallowed-tools` on its own
does not send the agent anywhere - it asks its question in prose and ends the turn. It rides
inline on `--append-system-prompt` rather than in a file: that flag is listed plainly in
`claude --help`, so there is nothing to probe for, and tmux passes the whole prompt through
as one unmodified argv element. That combination is verified end to end, not inferred - a
dispatched agent given a question-inviting prompt calls `request_input` with structured
options and blocks, with no permission prompt, and resumes when the review is answered in the
dashboard. The tradeoff is that a dispatched agent's `ps` line carries the prompt, which is
fine - it is a static instruction with no secrets in it.

Sessions **you** start are untouched: they keep the built-in menu, which the dashboard
still reads off the pane and answers. Codex is untouched too - these are Claude's flags.

*Which* MCP server those flags point at is decided in one place, `src/server/mission-mcp.ts`:
the built bundle's path, the runtime that executes it (always the binary the daemon itself
runs on: the Electron binary in node mode inside the app, or the daemon's `node` under
`npm start` - never a `node` found on PATH, because a version-manager shim there picks its
Node from the agent's checkout), the name it is registered under, and - for a launch
that requires tools - whether that bundle really serves them. Claude reads
that as a `--mcp-config` file; Codex, when a launch asks for it, reads the same answer as
`-c mcp_servers.mission-control.*` overrides. Either way it is scoped to that one launch and
leaves whatever **Install integrations** registered machine-wide alone.


### Agent reports

An agent posts to your Inbox with the Mission Control MCP tool `post_report`. It takes a one-line
`title`, a Markdown `body` (up to 4,000 characters), and optionally a checkout-relative
`.html` or `.md` `file`, an http(s) `url`, `replaces` (the id of one of its own earlier unread
reports), and `requestId` (the originating request id from a `[mission-control:...]` request marker
when answering a specific operator request). A standalone report needs no `requestId` and creates
no Reply; under [Focused Inbox](attention-and-alerts.md#focused-inbox), a verified
`requestId` (or, when omitted, the only open request for this session within 24 hours) lets the Inbox pair a matching unread Reply
beside the report without copying Reply text into permanent report storage or altering report
history on `GET /api/sessions/:id/reports`. The tool returns at once with a receipt naming the report's id (`r-42`) and telling the
agent not to wait for a reply. By default, the description tells agents to report when you ask
for a report or an update, and to deliver a requested scout as the report. You can edit and reset
this guidance in Settings > **Reports**
([When reports get chatty](attention-and-alerts.md#when-reports-get-chatty)). The session's MCP
child reads it once as it starts (`GET /mcp/reports/guidance`, with a short timeout and the
default on any failure), so a change reaches sessions started afterwards and a running session
keeps what it started with. Unsolicited progress goes to `report_status`, and anything urgent or needing
your decision is a `request_input` question; that half of the description never changes. When the
[Focused Inbox](attention-and-alerts.md#focused-inbox) flag is on,
`GET /mcp/reports/guidance` also supplies a separate `style` paragraph matching
`ui.inbox.writtenDetail` (**Concise** or **Detailed**): for reports posted under your guidance
above (such as requested results or review-worthy findings), it asks agents to update the same
unread result with `replaces` and follow the selected writing detail while explicitly deferring
to your saved posting instructions and any explicit operator request for more or less detail.
Your custom posting policy, editable 2,000-character guidance budget, ordinary conversation
answers, and spoken answer length stay unchanged.

While [Report briefs](attention-and-alerts.md#focused-inbox) (`report-briefs`, on by default) is on
as well, that route also answers `brief: true`, and a session started then has a `post_report` that
requires a `brief`:

- `outcome`: what happened, in one or two sentences (280 characters).
- `needsYou`: what you have to do, as an instruction (200 characters). The agent must answer it;
  an empty string means nothing is needed.
- `watchOut`: optional, one thing that would change what you do next (200 characters).

A Markdown link counts as its label, and each line is stored up to 1,000 characters with its
addresses. A brief over a limit is refused with the limit, and nothing is posted. A
session that started earlier keeps the tool it started with, and its reports are accepted without
a brief. Mission Control never writes a brief itself. The brief is stored with the report, returned
wherever the report is, and restated with it in a reply or a follow-up task.

- **Stored apart from questions.** A report has its own table and never becomes a review: the
  session does not turn amber, nothing counts toward **need you** or **to answer**, completion is
  not held, and Foreman never sees it. It is read in the attention inbox's
  [Reports](attention-and-alerts.md#agent-reports) section and counted in the top bar's **to read**.
- **An attached document is copied.** The file must be inside the session's checkout (the same
  containment rules as the Files viewer: no symlinks, nothing outside), an `.html` or `.md` file,
  at most 2 MiB. It is copied to `<state home>/reports/<id>/` when the report is posted, so worktree
  cleanup does not take it away.
- **Replacing a report.** `replaces` must name one of the agent's own reports that is still
  waiting to be read. Anything else is refused with the list of the agent's open reports and their
  titles, so an agent that lost the id can retry. A resident is one author across its runs.
- **A report outlives its session.** It keeps the author's name, task, repository and resident
  profile from when it was posted. `GET /api/sessions/:id/reports` lists every report the session
  posted, every version, read or not, after the session has gone.
- **In the conversation.** Each report is an entry in its session's conversation at the moment it
  was posted, marked **Report**, with its title (click it to show the body and link), its id, its
  version when it replaced an earlier report, and how it stands: **Waiting to be read** with
  **Mark read**, **Replaced by a later version**, or how you cleared it (**Read**, **Replied to**,
  **Followed up in a new task**, or **Read, with Mark all read**). Every version keeps its entry,
  so a replaced report stays
  here after the inbox shows only its successor. Entries come from the history route and update
  live as reports are posted, read and replaced. Opening an entry opens the same report in the
  inbox: there is one open report on screen.
- **Replying and following up.** From the report's inbox card you reply to a running agent, or
  start a follow-up task for a session that has ended; see
  [Answering a report](attention-and-alerts.md#answering-a-report). Who may call
  `POST /api/reports/:id/reply` and `POST /api/reports/:id/follow-up` is set out in
  [Agent reports](security.md#agent-reports) in the security guide. A reply is delivered as an
  ordinary operator message, but its text is built from the report: a line naming it, the report
  restated, then your words (see the format in
  [Answering a report](attention-and-alerts.md#answering-a-report)).
  Messages you type in the composer are unchanged: nothing is added to them. Under
  [Focused Inbox](attention-and-alerts.md#focused-inbox), replying to a filed voice Reply
  whose originating conversation has changed (after a session reset or when a resident has been
  relaunched in a new run) refuses a silent send and asks for explicit handoff confirmation naming
  the current target session before delivering the draft. When a Reply's session is no longer open
  and no local transcript history is cached, the Inbox keeps the stored Reply copy available and
  states whether it is complete or truncated at the 64 KiB cap.
- **A muted agent.** Muting an agent never refuses its posts and never changes its conversation:
  every report it posts is an entry here, waiting to be read, while the inbox leaves it out and no
  notification is raised for it.
- **Open report.** A report with an attached document offers **Open report** on its inbox card
  and its conversation entry. It reads the copy stored under `<state home>/reports/<id>/`
  through `GET /api/reports/:id/document`, never the checkout, so it opens after the worktree is
  gone and shows what was posted even if the checkout file changed since. An HTML document is
  drawn in the dashboard's sandboxed preview frame, which runs none of its scripts and fetches
  nothing; a Markdown document is drawn by the dashboard's Markdown renderer. The route serves
  the stored copy as an attachment with `nosniff` and a `default-src 'none'; sandbox` policy, as
  an archived page is served. A stored copy that has gone missing is a 404 whose message the
  reader shows; one that is there but cannot be opened (a permission or I/O error) is a 500
  naming the error code, never reported as missing. Opening the document records the first open, like opening the report, and does
  not mark it read.
- **Publish as scout.** The inbox card also offers **Publish as scout**, which saves the
  document, with the files it links to beside it that were stored when the report was posted, to
  the [scout archive](archives.md#how-a-report-produces-one). A link to a file that was not
  stored is unlinked and listed as missing evidence. Nothing is archived unless you press it. The card then reads **Published** with **Open archive**, which opens the
  archive on the Scouts page; a document the archive refuses (a script, say) lists every problem
  on the card and publishes nothing. Pressing it again returns the same archive. If that archive
  is deleted or leaves the library, the card offers **Publish as scout** again; see
  [How a report produces one](archives.md#how-a-report-produces-one). It does not mark the
  report read. `POST /api/reports/:id/publish` is the operator's alone and takes nothing but
  the report id: a request that carries a page or a path is refused. A report with no document
  cannot be published.
- **Older MCP bundles.** A session on an MCP bundle older than this build does not have the tool.

### Scout reports from a session

The **Scouts** detail tab, immediately left of **Diff**, lists reports explicitly published by this session. Press Shift+Y
with the session selected to open it, or use the tab in either Board or Console detail.
Selecting a report opens its source HTML in the Files preview. **Open archive** reads the
immutable published copy in the archive reader with a source-session filter. Report publication is
available from every task kind and from taskless sessions; it does not complete the task.
With **Scout reports in Inbox** on, which is the default, a session can also
[send the same archive to Reports](archives.md#send-a-scout-to-inbox) in the submission call.
See [Archives](archives.md) for titles, immutable retries, and retained provenance.

### Pi provider failures

A Pi assistant turn recorded with an error shows **Pi turn failed** and a bounded, redacted
provider diagnostic in the conversation, including when the provider produced no response.
The marker survives reload and remains beside later successful turns. The managed session
stays available for another message after the provider or credentials are repaired.

## Spoken messages

With Voice addressing enabled, a spoken operator turn waits for the agent to finish working.
In either conversation view, the Spoken mark identifies the operator’s words. Expand **What the
agent received** to read those words together with the notes the daemon appended at delivery.
