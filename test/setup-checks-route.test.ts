import assert from "node:assert/strict";
import { FEATURE_FLAGS_DEFAULTS, resolveFeatureFlag } from "../src/shared/feature-flags.ts";
import { after, test } from "node:test";
import { rmSync } from "node:fs";
import { availableSetupDependencyIds } from "../src/shared/conductor-integration.ts";
import { setupDependencyFlagOn, setupReadingFlags } from "../src/shared/setup-catalog.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { tempDir } from "./temp-root.mjs";

// Setup reports every dependency the build offers; ai-conductor is withheld while its
// integration is hidden (`shared/conductor-integration.ts`), and any family or dependency behind
// a feature flag follows the shipped defaults in this fixture's fresh database.
const SETUP_DEPENDENCY_IDS = availableSetupDependencyIds()
  .filter((id) => setupDependencyFlagOn(id, flag => resolveFeatureFlag(flag, FEATURE_FLAGS_DEFAULTS)));

const home = tempDir("mission-setup-route-");
process.env.MISSION_HOME = home;

const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { stubRun } = await import("../src/server/util/exec.ts");
type SetupDeps = import("../src/server/setup/types.ts").SetupDeps;
type SetupBannerDismissal = import("../src/shared/setup-catalog.ts").SetupBannerDismissal;
const LOOPBACK = { host: "127.0.0.1:7317" };

const { closeDb } = await import("../src/server/db.ts");
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

interface BannerStore {
  value: SetupBannerDismissal;
  writes: number;
}

function bannerStore(value: SetupBannerDismissal = {
  firstLaunchAcknowledged: false,
  acknowledged: [],
}): BannerStore {
  return { value, writes: 0 };
}

function deps(
  warning: string | null,
  detail: string | null,
  banner = bannerStore(),
  ready?: boolean,
): SetupDeps {
  return {
    environment: { homeDir: home, readText: async () => ({ ok: false, missing: true, reason: "missing" }), subdirectories: async () => [], isExecutable: async () => true },
    agentBin: (agent) => `/fake/${agent}`,
    installedBackend: async (id) => `/fake/${id}`,
    herdrServer: async () => ({ state: "ready", socket: "/fake/herdr.sock", version: "0.9.0" }),
    cmuxControl: async () => ({ state: "ready", accessMode: "allowAll" }),
    ghBin: () => "/fake/gh",
    resolveBinPath: async (bin) => bin,
    runCommand: async () => stubRun({ stdout: "Logged in to github.com account fake", stderr: "", code: 0 }),
    installedPlugins: async () => ({ ok: true, plugins: [], recordPath: "/fake/record" }),
    skills: () => ({ enabled: false, readable: true, configured: 0, directories: ["/fake/skills"], problems: [] }),
    conductorProbe: async () => { throw new Error("isolated failure"); },
    terminalTargets: () => [
      { id: "cmux", label: "cmux", glyph: "", blurb: "New workspace.", detail: null, unavailable: null },
      { id: "macos-terminal", label: "macOS Terminal", glyph: "", blurb: "New window.", detail: null, unavailable: null },
    ],
    repositoryIndex: async () => ({ repoCount: 1, directories: [{ path: "~/workspace", status: "ok", repoCount: 1 }] }),
    environmentChecks: async () => [{
      id: "upstartclaw-core-setup",
      label: "UpstartClaw",
      warning,
      detail,
      ...(typeof ready === "boolean" ? { ready } : {}),
    }],
    readBannerDismissal: () => banner.value,
    writeBannerDismissal: (value) => {
      banner.value = value;
      banner.writes += 1;
    },
  };
}

function appFor(setupDeps: SetupDeps) {
  const registry = new Registry();
  return buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    setupDeps,
  });
}

