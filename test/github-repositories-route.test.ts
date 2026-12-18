// `GET /api/github/repositories`, the picker's GitHub group (plan section 7.1 "Option A at scale"):
// the call budget (one GraphQL call per cache window, joined in-flight reads, no call for text
// under two characters), the scoped search string, the paused state, SSO notes, the deadline, the
// on-disk comparison (folder-named checkouts only, computed per answer) and the flag. In process
// through `buildApp`, with the clone service's fake `gh`; every GraphQL call is a line in its log.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const root = realpathSync(tempDir("mission-github-repositories-"));
const home = join(root, "home");
const state = join(root, "state");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { REPOSITORY_CLONE_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { forgetRepoCloneViewer } = await import("../src/server/repo-clone/viewer.ts");
const { forgetGitHubRepositories, githubSearchStrings, listGitHubRepositories, setGitHubListTestHooks } = await import("../src/server/repo-clone/github-list.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { locateExecutableSync } = await import("../src/server/executables/locator.ts");
const { invalidateReposCache } = await import("../src/server/repos.ts");
type GitHubRepositoriesView = import("../src/shared/repo-clone.ts").GitHubRepositoriesView;

openDb();
after(() => {
  setGitHubListTestHooks({ clock: null, timeoutMs: null });
  closeDb();
});

const log = join(root, "gh.log");
const fakeGh = join(root, "gh");
copyFileSync(new URL("./fixtures/fake-gh-clone.sh", import.meta.url), fakeGh);
chmodSync(fakeGh, 0o755);
Object.assign(process.env, { MISSION_GH_BIN: fakeGh, FAKE_GH_LOG: log, FAKE_GH_ORGS: "acme" });

const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });
const request = (path: string, headers: Record<string, string> = {}) =>
  app.request(path, { method: "GET", headers: { host: "127.0.0.1:7317", ...headers } });
const view = async (path: string) => (await (await request(path)).json()) as GitHubRepositoriesView;

/** The GraphQL calls `gh` has been asked for, one line each. */
const graphqlCalls = (): string[] =>
  readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("GRAPHQL: "));
const noCalls = (): void => writeFileSync(log, "");
/** How many times `gh api rate_limit` (the free budget read) was asked for. */
const probeCalls = (): number => readFileSync(log, "utf8").split("\n").filter((line) => line === "RATE_LIMIT").length;
/** Wait until `gh` has been asked for `count` GraphQL calls: a loaded machine can take a while to start one. */
async function callsReached(count: number): Promise<void> {
  for (const deadline = Date.now() + 15_000; graphqlCalls().length < count && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(graphqlCalls().length >= count, `${count} call(s) reached gh`);
}

const ENV_KEYS = ["FAKE_GH_REPOS", "FAKE_GH_TOTAL", "FAKE_GH_RATE", "FAKE_GH_PROBE_RATE", "FAKE_GH_RATE_LIMIT_FAIL", "FAKE_GH_SSO_ORG", "FAKE_GH_RATE_LIMITED", "FAKE_GH_GRAPHQL_DELAY", "FAKE_GH_GRAPHQL_HOLD", "FAKE_GH_GRAPHQL_ERROR_STRING", "FAKE_GH_SSO_NULL_FIRST", "FAKE_GH_RATE_BY_NAME", "FAKE_GH_API_DELAY", "FAKE_GH_GRAPHQL_ERROR", "FAKE_GH_SIGNED_OUT", "FAKE_GH_LOGIN"];
const src = join(home, "src");
const T0 = Date.parse("2026-12-18T12:00:00Z");
let clock = T0;

beforeEach(() => {
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: true });
  for (const key of ENV_KEYS) delete process.env[key];
  process.env.FAKE_GH_REPOS = "ada/tool:private acme/widgets:fork acme/api:archived acme/docs";
  process.env.FAKE_GH_ORGS = "acme";
  clock = T0;
  setGitHubListTestHooks({ clock: () => clock, timeoutMs: null });
  forgetGitHubRepositories();
  forgetRepoCloneViewer();
  execFileSync("rm", ["-rf", src]);
  setRepoIndexConfig({ directories: [] });
  invalidateReposCache();
  noCalls();
});

function checkout(path: string, repository: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", path], { stdio: "pipe" });
  execFileSync("git", ["-C", path, "remote", "add", "origin", `https://github.com/${repository}.git`], { stdio: "pipe" });
  return realpathSync(path);
}

test("with the flag off the route answers 404 and names the feature", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: false });
  const response = await request("/api/github/repositories");
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: "This feature is disabled.", feature: REPOSITORY_CLONE_FLAG_ID });
  assert.equal(graphqlCalls().length, 0);
});

test("a request from another origin is refused, and an agent may read", async () => {
  assert.equal((await request("/api/github/repositories", { origin: "https://evil.example" })).status, 403);
  assert.equal((await request("/api/github/repositories", { "x-harness-token": "an-agent-holds-this" })).status, 200);
});

test("the recent list is one GraphQL call per cache window, however often it is asked", async () => {
  const first = await view("/api/github/repositories");
  assert.equal(first.login, "ada");
  assert.equal(first.mode, "recent");
  assert.equal(first.query, null);
  assert.deepEqual(first.repositories.map((row) => `${row.owner}/${row.name}`), ["ada/tool", "acme/widgets", "acme/api", "acme/docs"]);
  assert.deepEqual(first.repositories.map((row) => [row.visibility, row.isFork, row.archived]), [
    ["private", false, false], ["public", true, false], ["public", false, true], ["public", false, false],
  ]);
  assert.equal(first.hasMore, false);
  assert.equal(first.paused, null);
  for (let ask = 0; ask < 5; ask += 1) await view("/api/github/repositories");
  assert.deepEqual(graphqlCalls(), ["GRAPHQL: recent"]);
});

