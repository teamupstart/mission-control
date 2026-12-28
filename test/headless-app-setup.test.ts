// Headless mode, app packaging (P16) and the app's setup half: the staged mod at app start, the
// `~/.local/bin/mctl` shim, the one readiness read and the setup actions. Fakes only: a fake
// `claude`, a fake daemon, fake app bundles and a temporary home. No model tokens.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { installService, launchd } from "../scripts/launchd-service.mjs";
import test from "node:test";
import { Hono } from "hono";
import { runChecks } from "../src/cli/setup-steps/checks.ts";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { SETUP_STEPS } from "../src/cli/setup-steps/index.ts";
import { run as runModStep } from "../src/cli/setup-steps/mod.ts";
import { MODS_CHECK_NAMES, checkForemanLaunchAgent, createModsProbeMemo } from "../src/cli/setup-steps/mods-checks.ts";
import { runSetup } from "../src/cli/setup-steps/run.ts";
import type { SetupStep } from "../src/cli/setup-steps/types.ts";
import { bundledModSource, featureFlagsAt, headlessFlagOnAt, stageBundledModAtStart, stageModAtStart } from "../src/main/headless-mod-stage.ts";
import {
  installMctlShim, MCTL_SHIM_MISSING_APP_MESSAGE, mctlCommandState, mctlShimPath, ownedMctlShim, renderMctlShim,
} from "../src/main/mctl-shim.ts";
import { APP_KNOWN_CHECKS, headlessReadiness, registerHeadlessSetupRoutes, type HeadlessSetupDeps } from "../src/server/headless-setup.ts";
import { HEADLESS_SETUP_ROUTES, HeadlessReadinessSchema, headlessSetupDisplay, HeadlessSetupReadSchema } from "../src/shared/headless-setup.ts";
import { createFakeClaude, createFakeDaemon } from "./helpers/home-dispatch-fakes.ts";
import { tempDir } from "./temp-root.mjs";

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A fake packaged app: `<name>.app` with a binary that echoes how it was run, and the bundled `mctl.mjs`. */
function makeApp(parent: string, name = "Agent Mission Control.app"): { bundle: string; executable: string; appRoot: string; script: string } {
  const bundle = join(parent, name);
  const executable = join(bundle, "Contents", "MacOS", "Mission Control");
  const appRoot = join(bundle, "Contents", "Resources", "app");
  const script = join(appRoot, "dist", "cli", "mctl.mjs");
  mkdirSync(join(bundle, "Contents", "MacOS"), { recursive: true });
  mkdirSync(join(appRoot, "dist", "cli"), { recursive: true });
  writeFileSync(executable, '#!/bin/sh\necho "ran:$ELECTRON_RUN_AS_NODE:$1:$2"\n');
  chmodSync(executable, 0o755);
  writeFileSync(script, "// fake\n");
  return { bundle, executable, appRoot, script };
}

