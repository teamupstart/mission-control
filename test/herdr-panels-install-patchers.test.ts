import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { daemonEntry, parseDaemons, upsertDaemon } from "../src/server/herdr-panels/daemons.ts";
import { KEYS_SECTION, patchKeys } from "../src/server/herdr-panels/keys-patch.ts";
import { EARLIER_STATUS_BAR_PX, STATUS_BAR_PX, layoutIsPatched, patchLayout } from "../src/server/herdr-panels/layout-patch.ts";
import { DEFAULT_CHORDS } from "../src/server/herdr-panels/names.ts";
import { TABS_PATCH_MARK, patchTabs, tabsArePatched } from "../src/server/herdr-panels/tabs-patch.ts";
import { tempDir } from "./temp-root.mjs";

const fixture = (name: string): string => readFileSync(join(import.meta.dirname, "fixtures", "herdr-app", name), "utf8");
const MAIN_LAYOUT = fixture("main.layout.json");
const TABS_MAIN = fixture("sheet-tabs.main.js");
const KEYS = fixture("keys.json");

type Node = { id?: string; type?: string; size?: unknown; content?: { mod?: string }; hidden?: boolean; children?: Node[]; active?: string };
const nodeById = (root: Node, id: string): Node | undefined => {
  if (root.id === id) return root;
  for (const child of root.children ?? []) {
    const found = nodeById(child, id);
    if (found) return found;
  }
  return undefined;
};
const patchedLayout = (): { json: string; root: Node } => {
  const patched = patchLayout(MAIN_LAYOUT);
  assert.ok(patched.ok);
  return { json: patched.json, root: JSON.parse(patched.json) as Node };
};

test("the layout gains Inbox and Sessions after Files and Changes, the cloned tab bar and a 28 px status block", () => {
  const { root } = patchedLayout();
  assert.deepEqual(nodeById(root, "panel-body")?.children?.map((child) => child.id), ["files", "changes", "inbox", "sessions"]);
  assert.deepEqual(nodeById(root, "inbox")?.content, { mod: "mission-control-inbox" });
  assert.deepEqual(nodeById(root, "sessions")?.content, { mod: "mission-control-sessions" });
  assert.equal(nodeById(root, "tabs")?.content?.mod, "mission-control-tabs");
  const bottom = nodeById(root, "work-bottom");
  assert.deepEqual({ type: bottom?.type, size: bottom?.size, content: bottom?.content, children: bottom?.children }, {
    type: "block",
    size: { px: STATUS_BAR_PX },
    content: { mod: "mission-control-status" },
    children: undefined,
  });
});

test("the layout keeps everything else: the panel starts hidden, the stack shows Files, the options stay", () => {
  const before = JSON.parse(MAIN_LAYOUT) as Node & { options: unknown };
  const { root } = patchedLayout();
  assert.equal(nodeById(root, "panel")?.hidden, true);
  assert.equal(nodeById(root, "panel-body")?.active, "files");
  assert.deepEqual((root as Node & { options: unknown }).options, before.options);
  assert.deepEqual(nodeById(root, "files"), nodeById(before, "files"));
  assert.deepEqual(nodeById(root, "sidebar"), nodeById(before, "sidebar"));
});

test("patching a patched layout changes nothing, and the doctor can tell the two apart", () => {
  const { json } = patchedLayout();
  const again = patchLayout(json);
  assert.ok(again.ok);
  assert.equal(again.json, json);
  assert.equal(layoutIsPatched(json), true);
  assert.equal(layoutIsPatched(MAIN_LAYOUT), false);
  assert.equal(again.ok && again.resized, false);
});

test("a layout patched at an earlier build's bar height is ours, and only the bar's height changes", () => {
  const { root } = patchedLayout();
  assert.equal(STATUS_BAR_PX, 36);
  const earlier = structuredClone(root);
  const bar = nodeById(earlier, "work-bottom") as Node & { size: unknown };
  bar.size = { px: EARLIER_STATUS_BAR_PX[0] };
  const json = `${JSON.stringify(earlier, null, 2)}\n`;
  assert.equal(layoutIsPatched(json), false, "the doctor sees it needs Setup again");

  const upgraded = patchLayout(json);
  assert.ok(upgraded.ok && upgraded.resized);
  assert.deepEqual(JSON.parse(upgraded.json), root, "nothing but the height moves");
  assert.equal(layoutIsPatched(upgraded.json), true);
});

