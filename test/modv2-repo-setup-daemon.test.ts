import assert from "node:assert/strict";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { initRepoNeedingSetup } from "./helpers/fixture-git-env.ts";
import { gitIn, seedGitRepo } from "./helpers/git-fixture.ts";
import { writeMcpFixture } from "./helpers/mcp-fixture.ts";

// The v2 mod's agent setup row against the real daemon routes, in process, through the mod's own
// path end to end: its daemon helper (`createDaemonFetcher`, with the token and headers it sends),
// its registration client (`registerSession`), the row's state, and the press flow that posts a
// choice and answers the toast (`pressRowChoice`, which `pressRepoSetup` shows inside Claude Code).
// Only the engine's `$` is stood in for, its `http.fetch` handed to the daemon's routes. The engine
// tests (`src/modv2/engine-tests/repo-setup.test.ts`) drive the same row through Claude Code's
// engine against a fake daemon.
//
// Start files the setup task (phase 2, `docs/repo-setup.md`, "The setup task") through the one filer
// both Starts share, `fileRepoSetupTask`: the row's Start on a repository with a GitHub origin
// answers `filed` with the task, and the dashboard's Start for the same repository then answers
// `existing` with that same task. GitHub is a fake `gh` and the agent a fake SDK supervisor, as in
// `test/repo-setup-flow.test.ts`: no model runs and no network is used.

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-modv2-repo-setup-daemon-"));
process.env.MISSION_HOME = home;
// The filed task's launch reaches a fake SDK agent; these keep it off every real agent and skill dir.
process.env.MISSION_CLAUDE_BIN = "/bin/echo";
for (const agent of ["CLAUDE", "CODEX", "PI"]) process.env[`${agent}_SKILLS_DIR`] = join(home, agent);

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, getTask, openDb } = await import("../src/server/db.ts");
const { setHarnessesConfig } = await import("../src/server/harnesses.ts");
const { resolveTaskBases } = await import("../src/server/dispatcher.ts");
const guards = await import("../src/server/repo-setup/guards.ts");
const { run: realRun } = await import("../src/server/util/exec.ts");
const { isRepoSetupTask } = await import("../src/server/repo-setup/state.ts");
const { MISSION_MCP_TOOLS } = await import("../src/server/mission-mcp.ts");
type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;
process.env.MISSION_MCP_SERVER = writeMcpFixture(join(home, "server.mjs"), [...MISSION_MCP_TOOLS]);
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const contract = await import("../src/shared/repo-setup.ts");
const { HomeSessionRegistrationAnswerSchema } = await import("../src/shared/home-dispatch.ts");
const { clearRepositorySetupCache } = await import("../src/server/shaping/builtin/repository-files.ts");
const row = await import("../src/modv2/hooks/repo-setup-row.ts");
const { pressRowChoice, readPendingRow } = await import("../src/modv2/hooks/repo-setup-press.ts");
const sessions = await import("../src/server/home-dispatch/sessions.ts");
const { repoSetupView } = await import("../src/server/repo-setup/state.ts");
const { createDaemonFetcher } = await import("../src/modv2/hooks/daemon.ts");
const { registerSession } = await import("../src/mod/client.ts");
const { MOD_VERSION } = await import("../src/mod/constants.ts");
type EngineInterface = import("claude-code").EngineInterface;

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
  delete process.env.MISSION_CLAUDE_BIN;
  delete process.env.MISSION_MCP_SERVER;
});

