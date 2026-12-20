// The clone routes (`/api/repos/clone*`, `/api/repos/clones*`): the preview flag, the caller rule
// (an agent or CLI request may clone without trust only), validation sentences, the first
// confirmation that saves the clone folder, and the event. In process through `buildApp`, against a
// private HOME and state, with the fake `gh` of `repo-clone-service.test.ts`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const root = realpathSync(tempDir("mission-repo-clone-routes-"));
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
const { savedCloneDirectory, saveCloneDirectory } = await import("../src/server/repo-clone/config.ts");
const { recordHiddenClone } = await import("../src/server/repo-clone/journal.ts");
const { forgetRepoCloneViewer } = await import("../src/server/repo-clone/viewer.ts");
const { getRepoIndexConfig } = await import("../src/server/repo-index-config.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { setForemanConfig } = await import("../src/server/foreman/config.ts");
const { setInspectorConfig } = await import("../src/server/inspector/config.ts");
type ServerEvent = import("../src/shared/types.ts").ServerEvent;
type RepoCloneJob = import("../src/shared/repo-clone.ts").RepoCloneJob;

openDb();
after(() => closeDb());

const git = (...args: string[]) => execFileSync("git", args, { stdio: "ignore" });
const work = join(root, "fixture-work");
const bare = join(root, "fixture.git");
mkdirSync(work, { recursive: true });
git("init", "-q", "-b", "main", work);
writeFileSync(join(work, "README.md"), "hello\n");
git("-C", work, "add", "-A");
git("-c", "user.name=Ada", "-c", "user.email=ada@example.com", "-C", work, "commit", "-q", "-m", "fixture");
git("clone", "-q", "--bare", work, bare);
const fakeGh = join(root, "gh");
copyFileSync(new URL("./fixtures/fake-gh-clone.sh", import.meta.url), fakeGh);
chmodSync(fakeGh, 0o755);
Object.assign(process.env, {
  MISSION_GH_BIN: fakeGh,
  FAKE_GH_BARE: bare,
  FAKE_GH_KNOWN: "ada/tool ada/other",
  FAKE_GH_ORGS: "acme",
});

// Cloning is on by default, so an app built while the flag is untouched would look the suggestion up
// and sweep it at some later tick, racing the sweep test below. Build this one with the flag off, as
// it was built before the stage change; `beforeEach` switches it on for every test.
applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: false });
const registry = new Registry();
const events: ServerEvent[] = [];
registry.subscribe((event) => events.push(event));
const app = buildApp({ registry, reviews: {} as never, tasks: {} as never, queues: {} as never });

