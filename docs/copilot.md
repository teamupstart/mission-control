# Copilot

Copilot is Mission Control's built-in guide: an agent that answers "how do I" questions about
Mission Control and cites the docs it answers from. It is on by default, behind the `copilot`
flag: see [On by default](#on-by-default). It was built in phases; the plan is in
[`docs/plans/copilot/`](plans/copilot/plan.md).

The first phase shipped the knowledge Copilot reads and the two tools it looks things up with. The
second runs Copilot as an always-on resident that Mission Control starts and keeps running: see
[Lifecycle and cost](#lifecycle-and-cost). The third gives it a conversation surface of its own,
the Copilot console: see [The console](#the-console). The fourth lets it remember what you have
learned and suggest the next thing: see [Memory](#memory), [Tips](#tips) and
[The daily wake](#the-daily-wake). The fifth lets it act when you ask, change its own settings, use
a connector once you allow it, hand ongoing work to Sidekick and fall back to another model: see
[Acting for you](#acting-for-you), [Changing its own settings](#changing-its-own-settings),
[Connectors](#connectors), [Copilot and Sidekick](#copilot-and-sidekick),
[Model fallback](#model-fallback) and [Answer quality](#answer-quality).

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

1. Voice addressing is on by default. If it was switched off, open **Settings > Feature flags > Advanced** and switch **Voice addressing** on.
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
On Fleet, the [Work streams rail](work-streams.md#fleet-switcher-and-filtering) keeps its bottom controls
above the tab.

The console is mounted once, outside the page you are on, so moving between pages keeps it open
with its conversation where you left it. It is a region named **Copilot** with:

- **A header:** a grab handle, the model Copilot runs on, what it has spent of its cap, its
  [teaching level](#teaching-level), the size buttons, **Dock left** or **Dock bottom**, a menu,
  and close. The menu holds **What Copilot knows about you** (see [Memory](#memory)), **Quiet
  mode**, **Daily wake**, the **Teaching level** choices, **Settings** (Copilot's resident
  profile) and **Restart**.
- **A tip card**, above the conversation while a [tip](#tips) waits. It shares one strip with
  the **Connectors off** banner (see [Connectors](#connectors)) and, while no conversation is
  drawn, a refused turn's notice. The strip takes at most 45% of the console, never so much that a
  refused turn's notice and the message box lose their room, and scrolls within that, so the
  message box stays in view and usable whatever stands above it.
- **A body:** Copilot's live conversation and its message box. While no run is live it shows what
  Mission Control is doing instead: **Starting**, **Restarting**, or why it stopped, with
  **Try again**. **Restart** and **Try again** both call `POST /api/copilot/restart`, the
  supervisor's operator restart, which only a dashboard window may call. During a turn,
  **Restart** asks you to wait and leaves Copilot working. Choose **Restart** again when
  the turn finishes. The console does not queue the request.

**Sizes.** Docked at the bottom, the console is **Peek** (a 44px bar with the first line of
Copilot's latest reply and a message box), **Half** (40% of the window) or **Tall** (85%). Drag
the grab handle, or focus it and use the arrow keys, to set any height in 5% steps; below 20% it
folds to Peek. At every bottom-docked size the page makes room: it ends at the console's top edge
and scrolls within what is left, so at Tall only a thin strip of page remains. Docked on the left it runs the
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
on what Copilot can see and what it spends, one on what it remembers, and three starter questions.
The greeting itself is fixed text and costs nothing, though Copilot's launch has already run its
opening turn (see [On by default](#on-by-default)); a starter is sent as your message. Once you have spoken in a run, every window remembers it, so a long conversation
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
Copilot is in started with your message or with a wake, and refuses `copilot_show` and
`spoken_reply` on a wake turn with `copilot_wake_cannot_act`, so a wake never moves your screen or
speaks. A message you send during a wake makes the rest of that turn
yours. A turn with no recorded origin counts as a wake, so the refusal fails closed.

## Memory

Copilot keeps a small, structured **learner record** of what it has taught you and what you have
used, so it does not explain the same thing twice and can suggest the next thing. The record is
`copilot-learner.json` in Copilot's durable state folder, written only by the daemon, atomically,
and validated on every read and write. It holds:

- **Lessons:** a topic Copilot taught, whether you went on to use it, and a short evidence note of
  at most 120 characters, never the text of a message.
- **Tips:** each [tip](#tips) rule's latest tip and what happened to it.
- **Feature use:** first and last seen times and a count for each feature Copilot teaches, such
  as dispatching, queueing in the backlog, binding a Workflow, a scout, a resident, voice, call
  signs, a preview flag, the command palette, a shortcut, or opening the inbox from the keyboard.
  Most come from records Mission Control already keeps; the last three come from the dashboard.
- **Preferences** you told Copilot, such as shorter answers.

Copilot reads the record with `copilot_get_learner` and writes one entry at a time with
`copilot_record_learning`. A lesson is not taught again while it is waiting to land. When a
lesson's feature-use counter appears within 14 days, it is marked learned. After 14 days without
that sign Copilot may offer it once more, and never a third time. A new record starts from what
Mission Control already shows, so someone who has used it for months is not told how to dispatch.

**What Copilot knows about you**, in the console's menu, lists the lessons, tips and preferences in
plain words. **Forget** on a row removes that one entry. **Reset Copilot's memory** asks first,
then ends Copilot's conversation, clears its state folder (the record, its notes and its
auto-memory) and starts it again; its settings are kept. **Reset state** on the Residents page does
the same. A record that cannot be read is treated as empty, logged once, left untouched, and shown
as **Memory needs repair** until you reset it.

What Copilot remembers about you stays on this machine, and leaves it only inside the prompts
Copilot sends its model provider. None of it reaches telemetry.

### Teaching level

Copilot explains at one of four levels: **Beginner**, **Intermediate**, **Advanced** or **Expert**.
The header shows the level, and the menu's **Teaching level** pins one or returns to
**Automatic**, which derives it from your [achievements](achievements.md) level: Newcomer and Solo
are Beginner, Squad is Intermediate, Fleet is Advanced, and Orchestrator and Maestro are Expert. With achievements
off it is Beginner. The level also paces tips: Advanced halves their rate, and Expert hears only
what is new in this release.

### Your progress

`copilot_get_achievements` lets Copilot read your achievements level, unlocks and ladders, to judge
what to suggest. It is the one exception to agents never seeing achievements: only Copilot's own
session may call it, no other agent's Mission Control server offers it, and it is refused while
the `achievements` flag or your achievements switch in Settings is off.

## Tips

Mission Control raises a tip when a fixed rule fires on its own records. No model decides when a
tip appears. The rules, in order:

| Rule | Fires when | Lands when you |
| --- | --- | --- |
| `first-dispatch` | You have never dispatched a task | Dispatch one |
| `backlog-unused` | You dispatched three tasks and never queued one | Queue a task in the backlog |
| `inbox-waiting` | A question has waited over half an hour | Open the inbox from the keyboard |
| `voice-available` | This Mac can run voice and it is off | Turn voice on |
| `call-signs` | Voice is on and three running sessions have no call sign | Set a call sign |
| `workflow-none` | Five pull requests shipped without a Workflow | Bind a Workflow |
| `scout-unused` | You have dispatched, and never run a scout | Run a scout |
| `residents-none` | You have dispatched, and never launched a resident | Launch one |
| `shortcuts` | A week of activity with no shortcut in the last week | Use a shortcut |
| `palette` | You have dispatched, and never opened the command palette | Open it |
| `preview-new` | A preview flag new in this release is still off | Turn one on |
| `spend-near-cap` | A resident paused on its spend cap | |

A waiting tip lights a dot on the Copilot tab and shows as a card at the top of the console:

- **Show me** sends the tip's question to Copilot.
- **Not now** hides it until the next tip.
- **Don't suggest this** retires the rule; it never fires again.

A tip whose feature you then use within 14 days is marked learned and never comes back. A tip that
did not land may come back once, at least 14 days later.

**Limits.** The daemon enforces them, whatever Copilot is told:

- At most one tip waits at a time. A waiting tip that stops being true (the question was
  answered, the resident resumed) leaves the console on its own.
- At most two a day, at least four hours apart. The `tips.perDay` setting lowers it to one. A
  rule you told Copilot you already know, before any tip raised it, does not count.
- **Quiet mode** in the menu stops tips, and a tip already waiting leaves the console. Turning the
  daily wake off does both too.

## The daily wake

Once a day, Copilot wakes on its own. If a tip is waiting, it reads
your learner record and progress and rewrites the tip into one suggestion that fits you, at most 280
characters (`copilot_record_learning` with `pendingTip`). It never creates a tip: only the rules
do. A wake may only suggest. It cannot record lessons or preferences, move your screen, speak, or
act, and when no tip is waiting it ends at once.

- **Active hours** are off by default. If enabled, the initial schedule is 09:00 to 18:00 on
  weekdays in the daemon's time zone. A wake outside the chosen hours waits for the next active
  time. A message from you is never held. Existing explicit schedule overrides are preserved.
- **Wake time.** `dailyWake.time` (`HH:MM`) moves the wake to that time each day, at least six hours
  after Copilot's last turn.
- **Daily wake** in the menu turns the wake off, which also stops tips. It is the resident's loop
  switch, so changing it restarts Copilot on the new revision. Quiet mode, the wake time and the
  teaching level apply at once, without a restart.

## Acting for you

When you ask, Copilot does it, with no confirmation step: it can create, update, dispatch, cancel
and delete tasks, create [work streams](work-streams.md#agents-mcp-and-mission_settings) and move tasks between them,
create, edit, pause, resume and archive recurring missions, change settings with
`mission_settings` set, file questions to your inbox with `request_input`, withdraw its own filed
questions with `withdraw_question`, post reports and report a product issue. It edits a mission
with `update_schedule`, the Missions page's own edit, and
cancels one by archiving it, so its history is kept and you can unarchive it; only you can delete
one, on the Missions page. If you say "delete the
old scout task", it deletes it. Every call it makes is in its conversation, and what it creates is
recorded as created by Copilot, as for any session.

- **Settings still need Trust.** `mission_settings` set is refused until **Settings > Trust** allows
  agents to change settings, which only a click in the dashboard can turn on. Copilot tells you
  where the switch is when a write is refused.
- **A daily wake never acts.** Mission Control records whether each Copilot turn began with your
  message or with a wake. On a wake turn it refuses every act tool, `update_copilot_settings`,
  `copilot_show` and `spoken_reply` with `copilot_wake_cannot_act`, whatever the wake's prompt says,
  and a wake can never reach a connector (see [Connectors](#connectors)). A wake can only suggest
  (see [The daily wake](#the-daily-wake)).
- **No session control, ever.** Copilot never messages, steers, reads or controls other sessions:
  those tools are not in its list, and the daemon refuses them with `copilot_tool_not_allowed`.
  The supervisor launches it, never a desktop click, so it never holds a session-control grant.

## Changing its own settings

Tell Copilot to stop waking, wake at another time, go quiet, show one tip a day, treat you as an
expert or keep other hours, and it changes that itself with `update_copilot_settings`. It can
change four groups and nothing else:

| Group | Fields |
|---|---|
| `dailyWake` | `enabled`, and `time` (`HH:MM`, or null for no chosen time) |
| `tips` | `enabled` (off is Quiet mode), and `perDay` (1 or 2) |
| `teachingLevel` | `automatic`, `beginner`, `intermediate`, `advanced` or `expert` |
| `activeHours` | `enabled`, `days` (0 is Sunday), `start`, `end` and `timeZone` |

The change is saved as an override on Copilot's profile, the same as an edit on the Residents
page, and Copilot then restarts on its new profile when the turn that asked ends. The restart
completes the old conversation without asking, which stays readable, and starts a new one seeded
from Copilot's memory. Copilot cannot change its model, spend cap, connectors or instructions: any
other key is refused, and those stay yours to edit in its profile. A wake turn cannot call it.

## Connectors

On Claude Code, Copilot defaults to [all native sources](residents.md#all-native-sources),
including plugin servers and claude.ai connectors. Under **Residents → Copilot → MCP servers**,
choose **Pinned at launch** with inheritance off and no servers selected for Mission Control
alone. Existing selections and explicit source overrides survive upgrades.

Copilot's own Mission Control tools are always in its prompt. By default a connector's tools are
listed by name only, and Copilot loads the definition of the one it needs through tool search when
it needs it, so a large connector set costs little until it is used. Two kinds of connector tool
are sent whole on every request instead: every tool of a server whose own configuration sets
`alwaysLoad: true`, and any tool a server marks always-load itself, as some claude.ai connectors do
for their search tool. A connector loaded either way is under the same rules as any other, below.

If those always-load tools would not fit the model's context window, Copilot starts with Mission
Control's tools only, for that launch, rather than answering "Prompt is too long" on every turn.
Before its first turn Mission Control measures the request through Claude Code's own breakdown.
On a Claude Code that cannot report one, it uses its documented estimate instead, and connectors
whose tools that estimate cannot size, or that are still connecting, count as not fitting. When it
would not fit, Copilot's console shows a **Connectors off** banner and header chip, and
its Residents page section says **Running with Mission Control's tools only, for this run**, each
naming the size, the largest connectors and the fix: pin a smaller set under **Residents → Copilot
→ MCP servers**, or turn off `alwaysLoad` in those servers' own configuration, then restart
Copilot. The banner's **Open Copilot settings** opens that page. A relaunch the same start makes,
such as after a login recovery, keeps Mission Control's tools only; the next launch, a **Restart**,
or a restore after Mission Control restarts measures the full set again. The banner stays for the whole launch, whatever its turns do. A turn a provider still refuses as too long is explained in plain words on every
refusal, on the console beside the message box and in the inbox. Folded to **Peek**, which draws
neither notice in full, the header carries a chip for each, so a refused turn is never hidden behind
**Connectors off**. See
[When a launch would not fit](residents.md#when-a-launch-would-not-fit).

Before its first call to a connector, Copilot asks you once through
the inbox whether it may use it and what for. When you agree, it records the grant in its learner
record and does not ask again. Grants are listed under **Connectors you allowed** in What Copilot
knows about you, where **Forget** removes one, so Copilot asks again next time.

Asking first rests on Copilot's Persona, with the same trust model as Sidekick's notes: the grant
is visible and revocable, but the daemon does not check it before a call. What the daemon does
enforce is that **a daily wake never reaches a connector**, by a different mechanism on each model.
A connector's calls go from Copilot's harness straight to its server, so the Mission MCP gate never
sees them.

- **On Claude Code**, Copilot's Agent SDK launch asks Mission Control before each tool call, and on
  a wake turn every call to a tool that is not Mission Control's own is refused before it is made,
  tool search included, so a wake cannot load a connector either.
- **On its Codex [fallback](#model-fallback)**, Codex has no such check before a call, so nothing is
  refused at call time. Instead Copilot runs with no connectors at all, on every turn, and the
  Codex tools that reach outside its sandbox are switched off.

The fallback reason explains why connectors are unavailable. Returning to Claude Code loads
its current native sources again. Mission Control saves selected custom servers, or the whole
set in pinned mode, separately for return, including when Copilot starts directly on Codex.
Those definitions and secrets never go to Codex. A missing snapshot, missing credential or
conflict with a native server blocks the return. Review the MCP settings and restart Copilot
to pick up edits to the saved set.

## Copilot and Sidekick

Copilot answers once and does what you ask. Anything ongoing is Sidekick's:

| You ask | Copilot |
|---|---|
| "What's running? What's stuck in the backlog?" | Answers once, from its read tools |
| "Schedule this", "Change that setting", "Dispatch the top backlog item" | Does it |
| "Keep an eye on X", "Tell session Y to...", "Follow up tomorrow" | Explains that this is Sidekick's job |

When Copilot hands something to Sidekick, the console's footer offers **Open Sidekick** while
Sidekick is running, and **Launch Sidekick** when it is not. Launch Sidekick is the dashboard's own
Launch, so your click gives Sidekick its session-control grant; when Sidekick has no default
repository, Dispatch opens in Resident mode for you to choose one. Copilot never launches Sidekick
itself.

## Model fallback

Copilot uses the [built-in resident fallback default](residents.md#built-in-residents).
With **Resident model fallback** on, as it is by default, Copilot can also start on Codex when
Claude Code is unavailable at launch, including when it is missing or signed out. Switch the flag
off under **Settings > Feature flags > Advanced** to keep Copilot on Claude Code only.

During a handoff, the replacement starts on the same profile revision. Copilot retains its
live slot until the replacement succeeds. A failed move leaves the original available with
the unanswered message. A successful move hands the message to the new session and closes
the old one. Copilot returns to Claude Code at its next wake once Claude is usable again.

While Copilot runs on its fallback, the console's model chip reads **GPT-6.1 Terra (fallback)**, its
tooltip names the reason, and the collapsed tab carries the same words. When Copilot cannot run at
all, its tab reads **Paused** and the console names the reason with a link to **Settings > Setup**:

- **No harness can run it.** Before every launch the supervisor checks Claude Code, and Codex too
  while Resident model fallback is on, as it is by default, with the same checks a launch makes
  (installed, then signed in). If neither can run it, nothing is launched, no task is created and
  no failure is counted. The console reads **Copilot is paused** with the reason, such as "Claude
  Code not installed, and its fallback Codex not installed".
  It checks again every 15 minutes, whenever Setup checks the machine, on **Try again**, and when
  a flag changes, and launches as soon as one can. Codex counts as signed out only when
  `codex login status` says "Not logged in"; a timeout or any other answer lets the launch go
  ahead. The check covers only installed and signed in, so a launch it lets through can still be
  refused, for example when a managed Codex configuration keeps web search on, which the
  fallback refuses. Such a launch counts as a failure, and three in a row pause Copilot as below.
- **It failed three times in a row.** See [Lifecycle and cost](#lifecycle-and-cost).

Codex cannot remove its built-in tools the way Claude Code does, so on its fallback Copilot runs
inside a read-only sandbox instead. Its shell and other tools stay available to it there, but they
cannot write files or reach the network, so they cannot reach the daemon. Its thread starts
`read-only` with approvals set to `never`, so no command can be approved out of the sandbox, and
the launch is refused unless Codex reports a read-only sandbox with no network. Its Mission MCP
tools are the same fixed list, it has no connectors, and its conversation never continues in a
terminal. A shell can still read files, which a Copilot on Claude Code cannot do.

The private Codex configuration excludes the user’s MCP tables, including approvals saved
in Setup. On launch and resume Mission Control sets and checks per-tool approvals for the
restricted Mission Control server only. This lets `create_task`, `spoken_reply` and
`request_input` reach the daemon on your turns. The daemon still checks the signed caller,
the requested action and the wake restriction. Changing the native source mode does not grant
these approvals.

Codex tools that reach outside the sandbox by their own design start switched off, whatever your
Codex configuration says: apps, plugins, the browser, computer use, local automation, sub-agents
and web search. The launch is refused unless Codex reports every one of them off. If one starts
anyway, on any turn, Mission Control stops Copilot's session at once and counts the move as a
failed launch. A daily wake on the fallback can therefore act only through Mission Control's own
tools, which refuse every act on a wake.

## Answer quality

A set of 32 real "how do I" questions and four traps guards Copilot's answers, in
`test/fixtures/copilot-eval.json`. Each row has the answer the docs give and the doc section it
cites; each trap is something Mission Control does not do, and its expected answer says so.

- **In CI**, `test/copilot-eval.test.ts` checks the set's structure only: every cited
  `path#anchor` resolves in the docs index, every row has an expected answer and a citation, and
  every trap's expected answer is a stated negative. No model is called.
- **By hand**, `scripts/copilot-eval.ts` asks a running Copilot each question and scores the
  answers. It spends model tokens, so it runs only with the operator's approval and never in CI.
  It passes when at least 90% of the answers are correct and every answer cites a doc anchor.
  The plan made a passing run the condition for proposing default-on. The operator promoted
  Copilot to default-on in 2.6.0 before a by-hand run was recorded; the run is still owed.

Acting and refusals are not in the set: the authorization tests and the `copilot-acting` spec cover
them.

## On by default

`copilot` is a `default-on` flag. An installation that never chose gets Copilot on upgrade, with no
Settings change, and one that switched it off keeps it off. Its switch, **Copilot**, is under
**Advanced** in **Settings > Feature flags**; Copilot itself can never switch it off. A **What's
new** card announces it.

What an untouched installation sees and spends:

- **The tab** appears on the bottom edge of every page, with the free first-run greeting until the
  person sends a message (see [The console](#the-console)).
- **Tokens before the person opens Copilot.** The daemon starts Copilot when it starts, whether or
  not a dashboard is open, so each daemon start runs one opening turn (about $0.19 at the plan's
  figures), including after an upgrade. The [daily wake](#the-daily-wake) then runs one short turn a day, even with no tip
  waiting. The spend cap is $10 per rolling 24 hours. **Daily wake** in the console menu turns the
  wake off; the flag turns everything off.
- **No Claude Code.** When Claude Code is missing or signed out, Copilot pauses with the reason
  and launches nothing, unless Codex is installed and not reported signed out. Then it tries
  Codex, with no setting change, because Resident model fallback is on by default; that launch
  runs on your Codex account (see [Model fallback](#model-fallback)). A
  Codex launch can still be refused after that check, for example by a managed configuration that
  keeps web search on; it then counts as a failed launch, and Copilot pauses with the reason after
  three. It never retries in a loop.
- **Acting** still needs the person's own message: a wake turn can only suggest, settings writes
  still need **Settings > Trust**, and Copilot never holds `read_sessions`, `control_session` or
  any other session-control tool (see [Acting for you](#acting-for-you)).
- **Headless mode and the background service.** Copilot runs in the daemon, so it starts, and
  spends its opening turn, with a daemon that has no dashboard window open. Its console is a
  dashboard surface, and the [Mission Control pane](headless-mode.md#the-mission-control-pane)'s
  Residents tab leaves it out, as the dashboard's drawer, dock and Board do.
- **Linux.** The supervisor, the console and the tools are the same. Only the voice tip differs: it
  is offered on Apple silicon Macs alone, where voice runs.

## Lifecycle and cost

With the `copilot` flag on, the daemon starts Copilot when it starts. Copilot is a **system
resident**: a built-in resident profile, `builtin:copilot`, that Mission Control runs for you. It
runs Claude Code on the latest Sonnet (`sonnet`) at medium effort, with no repository, and stays out of the
Residents drawer, the dock, Dispatch and the Board. It appears in its own **Copilot** section at
the top of the Residents page. See [Copilot, the system resident](residents.md#copilot-the-system-resident).

- **One run at a time.** The database holds at most one live Copilot run, whichever path tries to
  start a second.
- **Relaunch.** When its run ends, Mission Control launches it again a minute later. A launch that
  fails, or a run that ends within five minutes of starting, counts as a failure. A launch that
  started with Mission Control's tools only because its connectors would not fit is not a failure
  (see [Connectors](#connectors)). The next attempt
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
- **Restarting Mission Control** starts a fresh Copilot conversation even when those inputs
  are unchanged. Mission Control waits for the previous conversation to become idle, then
  completes its task and closes its session. The replacement waits for the previous
  runtime to stop. If another task takes ownership of that session, it keeps the session
  open and Copilot starts fresh. Startup also closes idle sessions left behind by earlier Copilot
  restarts when the same episode still owns the session and has no newer or pending work.
- **Flag off.** Turning `copilot` off stops relaunching and ends the live run when it is next idle.
  Nothing is shown while it is off.

**Tools.** Copilot's Mission MCP tools are a fixed list: the two lookup tools above, task,
schedule, workflow and plan reads, `mission_settings` find and get, `schedule_next_iteration`,
`copilot_show`, which moves only your dashboard view (see [Showing you around](#showing-you-around)),
its memory tools `copilot_get_learner`, `copilot_record_learning` and `copilot_get_achievements`
(see [Memory](#memory)), `spoken_reply`, to answer you by voice, `update_copilot_settings` (see
[Changing its own settings](#changing-its-own-settings)), and the act tools in
[Acting for you](#acting-for-you). The daemon refuses any other Mission MCP call from Copilot's
session with `copilot_tool_not_allowed`, so it cannot read, message or control other sessions,
publish plans or drive workflows. Its own Mission MCP server enforces the same list before anything reaches the daemon: it
offers only those tools, refuses any other call, and sends no request until the session's
credential is readable, so no call can arrive unidentified. Its launch and every resume
pre-approve those tools, so none waits on a permission answer when Mission Control does not set a
permission mode at dispatch. Claude Code loads native connectors by default. A
wake never calls one (see [Connectors](#connectors)).

On Claude Code it also has none of its harness's built-in tools but one: no shell, no file reads or
edits, no web fetches, no subagents and no skills. Its Agent SDK launch, and every resume of it,
removes them from the model rather than denying them when called. The one it keeps is tool search
(`ToolSearch`), which only loads tool definitions: without it Claude Code sends every connector's
full definition on every request, and an install with many connectors overflows the context window
before Copilot can answer (see [Connectors](#connectors)). Only a harness that can withhold them
runs Copilot's primary, so its harness picker offers Claude Code alone and the daemon refuses an
override naming another. Its fallback runs on Codex inside a read-only sandbox instead (see
[Model fallback](#model-fallback)). For
the same reason you cannot set its [model fallback](residents.md#model-fallback): its editor
draws no fallback row and the daemon refuses an override naming one. The fallback it ships with is
described in [Model fallback](#model-fallback).
Its conversation never continues in a terminal, where those tools would come back.

**Pasted screenshots.** On Claude Code, Copilot cannot open a file, so a screenshot is never handed to
it as a path. Pasting or dropping an image into its composer uploads the file to the daemon, and sending
delivers it as native image content beside your words: the message carries the daemon's upload ids,
the daemon resolves each to a file it issued (an unknown, expired or path-shaped id refuses the whole
send) and the Claude Code driver encodes it as an image block. The `Read` restriction is unchanged.
An image you attach to a queued message stays with it: **Edit** puts the words and the screenshot
chips back in the composer, and the queued row reads "1 screenshot attached" until it is sent. A message
carries at most eight images, and the composer says so when a ninth is pasted or dropped. A screenshot
whose upload has expired (uploads are kept for a week) comes back as an unavailable chip, with your
words intact. Send waits until each recalled screenshot is confirmed and until an unavailable one is
removed (then attach it again if you still want it). Only a successful check from the daemon
counts, so a failed or unanswered check leaves the chip unavailable. When a harness takes no images at all, the composer shows a
reason on paste and attaches nothing. A Gemini (Antigravity) session is treated as taking images; if its
agent declines them in its handshake, the message is refused at delivery and stays queued with that
reason on the row, so **Edit** can remove the screenshot and keep the words.

If you press **Edit** and the daemon's acknowledgement is lost, the composer cannot tell whether the
queued row was removed. It restores your words and the screenshot from the row it holds and warns you
to confirm the queued copy has disappeared before sending, because a send while the original is still
queued delivers the message twice. This is the same for a message without a screenshot.

How an image reaches a session is one harness capability, `imageInput`, per runtime
(`imageInputFor` in `src/shared/harness-capabilities.ts`):

| Value | Meaning | Used by |
| --- | --- | --- |
| `blocks` | The driver sends the pixels as native image content, so the agent needs no file access | Claude Code, Pi and Gemini sessions on the Agent SDK |
| `path` | The image's absolute path goes into the prompt for the agent to open with its own file tools | Claude Code and Codex terminal sessions, Codex SDK sessions, Pi terminal sessions, and Factory Droid SDK sessions |
| `none` | The harness takes neither, and the composer refuses the image with a visible reason instead of attaching it | Gemini and Factory Droid terminal sessions |

Copilot's Codex fallback runs in a read-only sandbox that can read files, so it receives the path.

**Cost.** Each launch runs one opening turn with the knowledge digest in its standing
instructions, which is most of the tokens a launch spends. Copilot then wakes once a day, subject to any enabled active hours, for
the check-in described in [The daily wake](#the-daily-wake): a few tool calls and a one-line
answer, or nothing at all when no tip is waiting. Its spend cap is **$10 per
rolling 24 hours**; at the cap it pauses until spend leaves the window.
