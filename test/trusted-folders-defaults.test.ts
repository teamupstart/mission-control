// Trusted folders defaults (phase 6): the fresh-install seed (`trust/folder-seed.ts`, written in
// `createAppConfig`'s fresh branch), the `trustedFolders.offer` row that tells a fresh install from
// an upgraded one, the one-time Setup offer routes (`/api/trust/folders/offer`), and the card.
// In process, against a private HOME and state, with the default indexed directories built under
// that HOME.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, afterEach, beforeEach, test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createElement } from "react";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `homedir()` reads HOME on every call, and `openDb` refuses a state home this
// file did not name. The state home sits inside HOME but outside every default directory, as the
// daemon's own state directory does on a real machine.
const root = realpathSync(tempDir("mission-trusted-folders-defaults-"));
const home = join(root, "home");
const state = join(home, "box", "state");
mkdirSync(state, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
const WORKSPACE_VARIABLES = ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"];
for (const name of WORKSPACE_VARIABLES) delete process.env[name];
// Short enough for the stalled-scan case to finish quickly. Read when `repos.ts` loads.
process.env.MISSION_REPOS_SCAN_TIMEOUT_MS = "2000";
delete process.env.MISSION_FEATURE_FLAGS_SEED;

const { closeDb, deleteAppConfig, getAppConfig, hasAppConfigRow, openDb, upgradeDatabaseToCurrentSchema } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getForemanConfig, setForemanConfig } = await import("../src/server/foreman/config.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { getInspectorConfig, setInspectorConfig } = await import("../src/server/inspector/config.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { listRepos } = await import("../src/server/repos.ts");
const { TRUSTED_FOLDERS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { REPO_ALLOWLIST_MAX, ForemanConfigSchema, InspectorConfigSchema } = await import("../src/shared/protocol.ts");
const { DEFAULT_INDEXED_DIRECTORIES } = await import("../src/shared/repo-index.ts");
const { TEST_SEED_HOME_VARIABLE, trustedFolderSeed, trustedFolderSeedHome } = await import("../src/server/trust/folder-seed.ts");
const { TrustedFoldersOffer } = await import("../src/web/components/TrustedFoldersOfferCard.tsx");
const { createWriteQueue } = await import("../src/web/lib/trust.ts");
type ServerEvent = import("../src/shared/types.ts").ServerEvent;
type TrustedFoldersOfferView = import("../src/shared/trusted-folders.ts").TrustedFoldersOfferView;

// Opened before the seed home is named, so this worker's own database seeds nothing: the
// deterministic default every other test file relies on.
openDb();
after(() => closeDb());

const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
const code = join(home, "code");
const workspace = join(home, "workspace");
const dev = join(home, "dev");
git("init", "-q", join(code, "api"));
git("init", "-q", join(code, "tools", "cli"));
git("init", "-q", join(workspace, "site"));
mkdirSync(dev); // exists, holds no repository: seeded and offered all the same
// ~/upstart is missing: never seeded, never offered.

const registry = new Registry();
const events: ServerEvent[] = [];
registry.subscribe((event) => events.push(event));
const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
const request = (path: string, method: string, body?: unknown) => app.request(path, {
  method,
  headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const offer = async () => {
  const res = await request("/api/trust/folders/offer", "GET");
  assert.equal(res.status, 200);
  return await res.json() as TrustedFoldersOfferView;
};
const answer = (trust: string[]) => request("/api/trust/folders/offer", "POST", { trust });
const lists = () => ({
  foreman: getForemanConfig().repoAllowlist,
  workflows: getWorkflowPolicy().repoAllowlist,
  inspector: getInspectorConfig().repoAllowlist,
});
const empty = { foreman: [], workflows: [], inspector: [] };

/** A fresh database created by this build, as `createAppConfig` writes it, read row by row. */
function freshRows(env: Record<string, string | undefined> = {}): Record<string, unknown> {
  const saved = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    const d = new DatabaseSync(":memory:");
    upgradeDatabaseToCurrentSchema(d);
    const rows = d.prepare("SELECT key, value FROM app_config").all() as { key: string; value: string }[];
    d.close();
    return Object.fromEntries(rows.map(({ key, value }) => [key, JSON.parse(value)]));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("the seed chooses each default indexed directory that exists and passes the folder validation", () => {
  const base = realpathSync(tempDir("mission-seed-home-"));
  const seed = () => trustedFolderSeed({ home: base, environmentManaged: false });
  assert.deepEqual(seed(), [], "no default directory exists yet");

  mkdirSync(join(base, "code"));
  assert.deepEqual(seed(), [join(base, "code")], "only the one that exists");

  mkdirSync(join(base, "workspace"));
  assert.deepEqual(seed(), [join(base, "workspace"), join(base, "code")], "in DEFAULT_INDEXED_DIRECTORIES order");

  git("init", "-q", join(base, "dev"));
  assert.deepEqual(seed(), [join(base, "workspace"), join(base, "code")], "a default that is a repository is skipped");

  // A default that is a link to another default resolves to it, and is chosen once.
  symlinkSync(join(base, "code"), join(base, "upstart"));
  assert.deepEqual(seed(), [join(base, "workspace"), join(base, "code")]);

  assert.deepEqual(trustedFolderSeed({ home: base, environmentManaged: true }), [], "an environment-managed index seeds nothing");
  assert.deepEqual(trustedFolderSeed({ home: null, environmentManaged: false }), [], "no home seeds nothing");
  assert.equal(DEFAULT_INDEXED_DIRECTORIES.length, 4);
});

test("a default the folder validation refuses is skipped, whatever the reason", () => {
  const base = realpathSync(tempDir("mission-seed-refused-"));
  mkdirSync(join(base, "code"));
  mkdirSync(join(base, "workspace"));
  const seen: string[] = [];
  const chosen = trustedFolderSeed({
    home: base,
    environmentManaged: false,
    validate: (input) => {
      seen.push(input);
      return input.endsWith("/code") ? { ok: false, error: "refused" } : { ok: true, path: input };
    },
  });
  const candidates = DEFAULT_INDEXED_DIRECTORIES.map((entry) => join(base, entry.slice(2)));
  assert.deepEqual(seen, candidates, "each default is validated, under the home given");
  assert.deepEqual(chosen, candidates.filter((path) => !path.endsWith("/code")));
});

test("a test worker seeds from no home unless a test names one", () => {
  delete process.env[TEST_SEED_HOME_VARIABLE];
  assert.equal(trustedFolderSeedHome(), null);
  process.env[TEST_SEED_HOME_VARIABLE] = home;
  assert.equal(trustedFolderSeedHome(), home);
  delete process.env[TEST_SEED_HOME_VARIABLE];
});

test("a fresh database trusts the default folders in all three lists and records the offer as answered", () => {
  const rows = freshRows({ [TEST_SEED_HOME_VARIABLE]: home });
  const seeded = [workspace, code, dev];
  assert.deepEqual(rows[APP_CONFIG_ENTRIES.foreman.key], { repoAllowlist: seeded });
  assert.deepEqual(rows[APP_CONFIG_ENTRIES.workflows.key], { checksEnabled: true, autoTrustRepos: true, repoAllowlist: seeded });
  assert.deepEqual(rows[APP_CONFIG_ENTRIES.inspector.key], { enabled: true, mode: "live", repoAllowlist: seeded });
  assert.equal(rows[APP_CONFIG_ENTRIES.trustedFoldersOffer.key], "done");
  // Seeded rows parse to exactly the unseeded defaults apart from the allowlist, so a seeded
  // Foreman row is never read as one an older build wrote.
  const unseeded = freshRows();
  assert.deepEqual(
    ForemanConfigSchema.parse(rows[APP_CONFIG_ENTRIES.foreman.key]),
    { ...ForemanConfigSchema.parse(unseeded[APP_CONFIG_ENTRIES.foreman.key] ?? {}), repoAllowlist: seeded },
  );
  assert.deepEqual(
    InspectorConfigSchema.parse(rows[APP_CONFIG_ENTRIES.inspector.key]),
    { ...InspectorConfigSchema.parse(unseeded[APP_CONFIG_ENTRIES.inspector.key]), repoAllowlist: seeded },
  );
});

test("a fresh test database seeds nothing without a named home, and still records the offer", () => {
  const rows = freshRows({ [TEST_SEED_HOME_VARIABLE]: undefined });
  assert.equal(rows[APP_CONFIG_ENTRIES.foreman.key], undefined, "no Foreman row without a seed");
  assert.deepEqual(rows[APP_CONFIG_ENTRIES.workflows.key], { checksEnabled: true, autoTrustRepos: true });
  assert.deepEqual(rows[APP_CONFIG_ENTRIES.inspector.key], { enabled: true, mode: "live" });
  assert.equal(rows[APP_CONFIG_ENTRIES.trustedFoldersOffer.key], "done");
});

test("an environment-managed index or a flag seed that switches the feature off seeds nothing", () => {
  for (const env of [
    { [TEST_SEED_HOME_VARIABLE]: home, MISSION_WORKSPACE_DIRS: code },
    { [TEST_SEED_HOME_VARIABLE]: home, MISSION_FEATURE_FLAGS_SEED: JSON.stringify({ overrides: { [TRUSTED_FOLDERS_FLAG_ID]: false } }) },
  ]) {
    const rows = freshRows(env);
    assert.equal(rows[APP_CONFIG_ENTRIES.foreman.key], undefined);
    assert.deepEqual(rows[APP_CONFIG_ENTRIES.inspector.key], { enabled: true, mode: "live" });
    assert.equal(rows[APP_CONFIG_ENTRIES.trustedFoldersOffer.key], "done", "every fresh database gets the row");
  }
});

test("an existing database is never seeded and never gets the row from the fresh branch", () => {
  process.env[TEST_SEED_HOME_VARIABLE] = home;
  try {
    const d = new DatabaseSync(":memory:");
    upgradeDatabaseToCurrentSchema(d);
    // As an install upgraded from before trusted folders reads: no offer row, no allowlists.
    for (const entry of [APP_CONFIG_ENTRIES.trustedFoldersOffer, APP_CONFIG_ENTRIES.foreman, APP_CONFIG_ENTRIES.workflows, APP_CONFIG_ENTRIES.inspector]) {
      d.prepare("DELETE FROM app_config WHERE key = ?").run(entry.key);
    }
    upgradeDatabaseToCurrentSchema(d);
    const keys = (d.prepare("SELECT key FROM app_config").all() as { key: string }[]).map(({ key }) => key);
    d.close();
    for (const entry of [APP_CONFIG_ENTRIES.trustedFoldersOffer, APP_CONFIG_ENTRIES.foreman, APP_CONFIG_ENTRIES.workflows, APP_CONFIG_ENTRIES.inspector]) {
      assert.ok(!keys.includes(entry.key), `${entry.key} is not written on an existing database`);
    }
  } finally {
    delete process.env[TEST_SEED_HOME_VARIABLE];
  }
});

/** The offer routes, on this worker's database made to read as an upgraded install. */
function upgradedInstall(): void {
  deleteAppConfig(APP_CONFIG_ENTRIES.trustedFoldersOffer);
  setForemanConfig({ repoAllowlist: [] });
  patchWorkflowPolicy({ repoAllowlist: [] });
  setInspectorConfig({ repoAllowlist: [] });
}

beforeEach(async () => {
  process.env[TEST_SEED_HOME_VARIABLE] = home;
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: true });
  setRepoIndexConfig({ directories: DEFAULT_INDEXED_DIRECTORIES.map((path) => ({ path })) });
  upgradedInstall();
  await listRepos({ rescan: true });
  events.length = 0;
});
afterEach(() => {
  delete process.env[TEST_SEED_HOME_VARIABLE];
});

test("an upgraded install is offered exactly the folders a fresh install seeds, an empty one included", async () => {
  const view = await offer();
  assert.deepEqual(view, {
    show: true,
    folders: [
      { path: workspace, displayPath: "~/workspace", repoCount: 1 },
      { path: code, displayPath: "~/code", repoCount: 2 },
      { path: dev, displayPath: "~/dev", repoCount: 0 },
    ],
  });
  // One rule for both: the offer lists what the fresh-install seed chooses on this machine now.
  assert.deepEqual(view.folders.map((folder) => folder.path), trustedFolderSeed({ home, environmentManaged: false }));
});

test("an empty default folder can be trusted from the offer, and covers what is cloned into it later", async () => {
  assert.equal((await answer([dev])).status, 200);
  assert.deepEqual(lists(), { foreman: [dev], workflows: [dev], inspector: [dev] });
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.trustedFoldersOffer), "done");
});

test("the offer is hidden once answered, as on a fresh install, even after its folders are revoked", async () => {
  // A fresh install wrote the row when its database was created; revoking what it seeded does not
  // bring the offer back.
  assert.equal((await request("/api/trust/folders", "POST", { path: code })).status, 200);
  assert.equal((await answer([])).status, 200);
  assert.equal((await request("/api/trust/folders", "DELETE", { path: code })).status, 200);
  assert.deepEqual(lists(), empty);
  assert.deepEqual(await offer(), { show: false, folders: [] });
});

test("the offer is hidden while any folder is trusted", async () => {
  const other = join(home, "projects");
  git("init", "-q", join(other, "lib"));
  assert.equal((await request("/api/trust/folders", "POST", { path: other })).status, 200);
  assert.deepEqual(await offer(), { show: false, folders: [] });
  assert.equal(hasAppConfigRow(APP_CONFIG_ENTRIES.trustedFoldersOffer), false, "hidden, not answered");
  assert.equal((await request("/api/trust/folders", "DELETE", { path: other })).status, 200);
  assert.equal((await offer()).show, true);
});

test("Trust selected folders trusts only the listed paths picked and marks the offer done", async () => {
  const res = await answer([code]);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { show: false, folders: [] });
  assert.deepEqual(lists(), { foreman: [code], workflows: [code], inspector: [code] });
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.trustedFoldersOffer), "done");
  const changed = events.flatMap((e) => (e.type === "settings_config_changed" ? [e.domain] : []));
  assert.deepEqual(changed.sort(), ["foreman", "inspector", "workflows"]);
  assert.deepEqual(await offer(), { show: false, folders: [] });
});

