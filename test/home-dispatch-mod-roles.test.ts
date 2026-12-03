// Headless mode, round 2: the span and role model. A pane line is spans carrying a semantic role,
// one function maps roles to the engine's theme keys, the glyphs carry the meaning without colour,
// and the glance band takes its glyph from the worst state.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { bandFor } from "../src/mod/attention.ts";
import { viewBuilder } from "../src/mod/pane/builder.ts";
import { nameSpans, nameText } from "../src/mod/pane/names.ts";
import { roleStyle, span, spansText, STATE_GLYPH, worstState, type PaneRole } from "../src/mod/pane/roles.ts";
import { INBOX_STATES } from "../src/shared/home-dispatch.ts";
import { BLOCKED, PLAN, QUESTION, RUNNING, READY, inboxOf, item } from "./helpers/pane-rig.ts";

const ROLES: PaneRole[] = ["plain", "strong", "waiting", "blocked", "running", "ready", "workflow", "meta"];

test("one function maps each role to a theme key: waiting warning, blocked error, running claude, ready success, workflow suggestion, meta dim", () => {
  assert.deepEqual(roleStyle("waiting"), { color: "warning" });
  assert.deepEqual(roleStyle("blocked"), { color: "error" });
  assert.deepEqual(roleStyle("running"), { color: "claude" });
  assert.deepEqual(roleStyle("ready"), { color: "success" });
  assert.deepEqual(roleStyle("workflow"), { color: "suggestion" });
  assert.deepEqual(roleStyle("meta"), { dimColor: true });
  assert.deepEqual(roleStyle("strong"), { bold: true });
  assert.deepEqual(roleStyle("plain"), {});
  // Every role is mapped and none names a colour by value.
  for (const role of ROLES) {
    const style = roleStyle(role);
    if (style.color) assert.match(style.color, /^(warning|error|claude|success|suggestion)$/);
  }
});

test("no hex colour value appears anywhere in the mod's source", () => {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(ts|tsx|json)$/.test(name)) files.push(path);
    }
  };
  walk(new URL("../src/mod", import.meta.url).pathname);
  assert.ok(files.length > 10);
  for (const file of files) {
    const body = readFileSync(file, "utf8");
    assert.doesNotMatch(body, /#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b(?![\w-])/, `${file} names a hex colour`);
    assert.doesNotMatch(body, /\b(?:rgb|hsl)a?\(/, `${file} names a colour function`);
  }
});

test("the glyphs carry the meaning without colour: each state has its own glyph and the right ones share", () => {
  assert.equal(STATE_GLYPH.waiting.glyph, "▲");
  assert.equal(STATE_GLYPH.blocked.glyph, "✗");
  assert.equal(STATE_GLYPH.running.glyph, "●");
  assert.equal(STATE_GLYPH.ready.glyph, "✓");
  assert.equal(STATE_GLYPH.queued.glyph, "◌");
  assert.equal(STATE_GLYPH.shelved.glyph, "◌");
  // Failed reads as blocked: it stopped, and the person should look.
  assert.equal(STATE_GLYPH.failed.glyph, STATE_GLYPH.blocked.glyph);
  for (const state of INBOX_STATES) assert.ok(STATE_GLYPH[state].glyph.length > 0);
  // Every glyph is a visible symbol, never a letter or a space a monochrome terminal could lose.
  for (const state of INBOX_STATES) assert.match(STATE_GLYPH[state].glyph, /^[▲✗●✓◌]$/);
});

test("a view builder keeps spans with their roles, joins them for plain text, and always ends on the footer hint", () => {
  const b = viewBuilder("tasks", "dock");
  b.hint("i needs you");
  b.text("a plain line");
  b.text("a quiet line", "meta");
  b.row([span("left", "strong"), span(" part", "meta")], [span("right", "running")]);
  const view = b.build();
  assert.deepEqual(view.text, ["a plain line", "a quiet line", "left part  right", "i needs you"]);
  const [plain, quiet, row, hint] = view.nodes!.map((n) => (n.kind === "text" ? n.line : null));
  assert.deepEqual(plain!.spans, [{ text: "a plain line", role: "plain" }]);
  assert.deepEqual(quiet!.spans, [{ text: "a quiet line", role: "meta" }]);
  assert.deepEqual(row!.spans.map((s) => s.role), ["strong", "meta"]);
  assert.deepEqual(row!.right, [{ text: "right", role: "running" }]);
  assert.deepEqual(hint!.spans, [{ text: "i needs you", role: "meta" }]);
  assert.equal(spansText(row!.spans), "left part");
});

