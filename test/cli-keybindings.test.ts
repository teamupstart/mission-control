import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { keybindingsPath, mergeShortcuts, readKeybindings, removeShortcuts, writeKeybindings } from "../src/cli/keybindings.ts";
import { checkKeys, run as runKeysStep } from "../src/cli/setup-steps/keys.ts";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { HEADLESS_SHORTCUTS, SHORTCUT_CONTEXTS, keybindingBlocks } from "../src/shared/headless-shortcuts.ts";
import { tempDir } from "./temp-root.mjs";

type Blocks = { context: string; bindings: Record<string, string | null> }[];
const blocksOf = (file: unknown): Blocks => keybindingBlocks(file);
const ENTRIES = HEADLESS_SHORTCUTS.length * SHORTCUT_CONTEXTS.length;

test("the file is Claude Code's: CLAUDE_CONFIG_DIR when set, else ~/.claude", () => {
  assert.equal(keybindingsPath({}, "/home/me"), "/home/me/.claude/keybindings.json");
  assert.equal(keybindingsPath({ CLAUDE_CONFIG_DIR: "/cfg" }, "/home/me"), "/cfg/keybindings.json");
  assert.equal(keybindingsPath({ CLAUDE_CONFIG_DIR: "  " }, "/home/me"), "/home/me/.claude/keybindings.json");
});

test("a first merge binds every chord in Global and Pane under Claude Code's own header", () => {
  const { next, added, skipped } = mergeShortcuts(null);
  assert.equal(added, ENTRIES);
  assert.deepEqual(skipped, []);
  assert.ok(next);
  assert.match(String(next.$schema), /claude-code-keybindings/);
  const blocks = blocksOf(next);
  assert.deepEqual(blocks.map((b) => b.context), ["Global", "Pane"]);
  for (const block of blocks) {
    assert.equal(block.bindings["ctrl+x i"], "command:mission-control-inbox");
    assert.equal(block.bindings["ctrl+x r 9"], "command:mission-resident-9");
    assert.equal(Object.keys(block.bindings).length, HEADLESS_SHORTCUTS.length);
  }
  assert.deepEqual(mergeShortcuts(next), { next: null, added: 0, skipped: [] }, "a second merge changes nothing");
});

test("a chord the person bound, or unbound, is theirs: it is kept and named, and the rest still bind", () => {
  const file = {
    $schema: "theirs",
    other: { kept: true },
    bindings: [
      { context: "Chat", bindings: { enter: "chat:submit" } },
      { context: "Global", bindings: { "ctrl+x d": "command:their-own", "ctrl+x /": null } },
      { context: "Global", bindings: { "ctrl+x 1": "command:mission-session-1" } },
      "not a block",
    ],
  };
  const before = JSON.stringify(file);
  const { next, added, skipped } = mergeShortcuts(file);
  assert.equal(JSON.stringify(file), before, "the caller's object is never edited");
  assert.deepEqual(skipped, [
    { context: "Global", chord: "ctrl+x d", action: "command:their-own" },
    { context: "Global", chord: "ctrl+x /", action: null },
  ]);
  // Global already holds three chords across its two blocks; Pane is new and gets every one.
  assert.equal(added, ENTRIES - 3);
  assert.ok(next);
  assert.equal(next.$schema, "theirs");
  assert.deepEqual(next.other, { kept: true });
  const list = next.bindings as unknown[];
  assert.equal(list[3], "not a block", "a block it cannot read is carried over untouched");
  const [chat, global, second, pane] = blocksOf(next);
  assert.deepEqual(chat, { context: "Chat", bindings: { enter: "chat:submit" } });
  assert.equal(global!.bindings["ctrl+x d"], "command:their-own");
  assert.equal(global!.bindings["ctrl+x /"], null);
  assert.equal(global!.bindings["ctrl+x i"], "command:mission-control-inbox", "a new chord goes in the first block of its context");
  assert.equal("ctrl+x 1" in global!.bindings, false, "a chord bound in the second block is not bound twice");
  assert.deepEqual(second, { context: "Global", bindings: { "ctrl+x 1": "command:mission-session-1" } });
  assert.equal(pane!.context, "Pane");
  assert.equal(pane!.bindings["ctrl+x d"], "command:mission-key-dispatch");
});

test("--off takes away only the mod's entries, wherever they are bound, and leaves the person's", () => {
  const merged = mergeShortcuts({ bindings: [{ context: "Global", bindings: { "ctrl+x d": "command:their-own", "ctrl+o 1": "command:mission-session-1" } }] }).next;
  const { next, removed } = removeShortcuts(merged);
  // Every entry merge added, plus the person's own rebinding of a mod command.
  assert.equal(removed, ENTRIES - 1 + 1);
  assert.deepEqual(blocksOf(next), [
    { context: "Global", bindings: { "ctrl+x d": "command:their-own" } },
    { context: "Pane", bindings: {} },
  ]);
  assert.deepEqual(removeShortcuts(next), { next: null, removed: 0 });
  assert.deepEqual(removeShortcuts(null), { next: null, removed: 0 });
});

