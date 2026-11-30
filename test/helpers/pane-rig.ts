// A pane rig shared by the pane's test files: a seeded inbox behind the fake daemon, the real core
// and controller over the fake host, and a `draw` that renders through `renderPane`. No engine and
// no model tokens are involved; the adapter's own drawing is covered in `home-dispatch-mod-draw.test.ts`.
import assert from "node:assert/strict";
import { MOD_VERSION } from "../../src/mod/constants.ts";
import { createModCore, type ModSessionFacts } from "../../src/mod/core.ts";
import type { ModPanePlacement } from "../../src/mod/host.ts";
import { createPaneController } from "../../src/mod/pane/controller.ts";
import type { PaneView } from "../../src/mod/pane/types.ts";
import { needsYouOrder } from "../../src/shared/home-dispatch-inbox.ts";
import type { HomeDispatchInbox, HomeDispatchInboxItem } from "../../src/shared/home-dispatch.ts";
import { FAKE_REPO_ROOT, FAKE_SESSION_ID, createFakeDaemon, createFakeModHost } from "./home-dispatch-fakes.ts";

export const FACTS: ModSessionFacts = {
  sessionId: FAKE_SESSION_ID,
  cwd: FAKE_REPO_ROOT,
  modVersion: MOD_VERSION,
  source: "startup",
  entrypoint: "cli",
  interactive: true,
};

export const NOW = 1_700_000_600_000;
export const REVISION = "rev0123456789abcdef";

export function item(partial: Partial<HomeDispatchInboxItem> & Pick<HomeDispatchInboxItem, "taskId" | "title" | "state">): HomeDispatchInboxItem {
  return {
    kind: "ship",
    origin: "home-session",
    changedAt: NOW - 120_000,
    canMessage: true,
    agent: "claude",
    runtime: "sdk",
    ...partial,
  };
}

export const QUESTION = item({
  taskId: "mc-q",
  title: "logging cleanup",
  callSign: "Granite",
  state: "waiting",
  changedAt: NOW - 3_600_000,
  pending: { reviewId: "rv-q", kind: "question", question: "Keep or delete the old logger?", options: ["Keep", "Delete"], allowsText: true, dashboardOnly: false },
});
export const QUESTION_2 = item({
  taskId: "mc-q2",
  title: "config rename",
  state: "waiting",
  changedAt: NOW - 3_000_000,
  pending: { reviewId: "rv-q2", kind: "question", question: "Rename the key everywhere?", options: ["Yes", "No"], allowsText: false, dashboardOnly: false },
});
export const PLAN = item({
  taskId: "mc-p",
  title: "retry budget",
  state: "waiting",
  changedAt: NOW - 1_800_000,
  pending: { reviewId: "rv-p", kind: "plan", summary: "Add a retry budget of three attempts to the uploader.", revisionHash: REVISION, allowsText: false, dashboardOnly: false },
});
export const DIFF = item({
  taskId: "mc-d",
  title: "ship the exporter",
  state: "waiting",
  changedAt: NOW - 900_000,
  pending: { reviewId: "rv-d", kind: "diff", summary: "Two files changed in the exporter.", revisionHash: "diffhash0001", allowsText: false, dashboardOnly: false, link: "http://127.0.0.1:7317/review/rv-d" },
});
export const BLOCKED = item({
  taskId: "mc-b",
  title: "migration run",
  state: "blocked",
  changedAt: NOW - 600_000,
  run: {
    workflowId: "w1", slug: "ship", version: 1, status: "blocked", phase: "review", step: 2, of: 4,
    checks: [{ name: "lint", state: "passed" }, { name: "tests", state: "failed" }],
    blockedReason: "A reviewer is signed out.",
    reviewers: [{ name: "codex-review", runner: "codex", model: "gpt-5", state: "failed", attempt: 1, startedAt: NOW - 900_000, endedAt: NOW - 700_000, failure: { class: "signed-out", fix: "Run codex login." } }],
  },
});
export const RUNNING = item({ taskId: "mc-r", title: "flaky test", state: "running", kind: "bugfix", elapsedMs: 245_000, costUsd: 0.42, changedAt: NOW - 245_000 });
export const READY = item({
  taskId: "mc-y",
  title: "docs sweep",
  state: "ready",
  changedAt: NOW - 7_200_000,
  pr: { number: 412, url: "https://github.com/acme/repo/pull/412", checks: "passing" },
});
export const READY_NO_PR = item({ taskId: "mc-n", title: "dead code audit", state: "ready", changedAt: NOW - 9_000_000 });
export const QUEUED = item({ taskId: "mc-u", title: "rename config keys", state: "queued", queuePosition: 2, changedAt: NOW - 30_000, shaping: { state: "degraded", summary: "Context degraded: the brief names no repository." } });

