import assert from "node:assert/strict";
import test from "node:test";
import { TASK_KIND_INFO } from "../src/shared/task.ts";
import {
  BRAND,
  COMPACT_DAEMON_BELOW,
  LOGO,
  HEALTH_LABEL,
  OPEN_LABEL,
  PANE_TOGGLE_CLOSE,
  PANE_TOGGLE_HOTKEY,
  PANE_TOGGLE_OPEN,
  ANSWER_HIDE_BELOW,
  LAUNCHER_HIDE_BELOW,
  LAUNCHER_SHORT_BELOW,
  RETROS_HIDE_BELOW,
  WORKFLOWS_HIDE_BELOW,
  ROWS_CARD,
  answerButton,
  bannerModel,
  bannerTree,
  fittedCommands,
  launcherButton,
  retrosButton,
  workflowsButton,
  type CommandButton,
  type BannerElements,
  type BannerModel, paneToggleLabel } from "../src/modv2/hooks/banner.ts";
import { countsFromInbox, foremanStateOf, kindsFromInbox, sameStatus, type DegradedBy, type HealthyStatus, type KindCounts, type MissionStatus, type UncountedStatus } from "../src/modv2/hooks/status.ts";

const WIDE = 120;
const TALL = 10;
const DAEMON = "http://127.0.0.1:7317";
const NO_KINDS: KindCounts = { ship: 0, scout: 0, plan: 0, bugfix: 0, document: 0, resident: 0, pipeline: 0 };

const healthy = (
  running: number,
  needsYou: number,
  backlog: number,
  foreman: HealthyStatus["foreman"] = "running",
  kinds: Partial<KindCounts> = {},
): HealthyStatus => ({
  health: "healthy",
  counts: { running, needsYou, backlog },
  kinds: { ...NO_KINDS, ...kinds },
  sessions: null,
  foreman,
  daemonUrl: DAEMON,
});
// A status that is not healthy has no counts to carry, however many the daemon last reported.
const unwell = (health: UncountedStatus["health"] | "degraded", degradedBy: DegradedBy = "error"): MissionStatus =>
  health === "degraded" ? { health, degradedBy, daemonUrl: DAEMON } : { health, daemonUrl: DAEMON };
const kindsOf = (m: BannerModel) => (m.work.show === "kinds" ? m.work.kinds.map((k) => [k.label, k.count]) : m.work.text);
const sentence = (m: NonNullable<ReturnType<typeof bannerModel>>) => `${m.daemon.before}${m.daemon.url}${m.daemon.after}`;

test("needs you counts waiting and blocked tasks, the daemon's Needs you list, and backlog counts queued and shelved tasks", () => {
  assert.deepEqual(
    countsFromInbox({ waiting: 1, blocked: 1, ready: 4, running: 3, queued: 5, shelved: 2, failed: 0 }),
    { running: 3, needsYou: 2, backlog: 7 },
  );
});

test("Foreman is running while a worker leads it, stopped while it is on with none, and off when switched off", () => {
  assert.equal(foremanStateOf({ enabled: true, running: true }), "running");
  assert.equal(foremanStateOf({ enabled: true, running: false }), "stopped");
  assert.equal(foremanStateOf({ enabled: false, running: false }), "off");
  assert.equal(foremanStateOf(undefined), null, "an older daemon does not say");
});

test("each kind counts its open tasks: running, waiting, blocked and backlog, but not finished or failed", () => {
  const none = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
  const states = (counts: Partial<typeof none> = {}) => ({ ...none, ...counts });
  assert.deepEqual(
    kindsFromInbox({
      ship: states({ running: 1, blocked: 1, ready: 10, failed: 10 }),
      scout: states({ shelved: 1, queued: 1, failed: 1 }),
      plan: states({ waiting: 1 }),
      bugfix: states({ ready: 2 }),
      document: states(),
      resident: states({ running: 2, shelved: 1 }),
      pipeline: states({ running: 1 }),
      chat: states({ running: 4 }),
    }),
    { ship: 2, scout: 2, plan: 1, bugfix: 0, document: 0, resident: 3, pipeline: 1 },
  );
  assert.equal(kindsFromInbox(undefined), null, "an older daemon does not say");
});

