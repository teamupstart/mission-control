# Claude-session control (preview)

From a built checkout, start Mission Control and run `node dist/cli/mctl.mjs setup`. Setup enables the `headless-mode` preview flag, stages the built mod in the Mission Control state directory, and installs it for the current Claude Code user. It detects Claude through `MISSION_CLAUDE_BIN`, PATH, or supported local installation paths. An explicit binary override is authoritative.

Run `node dist/cli/mctl.mjs doctor` to check the daemon, flag, Claude, installed mod, staged version, and allowed daemon calls. Doctor reports enabled plugins with load errors as failures. It does not change settings or spend model tokens.

The staged marketplace carries two mods: v2, the plugin `mission-controller`, and v1, the plugin `mission-control`. Setup installs v2 and uninstalls v1 if it is installed at user scope, so only one mod runs. Run `node dist/cli/mctl.mjs setup --mod v1` to install v1 instead, which uninstalls v2. Doctor checks whichever one is installed: v1 when it alone is installed at user scope, otherwise v2.

Setup retries a failed plugin install once. If it still fails, the report includes commands to register the staged marketplace and install the plugin. A failed upgrade can leave the plugin uninstalled; run the recovery commands or retry setup. Setup refuses to stage the mod inside a Git checkout, including through a symlink. Set `MISSION_HOME` to a persistent state directory outside the checkout. Setup also refuses an existing `mission-control` marketplace that points elsewhere; remove that registration before retrying.

## Workflow trust

Live delivery is how a workflow returns review feedback: when a reviewer finds problems, Mission Control types the repair instructions into the agent's session so it starts fixing them. It does not push branches or open pull requests; the agent does that itself. A task whose workflow uses Live delivery is refused at dispatch until two things hold: Live delivery is on for the machine, and the repository is in the Workflows allowlist. The same allowlist entry also lets the workflow's Command nodes run against branch code in that repository. The refusal reads `This workflow uses Live delivery, which is not granted for this repository`. Both are what the dashboard grants in Settings, Workflows and Trust.

`mctl setup` makes both grants for you, without asking, in its `trust` step after `flag`. It trusts the repository you ran it from, found through git, so run it from the checkout you dispatch into. A worktree or a subdirectory resolves to the repository it belongs to, and the grant covers every worktree of it. The step grants only the Workflows cell: Foreman, Inspector and shipping keep their own grants. It changes only what is missing, so a second run reports `already trusted`. Outside a git repository, or when the app runs setup from the dashboard, the step is skipped and says how to grant later. `mctl setup --off` leaves trust as it is.

A Claude Code session with the mod trusts the repository it starts in, too. When it registers, the daemon adds that repository to the Workflows allowlist if it is not covered yet (`src/server/home-dispatch/trust.ts`), so opening Claude in a new repository is enough to dispatch from it. Only the allowlist changes: if Live delivery was switched off for the machine, it stays off. The registration answer's additive `trust` block (`repoTrusted`, `autoTrusted`, `liveEnabled`) says where the repository stands, and `autoTrusted` is true only on the registration that added it. A dispatched agent never registers as a home session, so it cannot trust a repository by starting in one. The **Trust repositories Claude Code starts in** checkbox in Settings > Workflows (`workflows.autoTrustRepos`) turns this off. It is on by default, upgrades included, and only the operator can change it.

`mctl trust` does the same by hand, for another repository or to take a grant back:

```sh
mctl trust                 # Live delivery, whether this repository is trusted, and every trusted entry
mctl trust status --json   # the same as JSON
mctl trust grant [path]    # turn Live delivery on and trust the repository at path (default: here)
mctl trust revoke [path]   # remove that repository's own entry; Live delivery stays on
```

`revoke` says so when a broader entry, such as a parent directory, still covers the repository. While auto-trust is on, it also warns that the next Claude Code session in the repository trusts it again; status reports auto-trust beside Live delivery. These commands use the operator's daemon token, so an agent session cannot make a grant: `mission_settings` keeps `workflows.liveEnabled` and `workflows.repoAllowlist` with the operator.