test("the route returns every row and folds an environment warning field by field", async () => {
  const response = await appFor(deps("Finish setup.", "State file says pending.")).request("/api/setup/checks", { headers: LOOPBACK });
  assert.equal(response.status, 200);
  const body = await response.json() as {
    rows: Array<Record<string, unknown>>;
    banner: { visible: boolean; attentionRowIds: unknown[]; attentionCount: number };
  };
  assert.equal(body.rows.length, SETUP_DEPENDENCY_IDS.length + 3);
  const folded = body.rows.find((row) => JSON.stringify(row.rowId) === JSON.stringify({ source: "environment-check", id: "upstartclaw-core-setup" }));
  assert.deepEqual(folded, {
    rowId: { source: "environment-check", id: "upstartclaw-core-setup" },
    label: "UpstartClaw",
    family: "extensions",
    requirement: "optional",
    enables: "Until setup finishes, UpstartClaw tools cannot authenticate reliably in dispatched sessions.",
    remedy: { kind: "skill", command: "/upstartclaw-core:setup" },
    guide: {
      url: "https://github.com/teamupstart/mission-control/blob/main/docs/upstart.md",
      label: "Open UpstartClaw setup guide",
    },
    status: { state: "needs-setup", why: "Finish setup.", evidence: "State file says pending." },
  });
  const anchors = body.rows.map((row) => JSON.stringify(row.rowId));
  assert.equal(new Set(anchors).size, anchors.length);
  assert.ok(body.rows.some((row) => (row.status as { state?: string }).state === "unknown"));
  assert.deepEqual(body.banner, {
    visible: true,
    attentionRowIds: [],
    attentionCount: 0,
  });
});

test("null detail remains null and a silent environment check contributes no row", async () => {
  const withNull = await (await appFor(deps("Finish setup.", null)).request("/api/setup/checks", { headers: LOOPBACK })).json() as { rows: Array<{ rowId: { source: string }; status: { evidence?: unknown } }> };
  assert.equal(withNull.rows.find((row) => row.rowId.source === "environment-check")?.status.evidence, null);
  const silent = await (await appFor(deps(null, "ignored")).request("/api/setup/checks", { headers: LOOPBACK })).json() as { rows: Array<{ rowId: { source: string } }> };
  assert.equal(silent.rows.some((row) => row.rowId.source === "environment-check"), false);
});

test("a positively ready environment check remains visible as a satisfied row", async () => {
  const body = await (await appFor(deps(null, null, bannerStore(), true)).request(
    "/api/setup/checks",
    { headers: LOOPBACK },
  )).json() as { rows: Array<{ rowId: { source: string; id: string }; status: unknown }> };
  const row = body.rows.find((candidate) =>
    candidate.rowId.source === "environment-check"
    && candidate.rowId.id === "upstartclaw-core-setup"
  );
  assert.deepEqual(row?.status, { state: "satisfied", evidence: "Core plugin setup completed" });
});

test("the read prunes repaired acknowledgements before composing its banner", async () => {
  const store = bannerStore({
    firstLaunchAcknowledged: true,
    acknowledged: [{ source: "dependency", id: "gh-cli" }],
  });
  const response = await appFor(deps(null, null, store)).request(
    "/api/setup/checks",
    { headers: LOOPBACK },
  );
  const body = await response.json() as {
    rows: unknown[];
    banner: { visible: boolean; attentionCount: number };
  };

  assert.equal(response.status, 200);
  assert.equal(body.rows.length, SETUP_DEPENDENCY_IDS.length + 2, "every dependency and both derived rows remain present");
  assert.deepEqual(store.value, { firstLaunchAcknowledged: true, acknowledged: [] });
  assert.equal(store.writes, 1);
  assert.deepEqual(body.banner, { visible: false, attentionRowIds: [], attentionCount: 0 });
});

test("an unchanged acknowledgement performs no write", async () => {
  const store = bannerStore({
    firstLaunchAcknowledged: true,
    acknowledged: [{ source: "derived", id: "terminal-pair" }],
  });
  const setupDeps = deps(null, null, store);
  setupDeps.terminalTargets = () => [{
    id: "tmux",
    label: "tmux",
    glyph: "",
    blurb: "",
    detail: null,
    unavailable: "No emulator can raise this session.",
  }];
  const response = await appFor(setupDeps).request("/api/setup/checks", { headers: LOOPBACK });
  const body = await response.json() as { banner: { visible: boolean; attentionCount: number } };

  assert.equal(response.status, 200);
  assert.equal(store.writes, 0);
  assert.deepEqual(body.banner, {
    visible: false,
    attentionRowIds: [{ source: "derived", id: "terminal-pair" }],
    attentionCount: 1,
  });
});

