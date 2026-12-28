// Headless mode phase 14: `mctl setup` and `mctl doctor` against a fake `claude`, a fake daemon and
// a temporary state directory. No model tokens, no real Claude Code, no real state home.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { cp, rename } from "node:fs/promises";
import { findClaude, realExec } from "../src/cli/claude-cli.ts";
import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { checkDaemon, checkToken, fetchHealth } from "../src/cli/setup-steps/checks.ts";
import { defaultModSource, resolveDeps } from "../src/cli/setup-steps/context.ts";
import { calledPaths, recoveryCommands, shellArg } from "../src/cli/setup-steps/checks.ts";
import { run as runDoctorStep } from "../src/cli/setup-steps/doctor.ts";
import { run as runModStep } from "../src/cli/setup-steps/mod.ts";
import { refuseCheckoutDestination, stageMod } from "../src/server/mod-stage.ts";
import { createFakeClaude, createFakeDaemon, type FakeClaude, type FakeDaemon } from "./helpers/home-dispatch-fakes.ts";
import { tempDir } from "./temp-root.mjs";

// The setup --off fixtures model a Mac without installed jobs. An unavailable
// launchctl would instead exercise the unverified-removal path.
if (process.platform === "darwin") {
  const previous = process.env.MISSION_LAUNCHCTL_BIN;
  const fake = join(tempDir("setup-launchd-"), "launchctl");
  writeFileSync(fake, '#!/bin/sh\n[ "$1" = print ] && exit 113\nexit 1\n', { mode: 0o700 });
  process.env.MISSION_LAUNCHCTL_BIN = fake;
  test.after(() => {
    if (previous === undefined) delete process.env.MISSION_LAUNCHCTL_BIN;
    else process.env.MISSION_LAUNCHCTL_BIN = previous;
  });
}

/** What setup installs by default: v2. */
const MOD_ID = "mission-controller@mission-control";
const V1_ID = "mission-control@mission-control";

/** A mod build with the layout `npm run build:mod` writes, at a chosen version: the v2 plugin only. */
const PLUGINS = ["mission-controller"] as const;