test("simultaneous first opens share one read", async () => {
  process.env.FAKE_GH_GRAPHQL_DELAY = "0.3";
  const answers = await Promise.all(Array.from({ length: 6 }, () => view("/api/github/repositories")));
  assert.ok(answers.every((answer) => answer.repositories.length === 4));
  assert.equal(graphqlCalls().length, 1);
});

test("a stale recent list is answered from the cache and refreshed once behind the answer", async () => {
  await view("/api/github/repositories");
  noCalls();
  process.env.FAKE_GH_REPOS = "ada/newest ada/tool:private";
  clock = T0 + 11 * 60 * 1000;
  // GitHub's answer is held shut: the stale rows can only have been served without it.
  const gate = join(root, "graphql.gate");
  execFileSync("rm", ["-f", gate]);
  process.env.FAKE_GH_GRAPHQL_HOLD = gate;
  const stale = await view("/api/github/repositories");
  assert.deepEqual(stale.repositories.map((row) => row.name), ["tool", "widgets", "api", "docs"], "answered while GitHub had not");
  // Asking again while the refresh runs joins it rather than starting another, and is still the cached answer.
  assert.deepEqual((await view("/api/github/repositories")).repositories.map((row) => row.name), ["tool", "widgets", "api", "docs"]);
  writeFileSync(gate, "go");
  let refreshed = await view("/api/github/repositories");
  for (const deadline = Date.now() + 10_000; refreshed.repositories[0]?.name !== "newest" && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    refreshed = await view("/api/github/repositories");
  }
  assert.deepEqual(refreshed.repositories.map((row) => row.name), ["newest", "tool"]);
  assert.equal(graphqlCalls().length, 1, "one refresh, however many callers asked while it ran");
});

