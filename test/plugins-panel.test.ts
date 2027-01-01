// What Settings > Plugins and the approval window say in each state. The clicks, the routes and
// the live list are in e2e/specs/plugins-settings.spec.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UI_PLUGIN_DESKTOP_REQUIRED, UI_PLUGIN_FILES_CHANGED, UI_PLUGIN_SERVICE_APPROVAL, UI_PLUGIN_UNCHECKED, type UiPluginVersionView, type UiPluginView } from "../src/shared/ui-plugins.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { PluginActivityTable } from "../src/web/components/PluginActivity.tsx";
import { PluginApprovalWindow, PluginRow, PluginsPanel } from "../src/web/components/PluginsPanel.tsx";
import { NO_UI_PLUGINS, uiPluginsAfter } from "../src/web/lib/ui-plugins.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const version = (over: Partial<UiPluginVersionView> = {}, number = "1.0.0"): UiPluginVersionView => ({
  fingerprint: "a".repeat(64),
  manifest: { name: "acme-board", displayName: "Acme Board", version: number, description: null, api: 1, access: "isolated", screens: [], background: null },
  adds: ["a board", "a page called Stats", "background work"],
  notes: ['Included, not used by this version: the skill "triage"'],
  fileCount: 4, bytes: 100, addedAt: 1, approvedAt: null, ...over,
});
const plugin = (over: Partial<UiPluginView> = {}): UiPluginView => ({
  id: "0123456789abcdef", name: "Acme Board", source: { kind: "folder", path: "/Users/me/acme-board" },
  enabled: true, problem: null, waiting: version(), current: null, previous: null, ...over,
});
const text = (html: string) => html.replace(/<span class="sr-only[\s\S]*?<\/span>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&gt;/g, ">").replace(/\s+/g, " ");

const approval = (over: Partial<Parameters<typeof PluginApprovalWindow>[0]> = {}) => renderToStaticMarkup(withOverlayHost(createElement(PluginApprovalWindow, {
  plugin: plugin(), version: version(), stale: false, canApprove: true, channel: "app", readError: null, busy: false, error: null,
  onApprove() {}, onReread() {}, onRetry() {}, onClose() {}, ...over,
})));
const approveButton = (html: string) => /<button[^>]*>Approve<\/button>/.exec(html)?.[0] ?? null;

test("the approval window says exactly what the plan says", () => {
  const html = approval();
  const words = text(html);
  assert.match(words, /Approve Acme Board 1\.0\.0\?/);
  assert.ok(words.includes("This plugin acts with your authority in Mission Control. It can message and start agents, answer questions and read every conversation, including in the background without asking you. Agents can run commands on this Mac. Approve it only if you trust who wrote it."));
  assert.match(words, /From: \/Users\/me\/acme-board/);
  assert.match(words, /Adds: a board, a page called Stats, background work/);
  assert.match(words, /Access: isolated/);
  assert.match(words, /Included, not used by this version: the skill/);
  assert.match(html, />Not now<\/button>/);
  assert.doesNotMatch(approveButton(html)!, /disabled/);
});

test("Approve is absent where a click cannot be proved, and off while it would name the wrong files", () => {
  const browser = approval({ canApprove: false });
  assert.equal(approveButton(browser), null);
  assert.ok(text(browser).includes(UI_PLUGIN_DESKTOP_REQUIRED));
  const service = approval({ channel: "none" });
  assert.equal(approveButton(service), null);
  assert.ok(text(service).includes(UI_PLUGIN_SERVICE_APPROVAL));
  const stale = approval({ stale: true });
  assert.match(approveButton(stale)!, /disabled/);
  assert.match(text(stale), /changed since you opened this window\. Read the new version/);
  assert.match(approveButton(approval({ channel: null }))!, /disabled/, "until the daemon has answered");
  const unread = approval({ channel: null, readError: "Mission Control could not check your plugins. No answer." });
  assert.equal(approveButton(unread), null);
  assert.match(text(unread), /could not check your plugins\. No answer\..*Try again/);
  assert.match(text(approval({ plugin: plugin({ current: version({ approvedAt: 2 }, "0.9.0") }) })), /It replaces Acme Board 0\.9\.0/);
});

test("a row offers what its state allows", () => {
  const row = (value: UiPluginView) => renderToStaticMarkup(createElement(PluginRow, { plugin: value, busy: false, error: null, onReview() {}, onEnabled() {}, onRemove() {} }));
  const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((match) => match[1]);
  const waiting = row(plugin());
  assert.match(text(waiting), /Waiting for approval/);
  assert.deepEqual(buttons(waiting), ["Review", "Remove"]);
  const approved = version({ approvedAt: 2 });
  assert.deepEqual(buttons(row(plugin({ waiting: null, current: approved }))), ["Turn off", "Remove"]);
  assert.deepEqual(buttons(row(plugin({ waiting: null, current: approved, enabled: false }))), ["Turn on", "Remove"]);
  const update = row(plugin({ current: approved, waiting: version({ fingerprint: "b".repeat(64) }, "1.1.0") }));
  assert.match(text(update), /Acme Board 1\.1\.0 is waiting for your approval/);
  assert.deepEqual(buttons(update), ["Review", "Turn off", "Remove"]);
  const damaged = text(row(plugin({ waiting: null, current: approved, problem: UI_PLUGIN_FILES_CHANGED })));
  assert.match(damaged, /Not running/);
  assert.match(damaged, /These files are not the ones you approved\. Add the plugin again to repair it\./);
  const unchecked = text(row(plugin({ waiting: null, current: approved, problem: UI_PLUGIN_UNCHECKED })));
  assert.match(unchecked, /Not running.*has not checked these files yet\./);
  assert.doesNotMatch(unchecked, /repair/);
});

test("recent activity says what, on what and what came of it", () => {
  const at = Date.parse("2026-09-01T10:00:00Z");
  const words = text(renderToStaticMarkup(createElement(PluginActivityTable, { activity: [
    { id: "1", operation: "send-message", target: "Parser", state: "done", reason: null, at },
    { id: "2", operation: "start-task", target: null, state: "refused", reason: "The task is running.", at },
    { id: "3", operation: "report-issue", target: "A bug", state: "unknown", reason: null, at },
  ] })));
  assert.match(words, /Time Action On Result/);
  assert.match(words, /Send a message Parser Done/);
  assert.match(words, /Start a task - Not done: The task is running\./);
  assert.match(words, /Report an issue A bug Unknown/);
  assert.match(renderToStaticMarkup(createElement(PluginActivityTable, { activity: [] })), /has not changed anything yet/);
});

test("the panel says where a plugin's pages open, and how to add the first plugin", () => {
  const html = renderToStaticMarkup(withOverlayHost(createElement(PluginsPanel, { plugins: [] })));
  assert.match(text(html), /pages open from the title bar and the command palette/);
  assert.match(text(html), /No plugins yet/);
  for (const anchor of ["plugins/add", "plugins/list"]) assert.ok(html.includes(`data-anchor="${anchor}"`));
});

test("a window's list follows the snapshot and each frame, and an empty frame clears it", () => {
  const snapshot = (uiPlugins?: UiPluginView[]) => ({ type: "snapshot", ...(uiPlugins ? { uiPlugins } : {}) }) as unknown as ServerEvent;
  const one = [plugin()];
  let held = uiPluginsAfter(NO_UI_PLUGINS, snapshot(one));
  assert.equal(held, one);
  held = uiPluginsAfter(held, { type: "shaping_config", config: null });
  assert.equal(held, one, "another event leaves it alone");
  assert.equal(uiPluginsAfter(held, { type: "ui_plugins", plugins: [] }), NO_UI_PLUGINS);
  assert.equal(uiPluginsAfter(held, snapshot()), NO_UI_PLUGINS, "absent while the flag is off");
});