function writeModBuild(root: string, version: string, bundle = 'fetch("/api/health"); fetch("/dispatch/inbox");', record = true): void {
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  writeFileSync(
    join(root, ".claude-plugin", "marketplace.json"),
    JSON.stringify({ name: "mission-control", owner: { name: "Mission Control" }, plugins: PLUGINS.map((name) => ({ name, source: "./" + name, version })) }),
  );
  for (const name of PLUGINS) {
    mkdirSync(join(root, name, ".claude-plugin"), { recursive: true });
    mkdirSync(join(root, name, "hooks"), { recursive: true });
    writeFileSync(join(root, name, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
    writeFileSync(join(root, name, "hooks", "register.js"), bundle);
    // What `build:mod` records once its source-aware mod-calls check has passed this bundle.
    if (!record) rmSync(join(root, name, "hooks", "mod-calls.json"), { force: true });
    else {
      writeFileSync(join(root, name, "hooks", "mod-calls.json"), JSON.stringify({ checked: true, bundleSha256: createHash("sha256").update(bundle).digest("hex") }));
    }
  }
}

interface Rig {
  home: string;
  state: string;
  source: string;
  claude: FakeClaude;
  daemon: FakeDaemon;
  env: Record<string, string>;
  run: (...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
  /** Runs with extra terminal pieces on the io, as `main.ts` fills them in a terminal. */
  runWith: (extra: Partial<CliIo>, ...argv: string[]) => Promise<{ code: number; out: string; err: string }>;
  cleanup: () => Promise<void>;
}

async function rig(options: { version?: string; flag?: boolean } = {}): Promise<Rig> {
  const home = tempDir("mission-setup-");
  const state = join(home, "state");
  const source = join(home, "built-mod");
  mkdirSync(state, { recursive: true });
  const version = options.version ?? "2.2.0";
  writeModBuild(source, version);
  const claude = createFakeClaude({ stagedVersion: version });
  const daemon = createFakeDaemon({ flag: options.flag ?? true });
  const { port } = await daemon.listen();
  const env: Record<string, string> = {
    HOME: home,
    PATH: "",
    MISSION_HOME: state,
    MISSION_PORT: String(port),
    MISSION_CLAUDE_BIN: claude.path,
    MISSION_MOD_SOURCE: source,
    MISSION_API_TOKEN: "fake-token",
  };
  const runWith = async (extra: Partial<CliIo>, ...argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const io: CliIo = { stdout: (t) => out.push(t), stderr: (t) => err.push(t), env, cwd: home, stdinIsTty: false, ...extra };
    const code = await runCli(argv, io);
    return { code, out: out.join(""), err: err.join("") };
  };
  return {
    home, state, source, claude, daemon, env,
    run: (...argv) => runWith({}, ...argv),
    runWith,
    cleanup: async () => {
      await daemon.close();
      claude.cleanup();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

/** The `claude plugin ...` subcommands the fake saw, as `install`, `marketplace add` and so on. */
/** How a failed setup spells the discovered claude in the commands it prints. */
const bin = (r: Rig): string => shellArg(r.claude.path);

function pluginCalls(claude: FakeClaude): string[] {
  return claude.invocations().filter((i) => i.argv[0] === "plugin").map((i) => (i.argv[1] === "marketplace" ? "marketplace " + i.argv[2] : i.argv[1]!));
}

test("claude detection tries MISSION_CLAUDE_BIN, then PATH, then known places, and accepts only a claude with marketplaces", async () => {
  const viaEnv = createFakeClaude({ version: "2.1.400" });
  const viaPath = createFakeClaude({ version: "2.1.329" });
  const old = createFakeClaude({ marketplaceSupported: false });
  const home = tempDir("mission-detect-");
  try {
    const exec = realExec;
    // The explicit override wins over PATH.
    const first = await findClaude({ env: { MISSION_CLAUDE_BIN: viaEnv.path, PATH: viaPath.dir }, exec });
    assert.equal(first.claude?.path, viaEnv.path);
    assert.equal(first.claude?.source, "MISSION_CLAUDE_BIN");
    assert.equal(first.claude?.version, "2.1.400");

    // Without the override, PATH is searched.
    const second = await findClaude({ env: { PATH: viaPath.dir, HOME: home }, exec });
    assert.equal(second.claude?.path, viaPath.path);
    assert.equal(second.claude?.source, "PATH");

    // A bad override is reported, never silently replaced by what is on PATH.
    const bad = await findClaude({ env: { MISSION_CLAUDE_BIN: join(home, "missing"), PATH: viaPath.dir }, exec });
    assert.equal(bad.claude, null);
    assert.match(bad.rejected.join(" "), /missing/);

    // A claude without `plugin marketplace` is refused with the reason, and the search goes on.
    const skipOld = await findClaude({ env: { PATH: [old.dir, viaPath.dir].join(":"), HOME: home }, exec });
    assert.equal(skipOld.claude?.path, viaPath.path);
    assert.match(skipOld.rejected.join(" "), /no `plugin marketplace`/);

    // A known place under HOME is the last resort.
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    const known = join(home, ".local", "bin", "claude");
    writeFileSync(known, readFileSync(viaEnv.path));
    chmodSync(known, 0o755);
    // The copy reads its state beside itself, so give it its own.
    writeFileSync(join(home, ".local", "bin", "state.json"), readFileSync(join(viaEnv.dir, "state.json")));
    writeFileSync(join(home, ".local", "bin", "invocations.jsonl"), "");
    const third = await findClaude({ env: { PATH: "", HOME: home }, exec });
    assert.equal(third.claude?.path, known);
    assert.equal(third.claude?.source, "known place");

    const none = await findClaude({ env: { PATH: old.dir, HOME: tempDir("mission-empty-") }, exec });
    assert.equal(none.claude, null);
  } finally {
    for (const fake of [viaEnv, viaPath, old]) fake.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("staging publishes by rename: a new inode, no sibling left, and a bad build leaves the old one in place", async () => {
  const dir = tempDir("mission-stage-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    const first = await stageMod({ source, dest });
    assert.equal(first.version, "1.0.0");
    const inodeBefore = statSync(dest).ino;
    const fileBefore = statSync(join(dest, "mission-controller", "hooks", "register.js")).ino;

    writeModBuild(source, "1.1.0", 'fetch("/api/health");');
    const second = await stageMod({ source, dest });
    assert.equal(second.version, "1.1.0");
    assert.notEqual(statSync(dest).ino, inodeBefore, "the published folder is a new inode, never rewritten in place");
    assert.notEqual(statSync(join(dest, "mission-controller", "hooks", "register.js")).ino, fileBefore);
    assert.deepEqual(readdirSync(join(dir, "state")), ["mod"], "no staging or old sibling is left behind");

    rmSync(join(source, "mission-controller", "hooks", "register.js"));
    await assert.rejects(stageMod({ source, dest }), /not a mod build/);
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.1.0");
    assert.deepEqual(readdirSync(join(dir, "state")), ["mod"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup on a clean machine stages and installs the mod, runs the other steps, and skips the stubs", async () => {
  const r = await rig();
  try {
    const result = await r.run("setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.deepEqual(pluginCalls(r.claude).filter((c) => c !== "list" && c !== "validate" && c !== "--help" && c !== "test"), ["marketplace list", "marketplace add", "marketplace list", "install", "marketplace list"]);
    assert.deepEqual(r.claude.state().marketplaces, [join(r.state, "mod")]);
    assert.deepEqual(r.claude.state().plugins.map((p) => [p.id, p.scope, p.enabled, p.version]), [[MOD_ID, "user", true, "2.2.0"]]);
    assert.ok(existsSync(join(r.state, "mod", "mission-controller", ".claude-plugin", "plugin.json")));
    assert.match(result.out, /ok {4}mod: installed the mod mission-controller@mission-control 2\.2\.0 at user scope/);
    assert.match(result.out, /- agents: step not available in this build/);
    assert.match(result.out, /- codex: step not available in this build/);
    assert.match(result.out, /ok {4}doctor: all 18 checks passed/);
    assert.deepEqual(readdirSync(r.state), ["mod"]);
  } finally {
    await r.cleanup();
  }
});

/** The clone routes `mctl setup`'s repositories step talks to, with an empty index, answering as the daemon does with the preview on. */
function offerCloneRoutes(r: Rig, index: string[] = []): void {
  const folder = join(r.home, "code");
  const job = (state: string) => ({
    id: "j1", owner: "acme", name: "widgets", directory: folder, destination: join(folder, "widgets"), state, percent: state === "done" ? 100 : null,
    phaseText: "", trust: "none", trusted: false, trustError: null, error: null, agentConfig: [], startedAt: 1, endedAt: state === "done" ? 2 : null,
  });
  r.daemon.override("GET /api/repos", () => ({ body: index }));
  r.daemon.override("GET /api/repos/clone/config", () => ({ body: { directory: folder, source: "suggested", suggested: { path: folder, source: "fallback" }, indexManagedBy: null } }));
  r.daemon.override("POST /api/repos/clone/resolve", () => ({ body: {
    owner: "acme", name: "widgets", visibility: "public", isFork: false, parent: null, archived: false, diskUsageKb: 100, defaultBranch: "main",
    viewerPermission: "READ", ownedByViewer: false, onDisk: null, destination: { directory: folder, path: join(folder, "widgets"), collision: null, alternative: null },
  } }));
  r.daemon.override("POST /api/repos/clone", () => ({ status: 202, body: { job: job("queued"), joined: false } }));
  r.daemon.override("GET /api/repos/clones", () => ({ body: { jobs: [job("done")] } }));
}

const requested = (r: Rig, method: string, path: string) => r.daemon.requests.filter((q) => q.method === method && q.path === path);

test("mctl setup in a terminal with nothing indexed offers a first clone and runs it with no trust", async () => {
  const r = await rig();
  try {
    offerCloneRoutes(r);
    const asked: string[] = [];
    const answers = ["acme/widgets", "n"];
    const result = await r.runWith({ stdinIsTty: true, ask: async (question) => { asked.push(question); return answers.shift() ?? null; }, sleep: async () => undefined }, "setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(asked[0], "No repository is indexed. Clone one now? Enter owner/name, or press Enter to skip: ");
    assert.match(asked[1]!, /^Trust .*\/code\/widgets for Workflows\?/);
    assert.deepEqual(requested(r, "POST", "/api/repos/clone").map((q) => { const { requestId, ...rest } = q.body as { requestId?: string }; assert.match(String(requestId), /^[A-Za-z0-9._-]{8,100}$/); return rest; }), [{ repository: "acme/widgets", directory: join(r.home, "code"), trust: "none" }]);
    assert.match(result.out, /ok {4}repositories: cloned acme\/widgets to .*\/code\/widgets/);
    assert.equal(requested(r, "POST", "/api/workflows/trust").length, 0, "answering n grants nothing");
    // The step sits right after trust.
    assert.ok(result.out.indexOf("trust:") < result.out.indexOf("repositories:") && result.out.indexOf("repositories:") < result.out.indexOf("skills:"));
  } finally {
    await r.cleanup();
  }
});

test("Ctrl-C during the clone setup offered cancels it through the daemon and the step is skipped, not failed", async () => {
  const r = await rig();
  try {
    offerCloneRoutes(r);
    let fire: () => void = () => undefined;
    let cancelled = false;
    const folder = join(r.home, "code");
    const job = (state: string) => ({
      id: "j1", owner: "acme", name: "widgets", directory: folder, destination: join(folder, "widgets"), state, percent: state === "cloning" ? 30 : null,
      phaseText: "Receiving objects", trust: "none", trusted: false, trustError: null, error: null, agentConfig: [], startedAt: 1, endedAt: state === "cancelled" ? 2 : null,
    });
    r.daemon.override("GET /api/repos/clones", () => {
      // The first poll finds the clone running, and that is when the person presses Ctrl-C.
      if (!cancelled) setTimeout(fire, 0);
      return { body: { jobs: [job(cancelled ? "cancelled" : "cloning")] } };
    });
    r.daemon.override("POST /api/repos/clones/:id/cancel", () => { cancelled = true; return { body: { job: job("cancelled"), cancelled: true } }; });
    const asked: string[] = [];
    const answers = ["acme/widgets", "y"];
    const result = await r.runWith({
      stdinIsTty: true,
      ask: async (question) => { asked.push(question); return answers.shift() ?? null; },
      sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 20))),
      onInterrupt: (handler) => { fire = handler; return () => { fire = () => undefined; }; },
    }, "setup");
    assert.equal(result.code, 0, "a cancelled offer is a skip, so setup still succeeds: " + result.out + result.err);
    assert.deepEqual(requested(r, "POST", "/api/repos/clones/j1/cancel").length, 1);
    assert.match(result.out, /ok {4}repositories: the clone of acme\/widgets was cancelled; clone one with `mctl clone owner\/name`/);
    assert.equal(asked.length, 1, "a cancelled clone is never offered trust");
    assert.equal(requested(r, "POST", "/api/workflows/trust").length, 0);
    assert.match(result.err, /Cancelling and removing the partial clone/);
  } finally {
    await r.cleanup();
  }
});

test("mctl setup without a terminal never asks and never clones, and --off does not run the step", async () => {
  const r = await rig();
  try {
    offerCloneRoutes(r);
    const result = await r.runWith({ ask: async () => { throw new Error("must not ask"); } }, "setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /ok {4}repositories: no repository is indexed; clone one with `mctl clone owner\/name`/);
    assert.equal(requested(r, "POST", "/api/repos/clone").length, 0);

    r.daemon.requests.length = 0;
    const off = await r.runWith({ stdinIsTty: true, ask: async () => { throw new Error("must not ask"); } }, "setup", "--off");
    assert.equal(off.code, 0, off.out + off.err);
    assert.doesNotMatch(off.out, /repositories:/);
    assert.equal(requested(r, "GET", "/api/repos").length, 0);
  } finally {
    await r.cleanup();
  }
});

test("mctl setup with the clone preview off prints and reads nothing for the repositories step", async () => {
  const r = await rig();
  try {
    // The preview off: the clone routes answer 404 with the feature, and the index is never read.
    r.daemon.override("GET /api/repos/clone/config", () => ({ status: 404, body: { error: "This feature is disabled.", feature: "repository-clone" } }));
    r.daemon.override("GET /api/repos", () => ({ body: [] }));
    const result = await r.runWith({ stdinIsTty: true, ask: async () => { throw new Error("must not ask"); } }, "setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.doesNotMatch(result.out, /repositories/);
    assert.equal(requested(r, "GET", "/api/repos").length, 0);
  } finally {
    await r.cleanup();
  }
});

test("a second setup is idempotent: nothing is installed again", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const before = pluginCalls(r.claude).length;
    const again = await r.run("setup");
    assert.equal(again.code, 0, again.out + again.err);
    assert.match(again.out, /the mod mission-controller@mission-control 2\.2\.0 is already installed/);
    const added = pluginCalls(r.claude).slice(before);
    assert.ok(!added.includes("install") && !added.includes("uninstall") && !added.includes("marketplace add"), added.join(","));
  } finally {
    await r.cleanup();
  }
});

test("a stale installed build is reinstalled by uninstall and install, never `plugin update`", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    const result = await r.run("setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /replaced 2\.1\.0 with the mod mission-controller@mission-control 2\.3\.0/);
    const calls = pluginCalls(r.claude);
    assert.ok(calls.indexOf("uninstall") < calls.indexOf("install"));
    assert.ok(!calls.includes("update"));
    assert.equal(r.claude.state().plugins[0]?.version, "2.3.0");
  } finally {
    await r.cleanup();
  }
});

test("a stale v2 beside a v1 is migrated in order: uninstall v1, uninstall the stale v2, install the fresh v2", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    r.claude.setInstalledVersion("2.1.0", V1_ID);
    const result = await r.run("setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /replaced 2\.1\.0 with the mod mission-controller@mission-control 2\.3\.0 at user scope .*; uninstalled mission-control@mission-control/);
    const changes = r.claude.invocations().filter((i) => i.argv[0] === "plugin" && (i.argv[1] === "install" || i.argv[1] === "uninstall")).map((i) => i.argv[1] + " " + i.argv[2]);
    assert.deepEqual(changes, ["uninstall " + V1_ID, "uninstall " + MOD_ID, "install " + MOD_ID]);
    assert.deepEqual(r.claude.state().plugins.map((p) => [p.id, p.version]), [[MOD_ID, "2.3.0"]]);
  } finally {
    await r.cleanup();
  }
});

test("a failure part way through migrating a stale v2 beside a v1 never leaves both installed", async () => {
  for (const failing of ["stale v2 uninstall", "v2 install"] as const) {
    const r = await rig({ version: "2.3.0" });
    try {
      r.claude.setInstalledVersion("2.1.0");
      r.claude.setInstalledVersion("2.1.0", V1_ID);
      if (failing === "stale v2 uninstall") {
        // The first uninstall (v1) works; the second (the stale v2) fails.
        const script = readFileSync(r.claude.path, "utf8");
        const patched = script.replace('fail("uninstall");', 'if (String(argv[2]).startsWith("mission-controller@")) fail("uninstall");');
        assert.notEqual(patched, script);
        writeFileSync(r.claude.path, patched);
        r.claude.update({ failures: { uninstall: { exitCode: 1, stderr: "cannot uninstall stale v2", times: 5 } } });
      } else {
        r.claude.update({ failures: { install: { exitCode: 1, stderr: "install failed", times: 5 } } });
      }
      const result = await r.run("setup");
      assert.equal(result.code, 1, failing + ": " + result.out + result.err);
      const ids = r.claude.state().plugins.map((p) => p.id);
      assert.equal(ids.includes(V1_ID), false, failing + ": v1 was removed before the v2 swap started");
    } finally {
      await r.cleanup();
    }
  }
});

test("staging refuses inconsistent marketplace and plugin versions", async () => {
  const dir = tempDir("mission-stage-versions-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "2.3.0");
    await stageMod({ source, dest });
    writeModBuild(source, "2.4.0");
    const manifest = join(source, ".claude-plugin", "marketplace.json");
    const market = JSON.parse(readFileSync(manifest, "utf8"));
    market.plugins[0].version = "2.3.0";
    writeFileSync(manifest, JSON.stringify(market));
    await assert.rejects(stageMod({ source, dest }), /inconsistent marketplace and plugin versions/);
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "2.3.0");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("staging refuses checkout destinations including symlinks", async () => {
  const dir = tempDir("mission-stage-checkout-");
  try {
    const checkout = join(dir, "checkout");
    mkdirSync(join(checkout, ".git"), { recursive: true });
    writeFileSync(join(checkout, ".git", "HEAD"), "ref: refs/heads/main\n");
    symlinkSync(checkout, join(dir, "link"));
    await assert.rejects(refuseCheckoutDestination(join(dir, "link", "state", "mod")), /inside a checkout/);
    await refuseCheckoutDestination(join(dir, "safe", "mod"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("setup refuses a conflicting registered marketplace before staging or uninstalling", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    // A fresh machine: the refusal happens before anything is staged, so nothing is written.
    r.claude.update({ marketplaces: [join(r.home, "elsewhere")] });
    const fresh = await r.run("setup");
    assert.equal(fresh.code, 1);
    assert.match(fresh.out, /marketplace points to/);
    assert.equal(existsSync(join(r.state, "mod")), false, "nothing was staged");

    // A machine that was set up and then had its marketplace moved: the stale install is not uninstalled,
    // and doctor names the mismatch against the staged mod.
    r.claude.update({ marketplaces: [] });
    assert.equal((await r.run("setup")).code, 0);
    r.claude.setInstalledVersion("2.1.0");
    r.claude.update({ marketplaces: [join(r.home, "elsewhere")] });
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /marketplace points to/);
    assert.ok(!pluginCalls(r.claude).includes("uninstall"));
    assert.match((await r.run("doctor")).out, /FAIL {2}mod-current: the registered marketplace source/);
  } finally { await r.cleanup(); }
});

test("setup retries an interrupted plugin install", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    r.claude.update({ failures: { install: { exitCode: 1, stderr: "temporary failure", times: 1 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(pluginCalls(r.claude).filter((call) => call === "install").length, 2);
  } finally { await r.cleanup(); }
});

test("a reinstall that fails twice prints the cause and both recovery commands, still runs the other steps, and exits 1", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    r.claude.update({ failures: { install: { exitCode: 1, stderr: "marketplace unreachable", times: 5 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod: `claude plugin install` failed: marketplace unreachable/);
    assert.ok(result.out.includes(bin(r) + " plugin marketplace add " + join(r.state, "mod")));
    assert.ok(result.out.includes(bin(r) + " plugin install " + MOD_ID + " --scope user"));
    // The steps after the failed one still ran.
    assert.match(result.out, /- codex: step not available in this build/);
    assert.match(result.out, /FAIL {2}doctor: /);
    assert.match(result.err, /1 step failed|2 steps failed/);
  } finally {
    await r.cleanup();
  }
});

test("setup with no claude installs nothing, finishes the other steps and exits 1", async () => {
  const r = await rig();
  try {
    r.env.MISSION_CLAUDE_BIN = join(r.home, "no-such-claude");
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod: the claude CLI was not found/);
    assert.match(result.out, /ok {4}daemon: /);
    assert.equal(existsSync(join(r.state, "mod")), false, "nothing is staged without a claude to install it");
  } finally {
    await r.cleanup();
  }
});

test("doctor passes on an installed machine and changes nothing", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const calls = r.claude.invocations().length;
    const files = readdirSync(r.state);
    const result = await r.run("doctor");
    assert.equal(result.code, 0, result.out + result.err);
    for (const name of ["claude", "daemon", "flag", "token", "mod-enabled", "mod-current", "mod-calls"]) assert.match(result.out, new RegExp("ok {4}" + name + ": "));
    const added = r.claude.invocations().slice(calls).filter((i) => i.argv[0] === "plugin").map((i) => i.argv.slice(1).join(" "));
    assert.ok(added.every((c) => c === "list --json" || c.startsWith("validate ") || c === "--help" || c === "test" || c === "marketplace list --json"), added.join(","));
    assert.deepEqual(readdirSync(r.state), files);
  } finally {
    await r.cleanup();
  }
});

test("setup enables the preview and setup --off disables it without uninstalling", async () => {
  const r = await rig({ flag: false });
  try {
    const setup = await r.run("setup");
    assert.equal(setup.code, 0, setup.out + setup.err);
    assert.equal((await r.run("doctor")).code, 0);
    const before = pluginCalls(r.claude).length;
    const off = await r.run("setup", "--off");
    assert.equal(off.code, 0, off.out + off.err);
    assert.match(off.out, /flag is off/);
    assert.equal(pluginCalls(r.claude).length, before);
    assert.equal((await r.run("doctor")).code, 1);
  } finally { await r.cleanup(); }
});

test("setup turns on headless-mode alone, and --off turns it off", async () => {
  const r = await rig({ flag: false });
  const writes = () => r.daemon.requests
    .filter((q) => q.method === "PUT" && q.path === "/api/feature-flags")
    .map((q) => `${(q.body as { id: string }).id}=${(q.body as { enabled: boolean }).enabled}`);
  try {
    const setup = await r.run("setup");
    assert.equal(setup.code, 0, setup.out + setup.err);
    assert.match(setup.out, /ok {4}flag: the headless-mode preview flag is on/);
    assert.deepEqual(writes(), ["headless-mode=true"], "the launcher and shortcuts have no flag of their own");
    // The flag step calls the daemon the way every other mctl command does.
    const all = r.daemon.requests.filter((q) => q.method === "PUT" && q.path === "/api/feature-flags");
    assert.ok(all.length > 0 && all.every((q) => q.headers["x-harness-surface"] === "cli"), "the flag step sends the CLI surface header");
    // Already on: a second run reads it and writes nothing.
    assert.equal((await r.run("setup")).code, 0);
    assert.deepEqual(writes(), ["headless-mode=true"]);
    const off = await r.run("setup", "--off");
    assert.match(off.out, /the headless-mode preview flag is off/);
    assert.deepEqual(writes(), ["headless-mode=true", "headless-mode=false"]);
  } finally { await r.cleanup(); }
});

test("setup reports an unauthorized preview flag change", async () => {
  const r = await rig({ flag: false });
  try {
    r.env.MISSION_API_TOKEN = "wrong-token";
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}flag: could not change the headless-mode preview flag: HTTP 401/);
    assert.equal((await r.run("doctor")).code, 1);
  } finally { await r.cleanup(); }
});

test("doctor and setup report enabled plugin load errors", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.update({ plugins: [{ id: MOD_ID, version: "2.3.0", scope: "user", enabled: true, errors: ["hook failed"] }] });
    for (const command of ["doctor", "setup"] as const) {
      const result = await r.run(command);
      assert.equal(result.code, 1, result.out + result.err);
      assert.match(result.out, /FAIL {2}mod-enabled: .*failed to load: hook failed/);
    }
    r.claude.update({ plugins: [{ id: MOD_ID, version: "2.3.0", scope: "user", enabled: true, errors: [] }] });
    assert.equal((await r.run("doctor")).code, 0);
  } finally { await r.cleanup(); }
});

test("doctor names each failing check with its fix and exits 1", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    // Nothing installed yet: mod-enabled and mod-current cannot pass; the daemon is reachable.
    const fresh = await r.run("doctor");
    assert.equal(fresh.code, 1);
    assert.match(fresh.out, /FAIL {2}mod-enabled: mission-controller@mission-control is not installed\n {8}fix: Run `mctl setup`/);
    assert.match(fresh.out, /FAIL {2}mod-calls: no mod bundle/);

    assert.equal((await r.run("setup")).code, 0);

    // Stale: the staged build moved on.
    r.claude.setInstalledVersion("2.1.0");
    const stale = await r.run("doctor");
    assert.equal(stale.code, 1);
    assert.match(stale.out, /FAIL {2}mod-current: the installed mod is 2\.1\.0 but the staged build is 2\.3\.0/);
    assert.ok(
      stale.out.includes("fix: Run `mctl setup`, or by hand: " + bin(r) + " plugin uninstall " + MOD_ID + " --scope user && " + bin(r) + " plugin marketplace add "),
      "the by-hand fix for a stale mod starts with the uninstall",
    );
    assert.ok(stale.out.includes("&& " + bin(r) + " plugin install " + MOD_ID + " --scope user"));

    // Disabled.
    r.claude.update({ plugins: [{ id: MOD_ID, version: "2.3.0", scope: "user", enabled: false }] });
    assert.match((await r.run("doctor")).out, /FAIL {2}mod-enabled: .* disabled at user scope/);

    // Flag off: the daemon is up but does not advertise the routes.
    r.claude.setInstalledVersion("2.3.0");
    r.daemon.setFlag(false);
    const off = await r.run("doctor");
    assert.equal(off.code, 1);
    assert.match(off.out, /ok {4}daemon: /);
    assert.match(off.out, /FAIL {2}flag: the headless-mode preview flag is off/);

    // Daemon down.
    r.daemon.setDown(true);
    const down = await r.run("doctor");
    assert.match(down.out, /FAIL {2}daemon: no Mission Control daemon answered/);
    assert.match(down.out, /FAIL {2}flag: the flag cannot be read/);
  } finally {
    await r.cleanup();
  }
});

test("doctor fails the token check when the daemon refuses the token the mod would send", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const good = await r.run("doctor");
    assert.match(good.out, /ok {4}token: the daemon accepts the token the mod sends/);
    assert.ok(
      r.daemon.requests.some((q) => q.path === "/dispatch/inbox" && q.headers["x-harness-token"] === "fake-token" && q.query.repo === "*"),
      "the check asks a token-checked route with the token the mod reads",
    );

    // A token from another state directory: health still answers, so every other check passes.
    r.env.MISSION_API_TOKEN = "stale-token";
    const refused = await r.run("doctor");
    assert.equal(refused.code, 1);
    assert.match(refused.out, /FAIL {2}token: the daemon refused the token in MISSION_API_TOKEN\n {8}fix: Unset MISSION_API_TOKEN, or set it to the token the running Mission Control uses/);
    assert.match(refused.err, /1 of 18 checks failed/);

    // No token anywhere: named by the file the mod would read.
    delete r.env.MISSION_API_TOKEN;
    const missing = await r.run("doctor");
    assert.ok(missing.out.includes("FAIL  token: no daemon token in " + join(r.state, "token")), missing.out);

    // A token file override outranks the state directory, so MISSION_HOME is not the fix.
    const stale = join(r.state, "stale-token-file");
    writeFileSync(stale, "stale-token\n");
    r.env.MISSION_API_TOKEN_FILE = stale;
    const staleFile = await r.run("doctor");
    assert.match(staleFile.out, /FAIL {2}token: the daemon refused the token in .*stale-token-file[^\n]*\n {8}fix: Unset MISSION_API_TOKEN_FILE/);
    r.env.MISSION_API_TOKEN_FILE = join(r.state, "no-such-token-file");
    const unreadable = await r.run("doctor");
    assert.match(unreadable.out, /FAIL {2}token: no daemon token in [^\n]*\n {8}fix: Unset MISSION_API_TOKEN_FILE/);
    delete r.env.MISSION_API_TOKEN_FILE;

    // Flag off: the check cannot run, and says which checks to fix first.
    r.env.MISSION_API_TOKEN = "fake-token";
    r.daemon.setFlag(false);
    assert.match((await r.run("doctor")).out, /FAIL {2}token: cannot be checked until the daemon answers with the flag on\n {8}fix: Fix the daemon and flag checks first\./);
  } finally {
    await r.cleanup();
  }
});

test("a token file that cannot be read is a failed token row, not a crash", async () => {
  const r = await rig();
  try {
    // The token path is a directory: reading it fails with EISDIR, which must not stop doctor.
    mkdirSync(join(r.state, "token"));
    delete r.env.MISSION_API_TOKEN;
    const result = await r.run("doctor");
    assert.ok(result.out.includes("FAIL  token: no daemon token in " + join(r.state, "token")), result.out);
    assert.match(result.out, /ok {4}daemon: /, "the other checks still print");
    assert.match(result.out, /foreman-launch-agent/, "doctor runs to its last check");
  } finally {
    await r.cleanup();
  }
});

test("the token check says it could not check, and why, when the daemon does not answer it with a yes or a 401", async () => {
  const r = await rig();
  try {
    const health: unknown = await (await fetch(`http://127.0.0.1:${r.env.MISSION_PORT}/api/health`)).json();
    const check = (fetchImpl: ReturnType<typeof resolveDeps>["fetch"]) =>
      checkToken(health, resolveDeps({ env: r.env, fetch: fetchImpl, stateDir: r.state, modSource: r.source, home: r.home }));
    const reply = (status: number) => async () => new Response("{}", { status });

    // The request fails outright: the error text is the reason, and the fix is to try again.
    const refused = await check(async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:1"); });
    assert.equal(refused.status, "fail");
    assert.equal(refused.message, "the token could not be checked (connect ECONNREFUSED 127.0.0.1:1)");
    assert.equal(refused.fix, "Run `mctl doctor` again once Mission Control answers.");

    // No answer in time reads as a timeout, not as the raw abort error.
    const timedOut = await check(async () => { throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" }); });
    assert.equal(timedOut.status, "fail");
    assert.equal(timedOut.message, "the token could not be checked (no answer within 3 s)");

    // Any status other than 2xx or 401 is neither a pass nor a refused token.
    const broken = await check(reply(500));
    assert.equal(broken.status, "fail");
    assert.equal(broken.message, "the token could not be checked (HTTP 500)");
    assert.equal(broken.fix, "Run `mctl doctor` again; if it repeats, restart Mission Control.");
    assert.match((await check(reply(404))).message, /HTTP 404/);

    // The two answers that do decide it.
    assert.equal((await check(reply(200))).status, "ok");
    assert.match((await check(reply(401))).message, /the daemon refused the token in MISSION_API_TOKEN/);
  } finally {
    await r.cleanup();
  }
});

/** Replaces the staged mod's bundle and its build-time record, as a hand edit or an older build would. */
function restage(r: Rig, bundle: string, record: boolean | "other"): void {
  const hooks = join(r.state, "mod", "mission-controller", "hooks");
  writeFileSync(join(hooks, "register.js"), bundle);
  const sha = createHash("sha256").update(record === "other" ? "something else" : bundle).digest("hex");
  if (record) writeFileSync(join(hooks, "mod-calls.json"), JSON.stringify({ checked: true, bundleSha256: sha }));
  else rmSync(join(hooks, "mod-calls.json"), { force: true });
}

test("mod-calls fails on a staged bundle that reaches a daemon path outside the allowlist", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    restage(r, 'fetch("/api/health"); fetch("/api/sessions");', true);
    const result = await r.run("doctor");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod-calls: the staged mod calls daemon paths that are not allowed: \/api\/sessions/);
    assert.deepEqual(calledPaths('a("/api/health?x=1") + `/dispatch/inbox` + "/other"'), ["/api/health?x=1", "/dispatch/inbox"]);
  } finally {
    await r.cleanup();
  }
});

test("setup and doctor take no unknown arguments", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup", "--frobnicate")).code, 2);
    assert.equal((await r.run("doctor", "--frobnicate")).code, 2);
    // `--live` is accepted; nothing is installed in this rig, so the run itself reports failures.
    assert.equal((await r.run("doctor", "--live")).code, 1);
  } finally {
    await r.cleanup();
  }
});

test("a swap that fails after the old mod is moved aside puts the old mod back and leaves no sibling", async () => {
  const dir = tempDir("mission-stage-swap-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    writeModBuild(source, "1.1.0");
    let calls = 0;
    // The first rename moves the old mod aside; the second would publish the new one and fails.
    const failing: typeof rename = async (from, to) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      return rename(from, to);
    };
    await assert.rejects(stageMod({ source, dest, rename: failing }), /disk full/);
    assert.equal(calls >= 3, true, "the old mod was renamed back after the failed publish");
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0");
    assert.deepEqual(readdirSync(join(dir, "state")), ["mod"], "no staging or old sibling is left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a marketplace add that fails stops before any install and prints both recovery commands", async () => {
  const r = await rig();
  try {
    r.claude.update({ failures: { "marketplace add": { exitCode: 1, stderr: "cannot read marketplace", times: 5 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod: `claude plugin marketplace add` failed: cannot read marketplace/);
    assert.ok(result.out.includes(bin(r) + " plugin install " + MOD_ID + " --scope user"));
    assert.ok(!pluginCalls(r.claude).includes("install"));
    assert.deepEqual(r.claude.state().plugins, []);
  } finally {
    await r.cleanup();
  }
});

test("a marketplace that is already added is not a failure", async () => {
  const r = await rig();
  try {
    r.claude.update({ marketplaces: [join(r.state, "mod")], failures: { "marketplace add": { exitCode: 1, stderr: "marketplace already added", times: 5 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.equal(r.claude.state().plugins[0]?.version, "2.2.0");
  } finally {
    await r.cleanup();
  }
});

test("a stale build whose uninstall fails stays installed, nothing is installed over it, and setup exits 1", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    r.claude.update({ failures: { uninstall: { exitCode: 1, stderr: "plugin is in use", times: 5 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod: `claude plugin uninstall` failed: plugin is in use/);
    assert.ok(result.out.includes(bin(r) + " plugin marketplace add " + join(r.state, "mod")));
    assert.ok(!pluginCalls(r.claude).includes("install"));
    assert.deepEqual(r.claude.state().plugins.map((p) => p.version), ["2.1.0"]);
  } finally {
    await r.cleanup();
  }
});

test("an install that exits 0 but lists the wrong version, or the wrong scope, is reported as a failure", async () => {
  // Wrong version: the fake records 9.9.9 for the install, not the staged 2.3.0.
  const wrongVersion = await rig({ version: "2.3.0" });
  try {
    wrongVersion.claude.update({ stagedVersion: "9.9.9" });
    const result = await wrongVersion.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod: the install finished but `claude plugin list` shows version 9\.9\.9 instead of the staged 2\.3\.0/);
    assert.ok(result.out.includes(bin(wrongVersion) + " plugin install " + MOD_ID + " --scope user"));
  } finally {
    await wrongVersion.cleanup();
  }

  // Wrong scope: the listing after the install says the plugin is at project scope.
  const wrongScope = await rig();
  try {
    let installed = false;
    const result = await runModStep({
      live: false,
      deps: {
        env: wrongScope.env,
        exec: async (file, args, options) => {
          const real = await realExec(file, args, options);
          if (args[1] === "install") installed = true;
          if (installed && args[1] === "list") {
            const rows = JSON.parse(real.stdout) as { scope: string }[];
            return { ...real, stdout: JSON.stringify(rows.map((row) => ({ ...row, scope: "project" }))) };
          }
          return real;
        },
      },
    });
    assert.equal(result.status, "failed");
    assert.match(result.message, /shows project scope instead of user scope/);
  } finally {
    await wrongScope.cleanup();
  }
});

test("doctor fails mod-calls, with the fix, when `claude plugin validate` refuses the staged mod", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.update({ failures: { validate: { exitCode: 1, stderr: "plugin.json: unknown field", times: 5 } } });
    const result = await r.run("doctor");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod-calls: `claude plugin validate` refused the staged mod: plugin\.json: unknown field\n {8}fix: Rebuild with `npm run build`, then run `mctl setup`\./);
    assert.match(result.out, /ok {4}mod-enabled: /, "the other checks still report");
  } finally {
    await r.cleanup();
  }
});

test("a plugin listing that fails is reported by setup (with no install commands) and by doctor, both exit 1", async () => {
  const r = await rig();
  try {
    r.claude.update({ failures: { list: { exitCode: 1, stderr: "settings.json is unreadable", times: 20 } } });
    const setup = await r.run("setup");
    assert.equal(setup.code, 1);
    assert.match(setup.out, /FAIL {2}mod: `claude plugin list` failed: settings\.json is unreadable/);
    assert.ok(!setup.out.includes(" plugin install "), "no by-hand install route while v1 may be installed");
    assert.ok(!pluginCalls(r.claude).includes("install"), "nothing is installed on an unreadable listing");
    const doctor = await r.run("doctor");
    assert.equal(doctor.code, 1);
    assert.match(doctor.out, /FAIL {2}mod-enabled: `claude plugin list` failed: settings\.json is unreadable\n {8}fix: Run `mctl setup`\./);
  } finally {
    await r.cleanup();
  }
});

test("a plugin listing that is not JSON is reported by setup and by doctor", async () => {
  const r = await rig();
  try {
    const garbled = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      const real = await realExec(file, args, options);
      return args[1] === "list" ? { ...real, stdout: "Installed plugins:\n  mission-control" } : real;
    };
    const deps = { env: r.env, exec: garbled };
    const setup = await runModStep({ live: false, deps });
    assert.equal(setup.status, "failed");
    assert.match(setup.message, /`claude plugin list --json` printed something that is not JSON/);
    assert.ok(!setup.message.includes(" plugin install "), "no by-hand install route while v1 may be installed");
    const doctor = await runDoctorStep({ live: false, deps });
    assert.equal(doctor.status, "failed");
    const check = doctor.checks!.find((c) => c.name === "mod-enabled")!;
    assert.equal(check.status, "fail");
    assert.match(check.message, /not JSON/);
    assert.equal(check.fix, "Run `mctl setup`.");
  } finally {
    await r.cleanup();
  }
});

test("a build whose plugin.json has no usable version is refused before anything is replaced", async () => {
  const dir = tempDir("mission-stage-version-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    const pluginJson = join(source, "mission-controller", ".claude-plugin", "plugin.json");
    for (const [contents, reason] of [
      [JSON.stringify({ name: "mission-control" }), /no version/],
      [JSON.stringify({ name: "mission-control", version: "" }), /no version/],
      ["{ not json", /not valid JSON/],
    ] as const) {
      writeFileSync(pluginJson, contents);
      await assert.rejects(stageMod({ source, dest }), reason);
      assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0", "the working mod is still published");
      assert.deepEqual(readdirSync(join(dir, "state")), ["mod"], "no staging or old sibling is left behind");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a plugin listing entry without its scope or enabled state is a failure, never readiness", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    for (const drop of ["scope", "enabled"]) {
      const trimmed = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
        const real = await realExec(file, args, options);
        if (args[1] !== "list") return real;
        const rows = JSON.parse(real.stdout) as Record<string, unknown>[];
        return { ...real, stdout: JSON.stringify(rows.map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => k !== drop)))) };
      };
      const deps = { env: r.env, exec: trimmed };
      const setup = await runModStep({ live: false, deps });
      assert.equal(setup.status, "failed", "setup does not skip the install on an incomplete listing (" + drop + ")");
      assert.match(setup.message, /without its version, scope or enabled state/);
      const doctor = await runDoctorStep({ live: false, deps });
      const check = doctor.checks!.find((c) => c.name === "mod-enabled")!;
      assert.equal(check.status, "fail");
      assert.match(check.message, /without its version, scope or enabled state/);
    }
  } finally {
    await r.cleanup();
  }
});

test("mod-calls fails closed when the staged bundle is not the one the build checked, or has no record", async () => {
  // A route built at run time leaves no literal for the scan to see; only the build's record can vouch for the bundle.
  const constructed = 'const p = ["/", "api", "/", "sessions"].join(""); fetch(p); fetch("/api/health");';
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    // No record at all (an older build, or one made without the check).
    restage(r, constructed, false);
    assert.match((await r.run("doctor")).out, /FAIL {2}mod-calls: the staged mod has no build-time mod-calls record, so its daemon calls cannot be established/);
    // A record for a different bundle (the bundle was edited after the check).
    restage(r, constructed, "other");
    const doctor = await r.run("doctor");
    assert.equal(doctor.code, 1);
    assert.match(doctor.out, /FAIL {2}mod-calls: the staged bundle is not the one the build checked, so its daemon calls cannot be established/);
    assert.match(doctor.out, /fix: Rebuild with `npm run build`, then run `mctl setup`\./);
  } finally {
    await r.cleanup();
  }
});

test("a build that setup's own checks reject never replaces the working mod or its installation", async () => {
  const constructed = 'const p = ["/", "api", "/", "sessions"].join(""); fetch(p);';
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const stagedBundle = join(r.state, "mod", "mission-controller", "hooks", "register.js");
    const working = readFileSync(stagedBundle, "utf8");
    const calls = pluginCalls(r.claude).length;
    const refuse = async (why: string, pattern: RegExp, prepare: () => void) => {
      prepare();
      const result = await r.run("setup");
      assert.equal(result.code, 1, why);
      assert.match(result.out, /FAIL {2}mod: could not stage the mod; the mod already installed was left as it was: /);
      assert.match(result.out, pattern, why);
      assert.equal(readFileSync(stagedBundle, "utf8"), working, why + ": the published mod is untouched");
      assert.deepEqual(readdirSync(r.state), ["mod"], why + ": no staging sibling");
      const added = pluginCalls(r.claude).slice(calls).filter((c) => c === "install" || c === "uninstall" || c === "marketplace add");
      assert.deepEqual(added, [], why + ": the installation is untouched");
      assert.equal(r.claude.state().plugins[0]?.version, "2.2.0");
    };
    // 1. A bundle with no build-time record.
    await refuse("no record", /no build-time mod-calls record/, () => writeModBuild(r.source, "2.9.0", constructed, false));
    // 2. A bundle that calls a route outside the allowlist.
    await refuse("disallowed route", /not allowed: \/api\/sessions/, () => writeModBuild(r.source, "2.9.0", 'fetch("/api/sessions");'));
    // 3. A bundle `claude plugin validate` refuses.
    await refuse("validate refused", /refused the staged mod: bad manifest/, () => {
      writeModBuild(r.source, "2.9.0");
      r.claude.update({ failures: { validate: { exitCode: 1, stderr: "bad manifest", times: 1 } } });
    });
  } finally {
    await r.cleanup();
  }
});

// Removal is made to fail by a read-only folder, which root ignores; the test also proves it failed.
test("a failed cleanup of the staging copy does not stop the old mod being put back", { skip: process.getuid?.() === 0 }, async () => {
  const dir = tempDir("mission-stage-cleanup-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    writeModBuild(source, "1.1.0");
    let calls = 0;
    // Publishing fails, and so does everything that would tidy up after it, until the old mod is back.
    const failing: typeof rename = async (from, to) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      return rename(from, to);
    };
    // Make the staging copy impossible to remove: a read-only directory inside it.
    const blocked: typeof cp = async (from, to, opts) => {
      await cp(from, to, opts);
      const { chmodSync } = await import("node:fs");
      chmodSync(join(String(to), "mission-controller", "hooks"), 0o500);
    };
    await assert.rejects(stageMod({ source, dest, rename: failing, copy: blocked }), /disk full/);
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0", "the old mod is back");
    // The precondition: cleanup really failed, so the staging copy is still there.
    const leftovers = readdirSync(join(dir, "state")).filter((name) => name.includes(".staging-"));
    assert.equal(leftovers.length, 1, "the staging copy could not be removed, so the restore ran despite a failed cleanup");
    for (const name of leftovers) chmodSync(join(dir, "state", name, "mission-controller", "hooks"), 0o700);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a build that is invalid once copied is refused before the swap, and the old mod stays published", async () => {
  const dir = tempDir("mission-stage-copy-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    writeModBuild(source, "1.1.0");
    // The source changed while it was copied: the copy's plugin.json is not what was read before.
    const racing: typeof cp = async (from, to, opts) => {
      await cp(from, to, opts);
      writeFileSync(join(String(to), "mission-controller", ".claude-plugin", "plugin.json"), "{ truncated");
    };
    await assert.rejects(stageMod({ source, dest, copy: racing }), /not valid JSON/);
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0");
    assert.deepEqual(readdirSync(join(dir, "state")), ["mod"], "no staging or old sibling is left behind");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("when publishing fails and putting the old mod back fails too, both errors and the old build's location are reported", async () => {
  const dir = tempDir("mission-stage-restore-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    writeModBuild(source, "1.1.0");
    let calls = 0;
    const failing: typeof rename = async (from, to) => {
      calls += 1;
      if (calls === 2) throw new Error("disk full");
      if (calls === 3) throw new Error("permission denied");
      return rename(from, to);
    };
    await assert.rejects(stageMod({ source, dest, rename: failing }), (error: Error) => {
      assert.match(error.message, /publishing the new mod failed \(disk full\)/);
      assert.match(error.message, /putting the previous mod back failed too \(permission denied\)/);
      const old = readdirSync(join(dir, "state")).find((name) => name.startsWith("mod.old-"))!;
      assert.ok(old, "the previous build is kept");
      assert.ok(error.message.includes(join(dir, "state", old)), "its location is named");
      assert.ok(error.message.includes("moved back to " + dest));
      assert.equal(JSON.parse(readFileSync(join(dir, "state", old, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0");
      return true;
    });
    assert.equal(existsSync(dest), false);
    assert.equal(readdirSync(join(dir, "state")).some((n) => n.includes("staging")), false, "the staging copy is removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recovery commands quote a state directory with spaces or shell characters", async () => {
  assert.equal(shellArg("/Users/a/.mission-control/mod"), "/Users/a/.mission-control/mod");
  assert.equal(shellArg("/Users/a b/state"), "'/Users/a b/state'");
  assert.equal(shellArg("/tmp/x; rm -rf ~"), "'/tmp/x; rm -rf ~'");
  assert.equal(shellArg("/tmp/it's $HOME"), "'/tmp/it'\\''s $HOME'");
  assert.deepEqual(recoveryCommands("/Users/a b"), ["claude plugin marketplace add '/Users/a b/mod'", "claude plugin install " + MOD_ID + " --scope user"]);

  // And in what a failed setup prints, for a real state directory with a space and a quote in it.
  const r = await rig();
  try {
    const odd = join(r.home, "my state's dir");
    mkdirSync(odd, { recursive: true });
    r.env.MISSION_HOME = odd;
    r.claude.update({ failures: { install: { exitCode: 1, stderr: "nope", times: 5 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.ok(result.out.includes("  " + bin(r) + " plugin marketplace add " + shellArg(join(odd, "mod"))));
    assert.ok(result.out.includes("'\\''"), "the embedded quote is escaped");
  } finally {
    await r.cleanup();
  }
});

test("with HOME unset in the environment, the known places under the resolved home are still searched", async () => {
  const fake = createFakeClaude({ version: "2.1.400" });
  const home = tempDir("mission-detect-home-");
  try {
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    for (const name of ["claude", "state.json"]) writeFileSync(join(home, ".local", "bin", name), readFileSync(join(name === "claude" ? fake.path : join(fake.dir, name))));
    chmodSync(join(home, ".local", "bin", "claude"), 0o755);
    writeFileSync(join(home, ".local", "bin", "invocations.jsonl"), "");
    // `env` has no HOME and a restricted PATH; the dependency layer resolved the home separately.
    const found = await findClaude({ env: { PATH: "/nonexistent" }, exec: realExec, home });
    assert.equal(found.claude?.path, join(home, ".local", "bin", "claude"));
    assert.equal(found.claude?.source, "known place");
    assert.equal((await findClaude({ env: { PATH: "/nonexistent" }, exec: realExec, executable: () => false })).claude, null, "without a home there is nowhere to look");
  } finally {
    fake.cleanup();
    rmSync(home, { recursive: true, force: true });
  }
});

test("a project-scope entry listed before the user-scope one is neither mistaken for it nor uninstalled", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    assert.equal((await r.run("setup")).code, 0);
    const projectFirst = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      const real = await realExec(file, args, options);
      if (args[1] !== "list") return real;
      const rows = JSON.parse(real.stdout) as Record<string, unknown>[];
      return { ...real, stdout: JSON.stringify([{ ...rows[0], scope: "project", version: "1.0.0" }, ...rows]) };
    };
    const deps = { env: r.env, exec: projectFirst };
    const before = pluginCalls(r.claude).length;
    // The current user-scope install is found behind the project entry, so setup does nothing.
    const again = await runModStep({ live: false, deps });
    assert.equal(again.status, "ok", again.message);
    assert.match(again.message, /already installed/);
    const doctor = await runDoctorStep({ live: false, deps });
    assert.equal(doctor.checks!.find((c) => c.name === "mod-enabled")!.status, "ok");
    assert.equal(doctor.checks!.find((c) => c.name === "mod-current")!.status, "ok");
    assert.ok(!pluginCalls(r.claude).slice(before).some((c) => c === "uninstall" || c === "install"));

    // A stale user-scope install is replaced at user scope only, never at the project entry's scope.
    r.claude.setInstalledVersion("2.1.0");
    const stale = await runModStep({ live: false, deps });
    assert.equal(stale.status, "ok", stale.message);
    const uninstalls = r.claude.invocations().filter((i) => i.argv[1] === "uninstall").map((i) => i.argv.slice(2));
    assert.deepEqual(uninstalls.at(-1), [MOD_ID, "--scope", "user"]);

    // With only a project-scope entry, nothing is uninstalled and the user-scope install is added.
    r.claude.update({ plugins: [{ id: MOD_ID, version: "2.3.0", scope: "project", enabled: true }] });
    const uninstallsBefore = r.claude.invocations().filter((i) => i.argv[1] === "uninstall").length;
    const onlyProject = await runModStep({ live: false, deps: { env: r.env } });
    assert.equal(onlyProject.status, "ok", onlyProject.message);
    assert.equal(r.claude.invocations().filter((i) => i.argv[1] === "uninstall").length, uninstallsBefore);
    assert.ok(r.claude.invocations().some((i) => i.argv[1] === "install"));
  } finally {
    await r.cleanup();
  }
});

test("mod-calls does not pass when plugin validation could not be run for want of a usable claude", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.env.MISSION_CLAUDE_BIN = join(r.home, "no-such-claude");
    const result = await r.run("doctor");
    assert.equal(result.code, 1);
    assert.match(result.out, /FAIL {2}mod-calls: `claude plugin validate` could not be run because no usable claude was found, so the staged mod was not validated\n {8}fix: Fix the claude check first/);
    assert.match(result.out, /FAIL {2}claude: /, "the other failed checks still report on their own");
    assert.match(result.out, /ok {4}daemon: /);
  } finally {
    await r.cleanup();
  }
});

test("a marketplace add that fails for a reason that merely contains the word already is a failure", async () => {
  for (const stderr of ["marketplace directory already locked by another process", "path already exists but is not readable", "Marketplace 'x' already exists but its manifest is invalid"]) {
    const r = await rig();
    try {
      r.claude.update({ failures: { "marketplace add": { exitCode: 1, stderr, times: 5 } } });
      const result = await r.run("setup");
      assert.equal(result.code, 1, stderr);
      assert.ok(result.out.includes("`claude plugin marketplace add` failed: " + stderr), stderr);
      assert.ok(!pluginCalls(r.claude).includes("install"), "nothing is installed against a marketplace that was never added");
    } finally {
      await r.cleanup();
    }
  }
  for (const stderr of ["Marketplace 'mission-control' already exists", "marketplace already added", "already registered"]) {
    const r = await rig();
    try {
      r.claude.update({ marketplaces: [join(r.state, "mod")], failures: { "marketplace add": { exitCode: 1, stderr, times: 5 } } });
      assert.equal((await r.run("setup")).code, 0, stderr);
    } finally {
      await r.cleanup();
    }
  }
});

test("the daemon check says what actually happened: refused, timed out, an error status, not JSON, or someone else", async () => {
  const withFetch = (fetchImpl: ReturnType<typeof resolveDeps>["fetch"]) => resolveDeps({ env: { MISSION_PORT: "7317" }, fetch: fetchImpl, stateDir: "/x", modSource: "/x", home: "/x" });
  const reading = async (fetchImpl: ReturnType<typeof resolveDeps>["fetch"]) => {
    const deps = withFetch(fetchImpl);
    return checkDaemon(await fetchHealth(deps), deps);
  };
  const refused = await reading(async () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ECONNREFUSED" }) }); });
  assert.match(refused.message, /no Mission Control daemon answered at .*\(ECONNREFUSED\)/);
  assert.match(refused.fix!, /^Start Mission Control/);

  const slow = await reading(async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); });
  assert.match(slow.message, /did not give a usable answer \(no answer within 3 s\)/);
  assert.doesNotMatch(slow.fix!, /^Start Mission Control/, "a daemon that is running is not told to start");
  assert.match(slow.fix!, /busy or stuck/);

  const broken = await reading(async () => ({ ok: false, status: 500, json: async () => ({}) }));
  assert.match(broken.message, /\(HTTP 500\)/);
  const stalledBody = await reading(async () => ({ ok: true, status: 200, json: async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); } }));
  assert.match(stalledBody.message, /did not give a usable answer \(the reply did not finish within 3 s\)/, "a stalled body is a timeout, not bad JSON");
  assert.match(stalledBody.fix!, /busy or stuck/);
  const garbled = await reading(async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError("Unexpected token"); } }));
  assert.match(garbled.message, /\(the reply was not JSON\)/);
  const other = await reading(async () => ({ ok: true, status: 200, json: async () => ({ service: "something-else" }) }));
  assert.match(other.message, /answered, but not as Mission Control/);
  assert.match(other.fix!, /MISSION_PORT/);
  const fine = await reading(async () => ({ ok: true, status: 200, json: async () => ({ service: "mission-control" }) }));
  assert.equal(fine.status, "ok");
});

test("recovery commands name the discovered claude, and one setup run reads the daemon once", async () => {
  const r = await rig();
  try {
    r.claude.update({ failures: { install: { exitCode: 1, stderr: "nope", times: 5 } } });
    const result = await r.run("setup");
    assert.ok(result.out.includes(r.claude.path + " plugin marketplace add "), "the commands use the claude that was found, not a bare `claude`");
    assert.ok(result.out.includes(r.claude.path + " plugin install " + MOD_ID + " --scope user"));
    assert.equal(r.daemon.requests.filter((q) => q.path === "/api/health").length, 1, "daemon, flag and doctor steps share one /api/health reading");
    const doctor = await r.run("doctor");
    assert.equal(doctor.code, 1);
    assert.equal(r.daemon.requests.filter((q) => q.path === "/api/health").length, 2, "doctor alone reads it once more");
  } finally {
    await r.cleanup();
  }
});

test("a mod-calls record that is null, an array or a scalar is a failed check, not a crash", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const record = join(r.state, "mod", "mission-controller", "hooks", "mod-calls.json");
    for (const contents of ["null", "[]", "7", '"checked"']) {
      writeFileSync(record, contents);
      const doctor = await r.run("doctor");
      assert.equal(doctor.code, 1, contents);
      assert.match(doctor.out, /FAIL {2}mod-calls: the staged mod has no build-time mod-calls record/, contents);
    }
  } finally {
    await r.cleanup();
  }
});

test("a backup folder that cannot be removed after a successful publish does not turn it into a failure", { skip: process.getuid?.() === 0 }, async () => {
  const dir = tempDir("mission-stage-backup-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    writeModBuild(source, "1.1.0");
    // The old build cannot be deleted: its hooks folder is read-only.
    const hooks = join(dest, "mission-controller", "hooks");
    chmodSync(hooks, 0o500);
    try {
      const staged = await stageMod({ source, dest });
      assert.equal(staged.version, "1.1.0", "the publish is reported as the success it was");
      // The precondition: removal really failed, so the backup is still beside the published mod.
      assert.equal(readdirSync(join(dir, "state")).filter((name) => name.startsWith("mod.old-")).length, 1, "the backup could not be removed");
      assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.1.0");
    } finally {
      for (const name of readdirSync(join(dir, "state"))) {
        const old = join(dir, "state", name, "mission-controller", "hooks");
        if (name.startsWith("mod.old-") && existsSync(old)) chmodSync(old, 0o700);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a plugin listing that is JSON but not a list is reported, never read as nothing installed", async () => {
  const r = await rig();
  try {
    const wrapped = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      const real = await realExec(file, args, options);
      return args[1] === "list" ? { ...real, stdout: JSON.stringify({ plugins: JSON.parse(real.stdout) }) } : real;
    };
    const deps = { env: r.env, exec: wrapped };
    const setup = await runModStep({ live: false, deps });
    assert.equal(setup.status, "failed");
    assert.match(setup.message, /not a list of plugins/);
    assert.ok(!pluginCalls(r.claude).includes("install"), "setup does not keep reinstalling on a format it cannot read");
    const doctor = await runDoctorStep({ live: false, deps });
    const check = doctor.checks!.find((c) => c.name === "mod-enabled")!;
    assert.equal(check.status, "fail");
    assert.match(check.message, /not a list of plugins/);
    for (const value of ["null", "7", '"x"']) {
      const odd = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
        const real = await realExec(file, args, options);
        return args[1] === "list" ? { ...real, stdout: value } : real;
      };
      assert.match((await runModStep({ live: false, deps: { env: r.env, exec: odd } })).message, /not a list of plugins/, value);
    }
  } finally {
    await r.cleanup();
  }
});

test("the state home resolves through the one shared rule, whichever environment it is given", async () => {
  const { resolveStateDir, envVar } = await import("../src/shared/harness-runtime.mjs");
  assert.equal(envVar("HOME", { FLEET_HOME: "/f", HARNESS_HOME: "/h" }), "/f", "MISSION_ then FLEET_ then HARNESS_");
  assert.equal(resolveStateDir({ MISSION_HOME: "/m", FLEET_HOME: "/f" }, "/home/u"), "/m");
  assert.equal(resolveStateDir({ HARNESS_HOME: "/h" }, "/home/u"), "/h");
  assert.equal(resolveStateDir({}, "/nonexistent-home-for-test"), "/nonexistent-home-for-test/.mission-control");

  const home = tempDir("mission-legacy-state-home-");
  const harness = join(home, ".ai-harness");
  const fleet = join(home, ".fleet-control");
  const mission = join(home, ".mission-control");
  mkdirSync(harness);
  assert.equal(resolveStateDir({}, home), harness);
  mkdirSync(fleet);
  assert.equal(resolveStateDir({}, home), fleet);
  mkdirSync(mission);
  assert.equal(resolveStateDir({}, home), mission);
});

test("a passing mod-calls check lists the daemon paths the bundle actually names", async () => {
  const r = await rig();
  try {
    writeModBuild(r.source, "2.2.0", 'fetch("/dispatch/answers"); fetch("/dispatch/inbox?x=1");');
    assert.equal((await r.run("setup")).code, 0);
    const doctor = await r.run("doctor");
    assert.equal(doctor.code, 0, doctor.out + doctor.err);
    assert.match(doctor.out, /ok {4}mod-calls: the staged mod calls only these daemon paths, all allowed: \/dispatch\/answers, \/dispatch\/inbox\?x=1\n/);
    const line = doctor.out.split("\n").find((l) => l.includes("mod-calls:"))!;
    assert.doesNotMatch(line, /\/api\/health/, "a path the bundle never names is not claimed");
  } finally {
    await r.cleanup();
  }
});

test("doctor always prints all six checks, saying so when one cannot run", async () => {
  const names = ["claude", "daemon", "flag", "token", "mod-enabled", "mod-current", "mod-calls"];
  const lines = (out: string) => names.map((n) => out.split("\n").find((l) => l.includes(" " + n + ": ")));
  const r = await rig();
  try {
    // Nothing installed: mod-current cannot be checked.
    const fresh = await r.run("doctor");
    assert.ok(lines(fresh.out).every(Boolean), fresh.out);
    assert.match(fresh.out, /FAIL {2}mod-current: cannot be checked: the mod is not installed/);
    assert.match(fresh.err, /of 18 checks failed/);

    // An unreadable listing.
    r.claude.update({ failures: { list: { exitCode: 1, stderr: "boom", times: 5 } } });
    const broken = await r.run("doctor");
    assert.ok(lines(broken.out).every(Boolean), broken.out);
    assert.match(broken.out, /FAIL {2}mod-current: cannot be checked: the installed mods could not be listed/);

    // No claude at all.
    r.env.MISSION_CLAUDE_BIN = join(r.home, "no-such-claude");
    const none = await r.run("doctor");
    assert.ok(lines(none.out).every(Boolean), none.out);
    assert.match(none.out, /FAIL {2}mod-current: cannot be checked without claude/);
    assert.match(none.err, /of 18 checks failed/);
  } finally {
    await r.cleanup();
  }
});

test("an installed mod whose staged copy is missing or unreadable fails mod-current instead of dropping it", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const staged = join(r.state, "mod");
    const pluginJson = join(staged, "mission-controller", ".claude-plugin", "plugin.json");

    // Unreadable: the staged plugin.json is not JSON.
    writeFileSync(pluginJson, "{ not json");
    const unreadable = await r.run("doctor");
    assert.equal(unreadable.code, 1);
    assert.match(unreadable.out, /ok {4}mod-enabled: /, "the mod is installed and enabled");
    assert.match(unreadable.out, new RegExp("FAIL {2}mod-current: no staged mod at " + staged.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(unreadable.out, /fix: Run `mctl setup`\./);

    // Missing: the whole staged folder is gone.
    rmSync(staged, { recursive: true, force: true });
    const missing = await r.run("doctor");
    assert.equal(missing.code, 1);
    for (const name of ["claude", "daemon", "flag", "token", "mod-enabled", "mod-current", "mod-calls"]) {
      assert.ok(missing.out.split("\n").some((l) => l.includes(" " + name + ": ")), name + " is still reported");
    }
    assert.match(missing.out, /ok {4}mod-enabled: /);
    assert.match(missing.out, /FAIL {2}mod-current: no staged mod at /);
    assert.match(missing.err, /2 of 18 checks failed/, "mod-current and mod-calls both fail");
  } finally {
    await r.cleanup();
  }
});

test("a marketplace manifest that is unreadable or does not list the mod is refused before anything is replaced", async () => {
  const dir = tempDir("mission-stage-market-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    const manifest = join(source, ".claude-plugin", "marketplace.json");
    for (const [contents, reason] of [
      ["{ not json", /marketplace\.json that is missing or not valid JSON/],
      ["{}", /not the mission-control marketplace/],
      [JSON.stringify({ name: "mission-control", plugins: [] }), /not the mission-control marketplace/],
      [JSON.stringify({ name: "other", plugins: [{ name: "mission-control" }] }), /not the mission-control marketplace/],
      ["null", /not the mission-control marketplace/],
    ] as const) {
      writeModBuild(source, "1.1.0");
      writeFileSync(manifest, contents);
      await assert.rejects(stageMod({ source, dest }), reason, contents);
      assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0", "the working mod stays");
      assert.deepEqual(readdirSync(join(dir, "state")), ["mod"]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup has claude validate the marketplace before the swap, and a refusal leaves the working mod and its installation alone", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    // Refuse only the marketplace root; the plugin folder inside it validates.
    const refuseMarketplace = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      if (args[1] === "validate" && !String(args[2]).endsWith("mission-controller")) return { code: 1, stdout: "", stderr: "marketplace.json: unknown field" };
      return realExec(file, args, options);
    };
    const result = await runModStep({ live: false, deps: { env: r.env, exec: refuseMarketplace } });
    assert.equal(result.status, "failed");
    assert.match(result.message, /refused the marketplace: marketplace\.json: unknown field/);
    assert.ok(!existsSync(join(r.state, "mod")), "nothing was published");
    const calls = pluginCalls(r.claude);
    assert.ok(!calls.includes("uninstall") && !calls.includes("install") && !calls.includes("marketplace add"));
    assert.equal(r.claude.state().plugins[0]?.version, "2.1.0");
  } finally {
    await r.cleanup();
  }
});

test("a marketplace error that merely mentions it is already registered does not count, and the working install is not uninstalled", async () => {
  for (const stderr of [
    "marketplace already registered but manifest is unreadable",
    "Marketplace 'x' already exists but is invalid",
    "already added, however the manifest could not be read",
    "marketplace already registered; unable to read manifest",
    "already added\nfailed to refresh marketplace contents",
    "marketplace already registered (manifest has a syntax problem)",
  ]) {
    const r = await rig({ version: "2.3.0" });
    try {
      r.claude.setInstalledVersion("2.1.0");
      r.claude.update({ failures: { "marketplace add": { exitCode: 1, stderr, times: 5 } } });
      const result = await r.run("setup");
      assert.equal(result.code, 1, stderr);
      assert.match(result.out, /FAIL {2}mod: `claude plugin marketplace add` failed: /);
      assert.ok(!pluginCalls(r.claude).includes("uninstall"), "the stale install is not removed on a failed add: " + stderr);
      assert.equal(r.claude.state().plugins[0]?.version, "2.1.0");
    } finally {
      await r.cleanup();
    }
  }
});

test("the by-hand recovery for a stale build starts with the user-scope uninstall, whichever step failed", async () => {
  // Uninstall itself failed, and a marketplace add failed while a stale user install is in place.
  const failures: Record<string, { exitCode: number; stderr: string; times: number }>[] = [
    { uninstall: { exitCode: 1, stderr: "plugin is in use", times: 5 } },
    { "marketplace add": { exitCode: 1, stderr: "cannot read marketplace", times: 5 } },
  ];
  for (const failure of failures) {
    const r = await rig({ version: "2.3.0" });
    try {
      r.claude.setInstalledVersion("2.1.0");
      r.claude.update({ failures: failure });
      const result = await r.run("setup");
      assert.equal(result.code, 1);
      const steps = result.out.split("To finish by hand, run:\n")[1]!.split("\n").slice(0, 3).map((l) => l.trim().replace(/^&& /, "").replace(/ \\$/, ""));
      assert.equal(steps[0], bin(r) + " plugin uninstall " + MOD_ID + " --scope user");
      assert.ok(steps[1]!.startsWith(bin(r) + " plugin marketplace add "));
      assert.equal(steps[2], bin(r) + " plugin install " + MOD_ID + " --scope user");
    } finally {
      await r.cleanup();
    }
  }
  // A fresh machine has nothing to uninstall, so its recovery is just add and install.
  const fresh = await rig();
  try {
    fresh.claude.update({ failures: { install: { exitCode: 1, stderr: "nope", times: 5 } } });
    const result = await fresh.run("setup");
    assert.ok(!result.out.includes(" plugin uninstall "));
  } finally {
    await fresh.cleanup();
  }
});

test("the built mod is found beside the bundle or in a source checkout, and MISSION_MOD_SOURCE wins", () => {
  const dir = tempDir("mission-modsrc-");
  try {
    const layout = (root: string) => {
      mkdirSync(join(root, "dist", "mod", ".claude-plugin"), { recursive: true });
      writeFileSync(join(root, "dist", "mod", ".claude-plugin", "marketplace.json"), "{}");
    };
    // The bundle layout: dist/cli/mctl.mjs next to dist/mod.
    const packaged = join(dir, "packaged");
    layout(packaged);
    mkdirSync(join(packaged, "dist", "cli"), { recursive: true });
    const bundleUrl = pathToFileURL(join(packaged, "dist", "cli", "mctl.mjs")).href;
    assert.equal(defaultModSource({}, bundleUrl), join(packaged, "dist", "mod"));

    // The source layout: src/cli/setup-steps/context.ts with dist/mod at the checkout root.
    const checkout = join(dir, "checkout");
    layout(checkout);
    mkdirSync(join(checkout, "src", "cli", "setup-steps"), { recursive: true });
    const sourceUrl = pathToFileURL(join(checkout, "src", "cli", "setup-steps", "context.ts")).href;
    assert.equal(defaultModSource({}, sourceUrl), join(checkout, "dist", "mod"));

    // The override wins over both; with no build anywhere, the first candidate is named so the error says where it looked.
    assert.equal(defaultModSource({ MISSION_MOD_SOURCE: "/somewhere/else" }, bundleUrl), "/somewhere/else");
    const bare = pathToFileURL(join(dir, "bare", "dist", "cli", "mctl.mjs")).href;
    assert.equal(defaultModSource({}, bare), join(dir, "bare", "dist", "mod"));

    // An unbuilt source checkout names its dist/mod, not a folder beside the source file.
    const unbuilt = pathToFileURL(join(dir, "unbuilt", "src", "cli", "setup-steps", "context.ts")).href;
    assert.equal(defaultModSource({}, unbuilt), join(dir, "unbuilt", "dist", "mod"));

    // This repository's own source layout resolves to its dist/mod, whether or not it has been built.
    assert.ok(defaultModSource({}).endsWith(join("dist", "mod")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setup does not ask claude the same questions twice, while doctor on its own still does", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const argvs = r.claude.invocations().map((i) => i.argv.slice(0, 2).join(" "));
    const count = (what: string) => argvs.filter((a) => a === what).length;
    // The mod step lists before and after installing and validates the plugin and the marketplace; the closing doctor step reuses all of it.
    assert.equal(count("plugin list"), 2, argvs.join(" | "));
    assert.equal(count("plugin validate"), 2, argvs.join(" | "));

    const before = r.claude.invocations().length;
    assert.equal((await r.run("doctor")).code, 0);
    const added = r.claude.invocations().slice(before).map((i) => i.argv.slice(0, 2).join(" "));
    // mods-can-load and mod-enabled share one listing.
    assert.equal(added.filter((a) => a === "plugin list").length, 1);
    assert.equal(added.filter((a) => a === "plugin validate").length, 1);
  } finally {
    await r.cleanup();
  }
});

test("a later stage sweeps the staging copies and backups an earlier run left, but never the only copy of the mod", async () => {
  const dir = tempDir("mission-stage-sweep-");
  try {
    const source = join(dir, "build");
    const state = join(dir, "state");
    const dest = join(state, "mod");
    writeModBuild(source, "1.0.0");
    const plant = (name: string) => {
      mkdirSync(join(state, name), { recursive: true });
      writeFileSync(join(state, name, "marker"), "x");
    };
    // Nothing is published yet, and an earlier run left a backup: it may be the only copy, so it stays. Its staging copy goes.
    mkdirSync(state, { recursive: true });
    plant("mod.old-2147483646-aaaa");
    plant("mod.staging-2147483646-bbbb");
    await stageMod({ source, dest });
    assert.deepEqual(readdirSync(state).sort(), ["mod", "mod.old-2147483646-aaaa"]);

    // Now a mod is published, so the dead run's backup and staging copy are stale. A running process's, and unrelated folders, stay.
    plant("mod.staging-2147483646-cccc");
    plant("mod.old-" + process.ppid + "-dddd");
    plant("modest.old-2147483646-eeee");
    plant("mod.staging-notapid-ffff");
    writeModBuild(source, "1.1.0");
    await stageMod({ source, dest });
    assert.deepEqual(readdirSync(state).sort(), ["mod", "mod.old-" + process.ppid + "-dddd", "mod.staging-notapid-ffff", "modest.old-2147483646-eeee"].sort());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mod-calls verdict is shared with the closing doctor only after the build was published", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    // The plugin folder validates, then claude refuses the marketplace: nothing is published.
    const refuseMarketplace = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      if (args[1] === "validate" && !String(args[2]).endsWith("mission-controller")) return { code: 1, stdout: "", stderr: "marketplace refused" };
      return realExec(file, args, options);
    };
    const runCache: NonNullable<Parameters<typeof runModStep>[0]["deps"]>["runCache"] = {};
    const deps = { env: r.env, exec: refuseMarketplace, runCache };
    const mod = await runModStep({ live: false, deps });
    assert.equal(mod.status, "failed");
    assert.equal(runCache!.modCalls, undefined, "the verdict on a copy that was never published is not kept");
    assert.equal(runCache!.installed, undefined);

    // So the closing doctor step checks what is really there, and finds nothing published.
    const doctor = await runDoctorStep({ live: false, deps: { env: r.env, runCache } });
    const check = doctor.checks!.find((c) => c.name === "mod-calls")!;
    assert.equal(check.status, "fail");
    assert.match(check.message, /no mod bundle at/);

    // A setup whose publish succeeds does keep it.
    const ok = await runModStep({ live: false, deps: { env: r.env, runCache: {} } });
    assert.equal(ok.status, "ok", ok.message);
    // A changed build is published again, so its verdict is kept; an unchanged one is not staged at all.
    writeModBuild(r.source, "2.3.0", 'fetch("/api/health"); fetch("/dispatch/inbox"); // rebuilt');
    const kept: NonNullable<Parameters<typeof runModStep>[0]["deps"]>["runCache"] = {};
    await runModStep({ live: false, deps: { env: r.env, runCache: kept } });
    assert.equal(kept!.modCalls?.status, "ok");
  } finally {
    await r.cleanup();
  }
});

test("two overlapping stages of the same mod are serialized, so neither removes the other's published build", async () => {
  const dir = tempDir("mission-stage-race-");
  try {
    const first = join(dir, "build-a");
    const second = join(dir, "build-b");
    const dest = join(dir, "state", "mod");
    writeModBuild(first, "1.0.0");
    writeModBuild(second, "1.1.0");
    await stageMod({ source: first, dest });
    // Each run's validation pauses, so without a lock the two would interleave their renames.
    let inside = 0;
    let peak = 0;
    const slow = async () => {
      inside += 1;
      peak = Math.max(peak, inside);
      await new Promise((resolve) => setTimeout(resolve, 150));
      inside -= 1;
    };
    const results = await Promise.all([
      stageMod({ source: first, dest, validate: slow }),
      stageMod({ source: second, dest, validate: slow }),
      stageMod({ source: second, dest, validate: slow }),
    ]);
    assert.equal(peak, 1, "only one run is staging at a time");
    assert.deepEqual(results.map((r) => r.version).sort(), ["1.0.0", "1.1.0", "1.1.0"]);
    const published = JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version;
    assert.ok(["1.0.0", "1.1.0"].includes(published), "a complete build is published");
    assert.deepEqual(readdirSync(join(dir, "state")), ["mod"], "no lock, staging or backup folder is left");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a lock left by a dead run is taken over, and one held by a running run is waited for and then reported", async () => {
  const dir = tempDir("mission-stage-lock-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    const plantLock = (pid: number) => {
      mkdirSync(dest + ".lock", { recursive: true });
      writeFileSync(join(dest + ".lock", "owner"), String(pid));
    };
    // A run that was killed: its lock names a process that is gone.
    plantLock(2147483646);
    assert.equal((await stageMod({ source, dest })).version, "1.0.0");
    assert.deepEqual(readdirSync(join(dir, "state")), ["mod"]);

    // A run that is still going (this test's parent process stands in for it): wait, then say so, and touch nothing.
    plantLock(process.ppid);
    await assert.rejects(stageMod({ source, dest, lockTimeoutMs: 300 }), new RegExp("another mctl setup \\(process " + process.ppid + "\\) is staging the mod"));
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0");
    assert.ok(existsSync(dest + ".lock"), "the other run's lock is left alone");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a setup run whose mod is already published and installed stages nothing, and a changed build is staged again", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    const dest = join(r.state, "mod");
    const inode = statSync(dest).ino;
    const before = r.claude.invocations().length;
    const again = await r.run("setup");
    assert.equal(again.code, 0, again.out + again.err);
    assert.match(again.out, /the mod mission-controller@mission-control 2\.2\.0 is already installed/);
    assert.equal(statSync(dest).ino, inode, "the published mod was not swapped");
    // The mod step asked claude to validate nothing; the closing doctor's one validate is all that ran.
    const added = r.claude.invocations().slice(before).map((i) => i.argv.slice(0, 2).join(" "));
    assert.equal(added.filter((a) => a === "plugin validate").length, 1, added.join(" | "));
    assert.deepEqual(readdirSync(r.state), ["mod"]);

    // The same version rebuilt with different bytes is not "current": it is staged and published again.
    writeModBuild(r.source, "2.2.0", 'fetch("/api/health"); // rebuilt');
    assert.equal((await r.run("setup")).code, 0);
    assert.notEqual(statSync(dest).ino, inode, "a changed build is swapped in");
    assert.match(readFileSync(join(dest, "mission-controller", "hooks", "register.js"), "utf8"), /rebuilt/);
  } finally {
    await r.cleanup();
  }
});

test("two overlapping setups share one install sequence: the stale build is uninstalled and installed once, and both report success", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    r.claude.setInstalledVersion("2.1.0");
    const results = await Promise.all([runModStep({ live: false, deps: { env: r.env } }), runModStep({ live: false, deps: { env: r.env } }), runModStep({ live: false, deps: { env: r.env } })]);
    assert.deepEqual(results.map((x) => x.status), ["ok", "ok", "ok"], results.map((x) => x.message).join(" | "));
    const calls = pluginCalls(r.claude);
    assert.equal(calls.filter((c) => c === "uninstall").length, 1, "only the first run removes the stale build: " + calls.join(","));
    assert.equal(calls.filter((c) => c === "install").length, 1);
    assert.equal(r.claude.state().plugins.length, 1);
    assert.equal(r.claude.state().plugins[0]?.version, "2.3.0");
    assert.equal(results.filter((x) => /already installed/.test(x.message)).length, 2, "the others find it current once the first finishes");
    assert.deepEqual(readdirSync(r.state), ["mod"], "the lock is released");
  } finally {
    await r.cleanup();
  }
});

test("an unexpected setup argument is reported with usage, and --service installs nothing without --yes", async () => {
  const r = await rig();
  try {
    const typo = await r.run("setup", "--of");
    assert.equal(typo.code, 2);
    assert.match(typo.err, /unexpected argument --of\nusage: mctl setup/);
    assert.doesNotMatch(typo.err, /Foreman/, "a typo is not blamed on the Foreman service");
    const service = await r.run("setup", "--service");
    assert.equal(service.code, 1);
    assert.match(service.out, /at every login, with no window open/);
    assert.match(service.err, /Re-run with --service --yes/);
    assert.equal((await r.run("setup", "--yes")).code, 2, "--yes alone is a usage error");
    assert.equal((await r.run("setup", "--off", "--of")).code, 2);
  } finally {
    await r.cleanup();
  }
});

test("an install at the right version that failed to load is reported as failed to load, not as already installed, and is not reinstalled", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.update({ plugins: [{ id: MOD_ID, version: "2.2.0", scope: "user", enabled: true, errors: ["hook failed"] }] });
    const before = pluginCalls(r.claude).length;
    const mod = await runModStep({ live: false, deps: { env: r.env } });
    assert.equal(mod.status, "failed");
    assert.match(mod.message, /installed at user scope but failed to load: hook failed/);
    assert.doesNotMatch(mod.message, /already installed/);
    const calls = pluginCalls(r.claude).slice(before);
    assert.ok(!calls.includes("uninstall") && !calls.includes("install"), "the same build is not installed again: " + calls.join(","));
  } finally {
    await r.cleanup();
  }
});

test("the checkout guard stops at the user's home, so a git-tracked home does not block the default state directory", async () => {
  const dir = tempDir("mission-guard-");
  try {
    const gitDir = (root: string) => {
      mkdirSync(join(root, ".git"), { recursive: true });
      writeFileSync(join(root, ".git", "HEAD"), "ref: refs/heads/main\n");
    };
    // A home directory that is itself a git repository (dotfiles), with the default state dir under it.
    const home = join(dir, "home");
    gitDir(home);
    await refuseCheckoutDestination(join(home, ".mission-control", "mod"), home);
    // A project checkout inside that home is still refused, and so is one above a destination outside home.
    const project = join(home, "code", "project");
    gitDir(project);
    await assert.rejects(refuseCheckoutDestination(join(project, "state", "mod"), home), /inside a checkout/);
    const elsewhere = join(dir, "elsewhere");
    gitDir(elsewhere);
    await assert.rejects(refuseCheckoutDestination(join(elsewhere, "state", "mod"), home), /inside a checkout/);
    // stageMod applies the same guard with the home it is given.
    const source = join(dir, "build");
    writeModBuild(source, "1.0.0");
    assert.equal((await stageMod({ source, dest: join(home, ".mission-control", "mod"), home })).version, "1.0.0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a marketplace registered somewhere else is refused before the mod is staged, so nothing is overwritten", async () => {
  const r = await rig({ version: "2.3.0" });
  try {
    assert.equal((await r.run("setup")).code, 0);
    const dest = join(r.state, "mod");
    const inode = statSync(dest).ino;
    writeModBuild(r.source, "2.3.0", 'fetch("/api/health"); // a new build');
    r.claude.update({ marketplaces: ["/somewhere/else/mod"] });
    const result = await r.run("setup");
    assert.equal(result.code, 1);
    assert.match(result.out, /marketplace points to \/somewhere\/else\/mod/);
    assert.equal(statSync(dest).ino, inode, "the published mod was not touched by the refusal");
    assert.doesNotMatch(readFileSync(join(dest, "mission-controller", "hooks", "register.js"), "utf8"), /a new build/);
  } finally {
    await r.cleanup();
  }
});

test("setup installs v2 by default and uninstalls a v1 already installed at user scope", async () => {
  const r = await rig();
  try {
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    const result = await r.run("setup");
    assert.equal(result.code, 0, result.out + result.err);
    assert.match(result.out, /ok {4}mod: installed the mod mission-controller@mission-control 2\.2\.0 at user scope .*; uninstalled mission-control@mission-control/);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID]);
    const uninstalls = r.claude.invocations().filter((i) => i.argv[0] === "plugin" && i.argv[1] === "uninstall").map((i) => i.argv[2]);
    assert.deepEqual(uninstalls, [V1_ID]);
    assert.match(result.out, /ok {4}mod-enabled: mission-controller@mission-control is installed and enabled at user scope/);
  } finally {
    await r.cleanup();
  }
});

test("an alpha tester on v1 ends with exactly one mod and no v1 files, and a second setup changes nothing", async () => {
  const r = await rig();
  try {
    // What a v1 install left behind: the plugin installed at user scope, and its folder staged in the marketplace.
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    const staged = join(r.state, "mod");
    mkdirSync(join(staged, "mission-control", "hooks"), { recursive: true });
    writeFileSync(join(staged, "mission-control", "hooks", "register.js"), "// the v1 mod");

    const first = await r.run("setup");
    assert.equal(first.code, 0, first.out + first.err);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID], "exactly one mod is installed");
    assert.equal(existsSync(join(staged, "mission-control")), false, "the v1 files are gone from the staged marketplace");
    assert.equal(existsSync(join(staged, "mission-controller", "hooks", "register.js")), true);
    const market = JSON.parse(readFileSync(join(staged, ".claude-plugin", "marketplace.json"), "utf8")) as { plugins: { name: string }[] };
    assert.deepEqual(market.plugins.map((p) => p.name), ["mission-controller"], "the marketplace offers v2 alone");

    // A re-run is a no-op: it neither installs nor uninstalls anything, and still reports one mod.
    const before = r.claude.invocations().length;
    const second = await r.run("setup");
    assert.equal(second.code, 0, second.out + second.err);
    assert.match(second.out, /ok {4}mod: the mod mission-controller@mission-control 2\.2\.0 is already installed/);
    const changes = r.claude.invocations().slice(before).filter((i) => i.argv[0] === "plugin" && (i.argv[1] === "install" || i.argv[1] === "uninstall"));
    assert.deepEqual(changes, []);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID]);
    assert.equal((await r.run("doctor")).code, 0);
  } finally {
    await r.cleanup();
  }
});

