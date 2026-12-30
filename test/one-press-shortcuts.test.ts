import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { mergeShortcuts, removeShortcuts } from "../src/cli/keybindings.ts";
import { checkKeys, run as runKeysStep } from "../src/cli/setup-steps/keys.ts";
import { resolveDeps, type SetupDeps } from "../src/cli/setup-steps/context.ts";
import { screenForKey, screenMove } from "../src/modv2/hooks/screens.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { onePressShortcutsEnabled } from "../src/server/home-dispatch/one-press.ts";
import { HEADLESS_MODE_FLAG_ID, ONE_PRESS_SHORTCUTS_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { ALL_SHORTCUTS, HEADLESS_SHORTCUTS, SCREEN_COMMANDS, SCREEN_SHORTCUTS, shortcutForCommand, shortcutsFor, type Screen } from "../src/shared/headless-shortcuts.ts";
import { tempDir } from "./temp-root.mjs";

type Blocks = { context: string; bindings: Record<string, string | null> }[];
const blocksOf = (file: unknown): Blocks => (file as { bindings: Blocks }).bindings;
const chat = (file: unknown) => blocksOf(file).find((block) => block.context === "Chat")!.bindings;
const COMBOS = ["ctrl+s", "ctrl+q", "ctrl+l", "ctrl+f", "ctrl+g"];

test("one table gives each screen its combination, and drops only ctrl+x i and ctrl+x d", () => {
  assert.deepEqual(SCREEN_SHORTCUTS.map((s) => [s.chord, s.target.kind === "screen" && s.target.screen]), [
    ["ctrl+s", "sessions"], ["ctrl+q", "inbox"], ["ctrl+l", "launcher"], ["ctrl+f", "workflows"], ["ctrl+g", "retro"],
  ]);
  assert.equal(shortcutsFor(false), HEADLESS_SHORTCUTS, "off is today's table");
  const on = shortcutsFor(true).map((s) => s.chord);
  assert.deepEqual(HEADLESS_SHORTCUTS.map((s) => s.chord).filter((chord) => !on.includes(chord)), ["ctrl+x i", "ctrl+x d"]);
  for (const kept of ["ctrl+x 1", "ctrl+x 9", "ctrl+x r 1", "ctrl+x r 9", "ctrl+x ]", "ctrl+x [", "ctrl+x /"]) assert.ok(on.includes(kept), kept);
  assert.equal(new Set(ALL_SHORTCUTS.map((s) => s.command)).size, ALL_SHORTCUTS.length);
  assert.equal(shortcutForCommand(SCREEN_COMMANDS.inbox)?.chord, "ctrl+q");
});

test("a screen's own combination closes it, another switches straight to it", () => {
  const move = (open: Screen[], pressed: Screen) => screenMove(new Set(open), pressed);
  assert.deepEqual(move([], "retro"), { close: [], open: "retro" });
  assert.deepEqual(move(["retro"], "retro"), { close: ["retro"], open: null });
  assert.deepEqual(move(["retro"], "workflows"), { close: ["retro"], open: "workflows" });
  assert.deepEqual(move(["sessions", "launcher"], "workflows"), { close: ["sessions", "launcher"], open: "workflows" });
  // Sessions and Inbox are one pane: moving between them never closes it.
  assert.deepEqual(move(["sessions"], "inbox"), { close: [], open: "inbox" });
  assert.deepEqual(move(["inbox"], "sessions"), { close: [], open: "sessions" });
});

test("a key in the mod's pane is a screen only on the chord the person has bound", () => {
  const bound = new Map([[SCREEN_COMMANDS.sessions, "ctrl+s"], [SCREEN_COMMANDS.inbox, "control+alt+q"]]);
  const chordOf = (command: string) => bound.get(command);
  assert.equal(screenForKey({ key: "s", ctrl: true }, chordOf), "sessions");
  assert.equal(screenForKey({ key: "q", ctrl: true, meta: true }, chordOf), "inbox");
  assert.equal(screenForKey({ key: "q", ctrl: true }, chordOf), null, "rebound, so the default is not the mod's");
  assert.equal(screenForKey({ key: "s" }, chordOf), null, "a letter typed is a letter");
  assert.equal(screenForKey({ key: "g", ctrl: true }, chordOf), null, "a key setup skipped is left alone");
  assert.equal(screenForKey({ key: "f8" }, () => "f8"), "sessions", "a moved combination needs no Ctrl or Alt");
  assert.equal(screenForKey({ key: "s" }, () => "s"), null, "a character typed on its own is still text");
});

test("a first merge with the preview on binds the combinations and neither replaced chord", () => {
  const { next, added, removed, skipped } = mergeShortcuts(null, true);
  assert.deepEqual(removed, []);
  assert.deepEqual(skipped, []);
  assert.deepEqual(added, shortcutsFor(true).map((s) => s.chord));
  assert.equal(chat(next)["ctrl+q"], "command:mission-key-waiting");
  assert.equal(chat(next)["ctrl+x i"], undefined);
  assert.equal(mergeShortcuts(next, true).next, null, "a second merge changes nothing");
});

test("upgrading takes away ctrl+x i and ctrl+x d, and turning the preview off puts them back", () => {
  const before = mergeShortcuts(null).next;
  const on = mergeShortcuts(before, true);
  assert.deepEqual([...on.removed].sort(), ["ctrl+x d", "ctrl+x i"]);
  assert.deepEqual(on.added, COMBOS);
  assert.equal(chat(on.next)["ctrl+x 1"], "command:mission-session-1");

  const off = mergeShortcuts(on.next, false);
  assert.deepEqual([...off.removed].sort(), [...COMBOS].sort());
  assert.deepEqual(Object.keys(chat(off.next)).sort(), Object.keys(chat(before)).sort());
  assert.equal(mergeShortcuts(off.next, false).next, null);
});

test("a chord the person moved the pane or launcher onto is theirs and stays", () => {
  const { next, removed } = mergeShortcuts({ bindings: [{ context: "Chat", bindings: { "ctrl+o": "command:mission-key-dispatch" } }] }, true);
  assert.deepEqual(removed, []);
  assert.equal(chat(next)["ctrl+o"], "command:mission-key-dispatch");
});

test("a key the person bound, unbound, or starts a chord with is left alone and reported", () => {
  const own = { bindings: [
    { context: "Chat", bindings: { "ctrl+s": "chat:stash", "ctrl+f x": "command:their-own" } },
    { context: "Global", bindings: { "Control+L": null } },
  ] };
  const { next, added, skipped } = mergeShortcuts(own, true);
  assert.deepEqual(skipped.map((s) => s.chord).sort(), ["ctrl+f x", "ctrl+l", "ctrl+s"]);
  assert.equal(chat(next)["ctrl+s"], "chat:stash");
  assert.equal(chat(next)["ctrl+f"], undefined);
  assert.ok(added.includes("ctrl+q") && added.includes("ctrl+g"));
});

test("removal takes the combinations too", () => {
  const { removed, next } = removeShortcuts(mergeShortcuts(null, true).next);
  assert.equal(removed, shortcutsFor(true).length);
  assert.deepEqual(blocksOf(next), []);
});

/** A daemon that answers the flag read with `answer`; null is one that is not running. */
function rig(answer: boolean | null, headless = true) {
  const home = tempDir("mission-one-press-");
  const fetch: SetupDeps["fetch"] = async () => {
    if (answer === null) throw new Error("connection refused");
    return { ok: true, status: 200, json: async () => ({ config: { overrides: { [HEADLESS_MODE_FLAG_ID]: headless, [ONE_PRESS_SHORTCUTS_FLAG_ID]: answer } } }) };
  };
  const deps = resolveDeps({ env: { HOME: home }, home, stateDir: join(home, "state"), modSource: join(home, "mod"), fetch });
  const path = join(home, ".claude", "keybindings.json");
  return {
    deps,
    path,
    read: () => JSON.parse(readFileSync(path, "utf8")) as unknown,
    write: (file: unknown) => {
      mkdirSync(join(home, ".claude"), { recursive: true });
      writeFileSync(path, JSON.stringify(file));
    },
    run: (off = false) => runKeysStep({ live: false, off, deps }),
  };
}

test("the keys step binds the set the daemon's flag asks for, and says what it removed", async () => {
  const off = rig(false);
  await off.run();
  assert.equal(chat(off.read())["ctrl+x i"], "command:mission-key-inbox");
  assert.equal(chat(off.read())["ctrl+s"], undefined);

  const on = rig(true);
  on.write(off.read());
  const upgraded = await on.run();
  assert.equal(upgraded.status, "ok");
  assert.match(upgraded.message, /bound 5 chords \(ctrl\+s, ctrl\+q, ctrl\+l, ctrl\+f, …\)/);
  assert.match(upgraded.message, /removed ctrl\+x/);
  assert.equal((await on.run()).message, `the keyboard shortcuts are already bound in ${on.path}`);
  assert.equal((await checkKeys(on.deps)).status, "ok");
});

test("a daemon that does not answer never takes bound combinations away", async () => {
  const down = rig(null);
  down.write(mergeShortcuts(null, true).next);
  assert.equal((await down.run()).message, `the keyboard shortcuts are already bound in ${down.path}`);
  assert.equal((await checkKeys(down.deps)).status, "ok");
});

test("with no daemon, a file holding both modes' commands keeps both as they are", async () => {
  // The person moved ctrl+q, turned the preview off and ran setup: their key stayed and ctrl+x i and d came back.
  const moved = mergeShortcuts(null, true).next;
  delete chat(moved)["ctrl+q"];
  chat(moved)["ctrl+y"] = "command:mission-key-waiting";
  const installed = mergeShortcuts(moved, false).next;

  const down = rig(null);
  down.write(installed);
  await down.run();
  assert.deepEqual(chat(down.read()), chat(installed), "ctrl+x i and d stay, and no combination returns");
  assert.equal((await checkKeys(down.deps)).status, "ok");
});

test("a longer chord bound in Global is reported as Global's", () => {
  const { skipped } = mergeShortcuts({ bindings: [{ context: "Global", bindings: { "ctrl+f x": "command:their-own" } }] }, true);
  assert.deepEqual(skipped, [{ context: "Global", chord: "ctrl+f x", action: "command:their-own" }]);
});

test("doctor finds a leftover combination however it is spelled", async () => {
  const off = rig(false);
  const installed = mergeShortcuts(null, false).next;
  chat(installed)["Control+S"] = "command:mission-key-sessions";
  off.write(installed);
  const check = await checkKeys(off.deps);
  assert.match(check.message, /one-press shortcuts are off, but ctrl\+s are still bound/);
});

test("doctor asks the daemon once, so a daemon that goes away mid-check hides nothing", async () => {
  const off = rig(false);
  off.write(mergeShortcuts(null, true).next);
  let asked = 0;
  const once: SetupDeps["fetch"] = (...args) => (asked++ === 0 ? off.deps.fetch(...args) : Promise.reject(new Error("connection refused")));
  const check = await checkKeys({ ...off.deps, fetch: once });
  assert.match(check.message, /still bound/);
  assert.equal(asked, 1);
});

test("with Headless mode off the keys step binds the chords, whatever the preview says", async () => {
  const off = rig(true, false);
  off.write({ bindings: [] });
  await off.run();
  assert.equal(chat(off.read())["ctrl+s"], undefined);
  assert.equal(chat(off.read())["ctrl+x i"], "command:mission-key-inbox");
});

test("doctor warns when the preview is off and the combinations are still bound", async () => {
  const off = rig(false);
  off.write(mergeShortcuts(null, true).next);
  const check = await checkKeys(off.deps);
  assert.equal(check.status, "warn");
  assert.match(check.message, /one-press shortcuts are off, but ctrl\+s, ctrl\+q, ctrl\+l, ctrl\+f, ctrl\+g are still bound/);
});

test("the daemon says one-press only while Headless mode and its own preview are both on", () => {
  const set = (id: string, enabled: boolean) => assert.equal(applyFeatureFlagIntent({ kind: "flag", id: id as typeof HEADLESS_MODE_FLAG_ID, enabled }).ok, true);
  assert.equal(onePressShortcutsEnabled(), false, "a preview starts off");
  set(ONE_PRESS_SHORTCUTS_FLAG_ID, true);
  set(HEADLESS_MODE_FLAG_ID, false);
  assert.equal(onePressShortcutsEnabled(), false);
  set(HEADLESS_MODE_FLAG_ID, true);
  assert.equal(onePressShortcutsEnabled(), true);
});

test("the keys step keeps a change made to the file while it asks the daemon for the flag", async () => {
  const home = tempDir("mission-one-press-");
  const path = join(home, ".claude", "keybindings.json");
  mkdirSync(join(home, ".claude"), { recursive: true });
  const fetch: SetupDeps["fetch"] = async () => {
    writeFileSync(path, JSON.stringify({ bindings: [{ context: "Chat", bindings: { "ctrl+n": "command:compact" } }] }));
    return { ok: true, status: 200, json: async () => ({ config: { overrides: {} } }) };
  };
  await runKeysStep({ live: false, deps: resolveDeps({ env: { HOME: home }, home, stateDir: join(home, "state"), modSource: join(home, "mod"), fetch }) });
  assert.equal(chat(JSON.parse(readFileSync(path, "utf8")))["ctrl+n"], "command:compact");
});
