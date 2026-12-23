# First-run setup

This walkthrough takes a new checkout from clone to a running Mission Control and
its full verification suite. For the contributor expectations and test policy, see
[CONTRIBUTING.md](../CONTRIBUTING.md).

If you are installing Mission Control to use rather than to work on, read the illustrated
[setup guide](setup-guide.html) instead. It covers the same Setup panel from the operator's
side, with screenshots, a required-versus-optional breakdown of every row, and how updates
arrive.

## Install the desktop binary

For ordinary desktop use, the [binary installer and manual recovery route](desktop-and-packaging.md#binary-installation-and-manual-recovery)
requires macOS 12+ on Apple Silicon and native GitHub CLI authentication, without host Node,
npm, npx, Git or local compilation. Signed release qualification is still pending; unavailable
assets refuse installation. Existing source installs can be replaced in place by this command
once assets are published, preserving their state and destination. Copied signed DMGs can enroll
through **Enroll this copied app** in the footer of **Settings → Setup**. The footer also shows
the managed installation path and offers **Check for updates**. Reopen an enrolled app to enable
automatic stable and exact-SHA alpha binary updates.

Switching on Alpha updates also switches on **Enable all feature flags**, so every preview
feature comes on while keeping any you switched off. Adjust them in **Settings > Feature flags**.

The commands below concern source development. Electron includes Node for the desktop app,
updates and Mission-owned helpers. Independent agent CLIs and user projects keep their own
prerequisites.

## Prerequisites

After Mission Control is running, open **Settings → Setup** for the machine-wide view of
agent CLIs, terminal backends, GitHub CLI authentication, the Atlassian CLI for Jira,
agent extensions, the system Node.js runtime, and the repositories Mission Control can find.
The ai-conductor row and its Pipelines family are temporarily unavailable while that integration
is rebuilt; see [Pipelines](pipelines.md).

The panel opens with a verdict for the whole machine - whether it can run sessions, how many
checks are ready, and whether any gap is a required one - above a rail of dependency families.
One family is read at a time: the rail carries each family's ready count and marks the ones
with gaps, and the pane beside it holds that family's rows. It opens on the family holding a
required gap, then any gap, and stays where you put it - a **Re-check** that repairs the
family you are reading reports into that family rather than moving the rail. A satisfied row
shows its name, the path or evidence Mission Control found, and the source of an executable
path, such as inherited PATH, login shell, operator override, version-manager location, or
project-local node_modules.
Paths are written relative to your home directory, with the absolute path on hover. Missing rows explain what capability is
unavailable and provide a documentation link or copyable command. A runnable package-manager remedy also offers **Run in a terminal**:
choose an available backend and Mission Control opens a visible terminal running the catalog's
fixed command. The terminal picker starts on your macOS default terminal - the app LaunchServices
opens shell scripts with, such as iTerm2 after "Make iTerm2 Default Term" - when Mission Control
can drive it, labels that row "(system default)", and otherwise starts on the first available
backend. The daemon owns the argv, working directory, title, and hold-open shell; the
browser sends only the dependency id and terminal backend. The terminal remains open after the
command exits so you can read its exit code, then use **Re-check** to inspect the machine again.
Every read probes the machine afresh, except that a read arriving while another is still
probing - a second tab, a reload, or **Re-check** pressed mid-round - shares that round's result
instead of starting a second set of probes. Each read still gets its own snapshot for dismissal.

The **Jira** family covers the Atlassian CLI (acli) that Jira task sources can read through.
**Atlassian CLI** reports the binary Mission Control resolves and where it found it, and offers
`brew install atlassian/acli/acli`, which taps Atlassian's Homebrew tap and installs in one
step. **Atlassian CLI sign-in** reads `acli jira auth status` the same way every sweep does: it
reports the active Jira site (never the account email), **Needs setup** when acli is not signed
in, and **Needs setup** when a configured acli source reads a different site, naming the
`acli jira auth switch --site <site>` to run. Its **Run in a terminal** opens
`acli jira auth login --web` for the same acli binary the daemon runs - a `MISSION_ACLI_BIN`
override included - so you finish the OAuth sign-in in your browser, choose the site your
sources use, then press **Re-check**. Sign-in commands are a closed list of exact argvs the
daemon checks before opening anything; they are never assembled from the browser.

### Repositories

The **Repositories** family holds one required row, **At least one detected repository**, and
the indexed-directory editor that answers it. Setup does not pass until the repository index has
detected at least one repository, an ordinary or a bare clone: with none, the dispatch repo picker offers nothing and tasks
filed by repository name cannot resolve, so the verdict reports a required gap and the Setup
banner counts it. The row says what the walk saw - no indexed directories at all, or each
indexed directory with its repository count or why it was skipped.

Below the row, the editor lists the directories Mission Control walks for repositories, seeded
with `~/workspace`, `~/code`, `~/dev`, and `~/upstart`. Add a directory, or remove any row, a
seeded default included. **Restore defaults** adds back only seeded directories that are missing
and leaves your own rows alone. Each row reports a missing, non-directory, unreadable, or unsafe
path instead of silently omitting it. **Rescan now** waits for a fresh scan so a newly cloned
repository appears immediately; Dispatch keeps offering the previous list until that scan lands. Every accepted change re-reads the machine, so the row follows the edit
without a separate **Re-check**. While `MISSION_WORKSPACE_DIRS` is set, the editor names the override and says to add a directory to it,
and keeps the saved list read-only. Indexing offers a checkout to pickers; it grants
nothing, and Trust stays separate.

#### Your first repository

[Clone repositories from GitHub](configuration.md#clone-repositories-from-github) is on by
default, so an install with nothing cloned yet has a way forward without leaving the dashboard.
(An install that switched it off under **Settings > Feature flags > Advanced** sees the plain
empty-index notes below instead, and its **Set up repositories** buttons open the directory editor.)

1. **The card appears wherever you would look first.** While no repository is indexed, the
   **Clone your first repository** card is in Dispatch's Repo step (plain and Guided), above the
   add-directory form here, and behind **Dispatch your first agent** and **Set up repositories** on
   the empty fleet. It leaves once the index holds a repository, except while it holds a clone you just made, so the
   clone's own success notice stays until you move on. An install whose index already holds a
   checkout never sees it. Checkouts in folders that are not indexed do not count until you index
   them: **My checkouts are elsewhere** on the card does that.
2. **Sign in to GitHub if you have not.** The card asks `gh` about what you type, so it needs
   Setup's **GitHub CLI** and **GitHub authentication** rows ready. A signed-out row offers
   **Sign in with gh** here and on the card: it opens `gh auth login --web --hostname github.com` in
   a terminal you choose; finish the browser sign-in, then press **Re-check**. Without the CLI the
   card says so and offers **Open Setup**.
3. **Name the repository.** Type `owner/name` or paste a `github.com` address into **Clone from
   GitHub**. Once you stop typing, the card shows what `gh` found (owner, visibility, size, and
   where the clone would land), or says in a sentence why it cannot: not found, or not readable by
   the signed-in account; an organization that enforces SAML SSO, with a link to authorize it. A
   repository already on this machine is offered with **Use it**.
4. **Confirm where clones go.** **Clone into** is the one choice the card requires. Until you save a
   folder it shows a suggestion (the folder that directly holds the most of your checkouts, or the
   first of `~/workspace`, `~/code`, `~/dev` and `~/upstart` that exists, otherwise `~/code`) and
   **Clone** stays off until you press **Use this folder** or change it. One clone folder serves
   every owner; each checkout lands in `<folder>/<name>`, or `<folder>/<owner>-<name>` when that
   name is taken by something else. A folder is refused, in a sentence beside the control, when it
   is relative, the filesystem root, your home directory or above it, inside Mission Control's state
   or inside a repository, or, while `MISSION_WORKSPACE_DIRS` sets the index, outside every indexed
   directory. The **Clone folder** row below keeps showing it, and **change** edits it later.
5. **Choose the trust.** The trust box is offered in the same click and is never required. It is
   ticked when the owner is your signed-in account or one of your organizations, and unticked with
   "You are not a member of `<owner>`" otherwise. Ticked, it trusts every repository in the clone
   folder (so a later clone there needs no asking) while Trusted folders is on, or that one
   repository otherwise; a folder an existing trusted folder already covers says so and asks
   nothing. Trust grants Foreman, Workflows and GitHub Inspector. It never grants YOLO merges, and
   indexing a clone never grants anything by itself.
6. **Clone.** The clone runs as a job you can watch, **Cancel clone** (which removes the partial
   folder) and, after a failure, **Retry**. When it finishes the checkout is indexed, the card says
   what was trusted and lists any agent configuration the repository carries (`.claude/settings.json`
   and whether it defines hooks, `.mcp.json`, `AGENTS.md`, `CLAUDE.md`, `.codex/`), so you know what
   the first agent started there will load. In Dispatch the checkout fills the Repo field, with its
   notice kept under it until you submit or close the form; Guided continues at Kind.
7. **Dispatch.** From then on the Repo field offers the checkout, and the footer's **Dispatch now**
   and **Add to backlog** work as they do on any install. The first dispatch needs nothing else
   Mission Control has not already told you about in Setup.

**Cloning without the card.** On any install, a GitHub name typed into Dispatch's Repo field gets a
clone row under it and **Clone and dispatch**, and the picker lists **On GitHub** repositories under
your local ones; see [Clone from the Repo field](configuration.md#clone-repositories-from-github).
On a machine with no dashboard, `mctl clone owner/name` does the same through the daemon; see
[Getting your first repository](headless-mode.md#getting-your-first-repository-mctl-clone). A
**Clones** list under the **Clone folder** row keeps recent clones with their status.

An install that existed before [Trusted folders](configuration.md#trusted-folders) became the
default also sees a one-time **Trust your repository folders** card above the row. It lists each
default indexed directory that exists and passes the trusted-folder checks, empty or not (the
same folders a new install trusts), with its repository count and a ticked checkbox, and says
what trusting them grants: Foreman, Workflows and GitHub Inspector for every repository inside,
never YOLO merges. A default that is itself a repository, resolves to your home directory or
above, or sits inside Mission Control's state is left out; see
[Defaults on a new install and on an upgrade](configuration.md#defaults-on-a-new-install-and-on-an-upgrade). **Trust selected folders** trusts the ticked folders;
**Not now** trusts nothing. Either answer retires the card. A new install never sees it: it
trusted those folders silently when it was created. The card is gone, too, once any folder is
trusted, and with `MISSION_WORKSPACE_DIRS` set.

This used to be its own **Settings → Repositories** category. A kept `#/settings/repositories`
link now opens Setup.

The **Pi SDK** runtime is unlocked only when Setup reports two ready rows: the global Pi
CLI in **Agent CLIs** and the Mission Control Pi extension in **Agent extensions**. The Pi CLI
row offers `npm install -g @earendil-works/pi-coding-agent` through **Run in a terminal**; the
extension row offers **Install Pi integration** on a first install. After both complete, choose
**Pi SDK** under **Settings → Harnesses**, which reads Setup again when you open it. While a
prerequisite is missing, unhealthy or unchecked, the option remains disabled and the Pi card
says which, with a **Re-check** button.

The **Agent extensions** family offers **Install Pi integration** on first use and
**Repair Pi integration** for an owned unhealthy installation. The app copies its bundled
integration into its state home, verifies hashes, loads it in a bounded child, and checks real
MCP tool discovery before publishing Pi's link. No clone, npm command or terminal is required.
Start a fresh Pi session afterward. Enabled integration updates reconcile on daemon startup;
old generations remain available to running sessions. Foreign entries stay untouched and need
their owner to move them. **Re-check** reports current health without changing files. A machine
that never installed Pi integration has no required Pi warning.

When the UpstartClaw core plugin is installed, this family also keeps an **UpstartClaw core
setup** row visible. A completed setup reads **Ready**; missing, unfinished, malformed, or
unreadable setup state reads **Needs setup** and offers the interactive setup skill command.
The row links to [Running Mission Control at Upstart](upstart.md), which includes the marketplace,
plugin installation, sign-in, restart, daemon certificate, and verification steps. Machines
without the plugin remain free of Upstart-specific setup chrome.

The **Voice** family appears while the **Voice addressing** flag is on, which it is by default. The panel
re-reads the machine when that flag changes. **Microphone access** reads the permission the voice listener or the desktop app last
reported, reads **Not checked yet** until one has, and says where macOS keeps the switch.
**Voice speech model** reads **Missing** with **Download** while the model is not on disk.
Download shows a progress bar and Cancel, and verifies every file against its pinned SHA-256
checksum. When a download fails, or a file already on disk is the wrong size or the wrong digest,
the row reads **Needs setup** with the reason and **Retry**. It follows the download live, in
every window, without a Re-check. Both rows are optional, so neither raises the Setup banner. See
[Voice addressing](voice.md#the-speech-model).

The **Sign-ins** family appears only while **Task shaping** (`task-shaping`) and **Shaper sign-in**
(`shaper-sign-in`) are both on and a switched-on shaper names a server that asks you to sign in.
Your organization's shaping file names those servers. Its one recommended row, **Sign in to your task
shaping services**, lists each such connection with the shaper's name, the server and scope, and the
same controls as [Settings > Task shaping](task-shaping.md#signing-in-from-settings), so a first
sign-in needs no trip to that panel. The rows follow the live sign-in list in every window: signing
in, or the server ending a sign-in, moves the tick and the family's count without a **Re-check**.
The row is recommended, never required, because tasks still start while a shaper is not signed in.
Until you sign in, that shaper is not called, and each session it would have shaped shows Context
degraded with the reason. The family is hidden while no row names a connection, and Setup is read
again when a shaper is switched on or off. A change made only in the shapers folder is picked up at
the next read. When the server ends a sign-in, an
[app banner](task-shaping.md#from-setup-and-the-app-banner) says so, because Setup's own reminder
counts required rows only.

The **Runtime** family identifies the process serving this dashboard: the app's bundled
Electron runtime, development Electron, or standalone Node. Connecting an Electron window to
an existing source daemon does not change that daemon's runtime. Older daemons without this
field report **Serving runtime unknown**.

External **Node.js** is optional for desktop use. Its diagnostic uses the source-development
minimum (currently Node.js 24), while third-party tools retain their own version requirements. It reports a missing or older runtime as
**Needs setup**, and failed or unparseable version probes as **Unknown**. **Run in a terminal**
opens `brew install node` in the selected visible terminal to install or update Node.js and npm.
This command requires Homebrew; if you manage Node another way, select a supported version in
that manager instead. Read the command's exit status, then press **Re-check**. Opening the
installer alone never marks Node ready. If `MISSION_NODE_BIN`, a version manager, or inherited
PATH still selects an older runtime, correct that selection and restart Mission Control with
the corrected environment. Desktop binary updates do not use that host runtime, and this row
never creates a universal Setup warning. Other required gaps and first-launch guidance remain.

In the desktop app, **Agent extensions > Install Claude integrations** installs or repairs
owned hooks and MCP registrations using the app runtime, including existing source registrations
with a recognized literal command. Existing owned statusline wrappers move to the bundled wrapper;
their saved inner command stays unchanged, with its independent prerequisites. No statusline or
third-party inner command is installed implicitly. Custom syntax, disabled registrations, comments,
permissions and unrelated settings are preserved. Concurrent edits leave recovery originals and
manual reconciliation guidance. The tray menu offers the same action. See the
[owned-runtime inventory and R2 handoff](owned-runtimes.md).

The Herdr row reports two separate facts, because installing the CLI does not make Herdr usable.
With the `herdr` binary present but its default server stopped, the row is **Needs setup** and
offers **Start the Herdr server** instead of the install command. With Herdr not installed, the
row instead offers `brew install herdr` through **Run in a terminal**, which opens the installer in
the selected visible terminal. **Start the Herdr server** opens no terminal: the daemon starts the
server the same way a dispatch to Herdr would, waits for it to
answer, and the panel re-reads the machine on its own, so a repaired row reports Ready without a
manual **Re-check**. A Herdr older than the supported release is reported with its compatibility
reason and is not offered a start, because starting it repairs nothing. While the server is down,
discovery simply sees no Herdr workspaces and logs nothing.

With the opt-in Herdr Desktop preview on, a Herdr Desktop row follows the Herdr row. It needs both
the `herdr-app` and `hc` command-line tools, the herdr-core session Mission Control reads, and an
open window. A closed window or a stopped core offers **Open Herdr Desktop**, which opens the app
and reports success only once that core answers. See
[Herdr Desktop](harnesses-and-terminals.md#herdr-desktop).

The cmux row reports three facts for the same reason, and two of them are not installation.
cmux's control socket exists only while its **app is running**, and cmux ships
`automation.socketControlMode: "cmuxOnly"`, which admits only processes started inside cmux -
the daemon is not one, so with the default every call it makes is denied. Under either fault the
adapter simply sees no cmux workspaces, which is why the row used to read Ready on the strength
of the binary alone while every dispatch to cmux failed. A closed app is **Needs setup** and
offers **Open cmux**, which opens the app and waits for its socket to answer. A refusing socket
is **Needs setup** and offers **Allow Mission Control to drive cmux**, which sets that one value
to `allowAll`, copying `~/.config/cmux/cmux.json` to a timestamped `.bak` first when there is
already a file to copy - a machine with no cmux config yet gets one written and nothing is backed
up. Your comments and every other setting are left alone, and a file that does not parse is
refused rather than replaced. No reload is needed - cmux watches the file - and no reload would be
possible anyway, since `cmux reload-config` is one of the calls the default refuses. A satisfied
row reports the mode it read, as `(socket control allowAll)`.

The optional iTerm2 row uses the same `/Applications/iTerm.app`, `~/Applications/iTerm.app`, or
configured `ITERM_BIN` filesystem
check as launch targeting. It never starts iTerm2 while reading Setup. The copyable remedy is
`brew install --cask iterm2`; Automation permission is requested only when an already-running
iTerm2 is controlled or when you explicitly launch through it. See
[iTerm2 Automation and permission recovery](sessions.md#iterm2-automation-and-permission-recovery).

Package installers never run inside the daemon. Provider installers additionally require the
daemon to resolve exactly one checkout from its verified workspace candidates, then reverify that
candidate when the button is pressed. If there is no verified checkout, or more than one, Setup
links to the provider's own Settings instead of offering a button that must fail or guess. The
only provider installer, ai-conductor's, is temporarily unavailable along with its row.

Mission Control also puts a dismissible reminder above the dashboard on first launch, or when
a required Setup row becomes missing or needs setup. **Open Setup** opens this panel at the first
required row that needs attention, selecting its family and highlighting the row, or at the panel
itself when no row does.
Dismissal is stored on this machine. A repaired row retires its acknowledgement, so the reminder
returns if that required capability later regresses. An inconclusive **Unknown** result does not
raise the reminder. A dismissal is bound to the required rows in the checks result it came from;
if another tab observes repair or regression first, the stale dismissal is refused and asks the
operator to re-check.

Install Node.js 24 or newer and verify it:

```sh
node --version
```

Browser tests also need Playwright Chromium once per machine. `npm install` does not
download it, so install it explicitly when you need e2e coverage:

```sh
npx playwright install chromium
```

### Set up this machine tour

On a fresh profile, **Explore Mission Control** offers **Set up this machine** as the
recommended tour. Choose **Start this tour** to begin, or dismiss the picker to skip it.

The seven stops take you from the ⚙ gear to **Setup** in the Settings sidebar, the dependency
list and **Re-check**. Then you visit **Trust**, its repository permissions table and the pane
for adding repositories. The tour leaves you on [Trust](skills-and-settings.md#trust-who-may-act-in-which-repository)
without installing tools or granting access.

To take the tour later, choose **Start Set up this machine tour** in the command palette
or see [Guided tours](ui.md#guided-tours) for where to find it in Settings.

## Bootstrap the checkout

```sh
git clone https://github.com/teamupstart/mission-control.git
cd mission-control
make init
```

`make init` is safe to repeat. It installs npm dependencies, builds the application,
and merges the Claude status hooks
into `~/.claude/settings.json` without replacing your other hooks. To validate the
browser prerequisite as part of bootstrap, run:

```sh
make init ARGS="--with-e2e"
```

The init command checks the Node version before it changes the checkout, and checks
for Chromium before build and hook setup when `--with-e2e` is requested. Each failed
check prints the command that fixes it. `make setup` runs the same dependency, build, and hook
steps without the prerequisite walkthrough.

## Run Mission Control

```sh
npm run dev
```

This starts the daemon and Vite dashboard. Open `http://127.0.0.1:5173`. To run the
desktop shell too, use `npm run dev:desktop`; `npm run dev:start` also starts Foreman.

The daemon's default state directory is `~/.mission-control`. It contains the SQLite
database, token, logs, native worktree pools, disposable worktrees, and the
[archive library](archives.md). Set
`MISSION_HOME` to use a separate state root; [configuration.md](configuration.md) documents
that and the other runtime settings. `make db` opens the active database in a read-only
shell.

The Claude status hooks installed by `make init` take effect for sessions started
after installation. Re-run `npm run install-hooks` after changing hook configuration.

Install them from a durable clone. The installer writes absolute paths into
`~/.claude/settings.json`, and those paths do not follow a checkout that is later renamed
or removed: every Claude session on the machine then fails every hook event with
`MODULE_NOT_FOUND`. Settings -> Setup carries a **Claude Code hooks** row that names a dead
path when one appears, and
[troubleshooting.md](troubleshooting.md#every-claude-turn-prints-a-hook-error-with-module_not_found)
covers the repair.

The installer writes the events it knows at the time and never runs again on its own. When a
later build listens for an event your installed hooks do not cover, such as `SubagentStart`
for a terminal session's background sub-agents, Settings -> Setup shows an optional
**Claude Code hook events** row, and the dispatch form a note, naming the missing events.
The note's **Fix in Setup** link closes the form and opens that row, and the same link
appears under every machine warning the dispatch form shows.
Nothing fails in the meantime; those sessions report less. In the desktop app, press the
row's **Install** button to install the current list; no checkout is needed. A dashboard
opened in a browser has no installer to press, so the row offers `npm run install-hooks` to
run from a durable clone instead.

## Verify the checkout

```sh
npm run typecheck
npm run lint
npm test
npm run build
npm run smoke
npm run test:e2e
```

The e2e suite drives the built dashboard and built daemon, so build first. It uses
fake agents and does not spend model tokens. See [e2e/README.md](../e2e/README.md) for
focused commands, traces, and its isolation rules.

## Explore without real agent sessions

After building, launch the isolated demo:

```sh
npm run demo
```

Demo mode uses `~/.mission-control-demo` rather than your normal state directory and
replaces agent binaries with local scenario players. `npm run demo -- --fresh` rebuilds
and seeds a populated demo fleet; it takes longer because it drives real application
routes. See [demo-mode.md](demo-mode.md) for its flags and boundaries.

To regenerate the committed README imagery after a dashboard change, first run
`npx playwright install chromium` once on a new machine, then build and run
`npm run docs:screenshots`. The capture tool uses its own disposable demo state root, fixed
viewport, and local scenario players, so it does not use agent models or alter your normal demo.

### Installed macOS name

The current binary is Agent Mission Control.app. Use the current installer for an old-name
installation; it preserves the existing folder, scope and state. Saved old bootstraps refuse
the new layout. See [migration and compatibility](app-name-migration.md).

## Optional CodeRabbit workflow reviews

Settings > Setup reports the optional CodeRabbit CLI in two rows, the way it reports the
Atlassian CLI, without installing, signing in or reviewing on its own. **CodeRabbit CLI** reports
the path/source and minimum version 0.9.1 and offers `brew install --cask coderabbit` through
**Run in a terminal**. **CodeRabbit CLI sign-in** reads the same `coderabbit auth status --agent`
a workflow review reads, and while the CLI is not signed in its **Run in a terminal** opens
`coderabbit auth login` for the same coderabbit binary the daemon runs, offered only once the CLI
is installed and at least 0.9.1 (before that the row says which step comes first and links the
CodeRabbit CLI guide), with `HOME` set to the
daemon's effective home so the credentials land where the daemon reads them. After signing in,
press Re-check. If `coderabbit --version` or `coderabbit auth status` itself fails or answers
unreadably, the row reports **Unknown** with what failed and links the CodeRabbit CLI guide
instead of offering an install or a sign-in, because neither repairs a CLI that did not answer.
A version that was read and is older than 0.9.1 names the selected binary, since the locator
prefers a per-user install over Homebrew; upgrade it or point `MISSION_CODERABBIT_BIN` at a
newer CLI. Managed invocations disable
auto-update and never authorize usage credits. YAML must explicitly enable each repository;
installation and login alone do not enable review. YAML-enabled blocks link directly back to
Setup. See [workflow configuration and findings](workflows.md#local-coderabbit-command).
