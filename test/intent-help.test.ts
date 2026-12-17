import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReviewItem } from "../src/shared/types.ts";
import {
  INTENT_HELP_COPY,
  INTENT_HELP_GAP,
  INTENT_HELP_INSET,
  INTENT_HELP_WIDTH,
  IntentHelp,
  IntentHelpPopover,
  placeIntentHelpPopover,
} from "../src/web/components/IntentHelp.tsx";
import { ReviewCard } from "../src/web/components/ReviewModal.tsx";

test("placeIntentHelpPopover opens below the trigger and clamps within the viewport", () => {
  const normal = placeIntentHelpPopover(
    { top: 120, bottom: 140, left: 200, right: 220 },
    { width: 1200, height: 800 },
  );
  assert.equal(normal.placement, "below");
  assert.equal(normal.width, INTENT_HELP_WIDTH);
  assert.equal(normal.top, 140 + INTENT_HELP_GAP);
  assert.equal(normal.bottom, undefined);
  assert.ok(normal.left >= INTENT_HELP_INSET);
  assert.ok(normal.left + normal.width <= 1200 - INTENT_HELP_INSET);
  assert.equal(normal.left + normal.caretLeft, 210);

  // Near the right edge: clamp left and move the caret toward the trigger center.
  const rightEdge = placeIntentHelpPopover(
    { top: 120, bottom: 140, left: 1160, right: 1180 },
    { width: 1200, height: 800 },
  );
  assert.equal(rightEdge.left + rightEdge.width, 1200 - INTENT_HELP_INSET);
  assert.equal(rightEdge.left + rightEdge.caretLeft, 1170);

  // Near the bottom edge: flip above the trigger.
  const bottomEdge = placeIntentHelpPopover(
    { top: 720, bottom: 740, left: 180, right: 200 },
    { width: 1200, height: 800 },
  );
  assert.equal(bottomEdge.placement, "above");
  assert.equal(bottomEdge.top, undefined);
  assert.equal(bottomEdge.bottom, 800 - 720 + INTENT_HELP_GAP);

  // Narrow viewport: shrink width to stay inside insets.
  const narrow = placeIntentHelpPopover(
    { top: 100, bottom: 120, left: 12, right: 32 },
    { width: 320, height: 640 },
  );
  assert.equal(narrow.width, 320 - 2 * INTENT_HELP_INSET);
  assert.equal(narrow.left, INTENT_HELP_INSET);
});

test("IntentHelp renders accessible closed triggers for both card and tab surfaces", () => {
  const cardHtml = renderToStaticMarkup(createElement(IntentHelp, { surface: "card" }));
  assert.match(cardHtml, /aria-label="Why review task intent\?"/);
  assert.match(cardHtml, /aria-haspopup="dialog"/);
  assert.match(cardHtml, /aria-expanded="false"/);
  assert.match(cardHtml, /class="tt-desc">Why review task intent\?</);
  assert.ok(!cardHtml.includes("intent-help-popover"), "popover stays closed on initial render");

  const tabHtml = renderToStaticMarkup(createElement(IntentHelp, { surface: "tab" }));
  assert.match(tabHtml, /aria-label="Why task intent matters"/);
  assert.match(tabHtml, /aria-haspopup="dialog"/);
  assert.match(tabHtml, /aria-expanded="false"/);
  assert.match(tabHtml, /class="tt-desc">Why task intent matters</);
  assert.ok(!tabHtml.includes("intent-help-popover"), "popover stays closed on initial render");
});

test("IntentHelpPopover renders dialog landmarks and accurate Foreman copy for both surfaces", () => {
  const place = placeIntentHelpPopover(
    { top: 100, bottom: 120, left: 100, right: 120 },
    { width: 1200, height: 800 },
  );

  for (const surface of ["card", "tab"] as const) {
    const copy = INTENT_HELP_COPY[surface];
    const html = renderToStaticMarkup(
      createElement(IntentHelpPopover, {
        dialogId: `dlg-${surface}`,
        titleId: `title-${surface}`,
        bodyId: `body-${surface}`,
        copy,
        place,
        onClose: () => {},
      }),
    );
    assert.match(html, /role="dialog"/);
    assert.match(html, new RegExp(`aria-labelledby="title-${surface}"`));
    assert.match(html, new RegExp(`aria-describedby="body-${surface}"`));
    assert.match(html, /aria-label="Close task intent help"/);
    assert.match(html, /judge when work is complete and whether it is eligible to submit to a workflow/);
  }
  assert.match(INTENT_HELP_COPY.card.changes, /Approving updates the intent and notifies the session/);
  assert.match(INTENT_HELP_COPY.tab.changes, /applies to active workflow runs on their next round/);
});

test("ReviewCard renders the intent contextual help trigger inside IntentProposalCard header", () => {
  const review: ReviewItem = {
    id: "rev-intent-help-1",
    sessionId: "sess-1",
    kind: "input",
    title: "Change this session's intent?",
    body: "Proposed intent",
    status: "pending",
    response: null,
    createdAt: Date.now(),
    resolvedAt: null,
    decisions: [
      {
        id: "decide-intent-proposal",
        question: "Change the intent to the text in the box?",
        options: [
          { id: "accept", label: "Accept" },
          { id: "keep", label: "Keep current intent" },
        ],
      },
    ],
    intentProposal: {
      source: "classifier",
      taskId: "task-1",
      objectiveVersion: 1,
      currentIntent: "Add help to intent cards",
      instruction: "Also add help to the Intent tab",
      proposed: "Add help to intent cards and the Intent tab",
      alternatives: [],
      canStopAsking: true,
      outcome: null,
      gaps: null,
      mismatchTrigger: null,
      summary: "Expands scope to include the Intent tab.",
    },
  };
  const html = renderToStaticMarkup(createElement(ReviewCard, { review }));
  assert.match(html, /class="review review-input review-intent"/);
  assert.match(html, /class="intent-help-btn"/);
  assert.match(html, /aria-label="Why review task intent\?"/);
});
