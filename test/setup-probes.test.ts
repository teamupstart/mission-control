import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import type { PipelineProbe } from "../src/shared/pipeline.ts";
import type { TerminalTargetView } from "../src/shared/terminal.ts";
import {
  CMUX_APP_REMEDY,
  CMUX_SOCKET_CONTROL_REMEDY,
  CODERABBIT_CHECK_REMEDY,
  HERDR_DESKTOP_OPEN_REMEDY,
  HERDR_SERVER_REMEDY,
  ACTIVE_SETUP_DEPENDENCY_IDS,
  SETUP_DEPENDENCY_INFO,
  SETUP_FAMILY_IDS,
  type ActiveSetupDependencyId,
  setupReadingFlags,
} from "../src/shared/setup-catalog.ts";
import { SETUP_PROBES, setupChecksView, setupProbeResult } from "../src/server/setup/index.ts";
import { VOICE_MODEL_STATE_NONE, type VoiceModelState } from "../src/shared/voice.ts";
import { VOICE_MICROPHONE_NOT_CHECKED, type VoiceMicrophoneReading } from "../src/shared/voice-models.ts";
import type { SetupDeps } from "../src/server/setup/types.ts";
import { installedPluginsRead } from "../src/server/plugins/installed-plugins.ts";
import { stubRun } from "../src/server/util/exec.ts";
import { ACLI_TIMEOUT_MS } from "../src/server/task-sources/jira-acli.ts";
import { AGY_PROBE_TIMEOUT_MS } from "../src/server/setup/agy.ts";
import { tempDir } from "./temp-root.mjs";

/**
 * What `agy usage --json` prints when signed in (shape measured on agy 1.5.25), quota included
 * so a test can check Setup never repeats it.
 */
const AGY_USAGE_SIGNED_IN = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t42%\t2026-12-13T20:07:43Z\n",
  command: { name: "usage", data: { groups: [{ name: "Gemini Models", buckets: [{ id: "gemini-weekly", name: "Weekly Limit Remaining", remaining_fraction: 0.42 }] }] } },
});
/** What it prints, on stdout with exit 1, when signed out. */
const AGY_USAGE_SIGNED_OUT = "Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.\n";

/** The fixture `agy`: a version, and a signed-in account. */
function agyAnswer(argv: readonly string[]): string {
  return argv[0] === "--version" ? "1.5.28\n" : AGY_USAGE_SIGNED_IN;
}

/** What `acli jira auth status` prints when signed in, with the account address it carries. */
const ACLI_SIGNED_IN = "✓ Authenticated\n  Site: example.atlassian.net\n  Email: operator@example.invalid\n  Authentication Type: oauth\n";

function conductor(found = true): PipelineProbe {
  return {
    provider: "ai-conductor",
    found,
    bin: "conduct-ts",
    binPath: found ? "/tools/conduct-ts" : null,
    version: found ? "1.2.3" : null,
    registryPath: "/home/.ai-conductor/registry.json",
    projects: [],
    error: found ? null : "missing",
    checkedAt: 1,
  };
}

function deps(overrides: Partial<SetupDeps> = {}): SetupDeps {
  return {
    mcpTrust: () => ({ state: "satisfied", evidence: "fixture MCP trust" }),
    environment: {
      homeDir: "/home/operator",
      readText: async () => ({ ok: false, missing: true, reason: "missing" }),
      subdirectories: async () => [],
      isExecutable: async () => true,
    },
    agentBin: (agent) => `/tools/${agent}`,
    installedBackend: async (id) => `/tools/${id}`,
    herdrServer: async () => ({ state: "ready", socket: "/run/herdr.sock", version: "0.9.0" }),
    cmuxControl: async () => ({ state: "ready", accessMode: "allowAll" }),
    herdrDesktop: async () => ({ core: { state: "ready", version: "0.1.23" }, window: "open" }),
    ghBin: () => "/tools/gh",
    resolveBinPath: async (bin) => bin === "droid" ? "/tools/droid" : bin === "coderabbit" ? "/tools/coderabbit" : bin === "node" ? "/tools/node" : bin === "acli" ? "/tools/acli" : bin === "agy" ? "/tools/agy" : bin.startsWith("/tools/") ? bin : null,
    runCommand: async (bin, argv) => stubRun({ stdout: bin === "/tools/coderabbit" ? argv[0] === "--version" ? "0.9.1" : JSON.stringify({type:"status", authenticated:true}) : bin === "/tools/node" ? "24.0.0" : bin === "/tools/acli" ? ACLI_SIGNED_IN : bin === "/tools/agy" ? agyAnswer(argv) : "Logged in to github.com account operator", stderr: "", code: 0 }),
    installedPlugins: async () => ({
      ok: true,
      plugins: [{ plugin: "one", marketplace: "official", version: "1", installPath: "/plugins/one" }],
      recordPath: "/home/operator/.claude/plugins/installed_plugins.json",
    }),
    skills: () => ({ enabled: true, readable: true, configured: 2, directories: ["/home/operator/.claude/skills"], problems: [] }),
    conductorProbe: async () => conductor(),
    terminalTargets: () => [
      { id: "cmux", label: "cmux", glyph: "", blurb: "New workspace.", detail: null, unavailable: null },
      { id: "macos-terminal", label: "macOS Terminal", glyph: "", blurb: "New window.", detail: null, unavailable: null },
    ],
    repositoryIndex: async () => ({ repoCount: 2, directories: [{ path: "~/workspace", status: "ok", repoCount: 2 }] }),
    environmentChecks: async () => [],
    readBannerDismissal: () => ({ firstLaunchAcknowledged: false, acknowledged: [] }),
    writeBannerDismissal: () => {},
    // Every probe is under test here, ai-conductor's included, though the shipped build hides
    // it. `conductor-integration-switch.test.ts` pins the hidden reading.
    conductorIntegration: () => true,
    // And every flag-gated family (Voice), with every flag on.
    flagEnabled: () => true,
    factoryKeyPresent: async () => true,
    voiceModel: () => ({
      status: "ready",
      backend: "fluidaudio",
      revision: "fixture-revision",
      totalBytes: 10,
      doneBytes: 10,
      bytesPerSecond: null,
      directory: "/home/operator/.mission-control/voice/models/fluidaudio/fixture-revision",
      error: null,
    }),
    voiceMicrophone: () => ({ permission: "granted", source: "listener" }),
    ...overrides,
  };
}

/** One probe, normalized: a probe may answer with a status or with a status and a remedy. */
async function probed(id: ActiveSetupDependencyId, overrides: Partial<SetupDeps> = {}) {
  return setupProbeResult(await SETUP_PROBES[id](deps(overrides)));
}

/** The status alone, which is what every probe but Herdr's has to say. */
async function probe(id: ActiveSetupDependencyId, overrides: Partial<SetupDeps> = {}) {
  return (await probed(id, overrides)).status;
}

test("every dependency probe can report satisfied evidence", async () => {
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const status = await probe(id);
    assert.equal(status.state, "satisfied", id);
    assert.ok("evidence" in status && status.evidence.length > 0, id);
  }
});

test("one fresh PATH snapshot precedes the concurrent Setup probes", async () => {
  let refreshes = 0;
  let refreshed = false;
  await setupChecksView(deps({
    refreshPath: async () => {
      refreshes += 1;
      refreshed = true;
    },
    resolveBinPath: async (bin) => {
      assert.equal(refreshed, true, bin);
      return bin.startsWith("/tools/") ? bin : null;
    },
  }));
  assert.equal(refreshes, 1);
});