test("a v1 uninstall that fails stops setup before v2 is installed, so at most one mod is ever installed", async () => {
  const r = await rig();
  try {
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    r.claude.update({ failures: { uninstall: { exitCode: 1, stderr: "cannot uninstall v1", times: 1 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out, /FAIL {2}mod: .*cannot uninstall v1/);
    assert.match(result.out, new RegExp("To finish by hand, run:\\n\\s+\\S+ plugin uninstall " + V1_ID.replace(/[.@]/g, "\\$&") + " --scope user \\\\\\n\\s+&& "), "the hand route starts by removing v1");
    const installs = r.claude.invocations().filter((i) => i.argv[0] === "plugin" && i.argv[1] === "install");
    assert.deepEqual(installs, [], "v2 is not installed while v1 could not be removed");
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [V1_ID]);

    // The retry finishes the migration.
    const retry = await r.run("setup");
    assert.equal(retry.code, 0, retry.out + retry.err);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID]);
  } finally {
    await r.cleanup();
  }
});

test("when only v1 is left to remove and its uninstall fails, the hand route does not reinstall the correct v2", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    r.claude.update({ failures: { uninstall: { exitCode: 1, stderr: "cannot uninstall v1", times: 1 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out, /cannot uninstall v1/);
    assert.match(result.out, new RegExp("plugin uninstall " + V1_ID.replace(/[.@]/g, "\\$&") + " --scope user"));
    assert.doesNotMatch(result.out, /plugin install |plugin marketplace add /, "no reinstall of a v2 that is already correct");
  } finally {
    await r.cleanup();
  }
});

test("when the plugin listing cannot be read, setup prints no by-hand install route that could land v2 beside v1", async () => {
  const r = await rig();
  try {
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    // What an installed v1 loads from, in place: it must survive a failed listing.
    const v1Files = join(r.state, "mod", "mission-control", "hooks");
    mkdirSync(v1Files, { recursive: true });
    writeFileSync(join(v1Files, "register.js"), "// the v1 mod");
    r.claude.update({ failures: { list: { exitCode: 1, stderr: "list timed out", times: 5 } } });
    const result = await r.run("setup");
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out, /could not be read, so setup stopped before changing anything/);
    assert.equal(readFileSync(join(v1Files, "register.js"), "utf8"), "// the v1 mod", "the marketplace v1 loads from was not replaced");
    assert.equal(existsSync(join(r.state, "mod", "mission-controller")), false, "v2 was not published");
    assert.doesNotMatch(result.out, /To finish by hand|plugin install /);
    assert.equal(r.claude.invocations().filter((i) => i.argv[1] === "install").length, 0);
  } finally {
    await r.cleanup();
  }
});

