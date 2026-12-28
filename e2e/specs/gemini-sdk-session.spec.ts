import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { test, expect, waitForSeededFlags } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { displayItemsShowing } from "../fixtures/display-items.ts";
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


/** Every ACP request the fake received for one method, oldest first. */
function acp<T = Record<string, unknown>>(daemon: DaemonHandle, method: string): T[] {
  const prefix = `${method.replace(/\//g, "_")}-`;
  return recordsIn<{ params: T }>(join(daemon.recordDir, "agy-acp"), (file) => file.startsWith(prefix)).map((r) => r.params);
}

async function sessions(daemon: DaemonHandle): Promise<Session[]> {
  return (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Session[];
}

test("an operator-only driver request is answered in the inbox and has no conversation controls", async ({
  dashboard: page, daemon,
}) => {
  // Exercise the shared display policy before Factory is registered. Supply just the policy
  // bit on a real fixture permission. The request id, route, answer and resolution are live.
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, config?: EventSourceInit) {
        super(url, config);
        if (String(url) !== "/events") return;
        this.addEventListener("message", (event) => {
          const message = JSON.parse(event.data);
          if (message.type !== "session_upsert" || message.session.paneDialog?.source !== "driver") return;
          message.session.paneDialog.operatorInboxOnly = true;
          Object.defineProperty(event, "data", { value: JSON.stringify(message) });
        });
      }
    };
  });
  // The dashboard fixture already opened /events. A hash change keeps that stream alive.
  await page.reload();
  // The stacked base uses the CLI fixture and the integrated stack uses agy.
  const { task, session } = await enableAndDispatch(page, daemon, "GEMINI_ASK AGY_ASK add a notes file");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  await expect(detail).toBeVisible();
  const inbox = await openInbox(page);
  await expectContentClearsBorder(inbox);
  await inbox.getByRole("option", { name: /Gemini(?: CLI)? wants to edit a file/ }).click();
  const pane = inbox.getByRole("region", { name: "Selected item" });
  await expect(pane).toContainText("NOTES.md");
  await expect(detail.locator(".pane-dialog")).toHaveCount(0);
  await expect(pane.locator(".pd-prompt")).toHaveCSS("white-space", "pre-wrap");
  await expect(pane).toContainText("answer here in the inbox");
  await pane.getByRole("button", { name: /^[23] No$/ }).click();
  await expect.poll(() => acp<{ outcome: string }>(daemon, "permission_answer").map((a) => a.outcome))
    .toEqual([expect.stringMatching(/^(cancel|deny)$/)]);
  await expect.poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.paneDialog).toBeNull();
  await expect(pane.getByText("NOTES.md")).toHaveCount(0);
});

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toAnswer = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toAnswer.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

async function enableAndDispatch(page: Page, daemon: DaemonHandle, intent: string, model?: string, effort?: string): Promise<{ task: Task; session: Session }> {
  // Gemini defaults on and has one runtime: agy acp, driven in process.
  const config = (await (await fetch(`${daemon.baseURL}/api/harnesses/config`)).json()) as {
    sessionRuntime: Record<string, string>;
  };
  expect(config.sessionRuntime.gemini).toBe("sdk");
  return dispatchGemini(page, daemon, intent, model, effort);
}

async function dispatchGemini(page: Page, daemon: DaemonHandle, intent: string, model?: string, effort?: string): Promise<{ task: Task; session: Session }> {
  // Opt into the conversation header mode picker so Gemini mode-switching tests can inspect and drive it.
  const uiRes = await page.request.put(`${daemon.baseURL}/api/ui/config`, {
    data: { hiddenDisplayItems: displayItemsShowing("detailMode") },
  });
  expect(uiRes.ok(), await uiRes.text()).toBe(true);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.reload();
  // The reload drops the fixture's own wait. The first snapshot moves this button sideways, so a
  // press that starts before it and ends after it is not a click.
  await expect(page.getByRole("button", { name: "Dispatch", exact: true })).toBeVisible();
  await waitForSeededFlags(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  if (model) await dialog.getByRole("combobox", { name: /^Model/ }).selectOption(model);
  if (effort) {
    const choices = dialog.getByRole("combobox", { name: /^Effort for dispatched/ });
    await expect(choices.locator('option[value="xhigh"]')).toHaveCount(1);
    await choices.selectOption(effort);
  }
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

/** Establish a distinct live mode before exercising a switch to Auto. */
async function dispatchGeminiInAcceptEdits(page: Page, daemon: DaemonHandle): Promise<{ task: Task; session: Session }> {
  const config = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, { data: { autoModeOnDispatch: false } });
  expect(config.ok(), await config.text()).toBe(true);
  const launched = await enableAndDispatch(page, daemon, "Check the workspace");
  const accepted = await page.request.post(`${daemon.baseURL}/api/sessions/${launched.session.id}/mode`, {
    data: { mode: "acceptEdits" },
  });
  expect(accepted.status()).toBe(200);
  expect(await accepted.json()).toEqual({ ok: true, mode: "acceptEdits" });
  return launched;
}

test("Gemini starts in Auto and auto-approves a routine command on the first dispatched turn", async ({
  dashboard: page,
  daemon,
}) => {
  const { task } = await enableAndDispatch(page, daemon, "AGY_AUTO check the tree on turn one");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByRole("button", { name: "auto", exact: true })).toBeVisible();
  await expect(detail.getByText("agy ran git status in auto mode.", { exact: true })).toBeVisible();
  expect(acp<{ modeId: string }>(daemon, "session/set_mode").map((p) => p.modeId)).toEqual(["auto"]);
  expect(acp(daemon, "session/prompt")).toHaveLength(1);
  await shoot(page, "auto-on-first-turn");
});

test("Gemini shows the Auto refusal in Default and clears it after switching to Plan", async ({
  dashboard: page,
  daemon,
}) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ rejectAutoMode: true }));
  const { task } = await enableAndDispatch(page, daemon, "AGY_AUTO check the tree after a mode refusal");
  await page.getByRole("navigation", { name: "Sessions" }).getByRole("button", { name: task.title }).click();
  const detail = page.locator(".console-detail");
  const notice = detail.getByRole("status").filter({
    hasText: "agy kept Default approvals instead of Auto: Auto approvals are unavailable for this workspace.",
  });
  expect(acp<{ modeId: string }>(daemon, "session/set_mode").map((p) => p.modeId)).toEqual(["auto"]);

  const inbox = await openInbox(page);
  await inbox.getByRole("option", { name: /Gemini wants to run a command/ }).click();
  await expect(notice).toHaveCount(0);
  await inbox.getByRole("button", { name: "1 Yes" }).click();
  await page.keyboard.press("Escape");

  await expect(detail.getByText("agy ran git status in default mode.", { exact: true })).toBeVisible();
  await expect(notice).toBeVisible();
  await expect(detail.getByRole("button", { name: "manual", exact: true })).toBeVisible();
  expect(acp(daemon, "session/prompt")).toHaveLength(1);
  await shoot(page, "auto-refusal-on-first-turn");

  await detail.getByRole("button", { name: "manual", exact: true }).click();
  await page.getByRole("menu", { name: "Permission mode" }).getByRole("menuitemradio", { name: /^plan\b/i }).click();
  await expect(detail.getByRole("button", { name: "plan", exact: true })).toBeVisible();
  await expect(notice).toHaveCount(0);
  expect(acp<{ modeId: string }>(daemon, "session/set_mode").map((p) => p.modeId)).toEqual(["auto", "plan"]);
  await shoot(page, "auto-refusal-notice-cleared");
});

