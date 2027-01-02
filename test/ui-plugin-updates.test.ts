// Newer versions: when a repository is asked, what is offered, going back and forward, and loading
// what changed in a folder. Nothing here runs a version before it is approved.
import assert from "node:assert/strict";
import { chmodSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import { pluginManifestText, writeFiles, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { GitWeb, type ServedRepo } from "./helpers/ui-plugin-git.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-updates-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { UI_PLUGINS_DIR } = await import("../src/server/config.ts");
const { GitPlugins } = await import("../src/server/ui-plugins/git-source.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { UI_PLUGIN_CHECK_AGE_MS, UiPluginUpdates } = await import("../src/server/ui-plugins/updates.ts");
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const LINK = "https://git.example.com/acme/board";
const HOUR = 60 * 60 * 1000;
let clock = 0;
let web: GitWeb;
let repo: ServedRepo;
let store: InstanceType<typeof UiPluginStore>;
let updates: InstanceType<typeof UiPluginUpdates>;
beforeEach(() => {
  db.openDb().exec("DELETE FROM ui_plugins");
  clock = 1_800_000_000_000;
  web = new GitWeb(tempDir("ui-plugin-web-"));
  repo = web.repo("git.example.com/acme/board");
  writePluginFolder(repo.work);
  repo.commit({});
  store = new UiPluginStore({ now: () => clock, git: new GitPlugins({ transport: web.transport() }) });
  updates = new UiPluginUpdates(store);
});

const version = (number: string) => ({ "plugin.json": pluginManifestText({ version: number }) });
async function approve(id: string) {
  clock += 1;
  const result = await store.approve(id, store.get(id)!.waiting!.fingerprint);
  assert.ok(result.ok, JSON.stringify(result));
  return result.plugin;
}
async function approved(from = LINK) {
  const added = await store.add(from);
  assert.ok(added.ok, JSON.stringify(added));
  return approve(added.plugin.id);
}
const back = async (id: string) => {
  const result = await store.goBack(id);
  assert.ok(result.ok, JSON.stringify(result));
  return result.plugin;
};
const running = async (id: string) => {
  const result = await store.runnable(id);
  return result.ok ? result.manifest.version : result.reason;
};

test("a plugin from Git is checked once a day while plugins are on, and never when it names one commit", async () => {
  const { id } = await approved();
  // The same place added by its commit is no longer followed, and added by its branch is again.
  assert.ok((await store.add(`${LINK}#${repo.git("rev-parse", "HEAD")}`)).ok);
  assert.equal(store.toCheck(id), null);
  assert.ok((await store.add(LINK)).ok);
  const exact = web.repo("git.example.com/acme/pinned");
  writePluginFolder(exact.work);
  const commit = exact.commit(version("9.0.0"));
  const { id: pinnedId } = await approved(`https://git.example.com/acme/pinned#${commit}`);
  exact.commit(version("9.1.0"));
  const folder = await approved(writePluginFolder(join(home, "a-folder", "acme"), version("5.0.0")));

  const due = () => store.dueForCheck(UI_PLUGIN_CHECK_AGE_MS);
  assert.deepEqual(due(), [], "adding it just read it");
  clock += 23 * HOUR;
  assert.deepEqual(due(), []);
  web.asked.length = 0;
  await updates.look();
  assert.deepEqual(web.asked, [], "nothing is checked before the daily checks start");
  const stop = updates.start();
  await updates.look();
  assert.deepEqual(web.asked, []);
  clock += 2 * HOUR;
  assert.deepEqual(due(), [id], "only the one that follows a branch");
  await updates.look();
  assert.deepEqual([...new Set(web.asked)], [LINK]);
  assert.equal(store.get(id)?.lastCheckedAt, clock);
  assert.deepEqual(due(), []);
  stop();
  clock += 25 * HOUR;
  web.asked.length = 0;
  await updates.look();
  assert.deepEqual(web.asked, [], "and nothing is once plugins are off");
  for (const other of [pinnedId, folder.id]) {
    assert.equal(store.toCheck(other), null);
    await updates.check(other);
    assert.equal(store.get(other)?.waiting, null);
  }
  // A clock set back does not stop the checks for as long as it was wrong.
  db.openDb().prepare("UPDATE ui_plugins SET last_checked_at = ? WHERE id = ?").run(clock + 1000 * HOUR, id);
  assert.deepEqual(due(), [id]);
});

test("an update waits with its changed files while the approved version runs", async () => {
  const { id, current } = await approved();
  repo.git("rm", "--quiet", `${PLUGIN_SECTION}/background.html`);
  const commit = repo.commit({ "plugin.json": pluginManifestText({ version: "1.1.0" }).replace(/,\s*"background": "background\.html"/, ""), [`${PLUGIN_SECTION}/new.html`]: "new" });
  await updates.check(id);
  const plugin = store.get(id)!;
  assert.equal(plugin.checkError, null);
  assert.equal(await running(id), "1.0.0");
  assert.equal(plugin.waiting?.manifest?.version, "1.1.0");
  assert.equal(plugin.waiting?.approvedAt, null);
  assert.equal(plugin.waiting?.commit, commit);
  assert.deepEqual(plugin.changes, { total: 3, files: [
    { path: `${PLUGIN_SECTION}/background.html`, change: "removed" }, { path: `${PLUGIN_SECTION}/new.html`, change: "added" }, { path: "plugin.json", change: "changed" },
  ] });

  // A newer one replaces what waits, and the one before it is no longer kept.
  const old = plugin.waiting!.fingerprint;
  repo.commit({ "notes.txt": "1.2.0" });
  await updates.check(id);
  assert.notEqual(store.get(id)?.waiting?.fingerprint, old);
  assert.ok(!readdirSync(UI_PLUGINS_DIR).includes(old));
  assert.equal((await store.approve(id, old)).ok, false);
  const taken = await approve(id);
  assert.equal(taken.previous?.fingerprint, current!.fingerprint);
  assert.equal(taken.changes, null);
  assert.equal(await running(id), "1.1.0");
});

test("the same files under a new commit offer nothing, and neither do the version before or an update taken back", async () => {
  const { id } = await approved();
  repo.push("nothing changed");
  await updates.check(id);
  assert.equal(store.get(id)?.waiting, null);
  repo.commit(version("2.0.0"));
  await updates.check(id);
  await approve(id);
  // The author returns to the first files. They are the version before, so there is Go back for that.
  repo.commit(version("1.0.0"));
  await updates.check(id);
  assert.equal(store.get(id)?.waiting, null);
  // An update the author takes back before it was approved no longer waits.
  repo.commit(version("3.0.0"));
  await updates.check(id);
  assert.equal(store.get(id)?.waiting?.manifest?.version, "3.0.0");
  repo.commit(version("2.0.0"));
  await updates.check(id);
  assert.equal(store.get(id)?.waiting, null);
  assert.equal(await running(id), "2.0.0");
});

test("going back and forward needs no new approval, and keeps what waits", async () => {
  const { id } = await approved();
  assert.deepEqual(await store.goBack(id), { ok: false, status: 409, problems: ["There is no earlier version to go back to."] });
  repo.commit(version("2.0.0"));
  await updates.check(id);
  await approve(id);
  repo.commit(version("3.0.0"));
  await updates.check(id);

  const first = await back(id);
  assert.equal(await running(id), "1.0.0");
  assert.equal(first.previous?.manifest?.version, "2.0.0");
  assert.ok(first.previous!.approvedAt! > first.current!.approvedAt!, "the window can say it is forward from here");
  assert.equal(first.waiting?.manifest?.version, "3.0.0");
  // A check must not offer again what is running or was running.
  repo.commit(version("2.0.0"));
  await updates.check(id);
  assert.equal(store.get(id)?.waiting, null);
  await back(id);
  assert.equal(await running(id), "2.0.0");

  // Its kept files were changed on disk, so they are not the approved ones and do not run.
  const copy = join(UI_PLUGINS_DIR, first.current!.fingerprint, "plugin.json");
  chmodSync(copy, 0o600);
  writeFileSync(copy, "{}");
  const damaged = await store.goBack(id);
  assert.ok(!damaged.ok);
  assert.match(damaged.problems[0]!, /not the ones you approved/);
  assert.equal(await running(id), "2.0.0");
});

test("a check that fails says why and changes nothing else, and the next one clears it", async () => {
  const followed = web.repo("git.example.com/acme/branch");
  writePluginFolder(followed.work);
  followed.commit(version("1.0.0"), "release");
  const { id } = await approved("https://git.example.com/acme/branch#release");
  followed.commit(version("1.1.0"), "release");
  await updates.check(id);
  const before = store.get(id)!;
  assert.equal(before.waiting?.manifest?.version, "1.1.0");
  followed.git("push", "--quiet", followed.bare, ":refs/heads/release");
  clock += HOUR;
  await updates.check(id);
  const failed = store.get(id)!;
  assert.match(failed.checkError!, /There is no branch or tag called "release"/);
  assert.equal(failed.lastCheckedAt, clock);
  assert.deepEqual({ ...failed, checkError: null, lastCheckedAt: before.lastCheckedAt }, before);
  assert.equal(await running(id), "1.0.0");
  // A version this Mission Control cannot use is a reason too, and is not offered.
  followed.commit({ "plugin.json": "{" }, "release");
  await updates.check(id);
  assert.match(store.get(id)!.checkError!, /newest version cannot be used\. plugin\.json is not valid JSON/);
  followed.commit(version("1.2.0"), "release");
  await updates.check(id);
  assert.equal(store.get(id)?.checkError, null);
  assert.equal(store.get(id)?.waiting?.manifest?.version, "1.2.0");
});

test("a plugin removed or pointed elsewhere during its check keeps nothing from it", async () => {
  const { id } = await approved();
  const source = store.toCheck(id)!.source;
  repo.commit(version("2.0.0"));
  const found = await store.git.latest(source, new Set());
  await store.recordCheck(id, { ...source, ref: "old" }, found);
  assert.equal(store.get(id)?.waiting, null);
  await store.remove(id);
  await store.recordCheck(id, source, found);
  assert.deepEqual(store.list(), []);
});

test("a check still under way when plugins are turned off keeps nothing", async () => {
  const { id } = await approved();
  const { source } = store.toCheck(id)!;
  const before = store.get(id);
  repo.commit(version("2.0.0"));
  const latest = store.git.latest.bind(store.git);
  const stop = updates.start();
  // Turned off when the reading is done and its result is not yet kept.
  store.git.latest = async (...asked) => {
    const found = await latest(...asked);
    stop();
    return found;
  };
  await updates.check(id);
  assert.deepEqual(store.get(id), before);

  // Turned off while the newer version's files are being copied.
  const found = await latest(source, new Set());
  const stopping = new AbortController();
  const recorded = store.recordCheck(id, source, found, stopping.signal);
  while (!readdirSync(UI_PLUGINS_DIR).some((name) => name.startsWith(".incoming-"))) await new Promise((resolve) => setImmediate(resolve));
  stopping.abort();
  await recorded;
  assert.deepEqual(store.get(id), before);
});

test("changes in a folder are noticed, and loading them copies and approves exactly those", async () => {
  const folder = writePluginFolder(join(home, `folder-${clock}`, "acme-board"));
  const added = await store.add(folder);
  assert.ok(added.ok);
  const { id } = added.plugin;
  const page = `${PLUGIN_SECTION}/board.html`;
  writeFiles(folder, { [page]: "before it is approved" });
  assert.deepEqual(await store.folderNow(id), { state: "same" }, "the first approval has its own window");
  assert.equal((await store.offerFolder(id, "0".repeat(64))).ok, false);
  assert.ok((await store.add(folder)).ok);
  await approve(id);
  assert.deepEqual(await store.folderNow(id), { state: "same" });

  writeFiles(folder, { [page]: "edited" });
  const changed = await store.folderNow(id);
  assert.equal(changed.state, "changed");
  assert.deepEqual(await store.folderNow(id), changed);
  const fingerprint = (changed as { fingerprint: string }).fingerprint;
  // Edited again after the button was drawn: the click named other files.
  writeFiles(folder, { [page]: "edited again" });
  const late = await store.offerFolder(id, fingerprint);
  assert.ok(!late.ok);
  assert.match(late.problems[0]!, /changed again/);
  assert.equal(store.get(id)?.waiting, null);
  const now = await store.folderNow(id) as { state: string; fingerprint: string };
  assert.ok((await store.offerFolder(id, now.fingerprint)).ok);
  assert.equal((await approve(id)).current?.fingerprint, now.fingerprint);
  assert.deepEqual(await store.folderNow(id), { state: "same" });

  // Going back leaves the folder holding the version kept beside it, which is not news.
  await back(id);
  assert.deepEqual(await store.folderNow(id), { state: "same" });
  const closed = join(folder, PLUGIN_SECTION);
  chmodSync(closed, 0o000);
  try {
    assert.deepEqual(await store.folderNow(id), { state: "broken", problems: [`Mission Control cannot read ${realpathSync(folder)} (EACCES).`] });
  } finally {
    chmodSync(closed, 0o700);
  }
  const above = join(folder, "..");
  const { path } = store.get(id)!.source as { path: string };
  chmodSync(above, 0o000);
  try {
    assert.deepEqual(await store.folderNow(id), { state: "broken", problems: [`Mission Control cannot read ${path} (EACCES).`] });
  } finally {
    chmodSync(above, 0o700);
  }
  writeFiles(folder, { "plugin.json": "{" });
  assert.deepEqual(await store.folderNow(id), { state: "broken", problems: ["plugin.json is not valid JSON."] });
  rmSync(join(folder, "plugin.json"));
  assert.deepEqual(await store.folderNow(id), { state: "broken", problems: [`There is no plugin.json in ${realpathSync(folder)}.`] });
  rmSync(folder, { recursive: true });
  assert.deepEqual(await store.folderNow(id), { state: "same" });
  const git = await approved();
  repo.commit(version("2.0.0"));
  assert.deepEqual(await store.folderNow(git.id), { state: "same" }, "a plugin from Git has its daily check instead");
  assert.equal((await store.offerFolder(git.id, "0".repeat(64))).ok, false);
});

test("a schema 199 database gains the columns for Git plugins and keeps its approvals", async () => {
  const folder = writePluginFolder(join(home, "upgrade", "acme-board"));
  const { id, current } = await approved(folder);
  const before = db.openDb();
  before.exec(`
    ALTER TABLE ui_plugins DROP COLUMN last_checked_at;
    ALTER TABLE ui_plugins DROP COLUMN check_error;
    ALTER TABLE ui_plugin_versions DROP COLUMN commit_oid;
    PRAGMA user_version = 199;
  `);
  const key = before.prepare("SELECT source_key FROM ui_plugins").get();
  db.closeDb();
  const upgraded = db.openDb();
  assert.equal((upgraded.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  assert.ok(db.CURRENT_DATABASE_SCHEMA_VERSION >= 200);
  assert.deepEqual(upgraded.prepare("SELECT source_key FROM ui_plugins").get(), key);
  store = new UiPluginStore();
  assert.equal(await running(id), "1.0.0");
  const plugin = store.get(id)!;
  assert.equal(plugin.current?.fingerprint, current!.fingerprint);
  assert.deepEqual([plugin.current?.commit, plugin.lastCheckedAt, plugin.checkError], [null, null, null]);
  assert.ok((await store.add(folder)).ok, "the same folder is still the same plugin");
  assert.equal(store.list().length, 1);
});
