# A plugin system for Mission Control

Status: your decisions are applied, and the work is split into six phases in
[phased-plan.md](phased-plan.md). Planning only: no product code changes here.
Code references were checked at `74d1fd138`.

## Goal

Anyone can change how Mission Control looks and works for them by installing a plugin. A plugin is a
small web page that Mission Control shows in place of one of its own screens, or beside them. It
reads live sessions, tasks and conversations, and acts through the features Mission Control already
has.

The first release lets a plugin supply its own board, its own conversation window, a new page in the
navigation, and work that runs in the background. The first one we build is your own version of the
board.

## What a plugin is

| A plugin can | A plugin cannot |
| --- | --- |
| Replace the board | Change how the workflow engine works, or add its own |
| Replace the conversation window, with or without its own board | Step in before Mission Control does something and stop or change it |
| Add a page to the navigation | Restyle one card inside the built-in board. It draws a whole board with its own cards |
| Show live sessions, tasks, conversations, pull requests and checks | Reach the web, your files or the command line itself |
| Message agents, start tasks and answer questions | Merge or approve a pull request, in the first release |
| Do all of that in the background, without a click | Approve itself, or another plugin |

A change to the engine is a pull request to Mission Control, as you asked.

**What approval means.** A plugin runs in a sealed frame, so it cannot read your files or the web.
But an approved plugin can message any agent, and an agent can run commands and use the web. So the
frame limits accidents, not a dishonest author. The real protection is that nothing runs until you
approve it, and that later, a person checks every version listed in the marketplace.

## What you will notice

Everything is behind a new preview switch, **Plugins**, which stays off until you turn it on. Enable
all and Alpha updates leave it off.

### Installing

1. Open **Settings > Plugins** and choose **Add plugin**. Enter a folder on this Mac or a Git link.
2. Mission Control copies the files, checks them and shows the approval window. Nothing has run yet.
3. Choose **Approve** in the desktop app. In a browser tab the button is replaced by "Open the
   desktop app to approve this plugin."

An agent can also add a plugin for you with `mctl plugin add`. It waits in **Settings > Plugins**
until you approve it.

The approval window says:

> **Approve Acme Board 1.0.0?**
>
> This plugin acts with your authority in Mission Control. It can message and start agents, answer
> questions and read every conversation, including in the background without asking you. Agents can run
> commands on this Mac. Approve it only if you trust who wrote it.
>
> - **From:** github.com/acme/acme-board, commit `4f1c2ab`
> - **Adds:** a board, a page called Stats, background work
> - **Access:** isolated
>
> Buttons: **Not now** and **Approve**

### Using it

| You want to | Where |
| --- | --- |
| Switch to a plugin's board | **Settings > Display > Layout**, beside Board and Console |
| Switch to a plugin's conversation window | The same place, in its own row. The two choices are separate |
| Open a plugin's page | The title bar, the command palette or a direct link |
| See what a plugin has changed | **Settings > Plugins**, under the plugin's **Recent activity** |
| Turn one off or remove it | **Settings > Plugins**. Turning it off stops it at once |

The title bar gains one item. With a single plugin page it carries that page's name and opens it.
With several it says **Plugins** and opens a list. It is absent when no plugin has a page.

### Updates

Mission Control checks a Git plugin once a day and when you choose **Check now**. If there is a newer
version, the plugin shows **Update available** with the list of changed files. The version you
approved keeps running until you approve the new one. **Go back** returns to the version before it,
with no new approval, because you already approved those exact files.

For a plugin you are building in a folder, Mission Control notices edits while one of its screens or
**Settings > Plugins** is open, and shows "Files changed. Load changes". One click approves and
reloads it.

### When a plugin breaks

| What happens | What you see |
| --- | --- |
| It does not load within 10 seconds, or stops responding for 15 | The built-in screen, with a notice: "Acme Board stopped responding. Showing the built-in board." and **Try again** and **Turn off** |
| You remove it or turn it off while its board is showing | The built-in board |
| Its background work stops responding | The background work stops. **Settings > Plugins** says so, with **Try again** |
| It is stuck in a loop while other plugins are open | Plugins share one process, so all of them stop. The desktop app ends that process and loads the screens again. A browser tab cannot do that, so the notice asks you to close the tab and open Mission Control again |
| Its files on disk were changed after you approved them | It does not run. Settings says "These files are not the ones you approved." Adding the plugin again repairs it |
| It needs a newer Mission Control | It is not installed, and the reason is shown |