test("worst state: blocked beats waiting beats running, and nothing is null", () => {
  assert.equal(worstState(inboxOf([])), null);
  assert.equal(worstState(inboxOf([READY])), null);
  assert.equal(worstState(inboxOf([RUNNING])), "running");
  assert.equal(worstState(inboxOf([RUNNING, QUESTION])), "waiting");
  assert.equal(worstState(inboxOf([RUNNING, QUESTION, PLAN])), "waiting");
  assert.equal(worstState(inboxOf([RUNNING, QUESTION, BLOCKED])), "blocked");
  assert.equal(worstState(inboxOf([BLOCKED])), "blocked");
});

test("the band: worst-state glyph, then the shared status line, then 1 Open while something waits, and a dim row with the same toggle when nothing does", () => {
  const idle = bandFor(inboxOf([]))!;
  assert.equal(idle.text, "Mission Control  0 running · 0 waiting · 0/4 slots");
  assert.deepEqual(idle.button, { label: "1 Open", hotkey: "1" }, "the idle row carries the pane toggle too");
  assert.equal(bandFor(inboxOf([RUNNING, READY]))!.glyph, "", "running work alone is the idle row");
  assert.equal(bandFor(inboxOf([RUNNING, READY]))!.text, "Mission Control  1 running · 0 waiting · 1 ready · 1/4 slots");

  const waiting = bandFor(inboxOf([QUESTION, PLAN, RUNNING]))!;
  assert.equal(waiting.glyph, "▲");
  assert.equal(waiting.role, "waiting");
  assert.equal(waiting.text, "▲ Mission Control  1 running · 2 waiting · 1/4 slots");
  assert.deepEqual(waiting.spans.map((s) => [s.text, s.role]), [
    ["Mission Control", "strong"], ["  ", "plain"], ["1 running", "running"], [" · ", "meta"],
    ["2 waiting", "waiting"], [" · ", "meta"], ["1/4 slots", "meta"],
  ]);
  assert.deepEqual(waiting.button, { label: "1 Open", hotkey: "1" });

  const blocked = bandFor(inboxOf([QUESTION, BLOCKED]))!;
  assert.equal(blocked.glyph, "✗");
  assert.equal(blocked.role, "blocked");
  assert.equal(blocked.text, "✗ Mission Control  0 running · 1 waiting · 1 blocked · 0/4 slots");
  // The band is text and a button: it has no tone and no background to colour.
  assert.deepEqual(Object.keys(blocked).sort(), ["button", "glyph", "role", "spans", "text"]);
});

test("a worker is named by its title in bold with the call sign quoted, and never by its task id", () => {
  const named = item({ taskId: "mc-secret-id", title: "logging cleanup", callSign: "Granite", state: "waiting" });
  assert.deepEqual(nameSpans(named, 80).map((s) => [s.text, s.role]), [["logging cleanup", "strong"], [' "Granite"', "meta"]]);
  assert.equal(nameText(named, 80), 'logging cleanup "Granite"');
  const unnamed = item({ taskId: "mc-secret-id", title: "flaky test", state: "running" });
  assert.deepEqual(nameSpans(unnamed, 80).map((s) => [s.text, s.role]), [["flaky test", "strong"]]);
  assert.doesNotMatch(nameText(named, 80) + nameText(unnamed, 80), /mc-secret-id/);
  // A long title is clipped to the room, and the call sign still shows.
  const long = item({ taskId: "mc-x", title: "x".repeat(200), callSign: "Granite", state: "waiting" });
  assert.ok(nameText(long, 40).length <= 40 + ' "Granite"'.length);
  assert.match(nameText(long, 40), /"Granite"$/);
});
