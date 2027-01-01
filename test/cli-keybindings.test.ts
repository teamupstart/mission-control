import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, lstatSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { keybindingsPath, mergeShortcuts, readKeybindings, removeShortcuts, writeKeybindings } from "../src/cli/keybindings.ts";
import { checkKeys, run as runKeysStep } from "../src/cli/setup-steps/keys.ts";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { HEADLESS_SHORTCUTS, keybindingBlocks } from "../src/shared/headless-shortcuts.ts";
import { tempDir } from "./temp-root.mjs";

type Blocks = { context: string; bindings: Record<string, string | null> }[];
const blocksOf = (file: unknown): Blocks => keybindingBlocks(file);
const CHORDS = HEADLESS_SHORTCUTS.map((shortcut) => shortcut.chord);
/** What an earlier build of `mctl setup` wrote: every chord in Global and in Pane, the pane chord on the typed command. */
const earlierBuild = () => {
  const bindings = Object.fromEntries(HEADLESS_SHORTCUTS.map((s) => [s.chord, s.target.kind === "pane" ? "command:mission-control-inbox" : `command:${s.command}`]));
  return { bindings: [{ context: "Global", bindings: { "ctrl+x z": "app:cycleDiffBase", ...bindings } }, { context: "Pane", bindings: { ...bindings } }] };
};

test("the file is Claude Code's: CLAUDE_CONFIG_DIR when set, else ~/.claude", () => {
  assert.equal(keybindingsPath({}, "/home/me"), "/home/me/.claude/keybindings.json");
  assert.equal(keybindingsPath({ CLAUDE_CONFIG_DIR: "/cfg" }, "/home/me"), "/cfg/keybindings.json");
  assert.equal(keybindingsPath({ CLAUDE_CONFIG_DIR: "  " }, "/home/me"), "/home/me/.claude/keybindings.json");
});

test("a first merge binds every chord in the Chat context under Claude Code's own header", () => {
  const { next, added, moved, skipped } = mergeShortcuts(null);
  assert.deepEqual(added, CHORDS);
  assert.deepEqual(moved, []);
  assert.deepEqual(skipped, []);
  assert.ok(next);
  assert.match(String(next.$schema), /claude-code-keybindings/);
  const blocks = blocksOf(next);
  assert.deepEqual(blocks.map((b) => b.context), ["Chat"], "Claude Code warns about a command binding in any other context");
  assert.equal(blocks[0]!.bindings["ctrl+x i"], "command:mission-key-inbox");
  assert.equal(blocks[0]!.bindings["ctrl+x r 9"], "command:mission-resident-9");
  assert.equal(Object.keys(blocks[0]!.bindings).length, HEADLESS_SHORTCUTS.length);
  assert.deepEqual(mergeShortcuts(next), { next: null, added: [], moved: [], removed: [], skipped: [] }, "a second merge changes nothing");
});

test("an earlier build's Global and Pane entries move to Chat, the pane chord onto its own command", () => {
  const file = earlierBuild();
  const { next, added, moved, skipped } = mergeShortcuts(file);
  assert.deepEqual(added, []);
  assert.deepEqual(moved, CHORDS, "each chord once, though Global and Pane both held it");
  assert.deepEqual(skipped, []);
  assert.deepEqual(blocksOf(next), [
    { context: "Global", bindings: { "ctrl+x z": "app:cycleDiffBase" } },
    { context: "Chat", bindings: Object.fromEntries(HEADLESS_SHORTCUTS.map((s) => [s.chord, `command:${s.command}`])) },
  ], "the person's own Global entry stays, and the emptied Pane block goes");
  assert.equal(mergeShortcuts(next).next, null, "a second merge changes nothing");
});

