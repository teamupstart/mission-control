/**
 * The helper source every Herdr panel mod carries. Mods cannot import each other, so
 * `mods.ts` concatenates this text into each `main.js`; what the tests run is what ships.
 *
 * Written as plain JavaScript in a raw string, with no backticks and no template placeholders,
 * so it sits in the string unchanged (a test holds that line). Functions here are pure unless
 * their comment says otherwise: they take what they read as arguments, so a test can call them
 * without the app.
 */

/** The `herdr` module names every panel mod imports, so the shared helpers can use any of them. */
export const HERDR_IMPORT =
  'import { exec, props, theme, notify, playSound, setBadge, run, focused, shared, setShared, appHome, readTextFile, window, openOverlay, closeOverlay, checking, nextCommand, home, settings, panes } from "herdr";';

export const SHARED_JS = String.raw`
// ---- Names the panels agree on (src/server/herdr-panels/names.ts)

const KEYS = {
  tree: "mission-control.tree",
  health: "mission-control.health",
  needs: "mission-control.needs",
  focusRequest: "mission-control.focus-request",
  boards: "mission-control.boards",
};
const NEW_TASK_MOD = "mission-control-new-task";
const WORKFLOW_MOD = "mission-control-workflow";
const DAEMON_FILE = "mods/mission-control-panels/daemon.json";

const CALL_TIMEOUT_MS = 30000;
const ANSWER_TIMEOUT_MS = 20000;

const wait = (cx, ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve()));

const str = (value) => (typeof value === "string" ? value : "");

// ---- The daemon: <app home>/mods/mission-control-panels/daemon.json

// The daemon the install named, or null: a loopback address and an absolute token path, nothing else.
function parseDaemon(source) {
  let doc = null;
  try { doc = JSON.parse(source); } catch (e) { return null; }
  if (!doc || !/^http:\/\/127\.0\.0\.1:\d+$/.test(str(doc.url)) || !str(doc.tokenFile).startsWith("/")) return null;
  return { url: doc.url, tokenFile: doc.tokenFile };
}

// Reads the daemon file; an absent or unreadable one is no daemon, which the panels say in words.
async function loadDaemon() {
  try {
    const source = await readTextFile(appHome() + "/" + DAEMON_FILE);
    return source === null || source === undefined ? null : parseDaemon(source);
  } catch (e) {
    return null;
  }
}

// The port in the daemon's url, or "".
function portOf(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/:?#]+:(\d+)/i.exec(url || "");
  return m ? m[1] : "";
}

// The dashboard's address, which a request's link (a dashboard path) is opened against.
const dashboardUrl = (daemon) => (daemon ? daemon.url + "/" : "http://127.0.0.1:7317/");

// ---- Failures, as the person reads them

// What went wrong, as the person reads it: what is the matter, then what to do. Keyed by the
// transport failure, so the panel can give a short recovery message.
const TROUBLE = {
  "no-daemon": ["These panels aren't connected to Mission Control.", "Run Setup in Mission Control to add them again."],
  "no-run": ["The panels couldn't connect.", "Run Setup in Mission Control again."],
  unreachable: ["Mission Control isn't running.", "Open it and this panel fills in on its own."],
  token: ["Mission Control didn't accept the panels' connection.", "Run Setup in Mission Control again."],
  "preview-off": ["Headless mode is off.", "Turn it on in Mission Control's feature flags."],
  "update-daemon": ["Update Mission Control to use this here.", "This Mission Control does not have what the panel asked for."],
  unreadable: ["These panels and Mission Control are out of step.", "Run Setup in Mission Control again."],
};

// The trouble to show for a failed call: a known reason in plain words, anything else as said.
function troubleFor(got) {
  const known = TROUBLE[got.reason];
  if (known) return { title: known[0], detail: known[1] };
  return { title: "Mission Control can't be read right now.", detail: got.error || "It will try again in a moment." };
}

// ---- Daemon HTTP: two doors, as the daemon keeps them
//
// Reads of the daemon's view models (/dispatch/inbox, /dispatch/residents/profiles) are a client's,
// as mctl's and the Claude Code mod's are, and carry the token. Everything the person does is an
// /api call with no token, as the dashboard's are: the daemon takes a loopback request without
// the token as the operator, and one with it as an agent that cannot answer for them.
//
// Herdr's mod runtime provides exec. The token passes through curl's stdin, outside argv and the
// mod's JS. curl config, redirects and proxies are off, and only loopback is contacted.
const CURL_READ = [
  'LC_ALL=C; export LC_ALL',
  'IFS= read -r token < "$1" || [ -n "$token" ] || exit 78',
  'case "$token" in ""|*[![:print:]]*) exit 78 ;; esac',
  'shift',
  'printf "x-harness-token: %s\\n" "$token" | /usr/bin/curl --disable --silent --show-error --noproxy "*" --proto "=http" --header @- --header "x-harness-surface: cli" --write-out "\\n%{http_code}" "$@"',
].join("\n");
const CURL_OPERATOR = [
  'LC_ALL=C; export LC_ALL',
  '/usr/bin/curl --disable --silent --show-error --noproxy "*" --proto "=http" --write-out "\\n%{http_code}" "$@"',
].join("\n");

function failedCall(reason, error) {
  return { ok: false, value: null, reason: reason, error: error || null };
}

// What one curl run answered. A 2xx without JSON is the dashboard page the daemon serves for a
// path it does not know: a Mission Control too old for the call, not a broken one.
function answerOf(r) {
  if (r.code === 78) return failedCall("token");
  if (r.code !== 0) return failedCall("unreachable");
  const marker = r.stdout.lastIndexOf("\n");
  const status = Number(r.stdout.slice(marker + 1));
  let value = null;
  try { value = JSON.parse(r.stdout.slice(0, marker)); } catch (e) { /* not JSON */ }
  if (status === 401) return failedCall("token");
  if (status === 404 && value && value.feature === "headless-mode") return failedCall("preview-off");
  if (status === 404 && value === null) return failedCall("update-daemon");
  if (status >= 200 && status < 300 && value !== null && typeof value === "object") {
    return { ok: true, value: value, reason: null, error: null };
  }
  if (status >= 200 && status < 300) return failedCall("update-daemon");
  return Object.assign(failedCall("other", value && typeof value.error === "string" ? value.error : null), { value: value });
}

async function curl(script, lead, daemon, method, path, timeout, body) {
  if (!daemon) return failedCall("no-daemon");
  const args = ["-c", script, "mission-control"].concat(lead, ["--max-time", String(timeout / 1000), "--request", method]);
  if (body !== undefined) args.push("--header", "content-type: application/json", "--data-binary", JSON.stringify(body));
  args.push("--url", daemon.url + path);
  try {
    return answerOf(await exec("/bin/sh", args, { timeout: timeout + 2000 }));
  } catch (e) {
    return failedCall("no-run");
  }
}

// A read of a daemon view model, with the token.
function daemonRead(daemon, path, timeout) {
  return curl(CURL_READ, daemon ? [daemon.tokenFile] : [], daemon, "GET", path, timeout || CALL_TIMEOUT_MS);
}

// An operator call on /api, as the dashboard makes it: no token.
function operatorCall(daemon, method, path, body, timeout) {
  return curl(CURL_OPERATOR, [], daemon, method, path, timeout || CALL_TIMEOUT_MS, body);
}

// ---- Shared state

// What the status mod last wrote: the tree, or why there is none.
function treeState() {
  const state = shared(KEYS.tree);
  return state && typeof state === "object" ? state : null;
}

// ---- Small helpers

// Whether a folder lies in a repository root, so this repository's work sorts first.
function within(folder, root) {
  if (!folder || !root) return false;
  return folder === root || folder.indexOf(root.charAt(root.length - 1) === "/" ? root : root + "/") === 0;
}

// A stable partition: what is in the folder's repository first, the rest after, each in its order.
function homeFirst(list, rootOf, cwd) {
  if (!cwd) return list.slice();
  const here = list.filter((x) => within(cwd, rootOf(x)));
  return here.concat(list.filter((x) => !within(cwd, rootOf(x))));
}

// A dashboard path ("/?plan=...") against the dashboard's address; a full link as it is.
function dashboardLink(tree, link) {
  const base = (tree && tree.dashboardUrl) || dashboardUrl(null);
  if (!link) return base;
  if (/^https?:/.test(link)) return link;
  return base.replace(/\/+$/, "") + "/" + link.replace(/^\/+/, "");
}

// The same dialog the tab bar's New task command opens.
function openNewTask() {
  openOverlay({ mod: NEW_TASK_MOD, kind: "dialog", width: 580 });
}

// ---- Drawing

// The theme colour of a tone word: ok, bad, off, neutral or amber.
function toneColor(t, tone) {
  if (tone === "ok") return t.done;
  if (tone === "bad") return t.blocked;
  if (tone === "amber") return t.ansi3 || t.working;
  if (tone === "neutral") return t.dim;
  return t.unknown || t.idle || t.dim;
}

// The colour of a tree status word: the app's own words, so the theme names them already.
function statusColor(t, status) {
  return { working: t.working, blocked: t.blocked, done: t.done }[status] || t.idle || t.dim;
}

function dot(t, color) {
  return div().size(8).mx(2).flex_none().rounded(4).bg(color);
}

// A label longer than the panel is cut with an ellipsis instead of running out of it.
function button(t, id, label, primary, onClick) {
  return h_flex().id(id).h(26).px(10).flex_none().max_w_full().overflow_hidden().items_center().rounded(7).cursor_pointer()
    .text_size(12).border_1()
    .border_color(primary ? t.solid || t.accent : t.input || t.border)
    .bg(primary ? t.solid || t.accent : t.raised || t.surface)
    .text_color(primary ? t.solid_foreground || t.background : t.foreground)
    .hover((s) => s.opacity(0.88))
    .on_click((_e, cx) => onClick(cx))
    .child(div().truncate().child(label));
}

function heading(t, label, count, color) {
  return h_flex().px(16).h(40).pt(12).pb(4).gap(6).flex_none().items_center().text_size(11.5).font_medium()
    .child(div().text_color(color || t.dim).child(label))
    .when(count !== null && count !== undefined, (el) => el.child(div().text_color(t.dim).child(String(count))));
}

function note(t, message) {
  return div().px(16).py(4).whitespace_normal().text_size(12).text_color(t.dim).child(message);
}

// What a panel says when it has no tree: not set up, the daemon's trouble in words, or nothing yet.
function treeProblem(t, daemon, state) {
  if (!daemon) {
    return v_flex().px(16).pb(6).gap(2)
      .child(div().text_size(12).text_color(t.blocked).child("Mission Control isn't set up for this Herdr."))
      .child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child("Run Setup in Mission Control, then this panel fills in."));
  }
  if (state && state.error) {
    return v_flex().px(16).pb(6).gap(2)
      .child(div().whitespace_normal().text_size(12).text_color(t.blocked).child(state.error.title))
      .child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(state.error.detail));
  }
  return note(t, "Reading Mission Control…");
}

// ---- A workflow run's pipeline, drawn as a tree (the Sessions row and the workflow pane)
//
//   ✓ Checks
//   │ ├─ ✓ typecheck
//   │ └─ ✓ unit tests
//   ⠹ Review
//   │ ├─ ⠹ Security reviewer
//   │ └─ ✕ Test reviewer      Changes requested
//   · Ship
//
// One line per stage and one per parallel step under it. The rail joins a stage to the next, so a
// stage's steps hang off a spine that ends at the last stage. A stage that is its one step (a
// single reviewer, a session action) is drawn once.

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TONE_GLYPHS = { passed: "✓", failed: "✕", stopped: "↺", waiting: "·", running: SPIN[0] };

// A tone's glyph; a running one is turned natively by the frames it is drawn with.
const toneGlyph = (tone) => TONE_GLYPHS[tone] || "·";

// A stage or step tone in the theme's colours; waiting and carried are quiet.
function toneColorOf(t, tone) {
  return { passed: t.done, running: t.working, failed: t.blocked }[tone] || t.dim;
}

// The words after a step: what went wrong or why it did not run. Running and passing say it by glyph.
function stepNote(step) {
  if (step.errored) return "Error";
  return step.tone === "failed" || step.tone === "stopped" ? step.label || "" : "";
}

// The tree's lines, in order. A stage line carries its index, a step line its stage's and its own.
function pipelineLines(stages, current) {
  const lines = [];
  stages.forEach((stage, i) => {
    const lastStage = i === stages.length - 1;
    lines.push({ kind: "stage", stage: i, step: null, rail: "", tone: stage.tone, name: stage.name, note: "", current: i === current });
    const steps = Array.isArray(stage.steps) ? stage.steps : [];
    if (steps.length === 1 && steps[0].name === stage.name) {
      lines[lines.length - 1].note = stepNote(steps[0]);
      lines[lines.length - 1].step = 0;
      return;
    }
    steps.forEach((step, n) => {
      const rail = (lastStage ? "   " : "│  ") + (n === steps.length - 1 ? "└─ " : "├─ ");
      lines.push({ kind: "step", stage: i, step: n, rail: rail, tone: step.tone, name: step.name, note: stepNote(step), current: false });
    });
  });
  return lines;
}

// The person's terminal font, so the rails line up; a monospace one when they have none.
const monoFont = () => {
  const s = settings();
  return (s && s.font_family) || "JetBrains Mono";
};

// The tree. onLine, when given, makes each line a button: (line, cx) => ...; selected names a line
// by "stage:step" to mark it.
function pipelineTree(t, key, stages, current, onLine, selected) {
  return v_flex().id("tree-" + key).font_family(monoFont()).text_size(11.5)
    .children(pipelineLines(stages, current).map((line, i) => {
      const color = toneColorOf(t, line.tone);
      const id = "line-" + key + "-" + i;
      const at = line.stage + ":" + (line.step === null ? "" : line.step);
      return h_flex().id(id).h(19).px(4).gap(0).flex_none().items_center().rounded(4)
        .when(Boolean(onLine), (el) => el.cursor_pointer().hover((s) => s.bg(t.hover)).on_click((_e, cx) => onLine(line, cx)))
        .when(selected === at, (el) => el.bg(t.selected || t.raised))
        .accessibility_label((line.kind === "stage" ? "Stage " : "Step ") + line.name + ": " + (line.note || line.tone))
        .when(line.rail !== "", (el) => el.child(div().flex_none().text_color(t.border).child(line.rail)))
        .child(div().id(id + "-glyph").w(16).flex_none().text_color(color)
          .when(line.tone === "running", (g) => g.frames(SPIN, 90))
          .child(toneGlyph(line.tone)))
        .child(div().flex_1().min_w(0).truncate()
          .text_color(line.kind === "stage" && (line.current || line.tone === "failed") ? t.foreground : line.tone === "waiting" ? t.dim : t.muted || t.foreground)
          .when(line.kind === "stage", (el) => el.font_medium())
          .child(line.name))
        .when(Boolean(line.note), (el) => el.child(div().flex_none().pl(8).text_color(color).child(line.note)));
    }));
}

// "Round 2 of 5", or nothing before the first round.
function roundOf(current, total) {
  if (!current || current < 1) return "";
  return "Round " + current + " of " + Math.max(total || 0, current);
}

// Where the run is: the stage it is on and its place, else how many stages passed.
function stageSummary(stages, current) {
  if (current !== null && current !== undefined && stages[current]) return stages[current].name + " (" + (current + 1) + "/" + stages.length + ")";
  return stages.filter((stage) => stage.tone === "passed").length + "/" + stages.length + " passed";
}

// The board pane for a run: the pane already showing it when there is one, else a new one split to
// the right of the worker's terminal (or of the focused pane when the worker is not in this app).
function openBoard(target) {
  const boards = shared(KEYS.boards) || {};
  const known = boards[target.runId];
  if (known && panes().some((p) => p.pane === known)) {
    run("pane.focus", { pane: known });
    return "focused";
  }
  const beside = target.terminal ? panes().find((p) => p.terminal === target.terminal) : null;
  const args = { direction: "right", mod: WORKFLOW_MOD, props: target };
  if (beside) args.pane = beside.pane;
  run("pane.split", args);
  return "opened";
}
`;