test("Gemini keeps the harness's starting approvals when Auto mode on dispatch is off", async ({
  dashboard: page,
  daemon,
}) => {
  await page.goto(`${daemon.baseURL}/#/settings/harnesses`);
  const setting = page.getByRole("checkbox", { name: /Start every dispatched .* with its harness's declared auto-mode posture/ });
  const saved = page.waitForResponse((r) => r.url().endsWith("/api/harnesses/config") && r.request().method() === "PUT");
  await setting.uncheck();
  expect(await (await saved).json()).toMatchObject({ autoModeOnDispatch: false });
  await expect(setting).not.toBeChecked();

  const { task } = await dispatchGemini(page, daemon, "AGY_AUTO check the tree with default approvals");
  const inbox = await openInbox(page);
  await inbox.getByRole("option", { name: /Gemini wants to run a command/ }).click();
  await expect(inbox.getByRole("region", { name: "Selected item" })).toContainText("git status");
  await inbox.getByRole("button", { name: "2 No" }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  await expect(page.locator(".console-detail").getByText("agy did not run git status.", { exact: true })).toBeVisible();
  expect(acp(daemon, "session/set_mode")).toHaveLength(0);
});

test("a Gemini session on agy acp streams, asks in the inbox, stops, switches mode and model, records tokens and queues work", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  // Keep this focused on queue delivery, without the one-minute human composer lease that
  // typing below would take. The composer-presence spec covers that gate.
  await page.route("**/composer-activity", (route) => route.fulfill({ json: { ok: true } }));
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ modeConfig: true }));
  const { task, session } = await enableAndDispatch(page, daemon, "AGY_ASK add a notes file", "gemini-4-carbon");

  // Embedded on `agy acp`: no pane, the ACP session id bound as the conversation, the model
  // picked at dispatch selected with `session/set_model`, and Auto confirmed in the
  // advertised ACP mode option's response.
  expect(session.runtime).toBe("sdk");
  expect(session.agent).toBe("gemini");
  const invocations = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "agy"), () => true);
  const acpLaunch = invocations.find((i) => i.argv[0] === "acp");
  expect(acpLaunch?.argv).toContain("--disable-telemetry");
  expect(acp(daemon, "session/new")).toHaveLength(1);
  expect(acp<{ modelId: string }>(daemon, "session/set_model").map((p) => p.modelId)).toContain("gemini-4-carbon");
  const modeWrites = () => acp<{ configId: string; value: string }>(daemon, "session/set_config_option")
    .filter(p => p.configId === "mode").map(p => p.value);
  expect(modeWrites()).toEqual(["auto"]);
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
  // header shows the token chip for the signed-in plan.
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

  // Plan and Auto from the header's permission-mode chip, confirmed by their own replies.
  const head = detail.locator("header.detail-head");
  const pickMode = async (from: string, to: string) => {
    await head.getByRole("button", { name: from, exact: true }).click();
    const menu = page.getByRole("menu", { name: "Permission mode" });
    await expect(menu).toBeVisible();
    await menu.getByRole("menuitemradio").filter({ hasText: new RegExp(`^${to}`, "i") }).first().click();
    await expect(head.getByRole("button", { name: to, exact: true })).toBeVisible();
  };
  await pickMode("auto", "plan");
  await expect.poll(modeWrites).toEqual(["auto", "plan"]);
  await pickMode("plan", "auto");
  await expect.poll(modeWrites).toEqual(["auto", "plan", "auto"]);
  expect(acp(daemon, "session/set_mode")).toHaveLength(0);

  // In auto mode agy runs a safe command without asking, and the card says it auto-approved it.
  await composer.fill("AGY_AUTO check the tree");
  await composer.press("Enter");
  await expect(detail.getByText("agy ran git status in auto mode.")).toBeVisible();
  // When the turn ends, the card's activity counts what ran without an ask.
  await expect
    .poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.activity ?? null)
    .toBe("agy auto-approved 1 call: git status");
  expect(acp(daemon, "permission_answer")).toHaveLength(1);
  // The first tool update can precede a permission request. Wait for the outcome before
  // inferring that Antigravity ran the command without review.
  await composer.fill("AGY_AUTO_HOLD keep checking");
  await composer.press("Enter");
  await expect(detail.getByText("Running: git status", { exact: true }).first()).toBeVisible();
  await expect(detail.getByText(/^Auto-approved: /)).toHaveCount(0);
  const stopped = await fetch(`${daemon.baseURL}/api/sessions/${session.id}/interrupt`, { method: "POST" });
  expect(stopped.ok, await stopped.text()).toBe(true);
  await expect(detail.locator("span.badge").first()).toHaveText("idle");
  expect(acp(daemon, "permission_answer")).toHaveLength(1);

  // The matching rule from the tool update survives a generic request reason and an oversized command title.
  await composer.fill("AGY_AUTO_REVIEW check the tree");
  await composer.press("Enter");
  const reviewInbox = await openInbox(page);
  await reviewInbox.getByRole("option", { name: /Gemini wants to run a command/ }).click();
  const review = reviewInbox.getByRole("region", { name: "Selected item" });
  await expect(review).toContainText("Antigravity Auto escalated this request for manual review");
  await expect(review).toContainText("permission rule command(git status)");
  await expect(review).toContainText("git status # scratch argument");
  await expect(review.getByRole("button", { name: "1 Yes" })).toBeVisible();
  expect(acp(daemon, "permission_answer")).toHaveLength(1);
  await shoot(page, "auto-escalation-in-inbox");
  await review.getByRole("button", { name: "2 No" }).click();
  await expect.poll(() => acp<{ outcome: string }>(daemon, "permission_answer").map(a => a.outcome)).toEqual(["allow", "deny"]);
  await page.keyboard.press("Escape");
  await expect(head.getByRole("button", { name: "auto", exact: true })).toBeVisible();
  await expect(detail.getByText("agy did not run git status.")).toBeVisible();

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
  await models.getByRole("menuitemradio").filter({ hasText: "Gemini 4 Hydrogen" }).first().click();
  await expect
    .poll(() => acp<{ modelId: string }>(daemon, "session/set_model").map((p) => p.modelId))
    .toContain("gemini-4-hydrogen");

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

