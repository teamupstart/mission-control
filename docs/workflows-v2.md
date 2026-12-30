# Workflows V2 (preview)

Workflows V2 is a second engine for [workflows](workflows.md). It does the same job with fewer rules:
a session hands in its work, Commands and judges check it, and what they find goes back in one message
until the work passes or an inbox card asks you what to do.

It is off until you turn on **Workflows V2** under **Settings > Feature flags**. The preview is
opt-in, so **Enable all feature flags** leaves it off. Each workflow belongs to one engine for good.
Everything in [Workflows](workflows.md) keeps describing V1, which V2 doesn't change.

## Make one and use it

**In the Library**, **New workflow** asks whether you want V1 or V2. The builder is the same one,
without the settings V2 doesn't have: final gate, evidence preflight, repair resumption and
**Optional after execution error**. The trigger **When the session submits its work** replaces
**Foreman complete**. **Duplicate** makes a copy on the same engine.

**Bind a workflow** to a running session offers V2 workflows as "Name (V2)". **Bind only** waits for
the session to submit. **Submit now** has the judges review the work as it is. It starts a run, or
the next round of the open one. Switching a session between a V1 and a V2 workflow unbinds the old
one first, so if the second step is refused the session is left without a workflow and the dialog
says why.

Every other place where you choose a workflow lists V2 workflows as soon as V2 can run them there
([what isn't there yet](#what-isnt-there-yet)). While the preview is on, or once you have a V2
workflow or run, the [Library](library-and-line.md#v1-and-v2-workflows) and **Runs** say which engine
each one uses and can filter by it.

**From a session**, the [`workflow_library` tool](workflows.md#workflow-authoring-through-mcp) takes
`engine: "v2"` when it creates or validates a workflow, and names the engine of every workflow it
reads. Its `request_publish` can't move a session's V2 binding to the new version yet, so
`rebindMyBinding` is refused for one. Bind the session to the new version from the dashboard instead.

## One run

1. **The session submits.** It calls the MCP tool `submit_work` with a summary and, if it has any,
   evidence: files, screenshots, or commands with their exit code and output. A submission for a
   bound session is always accepted. An item that can't be kept is named in the reply, and the rest
   goes ahead.
2. **Mission Control copies the work.** Everything in the task's checkouts except ignored files is
   copied, committed or not, without touching the branch, the index or a file. What the session does
   later changes nothing the judges are given. A copy that fails is tried again for two minutes. Then
   the judges get the last commit, or the summary and the evidence alone if the repository can't be
   read at all, and a note says what was missing.
3. **The judges review the copy.** Each stage's members run together. A judge that can't run is tried
   again for about an hour and then skipped with a note. Judges also get the result of every Command,
   with the end of its output. [Commands](#commands) run in the session's own checkout.
4. **Findings go back.** When a stage has finished and a judge wants changes or a Command failed, the session gets every
   finding of that stage in one message, once it is idle. A judge that passed isn't asked again in
   later rounds, unless the workflow says to recheck it after a repair, or **Skip judges that already
   passed** is off in **Settings > Workflows**.
5. **The work passes** when every judge and Command has passed it. If one was skipped or switched off, the
   run says **Passed with notes** and lists why.

A restart of Mission Control at any point carries on from there.

## Commands

A workflow uses the Commands you set in [Library > Commands](library-and-line.md#commands), with the
same command lines, per-repository exceptions, time limits and allowed runs as V1. Where they run and
what a problem leads to is different:

- **They run in the session's own checkout**, where everything is installed already, uncommitted files
  included. The Commands of one run take turns. V1 and V2 together stay within one limit on Commands
  running at once.
- **A Command runs again in every round** until its allowed runs are used up. For tests, lint,
  typecheck, build and documentation that is one run unless you raise **How often this Command may run**. After that the
  judges get its earlier result. A restart, or a Command that never started, uses none.
- **A task with several repositories** runs it once in each changed one. Together that is one run, and
  it fails if any of them fails.

| What happened | Result |
|---|---|
| Exit code 0 | Passed |
| Any other exit code | Failed. The session gets the end of the output |
| It took longer than its time limit | Failed, with what it printed until then |
| It was killed, or couldn't start for another reason | Tried once more, then failed |
| No Command is set for the repository | Skipped with a note, also on **Block** |
| Commands are off, the repository isn't trusted, or the tool isn't there | The Command's own setting: **Skip** goes on with a note, **Block** opens a card |
| Its allowed runs are used up | The same setting |

The last 64 KB of the output are kept with the run. The session and the judges get the last 4,000
characters, and the session can read the rest with `read_workflow_command_output`. When a Command looks
like it doesn't belong to the repository, such as `make test` without a Makefile, the session can
propose the right one with `configure_workflow_command`. You confirm it in the inbox, and the run that
failed doesn't count.

If Mission Control stops in the middle of a Command, it ends the Command's processes at the next start
and runs it again. When it can't tell for two minutes whether they are gone, it runs the Command anyway
and says so in a note.

**CodeRabbit** reviews a temporary checkout of the round's copy, which is removed afterwards. Findings at
its severity or above go back to the session. If it gives no result, for any reason, it is skipped with
a note, whatever its setting says.

**Local Inspector** is a judge that is kept in the list of Commands. It is one model call, on the provider
and model of [GitHub Inspector](inspector-and-shipping.md), with the repository's own brief and rules.
On Claude it can open files in the checkout. On other providers it reviews the diff alone, and the run
says so. A finding stays open until it says that it is gone. It is skipped with a note when its preview,
Inspector or **Review in the workflow before the pull request opens** is off, the repository isn't
trusted, its allowed runs are used up, or it can't run for about an hour. It never opens a card: at the
judge limit, or when no repair rounds are left, it is switched off for the run. It runs nothing, so it
also works while Commands are switched off.

Of CodeRabbit's and Local Inspector's lists of findings, the first 64 KB are kept, with a note when a
list was longer. The findings that go back to the session don't depend on it.

## A run keeps itself going

**A session that forgets to submit** is reminded once, two minutes after it stopped. If it stops
again without a word, Mission Control submits the work as it is, with the last thing the session said
as its summary. There is one reminder per run. When you were the last to write to the session, or
pressed Stop, it is left alone for ten minutes instead of two. What a task was launched with doesn't
count as writing to it. Before the first round nothing is
submitted while there is nothing to review: no changed files, no evidence and no saved plan.

A session isn't reminded or submitted for while it waits for something. The run page says what that
is, and so does the session's card when no run is open yet or you may need to do something.

| Waiting for | What ends it |
|---|---|
| The session to finish its work | It submits. Otherwise one reminder, then Mission Control submits |
| Queued messages, or its sub-agents | They finish. After an hour without a sign of life they no longer count |
| You, on a question the session asked | Your answer |
| A wait the session declared | The session goes on, or the time it gave runs out |
| A blocker the session reported | The session or you clear it |
| A session whose turn failed | It is told to go on after 10 minutes, then after 20, 40 and so on up to 6 hours |
| A session that hit its usage limit | It is told to go on a minute after the limit resets |
| A conversation that is too long to go on | You compact it, or the task gets a new session |
| The copy | Two minutes of tries, then the last commit or the evidence alone |
| A judge, or Local Inspector | It answers, or it is skipped after about an hour of tries |
| A Command | It ends, or its time limit does it |
| Processes an earlier Command left behind | They are ended. After two minutes of tries the next Command starts anyway |
| A message to arrive | It is sent again |
| A session that is gone | The task's next session takes the run over and gets the findings again. The run ends with its task, or after 24 hours |
| A card | Your answer. The card about judges that can't run also closes when one can |

Four waits have no time limit: a workflow you start by hand, Preview delivery, a session you paused,
and a session whose turns Mission Control can't see the end of. The last one is a Gemini session in a
terminal, or a session without Mission Control's hooks. It has to submit by itself, or you submit for
it. The same goes for a session whose last turn has no end in its transcript.

**A judge that can't run** is tried again after 1, 2, 4, 8, 15, 15 and 15 minutes. These are tries, not
hours on the clock, so a computer that sleeps doesn't use them up. When Claude is out of usage and
**Workflow Persona model fallback** is on in **Settings > Feature flags**, the judge runs on Codex
instead. When the work is too long for a judge's model, it gets a shortened version, and is skipped if
that is still too long. The run's notes say so each time.

**A message** the session doesn't take is tried again after 10 seconds, then after longer and longer
up to an hour. If Mission Control can't tell whether a message arrived, it looks for a sign that the
session went on. Without one it sends the message again, marked as a possible repeat. The run page
offers the text to copy meanwhile.

## When a run asks you

A run that can't go on without you opens a card in the inbox. The card stays until you answer it or
its reason is gone, also after a restart and after the session has ended. **Remind me later** puts it aside.

| Card | When | Choices |
|---|---|---|
| Repair rounds used up | The last allowed repair round still has findings | 5 more rounds, 15 more rounds, accept the work as it is, stop the run |
| A judge reached its limit | One judge sent the work back more often than the workflow allows, and the workflow says to ask you | 5 more rounds for that judge, 15 more rounds, switch the judge off, stop the run |
| A Command can't run | It is set to **Block**, and Commands are off, the repository isn't trusted, the tool isn't there, or its allowed runs are used up | Try again, which allows one more run, skip it for this run, stop the run |
| No judge could run | Every judge that was due in this round was skipped because it couldn't run | Continue without review, stop the run |

While **No judge could run** is open, one of those judges is tried again every ten minutes. When one
answers, the card closes and the others get their turn too. If you continue without a review, the run
ends as **Not reviewed**.

With more rounds you can add a note. The session gets it above the findings.

When the workflow says to switch a judge off at its limit, no card opens: the judge is switched off,
and the run's notes say so.

## The run page

**Runs** lists V1 and V2 runs together, each marked with its engine. The page of a V2 run says in one
sentence what is going on and when that changes by itself. It keeps itself current, and shows:

- the open findings, and what each judge and Command said in the newest round;
- **Commands**: each Command's line, exit code, time and, with **Show output**, what it printed. If a
  Command wasn't run again, that is its last result;
- **Rounds**: any round's summary, the changes the judges got, and everything that was said. The page
  follows the newest round until you pick another;
- **Evidence**: images, text and what the commands the session ran printed. Something the session
  attached in an earlier review says so;
- **Messages to the session**: every message of this run, with its text;
- **What happened**: rounds, reminders, failed turns and what was done about them.

The buttons are the ones that do something right now:

- **Submit now** has the judges review the work as it is, without waiting for the session.
- **Review again** starts a new run of the same work after one has ended.
- **Give more rounds** lets the judges send the work back more often, in this run only.
- **Critical feedback**, at a judge, tells it what matters most in every later round of this run.
- **Switch off**, at a judge, goes on without it. The run then ends as **Passed with notes** at best.
- **Download run** saves everything on the page as a JSON file.
- **Stop** ends the run. The work and the results are kept.

The session's **Workflows** tab and its Board card show the same stages, and the Line and the inbox
count V2 runs like V1's.

With Preview delivery nothing is typed into the session. The page shows the message with **Copy
message**, and you pass it on yourself.
The same happens to findings that are still waiting when you switch the binding to Preview, turn Live
delivery off or take back the repository's trust.

## Share a workflow as a file

**Export**, on a V2 workflow in the builder, saves it as one JSON file: the draft, or a published
version. The file holds the full text of every Persona and Session Action it uses, built-in ones
included. It names the Commands it uses, but never has your command lines, folders or trusted
repositories. Export also works while the preview is off.

**Import**, on the Library's Workflows shelf and above the builder's list, opens such a file and shows
what is in it before anything is saved: the stages, the settings, every Persona and Session Action
with its full text, and what is good to know. **Add workflow** then adds it as a published workflow,
ready to bind.

- **What you already have is used.** A Persona or Session Action of yours with the same text and
  settings is used as it is, whatever it is called. So importing a file again adds only another
  workflow. If several of yours are equal, the same built-in comes first, then the same name, then
  the oldest. An archived one doesn't count.
- **A name you already use** becomes "Name (imported)", then "Name (imported) 2".
- **Repository access is never given by the file.** If a new Persona asks for it, there is a box for
  it, and the box is off. Your own Personas keep what they have.
- **If something changed since you looked**, nothing is added and you see the new preview.

Some things are pointed out, and don't stop the import: the file was edited after it was exported, a
provider, model or effort you don't have (your default is used instead), a skill you don't have, a
Command that isn't set, a built-in whose text differs from yours, a new name, and findings that can't
be typed into the session because live delivery is off or no repository is trusted yet.

These stop it: a file that isn't a workflow file, comes from a newer Mission Control, or holds a V1
workflow; a field, step type or Command this Mission Control doesn't know, named in the message; a
workflow that is too large to publish; and anything else that publishing refuses, such as a
[Session Action, for now](#what-isnt-there-yet).

### The file

| Field | What it holds |
|---|---|
| `format`, `formatVersion` | `mission-control-workflow` and `1`. A newer version is refused |
| `exportedAt`, `appVersion` | When, and by which Mission Control |
| `workflow` | `engine` (`v2`), `name`, `description`, `graph` and `settings` |
| `workflow.graph` | Steps and connections as in a draft. `personaId` and `sessionActionId` are keys in the two lists below |
| `workflow.settings` | `start`, `delivery`, `maxRepairRounds`, and `judgeLimit` with `rounds` and `then` |
| `personas` | `key`, `sha256`, `builtinId`, `name`, `description`, `guidanceMarkdown`, `runner`, `model`, `effort`, and `requests.repositoryAccess` |
| `sessionActions` | `key`, `sha256`, `builtinId`, `name`, `description`, `promptMarkdown`, `requiredSkillId`, `completion` |
| `sha256` | The hash of everything else in the file |

Hashes are SHA-256 of the canonical JSON. A Persona's covers its guidance, provider, model and effort.
A Session Action's covers its text, its skill and how it ends. A hash that doesn't match says that the
file was edited and nothing more: what is reused is decided by hashes worked out from the content.

## What isn't there yet

The preview grows in phases. For now, a V2 workflow:

- can have judges and Commands. Publishing one with a Session Action is refused.
- can't be given to a task before it starts, to an ensemble or to a local plan.
- keeps its session where it is: the session can't move to a terminal or be put to sleep.

Turning the preview off stops new V2 workflows and new bindings. Runs that are already open go on to
their end. The V2 workflows and runs you have stay listed and marked. Without any, nothing in the
dashboard mentions V2.

## For developers

| What | Where |
|---|---|
| Lists stored in the database, card choices, labels, what isn't open yet | `src/shared/workflow-v2/` |
| Engine, store, messages, cards | `src/server/workflows-v2/` |
| Judges, Commands, CodeRabbit, Local Inspector | `src/server/workflows-v2/members/` |
| Run page and session view | `src/web/workflows-v2/`. `sections.ts` lists the page's sections in order |
| The workflow file: format and refusals, export and import | `src/shared/workflow-v2/share.ts`, `src/server/workflows-v2/share.ts` and `share-routes.ts` |
| Which workflows a picker offers | `src/web/workflows/pickable.ts` |
| Tables | `workflow2_*` in `src/server/db.ts` |
| Copies | `refs/mission-control/workflows-v2/` in the repository, evidence, diffs and Command output in `workflow-v2-evidence/` under the state directory. CodeRabbit's temporary checkouts are in `workflow-v2-checkouts/` |

`decide.ts` is a pure function: the facts of a run in, what to do next out. The engine writes each
step to the database before it carries it out, and looks at every open run again every five seconds,
so a missed event costs seconds and nothing hangs on it. Every waiting time is in `times.ts`.
`MISSION_WORKFLOWS_V2_TIME_SCALE` multiplies all of them, for tests.

`tend.ts` looks after the bound sessions while the work is with them. `quiet.ts` decides, as a pure
function, whether a session has stopped on its own, and gives the reason when it hasn't. A provider's
failures are counted in the run's `outage_json` by `outage.ts`, which also holds the list of retries.
How a terminal session's turn ended comes from its transcript, through `turnEnd` in the harness's
transcript spec. A harness that can't tell has `null` there.

A Command's process is written to its row (`process_json`) before it may start and cleared when its
whole process group is gone. `processes.ts` ends what a stopped daemon left behind. If the process that
watches a Command was killed as well, nobody can prove whose group it is, so it is never signalled, and
the two minutes apply. Judges and Local Inspector share one loop for model calls, `members/ask-model.ts`.

The two engines don't import each other. V2 reads shared workflow code through
`src/server/workflows-v2/library.ts` alone (Oxlint `repository/workflow-engine-boundary`), and the
rest of the daemon reaches both through the
[workflow engine router](agent-guides/architecture.md#workflow-engine-routing).
Copies and evidence follow the limits in
[workflow retention](workflows.md#retention-history-exports-and-workflow-health).
