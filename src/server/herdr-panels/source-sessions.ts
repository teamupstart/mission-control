/**
 * The Sessions mod: Mission Control's work in three tabs (Running, Backlog, Residents), read
 * from the tree the Status mod keeps in Herdr's shared state. Running splits into what is in
 * progress and what needs the person. A row leads with its harness icon, then the title with a
 * spinner while it works (a hollow ring while idle), then one muted line of facts that opens with
 * the state in colour when the person owes it attention. A click there jumps to
 * the task's terminal (a Herdr app terminal directly, any other through the daemon's focus route),
 * or opens the dashboard when the task has none. Under it, one line per pull
 * request the task opened (a click opens it in the browser), then its after-work run: a folded
 * summary that unfolds into the round meter and a vertical pipeline of stages, each of which peeks
 * at its steps on hover and pins them on a press. The Residents tab lists the running residents
 * (with their next run) above the ones available to run, each with a green Run that calls the
 * dashboard's resident launch route. A looping resident carries the dashboard's loop controls:
 * Pause or Resume, and Run now. Rows are ruled apart, and the calls to action sit at the panel's foot.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

export const SESSIONS_IMPORTS = 'import { View, div, image, svg } from "gpui-kit";\nimport { v_flex, h_flex, Popover } from "gpui-base";';

/**
 * The icons the mod draws with `svg`, written beside its code: tinted by the text colour, so one
 * file serves every theme. The pull-request marks follow GitHub's shapes; the arrow joins stages.
 */
const ICON = `xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
export const SESSIONS_FILES: Readonly<Record<string, string>> = {
  "pr-open.svg": `<svg ${ICON}><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M6 7.5v9"/><path d="M18 16.5V9a3 3 0 0 0-3-3h-4"/><path d="M13 3l-3 3 3 3"/></svg>\n`,
  "pr-merged.svg": `<svg ${ICON}><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="12" r="2.5"/><path d="M6 7.5v9"/><path d="M6 7.5c0 3 2.5 4.5 5.5 4.5h4"/></svg>\n`,
  "pr-closed.svg": `<svg ${ICON}><circle cx="6" cy="5" r="2.5"/><circle cx="6" cy="19" r="2.5"/><circle cx="18" cy="19" r="2.5"/><path d="M6 7.5v9"/><path d="M18 11v5.5"/><path d="M15.5 3.5l5 5M20.5 3.5l-5 5"/></svg>\n`,
  "arrow-down.svg": `<svg ${ICON}><path d="M12 4v15"/><path d="M7 14l5 5 5-5"/></svg>\n`,
  "spinner.svg": `<svg ${ICON}><path d="M21 12a9 9 0 1 1-6.22-8.56"/></svg>\n`,
  "plus.svg": `<svg ${ICON}><path d="M12 5v14"/><path d="M5 12h14"/></svg>\n`,
  "user.svg": `<svg ${ICON}><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>\n`,
};