test("a standalone ACP config update changes the Gemini picker to the reported mode", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ modeConfig: true, modeConfigOnAutoPrompt: "plan" }));
  const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
  const savedMode = () => withDaemonDb(daemon, db =>
    db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const head = detail.locator("header.detail-head");
  await head.getByRole("button", { name: "accept edits", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Permission mode" });
  const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
  await menu.getByRole("menuitemradio").filter({ hasText: /^auto/i }).click();
  const applied = await response;
  expect(applied.status()).toBe(200);
  expect(await applied.json()).toEqual({ ok: true, mode: "auto" });
  await expect(head.getByRole("button", { name: "auto", exact: true })).toBeVisible();

  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("Continue checking the workspace");
  await composer.press("Enter");
  await expect(head.getByRole("button", { name: "plan", exact: true })).toBeVisible();
  expect(savedMode()).toBe("auto");
  expect(acp<{ configId: string; value: string }>(daemon, "session/set_config_option")
    .filter(p => p.configId === "mode").map(p => p.value)).toEqual(["accept-edits", "auto"]);
  expect(acp(daemon, "session/set_mode")).toHaveLength(0);
  await shoot(page, "plan-from-config-update");
});

for (const [scenario, reportedMode, label, error, screenshot] of [
  ["reports Auto after acknowledgement", "auto", "auto", "Antigravity reported Auto instead of Plan.", "plan-unapplied-auto-observed"],
  ["acknowledges without reporting a mode", null, "permissions", "Antigravity did not report the active mode after the change.", "unconfirmed-mode-change"],
] as const) {
  test(`the Gemini picker refuses a Plan switch when agy ${scenario}`, async ({ dashboard: page, daemon }) => {
    writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ modeReportOnPlan: reportedMode }));
    const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
    const savedMode = () => withDaemonDb(daemon, db =>
      db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode);
    expect(savedMode()).toBe("acceptEdits");
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
    const head = page.locator("header.detail-head");
    await head.getByRole("button", { name: "accept edits", exact: true }).click();
    const menu = page.getByRole("menu", { name: "Permission mode" });
    const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
    await menu.getByRole("menuitemradio").filter({ hasText: /^plan/i }).click();
    const result = await response;
    expect(result.status()).toBe(409);
    expect(await result.json()).toEqual({ ok: false, error, mode: reportedMode });
    expect(savedMode()).toBe("acceptEdits");
    await expect(menu.getByText(error)).toBeVisible();
    await expect(menu.getByRole("menuitemradio").filter({ hasText: /^plan/i })).toHaveAttribute("aria-checked", "false");
    await expect(head.getByRole("button", { name: label, exact: true })).toBeVisible();
    expect(acp<{ modeId: string; sessionId: string }>(daemon, "session/set_mode").at(-1)).toEqual({
      sessionId: session.agentSessionId,
      modeId: "plan",
    });
    await shoot(page, screenshot);
  });
}

for (const [method, modeConfig, autoTimesOut, delayedReply, screenshot] of [
  ["session/set_mode", false, true, false, "unknown-mode-after-timed-out-auto"],
  ["session/set_config_option", true, true, false, "unknown-mode-after-timed-out-config-auto"],
  ["session/set_config_option", true, false, false, "unknown-mode-after-superseded-config-auto"],
  ["session/set_config_option", true, true, true, "unknown-mode-after-expired-config-reply"],
] as const) {
  test(`the Gemini picker treats ${delayedReply ? "an expired Auto reply" : "delayed Auto notifications"} after a ${autoTimesOut ? "timed-out" : "successful"} ${method} write as ambiguous`, async ({ dashboard: page, daemon }) => {
    writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({
      lateAutoAfterTimeout: autoTimesOut && !delayedReply,
      lateAutoAfterReply: !autoTimesOut,
      lateAutoWriteReply: delayedReply,
      modeConfig,
    }));
    const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
    const savedMode = () => withDaemonDb(daemon, db =>
      db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
    const head = page.locator("header.detail-head");
    await head.getByRole("button", { name: "accept edits", exact: true }).click();
    const menu = page.getByRole("menu", { name: "Permission mode" });
    const select = async (label: RegExp) => {
      const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
      await menu.getByRole("menuitemradio").filter({ hasText: label }).click();
      return response;
    };
    expect((await select(/^auto/i)).status()).toBe(autoTimesOut ? 409 : 200);
    expect(acp(daemon, method).at(-1)).toEqual(modeConfig
      ? { sessionId: session.agentSessionId, configId: "mode", value: "auto" }
      : { sessionId: session.agentSessionId, modeId: "auto" });
    if (autoTimesOut) {
      await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
      expect(savedMode()).toBe("acceptEdits");
    } else {
      expect(savedMode()).toBe("auto");
      await expect(menu).toBeHidden();
      await head.getByRole("button", { name: "auto", exact: true }).click();
    }

    const applied = await select(/^plan/i);
    expect(applied.status()).toBe(200);
    expect(await applied.json()).toEqual({ ok: true, mode: "plan" });
    await expect(menu).toBeHidden();
    await expect(head.getByRole("button", { name: "plan", exact: true })).toBeVisible();
    expect(savedMode()).toBe("plan");
    if (!modeConfig) await shoot(page, "plan-confirmed-after-delayed-auto");

    const detail = page.locator(".console-detail");
    const composer = detail.getByPlaceholder(/^Reply to this session/);
    await composer.fill("Continue checking the workspace");
    await composer.press("Enter");
    await expect(detail.getByText("agy answered: Continue checking the workspace")).toBeVisible();
    await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
    expect(savedMode()).toBe("plan");
    await head.getByRole("button", { name: "permissions", exact: true }).click();
    await expect(menu.getByRole("menuitemradio").filter({ hasText: /^auto/i })).toHaveAttribute("aria-checked", "false");
    await expect(menu.getByRole("menuitemradio").filter({ hasText: /^plan/i })).toHaveAttribute("aria-checked", "false");
    await shoot(page, screenshot);
  });
}

