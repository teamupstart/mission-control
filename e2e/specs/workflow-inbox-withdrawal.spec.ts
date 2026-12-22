import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { ServerEvent } from "../../src/shared/types.ts";
import type { WorkflowRunDetail } from "../../src/shared/workflow.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { api, seedOwedRun, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";
import { expect, test } from "../fixtures/test.ts";

type ToastWindow = Window & {
  workflowToastProbe: {
    toasts: Array<{ tag: string; closed: boolean }>;
    deferCloseTag?: string;
    pendingClose?: () => void;
  };
};
type StreamWindow = Window & { workflowStream: { disconnect: () => void; reconnect: () => void } };

test.use({ legacyInbox: false });

async function observeWorkflowToasts(page: Page, daemon: DaemonHandle): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  await api(daemon, "/api/ui/config", {
    alerts: { notifications: true, sound: false },
    inbox: { workflowRuns: { alerts: "hard" } },
  }, "PUT");
  await page.addInitScript(() => {
    const probe: ToastWindow["workflowToastProbe"] = { toasts: [] };
    (window as ToastWindow).workflowToastProbe = probe;
    window.Notification = class {
      static permission = "granted";
      static requestPermission = async () => "granted";
      private readonly record: ToastWindow["workflowToastProbe"]["toasts"][number];
      onclose: (() => void) | null = null;
      constructor(_title: string, options: NotificationOptions) {
        this.record = { tag: options.tag ?? "", closed: false };
        probe.toasts.push(this.record);
      }
      close() {
        this.record.closed = true;
        if (probe.deferCloseTag === this.record.tag) probe.pendingClose = () => this.onclose?.();
        else this.onclose?.();
      }
    } as unknown as typeof Notification;
  });
  await page.reload();
}

const workflowToasts = (page: Page, runId: string) => page.evaluate((id) =>
  (window as ToastWindow).workflowToastProbe.toasts.filter(toast => toast.tag.startsWith(`workflow-attention:${id}:`)), runId);

