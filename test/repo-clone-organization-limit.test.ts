// Jordan's decision (First-dispatch contract question): the shared identity reads one page of at most
// 100 organizations (`user/orgs?per_page=100`) and nothing beyond it, and that limit is accepted for
// every consumer of the identity. This pins it for an account in 150 organizations, through the real
// identity reader: the picker's search, the clone resolve's `ownedByViewer`, and the trust box's
// default that follows from it. An organization among the first 100 behaves fully; one beyond is not
// the account's as far as these three are concerned.
import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const root = realpathSync(tempDir("mission-org-limit-"));
const home = join(root, "home");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = join(root, "state");
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { REPOSITORY_CLONE_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { forgetRepoCloneViewer, getRepoCloneViewer } = await import("../src/server/repo-clone/viewer.ts");
const { forgetGitHubRepositories } = await import("../src/server/repo-clone/github-list.ts");
const { trustBox } = await import("../src/web/lib/first-run-clone.ts");
type GitHubRepositoriesView = import("../src/shared/repo-clone.ts").GitHubRepositoriesView;
type RepoCloneResolution = import("../src/shared/repo-clone.ts").RepoCloneResolution;

openDb();
after(() => closeDb());

const log = join(root, "gh.log");
const fakeGh = join(root, "gh");
copyFileSync(new URL("./fixtures/fake-gh-clone.sh", import.meta.url), fakeGh);
chmodSync(fakeGh, 0o755);
Object.assign(process.env, {
  MISSION_GH_BIN: fakeGh,
  FAKE_GH_LOG: log,
  // 150 organizations: o0 to o149. GitHub answers the identity's one page with the first 100.
  FAKE_GH_ORGS: Array.from({ length: 150 }, (_, index) => `o${index}`).join(" "),
  FAKE_GH_KNOWN: "o99/tool o120/tool",
  FAKE_GH_REPOS: "o99/tool o120/toolkit",
});

const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });
const get = async (path: string) => (await (await app.request(path, { headers: { host: "127.0.0.1:7317" } })).json()) as GitHubRepositoriesView;
const resolve = async (repository: string) => {
  const response = await app.request("/api/repos/clone/resolve", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "application/json" },
    body: JSON.stringify({ repository, directory: join(home, "code") }),
  });
  assert.equal(response.status, 200, repository);
  return (await response.json()) as RepoCloneResolution;
};
const searches = (): string[] => readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("GRAPHQL: search"));

beforeEach(() => {
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: true });
  forgetRepoCloneViewer();
  forgetGitHubRepositories();
  writeFileSync(log, "");
});

test("the identity holds the first hundred organizations of 150, read as one page", async () => {
  const viewer = await getRepoCloneViewer({ fresh: true });
  assert.ok(viewer.ok);
  assert.equal(viewer.viewer.organizations.length, 100);
  assert.equal(viewer.viewer.organizations[0], "o0");
  assert.equal(viewer.viewer.organizations[99], "o99");
  const asked = readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("ARGV: ") && line.includes("user/orgs"));
  assert.equal(asked.length, 1, "one request for organizations");
  assert.ok(asked[0]!.includes("per_page=100") && !asked[0]!.includes("--paginate"));
});

test("picker: naming an organization in the identity narrows the search to it, and one beyond the first hundred is not recognized", async () => {
  const inside = await get("/api/github/repositories?q=o99/tool");
  assert.deepEqual(inside.repositories.map((row) => `${row.owner}/${row.name}`), ["o99/tool"]);
  assert.ok(searches().at(-1)!.endsWith("in:name fork:true org:o99"), "narrowed to o99 alone");

  await get("/api/github/repositories?q=o120/toolkit");
  assert.ok(searches().at(-1)!.includes("toolkit in:name fork:true user:ada"), "o120 is not in the identity, so the name is searched across the account's owners instead");
  const unnarrowed = searches().at(-1)!;
  assert.ok(!unnarrowed.includes("org:o120"), unnarrowed);
});

test("clone resolve: ownedByViewer is true for an organization in the identity and false beyond the first hundred", async () => {
  assert.equal((await resolve("o99/tool")).ownedByViewer, true);
  assert.equal((await resolve("o120/tool")).ownedByViewer, false);
});

test("trust default: the box starts ticked for the organization in the identity and unticked, naming the owner, beyond it", async () => {
  const defaults = async (repository: string) => {
    const resolution = await resolve(repository);
    return trustBox({ trustedFoldersOn: false, resolution, directory: join(home, "code"), covering: null });
  };
  const inside = await defaults("o99/tool");
  assert.ok(inside?.kind === "offer" && inside.checked === true && inside.note === null);
  const beyond = await defaults("o120/tool");
  assert.ok(beyond?.kind === "offer" && beyond.checked === false);
  assert.match(beyond?.kind === "offer" ? (beyond.note ?? "") : "", /not a member of o120/);
});
