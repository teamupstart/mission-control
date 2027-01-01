# mctl, the command line

`mctl` reads and drives a running Mission Control daemon from a terminal. Build it with `npm run build`, then run `node dist/cli/mctl.mjs <command>` (the `bin.mctl` entry in `package.json`). Setup, diagnostics and the Claude Code mod live in [Claude-session control](headless-mode.md); this page is the reference for the data commands and for how every command names things.

`mctl --help` lists the commands that are implemented, and `mctl <command> --help` prints the command's usage line and summary, which match the sections below. Commands are `ls`, `get`, `describe`, `resident`, `plugin` and `completion`, with `status`, `setup`, `doctor`, `trust` and `service` covered in [Claude-session control](headless-mode.md).

## Rules every command follows

- **Gate.** Every command that calls the daemon, except [`mctl plugin add`](#mctl-plugin), sits behind the `headless-mode` preview flag. With the flag off, or the daemon not running, or the token refused, the command prints the same actionable message `mctl status` prints (prefixed with its own name) and exits 1.
- **Streams.** Data goes to stdout. Errors, prompts, spinners and progress go to stderr. With `--json`, stdout carries only JSON, on one line.
- **Exit codes.** `0` success. `1` a runtime failure or refusal: the daemon is down, the token is refused, the preview is off. `2` a usage error: an unknown command or flag, a missing value, an unknown name, an ambiguous target. `130` a picker or prompt was cancelled.
- **Terminals.** Output is plain text, with no escape sequences, when stdout is not a terminal, when `NO_COLOR` is set to a non-empty value, when `TERM` is `dumb`, or when `--no-color` is given. On a terminal, state colors and the needs-you accent are drawn. Tables fit the terminal width: flexible columns are cut with an ellipsis, a row never wraps, and a pipe gets whole values.
- **Names, not ids.** Human output names a session or a task by its call sign, session name or title, never by an id alone. Ids appear in `--json` and are accepted as input.
- **Named options.** A kind, workflow, provider, model, effort, repository, Persona, resident profile or similar value matches its stable slug or its exact display name, in any letter case. It never matches by prefix. A miss exits 2 with a did-you-mean and the valid choices. See [Naming things](#naming-things).
- **Targets.** A command that acts on one session takes a call sign or session name (exact, any letter case) or a full id. See [Naming things](#naming-things).
- **One source of truth.** A command calls the daemon route the dashboard's rules sit behind, and keeps no copy of defaults or eligibility.
- **The attention inbox is not answered here.** No command answers, approves or withdraws an inbox item. A command shows that something needs you, and you answer it in Mission Control.

## mctl setup

`mctl setup` is documented with the rest of Claude-session control in [headless mode](headless-mode.md). Its `trust` step trusts the repository you ran it from for workflows. It also handles Live delivery by whether you have ever set it: the first setup on an install turns it on and says `turned Live delivery on (first setup)`; after that, from the dashboard, `mctl trust`, `mission_settings` or that first setup, setup leaves it alone and only reports it, for example `Live delivery is off, as you set it`. See [Workflow trust](headless-mode.md#workflow-trust).

## mctl ls

```
mctl ls [-w|--watch] [-o wide] [--json] [--tasks] [--residents] [--copilot] [--all] [--here] [--repo <name|path>] [--stream <name|id|default>] [--state <state>] [--provider <provider>] [--no-color]
```

List the live sessions Mission Control knows.

Bare `mctl ls` lists your tasks: running task sessions and backlog tasks that have no session yet. It reads `GET /dispatch/sessions`, which classifies, filters and orders the rows in the daemon.

### Kinds

Every row has a kind, and a kind flag selects which kinds are listed. Flags select and never add, so `--residents` lists only residents.

| Kind | What it is | Listed by |
| --- | --- | --- |
| `task` | A Mission Control task: running (it has a session) or backlog (it has none yet) | bare `mctl ls`, or `--tasks` |
| `resident` | A long-running agent on a schedule, yours or a shipped one such as Agent Shepherd | `--residents` |
| `copilot` | A shipped, in-built helper: Copilot and Sidekick | `--copilot` |

`--tasks --residents` lists both, and `--all` lists all three kinds. `--all` with a kind flag is a usage error (exit 2): `--all already lists every kind; drop --residents`. Sessions Mission Control discovered but did not start (ad-hoc sessions) and Foreman are never listed in any mode. Ended and recoverable sessions are never added by a kind flag or `--all`; name them with `--state ended` or `--state recoverable`.

### Columns

| Column | What it shows |
| --- | --- |
| NAME | The call sign, else the session's name. |
| KIND | `task`, `resident` or `copilot`. Always shown, so a script that cuts columns sees one layout. |
| STATE | `starting`, `idle`, `working`, `awaiting input`, `awaiting review`, `stopping` or, for a backlog task, `backlog`. With `--state ended` or `--state recoverable`, also `ended` and `recoverable`. |
| PROVIDER | The harness display name: Claude Code, Codex, Pi or Gemini (Antigravity). |
| MODEL | The model the session reports, or the configured model before a report arrives. When the daemon knows its ID, it uses the latest catalog label. `-` means the model is unknown. |
| TASK | The task title; a resident's or copilot's profile name. |
| STREAM | Shown while Work streams is enabled: the task's work stream name, or `-` for Default and non-task rows. |
| REPO@BRANCH | The repository's short name and the branch, or `-` when the session has no repository. |
| ACTIVE | Time since the last activity, such as `2m ago`. |
| ASK | `needs you` on a row that holds an open attention-inbox item, blank otherwise. |

`-o wide` adds RUNTIME (`terminal` or `sdk`), EFFORT, COST, CONTEXT (share of the context window used), STARTED (local time) and REPO PATH (the full path, last). When the terminal is too narrow to show those values, `-o wide` leaves the extra columns out, rightmost first, and says so on stderr, rather than cutting every value to an ellipsis; `--json` always carries every field.

EFFORT shows the value reported by the agent. Until the agent reports it, a task-backed session shows the launch effort stored on its task. If neither value is available, the wide table shows `-` and JSON omits `effort`.

### Order

Rows that need you come first, then working rows, then the rest. Each group is ordered by most recent activity. The same order is in `--json`.

### Filters

Filters combine as AND with the kind selection. `mctl ls --here` lists running and backlog tasks in the current repository, `mctl ls --here --all` lists every kind there (a resident with no repository is not "here"), and `mctl ls --residents --state working` lists working residents.

Filters combine as AND. `--repo`, `--state` and `--provider` may be repeated, and repeated values of one filter are OR.

| Flag | Meaning |
| --- | --- |
| `--here` | Only sessions in the repository that contains the working directory. Outside a repository it exits 2 and says so. |
| `--repo <name\|path>` | Only that repository: its short name (any case) or a path inside it. A relative path is resolved against your working directory, not the daemon's. |
| `--stream <name\|id\|default>` | Only sessions in that work stream (requires Work streams to be enabled). Repeatable; shown as `stream=<name>` in `--watch` headers. |
| `--state <state>` | Only that state: `starting`, `idle`, `working`, `awaiting_input`, `awaiting_review`, `stopping`, `ended` or `recoverable`. |
| `--provider <provider>` | Only that harness: `claude`, `codex`, `pi` or `gemini`, or its display name such as `Claude Code`. |
| `--tasks` | List tasks. This is the default, so it matters only beside another kind flag. |
| `--residents` | List residents. |
| `--copilot` | List Copilot and Sidekick. |
| `--all` | List every kind: tasks, residents and copilots. It adds no ended session, no ad-hoc session and no Foreman. |
| `-w`, `--watch` | Keep the table on screen and redraw it as sessions change. See below. |

### Output

- `-o wide` adds the columns above.
- `--json` (or `-o json`) prints `{"sessions": [...]}` and nothing else on stdout. Every row carries `sessionId`, `taskId` (absent for an ad-hoc session), `kind` (`task`, `resident` or `copilot`; `ad-hoc` exists on the wire for other callers but `mctl ls` never asks for it), `name`, `state`, `agent`, `provider`, `needsYou` and, when known, `runtime`, `callSign`, `model`, `task`, `repoRoot`, `repoName`, `branch`, `effort`, `costUsd`, `contextPct`, `startedAt` and `lastActivityAt`. A backlog task has no session yet, so its row carries `state: "backlog"`, the task's id as both `sessionId` and `taskId`, and no `runtime`, `model`, `effort`, `costUsd`, `contextPct`, `startedAt` or `lastActivityAt`; a consumer recognizes it by `state` and acts on `taskId`. The shape is `SessionListSchema` in `src/shared/home-dispatch-sessions.ts`; a later release only adds fields.
- `--no-color` forces plain output on a terminal.

On a terminal, when a row needs you, a line on stderr says how many, names the first, and gives `mctl open '<session id>'` (the id, quoted, so a name with spaces or one that is shared still opens that row), because the inbox is answered in Mission Control. An empty result prints one line on stdout and exits 0. With no filters it reads `No live sessions. Start one with `mctl run`, or from Dispatch in Mission Control.` With filters it names them and suggests dropping one, or using `--state ended` to include ended sessions.

### Watching

`mctl ls --watch` (or `-w`) keeps the table on screen and redraws it in place until Ctrl-C. It does not poll: it reads `GET /dispatch/sessions/stream`, a server-sent-event route that sends the same rows, filters and order as the list, so `mctl` keeps no rule of its own. The route sits behind the headless-mode preview and the CLI token like every `/dispatch` route.

- **Rows.** The first frame is a snapshot of the list. After it, a session upsert adds or updates one row, and a removal event removes it. Model labels update when discovery changes the catalog. A session whose state becomes `ended` stays listed, marked `ended`, until the daemon drops it. A row that stops matching your filters leaves the table; a session outside them never joins. A session that is already ended when it first appears is not added unless `--state ended` or `--state recoverable` names it. The stream applies the same kind selection as the list, so `mctl ls --watch --copilot` adds and removes only copilot rows.
- **Status line.** The first line reads `N sessions  filters: <filters or none>  <connection state>`. The connection state is `connected`, or `reconnecting (attempt N, retry in Ns)`.
- **Dropped stream.** When the stream drops, or goes silent for three heartbeats, `mctl` retries after 1s, 2s, 4s and so on up to 30s. While it waits, a `STALE: not current` line sits above the table, with when it was last read, and the rows are dimmed on a terminal. A fresh snapshot on reconnect replaces the rows and clears the mark. A refusal (token, flag off) or a daemon that is not answering when the watch starts exits 1 instead of retrying. If the `work-streams` flag is disabled while an active `--stream` watch is running, the daemon closes the stream immediately without emitting rows from other streams, and the subsequent reconnect is refused with exit 1.
- **Time and size.** Relative times keep advancing between events. A terminal resize lays the table out again, the status, stale and overflow lines are cut to the width so none wraps, and a table taller than the terminal is cut with a `+N more` line. `-o wide` and every filter apply.
- **Ctrl-C.** Shows the cursor, leaves the alternate screen the table was drawn on, and exits 0.
- **Scripts.** Without a terminal (stdin or stdout not a terminal), `--watch` needs `--json`, and writes one JSON object per change, one per line, with no escape sequences. Each object is a `SessionWatchEventSchema` in `src/shared/home-dispatch-sessions.ts`: `{"type":"snapshot","sessions":[...]}` first, then `{"type":"upsert","session":{...}}`, `{"type":"remove","sessionId":"..."}`, `{"type":"leave","sessionId":"..."}` (a row stopped matching the filters), `{"type":"reconnecting","attempt":1,"retryInMs":1000}` (rows written so far are stale until the next `snapshot`) and `{"type":"heartbeat"}` every 10 seconds (not a change; ignore it). Without `--json` and without a terminal, `--watch` is a usage error (exit 2). A reader that falls behind pauses the stream until stdout drains, and a reader that closes the pipe (`| head -n 1`) ends the watch quietly and drops the daemon subscription. The heartbeat is what lets an idle watch notice a closed pipe: the write to it fails.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The list was printed, including an empty one; or a watch was ended with Ctrl-C. |
| 1 | The daemon did not answer, refused the token, has headless mode off, or answered something this `mctl` cannot read. |
| 2 | An unknown flag or value, an unknown state or provider, `--here` outside a repository (with or without `--watch`), or `--watch` without a terminal and without `--json`. |

## mctl describe

```
mctl describe [<task>] [--part <name>[,<name>]] [--shaper <name>] [--json] [--no-color]
```

Show what Mission Control injected into a task's session at launch, as named parts. Each part is a header line (its label and a one-line summary) and then the part in full, exactly as the daemon stored it. The command composes and rewrites nothing, and it never splits the delivered context text.

| Part | What it shows |
| --- | --- |
| `standing` | Standing instructions, and how they were carried. |
| `skill` | The repository task skill. |
| `contract` | Mission Control's contract and manifest. |
| `context` | A task context summary: state, entries, bytes, routed skill names and counts. |
| `shapers` | Every task shaper that ran: label, stage, outcome, reason, entries, bytes, duration, truncated, and whether a credential value was removed. |
| `skills` | Every routed skill: name, state, when it applies, why (reason id), the shaper that routed it, repositories, whether it was verified, and why it was not announced. |
| `after-work` | The skills that chose the After work, and the After work prompt. |
| `text` | The delivered task context text. |

`--part` takes one or more names, comma separated or repeated (`--part shapers,text`). With no `--part`, every part is shown. An unknown name is a usage error that lists the parts. `--shaper <name>` narrows `shapers` and `skills` to one shaper, named by id, label or part of its label. A name that fits several shapers selects none of them and lists their labels and ids, so you can name one by id. The shaping parts (`shapers`, `skills`, `after-work`, `text`) are read from the task's stored shaping record, the one the dashboard's task context card reads (`GET /api/tasks/:id/shaping`), so they work with no live worker and match that card field for field.

The delivered text is stored as one section, so `text` is always the whole of it. When the request names a shaper with `--shaper`, `text` prints that shaper's record beside the whole section and a note: "Mission Control stores the delivered context as one section, so this text includes every shaper's entries."

The task is a call sign, a title or an id, exact in any letter case. Words in one title also name it when nothing matches exactly, and several words are read as one name (`mctl describe fix the parser`). With no task, `mctl describe` lists the candidates, never a guess: running tasks only, newest launch first, each with call sign, title, status, repository and launch time. When nothing is running it lists the most recently finished tasks, marked `finished`. A name that fits more than one task prints its matches the same way and exits 2: run it again with the call sign or id. Any task in any repository and of any origin (dashboard, MCP, `mctl run`, launcher) is readable; the caller needs no registered home session, and the task needs no live worker session.

When the worker's session is no longer live, turn one (which carries the task skill and the contract) cannot be read, and a part whose record is gone says so: state `degraded`, detail starting `not kept`, never `none`. Standing instructions come from the session's stored launch snapshot and the shaping parts from the task's shaping record, so they still show. The command refuses to run inside a Mission Control worker, by the daemon's worker rule: it sends `MISSION_SESSION_ID` when set and its working directory.

`--json` prints the daemon's answer unchanged on one line. For a task it is `{ task, liveSession, notice, parts, launch: { sessionId, bytes, sections }, shapers?, skills?, afterWork?, text? }`, shaped by `HomeDispatchTaskLaunchContextSchema`, where `launch.sections` holds the `standing`, `skill`, `contract` and `context` parts and the other four have their own key. With no task, or an ambiguous one, it is `{ reason, finished, notice, candidates }`. It reads `GET /dispatch/launch-context?task=&part=&shaper=&cwd=&session=`, the route behind the `get_launch_context` MCP tool.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The parts, or the candidate list for no task, were printed. |
| 1 | The daemon did not answer, refused the token or has headless mode off; no task has that name; the task has not launched; or the caller is inside a worker. |
| 2 | An unknown flag or part, or a name that fits several tasks. |

## mctl open

```
mctl open [<target>] [--print] [--json]
```

Open a session, task, resident profile or work stream in Mission Control.

`mctl open` is the hand-off for everything the CLI leaves to the dashboard, above all the attention inbox: no command answers, approves or withdraws an inbox item, so a row marked `needs you` in `mctl ls` points here. It resolves one item, builds the dashboard link to that item's own view, and shows it in the Mission Control desktop app when that is running, otherwise in the default browser.

### Targets

A target is a call sign, session name, task title or resident profile name (exact, any letter case) or a full id. A task's title keeps resolving to its session once a session works it. It resolves over sessions first, then tasks (the backlog included), then resident profiles, from `GET /dispatch/open-targets`, which the daemon builds from the registries that own them. A task that has a session is that session, and a resident's task is its profile, so nothing is listed twice.

A name that more than one item answers to, of the same kind or of different kinds, is ambiguous: every match is listed with its kind, state and id, and the command exits 2. Give the id of the one you mean.

With no target, a terminal gets the picker over every item, and anything else exits 2 naming `<target>`.

### Links

| Item | Opens |
| --- | --- |
| Session | the fleet with that session selected: `#/fleet?session=<id>` |
| Task | the task's editor over the fleet: `#/fleet?task=<id>` |
| Resident profile | the profile's page: `#/residents/<id>` |
| Work stream | the fleet filtered to that stream (when Work streams is enabled): `#/fleet?stream=<id\|default>` |

The link is on the daemon's own origin, such as `http://127.0.0.1:7317/#/fleet?session=<id>`, and follows `MISSION_PORT`. The dashboard acts on a session or task link once the item has arrived, then rewrites the address to plain `#/fleet`, so a reload does not reopen it. A link to an item the daemon does not hold opens nothing, and so does any of these links while the headless-mode preview is off. The desktop app follows only links of these shapes on its own origin. The hand-off to the app is acknowledged: the link carries a one-time word, the app's window posts it to the daemon it is connected to (`POST /api/open-ack`), and `mctl` reads it back (`GET /dispatch/open-acks/:nonce`) for up to three seconds. An app that serves a different daemon than the one `mctl` reads (`MISSION_PORT`) drops the link and never acknowledges it, so `mctl` falls back to the browser instead of reporting the app. Acknowledgements live in daemon memory for a minute.

### Flags

| Flag | Meaning |
| --- | --- |
| `--print` | Print the link and open nothing. stdout carries only the link. |
| `--json` | Print `{"target": {"kind", "id", "name"}, "link", "opened"}` and nothing else on stdout. `opened` is `desktop`, `browser` or `none`. The shape is `OpenResultSchema` in `src/shared/home-dispatch-open.ts`. |

### Where the link opens

1. If the desktop app is running (macOS only; found by its executable, whatever arguments it was launched with), the link goes to it.
2. Otherwise the default browser opens it (`open` on macOS, `xdg-open` on Linux). A launcher that is still running after a moment, as `xdg-open` can be while its browser stays open, counts as handed over.
3. If nothing can open a link, because the shell is remote (`SSH_CONNECTION`, `SSH_CLIENT` or `SSH_TTY` is set) or a Linux session has no `DISPLAY` or `WAYLAND_DISPLAY`, the link is printed on stdout and the command exits 0.

A confirmation (`Opened Granite in your browser.`) goes to stderr.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The link was opened, or printed because nothing could open it, or `--print`. |
| 1 | The daemon did not answer, refused the token, has headless mode off, answered something this `mctl` cannot read, or there is nothing to open. |
| 2 | An unknown flag, no target without a terminal, an unknown name (with a did-you-mean), or an ambiguous name. |
| 130 | The picker was cancelled. |

## Naming things

Every command names things the same way, through two resolvers in `src/cli/resolve/`.

### Named options

`resolve/named.ts` resolves a value the person typed against a catalog the daemon builds from the registry that owns the items (`GET /dispatch/catalog/:name`). It accepts a stable kebab-case slug or the exact display name, in any letter case, and nothing else. `Nightly Audit`, `NIGHTLY AUDIT` and `nightly-audit` are the same workflow. `nightly` is not.

| Option | Where the choices come from | Also accepted |
| --- | --- | --- |
| Kind | the task kind registry | |
| After work workflow | the published workflows | `none` (no workflow) and `default` (the kind's own default) |
| Provider | the harness registry | the display name, such as `Claude Code` |
| Model | the chosen provider's model catalog | the model's id or its display name; only that provider's models are offered |
| Effort | the chosen provider's effort levels | |
| Repository | the workspace repositories | a name, or a path in explicit path syntax (`/abs/dir`, `./dir`, `../dir`, `~/dir`, `.`) that is, or is inside, a repository; the daemon resolves it through symlinks. An exact name wins, so a repository called `.tools` is `.tools`, and `./.tools` is the path |
| Persona | the Personas | |
| Resident profile | the resident profiles | |

A built-in item keeps the slug it ships with. An item of yours takes the kebab-case form of its name. The daemon records every slug it hands out, by the item's id or path, and never reissues one: an item keeps its slug while it lives, and a slug a removed item held stays retired. Typing a retired slug is a miss that says so, even when a new item has the same display name, so a script written for the old item never reaches the new one. The catalog lists them in an optional `retired` array. A new item whose name is already taken, or that two new items share, gets a short tag of its own id or path (`nightly-audit-3k9x2a`). So adding or removing an item never moves a slug onto a different item. A display name two items share is ambiguous: it exits 2 and lists the slugs. Because the lists live in the daemon, an item added to its registry is listed and accepted with no change to `mctl`. A path you type is sent as typed, anchored at your working directory or home, with any `..` left in place: the daemon resolves symlinks first, so `link/..` means the link target's parent, as it does in your shell.

A miss exits 2. The message says what was not found, names the closest choice as "did you mean", and lists the valid choices, or names the `mctl get` command that lists them when there are many. A prefix of a valid slug is a miss, and the did-you-mean names the full slug:

```
mctl <command>: unknown workflow nightly. Did you mean nightly-audit? Valid workflows: none, default, ...
```

A model that belongs to another provider is refused with the provider it belongs to:

```
mctl <command>: model claude-opus-5-5 belongs to Claude Code (claude), not Codex. Run `mctl get models` to list each provider's models.
```

### Targets

`resolve/target.ts` finds the one session a command acts on. The target is a call sign or session name (exact, any letter case) or a full session or task id. A session id always resolves exactly. A task id resolves to the one of its sessions the command can act on, and lists them when several qualify. A name is matched against every session first, so a name that two sessions share is ambiguous even when only one could be acted on: every match is listed with its provider, state, task, repository and id, and the command exits 2. A name that identifies one session the command cannot act on is a refusal (exit 1) that says why.

With no target:

- On a terminal (stdin and stdout both terminals), a picker lists the eligible items. Type to filter, arrows to move, Enter to choose, Esc or Ctrl-C to cancel. Cancelling exits 130 and no action route is called.
- Anywhere else the command exits 2 and names the missing argument. It never waits for input.

Each command supplies its own eligibility. `mctl complete` and `mctl kill` use the resolver and the picker, so each offers only the sessions it may act on; see [mctl complete and mctl kill](#mctl-complete-and-mctl-kill). `mctl open` uses the picker, with its own list from `resolve/open-target.ts`, because it also opens tasks and resident profiles. The picker draws on stderr and opens only when stdin, stdout and stderr are all terminals; stdout carries data only. Rows that would read the same also show the session id. Lines are cut to the terminal width.

### Unknown commands and flags

An unknown command or flag exits 2 with the nearest real command or flag as a suggestion and the usage line. Only commands that `mctl --help` lists are suggested. A suggestion is words: it is never run.

```
mctl: unknown command lss. Did you mean mctl ls?
```

## mctl get

```
mctl get (kinds|workflows|models|personas|repos|profiles) [--json] [--no-color]
```

List the named values commands accept.

`mctl get` prints the catalogs that [named options](#named-options) resolve against, so what it lists is exactly what a command accepts. It reads `GET /dispatch/catalog/:name`. These six catalogs are the whole of `mctl get`.

| Catalog | Columns and markers |
| --- | --- |
| `kinds` | SLUG, NAME, DEFAULT (the kind a task takes when none is named), DESCRIPTION |
| `workflows` | SLUG, NAME, DEFAULT FOR (the kinds the workflow is the After work default for). `none` and `default` are also accepted wherever a workflow is |
| `models` | grouped by provider: the provider's name, slug and effort levels, then SLUG, NAME, DEFAULT for its models. A provider whose harness picks its own model says so |
| `personas` | SLUG, NAME, SOURCE (`built in` or `yours`) |
| `repos` | SLUG, NAME, DEFAULT (the repository that holds the working directory), PATH |
| `profiles` | SLUG, NAME, SOURCE |

`--json` prints the catalog and nothing else on stdout, one line. Each answer is shaped by its schema in `src/shared/home-dispatch-catalog.ts` (`CATALOG_SCHEMAS`); a later release only adds fields.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The catalog was printed, including an empty one. |
| 1 | The daemon did not answer, refused the token, has headless mode off, or answered something this `mctl` cannot read. |
| 2 | No catalog, an unknown catalog (with a did-you-mean), or an unknown flag. |

## mctl resident create

```
mctl resident create [name] [--description <text>] [--persona <name>] [--instructions-file <path|->] [--mode loop|on-call] [--agent <provider>] [--model <model>] [--effort <level>] [--repo <name|path>]... [--cadence <90s|5m|2h>] [--max-iterations <n>] [--max-spend <usd>] [--control-sessions] [--start] [--json] [--no-color]
```

Write a new [resident profile](residents.md#resident-profiles) without leaving the terminal. `mctl resident` lists its subcommands: `create`, [`start`](#mctl-resident-start) and [`ls`](#mctl-resident-ls). Editing or archiving a profile stays in the dashboard.

| Flag | What it sets |
| --- | --- |
| `[name]` | The profile name. It must be unique among live profiles. |
| `--description` | The one-line description. |
| `--persona` | The Library Persona whose guidance is the resident's role: a slug or the exact name. |
| `--instructions-file` | Profile instructions, read from a file, or from stdin with `-`. They are saved exactly as read, with no trimming. With a Persona they are added after its guidance. |
| `--mode` | `loop` (keeps working on a cadence) or `on-call` (wakes only when you talk to it). |
| `--agent`, `--model`, `--effort` | The provider, a model of that provider and a reasoning effort it offers. A model that belongs to another provider exits 2 before anything is written. With no `--agent`, a model is checked against the provider the daemon defaults to. |
| `--repo` | A workspace repository, by name or by a path in explicit path syntax. Repeat it to attach more; the first is the default repository. |
| `--cadence` | How often a loop wakes the resident: a number and a unit, `90s`, `5m` or `2h`. |
| `--max-iterations`, `--max-spend` | The rolling 24 hour iteration and dollar caps. `--max-spend` accepts `50` or `$50`. |
| `--control-sessions` | Allows the profile to control other sessions. See below. With `--start`, it also grants it at launch. |
| `--start` | Starts the resident right after the profile is created. See below. |

A profile needs a role: a Persona, instructions, or both.

### What it asks, and what it takes from the daemon

`mctl` sends only the fields you set. Every other field takes the daemon's default for a new profile, so the CLI keeps no copy of any default. The create is the dashboard's own, called in process, so the same checks apply: the name is unique among live profiles, a role is required, the harness can run a resident, and each cap is in range. A refusal prints the dashboard's reason. The sections the CLI leaves to the dashboard (board presence, active hours, MCP servers, compaction and voice) keep their defaults.

On a terminal (stdin, stdout and stderr all terminals; prompts draw on stderr, so redirecting it turns prompting off and a missing name or role exits 2) it prompts only for what has no default:

- The **name**, when no `[name]` is given.
- A **role**, when neither `--persona` nor `--instructions-file` is given. A picker offers *Choose a Persona*, which opens a Persona picker, and *Write instructions*, which opens the editor named by `VISUAL`, else `EDITOR` (split into words with quotes honored and run directly with no shell, so `code --wait` and `"/Applications/Visual Studio Code.app/bin/code" --wait` both work; the editor's own output goes to stderr, so `--json` stays clean). With no editor set, only the Persona choice is offered.

Esc or Ctrl-C at a prompt exits 130 with nothing written. Without a terminal it never prompts: a missing name or role exits 2 and names the flag that supplies it, and `--instructions-file -` with stdin a terminal exits 2 instead of waiting.

### Privileged fields

A profile may hold fields that give a resident more reach or more spend than the default. The summary calls out each one in plain words, in the needs-you accent color on a terminal:

- `--control-sessions`: *This profile allows control of other sessions.* This saves the permission only. It grants nothing to a running resident: a launch grants it, and only a launch that asks for it with `mctl resident start --control-sessions`. (With `--start` the sentence is shortened to the first line, and the launch is reported in the started summary.)
- A `--max-spend` or `--max-iterations` above the default: *Its spend cap is raised above the default: $50.00 per rolling 24 hours, where the default is $20.00.* Both values are shown. The default is read from the daemon.

### Output

The summary lists the profile's name, mode, role source, provider, model, repository, loop and caps. It then hints at the next step (omitted with `--start`, which takes it). A hint names only a command that `mctl --help` lists when it prints, so `mctl resident start <name>` and `mctl open <name>` (to edit board presence, active hours, MCP servers, compaction and voice in the dashboard) appear once those commands exist. `--json` prints the created profile and nothing else, shaped by `ResidentProfileSchema` in `src/shared/residents.ts`; a later release only adds fields.

The command reads `GET /dispatch/residents/profile-defaults` and writes through `POST /dispatch/residents/profiles`, both behind the headless-mode preview flag and the CLI token. Their shapes are in `src/shared/home-dispatch-resident-profiles.ts`.

### Create and start in one step

`--start` creates the profile and then starts it, like `mctl resident start` with no other flag, and reports both steps: the created summary, then the started summary. With `--start` the created summary leaves the launch to the started summary: it drops the *saves the permission only and grants nothing* sentence (with `--control-sessions` it says only *This profile allows control of other sessions.*) and the `Next:` hints, because the next step is already taken. The profile's default repository is used. Passing `--control-sessions` with `--start` sets the profile permission and grants it at launch. With `--json`, stdout carries one object, `{ "created": <profile>, "started": <launch answer> }`.

If the resident is still starting when the wait ends, the command exits 3 and says the profile was kept and the first run is still starting; it does not suggest starting again, because that would launch a second one. Check it with `mctl resident ls`. If the daemon stops answering mid-wait, the launch may have begun, so the command exits 3 with "its launch could not be confirmed" and the same advice, never a "did not start".

If the start fails, the profile still exists. The command exits 1 and says so: *the profile Night Owl was created and kept, but it did not start: <reason>*, with a hint to start it later. With `--json` the object is `{ "created": <profile>, "started": null, "error": "<reason>" }`.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The profile was created (and started, with `--start`). |
| 1 | The daemon did not answer, refused the token or has headless mode off; the daemon refused the profile, such as a name that is already taken; or the editor saved no instructions; or, with `--start`, the profile was created but did not start. |
| 2 | An unknown flag or name, a value that is not a number or duration, a value the daemon rejects as out of range, a model from another provider, or a name or role missing without a terminal. |
| 3 | With `--start`, the profile was created and its first run is still starting after two minutes, or the daemon stopped answering and the launch could not be confirmed. Check it with `mctl resident ls`. |
| 130 | A prompt or picker was cancelled. |

## mctl run

```
mctl run [<prompt> | -f <file> | -] [--shelve] [--depends-on <task>]... [--priority <priority>] [--label <label>]... [--kind <kind>] [--after-work <workflow|none>] [--agent <provider>] [--model <model>] [--effort <effort>] [--repo <name|path>]... [--here] [--stream <name|id|default>] [--persona <name>] [--name <call sign>] [--session <id>] [--dry-run] [--watch] [--json] [--no-color] [--timeout <seconds>]
```

Create and start a task.

`mctl run "fix the flaky login test"` creates the task and starts it at once, with no confirmation, the way the Dispatch form's Start does. Quote the prompt so it is one argument. The full Dispatch form is here too, so a long brief, the backlog, dependencies, more than one repository, a Persona and a call sign can all be set from a script.

### Where the prompt comes from

| Source | Meaning |
| --- | --- |
| `<prompt>` | The prompt as one argument. It is trimmed. |
| `-f <file>` | The prompt is the file's contents. A relative path is read from the working directory. |
| `-` | The prompt is piped stdin. |
| none, on a terminal | The editor named by `VISUAL`, else `EDITOR`, opens on a template. Lines that start with `#` are removed, as in a git commit message, and so are the blank lines around the rest. An empty result aborts with exit 1 and nothing is created. |

A file or stdin is sent as it is, so the description equals the input. Giving more than one source is a usage error (exit 2). With no prompt and no terminal, `mctl run` exits 2 and names `-f <file>` and `-`; it never waits for input. `-` on a terminal is also exit 2, because there is no pipe to read. The editor opens after every name has been checked, so a mistyped flag never costs a description you wrote.

When the daemon refuses a description written in the editor, nothing is lost: `mctl run` saves the description it submitted (comment lines already removed) to a private temporary file and prints `mctl run: your description is kept at <path>. Retry with -f <path>` on stderr. The file is written only after a refusal, never for a task that was accepted or a description that was empty, and it stays on disk until you remove it.

### What is sent, and who decides the rest

`mctl run` sends only what you set: the prompt, the repository and any flag you gave. The daemon (`POST /dispatch/run`) resolves everything else the way the dashboard does, so a default has one owner: the kind is `ship`, the After work is the kind's default, and the provider, model and effort are the configured defaults for that kind. The repository is the workspace repository that contains the working directory.

| Flag | Meaning |
| --- | --- |
| `--kind <kind>` | The task kind, by slug or display name. See `mctl get kinds`. |
| `--after-work <workflow>` | What runs after the work: a workflow's slug or name, `none` for no After work, or `default` for the kind's own. See `mctl get workflows`. |
| `--agent <provider>` | The provider that runs the task, such as `claude` or `codex`. See `mctl get models`. |
| `--model <model>` | A model of that provider. With no `--agent`, any provider's model is accepted by name and the daemon checks it against the provider the kind will run on. |
| `--effort <effort>` | A reasoning effort the provider offers. |
| `--repo <name\|path>` | The repository: its short name, or a path inside it. Repeatable: the first is primary and the rest are attached, so each repository that changes gets its own pull request, as in the dashboard. |
| `--here` | Make the repository holding the working directory primary. Every `--repo` is then attached. |
| `--stream <name\|id\|default>` | Assign the task to an open work stream or `default` (requires Work streams to be enabled). Refuses archived or unknown streams without creating anything. |
| `--shelve` | Save the task to the backlog instead of starting it. The summary says it was saved and the command does not wait. |
| `--session <id>` | The Claude Code home session that is asking. The task is attributed to it, so its banner, notices and finished cards return to that session. An unregistered session, or a worker, is refused and nothing is created. A registered session is not checked for liveness. Without it the task's origin stays `mctl`. |
| `--depends-on <task>` | A task this one waits on, by call sign, title, session name or id. Repeatable. Backlog tasks resolve too. See Dependencies below. |
| `--priority <priority>` | The task's priority: `low`, `med`, `high` or `blocker`, or the names Low, Medium, High and Blocker. |
| `--label <label>` | A label. Repeatable. Labels are trimmed, de-duplicated without regard to case and capped, as in the dashboard. |
| `--persona <name>` | The Library Persona whose guidance the task launches with, by slug or name. See `mctl get personas`. A kind that cannot carry a Persona is refused with the dashboard's reason. |
| `--name <call sign>` | The task's call sign. A call sign another unfinished task already holds (compared without regard to case or spacing) is refused, using the dashboard's "can be heard as" wording. A name reserved for voice commands or practice is refused with the dashboard's reason when the task is created. The voice roster of residents is not checked. |
| `--dry-run` | Resolve and validate, print the summary marked as a preview and create nothing. |
| `--watch` | After the task starts, keep a timeline on screen until it ends. See [Watching the task](#watching-the-task). Ignored with `--dry-run`. |
| `--json` | Print one JSON object instead of the summary. With `--watch`, one JSON line per event and a final outcome object. |
| `--no-color` | Plain output on a terminal. |
| `--timeout <seconds>` | How long to wait for the session to start (`90`, `90s` or `2m`). The default is 90 seconds and the longest is one hour. |

Outside a workspace repository and without `--repo`, a terminal gets the repository picker (Esc or Ctrl-C cancels it with exit 130) and a script exits 2 naming `--repo`.

### Checked before anything is created

Names resolve through the shared resolver, so an unknown kind, workflow, provider, model or effort exits 2 with a did-you-mean and the valid choices. The daemon then applies the dashboard's rules and reasons, and nothing is created if any refuses:

- A model must belong to the provider that will run the task.
- An After work must be one the kind offers. A kind with no diff to review offers none.
- The `pipeline` kind is refused with the dashboard's unavailability reason.
- A repository the daemon does not trust is refused with the trust reason when the dispatch would arm a workflow that needs repository trust. The default After work does, and `--after-work none` does not. The message ends with how to fix it: `mctl trust grant <repository>`, with the path quoted when it holds spaces.
- A model must be one the dashboard offers for the provider, discovered Pi and Codex models included. `mctl get models` lists the same choices.

The `mctl run` summary and `--json` plan use the display name from `mctl get models`. `mctl ls` uses the same names from the daemon's catalog cache, with shipped names before discovery.

A refusal the operator can fix by changing a flag is exit 2. A refusal that is the daemon's policy, such as trust, is exit 1. Both say `Nothing was created`. When the CLI follows the daemon's reason with its own sentence, it keeps a final period, exclamation point or question mark and adds a period only when the reason has none of those marks at the end.

### Dependencies

`--depends-on` resolves each task through the same resolver every task-taking command uses: a call sign, title or session name in any letter case, or a full id. A task that has a call sign can still be named by its title. A name or title two tasks share lists them and exits 2; an unknown one exits 2 with a did-you-mean. The summary and the did-you-mean name a task by its call sign when it has one. A task whose dependencies are not all met is created waiting. The summary names what it waits on, `mctl run` does not wait for a launch and it exits 0. A dependency that is already met does not hold the task, and it starts as usual.

### Waiting for the launch

After creating a task that starts now, `mctl run` waits until the session is confirmed running or the dispatch refuses. On a terminal, a spinner on stderr names the launch step the daemon reports (preparing the worktree, starting the agent, waiting for the session, handing over the task). Without a terminal there is no spinner and no prompt. Each status read is bounded by the time left in the wait window, and an answer that arrives after the wait is over is not used. Ctrl-C during the wait detaches, cancelling a read in flight: it says the task keeps starting and exits 130.

### Watching the task

`mctl run "fix the flaky login test" --watch` starts the task as above, prints the summary, and then keeps a compact timeline until the task ends, the way a deploy command does. Each line is a label and what happened:

```
state         running
report        Reproduced the failure: The login spec waits on a stale cookie.
after work    No Mistakes Review: running (review, round 1/15)
pull request  #42 https://github.com/acme/app/pull/42
needs you     Which database should the test use?. Run `mctl open Granite` to answer it, or answer it in the attention inbox in Mission Control
done          Granite finished
```

- **Source.** The timeline comes from the daemon's event stream (`GET /dispatch/runs/:taskId/events`, behind the headless-mode flag and the CLI token). It is a projection of what the daemon already holds for the task: its state, the status reports the agent posted, the After work run, the pull request and open questions. Only the task this `mctl run` started is watched, and the agent's conversation is not streamed.
- **Reconnecting.** If the stream drops or goes silent, `mctl` says `reconnecting (attempt 1, retry in 1s)` on stderr, retries with the same backoff `mctl ls --watch` uses (doubling from one second to thirty), and says `event stream resumed`. The daemon sends the whole timeline on every connection and every event has a stable key, so a resumed watch prints no line twice. After about a dozen failed attempts it stops with exit 1 and says the task keeps running.
- **Needs you.** An attention-inbox item for the task, or an After work run waiting on the operator, prints one accented line with the `mctl open <name>` hint, and the watch continues. Until `mctl open` is a listed command the line adds `, or answer it in the attention inbox in Mission Control`, so the operator always has a working path; once it is listed the line ends after the hint. `mctl run` never answers, approves or withdraws an item.
- **Ending.** The ending is the last line. A task counts as done only when the After work it armed has finished too; another workflow bound to the same session, or any workflow for a task started with `--after-work none`, does not hold the watch open or decide its exit. An After work run that failed or was cancelled ends the watch with exit 1 even while the task itself is still running, since a failed delivery workflow can leave it running for good. A refusal before any task exists (a usage error, a refused dispatch) prints no JSON line because there is no task to name. A task that finishes before the launch wait notices (`finished`) is still watched, and its ending comes from the stream. A failed After work, a failed task, a cancelled task and an agent session that ended before the task finished (`killed`) each exit 1 with the reason on stderr, also under `--json`, where stdout still carries only JSON lines.
- **Ctrl-C** detaches: it says the task keeps running and exits 130. It sends nothing that changes the task.
- **Timeout.** `--timeout` still bounds the launch wait, including each status poll: an answer that arrives after the deadline is not accepted. A task not yet running by then exits 3, as without `--watch`.
- **Terminal safety.** Text relayed from the agent or a workflow is shown as one printable line: line breaks and control characters become spaces, with or without colour.

With `--json`, stdout carries only JSON lines, valid against `RunWatchLineSchema` in `src/shared/home-dispatch-run-watch.ts`. The launch summary object is not printed; the first line is the first event. A later release only adds fields.

| `line` | Fields |
| --- | --- |
| `event` | `event`: one of `state`, `report`, `workflow`, `pr`, `attention`, `end` (each with a stable `key` and `at`), or a `connection` note (`reconnecting`, `resumed`) that `mctl` adds itself. |
| `outcome` | Always last. `outcome` is `done`, `failed`, `killed` or `cancelled` (the task's ending), or one of `detached` (Ctrl-C), `refused` (the launch was refused), `starting` (the launch was not confirmed in time, exit 3) and `stream_lost` (the event stream could not be read; the task keeps running, exit 1). Also `taskId`, `name`, `reason` (when there is one) and `pr` (when there was one). |

### Output

On success it prints a short summary on stdout: the task's title and call sign, then the kind, repository (with the branch once the worktree exists), After work, provider, model and effort. A setting nobody chose is marked `(default)`. Next-step hints follow and name only commands `mctl --help` lists.

A saved task reads `Saved "<title>" to the backlog`, and a waiting one reads `Created "<title>", waiting on <names>`. Attached repositories, a Persona, a priority, labels and a call sign each add a line when they were set.

`--dry-run` prints the same summary under a `Preview:` line and exits 0 without creating anything. The heading shows the initial title that the daemon would derive from the prompt.

`--json` prints one object on one line and nothing else on stdout, once the daemon has answered the request: for a preview, a created task, a saved or waiting task, a launch that was refused or is still starting, or a refusal before anything was created (`refused` with `reason`, and `fix` for a trust refusal, and no `plan`). A failure before the daemon answered (an unreachable daemon, a refused token, a usage error, an unknown name) prints no JSON: stdout is empty, the reason is on stderr, and the exit code says which kind of failure it was. A script reads the exit code first and the object only on a result exit. The shape is `RunResultSchema` in `src/shared/home-dispatch-run.ts`; a later release only adds fields:

| Field | Meaning |
| --- | --- |
| `outcome` | `running`, `finished` (it launched and has already ended), `starting`, `refused`, `preview`, `saved` (shelved) or `waiting` (created, waiting on other tasks). A request refused before the daemon resolved anything is `refused` with `reason` (and `fix` for a trust refusal) and no `plan`. |
| `name` | The call sign, else the task's title. Absent for a preview. |
| `task` | `{ id, title, callSign?, branch? }`. Absent for a preview. |
| `plan` | Absent only for a refusal before resolution. The resolved `kind`, `afterWork`, `provider`, `model` and `effort` each have `value`, `label` and `default` (true when nobody chose the setting). The primary repository is `plan.repo`, serialized as `{ path, name }`. The plan also carries `attached`, `priority`, `labels`, `persona`, `callSign` and `dependsOn` when they were set. |
| `waitingOn` | `[{ id, name }]`, the tasks a `saved` or `waiting` task waits on. |
| `reason` | The daemon's reason, as it gave it, when the outcome is `refused`. With outcome `starting` and exit 1, why the status reads kept failing: the task was accepted, so its `task` is here for the script to check. |
| `step` | The launch step in progress when the outcome is `starting`. |

### Exit codes

| Code | When |
| --- | --- |
| 0 | The session is confirmed running (or the task already finished), `--dry-run` validated the request, or the task was saved (`--shelve`) or created waiting (`--depends-on`). With `--watch`, the task finished and so did its After work. |
| 1 | The daemon did not answer, refused the token, or has headless mode off. An editor session ended with an empty description or an error. The dispatch was refused, before or after the task was created: the daemon's reason is printed as given, and after creation so is the task's state. With `--watch`, the task failed, was cancelled or killed, its After work failed, or the event stream could not be reopened. |
| 2 | A usage error: no prompt or more than one source, an unknown flag, an unknown name, or a request the dashboard's rules refuse. Outside a repository, a script without `--repo`. |
| 3 | The task was accepted but not confirmed running within the wait window. It keeps starting. Check it with `mctl ls`; `--timeout` changes the window. |
| 130 | The repository picker was cancelled, or Ctrl-C detached from the wait or from the watch. |

## mctl complete and mctl kill

```
mctl complete [<session>] [-y|--yes] [--outcome <text>] [--unblock-dependents] [--close-without-report] [--retro] [--json] [--no-color]
mctl kill [<session>] [-y|--yes] [--json] [--no-color]
```

End a session from the terminal exactly as the dashboard does. `mctl complete` is the dashboard's **Complete & close**: it marks the session's task done, then closes the session. `mctl kill` is its **Kill**: it terminates the agent, and a task-backed session's task settles as failed. Residents are ended with these two commands; there is no separate resident stop.

### Targets

Each command resolves its target through the [shared target resolver](#naming-things): a call sign, a session name (exact, any letter case) or a full id. With no target, a terminal gets a picker that lists **only the sessions the command may act on**, and anything else exits 2.

When no session matches, both commands check the daemon's ended task rows by call sign, task title or full task id. A matching session takes precedence, even while it lingers after exit. If several ended tasks match a name, the command orders them by completion time and reports the latest. For any task without a completion timestamp, it uses the last update time for ordering. For example, `mctl complete Kestrel -y` can report `Kestrel has already ended. Its task is done.` The command exits 1 without calling an action route. An unknown target exits 2 and suggests an eligible session name when there is a close match.

Eligibility is the dashboard's, decided in the daemon by one rule (`src/shared/session-end-actions.ts`) that the action bar and the dialogs read too. `mctl complete` is offered for a task-backed session, a resident, and a managed session (which ends through its episode). `mctl kill` is offered for every live session except a managed one. An ended session is offered neither. A target that is not eligible exits 1 with the reason the dashboard gives:

```
mctl complete: scratch has no Mission Control task, so there is nothing to mark done. Use `mctl kill` to close it
mctl kill: Moss is a managed session, which Kill does not end. Use `mctl complete` to end it
```

### The confirmation

On a terminal the command prints what the matching dashboard dialog tells the operator, on stderr, then asks `[y/N]`. The default is no: Enter, any other answer and end of input change nothing. The sentences are the dialogs' own (`src/shared/session-end-copy.ts`), so the two cannot drift.

`mctl kill` states what the Kill dialog states: that the agent process ends and whether its terminal home closes; what happens to the worktrees (returned automatically when clean, published and unused, otherwise kept under the retention window); and, for a task-backed session, that the task will settle as failed, which blocks every task waiting on it. It lists each blocked task by title and suggests `mctl complete <name>` when completing is offered.

`mctl complete` states what the Complete dialog states: that the task is marked done and the session closed, what happens to the worktrees, what completing does to the task's pull request (it leaves it as it is and never merges or closes it), and each task waiting on this one, which stays blocked until a pull request from this work is merged. For a resident it also describes the retro, which completing skips.

`-y` or `--yes` skips the prompt anywhere. Without `--yes`, the command exits 2 before sending an end request if either stdin or stdout lacks a terminal, including when stdout is redirected to a log file. The refusal names the session once and ends with `Pass --yes to go ahead`.

### The Complete dialog's choices

Every choice the Complete dialog offers is a flag, and with no flag the dialog's default applies.

| Dialog choice | Flag | Default |
| --- | --- | --- |
| Outcome (optional) | `--outcome <text>` | `completed` |
| Unblock the tasks waiting on this | `--unblock-dependents` | off, as the dialog never pre-ticks it |
| Close without report (a scout whose report cannot be archived) | `--close-without-report` | off |
| Run a retro first | `--retro` | off |

A managed session ends through its episode, which records no outcome and unblocks nothing, so `--outcome`, `--unblock-dependents` and `--close-without-report` are refused for it. The prompt states how it will end (`Completed` or `Ended without shipping`) and is worded as the dialog's button is; if delivery changes while the prompt waits, the command shows the new end and asks again.

`--retro` does what the dialog's button does: it asks the session to run its retro and leaves the task open and the session alive, so it takes none of the other choices. Its prompt shows the retro's effects and asks to run it, not to complete. Run `mctl complete` again once the retro is through.

A scout whose report cannot be verified is refused first, as in the dialog, with the problems found. On a terminal the command then asks a second question, `Close <name> without a report? [y/N]`, which `--yes` does not answer. Without a terminal it exits 1 and names `--close-without-report`.

### Output

The result is one line on stdout naming the outcome, such as `Completed Phase 1: foundations and closed Nova.` or `Killed Nova. Phase 1: foundations will settle as failed.` With `--json` stdout carries the result object alone (`SessionEndResultSchema` in `src/shared/home-dispatch-end.ts`: `ok`, `action`, `sessionId`, `name`, `outcome` of `killed`, `completed`, `ended` or `retro`, `task`, `message`). The warning, the prompts and every error go to stderr.

### Daemon routes

Both commands sit behind the `headless-mode` preview flag. They read `GET /dispatch/sessions?all=1` for session eligibility and `GET /dispatch/sessions?all=1&tasks=1` on a target miss for ended task settlements. To confirm a live target, they read `GET /dispatch/sessions/:id/end-plan?action=kill|complete` for the facts the dialog states, then call `POST /dispatch/sessions/:id/end`. The daemon runs the dashboard's own routes in the dialog's order (`/api/tasks/:id/complete` then `/api/sessions/:id/kill`, `/api/managed-episodes/:id/end`, `/api/sessions/:id/retro`), so the CLI keeps no copy of a default or a rule.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The action was accepted. |
| 1 | The target already ended, including a match for a sessionless task with status `done`, `failed` or `cancelled`. Also used when the daemon is unreachable or refuses a request, the target is ineligible, the prompt was declined, or a scout needs `--close-without-report`. |
| 2 | An unknown flag, an unknown or ambiguous target, no target without a terminal, or no `--yes` without a terminal. |
| 130 | The picker or a prompt was cancelled. |


## mctl resident start

```
mctl resident start [<profile>] [--repo <name|path> | --no-repo] [--instructions-file <path|->] [--control-sessions] [--json] [--no-color]
```

Launch a [resident](residents.md) from its profile, the way **Launch resident** does in the dashboard. The launch pins the profile's current revision, so editing the profile afterwards changes the next launch and not this run. The command waits until the resident is running or refused.

| Flag | What it does |
| --- | --- |
| `<profile>` | The profile, by name (exact, any letter case), by its name's slug such as `agent-shepherd`, or by full id. A miss exits 2 with a did-you-mean and the valid names. An archived profile is not on the roster, so its name does not resolve. With no name on a terminal a picker opens; without one it exits 2. |
| `--repo` | Run in this workspace repository, by name or a path in explicit path syntax, in place of the profile's default repository. |
| `--no-repo` | Run in a private working directory, with no repository. It cannot be combined with `--repo`. |
| `--instructions-file` | Instructions for this run only, from a file or from stdin with `-`. They are not saved on the profile. |
| `--control-sessions` | Give this launch session control. See below. |

With neither `--repo` nor `--no-repo` the daemon uses the profile's own default repository and attachments. The CLI keeps no copy of that default.

### Session control takes two keys

A running resident controls other sessions only when both keys are present: the profile allows it (**Control other sessions**, under **Authority**), and this launch passes `--control-sessions`. It is the command-line equivalent of the desktop **Launch** click, and the daemon records that the CLI granted it, distinct from a desktop click. The flag is never implied by a default, a config value or an environment variable.

- **Without the flag**, the resident starts without session control even when its profile allows it. The summary says so and names the flag.
- **With the flag on a profile that does not allow it**, the launch is refused before anything starts, exit 1, with the reason and how to allow it on the profile. No launch request is sent.
- **With both**, the summary says *Session control is granted* in plain words, in the needs-you accent color on a terminal, and `--json` reports `controlSessions: true` and `controlSurface: "cli"`. `controlSessions` turns true only once the daemon has applied the grant; until then `controlPending` is true and the summary says the grant is not active yet.
- **A resident that would start on its fallback model** cannot be granted control, so `--control-sessions` is refused before it launches, with the reason.

### Output

While it waits on a terminal, a spinner draws on stderr. Without a terminal on stdin, stdout and stderr, or with `--json`, nothing animates and no escape sequence is written. The summary names the resident by its profile name and call sign, and lists the profile revision it pinned, its mode, its repository and whether it has session control. It points at `mctl complete` or `mctl kill` to end the resident once those commands exist; there is no `resident stop`. `--json` prints the launch answer and nothing else, shaped by `CliResidentLaunchAnswerSchema` in `src/shared/home-dispatch-resident-profiles.ts`; a later release only adds fields.

The command reads `GET /dispatch/residents/profiles` and launches through `POST /dispatch/residents/profiles/:id/launch`, the dashboard's own launch called in process with the same validation and eligibility. A launch that is still starting is replayed with the same request id until it settles or two minutes pass (then exit 3). The wait is bounded by that deadline: no request is sent after it, and the last sleep is cut to the time left.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The resident is running. |
| 1 | The daemon did not answer, refused the token or has headless mode off; the daemon refused the launch (a harness that cannot run, or a failed start); or `--control-sessions` was passed for a profile that does not allow it. |
| 2 | An unknown flag, an unknown profile or repository, `--repo` with `--no-repo`, an unreadable instructions file, or no profile name without a terminal. |
| 3 | The resident was accepted but not running after two minutes, as for `mctl run`, or the daemon stopped answering and the launch could not be confirmed. It may keep starting. Check it with `mctl resident ls`. |
| 130 | The picker was cancelled. |

## mctl resident ls

```
mctl resident ls [--json] [--no-color]
```

List resident profiles, built-in and custom, with what each is doing now. Columns: `NAME`, `MODE` (`loop` or `on call`), `PROVIDER`, `MODEL`, `REPOSITORY`, `KIND` (`built-in` or `custom`), `STATUS` and `NEXT WAKE`. Status is `running`, `standing by` (idle until its next wake), `paused` or `not running`, drawn in state colors on a terminal. A looping resident that is standing by shows when it next wakes, such as `in 5m`. Flexible columns are truncated with an ellipsis to fit the terminal and a row never wraps. Custom profiles come first, then built-ins, each by name.

`--json` prints `{ "profiles": [...] }` shaped by `ResidentRosterAnswerSchema`: for each profile its id, name, `builtIn`, pinned `revision`, `mode`, `agent`, `model`, `repository` path, `allowsSessionControl`, `status`, `nextWakeAt`, and the live `runId` and `taskId`. An archived profile is not listed. With no profiles it prints one line and exits 0. Exit 1 means the daemon did not answer, refused the token or has headless mode off, and 2 an unknown flag or argument.

## mctl plugin

```text
mctl plugin check <folder> [--json]
mctl plugin add <folder | link> [--json]
```

- **`check`** reads a [plugin](plugins.md) folder with the daemon's own checks and prints its name, what it adds and any notes, or every reason it cannot be added. It runs nothing, changes nothing and needs no running Mission Control or preview flag. With `--json` it prints `{ ok, problems, notes, manifest, fingerprint, files, bytes }`, where `files` is a count. A folder that cannot be read gives only `ok`, `problems` and `notes`.
- **`add`** asks the daemon to copy a folder, or to download an `https` [Git link](plugins.md#git-links), through `POST /mcp/plugins`. Put a link in quotes, because its ending can hold `#`. The plugin then waits in **Settings > Plugins**. With `--json` it prints `{ ok, waiting, plugin }`, where `waiting` is false when those exact files are already approved, or `{ ok: false, problems }`.

`add` needs the opt-in `plugins` preview, and not `headless-mode`. No command approves a plugin, turns one on or removes one: that takes the dashboard, and approving takes a click in the desktop app. A plugin that cannot be added exits 1. An unknown action, a missing folder, or a link given to `check` exits 2.

## mctl completion

```
mctl completion (zsh|bash|fish)
```

Print the tab-completion script of a shell. Nothing is written for you: the script goes to stdout and you choose where it lives, so no shell startup file is touched. Install it once per shell. A redirect does not create the folder it writes into, so make the folder first if it is new (`mkdir -p ~/.zsh/completions`, `mkdir -p ~/.config/fish/completions`, or `mkdir -p ~/.local/share/bash-completion/completions` for the `bash-completion` option below):

```
zsh:   mctl completion zsh > ~/.zsh/completions/_mctl
bash:  mctl completion bash > ~/.mctl-completion.bash
fish:  mctl completion fish > ~/.config/fish/completions/mctl.fish
```

Then start a new shell. Bash does not read a file on its own: add `source ~/.mctl-completion.bash` to `~/.bashrc` (or `~/.bash_profile` for a login shell, as on macOS). If you already load the `bash-completion` package, save the script to its directory instead and nothing needs sourcing:

```
bash (bash-completion):  mctl completion bash > ~/.local/share/bash-completion/completions/mctl
```

zsh also needs the directory on its `fpath` and the completion system started. `compinit` reads `fpath` once, when it runs, so the `fpath` line must come before any `compinit` in `~/.zshrc`. That includes the one a framework such as Oh My Zsh runs when it loads: put the line above it. Add the last two lines only if nothing in your setup runs `compinit`:

```
fpath=(~/.zsh/completions $fpath)
autoload -Uz compinit
compinit
```

To load a script for one shell session only, run `eval "$(mctl completion bash)"`, or `eval "$(mctl completion zsh)"` after `compinit`. (`source <(...)` fails on the bash 3.2 that macOS ships.) `mctl completion --help` prints the same steps.

### What completes

- **Commands, subcommands and flags** come from the command registry that `mctl --help` reads. Only commands help lists are offered, so a command that is still a stub never appears, and a command that is implemented later completes with no change to completion. A command declares its flags once, in the same list its parser reads. Flags already given are not offered again, unless they may repeat.
- **Enumerated values**: kinds, session states, providers, priorities, the resident `--mode`, the `ls -o` format, the `mctl get` catalogs and the shells themselves.
- **Live values**, read from the daemon routes the commands already use (`GET /dispatch/catalog/:name` and `GET /dispatch/sessions`): session and task names for targets and `--depends-on`, workflow slugs for `--after-work` (with `none` and `default`), models and effort levels for the provider chosen with `--agent` (every provider's when none is chosen), Personas, resident profiles, repositories and kinds. A value that may also be a path, such as `--repo`, offers files too.

A value with a space in it, such as a session name, is quoted by the shell.

### When the daemon is not there

Live lookups share one short deadline, one second by default (`MCTL_COMPLETION_TIMEOUT_MS` changes it, from 20 to 10000). When the daemon is down, refuses the token, has headless mode off, answers something unreadable or is too slow, completion offers the built-in words (the enumerations above) and nothing else, finishes within the deadline, exits 0 and writes nothing to stderr, so a Tab never prints an error into the prompt. Printing a script and completing need neither the daemon nor headless mode, so `mctl completion` is not behind the headless-mode gate.

### How the scripts work

Each script is a few lines: it passes the words typed so far to `mctl completion candidates -- <words>` and shows what comes back, so a new command or a new workflow needs no new script. `candidates` is the scripts' entry point, not a command to type. It prints one candidate per line as `value<TAB>description`, with a first line `@files` when the position also takes a file path.

### Exit codes

`0` the script was printed. `2` a missing or unknown shell (with a did-you-mean and the valid choices) or an unknown flag.

## The shared presentation layer

Commands draw through `src/cli/present/`, so none keeps its own copy: `table.ts` (width-fitting tables), `style.ts` (colors, the needs-you accent and the plain-output rule), `spinner.ts` (the stderr spinner), `time.ts` (relative times), `output.ts` (JSON emission and usage errors), `choices.ts` (exact-name matching with a did-you-mean), `suggest.ts` (the one nearest-word rule) and `picker.ts` (the terminal picker) and `prompt.ts` (the `[y/N]` question). `src/cli/args.ts` reads flags, and `src/cli/daemon-read.ts` makes the daemon read and words each failure. A new command adds to these files and does not add a second implementation.
