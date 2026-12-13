import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { api, dispatch, intentRead, openIntentCards, setFlag, settled } from "../fixtures/intent.ts";

// Foreman's mismatch card (docs/plans/editable-intent, phase 4), behind the `editable-intent`
// preview. The real Foreman worker verifies a dispatched session whose objective carries
// `E2E_INTENT_STALE`: the fake verifier answers that the intent itself is out of date, and the fake
// draft call proposes a replacement. One inbox card appears with Foreman's reason, the gaps, the
// current intent and the draft. Keep sends the gaps to the session and Foreman asks no second time
// about that episode; Accept writes the operator's edited text, tagged "your click".

const OBJECTIVE = "E2E_INTENT_STALE ship the parser";
const DRAFT = "E2E_INTENT_STALE build the lexer instead of the parser";
const REASON = "The operator asked for the lexer after the intent was written.";
// The gap is Markdown (`Lexer` is inline code): the card renders it, rather than printing backticks.
const GAP = "src/lexer.ts: No Lexer exists yet";
const HELD = "prompted wrap-up held - The parser is built, but the operator now wants the lexer";
test.use({ daemonEnv: { MISSION_GOAL_POLL_MS: "20", MISSION_GOAL_REFRESH_MS: "20" } });

interface LiveSession {
  id: string;
  agent: string;
  agentSessionId: string | null;
  cwd: string;
  repoRoot: string | null;
  state: string;
  pendingTurns: unknown[];
  workCycle: { generation: number; active: boolean; completedAt: number | null } | null;
}

async function live(daemon: DaemonHandle, sessionId: string): Promise<LiveSession> {
  return (await api<LiveSession[]>(daemon, "/api/sessions")).find((item) => item.id === sessionId)!;
}

/** A change for the verifier to judge (an empty diff retires without one), then a settled turn boundary. */
async function finishTurn(daemon: DaemonHandle, sessionId: string, line: string): Promise<LiveSession> {
  await settled(daemon, sessionId);
  const session = await live(daemon, sessionId);
  const tracked = execFileSync("git", ["-C", session.cwd, "ls-files"], { encoding: "utf8" }).split("\n")[0]!;
  appendFileSync(join(session.cwd, tracked), `\n${line}\n`);
  const before = session.workCycle?.generation ?? 0;
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const hook = await fetch(`${daemon.baseURL}/hooks/Stop`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token },
    body: JSON.stringify({ agent: session.agent, sessionId: session.agentSessionId, cwd: session.cwd, env: {} }),
  });
  expect(hook.status, await hook.clone().text()).toBe(204);
  await expect.poll(async () => {
    const cycle = (await live(daemon, sessionId)).workCycle;
    return Boolean(cycle && !cycle.active && cycle.completedAt !== null && cycle.generation >= Math.max(before, 1));
  }, { message: "the session should have a completed work cycle" }).toBe(true);
  return live(daemon, sessionId);
}