for (const [lateMode, screenshot] of [
  ["Auto", "unknown-mode-after-config-auto-refusal"],
  ["Plan", "unknown-mode-after-superseded-conflicting-plan"],
] as const) {
  test(`the Gemini picker treats a delayed ${lateMode} report after a config refusal as ambiguous`, async ({ dashboard: page, daemon }) => {
    writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({
      modeConfig: true, refuseAutoWithPlan: true, lateModeAfterAutoRefusal: lateMode.toLowerCase(),
    }));
    const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
    const detail = page.locator(".console-detail");
    const head = detail.locator("header.detail-head");
    const menu = page.getByRole("menu", { name: "Permission mode" });
    const select = async (mode: RegExp) => {
      const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
      await menu.getByRole("menuitemradio").filter({ hasText: mode }).click();
      return response;
    };
    await head.getByRole("button", { name: "accept edits", exact: true }).click();
    const refused = await select(/^auto/i);
    expect(refused.status()).toBe(409);
    expect(await refused.json()).toEqual({ ok: false, mode: "plan", error: "Antigravity reported Plan instead of Auto." });
    if (lateMode === "Plan") {
      const applied = await select(/^accept edits/i);
      expect(applied.status()).toBe(200);
      expect(await applied.json()).toEqual({ ok: true, mode: "acceptEdits" });
      await expect(head.getByRole("button", { name: "accept edits", exact: true })).toBeVisible();
    } else {
      await head.getByRole("button", { name: "plan", exact: true }).click();
    }
    await expect(menu).toBeHidden();

    const composer = detail.getByPlaceholder(/^Reply to this session/);
    await composer.fill("Continue checking the workspace");
    await composer.press("Enter");
    await expect(detail.getByText("agy answered: Continue checking the workspace")).toBeVisible();
    await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
    expect(withDaemonDb(daemon, db =>
      db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode)).toBe("acceptEdits");
    await head.getByRole("button", { name: "permissions", exact: true }).click();
    await expect(menu.getByRole("menuitemradio").filter({ hasText: new RegExp(`^${lateMode}`, "i") })).toHaveAttribute("aria-checked", "false");
    await shoot(page, screenshot);
  });
}

test("the Gemini picker keeps the mode unknown after an echo of the opening mode", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({
    modeConfig: true, openingModeWithLateEcho: "auto",
  }));
  const { task, session } = await enableAndDispatch(page, daemon, "Check the workspace");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const head = detail.locator("header.detail-head");
  const menu = page.getByRole("menu", { name: "Permission mode" });
  expect(acp<{ configId: string }>(daemon, "session/set_config_option").filter(call => call.configId === "mode")).toHaveLength(0);
  await head.getByRole("button", { name: "auto", exact: true }).click();
  const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
  await menu.getByRole("menuitemradio").filter({ hasText: /^plan/i }).click();
  const refused = await response;
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toEqual({
    ok: false, mode: null, error: "Antigravity did not confirm the active mode in its response.",
  });

  await head.getByRole("button", { name: "permissions", exact: true }).click();
  await expect(menu).toBeHidden();
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("Continue checking the workspace");
  await composer.press("Enter");
  await expect(detail.getByText("agy answered: Continue checking the workspace")).toBeVisible();
  await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
  expect(withDaemonDb(daemon, db =>
    db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode)).toBe("auto");
  await head.getByRole("button", { name: "permissions", exact: true }).click();
  await expect(menu.getByRole("menuitemradio").filter({ hasText: /^auto/i })).toHaveAttribute("aria-checked", "false");
  await shoot(page, "unknown-mode-after-opening-mode-echo");
});

for (const [current, target, screenshot] of [
  ["auto", "plan", "unknown-mode-after-auto-echo"],
  ["plan", "auto", "unknown-mode-after-plan-echo"],
] as const) {
  test(`the Gemini picker clears an old ${current} echo when the ${target} config reply is empty`, async ({ dashboard: page, daemon }) => {
    writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({
      modeConfig: true, emptyModeReplyAfterEcho: target, lateAutoAfterReply: current === "plan",
    }));
    const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
    const head = page.locator("header.detail-head");
    const menu = page.getByRole("menu", { name: "Permission mode" });
    const select = async (displayed: string, mode: RegExp) => {
      await head.getByRole("button", { name: displayed, exact: true }).click();
      const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
      await menu.getByRole("menuitemradio").filter({ hasText: mode }).click();
      return response;
    };
    expect((await select("accept edits", /^auto/i)).status()).toBe(200);
    await expect(menu).toBeHidden();
    if (current === "plan") {
      expect((await select("auto", /^plan/i)).status()).toBe(200);
      await expect(menu).toBeHidden();
      const detail = page.locator(".console-detail");
      const composer = detail.getByPlaceholder(/^Reply to this session/);
      await composer.fill("Continue checking the workspace");
      await composer.press("Enter");
      await expect(detail.getByText("agy answered: Continue checking the workspace")).toBeVisible();
      await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
    }

    const unconfirmed = await select(current === "plan" ? "permissions" : current, new RegExp(`^${target}`, "i"));
    expect(unconfirmed.status()).toBe(409);
    const error = "Antigravity did not confirm the active mode in its response.";
    expect(await unconfirmed.json()).toEqual({ ok: false, mode: null, error });
    await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
    await expect(menu.getByText(error)).toBeVisible();
    await expect(menu.getByRole("menuitemradio").filter({ hasText: new RegExp(`^${current}`, "i") })).toHaveAttribute("aria-checked", "false");
    expect(withDaemonDb(daemon, db =>
      db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode)).toBe(current);
    await shoot(page, screenshot);
  });
}

test("the Gemini picker stays unknown when an unconfirmed Auto write receives a delayed legacy Plan report", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ delayedLegacyPlanOnAuto: true }));
  const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const head = page.locator("header.detail-head");
  await head.getByRole("button", { name: "accept edits", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Permission mode" });
  const select = async (mode: RegExp) => {
    const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
    await menu.getByRole("menuitemradio").filter({ hasText: mode }).click();
    return response;
  };
  const plan = await select(/^plan/i);
  expect(plan.status()).toBe(409);
  expect(await plan.json()).toEqual({ ok: false, mode: null, error: "Antigravity did not acknowledge the mode change." });
  const auto = await select(/^auto/i);
  expect(auto.status()).toBe(409);
  expect(await auto.json()).toEqual({ ok: false, mode: null, error: "Antigravity did not confirm the active mode in its response." });
  await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitemradio").filter({ hasText: /^plan/i })).toHaveAttribute("aria-checked", "false");
  expect(withDaemonDb(daemon, db =>
    db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode)).toBe("acceptEdits");
  await shoot(page, "unknown-mode-after-unresolved-plan-report");
});