test("Setup exposes positive Pi prerequisite readiness for runtime gating", async () => {
  const view = await setupChecksView(deps({
    executableDiagnostic: async (id) => id === "pi"
      ? { path: "/selected/pi", source: "PATH" }
      : null,
    environmentChecks: async () => [{
      id: "pi-extension",
      label: "Pi extension",
      warning: null,
      detail: null,
      ready: true,
    }],
  }));
  assert.equal(view.piCliReady, true);
  assert.equal(view.piExtensionReady, true);
});

test("Node Setup checks the selected executable, shares the installer floor, and recovers", async () => {
  for (const version of ["18.20.0", "22.0.0", "23.11.0", "24.0.0", "26.0.0"]) {
    const status = await probe("node-runtime", {
      executableDiagnostic: async (id) => {
        assert.equal(id, "node");
        return { path: "/selected/node", source: "operator override" };
      },
      runCommand: async (bin, args) => {
        assert.equal(bin, "/selected/node");
        assert.deepEqual(args, ["-p", "process.versions.node"]);
        return stubRun({ stdout: version, stderr: "", code: 0 });
      },
    });
    if (Number(version.split(".")[0]) < 24) {
      assert.equal(status.state, "needs-setup");
      if (status.state === "needs-setup") {
        assert.ok(status.why.includes(version));
        assert.match(status.why, /requires Node.js 24 or newer/);
        assert.match(status.why, /Re-check/);
        assert.match(status.why, /MISSION_NODE_BIN.*restart Mission Control/);
      }
    } else {
      assert.deepEqual(status, { state: "satisfied", evidence: `/selected/node (Node.js ${version})`, source: "operator override" });
    }
  }
});

test("Node Setup reports missing and unverifiable runtimes without a false Ready", async () => {
  const missing = await probe("node-runtime", {
    resolveBinPath: async () => null,
    runCommand: async () => { throw Error("must not run a missing executable"); },
  });
  assert.equal(missing.state, "needs-setup");
  if (missing.state === "needs-setup") assert.match(missing.why, /could not be found.*requires Homebrew/);
  for (const result of [
    stubRun({ stdout: "not Node", stderr: "", code: 0 }),
    stubRun({ stdout: "24.fake", stderr: "", code: 0 }),
    stubRun({ stdout: "24.0.0", stderr: "failed", code: 1 }),
    { ...stubRun({ stdout: "24.0.0", stderr: "timeout", code: null }), outcomeUnknown: true },
    { ...stubRun({ stdout: "24.0.0", stderr: "overflow", code: 0 }), overflowed: true },
  ]) {
    const status = await probe("node-runtime", { runCommand: async () => result });
    assert.equal(status.state, "unknown");
    if (status.state === "unknown") assert.match(status.why, /could not verify.*Re-check/);
  }
});

test("missing, needs-setup, and unknown stay distinct", async () => {
  assert.deepEqual(
    await probe("claude-cli", { resolveBinPath: async () => null }),
    { state: "missing" },
  );
  const auth = await probe("gh-auth", {
    runCommand: async () => stubRun({ stdout: "", stderr: "not logged in", code: 1 }),
  });
  assert.equal(auth.state, "needs-setup");
  const timeout = await probe("gh-auth", {
    runCommand: async () => ({ ...stubRun({ stdout: "", stderr: "timed out", code: null }), outcomeUnknown: true }),
  });
  assert.equal(timeout.state, "unknown");
  const plugin = await probe("claude-plugins", {
    installedPlugins: async () => ({ ok: false, missing: false, reason: "EACCES", recordPath: "/record" }),
  });
  assert.deepEqual(plugin, { state: "unknown", why: "Claude Code's plugin record could not be read.", evidence: "EACCES" });
});

test("GitHub quota and network errors leave setup authentication unknown", async () => {
  for (const stderr of ["TLS handshake timeout", "gh: API rate limit already exceeded (HTTP 403)"]) {
    const status = await probe("gh-auth", {
      processEnv: () => ({ GH_TOKEN: "setup-probe-fixture" }),
      runCommand: async () => stubRun({ code: 1, stdout: "", stderr }),
    });
    assert.deepEqual(status, { state: "unknown", why: "GitHub authentication could not be checked.", evidence: null });
  }
});

test("gh auth names a token the login shell sets but the desktop launch did not inherit", async () => {
  const loggedOut = async () => stubRun({ stdout: "", stderr: "You are not logged into any GitHub hosts. To log in, run: gh auth login", code: 1 });
  const asked: string[][] = [];
  const shellSets = (set: string[]) => async (names: readonly string[]) => {
    asked.push([...names]);
    return set.filter((name) => names.includes(name));
  };
  const hinted = await probe("gh-auth", { runCommand: loggedOut, processEnv: () => ({}), loginShellVariableNames: shellSets(["GITHUB_TOKEN"]) });
  assert.equal(hinted.state, "needs-setup");
  assert.equal(
    hinted.state === "needs-setup" && hinted.why,
    "The GitHub CLI is installed but is not authenticated to github.com. Your login shell sets GITHUB_TOKEN, but Mission Control was not started from that shell, so the gh it runs cannot see it. Store the login in gh itself: in a terminal, run `env -u GITHUB_TOKEN gh auth login`, then press Re-check.",
  );
  assert.deepEqual(asked, [["GH_TOKEN", "GITHUB_TOKEN"]]);

  const both = await probe("gh-auth", { runCommand: loggedOut, processEnv: () => ({}), loginShellVariableNames: shellSets(["GH_TOKEN", "GITHUB_TOKEN"]) });
  assert.match(both.state === "needs-setup" ? both.why : "", /sets GH_TOKEN and GITHUB_TOKEN.*cannot see them.*`env -u GH_TOKEN -u GITHUB_TOKEN gh auth login`/);

  // A token the daemon already has, under either name, is one gh rejected rather than the
  // launch gap, so the login shell is not asked. Unsetting only the shell's name would leave
  // the daemon's token in place.
  for (const processEnv of [{ GH_TOKEN: "x", GITHUB_TOKEN: "y" }, { GH_TOKEN: "x" }, { GITHUB_TOKEN: "y" }]) {
    asked.length = 0;
    const inherited = await probe("gh-auth", { runCommand: loggedOut, processEnv: () => processEnv, loginShellVariableNames: shellSets(["GH_TOKEN", "GITHUB_TOKEN"]) });
    assert.equal(inherited.state === "needs-setup" && inherited.why, "The GitHub CLI is installed but is not authenticated to github.com.", JSON.stringify(processEnv));
    assert.deepEqual(asked, [], JSON.stringify(processEnv));
  }

  for (const loginShellVariableNames of [shellSets([]), async () => { throw new Error("login shell failed"); }]) {
    const plain = await probe("gh-auth", { runCommand: loggedOut, processEnv: () => ({}), loginShellVariableNames });
    assert.equal(plain.state === "needs-setup" && plain.why, "The GitHub CLI is installed but is not authenticated to github.com.");
  }

  // A signed-in gh never consults the login shell.
  asked.length = 0;
  assert.equal((await probe("gh-auth", { processEnv: () => ({}), loginShellVariableNames: shellSets(["GITHUB_TOKEN"]) })).state, "satisfied");
  assert.deepEqual(asked, []);
});

