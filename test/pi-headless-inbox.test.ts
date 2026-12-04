import assert from "node:assert/strict";
import test from "node:test";
import { BANNER_WIDGET } from "../src/pi/headless/session.ts";
import { INBOX_KEY } from "../src/pi/headless/banner.ts";
import { stripAnsi } from "../src/pi/headless/text.ts";
import type { HomeDispatchInbox } from "../src/shared/home-dispatch.ts";
import { settle } from "./helpers/fake-pi.ts";
import { inbox, item, resident } from "./helpers/modv2-inbox-fixtures.ts";
import { piRig } from "./helpers/pi-headless-rig.ts";

// Pi headless mode phases 4 and 5: the inbox overlay, answering in place, following a session and
// residents, through modv2's inbox controller and view, against a daemon double.

const ESC = "\u001b";
const DOWN = `${ESC}[B`;

const QUESTION = item({
  taskId: "t-ask", title: "Retry banner flicker", state: "waiting", changedAt: 0,
  pending: { reviewId: "r1", kind: "question", question: "Reset the backoff on reconnect?", options: ["Reset", "Keep"], allowsText: true, dashboardOnly: false },
});
const RUNNING = item({ taskId: "t-run", title: "Docs: Pi headless mode", state: "running", kind: "document" });

function inboxRig(start: () => HomeDispatchInbox = () => inbox([RUNNING])) {
  const sent: unknown[] = [];
  const answers: unknown[] = [];
  const rig = piRig({
    inbox: start,
    routes: {
      "/dispatch/residents": () => ({ status: 200, body: { residents: [resident({ runId: "run-1", name: "Librarian", loopState: "waiting" })] } }),
      "/dispatch/answers": (body) => {
        answers.push(body);
        return { status: 200, body: { reviewId: "r1", taskId: "t-ask", sent: "Reset", at: 1 } };
      },
      "/dispatch/tasks/*": (body) => {
        if (body) {
          sent.push(body);
          return { status: 200, body: { ok: true, at: 2 } };
        }
        return {
          status: 200,
          body: {
            sessionId: "s", next: 10, canMessage: true, state: "running", elapsedMs: 720_000, costUsd: null, subagents: [],
            messages: [{ id: "m1", role: "assistant", text: "Found it: the backoff resets twice.", tools: [], ts: 1 }],
          },
        };
      },
    },
  });
  return { ...rig, sent, answers };
}

const overlayText = (rig: ReturnType<typeof piRig>, width = 60) => rig.pi.overlay()!.component.render(width).map(stripAnsi).join("\n");

test("alt+m opens and focuses the inbox, and pressed again while focused closes it; the banner's toggle follows", async () => {
  const rig = inboxRig();
  await rig.start("resume");
  assert.match(stripAnsi(rig.pi.widget(BANNER_WIDGET)[4]!), /alt\+m Open inbox/);
  const cycle = rig.pi.shortcuts.get(INBOX_KEY)!;
  await cycle(rig.pi.context());
  await settle(10);
  const overlay = rig.pi.overlay();
  assert.ok(overlay, "the inbox is an overlay");
  assert.equal(overlay.handle.focused, true);
  assert.match(overlayText(rig), /Mission Control/);
  assert.match(overlayText(rig), /Running.*Backlog.*Needs you.*Residents/s);
  assert.match(stripAnsi(rig.pi.widget(BANNER_WIDGET)[4]!), /alt\+m Close inbox/);
  assert.deepEqual(rig.store.saved.at(-1), { inbox: true }, "opening it by hand is remembered");
  await cycle(rig.pi.context());
  assert.equal(overlay.handle.hidden, true);
  assert.deepEqual(rig.store.saved.at(-1), { inbox: false });
});

test("Esc in the inbox gives the keys back to the prompt and leaves it open; alt+m then focuses it", async () => {
  const rig = inboxRig();
  await rig.start("resume");
  const cycle = rig.pi.shortcuts.get(INBOX_KEY)!;
  await cycle(rig.pi.context());
  await settle(10);
  const overlay = rig.pi.overlay()!;
  overlay.component.render(60);
  overlay.component.handleInput!(ESC);
  assert.equal(overlay.handle.focused, false);
  assert.equal(overlay.handle.hidden, false);
  await cycle(rig.pi.context());
  assert.equal(overlay.handle.focused, true);
});