test("the Gemini picker refuses delayed Auto confirmation after a successful legacy Plan switch", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ legacyModeOnly: true, delayedAutoDuplicate: true }));
  const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const head = page.locator("header.detail-head");
  const menu = page.getByRole("menu", { name: "Permission mode" });
  const select = async (current: string, mode: RegExp) => {
    await head.getByRole("button", { name: current, exact: true }).click();
    const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
    await menu.getByRole("menuitemradio").filter({ hasText: mode }).click();
    return response;
  };

  expect((await select("accept edits", /^auto/i)).status()).toBe(200);
  await expect(menu).toBeHidden();
  expect((await select("auto", /^plan/i)).status()).toBe(200);
  await expect(menu).toBeHidden();

  const retry = await select("plan", /^auto/i);
  expect(retry.status()).toBe(409);
  const error = "Antigravity does not support confirming this mode change. Start a new Gemini session in the mode you need. To update Antigravity first, run agy update.";
  expect(await retry.json()).toEqual({ ok: false, error, mode: null });
  await expect(head.getByRole("button", { name: "permissions", exact: true })).toBeVisible();
  await expect(menu.getByRole("menuitemradio").filter({ hasText: /^auto/i })).toHaveAttribute("aria-checked", "false");
  await expect(menu.getByText(error)).toBeVisible();
  expect(withDaemonDb(daemon, db =>
    db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode)).toBe("plan");
  expect(acp<{ modeId: string }>(daemon, "session/set_mode").map(p => p.modeId)).toEqual(["accept-edits", "auto", "plan"]);
  expect(acp(daemon, "session/set_config_option").at(-1)).toEqual({
    sessionId: session.agentSessionId, configId: "mode", value: "auto",
  });
  await shoot(page, "legacy-duplicate-auto-refused");

  await head.getByRole("button", { name: "permissions", exact: true }).click();
  await expect(menu).toBeHidden();
  const detail = page.locator(".console-detail");
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("Continue in Plan mode");
  await composer.press("Enter");
  await expect(detail.getByText("agy answered: Continue in Plan mode")).toBeVisible();
  await expect(head.getByRole("button", { name: "plan", exact: true })).toBeVisible();
  expect(acp<{ modeId: string }>(daemon, "session/set_mode").map(p => p.modeId)).toEqual(["accept-edits", "auto", "plan"]);
  expect(acp(daemon, "session/set_config_option")).toEqual([{ sessionId: session.agentSessionId, configId: "mode", value: "auto" }]);
  await shoot(page, "legacy-plan-restored-after-ambiguous-auto");
});

test("the Gemini picker confirms the active mode when Auto is reselected after an unconfirmed Plan switch", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ staleAutoDuringPlan: true }));
  const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
  const savedMode = () => withDaemonDb(daemon, db =>
    db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const head = page.locator("header.detail-head");
  const menu = page.getByRole("menu", { name: "Permission mode" });
  const select = async (label: RegExp) => {
    const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
    await menu.getByRole("menuitemradio").filter({ hasText: label }).click();
    return response;
  };
  await head.getByRole("button", { name: "accept edits", exact: true }).click();
  const auto = await select(/^auto/i);
  expect(auto.status()).toBe(200);
  expect(savedMode()).toBe("auto");
  await expect(menu).toBeHidden();

  await head.getByRole("button", { name: "auto", exact: true }).click();
  const plan = await select(/^plan/i);
  expect(plan.status()).toBe(409);
  expect(await plan.json()).toEqual({ ok: false, error: "Antigravity reported Auto instead of Plan.", mode: "auto" });
  await expect(head.getByRole("button", { name: "auto", exact: true })).toBeVisible();

  const again = await select(/^auto/i);
  const error = "Antigravity reported Plan instead of Auto.";
  expect(again.status()).toBe(409);
  expect(await again.json()).toEqual({ ok: false, error, mode: "plan" });
  expect(savedMode()).toBe("auto");
  expect(acp(daemon, "session/set_config_option").at(-1)).toEqual({
    sessionId: session.agentSessionId, configId: "mode", value: "auto",
  });
  await expect(head.getByRole("button", { name: "plan", exact: true })).toBeVisible();
  await expect(menu.getByText(error)).toBeVisible();
  await shoot(page, "auto-reselected-after-unconfirmed-plan");
});

for (const [scenario, mode, error, screenshot, legacyModeOnly] of [
  ["the first RPC times out and only the retry response reports Plan", "plan", "Antigravity reported Plan instead of Auto.", "auto-retry-refused-after-delayed-report"],
  ["the retry response omits the active mode", null, "Antigravity did not confirm the active mode in its response.", "auto-retry-clears-stale-mode"],
  [
    "a legacy runtime cannot confirm the retry",
    "auto",
    "Antigravity does not support confirming this mode change. Start a new Gemini session in the mode you need. To update Antigravity first, run agy update.",
    "legacy-mode-retry-recovery",
    true,
  ],
] as const) {
  test(`the Gemini picker refuses an Auto retry when ${scenario}`, async ({ dashboard: page, daemon }) => {
    const autoRetryMode = legacyModeOnly ? null : mode;
    writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ autoRetryMode, legacyModeOnly }));
    const { task, session } = await dispatchGeminiInAcceptEdits(page, daemon);
    const savedMode = () => withDaemonDb(daemon, db =>
      db.prepare("SELECT permission_mode FROM sdk_sessions WHERE id = ?").get(session.id)?.permission_mode);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
    const head = page.locator("header.detail-head");
    await head.getByRole("button", { name: "accept edits", exact: true }).click();
    const menu = page.getByRole("menu", { name: "Permission mode" });
    const selectAuto = async () => {
      const response = page.waitForResponse(r => r.url().endsWith("/mode") && r.request().method() === "POST");
      await menu.getByRole("menuitemradio").filter({ hasText: /^auto/i }).click();
      return response;
    };
    const first = await selectAuto();
    expect(first.status()).toBe(409);
    expect(await first.json()).toEqual({
      ok: false,
      error: autoRetryMode === "plan" ? "Antigravity did not acknowledge the mode change." : "Antigravity did not report the active mode after the change.",
      mode: null,
    });
    expect(savedMode()).toBe("acceptEdits");
    if (autoRetryMode === null) await expect(head.getByRole("button", { name: "auto", exact: true })).toBeVisible();

    const retry = await selectAuto();
    expect(retry.status()).toBe(409);
    expect(await retry.json()).toEqual({ ok: false, error, mode });
    expect(savedMode()).toBe("acceptEdits");
    await expect(head.getByRole("button", { name: mode ?? "permissions", exact: true })).toBeVisible();
    await expect(menu.getByText(error)).toBeVisible();
    expect(acp(daemon, "session/set_config_option").at(-1)).toEqual({
      sessionId: session.agentSessionId, configId: "mode", value: "auto",
    });
    expect(acp(daemon, "session/set_mode").filter(params => params.modeId === "auto")).toHaveLength(1);
    await shoot(page, screenshot);
  });
}