test("an unsupported Herdr host is actionable without probing installation", async () => {
  let installationProbes = 0;
  const status = await probe("herdr", {
    backendUnsupported: (id) => id === "herdr" ? "Herdr integration is supported on macOS and Linux only" : null,
    installedBackend: async () => {
      installationProbes += 1;
      return "/tools/herdr";
    },
  });
  assert.deepEqual(status, {
    state: "needs-setup",
    why: "Herdr integration is supported on macOS and Linux only",
    evidence: null,
  });
  assert.equal(installationProbes, 0);
});

test("an installed Herdr with a stopped server is needs-setup, and offers the start", async () => {
  const stopped = await probed("herdr", {
    herdrServer: async () => ({ state: "stopped", socket: "/run/herdr.sock" }),
  });
  assert.deepEqual(stopped.status, {
    state: "needs-setup",
    why: "Herdr is installed but its default server is not running. Mission Control cannot list, open, or type into Herdr workspaces until it starts.",
    evidence: "/tools/herdr",
  });
  assert.deepEqual(stopped.remedy, HERDR_SERVER_REMEDY);

  const running = await probed("herdr");
  assert.deepEqual(running.status, { state: "satisfied", evidence: "/tools/herdr (server 0.9.0)" });
  assert.equal(running.remedy, undefined);
});

test("a missing Herdr keeps the catalog install remedy and never probes its server", async () => {
  let serverProbes = 0;
  const missing = await probed("herdr", {
    installedBackend: async () => null,
    herdrServer: async () => {
      serverProbes += 1;
      return { state: "stopped", socket: "/run/herdr.sock" };
    },
  });
  assert.deepEqual(missing.status, { state: "missing" });
  assert.equal(missing.remedy, undefined);
  assert.equal(serverProbes, 0);
});

test("an incompatible Herdr server is not offered a start it cannot be repaired by", async () => {
  const incompatible = await probed("herdr", {
    herdrServer: async () => ({ state: "failed", error: "Herdr server is incompatible.", retryable: false }),
  });
  assert.deepEqual(incompatible.status, {
    state: "needs-setup",
    why: "Herdr server is incompatible.",
    evidence: "/tools/herdr",
  });
  assert.equal(incompatible.remedy, undefined);

  const unreadable = await probed("herdr", {
    herdrServer: async () => ({ state: "failed", error: "Herdr server status did not finish.", retryable: true }),
  });
  assert.deepEqual(unreadable.remedy, HERDR_SERVER_REMEDY);
});

test("an installed cmux that is closed or refusing is needs-setup, with the matching repair", async () => {
  // The reading this row used to give: cmux on PATH, so "satisfied", while every dispatch to
  // it was answered by an empty pane list. Both faults below produce exactly that, and they
  // are told apart because opening a running app and reconfiguring a closed one each repair
  // a fault the operator does not have.
  const closed = await probed("cmux", { cmuxControl: async () => ({ state: "stopped" }) });
  assert.deepEqual(closed.status, {
    state: "needs-setup",
    why: "cmux is installed but not running. Its control socket exists only while the app is open, so Mission Control cannot list, create, or type into cmux workspaces until it is.",
    evidence: "/tools/cmux",
  });
  assert.deepEqual(closed.remedy, CMUX_APP_REMEDY);

  const refused = await probed("cmux", { cmuxControl: async () => ({ state: "refused" }) });
  assert.deepEqual(refused.status, {
    state: "needs-setup",
    why: "cmux is running but its control socket only admits processes started inside cmux. Mission Control's daemon is not one, so every call it makes is denied until automation.socketControlMode is allowAll.",
    evidence: "/tools/cmux",
  });
  assert.deepEqual(refused.remedy, CMUX_SOCKET_CONTROL_REMEDY);

  const ready = await probed("cmux");
  assert.deepEqual(ready.status, {
    state: "satisfied",
    evidence: "/tools/cmux (socket control allowAll)",
  });
  assert.equal(ready.remedy, undefined);
});

test("a missing cmux keeps the catalog install remedy and never probes its socket", async () => {
  let controlProbes = 0;
  const missing = await probed("cmux", {
    installedBackend: async () => null,
    cmuxControl: async () => {
      controlProbes += 1;
      return { state: "stopped" };
    },
  });
  assert.deepEqual(missing.status, { state: "missing" });
  assert.equal(missing.remedy, undefined);
  assert.equal(controlProbes, 0);
});

test("a cmux socket that failed some other way is not offered a repair for a fault it does not have", async () => {
  const other = await probed("cmux", {
    cmuxControl: async () => ({ state: "failed", error: "cmux capabilities failed" }),
  });
  assert.deepEqual(other.status, {
    state: "needs-setup",
    why: "cmux capabilities failed",
    evidence: "/tools/cmux",
  });
  assert.equal(other.remedy, undefined);
});

test("a probe remedy overrides the catalog remedy on the row it repairs", async () => {
  const view = await setupChecksView(deps({
    herdrServer: async () => ({ state: "stopped", socket: "/run/herdr.sock" }),
  }));
  const herdr = view.rows.find((row) => row.rowId.source === "dependency" && row.rowId.id === "herdr");
  assert.deepEqual(herdr?.remedy, HERDR_SERVER_REMEDY);
  const wezterm = view.rows.find((row) => row.rowId.source === "dependency" && row.rowId.id === "wezterm");
  assert.deepEqual(wezterm?.remedy, SETUP_DEPENDENCY_INFO.wezterm.remedy);
});

test("an outdated GitHub CLI reports needs-setup, and a current one stays satisfied", async () => {
  const outdated = await probe("gh-cli", {
    runCommand: async () => stubRun({ stdout: "gh version 2.4.0 (2021-08-10)\n", stderr: "", code: 0 }),
  });
  assert.equal(outdated.state, "needs-setup");
  assert.match(outdated.state === "needs-setup" ? outdated.why : "", /2\.100\.0/);

  const current = await probe("gh-cli", {
    runCommand: async () => stubRun({ stdout: "gh version 2.100.0 (2024-01-01)\n", stderr: "", code: 0 }),
  });
  assert.deepEqual(current, { state: "satisfied", evidence: "/tools/gh" });

  const unparseable = await probe("gh-cli", {
    runCommand: async () => ({ ...stubRun({ stdout: "", stderr: "timed out", code: null }), outcomeUnknown: true }),
  });
  assert.equal(unparseable.state, "satisfied");

  const nonzeroExit = await probe("gh-cli", {
    runCommand: async () => stubRun({ stdout: "gh version 2.4.0 (2021-08-10)\n", stderr: "some other error", code: 1 }),
  });
  assert.deepEqual(nonzeroExit, { state: "satisfied", evidence: "/tools/gh" });
});

test("a schema-invalid Claude plugin record is unknown rather than missing", async () => {
  const pluginsDir = tempDir("mission-setup-plugins-");
  try {
    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: [] }),
      "utf8",
    );
    const reading = await installedPluginsRead(pluginsDir);
    const view = await setupChecksView(deps({ installedPlugins: async () => reading }));
    const row = view.rows.find(
      (candidate) => candidate.rowId.source === "dependency" && candidate.rowId.id === "claude-plugins",
    );

    assert.equal(row?.status.state, "unknown");
    assert.match(row?.status.state === "unknown" ? row.status.evidence ?? "" : "", /unsupported schema/);

    writeFileSync(
      join(pluginsDir, "installed_plugins.json"),
      JSON.stringify({ version: 2, plugins: {} }),
      "utf8",
    );
    const empty = await installedPluginsRead(pluginsDir);
    const emptyView = await setupChecksView(deps({ installedPlugins: async () => empty }));
    const emptyRow = emptyView.rows.find(
      (candidate) => candidate.rowId.source === "dependency" && candidate.rowId.id === "claude-plugins",
    );
    assert.equal(emptyRow?.status.state, "missing");
  } finally {
    rmSync(pluginsDir, { recursive: true, force: true });
  }
});