test("the by-hand route is one chain, so a failed v1 uninstall stops it before v2 is installed", async () => {
  const r = await rig();
  try {
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    r.claude.update({ failures: { uninstall: { exitCode: 1, stderr: "cannot uninstall v1", times: 1 } } });
    const result = await r.run("setup");
    const route = result.out.slice(result.out.indexOf("To finish by hand, run:"));
    assert.match(route, /plugin uninstall \S+ --scope user \\\n\s+&& \S+ plugin marketplace add [^\n]*\\\n\s+&& \S+ plugin install /);
  } finally {
    await r.cleanup();
  }
});

test("a same-version rebuild that repairs a load error is judged on the listing taken after publishing", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    writeModBuild(r.source, "2.2.0", 'fetch("/api/health"); fetch("/dispatch/inbox"); /* repaired */');
    let lists = 0;
    const exec = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      const real = await realExec(file, args, options);
      if (args[1] !== "list" || args[2] !== "--json") return real;
      lists += 1;
      // The first listing predates the publish and shows the old load error; later ones show it repaired.
      if (lists > 1) return real;
      const rows = (JSON.parse(real.stdout) as Array<Record<string, unknown>>).map((row) => (row.id === MOD_ID ? { ...row, errors: ["hooks failed to load"] } : row));
      return { ...real, stdout: JSON.stringify(rows) };
    };
    const result = await runModStep({ live: false, deps: { env: r.env, exec } });
    assert.equal(result.status, "ok", result.message);
    assert.match(result.message, /already installed/);
  } finally {
    await r.cleanup();
  }
});

