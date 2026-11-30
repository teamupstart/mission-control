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

**Answering happens in place.** The focused row in Needs you opens under itself with its question and its answer buttons on one row. `1` to `9` answer that item, and focus then moves to the next item. A plan is approved with the focused `Approve rev {hash}` button and Enter, and has no hotkey, so one stray key cannot approve it. `m` asks for changes. Reviews that only the dashboard can decide are shown with a pointer to it. Each view ends in a line of key hints, for example `↑↓ move · 1-9 answer · c chat`.

**Names and colour.** A worker is named by its title in bold with its call sign quoted beside it, and a task id is never shown. Colour goes on text only, by your theme's roles (waiting warning, blocked error, running claude, ready success, workflow names suggestion, quiet text dim). The glyphs `▲` waiting, `✗` blocked, `●` running, `✓` ready and `◌` queued say the same thing without colour.

**The band.** Above the prompt, while something waits, one row shows a glyph for the worst state, `Mission Control  2 waiting · 0 blocked · 1 running`, and a `1 Open` button that opens the pane on Needs you. It disappears when nothing waits. There is no status line entry. Toasts announce each new question, plan, review, ready and failed task once.

**Chat (preview).** `c chat` on an open item turns the pane into that worker's conversation, with the question pinned on top and the header naming the worker. Your words go to the worker unchanged. `b Back` always returns to the list. Esc also goes back, but Esc is best effort: if it does nothing, use `b Back`. What you typed is kept for that worker either way.

Workflows, Residents and chat are the **Headless mode pane extras** preview (`headless-pane-extras`, Settings > Feature flags). It does nothing unless Headless mode is also on. With the preview off the daemon refuses the residents, transcript and send routes, and the extra tabs are not drawn.