test("a status bar the person sized themselves is left alone", () => {
  const { root } = patchedLayout();
  const bar = nodeById(root, "work-bottom") as Node & { size: unknown };
  bar.size = { px: 48 };
  const patched = patchLayout(JSON.stringify(root));
  assert.equal(patched.ok, false);
  assert.match(patched.ok ? "" : patched.reason, /another size/);
});

/** Edit the shipped layout as data and patch the result. */
const refusal = (edit: (root: Node) => void): string => {
  const root = JSON.parse(MAIN_LAYOUT) as Node;
  edit(root);
  const patched = patchLayout(JSON.stringify(root));
  assert.equal(patched.ok, false);
  return patched.ok ? "" : patched.reason;
};
const drop = (root: Node, id: string): void => {
  const parent = (node: Node): Node | undefined => (node.children?.some((child) => child.id === id) ? node : node.children?.map(parent).find(Boolean));
  const holder = parent(root);
  assert.ok(holder?.children);
  holder.children = holder.children.filter((child) => child.id !== id);
};

test("the layout refuses and names the anchor when panel-body, files, changes, tabs or work-bottom is gone", () => {
  for (const id of ["panel-body", "files", "changes", "tabs", "work-bottom"]) {
    assert.match(refusal((root) => drop(root, id)), new RegExp(`no "${id}" block`), id);
  }
});

test("the layout refuses an anchor that appears twice", () => {
  assert.match(
    refusal((root) => {
      const body = nodeById(root, "panel-body");
      body?.children?.push({ id: "files", type: "block", content: { mod: "files" } });
    }),
    /2 "files" blocks/,
  );
});

test("the layout refuses when the tab bar is not sheet-tabs or work-bottom is not the thin empty row", () => {
  assert.match(refusal((root) => { (nodeById(root, "tabs") as Node).content = { mod: "other-tabs" }; }), /not sheet-tabs/);
  assert.match(refusal((root) => { (nodeById(root, "work-bottom") as Node).children = [{ id: "x" }]; }), /thin empty row/);
  assert.match(refusal((root) => { (nodeById(root, "panel-body") as Node).type = "row"; }), /not a stack/);
});

test("the layout refuses a half-patched or differently patched one rather than guessing", () => {
  const half = JSON.parse(patchedLayout().json) as Node;
  (nodeById(half, "tabs") as Node).content = { mod: "sheet-tabs" };
  const patched = patchLayout(JSON.stringify(half));
  assert.ok(!patched.ok);
  assert.match(patched.reason, /already patched, differently/);

  const foreign = JSON.parse(patchedLayout().json) as Node;
  (nodeById(foreign, "inbox") as Node).content = { mod: "my-inbox" };
  const refused = patchLayout(JSON.stringify(foreign));
  assert.ok(!refused.ok);
  assert.match(refused.reason, /not ours/);

  assert.equal(patchLayout("not json").ok, false);
});

test("the tab bar gets the buttons, the badge, the arithmetic and the commands, under its own name", () => {
  const patched = patchTabs(TABS_MAIN);
  assert.ok(patched.ok);
  const { source } = patched;
  assert.ok(source.startsWith(TABS_PATCH_MARK));
  assert.match(source, /panelButton\("inbox", "Inbox", "mods\/mission-control-tabs\/inbox\.svg", needs\)/);
  assert.match(source, /panelButton\("sessions", "Sessions", "mods\/mission-control-tabs\/sessions\.svg"\)/);
  assert.match(source, /shared\("mission-control\.needs"\)/);
  assert.match(source, /"inbox", "sessions"\]\)\]/);
  assert.match(source, /enabled\.includes\("inbox"\) \? 82 : 0/);
  assert.match(source, /panel === "inbox" \|\| panel === "sessions"/);
  assert.match(source, /name === "new-task"/);
  assert.match(source, /openOverlay\(\{ mod: "mission-control-new-task", kind: "dialog", width: 560, height: 520 \}\)/);
  assert.match(source, /nextCommand\(\)/);
  assert.match(source, /nextCommand \} from "herdr"/);
  // It no longer names the shipped mod it was cloned from.
  assert.equal(source.includes("sheet-tabs/"), false);
  assert.equal(source.includes(`mod: "sheet-tabs"`), false);
  assert.match(source, /mod: "mission-control-tabs", kind: "popup"/);
});