const OPERATOR = {};
const AGENT = { "x-harness-token": "an-agent-holds-this" };
const src = join(home, "src");
const request = (path: string, method: string, body?: unknown, headers: Record<string, string> = OPERATOR) => app.request(path, {
  method,
  headers: { host: "127.0.0.1:7317", "content-type": "application/json", ...headers },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const json = async (response: Response) => (await response.json()) as Record<string, unknown>;

async function jobDone(id: string): Promise<RepoCloneJob> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const listed = (await json(await request("/api/repos/clones", "GET"))).jobs as RepoCloneJob[];
    const job = listed.find((candidate) => candidate.id === id);
    if (job && ["done", "failed", "cancelled"].includes(job.state)) return job;
    assert.ok(Date.now() < deadline, `job ${id} did not finish`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

beforeEach(() => {
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: true });
  execFileSync("rm", ["-rf", src, join(state, "repo-clone-journal.json")]);
  saveCloneDirectory("");
  setRepoIndexConfig({ directories: [] });
  setForemanConfig({ repoAllowlist: [] });
  patchWorkflowPolicy({ repoAllowlist: [] });
  setInspectorConfig({ repoAllowlist: [] });
  forgetRepoCloneViewer();
  events.length = 0;
});

test("daemon start sweeps the saved folder and every journaled folder, and the suggestion only while the preview is on", async () => {
  const stale = (folder: string, id: string) => join(folder, `.tool.mission-clone-9f8e7d6c-0000-4000-8000-0000000000${id}`);
  const saved = join(home, "saved-clones");
  const journaled = join(home, "journaled-clones");
  const suggestion = join(home, "code"); // nothing indexed and no default folder exists: the fallback
  const made = [[saved, "01"], [journaled, "02"], [suggestion, "03"]] as const;
  const waitGone = async (path: string) => {
    for (const deadline = Date.now() + 10_000; existsSync(path) && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 25));
    return !existsSync(path);
  };
  const stage = () => {
    for (const [folder, id] of made) mkdirSync(join(stale(folder, id), "objects"), { recursive: true });
    saveCloneDirectory(saved);
    recordHiddenClone(stale(journaled, "02"));
  };
  const freshApp = () => buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });

  // Preview off: the saved folder and the journal are still swept, the suggestion is not looked at.
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: false });
  stage();
  freshApp();
  assert.ok(await waitGone(stale(saved, "01")), "the saved folder is swept with the preview off");
  assert.ok(await waitGone(stale(journaled, "02")), "so is a folder only the journal names");
  assert.equal(existsSync(stale(suggestion, "03")), true, "the suggestion is not swept with the preview off");

  // Preview on: the suggestion is swept too.
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: true });
  stage();
  freshApp();
  assert.ok(await waitGone(stale(suggestion, "03")), "the suggestion is swept with the preview on");
  assert.ok(await waitGone(stale(saved, "01")));
  assert.ok(await waitGone(stale(journaled, "02")));
  execFileSync("rm", ["-rf", saved, journaled, suggestion]);
});

test("with the flag off every route answers 404 and names the feature", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: false });
  for (const [method, path, body] of [
    ["GET", "/api/repos/clone/config", undefined],
    ["PUT", "/api/repos/clone/config", { directory: src }],
    ["POST", "/api/repos/clone/resolve", { repository: "ada/tool" }],
    ["POST", "/api/repos/clone", { repository: "ada/tool" }],
    ["GET", "/api/repos/clones", undefined],
    ["POST", "/api/repos/clones/abc/cancel", undefined],
  ] as const) {
    const response = await request(path, method, body);
    assert.equal(response.status, 404, `${method} ${path}`);
    assert.deepEqual(await json(response), { error: "This feature is disabled.", feature: REPOSITORY_CLONE_FLAG_ID });
  }
  assert.equal(existsSync(src), false);
});

test("the config route suggests until the operator saves, and an agent cannot save", async () => {
  const before = await json(await request("/api/repos/clone/config", "GET"));
  assert.equal(before.source, "suggested");
  assert.equal(before.indexManagedBy, null);

  const refused = await request("/api/repos/clone/config", "PUT", { directory: src }, AGENT);
  assert.equal(refused.status, 403);
  assert.deepEqual(await json(refused), { error: "Only the operator can change the clone folder." });
  assert.equal(savedCloneDirectory(), null);

  const saved = await request("/api/repos/clone/config", "PUT", { directory: "~/src" });
  assert.equal(saved.status, 200);
  assert.deepEqual({ directory: (await json(saved)).directory, source: (await json(await request("/api/repos/clone/config", "GET"))).source }, { directory: src, source: "saved" });

  const bad = await request("/api/repos/clone/config", "PUT", { directory: home });
  assert.equal(bad.status, 400);
  assert.match(String((await json(bad)).error), /at or above your home directory/);
  assert.equal((await json(await request("/api/repos/clone/config", "PUT", { directory: "nope" }))).code, "directory");
  assert.equal((await request("/api/repos/clone/config", "PUT", { directory: "" })).status, 400);
  assert.equal((await request("/api/repos/clone/config", "PUT", { directory: src, extra: 1 })).status, 400);
});