test("working withdraws a manual workflow card and desktop alert until the session stops", async ({ dashboard: page, daemon }) => {
  await observeWorkflowToasts(page, daemon);
  const { runId, sessionId } = await seedOwedRun(page, daemon);
  const toastState = async () => (await workflowToasts(page, runId)).map(toast => toast.closed);

  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const inboxButton = page.getByRole("button", { name: /^Inbox(?:,|$)/ });
  await inboxButton.click({ timeout: 20_000 });
  await expectContentClearsBorder(inbox);
  const card = page.getByRole("region", { name: "Workflow run: E2E workflow fixes" });
  const rows = inbox.getByRole("option").filter({ hasText: "E2E workflow fixes" });
  await expect(card).toContainText("waiting for resubmission");
  await expect.poll(toastState).toEqual([false]);
  const capture = async (name: string) => {
    if (process.env.MC_E2E_EVIDENCE === "1") {
      const dir = artifactsDir("workflow-inbox-withdrawal");
      mkdirSync(dir, { recursive: true });
      await page.mouse.move(0, 0);
      await page.screenshot({ path: join(dir, `${name}.png`) });
    }
  };
  await capture("before-work");

  await api(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/send`, {
    text: "E2E_HOLD_TURN_UNTIL_RELEASED Work on the review findings", submit: true, origin: "human",
  });
  await expect(card).toHaveCount(0);
  await expect.poll(toastState).toEqual([true]);
  const readRun = () => api<{ summary: { status: string; attention: unknown } }>(daemon, `/api/workflow-runs/${runId}`);
  await expect.poll(async () => (await readRun()).summary)
    .toMatchObject({ status: "waiting_for_session", attention: null });
  await capture("while-working");

  writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
  await expect.poll(toastState).toEqual([true, false]);
  if (!(await inbox.isVisible())) await inboxButton.click();
  if (!(await card.isVisible())) await rows.click();
  await expect(card).toContainText("waiting for resubmission");
});

test("a workflow stop discovered on reconnect has its own notification and closes on replacement", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        (window as StreamWindow).workflowStream = {
          disconnect: () => {
            this.close();
            this.dispatchEvent(new Event("error"));
          },
          // Keep the React tree mounted. A fresh real stream supplies both the snapshot
          // missed during the gap and all subsequent live workflow events.
          reconnect: () => {
            const replacement = new NativeEventSource(url, options);
            replacement.onopen = () => this.dispatchEvent(new Event("open"));
            replacement.onmessage = event => this.dispatchEvent(new MessageEvent("message", { data: event.data }));
            replacement.onerror = () => this.dispatchEvent(new Event("error"));
          },
        };
      }
    };
  });
  await observeWorkflowToasts(page, daemon);
  const { runId } = await seedOwedRun(page, daemon);
  const runPath = `/api/workflow-runs/${runId}`;
  const summary = async () => (await api<WorkflowRunDetail>(daemon, runPath)).summary;
  const currentTag = async () => {
    const key = (await summary()).attention?.stopKey;
    expect(key).toBeTruthy();
    return `workflow-attention:${key}`;
  };
  const toasts = () => workflowToasts(page, runId);
  const firstTag = await currentTag();
  await expect.poll(toasts).toEqual([{ tag: firstTag, closed: false }]);

  await page.evaluate(() => (window as StreamWindow).workflowStream.disconnect());
  await expect(page.locator(".pulse")).toHaveClass(/is-down/);
  await api(daemon, `${runPath}/resubmit`, { requestId: "notification-round-2", resubmitUnchanged: true });
  await expect.poll(summary, { timeout: 40_000 }).toMatchObject({
    round: 2, status: "waiting_for_session", attention: { need: "owed" },
  });
  const secondTag = await currentTag();
  expect(secondTag).not.toBe(firstTag);
  expect(await toasts()).toEqual([{ tag: firstTag, closed: false }]);

  await page.evaluate(() => (window as StreamWindow).workflowStream.reconnect());
  await expect.poll(toasts).toEqual([{ tag: firstTag, closed: true }, { tag: secondTag, closed: false }]);
  expect(await page.evaluate(() =>
    (window as ToastWindow).workflowToastProbe.toasts.some(toast => toast.tag === "reconnect-catchup"))).toBe(false);

  await page.evaluate(tag => { (window as ToastWindow).workflowToastProbe.deferCloseTag = tag; }, secondTag);
  const refused = await page.request.post(daemon.baseURL + runPath + "/resubmit", {
    data: { requestId: "notification-round-3", resubmitUnchanged: true },
  });
  expect(refused.status()).toBe(409);
  expect(await refused.json()).toMatchObject({ code: "workflow_round_limit" });
  await expect.poll(summary).toMatchObject({ status: "blocked", phase: "round_limit", attention: { need: "hard" } });
  const hardTag = await currentTag();
  await expect.poll(toasts).toEqual([
    { tag: firstTag, closed: true }, { tag: secondTag, closed: true }, { tag: hardTag, closed: false },
  ]);

  // The old OS close event can arrive after the replacement has been registered.
  const deliveredClose = await page.evaluate(() => {
    const { pendingClose } = (window as ToastWindow).workflowToastProbe;
    if (!pendingClose) return false;
    pendingClose();
    return true;
  });
  expect(deliveredClose).toBe(true);
  await api(daemon, `${runPath}/cancel`, { requestId: "notification-finish" });
  await expect.poll(toasts).toEqual([
    { tag: firstTag, closed: true }, { tag: secondTag, closed: true }, { tag: hardTag, closed: true },
  ]);
});

test("a workflow run from an older daemon still raises a desktop alert when blocked", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await page.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        if (String(url) !== "/events") return;
        this.addEventListener("message", event => {
          const frame = JSON.parse(event.data) as ServerEvent;
          if (frame.type !== "workflow_run_upsert" || frame.run.attention === undefined) return;
          // Exercise the real alert consumer with the older daemon's summary shape.
          event.stopImmediatePropagation();
          delete frame.run.attention;
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(frame) }));
        });
      }
    };
  });
  await observeWorkflowToasts(page, daemon);
  const { runId } = await seedRoundLimitedRun(page, daemon);
  await expect.poll(() => page.evaluate(id => (window as ToastWindow).workflowToastProbe.toasts
    .filter(toast => toast.tag === `workflow:${id}:blocked`).length, runId)).toBe(1);
});