test("one thrown probe becomes its own unknown row", async () => {
  const view = await setupChecksView(deps({
    conductorProbe: async () => { throw new Error("broken probe"); },
  }));
  assert.equal(view.rows.length, ACTIVE_SETUP_DEPENDENCY_IDS.length + 2);
  const row = view.rows.find((candidate) => candidate.rowId.source === "dependency" && candidate.rowId.id === "ai-conductor");
  assert.equal(row?.status.state, "unknown");
  assert.match(row?.status.state === "unknown" ? row.status.why : "", /broken probe/);
  assert.equal(view.rows.find((candidate) => candidate.rowId.source === "dependency" && candidate.rowId.id === "claude-cli")?.status.state, "satisfied");
});

test("conductor provenance is reported only for the path that was probed", async () => {
  const status = await probe("ai-conductor", {
    executableDiagnostic: async () => ({ path: "/different/conduct-ts", source: "Login shell" }),
  });
  assert.deepEqual(status, {
    state: "satisfied",
    evidence: "/tools/conduct-ts 1.2.3",
  });
});

test("dependency rows project their catalog requirement without adding a second opinion", async () => {
  const view = await setupChecksView(deps());
  const familyIndexes = view.rows.map((row) => SETUP_FAMILY_IDS.indexOf(row.family));
  assert.deepEqual(familyIndexes, [...familyIndexes].sort((a, b) => a - b), "rendered rows remain family-grouped even though stable ids append");
  for (const id of ACTIVE_SETUP_DEPENDENCY_IDS) {
    const row = view.rows.find((candidate) => candidate.rowId.source === "dependency" && candidate.rowId.id === id);
    assert.equal(row?.requirement, SETUP_DEPENDENCY_INFO[id].requirement, id);
  }
});

test("the required terminal pair follows usable composition, not backend presence", async () => {
  const targets: TerminalTargetView[] = [
    { id: "tmux", label: "tmux", glyph: "", blurb: "", detail: null, unavailable: "install a terminal that can show one" },
  ];
  const view = await setupChecksView(deps({ terminalTargets: () => targets }));
  const tmux = view.rows.find((row) => row.rowId.source === "dependency" && row.rowId.id === "tmux");
  const pair = view.rows.find((row) => row.rowId.source === "derived");
  assert.equal(tmux?.status.state, "satisfied");
  assert.equal(pair?.status.state, "missing");
  assert.equal(pair?.requirement, "required");
});

function repositoriesRow(view: Awaited<ReturnType<typeof setupChecksView>>) {
  return view.rows.find((row) => row.rowId.source === "derived" && row.rowId.id === "indexed-repositories");
}

test("setup passes the repository check once at least one repository is detected", async () => {
  const view = await setupChecksView(deps());
  const row = repositoriesRow(view);
  assert.equal(row?.family, "repositories");
  assert.equal(row?.requirement, "required");
  assert.deepEqual(row?.status, { state: "satisfied", evidence: "2 repositories in ~/workspace" });
  assert.ok(!view.banner.attentionRowIds.some((id) => id.id === "indexed-repositories"));
});

test("no detected repository is a required setup gap that names what the walk saw", async () => {
  const empty = await setupChecksView(deps({
    repositoryIndex: async () => ({
      repoCount: 0,
      directories: [
        { path: "~/workspace", status: "ok", repoCount: 0 },
        { path: "~/code", status: "missing", repoCount: null },
      ],
    }),
  }));
  const row = repositoriesRow(empty);
  assert.equal(row?.status.state, "needs-setup");
  assert.match(row?.status.state === "needs-setup" ? row.status.why : "", /None of the 2 indexed directories holds a git repository/);
  assert.equal(row?.status.state === "needs-setup" ? row.status.evidence : null, "~/workspace (0 repositories), ~/code (missing)");
  assert.ok(empty.banner.attentionRowIds.some((id) => id.source === "derived" && id.id === "indexed-repositories"));
  assert.equal(empty.banner.visible, true);

  const nothingIndexed = repositoriesRow(await setupChecksView(deps({
    repositoryIndex: async () => ({ repoCount: 0, directories: [] }),
  })));
  assert.equal(nothingIndexed?.status.state, "needs-setup");
  assert.match(nothingIndexed?.status.state === "needs-setup" ? nothingIndexed.status.why : "", /No directories are indexed/);
});

test("an unreadable repository index is unknown rather than a pass", async () => {
  const row = repositoriesRow(await setupChecksView(deps({
    repositoryIndex: async () => { throw new Error("scan exploded"); },
  })));
  assert.equal(row?.status.state, "unknown");
  assert.match(row?.status.state === "unknown" ? row.status.why : "", /scan exploded/);
});

test("external Node gaps remain feature-scoped, preserve acknowledgements, and cannot hide required gaps", async () => {
  const acknowledgement = {source:"dependency" as const,id:"node-runtime" as const};
  let writes = 0;
  const view = await setupChecksView(deps({
    runtime: () => ({origin:"bundled",node:"24.1.0",electron:"43.0.0",executable:"/app/engine"}),
    executableDiagnostic: async id => id === "node" ? null : {path:`/tools/${id}`,source:"configured"},
    terminalTargets: () => [],
    readBannerDismissal: () => ({firstLaunchAcknowledged:true,acknowledged:[acknowledgement]}),
    writeBannerDismissal: () => writes++,
  }));
  assert.equal(view.runtime?.origin,"bundled");
  assert.equal(view.rows.find(row => row.rowId.id === "node-runtime")?.status.state,"needs-setup");
  assert.ok(!view.banner.attentionRowIds.some(row=>row.id==="node-runtime"));
  assert.ok(view.banner.attentionRowIds.some(row=>row.id==="terminal-pair"));
  assert.equal(view.banner.visible,true);
  assert.equal(writes,0,"existing node dismissal remains readable without resetting other records");
  const first = await setupChecksView(deps({resolveBinPath:async bin=>bin === "node" ? null : bin}));
  assert.equal(first.banner.visible,true,"first-launch guidance remains present");
});

test("the Atlassian CLI rows report its path, its site, and never the account address", async () => {
  const cli = await probe("acli-cli");
  assert.deepEqual(cli, { state: "satisfied", evidence: "/tools/acli" });
  const auth = await probe("acli-auth", { acliSourceSites: () => ["example.atlassian.net"] });
  assert.deepEqual(auth, { state: "satisfied", evidence: "Signed in to example.atlassian.net" });
  assert.doesNotMatch(JSON.stringify(auth), /operator@example\.invalid/);
  // The sign-in row is a Jira-family row with a runnable sign-in, not a link.
  assert.equal(SETUP_DEPENDENCY_INFO["acli-auth"].family, "jira");
  const remedy = SETUP_DEPENDENCY_INFO["acli-auth"].remedy;
  assert.equal(remedy.kind, "command");
  assert.equal(remedy.kind === "command" && remedy.purpose, "sign-in");
  assert.deepEqual(remedy.kind === "command" && remedy.argv, ["acli", "jira", "auth", "login", "--web"]);
});