test("a request that is not JSON, or comes from another origin, is refused before anything is read", async () => {
  const plain = await app.request("/api/repos/clone", {
    method: "POST",
    headers: { host: "127.0.0.1:7317", "content-type": "text/plain" },
    body: JSON.stringify({ repository: "ada/tool" }),
  });
  assert.equal(plain.status, 403);
  const foreign = await request("/api/repos/clone", "POST", { repository: "ada/tool" }, { origin: "https://evil.example" });
  assert.equal(foreign.status, 403);
  const foreignCancel = await request("/api/repos/clones/x/cancel", "POST", undefined, { origin: "https://evil.example" });
  assert.equal(foreignCancel.status, 403);
  assert.equal(existsSync(src), false);
});

test("validation answers with a sentence and a stable code", async () => {
  const unparseable = await request("/api/repos/clone", "POST", { repository: "https://gitlab.com/a/b" });
  assert.equal(unparseable.status, 400);
  assert.equal((await json(unparseable)).code, "unparseable");

  const resolveRefused = await request("/api/repos/clone/resolve", "POST", { repository: "git@evil.example:a/b.git" });
  assert.equal(resolveRefused.status, 400);

  const missing = await request("/api/repos/clone/resolve", "POST", { repository: "ada/missing" });
  assert.equal(missing.status, 404);
  assert.match(String((await json(missing)).error), /not found, or ada cannot read it/);

  const trust = await request("/api/repos/clone", "POST", { repository: "ada/tool", trust: "everything" });
  assert.equal(trust.status, 400);
  assert.equal((await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: home })).status, 400);
  assert.equal((await request("/api/repos/clones/nope/cancel", "POST")).status, 404);
});

test("resolve answers what gh proved and where the clone would land", async () => {
  const resolved = await request("/api/repos/clone/resolve", "POST", { repository: "ada/tool", directory: src });
  assert.equal(resolved.status, 200);
  const body = await json(resolved);
  assert.equal(body.owner, "ada");
  assert.equal(body.ownedByViewer, true);
  assert.deepEqual(body.destination, { directory: src, path: join(src, "tool"), collision: null, alternative: null });
});

test("the operator's first confirmation of the suggestion saves the folder; naming another does not", async () => {
  const view = await json(await request("/api/repos/clone/config", "GET"));
  const suggested = (view.suggested as { path: string }).path;

  // A folder that is not the suggestion is used for this clone and never saved: only confirming the suggestion saves it.
  const implicit = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src });
  assert.equal(implicit.status, 202);
  await jobDone(((await json(implicit)).job as RepoCloneJob).id);
  assert.equal(savedCloneDirectory(), null, "a folder that is not the suggestion is not saved");

  execFileSync("rm", ["-rf", join(src, "tool")]);
  const confirmed = await request("/api/repos/clone", "POST", { repository: "ada/other", directory: suggested });
  assert.equal(confirmed.status, 202, JSON.stringify(await confirmed.clone().json()));
  await jobDone(((await json(confirmed)).job as RepoCloneJob).id);
  assert.equal(savedCloneDirectory(), suggested);
  execFileSync("rm", ["-rf", suggested]);
});

test("a start that leaves the folder out uses the suggestion and saves nothing", async () => {
  const suggested = ((await json(await request("/api/repos/clone/config", "GET"))).suggested as { path: string }).path;
  const started = await request("/api/repos/clone", "POST", { repository: "ada/tool" });
  assert.equal(started.status, 202, JSON.stringify(await started.clone().json()));
  const done = await jobDone(((await json(started)) as { job: RepoCloneJob }).job.id);
  assert.equal(done.state, "done", JSON.stringify(done.error));
  assert.equal(done.directory, suggested);
  assert.equal(savedCloneDirectory(), null, "only naming the suggestion confirms it");
  execFileSync("rm", ["-rf", suggested]);
});

