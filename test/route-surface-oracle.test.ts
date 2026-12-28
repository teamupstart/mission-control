import assert from "node:assert/strict";
import { chmodSync, copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, URL } from "node:url";
import { tempDir } from "./temp-root.mjs";

/**
 * The whole route surface, checked against a committed oracle.
 *
 * `route-surface-inventory` proves the surface is order-independent, but a differential
 * cannot notice a regression that happens identically in both compositions. This binds every
 * registered route to a RECORDED expectation, so a route whose status or response VALUES
 * change fails here against a fixture written down in the repository.
 *
 * Every route asserts its values - `{"error":"keep-awake manager unavailable"}` is checked as
 * written - except those in HOST_PROBING, whose bodies report what is installed on the machine
 * and whose status is asserted while their body is reduced to field names. Otherwise only
 * genuinely unstable or authored values are replaced, each by a visible token: `<uuid>`,
 * `<timestamp>`, `<path>`, `<epoch>`, `<prose>`, and the keys named in VOLATILE_KEYS.
 *
 * Three host readings are pinned rather than recorded, because a fixture describing THIS
 * machine could not pass on another one, and one holding the operator's home directory has no
 * business in the repository: `MISSION_WORKSPACE_DIRS` fixes the repo index, `SETUP_PROBES`
 * fixes what the setup rows find installed, and `/events` streams forever so its read is
 * time-bounded and recorded as `stream`.
 *
 * Regenerate after an intentional route change:
 *   MISSION_UPDATE_ROUTE_SURFACE=1 node --test --import ./test/setup-state.mjs --import tsx \
 *     test/route-surface-oracle.test.ts
 *
 * HARNESS_HOME is set before importing anything that resolves it: `openDb` refuses the real
 * state dir under the test runner, and a hoisted import would defeat this preamble.
 */
const home = tempDir("mission-route-oracle-");
process.env.HARNESS_HOME = home;
// Pin the one host reading the daemon takes from the environment. Without this the repo
// index resolves `~/workspace` against the real home and reports the operator's checkouts,
// which differ per machine and must not be recorded in a committed fixture.
const repos = tempDir("mission-route-oracle-repos-");
process.env.MISSION_WORKSPACE_DIRS = repos;
// The same for Claude's user settings, which `GET /api/harnesses/advisor` reads: a path that
// does not exist, so the fixture records "no advisor configured" on every machine.
process.env.CLAUDE_SETTINGS_PATH = join(repos, "no-claude-settings.json");
// That route also reads the daemon's environment, which a shell inside a Claude session or on a
// Bedrock or Vertex machine can set, so drop the variables that would record it as blocked.
for (const name of ["CLAUDE_CODE_DISABLE_ADVISOR_TOOL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX"]) delete process.env[name];
// Cloning from GitHub is on by default, so `GET /api/github/repositories` would otherwise run the
// operator's real `gh` and record their account in a committed fixture. A signed-out fake `gh`
// answers the same on every machine.
const fakeGh = join(repos, "gh");
copyFileSync(new URL("./fixtures/fake-gh-clone.sh", import.meta.url), fakeGh);
chmodSync(fakeGh, 0o755);
process.env.MISSION_GH_BIN = fakeGh;
process.env.FAKE_GH_SIGNED_OUT = "1";

// Pin Voice off. Live voice routes share mutable listener state and advance revisions on reads and writes.
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("../src/server/tasks.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
// The oracle records the route surface as built, the hidden ai-conductor routes included, so
// its fixture does not churn with the switch. `conductor-integration-switch.test.ts` pins what
// those routes answer while the integration is hidden.
const { overrideConductorIntegrationForTests } = await import("../src/server/pipelines/availability.ts");
overrideConductorIntegrationForTests(true);
const { closeDb, openDb } = await import("../src/server/db.ts");
const { RELEASED_CARDS } = await import("../src/server/whats-new-release.ts");
const { reconcileSkills } = await import("../src/server/skills/config.ts");
const { stubRun } = await import("../src/server/util/exec.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  rmSync(repos, { recursive: true, force: true });
});

