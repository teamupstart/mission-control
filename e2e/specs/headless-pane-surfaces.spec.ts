import { mkdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { createModCore } from "../../src/mod/core.ts";
import { drawBand, drawNodes, type PaneElements } from "../../src/mod/pane/draw.ts";
import { createPaneController, renderPane } from "../../src/mod/pane/index.ts";
import type { ModBand, ModPanePlacement } from "../../src/mod/host.ts";
import type { Session } from "../../src/shared/types.ts";

/**
 * What is at stake: the Claude Code mod's Mission Control pane is drawn by Claude Code, a terminal
 * surface a browser cannot drive. What a person reads and presses there is the pane's real view
 * (`renderPane`) drawn through the real element mapping (`drawNodes` and `drawBand`), so this spec
 * stands those elements up as DOM in a browser page and drives them like the person does: reads the
 * text, presses the buttons and the hotkeys, and types in the fields.
 *
 * Everything behind the pane is real: the built daemon, its `/dispatch/*` routes, the mod's own core
 * and controller registering a home session, a task started through the dispatch draft route, a
 * question filed on the channel `request_input` uses, an answer and a chat message delivered to the
 * suite's fake agent. Nothing here spends model tokens. The page only stands in for the terminal's
 * paint: a `Button`'s hotkey and an `Input`'s Enter are the engine's job, so the page does them the
 * way the engine documents.
 */

const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

const dispatchPost = async <T>(daemon: DaemonHandle, path: string, body: unknown): Promise<T> => {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon), "x-harness-surface": "mod" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
};

async function enable(daemon: DaemonHandle, id: string): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled: true }, "PUT");
}

/* ------------------------------------------------------------------ the page that stands in for the terminal */

interface El { type: "Box" | "Text" | "Button" | "Input"; props: Record<string, unknown> }

const escapeHtml = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

const PAGE = `<!doctype html><meta charset="utf-8"><title>Mission Control pane</title><style>
body{margin:0;background:#16181d;color:#d7dae0;font:14px/1.5 ui-monospace,Menlo,monospace;padding:16px}
#band,#pane{border:1px solid #2b2f38;border-radius:6px;padding:8px 12px;margin-bottom:12px;background:#1b1e24;max-width:110ch}
[data-theme=warning]{color:#e5b567}[data-theme=error]{color:#f0717a}[data-theme=claude]{color:#d4906b}[data-theme=success]{color:#7ec699}[data-theme=suggestion]{color:#8ab4f8}
[data-dim=true]{opacity:.55}[data-bold=true]{font-weight:700}
button{all:unset;cursor:pointer;white-space:pre}button:focus-visible{outline:1px solid #8ab4f8}
button[data-primary=true]{color:#8ab4f8;font-weight:700}button[data-dim=true]{opacity:.6}
input{background:#16181d;color:inherit;border:0;border-bottom:1px solid #3a4050;font:inherit;width:60ch}
span,div{white-space:pre}
</style><div id="band" aria-label="Band"></div><div id="pane" aria-label="Mission Control pane"></div>`;

interface Harness {
  /** Redraws the pane and the band from the controller's current state. */
  render: () => Promise<void>;
  band: () => ModBand | undefined;
  notices: string[];
}

