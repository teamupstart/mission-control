import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Page } from "@playwright/test";
import { build } from "esbuild";
import { EventSource } from "eventsource";
import type { SetupChecksSnapshot } from "../../src/shared/setup-catalog.ts";
import type { ServerEvent, Session, Task } from "../../src/shared/types.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { test as base, expect } from "../fixtures/test.ts";

const flag = "factory-droid-preview";
const key = "offline-factory-fixture-key";
const test = base.extend<{ verifiedFixture: boolean }>({
  verifiedFixture: [false, { option: true }],
  daemonEnv: async ({ verifiedFixture }, provide) => {
    const id = randomUUID();
    const binary = join(process.cwd(), "dist/server", `e2e-droid-${id}.mjs`);
    const outfile = join(process.cwd(), "dist/server", `e2e-factory-${id}.mjs`);
    writeFileSync(binary, `#!${process.execPath}\n${readFileSync("e2e/fixtures/factory-droid.mjs", "utf8")}`, { mode: 0o700 });
    try {
      if (verifiedFixture) {
        await build({
          entryPoints: ["src/server/index.ts"], outfile, bundle: true, platform: "node", format: "esm", target: "node22",
          mainFields: ["module", "main"], alias: { "@shared": "./src/shared" },
          banner: { js: "import{createRequire as __mcCreateRequire}from'node:module';const require=__mcCreateRequire(import.meta.url);" },
          plugins: [{ name: "fixture-release-boundary", setup(plugin) {
            // Only this fixture bundle can exercise the launch. The shipped code has no bypass.
            plugin.onLoad({ filter: /harness\/factory-release\.ts$/ }, () => ({
              loader: "js", contents: "export function factoryDispatchReleaseVerified() { return true; }",
            }));
          } }],
        });
      }
      await provide({
        MISSION_DROID_BIN: binary,
        GIT_ALLOW_PROTOCOL: "file", // The fixture remotes resolve to local bare repositories.
        ...(verifiedFixture ? { MC_E2E_FEATURE_FLAGS_BUNDLE: outfile } : {}),
      });
    } finally {
      rmSync(binary, { force: true });
      rmSync(outfile, { force: true });
    }
  },
});

async function captureActivity(page: Page, name: string) {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = "e2e/.artifacts/factory-live-activity";
  mkdirSync(dir, { recursive: true });
  await page.locator(".console-detail").screenshot({ path: join(dir, `${name}.png`) });
}

async function openDocument(page: Page, repo: string) {
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(repo);
  await page.keyboard.press("Escape");
  await dialog.getByRole("combobox", { name: "Kind", exact: true }).selectOption("document");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  return dialog;
}

interface FactoryRecord {
  method: string;
  pid?: number;
  cwd?: string;
  home?: string;
  params?: {
    sessionId: string;
    cwd?: string;
    modelId?: string;
    reasoningEffort?: string;
    mcpServers?: Array<{ name: string; env: Record<string, string> }>;
  };
  sessionId?: string;
  turn?: string;
  requestId?: string;
  result?: unknown;
}

function records(home: string): FactoryRecord[] {
  const file = join(home, "factory-fixture.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function post(baseURL: string, path: string, data: unknown, timeout = 10_000) {
  return fetch(baseURL + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    signal: AbortSignal.timeout(timeout),
  });
}

async function get<T>(daemon: DaemonHandle, path: string): Promise<T> {
  const response = await fetch(daemon.baseURL + path, { signal: AbortSignal.timeout(10_000) });
  expect(response.ok, `${path} responded with ${response.status}`).toBe(true);
  return await response.json() as T;
}

function git(cwd: string, ...args: string[]) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", timeout: 5_000 }).trim();
}

async function pinFactorySetup(daemon: DaemonHandle) {
  writeFileSync(join(daemon.home, "FACTORY_API_KEY"), key, { mode: 0o600 });
  await setFeatureFlag(daemon.baseURL, "editable-intent", false);
  await setFeatureFlag(daemon.baseURL, flag, true);
}

const workerFile = "proof/factory-worker.txt";
const workerText = "mission-factory-worker-v1\n";
const workerIntent = `Create only ${workerFile} with exactly ${JSON.stringify(workerText)}, then go idle.`;
const workerDigest = "4e7518fc8f9d322010583b55cecdaef12053e76c43543a6fbb68fbc510f928a5";
const workerTraffic = (daemon: DaemonHandle) => records(daemon.home).filter(({ method }) => method !== "start");
const gitStatus = (cwd: string) => git(cwd, "status", "--porcelain=v1", "--untracked-files=all", "--ignored");