Run `node dist/cli/mctl.mjs setup --off` to turn off the preview without uninstalling the plugin. To remove it, run `claude plugin uninstall mission-controller@mission-control --scope user`, or `mission-control@mission-control` for v1. Service installation and the Codex setup step are not available in this build.

## The Mission Control pane

With the preview on and the mod installed, Claude Code opens a Mission Control pane beside the conversation (or above the prompt in a narrow window). It has two tabs, and two more behind a second preview:

| Tab | Key | Shows |
|---|---|---|
| Needs you | `i` | Every question, plan and review that waits on you, oldest first, then blocked runs. |
| Tasks | `t` | Running and ready tasks, a slot meter, cost and age, and each task's stage rail `start > work > review > pr > merge`, then one queued and shelved summary line. |
| Workflows | `w` | Each run's stage rail, checks, reviewers and any blocked reason. Preview. |
| Residents | `r` | Each resident loop's state, with Run now and Pause or Resume. Preview. |

**Answering happens in place.** The focused row in Needs you opens under itself with its question and its answer buttons on one row. `1` to `9` answer that item, and focus then moves to the next item. A plan is approved with the focused `Approve rev {hash}` button and Enter, and has no hotkey, so one stray key cannot approve it. `m` asks for changes. A request raised by a resident run opens exactly like a question: its options, the text field when it takes text, and chat when it is on. Reviews that only the dashboard can decide, including a resident request with several decisions, are shown with a pointer to it. Each view ends in a line of key hints, for example `↑↓ move · 1-9 answer · c chat`.

**Names and colour.** A worker is named by its title in bold with its call sign quoted beside it, and a task id is never shown. Colour goes on text only, by your theme's roles (waiting warning, blocked error, running claude, ready success, workflow names suggestion, quiet text dim). The glyphs `▲` waiting, `✗` blocked, `●` running, `✓` ready and `◌` queued say the same thing without colour.

**The start-up line.** Above the prompt, until your first message, one plain line says what is running across Mission Control and how to reach the pane: `◆ Mission Control  3 running · 1 waiting · ctrl+x tab 1 pane`, or `◆ Mission Control  idle · ctrl+x tab 1 pane` when nothing is in flight. The counts are the same global counts the band shows, worded by the same formatter, and the key reads `ctrl+x tab 1 close` while the pane is open. When the start dialog will not open, `/mission-dispatch` is added if the line has room. The line never passes 72 columns; when it would, the command hint goes first, then the pane key, and the counts never go. A mod and daemon that disagree on version replace it with `◆ mod and daemon versions differ | run mctl doctor`, and a daemon that is down or has the flag off shows one reason line instead.

**The band.** Above the prompt, one row shows what is in flight across the whole of Mission Control, whoever started it, so you see it without opening anything. It reads the inbox's `global` block and words it with the same formatter as `mctl status --line`, so it agrees with the Electron app. While something waits or is blocked it is the coloured Needs you row: a glyph for the worst state, `Mission Control  2 running · 1 waiting · 4/20 slots` (blocked, ready and queued join the line only above zero), and a `1 Open` button that opens the pane on Needs you. While nothing needs you it is one dim row with the same line and the same button, such as `Mission Control  3 running · 0 waiting · 4/20 slots`. The band shows nothing only when the daemon is down or the flag is off. If your own statusline already shows the count, turn on Settings > Dispatch > Hide the idle Mission Control row (`mission_settings` key `ui.idleBandHidden`); the Needs you row always shows. There is no status line entry. Toasts announce each new question, plan, review, ready and failed task once. `1 Open` still opens this repository's Needs you list; the pane's own scope and grouping come later.