export const SESSIONS_JS = String.raw`
// ---- Pure decisions

const TABS = [
  { id: "running", label: "Running", empty: "Nothing is running." },
  { id: "backlog", label: "Backlog", empty: "The backlog is empty." },
  { id: "residents", label: "Residents", empty: "No residents." },
];
const DEFAULT_TAB = "running";

// The inbox state decides the tab. What waits on the person (a request, a block, a failure) is
// still in flight, so it stays in Running with its mark. A ready task is finished work: no tab.
const STATE_TAB = { running: "running", waiting: "running", blocked: "running", failed: "running", queued: "backlog", shelved: "backlog" };
const NEEDS_LABELS = ["Needs you", "Blocked", "Failed"];

function tabOf(task) {
  return STATE_TAB[task.state] || null;
}

// A task that waits on the person carries a "needs you" mark wherever it sits.
const needsYouMark = (task) => NEEDS_LABELS.indexOf(task.label) >= 0;

// The tree's tasks in the Running and Backlog tabs, each row with its repository's name. Inside a
// tab the tree's own order stands (most recently changed first), with the space's own repository first.
function bucketTasks(groups, cwd) {
  const tabs = { running: [], backlog: [] };
  for (const group of homeFirst(groups || [], (g) => g.root, cwd)) {
    if (group.kind === "residents") continue;
    for (const task of group.tasks) {
      const tab = tabOf(task);
      if (tab) tabs[tab].push({ task: task, repo: group.name });
    }
  }
  return tabs;
}

// Herdr ships a full-colour icon for each of these harnesses in its home's icons folder.
const AGENT_ICONS = { claude: "icons/claude.svg", codex: "icons/codex.svg", gemini: "icons/gemini.svg", pi: "icons/pi.svg" };
const iconOf = (agent) => AGENT_ICONS[agent] || "";

// The daemon makes resident launch requests idempotent. Reuse the id while it is starting. The
// run starts in the profile's own repository, as the dashboard's Run does.
async function launchResident(cx, daemon, id) {
  const path = "/api/residents/profiles/" + encodeURIComponent(id) + "/launch";
  const body = { requestId: "herdr-" + Date.now() + "-" + Math.random().toString(36).slice(2) };
  const until = Date.now() + CALL_TIMEOUT_MS;
  let left = CALL_TIMEOUT_MS;
  while (left > 0) {
    const got = await operatorCall(daemon, "POST", path, body, left);
    if (!got.ok) {
      return got.reason === "unreachable" ? failedCall(got.reason, "The daemon did not confirm the launch.") : got;
    }
    if (got.value.state === "launched") return got;
    if (got.value.state === "failed") return failedCall("other", got.value.error || "The launch failed.");
    if (got.value.state !== "pending") return failedCall("unreadable");
    const pause = until - Date.now();
    if (pause > 0) await wait(cx, Math.min(250, pause));
    left = until - Date.now();
  }
  return failedCall("other", "The resident is still starting.");
}

// What a click on a row does: focus the Herdr app terminal that runs a session, else ask the daemon
// to bring its terminal forward, else open the dashboard (an Agent SDK session has no terminal).
function openTarget(task) {
  const session = task.sessions.find((s) => s.openable);
  if (!session) return { kind: "dashboard" };
  if (session.terminal) return { kind: "focus", terminal: session.terminal };
  return { kind: "daemon", session: session.id };
}

// How long, in the largest whole unit: "now", "5m", "3h", "2d".
function spanOf(ms) {
  const minutes = Math.max(0, Math.floor(ms / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  return Math.floor(minutes / 1440) + "d";
}

// How long a task has run, else how long ago it changed. Empty when the daemon sent neither.
function ageOf(task, now) {
  if (typeof task.startedAt === "number") return spanOf(now - task.startedAt);
  if (typeof task.changedAt === "number") return spanOf(now - task.changedAt);
  return "";
}

const costOf = (task) => (typeof task.costUsd === "number" && task.costUsd > 0 ? "$" + task.costUsd.toFixed(2) : "");

// The row's one muted line: its repository, its branch when a session has one, its age and its cost.
function placeOf(entry, now) {
  return [entry.repo, entry.task.branch, ageOf(entry.task, now), costOf(entry.task)].filter(Boolean).join(" · ");
}

// The live mark at a row's right end: a spinner while the worker works, a hollow ring while it
// idles. A task that waits on the person, or is not running (a backlog entry), has none: its
// state is said once, in its facts line.
function liveMark(task) {
  if (task.label !== "Running") return null;
  return task.status === "idle" ? "idle" : "working";
}

// The word that opens the facts line of a task that waits on the person, else null.
const attentionLabel = (task) => (needsYouMark(task) ? task.label : null);

// The Running tab in two groups: work in progress first, then what waits on the person, each in
// the tab's own order, so live work is never buried under what stopped.
function runningGroups(entries) {
  return {
    live: entries.filter((entry) => !needsYouMark(entry.task)),
    needs: entries.filter((entry) => needsYouMark(entry.task)),
  };
}

// The residents with a live run, and the ones free to run, each in the roster's order.
function residentSegments(residents) {
  const list = Array.isArray(residents) ? residents : [];
  return {
    running: list.filter((r) => r.status !== "not-running"),
    available: list.filter((r) => r.status === "not-running"),
  };
}

const RESIDENT_PILLS = { running: "working", "standing-by": "idle", paused: "paused" };

// A running resident's muted line: its model and when it next runs.
function residentWhen(resident, now) {
  if (resident.status === "running") return "running now";
  if (resident.status === "paused") return "paused";
  if (typeof resident.nextWakeAt !== "number") return "standing by";
  const ms = resident.nextWakeAt - now;
  return ms <= 0 ? "waking now" : "next run in " + spanOf(ms);
}

// The loop controls a running resident offers, as the dashboard's resident card does: Pause or
// Resume, and Run now while it is not mid-turn. An on-call resident has no loop to control, and a
// row without a run id (an older daemon's) has nothing to address them to.
function residentControls(resident) {
  if (resident.mode !== "loop" || !resident.runId) return [];
  if (resident.status === "paused") return [{ action: "resume", label: "Resume" }, { action: "run-now", label: "Run now" }];
  if (resident.status === "standing-by") return [{ action: "pause", label: "Pause" }, { action: "run-now", label: "Run now" }];
  if (resident.status === "running") return [{ action: "pause", label: "Pause" }];
  return [];
}

const CONTROL_DONE = { pause: "Paused ", resume: "Resumed ", "run-now": "Asked to run now: " };

const residentFacts = (resident, now) =>
  [resident.model, resident.status === "not-running" ? "" : residentWhen(resident, now)].filter(Boolean).join(" · ");

function tabFromStorage(raw) {
  return TABS.some((tab) => tab.id === raw) ? raw : DEFAULT_TAB;
}

// ---- Pull requests

// The icons beside this mod's code (SESSIONS_FILES), one per state. A state the daemon could not
// tell (an older daemon's) draws the open mark in a dim colour.
const ICON_DIR = "mods/mission-control-sessions/";
const PR_ICONS = { open: "pr-open.svg", merged: "pr-merged.svg", closed: "pr-closed.svg" };
const prIconOf = (pr) => ICON_DIR + (PR_ICONS[pr.state] || PR_ICONS.open);

// GitHub's colours for the states: green open, purple merged, red closed.
function prColor(t, state) {
  if (state === "open") return t.ansi2 || t.done;
  if (state === "merged") return t.ansi5 || t.accent;
  if (state === "closed") return t.blocked;
  return t.dim;
}

const prLabel = (pr) => (pr.repo ? pr.repo + " " : "") + "#" + pr.number;

// In the stage tones, so one colour rule draws both.
const PR_CHECKS = {
  passing: { text: "checks passing", tone: "passed" },
  failing: { text: "checks failing", tone: "failed" },
  pending: { text: "checks running", tone: "running" },
};

// The word at a pull request's end: its CI while it can still merge, else what became of it.
function prTrailing(pr) {
  if (pr.state === "merged" || pr.state === "closed") return { text: pr.state, tone: "waiting" };
  return PR_CHECKS[pr.checks] || null;
}

// Only a web link is handed to the system opener.
const isWebLink = (url) => /^https?:[/][/]/.test(url || "");

// ---- The after-work pipeline

// A run needs a look when a stage failed or the task waits on the person: its pipeline unfolds.
const runNeedsLook = (task) => needsYouMark(task) || task.stages.some((stage) => stage.tone === "failed");

// "Round 2 of 15", out of the repair budget, or nothing before the first submission.
function roundsLabel(rounds) {
  if (!rounds || rounds.current < 1) return "";
  return "Round " + rounds.current + " of " + rounds.total;
}

// Where the run is: the stage it is on and its place, else how many stages passed.
function stageSummary(stages) {
  const at = stages.findIndex((stage) => stage.current);
  if (at >= 0) return stages[at].name + " (" + (at + 1) + "/" + stages.length + ")";
  return stages.filter((stage) => stage.tone === "passed").length + "/" + stages.length + " passed";
}

// The folded line: the Workflow, its round and where it is.
function pipelineSummary(task) {
  return [task.workflow, roundsLabel(task.rounds), stageSummary(task.stages)].filter(Boolean).join(" · ");
}

// One pip per round the run may take: those spent, the one it is on, those left.
function roundPips(rounds) {
  const pips = [];
  for (let round = 1; round <= rounds.total; round += 1) {
    pips.push(round < rounds.current ? "spent" : round === rounds.current ? "current" : "left");
  }
  return pips;
}

// What a stage's circle carries: a tick once passed, a cross where it failed, a loop where it was
// carried from an earlier round, else its number.
function stageGlyph(stage, index) {
  if (stage.tone === "passed") return "✓";
  if (stage.tone === "failed") return "✕";
  if (stage.tone === "stopped") return "↺";
  return String(index + 1);
}

// A stage or step tone in the theme's colours; waiting and carried are quiet.
function stageColor(t, tone) {
  return { passed: t.done, running: t.working, failed: t.blocked }[tone] || t.dim;
}

// A fold is remembered per task and per whether its run needs a look, so a run that starts failing
// unfolds by itself even where the person folded it while it was healthy.
const foldKey = (task) => task.id + (runNeedsLook(task) ? ":look" : ":calm");

function isUnfolded(folds, task) {
  const saved = folds[foldKey(task)];
  return typeof saved === "boolean" ? saved : runNeedsLook(task);
}

function foldsFromStorage(raw) {
  try {
    const value = JSON.parse(raw || "{}");
    return value && typeof value === "object" && !Array.isArray(value) ? value : {};
  } catch (_e) {
    return {};
  }
}

// The stage overlay: resting the pointer on a stage peeks at it and leaving ends the peek; a press
// pins it until a press outside or Escape. The popover reports its own changes as "open" and
// "close", and a press on a stage that is only peeking reads as a close, so that one pins it.
function overlayAfter(state, key, event) {
  if (event === "enter") return { peek: key, pinned: state.pinned };
  if (event === "leave") return { peek: state.peek === key ? null : state.peek, pinned: state.pinned };
  if (event === "open") return { peek: state.peek, pinned: key };
  if (state.pinned === key) return { peek: state.peek === key ? null : state.peek, pinned: null };
  if (state.peek === key) return { peek: state.peek, pinned: key };
  return state;
}

const overlayShows = (state, key) => state.pinned === key || state.peek === key;

// ---- The view

// A hairline between neighbouring rows of one list, never above the first or below the last.
function ruled(t, key, items, draw) {
  const out = [];
  items.forEach((item, i) => {
    if (i > 0) out.push(div().id("rule-" + key + "-" + i).h(1).mx(8).flex_none().bg(t.border));
    out.push(draw(item));
  });
  return out;
}

// The panel's two calls to action: a fixed fill with white text and icon, whatever the theme, so
// they read as the way in. Green starts a task, blue a resident. Larger than the panel's other buttons.
const ACTION_GREEN = "#1f9d55";
const ACTION_BLUE = "#2563eb";
const ACTION_WHITE = "#ffffff";
function actionButton(id, label, icon, fill, onClick) {
  return h_flex().id(id).h(32).px(14).gap(6).flex_none().items_center().rounded(8).cursor_pointer()
    .text_size(13).font_medium().bg(fill).text_color(ACTION_WHITE)
    .accessibility_label(label)
    .hover((s) => s.opacity(0.88))
    .on_click((_e, cx) => onClick(cx))
    .child(svg(ICON_DIR + icon).size(14).flex_none().text_color(ACTION_WHITE))
    .child(div().child(label));
}

export default class MissionControlSessions extends View {
  init(_props, cx) {
    this.daemon = null;
    this.tab = tabFromStorage(localStorage.getItem("tab"));
    // The "launch a resident" list that New resident opens in place of the tab's rows.
    this.picking = false;
    this.folds = foldsFromStorage(localStorage.getItem("folds"));
    this.overlay = { peek: null, pinned: null };
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.daemon = await loadDaemon();
      cx.notify();
    });
  }

  choose(cx, id) {
    this.tab = id;
    localStorage.setItem("tab", id);
    cx.notify();
  }

  // Launches a resident with its saved settings through the daemon, by profile id.
  startResident(cx, resident) {
    this.picking = false;
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await launchResident(cx, this.daemon, resident.id);
      if (got.ok) notify({ title: "Started " + resident.name, body: "It appears under Running in a moment.", level: "info" });
      else notify({ title: "Couldn't start " + resident.name, body: got.error || troubleFor(got).title, level: "warning" });
    });
  }

  // Pause, Resume or Run now on a resident's live run, through the dashboard's own route. The
  // tree catches up on the Status mod's next read, so the row changes there.
  controlResident(cx, resident, action) {
    cx.spawn(async (_cx) => {
      const got = await operatorCall(this.daemon, "POST", "/api/residents/runs/" + encodeURIComponent(resident.runId) + "/" + action, {});
      if (got.ok) notify({ title: CONTROL_DONE[action] + resident.name, level: "info" });
      else notify({ title: "Couldn't change " + resident.name, body: got.error || troubleFor(got).title, level: "warning" });
    });
  }

  open(cx, task, tree) {
    const target = openTarget(task);
    if (target.kind === "dashboard") {
      exec("open", [dashboardLink(tree, null)]).catch(() => null);
      return;
    }
    if (target.kind === "focus") {
      run("pane.focus", { terminal: target.terminal });
      return;
    }
    cx.spawn(async (cx) => {
      const got = await operatorCall(this.daemon, "POST", "/api/sessions/" + encodeURIComponent(target.session) + "/focus", {});
      if (!got.ok) notify({ title: "Couldn't open the session", body: got.error || troubleFor(got).title, level: "warning" });
    });
  }

  toggleFold(cx, task) {
    const next = !isUnfolded(this.folds, task);
    this.folds = Object.assign({}, this.folds, { [foldKey(task)]: next });
    localStorage.setItem("folds", JSON.stringify(this.folds));
    cx.notify();
  }

  overlayEvent(cx, key, event) {
    this.overlay = overlayAfter(this.overlay, key, event);
    cx.notify();
  }

  openPr(pr) {
    if (!isWebLink(pr.url)) return;
    exec("open", [pr.url]).catch(() => notify({ title: "Couldn't open the pull request", body: pr.url, level: "warning" }));
  }

  // One pull request: its state's mark, its repository and number, and its CI or what became of it.
  prRow(t, task, pr, i) {
    const trailing = prTrailing(pr);
    return h_flex().id("pr-" + task.id + "-" + i).h(22).px(4).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
      .accessibility_label("Open pull request " + prLabel(pr) + " in the browser")
      .hover((s) => s.bg(t.hover))
      .on_click(() => this.openPr(pr))
      .child(svg(prIconOf(pr)).size(13).flex_none().text_color(prColor(t, pr.state)))
      .child(div().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(prLabel(pr)))
      .when(Boolean(trailing), (el) => el.child(div().flex_none().text_size(11).text_color(stageColor(t, trailing.tone)).child(trailing.text)));
  }

  // The folded line, which a click unfolds into the round meter and the pipeline.
  pipelineHead(t, task, open) {
    return h_flex().id("fold-" + task.id).h(22).px(4).gap(6).flex_none().items_center().rounded(6).cursor_pointer()
      .accessibility_label((open ? "Fold" : "Unfold") + " the after-work pipeline")
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggleFold(cx, task))
      .child(div().w(10).flex_none().text_size(10).text_color(t.dim).child(open ? "▾" : "▸"))
      .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(runNeedsLook(task) ? t.blocked : t.dim).child(pipelineSummary(task)));
  }

  // The repair budget: "Round 2 of 3" and a pip per round, spent filled, current ringed, left hollow.
  roundMeter(t, task) {
    const ring = runNeedsLook(task) ? t.blocked : t.working;
    return h_flex().id("rounds-" + task.id).h(20).px(4).gap(8).flex_none().items_center().text_size(11).text_color(t.dim)
      .child(div().child(roundsLabel(task.rounds)))
      .child(h_flex().gap(4).items_center().children(roundPips(task.rounds).map((pip, i) =>
        div().id("pip-" + task.id + "-" + i).size(8).flex_none().rounded(4)
          .when(pip === "spent", (el) => el.bg(t.dim))
          .when(pip === "current", (el) => el.border_2().border_color(ring))
          .when(pip === "left", (el) => el.border_1().border_color(t.border)))));
  }

  // A stage's circle: filled once it passed or failed, ringed in colour while it runs, hollow ahead.
  stageCircle(t, stage, index) {
    const color = stage.tone === "waiting" ? t.border : stageColor(t, stage.tone);
    const filled = stage.tone === "passed" || stage.tone === "failed";
    return div().size(22).flex_none().flex().items_center().justify_center().rounded(11).border_2().border_color(color)
      .bg(filled ? color : t.surface)
      .text_size(11).font_semibold().text_color(filled ? t.background : stage.tone === "waiting" ? t.dim : color)
      .child(stageGlyph(stage, index));
  }

  // The arrow from one stage down to the next, green once the stage above it passed.
  stageArrow(t, task, above, i) {
    return h_flex().id("arrow-" + task.id + "-" + i).h(16).flex_none()
      .child(div().w(22).flex_none().flex().justify_center()
        .child(svg(ICON_DIR + "arrow-down.svg").size(14).text_color(above.tone === "passed" ? t.done : t.dim)));
  }

  // What a stage's overlay lists: each step's dot, name and status, and why when it was skipped.
  stageCard(t, task, stage, i) {
    const steps = (Array.isArray(stage.steps) ? stage.steps : []).map((step, n) =>
      h_flex().id("step-" + task.id + "-" + i + "-" + n).gap(8).items_start()
        .child(div().size(8).mt(5).flex_none().rounded(4).bg(stageColor(t, step.tone)))
        .child(v_flex().flex_1().min_w(0)
          .child(h_flex().gap(8).items_start()
            .child(div().flex_1().min_w(0).whitespace_normal().text_size(12).text_color(t.foreground).child(step.name))
            .child(div().flex_none().text_size(11).text_color(stageColor(t, step.tone)).child(step.label)))
          .when(Boolean(step.reason), (el) => el.child(div().whitespace_normal().text_size(11).text_color(t.dim).child(step.reason)))));
    return v_flex().id("stage-card-" + task.id + "-" + i).w(280).p(12).gap(8).rounded(8).border_1().border_color(t.border)
      .bg(t.popover || t.raised || t.surface)
      .child(v_flex().gap(2)
        .child(div().text_size(11).text_color(t.dim).child("Stage " + (i + 1) + " of " + task.stages.length))
        .child(div().whitespace_normal().text_size(13).font_medium().text_color(t.foreground).child(stage.name)))
      .children(steps.length > 0 ? steps : [div().text_size(11.5).text_color(t.dim).child("No steps reported for this stage.")]);
  }

  // One stage: its circle and name, a trigger for the overlay of its steps.
  stageRow(t, task, stage, i) {
    const key = task.id + ":" + i;
    const trigger = h_flex().id("stage-" + task.id + "-" + i).h(26).pr(6).gap(8).flex_none().items_center().rounded(6).cursor_pointer()
      .accessibility_label("Stage " + (i + 1) + ", " + stage.name + ": show its steps")
      .hover((s) => s.bg(t.hover))
      .on_hover((hovered, cx) => this.overlayEvent(cx, key, hovered ? "enter" : "leave"))
      .child(this.stageCircle(t, stage, i))
      .child(div().flex_1().min_w(0).truncate().text_size(12)
        .when(stage.current, (el) => el.font_medium())
        .text_color(stage.current ? t.foreground : t.dim).child(stage.name))
      .when(stage.tone === "stopped", (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("carried")));
    return Popover.new("stage-pop-" + task.id + "-" + i)
      .open(overlayShows(this.overlay, key))
      .on_open_change((open, cx) => this.overlayEvent(cx, key, open ? "open" : "close"))
      .anchor("top_left")
      .trigger(trigger)
      .content(this.stageCard(t, task, stage, i));
  }

  // The unfolded run: the round meter, then each stage joined to the next by an arrow.
  pipeline(t, task) {
    const items = [];
    if (task.rounds && task.rounds.current > 0) items.push(this.roundMeter(t, task));
    task.stages.forEach((stage, i) => {
      if (i > 0) items.push(this.stageArrow(t, task, task.stages[i - 1], i));
      items.push(this.stageRow(t, task, stage, i));
    });
    return v_flex().id("pipeline-" + task.id).pl(4).pt(2).children(items);
  }

  // The harness icon with its state dot at the lower corner, ringed in the panel's colour so it
  // sits beside the icon rather than over it. A harness with no shipped icon gets a dot.
  // A task row passes no colour: its live mark and facts line carry its state.
  badge(t, key, agent, color) {
    const path = iconOf(agent);
    return div().id("icon-" + key).relative().size(24).flex_none()
      .child(path ? image(path).size(18) : div().size(18).flex_none().text_color(t.dim).child("●"))
      .when(Boolean(color), (el) => el.child(div().absolute().bottom(0).right(0).size(10).rounded(5).border_2().border_color(t.surface).bg(color)));
  }

  // A spinner in the working colour, turned natively; or a hollow ring while the worker idles.
  liveIndicator(t, task, mark) {
    if (mark === "working") {
      return svg(ICON_DIR + "spinner.svg").id("working-" + task.id).size(14).flex_none().text_color(t.working).spin(900)
        .accessibility_label("Working");
    }
    return div().id("idle-" + task.id).size(10).mr(2).flex_none().rounded(5).border_2().border_color(t.dim)
      .accessibility_label("Idle");
  }

  // The muted facts line, opened by the state in colour when the person owes the task attention.
  factsLine(t, entry) {
    const label = attentionLabel(entry.task);
    const place = placeOf(entry, Date.now());
    if (!label) return div().truncate().text_size(11.5).text_color(t.dim).child(place);
    return h_flex().id("facts-" + entry.task.id).min_w(0).gap(4).text_size(11.5).items_center()
      .child(div().id("needs-" + entry.task.id).flex_none().font_medium().text_color(t.blocked).child(label))
      .when(Boolean(place), (el) => el.child(div().flex_none().text_color(t.dim).child("·"))
        .child(div().min_w(0).truncate().text_color(t.dim).child(place)));
  }

  // A small outlined word at a row's right end.
  pill(t, id, text, color) {
    return div().id(id).flex_none().px(6).rounded(5).border_1().border_color(color).text_size(11).text_color(color).child(text);
  }

  // A row: an accent edge when it waits on the person, the harness icon with its state dot, the
  // title and one muted line of facts, which a click opens. Below them, its pull requests and, for a
  // run with stages, the folded pipeline. The edge runs the row's whole height.
  row(t, entry, tree) {
    const task = entry.task;
    const needs = needsYouMark(task);
    const mark = liveMark(task);
    const prs = Array.isArray(task.prs) ? task.prs : [];
    const hasPipeline = task.stages.length > 0;
    const unfolded = hasPipeline && isUnfolded(this.folds, task);
    const head = h_flex().id("task-" + task.id).py(4).pr(4).gap(8).items_start().rounded(8).cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.open(cx, task, tree))
      .child(this.badge(t, task.id, task.agent, null))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(task.title))
          .when(Boolean(mark), (el) => el.child(this.liveIndicator(t, task, mark))))
        .child(this.factsLine(t, entry)));
    return h_flex().id("row-" + task.id).pr(8).py(8).gap(5).flex_none().items_stretch()
      .child(div().id("edge-" + task.id).w(3).flex_none().rounded(2).bg(needs ? t.blocked : t.surface))
      .child(v_flex().flex_1().min_w(0)
        .child(head)
        .when(prs.length > 0 || hasPipeline, (el) => el.child(v_flex().id("details-" + task.id).pl(28).pb(4).gap(1)
          .children(prs.map((pr, i) => this.prRow(t, task, pr, i)))
          .when(hasPipeline, (inner) => inner.child(this.pipelineHead(t, task, unfolded)))
          .when(unfolded, (inner) => inner.child(this.pipeline(t, task))))));
  }

  // A running resident: its harness icon, its name with a state pill, and its model with the next run.
  // Below the facts, its loop controls when it has any.
  residentRow(t, resident, now) {
    const color = resident.status === "paused" ? t.idle || t.dim : t.working;
    const controls = residentControls(resident);
    return h_flex().id("resident-" + resident.id).pr(8).py(10).gap(8).flex_none().items_start()
      .child(div().w(3).h(30).flex_none())
      .child(this.badge(t, "r-" + resident.id, resident.agent, color))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(resident.name))
          .child(this.pill(t, "state-r-" + resident.id, RESIDENT_PILLS[resident.status] || resident.status, color)))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(residentFacts(resident, now)))
        .when(controls.length > 0, (el) => el.child(h_flex().pt(6).gap(6)
          .children(controls.map((control) => button(t, control.action + "-" + resident.id, control.label, false,
            (cx) => this.controlResident(cx, resident, control.action)))))));
  }

  // A resident free to run: the same row, with a green Run that launches it with its saved settings.
  availableRow(t, resident) {
    return h_flex().id("available-" + resident.id).pr(8).py(10).gap(8).flex_none().items_center()
      .child(div().w(3).h(30).flex_none())
      .child(this.badge(t, "a-" + resident.id, resident.agent, t.idle || t.dim))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child(resident.name))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(residentFacts(resident, Date.now()))))
      .child(h_flex().id("run-" + resident.id).h(24).px(10).flex_none().items_center().rounded(6).cursor_pointer()
        .text_size(12).font_medium().bg(t.done).text_color(t.background)
        .hover((st) => st.opacity(0.88))
        .on_click((_e, cx) => this.startResident(cx, resident))
        .child("Run"));
  }

  // A small heading over a segment of rows.
  segment(t, id, label, count) {
    return h_flex().id("segment-" + id).px(8).h(26).gap(6).flex_none().items_center().text_size(11).font_medium().text_color(t.dim)
      .child(div().child(label)).child(div().child(String(count)));
  }

  // The Residents tab: those running, then those available to run, each segment ruled apart.
  residentRows(t, residents, tree) {
    const segments = residentSegments(residents);
    const now = Date.now();
    const rows = [];
    if (segments.running.length > 0) {
      rows.push(this.segment(t, "running", "Running", segments.running.length));
      rows.push(...ruled(t, "running", segments.running, (resident) => this.residentRow(t, resident, now)));
    }
    if (segments.available.length > 0) {
      rows.push(this.segment(t, "available", "Available to run", segments.available.length));
      rows.push(...ruled(t, "available", segments.available, (resident) => this.availableRow(t, resident)));
    }
    return rows;
  }

  // The Running tab: in progress, then what needs the person, each under its own heading.
  runningRows(t, entries, tree) {
    const groups = runningGroups(entries);
    const rows = [];
    if (groups.live.length > 0) {
      rows.push(this.segment(t, "live", "In progress", groups.live.length));
      rows.push(...ruled(t, "live", groups.live, (entry) => this.row(t, entry, tree)));
    }
    if (groups.needs.length > 0) {
      rows.push(this.segment(t, "needs", "Needs you", groups.needs.length));
      rows.push(...ruled(t, "needs", groups.needs, (entry) => this.row(t, entry, tree)));
    }
    return rows;
  }

  // New resident: the profiles that are free to run, one click each. Back returns to the tab.
  picker(t, residents, tree) {
    const available = residentSegments(residents).available;
    const rows = [
      h_flex().id("picker-head").px(8).h(30).gap(8).flex_none().items_center()
        .child(div().flex_1().text_size(12.5).font_medium().text_color(t.foreground).child("Launch a resident"))
        .child(button(t, "picker-back", "Back", false, (cx) => { this.picking = false; cx.notify(); })),
    ];
    if (available.length === 0) rows.push(note(t, "Every resident is already running."));
    rows.push(...ruled(t, "picker", available, (resident) => this.availableRow(t, resident)));
    return rows;
  }

  // The tab bar: each tab with its count, and an accent dot on Running while something waits on the person.
  tabBar(t, counts, waiting) {
    return h_flex().id("session-tabs").px(12).pt(12).pb(8).gap(4).flex_none().items_center().border_b_1().border_color(t.border)
      .children(TABS.map((tab) => {
        const on = this.tab === tab.id;
        return h_flex().id("tab-" + tab.id).h(26).px(10).gap(6).flex_none().items_center().rounded(7).cursor_pointer()
          .text_size(12).font_medium()
          .bg(on ? t.raised || t.hover : t.surface)
          .text_color(on ? t.foreground : t.dim)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(cx, tab.id))
          .child(div().child(tab.label))
          .child(div().text_color(on ? t.foreground : t.muted).child(String(counts[tab.id])))
          .when(tab.id === "running" && waiting, (el) => el.child(div().id("tab-needs").size(6).rounded(3).bg(t.blocked)));
      }));
  }

  render(cx) {
    const t = theme();
    const state = treeState();
    const tree = state && state.tree ? state.tree : null;
    const here = focused();
    const buckets = tree ? bucketTasks(tree.groups, here ? here.cwd : null) : { running: [], backlog: [] };
    const residents = tree && Array.isArray(tree.residents) ? tree.residents : [];
    const counts = { running: buckets.running.length, backlog: buckets.backlog.length, residents: residents.length };
    const waiting = buckets.running.some((entry) => needsYouMark(entry.task));
    let rows = [];
    if (this.picking) rows = this.picker(t, residents, tree);
    else if (this.tab === "residents") rows = this.residentRows(t, residents, tree);
    else if (this.tab === "running") rows = this.runningRows(t, buckets.running, tree);
    else rows = ruled(t, this.tab, buckets[this.tab], (entry) => this.row(t, entry, tree));
    if (tree && rows.length === 0) rows.push(note(t, TABS.find((tab) => tab.id === this.tab).empty));
    return v_flex()
      .id("root")
      .size_full()
      .min_h(0)
      .bg(t.surface)
      .when(Boolean(tree) && !this.picking, (el) => el.child(this.tabBar(t, counts, waiting)))
      .when(!tree, (el) => el.child(treeProblem(t, this.daemon, state)))
      .child(v_flex().id("sessions-list").flex_1().min_h(0).px(8).overflow_y_scrollbar().children(rows))
      .child(h_flex().id("session-actions").flex_none().px(12).pt(10).pb(12).items_center().border_t_1().border_color(t.border)
        .child(div().flex_1())
        .child(h_flex().gap(8)
          .child(actionButton("new-resident", "New resident", "user.svg", ACTION_BLUE, (cx) => { this.picking = true; cx.notify(); }))
          .child(actionButton("new-task", "New task", "plus.svg", ACTION_GREEN, () => openNewTask()))));
  }
}
`;