/** The fake GitHub: origin reads as github.com, and `gh pr list` finds no earlier setup pull request. */
const gh: string[][] = [];
const run = async (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => {
  const ok = (stdout: string) => ({ code: 0, stdout, stderr: "", outcomeUnknown: false, overflowed: false });
  // Only the widgets checkout (and its worktrees) has a GitHub origin; every other repository's git is real.
  const widgets = options.cwd.includes("/widgets");
  if (widgets && bin === "git" && args.join(" ") === "remote get-url origin") return ok("https://github.com/acme/widgets.git\n");
  if (widgets && bin === "git" && args.join(" ") === "remote get-url --push --all origin") return ok("https://github.com/acme/widgets.git\n");
  if (bin === "gh") {
    gh.push(args);
    if (args[0] === "pr" && args[1] === "list") return ok("[]");
    return { code: 1, stdout: "", stderr: `fake gh: unexpected ${args.join(" ")}`, outcomeUnknown: false, overflowed: false };
  }
  return realRun(bin, args, options);
};

/** An SDK supervisor that registers the launched session and runs nothing. */
function fakeSupervisor(registry: InstanceType<typeof Registry>) {
  const starts: Parameters<SdkSupervisor["start"]>[0][] = [];
  const supervisor = {
    starts,
    async start(input: Parameters<SdkSupervisor["start"]>[0]) {
      starts.push(input);
      const session = registry.registerSdkSession({ id: `sdk:cli-row-${starts.length}`, agent: input.agent, name: input.name, cwd: input.cwd });
      return { ...session, acceptedPromptFingerprint: null };
    },
    async stop(): Promise<void> {},
    taskLiveness: () => null,
  };
  return supervisor as typeof supervisor & SdkSupervisor;
}

setHarnessesConfig({ sessionRuntime: { claude: "sdk" } });
const registry = new Registry();
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const workflows = createTestWorkflowRouter({
  facts: (id) => ({
    engine: "v1",
    name: id,
    versionId: `${id}:v1`,
    archived: false,
    acceptsEvidence: false,
    opensPullRequest: true,
    needsLiveDelivery: false,
  }),
  launchBlock: () => null,
});
const tasks = new TaskManager(registry, {}, fakeSupervisor(registry));
// The Dispatcher's two seams `test/repo-setup-flow.test.ts` drives too: the launch recheck asks the
// same fake GitHub, and a base is read from the local checkout instead of a fetch.
const dispatcherDeps = (tasks as unknown as { dispatcher: { deps: Record<string, unknown> } }).dispatcher.deps;
dispatcherDeps.repoSetupRecheck = (task: Parameters<typeof guards.repoSetupLaunchRecheck>[0]) => guards.repoSetupLaunchRecheck(task, { run: run as never });
dispatcherDeps.resolveBases = (repos: Parameters<typeof resolveTaskBases>[0], pinned: string | null) =>
  resolveTaskBases(repos, pinned, async (root) => gitIn(root, "rev-parse", "HEAD").trim());
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks, queues: new QueueManager(registry),
  repoSetupFiler: { workflows, lookup: { run: run as never } },
});
/** The headers the mod's daemon helper sends (`src/modv2/hooks/daemon.ts`). */
const mod = { host: "127.0.0.1:7317", "content-type": "application/json", "x-harness-token": ensureToken(), "x-harness-surface": "mod" };

function setFlag(id: string, enabled: boolean) {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
}
beforeEach(() => {
  setFlag("repo-setup", true);
  setFlag("headless-mode", true);
  openDb().exec("DELETE FROM repo_setup_prompts; DELETE FROM home_dispatch_sessions;");
  clearRepositorySetupCache();
});

/** A repository that needs setup, whose origin is a local bare repository the fake reads as GitHub's. */
function withGitHubOrigin(): string {
  const repo = join(home, "widgets");
  const origin = join(home, "widgets.git");
  seedGitRepo(repo, { branch: "main", files: { "README.md": "# widgets\n" } });
  gitIn(home, "init", "-q", "--bare", "-b", "main", origin);
  gitIn(repo, "remote", "add", "origin", origin);
  gitIn(repo, "push", "-q", "origin", "main");
  return realpathSync(repo);
}

let counter = 0;
function needsSetup(): string {
  const dir = join(home, `repo-${++counter}`);
  mkdirSync(dir);
  return initRepoNeedingSetup(dir);
}

/** Every request the mod's daemon helper sent, with the daemon's reply. */
const wire: Array<{ path: string; method: string; headers: Record<string, string>; body: unknown; status: number; reply: unknown }> = [];

/**
 * The engine's `$` as the mod's daemon helper uses it: the environment that names the daemon and
 * its token, a clock, and `http.fetch`, handed here to the daemon's routes instead of a socket.
 */