test("a chord the person moved stays moved: the default is not added back beside it", () => {
  const chat = Object.fromEntries(HEADLESS_SHORTCUTS.map((s) => [s.chord, `command:${s.command}`]));
  delete chat["ctrl+x i"];
  chat["ctrl+x b"] = "command:mission-key-inbox";
  const file = { bindings: [{ context: "Chat", bindings: chat }, { context: "Global", bindings: { "ctrl+o 1": "command:mission-session-1" } }] };
  const { next, added, moved } = mergeShortcuts(file);
  assert.deepEqual(added, []);
  assert.deepEqual(moved, [], "a rebinding in Global of a command Chat already binds is dropped, not moved");
  const [onlyChat, ...rest] = blocksOf(next);
  assert.deepEqual(rest, []);
  assert.equal(onlyChat!.bindings["ctrl+x b"], "command:mission-key-inbox");
  assert.equal("ctrl+x i" in onlyChat!.bindings, false);
});

test("a chord the person bound, or unbound, in Chat or Global is theirs: it is kept and named, and the rest still bind", () => {
  const file = {
    $schema: "theirs",
    other: { kept: true },
    bindings: [
      { context: "Chat", bindings: { enter: "chat:submit", "ctrl+x /": null } },
      { context: "Global", bindings: { "ctrl+x d": "command:their-own" } },
      { context: "Chat", bindings: { "ctrl+x 1": "command:mission-session-1" } },
      "not a block",
    ],
  };
  const before = JSON.stringify(file);
  const { next, added, skipped } = mergeShortcuts(file);
  assert.equal(JSON.stringify(file), before, "the caller's object is never edited");
  assert.deepEqual(skipped, [
    { context: "Global", chord: "ctrl+x d", action: "command:their-own" },
    { context: "Chat", chord: "ctrl+x /", action: null },
  ]);
  assert.equal(added.length, HEADLESS_SHORTCUTS.length - 3, "every chord but the two taken and the one already bound");
  assert.ok(next);
  assert.equal(next.$schema, "theirs");
  assert.deepEqual(next.other, { kept: true });
  assert.equal((next.bindings as unknown[])[3], "not a block", "a block it cannot read is carried over untouched");
  const [chat, global, second] = blocksOf(next);
  assert.equal(chat!.bindings.enter, "chat:submit");
  assert.equal(chat!.bindings["ctrl+x /"], null);
  assert.equal(chat!.bindings["ctrl+x i"], "command:mission-key-inbox", "a new chord goes in the first block of its context");
  assert.equal("ctrl+x 1" in chat!.bindings, false, "a chord bound in the second block is not bound twice");
  assert.deepEqual(global, { context: "Global", bindings: { "ctrl+x d": "command:their-own" } });
  assert.deepEqual(second, { context: "Chat", bindings: { "ctrl+x 1": "command:mission-session-1" } });
});

