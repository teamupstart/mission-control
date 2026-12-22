// Headless mode: the one-line start-up banner builder (spec 7.21, acceptance F17).
import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_TYPES } from "../src/shared/types.ts";
import {
  BANNER_COUNT_CAP,
  BANNER_MAX_COLUMNS,
  BANNER_REASONS,
  MISSION_CONTROL_MARK,
  PANE_KEY_HINT,
  bannerReasonLine,
  dispatchBanner,
  dispatchBannerPlain,
} from "../src/shared/home-dispatch-banner.ts";
import { statusSegments } from "../src/shared/home-dispatch-status.ts";
import type { HomeDispatchGlobal } from "../src/shared/home-dispatch.ts";

const slots = { used: 4, ceiling: 20 };
const counts = (over: Partial<HomeDispatchGlobal> = {}): HomeDispatchGlobal => ({ running: 3, waiting: 1, blocked: 0, queued: 0, ready: 0, slots, ...over });
const base = { harness: "claude", global: counts(), menuOffered: true, versionMismatch: false } as const;
const plain = (over: object = {}) => dispatchBannerPlain({ ...base, ...over });
const idle = counts({ running: 0, waiting: 0 });

test("the banner is one line, at most 72 columns, for every harness and input", () => {
  const wide = counts({ running: 99999, waiting: 99999, blocked: 99999, ready: 99999, queued: 99999 });
  for (const harness of AGENT_TYPES) {
    for (const g of [idle, counts(), wide]) {
      for (const menuOffered of [true, false]) {
        for (const versionMismatch of [true, false]) {
          for (const pane of ["open", "closed"] as const) {
            const lines = dispatchBannerPlain({ harness, global: g, menuOffered, versionMismatch, pane });
            assert.equal(lines.length, 1);
            assert.ok(lines[0]!.length <= BANNER_MAX_COLUMNS, `${lines[0]!.length}: ${lines[0]}`);
          }
        }
      }
    }
  }
});

test("running and waiting: the mark, the global counts, then the pane key", () => {
  assert.deepEqual(plain(), ["◆ Mission Control  3 running · 1 waiting · ctrl+x tab 1 pane"]);
});

test("idle reads idle, with the pane key", () => {
  assert.deepEqual(plain({ global: idle }), ["◆ Mission Control  idle · ctrl+x tab 1 pane"]);
});

test("blocked, ready and queued join the line, worded by the shared status formatter", () => {
  const words = (g: HomeDispatchGlobal) => statusSegments(g).filter((s) => s.kind !== "slots").map((s) => s.text).join(" · ");
  const blocked = counts({ blocked: 2 });
  assert.equal(plain({ global: blocked })[0], "◆ Mission Control  " + words(blocked) + " · ctrl+x tab 1 pane");
  // More segments leave no room for the pane key, but the counts are the formatter's words all the same.
  const busy = counts({ blocked: 2, ready: 1, queued: 5 });
  assert.ok(plain({ global: busy })[0]!.includes(words(busy)));
  assert.equal(
    plain({ global: counts({ running: 0, waiting: 0, ready: 2 }) })[0],
    "◆ Mission Control  0 running · 0 waiting · 2 ready · ctrl+x tab 1 pane",
    "work that is only ready is not idle",
  );
});

test("the launcher offered adds no command hint; not offered adds /mission-control-dispatch when 72 columns hold it", () => {
  assert.ok(!plain({ menuOffered: true, global: idle })[0]!.includes("/mission-control-dispatch"));
  assert.deepEqual(plain({ menuOffered: false, global: idle }), ["◆ Mission Control  idle · ctrl+x tab 1 pane · /mission-control-dispatch"]);
  assert.deepEqual(plain({ menuOffered: false, pane: "open", global: idle }), ["◆ Mission Control  idle · ctrl+x tab 1 close · /mission-control-dispatch"]);
  // Beside the two always-present counts there is no room for it: it is the first part dropped.
  assert.deepEqual(plain({ menuOffered: false }), ["◆ Mission Control  3 running · 1 waiting · ctrl+x tab 1 pane"]);
});

test("the pane key says pane when closed (or unsaid) and close when open", () => {
  assert.equal(PANE_KEY_HINT.closed, "ctrl+x tab 1 pane");
  assert.equal(PANE_KEY_HINT.open, "ctrl+x tab 1 close");
  assert.match(plain({ pane: "closed" })[0]!, /ctrl\+x tab 1 pane$/);
  assert.match(plain({ pane: "open" })[0]!, /ctrl\+x tab 1 close$/);
  assert.equal(plain()[0], plain({ pane: "closed" })[0]);
});

