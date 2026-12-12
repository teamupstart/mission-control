import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { test, expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { recordsIn } from "../fixtures/records.ts";
import { launchedCommand } from "../fixtures/isolated-launch.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";

/**
 * An embedded Gemini session, end to end: dispatched on the `sdk` runtime with no terminal
 * pane, its streamed turn and tool permission reaching the dashboard, the permission answered
 * from the Attention Inbox, a running turn interrupted, a Work Queue item delivered and
 * finished, and the conversation continued in a terminal with its approval mode carried.
 *
 * The agent is `e2e/fixtures/fake-gemini.mjs --acp`, a scripted Agent Client Protocol server
 * shaped like the frames recorded against Gemini CLI 0.72.1 - no model tokens, no Google API,
 * and no read of the operator's `~/.gemini` (the daemon's `GEMINI_CLI_HOME` is disposable).
 */

test.use({ viewport: { width: 1400, height: 900 }, daemonEnv: { MISSION_POLL_MS: "100" } });

const EVIDENCE = artifactsDir("gemini-sdk-session");

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

const flagToggle = (page: Page) => page.getByRole("button", { name: /^Gemini CLI and SDK:/ });

/** Every ACP request the fake received for one method, oldest first. */
function acp<T = Record<string, unknown>>(daemon: DaemonHandle, method: string): T[] {
  const prefix = `${method.replace(/\//g, "_")}-`;
  return recordsIn<{ params: T }>(join(daemon.recordDir, "gemini-acp"), (file) => file.startsWith(prefix)).map((r) => r.params);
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

async function enableAndDispatch(page: Page, daemon: DaemonHandle, intent: string): Promise<{ task: Task; session: Session }> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  await flagToggle(page).click();
  await expect(flagToggle(page)).toHaveAccessibleName("Gemini CLI and SDK: on");

  // No runtime is configured: an untouched installation starts Gemini on its embedded driver.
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

test("an embedded Gemini session streams, asks in the inbox, stops, queues work and continues in a terminal", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  // Keep this focused on queue delivery, without the one-minute human composer lease that
  // typing below would take. The composer-presence spec covers that gate.
  await page.route("**/composer-activity", (route) => route.fulfill({ json: { ok: true } }));
  const { task, session } = await enableAndDispatch(page, daemon, "GEMINI_ASK add a notes file");

  // Embedded: no pane, the ACP session id bound as the conversation, and the dispatch's
  // auto mode applied through `session/set_mode` rather than an argv flag.
  expect(session.runtime).toBe("sdk");
  expect(session.agent).toBe("gemini");
  const invocations = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "gemini"), () => true);
  expect(invocations.some((i) => i.argv[0] === "--acp")).toBe(true);
  expect(acp(daemon, "session/new")).toHaveLength(1);
  expect(acp<{ modeId: string }>(daemon, "session/set_mode").map((p) => p.modeId)).toEqual(["autoEdit"]);
  const prompt = acp<{ prompt: Array<{ text: string }> }>(daemon, "session/prompt")[0]!;
  expect(prompt.prompt.at(-1)!.text).toContain(task.intent);

  // The permission Gemini asked reaches the Attention Inbox, in Mission Control's rows.
  const inbox = await openInbox(page);
  const list = inbox.getByRole("listbox", { name: "Inbox items" });
  const item = list.getByRole("option", { name: /Gemini CLI wants to edit a file/ });
  await expect(item).toBeVisible();
  await item.click();
  const pane = inbox.getByRole("region", { name: "Selected item" });
  await expect(pane).toContainText("Writing to NOTES.md");
  await expect(pane).toContainText("Changes: add NOTES.md");
  await shoot(page, "permission-in-inbox");
  await pane.getByRole("button", { name: /Yes, and don't ask again/ }).click();
  await expect
    .poll(() => acp<{ outcome: string }>(daemon, "permission_answer").map((a) => a.outcome))
    .toEqual(["proceed_always"]);
  await page.keyboard.press("Escape");

  // The turn's reply, read back from the chat file Gemini CLI writes, in the conversation.
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await row.click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("Gemini wrote NOTES.md after proceed_always.")).toBeVisible();
  await expect(detail.locator("span.badge").first()).toHaveText("idle");
  await expect.poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.paneDialog ?? null).toBeNull();
  await shoot(page, "streamed-reply");

  // A running turn stops on request: `session/cancel`, and the cancelled turn shows as such.
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("Wait SLOWLY");
  await composer.press("Enter");
  await expect(detail.locator("span.badge").first()).toHaveText("working");
  const interrupted = await fetch(`${daemon.baseURL}/api/sessions/${session.id}/interrupt`, { method: "POST" });
  expect(interrupted.ok, await interrupted.text()).toBe(true);
  await expect.poll(() => acp(daemon, "session/cancel")).toHaveLength(1);
  await expect(detail.locator("span.badge").first()).toHaveText("idle");
  await expect(detail.getByText("[Request interrupted by user]", { exact: true })).toBeVisible();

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

  // Continue in a terminal: `gemini --resume <id>` with the approval mode it ran in.
  await detail.getByRole("tab", { name: "Conversation", exact: true }).click();
  await expect(detail.getByText("gemini answered: Summarize the notes file")).toBeVisible();
  const chooser = detail.locator(".conv-launch").getByRole("button", { name: /Gemini CLI/ });
  await expect(chooser).toBeEnabled();
  await chooser.click();
  const menu = detail.getByRole("menu", { name: /resume this conversation in/ });
  await expect(menu).toBeVisible();
  await shoot(page, "continue-in-terminal");
  await menu.getByRole("menuitem").filter({ hasText: "cmux" }).click();
  const commands = () =>
    recordsIn<{ argv?: unknown }>(daemon.recordDir, (file) => file.startsWith("cmux-"))
      .map((record) => {
        if (!Array.isArray(record.argv) || record.argv[0] !== "new-workspace") return "";
        const argv = record.argv as string[];
        const at = argv.indexOf("--command");
        return at >= 0 ? (argv[at + 1] ?? "") : "";
      })
      .filter(Boolean);
  await expect.poll(commands, { timeout: 15_000 }).toHaveLength(1);
  const launch = launchedCommand(commands()[0]!);
  expect(launch).toContain("fake-gemini");
  expect(launch).toContain(`'--resume' '${session.agentSessionId}' '--approval-mode' 'auto_edit'`);
});

