// The `mctl setup` sub-menu's rows, rendered for each state without a daemon.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import { headlessSetupDisplay, type HeadlessReadinessRow } from "../src/shared/headless-setup.ts";
import { HeadlessSetupView } from "../src/web/components/HeadlessSetupMenu.tsx";
import { FeatureFlagsView } from "../src/web/components/FeatureFlagsView.tsx";

const ok = (id: string): HeadlessReadinessRow => ({ id, label: id, state: "ok", detail: "fine", fix: { kind: "none" } });
const green = (): HeadlessReadinessRow[] => ["mctl", "claude", "mods-version", "mod-enabled", "mod-current", "mod-calls", "foreman-launch-agent"].map(ok);
const view = (rows: HeadlessReadinessRow[], props: Partial<Parameters<typeof HeadlessSetupView>[0]> = {}) =>
  renderToStaticMarkup(createElement(HeadlessSetupView, { display: headlessSetupDisplay({ rows }), ...props }));
const fresh = (): HeadlessReadinessRow[] => green().map((row): HeadlessReadinessRow =>
  row.id === "mctl" ? { ...row, state: "missing", detail: "not installed", fix: { kind: "shim" } }
  : row.id === "mod-enabled" ? { ...row, state: "missing", detail: "not installed", fix: { kind: "step", step: "mod" } }
  : row.id === "mod-current" ? { ...row, state: "missing", detail: "cannot be checked: the mod is not installed", fix: { kind: "none" }, waiting: true }
  : row.id === "foreman-launch-agent" ? { ...row, state: "missing", detail: "not installed", fix: { kind: "none" } } : row);

test("a fresh machine: the summary says how many to fix, fixable rows have a button, waiting rows do not", () => {
  const html = view(fresh());
  assert.match(html, /3 to fix/);
  assert.match(html, /setup-status-missing[^>]*>Not installed</);
  assert.match(html, /setup-status-unknown[^>]*>Waiting</);
  assert.match(html, /<button[^>]*>Install mctl command<\/button>/);
  assert.match(html, /<button[^>]*>Install mod<\/button>/);
  assert.match(html, /<button[^>]*>Run full setup<\/button>/);
  assert.match(html, /<button[^>]*>Check again<\/button>/);
  assert.doesNotMatch(html, /Update mod|Start service/);
  // Foreman is read-only: a link to Setup, no control of its own.
  assert.match(html, /href="#\/settings\/setup"/);
  const order = [...html.matchAll(/data-row="([a-z]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["mctl", "claude", "mods", "mod", "current", "foreman"]);
});

test("everything green says Ready, hides Run full setup, and points to a new Claude Code session", () => {
  const html = view(green());
  assert.match(html, /setup-status-satisfied[^>]*>Ready</);
  assert.doesNotMatch(html, /Run full setup|to fix|href="#\/settings\/setup"/);
  assert.match(html, /new<\/strong> Claude Code session/);
  assert.match(html, /\/reload-plugins/);
  assert.match(html, /<button[^>]*>Check again<\/button>/);
});

test("not on PATH keeps the row amber, shows the exact line and a Copy button, and no install button", () => {
  const line = 'export PATH="$HOME/.local/bin:$PATH"';
  const html = view(green().map((row): HeadlessReadinessRow => row.id === "mctl"
    ? { ...row, state: "missing", detail: "installed, not on PATH", fix: { kind: "manual", text: "Add this line to ~/.zprofile, then open a new terminal: " + line, command: line } } : row));
  assert.match(html, /setup-status-missing[^>]*>Not on PATH</);
  assert.match(html, /<code>export PATH=&quot;\$HOME\/\.local\/bin:\$PATH&quot;<\/code>/);
  assert.match(html, />Copy<\/button>/);
  assert.doesNotMatch(html, /Install mctl command/);
});

test("busy disables every control and labels the one running; a failed action is an alert in its row", () => {
  const html = view(fresh(), { busy: "mod", errors: { mod: "claude plugin install failed", all: "setup failed" } });
  assert.match(html, /Working\.\.\./);
  for (const label of ["Install mctl command", "Run full setup", "Check again"]) {
    assert.match(html, new RegExp(`<button[^>]*disabled=""[^>]*>${label}</button>`));
  }
  assert.equal([...html.matchAll(/role="alert"/g)].length, 2);
  assert.match(html, /claude plugin install failed/);
});

test("a failed re-read keeps the rows from the last good read and says so", () => {
  const html = view(green(), { readFailed: true });
  assert.match(html, /role="alert"[^>]*>Mission Control could not read/);
  assert.equal([...html.matchAll(/data-row="/g)].length, 6);
});

test("loading, a failed first read and a collapsed menu are all drawn without rows", () => {
  assert.match(renderToStaticMarkup(createElement(HeadlessSetupView, { display: null })), /Checking this machine/);
  const failed = renderToStaticMarkup(createElement(HeadlessSetupView, { display: null, readFailed: true }));
  assert.match(failed, /role="alert"[^>]*>Mission Control could not read/);
  const collapsed = view(green(), { expanded: false });
  assert.match(collapsed, /aria-expanded="false"/);
  assert.match(collapsed, /id="[^"]+" hidden=""/);
});

test("the Feature flags row for Headless mode gains the sub-menu only while the flag is on", () => {
  const render = (on: boolean) => renderToStaticMarkup(createElement(FeatureFlagsView, {
    definitions: FEATURE_FLAGS, config: { enableAll: false, overrides: on ? { "headless-mode": true } : {} }, onSet() {},
  }));
  assert.match(render(true), /aria-label="mctl setup"/);
  assert.doesNotMatch(render(false), /aria-label="mctl setup"/);
});

test("the sub-menu waits while a change to its own flag or the master switch is unsettled", () => {
  // The toggle shows its new state before the daemon accepts it, and the daemon refuses the setup
  // checks while the flag is off, so a menu mounted in that gap fails its first read.
  const render = (pending: Parameters<typeof FeatureFlagsView>[0]["pending"]) => renderToStaticMarkup(createElement(FeatureFlagsView, {
    definitions: FEATURE_FLAGS, config: { enableAll: false, overrides: { "headless-mode": true } }, pending, onSet() {},
  }));
  assert.match(render(null), /aria-label="mctl setup"/);
  assert.doesNotMatch(render({ kind: "flag", id: "headless-mode", enabled: true }), /aria-label="mctl setup"/);
  assert.doesNotMatch(render({ kind: "master", enabled: true }), /aria-label="mctl setup"/);
  // Another flag changing leaves the menu where it is.
  assert.match(render({ kind: "flag", id: "modv2-launcher", enabled: true }), /aria-label="mctl setup"/);
});