test("statuses that draw the same are equal, so the poller skips the redraw", () => {
  assert.equal(sameStatus(healthy(1, 2, 3), healthy(1, 2, 3)), true);
  assert.equal(sameStatus(healthy(1, 2, 3), healthy(1, 2, 4)), false);
  assert.equal(sameStatus(healthy(1, 2, 3, "running", { ship: 1 }), healthy(1, 2, 3, "running", { ship: 2 })), false);
  const olderDaemon = (): HealthyStatus => ({ ...healthy(1, 2, 3), kinds: null });
  assert.equal(sameStatus(olderDaemon(), olderDaemon()), true, "counts without kinds still compare by value");
  assert.equal(sameStatus(healthy(1, 2, 3, "running"), healthy(1, 2, 3, "stopped")), false);
  assert.equal(sameStatus(unwell("degraded", "token"), unwell("degraded", "error")), false);
});

test("the banner draws nothing while the headless-mode flag is off", () => {
  assert.equal(bannerModel(unwell("off"), WIDE, TALL), null);
});

test("the logo is the dashboard's mark and never changes: blue, green over amber, gray", () => {
  assert.deepEqual(LOGO, [{ top: BRAND.blue, bottom: BRAND.amber }, { top: BRAND.green, bottom: BRAND.gray }]);
});

test("a healthy daemon: the totals, the kinds, its address as a link, and Foreman", () => {
  const model = bannerModel(healthy(2, 1, 2, "running", { ship: 2, scout: 2 }), WIDE, TALL)!;
  assert.deepEqual(model.totals?.stats.map((s) => [s.label, s.count]), [["running", 2], ["needs you", 1]]);
  assert.deepEqual(kindsOf(model), [["ship", 2], ["scout", 2], ["plan", 0], ["bugfix", 0], ["backlog", 2], ["residents", 0]]);
  assert.equal(model.healthColor, BRAND.green);
  assert.equal(sentence(model), "Daemon");
  assert.deepEqual(model.open, { url: DAEMON });
  assert.deepEqual(model.foreman, { word: "Foreman", color: BRAND.green });
});

test("Foreman that is meant to run but is not stands out; Foreman that is off is quiet", () => {
  assert.deepEqual(bannerModel(healthy(1, 1, 1, "stopped"), WIDE, TALL)!.foreman, { word: "Foreman stopped", color: BRAND.red });
  assert.deepEqual(bannerModel(healthy(1, 1, 1, "off"), WIDE, TALL)!.foreman, { word: "Foreman off", color: BRAND.gray });
  assert.equal(bannerModel(healthy(1, 1, 1, null), WIDE, TALL)!.foreman, null);
});

test("each unhealthy state has its own color, border and sentence, and no counts or Foreman", () => {
  const cases = [
    [unwell("degraded", "token"), "Degraded", BRAND.amber, "warning", "Daemon http://127.0.0.1:7317 refused the token", true],
    [unwell("degraded", "error"), "Degraded", BRAND.amber, "warning", "Daemon http://127.0.0.1:7317 is answering with errors", true],
    [unwell("unreachable"), "Unreachable", BRAND.red, "error", "No daemon at http://127.0.0.1:7317 · retrying", false],
    [unwell("connecting"), "Connecting", BRAND.gray, "inactive", "Reaching http://127.0.0.1:7317", false],
  ] as const;
  for (const [status, word, color, border, text, isLink] of cases) {
    const model = bannerModel(status, WIDE, TALL)!;
    assert.equal(model.healthColor, color);
    assert.equal(model.borderColor, border);
    assert.equal(sentence(model), text);
    assert.equal(model.daemon.isLink, isLink, `${word}: a link only where something answers`);
    assert.equal(model.totals, null, word);
    assert.equal(kindsOf(model), word === "Connecting" ? "loading counts" : "counts unavailable");
    assert.equal(model.foreman, null, word);
    assert.equal(model.open, null, word);
  }
});