const LOOPBACK = { host: "127.0.0.1:7317" };
const ORACLE = fileURLToPath(new URL("./fixtures/route-surface.json", import.meta.url));



/**
 * Routes that report WHAT IS INSTALLED on the machine running them.
 *
 * Unlike the repo index and the setup rows, these have no injection seam: `openTargetViews`
 * and `terminalTargetViews` are module-level probes, and `/api/terminal-targets` exists
 * precisely to answer "which terminals can this HOST open a window in". A laptop with WezTerm
 * and Chrome installed answers differently from a CI runner, and no amount of normalizing
 * makes the two agree, because the difference IS the answer.
 *
 * Their STATUS is still asserted like every other route; only the body is reduced to its field
 * names. Adding a production seam purely so a test could pin them would be the test dictating
 * the shape of the daemon, so this is recorded as the limitation it is.
 *
 * Keep this list short, and justify additions.
 */
const HOST_PROBING = new Set([
  "GET /api/service", // reads launchd and the daemon here: whether this machine has a background service
  "GET /api/open-targets", // enumerates browsers and editors installed here
  "GET /api/terminal-targets", // enumerates terminal emulators installed here
  // `savedDirectories` carries the home-relative defaults (~/workspace, ~/code) with a status
  // that depends on whether they exist, which differs between a laptop and a runner. The
  // configured directory itself is pinned by MISSION_WORKSPACE_DIRS and does appear.
  "GET /api/repo-index",
  "POST /api/repo-index/rescan",
  // The suggested clone folder is the first of `~/workspace`, `~/code`, `~/dev` and `~/upstart`
  // that exists in the real home, else `~/code`, so its `source` differs between a laptop and a runner.
  "GET /api/repos/clone/config",
  // The resident catalog enumerates installed global and operator-registered skills.
  // Scanner values and bounds are pinned separately with disposable source fixtures.
  "GET /api/residents/skills",
  "POST /api/residents/skills/rescan",
  "PUT /api/residents/skill-sources",
  // Carries provider probes that look for a local `conduct-ts` install. This one passed on the
  // Node 24 runner and failed on the Node 26 one, which is the clearest possible evidence that
  // what it reports is the machine and not the route.
  "PUT /api/pipelines/config",
]);

/** Only the top-level field names, for the host-probing routes above. */
function fieldNames(text: string): string {
  if (text === "") return "empty";
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value)) return "array";
    if (value && typeof value === "object") {
      return `fields{${Object.keys(value).sort().join(",")}}`;
    }
    return "scalar";
  } catch {
    return "text";
  }
}

/** Values that differ per run or per host, replaced by a token so the rest can be asserted. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const APP_CONFIG_REVISION = /^[0-9a-f-]{36}:\d+$/i;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2})/;
const ABSOLUTE_PATH = /^(~|\/)[^\s]*\//;
/**
 * Keys carrying authored copy rather than route behavior.
 *
 * `/api/foreman/instructions` returns the whole of FOREMAN.md, and `/api/skills` returns the
 * catalog's descriptions. Pinning those bytes would fail this test - and demand a fixture
 * regeneration - on any edit to documentation that has nothing to do with route composition,
 * which is the one thing the oracle is here to watch.
 *
 * Note what is NOT here: `error`. Those long strings are Zod's rendered validation output, so
 * they encode a route's accepted schema, and a change to one is a change to behavior. That is
 * how this fixture caught main widening a setup id enum.
 */
const PROSE_KEYS = new Set(["defaultText", "description", "text", "why"]);

/**
 * A content digest of the prose above, which moves with it.
 *
 * `/api/foreman/instructions` returns `foreman-instructions-v1:<sha>` over FOREMAN.md, so
 * tokenising the text while pinning its hash would leave the fixture just as sensitive to a
 * documentation edit, only less obviously.
 */
