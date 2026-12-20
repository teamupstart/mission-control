// The Task context row of the Claude Code pane's "Added by Mission Control" card, end to end through
// the real pieces: the daemon's `composeLaunchContext` words the row from a shaping record, and the
// mod's `launchCard` lays it out at the dock's width. Nothing here mocks either side.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
process.env.MISSION_HOME = realpathSync(tempDir("mission-launch-pane-"));

const { composeLaunchContext } = await import("../src/server/home-dispatch/launch-context.ts");
const { launchCard } = await import("../src/modv2/hooks/inbox-launch.ts");
const { composeShapingSection, TaskShapingSchema } = await import("../src/shared/shaping.ts");
const { withTaskContext } = await import("../src/server/shaping/launch.ts");
const { spansText } = await import("../src/mod/pane/roles.ts");

const SECTION = composeShapingSection([{ label: "Shared context", title: "Sign-in", id: "n1", repo: "/w/mc", body: "Use the gateway.\n" }], false);

const shaper = (over: Record<string, unknown>) => ({
  id: "ctx", label: "Shared context", stage: "context", origin: "registered", outcome: "ok", reason: null,
  durationMs: 900, entries: 4, bytes: 3277, truncated: false, sha256: "0".repeat(64), version: "v0.3.0", ...over,
});

function record(over: Record<string, unknown>) {
  return TaskShapingSchema.parse({ state: "ok", at: 1, durationMs: 900, entries: 4, bytes: 3277, truncated: false, shapers: [shaper({})], ...over });
}

/** The card's lines as the pane draws them, open, at `columns` wide: the row's left text, its right text. */
function frame(summary: ReturnType<typeof record>, columns: number): string[] {
  const turn = withTaskContext("## Repository manifest\n---\nFix it.\n\n## Task kind contract: Fix a bug\nReproduce first.", SECTION);
  const read = composeLaunchContext({
    sessionId: "w-1", kind: "bugfix", hasRepository: true, turn, request: "Fix it.",
    standing: null, skills: null, shaping: { enabled: true, summary, delivered: SECTION },
  });
  const card = launchCard("t", { read, open: true, section: null }, columns, { toggleLaunch: () => undefined, toggleLaunchSection: () => undefined });
  const lines = [card.summary.spans ?? [], ...card.parts.flatMap((part) => {
    if (part.kind !== "row") return [];
    const node = part.node;
    if (node.kind === "button") return [[...(node.button.spans ?? []), ...(node.button.right ?? [])]];
    if (node.kind === "text") return [[...node.line.spans, ...(node.line.right ?? [])]];
    return [];
  })];
  return lines.map((spans) => spansText(spans));
}

test("the pane's Task context row says who answered and what came back, and fits a 60 column dock", () => {
  const lines = frame(record({}), 60);
  const row = lines.find((line) => line.includes("Task context"));
  assert.ok(row, "the card has a Task context row");
  assert.match(row, /Task context\s+4 entries · Sh/, "the count survives a narrow dock; only the tail of the name is clipped");
  assert.match(row, /3\.2 KiB$/, "the size is on the right, and not repeated in the detail");
  assert.ok(row.length <= 60, `the row is ${row.length} columns`);
  assert.equal([...row.matchAll(/3\.2 KiB/g)].length, 1);
});

test("a degraded launch's row names the reason first, then who still added entries", () => {
  const failed = shaper({ id: "bad", label: "Guidance", outcome: "timed_out", reason: "Timed out after 5 s.", entries: 0, bytes: 0, version: null });
  const lines = frame(record({ state: "degraded", entries: 4, shapers: [failed, shaper({})] }), 140);
  const row = lines.find((line) => line.includes("Task context"));
  assert.match(row ?? "", /degraded · Guidance: Timed out after 5 s\. · Shared context v0\.3\.0 added 4 entries/);
});