async function stand(page: Page, daemon: DaemonHandle, cwd: string): Promise<{ h: Harness; core: ReturnType<typeof createModCore>; ctl: ReturnType<typeof createPaneController>; placement: (p: ModPanePlacement, columns: number) => void }> {
  await page.setContent(PAGE);
  const handlers = new Map<number, () => unknown>();
  const typed = new Map<number, (v: string) => void>();
  const submitted = new Map<number, (v: string) => unknown>();
  let band: ModBand | undefined;
  const notices: string[] = [];
  let placement: ModPanePlacement = "dock";
  let columns = 110;
  let paneIsOpen = false;

  const host = {
    fetch: async (path: string, init?: { method?: "GET" | "POST"; body?: unknown }) => {
      const response = await fetch(`${daemon.baseURL}${path}`, {
        method: init?.method ?? "GET",
        headers: { "content-type": "application/json", "x-harness-token": token(daemon), "x-harness-surface": "mod" },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      });
      return { status: response.status, text: await response.text() };
    },
    notice: (text: string) => void notices.push(text),
    toast: () => undefined,
    band: (b: ModBand | undefined) => { band = b; },
    banner: () => undefined,
    hint: () => undefined,
    clockEvery: (ms: number, tick: () => void | Promise<void>) => {
      const timer = setInterval(() => void Promise.resolve(tick()).catch(() => undefined), ms);
      return () => clearInterval(timer);
    },
    paneOpen: async () => { paneIsOpen = true; core.paneStateChanged(); return { isPlaced: true }; },
    paneClose: () => { paneIsOpen = false; core.paneStateChanged(); },
    paneIsOpen: () => paneIsOpen,
    paneState: { set: async () => undefined },
  };

  let ctlRef: ReturnType<typeof createPaneController> | null = null;
  const core = createModCore(host, {
    sessionId: "e2e-home-session", cwd, modVersion: "0.0.0-e2e", source: "startup", entrypoint: "cli", interactive: true,
  }, { onTick: () => ctlRef?.tick(), onGlanceCleared: () => ctlRef?.leaveChat({ paneClosing: true }) });
  let render: () => Promise<void> = async () => undefined;
  const ctl = createPaneController({
    host, sessionId: "e2e-home-session", cwd,
    repoRoot: () => core.repoRoot(), getInbox: () => core.inbox(), refresh: () => core.tick(),
    redraw: () => void render(),
  });
  ctlRef = ctl;

  const make = (type: El["type"]) => (props: Record<string, unknown>): El => ({ type, props });
  const ui: PaneElements = { Box: make("Box"), Text: make("Text"), Button: make("Button"), Input: make("Input") };
  const colour = (props: Record<string, unknown>): string =>
    `data-theme="${props.color ?? ""}" data-dim="${props.dimColor === true}" data-bold="${props.bold === true}"`;
  let next = 0;
  const html = (value: unknown): string => {
    if (Array.isArray(value)) return value.map(html).join("");
    if (typeof value === "string") return escapeHtml(value);
    if (!value || typeof value !== "object") return "";
    const el = value as El;
    const p = el.props;
    // A background on any element is kept as a visible marker, so a test can see one if the mod ever sets it.
    const bg = Object.keys(p).some((key) => /background/i.test(key)) ? ' data-background="true"' : "";
    if (el.type === "Box") {
      const style = `display:flex;flex-direction:${p.flexDirection ?? "row"};justify-content:${p.justifyContent ?? "flex-start"};gap:${typeof p.gap === "number" ? p.gap : 0}ch;flex-wrap:${p.flexWrap ?? "nowrap"}`;
      return `<div data-box="${p.justifyContent ?? ""}"${bg} style="${style}">${html(p.children)}</div>`;
    }
    if (el.type === "Text") return `<span ${colour(p)}${bg}>${html(p.children)}</span>`;
    if (el.type === "Button") {
      const id = next++;
      handlers.set(id, p.onPress as () => unknown);
      const inner = p.children !== undefined ? html(p.children) : escapeHtml(String(p.label ?? ""));
      return `<button type="button"${bg} data-id="${id}" data-key="${escapeHtml(String(p.key ?? ""))}" data-hotkey="${p.hotkey ?? ""}" data-primary="${p.variant === "primary"}" data-dim="${p.dimColor === true}" data-autofocus="${p.autoFocus === true}">${inner}</button>`;
    }
    const id = next++;
    typed.set(id, p.onInput as (v: string) => void);
    submitted.set(id, p.onSubmit as (v: string) => unknown);
    return `<input data-id="${id}" data-key="${escapeHtml(String(p.key ?? ""))}" aria-label="${escapeHtml(String(p.placeholder ?? ""))}" placeholder="${escapeHtml(String(p.placeholder ?? ""))}" value="${escapeHtml(String(p.value ?? ""))}">`;
  };

  render = async () => {
    handlers.clear(); typed.clear(); submitted.clear(); next = 0;
    const view = renderPane(host, { placement, bodyColumns: columns, tab: ctl.view().tab, ctl });
    // A closed pane draws nothing, as the engine takes it away; its state stays in the controller.
    const pane = paneIsOpen ? html(drawNodes(ui, view)) : "";
    const bandHtml = band ? html(drawBand(ui, band, () => void core.togglePane())) : "";
    if (page.isClosed()) return;
    await page.evaluate(([p, b]) => {
      const active = (document.activeElement as HTMLInputElement | null)?.dataset?.key ?? null;
      const cursor = (document.activeElement as HTMLInputElement | null)?.selectionStart ?? null;
      document.getElementById("pane")!.innerHTML = p!;
      document.getElementById("band")!.innerHTML = b!;
      document.getElementById("band")!.style.display = b ? "block" : "none";
      if (active) {
        const again = document.querySelector<HTMLElement>(`[data-key="${CSS.escape(active)}"]`);
        again?.focus();
        if (again instanceof HTMLInputElement && cursor !== null) again.setSelectionRange(cursor, cursor);
      } else {
        // The ring starts on the button the view marks, as the engine's autoFocus does.
        document.querySelector<HTMLElement>('[data-autofocus="true"]')?.focus();
      }
    }, [pane, bandHtml] as const);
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
    // The engine fires a Button's hotkey while no field has the focus, and an Input's Enter submits it.
    document.addEventListener("keydown", (e) => {
      const target = e.target as HTMLElement;
      if (target.tagName === "INPUT") {
        if (e.key === "Enter") void w.__submit(Number(target.dataset.id), (target as HTMLInputElement).value);
        return;
      }
      if (e.key === "Enter" && target.tagName === "BUTTON") { e.preventDefault(); (target as HTMLButtonElement).click(); return; }
      const hot = document.querySelector<HTMLButtonElement>(`button[data-hotkey="${CSS.escape(e.key)}"]`);
      if (hot) hot.click();
    });
  });

  const h: Harness = { render, band: () => band, notices };
  return { h, core, ctl, placement: (p, c) => { placement = p; columns = c; } };
}

