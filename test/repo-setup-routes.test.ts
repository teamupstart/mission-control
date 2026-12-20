import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { initRepoNeedingSetup } from "./helpers/fixture-git-env.ts";
import { mkTask } from "./helpers/session-fixture.ts";

// The repository setup routes (docs/repo-setup.md): `GET`/`POST /api/repos/setup`,
// `GET /api/repos/setup/never` and `POST /dispatch/repo-setup`, each behind `repo-setup`.

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-repo-setup-routes-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb, upsertTask } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const contract = await import("../src/shared/repo-setup.ts");
const { repoSetupKey } = await import("../src/server/repo-setup/state.ts");
const { clearRepositorySetupCache } = await import("../src/server/shaping/builtin/repository-files.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry),
});
const loopback = { host: "127.0.0.1:7317", "content-type": "application/json" };
const harness = { ...loopback, "x-harness-token": ensureToken() };

const events: string[] = [];
registry.subscribe((event) => { if (event.type === "repo_setup_changed") events.push(event.repoRoot); });

function setFlag(id: string, enabled: boolean) {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
}
beforeEach(() => {
  setFlag("repo-setup", true);
  setFlag("headless-mode", true);
  openDb().exec("DELETE FROM repo_setup_prompts; DELETE FROM home_dispatch_sessions;");
  clearRepositorySetupCache();
  events.length = 0;
});

let counter = 0;
function needsSetup(): string {
  const dir = join(home, `repo-${++counter}`);
  mkdirSync(dir);
  return initRepoNeedingSetup(dir);
}

const view = (repo: string) => app.request(`/api/repos/setup?repo=${encodeURIComponent(repo)}`, { headers: loopback });
const choose = (body: unknown) => app.request("/api/repos/setup", { method: "POST", headers: loopback, body: JSON.stringify(body) });

async function answer(res: Response) {
  assert.equal(res.status, 200);
  return contract.RepoSetupChoiceAnswerSchema.parse(await res.json());
}

test("GET /api/repos/setup answers the view, parsed by the shared schema", async () => {
  const repo = needsSetup();
  const res = await view(repo);
  assert.equal(res.status, 200);
  const parsed = contract.RepoSetupViewSchema.parse(await res.json());
  assert.equal(parsed.repoRoot, repoSetupKey(repo));
  assert.equal(parsed.check.state, "needed");
  assert.equal(parsed.prompt.show, true);
});

test("a missing or relative repo is a 400", async () => {
  assert.equal((await app.request("/api/repos/setup", { headers: loopback })).status, 400);
  assert.equal((await view("relative/path")).status, 400);
});

test("later, never and reset are recorded with their own receipts and announced", async () => {
  const repo = needsSetup();
  const name = repo.split("/").at(-1)!;
  const later = await answer(await choose({ repoRoot: repo, choice: "later" }));
  assert.equal(later.outcome, "recorded");
  assert.equal(later.receipt, contract.repoSetupReceipt({ kind: "later", repoName: name }));
  assert.equal(later.view.prompt.hiddenBecause, "quiet");

  const never = await answer(await choose({ repoRoot: repo, choice: "never" }));
  assert.equal(never.receipt, contract.repoSetupReceipt({ kind: "never", repoName: name }));

  const reset = await answer(await choose({ repoRoot: repo, choice: "reset" }));
  assert.equal(reset.receipt, `Not now and Never are cleared for ${name}.`);
  assert.equal(reset.view.prompt.show, true);
  assert.deepEqual(events, [repoSetupKey(repo), repoSetupKey(repo), repoSetupKey(repo)]);
});

test("a later after never keeps never, and the never list names the repository", async () => {
  const repo = needsSetup();
  await answer(await choose({ repoRoot: repo, choice: "never" }));
  const later = await answer(await choose({ repoRoot: repo, choice: "later" }));
  assert.equal(later.view.prompt.show, false);
  const list = contract.RepoSetupNeverListSchema.parse(await (await app.request("/api/repos/setup/never", { headers: loopback })).json());
  assert.deepEqual(list.repos.map((r) => r.repoRoot), [repoSetupKey(repo)]);
  // Past the quiet period Never still holds.
  const { repoSetupView } = await import("../src/server/repo-setup/state.ts");
  assert.equal((await repoSetupView(repo, { now: Date.now() + contract.REPO_SETUP_QUIET_MS + 1 })).prompt.hiddenBecause, "never");
});

test("a reset while a setup task is open answers the cleared-choices receipt with show false", async () => {
  const repo = needsSetup();
  openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run("setup-open", repoSetupKey(repo), 1);
  upsertTask(mkTask({ id: "setup-open", title: "Set up agent context", status: "running", repoRoot: repo }));
  await answer(await choose({ repoRoot: repo, choice: "never" }));
  const reset = await answer(await choose({ repoRoot: repo, choice: "reset" }));
  assert.match(reset.receipt, /^Not now and Never are cleared for /);
  assert.equal(reset.view.prompt.show, false);
  assert.equal(reset.view.prompt.hiddenBecause, "task-open");
});

test("start without a GitHub origin answers 503 unavailable in the refusal shape and files nothing", async () => {
  const repo = needsSetup();
  const res = await choose({ repoRoot: repo, choice: "start" });
  assert.equal(res.status, 503);
  const refusal = contract.RepoSetupRefusalSchema.parse(await res.json());
  assert.equal(refusal.kind, "unavailable");
  assert.equal(refusal.error, contract.REPO_SETUP_GITHUB_ORIGIN_REASON);
  assert.equal(refusal.receipt, contract.repoSetupReceipt({ kind: "unavailable", repoName: repo.split("/").at(-1)!, reason: contract.REPO_SETUP_GITHUB_ORIGIN_REASON }));
  assert.deepEqual(events, [], "nothing was recorded");
});

