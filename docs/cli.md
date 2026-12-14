# mctl, the command line

`mctl` reads and drives a running Mission Control daemon from a terminal. Build it with `npm run build`, then run `node dist/cli/mctl.mjs <command>` (the `bin.mctl` entry in `package.json`). Setup, diagnostics and the Claude Code mod live in [Claude-session control](headless-mode.md); this page is the reference for the data commands.

`mctl --help` lists the commands that are implemented, and `mctl <command> --help` prints the command's usage line and summary, which match the sections below.

## Rules every command follows

- **Gate.** Every command that calls the daemon sits behind the `headless-mode` preview flag. With the flag off, or the daemon not running, or the token refused, the command prints the same actionable message `mctl status` prints (prefixed with its own name) and exits 1.
- **Streams.** Data goes to stdout. Errors, prompts, spinners and progress go to stderr. With `--json`, stdout carries only JSON, on one line.
- **Exit codes.** `0` success. `1` a runtime failure or refusal: the daemon is down, the token is refused, the preview is off. `2` a usage error: an unknown command or flag, a missing value, an unknown name, an ambiguous target. `130` a picker or prompt was cancelled.
- **Terminals.** Output is plain text, with no escape sequences, when stdout is not a terminal, when `NO_COLOR` is set to a non-empty value, when `TERM` is `dumb`, or when `--no-color` is given. On a terminal, state colors and the needs-you accent are drawn. Tables fit the terminal width: flexible columns are cut with an ellipsis, a row never wraps, and a pipe gets whole values.
- **Names, not ids.** Human output names a session or a task by its call sign, session name or title, never by an id alone. Ids appear in `--json` and are accepted as input.
- **Named options.** A kind, state, provider or similar value matches its stable slug or its exact display name, in any letter case. It never matches by prefix. A miss exits 2 with a did-you-mean and the valid choices.
- **One source of truth.** A command calls the daemon route the dashboard's rules sit behind, and keeps no copy of defaults or eligibility.
- **The attention inbox is not answered here.** No command answers, approves or withdraws an inbox item. A command shows that something needs you, and you answer it in Mission Control.

## mctl ls

```
mctl ls [-w|--watch] [-o wide] [--json] [--all] [--here] [--repo <name|path>] [--state <state>] [--provider <provider>] [--no-color]
```

List the live sessions Mission Control knows.

Bare `mctl ls` lists every live session: sessions that work a task, residents, and ad-hoc sessions the daemon discovered. A queued, blocked or backlog task with no session is not a row. It reads `GET /dispatch/sessions`, which builds the rows and their order in the daemon.

### Columns

| Column | What it shows |
| --- | --- |
| NAME | The call sign, else the session's name. |
| STATE | `starting`, `idle`, `working`, `awaiting input`, `awaiting review` or `stopping`. With `--all`, also `ended` and `recoverable`. |
| PROVIDER | The harness display name: Claude Code, Codex, Pi or Gemini (Antigravity). |
| MODEL | The model the session runs, or `-`. |
| TASK | The task title; a resident's profile name; `-` for an ad-hoc session. |
| REPO@BRANCH | The repository's short name and the branch, or `-` when the session has no repository. |
| ACTIVE | Time since the last activity, such as `2m ago`. |
| ASK | `needs you` on a row that holds an open attention-inbox item, blank otherwise. |

`-o wide` adds RUNTIME (`terminal` or `sdk`), EFFORT, COST, CONTEXT (share of the context window used), STARTED (local time) and REPO PATH (the full path, last). When the terminal is too narrow to show those values, `-o wide` leaves the extra columns out, rightmost first, and says so on stderr, rather than cutting every value to an ellipsis; `--json` always carries every field.

### Order

Rows that need you come first, then working rows, then the rest. Each group is ordered by most recent activity. The same order is in `--json`.

### Filters

Filters combine as AND. `--repo`, `--state` and `--provider` may be repeated, and repeated values of one filter are OR.

| Flag | Meaning |
| --- | --- |
| `--here` | Only sessions in the repository that contains the working directory. Outside a repository it exits 2 and says so. |
| `--repo <name\|path>` | Only that repository: its short name (any case) or a path inside it. A relative path is resolved against your working directory, not the daemon's. |
| `--state <state>` | Only that state: `starting`, `idle`, `working`, `awaiting_input`, `awaiting_review`, `stopping`, `ended` or `recoverable`. |
| `--provider <provider>` | Only that harness: `claude`, `codex`, `pi` or `gemini`, or its display name such as `Claude Code`. |
| `--all` | Also list ended and recoverable sessions the daemon still holds. Without it they are absent. |
| `-w`, `--watch` | Keep the table on screen and redraw it as sessions change. See below. |

