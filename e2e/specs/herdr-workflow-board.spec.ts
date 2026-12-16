import { execFile, execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

import { panelMods } from "../../src/server/herdr-panels/mods.ts";
import { PANEL_MODS, SHARED } from "../../src/server/herdr-panels/names.ts";
import { daemonJson, loadPanel, settle, treeState } from "../../test/helpers/herdr-panels-harness.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * The Herdr app's workflow board against a real daemon. A Workflow's one reviewer is refused by its
 * provider's login (the fake reviewer's `E2E_INSPECTOR_REJECT_LOGIN`), so the run blocks on an
 * infrastructure error: the one failure a run rests on. The generated Sessions and Workflow mods are
 * then run with Herdr's modules stubbed and their HTTP going through real curl to this daemon, so
 * what is asserted is the daemon's view model, drawn by the code that ships, and the daemon's
 * answer to what the person pressed.
 */
test.use({ daemonEnv: { OPENAI_API_KEY: "fixture", ANTHROPIC_API_KEY: "fixture" } });

const run = promisify(execFile);
const execCommand = async (file: string, args: string[]) => {
  const { stdout, stderr } = await run(file, args);
  return { code: 0, stdout, stderr };
};

test("the workflow board shows a blocked run's errored step, and Rerun step retries that step", async ({ dashboard, daemon }) => {
  test.setTimeout(120_000);
  const api = dashboard.request;
  const post = async (path: string, data: unknown) => {
    const response = await api.post(daemon.baseURL + path, { data });
    expect(response.ok(), path + ": " + (await response.text())).toBe(true);
    return response.json();
  };
  for (const id of ["headless-mode", "persona-repository-access"]) {
    expect((await api.put(daemon.baseURL + "/api/feature-flags", { data: { kind: "flag", id, enabled: true } })).ok()).toBe(true);
  }

  // A worker with a committed file to review.
  await dashboard.getByRole("button", { name: "Dispatch" }).click();
  const dialog = dashboard.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill("Fix the login page.");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  let session: { id: string; cwd: string; task?: { id: string } } | undefined;
  await expect.poll(async () => {
    const sessions = await (await api.get(daemon.baseURL + "/api/sessions")).json();
    session = sessions.find((s: { state: string }) => s.state === "idle");
    return Boolean(session);
  }).toBe(true);
  const cwd = session!.cwd;
  writeFileSync(join(cwd, "login.txt"), "the login page\n");
  execFileSync("git", ["add", "login.txt"], { cwd });
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=test@example.invalid", "commit", "-m", "fixture"], { cwd });
  writeFileSync(join(cwd, "login.txt"), "the fixed login page\n");

  // One reviewer whose provider refuses its login, so the run blocks on an infrastructure error.
  const persona = await post("/api/personas", {
    name: "Login reviewer", guidanceMarkdown: "E2E_INSPECTOR_REJECT_LOGIN", repositoryAccess: "read", runner: "claude",
  });
  const { workflow } = await post("/api/workflows", {
    name: "Board review", draft: {
      nodes: [
        { id: "session", kind: "session", position: { x: 0, y: 0 } },
        { id: "review", kind: "persona", personaId: persona.id, position: { x: 200, y: 0 },
          executionOverride: { runner: "claude", model: "claude-sonnet-4-6" } },
        { id: "end", kind: "end", outcome: "Complete", position: { x: 400, y: 0 } },
      ],
      edges: [
        { id: "submitted", source: "session", sourcePort: "submitted", target: "review", targetPort: "activate" },
        { id: "pass", source: "review", sourcePort: "pass", target: "end", targetPort: "terminal" },
        { id: "fail", source: "review", sourcePort: "fail", target: "session", targetPort: "return_for_changes" },
      ],
    },
  });
  const { version } = await post("/api/workflows/" + workflow.id + "/publish", { expectedDraftRevision: 1 });
  const binding = await post("/api/workflow-bindings", { workflowVersionId: version.id, sessionId: session!.id, deliveryMode: "preview" });
  const { run: started } = await post("/api/workflow-bindings/" + binding.id + "/submit", { requestId: "board-review" });
  const detail = async () => (await api.get(daemon.baseURL + "/api/workflow-runs/" + started.id)).json();
  await expect.poll(async () => (await detail()).run.currentPhase, { timeout: 60_000 }).toBe("infrastructure_error");
  const errored = (await detail()).attempts.find((a: { nodeId: string; state: string }) => a.nodeId === "review" && a.state === "error");
  expect(errored).toBeTruthy();

  const daemonFile = daemonJson({ url: daemon.baseURL, tokenFile: join(daemon.home, "token") });
  const mod = (name: string) => panelMods().find((m) => m.name === name)!;

  // The Sessions row: the run's tree, with its errored reviewer, and a Board button for this run.
  const status = loadPanel(mod(PANEL_MODS.status), { execCommand, daemon: daemonFile, checking: true });
  const target = status.helpers.parseDaemon(daemonFile);
  const inbox = await status.helpers.daemonRead(target, "/dispatch/inbox?repo=%2A", 10_000);
  const liveSessions = await status.helpers.operatorCall(target, "GET", "/api/sessions", undefined, 10_000);
  expect(inbox.ok && liveSessions.ok).toBe(true);
  const tree = status.helpers.buildTree(inbox.value, liveSessions.value, null, daemon.baseURL + "/");
  const row = tree.groups.flatMap((g: { tasks: Array<{ id: string; runId: string | null }> }) => g.tasks).find((t: { runId: string | null }) => t.runId === started.id);
  expect(row, "the inbox names the run, so its row can open the board").toBeTruthy();
  const sessions = loadPanel(mod(PANEL_MODS.sessions), {
    execCommand, daemon: daemonFile, shared: new Map<string, unknown>([[SHARED.tree, treeState(tree)]]),
  });
  await settle();
  sessions.render();
  expect(sessions.texts()).toContain("Login reviewer");
  sessions.handlers.get("board-" + row!.id)!({}, sessions.cx);
  const split = sessions.ran.find(([name]) => name === "pane.split")!;
  expect(split[1]).toMatchObject({ direction: "right", mod: PANEL_MODS.workflow, props: { runId: started.id, taskId: row!.id } });

  // The board pane, opened with those props, reading this daemon.
  const board = loadPanel(mod(PANEL_MODS.workflow), {
    execCommand, daemon: daemonFile, props: split[1].props as Record<string, unknown>,
    panes: [{ pane: "p-board", terminal: null, mod: PANEL_MODS.workflow, tab: "tab", focused: true }],
  });
  await expect.poll(async () => {
    await settle();
    board.render();
    return board.texts().includes("Board review");
  }, { timeout: 15_000 }).toBe(true);
  const texts = board.texts();
  expect(texts.some((text) => text.startsWith("Blocked: "))).toBe(true);
  expect(texts).toContain("R1");
  expect(board.drawn).toContain("action-retry");

  // Choosing the errored reviewer shows why, and Rerun step retries exactly its attempt.
  board.handlers.get("line-board-0")!({}, board.cx);
  board.render();
  expect(board.drawn).toContain("rerun-step");
  board.handlers.get("rerun-step")!({}, board.cx);
  await expect.poll(async () => (await detail()).events
    .filter((e: { kind: string }) => e.kind === "manual_infrastructure_retry")
    .map((e: { payload: { nodeAttemptId: string } }) => e.payload.nodeAttemptId), { timeout: 15_000 })
    .toEqual([errored.id]);
  await expect.poll(() => board.notified.map((n) => n.title)).toContain("Rerunning the step");
  await expect.poll(async () => (await detail()).attempts.filter((a: { nodeId: string }) => a.nodeId === "review").length, { timeout: 30_000 })
    .toBeGreaterThan(1);
});