test("the border stays the theme's quiet gray while all is well", () => {
  assert.equal(bannerModel(healthy(1, 1, 1), WIDE, TALL)!.borderColor, "inactive");
});

test("row 1 keeps both counts at zero, with no all clear and no backlog", () => {
  const model = bannerModel(healthy(0, 0, 2), WIDE, TALL)!;
  assert.deepEqual(model.totals?.stats.map((s) => [s.group, s.count]), [["running", 0], ["needsYou", 0]]);
});

test("the backlog holds the place document had, which now shows only while it has work", () => {
  const quiet = [["ship", 0], ["scout", 0], ["plan", 0], ["bugfix", 0], ["backlog", 0], ["residents", 0]];
  assert.deepEqual(kindsOf(bannerModel(healthy(1, 0, 0), WIDE, TALL)!), quiet);
  assert.deepEqual(
    kindsOf(bannerModel(healthy(1, 0, 3, "running", { document: 1, pipeline: 1 }), WIDE, TALL)!),
    [["ship", 0], ["scout", 0], ["plan", 0], ["bugfix", 0], ["backlog", 3], ["document", 1], ["residents", 0], ["pipeline", 1]],
  );
});

test("a daemon that sends the totals but not the kinds asks to be restarted, and keeps its totals", () => {
  const model = bannerModel({ ...healthy(1, 0, 2), kinds: null }, WIDE, TALL)!;
  assert.equal(kindsOf(model), "restart Mission Control to see tasks by kind");
  assert.deepEqual(model.totals?.stats.map((s) => s.count), [1, 0]);
  assert.equal(kindsOf(model), "restart Mission Control to see tasks by kind");
});

test("each kind is a square in its dashboard accent, the backlog a gray one, and residents a purple diamond", () => {
  const model = bannerModel(healthy(1, 0, 0, "running", { pipeline: 1 }), WIDE, TALL)!;
  assert.ok(model.work.show === "kinds");
  for (const k of model.work.kinds) {
    const expected = k.kind === "resident" ? ["◆", BRAND.purple] : k.kind === "backlog" ? ["■", BRAND.gray] : ["■", TASK_KIND_INFO[k.kind as keyof typeof TASK_KIND_INFO].accent];
    assert.deepEqual([k.mark, k.color], expected, k.kind);
  }
});

test("a narrower terminal drops the sentence around the address before it drops the words of the totals", () => {
  const mid = bannerModel(healthy(2, 1, 2), COMPACT_DAEMON_BELOW - 1, TALL)!;
  assert.equal(mid.totals?.compact, false);
  assert.equal(sentence(bannerModel(unwell("unreachable"), COMPACT_DAEMON_BELOW - 1, TALL)!), "http://127.0.0.1:7317 · retrying");
});

test("each count row turns compact only when its full words would not fit beside what precedes it", () => {
  // Row 1 in full: ▀▀ Mission Control, two cells, then "2 running · 1 needs you" (23), in a card (4).
  const row1 = 2 + 1 + "Mission Control".length + 2 + 23 + 4;
  assert.equal(bannerModel(healthy(2, 1, 2), row1, TALL)!.totals?.compact, false);
  assert.equal(bannerModel(healthy(2, 1, 2), row1 - 1, TALL)!.totals?.compact, true);
  // Row 2 in full, flush left: the six entries at one digit each, in a card (4).
  const row2 = "■ ship 0   ■ scout 0   ■ plan 0   ■ bugfix 0   ■ backlog 0   ◆ residents 0".length + 4;
  const compactKinds = (columns: number, kinds: Partial<KindCounts> = {}) => {
    const { work } = bannerModel(healthy(1, 0, 0, "running", kinds), columns, TALL)!;
    return work.show === "kinds" && work.compact;
  };
  assert.equal(compactKinds(row2), false);
  assert.equal(compactKinds(row2 - 1), true);
  assert.equal(compactKinds(row2, { pipeline: 1 }), true, "pipeline's entry needs room of its own");
  // Compact entries are "label count" with two cells between them; narrower than that they wrap.
  const row2Compact = "ship 0  scout 0  plan 0  bugfix 0  backlog 0  residents 0".length + 4;
  const wrapsKinds = (columns: number) => {
    const { work } = bannerModel(healthy(1, 0, 0), columns, TALL)!;
    return work.show === "kinds" && work.wrap;
  };
  assert.equal(wrapsKinds(row2Compact), false);
  assert.equal(wrapsKinds(row2Compact - 1), true, "a split narrower than the compact row wraps instead of overflowing");
  assert.equal(wrapsKinds(row2), false, "a row that fits in full does not wrap");
  // Drawn bare, the frame takes only its padding (2), so the same words fit two columns sooner.
  assert.equal(bannerModel(healthy(2, 1, 2), row1 - 2, ROWS_CARD - 1)!.totals?.compact, false);
});

