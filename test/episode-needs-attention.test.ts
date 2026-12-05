import assert from "node:assert/strict";
import test from "node:test";
import type { ManagedEpisodeView, RecoveryCheckoutView } from "../src/shared/types.ts";
import { episodeNeedsAttention } from "../src/web/lib/episode-needs-attention.ts";

const ended: ManagedEpisodeView = {
  id: "episode", sessionId: "session", name: "Sidekick", taskId: null, state: "ended",
  refusal: null, disposition: "Ended without shipping", holdReason: null,
  receiptPending: false, deliveryOutcome: null, observedPrState: null, checkouts: [],
};
const returned: RecoveryCheckoutView = {
  path: "/checkout", repoRoot: "/repo", state: "no-changes", returnState: "returned",
  reason: null, itemId: null, baseOid: null, expiresAt: null, expiresInMs: null, restores: [], returnReason: null,
};
const saved = { ...returned, state: "saved" as const, expiresInMs: 1000 };
function withCheckout(view: Partial<RecoveryCheckoutView>): ManagedEpisodeView {
  return { ...ended, checkouts: [returned.path], recovery: [{ ...returned, ...view }] };
}

const cases: [string, ManagedEpisodeView, boolean][] = [
  ["closed without obligations", ended, false],
  ["recoverable", { ...ended, state: "recoverable" }, true],
  ["ending", { ...ended, state: "ending" }, true],
  ["pending receipt", { ...ended, receiptPending: true }, true],
  ["owned checkout before recovery starts", { ...ended, checkouts: [returned.path] }, true],
  ["held return after expiry", withCheckout({ returnState: "held", state: "expired" }), true],
  ["pending return", withCheckout({ returnState: "pending" }), true],
  // Return requires published or empty capture evidence. These pre-capture states
  // cannot create another operator obligation after that generation was returned.
  ["returned with saving state", withCheckout({ state: "saving" }), false],
  ["returned with pending capture", withCheckout({ state: "pending" }), false],
  ["returned with waiting-shutdown state", withCheckout({ state: "waiting-shutdown" }), false],
  ["returned with no changes", withCheckout(returned), false],
  ["returned with expired diff", withCheckout({ state: "expired" }), false],
  ["returned with saved diff", withCheckout(saved), true],
  ["saved diff at its deadline", withCheckout({ ...saved, expiresInMs: 0 }), false],
  ["completed restore", withCheckout({ ...saved, restores: [{
    id: "restore", destination: "/destination", state: "completed", completedAt: 1, error: null,
  }] }), false],
  ["unmatched second checkout", { ...withCheckout(returned), checkouts: [returned.path, "/another"] }, true],
];
for (const [name, episode, expected] of cases) {
  test(name, () => assert.equal(episodeNeedsAttention(episode), expected));
}