function slotFor(daemon: DaemonHandle, path: string) {
  return withDaemonDb(daemon, (db) => db.prepare(`
    SELECT state, active_lease_id AS lease, active_owner_key AS owner, active_owner_kind AS kind,
           last_released_lease_id AS released, last_released_owner_key AS releasedOwner,
           current_head_sha AS head, main_checkout_root AS repo
      FROM worktree_slots JOIN worktree_pools ON pool_id = worktree_pools.id
     WHERE path = ?
  `).get(path));
}

function verifiedArtifact(path: string) {
  expect(lstatSync(path).isFile()).toBe(true);
  expect(realpathSync(path)).toBe(path);
  const bytes = readFileSync(path);
  expect(bytes).toEqual(Buffer.from(workerText, "utf8"));
  expect(createHash("sha256").update(bytes).digest("hex")).toBe(workerDigest);
  return bytes;
}

async function requestWorkerArtifact(page: Page, daemon: DaemonHandle) {
  const origin = join(dirname(daemon.workspace), "origins", "demo-repo.git");
  expect(git(daemon.repo, "remote", "get-url", "--all", "origin")).toBe(origin);
  expect(git(daemon.repo, "remote", "get-url", "--push", "--all", "origin")).toBe(origin);
  const baseSha = git(origin, "rev-parse", "HEAD");
  const refs = git(origin, "show-ref", "--head");
  const expectUnchangedOrigin = () => {
    expect(git(origin, "show-ref", "--head")).toBe(refs);
    expect(lstatSync(join(origin, workerFile), { throwIfNoEntry: false })).toBeUndefined();
    expect(git(daemon.repo, "rev-parse", "HEAD")).toBe(baseSha);
    expect(gitStatus(daemon.repo)).toBe("");
  };
  expectUnchangedOrigin();
  await pinFactorySetup(daemon);
  const dialog = await openDocument(page, daemon.repo);
  await dialog.getByLabel("Agent").selectOption("factory");
  await dialog.getByPlaceholder("What should this agent do?").fill(workerIntent);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === `${daemon.baseURL}/api/tasks` && r.request().method() === "POST", { timeout: 20_000 }),
    dialog.getByRole("button", { name: "Dispatch now" }).click(),
  ]);
  expect(response.ok(), await response.text()).toBe(true);
  const { id } = await response.json() as Task;
  const taskById = async () => (await get<Task[]>(daemon, "/api/tasks")).find((task) => task.id === id);
  const sessionForTask = async () => (await get<Session[]>(daemon, "/api/sessions")).find((session) => session.task?.id === id);
  await expect.poll(taskById).toMatchObject({ status: "running", kind: "document", provider: "mission",
    worktreePath: expect.any(String), worktreeLeaseId: expect.any(String), baseSha, repoRoot: daemon.repo,
    extraRepos: [], workflowId: null, sessionId: expect.any(String) });
  await expect.poll(sessionForTask).toMatchObject({ runtime: "sdk", agent: "factory", agentSessionId: expect.any(String),
    paneDialog: { requestId: expect.any(String), operatorInboxOnly: true } });
  const task = (await taskById())!;
  const session = (await sessionForTask())!;
  const cwd = task.worktreePath!;
  const artifact = join(cwd, workerFile);
  const owner = `${task.id}:0`;
  const expectLease = () => {
    expect(slotFor(daemon, cwd)).toMatchObject({ state: "leased", lease: task.worktreeLeaseId, owner, kind: "task",
      head: baseSha, repo: daemon.repo });
    expect(realpathSync(cwd)).toBe(cwd);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(baseSha);
    expect(git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(join(daemon.repo, ".git"));
  };
  expectLease();
  expect(cwd).not.toBe(daemon.repo);
  expect(session).toMatchObject({ id: task.sessionId, cwd });
  const traffic = workerTraffic(daemon);
  expect(traffic).toEqual([
    expect.objectContaining({ method: "droid.initialize_session", cwd, pid: session.pid,
      params: expect.objectContaining({ cwd, sessionId: session.agentSessionId }) }),
    expect.objectContaining({ method: "droid.add_user_message", sessionId: session.agentSessionId, turn: expect.any(String),
      text: expect.stringContaining(workerIntent) }),
    expect.objectContaining({ method: "droid.request_permission", sessionId: session.agentSessionId, turn: traffic[1]?.turn,
      name: "Create", toolUseId: `tool-${traffic[1]?.turn}`, requestId: expect.any(String) }),
  ]);
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await row.click();
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await inbox.getByRole("option", { name: /Allow Factory Droid to perform/ }).click();
  await expect(inbox).toContainText(`Create ${workerFile}`);
  await expect(inbox).toContainText(workerText.trim());
  expect(lstatSync(artifact, { throwIfNoEntry: false })).toBeUndefined();
  expect(gitStatus(cwd)).toBe("");
  return { task, taskById, session, sessionForTask, inbox, row, cwd, artifact, traffic, baseSha, owner, expectLease, expectUnchangedOrigin };
}