test("a stale recent list is served at once even when the budget window has passed and the budget read fails", async () => {
  process.env.FAKE_GH_RATE = `4900 ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
  await view("/api/github/repositories"); // cached, with a budget that resets in ten minutes
  noCalls();
  clock = T0 + 11 * 60 * 1000; // the list is stale and so is the budget window
  process.env.FAKE_GH_RATE_LIMIT_FAIL = "1"; // offline: the free budget read fails
  const response = await request("/api/github/repositories");
  assert.equal(response.status, 200, "the cached rows, not an error");
  const stale = (await response.json()) as GitHubRepositoriesView;
  assert.deepEqual(stale.repositories.map((row) => row.name), ["tool", "widgets", "api", "docs"]);
  // The refresh behind it read the budget, found it failing, and made no GraphQL call.
  for (const deadline = Date.now() + 10_000; probeCalls() < 1 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(graphqlCalls().length, 0, "no GraphQL call while the budget could not be read");
  // Back online, the next ask refreshes it: one budget read, one call, and nobody waited for either.
  delete process.env.FAKE_GH_RATE_LIMIT_FAIL;
  process.env.FAKE_GH_RATE = `4900 ${new Date(T0 + 70 * 60 * 1000).toISOString()}`;
  process.env.FAKE_GH_REPOS = "ada/fresh";
  const served = await view("/api/github/repositories");
  assert.equal(served.repositories[0]?.name, "tool", "still the stale rows while the refresh runs");
  let refreshed = served;
  for (const deadline = Date.now() + 10_000; refreshed.repositories[0]?.name !== "fresh" && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    refreshed = await view("/api/github/repositories");
  }
  assert.equal(refreshed.repositories[0]?.name, "fresh");
  assert.equal(graphqlCalls().length, 1, "one refresh, however many asked");
});

test("with nothing cached, a failed budget read is an error and no GraphQL call; once it works, a retry succeeds", async () => {
  process.env.FAKE_GH_RATE_LIMIT_FAIL = "1"; // offline: the free budget read fails
  for (const path of ["/api/github/repositories", "/api/github/repositories?q=widgets"]) {
    const response = await request(path);
    assert.equal(response.status, 502, path);
    const body = (await response.json()) as { error: string; code: string; repositories?: unknown };
    assert.equal(body.code, "unknown", path);
    assert.match(body.error, /rate limit/, path);
    assert.equal(body.repositories, undefined, "no rows were offered");
  }
  assert.equal(graphqlCalls().length, 0, "GitHub was never asked for rows");
  assert.equal(probeCalls(), 2, "each ask tried the budget again: the failure is not remembered");
  delete process.env.FAKE_GH_RATE_LIMIT_FAIL;
  const retried = await view("/api/github/repositories");
  assert.equal(retried.repositories.length, 4);
  assert.equal(graphqlCalls().length, 1);
  assert.equal(probeCalls(), 3);
});

test("hasMore says GitHub holds more than the rows returned", async () => {
  process.env.FAKE_GH_TOTAL = "212";
  assert.equal((await view("/api/github/repositories")).hasMore, true);
  assert.equal((await view("/api/github/repositories?q=wid")).hasMore, true);
});

test("a search is one scoped call per query, cached, and never under two characters", async () => {
  const answer = await view("/api/github/repositories?q=Wid");
  assert.equal(answer.mode, "search");
  assert.equal(answer.query, "wid");
  assert.deepEqual(answer.repositories.map((row) => row.name), ["widgets"]);
  assert.deepEqual(graphqlCalls(), ["GRAPHQL: search q=wid in:name fork:true user:ada org:acme"]);
  await view("/api/github/repositories?q=wid");
  await view("/api/github/repositories?q=WID");
  assert.equal(graphqlCalls().length, 1, "the same query inside five minutes is answered from the cache");
  clock = T0 + 6 * 60 * 1000;
  await view("/api/github/repositories?q=wid");
  assert.equal(graphqlCalls().length, 2, "and asked again once its window has passed");

  noCalls();
  for (const q of ["w", "", " ", "%20%20", "+", "a:", "x%20org:acme"]) {
    const response = await request(`/api/github/repositories?q=${q}`);
    // An empty or blank q is the recent list; a single searchable character is refused. Neither is a search.
    assert.ok([200, 400].includes(response.status), `q=${q}: ${response.status}`);
  }
  assert.equal(graphqlCalls().every((line) => line === "GRAPHQL: recent"), true, "text under two characters never reaches GitHub as a search");
  assert.equal((await request("/api/github/repositories?q=w")).status, 400);
  assert.equal((await request(`/api/github/repositories?q=${"x".repeat(101)}`)).status, 400);
});

test("a search of 99 or 100 characters is accepted, and 101 is refused with its own sentence before GitHub is asked", async () => {
  for (const length of [99, 100]) {
    const response = await request(`/api/github/repositories?q=${"x".repeat(length)}`);
    assert.equal(response.status, 200, `${length} characters`);
    assert.equal(((await response.json()) as GitHubRepositoriesView).mode, "search", `${length} characters`);
  }
  assert.equal(graphqlCalls().length, 2, "both accepted lengths were searched");
  noCalls();
  const refused = await request(`/api/github/repositories?q=${"x".repeat(101)}`);
  assert.equal(refused.status, 400);
  const body = (await refused.json()) as { error: string; code: string };
  assert.equal(body.code, "unparseable");
  assert.equal(body.error, "Search for at most 100 characters.");
  assert.equal(graphqlCalls().length, 0, "the refusal never reaches GitHub");
});

test("simultaneous identical searches are joined", async () => {
  process.env.FAKE_GH_GRAPHQL_DELAY = "0.3";
  await Promise.all(Array.from({ length: 5 }, () => view("/api/github/repositories?q=doc")));
  assert.equal(graphqlCalls().filter((line) => line.startsWith("GRAPHQL: search")).length, 1);
});

test("typed text can never widen the search scope", async () => {
  await view("/api/github/repositories?q=api%20org:evil%20repo:torvalds/linux%20in:readme%20user:eve");
  const [call] = graphqlCalls();
  assert.equal(call, "GRAPHQL: search q=api in:name fork:true user:ada org:acme");
  assert.ok(!/(?:^| )(?:org|repo|user):evil|repo:torvalds|user:eve/.test(call), call);
});

test("an owner typed before the slash narrows the scope to that owner, and only that owner", async () => {
  await view("/api/github/repositories?q=acme/doc");
  await view("/api/github/repositories?q=stranger/zzz");
  assert.deepEqual(graphqlCalls(), [
    "GRAPHQL: search q=doc in:name fork:true org:acme",
    "GRAPHQL: search q=zzz in:name fork:true user:ada org:acme",
  ]);
});

test("owners that do not fit one search string continue in the next, up to three, and the rest are counted", () => {
  const owners = ["ada", ...Array.from({ length: 80 }, (_, index) => `organization-number-${index}`)];
  const { strings, omitted } = githubSearchStrings("widgets", owners, "ada");
  assert.ok(strings.length <= 3 && strings.length > 1, `${strings.length} strings`);
  for (const text of strings) {
    assert.ok(text.length <= 256, `${text.length} characters`);
    assert.ok(text.startsWith("widgets in:name fork:true "));
  }
  assert.ok(strings[0]!.startsWith("widgets in:name fork:true user:ada org:organization-number-0"));
  const covered = strings.flatMap((text) => text.split(" ").filter((word) => /^(user|org):/.test(word)));
  assert.equal(new Set(covered).size, covered.length, "no owner is searched twice");
  assert.equal(covered.length + omitted, owners.length, "every owner is searched or counted");
  assert.ok(omitted > 0, "eighty organizations do not fit three strings");
  // A few owners are one string and nothing is omitted.
  assert.deepEqual(githubSearchStrings("api", ["ada", "acme"], "ada"), { strings: ["api in:name fork:true user:ada org:acme"], omitted: 0 });
});

test("an organization beyond the first search string is still searched, in the same single GitHub call", async () => {
  process.env.FAKE_GH_ORGS = Array.from({ length: 60 }, (_, index) => `o${index}`).join(" ");
  process.env.FAKE_GH_REPOS = "ada/tool o59/late-arrival o0/early";
  const answer = await view("/api/github/repositories?q=late");
  assert.deepEqual(answer.repositories.map((row) => `${row.owner}/${row.name}`), ["o59/late-arrival"]);
  assert.equal(answer.omittedOwners, 0);
  const calls = graphqlCalls();
  assert.equal(calls.length, 1, "one call covers every string");
  assert.ok(calls[0]!.includes(" || "), "and it carried more than one search string");
});

test("owners no string can hold are named in the answer, and naming one that is in the cached identity searches it alone", async () => {
  // 150 organizations exist, but the identity read is one page of 100 (the fake answers one page, like GitHub).
  process.env.FAKE_GH_ORGS = Array.from({ length: 150 }, (_, index) => `o${index}`).join(" ");
  const answer = await view("/api/github/repositories?q=tool");
  assert.ok(answer.omittedOwners > 0 && answer.omittedOwners < 100, `${answer.omittedOwners} omitted from the strings, of the 100 in the identity`);
  // o99 is the last organization of the identity page, so it is among those no search string holds; naming it searches it alone.
  process.env.FAKE_GH_REPOS = "o99/tool o149/toolkit";
  const named = await view("/api/github/repositories?q=o99/tool");
  assert.equal(named.omittedOwners, 0);
  assert.deepEqual(named.repositories.map((row) => `${row.owner}/${row.name}`), ["o99/tool"]);
  assert.ok(graphqlCalls().at(-1)!.endsWith("in:name fork:true org:o99"), "narrowed to that owner alone");
  // o149 is beyond the identity page: it is not a known owner, so the name is searched across the strings as for any text.
  await view("/api/github/repositories?q=o149/toolkit");
  assert.ok(graphqlCalls().at(-1)!.includes("toolkit in:name fork:true user:ada"), "not narrowed: the identity does not hold o149");
  assert.equal((await view("/api/github/repositories")).omittedOwners, 0, "the recent list has no scope to trim");
});

test("the identity read is one page of organizations, as GitHub answers it", async () => {
  process.env.FAKE_GH_ORGS = Array.from({ length: 150 }, (_, index) => `o${index}`).join(" ");
  const strings = githubSearchStrings("x", ["ada", ...Array.from({ length: 100 }, (_, index) => `o${index}`)], "ada");
  assert.equal(strings.strings.flatMap((text) => text.split(" ").filter((word) => word.startsWith("org:"))).length + strings.omitted, 100);
  const run = (await import("node:child_process")).spawnSync(fakeGh, ["api", "user/orgs?per_page=100", "--jq", ".[].login"], { encoding: "utf8", env: process.env });
  assert.equal(run.stdout.trim().split("\n").length, 100, "the fake no longer returns every organization for a one-page request");
});

test("a repository is on disk only when a folder named for it has its origin, and that is read per answer", async () => {
  const named = checkout(join(src, "tool"), "ada/tool");
  checkout(join(src, "widgets"), "other/widgets"); // named for acme/widgets, but another repository
  checkout(join(src, "my-api"), "acme/api"); // acme/api under a name of its own: not read, not marked
  setRepoIndexConfig({ directories: [{ path: src }] });
  invalidateReposCache();
  const first = await view("/api/github/repositories");
  const onDisk = Object.fromEntries(first.repositories.map((row) => [row.name, row.onDisk?.path ?? null]));
  assert.deepEqual(onDisk, { tool: named, widgets: null, api: null, docs: null });

  // A clone that lands later is marked by the next answer, with no new GitHub call.
  const docs = checkout(join(src, "acme-docs"), "acme/docs");
  invalidateReposCache();
  // The repository list refreshes behind its answer, so the next one may still be the old index.
  let second = await view("/api/github/repositories");
  for (const deadline = Date.now() + 10_000; !second.repositories.find((row) => row.name === "docs")?.onDisk && Date.now() < deadline;) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    second = await view("/api/github/repositories");
  }
  assert.equal(second.repositories.find((row) => row.name === "docs")?.onDisk?.path, docs);
  assert.equal(graphqlCalls().length, 1);
});

test("under 50 requests remaining the group pauses until the reset, and calls resume after it", async () => {
  // The free read says plenty is left; the call then reports that it has fallen to 30.
  process.env.FAKE_GH_PROBE_RATE = `4900 ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
  process.env.FAKE_GH_RATE = `30 ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
  const first = await view("/api/github/repositories");
  assert.equal(first.repositories.length, 4, "the answer that reported the low budget is still delivered");
  assert.equal(first.paused?.until, new Date(T0 + 10 * 60 * 1000).toISOString());

  noCalls();
  const search = await view("/api/github/repositories?q=zz");
  assert.deepEqual(search.repositories, []);
  assert.equal(search.paused?.until, first.paused?.until);
  assert.equal(graphqlCalls().length, 0, "no GitHub call while paused");
  clock = T0 + 11 * 60 * 1000;
  delete process.env.FAKE_GH_PROBE_RATE;
  process.env.FAKE_GH_RATE = "4900 2999-01-01T00:00:00Z";
  const resumed = await view("/api/github/repositories?q=zz");
  assert.equal(resumed.paused, null);
  assert.equal(graphqlCalls().length, 1);
});

test("a refusal that names a rate limit pauses the group instead of failing it", async () => {
  process.env.FAKE_GH_RATE_LIMITED = "1";
  const refused = await request("/api/github/repositories?q=widgets");
  assert.equal(refused.status, 200);
  const body = (await refused.json()) as GitHubRepositoriesView;
  assert.deepEqual(body.repositories, []);
  assert.ok(body.paused, "paused");
  const calls = graphqlCalls().length;
  await view("/api/github/repositories?q=anything");
  assert.equal(graphqlCalls().length, calls, "no further call while held back");
});

test("an organization that enforces SAML SSO is noted beside the rows that were readable", async () => {
  process.env.FAKE_GH_SSO_ORG = "acme";
  const answer = await view("/api/github/repositories");
  assert.equal(answer.repositories.length, 4);
  assert.deepEqual(answer.sso, [{ org: "acme", authorizeUrl: "https://github.com/orgs/acme/sso?authorization_request=abc123" }]);
  const searched = await view("/api/github/repositories?q=wid");
  assert.equal(searched.sso[0]?.org, "acme");
});

test("a slow GitHub answers within the deadline with a timeout, and nothing is cached from the read that ran out", async () => {
  setGitHubListTestHooks({ timeoutMs: 400 });
  process.env.FAKE_GH_GRAPHQL_DELAY = "0.8";
  const started = Date.now();
  const response = await request("/api/github/repositories");
  assert.ok(Date.now() - started < 700, "answered by the deadline");
  assert.equal(response.status, 502);
  assert.equal(((await response.json()) as { code: string }).code, "timeout");

  // The read had the same budget as the answer, so it is ended (give it a moment to be): the next
  // ask is a fresh GitHub call that succeeds, not a cached answer and not a join onto a read still running.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  setGitHubListTestHooks({ timeoutMs: null });
  delete process.env.FAKE_GH_GRAPHQL_DELAY;
  const callsBefore = graphqlCalls().length;
  const next = await view("/api/github/repositories");
  assert.equal(next.repositories.length, 4);
  assert.equal(graphqlCalls().length, callsBefore + 1, "a new call, so nothing was cached");
  await view("/api/github/repositories");
  assert.equal(graphqlCalls().length, callsBefore + 1, "and that answer is the one cached");
});

test("distinct searches typed together cannot spend the floor: calls in flight are held against the budget", async () => {
  process.env.FAKE_GH_RATE = `52 ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
  await view("/api/github/repositories"); // learns the budget: 52 remaining
  noCalls();
  process.env.FAKE_GH_GRAPHQL_DELAY = "0.5";
  const answers = await Promise.all(Array.from({ length: 7 }, (_, index) => view(`/api/github/repositories?q=distinct${index}`)));
  // 52 remaining and a floor of 50: the calls that may start are those that leave 50, which is three.
  assert.equal(graphqlCalls().length, 3, "three started, the others waited on nothing and were held");
  assert.equal(answers.filter((answer) => answer.paused !== null).length, 4, "the held ones say when search resumes");
  for (const held of answers.filter((answer) => answer.paused !== null)) {
    assert.ok(Date.parse(held.paused!.until) - T0 <= 10_000, "refused only for the calls in flight: soon, not the ten-minute window reset");
  }
  assert.ok(answers.filter((answer) => answer.paused !== null).every((answer) => answer.repositories.length === 0));
  // Once they have answered nothing is in flight, and the next search is allowed again.
  delete process.env.FAKE_GH_GRAPHQL_DELAY;
  await view("/api/github/repositories?q=after");
  assert.equal(graphqlCalls().length, 4);
});

