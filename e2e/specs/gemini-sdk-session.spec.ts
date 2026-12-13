import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { test, expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { recordsIn } from "../fixtures/records.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

/**
 * A Gemini session on the Antigravity CLI, end to end: dispatched on `agy acp` with no terminal
 * pane, its streamed turn and tool permission reaching the dashboard, the permission answered
 * from the Attention Inbox, a running turn interrupted, plan and auto modes switched from the
 * header (with the auto-approved marker), the model changed from the model chip, its tokens
 * recorded, a Work Queue item delivered and finished, the conversation resumed after a daemon
 * restart, and a signed-out agy refused with the sign-in step.
 *
 * The agent is `e2e/fixtures/fake-agy.mjs acp`, a scripted Agent Client Protocol server shaped
 * like the frames recorded against agy 1.5.28 - no model tokens, no Google API, and no read of
 * the operator's `~/.gemini` (the daemon's home is a disposable fixture).
 */

test.use({ viewport: { width: 1400, height: 900 }, daemonEnv: { MISSION_POLL_MS: "100" } });

const EVIDENCE = artifactsDir("gemini-sdk-session");

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

const flagToggle = (page: Page) => page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });

/** Every ACP request the fake received for one method, oldest first. */
function acp<T = Record<string, unknown>>(daemon: DaemonHandle, method: string): T[] {
  const prefix = `${method.replace(/\//g, "_")}-`;
  return recordsIn<{ params: T }>(join(daemon.recordDir, "agy-acp"), (file) => file.startsWith(prefix)).map((r) => r.params);
}