const DIGEST = /^[\w-]*:?[0-9a-f]{32,}$/;

/**
 * Keys whose value is inherently per-process, per-release, or per-machine.
 *
 * `installed` is the last of those: `/api/cost/config` reports whether the operator's Claude
 * settings carry the cost exporter, so it answers `true` on a developer's machine and `false`
 * on a runner - and even differs between a solo run of this file and the full suite, which
 * hands each worker a different home. Tokenising the one key keeps the rest of that body
 * asserted rather than exempting the whole route.
 */
const VOLATILE_KEYS = new Set([
  "pid",
  "version",
  "generatedAt",
  "startedAt",
  "now",
  "installed",
]);

function normalize(value: unknown): unknown {
  if (typeof value === "string") {
    if (UUID.test(value)) return "<uuid>";
    if (APP_CONFIG_REVISION.test(value)) return "<config revision>";
    if (TIMESTAMP.test(value)) return "<timestamp>";
    if (ABSOLUTE_PATH.test(value)) return "<path>";
    if (DIGEST.test(value)) return "<digest>";
    return value;
  }
  // Epoch milliseconds. Below this a number is a count, a port or an index, all worth asserting.
  if (typeof value === "number") return value > 1_000_000_000_000 ? "<epoch>" : value;
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, inner]) => {
          if (VOLATILE_KEYS.has(key)) return [key, `<${key}>`];
          if (PROSE_KEYS.has(key) && typeof inner === "string") return [key, "<prose>"];
          return [key, normalize(inner)];
        }),
    );
  }
  return value;
}


/** The asserted body: real values, with only the tokens above standing in. */
function content(key: string, text: string): string {
  if (HOST_PROBING.has(key)) return fieldNames(text);
  if (text === "") return "empty";
  try {
    return JSON.stringify(normalize(JSON.parse(text)));
  } catch {
    // Not JSON. Markdown reports carry a rendered date, which TIMESTAMP catches inline.
    return JSON.stringify(text.replace(/\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/g, "<timestamp>"));
  }
}

/**
 * The recorded body content, or `stream` when the response never ends.
 *
 * `/events` and its kin hold the connection open by design, so reading them to completion
 * would hang the survey. Recording that as its own outcome keeps those routes IN the oracle -
 * a streaming route that started answering a normal body, or stopped streaming, would show up
 * as a change here rather than being quietly skipped.
 */
async function bodyContent(key: string, res: Response): Promise<string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), 250);
  });
  const text = await Promise.race([res.text().catch(() => null), expired]);
  if (timer) clearTimeout(timer);
  if (text === null) {
    await res.body?.cancel().catch(() => undefined);
    return "stream";
  }
  if (key === "GET /api/ui/config" && res.ok) {
    // Fresh installs have seen every card shipped with this version, even behind a flag.
    // Check that history exactly, then compare the stable preferences with the fixture.
    const view = JSON.parse(text);
    const { whatsNewSeen, ...config } = view.config;
    const released = RELEASED_CARDS.map(card => card.id);
    assert.deepEqual(whatsNewSeen, released.length ? released : undefined);
    return JSON.stringify(normalize({ ...view, config }));
  }
  return content(key, text);
}

/** `/api/tasks/:id` cannot be requested as written; give every parameter a value. */
function concrete(path: string): string {
  return path.replace(/:[A-Za-z0-9_]+\??/g, "x").replace(/\*/g, "x");
}

