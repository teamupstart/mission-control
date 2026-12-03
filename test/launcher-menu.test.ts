import assert from "node:assert/strict";
import test from "node:test";
import { HOME_DISPATCH_OFFERED_KINDS } from "../src/shared/dispatch-options.ts";
import { launcherKindLabel, launcherMenuRows } from "../src/shared/launcher-menu.ts";

test("the first menu is every offered kind in order, then Just chat", () => {
  const rows = launcherMenuRows();
  assert.deepEqual(rows.map((row) => row.label), [
    "Ship a change",
    "Fix a bug",
    "Make a plan",
    "Scout it out",
    "Update the docs",
    "Just chat",
  ]);
  const kinds = rows.flatMap((row) => (row.id === "kind" ? [row.kind] : []));
  assert.deepEqual(kinds, [...HOME_DISPATCH_OFFERED_KINDS], "one row per offered kind, in the offered order");
  assert.equal(rows.at(-1)?.id, "chat", "Just chat is the last row");
});

test("each kind row's description ends with the kind's own name", () => {
  for (const row of launcherMenuRows()) {
    if (row.id === "kind") assert.ok(row.description.endsWith(` · ${row.kind}`), row.description);
  }
  assert.equal(launcherKindLabel("bugfix"), "Fix a bug");
});
