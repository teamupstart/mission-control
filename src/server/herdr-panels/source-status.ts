import { PANEL_MODS } from "./names.ts";

/**
 * The Status mod: the one poller. It sits in the layout's bottom bar (`STATUS_BAR_PX`), always
 * mounted, so it reads the selected daemon's tree and health and writes them to Herdr's shared state
 * for the Inbox and Sessions mods to draw. It also owns the Dock badge and the toast for each new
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

export const STATUS_JS = String.raw`
const HEALTH_MS = 5000;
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

function validTree(tree) {
  return Number.isSafeInteger(tree.seq) && tree.seq >= 0 && Array.isArray(tree.needsYou) &&
    Array.isArray(tree.groups) && (tree.residents === undefined || Array.isArray(tree.residents));
}

// The health shared state for one inbox reading.
function healthFrom(daemonId, profile, got) {
  const url = profile ? profile.url : "";
  if (got.ok) return { daemon: daemonId, daemonState: "up", foreman: foremanState(got.value), url: url, detail: null };
  const trouble = troubleFor(got.reason || got.error ? got : { reason: "unreachable", error: null });
  return { daemon: daemonId, daemonState: "down", foreman: "unknown", url: url, detail: got.error || trouble.title };
}

// The health a switch starts from, until the new daemon has been read.
function freshHealth(daemonId, profile) {
  return { daemon: daemonId, daemonState: "unknown", foreman: "unknown", url: profile ? profile.url : "", detail: null };
}

// The bar's one word for how things are, in the Claude band's terms: healthy while the daemon
// answers and its tree reads, degraded when it answers but the tree does not, unreachable when it
// does not answer, connecting before either has said.
function barHealth(health, treeOk) {
  const daemon = health ? health.daemonState : "unknown";
  if (daemon === "down") return "unreachable";
  if (treeOk) return "healthy";
  return daemon === "up" ? "degraded" : "connecting";
}

// The bar's top edge: the theme's quiet border while all is well, amber or red only on trouble.
function edgeColor(t, state) {
  return { degraded: BRAND.amber, unreachable: BRAND.red }[state] || t.border;
}

// The two dots: name, the word beside it, and its tone (ok green, warn amber, bad red, off gray).
// The daemon's dot follows barHealth, so a daemon that answers but cannot be read is amber, not green.
function healthDots(health, treeOk) {
  const state = barHealth(health, treeOk);
  const foreman = health ? health.foreman : "unknown";
  const daemonTone = { healthy: "ok", degraded: "warn", unreachable: "bad" }[state] || "off";
  const foremanTone = { running: "ok", stopped: "bad" }[foreman] || "off";
  return [
    { id: "daemon", name: "Daemon", word: { healthy: "up", degraded: "degraded", unreachable: "down" }[state] || "unknown", tone: daemonTone },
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
function dotDetail(id, health, profile, treeTrouble) {
  if (id === "daemon") {
    if (health && health.detail) return health.detail;
    if (treeTrouble) return treeTrouble.title;
    return (health && health.url) || (profile && profile.url) || "No address yet.";
  }
  const word = health ? health.foreman : "unknown";
  return {
    running: "Foreman is running.",
    stopped: "Foreman is on, but nothing is leading it.",
    off: "Foreman is switched off.",
  }[word] || "Foreman's state isn't known yet.";
}

// The brand text: "Mission Control", ":7317" and the label for the pill.
function barModel(profile) {
  if (!profile) return { title: "Mission Control", port: "", label: "", tone: "neutral" };
  const port = portOf(profile.url);
  return { title: "Mission Control", port: port ? ":" + port : "", label: profile.label, tone: labelTone(profile.label) };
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
    this.profiles = [];
    this.selected = null;
    // A poll belongs to the generation that started it; a switch makes the old one's answers stale.
    this.gen = 0;
    this.known = null;
    this.health = null;
    this.counts = null;
    this.treeOk = false;
    this.treeTrouble = null;
    this.detail = null;
    this.lastAlerted = null;
    if (checking()) return;
    cx.spawn(async (cx) => {
      this.profiles = await loadProfiles();
      const first = resolveDaemon(this.profiles, shared(KEYS.daemon));
      this.selected = first ? first.id : null;
      if (first && shared(KEYS.daemon) !== first.id) setShared(KEYS.daemon, first.id);
      cx.notify();
      this.start(cx);
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        this.command(command);
        cx.notify();
      }
    });
  }

  profile() {
    return this.profiles.find((p) => p.id === this.selected) || null;
  }

  // Poll the selected daemon, and only it: a new generation retires the previous polls.
  start(cx) {
    const gen = ++this.gen;
    if (!this.selected) return;
    cx.spawn((cx) => this.pollTree(cx, gen, this.selected));
    cx.spawn((cx) => this.pollHealth(cx, gen, this.selected));
  }

  // The dev or prod toggle: the other daemon's panels, badge and toast from now on.
  switchTo(cx, id) {
    if (id === this.selected || !this.profiles.some((p) => p.id === id)) return;
    this.selected = id;
    this.known = null;
    this.counts = null;
    this.treeOk = false;
    this.treeTrouble = null;
    this.detail = null;
    this.lastAlerted = null;
    const profile = this.profile();
    this.health = freshHealth(id, profile);
    setShared(KEYS.daemon, id);
    setShared(KEYS.tree, { daemon: id, tree: null, error: null, at: Date.now() });
    setShared(KEYS.health, this.health);
    setShared(KEYS.needs, 0);
    setBadge(null);
    cx.notify();
    this.start(cx);
  }

  // Long-poll the tree: each answer waits for a change, and a failure retries with a growing wait.
  async pollTree(cx, gen, id) {
    let since = null;
    let failures = 0;
    while (this.gen === gen) {
      const path = "/dispatch/herdr/tree" + (since === null ? "" : "?since=" + since);
      const read = await daemonCall(this.profiles.find((p) => p.id === id) || null, path, TREE_TIMEOUT_MS);
      const got = read.ok && !validTree(read.value) ? failedCall("unreadable") : read;
      if (this.gen !== gen) return;
      if (got.ok) {
        failures = 0;
        since = got.value.seq;
        this.applyTree(id, got.value);
        cx.notify();
      } else {
        failures += 1;
        since = null;
        // A tree that cannot be refreshed is not shown: its spinners would say it is still live.
        this.treeOk = false;
        this.treeTrouble = troubleFor(got);
        setShared(KEYS.tree, { daemon: id, tree: null, error: troubleFor(got), at: Date.now() });
        setShared(KEYS.needs, 0);
        setBadge(null);
        cx.notify();
        await wait(cx, backoffMs(failures));
      }
    }
  }

  applyTree(id, tree) {
    this.treeOk = true;
    this.treeTrouble = null;
    const seen = newAlerts(this.known, tree.needsYou);
    this.known = seen.keys;
    setShared(KEYS.tree, { daemon: id, tree: tree, error: null, at: Date.now() });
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

  // Health on a slow beat, and only while the window is shown. The profile list is read each
  // time too, so a daemon registered while the app runs joins the toggle.
  async pollHealth(cx, gen, id) {
    while (this.gen === gen) {
      if (window() && window().visible) {
        const profiles = await loadProfiles();
        if (this.gen !== gen) return;
        if (JSON.stringify(profiles) !== JSON.stringify(this.profiles)) this.profiles = profiles;
        const profile = this.profiles.find((p) => p.id === id) || null;
        const got = await daemonCall(profile, "/dispatch/inbox?repo=%2A", CALL_TIMEOUT_MS);
        if (got.ok && !got.value.foreman) {
          const fallback = await daemonCall(profile, "/api/foreman/status", CALL_TIMEOUT_MS);
          if (fallback.ok) got.value.foreman = fallback.value;
        }
        if (this.gen !== gen) return;
        this.health = healthFrom(id, this.profiles.find((p) => p.id === id) || null, got);
        this.counts = got.ok ? statusCounts(got.value) : null;
        setShared(KEYS.health, this.health);
        cx.notify();
      }
      await wait(cx, HEALTH_MS);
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

  // The dev or prod toggle, the bar's only word for the environment while there are two daemons:
  // the selected one is filled, amber for any daemon but prod, which is the quiet one.
  segment(t, profile) {
    return h_flex().id("daemon-toggle").flex_none().p(2).gap(2).rounded(7).border_1().border_color(t.border).children(
      this.profiles.map((p) => {
        const on = profile && p.id === profile.id;
        const amber = labelTone(p.label) === "amber";
        return h_flex().id("toggle-" + p.id).px(10).h(22).items_center().rounded(5).cursor_pointer().text_size(12)
          .when(on && amber, (el) => el.bg(BRAND.amber).text_color("#141a24").font_semibold())
          .when(on && !amber, (el) => el.bg(t.selected).text_color(t.foreground).font_semibold())
          .when(!on, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => this.switchTo(cx, p.id))
          .child(p.label);
      }),
    );
  }

  // The mark, the name and the port; the daemon's label too when there is no toggle to say it.
  brand(t, bar, toggled) {
    return h_flex().id("brand").flex_none().gap(8).items_center()
      .child(image(LOGO_PATH).size(16).flex_none())
      .child(div().font_semibold().text_color(t.foreground).child(bar.title))
      .when(bar.port !== "", (el) => el.child(div().text_color(t.dim).child(bar.port)))
      .when(!toggled && bar.label !== "", (el) => el.child(div().id("daemon-label").px(6).rounded(5).border_1()
        .border_color(toneColor(t, bar.tone)).text_size(11).text_color(toneColor(t, bar.tone)).child(bar.label)));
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
    const profile = this.profile();
    const bar = barModel(profile);
    const toggled = this.profiles.length > 1;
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
      .child(this.brand(t, bar, toggled))
      .child(div().id("detail").flex_1().min_w(0).truncate().text_size(12).text_color(t.dim)
        .child(this.detail ? dotDetail(this.detail, this.health, profile, this.treeTrouble) : ""))
      .when(counts !== null, (el) => el.child(this.countsRow(t, counts)))
      .child(h_flex().id("health").flex_none().gap(12).items_center()
        .children(healthDots(this.health, this.treeOk).map((d) => this.healthDot(t, d))))
      .when(toggled, (el) => el.child(this.segment(t, profile)));
  }
}
`;