async function startWorker(daemon: DaemonHandle, sessionId: string): Promise<{ taskId: string; session: Session }> {
  const draft = await dispatchPost<{ draftId: string }>(daemon, "/dispatch/drafts", { sessionId, kind: "ship", words: "add a linter to CI", workflowId: "none" });
  const started = await dispatchPost<{ taskId: string; started: boolean }>(daemon, `/dispatch/drafts/${draft.draftId}/confirm`, { sessionId, choice: "start" });
  expect(started.started).toBe(true);
  let session!: Session;
  await expect.poll(async () => {
    session = (await api<Session[]>(daemon, "/api/sessions")).find((s) => s.task?.id === started.taskId)!;
    return session?.agentSessionId ? session.state : null;
  }, { timeout: 60_000 }).toBe("idle");
  return { taskId: started.taskId, session };
}

async function ask(daemon: DaemonHandle, cwd: string, title: string): Promise<{ id: string }> {
  const res = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": token(daemon) },
    body: JSON.stringify({
      env: {}, cwd, asyncCapable: true, kind: "input", title, body: title, snoozable: true,
      decisions: [{ id: "q", question: title, allowOther: true, options: [
        { id: "o0", label: "biome", detail: "lint and format" }, { id: "o1", label: "eslint", detail: "type-aware rules" },
      ] }],
    }),
  });
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as { id: string };
}

const QUESTION = "Which linter should this repo use?";
const shot = async (page: Page, name: string): Promise<void> => {
  if (process.env.MC_E2E_EVIDENCE !== "1") return;
  const dir = artifactsDir("headless-pane-surfaces");
  mkdirSync(dir, { recursive: true });
  await page.screenshot({ path: join(dir, `${name}.png`), fullPage: true });
};

