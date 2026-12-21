import type { Page } from "@playwright/test";
import { resolvedSessionIntent } from "../../src/shared/goal.ts";
import type { SessionGoal, SessionIntentGuard } from "../../src/shared/types.ts";
import { expect } from "./test.ts";
import type { DaemonHandle } from "./daemon.ts";
import { withDaemonDb } from "./daemon-db.ts";

/**
 * Shared steps for the editable-intent proposal specs (docs/plans/editable-intent, phase 2):
 * a dispatched fake session, its classifier driven by `E2E_INTENT_REPLACE`, and the reads the
 * specs poll. A dispatched SDK session is Foreman-invited by construction, so it is judged and a
 * `replace` opens an intent card rather than moving the intent.
 */

export interface IntentRead {
  goal: {
    objective: string | null;
    objectiveVersion: number;
    promptRevision: number;
    resolvedPromptRevision: number;
    relationship: string | null;
  };
  proposal: { reviewId: string; source: string; proposed: string } | null;
  stopAsking: { taskId: string | null; enabled: boolean };
}

export async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return (await response.json()) as T;
}

export async function setFlag(page: Page, daemon: DaemonHandle, id: string, enabled: boolean): Promise<void> {
  const response = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id, enabled },
  });
  expect(response.ok()).toBe(true);
}

/** Dispatch one agent from the modal, and wait for its opening instruction to become the intent. */
export async function dispatch(page: Page, daemon: DaemonHandle, objective: string): Promise<string> {
  const known = new Set((await api<Array<{ id: string }>>(daemon, "/api/sessions")).map((session) => session.id));
  await page.getByRole("button", { name: "Dispatch", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByPlaceholder("What should this agent do?").fill(objective);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  let sessionId = "";
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string }>>(daemon, "/api/sessions");
    const live = sessions.find((session) => session.state !== "exited" && !known.has(session.id));
    sessionId = live?.id ?? "";
    return live?.state ?? "";
  }, { message: "the dispatched session should settle" }).toBe("idle");
  await expect.poll(async () => (await intentRead(daemon, sessionId)).goal.objectiveVersion,
    { message: "the opening instruction should become the intent" }).toBe(1);
  return sessionId;
}

/**
 * Wait until the session's intent is resolved, and return the guard a request must echo back.
 *
 * `dispatch` returns once the opening instruction is the objective, but the prompt revision is
 * judged a moment later. Until then `resolvedSessionIntent` is null, and routes that take an
 * `expectedIntent` (a Foreman mismatch, a workflow completion) refuse the request with a 400.
 * Read the goal once right after `dispatch` and that window decides whether the spec passes.
 */
export async function resolvedIntent(daemon: DaemonHandle, sessionId: string): Promise<SessionIntentGuard> {
  let intent: SessionIntentGuard | null = null;
  await expect.poll(async () => {
    intent = resolvedSessionIntent(await api<SessionGoal>(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/goal`));
    return intent !== null;
  }, { message: "the session's intent should resolve" }).toBe(true);
  return intent!;
}

export function intentRead(daemon: DaemonHandle, sessionId: string): Promise<IntentRead> {
  return api<IntentRead>(daemon, `/api/sessions/${sessionId}/intent`);
}

/** Wait for every queued turn to finish, so the next step starts from a quiet session. */
export async function settled(daemon: DaemonHandle, sessionId: string): Promise<void> {
  await expect.poll(async () => {
    const sessions = await api<Array<{ id: string; state: string; pendingTurns: unknown[] }>>(daemon, "/api/sessions");
    const session = sessions.find((item) => item.id === sessionId)!;
    const row = withDaemonDb(daemon, (db) =>
      db.prepare("SELECT turn_in_progress FROM sdk_sessions WHERE id = ?").get(sessionId)) as { turn_in_progress: number };
    return session.state === "idle" && session.pendingTurns.length === 0 && row.turn_in_progress === 0;
  }, { message: "the session should finish its turns" }).toBe(true);
}

/** Send the session a message from its composer, and wait for its turn to finish. Leaves the Conversation tab open. */
export async function sendMessage(page: Page, daemon: DaemonHandle, sessionId: string, text: string): Promise<void> {
  // The composer lives on the Conversation tab.
  const detail = page.locator(".console-detail");
  await detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").first().click();
  const reply = detail.getByPlaceholder(/^Reply to this session/);
  await expect(reply).toBeEnabled();
  await reply.fill(text);
  await reply.press("Enter");
  await settled(daemon, sessionId);
}

/** Send the session a message, from its composer, that the fake classifier reads as a `replace`. Leaves the Conversation tab open. */
export async function sendReplace(page: Page, daemon: DaemonHandle, sessionId: string, objective: string): Promise<void> {
  await sendMessage(page, daemon, sessionId, `E2E_INTENT_REPLACE ${objective}`);
}

/** The pending intent cards the daemon holds for one session. */
export async function openIntentCards(daemon: DaemonHandle, sessionId: string): Promise<number> {
  const reviews = await api<Array<{ sessionId: string; status: string; decisions?: Array<{ id: string }> | null }>>(
    daemon, "/api/reviews");
  return reviews.filter((review) => review.sessionId === sessionId && review.status === "pending"
    && review.decisions?.[0]?.id === "decide-intent-proposal").length;
}