test("one dismissal write acknowledges first launch and every supplied broken row", async () => {
  const store = bannerStore({
    firstLaunchAcknowledged: false,
    acknowledged: [],
  });
  const setupDeps = deps(null, null, store);
  setupDeps.resolveBinPath = async (bin) => bin === "/fake/gh" ? null : bin;
  const app = appFor(setupDeps);
  const snapshot = await (await app.request("/api/setup/checks", { headers: LOOPBACK })).json() as {
    snapshotToken: string;
    banner: { attentionRowIds: Array<{ source: "dependency"; id: "gh-cli" | "gh-auth" }> };
  };
  const response = await app.request("/api/setup/checks", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({
      snapshotToken: snapshot.snapshotToken,
      acknowledged: snapshot.banner.attentionRowIds,
    }),
  });

  assert.equal(response.status, 200);
  assert.equal(store.writes, 1);
  assert.deepEqual(store.value, {
    firstLaunchAcknowledged: true,
    acknowledged: snapshot.banner.attentionRowIds,
  });
});

test("a stale snapshot cannot acknowledge a row after repair and regression", async () => {
  const store = bannerStore({ firstLaunchAcknowledged: true, acknowledged: [] });
  const setupDeps = deps(null, null, store);
  let broken = true;
  setupDeps.terminalTargets = () => broken
    ? [{ id: "tmux", label: "tmux", glyph: "", blurb: "", detail: null, unavailable: "No emulator can raise this session." }]
    : [{ id: "cmux", label: "cmux", glyph: "", blurb: "", detail: null, unavailable: null }];
  const app = appFor(setupDeps);

  const stale = await (await app.request("/api/setup/checks", { headers: LOOPBACK })).json() as {
    snapshotToken: string;
    banner: { attentionRowIds: Array<{ source: "derived"; id: "terminal-pair" }> };
  };
  broken = false;
  await app.request("/api/setup/checks", { headers: LOOPBACK });
  broken = true;
  const regressed = await (await app.request("/api/setup/checks", { headers: LOOPBACK })).json() as {
    banner: { visible: boolean; attentionCount: number };
  };
  assert.deepEqual(regressed.banner, {
    visible: true,
    attentionRowIds: [{ source: "derived", id: "terminal-pair" }],
    attentionCount: 1,
  });

  const response = await app.request("/api/setup/checks", {
    method: "PUT",
    headers: { ...LOOPBACK, "content-type": "application/json" },
    body: JSON.stringify({
      snapshotToken: stale.snapshotToken,
      acknowledged: stale.banner.attentionRowIds,
    }),
  });

  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), {
    error: "Setup checks changed. Re-check before dismissing.",
  });
  assert.equal(store.writes, 0);
  assert.deepEqual(store.value, { firstLaunchAcknowledged: true, acknowledged: [] });
});

test("runtime descriptor and Setup snapshot describe the serving process", async () => {
  const setup = deps(null,null);
  setup.runtime = () => ({origin:"standalone",node:process.versions.node,executable:process.execPath});
  const app = appFor(setup);
  const descriptor = await app.request("/api/integrations/runtime",{headers:LOOPBACK});
  assert.equal(descriptor.status,200);
  assert.deepEqual(await descriptor.json(), {executable:process.execPath,kind:"node"});
  const snapshot = await (await app.request("/api/setup/checks",{headers:LOOPBACK})).json();
  assert.deepEqual(snapshot.runtime,setup.runtime());
  assert.equal(typeof snapshot.snapshotToken,"string");
});

test("overlapping reads share one probe round, and each still gets its own token", async () => {
  const store = bannerStore();
  const setupDeps = deps("Finish setup.", null, store);
  let rounds = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setupDeps.refreshPath = async () => {
    rounds += 1;
    await gate;
  };
  const app = appFor(setupDeps);

  // A dashboard load and the reload right behind it: the second read arrives while the first
  // round is still probing the machine.
  const first = app.request("/api/setup/checks", { headers: LOOPBACK });
  const second = app.request("/api/setup/checks", { headers: LOOPBACK });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  const snapshots = await Promise.all([first, second].map(async (response) => (await response).json() as Promise<{
    snapshotToken: string;
    banner: { attentionRowIds: unknown[] };
  }>));
  assert.equal(rounds, 1);
  assert.notEqual(snapshots[0]!.snapshotToken, snapshots[1]!.snapshotToken);

  for (const snapshot of snapshots) {
    const response = await app.request("/api/setup/checks", {
      method: "PUT",
      headers: { ...LOOPBACK, "content-type": "application/json" },
      body: JSON.stringify({ snapshotToken: snapshot.snapshotToken, acknowledged: snapshot.banner.attentionRowIds }),
    });
    assert.equal(response.status, 200);
  }

  // Uncached: a read that starts after the shared round settled probes the machine again.
  await app.request("/api/setup/checks", { headers: LOOPBACK });
  assert.equal(rounds, 2);
});

