import assert from "node:assert/strict";
import test from "node:test";
import type { DaemonResult } from "../src/mod/client.ts";
import { postRetro } from "../src/mod/client.ts";
import { spansText } from "../src/mod/pane/roles.ts";
import type { HomeDispatchInbox } from "../src/shared/home-dispatch.ts";
import type { HomeDispatchRetroResult } from "../src/shared/home-dispatch-retro.ts";
import { createInboxController, type InboxControllerDeps } from "../src/modv2/hooks/inbox-controller.ts";
import { retroOffer, retroPickerItems, retroResultLine } from "../src/modv2/hooks/inbox-retro.ts";
import { groupInbox } from "../src/modv2/hooks/inbox-model.ts";
import { noticeText, noticesBetween, snapshotOf } from "../src/modv2/hooks/notices.ts";
import { inboxNodes, type InboxActions, type InboxNode, type InboxSnapshot } from "../src/modv2/hooks/inbox-view.ts";
import { inbox, item } from "./helpers/modv2-inbox-fixtures.ts";

const ok = <T,>(value: T): DaemonResult<T> => ({ kind: "ok", value });
const settle = async (): Promise<void> => {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
};

const OFFER = { reasons: ["corrections"], because: ["you steered it"] };
const sent = (taskId = "a"): HomeDispatchRetroResult => ({ ok: true, taskId, outcome: "sent", message: "Retro sent", submitVerified: true });

function harness(options: { inboxes?: HomeDispatchInbox[]; retro?: InboxControllerDeps["retro"]; headless?: boolean; inboxDown?: boolean } = {}) {
  const asked: string[] = [];
  const reads = options.inboxes ?? [inbox([item({ taskId: "a", title: "Nova", retro: OFFER }), item({ taskId: "b", title: "Plain" })])];
  let read = 0;
  const deps: InboxControllerDeps = {
    register: async () => ok({ sessionId: "s", repoRoot: null, created: true, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "2", minModApi: 1, dashboardUrl: "http://127.0.0.1:7317/", keyboardShortcuts: options.headless ?? true }),
    inbox: async () => (options.inboxDown ? { kind: "down" } : ok(reads[Math.min(read++, reads.length - 1)]!)),
    residents: async () => ok({ residents: [] }),
    transcript: async () => ({ kind: "error", status: 404 }),
    launchContext: async () => ({ kind: "error", status: 404 }),
    send: async () => ok({ ok: true as const, at: 1 }),
    answer: async () => ({ kind: "error", status: 500 }),
    residentAction: async () => ok({}),
    retro: async (taskId) => {
      asked.push(taskId);
      return options.retro ? options.retro(taskId) : ok(sent(taskId));
    },
    fix: async () => ({ kind: "error", status: 500 }),
    after: () => ({ cancel: () => undefined }),
    now: async () => 50_000,
    redraw: () => undefined,
    log: () => undefined,
  };
  return { ctl: createInboxController(deps), asked };
}

const pressed: string[] = [];
const actions = new Proxy({} as InboxActions, {
  get: (_target, name: string) => (...args: unknown[]) => {
    pressed.push(`${name}:${args.map((arg) => (typeof arg === "object" && arg !== null && "taskId" in arg ? (arg as { taskId: string }).taskId : String(arg))).join(",")}`);
  },
});

function lines(nodes: readonly InboxNode[]): string[] {
  return nodes.flatMap((node) => {
    switch (node.kind) {
      case "text":
        return [spansText(node.line.spans)];
      case "button":
        return [`[${node.button.spans ? spansText(node.button.spans) : node.button.label}]`];
      case "card":
        return [spansText(node.card.heading), ...lines(node.controls ?? [])];
      default:
        return [];
    }
  });
}

async function shown(options: Parameters<typeof harness>[0] = {}) {
  const h = harness(options);
  h.ctl.setShown(true);
  await settle();
  return h;
}

const nodesOf = (ctl: ReturnType<typeof harness>["ctl"], columns = 60): string[] => lines(inboxNodes(ctl.snapshot() as InboxSnapshot, columns, actions));

test("a task with an offer shows Run retro and why on its row, and one without shows neither", async () => {
  const { ctl } = await shown();
  const rows = nodesOf(ctl);
  assert.ok(rows.includes("[Run retro]"));
  assert.ok(rows.some((row) => row.includes("A retro is worth running: you steered it.")));
  assert.equal(rows.filter((row) => row === "[Run retro]").length, 1, "only the offered task has one");
  assert.equal(rows.some((row) => /retro/i.test(row) && row.includes("Plain")), false);
});