test("reports that arrive out of order never raise the budget: the lower one stands and pauses the group", async () => {
  const reset = new Date(T0 + 10 * 60 * 1000).toISOString();
  process.env.FAKE_GH_RATE = `53 ${reset}`;
  await view("/api/github/repositories"); // 53 remaining
  noCalls();
  // Started together, answered in the opposite order: the later-answered call reports the higher budget.
  process.env.FAKE_GH_RATE_BY_NAME = "slowfirst:51:0.8 quickbelow:49:0.1";
  const [slow, quick] = await Promise.all([
    view("/api/github/repositories?q=slowfirst"),
    view("/api/github/repositories?q=quickbelow"),
  ]);
  assert.equal(graphqlCalls().length, 2, "both fit under the floor when they started");
  assert.equal(quick.paused !== null, true, "the call that reported 49 pauses the group");
  assert.equal(slow.paused !== null, true, "and the older report of 51 did not lift it");
  noCalls();
  const after = await view("/api/github/repositories?q=afterwards");
  assert.equal(after.paused !== null, true);
  assert.equal(graphqlCalls().length, 0, "no call starts once 49 has been seen, whichever report came last");
});

test("a read whose last caller left is not replaced past the floor: the replacement passes the same budget check", async () => {
  const reset = new Date(T0 + 10 * 60 * 1000).toISOString();
  process.env.FAKE_GH_RATE = `50 ${reset}`;
  await view("/api/github/repositories"); // 50 remaining: one call in flight leaves nothing for a second
  noCalls();
  process.env.FAKE_GH_GRAPHQL_DELAY = "5";
  const leaving = new AbortController();
  const first = listGitHubRepositories({ query: "samequery", signal: leaving.signal });
  await new Promise((resolve) => setTimeout(resolve, 500)); // the call has started
  assert.equal(graphqlCalls().length, 1);
  leaving.abort();
  await first;
  // Asked again before the ended read has been cleaned up: refused by the budget, not restarted.
  const again = await listGitHubRepositories({ query: "samequery" });
  assert.equal(again.ok && again.view.paused !== null, true);
  assert.equal(graphqlCalls().length, 1, "no second call");
});

