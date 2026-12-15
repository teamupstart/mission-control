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
  'import { exec, props, theme, notify, playSound, setBadge, run, focused, shared, setShared, appHome, readTextFile, window, openOverlay, closeOverlay, checking, nextCommand, home } from "herdr";';

export const SHARED_JS = String.raw`
// ---- Names the panels agree on (src/server/mux-presence/herdr-panels/names.ts)

const KEYS = {
  daemon: "mission-control.daemon",
  tree: "mission-control.tree",
  health: "mission-control.health",
  needs: "mission-control.needs",
  focusRequest: "mission-control.focus-request",
};
const NEW_TASK_MOD = "mission-control-new-task";
const DAEMONS_FILE = "mods/mission-control-panels/daemons.json";

// A tree read waits up to 50 s for a change; curl's limit sits above that.
const TREE_TIMEOUT_MS = 70000;
const CALL_TIMEOUT_MS = 30000;
const ANSWER_TIMEOUT_MS = 20000;

const wait = (cx, ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve()));

// ---- Daemon profiles: <app home>/mods/mission-control-panels/daemons.json

const str = (value) => (typeof value === "string" ? value : "");

// Keep earlier profiles visible so they can tell the operator to register again.
function parseDaemons(source) {
  let doc = null;
  try { doc = JSON.parse(source); } catch (e) { return []; }
  const list = doc && Array.isArray(doc.daemons) ? doc.daemons : [];
  const out = [];
  for (const d of list) {
    if (!d || typeof d.id !== "string" || d.id === "") continue;
    if (out.some((p) => p.id === d.id)) continue;
    out.push({
      id: d.id,
      label: str(d.label) || d.id,
      title: str(d.title) || "Mission Control",
      url: str(d.url),
      tokenFile: str(d.tokenFile),
      key: str(d.key),
    });
  }
  return out;
}

// The profile the panels follow: the selected id when it is there, else prod, else the first.
function resolveDaemon(profiles, id) {
  return profiles.find((p) => p.id === id) || profiles.find((p) => p.id === "prod") || profiles[0] || null;
}

// Reads the profiles; an absent or unreadable file is no profiles, which the panels say in words.
async function loadProfiles() {
  try {
    const source = await readTextFile(appHome() + "/" + DAEMONS_FILE);
    return source === null || source === undefined ? [] : parseDaemons(source);
  } catch (e) {
    return [];
  }
}

// The port in a profile's url, or "".
function portOf(url) {
  const m = /^[a-z][a-z0-9+.-]*:\/\/[^/:?#]+:(\d+)/i.exec(url || "");
  return m ? m[1] : "";
}

// prod is the one the person means by default, so it is the quiet one; any other label is amber.
function labelTone(label) {
  return label === "prod" ? "neutral" : "amber";
}

// ---- Failures, as the person reads them

// What went wrong, as the person reads it: what is the matter, then what to do. Keyed by the
// transport failure, so the panel can give a short recovery message.
const TROUBLE = {
  "no-profile": ["Connect these panels to Mission Control.", "Run Setup in Mission Control again to register this daemon."],
  "no-run": ["The panels couldn't connect.", "Run Setup in Mission Control again."],
  unreachable: ["Mission Control isn't running.", "Open it and this panel fills in on its own."],
  token: ["Mission Control didn't accept the panels' connection.", "Run Setup in Mission Control again."],
  "preview-off": ["Headless mode is off.", "Turn it on in Mission Control's feature flags."],
  "update-daemon": ["Update Mission Control to connect these panels.", "This daemon does not have the Herdr routes."],
  unreadable: ["These panels and Mission Control are out of step.", "Run Setup in Mission Control again."],
};

// The trouble to show for a failed read: a known reason in plain words, anything else as said.
function troubleFor(got) {
  const known = TROUBLE[got.reason];
  if (known) return { title: known[0], detail: known[1] };
  return { title: "Mission Control can't be read right now.", detail: got.error || "It will try again in a moment." };
}

// The same, with the daemon it is about in front: two daemons can be running at once.
function troubleLine(profile, trouble) {
  return profile ? profile.label + ": " + trouble.title : trouble.title;
}

// ---- Daemon HTTP

// Herdr's mod runtime provides exec. Pass the token through curl's stdin, outside argv and
// the mod's JS. Disable curl config, redirects and proxies, and only contact loopback.
const CURL_DAEMON = [
  'LC_ALL=C; export LC_ALL',
  'IFS= read -r token < "$1" || [ -n "$token" ] || exit 78',
  'case "$token" in ""|*[![:print:]]*) exit 78 ;; esac',
  'shift',
  'printf "x-harness-token: %s\\n" "$token" | /usr/bin/curl --disable --silent --show-error --noproxy "*" --proto "=http" --header @- --header "x-harness-surface: cli" --write-out "\\n%{http_code}" "$@"',
].join("\n");

function failedCall(reason, error) {
  return { ok: false, value: null, reason: reason, error: error || null };
}

async function daemonCall(profile, path, timeout, body) {
  if (!profile || !profile.tokenFile.startsWith("/") || !/^http:\/\/127\.0\.0\.1:\d+$/.test(profile.url)) {
    return failedCall("no-profile");
  }
  const args = ["-c", CURL_DAEMON, "mission-control", profile.tokenFile, "--max-time", String(timeout / 1000)];
  if (body !== undefined) args.push("--header", "content-type: application/json", "--data-binary", JSON.stringify(body));
  args.push("--url", profile.url + path);
  try {
    const r = await exec("/bin/sh", args, { timeout: timeout + 2000 });
    if (r.code === 78) return failedCall("token");
    if (r.code !== 0) return failedCall("unreachable");
    const marker = r.stdout.lastIndexOf("\n");
    const status = Number(r.stdout.slice(marker + 1));
    let value = null;
    try { value = JSON.parse(r.stdout.slice(0, marker)); } catch (e) { /* non-JSON response */ }
    if (status === 401) return failedCall("token");
    if (status === 404 && value && value.feature === "headless-mode") return failedCall("preview-off");
    if (status === 404 && !value) return failedCall("update-daemon");
    if (status >= 200 && status < 300 && value && typeof value === "object") {
      return { ok: true, value: value, reason: null, error: null };
    }
    if (status >= 200 && status < 300) {
      return failedCall(path.startsWith("/dispatch/herdr/") ? "update-daemon" : "unreadable");
    }
    return failedCall("other", value && typeof value.error === "string" ? value.error : null);
  } catch (e) {
    return failedCall("no-run");
  }
}

// ---- Shared state

// What the status mod last wrote for this daemon, or null: a tree written for the other daemon
// is never shown under this one.
function treeStateFor(id) {
  const state = shared(KEYS.tree);
  return state && typeof state === "object" && state.daemon === id ? state : null;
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
  const base = (tree && tree.dashboardUrl) || "http://127.0.0.1:7317/";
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

// What a panel says when it has no tree: nothing yet, or the daemon's trouble in words.
function treeProblem(t, profiles, profile, state) {
  if (profiles.length === 0) {
    return v_flex().px(16).pb(6).gap(2)
      .child(div().text_size(12).text_color(t.blocked).child("Mission Control isn't set up for this Herdr."))
      .child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child("Run Setup in Mission Control, then this panel fills in."));
  }
  if (state && state.error) {
    return v_flex().px(16).pb(6).gap(2)
      .child(div().whitespace_normal().text_size(12).text_color(t.blocked).child(troubleLine(profile, state.error)))
      .child(div().whitespace_normal().text_size(11.5).text_color(t.dim).child(state.error.detail));
  }
  return note(t, "Reading " + (profile ? profile.title : "Mission Control") + "…");
}
`;
