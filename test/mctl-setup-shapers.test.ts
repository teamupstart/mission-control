import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { parseSetupArgs } from "../src/cli/commands/setup.ts";
import { checkShaping } from "../src/cli/setup-steps/checks.ts";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { run as runFlagStep } from "../src/cli/setup-steps/flag.ts";
import { DRY_RUN_PROMPT, loadManifests, run as runShapersStep } from "../src/cli/setup-steps/shapers.ts";
import type { SetupStepOptions } from "../src/cli/setup-steps/types.ts";
import { createFakeDaemon, FAKE_TOKEN, type FakeDaemon } from "./helpers/home-dispatch-fakes.ts";
import { tempDir } from "./temp-root.mjs";

// Placeholder names only: Mission Control ships no company server, URL or header.
const GATHERER = {
  id: "repo-notes", label: "Repository notes", stage: "gather",
  transport: { type: "builtin", builtin: "repository-files", options: { summary: "AGENTS.md", facts: ".agents/repo-facts.json" } },
};
const SELECTOR = {
  id: "acme-guidance", label: "Acme guidance", stage: "select",
  transport: {
    type: "mcp", tool: "get_guidance", contextDelivery: "folded",
    server: { type: "http", url: "https://guidance.example.test/mcp", headers: { "x-acme-user": "{caller.user}" } },
  },
};

interface Rig {
  daemon: FakeDaemon;
  repo: string;
  manifests: string;
  options: (extra?: Partial<SetupStepOptions>) => SetupStepOptions;
  shapingOn: () => Promise<void>;
  cleanup: () => Promise<void>;
}