test("the pane's Needs you, Tasks, Workflows, Residents, chat and band, driven through the real daemon", async ({ page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon, "headless-mode");

  const { h, core, ctl, placement } = await stand(page, daemon, daemon.repo);
  await core.start();
  expect(core.phase()).toBe("active");
  await core.tick();
  const { taskId, session } = await startWorker(daemon, "e2e-home-session");
  await core.tick();
  await h.render();
  const pane = page.getByLabel("Mission Control pane");

  // Nothing waits yet: Needs you says so, the band is the dim idle row with its pane toggle (Close, the pane being open), and the four tabs are offered with their keys.
  await expect(pane.getByText("Nothing needs you right now.")).toBeVisible();
  await expect(page.locator("#band")).toContainText("0 waiting");
  await expect(page.locator("#band").getByRole("button", { name: "1 Close" })).toBeVisible();
  for (const tab of ["i Needs you", "t Tasks", "w Workflows", "r Residents"]) await expect(pane.getByRole("button", { name: tab })).toBeVisible();

  // A worker asks a question. The band and the row appear; the first row is open in place, answers on one row.
  await ask(daemon, session.cwd!, QUESTION);
  await expect.poll(async () => { await core.tick(); return core.inbox()?.needsYou.length ?? 0; }, { timeout: 30_000 }).toBe(1);
  await h.render();
  const band = page.locator("#band");
  await expect(band).toBeVisible();
  await expect(band).toContainText("Mission Control");
  await expect(band).toContainText("1 waiting");
  await expect(band.getByRole("button", { name: "1 Close" })).toBeVisible();
  // The glyph is the worst state, and it is text: it reads without colour. Colour sits on the counts, never on the row.
  await expect(band.locator('[data-theme="warning"]').first()).toBeVisible();
  await expect(band.locator("[data-background]")).toHaveCount(0);
  await expect(page.locator("#band[data-background], #pane [data-background]")).toHaveCount(0);

  await expect(pane).toContainText(`THIS REPO ${basename(daemon.repo)} · 1`);
  await expect(pane).not.toContainText("OTHER REPOS");
  await expect(pane.getByText("Needs you · 1")).toBeVisible();
  await expect(pane.getByRole("button", { name: /^▲ .*Add a linter|^▲ add a linter/i }).or(pane.getByRole("button", { name: /^▲ / })).first()).toBeVisible();
  await expect(pane.getByText(QUESTION, { exact: false }).first()).toBeVisible();
  await expect(pane.getByRole("button", { name: "1 biome" })).toBeVisible();
  await expect(pane.getByRole("button", { name: "2 eslint" })).toBeVisible();
  await expect(pane.getByText("↑↓ move · 1-9 answer · c chat")).toBeVisible();
  // A task id is never on screen.
  await expect(page.locator("#pane")).not.toContainText(taskId);
  // The answers share one row, and the right-hand column of a row is aligned by the Box row layout.
  await expect(pane.locator('[data-box="space-between"]').first()).toBeVisible();
  const answers = pane.getByRole("button", { name: "1 biome" });
  const second = pane.getByRole("button", { name: "2 eslint" });
  expect((await answers.boundingBox())!.y).toBeCloseTo((await second.boundingBox())!.y, 0);
  await shot(page, "needs-you-open");

  // Inline, the same item is expanded under a short count line.
  placement("inline", 70);
  await h.render();
  await expect(pane.getByText("Needs you · 1")).toBeVisible();
  await expect(pane.getByRole("button", { name: "1 biome" })).toBeVisible();
  placement("dock", 110);
  await h.render();

  // Chat: c opens the worker's conversation with the question pinned and a visible Back.
  await page.keyboard.press("c");
  await expect(pane.getByText(/^Chat with /)).toBeVisible();
  await expect(pane.getByText(`▲ ${QUESTION}`, { exact: false })).toBeVisible();
  await expect(pane.getByRole("button", { name: "b Back" })).toBeVisible();
  await expect(pane.getByText("Enter send · b back · Esc back")).toBeVisible();
  const message = pane.getByRole("textbox", { name: "Message the worker" });
  await message.fill("  Prefer eslint, please  ");
  await message.press("Enter");
  // The words reach the worker (delivered word for word; the daemon tests pin the whitespace), and its reply shows on the next read.
  await expect(pane.getByText(/Sent to ".*"\./)).toBeVisible({ timeout: 15_000 });
  await expect(async () => {
    await core.tick();
    await h.render();
    await expect(pane.getByText(/Mock reply to: Prefer eslint, please/)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 45_000 });
  await shot(page, "chat");
  await message.fill("saved during disconnect");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "headless-mode", enabled: false }, "PUT");
  await core.tick();
  await h.render();
  await expect(message).toHaveCount(0);
  await enable(daemon, "headless-mode");
  await core.tick();
  await core.tick();
  await h.render();
  await expect(pane.getByText(/^Chat with /)).toHaveCount(0);
  await expect(pane.getByRole("button", { name: "1 biome" })).toBeVisible();
  await page.keyboard.press("c");
  await expect(message).toHaveValue("saved during disconnect");
  // Back always returns to the list, with the draft safe.
  await pane.getByRole("button", { name: "b Back" }).click();
  await expect(pane.getByRole("button", { name: "1 biome" })).toBeVisible();

  // Answer with a digit: the answer is posted, the item leaves and the band drops to the idle row.
  await page.keyboard.press("2");
  await expect(pane.getByText(/Sent to ".*": eslint/)).toBeVisible({ timeout: 15_000 });
  await expect.poll(async () => { await core.tick(); return core.inbox()?.needsYou.length ?? 0; }, { timeout: 30_000 }).toBe(0);
  await h.render();
  await expect(pane.getByText("Nothing needs you right now.")).toBeVisible();
  await expect(page.locator("#band")).toContainText("0 waiting");
  await expect(page.locator("#band").getByRole("button", { name: "1 Close" })).toBeVisible();

  // The one toggle: pressing Close closes the pane (its state is kept) and the label reads Open; pressing again opens it.
  await page.locator("#band").getByRole("button", { name: "1 Close" }).click();
  await expect(async () => {
    await h.render();
    await expect(page.locator("#band").getByRole("button", { name: "1 Open" })).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await expect(pane.getByRole("button", { name: "t Tasks" })).toHaveCount(0);
  await core.tick();
  expect(core.phase()).toBe("active");
  await h.render();
  await expect(pane.getByRole("button", { name: "t Tasks" })).toHaveCount(0);
  await page.locator("#band").getByRole("button", { name: "1 Open" }).click();
  await expect(async () => {
    await h.render();
    await expect(page.locator("#band").getByRole("button", { name: "1 Close" })).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await expect(pane.getByRole("button", { name: "t Tasks" })).toBeVisible();

  // Tasks: sections with counts, the slot meter, and one workflow line per task, coloured by state.
  await pane.getByRole("button", { name: "t Tasks" }).click();
  await expect(pane.getByText("Tasks", { exact: true })).toBeVisible();
  await expect(pane.getByText(/\d\/\d slots/)).toBeVisible();
  await expect(pane.getByText("RUNNING", { exact: false }).first()).toBeVisible();
  // A task with no run says its state in words, and the fixed start > work > review strip is gone.
  await expect(pane.getByText(/^running$|waiting to start/).first()).toBeVisible();
  await expect(pane.getByText(/start .* > work/)).toHaveCount(0);
  await expect(pane.locator('[data-theme="running"], [data-theme="claude"]').first()).toBeVisible();
  await shot(page, "tasks");

  // Workflows and Residents come from the daemon behind the preview, and say what is there.
  await page.keyboard.press("w");
  await expect(pane.getByText("Workflows", { exact: true })).toBeVisible();
  await page.keyboard.press("r");
  await expect(pane.getByText("Residents", { exact: true })).toBeVisible();
  await expect(async () => {
    await ctl.tick();
    await h.render();
    await expect(pane.getByText("No residents are running.")).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 20_000 });
  await shot(page, "residents");

  // The hotkey back: i returns to Needs you.
  await page.keyboard.press("i");
  await expect(pane.getByText("Nothing needs you right now.")).toBeVisible();
});

test("with headless mode alone the pane offers all four tabs and chat, with no second flag", async ({ page, daemon }) => {
  await enable(daemon, "headless-mode");
  const { h, core, ctl } = await stand(page, daemon, daemon.repo);
  await core.start();
  await core.tick();
  await h.render();
  const pane = page.getByLabel("Mission Control pane");
  for (const name of ["i Needs you", "t Tasks", "w Workflows", "r Residents"]) {
    await expect(pane.getByRole("button", { name })).toBeVisible();
  }
  expect(ctl.view().tab).toBe("needs-you");
  await page.keyboard.press("w");
  await expect.poll(() => ctl.view().tab).toBe("workflows");
  await page.keyboard.press("r");
  await expect.poll(() => ctl.view().tab).toBe("residents");
});

test("inline Tasks labels attached work with the session repository and totals hidden rows after READY", async ({ page, daemon }) => {
  await enable(daemon, "headless-mode");
  // Create dashboard tasks so only the attachment can make them local to this session.
  const ids: string[] = [];
  for (let i = 0; i < 8; i++) {
    const task = await api<{ id: string }>(daemon, "/api/tasks", {
      title: `Attached task ${i + 1}`, intent: "Check the inline task list",
      repoRoot: daemon.secondRepo, extraRepoRoots: [daemon.repo], backlog: true, enabled: false, workflowId: null,
    });
    ids.push(task.id);
  }
  // Stage sessionless pipeline work while stopped, then let the real daemon rebuild its inbox.
  await daemon.shutdown();
  withDaemonDb(daemon, (db) => {
    const update = db.prepare("UPDATE tasks SET kind = 'pipeline', status = ?, completed_at = ? WHERE id = ?");
    ids.forEach((id, i) => update.run(i < 6 ? "running" : "done", i < 6 ? null : Date.now(), id));
  });
  await daemon.restart();
  const { h, core, placement } = await stand(page, daemon, daemon.repo);
  await core.start();
  expect(core.inbox()?.items.filter((row) => row.inThisRepo && row.repoName === basename(daemon.secondRepo))).toHaveLength(8);
  placement("inline", 100);
  await h.render();
  const pane = page.getByLabel("Mission Control pane");
  await pane.getByRole("button", { name: "t Tasks" }).click();
  await expect.soft(pane).toContainText(`THIS REPO ${basename(daemon.repo)} · 8`);
  await expect(pane).not.toContainText("OTHER REPOS");
  await expect(pane).toContainText("RUNNING 6");
  await expect(pane).toContainText("READY 2");
  await expect(pane.getByText(/^\+\d+ more in the dashboard$/)).toHaveText(["+4 more in the dashboard"]);
});
