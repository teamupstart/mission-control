import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";
import { loadModv2Inbox } from "../fixtures/modv2-inbox.ts";
import type { InboxController } from "../../src/modv2/hooks/inbox-controller.ts";
import type { InboxElements } from "../../src/modv2/hooks/inbox-draw.ts";
import type { InboxActions } from "../../src/modv2/hooks/inbox-view.ts";

/**
 * What is at stake: a person running Claude Code in a terminal, with Mission Control's inbox pane
 * beside the chat and no desktop app open, must be able to see why a workflow run is blocked, pick
 * a fix, choose how many repair rounds to grant, and run it from the keyboard.
 *
 * The pane is drawn by Claude Code, which a browser cannot drive. So this spec stands the pane's
 * real view (`inboxNodes`) and real drawing (`drawInbox`) up as DOM and drives it as the person
 * does: reads the text, focuses buttons and presses them. Everything behind it is real: the built
 * daemon, its `/dispatch/*` routes including `POST /dispatch/workflow-fixes`, a workflow run driven
 * into its repair limit through the dashboard, and the mod's own controller and client. The page
 * only stands in for the terminal's paint. No model is called.
 */

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();
const SESSION = "e2e-headless-fixes";

interface El { type: "Box" | "Text" | "Button" | "Input"; props: Record<string, unknown> }
const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

const PAGE = `<!doctype html><meta charset="utf-8"><title>Mission Control inbox pane</title><style>
body{margin:0;background:#16181d;color:#d7dae0;font:14px/1.5 ui-monospace,Menlo,monospace;padding:16px}
#pane{border:1px solid #2b2f38;border-radius:6px;padding:8px 12px;background:#1b1e24;max-width:70ch}
[data-theme=warning]{color:#e5b567}[data-theme=error]{color:#f0717a}[data-theme=success]{color:#7ec699}
[data-dim=true]{opacity:.55}[data-bold=true]{font-weight:700}
button{all:unset;cursor:pointer;white-space:pre}button:focus-visible{outline:1px solid #8ab4f8}
input{background:#16181d;color:inherit;border:0;border-bottom:1px solid #3a4050;font:inherit;width:40ch}
span,div{white-space:pre-wrap}
</style><div id="pane" aria-label="Mission Control inbox"></div>`;

