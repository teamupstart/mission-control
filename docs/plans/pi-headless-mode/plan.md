# Pi headless mode

## Goal

Give a Pi session someone starts themselves the same Mission Control experience the v2 Claude
Code mod (`src/modv2`, plugin `mission-controller`) gives a Claude Code session: the banner, the
launcher with its task chip and Task details, `start_dispatch`, `/mission-dispatch`, the inbox with
its four tabs and in-place answers, following a session, residents, toasts and the version
verdict. [Headless mode](../../headless-mode.md) describes the Claude behavior this plan matches.

The rule throughout is **the same behavior, by Pi-native mechanics**. Surfaces, wording, row
order, glyphs, flags, toasts, daemon routes and state machines are modv2's. Input and layout use
what Pi offers instead of re-creating the workarounds Claude's mod engine forces. Every place the
two differ is listed in [Deliberate differences](#deliberate-differences) and in the user guide.

## Decisions

Settled with the operator, one question at a time, on 2026-12-03.

1. **Fold into the existing Mission Control Pi extension** (`src/pi/extension.ts`), which Setup
   already links machine-wide into `~/.pi/agent/extensions/`. No second extension and no second
   distribution path. The headless surfaces wake only when the daemon's registration answer says
   the flags are on, and only in a hand-run interactive session.
2. **Same behavior, Pi-native mechanics.** Pi imports modv2's engine-free modules rather than
   copying them, so a wording or rule change lands once for both clients.
3. **Full parity, shipped in five phases**, each its own pull request behind the flag and useful on
   its own: banner, launcher, `start_dispatch`, inbox, follow and residents.
4. **One new preview flag, `pi-headless`** ("Pi headless mode"). It needs `headless-mode` and
   covers every Pi surface, the launcher included. Off, a Pi session is exactly what it is today.
   Later phases add no flag; the feature graduates as one.
5. **`npm run dev:headless-mode` builds and sets up Pi as well as Claude**, and Pi is one more
   entry in the script's `LAUNCHERS` table: `npm run dev:headless-mode -- --pi` opens it.
6. **The dev stack loads every Pi extension except the installed Mission Control one**:
   `pi -ne -e <dev build>` plus `-e` for each of the operator's other extensions and built-ins.
   `~/.pi` is never written.
7. **The inbox is a right-anchored overlay**, about 45% wide and full height, full width below 100
   columns. It starts hidden and opens unfocused when something newly needs you. Following a
   session is a full-screen view.
8. **One shortcut, `alt+m`, cycles the inbox**: closed opens and focuses it, open but unfocused
   focuses it, focused closes it. Esc inside returns focus to the prompt and leaves it open.
9. **The first menu shows on `startup` with an empty session only.** Never on `new`, `resume`,
   `fork` or `reload`, and never without an interactive UI. `/mission-dispatch` opens it any time.
10. **The agent follows the existing rule and the chip names it.** The daemon still picks the
    agent per kind (`resolveTaskAgent`). The chip names the worker, and Task details gains an
    **Agent** field. Both are shared, so Claude's chip gains them too.
11. **`mctl setup` gets a `pi` step** that runs the dashboard's Pi install action, turns on
    `pi-headless`, and reports a stale link without repairing it. Doctor gains `pi-extension`
    and `pi-flag`.

## The experience

Mock-ups of each surface are in `docs/mockups/pi-headless-mode/` (git-ignored, not part of this
plan's commit).

### Starting a session

`pi` in a repository, with both flags on and the daemon up. Before the first prompt:

```
 ╭ Mission Control ───────────────────────────── 3 running · 1 needs you ╮
 │ ship 2 · bugfix 1 · backlog 4 · residents 2                           │
 │ Health  ● Daemon  ● Foreman  Open app ↗                alt+m Open inbox │
 ╰─────────────────────────────────────────────────────────────────────────╯
   1  Ship a change     Build it and open a PR · ship
 ▸ 2  Fix a bug         Reviewed fix, then a PR · bugfix
   3  Make a plan       A reviewed plan · plan
   4  Scout it out      Investigate and report · scout
   5  Update the docs   Reviewed docs, then a PR · document
   ─────────────────────────────────────────────
   6  Just chat         Work here in this session
 ╭─────────────────────────────────────────────────────────────────────────╮
 │ >                                                                       │
 ╰─────────────────────────────────────────────────────────────────────────╯
```

- The banner is an `aboveEditor` widget with modv2's three rows and words. The toggle reads
  `alt+m Open inbox` or `alt+m Close inbox`.
- The menu is a second `aboveEditor` widget under the banner. The prompt keeps the keyboard.
  While the prompt is empty, digits, ↑ ↓ and Enter are taken by an `onTerminalInput` listener.
  The first character typed, Esc or Just chat puts the menu away.
- The menu waits 1.5 seconds for registration, exactly as modv2's does; a slower, absent or
  refusing daemon gives plain chat while the banner still fills in.

### Filing a task

Picking a row replaces the menu with the chip, and the prompt becomes the description:

```
 ● Fix a bug · mission-control · Claude · then Bug Fix Review
   Describe the bug below                       enter file · tab details · esc back
 ╭─────────────────────────────────────────────────────────────────────────╮
 │ > The retry banner flickers when the daemon restarts                   │
 ╰─────────────────────────────────────────────────────────────────────────╯
```

- Enter is taken by Pi's `input` event, which returns `handled`. No model turn runs, no prompt is
  dropped, and Pi prints no "Prompt dropped" line, so that Claude-only sentence has no Pi
  counterpart. Phase 2 confirms that `event.text` carries a collapsed paste expanded; if it
  does not, the chip expands it before filing, as modv2 does.
- While the daemon works, the chip shows modv2's progress lines behind Pi's working indicator
  (`setWorkingIndicator`): `Sending to Mission Control…`, then `Starting Fix a bug in
  mission-control…` or `Saving … to the backlog…`.
- The receipt is a custom entry (`pi.appendEntry` with an entry renderer) that renders dim in the
  conversation and is never sent to the model. A toast (`ctx.ui.notify`) repeats it.
- Tab opens Task details as a focused overlay seated above the prompt: Kind, Repo (outside a
  repository), Agent, After work (when there is more than one choice) and When. Esc on the chip
  goes back to the menu on the same row when the chip came from the menu, otherwise to chat.
- Every refusal, repository retry and "could not open" sentence is modv2's word for word.

### Asking Pi

With the flag on the extension registers `start_dispatch` (`pi.registerTool`) with modv2's
description and schema. The call opens the same chip with Pi's short title, the person's words and
the context count; Enter files it and the tool returns the receipt, Esc returns `cancelled`. A
prompt that asks for Mission Control work carries the same one-line nudge, added in
`before_agent_start`.

### `/mission-dispatch` and the other commands

`pi.registerCommand` registers the modv2 names with modv2's arguments and answers, parsed by
modv2's `launcher-command.ts`:

| Command | Does |
| --- | --- |
| `/mission-dispatch` | The table in [the v2 launcher guide](../../headless-mode.md#the-v2-mods-launcher-preview) |
| `/mission-control-inbox` | Shows or hides the inbox |
| `/mission-control-focus` | Opens the inbox if needed and focuses it; the fallback when the terminal sends no `alt` |
| `/mission-control on\|off\|reset` | The banner and the inbox together |

### The inbox

```
 conversation ...................................  ╭ Mission Control ─────────────╮
 ................................................  │ 1 Running  2 Backlog         │
 ................................................  │ 3 Needs you  4 Residents     │
 ................................................  │                              │
 ................................................  │ ▲ Plan: retry banner  3m     │
 ................................................  │   rev 4f2a · Approve rev 4f2a│
 ................................................  │   Request changes            │
 ................................................  │                              │
 ................................................  │ ↑↓ move · enter pick · esc   │
 ╭───────────────────────────────────────────────╮ ╰──────────────────────────────╯
 │ >                                             │
 ╰───────────────────────────────────────────────╯
```

- `ctx.ui.custom(..., { overlay: true, overlayOptions: { anchor: "right-center", width: "45%", maxHeight: "100%" } })`,
  re-evaluated by width so it is full width below 100 columns. The overlay handle
  (`setHidden`, `focus`, `unfocus({ target: editor })`) does the open, focus and quiet-open
  states.
- Tabs, card lines, stage bars, rounds, the PR line, the backlog order, in-place answers, plan
  approval by revision and resident status lines are modv2's, from `inbox-model.ts`,
  `inbox-card.ts` and `inbox-activity.ts`. Keys 1 to 4 pick tabs, as in modv2.
- It opens by itself, unfocused, once per new ask, never for asks waiting at session start, and
  never after you closed it for that ask. Its open-at-start setting and restart behavior are
  modv2's.

### Following a session

Enter on a Running card, or on a resident, opens a full-screen `ctx.ui.custom` view: the
conversation on modv2's rails, the live activity line (`✻ Working · Bash npm test · 12m · 2
subagents (Explore, Plan)`), and a composer that sends through the existing send route. A
resident's view leads with its status line and offers `Run now`, `Pause` and `Resume` as modv2
does. Esc or Back returns to the inbox with the draft kept.

### Toasts and version

Toasts are `ctx.ui.notify` with modv2's wording and once-per-change rules from `notices.ts`
(`Needs you: <title>`, `Started:`, `Added to backlog:`, `Ready to ship:`, `Failed:`, counted when
several land at once). The version verdict is modv2's `version.ts`, comparing the extension's
build against the daemon's `minModApi` and `daemonVersion`, and told in the same sentences with
"restart Pi" where modv2 says "restart Claude Code".

## Deliberate differences

| modv2 (Claude) | Pi | Why |
| --- | --- | --- |
| `ctrl+x tab` then `i` on the band | `alt+m` cycles the inbox; `/mission-control-focus` remains | Pi delivers chords to an extension |
| Inbox docked beside the conversation, taking columns | Right-anchored overlay over the conversation | Pi has no column split |
| Enter taken through a prompt hook; a pasted description prints `Prompt dropped by a hook…` | Enter taken by the `input` event as `handled`; no such line | Pi's submit path has no hook-error surface |
| Receipt as a dim system line | Receipt as a custom entry with a renderer, excluded from context | The Pi equivalent of a line the model never reads |
| Theme roles `warning`, `error`, `claude`, `success`, `suggestion`, `dim` | Pi theme `warning`, `error`, `accent`, `success`, `muted`, `dim` | `claude` and `suggestion` are Claude theme names |
| First menu on `source: "startup"` | First menu on `reason: "startup"` with no messages | A Pi `startup` can load an existing session (`pi -c`) |
| No agent on the chip | Agent on the chip and in Task details, for both clients | Decision 10 |

## Who registers

A session registers as a home session only when all of these hold:

- `pi-headless` and `headless-mode` are on, as the registration answer reports.
- `ctx.hasUI` is true and the mode is interactive. Print, JSON and RPC runs register nothing.
- Mission Control did not launch it. A dispatched Pi session (tmux or SDK) carries its Mission
  session id; the in-daemon SDK path also binds through `managedMissionExtension`. Neither ever
  registers, so a dispatched agent cannot trust a repository by starting in one, the same rule
  as Claude.

Registration sends `harness: "pi"`. Auto-trust on registration (`home-dispatch/trust.ts`) applies
unchanged and reads `workflows.autoTrustRepos`.

## Architecture

### Shared code

Pi imports modv2's engine-free modules where they are: `launcher-model`, `launcher-command`,
`launcher-routes`, `launcher-tool`, `inbox-model`, `inbox-card`, `inbox-activity`, `notices`,
`poll-policy`, `status`, `version`, `visibility`, and `src/shared/launcher-menu.ts`. Modules that
call the Claude engine (`banner`, `launcher`, `launcher-draw`, `inbox-pane`, `inbox-view`,
`inbox-controller`, `register`, `poller`) get Pi counterparts under `src/pi/headless/`.

Pi reaches into `src/modv2/hooks/` rather than first moving these modules to a neutral folder,
because `feat/modv2-redesign` is still changing them and a move would conflict with every
branch in flight. A follow-up moves them to `src/headless-client/` once modv2 settles; the
import list above is that move's whole scope. A lint guard keeps engine imports out of the
shared list, so a shared module never grows a Claude dependency.

### New and changed modules

| Path | Owns |
| --- | --- |
| `src/shared/feature-flag-registry.ts` | `PI_HEADLESS_FLAG_ID = "pi-headless"`, its entry, `needs: headless-mode` |
| `src/shared/home-dispatch.ts` | `harness: z.enum(["claude", "pi"])` in registration; `HOME_SESSION_START_SOURCES` unchanged, Pi maps its reasons onto them |
| `src/server/home-dispatch/sessions.ts` | Offers the launcher to a `pi` client on `pi-headless` instead of `modv2-launcher`, through the harness capability, not an agent comparison |
| `src/server/harness/pi/` | The Pi capability `headlessClient: { flag: "pi-headless" }` that the rule above reads |
| `src/pi/headless/` | `register.ts`, `banner.ts`, `launcher.ts`, `chip.ts`, `details.ts`, `inbox-overlay.ts`, `follow-view.ts`, `theme.ts`, `keys.ts` |
| `src/pi/extension.ts` | Calls `startHeadless(pi)` from `session_start` when the gate holds; no other change to the MCP bridge |
| `src/cli/setup-steps/pi.ts` | The `pi` setup step and doctor's `pi-extension` and `pi-flag` checks |
| `scripts/dev-headless-mode.mjs` | `LAUNCHERS.pi`, `piCommand`, the dev Pi extension build and `MISSION_PI_DEV_EXTENSION` for setup |
| `src/shared/launcher-menu.ts`, `launcher-model.ts` | The chip's agent segment and the Agent field, shared by both clients |

### Dev stack

- Every run builds the Pi extension (`scripts/build-pi-extension.ts`) beside the v2 mod.
- `setupEnv` adds `MISSION_PI_DEV_EXTENSION`, the dev build, so `mctl setup`'s `pi` step and
  doctor check that build (`pi-dev`) and install nothing, as `MISSION_MOD_PLUGIN_DIR` does for
  Claude.
- `LAUNCHERS.pi = { label: "Pi", command: piCommand }`. `piCommand` returns
  `MISSION_PI_BIN || "pi"` with `-ne -e <dev build>`, then `-e` for each entry found in
  `~/.pi/agent/extensions/` and the user settings' `extensions`, leaving out any entry that
  resolves into a Mission Control integration directory, and `-e builtin:<name>` for each
  built-in the settings do not disable. It logs the entry it left out.
- `npm run dev:headless-mode -- --pi` opens Pi. With no agent flag, Claude opens as today. A
  second terminal can run Pi against the same dev daemon with `MISSION_PORT=7417
  MISSION_HOME=.dev-state`.

### Setup on a real install

- The `pi` step runs after `mod`. It runs only when Pi is found (`MISSION_PI_BIN`, then PATH);
  otherwise it is skipped with a note.
- It turns on `pi-headless`, then runs the same install action as the dashboard's "Install Pi
  integration" when the link is missing.
- It refuses to replace a link it did not make. Because `mctl setup` is an explicit operator action,
  it runs the same publisher as the dashboard's Setup row, which also repairs a link Mission Control
  made; the daemon's background reads still only report a stale link, as
  [the Pi extension plan](../pi-mission-control-extension/plan.md) decided.
- `mctl setup --off` turns `pi-headless` off and leaves the link. Doctor's `pi-extension`
  checks linked and current, and `pi-flag` checks the flag.

## Phases

Each phase is one pull request on `feat/pi-headless-mode`'s line, behind `pi-headless`, with
`test/` coverage and a Playwright spec wherever the dashboard changes. Pi surfaces are terminal
UI, so each phase also has engine-style tests that drive the extension against a fake Pi API
(`src/pi/api.ts` already types it) and render components to lines, and never spend model tokens.

1. **Flag, registration, banner, toasts, version, dev stack and setup.** The flag and its
   dashboard row (Playwright: the flag shows in Settings > Feature flags with its dependency).
   `harness: "pi"`. The Pi banner, toasts and version verdict. `LAUNCHERS.pi` and `piCommand`
   with a test of the extension filtering. The `pi` setup step and doctor checks.
2. **Launcher.** The first menu, the chip, Task details, `/mission-dispatch`, and the shared
   chip agent segment and Agent field. Includes modv2's chip change and its engine test, since
   the change is shared.
3. **`start_dispatch`.** The tool, the nudge, and the receipt or `cancelled` back to Pi.
4. **Inbox.** The overlay, its four tabs, in-place answers, plan approval by revision, the quiet
   open and `alt+m`.
5. **Follow and residents.** The full-screen follow view, the live activity line, the composer,
   and resident status and actions.

## Documentation

- `docs/headless-mode.md` gains a "Pi sessions" section that points at the v2 sections for
  shared behavior and states only Pi's setup, keys, layout and the deliberate differences.
- `docs/feature-flags.md` lists `pi-headless`.
- The `dev:headless-mode` usage and `CONTRIBUTING.md` name `--pi`.

## As built

- The inbox overlay is as tall as its content, up to the terminal, rather than always full height.
- ↑ ↓ in the inbox skip the tab buttons, which 1 to 4 reach; Tab visits every control.
- A Pi task's brief still labels added context "Context Claude added" (`briefText` in the daemon);
  naming the agent that added it is a follow-up for both clients.
- The shared modules stay under `src/modv2/hooks/`; the follow-up move is unchanged.
- `start_dispatch` follows modv2's two-call flow (a proposal, then a confirm after the person's
  reply) since `feat/modv2-redesign` replaced the held tool call. Pi opens no chip for it.
- Pi adopted modv2's `ctrl+x` shortcuts in place of `alt+m` (decision 8 is superseded): the same
  table, read from raw input, behind `pi-headless`. `ctrl+x` alone, Pi's copy key, becomes
  `ctrl+x ctrl+x`.
- Nothing wakes, the chords included, until the daemon answers this session that Pi headless mode
  is on, because the extension is linked for every Pi integration user.
- The inbox overlay is non-capturing, so only an explicit focus gives it the keys: pi-tui otherwise
  refocuses a capturing overlay when it is un-hidden and hands it the keys when an overlay above it
  closes. Esc returns the keys to the component that had them, not to the overlay's creation-time
  focus, which a custom editor set at session start replaces.
- Pi 1.5 resolves a function `overlayOptions` once, when the overlay opens, but reads the options
  object on every render, so the inbox's width is a getter.
- A Task details row scrolls with its choice, so a long After work list never hides the chosen one.
- Rebuilt on `main` once the v2 mod landed there (PRs 2 to 9 and their follow-ups), which supersedes
  three parts of this plan. `modv2-launcher` and `modv2-keys` are retired, so Claude's launcher and
  chords follow Headless mode and `homeClientPolicy` keeps `pi-headless` as Pi's one flag. The chip's
  agent segment and Task details' Agent field gave way to main's Agent, Model and After work slots
  (`launcher-slots.ts`), which Pi drives through the same `decideKey` and draws as wrapping lines;
  the agents offered are main's `LAUNCHER_AGENTS`, so Pi is not one. Task details holds Kind, Repo and
  When, so the scrolling row that matters is Kind. A version disagreement names Pi's fix on the
  banner and in the inbox too (`ClientWords`), where main's words would have told Pi to rebuild the mod.

## Risks and open items

- **`alt+m` on macOS** needs Option sent as Meta. Setup's report and the banner's toggle name
  `/mission-control-focus` as the fallback. If testing shows most terminals lack it, pick a
  second binding in phase 4 rather than changing the design.
- **Overlay focus is marked experimental in Pi.** Phase 4 starts with a spike that proves an
  unfocused, visible overlay survives a `ctx.ui.custom` dialog opening and closing beneath it.
- **`-e` for each user extension** relies on Pi loading an explicit path the same as a
  discovered one. Phase 1's test pins the command line; a manual check confirms the operator's
  own extensions load.
- **Shared modules under `src/modv2/`** are a temporary home. The follow-up move is listed above
  and is mechanical.
