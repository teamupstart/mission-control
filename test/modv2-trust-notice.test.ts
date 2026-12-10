import assert from "node:assert/strict";
import test from "node:test";
import { trustToasts } from "../src/modv2/hooks/trust-notice.ts";

const answer = (trust: { repoTrusted: boolean; autoTrusted: boolean; liveEnabled: boolean } | undefined, repoRoot: string | null = "/Users/me/code/payments-api") =>
  ({ repoRoot, trust });

test("a repository the daemon just trusted is named once", () => {
  assert.deepEqual(trustToasts(answer({ repoTrusted: true, autoTrusted: true, liveEnabled: true }), false), {
    texts: ["Trusted payments-api for Mission Control workflows"],
    liveOffShown: false,
  });
  assert.deepEqual(trustToasts(answer({ repoTrusted: true, autoTrusted: false, liveEnabled: true }), false).texts, []);
});

test("Live delivery off is said once a session, beside a fresh trust", () => {
  const first = trustToasts(answer({ repoTrusted: true, autoTrusted: true, liveEnabled: false }), false);
  assert.deepEqual(first.texts, [
    "Trusted payments-api for Mission Control workflows",
    "Live delivery is off: review feedback won't reach agents. Turn it on in Settings > Workflows",
  ]);
  assert.equal(first.liveOffShown, true);
  const later = trustToasts(answer({ repoTrusted: true, autoTrusted: false, liveEnabled: false }), first.liveOffShown);
  assert.deepEqual(later, { texts: [], liveOffShown: true });
});

test("an older daemon, or a session outside a repository, earns no toast", () => {
  assert.deepEqual(trustToasts(answer(undefined), false), { texts: [], liveOffShown: false });
  assert.deepEqual(trustToasts(answer({ repoTrusted: false, autoTrusted: false, liveEnabled: false }, null), false).texts, []);
});