test("the card needs six rows, three of them content, and the banner is drawn bare with fewer", () => {
  assert.equal(bannerModel(healthy(1, 1, 1), WIDE, ROWS_CARD)!.frame, "card");
  assert.equal(bannerModel(healthy(1, 1, 1), WIDE, ROWS_CARD - 1)!.frame, "bare");
});

/** Element constructors that record what they were given, so the tree can be read back in a test. */
function fakeElements(withLink: boolean): BannerElements {
  const el = (type: string) => (props: object) => ({ type, props }) as never;
  return {
    Box: el("Box"),
    Text: el("Text"),
    ...(withLink ? { Link: el("Link"), Client: el("Client") } : {}),
  };
}

type Node = { type: string; props: Record<string, unknown> };
function find(node: unknown, type: string): Node[] {
  if (node === null || typeof node !== "object") return [];
  const n = node as { type?: string; props?: { children?: unknown } };
  const here = n.type === type ? [n as Node] : [];
  const children = n.props?.children;
  const list = Array.isArray(children) ? children : children === undefined ? [] : [children];
  return [...here, ...list.flatMap((c) => find(c, type))];
}

test("a blank row sets the title apart from the rows below, which stay together; a bare banner keeps all touching", () => {
  const rowsOf = (frameRows: number) => (bannerTree(bannerModel(healthy(1, 1, 1), WIDE, frameRows)!, fakeElements(true)) as unknown as Node).props.children as Node[];
  assert.deepEqual(rowsOf(ROWS_CARD).map((row) => row.props.marginTop), [undefined, 1, undefined]);
  assert.deepEqual(rowsOf(ROWS_CARD - 1).map((row) => row.props.marginTop), [undefined, undefined, undefined]);
});

test("three rows in a rounded border, with no shadow", () => {
  const tree = bannerTree(bannerModel(healthy(1, 1, 1), WIDE, TALL)!, fakeElements(true)) as unknown as Node;
  assert.equal(tree.props.borderStyle, "round");
  assert.deepEqual((tree.props.children as Node[]).map((row) => row.props.key), ["identity", "work", "daemon"]);
  assert.equal(find(tree, "Text").some((t) => typeof t.props.children === "string" && /[▌]/.test(t.props.children)), false);
});

test("row 1 holds the brand at its left edge and the totals at its right", () => {
  const identityOf = (status: MissionStatus) => (bannerTree(bannerModel(status, WIDE, TALL)!, fakeElements(true)) as unknown as Node).props.children as Node[];
  const [identity] = identityOf(healthy(1, 1, 1));
  assert.equal(identity!.props.justifyContent, "space-between");
  assert.deepEqual((identity!.props.children as Node[]).map((c) => c.props.key), ["brand", "totals"]);
  const [bare] = identityOf(unwell("unreachable"));
  assert.deepEqual((bare!.props.children as Node[]).map((c) => c.props.key), ["brand"], "no totals while there are no counts");
});