test("the CodeRabbit rows split install from sign-in, the way acli's do", async () => {
  // Installed and new enough reads as installed; the sign-in row answers authentication.
  assert.deepEqual(await probe("coderabbit-cli"), { state: "satisfied", evidence: "/tools/coderabbit (CodeRabbit 0.9.1)" });
  assert.deepEqual(await probe("coderabbit-auth"), { state: "satisfied", evidence: "Stored CodeRabbit authentication is ready" });

  // No sign-in is offered before the CLI is usable: the route would refuse it while the CLI is
  // missing, and an obsolete CLI is not one to sign in with. The row carries no command.
  const absent = await probed("coderabbit-auth", { resolveBinPath: async () => null, executableDiagnostic: async () => null });
  assert.equal(absent.status.state, "needs-setup");
  assert.match("why" in absent.status ? absent.status.why : "", /Install the CodeRabbit CLI first/);
  assert.deepEqual(absent.remedy, CODERABBIT_CHECK_REMEDY);

  const signedOut = (argv: readonly string[]) => stubRun({
    stdout: argv[0] === "--version" ? "0.9.1" : JSON.stringify({ type: "status", authenticated: false }),
    stderr: "", code: 0,
  });
  // A signed-out CLI is still installed: the install row stays ready, the sign-in row asks.
  assert.equal((await probe("coderabbit-cli", { runCommand: async (_bin, argv) => signedOut(argv) })).state, "satisfied");
  const loggedOut = await probe("coderabbit-auth", { runCommand: async (_bin, argv) => signedOut(argv) });
  assert.deepEqual(loggedOut, { state: "needs-setup", why: "The CodeRabbit CLI is installed but not signed in.", evidence: "/tools/coderabbit" });

  // A probe that cannot tell is not a sign-out. It keeps its own diagnostic, but neither
  // advises nor offers a login for a sign-in state nobody read: the remedy becomes the CLI
  // guide, never the sign-in command or a second install.
  const inconclusive = (why: string) => ({
    status: { state: "unknown", why, evidence: "/tools/coderabbit" },
    remedy: CODERABBIT_CHECK_REMEDY,
  });
  // The path is shell-quoted, so the suggested command still runs from a path with spaces.
  const UNAVAILABLE = "CodeRabbit authentication is unavailable. Press Re-check; if it persists, run `'/tools/coderabbit' 'auth' 'status'` to see why.";
  const UNCONFIRMED = "CodeRabbit stored authentication could not be confirmed. Press Re-check; if it persists, run `'/tools/coderabbit' 'auth' 'status'` to see why.";
  const answering = (auth: { stdout: string; code: number }) => async (_bin: string, argv: readonly string[]) =>
    argv[0] === "--version" ? stubRun({ stdout: "0.9.1", stderr: "", code: 0 }) : stubRun({ ...auth, stderr: "boom" });
  for (const [label, auth, why] of [
    ["a failing command", { stdout: "", code: 1 }, UNAVAILABLE],
    ["an unparseable answer", { stdout: "not json", code: 0 }, UNCONFIRMED],
    // Beside a signed-in status, so the case fails if the error guard is removed.
    ["an error event", {
      stdout: [JSON.stringify({ type: "status", authenticated: true }), JSON.stringify({ type: "error", message: "rate limited" })].join("\n"),
      code: 0,
    }, UNCONFIRMED],
  ] as const) {
    const reading = await probed("coderabbit-auth", { runCommand: answering(auth) });
    assert.deepEqual(reading, inconclusive(why), label);
    assert.doesNotMatch(why, /auth login/, label);
  }
  // A confirmed sign-out keeps the catalog's sign-in action.
  assert.equal((await probed("coderabbit-auth", { runCommand: async (_bin, argv) => signedOut(argv) })).remedy, undefined);
  // Isolates `outcomeUnknown`: the same clean, signed-in answer is Ready without the flag and
  // Unknown with it, so the test fails if the probe stops honouring a timeout.
  const signedInAnswer = (outcomeUnknown: boolean) => async (_bin: string, argv: readonly string[]) => argv[0] === "--version"
    ? stubRun({ stdout: "0.9.1", stderr: "", code: 0 })
    : { ...stubRun({ stdout: JSON.stringify({ type: "status", authenticated: true }), stderr: "", code: 0 }), outcomeUnknown };
  assert.equal((await probe("coderabbit-auth", { runCommand: signedInAnswer(false) })).state, "satisfied");
  assert.deepEqual(await probed("coderabbit-auth", { runCommand: signedInAnswer(true) }), inconclusive(UNAVAILABLE));
  // An explicit action_required is the CLI saying it needs a login.
  const actionRequired = await probe("coderabbit-auth", { runCommand: answering({ stdout: JSON.stringify({ type: "action_required" }), code: 0 }) });
  assert.equal(actionRequired.state, "needs-setup");

  // A version that could not be read is not an old version, and not a reason to install a
  // second copy or to sign in: both rows read Unknown and offer the CLI guide.
  const versionTimesOut = async (_bin: string, argv: readonly string[]) => argv[0] === "--version"
    ? { ...stubRun({ stdout: "0.9.1", stderr: "", code: 0 }), outcomeUnknown: true }
    : stubRun({ stdout: JSON.stringify({ type: "status", authenticated: true }), stderr: "", code: 0 });
  assert.deepEqual(await probed("coderabbit-cli", { runCommand: versionTimesOut }), {
    status: {
      state: "unknown",
      why: "The CodeRabbit CLI at /tools/coderabbit did not report a readable version, so Mission Control cannot tell whether it is 0.9.1 or newer. Press Re-check; if it persists, run `'/tools/coderabbit' '--version'` to see why.",
      evidence: "/tools/coderabbit",
    },
    remedy: CODERABBIT_CHECK_REMEDY,
  });
  assert.deepEqual(await probed("coderabbit-auth", { runCommand: versionTimesOut }), {
    status: {
      state: "unknown",
      why: "The CodeRabbit CLI did not report a readable version, so its sign-in was not checked. Press Re-check once it answers.",
      evidence: "/tools/coderabbit",
    },
    remedy: CODERABBIT_CHECK_REMEDY,
  });
  // A confirmed old version names the binary the daemon selected, since installing the cask
  // elsewhere would leave a per-user install selected.
  // Nor is the cask offered for it, which would install a second copy and leave this one selected.
  const oldCli = await probed("coderabbit-cli", { runCommand: async () => stubRun({ stdout: "0.8.0", stderr: "", code: 0 }) });
  assert.deepEqual(oldCli, {
    status: {
      state: "needs-setup",
      why: "CodeRabbit 0.8.0 at /tools/coderabbit is older than 0.9.1. Upgrade that binary, or set MISSION_CODERABBIT_BIN to a newer CLI, then press Re-check.",
      evidence: "/tools/coderabbit",
    },
    remedy: CODERABBIT_CHECK_REMEDY,
  });
  // A missing CLI still gets the Homebrew install.
  assert.equal((await probed("coderabbit-cli", { resolveBinPath: async () => null, executableDiagnostic: async () => null })).remedy, undefined);

  const old = await probed("coderabbit-auth", { runCommand: async () => stubRun({ stdout: "0.8.0", stderr: "", code: 0 }) });
  assert.match("why" in old.status ? old.status.why : "", /Upgrade the CodeRabbit CLI to 0\.9\.1 or newer first/);
  assert.deepEqual(old.remedy, CODERABBIT_CHECK_REMEDY);
});