test("the patched tab bar is still a JavaScript module", () => {
  const patched = patchTabs(TABS_MAIN);
  assert.ok(patched.ok);
  const file = join(tempDir("tabs-patch-"), "main.mjs");
  writeFileSync(file, patched.source);
  const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
  assert.equal(check.status, 0, check.stderr);
});

test("patching a patched tab bar changes nothing, and the doctor can tell the two apart", () => {
  const patched = patchTabs(TABS_MAIN);
  assert.ok(patched.ok);
  const again = patchTabs(patched.source);
  assert.ok(again.ok);
  assert.equal(again.source, patched.source);
  assert.equal(tabsArePatched(patched.source), true);
  assert.equal(tabsArePatched(TABS_MAIN), false);
});

test("the tab bar refuses, naming the anchor, when the shipped file drifts", () => {
  const anchors: [string, string][] = [
    [`const enabled = shared("workspace.panels") ?? ["files", "changes"];`, "the enabled panels"],
    [`const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;`, "the panel icon widths"],
    ["    const panelButton = (id, label, icon) => {\n", "the panelButton helper"],
    ["  savePanel(space, value) {\n", "the savePanel method"],
    ["    this.widths = new Map();\n", "the tab row's init"],
  ];
  for (const [anchor, name] of anchors) {
    assert.ok(TABS_MAIN.includes(anchor), `fixture still has: ${name}`);
    const missing = patchTabs(TABS_MAIN.replace(anchor, "// gone\n"));
    assert.ok(!missing.ok);
    assert.match(missing.reason, new RegExp(`cannot find .*${name.split(" ").slice(0, 2).join(" ")}`), name);
  }
});

test("the tab bar refuses an anchor that appears twice, and a hand-edited patched file", () => {
  const twice = patchTabs(`${TABS_MAIN}\n  savePanel(space, value) {\n`);
  assert.ok(!twice.ok);
  assert.match(twice.reason, /found 2 times/);

  const patched = patchTabs(TABS_MAIN);
  assert.ok(patched.ok);
  const edited = patchTabs(patched.source.replace(`enabled.includes("inbox") ? 82 : 0`, `enabled.includes("inbox") ? 99 : 0`));
  assert.ok(!edited.ok);
  assert.match(edited.reason, /already patched, but the panel widths/);
});

const chordsOf = (json: string): Record<string, string> => (JSON.parse(json) as Record<string, Record<string, string>>)[KEYS_SECTION] ?? {};

test("keys: the section is added at the end with each chord mapped to the tab bar's command", () => {
  const patched = patchKeys(KEYS, { inbox: "cmd-alt-i", sessions: "cmd-alt-z", "new-task": "cmd-alt-y" });
  assert.deepEqual(chordsOf(patched.json), {
    "cmd-alt-i": "mission-control-tabs.inbox",
    "cmd-alt-z": "mission-control-tabs.sessions",
    "cmd-alt-y": "mission-control-tabs.new-task",
  });
  assert.deepEqual(Object.keys(JSON.parse(patched.json)), ["global", "terminal", "mod:editor", KEYS_SECTION]);
  // Everything else is as it was.
  const { [KEYS_SECTION]: _ours, ...rest } = JSON.parse(patched.json);
  assert.deepEqual(rest, JSON.parse(KEYS));
  assert.deepEqual(patched.skipped, []);
  assert.equal(patched.added.length, 3);
});

