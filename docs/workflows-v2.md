# Workflows V2 (preview)

Workflows V2 is a second engine for [workflows](workflows.md). It does the same job with fewer rules:
a session hands in its work, judges review it, and their findings go back in one message until the
work passes or an inbox card asks you what to do.

It is off until you turn on **Workflows V2** under **Settings > Feature flags**. The preview is
opt-in, so **Enable all feature flags** leaves it off. Each workflow belongs to one engine for good.
Everything in [Workflows](workflows.md) keeps describing V1, which V2 doesn't change.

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
3. **The judges review the copy.** Each stage's judges run together. A judge that can't run is tried
   again for about an hour and then skipped with a note.
4. **Findings go back.** When a stage has finished and a judge wants changes, the session gets every
   finding of that stage in one message, once it is idle. A judge that passed isn't asked again in
   later rounds, unless the workflow says to recheck it after a repair, or **Skip judges that already
   passed** is off in **Settings > Workflows**.
5. **Steps run.** A Session Action in the workflow, such as **Pull Request**, starts once the judges
   before it have passed the work. See [Steps](#steps).
6. **The work passes** when every judge has passed it and every step is over. If a judge or a step
   was skipped or switched off, the run says **Passed with notes** and lists why.

A restart of Mission Control at any point carries on from there.

## A task with a V2 workflow

A task can name a V2 workflow when it is created, while it waits in the backlog, or when it is given
to a session that is already there. It needs a published version, and Live delivery that is allowed
for its repository. Foreman doesn't have to be on, and the preview only has to be on when you choose
the workflow, not when the task starts.

- **Its first prompt** says who reviews the work, how to hand it in with `submit_work`, and that it may
  commit but not push. It doesn't mention `submit_workflow_evidence`, which V2 doesn't take.
- **The workflow is bound to the session** as soon as its conversation is known, once for all of the
  task's repositories. If that fails, it is tried again whenever the task or the session changes. A
  workflow you unbind from a task stays unbound for that conversation.
- **It starts by itself**, even when the workflow is set to start by hand. That setting is for sessions
  you bind yourself.
- **The task stays open** while its run does. Ending the task stops the run.

## Steps

A step asks the session to do something. It is sent once, when the session is idle, as one message
that names every repository the work changed. After that Mission Control only watches.

| The step ends with | It is done when | If the session stops first |
|---|---|---|
| The session's turn | That turn ends, or the session submits | The message is sent again twice, in case the session never started on it. Then the step is skipped |
| A new commit | A repository's newest commit has changed | Two reminders, then the step is skipped |
| A pull request | The turn is over and every repository that changed has one | Two reminders, then the run finishes and a card tells you |

A step whose skill can't be used is sent without it, with a note. **Skip this step** on the run page
goes on without it. Judges after a step look at a new copy of the work, together with the evidence the
session attached during the step.

**Pull requests** are looked up on GitHub by the branch each checkout is on. An open one counts. A
merged one counts if it was merged after the run started or holds exactly this work. A closed one
doesn't. Mission Control doesn't check the title, the description or the files. The step is sent even if a pull request is open
already, because the last repairs still have to be pushed.

- A repository that isn't on GitHub, or work with nothing to publish, needs none. The notes say so.
- When GitHub doesn't answer, it is asked again like a judge that can't run. When its limit is used
  up, the run waits until GitHub's own reset time. If it never answers, the run finishes with a note and
  without a card.
- When every pull request is merged before the judges passed the work, the run ends as **Not reviewed**.
- With **Track CI failures** on, the step also asks the session to follow the checks before its turn ends.

What the session reads before it writes a pull request is never refused, whatever its run is doing. It
includes who passed the work, and the open findings and notes the description has to list.

**When a run finishes** it leaves later work alone: nothing is reminded and no new run starts by itself.
Its notes name commits the judges never saw, commits that weren't pushed, and files that weren't
committed. **Review again** starts another run.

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
| A judge | It answers, or it is skipped after about an hour of tries |
| A message to arrive | It is sent again |
| A session that is gone | The task's next session takes the run over and gets the findings again. The run ends with its task, or after 24 hours |
| A step | It is done, it is skipped after its reminders, or you skip it |
| GitHub | It answers, or its limit resets. After about an hour of tries the run finishes with a note |
| A card | Your answer. The card about judges that can't run also closes when one can |

Four waits have no time limit: a workflow you start by hand, Preview delivery, a session you paused,
and a session whose turns Mission Control can't see the end of. The last one is a Gemini session in a
terminal, or a session without Mission Control's hooks. It has to submit by itself, or you submit for
it. At a step, such a session's new commit or pull request ends the step, and so does submitting.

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
| No judge could run | Every judge that was due in this round was skipped because it couldn't run | Continue without review, stop the run |
| No pull request | The run has finished, and a repository it changed has no pull request | Ask the session again, close the card |

While **No judge could run** is open, one of those judges is tried again every ten minutes. When one
answers, the card closes and the others get their turn too. If you continue without a review, the run
ends as **Not reviewed**.

**No pull request** doesn't hold anything up, because its run is over. It closes by itself when the pull
request appears.

With more rounds you can add a note. The session gets it above the findings.

When the workflow says to switch a judge off at its limit, no card opens: the judge is switched off,
and the run's notes say so.

## The run page

**Runs** lists V1 and V2 runs together. A V2 run has "(V2)" after its workflow's name. Its page says in
one sentence what is going on and when that changes by itself, and shows its pull requests, the open
findings and what each judge said in the newest round. **What happened** lists the newest events: rounds, reminders,
failed turns and what was done about them. The buttons are the ones that do something right now:

- **Submit now** has the judges review the work as it is, without waiting for the session.
- **Review again** starts a new run of the same work after one has ended.
- **Skip this step** goes on without the step the session is at.
- **Stop** ends the run. The work and the results are kept.

With Preview delivery nothing is typed into the session. The page shows the message with **Copy
message**, and you pass it on yourself.
The same happens to findings that are still waiting when you switch the binding to Preview, turn Live
delivery off or take back the repository's trust.

## What isn't there yet

The preview grows in phases. For now, a V2 workflow:

- is created, published and bound through the API. It isn't in the Library or in any picker yet.
- can't have Commands. Publishing one with a Command is refused.
- can be given to a task through the API and MCP, but isn't in any picker. An ensemble or a local plan
  can't use one.
- keeps its session where it is: the session can't move to a terminal or be put to sleep.

The built-in Session Action **Gather Evidence** asks the session to show the next judges that the work
does what was asked. Only V2 workflows can use it, because it hands its evidence in with `submit_work`.

Turning the preview off stops new V2 workflows and new bindings. Runs that are already open go on to
their end, and a task that already names a V2 workflow still gets it.

## For developers

| What | Where |
|---|---|
| Lists stored in the database, card choices, labels, what isn't open yet | `src/shared/workflow-v2/` |
| Engine, store, judges, messages, cards | `src/server/workflows-v2/` |
| Run page | `src/web/workflows-v2/` |
| Tables | `workflow2_*` in `src/server/db.ts` |
| Copies | `refs/mission-control/workflows-v2/` in the repository, evidence and diffs in `workflow-v2-evidence/` under the state directory |

`decide.ts` is a pure function: the facts of a run in, what to do next out. The engine writes each
step to the database before it carries it out, and looks at every open run again every five seconds,
so a missed event costs seconds and nothing hangs on it. Every waiting time is in `times.ts`.
`MISSION_WORKFLOWS_V2_TIME_SCALE` multiplies all of them, for tests.

`members/step.ts` runs the steps, and `pull-requests.ts` answers which repositories have their pull
request. `bindings.ts` binds a launched task, on every event of its task or session and at start-up.
`leftovers.ts` writes the notes about work the judges never saw. The launch text comes from
`instructions.ts` and reaches the dispatcher through the router, so a launch asks which engine it has
without importing V2.

`tend.ts` looks after the bound sessions while the work is with them. `quiet.ts` decides, as a pure
function, whether a session has stopped on its own, and gives the reason when it hasn't. A provider's
failures are counted in the run's `outage_json` by `outage.ts`, which also holds the list of retries.
How a terminal session's turn ended comes from its transcript, through `turnEnd` in the harness's
transcript spec. A harness that can't tell has `null` there.

The two engines don't import each other. V2 reads shared workflow code through
`src/server/workflows-v2/library.ts` alone (Oxlint `repository/workflow-engine-boundary`), and the
rest of the daemon reaches both through the
[workflow engine router](agent-guides/architecture.md#workflow-engine-routing).
Copies and evidence follow the limits in
[workflow retention](workflows.md#retention-history-exports-and-workflow-health).