test("calls cancelled or timed out after reaching GitHub are charged, so repeating them stops at the floor", async () => {
  const reset = new Date(T0 + 10 * 60 * 1000).toISOString();
  process.env.FAKE_GH_RATE = `52 ${reset}`;
  await view("/api/github/repositories"); // 52 remaining
  noCalls();
  process.env.FAKE_GH_GRAPHQL_DELAY = "5"; // never answers before it is cancelled
  // Three searches, each typed past once it has reached GitHub; each waits for its read to be cleaned up.
  for (const text of ["first", "second", "third"]) {
    const leaving = new AbortController();
    const pending = listGitHubRepositories({ query: text, signal: leaving.signal });
    for (const deadline = Date.now() + 10_000; !graphqlCalls().some((line) => line.includes(`q=${text} `)) && Date.now() < deadline;) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    leaving.abort();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 700)); // the ended read releases its reservation
  }
  assert.equal(graphqlCalls().length, 3, "52, 51 and 50 remaining each allowed a call");
  // Nothing was ever reported back, yet the three started calls were charged: 49 is under the floor.
  const next = await listGitHubRepositories({ query: "fourth" });
  assert.equal(next.ok && next.view.paused !== null, true, "the group is paused");
  assert.equal(graphqlCalls().length, 3, "and a fourth call never starts");
});

