/**
 * The Workflow mod: one after-work run's board, opened as a pane beside the worker's terminal by
 * the Sessions panel's Board button (props: `{runId, taskId, title, terminal, session}`).
 *
 * Top, the Workflow, its status in words and the round out of its budget, with a meter. Then the
 * rounds as a grid: a column per round and a row per stage, each cell a segmented bar with one
 * segment per parallel step in the step's tone, so a glance says where every round stopped. Below,
 * the chosen round (the latest until the person picks one) as the same tree the Sessions row draws,
 * every step a button; a chosen step shows its status, why, its error or the reviewer's summary,
 * and the end of its command output. At the foot, the run's actions, drawn only when the daemon
 * offers them: Retry run, Grant rounds, Open session and Cancel run, which asks once more in place.
 * An errored step of the current round carries Rerun step, which is the daemon's retry aimed at
 * that step's attempt.
 *
 * The board is the daemon's view model (`GET /dispatch/workflow-runs/:id/board`, with the token),
 * read every two seconds while the window shows and not at all while it is hidden. Every action is
 * the dashboard's own `/api/workflow-runs/:id/*` call, with no token. The pane records itself under
 * its run in shared state so a second Board click focuses it.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

export const WORKFLOW_IMPORTS = 'import { View, div } from "gpui-kit";\nimport { v_flex, h_flex } from "gpui-base";';

export const WORKFLOW_JS = String.raw`
// ---- Pure decisions

const POLL_MS = 2000;
const TAIL_LINES = 40;

const enc = encodeURIComponent;
const boardPath = (runId) => "/dispatch/workflow-runs/" + enc(runId) + "/board";
const tailPath = (runId, attemptId, artifactId) =>
  "/dispatch/workflow-runs/" + enc(runId) + "/attempts/" + enc(attemptId) + "/tail?artifact=" + enc(artifactId) + "&lines=" + TAIL_LINES;
const actionPath = (runId, action) => "/api/workflow-runs/" + enc(runId) + "/" + action;

// A fresh request id per press: the daemon replays one it has seen instead of acting twice.
function requestId(kind, now, salt) {
  return "herdr-" + kind + "-" + now.toString(36) + "-" + salt;
}

// The pane this copy is: the focused workflow pane no other board has claimed, else the one
// unclaimed workflow pane. Null when that cannot be told.
function ownPane(list, claimed) {
  const taken = new Set(Object.values(claimed || {}));
  const free = list.filter((p) => p.mod === WORKFLOW_MOD && !taken.has(p.pane));
  const focusedFree = free.find((p) => p.focused);
  if (focusedFree) return focusedFree.pane;
  return free.length === 1 ? free[0].pane : null;
}

// The rows of the grid: the stage names of the round with the most stages, latest first on a tie,
// so a round that ran fewer stages (an Inspector-only round) still lines up under the others.
function gridRows(board) {
  let widest = [];
  for (const round of board.rounds) if (round.stages.length >= widest.length) widest = round.stages;
  return widest.map((stage) => stage.name);
}

// One cell: the stage's tone and a segment per parallel step, or null where the round had none.
function gridCell(round, index) {
  const stage = round.stages[index];
  if (!stage) return null;
  const steps = Array.isArray(stage.steps) && stage.steps.length > 0 ? stage.steps : [{ tone: stage.tone }];
  return { tone: stage.tone, segments: steps.map((step) => step.tone) };
}

// The round on show: the one the person chose while it still exists, else the latest.
function shownRound(board, chosen) {
  if (!board || board.rounds.length === 0) return -1;
  const at = board.rounds.findIndex((round) => round.submissionId === chosen);
  return at >= 0 ? at : board.rounds.length - 1;
}

// The step a "stage:step" key names in a round, or null.
function stepAt(round, key) {
  if (!round || !key) return null;
  const parts = key.split(":");
  const stage = round.stages[Number(parts[0])];
  if (!stage || parts[1] === "") return null;
  return (stage.steps || [])[Number(parts[1])] || null;
}

// The run's actions, in the order they are drawn, each only when the daemon offers it. Open
// session needs somewhere to go: a terminal here, or a session the daemon can bring forward.
function runActions(board, target) {
  const out = [];
  if (board.actions.retry) out.push({ id: "retry", label: "Retry run" });
  if (board.actions.grantRounds) {
    const n = board.actions.grantRounds;
    out.push({ id: "grant", label: "Grant " + n + (n === 1 ? " round" : " rounds") });
  }
  if (target && (target.terminal || target.session)) out.push({ id: "open", label: "Open session" });
  if (board.actions.cancel) out.push({ id: "cancel", label: "Cancel run" });
  return out;
}

// What an action sends, as the dashboard sends it.
function actionRequest(board, action, step, id) {
  if (action === "retry") return { path: actionPath(board.runId, "retry"), body: { requestId: id } };
  if (action === "rerun") return { path: actionPath(board.runId, "retry"), body: { requestId: id, nodeAttemptId: step.attemptId } };
  if (action === "grant") return { path: actionPath(board.runId, "grant-rounds"), body: { requestId: id, rounds: board.actions.grantRounds } };
  if (action === "cancel") return { path: actionPath(board.runId, "cancel"), body: { requestId: id } };
  return null;
}

const ACTION_DONE = {
  retry: "Retrying the run",
  rerun: "Rerunning the step",
  grant: "Granted more rounds",
  cancel: "Cancelled the run",
};

// The run status's colour: moving, stopped on the person, finished, or quiet.
function statusTone(status) {
  if (status === "running" || status === "capturing") return "running";
  if (status === "blocked" || status === "failed") return "failed";
  if (status === "completed") return "passed";
  return "waiting";
}

// The round meter's cells: the rounds spent, the one the run is on, and those left.
function meterCells(round, total) {
  const cells = [];
  const count = Math.max(total || 0, round || 0);
  for (let i = 1; i <= count; i += 1) cells.push(i < round ? "spent" : i === round ? "current" : "left");
  return cells;
}

// ---- The view

export default class MissionControlWorkflow extends View {
  init(_props, cx) {
    this.target = props() || {};
    this.daemon = null;
    this.board = null;
    this.trouble = null;
    this.chosenRound = null;
    this.selected = null;
    this.tails = {};
    this.busy = null;
    this.confirming = false;
    this.reading = false;
    if (checking()) return;
    this.claimPane();
    cx.spawn(async (cx) => {
      this.daemon = await loadDaemon();
      await this.refresh(cx);
    });
    cx.timer.every(POLL_MS, (cx) => {
      const shown = window();
      if (shown && shown.visible === false) return;
      this.refresh(cx);
    });
  }

  // Record this pane under its run, so a second Board click focuses it, and name it after the task.
  claimPane() {
    if (!this.target.runId) return;
    const boards = Object.assign({}, shared(KEYS.boards) || {});
    const pane = ownPane(panes(), boards);
    if (!pane) return;
    boards[this.target.runId] = pane;
    setShared(KEYS.boards, boards);
    run("pane.rename", { pane: pane, name: "Workflow · " + (this.target.title || "run") });
  }

  async refresh(cx) {
    if (this.reading || !this.target.runId) return;
    this.reading = true;
    const got = await daemonRead(this.daemon, boardPath(this.target.runId));
    this.reading = false;
    if (got.ok) {
      this.board = got.value;
      this.trouble = null;
    } else {
      this.trouble = got.reason === "other" && got.error ? { title: got.error, detail: "This run may have been removed." } : troubleFor(got);
    }
    this.readTail(cx);
    cx.notify();
  }

  // The chosen step's output end, read once per attempt and artifact.
  readTail(cx) {
    const round = this.board ? this.board.rounds[shownRound(this.board, this.chosenRound)] : null;
    const step = stepAt(round, this.selected);
    if (!step || !step.attemptId || step.outputs.length === 0) return;
    const key = step.attemptId + ":" + step.outputs[0].artifactId;
    if (this.tails[key]) return;
    this.tails[key] = { loading: true };
    cx.spawn(async (cx) => {
      const got = await daemonRead(this.daemon, tailPath(this.board.runId, step.attemptId, step.outputs[0].artifactId));
      this.tails[key] = got.ok
        ? { text: got.value.text, truncated: got.value.truncated, kind: step.outputs[0].kind }
        : { error: got.error || troubleFor(got).title };
      cx.notify();
    });
  }

  chooseRound(cx, round) {
    this.chosenRound = round.submissionId;
    this.selected = null;
    this.confirming = false;
    cx.notify();
  }

  chooseLine(cx, line) {
    const key = line.stage + ":" + (line.step === null ? "" : line.step);
    this.selected = this.selected === key ? null : key;
    this.readTail(cx);
    cx.notify();
  }

  act(cx, action, step) {
    if (action === "open") return this.openSession(cx);
    if (action === "cancel" && !this.confirming) {
      this.confirming = true;
      cx.notify();
      return;
    }
    this.confirming = false;
    const request = actionRequest(this.board, action, step, requestId(action, Date.now(), Math.random().toString(36).slice(2, 8)));
    if (!request || this.busy) return;
    this.busy = action;
    cx.notify();
    cx.spawn(async (cx) => {
      const got = await operatorCall(this.daemon, "POST", request.path, request.body);
      this.busy = null;
      if (got.ok) notify({ title: ACTION_DONE[action], body: this.target.title || "", level: "info" });
      else notify({ title: "Couldn't change the run", body: got.error || troubleFor(got).title, level: "warning" });
      await this.refresh(cx);
    });
  }

  openSession(cx) {
    if (this.target.terminal) {
      run("pane.focus", { terminal: this.target.terminal });
      return;
    }
    if (!this.target.session) return;
    cx.spawn(async (_cx) => {
      const got = await operatorCall(this.daemon, "POST", "/api/sessions/" + enc(this.target.session) + "/focus", {});
      if (!got.ok) notify({ title: "Couldn't open the session", body: got.error || troubleFor(got).title, level: "warning" });
    });
  }

  // The Workflow, its status and the round out of its budget, with a cell per round.
  header(t, board) {
    const tone = statusTone(board.status);
    return v_flex().id("board-head").px(14).pt(12).pb(10).gap(6).flex_none().border_b_1().border_color(t.border)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(14).font_semibold().text_color(t.foreground).child(board.workflow))
        .child(div().flex_none().text_size(11).text_color(t.dim).child("v" + board.version)))
      .child(h_flex().gap(8).items_center()
        .child(div().id("board-status").flex_none().text_size(11.5).font_medium().text_color(toneColorOf(t, tone))
          .when(tone === "running", (el) => el.child(div().flex_none().pr(4).frames(SPIN, 90).child(SPIN[0])))
          .child(board.statusLine))
        .child(div().flex_1())
        .when(board.round > 0, (el) => el
          .child(div().flex_none().text_size(11.5).text_color(t.muted || t.foreground).child(roundOf(board.round, board.maxRounds)))
          .child(h_flex().id("board-meter").gap(2).flex_none().items_center()
            .children(meterCells(board.round, board.maxRounds).map((cell, i) =>
              div().id("meter-" + i).w(6).h(10).rounded(1)
                .bg(cell === "spent" ? t.dim : cell === "current" ? toneColorOf(t, tone) : t.border))))));
  }

  // A small heading over a part of the board.
  label(t, id, text) {
    return div().id(id).px(14).pt(12).pb(6).flex_none().text_size(10.5).font_medium().text_color(t.dim).child(text);
  }

  // The rounds as columns and the stages as rows, a segmented cell per stage in each round.
  grid(t, board, shown) {
    const rows = gridRows(board);
    const names = v_flex().id("grid-names").flex_none().w(132).gap(4)
      .child(div().h(18))
      .children(rows.map((name, r) => div().id("grid-name-" + r).h(16).truncate().text_size(11).text_color(t.muted || t.foreground).child(name)));
    const columns = board.rounds.map((round, c) => {
      const on = c === shown;
      const latest = c === board.rounds.length - 1;
      return v_flex().id("grid-round-" + c).flex_none().gap(4).px(4).py(2).rounded(6).cursor_pointer()
        .border_1().border_color(on ? t.input || t.border : t.surface)
        .when(on, (el) => el.bg(t.raised || t.hover))
        .hover((s) => s.bg(t.hover))
        .accessibility_label("Show " + round.label)
        .on_click((_e, cx) => this.chooseRound(cx, round))
        .child(div().h(18).font_family(monoFont()).text_size(11).text_color(latest ? t.foreground : t.dim)
          .when(latest, (el) => el.font_semibold())
          .child("R" + round.round))
        .children(rows.map((_name, r) => {
          const cell = gridCell(round, r);
          if (!cell) return div().id("cell-" + c + "-" + r).h(16).text_size(11).text_color(t.border).child("–");
          return h_flex().id("cell-" + c + "-" + r).h(16).gap(1).items_center()
            .children(cell.segments.map((tone, s) => div().id("seg-" + c + "-" + r + "-" + s).w(7).h(10).rounded(2)
              .bg(tone === "waiting" ? t.border : toneColorOf(t, tone))
              .when(tone === "running", (el) => el.loop("opacity", { from: 0.35, to: 1, period: 1200 }))));
        }));
    });
    return h_flex().id("board-grid").px(10).gap(2).items_start().overflow_x_scrollbar()
      .child(names)
      .children(columns);
  }

  // The chosen step: its status, why, its error or summary, the end of its output, and Rerun step.
  stepCard(t, round, step) {
    const color = toneColorOf(t, step.errored ? "failed" : step.tone);
    const output = step.attemptId && step.outputs.length > 0 ? this.tails[step.attemptId + ":" + step.outputs[0].artifactId] : null;
    return v_flex().id("step-card").mx(14).mt(8).p(12).gap(6).flex_none().rounded(8).border_1().border_color(t.border).bg(t.background)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().min_w(0).whitespace_normal().text_size(12.5).font_medium().text_color(t.foreground).child(step.name))
        .child(div().flex_none().text_size(11).text_color(color).child(step.errored ? "Error" : step.label)))
      .when(Boolean(step.reason), (el) => el.child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(step.reason)))
      .when(Boolean(step.error), (el) => el.child(div().whitespace_normal().text_size(11.5).text_color(t.blocked).child(step.error)))
      .when(Boolean(step.summary), (el) => el.child(div().whitespace_normal().text_size(11.5).text_color(t.foreground).child(step.summary)))
      .when(Boolean(output), (el) => el.child(this.outputBlock(t, output)))
      .when(step.rerun, (el) => el.child(h_flex().pt(4)
        .child(button(t, "rerun-step", this.busy === "rerun" ? "Rerunning…" : "Rerun step", true, (cx) => this.act(cx, "rerun", step)))));
  }

  // The end of a check's output, in the terminal font.
  outputBlock(t, output) {
    if (output.loading) return div().id("output").text_size(11).text_color(t.dim).child("Reading output…");
    if (output.error) return div().id("output").whitespace_normal().text_size(11).text_color(t.dim).child("Output unavailable: " + output.error);
    return v_flex().id("output").gap(2)
      .child(div().text_size(10.5).text_color(t.dim).child((output.truncated ? "Last lines of " : "") + output.kind))
      .child(div().id("output-text").max_h(220).overflow_y_scrollbar().p(8).rounded(6).bg(t.canvas || t.surface)
        .font_family(monoFont()).text_size(11).whitespace_normal().text_color(t.foreground).child(output.text || "(empty)"));
  }

  // The run's actions, with Cancel run asking once more in place.
  footer(t, board) {
    const actions = runActions(board, this.target);
    if (actions.length === 0) return null;
    if (this.confirming) {
      return h_flex().id("board-actions").px(14).py(10).gap(8).flex_none().items_center().border_t_1().border_color(t.border)
        .child(div().flex_1().text_size(12).text_color(t.foreground).child("Cancel the run? Its work so far is kept."))
        .child(button(t, "cancel-no", "Keep it", false, (cx) => { this.confirming = false; cx.notify(); }))
        .child(button(t, "cancel-yes", "Cancel run", true, (cx) => this.act(cx, "cancel", null)));
    }
    return h_flex().id("board-actions").px(14).py(10).gap(8).flex_none().items_center().border_t_1().border_color(t.border)
      .children(actions.map((action, i) => button(t, "action-" + action.id, this.busy === action.id ? action.label + "…" : action.label,
        i === 0 && action.id !== "open" && action.id !== "cancel", (cx) => this.act(cx, action.id, null))));
  }

  render(cx) {
    const t = theme();
    const root = v_flex().id("root").size_full().min_h(0).bg(t.surface);
    const board = this.board;
    if (!this.target.runId) return root.child(note(t, "This pane has no workflow run to show."));
    if (!board) {
      if (this.trouble) {
        return root.child(v_flex().px(16).pt(14).gap(2)
          .child(div().whitespace_normal().text_size(12).text_color(t.blocked).child(this.trouble.title))
          .child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(this.trouble.detail)));
      }
      return root.child(note(t, "Reading the workflow…"));
    }
    const shown = shownRound(board, this.chosenRound);
    const round = board.rounds[shown] || null;
    const step = stepAt(round, this.selected);
    const footer = this.footer(t, board);
    return root
      .child(this.header(t, board))
      .when(Boolean(this.trouble), (el) => el.child(div().px(14).pt(6).text_size(11).text_color(t.blocked).child(this.trouble.title)))
      .child(v_flex().id("board-body").flex_1().min_h(0).pb(12).overflow_y_scrollbar()
        .child(this.label(t, "label-rounds", "ROUNDS"))
        .child(this.grid(t, board, shown))
        .when(Boolean(round), (el) => el
          .child(this.label(t, "label-round", round.label.toUpperCase() + (shown === board.rounds.length - 1 ? " · NOW" : "")))
          .child(round.stages.length > 0
            ? div().px(10).child(pipelineTree(t, "board", round.stages, round.current, (line, cx) => this.chooseLine(cx, line), this.selected))
            : note(t, "This round ran no stage of the Workflow.")))
        .when(Boolean(step), (el) => el.child(this.stepCard(t, round, step))))
      .when(Boolean(footer), (el) => el.child(footer));
  }
}
`;
