# Add Herdr Desktop as its own multiplexer backend

Herdr Desktop (the `herdr-app` window, 0.1.21 measured) shows terminals that herdr-core (`hc`,
0.1.23 measured) runs and keeps alive. It is a different product from the Herdr TUI (`herdr`), with
a different transport, different identities, and a window it draws itself. This plan adds it as a
separate entry in the `Multiplexer` registry, id `herdr-app`, label **Herdr Desktop**, behind the
opt-in `herdr-desktop` preview flag. The Herdr TUI backend and the Automatic dispatch policy do not
change.

The id matches the unmerged `feat/herdr-app-headless` branch so the two cannot register the same
app under two ids. That branch is tied to Headless mode and talks to the core through `hc connect`;
this one is independent of Headless mode and does not use `hc connect` (see Transport).

## Measured contract

Measured on macOS against an isolated core (`HC_SESSION`, scratch `XDG_STATE_HOME` and
`XDG_CONFIG_HOME`) and an isolated window (`HERDR_APP_HOME`). Evidence is under
`~/code/_work/mission-control-herdr-desktop/research/hc-desktop-contract/`.

| Need | Herdr Desktop / hc answer |
| --- | --- |
| Session, window, pane | Space `sp…`, tab `tb…`, terminal `t…`. hc labels each shown terminal `herdr.space` and `herdr.tab`. |
| Pane identity | `<address>@<root pid>`. A fresh core numbers from `t1` again, and a core restart restores each terminal with its old address and label but a new shell, so neither is proof alone. Every action re-reads the terminal and requires its `herdr.space` label and root pid to match. |
| Enumerate | `terminal.list` on the core socket: address, root `pid`, labels, `cwd`, `foreground`. No tty. Names and tab order come from `herdr-app ls` when the window is open. |
| Write | `terminal.keys` (named keys, encoded for the program's mode). `terminal.send` pastes, using bracketed-paste markers when the program enabled them, then presses Enter. There is no paste that holds in the composer and no raw text write. |
| Read | `terminal.read` with `lines: 0` returns the visible screen. |
| Launch | `herdr-app do space.new --name --folder --argv --focus false` returns `{space, tab, terminal}`. The argv runs under the login shell and the pane drops to a shell when it exits. |
| Focus | `herdr-app do pane.focus --terminal t…` selects the exact space, tab and pane. A bare `herdr-app` raises an open window in about 25 ms, or opens a closed one. |
| Lifecycle | `space.rename`, `space.close --confirmed true`, `pane.split`. Errors are `{ "error": … }` with exit 1. |
| Auto-start | `hc connect` and `hc server status` both start a stopped core. Passive paths must not call them. |

## Transport

Core requests go straight to the core's Unix socket as newline-delimited JSON-RPC 2.0. The socket
path is `HC_SOCKET` when set, otherwise `<XDG_STATE_HOME or ~/.local/state>/herdr-core/<HC_SESSION or
default>/<session>.sock`. A missing or refusing socket is "core stopped", never a reason to start
it. The window is driven through the `herdr-app` CLI, which finds its own control socket from
`HERDR_APP_HOME` or `XDG_CONFIG_HOME`.

The daemon drops `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET` and `HC_SCOPE` (inherited when Mission
Control runs inside an hc terminal; they would make requests on that terminal's behalf). It keeps
`HC_SESSION`, `HC_SOCKET`, `XDG_*` and `HERDR_APP_HOME`, which select which core and window to use.

## Capabilities

| Capability | Decision |
| --- | --- |
| `list` | Live terminals labelled `herdr.space`. `panePid` is the terminal's root pid, `tty` null (shell-ancestry join). Unlabelled hc workers are not listed: Herdr Desktop does not show them, so Mission Control could not focus them. |
| `write.keys` | `terminal.keys` with a `Record<Key, string>`. |
| `write.paste` | `terminal.send`, reported as `submitted: true` (the cmux rule), so prompt delivery skips its own Enter. `submitVerified` is true only when the reply's `started` says the program went to work. A `blocked` program is refused, never forced. |
| `write.text` | `terminal.keys`, typed key by key, with no Enter added. Only ASCII letters, digits, spaces, tabs, newlines and unshifted punctuation are accepted; anything else is refused with a reason, because a shifted symbol's key depends on a keyboard layout the core does not know. |
| `capture` | `terminal.read`, visible screen. |
| `paneMode` | null. hc owns the pty and Herdr Desktop has no copy mode. |
| `select` | `pane.focus --terminal`, only when the window places the terminal in the recorded space, after re-checking the pane. Otherwise left to `raise`. |
| `raise` (new, nullable) | Bare `herdr-app`, wait for its control socket and for the window to show the terminal in its space, re-check the pane, then `pane.focus`. A window showing another core is refused. Focus step 3 calls it for a self-drawn backend. Every other adapter declares null, which keeps cmux's gap honest. |
| `clients` | null. |
| `sessions.spawnDetached` | `space.new --focus false`, verify the returned terminal on our core carries the returned space label, confirm the program started (foreground pid differs from the root pid), side pane by `pane.split`. A window attached to a different core is refused and its space closed. |
| `kill` / `rename` | `space.close --confirmed true`, or with the window closed `terminal.kill` for each local terminal labelled with the space / `space.rename`. |
| `attachArgv` | null: the window draws its sessions. |
| `closeIfOnlyPane`, `alive` | null. |

## Gating and selection

- `herdr-desktop` preview flag, opt-in. Off: the backend's host-support reason says so, so
  discovery, dispatch, Setup and actions all refuse. The terminal-target rows omit it.
- macOS only. Linux has an upstream window but nothing here was measured there.
- `optIn` on the adapter: Automatic dispatch never chooses it; an explicit Terminal choice does.
- Setup row `herdr-app` (appended to the dependency ids, after the Herdr row) checks both CLIs,
  the core and the window. A closed window or stopped core offers **Open Herdr Desktop**, the
  `herdr-app-open` service, which succeeds only once the daemon's own core answers.
- The browser's terminal-target memo is keyed by the preview flag state, so a list fetched under
  other flags is never served after a switch.

## Database

No new queries. The home backend id and resource id use the existing `tasks.home_backend` and
`tasks.terminal_resource_id` fields. Rules 1 and 2 have nothing to compare.

## Not covered

- Remote machines (`--on`, `machine/t7`) and Herdr Desktop on Linux and Windows.
- Hidden hc workers and sub-agents without a pane.
- Raising a window on another macOS Space or display beyond what `herdr-app` does itself.
