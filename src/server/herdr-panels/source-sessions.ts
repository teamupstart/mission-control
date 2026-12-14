/**
 * The Sessions mod: the selected daemon's tasks in collapsible sections (Running, Ready, Backlog,
 * Done), read from the tree the Status mod keeps in Herdr's shared state. A click jumps to the
 * task's terminal; nothing expands inline.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

export const SESSIONS_IMPORTS = 'import { View, div } from "gpui-kit";\nimport { v_flex, h_flex } from "gpui-base";';

export const SESSIONS_JS = String.raw`
// ---- Pure decisions

const SECTIONS = [
  { id: "running", label: "Running", empty: "Nothing is running." },
  { id: "ready", label: "Ready", empty: "Nothing is ready." },
  { id: "backlog", label: "Backlog", empty: "The backlog is empty." },
  { id: "done", label: "Done", empty: "Nothing is done yet." },
];
// Done starts folded: it is history, and it only grows.
const FOLDED_BY_DEFAULT = ["done"];

// The daemon's own word for what a task is doing now decides its section: Running is Running,
// Idle (a worker at its prompt) is Ready, Backlog is Backlog.
const LABEL_SECTION = { Running: "running", Idle: "ready", Backlog: "backlog" };
// What waits on the person (Needs you, Blocked, Failed) has no section of its own, so the inbox
// state says where it sits: a request or block holds a task that is still in flight, so it stays
// in Running; a ready task is Ready; a queued one is Backlog; a shelved or failed one is Done.
const STATE_SECTION = { running: "running", waiting: "running", blocked: "running", ready: "ready", queued: "backlog", shelved: "done", failed: "done" };
const NEEDS_LABELS = ["Needs you", "Blocked", "Failed"];

function sectionOf(task) {
  return LABEL_SECTION[task.label] || STATE_SECTION[task.state] || "done";
}

// A task that waits on the person carries a "needs you" mark wherever it sits.
const needsYouMark = (task) => NEEDS_LABELS.indexOf(task.label) >= 0;

// The tree's tasks in the four sections, each row with its repository's name. Inside a section
// the tree's own order stands (most recently changed first), with the space's own repository
// first.
function bucketTasks(groups, cwd) {
  const sections = SECTIONS.map((s) => ({ id: s.id, label: s.label, empty: s.empty, rows: [] }));
  for (const group of homeFirst(groups || [], (g) => g.root, cwd)) {
    for (const task of group.tasks) {
      sections.find((s) => s.id === sectionOf(task)).rows.push({ task: task, repo: group.name });
    }
  }
  return sections;
}

// What a click on a row does: focus the Herdr terminal that runs a session, else ask mctl to open
// it, else nothing (an ended session has nothing to show).
function openTarget(task) {
  const session = task.sessions.find((s) => s.openable);
  if (!session) return null;
  if (session.terminal) return { kind: "focus", terminal: session.terminal };
  return { kind: "open", session: session.id };
}

// How long ago, in the largest whole unit: "now", "5m", "3h", "2d". Empty when the daemon sent no time.
function ageOf(changedAt, now) {
  if (typeof changedAt !== "number") return "";
  const minutes = Math.max(0, Math.floor((now - changedAt) / 60000));
  if (minutes < 1) return "now";
  if (minutes < 60) return minutes + "m";
  if (minutes < 1440) return Math.floor(minutes / 60) + "h";
  return Math.floor(minutes / 1440) + "d";
}

// The row's second line: its repository, its branch when a session has one, and its age.
function placeOf(entry, now) {
  return [entry.repo, entry.task.branch, ageOf(entry.task.changedAt, now)].filter(Boolean).join(" · ");
}

function foldedFromStorage(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.filter((id) => typeof id === "string");
  } catch (e) {}
  return FOLDED_BY_DEFAULT.slice();
}

// ---- The view

export default class MissionControlSessions extends View {
  init(_props, cx) {
    this.profiles = [];
    this.folded = new Set(foldedFromStorage(localStorage.getItem("folded")));
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.profiles = await loadProfiles();
      cx.notify();
    });
  }

  profile() {
    return resolveDaemon(this.profiles, shared(KEYS.daemon));
  }

  toggle(cx, id) {
    if (this.folded.has(id)) this.folded.delete(id);
    else this.folded.add(id);
    localStorage.setItem("folded", JSON.stringify(Array.from(this.folded)));
    cx.notify();
  }

  open(cx, task) {
    const target = openTarget(task);
    if (!target) return;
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

  // A row: the status dot, the title (with a mark when it waits on the person), then the
  // repository, what it is and runs on, its after-work and that run's stages.
  row(t, entry) {
    const task = entry.task;
    const target = openTarget(task);
    return h_flex()
      .id("task-" + task.id)
      .px(8)
      .py(5)
      .gap(8)
      .flex_none()
      .rounded(8)
      .items_start()
      .when(Boolean(target), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => this.open(cx, task)))
      .child(div().pt(5).child(dot(t, statusColor(t, task.status))))
      .child(v_flex().flex_1().min_w(0).gap(1)
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).truncate().text_size(13).text_color(target ? t.foreground : t.muted).child(task.title))
          .when(needsYouMark(task), (el) => el.child(div().id("needs-" + task.id).flex_none().px(6).rounded(5).border_1()
            .border_color(t.blocked).text_size(11).text_color(t.blocked).child("needs you"))))
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(placeOf(entry, Date.now())))
        .child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(task.line))
        .child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(task.afterWork))
        .when(task.stages.length > 0, (el) => el.child(this.pipeline(t, task))));
  }

  section(t, section) {
    const folded = this.folded.has(section.id);
    const rows = [
      h_flex().id("section-" + section.id).px(8).h(28).gap(6).flex_none().items_center().rounded(6)
        .cursor_pointer().hover((s) => s.bg(t.hover)).text_size(11.5).font_medium()
        .on_click((_e, cx) => this.toggle(cx, section.id))
        .child(div().w(10).text_color(t.dim).child(folded ? "▸" : "▾"))
        .child(div().text_color(t.dim).child(section.label))
        .child(div().text_color(t.dim).child(String(section.rows.length))),
    ];
    if (!folded) {
      if (section.rows.length === 0) rows.push(note(t, section.empty));
      for (const entry of section.rows) rows.push(this.row(t, entry));
    }
    return rows;
  }

  render(cx) {
    const t = theme();
    const profile = this.profile();
    const state = profile ? treeStateFor(profile.id) : null;
    const tree = state && state.tree ? state.tree : null;
    const here = focused();
    const sections = tree ? bucketTasks(tree.groups, here ? here.cwd : null) : [];
    const rows = [];
    for (const section of sections) for (const row of this.section(t, section)) rows.push(row);
    return v_flex()
      .id("root")
      .size_full()
      .min_h(0)
      .bg(t.surface)
      .child(h_flex().flex_none().pr(12).items_center()
        .child(div().flex_1().child(heading(t, "Sessions", null, null)))
        .child(button(t, "new-task", "New task", false, () => openNewTask())))
      .when(!tree, (el) => el.child(treeProblem(t, this.profiles, profile, state)))
      .child(v_flex().id("sessions-list").flex_1().min_h(0).px(8).overflow_y_scrollbar().children(rows));
  }
}
`;
