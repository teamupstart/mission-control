// What Settings > Plugins and the approval window say in each state. The clicks, the routes and
// the live list are in e2e/specs/plugins-settings.spec.ts.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { NO_UI_PLUGIN_SCREENS, UI_PLUGIN_DESKTOP_REQUIRED, UI_PLUGIN_FILES_CHANGED, UI_PLUGIN_STANDALONE_APPROVAL, UI_PLUGIN_UNCHECKED, type UiPluginVersionView, type UiPluginView } from "../src/shared/ui-plugins.ts";
import type { ServerEvent } from "../src/shared/types.ts";
import { PluginActivityTable } from "../src/web/components/PluginActivity.tsx";
import { PluginApprovalWindow, PluginRow, PluginsPanel } from "../src/web/components/PluginsPanel.tsx";
import { pluginApprovalBlocked } from "../src/web/ui-plugins/approval.ts";
import { NO_UI_PLUGINS, uiPluginsAfter } from "../src/web/lib/ui-plugins.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const version = (over: Partial<UiPluginVersionView> = {}, number = "1.0.0"): UiPluginVersionView => ({
  fingerprint: "a".repeat(64),
  manifest: { name: "acme-board", displayName: "Acme Board", version: number, description: null, api: 1, access: "isolated", screens: [], background: null },
  adds: ["a board", "a page called Stats", "background work"],
  notes: ['Included, not used by this version: the skill "triage"'],
  fileCount: 4, bytes: 100, addedAt: 1, approvedAt: null, commit: null, ...over,
});
const plugin = (over: Partial<UiPluginView> = {}): UiPluginView => ({
  id: "0123456789abcdef", name: "Acme Board", source: { kind: "folder", path: "/Users/me/acme-board" },
  enabled: true, problem: null, waiting: version(), current: null, previous: null, changes: null, lastCheckedAt: null, checkError: null, ...over,
});
const text = (html: string) => html.replace(/<span class="sr-only[\s\S]*?<\/span>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&gt;/g, ">").replace(/\s+/g, " ");

const approval = (over: Partial<Parameters<typeof PluginApprovalWindow>[0]> = {}) => renderToStaticMarkup(withOverlayHost(createElement(PluginApprovalWindow, {
  plugin: plugin(), version: version(), stale: false, unavailable: null, ready: true, readError: null, busy: false, error: null,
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
  const browser = approval({ unavailable: UI_PLUGIN_DESKTOP_REQUIRED });
  assert.equal(approveButton(browser), null);
  assert.ok(text(browser).includes(UI_PLUGIN_DESKTOP_REQUIRED));
  const stale = approval({ stale: true });
  assert.match(approveButton(stale)!, /disabled/);
  assert.match(text(stale), /changed since you opened this window\. Read the new version/);
  assert.match(approveButton(approval({ ready: false }))!, /disabled/, "until the daemon has answered");
  const unread = approval({ ready: false, readError: "Mission Control could not check your plugins. No answer." });
  assert.equal(approveButton(unread), null);
  assert.match(text(unread), /could not check your plugins\. No answer\..*Try again/);
  assert.match(text(approval({ plugin: plugin({ current: version({ approvedAt: 2 }, "0.9.0") }) })), /It replaces Acme Board 0\.9\.0/);
});

const row = (value: UiPluginView, checking = false) => renderToStaticMarkup(createElement(PluginRow, {
  plugin: value, busy: false, checking, error: null, onReview() {}, onEnabled() {}, onCheck() {}, onSwap() {}, onRemove() {},
}));
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]+)<\/button>/g)].map((match) => match[1]);

test("a window outside the desktop app says why it cannot approve", () => {
  assert.equal(pluginApprovalBlocked("none"), UI_PLUGIN_STANDALONE_APPROVAL);
  for (const channel of ["app", "service", null] as const) assert.equal(pluginApprovalBlocked(channel), UI_PLUGIN_DESKTOP_REQUIRED);
});

test("a plugin from Git shows its repository, folder and commit, and what an update changes", () => {
  const source = { kind: "git", address: "https://github.com/acme/boards", github: 7, ref: "main", subfolder: "plugins/board" } as const;
  const current = version({ approvedAt: 2, commit: "1111111" + "0".repeat(33) });
  const changes = { files: [{ path: "a.html", change: "added" }, { path: "b.html", change: "removed" }], total: 5 } as const;
  const update = plugin({
    source, current, waiting: version({ fingerprint: "b".repeat(64), commit: "2222222" + "0".repeat(33) }, "1.1.0"),
    changes: { files: [...changes.files], total: changes.total }, lastCheckedAt: Date.now() - 2 * 60 * 60 * 1000,
  });
  const html = row(update);
  assert.match(text(html), /From github\.com\/acme\/boards, folder plugins\/board, commit 1111111/);
  assert.match(text(html), /Updates Once a day from main \. Checked 2h ago\./);
  assert.match(text(html), /Update available\. Acme Board 1\.1\.0 is waiting for your approval\. Acme Board 1\.0\.0 keeps running until then\./);
  assert.match(text(html), /5 files differ from the version you approved Show or hide the files that are added, changed or removed Added a\.html Removed b\.html and 3 more/);
  assert.deepEqual(buttons(html), ["Review", "Turn off", "Check now", "Remove"]);
  assert.match(text(approval({ plugin: update, version: update.waiting! })), /From: github\.com\/acme\/boards, folder plugins\/board, commit 2222222.*5 files differ/);
  assert.match(row(update, true), /disabled=""[^>]*>Checking…/);

  const failed = text(row(plugin({ source: { ...source, ref: null }, waiting: null, current, lastCheckedAt: Date.now(), checkError: "There is no repository there." })));
  assert.match(failed, /Once a day from the default branch\. Last tried just now\./);
  assert.match(failed, /could not check for a newer version\. There is no repository there\./);
  const pinned = row(plugin({ source: { ...source, ref: "3".repeat(40) }, waiting: null, current }));
  assert.match(text(pinned), /Updates None\. The link names one exact commit\./);
  assert.ok(!buttons(pinned).includes("Check now"));
});

test("the version kept beside the running one is offered as back or forward", () => {
  const current = version({ approvedAt: 5 });
  const older = plugin({ waiting: null, current, previous: version({ approvedAt: 2, fingerprint: "b".repeat(64) }, "0.9.0") });
  assert.deepEqual(buttons(row(older)), ["Turn off", "Go back", "Remove"]);
  const newer = plugin({ waiting: null, current, previous: version({ approvedAt: 9, fingerprint: "b".repeat(64) }, "1.1.0") });
  assert.deepEqual(buttons(row(newer)), ["Turn off", "Go forward", "Remove"]);
});

test("a row offers what its state allows", () => {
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
  assert.equal(uiPluginsAfter(held, { type: "ui_plugins", plugins: [], screens: NO_UI_PLUGIN_SCREENS }), NO_UI_PLUGINS);
  assert.equal(uiPluginsAfter(held, snapshot()), NO_UI_PLUGINS, "absent while the flag is off");
});
