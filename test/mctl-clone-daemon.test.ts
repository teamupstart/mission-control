// `mctl clone` against the real clone routes: the CLI's own client code, the daemon's `buildApp`
// (reached through an in-memory fetch that carries the headers `mctl` sends), the fake `gh` of
// the clone service tests and a real `git clone`. It proves what the unit test's fake daemon
// cannot: that the CLI and the routes agree on the caller rule (DP1), that nothing but the
// operator's confirmation saves the clone folder, and that Ctrl-C leaves nothing on disk.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const root = realpathSync(tempDir("mission-mctl-clone-daemon-"));
const home = join(root, "home");
const state = join(root, "state");
mkdirSync(home, { recursive: true });
process.env.HOME = home;
process.env.MISSION_HOME = state;
for (const name of ["MISSION_WORKSPACE_DIRS", "MISSION_WORKSPACE_DIR", "FLEET_WORKSPACE_DIRS", "FLEET_WORKSPACE_DIR", "HARNESS_WORKSPACE_DIRS", "HARNESS_WORKSPACE_DIR"]) {
  delete process.env[name];
}

const { closeDb, openDb, setAppConfig } = await import("../src/server/db.ts");
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { applyFeatureFlagIntent, reloadFeatureFlags } = await import("../src/server/feature-flags/index.ts");
const { REPOSITORY_CLONE_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { savedCloneDirectory, saveCloneDirectory } = await import("../src/server/repo-clone/config.ts");
const { setRepoIndexConfig } = await import("../src/server/repo-index.ts");
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { setForemanConfig, getForemanConfig } = await import("../src/server/foreman/config.ts");
const { setInspectorConfig, getInspectorConfig } = await import("../src/server/inspector/config.ts");
const { runCli } = await import("../src/cli/index.ts");
const { ensureToken } = await import("../src/server/auth.ts");
type CliIo = import("../src/cli/commands/index.ts").CliIo;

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
Object.assign(process.env, { MISSION_GH_BIN: fakeGh, FAKE_GH_BARE: bare, FAKE_GH_KNOWN: "ada/tool ada/other", FAKE_GH_ORGS: "acme" });

const app = buildApp({ registry: new Registry(), reviews: {} as never, tasks: {} as never, queues: {} as never });
const clones = join(home, "code");
const cloneCalls: Array<{ method: string; path: string; body: unknown }> = [];

/** `fetch` for the CLI: the request `mctl` would send, handed to the app with a loopback Host. */
const viaApp: NonNullable<CliIo["fetch"]> = async (url, init) => {
  const target = new URL(url);
  const headers = { ...(init?.headers as Record<string, string>), host: "127.0.0.1:7317" };
  cloneCalls.push({ method: init?.method ?? "GET", path: target.pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
  return app.request(target.pathname + target.search, { method: init?.method ?? "GET", headers, ...(init?.body === undefined ? {} : { body: init.body as string }) });
};

function cli(extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env: { MISSION_API_TOKEN: ensureToken(), MISSION_PORT: "7317" },
    cwd: root,
    stdinIsTty: false,
    fetch: viaApp,
    sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 20))),
    ...extra,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

beforeEach(() => {
  // An untouched install: no stored choice, so cloning is on by the flag's own stage.
  setAppConfig(APP_CONFIG_ENTRIES.featureFlags, { enableAll: false, overrides: {} });
  reloadFeatureFlags();
  execFileSync("rm", ["-rf", clones]);
  saveCloneDirectory("");
  setRepoIndexConfig({ directories: [] });
  setForemanConfig({ repoAllowlist: [] });
  patchWorkflowPolicy({ repoAllowlist: [] });
  setInspectorConfig({ repoAllowlist: [] });
  cloneCalls.length = 0;
  delete process.env.FAKE_GH_CLONE;
});

test("a first headless clone lands in the suggested folder, is indexed, and trusts and saves nothing", async () => {
  const r = cli();
  assert.equal(await runCli(["clone", "ada/tool"], r.io), 0, r.err());
  const checkout = join(clones, "tool");
  assert.ok(existsSync(join(checkout, ".git")), "a real checkout is on disk");
  assert.match(r.out(), /Clone folder: .*\/code \(suggested\)\./);
  assert.match(r.out(), /Cloned ada\/tool to .*\/code\/tool and added it to the index\./);
  // The folder is the operator's to confirm: the CLI is never an operator, so the setting stays empty.
  assert.equal(savedCloneDirectory(), null);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
  assert.deepEqual(getForemanConfig().repoAllowlist, []);
  assert.deepEqual(getInspectorConfig().repoAllowlist, []);
  assert.deepEqual(readdirSync(clones).filter((entry) => entry.startsWith(".")), [], "no hidden partial folder is left");
  const indexed = await (await viaApp("http://127.0.0.1:7317/api/repos", { headers: {} })).json() as string[];
  assert.ok(indexed.some((path) => path.endsWith("/code/tool")), "the clone is in the index");

  // The same repository again is on disk already: nothing is cloned.
  const again = cli();
  cloneCalls.length = 0;
  assert.equal(await runCli(["clone", "ada/tool"], again.io), 0);
  assert.match(again.out(), /already on disk at .*\/code\/tool; nothing to clone\./);
  assert.equal(cloneCalls.filter((c) => c.method === "POST" && c.path === "/api/repos/clone").length, 0);
});

test("--trust grants Workflows for the checkout only, through the call mctl trust makes", async () => {
  const r = cli();
  assert.equal(await runCli(["clone", "ada/other", "--trust"], r.io), 0, r.err());
  const checkout = realpathSync(join(clones, "other"));
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [checkout]);
  assert.deepEqual(getForemanConfig().repoAllowlist, [], "Foreman is granted in the dashboard only");
  assert.deepEqual(getInspectorConfig().repoAllowlist, [], "so is GitHub Inspector");
  const startBody = cloneCalls.find((c) => c.path === "/api/repos/clone")!.body as { requestId?: string };
  assert.match(String(startBody.requestId), /^[A-Za-z0-9._-]{8,100}$/, "the start carries this run's own request id");
  assert.deepEqual({ ...startBody, requestId: undefined }, { repository: "ada/other", directory: clones, trust: "none", requestId: undefined });
  assert.match(r.out(), /trusted .*\/code\/other for Workflows/);
});