const engine = {
  env: { get: async (name: string) => ({ MISSION_PORT: "7317", MISSION_API_TOKEN: ensureToken() } as Record<string, string>)[name] },
  fs: { read: async () => { throw new Error("no token file in this test"); } },
  clock: { after: (ms: number, fn: () => void) => { const timer = setTimeout(fn, ms); return { cancel: () => clearTimeout(timer) }; } },
  http: {
    fetch: async (url: string, init: { method: string; headers: Record<string, string>; body?: string }) => {
      const target = new URL(url);
      const res = await app.request(target.pathname + target.search, { method: init.method, headers: { ...init.headers, host: target.host }, body: init.body });
      const text = await res.text();
      wire.push({ path: target.pathname, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined, status: res.status, reply: text ? JSON.parse(text) : undefined });
      return { status: res.status, ok: res.ok, headers: {}, text };
    },
  },
} as unknown as EngineInterface;
const fetcher = await createDaemonFetcher(engine);

/** A new interactive Claude Code session before its first prompt, registered as the mod registers it. */
async function registerStartup(cwd: string, sessionId: string) {
  const answer = await registerSession(fetcher, {
    sessionId, harness: "claude", cwd, clientVersion: MOD_VERSION, source: "startup", entrypoint: "cli",
    interactive: true, beforeFirstPrompt: true, launcherDisabled: false, launcherMenu: true,
  });
  assert.equal(answer.kind, "ok", JSON.stringify(answer));
  return HomeSessionRegistrationAnswerSchema.parse((answer as { value: unknown }).value);
}

/**
 * A new session whose registration carries the block. The daemon gives the registration's setup check
 * 500 ms and omits the block past it (docs/repo-setup.md, Routes), which a loaded machine can miss on
 * a cold check; the check's answer is cached, so a new session id a moment later is answered from it.
 */
async function startupWithBlock(cwd: string, base: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const sessionId = attempt === 0 ? base : `${base}-r${attempt}`;
    const answer = await registerStartup(cwd, sessionId);
    if (answer.repoSetup) return { answer, sessionId };
  }
  assert.fail("no registration carried the repoSetup block");
}

/** The daemon's own view of whether the nudge shows, which has no time budget. */
async function viewOf(repo: string) {
  const res = await app.request(`/api/repos/setup?repo=${encodeURIComponent(repo)}`, { headers: { host: mod.host } });
  return contract.RepoSetupViewSchema.parse(await res.json());
}

/**
 * The row as the mod holds it for one session: drawn from the daemon's block, as the first render
 * after registration draws it, and pressed through the mod's press flow. `press` answers the toast.
 */
function drawnRow(sessionId: string, answer: Parameters<typeof row.rowRegistered>[1]) {
  let state = row.rowOnRender(row.rowRegistered(row.ROW_NONE, answer), { dialogOpen: false, columns: 100 }).state;
  const ports = { getState: () => state, setState: (next: typeof state) => { state = next; }, wiring: () => ({ fetcher, sessionId }) };
  return {
    state: () => state,
    press: async (choice: "start" | "later" | "never") => {
      const sent = wire.length;
      const toast = await pressRowChoice(ports, choice);
      const request = wire.slice(sent).find((call) => call.path === "/dispatch/repo-setup");
      assert.ok(request, "the press reached POST /dispatch/repo-setup");
      return { toast, request };
    },
  };
}

test("the daemon's registration answer draws the row: its line names the repository and what is missing", async () => {
  const repo = needsSetup();
  const name = repo.split("/").at(-1)!;
  const { answer } = await startupWithBlock(repo, "cli-1");
  assert.ok(answer.repoSetup, "a new session in a repository that needs setup earns the block");
  assert.equal(answer.repoSetup.repoName, name);
  assert.deepEqual(answer.repoSetup.reasons, ["no-agents-md", "no-memory-index"]);
  const drawn = row.rowOnRender(row.rowRegistered(row.ROW_NONE, answer), { dialogOpen: false, columns: 100 });
  assert.ok(drawn.row);
  assert.equal(drawn.row.line, `${name} is not set up for agents: no AGENTS.md · no memory index`);
  assert.deepEqual(drawn.row.buttons.map((b) => b.label), ["s Start agent setup", "h Not now (7 days)", "n Never for this repository"]);
});