test("a Gemini session survives a daemon restart and uses its live effort on the first prompt after session/resume", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  const { task, session } = await enableAndDispatch(page, daemon, "say hello before the restart", "gemini-4-carbon");
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await row.click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("agy answered: say hello before the restart")).toBeVisible();
  await expect(detail.locator("span.badge").first()).toHaveText("idle");

  const effort = detail.getByRole("button", { name: /^Reasoning effort:/ });
  await expect(effort).toHaveAccessibleName(/effort: medium\./);
  await effort.click();
  await page.getByRole("menu", { name: "Reasoning effort" }).getByRole("menuitemradio", { name: /^low / }).click();
  await expect(effort).toHaveAccessibleName(/effort: low\./);
  const low = { sessionId: session.agentSessionId, configId: "thought_level", value: "low" };
  expect(acp(daemon, "session/set_config_option")).toEqual([low]);

  await daemon.shutdown();
  await daemon.restart();

  // The successor reopens the same agy conversation rather than starting a new one, and selects
  // the model again, since agy resets it on resume.
  await expect
    .poll(() => acp<{ sessionId: string }>(daemon, "session/resume").map((p) => p.sessionId), { timeout: 30_000 })
    .toEqual([session.agentSessionId]);
  expect(acp(daemon, "session/new")).toHaveLength(1);
  await expect
    .poll(() => acp<{ sessionId: string; modelId: string }>(daemon, "session/set_model").filter((p) => p.modelId === "gemini-4-carbon").length)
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
  // Reselecting Carbon resets it to medium. The new process must receive the saved override.
  await expect(effort).toHaveAccessibleName(/effort: low\./);
  expect(acp(daemon, "session/set_config_option")).toEqual([low, low]);
  expect(acp(daemon, "session/prompt")).toHaveLength(1);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT after restart");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: low on gemini-4-carbon", { exact: true }).first()).toBeVisible();
  await shoot(page, "live-effort-after-restart");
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

test("suffixless Neon with no reported effort offers unchecked choices and applies the first selection", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ suffixlessNeon: "unreported" }));
  const { task } = await enableAndDispatch(page, daemon, "Check available effort", "gemini-4-neon");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const effort = detail.getByRole("button", { name: /^Reasoning effort:/ });
  await expect(effort).toHaveAccessibleName(/effort: unknown\./);
  await effort.click();
  const menu = page.getByRole("menu", { name: "Reasoning effort" });
  await expect(menu.getByRole("menuitemradio", { checked: false })).toHaveCount(4);
  await expect(menu.getByRole("menuitemradio", { checked: true })).toHaveCount(0);
  await shoot(page, "neon-effort-unreported");
  await menu.getByRole("menuitemradio", { name: /^low / }).click();
  await expect(effort).toHaveAccessibleName(/effort: low\./);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT first selection");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: low on gemini-4-neon", { exact: true }).first()).toBeVisible();
  await shoot(page, "neon-first-effort-confirmed");
});

test("explicit suffixless Neon shows agy's reported effort in the picker before the next prompt", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ suffixlessNeon: true }));
  const { task } = await enableAndDispatch(page, daemon, "AGY_EFFORT first", "gemini-4-neon");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("agy effort: medium on gemini-4-neon", { exact: true }).first()).toBeVisible();
  const effort = detail.getByRole("button", { name: /^Reasoning effort:/ });
  await expect(effort).toHaveAccessibleName(/effort: medium\./);
  await effort.click();
  const menu = page.getByRole("menu", { name: "Reasoning effort" });
  await expect(menu.getByRole("menuitemradio", { name: /^medium/ })).toBeChecked();
  await shoot(page, "suffixless-neon-effort");
  await menu.getByRole("menuitemradio", { name: /^low / }).click();
  await expect(effort).toHaveAccessibleName(/effort: low\./);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT after selection");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: low on gemini-4-neon", { exact: true }).first()).toBeVisible();
});

test("a live switch back to Neon confirms effort via config option before the next prompt", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ suffixlessNeon: true }));
  const { task } = await enableAndDispatch(page, daemon, "AGY_EFFORT before switch", "gemini-4-neon");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const effort = detail.getByRole("button", { name: /^Reasoning effort:/ });
  await expect(detail.getByText("agy effort: medium on gemini-4-neon", { exact: true }).first()).toBeVisible();
  await expect(effort).toHaveAccessibleName(/effort: medium\./);
  await detail.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("menu", { name: "Session model" }).getByRole("menuitemradio")
    .filter({ hasText: "Gemini 4 Hydrogen" }).first().click();
  await expect(effort).toHaveAccessibleName(/effort: low\./);
  await detail.getByRole("button", { name: /^Model:/ }).click();
  await page.getByRole("menu", { name: "Session model" }).getByRole("menuitemradio")
    .filter({ hasText: "Gemini 4 Neon" }).first().click();
  await expect(effort).toHaveAccessibleName(/effort: medium\./);
  expect(acp(daemon, "session/set_config_option")).toEqual([
    expect.objectContaining({ configId: "model", value: "gemini-4-neon" }),
  ]);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT after switch");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: medium on gemini-4-neon", { exact: true }).first()).toBeVisible();
  await shoot(page, "neon-switch-confirmed");
});

test("a conflicting Carbon confirmation restores the previous model in the header and on the next prompt", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ suffixlessNeon: true, conflictingModel: true }));
  const { task } = await enableAndDispatch(page, daemon, "Check model recovery", "gemini-4-neon");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const model = detail.getByRole("button", { name: /^Model:/ });
  await model.click();
  const menu = page.getByRole("menu", { name: "Session model" });
  await menu.getByRole("menuitemradio").filter({ hasText: "Gemini 4 Hydrogen" }).first().click();
  await expect(detail.getByRole("button", { name: /^Reasoning effort:/ })).toHaveAccessibleName(/effort: low\./);
  await model.click();
  await menu.getByRole("menuitemradio").filter({ hasText: "Gemini 4 Neon" }).first().click();
  await expect(menu.getByRole("alert")).toContainText(/gemini-4-carbon.*previous model was restored/i);
  await expect(menu.getByRole("menuitemradio", { checked: true }).first()).toContainText("Gemini 4 Hydrogen");
  await expect(detail.getByRole("button", { name: /^Reasoning effort:/ })).toHaveAccessibleName(/effort: low\./);
  await menu.getByRole("alert").scrollIntoViewIfNeeded();
  await shoot(page, "carbon-conflict-restored");
  await page.keyboard.press("Escape");
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT after restoration");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: low on gemini-4-hydrogen", { exact: true }).first()).toBeVisible();
});