async function sessions(daemon: DaemonHandle): Promise<Session[]> {
  return (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Session[];
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

async function enableAndDispatch(page: Page, daemon: DaemonHandle, intent: string, model?: string): Promise<{ task: Task; session: Session }> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await flagToggle(page).click();
  await expect(flagToggle(page)).toHaveAccessibleName("Gemini via Antigravity CLI: on");

  // Gemini has one runtime: agy acp, driven in process.
  const config = (await (await fetch(`${daemon.baseURL}/api/harnesses/config`)).json()) as {
    sessionRuntime: Record<string, string>;
  };
  expect(config.sessionRuntime.gemini).toBe("sdk");

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  if (model) await dialog.getByRole("combobox", { name: /^Model/ }).selectOption(model);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expectContentClearsBorder(dialog);
  const created = page.waitForResponse((r) => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok(), await response.text()).toBe(true);
  const task = (await response.json()) as Task;
  await expect(dialog).toBeHidden();

  let session: Session | undefined;
  await expect
    .poll(async () => {
      session = (await sessions(daemon)).find((s) => s.task?.id === task.id);
      return session?.agentSessionId ?? null;
    }, { timeout: 30_000 })
    .toBeTruthy();
  return { task, session: session! };
}

test("a Gemini session on agy acp streams, asks in the inbox, stops, switches mode and model, records tokens and queues work", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  // Keep this focused on queue delivery, without the one-minute human composer lease that
  // typing below would take. The composer-presence spec covers that gate.
  await page.route("**/composer-activity", (route) => route.fulfill({ json: { ok: true } }));
  const { task, session } = await enableAndDispatch(page, daemon, "AGY_ASK add a notes file", "gemini-4-carbon-medium");

  // Embedded on `agy acp`: no pane, the ACP session id bound as the conversation, the model
  // picked at dispatch selected with `session/set_model`, and the dispatch's auto-mode posture
  // (accept edits) applied through `session/set_mode` rather than an argv flag.
  expect(session.runtime).toBe("sdk");
  expect(session.agent).toBe("gemini");
  const invocations = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "agy"), () => true);
  const acpLaunch = invocations.find((i) => i.argv[0] === "acp");
  expect(acpLaunch?.argv).toContain("--disable-telemetry");
  expect(acp(daemon, "session/new")).toHaveLength(1);
  expect(acp<{ modelId: string }>(daemon, "session/set_model").map((p) => p.modelId)).toContain("gemini-4-carbon-medium");
  expect(acp<{ modeId: string }>(daemon, "session/set_mode").map((p) => p.modeId)).toEqual(["accept-edits"]);
  const prompt = acp<{ prompt: Array<{ text: string }> }>(daemon, "session/prompt")[0]!;
  expect(prompt.prompt.at(-1)!.text).toContain(task.intent);

  // The permission agy asked reaches the Attention Inbox, with agy's allow and deny as Yes and No.
  const inbox = await openInbox(page);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const item = list.getByRole("option", { name: /Gemini wants to edit a file/ });
  await expect(item).toBeVisible();
  await item.click();
  const pane = inbox.getByRole("region", { name: "Selected item" });
  await expect(pane).toContainText("NOTES.md");
  await shoot(page, "permission-in-inbox");
  await expect(pane.getByRole("button", { name: "2 No" })).toBeVisible();
  await pane.getByRole("button", { name: "1 Yes" }).click();
  await expect
    .poll(() => acp<{ outcome: string }>(daemon, "permission_answer").map((a) => a.outcome))
    .toEqual(["allow"]);
  await page.keyboard.press("Escape");

  // The turn's reply, streamed and read back from agy's transcript, in the conversation.
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await row.click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("agy wrote NOTES.md after allow.")).toBeVisible();
  await expect(detail.locator("span.badge").first()).toHaveText("idle");
  await expect.poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.paneDialog ?? null).toBeNull();
  // The write agy made is in the Activity rail too, read from its transcript's `tool_calls`.
  const rail = detail.getByRole("region", { name: "Conversation rail" });
  await rail.getByRole("tab", { name: "Activity" }).click();
  await expect(rail.getByText("write_file", { exact: true })).toBeVisible();
  await expect(rail.getByText("NOTES.md", { exact: true })).toBeVisible();
  await expect(rail.getByText("No observed tool activity yet")).toBeHidden();
  await shoot(page, "streamed-reply");

  // Per-turn tokens reach the usage ledger: the session's cost summary counts them, and the
  // header shows the token chip, valued at the model's published Google rate.
  await expect
    .poll(async () => {
      const cost = (await sessions(daemon)).find((s) => s.id === session.id)?.cost ?? null;
      return cost ? cost.input + cost.cacheRead + cost.cacheWrite + cost.output : 0;
    }, { timeout: 15_000 })
    .toBeGreaterThan(0);
  await expect(detail.locator(".cost-chip").first()).toBeVisible();

  // A running turn stops on request: `session/cancel`, and the session is idle again.
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("Wait SLOWLY");
  await composer.press("Enter");
  await expect(detail.locator("span.badge").first()).toHaveText("working");
  const interrupted = await fetch(`${daemon.baseURL}/api/sessions/${session.id}/interrupt`, { method: "POST" });
  expect(interrupted.ok, await interrupted.text()).toBe(true);
  await expect.poll(() => acp(daemon, "session/cancel")).toHaveLength(1);
  await expect(detail.locator("span.badge").first()).toHaveText("idle");

  // Plan and auto modes from the header's permission-mode chip, each sent as `session/set_mode`.
  const head = detail.locator("header.detail-head");
  const pickMode = async (from: string, to: string) => {
    await head.getByRole("button", { name: from, exact: true }).click();
    const menu = page.getByRole("menu", { name: "Permission mode" });
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitemradio").filter({ hasText: new RegExp(`^${to}`, "i") }).first().click();
    await expect(head.getByRole("button", { name: to, exact: true })).toBeVisible();
  };
  await pickMode("accept edits", "plan");
  await expect.poll(() => acp<{ modeId: string }>(daemon, "session/set_mode").map((p) => p.modeId)).toEqual(["accept-edits", "plan"]);
  await pickMode("plan", "auto");
  await expect.poll(() => acp<{ modeId: string }>(daemon, "session/set_mode").map((p) => p.modeId)).toEqual(["accept-edits", "plan", "auto"]);

  // In auto mode agy runs a safe command without asking, and the card says it auto-approved it.
  await composer.fill("AGY_AUTO check the tree");
  await composer.press("Enter");
  await expect(detail.getByText("agy ran git status in auto mode.")).toBeVisible();
  // When the turn ends, the card's activity counts what ran without an ask.
  await expect
    .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.activity ?? null)
    .toBe("agy auto-approved 1 call: git status");
  expect(acp(daemon, "permission_answer")).toHaveLength(1);
  // While an auto-approved call is running, the conversation's live row marks it so.
  await composer.fill("AGY_AUTO_HOLD keep checking");
  await composer.press("Enter");
  await expect(detail.getByText(/^Auto-approved: /).first()).toBeVisible();
  await shoot(page, "auto-approved-marker");
  const stopped = await fetch(`${daemon.baseURL}/api/sessions/${session.id}/interrupt`, { method: "POST" });
  expect(stopped.ok, await stopped.text()).toBe(true);
  await expect(detail.locator("span.badge").first()).toHaveText("idle");
  expect(acp(daemon, "permission_answer")).toHaveLength(1);

  // A write that still asks in Auto mode shows ordinary tool activity after the operator approves.
  await composer.fill("AGY_ASK_HOLD edit the notes");
  await composer.press("Enter");
  const approvalInbox = await openInbox(page);
  await approvalInbox.getByRole("option", { name: /Gemini wants to edit a file/ }).click();
  await approvalInbox.getByRole("button", { name: "1 Yes" }).click();
  await page.keyboard.press("Escape");
  await expect(detail.getByText("Editing: File NOTES.md", { exact: true }).first()).toBeVisible();
  await expect(detail.getByText("Auto-approved: Editing: File NOTES.md", { exact: true })).toHaveCount(0);
  await shoot(page, "operator-approved-in-auto-mode");
  const stoppedAfterApproval = await fetch(`${daemon.baseURL}/api/sessions/${session.id}/interrupt`, { method: "POST" });
  expect(stoppedAfterApproval.ok, await stoppedAfterApproval.text()).toBe(true);
  await expect(detail.locator("span.badge").first()).toHaveText("idle");

  // The model chip lists agy's models and switches the running conversation.
  const chip = detail.getByRole("button", { name: /^Model:/ });
  await chip.click();
  const models = page.getByRole("menu", { name: "Session model" });
  await expect(models).toBeVisible();
  await shoot(page, "model-picker");
  await models.getByRole("menuitemradio").filter({ hasText: "Gemini 4 Hydrogen (Low)" }).first().click();
  await expect
    .poll(() => acp<{ modelId: string }>(daemon, "session/set_model").map((p) => p.modelId))
    .toContain("gemini-4-hydrogen-low");

  // Foreman Work Queue: eligible on the embedded runtime, and an item runs through to done.
  await detail.getByRole("tab", { name: "Work queue" }).click();
  const queueInput = page.getByPlaceholder(/Queue work for this session/);
  await expect(queueInput).toBeVisible();
  await queueInput.fill("Summarize the notes file");
  await queueInput.press("Enter");
  await expect(page.locator(".work-queue .wq-intent")).toHaveText("Summarize the notes file");
  const queue = (await (await fetch(`${daemon.baseURL}/api/sessions/${session.id}/queue`)).json()) as { items: Array<{ id: string }> };
  const write = async (path: string, body: unknown, method: "POST" | "PUT" = "POST") => {
    const response = await fetch(`${daemon.baseURL}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(response.ok, `${path}: ${await response.clone().text()}`).toBe(true);
    return response;
  };
  const itemPath = `/api/sessions/${session.id}/queue/${queue.items[0]!.id}`;
  await write(`/api/sessions/${session.id}/foreman-invite`, {});
  await write(`${itemPath}/state`, { state: "sending" }, "PUT");
  const delivery = await write(`/api/sessions/${session.id}/inject`, { text: "Summarize the notes file", origin: "foreman" });
  expect((await delivery.json()).delivery).toBe("started");
  const acknowledged = await write(`${itemPath}/sent`, { baseSha: null, transcriptAnchor: 0 });
  expect((await acknowledged.json()).state).toBe("in_progress");
  await expect.poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.state).toBe("idle");
  await write(`${itemPath}/state`, { state: "verified" }, "PUT");
  await expect(detail.getByText("done", { exact: true })).toBeVisible();
  await shoot(page, "work-queue-done");

  await detail.getByRole("tab", { name: "Conversation", exact: true }).click();
  await expect(detail.getByText("agy answered: Summarize the notes file")).toBeVisible();

  // No terminal to hand off to: the footer's Continue in terminal and the conversation's
  // resume chooser are both disabled, rather than offering a click that cannot succeed.
  await expect(page.getByRole("button", { name: /terminal$/ })).toBeDisabled();
  // It is deferred to the migration's terminal phase, and the control says why.
  await expect(page.getByRole("button", { name: /terminal$/ }))
    .toHaveAccessibleDescription("Gemini (Antigravity) has no terminal runtime to continue this conversation in.");
  await expect(detail.locator(".conv-launch").getByRole("button", { name: /Gemini \(Antigravity\)/ })).toBeDisabled();
  await shoot(page, "no-terminal-handoff");
});

test("a Gemini session survives a daemon restart through session/resume", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  const { task, session } = await enableAndDispatch(page, daemon, "say hello before the restart", "gemini-4-carbon-medium");
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await row.click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("agy answered: say hello before the restart")).toBeVisible();
  await expect(detail.locator("span.badge").first()).toHaveText("idle");

  await daemon.shutdown();
  await daemon.restart();

  // The successor reopens the same agy conversation rather than starting a new one, and selects
  // the model again, since agy resets it on resume.
  await expect
    .poll(() => acp<{ sessionId: string }>(daemon, "session/resume").map((p) => p.sessionId), { timeout: 30_000 })
    .toEqual([session.agentSessionId]);
  expect(acp(daemon, "session/new")).toHaveLength(1);
  await expect
    .poll(() => acp<{ sessionId: string; modelId: string }>(daemon, "session/set_model").filter((p) => p.modelId === "gemini-4-carbon-medium").length)
    .toBeGreaterThanOrEqual(2);
  await expect
    .poll(async () => {
      const restored = (await sessions(daemon)).find((s) => s.task?.id === task.id);
      return restored ? { runtime: restored.runtime, agentSessionId: restored.agentSessionId, state: restored.state } : null;
    }, { timeout: 30_000 })
    .toEqual({ runtime: "sdk", agentSessionId: session.agentSessionId, state: "idle" });

  await page.reload();
  await row.click();
  await expect(detail.getByText("agy answered: say hello before the restart")).toBeVisible();
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("and after it");
  await composer.press("Enter");
  await expect(detail.getByText("agy answered: and after it")).toBeVisible();
  await shoot(page, "restored-after-restart");
});

test("a Gemini task hibernates and Resume reopens the same agy conversation", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  const { task, session } = await enableAndDispatch(page, daemon, "say hello before hibernating");
  await expect
    .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.state ?? null, { timeout: 30_000 })
    .toBe("idle");
  const layout = await fetch(`${daemon.baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout: "board" }),
  });
  expect(layout.ok).toBe(true);
  await page.reload();
  await expect(page.locator("main.board")).toBeVisible();

  // Hibernate from the card's pause menu: agy has no command-line resume, and needs none here.
  const card = page.locator(".tile").filter({ has: page.locator(".tile-name", { hasText: session.name }) });
  await card.getByRole("button", { name: "Pause controls: Running" }).click();
  const hibernate = page.getByRole("menu", { name: "Pause" }).getByRole("menuitem", { name: /^Hibernate/ });
  await expect(hibernate).toBeEnabled();
  await shoot(page, "hibernate-offered");
  await hibernate.click();

  const parked = page.getByRole("region", { name: "Hibernated tasks" })
    .getByRole("listitem", { name: `Hibernated task: ${session.name}` });
  await expect(parked).toBeVisible();
  await expect(card).toHaveCount(0, { timeout: 30_000 });
  const asleep = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json() as Task[]).find((t) => t.id === task.id)!;
  expect(asleep.status).toBe("hibernated");
  await shoot(page, "hibernated");

  // Resume starts a new agy process that reopens the saved conversation with `session/resume`.
  await parked.getByRole("button", { name: "Resume" }).click();
  await expect
    .poll(() => acp<{ sessionId: string }>(daemon, "session/resume").map((p) => p.sessionId), { timeout: 30_000 })
    .toEqual([session.agentSessionId]);
  expect(acp(daemon, "session/new")).toHaveLength(1);
  await expect
    .poll(async () => {
      const woken = (await sessions(daemon)).find((s) => s.task?.id === task.id);
      return woken ? { id: woken.id, agentSessionId: woken.agentSessionId, state: woken.state } : null;
    }, { timeout: 30_000 })
    .toEqual({ id: session.id, agentSessionId: session.agentSessionId, state: "idle" });
  await expect(card).toBeVisible();
  await shoot(page, "resumed-from-hibernation");
});

test("a signed-out agy refuses the dispatch with the Antigravity sign-in step", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ signedIn: false }));
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await flagToggle(page).click();
  await expect(flagToggle(page)).toHaveAccessibleName("Gemini via Antigravity CLI: on");

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await dialog.getByPlaceholder("What should this agent do?").fill("start while signed out");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expectContentClearsBorder(dialog);
  const created = page.waitForResponse((r) => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const task = (await (await created).json()) as Task;
  await expect(dialog).toBeHidden();

  // agy answered `session/new` with -32000 Authentication required: the task fails with agy's
  // own sign-in command, never "run gemini to sign in".
  const remedy = "Not signed in to Antigravity. Run `agy acp --login` in a terminal, then try again.";
  await expect
    .poll(async () => {
      const tasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[];
      return tasks.find((t) => t.id === task.id)?.error ?? "";
    }, { timeout: 30_000 })
    .toContain(remedy);
  const error = (((await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[]).find((t) => t.id === task.id))!.error!;
  expect(error).not.toMatch(/run gemini/i);
  await expect(page.getByText(remedy, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
  await shoot(page, "signed-out-remedy");
});