test("Not now trusts nothing and marks the offer done", async () => {
  const res = await answer([]);
  assert.equal(res.status, 200);
  assert.deepEqual(lists(), empty);
  assert.equal(getAppConfig(APP_CONFIG_ENTRIES.trustedFoldersOffer), "done");
  assert.deepEqual(await offer(), { show: false, folders: [] });
});

test("a path the offer does not list is refused and the offer stays pending", async () => {
  for (const path of [join(home, "upstart"), join(home, "projects"), "~/code", home]) {
    const res = await answer([path]);
    assert.equal(res.status, 400, path);
    assert.match((await res.json() as { error: string }).error, /is not one of the folders this offer lists/);
  }
  assert.equal(hasAppConfigRow(APP_CONFIG_ENTRIES.trustedFoldersOffer), false);
  assert.deepEqual(lists(), empty);
});

test("a refused trust changes nothing, for any folder picked, and leaves the offer pending", async () => {
  // Room for one entry in Workflows: the first folder would fit, the second would not.
  const filler = Array.from({ length: REPO_ALLOWLIST_MAX - 1 }, (_, i) => `/nowhere/repo-${i}`);
  patchWorkflowPolicy({ repoAllowlist: filler });
  const res = await answer([workspace, code]);
  assert.equal(res.status, 409);
  assert.match((await res.json() as { error: string }).error, /Workflows allowlist already holds 500 entries/);
  assert.deepEqual(lists(), { foreman: [], workflows: filler, inspector: [] }, "neither folder was trusted anywhere");
  assert.equal(hasAppConfigRow(APP_CONFIG_ENTRIES.trustedFoldersOffer), false);
  assert.equal((await offer()).show, true, "still offered");
});