test("a same-version rebuild that introduces a load error is caught by the listing taken after publishing", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    writeModBuild(r.source, "2.2.0", 'fetch("/api/health"); fetch("/dispatch/inbox"); /* broken */');
    let lists = 0;
    const exec = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      const real = await realExec(file, args, options);
      if (args[1] !== "list" || args[2] !== "--json") return real;
      lists += 1;
      // Healthy before the publish, a load error after it.
      if (lists === 1) return real;
      const rows = (JSON.parse(real.stdout) as Array<Record<string, unknown>>).map((row) => (row.id === MOD_ID ? { ...row, errors: ["hooks failed to load"] } : row));
      return { ...real, stdout: JSON.stringify(rows) };
    };
    const result = await runModStep({ live: false, deps: { env: r.env, exec } });
    assert.equal(result.status, "failed", result.message);
    assert.match(result.message, /failed to load: hooks failed to load/);
  } finally {
    await r.cleanup();
  }
});

test("a post-publish listing that cannot be read is reported, not replaced by the stale one", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    writeModBuild(r.source, "2.2.0", 'fetch("/api/health"); fetch("/dispatch/inbox"); /* rebuilt */');
    let lists = 0;
    const exec = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      const real = await realExec(file, args, options);
      if (args[1] !== "list" || args[2] !== "--json") return real;
      lists += 1;
      return lists === 1 ? real : { code: 1, stdout: "", stderr: "list timed out" };
    };
    const result = await runModStep({ live: false, deps: { env: r.env, exec } });
    assert.equal(result.status, "failed", result.message);
    assert.match(result.message, /`claude plugin list` failed: list timed out/);
    assert.doesNotMatch(result.message, /plugin uninstall \S*mission-control@mission-control/, "no v1 here, so no v1 step");
    assert.match(result.message, /plugin uninstall \S*mission-controller@mission-control --scope user/, "a stale v2 is uninstalled first by hand");
  } finally {
    await r.cleanup();
  }
});