async function rig(): Promise<Rig> {
  const home = tempDir("mctl-shapers-");
  const state = join(home, "state");
  const repo = join(home, "repo");
  const manifests = join(home, "manifests");
  for (const dir of [state, repo, manifests]) mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  const daemon = createFakeDaemon();
  const { port } = await daemon.listen();
  const env = { HOME: home, PATH: process.env.PATH ?? "", MISSION_HOME: state, MISSION_PORT: String(port), MISSION_API_TOKEN: FAKE_TOKEN };
  return {
    daemon, repo, manifests,
    options: (extra = {}) => ({ live: false, cwd: repo, shapers: manifests, deps: { env, stateDir: state }, ...extra }),
    shapingOn: async () => {
      await daemon.handle("PUT", "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, { "x-harness-token": FAKE_TOKEN });
    },
    cleanup: async () => {
      await daemon.close();
      rmSync(home, { recursive: true, force: true });
    },
  };
}

const write = (path: string, value: unknown) => writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
const shapingWrites = (daemon: FakeDaemon) => daemon.requests.filter((q) => q.path.startsWith("/api/shaping") && q.method !== "GET");

test("the flag step turns task shaping on with the headless flags, and --off turns it off", async () => {
  const r = await rig();
  try {
    const deps = r.options().deps;
    const on = await runFlagStep({ live: false, deps });
    assert.equal(on.status, "ok", on.message);
    assert.match(on.message, /task shaping is on/);
    assert.equal((await r.daemon.handle("GET", "/api/shaping", undefined, { "x-harness-token": FAKE_TOKEN })).status, 200);
    const off = await runFlagStep({ live: false, off: true, deps });
    assert.match(off.message, /task shaping is off/);
    assert.equal((await r.daemon.handle("GET", "/api/shaping", undefined, { "x-harness-token": FAKE_TOKEN })).status, 404);
  } finally { await r.cleanup(); }
});

test("without --shapers the step registers nothing and is a skip", async () => {
  const r = await rig();
  try {
    await r.shapingOn();
    const result = await runShapersStep(r.options({ shapers: undefined }));
    assert.equal(result.status, "skipped");
    assert.match(result.message, /--shapers <path>/);
    assert.equal(r.daemon.requests.filter((q) => q.path.startsWith("/api/shaping")).length, 0);
  } finally { await r.cleanup(); }
});

test("each manifest is registered, dry-run against the repository under its new revision, and switched on", async () => {
  const r = await rig();
  try {
    await r.shapingOn();
    write(join(r.manifests, "a-gatherer.json"), { ...GATHERER, enabled: true });
    write(join(r.manifests, "b-selector.json"), SELECTOR);
    const result = await runShapersStep(r.options({ caller: "ada" }));
    assert.equal(result.status, "ok", result.message);
    assert.match(result.message, /declared the caller ada; repo-notes is on \(dry run ok, 1 entry\); acme-guidance is on/);
    const state = r.daemon.shaping.state;
    assert.equal(state.caller, "ada");
    assert.deepEqual(state.overrides, { "repo-notes": true, "acme-guidance": true });
    // A folder-only field never reaches the registered definition.
    assert.equal("enabled" in state.shapers.find((s) => s.id === "repo-notes")!, false);
    assert.deepEqual(r.daemon.shaping.dryRuns.map((d) => d.id), ["repo-notes", "acme-guidance"]);
    for (const dry of r.daemon.shaping.dryRuns) {
      assert.equal(dry.expect, state.revisions[dry.id]);
      assert.equal(dry.prompt, DRY_RUN_PROMPT);
      assert.match(dry.repository, /repo$/);
    }
  } finally { await r.cleanup(); }
});

test("a shaper whose dry run is not ok stays registered and off, and the step fails with the fix", async () => {
  const r = await rig();
  try {
    await r.shapingOn();
    write(join(r.manifests, "selector.json"), SELECTOR);
    assert.equal((await runShapersStep(r.options({ caller: "ada" }))).status, "ok");
    // A re-run replaces the working shaper, which stores it off, and the server is now unreachable.
    r.daemon.shaping.setDryRun(() => ({ outcome: "unavailable", reason: "connect ECONNREFUSED" }));
    const result = await runShapersStep(r.options());
    assert.equal(result.status, "failed");
    assert.match(result.message, /acme-guidance is registered and off: its dry run in repo was unavailable: connect ECONNREFUSED \(it was on; replacing it switched it off\)/);
    assert.match(result.message, /run `mctl setup --shapers .*` again/);
    assert.equal(r.daemon.shaping.state.overrides["acme-guidance"], false);
    // Degraded is a reply, but not an ok one: it stays off too.
    r.daemon.shaping.setDryRun(() => ({ outcome: "degraded" }));
    assert.equal((await runShapersStep(r.options())).status, "failed");
    assert.equal(r.daemon.shaping.state.overrides["acme-guidance"], false);
  } finally { await r.cleanup(); }
});

test("a declared caller is kept; with none, a shaper that sends {caller.user} stops the step before any write", async () => {
  const r = await rig();
  try {
    await r.shapingOn();
    write(join(r.manifests, "selector.json"), SELECTOR);
    const refused = await runShapersStep(r.options());
    assert.equal(refused.status, "failed");
    assert.match(refused.message, /acme-guidance send \{caller.user\}, and no caller identity is declared; run `mctl setup --shapers <path> --caller <your username>`/);
    assert.equal(shapingWrites(r.daemon).length, 0);

    r.daemon.shaping.state.caller = "grace";
    const kept = await runShapersStep(r.options({ caller: "ada" }));
    assert.equal(kept.status, "ok", kept.message);
    assert.match(kept.message, /kept the declared caller grace/);
    assert.equal(r.daemon.shaping.state.caller, "grace");
  } finally { await r.cleanup(); }
});

test("a shaper that sends no caller needs none declared", async () => {
  const r = await rig();
  try {
    await r.shapingOn();
    write(join(r.manifests, "gatherer.json"), GATHERER);
    const result = await runShapersStep(r.options());
    assert.equal(result.status, "ok", result.message);
    assert.equal(r.daemon.shaping.state.caller, "");
  } finally { await r.cleanup(); }
});

test("manifests are read from a file, *.json files and shapers-folder entries, all or none", async () => {
  const r = await rig();
  try {
    write(join(r.manifests, "b.json"), SELECTOR);
    mkdirSync(join(r.manifests, "a-entry"));
    write(join(r.manifests, "a-entry", "shaper.json"), GATHERER);
    write(join(r.manifests, ".hidden.json"), "not json");
    write(join(r.manifests, "notes.txt"), "ignored");
    const folder = await loadManifests(r.manifests);
    assert.ok(folder.ok);
    assert.deepEqual(folder.manifests.map((m) => m.shaper.id), ["repo-notes", "acme-guidance"]);
    const single = await loadManifests(join(r.manifests, "b.json"));
    assert.ok(single.ok);
    assert.equal(single.manifests.length, 1);

    write(join(r.manifests, "c.json"), SELECTOR);
    const twins = await loadManifests(r.manifests);
    assert.ok(!twins.ok);
    assert.match(twins.message, /both declare the shaper id acme-guidance/);
  } finally { await r.cleanup(); }
});

test("a manifest that cannot be registered is refused before anything is written", async () => {
  const r = await rig();
  try {
    await r.shapingOn();
    const cases: Array<[unknown, RegExp]> = [
      ["{ nope", /is not JSON/],
      [{ ...GATHERER, stage: "later" }, /is not a shaper manifest: stage/],
      // A `./` program resolves only inside a shapers-folder entry, which a registration has not.
      [{ id: "local-notes", label: "Local", stage: "gather", transport: { type: "command", command: "./run" } }, /cannot be registered/],
    ];
    for (const [manifest, expected] of cases) {
      write(join(r.manifests, "only.json"), manifest);
      const result = await runShapersStep(r.options({ caller: "ada" }));
      assert.equal(result.status, "failed");
      assert.match(result.message, expected);
    }
    assert.equal(shapingWrites(r.daemon).length, 0);
    assert.match((await runShapersStep(r.options({ shapers: join(r.manifests, "missing") }))).message, /is not a file or folder/);
    assert.match((await runShapersStep(r.options({ cwd: r.manifests }))).message, /is not in a git repository/);
  } finally { await r.cleanup(); }
});

test("doctor reads the flag, the caller and each shaper's switch, and never dry-runs", async () => {
  const r = await rig();
  try {
    const deps = resolveDeps(r.options().deps);
    // Off: all three are still reported, the two that need the route saying why they cannot run.
    const off = await checkShaping(deps);
    assert.deepEqual(off.map((c) => [c.name, c.status]), [["shaping-flag", "fail"], ["shaping-caller", "fail"], ["shaping-shapers", "fail"]]);
    assert.match(off[0]!.message, /task shaping is off/);
    assert.match(off[1]!.message, /^cannot be checked/);
    await r.shapingOn();
    assert.deepEqual((await checkShaping(deps)).map((c) => [c.name, c.status]), [["shaping-flag", "ok"], ["shaping-caller", "ok"], ["shaping-shapers", "ok"]]);

    // Registered by hand, off, and sending a caller nobody declared.
    await r.daemon.handle("PUT", "/api/shaping", { kind: "upsert", shaper: SELECTOR }, { "x-harness-token": FAKE_TOKEN });
    const broken = await checkShaping(deps);
    assert.deepEqual(broken.map((c) => [c.name, c.status]), [["shaping-flag", "ok"], ["shaping-caller", "fail"], ["shaping-shapers", "warn"]]);
    assert.match(broken[2]!.message, /acme-guidance is registered and switched off/);
    assert.equal(r.daemon.shaping.dryRuns.length, 0);
  } finally { await r.cleanup(); }
});

test("setup takes --shapers and --caller once each, and refuses pairings that mean nothing", () => {
  assert.deepEqual(parseSetupArgs([]), { ok: true, off: false });
  assert.deepEqual(parseSetupArgs(["--shapers", "./m", "--caller=ada"]), { ok: true, off: false, shapers: "./m", caller: "ada" });
  assert.deepEqual(parseSetupArgs(["--shapers=./m"]), { ok: true, off: false, shapers: "./m" });
  for (const [args, expected] of [
    [["--shapers"], /--shapers needs a value/],
    [["--shapers", "--off"], /--shapers needs a value/],
    [["--shapers", "a", "--shapers", "b"], /unexpected argument --shapers/],
    [["--off", "--shapers", "a"], /--off turns setup off/],
    [["--caller", "ada"], /pass both/],
    [["--mod"], /v1 is retired/],
  ] as const) {
    const parsed = parseSetupArgs(args);
    assert.ok(!parsed.ok);
    assert.match(parsed.message, expected);
  }
});