/** A machine that never changes, so setup rows record the route rather than the host. */
const SETUP_PROBES = {
  environment: {
    homeDir: home,
    readText: async () => ({ ok: false, missing: true, reason: "missing" }),
    subdirectories: async () => [],
    isExecutable: async () => true,
  },
  agentBin: (agent: string) => `/fixture/${agent}`,
  installedBackend: async (id: string) => `/fixture/${id}`,
  herdrServer: async () => ({ state: "ready", socket: "/fixture/herdr.sock", version: "0.9.0" }),
  ghBin: () => "/fixture/gh",
  resolveBinPath: async (bin: string) => bin,
  runCommand: async () => stubRun({ stdout: "", stderr: "", code: 0 }),
  installedPlugins: async () => ({ ok: true, plugins: [], recordPath: "/fixture/record" }),
  skills: () => ({ enabled: false, readable: true, configured: 0, directories: [], problems: [] }),
  conductorProbe: async () => {
    throw new Error("not probed in the oracle");
  },
  terminalTargets: () => [],
  repositoryIndex: async () => ({ repoCount: 1, directories: [{ path: "~/fixture", status: "ok", repoCount: 1 }] }),
  environmentChecks: async () => [
    {
      id: "upstartclaw-core-setup",
      label: "UpstartClaw core setup",
      warning: null,
      detail: null,
      ready: false,
    },
    {
      id: "mission-hook-script",
      label: "Claude Code hooks",
      warning: null,
      detail: null,
    },
    {
      id: "pi-extension",
      label: "Pi extension",
      warning: null,
      detail: null,
      ready: false,
    },
  ],
  readBannerDismissal: () => ({ firstLaunchAcknowledged: false, acknowledged: [] }),
  writeBannerDismissal: () => undefined,
} as never;

async function surveyRouteSurface(): Promise<Record<string, string>> {
  openDb();
  // Match daemon startup before asking Settings for its effective default. This
  // installs only into the test home's isolated skill directories.
  reconcileSkills();
  // Real managers, not bare stubs. With `{}` in their place a third of the surface answers
  // 500 because a handler reached into the registry and threw, which records the fixture
  // rather than the route. These four construct against the temp home above and leave every
  // route answering something it actually chose to answer.
  const registry = new Registry();
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry),
    queues: new QueueManager(registry),
    // `/api/setup/checks` probes the host for installed agent binaries, so its answer is a
    // description of whoever ran it. This is the seam the route already exposes for exactly
    // that reason: a fixed machine, so the recorded values describe the ROUTE.
    setupDeps: SETUP_PROBES,
  });

  const keys = [
    ...new Set(
      app.routes.filter((route) => route.method !== "ALL").map((r) => `${r.method} ${r.path}`),
    ),
  ].sort();

  const surface: Record<string, string> = {};
  for (const key of keys) {
    const split = key.indexOf(" ");
    const method = key.slice(0, split);
    const res = await app.request(concrete(key.slice(split + 1)), { method, headers: LOOPBACK });
    surface[key] = `${res.status} ${await bodyContent(key, res)}`;
  }
  return surface;
}

test("every registered route answers the status and response values the oracle records", async () => {
  const surface = await surveyRouteSurface();

  if (process.env.MISSION_UPDATE_ROUTE_SURFACE === "1") {
    writeFileSync(ORACLE, `${JSON.stringify(surface, null, 2)}\n`);
    console.log(`regenerated the oracle with ${Object.keys(surface).length} routes`);
    return;
  }

  const expected = JSON.parse(readFileSync(ORACLE, "utf8")) as Record<string, string>;

  const added = Object.keys(surface).filter((key) => !(key in expected));
  const removed = Object.keys(expected).filter((key) => !(key in surface));
  assert.deepEqual(added, [], "routes registered but absent from the oracle");
  assert.deepEqual(removed, [], "routes in the oracle but no longer registered");

  const changed = Object.keys(expected)
    .filter((key) => surface[key] !== expected[key])
    .map((key) => `${key}: expected ${expected[key]}, got ${surface[key]}`);
  assert.deepEqual(changed, [], "routes whose status or response content changed");

  const statuses = new Map<string, number>();
  for (const value of Object.values(surface)) {
    const code = value.slice(0, value.indexOf(" "));
    statuses.set(code, (statuses.get(code) ?? 0) + 1);
  }
  const tally = [...statuses.entries()]
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([code, count]) => `${code}:${count}`)
    .join("  ");
  console.log(`${Object.keys(surface).length} routes matched the oracle   ${tally}`);
});