test("when the post-publish listing fails, a v1 beside v2 is still removed", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    writeModBuild(r.source, "2.2.0", 'fetch("/api/health"); fetch("/dispatch/inbox"); /* rebuilt */');
    let lists = 0;
    const exec = async (file: string, args: readonly string[], options?: { cwd?: string; timeoutMs?: number }) => {
      const real = await realExec(file, args, options);
      if (args[1] !== "list" || args[2] !== "--json") return real;
      lists += 1;
      // The listing before publishing and the one inside the v1 removal work; the refresh in between fails.
      return lists === 2 ? { code: 1, stdout: "", stderr: "list timed out" } : real;
    };
    const result = await runModStep({ live: false, deps: { env: r.env, exec } });
    assert.equal(result.status, "failed", result.message);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID], "v1 was uninstalled before the failure was reported");
  } finally {
    await r.cleanup();
  }
});

test("a v1 uninstall that exits 0 but leaves v1 listed is a failure, never a reported success", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    // A fake whose v1 uninstall exits 0 and removes nothing: the listing keeps showing v1.
    const script = readFileSync(r.claude.path, "utf8");
    const patched = script.replace('fail("uninstall");', 'fail("uninstall"); if (String(argv[2]).startsWith("mission-control@")) process.exit(0);');
    assert.notEqual(patched, script);
    writeFileSync(r.claude.path, patched);
    const result = await r.run("setup");
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out, /FAIL {2}mod: .*finished but `claude plugin list` still shows it at user scope/);
    assert.doesNotMatch(result.out, /ok {4}mod: .*uninstalled mission-control@mission-control/);
  } finally {
    await r.cleanup();
  }
});