test("keys: a chord already bound in global or terminal is skipped and reported, whatever the modifier order", () => {
  const patched = patchKeys(KEYS, DEFAULT_CHORDS);
  assert.deepEqual(chordsOf(patched.json), { "cmd-alt-i": "mission-control-tabs.inbox" });
  assert.deepEqual(patched.skipped.map((skip) => [skip.command, skip.chord]), [["sessions", "cmd-alt-s"], ["new-task", "cmd-alt-n"]]);
  assert.match(patched.skipped[0]?.why ?? "", /"space\.next"/);
  const reordered = patchKeys(KEYS, { sessions: "alt-cmd-s" });
  assert.equal(reordered.skipped.length, 1);
});

test("keys: the person's own bindings in the section are never overwritten, and a rebound command is not re-added", () => {
  const withSection = JSON.stringify({ ...JSON.parse(KEYS), [KEYS_SECTION]: { "cmd-alt-i": "mine.thing", "ctrl-shift-j": "mission-control-tabs.sessions" } });
  const patched = patchKeys(withSection, { inbox: "cmd-alt-i", sessions: "cmd-alt-z", "new-task": "cmd-alt-y" });
  assert.deepEqual(chordsOf(patched.json), {
    "cmd-alt-i": "mine.thing",
    "ctrl-shift-j": "mission-control-tabs.sessions",
    "cmd-alt-y": "mission-control-tabs.new-task",
  });
  assert.deepEqual(patched.skipped.map((skip) => skip.command), ["inbox"]);
});

test("keys: a second run adds nothing and returns the file untouched; a broken file is reported, not rewritten", () => {
  const first = patchKeys(KEYS, { inbox: "cmd-alt-i" });
  const second = patchKeys(first.json, { inbox: "cmd-alt-i" });
  assert.deepEqual(second.added, []);
  assert.equal(second.json, first.json);
  const broken = patchKeys("{ nope", DEFAULT_CHORDS);
  assert.match(broken.error ?? "", /not JSON/);
  assert.equal(broken.json, "{ nope");
  assert.match(patchKeys("[]", DEFAULT_CHORDS).error ?? "", /not an object/);
});

test("daemons: prod when no label is set, the label otherwise, with this daemon's url, mctl and key", () => {
  const prod = daemonEntry({ MISSION_PORT: "7317" }, ["/bin/mctl"], "k1");
  assert.deepEqual(prod, { id: "prod", label: "prod", title: "Mission Control", url: "http://127.0.0.1:7317", mctl: ["/bin/mctl"], transport: "installed-mctl", key: "k1" });
  const dev = daemonEntry({ MISSION_PORT: "7417", MISSION_HERDR_APP_LABEL: " Dev Stack " }, ["/dev/mctl"], "k2");
  assert.deepEqual(dev, { id: "dev-stack", label: "dev-stack", title: "Mission Control (dev-stack)", url: "http://127.0.0.1:7417", mctl: ["/dev/mctl"], transport: "installed-mctl", key: "k2" });
});

test("daemons: an upsert keeps the other entries, replaces its own and tolerates a damaged file", () => {
  const prod = daemonEntry({ MISSION_PORT: "7317" }, ["/bin/mctl"], "k1");
  const dev = daemonEntry({ MISSION_PORT: "7417", MISSION_HERDR_APP_LABEL: "dev" }, ["/dev/mctl"], "k2");
  const one = upsertDaemon(null, prod);
  const two = upsertDaemon(one, dev);
  assert.deepEqual(parseDaemons(two), { version: 1, daemons: [prod, dev] });
  const moved = upsertDaemon(two, { ...prod, mctl: ["/new/mctl"] });
  assert.deepEqual(parseDaemons(moved).daemons.map((daemon) => [daemon.id, daemon.mctl]), [["prod", ["/new/mctl"]], ["dev", ["/dev/mctl"]]]);
  assert.equal(upsertDaemon(moved, { ...prod, mctl: ["/new/mctl"] }), moved);
  assert.deepEqual(parseDaemons(upsertDaemon("{ broken", prod)).daemons, [prod]);
  assert.deepEqual(parseDaemons(JSON.stringify({ daemons: [{ id: 1 }, prod] })).daemons, [prod]);
});
