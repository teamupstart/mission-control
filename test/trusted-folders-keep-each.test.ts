// Stopping trust in a folder with "Keep each as its own grant" (`DELETE /api/trust/folders` with
// `keepRepositories`) must not let a repository walk run between the walk that marks the folder
// and the trust write. A walk there could clear the mark, and a clone landing in that moment,
// while the folder is still trusted, would then be judged untrusted and lose its new tag.
//
// In its own file because the scan cache is off here (`MISSION_REPOS_CACHE_MS=0`, read when
// `repos.ts` loads): every read walks, as a read past the cache window or after an invalidation
// would, so a fresh read placed between the mark and the write is a real walk, not a cache hit.
//
// The mark is observed at the trust write itself: the route announces the committed Foreman
// change (`settings_config_changed`) synchronously, before it builds its answer, and the answer's
// own folder view runs another walk - after trust is removed, which is the walk the mark exists
// for, and which then clears it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `homedir()` reads HOME on every call, and `openDb` refuses a state home this
// file did not name.
const root = realpathSync(tempDir("mission-trusted-folders-keep-each-"));
const home = join(root, "home");
const state = join(home, "box", "state");
mkdirSync(join(home, "box"), { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
process.env.MISSION_REPOS_CACHE_MS = "0";
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { getForemanConfig } = await import("../src/server/foreman/config.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { listRepos } = await import("../src/server/repos.ts");
const { arrivalState, clearArrivalState } = await import("../src/server/repo-first-seen.ts");
const { TRUSTED_FOLDERS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");

openDb();
after(() => closeDb());

const code = join(home, "code");
execFileSync("git", ["init", "-q", join(code, "a")], { stdio: "ignore" });

const registry = new Registry();
const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });
const folders = (method: "POST" | "DELETE", body: unknown) => app.request("/api/trust/folders", {
  method,
  headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
  body: JSON.stringify(body),
});

test("stopping trust with Keep each as its own grant leaves the folder marked when the trust write lands", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  assert.equal((await folders("POST", { path: code })).status, 200);
  await listRepos({ rescan: true });

  // Every read walks here. The list of what the folder covers is read before the walk that marks
  // it, so no walk runs between the mark and the write. Observed at the moment the write commits.
  let markedAtWrite: boolean | null = null;
  const stop = registry.subscribe((event) => {
    if (event.type === "settings_config_changed" && event.domain === "foreman" && markedAtWrite === null) {
      markedAtWrite = (arrivalState().trustedWhenUnsearched ?? []).includes(code);
    }
  });
  try {
    const res = await folders("DELETE", { path: code, keepRepositories: true });
    assert.equal(res.status, 200);
  } finally {
    stop();
  }
  assert.deepEqual(getForemanConfig().repoAllowlist, [join(code, "a")], "each repository kept as its own grant");
  assert.equal(markedAtWrite, true, "the folder is still marked when the trust write commits");
  // The answer's own walk ran after trust was removed and searched all of the folder: that is the
  // walk the mark was kept for, and it has done its job.
  assert.ok(!(arrivalState().trustedWhenUnsearched ?? []).includes(code));
});

test("a repository cloned after Keep each reads the folder, and found by the walk before the write, keeps its own grant", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  assert.equal((await folders("POST", { path: code })).status, 200);
  await listRepos({ rescan: true });

  // The route's first read lists the folder, then the clone lands: that read cannot know about
  // it, and the walk the route takes next, before the trust write, finds it.
  const late = join(code, "late");
  const readdir = fsp.readdir;
  let cloned = false;
  fsp.readdir = (async (...args: Parameters<typeof readdir>) => {
    const entries = await readdir(...args);
    if (!cloned && String(args[0]) === code) {
      cloned = true;
      execFileSync("git", ["init", "-q", late], { stdio: "ignore" });
    }
    return entries;
  }) as typeof readdir;
  syncBuiltinESMExports();
  try {
    const res = await folders("DELETE", { path: code, keepRepositories: true });
    assert.equal(res.status, 200);
  } finally {
    fsp.readdir = readdir;
    syncBuiltinESMExports();
  }
  assert.ok(cloned, "the clone landed during the request");
  assert.deepEqual(getForemanConfig().repoAllowlist, [join(code, "a"), late], "the late clone keeps its own grant too");
  // It landed while the folder was trusted, so it is tagged new as well.
  assert.equal(arrivalState().arrivals[late]?.seen, false);
});

// Trusting a folder has the mirror window: a clone that lands after the walk before the write has
// passed the folder, and before the grant is written. Nothing can tell it from a clone made just
// after the write, so it is classified as having landed trusted and is tagged new: it was not in
// the scope the operator confirmed, and the tag is how they learn of it. Erring the other way
// would leave a clone made just after trusting silently trusted.
test("a clone that lands after the walk before trusting a folder, and before the grant is written, is tagged new", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: TRUSTED_FOLDERS_FLAG_ID, enabled: true });
  clearArrivalState();
  setRepoIndexConfig({ directories: [{ path: "~/code" }] });
  await listRepos({ rescan: true });

  const edge = join(code, "edge");
  const readdir = fsp.readdir;
  let cloned = false;
  fsp.readdir = (async (...args: Parameters<typeof readdir>) => {
    const entries = await readdir(...args);
    if (!cloned && String(args[0]) === code) {
      cloned = true;
      execFileSync("git", ["init", "-q", edge], { stdio: "ignore" });
    }
    return entries;
  }) as typeof readdir;
  syncBuiltinESMExports();
  try {
    assert.equal((await folders("POST", { path: code })).status, 200);
  } finally {
    fsp.readdir = readdir;
    syncBuiltinESMExports();
  }
  assert.ok(cloned, "the clone landed during the request, after the walk listed the folder");
  assert.ok(getForemanConfig().repoAllowlist.includes(code), "the folder is trusted");
  await listRepos({ rescan: true });
  assert.equal(arrivalState().arrivals[edge]?.seen, false, "the clone is tagged new");
});