test("Not now completes while the repository scan cannot answer; picking a folder then waits for it", async (t) => {
  // The index names a directory whose walk stalls, so every offer read answers 503.
  const stalled = join(home, "stalled");
  mkdirSync(join(stalled, "inner"), { recursive: true });
  const fsPromises = (await import("node:fs/promises")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const realReaddir = fsPromises.readdir;
  let recover!: () => void;
  const recovered = new Promise<void>((resolve) => { recover = resolve; });
  t.mock.method(fsPromises, "readdir", async (...args: Parameters<typeof realReaddir>) => {
    if (String(args[0]) === stalled) await recovered;
    return await (realReaddir as (...a: unknown[]) => Promise<unknown>)(...args);
  });
  syncBuiltinESMExports();
  t.mock.method(console, "warn", () => {});
  try {
    setRepoIndexConfig({ directories: [...DEFAULT_INDEXED_DIRECTORIES.map((path) => ({ path })), { path: "~/stalled" }] });
    assert.equal((await request("/api/trust/folders/offer", "GET")).status, 503);
    // A picked folder is checked against the offer, which needs the scan: refused, nothing written.
    assert.equal((await answer([code])).status, 503);
    assert.equal(hasAppConfigRow(APP_CONFIG_ENTRIES.trustedFoldersOffer), false);
    // Not now trusts nothing, so it answers without the scan and retires the card.
    const notNow = await answer([]);
    assert.equal(notNow.status, 200);
    assert.deepEqual(await notNow.json(), { show: false, folders: [] });
    assert.equal(getAppConfig(APP_CONFIG_ENTRIES.trustedFoldersOffer), "done");
    assert.deepEqual(lists(), empty);
  } finally {
    recover();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

test("an environment-managed index is never offered", async () => {
  process.env.MISSION_WORKSPACE_DIRS = code;
  try {
    assert.deepEqual(await offer(), { show: false, folders: [] });
  } finally {
    delete process.env.MISSION_WORKSPACE_DIRS;
  }
});

test("with the flag off both offer routes answer 404 and nothing is written", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: false });
  assert.equal((await request("/api/trust/folders/offer", "GET")).status, 404);
  assert.equal((await answer([code])).status, 404);
  assert.deepEqual(lists(), empty);
  assert.equal(hasAppConfigRow(APP_CONFIG_ENTRIES.trustedFoldersOffer), false);
});

test("grant writes queued in Trust run one at a time, in order, and a failure does not stop the next", async () => {
  const queue = createWriteQueue();
  const log: string[] = [];
  let releaseFirst!: () => void;
  const first = queue(async () => {
    log.push("first:start");
    await new Promise<void>((resolve) => { releaseFirst = resolve; });
    log.push("first:end");
    throw new Error("refused");
  });
  const second = queue(async () => { log.push("second"); return 2; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(log, ["first:start"], "the second write waits for the first");
  releaseFirst();
  await assert.rejects(first, /refused/);
  assert.equal(await second, 2);
  assert.deepEqual(log, ["first:start", "first:end", "second"]);
});

test("the offer card lists each folder ticked with its count and names the grants", () => {
  const html = renderToStaticMarkup(createElement(TrustedFoldersOffer, {
    folders: [
      { path: workspace, displayPath: "~/workspace", repoCount: 1 },
      { path: code, displayPath: "~/code", repoCount: 2 },
    ],
    selected: new Set([code]),
    busy: false,
    error: "Refused for a reason.",
    onToggle: () => {},
    onAnswer: () => {},
  }));
  assert.match(html, /aria-label="Trust your repository folders"/);
  assert.match(html, /Foreman, Workflows and GitHub\s+Inspector/);
  assert.match(html, /YOLO merges stay per repository/);
  assert.match(html, />~\/workspace<\/span>.*?<span class="trusted-folders-offer-count">1 repository</);
  assert.match(html, />~\/code<\/span>.*?<span class="trusted-folders-offer-count">2 repositories</);
  assert.match(html, new RegExp(`class="tt-desc">${code}<`), "the resolved path on hover");
  assert.equal((html.match(/checked=""/g) ?? []).length, 1, "only the selected folder is ticked");
  assert.match(html, />Trust selected folders</);
  assert.match(html, />Not now</);
  assert.match(html, /role="alert">Refused for a reason\./);

  const none = renderToStaticMarkup(createElement(TrustedFoldersOffer, {
    folders: [{ path: code, displayPath: "~/code", repoCount: 2 }, { path: dev, displayPath: "~/dev", repoCount: 0 }],
    selected: new Set<string>(),
    busy: false,
    error: null,
    onToggle: () => {},
    onAnswer: () => {},
  }));
  assert.match(none, /class="btn btn-primary" disabled=""[^>]*>Trust selected folders/, "nothing ticked, nothing to trust");
  assert.match(none, />~\/dev<\/span>.*?<span class="trusted-folders-offer-count">no repositories yet</, "an empty folder says so rather than 0");
});