export function inboxOf(items: HomeDispatchInboxItem[]): HomeDispatchInbox {
  const counts = { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 };
  for (const i of items) counts[i.state] += 1;
  return { items, needsYou: needsYouOrder(items), counts, slots: { used: counts.running, ceiling: 4 }, dashboardOnly: 0 };
}

export interface Rig {
  daemon: ReturnType<typeof createFakeDaemon>;
  fake: ReturnType<typeof createFakeModHost>;
  core: ReturnType<typeof createModCore>;
  ctl: ReturnType<typeof createPaneController>;
  state: { inbox: HomeDispatchInbox };
  posts: Record<string, unknown>[];
  /** Keys the controller asked the engine to focus, in order. */
  focused: string[];
  redraws: () => number;
  draw: (placement?: ModPanePlacement, columns?: number) => PaneView;
  pressMatching: (pattern: RegExp) => Promise<void>;
  answerWith: (route: Parameters<ReturnType<typeof createFakeDaemon>["override"]>[1]) => void;
}

export async function rig(items: HomeDispatchInboxItem[], options: { extras?: boolean } = {}): Promise<Rig> {
  const state = { inbox: inboxOf(items) };
  const posts: Record<string, unknown>[] = [];
  const focused: string[] = [];
  const daemon = createFakeDaemon({
    routes: {
      "GET /dispatch/inbox": () => ({ body: state.inbox }),
      "POST /dispatch/answers": (request) => {
        const body = request.body as Record<string, unknown>;
        posts.push(body);
        // Settling removes the ask: the item goes back to running, as the daemon's inbox would show.
        state.inbox = inboxOf(state.inbox.items.map((i) => (i.taskId === body.taskId ? { ...i, state: "running" as const, pending: undefined } : i)));
        return { body: { reviewId: body.reviewId, taskId: body.taskId, sent: String(body.option ?? body.text ?? `approved ${body.revisionHash}`), at: NOW } };
      },
    },
  });
  const fake = createFakeModHost({ daemon });
  const core = createModCore(fake.host, FACTS);
  await core.start();
  let redrawn = 0;
  const ctl = createPaneController({
    host: fake.host,
    sessionId: FACTS.sessionId,
    cwd: FACTS.cwd,
    repoRoot: () => core.repoRoot(),
    getInbox: () => core.inbox(),
    refresh: () => core.tick(),
    redraw: () => void (redrawn += 1),
    moveFocus: (key) => void focused.push(key),
  });
  if (options.extras) ctl.setExtras(true);
  const draw: Rig["draw"] = (placement = "dock", columns = 160) =>
    fake.drawPane({ tab: ctl.view().tab, placement, bodyColumns: columns, ctl, now: NOW });
  return {
    daemon, fake, core, ctl, state, posts, focused,
    redraws: () => redrawn,
    draw,
    pressMatching: async (pattern) => {
      const view = fake.views.at(-1)?.view ?? draw();
      const button = view.buttons.find((b) => pattern.test(b.label));
      assert.ok(button, `no button matching ${pattern} in ${JSON.stringify(view.buttons.map((b) => b.label))}`);
      await fake.press(button.label);
    },
    answerWith: (route) => daemon.override("POST /dispatch/answers", route),
  };
}

/** The whole view as one string, in draw order. */
export const all = (view: PaneView): string => view.text.join("\n");