test("--off takes away only the mod's entries, wherever they are bound, and leaves the person's", () => {
  const merged = mergeShortcuts({ bindings: [{ context: "Chat", bindings: { "ctrl+x d": "command:their-own", "ctrl+o 1": "command:mission-session-1", "ctrl+x b": "command:mission-control-inbox" } }] }).next;
  const { next, removed } = removeShortcuts(merged);
  // Every entry merge added, plus the person's own rebinding of a mod command.
  assert.equal(removed, HEADLESS_SHORTCUTS.length - 1);
  assert.deepEqual(blocksOf(next), [
    { context: "Chat", bindings: { "ctrl+x d": "command:their-own", "ctrl+x b": "command:mission-control-inbox" } },
  ], "the person's own binding of the typed inbox command, on a chord of theirs, is theirs");
  assert.deepEqual(removeShortcuts(next), { next: null, removed: 0 });
  assert.deepEqual(removeShortcuts(null), { next: null, removed: 0 });
  assert.deepEqual(blocksOf(removeShortcuts(earlierBuild()).next), [{ context: "Global", bindings: { "ctrl+x z": "app:cycleDiffBase" } }], "an earlier build's entries go too");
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

function keysRig() {
  const home = tempDir("mission-keys-step-");
  // No daemon: the flag read must never reach one running on this machine.
  const fetch = async () => {
    throw new Error("connection refused");
  };
  const deps = resolveDeps({ env: { HOME: home }, home, stateDir: join(home, "state"), modSource: join(home, "mod"), fetch });
  const path = join(home, ".claude", "keybindings.json");
  const read = () => JSON.parse(readFileSync(path, "utf8")) as unknown;
  const write = (file: unknown) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(path, JSON.stringify(file));
  };
  return { home, deps, path, read, write, run: (off = false) => runKeysStep({ live: false, off, deps }) };
}

test("the keys step binds the chords, says so once, and leaves a chord the person took", async () => {
  const r = keysRig();
  const first = await r.run();
  assert.equal(first.status, "ok");
  assert.equal(first.message, `bound 26 chords (ctrl+x i, d, a, m, w, 1-9, r 1-9, ], [, /) in ${r.path}`);
  assert.deepEqual(await r.run(), { id: "keys", status: "ok", message: `the keyboard shortcuts are already bound in ${r.path}` });

  r.write({ bindings: [{ context: "Global", bindings: { "ctrl+x d": "command:their-own" } }] });
  assert.equal((await r.run()).message, `bound 25 chords (ctrl+x i, ctrl+x a, ctrl+x m, ctrl+x w, …) in ${r.path}; left ctrl+x d as you bound it`);

  const file = r.read() as { bindings: Blocks };
  delete file.bindings[1]!.bindings["ctrl+x /"];
  r.write(file);
  assert.equal((await r.run()).message, `bound ctrl+x / in ${r.path}; left ctrl+x d as you bound it`, "one chord is named, not counted");
});

test("the keys step moves an earlier build's entries into Chat and says so", async () => {
  const r = keysRig();
  r.write(earlierBuild());
  assert.equal((await r.run()).message, `moved 26 chords (ctrl+x i, d, a, m, w, 1-9, r 1-9, ], [, /) into the Chat context, the one Claude Code runs commands from`);
  assert.deepEqual(blocksOf(r.read()).map((block) => block.context), ["Global", "Chat"]);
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

test("--off removes the chords", async () => {
  const r = keysRig();
  assert.equal((await r.run(true)).message, "no Mission Control keyboard shortcuts were bound");
  await r.run();
  assert.equal((await r.run(true)).message, `removed ${HEADLESS_SHORTCUTS.length} Mission Control keyboard shortcuts from ${r.path}`);
  assert.deepEqual(blocksOf(r.read()), [], "the block the step made goes with its entries");
});

test("doctor's keys check warns with the fix until every chord is bound in Chat", async () => {
  const r = keysRig();
  const none = await checkKeys(r.deps);
  assert.equal(none.status, "warn");
  assert.equal(none.message, "26 of 26 keyboard shortcuts are not bound (ctrl+x i, ctrl+x d, ctrl+x a, ctrl+x m, …)");
  assert.match(none.fix ?? "", /Run `mctl setup`/);

  r.write(earlierBuild());
  assert.equal(
    (await checkKeys(r.deps)).message,
    "26 of 26 keyboard shortcuts are not bound in the Chat context, the one Claude Code runs commands from (ctrl+x i, ctrl+x d, ctrl+x a, ctrl+x m, …)",
  );

  await r.run();
  assert.deepEqual(await checkKeys(r.deps), { name: "keys", status: "ok", message: "all 26 keyboard shortcuts are bound" });

  // A rebinding counts as bound; a missing one does not.
  const file = r.read() as { bindings: Blocks };
  const chat = file.bindings.find((block) => block.context === "Chat")!.bindings;
  chat["ctrl+o 1"] = chat["ctrl+x 1"]!;
  delete chat["ctrl+x 1"];
  delete chat["ctrl+x /"];
  r.write(file);
  assert.equal((await checkKeys(r.deps)).message, "1 of 26 keyboard shortcuts are not bound (ctrl+x /)");

  writeFileSync(r.path, "{");
  assert.equal((await checkKeys(r.deps)).status, "warn", "an unreadable file is a warning, never a failure");
});

test("a person's own typed-inbox binding in Chat is theirs: setup keeps it and --off leaves it", () => {
  const own = { bindings: [{ context: "Chat", bindings: { "ctrl+x i": "command:mission-control-inbox" } }] };
  const merged = mergeShortcuts(own);
  assert.deepEqual(merged.skipped, [{ context: "Chat", chord: "ctrl+x i", action: "command:mission-control-inbox" }]);
  assert.equal(blocksOf(merged.next)[0]!.bindings["ctrl+x i"], "command:mission-control-inbox");
  assert.equal(removeShortcuts(own).next, null);
  assert.equal(blocksOf(removeShortcuts(merged.next).next)[0]!.bindings["ctrl+x i"], "command:mission-control-inbox");
});

test("another spelling of a chord is the same chord: control+x D is a conflict, not a second binding", () => {
  const own = { bindings: [{ context: "Chat", bindings: { "control+x D": null } }] };
  const merged = mergeShortcuts(own);
  assert.deepEqual(merged.skipped, [{ context: "Chat", chord: "ctrl+x d", action: null }]);
  const chat = blocksOf(merged.next).find((block) => block.context === "Chat")!;
  assert.equal(chat.bindings["control+x D"], null, "the person's spelling stays as written");
  assert.equal("ctrl+x d" in chat.bindings, false);
});

test("a chord an earlier build left in Pane is not moved over a person's Global unbinding", () => {
  const file = { bindings: [{ context: "Pane", bindings: { "ctrl+x d": "command:mission-key-dispatch" } }, { context: "Global", bindings: { "ctrl+x d": null } }] };
  const merged = mergeShortcuts(file);
  assert.deepEqual(merged.moved, []);
  assert.ok(merged.skipped.some((s) => s.context === "Global" && s.chord === "ctrl+x d" && s.action === null));
  assert.equal(blocksOf(merged.next).some((block) => block.context === "Chat" && "ctrl+x d" in block.bindings), false);
});

test("a reclaimed single-key ctrl+x is not turned back into a prefix: every chord under it is skipped and reported", () => {
  const own = { bindings: [{ context: "Chat", bindings: { "ctrl+x": "chat:externalEditor" } }] };
  const merged = mergeShortcuts(own);
  assert.equal(merged.next, null);
  assert.deepEqual(merged.added, []);
  assert.equal(merged.skipped.length, HEADLESS_SHORTCUTS.length);
  assert.ok(merged.skipped.every((s) => s.chord === "ctrl+x" && s.action === "chat:externalEditor"));
  // An unbound (null) ctrl+x is not an active binding, so the chords bind as usual.
  assert.equal(mergeShortcuts({ bindings: [{ context: "Chat", bindings: { "ctrl+x": null } }] }).added.length, HEADLESS_SHORTCUTS.length);
});

test("a symlinked keybindings file keeps its link and its target is replaced", async () => {
  const dir = tempDir("mission-keybindings-link-");
  const target = join(dir, "dotfiles-keybindings.json");
  const link = join(dir, "keybindings.json");
  writeFileSync(target, JSON.stringify({ bindings: [] }));
  symlinkSync(target, link);
  await writeKeybindings(link, { bindings: [{ context: "Chat", bindings: { "ctrl+x i": "command:mission-key-inbox" } }] });
  assert.equal(lstatSync(link).isSymbolicLink(), true, "the link is still a link");
  assert.deepEqual(JSON.parse(readFileSync(target, "utf8")).bindings[0].bindings, { "ctrl+x i": "command:mission-key-inbox" });
  assert.deepEqual(readdirSync(dir).sort(), ["dotfiles-keybindings.json", "keybindings.json"], "no temporary sibling is left behind");
});

test("a rewrite keeps the file's permissions, and a new file is owner-only", async () => {
  const dir = tempDir("mission-keybindings-mode-");
  const existing = join(dir, "existing.json");
  writeFileSync(existing, "{}");
  chmodSync(existing, 0o600);
  const previous = process.umask(0o022);
  try {
    await writeKeybindings(existing, { bindings: [] });
    assert.equal(statSync(existing).mode & 0o777, 0o600);
    const fresh = join(dir, "fresh.json");
    await writeKeybindings(fresh, { bindings: [] });
    assert.equal(statSync(fresh).mode & 0o777, 0o600);
  } finally {
    process.umask(previous);
  }
});