test("a kind with no open work is drawn dim, and one with work in its color with a bold count", () => {
  const tree = bannerTree(bannerModel(healthy(1, 0, 0, "running", { ship: 3 }), WIDE, TALL)!, fakeElements(true));
  const squares = find(tree, "Text").filter((t) => t.props.children === "■ " || t.props.children === "◆ ");
  assert.deepEqual(squares.map((s) => [s.props.color, s.props.dimColor]), [
    [TASK_KIND_INFO.ship.accent, false],
    [TASK_KIND_INFO.scout.accent, true],
    [TASK_KIND_INFO.plan.accent, true],
    [TASK_KIND_INFO.bugfix.accent, true],
    [BRAND.gray, true],
    [BRAND.purple, true],
  ]);
  assert.ok(find(tree, "Text").some((t) => t.props.children === "3" && t.props.bold === true));
});

test("the title is plain text and the dashboard's address is the Open app link", () => {
  const tree = bannerTree(bannerModel(healthy(1, 1, 1), WIDE, TALL)!, fakeElements(true));
  const links = find(tree, "Link");
  assert.deepEqual(links.map((l) => [l.props.href, l.props.label]), [[DAEMON, OPEN_LABEL]]);
  assert.ok(find(tree, "Text").some((t) => t.props.children === "Mission Control" && t.props.bold === true));
});

test("the third row is labelled Health, then the daemon, Foreman and the link, in that order", () => {
  const [, , row] = (bannerTree(bannerModel(healthy(1, 1, 1), WIDE, TALL)!, fakeElements(true)) as unknown as Node).props.children as Node[];
  const [label, ...rest] = row!.props.children as Node[];
  assert.equal(label!.props.children, HEALTH_LABEL);
  assert.deepEqual(rest.map((n) => n.props.key ?? n.props.href), ["daemon-line", "foreman", DAEMON]);
});

test("a well daemon and a running Foreman breathe, and every other state is a still dot", () => {
  const dots = (status: MissionStatus) => {
    const tree = bannerTree(bannerModel(status, WIDE, TALL)!, fakeElements(true));
    return find(tree, "Client").map((c) => [c.props.key, c.props.module]);
  };
  assert.deepEqual(dots(healthy(1, 1, 1)), [["daemon-dot", "./pulse-dot.js"], ["foreman-dot", "./pulse-dot.js"]]);
  assert.deepEqual(dots(healthy(1, 1, 1, "stopped")), [["daemon-dot", "./pulse-dot.js"]]);
  assert.deepEqual(dots(unwell("degraded", "error")), []);
});

test("without surface modules or links the dots are drawn still and the address is plain text", () => {
  const tree = bannerTree(bannerModel(healthy(1, 1, 1), WIDE, TALL)!, fakeElements(false));
  assert.equal(find(tree, "Client").length, 0);
  const texts = find(tree, "Text").map((t) => t.props);
  assert.equal(texts.filter((p) => p.children === "●" && p.color === BRAND.green).length, 2);
  assert.ok(texts.some((p) => p.children === DAEMON));
});

test("the Health row carries the inbox toggle, worded for the pane's state, where the surface has buttons", () => {
  const withButton = { ...fakeElements(true), Button: ((props: object) => ({ type: "Button", props })) as never };
  const model = bannerModel(healthy(1, 1, 1), WIDE, TALL)!;
  let pressed = 0;
  const onToggle = () => {
    pressed += 1;
  };
  const [closed] = find(bannerTree(model, withButton, { pane: { open: false, onToggle } }), "Button");
  assert.ok(closed);
  assert.equal(closed.props.label, PANE_TOGGLE_OPEN);
  assert.equal(closed.props.hotkey, PANE_TOGGLE_HOTKEY);
  (closed.props.onPress as () => void)();
  assert.equal(pressed, 1);
  const [open] = find(bannerTree(model, withButton, { pane: { open: true, onToggle } }), "Button");
  assert.equal(open?.props.label, PANE_TOGGLE_CLOSE);
  assert.equal(PANE_TOGGLE_OPEN, "i Open inbox");
  assert.equal(PANE_TOGGLE_CLOSE, "i Close inbox");
  // No toggle without a pane to drive, or on a surface without buttons.
  assert.deepEqual(find(bannerTree(model, withButton), "Button"), []);
  assert.deepEqual(find(bannerTree(model, fakeElements(true), { pane: { open: false, onToggle } }), "Button"), []);
});