test("the followed worker's chat view shows the offer too", async () => {
  const { ctl } = await shown();
  ctl.follow({ taskId: "a", title: "Nova" });
  const rows = nodesOf(ctl);
  assert.ok(rows.includes("[Run retro]"));
  ctl.follow({ taskId: "b", title: "Plain" });
  assert.equal(nodesOf(ctl).some((row) => row.includes("Run retro")), false);
});

test("pressing Run retro starts it once: a second press while it is on its way sends nothing", async () => {
  let release!: (value: DaemonResult<HomeDispatchRetroResult>) => void;
  const { ctl, asked } = await shown({ retro: () => new Promise((resolve) => (release = resolve)) });
  const first = ctl.runRetro({ taskId: "a", title: "Nova" });
  void ctl.runRetro({ taskId: "a", title: "Nova" });
  assert.equal(ctl.snapshot().retro?.running, "a");
  release(ok(sent()));
  await first;
  assert.deepEqual(asked, ["a"]);
});

test("each result is one plain line on the row, and the button does not come back", async () => {
  const cases: [HomeDispatchRetroResult, string][] = [
    [sent(), "Retro sent to Nova."],
    [{ ok: true, taskId: "a", outcome: "filed", message: "x", task: { id: "t", title: "Retro for Nova" } }, "Retro filed as a task: Retro for Nova."],
    [{ ok: true, taskId: "a", outcome: "started", message: "x", task: { id: "t", title: "Follow-up" } }, "Retro follow-up started: Follow-up."],
    [{ ok: true, taskId: "a", outcome: "queued", message: "x", task: { id: "t", title: "Later" } }, "Retro queued: Later."],
  ];
  for (const [result, line] of cases) {
    const { ctl } = await shown({ retro: async () => ok(result) });
    await ctl.runRetro({ taskId: "a", title: "Nova" });
    const rows = nodesOf(ctl);
    assert.ok(rows.some((row) => row.startsWith(`[${line}`)), line);
    assert.equal(rows.includes("[Run retro]"), false, "no second button");
  }
  assert.equal(retroResultLine("Nova", { ok: false, taskId: "a", message: "The retro skill is off." }), "The retro skill is off.");
});

test("a result that stays offered after the daemon still lists the task does not bring the button back", async () => {
  // The daemon's next read still carries the offer (it had not seen the retro yet); the pane's own memory holds.
  const { ctl } = await shown();
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  await settle();
  assert.equal(nodesOf(ctl).includes("[Run retro]"), false);
  ctl.setShown(false);
  ctl.setShown(true);
  await settle();
  assert.equal(nodesOf(ctl).includes("[Run retro]"), false, "closing and reopening the pane keeps it gone");
});

test("a settled result closes on click, and its Dismiss label is the keyboard's way to the same close", async () => {
  const { ctl } = await shown();
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  const view = inboxNodes(ctl.snapshot() as InboxSnapshot, 60, actions);
  const card = view.find((node) => node.kind === "card" && node.card.follow.taskId === "a");
  assert.equal(card?.kind, "card");
  const dismiss = (card as Extract<InboxNode, { kind: "card" }>).controls?.find((node) => node.kind === "button" && node.button.key === "retro-note:a");
  assert.ok(dismiss && dismiss.kind === "button");
  assert.ok(spansText(dismiss.button.spans ?? []).includes("Dismiss"));
  ctl.dismissRetro("a");
  assert.equal(nodesOf(ctl).some((row) => row.includes("Retro sent")), false);
});

test("a retro typed into the prompt box but not sent stays until the person acts, and does not come back as a button", async () => {
  const stuck: HomeDispatchRetroResult = { ok: false, taskId: "a", message: "The retro text reached the worker's prompt box but was not submitted. Do not run the retro again.", pasted: true };
  const { ctl, asked } = await shown({ retro: async () => ok(stuck) });
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  const view = inboxNodes(ctl.snapshot() as InboxSnapshot, 60, actions);
  const card = view.find((node) => node.kind === "card" && node.card.follow.taskId === "a") as Extract<InboxNode, { kind: "card" }>;
  const rows = lines(card.controls ?? []);
  assert.ok(rows.some((row) => row.includes("not submitted")), "plain text, not a click-to-hide button");
  assert.ok(rows.includes("[I've submitted it]"));
  assert.equal(rows.includes("[Run retro]"), false);
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  assert.deepEqual(asked, ["a"], "pressing again is not a second paste");
  ctl.dismissRetro("a");
  assert.equal(nodesOf(ctl).some((row) => row.includes("not submitted")), false);
});

