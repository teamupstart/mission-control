import assert from "node:assert/strict";
import test from "node:test";
import {
  PLUGIN_SECTION,
  SUPPORTED_PARTS,
  describeParts,
  plainPluginText,
  readManifest,
} from "../src/shared/plugin-api/v1/manifest.ts";

const files = ["plugin.json", `${PLUGIN_SECTION}/board.html`, `${PLUGIN_SECTION}/stats.html`, `${PLUGIN_SECTION}/background.html`];

function manifest(section: Record<string, unknown> | null = {}, top: Record<string, unknown> = {}): string {
  return JSON.stringify({
    $schema: "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
    name: "acme-board",
    version: "1.0.0",
    displayName: "Acme Board",
    ...(section ? {
      extensions: {
        [PLUGIN_SECTION]: {
          api: 1,
          access: "isolated",
          screens: [
            { id: "board", kind: "board", title: "Acme Board", entry: "board.html" },
            { id: "stats", kind: "page", title: "Stats", entry: "stats.html" },
          ],
          background: "background.html",
          ...section,
        },
      },
    } : {}),
    ...top,
  });
}

test("reads the plan's example and names what it adds", () => {
  const { manifest: read, problems, notes } = readManifest(manifest(), files);
  assert.deepEqual(problems, []);
  assert.deepEqual(read, {
    name: "acme-board",
    displayName: "Acme Board",
    version: "1.0.0",
    description: null,
    api: 1,
    access: "isolated",
    screens: [
      { id: "board", kind: "board", title: "Acme Board", entry: `${PLUGIN_SECTION}/board.html` },
      { id: "stats", kind: "page", title: "Stats", entry: `${PLUGIN_SECTION}/stats.html` },
    ],
    background: `${PLUGIN_SECTION}/background.html`,
  });
  assert.deepEqual(describeParts(read!), ["a board", "a page called Stats", "background work"]);
  // Nothing runs in this phase, so every part is listed as not used yet.
  assert.deepEqual(SUPPORTED_PARTS, []);
  assert.deepEqual(notes, [
    'Not used by this version: the board "Acme Board"',
    'Not used by this version: the page "Stats"',
    "Not used by this version: background work",
  ]);
});

test("unknown fields, unknown screen kinds, skills, MCP servers and hooks are notes", () => {
  const { manifest: read, problems, notes } = readManifest(
    manifest({
      theme: "dark",
      screens: [
        { id: "board", kind: "board", title: "Acme Board", entry: "board.html", size: 3 },
        { id: "clock", kind: "widget", title: "Clock", entry: "missing.html" },
      ],
    }, { sparkle: true }),
    [...files, "skills/triage/SKILL.md", "skills/triage/more.md", "mcp.json", "hooks.json"],
  );
  assert.deepEqual(problems, []);
  assert.deepEqual(read?.screens.map((screen) => screen.id), ["board"]);
  for (const note of [
    'Ignored: the unknown field "sparkle" in plugin.json',
    'Ignored: the unknown field "theme" in the Mission Control section',
    'Ignored: the unknown field "size" on the screen "board"',
    'Not used by this version: a screen of the unknown kind "widget"',
    'Included, not used by this version: the skill "triage"',
    "Included, not used by this version: MCP servers (mcp.json)",
    "Included, not used by this version: hooks (hooks.json)",
  ]) assert.ok(notes.includes(note), note);
});

test("two screens that earn the same note say it once", () => {
  const { manifest: read, notes } = readManifest(manifest({
    screens: [
      { id: "one", kind: "page", title: "Stats", entry: "stats.html" },
      { id: "two", kind: "page", title: "Stats", entry: "stats.html" },
      { id: "three", kind: "widget" },
      { id: "four", kind: "widget" },
    ],
  }), files);
  assert.equal(read?.screens.length, 2);
  assert.equal(new Set(notes).size, notes.length);
  assert.ok(notes.includes('Not used by this version: the page "Stats"'));
  assert.ok(notes.includes('Not used by this version: a screen of the unknown kind "widget"'));
});