test("one Setup check reads the CodeRabbit version once, so its two rows cannot disagree", async () => {
  // The first --version answers 0.9.1 and any later one would time out. Both rows must come
  // from the first: a ready CLI row beside a sign-in row withheld for an unreadable version
  // is the disagreement this guards.
  let versionReads = 0;
  const view = await setupChecksView(deps({
    runCommand: async (bin, argv) => {
      if (bin === "/tools/coderabbit" && argv[0] === "--version") {
        versionReads += 1;
        return versionReads === 1
          ? stubRun({ stdout: "0.9.1", stderr: "", code: 0 })
          : { ...stubRun({ stdout: "", stderr: "", code: 1 }), outcomeUnknown: true };
      }
      if (bin === "/tools/coderabbit") return stubRun({ stdout: JSON.stringify({ type: "status", authenticated: true }), stderr: "", code: 0 });
      return stubRun({ stdout: bin === "/tools/node" ? "24.0.0" : bin === "/tools/acli" ? ACLI_SIGNED_IN : "Logged in to github.com account operator", stderr: "", code: 0 });
    },
  }));
  const row = (id: string) => view.rows.find((r) => r.rowId.source === "dependency" && r.rowId.id === id)!;
  assert.equal(versionReads, 1);
  assert.equal(row("coderabbit-cli").status.state, "satisfied");
  assert.equal(row("coderabbit-auth").status.state, "satisfied");
});

test("the acli sign-in row names the missing install, the missing login, and the wrong site", async () => {
  const absent = await probe("acli-auth", { resolveBinPath: async () => null, executableDiagnostic: async () => null });
  assert.equal(absent.state, "needs-setup");
  assert.match("why" in absent ? absent.why : "", /Install the Atlassian CLI first/);

  const loggedOut = await probe("acli-auth", {
    runCommand: async () =>
      stubRun({ stdout: "", stderr: "✗ Error: unauthorized: use 'acli jira auth login' to authenticate (operator@example.invalid)\nmore", code: 1 }),
  });
  assert.equal(loggedOut.state, "needs-setup");
  assert.match("why" in loggedOut ? loggedOut.why : "", /installed but not signed in to Jira/);
  assert.ok("evidence" in loggedOut && loggedOut.evidence);
  assert.doesNotMatch(loggedOut.evidence, /operator@example\.invalid|more/);

  const elsewhere = await probe("acli-auth", { acliSourceSites: () => ["example.atlassian.net", "other.atlassian.net"] });
  assert.equal(elsewhere.state, "needs-setup");
  assert.match("why" in elsewhere ? elsewhere.why : "", /signed in to example\.atlassian\.net, but a Jira source reads other\.atlassian\.net\. Run `acli jira auth switch --site other\.atlassian\.net`/);

  const silent = await probe("acli-auth", {
    runCommand: async () => ({ ...stubRun({ stdout: "", stderr: "", code: null }), outcomeUnknown: true }),
  });
  assert.equal(silent.state, "unknown");

  const siteless = await probe("acli-auth", {
    runCommand: async () => stubRun({ stdout: "✓ Authenticated\n", stderr: "", code: 0 }),
  });
  assert.equal(siteless.state, "unknown");
});

test("the acli sign-in probe gives auth status the sweep's own time budget", async () => {
  const budgets: (number | undefined)[] = [];
  await probe("acli-auth", {
    runCommand: async (_bin, _argv, _env, timeoutMs) => {
      budgets.push(timeoutMs);
      return stubRun({ stdout: ACLI_SIGNED_IN, stderr: "", code: 0 });
    },
  });
  assert.deepEqual(budgets, [ACLI_TIMEOUT_MS]);
});

test("an acli status failure that is not a sign-out asks for a sign-in, with a scrubbed diagnostic", async () => {
  const broken = await probe("acli-auth", {
    runCommand: async () => stubRun({
      stdout: "",
      stderr: "✗ Error: keychain read failed for operator@example.invalid token=abcdef0123456789abcdef\nsecond line",
      code: 1,
    }),
  });
  assert.equal(broken.state, "needs-setup");
  assert.equal("why" in broken ? broken.why : "", "The Atlassian CLI could not report a Jira sign-in. Sign in again to repair it.");
  assert.ok("evidence" in broken && broken.evidence);
  assert.match(broken.evidence, /keychain read failed/);
  assert.doesNotMatch(broken.evidence, /operator@example\.invalid|abcdef0123456789abcdef|second line/);
});

test("a missing acli reads Missing on its own row, which offers the tap-qualified install", async () => {
  const absent = { resolveBinPath: async () => null, executableDiagnostic: async () => null };
  assert.deepEqual(await probe("acli-cli", absent), { state: "missing" });
  const view = await setupChecksView(deps(absent));
  const row = view.rows.find((r) => r.rowId.source === "dependency" && r.rowId.id === "acli-cli");
  assert.ok(row);
  assert.equal(row.family, "jira");
  assert.deepEqual(row.status, { state: "missing" });
  assert.equal(row.remedy.kind, "command");
  assert.equal(row.remedy.kind === "command" && row.remedy.purpose, "install");
  assert.deepEqual(row.remedy.kind === "command" && row.remedy.argv, ["brew", "install", "atlassian/acli/acli"]);
});

test("several other configured sites are all named, with the first one's switch command", async () => {
  const status = await probe("acli-auth", {
    acliSourceSites: () => ["first.atlassian.net", "second.atlassian.net"],
  });
  assert.equal(status.state, "needs-setup");
  assert.equal(
    "why" in status ? status.why : "",
    "acli is signed in to example.atlassian.net, but Jira sources read first.atlassian.net, second.atlassian.net. Run `acli jira auth switch --site first.atlassian.net`, or sign in to that site.",
  );
  assert.equal("evidence" in status ? status.evidence : null, "Signed in to example.atlassian.net");
});

test("the Antigravity CLI rows report its path, its version and its sign-in, and never its quota", async () => {
  const calls: { argv: string[]; timeoutMs: number | undefined }[] = [];
  const runCommand: SetupDeps["runCommand"] = async (bin, argv, _env, timeoutMs) => {
    calls.push({ argv, timeoutMs });
    return stubRun({ stdout: agyAnswer(argv), stderr: "", code: 0 });
  };
  assert.deepEqual(await probe("agy-cli", { runCommand }), { state: "satisfied", evidence: "/tools/agy (Antigravity CLI 1.5.28)" });
  const auth = await probe("agy-auth", { runCommand });
  assert.deepEqual(auth, { state: "satisfied", evidence: "Signed in to Antigravity" });
  assert.doesNotMatch(JSON.stringify(auth), /Weekly|42/);
  // Read-only and bounded: a version and a quota read, and nothing that sends a prompt.
  assert.deepEqual(calls, [
    { argv: ["--version"], timeoutMs: AGY_PROBE_TIMEOUT_MS },
    { argv: ["usage", "--json"], timeoutMs: AGY_PROBE_TIMEOUT_MS },
  ]);
  assert.equal(SETUP_DEPENDENCY_INFO["agy-cli"].label, "Antigravity CLI");
  assert.equal(SETUP_DEPENDENCY_INFO["agy-auth"].after, "agy-cli");
  const remedy = SETUP_DEPENDENCY_INFO["agy-auth"].remedy;
  assert.deepEqual(remedy.kind === "command" ? [remedy.purpose, remedy.argv] : null, ["sign-in", ["agy", "acp", "--login"]]);
});