test("a v2 that failed to load beside a v1 still has the v1 removed, and setup says the load error", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    const plugins = r.claude.state().plugins.map((p) => (p.id === MOD_ID ? { ...p, errors: ["hooks failed to load"] } : p));
    r.claude.update({ plugins });
    const result = await r.run("setup");
    assert.equal(result.code, 1, result.out + result.err);
    assert.match(result.out, /failed to load: hooks failed to load/);
    assert.match(result.out, /retired v1 mod was uninstalled/);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID], "v1 is gone even though v2 is unhealthy");
  } finally {
    await r.cleanup();
  }
});

test("a correct v2 beside a v1 loses only the v1: v2 is never uninstalled or reinstalled", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.setInstalledVersion("2.2.0", V1_ID);
    const before = r.claude.invocations().length;
    const again = await r.run("setup");
    assert.equal(again.code, 0, again.out + again.err);
    assert.match(again.out, /ok {4}mod: .*already installed.*; uninstalled mission-control@mission-control/);
    const changes = r.claude.invocations().slice(before).filter((i) => i.argv[0] === "plugin" && (i.argv[1] === "install" || i.argv[1] === "uninstall")).map((i) => i.argv.slice(1, 3).join(" "));
    assert.deepEqual(changes, ["uninstall " + V1_ID]);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID]);
  } finally {
    await r.cleanup();
  }
});