test("an unknown api or access refuses the plugin", () => {
  const api = readManifest(manifest({ api: 2 }), files);
  assert.equal(api.manifest, null);
  assert.match(api.problems[0]!, /plugin API "2".*newer Mission Control/);
  const access = readManifest(manifest({ access: "full" }), files);
  assert.equal(access.manifest, null);
  assert.match(access.problems[0]!, /access "full"/);
  assert.equal(readManifest(manifest({ api: undefined, access: undefined }), files).problems.length, 2);
  // A string that only looks like the number is not the API this version knows.
  assert.equal(readManifest(manifest({ api: "1" }), files).manifest, null);
});

test("the bundled schema refuses what the specification refuses", () => {
  for (const [label, text] of [
    ["not JSON", "{"],
    ["not an object", "[]"],
    ["no $schema", manifest({}, { $schema: undefined })],
    ["another $schema", manifest({}, { $schema: "https://agent-plugins.org/schemas/9.0.0/plugin.schema.json" })],
    ["no name", manifest({}, { name: undefined })],
    ["capital letters", manifest({}, { name: "Acme" })],
    ["two hyphens", manifest({}, { name: "acme--board" })],
    ["a final dot", manifest({}, { name: "acme." })],
    ["a path as name", manifest({}, { name: "../acme" })],
    ["a long name", manifest({}, { name: "a".repeat(65) })],
    ["a number for version", manifest({}, { version: 1 })],
    ["an unknown author field", manifest({}, { author: { name: "Acme", phone: "1" } })],
    ["no section", manifest(null)],
    ["a section that is not an object", manifest(null, { extensions: { [PLUGIN_SECTION]: "yes" } })],
  ] as const) {
    const read = readManifest(text, files);
    assert.equal(read.manifest, null, label);
    assert.ok(read.problems.length > 0, label);
  }
});

test("a screen or background page must be an html file inside the section folder", () => {
  for (const entry of ["../plugin.html", "/etc/x.html", "a\\b.html", "./board.html", "", "board.js", "missing.html", "a//b.html"]) {
    const screen = readManifest(manifest({ screens: [{ id: "a", kind: "page", title: "A", entry }] }), files);
    assert.equal(screen.manifest, null, `screen ${entry}`);
    assert.equal(readManifest(manifest({ background: entry }), files).manifest, null, `background ${entry}`);
  }
  const page = { kind: "page", title: "A", entry: "board.html" };
  for (const [label, screens] of [
    ["same id twice", [{ ...page, id: "a" }, { ...page, id: "a" }]],
    ["bad id", [{ ...page, id: "A b" }]],
    ["no title", [{ ...page, id: "a", title: " " }]],
    ["no kind", [{ id: "a", title: "A", entry: "board.html" }]],
    ["too many", Array.from({ length: 33 }, (_, i) => ({ ...page, id: `s${i}` }))],
    ["nothing at all", []],
  ] as const) {
    const read = readManifest(manifest({ screens, ...(label === "nothing at all" ? { background: undefined } : {}) }), files);
    assert.equal(read.manifest, null, label);
  }
});

test("a name cannot disguise itself in the approval window", () => {
  assert.equal(plainPluginText("Safe\u202Egnp.exe\n\u0000 board", 80), "Safe gnp.exe board");
  assert.equal([...plainPluginText("x".repeat(200), 80)].length, 80);
  const { manifest: read } = readManifest(manifest({}, { displayName: "\u200B" }), files);
  assert.equal(read?.displayName, "acme-board");
  // A key inherited from Object is a field name like any other, not a known one.
  const odd = readManifest(manifest({}).replace('"name"', '"constructor":1,"__proto__":{"x":1},"name"'), files);
  assert.ok(odd.notes.some((note) => note.includes("constructor")));
  assert.ok(odd.notes.some((note) => note.includes("__proto__")));
});
