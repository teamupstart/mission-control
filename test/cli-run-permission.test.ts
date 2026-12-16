import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { claudeSettingsPath, hasRunRule, withRunRule, withoutRunRule } from "../src/cli/claude-permissions.ts";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { checkRunPermission, run as runPermissionStep } from "../src/cli/setup-steps/permission.ts";
import { MCTL_RUN_PERMISSION_RULE, RUN_GUARD_MARKER } from "../src/shared/headless-run-gate.ts";
import { tempDir } from "./temp-root.mjs";

function rig() {
  const home = tempDir("run-permission-");
  const deps = resolveDeps({ env: { HOME: home }, home });
  const installPath = join(home, "installed-mod");
  const installBundle = (text: string) => {
    mkdirSync(join(installPath, "hooks"), { recursive: true });
    writeFileSync(join(installPath, "hooks", "register.js"), text);
  };
  installBundle(`const line = "${RUN_GUARD_MARKER} in their own typed message";`);
  const mod = { version: "1", scope: "user", enabled: true, errors: [] as string[], installPath };
  const listing = (m: typeof mod | null) => ({ mods: {} as any, mod: m });
  deps.runCache = { installed: listing(mod) };
  const staged = (version: string) => {
    mkdirSync(join(deps.stateDir, "mod", "mission-controller", ".claude-plugin"), { recursive: true });
    writeFileSync(join(deps.stateDir, "mod", "mission-controller", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mission-controller", version }));
  };
  staged("1");
  const path = join(home, ".claude", "settings.json");
  const read = () => JSON.parse(readFileSync(path, "utf8")) as Record<string, any>;
  const write = (file: unknown) => {
    mkdirSync(join(home, ".claude"), { recursive: true });
    writeFileSync(path, JSON.stringify(file));
  };
  return { deps, path, listing, mod, staged, installBundle, read, write, run: (off = false) => runPermissionStep({ live: false, off, deps }) };
}

test("the settings file is Claude Code's: CLAUDE_CONFIG_DIR when set, else ~/.claude", () => {
  assert.equal(claudeSettingsPath({}, "/home/me"), "/home/me/.claude/settings.json");
  assert.equal(claudeSettingsPath({ CLAUDE_CONFIG_DIR: "/cfg" }, "/home/me"), "/cfg/settings.json");
});

test("the rule is added once and removed alone, keeping everything else", () => {
  const added = withRunRule({ model: "opus", permissions: { allow: ["Bash(git status)"], deny: ["Bash(rm:*)"] } }).next!;
  assert.deepEqual(added, { model: "opus", permissions: { allow: ["Bash(git status)", MCTL_RUN_PERMISSION_RULE], deny: ["Bash(rm:*)"] } });
  assert.equal(withRunRule(added).next, null, "idempotent");
  assert.deepEqual(withoutRunRule(added), { model: "opus", permissions: { allow: ["Bash(git status)"], deny: ["Bash(rm:*)"] } });
  assert.equal(withoutRunRule({ permissions: { allow: ["Bash(git status)"] } }), null, "nothing to remove");
  assert.equal(hasRunRule({ permissions: { allow: ["Bash(mctl run)"] } }), false, "only this exact rule counts");
  assert.deepEqual(withRunRule(null).next, { permissions: { allow: [MCTL_RUN_PERMISSION_RULE] } });
  assert.equal(withRunRule({ permissions: [] }).invalid, true, "a shape setup cannot edit is left alone");
});

test("setup adds the rule to a missing file, is idempotent, and --off removes only that rule", async () => {
  const r = rig();
  assert.equal(existsSync(r.path), false);
  const first = await r.run();
  assert.equal(first.status, "ok");
  assert.match(first.message, /allowed Bash\(mctl run:\*\)/);
  assert.deepEqual(r.read(), { permissions: { allow: [MCTL_RUN_PERMISSION_RULE] } });
  const again = await r.run();
  assert.match(again.message, /already set/);
  assert.deepEqual(r.read().permissions.allow, [MCTL_RUN_PERMISSION_RULE], "no duplicate");

  r.write({ theme: "dark", permissions: { allow: ["Bash(ls)", MCTL_RUN_PERMISSION_RULE, "Bash(mctl run --dry-run)"] } });
  const off = await r.run(true);
  assert.match(off.message, /removed/);
  assert.deepEqual(r.read(), { theme: "dark", permissions: { allow: ["Bash(ls)", "Bash(mctl run --dry-run)"] } });
  assert.match((await r.run(true)).message, /was not set/);
});

test("setup keeps the person's other settings and refuses a file it cannot read", async () => {
  const r = rig();
  r.write({ env: { A: "1" }, permissions: { allow: ["Bash(ls)"] }, hooks: {} });
  await r.run();
  assert.deepEqual(r.read(), { env: { A: "1" }, permissions: { allow: ["Bash(ls)", MCTL_RUN_PERMISSION_RULE] }, hooks: {} });
  mkdirSync(join(r.deps.home, ".claude"), { recursive: true });
  writeFileSync(r.path, "{ not json");
  const broken = await r.run();
  assert.equal(broken.status, "failed");
  assert.equal(readFileSync(r.path, "utf8"), "{ not json", "an unreadable file is never rewritten");
  assert.equal((await checkRunPermission(r.deps)).status, "warn");
});

test("doctor reports whether the rule is present, and never fails the run", async () => {
  const r = rig();
  const missing = await checkRunPermission(r.deps);
  assert.equal(missing.name, "run-permission");
  assert.equal(missing.status, "warn");
  assert.match(missing.fix ?? "", /mctl setup/);
  await r.run();
  const ok = await checkRunPermission(r.deps);
  assert.equal(ok.status, "ok");
  assert.match(ok.message, /Bash\(mctl run:\*\) is allowed/);
  await r.run(true);
  assert.equal((await checkRunPermission(r.deps)).status, "warn");
});

test("the rule is not granted where the guard would not load", async () => {
  const r = rig();
  for (const bad of [r.listing(null), r.listing({ ...r.mod, enabled: false }), r.listing({ ...r.mod, errors: ["boom"] })]) {
    r.deps.runCache = { installed: bad };
    const out = await r.run();
    assert.match(out.message, /did not allow/);
    assert.equal(existsSync(r.path), false, "nothing is written");
  }
});

test("a development plugin folder never stands in for the installed mod", async () => {
  const r = rig();
  const dir = tempDir("run-permission-dev-");
  r.deps.devPluginDir = dir;
  r.deps.runCache = { installed: r.listing(null) };
  const out = await r.run();
  assert.match(out.message, /did not allow/);
  assert.equal(existsSync(r.path), false);
});

test("setup takes away a rule it set before when the guard is no longer installed", async () => {
  const r = rig();
  r.write({ theme: "dark", permissions: { allow: [MCTL_RUN_PERMISSION_RULE] } });
  r.deps.runCache = { installed: r.listing({ ...r.mod, enabled: false }) };
  const out = await r.run();
  assert.match(out.message, /removed the one set before/);
  assert.deepEqual(r.read(), { theme: "dark", permissions: { allow: [] } });
});

test("doctor warns about a rule with no guard behind it, and about settings setup cannot edit", async () => {
  const r = rig();
  r.write({ permissions: { allow: [MCTL_RUN_PERMISSION_RULE] } });
  r.deps.runCache = { installed: r.listing({ ...r.mod, enabled: false }) };
  const stale = await checkRunPermission(r.deps);
  assert.equal(stale.status, "warn");
  assert.match(stale.fix ?? "", /setup --off/);
  r.deps.runCache = { installed: r.listing(r.mod) };
  assert.equal((await checkRunPermission(r.deps)).status, "ok");

  r.write({ permissions: { allow: "invalid" } });
  const odd = await checkRunPermission(r.deps);
  assert.equal(odd.status, "warn");
  assert.match(odd.fix ?? "", /yourself/);
  assert.doesNotMatch(odd.fix ?? "", /mctl setup/);
});

test("an installed build older than the staged one is not a guard: nothing is granted, and doctor does not call the rule healthy", async () => {
  const r = rig();
  r.staged("2");
  const out = await r.run();
  assert.match(out.message, /did not allow.*not the staged build 2/);
  assert.equal(existsSync(r.path), false);
  r.write({ permissions: { allow: [MCTL_RUN_PERMISSION_RULE] } });
  assert.equal((await checkRunPermission(r.deps)).status, "warn");
});

test("matching versions from an older build with no guard in its bundle are not granted the rule", async () => {
  const r = rig();
  r.installBundle("console.log('an older build');");
  const out = await r.run();
  assert.match(out.message, /does not contain the guard/);
  assert.equal(existsSync(r.path), false);
  r.write({ permissions: { allow: [MCTL_RUN_PERMISSION_RULE] } });
  assert.equal((await checkRunPermission(r.deps)).status, "warn");
});

test("a run that just installed the mod does not allow runs yet, and the next run does", async () => {
  const r = rig();
  r.deps.runCache = { installed: r.listing(r.mod), modChanged: true };
  const first = await r.run();
  assert.match(first.message, /reload-plugins/);
  assert.equal(existsSync(r.path), false);
  r.deps.runCache = { installed: r.listing(r.mod) };
  assert.match((await r.run()).message, /allowed/);
  assert.deepEqual(r.read(), { permissions: { allow: [MCTL_RUN_PERMISSION_RULE] } });
});