async function stand(page: Page, daemon: DaemonHandle): Promise<{ ctl: InboxController; render: () => Promise<void>; holdPolls: () => void }> {
  // Scheduled inbox reads can be held, so a spec that changes the run elsewhere decides when the pane reads again.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let held = false;
  const { createInboxController, drawInbox, fetchInbox, fetchResidents, inboxNodes, postAnswer, postResidentAction, postSend, postWorkflowFix, registerSession } = await loadModv2Inbox();
  await page.setContent(PAGE);
  const handlers = new Map<number, () => unknown>();
  const typed = new Map<number, (v: string) => void>();
  const submitted = new Map<number, (v: string) => unknown>();
  const host = {
    fetch: async (path: string, init?: { method?: "GET" | "POST"; body?: unknown }) => {
      const response = await fetch(`${daemon.baseURL}${path}`, {
        method: init?.method ?? "GET",
        headers: { "content-type": "application/json", "x-harness-token": token(daemon), "x-harness-surface": "mod" },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      return { status: response.status, text: await response.text() };
    },
  };
  const caller = { sessionId: SESSION, cwd: daemon.repo };
  let render: () => Promise<void> = async () => undefined;
  const ctl = createInboxController({
    register: () => registerSession(host as never, {
      sessionId: SESSION, harness: "claude", cwd: daemon.repo, clientVersion: "1.0.0", source: "resume", entrypoint: "cli",
      interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
    } as never),
    inbox: () => fetchInbox(host as never, { repoRoot: null, sessionId: SESSION }),
    residents: () => fetchResidents(host as never, { repoRoot: null, sessionId: SESSION }),
    transcript: async () => ({ kind: "error", status: 404 }),
    launchContext: async () => ({ kind: "error", status: 404 }),
    send: (taskId, text) => postSend(host as never, taskId, { sessionId: SESSION, text }),
    answer: (request) => postAnswer(host as never, { ...request, ...caller }),
    residentAction: (runId, action) => postResidentAction(host as never, runId, action, caller as never),
    fix: (request) => postWorkflowFix(host as never, { ...request, ...caller }),
    after: (ms, fn) => {
      if (held) return { cancel: () => undefined };
      const timer = setTimeout(fn, ms);
      timers.add(timer);
      return { cancel: () => clearTimeout(timer) };
    },
    now: async () => Date.now(),
    redraw: () => void render(),
    log: () => undefined,
  });

  const noop = () => undefined;
  const actions = {
    selectTab: (tab) => ctl.selectTab(tab), follow: noop, back: noop, setDraft: noop, send: noop, setAnswerDraft: noop,
    answer: noop, approve: noop, toggleChanges: noop, setChangesDraft: noop, requestChanges: noop, residentAction: noop,
    formChoose: noop, formRewrite: noop, formWriting: noop, setFormDraft: noop, formStep: noop, formSubmit: noop, formDismiss: noop,
    toggleSheet: noop, toggleLaunch: noop, toggleLaunchSection: noop,
    fixCount: (fix, delta) => ctl.fixCount(fix, delta),
    fixAsk: (fix) => ctl.fixAsk(fix),
    fixCancel: () => ctl.fixCancel(),
    setFixPhrase: (text) => ctl.setFixPhrase(text),
    fixRun: (fix, phrase) => ctl.fixRun(fix, phrase),
    dismissNotice: () => ctl.dismissNotice(),
  } as InboxActions;

  const make = (type: El["type"]) => (props: Record<string, unknown>): El => ({ type, props });
  const ui = { Box: make("Box"), Text: make("Text"), Button: make("Button"), Input: make("Input") } as unknown as InboxElements;
  let next = 0;
  const html = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(html).join("");
    if (typeof value === "string") return escapeHtml(value);
    if (!value || typeof value !== "object") return "";
    const el = value as El;
    const p = el.props;
    if (el.type === "Box") {
      const style = `display:flex;flex-direction:${p.flexDirection ?? "row"};gap:${typeof p.gap === "number" ? p.gap : 0}ch;flex-wrap:${p.flexWrap ?? "nowrap"}`;
      return `<div style="${style}">${html(p.children)}</div>`;
    }
    if (el.type === "Text") return `<span data-theme="${p.color ?? ""}" data-dim="${p.dimColor === true}" data-bold="${p.bold === true}">${html(p.children)}</span>`;
    if (el.type === "Button") {
      const id = next++;
      handlers.set(id, p.onPress as () => unknown);
      const inner = p.children !== undefined ? html(p.children) : escapeHtml(String(p.label ?? ""));
      return `<button type="button" aria-label="${escapeHtml(String(p.label ?? ""))}" data-id="${id}" data-key="${escapeHtml(String(p.key ?? ""))}" data-hotkey="${p.hotkey ?? ""}" data-dim="${p.dimColor === true}">${inner}</button>`;
    }
    const id = next++;
    typed.set(id, p.onInput as (v: string) => void);
    submitted.set(id, p.onSubmit as (v: string) => unknown);
    return `<input data-id="${id}" data-key="${escapeHtml(String(p.key ?? ""))}" aria-label="${escapeHtml(String(p.placeholder ?? ""))}" placeholder="${escapeHtml(String(p.placeholder ?? ""))}" value="${escapeHtml(String(p.value ?? ""))}">`;
  };

  render = async () => {
    handlers.clear(); typed.clear(); submitted.clear(); next = 0;
    const nodes = inboxNodes(ctl.snapshot(), 60, actions);
    const tree = ui.Box({ flexDirection: "column", children: drawInbox(ui, nodes) });
    if (page.isClosed()) return;
    await page.evaluate((markup) => {
      const active = (document.activeElement as HTMLElement | null)?.dataset?.key ?? null;
      document.getElementById("pane")!.innerHTML = markup;
      if (active) document.querySelector<HTMLElement>(`[data-key="${CSS.escape(active)}"]`)?.focus();
    }, html(tree));
  };

  await page.exposeFunction("__press", async (id: number) => { await handlers.get(id)?.(); await render(); });
  await page.exposeFunction("__input", (id: number, value: string) => { typed.get(id)?.(value); });
  await page.exposeFunction("__submit", async (id: number, value: string) => { await submitted.get(id)?.(value); await render(); });
  await page.evaluate(() => {
    const w = window as unknown as { __press: (id: number) => Promise<void>; __input: (id: number, v: string) => void; __submit: (id: number, v: string) => Promise<void> };
    document.addEventListener("click", (e) => {
      const b = (e.target as HTMLElement).closest("button");
      if (b) void w.__press(Number(b.dataset.id));
    });
    document.addEventListener("input", (e) => {
      const i = e.target as HTMLInputElement;
      if (i.tagName === "INPUT") w.__input(Number(i.dataset.id), i.value);
    });
    // Enter on a focused button presses it, and on a field submits it: the engine's own keys. No letter does anything.
    document.addEventListener("keydown", (e) => {
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT") {
        if (e.key === "Enter") void w.__submit(Number(target.dataset.id), (target as HTMLInputElement).value);
        return;
      }
      if (e.key === "Enter" && target.tagName === "BUTTON") { e.preventDefault(); (target as HTMLButtonElement).click(); }
    });
  });
  const holdPolls = (): void => {
    held = true;
    for (const timer of timers) clearTimeout(timer);
  };
  return { ctl, render, holdPolls };
}

const shot = async (page: Page, name: string): Promise<void> => {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = artifactsDir("headless-workflow-fixes-pane");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
};

const budgetOf = async (daemon: DaemonHandle, runId: string): Promise<number> =>
  (await api<{ run: { maxRepairRounds: number } }>(daemon, `/api/workflow-runs/${runId}`)).run.maxRepairRounds;