**One key opens and closes the pane.** The band's button is the toggle: it reads `1 Open` while the pane is closed and `1 Close` while it is open, on the Needs you row and the idle row alike, so the key stays on screen after the start-up banner is gone. Press `ctrl+x tab` to put the keyboard on the band, then `1`. From the prompt, `/mission-dispatch pane` does the same: it opens the pane as you left it, or closes it when it is open. Closing never loses typed text or an open item, because the pane keeps its state for the session, and a pane you closed stays closed (the automatic open at session start happens once). Inside the pane, Esc returns to the prompt (and still goes back from a chat first) and `ctrl+x x` closes it. A single chord such as `ctrl+x p` is not offered: on Claude Code 2.1.333 the mod engine delivers no chords to a mod (its key event is never raised for one, and a button can only take a chord the engine itself already binds), so the banner and band name only keys that work.

**The start dialog.** A new interactive session opens with one question under the header Mission Control, `What do you want to do?`, and two choices: `Dispatch a Mission Control task` (hand work to a background worker, this chat stays open) and `Just chat` (keep working in this session). Neither says "launch", so it never reads as opening the app, and every later dialog says "dispatch" for the same action. `Dispatch a Mission Control task` goes on to the list of task kinds, then After work and Repo; the list ends with `Check in on my tasks`, which opens the Needs you pane, and Back from the list returns to this first screen. The dialog is never shown for a resume, fork or compact start or a non-interactive session, and a person who chose either answer, or pressed Esc, is not asked again in that session. The start-up banner does not repeat them: the dialog follows it. A first screen the engine refuses to open is a failure, not a dismissal: the line `The Mission Control start menu could not open. Run /mission-dispatch.` shows above the prompt and the cause goes to the debug log, whereas Esc stays silent. Pressing Esc at the first screen or at any later question before a task exists (Kind, After work, Repo, the description, Confirm) is the same as `Just chat`: nothing is created and nothing is printed. Esc or Cancel at Confirm also discards the draft. A typed `/mission-dispatch` instead answers a dismissed dialog with one line, `Cancelled. Nothing was created.` Esc never starts or saves a task.

**Going back in the dispatch dialogs.** Every dialog after the first ends with a `Back` option that the mod adds, and no dialog shows more than four options, `Back` and `More...` included. The daemon's own options are shown word for word and in the daemon's order. To make room for `Back`, a daemon page of four is dealt out again as pages of two plus `More...`, then a last page of up to three: the same options in the same order, with only the page breaks moved. `Back` is always last, from any page. Back returns to the question before, keeps the answers you already gave, and never creates, starts or files anything. A kind, after work or repository you picked is asked again; text you typed (a repository, the description) is offered back as `Keep what I typed`, so nothing is retyped. Going back past a draft discards that draft at the daemon, and the next step makes a fresh one from your answers. At Confirm, `Change something` goes back to Kind and then After work on the same path (so `Back` from Kind returns to the same Confirm), and `Back` returns to the question before Confirm; because `Back` takes the fourth place there, Cancel at Confirm is Esc, and a Confirm with nothing before it keeps its `Cancel` option. Esc is separate: it only ever leaves the flow, as above, and is never Back. Back is not offered on the first dialog shown, nor when the description is typed into the prompt box (that is not a dialog); there, press Enter on a blank `/mission-dispatch` once to be reminded and a second time to drop the waiting draft.

**Chat (preview).** `c chat` on an open item turns the pane into that worker's conversation, with the question pinned on top and the header naming the worker. Your words go to the worker unchanged. `b Back` always returns to the list. Esc also goes back, but Esc is best effort: if it does nothing, use `b Back`. What you typed is kept for that worker either way.

Workflows, Residents and chat need no flag of their own: they are available exactly when Headless mode is on. With it off the daemon refuses every dispatch route, including the residents, transcript and send routes, and the pane draws nothing.

## One global status