test("--into clones elsewhere for this run and still saves nothing", async () => {
  const r = cli();
  assert.equal(await runCli(["clone", "ada/tool", "--into", "elsewhere"], r.io), 0, r.err());
  assert.ok(existsSync(join(root, "elsewhere", "tool", ".git")));
  assert.match(r.out(), /Clone folder: .*\/elsewhere \(--into\)\./);
  assert.equal(savedCloneDirectory(), null);
});

test("Ctrl-C cancels the daemon's job and leaves no folder behind", async () => {
  process.env.FAKE_GH_CLONE = "tarpit";
  let fire: () => void = () => undefined;
  let sleeps = 0;
  const r = cli({
    onInterrupt: (handler) => { fire = handler; return () => undefined; },
    sleep: async () => {
      sleeps += 1;
      // Wait for the daemon to have started cloning, then press Ctrl-C once.
      await new Promise((done) => setTimeout(done, 100));
      if (sleeps === 3) fire();
    },
  });
  assert.equal(await runCli(["clone", "ada/tool"], r.io), 130, r.err());
  assert.match(r.err(), /cancelled; the partial clone was removed/);
  const left = existsSync(clones) ? readdirSync(clones) : [];
  assert.deepEqual(left, [], "neither the checkout nor the hidden clone folder remains");
});

test("Ctrl-C before the start answer arrives still cancels the daemon's job and leaves no folder behind", async () => {
  process.env.FAKE_GH_CLONE = "tarpit";
  let fire: () => void = () => undefined;
  // The real route accepts the job and starts cloning; the answer reaches the CLI only after the keypress.
  const delayedStart: NonNullable<CliIo["fetch"]> = async (url, init) => {
    const response = await viaApp(url, init);
    if (new URL(url).pathname === "/api/repos/clone" && init?.method === "POST") {
      fire();
      await new Promise((done) => setTimeout(done, 150));
    }
    return response;
  };
  const r = cli({ fetch: delayedStart, onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "ada/tool"], r.io), 130, r.err());
  assert.match(r.err(), /cancelled; the partial clone was removed/);
  const left = existsSync(clones) ? readdirSync(clones) : [];
  assert.deepEqual(left, [], "neither the checkout nor the hidden clone folder remains");
  const listed = (await (await viaApp("http://127.0.0.1:7317/api/repos/clones", { headers: {} })).json()) as { jobs: Array<{ state: string }> };
  assert.equal(listed.jobs[0]!.state, "cancelled", "the newest job is the one that was cancelled");
});