type Worker = Awaited<ReturnType<typeof requestWorkerArtifact>>;

async function answerWorker(page: Page, daemon: DaemonHandle, worker: Worker, allow: boolean) {
  const { session, inbox, traffic, sessionForTask } = worker;
  const url = `${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/select-option`;
  const label = allow ? "Allow once" : "Deny";
  const number = allow ? 1 : 2;
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === url && r.request().method() === "POST", { timeout: 20_000 }),
    inbox.getByRole("button", { name: new RegExp(label) }).click(),
  ]);
  expect(response.request().postDataJSON()).toMatchObject({ number, label, requestId: session.paneDialog!.requestId });
  expect(response.ok(), await response.text()).toBe(true);
  await page.keyboard.press("Escape");
  const rail = page.getByRole("region", { name: "Conversation rail" });
  await expect(rail.getByText(allow ? "Result received" : "Did not run", { exact: true })).toBeVisible();
  await expect.poll(sessionForTask).toMatchObject({ state: "idle", paneDialog: null });
  expect(workerTraffic(daemon)).toEqual([...traffic, expect.objectContaining({ method: "answer", sessionId: session.agentSessionId,
    turn: traffic[1]!.turn, requestId: traffic[2]!.requestId, result: { selectedOption: allow ? "proceed_once" : "cancel" } })]);
}

async function cancelWorker(daemon: DaemonHandle, worker: Worker, pid: number) {
  const { task, session, taskById, cwd, artifact, baseSha, owner } = worker;
  const source = new EventSource(`${daemon.baseURL}/events`);
  let subscribed = false;
  let removed = false;
  source.onmessage = ({ data }) => {
    const event = JSON.parse(data) as ServerEvent;
    if (event.type === "snapshot") subscribed = event.sessions.some(({ id }) => id === session.id);
    if (event.type === "session_remove" && event.id === session.id) removed = true;
  };
  try {
    await expect.poll(() => subscribed).toBe(true);
    expect(alive(pid)).toBe(true);
    const response = await post(daemon.baseURL, `/api/tasks/${task.id}/cancel`, {}, 55_000);
    expect(response.ok, await response.text()).toBe(true);
    await expect.poll(() => removed).toBe(true);
    expect((await get<Session[]>(daemon, "/api/sessions")).some(({ id }) => id === session.id)).toBe(false);
    expect(alive(pid)).toBe(false);
    expect(await taskById()).toMatchObject({ status: "cancelled", worktreePath: null, worktreeLeaseId: null });
    expect(slotFor(daemon, cwd)).toMatchObject({ state: "available", lease: null, kind: null, owner: null,
      released: task.worktreeLeaseId, releasedOwner: owner, head: baseSha });
    expect(lstatSync(artifact, { throwIfNoEntry: false })).toBeUndefined();
    expect(git(cwd, "rev-parse", "HEAD")).toBe(baseSha);
    expect(gitStatus(cwd)).toBe("");
    worker.expectUnchangedOrigin();
  } finally {
    source.close();
  }
}