test("the common commands follow the inbox toggle in order, each pressing through its own path", () => {
  const withButton = { ...fakeElements(true), Button: ((props: object) => ({ type: "Button", props })) as never };
  const pressed: string[] = [];
  const commands = [
    launcherButton({ open: false, onToggle: () => pressed.push("launcher") }),
    answerButton({ waiting: 2, onPress: () => pressed.push("answer") }),
    workflowsButton({ onPress: () => pressed.push("workflows") }),
    retrosButton({ count: 3, onPress: () => pressed.push("retros") }),
  ];
  const tree = bannerTree(bannerModel(healthy(1, 1, 1), RETROS_HIDE_BELOW, TALL)!, withButton, { pane: { open: false, onToggle: () => pressed.push("inbox") }, commands });
  const buttons = find(tree, "Button").map((b) => b.props);
  assert.deepEqual(buttons.map((b) => [b.key, b.label, b.hotkey]), [
    ["inbox-toggle", PANE_TOGGLE_OPEN, "i"],
    ["launcher-toggle", "l Open launcher", "l"],
    ["answer", "a Answer 2", "a"],
    ["workflows", "w Workflows", "w"],
    ["retros", "r Retros 3", "r"],
  ]);
  assert.equal(buttons[2]?.dimColor, undefined);
  for (const b of buttons) (b.onPress as () => void)();
  assert.deepEqual(pressed, ["inbox", "launcher", "answer", "workflows", "retros"]);
  // A menu that is up reads as closing; no buttons at all on a surface without them.
  assert.equal(launcherButton({ open: true, onToggle: () => {} }).label, "l Close launcher");
  assert.deepEqual(find(bannerTree(bannerModel(healthy(1, 1, 1), RETROS_HIDE_BELOW, TALL)!, fakeElements(true), { commands }), "Button"), []);
});

test("Answer with nothing waiting stays in place, quiet and without a count", () => {
  const withButton = { ...fakeElements(true), Button: ((props: object) => ({ type: "Button", props })) as never };
  const tree = bannerTree(bannerModel(healthy(1, 1, 1), WIDE, TALL)!, withButton, { commands: [answerButton({ waiting: 0, onPress: () => {} })] });
  const [answer] = find(tree, "Button").map((b) => b.props);
  assert.equal(answer?.label, "a Answer");
  assert.equal(answer?.dimColor, true);
});

test("Retros with nothing to review or run stays in place, quiet, showing 0", () => {
  const withButton = { ...fakeElements(true), Button: ((props: object) => ({ type: "Button", props })) as never };
  const tree = bannerTree(bannerModel(healthy(1, 1, 1), RETROS_HIDE_BELOW, TALL)!, withButton, { commands: [retrosButton({ count: 0, onPress: () => {} })] });
  const [retros] = find(tree, "Button").map((b) => b.props);
  assert.equal(retros?.label, "r Retros 0");
  assert.equal(retros?.dimColor, true);
  assert.equal(find(bannerTree(bannerModel(healthy(1, 1, 1), RETROS_HIDE_BELOW, TALL)!, withButton, { commands: [retrosButton({ count: 2, onPress: () => {} })] }), "Button")[0]?.props.dimColor, undefined);
});