test("a refusal that typed nothing can be retried", async () => {
  const { ctl, asked } = await shown({ retro: async () => ok({ ok: false, taskId: "a", message: "The retro skill is off. Run `mctl setup`.", code: "skill-off", pasted: false }) });
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  assert.ok(nodesOf(ctl).some((row) => row.includes("The retro skill is off")));
  assert.ok(nodesOf(ctl).includes("[Run retro]"));
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  assert.deepEqual(asked, ["a", "a"]);
});

test("with Headless mode off, or an older daemon that sends no offers, nothing new is drawn", async () => {
  const off = await shown({ headless: false });
  assert.equal(nodesOf(off.ctl).some((row) => /retro/i.test(row)), false);
  const older = await shown({ inboxes: [inbox([item({ taskId: "a", title: "Nova" })])] });
  assert.equal(nodesOf(older.ctl).some((row) => /retro/i.test(row)), false);
});

test("an older daemon with no retro route is explained when a retro is asked for", async () => {
  const { ctl } = await shown({ retro: async () => ({ kind: "error", status: 404 }) });
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  assert.ok(nodesOf(ctl).some((row) => row.includes("older than this mod")));
});

test("/mission-retro runs the followed worker's retro", async () => {
  const { ctl, asked } = await shown();
  ctl.follow({ taskId: "b", title: "Plain" });
  const outcome = await ctl.retroCommand();
  await settle();
  assert.deepEqual(outcome, { kind: "started", target: { taskId: "b", title: "Plain" } });
  assert.deepEqual(asked, ["b"], "works for a task with no offer");
});

test("/mission-retro with nothing followed asks which task, offered tasks first, and Back starts nothing", async () => {
  const { ctl, asked } = await shown();
  assert.deepEqual(await ctl.retroCommand(), { kind: "picker" });
  const rows = nodesOf(ctl);
  assert.equal(rows[1], "Run a retro for which task?");
  assert.ok(rows[2]!.startsWith("[Nova"), "the offered task leads");
  assert.ok(rows[2]!.includes("retro worth running"));
  assert.ok(rows[3]!.startsWith("[Plain"));
  ctl.closeRetroPicker();
  assert.equal(ctl.snapshot().retro?.picking, false);
  assert.deepEqual(asked, []);
  // Back to the inbox, as Esc does while the picker is open.
  await ctl.retroCommand();
  ctl.back();
  assert.equal(ctl.picking(), false);
  assert.deepEqual(asked, []);
});

test("picking a task from the picker runs its retro and returns to the list with the result", async () => {
  const { ctl, asked } = await shown();
  await ctl.retroCommand();
  await ctl.runRetro({ taskId: "b", title: "Plain" });
  assert.deepEqual(asked, ["b"]);
  assert.equal(ctl.picking(), false);
  assert.ok(nodesOf(ctl).some((row) => row.includes("Retro sent to Plain.")));
});

test("the picker leaves out the backlog and residents and puts offers first", () => {
  const sections = groupInbox(
    inbox([item({ taskId: "old", title: "Old", changedAt: 9 }), item({ taskId: "q", title: "Queued", state: "queued" }), item({ taskId: "o", title: "Offered", changedAt: 1, retro: OFFER })]),
    [],
  );
  assert.deepEqual(retroPickerItems(sections, new Set()).map((entry) => entry.taskId), ["o", "old"]);
  assert.deepEqual(retroPickerItems(sections, new Set(["o"])).map((entry) => entry.taskId), ["old", "o"]);
  assert.equal(retroOffer(item({ taskId: "o", retro: OFFER }), new Set(["o"])), null);
});

test("/mission-retro says why it cannot run while Headless mode is off", async () => {
  const { ctl } = await shown({ headless: false });
  const outcome = await ctl.retroCommand();
  assert.equal(outcome.kind, "refused");
});