test("the Antigravity sign-in row names a signed-out account, a missing install, and a silent or unreadable agy", async () => {
  const signedOut = await probe("agy-auth", {
    runCommand: async () => stubRun({ stdout: AGY_USAGE_SIGNED_OUT, stderr: "", code: 1 }),
  });
  assert.equal(signedOut.state, "needs-setup");
  assert.equal("why" in signedOut ? signedOut.why : "", "The Antigravity CLI is installed but not signed in. Run `agy acp --login` in a terminal, then press Re-check.");

  const absent = { resolveBinPath: async () => null, executableDiagnostic: async () => null };
  assert.deepEqual(await probe("agy-cli", absent), { state: "missing" });
  const notInstalled = await probe("agy-auth", absent);
  assert.equal(notInstalled.state, "needs-setup");
  assert.match("why" in notInstalled ? notInstalled.why : "", /Install the Antigravity CLI first/);

  const silent = await probe("agy-auth", {
    runCommand: async () => ({ ...stubRun({ stdout: "", stderr: "", code: null }), outcomeUnknown: true }),
  });
  assert.equal(silent.state, "unknown");
  assert.match("why" in silent ? silent.why : "", /did not answer `agy usage --json` in time/);

  const garbled = await probe("agy-auth", {
    runCommand: async () => stubRun({ stdout: JSON.stringify({ status: "ERROR" }), stderr: "", code: 0 }),
  });
  assert.equal(garbled.state, "unknown");
  assert.equal("evidence" in garbled ? garbled.evidence : "", null);

  const noVersion = await probe("agy-cli", {
    runCommand: async () => stubRun({ stdout: "", stderr: "boom", code: 2 }),
  });
  assert.equal(noVersion.state, "unknown");
  assert.equal("evidence" in noVersion ? noVersion.evidence : "", "/tools/agy");

  // Below the version Gemini sessions were measured against (D16): installed, but needs `agy update`.
  const tooOld = await probe("agy-cli", {
    runCommand: async () => stubRun({ stdout: "1.5.25\n", stderr: "", code: 0 }),
  });
  assert.deepEqual(tooOld, {
    state: "needs-setup",
    why: "The installed Antigravity CLI 1.5.25 is older than 1.5.28, which Gemini sessions need. Run `agy update` in a terminal, then press Re-check.",
    evidence: "/tools/agy (Antigravity CLI 1.5.25)",
  });
});

test("the Antigravity CLI rows are neither probed nor listed while gemini-integration is off", async () => {
  let enabled = false;
  let searches = 0;
  let geminiTrustChecks = 0;
  const fixture = deps({
    flagEnabled: (id) => enabled && id === "gemini-integration",
    mcpTrust: (agent) => {
      if (agent === "gemini") geminiTrustChecks++;
      return { state: "satisfied", evidence: "fixture MCP trust" };
    },
    executableDiagnostic: async (id) => {
      if (id !== "agy") return null;
      searches++;
      return { path: "/tools/agy", source: "operator override" };
    },
  });
  const rows = async () => (await setupChecksView(fixture)).rows.filter((row) => row.rowId.source === "dependency" && row.rowId.id.startsWith("agy-"));
  assert.deepEqual(await rows(), []);
  assert.equal(searches, 0);
  assert.equal(geminiTrustChecks, 0);
  enabled = true;
  assert.deepEqual((await rows()).map((row) => [row.label, row.family, row.status.state]), [
    ["Antigravity CLI", "agents", "satisfied"],
    ["Antigravity CLI sign-in", "agents", "satisfied"],
    ["Gemini (Antigravity) Mission Control MCP trust", "extensions", "satisfied"],
  ]);
  assert.equal(searches, 2);
  assert.equal(geminiTrustChecks, 1);
});

test("Factory Droid Setup probes only run under explicit preview", async () => {
  let enabled = false;
  let searches = 0;
  let keyReads = 0;
  const fixture = deps({
    flagEnabled: (id) => enabled && id === "factory-droid-preview",
    factoryKeyPresent: async () => { keyReads++; return false; },
    executableDiagnostic: async (id) => {
      if (id !== "droid") return null;
      searches++;
      return { path: "/tools/droid", source: "operator override" };
    },
  });
  const rows = async () => (await setupChecksView(fixture)).rows.filter((row) => row.label.startsWith("Factory Droid"));
  assert.deepEqual(await rows(), []);
  assert.equal(searches, 0);
  assert.equal(keyReads, 0);
  enabled = true;
  assert.deepEqual((await rows()).map((row) => [row.label, row.status]), [
    ["Factory Droid CLI", { state: "satisfied", evidence: "/tools/droid", source: "operator override" }],
    ["Factory Droid API key", { state: "missing" }],
  ]);
  assert.equal(searches, 1);
  enabled = false;
  assert.deepEqual(await rows(), []);
  assert.equal(searches, 1);
  assert.equal(keyReads, 1);
});

test("the Voice family is probed and listed only while the voice flag is on", async () => {
  const off = await setupChecksView(deps({ flagEnabled: (id) => id === "factory-droid-preview" }));
  assert.equal(off.rows.some((row) => row.family === "voice"), false);
  assert.equal(off.flagsKey, setupReadingFlags((id) => id === "factory-droid-preview"));
  const allOff = await setupChecksView(deps({ flagEnabled: () => false }));
  // With all gated families off the response carries no flags stamp.
  assert.equal("flagsKey" in allOff, false);
  const on = await setupChecksView(deps({
    flagEnabled: (id) => id === "voice",
    voiceModel: () => ({ ...VOICE_MODEL_STATE_NONE, backend: "fluidaudio", revision: "r1", totalBytes: 10 }),
    voiceMicrophone: () => null,
  }));
  // With it on, the reading names the flags it was taken under, as the dashboard computes them.
  assert.equal(on.flagsKey, setupReadingFlags((id) => id === "voice"));
  const rows = on.rows.filter((candidate) => candidate.family === "voice");
  assert.deepEqual(rows.map((row) => row.rowId), [
    { source: "dependency", id: "voice-model" },
    { source: "dependency", id: "voice-microphone" },
  ], "the model, then the microphone");
  assert.deepEqual(rows.map((row) => row.label), ["Voice speech model", "Microphone access"]);
  assert.ok(rows.every((row) => row.requirement === "optional"), "optional rows never raise the Setup banner");
  assert.deepEqual(rows.map((row) => row.status.state), ["missing", "unknown"]);
  assert.equal(on.banner.attentionRowIds.some((id) => id.source === "dependency" && id.id.startsWith("voice-")), false);
});