test("the hint names the band button's hotkey, never a chord the engine cannot deliver", () => {
  for (const hint of Object.values(PANE_KEY_HINT)) assert.ok(!hint.includes("ctrl+x p"), hint);
});

test("a version mismatch replaces the line, whatever the launcher decision", () => {
  for (const menuOffered of [true, false]) {
    assert.deepEqual(plain({ menuOffered, versionMismatch: true }), ["◆ mod and daemon versions differ | run mctl doctor"]);
  }
});

test("no tagline, harness label or promise survives", () => {
  for (const harness of AGENT_TYPES) {
    for (const menuOffered of [true, false]) {
      const line = dispatchBannerPlain({ ...base, harness, menuOffered })[0]!;
      for (const gone of ["Claude Code", "Codex", "●", "Dispatch, check on", "I will ask", "nothing running", "waiting on you", "Choose:"]) {
        assert.ok(!line.includes(gone), gone + ": " + line);
      }
    }
  }
});

test("counts show as typed up to 999 and as 999+ beyond", () => {
  assert.equal(plain({ global: counts({ running: 999, waiting: 999 }) })[0], "◆ Mission Control  999 running · 999 waiting · ctrl+x tab 1 pane");
  assert.equal(plain({ global: counts({ running: 1000, waiting: 1234 }) })[0], "◆ Mission Control  999+ running · 999+ waiting · ctrl+x tab 1 pane");
  assert.equal(BANNER_COUNT_CAP, 999);
});

test("72 columns: the command hint goes first, then the pane key, never the counts", () => {
  // Two counts at 999 leave room for the pane key but not for the command hint after it.
  const two = counts({ running: 999, waiting: 999 });
  assert.equal(plain({ global: two, menuOffered: false })[0], "◆ Mission Control  999 running · 999 waiting · ctrl+x tab 1 pane");
  // A third count leaves room for neither, and the counts stay.
  const three = counts({ running: 1000, waiting: 1000, blocked: 1000 });
  assert.equal(plain({ global: three, menuOffered: false, pane: "open" })[0], "◆ Mission Control  999+ running · 999+ waiting · 999+ blocked");
  // Every count past 999: even the label gives way, because the counts are never dropped.
  const all = counts({ running: 5000, waiting: 5000, blocked: 5000, ready: 5000, queued: 5000 });
  const line = plain({ global: all, menuOffered: false })[0]!;
  assert.equal(line, "◆ 999+ running · 999+ waiting · 999+ blocked · 999+ ready · 999+ queued");
  assert.ok(line.length <= BANNER_MAX_COLUMNS);
});

test("the command hint never outlives the pane key, and the counts always stay", () => {
  for (const n of [0, 1, 99, 999, 5000]) {
    const g = counts({ running: n, waiting: n, blocked: n, ready: n });
    const line = plain({ global: g, menuOffered: false })[0]!;
    assert.ok(!line.includes("/mission-control-dispatch") || line.includes("ctrl+x tab 1"), line);
    assert.ok(line.includes("running") || line.includes("idle"), line);
  }
});

test("the spans point at the mark and the counts", () => {
  const [line] = dispatchBanner(base);
  const text = (role: string) => line!.spans.filter((s) => s.role === role).map((s) => line!.text.slice(s.start, s.end));
  assert.deepEqual(text("mission-mark"), [MISSION_CONTROL_MARK]);
  assert.deepEqual(text("running"), ["3 running"]);
  assert.deepEqual(text("waiting"), ["1 waiting"]);
  assert.deepEqual(dispatchBanner({ ...base, global: idle })[0]!.spans.map((s) => s.role), ["mission-mark"]);
});

test("no line carries an escape code", () => {
  for (const line of dispatchBannerPlain(base)) assert.ok(!line.includes("\u001b"));
});

test("the reason lines are written once, as exactly one line each", () => {
  assert.equal(bannerReasonLine("daemon-down"), "◆ Mission Control isn't running. Open the app, then run /mission-control-dispatch.");
  assert.equal(bannerReasonLine("headless-off"), "◆ Headless mode is off. Turn it on in Settings › Feature flags.");
  for (const reason of BANNER_REASONS) {
    const line = bannerReasonLine(reason);
    assert.ok(!line.includes("\n"), reason);
  }
});
