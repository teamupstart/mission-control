import assert from "node:assert/strict";
import test from "node:test";
import { voiceRevealHandler } from "../src/main/voice-reveal.ts";

function harness(platform: NodeJS.Platform = "darwin") {
  const calls: string[] = [];
  const mainFrame = { frame: "main" };
  const owner = { mainFrame };
  const handler = voiceRevealHandler({ owner: () => owner, show: () => calls.push("show"), focusApp: () => calls.push("focus-app"), platform });
  return { calls, handler, owner, mainFrame };
}

test("activate takes focus from another app before the window is shown", () => {
  const h = harness();
  h.handler({ sender: h.owner, senderFrame: h.mainFrame }, true);
  assert.deepEqual(h.calls, ["focus-app", "show"]);
});

test("without activate the window is revealed as before, and nothing takes focus from another app", () => {
  for (const activate of [undefined, false, "true", 1]) {
    const h = harness();
    h.handler({ sender: h.owner, senderFrame: h.mainFrame }, activate);
    assert.deepEqual(h.calls, ["show"], String(activate));
  }
});

test("another frame or window is refused, as today", () => {
  const h = harness();
  h.handler({ sender: h.owner, senderFrame: { frame: "child" } }, true);
  h.handler({ sender: {}, senderFrame: h.mainFrame }, true);
  assert.deepEqual(h.calls, []);
});

test("focus is taken only on macOS", () => {
  const h = harness("linux");
  h.handler({ sender: h.owner, senderFrame: h.mainFrame }, true);
  assert.deepEqual(h.calls, ["show"]);
});