test("a build whose marketplace still lists the retired v1 plugin is refused and the working mod stays", async () => {
  const dir = tempDir("mission-stage-v1-listed-");
  try {
    const source = join(dir, "build");
    const dest = join(dir, "state", "mod");
    writeModBuild(source, "1.0.0");
    await stageMod({ source, dest });
    writeModBuild(source, "1.1.0");
    const manifest = join(source, ".claude-plugin", "marketplace.json");
    const market = JSON.parse(readFileSync(manifest, "utf8")) as { plugins: unknown[] };
    market.plugins.push({ name: "mission-control", source: "./mission-control", version: "1.1.0" });
    writeFileSync(manifest, JSON.stringify(market));
    await assert.rejects(stageMod({ source, dest }), /still lists the retired mission-control plugin; run `npm run build:mod`/);
    assert.equal(JSON.parse(readFileSync(join(dest, "mission-controller", ".claude-plugin", "plugin.json"), "utf8")).version, "1.0.0", "the working mod stays");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("doctor fails mod-enabled while the retired v1 mod is installed beside v2, and setup removes it", async () => {
  const r = await rig();
  try {
    assert.equal((await r.run("setup")).code, 0);
    r.claude.setInstalledVersion("2.2.0", V1_ID);

    const doctor = await r.run("doctor");
    assert.equal(doctor.code, 1, doctor.out + doctor.err);
    assert.match(doctor.out, /FAIL {2}mod-enabled: the retired v1 mod mission-control@mission-control is still installed at user scope beside mission-controller@mission-control/);

    const again = await r.run("setup");
    assert.equal(again.code, 0, again.out + again.err);
    assert.deepEqual(r.claude.state().plugins.map((p) => p.id), [MOD_ID]);
    assert.match((await r.run("doctor")).out, /ok {4}mod-enabled: mission-controller@mission-control is installed/);
  } finally {
    await r.cleanup();
  }
});

test("setup refuses --mod: v2 is the only mod it installs", async () => {
  const r = await rig();
  try {
    for (const choice of ["v1", "v2"]) {
      const refused = await r.run("setup", "--mod", choice);
      assert.equal(refused.code, 2);
      assert.match(refused.err, /unexpected argument --mod \(setup installs the v2 mod only; v1 is retired\)/);
    }
    assert.equal(r.claude.state().plugins.length, 0, "a refused run installs nothing");
  } finally {
    await r.cleanup();
  }
});
