# Residents

A **resident** is a long-running agent with a standing role. You author a **resident profile**
once - an optional Persona, instructions, a harness, model and effort, and a default repository with
any repositories attached beside it - and
launch it from **Dispatch > Resident**. It runs as an ordinary session in the Agent SDK, keeps its
role through compaction and restarts, and ends only when you choose **Complete & close**.

This page describes profiles, launch, [residents across several repositories](#attaching-more-than-one-repository),
the persistent wake loop and its [active hours](#active-hours), [on-call residents](#on-call-residents) whose loop is off, repository-free residents,
[instruction changes a resident proposes](#changing-instructions-from-the-conversation) and its
retro, skill sources, session control, MCP servers and their dashboard controls. Skill selection remains a later phase of
[the residents plan](plans/persistent-agent-profiles/plan.md).

## Resident profiles

Open **Residents** from the ⌘K palette, with **Shift+A**, from **Manage residents** in the
[Residents dock](#the-residents-dock), or from **Edit profile** in Dispatch's Resident mode. The page lists your live profiles beside an editor.

| Section | What it decides | Default |
|---|---|---|
| Identity | The name (unique among live profiles), an optional description, and, with the **Voice addressing** flag on, an optional [reference name](voice.md#reference-names) and, with **Spoken inbox announcements** also on, the speaker voice | required |
| Mode | **Keeps working on a loop** or **Wakes only when I talk to it**; see [On-call residents](#on-call-residents) | wakes only when you talk to it, for a new profile |
| Persona | The Library Persona whose guidance becomes the resident's standing role | none |
| Board presence | The marker color, its label, and **Pin to top of column** | first color, label from the name, pinned |
| Instructions | Markdown added after the Persona's guidance; without a Persona, the whole role | empty |
| Harness, model and effort | Claude Code or Codex; the model and effort the harness offers | Claude Code, harness defaults |
| Workspace | The repository Dispatch pre-fills, and any repositories **+ Add another repo** attaches beside it | none |
| Loop and guardrails | Loop prompt, cadence, requested-delay bounds, rolling caps and compaction. On call, the card is titled **Compaction** and shows only the threshold and focus | 5 minutes; 1 to 60 minute requests; 200 iterations and $20 per 24 hours; compact at 70% |
| Active hours | The days and hours the loop may wake the resident; see [Active hours](#active-hours). Hidden on call | off: always awake |
| MCP servers | A pinned set or [all native sources](#all-native-sources), plus any selected [custom servers](#custom-mcp-servers) | all native sources, no custom servers selected |
| Authority | **Control other sessions**: whether a desktop Launch click gives the run [session control](#session-control) | off |

Each section is a card. When the editor has room, the cards form two columns: identity, Persona,
instructions and MCP servers on the wide left, with board presence, the runtime, the workspace,
authority and the profile's durable state beside them, **Mode** across the full width under
identity and Persona, and **Loop and guardrails** across the
full width between the two bands, its six limits as tiles beside the loop prompt. A narrow
editor stacks the cards in the order of the table. **Board presence** previews the board card
the next launch draws: its glow, its label chip, its name and model, and, while pinned, its place
above the cards around it. Granting **Control other sessions** marks its row in the attention
color.

A profile needs a Persona, profile instructions, or both: one with neither has no role and is
refused on save and at launch. Leave the Persona at **No Persona** to run a resident on its
profile instructions alone. The Persona dropdown also ends in **Create a new Persona**, which
opens a blank Persona in the Library.

With the headless-mode preview on, `mctl resident create` writes a new profile from a terminal and takes the same defaults and checks; see [mctl resident create](cli.md#mctl-resident-create). `mctl resident start` launches one and `mctl resident ls` lists the roster with live status; see [mctl resident start](cli.md#mctl-resident-start) and [mctl resident ls](cli.md#mctl-resident-ls).

Every save writes a new, immutable **revision**, compare-and-set on the revision the editor
opened, so two windows cannot overwrite each other silently. **Archive** removes a profile from
the list and from Dispatch and frees its name; nothing is deleted.

**Edits apply at the next launch.** A launch pins the profile's current revision, and a running
resident reads its settings only from that pinned revision. Editing the profile, or the Persona
it names, never changes a resident that is already running.

The one exception is the **reference name**: what you say to address the resident by
[voice](voice.md#reference-names), in place of its profile name. It is a spoken name rather than a
launch setting, so it applies as soon as it is saved, also to a running resident: Settings > Voice
lists it at once, and with the inbox naming rule on, cards name the resident by it. With the
preview off, a saved reference name is kept but names nothing. Its field
checks the name as you type, with the same warnings and meter as a session's call sign, and never
blocks a save. Cleared, it is saved blank, which means none.

The **speaker voice** (with the **Voice addressing** and **Spoken inbox announcements** flags
on, as they are by default) is the voice the resident uses for direct answers, work acknowledgments and inbox announcements. Choose from the
ten built-in Mission Control voices F1 to F5 and M1 to M5. A change applies at the next launch.
A running resident keeps the voice it launched with. A profile with no choice shows **Assigned**
and uses a voice drawn once at random for that profile. The **Mute** box beside the voice picker
immediately silences direct answers, work acknowledgments and inbox announcements across all runs of the resident.
Messages are still delivered and inbox items are still filed while muted. For eligibility, see
[Direct spoken answers](voice.md#direct-spoken-answers-preview) and
[Spoken inbox announcements](voice.md#spoken-inbox-announcements-preview).

Pi is not offered: residents run on Claude Code, Codex and, while the `gemini-integration`
[feature flag](feature-flags.md) (on by default) is on, Gemini (Antigravity). A profile can only be saved for a
harness with an Agent SDK driver, and a Gemini profile cannot be saved or launched while the flag
is off.

A Gemini resident runs on Google's Antigravity CLI (`agy acp`), the only Gemini runtime. It has
a [pinned MCP set](#what-a-run-starts) only, with no all-native-sources mode, and compaction
before wakes (agy has no native backstop Mission Control can set). A dollar cap requires a model
with a published Google Standard rate and a confirmed API-key or Vertex login. A model without
a rate, such as Claude through Antigravity, cannot be saved with a cap. On a Google login,
[turns use quota](sessions.md#what-a-managed-gemini-session-does-differently) and have no
dollar estimate. Use an iteration cap instead. A primary loop with a dollar cap pauses when
its spend cannot be measured.

## Built-in residents

Mission Control installs these optional profiles. Choose **Launch** to start one.

| Resident | What it does |
|---|---|
| Agent Shepherd | Watches the backlog, running tasks, and open pull requests, and unblocks stuck work. It removes dependencies on work that already shipped, grants repair rounds while a workflow still finds real bugs, and keeps reviewers within the task's original intent. On each iteration it checks open pull requests for merge conflicts and unresolved comments, prompts the responsible sessions without repeating prompts for work already underway, and tells you through `request_input` when a pull request has no session to prompt. Decisions only a human can make go to you through `request_input`. Its default voice reference name is **Shepherd**. It runs Claude Code on the latest Sonnet (`sonnet`) at extra-high effort, uses [all native sources](#all-native-sources) by default, and **Control other sessions** is on |
| Bug Fix Inspector | Helps improve Mission Control over time by checking recent logs, sessions, and workflows for bugs affecting users. Its default voice reference name is **Bugfix**. It runs Claude Code on the latest Sonnet (`sonnet`) at extra-high effort, waits 45 minutes between automatic passes, and has a $20 spend cap per rolling 24 hours. A desktop Launch click grants read-only access to other sessions and workflows. The grant cannot steer sessions or change their workflows. It resumes inspection from a separate checkpoint for each source after an outage. |
| Sidekick | The project manager on call. Its role is the built-in **Sidekick** Persona, and its own profile instructions ship empty. It knows what work is in progress and what is in the backlog, answers questions about their status, and helps the operator plan and schedule new work. It may run scouts and sub-agents through Mission Control and schedule work when an outcome the operator set needs it. Before it communicates with anyone else on the operator's behalf it asks the operator through `request_input`, and it asks again for ongoing authorization unless that is saved in its notes. Its default voice reference name is **Sidekick**. It runs Claude Code on the latest Sonnet (`sonnet`) at extra-high effort, uses [all native sources](#all-native-sources) by default, runs [on call](#on-call-residents), and **Control other sessions** is on |

Claude profiles can pick a family alias (`fable`, `opus`, `sonnet`, `haiku`, shown as **Sonnet (latest)**, etc.) to follow the latest release automatically, or pin an exact version; built-in Claude residents ship on `sonnet`.

Enable **Settings → Feature flags → Bug Fix Inspector** to list and launch the built-in. Switching the preview off hides it from the catalog and prevents new launches. Existing runs keep their pinned revision. The inspector records missed history that its tools can no longer retrieve, including sessions that ended between snapshots. For known live sessions it pages back through the retained transcript to recover older turns. A desktop Launch grant can return after restart with the same run and conversation. Choose **Off** in the session control menu to revoke it. It checks the configured issue destination for duplicates and repeats the search if the destination changes.

The inspector checks spend before each automatic pass. For example, if a turn starts at $19.50 and costs $1, the run records $20.50 and pauses at the next wake. Resume becomes available when enough spend leaves the rolling window.

Launching the built-in inspector requests drafts for confirmed defects on its first and scheduled passes. It uses `report_product_issue` to preview each public report. Choose **Submit public issue** to publish it to the configured GitHub tracker (default `teamupstart/mission-control`). See [public product issue reporting](security.md#public-product-issue-reporting).

Built-ins appear under **Built-in** in the Residents rail, and in the dock and in Dispatch beside
your own profiles. They are **app data, not your data**. Opening one shows it read-only: Save and
Archive are absent, every field is locked, and a line says why. **Duplicate to edit** opens a new,
unsaved profile named `<name> copy` with the same settings. Your copy is an ordinary profile:
editable, archivable, and never touched by an upgrade. Every saved profile also offers
**Duplicate**.

With **Resident model fallback** on, as it is by default, Sidekick, Agent Shepherd,
Bug Fix Inspector, and [Copilot](copilot.md#model-fallback) can switch to **GPT-6.1 Terra on Codex
at extra-high effort** when Claude reports an account usage or spend limit during a turn. The move
happens only when Codex is installed and signed in and stays within the loop's caps; otherwise the
run stays on Claude and shows "Fallback blocked", as [Model fallback](#model-fallback) describes.
Sidekick, Agent Shepherd, and Bug Fix Inspector require Claude Code
for their initial launch.

Sidekick, Agent Shepherd and Copilot default to [all native sources](#all-native-sources)
whether the fallback flag is on or off. Sidekick and Agent Shepherd load each harness's
own sources and logins. [Copilot's fallback](copilot.md#connectors) is Mission Control only.
Bug Fix Inspector keeps its pinned set. Upgrades leave existing runs on their launch revision
and leave duplicates untouched. Use **Restart on new profile** to adopt updated defaults.
Copilot keeps explicit overrides. If an older server selection or inheritance change omitted
the source mode, Mission Control preserves the mode from the saved profile revision.
Resetting its overrides restores the shipped defaults.
See [Model fallback](#model-fallback) for the sandbox and MCP requirements and how the
resident returns to Claude.

Fresh installs include these defaults. On upgrade, Mission Control adds a new revision to each
built-in whose settings changed. Use **Restart on new profile** to adopt the new revision in an
already running resident. Your own profiles, including saved copies of built-ins, keep their
settings.

Agent Shepherd and Sidekick each ship with a **$40 spend cap per rolling 24 hours**; Sidekick's
applies only to a copy you put on a loop, because an on-call resident has no caps. New custom
profiles default to $20.

Sidekick ships [on call](#on-call-residents): it runs its opening turn and then acts only when
you talk to it. Agent Shepherd and Bug Fix Inspector keep their loop. A Sidekick launched on a
loop before this shipped keeps looping on the revision it pinned until you choose **Restart on
new profile**. **Duplicate to edit** copies the mode, so a copy of Sidekick starts on call too;
choose **Keeps working on a loop** in the copy's **Mode** card to give it a loop.

Like Agent Shepherd, Sidekick needs no feature flag: it is listed and launchable on a fresh
install. Like Agent Shepherd's, its **Control other sessions**
grant is given only by the operator's desktop Launch or Restart click; see
[session control](#session-control). An operator profile for the same role, such as one named
"Project Manager", is untouched and stays listed under **Yours**.

Sidekick's default prompt is the built-in **Sidekick** Persona, which is read-only like every
built-in Persona and listed in **Library → Personas**. The built-in resident names that Persona and
ships with empty profile instructions. **Duplicate to edit** copies the Persona association, so
your copy starts with the Sidekick Persona and empty **Instructions**: whatever you write there is
added after the Persona's guidance. To change the role itself, duplicate the Persona in the
Library and choose your copy in the profile's **Persona** field. A Sidekick that launched before
this change keeps the instructions-only revision it pinned until you choose **Restart on new
profile**. A copy you duplicated from that earlier revision keeps the prompt in its own
instructions, because an upgrade never touches your profiles.
If a Persona of yours already held the name **Sidekick** before the built-in shipped, yours keeps
the name and the built-in resident keeps the built-in Persona: its **Persona** field, and a
duplicate's, reads `Sidekick (Built-in, shadowed by your Persona)`, as workflow pickers do.

A built-in launches like any profile. **Upgrading Mission Control updates it**: when a new build
ships different settings, the daemon writes them as the built-in's next revision at startup. A
resident already running keeps the revision it launched with. Use **Restart on new profile** to
pick up the update. In the desktop app, that Restart click authorizes session control for the
new run when the new profile revision has **Control other sessions** on.

The daemon refuses full profile edits and archives of a built-in.
[Resident loop settings](#resident-loop-settings) (on by default) lets a built-in resident save
its own active hours and wake cadence as overrides on its shipped defaults.
New profiles and renames cannot take a built-in's name. A profile you authored under that name
before it shipped keeps the name and everything in it. Both stay listed: yours under **Yours**,
the built-in under **Built-in**. The dock and Dispatch tag the built-in, and its Launch button
reads `Launch <name> (built-in)`. Neither one hides the other. To run the built-in in place of
your own, launch it, or archive yours once you no longer need it. Built-ins do not count toward the 200
live-profile limit. Settings snapshots do not carry them, and a restore never archives one.

The build includes the [Agent Shepherd instructions](../residents/agent-shepherd.md), the [Bug Fix Inspector instructions](../residents/bug-fix-inspector.md) and the [Sidekick Persona](../personas/sidekick.md). See [`residents/README.md`](../residents/README.md) for how to change or add one.

The **Meet your residents** guided tour walks this page on Agent Shepherd, including the
**Mode** card and what a loop and [on call](#on-call-residents) each mean, then opens the
[Residents drawer](#the-residents-drawer) and points at **Pin**. Start it from **Settings > Help &
tours** or the palette; the startup tour picker announces it once to profiles that predate it.
See [guided tours](ui.md#meet-your-residents).

### Copilot, the system resident

Copilot, Mission Control's built-in guide, is the one **system resident**. It is on by default:
unless **Settings → Feature flags → Advanced → Copilot** is switched off, Mission Control starts
it, relaunches it when its run ends and restarts it on new settings. You never launch it: it is
not in the Residents drawer, the dock, Dispatch, the palette, the Board or the headless pane's
Residents tab. Its lifecycle and cost are in
[Copilot](copilot.md#lifecycle-and-cost).

It has a section of its own, **Copilot**, at the top of the Residents rail. Opening it shows its
settings with a line saying what Mission Control is doing with it, such as running, restarting
when idle, or stopped after three failed launches and why. Unlike the other built-ins you can
change some of its settings:

- **Customizable:** its name, reference name and voice, its instructions, its harness (one that
  can withhold its built-in tools, Claude Code today), model and effort, its mode, cadence, iterations, spend cap and compaction, its active hours, and its MCP
  servers.
- **Fixed:** its Persona and knowledge, its workspace, board presence and authority, and its
  [model fallback](copilot.md#model-fallback). Their cards are shown read-only, and the fallback
  has no row.

**Save** stores only the fields you changed, as overrides on the settings it ships with, and each
changed field is marked **Overridden** on its card. An upgrade updates every field you have not
changed, so a new default model reaches it unless you chose one. Setting a field back to its
shipped value removes that override. **Reset to defaults** removes them all. With
[Resident loop settings](#resident-loop-settings) on, schedule-only saves apply
to Copilot's running session. Other saves that change the profile restart Copilot when it is next idle.

**View state** reads its durable notes like any resident's. Its run is always live while the flag
is on, so **Reset state** does not wait for you to close it: it ends Copilot's current
conversation, stops that run's session, clears the state folder (its notes, its learner record and
its auto-memory) and starts Copilot again, also when launch failures had stopped it. With the flag
off it only clears the folder. Only a dashboard window may reset it. See
[Copilot's memory](copilot.md#memory).

## Launching a resident

**Dispatch > Resident** shows a card per live profile, the repository (pre-filled from the
profile's default), optional **Instructions for this run**, and a read-only summary of what the
launch carries. **Launch resident** starts it; the profile's **Launch** button opens the same
form on that profile.

Like a task dispatch, Dispatch closes as soon as Mission Control accepts the launch and the
resident's task exists, without waiting for its session to start. The resident keeps starting on
its task, and a launch that fails from there stays on the board as a **Did not start** tile in
**Working** with its reason - for example an MCP server that could not connect - and offers
**Launch again**, **Open profile**, **Report bug** and **Dismiss**. Launches of one profile that
fail for the same reason share one tile, and a later successful launch of that profile clears it.
See [when a dispatch does not start](dispatch-and-backlog.md#when-a-dispatch-does-not-start). A launch refused
before its task exists, such as an MCP set that cannot be pinned, keeps Dispatch open with the
reason. If Mission Control answers before the task exists, Dispatch stays open and checks on
that same launch until it does; you can close it, and launching again resumes that launch.

A launch is a task of kind `resident`:

- With a repository it runs in a task worktree. **No repository** creates a private working
  directory for this run under `$MISSION_HOME/residents/runs/<runId>/workspace/`. Both run
  in the **Agent SDK**, whatever the
  harness's configured runtime is. **Continue in terminal** is unavailable for it.
- It uses the profile's harness, model and effort. Per-kind defaults in **Settings > Models** do
  not apply, because the profile already answers them.
- Its opening turn is "Begin your standing task." An [on-call](#on-call-residents) resident's
  opening turn adds that its loop is off. The Persona's guidance (when the profile names
  one), the profile instructions and the run instructions travel as **standing instructions**.
  Mission Control sends [repository standing instructions](skills-and-settings.md) first,
  the preview's **Every Resident** text next (including in residents without a repository),
  and then the resident's role. These sections use the harness's own channel:
  `systemPrompt.append` for Claude Code and developer instructions for Codex. They are recorded
  once at launch, shown under the session's **See standing instructions** control, and replayed on
  resume, so compaction or a daemon restart never loses who the agent is. After a compaction, the
  next wake restates the shared resident instructions and the role in the conversation. On-call
  residents restate them with the next operator message. See
  [Keeping the mission through compaction](#keeping-the-mission-through-compaction).
  To pick up an edit to **Every Resident**, use **Restart resident** in **Resident controls**.
  **Restart on new profile** also picks up the edit when a newer revision is available.
- It has no backlog, dependencies, schedule, autopilot, after-work Workflow or task-kind contract.
  Single agent Dispatch, MCP `create_task`, recurring missions and task sources do not offer it.

### Attaching more than one repository

A resident can work across several repositories in one session, the way a
[multi-repository task](dispatch-and-backlog.md#attaching-more-than-one-repository) does.
**+ Add another repo** under the profile's **Default repository** attaches secondary
repositories to every launch of that profile. Dispatch > Resident pre-fills them under
**Repository**, where you can detach one or attach another for this run alone. Changing the
repository or its attachments in Dispatch makes the whole set your choice for this run; the
profile's default is unchanged.

- The primary repository stays the session's working directory and the task's repository.
  Each attached repository gets its own worktree, and the resident has write access to all of
  them: Claude Code through the Agent SDK's additional directories, Codex through its sandbox
  writable roots. Provisioning is all-or-nothing, as for a task.
- Turn one opens with the repository manifest: where each worktree is, its branch, and the
  instruction to read each repository's own `AGENTS.md` or `CLAUDE.md` and open one pull request
  per repository it changed. Because a compaction summarizes that turn away, the
  [restated wake](#keeping-the-mission-through-compaction) after a compaction repeats the
  manifest after the resident section.
- Attached repositories need a primary. **No repository** detaches them, and a launch or
  profile that names attachments without a primary is refused. A repository named twice, or
  attached as its own primary, is refused too.
- The **Launch** button in the [Residents dock](#the-residents-dock) launches with the
  profile's default repository and its attachments.
- **Restart on new profile** keeps the replaced run's whole repository set. To change which
  repositories a running resident can write to, edit its launch and launch again: a running
  session's write access cannot be widened.

A launch is idempotent. Repeating a request - a second click, or a response lost on the way back
- returns the same resident rather than starting a second one, including when two identical
requests race. Reusing a launch for a different profile, repository or set of run instructions
is refused, as is one that attaches a different set of repositories. An exact repeat is
recognized by the repository path as it was typed, even after that path stops resolving or a
symlink in it is pointed elsewhere; any other spelling is compared by the repository it resolves
to. Attached repositories are recognized the same way: each by its path as typed, and any other
spelling by the repository it resolves to. If a profile is archived while one of its launches is still
unanswered, Dispatch keeps that one launch available to retry exactly.

### When a launch would not fit

Before a resident starts, and again at every resume, Mission Control measures the request it is
about to send against its model's context window: the harness's system prompt, the standing
instructions, the tool definitions sent on every request and the MCP servers' instructions. A
request whose fixed part leaves no room for a conversation would be refused on every turn, so the
resident is not started into that loop.

How it is measured depends on the harness:

| Harness | Source | How accurate |
| --- | --- | --- |
| Claude Code | Claude Code's own breakdown of its request (`getContextUsage`, summary detail), per MCP server, after waiting up to 30 seconds for native servers and claude.ai connectors that are still connecting | An estimate Claude Code counts locally from each part's length, without calling the token-count API, of exactly what it would send. Tool definitions it defers behind tool search are not counted, because they are not sent. A server still connecting after 30 seconds is not in the breakdown, so the start is not taken to fit (see below). When Claude Code cannot report its breakdown, as an older CLI cannot, Mission Control reads it a second time, then falls back to the documented estimate below, with about 13,000 tokens for Claude Code's own system prompt, built-in tools and bundled skills, measured from Claude Code 2.1.346's own breakdown. That fallback counts only what is known to be sent: each named server's 100-token entry, and the names of every connected server's tools from Claude Code's MCP status, its own configuration's included. It does not guess at the rest. The status lists tools without their schemas, and neither it nor the tool list Claude Code reports at start says which tools tool search defers, so the size of any server besides Mission Control's is unknown. A start whose known part is already past the window is refused, or falls back, as any other. Otherwise, if any server besides Mission Control's is connected or still connecting with tools to send, the start is not taken to fit (see below). Only a start with Mission Control's server alone is decided by the estimate |
| Codex | Mission Control's estimate: about 8,000 tokens for Codex's own system prompt and built-in tools, measured from the first turns of local Codex rollouts, plus the standing instructions at three bytes a token, plus 100 tokens for each MCP server the launch names, against the model's known window | A rough estimate. Codex sends no MCP tool definitions up front, only each server's name, so connectors cannot overflow a Codex start. A server Codex loads from its own configuration is not counted, and adds only its entry |
| Gemini | The same estimate, with about 17,500 tokens for agy's own system prompt and built-in tools, measured from a recorded agy 1.5.28 first turn | A rough estimate. agy reaches every MCP tool through its one `call_mcp_tool` tool, so it sends no per-tool definitions either |

On a fresh start, the opening message the first request sends is part of it too, counted at
three bytes a token; Claude Code holds it until the check passes, so a start refused for it never
sends it. On a resume, the resumed conversation is part of the request, and so is the continuation a restore of an interrupted turn sends next. Claude Code's breakdown counts it
directly. For Codex and Gemini, and for Claude Code when it cannot report its breakdown, Mission Control reads the size of the conversation's last request
from the harness's own transcript, which records the tokens it occupied. Whatever that request held
beyond the fixed part it was sent with is the conversation, and today's request is that conversation
beside today's fixed part, so connectors or instructions added since are counted.

The recorded fixed part is a floor. Until a start's turn is answered, the transcript's last request
may have been sent with that start's fixed part or with the one before, and nothing tells which, so
before sending anything a start lowers the record to its own figure when that is smaller and never
raises it. A record with no figure yet stays without one until a turn is answered: the last request
may have been sent with a smaller fixed part than this start's, and a resume with no figure takes
nothing off it. Once a turn it sent is answered, with usage, the record is set to the start's figure
exactly. A turn that failed for any reason, its size, capacity or another error, or one that ended with no usage, sets nothing.
Taking the smaller figure off the last request counts the conversation in full or more, never less:
a restore that sends no turn, or a daemon that stops between sending a request and that turn ending,
can make a resume read high, never low enough to admit one past the window. A session whose start
recorded no fixed part, as before this version, takes nothing off: today's fixed part may be
larger than the one that request was sent with, so the whole request counts as conversation,
which reads high rather than low. The size Mission Control reads is that request plus the
response to it, which the next request carries too: Codex's reading includes it, and for agy and
Claude Code the response's own output tokens are added.

A conversation the transcript records no request for is empty only if it never had a turn
answered. Mission Control marks a session the first time one of its turns is answered with usage.
A resume of a marked session whose transcript cannot be found or read, or gives no size, has an
unknown conversation, not an empty one, and does not resume: its message says so and says to end
the run and launch it again, which starts a new conversation. Copilot is refused the same way,
since dropping its connectors would not shrink the conversation. A refusal for size that also
finds the conversation unreadable says both, since a smaller request alone would not let it
resume. A session never answered, or one from before this version, still counts a missing record
as empty.

The three-bytes-a-token rate is the one Copilot's knowledge pack is budgeted in, measured at 3.02
bytes a token against Claude's tokenizer on dense Markdown. A request fits when the whole of it,
the fixed part and the opening message or resumed conversation, is below the window. The room
Claude Code keeps free for compaction is not counted: a request the model takes is never refused
for it, though one that leaves little room compacts often. Claude Code reports two windows,
the model's and the one its compaction policy uses, and the preflight measures against the larger,
so it never refuses a request the model would take. The one exception is a Claude Code request
it could not measure that carries MCP servers besides Mission Control's: it is treated as not
fitting, so a resident is never let into a loop of refused turns on a guess. Its message states no
size. It says Claude Code did not report the size of the request, names the servers it could not
size with their tool counts, and gives the fix: update Claude Code so it reports the size of its
request, or pin only the servers the resident needs. The cost is that, on a Claude Code too old to
report its breakdown, an ordinary resident with such servers does not start, and Copilot starts
with Mission Control's tools only, until Claude Code is updated or the servers are pinned away.
A server still connecting after the 30-second wait is treated the same way, whatever the
breakdown says, since its tools arrive after the measurement: its message names the server as
still connecting and says to launch again once it has connected, or to pin it away. So is a start
whose MCP status Claude Code did not report when the preflight read it, though the start may carry
servers besides Mission Control's: no server is then known to be connected, so none can be known
to be counted. Its message says the status was not reported and to launch again, or pin the servers.

When it would not fit:

- **Copilot**, the system resident, starts again with Mission Control's tools only, for that start
  and any relaunch the same start makes, such as after a login recovery: no native server, no
  claude.ai connector and no custom server. A restore after Mission Control restarts is a new
  start, measured with the full set again. On Codex
  and Gemini it starts that way from the outset, when the estimate says it fits that way. This is
  tried only when the connectors are what does not fit; a resumed conversation too large on its own
  is refused as it is. Its
  console shows a **Connectors off** banner and header chip, and its section of the Residents page
  says it is running with Mission Control's tools only, both with the cause and the fix, for
  example "Copilot started with Mission Control's tools only: its connectors would not fit in the
  context window (about 1,357,000 tokens against Sonnet 5.5's limit of 1,000,000). Its connectors'
  tool definitions take about 1,350,000 tokens: claude.ai Datadog, claude.ai Vercel and claude.ai
  Slack are the largest." The notice stays for that whole start, beside the explanation of any turn
  a provider later refuses. The next launch, a **Restart** or a relaunch measures the full set again,
  so fixing the configuration is enough. Copilot is how you learn Mission Control and ask what went
  wrong, so it is never left stopped by a connector set it was given by default. It does not count
  as a failed launch. If it does not fit even with Mission Control's tools alone, it does not start
  and that counts as a failure.
- **Any other resident** does not start. Its launch stays on the board as a
  [Did not start](#launching-a-resident) tile whose reason names the same facts, for example
  "Sidekick did not start: its first request would not fit in the context window (...). Its
  connectors' tool definitions take ...: ... are the largest. Under the Sidekick profile's MCP
  servers card, choose Pinned at launch and select only the servers it needs, or turn off
  alwaysLoad in those servers' own configuration so their tools load on demand, then launch it
  again." It is not started without its connectors, because it was launched to do work they may be
  essential to. A resume is refused the same way, with the same reason, rather than reopened into
  the loop.
- **Neither moves to the [model fallback](#model-fallback).** An over-long request is not an
  unavailable or exhausted provider, and the same profile carries the same connectors on the other
  harness.

The fix depends on what is large. Connectors are large when a server sends its tools on every
request: one whose configuration sets `alwaysLoad: true`, or any server while tool search is off
for the harness. Instructions are large when the profile or run instructions are. A resumed
conversation that has itself grown past the window is refused with "Compact the conversation or
start a new one": launching the resident again starts a new conversation.

**After a turn is refused.** If a provider still refuses a turn as too long, in whatever words its
harness uses (Claude Code's `prompt_too_long` and "Prompt is too long", Codex's
`contextWindowExceeded` and "Codex ran out of room in the model's context window", Gemini's "The
input token count ... exceeds the maximum number of tokens allowed", or Pi's own overflow detector),
Mission Control replaces it with a plain explanation on every such turn, not only the first. Claude
Code explains only the first refusal of a conversation and says just "Prompt is too long" after
it, so Mission Control keeps the figures that first refusal gave and the latest measurement, and
names what is large and what to do each time. The explanation is drawn:

- on the session's Board card, under a **Did not fit** label;
- beside the conversation's message box;
- in the inbox, as one [Did not fit](attention-and-alerts.md) row per session, Copilot's included
  (its row opens the Copilot console), replaced by each
  refused turn and removed by the next turn that ends cleanly. A turn that fails for another
  reason, such as the provider being at capacity or any other provider error, shows nothing about
  the size and leaves it, on every harness.

A resident whose turn was refused has its loop paused with the reason "Paused: its last turn did
not fit the model's context window", so a wake is not refused the same way. A message from you
still reaches it, and the first turn that ends cleanly resumes the loop by itself, as the
explanation clears with it; **Resume** does
the same once the cause is fixed.

## Finding a resident

**Settings → Display → Residents → Where residents live** decides where running residents are
drawn. The choice is stored per machine beside **Layout** and applies live.

| Where residents live | What you see |
|---|---|
| **Drawer** (default) | Residents leave the Board columns and the Console rail and live in [the Residents drawer](#the-residents-drawer) on the right edge. While a conversation is open, a resident that needs you is also a row in the **Needs you** rail. A fresh install, and any install that never chose, gets the drawer. |
| **Board and Console** | Residents sit in the Board columns and the Console rail beside every other session, with their marker, and the top bar's **Residents** button opens [the Residents dock](#the-residents-dock). |

Either way a resident opens on the same full detail - Conversation, Work queue, Workflows,
Diff and Files, with the resident band - as the Board drill-in on the Board and in the detail
pane in Console:

- **⌥1…⌥9** open live resident 1 to 9, in the order the drawer and the dock list them (oldest
  launch first), from any page. They match the physical digit key, so they work on macOS, where
  Option+digit types a symbol, and they do nothing while a text field has focus. They cannot be
  rebound, and **⌘1…⌘9** keep numbering only fleet sessions.
- **⌘K** finds a live resident by name or label and opens its detail.
- The **Need you** count, desktop alerts and the chime include a resident that needs you in
  both placements.

In **Board and Console** placement, every mark below comes from the revision the run launched
with: editing the profile's color, label or pin changes the next launch, never a resident that
is already running.

- **Border glow.** Its Board card has a glowing outline in the profile's color, and a label
  chip beside its name - the label you set, up to four characters, or initials from the profile's
  name. `⤒` on the chip means it is pinned. The colored spine on the card's left edge is still
  the session's state, so a resident that needs you still reads amber there. In the Console rail
  the same chip sits before the name, with the color as an edge on the row's right side.
- **Pinned to the top of its column.** A pinned resident sorts first in whichever Board column
  its state puts it in, ahead of free and held sessions, and leads the Console rail the same
  way, whether or not the column is grouped by repository. The arrow keys and the
  <kbd>⌘</kbd>-number shortcuts follow that order. Turn the pin off under **Board presence** and
  a resident takes its place in the column's ordinary order like any other session: by name,
  within its repository's group when **Group by repository** is on.
- **Hiding the marker.** **Settings → Display → Session display → Resident marker** takes the
  glow and chip off cards and rail rows. The pin still applies, and the Console band and the
  dock still name the resident.
- **Resident name beside the call sign.** While voice can hear you (Always-on listening,
  or Push-to-talk waiting for the shortcut or held), a resident with a
  [reference name](voice.md#reference-names) is titled on its Board card by that call sign in
  double quotes. With **Resident names on cards** (`resident-card-names`) on, as it is by default,
  **Settings → Display → Board card → Resident name with call sign** offers two checkboxes
  that also show the profile name on that card. Turn on either, or both. **Subtitle** puts it on a
  muted line under the call sign and makes the card one short line taller. **Expanding chip**
  keeps the card's size: the label chip spells the name out while you point at or focus the card,
  truncating a long name inside the chip so the call sign stays readable, and it needs **Resident
  marker** on to have a chip to expand. Both start unchecked, which shows the call sign alone. A
  card titled by its session name, and one whose call sign is the profile name, show one name
  whatever is checked, so while voice is not listening neither style adds anything; the setting
  says so and its preview card keeps its own title too. Turning the flag off under **Settings → Feature flags → Advanced** hides the checkboxes and the extra name; what was
  checked is kept for when it comes back.

In **Drawer** placement there is no card or rail row for the marker or the pin to act on, so
**Resident marker** and the profile's **Pin to top of column** say they apply only in Board and
Console. The marker's color and label still draw the drawer's cards and the visitor card.

The **Console band** shows in both placements. Opening a resident shows a band under the
Console header: the label chip, the profile name, the Persona if it has one, the revision it
launched from and whether it is pinned. When the profile has been edited since the launch, the
band says **Profile changed since launch** and the new revision. When the resident's revision
turns **Control other sessions** on, the band says **control granted** or **control not
granted**, the latter beside the session control menu. **Profile** opens the profile on the
Residents page.

### The Residents drawer

In **Drawer** placement the top bar's **Residents** button, **Shift+H**, the ⌘K command **Open
the Residents drawer or dock**, and the edge tab on the window's right edge all open a 330px
drawer as a column on the right of Fleet, so the Board or Console narrows beside it. Nothing is
dimmed or covered, and the fleet's keys keep working. Opened from another page, it goes to Fleet
to show it. The keyboard lands on the selected resident's card, or, if that resident has ended,
on the first that needs you or the first listed. Opened before any resident has arrived, the
keyboard moves to the first card when it appears, unless you have pressed a key or clicked
somewhere else in the meantime. **✕**, **Shift+H** or the top-bar button closes it; Escape and a
click elsewhere do not. The edge tab shows ⌂ and the live
count, with no number when nothing is running. It lights in the Board's column colors: the
**Working** color while any resident is working, and the **Needs you** color while any resident
needs you. When both are true, Needs you takes the tab's edge and the ⌂, and Working stays lit as
a second edge around it. The colors come from the current skin. The top-bar button keeps its name
and count.

- **Manage residents.** A row of its own under the drawer's title, above the cards, holds
  **Manage residents**, which opens the Residents page to author, edit and archive profiles.
- **Cards.** One card per live resident, in its marker color, in the order the dock uses. The
  top line holds the chip, the name, a state dot, the resident's **⌥**-number and a fold caret.
  While voice can hear you (Always-on listening, or Push-to-talk waiting for the shortcut or held),
  a configured reference name appears in double quotes as the card title.
  When live residents share a reference name, their drawer and Console entries include the ordinary
  title in parentheses. Board Open buttons announce the same distinction.
  Without a reference name, the card keeps its usual title.
  Under it are tags for the loop's state, iteration and next wake, and any pause or wake
  reason. Every card ends with **Open**, **Run now** and **Pause** or **Resume** - or, for an
  [on-call](#on-call-residents) resident, **Open** and **Talk to it** - and a
  **Control** badge when the resident's revision asks for session control. A **loop** or **on
  call** chip follows the name.
- **Filter.** Fleet's search box matches words across each live card's name, chip, status,
  loop details, latest message, pending questions, controls and inline action alerts. Compressed
  cards are still searchable by their full content. The live count and the Profiles list remain
  available while you search.
- **Working and Needs you.** While a resident is working, its card is edged and lightly tinted
  in the color of the Board's **Working** column; while it needs you, in the color of **Needs
  you**. Both colors come from the current skin, so they match that skin's columns. Otherwise
  the card wears its marker color.
- **Needs you group.** Residents that need you move to the top of the drawer, into a group
  framed in the **Needs you** color under a **Needs you** heading with how many are asking.
  With keycaps on, the heading prints <kbd>e</kbd>. On the Board, this opens the
  [attention inbox](attention-and-alerts.md) when **to answer** is visible. When a resident's
  conversation is open, the inbox starts at that resident's first pending question if one is
  listed. The rest of the residents follow below the group.
  A card keeps its **⌥**-number when it moves into or out of the group, so the numbers never
  shift while an ask is open, and <kbd>↑</kbd>/<kbd>↓</kbd> walk the cards in the order drawn.
- **Compressing a card.** Every card starts open. Clicking a resident's title, or
  <kbd>Space</kbd> on it, compresses the card the way a Board repository group folds: it keeps
  the title, one line of what the resident is doing, which follows its activity as it changes,
  and its controls, and drops the loop tags and any question. Clicking the title again opens
  it. Each card folds on its own, so you can stack more residents in the drawer. A fold lasts
  while the dashboard is open, through closing, reopening and pinning the drawer, and every
  card is open again after a reload.
- **Selection.** <kbd>↑</kbd>/<kbd>↓</kbd> move the selection without opening or compressing
  any card, and <kbd>Enter</kbd> opens the selected resident; a double-click on a title opens
  a resident too.
- **Opening the conversation.** Clicking anywhere in a card between its title and its actions -
  the loop tags, the status lines, or what the resident is asking or last said - opens the
  resident's conversation, as **Open** does. Selecting some of the text does not, and the
  actions keep their own clicks. A compressed card's one status line opens it too. Its latest
  message is clamped to three lines (the line the Console rail prints under its name).
- **What a resident is asking.** Above its actions, an open card shows what the resident is
  asking in place of its latest message: one row per pending review, in the **Needs you**
  color, with its kind as the review modal names it (input, decisions, plan or diff), its
  title and a line on what answering takes, such as a question's options. The card never
  draws the form itself.
  Clicking a row selects the card and opens the review modal on that resident's queue,
  where the question is answered, dismissed or moved to chat. A menu
  the session is parked on is one such row too, and clicking it opens the same review modal,
  which shows the menu's rows as the Conversation tab does, so pressing one answers it. Once
  nothing is left pending, the modal closes and the amber state and the visitor card clear.
- **No reply box.** A card has no free-form reply box.
  To write to a resident, open its conversation and use the Conversation tab's reply box.
- **Footer.** **Profiles** lists every live profile with **Launch** or **Launch…**, with the
  same launch behavior the dock has (see below). The dock and the drawer share one launch
  state, so closing either while a launch is starting never starts a second resident.
  A chevron beside the **Profiles** heading folds the list to its heading, so the live residents
  above get the room, and opens it again. It works from the keyboard with <kbd>Enter</kbd> or
  <kbd>Space</kbd>. The fold lasts while the drawer closes and reopens, and a page reload opens
  the list again.
- **Pin.** Open, the drawer lasts until it is closed or the page reloads: a refresh or a
  restart closes it. **Pin** keeps it open through those too, and changes nothing on screen.
  The pin is stored per machine. **Unpin** leaves the drawer open until the next reload, and
  closing a pinned drawer unpins it.

**Escape returns to the card.** A resident opened from the drawer opens beside it, as the Board
drill-in or the Console detail pane, and the drawer stays on screen with that resident selected.
The Escape that leaves the detail moves focus to that resident's card. A resident opened by
**⌥N** or the palette with the drawer closed leaves the usual way.

**In the Needs you rail while a conversation is open.** While any session's detail is open -
the Board drill-in, or a selected row in Console - every resident that needs you is an ordinary
row in the **Needs you** rail, with its chip, its state and what it is asking, the open resident
included. Opening a resident that needs you drills the Board into a full **Needs you** rail
listing everything asking, so a click or an arrow key moves the conversation from one to the
next. The rows carry no <kbd>⌘</kbd>-number, so the fleet's numbers don't shift as a detail
opens and closes, and they stay in the rail whether or not the drawer is on screen. Escape out of
a resident's detail still moves focus to its drawer card while the drawer is open. A resident
that does not need you never joins the rail. Close the detail and the residents leave the rail
again: for the drawer's **Needs you** group while the drawer is on screen, or for a visitor card
while it is closed.

**Visitor card.** While the drawer is closed and no detail is open, a resident that needs you
shows a visitor card in the Board's **Needs you** column, or among the Console rail's sessions
that need you: a dashed outline in its marker color with the chip, the name and *Resident ·
opens its conversation*. Clicking it, or <kbd>Enter</kbd> on it, opens that resident's
conversation, as **⌥N** does, and leaves the drawer closed. The arrow keys reach it; the
<kbd>⌘</kbd>-numbers skip it, so they don't shift while its ask is open. It disappears while the
drawer is open or pinned, while any detail is open (the resident is a row in the rail then), and
once the resident no longer needs you. In Console, where selecting a row opens it, an arrow key
landing on the visitor card opens the resident's detail.

### The Residents dock

In **Board and Console** placement, **Residents** sits beside **Foreman** in the top bar. While
any resident is running it shows how many; with none running it shows no number. Click it, press
**Shift+H**, or choose **Open the Residents drawer or dock** in the ⌘K palette.

- **Live** shows each running resident as a card in its marker color. The card's top line has
  the chip, the name, the session's state and **Open**, which opens that session. Under it are
  the loop's state, iteration and next wake as tags, any pause or wake reason, and the resident's
  compaction layers. The footer holds **Pause** or **Resume** and **Run now**, or **Talk to it**
  for an [on-call](#on-call-residents) resident, whose mode chip follows its name. A resident whose
  revision asks for session control also shows a **Control** badge at the end of the footer when
  control is granted, or **No control** beside the session control menu when it is not.
- **Profiles** lists every live profile with **Launch**. A profile with a default repository
  launches straight away, with any repositories the profile attaches beside it, through the same launch call as Dispatch; while it starts the row reads
  *starting…*, and closing the dock does not lose it - launching again resumes that same launch,
  in the repository it was sent with even if the profile's default has changed since.
  If it is still starting after a minute, the dock stops waiting and the row reads *still
  starting*; **Launch** then checks on that same launch rather than starting a second resident.
  A profile without a default repository shows **Launch…**, which opens **Dispatch > Resident**
  on it so you can choose one.
- **Manage residents** opens the Residents page.

Escape or a click outside closes the dock. On a narrow window the button drops its word and keeps
the ⌂, plus the live count when there is one, and **Settings → Display → Top bar** can keep it
that way at every width.

## Session control

**Control other sessions**, under **Authority**, is off by default. Turned on, it lets a
resident's run receive the same grant as the
[session control menu](sessions.md#let-a-session-steer-other-sessions), so it can read and steer
your other live sessions. Your desktop click on **Launch resident** in Dispatch,
**Launch** in the Residents dock, or **Restart on new profile** gives
it a grant that lasts for the run and through a restart. The session control menu can still grant
control for one conversation, as it can for any session, and that grant ends at the next restart.

- **For that run only.** The click authorizes exactly that launch of that profile revision. It
  is consumed when the launch starts, cannot be replayed, and expires after 15 seconds. Editing
  the profile afterwards changes the next launch, not this run.
- **Through a restart, for the same conversation.** After Mission Control restarts, the grant
  comes back only if the resident resumes the same conversation in the same working directory,
  on the same work episode and task. A clear or a new conversation ends it, and a new launch of the profile
  needs its own Launch click.
- **Once the session is ready.** The grant is given when the resident's session has its
  conversation. Dispatch closes before that, and the Console band reads **control granted** once
  it is given. If the dock's launch answers before that, the dock says session control is not
  granted yet. If Mission Control
  restarts first, that launch is not granted and needs a new Launch click.
- **Until you turn it off.** Choose **Off** in the session control menu to revoke it. A restart
  does not bring it back.
- **From the terminal, with the flag.** `mctl resident start <profile> --control-sessions` is the
  command-line equivalent of the Launch click. It grants control only when the profile allows it
  and the flag is passed; without the flag the resident starts without control. The run records
  that the CLI granted it. See [mctl resident start](cli.md#mctl-resident-start).
- **Launched anywhere else, it starts without control.** Before you launch from the browser
  dashboard, Dispatch says the launch will not carry control. A desktop app attached to a daemon
  it did not start cannot pass the click on either. Dispatch still closes as soon as that launch
  is accepted, and the resident's Console band reads **control not granted**. A Launch from the
  dock reports *Started without session control*. The
  session control menu in the desktop app can still grant it for that conversation, the way it
  can for any session; that grant ends at the next restart.
- **Asking when a grant is missing.** Every resident eligible for session control (built-in,
  overridden, duplicated, and custom profiles, excluding Copilot and read-only inspection
  profiles such as Bug Fix Inspector) receives standing guidance at launch and on compaction
  restatement directing it to call `request_session_control` rather than `request_input` when it
  needs session control and does not hold the grant, including on harnesses that defer MCP tools.
  Eligible resident launches also pre-approve `request_session_control` so calling it raises the
  inbox Permission card directly. Only the operator's **Accept** click (or the desktop session
  menu) grants control.

The exact rule, and what cannot create a grant, is in [security](security.md#resident-launch-grants).

### Remote Control

**Remote Control on while running**, under **Authority**, is off by default. It is a preview
behind the `remote-control` [feature flag](feature-flags.md). Turned on, every run of the profile
turns on [Remote Control](sessions.md#remote-control) as it starts, so you can reach the resident
from [claude.ai/code](https://claude.ai/code) and the Claude app on your phone. The remote session
is named `<resident name> · <profile>`: the resident's reference name, when it has one, then the
profile's name.

- **Only you turn it on.** Saving a profile with it newly on opens a confirmation, even for a new
  or duplicated profile: anyone signed in to your claude.ai account can open and steer each run,
  and the dialog shows the permission mode runs start in and what a phone user can do in it. With
  live runs it offers **Save only** or **Save and restart**. A live run keeps the revision it
  launched with. The profile routes refuse to turn it on for any caller that is not the
  dashboard's own page, such as an agent, a tool or `mctl`. An edit that keeps it on, or turns it
  off, is an ordinary save. Sessions read it through `mission_settings` as
  `residents.remoteControl.onWhileRunning` and can never change it.
- **Claude Code residents only.** A Codex profile shows it unavailable: "Remote Control is
  available for Claude Code residents only." A run that falls back to a harness without Remote
  Control starts without it. Copilot never offers it.
- **No confirmation per run.** Each run turns it on at launch with no question; the profile save
  was the confirmation.
- **The per-run switch.** Any running resident's session has the same **Remote Control** switch
  as a task session, in its header. Turning it on for one run asks for the usual confirmation.
  Turning it off for a run whose profile turns it on lasts until that run ends; the next run
  follows the profile again.
- **Across restarts.** A daemon restart, a wake or a reopen of the same run reattaches the same
  remote session. **Restart on new profile** and a [model fallback](#model-fallback) move or
  return start a new run in a new conversation. The new run turns Remote Control on when its
  profile does, or when the run it replaces had it on, and first tries to reattach that run's
  remote session so the phone keeps the same link. Once the new run is back on that remote
  session, the replaced session lets go of it without closing it. From the moment the new run
  starts launching until its enable answers, including after that enable times out and may still
  answer late, completing the replaced session leaves the remote session open for the new run. If the CLI refuses to
  reattach, the new run starts a new remote session and shows the "Remote Control moved to a new
  link" notice, and the replaced session keeps its own until it ends.
- **Phone messages.** A message from the phone runs a turn now and is handled exactly like a
  message from the dashboard. On a looping resident it takes precedence over the scheduled wake,
  which waits for the turn and then counts a fresh cadence from its end. A message is never an
  iteration. An on-call resident answers it and stands by again, compacting first if the turn
  ended above the threshold.

### Blocked sessions

A resident with session control can work the [blockers](sessions.md#blocked-sessions) other
sessions record when they wait on someone other than you. `read_sessions` adds a `blocker`
summary (`id`, `kind`, `reason`, `waitingOn`, `referenceUrl`, `startedAt`, `reply`) to every row of
its list and accepts `blocked: true` to list only blocked sessions; reading one session returns
its whole blocker, Markdown details included. `control_session` adds two actions:

- `{"action":"flag_blocker_reply","note":"...","referenceUrl":"..."}` marks a likely answer.
  It does not clear the blocker and sends nothing to the session; the card shows a
  **Reply flagged** pill and nothing else.
- `{"action":"clear_blocker","resolution":"..."}` clears it.

Both actions take an optional `blockerId`. Pass the `id` that `read_sessions` returned: when it
is supplied and the session has since cleared that blocker and reported a different one (even
within the same millisecond), the action is refused with 409 instead of touching the
replacement. A re-report keeps the id. Without `blockerId` the action applies to whatever
blocker stands at that moment, so a resident that omits it can flag or clear a blocker it never
read. The dashboard's Flag reply and Clear blocker always send it.

"Check again" is the ordinary `message` action. The built-in Agent Shepherd flags, then
messages, and never clears a blocker without evidence that its `resumeWhen` condition is met.

### Sessions awaiting a background process

Sessions can declare that they are
[idle on purpose](sessions.md#sessions-awaiting-a-background-process) while a background process
they started finishes. `read_sessions` adds an `awaiting` summary (`id`, `what`, `wakeSource`,
`expectedBy`, `referenceUrl`, `startedAt` and `overdue`) to every row of its list and accepts
`awaiting: true` to list only sessions with a declared wait, overdue ones included; reading one
session returns its whole wait, Markdown details included. `control_session` adds
`{"action":"clear_awaiting","awaitingId":"...","resolution":"..."}`, which ends the wait and
sends the session nothing. `awaitingId` is required: pass the `id` that `read_sessions`
returned, so a wait the session declared again since is refused with 409. Leave a wait inside
its deadline alone: the session resumes on its own, and an overdue one is already back under the
normal stuck-session rules.

### Completing other sessions

A resident with session control can finish another session the way **Complete** does from its
card: `control_session` with `{"action":"complete","outcome":"..."}` records the target's task as
done and closes the session. It takes the dialog's two confirmations, `satisfyDependents` and
`confirmIncompleteScout`, only when set explicitly. See
[Let a session steer other sessions](sessions.md#let-a-session-steer-other-sessions). Without
session control the action is refused like every other `control_session` action.

## Lifecycle

After each completed turn a resident waits for its next wake, or, on call, stands by until you
talk to it. Foreman never completes it
automatically, and it is not invited into resident sessions: a resident launches with Foreman
out of the session, so Foreman writes no Purpose note, queue tick, wrap-up prompt or
pull-request follow-through there. Invite it from the session's Foreman rail if you want it.

Upgrading from a build where residents were invited by default applies this to residents
that are already running, too. A resident you had invited Foreman into explicitly keeps that
invite. One you only restored, by withdrawing Foreman and then inviting it back, does not: that
earlier re-invite went back to the old default rather than recording an invite of its own, so
Foreman is out of that session after the upgrade. Invite it again from the Foreman rail.

A resident ends when you choose **Complete & close** on its session,
or when its session goes away, which settles its task through the ordinary task lifecycle. The
Complete dialog first offers a [retro](#retro-before-completing) that turns your steering into
proposed instruction changes. A
failed launch, or one interrupted by a daemon restart before its session started, is recorded
with its reason and is never relaunched; launch the profile again.

### After an unexpected exit

A resident ships nothing, so Mission Control handles its unexpected exit itself and never asks you
to resume or complete it. This needs **Managed session completion**, on by default. Unexpected
exits include a Mission Control crash, a reboot, macOS ending the agent process, and a restart or
upgrade that could not resume the conversation:

1. **It reopens in place.** Once Mission Control has verified that the old agent process is gone,
   it reopens the same session and conversation. The resident carries on as it does after a clean
   restart. If the old process cannot be verified gone, it keeps checking for one minute.
   A resume held up by something temporary is retried, for up to three starts of Mission Control.
2. **Otherwise it relaunches.** Mission Control launches the profile again, on its current revision
   with the same repositories and run instructions, as
   [Restart on new profile](#the-persistent-loop) does. The old session is completed as
   **Ended without shipping**. A relaunch happens at most once per run. If the new launch fails,
   for example because an MCP server needs you to sign in again, it shows a launch failure with
   **Launch again**.
3. **Otherwise it ends.** If the launch is refused, for example because the profile was archived,
   or the resident exits again after three reopens in ten minutes, its task is completed as
   **Ended without shipping** with the reason. Launch the profile again when you want it back.

Nothing is completed while a reopen or relaunch is pending. A resident that owns a checkout stays
in **Session history** as **Recovering automatically**, so its held checkout and any saved recovery
diff remain visible.

An unexpected end is remembered across restarts. Residents an earlier version left in Session
history with their task still running are recovered, or completed, the first time this version starts.

Only an end nobody asked for is undone. **Kill**, **Complete & close**, hibernating, a terminal
handoff, **Restart on new profile** and a clean quit never are. A relaunched run starts without the
desktop session-control grant, because only your Launch click can give one. A reopened run keeps it.

A run without a repository has no Git worktree, diff, pull request, repository reset or repository group.
The Files panel browses its working directory directly, without Git or managed repository plans.
Listing is capped at 10,000 files and refuses trees exceeding 10,000 directories or 64 nested
levels. Traversal checks a 15-second budget between filesystem operations.
Directory scans run asynchronously against open directory handles and refuse symlinked
boundaries, including directories replaced while a listing is in progress.

The workspace survives daemon restarts while the run is active. When the run ends, Mission removes
that workspace after its session is gone and its SDK runtime has stopped. Failed launches also
remove their directories. Cleanup failures remain recorded and retry, including after restart;
the repository retention clock never applies to these directories. Files saved there are temporary.

## On-call residents

A profile's **Mode** card chooses how the resident works:

- **Keeps working on a loop.** The daemon wakes it on its cadence with the loop prompt, as
  [the persistent loop](#the-persistent-loop) describes. Every profile saved before the mode
  existed is on a loop, and an edit that does not touch the mode keeps it there.
- **Wakes only when I talk to it** (on call). It is still a resident: it launches on its profile,
  keeps its role, durable state, marker and session control, and stays running until you choose
  **Complete & close**. But the daemon never wakes it. It runs its opening turn, then stands by,
  and acts only when you message it, answer one of its questions, or resolve a review it asked
  for. Session-control events reach it as they reach any session. Nothing runs while it stands
  by, so it spends nothing.

A new profile starts on call: the editor's **New** and a profile created through the API that
does not set `loop.enabled` are on call. A settings restore keeps what each profile had. To
change the mode of a profile, choose the other option in its **Mode** card. The mode is pinned
at launch, so a running resident keeps its current mode until it restarts. Saving a
mode change asks first: with no live run the dialog says it applies at the next launch; with live
runs it offers **Save only** or **Save and restart N runs**, which restarts each live run on the
new revision as [Restart on new profile](#the-persistent-loop) does.

An on-call resident:

- **Gets no loop prompt.** No wake is scheduled after a turn, and **Run now** is refused.
  `schedule_next_iteration` is refused with "Your loop is off: you act only when the operator
  messages you". Its standing instructions end with a **Loop off** section that says so and
  overrides any Persona or profile wording about recurring check-ins, so a Persona written for a
  loop needs no edit. The editor's **Mode** card says the same under the choice.
- **Has no guardrails.** The rolling iteration and spend caps and [active hours](#active-hours)
  hold only loop wakes, so they do not apply and the editor hides them, keeping their values for
  a switch back to a loop. Your messages are never held. A model Mission Control cannot price
  is therefore no reason to refuse a save or a launch, as it is for a looping profile with a
  spend cap.
- **Still compacts.** When a turn ends at or above the context threshold, the daemon compacts the
  conversation while it stands by, with the same mission-preserving focus, so your next message
  lands in a compacted conversation. It tries once per turn: a compaction that fails, or that
  leaves context above the threshold, never pauses the resident; its card names the failure and
  the next turn tries again. After a compaction, the standing task is restated ahead of your next
  message, under **Your standing task, restated after compaction**, followed by your own words.
  Only your words are recorded as yours.
- **Comes back standing by after a restart.** Its session is restored as any resident's is,
  including [after an unexpected exit](#after-an-unexpected-exit), and
  nothing is sent, a compaction included, even when its context is above the threshold. A
  compaction a restart interrupted is not repeated and does not pause it. The next turn you start
  may compact as usual.

Every live surface names the mode with a chip beside the resident's name - **loop** or **on
call** - on the Residents rail, Dispatch's profile cards, the drawer and dock cards, and the
Console band. The dock's and drawer's **Profiles** list leaves it off so each row keeps **Launch**
beside the name. Its state reads **standing by** between
turns, **working** while it answers, and **waiting on you** while a review or request it opened
is pending; there is no iteration count or next wake. Its cards, the Board card menu and the band
have no **Pause**, **Resume** or **Run now**. **Talk to it** opens the conversation with the reply
box ready; the Console band's **Talk to it** puts the cursor there. Dispatch's launch summary
reads **on call: acts only when you message it**, or **loop every** and the cadence.

## The persistent loop

The daemon owns every loop turn of a resident on a loop. After a completed turn it waits the pinned profile's cadence,
then sends its loop prompt. The default asks the resident to check what changed, act, and end
with a one-line status. The card, Console band, dock and live-run rows on the Residents page show
its state, cumulative iteration, next wake and the agent's wake reason.

The resident can call `schedule_next_iteration` with `delaySeconds` and an optional `reason`.
The delay is clamped to the profile's minimum and maximum. During a turn, the last new request
wins and its delay starts when the turn completes. It applies once; the following completion
uses the normal cadence unless the agent requests another delay. A late request replaces an
already waiting wake with now plus its delay.

The tool returns a `callId`. Replaying that id returns the original receipt without rescheduling,
even after a newer request or daemon restart. A new id is a new intent. The HTTP call has a
10-second timeout; an unknown outcome says the request may still apply and includes its id for
safe replay. Only a typed refusal or a refused connection proves nothing was recorded.

**Human input has priority.** Queuing a human message cancels the scheduled wake and pending
agent delay. After the human turn, the normal cadence applies unless the agent requests another
delay. An open review, input request or permission dialog holds wakes and shows **waiting on you**.
It preserves the scheduled wake and accepts pacing requests. Answering or dismissing the request
releases the hold automatically once the session is idle. An overdue wake fires once; a completed
turn uses its requested delay or the profile default. Detached review continuations preserve
pending pacing too. Only an operator Pause or a guardrail requires Resume; neither is cleared by
answering a review. Legacy automatic `needs-you` pauses recover on observation using the default
cadence because their old pacing intent was already discarded. Pausing does not interrupt an
already running turn.

With [Ask without stopping](sessions.md#asking-without-stopping), a resident's `request_input`
questions are filed and do not hold its wakes: it keeps iterating on
its cadence while they wait in the attention inbox, and Resume is not refused for them. A question
still waiting inside a call, a plan or diff review, and a permission dialog hold wakes exactly as
above. An answer arrives as a message, which counts as human input and preserves pending pacing.
The loop prompt asks the resident to check whether its earlier questions were answered before it
asks again, and never to repeat a question that is still open. In the Residents drawer, a resident
with a filed question open is listed in the **Needs you** group with its question as an ask row,
while its card keeps the working or idle colour it already wears; the row opens the question, whose
card reads **Still working**. A resident you paused does not wake to act on its questions, so once
it is not mid-turn they read **Stopped, waiting on this answer** everywhere they appear, its drawer
card and the closed drawer's tab turn amber, the inbox lists it with the other stopped sessions,
and **e** reaches it among them. Its questions still never hold it: Resume is not refused for them.

All four surfaces offer **Pause**, **Resume** and **Run now**. Resume starts a fresh cadence;
Run now asks for an immediate idle wake, subject to the same human, compaction and budget checks.
When the resident is busy - a turn in progress, a human message waiting, an open request for
you, or a compaction - Run now queues the iteration instead of refusing. The status reads
**run queued** and the control becomes **Cancel queued run**. Whatever had priority finishes
first; the queued iteration then runs once, on the next idle moment, without waiting for the
cadence. The request is durable across reloads and daemon restarts. Pausing drops it, and Run
now on a paused, busy resident resumes the loop and queues.
With [Resident loop settings](#resident-loop-settings) on, edits to active
hours and the default wake cadence apply to the running resident's next scheduled wake. Launch
settings, such as instructions and permissions, take effect on the next launch.
To apply those settings now, **Restart on new profile** ends the old run, so its session stops waking,
and launches the latest revision in a new conversation. The old task and session stay open, and
Restart ends by opening the Complete dialog for the old session, wherever you clicked it: complete
it there, or cancel to keep it. The old session's Console band also says it was restarted on the
new revision and offers **Open new session** and **Complete & close**, so you decide when the
replaced conversation closes. The offer stays until that task is completed, even if the new
session has since ended or never started, and survives a reload or daemon restart. Restart
preserves the repository choice, including any attached repositories, and run instructions; a repository-free resident receives a fresh
private workspace. New conversation creation ensures every changed launch option takes effect.
If Restart is interrupted, recovery depends on whether it had reserved its replacement yet. Before
the reservation no replacement launch exists, so retrying Restart starts it. After the
reservation, a replacement whose session never started is a failed launch like any other (see
[Lifecycle](#lifecycle)): retrying Restart only reports that failure, so launch the profile again.
Either way the old session's band keeps **Complete & close**.
The replacement conversation does not inherit a session-control grant from the old run.
In the desktop app, the Restart click authorizes a fresh grant through the same path as Launch,
bound to the replacement request and the new profile revision. It grants control only if that
revision has **Control other sessions** on. A browser restart or a desktop app attached to a
daemon it did not start still launches without control; the session control menu can grant it
for that conversation.

### Active hours

The **Active hours** card sits under **Loop and guardrails**. Check **Sleep outside active hours**, pick the days (Monday to Friday to start
with, **Weekdays** and **Every day** as shortcuts), the time it **Wakes at** and **Sleeps at**,
and a time zone. Turning active hours on picks this browser's zone, shown and changeable, so the
clock that governs the windows is always named. A profile saved without a zone, through the API,
follows the Mission Control daemon's zone: the editor names it only as that, and every live-run
surface evaluates it on the daemon's clock even when the dashboard is open in another zone. A week strip draws the awake spans, and a line
under it says whether the resident would be awake now and when its next window opens.

A window opens at its start time on each chosen day. When **Sleeps at** is at or before
**Wakes at**, the window runs past midnight into the next day, so 22:00 to 06:00 is a night
shift and 00:00 to 00:00 is the whole day. Wall-clock times follow the zone through
daylight-saving changes.

Outside its window a resident keeps running: its session, task and conversation stay open and
its loop stays **waiting**. It only sleeps. A wake that falls due, at the cadence or one it asked
for with `schedule_next_iteration`, is held and sent once when the next window opens; no loop
prompt goes out and no compaction runs before it, so it spends no tokens. A window that closes
while a compaction is running sends no wake after it; that wake waits for the next window. Whenever a waiting
resident is outside its window, every live-run surface shows **asleep** with the time its next
wake goes out: the next opening when that wake was held, or the wake's own time when it is
already due inside the next window. While the window is still open, a resident whose next wake
falls after it closes reads as **waiting**, with the time the held wake goes out. Asleep is not paused: nothing
durable changes, it needs no Resume, and the iteration and spend windows are untouched. Your own
messages, **Run now** and the launch's opening turn are never held. A resident launched with
active hours is told them in its standing instructions, so it knows a wake it requests outside
them waits.

On a daylight-saving night that skips the chosen start time, the window opens when the clock
jumps past it, never before: a 02:30 start on a spring-forward night opens at 03:00. A start
time the clocks repeat in autumn opens at its first occurrence.

With [Resident loop settings](#resident-loop-settings) off, a running resident
adopts edited hours on **Restart on new profile**. A draft whose active hours cannot be saved, such as one with no
day chosen, keeps the card on screen with the reason under the editor, and **Save** stays disabled
until a day is chosen or active hours are turned off, so the problem stays reachable and the draft
can still be fixed and saved.

#### Resident loop settings

**Resident loop settings** (`resident-loop-settings`) is on by default (turn it off under **Settings > Feature flags > Advanced**). Grant session settings
access in the desktop app's **Settings > Trust** to let sessions read and edit schedules. In `mission_settings`, use `find` with the
profile name. The label names the profile, and the key `residents.<profile-id>.loopSchedule`
survives renames. Registered sessions can read each available profile. A live resident can write
its own schedule, including on a built-in profile. The tool follows the existing convention that
writes are made at the operator's request after granting desktop Trust consent. No separate
per-write confirmation is required. Built-in self-edits are limited to schedule fields and
survive updates to the shipped defaults. Copilot keeps its existing human-turn restriction and
shipped cadence bounds.

Use `get`, then pass its `version` as `expectedVersion` to `set` with the complete schedule
object. A dashboard edit can make that version stale. If `set` reports a version conflict, call
`get` again.
The value contains `enabled` (whether to sleep outside the window), `days` (Sunday is 0 and
Saturday is 6), `start` and `end` (HH:MM), `timeZone` (an IANA name, or `null` for the daemon's
zone), and `delaySeconds` (60 to 604800). Use an end later than the start for same-day windows,
or matching times for a 24-hour window. The tool can read a saved overnight window. Use the
dashboard to edit one.
To schedule all seven days at four-hour intervals, use `days: [0,1,2,3,4,5,6]` and
`delaySeconds: 14400` with the intended hours. Use `enabled: false` for unrestricted hours.

Saving a custom profile through the dashboard or the tool creates a new profile revision.
Built-in profiles get a new revision when their effective settings change. Active hours and
default cadence apply to running residents when saved. The scheduler recalculates the default
wake from the same turn completion. Explicit pacing and compaction retry deadlines keep their
timing, subject to the current active hours. The loop's on-call switch, guardrails, launch
instructions and permissions keep their launch behavior. Turning the flag off stops new live
edits and keeps schedules already applied to a running resident.

To apply a schedule saved while the flag was off, re-enable it and set the saved
schedule through `mission_settings`. On a built-in profile, reapplying unchanged settings can
catch up a running resident at the existing profile revision.

### Compaction and guardrails

Before a wake at or above the context threshold, the daemon asks the harness to compact and
waits for a measured result below that threshold. Compaction and human turns do not count as
iterations. Missing or invalid context readings pause before a wake until a fresh measurement
is available and you resume. A compaction never sends the loop prompt until it is measured
below the threshold.

A compaction that makes no progress for ten minutes is interrupted, so the harness turn ends
and the session is idle again instead of working indefinitely. A failed compaction (stalled,
ended without a measured boundary, or refused by the harness) is retried after 1, 5 and then
15 minutes; the status names the failure and the next retry. A fourth consecutive failure
pauses with that reason, and Resume starts a fresh set of retries. A measured compaction resets
the count. Two failures pause at once: a compaction that could not be interrupted, because the
session may still be mid-turn, and one that finished above the threshold. A human message that
arrives during a failing compaction keeps precedence, and the next wake compacts again.

The editor and every live-run surface name the active compaction layers:

- **Claude Code:** compaction before wakes is active. The configured native backstop did not
  fire in the Claude Code 2.1.310 probe on 2026-10-30.[^claude-native-backstop-probe] The operator
  approved shipping with manual compaction only, so the native backstop remains unavailable.
  A long turn therefore has no profile-threshold native backstop.
- **Codex:** compaction before wakes and the native backstop are active. The latter is computed
  from the explicit model's context window in Codex's native model catalog. Launch refuses if
  that window is unavailable. The measured native token limit is saved with the SDK session
  and replayed on resume, so a later catalog refresh cannot remove the configured backstop.
  Older sessions without a saved limit must resolve it from the catalog once.
  Codex's compact operation does not accept a focus instruction;
  the focus field is used by Claude and Gemini.
- **Gemini (Antigravity):** compaction before wakes is active; there is no native backstop,
  because agy offers no threshold setting Mission Control may write. The Agent Client Protocol
  has no compaction request, so before a wake the resident is asked for a summary (with the
  focus field), a new `agy acp` process opens a new conversation seeded with that summary, and
  the old process stops with every MCP server it started. The conversation id changes, and the
  resident's note, queue, goal and spend follow it.

#### Keeping the mission through compaction

The standing instructions ride on the harness's own channel, so a compaction never deletes them.
What a compaction does remove is everything in the conversation that pointed at them. The opening
turn is only "Begin your standing task." and every wake says "Continue your standing task", so
once the history is a summary, the most specific thing left is the summary's current work and
next step. A resident that acted on that alone would carry on with the last item in flight
instead of its role. Two things keep it on its role:

- **A mission-preserving focus.** Every compaction the daemon starts is sent with a built-in
  focus that asks the summary to restate the standing task and every instruction, correction or
  decision you gave in the conversation word for word, and to report the latest item only as
  current work. The profile's **Compaction focus** is added after it, never instead of it.
  Claude Code uses the focus; Codex compacts without one.
- **A restated wake.** The first wake after any compaction opens with **Your standing task,
  restated after compaction**: a line saying the summary is context rather than the mission,
  then the run's resident section as its launch composed it (shared resident instructions,
  Persona guidance, profile instructions, run instructions and the durable-state note), then, for a resident with
  [attached repositories](#attaching-more-than-one-repository), the repository manifest, then the
  loop prompt. That covers
  compactions the daemon did not start too: Claude Code's own auto-compact, Codex's native
  backstop, and a `/compact` you typed. Repository standing instructions are not repeated,
  because they are not the resident's role.

The restatement appears once per compaction, as the resident's wake in the conversation. Only a
delivered wake settles it. A wake that was released before sending, or whose delivery is
unconfirmed after a restart, leaves it owed, so the next wake restates it again rather than risk
none. A compaction during the restated wake's own turn owes another. Restart recovery confirms a
restated wake by the exact text it recorded, so it is never resent and never counted twice.

The default rolling 24-hour limits are **200 iterations** and **$20**. Clearing either cap in
the editor disables that cap for new runs. Launch is iteration one only after the session
actually starts. Claims, sent wakes and uncertain deliveries count toward the iteration window;
positively refused sends do not. Rows exactly 24 hours old no longer count. Spend uses Claude's
reported costs and Codex's estimated Standard API costs, including human and maintenance turns
in the same resident conversation. It is a between-turn limit, not an interruption of spend
inside a running turn. Unpriced models cannot retain a spend cap at save or launch, and unpriced
usage pauses a capped run instead of treating it as free. The profile's Model picker marks
unpriced choices as **spend cap unavailable**. Guidance beside Model and **Spend per 24 hours
(USD)** names both ways to recover: select a priced model or use **Clear spend cap**. The form
preserves your model and cap until you change them; clearing a cap disables that guardrail for
future launches only. When Model is **harness default**, a capped profile cannot be saved until
the harness settings load and its price availability is known. Pending or failed reads show
guidance beside both fields; select an explicit priced model or clear the cap to proceed without
that lookup, or reload to retry a failed read. GPT-6.2 Sol and Astra support spend caps using
verified Standard API rates, including cached input, 30-minute cache writes and long-context
rates ([Sol model reference](https://developers.openai.com/api/docs/models/gpt-6.2-sol),
[Astra model reference](https://developers.openai.com/api/docs/models/gpt-6.2-astra)). These are
Standard API-equivalent estimates, not subscription charges or Fast/Ultrafast billing.
GPT-6.3 Astra has verified rates too ([model reference](https://developers.openai.com/api/docs/models/gpt-6.3-astra)).
GPT-6.1 Sol and Terra also have verified Standard API pricing, including cached input,
cache writes and long-context rates ([Sol model reference](https://developers.openai.com/api/docs/models/gpt-6.1-sol),
[Terra model reference](https://developers.openai.com/api/docs/models/gpt-6.1-terra)).
Claude uses harness-reported costs, including for Opus 5.6 and Sonnet 5.6. Its spend-cap
availability includes published models outside the shipped picker list. The standard API rates
below were verified on 2026-12-22 and are in USD per million tokens. [Claude Platform pricing](https://platform.claude.com/docs/en/about-claude/pricing)

| Model | Input | Output | 5-minute cache write | 1-hour cache write | Cache hit |
| --- | ---: | ---: | ---: | ---: | ---: |
| Opus 5.6 | $4 | $20 | $5 | $8 | $0.20 |
| Sonnet 5.6 | $2 | $10 | $2.50 | $4 | $0.10 |

Reaching a cap pauses and appears in the attention inbox. Resume is refused until the rolling
window has room; the refusal names the earliest release time. Editing the profile cannot lift
a live run's pinned cap. Restart on new profile is the explicit way to adopt different settings.

### Restart recovery

The next wake, consumed completion generation, pacing requests and cumulative counters are
durable. A missed wake is rearmed once after SDK restoration. Each delivery is claimed before
sending, with a unique sequence, the native conversation ID when known, and the transcript
offset. After a crash, only a matching full wake turn after that offset in the same native
conversation confirms delivery. The confirming turn is bound when the claim settles, so a
later copy is not labeled as a resident wake. Missing, unreadable or mismatched evidence becomes
**wake delivery unconfirmed**, counts conservatively, and pauses for you; it is never silently resent.

Sent and released delivery rows are retained for seven days. Unresolved claims are reconciled
before pruning, and uncertain deliveries stay until the run ends. Pruning never decreases the
cumulative iteration or reuses a sequence. Pacing receipts remain for the run's lifetime.

## Model fallback

Behind the **Resident model fallback** flag (`resident-model-fallback`), on by default, a profile can
name a second harness, model and effort for its resident to run on when its primary cannot. The
profile editor offers it with the profile's harness, model and effort. The fallback must use a
different harness from the primary. If you switch the primary to the fallback's harness, saving
clears that fallback. A profile saved before fallbacks existed starts without one, and a saved
fallback stays configured while the flag is off. Because the flag is on by default, every saved
fallback applies without a further choice, including the GPT-6.1 Terra on Codex fallback that the
[built-in residents](#built-in-residents) ship with, so a built-in whose Claude account runs out of
usage can continue on your Codex account, when Codex is installed and signed in and the move stays
within the loop's caps. Which residents move, when, and how a move is announced are described in
the [upgrade note](feature-flags.md#five-previews-on-by-default). Turn the flag off
under **Settings → Feature flags → Advanced**; what that does to a run already on its fallback is
described below, after **Returning**.

Two things move a resident to its fallback, and the profile can turn off either:

- **The primary harness is unavailable at launch.** Its executable is not installed, or, for
  Claude Code, `claude auth status` reports it signed out. When the profile's fallback answers
  this trigger, Mission Control launches directly on the fallback harness using its native
  sandbox, permissions and autonomous dispatch mode (with **Auto mode on dispatch** on), and
  posts an informational report in the Inbox noting that command and tool rules (and, in
  **All native sources** mode, connectors, tools, logins and access) may differ from the
  primary. Incompatible MCP selections block launch. Copilot can start on its separately
  enforced read-only fallback.
- **The primary runs out of usage mid-run.** A turn that ends because the account hit its usage
  or spend limit ends the run and launches the same profile revision on the fallback. This includes
  Claude's weekly limit when only its tagged assistant error carries the details, Claude's
  `blocking_limit` for account usage, and Codex's `usageLimitExceeded` and spend limits.
  A prompt that outgrew the model's context window is not a usage
  limit and moves nothing, even when Claude Code closes it as `blocking_limit`; nor does a launch
  the start preflight finds would not fit (see [When a launch would not fit](#when-a-launch-would-not-fit)). The message you
  sent that the exhausted turn never answered is sent again, once, to the new conversation,
  including when that turn ended before the message's delivery was recorded. A late
  delivery must match the outbox turn already sending at exhaustion and the same
  source session, conversation, working directory and work episode. If delivery
  is uncertain after restart, takeover waits for resolution. Marking the message
  sent confirms the original request. Retrying starts a new delivery attempt.
  If a newer request on the original session also exhausts during launch, it
  replaces the earlier request on the pending handoff. If launch or takeover
  fails, the original session keeps the newer unanswered request.
  If the new outbox refuses it, the daemon logs why and keeps the text on the handoff. After
  the initial attempts, it retries in one minute or at the next move check, whichever
  comes first. Each retry verifies the destination again. The resident stays on the
  current harness until the message clears and a later move is eligible.
  As soon as the outbox accepts a newer operator
  message for the replacement, it cancels the pending resend. This applies as soon as
  the task can receive input, even before the daemon finishes recording the replacement
  session and work episode. The cancellation survives a daemon restart. If takeover
  fails, the original session keeps its own unanswered message.

A move ends the run it replaces only once the replacement has launched. The launch path's own
checks run first, then whether the target's harness is installed and signed in, then the loop's
iteration and spend caps for a move to the fallback. When any refuses, the run stays as it was, still waking, with your message in its conversation, and the
daemon logs why. Before checking availability, the daemon saves the unanswered text
on the original run with its conversation, directory and work episode. Reserving the
replacement moves that text in one transaction. A restart before reservation restores
the unanswered state on the original conversation without sending another copy.
If delivery is confirmed after the source changes conversations, directories
or work episodes, the daemon retains the exhausted request with its original
identity. It does not forward that text or replace a newer request.
The run pauses while its replacement launches. If that launch
fails, for example because its task cannot be dispatched, the move resumes the run, its task
stays open, a run whose resume is refused (by its caps, most often) is paused for that reason
as a wake would pause it, and a return that fails lets the wake go ahead on the fallback.
If you pause or resume the original run while the replacement starts, the daemon
cancels takeover and keeps your decision, including across a restart. Both sessions
stay open. The original run keeps its access and its unanswered request for a later
eligible attempt. Only the attempted replacement stops running as a resident.
After a restart, the daemon ends the paused run only after it verifies takeover.
If an older reservation lacks a handoff record, the daemon attempts to resume the
original run under the usual guardrails. It leaves both sessions and their queued
input in place. A later eligible exhaustion or return check can start a fresh
attempt with the original run's current permissions. The older reservation
stays unverified and cannot take over. If it launched, its opening turn and
recorded usage count once toward the chain's rolling limits, even while its
session remains open. If a reserved launch fails or the replacement ends before
takeover, the daemon records that outcome and returns the unanswered request to
the original run in one transaction. A newer pause or resume decision stays in
effect. Startup also recovers requests left on ended attempts by older versions,
without sending another copy. If a new conversation on the original run also
exhausts during launch, a failed or cancelled move keeps the earlier request in
history. Only the newer request can follow a retry after the daemon verifies
the current conversation, working directory and work episode.
If the original run ends independently before takeover, the daemon retires the
attempted residency, including on restart. Its task and session stay open, the
handoff keeps any held text, and no grant transfers.
If a fallback launch fails or takeover is refused, the next eligible exhaustion
can start a fresh attempt. Replaying the old request preserves its result.
Concurrent triggers share one attempt, and each retry checks current access
and the original chain's limits. A replacement that launched but could not
take over still counts toward the chain's iteration and spend caps. Replaying
the same launch does not charge it twice.

A conversation cannot move between harnesses, so a fallback run always starts a new
conversation, as [Restart on new profile](#resident-profiles) does. Its new run pins the replaced run's
revision, keeps its repositories and run instructions, and the replaced task is completed with
the reason. The Persona snapshot travels with it. A fresh task gets its own session, checkout
or private workspace and opening turn. Uncommitted edits, transcript history, per-session
settings and local files do not travel. Use the resident's persistent state for shared notes.
Completion waits for an idle predecessor with no queued work, unanswered reviews (including
snoozed ones) or control request. It records the old session's closure alongside task completion,
even without a worktree. The daemon retries outstanding closures after restart. A pending
handoff keeps the unanswered message until the replacement outbox accepts it.
If a newer request on the same source conversation, directory and work episode
exhausts during launch, takeover carries that request once in place of the
earlier one. Newer input on the replacement still takes precedence.
The queued request stays linked to the handoff across restart. The daemon
checks its destination again before sending and at SDK acceptance.
A scheduled wake while the primary is unavailable does not count as an answer
to a held human request. While the task has no session binding, delivery waits.
If the task switches sessions or the replacement's conversation, working directory
or work episode changes before delivery,
the daemon retains the unsent text on the original handoff. Newer operator
input can proceed without sending the old request to the changed destination.
After restart, the daemon also checks the previous conversation's queue, even
when no live session owns it. A conversation change must be confirmed by the
live session, task binding, work episode and saved SDK session.
The retained text does not block a return to the primary.
If residency ends while the session stays open, the daemon keeps any queued
opening and unanswered request on the original handoff. The session can
continue processing newer operator input. An uncertain delivery still needs
operator confirmation.
If the fallback itself has an unanswered request and its conversation or working
directory changes within the same work episode, the fallback run keeps the
earlier request under its original identity, even if a new request arrives
before the SDK records the change. Return waits for the stored and live
identities to agree. Only the current unanswered request follows the return.

**Fallback blocked.** If a usage limit triggers a move and the move is refused (for example
because **Auto mode on dispatch** is off, the running session was manually switched out of its
autonomous dispatch mode, the fallback harness is not installed or signed in, or the fallback
harness does not support the profile's MCP mode), the resident stays on its primary. Look for
**Fallback blocked** in the dock, drawer or Board. The cause appears when you hover the label,
and an expanded Residents drawer card and the resident's Console band print it directly. The
notice survives a reload and clears when the primary answers an operator turn
or the run ends. The daemon log also records the refusal. A later eligible exhaustion checks
the policy again. A newer request replaces the saved request.

**Access during a move.** When the predecessor has session access, the replacement
starts its driver and checks its identity and permissions before sending any opening
work. Pending reviews or queued work keep the opening on hold. Successful takeover
queues it once ahead of the unanswered request. A cancelled attempt never sends it.
If the replacement task switches sessions, changes working directories or
starts a new work episode in the same conversation before delivery, the daemon
keeps the unsent opening on the original handoff and lets newer messages
proceed once the change is confirmed. Revocation during launch prevents
access from following the move.

A desktop Launch click is consumed only after the launch-time MCP checks pass.
A move in either direction can continue an existing [grant](security.md#resident-launch-grants)
at exactly its live scope. Read-only stays read-only. Menu grants still expire on daemon restart.
Turning access off during the availability check or launch cancels the transfer.
Turning it back on, even at the same scope, cannot authorize that pending move.
A profile alone never authorizes it.
For ordinary moves, enable **Auto mode on dispatch**. Each harness runs under its own native
sandbox, tool rules and autonomous dispatch mode: Claude Code **Auto**, Codex **Approve for me**,
and Gemini **Auto**. A session manually switched out of its autonomous dispatch mode (for example
to `plan` or `readOnly`) is not moved automatically until that mode is restored. After a
successful switch, including launch directly on the fallback or return to the primary, Mission
Control posts an informational report in the Inbox explaining that the resident is using the
destination harness's native sandbox and permissions (and native MCP sources when **All native
sources** is selected) and that command and tool rules may differ from the previous harness. The
report requires no response. If a scheduled wake or availability check cannot return a resident
to its primary because of permissions, the daemon log names the resident, the blocking policy and
how to correct it. The fallback remains available for work and can return at a later eligible
check.

If a replacement changes conversations or work episodes before takeover, its resident
run ends. Its changed conversation stays open and receives neither the predecessor's
authority nor its message. The original resident resumes with its unanswered message,
subject to its normal pause and spend limits. The daemon saves that message on the original
run before resuming it. After restart it recognizes the message only in the same conversation,
directory and work episode. It does not send another copy. An answer or a newer message
retires the saved text.

**MCP compatibility.** With **All native sources (not pinned)**, the fallback and returning
primary each load their own native configuration and saved logins (harnesses without
all-native-sources support, such as Gemini, cannot run an all-native profile and report that
reason if targeted). The Inbox switch report notes that connectors, tools, logins and access
may differ alongside command rules.

With **Pinned at launch**, the daemon resolves selections and inherited global servers
against the primary harness. Later moves in either direction use the running snapshot, even if a
catalog changes. The target gets fresh per-start tickets for the same stdio, HTTP and SSE
servers. A same-named target default cannot replace a server. A pinned server that depends on
a native login or harness-specific options such as tool filters blocks the move.

In either mode, selected custom servers must authorize the destination harness and keep their
scoped credentials. A missing secret or a conflicting name can prevent takeover. The launch
error or daemon log names the problem and the existing run stays available. [Copilot](copilot.md#model-fallback)
uses a connector-free Codex fallback. Its custom or pinned servers are available only on return to
Claude Code, so custom servers used exclusively there need only authorize Claude Code.

If a move to the fallback or a return to the primary leaves the resident without access, open the replacement
conversation's **Session control** menu in the desktop app. Choose **On** for Agent Shepherd or
Sidekick to restore session control, or **Read-only** for Bug Fix Inspector to restore inspection
of sessions and workflows. See [Resident launch grants](security.md#resident-launch-grants) for
when a fresh click is required and when access expires.

A run on its fallback wears an amber chip on its Board card, its Console band, the Residents
drawer and the dock, such as "On fallback: GPT-5.6 Terra, Claude Code usage limit".

**Returning.** A fallback run returns to its primary at a later wake, never in the middle of a
turn and never because you sent a message. If the fallback also runs out of usage
while answering you, the daemon saves the unanswered message for the next eligible
return. The verified primary receives it once unless newer input supersedes it.
A failed launch or refused takeover leaves the message with the verified fallback.
A later eligible wake or availability check can try again. Concurrent checks share
one attempt, and replay of the old request preserves its failure or refusal. If
the fallback has entered a new work episode, the daemon retains the earlier
episode’s text on the fallback run and returns without forwarding that text. A restart during a retry resumes
the reserved attempt. The fallback closes only after successful takeover.

- At each scheduled wake, the daemon first asks whether the primary is available again: it is
  installed, signed in, and no usage window it used up is still to reset. When it is, the
  resident relaunches on its primary instead of waking, and the new run takes the wake. The
  wake's iteration and spend caps are checked first, so a capped resident pauses rather than
  returning. The armed and daemon-start checks below skip a capped resident's return too. A run that takes a turn while the primary is checked stays where it is.
- A run that moved because of a usage limit records when the limit was hit. Its return waits for
  a usage reading taken after that moment. Until one arrives, it waits for the stored five-hour
  window's reset, or five hours from the limit when the stored reset is older than the limit.
  A cached reading from before the limit cannot send it straight back to a primary that is
  still refusing it. A harness that stores no usage windows is held five hours from the limit.
- A fallback run with no wake to return at (on call, or no wake scheduled) arms a return check
  at the used-up window's reset, or hourly when none is stored. The daemon also checks every
  fallback run once when it starts. A check that finds a turn in progress or a queued message
  waits for the run's next idle moment.
- A run you paused holds its return until you resume it, including a pause that lands while
  the primary is being checked. A check that finishes after the daemon began stopping launches
  nothing.

**Guardrails span the move.** A move between the primary and the fallback is the same standing
task, so the loop's 24-hour iteration cap and spend cap count every run the moves linked: the
fallback run and the primary run it replaced, and the other way round after a return. A move
never gives the resident a fresh cap. Launch and Restart on new profile start a new count, as
before.

A fallback model with no price list has no measurable spend. Saving and launching such a profile
is allowed, and the editor warns that the spend cap is unavailable. That run's unpriced usage is
left out of the count rather than pausing the resident on the one harness it has left; its priced
usage, and the primary's, still count against the cap.

Without the flag, a stored fallback is ignored at launch and at the end of a turn, and the
editor hides it. A run already on its fallback keeps its chip and still returns to its primary.

## Changing instructions from the conversation

A resident can propose changes to its own standing instructions, so a rule you work out with it
in conversation does not have to be copied into the editor by hand. Ask it to update its
instructions and it uses two Mission Control tools:

- `get_resident_instructions` returns the current text of the profile's instructions and of the
  Persona it names, their revisions, and whether each can be edited.
- `propose_resident_instruction_changes` asks you, as a `request_input` question, which of its
  proposed changes to apply, and waits for your answer. Each change replaces one exact passage,
  removes one, or appends a new one, in the profile instructions or in the Persona's guidance.

The question arrives on the same **input** card as any agent's `request_input` question. It shows
every change in full, exactly as it would be written, with one checkbox per change. Tick the ones
you want and choose **Submit**. Mission Control writes exactly those:

- Profile changes become the profile's next revision, as if you had saved them in the editor.
- Persona changes become the Persona's next revision. Every profile and task that uses that
  Persona reads it at its next launch.

Text in **Other** goes back to the resident as guidance and is never applied.
**Dismiss** or **Chat about it** writes nothing.

- **Only your answer applies a proposal.** Foreman and sessions with session control cannot
  approve one, and a resident cannot write its profile instructions or Persona directly (see
  [security](security.md#resident-instruction-changes)). The answer applies when you give it, even
  if the resident's tool call timed out first.
- **Every selection applies.** A proposal is checked against the current text before you see it:
  each replaced passage must occur exactly once, no two changes may overlap, and even with every
  growing change applied the result must fit its limit: characters for profile instructions, UTF-8
  bytes for Persona guidance.
- **A stale proposal writes nothing.** If the profile or Persona a selected change edits was
  changed after the proposal was made, or a selected Persona change is for a Persona the profile no
  longer names, the answer applies none of it and the resident is told to read the text again. A
  selection that would leave the resident with no role, or exceed the instruction limits, also
  writes nothing.
- **Built-in instructions stay read-only.** Duplicate the resident to shape its instructions.

A running resident keeps the instructions from its launch revision. After a profile instruction
edit, its band shows **Profile changed since launch (now revision N)**. Choose **Restart on new
profile** to run with the updated instructions.

### Retro before completing

When you choose **Complete** on a resident that can still take a turn, the Complete dialog offers
**Run a retro first**. It types a retrospective into the resident's own conversation: the resident
reads its conversation back, finds where you corrected or redirected it, and proposes changes to
its instructions or Persona through the same `request_input` question. Choose what to apply,
then complete it.

The retro completes nothing and needs no skill, because the only write it can make is a proposal
you approve. It is offered whether or not you steered the resident, because Complete is the last
time its conversation can be read back. It is not offered for a built-in resident or for one that
can no longer receive a turn. It never writes [repository memory](repository-memory.md); a
resident's card does not offer the memory retro.

## MCP servers

**MCP servers** in the profile editor decides which MCP servers a resident starts with, besides
Mission Control's own, which every resident always has.

- **Server set** defaults to [All native sources (not pinned)](#all-native-sources) for new
  Claude Code and Codex profiles, and to **Pinned at launch** for Gemini, which offers only
  the pinned set. Choose **Pinned at launch** to fix the server set across
  starts and resumes. Saved profiles keep their source mode, including older revisions that
  predate this choice and use the pinned set.
- In pinned mode, **Inherit harness defaults** (on by default) adds every global server the harness configures
  when the resident launches: the user-scope `mcpServers` in Claude Code's `~/.claude.json` (or
  `$CLAUDE_CONFIG_DIR/.claude.json`), the `mcp_servers` in Codex's own `config.toml`, or the
  `mcpServers` in agy's `~/.gemini/config/mcp_config.json` (`serverUrl`, like `httpUrl`, is
  streamable HTTP). A Gemini server that filters its tools, signs in through Google, sets its own
  `cwd`, skips approvals (`trust`), sets more than one URL field or reads a `$VAR` from the
  environment is listed as unavailable to residents, naming the field.
- **Add an MCP server** adds one of those global servers, or a [custom server](#custom-mcp-servers)
  that applies to the profile's harness. With inheritance off, the resident starts with only the
  selection. A selected server that is also inherited starts once.

Dispatch's launch summary says what the launch carries, such as `MCP: defaults + linear`, or
`MCP: all native sources (not pinned) + linear` for a profile on all native sources.

### All native sources

**All native sources (not pinned)** lets the harness load its own servers and saved logins beside
Mission Control's server and any custom server the profile selects.

- **Claude Code** loads user, local, project and plugin servers and claude.ai connectors.
- **Codex** loads its normal Codex home, trusted workspace configuration, system and managed
  configuration, and enabled plugins. Codex presents its saved OAuth login to servers such as
  Vercel. For a previously pinned profile, select **All native sources (not pinned)** under
  **MCP servers**, confirm, save and launch. If a login has expired, sign in again through Codex.

Native sources can bring thousands of tools. By default both harnesses send their definitions on
demand rather than on every request: Claude Code lists connector tools by name and loads one
through tool search (`ToolSearch`) when the resident needs it, and Codex sends no connector
definitions up front, only each server's name.
A system resident whose other built-in tools are removed keeps tool search for this reason
([Copilot](copilot.md#connectors)). Two kinds of tool are sent whole on every request instead, and
Mission Control honors both: every tool of a server whose configuration explicitly sets
`alwaysLoad: true`, and any tool a server marks always-load itself, as some claude.ai connectors do
for their search tool. A start whose always-load tools would not fit the model's window is caught
before its first turn; see [When a launch would not fit](#when-a-launch-would-not-fit).

Switching a pinned profile to native sources asks for confirmation. Native configuration is read again at each start or
resume, and the resident can use the permissions of the harness's saved logins. Mission Control
requires its own server and the selected custom servers. The harness handles native startup and
sign-in according to its own configuration. Custom servers are snapshotted at launch, with their
secret values handled by the [scoped launcher](#custom-mcp-servers).

On a fresh profile, selecting a harness applies that harness's default directly. Once you edit
the MCP settings, save the profile, or duplicate one, changing its all-native harness asks for
confirmation for the destination harness. Cancel keeps the current harness. If the destination
cannot use all native sources, switching selects **Pinned at launch**. API edits that omit
`mcp.nativeSources` keep the source mode of the revision being edited.

With it chosen, **Inherit harness defaults** and the global servers in **Add an MCP server** are
hidden because the harness loads its global servers itself. A global server already selected stays in the
profile, marked *loads natively*, and comes back into the set if you switch to **Pinned at
launch**. A global server residents cannot carry no longer refuses the launch, because Mission
Control leaves it to the native client. A custom server that shares a name with a global server
is refused. Codex also checks for collisions in active workspace and managed configuration before
starting the thread. Codex's user `[mcp_servers.mission-control]` table may keep what Mission
Control's own setup writes there: the `command`, `args` and `env.ELECTRON_RUN_AS_NODE = "1"` from
installing the integration, and `default_tools_approval_mode = "approve"` from the Setup trust
action. An `env` key the launch flags also set, such as `MISSION_PORT`, is accepted because the
launch replaces its value. Any other field or `env` key in that table, or the server defined in
another layer, refuses the start and names the key to remove. To use **Pinned at launch** while a Codex OAuth server is configured globally,
turn off **Inherit harness defaults** and select the servers the resident needs.

If plugin MCP tools disappear when the account has a claude.ai connector for the same server,
enable **Disable claude.ai connectors** under **MCP servers**. Claude Code can suppress both
copies during non-interactive startup. This opt-in workaround passes
`ENABLE_CLAUDEAI_MCP_SERVERS=false` through the run's launch-scoped settings, keeping native
plugin sources enabled. It disables **every** claude.ai connector for that resident, including
Claude Docs. It does not change the machine's Claude settings or other sessions.

The checkbox is off by default and applies only with **All native sources (not pinned)**.
Dispatch shows **claude.ai connectors off** when enabled. Save the profile and launch a new
resident to apply a change; an existing run keeps its launch revision's choice on resume.
Switching to **Pinned at launch** keeps the checkbox's saved preference for a later switch
back, but the pinned set continues to exclude native plugins and cloud connectors as before.

### What a run starts

A launch resolves the run's set once, from the revision it pins and each harness's configuration
as it is at that moment, and keeps a private copy of every definition and value. Every start and
every resume after that reads only the copy. This section describes the pinned set; a profile on
[all native sources](#all-native-sources) keeps a copy of its custom servers only, and the rules
below apply to them and to Mission Control's server:

- A global server added later, a field added to a native entry, an edited or deleted custom
  server, a changed secret or an edited profile never reaches a running resident. The next launch
  picks it up.
- Only the snapshot's servers start, plus Mission Control's own. Native MCP configuration is
  consulted, never loaded: a launch reads each harness's global servers to resolve the set, and
  Codex's configuration layers are read again to verify the run before any server starts, but a
  native definition reaches a resident only as its snapshot copy. On Claude Code a repository's
  `.mcp.json`, local-scope servers, plugin servers and claude.ai connectors do not load. On Codex,
  project discovery stops at the resident's working directory, so an ancestor's `~/.codex`
  cannot reintroduce the global configuration that the run's overlay replaced. This applies
  with and without a repository, at launch and on resume. A server that only the workspace's
  trusted `.codex/config.toml` (or a system or managed configuration) defines is switched off
  for the run. On Gemini the run starts from a private `--gemini-dir` whose `config` folder leaves
  out your `mcp_config.json`, and the set arrives in the Agent Client Protocol session, so none of
  your own agy servers start beside it. Every process start
  mints its own credentials, including the new process a compaction or a clear starts.
- A launch is refused, with the reason, when the set cannot be pinned: an inherited or selected
  global server residents cannot use, a custom server named like a global server of that harness,
  a selected server that no longer exists, a custom secret that is not set, or, on Codex, another
  configuration layer that changes one of the run's servers or forces a server on itself. On
  Claude Code a start is also refused when a server in the set does not connect, is switched off or
  waits on a login once Claude has started it, or when Claude cannot confirm the set within 60
  seconds; this applies equally to the relaunch Claude makes to recover from a lost login.
  Nothing is renamed or dropped silently. A remote server behind an OAuth login Claude Code has no
  usable token for - never signed in, or one it could not refresh - refuses the start saying it
  needs a login; sign in to it with `/mcp` in Claude Code and launch again. Claude Code remembers
  that verdict by server name for a while, so a later launch can be refused the same way until
  you sign in.
  A Claude Code process that cannot sign in to Claude, such as one whose login has expired, never
  reports its servers, so the login is checked before the servers are. Before each start,
  including a resume and the relaunch after a lost login, Mission Control runs
  `claude auth status` under the run's environment. While it confirms the servers, it also reads
  the run's own output for an authentication failure. Before a start is refused over a server,
  it waits up to 10 seconds for the process to report how its start went, so a login failure
  that arrives after the server list still counts. Either one refuses the start with the
  authentication error instead of an MCP server. An expired or missing claude.ai login found by
  `claude auth status` says to run `claude auth login`, or `claude setup-token` with
  `CLAUDE_CODE_OAUTH_TOKEN` for unattended runs. A failure the run reported itself, which an
  API key or cloud provider credential can also cause, says to check the run's credential with
  `claude auth status` and fix whichever it uses. A status that cannot be read does not refuse
  the start.
  When a remote server reached through the launcher does not connect, Claude Code's MCP log for
  the run's workspace has the launcher's reason, with the transport's error code. A code such as `SELF_SIGNED_CERT_IN_CHAIN`
  says the server presented a certificate chain the launcher does not trust; the common cause is
  a root, such as a TLS-inspecting proxy's, that is in neither Node's roots nor the system's
  certificate store, both of which the launcher trusts.

Each launcher credential is good for one start, so a server that exits during a session is not
restarted by the harness; it starts again with the session's next start, such as a resume.

A global server residents cannot use is shown as unavailable, with the reason, in the catalog and
the picker. That happens when it uses a field residents cannot carry (anything beyond the command,
arguments, environment, URL, headers, and the timeouts and tool filters each harness maps one to
one), reads an HTTP credential from the agent's environment (`bearer_token_env_var`,
`env_http_headers`), relies on an OAuth login Codex holds, would send its headers or query
values over plain `http` to another host, has a credential in an argument,
or uses a Claude Code `${VAR}` reference. A reference to a variable that is set reads a value the
resident's agent inherits too, so it would not be private to the server; define that server as a
custom server with a secret instead. A reference to an unset variable is refused unless it has a
`:-default`, which is used as written.

Codex stdio servers may use `env_vars` as a list of local environment variable names. At launch,
Mission Control copies the set values into the run's private secret snapshot, omits unset names,
and gives explicit `env` values precedence. Inherited and selected servers use the same path.
An `env_vars` reference to `MISSION_HOME` or `CODEX_HOME` requires an explicit `env` override:
Mission Control gives each process its own state home and each resident a private Codex overlay,
so neither the catalog probe's temporary state home nor its operator Codex home can be pinned.
Resume uses the saved values, even if the daemon's environment changes. Values are never added
to catalog responses, generated MCP configuration or launcher arguments. Ambient variables may
already be visible to the agent through its inherited environment; snapshotting does not make
those existing values exclusive to the server. Remote environment references remain unsupported.

A Claude Code remote (`http` or `sse`) server with no headers, and no query, user name, password,
fragment or key-shaped path segment in its URL, reached over `https` or over plain `http` to this
machine, is handed to Claude Code as configured, whether it is inherited or selected, rather than
through the launcher. That is what lets a resident use a server you signed in to with OAuth in
Claude Code: Claude Code keeps that login under the server's name, type, URL and headers exactly as
configured, and only its own connection can present it. So such a server's URL appears in the
agent's launch-scoped MCP configuration. Renaming the server or changing its URL, even by a
trailing slash, asks for a new login. Every other usable global server still starts through the launcher,
which presents no login and keeps the URL private: any with a header, a query value or a fragment;
one on plain `http` to another host, because a login is a credential and travels in the clear only
on this machine; and one whose path has a segment shaped like a key (a known key prefix such as
`sk-`, a credential-named assignment such as `token=…`, a long token mixing letters and digits, a
UUID), because such a server authenticates by
its URL and that URL must not reach the agent. The check is deliberately wide: a false match only
keeps a server on the launcher.

How each harness is held to exactly this set, and what was measured, is in
[resident MCP isolation](harnesses-and-terminals.md#resident-mcp-isolation).

### The work unit reference

A resident run has no [work unit](work-units.md), so its launch carries no `WORK_UNIT_ID` and its
MCP calls are never tagged with one. The pinned catalog still recognizes the reference the
[config guide](work-units.md#mcp-servers-the-worker-calls) recommends, because an MCP config is
usually shared and must not break a resident:

- **Claude Code.** A header named `x-work-unit-id` (any case) whose whole value is
  `${WORK_UNIT_ID}` or `${WORK_UNIT_ID:-...}` is dropped before expansion: not stored, not a
  secret, not sent. Before this, it became an empty header on every call.
- **Codex.** `env_http_headers` whose only entry maps `x-work-unit-id` to `WORK_UNIT_ID` is
  accepted and dropped. Before this, the server was unusable ("it uses env_http_headers, which
  residents cannot carry") and a launch that included it was refused. Any other
  `env_http_headers` entry is still refused, as before.
- **A literal value is not the reference.** An `x-work-unit-id` with a non-empty value an
  operator wrote is kept and sent like any configured header.
- **Runs launched earlier.** A run's private copy is not rewritten, but an empty
  `x-work-unit-id` is left out whenever a start or resume redeems the server, so such a run stops
  sending it from its next start. A non-empty stored value is sent as stored until the resident
  is launched again. No Codex run holds the refused state: that launch never started, and
  launching the profile again succeeds.

**Sign-in.** The decision whether Claude Code may sign in to a server itself is made on the
headers that remain once the reference is dropped. A server whose only header was the reference
is headerless again, so it is handed to the harness exactly as it was before the reference was
added, which by Claude Code's program text is the entry its stored sign-in is keyed by. A server
with another header stays on the launcher, which presents no sign-in, as before. A run launched
before this change keeps its pinned route until the resident is launched again. Whether a pinned
resident keeps a server's sign-in once the reference is added is **not verified**: the check
against a local OAuth fixture could not run on the machine it was attempted on (see
[What the OAuth check found](work-units.md#what-the-oauth-check-found)). So until it is verified,
leave the reference off a server a pinned resident signs in to with OAuth.

A resident on [all native sources](#all-native-sources) reads the operator's config with the
variable unset, like any session outside a work unit.

### Custom MCP servers

**Residents > Custom MCP servers** defines servers for residents and lists each harness's global
servers. A custom server has a name, the harnesses it applies to, and either a **stdio command**
(command, arguments, environment variables) or an **HTTP URL** (URL, query parameters, headers).

- **Secret** values are write-only. An environment variable or header marked secret, and every
  query parameter, is stored on this machine, shown afterwards only as *Set*, never returned by
  the dashboard, and never included in a settings snapshot. Leave a set value blank when editing to
  keep it, as long as the connection stays the same. Changing the command, the arguments, the URL,
  or a plain environment variable or header refuses the save, naming each set secret to enter
  again, so a value never follows the server to a different destination. Renaming the field
  clears it.
- An argument that looks like a credential (`--api-key=…`, `--token`, `TOKEN=…`, a URL with a user
  name or query, a bearer credential) is refused, naming the argument. Put the credential in a
  secret environment variable instead. Arguments are otherwise stored and backed up as written.
- A URL with a user name or password is refused; a URL's query becomes secret query parameters,
  and a parameter named twice is refused.
- Secret headers and query values travel only over `https`, or over plain `http` to this machine
  (`localhost`, `127.0.0.1`, `::1`); a server that would send them anywhere else in the clear is
  refused at save.
- Names are unique, are never `mission-control`, and may not equal a global server's name on a
  harness the server applies to. A dotted name such as `foo.bar` is one server on both harnesses.
- **Delete** removes the definition and its secrets. A running resident keeps the copy it launched
  with; a profile that still selects it cannot launch until the selection is removed.

A secret value never appears on a command line. It reaches only its own server, through Mission
Control's launcher, as that server's environment, headers or query; never the agent's environment,
a generated configuration file, a log or the transcript. A global server reaches the agent in one
of two ways:

- **Through the launcher**, for every usable global server except the one below. Its definition stays out
  of the agent's launch arguments and generated configuration: the agent is handed only a launcher
  entry naming the run, the server and a credential file. The launcher then starts a stdio server
  with its configured command and arguments, so those ordinary arguments appear on that server's
  own process, as they would if the harness started it.
- **Directly**, for a Claude Code remote (`http` or `sse`) server with no headers, no query, user
  name, password, fragment or key-shaped path segment in its URL, over `https` or loopback `http`
  (above). It carries no value, so Claude is handed the server
  itself: its name, type and URL as configured, an empty header table and its options. Its URL is
  therefore in the agent's launch-scoped MCP configuration, and Claude Code presents any OAuth
  login it holds for it.

See [security](security.md#resident-mcp-secrets).

When a run ends, its copy of the servers and their values, its launch tickets and its Codex
configuration overlay are removed once its session has stopped.

## Durable profile state

Each profile owns `$MISSION_HOME/residents/profiles/<profile-id>/state/`, independent of its
repository or run workspace. New runs and SDK restores reuse it. Renaming or editing a profile
keeps the same state; duplicating one creates a new identity with empty state. Concurrent runs
of one profile share it, so residents should coordinate writes to ledgers and watermarks.

The run receives `RESIDENT_STATE_DIR` and standing instructions explaining the directory.
Claude Code receives `autoMemoryDirectory` and `autoMemoryEnabled` in launch-scoped settings,
using this directory for its `MEMORY.md` and topic files. Existing per-run memories and handmade
state folders are not automatically imported. Copy desired notes into the profile directory.
The [Claude memory reference](https://code.claude.com/docs/en/memory#storage-location) describes
this setting. Codex receives the directory and instructions for explicit notes and ledgers.

Open a saved profile in **Residents**, then **View state** to open the state viewer over the
editor. It shows the directory path, lists the files, and previews one at a time, up to 256 KiB:
`MEMORY.md` opens first when it exists, Markdown files are rendered, and any other file is shown
verbatim. **Refresh** reloads the list and keeps the open file. Viewing never changes the files.
**Reset state** asks before permanently clearing the files, including auto-memory. Complete and close every run first;
pausing a loop leaves its session alive, so reset refuses it. Copilot, whose run is always live, is
the exception: its reset restarts it with the state cleared (see
[Copilot, the system resident](#copilot-the-system-resident)). Reset keeps profile settings and
run history. Run completion, pauses, daemon restarts and profile archival retain the state.
Profiles are archived rather than hard-deleted, so archival retains their state too.

State files are machine-local and are not included in settings snapshots or database recovery
points. Back them up separately when moving an installation. The existing run history remains
the source of lifecycle records; no additional run-log file is maintained in this directory.

## Backups

Resident profiles are part of [automatic settings snapshots](configuration.md#automatic-settings-snapshots).
Custom MCP server definitions are too, under their own domain, without any secret value. Because
a snapshot cannot say which value went with a definition it brings back, a restore keeps a secret
only when it was already set when the snapshot was taken and the restore leaves its server's
connection unchanged. Every other value reads *Not set* until it is entered again: one replaced
after the snapshot, one whose server the restore points somewhere else, and every value on another
machine. A snapshot taken before custom MCP servers existed restores without touching them. Full-database
recovery points are scrubbed of every secret, and of every global server's definition in a run's
snapshot, before they are written; a run restored from one is refused those servers until it is
launched again.
Restoring a snapshot writes each changed profile as a new revision, reactivates profiles the
snapshot holds and archives live profiles it does not. Revisions that running residents pinned are
kept. A snapshot taken before residents existed restores without touching profiles.

A snapshot carries **every live profile** with its current revision, and only the **200 most
recently archived** ones. Archive never deletes a profile, so the full history grows without
limit and would eventually push snapshots past their size limit and stop automatic backups. In the multibyte-text backup fixture, 200 live and 200 archived
profiles with maximum instruction and loop text fit in about 15 MB. The snapshot file limit remains 16 MiB.

- **Restoring on the same machine** changes no archived profile the snapshot left out: restore
  only archives *live* profiles a snapshot omits, and every revision a run pinned is kept.
- **Restoring onto a fresh installation** recreates every live profile but not the archived ones
  past the newest 200. Nothing in Mission Control can reopen an archived profile, so no profile an
  operator can see or launch is lost.
- Settings snapshots never carried full history: they hold each profile's current revision, not
  earlier revisions or runs. To move the complete record to another machine, use a
  [full-database recovery point](database-and-migrations.md#full-database-recovery-points).

## How it is built

The registries later phases extend, the single launch path, the pinned-revision rule and the
launch and recovery guarantees are maintained in
[change contracts](agent-guides/change-contracts.md#resident-profiles).

[^claude-native-backstop-probe]: Mission Control workflow run
    `bfb6fe70-1862-4a6c-bfbd-ac54cb644b26`, round 6, segment 2,
    `probe-claude-20.log`, artifact `txt_4606a312dc45c5b01382778be74b210d`.
    The retained probe did not auto-compact at the requested 20% setting; explicit manual
    compaction emitted a boundary with 54,678 tokens before and 494 after.
## Skill sources

Open **Residents > Skill sources** to browse Mission Control's `skills/`, `~/.claude/skills`,
`~/.agents/skills`, and `$CODEX_HOME/skills` (or `~/.codex/skills` when unset). Claude entries
that resolve to a skill already indexed by Mission Control are omitted; independent
`mission-*` folders and links remain indexed.
The pre-installed html-plans, html-report, phased-plan, pull-request and retro skills appear
under **Mission Control**, read directly from the current app bundle. Stale global links to an
older app location do not remove those entries; choose **Mission Control** in the Source filter
to see them.
Register up to 16 additional absolute or home-relative folders. Removing a source only removes
its registration; it never deletes skill files.

The catalog is scanned at daemon startup and on **Rescan**. Adding or removing a source also
rescans. Search matches names, descriptions and folders; the Source filter narrows the list.
Malformed frontmatter, missing folders, unreadable files and bounded-scan limits appear beside
the source. Child symlinks whose targets no longer exist are skipped silently; valid linked
skills remain discoverable and missing source roots still report a problem. Grouped folders and symlinked skill folders are supported, but links to the home
directory or an ancestor are refused. The 5,000-entry scan budget includes ordinary and hidden
files as well as directories. A skill's stable identity
is its source id plus relative folder, so editing its name does not change its identity.
Registered directories are included in settings snapshots. Restoring an older snapshot without
that domain leaves the current registrations intact.

**Profile skill selection is currently unavailable for both Claude Code and Codex.** Neither
proposed per-launch mechanism passed the exact frozen-set check. The catalog does not change a
resident's launch or native skill discovery. Built-in source rows show the limitation instead
of inventing a selectable inventory. The approved policy remains: inheritance captures defaults
plus selections, selected-only captures selections, and both must resume from the same immutable
set. See the [capability measurements](harnesses-and-terminals.md#resident-skill-isolation).
