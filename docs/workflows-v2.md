# Workflows V2 (preview)

Workflows V2 is a second engine for [workflows](workflows.md). It does the same job with fewer rules:
a session hands in its work, judges review it, and their findings go back in one message until the
work passes or an inbox card asks you what to do.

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
3. **The judges review the copy.** Each stage's judges run together. A judge that can't run is tried
   again for about an hour and then skipped with a note.
4. **Findings go back.** When a stage has finished and a judge wants changes, the session gets every
   finding of that stage in one message, once it is idle. A judge that passed isn't asked again in
   later rounds, unless the workflow says to recheck it after a repair, or **Skip judges that already
   passed** is off in **Settings > Workflows**.
5. **The work passes** when every judge has passed it. If a judge was skipped or switched off, the
   run says **Passed with notes** and lists why.

A restart of Mission Control at any point carries on from there.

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
| A card | Your answer. The card about judges that can't run also closes when one can |

Four waits have no time limit: a workflow you start by hand, Preview delivery, a session you paused,
and a session whose turns Mission Control can't see the end of. The last one is a Gemini session in a
terminal, or a session without Mission Control's hooks. It has to submit by itself, or you submit for
it.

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

While **No judge could run** is open, one of those judges is tried again every ten minutes. When one
answers, the card closes and the others get their turn too. If you continue without a review, the run
ends as **Not reviewed**.

With more rounds you can add a note. The session gets it above the findings.

When the workflow says to switch a judge off at its limit, no card opens: the judge is switched off,
and the run's notes say so.

## The run page

**Runs** lists V1 and V2 runs together, each marked with its engine. The page of a V2 run says in one
sentence what is going on and when that changes by itself. It keeps itself current, and shows:

- the open findings, and what each judge said in the newest round;
- **Rounds**: any round's summary, the changes the judges got, and everything they said. The page
  follows the newest round until you pick another;
- **Evidence**: images, text and what each command printed. Something the session attached in an
  earlier review says so;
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

## What isn't there yet

The preview grows in phases. For now, a V2 workflow:

- can only have judges. Publishing one with a Command or a Session Action is refused.
- can't be given to a task before it starts, to an ensemble or to a local plan.
- keeps its session where it is: the session can't move to a terminal or be put to sleep.

Turning the preview off stops new V2 workflows and new bindings. Runs that are already open go on to
their end. The V2 workflows and runs you have stay listed and marked. Without any, nothing in the
dashboard mentions V2.

## For developers

| What | Where |
|---|---|
| Lists stored in the database, card choices, labels, what isn't open yet | `src/shared/workflow-v2/` |
| Engine, store, judges, messages, cards | `src/server/workflows-v2/` |
| Run page and session view | `src/web/workflows-v2/`. `sections.ts` lists the page's sections in order |
| Which workflows a picker offers | `src/web/workflows/pickable.ts` |
| Tables | `workflow2_*` in `src/server/db.ts` |
| Copies | `refs/mission-control/workflows-v2/` in the repository, evidence and diffs in `workflow-v2-evidence/` under the state directory |

`decide.ts` is a pure function: the facts of a run in, what to do next out. The engine writes each
step to the database before it carries it out, and looks at every open run again every five seconds,
so a missed event costs seconds and nothing hangs on it. Every waiting time is in `times.ts`.
`MISSION_WORKFLOWS_V2_TIME_SCALE` multiplies all of them, for tests.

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
