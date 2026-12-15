import { PANEL_MODS } from "./names.ts";
import { TREE_JS } from "./source-tree.ts";

/**
 * The Status mod: the one poller. It sits in the layout's bottom bar (`STATUS_BAR_PX`), always
 * mounted, so it reads the daemon's inbox, sessions and resident roster, builds the tree from them
 * (`source-tree.ts`) and writes it to Herdr's shared state for the Inbox and Sessions mods to draw. It also owns the Dock badge and the toast for each new
 * request. Plain JavaScript in a raw string; no backticks and no template placeholders.
 *
 * The bar is drawn in the Claude band's language (src/modv2/hooks/banner.ts): the dashboard's mark,
 * the brand palette, the headline counts, and health dots that breathe green while all is well. Its
 * top edge stays the theme's quiet border then and turns amber or red only when something is wrong.
 */

export const STATUS_IMPORTS = 'import { View, div, image } from "gpui-kit";\nimport { h_flex, v_flex } from "gpui-base";';

/** The mark the bar draws, beside its code. The dashboard's favicon (src/web/public/favicon.svg), in its own colours. */
export const STATUS_LOGO = "logo.svg";
export const STATUS_FILES: Readonly<Record<string, string>> = {
  [STATUS_LOGO]: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">
  <rect x="4" y="4" width="10" height="10" rx="2.5" fill="#4a9eff"/>
  <rect x="18" y="4" width="10" height="10" rx="2.5" fill="#35c08a"/>
  <rect x="4" y="18" width="10" height="10" rx="2.5" fill="#f6a733"/>
  <rect x="18" y="18" width="10" height="10" rx="2.5" fill="#707a88"/>
</svg>
`,
};

/** Where the app finds the mark: a path under its home, as `image` takes it. */
export const STATUS_LOGO_PATH = `mods/${PANEL_MODS.status}/${STATUS_LOGO}`;

export const STATUS_JS = TREE_JS + String.raw`
// A reading every few seconds while the window shows, and now and then while it is hidden, so
// the badge and the toasts still follow. The mod runtime has no stream to hold open.
const POLL_MS = 3000;
const HIDDEN_POLL_MS = 30000;
const RETRY_BASE_MS = 3000;
const RETRY_MAX_MS = 60000;

// The bar's height, which the layout's work-bottom block is sized to (STATUS_BAR_PX in layout-patch.ts).
const BAR_PX = 36;
const LOGO_PATH = "mods/mission-control-status/logo.svg";

// The Claude band's palette (BRAND in src/modv2/hooks/banner.ts), so the bar and the band read as
// one product. Fixed rather than the theme's: a healthy daemon is green in every theme.
const BRAND = { blue: "#4a9eff", green: "#35c08a", amber: "#f6a733", gray: "#707a88", red: "#e5484d" };
const BRAND_TONE = { ok: BRAND.green, warn: BRAND.amber, bad: BRAND.red, off: BRAND.gray };

// One breath of a well dot, dim to bright and back, as the band's pulse; drawn natively, no timer.
const BREATH = { from: 0.45, to: 1, period: 2000 };

// ---- Pure decisions

// How long to wait after the nth failure in a row: doubling from a few seconds, capped.
function backoffMs(failures) {
  return Math.min(RETRY_MAX_MS, RETRY_BASE_MS * Math.pow(2, Math.max(0, failures - 1)));
}

// A Needs you row's key: a new request, or a new revision of one, is a new row.
const needKey = (need) => need.taskId + ":" + need.revision;

// The rows to toast for, and the keys now known. The first reading after a start (known is null)
// is taken as seen: opening the window must not replay old requests. A row whose daemon-side
// alert flag is off is one the person is looking at already, so it is known but never toasted.
function newAlerts(known, needs) {
  const keys = needs.map(needKey);
  if (known === null) return { alerts: [], keys: keys };
  const had = new Set(known);
  return { alerts: needs.filter((need) => need.alert && !had.has(needKey(need))), keys: keys };
}

// Foreman's word from what the inbox returned: off when switched off, running when a worker
// leads it, stopped when it is on and nothing leads it, unknown when the daemon did not say.
function foremanState(status) {
  const foreman = status && (status.foreman || (status.global && status.global.foreman));
  if (!foreman || typeof foreman !== "object") return "unknown";
  if (!foreman.enabled) return "off";
  return foreman.running ? "running" : "stopped";
}

// The health shared state for one reading of the inbox: up when it answered, down when the daemon
// did not answer at all, and trouble, in words, when it answered but would not serve the panels.
function healthFrom(daemon, got) {
  const url = daemon ? daemon.url : "";
  if (got.ok) return { daemonState: "up", foreman: foremanState(got.value), url: url, detail: null };
  const down = got.reason === "unreachable" || got.reason === "no-run";
  return { daemonState: down ? "down" : "trouble", foreman: "unknown", url: url, detail: troubleFor(got).title };
}

// The bar's one word for how things are: healthy while the inbox and the sessions both read,
// degraded when the daemon answers but one of them does not, attention when the daemon answers
// but turns the panels away (a token, a flag, an older daemon), unreachable when it does not
// answer, connecting before the first reading.
function barHealth(health, treeOk) {
  const daemon = health ? health.daemonState : "unknown";
  if (daemon === "down") return "unreachable";
  if (daemon === "trouble") return "attention";
  if (treeOk) return "healthy";
  return daemon === "up" ? "degraded" : "connecting";
}

// The bar's top edge: the theme's quiet border while all is well, amber or red only on trouble.
function edgeColor(t, state) {
  return { degraded: BRAND.amber, attention: BRAND.amber, unreachable: BRAND.red }[state] || t.border;
}

// The two dots: name, the word beside it, and its tone (ok green, warn amber, bad red, off gray).
// The daemon's dot follows barHealth, so a daemon that answers but cannot be read is amber, not green.
function healthDots(health, treeOk) {
  const state = barHealth(health, treeOk);
  const foreman = health ? health.foreman : "unknown";
  const daemonTone = { healthy: "ok", degraded: "warn", attention: "warn", unreachable: "bad" }[state] || "off";
  const foremanTone = { running: "ok", stopped: "bad" }[foreman] || "off";
  return [
    { id: "daemon", name: "Daemon", word: { healthy: "up", degraded: "degraded", attention: "needs you", unreachable: "down" }[state] || "unknown", tone: daemonTone },
    { id: "foreman", name: "Foreman", word: { running: "running", stopped: "stopped", off: "off" }[foreman] || "unknown", tone: foremanTone },
  ];
}

// The two numbers the Claude band puts beside its name, from the daemon's own counts in what
// the inbox returned, as the band reads them (countsFromInbox in src/modv2/hooks/status.ts): tasks
// whose agent is working, and tasks waiting on the person's answer or on a run only a person can
// move. They count tasks, not requests, so a task asking two questions is one while the Inbox lists
// both. Null when the reading has no counts: none are drawn rather than a guess.
function statusCounts(status) {
  const counts = status && (typeof status.running === "number" ? status : status.global);
  if (!counts || typeof counts.running !== "number") return null;
  const n = (value) => (typeof value === "number" ? value : 0);
  return { running: counts.running, needsYou: n(counts.waiting) + n(counts.blocked) };
}

// The one line a clicked dot shows: the daemon's last error, why its tree cannot be read, or its
// address; what Foreman's word means.
function dotDetail(id, health, daemon, treeTrouble) {
  if (id === "daemon") {
    if (health && health.detail) return health.detail;
    if (treeTrouble) return treeTrouble.title;
    return (health && health.url) || (daemon && daemon.url) || "No address yet.";
  }
  const word = health ? health.foreman : "unknown";
  return {
    running: "Foreman is running.",
    stopped: "Foreman is on, but nothing is leading it.",
    off: "Foreman is switched off.",
  }[word] || "Foreman's state isn't known yet.";
}

// The brand text: "Mission Control" and its port.
function barModel(daemon) {
  const port = daemon ? portOf(daemon.url) : "";
  return { title: "Mission Control", port: port ? ":" + port : "" };
}

// The command a toast click delivers to this mod: the review to open, in its name.
const OPEN_INBOX = "open-inbox";
const openInboxCommand = (reviewId) => OPEN_INBOX + ":" + encodeURIComponent(reviewId);

// The review id in a delivered command, "" for the bare command, null for any other command.
function parseCommand(command) {
  if (command === OPEN_INBOX) return "";
  if (command.indexOf(OPEN_INBOX + ":") !== 0) return null;
  try { return decodeURIComponent(command.slice(OPEN_INBOX.length + 1)); } catch (e) { return ""; }
}

// ---- The view

export default class MissionControlStatus extends View {
  init(_props, cx) {
    this.daemon = null;
    this.known = null;
    this.health = null;
    this.counts = null;
    this.treeOk = false;
    this.treeTrouble = null;
    this.detail = null;
    this.lastAlerted = null;
    if (checking()) return;
    cx.spawn((cx) => this.poll(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        this.command(command);
        cx.notify();
      }
    });
  }

  // One loop: the daemon file, then the inbox, the sessions and the roster, then the tree. A
  // failure waits longer each time; a reading that worked waits the visible or hidden beat.
  async poll(cx) {
    let failures = 0;
    for (;;) {
      this.daemon = await loadDaemon();
      const got = await this.read();
      failures = got ? 0 : failures + 1;
      cx.notify();
      const shown = window() && window().visible;
      await wait(cx, failures > 0 ? backoffMs(failures) : shown ? POLL_MS : HIDDEN_POLL_MS);
    }
  }

  // Reads the daemon once and publishes what it said; true when the tree could be built.
  async read() {
    const daemon = this.daemon;
    const inbox = await daemonRead(daemon, "/dispatch/inbox?repo=%2A");
    this.health = healthFrom(daemon, inbox);
    this.counts = inbox.ok ? statusCounts(inbox.value) : null;
    setShared(KEYS.health, this.health);
    if (!inbox.ok) return this.lose(troubleFor(inbox));
    const sessions = await operatorCall(daemon, "GET", "/api/sessions");
    if (!sessions.ok || !Array.isArray(sessions.value)) return this.lose(troubleFor(sessions.ok ? failedCall("unreadable") : sessions));
    // The roster is the Residents tab's alone: without it the other tabs still draw.
    const roster = await daemonRead(daemon, "/dispatch/residents/profiles");
    this.applyTree(buildTree(inbox.value, sessions.value, roster.ok ? roster.value : null, dashboardUrl(daemon)));
    return true;
  }

  // A tree that cannot be refreshed is not shown: its spinners would say it is still live.
  lose(trouble) {
    this.treeOk = false;
    this.treeTrouble = trouble;
    setShared(KEYS.tree, { tree: null, error: trouble, at: Date.now() });
    setShared(KEYS.needs, 0);
    setBadge(null);
    return false;
  }

  applyTree(tree) {
    this.treeOk = true;
    this.treeTrouble = null;
    const seen = newAlerts(this.known, tree.needsYou);
    this.known = seen.keys;
    setShared(KEYS.tree, { tree: tree, error: null, at: Date.now() });
    setShared(KEYS.needs, tree.needsYou.length);
    setBadge(tree.needsYou.length > 0 ? String(tree.needsYou.length) : null);
    for (const need of seen.alerts) {
      const reviewId = need.request ? need.request.reviewId : null;
      this.lastAlerted = reviewId;
      notify({
        title: "Needs you",
        body: need.title + " · " + need.line,
        level: "warning",
        action: { name: "mission-control-status." + openInboxCommand(reviewId || "") },
      });
      playSound("blocked");
    }
  }

  // A key or toast command for this mod: open the Inbox, on the request the toast was for.
  command(command) {
    const reviewId = parseCommand(command);
    if (reviewId === null) return;
    const target = reviewId || this.lastAlerted;
    if (target) setShared(KEYS.focusRequest, target);
    this.openPanel("inbox");
  }

  // Show the side panel on one of its tabs: inbox or sessions.
  openPanel(child) {
    run("layout.show", { id: "panel" });
    run("layout.select", { stack: "panel-body", child: child });
  }

  // The mark, the name and the port.
  brand(t, bar) {
    return h_flex().id("brand").flex_none().gap(8).items_center()
      .child(image(LOGO_PATH).size(16).flex_none())
      .child(div().font_semibold().text_color(t.foreground).child(bar.title))
      .when(bar.port !== "", (el) => el.child(div().text_color(t.dim).child(bar.port)));
  }

  // "4 running · 1 needs you", each a way into its panel: Sessions for running, the Inbox for needs you.
  countsRow(t, counts) {
    const stat = (id, count, label, panel) => h_flex().id(id).flex_none().gap(4).items_center().cursor_pointer()
      .hover((s) => s.opacity(0.8))
      .on_click(() => this.openPanel(panel))
      .child(div().font_semibold().text_color(t.foreground).child(String(count)))
      .child(div().text_color(t.dim).child(label));
    return h_flex().id("counts").flex_none().gap(6).items_center()
      .child(stat("count-running", counts.running, "running", "sessions"))
      .child(div().text_color(t.dim).child("·"))
      .child(stat("count-needs", counts.needsYou, "needs you", "inbox"));
  }

  // A dot and its name; the word beside it only when it is not well, as the band writes it.
  healthDot(t, d) {
    const well = d.tone === "ok";
    return h_flex().id("dot-" + d.id).flex_none().gap(5).items_center().cursor_pointer()
      .on_click((_e, cx) => {
        this.detail = this.detail === d.id ? null : d.id;
        cx.notify();
      })
      .child(dot(t, BRAND_TONE[d.tone]).when(well, (el) => el.loop("opacity", BREATH)))
      .child(div().text_color(well ? t.foreground : t.dim).child(d.name))
      .when(!well, (el) => el.child(div().text_color(BRAND_TONE[d.tone]).child(d.word)));
  }

  render(cx) {
    const t = theme();
    const bar = barModel(this.daemon);
    // Counts only while all is well, as the band draws them: a reading that is not healthy has none to trust.
    const counts = barHealth(this.health, this.treeOk) === "healthy" ? this.counts : null;
    return h_flex()
      .id("root")
      .w_full()
      .h(BAR_PX)
      .px(14)
      .gap(16)
      .items_center()
      .bg(t.chrome || t.surface)
      .border_t(1)
      .border_color(edgeColor(t, barHealth(this.health, this.treeOk)))
      .text_size(12.5)
      .child(this.brand(t, bar))
      .child(div().id("detail").flex_1().min_w(0).truncate().text_size(12).text_color(t.dim)
        .child(this.detail ? dotDetail(this.detail, this.health, this.daemon, this.treeTrouble) : ""))
      .when(counts !== null, (el) => el.child(this.countsRow(t, counts)))
      .child(h_flex().id("health").flex_none().gap(12).items_center()
        .children(healthDots(this.health, this.treeOk).map((d) => this.healthDot(t, d))));
  }
}
`;