test("Start pressed through the mod files the one separate setup task and toasts its receipt; the dashboard's Start then finds that same task", async (t) => {
  const repo = withGitHubOrigin();
  const cli = await startupWithBlock(repo, "cli-2");
  const drawn = drawnRow(cli.sessionId, cli.answer);
  assert.equal(drawn.state().phase, "shown", "the daemon sent the block, and the row drew it");

  // The person presses s: the mod's press flow posts through its daemon helper, and answers the toast.
  const { toast, request } = await drawn.press("start");
  assert.equal(request.method, "POST");
  assert.deepEqual(request.body, { sessionId: cli.sessionId, choice: "start" }, "the session the row belongs to, never a repository");
  assert.equal(request.headers["x-harness-token"], ensureToken());
  assert.equal(request.headers["x-harness-surface"], "mod");
  assert.equal(request.status, 200, JSON.stringify(request.reply));
  const filed = contract.HomeRepoSetupAnswerSchema.parse(request.reply);
  assert.equal(filed.outcome, "filed", filed.receipt);
  assert.ok(filed.task, "the answer names the task it filed");
  assert.equal(filed.task.title, contract.repoSetupTaskTitle("widgets"));
  // The toast is the daemon's receipt, as written, and the row leaves.
  assert.equal(toast, filed.receipt);
  assert.ok(toast === contract.repoSetupReceipt({ kind: "filed", repoName: "widgets", task: filed.task })
    || toast?.startsWith(`Filed "${filed.task.title}"; it is waiting in the backlog: `), toast ?? "");
  assert.equal(drawn.state().phase, "gone");

  // A separate setup task: recorded as one, labelled, and launched (not failed).
  const task = getTask(filed.task.id);
  assert.ok(task, "the task exists");
  assert.equal(isRepoSetupTask(filed.task.id), true, "recorded in repo_setup_tasks");
  assert.equal(task.kind, "ship");
  assert.ok(task.labels.includes(contract.REPO_SETUP_TASK_LABEL), `labelled ${contract.REPO_SETUP_TASK_LABEL}`);
  assert.notEqual(task.status, "failed", task.error ?? "");
  assert.ok(gh.some((args) => args[0] === "pr" && args[1] === "list"), "the previous-run lookup asked GitHub");
  t.diagnostic(`press s -> ${request.method} ${request.path} ${JSON.stringify(request.body)} (x-harness-surface: ${request.headers["x-harness-surface"]}) -> ${request.status} ${JSON.stringify(request.reply)}`);
  t.diagnostic(`toast: ${JSON.stringify(toast)}`);
  t.diagnostic(`setup task: ${JSON.stringify({ id: task.id, title: task.title, kind: task.kind, status: task.status, labels: task.labels, isRepoSetupTask: isRepoSetupTask(task.id) })}`);

  // The dashboard's Start goes through the same filer: it answers with that task, and files no other.
  const dashboard = await app.request("/api/repos/setup", { method: "POST", headers: { host: mod.host, "content-type": "application/json" }, body: JSON.stringify({ repoRoot: repo, choice: "start" }) });
  assert.equal(dashboard.status, 200, await dashboard.clone().text());
  const existing = contract.RepoSetupChoiceAnswerSchema.parse(await dashboard.json());
  assert.equal(existing.outcome, "existing");
  assert.equal(existing.task?.id, filed.task.id);
  assert.equal(existing.receipt, contract.repoSetupReceipt({ kind: "existing", repoName: "widgets", task: filed.task }));
  assert.equal(existing.view.prompt.setupTask?.id, filed.task.id);
  assert.equal(existing.view.prompt.hiddenBecause, "task-open");
  t.diagnostic(`dashboard Start: POST /api/repos/setup -> ${dashboard.status} ${JSON.stringify({ outcome: existing.outcome, receipt: existing.receipt, task: existing.task })}`);

  // Start pressed again (a row drawn afresh for the same session) is toasted that "existing" receipt.
  const second = drawnRow(cli.sessionId, cli.answer);
  const again = await second.press("start");
  assert.equal(again.toast, existing.receipt);
  assert.equal(contract.HomeRepoSetupAnswerSchema.parse(again.request.reply).task?.id, filed.task.id);
  // And the next session draws no row: the open setup task hides it.
  assert.equal((await registerStartup(repo, "cli-2b")).repoSetup, undefined);
  assert.deepEqual([(await viewOf(repo)).prompt.show, (await viewOf(repo)).prompt.hiddenBecause], [false, "task-open"]);
});