test("an operator clone lands, announces itself and grants only what was asked", async () => {
  const started = await request("/api/repos/clone", "POST", { repository: "https://github.com/ada/tool", directory: src, trust: "repository" });
  assert.equal(started.status, 202);
  const { job, joined } = (await json(started)) as { job: RepoCloneJob; joined: boolean };
  assert.equal(joined, false);
  const done = await jobDone(job.id);
  assert.equal(done.state, "done", JSON.stringify(done.error));
  assert.equal(done.trusted, true);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [realpathSync(join(src, "tool"))]);
  assert.ok(existsSync(join(src, "tool", ".git")));
  assert.ok(getRepoIndexConfig().directories.some((entry) => entry.path === src));

  const cloneEvents = events.filter((event) => event.type === "repo_clone_changed");
  assert.ok(cloneEvents.length >= 2, "queued and ended at least");
  assert.ok(cloneEvents.every((event) => event.type === "repo_clone_changed" && Object.keys(event).sort().join() === "id,type"), "content-free");
  assert.ok(events.some((event) => event.type === "repo_index_changed"), "windows learn the index moved");
});

test("an agent or CLI caller may clone without trust and no other way", async () => {
  for (const trust of ["repository", "folder"] as const) {
    const refused = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, trust }, AGENT);
    assert.equal(refused.status, 403, trust);
    assert.deepEqual(await json(refused), { error: "Only the operator can grant trust while cloning." });
  }
  assert.equal(existsSync(src), false, "a refused request starts nothing");

  // The scout credential and the agent actor header are the same rule.
  for (const headers of [{ "x-mission-operation-actor": "agent" }]) {
    const refused = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, trust: "repository" }, headers);
    assert.equal(refused.status, 403);
  }

  for (const body of [{ repository: "ada/tool", directory: src }, { repository: "ada/other", directory: src, trust: "none" }]) {
    const started = await request("/api/repos/clone", "POST", body, AGENT);
    assert.equal(started.status, 202);
    const done = await jobDone(((await json(started)).job as RepoCloneJob).id);
    assert.equal(done.state, "done", JSON.stringify(done.error));
    assert.equal(done.trusted, false);
  }
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
  assert.equal(savedCloneDirectory(), null, "a CLI clone leaves the setting unsaved");

  // It can resolve and list, too.
  assert.equal((await request("/api/repos/clone/resolve", "POST", { repository: "ada/tool", directory: src }, AGENT)).status, 200);
  assert.equal((await request("/api/repos/clones", "GET", undefined, AGENT)).status, 200);
});

test("cancel over HTTP stops the job and answers what became of it", async () => {
  process.env.FAKE_GH_CLONE = "tarpit";
  try {
    const started = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src });
    const { job } = (await json(started)) as { job: RepoCloneJob };
    const deadline = Date.now() + 10_000;
    for (;;) {
      const hidden = existsSync(src) ? readdirSync(src).filter((entry) => entry.includes(".mission-clone-")) : [];
      if (hidden.length > 0) break;
      assert.ok(Date.now() < deadline, "the clone never started");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const cancelled = await request(`/api/repos/clones/${job.id}/cancel`, "POST");
    assert.equal(cancelled.status, 200);
    const body = (await json(cancelled)) as { job: RepoCloneJob; cancelled: boolean };
    assert.equal(body.cancelled, true);
    assert.equal(body.job.state, "cancelled");
    assert.equal(existsSync(src), false, "nothing is left behind");
    // Cancelling again is not an error and changes nothing.
    const again = await request(`/api/repos/clones/${job.id}/cancel`, "POST");
    assert.equal(again.status, 200);
    assert.equal(((await json(again)) as { cancelled: boolean }).cancelled, false);
  } finally {
    delete process.env.FAKE_GH_CLONE;
  }
});

