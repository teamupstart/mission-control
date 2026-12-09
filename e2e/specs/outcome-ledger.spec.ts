import { mkdirSync } from "node:fs";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import { TaskOutcomePageSchema, TaskOutcomeResponseSchema } from "../../src/shared/outcome-ledger.ts";

/**
 * The Outcome ledger preview against a real daemon and the built dashboard: the operator turns
 * **Outcome ledger** on in Settings > Feature flags by its label, a fake chat task completes
 * through the public route, and its row reads back through `GET /api/outcomes` as a clean run
 * (`no-lesson` / `clean`). Before the flag is on the routes answer 404 and the completion
 * writes nothing. The agent is the suite's fake; no model tokens.
 */

const EVIDENCE = artifactsDir("outcome-ledger");

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** Dispatch a fake chat task and wait until its agent is idle, then complete it. */
async function completeChatTask(daemon: DaemonHandle, title: string): Promise<Task> {
  const task = await api<Task>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title, intent: `Talk through ${title}.`, kind: "chat",
    agent: "claude", runtime: "sdk", workflowId: null,
  });
  await expect.poll(async () => {
    const session = (await api<Session[]>(daemon, "/api/sessions")).find((candidate) => candidate.task?.id === task.id);
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return await api<Task>(daemon, `/api/tasks/${task.id}/complete`, { outcome: "Done" });
}

test("turning Outcome ledger on records a clean completion as no-lesson, readable through /api/outcomes", async ({ dashboard: page, daemon }) => {
  // Off by default: the routes answer as if the feature did not exist, and a completion writes nothing.
  const disabled = await page.request.get(`${daemon.baseURL}/api/outcomes`);
  expect(disabled.status()).toBe(404);
  expect(await disabled.json()).toEqual({ error: "This feature is disabled.", feature: "outcome-ledger" });
  const before = await completeChatTask(daemon, "Before the ledger");
  expect(before.status).toBe("done");

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flags = page.getByRole("region", { name: "Feature flags", exact: true });
  await flags.getByRole("textbox", { name: "Filter feature flags" }).fill("outcome");
  const row = flags.getByRole("button", { name: /^Outcome ledger:/ });
  await expect(row).toHaveAttribute("aria-pressed", "false");
  await expect(flags.getByText("Record a learning outcome for every finished task, for headless mode and other harnesses to read.")).toBeVisible();
  await row.click();
  await expect(flags.getByRole("button", { name: "Outcome ledger: on" })).toHaveAttribute("aria-pressed", "true");
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(EVIDENCE, { recursive: true });
    await page.mouse.move(0, 0);
    await flags.screenshot({ path: `${EVIDENCE}flag-on.png` });
    console.log("CAPTURED e2e/.artifacts/outcome-ledger/flag-on.png");
  }

  const done = await completeChatTask(daemon, "After the ledger");
  expect(done.status).toBe("done");

  const listed = await page.request.get(`${daemon.baseURL}/api/outcomes`);
  expect(listed.status()).toBe(200);
  const page1 = TaskOutcomePageSchema.parse(await listed.json());
  // Only the completion recorded while the flag was on; nothing is backfilled.
  expect(page1.outcomes.map((outcome) => outcome.taskId)).toEqual([done.id]);
  expect(page1.nextCursor).toBeNull();
  const [outcome] = page1.outcomes;
  expect(outcome).toMatchObject({
    taskId: done.id,
    taskTitle: "After the ledger",
    taskKind: "chat",
    repoRoot: daemon.repo,
    completedAt: done.completedAt,
    outcome: "no-lesson",
    reason: "clean",
    retroReasons: [],
    origin: null,
    lessons: [],
  });
  expect(outcome!.sessionId).toBe(done.sessionId);

  const one = await page.request.get(`${daemon.baseURL}/api/outcomes/${outcome!.id}`);
  expect(TaskOutcomeResponseSchema.parse(await one.json()).outcome).toEqual(outcome);
  const clean = await page.request.get(`${daemon.baseURL}/api/outcomes?outcome=no-lesson&repo=${encodeURIComponent(daemon.repo)}`);
  expect(TaskOutcomePageSchema.parse(await clean.json()).outcomes.map((o) => o.id)).toEqual([outcome!.id]);
  const lessons = await page.request.get(`${daemon.baseURL}/api/lessons`);
  expect(await lessons.json()).toEqual({ lessons: [], nextCursor: null });
});
