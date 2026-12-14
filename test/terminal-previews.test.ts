import assert from "node:assert/strict";
import test from "node:test";

import { HEADLESS_MODE_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  isTerminalPreview,
  TERMINAL_PREVIEW_FLAGS,
  terminalPreviewHidden,
  terminalPreviewsKey,
} from "../src/shared/terminal-previews.ts";

test("each previewed terminal backend names the flag that lists it", () => {
  assert.deepEqual(TERMINAL_PREVIEW_FLAGS, { "herdr-app": HEADLESS_MODE_FLAG_ID });
  assert.equal(isTerminalPreview("herdr-app"), true);
  assert.equal(isTerminalPreview("herdr"), false);
  assert.equal(isTerminalPreview("tmux"), false);
});

test("a previewed backend is hidden only while its own flag is off", () => {
  assert.equal(terminalPreviewHidden("herdr-app", () => false), true);
  assert.equal(terminalPreviewHidden("herdr-app", (flag) => flag === HEADLESS_MODE_FLAG_ID), false);
  // A backend that is not in preview is never hidden by a flag.
  assert.equal(terminalPreviewHidden("tmux", () => false), false);
});

test("the refetch key changes when a terminal preview is switched, and only then", () => {
  const off = terminalPreviewsKey(() => false);
  const on = terminalPreviewsKey((flag) => flag === HEADLESS_MODE_FLAG_ID);
  assert.notEqual(off, on);
  assert.equal(terminalPreviewsKey((flag) => flag === HEADLESS_MODE_FLAG_ID || flag === "task-shaping"), on);
});
