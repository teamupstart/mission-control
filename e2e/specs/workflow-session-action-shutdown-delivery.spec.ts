import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Locator, Page } from "@playwright/test";

import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { recordsIn } from "../fixtures/records.ts";

/** A session action whose instruction is mid-send (`E2E_HOLD_PI_ACCEPTANCE` holds Pi's acceptance)
 * when the daemon restarts, or when the operator interrupts it with the daemon still running. */

test.use({ daemonEnv: { MISSION_PI_EXTENSION: resolve("dist/pi-integration/extension.js") } });

const EVIDENCE = artifactsDir("workflow-session-action-shutdown-delivery");

async function shoot(target: Page | Locator, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await target.screenshot({ path: `${EVIDENCE}${name}.png` });
  console.log(`CAPTURED e2e/.artifacts/workflow-session-action-shutdown-delivery/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

interface RunDetail {
  run: { status: string; currentPhase: string; recovery?: { operations: string[] } };
  deliveries: Array<{ kind: string; state: string; error: string | null }>;
  events: Array<{ kind: string }>;
}

const detail = (daemon: DaemonHandle, runId: string): Promise<RunDetail> =>
  api<RunDetail>(daemon, `/api/workflow-runs/${runId}`);

const actionDeliveries = (current: RunDetail) => current.deliveries.filter((d) => d.kind === "session_action");

/** One line per distinct run state, so a failure shows where the run stopped and what it offered. */
function stateLog(label: string) {
  let last = "";
  return (current: RunDetail): void => {
    const packet = actionDeliveries(current).map((d) => (d.error ? `${d.state}:${d.error}` : d.state)).join(",");
    const line = `${current.run.status}/${current.run.currentPhase}`
      + ` recovery=${current.run.recovery?.operations.join(",") ?? "-"} packet=${packet}`;
    if (line !== last) console.log(`${label} ${(last = line)}`);
  };
}

/** A live action whose instruction is mid-send: claimed by the daemon, not yet accepted by Pi. */
async function actionMidSend(daemon: DaemonHandle) {
  await api(daemon, "/api/workflows/config", { liveEnabled: true, repoAllowlist: [daemon.repo] }, "PUT");
  await api(daemon, "/api/setup/install", { id: "pi-integration" });
  await api(daemon, "/api/harnesses/config", { sessionRuntime: { pi: "sdk" } }, "PUT");
  const task = await api<{ id: string }>(daemon, "/api/tasks", {
    repoRoot: daemon.repo, title: "Hold a Pi session mid-send", intent: "Inspect the fixture",
    kind: "chat", agent: "pi", model: "amazon-bedrock/deepseek.v3.2", runtime: "sdk", workflowId: null,
  });
  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string; runtime: string; task?: { id: string } }>>(daemon, "/api/sessions");
    const session = sessions.find((s) => s.task?.id === task.id && s.runtime === "sdk");
    sessionId = session?.id ?? "";
    return session?.state ?? "";
  }, { message: "the managed Pi session should settle idle", timeout: 60_000 }).toBe("idle");

  const action = await api<{ id: string }>(daemon, "/api/session-actions", {
    name: "Tidy mid-send",
    description: "Run the tidy pass",
    promptMarkdown: "# Tidy\n\nRun the tidy pass. E2E_HOLD_PI_ACCEPTANCE\n",
    completion: { kind: "session_turn" },
  });
  const workflow = await api<{ workflow: { id: string } }>(daemon, "/api/workflows", {
    name: "E2E action interrupted mid-send",
    draft: {
      nodes: [
        { id: "session-node", kind: "session", position: { x: 0, y: 0 } },
        { id: "action-node", kind: "session_action", sessionActionId: action.id, position: { x: 240, y: 0 } },
        { id: "end-node", kind: "end", outcome: "Approved", position: { x: 480, y: 0 } },
      ],
      edges: [
        { id: "e-submit", source: "session-node", sourcePort: "submitted", target: "action-node", targetPort: "activate" },
        { id: "e-complete", source: "action-node", sourcePort: "complete", target: "end-node", targetPort: "terminal" },
      ],
    },
  });
  const published = await api<{ version: { id: string } }>(
    daemon, `/api/workflows/${workflow.workflow.id}/publish`, { expectedDraftRevision: 1 },
  );
  const binding = await api<{ id: string }>(daemon, "/api/workflow-bindings", {
    workflowVersionId: published.version.id, sessionId, deliveryMode: "live", triggerMode: "manual",
  });
  const submitted = await api<{ run: { id: string } }>(
    daemon, `/api/workflow-bindings/${binding.id}/submit`, { requestId: "e2e-action-mid-send" },
  );
  const runId = submitted.run.id;
  const piRecords = (name: string) => recordsIn(join(daemon.recordDir, "pi-sdk"), (file) => file.startsWith(`${name}-`));
  await expect.poll(async () => {
    const current = await detail(daemon, runId);
    return `${actionDeliveries(current).map((d) => d.state).join(",")}/${piRecords("acceptance-held").length}`;
  }, { message: "the action's instruction should be in flight", timeout: 60_000 }).toBe("sending/1");
  return { runId, sessionId, piRecords };
}

test("a restart while an action's instruction is being sent resumes the run and sends it exactly once", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);
  const { runId, piRecords } = await actionMidSend(daemon);

  await daemon.shutdown();
  await daemon.restart();

  // No operator action: the restarted daemon sends the interrupted instruction itself.
  const log = stateLog("AFTER RESTART");
  await expect.poll(async () => {
    const current = await detail(daemon, runId);
    log(current);
    return actionDeliveries(current).map((d) => d.state).join(",");
  }, { message: "the restarted daemon should deliver the interrupted instruction", timeout: 45_000 }).toBe("delivered");
  await expect.poll(async () => (await detail(daemon, runId)).run.status, {
    message: "the action's turn should finish the run", timeout: 60_000,
  }).toBe("completed");

  const after = await detail(daemon, runId);
  const kinds = after.events.map((event) => event.kind);
  expect(kinds).toContain("delivery_interrupted");
  expect(kinds).not.toContain("delivery_refused");
  expect(kinds).not.toContain("session_action_blocked");
  // One packet, accepted by the agent exactly once across the restart.
  expect(actionDeliveries(after)).toHaveLength(1);
  expect(piRecords("acceptance-granted")).toHaveLength(1);

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  await expect(header).toBeVisible();
  await expect(header.getByText("Blocked", { exact: true })).toHaveCount(0);
  await expect(header.getByText("Completed", { exact: true })).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await shoot(header, "01-resumed-after-restart");
});

test("an action whose instruction was refused is sent again from the run page, once, without a round", async ({
  dashboard,
  daemon,
}) => {
  test.setTimeout(180_000);
  const { runId, sessionId, piRecords } = await actionMidSend(daemon);

  // A refusal with the daemon still running: the operator interrupts Pi before it accepts.
  await api(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/interrupt`, {});
  const log = stateLog("AFTER REFUSAL");
  await expect.poll(async () => {
    const current = await detail(daemon, runId);
    log(current);
    return `${current.run.status}/${actionDeliveries(current).map((d) => d.state).join(",")}`;
  }, { message: "the interrupted instruction should be refused", timeout: 30_000 }).toBe("blocked/refused");

  await dashboard.goto(`${daemon.baseURL}/#/runs/${runId}`);
  const header = dashboard.locator("header.wf-run-head");
  const send = header.getByRole("button", { name: "Send the action again" });
  await expect(send).toBeVisible();
  await expect(header.getByText(/refused before it reached the session/).first()).toBeVisible();
  await expect(header.getByRole("button", { name: "Cancel run" })).toBeVisible();
  await dashboard.mouse.move(0, 0);
  await shoot(header, "02-refused-offers-send-again");

  await send.click();
  await expect.poll(async () => (await detail(daemon, runId)).run.status, {
    message: "the re-sent action's turn should finish the run", timeout: 60_000,
  }).toBe("completed");
  const after = await detail(daemon, runId);
  expect(after.events.map((event) => event.kind)).toContain("session_action_redelivery_armed");
  expect(actionDeliveries(after).map((d) => d.state)).toEqual(["delivered"]);
  expect(piRecords("acceptance-granted")).toHaveLength(1);
  await expect(header.getByText("Completed", { exact: true })).toBeVisible();
  await expect(send).toHaveCount(0);
  await dashboard.mouse.move(0, 0);
  await shoot(header, "03-sent-again-and-completed");
});