test("voice-model reads the manager: missing, each stage, a refusal with its reason, and ready", async () => {
  const model = (overrides: Partial<VoiceModelState>): VoiceModelState => ({
    ...VOICE_MODEL_STATE_NONE, backend: "fluidaudio", revision: "r1", totalBytes: 100, ...overrides,
  });
  const read = (state: VoiceModelState) => probed("voice-model", { voiceModel: () => state });
  assert.deepEqual((await read(model({ status: "missing" }))).status, { state: "missing" });
  assert.deepEqual((await read(model({ status: "downloading", doneBytes: 40 }))).status, {
    state: "needs-setup", why: "Downloading the speech model.", evidence: null,
  });
  assert.deepEqual((await read(model({ status: "verifying", doneBytes: 40 }))).status, {
    state: "needs-setup", why: "Checking the speech model on disk against its pinned checksums.", evidence: null,
  });
  const failed = await read(model({ status: "failed", error: "The download of a.bin did not match its checksum and was deleted." }));
  assert.deepEqual(failed.status, {
    state: "needs-setup", why: "The download of a.bin did not match its checksum and was deleted.", evidence: null,
  });
  assert.equal(failed.remedy, undefined, "the catalog's download remedy stands; the panel draws Retry from the live state");
  assert.deepEqual((await read(model({ status: "ready", doneBytes: 100, directory: "/state/voice/models/fluidaudio/r1" }))).status, {
    state: "satisfied", evidence: "/state/voice/models/fluidaudio/r1 · checksum verified",
  });
  // A backend with no published model has nothing to download, and says so instead of "Missing".
  const none = await read({ ...VOICE_MODEL_STATE_NONE, backend: "sherpa-onnx", error: "No speech model for sherpa-onnx is available in this build yet." });
  assert.deepEqual(none.status, { state: "needs-setup", why: "No speech model for sherpa-onnx is available in this build yet.", evidence: null });
});

test("voice-microphone reads the latest report, and reads not checked yet until one arrives", async () => {
  const read = (reading: VoiceMicrophoneReading | null) => probe("voice-microphone", { voiceMicrophone: () => reading });
  assert.deepEqual(await read(null), { state: "unknown", why: VOICE_MICROPHONE_NOT_CHECKED, evidence: null });
  assert.ok(VOICE_MICROPHONE_NOT_CHECKED.startsWith("Not checked yet"));
  assert.deepEqual(await read({ permission: "granted", source: "shell" }), { state: "satisfied", evidence: "Allowed, as the desktop app reports" });
  assert.deepEqual(await read({ permission: "denied", source: "listener" }), {
    state: "needs-setup", why: "macOS denied the microphone to Mission Control.", evidence: "As the voice listener reports",
  });
  assert.equal((await read({ permission: "not-determined", source: "shell" })).state, "needs-setup");
  assert.equal((await read({ permission: "restricted", source: "shell" })).state, "needs-setup");
  assert.deepEqual(await read({ permission: "unknown", source: "listener" }), {
    state: "unknown", why: "The voice listener could not read the microphone permission.", evidence: null,
  });
});

test("a reading uses the flags as they were when it started, even if one switches while probes run", async () => {
  // Voice is off when the reading starts and switches on while the repository index is read.
  let voiceOn = false;
  const view = await setupChecksView(deps({
    flagEnabled: (id) => (id === "voice" ? voiceOn : false),
    repositoryIndex: async () => {
      voiceOn = true;
      return { repoCount: 2, directories: [{ path: "~/workspace", status: "ok", repoCount: 2 }] };
    },
  }));
  assert.equal(voiceOn, true, "the switch happened mid-reading");
  // One consistent reading: no Voice rows and no stamp, so the dashboard sees a mismatch with its
  // live flags and reads again, rather than Voice rows missing under a Voice-on stamp.
  assert.equal(view.rows.some((row) => row.family === "voice"), false);
  assert.equal("flagsKey" in view, false);

  // And the other way: Voice on at the start, off by the end, keeps its rows and its stamp.
  voiceOn = true;
  const on = await setupChecksView(deps({
    flagEnabled: (id) => (id === "voice" ? voiceOn : false),
    repositoryIndex: async () => {
      voiceOn = false;
      return { repoCount: 2, directories: [{ path: "~/workspace", status: "ok", repoCount: 2 }] };
    },
  }));
  assert.equal(on.rows.some((row) => row.family === "voice"), true);
  assert.equal(on.flagsKey, setupReadingFlags((id) => id === "voice"));
});

test("an untouched install reads no enterprise package catalog and shows no recommendations; switched on, the bundled one appears", async () => {
  const { FEATURE_FLAGS_DEFAULTS, resolveFeatureFlag } = await import("../src/shared/feature-flags.ts");
  const reads: string[] = [];
  const environment = {
    homeDir: "/home/operator",
    readText: async (path: string) => {
      reads.push(path);
      return { ok: false as const, missing: true as const, reason: "missing" };
    },
    subdirectories: async () => [],
    isExecutable: async () => true,
  };
  // Enterprise package recommendations stays a preview: with no choice stored it is off.
  const untouched = await setupChecksView(deps({ environment, flagEnabled: (id) => resolveFeatureFlag(id, FEATURE_FLAGS_DEFAULTS) }));
  assert.ok(untouched.rows.every((row) => !row.recommendations), "no row carries recommendations");
  assert.equal(untouched.packageCatalogError, undefined);
  assert.ok(!reads.some((path) => path.endsWith("enterprise-packages.json")), "the catalog is not read");

  const chosen = await setupChecksView(deps({
    environment,
    flagEnabled: (id) => resolveFeatureFlag(id, { enableAll: false, overrides: { "enterprise-packages": true } }),
  }));
  assert.ok(reads.some((path) => path.endsWith("enterprise-packages.json")), "switched on, the deployment's catalog is looked for");
  assert.ok(chosen.rows.some((row) => row.recommendations?.length), "and the bundled catalog's recommendation is listed");
});

test("Herdr Desktop is ready only with both CLIs, its core answering, and its window open", async () => {
  assert.deepEqual((await probed("herdr-app")).status, {
    state: "satisfied", evidence: "/tools/herdr-app (herdr-core 0.1.23)",
  });

  const closed = await probed("herdr-app", {
    herdrDesktop: async () => ({ core: { state: "ready", version: "0.1.23" }, window: "closed" }),
  });
  assert.equal(closed.status.state, "needs-setup");
  assert.match("why" in closed.status ? closed.status.why : "", /not open/);
  assert.deepEqual(closed.remedy, HERDR_DESKTOP_OPEN_REMEDY);

  const stopped = await probed("herdr-app", {
    herdrDesktop: async () => ({ core: { state: "stopped" }, window: "open" }),
  });
  assert.match("why" in stopped.status ? stopped.status.why : "", /HC_SESSION/);
  assert.deepEqual(stopped.remedy, HERDR_DESKTOP_OPEN_REMEDY);

  const incompatible = await probed("herdr-app", {
    herdrDesktop: async () => ({ core: { state: "failed", error: "herdr-core refused protocol generation 1" }, window: "open" }),
  });
  assert.deepEqual(incompatible.status, {
    state: "needs-setup", why: "herdr-core refused protocol generation 1", evidence: "/tools/herdr-app",
  });
  assert.equal(incompatible.remedy, undefined, "opening the app cannot repair an incompatible core");
});

test("Herdr Desktop without hc names the missing tool and never reads the core", async () => {
  let reads = 0;
  const noCore = await probed("herdr-app", {
    executableDiagnostic: async (id) => (id === "herdr-core" ? null : { path: `/tools/${id}`, source: "PATH" }),
    herdrDesktop: async () => {
      reads += 1;
      return { core: { state: "ready", version: "0.1.23" }, window: "open" };
    },
  });
  assert.equal(noCore.status.state, "needs-setup");
  assert.match("why" in noCore.status ? noCore.status.why : "", /hc command was not found.*MISSION_HERDR_CORE_BIN/);
  assert.equal(reads, 0);
});