/** Foreman on, prompted wrap-up only, allowed to act in this repository; then the worker itself. */
async function startForeman(daemon: DaemonHandle, session: LiveSession): Promise<void> {
  const config = await fetch(`${daemon.baseURL}/api/foreman/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true, mode: "live", repoAllowlist: [session.repoRoot ?? session.cwd], wrapup: "ask", wrapupTriggers: ["prompted"],
    }),
  });
  expect(config.ok, await config.clone().text()).toBe(true);
  await daemon.startForeman();
}

/** Every intent card Foreman filed for this session, open or answered, read from the daemon's database. */
function foremanCards(daemon: DaemonHandle, sessionId: string): number {
  return (withDaemonDb(daemon, (db) => db.prepare(
    "SELECT COUNT(*) AS n FROM intent_proposals WHERE session_id = ? AND source = 'foreman'").get(sessionId)) as { n: number }).n;
}

/** Wait for Foreman's card, then open it from the session's Intent tab banner. */
async function openForemanCard(dashboard: Page, daemon: DaemonHandle, sessionId: string, logStart: number) {
  try {
    await expect.poll(async () => (await intentRead(daemon, sessionId)).proposal?.source ?? null,
      { message: "Foreman should file one intent card", timeout: 90_000 }).toBe("foreman");
  } catch (caught) {
    console.log(`DAEMON LOG TAIL:\n${daemon.readLog().slice(logStart).split("\n").slice(-80).join("\n")}`);
    throw caught;
  }
  expect(await openIntentCards(daemon, sessionId)).toBe(1);
  expect((await intentRead(daemon, sessionId)).goal.objective).toBe(OBJECTIVE);

  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  const detail = dashboard.locator(".console-detail");
  const intentTab = detail.getByRole("tablist", { name: "Session detail" }).getByRole("tab").nth(1);
  await expect(intentTab.locator(".detail-pip")).toHaveText("1");
  await intentTab.click();
  const banner = detail.getByRole("status").filter({ hasText: "A proposed change to this intent is waiting for you" });
  await expect(banner).toContainText("Foreman found the work and the intent do not match.");
  await banner.getByRole("button", { name: "Open the intent card" }).click();
  const modal = dashboard.getByRole("dialog", { name: "Review request" });
  await expect(modal).toBeVisible();
  await expect(modal.getByRole("heading", { name: "Foreman thinks this session's intent is out of date" })).toBeVisible();
  await modal.getByText("Advanced", { exact: true }).click();
  return { modal, detail, intentTab };
}

test("Foreman's mismatch card shows its reason, gaps and draft; Keep sends the gaps and Foreman does not ask again", async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  await setFlag(dashboard, daemon, "editable-intent", true);
  await setFlag(dashboard, daemon, "inbox-title-bar", false);
  const sessionId = await dispatch(dashboard, daemon, OBJECTIVE);
  const session = await finishTurn(daemon, sessionId, "the parser");
  const logStart = daemon.readLog().length;
  await startForeman(daemon, session);

  const { modal } = await openForemanCard(dashboard, daemon, sessionId, logStart);
  await expect(modal.getByText("Foreman's reason", { exact: true })).toBeVisible();
  await expect(modal.getByRole("group", { name: "Foreman's reason" })).toContainText(REASON);
  const gaps = modal.getByRole("group", { name: "Gaps Foreman found" });
  await expect(gaps.getByRole("listitem")).toHaveText([GAP]);
  await expect(gaps.locator("code")).toHaveText("Lexer");
  await expect(modal.getByRole("group", { name: "Current intent" })).toContainText(OBJECTIVE);
  await expect(modal.getByLabel("Proposed intent")).toHaveValue(DRAFT);
  await expect(modal.getByLabel("Stop asking about intent changes for this task")).toHaveCount(0);
  await expect(modal.getByRole("button", { name: "Keep current intent" })).toHaveCount(0);
  await expectContentClearsBorder(modal);
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("intent-foreman-mismatch");
    mkdirSync(dir, { recursive: true });
    await dashboard.mouse.move(0, 0);
    await modal.screenshot({ path: `${dir}foreman-card.png` });
  }

  await modal.getByRole("button", { name: "Keep intent and send the gaps to the session" }).click();
  await expect(modal).toBeHidden();
  expect(await openIntentCards(daemon, sessionId)).toBe(0);
  const kept = await intentRead(daemon, sessionId);
  expect(kept.goal.objective).toBe(OBJECTIVE);
  expect(kept.goal.objectiveVersion).toBe(1);

  // The session is sent the gaps once, as an intent notice from Mission Control.
  await expect.poll(async () => {
    const transcript = await api<{ messages: Array<{ role: string; text: string }> }>(daemon, `/api/sessions/${sessionId}/transcript`);
    return transcript.messages.filter((m) => m.role === "user" && m.text.includes("Foreman found these gaps")).length;
  }, { message: "the gaps should reach the session once" }).toBe(1);

  // The session's next finished turn is verified again. The verifier still says the intent is out of
  // date, but the operator answered this episode: an ordinary hold, and no second card.
  const heldBefore = daemon.readLog().slice(logStart).split(HELD).length - 1;
  await finishTurn(daemon, sessionId, "more parser");
  await expect.poll(() => daemon.readLog().slice(logStart).split(HELD).length - 1,
    { message: "Foreman should verify the next turn as an ordinary hold", timeout: 90_000 }).toBeGreaterThan(heldBefore);
  expect(await openIntentCards(daemon, sessionId)).toBe(0);
  expect(foremanCards(daemon, sessionId)).toBe(1);
});

test("accepting Foreman's card with edited text writes a new version tagged your click", async ({ dashboard, daemon }) => {
  test.setTimeout(180_000);
  await setFlag(dashboard, daemon, "editable-intent", true);
  await setFlag(dashboard, daemon, "inbox-title-bar", false);
  const sessionId = await dispatch(dashboard, daemon, OBJECTIVE);
  const session = await finishTurn(daemon, sessionId, "the parser");
  const logStart = daemon.readLog().length;
  await startForeman(daemon, session);

  const { modal, detail, intentTab } = await openForemanCard(dashboard, daemon, sessionId, logStart);
  const edited = "Build the lexer and its tests instead of the parser";
  await modal.getByLabel("Proposed intent").fill(edited);
  await modal.getByRole("button", { name: "Approve change" }).click();
  await expect(modal).toBeHidden();
  await expect.poll(async () => (await intentRead(daemon, sessionId)).goal.objective).toBe(edited);

  await expect(intentTab.locator(".detail-pip")).toHaveCount(0);
  await intentTab.click();
  const intent = detail.getByRole("region", { name: "Intent" });
  await expect(intent.locator(".intent-doc-body")).toContainText(edited);
  await expect(intent.locator(".intent-version")).toHaveText("v2");
  const accepted = detail.getByRole("region", { name: "History" }).locator(".intent-change").first();
  await expect(accepted).toContainText("Proposal accepted");
  await expect(accepted).toContainText("your click");
});