test("a start carries an optional request id: the job lists it, a repeat answers the same job, and a bad id is refused", async () => {
  const id = "req-routes-0001";
  const started = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: id });
  assert.equal(started.status, 202);
  const first = (await json(started)) as { job: RepoCloneJob; joined: boolean };
  assert.deepEqual(first.job.requestIds, [id]);
  assert.equal(first.joined, false);

  // The same request sent again (a client that never saw the answer) is answered with the job it made, not a second clone.
  const again = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: id });
  assert.equal(again.status, 200);
  const repeated = (await json(again)) as { job: RepoCloneJob; joined: boolean };
  assert.equal(repeated.job.id, first.job.id);
  assert.equal(repeated.joined, true);

  // Another request for the same repository joins the running job and is listed on it too.
  const other = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: "req-routes-0002" });
  const joined = (await json(other)) as { job: RepoCloneJob; joined: boolean };
  assert.equal(joined.job.id, first.job.id);
  assert.deepEqual(joined.job.requestIds, [id, "req-routes-0002"]);
  assert.equal((await jobDone(first.job.id)).state, "done");

  // Once the job has finished, the same request sent again still answers that job. It does not begin a new clone of a
  // repository that is already on disk, which is what a retry after a lost answer must never do.
  const afterwards = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: id });
  assert.equal(afterwards.status, 200);
  const settled = (await json(afterwards)) as { job: RepoCloneJob; joined: boolean };
  assert.equal(settled.job.id, first.job.id);
  assert.equal(settled.job.state, "done");
  assert.equal(settled.joined, true);

  // The list says which requests made each job.
  const listed = ((await json(await request("/api/repos/clones", "GET"))).jobs as RepoCloneJob[]).find((job) => job.id === first.job.id)!;
  assert.deepEqual(listed.requestIds, [id, "req-routes-0002"]);

  // A retry is answered with the job the daemon still holds, even if the folder it named no longer passes the rules
  // (here the retry names the home directory, which a new request never could): the retry asks for nothing new.
  const retry = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: home, requestId: id });
  assert.equal(retry.status, 200);
  const retried = (await json(retry)) as { job: RepoCloneJob; joined: boolean };
  assert.equal(retried.job.id, first.job.id);
  assert.equal(retried.joined, true);
  // A new request id with that folder is still judged, and refused.
  assert.equal((await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: home, requestId: "req-routes-fresh1" })).status, 400);

  for (const bad of ["short", "has spaces in it", "x".repeat(101), 12345678]) {
    assert.equal((await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: bad })).status, 400, String(bad));
  }
});

test("cancelling by request id stops the job that request made, and an agent or CLI caller may do it", async () => {
  process.env.FAKE_GH_CLONE = "tarpit";
  try {
    const id = "req-routes-0003";
    const { job } = (await json(await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: id }, AGENT))) as { job: RepoCloneJob };
    for (const deadline = Date.now() + 10_000; !(existsSync(src) && readdirSync(src).some((entry) => entry.includes(".mission-clone-")));) {
      assert.ok(Date.now() < deadline, "the clone never started");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const cancelled = await request("/api/repos/clone/requests/" + id + "/cancel", "POST", undefined, AGENT);
    assert.equal(cancelled.status, 200);
    const body = (await json(cancelled)) as { job: RepoCloneJob | null; cancelled: boolean; marked: boolean };
    assert.equal(body.cancelled, true);
    assert.equal(body.marked, false);
    assert.equal(body.job?.id, job.id);
    assert.equal(body.job?.state, "cancelled");
    assert.equal(existsSync(src), false, "nothing is left behind");

    // Asking again changes nothing, and still names the job.
    const again = (await json(await request("/api/repos/clone/requests/" + id + "/cancel", "POST"))) as { job: RepoCloneJob | null; cancelled: boolean; marked: boolean };
    assert.equal(again.cancelled, false);
    assert.equal(again.job?.id, job.id);
  } finally {
    delete process.env.FAKE_GH_CLONE;
  }
});