test("the Ready to ship notice mentions the retro only when a ready task has an offer", () => {
  const was = snapshotOf({ items: [item({ taskId: "a", state: "running" }), item({ taskId: "b", state: "running" })] });
  const withOffer = noticesBetween(was, { items: [item({ taskId: "a", title: "Ship it", state: "ready", retro: OFFER }), item({ taskId: "b", title: "Other", state: "running" })] });
  assert.equal(noticeText(withOffer[0]!), "Ready to ship: Ship it · retro worth running");
  const without = noticesBetween(was, { items: [item({ taskId: "a", title: "Ship it", state: "ready" })] });
  assert.equal(noticeText(without[0]!), "Ready to ship: Ship it");
  const many = noticesBetween(was, { items: [item({ taskId: "a", title: "A", state: "ready", retro: OFFER }), item({ taskId: "b", title: "B", state: "ready" })] });
  assert.equal(noticeText(many[0]!), "2 tasks ready to ship · retro worth running on 1");
});

test("postRetro reads a refusal body as a value, the flag-off answer as off, and an unknown route as an error", async () => {
  const reply = (status: number, body: unknown) => ({ fetch: async () => ({ status, text: typeof body === "string" ? body : JSON.stringify(body) }) }) as never;
  const refused = await postRetro(reply(503, { ok: false, taskId: "a", message: "not sent", pasted: true }), "a");
  assert.deepEqual(refused, { kind: "ok", value: { ok: false, taskId: "a", message: "not sent", pasted: true } });
  assert.deepEqual(await postRetro(reply(404, { feature: "headless-mode" }), "a"), { kind: "off" });
  assert.deepEqual(await postRetro(reply(404, "404 Not Found"), "a"), { kind: "error", status: 404 });
  assert.deepEqual(await postRetro(reply(401, {}), "a"), { kind: "unauthorized" });
});

test("a ready-to-ship task with an offer is a card on the first tab with the button; without an offer it is not", async () => {
  const { ctl } = await shown({ inboxes: [inbox([item({ taskId: "r", title: "Done", state: "ready", retro: OFFER }), item({ taskId: "n", title: "Done too", state: "ready" })])] });
  const rows = nodesOf(ctl);
  assert.ok(rows.some((row) => row.includes("Done")));
  assert.ok(rows.includes("[Run retro]"));
  assert.equal(rows.some((row) => row.includes("Done too")), false);
  assert.equal(ctl.snapshot().sections?.numbered.sessions.length, 0, "numbering is unchanged");
  await ctl.runRetro({ taskId: "r", title: "Done" });
  assert.equal(nodesOf(ctl).includes("[Run retro]"), false);
});

test("a retro asked for while the daemon is down, refuses the token or is off says no retro started, and can be tried again", async () => {
  for (const kind of ["down", "unauthorized", "off"] as const) {
    const { ctl, asked } = await shown({ retro: async () => ({ kind }) });
    await ctl.runRetro({ taskId: "a", title: "Nova" });
    const rows = nodesOf(ctl);
    assert.ok(rows.some((row) => row.includes("no retro started")), kind);
    assert.ok(rows.includes("[Run retro]"), kind + ": still offered");
    await ctl.runRetro({ taskId: "a", title: "Nova" });
    assert.deepEqual(asked, ["a", "a"], kind + ": a retry is sent");
  }
});

test("a result for a finished task with no card is shown at the top of the list", async () => {
  const { ctl } = await shown({ inboxes: [inbox([item({ taskId: "f", title: "Finished", state: "failed" }), item({ taskId: "b", title: "Plain" })])] });
  await ctl.retroCommand();
  assert.ok(nodesOf(ctl).some((row) => row.startsWith("[Finished")), "a failed task is pickable");
  await ctl.runRetro({ taskId: "f", title: "Finished" });
  const rows = nodesOf(ctl);
  const note = rows.findIndex((row) => row.includes("Retro sent to Finished."));
  assert.ok(note >= 0 && note < rows.findIndex((row) => row.includes("Plain")), "above the cards");
});

test("the picker says so when no task has a worker, and lists every task", async () => {
  const empty = await shown({ inboxes: [inbox([item({ taskId: "q", state: "queued" })])] });
  await empty.ctl.retroCommand();
  assert.ok(nodesOf(empty.ctl).includes("No task has a worker to run a retro from."));
  const many = await shown({ inboxes: [inbox(Array.from({ length: 25 }, (_, i) => item({ taskId: "t" + i, title: "Task " + i })))] });
  await many.ctl.retroCommand();
  assert.equal(nodesOf(many.ctl).filter((row) => row.startsWith("[Task ")).length, 25);
});

test("/mission-retro says the list could not be read when the daemon does not answer", async () => {
  const h = harness({ inboxDown: true });
  h.ctl.setShortcuts(true);
  const outcome = await h.ctl.retroCommand();
  assert.equal(outcome.kind, "refused");
});