test("a shared round that fails fails every joined read, and the next read probes afresh", async (t) => {
  // Hono's default error handler logs the thrown error before answering 500.
  t.mock.method(console, "error", () => {});
  const setupDeps = deps("Finish setup.", null);
  let rounds = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  setupDeps.refreshPath = async () => {
    rounds += 1;
    if (rounds === 1) {
      await gate;
      throw new Error("login shell did not answer");
    }
  };
  const app = appFor(setupDeps);

  const first = app.request("/api/setup/checks", { headers: LOOPBACK });
  const second = app.request("/api/setup/checks", { headers: LOOPBACK });
  await new Promise((resolve) => setImmediate(resolve));
  release();
  assert.deepEqual((await Promise.all([first, second])).map((response) => response.status), [500, 500]);
  assert.equal(rounds, 1);

  // A failed round is not left behind for later reads to join.
  const retry = await app.request("/api/setup/checks", { headers: LOOPBACK });
  assert.equal(retry.status, 200);
  assert.equal(typeof (await retry.json() as { snapshotToken: unknown }).snapshotToken, "string");
  assert.equal(rounds, 2);
});

test("a read after a Setup feature flag changes does not join a stale in-flight probe round", async () => {
  const setupDeps = deps("Finish setup.", null);
  let geminiOn = false;
  setupDeps.flagEnabled = (flag) =>
    flag === GEMINI_INTEGRATION_FLAG_ID ? geminiOn : resolveFeatureFlag(flag, FEATURE_FLAGS_DEFAULTS);
  // The first two rounds pause mid-probe until released; any later round runs straight through.
  let rounds = 0;
  const releases: Array<() => void> = [];
  setupDeps.refreshPath = async () => {
    const round = ++rounds;
    if (round <= 2) await new Promise<void>((resolve) => { releases[round - 1] = resolve; });
  };
  const app = appFor(setupDeps);
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  type ChecksBody = { flagsKey?: string; rows: Array<{ rowId: { source: string; id: string } }> };
  const hasGeminiRow = (body: ChecksBody) =>
    body.rows.some((r) => r.rowId.source === "dependency" && r.rowId.id === "agy-mcp-trust");

  // First read starts while gemini-integration is off and pauses mid-probe.
  const offFlagsKey = setupReadingFlags(setupDeps.flagEnabled);
  const stale = app.request("/api/setup/checks", { headers: LOOPBACK });
  await tick();
  assert.equal(rounds, 1);

  // The flag flips on before the first round finishes; the next read must probe afresh.
  geminiOn = true;
  const onFlagsKey = setupReadingFlags(setupDeps.flagEnabled);
  assert.notEqual(onFlagsKey, offFlagsKey);
  const fresh = app.request("/api/setup/checks", { headers: LOOPBACK });
  await tick();
  assert.equal(rounds, 2, "a changed flag stamp starts its own round instead of joining the stale one");

  // Settle the stale round while the fresh one is still in flight. Its cleanup must leave the
  // fresh round's slot alone, so a later read under the new flags still joins that round.
  releases[0]!();
  const staleBody = (await (await stale).json()) as ChecksBody;
  assert.equal(staleBody.flagsKey, offFlagsKey);
  assert.ok(!hasGeminiRow(staleBody));
  const joined = app.request("/api/setup/checks", { headers: LOOPBACK });
  await tick();
  assert.equal(rounds, 2, "a read under the new flags joins the in-flight fresh round, not a third probe");

  releases[1]!();
  const freshBody = (await (await fresh).json()) as ChecksBody;
  const joinedBody = (await (await joined).json()) as ChecksBody;
  for (const body of [freshBody, joinedBody]) {
    assert.equal(body.flagsKey, onFlagsKey);
    assert.ok(hasGeminiRow(body));
  }
  assert.equal(rounds, 2);
});