test("a three-string search is admitted only if its extra points fit above the floor: refused at 50 and 51, admitted at 52", async () => {
  process.env.FAKE_GH_ORGS = Array.from({ length: 150 }, (_, index) => `o${index}`).join(" "); // three search strings
  const reset = new Date(T0 + 10 * 60 * 1000).toISOString();
  for (const [remaining, admitted] of [[50, false], [51, false], [52, true]] as const) {
    forgetGitHubRepositories();
    forgetRepoCloneViewer();
    process.env.FAKE_GH_RATE = `${remaining} ${reset}`;
    await view("/api/github/repositories"); // learns the budget
    noCalls();
    const answer = await view(`/api/github/repositories?q=boundary${remaining}`);
    assert.equal(graphqlCalls().length, admitted ? 1 : 0, `${remaining} remaining: ${admitted ? "admitted" : "refused"}`);
    assert.equal(answer.paused !== null, !admitted, `${remaining} remaining: paused response`);
  }
});

test("a search of three strings reserves three points: concurrent ones cannot start together at 52 remaining", async () => {
  process.env.FAKE_GH_ORGS = Array.from({ length: 150 }, (_, index) => `o${index}`).join(" "); // three search strings
  process.env.FAKE_GH_RATE = `52 ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
  await view("/api/github/repositories");
  noCalls();
  process.env.FAKE_GH_GRAPHQL_DELAY = "0.5";
  const answers = await Promise.all(["alpha", "bravo", "charlie"].map((name) => view(`/api/github/repositories?q=${name}`)));
  assert.equal(graphqlCalls().length, 1, "the first reserves 3 points; 52 - 3 is under the floor for the others");
  assert.equal(answers.filter((answer) => answer.paused !== null).length, 2);
});

test("an account with few points left is held before any GraphQL call: the budget is read first, not assumed", async () => {
  process.env.FAKE_GH_RATE = `2 ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
  // A fresh daemon, several callers at once: one free read answers them all, and none spends a point.
  const answers = await Promise.all(["alpha", "bravo", "charlie", "delta"].map((name) => view(`/api/github/repositories?q=${name}`)));
  assert.equal(probeCalls(), 1, "one read of the budget, shared");
  assert.equal(graphqlCalls().length, 0, "no GraphQL call with 2 points left");
  assert.ok(answers.every((answer) => answer.paused !== null && answer.repositories.length === 0));
  // The picker's own recent list is held too.
  assert.equal((await view("/api/github/repositories")).paused !== null, true);
  assert.equal(graphqlCalls().length, 0);
});

test("a cold identity read asks for one page of organizations and never paginates through GitHub", async () => {
  process.env.FAKE_GH_ORGS = Array.from({ length: 12 }, (_, index) => `o${index}`).join(" ");
  forgetRepoCloneViewer(); // cold: the identity is read from gh, not the cache
  await view("/api/github/repositories?q=widgets");
  await view("/api/github/repositories");
  const asked = readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith("ARGV: "));
  assert.equal(asked.filter((line) => line.includes("user/orgs")).length, 1, "the organizations were read once, then cached");
  assert.ok(asked.some((line) => line.includes("api user/orgs?per_page=100 ")), "as one page of at most a hundred");
  assert.equal(asked.filter((line) => line.includes("--paginate") || line.includes("--slurp")).length, 0, "and no call walks pages");
});

test("with a plentiful budget the first call is preceded by exactly one free read, and later calls by none", async () => {
  await view("/api/github/repositories");
  await view("/api/github/repositories?q=widgets");
  await view("/api/github/repositories?q=api");
  assert.equal(probeCalls(), 1);
  assert.equal(graphqlCalls().length, 3);
});

