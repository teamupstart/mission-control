# Mission Control

## Installation

Install the macOS app (Apple Silicon), without keeping a repository checkout:

```bash
bash -o pipefail -c 'curl -fsSL https://raw.githubusercontent.com/teamupstart/mission-control/main/scripts/install.sh | bash -s -- "$@"' --
```

Requires macOS 12+ on Apple Silicon and the native GitHub CLI (`gh auth login`). Run as
your own account, without `sudo`. The binary installer downloads a complete signed release;
it does not use host Node, npm, npx, Git or Xcode. Fresh installs use `~/Applications`;
reruns preserve the recorded destination and state home. Quit the existing app before replacing it.
Use `--scope system` for a fresh shared installation, `--apps-dir DIR` for an existing writable
custom directory, or `--ref vX.Y.Z` / `--ref FULL_SHA` to pin stable / alpha bytes.

New binaries install **Agent Mission Control.app**. Existing managed installations migrate in
the same folder, preserving their state and receipt scope. Older saved installers must be
replaced with the current command above; see [app-name migration and compatibility](docs/app-name-migration.md).

The plain command installs the newest stable release whose tag's Signed distribution run has
published a ready manifest, so a release still publishing never blocks an install. Until any
stable release has one, it installs the newest alpha instead and the app offers stable releases
as they publish. Each eligible `main` commit publishes a signed, notarized alpha automatically;
`--channel alpha` installs `main`'s newest published one, and `--channel stable` never falls
back. The installer never falls back to compilation. The explicit developer route
remains `scripts/install-source.sh` or `make install` with Node.js 24+, npm, Git and Xcode tools.
See [binary installation and recovery](docs/desktop-and-packaging.md#binary-installation-and-manual-recovery)
for manually copied DMGs, enrollment, legacy replacement and current qualification limits.

**Give yourself superpowers without the compromises.**

Most software factories ask you to adopt their agent, terminal, workflow, and worldview.
Mission Control sits one layer above them. It is a meta-harness: one control plane for Claude
Code, Codex, Pi, terminal and Agent SDK sessions, isolated worktrees, verification workflows, review gates, and
delivery.

## Why Mission Control instead of another software factory?

1. **It adapts to you.** Mission Control is designed to fit the harness, terminal, and multiplexer
   you prefer. It coordinates the system around your tools instead of replacing them. Remote
   sessions are next.
2. **It feels good.** The application is keyboard friendly. Build and customize you key bindings to match your workflow.
2. **It comes with great defaults, but gives you the power to customize.** High-quality code is not left to chance. Mission Control ships with fast checks, specialized reviewers,
   evidence-backed repair loops, pull request review, and CI gates enforce the quality
   bar from first diff to merge. Build your own custom workflows to meet your preferences.
4. **It is built for what comes next.** Mission Control is built and supported by Upstart. The
   **local factory is the beginning. Get ready for it to expand beyond your laptop. Prepare for**
   superpowers.

Mission Control's source code is licensed under the [Apache License 2.0](LICENSE).

![Mission Control fleet board](docs/images/fleet-board.png)

## Run a whole team of coding agents like one product

One agent is easy to watch. Five are not. Mission Control gives a fleet of coding agents a single
control room: a board that shows who needs you, a backlog that feeds them work, a customizable Foreman agent
that handles the routine interruptions you don't want, a verification workflow that enforces a quality standard, 
and repository memory so the next agent does not repeat the last one's mistake. When an external SDLC engine 
drives the work, Mission Control watches that too.

Codex SDK sessions show background child agents from their native thread-tree frames, including
children still running after the parent finishes. See [harness behavior](docs/harnesses-and-terminals.md#codex-sdk-background-sub-agents).

[Asking without stopping](docs/sessions.md#asking-without-stopping) lets agents keep
working while questions wait in your inbox. Answers carry their original context, and consecutive
queued answers can arrive together. Agents can list and withdraw questions within a ten-question limit.
With [voice enabled](docs/voice.md#answer-a-question-by-voice), look below the actions on an
Inbox question for spoken commands. Plan cards also require
[**Plan forms by voice**](docs/voice.md#fill-a-plan-form-by-voice) to show these hints.

The [conversation preview](docs/voice.md#always-on-listener-qualification) keeps one running
session on the line. Use Push-to-talk until a listener qualifies for hands-free interruption.

Prefer one page? The
[Feature Guide](https://teamupstart.github.io/mission-control/artifacts/mission-control-feature-guide.html)
is this same tour as a single self-contained document, with 25 screenshots from a running
fleet.

- [The board](#the-board)
- [Every agent's desk](#every-agents-desk)
- [Dispatch and task types](#dispatch-and-task-types)
- [Standing instructions](#standing-instructions)
- [Scouts and the archive](#scouts-and-the-archive)
- [Backlog and sources](#backlog-and-sources)
- [Foreman](#foreman)
- [Workflows and Personas](#workflows-and-personas)
- [Shipping and the GitHub reviewer](#shipping-and-the-github-reviewer)
- [AI Conductor](#ai-conductor)
- [Retro and memory](#retro-and-memory)
- [Ensembles](#ensembles)
- [The whole loop](#the-whole-loop)

## Guided tours

Each new dashboard window or reload offers a tour picker with a list and preview. Browse
**See the work**, **Author what runs**, or the recommended **Set up this machine**, then
explicitly select **Start this tour**. No tour starts just from opening or browsing the picker.

Uncheck **Show tours when Mission Control opens** to save an opt-out for this state home; a
newly added tour, such as **Meet your residents**, is still announced in the picker once, and
again after you leave that tour midway.

Choose **Browse tours** in Settings or the command palette to reopen the picker at any time.
See [Guided tours](docs/ui.md#guided-tours) for where to find it in Settings.
Spotlight tours start at their first stop. [Practice voice](docs/voice.md#voice-practice) resumes
where you left off. If Voice needs setup, **Get ready for voice** links to the missing requirements
and shows optional preferences. Use **Return to voice practice** in Settings to resume your step.

## Your name

After an upgrade, Mission Control asks once what sessions should call you. Close the prompt
to keep **Commander**, or save a name. Change [Your name](docs/voice.md#your-name) later in
**Settings > Setup** or **Voice > Spoken replies > Names & captions**.

## Push-to-talk conversations

With the [conversation preview](docs/voice.md#push-to-talk-conversations-preview) enabled,
hold the shortcut and say “Sidekick, let’s talk” or “talk to Sidekick”. Release to connect,
then speak without repeating the name. Say “end conversation” to hang up.

## Speaker overlay

The [Speaker overlay](docs/voice.md#speaker-overlay-preview), on by default, shows the speaking session's
call sign in the top right of the dashboard. Optional live captions start off.

## The board

With Board selected, **Settings > Display > Layout > Board view settings** offers
**Show all sessions in sidebar**. Enable it to switch between sessions grouped by state
without returning to the board. Backlog tasks remain on the overview; the default sidebar
continues to show only the selected session's state group.

The board turns a directory full of agent sessions into an operational view. One column per state
answers what is working, what is idle, and what needs a decision. Cards group by repository and can
show the agent's goal, current activity, workflow progress, branch, model, cost, and remaining
context. The signals that need a person can never be hidden.

The [model badge](docs/sessions.md#status-line-optional) follows the latest observed turn;
large Codex logs do not substitute an older model from the start of the conversation.

Keyboard navigation, fleet search, one-key Sitrep, desktop alerts, Away mode, and macOS keep-awake
support make the board useful whether you are watching closely or returning after hours away.
**Settings > Display > Appearance** repaints the whole dashboard in another
[skin](docs/ui.md#skins) - Daylight, Paper, Blueprint, Neon Dusk, Orca Dark or Orca Light - the moment you pick it.

Read more in [The Line and fleet UI](docs/ui.md) and
[Attention, alerts, and Away mode](docs/attention-and-alerts.md).

**Mission Control inside Claude Code (preview).** `node dist/cli/mctl.mjs setup` installs the v2
Claude Code mod, `mission-controller`: the banner, inbox pane and launcher inside a Claude Code
session. It is the only mod Mission Control ships. A tester who installed the older v1 mod
(`mission-control`) runs the same command once: setup uninstalls v1 and installs v2, so exactly one
mod remains, and running it again changes nothing. See [Claude-session control](docs/headless-mode.md).

## Every agent's desk

Open any card to see the conversation, diff, files, review progress, and controls for that session.
Read it as a terminal stream or a chat, queue and reorder messages, answer structured questions,
change permission posture, interrupt a turn, and drop images directly into the composer.
Interrupted turns retain a visible marker in the conversation across all three harnesses,
on terminal and Agent SDK runtimes.

Mission MCP's `cancel_task` cancels saved tasks by task id, including running tasks whose
session is missing. It uses the dashboard's cancellation and cleanup rules and keeps the task
record available for inspection or deletion. A red **lost** segment in the topbar's fleet pulse
counts running tasks that no session or Pipeline run owns; clicking it explains them and opens
Sitrep, which lists them first with Cancel and Cancel all. After startup observation, eligible running tasks inherited without a
session binding and unchanged during restore can settle as failed with a session-ended reason,
retaining their worktrees. [Task recovery](docs/tasks-and-scheduling.md) preserves SDK, Pipeline,
terminal-handoff and local-plan recovery ownership.

Chat tasks can delegate separate work with Mission MCP's `create_task` and `dispatch_task`,
using the same backlog and launch checks as the dashboard while the conversation stays open.

Managed terminal resumes [verify Mission tools before stopping the SDK](docs/harnesses-and-terminals.md#managed-terminal-resumes),
preserve permission posture and attached checkout scope, and retain their prepared environment
while a terminal launch is uncertain. Durable task and Workflow handoff continuity remains the
separate Phase 2 repair.

Every message follows one delivery policy, with nothing to choose before sending: it waits for the
current turn, steers an embedded agent one minute after it was queued, and interrupts the turn three
minutes after it was queued, keeping the other queued messages. Steer now and Interrupt and deliver are there
for anyone who will not wait. Queue age and blocking reasons stay visible, and acknowledged
messages are never automatically replayed.

The diff is scoped to what that agent changed. Files support pull request-style line comments and a
guided review that walks the agent through one thread at a time. A terminal in the same working copy
is one click away in the terminal or multiplexer you actually use.

Mission Control supports tmux, Herdr, and cmux through one multiplexer registry. Herdr support
requires stable Herdr 0.8.2 or newer on protocol 20 or newer, and currently runs on macOS and
Linux. It uses the default local Herdr server only, and `HERDR_BIN` can point at a non-standard
installation.
Mission Control can create, discover, write, safely paste into, capture, focus, rename, close,
detach from, and reattach to Herdr workspaces. Discovery also recognizes an agent that replaces
its pane's shell with `exec`, keeping Focus and input available. See [Harnesses and terminal
backends](docs/harnesses-and-terminals.md#herdr) for the compatibility and focus boundaries.

Read more in [Sessions and conversations](docs/sessions.md) and
[the file review UI](docs/ui.md#comments-go-to-the-agent-as-you-send-them).

## Dispatch and task types

Describe the work, choose who does it, and Mission Control starts the agent in an isolated worktree
so concurrent sessions do not collide. Use the guided keyboard pass or go straight to the form,
dispatch immediately or add the work to the backlog, and attach multiple repositories when one
change spans them. Multi-repository tasks keep one conversation while receiving one worktree and,
when changed, one independently reviewed pull request per repository.

Per-harness settings choose whether dispatched sessions run on the Agent SDK or in a terminal.
Terminal-backed harnesses can stay on Automatic selection or pin dispatches to tmux, Herdr, cmux,
WezTerm, Ghostty, or iTerm2 through the detailed terminal chooser.
Ghostty dispatches retain their verified pane UUID across daemon restarts and inventory failures.
External Ghostty sessions without a proven pane association remain visible with input disabled.

A dispatch that fails before its session starts stays where it was dispatched, as a **Did not
start** tile with the full reason, or as a note on its Backlog card when it went back there. The
top bar counts open failures. Every failure offers **Dismiss**, and every failure except a
report session's own offers **Report bug**, which starts a session that catalogs the failure and
drafts a public bug report for you to review and submit.
The way back in depends on the failure: a dispatch that kept nothing offers **Retry**, a resident
offers **Launch again**, a task back in the Backlog is dispatched from there, and a failure that
kept its session offers **Open** when the task is bound to that session. See
[when a dispatch does not start](docs/dispatch-and-backlog.md#when-a-dispatch-does-not-start).

Mission Control supports five kinds of work:

- **Ship** delivers a change and opens a pull request.
- **Scout** investigates a question and preserves the answer as a self-contained report.
- **Plan** produces a reviewable plan that can become ordered follow-up tasks.
- **Pipeline** hands the work to an external SDLC engine while keeping it visible here.
- **Chat** opens a conversation with no required deliverable or ceremony.

**Residents** are long-running agents with a standing role. Author a resident profile once - a
Persona, instructions, a harness, model and effort - on the Residents page, then launch it from
**Dispatch > Resident**. It runs in the Agent SDK of Claude Code, Codex or (while the
default-on `gemini-integration` flag is on) Gemini on the Antigravity CLI, with its persona as standing instructions, and ends
only when you choose **Complete & close**. Choose a repository for a task worktree, or **No repository**
for a private working directory removed when the run ends. A profile can also let its resident
control your other sessions; only a Launch click in the desktop app grants that, to that run. Read
more in [Residents](docs/residents.md).

![Mission Control dispatch](docs/images/dispatch.png)

Read more in [Dispatch, backlog, and task sources](docs/dispatch-and-backlog.md).

## Standing instructions

Some repository rules belong on your machine, not in every teammate's committed `AGENTS.md`. Write
those rules once in Mission Control and every new session it launches into that repository receives
them before work starts.

Global instructions are sent first, with repository instructions appended after them.
The longest matching path selects a monorepo's repository addition. Settings explains how the
instructions reach each harness and runtime. Running sessions keep the instructions they
received at launch, so the UI shows the immutable snapshot rather than pretending a live system
prompt changed.

Settings > Skills > Plan storage chooses repository Markdown (the default) or complete,
repository-scoped local plan bundles. The HTML-in-Git preference is disabled in local mode
without losing its value. Existing plans keep their policy. Approved local plan-only tasks
publish after applicable validation without a PR; repository and code dependencies still
wait for their normal merge condition. See
[managed plans](docs/managed-plans.md).

HTML Plans applies to explicitly selected Mission Control planning. Other repository-native
planning workflows keep their artifact and approval contracts without requiring Mission Control tools.

Read more in [Skills and settings](docs/skills-and-settings.md) and
[Configuration](docs/configuration.md#repository-standing-instructions).

## Change settings from a session

With desktop consent granted in **Settings > Trust**, ask a registered session to switch
Mission Control to Daylight. The same `mission_settings` tool finds and edits installation
preferences through their Settings owners. Trust grants, credentials and actions that require
confirmation stay with the operator. Turn off access in Trust to revoke it for running sessions.
[Skills and settings](docs/skills-and-settings.md#let-a-session-change-the-theme)

With [Resident loop settings](docs/residents.md#resident-loop-settings) (on by default), a
resident can find profiles by name and change its own active hours and default wake cadence.

## Mission Control skills

On a new installation, Mission Control enables its shipped skills for Claude Code, Codex,
Pi and (while the default-on `gemini-integration` flag is on) Gemini sessions on Antigravity
it starts or resumes. In Settings → Skills, switch off the whole catalog or individual skills, or turn on
**Also install for sessions Mission Control didn't start** to include sessions you start yourself.
The Mockups rollout enables that row once for existing installations, preserving the master
switch. Later opt-outs stay in force after updates.

Read more in [Skills and settings](docs/skills-and-settings.md#skills).

## Scouts and the archive

Not every valuable result is a code change. A Scout investigates a question and produces self-contained HTML reports with evidence and
limitations. Any session can publish requested scout reports, with a separate archive for each
report directory. Normal Scout completion requires at least one complete report and verifies
every report submitted in that work episode. Other task kinds keep their existing completion rules.
Explicit file lists can publish Git-ignored reports and evidence without collecting unlisted
neighbors or changing Git state.

The archive makes reports and plans searchable by their question and content. They outlive the
temporary task, agent, branch, and worktree that produced them, while preserving an honest record
of missing or incomplete evidence.

![Mission Control Scouts archive](docs/images/scouts.png)

Open a session’s **Scouts** tab, immediately left of **Diff**, to browse its reports, or filter the **Scouts** library by
source session. Retrying a report path returns its existing archive; publish revisions under a
new slug. Select a report card to preview its source in **Files**, or **Open archive** to read
the immutable published copy. Read more in [Archives](docs/archives.md).

To share a report outside Mission Control, open it in a Claude session's **Files** tab and
click **Publish**, beside **Open in ▾**. Claude publishes that exact file, unchanged, as a
private claude.ai artifact, and its link - or the reason it could not publish - appears in
that session's conversation. Codex and Pi sessions show the button disabled with the reason.
See [Publish a file as a shareable page](docs/ui.md#publish-a-file-as-a-shareable-page) for
requirements and limits.

SDK launches receive a private `MISSION_SCOUT_SESSION_LOCATOR` from the daemon; it is an
internal launch secret, not a setting to configure. Public session IDs cannot select report
credentials. See [Configuration](docs/configuration.md) for the launch boundary.

Use [Agent environment](docs/configuration.md#agent-environment) to pass named login-shell variables to new agent sessions. Configure the names in Settings > Harnesses.

## Backlog and sources

The backlog holds work that should happen but has not started. Order it with priorities and labels,
hold individual items, express dependencies, or let backlog autopilot schedule eligible work within
the concurrency you allow.

Task sources pull from GitHub issues and Jira without starting agents behind your back. Imported
work arrives parked by default for triage. Jira sources can select **Atlassian CLI (acli)** to
read through acli's own OAuth login, without Jira environment variables. Enable **Keep imported backlog tasks updated** on a source
to refresh unstarted tasks on each sweep, preserving local edits and showing conflicts for review.
Recurring missions and agent-created follow-up tasks feed
the same queue, so planned work, discovered work, and scheduled work share one lifecycle.

Read more in [Dispatch and backlog](docs/dispatch-and-backlog.md),
[Work queues](docs/work-queues.md), and [Recurring missions](docs/recurring-missions.md).

## Foreman

Foreman is an optional operator for routine fleet interruptions. It reads what a blocked agent is
actually asking, handles the low-risk calls you have authorized, and turns genuine forks into a
short decision brief. Draft-only, one-click, and Live modes make the level of delegation explicit,
with repository trust and hard safety boundaries beneath all three.

Foreman can also keep accepted work moving: verify completion, deliver focused repair gaps, follow
pull request feedback and red CI, and schedule backlog work. It starts in draft-only mode and
never treats destructive choices as routine.

Use the **About Foreman** info button in its dropdown, settings panel, or session pane for a
plain-language guide to its role, context, and responsibilities. The guide links directly to
**Library → Personas → Foreman**, where you can edit its standing prompt.

![Mission Control Foreman settings](docs/images/foreman.png)

Read more in [Foreman](docs/foreman.md).

## Workflows and Personas

Reused workflow check slots with ignored Go source are quarantined before checks run, preserving
the files and reporting pool contamination as infrastructure trouble. Unmodified Go files that pinned
Node package versions ship do not count. See
[check isolation](docs/worktrees-and-checks.md#running-a-check-command).

Workflows turn a team's definition of done into reusable, inspectable automation. Cheap checks run
before model reviewers, independent Personas review the same immutable evidence snapshot in
parallel, and failed stages return one focused repair list to the agent before the workflow tries
again. Published definitions are frozen, so a later edit cannot rewrite what an earlier run meant.
By default, judges that have passed are skipped on later repair rounds of that run. Turn off
**Skip judges that already passed** in Settings > Workflows to require fresh reviews each round.
A new submission with a later recorded operator answer rechecks judges whose passes used earlier
answers.

Personas each own one reviewing concern. Session actions can send authored instructions back to the
working agent, gather fresh evidence, and continue the graph. Reports, screenshots, logs, and exact
command output can reach reviewers without being committed to the repository.
Evidence readiness allows six total evidence attempts in workflow round 1 and three in each later
round, with applicable evidence carried forward between submissions. Canonical criterion IDs bind
claims directly; authors can replace or withdraw claims without losing prior proof. Duplicate
valid coverage produces a warning while missing or invalid proof still blocks readiness.
To free space in the 384 KiB text tray, pass obsolete staged text IDs in
`withdrawClientItemIds` alongside new evidence and any claim updates.
You can retry failed criterion mapping from the dashboard. See
[workflow evidence recovery](docs/workflows.md) for retry and recovery behavior.

A run's **Evidence** tab leads with canonical reconciliation: every criterion the run is measured
against, worst first, so an unmet one is the first thing read rather than something to find. The
frozen author claims stay available behind a disclosure under it, as the immutable record of what
the author declared and with which proof, which is what a disagreement over the proof is read
against.

When Foreman's **Keep sessions on track with CI** option is selected, newly prepared workflow
Pull Request instructions also ask the agent to follow CI and repair failures on the same branch.

Agents can operate the same workflow run controls through Mission Control's MCP:
`list_workflow_runs` finds runs, `get_workflow_run` inspects their state and recovery options,
and `trigger_workflow_action` grants rounds, cancels, retries, restarts, and performs the other
dashboard recovery actions. Sessions can control their own workflows by default. Access to another
session's workflows requires the operator's **Control other sessions** opt-in on the caller.
Signed session identity, existing server checks, and explicit acknowledgements still apply.
With **Workflow authoring through MCP** on (default-on), the `workflow_library` tool also lets a
session read the workflow library and edit workflow drafts, Personas and Session Actions through
the Library's own checks, with every write audited; see
[Workflow authoring through MCP](docs/workflows.md#workflow-authoring-through-mcp).

![Mission Control workflow run](docs/images/workflows.png)

Local CodeRabbit reviews are available as a reusable Library Command and in the optional
No-Mistakes review stage. Root YAML enables review without a Library override; the default
allowance is ten executions. Recoverable connection failures retry automatically within that
allowance; an incomplete review stays blocked when retries or allowance run out. See
[CodeRabbit workflow reviews](docs/workflows.md#local-coderabbit-command).

Read more in [Workflows and Personas](docs/workflows.md) and
[The Library](docs/library-and-line.md).

## Shipping and the GitHub reviewer

The GitHub Inspector starts enabled in Live mode on fresh installations. It reviews pull requests
Mission Control can prove it opened and publishes only in repositories granted access in Settings >
Trust. It comments inline, answers replies in its own threads, re-reviews every pushed head, and
resolves findings when the code fixes them. Dry run records what it would say without publishing
anything.

Settings > Shipping also offers **Follow up on CodeRabbit comments**, on by default (an upgrade turns it on once; a later opt-out is kept). It prompts
eligible owning sessions about unresolved CodeRabbit review threads on known PRs, including
attached repositories. It works with Inspector reviews and YOLO off, requires Foreman Live,
invitation and repository trust, and waits while a workflow owns the session.

Optional shipping automation can merge only after the current head has a clean published review,
CI is green, every review thread is resolved, no human veto remains, the soak window has elapsed,
and the repository has separate review and merge grants. The final merge is pinned to the exact
head that passed those gates.

![Mission Control GitHub Inspector settings](docs/images/inspector.png)

Inspector completion gates require the matching reviewed PR commit and all findings resolved.
In Live mode they also wait for the final clean review on GitHub. The session chip distinguishes
that publication from workflow completion.

[Automatic Local Inspector recovery](docs/workflows.md#automatic-local-inspector-recovery)
is a separate opt-in for large changes. It checks missing evidence in timed steps,
resumes interrupted reviews and holds the merge until verification completes.
Additional provider calls may increase cost.

Read more in [GitHub Inspector and shipping](docs/inspector-and-shipping.md).

## AI Conductor

> Temporarily unavailable: the ai-conductor integration is hidden from Setup, Settings and
> Dispatch while it is rebuilt. See [Pipelines](docs/pipelines.md).

Some work is driven by a complete SDLC engine rather than one long-running agent. Mission Control
can observe ai-conductor's gated pipeline, show its agents on the same fleet, surface halts in the
attention inbox, and invoke the engine's own control commands without becoming a second writer of
its state.

Detection is automatic, but reading is opt-in per repository. Pipeline tasks, costs, pull requests,
and provenance then join the same operating view as directly dispatched work.

Read more in [Pipelines](docs/pipelines.md).

## Retro and memory

A finished task can offer a retrospective when there is evidence that something worth learning
happened. It proposes at most three grounded lessons, shows the exact text and evidence, and writes
nothing until you approve it.

Approved lessons live with the repository they describe, where future agents receive them. Repeated
lessons can be promoted into the project's main guidance so memory stays curated instead of growing
as an unstructured transcript archive.

Read more in [Repository memory](docs/repository-memory.md).

## Ensembles

When one attempt is not enough, Mission Control can run several agents independently and help you
choose among the results:

- **Best of N** ranks the attempts and recommends a winner.
- **Consensus** separates settled agreement from decisions that still need you.
- **Panel vote** assigns independent judges to correctness, maintainability, risk, evidence, scope,
  or other dimensions.

Judging is blind, ties are explicit, candidates remain available, and promotion waits for your
decision.

Read more in [Multi-agent ensembles](docs/ensembles.md).

## The whole loop

Work arrives from you, an issue tracker, a recurring mission, a retrospective, or another agent. It
waits in one backlog, starts in an isolated worktree, stays steerable while the agent works, and
moves through checks and specialist review. Failures go back to the agent as repair work. A pull
request is reviewed at its exact head and merges only when the gates you chose are satisfied.

Across that loop, Mission Control follows a few durable rules:

- It reports what it observed, not what an agent merely claimed.
- A reviewer outage is unavailable, not a rejection.
- Powerful automation and outward-facing actions start off.
- Important states are stated in words, not encoded only by color.
- App-owned model calls use local CLIs you are already logged into, with no API key stored in
  Mission Control.
- Settings, Library definitions, and the product database have recovery paths.
  [Settings > Storage](docs/storage.md#backups) explains overdue scheduled backups and
  how to make room when disk space runs low.

That is the meta-harness: your agents and tools can change while the operating loop, quality bar,
and control surface stay coherent.

## Get started

Release maintainers: [signed binary production and verification](docs/release-verification.md)
documents stable and exact-commit alpha assets. Distribution remains gated on approved Apple
credentials and real signed qualification. Binary installation, automatic updates and owned integrations are implemented; the complete signed journey remains release qualification.

The illustrated [setup guide](docs/setup-guide.html) walks the whole journey in one page:
install, set this machine up from **Settings → Setup**, tell the necessary settings apart from
the optional ones, and keep the app current. The short version is two paths through this
repository:

- **Use Mission Control** as a managed macOS app that supervises the daemon, delivers alerts with
  the window closed, and installs verified stable or exact-SHA alpha binaries. Desktop installation,
  updates and Mission-owned integrations use Electron's bundled Node, without host Node/npm/npx.
  Independent agents, project commands and source development keep their own prerequisites. See the
  [desktop app installation guide](docs/overview.md#desktop-app-macos).
  A local **Starting Mission Control** screen stays visible during startup. After 60 seconds
  it offers **Retry now** and keeps checking readiness, so a slow restart recovers automatically.
  **Settings → Setup → Runtime** identifies the serving daemon and shows external Node as an
  optional source/tool prerequisite. An adopted standalone daemon retains its own runtime.
  **Agent extensions → Install Claude integrations** repairs owned hooks, statusline wrappers and
  MCP registrations while preserving custom commands. See the [runtime inventory](docs/owned-runtimes.md).
  To track unreleased builds, enable **Alpha updates** at the top of **Settings → Setup**.
  This defaults off. Alpha recommends the latest `main` commit and includes stable
  release news. See [alpha updates](docs/desktop-and-packaging.md#alpha-updates).
  [What's new cards](docs/ui.md#whats-new-cards) introduce selected features after an upgrade.
  **Later** on an update banner snoozes that version for 48 hours, including across app restarts.
  You can still check for updates manually at any time. Updating drains owned background
  work; interrupted workflow checks retain a shutdown reason, and the app reopens automatically.
  Fresh installs use `~/Applications`. Eligible legacy system installations move there when
  accepting an update from an enabled build; see [migration and recovery](docs/desktop-and-packaging.md#moving-an-existing-system-installation).
- **Work on Mission Control** from this checkout with Node.js 24 or newer:

  ```sh
  git clone https://github.com/teamupstart/mission-control.git
  cd mission-control
  make init
  npm run dev
  ```

  Then open `http://127.0.0.1:5173`. See [First-run setup](docs/setup.md) and
  [Contributing](CONTRIBUTING.md) for prerequisites and the full verification path. Upstart
  operators should also follow [Running Mission Control at Upstart](docs/upstart.md) for the
  UpstartClaw marketplace, plugin, sign-in, and daemon environment steps.

Either way, **Settings → Setup** is where Mission Control reports what this machine can already do
and what is still missing. The [setup guide](docs/setup-guide.html) reads that panel row by row.
Under **Agent extensions**, the Claude Code and Codex Mission Control MCP trust rows allow
Mission Control tools by default in each agent, including auto mode. Gemini needs no trust row:
its sessions receive Mission Control's server at launch. See the
[MCP trust settings](docs/configuration.md#mission-control-mcp-trust).

Mission Control's app-owned headless calls can use either provider transport. Choose the stored
setting in the app or use the environment variable as a process-level fallback:

| Agent | Transports | Stored setting | Environment fallback | Shipped default |
| --- | --- | --- | --- | --- |
| Claude | `sdk`, `print` | `llm.claudeTransport` | `MISSION_CLAUDE_TRANSPORT` | `sdk` |
| Codex | `exec`, `sdk` | `llm.codexTransport` | `MISSION_CODEX_TRANSPORT` | `exec` |
| Gemini | `headless`, `sdk` | `llm.geminiTransport` | `MISSION_GEMINI_TRANSPORT` | `headless` |

Gemini is offered as an offline provider (`MISSION_LLM_RUNNER=gemini`, or per job in
**Settings > Models**) while the default-on `gemini-integration` flag is on. Turning the flag
off keeps every saved Gemini choice and runs the next provider down instead. The `sdk` transport
reads `GEMINI_API_KEY` or Vertex AI settings from Mission Control's environment; Mission Control
never prompts for or stores Google credentials.

See [Configuration](docs/configuration.md) for the complete precedence rules and transport
tradeoffs.

## Pi session integration

Managed Pi sessions support structured extension questions, Pi-owned project trust, and
Work Queue automation. Select an `amazon-bedrock/*` model after signing in through Pi.
Terminal Pi remains outside Work Queue. See [managed Pi sessions](docs/sessions.md#what-a-managed-pi-session-does-differently).

The Pi extension bridges Mission Control tools, lifecycle, live model, effort, context, and
attributed usage for hand-run Pi sessions. Open **Settings > Setup > Agent extensions >
Install Pi integration**. An owned unhealthy installation offers **Repair Pi integration**.
Desktop users need no clone, npm command or terminal.

Installation copies the app's verified integration into
`~/.mission-control/integrations/pi/<buildId>/` and atomically points
`~/.pi/agent/extensions/mission-control.js` at it. Start a fresh Pi session normally; it loads
the extension without `-e`. When enabled, daemon startup and app updates publish the current
bundled generation automatically. Previous generations remain available to running sessions.
Foreign files, directories and unknown links are left untouched.

Setup checks manifests, artifact hashes, loadability, current build identity and real MCP tool
discovery. Failed publication preserves the previous installation. **Re-check** refreshes health;
**Repair Pi integration** explicitly republishes an owned installation. The app also ships an
[installed CLI](docs/pi-extension.md#installed-cli-and-source-development) that works from any
directory without a clone. Source developers can use `npm run build` followed by
`npm run install-pi-extension`, using the same publisher.

A daemon with Pi extension configuration support also accepts HTTP requests:

```sh
curl --fail-with-body -sS -X PUT http://127.0.0.1:7317/api/extensions/pi/config \
  -H 'Content-Type: application/json' -d '{"enabled":true}'
curl -fsS http://127.0.0.1:7317/api/extensions/pi/config
```

Send `{"enabled":false}` with the same PUT request to disable it; GET returns the persisted
intent. Use the daemon's configured port if different from 7317. Start a fresh Pi after either
change; an already loaded extension stays in that process until it exits. A conflict returns
HTTP 409 with the saved intent and reconciliation problems; unrelated files are left untouched.

An explicit `MISSION_HOME` (or supported legacy alias) scopes installation to that state's
`pi-extensions` directory instead of the machine-wide location. `PI_EXTENSIONS_DIR` overrides
the destination directory. For a custom Pi home, point it at the `extensions` directory of the
home Pi actually uses: Pi's `PI_CODING_AGENT_DIR` must agree. `PI_EXTENSIONS_DIR` controls the
Mission Control installer, not Pi's loader.

`npm run install-hooks -- --uninstall` also removes the managed extension link, but leaves its
saved intent unchanged. Disable Pi integration first if the daemon may start again. Installing
Claude hooks never enables Pi integration.

See the [Pi extension reference](docs/pi-extension.md) for reconciliation, isolation, lifecycle,
and build contracts.

## Community participation

Sessions can [report product feedback](docs/sessions.md) with the
`report_product_issue` MCP tool. After an explicit user request, it shows the exact public issue
in the dashboard and publishes it in `teamupstart/mission-control` by default only when you select
Submit public issue, then returns its GitHub URL. The dashboard feedback form uses the same
destination.

Public users may open bug reports and feature requests through GitHub Issues. This repository
does not accept external pull requests: pull request creation is limited to authorized repository
collaborators, including Upstart maintainers. If you want to propose a code or documentation
change, describe it in an issue for the maintainers to evaluate. See
[Contributing](CONTRIBUTING.md) for details, and use the private process in
[SECURITY.md](SECURITY.md) for suspected vulnerabilities.

## Go deeper

- [Feature Guide](https://teamupstart.github.io/mission-control/artifacts/mission-control-feature-guide.html) - the whole tour on one page, screenshots included.
- [Documentation index](docs/README.md) - product behavior, configuration, and feature guides.
- [Conversation-use telemetry](docs/observability-actions.md#measuring-conversation-use) - confirmed
  dashboard sends, automation and unknown attribution, with direct terminal input left unmeasured.
- [Analytical telemetry](docs/telemetry-analytics.md) - restart-safe cohort summaries, coverage
  gaps and the OTLP query contract.
- [Feature flags](docs/feature-flags.md) - machine-wide choices and live daemon and dashboard
  gates. The registry ships empty; Settings controls arrive separately.
- [Architecture overview](docs/architecture.md) - how the daemon, dashboard, integrations, and
  local state fit together.
- [Harnesses and terminal backends](docs/harnesses-and-terminals.md) - the extension boundaries
  that make Mission Control adaptable.
- [Security policy](SECURITY.md) - security posture and private vulnerability reporting.

## License

Copyright 2026 Jordan Mance.

Mission Control is licensed under the [Apache License 2.0](LICENSE). See [NOTICE](NOTICE) for
attribution information. Third-party dependencies remain subject to their own license terms,
including the `@anthropic-ai/claude-agent-sdk` dependency and
[Anthropic's applicable commercial terms](https://code.claude.com/docs/en/legal-and-compliance).

### Automatic PR branch updates

Mission Control updates otherwise ready PR branches when GitHub requires them to catch up
with their target. The PR link follows update progress, fresh checks and reviews, and offers
conflict recovery. This works for manual merging and grants no permission to merge. See
[Inspector and shipping](docs/inspector-and-shipping.md#automatic-pr-branch-updates).