test("Setup readiness and a switched-on flag do not release the shipped Droid preview", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.home, "FACTORY_API_KEY"), key, { mode: 0o600 });
  const input = { kind: "document", repoRoot: daemon.repo, title: "Refused Droid", intent: "Say hello", agent: "factory", workflowId: null };
  await setFeatureFlag(daemon.baseURL, "editable-intent", false);
  expect((await post(daemon.baseURL, "/api/tasks", input)).status).toBe(400);
  await setFeatureFlag(daemon.baseURL, flag, true);
  const checks = await get<SetupChecksSnapshot>(daemon, "/api/setup/checks");
  for (const id of ["factory-droid-cli", "factory-droid-key"]) {
    expect(checks.rows.find(({ rowId }) => rowId.source === "dependency" && rowId.id === id)?.status.state).toBe("satisfied");
  }
  const catalogs = await page.request.get(`${daemon.baseURL}/api/harnesses/models?refresh=1`);
  expect(catalogs.ok()).toBe(true);
  expect((await catalogs.json()).factory.choices).toEqual([]);
  const response = await post(daemon.baseURL, "/api/tasks", input);
  expect(response.status).toBe(400);
  expect(await response.text()).toContain("Factory Droid is unavailable");
  const dialog = await openDocument(page, daemon.repo);
  await expect(dialog.getByRole("option", { name: "Factory Droid" })).toHaveCount(0);
  expect(records(daemon.home)).toEqual([]);
  expect(await get<Task[]>(daemon, "/api/tasks")).toEqual([]);
  expect(await get<Session[]>(daemon, "/api/sessions")).toEqual([]);
  expect(withDaemonDb(daemon, (db) => db.prepare("SELECT count(*) AS count FROM worktree_slots").get())).toEqual({ count: 0 });
});

