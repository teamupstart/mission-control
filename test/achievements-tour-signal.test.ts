import assert from "node:assert/strict";
import test from "node:test";
import { syncTourSignal, tourClosed, tourOpened } from "../src/web/achievements/tour-signal.ts";

// The dashboard's tour window signal (`src/web/achievements/tour-signal.ts`). A page that names its
// tour when it cleans up ends only a run of that tour: voice practice, left for a tour opened from
// the palette, must not close the newer one.

test("a close that names its tour ends only a run of that tour", (t) => {
  const sent: [string, string][] = [];
  t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
    const { tourId, state } = JSON.parse(String(init.body)) as { tourId: string; state: string };
    sent.push([tourId, state]);
    return new Response(null, { status: 204 });
  });
  syncTourSignal(true);

  tourOpened("voice-practice");
  tourOpened("residents");
  tourClosed("exited", "voice-practice");
  assert.deepEqual(sent, [["voice-practice", "started"], ["voice-practice", "exited"], ["residents", "started"]],
    "the newer tour keeps running");

  tourClosed("finished", "residents");
  assert.deepEqual(sent.at(-1), ["residents", "finished"]);

  // A close that names no tour ends whichever run is active.
  tourOpened("voice-practice");
  tourClosed("exited");
  assert.deepEqual(sent.at(-1), ["voice-practice", "exited"]);
  tourClosed("exited");
  assert.equal(sent.length, 6, "with no run active, a close sends nothing");
  syncTourSignal(false);
});
