import assert from "node:assert/strict";
import test from "node:test";

import { clampPaneSize, contentLimitedSize, drawnMetrics, paneBounds, spaceAbove } from "../src/web/lib/pane-size.ts";

// The stacked numbers are the Scouts reader's: a 48px floor for the prompt, 280px kept for the report.
const stacked = {
  containerSize: 861, above: 190, dividerSize: 0, minTrailing: 280, minimum: 48, maximum: 2000, stacked: true,
};
// A window too short to give both: 421 - 190 - 280 leaves less than nothing.
const shortWindow = { ...stacked, containerSize: 421 };

test("a stacked pane may grow into what neither the content above nor the report needs", () => {
  assert.deepEqual(paneBounds(stacked), { min: 48, max: 391 });
  assert.deepEqual(paneBounds({ ...stacked, dividerSize: 8 }), { min: 48, max: 383 });
});

test("a short window still leaves a stacked pane its minimum", () => {
  assert.deepEqual(paneBounds(shortWindow), { min: 48, max: 48 });
  // Some room, but under the floor: the floor still wins.
  assert.deepEqual(paneBounds({ ...stacked, containerSize: 500 }), { min: 48, max: 48 });
});

test("a side by side pane gives way instead, since its container has nothing to scroll", () => {
  const split = { containerSize: 400, above: 0, dividerSize: 0, minTrailing: 320, minimum: 140, stacked: false };
  assert.deepEqual(paneBounds(split), { min: 80, max: 80 });
  assert.deepEqual(paneBounds({ ...split, containerSize: 300 }), { min: 0, max: 0 });
  assert.deepEqual(paneBounds({ ...split, containerSize: 1000 }), { min: 140, max: 680 });
});

test("a configured maximum caps the room", () => {
  assert.deepEqual(paneBounds({ ...stacked, maximum: 200 }), { min: 48, max: 200 });
  assert.deepEqual(paneBounds({ ...stacked, maximum: undefined }), { min: 48, max: 391 });
});

test("scrolling the container does not change what sits above the pane", () => {
  // Unscrolled, the pane starts 190px into a container whose top is at 39.
  assert.equal(spaceAbove(229, 39, 0), 190);
  // Scrolled by 67px, the pane has moved up by as much, and the answer is the same.
  assert.equal(spaceAbove(162, 39, 67), 190);
  assert.deepEqual(
    paneBounds({ ...stacked, above: spaceAbove(162, 39, 67) }),
    paneBounds({ ...stacked, above: spaceAbove(229, 39, 0) }),
  );
});

test("a requested size is held between the bounds, in whole pixels", () => {
  const bounds = { min: 48, max: 391 };
  assert.equal(clampPaneSize(10, bounds), 48);
  assert.equal(clampPaneSize(200.6, bounds), 201);
  assert.equal(clampPaneSize(5000, bounds), 391);
});

test("a resize stops at the content, and is refused when the content fits inside the floor", () => {
  assert.equal(contentLimitedSize(300, 120, 48), 120);
  assert.equal(contentLimitedSize(90, 120, 48), 90);
  assert.equal(contentLimitedSize(300, 48, 48), null, "content exactly at the floor");
  assert.equal(contentLimitedSize(300, 30, 48), null, "content under the floor");
  assert.equal(contentLimitedSize(48, 30, 48), null, "asking for less saves nothing either");
  // A side by side pane has no content limit.
  assert.equal(contentLimitedSize(5000, Number.POSITIVE_INFINITY, 140), 5000);
});

test("the separator reports what the pane draws, never more than its content", () => {
  assert.deepEqual(drawnMetrics(391, { min: 48, max: 391 }, 120), { size: 120, min: 48, max: 120 });
  assert.deepEqual(drawnMetrics(104, { min: 48, max: 391 }, 30), { size: 30, min: 30, max: 30 });
  assert.deepEqual(
    drawnMetrics(320, { min: 140, max: 680 }, Number.POSITIVE_INFINITY),
    { size: 320, min: 140, max: 680 },
  );
});
