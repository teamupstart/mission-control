import assert from "node:assert/strict";
import test from "node:test";
import { HOME_DISPATCH_OFFERED_KINDS } from "../src/shared/dispatch-options.ts";
import { checkInDescription, launcherKindLabel, launcherMenuRows } from "../src/shared/launcher-menu.ts";

test("the first menu is Just chat, every offered kind in order, then Check in", () => {
  const rows = launcherMenuRows({ needsYou: 0, running: 0 });
  assert.deepEqual(rows.map((row) => row.label), [
    "Just chat",
    "Ship a change",
    "Fix a bug",
    "Make a plan",
    "Scout it out",
    "Update the docs",
    "Check in",
  ]);
  const kinds = rows.flatMap((row) => (row.id === "kind" ? [row.kind] : []));
  assert.deepEqual(kinds, [...HOME_DISPATCH_OFFERED_KINDS], "one row per offered kind, in the offered order");
});

test("each kind row's description ends with the kind's own name", () => {
  for (const row of launcherMenuRows({ needsYou: 0, running: 0 })) {
    if (row.id === "kind") assert.ok(row.description.endsWith(` · ${row.kind}`), row.description);
  }
  assert.equal(launcherKindLabel("bugfix"), "Fix a bug");
});

test("Check in counts what needs the person and what runs, or says all clear", () => {
  assert.equal(checkInDescription({ needsYou: 0, running: 0 }), "all clear");
  assert.equal(checkInDescription({ needsYou: 1, running: 0 }), "1 needs you");
  assert.equal(checkInDescription({ needsYou: 2, running: 4 }), "2 need you · 4 running");
  assert.equal(checkInDescription({ needsYou: 0, running: 3 }), "3 running");
  assert.equal(launcherMenuRows({ needsYou: 2, running: 4 }).at(-1)?.description, "2 need you · 4 running");
});