test("Start on a repository with no GitHub origin is refused 503 unavailable, and the row toasts that receipt and leaves", async (t) => {
  const repo = needsSetup();
  const cli = await startupWithBlock(repo, "cli-2c");
  const drawn = drawnRow(cli.sessionId, cli.answer);
  const { toast, request } = await drawn.press("start");
  assert.equal(request.status, 503);
  const refusal = contract.RepoSetupRefusalSchema.parse(request.reply);
  assert.equal(refusal.kind, "unavailable");
  assert.equal(toast, refusal.receipt);
  assert.equal(drawn.state().phase, "gone");
  t.diagnostic(`press s (no GitHub origin) -> ${request.method} ${request.path} ${JSON.stringify(request.body)} -> ${request.status} ${JSON.stringify(request.reply)}; toast: ${JSON.stringify(toast)}`);
});

test("Not now pressed through the mod is recorded for the session's repository: the receipt is toasted, and the next session draws no row", async (t) => {
  const repo = needsSetup();
  const name = repo.split("/").at(-1)!;
  const cli = await startupWithBlock(repo, "cli-3");
  const drawn = drawnRow(cli.sessionId, cli.answer);
  const { toast, request } = await drawn.press("later");
  assert.equal(request.status, 200);
  assert.deepEqual(contract.HomeRepoSetupAnswerSchema.parse(request.reply), {
    choice: "later", outcome: "recorded", receipt: contract.repoSetupReceipt({ kind: "later", repoName: name }),
  });
  assert.equal(toast, contract.repoSetupReceipt({ kind: "later", repoName: name }));
  assert.equal(drawn.state().phase, "gone");
  const next = await registerStartup(repo, "cli-4");
  assert.equal(next.repoSetup, undefined, "the quiet period hides the row from the next session");
  const view = await viewOf(repo);
  assert.equal(view.prompt.hiddenBecause, "quiet");
  t.diagnostic(`press h -> ${request.method} ${request.path} ${JSON.stringify(request.body)} -> ${request.status} ${JSON.stringify(request.reply)}; toast: ${JSON.stringify(toast)}`);
  t.diagnostic(`next session's registration repoSetup: ${JSON.stringify(next.repoSetup)}; setup view: ${JSON.stringify({ show: view.prompt.show, hiddenBecause: view.prompt.hiddenBecause })}`);
});

test("Never pressed through the mod is recorded and lists the repository for the dashboard's Ask again", async (t) => {
  const repo = needsSetup();
  const name = repo.split("/").at(-1)!;
  const cli = await startupWithBlock(repo, "cli-5");
  const { toast, request } = await drawnRow(cli.sessionId, cli.answer).press("never");
  assert.equal(request.status, 200);
  assert.equal(toast, contract.repoSetupReceipt({ kind: "never", repoName: name }));
  const list = contract.RepoSetupNeverListSchema.parse(await (await app.request("/api/repos/setup/never", { headers: { host: mod.host } })).json());
  assert.equal(list.repos.length, 1);
  const next = await registerStartup(repo, "cli-6");
  assert.equal(next.repoSetup, undefined);
  const view = await viewOf(repo);
  assert.equal(view.prompt.hiddenBecause, "never");
  t.diagnostic(`press n -> ${request.method} ${request.path} ${JSON.stringify(request.body)} -> ${request.status} ${JSON.stringify(request.reply)}; toast: ${JSON.stringify(toast)}`);
  t.diagnostic(`Never list: ${list.repos.length} repository; next session's registration repoSetup: ${JSON.stringify(next.repoSetup)}; setup view hiddenBecause: ${view.prompt.hiddenBecause}`);
});

/**
 * The registration's setup view, delayed past its real 500 ms deadline and then finished: the
 * daemon answers `repoSetupPending`, keeps the result, and the mod reads it once.
 */
async function withSlowRegistrationView<T>(work: () => Promise<T>): Promise<T> {
  sessions.setRepoSetupRegistrationViewForTesting({
    view: async (root, options) => {
      await new Promise((resolve) => setTimeout(resolve, 900));
      return repoSetupView(root, options);
    },
  });
  try {
    return await work();
  } finally {
    sessions.setRepoSetupRegistrationViewForTesting(null);
  }
}

