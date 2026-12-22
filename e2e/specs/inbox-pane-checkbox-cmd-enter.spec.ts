import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Session, Task } from "../../src/shared/types.ts";

/**
 * What is at stake: a terminal-backed multi-select form (the checkbox form a pane shows for a
 * multi-select question) is an Inbox entry whose Submit answers is the entry's default, so
 * Cmd+Enter (or Ctrl+Enter) sends the ticked options exactly as the button does, once, and the
 * inbox stays open as it does for a click.
 *
 * The form comes from reading a terminal pane, which this suite has no terminal to produce, so the
 * dashboard's event stream is given the session's pane dialog (as `gemini-sdk-session.spec.ts` does
 * for its operator-only flag), and the submit route answers for the daemon, which records the body
 * it was sent. The dashboard, its keyboard handling and the request it makes are the real ones.
 */

const DIALOG = {
  prompt: "Which checks should run?",
  highlighted: 1,
  multiSelect: true,
  options: [
    { number: 1, label: "Alpha", checked: true },
    { number: 2, label: "Beta", checked: false },
    { number: 3, label: "Gamma", checked: false },
    { number: 4, label: "Type something." },
  ],
};

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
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

for (const chord of ["Meta+Enter", "Control+Enter"]) {
  test(`${chord} submits the ticked options of a terminal multi-select form, once`, async ({ dashboard: page, daemon }) => {
    test.setTimeout(180_000);
    await page.setViewportSize({ width: 1400, height: 900 });
    // Give the dashboard the pane's form for the session it is about to see.
    await page.addInitScript((dialog) => {
      const Native = window.EventSource;
      window.EventSource = class extends Native {
        constructor(url: string | URL, config?: EventSourceInit) {
          super(url, config);
          if (String(url) !== "/events") return;
          this.addEventListener("message", (event) => {
            const message = JSON.parse((event as MessageEvent).data);
            // The form stays on the session until the spec says the pane has taken the answer.
            const taken = (window as unknown as { __paneAnswered?: boolean }).__paneAnswered === true;
            const withForm = (session: { agent?: string; paneDialog?: unknown }) => { session.paneDialog = taken ? null : dialog; };
            if (message.type === "session_upsert") withForm(message.session);
            else if (message.type === "snapshot") for (const session of message.sessions ?? []) withForm(session);
            else return;
            Object.defineProperty(event, "data", { value: JSON.stringify(message) });
          });
        }
      } as typeof EventSource;
    }, DIALOG);
    const created = await api<Task>(daemon, "/api/tasks", {
      repoRoot: daemon.repo, title: "Pick the checks", intent: "pick the checks", kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
    });
    await expect.poll(async () => {
      const session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === created.id);
      return session?.agentSessionId ? session.state : null;
    }, { timeout: 60_000 }).toBe("idle");
    const bodies: unknown[] = [];
    await page.route("**/api/sessions/*/submit-options", async (route) => {
      bodies.push(route.request().postDataJSON());
      await route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ ok: true, outcome: "submitted" }) });
    });
    await page.reload();

    const inbox = await openInbox(page);
    const pane = inbox.getByRole("region", { name: "Selected item" });
    const form = pane.locator(".pane-dialog");
    await expect(form).toBeVisible({ timeout: 30_000 });
    const submit = form.getByRole("button", { name: "Submit answers" });
    await expect.soft(submit).toHaveAttribute("data-dialog-default", "keep-open");
    // Alpha starts ticked as the pane shows it; Gamma is ticked here, so the answer is not the default.
    await form.getByRole("checkbox", { name: /Gamma/ }).click();
    await expect(form.getByRole("checkbox", { name: /Gamma/ })).toBeChecked();

    await submit.focus();
    await page.keyboard.press(chord);
    await expect.poll(() => bodies.length).toBe(1);
    await page.waitForTimeout(500);
    expect(bodies).toHaveLength(1);
    const sent = JSON.stringify(bodies[0]);
    expect(sent).toContain('"label":"Alpha"');
    expect(JSON.parse(sent)).toMatchObject({ options: [
      { number: 1, label: "Alpha", checked: true },
      { number: 2, label: "Beta", checked: false },
      { number: 3, label: "Gamma", checked: true },
    ] });
    // Keeps its mouse behavior. The mocked submit never clears the form, so the pane takes the answer
    // here: the dialog leaves the session, the entry goes, and the inbox must stay open on its
    // all-clear line (a default without the keep-open value would close it).
    const sessionId = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === created.id)!.id;
    await page.evaluate(() => { (window as unknown as { __paneAnswered?: boolean }).__paneAnswered = true; });
    await api(daemon, `/api/sessions/${encodeURIComponent(sessionId)}/send`, { text: "carry on", submit: true });
    await expect(form).toHaveCount(0, { timeout: 30_000 });
    await expect(inbox).toBeVisible();
    await expect(pane).toContainText("You are all clear.");
  });
}