test("a slow report arriving after several cancelled calls keeps their charges", async () => {
  // The free read says 53; the first call will report 52, but only after three others were started and cancelled.
  const reset = new Date(T0 + 10 * 60 * 1000).toISOString();
  process.env.FAKE_GH_PROBE_RATE = `53 ${reset}`;
  process.env.FAKE_GH_RATE = `53 ${reset}`;
  process.env.FAKE_GH_RATE_BY_NAME = "firstone:52:4 ycancel0:53:5 ycancel1:53:5 ycancel2:53:5";
  const first = listGitHubRepositories({ query: "firstone" });
  await callsReached(1);
  for (let index = 0; index < 3; index += 1) {
    const leaving = new AbortController();
    const pending = listGitHubRepositories({ query: `ycancel${index}`, signal: leaving.signal });
    await callsReached(2 + index);
    leaving.abort();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.equal((await first).ok, true); // the report of 52 lands now, measured before the three charges
  assert.equal(graphqlCalls().length, 4);
  const later = await listGitHubRepositories({ query: "later" });
  assert.equal(later.ok && later.view.paused !== null, true, "52 reported less 3 charged is 49");
  assert.equal(graphqlCalls().length, 4, "no further call");
});

test("a search whose first alias an SSO organization refused still returns what the other aliases found", async () => {
  process.env.FAKE_GH_ORGS = ["acme", ...Array.from({ length: 80 }, (_, index) => `o${index}`)].join(" "); // two or more search strings
  process.env.FAKE_GH_REPOS = "o50/latecomer ada/tool";
  process.env.FAKE_GH_SSO_ORG = "acme";
  process.env.FAKE_GH_SSO_NULL_FIRST = "1";
  const answer = await view("/api/github/repositories?q=late");
  assert.deepEqual(answer.repositories.map((row) => `${row.owner}/${row.name}`), ["o50/latecomer"]);
  assert.equal(answer.sso[0]?.org, "acme");
});

test("when every alias is refused for SSO the group gets the SSO refusal, not an empty list", async () => {
  process.env.FAKE_GH_SSO_ORG = "acme";
  process.env.FAKE_GH_SSO_NULL_FIRST = "1"; // one string, so the one alias is the refused one
  const response = await request("/api/github/repositories?q=widgets");
  assert.equal(response.status, 503);
  const body = (await response.json()) as { code: string; authorizeUrl?: string };
  assert.equal(body.code, "sso");
  assert.match(body.authorizeUrl ?? "", /orgs\/acme\/sso/);
});

test("a body whose errors is a bare string fails the list at once rather than leaving callers waiting", async () => {
  process.env.FAKE_GH_GRAPHQL_ERROR_STRING = "Something broke upstream";
  const started = Date.now();
  const response = await request("/api/github/repositories?q=widgets");
  assert.ok(Date.now() - started < 4000, "answered, not left until the deadline");
  assert.equal(response.status, 502);
  assert.match(((await response.json()) as { error: string }).error, /Something broke upstream/);
});

test("an answer that names an SSO organization is kept only briefly, so authorizing it shows up on the next ask", async () => {
  process.env.FAKE_GH_SSO_ORG = "acme";
  await view("/api/github/repositories?q=widgets");
  await view("/api/github/repositories?q=widgets");
  assert.equal(graphqlCalls().length, 1, "still kept for a moment");
  clock = T0 + 31 * 1000;
  delete process.env.FAKE_GH_SSO_ORG;
  const authorized = await view("/api/github/repositories?q=widgets");
  assert.equal(graphqlCalls().length, 2, "asked again after thirty seconds, well inside the usual five minutes");
  assert.deepEqual(authorized.sso, []);
});

test("a request from another origin is refused even when it carries an agent's marks", async () => {
  const response = await request("/api/github/repositories", { origin: "https://evil.example", "x-harness-token": "an-agent-holds-this" });
  assert.equal(response.status, 403);
  assert.equal(graphqlCalls().length, 0);
});

test("one checkout whose origin git is slow to read does not hold back the GitHub rows", async () => {
  const realGit = locateExecutableSync("git")?.path;
  assert.ok(realGit, "this test needs a real git");
  const slowGit = join(root, "slow-git");
  writeFileSync(slowGit, `#!/bin/sh\nsleep 6\nexec "${realGit}" "$@"\n`);
  chmodSync(slowGit, 0o755);
  checkout(join(src, "tool"), "ada/tool"); // named for ada/tool, so its origin is read
  setRepoIndexConfig({ directories: [{ path: src }] });
  invalidateReposCache();
  await view("/api/github/repositories?q=widgets"); // lets the index scan settle with the real git
  const before = process.env.MISSION_GIT_BIN;
  process.env.MISSION_GIT_BIN = slowGit;
  try {
    const started = Date.now();
    const answer = await view("/api/github/repositories");
    assert.ok(Date.now() - started < 5000, "the rows came back before the slow read finished");
    assert.deepEqual(answer.repositories.map((row) => row.name), ["tool", "widgets", "api", "docs"]);
    assert.equal(answer.repositories.find((row) => row.name === "tool")?.onDisk, null, "unknown, so not marked");
  } finally {
    if (before === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = before;
  }
});

test("a charge made while a report was on its way is not absorbed when the report arrives", async () => {
  process.env.FAKE_GH_RATE = `51 ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
  await view("/api/github/repositories"); // 51 remaining
  noCalls();
  // B runs first and reports 50, slowly. A runs after it and is cancelled before it answers: charged one point.
  process.env.FAKE_GH_RATE_BY_NAME = "slowreport:50:1.2 cancelled:51:5";
  const slow = view("/api/github/repositories?q=slowreport");
  await callsReached(1);
  const leaving = new AbortController();
  const cancelled = listGitHubRepositories({ query: "cancelled", signal: leaving.signal });
  await callsReached(2);
  leaving.abort();
  await cancelled;
  await slow; // B's report of 50 arrives after A's charge
  noCalls();
  const after = await view("/api/github/repositories?q=nextone");
  // 50 reported, one point charged for A on top: 49 is under the floor.
  assert.equal(after.paused !== null, true, "the charge was not erased by the older report");
  assert.equal(graphqlCalls().length, 0);
});

test("a call that times out after starting is charged too", async () => {
  const reset = new Date(T0 + 10 * 60 * 1000).toISOString();
  process.env.FAKE_GH_RATE = `50 ${reset}`;
  await view("/api/github/repositories");
  noCalls();
  setGitHubListTestHooks({ timeoutMs: 400 });
  process.env.FAKE_GH_GRAPHQL_DELAY = "3";
  assert.equal((await request("/api/github/repositories?q=slowone")).status, 502);
  await new Promise((resolve) => setTimeout(resolve, 800));
  assert.equal(graphqlCalls().length, 1);
  setGitHubListTestHooks({ timeoutMs: null });
  delete process.env.FAKE_GH_GRAPHQL_DELAY;
  const next = await view("/api/github/repositories?q=another");
  assert.equal(next.paused !== null, true, "49 remaining after the charge");
  assert.equal(graphqlCalls().length, 1, "no further call");
});

test("a deadline that passes while the identity is being read stops the request: no GitHub call follows", async () => {
  setGitHubListTestHooks({ timeoutMs: 400 });
  process.env.FAKE_GH_API_DELAY = "0.9"; // `gh api user`, the identity read
  const response = await request("/api/github/repositories?q=widgets");
  assert.equal(response.status, 502);
  assert.equal(((await response.json()) as { code: string }).code, "timeout");
  await new Promise((resolve) => setTimeout(resolve, 1500)); // the identity read finishes behind the answer
  assert.equal(graphqlCalls().length, 0, "the timed-out request started nothing once the identity arrived");
  // And nothing was cached from it: the next ask is one fresh call.
  setGitHubListTestHooks({ timeoutMs: null });
  delete process.env.FAKE_GH_API_DELAY;
  assert.equal((await view("/api/github/repositories?q=widgets")).repositories.length, 1);
  assert.equal(graphqlCalls().length, 1);
});

test("the pause floor is 50: 49 remaining pauses, 50 and 51 do not", async () => {
  for (const [remaining, pauses] of [[49, true], [50, false], [51, false]] as const) {
    forgetGitHubRepositories();
    forgetRepoCloneViewer();
    process.env.FAKE_GH_RATE = `${remaining} ${new Date(T0 + 10 * 60 * 1000).toISOString()}`;
    const first = await view("/api/github/repositories");
    assert.equal(first.paused !== null, pauses, `${remaining} remaining: the answer that reported it`);
    noCalls();
    const search = await view(`/api/github/repositories?q=gadgets${remaining}`);
    assert.equal(search.paused !== null, pauses, `${remaining} remaining: the next answer`);
    assert.equal(graphqlCalls().length, pauses ? 0 : 1, `${remaining} remaining: an uncached search ${pauses ? "makes no GitHub call" : "reaches GitHub"}`);
  }
});

test("a GraphQL error that is not SSO fails the list even when it arrives beside rows", async () => {
  process.env.FAKE_GH_GRAPHQL_ERROR = "Something went wrong while executing your query.";
  for (const path of ["/api/github/repositories", "/api/github/repositories?q=widgets"]) {
    const response = await request(path);
    assert.equal(response.status, 502, path);
    const body = (await response.json()) as { error: string; code: string; repositories?: unknown };
    assert.equal(body.code, "unknown", path);
    assert.match(body.error, /Something went wrong while executing your query/, path);
    assert.equal(body.repositories, undefined, "the partial rows are not offered as a list");
  }
  // Nothing was cached from the failures: once GitHub is well again the next ask succeeds.
  delete process.env.FAKE_GH_GRAPHQL_ERROR;
  const calls = graphqlCalls().length;
  assert.equal((await view("/api/github/repositories")).repositories.length, 4);
  assert.equal(graphqlCalls().length, calls + 1);
});

test("a signed-out gh is one refusal the group can offer Sign in with gh for", async () => {
  process.env.FAKE_GH_SIGNED_OUT = "1";
  const response = await request("/api/github/repositories");
  assert.equal(response.status, 503);
  assert.equal(((await response.json()) as { code: string }).code, "gh-auth");
  assert.equal(graphqlCalls().length, 0);
});

test("a caller that goes away stops the read, and the next caller starts its own", async () => {
  process.env.FAKE_GH_GRAPHQL_DELAY = "5";
  const controller = new AbortController();
  const pending = listGitHubRepositories({ query: "widgets", signal: controller.signal });
  await callsReached(1);
  controller.abort();
  const cancelled = await pending;
  assert.equal(cancelled.ok, false);
  delete process.env.FAKE_GH_GRAPHQL_DELAY;
  const next = await listGitHubRepositories({ query: "widgets" });
  assert.equal(next.ok, true);
  assert.equal(graphqlCalls().length, 2);
});

test("one caller leaving does not end a read another is waiting on", async () => {
  process.env.FAKE_GH_GRAPHQL_DELAY = "0.6";
  const leaving = new AbortController();
  const staying = listGitHubRepositories({ query: "widgets" });
  const goes = listGitHubRepositories({ query: "widgets", signal: leaving.signal });
  await callsReached(1);
  leaving.abort();
  assert.equal((await goes).ok, false);
  const kept = await staying;
  assert.equal(kept.ok, true);
  assert.equal(graphqlCalls().length, 1);
});
