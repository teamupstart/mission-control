/**
 * The Sessions mod: the selected daemon's work in three tabs (Running, Backlog, Residents), read
 * from the tree the Status mod keeps in Herdr's shared state. A row leads with its harness icon and
 * a state dot, then the title and a state pill, then one muted line of facts. A click jumps to the
 * task's terminal, or opens the dashboard when the task has none; nothing pops up on hover. The
 * Residents tab lists the running residents (with their next run) above the ones available to run,
 * each with a green Run that calls `mctl resident start`.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

export const SESSIONS_IMPORTS = 'import { View, div, image } from "gpui-kit";\nimport { v_flex, h_flex } from "gpui-base";';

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

// What a click on a row does: focus the Herdr terminal that runs a session, else ask mctl to open
// it, else open the dashboard (an older daemon cannot show the session, and an ended one has none).
function openTarget(task) {
  const session = task.sessions.find((s) => s.openable);
  if (!session) return { kind: "dashboard" };
  if (session.terminal) return { kind: "focus", terminal: session.terminal };
  return { kind: "open", session: session.id };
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

// The one pill at a row's right end: what needs the person outranks what the worker is doing.
// A task that is not running (a backlog entry) has none.
function pillOf(task) {
  if (needsYouMark(task)) return { text: task.label === "Needs you" ? "needs you" : task.label.toLowerCase(), attention: true };
  if (task.label === "Running") return { text: task.status === "idle" ? "idle" : "working", attention: false };
  return null;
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

const residentFacts = (resident, now) =>
  [resident.model, resident.status === "not-running" ? "" : residentWhen(resident, now)].filter(Boolean).join(" · ");

function tabFromStorage(raw) {
  return TABS.some((tab) => tab.id === raw) ? raw : DEFAULT_TAB;
}

// ---- The view

export default class MissionControlSessions extends View {
  init(_props, cx) {
    this.profiles = [];
    this.tab = tabFromStorage(localStorage.getItem("tab"));
    // The "launch a resident" list that New resident opens in place of the tab's rows.
    this.picking = false;
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.profiles = await loadProfiles();
      cx.notify();
    });
  }

  profile() {
    return resolveDaemon(this.profiles, shared(KEYS.daemon));
  }

  choose(cx, id) {
    this.tab = id;
    localStorage.setItem("tab", id);
    cx.notify();
  }

  // Launches a resident with its saved settings through mctl resident start, by profile id.
  startResident(cx, resident, tree) {
    if (tree && tree.canStartResidents === false) {
      notify({ title: "Update Mission Control", body: "This Mission Control is too old to launch a resident from here.", level: "warning" });
      return;
    }
    this.picking = false;
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await runMctl(this.profile(), ["resident", "start", resident.id, "--json"], CALL_TIMEOUT_MS);
      if (got.ok) notify({ title: "Started " + resident.name, body: "It appears under Running in a moment.", level: "info" });
      else notify({ title: "Couldn't start " + resident.name, body: got.error || troubleFor(got).title, level: "warning" });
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
      const got = await runMctl(this.profile(), ["herdr", "open", target.session], CALL_TIMEOUT_MS);
      if (!got.ok) notify({ title: "Couldn't open the session", body: got.error || troubleFor(got).title, level: "warning" });
    });
  }

  // An after-work run's stages as a chain of dots: filled once passed, ringed where the run is,
  // hollow ahead of it, a cross where it failed; a stage carried from an earlier round is dim.
  // A stage keeps its dot and name together, so the chain wraps between stages, never inside one.
  pipeline(t, task) {
    const colours = { passed: t.done, running: t.working, failed: t.blocked };
    const glyphs = { passed: "●", running: "◉", failed: "✕", stopped: "●", waiting: "○" };
    const items = [];
    task.stages.forEach((stage, i) => {
      if (i > 0) items.push(div().flex_none().text_color(t.border).child("─"));
      const colour = colours[stage.tone] || t.dim;
      items.push(h_flex().id("stage-" + task.id + "-" + i).flex_none().gap(3).items_center()
        .child(div().text_color(colour).child(stage.current ? "◉" : glyphs[stage.tone] || "○"))
        .child(div().text_color(stage.current ? t.foreground : t.dim).child(stage.name)));
    });
    return h_flex().flex_wrap().gap(4).items_center().pt(2).text_size(11).children(items);
  }

  // The harness icon with its state dot at the corner. A harness with no shipped icon gets a dot.
  badge(t, key, agent, color) {
    const path = iconOf(agent);
    return div().id("icon-" + key).relative().size(20).flex_none().mt(1)
      .child(path ? image(path).size(18) : div().size(18).flex_none().items_center().text_color(t.dim).child("●"))
      .child(div().absolute().bottom(0).right(0).size(8).rounded(4).border_1().border_color(t.surface).bg(color));
  }

  // A small outlined word at a row's right end.
  pill(t, id, text, color) {
    return div().id(id).flex_none().px(6).rounded(5).border_1().border_color(color).text_size(11).text_color(color).child(text);
  }

  // A row: an accent edge when it waits on the person, the harness icon with its state dot, the
  // title, one muted line of facts and, for a run with stages, the stage chain.
  row(t, entry, tree) {
    const task = entry.task;
    const needs = needsYouMark(task);
    const pill = pillOf(task);
    return h_flex()
      .id("task-" + task.id)
      .pr(8)
      .py(6)
      .gap(8)
      .flex_none()
      .rounded(8)
      .items_start()
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.open(cx, task, tree))
      .child(div().id("edge-" + task.id).w(3).h(30).flex_none().rounded(2).bg(needs ? t.blocked : t.surface))
      .child(this.badge(t, task.id, task.agent, statusColor(t, task.status)))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(task.title))
          .when(Boolean(pill), (el) => el.child(this.pill(t, (pill.attention ? "needs-" : "state-") + task.id, pill.text,
            pill.attention ? t.blocked : statusColor(t, task.status)))))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(placeOf(entry, Date.now())))
        .when(task.stages.length > 0, (el) => el.child(this.pipeline(t, task))));
  }

  // A running resident: its harness icon, its name with a state pill, and its model with the next run.
  residentRow(t, resident, now) {
    const color = resident.status === "paused" ? t.idle || t.dim : t.working;
    return h_flex().id("resident-" + resident.id).pr(8).py(6).gap(8).flex_none().items_start()
      .child(div().w(3).h(30).flex_none())
      .child(this.badge(t, "r-" + resident.id, resident.agent, color))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).font_medium().text_color(t.foreground).child(resident.name))
          .child(this.pill(t, "state-r-" + resident.id, RESIDENT_PILLS[resident.status] || resident.status, color)))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(residentFacts(resident, now))));
  }

  // A resident free to run: the same row, with a green Run that launches it with its saved settings.
  availableRow(t, resident, tree) {
    const canStart = !(tree && tree.canStartResidents === false);
    return h_flex().id("available-" + resident.id).pr(8).py(6).gap(8).flex_none().items_center()
      .child(div().w(3).h(30).flex_none())
      .child(this.badge(t, "a-" + resident.id, resident.agent, t.idle || t.dim))
      .child(v_flex().flex_1().min_w(0).gap(2)
        .child(div().truncate().text_size(13).font_medium().text_color(t.foreground).child(resident.name))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(residentFacts(resident, Date.now()))))
      .child(h_flex().id("run-" + resident.id).h(24).px(10).flex_none().items_center().rounded(6).cursor_pointer()
        .text_size(12).font_medium().bg(t.done).text_color(t.background).opacity(canStart ? 1 : 0.45)
        .hover((st) => st.opacity(0.88))
        .on_click((_e, cx) => this.startResident(cx, resident, tree))
        .child("Run"));
  }

  // A small heading over a segment of rows.
  segment(t, id, label, count) {
    return h_flex().id("segment-" + id).px(8).h(26).gap(6).flex_none().items_center().text_size(11).font_medium().text_color(t.dim)
      .child(div().child(label)).child(div().child(String(count)));
  }

  // The Residents tab: those running, then those available to run.
  residentRows(t, residents, tree) {
    const segments = residentSegments(residents);
    const now = Date.now();
    const rows = [];
    if (segments.running.length > 0) {
      rows.push(this.segment(t, "running", "Running", segments.running.length));
      for (const resident of segments.running) rows.push(this.residentRow(t, resident, now));
    }
    if (segments.available.length > 0) {
      rows.push(this.segment(t, "available", "Available to run", segments.available.length));
      for (const resident of segments.available) rows.push(this.availableRow(t, resident, tree));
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
    for (const resident of available) rows.push(this.availableRow(t, resident, tree));
    return rows;
  }

  // The tab bar: each tab with its count, and an accent dot on Running while something waits on the person.
  tabBar(t, counts, waiting) {
    return h_flex().id("session-tabs").px(12).pb(6).gap(4).flex_none().items_center()
      .children(TABS.map((tab) => {
        const on = this.tab === tab.id;
        return h_flex().id("tab-" + tab.id).h(26).px(10).gap(6).flex_none().items_center().rounded(7).cursor_pointer()
          .text_size(12).font_medium()
          .bg(on ? t.raised || t.hover : t.surface)
          .text_color(on ? t.foreground : t.dim)
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.choose(cx, tab.id))
          .child(div().child(tab.label))
          .child(div().text_color(t.dim).child(String(counts[tab.id])))
          .when(tab.id === "running" && waiting, (el) => el.child(div().id("tab-needs").size(6).rounded(3).bg(t.blocked)));
      }));
  }

  render(cx) {
    const t = theme();
    const profile = this.profile();
    const state = profile ? treeStateFor(profile.id) : null;
    const tree = state && state.tree ? state.tree : null;
    const here = focused();
    const buckets = tree ? bucketTasks(tree.groups, here ? here.cwd : null) : { running: [], backlog: [] };
    const residents = tree && Array.isArray(tree.residents) ? tree.residents : [];
    const counts = { running: buckets.running.length, backlog: buckets.backlog.length, residents: residents.length };
    const waiting = buckets.running.some((entry) => needsYouMark(entry.task));
    let rows = [];
    if (this.picking) rows = this.picker(t, residents, tree);
    else if (this.tab === "residents") rows = this.residentRows(t, residents, tree);
    else for (const entry of buckets[this.tab]) rows.push(this.row(t, entry, tree));
    if (tree && rows.length === 0) rows.push(note(t, TABS.find((tab) => tab.id === this.tab).empty));
    return v_flex()
      .id("root")
      .size_full()
      .min_h(0)
      .bg(t.surface)
      .child(h_flex().flex_none().pr(12).items_center()
        .child(div().flex_1().child(heading(t, "Sessions", null, null)))
        .child(h_flex().gap(6)
          .child(button(t, "new-resident", "New resident", false, (cx) => { this.picking = true; cx.notify(); }))
          .child(button(t, "new-task", "New task", false, () => openNewTask()))))
      .when(!tree, (el) => el.child(treeProblem(t, this.profiles, profile, state)))
      .when(Boolean(tree) && !this.picking, (el) => el.child(this.tabBar(t, counts, waiting)))
      .child(v_flex().id("sessions-list").flex_1().min_h(0).px(8).overflow_y_scrollbar().children(rows));
  }
}
`;
