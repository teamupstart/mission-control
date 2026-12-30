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
   later changes nothing the judges are given. A copy that fails is tried again.
3. **The judges review the copy.** Each stage's judges run together. A judge that can't run is tried
   again until it can, and the work never passes without it.
4. **Findings go back.** When a stage has finished and a judge wants changes, the session gets every
   finding of that stage in one message, once it is idle. A judge that passed isn't asked again in
   later rounds, unless the workflow says to recheck it after a repair, or **Skip judges that already
   passed** is off in **Settings > Workflows**.
5. **The work passes** when every judge has passed it. If a judge was skipped or switched off, the
   run says **Passed with notes** and lists why.

A restart of Mission Control at any point carries on from there. If it stopped in the middle of
typing a message, the message isn't sent twice: the run page says that it may not have arrived, and
offers its text to copy.

## When a run asks you

A run that can't go on without you opens a card in the inbox. The card stays until you answer it,
also after a restart and after the session has ended. **Remind me later** puts it aside.

| Card | When | Choices |
|---|---|---|
| Repair rounds used up | The last allowed repair round still has findings | 5 more rounds, 15 more rounds, accept the work as it is, stop the run |
| A judge reached its limit | One judge sent the work back more often than the workflow allows, and the workflow says to ask you | 5 more rounds for that judge, 15 more rounds, switch the judge off, stop the run |

With more rounds you can add a note. The session gets it above the findings.

When the workflow says to switch a judge off at its limit, no card opens: the judge is switched off,
and the run's notes say so.

## The run page

**Runs** lists V1 and V2 runs together. A V2 run has "(V2)" after its workflow's name. Its page says in
one sentence what is going on, and shows the open findings and what each judge said in the newest
round. The buttons are the ones that do something right now:

- **Submit now** has the judges review the work as it is, without waiting for the session.
- **Review again** starts a new run of the same work after one has ended.
- **Stop** ends the run. The work and the results are kept.

With Preview delivery nothing is typed into the session. The page shows the message with **Copy
message**, and you pass it on yourself.
The same happens to findings that are still waiting when you switch the binding to Preview, turn Live
delivery off or take back the repository's trust.

## What isn't there yet

The preview grows in phases. For now, a V2 workflow:

- is created, published and bound through the API. It isn't in the Library or in any picker yet.
- can only have judges. Publishing one with a Command or a Session Action is refused.
- can't be given to a task before it starts, to an ensemble or to a local plan.
- keeps its session where it is: the session can't move to a terminal or be put to sleep.
- doesn't remind a session that stops working without submitting.

Turning the preview off stops new V2 workflows and new bindings. Runs that are already open go on to
their end.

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

The two engines don't import each other. V2 reads shared workflow code through
`src/server/workflows-v2/library.ts` alone (Oxlint `repository/workflow-engine-boundary`), and the
rest of the daemon reaches both through the
[workflow engine router](agent-guides/architecture.md#workflow-engine-routing).
Copies and evidence follow the limits in
[workflow retention](workflows.md#retention-history-exports-and-workflow-health).
