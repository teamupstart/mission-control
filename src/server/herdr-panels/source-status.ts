/**
 * The Status mod: the one poller. It sits in the layout's 28px bottom bar, always mounted, so it
 * reads the selected daemon's tree and health and writes them to Herdr's shared state for the
 * Inbox and Sessions mods to draw. It also owns the Dock badge and the toast for each new request.
 * Plain JavaScript in a raw string; no backticks and no template placeholders.
 */

export const STATUS_IMPORTS = 'import { View, div } from "gpui-kit";\nimport { h_flex, v_flex } from "gpui-base";';

export const STATUS_JS = String.raw`
const HEALTH_MS = 5000;
const RETRY_BASE_MS = 3000;
const RETRY_MAX_MS = 60000;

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

// Foreman's word from what mctl status printed: off when switched off, running when a worker
// leads it, stopped when it is on and nothing leads it, unknown when the daemon did not say.
function foremanState(status) {
  const foreman = status && (status.foreman || (status.global && status.global.foreman));
  if (!foreman || typeof foreman !== "object") return "unknown";
  if (!foreman.enabled) return "off";
  return foreman.running ? "running" : "stopped";
}

// The health shared state for one mctl status reading.
function healthFrom(daemonId, profile, got) {
  const url = profile ? profile.url : "";
  if (got.ok) return { daemon: daemonId, daemonState: "up", foreman: foremanState(got.value), url: url, detail: null };
  // mctl status --json fails silently so scripts can use it: a failure with no reason is a daemon that did not answer.
  const trouble = troubleFor(got.reason || got.error ? got : { reason: "unreachable", error: null });
  return { daemon: daemonId, daemonState: "down", foreman: "unknown", url: url, detail: got.error || trouble.title };
}

// The health a switch starts from, until the new daemon has been read.
function freshHealth(daemonId, profile) {
  return { daemon: daemonId, daemonState: "unknown", foreman: "unknown", url: profile ? profile.url : "", detail: null };
}

// The two dots: name, the word beside it, and its tone (ok green, bad red, off gray).
function healthDots(health) {
  const daemon = health ? health.daemonState : "unknown";
  const foreman = health ? health.foreman : "unknown";
  const daemonTone = { up: "ok", down: "bad" }[daemon] || "off";
  const foremanTone = { running: "ok", stopped: "bad" }[foreman] || "off";
  return [
    { id: "daemon", name: "Daemon", word: { up: "up", down: "down" }[daemon] || "unknown", tone: daemonTone },
    { id: "foreman", name: "Foreman", word: { running: "running", stopped: "stopped", off: "off" }[foreman] || "unknown", tone: foremanTone },
  ];
}

// The one line a clicked dot shows: the daemon's last error or its address; what Foreman's word means.
function dotDetail(id, health, profile) {
  if (id === "daemon") {
    if (health && health.detail) return health.detail;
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
    this.treeOk = false;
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
    this.treeOk = false;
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
      const args = since === null ? ["herdr", "tree"] : ["herdr", "tree", "--since", String(since)];
      const got = await runMctl(this.profiles.find((p) => p.id === id) || null, args, TREE_TIMEOUT_MS);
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
        const got = await runMctl(this.profiles.find((p) => p.id === id) || null, ["status", "--json"], CALL_TIMEOUT_MS);
        if (this.gen !== gen) return;
        this.health = healthFrom(id, this.profiles.find((p) => p.id === id) || null, got);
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
    run("layout.show", { id: "panel" });
    run("layout.select", { stack: "panel-body", child: "inbox" });
  }

  segment(t, profile) {
    return h_flex().id("daemon-toggle").flex_none().rounded(6).border_1().border_color(t.border).children(
      this.profiles.map((p) => {
        const on = profile && p.id === profile.id;
        return h_flex().id("toggle-" + p.id).px(8).h(20).items_center().cursor_pointer().text_size(11)
          .when(on, (el) => el.bg(t.selected).text_color(t.foreground))
          .when(!on, (el) => el.text_color(t.dim).hover((s) => s.bg(t.hover)))
          .on_click((_e, cx) => this.switchTo(cx, p.id))
          .child(p.label);
      }),
    );
  }

  render(cx) {
    const t = theme();
    const profile = this.profile();
    const bar = barModel(profile);
    const dots = healthDots(this.health);
    const overall = !profile ? "off" : this.treeOk ? "ok" : "bad";
    return h_flex()
      .id("root")
      .w_full()
      .h(28)
      .px(12)
      .gap(12)
      .items_center()
      .bg(t.chrome || t.surface)
      .border_t(1)
      .border_color(t.border)
      .text_size(12)
      .child(h_flex().id("brand").flex_none().gap(6).items_center()
        .child(dot(t, toneColor(t, overall)))
        .child(div().text_color(t.foreground).child(bar.title))
        .when(bar.port !== "", (el) => el.child(div().text_color(t.dim).child(bar.port)))
        .when(bar.label !== "", (el) => el.child(div().id("daemon-label").px(6).rounded(5).border_1()
          .border_color(toneColor(t, bar.tone)).text_size(11).text_color(toneColor(t, bar.tone)).child(bar.label))))
      .child(div().id("detail").flex_1().min_w(0).truncate().text_size(11.5).text_color(t.dim)
        .child(this.detail ? dotDetail(this.detail, this.health, profile) : ""))
      .children(dots.map((d) => h_flex().id("dot-" + d.id).flex_none().gap(4).items_center().cursor_pointer()
        .on_click((_e, cx) => {
          this.detail = this.detail === d.id ? null : d.id;
          cx.notify();
        })
        .child(dot(t, toneColor(t, d.tone)))
        .child(div().text_color(t.dim).child(d.name))
        .child(div().text_color(t.foreground).child(d.word))))
      .when(this.profiles.length > 1, (el) => el.child(this.segment(t, profile)));
  }
}
`;