`GET /dispatch/inbox` is global. `items`, `needsYou`, `counts` and `dashboardOnly` cover every task and every question that needs you, whatever started it (a Claude home session, `mctl`, the dashboard or the Electron app) and whichever repository it is in, so a question from a dashboard task reaches the pane. The additive `global` block (`running`, `waiting`, `blocked`, `queued`, `ready` and `slots`, with `used` and `ceiling`) is read from the same per-task computation, so its counts always equal `counts`. Slots come from Foreman's agent count and its `maxSessions` ceiling, the numbers the Electron app shows. The counts are one per task, so a task with several pending requests is one waiting task though each request is its own item, and a resident without a request is still counted as a running task though it is not listed. A question no task owns (a taken-over, ambiguous or taskless session) is its own waiting item and counts once as waiting, so `needsYou` and the counts agree. Older daemons omit the block, so readers treat it as optional. The additive `kindCounts` block splits the same counts by task kind (each kind's tasks in each state), so the kinds always add up to `counts`, and the additive `foreman` block says whether Foreman is switched on (`enabled`) and whether a worker leads it now (`running`). Both are optional for the same reason.

Each item carries its repository: `repoRoot` (the task's primary repository, or where its question was asked; null when it has none), a short `repoName`, and `inThisRepo`, which the daemon computes relative to the calling session's repository. It is true when the item's repository or an attached one is the session's, when the session started the task itself, and for a resident with no repository. The pane never recomputes it. `origin` is `home-session`, `mctl`, `resident` or `dashboard`. The residents list carries the same three fields. A question from a session that has no task is listed too, as a dashboard-only waiting item with the asking session's repository. `canMessage` on an item is true for a home session only where the send route would accept a message, and `chat_first` is refused where the follow-up message could not be sent. The start-up banner still counts only this repository's home-dispatched work.

An item also carries the additive `model`, the friendly name of the model its live session runs (the name the dashboard's card shows), and leaves it out until a session has reported one. An item's `run` block names its repair round as `step` (null at round 0) and the most repair rounds the run allows as `of`. For an open run it also carries `stages`, the current round's stages in order with the tones the dashboard's stage meter draws (`passed`, `running`, `waiting`, `stopped` for a stage carried from an earlier round, `failed`), and `stageIndex`, the stage the run is on, or null once every stage has settled. The daemon computes them with the dashboard's own stage fold (`src/shared/workflow-stage-status.ts`), so the two always agree. A finished run, an Inspector-only round and an older daemon send no stage list. A resident carries the same optional `model`.

`POST /dispatch/answers` accepts an answer, an approval or a request for changes on an item from any repository, for the local operator: the daemon listens on loopback only and needs the token. Its refusals are unchanged: a stale revision, an item only the dashboard can answer, a session shared by more than one task, a caller that is not a registered home session, and `mctl` answering only the tasks it started. A home session may also run, pause, resume and chat with a resident of any repository.

`mctl status` reads it:

```sh
mctl status          # one line per state, then slots
mctl status --json   # the global block as JSON
mctl status --line   # Mission Control  3 running · 1 waiting · 4/20 slots
```

`--line` shows running and waiting always, and blocked, ready and queued only when above zero, so it is safe to call from your own statusline script. `--json` and `--line` give up after 1.5 seconds and, when the daemon is down, the flag is off or the daemon is too old, print nothing and exit 1, so a statusline never hangs or shows an error. Plain `mctl status` prints the reason to stderr. The band uses the same formatter (`src/shared/home-dispatch-status.ts`).

## The v2 mod's inbox pane

The v2 mod (`src/modv2`) draws an inbox pane beside the chat. `/mission-control-inbox` shows or hides it, and `/mission-control on|off|reset` includes it with the banner. It starts hidden, because a pane nobody asked for takes columns from the chat. Its `inbox` setting opens it at start-up, and closing it yourself counts as hiding it. After a restart it always opens on the list.

When something newly needs you (a question, plan or review that was not waiting at the last poll), the pane opens on its own for this session, without taking the keyboard and without changing the stored `inbox` setting. It opens once per ask: a pane you closed stays closed for that ask, and the asks already waiting when the session starts never open it.

`/mission-control-focus` puts the keyboard on the pane, opening it first when it is hidden; Esc returns to the prompt. The mod engine delivers no chords to a mod, so the mod binds no key itself: bind the command to a key through Claude Code's own keybindings, or use the engine's `ctrl+x tab` to focus the pane.

The banner above the prompt has three rows. The first holds the title and the running and needs-you counts, always drawn, even at zero. The second counts open tasks by kind, with the backlog (queued and shelved tasks) after bugfix and `residents` last; `document` and `pipeline` appear only while they have open work. The third reads `Health  ● Daemon  ● Foreman  Open app ↗`: a dot per service, green and breathing while it is well and still amber, red or gray otherwise, then a link that opens the dashboard. While the daemon is not healthy the row shows its address and a short reason instead, and Foreman and the link are left out. The row ends in the inbox toggle, `i Open inbox` while the pane is closed and `i Close inbox` while it is open, which does what `/mission-control-inbox` does; press `ctrl+x tab` to put the keyboard on the band, then `i`. It takes `i` rather than v1's `1` because the launcher's menu shares the band and holds the digits.

The v2 mod toasts each task that becomes ready to ship (`Ready to ship: <title>`) or fails (`Failed: <title>`), once per change and never for what the first read after start-up finds. Several at once are counted (`2 tasks ready to ship`, `2 tasks failed`).

**When the mod and the daemon disagree on version.** Every registration answer carries the daemon's version (`daemonVersion`) and the oldest mod API it serves (`minModApi`); the v2 mod compares them with its own version and `modApi` (`MOD_API`, written into its `plugin.json`). The verdict is in `src/modv2/hooks/version.ts`, covered by `test/modv2-version.test.ts`, and is told through v2's own surfaces:

- A daemon whose `minModApi` is newer than the mod's refuses it, as v1 goes inert. The mod toasts "Mission Control {daemon} needs a newer mod than {mod}. Run \`mctl setup\`, then restart Claude Code." once, and then calls the daemon no more for that session: the banner's third row reads `Daemon {address} needs a newer mod · run mctl setup` (`· mctl setup` when narrow) with an amber border and no counts, the inbox pane reads "Mission Control needs a newer mod. Run \`mctl setup\`, then restart Claude Code.", and `/mission-dispatch` answers with the toast's line. A new session or `/clear` asks the daemon again.
- A daemon newer than the mod toasts "Mission Control {daemon} is newer than this mod ({mod}). Run \`mctl setup\`, then restart Claude Code." once, and everything else works as usual.
- A mod newer than the daemon toasts "This mod ({mod}) is newer than Mission Control {daemon}. Restart or update Mission Control, then run \`mctl setup\`." once.
- The same version, or an answer without the version fields, shows nothing.

`mctl setup` installs v2 by default, so the line names it without `--mod`.

While the banner is shown, the mod raises a toast when a poll finds a task newly waiting on you (`Needs you: <title>`, held for eight seconds), a task newly running (`Started: <title>`) or a task newly added to the backlog (`Added to backlog: <title>`). Several tasks of one kind in one poll become one toast with a count. The first poll of a session, and the first after the daemon was unreachable, announce nothing. A task that resumes after you answer it, or moves from running into the backlog, is not announced.

The pane has four tabs, in this order, on keys 1 to 4:

- **Running** lists the active sessions only: running work whose session Mission Control still holds. Each card shows four lines:
  1. The task name, truncated to fit.
  2. Task type, model and how long it has run.
  3. The workflow, a segmented bar with one segment per stage, and the stage it is on, as `Review 2/3`.
  4. The repair rounds spent against the most allowed, as `rounds ●●○ R2/3`.

  Stage segments use the dashboard's tones, and each tone has its own glyph so the bar reads without colour:
  - █ passed
  - ▓ running
  - ░ waiting
  - ▒ carried from an earlier round
  - ╳ failed
- **Backlog** lists tasks that have not started, each as a card of three lines: the task name, the task type and agent (or model), and whether autopilot will start it. `autopilot on` tasks come first, in queue order, with their place as `autopilot on · #2`. `autopilot off` tasks follow, most recently changed first. A task you stopped on purpose also reads `autopilot off`, because it resumes only when you say so. A backlog task has no session yet, so its card cannot be followed; open Mission Control to change it.
- **Needs you** shows how long each item has waited, what it waits on, and the question. A question, or a request a resident raised, is answered in place: its card carries one button per option (up to nine) and, when it takes text, an `Or write an answer` field. The tab row holds keys 1 to 4, so an option is reached by focus and Enter rather than by digit. An answer goes through `POST /dispatch/answers`, as v1's pane sends it. Once it lands, the card leaves at once with `Sent to "<title>": <answer>`, and the list is read again. A refused answer keeps the card and what you typed, and says why. A plan is decided in place: its card shows the revision you are reading, an `Approve rev {hash}` button and a `Request changes` button that opens a `What should change?` field. Neither takes a hotkey, so approval is reached by focus and confirmed with Enter, never by one stray key. Approval is sent for the revision shown, and changes must say what should change. A plan revised since you read it is refused with `The plan changed since you read it.` and the revision now shown, nothing is sent, and what you typed for the old revision is dropped. Reviews, plans without a revision and asks only the dashboard decides draw no controls; a question with neither options nor a text field reads `Answer this one in Mission Control.`
- **Residents** shows each resident's loop state, model, context used and next run, as `next run in 5m`. A resident with a turn under way reads `running` in the running colour behind `✻`, Claude Code's working mark, which turns where the surface can run a mod's surface module and stays still elsewhere, so it is never mistaken for one that is only waiting (`◌`).

Pressing a card follows that session in the whole window. Your turns sit on Claude's accent rail under "You", the agent's turns on a grey rail under its name, and tool calls hang beneath in the tool colour. Under the latest turn, just above the composer, one live line says what the agent is doing now, like a typing indicator: `✻ Working · Bash npm test · 12m · 2 subagents (Explore, Plan)`. It names the tool when the latest turn ends in a tool call, and the subagents still running. While the agent works the `✻` turns; otherwise the line reads `◌ Idle, waiting for a message`, `▲ Waiting on you`, `◌ Starting`, `‖ Hibernated`, `✓ Done`, `✗ Failed` or `○ Cancelled`, from the task status the transcript read carries. For a resident the line follows its loop state (`✻ Working`, `◌ Waiting for its next run`, `↻ Compacting`, `‖ Paused`, `○ Ended`), so it agrees with the status line on its card. The time is how long the task has run since it was dispatched, as the daemon measures it on each transcript read, so it moves with the 1.5-second chat poll. A pane too narrow for the whole line drops the subagents' names first, then cuts the tool's target. Cost is not shown. The line goes away once the session has ended. Working and idle are read from the transcript: the daemon reports no session state on this route, so a session whose latest turn is the agent's words, with no tool call after them and no subagent running, reads idle. Esc or Back returns to the docked list, and your draft is kept. A followed session that needs you points to Mission Control to answer, and the conversation offers no answer controls of its own: answers stay on the Needs you tab.

A followed resident is its detail view. Its card leads with a status line: `Running` (behind the turning `✻`) while a turn is under way, `Waiting` between runs, `Compacting`, `Paused` with its pause reason, or `Ended`, then `run requested` or when it runs next (`next run in 45s`, `next run in 5m`, `next run due now`). The line is measured from each list read, so it counts down with the poll. Under the card are the actions the state allows, as v1's Residents tab offers them: `Run now` unless a turn is under way or a run is already requested, `Pause` while it loops, `Resume` while it is paused, and none once it has ended. `Run now` on a paused resident resumes it first, as the daemon does. They take no hotkey, because the composer below takes letters. An action goes through `POST /dispatch/residents/{runId}/{run-now|pause|resume}`, one at a time. Once it lands the pane says so in v1's words (`Librarian: paused.`) and reads the list again; a refusal says why and a 409 or 404 reads the list again. An action the state read last no longer allows is not sent. A resident waiting on you shows the Needs you card instead, with no resident actions.

## The v2 mod's launcher (preview)

The `modv2-launcher` preview flag gives the v2 mod one way to start Mission Control work that needs no command and no task vocabulary. It needs Headless mode as well. With the flag off the mod draws no menu, registers no tool, and `/mission-dispatch` says the preview is off instead of opening the launcher.

**The first menu.** A brand-new interactive session (never a resume, a `/clear` or a reload) shows one menu under the banner once the daemon answers its registration:

| Row | Description |
| --- | --- |
| Just chat | Work here in this session |
| Ship a change | Build it and open a PR · ship |
| Fix a bug | Reviewed fix, then a PR · bugfix |
| Make a plan | A reviewed plan · plan |
| Scout it out | Investigate and report · scout |
| Update the docs | Reviewed docs, then a PR · document |
| Check in | what needs you and what is running, or `all clear` |

The task rows are the kinds a home session can dispatch, in their usual order, and the wording lives in `src/shared/launcher-menu.ts`. The prompt keeps the keyboard. On an empty prompt, digits 1 to 7 pick a row and ↑ ↓ and Enter move and pick; the first character typed is Just chat and the menu goes away. Check in opens the inbox pane and focuses it. The menu waits 1.5 seconds for the daemon: a slower, absent or refusing daemon gives plain chat, while the banner still fills in when the daemon answers.

**The task chip.** Picking a task row replaces the menu with a chip (`● Fix a bug · mission-control · then Bug Fix Review`) and the prompt becomes the task's description; the chip says what to describe (`Describe the bug below`). Enter creates the draft and confirms it in one pass without a model turn; the prompt empties once the daemon has the task, and a toast gives the receipt by kind and repository, never a task id. A refusal returns to the chip with the daemon's sentence and puts the description back in the prompt. Esc goes back to plain chat. Tab opens **Task details**, a focused pane (seated above the prompt, or docked beside the conversation in fullscreen) with a choice for the kind, the repository (outside a repository), After work (when the kind has more than one choice) and **When** (Start now or Save to backlog). The chip's key hint follows When. Option+Enter stays the newline it always is.

**Asking Claude.** With the flag on, the mod registers `start_dispatch`. Claude calls it only when you ask for Mission Control work in your own words, and the call opens the same chip with Claude's short title, your words as you typed them and a count of the context Claude added (the details pane shows it). The worker receives your words and Claude's context as separate parts. Enter files it and Claude is told the receipt; Esc tells Claude `cancelled`. A prompt that asks for Mission Control also carries the existing one-line nudge to the tool. This confirmation stays on the chip because you asked for the task and are at the terminal; it is not a session-initiated request for an absent operator, which belongs in the attention inbox.

**Dispatching at any time.** `/mission-dispatch` opens the same launcher at any point in the session, including a resume or after `/clear`, where the first menu never shows by itself. It keeps v1's name and arguments but draws v2's menu and chip instead of v1's dialogs:

| Arguments | Does |
| --- | --- |
| none | Opens the menu |
| `{kind}` | Opens that kind's chip; the prompt is the description |
| `{kind} {text}` | Opens that kind's chip with the text in the prompt, for you to send with Enter |
| any other text | Opens the chip for the kind the text suggests, with the text in the prompt |
| `inbox`, `check` | Opens and focuses the inbox pane |
| `pane` | Shows or hides the inbox pane, as `/mission-control-inbox` does |

A pane word counts only when it is the whole argument, so `check the flaky logs` is a brief. Nothing is filed until you press Enter on the chip. The menu and the chip belong to the `modv2-launcher` flag, so before drawing anything the command registers the session again and reads the flag from the daemon's answer, as it stands now. With the flag off it draws nothing and answers `The Mission Control launcher is a preview that is turned off. Turn on Claude Code launcher in Mission Control under Settings > Feature flags, then run /mission-dispatch again.` A daemon that is down, has Headless mode off or refuses the token is told in v1's words. The inbox words are not part of the launcher and work with the flag off. While a chip or a filing is open the command leaves it alone and says to press Enter or Esc first. The command is terminal only. Unlike v1, it does not open a task by its id, and `check` does not choose a tab. The parsing and its lines are in `src/modv2/hooks/launcher-command.ts`, covered by `test/modv2-launcher-command.test.ts`.

The daemon decides whether to offer the menu (`offerLauncher`) with the same rule as v1's launcher, plus the flag for a client that sends `launcherMenu: true`, and answers `launcherMenu` with the flag's state so the mod knows whether to register the tool. The state machine is `src/modv2/hooks/launcher-model.ts`. `test/modv2-launcher-model.test.ts`, `test/modv2-launcher-draw.test.ts` and `test/modv2-launcher-tool.test.ts` cover it, the trees and the tool, and `src/modv2/engine-tests/launcher.test.ts` runs the menu, the chip, the tool path and `/mission-dispatch` (mid-session, with a kind and words, with the flag off, and over an open chip) in the engine.

## The packaged app

With the `headless-mode` flag on, the desktop app stages its bundled mod to `{stateDir}/mod/` each time it starts, by writing a sibling folder and renaming it into place. Staging does not install the mod. If the installed version differs from the staged one, `mctl doctor` reports `mod-current` as failed and `mctl setup` replaces the install.

The app does not put `mctl` on your PATH by itself. On an explicit install request (the app's `POST /api/headless/setup/shim` action, which the Settings sub-menu will call) it writes a small script at `~/.local/bin/mctl` that runs the `mctl` bundled in the app, using the app's own runtime. It looks for the app each time it runs, so an app update or a move keeps it working. When the app is gone it prints `Mission Control.app not found, reinstall it or remove ~/.local/bin/mctl` and exits 1. The app refuses to replace a `~/.local/bin/mctl` it did not write, and it leaves one it did write exactly as it is; to refresh an outdated one, remove it and install again.

If `~/.local/bin` is not on your PATH, add this line to your shell profile and open a new terminal. Mission Control never edits the profile:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

To remove the command, run `rm ~/.local/bin/mctl`.

## Developing headless mode

`npm run dev:headless-mode` runs headless mode from a checkout beside the installed app, with no Electron shell or dashboard. It starts a daemon on port 7417 with its state in `.dev-state/` (gitignored), the v2 mod's watch build, and Foreman with autopilot switched on, then opens Claude in the directory you ran it from with the v2 mod loaded. Leaving Claude stops the stack. The daemon and Foreman restart when their source changes, and the logs are in `.dev-state/logs/`.

Before Claude opens, the stack runs the real `mctl setup` against the dev daemon, from the directory Claude opens in, so it takes every step an installed machine does: the flag, trust for that repository, the mod and doctor. The one difference is the mod. `MISSION_MOD_PLUGIN_DIR` names the folder Claude loads with `--plugin-dir`, so the mod step and doctor check that build (`mod-dev`) and install nothing; your own user-scope mod is left as it is. A failed step is printed and the stack still starts.

The state is kept between runs, so tasks you create are still there next time. `npm run dev:headless-mode -- --fresh` starts from an empty fleet. Any other argument is passed to Claude, as in `npm run dev:headless-mode -- --resume`, and `MISSION_CLAUDE_BIN` names a different Claude binary.

Claude reaches the dev daemon through `MISSION_PORT` and `MISSION_HOME`, which the mod, the hook script and the `mission-control` MCP server all read, so the hooks and MCP server already in your Claude configuration report to it. The dev daemon leaves your own `~/.claude` alone: skills and the Pi extension stay inside its state home, and `CLAUDE_SETTINGS_PATH` sends its telemetry settings to `.dev-state/claude-settings.json`. Foreman's autopilot is live, so an enabled backlog task launches a real agent session.
