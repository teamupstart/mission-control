import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { ManagedEpisodeView, RecoveryCheckoutView } from "../src/shared/types.ts";
import { checkoutPathTail, ManagedEpisodeHistory, recoveryExpiry } from "../src/web/components/ManagedEpisodeHistory.tsx";

const HOLD = "This checkout is on an ordinary shared filesystem, which cannot block writes through files that are already open.";
const NEXT_STEPS = "Stop anything still writing to it, then inspect the checkout and keep any later changes before you remove it yourself.";
const recoverable: ManagedEpisodeView = {
  id: "episode-recoverable", sessionId: "session", name: "Fix flaky resume receipt test", taskId: null, state: "recoverable",
  refusal: null, disposition: null, holdReason: null, receiptPending: false, deliveryOutcome: null, observedPrState: null,
  checkouts: ["/Users/op/.mission-control/worktrees/7c1e40aa/mission-control"],
};
const saved: RecoveryCheckoutView = {
  path: "/Users/op/.mission-control/worktrees/9b20f1c4/mission-control", repoRoot: "/Users/op/workspace/mission-control",
  state: "saved", reason: null, itemId: "f3a9c2d1-item", baseOid: null, expiresAt: Date.UTC(2026, 11, 10, 21, 30), expiresInMs: 1000,
  restores: [], returnState: "held", returnReason: `${HOLD} ${NEXT_STEPS}`,
};
const closed: ManagedEpisodeView = {
  ...recoverable, id: "episode-closed", name: "Hide settled episodes", state: "ended", disposition: "Ended without shipping",
  checkouts: [saved.path], recovery: [saved],
};

function render(episodes: ManagedEpisodeView[], readError: string | null = null): string {
  return renderToStaticMarkup(<ManagedEpisodeHistory tasks={[]} episodesNeedingAttention={episodes} readError={readError} refresh={() => {}} />);
}

test("a checkout path shows its last two segments", () => {
  assert.equal(checkoutPathTail("/Users/op/.mission-control/worktrees/7c1e40aa/mission-control"), "7c1e40aa/mission-control");
  assert.equal(checkoutPathTail("/repo/checkout"), null);
});

test("a recoverable episode is amber, keeps its full path and says when its diff starts", () => {
  const html = render([recoverable]);
  assert.match(html, /<section class="board-col tone-attention mh-col" aria-label="Managed session history">/);
  assert.match(html, /<span class="board-col-n">1<\/span>/);
  assert.match(html, /<article class="mh-card tone-attention">/);
  assert.match(html, /<span class="tile-flag mh-state">Recoverable<\/span>/);
  assert.match(html, /<span class="mh-kind k-exit">Unexpected exit<\/span>/);
  assert.match(html, /<span class="dim">…\/<\/span>7c1e40aa\/mission-control/);
  assert.match(html, /<span class="sr-only">\/Users\/op\/\.mission-control\/worktrees\/7c1e40aa\/mission-control<\/span>/);
  assert.match(html, />Held for guarded recovery</);
  assert.match(html, />Recovery diff starts once the session is ended</);
  // No recovery view yet, so no group named for it.
  assert.doesNotMatch(html, /Recovery for /);
  assert.match(html, />Resume<\/button>/);
  assert.match(html, />Complete<\/button>/);
});

test("a resident being recovered shows its held checkout and offers neither Resume nor Complete", () => {
  const html = render([{ ...recoverable, resident: true }]);
  assert.match(html, /<article class="mh-card tone-working">/);
  assert.match(html, />Recovering automatically</);
  assert.match(html, />Held for guarded recovery</);
  assert.doesNotMatch(html, /<button/);
});

test("an ended resident keeps its held checkout, its saved recovery diff and Restore in view", () => {
  const html = render([{ ...closed, resident: true }]);
  assert.match(html, />Held for guarded recovery</);
  assert.ok(html.includes(`Recovery diff saved · <b>Expires ${recoveryExpiry(saved.expiresAt!)}</b>`));
  assert.match(html, />Restore[^<]*<\/button>/);
  assert.equal(html, render([closed]), "the same card an ordinary task session gets");
});

test("a closed episode's checkout shows its flag, bold expiry and its whole return hold", () => {
  const html = render([closed], "Could not load session history. Retrying…");
  assert.match(html, /<p class="mh-banner" role="alert"><i aria-hidden="true"><\/i>Could not load session history\. Retrying…<\/p>/);
  assert.match(html, /<article class="mh-card tone-neutral">/);
  assert.match(html, /<span class="tile-flag mh-state">Closed<\/span>/);
  assert.match(html, new RegExp(`role="group" aria-label="Recovery for ${saved.path.replace(/\./g, "\\.")}"`));
  assert.ok(html.includes(`Recovery diff saved · <b>Expires ${recoveryExpiry(saved.expiresAt!)}</b>`));
  // The whole reason stays on the card, next steps included, with nothing behind a disclosure.
  assert.ok(html.includes(`<p class="mh-note"><b>Return held:</b> ${HOLD} ${NEXT_STEPS}</p>`));
  assert.doesNotMatch(html, /<details|<summary/);
  assert.match(html, />Restore<\/button>/);
  assert.match(html, />Retry return<\/button>/);
  assert.doesNotMatch(html, />Recovery diff starts once the session is ended</);
});

test("waiting states are blue and a returned checkout says Returned", () => {
  const html = render([
    { ...recoverable, receiptPending: true },
    { ...closed, state: "ending", recovery: [{ ...saved, state: "waiting-shutdown", returnState: "returned", returnReason: null }] },
  ]);
  assert.match(html, /<span class="tile-flag mh-state is-wrap">Waiting for resume launch confirmation<\/span>/);
  assert.match(html, /<span class="tile-flag mh-state is-wrap">Waiting for shutdown<\/span>/);
  assert.equal(html.match(/class="mh-card tone-working"/g)?.length, 2);
  assert.match(html, /<span class="tile-flag mh-returned">Returned<\/span>/);
  // The kicker's tone follows the typed disposition, so each one is pinned here.
  assert.match(html, /<span class="mh-kind">Ended without shipping<\/span>/);
  assert.match(render([{ ...closed, disposition: "Completed" }]), /<span class="mh-kind k-done">Completed<\/span>/);
  assert.match(html, />Retry shutdown<\/button>/);
  assert.doesNotMatch(html, />Retry return</);
});
