// `repository-clone` moved from preview to default-on. An installation that stored an off choice
// while it was a preview must come back up with cloning still off: the stored choice wins over the
// stage when the daemon starts, and no clone surface answers. Each case closes the database and
// opens it again, so the flag store is read from disk the way a daemon start reads it, not carried
// over from the process that wrote it.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-clone-stored-off-");
process.env.HARNESS_HOME = home;
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb, setAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { featureEnabled } = await import("../src/server/feature-flags/index.ts");
const { REPOSITORY_CLONE_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { FEATURE_FLAGS } = await import("../src/shared/feature-flag-registry.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** Store `config` as an earlier daemon would have, then start again from the stored database. */
function restartWith(config: { enableAll: boolean; overrides: Record<string, boolean> }): void {
  openDb();
  setAppConfig(APP_CONFIG_ENTRIES.featureFlags, config);
  closeDb();
  openDb();
}

const app = () => buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });
const get = (path: string) => app().request(path, { method: "GET", headers: { host: "127.0.0.1:7317" } });

const CLONE_ROUTES = ["/api/repos/clone/config", "/api/repos/clones", "/api/github/repositories"];

test("the flag ships at default-on", () => {
  const definition = (FEATURE_FLAGS as readonly { id: string; stage: string }[]).find((flag) => flag.id === REPOSITORY_CLONE_FLAG_ID);
  assert.equal(definition?.stage, "default-on");
});

test("a stored off choice survives a daemon start under the default-on stage", async () => {
  restartWith({ enableAll: false, overrides: { [REPOSITORY_CLONE_FLAG_ID]: false } });
  assert.equal(featureEnabled(REPOSITORY_CLONE_FLAG_ID), false);
  for (const path of CLONE_ROUTES) {
    const response = await get(path);
    assert.equal(response.status, 404, path);
    assert.deepEqual(await response.json(), { error: "This feature is disabled.", feature: REPOSITORY_CLONE_FLAG_ID }, path);
  }
});

test("Enable all does not turn a stored off back on at startup", async () => {
  restartWith({ enableAll: true, overrides: { [REPOSITORY_CLONE_FLAG_ID]: false } });
  assert.equal(featureEnabled(REPOSITORY_CLONE_FLAG_ID), false);
  assert.equal((await get("/api/repos/clone/config")).status, 404);
});

test("an installation with no stored choice starts with cloning on", async () => {
  restartWith({ enableAll: false, overrides: {} });
  assert.equal(featureEnabled(REPOSITORY_CLONE_FLAG_ID), true);
  const response = await get("/api/repos/clone/config");
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as { directory?: unknown }).directory !== undefined, true);
});