test("a narrowing band drops Retros, then Workflows, shortens the launcher, then drops it, then Answer, and keeps the inbox toggle", () => {
  const withButton = { ...fakeElements(true), Button: ((props: object) => ({ type: "Button", props })) as never };
  const commands: CommandButton[] = [
    launcherButton({ open: false, onToggle: () => {} }),
    answerButton({ waiting: 1, onPress: () => {} }),
    workflowsButton({ onPress: () => {} }),
    retrosButton({ count: 12, onPress: () => {} }),
  ];
  const labels = (columns: number) =>
    find(bannerTree(bannerModel(healthy(1, 1, 1), columns, TALL)!, withButton, { pane: { open: false, onToggle: () => {} }, commands }), "Button").map((b) => b.props.label);
  assert.deepEqual(labels(RETROS_HIDE_BELOW), [PANE_TOGGLE_OPEN, "l Open launcher", "a Answer 1", "w Workflows", "r Retros 12"]);
  assert.deepEqual(labels(RETROS_HIDE_BELOW - 1), [PANE_TOGGLE_OPEN, "l Open launcher", "a Answer 1", "w Workflows"]);
  assert.deepEqual(labels(WORKFLOWS_HIDE_BELOW), [PANE_TOGGLE_OPEN, "l Open launcher", "a Answer 1", "w Workflows"]);
  assert.deepEqual(labels(WORKFLOWS_HIDE_BELOW - 1), [PANE_TOGGLE_OPEN, "l Open launcher", "a Answer 1"]);
  assert.deepEqual(labels(LAUNCHER_SHORT_BELOW), [PANE_TOGGLE_OPEN, "l Open launcher", "a Answer 1"]);
  assert.deepEqual(labels(LAUNCHER_SHORT_BELOW - 1), [PANE_TOGGLE_OPEN, "l Launcher", "a Answer 1"]);
  assert.deepEqual(labels(LAUNCHER_HIDE_BELOW - 1), [PANE_TOGGLE_OPEN, "a Answer 1"]);
  assert.deepEqual(labels(ANSWER_HIDE_BELOW - 1), [PANE_TOGGLE_OPEN]);
  assert.deepEqual(labels(60), [PANE_TOGGLE_OPEN]);
  // The order the commands give way is each one's own width, whatever order they are drawn in.
  assert.ok(RETROS_HIDE_BELOW > WORKFLOWS_HIDE_BELOW && WORKFLOWS_HIDE_BELOW > LAUNCHER_SHORT_BELOW && LAUNCHER_SHORT_BELOW > LAUNCHER_HIDE_BELOW && LAUNCHER_HIDE_BELOW > ANSWER_HIDE_BELOW);
  assert.deepEqual(fittedCommands(LAUNCHER_HIDE_BELOW - 1, [...commands].reverse()).map((c) => c.key), ["answer"]);
});

// ---- the daemon's session figures ---------------------------------------------------------------

const NO_SESSIONS = { ship: 0, scout: 0, plan: 0, pipeline: 0, chat: 0, bugfix: 0, document: 0, resident: 0, copilot: 0, other: 0 };
const withSessions = (kinds: Partial<typeof NO_SESSIONS>, backlog = 0, needsYou = 0): HealthyStatus => ({
  ...healthy(0, needsYou, backlog),
  sessions: { total: Object.values({ ...NO_SESSIONS, ...kinds }).reduce((a, b) => a + b, 0), kinds: { ...NO_SESSIONS, ...kinds } },
});
const rowOf = (m: BannerModel) => (m.work.show === "kinds" ? m.work.kinds : []);

test("the first number is the daemon's session total, worded sessions, and it is singular for one", () => {
  const many = bannerModel(withSessions({ ship: 1, other: 4 }), WIDE, TALL)!;
  assert.deepEqual(many.totals?.stats.map((s) => [s.label, s.count]), [["sessions", 5], ["needs you", 0]]);
  const one = bannerModel(withSessions({ other: 1 }), WIDE, TALL)!;
  assert.deepEqual(one.totals?.stats.map((s) => [s.label, s.count]), [["session", 1], ["needs you", 0]]);
});

test("the kinds row sums to the total, shows copilot, chat and other only while non-zero, and sets the backlog apart", () => {
  const quiet = rowOf(bannerModel(withSessions({ ship: 1 }, 3), WIDE, TALL)!);
  assert.deepEqual(quiet.map((k) => k.label), ["ship", "scout", "plan", "bugfix", "residents", "backlog"]);
  const busy = rowOf(bannerModel(withSessions({ ship: 2, resident: 1, copilot: 1, chat: 1, other: 2, document: 1 }, 4), WIDE, TALL)!);
  assert.deepEqual(busy.map((k) => k.label), ["ship", "scout", "plan", "bugfix", "document", "residents", "copilot", "chat", "other", "backlog"]);
  const sum = busy.filter((k) => !k.apart).reduce((n, k) => n + k.count, 0);
  assert.equal(sum, 8);
  assert.deepEqual(busy.filter((k) => k.apart).map((k) => [k.kind, k.count]), [["backlog", 4]]);
});

