import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mergeShortcuts } from "../src/cli/keybindings.ts";
import { HEADLESS_MODE_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { headlessRowValues, setHeadlessRow, type HeadlessKeybindingsView } from "../src/shared/headless-shortcut-settings.ts";
import { bindingValidationError, resolveKeybindings } from "../src/shared/keyboard-settings.ts";
import { HeadlessShortcutsView } from "../src/web/components/HeadlessShortcutsGroup.tsx";
import { KeyboardPanel } from "../src/web/components/KeyboardPanel.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";

const panel = (on: boolean) =>
  renderToStaticMarkup(createElement(FeatureFlagsContext.Provider,
    { value: { enableAll: false, overrides: { [HEADLESS_MODE_FLAG_ID]: on } } }, createElement(KeyboardPanel)));

const nothing = () => {};
const draw = (view: HeadlessKeybindingsView | null, props: Partial<Parameters<typeof HeadlessShortcutsView>[0]> = {}) =>
  renderToStaticMarkup(createElement(HeadlessShortcutsView, {
    view, recording: null, asking: null, error: null, onRecord: nothing, onReset: nothing, onConfirm: nothing, onCancel: nothing, ...props,
  }));
const rows = headlessRowValues(mergeShortcuts(null, true).next);
const ok = (onePress: boolean): HeadlessKeybindingsView => ({ path: "/fixture/keybindings.json", onePress, status: "ok", rows });
const button = (html: string, name: string) => html.match(new RegExp(`<button[^>]*aria-label="${name}[^"]*"[^>]*>`))![0];

test("Settings > Keyboard draws the group only with Headless mode on, apart from the dashboard's shortcuts", () => {
  assert.ok(!panel(false).includes("Headless mode shortcuts"));
  const html = panel(true);
  assert.ok(html.includes('aria-label="Headless mode shortcuts"'));
  for (const id of ["sessions", "inbox", "launcher", "workflows", "retro", "jump"]) {
    assert.ok(html.includes(`data-anchor="keyboard/headless-${id}"`), id);
  }
});

test("six rows, each with its key, reset and note", () => {
  const html = draw(ok(true));
  assert.equal(html.match(/aria-label="Reset headless /g)?.length, 6);
  assert.match(html, /Reset headless Jump to shortcut to ctrl\+x/);
  assert.match(html, /Change headless shortcut for Sessions \(currently ctrl\+s\)/);
  assert.match(html, /Replaces Claude Code&#x27;s &quot;stash prompt&quot;/);
  assert.ok(!html.includes("not enabled") && !html.includes("alertdialog"), "no default asks");
});

test("with the combos off the group says so, and only Jump to can be changed", () => {
  const html = draw(ok(false));
  assert.match(html, /One-press shortcuts are not enabled/);
  assert.match(button(html, "Change headless shortcut for Sessions"), /disabled/);
  assert.doesNotMatch(button(html, "Change headless shortcut for Jump to"), /disabled/);
});

test("a confirmation, a refusal and a broken file are each shown", () => {
  const asked = draw(ok(true), { asking: { row: "sessions", chord: "ctrl+r", message: `Replaces Claude Code's "history search"` } });
  assert.match(asked, /role="alertdialog"[\s\S]*history search[\s\S]*Save anyway[\s\S]*Cancel/);
  assert.match(draw(ok(true), { error: "Not saved: Claude Code keeps ctrl+c for interrupting." }), /role="alert">Not saved: Claude Code keeps ctrl\+c/);
  assert.match(draw(null, { unread: true }), /role="alert">Could not read the headless shortcuts from Mission Control/);
  const broken = draw({ path: "/fixture/keybindings.json", onePress: true, status: "invalid", error: "not valid JSON" });
  assert.match(broken, /Could not read \/fixture\/keybindings\.json: not valid JSON/);
  assert.match(button(broken, "Change headless shortcut for Jump to"), /disabled/);
});

test("terminal and dashboard shortcuts are checked each within its own keys", () => {
  const dashboard = resolveKeybindings({});
  // A key the terminal file holds is free to the dashboard, and a key the dashboard holds is free to the terminal.
  assert.equal(bindingValidationError(dashboard, "fleet", "ctrl+s"), null);
  assert.equal(resolveKeybindings({ fleet: "ctrl+n" }).fleet, "ctrl+n");
  assert.equal(setHeadlessRow(mergeShortcuts(null, true).next, "sessions", "ctrl+n").ok, true);
});
