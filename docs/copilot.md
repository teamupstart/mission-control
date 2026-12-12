# Copilot

Copilot is Mission Control's built-in guide: an agent that answers "how do I" questions about
Mission Control and cites the docs it answers from. It is being built in phases behind the
`copilot` preview flag; the plan is in [`docs/plans/copilot/`](plans/copilot/plan.md).

The first phase shipped the knowledge Copilot reads and the two tools it looks things up with. The
second runs Copilot as an always-on resident that Mission Control starts and keeps running: see
[Lifecycle and cost](#lifecycle-and-cost). The third gives it a conversation surface of its own,
the Copilot console: see [The console](#the-console).

## Knowledge pack

Copilot's knowledge is generated from Mission Control's own docs and code, so it cannot drift from
the build it describes. `npm run copilot-knowledge` writes two outputs:

- **The digest**, `src/server/copilot/knowledge.generated.ts`. It exports `COPILOT_DIGEST`, the
  text Copilot loads with its standing instructions, and `COPILOT_DIGEST_HASH`, its sha256. The
  file is committed. The app version is not in it, so a release version bump never makes it stale.
- **The docs index**, `dist/copilot/docs-index.json`. It holds every `docs/*.md` file split at its
  headings, one entry per heading keyed `docs/<file>.md#<anchor>`. It is about 3.6 MB, too large
  for a prompt, so Copilot reads it through its tools. `npm run build` writes it, because `docs/` is
  not in the packaged app, and `npm run smoke` fails without it.

### What the digest holds

[`copilot/manifest.json`](../copilot/manifest.json) lists the digest's sections in order. Each
section has a title, a token budget and one source:

| Source | What it renders |
| --- | --- |
| `{ "doc": "docs/<file>.md", "anchors": [...] }` | Those sections of the doc, subsections included. An anchor written `{ "anchor": "...", "intro": true }` takes only the text before its first subsection. With no anchors, the whole file. |
| `{ "doc": ..., "anchors": [...], "outline": true }` | The titles and keys of each listed section's subsections, as an index to read later. The troubleshooting symptoms use it. |
| `{ "registry": "keyboard" }` | Every shortcut in `ACTIONS`, with its shipped default key. |
| `{ "registry": "flags" }` | Every flag in `FEATURE_FLAGS`, with its label, stage and description. |
| `{ "registry": "settings" }` | One line per Settings category and its `#/settings/<id>` route. |
| `{ "registry": "residents" }` | Each built-in resident, its model, loop and spend cap. |
| `{ "registry": "routes" }` | Each dashboard page's hash route and what the page is for. |
| `{ "registry": "docs" }` | Each `docs/*.md` file and its title. |
| `{ "recipes": "copilot/recipes" }` | The recipes, in filename order. |

Registries are rendered sorted, so the same code always produces the same bytes. The generator
selects; it never writes content of its own, apart from one line introducing each registry.

[`copilot/rules.md`](../copilot/rules.md) holds Copilot's own rules: cite the docs, look things up
when the digest is not enough, say plainly when Mission Control does not do something, and leave
watching and steering other sessions to Sidekick.

### Recipes

`copilot/recipes/*.md` holds 30 to 50 short "how do I" recipes. Each is a `# ` title, numbered
steps, and a last line citing the docs it rests on:

```markdown
# How do I turn on voice?

1. Open **Settings > Feature flags** and switch **Voice addressing** on.
2. Open **Settings > Setup > Voice** for microphone access and the speech model.

Source: docs/voice.md#turning-voice-on
```

A `Source:` line may cite several sections, separated by commas. Every citation must name a heading
that exists, by the same anchor rule as the CI link check (`scripts/doc-anchors.mjs`), or the
generator fails.

### The cap

The digest may be at most **45,000 estimated tokens**. The generator warns above 40,000 and fails
above 45,000, and it fails any section over its own budget, so one growing doc cannot crowd out the
others. The estimate is `ceil(bytes / 3)`, chosen so the cap holds in real tokens: a docs fixture
measured once with Claude's tokenizer came to 2,761 tokens, about 3.02 bytes a token, and three
bytes a token estimates it at 2,779. The test pins the divisor against that one measurement and
fails if the estimate would undercount it. It cannot notice the tokenizer changing, so measure
again if that is in doubt. Tests never call a tokenizer service.

### Keeping it fresh

`test/copilot-knowledge.test.ts` renders the digest again and compares it with the committed
module, so `npm test` fails when any source has changed without regenerating. It also fails when a
recipe cites an anchor that no longer exists, when a section is over its budget, and when the whole
is over the cap.

After editing a doc the manifest names, a recipe, `copilot/rules.md`, a keyboard action, a feature
flag, a Settings category, a built-in resident or a dashboard route, run:

```sh
npm run copilot-knowledge
```

and commit `src/server/copilot/knowledge.generated.ts`. When a section outgrows its budget, choose
a smaller anchor (or an `intro`) rather than raising the budget past the cap.

## Looking things up

Two read-only Mission MCP tools answer from the docs index of the build the daemon is running:

| Tool | Route | What it returns |
| --- | --- | --- |
| `copilot_search_docs({ query, limit? })` | `POST /mcp/copilot/docs/search` | Up to eight sections, best first, each with its title, `docs/<file>.md#<anchor>` key and a 300-character excerpt |
| `copilot_read_doc({ path, anchor, page? })` | `POST /mcp/copilot/docs/read` | One section with its subsections, in pages of at most 6,000 estimated tokens, with the page count |

Search is local lexical ranking (BM25 over each heading's own text, with the heading and file name
weighted higher). It uses no embeddings and no network. A read names a section by the path and
anchor of its key; anything that is not a key in the index, a `../` path included, is refused with
404.

Both routes answer 404 while the `copilot` flag is off, and 403 unless the caller is a live session
Mission Control registered, identified by its signed credential. While the index file is missing
they answer 503. Only Copilot's own live session may call them: any other caller is refused with
403.

## The console

With the `copilot` flag on, a **Copilot** tab sits on the bottom edge of every page, above the
voice status line when that line is shown. Press **Shift+C** (rebindable in Settings > Keyboard),
click the tab, choose **Ask Copilot** in the palette, or say "focus Copilot" to open the console.
Opening it puts the caret in its message box; **Esc** closes it and puts focus back where it was.
The tab counts the replies that arrived while the console was closed.

The console is mounted once, outside the page you are on, so moving between pages keeps it open
with its conversation where you left it. It is a region named **Copilot** with:

- **A header:** a grab handle, the model Copilot runs on, what it has spent of its cap, the size
  buttons, **Dock left** or **Dock bottom**, a menu with **Settings** (Copilot's resident profile)
  and **Restart**, and close.
- **A body:** Copilot's live conversation and its message box. While no run is live it shows what
  Mission Control is doing instead: **Starting**, **Restarting**, or why it stopped, with
  **Try again**. **Restart** and **Try again** both call `POST /api/copilot/restart`, the
  supervisor's operator restart, which only a dashboard window may call.

**Sizes.** Docked at the bottom, the console is **Peek** (a 44px bar with the first line of
Copilot's latest reply and a message box, which the page makes room for), **Half** (40% of the
window, over the page) or **Tall** (85%). Drag the grab handle, or focus it and use the arrow
keys, to set any height in 5% steps; below 20% it folds to Peek. Docked on the left it runs the
window's height beside the page, 380px wide by default and resizable from 300 to 600px. A window
narrower than 900px draws the left dock at the bottom, and one narrower than 760px draws a
full-width sheet with Peek and Tall only, with the model and spend in the menu. Size, side, width
and whether it is open are saved in the UI config, so a reload or another window opens it the same
way.

**Beside other surfaces.** The console sits above the page and below popovers, toasts, dialogs,
voice cards and the live voice transcript. Docked at the bottom, its lowest edge is the top of the
voice status line, and the floating voice button moves onto the left of its header. Docked on the
left, it ends above the floating voice button, and an open Residents drawer stays on the right.

**First run.** Until you send Copilot a message, the body shows a fixed greeting, a one-line note
on what Copilot can see, and three starter questions. The greeting costs nothing; a starter is sent
as your message. Once you have spoken in a run, every window remembers it, so a long conversation
never falls back to the greeting. A message Mission Control could not deliver stays in its box with
a notice, and the greeting stays until one gets through.

**Ask Copilot.** The palette's **Ask Copilot** row opens the console and sends the query as your
message. While Copilot is starting, restarting or stopped there is no conversation to send it to,
so the console says the question was not sent instead.

**Reaching it by voice.** "Copilot, how do I ..." sends the words to Copilot like any other name
on the roster, and "focus Copilot" opens the console on the page you are on instead of moving to
the fleet. See [Focus a session by voice](voice.md#focus-a-session-by-voice).

## Showing you around

Copilot's answers can link to screens: a link such as `#/settings/voice` opens that screen in
this window and leaves the console open. A Settings link may name one setting,
`#/settings/<category>?anchor=<category>/<setting>`, which scrolls to it and flashes it the way
Settings search does. The anchor is dropped from the address once it is taken.

When you ask it to show you something ("show me", "where is", "take me to"), Copilot calls
`copilot_show({ route?, target?, tour? })` (`POST /mcp/copilot/show`). The Copilot Persona
(`personas/copilot.md`) tells it to. The tool only moves your own dashboard view; it never
creates, changes or dispatches anything.

The fields:

| Field | What the dashboard does |
| --- | --- |
| `route` | Opens a `#/` screen |
| `target` | Opens the target's screen and points at it with a small card: one of `dispatch-button`, `line`, `board`, `settings-button`, `residents-button`, `residents-list`, `library`, `run-filters`, `setup-checks` or `trust-matrix`, or `settings:<anchor>` for one Settings control |
| `tour` | Starts a guided tour: `see-work`, `library`, `workflows`, `setup` or `residents` |

The card says what Copilot is pointing at and hides on a click or **Dismiss**. The tool returns
what happened, so Copilot can tell you. A target or tour Mission Control does not know is refused,
and an element that is not on the screen after the move is reported as not found; either way the
console shows "Copilot couldn't find that on this screen." With no dashboard window open, the call
returns that nothing was shown.

**Never on a wake.** A daily wake may only suggest. Mission Control records whether the turn
Copilot is in started with your message or with a wake, and refuses `copilot_show` on a wake turn
with `copilot_wake_cannot_act`. A message you send during a wake makes the rest of that turn
yours. A turn with no recorded origin counts as a wake, so the refusal fails closed.

## Lifecycle and cost

With the `copilot` flag on, the daemon starts Copilot when it starts. Copilot is a **system
resident**: a built-in resident profile, `builtin:copilot`, that Mission Control runs for you. It
runs Claude Code with Sonnet 5.5 at medium effort, with no repository, and stays out of the
Residents drawer, the dock, Dispatch and the Board. It appears in its own **Copilot** section at
the top of the Residents page. See [Copilot, the system resident](residents.md#copilot-the-system-resident).

- **One run at a time.** The database holds at most one live Copilot run, whichever path tries to
  start a second.
- **Relaunch.** When its run ends, Mission Control launches it again a minute later. A launch that
  fails, or a run that ends within five minutes of starting, counts as a failure. The next attempt
  waits five minutes after the first failure and fifteen after the second. After the third failure
  in a row it stops and records why, which the Copilot section shows. Saving a change on that
  page, or restarting Mission Control, starts it again.
- **Restart on change.** Saving a customization, or **Reset to defaults**, writes a new revision.
  A save that names a Persona, MCP server or harness Copilot could not launch with is refused,
  and nothing is stored. Two editors cannot overwrite each other: a save from a page opened before
  the last one is refused, even when that last save matched the defaults.
  Copilot restarts on it when it is next idle. So does an upgrade that changes its settings, its
  knowledge digest, its Persona or the Mission Control version: the daemon notes a hash of the
  digest, version and Persona each run launched with.
- **Flag off.** Turning `copilot` off stops relaunching and ends the live run when it is next idle.
  Nothing is shown while it is off.

**Tools.** Copilot's Mission MCP tools are a fixed list: the two lookup tools above, task,
schedule, workflow and plan reads, `mission_settings` find and get, `schedule_next_iteration`, and
`copilot_show`, which moves only your dashboard view (see [Showing you around](#showing-you-around)). The daemon refuses any other Mission MCP call from Copilot's session
with `copilot_tool_not_allowed`, so it cannot change your settings, start work or message other
sessions. Its own Mission MCP server enforces the same list before anything reaches the daemon: it
offers only those tools, refuses any other call, and sends no request until the session's
credential is readable, so no call can arrive unidentified. Its launch and every resume
pre-approve those tools, so none waits on a permission answer when Mission Control does not set a
permission mode at dispatch. It has no connectors or other MCP servers.

It also has none of its harness's built-in tools: no shell, no file reads or edits, no web fetches,
no subagents and no skills. Its Agent SDK launch, and every resume of it, removes them from the
model rather than denying them when called. Only a harness that can withhold them runs Copilot, so
its harness picker offers Claude Code alone and the daemon refuses an override naming another. For
the same reason it has no [model fallback](residents.md#model-fallback-preview): a fallback runs on
another harness, so its editor draws no fallback row and the daemon refuses an override naming one.
Its conversation never continues in a terminal, where those tools would come back.

**Cost.** Each launch runs one opening turn with the knowledge digest in its standing
instructions, which is most of the tokens a launch spends. Copilot then wakes once a day for a
check-in that is told to answer in one line without calling a tool. Its spend cap is **$10 per
rolling 24 hours**; at the cap it pauses until spend leaves the window.
