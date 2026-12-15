/**
 * What is at stake: the topbar's attention segment must never count something nothing can open.
 *
 * The review modal is keyed on a SESSION - `modalSession` is `sessions.find(...)`, and
 * `modalOpen` is false without one. So a pending review whose session is gone was not merely
 * a wrong number: the click set `reviewSessionId` to an id that matched nothing and did nothing
 * at all, with no way for the operator to reach or clear the eight agents the readout said were
 * blocked on them. That is the shape the live install was in.
 *
 * The daemon settling those is the real fix (`review-session-orphan.test.ts`). This pins the
 * half that makes it unreproducible: the figure and what opens under it read ONE fold, and that
 * fold joins pending reviews to the stream's live sessions. That drops orphans during startup
 * and keeps questions from sessions that are outside the fleet, including Copilot. The fold's
 * behavior is exercised in `attention-inbox.test.ts`.
 *
 * Driven from source for the reason `topbar-popover-dismiss.test.ts` gives: App sits behind
 * an SSE stream that hangs headless automation, and there is no jsdom here.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const app = readFileSync(fileURLToPath(new URL("../src/web/App.tsx", import.meta.url)), "utf8");
const topbar = readFileSync(
  fileURLToPath(new URL("../src/web/components/Topbar.tsx", import.meta.url)),
  "utf8",
);

test("the fold joins questions to the live stream, and the count and the click both use the fold", () => {
  const memo = app.slice(app.indexOf("const attentionInput = useMemo"));
  const input = memo.slice(0, memo.indexOf("    [\n"));
  assert.match(input, /reviewSessions: streamSessions/);
  assert.match(app, /: foldAttention\(attentionInput\)/, "the inbox fold must be the fold of that one input");

  // The segment now lives inside `FleetPulse` and takes ONE `inbox` prop, so the four readings
  // that used to be spelled out side by side (gate, plural, sentence, figure) cannot drift from
  // each other by construction.
  // Two hops since the bar became its own component: `App` hands `Topbar` the fold's total,
  // and `Topbar` hands it to the pulse untouched. Both are pinned, so neither hop can swap in
  // a second count.
  const handoff = app.slice(app.indexOf("<Topbar"));
  assert.match(
    handoff.slice(0, handoff.indexOf("/>")),
    /inbox=\{attention\.total\}/,
    "the bar must be handed the fold's own total, not a second count of anything",
  );
  const relay = topbar.slice(topbar.indexOf("<FleetPulse"));
  assert.match(
    relay.slice(0, relay.indexOf("/>")),
    // Under the `inbox-title-bar` preview the Inbox mark draws the total and the pulse none.
    /inbox=\{props\.inboxMark \? 0 : props\.inbox\}/,
    "the pulse must be handed the bar's own total, untouched",
  );

  const pulse = topbar.slice(topbar.indexOf("function FleetPulse"));
  const chip = pulse.slice(pulse.indexOf("{inbox > 0 &&"), pulse.indexOf("</div>\n  );"));
  assert.notEqual(chip.length, 0, "the segment no longer gates on the fold's total");

  // Each reading asserted by NAME rather than by counting occurrences of `inbox`. A bare count
  // passes for the wrong reasons - reword the tooltip and the number moves, while a reading
  // that silently switched to another source keeps the total intact - and the figure itself
  // tells a later reader nothing about which four things had to agree.
  for (const [what, pattern] of [
    ["the gate", /\{inbox > 0 &&/],
    ["the figure", /n=\{inbox\}/],
    ["the tooltip's count", /\$\{inbox\} thing/],
    ["the tooltip's singular/plural", /inbox === 1/],
  ] as const) {
    assert.match(chip, pattern, `${what} no longer reads the \`inbox\` prop`);
  }
  assert.doesNotMatch(
    chip,
    /pendingReviews|attention\.total/,
    "the segment reads its prop only",
  );

  // And the click, which is the half that was a dead end: it opens the inbox, which renders
  // the SAME fold object the figure counted - there is no second query behind it.
  assert.match(
    handoff.slice(0, handoff.indexOf("/>")),
    /onOpenInbox=\{\(\) => setInbox\(\{ focusSessionId: null \}\)\}/,
    "clicking the chip opens the inbox without a conversation focus target",
  );
  const inbox = app.slice(app.indexOf("<AttentionInbox"));
  assert.match(inbox.slice(0, inbox.indexOf("/>")), /fold=\{attention\}/);
});

test("`pendingReviews` itself stays whole for the callers asking a different question", () => {
  // Foreman's draft staleness asks whether a review was RESOLVED - narrowing that by session
  // liveness would report a live draft as stale the moment its agent's card went away.
  const ids = app.slice(app.indexOf("const pendingReviewIds"));
  assert.match(ids.slice(0, ids.indexOf("],")), /pendingReviews\.map\(\(r\) => r\.id\)/);
});