test("reading tells a missing or empty file from one that is not JSON, and a write lands whole", async () => {
  const dir = tempDir("mission-keybindings-");
  const path = join(dir, "nested", "keybindings.json");
  assert.deepEqual(await readKeybindings(path), { kind: "missing" });
  mkdirSync(join(dir, "nested"));
  writeFileSync(path, "  \n");
  assert.deepEqual(await readKeybindings(path), { kind: "missing" });
  writeFileSync(path, "{ nope");
  const invalid = await readKeybindings(path);
  assert.equal(invalid.kind, "invalid");
  await writeKeybindings(path, { bindings: [] });
  assert.deepEqual(await readKeybindings(path), { kind: "file", file: { bindings: [] } });
  assert.deepEqual(readdirSync(join(dir, "nested")), ["keybindings.json"], "no temporary sibling is left behind");
});

function keysRig(mod: "v1" | "v2" = "v2") {
  const home = tempDir("mission-keys-step-");
  const deps = resolveDeps({ env: { HOME: home }, home, stateDir: join(home, "state"), modSource: join(home, "mod"), mod });
  const path = join(home, ".claude", "keybindings.json");
  const read = () => JSON.parse(readFileSync(path, "utf8")) as unknown;
  return { home, deps, path, read, run: (off = false) => runKeysStep({ live: false, off, deps }) };
}

test("the keys step binds the chords, says so once, and leaves a chord the person took", async () => {
  const r = keysRig();
  const first = await r.run();
  assert.equal(first.status, "ok");
  assert.equal(first.message, `bound 23 chords (ctrl+x i, d, 1-9, r 1-9, ], [, /) in ${r.path}`);
  assert.deepEqual(await r.run(), { id: "keys", status: "ok", message: `the keyboard shortcuts are already bound in ${r.path}` });

  writeFileSync(r.path, JSON.stringify({ bindings: [{ context: "Global", bindings: { "ctrl+x d": "command:their-own" } }, { context: "Pane", bindings: { "ctrl+x d": "command:their-own" } }] }));
  const partial = await r.run();
  assert.equal(partial.message, `bound ${ENTRIES - 2} missing chord entries in ${r.path}; left ctrl+x d as you bound it`);
  assert.equal(blocksOf(r.read())[0]!.bindings["ctrl+x d"], "command:their-own");
});

test("the keys step refuses a file that is not JSON rather than writing over it", async () => {
  const r = keysRig();
  mkdirSync(join(r.home, ".claude"));
  writeFileSync(r.path, "{ broken");
  const result = await r.run();
  assert.equal(result.status, "failed");
  assert.match(result.message, /could not read .*keybindings\.json \(not valid JSON: .*\); fix or move it, then run `mctl setup` again/);
  assert.equal(readFileSync(r.path, "utf8"), "{ broken");
});

test("--off removes the chords, and the v1 mod has none to bind", async () => {
  const r = keysRig();
  assert.equal((await r.run(true)).message, "no Mission Control keyboard shortcuts were bound");
  await r.run();
  assert.equal((await r.run(true)).message, `removed ${ENTRIES} Mission Control keyboard shortcuts from ${r.path}`);
  assert.deepEqual(blocksOf(r.read()), [{ context: "Global", bindings: {} }, { context: "Pane", bindings: {} }]);

  const v1 = keysRig("v1");
  assert.deepEqual(await v1.run(), { id: "keys", status: "ok", message: "the v1 mod has no keyboard shortcuts to bind" });
});

test("doctor's keys check warns with the fix until every chord is bound from the prompt", async () => {
  const r = keysRig();
  const none = await checkKeys(r.deps, "v2");
  assert.equal(none.status, "warn");
  assert.equal(none.message, "23 of 23 keyboard shortcuts are not bound (ctrl+x i, ctrl+x d, ctrl+x 1, ctrl+x 2, …)");
  assert.match(none.fix ?? "", /Run `mctl setup`/);

  await r.run();
  assert.deepEqual(await checkKeys(r.deps, "v2"), { name: "keys", status: "ok", message: "all 23 keyboard shortcuts are bound" });

  // A rebinding counts as bound; a command bound only in Pane does not, because it does nothing from the prompt.
  const file = r.read() as { bindings: Blocks };
  const global = file.bindings[0]!.bindings;
  global["ctrl+o 1"] = global["ctrl+x 1"]!;
  delete global["ctrl+x 1"];
  delete global["ctrl+x /"];
  writeFileSync(r.path, JSON.stringify(file));
  assert.equal((await checkKeys(r.deps, "v2")).message, "1 of 23 keyboard shortcuts are not bound (ctrl+x /)");

  writeFileSync(r.path, "{");
  assert.equal((await checkKeys(r.deps, "v2")).status, "warn", "an unreadable file is a warning, never a failure");
  assert.equal((await checkKeys(r.deps, "v1")).status, "ok");
});
