# Half-written text is kept

A session **keeps what you've typed** until it is successfully submitted. Conversation
messages then remain visible in the editable outbox until delivery. Two surfaces hold drafts:

- the **Work queue** panel's add box,
- the **reply** box under the transcript, and
- the fallback **send** box opened by <kbd>s</kbd> when the selected detail is on another tab.

The detail only ever has **one** box to send from. Whenever the transcript carries its reply
box, <kbd>s</kbd> focuses that box rather than opening a second. On another detail tab,
<kbd>s</kbd> opens the footer's fallback box. Nothing is lost when either closes because the
text lives in the per-session draft map; press <kbd>s</kbd> again and it is waiting.

Each survives everything that is not you deleting text: selecting another session, a
**filter** that hides the session, and **Cancel** / <kbd>Esc</kbd> on the send box. Move
around the fleet mid-sentence and come back; your text is still there, exactly as the
[dispatch form](dispatch-and-backlog.md#dispatch-an-agent)
treats a half-written task.

A draft is forgotten on **successful submission**: a send that creates a durable pending
turn for the reply and send boxes, or an **Add** that lands for the queue box. **Resetting
the session** also forgets the reply and send drafts - a reset discards the task those boxes
were replying to, so their half-written text goes with it, and an open reply box empties on
the spot rather than keeping stale text behind the closing modal. The **queue add box is
kept** through a reset, since it composes new work rather than a reply to the discarded task.
A send that *fails* deliberately keeps your text - it's all you have and you're about to retry
it. Drafts are per session and never bleed from one session into another.

Once **Send** succeeds, the composer draft becomes a durable queued turn. The full conversation
turn stays visible beneath the conversation while Mission Control owns it. The compact Send
surface shows a single-line, ellipsized preview of that same queued text. Recalling it with
<kbd>↑</kbd> moves the full text back into the same draft system with the caret at the end.
If the recall response is lost after the daemon may have committed it, the browser restores
the exact text it already held and warns you to confirm the queued copy disappears before
sending; an explicit stale-revision conflict leaves the composer untouched.
Recalled attachment uploads return as their already-inserted file paths; the thumbnail strip
is not reconstructed.

Two things worth knowing:

- The scope is this **browser tab**. A reload starts over; drafts aren't stored anywhere.
- **Images are the exception - only the text comes back.** A screenshot dropped on the queue
  add box is gone once you leave the Work queue tab, and one on the reply box is gone once
  you switch sessions, so attach yours when you're ready to send. (The
  [dispatch form](dispatch-and-backlog.md#dispatch-an-agent) is the one that keeps its attachments across a close.)

<a id="skills-every-session-mixed-reload-behavior"></a>

## Skills

In Settings > **Skills**, switch on a catalog skill to make it available to Claude Code,
Codex, Pi and Gemini sessions that Mission Control starts or resumes. Gemini
also requires its own preview flag. Each session gets its enabled skills from a private
folder. To include sessions you start yourself, turn on **Also install for sessions Mission
Control didn't start**.

On an installation with no saved Skills settings, the master switch and every valid shipped
skill start on. Mission Control saves that default when the daemon starts. A saved master-off
choice or per-skill off choice stays off across restarts and updates. New valid catalog skills
follow the default-on policy unless explicitly disabled. A stored configuration from an older
build keeps its original sparse-map meaning: rows it never enabled stay off.

The Mockups rollout is a one-time exception: the first upgrade across database schema 23
switches the **Mockups** row on, including an existing off choice. It preserves the master
switch, other skill choices, and the catalog default policy. If the master switch is off,
Mockups stays inactive until you turn it on. Disabling Mockups after that upgrade keeps it
off across later restarts and upgrades; the rollout is not repeated for each release.

Skills are ordinary native harness skills, living in `skills/<id>/SKILL.md` in this repo
so they're versioned and reviewed with the app. Mission Control copies the enabled skills
into its private session folders under `mission-<id>`, and each harness loads them natively.

The **Pull Request** row applies whenever a session prepares, opens, or reports a
PR. GitHub Inspector-gated workflows also require it for **Prepare PR in session** and invoke it
through the bound harness's native skill syntax, so that final handoff is enforced rather
than left to model selection. The shipped writing instructions use two sections, a
concise **For Humans** with change bullets and verification, including tradeoffs, known gaps,
and follow-ups only when significant and specific to the task, with empty subsections omitted;
and **For Agents** for direct links to the plan and technical documentation, technical context those documents do not cover, and deliberately
handled failure modes. Links and technical context are descriptive references, without
instructions to the reviewer. It does not inventory changed tests or repeat design detail
already covered by the linked documents. Already-published workflow versions retain their frozen action prompts; newly published
workflows capture the revised action. The skill links to both the shipped writing instructions
and the mandatory publication rules. [Pull Request skill](../skills/pull-request/SKILL.md)

**Always create draft PRs**, beside that row, defaults off. Turning it on makes new PRs
created through the Pull Request skill or a workflow PR phase drafts in every repository.
Only the human promotes them to ready for review, including when CI does not run on drafts.
Existing PRs keep their status, so updating a PR the human promoted does not turn it back into
a draft. Turning the option off does not promote existing drafts.

The preference lives once in the machine's Skills settings, survives restarts, and is included
in settings snapshots. It does not change installed skill links or trigger a skill reload.
It stays editable and applies to workflow PR phases even when the Skills master switch is off.
The skill and workflow packets use `get_pull_request_policy` immediately before each creation,
so already-running sessions and older published workflow actions read the current choice.
An unavailable tool or invalid stored configuration blocks creation instead of assuming off.
With personal PR writing instructions active, the policy call tells a signed standalone
session using the older cached wrapper to reload or restart and draft again from the selected
instructions. The current standalone wrapper identifies its writing version on the live
policy read. A workflow handoff supplies its repository slot for the live draft-status read
and reads the current writing instructions at publication. Successful reads still return only
`alwaysDraftPr`.
When reporting an existing standalone PR, the skill reads the current writing instructions
and checks GitHub's published content against them and the mandatory requirements. It reports
any mismatch and corrects it only when the task authorizes an edit.

### Edit the Pull Request skill

**Pull request writing instructions** (`pull-request-writing`) is on by default (turn it off under
**Settings → Feature flags → Advanced**). Open
**Settings → Skills → Pull request writing instructions** beneath the Pull Request skill.
The editor shows the active Markdown, its content revision, and whether it is **Shipped**
or a **Personal copy**. The setting is machine-wide, applies across repositories and is
included in Skills settings snapshots. Only the operator can save it.

Edit **Instruction Markdown** directly or use **Choose SKILL.md** to load a local file into
the editor. The 16 KiB UTF-8 limit applies to the edited Markdown and to the entire
selected file, including any frontmatter. The file may contain a Markdown body alone or
supported native frontmatter such as `name` and `description`. In a Markdown-only file,
put a blank line after a leading `---` rule to separate it from the Markdown that follows.
This preserves consecutive horizontal rules. Adjacent `---` lines mark empty frontmatter.
Use `***` when the text after the rule could also be read as YAML frontmatter, such as
a dash-bulleted list or quoted string between two `---` lines.
Mission Control uses the instruction body and supplies the
Pull Request name, trigger and publication requirements.
Execution directives and companion imports are rejected.

**Preview** renders the instructions and any examples you wrote. Open **Fixed publication
requirements** alongside the preview to see the rules that apply to every draft. Preview
suppresses HTML and images and runs locally. The actual title and body are crafted and
checked against the task and repository when the session drafts the PR.

For example, you can save these instructions.

```markdown
Use `fix(api): preserve the response (MC-42)` as an example title.
Use **Impact** and **Verification** as the body headings.
Include a migration note under Impact, even when no migration is needed.
Place required screenshots with alt text in a pull request comment.
```

**Save** activates the personal copy, and **Cancel** returns the editor to the saved
revision. Mission Control leaves the selected file untouched. Choose it again to import
later edits made outside Settings. **Restore shipped default** removes the override and
loads the current shipped instructions. If another dashboard saves first, review the
active revision. With a pending draft, choose **Keep edits against this revision** before
retrying. If Restore was interrupted and there are no unsaved edits, review the newly
loaded copy and click **Restore shipped default** again.

The selected outline takes precedence over suggested repository templates. Explicit task
requirements, mandatory repository fields, title checks, CI and evidence still apply.
Mission Control's own PR title must be a Conventional Commit subject. Include a breaking
`!` when appropriate under the [release rules](release-verification.md#choosing-the-release-version).
[Workflow reviews](workflows.md#pull-request-actions) cover the work and evidence first.
At publication the session writes and verifies one PR per changed repository. The **Always create
draft PRs** switch is read live before creation.

New drafts read the saved Markdown at runtime. If a session still has an older Pull Request
wrapper or MCP tool, refresh or restart that session and redraft. The Skills panel describes
which managed sessions pick up wrapper changes while idle and which harnesses load the
wrapper at launch or resume. Turning the preview off hides the editor and makes new drafts
use the shipped text. Turning it back on restores access to the saved personal copy.

For a standalone title or body edit under personal writing instructions, the native skill
uses the digest from its scoped read on the `gh pr edit` command. Mission Control's shell
hooks and SDK command gates stop cached or stale edits that reach them and explain how to
refresh. An edit prepared under a previous revision needs the current scoped instructions
before retrying, including after resetting the override or turning off the preview. Unversioned
edits can still use the shipped format. A workflow edit uses its publication handoff when the PR
URL matches a PR whose GitHub-observed source repository, intended base and head match the
reviewed work in that checkout's `origin`. The workflow handoff supplies the signed `publish`
read instructions and asks for the PR URL when updating an existing PR. Mission Control verifies
the source and intended base before recording the adoption. After the final action, the same
session can still [refresh the review note](workflows.md#repairs-pushed-after-review) for
the verified open PR. Use the returned digest for edits under personal writing instructions.
If the hook cannot determine the
checkout for an edit, run it in a separate tool call from that checkout. Existing PRs keep their
draft or ready status.
The option is an agent instruction, not an interception of arbitrary GitHub commands outside
the skill and workflow paths.

The writing settings endpoint returns a conflict with the current revision if the saved
override is invalid. The operator can send that revision with a replacement or with
`markdown: null` to restore the shipped instructions when the other Skills settings validate.
Scoped writing reads continue to report the error until the override is repaired.

The **Retro** row carries the retrospective procedure: read a finished session back
from its transcript, propose at most three durable memories, have each one approved, edited,
or rejected, and commit the approved ones into the target repository's
[`.agents/memory`](repository-memory.md). It is what the retro request delivers into a session,
and the retro **fails closed while it is switched off** - `POST /api/sessions/:id/retro` answers
409 with the sentence that names this toggle, whether it would have typed the instruction into a
live session, filed a retro task for a dead one, or launched a separate follow-up after the work
pull request merged. Neither happens, because this skill carries the human-approval step rather
than merely describing it. A post-merge follow-up also requires the **Pull Request** skill so
approved changes can open their own review. Switch both on for that path. The procedure lives in
[`skills/retro/SKILL.md`](../skills/retro/SKILL.md).

The **HTML Plans** row applies when explicitly invoked or required by the active Mission
Control planning workflow. Installing it does not override a selected repository-native
workflow's artifact or approval contracts, and missing Mission Control tools do not block
that workflow. Selected Mission Control planning still requires the
[managed-plan tools and policy](managed-plans.md).

The **Phased Plan** row investigates an approved plan against the repository, writes
merge-aware phase documents beside it, and schedules one dependency-linked backlog task per
phase. It estimates total non-test implementation effort and complexity before choosing the fewest
viable phases. Work estimated at 200 implementation lines or fewer becomes one phase and one
one-shot task, even when that work crosses application layers. The HTML Plans review always offers
this as its final selectable follow-up; choosing it passes the approved plan and submitted decisions
into [`skills/phased-plan/SKILL.md`](../skills/phased-plan/SKILL.md).

**Commit generated HTML plan files** defaults off, including when an older saved Skills
record lacks the preference. It remains configurable with the master skills switch off.
**Plan storage** defaults to Repository. Local keeps complete plans outside Git and disables
that checkbox while preserving its value. Both preferences apply only to new plans; new plan
tasks pin them before dispatch and select Local Plan Validation when appropriate.
New managed plans use `get_plan_context`, `save_plan`, and `read_plan`: repository Markdown is written
to the checkout, while complete revision snapshots and HTML previews stay beneath
`$MISSION_HOME/plans/`. Opt-in adds HTML to the returned Git-required paths. Each plan pins
its creation policy. Existing tracked plans and installed skill links are unchanged by a
preference edit, and no reload generation advances. Settings snapshots retain the preference,
not the local bundles. See [managed plans](managed-plans.md) for limits and recovery.

In repository mode, Phased Plan commits and pushes its Markdown and policy-included HTML before scheduling.
Policy-excluded HTML is verified in the retained revision. It then reads
`get_plan_publication_context`: a bound workflow owns the PR and the planning turn ends;
without a binding, the skill opens and follows the PR itself. Manual bindings wait for manual
submission. Missing tools, unreadable context, pending bindings, and paused bindings do not
permit direct publication. Phase tasks stay blocked until the planning PR merges.

Repository analysis now drives each phase task's `create_task` selectors. Work in the source-plan
repository keeps the current-repository default. Work implemented only in repository B makes B the
primary; when its plan files remain in source repository A, A is attached and marked context-only so
the implementing agent can read the published paths without being asked to change A. An inseparable
A+B phase becomes one multi-repo task with a deliberate primary and opens one pull request per
repository it actually changes. Every repository-mode phase still depends on the planning session, so the task
cannot launch until the merge publishes those plan paths. A selector or harness-capability refusal
stops dependent task creation; the procedure reports the unscheduled phase and ids already created
instead of falling back to A or dropping an attachment.

**A `plan` task depends on both of those rows, and this is where it differs from a scout.** The
contract a [plan task](dispatch-and-backlog.md) is delivered *points at* HTML Plans and Phased
Plan instead of restating them, so with either row switched off - or the master switch off -
the dispatch is **refused**, with a message naming the toggle and pointing here. It is refused
at the moment it would launch rather than when the task is filed, so a plan task can sit in the
backlog while the skills are off and dispatch cleanly once they are on. A pointer at a skill
that is not installed points at nothing, and an agent left to improvise a plan looks exactly
like one that followed a procedure.

The **Grill** row is the skill that
[Grill me first](dispatch-and-backlog.md#grill-me-first) needs: a task dispatched with it runs
the Library's Grill session action, which invokes this skill, before its work. That section owns
how the interview behaves. While this row is off, a task that grills first is refused at
dispatch. The skill adapts Matt Pocock's `grilling` skill (MIT, credited in the skill and in
`NOTICE`) and is bundled here, so it does not depend on the mattpocock-skills plugin. The
procedure lives in [`skills/grill/SKILL.md`](../skills/grill/SKILL.md).

The **HTML Report** row applies to the other half of the work - the sessions that are
asked to find something out rather than to change something. An investigation, scout, audit or
research answer is written as one self-contained page at `docs/reports/<slug>/report.html` and
the session logs its checkout-relative path, which the conversation turns into a link that opens
the report in the Files tab, rendered rather than as source. The page carries no JavaScript on
purpose: the Files preview is a sandboxed iframe that runs only its own two bridge scripts, so a
report that built itself at runtime would be blank in the one place it is most likely to be read.
The contract lives in [`skills/html-report/SKILL.md`](../skills/html-report/SKILL.md).

This row can be switched off and a **scout task does not depend on it**. A scout is told to write and
submit its page by its own prompt, composed by the daemon at the moment the task is delivered,
so the requirement arrives with the global toggle off and with no skills installed at all. The
skill is how to write a good report; the scout contract is whether one exists, and it is
enforced by [archives](archives.md) rather than by a setting.

**Do not generalize that to plan**, where the opposite is true. A scout's contract could repeat
its skill because the archive enforces the outcome whatever the agent does; a plan's outcome is
a human saying the plan is right, so there is nothing to enforce it against and the contract
hands the procedure over instead. That is the whole reason the two planning rows above are a
launch requirement and this one is not.

The **Mockups** row applies when someone asks to see what something could look like:
mock-ups, mockups, wireframes, UI sketches, or design comps. The session writes each one as a
self-contained HTML page or a browser image under `docs/mockups/<slug>/` in its own checkout,
and names each checkout-relative path on its own line, such as
`Mockup: docs/mockups/settings-panel/two-column.html`. The conversation links that path to the
Files tab and previews the page or image inline at the foot of the turn, as
[Message formatting](ui.md#message-formatting) describes.

**Mock-ups are not committed unless a plan needs them.** Every mock-up under `docs/mockups/` must
be git-ignored before it is written, so it never appears in `git status`, is never staged by
`git add -A`, and is never captured in a workflow's review snapshot - the snapshot a workflow's
pull request step commits. When `docs/mockups/.gitignore` does not exist yet, the session creates
it holding `*`; a repository's own `docs/mockups/.gitignore` is left as it is and may not ignore
anything, so the marker alone proves nothing. Either way, the session confirms with
`git check-ignore` that each mock-up path is ignored before writing it. Where it is not, it adds
`docs/mockups/` to the checkout's local `info/exclude`, which is never committed, and checks again. A path the repository tracks cannot be ignored at all, so the mock-up takes
another name. Before presenting mock-ups, it checks again that every `docs/mockups/` path it names
is ignored and that git has nothing to commit there. The Files list shows the ignored HTML pages
and browser images in `docs/mockups/` anyway. It is the only ignored directory it lists, and the
exception admits nothing else that git ignores there, such as a stray `.env`. The one mock-up that is committed is one a plan in
the repository needs: it moves beside that plan's `plan.md`, the plan links it, and it is
committed with the plan. That mock-up is deliberately not ignored, so the hand-over check above
leaves it out; the session confirms instead that it sits in the plan's directory and the plan
links it. The contract lives in
[`skills/mockups/SKILL.md`](../skills/mockups/SKILL.md).

The **Setup** row sets up or refines a repository for coding agents when someone asks for it.
The session reads the repository first, without installing, building or running anything. It
then asks only what the files cannot answer, one decision at a time, each with options and a
recommended answer. After that it creates or refines a short root `AGENTS.md` with commands,
constraints and links. An existing `AGENTS.md`, `CLAUDE.md` or other agent's rule file is refined, never
overwritten. When only `CLAUDE.md` exists, the person chooses between moving its content
into `AGENTS.md` and keeping it with a short `AGENTS.md` that points at it.

Setup finds workspace members and manifests, then uses tracked filenames to find every
folder that directly contains source in the enclosing package's languages, at any depth.
For example, a single `go.mod` can yield separate choices for `cmd/api` and
`internal/store`, even if one has only one Go file. Nested manifests define their own
languages. Each file counts once, in its own directory.

Workspace members, manifest directories and folders with an existing `AGENTS.md`
remain selectable with zero direct source files. For example, when all the code for
`packages/billing` lives in `packages/billing/src`, select the parent to review its
package commands and guidance and the child to discover its source patterns.

Setup leaves out imported, vendored and generated code. It skips submodules,
directories marked vendored or generated in
`.gitattributes`, tracked dependency directories such as `node_modules`, generated-only
packages and fixtures. Directories whose evidence can mislead, such as a `third_party/` or
`examples/` directory, a local copy of a published library, or a manifest with no source,
are borderline. Before discovery, the inventory groups choices by parent directory and
shows each package's source count and whether it has an `AGENTS.md` with or without
recorded patterns. Long lists span several questions. Each package can be selected
independently, including one with existing guidance. Choose **Recheck every package**
on a re-run to include already covered packages in the choices. Setup reports exclusions
and previews the sets of packages it will discover. Skipping a page leaves those choices
open for a later run. When the person confirms a directory is vendored, setup names it as
imported code in the root `AGENTS.md` so a later run does not ask again.

Setup cuts the confirmed packages into sets of at most eight, grouped by ecosystem and
parent directory. Where the session can start subagents, one run covers every set: setup
starts read-only subagents, at most four at once, one per set, and the inventory question
says how many it will start. Each subagent gets a fixed brief and nothing from the
conversation, and returns one bounded report for its set, with the rules its packages agree
on. The session keeps only the reports. It checks each one and opens one example of every
conflict before asking about it. A set whose subagent fails or whose report does not check
out gets one retry, and a package still not discovered after that is named in the summary,
never guessed. Similar sets merge into groups only when their patterns match. The person
answers one group at a time: one question with the group's shared rules, and one question
for each conflict or for each package that differs from its group. Subagents never write:
the session writes every file itself, and its final check undoes any change the run did not
intend. A session that cannot start subagents discovers the packages itself and covers one
set a run. Its summary lists the sets left, and the next run takes the next one. A package whose `AGENTS.md` holds a `## Patterns` section counts as
covered, and setup keeps no other record and no state file. A run in a repository where a
package is already covered is a re-run. It first asks whether to cover the new and uncovered packages
only, to recheck every package, or to stop. When nothing is new, the default answer reads no
package source, asks nothing more and writes nothing. A recheck counts the patterns again,
and asks about a recorded rule that now holds in under half of the places it covers.

Each selected package gets its own discovery report. Setup creates or refines that
directory's `AGENTS.md` when it has commands, constraints or chosen rules of its own.
For each package it covers, setup also finds the patterns the code already follows: how
tests, errors, logging, data access and six other topics are written. It counts each from the tracked files, never from git history. The
person ticks the consistent patterns they want agents to follow, and for each topic where
the code disagrees with itself chooses one pattern, a rule by area, "match the file being
edited", or to decide later. The chosen rules go word for word into a `## Patterns` section
of that package's `AGENTS.md`, under a fixed line that tells agents to follow them in new
and changed code and to leave existing code as it is. Nothing is written for a topic the
person did not decide, and a topic already decided is not asked again. A package file stays
within 100 lines and 6 KiB, and setup asks before passing that rather than trimming the
file.

Setup does not propose flat facts and writes no `.agents/repo-facts.json`. A file it does not
write, such as an existing one, is left byte for byte and never reported as a conflict. The
[`repository-files` gatherer](task-shaping.md#the-built-in-gatherer) still reads an existing
facts file; see [Agent setup for a repository](repo-setup.md#the-setup-check). Setup also
initializes the [repository memory](repository-memory.md) layout: a
header-only index and the pointer line in the root doc. Setup never writes a lesson, never
edits `CODEOWNERS`, and never commits, pushes or opens a pull request. It leaves its changes
in the working tree and ends with a summary of what changed and what is still open.

One section of the skill text, on asking the user, names `request_input`: in Mission Control
every question is a `request_input` card with options, never a question in prose. The rest
of the text names no Mission Control tool, and another harness that loads skills uses the
section's fallback: its own question tool with options, or numbered questions with lettered
options in the conversation. Mission Control does not start it by itself: noticing a repository that has
not been set up, and offering a setup task, is not part of this row. Its routing metadata
(`metadata.routing` in the frontmatter) gives a lifecycle point of `on-request`. The route
stage of [task shaping](task-shaping.md) records a skill routed with that point as
`unsupported` and never announces it inside another task. The procedure lives in [`skills/setup/SKILL.md`](../skills/setup/SKILL.md).

How a running session picks up changes depends on its harness and runtime.

- Claude Code terminal sessions get `/reload-skills` when Mission Control can safely send
  it; embedded Claude Code (Agent SDK) sessions pick up skill-folder changes automatically
  through Claude Code's live watcher and do not wait on `/reload-skills`. Codex watches
  its skill roots and needs no reload command.
- A Mission Control Pi terminal session gets `/reload` when its transcript confirms it is
  idle. Embedded Pi and hand-started Pi sessions read changes at their next launch.
- A Gemini session reads changes when it next launches or resumes. Workflows ask it to
  activate a required skill by name.

- **The master switch disables the catalog.** Turning it off removes enabled skills from
  session folders and removes Mission Control's global links. The tray's **Remove Claude
  integrations** action removes hooks and the MCP server only.
- **Enabling a skill loads it; it does not oblige the agent to use it.** Native skills
  are model-invoked, so each row carries an **enforcement badge** saying which rung it
  sits on. "When relevant" means exactly that.
- **The "N sessions will pick this up" count is about the reload nudge, not about
  reach.** It counts the sessions the daemon will type at, which is the terminal sessions
  whose harness declares a reload command for that runtime and whose per-session readiness
  source is currently available. It excludes Codex and embedded Claude Code sessions that
  watch automatically, plus embedded and operator-started Pi sessions that require a
  restart, while counting identity-bound dispatched Pi terminal sessions.

<a id="session-scoped-skills-preview"></a>

### Session-scoped skills

Mission Control originally chose global installation so the catalog would reach every native
session on the machine. Session-scoped delivery reverses that decision. A session you start
by hand, even in a Mission Control worktree, no longer receives the catalog by default. Turn
on **Also install for sessions Mission Control didn't start** to restore that reach. Mission
Control now maintains private skill folders per session and uses each harness's launch
mechanism to deliver them. [Session-scoped skills plan](plans/session-scoped-skills/plan.md)

The **Session-scoped skills** flag (`session-scoped-skills`) is on by default in **Settings >
Feature flags > Advanced**. An explicit off choice still takes precedence.
[Codex](#codex-session-skills) has its own section below.

- **The global folders.** While the flag is on, the reconciler writes a harness's global folder
  (`~/.claude/skills`, `~/.agents/skills`, `~/.pi/agent/skills`, `~/.gemini/skills`) only when
  that harness has no per-session delivery or the switch below is on. Every shipped harness has
  per-session delivery, so with the switch off it removes the links it created there: a
  `mission-` or `fleet-` symlink whose target is an entry in a Mission Control installation's own
  catalog. That is this build's folder, or `<root>/skills/<id>` of an earlier installation at
  another path, where `<root>/package.json` names Mission Control and the entry's `SKILL.md`
  carries the catalog's `metadata.mission` block. Only the link goes, never the folder it points
  at. A real folder, an unprefixed entry, a prefixed link to any skill outside a Mission Control
  installation (your own, even one that copies that block), and a link whose target is gone are
  never touched.
  `~/.agents/skills` follows Codex alone, although other harnesses can read it too. The cleanup runs
  when the daemon starts, when the flag changes, and when the switch changes.
- **Running sessions keep every skill.** Before it removes a folder's links, the reconciler marks
  that folder as retiring, so the rule below stops counting its links. It then copies the
  affected skills into every live session's folder, removes the
  links, and clears the mark. The skills generation moves, so each running session is owed its
  harness's reload. A launch during the pass also gets the copies. If the catalog can't be read or
  any live folder can't be brought up to date, the links stay, the reconcile reports why, and the
  next pass tries again.
- **Sessions with no folder of their own.** A session Mission Control started before the flag was
  on has no folder to copy into, and a running session can't be handed one. The same holds for a
  launch that went ahead without its folder. So a folder that such a session reads keeps its
  links while the session runs, and the reconcile reports why. When a session leaves, the daemon
  reconciles again, so the links go once the last such session ends. A pass that keeps the links
  for another reason still notes such a session, so its exit triggers the retry too. After a
  restart, no folder's links are removed until discovery's first pass has said which sessions
  survived; the daemon then reconciles again. A session you started
  yourself, outside Mission Control, holds nothing back: an SDK session always counts as Mission
  Control's, and a terminal session counts when discovery saw it beneath a Mission Control launch
  home.
- **A runtime that refuses a session's folder.** An embedded Codex session hands its folder to
  its own app-server (`skills/extraRoots/set`). An older app-server that refuses the call would
  leave the session with no skills once the global links are gone. So the first refusal puts that
  harness's global links back before the session's thread opens, and the session and any launch
  that requires a skill load from them. Mission Control also raises one attention-inbox notice
  saying so. The harness keeps its global links until Mission Control restarts, so an updated
  Codex gets per-session delivery back without anyone clearing anything.
- **"Also install for sessions Mission Control didn't start".** One switch in Settings > Skills
  for every harness, off by default, shown only while the flag is on (`skills.globalInstall`).
  On, the global folders get their links back on the next reconcile, and Mission Control sessions
  keep their own folders, from which the rule below drops each skill a link now delivers. Off
  again, the cleanup above copies those skills back into live folders before the links go. Only
  the operator changes it: `mission_settings` lists it as protected. The panel also shows how
  each harness gets its skills ("Loaded per session", "Loaded per session, and installed
  globally", or "Installed globally: no per-session mechanism yet" for a harness with no
  per-session mechanism), and its header badge reads **Writes ~/** only while some folder is
  written; otherwise it reads **This machine**.
- **The notice.** The first time the cleanup removes any link, Mission Control raises one item in
  the attention inbox naming each folder and the links it removed, and pointing at the switch. A
  marker in `app_config` (`skills.globalCleanupNotice`) keeps it to once, including a removal at
  startup before the inbox is ready; it is not part of settings backups.
- **Turning the flag off** writes the links back on the next reconcile, exactly as before the
  preview. A running session keeps the folder it started with.

- **The folder.** `<state>/session-skills/<key>/<harness>/...`, under the daemon's state home,
  holding **copies** of the enabled catalog skills: `claude/.claude/skills/mission-<id>/` for
  Claude, `codex/skills/mission-<id>/` for Codex, `pi/mission-<id>/` for Pi and `gemini/mission-<id>/`
  for Gemini. Nothing is
  written into a checkout or worktree. A `manifest.json` beside it records the skills it holds
  and the skills generation they were last changed at. Each skill is copied aside and published
  by rename, so a running session never reads half a skill.
- **How it reaches a Claude session.** Terminal launches and resumes add
  `--add-dir <folder>/claude`; SDK launches, relaunches and restores pass the same folder in
  `additionalDirectories`. Claude Code loads that folder's `.claude/skills` under the skills'
  own names, so `/<name>` and `/reload-skills` are unchanged. Measured against Claude Code
  2.1.341: a skill added to or removed from the folder is picked up live, and `/reload-skills`
  re-reads it too. Terminal sessions still receive `/reload-skills` when idle; SDK sessions
  rely on Claude Code's live watcher without `/reload-skills` being injected or required.
- **How it reaches a Pi session.** Terminal launches and resumes add `--skill <folder>/pi`;
  Pi loads every skill beneath a folder named that way, as `/skill:<name>`, and `/reload`
  re-reads it. SDK launches, relaunches, clears and restores pass the same folder to Pi's
  resource loader as `additionalSkillPaths`. Because embedded Pi sessions do not take
  `/reload` as a live reload command, an embedded Pi session reads its folder at its next
  launch.
- **How it reaches a Gemini session.** A launch with a folder starts agy from a private
  `--gemini-dir` (`agy-gemini-dir` in the launch's state home, `agy-home.ts`): links back to
  every entry of your `~/.gemini`, with `skills` a real folder holding a link to each entry of
  your own `~/.gemini/skills` and a link to each of the session's copies. agy reads skills from
  `<gemini-dir>/skills` when given a private dir, and only when a session opens: agy acp has no
  reload command. The folder is rebuilt from the session's bundle at each launch and
  restore, so a Skills change reaches a Gemini session when it next launches or resumes; until
  then its private dir keeps the links it opened with. A launch whose private dir cannot be written, or that finds agy has
  never run on the machine (no `~/.gemini/antigravity-cli` to link), fails rather than starting
  without its folder. A skill you add to `~/.gemini/skills` by hand appears in a session's dir at its next launch or resume.
- **Trust.** A real terminal asks "Adding a new directory ... Is this a directory you created
  or one you trust?" for every `--add-dir` folder a session has not worked in, with "No, start
  without it" preselected. It does not ask when an ancestor is a trusted project, so before a
  terminal launch that carries a folder Mission Control records
  `projects["<state>/session-skills"].hasTrustDialogAccepted: true` in Claude Code's user config
  (`~/.claude.json`, or under `CLAUDE_CONFIG_DIR`), once. When `CLAUDE_CONFIG_DIR` is a saved
  agent environment name, the record goes to the location that selection resolves to for the
  launched agent (the daemon's value, else the login shell's); if the login shell cannot be read,
  the launch carries no folder rather than guess. A launch that does not forward the agent
  environment (an unmanaged or resident resume, a resident dispatch) records it in the default
  location. Known gap: a `CLAUDE_CONFIG_DIR` set only in the pane's own environment, different
  from the daemon's, is invisible to the daemon before launch, so that session's Claude asks the
  trust question once. The operator approved this record for
  the preview. Mission Control never answers the dialog itself. If the record cannot be written
  (no Claude config yet, or the write fails), the terminal launch starts without its folder and
  logs why, so an unattended session never waits on the question; it keeps what the global links
  deliver. The SDK runs without a terminal, where Claude Code asks no trust question.
- **No skill loads twice.** A skill is left out of the folder while one of our `mission-` or
  `fleet-` links for it, in a folder that harness reads (`sessionSkills.readsGlobalSkillsOf` in
  `src/shared/harness-capabilities.ts`: Claude's own; Codex's `~/.agents/skills`; Pi's and
  Gemini's own plus Codex's, which both also read), points at this build's copy of the skill and that
  copy holds a `SKILL.md`, unless that folder is retiring. With the switch on, most folders are
  therefore empty; a skill whose link is missing, dangling or pointed elsewhere is copied in
  instead.
- **Toggles.** A Skills change updates every live session's folder after the links are
  reconciled. A folder that
  moved bumps the skills generation like a link change does, so the reload loop owes terminal
  sessions of reload-capable harnesses their reload (`/reload-skills`, `/reload`), while
  Claude SDK and Codex sessions pick up folder changes live without a reload command.
- **Lifetime.** A terminal session's folder belongs to its launch's private state home and lives
  as long as that home, which the launch wrapper removes only after the agent exits, across
  daemon restarts. A Gemini session's private `--gemini-dir` lives in its state home and goes
  with it. An SDK session's folder is keyed by its session id and is removed when the
  session leaves (`session_remove`). Folders whose owner is gone are swept when the daemon's
  first discovery pass completes, on each new launch, and on each toggle.
- **Required skills.** A launch's required skill (Plan, Pull Request, Retro, Grill me first) is
  checked against the catalog while the flag is on. Once the launch has prepared its folder, a
  launch whose turn one names a skill (a plan's skills, Grill me first's) is refused when the
  folder could not be delivered and no global link provides that skill, rather than started with
  an instruction it cannot follow. A folder its launch did not carry is never left on disk, so
  discovery cannot tie a session to it. Before typing a skill invocation into a live session, the
  gate accepts a skill the session's folder holds **or** one a global link delivers to it, and
  refuses only when neither does. If skills changed after the session started, terminal sessions
  with a reload command wait for that reload, launch-only runtimes (embedded Pi and Gemini)
  refuse with a restart-required message instead of sending an unloaded skill, and live-watching
  runtimes (embedded Claude Code and Codex) proceed without waiting.

#### Codex session skills

The same bundle, laid out for Codex: `<state>/session-skills/<key>/codex/skills/mission-<id>/`.
Skills keep their frontmatter names, so `$name` is unchanged. Codex watches its skill roots, so a
toggle reaches a running session without a reload command. Measured against codex-cli 0.172.0 and
0.174.0 with no prompt sent: the app-server's extra root reports both additions and removals
(`skills/changed`); a terminal's private home reports an added skill, while a removed one was not
reported within four seconds, though Codex no longer lists it once it re-scans.

- **Agent SDK (app-server).** Each embedded session has its own `codex app-server`. After
  `initialize` and before `thread/start` or `thread/resume`, the driver sends
  `skills/extraRoots/set { extraRoots: ["<folder>/codex/skills"] }`, which adds that folder beside
  Codex's default roots for that app-server alone. Resident runs take the same call, so their
  pinned `CODEX_HOME` and its MCP verification are untouched. An app-server that refuses the call
  starts without the folder and logs why. Mission Control then discards the folder, so none of
  its skills count as delivered, and refuses a launch that requires one of them when no global
  link provides it.
- **Terminal.** Codex has no flag or configuration key that adds a skill root, so a terminal
  launch or resume runs with `CODEX_HOME=<folder>/codex`. That folder links every entry of the
  operator's Codex home (`CODEX_HOME`, else `~/.codex`) unchanged: `config.toml`, `auth.json`,
  `sessions`, the databases and the rest. Only its `skills` is a real folder, holding a link to
  each of the operator's own skills (`.system` included) beside the copies. Only a name the
  session holds a copy under is left unlinked, so an operator skill named `mission-*` or
  `fleet-*` with no copy still loads, and a toggle that adds the copy replaces its link. The
  launch also sets `CODEX_SQLITE_HOME` to the operator's home, unless the daemon already carries
  one, so Codex's databases stay there even when one does not exist yet. A `sqlite_home` in the
  operator's `config.toml` still wins.
- **Nothing of the operator's Codex home is changed.** The session writes its rollouts, history
  and state through the links, exactly where it would without the private home, so discovery,
  `codex resume`, transcripts, usage and authentication are unchanged. A hook that reports its
  rollout through the private home is read as the operator's path. The only things Mission Control
  creates are two empty folders, each only when missing: the Codex home itself (a machine where
  Codex has never run) and its `sessions` folder (one where Codex has never recorded a session).
  Without them Codex would create `sessions` inside the private home, where every rollout would be
  lost with the session. Codex makes the same folders itself on its first run, and resident Codex
  runs already make `sessions`. No folder above the Codex home is created: a launch whose home or
  `sessions` folder cannot be made starts without its skill folder and logs why. A file Codex
  first creates during a session, such as the sign-in saved by logging in from inside it when the
  home had none, is written inside the private home and goes with it; sign in with `codex login`
  outside a session to keep it.
- **Lifetime.** The private home is the bundle's own folder, so it goes with the bundle; removing
  it removes links, never what they point at. Entries added to the operator's home after a launch
  are linked at that session's next resume.

Turning the flag off stops new launches from getting a folder; a running session keeps the one it
started with until it ends. With the flag off, launches, links and the gates are exactly what
they were before.

### The daemon is no longer strictly reactive

**Read this before adding another autonomous writer.** Until skills shipped, the daemon
typed into a pane only downstream of a route call - which meant downstream of a person.
The only unprompted typing in the system was quarantined in [Foreman](foreman.md#foreman-auto-responder),
a separate, leased, opt-in worker process. The skills reload loop
(`src/server/skills/reload.ts`) ends that invariant: it runs *in* the daemon, holds no
lease (the state-home ownership lock is the daemon mutex), and types on its own schedule.

The gate that makes it safe is not paperwork. `injectPrompt` presses Enter
unconditionally, and a Claude dialog is a **select list, not a text prompt**: pasted
text is swallowed and the Enter activates whichever option is highlighted. Fired
across every session, that's an unattended answer to a permission prompt nobody read, in every
pane at once. So a reload requires `settledIdle` (a *reported* idle, not the
uninstrumented default) **and** a pane read confirming Claude's mode line is on screen,
which a dialog or menu replaces. If you add a second autonomous writer, it needs the
same gate, and it needs `withPaneLock` in `actions.ts` - the reload loop is why that
guard covers every pane write rather than just permission-mode cycling.

[Task sources](dispatch-and-backlog.md#task-sources-pulling-work-into-the-backlog) are the worked example of the
other answer. The sweeper also runs in the daemon, holds no lease and acts on its own
schedule - and it needs **none** of that gate, because **it never types**. It writes
backlog rows: no pane is read, no keystroke is sent, nothing is provisioned. That is why
the test is "does it type?" rather than "is it autonomous?". The moment a source can type,
this whole argument has to be redone for it.

The mutual exclusion boundary is the **state home**, not the port. A second daemon cannot
open the same home even with `MISSION_PORT=<other>`; it exits before SQLite is touched. A daemon
with a genuinely isolated `MISSION_HOME` may run on a spare port, but it is still a second,
fully autonomous writer aimed at the same real panes unless discovery is disabled or the
surrounding environment is isolated too. Its ack table is empty, so it believes every discovered
session is owed a reload. If you're testing with an isolated home, know that its reload loop is
live from the moment it boots.

## Settings

With **Voice form fill** enabled, you can [jump to a setting by voice](voice.md#navigating-by-voice).

Settings is a **page**, not a modal: `#/settings/<category>` in the URL, reached from the ⚙
gear in the top bar, from **Mission Control → Settings…** / <kbd>⌘</kbd><kbd>,</kbd> in the
desktop app, or by opening the link directly. <kbd>Esc</kbd> returns you to the fleet, the
gear takes you back the same way, and browser back/forward walk the categories you visited.
While the page is up the session and panel shortcuts stand down, so nothing you type here can
drive the fleet behind it. The direct Fleet, Library and Runs shortcuts remain available when
focus is not in a text field.

### Automatic settings snapshots

For the authoritative snapshot contract for settings configured from this page, see
[Automatic settings snapshots](configuration.md#automatic-settings-snapshots).

**Restore** is the final category in the Sessions group. It lists automatic daily and
pre-restore safety snapshots, shows incompatible files without enabling them, and requires a
verified preview plus the exact final confirmation text. A successful restore reloads only the
window that submitted it. Every other open window keeps its unsaved drafts and offers
**Reload now** in a persistent notice.

**Storage**, just above Restore, holds full-database backups: the interval and how many
scheduled and pre-migration copies are kept, **Back up now**, the last success and failure of
each kind, the kept copies and their total size, and a **Problems** list whose rows link to
where each is fixed. It updates live from the `storage_health` event, and a config saved in
another window reaches it through `storage_config_changed`. See
[Backup and restore](sqlite-database.html#backup).

The rail is grouped by **blast radius**, and each group carries a badge saying how far its
settings reach. That is the question a flat list of peers could not answer: which of
these stays in this browser, and which of them acts publicly under your account.

| Group | Reach | Categories |
|-------|-------|-----------|
| **This screen** | This browser | **Display** (layout, the Line's density, conversation rendering, message formatting, board card, top bar; its **Skin** picker reaches this machine, see below), **Keyboard**, **Dispatch** |
| **Sessions** | This machine | **Setup** (`This installation`, including the **Repositories** family), **Feature flags**, **Harnesses**, **Tasks**, **Task shaping** (preview, while its flag is on), **Worktrees**, **Skills** (`Writes ~/`), **Plugins** (preview, while its flag is on), **Standing instructions**, **Reports**, **Inbox** (preview, while its flag is on), **Cost** (`Writes ~/`), **Telemetry**, **Storage**, **Restore** (reads and writes the owner-only state library) |
| **Background work** | This machine | **Foreman**, **Workflows**, **Task sources**, **Conductor** (temporarily unavailable), **Models** |
| **Leaves the machine** | Acts on GitHub | **GitHub Inspector**, **Shipping**, **Trust** |

The badge on a group is the general case; the badge in a panel's own header is that
category's precise claim, which can be stronger - Skills sits under *This machine* and
symlinks into `~/.claude/skills` and `~/.agents/skills`, so its own badge says `Writes ~/`.
Display's **Skin** is the exception in the other group: it sits under *This screen*, but the
choice is the machine's, not one browser's. It is stored once in `app_config.ui.skin`, every
browser profile and the desktop window open in it, and the daemon also records the skin's
background in the state home so the desktop window's first frame matches it.

**Cost** and **Telemetry** sit next to each other because they are the pair people confuse, and
reading them side by side is what separates them. Cost configures Claude Code reporting its usage
*into* this daemon. Telemetry configures Mission Control exporting *its own* activity out, with a
master collection switch, independent per-destination opt-ins, and live queue health. Nothing on
the Telemetry page is carried by a settings snapshot: restoring settings cannot switch collection
on, point an export somewhere it was never pointed, or restore a credential or the installation
pseudonym. See [Observability and telemetry](observability.md).

**Setup** checks external tools and configures this installation. It groups agent CLIs,
terminal backends, GitHub CLI and authentication, agent extensions, pipelines, and the runtime.
Re-check runs a fresh probe sweep; missing or incomplete rows offer the supported remedy.
Its **Terminals** family also holds **Show sessions started outside Mission Control**, off by
default, which decides whether discovery cards sessions Mission Control did not start. Some
sessions are carded either way; [sessions started outside Mission
Control](sessions.md#sessions-started-outside-mission-control) lists which.
In the desktop app, the **Alpha updates** checkbox sits above the setup checks. It defaults
off and follows the latest `main` commit, with stable release news included. The footer shows
the installation status and offers **Check for updates**. Setup’s badge says `This installation` because this page combines
tool inspection with persisted settings. See [alpha updates](desktop-and-packaging.md#alpha-updates).

**Feature flags** sits directly after Setup under Sessions, scoped to this machine. It offers
searchable preview toggles, Enable all, and Advanced for default-on features. Alpha builds
do not enable previews. See [Feature flags](feature-flags.md).

**Task shaping** (`#/settings/task-shaping`) sits after Tasks and exists only while the
`task-shaping` preview flag is on. It appears and disappears in the rail, the panel, settings
search and the palette of every open window the moment the flag changes, with no reload. It
opens on **Is task shaping working?**, a checklist of the flags, the shapers found and switched
on, sign-ins, unset environment variables, a **Run all** dry run of every switched-on shaper and
the last shaped launch, each with its fix beside it. Below it, one compact line per shaper
carries its on or off switch, and **Details** holds the rest of the row. It imports a reviewed
manifest switched off, switches each shaper on or off, orders, dry-runs and removes them, and
holds the caller identity and the two shaping budgets. Its settings are the `shaping` backup domain. See [Task shaping](task-shaping.md#settings).
While the `shaper-sign-in` preview flag is also on, a shaper that signs in to an OAuth-protected
server shows its sign-in in its row's Details and in the checklist, with **Sign in** and **Sign out**, and the state follows a
sign-in finished in another tab live. With the flag off the row says sign-in is switched off and
offers no control. Tokens are never part of a settings backup. See
[Signing in from Settings](task-shaping.md#signing-in-from-settings).

**Reports** (`#/settings/reports`) sits after Standing instructions. It holds the two agent-report noise controls that are settings: **Report guidance**, the text that tells
agents when to post a report, with **Save** and **Reset to default**, and **Muted agents**, every
agent whose reports are muted, with **Unmute**. A saved guidance reaches sessions started
afterwards. The guidance is the `reports` backup domain; muted agents are not backed up, since a
snapshot restored onto another installation would name agents that never ran there. See
[When reports get chatty](attention-and-alerts.md#when-reports-get-chatty).

**Inbox** (`#/settings/inbox`) sits after Reports and exists only while the `inbox-title-bar`
flag is on, which it is by default. Under **Inbox categories** it has one checkbox per kind of inbox row, every one on
by default, and each is searchable from the palette. A category that is off leaves the inbox list,
its tabs and its counts without resolving anything. Its Reports checkbox starts from the alert
popover's old **Agent reports are listed in the inbox** switch. The categories are part of the
`ui` backup domain. See [Inbox categories](attention-and-alerts.md#inbox-categories). The
`inbox-settings-hub` flag (on by default) splits this page into
[an overview and pages](attention-and-alerts.md#focused-inbox).

Display's **Appearance** panel holds the **Skin** picker, a row of preview tiles for Default
(today's dark look), the light **Daylight**, **Paper** and **Orca Light** skins, and the dark
**Blueprint**, **Neon Dusk** and **Orca Dark** skins. A tile applies the moment it is picked,
repainting the page behind the settings and persisting per machine in `app_config.ui.skin`,
which settings backup carries with the rest of Display. See [Skins](ui.md#skins).

Display's **Layout** panel also carries **Group by repository**, which ships checked: it
collects each fleet column's cards under a coloured heading naming the repository their session
belongs to, in the Board and in the Console rail alike. It sits with Layout rather than with
Board card below because it is about how a column is *arranged* rather than about which facts a
card draws - and a one-tile preview, which is what the Board card panel offers, cannot show a
grouping. See [Layout](ui.md#layout-console-or-board-in-settings) for what the heading says and
why a repository can appear in more than one column.

There is no setting for empty columns. The Board draws a column only while it has a card in
it - **needs you**, **unconfirmed**, **gone** and the **Backlog** included - and an empty one
leaves nothing behind. See [Layout](ui.md#layout-console-or-board-in-settings).

Display's **Board card** panel is the checklist of every optional item a
session card draws - goal, live activity, workflow, model, context meter, reasoning effort,
permission mode, cost, branch, worktree and last seen. Unchecking one applies to every card
in every column immediately, and a live preview card in the panel redraws as you toggle, so
the consequence is on screen before you go and look at the Board. Two deliberate limits.
The **attention flags** - a draft or escalated note, a review, a queued turn, a pull request,
an Inspector verdict, a recurring mission, an ensemble - are not on the list and cannot be
switched off, so no setting can make a session that needs you look like one that does not.
See [Layout](ui.md#layout-console-or-board-in-settings) for which board-card and
conversation-header items start off by default, how existing profiles migrate on upgrade,
and what turning **Worktree** on shows.

The same panel holds two **Task type** pickers, one under **Board card** and one under
**Conversation header**. Every task is marked with its kind, `ship` included, and these choose
how: a tab on the card's top edge, a chip beside the name, a band across the top or an icon
medallion for a card; a badge before the name, an eyebrow over it, a kind tile or an anchor on
the tab strip for the console. Each has **Off**. They ship as the edge tab and the title badge.
Each group has its own live preview, so picking a style shows what it changes without leaving
Settings: the card's for **Board card**, and a console header for **Conversation header**. Each
preview sits beside its group's controls, or under the group's heading when Settings is too
narrow to hold it beside them.

**Board card** also holds **Background sub-agents**, after its Task type picker: **Nested
sub-cards** (the default) or **Chip and popover**, and nothing else. It decides how a session
shows the sub-agents it launched in the background on its card and in its conversation
together: sub-cards under the card and a tray above the reply box, or one chip in the card's
flags that opens the list and an **Agents** tab on the conversation rail. The preview card
carries sample agents, so it draws whichever you pick. Searching Settings for "sub-agents",
"background agents", "agents tab" or "popover" lands on this panel. See
[Chip and popover](ui.md#chip-and-popover).

**Pause controls**, after the Session display panel, chooses where you pause and resume a
session. It has three card controls (**Corner buttons**, **Run chip** and **Card menu**) and
three console controls (**Toolbar button**, **Message box button** and **State badge and
band**). Each is a checkbox, any number can be on at once, and each has its own preview that
draws that control alone on a running session and on a paused one. The run chip, the toolbar
button and the state badge ship on. A paused session looks paused whichever controls are on.
Searching Settings for "pause", "resume", "priority" or "bandwidth" lands on this panel. See
[Pause and resume a session](sessions.md#pause-and-resume-a-session).

Display's last panel is **Top bar**, which chooses what the bar across the top of every page
draws. A live preview of the real bar sits above its two lists and redraws as you change them.

- **Show or hide** covers the bar's optional readouts and tools: the **Session count**,
  **Need you** and **Working** counts in the fleet pulse, **In workflows** beside them while
  [its preview](workflows.md#how-much-is-running) is on, **Search** (the fleet filter),
  **Cost estimate**, **Report product feedback**, **Alerts and away mode** and **Pause all**. Hiding Search
  also clears any filter term, so the fleet is never filtered by a box you cannot see. The
  feedback form stays in the palette (<kbd>⌘</kbd><kbd>K</kbd>), cost settings stay in
  Settings → Cost, and the pulse's **to answer** count is not on the list: it is the only way
  into the attention inbox.
- **Expanded or minimized** covers the controls that are always on the bar: the **Fleet**,
  **Library**, **Runs** and **Scouts** page buttons, the button for
  [plugin pages](ui.md#plugin-pages) while that preview is on, **Recurring missions** and **Foreman**.
  **Minimized** hides the control's text label at every window width, the way the bar does
  when it runs out of room, and keeps its glyph. A page button also drops its shortcut keycap,
  and Foreman drops its mode chip (`live`, `off`). Counts stay visible: the Recurring missions
  attention badge, and Foreman's issue count and queue count. Its name, tooltip and shortcut
  still work.

The shipped bar hides nothing and minimizes nothing. Whatever you choose, the bar still
minimizes what is left when the window narrows, so it stays on one row. **Reset all** in the
panel header puts the shipped bar back.

Two things changed shape when the page arrived. **Layout and Appearance merged into
Display**: both are one browser's preferences about how this screen draws the fleet, and a
category holding a single checkbox sat as a visual equal of the one that merges pull
requests. And **Task sources is master-detail** - the directory of configured sources beside
the one you are editing, instead of a drill-in that hid the other three while you repaired
the one that failed. Adding a source is an inline form above that list; it still resolves the
repo before the source exists, and the source still starts switched off.

### Standing instructions

**Standing instructions** is where an operator writes text that every session Mission
Control opens into a given checkout receives. It fills the intersection nothing else covered:
`AGENTS.md` is per-repository but committed, so it reaches every teammate on every machine,
and Foreman's instructions are machine-local but global and never reach a session at all.
This is per-repository **and** machine-local, which is why its badge is *This machine*: the
daemon acts locally, and nothing is written to `~/` or sent to GitHub.

The panel holds a machine-wide **Every repository** box plus one card per configured
checkout. The default is sent first to every new session. Repository instructions are
**appended** after it, and the card's **appended** chip identifies a saved addition.
An **empty** repository entry adds nothing and shows **default**; it never suppresses the
machine-wide instructions. **Remove repository instructions** removes the entry entirely.
Resolution selects the longest matching canonical repo-rooted path, so a package entry
takes the place of its monorepo entry while still keeping the default. Clearing a package
entry keeps only the default; removing it can reveal the monorepo's addition again.
Subdirectories are legitimate keys.

With **Resident standing instructions** (`resident-standing-instructions`, on by default under
**Settings > Feature flags > Advanced**), the **Every Resident** editor
sits between **Every repository** and **Repositories**. It accepts up to 8,000 characters
of Markdown and applies to new resident sessions, including residents without repositories.
Mission Control sends repository instructions first, then this shared text, then the resident's
role. Task sessions never receive the resident text. Save an empty box to clear it.
Running residents keep the instructions shown in **See standing instructions**. To apply a
save to a running resident, use **Restart resident** in its **Resident controls**, or
**Restart on new profile** if a newer profile revision is available. The replacement receives
the saved text and the previous session remains available to complete.

Each card carries a **reach** block, and it is not decoration. It states, per harness *and*
runtime, which sessions get the text and by which mechanism - a system-prompt append on
`claude · terminal`, `claude · sdk`, and `pi · terminal`, developer instructions on
`codex · sdk`, and ordinary turn-one prose on `codex · terminal`. It also states the three
answers an operator would otherwise have to guess at: sessions started outside Mission
Control are not reachable, Mission Control's own Foreman/Inspector/Persona review prompts are
out of scope, and sessions **already running keep what they launched with**. That last one is
about *when* rather than *where*: a live process's system prompt cannot be rewritten, so an
edit reaches the next session rather than the five already open. A standing instruction that
silently reaches half the fleet is worse than none, because it is trusted and wrong.

The rule is visible in two more places, both read-only, and they deliberately read different
sources. The **dispatch note** forecasts what a launch will send and reads live configuration
for every attached repository, so a two-repo dispatch whose secondary carries the rule is told
so. The **pencil control** in the session header records what that session was actually given
and reads only its immutable launch snapshot - never live configuration, because a session
outlives the setting that launched it and a control that re-resolved would quote it text it
never saw. Its tooltip says **See standing instructions.**, and opening it names the mechanism
and size as well as showing the exact text. That matters on Claude, where the text rides the
system prompt and never enters the transcript. Neither read-only surface is editable: one
editor, in Settings, is the point.

**Conductor** is temporarily unavailable: while `CONDUCTOR_INTEGRATION_ENABLED` is off it is
absent from the rail, search, the palette and the router, and `#/settings/conductor` opens
Display. The rest of this section describes it as it returns.

**Conductor** is the one category whose subject is somebody else's software. It is
**not** conditional on runtime state such as whether an engine is installed, and that holds
for every category: [change contracts](agent-guides/change-contracts.md#registries) allow a
category to be withheld only by a build-time switch or a registered feature flag, never by a
probe of installed software. Both go through one availability gate, `settingsCategoryAvailable`,
which the rail, the arrow-key walk, the page, settings search, the palette and the render tests
all read, so none of them can disagree:

- **Build-time switch.** While `CONDUCTOR_INTEGRATION_ENABLED` above is off, Conductor is
  withheld from every reader at once, and the router does not route to it.
- **Feature flag.** A category that declares a preview flag, such as Task shaping's
  `task-shaping`, is drawn only while that flag resolves on. The gate reads the live flags the
  event stream holds, so the category appears and disappears in every open window the moment
  the flag changes. The router keeps its link, because the flags are not known until the first
  snapshot; the page shows Display while the flag is off.

Engine presence, consent and probes never add or remove Conductor. A destination for software
that is not installed explains that inside its own panel; a local visibility check is how a
panel becomes reachable from search but absent from the rail, or how a valid deep link
unexpectedly falls back to Display. It is the consent surface for observing an external SDLC
engine - see
[Pipelines](pipelines.md) - and it is built out of three cards because three different things
can be false: the engine may not be installed, the master switch may be off, and a repository
may not be switched on. An operator who sees no pipelines has to be able to tell which,
without opening anything, so each card carries its own sentence rather than sharing one
"not configured". Detection is automatic; consent is not, and it is per repository. Nothing
is read until a switch is on, and turning the master switch off stops every repository at
once *without forgetting which ones were chosen*.

**Workflows** joined the rail later, from a floating drawer on the page the run list used to
share with the builder. It carries
the same four things the drawer did - the [Live delivery](workflows.md#live-repair-delivery-and-foreman-completion)
switch and its explicit warning, the scope of repositories Live delivery may send in (a grant
**count** and a **Manage in Trust** link, since the list itself became a
[Trust](#trust-who-may-act-in-which-repository) column), the
[retention](workflows.md#retention-history-exports-and-workflow-health) limits (shortening one still asks
first), and the health counters - on the same routes, with nothing about the config changed. What
it gains by being here is everything a drawer could not have: a rail row, a scope badge, a deep
link, and a place in ⌘K, so the one switch in this app that can type into somebody's live agent
session is findable by searching for what it does. The runs page header keeps a link to it.

**Dispatch** joined last, and it is the one row holding a single checkbox - **Guided
dispatch**, which is the same preference the **Guided** switch in the dispatch modal's header
writes. That reads against the paragraph above, so here is the reasoning. Display absorbed a
lone checkbox because message formatting *is* how this screen draws the fleet, which is the
whole of what Display claims to be; how the dispatch form asks its questions is not. The other
category whose blurb says "dispatch" is Harnesses, and that one is *This machine* and
daemon-backed - filing a browser-local preference there would have put it under a badge
promising it changes what the daemon does, for sessions this page never opened. A thin row
costs less than a badge that overclaims. What the row buys is the thing the header switch
could not: the preference is now in ⌘K by name, flippable from a search result without
leaving the page you are on, and `#/settings/dispatch` is a link you can keep.

**Tasks** (`#/settings/tasks`) sits beside Harnesses and holds what each kind of task starts
with when nothing names its own choice, for each kind it launches (ship, bugfix, document, plan,
scout and chat), as one card per setting. **Grill me first** is a row of kind chips, and
**After work** is one row per kind. **After work** is the kind's after-work Workflow (see
[Dispatch an agent](dispatch-and-backlog.md), under **After work**). These rows replace the
single **Dispatch default** that **Settings → Workflows** used to hold, because they describe a
task kind rather than the Workflow subsystem's policy. **Grill me first** is whether a new task
of that kind interviews you before it starts (see
[Grill me first](dispatch-and-backlog.md#grill-me-first)), off for every kind until chosen, with
what it does on the `i` in its card's head. Both are daemon-backed, so they reach tasks from the API,
task sources and recurring missions as well as the dispatch form, and Grill me first is pinned
on each task when it is filed. The page warns when a kind grills first while the Grill skill is
off, because such a task is refused at dispatch.

**GitHub Inspector, Shipping and Foreman are consoles**, not forms: the controls sit in a narrow
column and a per-item ledger takes the wide one, under a strip of counts. That is the
split those three panels needed and the other ten do not - their knobs are set once,
while their ledgers are read repeatedly and answer the only questions those subsystems
raise (*what did the review say*, *why has nothing merged*, *what has Foreman been
deciding*). As a 12px list at the foot of a vertical form, the ledger was the least
legible thing on the page and the most important. **Every tile in the count strip is a
filter**, and there is a tile for every state a row can be in, so the numbers always add
up to the rows underneath - a strip that ignored the closed pull requests read "1 with
findings, 0, 0, 0" over a table of fifty.

**Workflows takes the same cards without the split**, because the console shape is three
separable things and a panel should take the ones it has the data to be honest about. It has
no ledger to put in a wide column: the runs page already owns the run list, with paging,
live updates and per-run actions, and a second copy in a settings panel would disagree with
the real one the first time either changed. So its single column stays a single column, and
its health strip **navigates instead of filtering** - each tile opens the nearest
corresponding run-list view, with a status filter where one exists, rather than pretending to
select rows this panel does not have. Those tiles count fleet-wide totals over different
populations and deliberately do not add up to anything.

Foreman's ledger is **fleet-wide**, which is the one thing no other surface shows: every
decision it has faced across every session, newest first, where before this the record
was readable only one session at a time through that session's drawer. Its strip is
folded from those rows and not from the live-session counts in the topbar - the two are
different populations by design, and a tile that disagreed with the rows under it would
make every other number on the panel worth nothing.

Deep links work for every category, and the whole list is stable enough to paste into an
issue: `#/settings/shipping`, `#/settings/task-sources`, `#/settings/models`. A link naming
a category this build does not have falls back to Display rather than a blank pane - the one
browser-scoped category, so a stale link can never open a panel that acts on GitHub.

**Status dots** on the rail say what each subsystem is doing without opening it, and they
move over the live channel - no polling, and right whenever the app is open, not only while
a panel is on screen. **GitHub Inspector** is green when it is switched on and live (reviews post
to GitHub); **Shipping** is amber when YOLO mode is armed; **Task sources** is red when a
source failed its last sweep; **Foreman** is purple when the auto-responder is on; **Trust**
is amber when YOLO is armed with a merge-without-review blind spot. The topbar ⚙ **gear
inherits the worst of them** - red over amber over green - so a subsystem that needs you
shows from the fleet; the gear's tooltip names what the dot means. Before the first status
arrives (a cold tab, a reconnect) the dots stay dark rather than claim an all-clear.

### Reaching a setting from the palette

Roughly seventy controls span the fourteen categories, so search is how you reach one you
half-remember without knowing which panel it lives in - and that search is the app-wide
<kbd>⌘</kbd><kbd>K</kbd> palette, not a settings-only box. See
[The palette (⌘K)](ui.md#the-palette-k) for the whole surface; what matters here is what it does
with a settings row.

Open it from anywhere, or from the **search box at the top of the rail**, which shows the
current chord as its hint; the topbar ⚙ gear keeps its one job of navigating to the page.
The settings index covers **controls, not content**: every switch, picker, model field and
sub-panel is in it, but repo names and PR numbers are not. A row **jumps** to its category
and flashes the exact control it named, so landing on "Soak time" puts you on the field
rather than at the top of Shipping.

Two of the boolean controls - **Format messages** and **Track Claude estimated cost** -
**flip inline** from the row without leaving the palette. The others jump, and that is the
honest answer rather than a shortcoming: a switch can only be flipped from a row when its
current value has actually been read, and the configs behind **Auto mode on dispatch** and
**Enable Mission Control skills** are polled by the Settings page alone. A palette that
opens over the fleet has not read them, so it takes you to the panel that has.

The **risky set** - YOLO mode, the GitHub Inspector's enable and mode, Live workflow delivery and
workflow Commands - never flips from a row under any circumstances: it always jumps,
so the consent copy that explains what merges, gets published, or runs branch-authored code
is on screen when it changes.

### Trust (who may act in which repository)

Repository candidates come from the **Repositories** family in **Settings → Setup**. Its indexed directories are
searched at every depth unless `MISSION_REPOS_MAX_DEPTH` limits the walk. Both ordinary and
bare clones are recognized; discovery stops at a repository instead of searching its contents.
Dependency directories, hidden folders other than bare `.bare` metadata, and descendant
symlinks are skipped. A symlink explicitly named as an indexed root is resolved normally.

Four subsystems act outside this app, and each keeps its own list of the repos it is allowed
to act in: Foreman sends live, Workflows deliver repairs and run Commands, the GitHub Inspector posts
reviews, and Shipping (YOLO) merges. **Settings → Trust** (`#/settings/trust`) is one table
over all four - a row per repository, a column per grant - so the whole surface of "what may
act where" is on one screen instead of scattered across four panels. Columns run local blast
radius first (Foreman, Workflows), then GitHub (GitHub Inspector, YOLO).

- **It is a view, not a new store.** Each column is the subsystem's existing allowlist;
  ticking a cell writes to that subsystem's own config through the same route its panel used
  to, and the daemon's four consent gates are unchanged. The Foreman, Workflows, GitHub Inspector and
  Shipping panels now show a grant **count** and a **Manage in Trust** link where their repo
  editors used to be - a grant is not the same permission in each column, which is the whole
  reason they stay four lists.
- **One column carries two capabilities**, and says so. Workflows stores a single allowlist
  that gates both Live repair delivery and Command-node execution, so the matrix draws
  one cell and its tooltip names both. Two columns over one stored list would flip together
  and lie about being separate grants; splitting them for real would take two stored lists
  first. Each capability still has its own switch in **Settings → Workflows**, so the cell is
  necessary for both and sufficient for neither.
- **Add several repositories at once.** The page is two panes side by side. **Add
  repositories**, on the left, lists every repository the workspace scan found that is not
  in the matrix yet: search it, tick any number (or **Select all shown**), type a path for a
  checkout the scan missed, and **Add** them in one batch. Each path is resolved and
  canonicalized first, so a typo is refused. **Trusted**, on the right, is the matrix with a
  filter of its own. Each pane scrolls inside itself, so the add controls never sit below a
  long table. The add list reads the workspace when the page opens and rescans it whenever the
  window regains focus or its tab becomes visible, so a repository you clone while Settings is
  open appears, and the **available** count rises, when you come back to the window.
- **New repositories start with three grants.** An added repo gets **Foreman sends live**,
  **Workflows act** and **GitHub Inspector posts reviews** straight away; **YOLO merges**
  stays off until you click its cell. Every default is one click to revoke. Because the
  Workflows cell also lets Commands run branch-authored code wherever **Allow workflow
  Commands** is on, the double-dagger footnote names a new repo as soon as it is added. The
  add waits until Foreman, Workflows and GitHub Inspector have all answered, and says which it
  is waiting for, so an add is never made while one of them is still loading.
- **A failed write is reported, not hidden.** The three grants are separate writes, so one
  can fail while the others land. The new row then holds only the grants that landed, and
  the pane names the ones that did not so you can click their cells to retry. If none of the
  three can be written, the repo is kept as an ungranted row on this machine, which survives
  a reload until its cells are granted. If that fallback cannot be saved either, no row is
  created: the pane says the add was lost and keeps your picks and typed path, so adding
  again is one click.
- **Repository labels use directory names.** Read-only repository labels normally show only
  the final directory name; hover the label to see its complete path. If a Trust warning names
  two repositories with the same directory name, it shows their full paths in the warning so
  the entries remain distinguishable. Repository inputs keep the full path because that is the
  value being edited.
- **Trust a whole folder.** With the **Trusted folders** flag on (the default), the add pane groups
  repositories under each indexed directory with a switch that trusts every repository in it,
  and a typed folder path trusts and indexes that folder. The matrix draws each trusted folder
  as one collapsible row, collapsed by default, with the repositories it covers nested under it
  and a remove button that names the repositories that lose trust before anything changes. That
  list comes from the pane's last view, so it says when it is unknown or may be incomplete.
  A repository that arrives in a trusted folder later is tagged **new** until you press **Mark
  seen**. See [Trusted folders](configuration.md#trusted-folders) and
  [New arrivals](configuration.md#new-arrivals).
- **Worktrees count too.** A grant names the **repo**, so a session in any worktree of a
  granted repo is covered, wherever that worktree lives on disk.
- **Bare clones count too.** Add the bare repository or one of its linked worktrees. Trust
  records the bare Git directory as the owner, including when it is named `.git`, rather
  than granting the containing folder. Tasks use the same owner and run in linked checkouts.
- **The first-run tour ends here.** The last three stops of **Set up this machine** walk from
  the Trust row in the rail to the matrix and its add pane, and the tour leaves you on this
  page. It clicks no cell: the walkthrough explains the grants, and every one of them is still
  a deliberate click of your own. See [the guided tours](ui.md#set-up-this-machine).
- **The blind spot is visible.** If YOLO may merge in a repo the GitHub Inspector may not review,
  nothing there can ever qualify - the merge cell and the empty review cell both go amber, and
  a footnote offers the two fixes in place: **grant the review**, or **revoke the merge**.
  Shipping's own dependency warnings link straight here. The rail's Trust dot carries it, so
  the trap is visible from any other category.
- **So is the heaviest grant.** While workflow Commands are switched on, every granted
  Workflows cell flies a **double dagger** and a footnote names those repositories: a Command
  node may run branch-authored code there with the daemon's filesystem authority, and it is
  not a sandbox. **Turn Commands off** is offered in place. This one is not a contradiction like
  the merge trap - nothing is stuck - it is flagged because a cell reading "allowed" cannot
  show that on its own. That footnote matters more than it used to: **Allow workflow Commands**
  now ships on, so on a machine nobody reconfigured, granting the Workflows cell is the whole
  decision and the confirm dialog behind the switch is never shown. The empty allowlist is what
  keeps that safe - a fresh install can run a Command nowhere - and this footnote, plus the
  rail's Trust dot, is what stays visible once you grant one.
- **The warning outlives the connection.** Both surfaces remember the last **confirmed**
  arming, so a failed config poll cannot retire them. This is a deliberate exception to the
  daemon-reading rule everywhere else in Settings, where a failed read becomes "unknown" and
  replaces the last good value: that is right for a switch, whose stale posture must never be
  drawn as current, and wrong for a safety claim, which would then switch itself off five
  seconds after the daemon went quiet. Nothing about an unreachable daemon disarms the switch
  it is storing. While the config is unreadable the footnote says so and stops naming
  repositories - it cannot see which - but it does not go silent, and it is never invented:
  a page that has never read a config claims nothing.

Local plan-only scheduling saves and explicitly approves the complete immutable bundle, then
creates phases with typed `planInputs` and exact `planPrerequisites`. Local Plan Validation or
another review-only workflow validates the frozen approved text; explicit None uses
`publish_plan`. Publication releases only the matching artifact edge. Code-phase and mixed-task
merge edges stay blocked until their normal publication condition. Missing tools never permit
fallback writes into Git. Settings backups preserve the preferences; back up the Mission state
home separately to retain plan contents and their daemon ledger.

## Resident skill catalog

**Residents > Skill sources** indexes global skills and operator-registered folders, independently
of the Mission skill switches in Settings. It reads each skill's `name` and `description` from
YAML frontmatter, including folded descriptions, and reports source problems in place. The index
is fetched on demand, not streamed to every dashboard. **Rescan** adopts filesystem changes.
Rescans and source saves share a one-second cooldown after completion across windows and local
API clients. An early retry reports how long to wait without starting another scan or changing
registrations. The panel briefly disables its source controls after a request before allowing
another action.
Concurrent source edits are compared against the list a window loaded. A stale add or removal
is refused and refreshes the list so the operator can review it before retrying.
If restored registrations have an invalid shape, the catalog still shows global skills and
explains the problem. **Reset source list** explicitly replaces those invalid registrations
with an empty list before new folders can be added. Reads and rescans leave the stored value
intact, and a reset also refuses a stale revision.

The predefined roots are Mission Control's `skills/`, `~/.claude/skills`,
`~/.agents/skills`, and the daemon's `$CODEX_HOME/skills` or `~/.codex/skills`. Additional folders
must be absolute or start with `~/`; broad roots and canonical duplicates are refused. Child
directory links resolving to the home directory or an ancestor are also refused. Claude entries
are omitted only when their resolved directory is already indexed by the Mission Control source;
independent `mission-*` skills remain indexed. Enumeration is bounded to 5,000 entries per source,
including the source root, each SKILL.md read, ordinary files and hidden entries. An over-limit source reports
truncation; the retained subset follows filesystem enumeration order. The complete serialized
catalog is capped at 4 MiB, including source metadata, escaped descriptions and scan problems.
Scanning stops before retaining an entry that would exceed that total; the panel explicitly
reports the partial catalog. Remove unneeded sources or shorten descriptions, then rescan.
The
`residents.skillSources` setting stores stable ids and paths, backed up under
`resident-skill-sources`. Skill content is never included in settings backups.

This catalog is read-only with respect to the skills themselves. It currently offers no profile
selection because neither harness has a verified frozen-isolation mechanism. See
[Residents](residents.md#skill-sources) for the launch policy and current limitation.

## Let a session change the theme

Turn on **Allow sessions to access Mission Control settings** in **Settings > Trust** in the
desktop app. A fresh or upgraded installation starts with it off. Then ask a registered session **“Switch Mission Control to Daylight.”** The session can use
`mission_settings` to find “theme”, read `ui.skin` and its choices, and set it to `daylight`.
Ask **“Which theme am I using?”** for a read. The result applies to this installation and
open dashboards repaint as soon as the change is saved.

To revoke access, turn off **Allow sessions to access
Mission Control settings** in **Settings > Trust** in the desktop app. The next request from any
session is refused, including requests from sessions that are already running. The choice survives
restart and settings snapshot restores. You can re-enable access with the same desktop control.
Browser dashboards show the active choice. The Trust preference must be on to use the tool.


## Discover and edit typed settings

Ask a registered session to look up a preference by its label or purpose. For example,
“Find the Claude session runtime and set it to Terminal pane” discovers
`harnesses.sessionRuntime.claude`. Use `get` on an exact key for the current value and
available choices. If it returns `nextChoiceCursor`, pass that cursor back in a new `get`
for the same key. `set` returns the selected field after the owner saves it.

A list replacement such as `skills.grillFirstKinds` requires the version returned by
`get`. Read again before retrying a stale replacement. The tool routes edits to the
same owners as the dashboard, and the [coverage inventory](session-settings-inventory.md)
lists the owner and access for each Settings control. Changes that require operator
confirmation, such as a backup limit that would delete copies, are made in Settings.
Use Settings > Foreman to change the automatic wrap-up exclusions and Settings > Reports
to edit the guidance given to future sessions.

Contributors can follow the [setting onboarding guide](../CONTRIBUTING.md#onboard-a-setting).

Specialized preferences use the same operations. Ask a session to find “Resident names on cards”
and set `featureFlags.resident-card-names` to `false`. Open dashboards receive the
same live update as a click in Feature flags. Use `repoIndex.directories` with a version from
`get` to edit indexed roots, or find a task source by name to edit one of its supported fields.

A protected response names the panel where the operator can act. Trust grants, credentials, the
feature flag master switch, microphone arming and other settings that confer authority stay with
the operator. The dashboard handles changes that shorten retention or require native confirmation.
Build and preview gates control which settings are discoverable.