test("matching effort on the wrong model leaves Neon at low after both a live change and a switch", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ conflictingEffortModel: true }));
  const { task, session } = await enableAndDispatch(page, daemon, "Check effort recovery", "gemini-4-neon", "low");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const effort = detail.getByRole("button", { name: /^Reasoning effort:/ });
  const model = detail.getByRole("button", { name: /^Model:/ });
  await effort.click();
  const efforts = page.getByRole("menu", { name: "Reasoning effort" });
  await efforts.getByRole("menuitemradio", { name: /^medium / }).click();
  await expect(efforts).toContainText(/gemini-4-carbon.*previous model was restored/i);
  await expect(efforts.getByRole("menuitemradio", { name: /^low / })).toBeChecked();
  await effort.click();
  await expect(efforts).toBeHidden();
  await expect(model).toBeVisible();
  await model.click();
  const models = page.getByRole("menu", { name: "Session model" });
  await models.getByRole("menuitemradio").filter({ hasText: "Gemini 4 Carbon" }).first().click();
  await expect(models.getByRole("alert")).toContainText(/gemini-4-neon.*gemini-4-carbon.*previous model was restored/i);
  await expect(models.getByRole("menuitemradio", { checked: true }).first()).toContainText("Gemini 4 Neon");
  await expect(effort).toHaveAccessibleName(/effort: low\./);
  await models.getByRole("alert").scrollIntoViewIfNeeded();
  await shoot(page, "wrong-model-effort-restored");
  await page.keyboard.press("Escape");
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT after both conflicts");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: low on gemini-4-neon", { exact: true }).first()).toBeVisible();
  expect((await sessions(daemon)).find(s => s.id === session.id)).toMatchObject({
    configuredModel: "gemini-4-neon", meta: { modelId: "gemini-4-neon", thinkingLevel: "low" },
  });
});

test("without an effort override the header and next prompt use the destination model's default", async ({ dashboard: page, daemon }) => {
  const { task } = await enableAndDispatch(page, daemon, "AGY_EFFORT first", "gemini-4-neon");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const effort = detail.getByRole("button", { name: /^Reasoning effort:/ });
  const model = detail.getByRole("button", { name: /^Model:/ });
  await expect(detail.getByText("agy effort: high on gemini-4-neon", { exact: true }).first()).toBeVisible();
  await expect(effort).toHaveAccessibleName(/effort: high\./);

  await model.click();
  await page.getByRole("menu", { name: "Session model" }).getByRole("menuitemradio")
    .filter({ hasText: "Gemini 4 Carbon" }).first().click();
  await expect(model).toHaveAccessibleName(/carbon/i);
  // agy's config_option_update reports the destination model's default before the next prompt.
  await expect(effort).toHaveAccessibleName(/effort: medium\./);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT after switch");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: medium on gemini-4-carbon", { exact: true }).first()).toBeVisible();
  await expect(effort).toHaveAccessibleName(/effort: medium\./);
  expect(acp(daemon, "session/set_config_option").filter(p => p.configId === "thought_level")).toEqual([]);
  await shoot(page, "model-default-effort");
});

test("a silent agy model switch clears the stale effort from the header before the next prompt", async ({ dashboard: page, daemon }) => {
  // Without a post-selection config_option_update, a base model id carries no effort suffix, so
  // the header must clear the previous model's reported effort (`low`) to `unknown` instead of
  // keeping a stale level while the next prompt runs at the destination model's own default.
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ silentModelReset: true }));
  const { task } = await enableAndDispatch(page, daemon, "AGY_EFFORT first");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  const effort = detail.getByRole("button", { name: /^Reasoning effort:/ });
  const model = detail.getByRole("button", { name: /^Model:/ });
  await expect(detail.getByText(/agy effort: low on gemini-4-neon/).first()).toBeVisible();
  await expect(effort).toHaveAccessibleName(/effort: low\./);

  await model.click();
  await page.getByRole("menu", { name: "Session model" }).getByRole("menuitemradio")
    .filter({ hasText: "Gemini 4 Carbon" }).first().click();
  await expect(model).toHaveAccessibleName(/carbon/i);
  await expect(effort).toHaveAccessibleName(/effort: unknown\./);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT after silent switch");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: medium on gemini-4-carbon", { exact: true }).first()).toBeVisible();
  expect(acp(daemon, "session/set_config_option").filter(p => p.configId === "thought_level")).toEqual([]);
});

test("a rejected agy model restoration explains how to recover before the next prompt", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ rejectModelRestore: true }));
  const { task } = await enableAndDispatch(page, daemon, "AGY_EFFORT first", "gemini-4-neon", "low");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("agy effort: low on gemini-4-neon", { exact: true }).first()).toBeVisible();
  const model = detail.getByRole("button", { name: /^Model:/ });
  await model.click();
  const menu = page.getByRole("menu", { name: "Session model" });
  await menu.getByRole("menuitemradio").filter({ hasText: "Gemini 4 Carbon" }).first().click();
  await expect(menu.getByRole("alert")).toContainText(/could not restore.*select a model again/i);
  await menu.getByRole("alert").scrollIntoViewIfNeeded();
  await shoot(page, "model-restore-refused");
  await menu.getByRole("menuitemradio").filter({ hasText: "Gemini 4 Hydrogen" }).first().click();
  await expect(model).toHaveAccessibleName(/hydrogen/i);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT recovered");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: low on gemini-4-hydrogen", { exact: true }).first()).toBeVisible();
});

test("Google OAuth without an ACP tier still shows quota only in Spend", async ({ dashboard: page, daemon }) => {
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ omitTier: true }));
  const { session, task } = await enableAndDispatch(page, daemon, "Check Google plan usage", "gemini-4-neon");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  await expect.poll(async () => (await sessions(daemon)).find(s => s.id === session.id)?.cost)
    .toMatchObject({ basis: "quota-only", costUsd: null, input: 1200, cacheRead: 200, output: 40 });
  const invocations = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "agy"), () => true);
  expect(invocations.map(call => call.argv)).toContainEqual(["login", "--status"]);
  await page.getByRole("button", { name: /^Spend -/ }).click();
  const panel = page.getByRole("dialog", { name: "Spend today" });
  await expect(panel.locator(".spend-row", { hasText: "Gemini (Antigravity)" })).toContainText("1k tok · quota only");
  await shoot(page, "google-oauth-no-tier");
});

