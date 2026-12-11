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

Like every profile setting, a running resident keeps the hours its launch pinned; **Restart on
new profile** adopts edited ones. A draft whose active hours cannot be saved, such as one with no
day chosen, keeps the card on screen with the reason under the editor, and **Save** stays disabled
until a day is chosen or active hours are turned off, so the problem stays reachable and the draft
can still be fixed and saved.

### Hold a backlog item back

Every backlog row carries an **on/off switch**: turn it off and the
[backlog autopilot](work-queues.md#backlog-autopilot-foreman-schedules-the-fleet) will not schedule that
item - not into a fresh worktree, not onto an idle agent. It's on the board's backlog card
next to the priority picker, on the same row in [Sitrep](attention-and-alerts.md#roundup), and on every row of the
Line's [Backlog drawer](ui.md#the-stage-drawers); all three draw the same control, so you can park
an item from wherever you happen to be reading the list.

**It's a hold on the machine, not on you.** **launch new agent** and dragging the card
onto an idle agent both still start a parked item; the button reads **launch anyway**, the
way it does on an item Foreman thinks is waiting its turn. Blocking a button you pressed
yourself to protect a background scheduler is the worse surprise, and it's the same call
`Max agents` makes.

That works because the switch is enforced in **two** places, and only one of them can be
opted out of. Foreman's scheduling paths never reach a parked item: both use the same ready
list, so neither the fresh-worktree launch nor the assign-onto-an-idle-agent shortcut can
see one. The daemon then refuses `POST /api/tasks/:id/dispatch` and `/assign` for a parked
item **unless the request explicitly claims an override** - which the dashboard's own
buttons do, and Foreman never does.

An agent calling Mission MCP's `dispatch_task` can also explicitly set `overrideDisabled: true`
to launch a parked task. Chat pre-approves this tool, including that option: the disabled switch
is an autopilot hold, not a human approval or permission boundary against the calling agent.
Dependencies, workflow readiness, and the remaining launch checks still apply. The operator's
launch hold is different: while Pause all holds launches or a priority session runs, an agent's
`dispatch_task` is refused, and the tool offers no override for it. Nor does any other route:
the daemon honours the override only on the operator's own request, never on one carrying the
daemon token, so an agent calling the dashboard's dispatch or assign route directly is held too. See
[Pause and resume a session](sessions.md#pause-and-resume-a-session).

The refusing default is the point. The Foreman worker is a separate process you start by
hand, so it can outlive a daemon restart; one that predates this feature sends no override
and is stopped, without the daemon having to work out who it is talking to. An external
script or `curl` is refused the same way until it opts in, which is the right default for a
flag whose whole job is to stop unattended launches.

A parked card dims, says `autopilot will skip this`, and drops out of the
autopilot's `ready` count into its own `disabled` one in the Foreman popover - so an
autopilot with nothing to do can say *why* it has nothing to do rather than looking broken.
The Sitrep digest marks the row too (`- "On hold" (ship, disabled) - /repo`).

**Anything that depends on a parked item says so.** A disabled prerequisite reads as
`X is disabled` rather than `after X`, because it will never clear on its own - the same
distinction a cancelled or failed dependency gets, and both now carry their own one-click
fix instead of an investigation (see [Resolve a stopped
dependency](#resolve-a-stopped-dependency)).

**A parked item still takes part in the dependency read**, and keeps its place in the
400-item budget. Leaving it out looks like a saving and quietly breaks the paragraph
above: the planner drops any edge whose target it wasn't shown, so a parked
prerequisite's inferred dependencies would vanish on the next read and everything behind
it would go ready. Holding an item costs one plan entry it won't use, which is much the
cheaper of the two.

Like the rest of the launch configuration, the switch can only be changed while the task
is *in* the backlog; there's nothing left to schedule once it has started.

### Reference names

A resident profile's **Identity** card pairs **Name** with an optional **Reference name**.
For example, a resident named "Release Captain" can answer to "Sage". The reference name
appears in double quotes on cards, identity labels, and the Voice roster. It
is `identity.referenceName` in the profile's revision JSON, optional with no
default, so a revision saved before it existed reads exactly as before. Clearing it saves it
blank, which means none: a save that left the key out would carry the previous revision's forward.

If Voice is switched off during an edit, saving the profile preserves its stored reference name.

Echo and Nova are kept for the [practice agents](#the-practice-agents): saving one as a reference
name is refused with "Echo is reserved for the voice practice agents, so no other agent can take
it. Choose another reference name." A profile saved with one before the reservation still saves and
launches, but voice ignores that name (`activeReferenceName`), so the roster and its cards use the
profile name.

A reference name is a spoken name, not a launch setting, so it applies as soon as it is saved,
also to a resident that is running: the roster reads the profile as it stands, and so does the
display name a card prints. With no reference name, Voice follows the current profile name
as soon as the operator renames the resident. With Voice off, cards use the name pinned at launch.