/** The row's state as the mod holds it, driven through its own registration, read and press code. */
function modRow(sessionId: string) {
  let state: ReturnType<typeof row.rowRegistered> = row.ROW_NONE;
  const ports = { getState: () => state, setState: (next: typeof state) => { state = next; }, wiring: () => ({ fetcher, sessionId }) };
  return { ports, state: () => state, set: (next: typeof state) => { state = next; } };
}

test("a setup view slower than the 500 ms deadline: registration answers repoSetupPending, the mod reads it once, and the row draws", async (t) => {
  const repo = needsSetup();
  const name = repo.split("/").at(-1)!;
  await withSlowRegistrationView(async () => {
    const answer = await registerStartup(repo, "cli-slow");
    assert.equal(answer.repoSetup, undefined, "the view missed the registration's deadline");
    assert.equal(answer.repoSetupPending, true);
    const mod = modRow("cli-slow");
    mod.set(row.rowRegistered(mod.state(), answer));
    assert.equal(mod.state().phase, "pending", "nothing drawn yet");
    assert.equal(row.rowOnRender(mod.state(), { dialogOpen: false, columns: 100 }).row, null);

    // The mod's one read, through its daemon helper.
    const sent = wire.length;
    assert.equal(await readPendingRow(mod.ports), true);
    const reads = wire.slice(sent).filter((call) => call.path === "/dispatch/repo-setup/pending");
    assert.equal(reads.length, 1, "one read");
    assert.deepEqual(reads[0]!.body, { sessionId: "cli-slow" });
    assert.equal(reads[0]!.headers["x-harness-surface"], "mod");
    assert.equal(reads[0]!.status, 200);
    assert.ok((reads[0]!.reply as { repoSetup?: unknown }).repoSetup, "the read answered the block");

    // The row draws from it, as from a registration's block, and a key on it still works.
    const drawn = row.rowOnRender(mod.state(), { dialogOpen: false, columns: 100 });
    assert.ok(drawn.row);
    assert.equal(drawn.row.line, `${name} is not set up for agents: no AGENTS.md · no memory index`);
    mod.set(drawn.state);
    const toast = await pressRowChoice(mod.ports, "later");
    assert.equal(toast, contract.repoSetupReceipt({ kind: "later", repoName: name }));
    assert.equal(mod.state().phase, "gone");
    t.diagnostic(`registration -> repoSetupPending: ${answer.repoSetupPending}; pending read ${JSON.stringify(reads[0]!.body)} -> ${reads[0]!.status} ${JSON.stringify(reads[0]!.reply)}; row: ${drawn.row.line}; toast after h: ${toast}`);
  });
});

test("a slow view for a repository that is already set up: the read answers no block and the row's life ends", async () => {
  const repo = needsSetup();
  // Committed AGENTS.md and memory index: the view finishes saying hide.
  mkdirSync(join(repo, ".agents", "memory"), { recursive: true });
  writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(repo, ".agents", "memory", "MEMORY.md"), "# Memory\n");
  gitIn(repo, "add", "-A");
  gitIn(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "set up");
  await withSlowRegistrationView(async () => {
    const answer = await registerStartup(repo, "cli-slow-set-up");
    const mod = modRow("cli-slow-set-up");
    mod.set(row.rowRegistered(mod.state(), answer));
    // The view had not finished at the deadline, so the registration cannot know it says hide yet.
    assert.equal(answer.repoSetupPending, true);
    assert.equal(mod.state().phase, "pending");
    await readPendingRow(mod.ports);
    assert.equal(mod.state().phase, "gone");
    assert.equal(row.rowOnRender(mod.state(), { dialogOpen: false, columns: 100 }).row, null);
  });
});

test("with the preview off the daemon sends no block, and a press answers 404 that the row reads as off", async () => {
  const repo = needsSetup();
  const cli = await startupWithBlock(repo, "cli-7");
  setFlag("repo-setup", false);
  assert.equal((await registerStartup(repo, "cli-8")).repoSetup, undefined);
  const drawn = drawnRow(cli.sessionId, cli.answer);
  const { toast, request } = await drawn.press("later");
  assert.equal(request.status, 404);
  assert.equal(toast, row.REPO_SETUP_OFF_LINE);
  assert.equal(drawn.state().phase, "gone");
});
