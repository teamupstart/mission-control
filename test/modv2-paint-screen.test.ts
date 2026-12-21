import assert from "node:assert/strict";
import test from "node:test";
import { bandWidth, rowCleared, screenReady, waitForPaint, waitForScreen } from "../scripts/modv2-paint-screen.ts";

const NEVER = "[ n Never for this repository ]";
const BANNER = ["╭──────────╮", "│ Mission  │", "╰──────────╯"];
const ROW = ["  repo is not set up for agents: no AGENTS.md", `  [ s Start agent setup ] [ h Not now (7 days) ] ${NEVER}`];
const screen = (...lines: string[]) => lines.join("\n");

/** A capture that returns each screen in turn, then keeps returning the last one. */
function frames(...screens: string[]) {
  let index = 0;
  let captures = 0;
  return {
    capture: () => {
      captures += 1;
      return screens[Math.min(index++, screens.length - 1)]!;
    },
    get captures() {
      return captures;
    },
  };
}

test("a stable screen with the row but no banner yet is not ready", () => {
  const rowOnly = screen(...ROW);
  assert.equal(screenReady(rowOnly, rowOnly, NEVER), false);
  assert.throws(() => bandWidth(rowOnly.split("\n")), /no banner card was painted/);
});

test("a stable screen with the banner and the row's last button is ready, and the band is measured from the banner", () => {
  const both = screen(...BANNER, ...ROW);
  assert.equal(screenReady(both, both, NEVER), true);
  assert.equal(screenReady(both, "", NEVER), false, "it must also hold still for one capture");
  assert.equal(bandWidth(both.split("\n")), 12);
});

test("the row painting before the banner: the wait keeps capturing until the banner arrives and holds still", async () => {
  const rowOnly = screen(...ROW);
  const both = screen(...BANNER, ...ROW);
  const capture = frames(rowOnly, rowOnly, rowOnly, both, both);
  const painted = await waitForPaint({ capture: capture.capture, lastButton: NEVER, deadlineMs: 60_000, pause: async () => {} });
  assert.deepEqual(painted, both.split("\n"));
  assert.equal(bandWidth(painted), 12);
  assert.equal(capture.captures, 5, "two stable row-only captures did not end the wait");
});

test("the banner painting before the row: the wait still ends only once the row's last button holds still", async () => {
  const bannerOnly = screen(...BANNER);
  const both = screen(...BANNER, ...ROW);
  const capture = frames(bannerOnly, bannerOnly, both, both);
  const painted = await waitForPaint({ capture: capture.capture, lastButton: NEVER, deadlineMs: 60_000, pause: async () => {} });
  assert.deepEqual(painted, both.split("\n"));
  assert.equal(capture.captures, 4);
});

test("a banner that never paints fails at the deadline naming the banner, with the last screen", async () => {
  let clock = 0;
  const rowOnly = screen(...ROW);
  await assert.rejects(
    waitForPaint({ capture: () => rowOnly, lastButton: NEVER, deadlineMs: 5_000, pause: async () => { clock += 1_000; }, now: () => clock }),
    (error: Error) => error.message.startsWith("the banner did not paint within 5 s") && error.message.includes(NEVER),
  );
});

test("a row that never paints fails at the deadline naming the row", async () => {
  let clock = 0;
  const bannerOnly = screen(...BANNER);
  await assert.rejects(
    waitForPaint({ capture: () => bannerOnly, lastButton: NEVER, deadlineMs: 5_000, pause: async () => { clock += 1_000; }, now: () => clock }),
    /^Error: the row did not paint within 5 s/,
  );
});

const LINE = "repo is not set up for agents";

test("after a /clear: the row gone and the banner back, held still, is cleared; the row still there, or no banner yet, is not", () => {
  const cleared = screen(...BANNER, "", "❯");
  assert.equal(rowCleared(cleared, cleared, LINE, NEVER), true);
  assert.equal(rowCleared(cleared, "", LINE, NEVER), false, "it must also hold still for one capture");
  const stillThere = screen(...BANNER, ...ROW);
  assert.equal(rowCleared(stillThere, stillThere, LINE, NEVER), false);
  const lineOnly = screen(...BANNER, ROW[0]!);
  assert.equal(rowCleared(lineOnly, lineOnly, LINE, NEVER), false, "a line left behind is not cleared");
  const blank = screen("", "❯");
  assert.equal(rowCleared(blank, blank, LINE, NEVER), false, "a screen redrawn before the banner is not cleared");
});

test("waiting on a /clear: the row painted again after the swap never passes, and the wait fails naming what it waited for", async () => {
  let clock = 0;
  const stillThere = screen(...BANNER, ...ROW);
  await assert.rejects(
    waitForScreen({
      capture: () => stillThere,
      ready: (now, previous) => rowCleared(now, previous, LINE, NEVER),
      what: "the row was still painted after /clear",
      deadlineMs: 5_000,
      pause: async () => { clock += 1_000; },
      now: () => clock,
    }),
    /^Error: the row was still painted after \/clear within 5 s/,
  );
});