test("the backlog is not part of the sum even when it is the larger number", () => {
  const model = bannerModel(withSessions({ other: 1 }, 9), WIDE, TALL)!;
  assert.equal(model.totals?.stats[0]?.count, 1);
  assert.equal(rowOf(model).filter((k) => !k.apart).reduce((n, k) => n + k.count, 0), 1);
});

test("against an older daemon the first number stays running and the row stays the open tasks with the backlog among them", () => {
  const model = bannerModel(healthy(3, 1, 2, "running", { ship: 2 }), WIDE, TALL)!;
  assert.deepEqual(model.totals?.stats.map((s) => [s.label, s.count]), [["running", 3], ["needs you", 1]]);
  assert.deepEqual(rowOf(model).map((k) => k.label), ["ship", "scout", "plan", "bugfix", "backlog", "residents"]);
  assert.equal(rowOf(model).some((k) => k.apart), false);
});

test("a daemon that sends sessions but no kinds still draws the sessions", () => {
  const model = bannerModel({ ...withSessions({ other: 2 }), kinds: null }, WIDE, TALL)!;
  assert.equal(model.work.show, "kinds");
});

test("narrow widths: the row turns compact, then wraps, and the backlog keeps its rule and its place last", () => {
  const status = withSessions({ ship: 12, scout: 3, bugfix: 1, resident: 2, copilot: 1, chat: 4, other: 3 }, 21);
  const full = bannerModel(status, WIDE, TALL)!;
  assert.ok(full.work.show === "kinds");
  assert.equal(full.work.compact, false);
  const narrow = bannerModel(status, 50, TALL)!;
  assert.ok(narrow.work.show === "kinds");
  assert.equal(narrow.work.compact, true);
  assert.equal(narrow.work.wrap, true);
  assert.equal(narrow.work.lines > 1, true);
  assert.equal(narrow.work.kinds.at(-1)?.kind, "backlog");
  assert.equal(narrow.work.kinds.at(-1)?.apart, true);
});

test("the singular total still fits beside the title at the width the plural did", () => {
  assert.equal(bannerModel(withSessions({ other: 1 }, 0, 1), 60, TALL)!.totals?.compact, false);
});

test("sameStatus sees a change in the sessions block alone, so the banner redraws", () => {
  const base = withSessions({ ship: 1, other: 2 }, 1);
  const copy = (): HealthyStatus => ({ ...base, sessions: { total: base.sessions!.total, kinds: { ...base.sessions!.kinds } } });
  assert.equal(sameStatus(base, copy()), true, "identical blocks are the same");
  const moreTotal = copy();
  moreTotal.sessions!.total += 1;
  assert.equal(sameStatus(base, moreTotal), false, "only the total differs");
  const moved = copy();
  moved.sessions!.kinds.copilot = (moved.sessions!.kinds.copilot ?? 0) + 1;
  assert.equal(sameStatus(base, moved), false, "only one kind differs");
  assert.equal(sameStatus(base, { ...base, sessions: null }), false, "present against absent");
  assert.equal(sameStatus({ ...base, sessions: null }, base), false, "absent against present");
  assert.equal(sameStatus({ ...base, sessions: null }, { ...base, sessions: null }), true);
});

test("Under one-press shortcuts the pane toggle names the Sessions pane", () => {
  assert.equal(paneToggleLabel({ open: false, sessions: true }), "i Open sessions");
  assert.equal(paneToggleLabel({ open: true, sessions: true }), "i Close sessions");
  assert.equal(paneToggleLabel({ open: false }), "i Open inbox");
});
