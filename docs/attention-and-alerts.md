# Attention inbox (one place to drain what needs you)

The title bar's [Inbox mark](#inbox-in-the-title-bar) (or, with **Inbox in the title bar** switched
off, the topbar's **to answer** count) opens the **attention inbox**: one ordered queue holding
everything that is waiting on a person, so nothing depends on catching a toast or noticing a
card. Its sections are fixed and never interleave, because they are different kinds of
obligation:

1. **Questions from agents** - every pending [review](sessions.md#review-channel-mcp), grouped by the
   session that raised it and **answered right here**: the same card the per-session review
   modal draws, diff/plan/question and option menus included.
   **Inbox file previews** (`inbox-file-previews`, on by default, under **Settings > Feature flags >
   Advanced**) controls how checkout links open in inbox questions, plans and decision forms,
   including links to mock-ups. With previews **on**, the file opens in a
   full-window preview over the inbox. **Back to inbox** or **Escape** returns you to the link
   with your answer and scroll position intact. With previews switched **off**, clicking a link
   closes the inbox and opens the file in the session's **Files** tab, and the question stays
   pending. Web links open separately in either case.
   A member of an ensemble carries
   its run context on the header line - *Best of N "Fix the parser" - candidate 3 of 5* - so
   whoever answers can tell they are steering one competitor of a comparison.
2. **Session control requests** - a live session or resident asking for **Control other sessions**,
   directly below questions from agents. Each request shows who asked and why.
   **Accept** grants control from the desktop app. **Decline** answers the session from any dashboard.
3. **Workflow cards** - workflow authoring approvals or V2 workflow run cards whose requesting
   session is settling or gone (when the requester is live, they stay inside **Questions from
   agents**).
4. **Workflow runs** - waiting or stalled runs under [Workflow runs (preview)](#workflow-runs-preview).
5. **Permission requests** and **Parked on a menu** - choose the action directly in the
   inbox. Clicking a permission notification selects the session's live prompt, even if
   another inbox tab is open. **Open session** is available for more context.
   The [session menu](sessions.md#answer-a-sessions-menu-from-the-dashboard) uses the same
   checks in both places. A notification alone, without a live request or a verified
   terminal menu, provides no safe choices to send.
6. **Decisions** - an ensemble run parked at `awaiting_decision`, with its progress dots and
   **Open dossier**. Nothing else in that run moves until it is answered. In the split inbox,
   rows settled on another page (Decisions, Pipeline lifecycle, Waiting on you and Stuck
   finalizations) are grouped under **Opens elsewhere**.
7. **Pipeline lifecycle** - a [Pipeline](pipelines.md) commission whose provider lifecycle needs
   you: a launch blocked on readiness, a failure, lifecycle evidence that conflicts with the task,
   a missing workspace, or a held Engineer. **Open Pipeline** opens the commission.
8. **Pipeline halts** - a [pipeline](pipelines.md) an external SDLC engine stopped and will not
   resume on its own. Each row names the feature, the [halt class](pipelines.md#a-halted-pipeline-in-the-inbox)
   and what the engine said stopped it, points at the provider's runbook section for that class,
   and links to the run's own detail. This is the only section with no session behind it: the
   engine stops dispatching at a halt, so the agent that hit the gate has usually exited by the
   time anybody looks. Nothing here clears a halt: that stays with the engine's own CLI. The
   row's **Dismiss** only takes it out of the inbox, and the pipeline stays halted.
9. **Waiting on you** - the backstop: a session the fleet paints amber that no section above
   already accounts for. It deep-links to the session detail, because the answer goes to the agent.
10. **Stuck** - a session the daemon's [stuck rules](#stuck-sessions) flagged, with the fix on
    the row. See [Stuck rows](#stuck-rows). Idle stalls are drawn in Idle instead of here.
11. **Did not fit** - a session whose latest refusal, a turn the model's provider refused because the
    request was larger than the model's context window, has not yet been followed by a turn that
    ended cleanly. A turn that failed for another reason in between does not end it. The row carries Mission Control's own explanation:
    how large the request was, what part of it is large (the conversation, or which MCP servers'
    tool definitions) and what to change. Every refused turn replaces it, so it never falls back to
    the provider's bare "Prompt is too long". A turn that ends cleanly removes it; one that fails for
    another reason, such as capacity or any other provider error, leaves it. It belongs to no
    [category](#inbox-categories), because the session cannot take another turn until someone
    changes what it sends. See [When a launch would not fit](residents.md#when-a-launch-would-not-fit).
12. **Stuck finalizations** - a promotion that stopped on an error.
13. **Worktree cleanup** - one live table covering every worktree [automatic worktree cleanup](worktrees-and-checks.md#operator-attention)
    skipped because only you can decide (dirty checkouts, unpushed commits, quarantined slots,
    ownerless leftovers, unknown-repository folders, or stuck holding entries). Counts `1` in
    **to answer** while issues remain and no read-only Q&A investigation is in flight, and
    auto-withdraws as soon as the last item is resolved.
    With [Worktree cleanup recovery](worktrees-and-checks.md#cleanup-recovery-preview) enabled,
    each worktree is one line with its pull request and what deleting it would cost, grouped by
    whether the code shipped. **Select all** ticks them. **Check selected** looks again and changes
    nothing. **Delete all**, **Delete selected** and each group's Delete remove finished worktrees at
    once, ignored files included, without confirmation, backup or undo. One that could not be
    removed says why on its line, with **Try again**. **Dismiss** hides the whole card and **Dismiss selected** a subset, for 1 day,
    3 days, 1 week or 1 month whatever changes, or until something changes. The Inbox and desktop count one ask while any case is visible and zero when
    all are hidden. Settings > Worktrees > Cleanup cases reverses a dismissal. The Inbox
    category can still hide the whole group.
    Open a line for **Save files & free slot**
    (or **Save files & remove worktree** for one-off Git), where Save can keep every file, and **Delete worktree**.
    **Force remove selected…** appears only where the storage can guarantee a safe removal, which
    no current storage does. A restart or a lost response never triggers a force retry.
    Temporary checks show the next time, remaining attempts, **Retry now** and
    **Stop retries**. Receipt changes refresh the existing case across windows.
    Countdown ticks create no events. Dismissal stops future checks and keeps
    results in Cleanup history. Reopening never replenishes the budget.
14. **System alerts** - a background service of Mission Control's own that failed or needs your
    help, while the `system-notifications` preview is on. See
    [System alerts](#system-alerts-preview).
15. **Did not start** - a dispatch that did not start, while the `inbox-launch-failures` flag is on (the default).
    See [Did not start](#did-not-start). These rows are counted by the top bar's
    **did not start**, never in **to answer**.
16. **Replies** - filed voice replies waiting to be read. See [Replies (preview)](#replies-preview).
17. **Reports** - agent reports waiting to be read. See [Agent reports](#agent-reports) below. They are read, not answered, so they are never
    in the **to answer** count.

The count is the obligations the inbox is showing you, not its rows: a session holding three
questions is one row and three. A row you dismissed is not in it, even while what it reports is
still unresolved, so the count can be lower than what is actually owed. It is a rendering of
state the dashboard already has - it subscribes to nothing, decides no severity, and is not a
second notifier; [Alerts and Away mode](#alerts--away-mode) still own
what interrupts you. Escape closes it, like every overlay. Per-session entry points are
unchanged: a session detail's review affordance and a board tile's flag still open that session's own
review modal.

Press <kbd>e</kbd> on the Board when **to answer** is visible to open the inbox. From an open
conversation, the same key scrolls to and focuses that session's first pending question in the
inbox. If that session has no question listed there, the inbox opens at the top in its usual order.

A question filed with [Ask without stopping](sessions.md#asking-without-stopping) is in the inbox
and the **to answer** count like any other while it is pending. Its session turns amber, reading
**waiting on your answer**, only once the agent has stopped with it still open; a resident keeps
its own colour and cadence. A merged pull request closes it unanswered with the reason `merged`,
which takes it out of the inbox.

Its card says which: **Still working** with the agent's own line on what it is doing meanwhile, or
**Stopped, waiting on this answer**, and how long ago it was asked. Within **Questions from
agents**, sessions that have stopped are listed first, then oldest question first; a session still
working past its questions follows every stopped one. A question waiting inside a call always
counts as stopped, so while the inbox holds only questions waiting inside a call, the order is
oldest first. The row's own
**Dismiss** says the questions stay open and, like the cards, whether the agent keeps working or
has stopped on them, rather than that it keeps waiting.

A plan form filed with [File plan decisions](sessions.md#filed-plan-decisions) is a gate, not a
question its agent works past. Its session is amber, reading **to review**, and the form counts in
**to answer** from the moment it is filed, even while the agent is still finishing its turn. Its
card reads **Waiting on your decisions**, its row is listed with the stopped sessions, and the
"needs review" alert fires once, at filing. It offers **Remind me later** (see
[Remind me later on a filed plan](sessions.md#remind-me-later-on-a-filed-plan)).
A merged pull request closes it unanswered with the reason `merged`.

A plan the agent [revised](sessions.md#revising-a-filed-plan) replaces its earlier card rather
than joining it: the inbox holds one card, tagged **Revision 2** (then 3, and so on), and
**Earlier version** beside the tag shows the form it replaced, read-only.

With `editable-intent` on (the default), Mission Control lists intent cards among the session's
questions and counts active cards in the Inbox. A card can appear when your message may replace
a judged session's intent, when the session proposes a change, or when Foreman finds that the
work and the intent no longer match. See [Intent cards](sessions.md#intent-cards) for
how to review and answer each kind of proposal.

The session keeps working, but the card pauses prompted completion, workflow resumption and
evidence preparation. Mission Control refuses manual workflow submissions and Foreman's
completion claim. Only you can answer, including through `mctl`. Foreman and sessions using
session control cannot answer for you. The card offers no **Remind me later**.

A stale card stops holding completion and leaves the inbox as superseded the next time it
is read or answered. Saving an edit in the Intent tab also closes the card as superseded.

### One name for an agent

One rule names an agent wherever the inbox and its alerts name one: alert titles (the toast and the Away digest alike),
the inbox's row headers, a snoozed question's row, the review modal's header, and a line at the
head of each question card. The first of these that is set wins:

1. a call sign or a resident's reference name while voice is enabled;
2. a resident's profile name, drawn in its board colour;
3. the task title;
4. the session name;
5. "a session".

The attention inbox is the exception to rank 1. A call sign or reference name there never replaces
the session's name: every row and every open item names the session (the resident profile name,
task title or session name) and draws the spoken name in quotes beside it, with the board card's
own call sign mark (`CallSignMark`). [Session names in the inbox](#session-names-in-the-inbox)
describes the layout. A question card inside the inbox leaves the name to its header and draws no
name line of its own. `agentNamePair` in `src/shared/display-name.ts` splits the two names; with
voice off there is no call sign. The tray shows counts only, so it names no agent.

The inbox's sections follow one fixed order, `INBOX_SECTION_ORDER` in
`src/shared/inbox/fold.ts`, whatever order the fold derives them in. Later sections are inserted at
fixed places in it rather than appended. **Reports** is its last entry, directly after **Stuck
finalizations**, so the inbox's own **Snoozed** heading always comes right after it.

The fold, the Board's column assignment and the figures derived from them live in
`src/shared/inbox/`, which imports neither `node:` built-ins nor React, so the daemon can compute
the same figures from the same code. `src/web/lib/attention.ts` and `src/web/lib/fleet-order.ts`
re-export them. `inboxFigures` turns a fold into its action total, splits that total into
blocking asks and questions an agent is still working past, and adds the unread report count;
`InboxFigures` in `src/shared/inbox/figures.ts` states what counts on each side. It reads
each row as the fold resolved it: a question row carries whether its resident was paused, and a
pipeline row carries the sessions of its task, so the figures never rejoin the fleet.
`boardColumnCounts` counts each Board column over whatever sessions the caller passes, splitting
a column by `blockedDrawingOf`, the same rule the Board uses to draw the Blocked lane and frame.

### Answering questions by voice

With the [Voice form fill preview](voice.md#filling-an-inbox-answer), say “Inbox” outside
an editor and give your answer.

Look below the actions on a question or plan card for voice hints. See
[Answer a question by voice](voice.md#answer-a-question-by-voice) for spoken prefixes and
checkbox examples. If plan hints are missing, see
[Fill a plan form by voice](voice.md#fill-a-plan-form-by-voice) for the **Plan forms by voice** setting.

On plan forms, voice selections stay in the draft until
Submit, and an unanswered decision is marked when a spoken submit is refused.

With Voice enabled, the footer of an open report or Stuck row lists the
[spoken actions](voice.md#act-on-an-inbox-card-by-voice) available for its controls.

### Agent reports

An agent can post a report with the [`post_report`](sessions.md#agent-reports) tool.
The tool returns at once so the agent can carry on.

- **Reports** in the inbox lists every report waiting to be read, one row per agent, agents in
  the order of their oldest report. A resident is one agent across all of its runs. Each report's
  row names the session it came from beside the agent's call sign, with the report's title below
  (see [Session names in the inbox](#session-names-in-the-inbox)); clicking the title in the open
  report shows the body, the link and **Mark read**, and clicking it again closes it.
- Unread reports have their own neutral figure, which opens the inbox: the
  [Inbox mark](#inbox-in-the-title-bar)'s neutral badge and the **To read** tab, or the top bar's
  **to read** figure with **Inbox in the title bar** switched off. It never counts toward
  **need you** or **to answer**, and a report never turns a session amber.
- A report with an attached document offers **Open report**, which shows the copy stored when it
  was posted, and **Publish as scout**, which saves that document to the scout archive only when
  you press it and then reads **Published** with **Open archive**. See
  [Agent reports](sessions.md#agent-reports).
- With **Scout reports in Inbox** enabled in **Settings > Feature flags**, a session can
  [send a scout to Reports](archives.md#send-a-scout-to-inbox). Select it under **To read**
  to see the sandboxed page inline. Follow a captured link or use **Report and evidence**
  to switch files, including Markdown companions. **Expand report** opens a larger reader.
  The flag, on by default, also shows attached HTML and Markdown documents inline. Turning it off
  under **Advanced** hides the previews and preserves read state. **Open archive** still takes you to the saved scout.
- A report stays in **to read** until you press **Mark read**, reply to it, or start a follow-up
  task from it that is dispatched. Opening it, opening its document, publishing it, or opening
  the inbox does not clear it; Mission
  Control records only when you first opened it, with no visible count. A report row has no
  **Dismiss**: one of those is how it leaves.
- **Open session**, at the top right of a report, closes the inbox and shows the session that
  filed it, without marking the report read. A session that is running but cannot take a message
  still has the button. It opens the session a reply would reach: for a resident, the session that
  filed the report while that session can take a message, even after **Restart on new profile**
  has replaced its run, and otherwise the run that is up now. When neither can take a message,
  the session that filed the report opens if it is still running, else the current run. With no
  running session the header reads **Session ended**, or **Not running** for a resident. A notice from Mission
  Control has no session and shows neither.
- **Mark read** is an open report's default action. It leads the card's one row of controls as
  the primary button, followed by **Send reply** (or **Start a follow-up task**), with **Mute** at
  the far end. The reply box and that row are docked at the foot of the pane, so they stay in
  reach under a long report. Once something is typed in the box, **Send reply** becomes the
  primary button; clearing the box gives it back to **Mark read**. Press **Cmd+Enter** (**Ctrl+Enter** also works) anywhere in the inbox, including
  the reply box while it is empty, to mark the selected report read: it leaves the list and the next row opens, as described
  in [Moving on](#unified-split-inbox). Marking the last thing in the inbox read closes it. A press
  while a **Mark read** is already on its way is ignored, so a quick double press files one request.
  **Mark read** and **Send reply** hold each other: while either request is in flight the other is
  disabled, so one card issues one action whichever starts first.
- An agent that posts again with `replaces` set to its earlier report's id replaces it: the inbox
  shows only the latest, with a note such as **updated 2 times**, and it keeps the first report's
  place in the queue. Reports posted without `replaces` stack.
- A report outlives its session. An exited session, or one whose pull request merged, leaves its
  reports in **to read**, named as the agent was named when it posted.

#### Answering a report

An open report offers the answer its agent can take now, read from the live sessions and resident
runs:

- **The agent is running.** Use **Send reply**, or press **Cmd+Enter** (**Ctrl+Enter** also
  works) while typing in the reply box. While the box holds words the shortcut belongs to the reply: it sends
  what you wrote and never marks the report read instead. While the box is empty (or only
  whitespace) it names no button, so the shortcut marks the report read like anywhere else in the card.
  Plain Enter adds a line in the reply box. The reply is delivered through the
  session's outbox as your own message, exactly like one typed in the composer: queued behind a
  busy turn, echoed and captured the same way, and it counts toward the agent's Goal. It names the
  report it answers and restates it, then gives your words:
  "Reply to your report 'Build failure diagnosed' (r-42), posted 12 minutes ago", the report's
  title, its brief if it has one, and its body, then what you wrote. The outbox accepting it marks the report read. If the
  agent replaces the report while you are writing, the new version takes its place on screen
  and keeps your words; a reply to a version that was replaced or already read is refused. A
  session that cannot take the message refuses it, and the report stays in **to read**. A
  resident's reply goes to whichever run of that resident is up now. In the inbox a reply moves
  on to the next row like any other submit; see [Moving on](#unified-split-inbox).
- **A resident that is not running.** The card says "Steve isn't running" and that you can launch
  it again from the Residents drawer. That is text, not a control.
- **A standard session that has ended.** A box with **Start a follow-up task**, which stays
  disabled until you write what the follow-up should do: a follow-up task is never filed without
  your instructions. **Cmd+Enter** in its box starts it, as in a reply box. It files a new task in the repository the report recorded, with your words
  followed by the report as its
  intent, and dispatches it. When the report's own task can still be found, the follow-up keeps
  its harness and model, and its kind if that is a shipping kind (ship, bugfix or document;
  anything else becomes ship). A report from a session with no task, or whose task can no longer
  be found, gets the Dispatch defaults instead: a ship task on the default harness and model.
  Either way it takes your Workflow default for its kind. The old
  session is never resumed. The new task is recorded on the report as it is created, and the
  report is marked read only once the task has been dispatched. If the dispatch fails (a launch
  hold, say), the card reads "Follow-up task created but not started" with **Retry**, which
  dispatches that same task: a report has at most one follow-up task however often you press it.
  The report follows its task however the task is started or ended. A held follow-up you later
  start from the Backlog leaves **to read** as soon as it starts, without pressing **Retry**. A
  follow-up task you cancel answers nothing, so the report comes back to **to read** even if the
  follow-up had cleared it, and its card offers the instructions box again for a new follow-up.
  Deleting a follow-up task that was already dispatched leaves its report answered, since it may
  have done its work; deleting one that never started frees the report the same way a cancel
  does. **Retry** never files a task: a new follow-up never starts without your words.
  The route refuses a follow-up while the session has not ended: a running agent is replied to,
  never replaced by a second session. The dispatch runs its launch in the background, so if that
  launch then fails with no session (the task fails or returns to the Backlog), the report comes
  back to **to read** with **Retry**, which relaunches the same task.
- **A session that is still running but cannot take a message** (no pane to write to, or driven
  by a pipeline engine). A line says so. It has not ended, so no follow-up is offered either.
- **A report that recorded no repository.** A line saying a follow-up task cannot be started from
  here.

**Send reply**, **Start a follow-up task**, **Retry**, **Open report**, **Publish as scout** and
**Open archive** are declared inbox actions; **Retry** is the follow-up action under another
label, and **Open archive** is click-only navigation. A report's entry in its session's conversation says
whether it was read, replied to or followed up (see
[Agent reports](sessions.md#agent-reports)).

Reports never enter the review channel, so they raise no `pendingReviews`, hold no completion,
count toward no question limit, close on no merge, and Foreman never reads, answers or marks them.

A report also raises a notification, and **Agent reports are listed in the inbox** can take
reports out of the inbox list and the **to read** figure; see
[What notifies you](#what-notifies-you).

#### When reports get chatty

Three controls:

- **Report guidance.** Settings > **Reports** holds the text that tells agents when to post a
  report, in a box with **Save** and **Reset to default**, up to 2,000 characters. It replaces
  only the editable guidance in `post_report`'s description. The rest (unsolicited progress goes to
  `report_status`, and anything urgent or anything you must decide is a question) is fixed and
  shown beneath the box. A session reads the guidance once, when its Mission Control tools
  start, so a change reaches sessions started afterwards and a session already running keeps the
  guidance it started with. If the daemon does not answer that read in time, the session gets the
  default guidance.
- **Mute an agent.** An open report offers **Mute Steve's reports**. A muted agent can still post,
  and nothing it posts is refused. From the moment of the mute its reports raise no notification,
  are left out of the inbox's Reports section, the **to read** figure and the Away digest, and stay
  in its conversation. A mute hides reports and never marks them read, so **Unmute** brings back
  every report still waiting. Because a muted agent's rows leave the inbox, **Unmute** is in
  Settings > **Reports**, which lists every muted agent by the name its reports carried. A mute is
  keyed like the reports: a resident across all of its runs, any other agent by its session.
- **Mark all read.** The **Reports** heading has **Mark all read**, which marks read exactly the
  reports listed when you press it, however many there are, recorded as read with **Mark all
  read** in each conversation. The dashboard sends them in batches of up to 1,000 ids, the most
  one `POST /api/reports/read-all` accepts.
  A report that arrives after the click is not cleared, and neither is a report shown only under
  "Opened from a notification". There is no per-agent Mark all read.

A mute does not withdraw a notification that already arrived: the operating system keeps it, and
clicking it still opens its report. The inbox no longer lists that report, so it is drawn on its
own under "Opened from a notification", readable and unread, without a Mute control and with a
line saying the agent is muted and that Unmute is in Settings. The click leaves the Reports
section and the **to read** figure as they were. A mute stops only later notifications.

**Mute** has the spoken form "Steve, mute reports". **Mark all read** names no agent, so it is
click-only.

### Replies (preview)

With the **Voice replies in the inbox** flag (`voice-inbox-replies`, on by default) on, the written reply to a
voice request that was not fully spoken is filed under **Replies**, directly before **Reports**.
Like reports, Replies are something to read: one row per agent, agents in the order of their
oldest Reply, each counted in the neutral **to read** figure and never in **need you**. In the
split inbox each Reply is its own entry under the **To read** tab. Opening one shows the written
reply with **Mark read**, the answer its agent can take now, **Play** and **Mute <name>'s
replies**. Like a report, its row and header name the session the Reply came from beside the call
sign, and its reply box is docked at the foot of the pane with **Mark read** as the primary button
until something is typed. Mark read, a sent reply or a dispatched follow-up task is how a Reply leaves; it has no
Dismiss. A Replies mute hides that agent's Replies without marking them read, and a report mute
never hides a Reply. Under the inbox categories they are their own **Replies** category.
Replies raise no notification. See [Replies in the inbox](voice.md#replies-in-the-inbox-preview)
for when a reply files, Play, and how long its text is kept.

#### Answering a Reply

A Reply offers the same answers a report does, by the same rule and in the same box (see
[Answering a report](#answering-a-report)):

- **The agent is running.** **Send reply**, or **Cmd+Enter** in the reply box. Your words go
  through the session's outbox as your own request, exactly like one typed in the composer:
  queued behind a busy turn, echoed and captured the same way. The message names and restates
  the Reply ("Reply to your answer, filed 12 minutes ago", the written reply, then what you
  wrote). The outbox accepting it removes the Reply from the inbox at once, in every window. A
  session that cannot take the message refuses it, and the Reply stays. A resident's reply goes
  to whichever run of that resident is up now. The agent's answer to your reply is filed as a
  fresh Reply under the normal rules: it is in scope whenever the Reply it answers was, so under
  the default **Which requests** it files even though you typed it.
- **A resident that is not running.** The card says "Steve isn't running" and that you can launch
  it again from the Residents drawer, as text.
- **A standard session that has ended.** **Start a follow-up task**, with the report rules: your
  words are required, the task is filed once in the repository the Reply recorded with your words
  followed by the written reply as its intent, and it is dispatched. A dispatched follow-up
  removes the Reply. A failed dispatch leaves "Follow-up task created but not started" with
  **Retry**, which dispatches that same task. A follow-up task you cancel, or one deleted before
  it started, brings the Reply back with the instructions box, unless the Reply has passed its
  retention cap; the task is never deleted with the Reply.
- **A session that is still running but cannot take a message**, or **a Reply that recorded no
  repository**: a line says so.

`POST /api/voice/replies/:id/reply` and `POST /api/voice/replies/:id/follow-up` are the routes
behind them; both act only for the operator and answer 404 while the preview is off.

### Stuck rows

Every non-working session the daemon's [stuck rules](#stuck-sessions) currently flag has a row in
the **Stuck** section, right after **Waiting on you** and before **Did not fit**, unless Idle
draws it. The rules and their thresholds are unchanged; the inbox reads the same list the `stuck`
alert does, reconciled immediately against live session events over SSE. With stall detection off
in the alerts settings there are no Stuck rows.

Stuck rows are withdrawn immediately as soon as their owning session enters `working` state, and
are never surfaced in the Attention Inbox (or counted in **to answer** / tray badges) while the
session is `working`. Non-nudge items such as `request_input` questions, plan decisions, and
reports are unaffected. **Silent while working** still drives the `stuck` desktop alert and Away
digest when a working session goes quiet past its threshold, but does not appear as an inbox row
while the session is `working`.

The two idle rules, **Idle with work open** and **Workflow run parked**, are not in this
section: their sessions are cards in [Idle's Stalled section](ui.md) instead, with the facts and
the same fixes on the card, and they do not count in **to answer**. A pinned resident's idle stall
is drawn there too: the stall outranks the pin, and a declared wait, so its card moves to the
Stalled section. Only a stall Idle cannot draw stays: a resident shown in the residents drawer is
not on the fleet, so it keeps its Stuck row here while it is not working. **Foreman escalation
unanswered** stays here until the session resumes working or the escalation is resolved.
Dismissing a stall on either surface is one dismissal, kept until its facts change.
`POST /api/sessions/:id/inbox-message` is the route behind Nudge, Continue and Tell it to push.
The `stuck` desktop alert follows the same stuck rules.

Each row names the agent, says which rule fired and the rule's own sentence ("idle 23m with work
unfinished"), and offers the fix in place. Only controls whose target exists are drawn:

| Rule | The row shows | Controls |
| --- | --- | --- |
| Silent while working | the last activity line | **Nudge**, **Interrupt** |
| Idle with work open, a task open | the open task, and any open queue items | **Continue**, **Mark done** |
| Idle with work open, only a queue open | how many queue items are open, and that a queue's items are handled in the session | **Continue** |
| Workflow run parked | the missing step | **Resubmit** when a resubmission can move the run (a manual or Preview run waiting for the session), **Tell it to push** when the run waits for a pushed head and the branch holds commits the remote has not seen, **Continue** when the session's next turn reopens the round, and **Open run**. A run an ensemble started that is waiting for the session can only move when that ensemble submits again, so its row says so and offers Open run without Resubmit, Continue or a push |
| Foreman escalation unanswered | what Foreman escalated | a reply box, when the session can receive messages |
| Workflow not started (preview) | the bound workflow and why it did not start, the objective an accept would freeze, the last refused start, and the countdown to Foreman's automatic start or its Hold | **Submit now**, or **Accept intent and start workflow** when the latest instruction is unresolved, and **Hold** while the automatic start counts down. See [When a bound workflow has not started](workflows.md#when-a-bound-workflow-has-not-started) |

When no unpushed commits are reported, a **Workflow run parked** row offers **Open run** and
explains that a new commit must reach the remote branch. The message box remains available to
ask the agent to prepare the change.

Every row also has **Open session** and **Dismiss**, and a message box to the agent when the
session can receive messages. A session that cannot, such as one driven by a pipeline engine or
one with no pane to type into, has no message box, no reply box on an escalation, and no Nudge,
Continue or Tell it to push, because each of those sends a message. Only the [workflow card](#workflow-runs-preview) offers Cancel.

- **Nudge**, **Continue** and **Tell it to push** queue a fixed message, through the same outbox
  as a typed one. They are recorded as Mission Control's words rather than yours, so they never
  become the session's Goal:
  - Nudge: "Status check from your operator: you have gone quiet. Reply with one line on what
    you are doing and whether anything is blocking you, then carry on. If you are waiting on a
    long-running command, say which one."
  - Continue: "Your operator asks you to continue. Work is still open against this session. Pick
    it up where you stopped and carry it through. If something is blocking you, say what it is
    instead of stopping."
  - Tell it to push: "Push your commits. The review is waiting for a pushed head on this branch."
- **Mark done** closes the inbox and opens the session's **Complete** dialog, the one its own
  Complete button opens, so the session completes like any other: the dialog takes an outcome
  note, offers **Unblock dependents** and a retro when one is worth running, and confirming it
  marks the task done and closes the session. Nothing completes until you confirm, and Cancel
  leaves the row as it was. A row about a queue alone has no Mark done, because there is no task
  to complete; a queue's items are managed in the session. A Stalled card in Idle and its
  session detail do the same.
- **Interrupt** stops the turn the session is in and drops the messages queued behind it, as the
  session's own Interrupt does; if the turn had already ended, nothing is stopped and the row
  says so. **Resubmit** opens the run's repair round, as the Runs page's Resubmit does.
- The message box and the escalation's reply box send an ordinary message, as the session's own
  composer does. A successful send clears the box only if nothing was typed after it started,
  so a new draft typed while it was sending stays in the box, even one with the same words.

A failed action shows its error under the row. It stays until another action on the row starts,
including a retry of the same one, or until the row reports a different stall. A row leaves
immediately as soon as the session enters `working` state or the daemon stops reporting the stall,
without waiting for a manual dismiss or poll cycle. Resuming work advances the session's activity
clock so returning to `idle` afterward starts a fresh idle window and never re-raises an earlier
Foreman escalation. Stuck rows count in **to answer**, one each. A stuck session that the board
also paints amber is listed under Stuck and not again under Waiting on you; a session with open
questions keeps its question row as well. If you dismissed its Stuck row and the session then
turns amber, it is listed under Waiting on you, so an amber session always has a row.

Speaking to an agent waiting inside a question or plan form can file the ask in the inbox.
The agent receives the filed receipt and can list or withdraw the ask. Answering it sends the
decision to the agent as a message. Older MCP children keep waiting for the answer in the call.

### Snoozed questions

After the sections above, a **Snoozed** section lists the `request_input` questions you chose
[Remind me later](sessions.md#remind-me-later) on: the session, the question, when it comes back,
what the agent was told to do meanwhile and **Answer now**, which brings it back at once. Snoozed
questions are not owed yet, so they are not in the **to answer** count. The topbar shows them as
a separate **snoozed** figure, which also opens the inbox, so they can be reached when nothing
else is waiting.

A filed plan form you [snoozed](sessions.md#remind-me-later-on-a-filed-plan) is listed there too, as a
**Snoozed plan**, and counted in the same **snoozed** figure and on the Inbox mark. Its
**Meanwhile** line always reads "do only read-only preparation and hold everything that depends on
the plan". Its session leaves amber and **Needs you** while it is snoozed, but is still held: no
automatic sender types into it, and it is not listed as Stuck for being idle. Its agent hears the
snooze once, as a message saying the plan is not approved.

### Unified split inbox

The inbox is one list with a detail pane beside it. Every question, permission request, parked menu, halt, stuck
session and report is its own row: a session with two questions is two rows, marked **1 of 2**
and **2 of 2**, and each report is its own row with a dot while it is unread. The selected row
opens in the pane with its card and controls, so answering, **Mark read**, **Accept**, **Nudge** and the rest work exactly as described above.

- **Moving on.** When the open row is settled and leaves the list (you answered it, accepted it,
  marked it read or dismissed it), the row below it opens on its own and the pane says so. When
  it was the last row, the row at the top of the list opens. Both refer to the list on the
  selected tab. When the row was the last one its tab listed and other rows remain, such as a
  report after the last question on **To answer**, the inbox switches to **All** and opens the top
  row there.
- **Submitting never closes the inbox early.** Submitting the open row with **Cmd+Enter**
  (**Ctrl+Enter** also works) or with its own button (**Send answer**, **Submit**, **Submit &
  chat**, **Approve**, **Send reply**, **Start a follow-up task**, or a report's **Mark read**) moves on as above while anything is left, reports and
  snoozed rows included. Only a submit that leaves nothing at all closes the inbox. A question
  moved to chat is settled here like any other answer: the inbox does not leave for the
  conversation, as the review modal does.
- **Moving around.** Click a row, or press **J** or **Down** for the next row and **K** or **Up**
  for the previous one. They work from anywhere in the inbox: the tabs, the list, the pane or the
  Close button, and the selection and keyboard focus follow. They stay out of the way while you
  type in a text box, select or editable field, when **Cmd**, **Ctrl**, **Alt** (or **Shift**, for
  the arrows) is held, and in controls that use the arrows themselves (a menu, a radio group, or a
  code block you have focused that scrolls). **Left** and **Right** stay the tabs' own. In the pane
  the arrows change the item rather than scroll it, and keyboard focus moves to the selected row;
  click into the pane or use the mouse wheel to scroll a long report, then **Page Up**,
  **Page Down** or **Space**. **Previous** and **Next** in the pane do the same, and **Up next**
  lists the next two rows.
- **Tabs.** **All**, **To answer** (everything owed, including rows that open elsewhere), **To
  read** (reports) and **Snoozed**, each with its count.
- **Reports opened from a notification.** A report the inbox already lists, or an earlier version
  of one it lists, opens in its own row under **Reports**: that row is selected and shows the
  latest version, and it is listed on **All** and **To read** like any report (choosing it from
  another tab switches to **All**). A report the inbox does not list (already read, unlisted, or
  from a muted agent) is listed first instead, under **Opened from a notification**, on every tab
  but Snoozed. While such a report is still loading, or if it could not be loaded, a line above the
  tabs says so and the list carries on without it.
- **Rows that open elsewhere.** Decisions, Pipeline lifecycle, Waiting on you and Stuck
  finalizations are settled on another page, so they are grouped under **Opens elsewhere**,
  marked ↗, and their pane shows what the inbox knows with the button that goes there.
- **Parked menus are answered in the pane.** A session parked on a terminal menu shows the menu's
  numbered options in the pane, the same prompt the review modal draws.
- **Plan forms keep every control.** A managed plan's final bundle shows **Approve all future
  bundles for this task** beside **Submit** in the pane, as it does in the review modal, and
  checking it while approving grants the same standing approval (see
  [managed plans](managed-plans.md)). It appears only on a final bundle bound to a task; a
  bundle already approved by a standing approval asks only its remaining questions, without it.
  `e2e/specs/inbox-split-standing-approval.spec.ts` covers this.
- **Dismiss narrows to one question.** A question row's **Dismiss** in the pane hides that one
  question, because a row's dismissal is kept per question.
- **Reports stay in step.** Selecting a report opens it on screen, the same open report a voice
  command acts on, and selecting another row closes it. **Mark all read** sits beside the
  **Reports** heading.
- **Narrow windows.** Below 800 px wide the list and the pane stack: the list fills the inbox,
  choosing a row shows its pane, and **‹ Inbox** goes back.

#### Session names in the inbox

Every row, of every kind, says which session it is about, so a Reply or a Report names the piece
of work and not only the agent that sent it.

- **The list row.** Line one is the call sign chip, then the session's name, then the row's age.
  Line two is what the row is about: a question's title, a report's title, a Reply's text, with
  the kind after it. A long session name is cut short with an ellipsis before the chip is, and
  hovering it shows the whole name. A row that directly follows one from the same session, under
  the same heading, draws the repeated name muted.
- **The open item's header.** Line one is the session's name in full, wrapping rather than being
  cut, with the item's actions at its right; in a narrow pane they move under it. Line two is the
  call sign, the age and the kind, separated by dots, and for some kinds a further fact such as a
  stuck rule or a halt class.
- **Rows with no session.** Pipeline, ensemble and launch rows that belong to no single session
  show their kind's mark (⇶, ⧉, ⊘) where the chip would be, and what the row is about as the name.
- **Names.** The name follows the rule in [One name for an agent](#one-name-for-an-agent), less
  the call sign. While the session is known the current name is shown, so a renamed task's rows
  follow it; a report or Reply whose session has gone keeps the name stored when it was filed.
  A session with no name of its own (its name would read "a session") shows its call sign alone.
  The call sign is drawn only while voice is on.
- **Accessible names.** A report card's name is "Report: title, from session name, call sign
  Kestrel", and a Reply's is "Reply: text, from ..." the same way, so a screen reader hears both
  names. An untitled session reads "from call sign Kestrel".
- **The report document reader** names the report's session and call sign in its header the same
  way.

`InboxHead` and `InboxSubjectName` in `src/web/components/InboxHead.tsx` draw the header and the
row's name; `src/web/lib/inbox-subject.ts` resolves the name from the live session or the stored
author. `e2e/specs/inbox-session-names.spec.ts` covers a Reply and a Report showing the session
name beside the call sign, the muted follow-on row, a long name at wide and narrow widths, an
untitled session, voice off, and the docked composer's primary action.

Nothing is stored by the split view itself. `e2e/specs/inbox-split.spec.ts` covers selecting,
moving on after an answer and a **Mark read**, **J**, the tabs and the narrow layout.
`e2e/specs/inbox-submit-moves-on.spec.ts` covers **Cmd+Enter** and **Send reply** moving on,
wrapping at the end, switching to **All** from an emptied tab, and closing only when nothing is left.
`e2e/specs/inbox-report-mark-read-default.spec.ts` covers **Cmd+Enter** marking the selected
report read and opening the next one, from the list row, the pane or the empty reply box, while a
reply box with words keeps the shortcut for its reply.
`e2e/specs/inbox-reply-cmd-enter.spec.ts` covers the same for Replies: a run cleared with the
shortcut alone, one request for several quick presses, a refused **Mark read** staying put, the last
entry closing the inbox, and the conversation card's **Mark N read**.

#### Inbox keyboard defaults

**Cmd+Enter** (**Ctrl+Enter**) presses the open entry's default button, shown as the primary one.
The operator decided the following on 2026-12-21; the entries listed as kept are intentional, so a
later audit does not raise them again.

- **Bound:** Reply and Report **Mark read** (also from an empty reply box); a Reply conversation
  card's **Mark N read**; **Open dossier** on an Ensemble decision; **Submit fresh capture** on a
  workflow run; **Submit answers** on a terminal dialog card; **Submit now** on a pending voice
  answer; **Answer now** on a snoozed question (never on a snoozed plan) and **Show now** on snoozed rows; the primary on a stuck-session card
  (**Nudge**, **Continue**, **Resubmit**, **Push**, **Submit now**, **Accept and start**) and
  **Send** in its message box; **Clean up selected** on a worktree cleanup card while no question
  is typed.
- **Mouse behavior is unchanged for the newly bound buttons that act on a live session or form.**
  **Mark N read**, **Submit answers**, the stuck-session primaries and its **Send**, **Submit fresh capture**,
  **Submit now** (voice) and **Clean up selected** carry `data-dialog-default="keep-open"`: the shortcut and a
  click behave alike, and neither closes the inbox when it leaves nothing in it (the all-clear pane
  shows instead). Reply and Report submits keep closing it, as they always did.
- **Kept unbound, on purpose:** **Accept** on a session control request (it refuses an untrusted
  click, and the shortcut is performed as a script click, see
  [security](security.md)); **Clean up all flagged (N)**; **Launch again**, **Retry** and
  **Report bug** on a did-not-start notice (no single obvious default).
- **Where each is tested by keyboard:** `inbox-reply-cmd-enter.spec.ts` and
  `inbox-reply-cmd-enter-voice.spec.ts` (Replies around Play, **Mark N read**, a Reply or a
  conversation changed behind the dashboard, the narrow layout),
  `inbox-stuck-primaries-cmd-enter.spec.ts` (**Continue**, **Push**, **Resubmit**; **Nudge** is
  the primary of a still-working silent session, which the Inbox never lists, so only
  `test/stuck-card.test.ts` asserts it),
  `inbox-report-mark-read-default.spec.ts` (Reports), `inbox-ensemble-cmd-enter.spec.ts` (**Open
  dossier**), `inbox-stuck.spec.ts` (**Submit fresh capture**), `inbox-stuck-actions.spec.ts` (the
  stuck message box), `workflow-unstarted-inbox.spec.ts` (**Submit now**, **Accept and start**),
  `inbox-split.spec.ts` (**Submit answers**), `voice-answer-card.spec.ts` (voice **Submit now**),
  `inbox-external-links.spec.ts` (**Answer now**), `inbox-rules.spec.ts` (**Show now**) and
  `inbox-worktree-cleanup.spec.ts` (**Clean up selected**). The stuck row's **Nudge**,
  **Continue**, **Resubmit** and **Push** share one component and are asserted as defaults in
  `test/stuck-card.test.ts`.
- **Accepted corner cases, not to be raised again.** The in-flight guard on **Mark read** and **Send**
  lives in the open card, so if you start **Mark read**, select a different entry before its response
  arrives, and come back to the same unread item, the card is rebuilt and a second press in that
  window can send a second request. And a conversation card's **Mark N read**, clicked while an
  original's **Send** is still pending, passes that original to the batch read with the others. Both
  need a request still in flight at the moment of the second action; the operator decided on
  2026-12-22 to accept them rather than keep pending state in a shared store. A third, accepted on
  2026-12-23: the "Done. Moved on to the next item." line credits the latest press whatever removed
  the entry, so if a second dashboard window marks the same item read while this window's own press
  is still in flight, this window advances (correctly) and shows the line a moment before its own
  request settles, and that request may then be refused as stale.
- **A box that names a button.** In a reply or follow-up box the shortcut sends the words while the
  box holds some. In a stuck card's message box and a worktree cleanup question box the box owns the
  shortcut even while empty (it does nothing), so a stray press cannot reach the card's primary.

### Dismiss a row without resolving it

Most rows have a **Dismiss** button. Permissions and session control requests stay until answered or withdrawn,
and reports have **Mark read**. **Dismiss** takes the row out of the inbox and out of the
**to answer** count without resolving anything: no answer is sent, the agent keeps waiting, and a
halted pipeline stays halted. For an agent question, dismissing it in the inbox also clears that
question's actionable attention indicator and count on its session card and session page without
answering, approving, restarting any workflow, or hiding a separate blocked workflow or independent
open question. The dismissed pending question stays quietly recorded in that session's conversation
with a **Reopen** button so you can still answer it or set a reminder later from the dashboard. For
other rows (such as a hook-blocked session or a halted pipeline), the session
keeps its colour on the board. Use it for something you have read and cannot or will not act on
from here, such as a Pipeline lifecycle problem the provider has to clear.

The daemon keeps the dismissal, so the row stays gone after a reload, in every open window and
across a restart. After a reload the inbox and its **to answer** count wait until the dashboard
has read your dismissals, so a dismissed row never flashes back while the page loads. It comes
back only when it reports something new, and what counts as new depends on the row:

| Row | Comes back when |
| --- | --- |
| Decisions | never, for that run |
| Questions from agents | the agent asks a new question, or a question you chose **Remind me later** on comes back; only that one is shown |
| Parked on a menu | the menu's question or options change, including the same options renumbered |
| Pipeline lifecycle | the commission reports a different problem; a reworded detail line does not count |
| Pipeline halts | the halt's class or reason changes |
| Waiting on you | the session's state, or what it says it is waiting on, changes |
| Stuck | a different rule fires, what it found changes (another open task, a different number of open queue items, a new round or status of the parked run, a different number of unpushed commits), or the session moved and then stalled again, or Foreman escalated again, even with the same words; minutes passing do not count |
| Did not fit | the provider refuses another turn as too long |
| Stuck finalizations | the finalization stops on a different error |
| System alerts | the service reports a different problem, or recovers and fails again. The row's own way out is **Acknowledge** |
| Worktree cleanup | Dismissed for a period in the recovery preview, only when that period ends. Dismissed until something changes, a new case appears, you reopen a case, or a dismissed case meets the [rules for a new occurrence](worktrees-and-checks.md#when-a-dismissed-cleanup-case-returns). With the preview off, a new flagged worktree arrives, a skip reason or cleanable state changes, or a read-only Q&A answer returns |

A question's own **Dismiss**, on its card, is a different button: it resolves the question and
tells the agent it was dismissed. The row's **Dismiss** hides the questions from the inbox and
clears their actionable attention indicator on the session card and session page without sending an
answer, approving anything, or unblocking a workflow. A row of more than 5,000 questions goes to
the daemon in several requests; if one is refused, only its questions come back, with the reason,
and **Dismiss** sends them again.
A dismissed row leaves **to answer** while the session it names may still be blocked, so after
a dismissal **need you** can read higher than **to answer**, which without one it never does.
The two count different things - **need you** counts sessions, **to answer** counts each thing the
inbox is showing, one per question - so the gap between them is not the number of rows you hid.
Alerts are unaffected: [Alerts and Away mode](#alerts--away-mode) still decide what interrupts you.

A dismissal never expires and is never pruned, however many you make or however long ago. A
row that goes away and later returns saying exactly what it said when you dismissed it stays
dismissed. Earlier menu dismissals cannot hide a live permission prompt.

When the same row is dismissed more than once - it came back reporting something new and was
dismissed again, in this window or another - the newest dismissal is the one kept. A window that
dismisses a row without having seen a newer dismissal made in another window has its dismissal
refused, and the newer dismissal stands. If the row is still showing in that window, the reason
appears beneath it ("another window dismissed this since this one last looked"); if the newer
dismissal already hides the row there, there is nothing left to show and no message appears.

### Workflow runs (preview)

Enable **Workflow attention** under Feature flags to see one card per run that needs you.
**Workflow runs** follows questions from agents, session control requests and workflow cards. Blocks, owed actions and failures come first,
then stalled runs, oldest first within each group. A run whose session has gone leaves the list.
The Inbox, Need you, tray and dock count each visible run once, even when several repositories
share one session. If the session was already in Needs you, its first run takes that place.

**Open session**, at the top right of the card, closes the inbox and shows the run's session. A
snoozed run's row has it too, beside **Show now**, and so does a snoozed **Stuck** row about a
parked or unstarted workflow. These cards and rows leave the list when their session ends.

The list names each run's session, then the cause of its stop. The selected card opens with why
the run stopped and whether it needs a decision, failed, is your turn or stalled. Every action on
the card sits in that same panel. Moves that change the run come first, ending with
**Cancel and open PR**. **Open run**, **Remind me later ▾** and **Dismiss** follow. When one move
is the way forward, it is the solid button, it comes first, and a sentence above the buttons says
what it does. When several moves are equal choices, none is solid. What a skip costs, and that
**Cancel and open PR** ends the review, is printed above the buttons too. Below the panel, the round and
the repairs used so far show how much budget is left.

Between the card's header and the stop, a row of pills shows the pull request for the repository
the run reviews, in the board card's colours:

| Pill | Reads |
| --- | --- |
| Pull request | **No pull request yet**, or its number with **Open**, **Merged** or **Closed** |
| CI checks | **CI running**, **CI passing** or **CI failing**, with the number of failed checks when the check list is complete |
| GitHub Inspector | **Queued**, **Review pending**, **Clean**, the open findings or **Review failed** |

**CI failing** opens the check results and shows whenever the board card would raise its alarm.
**CI running** and **CI passing**, which the board card leaves unmarked, show only while the pull
request is open. The pull request and GitHub Inspector pills open GitHub. A dashed Inspector pill
is a dry run. No Inspector pill means the Inspector has not adopted the pull request, or an attached
repository's pull request has closed or merged and its feedback is gone. A branch update in progress
or blocked is noted beside the pull request.

Choose a recovery move directly. Adjust the extra rounds before granting them, or expand
a fresh capture to supply evidence. **Open run** goes to Runs. **Cancel and open PR** detaches
this repository's workflow and asks the session to publish. On a failed run, this action reads
**Tell it to open a PR**. If the checkout has nothing to publish or the session cannot receive
messages, the label reads **Cancel run** for an active run or **Detach workflow** for a failed
run. Detaching preserves the failed outcome. The daemon checks again when you click. These
actions have no confirmation dialog.

With [Workflow Inbox stage ledger](workflows.md#workflow-inbox-stage-ledger-preview) enabled,
the selected card shows stage progress, recorded failure evidence and the exact scope and cost
of an eligible rerun. While details load, or if the read fails or goes stale, the card announces
the evidence status and waits for current details before offering actions. A refused action
announces the reason and keeps focus on the control while it remains available. Acceptance
announces the receipt and advances focus as the stop clears. Replaying the accepted request
does not create another stop, Inbox row, desktop alert or count.

When [Workflow infrastructure auto-retry](workflows.md#workflow-infrastructure-auto-retry-preview)
is enabled, an eligible Persona pause stays out of the Inbox during its cool-off. If the run
still needs help after retrying, its card names the Persona and the timeout or disconnect and
offers **Retry the failed call**. The same card contributes to the Away digest.

**Dismiss** hides just this stop. **Remind me later** moves it to Snoozed, where **Show now**
brings it back. When anyone moves the run, the card disappears or updates to the next stop.
Starting work also withdraws a manual resubmission reminder. It returns if the session stops
and the same run still needs resubmission. Explicit decisions and hard stops stay visible
while the session works.
For a parked run, Idle's **In your Inbox** opens the visible card. Turning off **Workflow runs**,
dismissing the stop or snoozing it also hides that link. The same stop stays out of **Stuck**
and Idle's **Stalled** section so it cannot ask twice. You can still open the run in **Runs**.
Other idle work keeps its own rules.

In **Settings > Inbox**, the workflow stall threshold defaults to 30 minutes (upgrading a saved
15-minute prior default to 30 once while keeping any other chosen value). Choose a whole
number from 5 to 240. Time the session spends working does not count toward a stall. An active
declared wait (`report_awaiting` before its `expectedBy` deadline) suppresses stall attention
without pausing or resetting the stall clock; once `expectedBy` passes, the wait stops holding
the run and the stall clock applies. Neither
does time a review step spends running or queued, so a long test command raises no card. A
hung step is ended by its own time limit. You get a card if the step outlives that limit by the
stall threshold, or if a run is under review with no step behind it.

**Workflow desktop alerts** in the same panel defaults to **Off**. **Hard blocks** alerts for
blocked and failed runs with a live stop and waits that need your action.
**Hard blocks and stalls** also alerts when a run stalls. The dashboard closes a workflow
notification when its stop clears or changes. When an older daemon omits the verdict,
workflow transitions and parked stalls use their legacy alerts. This preference applies while
`workflow-inbox-cards` is on. The Away digest
lists each open Workflow runs card with its workflow, session and cause, even with desktop
alerts off. Hiding the category, dismissing a stop or snoozing it removes it from that list.
Buffered waits still appear as history when no open card represents them. You can change the
alert level even when Inbox in the title bar is off.

### System alerts (preview)

With `system-notifications` on, a problem in Mission Control itself has a row of its own. No agent
raised it, so it has no session: the row leads with ◈ and the name of the service that failed. Each
open alert counts 1 in **to answer**, in the title bar and in the desktop tray, including while
**Inbox in the title bar** is off. The card says what failed, how often and since when.
**Show technical details** unfolds what the service reported. The ways to settle it are:

- **Fix with agent** starts one troubleshooting chat with no repository, on a brief the daemon
  writes, and opens it when it has started. While that session lives the button is
  **Open session**, so an alert never has two. Not every alert offers it.
- **Retry** runs what failed again, for a service that supports it. The card says why when it fails
  again, and the row leaves when it works.
- A button named by the service, such as **Open backup settings**, opens the setting behind the
  problem.
- **Remind me later ▾** moves the alert to **Snoozed** for the time you pick, out of the count.
  **Show now** brings it back early. A different problem from the same service brings it back at once.
- **Acknowledge** takes it out of the inbox. The same problem repeating stays quiet. The alert
  returns for a different problem, or when the service recovers and then fails again.

An alert leaves on its own when its service recovers. A repeat of the same problem raises the count
on its card and nothing else.

The **System alerts** category in **Settings > Inbox** hides the rows, their snoozed reminders and
their count without settling anything. Desktop notifications for them are off until you switch on
[**System alerts notify**](#what-notifies-you). The [Away](#away-mode) digest lists alerts raised
while you were away either way.

Alerts raised while the preview is off are kept, and the open ones appear when you turn it on
without notifying you. Turning it off hides them.

Built-in sources currently raising system alerts:

- **Database backup (`database-backup`)** - scheduled backup failures (`scheduled`) raise an alert
  automatically with what failed and why (such as free disk space needed vs available, permission
  errors, or an invalid backup folder), link to **Settings > Storage > Backups**, support
  **Retry** (re-running a scheduled capture) and **Fix with agent**, collapse repeats without
  duplicates, and auto-clear once a scheduled or manual backup succeeds. Pre-migration backup
  failures during an upgrade (`pre-migration`) are recorded through the early-boot handoff so the
  rolled-back or next daemon surfaces them in the inbox, where **Retry** re-checks folder
  writability and disk space and a subsequent successful migration auto-clears the alert.

### Inbox categories

With the `inbox-title-bar` [flag](feature-flags.md#shipped-flags) on, you choose what reaches the
inbox, and a Stuck row or a report can be set aside without waiting for it to report something new.
The flag is on by default: an install that never chose has it, whatever **Enable all feature
flags** and **Alpha updates** say, and only switching **Inbox in the title bar** off under
**Settings > Feature flags > Advanced** turns it off. With the flag off, everything in this section
is inert and the inbox behaves as described above.

**Settings > Inbox** has one checkbox per kind of row: session control requests, parked on a menu,
ensemble decisions, pipelines, stuck sessions, waiting on you, worktree cleanup (while
`automatic-worktree-cleanup` is on), system alerts (while `system-notifications` is on), replies (while `voice-inbox-replies` is on), reports, and
**Workflow runs** during the preview. Every one is on until
you turn it off. A category that is off leaves the list, the tabs and the
[Inbox mark](#inbox-in-the-title-bar)'s figures, and nothing is
answered, resolved or marked read, so turning it on again shows the same rows. Questions from
agents always show. **Parked on a menu** controls optional forms and questions.
Permissions, trust checks, plan approvals and prompts that can only be answered in the inbox
stay visible until answered or withdrawn, even while dismissals load. Terminal menus lack a
reliable prompt type, so every single-choice terminal menu stays visible too.

The Reports category replaces the alert popover's
**Agent reports are listed in the inbox** switch: the first time the daemon sees the flag on, it
copies that switch into the Reports category, once, and the popover then links to Settings > Inbox.
On an install that never chose, that first time is the first daemon start after the upgrade that
made the flag default-on, so an operator who had turned reports out of the inbox keeps them out.
The setting is stored per machine, under the published key `inbox.categories.<category>`.

A row in a category that is off still accounts for its session, so the session is not drawn again
under **Waiting on you** in its place.

**Remind me later on a Stuck row.** A Stuck row offers **Remind me later ▾**, with the same presets
as a question's. The daemon sets the return time from its own clock. The row moves to the
**Snoozed** tab with its return time and a **Show now** button, and the snoozed count in the
Inbox mark's name and tooltip includes it while the Stuck category is on. A snooze hides only the rule that fired: if the session stalls
under a different rule, its row shows at once. A session holds at most one snooze, so snoozing it
again replaces the first. The daemon's snooze sweep brings the row back when its time passes,
in every open window and with no reload, and **Show now** brings it back early by the same path.
Turning the Stuck category off removes snoozed Stuck rows from the Snoozed tab and the mark's
snoozed count but keeps the snooze, so turning Stuck on again shows them with the same return time.
One handoff is an exception. An idle stall (unfinished work, or a parked workflow) is a Stuck row
only while Idle's **Stalled** section does not draw its session, for example a resident kept in
the residents drawer. If the session later lands in Stalled, Stalled draws it and the inbox lets
it go: a snoozed row then leaves the Snoozed tab, the mark's snoozed count and its **Show now**,
and Stalled shows the session without applying the snooze.

**Dismiss on a Stuck row** sets aside that rule for that session for good: a later stall under the
same rule, whatever it found, stays hidden. Each rule is dismissed on its own, so dismissing a second
rule on the same session keeps the first one hidden too. A dismissal stored before the flag was on still
matches as described in the table above. The session's snooze and its rule dismissals are deleted
when the session is evicted.

**Dismiss on a report** takes that report out of the inbox for good, together with every later
version that replaces it. The report is not marked read, and its conversation entry is unchanged.

**Tray and dock.** While the flag is on, the desktop tray title and the macOS dock badge show the
badge figure, the number of asks the Inbox counts, computed by the daemon even with no dashboard
window open. See [Inbox figure in the tray and the dock](desktop-and-packaging.md#inbox-figure-in-the-tray-and-the-dock).

**Mutes silence notifications only.** While the flag is on, muting an agent in Settings > Reports, or
from its report card, stops its notifications. Its reports stay listed in the inbox, on its **To read**
tab and in the Inbox mark's neutral unread-reports badge; use the Reports category or a report's
**Dismiss** to take them out. With the flag off, a mute also hides the agent's reports from the
inbox. So on the first open after the upgrade that made the flag default-on, the unread reports of
agents you had muted are listed again; dismiss them, or turn the Reports category off.

### Focused Inbox

**Focused Inbox** (`focused-inbox`) is on by default. It manages Inbox volume and written detail
from one place while keeping ordinary conversation answers and spoken answer length independent.
To turn it off, use **Settings > Feature flags > Advanced**.

- **Quick access and return.** The Inbox header shows an **Inbox settings** button in both the
  title-bar and legacy Inbox layouts. Clicking it opens **Settings > Inbox** and offers **Return
  to Inbox** to restore your prior page, Inbox filter tab, selected entry, scroll position, focus,
  and unfinished drafts.
- **Volume and effective rules first.** **Settings > Inbox** summarizes what appears right now,
  distinguishes hiding a category (which leaves storage and filing running without marking items
  read) from Report mute (notifications and announcements only when `inbox-title-bar` is on; also
  hides reports when off), Reply mute (hides that speaker's Replies while filing continues), and
  spoken source mute (controls speech independently). Blocked Voice prerequisites are shown
  without turning them on; Reports and written detail continue to work without Voice.
- **Overview and pages.** With **Inbox settings hub** (`inbox-settings-hub`, on by default under
  **Settings > Feature flags > Advanced**), **Settings > Inbox** opens on cards that show the values in
  effect: **Rows to answer**, **Replies & reports**, **Previews & summaries** and, while
  `workflow-inbox-cards` is on, **Workflow runs**. A card opens its page. **All Inbox** goes back,
  and the tabs at the top move between pages. Search results and links to one control open the
  page that holds it. A save that fails after you leave its page is still named on the page you
  moved to. Without `inbox-title-bar` there are no row categories, so **Rows to answer** is not
  offered. With the flag off, or with Focused Inbox off, the settings stay on one page. Nothing
  saved changes either way.
- **Written detail (`ui.inbox.writtenDetail`).** Stored per machine as **Concise** (default) or
  **Detailed**. Applies immediately to safe deterministic previews for individual Replies and
  Reports: Concise targets two short sentences and Detailed targets five sentences. When an item
  fits within the active preview budget (with no code blocks, tables, or images), the card renders
  its original Markdown directly inline. When content exceeds those limits or contains formatted
  blocks, the collapsed preview shows the lead, adds a **Caveats** section when omitted caveats are
  present, adds a **References** section when eligible HTTP(S) links or file paths are present
  (omitting either section when empty), and labels the overflow behind **Show full text** /
  **Show preview** for that reading only. Originals are never rewritten and expanding or collapsing
  never marks an item read.
- **Report briefs.** With **Report briefs** (`report-briefs`, on by default under **Settings >
  Feature flags > Advanced**), the cards stop picking sentences out of the text, and the **Caveats** and
  **References** boxes are gone. A report opens on the brief its agent wrote: what happened, then
  **For you** (what you have to do, or **Nothing needed.**), then **Watch out** when something
  would change what you do next. Links sit in the line they belong to. **Full report** opens the
  whole report under the brief. A report without a brief (an older one, a Mission Control notice,
  or one from a session started before you turned this on) and a single Reply show their own text
  in order, clipped at about 14 lines with **Show the rest**. The list row leads with **For you**,
  then what happened, then the opening of the text. Conversation cards that combine several
  Replies are unchanged by it (see **Reply briefs** below), and none of this marks anything read. **Written detail** then sets only
  the length of list rows, the grouped conversation summaries and the writing guidance. Turn it off to
  get the previous previews back at once; briefs already posted are kept. How an agent
  supplies one is in [Agent reports](sessions.md#agent-reports).
- **Reply briefs.** With **Reply briefs** (`reply-briefs`, on by default under **Settings >
  Feature flags > Advanced**), an agent sends the same kind of brief with its final reply to a voice request, and long
  Replies open on it: the answer, **For you**, and **Watch out** when there is one. **Full reply**
  opens the whole reply beneath. A single reply of about eight lines or less shows as written even
  when it has a brief, and so does any reply without one. A conversation of several unread Replies
  opens on the newest one's brief, however short that reply is. The others are listed under
  **Earlier**, newest first, on one line each that opens to the full text. A **For you** from an
  earlier reply stays on its line, because Mission Control does not know whether you settled it
  since. The conversation card then has no **Caveats and notes**, **References**, conflict note or
  automatic summary. The list row leads with the newest answer and what it needs from you, and
  names an earlier request when the newest reply has none. Actions, counts and originals are
  unchanged, and opening text marks nothing read. This switch and **Report briefs** work
  separately. How an agent supplies one is in [Replies in the
  inbox](voice.md#replies-in-the-inbox-preview).
- **Future Report guidance.** Written detail also supplies matching writing-style guidance for
  future Reports while preserving your custom posting instructions; see
  [Agent reports](sessions.md#agent-reports) for the precedence, budget, and startup timing
  contract.
- **Verified speech, delivery reasons, and held replay.** While `focused-inbox` is on, filed
  Replies carry an opaque conversation continuity key (never exposing raw process IDs or working
  directories) and display a safe filing reason (such as held during a call, interrupted playback,
  or written details not spoken) when one was recorded; Replies filed before this metadata existed
  receive no retroactive backfill and show no reason label. Eligible Replies remain visible
  alongside bound Reports. For held spoken answers and how later playback interacts with written
  Replies, see [Replies in the inbox](voice.md#replies-in-the-inbox-preview) (under **Held playback
  and duplicate clearing**). If a Reply leaves the inbox while you are typing a response, your draft
  is kept in a **Saved reply drafts** band without silently retargeting another item. Content-free
  **Reply delivery failures** notices surface storage save failures in the inbox; see
  [Replies in the inbox](voice.md#replies-in-the-inbox-preview) for retry, restart, and
  conversation-link behavior.
- **Conversation summaries and unread actions.** While `focused-inbox` is on, unread Replies
  that share a verified opaque conversation continuity key are combined into one local summary
  card ordered by its oldest unread member. Replies with uncertain or legacy identity stay
  isolated per request and never merge across sessions, forks, resets, or resident relaunches.
  Each visible conversation group counts once in **to read** (alongside each visible Report,
  labeled **items to read** in the title bar, tooltips, and accessible names), while questions,
  plan forms, control requests, stalls, and backstops stay independent. A single unread Reply
  uses the compact Phase 1 preview; a multi-reply group leads with the latest outcome and
  timestamp, lists earlier timestamped updates, surfaces source-linked caveats, delivery reasons,
  truncation notices, and links directly from the originals, and notes conflicting outcomes
  without manufacturing resolution. Expanding **Show N originals**, playing audio, or opening the
  conversation never marks anything read. **Mark N read** sends the explicit captured subset,
  group key, and snapshot token to `POST /api/voice/replies/read-batch` (at most 1,000 IDs per
  transaction), letting fresh arrivals survive untouched, treating already-cleared rows
  idempotently, refusing stale/hidden/expired/protected targets, and retrying only outstanding
  captured IDs on partial failure. **Cmd+Enter** (**Ctrl+Enter**) presses **Mark N read** on the
  conversation card, and once one original is selected it and singular voice commands belong to that
  one original instead (singular voice commands are never bound to **Mark N read**); replying to a Reply whose originating conversation changed
  (such as a reset session or relaunched replacement resident) requires explicit handoff
  confirmation before sending.
- **Linked Reports and additional details.** While `focused-inbox` is on, a visible unread Report
  and a visible unread Reply that share a verified originating request correlation (an explicit
  validated `requestId` on `post_report`, a single open uncancelled request within 24 hours when
  `requestId` is omitted, or verified `replaces` continuity within 24 hours in the same conversation and resident run) pair
  into one **to read** entry under **Reports**, removing that Reply from standalone Reply grouping
  without copying Reply text into permanent Report storage or extending Reply retention. Pre-upgrade
  candidate bindings, Mission Control notices, competing roots, and cross-run replacements never
  attach. Inside the Report card, **Additional details** shows any unique details or the full
  original Reply when comparison is uncertain, and collapses only an exact repeat behind **Show
  original** (preserving **Every reply** as an accessible original). **Mark read**, **Mark all
  read**, **Dismiss**, Report mute, Reply mute, **Play**, **Send reply**, and **Start a follow-up
  task** stay scoped to their own source; hiding, dismissing, or reading the Report alone releases
  any still-unread Reply back to its standalone group, while a hidden or muted Reply contributes
  nothing visible or countable to the Report. Pinned unlisted reports from notifications never
  steal a Reply or add a duplicate count. **Mark report and reply read** invokes the
  operator-protected `POST /api/reports/:id/read-with-reply` endpoint, validating both IDs, the
  exact Report version, visibility, pairing membership, snapshot token, and absence of pending
  follow-ups in one transaction before publishing either event; a stale replacement refuses rather
  than retargeting, and reading one source separately never clears the other by inference. Turning
  `focused-inbox` off restores legacy Report substitution for new work only while leaving already
  retained independent Replies accessible under source rules until handled or expired.
- **Automatic summaries (`ui.inbox.automaticSummaries`).** Defaults on while `focused-inbox` is
  enabled, with an explicit opt-out in **Settings > Inbox** and at first exposure inside a
  multi-reply conversation card. When 2 to 12 complete, visible, standalone unread Replies in one
  verified conversation accumulate within the active activation epoch (up to 24 KiB combined input
  and a minimal valid serialized summary within the 4 KiB output cap, after a 15-second quiet
  period, at most one call per conversation per minute, two concurrent daemon jobs, 32 waiting
  groups, and one 20-second attempt), Mission Control invokes the isolated `inbox-summary` job on
  that conversation's verified original provider only. Pre-activation or legacy Replies stay local (and are rendered in a separate **Earlier (local only)** outline for
  mixed groups). Unknown, mixed, disabled, or non-isolated providers, sensitive payloads,
  truncated Replies, and Report-attached extras stay on the deterministic **Local preview**. Before
  any cache write or display, the daemon validates every returned paragraph verbatim against the
  current snapshot, requires every distinct reply and the newest reply intact (skipping only
  earlier exact consecutive repeats with matching metadata), rejects conflicting outcomes or
  over-budget output (> 4 KiB), and discards the whole candidate on any failure without retry.
  Validated summaries live only in daemon memory (at most 100 groups, 4 KiB each), carry a safe
  **AI summary** label with the provider name, and never alter counts, actions, or originals.
  Turning automatic summaries off cancels queued and in-flight jobs and clears AI text across all
  windows immediately (prior transmissions cannot be recalled). While
  **Reply briefs** is on, none are written or shown. Your choice is kept and applies again, from a
  fresh activation epoch, when you turn that preview off.
- **Access and rollback.** See the [session settings inventory](session-settings-inventory.md) for
  `ui.inbox.writtenDetail` and `ui.inbox.automaticSummaries` session read and operator-only write
  rules, [Models](models.md#the-background-jobs) for the `inbox-summary` job constraints,
  [Security](security.md#automatic-inbox-summaries) for provider verification and isolation, and
  [Focused Inbox](feature-flags.md#focused-inbox) for flag toggle and rollback behavior.

### Did not start

With the `inbox-launch-failures` [flag](feature-flags.md#shipped-flags) on (the default), every open
[launch failure](dispatch-and-backlog.md#when-a-dispatch-does-not-start) is also a row in the
**Did not start** section, after **Stuck finalizations**. Attempts of the same work that failed
for the same reason share one row, as they share one tile. Each row names the task, its kind and
the phase it stopped in, prints the whole reason, says how many attempts failed that way and how
long ago the last one did, and says what Mission Control will do next:

- **Back in Backlog**: it starts again on its next dispatch.
- **Did not start** with nothing kept: nothing retries it until you press **Retry** (or, for a
  resident, **Launch again**).
- **Session kept** or **worktree kept**: nothing retries it, because a retry would reclaim the
  worktree the agent may still be using or discard the kept checkout. Open the session, or look at
  the checkout, before you retry or cancel the task.

The row carries the same **Retry**, **Launch again**, **Open profile**, **Open**, **Report bug**
and **Dismiss** buttons as the board, plus **Show**, which closes the inbox and shows the failure
on the board. **Dismiss** dismisses the launch failure itself, so the row, the board tile and
**did not start** clear together, and the task keeps its reason. The inbox's own dismissal store
is not used. Inbox categories do not filter these rows, and they are listed even while your inbox
dismissals are still loading.

A row is never counted in **to answer** or the Inbox mark, because **did not start** already
counts it, and it is listed under the inbox's **All** tab only, never **To answer**. The inbox header adds **N did not start** instead. With the flag on, clicking
**did not start** in the top bar opens the inbox on the newest failure's row instead of the board.
With the flag switched off, the inbox has no Did not start section and **did not start** opens the board.
`e2e/specs/inbox-launch-failures.spec.ts` covers a real failed dispatch reaching the row and
Dismiss clearing the row and the top bar figure.

### Inbox in the title bar

With the `inbox-title-bar` [flag](feature-flags.md#shipped-flags) on (the default), the title bar ends in an
**Inbox mark**: a round button with an inbox tray inside a ring. It replaces the **to answer**,
**snoozed**, **to read** and **inbox unavailable** segments. With the flag switched off, the title
bar shows those segments instead.

- **The ring** shows what you owe, clockwise from 12 o'clock. The amber arc is the asks where the
  agent has stopped. The blue arc is the questions an agent is still working past. With nothing to
  answer, the ring is a plain track.
- **The amber badge** holds the action total, which always equals the Inbox's **To answer** tab.
  Above 99 it reads `99+`. It is hidden at zero.
- **The neutral badge** holds the unread reports. It follows its own count, so a report with
  nothing to answer shows only this badge.
- **The name and tooltip** say all of this in words: for example "Inbox, 6 to answer, 4 blocking,
  2 still working, 2 unread reports". The tooltip also names the key that opens the Inbox and any
  snoozed asks. The colours are never the only signal.
- **While the dismissals or the snoozes cannot be read**, the Inbox is held: the ring is a dashed
  track and the name begins "held until your dismissals and snoozes can be read". The Inbox
  counts no questions until the first successful read of both, and then the mark returns on its
  own. The **need you** tooltip and the Inbox itself say it is held at the same time.

**need you** and **working** count exactly what the Board's **Needs you** and **Working** columns
count, over the whole fleet. A Board search or a filtered Board never lowers them, and the
**need you** tooltip says "(the Board is filtered)" while it is. When a Needs you session adds
nothing to the amber badge, the tooltip names why. It may be in a category that is off, have only
a snoozed item, or have only a dismissed item. A report is never the reason, because a report never
puts a session in Needs you.

The Board's **Needs you** header draws one dot per ask its sessions hold, amber for blocking and
blue for still working, up to eight, then `+n`. Screen readers hear the total as "N asks".

**Opening the Inbox.** Click the mark, click **need you**, or press <kbd>i</kbd>. Press <kbd>i</kbd> again to close it.
The key does nothing while you type in a text field or while another dialog is open. Every other
way into an ask opens the Inbox on that ask:

- In a conversation, <kbd>i</kbd> opens on that session's first pending item. If the session has
  nothing pending, it opens at the top row.
- A question's **Answer**, or a filed plan's **Open**, in the conversation selects exactly that
  item.
- The conversation header's question badge, a Board card's ask flags (**review** and
  **N questions open**) and the Residents drawer's ask row open on that session's first pending
  item.

With the flag switched off, these routes open the session's review queue. A Board card's ask flags open
it too; before, they were labels only.

An Inbox opened while it is held lists no question yet. Once it can be read, it selects the item
that open asked for, as if it had just opened. If you picked a row or a tab in the meantime, your
choice stays.

**Focus.** At full width, the selected row takes focus and scrolls into view. When the Inbox is
narrow enough that the selected item fills it, the item pane takes focus instead. With nothing to
select, the list takes focus and reads its empty text. Closing the Inbox returns focus to the
control that opened it.

## Roundup

Click **Roundup** for a one-look snapshot of every session, assembled from the same live
data the fleet shows: **who needs you** (needs-input, pending reviews, sessions sitting on an
[option menu](sessions.md#answer-a-sessions-menu-from-the-dashboard)),
**who's working** (with their intent + activity), **what's idle**, the **backlog**,
and **recent outcomes**. Dispatch a backlog task, [edit it](dispatch-and-backlog.md#edit-a-shelved-task) by
clicking its name, or drop it right from the panel, and **Mark
done** a running task with its outcome (e.g. "opened PR #123") to close the loop. A cancelled
or failed row in recent outcomes offers **Reschedule**, which puts the task
[back in the backlog](dispatch-and-backlog.md#send-a-dispatched-task-back-to-the-backlog) at
its old position after a confirming click. Enable **Failed task history in Sitrep** under
**Settings > Feature flags**, then select **Failed tasks without a session** under
**Recent outcomes** to find failed records even after they leave the recent window.
**Delete** asks for confirmation and removes the record through the usual cleanup and
archive checks. If cleanup is refused, the row shows the reason and remains available.
Turning the preview off returns Sitrep to recent outcomes. An already confirmed deletion
can finish through the same cleanup path.
**Copy as
markdown** yields a paste-able digest (also at `GET /api/report.md`; JSON at `GET
/api/report`).

Both endpoints read sessions, tasks and Pipeline state directly from the live registry.
The daemon resolves task references in the activity and reasons included in the report.

The ☰ **Backlog** stage on [the Line](ui.md#the-line-the-pipeline-strip-above-the-fleet) used to
open this panel and now opens its own [drawer](ui.md#the-stage-drawers) - the queue in plan order,
which is the narrower thing that button's sentence promises. The drawer's footer escalates
here, because this is still where the backlog is read *against the rest of the fleet*: which
of those queued items is waiting on an agent that needs you, and what finished while you were
looking away. Nothing about this panel changed.

## Alerts & Away mode

So you don't have to watch the fleet, the dashboard can **alert you when a session
needs you**. The daemon already streams every attention event over SSE; the browser
turns those into a **desktop notification + a short sound** in the browser or Electron the moment a
session goes to `needs-input`, a session stops on an
[option menu](sessions.md#answer-a-sessions-menu-from-the-dashboard) (which needs no hooks, and says
how many options it's offering), a review lands, or a
dispatched task fails. A dispatch that never started is titled **Did not start**, including one
that failed while provisioning and went back to the Backlog, which used to raise no alert at
all. The dashboard also draws the failure in place; what it shows and which actions it offers
are described in [when a dispatch does not start](dispatch-and-backlog.md#when-a-dispatch-does-not-start). It's zero extra tokens - the daemon (not an LLM) does the
watching - and there's no phone/SMS piece; it's the open dashboard tab that alerts.

**Only things blocked on you ever interrupt.** Informational events (a session going
idle, a task finishing) are detected but never notify; they're digest material. Alerts
fire on the *transition* into attention (once, not every tick) and de-dupe, so a
waiting session pings you once. The chime is synthesized with the Web Audio API (no
asset, no network).

### What notifies you

The alerts popover has a **What notifies you** group under **How you're reached**, with five switches, all on by default:

| Switch | Off means |
| --- | --- |
| **Blocking questions notify** | A question the agent waits on inside the call raises no notification. |
| **Questions filed while working notify** | A question filed with [Ask without stopping](sessions.md#asking-without-stopping) raises no notification. |
| **Agent reports notify** | A report raises no notification. To silence one agent rather than all of them, [mute it](#when-reports-get-chatty). |
| **Agent reports are listed in the inbox** | Reports leave the inbox's Reports section and the **to read** figure. They stay in each conversation and are not marked read, and a report notification still arrives. |
| **Stuck sessions notify** | A [stuck session](#stuck-sessions) raises no notification. |

While the `system-notifications` preview is on there is a sixth, **System alerts notify**, which is
off until you turn it on. On, a new [system alert](#system-alerts-preview) or a different problem on
an open one raises a notification, and clicking it opens the inbox at that alert.

A notify switch only stops the notification: the item is still in the inbox. Every other alert
is unchanged.

**A report notification** is named by the agent's display name and worded by what the agent did
after posting. An agent calls `post_report` mid-turn, so the daemon waits up to 20 seconds: if
the session is seen working and then stops in that time, is seen stopped or blocked on you (a
confirmed idle state, an open question, a menu), or leaves, the notification reads
**Steve's back: Build failure diagnosed**, and otherwise, when the time is up, **Steve posted a
report: Build failure diagnosed**. A session that reports no working state at all, such as one
without hooks, gives no evidence that it stopped: while it is still present when the time is up,
its report takes the second wording, and if it leaves first, the first. After an ordinary post,
"back" can therefore trail it by up to 20 seconds. A report read or replaced within that time
raises nothing, and a session that stops without posting a report stays silent.
A report the daemon had not yet worded when it stopped is worded from its session's state after a
restart, against its original 20-second deadline: a restart neither extends nor restarts it. If
that deadline has passed before the restarted daemon sees the session again, the wording waits
for the session's first sighting, up to one more 20-second period, after which a session still
unseen is taken to have left and the report is worded "back". Only a report whose deadline
passed at most 20 seconds before the restart is recovered this way; an older one that was never
worded, including every report posted before this build, is left alone and raises no notification.

**Clicking a report notification** opens the inbox at that report. The first row that matches
decides:

| At the time of the click | What opens |
| --- | --- |
| The report was replaced | The latest report of its chain, then the rows below apply to it. The older version is not shown in the inbox. |
| The Reports section lists the report | The inbox, with that report's row open. |
| The inbox does not list it, for any reason: reports are unlisted, or it was already read | The inbox, with that one report drawn open above the sections under **Opened from a notification**. |
| The report cannot be loaded | The inbox, with a line saying so. |

The click records that the report was opened and never marks it read. The **Opened from a
notification** band changes neither the Reports section nor the **to read** figure, offers
**Mark read** while the report is unread, and is gone when the inbox closes. A report the
dashboard no longer holds is read from `GET /api/reports/:id`, which returns the report and, when
it was replaced, the latest report of its chain. Like opening a report, that lookup is the
operator's: an agent's token, credential or attribution is refused with 403.

### Stuck sessions

The daemon also watches for sessions that have **gone quiet**, which no state
transition can announce - a stall is defined by nothing happening. Four rules, all
deterministic: an instrumented session that claims to be working but hasn't reported
in ~10 minutes; a session idle ~20 minutes with a task or queue still open against it
(the "died with work unfinished" case); a session idle that long with a **workflow run
parked on it**; and a Foreman escalation nobody answered. A stuck session is
attention-level, so it breaks through even while you're away.

While an open workflow owns the next move, its session is exempt from stall detection. Idle
sessions under active review appear under **Held by a workflow**. A run parked on its session
for a repair turn or a pushed head can still raise **Workflow run parked** after the idle
threshold.

A resident's standing task stays open between iterations and does not count as unfinished
work. Its scheduled waits therefore do not produce a Stuck row. An open queue, a parked
workflow, an unanswered escalation, or a silent active turn can still flag a resident.

A session standing on a [blocker](sessions.md#blocked-sessions) is exempt from the two idle
rules (open work and a parked run): it is waiting on someone other than you, and its blocker
already explains the silence, with its age on the card. A blocker raises no alert of its own,
a flagged reply is a card pill only, and neither counts as an answer you owe.

A session [awaiting a background process](sessions.md#sessions-awaiting-a-background-process) is
exempt from the same two rules only until the deadline it declared. Once that passes the card
reads Overdue and the rules apply again from that point, so a watcher that died cannot keep a
stalled session out of the alerts. An Overdue wait raises no alert of its own; the stuck-session
alert is the one that fires.

The parked-run rule is the backstop for a review loop that quietly stopped. A run
waiting in `waiting_for_session` or `waiting_for_new_head` is waiting on *that session's
next turn*, so a session that took the repair packet, made the fix and went idle has
work outstanding against it even though its task is done and its queue is empty. The
alert names the missing step rather than the silence - "repair round 2 never reopened",
or "waiting for a pushed head" for the GitHub Inspector findings that clear only when the
poller sees a new head **on the remote**.

Pre-PR ship recovery also produces attention when safe automation has no next send. A prompted
completion with `verification_failed` escalates immediately because no model judged the work.
An eligible ship session that remains stalled through three bounded recovery sends escalates on
the next due pass without a fourth instruction. Both are durable Foreman escalation episodes, so
they appear in the session's Foreman history, the fleet decision ledger, and the ordinary
Foreman-attention path. Opening the record shows the recovery reason, attempt history, delivery
knowledge, and completion context instead of presenting an unlabelled idle session.

It deep-links to the **run** rather than to the session, because the run is where that
step is named and where its state can be read. What you can do when you arrive is not a
property of the status alone - it depends on the run's resumption posture, which is the
same distinction the Line uses to decide whether the run is counted as yours:

- **`waiting_for_session` on a `manual` version or a Preview binding** is yours to move.
  Nothing but a human resubmit reopens it, and that control is on this page. These are
  the runs counted as **needing you** from the moment they park.
- **`waiting_for_session` on an `auto` version delivering `live`** is *not* yours, and is
  never counted as such: the resumption observer reopens it seconds after the agent
  settles. Reaching this page from a stuck alert means that observer has been retrying
  and failing for the whole threshold, so the run's own state is the thing to read. A
  manual resubmit is still available; it is simply not the expected move.
- **`waiting_for_new_head`** has no such control at all, under any posture. Nothing on
  this page - or anywhere else in the app - restarts it: it clears only when the
  GitHub Inspector poller observes a new head that the bound session has **pushed**. The deep
  link is context rather than a remedy, and the useful next move is to get that branch
  pushed.

For that second case the daemon goes one step further and says whether the push is
actually the missing step. It reads the bound checkout locally - never fetching, never
pushing, never typing - and when it finds work the remote has not seen, the sentence names
it: *"waiting for a pushed head **and you have 2 commits that are not pushed**"*. That is
the difference between a session that fixed the findings and forgot the last step and one
that did nothing at all, which is otherwise invisible from the daemon's side.

The comparison is the branch's **configured upstream** - `@{upstream}..HEAD`, the commits
the branch it tracks has not received. That is the ref the GitHub Inspector is watching, because
it is the one the pull request points at, so commits that reached some other branch or
some other remote have not reached the thing being waited on.

The upstream is also the gate. A branch that tracks nothing stays silent rather than
being counted from its first commit, because work nobody ever meant to push is not a
forgotten step.

When it cannot make that claim it says nothing extra, and the wording falls back to the
plain wait. A branch that tracks no remote, a detached HEAD, and a git call that failed
are all *unknown* rather than *not pushed* - being told you forgot to push a branch that
was never meant to be pushed sends you looking for a mistake you did not make. A checkout
level with its upstream is also silent, for a subtler reason: that only proves a push is
not the missing step, not that the head the GitHub Inspector wants exists.

![The run a stuck parked-run notification opens, showing the parked round and its state](images/line-review-parked-toast-run.png)

The same sentence is what the return digest prints if the stall happened while you were
away, so the desktop toast and the digest line can never describe one stall differently -
both are rendered from the alert the stall produced:

![The away digest naming the parked run and the round that never reopened](images/line-review-parked-digest.png)

That one is a `waiting_for_session` run, so the line ends "repair round 1 never reopened" -
the missing step is a resubmit. Here is the same card for a run parked on
`waiting_for_new_head` whose checkout is holding work the upstream has not received:

![The away digest for a run parked on waiting_for_new_head, reading "No-Mistakes Review is waiting for a pushed head and you have 2 commits that are not pushed"](images/line-review-parked-unpushed-digest.png)

Same card, same rollup, same clock. The only thing that differs is the half of the sentence
that says what to do next - and that half is the whole feature.

Runs that will never resume themselves do not wait for that clock at all. A run on a
`manual` version or a Preview binding is counted as **needing you** on the Line's Review
strip, in the Review drawer and in the palette from the moment it parks, because nothing
but a person moves it.

This is what that rule changed. Both pictures are the same parked run - a `manual` version
on a Preview binding, one failed reviewer, `Waiting for the session`. Before, the Review
stage counted it and said nothing else, and the drawer listed it unmarked, so a run only a
human could move was indistinguishable from one the daemon had in hand:

![The Review stage and drawer before the rule, listing a parked run with no marking at all](images/line-review-parked-before.png)

After, the same run is counted as yours, on the stage and in the drawer, and the row is
marked amber for "your turn":

![The Review stage and drawer marking a parked run that only a person can move](images/line-review-parked-needs-you.png)

An `auto` version delivering `live` is the daemon's own to reopen and is never called
yours - the resumption observer picks it up seconds after the agent settles, and saying
otherwise would be telling you to do by hand something already in hand. The run below is
in the identical state, down to the failed reviewer and the "Waiting for the session"
line, and is deliberately left unmarked:

![The same parked state on an auto, live run, counted but not marked](images/line-review-parked-auto.png)

### Away mode

Open the alerts control in the top bar - **🔔** when alerts are on, **🔕** when they're
muted, **🌙** once you're away. The panel is split by what owns each setting. Under
**How you're reached** sit the two delivery channels for this machine, **Desktop
notifications** (with **Enable desktop alerts** above them when the browser has not
granted permission yet - that click also unlocks the chime) and **Sound**. **Away
mode** sits below them in its own card, because it is not a third channel: it is
daemon state that survives closing the tab.

Desktop notifications default to **off**; enable them here even in the macOS app.
The desktop shell's [permission request handler](../src/main/index.ts) is configured to
accept `notifications`. An isolated temporary-profile probe on 2026-11-12 (America/New_York),
using that handler with Electron 43.8.4 on macOS 26.6.2 (25G83), arm64, observed
`Notification.permission === "granted"` before and after `Notification.requestPermission()`.
The exact retained probe result is `txt_899557ceac6566cb79d2e57e6533bdb8`
(`notifications-repair-environment`), in Mission Control workflow run
`474363db-7d3f-474d-a815-18f559d35dc0`, submission
`0df21d34-b0e7-4f5d-97a6-e3527c0f89d6` (No-Mistakes Review, issue #1444).
That probe verifies the renderer permission gate only; it did not send a notification.
Separately, on 2026-11-12 the operator enabled notifications in the running 2.1.0 macOS app,
then a fresh `request_input` produced a native banner. The exact capture in that same
submission is `img_ef4931c8a0b164e656c59e05dad4bddf` (`notifications-native-banner`,
2026-11-12 20:21 America/New_York); `notifications-native-steps` records the manual trigger
sequence. It shows the earlier **needs review / to review** copy, so it confirms delivery on
that installation, not the revised wording below or delivery on every macOS configuration.

The revised wording was captured in **Notification Center** on 2026-11-12 at 20:49
America/New_York, using the signed 2.1.0 shell with this checkout's updated renderer loaded
through its development URL. In the same workflow run, evidence registration generation 4
contains image item `notifications-native-revised-center`
(`native-request-input-revised.png`) and trigger record `notifications-revised-native-steps`
(`revised-native-trigger-steps.txt`). The image shows **MacOS Notifications needs your answer**
and the actual question preview. The operator did not see a transient banner on either
attached display; the capture establishes Notification Center delivery, not transient banner
appearance. The cause of that difference was not established.

Permission does not enable the delivery preference or override macOS.
In **System Settings > Notifications > Mission
Control**, allow notifications and choose a banner or alert style. Check Focus settings
if banners are still suppressed. Browser users must also grant their site's notification
permission. Sound and desktop notifications are independent switches.

An agent's `request_input` uses the review channel. A growing pending-question/review
count alerts even when an older question is still unanswered; a retry of the same pending
question does not. The notification names the session or task, says **needs your answer** for an
input question, and previews the newest pending question (up to 240 characters). A question filed
with [Ask without stopping](sessions.md#asking-without-stopping) alerts the same way when the session's count of open questions grows; its title says **has a
question, still working** while the agent works past it, and **needs your answer** once it has
stopped. No second alert fires when a working session later stops on it. Other
reviews show their title rather than their raw diff or plan. Reconnect summaries retain
that question or review detail. Opening the dashboard adopts existing questions silently. Reconnecting
an already-open dashboard coalesces missed attention into one catch-up notification. A report
missed while disconnected is the exception: it
keeps its own notification, worded and opened like any report notification.
The desktop window can be hidden, but quitting the app stops dashboard notification
delivery. The daemon alone does not send desktop notifications.

Turning **Sound** off keeps desktop notifications visible but silent, including the
catch-up notification after a disconnect. With Sound on, Mission Control plays its
chime without a second system sound. If browser audio cannot play, including before
the first interaction after a reload, an enabled desktop notification supplies the
system tone instead. Chimes and system tones share the same 1.2-second burst limit;
later alerts still show desktop notifications but stay silent. Within one batch,
only the first notification may request a system tone. Rate-limited chimes remain
quiet; they do not trigger this fallback.

The session detail always states what would actually happen and names only the channels that are
live. With desktop and sound on, for example, it reads "Blockers interrupt via desktop
and sound; everything else waits in the digest". With **both channels off it says
"Nothing can reach you"** and changes colour, because away mode is not itself a delivery
path - with nothing to interrupt you on it can only hand you a digest when you get back,
and the panel never claims otherwise.

Switch away mode on and the session detail expands to show how long you have been gone
(`away 1h 04m`), how much has piled up (`7 buffered`), and a **Digest** button that
unfolds a preview of what is waiting. That preview is a *look*: the real digest is
written when you return, and reading it is what consumes it.

While away, anything blocked on you still notifies immediately, unless you turned its switch off
under [What notifies you](#what-notifies-you) - everything else accumulates. Agent reports wait too: they raise
no notification while you are away, stay in the inbox, and the digest's rollup says how many are
waiting and from whom ("4 reports waiting: Steve, Carol and 2 others"). A
[muted agent's](#when-reports-get-chatty) reports are never counted. It counts the reports
waiting as you return: one posted just before you came back is included before its notification
wording is settled, and one you read or that was replaced while you were away is not. A report
the digest counted raises no notification afterwards, even when its wording settles after you are
back, after a page reload, a reconnect or another away window, or after a daemon restart: once a
dashboard claims the digest, the daemon stores on the report that a digest counted it. Until then
the mark is held in memory beside the digest, so a restart before any dashboard claims it loses
both, and those reports are treated as never counted. A report announced while a dashboard is still
loading, before it knows whether you are away, waits for that answer: it notifies only if you are
not. Stuck sessions still break
through unless **Stuck sessions notify** is off. When you come back, you get **one card** summarising the window: a couple
of sentences written by Haiku over what actually happened, a deterministic rollup
beneath it ("1 stuck · 3 finished"), and the per-event lines with what needs you
first. Repeats coalesce, so a session that finished twice is one line with a count,
not two notifications. A quiet window produces nothing at all.

With the [Achievements](achievements.md) preview on, achievements earned while you were away are
lines in the same card, before the event lines, and no celebration follows: a level reached leads
on a gold band, the rollup gains "2 achievements · 1 level", and **Open achievements** opens your
track. Unlike the rest of the digest these lines are not read once: the daemon rebuilds them from
the achievements store on every read until a dashboard has shown them, so a lost response or a
restart never loses them, and a dashboard opened after you came back still shows them (see
[Celebrations](achievements.md#celebrations)).

Away state lives in the daemon, not the browser, so it survives closing the tab -
which is the case it exists for. The digest is read once; a refresh won't re-announce
it. If the provider is missing or logged out, the narrative is simply absent and the
rollup carries the summary on its own. Which model writes it is
**Settings → [Models](models.md) → Away digest**.

The count on the session detail comes from `GET /api/away/buffer`, a read-only look at the window
still open - deliberately a separate route from `GET /api/away/digest`, which hands the
buffer over exactly once and reports nothing at all until you are back at the desk.