test.describe("offline verified release boundary", () => {
  test.use({ verifiedFixture: true });

  test("preflights the private key and refuses to retry a saved Droid selection while the flag is off", async ({ daemon }) => {
    const input = { kind: "document", repoRoot: daemon.repo, title: "Saved Droid selection", intent: "Say hello",
      agent: "factory", model: "custom:fixture", effort: "high", workflowId: null };
    await setFeatureFlag(daemon.baseURL, "editable-intent", false);
    await setFeatureFlag(daemon.baseURL, flag, true);

    const submitted = await post(daemon.baseURL, "/api/tasks", input);
    expect(submitted.ok, await submitted.clone().text()).toBe(true);
    const { id } = await submitted.json() as Task;
    const savedTask = async () => (await get<Task[]>(daemon, "/api/tasks")).find((task) => task.id === id);
    await expect.poll(savedTask, { timeout: 20_000 }).toMatchObject({
      status: "failed", error: expect.stringContaining("Create a private FACTORY_API_KEY file"),
      agent: "factory", model: "custom:fixture", effort: "high", sessionId: null, worktreePath: null, worktreeLeaseId: null,
    });
    const expectUnprovisioned = async () => {
      expect(records(daemon.home)).toEqual([]);
      expect(await get<Session[]>(daemon, "/api/sessions")).toEqual([]);
      expect(withDaemonDb(daemon, (db) => db.prepare("SELECT count(*) AS count FROM worktree_slots").get())).toEqual({ count: 0 });
    };
    await expectUnprovisioned();

    await setFeatureFlag(daemon.baseURL, flag, false);
    writeFileSync(join(daemon.home, "FACTORY_API_KEY"), key, { mode: 0o600 });
    const beforeRetry = await savedTask();
    const retry = await post(daemon.baseURL, `/api/tasks/${id}/dispatch`, {});
    expect(retry.status).toBe(409);
    expect(await retry.json()).toMatchObject({ error: expect.stringContaining(`${flag} preview feature flag`) });
    expect(await savedTask()).toEqual(beforeRetry);
    await expectUnprovisioned();
  });

  test("allows one Droid worker artifact in its lease, restores it, and returns the checkout on Cancel", async ({ dashboard: page, daemon }, info) => {
    const worker = await requestWorkerArtifact(page, daemon);
    const { task, session, sessionForTask, taskById, cwd, artifact, row } = worker;
    // Identical choice text and number without the displayed request ID must not grant anything.
    const unbound = await post(daemon.baseURL, `/api/sessions/${session.id}/select-option`, { number: 1, label: "Allow once" });
    expect(unbound.status).toBe(409);
    expect(await unbound.text()).toContain("attention inbox");
    expect(lstatSync(artifact, { throwIfNoEntry: false })).toBeUndefined();
    expect(workerTraffic(daemon)).toEqual(worker.traffic);

    await answerWorker(page, daemon, worker, true);
    const bytes = verifiedArtifact(artifact);
    expect(gitStatus(cwd)).toBe(`?? ${workerFile}`);
    worker.expectUnchangedOrigin();
    await info.attach("factory-worker.txt", { body: bytes, contentType: "text/plain" });
    await info.attach("factory-worker.sha256", { body: workerDigest, contentType: "text/plain" });
    const beforeRestart = workerTraffic(daemon);
    const nativeHome = beforeRestart[0]!.home;
    const nativePids = () => records(daemon.home)
      .filter((entry) => entry.method === "start" && entry.home === nativeHome).map(({ pid }) => pid);
    expect(nativePids()).toEqual([session.pid]);

    await daemon.shutdown();
    expect(alive(session.pid)).toBe(false);
    await daemon.restart();
    await expect.poll(sessionForTask).toMatchObject({ id: session.id, agentSessionId: session.agentSessionId, cwd,
      runtime: "sdk", state: "idle", paneDialog: null });
    const restored = (await sessionForTask())!;
    expect(await taskById()).toMatchObject({ sessionId: session.id, worktreePath: cwd, worktreeLeaseId: task.worktreeLeaseId,
      baseSha: task.baseSha, status: "running" });
    worker.expectLease();
    expect(verifiedArtifact(artifact)).toEqual(bytes);
    expect(gitStatus(cwd)).toBe(`?? ${workerFile}`);
    const afterRestart = [...beforeRestart, expect.objectContaining({ method: "droid.load_session", pid: restored.pid,
      cwd, home: nativeHome, sessionId: session.agentSessionId, params: expect.objectContaining({ sessionId: session.agentSessionId }) })];
    expect(workerTraffic(daemon)).toEqual(afterRestart);
    await page.reload();
    await row.click();
    await expect(page.getByText("Droid wrote the worker proof.", { exact: true })).toHaveCount(1);
    await expect(page.getByRole("region", { name: "Conversation rail" }).getByText("Result received", { exact: true })).toHaveCount(1);
    await expect(page.locator("button.pulse-seg", { hasText: "to answer" })).toHaveCount(0);

    expect(restored.transcriptPath).toBe(join(nativeHome!, "mission-transcript.jsonl"));
    const displayTranscript = readFileSync(restored.transcriptPath!, "utf8");
    expect(displayTranscript).toContain("Droid wrote the worker proof.");
    await cancelWorker(daemon, worker, restored.pid);
    await expect(row).toHaveCount(0);
    expect(workerTraffic(daemon)).toEqual(afterRestart);
    expect(nativePids()).toEqual([session.pid, restored.pid]);
    // Reclaiming the Git lease does not reclaim the separate native conversation home.
    expect(readFileSync(join(nativeHome!, "fixture-session"), "utf8")).toBe(session.agentSessionId);
    expect(readFileSync(restored.transcriptPath!, "utf8")).toBe(displayTranscript);
  });

  test("Deny settles the same Droid Create request without writing the artifact", async ({ dashboard: page, daemon }) => {
    const worker = await requestWorkerArtifact(page, daemon);
    await answerWorker(page, daemon, worker, false);
    await expect(page.getByText("Droid did not write the worker proof.", { exact: true })).toBeVisible();
    expect(lstatSync(worker.artifact, { throwIfNoEntry: false })).toBeUndefined();
    expect(gitStatus(worker.cwd)).toBe("");
    await cancelWorker(daemon, worker, worker.session.pid);
  });

  test("dispatches a pinned Droid, answers in Attention, and resumes without replay", async ({ dashboard: page, daemon }) => {
    test.setTimeout(90_000);
    const input = { kind: "document", repoRoot: daemon.repo, title: "Droid startup refusal", intent: "Say hello", agent: "factory", workflowId: null };
    await pinFactorySetup(daemon);
    expect((await post(daemon.baseURL, "/api/tasks", { ...input, kind: "chat" })).ok).toBe(false);
    expect((await post(daemon.baseURL, "/api/tasks", { ...input, runtime: "terminal" })).ok).toBe(false);
    expect((await post(daemon.baseURL, "/api/tasks", { ...input, extraRepoRoots: [daemon.secondRepo] })).ok).toBe(false);
    writeFileSync(join(daemon.home, "factory-refuse"), "");
    const rejected = await post(daemon.baseURL, "/api/tasks", input);
    expect(rejected.ok, await rejected.clone().text()).toBe(true);
    const failed = await rejected.json() as Task;
    const taskById = async (id: string) => ((await (await fetch(daemon.baseURL + "/api/tasks")).json()) as Task[]).find((task) => task.id === id);
    await expect.poll(async () => (await taskById(failed.id))?.status, { timeout: 20_000 }).toBe("failed");
    const refusal = records(daemon.home).find((entry) => entry.method === "droid.initialize_session")!;
    expect(alive(refusal.pid!)).toBe(false);
    expect(existsSync(refusal.home!)).toBe(false);
    await expect.poll(async () => (await taskById(failed.id))?.worktreePath, { timeout: 30_000 }).toBeNull();
    rmSync(join(daemon.home, "factory-refuse"));

    const dialog = await openDocument(page, daemon.repo);
    await expectContentClearsBorder(dialog);
    await dialog.getByLabel("Agent").selectOption("factory");
    await expect(dialog.getByRole("button", { name: "Add to backlog" })).toHaveCount(0);
    const model = dialog.getByRole("combobox", { name: /^Model/ });
    await expect(model.getByRole("option", { name: "Unavailable fixture model" })).toHaveCount(0);
    await model.selectOption("custom:fixture");
    const effort = dialog.getByRole("combobox", { name: /^Effort for dispatched/ });
    await expect(effort.getByRole("option", { name: "low", exact: true })).toHaveCount(0);
    await effort.selectOption("high");
    await dialog.getByPlaceholder("What should this agent do?").fill("request fixture approval");
    await model.selectOption("");
    await expect(effort).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
    await model.selectOption("custom:fixture");
    await effort.selectOption("high");
    await setFeatureFlag(daemon.baseURL, flag, false);
    await expect(dialog.getByRole("option", { name: "Factory Droid (unavailable)" })).toHaveAttribute("disabled", "");
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeDisabled();
    expect((await post(daemon.baseURL, "/api/tasks", input)).status).toBe(400);
    await setFeatureFlag(daemon.baseURL, flag, true);
    await expect(model).toHaveValue("custom:fixture");
    await expect(effort).toHaveValue("high");
    const created = page.waitForResponse((response) => response.url().endsWith("/api/tasks") && response.request().method() === "POST");
    await dialog.getByRole("button", { name: "Dispatch now" }).click();
    const response = await created;
    expect(response.ok(), await response.text()).toBe(true);
    const task = await response.json() as Task;
    const sessionForTask = async () => ((await (await fetch(daemon.baseURL + "/api/sessions")).json()) as Session[]).find((session) => session.task?.id === task.id);
    await expect.poll(async () => (await sessionForTask())?.paneDialog?.operatorInboxOnly).toBe(true);
    const session = (await sessionForTask())!;
    const launch = records(daemon.home).filter((entry) => entry.method === "droid.initialize_session").at(-1)!;
    expect(launch.cwd).toBe((await taskById(task.id))?.worktreePath);
    expect(launch.cwd).not.toBe(daemon.repo);
    expect(launch.params).toMatchObject({ sessionId: session.agentSessionId, modelId: "custom:fixture", reasoningEffort: "high" });
    expect(session.runtime).toBe("sdk");
    // Only Mission's own server, bound to this session and held to the declared subset, with no Factory key.
    expect(launch.params?.mcpServers).toHaveLength(1);
    expect(launch.params?.mcpServers?.[0]).toMatchObject({ name: "mission-control", env: {
      MISSION_SESSION_ID: session.id, MISSION_MCP_ALLOWED_CALLS: "report_status,report_blocker,clear_blocker", FACTORY_API_KEY: "",
    } });
    const sessionRow = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
    await sessionRow.click();
    const partial = page.getByText("Droid is checking the workspace.", { exact: true });
    await expect(partial).toBeVisible();
    await expect(page.getByText("Droid checked the assigned workspace.", { exact: true })).toHaveCount(0);
    const rail = page.getByRole("region", { name: "Conversation rail" });
    await expect(rail.getByText("Invoked", { exact: true })).toBeVisible();
    const reopened = await page.context().newPage();
    try {
      await reopened.goto(`${daemon.baseURL}/#/fleet`);
      await reopened.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
      await expect(reopened.getByText("Droid is checking the workspace.", { exact: true })).toBeVisible();
      await expect(reopened.getByText("Droid is checking the workspace.", { exact: true })).toHaveCount(1);
    } finally {
      await reopened.close();
    }
    await expect(page.locator(".console-detail .pane-dialog")).toHaveCount(0);
    await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
    const inbox = page.getByRole("dialog", { name: "Attention inbox" });
    await expectContentClearsBorder(inbox);
    await inbox.getByRole("option", { name: /Allow Factory Droid to perform/ }).click();
    await inbox.getByRole("button", { name: /Allow once/ }).click();
    await expect.poll(() => records(daemon.home).filter((entry) => entry.method === "answer").map((entry) => entry.result))
      .toEqual([{ selectedOption: "proceed_once" }]);
    await page.keyboard.press("Escape");
    await expect(rail.getByText("Output received", { exact: true })).toBeVisible();
    await expect(page.getByText("Droid is checking the workspace. The command returned output.", { exact: true })).toBeVisible();
    await expect(rail.getByText("Failed (exit code 7)", { exact: true })).toHaveCount(0);
    await captureActivity(page, "01-live-output");
    writeFileSync(join(daemon.home, "factory-release-result"), "");
    const final = page.getByText("Droid checked the assigned workspace.", { exact: true });
    await expect(final).toBeVisible();
    await expect(final).toHaveCount(1);
    await expect(partial).toHaveCount(0);
    await expect(rail.getByText("Failed (exit code 7)", { exact: true })).toBeVisible();
    await expect(page.locator(".transcript-log").getByText("Failed (exit code 7)", { exact: true })).toBeVisible();
    await expect(page.getByText("fixture raw tool output")).toHaveCount(0);
    await captureActivity(page, "02-confirmed-tool-failure");

    const interrupted = await post(daemon.baseURL, `/api/sessions/${session.id}/send`, { text: "request fixture approval before restart" });
    expect(interrupted.ok, await interrupted.text()).toBe(true);
    await expect.poll(async () => (await sessionForTask())?.paneDialog?.requestId).not.toBeUndefined();
    const interruptedId = (await sessionForTask())!.paneDialog!.requestId;
    await daemon.shutdown();
    expect(alive(launch.pid!)).toBe(false);
    expect(existsSync(launch.home!)).toBe(true);
    await daemon.restart();
    await expect.poll(sessionForTask).toMatchObject({ agentSessionId: session.agentSessionId, state: "idle", paneDialog: null });
    expect(records(daemon.home).filter((entry) => entry.method === "droid.add_user_message")).toHaveLength(2);
    expect(records(daemon.home).filter((entry) => entry.method === "droid.request_permission")).toHaveLength(2);
    const resumed = records(daemon.home).find((entry) => entry.method === "droid.load_session")!;
    expect(resumed.params?.sessionId).toBe(session.agentSessionId);
    expect(resumed.home).toBe(launch.home);
    expect(resumed.params?.mcpServers).toHaveLength(1);
    expect(resumed.params?.mcpServers?.[0]).toMatchObject({ name: "mission-control", env: {
      MISSION_SESSION_ID: session.id, MISSION_MCP_ALLOWED_CALLS: "report_status,report_blocker,clear_blocker", FACTORY_API_KEY: "",
    } });

    const sent = await post(daemon.baseURL, `/api/sessions/${session.id}/send`, { text: "request fixture approval again" });
    expect(sent.ok, await sent.text()).toBe(true);
    await expect.poll(async () => (await sessionForTask())?.paneDialog?.requestId).not.toBeUndefined();
    const stale = await post(daemon.baseURL, `/api/sessions/${session.id}/select-option`, {
      requestId: interruptedId, number: 1, label: "Allow once",
    });
    expect(stale.status).toBe(409);
    expect(records(daemon.home).filter((entry) => entry.method === "answer")).toHaveLength(1);
    const stopped = await post(daemon.baseURL, `/api/sessions/${session.id}/kill`, {});
    expect(stopped.ok, await stopped.text()).toBe(true);
    await expect.poll(sessionForTask, { timeout: 20_000 }).toBeUndefined();
    expect(alive(resumed.pid!)).toBe(false);
    expect(existsSync(resumed.home!)).toBe(true);
  });
});