test("the person's Esc in the picker goes back to the docked list and starts nothing", async () => {
  const { closeInbox, inboxRetro, startInbox, stopInbox } = await import("../src/modv2/hooks/inbox-pane.ts");
  const opened: { placement?: string; closeOnEscape?: boolean }[] = [];
  const retroCalls: string[] = [];
  const reply = (body: unknown) => ({ status: 200, text: JSON.stringify(body) });
  const registration = { sessionId: "s", repoRoot: null, created: true, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "2", minModApi: 1, dashboardUrl: "http://x/", keyboardShortcuts: true };
  const fetcher = {
    baseUrl: "http://x",
    fetch: async (path: string) => {
      if (path.includes("/retro")) retroCalls.push(path);
      if (path.includes("/dispatch/sessions")) return reply(registration);
      if (path.includes("/dispatch/inbox")) return reply(inbox([item({ taskId: "a", title: "Nova", retro: OFFER })]));
      if (path.includes("/dispatch/residents")) return reply({ residents: [] });
      return { status: 404, text: "{}" };
    },
  };
  const $ = {
    clock: { after: () => ({ cancel: () => undefined }), now: async () => 1 },
    ui: {
      invalidate: () => undefined,
      log: () => undefined,
      open: async (args: { placement?: string; closeOnEscape?: boolean }) => (opened.push(args), { isPlaced: true }),
    },
    env: { get: async () => undefined },
    fs: { read: async () => { throw new Error("none"); } },
  } as never;
  startInbox($, { fetcher, sessionId: "s", cwd: "/r", register: async () => ok(registration) } as never);
  try {
    const { setInboxShortcuts } = await import("../src/modv2/hooks/inbox-pane.ts");
    setInboxShortcuts(true);
    assert.deepEqual(await inboxRetro($), { kind: "picker" });
    assert.equal(opened.at(-1)?.placement, "full");
    assert.equal(opened.at(-1)?.closeOnEscape, true);
    assert.equal(closeInbox($, "person"), "back");
    await settle();
    assert.equal(opened.at(-1)?.placement, undefined, "the docked list is seated again");
    // Esc with no picker and nothing followed is an ordinary close.
    assert.equal(closeInbox($, "person"), "closed");
    // Picking a task returns to the docked list too, so Esc is the chat's again and not a pane close.
    assert.deepEqual(await inboxRetro($), { kind: "picker" });
    assert.equal(opened.at(-1)?.placement, "full");
    const { pickRetro } = await import("../src/modv2/hooks/inbox-pane.ts");
    // A pick the controller declines (a retro is already on its way) leaves the picker open, full width.
    await pickRetro($, { picking: () => true, runRetro: async () => undefined }, { taskId: "a", title: "Nova" });
    await settle();
    assert.equal(opened.at(-1)?.placement, "full", "a declined pick keeps the picker");
    let picking = true;
    await pickRetro($, { picking: () => picking, runRetro: async () => void (picking = false) }, { taskId: "a", title: "Nova" });
    await settle();
    assert.equal(opened.at(-1)?.placement, undefined, "an accepted pick seats the dock again");
    assert.equal(opened.at(-1)?.closeOnEscape, undefined);
    assert.deepEqual(retroCalls, []);
  } finally {
    stopInbox();
  }
});

test("a task whose retro sits unsent in the prompt box is listed in the picker with why it cannot be picked", async () => {
  const stuck: HomeDispatchRetroResult = { ok: false, taskId: "a", message: "not submitted", pasted: true };
  const { ctl } = await shown({ retro: async () => ok(stuck) });
  await ctl.runRetro({ taskId: "a", title: "Nova" });
  await ctl.retroCommand();
  const rows = nodesOf(ctl);
  assert.equal(rows.some((row) => row.startsWith("[Nova")), false, "not a choice");
  assert.ok(rows.some((row) => row.startsWith("Nova") && row.includes("not submitted")));
  assert.ok(rows.some((row) => row.startsWith("[Plain")));
});

test("with Headless mode off a cached read draws no retro-only row for a finished task", async () => {
  const { ctl } = await shown({ headless: false, inboxes: [inbox([item({ taskId: "r", title: "Done", state: "ready", retro: OFFER })])] });
  assert.equal(ctl.snapshot().sections?.sessions.length, 0);
  ctl.setShortcuts(true);
  assert.equal(ctl.snapshot().sections?.sessions.length, 1, "turning it on shows the offer at once");
  ctl.setShortcuts(false);
  assert.equal(ctl.snapshot().sections?.sessions.length, 0);
});