### Output

- `-o wide` adds the columns above.
- `--json` (or `-o json`) prints `{"sessions": [...]}` and nothing else on stdout. Every row carries `sessionId`, `taskId` (absent for an ad-hoc session), `kind` (`task`, `resident` or `ad-hoc`), `name`, `state`, `agent`, `provider`, `runtime`, `needsYou` and, when known, `callSign`, `model`, `task`, `repoRoot`, `repoName`, `branch`, `effort`, `costUsd`, `contextPct`, `startedAt` and `lastActivityAt`. The shape is `SessionListSchema` in `src/shared/home-dispatch-sessions.ts`; a later release only adds fields.
- `--no-color` forces plain output on a terminal.

An empty result prints one line on stdout and exits 0. With no filters it reads `No live sessions. Start one with `mctl run`, or from Dispatch in Mission Control.` With filters it names them and suggests dropping one.

### Watching

`mctl ls --watch` (or `-w`) keeps the table on screen and redraws it in place until Ctrl-C. It does not poll: it reads `GET /dispatch/sessions/stream`, a server-sent-event route that sends the same rows, filters and order as the list, so `mctl` keeps no rule of its own. The route sits behind the headless-mode preview and the CLI token like every `/dispatch` route.

- **Rows.** The first frame is a snapshot of the list. After it, a session upsert adds or updates one row, and a removal event removes it. A session whose state becomes `ended` stays listed, marked `ended`, until the daemon drops it. A row that stops matching your filters leaves the table; a session outside them never joins. Without `--all`, a session that is already ended when it first appears is not added.
- **Status line.** The first line reads `N sessions  filters: <filters or none>  <connection state>`. The connection state is `connected`, or `reconnecting (attempt N, retry in Ns)`.
- **Dropped stream.** When the stream drops, or goes silent for three heartbeats, `mctl` retries after 1s, 2s, 4s and so on up to 30s. While it waits, a `STALE: not current` line sits above the table, with when it was last read, and the rows are dimmed on a terminal. A fresh snapshot on reconnect replaces the rows and clears the mark. A refusal (token, preview off) or a daemon that is not answering when the watch starts exits 1 instead of retrying.
- **Time and size.** Relative times keep advancing between events. A terminal resize lays the table out again, the status, stale and overflow lines are cut to the width so none wraps, and a table taller than the terminal is cut with a `+N more` line. `-o wide` and every filter apply.
- **Ctrl-C.** Shows the cursor, leaves the alternate screen the table was drawn on, and exits 0.
- **Scripts.** Without a terminal (stdin or stdout not a terminal), `--watch` needs `--json`, and writes one JSON object per change, one per line, with no escape sequences. Each object is a `SessionWatchEventSchema` in `src/shared/home-dispatch-sessions.ts`: `{"type":"snapshot","sessions":[...]}` first, then `{"type":"upsert","session":{...}}`, `{"type":"remove","sessionId":"..."}`, `{"type":"leave","sessionId":"..."}` (a row stopped matching the filters), `{"type":"reconnecting","attempt":1,"retryInMs":1000}` (rows written so far are stale until the next `snapshot`) and `{"type":"heartbeat"}` every 10 seconds (not a change; ignore it). Without `--json` and without a terminal, `--watch` is a usage error (exit 2). A reader that falls behind pauses the stream until stdout drains, and a reader that closes the pipe (`| head -n 1`) ends the watch quietly and drops the daemon subscription. The heartbeat is what lets an idle watch notice a closed pipe: the write to it fails.

### Exit codes

| Code | When |
| --- | --- |
| 0 | The list was printed, including an empty one; or a watch was ended with Ctrl-C. |
| 1 | The daemon did not answer, refused the token, has headless mode off, or answered something this `mctl` cannot read. |
| 2 | An unknown flag or value, an unknown state or provider, `--here` outside a repository (with or without `--watch`), or `--watch` without a terminal and without `--json`. |

## The shared presentation layer

Commands draw through `src/cli/present/`, so none keeps its own copy: `table.ts` (width-fitting tables), `style.ts` (colors, the needs-you accent and the plain-output rule), `time.ts` (relative times), `output.ts` (JSON emission and usage errors) and `choices.ts` (exact-name matching with a did-you-mean). `src/cli/args.ts` reads flags, and `src/cli/daemon-read.ts` makes the daemon read and words each failure. A new command adds to these files and does not add a second implementation.
