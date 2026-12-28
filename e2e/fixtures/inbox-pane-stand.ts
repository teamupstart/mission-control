import { SCOPED_STAGE_FIX_CONTRACT } from "../../src/shared/home-dispatch.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { DaemonHandle } from "./daemon.ts";
import { loadModv2Inbox } from "./modv2-inbox.ts";
import type { InboxController } from "../../src/modv2/hooks/inbox-controller.ts";
import type { InboxElements } from "../../src/modv2/hooks/inbox-draw.ts";
import type { InboxActions } from "../../src/modv2/hooks/inbox-view.ts";

/**
 * The inbox pane stood up as DOM for a browser spec: the pane's real view (`inboxNodes`) and real
 * drawing (`drawInbox`) over the real built daemon, with the page standing in for the terminal's
 * paint. Shared by the specs that read the pane as a person does. No model is called.
 */

export const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();
const DEFAULT_SESSION = "e2e-headless-fixes";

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

export async function stand(
  page: Page,
  daemon: DaemonHandle,
  SESSION = DEFAULT_SESSION,
  options: { followTasks?: boolean; fixContract?: string | null } = {},
): Promise<{ ctl: InboxController; render: () => Promise<void>; holdPolls: () => void; transcriptReads: () => number }> {
  const { fixContract = SCOPED_STAGE_FIX_CONTRACT } = options;
  // With `followTasks` the pane reads the daemon's real transcript route; otherwise a followed task answers 404.
  let reads = 0;
  // Scheduled inbox reads can be held, so a spec that changes the run elsewhere decides when the pane reads again.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let held = false;
  const { createInboxController, drawInbox, fetchInbox, fetchResidents, fetchTranscript, inboxNodes, postAnswer, postResidentAction, postSend, postWorkflowFix, registerSession } = await loadModv2Inbox();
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
    inbox: () => fetchInbox(host as never, { repoRoot: null, sessionId: SESSION, fixContract: fixContract ?? undefined }),
    residents: () => fetchResidents(host as never, { repoRoot: null, sessionId: SESSION }),
    transcript: options.followTasks
      ? (taskId, since) => {
        reads += 1;
        return fetchTranscript(host as never, { taskId, sessionId: SESSION, since });
      }
      : async () => ({ kind: "error", status: 404 }),
    launchContext: async () => ({ kind: "error", status: 404 }),
    send: (taskId, text) => postSend(host as never, taskId, { sessionId: SESSION, text }),
    answer: (request) => postAnswer(host as never, { ...request, ...caller }),
    residentAction: (runId, action) => postResidentAction(host as never, runId, action, caller as never),
    fix: (request) => postWorkflowFix(host as never, { ...request, ...caller }),
    after: (ms, fn) => {
      if (held) return { cancel: () => undefined };
      const timer = setTimeout(() => {
        timers.delete(timer);
        fn();
      }, ms);
      timers.add(timer);
      return { cancel: () => { timers.delete(timer); clearTimeout(timer); } };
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
    timers.clear();
  };
  // The pane polls the daemon while shown: stop when the spec's page goes away, so no read outlives it.
  page.on("close", holdPolls);
  return { ctl, render, holdPolls, transcriptReads: () => reads };
}