test("an embedded Gemini session survives a daemon restart through session/load", async ({ dashboard: page, daemon }) => {
  test.setTimeout(150_000);
  const { task, session } = await enableAndDispatch(page, daemon, "say hello before the restart");
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title });
  await row.click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText("gemini answered: say hello before the restart")).toBeVisible();
  await expect(detail.locator("span.badge").first()).toHaveText("idle");

  await daemon.shutdown();
  await daemon.restart();

  // The successor reopens the same Gemini conversation rather than starting a new one.
  await expect
    .poll(() => acp<{ sessionId: string }>(daemon, "session/load").map((p) => p.sessionId), { timeout: 30_000 })
    .toEqual([session.agentSessionId]);
  expect(acp(daemon, "session/new")).toHaveLength(1);
  await expect
    .poll(async () => {
      const restored = (await sessions(daemon)).find((s) => s.task?.id === task.id);
      return restored ? { runtime: restored.runtime, agentSessionId: restored.agentSessionId, state: restored.state } : null;
    }, { timeout: 30_000 })
    .toEqual({ runtime: "sdk", agentSessionId: session.agentSessionId, state: "idle" });

  await page.reload();
  await row.click();
  await expect(detail.getByText("gemini answered: say hello before the restart")).toBeVisible();
  // History `session/load` replayed is not shown as new work.
  await expect(detail.getByText("replayed history")).toHaveCount(0);
  const composer = detail.getByPlaceholder(/^Reply to this session/);
  await composer.fill("and after it");
  await composer.press("Enter");
  await expect(detail.getByText("gemini answered: and after it")).toBeVisible();
  await shoot(page, "restored-after-restart");
});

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
  const { task, session } = await enableAndDispatch(page, daemon, "GEMINI_ASK add a notes file");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: task.title }).click();
  const detail = page.locator(".console-detail");
  await expect(detail).toBeVisible();
  const inbox = await openInbox(page);
  await expectContentClearsBorder(inbox);
  await inbox.getByRole("option", { name: /Gemini CLI wants to edit a file/ }).click();
  const pane = inbox.getByRole("region", { name: "Selected item" });
  await expect(pane).toContainText("Writing to NOTES.md");
  await expect(detail.locator(".pane-dialog")).toHaveCount(0);
  await expect(pane.locator(".pd-prompt")).toHaveCSS("white-space", "pre-wrap");
  await expect(pane).toContainText("answer here in the inbox");
  await pane.getByRole("button", { name: /3.*No$/ }).click();
  await expect.poll(() => acp(daemon, "permission_answer")).toEqual([{ outcome: "cancel" }]);
  await expect.poll(async () => (await sessions(daemon)).find((s) => s.id === session.id)?.paneDialog).toBeNull();
  await expect(pane.getByText("Writing to NOTES.md")).toHaveCount(0);
});
