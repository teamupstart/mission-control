// Which installs are the same plugin. On GitHub a repository's number decides, so a rename or a
// transfer keeps its updates and another repository at the old address does not get them. Anywhere
// else the address does. The `gh` here answers as GitHub does; the repositories are local.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import type { UiPluginGitSource } from "../src/shared/ui-plugins.ts";
import { pluginManifestText, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { FakeGitHub, GitWeb } from "./helpers/ui-plugin-git.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-identity-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { GitPlugins } = await import("../src/server/ui-plugins/git-source.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { UiPluginUpdates } = await import("../src/server/ui-plugins/updates.ts");
after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

let web: GitWeb;
let github: FakeGitHub;
let store: InstanceType<typeof UiPluginStore>;
let updates: InstanceType<typeof UiPluginUpdates>;
beforeEach(() => {
  db.openDb().exec("DELETE FROM ui_plugins");
  web = new GitWeb(tempDir("ui-plugin-web-"));
  github = new FakeGitHub();
  store = new UiPluginStore({ git: new GitPlugins({ gh: github.gh, transport: web.transport() }) });
  updates = new UiPluginUpdates(store);
});

const manifest = (version: string) => ({ "plugin.json": pluginManifestText({ version }) });
/** A repository with one plugin at its top and one in each named folder. */
function repository(path: string, ...folders: string[]) {
  const repo = web.repo(path);
  for (const folder of ["", ...folders]) writePluginFolder(join(repo.work, folder));
  repo.commit({});
  return repo;
}
async function approved(link: string) {
  const added = await store.add(link);
  assert.ok(added.ok, JSON.stringify(added));
  const result = await store.approve(added.plugin.id, added.plugin.waiting!.fingerprint);
  assert.ok(result.ok);
  return result.plugin;
}
const keys = () => (db.openDb().prepare("SELECT source_key FROM ui_plugins ORDER BY created_at, id").all() as { source_key: string }[]).map((row) => row.source_key);

test("a repository that was renamed or transferred keeps its updates", async () => {
  const repo = repository("github.com/acme/boards");
  github.add(7, "acme/boards");
  const { id } = await approved("https://github.com/acme/boards");
  assert.deepEqual(keys(), ["github:7:"]);

  // Transferred to another owner, and only its new address is served.
  github.move(7, "newowner/team-boards");
  const moved = web.repo("github.com/newowner/team-boards");
  writePluginFolder(moved.work);
  moved.commit(manifest("2.0.0"));
  web.drop("github.com/acme/boards");
  await updates.check(id);
  const plugin = store.get(id)!;
  assert.equal(plugin.checkError, null);
  assert.equal(plugin.waiting?.manifest?.version, "2.0.0");
  assert.equal((plugin.source as UiPluginGitSource).address, "https://github.com/newowner/team-boards");
  assert.equal(plugin.current?.manifest?.version, "1.0.0", "the approved copy still runs");

  // Adding it by its old or new name is the same plugin.
  for (const link of ["https://github.com/acme/boards", "https://github.com/newowner/team-boards"]) {
    const again = await store.add(link);
    assert.ok(again.ok);
    assert.equal(again.plugin.id, id);
  }
  assert.ok(repo);
});

test("another repository at the old address is another plugin and gets none of its updates", async () => {
  repository("github.com/acme/boards");
  github.add(7, "acme/boards");
  const { id, current } = await approved("https://github.com/acme/boards");

  // The first one moved away, and somebody else made a new one under its name.
  github.move(7, "newowner/boards");
  repository("github.com/newowner/boards");
  web.drop("github.com/acme/boards");
  const impostor = web.repo("github.com/acme/boards");
  writePluginFolder(impostor.work);
  impostor.commit(manifest("6.6.6"));
  github.add(8, "acme/boards");
  web.asked.length = 0;
  await updates.check(id);
  assert.ok(web.asked.length > 0 && web.asked.every((address) => address === "https://github.com/newowner/boards"));
  assert.equal(store.get(id)?.waiting, null);
  assert.equal(store.get(id)?.current?.fingerprint, current!.fingerprint);

  const other = await store.add("https://github.com/acme/boards");
  assert.ok(other.ok);
  assert.notEqual(other.plugin.id, id);
  assert.deepEqual(keys().sort(), ["github:7:", "github:8:"]);

  // A repository that was deleted is not replaced by the one that has its name now.
  github.repositories.delete(7);
  await updates.check(id);
  assert.match(store.get(id)!.checkError!, /could not identify this repository/);
  assert.equal(store.get(id)!.waiting, null);
});

test("without a sign-in, or a number, a GitHub plugin is not added and says why", async () => {
  repository("github.com/acme/boards");
  github.add(7, "acme/boards");
  github.signedIn = false;
  const signedOut = await store.add("https://github.com/acme/boards");
  assert.ok(!signedOut.ok);
  assert.match(signedOut.problems.join(" "), /could not identify this repository\. Not signed in to github\.com/);
  github.signedIn = true;
  const unknown = await store.add("https://github.com/acme/nothing");
  assert.ok(!unknown.ok);
  assert.match(unknown.problems.join(" "), /github\.com\/acme\/nothing was not found/);
  const odd = new UiPluginStore({ git: new GitPlugins({ transport: web.transport(),
    gh: async () => ({ code: 0, stdout: "{}", stderr: "", signal: null, timedOut: false, aborted: false, notStarted: false }) }) });
  const numberless = await odd.add("https://github.com/acme/boards");
  assert.ok(!numberless.ok);
  assert.match(numberless.problems.join(" "), /GitHub did not give its number/);
  assert.deepEqual(keys(), []);

  // A sign-in that ends later only stops the checks.
  const { id } = await approved("https://github.com/acme/boards");
  github.signedIn = false;
  await updates.check(id);
  assert.match(store.get(id)!.checkError!, /Not signed in/);
  assert.equal((await store.runnable(id)).ok, true);
});

test("two folders of one repository are two plugins, on GitHub and anywhere else", async () => {
  repository("github.com/acme/boards", "one", "two");
  github.add(7, "acme/boards");
  repository("git.example.com/acme/boards", "one", "two");
  for (const address of ["https://github.com/acme/boards", "https://git.example.com/acme/boards"]) {
    const ids = [];
    for (const folder of ["one", "two"]) ids.push((await approved(`${address}#main:${folder}`)).id);
    assert.notEqual(ids[0], ids[1]);
    // The same place followed from another branch is the same plugin, which follows that branch from now on.
    const again = await store.add(`${address}#:one`);
    assert.ok(again.ok);
    assert.equal(again.plugin.id, ids[0]);
    assert.equal((again.plugin.source as UiPluginGitSource).ref, null);
  }
  assert.deepEqual(keys(), ["github:7:one", "github:7:two", "git:https://git.example.com/acme/boards#one", "git:https://git.example.com/acme/boards#two"]);
  // Anywhere but GitHub the address is the identity, so another address is another plugin.
  repository("git.example.com/other/boards", "one");
  const { id } = await approved("https://git.example.com/other/boards#main:one");
  assert.equal(store.list().length, 5);
  assert.equal(store.get(id)?.source.kind, "git");
});