test("something newly waiting opens the inbox without taking the keys, once per ask", async () => {
  const rig = inboxRig();
  await rig.start("resume");
  assert.equal(rig.pi.overlay(), undefined);
  rig.setInbox(() => inbox([QUESTION], ["t-ask"]));
  await rig.poll();
  await settle(10);
  const overlay = rig.pi.overlay();
  assert.ok(overlay);
  assert.equal(overlay.handle.focused, false, "the prompt keeps the keyboard");
  assert.deepEqual(rig.store.saved, [], "a quiet open is not stored");
});

test("a question is answered in place from the Needs you tab", async () => {
  const rig = inboxRig(() => inbox([QUESTION], ["t-ask"]));
  await rig.start("resume");
  await rig.pi.command("mission-control-focus");
  await settle(20);
  const overlay = rig.pi.overlay()!;
  overlay.component.render(60);
  overlay.component.handleInput!("3");
  await settle(10);
  const shown = overlayText(rig);
  assert.match(shown, /Reset the backoff on reconnect\?/);
  assert.match(shown, /\[ Reset \]/);
  // Walk the focus down from the card to the Reset button and press it.
  let pressed = false;
  for (let i = 0; i < 12 && !pressed; i += 1) {
    overlay.component.handleInput!(DOWN);
    overlay.component.handleInput!("\r");
    await settle(10);
    pressed = rig.answers.length > 0;
  }
  assert.ok(pressed, "the answer was sent");
  assert.deepEqual((({ taskId, reviewId, option }) => ({ taskId, reviewId, option }))(rig.answers[0] as Record<string, string>), { taskId: "t-ask", reviewId: "r1", option: "Reset" });
});

test("Enter on a Running card follows the session full width; the composer sends, Esc goes back to the list", async () => {
  const rig = inboxRig();
  await rig.start("resume");
  await rig.pi.command("mission-control-focus");
  await settle(20);
  const overlay = rig.pi.overlay()!;
  overlay.component.render(60);
  // The focus starts on the first card: ↑↓ skip the tabs, which their digits reach.
  overlay.component.handleInput!("\r");
  await settle(20);
  assert.ok(rig.daemon.callsTo("/dispatch/tasks/").length > 0, "the card followed its session");
  overlay.component.render(60);
  const view = overlayText(rig);
  assert.match(view, /Found it: the backoff resets twice\./);
  for (const ch of "also check Electron") overlay.component.handleInput!(ch === " " ? " " : ch);
  overlay.component.handleInput!("\r");
  await settle(20);
  assert.deepEqual((rig.sent[0] as { text: string }).text, "also check Electron");
  overlay.component.handleInput!(ESC);
  await settle(10);
  assert.match(overlayText(rig), /Running.*Backlog/s, "back on the list");
  assert.equal(overlay.handle.focused, true, "Esc from a followed session goes back, not to the prompt");
});

test("/mission-control-inbox shows and hides the inbox for later sessions too, and /mission-dispatch pane toggles it", async () => {
  const rig = inboxRig();
  await rig.start("resume");
  await rig.pi.command("mission-control-inbox");
  await settle(10);
  assert.equal(rig.pi.overlay()?.handle.hidden, false);
  assert.deepEqual(rig.store.saved.at(-1), { inbox: true });
  await rig.start("new");
  await settle(10);
  assert.ok(rig.pi.overlay(), "a later session opens it from the stored setting");
  await rig.pi.command("mission-dispatch", "pane");
  assert.equal(rig.pi.overlay()?.handle.hidden, true);
});

test("the Residents tab lists each resident with its loop state, by its digit", async () => {
  const rig = inboxRig();
  await rig.start("resume");
  await rig.pi.command("mission-control-focus");
  await settle(20);
  const overlay = rig.pi.overlay()!;
  overlay.component.render(60);
  overlay.component.handleInput!("4");
  await settle(20);
  assert.match(overlayText(rig), /Librarian/);
});