async function openBlocked(page: Page, daemon: DaemonHandle) {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: true }, "PUT");
  const seeded = await seedRoundLimitedRun(page, daemon);
  const { ctl, render, holdPolls } = await stand(page, daemon);
  ctl.setShown(true);
  ctl.selectTab("needs-you");
  const pane = page.getByLabel("Mission Control inbox");
  await expect(pane.getByText("no repairs left")).toBeVisible({ timeout: 30_000 });
  return { ...seeded, ctl, render, pane, holdPolls };
}

test("a blocked run's fixes are read, counted, confirmed and run from the keyboard, and the card is read again afterwards", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  const { runId, pane } = await openBlocked(page, daemon);
  const before = await budgetOf(daemon, runId);

  // The dashboard's grant is first, with its explanation readable before it is run; the budget is spent, so the card asks for attention.
  await expect(pane.getByText(/^Fix\s+Grant \d+ more rounds/)).toBeVisible();
  await expect(pane.getByText(/Rounds to add: \d+/)).toBeVisible();
  await expect(pane.getByText(/R\d+\/\d+ · no repairs left/)).toBeVisible();
  const run = pane.getByRole("button", { name: /^Grant \d+ rounds?$/ });
  await expect(run).toHaveAttribute("data-hotkey", "");
  await shot(page, "01-blocked-with-the-grant-first");

  // The count: down to 1 and no lower, then up to 3.
  const fewer = pane.getByRole("button", { name: "Fewer rounds" });
  const more = pane.getByRole("button", { name: "More rounds" });
  for (let i = 0; i < 8; i++) await fewer.click();
  await expect(pane.getByText(/Rounds to add: 1\b/)).toBeVisible();
  await more.click();
  await more.click();
  await expect(pane.getByText(/Rounds to add: 3\b/)).toBeVisible();

  // Enter on the focused button asks first: nothing is granted, and backing out sends nothing.
  await pane.getByRole("button", { name: "Grant 3 rounds" }).focus();
  await page.keyboard.press("Enter");
  await expect(pane.getByRole("button", { name: "Grant the rounds" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "Cancel" })).toBeVisible();
  await shot(page, "02-confirmation");
  await pane.getByRole("button", { name: "Cancel" }).click();
  await expect(pane.getByRole("button", { name: "Grant the rounds" })).toHaveCount(0);
  expect(await budgetOf(daemon, runId)).toBe(before);

  // Confirm: the run's limit rises by exactly the count chosen, and the fixes go with the block.
  await pane.getByRole("button", { name: "Grant 3 rounds" }).click();
  await pane.getByRole("button", { name: "Grant the rounds" }).click();
  await expect.poll(() => budgetOf(daemon, runId), { timeout: 20_000 }).toBe(before + 3);
  const notice = pane.getByRole("button", { name: "Dismiss" });
  await expect(notice).toContainText('Added 3 rounds to "Hold a Session for the Workflow Fixes Spec"');
  // The card is read again: the grant is gone and the budget is no longer spent. The daemon hands a
  // granted preview run back to the resume move, which needs the dashboard's evidence composer, so the
  // card says so with no control, exactly as the dashboard does.
  await expect(pane.getByText(/Rounds to add/)).toHaveCount(0);
  await expect(pane.getByRole("button", { name: /^Grant \d+ rounds?$/ })).toHaveCount(0);
  await expect(pane.getByText("no repairs left")).toHaveCount(0);
  await expect(pane.getByText("Do this one in Mission Control ↗")).toBeVisible();
  await shot(page, "03-granted-active-again");

  // The result is a status notice: a click closes it.
  await notice.click();
  await expect(pane.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
});

test("running an old offer after the run was fixed elsewhere says it moved on, grants nothing, and refreshes the card", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  const { runId, pane, holdPolls } = await openBlocked(page, daemon);
  const before = await budgetOf(daemon, runId);

  // Fixed on the dashboard first, while the pane still shows the offer it read.
  // The pane reads nothing in between, so the fix handler is what finds out and refreshes the card.
  holdPolls();
  await api(daemon, `/api/workflow-runs/${runId}/grant-rounds`, { requestId: "e2e-elsewhere-grant", rounds: 2 });
  expect(await budgetOf(daemon, runId)).toBe(before + 2);

  await pane.getByRole("button", { name: /^Grant \d+ rounds?$/ }).click();
  await pane.getByRole("button", { name: "Grant the rounds" }).click();

  const notice = pane.getByRole("button", { name: "Dismiss" });
  await expect(notice).toContainText("This run already moved on, so nothing was granted.");
  expect(await budgetOf(daemon, runId), "the pane's grant added nothing").toBe(before + 2);
  // The card is read again: the stale grant is no longer offered.
  await expect(pane.getByText(/Rounds to add/)).toHaveCount(0);
  await expect(pane.getByRole("button", { name: /^Grant \d+ rounds?$/ })).toHaveCount(0);
  await shot(page, "04-moved-on");

  // The keyboard reaches Dismiss too.
  await notice.focus();
  await page.keyboard.press("Enter");
  await expect(pane.getByRole("button", { name: "Dismiss" })).toHaveCount(0);
});
