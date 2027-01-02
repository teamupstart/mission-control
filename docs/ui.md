# Dialog keyboard actions

**Cmd+Enter** (or **Ctrl+Enter**) performs the topmost dialog's default action, such as
Dispatch now, Send answer, Submit decisions, Save, or a confirmation. It works from any
control in the dialog. Disabled actions stay disabled, including incomplete questions and
actions already in flight. Plain Enter and Shift+Enter keep their normal field behavior.

When a review queue contains several questions, the question holding keyboard focus owns
the shortcut. With focus outside the questions, the first question is next. An incomplete
question never falls through to a different question's enabled action. Covered dialogs
cannot act on the shortcut.

A text box can own the shortcut for its own button while it has focus: in the attention inbox an
open report's or reply's default is **Mark read**, and **Cmd+Enter** typed in its reply box sends the
reply while the box holds words; while the box is empty it names no button, so the shortcut marks
the item read. On the
[Worktree cleanup](worktrees-and-checks.md#operator-attention) inbox card, **Cmd+Enter** presses
**Clean up selected** while no question is typed (**Clean up all flagged** is never bound); typing
a non-empty question illuminates **Respond with question** and binds **Cmd+Enter** to start the
read-only inspection, and the question box always owns the shortcut, so an empty box does nothing.
Under [Focused Inbox](attention-and-alerts.md#focused-inbox), a grouped multi-reply summary
binds **Cmd+Enter** to **Mark N read** until one original reply is selected, which then takes
**Cmd+Enter** and singular voice commands for that individual item. Which inbox buttons are
bound and which are kept unbound on purpose is listed in
[Inbox keyboard defaults](attention-and-alerts.md#inbox-keyboard-defaults).
A box names its button with `data-dialog-default-button` set to the button's id, only while
pressing it is wanted; that button is not itself a `data-dialog-default`. A button that
should not answer the shortcut while a request is in flight (Mark read while a Send is pending, and
the reverse) is disabled for that time, so a second press is swallowed rather than repeated. A
default whose click must not close the inbox when it leaves nothing in it says `data-dialog-default="keep-open"`
(one value of the one attribute, so a default is one decision). [`src/web/lib/dialog-default.ts`](../src/web/lib/dialog-default.ts) holds
the rule for which buttons the shortcut can press, shared by the overlay and the split inbox.

# What's new cards

After an upgrade, **What's new** presents eligible feature announcements as a centered
layered card deck over the fleet, in the same space and modal style as the tour dialogs.
When the tour picker or a guided tour is active (or another modal dialog owns the screen),
the What's new deck stays parked behind it and surfaces automatically once that layer closes.
Each card shows its release version, artwork, and position in the stack when multiple cards
are unread. A released card appears automatically. If a feature has a flag, its card waits
until you enable it. Turning the flag off hides the card without dismissing it.

Choose **Dismiss** (or press **Escape** or **Cmd+Enter** / **Ctrl+Enter**) to retire the top
card in every window and reveal the next card in the deck, keeping keyboard focus on the
newly revealed card. When more than one card remains, **Dismiss all** retires all currently
eligible cards in the stack at once without touching hidden flagged cards. Using a card's
shortcut to Settings dismisses that card and navigates there; while Fleet reconnects,
shortcuts are disabled until a fresh snapshot arrives, while **Dismiss** and **Dismiss all**
remain available. Closing the app leaves unread cards for next time. A new installation skips
all cards already released, even for features you enable later.

The [registry](../src/server/whats-new-registry.ts) sets display order. Use the release
version for `introducedIn` and the feature's registered id for `featureFlag`.
For `illustration`, choose a shared card illustration such as `setup` or `voice`.
[`CardIllustration`](../src/shared/card-illustration.ts) lists the supported values.
Omit `illustration` to use the default work board.
An optional `action` pairs a label with a target such as `settings/voice`. The shortcut appears only
when the Settings category is available.

# The Line (the pipeline strip above the fleet)

When enabled in Settings, a strip sits above every fleet layout: **intake → backlog →
working → review → decide → shipped**. Six stages, wired left to right, each carrying a
glyph, a count and one sentence - the fleet's whole pipeline in one glance, in the order work
actually moves through it. A stage turns **amber when it is waiting on you**, and the wire feeding it lights with it.

It ships **Disabled** by default, and when enabled draws at one of two **densities**:

| Density | Band | What it draws |
|---------|------|---------------|
| **Disabled** (default) | none | No strip. The fleet starts directly under the top bar, except in a **Console** with no session rail to show (an empty fleet, or a filter that matches no session), where the stage dock sits there first. The **Board** keeps its Backlog column, and the **Console** carries the stage drawers in its rail instead (see [With the Line off](#with-the-line-off)). |
| **Condensed** | ~38px | One row of six segments: glyph, name, count. No sentences, no wires. Whatever is amber has its sentence promoted to the right of the row, beside that stage's glyph. |
| **Expanded** | ~86px | Two rows: the same six stages as cards, each with its sentence underneath, wired left to right. |

The strip is `flex: none` inside a shell that does not scroll, so the **~47px** between the
two is handed straight to the conversation pane below - about 11% more of the window on a
900px-tall display. Condensing hides no facts: every count, colour and drawer is unchanged,
and each stage's sentence stays in its tooltip and in its accessible name.

Fold it with the **caret at the right of the strip**, with <kbd>Shift+L</kbd> from the fleet,
or from **Settings → Display → Top bar & Line → The Line** (or **Settings → Display → Top bar → The Line**
when the default-on **Display settings hub** flag is switched off). All three write one per-machine preference
(`app_config.ui.lineDensity`), so it survives a reload and cannot disagree with itself.
The settings section draws a live preview of the strip at the selected density above the
choices, so you can see what each one changes before leaving the page.

**Disabled** is the shipped default and is switched on or off only in Settings. The caret goes with the strip, and <kbd>Shift+L</kbd>
neither switches the Line off nor back on, so a stray keypress on the fleet cannot undo the
choice. It is stored as its own preference (`app_config.ui.lineHidden`) beside the density,
so switching the Line back on returns to the density it was switched off from, and an older
build reading the same state simply draws the strip rather than failing to load your display
preferences. The See work tour still shows the strip, condensed, for its first stop while the tour
runs, without changing the stored preference.

A profile saved before the Line shipped Disabled, whether it had the Line on or had never set it,
is switched to Disabled **once**, the first time it opens on this build. The marker
`app_config.ui.lineHiddenDefaultApplied` records that the reset ran, so a Line you turn back on in
Settings afterwards stays on and is never reset again, and the reset leaves `lineDensity` as it
was, so the Line returns at the density you last had. A new profile starts with the marker
already set. It is a migration record rather than a setting: Settings and the API cannot write it.

| Stage | The count is | The sentence says | Amber when |
|-------|--------------|-------------------|------------|
| ⇊ **Intake** | Enabled [task sources](dispatch-and-backlog.md#task-sources-pulling-work-into-the-backlog) plus enabled [Recurring Missions](recurring-missions.md#recurring-missions) | When the most recent source last swept, and when the next mission is due | A source failed its last sweep, or a mission's health is `attention` |
| ☰ **Backlog** | Tasks with status `backlog` | What [autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) would take next, and how many are blocked | Nothing in the backlog is ready - every item is [parked](dispatch-and-backlog.md#hold-a-backlog-item-back) or waiting on a prerequisite, so capacity will never clear it |
| ▶ **Working** | Sessions that have not exited | The split: needs you / working / idle | Any session needs you - the same [`reportBucket`](sessions.md#session-status-colors) the Roundup counts with |
| ⌁ **Review** | [Workflow runs](workflows.md#watching-a-run) that are not `completed`, `cancelled` or `failed` | The workflow doing most of them, then the split: **`N needs you · N stalled`** | A run is `blocked`, or its session action is parked on one of the three wait reasons only a person can clear |
| ⧉ **Decide** | [Ensemble runs](ensembles.md#multi-agent-ensembles) that have not finished | Which strategy, how many artifacts are ready, or who it is waiting on | The daemon flagged the run (`awaiting_decision`, a failure, or a member sitting on your answer) |
| ⚑ **Shipped** | Pull requests your agents adopted **this week** | The **per-PR cost** from today's [cost telemetry](sessions.md#cost-telemetry) | Never. Shipping is not an obligation |

Two windows on the Shipped stage, and it says which is which: the count is the **week**,
because a Monday morning would otherwise read as zero on a fleet that shipped four things on
Friday, while the per-PR figure is **today's**. With the
[cost dashboard](sessions.md#cost-dashboard-preview) on, it is the cost per merged pull request
over 7 days, and comes first.

**Review shows two attention counts**, such as `1 needs you · 31 stalled`. **Needs you**
counts runs waiting for operator action outside the blocked state. **Stalled** counts all
blocked runs, including [judge repair pauses](workflows.md#per-judge-repair-limits).
For a judge repair pause, choose **Open run** in the Review drawer, then **Skip judge and
continue** in Runs to resume. If a run blocked because its session disappeared, the pending
session action was cancelled. Answering its old prompt leaves the run blocked. The Review
drawer header shows the same counts, and the stage stays amber while either count is nonzero.

**The strip never computes anything.** Every count, sentence and tone is folded on the daemon
and pushed as one `line_summary` SSE event, change-gated exactly like the cost figures - so an
unchanged fleet emits nothing. That is not an implementation detail: two of the six stages read
inputs that never cross the wire at all (task-source sweep recency, the GitHub Inspector's adoption
ledger), and every other stage reuses the daemon's *existing* derivation - `reportBucket`,
`readyBacklog`, `ensembleNeedsAttention`, `deriveScheduleHealth` - rather than inventing a
second opinion that agrees until it doesn't.

Clicking a stage either opens a **drawer** in place or takes you to the surface that already
reads it:

| Stage | Click opens |
|-------|-------------|
| ⇊ Intake | **Drawer** - every task source and recurring mission, with its health line |
| ☰ Backlog | **Drawer** - the queue in the order you arranged, which is the order autopilot takes it in, with the triage moves on each row, escalating to the [Sitrep](attention-and-alerts.md#roundup) |
| ▶ Working | The fleet, with the filter cleared, so the count and the sessions agree again |
| ⌁ Review | **Drawer** - one ladder per live run |
| ⧉ Decide | **Drawer** - the condensed decision dossier, one row per live ensemble, with confirmed cancellation; its header also counts unacknowledged failed runs until they are dismissed from the full ensemble page |
| ⚑ Shipped | **Drawer** - the week's adopted pull requests, newest first, escalating to the [Ship log](library-and-line.md#the-ship-log) |

Hovering a stage gives you what it is for, plus its sentence in full - at either density, and
when expanded the visible line is clipped to one row so the strip's height never moves. The
strip holds a fixed height **per density**: what changes the band is pressing the caret, never
a workflow name getting longer or a stage going quiet. The flowing dots on the wires respect
`prefers-reduced-motion`: with it set, the wires stay and the dots go - condensed draws no
wires at all, so the setting does not arise there.

### With the Line off

Disabling the Line removes the strip, and the strip is the door to the stage drawers. The
**Board** still draws a Backlog column. The **Console** has no column for the queue, so while
the Line is Disabled its session rail carries the drawer stages instead: a row of five buttons
under the rail's **All sessions** head - ⇊ **Intake**, ☰ **Backlog**, ⌁ **Review**, ⧉ **Decide**
and ⚑ **Shipped**, each with its count. Working is left out, because the rail is the Working
stage.

- **They are the strip's buttons, not a copy of them.** Each reads the same `line_summary`
  fold, keeps the stage's colour (amber when it is waiting on you), carries the same tooltip
  and accessible name, and opens the same drawer, where a strip-less fleet puts it: under the
  top bar (and under the dock, when the dock sits there), above the console. A second press closes it, a different stage swaps it, <kbd>esc</kbd> closes it
  while the keyboard is in the drawer or on the dock, and every close hands the keyboard back
  to the button that opened it. <kbd>Tab</kbd> and <kbd>⇧</kbd><kbd>Tab</kbd> move along the
  row like any other buttons, rather than stepping into the reader or cycling the selected
  session's permission mode as they do on a rail row.
- **They follow the rail.** The row sits under the head, outside the scrolling rows, so it is
  never scrolled away. [Folded](#folding-the-session-rail), the rail stacks the five buttons
  at the foot of its 40px strip, glyph over count. A rail dragged near its narrowest width
  drops the stage names and keeps every glyph and count. Below 760px, where the Console hides
  its rail, the rail stays as a band holding only the stage buttons, above the session.
- **A Console with no rail still has them.** When the fleet is empty, or the filter matches no
  session, there is no rail to carry the row, so it sits where the strip would have been.
- **Only while the strip is not drawn.** Switch the Line back on and the dock goes; the strip
  is the door again. The See work tour borrows the strip while the Line is off, and the dock
  stands down for that stretch, so there is never a second button for one drawer.

### The stage drawers

A drawer opens **between the strip and the board**, pushing the board down; closing it hands
the space straight back. With the Line Disabled there is no strip, so a drawer opened from the
Console's [stage dock](#with-the-line-off) opens directly under the top bar, above the
console (below the dock, when the dock sits there). It is not an overlay and it is not inside
a layout. The supported session layouts keep their geometry in every drawer state, which the
geometry tests measure.

- **Toggle.** A second click on the same stage closes it. So does <kbd>esc</kbd>, and so does
  the **✕** in its header. Clicking a *different* stage swaps the content in place rather than
  closing and reopening. Only one drawer is ever showing.
- **The cap is hard.** The body is capped at three rows, or 38vh on a short window, whichever
  is smaller, and scrolls inside itself past that. Every row is still in the panel - the cap is
  on the drawer, not on the list - so nothing is silently dropped from a triage surface. A
  drawer can never bury the board.
- **Keyboard.** Focus moves into the drawer as it opens and returns to the stage button when it
  closes. <kbd>esc</kbd> closes it only while the keyboard is inside it or on the strip, so a
  drawer left open while you work in the console reader does not eat the <kbd>esc</kbd> that
  hands the keyboard back to the rail - and any modal above it takes the key first.
- **Leaving the fleet closes it.** Every route out - "Open run", "All ensembles →", the topbar -
  drops the drawer, so returning to the fleet does not resurrect a panel you had finished with.

Each drawer is a **triage projection**, and **none of them reads run detail** - a drawer that
fetched one detail per row would fire N bounded HTTP reads on a single strip click. Review,
Decide and Backlog are drawn entirely from state the fleet already holds - the SSE summaries,
the task list, and the backlog plan Foreman polls every four seconds - and fetch nothing at
all. **Intake and Shipped each make exactly one read**, on the click that opens them and never
otherwise, because their inputs never cross the wire: task-source health and the GitHub Inspector's
adoption ledger are the two stages the daemon folds from data the browser has no copy of. Both
therefore hold **three** states rather than two - loading, failed, and the answer - since
`fetchJson` resolves null on every failure, and a drawer that read that as "nothing here" would
report an unreachable daemon as a healthy empty intake or a quiet week.

Review, Decide and Backlog can also *act*. Review acts only where the summary by itself proves the run
has stopped and the route needs no argument beyond the run id - which is what keeps `Reattach`
(needs a session), resolving a delivery (needs a delivery and a choice) and disabling a
reviewer (needs a stage member) on the full page, one click deeper. Decide can cancel a run
after confirmation because the summary carries everything the generic ensemble cancel action
needs; decisions, retries and member actions remain on the full dossier. Backlog carries the three
moves triage is actually made of, each on a route that already existed: dispatch, the
enable/disable switch, and the priority picker. **A refused request is reported on the drawer
and the row stays** - on both of them, for the same reason: a triage surface that dropped a row
on a failed call would be lying about the queue it is describing.

| Drawer | Each row says | Escalates to |
|--------|---------------|--------------|
| **Review** | The session, the workflow and version, the repair round, a compact pipeline of chips (evidence → reviewers → session action → GitHub Inspector), and what the run is doing - **including why it stopped**, as `Blocked · session gone`. A run stopped on *you* is marked amber; a run that has stopped and will not move on its own is marked red. Three or more runs stopped for the *same* reason are one bar instead of three rows. A run an ensemble handed off wears its **⧉ from an ensemble** provenance, which opens that ensemble | The one remedy that run's state actually takes - `Dismiss`, `Retry`, `Resubmit`, `Restart…`, or `Dismiss all` for a bar - then `Open run` → `#/runs/:id`, `All runs →` → `#/runs`, and `Bind a workflow…` opens the binding dialog |
| **Decide** | What was at stake, elapsed, the candidate progress dots, and what the run wants next. The ones awaiting an answer sort first. A terminal failure remains in the header attention count until **Dismiss failure** acknowledges it without deleting its history | `Decide` (awaiting an answer) or `Open full dossier` → `#/ensembles/:id`, `All ensembles →` → `#/ensembles` |
| **Backlog** | One queued task: its title (which reopens the [Dispatch](dispatch-and-backlog.md#dispatch-an-agent) form over it), its kind, agent and age, and the marks for its state: **next up**, what it is waiting on, **parked**, and the amber [missing repository-trust notice](dispatch-and-backlog.md#resolve-missing-repository-trust-for-autopilot) when live autopilot lacks a required grant. The ready band is in [the order you set](dispatch-and-backlog.md#the-backlog-order-is-the-one-you-set), so the top row is what autopilot takes next; blocked and parked follow. **next up** is a button: it opens the [planner](#the-autopilot-planner), which says what Foreman knows about that row | `Launch now` dispatches it into a fresh worktree, the switch parks or resumes it, the picker sets its priority, a dead prerequisite resolves from the row it is blocking, and **Manage trust** opens the existing Trust matrix. The footer carries the [autopilot switch and its readout](#the-autopilot-planner), and `Sitrep →` opens the [Roundup](attention-and-alerts.md#roundup) |
| **Intake** | Each source's last sweep and what it filed, or the error it failed with; each mission's cadence, next firing, and health | `Settings` → task sources, `Open` → [Recurring Missions](recurring-missions.md#recurring-missions) |
| **Shipped** | One adopted pull request: its merge state as a **mark and a word** (merged / open / gone), its title - falling back to the branch, then to its own number - over `owner/repo#N`, the session that opened it, and when. Newest adoption first, over the same rolling seven days the count above it is folded from. Chips in the header split the week **All / Merged / Open / Gone** with their counts, and are toggles | The pull request itself on GitHub, and `Ship log →` → [`#/shipped`](library-and-line.md#the-ship-log) |

#### The Backlog queue

**The Backlog drawer answers the stage's own promise, which the Sitrep never did.** The stage
sentence says *what autopilot would take next, and how many are blocked* - a claim about one
list in one order - and the click used to open the [Roundup](attention-and-alerts.md#roundup), a whole-fleet report
that carries a backlog section on the way past. The drawer is that list instead: the **ready**
band is `readyBacklog` verbatim, the same derivation `backlog-machine.ts` schedules from and
the same one the strip's sentence is folded from, so the row wearing **next up** is the task
the autopilot actually takes next and not a second opinion about it. **Blocked** and **parked**
follow, each row saying why in the [same words the board card uses](dispatch-and-backlog.md#hold-a-backlog-item-back).

**The bands carry no captions over them**, and that is the cap's doing rather than an
oversight. The body is capped at *exactly* three rows so that it ends on a row boundary and no
half-row peeks over the edge; two captions inside that budget leave 2.2 rows showing, and the
sliver reads as a broken panel rather than a capped one. So the bands are said three other
ways, none of which costs the body a pixel: the header counts them, every row wears its own
state as a mark, and each band is a **named list** for a reader who cannot see the marks.

The header counts `4 ready · 1 blocked · 1 parked`, dropping whatever is zero, and goes amber
with **nothing ready** on exactly the strip's own condition: items are queued and none of them
can start, so capacity will never clear it. **Only ready rows carry the priority picker** - a
row that cannot run is a row whose triage mark has nothing to inform yet - while a
parked row keeps its switch and a row blocked by a cancelled or failed prerequisite keeps the
[resolve button](dispatch-and-backlog.md#resolve-a-stopped-dependency), which targets the dead task and so releases
every dependent rather than just that row. A task that is both parked *and*
blocked is filed under **parked**, because that is the half you can clear from here, and its
row prints both marks so resuming it does not silently fail to reach the ready band.

An eligible row whose repositories are not all allowlisted uses a third, single-line identity
slot for its amber notice, including on a row that also says `after X`. The line names the
missing grants, keeps **Manage trust** inline, and ellipsizes without changing the fixed row
height or three-row drawer cap. Parked rows keep their own explanation; persisted launch
errors win the slot instead of gaining a second notice.

#### The autopilot planner

The drawer says *what* autopilot would take next by putting the queue in
[your](dispatch-and-backlog.md#the-backlog-order-is-the-one-you-set) order and marking its
head. The head is the head **because that is where you put it** - so the panel behind the
mark is not a justification of the position, it is what Foreman knows about the task
sitting in it. The panel is anchored under the mark and carries four things:

- The task itself - priority, title, kind and agent, and an excerpt of its intent.
- **Foreman's own recorded reason**, quoted and attributed. Every plan entry has carried a
  `reason` since the [autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) shipped;
  this is the first surface that shows it. It explains the task's *dependencies*, not its
  position - the plan supplies edges and the position is yours. When the plan named the
  task but recorded no reason, the panel says that; when the plan does not name it at all,
  the panel says so rather than implying a decision nobody made.
- **The computed facts**, checkable against the rows behind the panel: its priority and how
  many ready items carry a higher one, its age and whether it is the oldest, that nothing
  upstream blocks it, and how many tasks finishing it would unblock. These deliberately do
  not flatter the queue: priority does not decide position, so a `low` task legitimately
  leads a `blocker`, and the panel reports that rather than claiming the top row is the
  most important one.
- **`Launch now`**, the same dispatch the row carries. The panel closes on the click; the
  drawer stays, and the row leaves the ready band when the daemon says so.

There is no *skip once*: the autopilot's cooldowns are in-memory worker state rather than an
operator concept, and the deferral that *is* one is the [park switch](dispatch-and-backlog.md#hold-a-backlog-item-back)
on the row behind the panel. <kbd>Esc</kbd> closes the planner first and the drawer second -
one press per layer - and a click anywhere outside it, or a scroll, puts it away.

**The footer says whether anything is going to act on that order at all.** It carries the
backlog autopilot's switch and a live readout: `Autopilot on · 2/3 agents · takes the top row
on its own`, or `full, waiting for one to free up`, or `nothing ready to take`, or - armed
behind a Foreman that is off or not in Live mode - `nothing launches until Foreman is live`, or -
Live with no repository granted in Trust, which is a fresh install's state -
`nothing launches until a repository is trusted for Foreman`.
It is **the same switch** as **Auto-schedule the backlog** in the
[Foreman popover](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet): one config field, one
route, either surface. The readout deliberately does not repeat the header's
ready/blocked/parked counts, which are the same three numbers stated forty pixels above it.

#### The Review drawer's rows

**A Review row is named by whoever it is, not by whatever is left.** A workflow run outlives
the session it reviewed - when a session is removed the run is blocked and its live name goes
with it - so the row falls back in three steps: the live session's name, then the title the
binding captured when it was bound, then the conversation key. Only the third is an id, and it
is drawn as one rather than as a title.

**Runs that stopped for the same reason fold into one bar.** Thirty-one rows that all read
`Blocked · session gone` are not thirty-one facts, and scrolling them is the reader's whole
budget for the surface. At **three or more** sharing a `phase`, Review draws a single bar
saying the reason once, counting them once, naming the first three and counting the rest
(`Run 1 · Run 2 · Run 3 · +27`), with one **Dismiss all**. **Two is still two rows** - a pair
is not a pile, and folding it would save one line while costing you both rows' chips, round
counters and remedies. Only `blocked` runs fold: a live run and a run parked on *your* answer
are the rows you came for, and neither is ever put behind a caret. The bar's **caret expands
it in place**, so every member is still reachable - the drawer's cap is on the panel, never on
the list.

**Everything Review can do is destructive-safe.** `Dismiss`, `Restart…` and `Dismiss all`
confirm first, in the same dialog and the same words the run page uses; `Restart…` still
demands the exact phrase the daemon does, and `Dismiss all` **echoes the count** it is about
to end. A refused request is reported on the drawer itself and the row stays - a triage
surface that dropped a row on a failed call would be lying about the fleet. `Dismiss all`
fires one cancel per run through that same per-run route rather than a batch one, so a partial
failure is reported as one - `2 of 30 runs could not be dismissed` - the cancelled runs leave,
the refused ones stay, and the bar recounts from what is actually still there.

Only `Dismiss` batches. `Restart…` demands a typed phrase each time and batching it would
launder thirty deliberate acts into one; `Retry` fires provider calls, and a batch button is a
way to fire thirty of them by accident. A bar over runs with no argument-free remedy at all -
five runs holding GitHub Inspector findings, say - still earns its place by saying the reason once,
and carries no control.

Two chips the Review drawer deliberately cannot draw: **how many** reviewers a run has, and a
stage the run has not reached. A run summary carries no graph, so "reviewers 2 of 4" would be
a denominator invented in the browser - the row says who is reviewing right now and points at
the run for the rest. Chips for a session action or a GitHub Inspector gate appear only when the run
actually has one, which makes their absence informative rather than grey furniture. A run
whose session disappeared shows **Reviewers stopped** in grey rather than an amber
**Reviewers**: those attempts were cancelled where they stood, so they are not waiting.

## Report product feedback

The ☺ glyph in the topbar's tool cluster - beside Settings and Alerts - and **Report product
feedback…** in the palette's **Do** group open the same dialog. There is one of it, and one
draft behind it, so it does not matter which door you use. Reports go to
`teamupstart/mission-control` by default, the same destination used by the MCP reporting tools.

The form is five report types (**Bug**, **Feature request**, **Documentation**, **Usability**,
**Other**), a one-line title, and a details box whose prompt changes with the type while
keeping whatever you have already written - deciding halfway through that this is a usability
problem rather than a bug should not cost you the paragraph that made that clear.

**Everything you write here becomes a public GitHub issue.** The warning saying so is the
first thing in the dialog and never scrolls away. Do not paste credentials, customer data,
file paths, or anything out of a private repository.

Before the button lights up, the dialog shows you the target repository, title, three labels,
environment line, rendered issue body, and the screenshot chips selected for the report. Routing
and public text are not composed in your browser - they are fetched from Mission Control, which is
also the only thing that chooses them. The browser sends reporter content and opaque daemon-issued
screenshot locators, never repository metadata or filesystem paths. See
[Public product issue reporting](security.md#public-product-issue-reporting) for what the
environment line and image locators may contain and what they never contain.

**Publishing takes one press.** Once the daemon-derived preview is ready, **Report publicly**
or Cmd+Enter / Ctrl+Enter has its trusted input event captured by the isolated desktop preload, authorizes that exact
preview through the desktop shell, and files it without a warning dialog or
a second button press. The button stays busy through the internal authorization, confirmation,
and submission requests, so another press cannot race the first one. If the derived content
changes before publication, Mission Control refuses it and refreshes the preview rather than
publishing content that was not shown. A report opened from a standalone browser cannot publish,
because it has no private desktop authorization channel.
If the desktop bridge cannot authorize a click, the form says that nothing was published and
asks you to quit and reopen the desktop app. The draft stays in the form until then.
A browser tab without the desktop bridge instead directs you to open the report in the desktop
app; it never suggests restarting an app the tab is not connected to.
GitHub CLI setup failures show the CLI's bounded diagnostic alongside the recovery instruction,
including authentication errors and `gh auth login` guidance. Those local diagnostics are never
included in the public report.

**Screenshots can be chosen, pasted, or dropped.** A report accepts up to five PNG, JPEG, GIF, or
WebP images, no more than 10 MB each or 25 MB together. GitHub CLI 2.99.0 or newer uploads them with
one repeated `--attach` argument per image. On an older CLI the screenshot input is disabled with
an upgrade explanation, while text-only reports continue to work. If some images upload and one
later upload fails, the issue still exists; the result links to it and warns that screenshots are
missing instead of offering a retry that would create a duplicate.

Your draft **survives closing the dialog**. Close it to go and re-read the thing you are
reporting and the words are still there when you come back. Two things clear it: **Clear**,
which you press on purpose, and a successful submission, after which the next opening starts
empty because that report is already filed.

Four things can come back, and they are deliberately different:

| Outcome | What you see | What to do |
| --- | --- | --- |
| **Reported** | The target repository and a **View GitHub issue** link | Nothing. The draft is retired; reopening starts fresh |
| **Refused** | What GitHub CLI objected to, with the draft untouched | Fix it and report again - nothing was published |
| **Cannot report** | The specific missing piece - `gh auth login`, an unreachable repository, a label the target does not have | An operator fixes the configuration; the button stays disabled until preflight passes |
| **Unknown** | "Check the target repository before reporting this again", and a disabled button | Go and look. The issue may or may not exist, and a second press is how a duplicate gets filed under your name |

In [demo mode](demo-mode.md) the form opens and refuses: nothing is ever published from a
demonstration.

## The palette (⌘K)

<kbd>⌘</kbd><kbd>K</kbd> is the connective tissue across the primary pages: **one input** over
everything the [Library](library-and-line.md#the-library) holds, everything the [Line](#the-line-the-pipeline-strip-above-the-fleet) is running, and
every [setting](skills-and-settings.md#settings). Type a few letters and land on the shelf card, the live run, or
the control - from wherever you are.

It opens **over whatever page you are on** and never navigates to open. <kbd>Esc</kbd>, a
click on the dimmed backdrop, or <kbd>⌘</kbd><kbd>K</kbd> again closes it and leaves the page
exactly as it found it. The chord is rebindable like every other shortcut
(**Settings → Keyboard**); the search box at the top of the Settings rail opens the same
palette, and shows the current chord as its hint.

With the `inbox-title-bar` flag on (the default), **Settings → Inbox** lists one checkbox per kind of inbox
row, each findable here by name and flippable from its row. See
[Settings: Inbox](skills-and-settings.md#settings) and
[Inbox categories](attention-and-alerts.md#inbox-categories).

Results are grouped by what pressing <kbd>Enter</kbd> will *do*, and every row wears a **kind
chip** and a second line saying what the thing is, or what it is doing right now:

| Group | Kinds | The second line says |
| --- | --- | --- |
| **Jump to** | `page`, `workflow`, `run`, `ensemble`, `persona`, `action`, `mission`, `resident` | The authored fact for an asset (version and reviewer count, provider and model, cadence); the **live state** for a run or an ensemble - the same sentence its own page reads, and for a run the session it is reviewing, so four runs of one workflow are four different rows; a live resident's label and state, found by its name or label, opening its full detail in either [resident placement](residents.md#finding-a-resident) |
| **Do** | `strategy`, `command` | Launch an ensemble on a strategy, dispatch an agent, bind a workflow to a session, open a blank draft on a Library shelf, [report product feedback](#report-product-feedback), browse tours, or start a guided tour |
| **Settings** | `setting` | The category and what the control does, plus its current value where the palette can flip it |

Rows that need an answer - an ensemble awaiting your decision, a mission that is unhealthy, a
workflow whose draft will not validate - are **amber and sort to the top of their group**, so
searching doubles as a status check. Nothing here is recomputed in the browser: an ensemble's
attention flag, a mission's health and a run's status sentence are all read from the surfaces
that already own them, so the palette can never describe a run differently from the run page it
takes you to.

| Key | Does |
| --- | --- |
| <kbd>↑</kbd> <kbd>↓</kbd> | Move the selection. <kbd>Home</kbd> and <kbd>End</kbd> jump to the ends |
| <kbd>Enter</kbd> | Open the selected row - or flip it, for a settings toggle the palette can flip in place |
| <kbd>Tab</kbd> | Filter by kind. It cycles through the kinds in the current results and back out to everything, so the same key clears it. The active filter is named beside the caret |
| <kbd>Esc</kbd> | Close, without going anywhere |

Matching is **plain substring** over each row's title, its state line, its kind and its
keywords - so the same query always returns the same rows in the same order, no fuzzy
guessing. Before you type anything it previews what needs you, then everything you can start.

Two things it deliberately does not do. It **never fetches**: every row is built from the live
SSE collections the dashboard already holds, so typing a letter is not a network event and the
palette can never be more stale than the page beside it. Production rows **only open doors that
already exist**: every production "Do" row lands on the same modal a button somewhere else
opens, and every "Jump to" row on a route the app publishes. The temporary tour row below is
the explicit comparison-spike exception.

Besides [plugin pages](#plugin-pages), the `page` kind has one member, and that is a statement about the app rather than an
unfinished list: the [Ship log](library-and-line.md#the-ship-log) is the only full page with no door in the
permanent chrome. The one door it does have is two clicks inside the fleet - the Line's ⚑
Shipped stage opens its [drawer](#the-stage-drawers), whose header escalates here - so
<kbd>⌘</kbd><kbd>K</kbd> and its hash are how it is reached from anywhere else in the app. While
the Line is Disabled, the Console's [stage dock](#with-the-line-off) keeps the ⚑ Shipped drawer
one click away; on the Board, the palette is the only way.
Fleet, the Library, Runs and Scouts are one press of the segmented control away, and a
palette row beside a visible door would only be a second door. Scouts has one anyway,
because the words an operator reaches for - investigation, findings, evidence, research -
are none of them the page's name; that row is a static destination, and the archive
catalog itself is searched inside the page rather than indexed into the palette.

Archived assets are not indexed, because the shelf a hit would land on does not list them.
Task sources appear under Settings rather than as their own kind, which is where the Library's
Sources card points too. Sessions and backlog tasks are not searchable kinds yet - a run row
borrows its session's name, but that is a label, not an index - and they are the next kinds
the provider registry behind the palette is built to take.

### Guided tours

Open **Settings > Setup > Guided tours** to browse or start a tour. Setup opens on **Machine
checks**. Select **Guided tours** or find it in the command palette to see an illustrated card for
each available tour, its description and length. With
[Guided tours in Setup](feature-flags.md#guided-tours-in-setup) switched off, the same links are
under **Help & tours** at the foot of the Settings sidebar instead. **Start** launches that tour directly. **Browse tours** opens the
picker with learning goals and the startup preference. Switching tabs keeps the selected
machine checks in place.

Mission Control runs at most one tour at a time, from one engine. A tour is a **definition**
registered under a `TourId`: its stops, what each stop needs on screen, what it says while
that is still arriving, and where it goes when the fleet moves underneath it. Everything a
tour is discovered through is derived from that registration - Settings draws one shortcut per
available tour, the palette's **Do** group draws one command
row per registered tour, and both hand the engine a tour id. There is no per-tour Settings
row, palette provider, overlay, controller, or target registry.

Four engine properties are worth stating because tours are written against them:

- **The engine's cursor is a stable stop id plus a beat, not an index.** Driver's own active
  index updates only after a transition commits, and React state can arrive inside that
  window, so the engine keeps its own cursor authoritative and a refresh cannot land the
  operator on a different stop than the one they asked for. Driver is still *told* an index -
  it has no other vocabulary - but that index is derived from the cursor at the moment of the
  call rather than stored, so a definition that gains, loses, or reorders a beat cannot
  renumber a cursor out from under a running tour.
- **A stop may spotlight up to two elements in turn.** Back and Next walk those beats before
  they walk stops, while the progress rail counts stops - so a two-look stop reads as one step.
- **A stop may deliberately have no target at all**, which renders a centered card that still
  offers Back, Next, and Exit tour.
- **A target that mounts late still gets its spotlight.** Driver waits two seconds for a
  stop's element and then shows the stop's fallback copy ("The run is opening"). When a target
  registers after that, the engine re-shows the open stop if it can now frame it, so a surface
  that is slow to load on a busy machine is not left behind its waiting copy.

Semantic targets are namespaced by the tour that owns them (`see-work:line`), so two tours can
want the same target name without either one spotlighting the other's. Each target declares
whether it is page-scoped or task-scoped beside its name; a task-scoped target registers only
the owner belonging to the task the active run created.

Starting a tour is a **preflight**: the entry route transition runs before any tour state is
committed, so a dirty draft raises the existing leave dialog with no tour active and the
ordinary route flow owns the answer. Only a transition the app accepted commits a run.

Each tour's own task family is addressed by tour id -
`POST /api/tours/:tourId/dispatch`, `/preview`, and `/tasks/:id/complete`. The body still
chooses only a repository; the daemon's tour registry fixes the prompt, agent, model, kind,
Workflow posture, and MCP tool list. An unknown tour, or an operation a tour did not declare,
is refused before any task is created rather than falling through to general dispatch, and
cleanup refuses a task whose title, labels, and intent prefix are not the recipe's own.

A **page tour** (`PAGE_TOURS` in `src/web/tour/contracts.ts`) is registered and listed like any
tour, but it has no stops for the engine to walk. Start opens its page, and the page owns the run
from there: [voice practice](voice.md#voice-practice) at `#/voice/practice` is the one page tour,
and its picker row counts steps rather than stops.

Every new dashboard window or reload offers **Explore Mission Control**, a list-and-preview
picker containing every registered tour. It waits for the daemon's saved preference and for
other dialogs to close. **Set up this machine** is recommended and initially previewed;
selecting a row only changes the preview. **Start this tour** explicitly starts that tour at
stop one. Opening, browsing, and dismissing the picker create no tasks and preserve the route.

**Show tours when Mission Control opens** defaults on for both new and upgraded profiles.
Uncheck it to save an opt-out for this Mission Control state home, across windows and daemon
restarts. Saving disables only the checkbox; a failed save restores the previous setting and
reports the error inline, or in a dashboard banner after dismissal once other dialogs and tours
close. The banner's **Browse tours** action lets you retry. Already-open windows do not live-sync
this preference. The legacy one-time orientation flag does not opt anyone out of this picker.

**A new tour is announced once.** A tour listed in `ANNOUNCED_TOURS` (`src/shared/protocol.ts`)
that a profile has not yet been shown opens the picker one more time, even with **Show tours
when Mission Control opens** unchecked, with that tour preselected, focused, and tagged **New**
and the header opening with **New tour:** and its name. The checkbox still shows the saved opt-out. That
opening, automatic or through **Browse tours**, records the announcement in `announcedTours`, so
the next window honors the preference again; a refused write simply announces it again next
time. A fresh profile is born with every announced tour already seen, so it gets the ordinary
picker with **Set up this machine** previewed. A profile saved by a build before
`announcedTours` existed is owed every announced tour, which is how **Meet your residents**
reaches operators who dismissed the picker and opted out before it shipped. Dismissing **Meet
your residents** midway - Exit before its last stop, however it was started - makes it owed
again, so the next window's picker features it once more; reaching **Pin it open** is seeing it
through, and Finish or Exit there leaves the record alone. That debt lives only in this browser,
under `mission.tourAnnouncementsOwed` in `localStorage`, written at the moment of the midway Exit.
The daemon is never asked to take the tour back off `announcedTours`: that list is written whole,
so a re-arm landing late could undo an announcement another window had already shown. The debt
is settled once any window's picker opening saves its record write, or the tour is seen through;
a record write settles only the reminders that existed when it began, so a midway Exit made while
it was still in flight stays owed. Every picker opening reads the debt afresh, including the automatic
one at startup when it had to wait behind another dialog, so a tour another window has already
announced and settled is not featured, recorded, or opened past an opt-out a second time. An
automatic opening on account of an announcement also re-reads `announcedTours` from the daemon
just before it opens, because preferences do not live-sync between windows and another window
may have announced the tour meanwhile.
It can only make a tour owed again, never mark one as seen, and a different browser does not
see it.

**Practice voice** appears in the picker, palette and Settings only when Voice is on
(`availableTourEntries` in `src/web/tour/entries.ts`). While Voice is off, the announcement
stays due until the first picker opening with Voice on. When a pending announcement depends on
a feature flag, the startup picker waits for the first event stream snapshot. This lets it
honor saved choices before it features a tour or records any announcements as seen.

**Dismiss**, the close button, Escape, or the backdrop closes the picker for the current
document. Refocusing, navigating, or reconnecting does not reopen it. **Browse tours** in
Settings or the command palette reopens it regardless of the saved preference.
The existing direct tour shortcuts remain. A dirty draft keeps the picker beneath the ordinary
leave dialog: Cancel keeps the draft; Discard and leave changes route, then **Start this tour**
must be pressed again.

The five spotlight tours do not store progress. [Practice voice](voice.md) runs on its own page and resumes.
Exiting a spotlight tour restores the
page, asset, and control it started from, unless its entry declares an exit route because
handing that page over is the point; see **Follow the review**, **Set up this machine** and
**Meet your residents** below. Finishing or exiting a
tour does not reopen the picker. Each spotlight tour can always be started manually at stop one.

The tour names, stage titles, stage descriptions, and stage definition lists have one authored
location per tour: [`tours/see-work.md`](../tours/see-work.md),
[`tours/library.md`](../tours/library.md), [`tours/workflows.md`](../tours/workflows.md),
[`tours/setup.md`](../tours/setup.md), and [`tours/residents.md`](../tours/residents.md). Their
H1 is
the tour name, each H2 is a stage title,
and the prose below it is the stage description. Edit those Markdown files and run
`npm run tours`; `src/web/tour/content.generated.ts` is generated build input and is never
edited by hand. Navigation, readiness, fallbacks, and button behavior remain in the matching
TypeScript definition because they are executable tour behavior rather than editable copy.

#### See the work

**See the work** starts from Settings or **Start See the
work tour** in the palette's **Do** group. It teaches
the operating half of the product and runs an isolated evaluation of `driver.js@1.8.0`. It has
no resume state, new top-bar control, or chapter beyond this one guided sequence:

1. **Fleet and the Line** spotlights the pipeline strip, drawing it condensed for the tour
   when the Line is Disabled.
2. **Board View** switches through the existing layout owner and spotlights the real Board.
3. **Session detail** opens an existing session's Board drill-in and describes Conversation,
   Work queue, Workflows, Diff, and Files as one desk. When the tour starts on an empty fleet,
   it launches one fixed temporary Chat conversation in the first available repository while
   the first two stops are shown, then opens that real session here. The prompt asks only for
   a short orientation to the five desk surfaces and explicitly forbids tools, commands, and
   file changes. If the Chat launch, session, or target is unavailable, the same labelled
   dialog is centered and keeps Back, Next, and Exit tour available.
4. **Open Dispatch** spotlights the existing Dispatch control, then opens the real modal.
5. **Choose the kind** spotlights the modal's existing Kind selector and explains Chat as an
   open-ended conversation, Scout as an investigation without a diff, Plan as a reviewed plan
   that can schedule its work, and Ship as delivery of a reviewable change.
6. **Brief ready** fills and spotlights the real task input while the modal keeps Repo and Crew
   visible. The temporary tour draft is isolated from the operator's saved Dispatch draft.
7. **Choose what follows** spotlights the real **After work** selector with **None** selected
   and explains that Workflows run reusable review and follow-up steps after an agent finishes.
8. **Dispatch the task** spotlights the real **Dispatch now** button without dimming the rest
   of the form. The operator clicks that button to schedule one fixed read-only Ship task on
   Codex pinned to its shipped balanced default, `gpt-6.2-sol`. This is a real model call and can spend model tokens. On an
   empty fleet, the temporary Chat conversation is a separate real model call using Codex's
   configured default model. Each temporary daemon route accepts only a repository; it owns
   the prompt, kind, and no-Workflow posture. Only the Ship route grants the required
   `request_input` MCP tool.
9. **Working** spotlights that task's real Board tile while its session runs.
10. **Needs You** follows the same tile when the agent's review request reaches the existing
   Mission Control review channel.
11. **Choose and submit** opens the real review modal and pauses until the operator selects an
   option and submits. The response tells the demo session to do no more work.
12. **Idle** follows the tile after the answered session settles.
13. **Complete or run a retro** spotlights the existing detail action row and explains that a
   retro keeps the task open while the session proposes memories for review.
14. **Complete the tour** opens the real Complete dialog with `Tour demo` prefilled as its
   generic Outcome note. The dialog shows **Run a retro first** and **Complete & close**, but
   keeps both inert during the tour. **Complete tour** records the fixed outcome and closes the
   session without running a retro.

The tour skin echoes the Line rather than introducing a new product surface. An amber frame
traces the active area, while the coachmark uses the existing panel tokens, a quiet amber wash,
and a fourteen-segment pipeline rail in its header. Past segments stay muted amber, the current
segment glows, and the footer keeps Exit separate from the Back and primary actions.

The run snapshots the complete route, layout, selection, Board drill-in,
filter, and open Line drawer before it moves anything. The route is the authority - it already
carries the Library shelf and the asset a surface has open - so restoration replays one value
rather than a per-tour list of fields. Exit tour, backdrop dismissal,
<kbd>Esc</kbd>, completion, and controller errors all restore that snapshot. Every terminal
path records fixed outcomes and stops both temporary sessions when they exist: `Tour
conversation` for the empty-fleet Chat preview and `Tour demo` for the Ship walkthrough. Exit
during provisioning first cancels each launch race and then marks its task done. If cleanup is
refused, the snapshot still returns immediately and a centered error dialog retains focus with
**Retry cleanup** until every temporary session closes. Neither task
edits files, runs workflow Commands, sends application messages beyond the Chat preview's
fixed opening prompt, answers a review, enables Foreman, changes Trust, saves assets, creates
a pull request, or runs a retro.

#### Author what runs

**Author what runs** in Settings, or **Start Author what runs tour**
in the palette, teaches the AUTHORING half: the Library's four editable assets, and the
workflow that composes them into a definition of done. It is fifteen stops and nineteen
spotlights - five stops spend two beats on one lesson - plus a centered closing card.

It walks the shelves BOTTOM-UP, which is dependency order rather than reading order: Personas,
then Actions, then Commands, then Workflows, because a workflow is built out of the first
three and the builder's node palette is exactly those three assets. The Library's own shelf
order is left alone; a page reordered to match a tour would be the tour dictating the product.

1. **The Library** opens `#/library` and names the six shelves with a short description of each.
2. **The Persona library** opens a shipped built-in Persona and spotlights the rail's System,
   Built-in and Yours groups.
3. **What a Persona is** spends two beats on one lesson: the property chips, then the guidance
   Markdown that IS the asset.
4. **Editing one** spotlights the promoted verb, which on a built-in reads **Duplicate to
   edit** - the ownership rule stated by the control rather than by a sentence.
5. **The Action library** opens a shipped built-in Session action on the same rail and
   workspace grammar.
6. **Optional: Associated a skill to an action** spotlights the labelled **Session action contract**
   region - the `requires skill` and `completes when` chips and the sentence they form - and
   then the instruction editor.
7. **A Command slot** opens `#/library/commands/test` and spotlights the default rule.
8. **Overrides, and saving one** spotlights the add-override row, then **Save Command**, whose
   point is that saving executes nothing.
9. **The builder** opens the built-in **No-Mistakes Review** and spotlights the workflow rail
   and node palette.
10. **Draft and published** spotlights the Pipeline/Graph toggle, then the **disabled**
    Publish button - the draft-versus-published lesson without a draft existing.
11. **No-Mistakes Review** walks the seven stages on the authored pipeline strip, including optional CodeRabbit and the Local Inspector.
12. **Binding it** spotlights **Bind to a session…** and names the postures version 10 ships.
13. **A run, moving** opens `#/runs/:id` on one run that has already ended and spotlights its
    pipeline strip, then its review worklist.
14. **Where a run is watched** returns to the fleet, opens that run's session and its
    **Workflows** tab, and spotlights the vertical stage ladder.
15. **That is the authoring half** is a centered card that offers the other tour without
    starting it.

**The run it opens is one that already happened.** The tour selects the newest **terminal**
run of the built-in No-Mistakes Review whose session is still in the live collection, from the
summaries the dashboard already holds over SSE - no second request, nothing created, and no
model call. Terminal means any of the three ends a run can reach - `completed`, `cancelled` or
`failed` - and not `completed` alone. The stops are about the shape of a run that has stopped
moving, which all three share; a cancelled run draws the same pipeline strip, worklist and stage
ladder that a completed one does, and the selector rejects only a run that is still open. The
workflow match is exact, so an operator's own duplicate of No-Mistakes does not qualify: a run
of another workflow need not carry the stages stop 11 just walked.

**The version has to agree too.** Published versions are immutable and older ones are kept, so
the newest terminal run on a machine can easily be a run of version 9 while the built-in has
since shipped version 10. Stops 11 and 12 walk the *current* version's stages and postures, so
a run of any other version does not qualify - describing a different pipeline as the one just
taught is worse than the fallback, which points at the built-in graph still on screen. The rule
is agreement with the current published version rather than the highest number, and a built-in
with no published version at all leaves the run chapter in its fallback.

Both clauses matter. A run outlives the session it reviewed - the binding is orphaned and the
summary keeps a durable `sessionName` for exactly that case - so an ended run with no session
left is the common case rather than the rare one, and stop 14 opens that session's Workflows
tab. When no run qualifies, stops 13 and 14 stay real stops with Back, Next and Exit, and
explain the same two surfaces against the built-in graph still on screen. When the session is
evicted between the two stops, stop 14 falls back in place and names the run's durable session
name.

**It writes nothing.** Every editing affordance it spotlights is on a built-in, where the
promoted verb is **Duplicate to edit** and Publish is disabled, so the tour has nothing to save
and can never raise the unsaved-changes gate. It creates no task, session, workflow, binding,
or run, which is why it declares no server-side recipe at all: `POST /api/tours/library/*` is
refused with the same answer an invented tour id gets. If the operator is already holding a
dirty draft when they start it, the entry-route preflight raises the existing leave dialog with
no tour active.

#### Follow the review

**Follow the review** in Settings, or **Start Follow the review
tour** in the palette, teaches the VERIFICATION half from the run's side: what a workflow is,
how one attaches to work, and one real run of the built-in No-Mistakes Review read in the
order the run executes. It is thirteen stops and fourteen spotlights - the Inspector stop
spends two beats on one gate - and it opens on the Runs page.

1. **Work gets reviewed** is a centered card over the Runs page: a workflow is post-work
   verification, and every run is durable.
2. **Dispatch picks the workflow** opens the real Dispatch modal and spotlights the **After
   work** field, with the per-kind defaults as its term list.
3. **A binding pins the version** opens a session's detail and spotlights the binding chip,
   preferring a session already armed so the chip reads `⌘ <name> v<n>` rather than the bare
   offer; an empty fleet gets the tour's own temporary conversation to point at.
4. **Bind one yourself** opens the real **Bind workflow** dialog read-only and names Trigger,
   Delivery, Max repair rounds, and **Bind and submit** as the dialog's own manual trigger.
5. **A run walks its stages** opens the pinned run on `#/runs/:id` and spotlights its stage
   strip.
6. **Evidence is frozen first** selects the run's **Evidence** pane.
7. **Readiness comes before judges** spotlights the readiness strip inside that pane.
8. **Commands fail fast** resolves stage 1 inside the registered strip rather than owning a
   target of its own.
9. **Personas judge the work** resolves the first reviewer wave the same way.
10. **Changes requested come back as rounds** spotlights the round scrubber.
11. **An action ships the pull request** resolves the stage holding a session action member,
    wherever the run's version placed it.
12. **GitHub Inspector holds the door** spends two beats on one gate: the fixed footer the
    strip draws after End, then the **Completion** pane. A run that never reached the gate
    holds no record, and the second beat says so instead of pointing at a pane the run record
    does not offer.
13. **Where to watch** spotlights the Runs rail's state filter chips and finishes.

**The run it opens is the seeded demonstration run, always.** Deterministic on purpose:
every machine walks the identical record, and a fleet full of real reviews changes nothing
about what the tour shows. On the tour's first start the daemon fabricates it through
`POST /api/tours/workflows/seed-run`, directly through the workflow store: a completed run
named **Tour demo**, every stage passed, the Pull Request action complete, and a clean GitHub
Inspector gate on the Completion tab. No session, task, or model call is involved - the
Persona verdicts say they are seeded demo verdicts, the three Commands are recorded as
honestly **Skipped**, and the fabricated conversation is orphaned at birth so no chip, dialog,
or open-session affordance can ever point at it. The record is durable and keyed by a fixed
id, so every later start answers with the same run rather than writing a sibling, and it stays
ordinary history that retention compacts on the same schedule as any completed run. While the
seed is landing the run stops say so, and a refused seed carries the daemon's own reason.

**An empty fleet gets a temporary conversation for the binding stops.** The session stops 3
and 4 stand on is pinned when the tour starts - a session already armed with a binding first,
then the first live one - and when neither exists, the tour starts the fixed Chat conversation
its server recipe describes, exactly as See the work's preview does, so the binding chip and
the Bind workflow dialog have a real session desk to point at. That conversation is
deliberately NOT the session behind the seeded run - the run is fabricated with no session at
all - and finishing or exiting the tour closes it through the same complete route every tour
task uses. Like See the work's preview, its one short reply is a real model call. While it is
joining the fleet the two stops say so, and a refused launch - no git repository is the
ordinary case - carries the daemon's own reason.

**Beyond that seed and that temporary conversation, it writes nothing.** Opening the
Dispatch modal stages no task, and opening the Bind workflow dialog stages no binding - only
their own buttons do, and the tour never presses them. The seeded demonstration run is the
single durable record it may add, once; the temporary conversation is closed on exit and its
task recorded done, the same lifecycle every tour task has.

**It ends on the Runs page.** Its close stop hands the page over - "Finish leaves you here"
is its own copy - so like Set up this machine it declares an `exit` route rather than
replaying the snapshot's. The keyboard landing is the rail's **All** filter chip, when a run
exists to draw the rail and no surviving invoker reclaims focus first.

#### Set up this machine

**Set up this machine** is the startup picker’s recommended preview, and it can also be
started directly from Settings or **Start Set up this machine
tour** in the palette. Its subject is finding and using two panels rather than reading either,
so it is seven stops and deliberately walks neither the dependency families nor the grant
cells. The first four are what this machine CAN do:

1. **Settings live behind the gear** opens on the FLEET and spotlights the ⚙ gear. The tour
   starts here rather than on the page it is about because the gear reads "Settings" from
   everywhere except the Settings page itself, where the same control is **Return to Fleet**.
   Its Next reads **Open Settings**.
2. **Open Setup** opens Settings on the same category the gear opens - not on Setup - and
   spotlights the **Setup** row in the rail while it is still unselected. Its Next reads
   **Open Setup**.
3. **Install what you will use** selects Setup and spotlights the family rail and its rows
   together, and asks the operator to install or configure the tools they expect to use and
   skip the rest.
4. **Re-check once they are installed** spotlights **Re-check**.

The last three are what Mission Control MAY do on the operator's behalf, and where:

5. **Trust decides where it may act** is still on Setup and spotlights the **Trust** row in
   the rail while it is still unselected, exactly as stop 2 does for Setup. Trust is the last
   row in the rail, two groups below Setup under **Leaves the machine**, so an operator who
   has only just been shown Setup has no reason to have looked that far down. Its Next reads
   **Open Trust**.
6. **One table, four grants** selects Trust and spotlights the whole matrix - a row per
   repository, a column per grant - rather than a cell or a column, because which grants a
   machine needs depends on which repositories it works in.
7. **Add the repositories you work in** spotlights the add pane and finishes. It says what an
   add grants - Foreman, Workflows and GitHub Inspector, with YOLO merges left off - and
   that every grant is one click to revoke.

**It ends on Trust and stays there.** Every other tour replays the route it snapshotted;
this one declares an `exit` route on its entry and hands the panel over instead, because
introducing a panel and then taking the page away would undo the point of it. Layout,
selection, Board drill-in, filter, and the open Line drawer are still restored, and the exit
route applies however the tour ends - Exit at stop one lands on Trust too. Focus goes back to
the control that started the tour when it survived the move, and to the **Trust** rail row
when it did not, which includes a startup-picker launch without an invoker. The rail row rather than the add
pane: a spotlight may be any element, but a landing control has to be focusable, and the add
pane's first focusable control is its search field, which would put the caret in a box the
operator never asked to type in. Those two never compete:
the landing pass waits for a focus vacuum, and a vacuum is also what an ordinary click on a
non-focusable area leaves, so it is not started at all when the invoker took focus back.

The tour is explanatory and read-only. It does not click a remedy, execute a command, install a
tool, or click a grant cell - which matters most across the Trust half, where a stop that
clicked a cell would hand out a live GitHub grant on behalf of an operator who only pressed
Next. It writes no progress of its own and cannot be resumed. Starting it does not change
the startup-picker preference. Three of its seven spotlights are outside both panels, in the top bar and the Settings rail, which is
the whole point: an operator who has never opened Setup or Trust has to be shown where each
one is before its rows mean anything. Both halves live in the `setup`
target namespace, because a namespace is owned by the tour that spotlights a target rather
than by the panel that renders it.

#### Meet your residents

**Meet your residents** starts from Settings, **Start Meet your
residents tour** in the palette, or the startup picker, which announces it once to profiles that
predate it. It advertises the built-in **Agent Shepherd**, shows how a resident is made your own,
then where running residents live. Ten stops, in two halves. The first seven stand on the
Residents page with Agent Shepherd's read-only profile open:

1. **Agents that stay on the job** is a centered card over that page: what a resident is, and
   that it either keeps working on a loop or stands by on call until you talk to it.
2. **Agent Shepherd ships ready to launch** spotlights its row under **Built-in** in the rail,
   with what it does as a definition list, and names Sidekick, the built-in listed beside it.
3. **A profile is the resident's role** spotlights the editor's head and lists what a profile
   decides, starting with its **Mode**.
4. **Make Agent Shepherd your own** spotlights **Duplicate to edit**.
5. **Or author one from scratch** spotlights the rail's **New**.
6. **On a loop or on call** spotlights the profile's **Mode** card, which shows Agent Shepherd
   on a loop. It explains both [modes](residents.md#on-call-residents): a loop's cadence and caps,
   and an on-call resident standing by, with **Talk to it** in place of **Pause**, **Resume** and
   **Run now**, and the **loop** or **on call** chip. It says Agent Shepherd keeps working on a
   loop and that Sidekick and every new profile start on call.
7. **Launch it** spotlights **Launch**.

The last three are the drawer:

8. **Open the Residents sidebar** opens the fleet and spotlights the top bar's **Residents**
   button. Its Next reads **Open the sidebar**. The button is drawn in every top-bar layout:
   **Settings > Display > Top bar** can minimize it to its ⌂ but cannot hide it. The stop's
   copy also names Shift+H, the palette and the edge tab, and says that under **Board and
   Console** placement the button and Shift+H open the Residents dock instead.
9. **Every resident at a glance** opens the drawer and spotlights it. Its copy says what a
   looping card offers and what an on-call card offers. Back puts away a drawer the tour
   opened.
10. **Pin it open** spotlights the drawer's **Pin** and finishes.

**It shows the drawer in either placement.** Under **Board and Console** the tour borrows the
drawer for its length, the way See the work borrows a switched-off Line, and the drawer goes
away with the tour. The stored placement and pin are never written. The tour opens the drawer
without moving focus onto a card, because the tour's popover owns the keyboard.

**It ends on the fleet.** Its entry declares an `exit` route, so Finish or Exit lands on the
fleet, with the drawer still open in **Drawer** placement when the tour opened it, and focus on
the top bar's **Residents** button. That button exists in both placements, after an early Exit,
and in every top-bar layout, minimized or not, so the landing always has a target.
The tour is read-only: no profile is duplicated or saved, nothing launches, and Pin is the
operator's to press. Its one write is giving its announcement back when it is dismissed midway,
so the startup picker shows it again in the next window. Agent Shepherd's row and the Mode card resolve inside the registered
rail and editor; the **Residents** button is registered by App rather than by the dock that draws
it, because **Settings > Display** draws a preview top bar whose dock would take the
registration over.

**A spotlight is framed by Driver's class or its `aria-controls` wiring, whichever survives.**
Driver adds both to the active element and clears both on the same transition. React owns
`className` on any target whose classes are derived from state, so a stop whose own `prepare`
changes that state - this tour leaving Settings for the fleet to point at the gear - schedules
a commit that rewrites the attribute after Driver touched it and takes the amber frame with
it. Nothing in the app renders `aria-controls="driver-popover-content"`, so the skin frames by
that as well. Interaction still keys off Driver's own class: a stop that wants its target
clickable says so, and a stripped class leaving a spotlight inert is the safe direction.

**Comparison finding:** Driver.js supplies spotlight geometry, bounded `waitForElement`
progression, a centered missing-target fallback, labelled dialog semantics, and initial focus,
but version 1.8.0 does not contain Tab inside the popover and its built-in close affordance is
icon-only. A narrow React adapter adds modal and progress semantics, an explicit Exit tour
button, Tab and Shift+Tab containment, invoker focus restoration, and registration with Mission
Control's overlay stack. The real review modal temporarily becomes the top registered layer;
the adapter extends containment across that modal and the coachmark while leaving Escape to
peel the review before the tour. Its `onDestroyed` hook can also be skipped when an immediate
exit occurs before the active step is committed, so the adapter finalizes its own exit paths
directly. This is an adapter around the library rather than a general tooltip framework, and
it is now the one adapter every tour shares.
Reduced-motion preference turns off both Driver.js animation and the spike's transitions.

## Layout (console or board in Settings)

The Settings rail begins its machine-level session tools with **Setup**. That panel reports five
families of external tooling, keeps satisfied tools to a compact evidence line, and gives missing
or incomplete tools their capability impact and a link or copyable remedy. **Re-check** reads the
machine again without running any remedy. An App-level reminder appears once on first launch and
again for newly broken required rows. It links here, can be dismissed durably, and does not add a
second probe or polling loop. The daemon binds dismissal to the displayed checks snapshot, so a
tab cannot suppress a repair-regression sequence that another tab already observed.

By default (**Display settings hub**, `display-settings-hub`, under **Settings → Feature flags → Advanced**), **Settings → Display** opens on a six-card overview hub summarizing your saved choices across **Theme & layout**, **Placement**, **Board cards**, **Conversation**, **Pause controls**, and **Top bar & Line** (with the flag off, Display keeps the stacked single-page layout and preserves all saved settings). Opening any card shows that surface's controls, with an **All Display** back button and a sibling switcher tablist across the top; <kbd>⌘K</kbd> search and anchor deep links jump straight into the owning sub-panel. Sub-panels with live previews redraw them as you change controls (Board cards, Conversation header, Working indicator, Top bar, and The Line), with preview placement varying by control: for example, Top bar and The Line sit above their controls, while Conversation header sits beside its checklist on wide panes and stacks under its heading at narrow widths. In **Pause controls**, toggling a checkbox changes the option's selected state and updates the controls shown on real cards and in the console, while each option's running and paused examples stay visible so you can still see how that control looks.

The same fleet has two supported shapes. **Settings → Display → Theme & layout** (the ⚙ gear, or <kbd>⌘</kbd><kbd>,</kbd>,
or **Settings → Display** under **Layout** when the **Display settings hub**
flag is off) lets you switch live between them, and the choice persists per machine.
A fresh install opens on **Board**; an install that already stored a layout keeps it:

| Layout | Shape | Good for |
|--------|-------|----------|
| **Board** (default) | A column per state; clicking a card - or pressing <kbd>Enter</kbd> on the one the arrow keys are on - drills that column into the console's detail. | Reading the fleet's shape at a glance. "How many need me" is a column's height, not eight badges. |
| **Console** | A dense rail of every session with one always-open detail pane beside it. | Working *one* session while keeping an eye on the rest - the conversation is permanent, not a click away. |

In both layouts, the session rail shows the title beside the state. Pull request status and
other marks sit below and wrap when space is tight.

### Folding the session rail

The session rail beside an open session folds down to a 40px strip, so the conversation, the
terminal and the reply box take the width it held. Fold it with the **«** at the right of the
rail's head, or press <kbd>[</kbd>. The strip is the same one a
collapsed Board column draws (see the three column widths below): a **»**, one count per state group in that
group's colour, and the rail's name set vertically. Click anywhere on it, or press <kbd>[</kbd>
again, to unfold.

- It applies to every rail beside a detail: the **Console**'s, and the **Board** drill-in's
  in both shapes (the clicked column, or every state group when **Show all sessions in
  sidebar** is on). They are one rail, so they fold together. The Board overview's own
  columns fold separately, with their width control.
- The fold persists per machine, like the layout itself.
- On a **Board** drill-in, the strip has no head, so the **‹** back to the board moves to the
  leading edge of the session's detail head while the rail is folded.
- <kbd>↑</kbd>/<kbd>↓</kbd> still walk the sessions while it is folded, and
  <kbd>Esc</kbd> or <kbd>⇧</kbd><kbd>Tab</kbd> out of the reader hands the keyboard to the
  strip.
- A folded strip counts sessions but does not list them. When a session starts waiting on
  you, the **Needs you** count appears or goes up and pulses, so the fold never hides it.

### Resizing the session rail

Drag the boundary between the open session rail and the detail pane left or right to give the
rail or the conversation more room.

- It works on every rail beside a detail: the **Console** rail and the **Board** drill-in rail
  (both the focused column and **Show all sessions in sidebar**). Because they are one rail,
  they share one persisted width (`app_config.ui.sessionRailWidth`), which survives reloads and
  folding/unfolding.
- Width clamps between 200px and 720px while preserving at least 440px for the detail pane.
  If a saved width no longer fits after shrinking the window, it yields to keep the detail
  readable without discarding the saved preference for when space returns.
- Focus the divider and press <kbd>←</kbd> or <kbd>→</kbd> to step by 16px (hold
  <kbd>⇧</kbd> for 48px), <kbd>Home</kbd> or <kbd>End</kbd> for the bounds, or double-click the
  divider to return to each layout's default width.

**Settings → Display → Residents → Where residents live** sits beside it. **Drawer**, the
default, keeps residents off the Board columns and the Console rail, in a drawer on the right
edge; **Board and Console** draws them in the fleet with every other session. It applies live and
persists per machine. See [Finding a resident](residents.md#finding-a-resident).

**Settings → Display → Blocked sessions** sits beside Residents and decides where the Board draws
idle sessions standing on a [blocker](sessions.md#blocked-sessions). It applies live and
persists per machine:

| Choice | What it draws |
|--------|---------------|
| **In Needs you** (default) | The Needs you column splits into two lanes, each with its own head and its own scroll. Needs you takes the remaining height; the red **Blocked** lane sits at the bottom, sized to its cards between one card and 45% of the column, so it always shows at least one whole card. Either lane leaves when it is empty, and the column leaves the board only when both are. Collapsed, the column's strip carries both counts, amber over red. |
| **At the top of Idle** | A red frame shaped like a repository frame, headed **Blocked 3 · oldest 2d**, above the idle cards. Its head folds and unfolds it, and the fold persists per machine. A folded frame hides its cards from the arrow keys and the <kbd>⌘</kbd>-numbers too. |
| **Own column** | A red **Blocked** column between Needs you and Working. Like every other column it is drawn only while it has a card, and it takes the usual width and collapse controls. |

The placement only moves idle and unconfirmed blocked sessions. A blocked session that is asking
you stays in Needs you, and one that is working stays in Working; both keep the red card. A
blocked session that a workflow run holds sits in the Blocked group, not under Idle's **held**
rule, and keeps its **held** tag. Inside the group a session whose reply was flagged comes first,
then the oldest blocker. The **Console** rail draws the same group under a red **Blocked**
heading in the same relative place: after Needs you for **In Needs you** and **Own column**, at
the top of Idle for **At the top of Idle**. The arrow keys and the <kbd>⌘</kbd>-numbers follow
that order, and a lane follows the lane above it, so <kbd>↓</kbd> from the last Needs you card
lands on the first Blocked card.

Stored preferences for the retired `grid` layout migrate to Board when loaded. New
configuration accepts only Console or Board, so the dashboard cannot render the retired layout.
Switching layouts does not change the underlying sessions. Controls repeated across
surfaces come from the *same* leaf pieces so their behavior stays aligned. What changes is
how they're arranged - dense overview surfaces select a subset, while Console and the
Board's drill-in expose the complete detail, while Console keeps the conversation permanently
available:

- **Console** gives the selected session a tabbed detail - **Conversation / Work queue /
  Workflows / Diff / Files**. The
  **Conversation tab is the transcript and its reply box, and nothing else**: the workflow
  ladder lives in **Workflows** (<kbd>y</kbd>), which is the tab that answers *how is this
  run going* while Conversation answers *what was said*. The controls for getting *at* this
  session - the **Session control** and **Conversation view** icon menus and the two launchers - sit in the **tab strip** rather than
  in a band above the transcript, since that row already runs the full width and its job is
  adjacent: the launchers choose *how* you view a session exactly as the tabs choose *what*.
  On a narrow pane that row gives way in order - the tabs' chord hints, then the menu
  spacing, then the launchers' words and chord hints, then Foreman's word - so it stays one
  line, every tab keeps its own word, and every control keeps its name for a screen reader
  and its tooltip for a pointer. The chords keep working at every width.
  The **Board** drills into that same detail when you open a tile. Its outer tracks animate,
  while the conversation lays out at its final reading width so opening a task does not
  rewrap its history and displace the initial position at the bottom. New output still
  leaves intentional scrollback alone. In Console and Board, the
  Diff tab contains the complete checkout diff reader; the tab itself and
  <kbd>⇧</kbd><kbd>D</kbd> reveal it in place.
- **The console's two extras are Foreman's**, and both need a conversation to exist:
  its notes render inline in the transcript, and a **Foreman · N** rail at the far end of
  the tab row opens their history. The rail is deliberately *not* a sixth tab - Work queue,
  Workflows and Diff are things the session *has*, while Foreman is an observer talking
  *about* it.
- On the **board**'s overview <kbd>v</kbd> (expand) opens the drill-in the way
  <kbd>Enter</kbd> does, and closes it again. In the console, and in the board once you're
  drilled in, the open detail *is* the selected session, so there is nothing left to expand,
  and its controls are on screen permanently instead of on a bar that floats over them.
- **Selecting is opening in the console**, and the keyboard walks it left to right. Click a
  rail row - or walk it with <kbd>↑</kbd>/<kbd>↓</kbd> - to switch sessions; the selected row
  wears a bright selector frame so it never gets lost against a busy state. Press
  <kbd>Tab</kbd> to step INTO the open detail: it lands on the conversation pane, which takes
  a soft ring, and <kbd>↑</kbd>/<kbd>↓</kbd> scroll it. Each further <kbd>Tab</kbd> moves one
  tab right - Conversation, Work queue, Workflows, Diff, Files - with <kbd>↑</kbd>/<kbd>↓</kbd>
  scrolling whichever is showing, and it clamps at the last rather than tabbing away.
  <kbd>⇧</kbd><kbd>Tab</kbd> walks back the same way, and from the conversation hands the
  keyboard to the rail. The reader is chosen by where focus actually is, so a single
  <kbd>Tab</kbd> reaches it whatever a click last left focused - except while you are typing
  in the filter or the reply box, where <kbd>Tab</kbd> stays native. In the focused inline
  Diff reader the arrows move through its file list instead.
  On Conversation, <kbd>d</kbd> pages the transcript down and <kbd>u</kbd> pages it back up
  whether focus is on the session rail or inside the reader. The letter keys stand down while
  you are typing and <kbd>d</kbd> claims the conversation before the global Delete action.
  In Files Preview, <kbd>d</kbd> pages the rendered document down and <kbd>u</kbd> pages it
  back up, both from the file list and after <kbd>Tab</kbd> enters the document. Preview claims
  <kbd>Tab</kbd> instead of walking controls rendered inside the file. <kbd>⇧</kbd><kbd>Tab</kbd>
  or <kbd>Esc</kbd> returns to the selected file, and <kbd>Tab</kbd> enters Preview again. The
  letter keys stand down while you are typing.
  <kbd>Cmd/Ctrl+F</kbd> over a document searches THAT document rather than the conversation -
  see [Find in a document](#find-in-a-document). It is the one Files chord that stays live in
  the extracted window and from inside the editor, because it carries a modifier.
  <kbd>Esc</kbd> peels back one layer at a time - reader to rail, then deselect, emptying
  the pane. **The board's drill-in reads the same**: opening a card morphs its column into
  this rail-plus-reader, and every key here behaves identically there.
- **The board separates the two**, because its overview is worth reading without being
  dragged through every transcript on the way. The arrow keys move a visible cursor from
  tile to tile and open nothing; <kbd>Enter</kbd> drills the selected one into the console
  detail, and <kbd>Esc</kbd> comes back out with the cursor still on the tile you left. Once
  you're in, the arrow keys keep moving the open detail through the board - the drill-in
  is always the selected session. Clicking a tile still does both in the one gesture.
  Acting on the cursor works either way: <kbd>s</kbd>, <kbd>⇧</kbd><kbd>F</kbd>, <kbd>q</kbd> and
  <kbd>k</kbd> pressed on the overview drill in and then do what they say. The one exception
  is <kbd>⇧</kbd><kbd>Tab</kbd>, which cycles the selected tile's permission mode in place
  without opening its detail.
- **Every Board column has three widths: collapsed, normal, and expanded.** Hover a column's
  header to show its width control, three bars from thin to wide, and press the width you
  want. The control stays visible while a column is expanded. A collapsed column becomes a thin strip
  showing its dot, its card count, and its name written vertically, and clicking the strip
  restores it. Any column can be collapsed, including **Backlog** and **needs you**, and
  several at once. Only one column is expanded at a time, and expanding one returns the
  previous one to normal. Double-clicking a header still expands or restores it. A collapsed
  column stays collapsed after a reload; an expanded one returns to normal. An empty column is not on
  the board at all, so it has nothing to collapse. A collapsed **needs you** that still holds
  a card stays a strip when another session starts waiting on you, and its count pulses; one
  that empties leaves the board like any empty column. The arrow keys and the <kbd>⌘</kbd>-number shortcuts skip the cards a
  collapsed column is hiding. Opening a session from a collapsed column (from the Line or a
  notification, say) shows that column as the drill-in rail in full, and it is collapsed
  again when you come back to the board.
- **You choose what a session draws.** **Settings → Display → Session display** is a
  checklist of every optional item a session states about itself. Under **Board card** sit
  the card's own - jump shortcut, work stream (when [Work streams](work-streams.md) is enabled),
  goal, live activity, workflow, model, context meter,
  reasoning effort, permission mode, cost, branch, worktree, last seen and the resident
  marker - and unchecking
  one applies to every card in every column immediately. A live preview card sits in the
  panel and redraws as you toggle, so you can see what you are trading without
  leaving Settings. Two things are deliberately not on the list. The **attention flags** -
  a draft or escalated note, a review, a queued turn, a pull request, an Inspector verdict,
  a recurring mission, an ensemble - are always drawn, because no preference should be able
  to make a session that needs you look like one that does not; each of them already draws
  nothing when it has nothing to say. Nor are the things that *are* the card: the tone
  spine, the name, the agent dot and the **held** tag. Three board-card items start off:
  the **worktree** (which no card drew before), **Workflow details** (see the next point),
  and **Permission mode** (migrated once on upgrade so existing profiles hide it too, while
  re-enabling it sticks; since auto mode is the default across supported harnesses, the mode
  badge stays hidden unless you opt in). The
  [**jump shortcut**](#jumping-straight-to-a-session) is the one exception and ships ON,
  because it is not a fact about the session but the keycap for a key that opens it - and a
  chord nobody can see is a chord nobody presses. That one item covers both fleet layouts:
  the card's keycap and the Console rail's. Switch the worktree on and it prints the
  checkout's directory name in the branch row with the whole path on hover - the leaf rather
  than the path, because a pool worktree path is sixty characters of bookkeeping and that row
  is two cells sharing one line. The choice is per browser and stored through the daemon, so
  it survives a reload; a second dashboard tab already open picks it up on its next load
  rather than live, which is true of every Display preference.
- **Background sub-agents hang beneath their card.** A session that launched sub-agents in
  the background keeps them on the board after its own turn ends: small rows hang under the
  card on a spine, outside its border, so the card itself keeps its height and its click. A
  header line, **▾ 3 sub-agents · 2 running**, folds the group. Each row gives the agent's
  type, its description, how long it has run, how many tools it has used and the last one.
  Past three agents the rest collapse behind **+N more**. A session's list holds at most twelve
  agents; when all twelve are still running, more may be, so the counts read **12+** rather
  than claim a number smaller than what is running. A finished agent stays listed,
  dimmed and marked **done**, **failed** or **stopped**, until you send the session its next
  turn, which folds it into an **N finished** count. The one exception is a full list: when
  the list would hold more than twelve agents, the oldest finished ones fold into that count
  straight away to make room, without waiting for your turn. A parent that is idle, or waiting on you,
  while agents still run reads **idle · 2 agents still running** on its activity line, so it
  is not mistaken for finished. For Claude, only background agents appear: a foreground agent
  blocks the turn, so the card already reads as working, and Claude's ambient housekeeping tasks
  never count. A Codex terminal session shows every child from its `SubagentStart` to its
  `SubagentStop`, because every Codex child runs asynchronously and its hooks do not report
  whether the parent is waiting on one; while the parent waits, its own card reads as working.
  A value the source did not report is left out rather than drawn as zero. A session with no
  background agents draws nothing extra. Like the attention flags these rows are not
  on the Session display checklist. This covers sessions on the Claude Agent SDK runtime,
  which includes dispatched tasks and residents, and Claude and Codex terminal sessions. A
  terminal session's rows come from its hooks, which carry no tool or token counters and no
  last tool, so they give the type, description where Claude sent one, state and elapsed time;
  see
  [Background sub-agents](sessions.md#background-sub-agents). The open conversation lists the
  same agents in its [Background agents tray](#background-agents-in-a-conversation). This is
  the default treatment, **Nested sub-cards**; **Settings → Display → Board card → Background
  sub-agents** offers **Chip and popover** instead, which keeps every card at its own height
  (see [Chip and popover](#chip-and-popover)).
- **A blocked session is red.** A session waiting on someone other than you records a
  [blocker](sessions.md#blocked-sessions), and its card takes the danger tone on its spine
  and border with a **Blocked · 3h** flag among the attention flags. Like the **held** tag,
  the tone and the flag are the card's state and cannot be switched off. Five Board card items
  say what it is blocked on, all on by default: **Blocker kind** (Question, Dependency,
  Service or Other), **Blocker reason**, **Waiting on**, **Blocker link** (a glyph that opens
  the thread, pull request or status page) and **Reply flagged** (a pill once a resident or you
  saw a likely answer). Where a blocked idle session is drawn is the
  [Blocked sessions](#layout-console-or-board-in-settings) setting. The Conversation tab
  opens with a red band: one row with the kind, reason, age, **Flag reply** and **Clear
  blocker**, which expands in place to every other field and the collapsible details. Any
  flagged reply prints under the row.
- **Every task says what kind it is.** A session working on a task is marked with its kind -
  ship, bugfix, scout, plan, pipeline, chat or document - on both surfaces, `ship` included. Each kind
  has its own icon and colour. Every style prints the kind's word beside the icon except the
  card's **Medallion**, which shows the icon alone and gives the word on hover. The console
  badge does the same only on a pane too narrow for anything else, where every other header
  control has already been reduced to its mark. By default the console badges the kind before the session's
  name, on the name's own line, and a Board card carries it on a tab sitting on the card's
  top edge, which takes no room inside the card. Hover either one for what the kind is for.
  The style for each surface, or Off, is a
  [Display setting](skills-and-settings.md#settings). The kind is no longer printed in
  the PATH and BRANCH band above the conversation; the task chip there still carries a
  task's title, outcome and schedule origin when it has them.
- **A card under review states its progress, not its reasons.** That is what **Workflow
  details** governs. Unchecked, a card with a
  bound run draws the run's name and state, its whole stage track, which stage it is on and
  how much repair budget is left - and stops there. Checked, it adds the sentence naming what
  objected or what the run is waiting on, and the **Show full workflow** control (and its
  <kbd>v</kbd> chord) that opens the whole actionable ladder inside the tile. The reasoning
  is column height: on a full board that sentence and that control are a paragraph of
  somebody else's reading per card, and the run's complete evidence was never further away
  than the card's own link into Runs. It ships off on an **upgrade** too, not just for a
  fresh profile: the stored list of hidden items is your own answer and is never merged with
  a newer default, so this item is added to it once, on the first read after upgrading -
  after which checking the box sticks. Your other choices in this panel are untouched.
  A [Workflows V2](workflows-v2.md) run draws the same panel with "(V2)" after its name. Its
  sentence says what each judge said or what the run waits for, and its only control inside the
  tile is **Open run**.
  **Workflow** and **Workflow progress bar** are separate items and are unaffected - the
  first removes the panel entirely, the second trades the whole stage track for the single
  consequential rung.
- **The same panel governs the conversation header.** Under **Conversation header** in that
  checklist sit the console detail's **working directory** and **Git branch** cells above the
  transcript (both visible by default) and **Session permission mode**, which controls the
  permission mode badge and picker in the conversation header. Like the board card's
  **Permission mode** item, **Session permission mode** starts off for new and upgraded
  profiles alike (migrated once on upgrade; re-enabling it sticks) because auto mode is the
  default across supported harnesses. Switch both working directory and Git branch off and the
  whole band stops rendering, giving its height back to the
  conversation - **but only when nothing else is in it.** That band is also where a task's
  chip and its pull requests go, so an ordinary dispatched session collapses it while a
  scout task, a session re-assigned to a later task, a task carrying an outcome link, a
  scheduled task and a multi-repo task each keep it. The panel says so where you choose.
  These two switches are separate from the card's **Branch** and **Worktree** items on
  purpose: you can keep the path on the card and drop it from the console, have it in both
  places, or have it in neither. The group has a preview of its own beside it, a console
  header for the same sample session, which redraws as you pick a **Task type** style or
  toggle either cell. Where Settings is too narrow to hold a preview beside its checklist,
  each group's preview moves under the group's heading instead, above its controls.
- **And the working indicator.** Under **Working indicator**, with a preview of its own beside
  it, sit two marks a conversation can add while its session works: **Pin the working row**,
  which keeps the log's "what it is doing now" row on the bottom edge while you scroll back,
  and **Reply box progress bar**, a thin moving bar along the top of the reply box. Both ship
  on. A profile that was given them off by the build that introduced them has them switched
  back on once, on upgrade, and unchecking either afterwards sticks.
  The row's elapsed-time clock is not on this list: it is always drawn. See
  [the step the current turn is on](sessions.md#the-step-the-current-turn-is-on).
- **The conversation header stays on one row, and gives way in a fixed order.** It carries the
  session's name and objective, the chips that have something to say about it, the review
  button, and then the permission mode, model, reasoning effort, context meter and cost. On a
  pane too narrow for all of that it collapses rather than wrapping to a second row, which
  would come straight off the conversation underneath. What goes, in order: the review
  button's chord hint and arrow, then the words beside marks that already say the same thing
  (`Agent SDK` to its ◈, the effort level to its ✦, `＋ workflow` to its ＋), then the context
  percentage, then cost and the context meter, then the model, and then the mode and effort
  pickers - every one of which the board's card still draws for the same session. Last of all,
  on a pane narrow enough to need it, the chips that are only there when they have something to
  say - a pull request, an Inspector verdict, a review, an ensemble, a pipeline - which is what
  keeps a session carrying several of them on one row too. **The review button is never given
  up**: it is the one control there that means an agent has stopped and is waiting on you, so it
  only ever gets smaller. Neither is the offer to bind a workflow, which keeps its `＋` because
  the conversation header is the only place it is made. Nothing collapsed loses its tooltip or its
  name for a screen reader, and the `e` chord still opens the queue at any width.
- **Cards are grouped by the repository they belong to, and it ships on.** Each column
  collects its cards under a heading naming the repository's directory, with a colour drawn
  from the path so a project keeps the same colour across reloads and machines. The heading
  says how much of the repository you are looking at - `2 agents` when all of it is here, or
  `2 of 7` when the rest is elsewhere on the board - and clicking it folds the group away
  while you read the rest of the column. The **Console** rail groups the same way, because the
  board's focused column *is* that rail once you drill in. Grouping is on the repository, not
  the checkout: a linked worktree groups with the repository it was cut from, so two checkouts
  of one project read as one project. Sessions outside a repository stay loose at the foot of
  the column rather than under an invented heading.
  A repository never crosses a column, for the reason a cluster never does: work of one project
  that is waiting on you sits in **needs you**, with that repository's heading repeated there,
  instead of dragging its working siblings out of the column that says what they are - which is
  what the `2 of 7` rollup exists to tie back together. Within the idle column the free/held
  rule sits *above* the grouping, so a repository with one free agent and one a workflow is
  holding is drawn once on each side of it. The colour is a scanning aid rather than an
  identifier: the palette has six entries, so two repositories on a busy board can share one,
  and the heading's name is what tells them apart. Arrow keys walk straight past the headings.
  Turn the whole thing off with **Group by repository** in Settings → Display → Layout, and
  every column returns to one flat, tone-ordered list.
- **Empty columns get out of the way.** Every column exists, but it is drawn only while it
  has a card in it. An empty column leaves the board and leaves nothing behind - no slim
  rail and no chip - and the columns that remain widen into the space. That holds for every
  column: **needs you**, **working**, **idle**, **unconfirmed**, **gone**, and the
  **Backlog**. When nothing is waiting on you, **needs you** takes no room at all, and the
  moment a session needs you it comes back in its place in the column order. With no tasks
  queued the Backlog leaves, and the first task you save to it brings it back. An empty
  Backlog has nothing to drag, so hiding it takes no drop target away. Opening a session
  keeps the same rule: the drill-in rail is the open session's column, and no empty column
  is mounted beside it, even for the morph. When the open session's own column has no card
  to list - a resident opened from the Residents drawer, or a session a fleet filter hides -
  no rail is drawn at all: the conversation takes the whole board, and a back button at the
  front of its header returns you to the board, as <kbd>Esc</kbd> does.
- **An [ensemble](ensembles.md#multi-agent-ensembles)'s members are drawn together, in every layout.**
  Sibling candidates of one run used to scatter through the fleet like unrelated work; now one
  ordering decides where every session goes, and it puts them adjacent. On the **Board** they
  sit inside a framed group whose header names the run, its strategy, where it is in operator
  words ("reviewing", "waiting on you"), one dot per member of the roster, and an attention
  rollup - **N needs you** when a member *in that frame* is holding a question, or a quieter
  outlined **N elsewhere** when the run has one in another column. Click the header to open the
  run. The **Console** rail (and the board's drill-in, which is the same rail) gets a slimmer
  version above the members' rows - the title, the stage word, the dots and a compact `!N`
  attention count, but not the strategy, which at the rail's narrowest would cost the run's own
  name the room it needs (it stays in the hover copy, and on every member row's chip). Arrow
  keys walk straight past the header, so navigation is unchanged.
  A cluster never crosses a Board column: if one member is waiting on your answer it sits in
  **needs you** with the run's header repeated there, rather than dragging its working siblings
  out of the column that describes what they are. Dragging a backlog card onto a clustered tile
  works exactly as it does anywhere else - the frame is a drawing, not a drop target.
- **A [pipeline](pipelines.md#on-the-fleet) engine's sessions are drawn together the same way.**
  A discovered agent working inside an observed run's worktree wears a `⇶` chip naming the run
  and its current step, groups under a header that opens the run, and loses its composer - it
  is a `--print` process and reads nothing typed at it. Its permission posture is still shown,
  because an agent nobody can retune must not look safer than it is. A session with both an
  ensemble membership and a pipeline correlation frames as the ensemble's.
- **The idle column separates free agents from ones a workflow is holding.** A session bound
  to a live [Workflow](workflows.md#workflows-and-personas) run sits at `idle` for most of that run's life: it finished
  its turn, and the run is off working checks, judges and reviewers before it sends the next
  round. The runtime reading is right - the agent really is doing nothing - but it is not
  *free*, and the column used to count it as capacity. It now sorts below a **held by a
  workflow** rule. On the Board, the Free and Held sections each display their count. Each
  held tile wears a purple spine and a **held** tag so it stays legible once the rule has
  scrolled away. The session is exempt from stall detection while the workflow owns the next
  move. The tile's
  [active-rung preview](workflows.md#watching-a-run) already says *which* run and *where
  it is*; the rule answers the question that preview cannot, which is whether you may give this
  agent anything. Held-ness is a join, not a session state - a run whose status has reached
  `completed`, `cancelled` or `failed` releases its session back to free immediately, and a
  held session that stops to ask a question moves to **needs you** like any other, because
  there the operator is the one who has to act. The **Console** rail draws the same rule, since
  it renders the same ordering. A held tile also refuses the
  backlog drag: dropping a card
  hands work over by resetting the agent, and a held agent's next turn belongs to its run - so
  during a drag the card lights up only over agents that are genuinely free.
- **Counts on Idle rail sections.** Open an Idle session from the board to see
  the session total in the sidebar header. Each status heading shows its own count and
  expands or collapses its rows. The first section and the open session's section start
  expanded. Collapsing a section keeps the conversation open and skips its hidden rows
  in fleet keyboard navigation.
- **The idle column groups agents awaiting a background process.** A session that
  [declared a wait](sessions.md#sessions-awaiting-a-background-process) on its own CI, build,
  monitor or wakeup sorts under an **awaiting background work** rule at the top of Idle, soonest
  due first, after pinned residents and before free and held agents. The section keeps that
  order with **Group by repository** on: its cards are not framed by repository or by run. The
  Board's Free section shows its count, and the **Console** rail header shows the Awaiting and
  Free counts. A pinned resident with a declared wait stays ahead of the other pinned residents
  and counts as awaiting. In the Conversation tab, Tab from the conversation reaches the band's
  **Open**, **Clear** and **Details** before the tab strip; a link
  inside a closed Details is not on that path. Its card draws a deadline track: what it waits
  for, the due time, and a bar from when it declared the wait to when it is due. Once the
  deadline passes the card reads **Overdue** in amber and leaves the section for plain Idle; it
  never moves to **needs you**. The **Console** rail draws the same rule and a short track beside
  the row's state.
- **The idle column has a Stalled section.** A session the daemon's
  [stuck rules](attention-and-alerts.md#stuck-sessions) flag as **Idle with work open** or
  **Workflow run parked** sorts under a **stalled** rule between the free agents and the held
  ones, longest stalled first, and is no longer a row in the inbox. Free stays first because it is
  what you dispatch to; stalled comes next because it is what you act on. The Board's Stalled
  section shows its count, and the **Console** rail header shows it alongside Free and Held. Each
  stalled card wears a yellow spine and a **stalled** tag, and a short fact sheet: the open
  **Task** and any open **Queue** items, or for a parked run what it is **Waiting** on and the **Missing** step,
  then the session's **Last** activity line and Foreman's note when it has one. Below it are the
  actions for the open work. **Nudge** asks the agent for a status update. **Message…** opens
  the task session's composer, **Mark done** opens the session's **Complete** dialog (the one its
  own Complete button opens, so it takes an outcome note and offers **Unblock dependents** and a
  retro when one is worth running, and completing it closes the session), and **Open queue** opens its work queue.
  A parked run offers **Open run** and the available fix, such as **Resubmit**, **Tell it to push** or
  **Continue**. When the run needs a new pushed head and no unpushed commit is reported,
  **Open run** shows the waiting review, and **Message…** opens the reachable session’s composer
  so you can ask the agent to prepare a commit. Older daemons that supply only a reason
  still offer **Message…** for reachable sessions and **Open run** when they identify a parked run.
  Every card offers **Dismiss**, which returns it to free or held until its stall changes. A dismissal here and on the inbox's
  Stuck row is one dismissal. Stalled wins over held, as blocked does: a parked run's session is
  stalled because its run did not move it. It also wins over a resident's pin: a pinned resident
  with an idle stall leaves the top of the column for the Stalled section, and leaves the inbox.
  It wins over a declared wait the same way: a stalled session leaves the Awaiting section for
  Stalled, and its card still draws the wait's deadline track. A resident shown in the residents drawer is not in the Idle column, so its stall stays an inbox
  row. The section is not framed by repository or by run. The Console
  rail marks the row **stalled** and shows the first fact beneath the session name. Selecting that row or
  opening the Board card shows the full fact sheet and actions in the session detail. **Foreman escalation unanswered** stays an inbox
  row while the session is not working, and Stuck rows are withdrawn as soon as their session enters `working` state (while **Silent while working** continues to drive desktop and Away stuck alerts).
- **Residents glow and lead their column.** A [resident](residents.md#finding-a-resident)'s card
  has an outline and soft glow in its profile's color and a short label chip, and, when its
  profile pins it, it sorts first in its column ahead of free and held sessions. The Console rail
  draws the same chip and leads with the same sessions, and a resident's Console header gains a
  band naming its profile and the revision it launched from. The tone spine is untouched: the
  glow says *which* agent, the spine still says *what state*. The **Residents** button beside
  Foreman in the top bar opens a dock of live residents and the profiles you can launch.
- **Killing a session closes its detail** once shutdown is accepted, without waiting for an
  Agent SDK subprocess and event stream to finish draining. The board goes straight back to
  its columns, and the console empties its pane. The session reads **stopping** during that drain, then **exited** until its ordinary
  eviction; durable task, workflow, and review cleanup still begins only on `session_remove`.
- **Double-click a column head to widen that column.** A board column is sized for a
  glance, and sometimes a glance is not enough: titles wrap to three lines, goals clamp at
  two, and a blocked chip ellipses after four words. Double-clicking the head - or pressing
  the **‹›** toggle that appears in it on hover - gives that one column roughly twice a
  normal column's share of the board, and its cards **reflow** rather than stretch: the
  title takes the full width on its own line and every mark below it joins one line, so a
  card gets *shorter* as it gets wider and more of them fit on screen. Double-click again,
  or press **›‹**, to put it back. One column at a time, and the neighbours keep their own
  minimum width, so widening the Backlog never squeezes the column holding the live agents
  down to nothing. It's a gesture rather than a setting: it isn't persisted, and opening a
  session drills in exactly as it did before.
- **The filter box (<kbd>/</kbd>) narrows the fleet, including backlog and resident cards.** A query is a
  case-insensitive match against everything a card says: for a session, its title, goal,
  status, agent, runtime (such as **Agent SDK**), repository and checkout (by name and by full
  path), branch, model, reasoning effort, permission mode, context meter, cost, last-seen time,
  task kind, blocker and pull request; for a backlog task, its title, intent, labels,
  repositories, agent, kind, priority, model, effort, status, autopilot switch and
  "autopilot will skip this" line, and added time. Resident cards on the Board also match
  their chip, activity, loop status, and the labels and alerts in Resident controls.
  The [Residents drawer](residents.md#the-residents-drawer)
  matches live cards by their text, including the latest message and pending questions. A fact is
  searched even while its card item is hidden in **Settings → Display**. Other session cards
  exclude the live activity ticker ("running Bash"). Every word or double-quoted phrase of the
  query must appear, each in any field, so `codex mission-control`
  finds Codex cards in that repository and `"auth refresh"` requires that exact phrase within one
  field. Because the backlog is searched too, `ghostty` finds the
  queued *P5: Ghostty terminal emulator adapter* whether or not any live session matches, and
  the board stays on screen to show it. Console draws no tasks, so there a query
  matching only backlog items correctly reads as "nothing matches".
- **Several backlog cards can be selected and edited together.** `Cmd`/`Ctrl`-click toggles a
  card, `Shift`-click takes a range, and a drag that starts on empty column space draws a
  selection box. A bar under the column then offers **Edit N tasks…** and **Delete…**. See
  [Edit or delete several shelved tasks at once](dispatch-and-backlog.md#edit-or-delete-several-shelved-tasks-at-once).
- **The arrow keys follow the shape** - see below.

## How much conversation you see

For the Conversation panel's complete, paged history, see
[Reading a session's whole conversation](sessions.md#reading-a-sessions-whole-conversation).

One-shot context readers such as Foreman's reviewer and the goal refiner keep the opening
turns plus the most recent ones, and mark the middle as elided when necessary. The work
queue's verifier instead reads forward from the item's delivery point, keeps up to 48
recent turns, and reports when it had to drop an older prefix.

## Open a checkout file outside Mission Control

The Files workspace reads and edits the checkout in place, and its HTML preview is
deliberately inert: the sandbox gets no scripts and no network access. One kind of link
still works, because a multi-page mockup is built out of it: an anchor that resolves to
another file in this checkout opens that file in the preview, exactly as the same link
would in a Markdown preview. Every other link is inert rather than followed - a srcdoc
document resolves relative URLs against the dashboard itself, so letting one navigate
showed the SPA fallback's blank shell where the mockup used to be. Fragment links scroll
in place, as always.

The inert sandbox is the right trade for a preview pane and the wrong one for a mockup
with any JavaScript in it, so the file toolbar carries **Open in ▾** - it hands the file
on screen to an application outside the dashboard, where the document is just a document
again and resolves its own relative assets.

**Browser** is the target this build ships. It is not `open <file>`: the platform's default
handler routes by file TYPE, which lands an `.html` mockup in your browser and lands
`routes.ts` in whatever editor claims `.ts`. The Files list holds every file in the
checkout, so a row that says "Browser" resolves the application you actually chose for the
web - on macOS the bundle LaunchServices hands `https` to, on Linux what
`xdg-settings` reports (falling back to `xdg-open`, which can no longer name the
application, and says so rather than guessing). The row names what it found, so you can see
*Browser · Chrome* before clicking.

- **What opens is what you are looking at.** Autosave is 750ms behind the keystroke and
  every target reads the file from disk, so a pending save is flushed and waited on first.
  If it cannot be written - offline, or a conflict with an edit made outside the dashboard -
  nothing opens and the toolbar says so, rather than quietly showing the previous version.
- **Files the editor cannot open still open here**, which is the point for images, PDFs and
  anything over the 2 MiB editor limit: the workspace says "binary files cannot be opened"
  and the browser shows them perfectly well.
- **What the browser then does with the file is the browser's call.** It renders what it
  knows - HTML, images, PDF, SVG, plain text - and *downloads* what it doesn't: Chrome puts
  a `.yml` or a `.ts` in your Downloads folder rather than displaying it. That is worth
  knowing before you reach for this on source, and it is the gap a future **Editor** target
  fills; nothing here second-guesses it with an extension allowlist, because which types a
  browser renders differs between browsers and changes under you.
- **Availability is answered by the daemon's host**, not by the browser you are reading the
  dashboard in - it is the daemon that launches the application. A target that cannot run
  there is greyed out with the reason attached ("not supported on win32 yet"), which is the
  difference between a broken button and a missing dependency.
- **Nothing about the checkout crosses HTTP.** The daemon launches a local application
  against a local path; it does not serve the bytes. Serving them would put
  checkout-controlled HTML on the daemon's own origin, where its scripts would reach every
  action route on the port.
- **Adding a target is a file and two entries.** `OPEN_TARGET_IDS` / `OPEN_TARGET_INFO`
  (`@shared/open-targets.ts`) say what a target is called and promises; an implementation
  under `src/server/open-targets/` says how to resolve and launch it. The menu is a fold
  over that list, so an editor or a JetBrains IDE needs no component, stylesheet or route
  change. Both records are `Record<OpenTargetId, …>`, so a declared target that nothing can
  launch does not compile.

## Publish a file as a shareable page

The file toolbar's **Publish** button, beside **Open in ▾**, shares the open file as a
hosted page - most often a scout report at `docs/reports/<slug>/report.html`. Mission
Control uploads nothing itself. The click sends the session one ordinary turn, through the
same one-turn path as the reply box, asking its agent to publish that exact file with the
agent's own tool. The toolbar confirms only that the request was sent: the conversation is
where the agent replies with the link, or says why it could not publish. Each confirmation
or refusal belongs to the file and session it was sent from: it is shown only while that
file is open and stays with it until dismissed or published again, so a request still in
flight when you move on, or publish a second file, never replaces another file's result.

- **Claude Code publishes a Claude artifact.** The prompt asks Claude to create a Claude
  artifact from the file at the open file's path, and not to edit, rewrite, reformat or
  copy it first. It names no tool: Claude picks whichever of its available tools creates a
  Claude artifact from a local file, which may be Claude Code's built-in `Artifact` tool or
  an artifacts MCP server's publish-from-file tool. It asks for a tool that reads the file
  from its path rather than one that takes the page's text as an argument, and forbids
  pasting, retyping or copying the content, so the page on claude.ai is the file on disk.
  A new artifact is private to you until you share it from its page header. Artifacts need
  a Pro, Max, Team or Enterprise plan, a claude.ai sign-in rather than an API key, and the
  Anthropic API rather than Bedrock or Vertex. The Agent SDK has the built-in tool off by
  default, so Mission Control launches embedded sessions with `CLAUDE_CODE_ARTIFACT=1`
  unless you set that variable yourself; `enableArtifact: false` in your Claude Code
  settings still turns that tool off. Only when the session has no way at all to create a
  Claude artifact does the prompt ask Claude to say so and stop rather than publish
  something else.
- **Codex and Pi cannot publish.** The button is drawn disabled with the reason. OpenAI's
  nearest equivalent, Sites, is managed only from ChatGPT on the web or the desktop app, and
  a Sites deploy may change a project to make it deployable.
- **Only the tool's source types.** Claude publishes `.html`, `.htm` and `.md`; any other
  file shows the button disabled with that list.
- **Unsaved edits are not published.** The button waits for the file to be saved, so what
  Claude reads is what you are looking at. A session that cannot take a turn - no pane, or
  driven by a workflow engine - shows the button disabled with that reason.
- **A published artifact is one page.** Relative links to files beside the report do not
  resolve on claude.ai, so a report that links to a CSV or screenshot publishes with those
  links dead.
- **Adding a harness is one capability entry.** `artifactPublishing` in
  `@shared/harness-capabilities.ts` carries either the label, the source types and the
  prompt, or the sentence that explains why the harness cannot publish. The toolbar reads
  only that entry.

## Conversation rendering

The Conversation is drawn as a **terminal stream** by default - prompt lines in, stdout out,
tool runs folded into one record, inside a frame with a live status line. It can instead be
drawn as a **chat log**. **Settings → Display → Conversation** sets the default for
every session, per machine; the **Conversation view** icon menu changes that one session for as long
as the tab is open - in the strip above the conversation on a card, and in the detail's tab
strip in Console and Board. Both renderings are the same panel over the
same transcript, so find, the Observed activity rail, scroll-back, attachments and the
reply box behave identically in either. See
[Reading a conversation as a terminal](sessions.md#reading-a-conversation-as-a-terminal).

## Background agents in a conversation

Under the default **Nested sub-cards** treatment, a session that launched sub-agents in the
background docks a **Background agents** tray above its reply box. The tray sits between the
conversation and the box, outside both, so it stays in view whatever the rail beside the log
is showing and wherever the log is scrolled. The tray is the conversation half of the
sub-agents that [hang beneath the board card](#layout-console-or-board-in-settings), and it
reads the same summary, so the two never disagree.

Under **Chip and popover** there is no tray: the same agents are listed on the rail's
**Agents** tab instead, from the same summary (see [Chip and popover](#chip-and-popover)).
The rest of this section describes the tray.

The header, **⑂ Background agents · 2 running · 1 done**, folds the list. Each row gives the
agent's state, type and description, how long it has run, how many tools it has used and the
last one. A finished agent stays listed, dimmed, until you send the session its next turn,
which folds it into an **N finished** line. A value the source did not report is left out
rather than drawn as zero. The list scrolls on its own past a few rows, so a full list of
twelve costs the log a band rather than the pane. Residents get the tray too: a resident is
an ordinary Agent SDK session in the same conversation panel.

**Jump to launch** on a row scrolls the log to the turn that launched that agent and flashes
it, the same way a row in the **Yours** rail does. The launch is found by the id of the tool
call that made it. Claude Code writes each tool call as its own transcript record, so a launch
is usually one of several calls folded into one **executed** row; the jump lands on that row.
When the launch is older than the loaded part of the conversation, the tray loads older
messages until it finds the turn. If it reaches the start of the transcript without finding
it, the link reads **Launch not in transcript** and its tooltip says why. Every agent has the
link, and it only ever lands on a launch it can identify. When the source did not name the
launching call, the dashboard asks the daemon which **Agent** call the transcript records as
launching this agent: Claude Code writes the agent's id into that call's result when the agent
goes to the background. That result is written a moment after the agent appears, so a click in
that gap reads **Launch not in transcript**; click again once it is written and the link lands,
including in a conversation that was open while the agent launched. A description is never used: agents can share one, and a finished agent folded out
of the tray leaves its call behind, so a description could land on another agent's launch. An agent no call in the transcript is
recorded as launching reads **Launch not in transcript**. A search reads as far back as the
transcript goes; it stops early only if loading older messages fails or stops moving back through the file.

## Resident name with call sign

With **Resident names on cards** (`resident-card-names`) on, as it is by default, **Settings → Display →
Board card** offers the **Resident name with call sign** checkboxes. What they do to a resident's
card is described under [Finding a resident](residents.md#finding-a-resident). The section's
preview card follows the same voice rule as the Board: while voice can hear you it answers to the
call sign "Scout", so it redraws as you check a style, and it draws Expanding chip already
expanded, because a preview cannot be pointed at. While voice is not listening (off, muted or
unavailable) the preview keeps its own title and adds no name, as a real resident card does, and
with a style checked the setting says so. In **Drawer** placement the setting says it applies only
in Board and Console.

## Call sign on cards

**Settings → Display → Board card → Call sign** chooses how a session card shows the name voice
answers to while Always-on is listening or the Push-to-talk shortcut is held: **Subtitle line** (the default), **Trailing badge**,
**Leading chip**, **Edge tab** or **Off**. The card keeps the session's title in every style. It is
offered while the Voice addressing flag is on, and a second preview card redraws as you pick.
See [Call signs on cards](voice.md#call-signs-on-cards). The attention inbox does not follow this
choice: its rows and headers name the session and draw the call sign beside it in one fixed
layout, described in [Session names in the inbox](attention-and-alerts.md#session-names-in-the-inbox).

## Chip and popover

**Settings → Display → Board card → Background sub-agents** chooses how a session shows the
sub-agents it launched in the background, and the one choice switches the board card and the
conversation together. It has exactly two values. **Nested sub-cards**, the default for a new
install and for one upgrading with nothing stored, hangs the agents under the card and docks
the [Background agents tray](#background-agents-in-a-conversation) above the reply box. **Chip
and popover** keeps both surfaces at their own size:

- **On the card**, one chip joins the attention flags beside the pull request: **⑂ 3 agents**,
  with a status pip per agent in the board's own hues (running blue, done green, failed red,
  stopped grey). It reads **12+ agents** when a full list may have been cut short. Clicking it
  opens a **Background agents** popover over the board with the same rows the sub-cards draw,
  and does not open the session. Escape, a click outside it or the chip again closes it, and
  Escape hands focus back to the chip. The card gains no height and nothing hangs beneath it.
  A resident that needs you, standing in **Needs you** as a visitor card while the Residents
  drawer is closed, carries the same chip; under Nested sub-cards its agents hang beneath that
  card instead.
- **In the conversation**, the rail beside the log gains a third tab, **Agents 3**, beside
  **Activity** and **Yours**, and there is no tray. Each row gives the agent's state, type and
  description, how long it has run, its last tool and its tokens; a value the source did not
  report is left out, so a terminal-hook agent reads its elapsed time alone. With three tabs
  the head drops the count it prints for Activity and Yours, because the three need the
  rail's width; the folded strip still counts whichever tab is up.

The Agents tab exists only while the session has background agents to list, exactly as the
tray does. Switching to **Nested sub-cards** while the rail is on Agents puts it back on
Activity. Either way, a session with no background agents looks exactly as it did before. The
panel's preview card carries sample agents, so switching the radio redraws its sub-cards or its
chip before you leave Settings. The choice applies to every card and the open conversation at
once, with no reload, and is stored through the daemon like every Display preference; an
unknown stored value reads as Nested sub-cards.

## Skins

**Settings → Display → Appearance → Skin** chooses how the whole dashboard is painted. Each
tile shows a small preview in that skin's own colours. Picking one repaints everything at
once, including the dashboard behind the settings page, with no Save button and no reload.
The choice persists per machine, not per browser, and the next load paints in
it from the first frame, in any browser or desktop window, because the daemon serves the page
with the skin already applied. The desktop app opens in the skin's background, including its
"Starting Mission Control" page, so a light skin opens without a dark flash. That holds even
when the skin was chosen in a browser tab and the desktop app has never run.

| Skin | Scheme | What it is |
|------|--------|-----------|
| **Default** | dark | The original dark theme: graphite surfaces and bright state colours. It stays the default for every install. |
| **Daylight** | light | A clean, neutral light theme for bright rooms and daytime work. Its state colours are deepened so each still reads on white. |
| **Paper** | light | Warm cream and ink, tuned for long reading. Headings, card titles and the Line's stage names are set in a serif. |
| **Blueprint** | dark | An engineering drawing: deep cobalt surfaces with a faint 20px drafting grid behind the panels, crisp light linework, and headings in upper-case monospace. |
| **Neon Dusk** | dark | A late-night synth palette: violet surfaces on a violet-to-indigo backdrop, and a magenta glow on the board's keyboard cursor, on a session tile or Line stage that needs you, and on a focused text field. Some tiles keep what they already draw in place of it: a resident's tile its own marker glow, selected or not; an expanded workflow tile that needs you its ring; and the tile a drag is aimed at its drop highlight. The Dispatch button is a magenta-to-cyan gradient. Foreman, cost and held sessions read magenta. |
| **Orca Dark** | dark | Quiet achromatic dark chrome after Orca IDE: near-black canvas, neutral grey panels and hairlines on a flat backdrop, and a light monochrome primary button. Colour is kept for session state. |
| **Orca Light** | light | The same quiet chrome in light: white surfaces on a light grey frame, crisp grey hairlines, and an ink-black primary button. Its state colours are deepened so each still reads on white. |

A skin is CSS only. It changes how the dashboard looks, never what it shows: no skin adds,
hides or reorders a control, and every session-state colour keeps its meaning. A skin never
changes a size, a padding or a line height either, so the fixed chrome - the top bar, the Line
and the Dispatch button - keeps Default's geometry exactly in every skin. A skin that changes
the face of titles can still reflow the text inside them: Blueprint's monospace is wider than
the default face, so a long backlog card title can wrap onto one more line and make that card
taller. Agent brand
colours and repository colours are the same in every skin. The OS light or dark setting is
not followed; a skin is always an explicit choice. A skin chosen in one browser tab reaches
another open tab on its next reload. Every skin's text and state colours meet WCAG contrast
on the surfaces they are drawn on; [Adding a skin](agent-guides/change-contracts.md#adding-a-skin)
states the contract.

Every skin shares the same controls. Buttons, fields, dropdowns, context menus, tooltips,
toasts and dialogs use neutral hairline borders and a neutral hover wash, and floating
surfaces sit on one soft shadow. Each skin paints them in its own palette. The primary button
takes its skin's primary colour: blue in Default, Daylight, Paper, Blueprint and Neon Dusk, and
monochrome in the two Orca skins. Text is set in Geist, which ships with the dashboard, so it
renders offline without requesting a font.

## Message formatting

Agents write markdown, so the transcript renders it: headings, lists, tables, and fenced
code blocks with syntax highlighting drawn from the dashboard's own palette. The same
renderer draws shared plans and Foreman's briefs, so a fence looks the same wherever you
read it.

**Settings → Display → Format messages** turns it off, and the choice persists per
machine. Off shows the literal text an agent emitted, backticks and all - useful when
you're checking exactly what was said before pasting it somewhere that isn't a markdown
renderer. Formatting is display-only either way: it never changes what the agent wrote or
what gets sent when you reply, and copying a code block still yields exactly the
characters inside the fence.

Two deliberate limits. A fence with **no language tag is left uncoloured** rather than
guessed at - agents emit plenty of fences that aren't code (log tails, file trees, error
dumps), and a confident wrong guess reads worse than no colour. And **single newlines stay
line breaks** in chat turns, which is what the transcript did before it parsed markdown,
so no existing message reflows into a run-on paragraph.

Links in a formatted transcript that resolve inside that session's checkout open in the
same session's Files workspace. Console and Board reveal their integrated Files tab.
Checkout-relative links and absolute paths beneath the
checkout are accepted, including optional line and column suffixes. External links keep
their normal browser behavior, and resolved paths outside the checkout never open. HTML,
Markdown, and browser image formats (APNG, AVIF, BMP, GIF, ICO, JPEG, PNG, SVG, and WebP) open
in Preview by default, while other file types open in the editor - so a generated page or image
a session links to is read as its rendered output, and source is read as source. Inside a
previewed HTML page, a link relative to the page opens that checkout file, and so does a
`#checkout:<path>` fragment, the form a managed plan's HTML uses for checkout files. Raster images are
read only; SVG keeps its source Editor alongside Preview. The
Preview and Editor buttons publish which of the two is showing as their pressed state, so the
view a file landed in is legible to a screen reader and not only to the eye. While the integrated
Files tab is open, press <kbd>p</kbd> for Preview or <kbd>e</kbd> for Editor. These fixed,
tab-local shortcuts may overlap actions on other surfaces, and they stand down while you are
typing or while an overlay is open. HTML preview
remains inert: its document renders immediately, then a bounded set of checkout-local
stylesheets is inlined through the contained file reader without granting the sandbox scripts
or network access. A slow stylesheet read therefore delays styling, not the document itself.

A turn that **presents** an HTML page or a browser image also previews it inline, in a card at
the foot of the turn. Presenting means the path stands on its own line, alone or after a short
label of letters and spaces and a colon (`Report: docs/reports/x/report.html`,
`Mockup: docs/mockups/x/screen.png`), or is the destination of a Markdown link. A path mentioned
mid-sentence stays an ordinary link, and a turn previews at most three files. The card reserves
a fixed 420px, arrives expanded, and remembers a collapse while the tab stays open. A page
renders in the same sandbox as Files; an image is scaled down to fit and never enlarged.
**Refresh** re-reads the file, **View** opens it in Files, and **Comment** opens it in Files with
comment mode on. Comment is offered for pages only, because an image has no lines to comment on.
A file that has gone, is over 5 MiB, or cannot be decoded says so in the card instead of drawing
nothing.

The checkout listing behind these links and previews is read when the conversation opens and
again whenever a new message lands while the session is between turns, so a file the agent writes
while you watch is linked and previewed in the turn that names it. A turn that is still running
reads it once more when one of its recent messages names an HTML page or image the listing does
not hold yet. That covers an agent that presents mock-ups and then waits on a `request_input`
question about them: the previews appear while the question is open, not after it is answered.
The same listing links checkout paths named in a `request_input` question's text, and in the plan
body of a `request_plan_decisions` or plan review, so the review card opens each option or mock-up
in Files and leaves the question pending. A link is claimed only when its whole href names a
listed file. `docs/mockups/x.html`, `./docs/mockups/x.html`, `docs/mockups/x.html#section` and
`docs/plan.md:12` (which also opens at line 12) all name the same kind of file. A web link still opens in a new tab, an
`#anchor` stays an anchor, and a path the listing does not hold stays plain text. The listing holds the
checkout's tracked and untracked files, leaving out what git ignores, with one exception. HTML
pages and browser images that git ignores under `docs/mockups/` are listed anyway, because that
is where the [Mockups skill](skills-and-settings.md#skills-every-session-mixed-reload-behavior)
keeps mock-ups git-ignored so they are never committed. The exception covers only those two
formats: an ignored `.env` or other file there, or anything under a dot-named folder, stays out
of the list. A file under `docs/mockups/` that git does not ignore is listed like any other
checkout file.

The boundary beside the Files list is draggable, so a long document can take space back from
the list or a deeply nested checkout can give the list more room. The Diff tab uses the same
divider between Changed files and the selected patch. Focus either divider and use the Left or
Right arrow for a precise adjustment; hold Shift for a larger step. Double-click restores that
viewer's default split.

### Find in a document

Press <kbd>⌘F</kbd> (or <kbd>Ctrl+F</kbd>) while a document is open in the Files workspace and a
find bar appears over it. Type to see the match count, step with <kbd>Enter</kbd> and
<kbd>Shift+Enter</kbd> - wrapping at both ends - toggle case with **Aa**, and close with
<kbd>Esc</kbd>. Reopening keeps the last query, selected, so typing replaces it. The chord works
in the integrated Files tab and in the extracted Files window, and it never switches the detail
to Conversation: while a document is on screen, the workspace owns it.

It is the same find in **Markdown preview** and in the **Editor**: one query and one case flag,
surviving the Preview/Editor toggle, with your place carried across by source line. **The count
is per surface**, because the two surfaces show different strings. A markdown document's rendered
text has fewer occurrences than its source - a query matching only the destination of
`[label](matching-url)` counts one in the Editor and none in Preview - and both numbers are
correct for what their surface shows. A Preview claiming that match would be offering one it
cannot highlight or step to.

<kbd>F3</kbd> and <kbd>⌘G</kbd> mean find-next and find-previous, and their shifted pairs step
backwards - on every surface, including a rendered preview that mounts no editor at all.

In the Editor this find replaces CodeMirror's own search panel outright, so the app has exactly
one find rather than a second one with different chrome and a different count.
The Persona, Session action and Foreman profile editors are unaffected: they have no find session
of their own, so they keep CodeMirror's panel.

An **HTML preview** is a sandboxed document this app cannot read into, so find there is answered
by the preview itself. A hash-pinned bridge inside the frame marks each match where it sits,
reports how many it painted, and steps between them, so the number in the bar is the number of
things highlighted - and only text a reader can actually see is counted. A word in the page
title, in an attribute, in a stylesheet or script, or in a hidden subtree is not a match,
because none of them is on screen.

**On screen is the test, not the subtree it sits in.** `visibility` inherits, so a paragraph
inside a `visibility: hidden` block can set `visibility: visible` and be perfectly readable -
and that paragraph's words are matches, while the hidden text around it is not, in the same
subtree. `display: none` has no such exception: nothing inside it is laid out, so nothing inside
it can be found. Matches split by inline markup are one match; matches separated by a line break
or a hidden gap are not joined across it, because the reader sees a break there.

<kbd>⌘F</kbd> works with the caret inside the preview too - the frame cancels the keystroke and
hands it out - and <kbd>Esc</kbd> in there closes find before it hands focus back to the file
list.

Where a browser cannot register those highlights at all, the bar falls back to the older
behaviour and says so: matches are found over the file's source and the block containing the
current match is revealed and outlined, with the bar reading **by block**. That phrase is exact -
the ring is over the blocks this app can reach, so two occurrences on one source line count once,
because a reveal told only a line cannot tell them apart. The Editor, which shows the source
itself, still counts both.

### Comment on a line

**Comment** in the Files toolbar turns on comment mode (<kbd>m</kbd>, in the integrated tab)
for any file with source to read. With it on, clicking a line number - or a block of the
rendered preview - opens a box under that line. An image has no lines and shows the control
switched off with that as the reason. It stays focusable, so the reason is reachable from the
keyboard as well as on hover.

**This works in Preview as well as in the Editor.** A comment names a line and quotes it, but
turning the control on over a rendered Markdown or HTML document takes nothing away and shrinks
nothing: the document keeps the whole pane, you point at the block you have something to say
about, and the box **docks over the preview** at the line that block was written on, carrying
the range and the source it quotes in its own header. You stay in Preview; **Preview** stays the
pressed view; <kbd>e</kbd> is one key away if you meant to edit. On a phone-width window the box
spans the foot of the pane instead of floating in its corner.

The box is not a modal. It does not cover the app, it does not trap focus, and it does not stand
the session shortcuts down - you are meant to keep reading the document while you write about
it. In the **Editor** it opens where it always has, in the document under the line you clicked.

What you write is saved from the first keystroke as a *draft* - it is a real row in the
daemon's state, not a string in the browser tab, so closing the file, reloading the page, or
closing the extracted Files window does not lose it. **Send** delivers it to the session's
agent, or queues it behind the comments already going (see
[Comments go to the agent as you send them](#comments-go-to-the-agent-as-you-send-them)), and
it stays in the file as a marker.

**A comment has to quote something, so a blank line borrows the nearest line that speaks.**
Clicking one quotes a range rather than the empty line alone: down to the next line with text
on it, or - when the blank line is last, with nothing below - up to the line above. The panel
names the range it took, so you can see what you are commenting on before you write.

The marker goes on the range's **first** line. Reaching down, that is still the blank line you
clicked, and the marker sits there. Reaching up, from a blank line at the end of the file, the
range starts above and the marker sits on that line instead - one line up from the click.

A file of nothing but blank lines has nothing to anchor to at all, and says so instead of
writing a comment that could never point anywhere.

A marker is a small button at the end of the line it is about, and its accessible name says
which comment it is, which line it is on and what state it is in - queued, answered, moved, or
resolved, and how many replies it carries. (At the end of the line rather than in the gutter
because CodeMirror hides both its gutters from assistive technology, which is right for line
numbers and would have made this control unreachable.) Clicking one expands the thread: the
original comment, every reply in time order, and a box to add another. A line carrying more
than one thread steps through them on each click, and closes on the last. <kbd>Esc</kbd> closes
the panel, and <kbd>⌘</kbd><kbd>Enter</kbd> submits from either box.

**Comments** in the toolbar opens the file's comment index as a side rail. It lists every
thread on the selected file in source order, including resolved threads, with its location,
state, message count, and most recent text. Selecting a row expands that thread and centers
its anchor in the current reader: the rendered block in Preview and the source line in Editor.
The rail is navigation rather than the review queue, so a thread remains findable after it is
sent, answered, or resolved.

The file list marks every file that carries comments, so a thread is findable before you open
its file. The mark is a speech bubble with the same count as that file's **Comments** button.
It is amber while an agent answer on the file is unread, blue while any thread is open, and
dimmed once every thread on the file is resolved. Its accessible name says the same in words,
for example "2 comments, 1 unread reply", and reads as part of the file's row. Opening the
thread is what clears the amber, here and in the Diff tab alike.

**Resolve** closes a thread, and only a person ever does - a thread does not close itself and
an agent cannot close one. Closed threads stop being drawn inline, but remain in the
**Comments** rail. Selecting one brings its marker and thread back into the file, where it
offers **Reopen**. **Resolved** still controls whether all closed markers are drawn together;
it appears only while comment mode is on and the file has at least one closed thread.

**In Preview, point at what you are reading.** With comment mode on, hovering a block of the
rendered document outlines it, and the block you land on is the innermost one under the pointer -
so a paragraph inside a quote is one target, not three.

- In **Markdown Preview** - a paragraph, heading, table, list, code block or Mermaid diagram -
  a small **+** appears in the margin beside it. Its name says which lines it covers ("Comment
  on lines 7 to 9").
- In **HTML Preview** the block itself is the target: click anywhere in it. What counts as a
  block is whatever the browser laid out as one - a paragraph, a table cell, a form, a
  fieldset, an address, an open dialog, and equally a `span` the document styled into a block.
  A diagram is one target rather than each of its strokes, and anything hidden is not a target
  at all. A link inside a block you are commenting on does not navigate while comment mode is
  on.

Either way it opens the same box, docked over the preview, at the line that block was written
on - and the comment anchors to **source lines** and quotes **source text**,
because that is what the agent is being sent and what a later edit is checked against. A block
anchor quotes the whole block, so what you see in the composer is the paragraph or the table as
it is written in the file, markup and all.

Two things follow from a rendered document being a render:

- **A comment on a rendered block covers the whole block.** The marker lands on its first line,
  and the Editor shows it there.
- **An HTML block can be refused.** The preview is a sandboxed frame the dashboard cannot
  read into, so a click is resolved against the file on disk. If the agent has rewritten the file
  under a render still on screen, that block no longer exists to point at, and the refusal says
  so and offers **Refresh**, which re-reads the selected file and reloads its preview in place. It
  never guesses at a nearby line. Repeated wording and duplicate headings are not a problem at all
  - blocks are matched by position, never by text.

The Files toolbar responds to the width of the file pane itself. As that pane narrows, the path
ellipsizes further, metadata and shortcut hints step out, and control spacing tightens. The
Preview and Editor switch remains whole, and the other file actions remain visible rather than
overlapping it.

**A rendered document can reopen the thread already anchored to a block.** Markers remain an
Editor surface because an HTML preview is a sandboxed frame the dashboard cannot draw into, but
the **Comments** rail supplies the file-local index beside Preview. Point at a block that already
has a thread and that thread opens in the dock for a reply or **Reopen**; it never files a second
thread. **Review (N)** remains the session-wide outbox across files and opens the thread you pick.

The exception is a comment you started and never submitted. A **draft** is not an existing
comment - it is your composer with half a sentence in it, and the review queue does not list one
- so pointing at its block reopens it with what you wrote still in it.

#### Comment from the Diff tab

The bar naming the file you are reading in the **Diff** tab carries the same comment controls
as the Files toolbar, in the same order and with the same names: **Comment** (<kbd>m</kbd> while
the diff reader owns focus), **Comments (N)**, **Review (N)** and, in comment mode, **Resolved**.
They are one shared control, so they cannot drift apart. That bar stays put above the diff
while its lines scroll, as the Files toolbar does, so **Comment**, **Comments** and **Open in
Files** are in reach at the bottom of a long file as well as at the top. With it on, the new-side line number of
every line that is in the working-tree file becomes a button; click one and the same box opens
in a row directly under that line. Everything after that is the Files tab's: the draft is saved
from the first keystroke, **Send** delivers it or queues it, <kbd>Esc</kbd> discards it, and the
thread is the same row the Files tab draws. It anchors to the same Files-relative path, the same
working-tree line and the same quoted text, so a comment written on a diff line shows as a
marker on that line in the Files editor, and one written in Files shows in the diff whenever
its line is part of a hunk. A marker in the diff expands the thread for a reply, **Resolve** or
**Reopen**, and **Resolved** draws closed threads while comment mode is on. Comment mode stays
on as you move between changed files, and is off again after a reload, as it is in Files.

Only lines that exist in the working tree take a comment. A deleted line is text that is gone,
and a hunk header belongs to git, so neither gets a button. The diff is a snapshot from when the
tab loaded, so clicking a line re-reads the file first and the comment anchors to the file as it
is on disk now. If the agent has rewritten that line since, the click says so instead of opening
the box, and the line stops being clickable until you reload the diff. There is no Preview here;
a diff is source, so every comment made from it is a line comment.

Diff loading runs independent Git reads together and reads untracked files in batches of
at most eight. The list keeps Git's file order, and each tab entry reads fresh checkout
contents. The existing patch-size and untracked-file limits still apply.

The control says why when a file takes no comment, and stays focusable so the reason is
reachable from the keyboard: a **single-commit** diff (its new side is that commit, not the
working tree a comment anchors to), a **deleted** file, a **binary** file, and a file the Files
tab cannot open because it is **outside the session's working directory**. **Comments** says
why in the same cases, since none of those files has a working-tree path to list threads for.

The **Changed files** list carries the Files list's comment mark beside each file that has
threads, with the same count and colours, so you can see which files carry comments and which
answers you have not read yet without opening each one. A single-commit diff marks nothing,
for the same reason it takes no comment.

**Comments** opens the file's comment index beside the diff. It is the Files tab's rail: every
thread on the file, resolved ones included, with its location, state, message count and latest
text. Selecting a row expands that thread and scrolls its line into view. A thread can sit on a
line the diff does not show, for example one written in the Files tab on a line the change never
touched. That thread opens in a panel pinned above the diff that names the line, with the full
conversation, **Reply**, **Resolve** and **Reopen**. You can read and answer the agent's reply
without leaving the Diff tab. The index stays open as you move between changed files, as comment
mode does.

**Review (N)** opens the session's review queue below the diff. It is the same queue as in the
Files tab, with the same reorder, rewrite, drop, **Pause** and **Resume**. Opening a comment from
it selects that comment's file in the diff and opens the thread there. A comment on a file this
diff does not contain opens that file in the Files tab instead, even while another comment is
out with the agent.

### Comments go to the agent as you send them

**Send** in the comment box delivers the comment. There is no separate step to start a review:
if nothing is out with the agent, the comment goes as its own turn straight away; otherwise it
waits in the queue behind the comments ahead of it and goes in its turn. The line under the box
says which before you press it - "Goes to the agent now", "Waits behind 2 comments", that it
waits for a message you already sent in the conversation, that it goes when the agent is next
free because the agent is busy, or that delivery is paused or the session cannot take messages. A reply on a thread the agent has
already answered goes back to the agent the same way.

The next comment goes when the agent has finished with the one before it - a reply, or, failing
that, the session settling idle for long enough that it has clearly moved on. One comment is
ever outstanding, and that is the whole design: you see each answer before the next comment
goes. When the queue runs dry it simply waits for your next comment.

**Review (N)** in the Files toolbar, or in the Diff tab's file bar, opens the queue: every comment this session holds, in the
order it will be delivered, across every file. A dot on the button means a comment is out with
the agent. The panel does not open itself when a comment goes, so it never covers the file while
you are writing the next one; it opens on its own only when delivery stops for a reason that
needs you.

Each comment arrives carrying its file, its line range, the text it quotes, and **how many more
are queued behind it**. That last part is not decoration. An agent told "review comment 3; 9
more queued behind it, answer this one only" does not restructure the whole document on comment
three, which is the one thing a single batched message does better and the only thing this
design has to buy back. The comment at the end of the queue says more may still follow, because
you may still be writing one.

**The queue stays yours while it drains.** Reorder it with the arrows, rewrite a comment that
has not gone yet, drop one, or **Pause** to hold everything still waiting. Pause is offered once
delivery has started, so the first comment you send always goes: pause after it to write
several more and release them together with **Resume**. Pause takes effect after the comment
currently out with the agent resolves; nothing already sent is recalled, because the agent has
read it. That comment still finishes on its own - a pause stops the queue, it does not freeze
the one turn already in flight - and comments you send while paused wait until you press
**Resume**.

While a comment is out with the agent, the Files tab does not move you to it if you have a
comment box open: it never takes you away from a comment you are writing.

"One comment outstanding" is really one turn in the session's *whole* outbox, not one review
comment. Type an ordinary message into the conversation mid-review and the next comment waits
behind it rather than joining it in the queue. Nothing is asked of you: it goes as soon as your
message has been delivered. The exception is a message Mission Control could not confirm - that
one waits for you, so the review pauses and says where to go rather than sitting silently.

Those three controls are offered on a queued comment and never on the one in flight - its bytes
are already committed, so the daemon refuses all three there rather than pretend otherwise.

**A comment whose quoted text the agent has since deleted is held rather than sent, and says
why.** Before each send, every unsent comment is re-anchored against the file as it now stands.
A comment whose text merely moved goes silently, at its new line. One whose text is gone is held
at the head, the review pauses, and the reason names the comment and the file. **Drop it and
comment again on the text that is actually there** - that is the way past. Note what does not
work, because the queue offers it: **Edit** rewrites what a comment *says*, not the text it
*quotes*, so editing a held comment leaves it held. A comment's quoted text is fixed when you
write it.

The warning itself has a **Dismiss** control. Dismissing it clears the explanation across open
Files surfaces, but leaves the review paused and the comment queued. It does not stand in for
**Drop** or **Resume**. If you later resume while the quote is still missing, the new check
holds the comment and shows the warning again.

**Resume** is not a way past either. It re-runs the check against the file as it stands, so a
comment whose quote is still missing is held again with the same reason. That is deliberate:
the quote is the only thing telling the agent which text a comment is about, so a comment
quoting text that is not in the file is one the agent cannot act on, and sending it anyway
would be worse than holding it. Resume does clear the hold when the quote has come back - if
the agent restored the text, or you put it back yourself, the comment simply goes.

A comment further down the queue is marked *moved* in place and you meet it when it reaches the
head.

**A reply in a thread the agent has already seen is never held for its quote.** The hold is for
a comment the agent has not read yet. Once a thread has reached the agent, its quote usually
stops resolving *because* the agent rewrote that text in answer, and the agent knows what it
changed. So a follow-up still goes, marked *moved*, and it reaches the agent with a line saying
the quoted text is what the thread started on and is no longer in the file, or that the file has
left the checkout. Keep replying in the same thread for as long as the iteration takes.

**The open file follows the file on disk.** While a file is open in the Files tab it is
re-checked every couple of seconds, and at once when the agent answers one of its threads, so an
agent's edit re-renders in Preview or the Editor without leaving the file and coming back. A
check that finds nothing new sends no text. An Editor buffer holding your own unsaved edits is
never replaced; a newer file on disk still reaches you as the ordinary save conflict.

The review also pauses when the session cannot take a message at all, when the file a comment
the agent has not seen yet is anchored to has left the checkout (a follow-up in a thread the agent
has already seen still goes, as described above), and when Mission Control could not confirm a
comment reached the agent - that last one is the ordinary **Retry** and **Mark sent** pair in the
conversation, and choosing either on *that comment's* turn resumes the review. Resolving some
other message you had queued does not, and neither lifts a pause you pressed yourself.

Nothing here lives in the browser. A daemon restart mid-review resumes rather than re-sends: a
comment that was in flight when the daemon went down surfaces as a paused review awaiting one
confirmation, rather than being recorded as delivered when it may never have been read. Comments
left queued from before sending delivered on its own are sent once the daemon has found the
session again.

**The agent answers in the thread, on the line, live.** Each comment arrives naming the id it
was delivered with - `MC-a41f.2`, the comment's handle plus which delivery of it this is - and
the agent answers by quoting that id back through Mission Control's `respond_to_file_comments`
tool. The answer appears in that comment's thread without a refresh, in the integrated Files
tab and the extracted Files window alike, and it is what releases the next comment. The queue
stops advancing on an inference that the session has gone quiet and starts advancing on a real
completion.

The **Files** tab raises a pip when an answer lands, counting replies nobody has read yet -
not how many comments are still queued, which is your own work. Expanding the thread clears it,
in both windows.

The trailing `.2` is what makes a reply answer a *turn* rather than a thread, and it matters
because a thread can go out more than once - it times out, you follow up, it goes round again.
A reply quoting an earlier delivery is still filed on the thread, because it is a real answer
and losing it would lose the agent's work, but it advances nothing: a comment you have already
followed up on keeps its place in the queue and the follow-up is still delivered.

An agent can also say it **acted** on a comment rather than only answering it. That marks the
thread as handled and never closes it - only you resolve a comment.

**A session with no such tool still works, and is not told to call one.** Mission Control's
tools reach sessions the dashboard launched and sessions on a machine where the integration is
installed; a session you started yourself without it has none, and neither does one whose
built MCP bundle is too old to publish the tool. Each comment is checked against that bundle
before it goes out, so a session that cannot call it is asked to quote the comment's id back in
its next turn instead - an instruction naming a tool that is not there is one an agent follows
into silence.

The id is then the fallback: an answer that opens by quoting it is filed into that thread out
of the conversation when the comment's window closes. It is less precise in one specific way -
free text recovers which comment was answered but not reliably which delivery - so a recovered
answer is filed and the queue advances on the ordinary idle signal instead. What cannot be
established either way is whether a particular running process registered the server; that is a
property of a process Mission Control did not necessarily start, which is why the fallback
covers a session that simply ignores the tool exactly as it covers one that never had it.

**Opening a file at a line works now.** A `path:line` link from a conversation, a diff, or a
review finding scrolls the editor to that line rather than opening the file at the top, and the
walkthrough uses the same route to take you to each comment as it goes out. It follows comments
that go out while the Files tab is open. A comment that was already out when you opened the tab
does not pull you off the file you opened it on, whether you came from a link, **Open in Files**
or the Diff tab's review queue.

**A file can be opened read only.** One door asks for it: **Open** on a file a repository-files
shaper reads, in the task context review dialog (see [Task shaping](task-shaping.md#on-the-session)).
The file opens in Files as any other does, but its header reads **Read only** and the editor takes
no edits, even though the file is editable on disk. The request is the window's own and lasts for
that file until you open the same path another way - the Files list, a conversation link or a diff -
which is a normal open and makes it editable again. A file that already holds unsaved edits is never
switched to read only: it opens as it is, so no edit is hidden. Nothing about the session files
routes changes, and the file's own editability on the server is untouched.

Markdown in the Files **Preview** has one additional capability: a fenced block tagged exactly
`mermaid` renders automatically as a local diagram. Each diagram runs in its own opaque,
no-network sandbox and exposes a numbered accessible name. A malformed block reports its error
beside readable source without hiding the rest of the file. Blocks over 50,000 characters and
blocks after the first 32 in one document stay as source with a limit notice. **Editor** always
shows and saves the exact Markdown, including every fence, and returning to Preview renders the
latest buffer. Untagged fences, every other language tag, and Mermaid fences in conversations,
shared plans, Foreman briefs, Personas, workflow actions, and reports remain code. Rendering uses
the bundled Mermaid package only; it sends no source or labels to a remote service. External image
and active-link constructs are rejected before rendering and remain readable through the block's
source fallback.

**The Diff tab has the same door.** The bar naming the file you are reading carries an
**Open in Files** action, on every file, which opens that file in the Files tab beside it -
the same route, the same containment rules. Press <kbd>l</kbd> while the diff reader owns
focus to take that action without leaving the keyboard. The binding is customizable and its
resolved key is printed on the button. Two files it will not open, and it says which rather
than failing on the click: a **deleted** file, which has no copy left in the checkout to read,
and a file **outside the session's working directory**. The second is possible because the
two readers measure paths from different places - git writes them relative to the repository
root, while the Files tab lists the working directory it was opened in - so a session started
in a subdirectory can see changed files that its Files tab has no route to.
The path is rebased through the repository root rather than handed over as written, which is
what keeps a shared relative path like `src/index.ts` from opening the wrong file, and it is
used exactly as git wrote it, so a file named `notes:12` opens as itself rather than as
`notes`.

That second refusal is a decision rather than a gap. Making those files openable means
rooting the Files workspace at the repository root, which would widen the daemon's read and
write containment from the working-directory subtree to the whole repository for every
session - a larger and more security-relevant change than the affordance it serves. Every
dispatched session works in a worktree, whose root **is** the repository root, so nothing is
refused there.

**Paths the agent merely typed are links too.** Markdown gives an agent no way to say
"this word is a file" other than writing a link, and agents don't - they write
`docs/plans/x/plan.md` bare in a sentence or in backticks, because that is how it reads in
a terminal. Those open the same Files workspace, on the same click, with the same
containment rules; a `:line` or `:line:column` suffix rides along, and `./x` resolves like
`x`. They wear the colour of the text around them and pick up an underline under the
pointer, so a paragraph naming six files still reads as a paragraph.

A path becomes a link **only if this session's checkout actually has that file**, and that
membership is the whole test - not what the name looks like. Every file the Files tab
lists is reachable, with no excluded extension and no excluded shape, so `Makefile`,
`.env`, `gradlew` and `docs/My Plan.md` link exactly like `src/App.tsx` does, while a word
that is merely path-shaped does not. The set of files is the same one the Files tab shows
you (`git ls-files`, tracked plus untracked, capped at 10,000 entries), so a path the tab
cannot show you is never offered as one you can open.

Matching runs on whole words: a name is never linked inside a longer one, and where
several listed files could match at the same spot the longest wins, so a name is never
linked as a fragment of the one that was written.

There is no minimum length either, and the consequence is worth knowing before it
surprises you: in the rare checkout that contains a **one-character** file, the English
article "a" links too, because it is the relative path to that file. Every one of those
links is correct - it opens a file that is really there - and the alternative was a file
the Files tab lists and the conversation beside it cannot reach.

Everything else stays the text the agent wrote: anything outside the checkout, and the
contents of fenced code blocks - a diff or a file tree is left as a code block rather than
turned into a wall of links. Paths in a session with no working directory, and in every
surface with no session behind it (shared plans, Foreman briefs, the Markdown file
preview), are left alone for the same reason: there is nothing there to open them in.

**How often the checkout gets listed.** The path links and the written-link resolver share
one listing request per session, so those two can never disagree about what exists. The
Files tab is not on that shared request: opening it lists the checkout itself and publishes
the result into the same index, which keeps the answers in step without making it one
request - open a session's conversation and then its Files tab and the daemon is asked
twice. Refreshing the file list invalidates the cached listing so the next reader re-lists,
and the previous one stays in force until the new one lands, rather than un-linking the
open transcript while it is in flight.

The original pull request includes the end-to-end capture of this click flow.

### Copy button on code blocks

With **Copy button on code blocks** (`code-block-copy`, on by default under **Settings > Feature
flags > Advanced**), every fenced code block in the conversation, in plans (the review card and the
managed plan reader) and in reports (the report card and the document reader) carries an icon-only
**Copy** button in its top-right corner. It is always visible and has the tooltip "Copy". Inline
code never gets one, and neither does the Files preview, which is for reading a file as it is.

The button copies the block's text exactly as shown, with no prompt stripping and no trimming
beyond what the fence yields. It writes through the same clipboard helper as the other copy
controls, so it works in the desktop app. On success the icon becomes a check mark with
"Copied" for the app-wide hold; on failure the error sentence appears beside the button. Off,
the blocks are what they were. `Markdown` takes an opt-in `copyButton` prop and reads the flag
itself, so a surface can only show the button by passing the prop. Covered by
`test/markdown-code-copy.test.ts` and `e2e/specs/code-block-copy.spec.ts`.

### Cost dashboard (preview)

**Settings > Cost** opens on a dashboard while the `cost-dashboard` preview is on. The filters sit
above everything they change, and the whole view is in the address, so Back leaves the page and a
reload or a copied link reopens the same figures. Figures stay on screen, dimmed, while newer ones
load. The trend can be read as a table, and its bars take the arrow keys. Colour marks the parts of
a pull request's cost and nothing else. Under the headline, each **Insights** card is one control:
select it to set the filters and the breakdown to what it is about. After a filter changes, a card
waits for its new figures before it can be selected. What each figure means is in
[Cost dashboard](sessions.md#cost-dashboard-preview).

## Tooltips

Every control in the dashboard says what it does on hover. Buttons, links, selects,
checkboxes, radios, disclosure rows, and the status chips whose text is clipped all carry a
tooltip; the ones bound to a shortcut name the key too, so the chord is learnable from the
control rather than only from the Keyboard panel.

They are one component (`src/web/components/Tooltip.tsx`) rather than the browser's `title`
attribute, which this replaced everywhere. `title` renders in OS chrome, so it was the one
surface in the app the theme could not reach; its delay is the platform's and not tunable;
and it never appears on keyboard focus, so half the fleet's controls described themselves
only to a mouse. The shared bubble matches the app's surface, border and shadow tokens,
opens on focus as well as hover, flips below the trigger near the top of the window, and
slides sideways to stay on screen at the edges - with its caret still pointing at the
control it belongs to.

Two details worth knowing:

- **Disabled controls keep their tooltip**, which is where it matters most - a dead Send
  says "No pane to send to" rather than leaving you to guess. Directly disabled triggers
  get a hover anchor; controls disabled by a fieldset put the hover target on their row.
  A bubble closes when its control turns disabled. When the control turns enabled under a
  bubble its disabled hover anchor opened, the bubble moves onto the enabled control and
  closes on the first pointer move outside it, so it is never stranded on screen. A control
  that turns enabled and takes focus keeps its own bubble.
- **Every label is also a real accessible description**, wired to its control with
  `aria-describedby`, so a screen reader reaches the same sentence a pointer does.

Free-text fields are deliberately left alone: they carry a visible label or placeholder
that is on screen the whole time, and repeating it on hover is noise. Anything you *act*
on has one, and `tooltip-coverage.test.ts` fails the build if a new control arrives
without one, or if a native `title` attribute creeps back in.

## Context menus

Right-click selected text, an external link, or an editable text field to open Mission
Control's context menu. A selection offers **Copy**. A link offers its visible text and URL as
separate copies when they differ, plus **Open link**. A text field offers **Cut** and **Copy**
when text is selected, and always offers **Paste** and **Paste as quote**. Clipboard writes use
the same fallback and confirmation as the app's visible Copy controls. If a browser refuses a
clipboard read, the menu keeps the field focused and points to <kbd>⌘</kbd><kbd>V</kbd>.

The same DOM menu is used in a browser tab and in the desktop app. In the desktop app,
**Open link** goes through the preload bridge and opens in the system browser instead of
navigating the Mission Control window. Hold <kbd>Shift</kbd> while right-clicking to ask the
browser for its native developer menu instead.

<kbd>⇧</kbd><kbd>F10</kbd> opens the menu beside the focused item, including from inside a text
field. A keyboard with a dedicated Menu key opens it too. Arrow keys move between rows,
<kbd>Enter</kbd> invokes one, and <kbd>Esc</kbd> closes the menu and restores focus. A pointer
right-click outside the current document selection clears that selection before resolving the
menu, so **Copy** never refers to text away from the pointer.

## Plugin pages

Preview, behind the `plugins` flag. A page an approved [plugin](plugins.md) adds is a full page beside Fleet, the
Library, Runs and Scouts. The page buttons gain one item after **Scouts**: the page's own name when there is one
page, or **Plugins**, which lists them, when there are more. A long name is cut short, and the item drops to its
icon with the others as the window narrows. **Settings > Display > Top bar** can minimize it. The palette finds
each page by its own name or its plugin's, and `#/plugins/<plugin>/<screen>` opens it.

The page follows your skin and live work with no reload. Shortcuts pressed inside it work as they do elsewhere,
except while you type in one of its text fields. While the palette, a dialog or another window of Mission Control
is on top, the page takes no keys or clicks.

| You see | It means |
| --- | --- |
| **Loading** and the page's name | The page has not said it is ready. After 10 seconds it counts as stopped |
| "`<plugin>` stopped responding" | It has not answered for 15 seconds. The desktop app offers **Try again**; a browser tab says to close it and open a new one. **Turn off** stops the plugin and keeps your approval |
| "Files changed." above the page | The plugin came from a folder whose files have changed. **Load changes** approves and loads them, in the desktop app. See [Updates](plugins.md#updates) |
| "This plugin is turned off." | An address or an open page of a plugin that is not running, with the way to **Settings > Plugins** |

Under each approved plugin, **Settings > Plugins** has **Recent activity**: what it changed, when, on what and what
came of it. When a plugin's [background work](plugins.md#background-work) has stopped, the same page says so, with
**Try again**.

### Plugin boards and conversation windows

Also behind the `plugins` flag. When a plugin that is on offers a board or a conversation window,
**Settings > Display > Theme & layout** lists it under **Layout**, beside the built-in ones. The two choices are
separate, and with neither chosen Board and Console are as they always were.
[Use a plugin's board or conversation window](plugins.md#use-a-plugins-board-or-conversation-window) has the
rules, and the notices shown when a chosen screen cannot be drawn.

- While a plugin's board has the keyboard, the arrow keys and <kbd>Enter</kbd> are its own. Keys that act on the
  selected session wait until a session is open, because the board shows no cursor of ours.
- <kbd>Esc</kbd> closes a plugin's conversation window, as it closes the built-in one.
- <kbd>Tab</kbd> from the session rail moves into a plugin's conversation window.
- A shortcut that needs the built-in conversation window opens the session there until you close it.

## Keyboard shortcuts

The dashboard is keyboard-driven - use the arrow keys to navigate Board, to walk
the Console rail or scroll its open reader, then act without reaching for the mouse. The table
names the layouts where a shortcut's target exists:

| Key | Action | Scope |
|-----|--------|-------|
| <kbd>↑</kbd> <kbd>↓</kbd> <kbd>←</kbd> <kbd>→</kbd> | In **Console** and the **Board** drill-in <kbd>↑</kbd>/<kbd>↓</kbd> walk the rail selection, or scroll the reader's active tab once you <kbd>Tab</kbd> into it (and move through files while its inline Diff reader is focused); along and across the columns in the **Board** overview. On **Scouts**, <kbd>↑</kbd>/<kbd>↓</kbd> open the adjacent report in the current results when focus is outside a text field, selector or the prompt trail. With nothing selected, the first arrow selects the first session | Anywhere |
| <kbd>Tab</kbd> | **Console & board drill-in:** step into the open detail and one tab right each press - Conversation → Work queue → Workflows → Diff → Files - clamping at the last rather than tabbing away. The reader takes a soft ring and <kbd>↑</kbd>/<kbd>↓</kbd> scroll whichever tab shows; <kbd>⇧</kbd><kbd>Tab</kbd> walks back, and from the conversation (or <kbd>Esc</kbd>) hands the keyboard to the rail | Open detail (Console or Board) |
| <kbd>Enter</kbd> | Open the selected session's detail. **Board** opens the drill-in; Console already shows the selected session. On a focused link or button Enter activates that instead, as it always does | Anywhere |
| <kbd>Esc</kbd> | Peel back exactly one layer per press - first close an open panel, dialog, or away digest, then leave a focused text box, hand a Console reader back to its rail, or leave the drill-in with the cursor still on it (**Board**), then deselect. In guided dispatch's Repo step, the first press closes the repo list and leaves the pass for the ordinary form; a second closes the modal | Anywhere |
| <kbd>Esc</kbd> | Leave the [authoring surface](library-and-line.md#getting-back-out-of-an-authoring-surface) for `#/library`, one layer per press: an open dialog closes itself, then a focused editor or field is left, then the page. An unsaved draft raises the same leave-with-unsaved-changes question the **← Library** row does | Library: a Persona, Action, Command or workflow |
| <kbd>f</kbd> | Open **Fleet** | Anywhere |
| <kbd>w</kbd> | Open the **Library** | Anywhere |
| <kbd>r</kbd> | Open **Workflow Runs** | Anywhere |
| <kbd>↑</kbd> <kbd>↓</kbd> | Select the previous or next workflow run and load it immediately in the reader | Workflow Runs rail |
| <kbd>Tab</kbd> | From the selected run, enter the workflow at its first authored stage. Further Tabs advance through the stages | Workflow Runs rail and pipeline |
| <kbd>↑</kbd> <kbd>↓</kbd> <kbd>←</kbd> <kbd>→</kbd> | Select the previous or next authored stage | Workflow Runs pipeline |
| <kbd>Enter</kbd> | Load a completed stage's recorded details in the Review worklist | Workflow Runs pipeline |
| <kbd>⇧</kbd><kbd>S</kbd> | Open **Scouts** - the archive of finished investigations | Anywhere |
| <kbd>]</kbd> | Open or leave [full reader view](archives.md#giving-the-report-more-room-preview), hiding the header and prompt above a report. `scout-reader-layout` preview | Scouts |
| <kbd>⇧</kbd><kbd>P</kbd> | Open or close **Sitrep** | Fleet |
| <kbd>[</kbd> | [Fold or unfold the session rail](#folding-the-session-rail) beside the open session, giving its width to the conversation and terminal | Console, or a Board drill-in |
| <kbd>⇧</kbd><kbd>A</kbd> | Open the **Residents** page | Anywhere |
| <kbd>⇧</kbd><kbd>H</kbd> | Open or close the [Residents drawer](residents.md#the-residents-drawer), going to Fleet to show it; closing a pinned drawer unpins it. With **Board and Console** placement it opens the Residents dock instead | Anywhere |
| <kbd>⌥</kbd><kbd>1</kbd>…<kbd>⌥</kbd><kbd>9</kbd> | Open live resident 1 to 9's full detail, in the order the drawer and the dock list them: the drill-in on the **Board**, the detail pane in **Console**. Matched on the physical digit key, so it works where Option+digit types a symbol; ignored while a text field has focus, and reserved from rebinding | Anywhere, both resident placements |
| <kbd>+</kbd> | Start the guided dispatch pass. <kbd>Tab</kbd> reaches the ordinary form in one key | Anywhere |
| type, <kbd>↑</kbd><kbd>↓</kbd>, <kbd>Enter</kbd> | Filter repositories by name, move through the matches and take one | Guided dispatch: Repo |
| <kbd>p</kbd> / <kbd>t</kbd> / <kbd>l</kbd> / <kbd>c</kbd> | Choose ship / scout / plan / chat | Guided dispatch: Kind |
| <kbd>c</kbd> / <kbd>x</kbd> / <kbd>i</kbd> | Choose Claude Code / Codex / Pi | Guided dispatch: Harness |
| <kbd>d</kbd> / <kbd>n</kbd> / printed letter | Choose the dispatch default, None or a published Workflow | Guided dispatch: After work |
| <kbd>1</kbd>…<kbd>9</kbd> | Take that position in Kind, Harness or After work. Digits type into the filter during Repo | Guided dispatch |
| <kbd>Backspace</kbd> | Delete a Repo-filter character, or go back one question from a later step | Guided dispatch |
| <kbd>Tab</kbd> | Leave the guided pass, keep every answer and focus the task box | Guided dispatch |
| <kbd>/</kbd> | Focus the filter box (sessions, resident cards, and the Board's backlog), or **Scouts** search while on that page | Anywhere |
| <kbd>⌘</kbd><kbd>K</kbd> | Open [the palette](#the-palette-k) over workflows, runs, ensembles, Personas, actions, missions, live residents and settings - it opens where you are and never navigates to open; press again to close | Anywhere |
| <kbd>⇧</kbd><kbd>F10</kbd> or the Menu key | Open the [context menu](#context-menus) for the focused item or text field | Anywhere |
| <kbd>e</kbd> | Open the [attention inbox](attention-and-alerts.md) from the Board when **to answer** is shown. From an open conversation, start at its first pending question in the inbox, or open the inbox at the top if that conversation has no question there. When the inbox shortcut is unavailable, the key still reaches the session review queue or a resident in the drawer that needs you. | Board with items to answer, a conversation with inbox items available, or a session or resident waiting for input |
| <kbd>i</kbd> | Open or close the [Inbox](attention-and-alerts.md#inbox-in-the-title-bar). From a conversation it opens on that session's first pending item, or at the top row if it has none. Does nothing while you type or while another dialog is open. Rebind it in **Settings → Keyboard** | Anywhere, while the `inbox-title-bar` flag is on (the default) |
| <kbd>Shift+C</kbd> | Open or close the [Copilot console](copilot.md#the-console), with the caret in its message box; <kbd>Esc</kbd> inside it closes it and puts focus back. Does nothing while you type, while renaming or while a dialog is open. Rebind it in **Settings → Keyboard** | Anywhere, with the `copilot` preview on |
| <kbd>J</kbd> / <kbd>↓</kbd>, <kbd>K</kbd> / <kbd>↑</kbd> | Open the next or previous row of the [attention inbox](attention-and-alerts.md). Works from the tabs, the list, the pane and the Close button, and focus follows to the selected row; not while you type, with a modifier held, or in a control that uses the arrows itself | The open attention inbox |
| <kbd>v</kbd> | On the **Board** overview, show the selected card's full workflow or collapse it back to the active-rung preview. This is the keyboard equivalent of **Show full workflow** / **Collapse workflow** and never opens Conversation or another session-detail tab. Unclaimed while **Workflow details** is unchecked, which is how it ships - there is no disclosure to drive | Selected Board card with a workflow, with **Workflow details** on |
| <kbd>g</kbd> | Show the selected session's conversation. **Console / Board drill-in** reveals the Conversation tab; the **Board** overview opens the drill-in, which starts there | Selected session |
| <kbd>u</kbd> / <kbd>d</kbd> | Page the open conversation up or down, from either the session rail or the reader. Conversation claims <kbd>d</kbd> before the global Delete action | Console or Board drill-in with Conversation open |
| <kbd>y</kbd> | Show the selected session's **Workflows** tab and workflow ladder. On the **Board** overview it drills in first; <kbd>w</kbd> opens the Library instead | Selected session |
| <kbd>d</kbd> | Use the current **Delete** button. A focused row wins, followed by the current item or the only visible Delete control; the shortcut does nothing rather than guess between unrelated destructive rows | Focused row or active surface with Delete available |
| <kbd>⇧</kbd><kbd>D</kbd> | Open the selected session's Console/Board Diff tab | Selected session |
| <kbd>m</kbd> | Turn [comment mode](#comment-on-a-line) on or off in the integrated Files tab, and show the file's source so there are lines to click; in the Diff tab, make the working-tree line numbers clickable | Integrated Files tab on a file with source, or the Diff reader on a file that takes comments |
| <kbd>u</kbd> / <kbd>d</kbd> | Page the rendered file preview up or down. Preview claims <kbd>d</kbd> before the global Delete action | Integrated Files tab in Preview mode |
| <kbd>Esc</kbd> or <kbd>⇧</kbd><kbd>Tab</kbd> | Return from the rendered file preview to the selected file; <kbd>Tab</kbd> enters Preview again | Focused integrated Files preview |
| <kbd>l</kbd> | Open the file displayed in the Diff reader in Files | Focused Diff reader |
| <kbd>⇧</kbd><kbd>F</kbd> | Open Files for the selected Console/Board detail | Selected session |
| <kbd>⇧</kbd><kbd>O</kbd> | Search checkout files; use the arrows and Enter to open one in Files | Selected session |
| <kbd>s</kbd> | Send a message to the selected session | Selected session |
| <kbd>↑</kbd> | Recall the newest editable queued message into the box, with the caret at the end. The box must be empty and have no attachments | Empty message composer |
| <kbd>⌃</kbd><kbd>G</kbd> | [Open what you are writing in a full-size editor](sessions.md#writing-a-longer-message). <kbd>⌘</kbd><kbd>Enter</kbd> or <kbd>⌃</kbd><kbd>Enter</kbd> puts the result back in the send box **unsent**; <kbd>Esc</kbd> discards it. Fires from inside the box, so it can only ever be bound to a <kbd>⌘</kbd>/<kbd>⌃</kbd> combination or a function key, never a text-editing command or a <kbd>⌃</kbd><kbd>⌥</kbd> pair - anything else would be typed into the message | The conversation's reply box |
| <kbd>t</kbd> | Open the **Terminal** launcher for the selected session's worktree. In Console and Board the launcher is in the detail's tab strip and answers from any tab | Selected session |
| <kbd>a</kbd> | Open the selected session's **Codex / Claude** launcher: focus its existing terminal pane, or choose a terminal in which to resume it | Selected session |
| <kbd>p</kbd> | Focus the selected session's pane | Selected session |
| <kbd>⇧</kbd><kbd>T</kbd> | **Continue in terminal**: hand the selected Agent SDK session to a terminal, continuing the same conversation. One way, and does nothing on a session that already has a pane | Selected session |
| <kbd>q</kbd> | Show / hide the selected session's work queue | Selected session |
| <kbd>⇧</kbd><kbd>Tab</kbd> | In the reader (Console or board drill-in) walk one tab left, and from the conversation hand focus back to the rail. On the rail it cycles the permission mode (Claude only), as everywhere; on the **Board** overview it cycles the selected tile's mode in place without opening its detail | Selected session |
| <kbd>⇧</kbd><kbd>R</kbd> | Rename the selected session, or the archive open on Scouts | Selected session or scout |
| <kbd>c</kbd> | Complete the selected session's task, optionally add an outcome note (blank records `completed`), then request session shutdown; press <kbd>Enter</kbd> to confirm. The detail closes once shutdown is accepted while an Agent SDK session drains in the background. Offers to unblock the tasks declared to wait on it, which is otherwise only possible by merging a PR | Selected session |
| <kbd>k</kbd> | Request shutdown of the selected session and close its detail once accepted (press <kbd>Enter</kbd> to confirm) | Selected session |
| <kbd>⌃</kbd><kbd>C</kbd> | [Interrupt](sessions.md#interrupt-stop-the-turn-without-ending-the-session) the selected session: stop the turn it is running, drop everything queued behind it, and put the cursor in its composer. No confirm - the conversation survives. Works from inside the composer, and from the Board overview without opening a detail. **Yields to a live text selection**, so <kbd>⌃</kbd><kbd>C</kbd> still copies whenever anything is selected. Works on both runtimes: an Agent SDK turn is stopped through its driver, a terminal one by writing <kbd>Esc</kbd> into the pane. A pane sitting in tmux copy-mode refuses and names the way out | Selected working session |
| <kbd>⌃</kbd><kbd>R</kbd> | Reset the selected session's checkout to origin and clear its context, if its agent has a clear command (confirms first) | Selected session |
| <kbd>↑</kbd> <kbd>↓</kbd> <kbd>←</kbd> <kbd>→</kbd> | Move between Session, the stages, their reviewers and End. <kbd>Home</kbd> / <kbd>End</kbd> jump to either terminus | [Workflows](workflows.md#workflows-and-personas) → Pipeline |
| <kbd>⌥</kbd><kbd>←</kbd> <kbd>⌥</kbd><kbd>→</kbd> | Move the focused stage earlier or later in the chain | [Workflows](workflows.md#workflows-and-personas) → Pipeline |
| <kbd>⌥</kbd><kbd>↑</kbd> <kbd>⌥</kbd><kbd>↓</kbd> | Move the focused reviewer within its stage | [Workflows](workflows.md#workflows-and-personas) → Pipeline |
| <kbd>Delete</kbd> | Remove the focused reviewer or stage, after a confirmation naming what goes | [Workflows](workflows.md#workflows-and-personas) → Pipeline |

### Jumping straight to a session

Every session on Fleet prints a key - <kbd>⌘</kbd><kbd>1</kbd> through
<kbd>⌘</kbd><kbd>9</kbd>, then <kbd>⌘</kbd><kbd>0</kbd>, <kbd>⌘</kbd><kbd>-</kbd> and
<kbd>⌘</kbd><kbd>=</kbd> - and pressing it opens that session's console view, the same place
<kbd>Enter</kbd> on it would take you. On the **Board** the key is in the card's top-right
corner; on the **Console** it is on the rail row, immediately left of the row's
**working** / **idle** state word. It works from the overview and from inside the console,
where it re-points the open detail at another session without a trip back out. It also works
while the cursor is in a reply box, because every one of these chords carries <kbd>⌘</kbd>.

Both layouts draw the **same** numbering, because there is only one: the rail is the board's
status columns read end to end, so switching layout re-draws the same twelve keys against the
same twelve sessions rather than renumbering them.

**In the desktop app all twelve are the app's while this is switched on.** There are no
browser tabs to select, and the View menu hands <kbd>⌘</kbd><kbd>0</kbd>,
<kbd>⌘</kbd><kbd>-</kbd> and <kbd>⌘</kbd><kbd>=</kbd> over for as long as Fleet is using
them - a menu accelerator is registered with the system and would otherwise be handled before
the dashboard ever saw the keystroke. Page zoom keeps its **Zoom In**, **Zoom Out** and
**Actual Size** items throughout, so it is always one click away, and **it gets its keyboard
shortcuts back the moment Fleet stops claiming them**: uncheck **Jump shortcut**, or simply
leave Fleet for the Library, Runs or Settings, and
<kbd>⌘</kbd><kbd>0</kbd>/<kbd>⌘</kbd><kbd>-</kbd>/<kbd>⌘</kbd><kbd>=</kbd> zoom again exactly as
they always did. Ownership follows the page and the preference, not the sessions and not the
layout: the number row is Fleet's whenever you are on Fleet - Console or Board - with this
switched on, and it is zoom's every other time.

That follows the *preference*, not the session count. While the feature is on, the number row
belongs to Fleet even where it has no session to give a key to - so on a fleet of three
sessions, <kbd>⌘</kbd><kbd>-</kbd> does nothing in the desktop app rather than zooming. The
alternative was a zoom shortcut that worked until a tenth agent appeared and then silently
stopped, which is worse than a key that is plainly Fleet's for as long as you have the
feature switched on.

**In a plain browser tab, some of them may stay the browser's.** These twelve are also
browser-chrome shortcuts on macOS: <kbd>⌘</kbd><kbd>1</kbd>-<kbd>⌘</kbd><kbd>9</kbd> select a
tab and <kbd>⌘</kbd><kbd>0</kbd> / <kbd>⌘</kbd><kbd>-</kbd> / <kbd>⌘</kbd><kbd>=</kbd> reset,
shrink and enlarge the page. A browser resolves its own window shortcuts, and which of them it
lets a page claim is its decision and differs between browsers - no page can override that
either way. The dashboard asks for the keystroke, so where the browser offers the page the
choice the jump wins, and where the browser reserves the key it keeps it and the jump
does not happen. The keys are the same and the keycaps read the same on both surfaces, rather
than the fleet teaching one chord in the app and another in a tab; if you would rather have
your browser's keys back, uncheck **Jump shortcut** and the chords go down with the keycaps.

The keys belong to **positions**, not to sessions. They are handed out down the board and
across its status columns - the first card in **needs you** is <kbd>⌘</kbd><kbd>1</kbd> and
the count carries on into **working** and **idle** rather than restarting, and the Console
rail is that same walk read top to bottom - so as sessions finish and move, the numbering
closes up behind them and the first one is always <kbd>⌘</kbd><kbd>1</kbd>. Twelve keys is
what the number row has: a thirteenth visible session plainly carries no keycap rather than a
chord nobody can press, and a session hidden inside a folded repository frame claims no key
either.

They are deliberately **not** in the shortcut list below, because there is no one action to
name - <kbd>⌘</kbd><kbd>4</kbd> means "the fourth session" or it means nothing - and nothing an
operator could usefully rebind. They are switched on and off with the other card items, at
**Settings → Display → Session display → Jump shortcut**, which takes down the keycaps on both
layouts and the chords together.

The twelve are also **reserved from the shortcut list**, so no action can be bound to one.
That is the same rule <kbd>Enter</kbd> follows and for the same reason: the jump runs ahead of
the action, so an action bound to <kbd>⌘</kbd><kbd>4</kbd> would keep working on every other
page and silently stop working on Fleet, and a shortcut that works in some places and not
others is the one thing the table promises not to do. Pressing one while
recording says so instead of accepting it. If you had already bound an action to one of these
before upgrading, that binding is dropped on read and the action returns to its own default -
so it works everywhere again rather than being shadowed on Fleet.

Every shortcut managed by the shortcut list is **customizable**. Open **Settings** - the ⚙ gear
in the top bar, or (in the desktop app)
**Mission Control → Settings…** / <kbd>⌘</kbd><kbd>,</kbd> - then click a shortcut and press the new key
(optionally with <kbd>⌘</kbd> / <kbd>⌃</kbd> / <kbd>⌥</kbd> / <kbd>⇧</kbd>). On a letter,
<kbd>⇧</kbd> counts as a modifier - <kbd>⇧</kbd><kbd>O</kbd> is a binding in its own right and
plain <kbd>o</kbd> does *not* trigger it. On a key that already shifts into another character
(<kbd>+</kbd>, <kbd>?</kbd>), just press that character. Bindings persist per machine, and
trying to reuse an assigned key is refused inline. You can reset any one shortcut (or all
of them); if another custom binding has claimed that shortcut's default, resetting clears
the override and leaves the shortcut unset until its default is free. The arrow keys,
<kbd>Enter</kbd>, <kbd>Esc</kbd>, the Menu key and bare <kbd>Tab</kbd> drive structural navigation
and can't be reassigned; neither can Fleet's twelve
[session jump chords](#jumping-straight-to-a-session); <kbd>⇧</kbd><kbd>F10</kbd> is the customizable context-menu action and
<kbd>⇧</kbd><kbd>Tab</kbd> remains bindable. The pipeline
editor's four rows above, the Files tab's <kbd>p</kbd> / <kbd>e</kbd> / <kbd>m</kbd> / <kbd>u</kbd> / <kbd>d</kbd> controls
and the Diff reader's <kbd>m</kbd> are in-surface keys rather than fleet chords - they only exist while their surface is active - so
they are fixed for the same reason. The Files tab's <kbd>e</kbd> does overlap the review chord, and
wins while that tab is open: an in-surface key is claimed on the capture phase, so the surface you
are looking at keeps its own letter. Rebind **Open attention inbox** to use a different key.
Comment mode takes <kbd>m</kbd> and shadows nothing. The mnemonic letter was <kbd>c</kbd>, which
completes the selected session's task - and while shadowing a fleet chord in a surface is exactly
what <kbd>p</kbd> and <kbd>e</kbd> already do, both of those shadow actions you can take again a
second later from anywhere. Complete ends a session, and a tab that quietly withheld it for as long
as you were reading a file is not the same trade. <kbd>m</kbd> was unclaimed, so comment mode takes
it and no fleet action loses its key.

### Keycaps on the buttons

The buttons those shortcuts drive print the key on their own face - Terminal and
Codex / Claude in the Console and Board detail's tab strip; Focus, Reset, Backlog,
Complete and Kill in the Console
footer; the Console's Conversation, Work queue, Diff and Files tabs; the Files toolbar's Preview,
Editor and Comment controls; Dispatch and the Fleet,
Library and Runs segments in the top bar; the Board tile's workflow disclosure and its
[jump key](#jumping-straight-to-a-session), which the Console rail row prints beside its state
word; the Diff reader's
Comment and Open in Files actions; the **← Library** row at the top of every Library authoring rail; and the
settings rail's search box. Visible **Delete** controls carry the same resolved keycap; compact
icon-only Delete controls name it in their tooltip. They
show the *resolved* chord, so a rebind moves what they say and an unset action shows no keycap.
A narrow Console or Board detail is the one place they come off on their own: the tabs' keycaps
are the first thing that row gives up to stay on one line, and the chords keep working.

Feedback from the footer buttons appears in a dismissible notice above the footer.

**Settings → Keyboard → Show keybindings on buttons** turns them off once you've learnt
them. Small icon-only controls (such as the ⚙ gear) never
carry one - a keycap would be larger than the icon - and name their key in the tooltip
instead.

## Voice in the dashboard

With Voice addressing enabled, the bottom status line shows the live mode. Settings > Voice lets you record a system-wide mute hotkey and enable Auto-mute on calls. If macOS refuses a shortcut, the warning names the previous shortcut that still works. If no shortcut was registered, the warning reads “No hotkey is in force.” Hold the shortcut during call auto-mute to talk. Under **Spoken replies**, the Voice picker names the voice that will speak or explains how to enable playback. Play sample auditions that voice. Selecting a Mission Control voice or pressing Download fetches the shared voice model. The panel also offers four additional indicator styles, previews of all four active modes, and the Recently heard diagnostics. Each indicator controls the same daemon mute state across windows. See [Voice](voice.md).

### Inbox voice hint placement

On Inbox question and plan cards, voice hints appear below the action buttons. The Voice guide covers
[answering questions](voice.md#answer-a-question-by-voice) and
[filling out plans](voice.md#fill-a-plan-form-by-voice).

### Voice confirmation cards

With the Voice preview enabled, routed speech appears in the selected confirmation placement. Browsers use the corner toast. Click a candidate
row or say its name to resolve an ambiguous address. A stopped resident can be relaunched
from its card. A finished session opens a follow-up dispatch on its repository. A held card
opens the blocking question or recalls the queued words. Settings > Voice > Confirmation card
previews all three placements. See [Voice addressing](voice.md) for the placement fallback
and cancel window.