test("two presses before the start answer arrives still cancel the job the real route accepted", async () => {
  process.env.FAKE_GH_CLONE = "tarpit";
  let fire: () => void = () => undefined;
  // The real route accepts the job and starts cloning; the answer is held back past both keypresses.
  const heldStart: NonNullable<CliIo["fetch"]> = async (url, init) => {
    const response = await viaApp(url, init);
    if (new URL(url).pathname === "/api/repos/clone" && init?.method === "POST") {
      fire();
      fire();
      await new Promise((done) => setTimeout(done, 600));
    }
    return response;
  };
  const r = cli({ fetch: heldStart, onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "ada/tool"], r.io), 130, r.err());
  assert.match(r.err(), /stopped waiting; cancelled the clone that had started and removed the partial clone/);
  const left = existsSync(clones) ? readdirSync(clones) : [];
  assert.deepEqual(left, [], "neither the checkout nor the hidden clone folder remains");
  const listed = (await (await viaApp("http://127.0.0.1:7317/api/repos/clones", { headers: {} })).json()) as { jobs: Array<{ state: string }> };
  assert.equal(listed.jobs[0]!.state, "cancelled");
  // Let the held answer land before the next test starts.
  await new Promise((done) => setTimeout(done, 700));
});

test("two presses before the daemon has even processed the start cancel the request, and the real route then refuses it", async () => {
  process.env.FAKE_GH_CLONE = "tarpit";
  let fire: () => void = () => undefined;
  let lateStart: Response | null = null;
  const lateStartReturned: Promise<void>[] = [];
  // The start request is held up on its way to the daemon: the person gives up before the route has seen it.
  const heldBefore: NonNullable<CliIo["fetch"]> = async (url, init) => {
    if (new URL(url).pathname === "/api/repos/clone" && init?.method === "POST") {
      fire();
      fire();
      lateStartReturned.push(new Promise<void>((done) => {
        setTimeout(() => { void viaApp(url, init).then((response) => { lateStart = response; done(); }); }, 700);
      }));
      await new Promise(() => undefined);
    }
    return viaApp(url, init);
  };
  const jobsBefore = ((await (await viaApp("http://127.0.0.1:7317/api/repos/clones", { headers: {} })).json()) as { jobs: unknown[] }).jobs.length;
  const r = cli({ fetch: heldBefore, onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "ada/tool"], r.io), 130, r.err());
  assert.match(r.err(), /stopped waiting; the daemon had not started a clone for this request, and it will refuse the request if it arrives/);

  // The held start now reaches the real route. It names the cancelled request id, so nothing is cloned.
  await Promise.all(lateStartReturned);
  const refused = lateStart as Response | null;
  assert.equal(refused?.status, 409);
  assert.equal(((await refused!.json()) as { code?: string }).code, "cancelled");
  assert.equal(existsSync(clones), false, "no checkout and no hidden folder was ever made");
  const listed = (await (await viaApp("http://127.0.0.1:7317/api/repos/clones", { headers: {} })).json()) as { jobs: unknown[] };
  assert.equal(listed.jobs.length, jobsBefore, "the daemon never made a job for it");
});

test("a repository gh cannot read exits 1 with the daemon's sentence", async () => {
  const r = cli();
  assert.equal(await runCli(["clone", "nobody/missing"], r.io), 1);
  assert.match(r.err(), /nobody\/missing was not found, or .* cannot read it/);
  assert.equal(cloneCalls.filter((c) => c.path === "/api/repos/clone").length, 0);
});

test("with cloning switched off the daemon's 404 becomes the turned-off message", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: REPOSITORY_CLONE_FLAG_ID, enabled: false });
  const r = cli();
  assert.equal(await runCli(["clone", "ada/tool"], r.io), 1);
  assert.match(r.err(), /cloning is turned off/);
});