test("cancelling a request id no job has yet is remembered, and the start that arrives with it is refused", async () => {
  const id = "req-routes-0004";
  const cancelled = await request("/api/repos/clone/requests/" + id + "/cancel", "POST", undefined, AGENT);
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await json(cancelled), { job: null, cancelled: false, marked: true });

  const late = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: id });
  assert.equal(late.status, 409);
  assert.deepEqual(await json(late), { error: "This clone request was cancelled before it started, so nothing was cloned.", code: "cancelled" });
  assert.equal(existsSync(src), false, "no clone was begun behind the cancel");
  assert.deepEqual(((await json(await request("/api/repos/clones", "GET"))).jobs as RepoCloneJob[]).filter((job) => job.requestIds.includes(id)), []);

  // The note is forgotten after ten minutes, and nothing else was affected.
  const real = Date.now;
  try {
    Date.now = () => real() + 11 * 60_000;
    const afterwards = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: id });
    assert.equal(afterwards.status, 202);
    assert.equal(((await json(afterwards)) as { job: RepoCloneJob }).job.requestIds[0], id);
  } finally {
    Date.now = real;
  }
  await jobDone(((await json(await request("/api/repos/clones", "GET"))).jobs as RepoCloneJob[]).find((job) => job.requestIds.includes(id))!.id);
});

test("cancel by request id is refused for a bad id or another origin, and answers 404 with the flag off", async () => {
  assert.equal((await request("/api/repos/clone/requests/short/cancel", "POST")).status, 400);
  assert.equal((await request("/api/repos/clone/requests/req-routes-0005/cancel", "POST", undefined, { origin: "https://evil.example" })).status, 403);
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: false });
  const off = await request("/api/repos/clone/requests/req-routes-0005/cancel", "POST");
  assert.equal(off.status, 404);
  assert.equal(((await json(off)) as { feature?: string }).feature, "repository-clone");
});

test("a join whose request id the job cannot list is refused, never accepted without it", async () => {
  const { REQUEST_IDS_PER_JOB } = await import("../src/server/repo-clone/jobs.ts");
  process.env.FAKE_GH_CLONE = "tarpit";
  try {
    const ids = Array.from({ length: REQUEST_IDS_PER_JOB }, (_, index) => "req-limit-" + String(index).padStart(4, "0"));
    const first = (await json(await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: ids[0] }))) as { job: RepoCloneJob };
    for (const id of ids.slice(1)) {
      const joined = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: id });
      assert.equal(joined.status, 200, id);
      assert.equal(((await json(joined)) as { job: RepoCloneJob }).job.id, first.job.id);
    }

    // The job lists as many requests as it can, so the next one is refused with the reason, and is not attached.
    const over = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: "req-limit-over" });
    assert.equal(over.status, 409);
    const refusal = (await json(over)) as { code?: string; error?: string };
    assert.equal(refusal.code, "collision");
    assert.match(String(refusal.error), /as many requests as one clone lists/);

    // A request already on the job is still answered at the limit, and the job lists exactly the ids that were accepted.
    const repeat = await request("/api/repos/clone", "POST", { repository: "ada/tool", directory: src, requestId: ids[5] });
    assert.equal(repeat.status, 200);
    const listed = ((await json(await request("/api/repos/clones", "GET"))).jobs as RepoCloneJob[]).find((job) => job.id === first.job.id)!;
    assert.deepEqual(listed.requestIds, ids);

    // Every id the daemon accepted can cancel the shared clone by its id; a refused one never could, and was told so.
    const cancelled = (await json(await request("/api/repos/clone/requests/" + ids[REQUEST_IDS_PER_JOB - 1] + "/cancel", "POST"))) as { job: RepoCloneJob | null; cancelled: boolean; marked: boolean };
    assert.equal(cancelled.marked, false);
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.job?.id, first.job.id);
  } finally {
    delete process.env.FAKE_GH_CLONE;
  }
});