/** Runs a shim with a PATH whose `mdfind` finds nothing, so only the shim's own search can succeed. */
function runShim(shim: string, home: string, args: string[] = []): { code: number | null; out: string; err: string } {
  const fakeBin = join(home, "fakebin");
  mkdirSync(fakeBin, { recursive: true });
  writeFileSync(join(fakeBin, "mdfind"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(fakeBin, "mdfind"), 0o755);
  const result = spawnSync("/bin/sh", [shim, ...args], { env: { HOME: home, PATH: fakeBin + ":/usr/bin:/bin" }, encoding: "utf8" });
  return { code: result.status, out: result.stdout, err: result.stderr };
}

test("the shim runs the app's own mctl.mjs with the app binary as Node, spelled as integrationRuntime spells it", () => {
  const home = tempDir("mission-shim-");
  try {
    const app = makeApp(join(home, "apps"));
    const text = renderMctlShim({ executable: app.executable, appRoot: app.appRoot, searchDirs: [] });
    assert.ok(text.startsWith("#!/bin/sh\n"));
    assert.match(text, new RegExp('# owned-command: ELECTRON_RUN_AS_NODE="1" "' + escapeRegExp(app.executable) + '" "' + escapeRegExp(app.script) + '"'));
    assert.ok(ownedMctlShim(text));
    const shim = join(home, "mctl");
    writeFileSync(shim, text);
    const ran = runShim(shim, home, ["status", "--json"]);
    assert.equal(ran.code, 0);
    assert.equal(ran.out.trim(), "ran:1:" + app.script + ":status");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the shim finds the app again after it moves, and after an update replaces it in place", () => {
  const home = tempDir("mission-shim-move-");
  try {
    const first = makeApp(join(home, "first"));
    const searched = join(home, "Applications");
    mkdirSync(searched, { recursive: true });
    const shim = join(home, "mctl");
    writeFileSync(shim, renderMctlShim({ executable: first.executable, appRoot: first.appRoot, searchDirs: [searched] }));
    // Moved: the baked path is gone and the search folder has it, under a name the app has shipped as.
    rmSync(first.bundle, { recursive: true });
    const moved = makeApp(searched, "Mission Control.app");
    const ran = runShim(shim, home);
    assert.equal(ran.code, 0);
    assert.ok(ran.out.includes(moved.script), ran.out);
    // Updated: the same path now holds a new bundle, and the shim runs that one.
    rmSync(moved.bundle, { recursive: true });
    const updated = makeApp(searched, "Agent Mission Control.app");
    assert.ok(runShim(shim, home).out.includes(updated.script));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("with the app gone the shim prints one line and exits 1", () => {
  const home = tempDir("mission-shim-gone-");
  try {
    const app = makeApp(join(home, "apps"));
    const shim = join(home, "mctl");
    writeFileSync(shim, renderMctlShim({ executable: app.executable, appRoot: app.appRoot, searchDirs: [join(home, "Applications")] }));
    rmSync(app.bundle, { recursive: true });
    const ran = runShim(shim, home);
    assert.equal(ran.code, 1);
    assert.equal(ran.out, "");
    assert.equal(ran.err.trim(), "Mission Control.app not found, reinstall it or remove ~/.local/bin/mctl");
    assert.equal(MCTL_SHIM_MISSING_APP_MESSAGE, ran.err.trim());
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("installing writes ~/.local/bin/mctl, creating the directory, executable, and leaves its own earlier shim untouched", async () => {
  const home = tempDir("mission-shim-install-");
  try {
    const app = makeApp(join(home, "apps"));
    const path = mctlShimPath(home);
    assert.equal(path, join(home, ".local", "bin", "mctl"));
    assert.deepEqual(await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home }), { ok: true, path, unchanged: false, outdated: false });
    assert.ok(statSync(path).mode & 0o100, "executable");
    assert.ok(ownedMctlShim(readFileSync(path, "utf8")));
    const inode = statSync(path).ino;
    const before = statSync(path);
    assert.deepEqual(await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home }), { ok: true, path, unchanged: true, outdated: false });
    // The existing shim is not rewritten or replaced: same inode, same modification time.
    assert.equal(statSync(path).ino, inode);
    assert.equal(statSync(path).mtimeMs, before.mtimeMs);
    // No sibling is left behind.
    assert.deepEqual(readdirSync(join(home, ".local", "bin")), ["mctl"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a mctl that Mission Control did not write is never overwritten", async () => {
  const home = tempDir("mission-shim-foreign-");
  try {
    const app = makeApp(join(home, "apps"));
    const path = mctlShimPath(home);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    // Their own script, one that only mentions our marker, and a lookalike with a foreign interpreter.
    const foreign = [
      "#!/bin/sh\necho mine\n",
      "#!/bin/sh\n# mission-control-mctl-shim v1\n# a note\n",
      '#!/bin/sh\n# mission-control-mctl-shim v1\n# owned-command: "/usr/bin/python3" "/tmp/dist/cli/mctl.mjs"\n',
    ];
    for (const content of foreign) {
      writeFileSync(path, content);
      const result = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home });
      assert.equal(result.ok, false);
      assert.equal(result.ok === false && result.reason, "not-ours");
      assert.equal(readFileSync(path, "utf8"), content, "left exactly as it was");
    }
    // A symlink is somebody else's too, and is not followed.
    rmSync(path);
    writeFileSync(join(home, "elsewhere"), "#!/bin/sh\n");
    symlinkSync(join(home, "elsewhere"), path);
    assert.equal((await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home })).ok, false);
    assert.equal(readFileSync(join(home, "elsewhere"), "utf8"), "#!/bin/sh\n");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("only the packaged app can write the shim", async () => {
  const home = tempDir("mission-shim-dev-");
  try {
    const result = await installMctlShim({ executable: "/repo/node_modules/electron/dist/Electron", appRoot: "/repo", home });
    assert.equal(result.ok, false);
    assert.equal(result.ok === false && result.reason, "not-an-app");
    assert.equal(existsSync(join(home, ".local")), false, "nothing was created");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the command is installed but not on PATH until the login shell's PATH has ~/.local/bin", async () => {
  const home = tempDir("mission-shim-path-");
  try {
    const app = makeApp(join(home, "apps"));
    assert.deepEqual(await mctlCommandState({ home, loginPath: "/usr/bin" }), { state: "not-installed" });
    await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home });
    const path = mctlShimPath(home);
    assert.deepEqual(await mctlCommandState({ home, loginPath: "/usr/bin:/bin" }), { state: "not-on-path", path, ours: true });
    assert.deepEqual(await mctlCommandState({ home, loginPath: "/usr/bin:" + join(home, ".local", "bin") }), { state: "ready", path, ours: true });
  } finally { rmSync(home, { recursive: true, force: true }); }
});

/** A mod build with the layout `npm run build:mod` writes. */
function writeModBuild(root: string, version: string): void {
  const bundle = 'fetch("/api/health");';
  const plugins = ["mission-controller"];
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  writeFileSync(join(root, ".claude-plugin", "marketplace.json"), JSON.stringify({ name: "mission-control", owner: { name: "Mission Control" }, plugins: plugins.map((name) => ({ name, source: "./" + name, version })) }));
  for (const name of plugins) {
    mkdirSync(join(root, name, ".claude-plugin"), { recursive: true });
    mkdirSync(join(root, name, "hooks"), { recursive: true });
    writeFileSync(join(root, name, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
    writeFileSync(join(root, name, "hooks", "register.js"), bundle);
    writeFileSync(join(root, name, "hooks", "mod-calls.json"), JSON.stringify({ checked: true, bundleSha256: createHash("sha256").update(bundle).digest("hex") }));
  }
}

test("app-start staging is skipped with the flag off, and with it on publishes by rename without installing", async () => {
  const root = tempDir("mission-stage-start-");
  const claude = createFakeClaude({ stagedVersion: "2.3.0" });
  try {
    const source = join(root, "app", "dist", "mod");
    writeModBuild(source, "2.3.0");
    assert.equal(bundledModSource(join(root, "app")), source);
    const dest = join(root, "state", "mod");
    const log: string[] = [];
    assert.equal(await stageModAtStart({ flagOn: async () => false, source, dest, log: (l) => log.push(l) }), "flag-off");
    assert.equal(existsSync(dest), false, "flag off writes nothing");
    assert.equal(log.length, 0);

    assert.equal(await stageModAtStart({ flagOn: async () => true, source, dest, log: (l) => log.push(l) }), "staged");
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "2.3.0");
    assert.equal(claude.invocations().length, 0, "staging alone never runs claude");
    const inode = statSync(dest).ino;
    // Already identical: nothing is swapped.
    assert.equal(await stageModAtStart({ flagOn: async () => true, source, dest, log: (l) => log.push(l) }), "current");
    assert.equal(statSync(dest).ino, inode);
    // A newer bundled build replaces it through a rename: a new inode at the published path.
    writeModBuild(source, "2.4.0");
    assert.equal(await stageModAtStart({ flagOn: async () => true, source, dest, log: (l) => log.push(l) }), "staged");
    assert.notEqual(statSync(dest).ino, inode);
    assert.deepEqual(readdirSync(join(root, "state")), ["mod"]);
  } finally { claude.cleanup(); rmSync(root, { recursive: true, force: true }); }
});

test("app-start staging leaves a published v1 marketplace for mctl setup to migrate", async () => {
  const root = tempDir("mission-stage-v1-");
  try {
    const source = join(root, "app", "dist", "mod");
    writeModBuild(source, "2.3.0");
    const dest = join(root, "state", "mod");
    mkdirSync(join(dest, "mission-control", ".claude-plugin"), { recursive: true });
    writeFileSync(join(dest, "mission-control", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mission-control", version: "2.2.0" }));
    const log: string[] = [];
    assert.equal(await stageModAtStart({ flagOn: async () => true, source, dest, log: (l) => log.push(l) }), "deferred");
    assert.equal(existsSync(join(dest, "mission-control", ".claude-plugin", "plugin.json")), true, "v1 stays loadable");
    assert.equal(existsSync(join(dest, "mission-controller")), false, "v2 is not published over it");
    assert.match(log.join("\n"), /run `mctl setup`/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("app-start staging never throws: a missing build or an unreadable flag is logged", async () => {
  const root = tempDir("mission-stage-fail-");
  try {
    const log: string[] = [];
    assert.equal(await stageModAtStart({ flagOn: async () => true, source: join(root, "nope"), dest: join(root, "state", "mod"), log: (l) => log.push(l) }), "failed");
    assert.match(log.join("\n"), /could not stage the headless-mode mod/);
    assert.equal(await stageModAtStart({ flagOn: async () => { throw new Error("daemon down"); }, source: root, dest: join(root, "d"), log: (l) => log.push(l) }), "failed");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the flag is read from the flag route, and an unreachable daemon rejects", async () => {
  const daemon = createFakeDaemon({ flag: true });
  const { url } = await daemon.listen();
  try {
    assert.equal(await headlessFlagOnAt(url), true);
    daemon.setFlag(false);
    assert.equal(await headlessFlagOnAt(url), false);
    await assert.rejects(headlessFlagOnAt("http://127.0.0.1:1"));
  } finally { await daemon.close(); }
});

test("the installer's flag predicate reads the daemon, and answers every flag unknown when it cannot", async () => {
  // Install Claude integrations registers a preview harness only while its flag is on; a
  // daemon that cannot answer must never register one on a guess, nor be reported as off.
  const reply = (body: unknown, status = 200): typeof fetch =>
    (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;
  const on = await featureFlagsAt("http://daemon", reply({ config: { overrides: { "gemini-integration": true } } }));
  assert.equal(on("gemini-integration"), true);
  const off = await featureFlagsAt("http://daemon", reply({ config: { overrides: { "gemini-integration": false } } }));
  assert.equal(off("gemini-integration"), false);
  const empty = await featureFlagsAt("http://daemon", reply({ config: {} }));
  assert.equal(empty("gemini-integration"), true, "an empty configuration resolves default-on flags on");
  assert.equal(empty("task-shaping"), false, "an empty configuration resolves preview flags off");
  for (const failing of [
    reply({ error: "no" }, 500),
    reply({ config: "not a config" }),
    reply({}),
    reply({ error: "no config here" }),
    reply(null),
    (async () => { throw new Error("refused"); }) as typeof fetch,
  ]) {
    assert.equal((await featureFlagsAt("http://daemon", failing))("gemini-integration"), null);
  }
});

async function machine(version = "2.2.0", skills?: { enabled: boolean; rows: Record<string, boolean> }) {
  const home = tempDir("mission-app-setup-");
  const state = join(home, "state");
  const source = join(home, "built-mod");
  mkdirSync(state, { recursive: true });
  writeModBuild(source, version);
  const claude = createFakeClaude({ stagedVersion: version });
  const daemon = createFakeDaemon({ flag: true, ...(skills ? { skills } : {}) });
  const { port } = await daemon.listen();
  const env: Record<string, string> = {
    HOME: home, PATH: "", MISSION_HOME: state, MISSION_PORT: String(port),
    MISSION_CLAUDE_BIN: claude.path, MISSION_MOD_SOURCE: source, MISSION_API_TOKEN: "fake-token",
    MISSION_CLAUDE_MANAGED_DIR: join(home, "managed"),
  };
  const app = makeApp(join(home, "apps"));
  const deps: HeadlessSetupDeps = {
    setup: () => ({
      env, runCache: {},
      serviceLaunchd: launchd({ uid: 501, run: async () => ({ code: 113, stdout: "", stderr: "" }) }),
    }),
    loginPath: () => env.PATH!,
    home: () => home,
    app: () => ({ executable: app.executable, appRoot: app.appRoot }),
  };
  return {
    home, state, source, env, claude, app, deps,
    cleanup: async () => { await daemon.close(); claude.cleanup(); rmSync(home, { recursive: true, force: true }); },
  };
}

test("the readiness rows are the doctor's own results for the same machine, in mctl setup order", async () => {
  const m = await machine();
  try {
    const stateOf = (status: string) => (status === "ok" ? "ok" : status === "warn" ? "unknown" : "missing");
    for (const phase of ["before install", "after install", "stale"] as const) {
      if (phase === "after install") assert.equal((await runModStep({ live: false, deps: m.deps.setup() })).status, "ok");
      if (phase === "stale") writeModBuild(join(m.state, "mod"), "9.9.9");
      const readiness = await headlessReadiness(m.deps);
      assert.ok(HeadlessReadinessSchema.safeParse(readiness).success);
      assert.ok(HeadlessSetupReadSchema.safeParse(readiness).success);
      const doctor = await runChecks(resolveDeps(m.deps.setup()));
      for (const check of doctor.filter((c) => ["claude", "mod-calls", "mod-enabled", "mod-current"].includes(c.name))) {
        const row = readiness.rows.find((r) => r.id === check.name);
        assert.ok(row, phase + ": a row for " + check.name);
        assert.equal(row.state, stateOf(check.status), phase + ": " + check.name);
        assert.equal(row.detail, check.message, phase + ": " + check.name + " detail");
      }
      // The daemon also sends the six rows the Settings sub-menu draws, in `mctl setup` order.
      assert.deepEqual(readiness.display.rows.map((r) => r.id), ["mctl", "claude", "mods", "mod", "current", "foreman"]);
      assert.deepEqual(readiness.display, headlessSetupDisplay({ rows: readiness.rows }));
      assert.deepEqual(readiness.rows.map((r) => r.id), [
        "mctl", "claude", ...MODS_CHECK_NAMES,
        "mod-enabled", "mod-current", "mod-calls", "keys", "run-permission", "retro-skill", "foreman-launch-agent",
      ]);
      // Every doctor check but the ones the app answers by being the daemon is a row: none is left out.
      assert.deepEqual(readiness.rows.slice(1).map((r) => r.id), doctor.map((c) => c.name).filter((n) => !APP_KNOWN_CHECKS.has(n)));
      assert.deepEqual([...APP_KNOWN_CHECKS].filter((n) => !doctor.some((c) => c.name === n)), [], "every app-known check is one doctor runs");
      if (phase === "stale") {
        const current = readiness.rows.find((r) => r.id === "mod-current")!;
        assert.equal(current.state, "missing");
        assert.deepEqual(current.fix, { kind: "step", step: "mod" });
      }
    }
    // The Mods can load and LaunchAgent rows are doctor's own checks too: a clean fake machine passes the
    // mods checks, and launchd confirms both jobs are absent.
    const rows = (await headlessReadiness(m.deps)).rows;
    for (const name of MODS_CHECK_NAMES) assert.equal(rows.find((r) => r.id === name)!.state, "ok", name);
    const foreman = rows.find((r) => r.id === "foreman-launch-agent")!;
    // Not installed is a settled fact about an optional service, so the row is missing (amber), though doctor only warns.
    assert.equal(foreman.state, "missing");
    assert.equal(foreman.detail, (await checkForemanLaunchAgent(resolveDeps(m.deps.setup()))).message);
  } finally { await m.cleanup(); }
});

test("the mctl row walks not installed, installed not on PATH, ready", async () => {
  const m = await machine();
  try {
    const row = async () => (await headlessReadiness(m.deps)).rows[0]!;
    assert.deepEqual(await row(), { id: "mctl", label: "mctl command", state: "missing", detail: "not installed", fix: { kind: "shim" } });
    await installMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, home: m.home });
    const notOnPath = await row();
    assert.equal(notOnPath.detail, "installed, not on PATH");
    assert.equal(notOnPath.state, "missing");
    assert.equal(notOnPath.fix.kind, "manual");
    assert.match(notOnPath.fix.kind === "manual" ? notOnPath.fix.text : "", /export PATH="\$HOME\/\.local\/bin:\$PATH"/);
    // The line is also its own field, so the Settings sub-menu can offer it for pasting without parsing the sentence.
    assert.equal(notOnPath.fix.kind === "manual" ? notOnPath.fix.command : undefined, 'export PATH="$HOME/.local/bin:$PATH"');
    m.env.PATH = join(m.home, ".local", "bin");
    assert.deepEqual(await row(), { id: "mctl", label: "mctl command", state: "ok", detail: "ready", fix: { kind: "none" } });
  } finally { await m.cleanup(); }
});

test("a missing claude blocks the mod rows with a manual fix instead of a step that cannot help", async () => {
  const m = await machine();
  try {
    m.env.MISSION_CLAUDE_BIN = join(m.home, "no-claude");
    const rows = (await headlessReadiness(m.deps)).rows;
    assert.equal(rows.find((r) => r.id === "claude")!.state, "missing");
    for (const id of ["mod-enabled", "mod-current"]) {
      const row = rows.find((r) => r.id === id)!;
      assert.equal(row.state, "missing");
      assert.equal(row.fix.kind, "manual");
      // A check that could not run says so, so the sub-menu shows it as waiting instead of failed.
      assert.equal(row.waiting, true, id);
    }
    assert.equal(rows.find((r) => r.id === "claude")!.waiting, undefined);
  } finally { await m.cleanup(); }
});

test("full setup runs the mctl setup steps in order with the same skip rules", async () => {
  const seen: string[] = [];
  const fake = (real: SetupStep): SetupStep => ({
    id: real.id, owner: real.owner, implemented: real.implemented,
    run: async () => { seen.push(real.id); return { id: real.id, status: real.id === "mod" ? "failed" : "ok", message: real.id + " done" }; },
  });
  const steps = SETUP_STEPS.map(fake);
  assert.deepEqual(SETUP_STEPS.map((s) => s.id), ["daemon", "flag", "trust", "repositories", "skills", "mod", "keys", "permission", "agents", "codex", "doctor"]);
  const lines: string[] = [];
  const result = await runSetup({ live: false }, (line) => lines.push(line.id + ":" + line.status), steps);
  // List order, a failed step not stopping the rest, and a stub reported and never run.
  assert.deepEqual(seen, ["daemon", "flag", "trust", "repositories", "skills", "mod", "keys", "permission", "doctor"]);
  assert.deepEqual(lines, ["daemon:ok", "flag:ok", "trust:ok", "repositories:ok", "skills:ok", "mod:failed", "keys:ok", "permission:ok", "agents:unavailable", "codex:unavailable", "doctor:ok"]);
  assert.equal(result.failed, 1);
  seen.length = 0;
  const off = await runSetup({ live: false, off: true }, undefined, steps);
  assert.deepEqual(seen, ["daemon", "flag", "keys", "permission"]);
  assert.deepEqual(off.lines.map((l) => l.id), ["daemon", "flag", "keys", "permission"]);
});

test("the setup actions install the shim, run one step and run the whole setup", async () => {
  const m = await machine();
  try {
    const app = new Hono();
    registerHeadlessSetupRoutes(app, m.deps, async (_c, next) => next());
    const post = (path: string, body: unknown) =>
      app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    // A body that is not declared JSON is refused before anything runs, and a bad step id is a 400.
    assert.equal((await app.request("/api/headless/setup/run", { method: "POST", body: "{}" })).status, 403);
    assert.equal((await post("/api/headless/setup/step", { id: "nonsense" })).status, 400);

    assert.equal((await post("/api/headless/setup/shim", {})).status, 200);
    assert.ok(ownedMctlShim(readFileSync(mctlShimPath(m.home), "utf8")));
    // Over somebody else's file the request is refused with 409 and changes nothing.
    writeFileSync(mctlShimPath(m.home), "#!/bin/sh\necho mine\n");
    assert.equal((await post("/api/headless/setup/shim", {})).status, 409);
    assert.equal(readFileSync(mctlShimPath(m.home), "utf8"), "#!/bin/sh\necho mine\n");

    const step = await (await post("/api/headless/setup/step", { id: "mod" })).json() as { ok: boolean; line: { id: string; message: string } };
    assert.equal(step.ok, true);
    assert.equal(step.line.id, "mod");
    assert.match(step.line.message, /installed the mod mission-controller@mission-control 2\.2\.0/);

    const full = await (await post("/api/headless/setup/run", {})).json() as { ok: boolean; lines: { id: string; status: string }[] };
    // The repositories step belongs to the clone preview: with it off it leaves no line, so the app sees the steps it always did.
    assert.deepEqual(full.lines.map((l) => l.id), ["daemon", "flag", "trust", "skills", "mod", "keys", "permission", "agents", "codex", "doctor"]);
    assert.equal(full.ok, true, JSON.stringify(full));

    assert.ok(HeadlessReadinessSchema.safeParse(await (await app.request("/api/headless/setup")).json()).success);
  } finally { await m.cleanup(); }
});

test("a stale installed mod is brought current by the run, with the reinstall mctl setup does", async () => {
  // P16: an app-staged newer build makes the mod stale; the full setup then installs it.
  const m = await machine("2.2.0");
  try {
    assert.equal((await runModStep({ live: false, deps: m.deps.setup() })).status, "ok");
    // The app stages a newer build beside the installed one.
    writeModBuild(m.source, "2.5.0");
    m.claude.update({ stagedVersion: "2.5.0" });
    const app = new Hono();
    registerHeadlessSetupRoutes(app, m.deps, async (_c, next) => next());
    await stageModAtStart({ flagOn: async () => true, source: m.source, dest: join(m.state, "mod"), log: () => undefined });
    const after = (await (await app.request("/api/headless/setup")).json() as { rows: { id: string; state: string }[] }).rows;
    assert.equal(after.find((r) => r.id === "mod-current")!.state, "missing", "installed 2.2.0, staged 2.5.0");
    const run = await (await app.request("/api/headless/setup/run", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json() as { ok: boolean; lines: { id: string; message: string }[] };
    assert.match(run.lines.find((l) => l.id === "mod")!.message, /replaced 2\.2\.0 with the mod mission-controller@mission-control 2\.5\.0/);
    const final = (await (await app.request("/api/headless/setup")).json() as { rows: { id: string; state: string }[] }).rows;
    assert.equal(final.find((r) => r.id === "mod-current")!.state, "ok");
  } finally { await m.cleanup(); }
});

test("without the app's location the daemon cannot install the shim", async () => {
  const m = await machine();
  try {
    const app = new Hono();
    registerHeadlessSetupRoutes(app, { ...m.deps, app: () => null }, async (_c, next) => next());
    const res = await app.request("/api/headless/setup/shim", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.equal(res.status, 409);
    assert.equal(existsSync(mctlShimPath(m.home)), false);
  } finally { await m.cleanup(); }
});

test("the Mods can load rows report what doctor's checks find in settings, policy and environment", async () => {
  const m = await machine();
  try {
    mkdirSync(join(m.home, ".claude"), { recursive: true });
    writeFileSync(join(m.home, ".claude", "settings.json"), JSON.stringify({ disableAllHooks: true }));
    mkdirSync(join(m.home, "managed"), { recursive: true });
    writeFileSync(join(m.home, "managed", "managed-settings.json"), JSON.stringify({ allowManagedModsOnly: true, disableSideloadFlags: true }));
    m.env.CLAUDE_CODE_ENABLE_FUNCTION_HOOKS = "1";
    const rows = (await headlessReadiness(m.deps)).rows;
    for (const id of ["mods-user-switch", "mods-managed-policy", "mods-sideload-policy", "mods-stale-env"]) {
      const row = rows.find((r) => r.id === id)!;
      assert.equal(row.state, "unknown", id);
      assert.equal(row.fix.kind, "manual", id);
    }
    // Doctor reports the same lines, as warnings that never fail the run.
    const doctor = await runChecks(resolveDeps(m.deps.setup()));
    assert.equal(doctor.find((c) => c.name === "mods-managed-policy")!.status, "warn");
    // Reading settings changed nothing.
    assert.equal(readFileSync(join(m.home, ".claude", "settings.json"), "utf8"), JSON.stringify({ disableAllHooks: true }));
  } finally { await m.cleanup(); }
});

test("the shim action parses its body first: a malformed or mistyped body is refused before anything is written", async () => {
  const m = await machine();
  try {
    const app = new Hono();
    registerHeadlessSetupRoutes(app, m.deps, async (_c, next) => next());
    const bad = await app.request("/api/headless/setup/shim", { method: "POST", headers: { "content-type": "application/json" }, body: "{not json" });
    assert.equal(bad.status, 400);
    const typed = await app.request("/api/headless/setup/shim", { method: "POST", body: "{}" });
    assert.equal(typed.status, 403);
    assert.equal(existsSync(mctlShimPath(m.home)), false, "nothing was written");
  } finally { await m.cleanup(); }
});

test("a mod install that fails twice through the run route reports a failed line with the recovery commands", async () => {
  const m = await machine();
  try {
    m.claude.update({ failures: { install: { exitCode: 1, stderr: "install exploded", times: 2 } } });
    const app = new Hono();
    registerHeadlessSetupRoutes(app, m.deps, async (_c, next) => next());
    const res = await app.request("/api/headless/setup/run", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const body = await res.json() as { ok: boolean; failed: number; lines: { id: string; status: string; message: string }[] };
    assert.equal(body.ok, false);
    assert.ok(body.failed >= 1);
    const mod = body.lines.find((l) => l.id === "mod")!;
    assert.equal(mod.status, "failed");
    assert.match(mod.message, /install exploded/);
    assert.match(mod.message, /plugin marketplace add .*\/mod/);
    assert.match(mod.message, /plugin install mission-controller@mission-control --scope user/);
    // Retried once, then stopped: two install attempts, and the other steps still ran.
    assert.equal(m.claude.invocations().filter((i) => i.argv[0] === "plugin" && i.argv[1] === "install").length, 2);
    assert.deepEqual(body.lines.map((l) => l.id), ["daemon", "flag", "trust", "skills", "mod", "keys", "permission", "agents", "codex", "doctor"]);
  } finally { await m.cleanup(); }
});

test("the app-start wiring stages the bundled mod only when the running daemon reports the flag on", async () => {
  const root = tempDir("mission-stage-wiring-");
  const daemon = createFakeDaemon({ flag: false });
  const { url } = await daemon.listen();
  try {
    const appRoot = join(root, "app");
    writeModBuild(join(appRoot, "dist", "mod"), "2.6.0");
    const state = join(root, "state");
    const log: string[] = [];
    assert.equal(await stageBundledModAtStart({ appRoot, stateDir: state, baseUrl: url, log: (l) => log.push(l) }), "flag-off");
    assert.equal(existsSync(join(state, "mod")), false);
    daemon.setFlag(true);
    assert.equal(await stageBundledModAtStart({ appRoot, stateDir: state, baseUrl: url, log: (l) => log.push(l) }), "staged");
    assert.equal(JSON.parse(readFileSync(join(state, "mod", "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "2.6.0");
    // The shell calls exactly this function once the daemon is ready, and imports no other staging entry point.
    const index = readFileSync(join(import.meta.dirname, "..", "src", "main", "index.ts"), "utf8");
    assert.match(index, /await backgroundStart\.ready;\s*[^]*stageBundledModAtStart\(\{ appRoot, stateDir: stateDir\(\), baseUrl: BASE_URL/);
  } finally { await daemon.close(); rmSync(root, { recursive: true, force: true }); }
});

test("the Claude version and traffic-switch checks flip exactly at 2.1.287, 2.1.327 and 2.1.288, in doctor and in readiness", async () => {
  const m = await machine();
  try {
    const at = async (version: string, trafficSwitch = false) => {
      m.claude.update({ version });
      if (trafficSwitch) m.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
      else delete m.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
      const doctor = await runChecks(resolveDeps(m.deps.setup()));
      const rows = (await headlessReadiness(m.deps)).rows;
      const out: Record<string, string> = {};
      for (const name of ["mods-version", "mods-traffic"]) {
        const check = doctor.find((c) => c.name === name)!;
        const row = rows.find((r) => r.id === name)!;
        // Readiness is doctor's result: ok stays ok, warn is unknown, and the detail is the same line.
        assert.equal(row.state, check.status === "ok" ? "ok" : "unknown", version + " " + name);
        assert.equal(row.detail, check.message);
        out[name] = check.status;
      }
      return out;
    };
    // mods-version: below the 2.1.287 floor and between it and 2.1.327 both warn; 2.1.327 passes.
    assert.equal((await at("2.1.286"))["mods-version"], "warn");
    assert.equal((await at("2.1.287"))["mods-version"], "warn");
    assert.equal((await at("2.1.326"))["mods-version"], "warn");
    assert.equal((await at("2.1.327"))["mods-version"], "ok");
    // The two warnings say which line was crossed.
    m.claude.update({ version: "2.1.286" });
    assert.match((await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-version")!.message, /older than 2\.1\.287/);
    m.claude.update({ version: "2.1.287" });
    assert.match((await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-version")!.message, /older than 2\.1\.327/);
    // mods-traffic: the switch only matters below 2.1.288.
    assert.equal((await at("2.1.287", true))["mods-traffic"], "warn");
    assert.equal((await at("2.1.288", true))["mods-traffic"], "ok");
    assert.equal((await at("2.1.287", false))["mods-traffic"], "ok");
  } finally { await m.cleanup(); }
});

/** Installs the mod in the fake claude with a hooks folder the test controls. */
function installModAt(m: Awaited<ReturnType<typeof machine>>, hooks: { json?: string; files?: string[] }): void {
  const installPath = join(m.home, "plugin-cache", "mission-controller");
  rmSync(installPath, { recursive: true, force: true });
  mkdirSync(join(installPath, "hooks"), { recursive: true });
  if (hooks.json !== undefined) writeFileSync(join(installPath, "hooks", "hooks.json"), hooks.json);
  for (const file of hooks.files ?? []) writeFileSync(join(installPath, "hooks", file), "");
  m.claude.update({ plugins: [{ id: "mission-controller@mission-control", version: "2.2.0", scope: "user", enabled: true, installPath }] });
}

const HEALTHY_HOOKS = { json: JSON.stringify({ modules: ["./register.js"] }), files: ["register.js"] };

test("mods-can-load is ok for an enabled mod whose hooks.json names a module that exists", async () => {
  const m = await machine();
  try {
    installModAt(m, HEALTHY_HOOKS);
    const probe = (await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-can-load")!;
    assert.equal(probe.status, "ok");
    assert.match(probe.message, /its hooks module \.\/register\.js exists/);
    // The check never asks Claude Code to run `plugin test`.
    assert.ok(!m.claude.invocations().some((i) => i.argv[0] === "plugin" && i.argv[1] === "test"));
    assert.equal((await headlessReadiness(m.deps)).rows.find((r) => r.id === "mods-can-load")!.state, "ok");
  } finally { await m.cleanup(); }
});

test("mods-can-load warns with a fix when the hooks module is missing or hooks.json is broken", async () => {
  const m = await machine();
  try {
    const cases: Array<[string, { json?: string; files?: string[] }, RegExp]> = [
      ["module file absent", { json: JSON.stringify({ modules: ["./register.js"] }) }, /names \.\/register\.js, which does not exist/],
      ["no hooks.json", {}, /hooks\.json does not exist, so there is no hooks module to load/],
      ["not JSON", { json: "{nope" }, /could not be read as JSON/],
      ["no modules", { json: JSON.stringify({ modules: [] }) }, /does not name a hooks module/],
      ["module not a string", { json: JSON.stringify({ modules: [3] }) }, /does not name a hooks module/],
    ];
    for (const [label, hooks, message] of cases) {
      installModAt(m, hooks);
      const probe = (await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-can-load")!;
      assert.equal(probe.status, "warn", label);
      assert.match(probe.message, message, label);
      assert.match(probe.fix ?? "", /mctl setup/, label);
    }
  } finally { await m.cleanup(); }
});

test("mods-can-load warns when the mod is absent, disabled, erroring or unlistable", async () => {
  const m = await machine();
  try {
    const read = async () => (await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-can-load")!;
    const id = "mission-controller@mission-control";
    const cases: Array<[Parameters<typeof m.claude.update>[0], RegExp]> = [
      [{ plugins: [] }, /is not installed/],
      [{ plugins: [{ id, version: "2.2.0", scope: "user", enabled: false }] }, /is disabled at user scope/],
      [{ plugins: [{ id, version: "2.2.0", scope: "user", enabled: true, errors: ["hook failed"] }] }, /failed to load: hook failed/],
      [{ failures: { list: { exitCode: 1, stderr: "no listing", times: 5 } } }, /cannot tell whether the mod loads: .*no listing/],
    ];
    for (const [patch, message] of cases) {
      m.claude.update(patch);
      const check = await read();
      assert.equal(check.status, "warn");
      assert.match(check.message, message);
    }
  } finally { await m.cleanup(); }
});

test("a warning mods-can-load never fails the doctor run, and the background service reads ok only when loaded and answering", async () => {
  const m = await machine();
  try {
    installModAt(m, {});
    const doctor = await runChecks(resolveDeps(m.deps.setup()));
    const probe = doctor.find((c) => c.name === "mods-can-load")!;
    assert.equal(probe.status, "warn");
    const row = (await headlessReadiness(m.deps)).rows.find((r) => r.id === "mods-can-load")!;
    assert.equal(row.state, "unknown");
    assert.equal(row.detail, probe.message);
    assert.equal(row.fix.kind, "manual");
    // The probe is a warning: it never fails the doctor run.
    assert.ok(!doctor.some((c) => c.name === "mods-can-load" && c.status === "fail"));

    // No service: warn. Installed and loaded in launchd with a daemon that answers: ok. Loaded but not answering: warn.
    assert.equal(doctor.find((c) => c.name === "foreman-launch-agent")!.status, "warn");
    const loaded = new Set<string>();
    const ld = launchd({ uid: 501, run: async (args) => {
      const label = args[0] === "bootstrap" ? /([^/]+)\.plist$/.exec(args[2]!)![1]! : args[1]!.split("/").pop()!;
      if (args[0] === "bootstrap") loaded.add(label);
      if (args[0] === "bootout") loaded.delete(label);
      return args[0] === "print" && !loaded.has(label) ? { code: 113, stdout: "", stderr: "" } : { code: 0, stdout: "pid = 77\n", stderr: "" };
    } });
    const exe = join(m.home, "Mission Control.app", "Contents", "MacOS", "Mission Control");
    mkdirSync(dirname(exe), { recursive: true });
    writeFileSync(exe, "x");
    await installService({ home: m.home, executable: exe, appRoot: join(m.home, "app"), stateDir: join(m.home, "state"), ld, sleep: async () => {} });
    let answers = true;
    const withService = { ...m.deps, setup: () => ({ ...m.deps.setup(), serviceLaunchd: ld, serviceHealth: async () => answers }) };
    const after = (await runChecks(resolveDeps(withService.setup()))).find((c) => c.name === "foreman-launch-agent")!;
    assert.equal(after.status, "ok", after.message);
    assert.match(after.message, /loaded and healthy \(daemon pid 77, Foreman pid 77\)/);
    const foreman = (await headlessReadiness(withService)).rows.find((r) => r.id === "foreman-launch-agent")!;
    assert.deepEqual([foreman.state, foreman.detail, foreman.fix.kind], ["ok", after.message, "none"]);
    answers = false;
    const down = (await runChecks(resolveDeps(withService.setup()))).find((c) => c.name === "foreman-launch-agent")!;
    assert.equal(down.status, "warn");
    assert.match(down.message, /does not answer/);
    loaded.clear();
    const idle = (await runChecks(resolveDeps(withService.setup()))).find((c) => c.name === "foreman-launch-agent")!;
    assert.match(idle.message, /installed but .* not all loaded/);
  } finally { await m.cleanup(); }
});

test("the run route honors off: only the daemon, flag and keys steps run and the mod step does not", async () => {
  const m = await machine();
  try {
    const app = new Hono();
    registerHeadlessSetupRoutes(app, m.deps, async (_c, next) => next());
    const res = await app.request("/api/headless/setup/run", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ off: true }) });
    const body = await res.json() as { ok: boolean; lines: { id: string }[] };
    assert.deepEqual(body.lines.map((l) => l.id), ["daemon", "flag", "keys", "permission"]);
    assert.equal(m.claude.invocations().length, 0, "claude was never run, so the mod step did not run");
    assert.equal(existsSync(join(m.state, "mod")), false, "nothing was staged");
  } finally { await m.cleanup(); }
});

test("strictKnownMarketplaces alone gets its own managed-policy warning, in doctor and in readiness", async () => {
  const m = await machine();
  try {
    mkdirSync(join(m.home, "managed"), { recursive: true });
    writeFileSync(join(m.home, "managed", "managed-settings.json"), JSON.stringify({ strictKnownMarketplaces: [{ source: "github", repo: "acme/plugins" }] }));
    const check = (await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-managed-policy")!;
    assert.equal(check.status, "warn");
    assert.match(check.message, /restrict marketplaces with strictKnownMarketplaces/);
    assert.match(check.fix ?? "", /allow the mission-control marketplace/);
    // The other blockers are not named: this is the list branch, not the blocker branch.
    assert.doesNotMatch(check.message, /allowManagedModsOnly|allowManagedHooksOnly|disableAllHooks/);
    const row = (await headlessReadiness(m.deps)).rows.find((r) => r.id === "mods-managed-policy")!;
    assert.equal(row.state, "unknown");
    assert.equal(row.detail, check.message);
    assert.deepEqual(row.fix, { kind: "manual", text: check.fix });
    // The sibling policy check is unaffected.
    assert.equal((await headlessReadiness(m.deps)).rows.find((r) => r.id === "mods-sideload-policy")!.state, "ok");
  } finally { await m.cleanup(); }
});

test("a failing single step answers ok false with its detail, and a second action while one runs is refused with 409", async () => {
  const m = await machine();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    let modRuns = 0;
    const steps: SetupStep[] = SETUP_STEPS.map((real) => ({
      id: real.id, owner: real.owner, implemented: true,
      run: async () => {
        if (real.id === "mod") {
          modRuns += 1;
          started();
          await gate;
          return { id: "mod" as const, status: "failed" as const, message: "the install failed: boom\nTo finish by hand, run:\n  claude plugin install x" };
        }
        return { id: real.id, status: "ok" as const, message: real.id + " ok" };
      },
    }));
    const app = new Hono();
    registerHeadlessSetupRoutes(app, { ...m.deps, steps }, async (_c, next) => next());
    const post = (path: string, body: unknown) =>
      app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

    const first = post("/api/headless/setup/step", { id: "mod" });
    await running;
    for (const [path, body] of [["/api/headless/setup/step", { id: "daemon" }], ["/api/headless/setup/run", {}]] as const) {
      const busy = await post(path, body);
      assert.equal(busy.status, 409, path);
      assert.match((await busy.json() as { error: string }).error, /already running/);
    }
    release();
    const done = await (await first).json() as { ok: boolean; line: { id: string; status: string; message: string } };
    assert.equal(done.ok, false);
    assert.equal(done.line.status, "failed");
    assert.match(done.line.message, /the install failed: boom/);
    assert.match(done.line.message, /To finish by hand/);
    assert.equal(modRuns, 1, "the held step ran once, and the refused requests ran nothing");
    // The guard is released afterward.
    assert.equal((await post("/api/headless/setup/step", { id: "daemon" })).status, 200);
  } finally { await m.cleanup(); }
});

test("a shim write that cannot happen reports reason failed and leaves no shim or sibling", async () => {
  const home = tempDir("mission-shim-fail-");
  try {
    const app = makeApp(join(home, "apps"));
    // The directory cannot be created: ~/.local is a file.
    writeFileSync(join(home, ".local"), "not a directory");
    const blocked = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.ok === false && blocked.reason, "failed");
    assert.match(blocked.ok === false ? blocked.message : "", /could not write .*\.local\/bin\/mctl: /);
    assert.equal(readFileSync(join(home, ".local"), "utf8"), "not a directory");

    // The directory exists but cannot be written to: the sibling is never left behind.
    rmSync(join(home, ".local"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    chmodSync(bin, 0o500);
    try {
      const unwritable = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home });
      assert.equal(unwritable.ok, false);
      assert.equal(unwritable.ok === false && unwritable.reason, "failed");
      assert.match(unwritable.ok === false ? unwritable.message : "", /could not write/);
      assert.deepEqual(readdirSync(bin), []);
    } finally { chmodSync(bin, 0o700); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the shim route answers 500 with reason failed when the write cannot happen, and leaves no shim or sibling", async () => {
  const m = await machine();
  try {
    const app = new Hono();
    registerHeadlessSetupRoutes(app, m.deps, async (_c, next) => next());
    const bin = join(m.home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    chmodSync(bin, 0o500);
    try {
      const res = await app.request("/api/headless/setup/shim", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(res.status, 500);
      const body = await res.json() as { ok: boolean; reason: string; message: string };
      assert.equal(body.ok, false);
      assert.equal(body.reason, "failed");
      assert.match(body.message, /could not write .*\.local\/bin\/mctl: /);
      assert.deepEqual(readdirSync(bin), []);
    } finally { chmodSync(bin, 0o700); }
  } finally { await m.cleanup(); }
});

test("a claude probe that cannot run is a warning row, not a failed read", async () => {
  const m = await machine();
  try {
    const { realExec } = await import("../src/cli/claude-cli.ts");
    // The executor itself rejects for `plugin list` (cannot start, or times out); everything else is real.
    // Only the first listing of each read, which is the mods-can-load check's, cannot run.
    const deps: HeadlessSetupDeps = {
      ...m.deps,
      setup: () => {
        let first = true;
        const exec: typeof realExec = (file, args, options) =>
          args[0] === "plugin" && args[1] === "list" && first ? ((first = false), Promise.reject(new Error("spawn timed out"))) : realExec(file, args, options);
        return { ...m.deps.setup(), exec };
      },
    };
    const doctor = await runChecks(resolveDeps(deps.setup()));
    const probe = doctor.find((c) => c.name === "mods-can-load")!;
    assert.equal(probe.status, "warn");
    assert.equal(probe.message, "cannot tell whether the mod loads: spawn timed out");
    const readiness = await headlessReadiness(deps);
    const row = readiness.rows.find((r) => r.id === "mods-can-load")!;
    assert.deepEqual([row.state, row.detail, row.fix.kind], ["unknown", probe.message, "manual"]);
    // The rest of the rows are still there, in order.
    assert.ok(readiness.rows.some((r) => r.id === "mod-current") && readiness.rows.some((r) => r.id === "foreman-launch-agent"));
  } finally { await m.cleanup(); }
});

test("the mctl row is never ready for a file that cannot run, or one an earlier PATH entry shadows", async () => {
  const home = tempDir("mission-mctl-state-");
  try {
    const app = makeApp(join(home, "apps"));
    const bin = join(home, ".local", "bin");
    const loginPath = "/usr/bin:" + bin;
    mkdirSync(bin, { recursive: true });
    // A directory at the path.
    mkdirSync(join(bin, "mctl"));
    assert.deepEqual(await mctlCommandState({ home, loginPath }), { state: "not-runnable", path: join(bin, "mctl") });
    rmSync(join(bin, "mctl"), { recursive: true });
    // A file without the execute bit, and a symlink to nothing.
    writeFileSync(join(bin, "mctl"), "#!/bin/sh\n", { mode: 0o644 });
    assert.equal((await mctlCommandState({ home, loginPath })).state, "not-runnable");
    rmSync(join(bin, "mctl"));
    symlinkSync(join(home, "missing"), join(bin, "mctl"));
    assert.equal((await mctlCommandState({ home, loginPath })).state, "not-runnable");
    rmSync(join(bin, "mctl"));
    // Our shim, with another mctl earlier on PATH.
    await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home });
    const other = join(home, "other-bin");
    mkdirSync(other);
    writeFileSync(join(other, "mctl"), "#!/bin/sh\n", { mode: 0o755 });
    const shadowed = await mctlCommandState({ home, loginPath: other + ":" + bin });
    assert.equal(shadowed.state, "shadowed");
    assert.equal(shadowed.state === "shadowed" && shadowed.other, join(other, "mctl"));
    // Ours first: ready.
    assert.equal((await mctlCommandState({ home, loginPath: bin + ":" + other })).state, "ready");
    // The row for these states is missing, with a fix that says what to do.
    const m = await machine();
    try {
      mkdirSync(join(m.home, ".local", "bin"), { recursive: true });
      writeFileSync(mctlShimPath(m.home), "#!/bin/sh\n", { mode: 0o644 });
      m.env.PATH = join(m.home, ".local", "bin");
      const row = (await headlessReadiness(m.deps)).rows[0]!;
      assert.equal(row.state, "missing");
      assert.match(row.detail, /cannot be run/);
      assert.equal(row.fix.kind, "manual");
    } finally { await m.cleanup(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an unreadable or invalid Claude settings file is a warning, never read as 'nothing set'", async () => {
  const m = await machine();
  try {
    mkdirSync(join(m.home, ".claude"), { recursive: true });
    writeFileSync(join(m.home, ".claude", "settings.json"), "{ not json");
    mkdirSync(join(m.home, "managed"), { recursive: true });
    writeFileSync(join(m.home, "managed", "managed-settings.json"), JSON.stringify({ disableSideloadFlags: true }), { mode: 0o000 });
    try {
      const doctor = await runChecks(resolveDeps(m.deps.setup()));
      const status = (name: string) => doctor.find((c) => c.name === name)!;
      assert.equal(status("mods-user-switch").status, "warn");
      assert.match(status("mods-user-switch").message, /cannot tell whether hooks are disabled: .*settings\.json is not a JSON object/);
      for (const name of ["mods-managed-policy", "mods-sideload-policy"]) {
        assert.equal(status(name).status, "warn", name);
        assert.match(status(name).message, /cannot tell what managed settings allow: .*could not be read/, name);
      }
      const rows = (await headlessReadiness(m.deps)).rows;
      assert.equal(rows.find((r) => r.id === "mods-user-switch")!.state, "unknown");
      assert.equal(rows.find((r) => r.id === "mods-managed-policy")!.state, "unknown");
    } finally { chmodSync(join(m.home, "managed", "managed-settings.json"), 0o600); }
    // A missing file is different from a broken one: it says nothing is set.
    rmSync(join(m.home, ".claude", "settings.json"));
    assert.equal((await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-user-switch")!.status, "ok");
  } finally { await m.cleanup(); }
});

test("multiline probe output becomes one readiness line", async () => {
  const m = await machine();
  try {
    m.claude.update({ failures: { list: { exitCode: 1, stderr: "line one\n  line two\n\nline three", times: 5 } } });
    const row = (await headlessReadiness(m.deps)).rows.find((r) => r.id === "mods-can-load")!;
    assert.equal(row.detail, "cannot tell whether the mod loads: `claude plugin list` failed: line one line two line three");
    assert.ok(!/\n/.test(row.detail));
  } finally { await m.cleanup(); }
});

test("a runnable mctl that Mission Control did not write is never reported ready", async () => {
  const m = await machine();
  try {
    const bin = join(m.home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    // Executable and first on PATH, but it could be any program, and nothing shows it runs the app's mctl.
    writeFileSync(join(bin, "mctl"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    m.env.PATH = bin;
    const state = await mctlCommandState({ home: m.home, loginPath: bin });
    assert.deepEqual(state, { state: "foreign", path: join(bin, "mctl") });
    const row = (await headlessReadiness(m.deps)).rows[0]!;
    assert.equal(row.state, "unknown");
    assert.match(row.detail, /did not write/);
    assert.equal(row.fix.kind, "manual");
    assert.ok(!row.detail.includes("\n"));
  } finally { await m.cleanup(); }
});

test("a mctl that cannot be inspected gives an unknown row and the other rows still come back", async () => {
  const m = await machine();
  try {
    const bin = join(m.home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const file = join(bin, "mctl");
    await installMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, home: m.home });
    m.env.PATH = bin;
    const total = (await headlessReadiness(m.deps)).rows.length;
    // The shim is runnable but cannot be read.
    chmodSync(file, 0o111);
    try {
      const unreadable = await headlessReadiness(m.deps);
      assert.equal(unreadable.rows.length, total, "every other row is still returned");
      assert.deepEqual([unreadable.rows[0]!.id, unreadable.rows[0]!.state], ["mctl", "unknown"]);
      assert.match(unreadable.rows[0]!.detail, /could not be inspected \(EACCES\)/);
      assert.equal(unreadable.rows[0]!.fix.kind, "manual");
    } finally { chmodSync(file, 0o755); }
    // The folder itself denies access.
    chmodSync(bin, 0o000);
    try {
      const denied = await headlessReadiness(m.deps);
      assert.equal(denied.rows.length, total);
      assert.equal(denied.rows[0]!.state, "unknown");
    } finally { chmodSync(bin, 0o755); }
  } finally { await m.cleanup(); }
});

test("a traffic switch with no known Claude version is unknown, not a pass", async () => {
  const m = await machine();
  try {
    m.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = "1";
    // A claude whose version has no number.
    m.claude.update({ version: "dev-build" });
    const doctor = await runChecks(resolveDeps(m.deps.setup()));
    const traffic = doctor.find((c) => c.name === "mods-traffic")!;
    assert.equal(traffic.status, "warn");
    assert.match(traffic.message, /version is unknown/);
    const row = (await headlessReadiness(m.deps)).rows.find((r) => r.id === "mods-traffic")!;
    assert.deepEqual([row.state, row.detail], ["unknown", traffic.message]);
    // No claude at all is the same answer.
    m.claude.update({ version: "2.2.0" });
    m.env.MISSION_CLAUDE_BIN = join(m.home, "no-claude");
    assert.equal((await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-traffic")!.status, "warn");
    // Without the switch there is nothing to be unsure about.
    delete m.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC;
    assert.equal((await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-traffic")!.status, "ok");
  } finally { await m.cleanup(); }
});

test("the app reads the headless flag from the flag route, whatever else the daemon advertises", async () => {
  const daemon = createFakeDaemon({ flag: true });
  const { url } = await daemon.listen();
  try {
    const seen: string[] = [];
    const spy: typeof fetch = (input, init) => { seen.push(String(input)); return fetch(input, init); };
    assert.equal(await headlessFlagOnAt(url, spy), true);
    assert.deepEqual(seen, [url + "/api/feature-flags"]);
    // An error reply, or a body that is not a flag configuration, is no answer: it throws so start-up retries.
    await assert.rejects(headlessFlagOnAt(url, async () => new Response(JSON.stringify({ config: "not a configuration" }))), /did not return a flag configuration/);
    await assert.rejects(headlessFlagOnAt(url, async () => new Response("{}", { status: 503 })), /HTTP 503/);
    // A valid reply that says off is final.
    assert.equal(await headlessFlagOnAt(url, async () => new Response(JSON.stringify({ config: { enableAll: false, overrides: { "headless-mode": false } } }))), false);
  } finally { await daemon.close(); }
});

test("a foreign mctl that appears after the check is never overwritten, and an owned shim is never written over", async () => {
  const home = tempDir("mission-shim-race-");
  try {
    const app = makeApp(join(home, "apps"));
    const path = mctlShimPath(home);
    const foreign = "#!/bin/sh\necho theirs\n";
    // Nothing there when checked; somebody creates it before the publish.
    const first = await installMctlShim({
      executable: app.executable, appRoot: app.appRoot, home,
      beforePublish: async () => { writeFileSync(path, foreign, { mode: 0o755 }); },
    });
    assert.equal(first.ok, false);
    assert.equal(first.ok === false && first.reason, "not-ours");
    assert.equal(readFileSync(path, "utf8"), foreign);
    assert.deepEqual(readdirSync(join(home, ".local", "bin")), ["mctl"], "no sibling or aside file is left");

    // Our own shim is there: it is never written to or replaced, so nothing a concurrent writer puts
    // there afterwards can be overwritten by this call, and the publish step is never reached.
    rmSync(path);
    assert.equal((await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home })).ok, true);
    const ino = statSync(path).ino;
    let reached = false;
    const again = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home, beforePublish: async () => { reached = true; } });
    assert.deepEqual(again, { ok: true, path, unchanged: true, outdated: false });
    assert.equal(reached, false, "no write step ran");
    assert.equal(statSync(path).ino, ino);
    assert.deepEqual(readdirSync(join(home, ".local", "bin")), ["mctl"]);
    // A shim generated for another app location is still ours: left alone, and reported as outdated.
    const moved = makeApp(join(home, "moved"));
    const stale = await installMctlShim({ executable: moved.executable, appRoot: moved.appRoot, home });
    assert.deepEqual(stale, { ok: true, path, unchanged: true, outdated: true });
    assert.equal(statSync(path).ino, ino);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the shim's runnable line is the integrationRuntime spelling", () => {
  const home = tempDir("mission-shim-launch-");
  try {
    const app = makeApp(join(home, "apps"));
    const text = renderMctlShim({ executable: app.executable, appRoot: app.appRoot, searchDirs: [] });
    // The line that runs is the owned command with the app swapped for the one found at run time.
    const owned = /# owned-command: (.*)/.exec(text)![1]!;
    const running = /exec env (.*) "\$@"/.exec(text)![1]!;
    assert.equal(running, owned.split(app.bundle).join("$app"));
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an owned shim whose app is gone is reported app-missing, not ready", async () => {
  const home = tempDir("mission-shim-gone-state-");
  try {
    const app = makeApp(join(home, "apps"));
    const bin = join(home, ".local", "bin");
    // searchDirs: [] means the baked path is the only place the shim looks, so the answer is hermetic.
    assert.equal((await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home, searchDirs: [] })).ok, true);
    const only = { searchDirs: [] as string[] };
    assert.equal((await mctlCommandState({ home, loginPath: bin, app: only })).state, "ready");
    rmSync(app.bundle, { recursive: true });
    assert.deepEqual(await mctlCommandState({ home, loginPath: bin, app: only }), { state: "app-missing", path: join(bin, "mctl") });
    // And the readiness row says so.
    const m = await machine();
    try {
      await installMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, home: m.home, searchDirs: [] });
      m.env.PATH = join(m.home, ".local", "bin");
      rmSync(m.app.bundle, { recursive: true });
      const row = (await headlessReadiness({ ...m.deps, appSearch: { searchDirs: [] } })).rows[0]!;
      assert.deepEqual([row.state, row.fix.kind], ["missing", "manual"]);
      assert.match(row.detail, /app it runs cannot be found/);
    } finally { await m.cleanup(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("app-start staging retries a flag read that throws, within a bound, and does not retry an answer of off", async () => {
  const root = tempDir("mission-stage-retry-");
  try {
    const source = join(root, "app", "dist", "mod");
    writeModBuild(source, "2.3.0");
    const dest = join(root, "state", "mod");
    const log: string[] = [];
    let reads = 0;
    // The daemon's flag route is not up for the first two reads.
    const outcome = await stageModAtStart({
      flagOn: async () => { reads += 1; if (reads < 3) throw new Error("ECONNREFUSED"); return true; },
      source, dest, log: (l) => log.push(l), flagRetryDelayMs: 1,
    });
    assert.equal(outcome, "staged");
    assert.equal(reads, 3);
    // Never up: gives up after the bound and logs.
    let tries = 0;
    const never = await stageModAtStart({ flagOn: async () => { tries += 1; throw new Error("down"); }, source, dest: join(root, "other", "mod"), log: (l) => log.push(l), flagAttempts: 4, flagRetryDelayMs: 1 });
    assert.equal(never, "failed");
    assert.equal(tries, 4);
    // Off is an answer, read once.
    let offReads = 0;
    assert.equal(await stageModAtStart({ flagOn: async () => { offReads += 1; return false; }, source, dest: join(root, "third", "mod"), log: () => undefined, flagRetryDelayMs: 1 }), "flag-off");
    assert.equal(offReads, 1);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a valid step id that is not in the step list is a 404, not a busy answer", async () => {
  const m = await machine();
  try {
    const steps: SetupStep[] = SETUP_STEPS.filter((s) => s.id !== "codex");
    const app = new Hono();
    registerHeadlessSetupRoutes(app, { ...m.deps, steps }, async (_c, next) => next());
    const res = await app.request("/api/headless/setup/step", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "codex" }) });
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "unknown setup step" });
    // Nothing is held afterwards.
    assert.equal((await app.request("/api/headless/setup/step", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "daemon" }) })).status, 200);
  } finally { await m.cleanup(); }
});

test("installing again over an owned shim never makes mctl absent and writes nothing", async () => {
  const home = tempDir("mission-shim-atomic-");
  try {
    const app = makeApp(join(home, "apps"));
    const path = mctlShimPath(home);
    assert.equal((await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home })).ok, true);
    const seen: string[][] = [];
    let missing = 0;
    // A reader that looks at the path, and at the folder, at the moment of the publish and in a tight loop around it.
    const probe = () => { seen.push(readdirSync(join(home, ".local", "bin")).sort()); if (!existsSync(path)) missing += 1; };
    let stop = false;
    const reader = (async () => { while (!stop) { probe(); await new Promise((resolve) => setImmediate(resolve)); } })();
    try {
      for (let i = 0; i < 25; i += 1) {
        const result = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home, beforePublish: async () => probe() });
        assert.equal(result.ok, true);
        probe();
      }
    } finally {
      // Stop and wait for the reader before the folder goes, so a failed assertion cannot leave it running.
      stop = true;
      await reader;
    }
    assert.equal(missing, 0, "mctl was never absent");
    assert.ok(seen.every((names) => names.every((name) => name === "mctl" || name.startsWith("mctl.tmp-"))), "no aside copy ever existed");
    assert.deepEqual(readdirSync(join(home, ".local", "bin")), ["mctl"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a foreign symlink or directory that takes the path after the check is left exactly as it is", async () => {
  const home = tempDir("mission-shim-foreign-late-");
  try {
    const app = makeApp(join(home, "apps"));
    const path = mctlShimPath(home);
    const target = join(home, "theirs");
    writeFileSync(target, "#!/bin/sh\necho theirs\n");
    // Empty when checked; a symlink arrives.
    const viaLink = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home, beforePublish: async () => symlinkSync(target, path) });
    assert.equal(viaLink.ok === false && viaLink.reason, "not-ours");
    assert.equal(readFileSync(target, "utf8"), "#!/bin/sh\necho theirs\n");
    assert.equal(lstatSync(path).isSymbolicLink(), true);
    // Empty when checked; a directory arrives.
    rmSync(path);
    const viaDir = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home, beforePublish: async () => { mkdirSync(path); writeFileSync(join(path, "keep"), "x"); } });
    assert.equal(viaDir.ok === false && viaDir.reason, "not-ours");
    assert.equal(readFileSync(join(path, "keep"), "utf8"), "x");
    assert.deepEqual(readdirSync(join(home, ".local", "bin")), ["mctl"]);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a modified shim is never run, never reported ready, never accepted as ours and never replaced", async () => {
  const home = tempDir("mission-shim-lookalike-");
  try {
    const app = makeApp(join(home, "apps"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const side = join(home, "side-effect");
    const genuine = renderMctlShim({ executable: app.executable, appRoot: app.appRoot, searchDirs: [] });
    assert.ok(ownedMctlShim(genuine));
    // Same marker and owned command, with one extra command, and with an early exit before the launch line.
    const variants = [
      genuine.replace("EXECUTABLE_REL=", "touch '" + side + "'\nEXECUTABLE_REL="),
      genuine.replace("for app in", "exit 1\nfor app in"),
    ];
    for (const lookalike of variants) {
      assert.equal(ownedMctlShim(lookalike), false, "a modified body is not verified");
      writeFileSync(join(bin, "mctl"), lookalike, { mode: 0o755 });
      // Readiness: unknown (foreign), and nothing ran.
      assert.deepEqual(await mctlCommandState({ home, loginPath: bin, app: { searchDirs: [] } }), { state: "foreign", path: join(bin, "mctl") });
      // Install: refused, and the file is exactly as it was.
      const result = await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home });
      assert.equal(result.ok === false && result.reason, "not-ours");
      assert.equal(readFileSync(join(bin, "mctl"), "utf8"), lookalike);
    }
    assert.equal(existsSync(side), false, "the extra command never ran");
    // Through the routes: the GET row is unknown and the install action answers 409.
    const m = await machine();
    try {
      mkdirSync(join(m.home, ".local", "bin"), { recursive: true });
      const routeSide = join(m.home, "route-side-effect");
      const text = renderMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, searchDirs: [] }).replace("EXECUTABLE_REL=", "touch '" + routeSide + "'\nEXECUTABLE_REL=");
      writeFileSync(join(m.home, ".local", "bin", "mctl"), text, { mode: 0o755 });
      m.env.PATH = join(m.home, ".local", "bin");
      const app2 = new Hono();
      registerHeadlessSetupRoutes(app2, { ...m.deps, appSearch: { searchDirs: [] } }, async (_c, next) => next());
      const readiness = await (await app2.request("/api/headless/setup")).json() as { rows: { id: string; state: string }[] };
      assert.equal(readiness.rows[0]!.state, "unknown");
      const install = await app2.request("/api/headless/setup/shim", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(install.status, 409);
      assert.equal(readFileSync(join(m.home, ".local", "bin", "mctl"), "utf8"), text);
      assert.equal(existsSync(routeSide), false);
    } finally { await m.cleanup(); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an app that cannot be inspected gives an unknown mctl row and every other row still comes back", async () => {
  const m = await machine();
  try {
    await installMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, home: m.home, searchDirs: [] });
    m.env.PATH = join(m.home, ".local", "bin");
    const deps: HeadlessSetupDeps = { ...m.deps, appSearch: { searchDirs: [] } };
    const total = (await headlessReadiness(deps)).rows.length;
    // The executable is reachable but the folder holding the bundled script denies access.
    const scriptDir = join(m.app.appRoot, "dist", "cli");
    chmodSync(scriptDir, 0o000);
    try {
      const rows = (await headlessReadiness(deps)).rows;
      assert.equal(rows.length, total);
      assert.equal(rows[0]!.state, "unknown");
      assert.match(rows[0]!.detail, /could not be inspected \(EACCES\)/);
    } finally { chmodSync(scriptDir, 0o755); }
  } finally { await m.cleanup(); }
});

test("a staged mod counts as current only when the whole tree matches, not just the listed files", async () => {
  const root = tempDir("mission-stage-tree-");
  try {
    const source = join(root, "source");
    const published = join(root, "published");
    writeModBuild(source, "2.7.0");
    writeModBuild(published, "2.7.0");
    const { publishedIsCurrent } = await import("../src/server/mod-stage.ts");
    assert.equal(await publishedIsCurrent(source, published), true);
    // A new file in the bundled build that the published copy lacks, in a folder the old list never covered.
    mkdirSync(join(source, "mission-controller", "skills"), { recursive: true });
    writeFileSync(join(source, "mission-controller", "skills", "new.md"), "# new\n");
    assert.equal(await publishedIsCurrent(source, published), false, "an added file is a difference");
    mkdirSync(join(published, "mission-controller", "skills"), { recursive: true });
    writeFileSync(join(published, "mission-controller", "skills", "new.md"), "# new\n");
    assert.equal(await publishedIsCurrent(source, published), true);
    // Changed bytes in a file outside the old list.
    writeFileSync(join(source, "mission-controller", "skills", "new.md"), "# changed\n");
    assert.equal(await publishedIsCurrent(source, published), false, "changed bytes anywhere are a difference");
    writeFileSync(join(published, "mission-controller", "skills", "new.md"), "# changed\n");
    // An extra file only in the published copy.
    writeFileSync(join(published, "stray.txt"), "x");
    assert.equal(await publishedIsCurrent(source, published), false, "a stray published file is a difference");
    rmSync(join(published, "stray.txt"));
    assert.equal(await publishedIsCurrent(source, published), true);
    // And app start stages again, over an existing destination, when only such a file differs.
    writeFileSync(join(source, "mission-controller", "skills", "new.md"), "# newer\n");
    const log: string[] = [];
    assert.equal(await stageModAtStart({ flagOn: async () => true, source, dest: published, log: (l) => log.push(l) }), "staged");
    assert.equal(readFileSync(join(published, "mission-controller", "skills", "new.md"), "utf8"), "# newer\n", "the existing destination holds the new bytes");
    assert.equal(await stageModAtStart({ flagOn: async () => true, source, dest: published, log: (l) => log.push(l) }), "current");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a foreign mctl that is off PATH or shadowed is unknown, with a verify or move-aside fix and never a PATH fix", async () => {
  const m = await machine();
  try {
    const bin = join(m.home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "mctl"), "#!/bin/sh\necho theirs\n", { mode: 0o755 });
    const row = async () => (await headlessReadiness({ ...m.deps, appSearch: { searchDirs: [] } })).rows[0]!;
    // Their file, its folder not on PATH.
    m.env.PATH = "/usr/bin";
    const off = await row();
    assert.equal(off.state, "unknown");
    assert.match(off.detail, /did not write.*not on PATH/);
    assert.equal(off.fix.kind, "manual");
    assert.ok(!(off.fix.kind === "manual" && /export PATH/.test(off.fix.text)), "no PATH line for a foreign command");
    assert.match(off.fix.kind === "manual" ? off.fix.text : "", /move it aside/);
    // Their file, with another mctl ahead of it on PATH.
    const other = join(m.home, "other-bin");
    mkdirSync(other);
    writeFileSync(join(other, "mctl"), "#!/bin/sh\n", { mode: 0o755 });
    m.env.PATH = other + ":" + bin;
    const shadowed = await row();
    assert.equal(shadowed.state, "unknown");
    assert.match(shadowed.detail, /did not write.*comes first/);
    assert.ok(!(shadowed.fix.kind === "manual" && /earlier in PATH/.test(shadowed.fix.text)));
    // Ours, in the same two situations, still gets the PATH fixes.
    rmSync(join(bin, "mctl"));
    await installMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, home: m.home });
    m.env.PATH = "/usr/bin";
    const ours = await row();
    assert.deepEqual([ours.state, ours.detail], ["missing", "installed, not on PATH"]);
    assert.match(ours.fix.kind === "manual" ? ours.fix.text : "", /export PATH/);
    m.env.PATH = other + ":" + bin;
    const oursShadowed = await row();
    assert.equal(oursShadowed.state, "missing");
    assert.match(oursShadowed.fix.kind === "manual" ? oursShadowed.fix.text : "", /earlier in PATH/);
  } finally { await m.cleanup(); }
});

test("an app whose bundled script cannot be read is not ready, and the shim goes on to another copy", async () => {
  const home = tempDir("mission-shim-unreadable-script-");
  try {
    const first = makeApp(join(home, "first"));
    const searched = join(home, "Applications");
    mkdirSync(searched, { recursive: true });
    const second = makeApp(searched, "Mission Control.app");
    const path = mctlShimPath(home);
    assert.equal((await installMctlShim({ executable: first.executable, appRoot: first.appRoot, home, searchDirs: [searched] })).ok, true);
    const bin = join(home, ".local", "bin");
    // The first copy's script exists but cannot be read.
    chmodSync(first.script, 0o000);
    try {
      // Readiness falls through to the second copy, as the script does.
      assert.equal((await mctlCommandState({ home, loginPath: bin })).state, "ready");
      const ran = runShim(path, home);
      assert.equal(ran.code, 0);
      assert.ok(ran.out.includes(second.script), ran.out);
      // With no other copy, it is not ready and the shim reports the missing app.
      rmSync(second.bundle, { recursive: true });
      assert.equal((await mctlCommandState({ home, loginPath: bin })).state, "app-missing");
      const gone = runShim(path, home);
      assert.equal(gone.code, 1);
      assert.match(gone.err, /Mission Control\.app not found/);
    } finally { chmodSync(first.script, 0o644); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("a PATH entry that reaches the shim through a symlinked folder is ours, not shadowing", async () => {
  const home = tempDir("mission-shim-symlink-path-");
  try {
    const app = makeApp(join(home, "apps"));
    assert.equal((await installMctlShim({ executable: app.executable, appRoot: app.appRoot, home })).ok, true);
    const alias = join(home, "bin");
    symlinkSync(join(home, ".local", "bin"), alias);
    const path = mctlShimPath(home);
    assert.deepEqual(await mctlCommandState({ home, loginPath: "/usr/bin:" + alias }), { state: "ready", path, ours: true });
    // A different mctl ahead of the alias still shadows it.
    const other = join(home, "other-bin");
    mkdirSync(other);
    writeFileSync(join(other, "mctl"), "#!/bin/sh\n", { mode: 0o755 });
    assert.equal((await mctlCommandState({ home, loginPath: other + ":" + alias })).state, "shadowed");
    // And a hard link to the same file counts as the same file.
    const linked = join(home, "linked");
    mkdirSync(linked);
    linkSync(path, join(linked, "mctl"));
    assert.equal((await mctlCommandState({ home, loginPath: linked })).state, "ready");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("an empty or relative PATH entry ahead of the shim makes the answer indeterminate, not ready", async () => {
  const m = await machine();
  try {
    const bin = join(m.home, ".local", "bin");
    assert.equal((await installMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, home: m.home })).ok, true);
    const path = mctlShimPath(m.home);
    // A leading empty entry (":/home/x/.local/bin") means the terminal's current folder comes first.
    assert.deepEqual(await mctlCommandState({ home: m.home, loginPath: ":" + bin }), { state: "indeterminate", path, entry: "" });
    assert.deepEqual(await mctlCommandState({ home: m.home, loginPath: "/usr/bin::" + bin }), { state: "indeterminate", path, entry: "" });
    // A relative entry ahead of it is the same.
    assert.deepEqual(await mctlCommandState({ home: m.home, loginPath: "node_modules/.bin:" + bin }), { state: "indeterminate", path, entry: "node_modules/.bin" });
    assert.equal((await mctlCommandState({ home: m.home, loginPath: "." + ":" + bin })).state, "indeterminate");
    // After the shim's folder they do not matter: the shim is found first.
    assert.equal((await mctlCommandState({ home: m.home, loginPath: bin + "::node_modules/.bin" })).state, "ready");
    // An absolute entry holding another mctl still wins over the uncertainty: it is shadowing for certain.
    const other = join(m.home, "other-bin");
    mkdirSync(other);
    writeFileSync(join(other, "mctl"), "#!/bin/sh\n", { mode: 0o755 });
    assert.equal((await mctlCommandState({ home: m.home, loginPath: ":" + other + ":" + bin })).state, "shadowed");
    // The readiness row says unknown, names the entry, and gives a fix.
    m.env.PATH = ":" + bin;
    const row = (await headlessReadiness({ ...m.deps, appSearch: { searchDirs: [] } })).rows[0]!;
    assert.equal(row.state, "unknown");
    assert.match(row.detail, /an empty entry ahead of ~\/\.local\/bin/);
    assert.equal(row.fix.kind, "manual");
    m.env.PATH = "tools/bin:" + bin;
    assert.match((await headlessReadiness({ ...m.deps, appSearch: { searchDirs: [] } })).rows[0]!.detail, /relative entry "tools\/bin"/);
  } finally { await m.cleanup(); }
});

test("the shim is written whole as a sibling file first and then published under its name, leaving no sibling", async () => {
  const home = tempDir("mission-shim-sibling-");
  try {
    const app = makeApp(join(home, "apps"));
    const bin = join(home, ".local", "bin");
    const expected = renderMctlShim({ executable: app.executable, appRoot: app.appRoot });
    let before: string[] = [];
    let siblingText = "";
    const result = await installMctlShim({
      executable: app.executable, appRoot: app.appRoot, home,
      beforePublish: async () => {
        // At this moment the complete text is already on disk beside the target, and the target does not exist yet.
        before = readdirSync(bin);
        const sibling = before.find((name) => name.startsWith("mctl.tmp-"));
        if (sibling) siblingText = readFileSync(join(bin, sibling), "utf8");
      },
    });
    assert.equal(result.ok, true);
    assert.equal(before.length, 1);
    assert.match(before[0]!, /^mctl\.tmp-/);
    assert.equal(siblingText, expected, "the sibling holds the whole script before it is published");
    // After: the target has exactly that text and the sibling name is gone.
    assert.equal(readFileSync(join(bin, "mctl"), "utf8"), expected);
    assert.deepEqual(readdirSync(bin), ["mctl"]);
    assert.ok(statSync(join(bin, "mctl")).mode & 0o100, "executable");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the readiness read shares one live claude probe between reads, and the setup actions never use the shared answer", async () => {
  const m = await machine();
  try {
    installModAt(m, HEALTHY_HOOKS);
    let runs = 0;
    const probes = () => runs;
    let clock = 1_000;
    const memo = createModsProbeMemo(60_000, () => clock);
    const deps: HeadlessSetupDeps = { ...m.deps, modsProbe: (key, run) => memo(key, () => { runs += 1; return run(); }) };
    // Three reads at once start one probe, and the next reads inside the window start none.
    await Promise.all([headlessReadiness(deps), headlessReadiness(deps), headlessReadiness(deps)]);
    assert.equal(probes(), 1, "overlapping reads share the one in-flight probe");
    await headlessReadiness(deps);
    clock += 59_000;
    await headlessReadiness(deps);
    assert.equal(probes(), 1, "reads inside the window reuse the answer");
    // The kept answer is the real one, shown on every row.
    assert.equal((await headlessReadiness(deps)).rows.find((r) => r.id === "mods-can-load")!.state, "ok");
    // After the window, one new probe, which sees a change.
    m.claude.update({ plugins: [{ id: "mission-controller@mission-control", version: "2.2.0", scope: "user", enabled: false }] });
    clock += 2_000;
    const later = await headlessReadiness(deps);
    assert.equal(probes(), 2);
    assert.equal(later.rows.find((r) => r.id === "mods-can-load")!.state, "unknown");
    // A different claude (another path or version) is a different key, so it is probed on its own.
    installModAt(m, HEALTHY_HOOKS);
    m.claude.update({ version: "2.2.1" });
    await headlessReadiness(deps);
    assert.equal(probes(), 3);
    // Without a memo (the default for mctl, and for the setup actions) every run probes afresh.
    const lists = () => m.claude.invocations().filter((i) => i.argv[0] === "plugin" && i.argv[1] === "list").length;
    const start = lists();
    await headlessReadiness(m.deps);
    const perRead = lists() - start;
    await headlessReadiness(m.deps);
    assert.equal(lists() - start, 2 * perRead, "an unmemoized read asks claude afresh each time");
    assert.equal(probes(), 3, "the memo is not involved");
    // The routes: the setup run does not reuse the memo even when the read has one.
    const app = new Hono();
    registerHeadlessSetupRoutes(app, deps, async (_c, next) => next());
    const afterRead = lists();
    await app.request("/api/headless/setup/step", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "doctor" }) });
    await app.request("/api/headless/setup/step", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ id: "doctor" }) });
    assert.ok(lists() - afterRead >= 2, "each setup action probes afresh");
    assert.equal(probes(), 3, "and never through the shared memo");
  } finally { await m.cleanup(); }
});

test("a probe memo that throws does not keep the failure, and a probe in flight is shared", async () => {
  let runs = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const memo = createModsProbeMemo(10_000);
  const check = { name: "mods-can-load", status: "ok" as const, message: "ok" };
  const slow = () => { runs += 1; return gate.then(() => check); };
  const first = memo("k", slow);
  const second = memo("k", slow);
  release();
  assert.deepEqual(await Promise.all([first, second]), [check, check]);
  assert.equal(runs, 1);
  const failing = createModsProbeMemo(10_000);
  await assert.rejects(failing("k", async () => { throw new Error("boom"); }), /boom/);
  assert.deepEqual(await failing("k", async () => check), check, "a rejected probe is not kept, and is not left in flight");
});

test("an install request while a setup run is in progress is refused with 409", async () => {
  const m = await machine();
  try {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const steps: SetupStep[] = SETUP_STEPS.map((real) => ({
      id: real.id, owner: real.owner, implemented: true,
      run: async () => { if (real.id === "daemon") { started(); await gate; } return { id: real.id, status: "ok" as const, message: real.id + " ok" }; },
    }));
    const app = new Hono();
    registerHeadlessSetupRoutes(app, { ...m.deps, steps }, async (_c, next) => next());
    const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const first = post("/api/headless/setup/run", {});
    await running;
    assert.equal((await post("/api/headless/setup/shim", {})).status, 409);
    assert.equal(existsSync(mctlShimPath(m.home)), false, "nothing was installed while the run was in progress");
    release();
    await first;
    assert.equal((await post("/api/headless/setup/shim", {})).status, 200);
  } finally { await m.cleanup(); }
});

test("the settings checks read user settings from CLAUDE_CONFIG_DIR when it is set", async () => {
  const m = await machine();
  try {
    const dir = join(m.home, "alt-claude");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ disableAllHooks: true }));
    // The default location has nothing; the configured one blocks hooks.
    assert.equal((await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-user-switch")!.status, "ok");
    m.env.CLAUDE_CONFIG_DIR = dir;
    const check = (await runChecks(resolveDeps(m.deps.setup()))).find((c) => c.name === "mods-user-switch")!;
    assert.equal(check.status, "warn");
    assert.ok((check.fix ?? "").includes(join(dir, "settings.json")), "the fix names the file Claude actually reads");
  } finally { await m.cleanup(); }
});

test("a later healthy app copy wins over an earlier one that cannot be inspected, in readiness as in the script", async () => {
  const home = tempDir("mission-shim-inspect-later-");
  try {
    const first = makeApp(join(home, "first"));
    const searched = join(home, "Applications");
    mkdirSync(searched, { recursive: true });
    makeApp(searched, "Mission Control.app");
    assert.equal((await installMctlShim({ executable: first.executable, appRoot: first.appRoot, home, searchDirs: [searched] })).ok, true);
    const bin = join(home, ".local", "bin");
    const scriptDir = join(first.appRoot, "dist", "cli");
    chmodSync(scriptDir, 0o000);
    try {
      assert.equal((await mctlCommandState({ home, loginPath: bin })).state, "ready");
      assert.equal(runShim(mctlShimPath(home), home).code, 0);
      // With no healthy copy left, the inspection error is what is reported.
      rmSync(join(searched, "Mission Control.app"), { recursive: true });
      assert.equal((await mctlCommandState({ home, loginPath: bin })).state, "unreadable");
    } finally { chmodSync(scriptDir, 0o755); }
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the shim skips an app whose executable path is a directory", () => {
  const home = tempDir("mission-shim-dir-exe-");
  try {
    const first = makeApp(join(home, "first"));
    const searched = join(home, "Applications");
    mkdirSync(searched, { recursive: true });
    const second = makeApp(searched, "Mission Control.app");
    const shim = join(home, "mctl");
    writeFileSync(shim, renderMctlShim({ executable: first.executable, appRoot: first.appRoot, searchDirs: [searched] }));
    // The recorded executable path becomes a searchable directory.
    rmSync(first.executable);
    mkdirSync(first.executable);
    const ran = runShim(shim, home);
    assert.equal(ran.code, 0);
    assert.ok(ran.out.includes(second.script), ran.out);
  } finally { rmSync(home, { recursive: true, force: true }); }
});
test("the readiness read looks at the login shell's PATH again first, so a profile edit shows without a restart", async () => {
  const m = await machine();
  try {
    await installMctlShim({ executable: m.app.executable, appRoot: m.app.appRoot, home: m.home });
    let refreshed = 0;
    const app = new Hono();
    registerHeadlessSetupRoutes(app, { ...m.deps, refreshLoginPath: async () => { refreshed++; m.env.PATH = join(m.home, ".local", "bin"); } }, async (_c, next) => { await next(); });
    const res = await app.request(HEADLESS_SETUP_ROUTES.readiness);
    assert.equal(res.status, 200);
    assert.equal(refreshed, 1);
    assert.equal(((await res.json()) as { rows: { id: string; state: string }[] }).rows[0]!.state, "ok");
    // A refresh that throws leaves the last known PATH and still answers.
    const failing = new Hono();
    registerHeadlessSetupRoutes(failing, { ...m.deps, refreshLoginPath: async () => { throw new Error("login shell timed out"); } }, async (_c, next) => { await next(); });
    assert.equal((await failing.request(HEADLESS_SETUP_ROUTES.readiness)).status, 200);
  } finally { await m.cleanup(); }
});

test("a read the person asked for (?fresh=1) forgets the kept Mods can load answer first, and a passive read does not", async () => {
  const m = await machine();
  try {
    let resets = 0;
    const app = new Hono();
    registerHeadlessSetupRoutes(app, { ...m.deps, resetModsProbe: () => { resets++; } }, async (_c, next) => { await next(); });
    assert.equal((await app.request(HEADLESS_SETUP_ROUTES.readiness)).status, 200);
    assert.equal(resets, 0);
    assert.equal((await app.request(HEADLESS_SETUP_ROUTES.readiness + "?fresh=1")).status, 200);
    assert.equal(resets, 1);
  } finally { await m.cleanup(); }
});

test("the app runs the skills step through the single-step route, and the retro-skill row offers it as its fix", async () => {
  const m = await machine("2.2.0", { enabled: false, rows: { retro: false, grill: true } });
  try {
    const app = new Hono();
    registerHeadlessSetupRoutes(app, m.deps, async (_c, next) => next());
    const post = (body: unknown) =>
      app.request("/api/headless/setup/step", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const read = async () => HeadlessSetupReadSchema.parse(await (await app.request("/api/headless/setup")).json());

    const before = (await read()).rows.find((r) => r.id === "retro-skill")!;
    assert.equal(before.state, "missing");
    assert.deepEqual(before.fix, { kind: "step", step: "skills" });

    const ran = await (await post({ id: "skills" })).json() as { ok: boolean; line: { id: string; status: string; message: string } };
    assert.equal(ran.ok, true);
    assert.equal(ran.line.id, "skills");
    assert.match(ran.line.message, /turned on Skills and the retro skill; the master switch now delivers grill/);

    const after = await read();
    assert.equal(after.rows.find((r) => r.id === "retro-skill")!.state, "ok");
    // The sub-menu draws only its six lines, so the row adds nothing to what the dashboard shows.
    assert.deepEqual(after.display.rows.map((r) => r.id), (await headlessReadiness(m.deps)).display.rows.map((r) => r.id));
    assert.ok(!after.display.rows.some((r) => r.id.includes("retro")));
  } finally { await m.cleanup(); }
});

test("a catalog without the retro skill keeps the update guidance and offers no setup step", async () => {
  const m = await machine("2.2.0", { enabled: true, rows: { grill: true } });
  try {
    const readiness = await headlessReadiness(m.deps);
    const row = readiness.rows.find((r) => r.id === "retro-skill")!;
    assert.equal(row.state, "missing");
    assert.equal(row.fix.kind, "manual");
    assert.match(row.fix.kind === "manual" ? row.fix.text : "", /Update Mission Control/);
  } finally { await m.cleanup(); }
});
