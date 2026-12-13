// What the Settings sub-menu draws from the daemon's readiness rows: six lines in `mctl setup` order,
// the worst check deciding each, and no colour or wording the daemon did not already imply.
import assert from "node:assert/strict";
import test from "node:test";
import { headlessSetupDisplay, type HeadlessReadiness, type HeadlessReadinessRow } from "../src/shared/headless-setup.ts";

const ok = (id: string, detail = "fine"): HeadlessReadinessRow => ({ id, label: id, state: "ok", detail, fix: { kind: "none" } });
const PATH_LINE = 'export PATH="$HOME/.local/bin:$PATH"';

/** Every doctor check, in doctor's order, all passing. */
function green(): HeadlessReadinessRow[] {
  return [
    ok("mctl", "ready"), ok("claude", "claude 2.1.329"),
    ...["version", "user-switch", "managed-policy", "sideload-policy", "stale-env", "traffic", "can-load"].map((n) => ok("mods-" + n)),
    ok("mod-enabled"), ok("mod-current"), ok("mod-calls"), ok("foreman-launch-agent", "installed"),
  ];
}
const display = (rows: HeadlessReadinessRow[]) => headlessSetupDisplay({ rows } satisfies HeadlessReadiness);
const withRow = (replacement: HeadlessReadinessRow) => green().map((row) => (row.id === replacement.id ? replacement : row));

test("fourteen checks fold into six rows in mctl setup order, and all-green is Ready", () => {
  const view = display(green());
  assert.deepEqual(view.rows.map((r) => r.id), ["mctl", "claude", "mods", "mod", "current", "foreman"]);
  assert.deepEqual(view.rows.map((r) => r.label), ["mctl command", "Claude Code", "Mods can load", "Mission Control mod", "Mod is current", "Foreman background service"]);
  assert.ok(view.rows.every((r) => r.tone === "ready" && r.action === null && r.hint === null));
  // Foreman's check is that the LaunchAgent is installed, so its word is Installed, never Running.
  assert.equal(view.rows.find((r) => r.id === "foreman")!.pill, "Installed");
  assert.deepEqual([view.toFix, view.ready], [0, true]);
});

test("a fresh machine: mctl, the mod and Foreman are amber (Foreman without a button), and a row that cannot be checked yet waits", () => {
  const rows = green().map((row): HeadlessReadinessRow => {
    if (row.id === "mctl") return { ...row, state: "missing", detail: "not installed", fix: { kind: "shim" } };
    if (row.id === "mod-enabled") return { ...row, state: "missing", detail: "mission-control@mission-control is not installed", fix: { kind: "step", step: "mod" } };
    if (row.id === "mod-current") return { ...row, state: "missing", detail: "cannot be checked: the mod is not installed", fix: { kind: "manual", text: "Fix the mod-enabled check first." }, waiting: true };
    if (row.id === "foreman-launch-agent") return { ...row, state: "missing", detail: "the Foreman LaunchAgent is not installed", fix: { kind: "manual", text: "Optional." } };
    return row;
  });
  const view = display(rows);
  const by = Object.fromEntries(view.rows.map((r) => [r.id, r]));
  assert.deepEqual([by.mctl!.tone, by.mctl!.pill, by.mctl!.action], ["missing", "Not installed", { kind: "shim", label: "Install mctl command" }]);
  assert.deepEqual([by.mod!.tone, by.mod!.pill, by.mod!.action], ["missing", "Not installed", { kind: "step", step: "mod", label: "Install mod" }]);
  // Waiting is muted, has no button and no hint, and is not counted as something to fix.
  assert.deepEqual([by.current!.tone, by.current!.pill, by.current!.action, by.current!.hint], ["waiting", "Waiting", null, null]);
  // Foreman not installed is amber like any row not set up, but read-only here: no button.
  assert.deepEqual([by.foreman!.tone, by.foreman!.pill, by.foreman!.action], ["missing", "Not installed", null]);
  assert.deepEqual([view.toFix, view.ready], [3, false]);
});

test("a shim that is not on PATH stays amber and carries the exact line to paste, apart from the sentence", () => {
  const text = "Add this line to ~/.zprofile (or your shell's profile), then open a new terminal: " + PATH_LINE;
  const view = display(withRow({ id: "mctl", label: "mctl", state: "missing", detail: "installed, not on PATH", fix: { kind: "manual", text, command: PATH_LINE } }));
  const row = view.rows[0]!;
  assert.deepEqual([row.tone, row.pill, row.action], ["missing", "Not on PATH", null]);
  assert.deepEqual(row.hint, { text: "Add this line to ~/.zprofile (or your shell's profile), then open a new terminal:", command: PATH_LINE });
  assert.equal(view.toFix, 1);
});

test("the worst of several checks decides a grouped row, and a manual fix shows as a hint", () => {
  const view = display(green().map((row): HeadlessReadinessRow => row.id === "mods-managed-policy"
    ? { ...row, state: "missing", detail: "managed policy blocks mods", fix: { kind: "manual", text: "Ask your administrator." } }
    : row.id === "mods-traffic" ? { ...row, state: "unknown", detail: "no version" } : row));
  const mods = view.rows.find((r) => r.id === "mods")!;
  assert.deepEqual([mods.tone, mods.pill, mods.detail, mods.hint, mods.action], ["missing", "Blocked", "Managed policy blocks mods", { text: "Ask your administrator." }, null]);
});

test("an out-of-date mod offers Update mod, a foreign mctl is muted, and an empty read draws no rows", () => {
  const view = display(green().map((row): HeadlessReadinessRow => row.id === "mod-current"
    ? { ...row, state: "missing", detail: "the installed mod is 1.0.0 but the staged build is 2.0.0", fix: { kind: "step", step: "mod" } }
    : row.id === "mctl" ? { ...row, state: "unknown", detail: "a mctl that Mission Control did not write", fix: { kind: "manual", text: "Move it aside." } } : row));
  const by = Object.fromEntries(view.rows.map((r) => [r.id, r]));
  assert.deepEqual([by.current!.pill, by.current!.action], ["Out of date", { kind: "step", step: "mod", label: "Update mod" }]);
  assert.deepEqual([by.mctl!.tone, by.mctl!.pill, by.mctl!.action], ["unknown", "Check", null]);
  assert.deepEqual(display([]), { rows: [], toFix: 0, ready: false });
});

test("with the mod loaded by --plugin-dir, a missing build shows on the mod row and does not read as Ready", () => {
  const dev = green().filter((row) => !["mod-enabled", "mod-current", "mod-calls"].includes(row.id));
  const mod = (state: HeadlessReadinessRow["state"]): HeadlessReadinessRow[] => [...dev, { id: "mod-dev", label: "mod-dev", state, detail: "no built mod", fix: { kind: "none" } }];
  const missing = display(mod("missing"));
  assert.equal(missing.rows.find((r) => r.id === "mod")!.tone, "missing");
  assert.equal(missing.ready, false);
  assert.equal(display(mod("ok")).rows.find((r) => r.id === "mod")!.tone, "ready");
});

test("the keys check is a doctor row but draws no Settings line, even when it warns", () => {
  const warn: HeadlessReadinessRow = { id: "keys", label: "keys", state: "unknown", detail: "3 of 23 keyboard shortcuts are not bound", fix: { kind: "manual", text: "Run `mctl setup`." } };
  const view = display([...green(), warn]);
  assert.deepEqual(view.rows.map((r) => r.id), ["mctl", "claude", "mods", "mod", "current", "foreman"]);
  assert.deepEqual([view.toFix, view.ready], [0, true]);
});