test("start on a directory that stopped being a git checkout answers 409 not-applicable with its receipt", async () => {
  const dir = join(home, `gone-${++counter}`);
  mkdirSync(dir);
  const res = await choose({ repoRoot: dir, choice: "start" });
  assert.equal(res.status, 409);
  const refusal = contract.RepoSetupRefusalSchema.parse(await res.json());
  assert.equal(refusal.kind, "not-applicable");
  assert.equal(refusal.receipt, contract.repoSetupReceipt({ kind: "not-applicable", repoName: dir.split("/").at(-1)! }));
});

test("a cross-site write is refused before anything is recorded", async () => {
  const repo = needsSetup();
  const body = JSON.stringify({ repoRoot: repo, choice: "never" });
  // A simple cross-site form post: text/plain, which a page on another origin may send without a preflight.
  const plain = await app.request("/api/repos/setup", { method: "POST", headers: { host: "127.0.0.1:7317", "content-type": "text/plain" }, body });
  assert.equal(plain.status, 403);
  const foreign = await app.request("/api/repos/setup", {
    method: "POST", headers: { ...loopback, origin: "https://evil.example" }, body,
  });
  assert.equal(foreign.status, 403);
  assert.deepEqual(events, [], "nothing was recorded or announced");
  const list = contract.RepoSetupNeverListSchema.parse(await (await app.request("/api/repos/setup/never", { headers: loopback })).json());
  assert.deepEqual(list.repos, []);
});

test("invalid bodies are 400", async () => {
  for (const body of [{}, { repoRoot: "relative", choice: "later" }, { repoRoot: "/x", choice: "maybe" }]) {
    assert.equal((await choose(body)).status, 400, JSON.stringify(body));
  }
});

test("flag off: every route answers 404 with feature repo-setup", async () => {
  setFlag("repo-setup", false);
  const repo = needsSetup();
  for (const res of [
    await view(repo),
    await choose({ repoRoot: repo, choice: "later" }),
    await app.request("/api/repos/setup/never", { headers: loopback }),
    await app.request("/dispatch/repo-setup", { method: "POST", headers: harness, body: JSON.stringify({ sessionId: "s", choice: "later" }) }),
  ]) {
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { error: "This feature is disabled.", feature: "repo-setup" });
  }
});

/* --------------------------------------------------------------- POST /dispatch/repo-setup */

async function homeSession(cwd: string, sessionId: string): Promise<void> {
  const res = await app.request("/dispatch/sessions", {
    method: "POST",
    headers: harness,
    body: JSON.stringify({
      sessionId, harness: "claude", cwd, clientVersion: "1.0.0", source: "resume", entrypoint: "cli",
      interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
    }),
  });
  assert.equal(res.status, 200);
}

const press = (body: unknown) =>
  app.request("/dispatch/repo-setup", { method: "POST", headers: harness, body: JSON.stringify(body) });

test("later and never from a home session record for the session's repository, never the body's", async () => {
  const repo = needsSetup();
  const other = needsSetup();
  await homeSession(repo, "home-1");
  const res = await press({ sessionId: "home-1", choice: "later", repoRoot: other });
  assert.equal(res.status, 200);
  const later = contract.HomeRepoSetupAnswerSchema.parse(await res.json());
  assert.deepEqual(later, {
    choice: "later", outcome: "recorded",
    receipt: contract.repoSetupReceipt({ kind: "later", repoName: repo.split("/").at(-1)! }),
  });
  assert.deepEqual(events, [repoSetupKey(repo)]);
  assert.equal((contract.RepoSetupViewSchema.parse(await (await view(other)).json())).prompt.show, true, "the body's path is ignored");

  const never = contract.HomeRepoSetupAnswerSchema.parse(await (await press({ sessionId: "home-1", choice: "never" })).json());
  assert.equal(never.outcome, "recorded");
  const list = contract.RepoSetupNeverListSchema.parse(await (await app.request("/api/repos/setup/never", { headers: loopback })).json());
  assert.deepEqual(list.repos.map((r) => r.repoRoot), [repoSetupKey(repo)]);
});

test("start from a home session without a GitHub origin answers 503; reset and an unregistered session are refused", async () => {
  const repo = needsSetup();
  await homeSession(repo, "home-2");
  const start = await press({ sessionId: "home-2", choice: "start" });
  assert.equal(start.status, 503);
  assert.equal(contract.RepoSetupRefusalSchema.parse(await start.json()).kind, "unavailable");
  assert.equal((await press({ sessionId: "home-2", choice: "reset" })).status, 400, "Ask again is the dashboard's alone");
  assert.equal((await press({ sessionId: "nobody", choice: "later" })).status, 403);
});

test("a home session outside a repository is refused as not applicable", async () => {
  const plain = join(home, "plain");
  mkdirSync(plain, { recursive: true });
  await homeSession(plain, "home-plain");
  const res = await press({ sessionId: "home-plain", choice: "never" });
  assert.equal(res.status, 409);
  assert.equal(contract.RepoSetupRefusalSchema.parse(await res.json()).kind, "not-applicable");
});