A plugin stuck in a loop does not freeze Mission Control. I tested this: see
[What I tested](#what-i-tested).

## Your decisions

Settled on 2026-12-31 in five rounds of questions and your review of the first draft.

| Topic | Your answer | What it means here |
| --- | --- | --- |
| Who it is for | "Anyone, from the start" | Written for strangers' plugins from day one: sealed frames, approval, stable names |
| What a plugin is | "the user can build on top of the existing Mission Control API and MCP server to develop custom workflows and experiences and a totally custom UI" | Plugins are screens first. Skills, MCP servers and hooks are not the point of the first release |
| How much it may replace | Add screens, replace built-in ones, or supply a whole UI | Board, conversation window and pages now. A whole UI in the second release |
| Changing behavior | "I don't want people being able to create their own custom workflow engine. I want them to use the tools that already exist. through the existing APIs." | No hooks into the engine. Every change goes through a handler the dashboard already uses |
| Access to the computer | "stick with isolated for now and then perhaps add future support... not put us through any one-way doors" | Every plugin states `"access": "isolated"`. Other values are refused today and can be added later |
| Actions kept for you alone | None | No operation is held back from an approved plugin |
| When it may act | Also in the background | Background work can message and start agents without a click |
| Permission list per plugin | No, every approved plugin can do everything | One approval, one level. The approval window says so plainly |
| The five actions that need a real click | A click inside the plugin is enough | See [The five protected actions](#the-five-protected-actions) |
| Background trust | "Yes, approving a plugin means trusting it fully" | The approval window says so |
| Background lifetime | While the app is running, even with its window closed | Runs in the desktop app's window, which only hides when closed |
| How screens are made | A normal web page, with our styles supplied | HTML, CSS and JavaScript in any framework, plus a stylesheet that follows your skin |
| Web access | Not yet | Blocked in the first release |
| What plugins may call | A small published set that we keep stable | API version 1, listed below |
| File format | Agent Plugins 1.1.0, with our own section for screens | A standard `plugin.json` plus one section under our name |
| Permanent name for our section | `io.github.teamupstart.mission-control` | Cannot change once plugins use it |
| Where you approve | The desktop app, also with the background service | Needs one new link between the two, below |
| Updates | A notice, and you choose when | The approved version keeps running, and you can go back |
| Opening a session from a plugin board | "plugin should be able to Do either" | A board can open whichever conversation window you chose, or draw its own |
| What plugins can do first | All seven groups you were offered, then no merging | See [What a plugin can do](#what-a-plugin-can-do) |
| Merging pull requests | Leave it out of the first release | A plugin shows pull requests and checks. You merge on GitHub, or YOLO mode does. Mission Control has no merge or approve button today, so this would have been new server work |
| First plugin | Your own version of the board or session cards | The last phase of this plan |
| Where that plugin lives | "make it jordan7265/mission-control-plugins for now and I can migrate it to teamupstart later if necessary" | A later move must not break installed copies. See [Who a plugin is](#who-a-plugin-is) |
| Also in the first release | A new page in the navigation | Included |
| Marketplace | In the second release: one separate repository with our plugins and a list pointing to everyone else's | Outlined below |
| Who lists plugins | Automatic checks, then a person approves every version | Outlined below |
| A harmful plugin | Only remove it from the marketplace | No remote off switch. Installed copies keep running and their users are not told |
| Way back from a whole UI | A small Mission Control button that is always visible, plus an app menu item | Comes with the whole UI |
| Preview | Only people who turn on its own switch | An opt-in feature flag |
| This plan's depth | The first release in full, the rest as an outline | As written |
| What happens after this plan | Create a phased implementation plan | Phase files and scheduled tasks beside this plan |

## How it works

```mermaid
flowchart LR
  P["Plugin page<br>sealed frame, no network"] <-->|"private message channel"| D["Dashboard<br>plugin host"]
  D -->|"live sessions, tasks, conversations"| P
  D -->|"one typed operation"| R["Daemon<br>plugin route"]
  R -->|"approved, on, exact files?"| H["Existing handlers<br>the dashboard's own"]
  H --> S["Your work<br>sessions, tasks, inbox"]
```

- The **plugin page** has no network at all. It talks only to the dashboard page around it.
- The **dashboard** already holds live data. It sends the plugin a simplified, stable copy of it. No
  second event stream is added.
- The **daemon** receives each change as one named operation. It checks that the plugin is approved,
  turned on and running the exact files you approved, then calls the handler the dashboard itself
  uses. Session control already works this way (`src/server/session-control.ts:114`), so the rules
  and refusals stay the same.
- Each change shows the plugin's name. A card that a plugin answers says "Answered by Acme Board", and a
  message says "Sent with Acme Board". Both count as yours everywhere, including plan approvals and what
  a plugin does in the background, because approving it means trusting it fully.

### The plugin folder

```text
acme-board/
  plugin.json
  assets/icon.png
  io.github.teamupstart.mission-control/
    board.html  board.js  stats.html  background.html
```

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  "name": "acme-board",
  "version": "1.0.0",
  "displayName": "Acme Board",
  "extensions": {
    "io.github.teamupstart.mission-control": {
      "api": 1,
      "access": "isolated",
      "screens": [
        { "id": "board", "kind": "board", "title": "Acme Board", "entry": "board.html" },
        { "id": "stats", "kind": "page", "title": "Stats", "entry": "stats.html" }
      ],
      "background": "background.html"
    }
  }
}
```

- `kind` is `board`, `session-view` or `page`. An unknown kind is listed as "not used by this
  version" and the rest still works. An unknown `api` or `access` refuses the plugin, because
  guessing there could give it more than you approved.
- Skills, MCP servers and hooks in the folder are listed as "Included, not used by this version".
- Unknown top-level fields are reported and ignored, as the
  [Agent Plugins specification](https://agent-plugins.org/specification) requires. Its schema is
  bundled with Mission Control and never fetched.

### Installing and approving

```mermaid
flowchart LR
  A["Folder or Git link"] --> B["Copy and check<br>nothing runs"]
  B --> C["Fingerprint of<br>every file"]
  C --> D["Your click in<br>the desktop app"]
  D --> E["Approved for<br>this fingerprint only"]
  E --> F["Frame loads<br>those files"]
```

#### Copying

Regular files only: links, submodules and anything outside the folder are refused. `.git` and
`.DS_Store` are left out. The limits are 2,000 files, 5 MB a file and 25 MB in all. The copy goes to
`~/.mission-control/plugins/<fingerprint>/` and is never edited afterwards. The fingerprint is a
SHA-256 over every path and its contents.

#### Git links

`https` links only, with an optional branch, tag or commit and an optional subfolder, so one
repository can hold several plugins. Mission Control fetches one commit into a temporary bare
repository with hooks, filters and prompts off, and reads the files from Git's own storage. Nothing is
checked out, so nothing in the repository can run. GitHub links use your existing `gh` sign-in, which
makes private repositories work. No exact-commit fetch helper exists today, so this is new code built
from `src/server/util/git-tree.ts` and `src/server/recovery/git.ts`.

#### Who a plugin is

Mission Control identifies a plugin by where it came from, not by its name, so a second plugin called
"acme-board" cannot replace the first. Updates come only from the same place.

For GitHub, "the same place" means the repository's permanent number plus the subfolder, not the web
address. When a repository is transferred to another owner on GitHub, the number stays the same. So
your plugins can move from `jordan7265` to `teamupstart` later, and installed copies keep getting update
notices. The move itself needs no new approval. It must be a GitHub transfer: a fresh copy under the new owner is a different
repository, and people would install and approve it again. For another Git host, the
address and subfolder are the identity. For a folder, it is the folder's path.

#### The approval click

The desktop app already proves that a click was real, for actions such as
session control (`src/preload/index.ts:40`). Approval becomes one more of those, tied to one plugin
and one fingerprint. It lasts 15 seconds and works once.

#### With the background service

Today those clicks do not work with the service, because the app did
not start it and has no private channel to it (`docs/background-service.md`, "Service-mode gaps").
Voice already solved half of this. The service checks that a connecting program really is the desktop
app, then remembers its public key (`src/server/voice/service-verifier.ts:26`). Approval reuses it:

1. The app signs a short ticket naming the plugin, the fingerprint, this run of the daemon and an
   expiry.
2. The dashboard passes the ticket along with the approval.
3. The service checks the signature and accepts it once.

The shared part moves out of the voice folder, so it works with voice turned off. This link only
approves plugins for now. The five protected actions stay unavailable with the service, as today.

### The sealed frame

| Rule | How |
| --- | --- |
| No access to the dashboard, its storage or cookies | A sandboxed frame with scripts only, and the same rule sent with every plugin file, so opening the file directly is sealed too |
| No web or Mission Control requests | A content policy that allows only the plugin's own files and our two helper files |
| No moving the frame to another site | The dashboard's document limits which addresses its frames may open, and the desktop app refuses the rest |
| No WebRTC side door | The desktop app turns off direct WebRTC traffic for the window. Mission Control does not use WebRTC |
| No code hidden in text | Inline scripts and `eval` are off, so a message or pull request title cannot turn into code inside a plugin |
| Only approved files | The daemon compares each file with the approved fingerprint list as it serves it |

In an ordinary browser tab, plugins work, but the WebRTC rule cannot be enforced. A plugin could send
small amounts of data out that way. The author guide and `docs/security.md` will say so.

### What a plugin can do

This is API version 1. It is defined once, in `src/shared/plugin-api/v1/`. Building a real board in
phase 6 will show what is wrong with it, so it becomes final at the end of that phase. After that we may
add to it, but never rename, remove or change the meaning of anything in it. A test compares it with a
saved copy and fails on such a change. A breaking change becomes version 2, and version 1 keeps
working beside it.

**Reading, kept live**

| Data | What it holds |
| --- | --- |
| Sessions | Name, agent, state, activity, what it is waiting for, blocker, project, branch, linked task, pull request and checks |
| Tasks | Title, instructions, status, order, project, agent, labels |
| Workflow runs | Which session, which step, status, result |
| Questions | Everything waiting for you, with its text and choices |
| Conversations | Turns and tool calls for one session, older pages on request, new ones as they arrive |
| View | Your skin, the search box text, and which screen the plugin is on |

**Acting**

| Operation | Existing handler it uses |
| --- | --- |
| Send a message | `POST /api/sessions/:id/send` |
| Interrupt or stop a session | `/interrupt`, `/kill` |
| Rename a session | `/rename` |
| Create, edit, start or reorder a task | `POST /api/tasks`, `/update`, `/dispatch`, `/reorder` |
| Answer or dismiss a question | `POST /api/reviews/:id/resolve` |
| The five protected actions | Their existing routes, with a click |

A plugin can also open a session, task, question or page in Mission Control, open a web link in your
browser after a click, and keep up to 1 MB of its own settings. If a question is too complex for a
plugin to draw, it opens Mission Control's own inbox card.

**Limits.** Plugins can follow two conversations at a time between them, because a browser allows only
about six lasting connections. A plugin can make 60 changes a minute. That stops a mistake in a background loop from
messaging agents endlessly. Each change carries an id, so a retry never sends a message twice. The
last 500 changes per plugin are kept for **Recent activity**.

### The five protected actions

These are: give a session control of others, let sessions change settings, launch a resident with
control, record a workflow decision, and publish a product issue.

A click inside a plugin's frame does not reach the check that guards these today. The check gains a
second way to pass, and all of these must hold:

- the browser reports a real click or key press in the last five seconds;
- the plugin asking is the visible frame that has focus. A background page never passes;
- the click or key press was not in Mission Control itself. A frame can take focus on its own after one,
  so if there was one in the last five seconds, the check waits until it has expired and looks again;
- no other protected action used a click in the last five seconds.

A plugin decides what its own buttons say, so it could label one of these as something else. That
follows from "a click inside the plugin is enough", and is part of what you accept when approving. For the
same reason, two plugins on screen together are not protected from taking each other's click.

### Background work

A plugin's background page runs in the desktop app's window, in an invisible one-pixel frame. Closing
the window only hides it, so work continues until you quit. A browser tab never runs background work, and the
app has one main window, so nothing runs twice. Reloading the dashboard restarts it.

### Boards, conversation windows and shortcuts

- A plugin board takes the board's place. The title bar, the Line, the residents drawer and the
  session detail around it stay. `ui.layout` stays `board`, and the plugin choice is stored
  separately. A layout value that a version does not know makes it fail to read every display setting
  (`src/server/ui-config.ts:272`), so the plugin choice never goes there.
- A plugin conversation window replaces the built-in one in both places it appears
  (`BoardView.tsx:1116` and `ConsoleView.tsx:492`), so it works with Board, Console and any plugin
  board.
- Keys pressed inside a frame do not reach Mission Control. The helper script passes on shortcuts the
  plugin did not use, so the command palette and Escape still work. A passed-on key never counts as
  a click for approvals.
- Guided tours use the built-in board, and put yours back afterwards.

## What I tested

I ran a small experiment in the same Electron version Mission Control ships (43.8.4), with an
invisible window and no real data.

| Question | Result |
| --- | --- |
| Can Mission Control tell a real click inside a sealed frame? | Yes, with care. A hidden frame sees the same click, and any frame can take focus after a click or key press on the dashboard. The rules for [the five protected actions](#the-five-protected-actions) cover both |
| Does a plugin stuck in a loop slow the dashboard? | No. Frames run in a separate process |
| Does a stuck plugin stop other plugins? | **Yes, and removing it does not free them.** Plugins share one process. Ending that process from the desktop app did, and the dashboard stayed up. In a browser, closing the tab and opening it again worked |
| Can it make web requests, open sockets or load remote images? | No, all blocked |
| Can it move its frame to another site? | Yes by default. No with the frame rule, or with the desktop app's check. The plan uses both |
| Can WebRTC get out? | **Yes, even with web requests blocked.** The browser's own content rule did not stop it. The desktop app's WebRTC setting did |
| Is a plugin file still sealed when opened directly, outside Mission Control? | Yes. It could not read the dashboard's storage or call Mission Control, and it still loaded our helper files |
| Do background timers run? | Yes, at full speed after six minutes with the window hidden, if the frame is invisible but still laid out. A frame hidden with `display: none` drops to one tick a second |

These become permanent tests, because an Electron update could change any of them.

## Where the code goes

| Part | Place |
| --- | --- |
| API version 1: data shapes, operations, limits | `src/shared/plugin-api/v1/` |
| Manifest, copying, Git, store, approval, routes, operations | `src/server/ui-plugins/`. `src/server/plugins/` already means Claude Code's plugins |
| Frame host, message channel, live data, health | `src/web/ui-plugins/` |
| Helper script and stylesheet for plugin pages | `src/plugin-sdk/`, served from `/api/plugins/sdk/v1/` |
| Desktop app identity, shared with voice | `src/server/desktop-link/` |
| Author commands | `src/cli/commands/plugin.ts` |
| Test plugin | `e2e/fixtures/plugins/`, tiny |

**Database.** Five new tables, written only by the daemon: `ui_plugins`, `ui_plugin_versions`,
`ui_plugin_storage`, `ui_plugin_activity` and `ui_plugin_messages`. The chosen board and conversation window go in a new
`plugins` settings entry.

**Settings.** Approving, turning on or off, removing and choosing plugin screens are protected from agent
sessions, because each decides whose code acts as you. An agent can only add a plugin, which then waits
for you. Plugins are left out of settings backups for
the same reason: restoring a settings backup must never approve a plugin.

**Contracts to extend.** New routes join the route inventory and the telemetry action lists. The new
event joins the exhaustive handler in `src/web/useEventStream.ts`. `plugin` is appended to the operation
surfaces.

**Who did it.** An answer or message from a plugin is stored as yours, with the plugin's id and name beside
it. More than 20 places in the daemon ask "was this the operator?", including a database trigger. A new
kind of actor would mean changing all of them, and a missed one could record a plan approval and then
ignore it. Storing the name beside your answer needs none of them changed.

## Making a plugin

| Command | What it does |
| --- | --- |
| `mctl plugin new <folder>` | Writes a working starter with a board, types and a short guide |
| `mctl plugin preview <folder>` | Opens it in a browser with sample data, reloading on every edit. It needs no approval, because it cannot reach your Mission Control |
| `mctl plugin check <folder>` | Reports every problem that would stop it installing. Agents and the marketplace use the same check |
| `mctl plugin add <folder or link>` | Adds it to Mission Control, waiting for your approval |

With these, an agent can build and test a plugin on its own, and you approve the result. The author
guide goes in `docs/plugins.md`.

## Build order

Each phase can merge on its own and stays behind the switch. The details are in
[phased-plan.md](phased-plan.md).

| Phase | What it delivers | Needs |
| --- | --- | --- |
| 1. Install and approve | The switch, `plugin.json`, folder installs, the approval click with the app's own daemon, **Settings > Plugins**, `mctl plugin check` and `add` | |
| 2. Show a page | The sealed frame, the message channel, live data, skins, shortcuts, health checks, a page in the navigation | 1 |
| 3. Git links, updates and the background service | Git installs, update notices, Go back, Load changes, approval while the background service runs | 2 |
| 4. Let plugins act | The operations, names on every change, Recent activity, limits, the five protected actions, background work | 2 |
| 5. Boards and conversation windows | Both replacements, the pickers in Display, conversation reading | 2 |
| 6. Author tools and your board | `mctl plugin new` and `preview`, the author guide, and the first real plugin, in `jordan7265/mission-control-plugins`. It starts from the built-in board's columns with a simpler card for you to reshape. Fixes to the API that building it shows we need | 3, 4 and 5 |

Until phase 6 is done, the docs call API version 1 a preview.

**Needed before phase 6:** a repository at `jordan7265/mission-control-plugins`, created with a README. It
does not exist yet. Make it public if other people should be able to install from it.

At the end of phase 6, the developer asks you whether plugins should get a "what's new" card.

## How we will know it works

- **Unit tests:** manifests, unsafe files, changed fingerprints, ticket reuse and expiry, each
  operation's mapping and refusals, the saved copy of API version 1, upgrades of an existing database.
- **Browser tests:** install, approve, open, use, update, go back, break, turn off and remove a small
  test plugin. Every new screen gets one.
- **Desktop app tests:** every row of [What I tested](#what-i-tested), and an approval against a
  running background service.
- **The real test:** you use your own board for daily work, with the built-in board one setting away.

The first release is done when a person who has never seen this repository can make a board from the
guide, install it from a Git link, approve it, use it all day, update it, and remove it.

## Later releases

Outline only. Each needs its own plan.

**Second release**

- **Marketplace.** The plugin repository, wherever it lives by then, holds our own plugins and a list. Each entry in the list
  pins one version of someone else's plugin to an exact commit and fingerprint. A new entry or version
  is a pull request: automatic checks run, then a person approves it. Mission Control shows the list
  in **Settings > Plugins**, and refuses files that do not match. Removing an entry stops new installs
  and does nothing to installed copies. Orca keeps its own plugins in one repository and lists
  community ones separately, unreviewed; ours is one repository and all reviewed.
- **A whole UI.** A plugin can fill the window. A small Mission Control button always stays visible,
  and the app menu gets an item to return to the built-in UI.

**After that, in no fixed order**

- Merging pull requests from a plugin.
- Web access through the daemon, to sites a plugin lists and you see before approving.
- The five protected actions with the background service, using the same signed ticket.
- Extra panels inside a session, and themes.
- Skills, Personas, MCP servers and task shapers from the same plugin folder.
- A full-access kind, with its own approval window.
- Background work that continues after you quit the app.

## What cannot be changed later

Everything else can be revised. These few cannot, once people have made plugins:

- the section name `io.github.teamupstart.mission-control`;
- the meaning of `"access": "isolated"`;
- the names and meanings in API version 1, once phase 6 makes it final;
- how a plugin is identified: the GitHub repository number and the subfolder. The plugin repository can
  move by GitHub transfer, but its folders cannot be renamed.

Full access stays possible because plugins talk to Mission Control only through messages. The same
messages would work for a plugin running outside the frame.

## Sources

- The two scout reports: "How Orca and Front run plugin catalogs and registration" and "What a Mission
  Control plugin system could look like". The second proposed sharing skills, Personas and task
  shapers only. Your first answers replaced that with plugins that change the interface.
- [Agent Plugins specification 1.1.0](https://agent-plugins.org/specification).
- [Orca's own plugins](https://github.com/stablyai/orca-plugins) and its
  [community list](https://github.com/stablyai/orca-community-plugins).
