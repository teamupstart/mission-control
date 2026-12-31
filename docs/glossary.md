# Glossary

Mission Control uses a few product names consistently. Each term below links to the
feature page that defines its behavior in detail.

## [Agent](sessions.md#how-it-works)

An agent is a supported coding CLI, currently Claude, Codex, or Pi, which Mission Control
can discover or dispatch as a session.

## [Away mode](attention-and-alerts.md#away-mode)

Away mode is durable daemon state for time away from the dashboard: blockers still use
enabled alert channels, while other events are collected into a return digest.

## [Backlog](dispatch-and-backlog.md#dispatch-an-agent)

The backlog is the durable list of shelved and active tasks. It is where work waits to be
dispatched, held, edited, or scheduled.

## [Daemon](sessions.md#how-it-works)

The daemon is the long-lived local service that serves the dashboard, API, and event
stream while maintaining the session registry and durable product state.

## [Demo mode](demo-mode.md)

Demo mode runs an isolated Mission Control environment with scripted agents so the
dashboard can be explored without ordinary agent-session token spend.

## [Dispatch](dispatch-and-backlog.md#dispatch-an-agent)

Dispatch launches work from a task into an isolated worktree and starts the selected
harness through its declared terminal or Agent SDK runtime.

## [Ensemble](ensembles.md)

An ensemble is a coordinated group of ordinary dispatched tasks working under one
versioned strategy, with shared evaluation and a human decision boundary.

## [Foreman](foreman.md)

Foreman is the opt-in auto-responder that reviews invited sessions and can draft or,
when configured, deliver follow-up work through the daemon.

## [Harness](sessions.md#which-terminal-you-use-is-declared-not-assumed)

A harness is Mission Control's declared adapter for an agent, including its capabilities,
status evidence, runtime options, and terminal integration.

## [Hibernated task](sessions.md#hibernate-a-task-and-resume-it-later)

A hibernated task's agent was stopped by the operator to free its memory. The task keeps its
conversation, worktree and blocker in the Backlog. Resume reopens the conversation in the same
worktree. Mark done and Cancel task close it without resuming and leave cleanup to the operator.

## [GitHub Inspector](inspector-and-shipping.md#inspector-automated-pr-review)

GitHub Inspector is the automated reviewer for pull requests Mission Control adopts. It starts
enabled in Live mode on fresh installations and only comments in repositories you trust.

## [The Library](library-and-line.md)

The Library is the place to browse and edit reusable product definitions such as
workflows, personas, and session actions.

## [The Line](ui.md#the-line-the-pipeline-strip-above-the-fleet)

The Line is the pipeline strip above the fleet that summarizes work moving from intake
through review and shipping, with drawers for its stages.

## [Intent](sessions.md#the-intent-tab)

A session's intent is its Goal's objective: the completion contract Foreman and workflows judge
the work against. Every change to it is logged with who or what made it, and the operator can
read, edit and revert it in the session's Intent tab. Editable intent is on by default.

A **judged session** is one something decides is done: Foreman is invited, or a workflow is bound
to its conversation. A **clicked change** to an intent is one the operator made, by an edit, a
revert or an answer to an intent card, from the desktop app, the browser dashboard or `mctl`;
every other change is unclicked and tagged **no click** in History. An
[intent card](sessions.md#intent-cards) is the inbox card that asks the operator before a
judged session's intent is replaced.

## [Mission / recurring mission](recurring-missions.md)

A mission is scheduled work. A recurring mission stores a schedule and policy that create
tasks over time, including catch-up behavior after the machine was away.

## [Persona](workflows.md#workflows-and-personas)

A persona is a reusable review role with authored guidance. Workflow stages use personas
to judge one immutable submission and return a verdict.

## [Resident](residents.md)

A resident is a long-running agent launched from a resident profile - a Persona, instructions,
a harness, model and effort - into the Agent SDK. Its role travels as standing instructions,
and it ends only on **Complete & close**.

## [Session](sessions.md#session-runtimes-terminal-or-the-agent-sdk)

A session is one running agent conversation shown on the fleet. It can be a terminal
session that Mission Control discovers or a daemon-owned Agent SDK session without a terminal pane.

## [Session action](workflows.md#session-actions)

A session action is a reusable instruction a workflow sends to its bound conversation;
unlike a persona, it may change the repository and has a completion condition the daemon proves.

## [Shaper](task-shaping.md)

A shaper is one configured program that task shaping asks for context about a task: a gatherer
reads the task's repositories, a selector chooses guidance for the task, and a router chooses
skills for it, which turn one names and Mission Control prompts after the work. A preview behind
the `task-shaping` flag. [Task shaping](task-shaping.md) says what the current build does with
what a shaper returns.

## [Ship log](library-and-line.md#the-ship-log)

The Ship log is the durable record of shipping outcomes, surfaced from the Library's
shipping view rather than only from a transient notification.

## [Shipping / YOLO mode](inspector-and-shipping.md#shipping-yolo-mode)

Shipping, also called YOLO mode, is the separately armed automation that can merge an
eligible adopted pull request after the GitHub Inspector's required gates are satisfied.

## [Task](dispatch-and-backlog.md#dispatch-an-agent)

A task is Mission Control's durable unit of requested work. It records the work request
and, when dispatched, its execution details and outcome.

## [Multi-repo task](dispatch-and-backlog.md#attaching-more-than-one-repository)

A multi-repo task is a task with secondary repositories attached to its primary one. It
dispatches as a single session holding a worktree of each, and produces one pull request,
one review run, and one merge per repository it actually changed - completing only once all
of them have merged.

## [Workflow](workflows.md#workflows-and-personas)

A workflow is a versioned, durable process composed from persona, check, and session-action
nodes, with recovery and a visible run history.

## [Work stream](feature-flags.md#work-streams)

A named, colour-coded (18 palette colours) group of tasks and sessions across repositories,
with durable membership (`tasks.work_stream_id`), Default fallback (`NULL`), and
archive/reopen lifecycle behind `work-streams`.

## [Worktree](worktrees-and-checks.md#isolated-worktrees)

A worktree is the isolated Git checkout of a task, check, or manual session. Mission Control
reuses them through native pools, or falls back to disposable ones.