test("Spend keeps the paid fleet estimate exact beside a quota-only Google session and clears the quota-only row when switching to the paid Gemini session", async ({ dashboard: page, daemon }) => {
  const state = join(daemon.recordDir, "fake-agy-state.json");
  const model = "gemini-4-neon";
  writeFileSync(state, JSON.stringify({ apiKey: true }));
  const paid = await enableAndDispatch(page, daemon, "Check API key usage", model);
  await expect.poll(async () => (await sessions(daemon)).find(s => s.id === paid.session.id)?.cost)
    .toMatchObject({ basis: "api-equivalent", costUsd: 0.00423, input: 1200, cacheRead: 200, output: 40 });

  const spend = page.getByRole("button", { name: /^Spend -/ });
  const panel = page.getByRole("dialog", { name: "Spend today" });
  const row = (label: string) => panel.locator(".spend-row", { hasText: label });
  await spend.click();
  await expect(row("Fleet today").locator(".spend-v")).toHaveText("≈<$0.01");
  await expect(row("Rate now").locator(".spend-v")).toHaveText("<$0.01/hr");
  await expect(row("Tokens today")).toHaveAccessibleDescription(/^1,440 tokens since midnight/);
  await shoot(page, "fleet-spend-paid-only");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  writeFileSync(state, JSON.stringify({ apiKey: false }));
  const quota = await dispatchGemini(page, daemon, "Check Google plan usage", model);
  await expect.poll(async () => (await sessions(daemon)).find(s => s.id === quota.session.id)?.cost)
    .toMatchObject({ basis: "quota-only", costUsd: null, input: 1200, cacheRead: 200, output: 40 });

  const openMixedSpend = async (task: Task, cost: string) => {
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
    await expect(page.locator(".console-detail .cost-chip").first()).toHaveText(cost);
    await spend.click();
    // The quota-only turn spends plan quota, not API dollars, so it adds tokens but no unknown price:
    // the fleet dollar estimate stays the paid session's exact amount instead of turning partial.
    await expect(row("Fleet today").locator(".spend-v")).toHaveText("≈<$0.01");
    await expect(row("Rate now").locator(".spend-v")).toHaveText("<$0.01/hr");
    // Both turns contribute 1,440 tokens regardless of which session is selected.
    await expect(row("Tokens today").locator(".spend-v")).toHaveText("3k");
    await expect(row("Tokens today")).toHaveAccessibleDescription(/^2,880 tokens since midnight/);
  };
  const selected = panel.getByText("Selected session", { exact: true });
  const quotaRow = row("Gemini (Antigravity)");
  await openMixedSpend(quota.task, "1k tok · quota only");
  await expect(selected).toBeVisible();
  await expect(quotaRow).toContainText("1k tok · quota only");
  await shoot(page, "fleet-spend-mixed-google-selected");
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();

  await openMixedSpend(paid.task, "≈<$0.01");
  await expect(selected).toHaveCount(0);
  await expect(quotaRow).toHaveCount(0);
  await shoot(page, "fleet-spend-mixed-paid-selected");
});

test("Spend scrolls within a short viewport so Cost settings stays reachable below agy quota meters", async ({ dashboard: page, daemon }) => {
  const { task } = await enableAndDispatch(page, daemon, "Check quota in a short window", "gemini-4-neon");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  await expect(page.locator(".console-detail .cost-chip").first()).toHaveText(/tok · quota only$/);

  await page.setViewportSize({ width: 1400, height: 360 });
  await page.getByRole("button", { name: /^Spend -/ }).click();
  const panel = page.getByRole("dialog", { name: "Spend today" });
  const settings = panel.getByRole("button", { name: "Cost settings" });
  await expect(panel.locator(".spend-runway", { hasText: "Gemini (Antigravity)" })).toHaveCount(4);
  await expect(panel).toBeInViewport({ ratio: 1 });
  await expect(settings).not.toBeInViewport();
  await shoot(page, "short-spend-top");

  // Check visibility before clicking so Playwright's automatic scrolling cannot hide a broken scrollbar.
  await panel.hover();
  await page.mouse.wheel(0, 500);
  await expect(settings).toBeInViewport({ ratio: 1 });
  await expect(panel).toBeInViewport({ ratio: 1 });
  expect(await panel.evaluate(element => element.scrollTop)).toBeGreaterThan(0);
  await shoot(page, "short-spend-footer");
  await settings.click();
  await expect(page).toHaveURL(/#\/settings\/cost$/);
  await expect(panel).toBeHidden();
  await expect(page.getByText("Track Claude estimated cost", { exact: true })).toBeVisible();
});

test("Gemini usage panel shows agy quota and a quota-only turn, and effort reaches the next prompt", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120_000);
  const { session, task } = await enableAndDispatch(page, daemon, "AGY_EFFORT first", "gemini-4-neon", "medium");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("agy effort: medium on gemini-4-neon", { exact: true }).first()).toBeVisible();
  const chip = detail.getByRole("button", { name: /^Reasoning effort:/ });
  await expect(chip).toHaveAccessibleName(/effort: medium\./);
  const usage = detail.locator(".cost-chip").first();
  await expect(usage).toHaveText(/tok · quota only$/);
  await expect.poll(async () => (await sessions(daemon)).find(s => s.id === session.id)?.cost)
    .toMatchObject({ basis: "quota-only", costUsd: null, input: 1200, cacheRead: 200, output: 40 });

  await page.getByRole("button", { name: /^Spend -/ }).click();
  const panel = page.getByRole("dialog", { name: "Spend today" });
  await expect(panel.getByText("Selected session")).toBeVisible();
  await expect(panel.locator(".spend-row", { hasText: "Gemini (Antigravity)" })).toContainText(await usage.innerText());
  await expect(panel.locator(".spend-runway", { hasText: "Gemini Models · weekly" })).toContainText("20%");
  const resetless = panel.locator(".spend-runway", { hasText: "Claude and GPT models · 5-hr" });
  await expect(resetless.locator(".runway-meter")).toBeVisible();
  await shoot(page, "quota-only");
  await resetless.hover();
  const tip = "0% used. No reset time reported.";
  await expect(page.locator(".tooltip").and(page.getByText(tip, { exact: true }))).toBeVisible();
  await expect(resetless).toHaveAccessibleDescription(tip);
  await expect(resetless.locator(".runway-head b")).toHaveText("0%");
  await expect(resetless.locator(".runway-note")).toHaveCount(0);
  await page.keyboard.press("Escape");

  await chip.click();
  const menu = page.getByRole("menu", { name: "Reasoning effort" });
  await expect(menu.getByRole("menuitemradio", { name: /^xhigh/ })).toBeVisible();
  await menu.getByRole("menuitemradio", { name: /^low / }).click();
  await expect(chip).toHaveAccessibleName(/effort: low\./);
  // Selecting a model resets agy's thought level. The explicit override must win again.
  const model = detail.getByRole("button", { name: /^Model:/ });
  await model.click();
  await page.getByRole("menu", { name: "Session model" }).getByRole("menuitemradio")
    .filter({ hasText: "Gemini 4 Carbon" }).first().click();
  await expect(model).toHaveAccessibleName(/carbon/i);
  await expect(chip).toHaveAccessibleName(/effort: low\./);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("AGY_EFFORT again");
  await composer.press("Enter");
  await expect(detail.getByText("agy effort: low on gemini-4-carbon", { exact: true }).first()).toBeVisible();
  expect(acp(daemon, "session/set_config_option")).toEqual(["medium", "low", "low"].map(value =>
    ({ sessionId: session.agentSessionId, configId: "thought_level", value })));
  await page.reload();
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  await expect(chip).toHaveAccessibleName(/effort: low\./);
  await shoot(page, "effort-applied");
});
