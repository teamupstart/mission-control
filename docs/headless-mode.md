# Claude-session control (preview)

From a built checkout, start Mission Control and run `node dist/cli/mctl.mjs setup`. Setup enables the `headless-mode` preview flag, stages the built mod in the Mission Control state directory, and installs it for the current Claude Code user. It detects Claude through `MISSION_CLAUDE_BIN`, PATH, or supported local installation paths. An explicit binary override is authoritative.

Run `node dist/cli/mctl.mjs doctor` to check the daemon, flag, Claude, installed mod, staged version, and allowed daemon calls. Doctor reports enabled plugins with load errors as failures. It does not change settings or spend model tokens.

Setup retries a failed plugin install once. If it still fails, the report includes commands to register the staged marketplace and install the plugin. A failed upgrade can leave the plugin uninstalled; run the recovery commands or retry setup. Setup refuses to stage the mod inside a Git checkout, including through a symlink. Set `MISSION_HOME` to a persistent state directory outside the checkout. Setup also refuses an existing `mission-control` marketplace that points elsewhere; remove that registration before retrying.

Run `node dist/cli/mctl.mjs setup --off` to turn off the preview without uninstalling the plugin. To remove it, run `claude plugin uninstall mission-control@mission-control --scope user`. Service installation and the Codex setup step are not available in this build.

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

**The band.** Above the prompt, while something waits, one row shows a glyph for the worst state, `Mission Control  2 waiting · 0 blocked · 1 running`, and a `1 Open` button that opens the pane on Needs you. It disappears when nothing waits. There is no status line entry. Toasts announce each new question, plan, review, ready and failed task once.

**The start dialog.** A new interactive session opens with Start: `Dispatch a task`, `Check in on my tasks`, `Work in this session`. Pressing Esc at Start or at any later question before a task exists (Kind, After work, Repo, the description, Confirm) is the same as `Work in this session`: nothing is created and nothing is printed. Esc or Cancel at Confirm also discards the draft. A typed `/mission-dispatch` instead answers a dismissed dialog with one line, `Cancelled. Nothing was created.` Esc never starts or saves a task.

**Chat (preview).** `c chat` on an open item turns the pane into that worker's conversation, with the question pinned on top and the header naming the worker. Your words go to the worker unchanged. `b Back` always returns to the list. Esc also goes back, but Esc is best effort: if it does nothing, use `b Back`. What you typed is kept for that worker either way.

Workflows, Residents and chat are the **Headless mode pane extras** preview (`headless-pane-extras`, Settings > Feature flags). It does nothing unless Headless mode is also on. With the preview off the daemon refuses the residents, transcript and send routes, and the extra tabs are not drawn.

## One global status

`GET /dispatch/inbox` is global. `items`, `needsYou`, `counts` and `dashboardOnly` cover every task and every question that needs you, whatever started it (a Claude home session, `mctl`, the dashboard or the Electron app) and whichever repository it is in, so a question from a dashboard task reaches the pane. The additive `global` block (`running`, `waiting`, `blocked`, `queued`, `ready` and `slots`, with `used` and `ceiling`) is read from the same per-task computation, so its counts always equal `counts`. Slots come from Foreman's agent count and its `maxSessions` ceiling, the numbers the Electron app shows. The counts are one per task, so a task with several pending requests is one waiting task though each request is its own item, and a resident without a request is still counted as a running task though it is not listed. Older daemons omit the block, so readers treat it as optional.

Each item carries its repository: `repoRoot` (the task's primary repository, or where its question was asked; null when it has none), a short `repoName`, and `inThisRepo`, which the daemon computes relative to the calling session's repository. It is true when the item's repository or an attached one is the session's, when the session started the task itself, and for a resident with no repository. The pane never recomputes it. `origin` is `home-session`, `mctl`, `resident` or `dashboard`. The residents list carries the same three fields. A question from a session that has no task is listed too, as a dashboard-only waiting item with the asking session's repository. `canMessage` on an item is true for a home session only where the send route would accept a message, and `chat_first` is refused where the follow-up message could not be sent. The start-up banner still counts only this repository's home-dispatched work.

`POST /dispatch/answers` accepts an answer, an approval or a request for changes on an item from any repository, for the local operator: the daemon listens on loopback only and needs the token. Its refusals are unchanged: a stale revision, an item only the dashboard can answer, a session shared by more than one task, a caller that is not a registered home session, and `mctl` answering only the tasks it started. A home session may also run, pause, resume and chat with a resident of any repository.

`mctl status` reads it:

```sh
mctl status          # one line per state, then slots
mctl status --json   # the global block as JSON
mctl status --line   # Mission Control  3 running · 1 waiting · 4/20 slots
```

`--line` shows running and waiting always, and blocked, ready and queued only when above zero, so it is safe to call from your own statusline script. `--json` and `--line` give up after 1.5 seconds and, when the daemon is down, the flag is off or the daemon is too old, print nothing and exit 1, so a statusline never hangs or shows an error. Plain `mctl status` prints the reason to stderr. The band will reuse the same formatter (`src/shared/home-dispatch-status.ts`).

## The packaged app

With the `headless-mode` flag on, the desktop app stages its bundled mod to `{stateDir}/mod/` each time it starts, by writing a sibling folder and renaming it into place. Staging does not install the mod. If the installed version differs from the staged one, `mctl doctor` reports `mod-current` as failed and `mctl setup` replaces the install.

The app does not put `mctl` on your PATH by itself. On an explicit install request (the app's `POST /api/headless/setup/shim` action, which the Settings sub-menu will call) it writes a small script at `~/.local/bin/mctl` that runs the `mctl` bundled in the app, using the app's own runtime. It looks for the app each time it runs, so an app update or a move keeps it working. When the app is gone it prints `Mission Control.app not found, reinstall it or remove ~/.local/bin/mctl` and exits 1. The app refuses to replace a `~/.local/bin/mctl` it did not write, and it leaves one it did write exactly as it is; to refresh an outdated one, remove it and install again.

If `~/.local/bin` is not on your PATH, add this line to your shell profile and open a new terminal. Mission Control never edits the profile:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

To remove the command, run `rm ~/.local/bin/mctl`.
