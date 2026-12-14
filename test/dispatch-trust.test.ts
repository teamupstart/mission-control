// The Dispatch trust card's pure rules (`src/web/lib/dispatch-trust.ts`) and its markup before the
// daemon's folder offer lands: when the card shows before submit, which repositories it names, and
// what its buttons are called.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DispatchTrustCard } from "../src/web/components/DispatchTrustCard.tsx";
import type { BacklogTrustView } from "../src/web/lib/backlog-copy.ts";
import {
  autopilotWouldJudge,
  dispatchAutopilotTrustHold,
  draftReposListed,
  folderPressMessage,
  folderPressOutcome,
  resolveTrustDraft,
  type FolderPressRead,
  type RepositoryTrustOfferRead,
  trustFolderButtonLabel,
  trustRepositoryButtonLabel,
  type DispatchTrustDraft,
} from "../src/web/lib/dispatch-trust.ts";

const live: BacklogTrustView = {
  enabled: true,
  mode: "live",
  running: true,
  autoBacklog: true,
  repoAllowlist: [],
};
const KNOWN = ["/work/code/api", "/work/code/web", "/work/other/docs"];
const draft = (over: Partial<DispatchTrustDraft> = {}): DispatchTrustDraft => ({
  repoRoot: "/work/code/api",
  extraRepoRoots: [],
  enabled: true,
  kind: "ship",
  ...over,
});

test("an untrusted repository with autopilot armed is held, and named", () => {
  assert.deepEqual(dispatchAutopilotTrustHold(draft(), live), ["/work/code/api"]);
});

test("nothing is held unless Foreman is enabled, Live, running and taking the backlog", () => {
  assert.equal(dispatchAutopilotTrustHold(draft(), null), null, "a posture not yet read never guesses");
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, enabled: false }), null);
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, mode: "dry-run" }), null, "dry-run launches nothing");
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, running: false }), null);
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, autoBacklog: false }), null, "autopilot off");
});

test("the draft's own autopilot switch off, or an empty repository, holds nothing", () => {
  assert.equal(dispatchAutopilotTrustHold(draft({ enabled: false }), live), null);
  assert.equal(dispatchAutopilotTrustHold(draft({ repoRoot: "  " }), live), null);
});

test("a repository the allowlist covers, by its own entry or a folder, is not held", () => {
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, repoAllowlist: ["/work/code/api"] }), null);
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, repoAllowlist: ["/work/code"] }), null);
  assert.deepEqual(
    dispatchAutopilotTrustHold(draft(), { ...live, repoAllowlist: ["/work/code/api-v2"] }),
    ["/work/code/api"],
    "a sibling sharing a prefix is not a parent",
  );
});

test("attached repositories are held too, in dispatch order, after the primary", () => {
  const multi = draft({ extraRepoRoots: ["/work/code/web", " ", "/work/other/docs"] });
  assert.deepEqual(dispatchAutopilotTrustHold(multi, live), ["/work/code/api", "/work/code/web", "/work/other/docs"]);
  assert.deepEqual(
    dispatchAutopilotTrustHold(multi, { ...live, repoAllowlist: ["/work/code"] }),
    ["/work/other/docs"],
    "a trusted primary does not launder an untrusted attachment",
  );
});

test("a draft is listed only when every repository it names is one the picker lists", () => {
  assert.equal(draftReposListed(draft(), KNOWN), true);
  assert.equal(draftReposListed(draft({ repoRoot: "/work/code/api/" }), KNOWN), true, "a trailing slash is still listed");
  assert.equal(draftReposListed(draft({ repoRoot: "/work/co" }), KNOWN), false, "a path half typed is not");
  assert.equal(draftReposListed(draft({ extraRepoRoots: ["/work/code/we"] }), KNOWN), false, "nor is an unlisted attachment");
  assert.equal(draftReposListed(draft({ repoRoot: "/elsewhere/repo" }), KNOWN), false, "a real repository outside the index is unlisted");
});

test("an unlisted repository is still held: listing decides when it is judged, never whether", () => {
  assert.deepEqual(dispatchAutopilotTrustHold(draft({ repoRoot: "/elsewhere/repo" }), live), ["/elsewhere/repo"]);
});

const offerRead = (repoRoot: string): RepositoryTrustOfferRead => ({
  status: "ok",
  offer: { repoRoot, grants: { foreman: false, workflows: false, inspector: false }, folder: null },
});

test("a draft is judged on the main checkouts its paths resolve to, so a grant on the checkout clears it", () => {
  const worktreeDraft = draft({ repoRoot: "/work/trees/api-feature", extraRepoRoots: ["/work/code/web/src"] });
  const reads = new Map<string, RepositoryTrustOfferRead>([
    ["/work/trees/api-feature", offerRead("/work/code/api")],
    ["/work/code/web/src", offerRead("/work/code/web")],
  ]);
  const resolved = resolveTrustDraft(worktreeDraft, reads);
  assert.ok(resolved);
  assert.equal(resolved.draft.repoRoot, "/work/code/api");
  assert.deepEqual(resolved.draft.extraRepoRoots, ["/work/code/web"]);
  assert.deepEqual([...resolved.offers.keys()], ["/work/code/api", "/work/code/web"]);
  // The raw worktree path is not under the grant; the resolved checkout is.
  const granted = { ...live, repoAllowlist: ["/work/code/api", "/work/code/web"] };
  assert.deepEqual(dispatchAutopilotTrustHold(worktreeDraft, granted), ["/work/trees/api-feature"]);
  assert.equal(dispatchAutopilotTrustHold(resolved.draft, granted), null);
});

test("a draft with any path still being read, or refused, is not judged", () => {
  const two = draft({ extraRepoRoots: ["/work/code/web"] });
  assert.equal(resolveTrustDraft(two, new Map([["/work/code/api", offerRead("/work/code/api")]])), null, "an unread attachment");
  assert.equal(resolveTrustDraft(two, new Map<string, RepositoryTrustOfferRead>([
    ["/work/code/api", offerRead("/work/code/api")],
    ["/work/code/web", { status: "pending" }],
  ])), null);
  assert.equal(resolveTrustDraft(draft(), new Map<string, RepositoryTrustOfferRead>([["/work/code/api", { status: "refused" }]])), null,
    "a refused path is not a repository");
});

test("a path the daemon could not answer is left out, so it hides no other repository's offer", () => {
  const two = draft({ extraRepoRoots: ["/work/code/web"] });
  const resolved = resolveTrustDraft(two, new Map<string, RepositoryTrustOfferRead>([
    ["/work/code/api", { status: "unavailable" }],
    ["/work/code/web", offerRead("/work/code/web")],
  ]));
  assert.ok(resolved);
  assert.equal(resolved.draft.repoRoot, "/work/code/web");
  assert.deepEqual(resolved.draft.extraRepoRoots, []);
  assert.deepEqual(dispatchAutopilotTrustHold(resolved.draft, live), ["/work/code/web"]);
  assert.equal(resolveTrustDraft(draft(), new Map<string, RepositoryTrustOfferRead>([["/work/code/api", { status: "unavailable" }]])), null,
    "nothing resolved, nothing to judge yet");
});

test("autopilot judges a draft only in the posture that would schedule it, whatever the allowlist", () => {
  assert.equal(autopilotWouldJudge(draft(), { ...live, repoAllowlist: ["/work/code/api"] }), true);
  assert.equal(autopilotWouldJudge(draft(), null), false);
  assert.equal(autopilotWouldJudge(draft(), { ...live, mode: "dry-run" }), false);
  assert.equal(autopilotWouldJudge(draft({ enabled: false }), live), false);
  assert.equal(autopilotWouldJudge(draft({ kind: "chat" }), live), false);
});

test("a kind autopilot never takes is not held", () => {
  assert.equal(dispatchAutopilotTrustHold(draft({ kind: "chat" }), live), null);
});

test("the folder button names the folder and its repository count, and drops an unknown count", () => {
  assert.equal(trustFolderButtonLabel({ path: "/u/code", displayPath: "~/code", repoCount: 3 }), "Trust ~/code (3 repositories)");
  assert.equal(trustFolderButtonLabel({ path: "/u/code", displayPath: "~/code", repoCount: 1 }), "Trust ~/code (1 repository)");
  assert.equal(trustFolderButtonLabel({ path: "/u/code", displayPath: "~/code", repoCount: null }), "Trust ~/code");
});

test("the repository button says this repository, or which one when several are missing", () => {
  assert.equal(trustRepositoryButtonLabel("/work/code/api", 1), "Trust only this repository");
  assert.equal(trustRepositoryButtonLabel("/work/code/api/", 2), "Trust only api");
});

test("before the folder offer lands the card is a labelled group with its reason and the repository button", () => {
  const html = renderToStaticMarkup(createElement(DispatchTrustCard, {
    repoRoot: "/work/code/api",
    reason: "Autopilot cannot schedule this task: api is not trusted for Foreman. Manual launch still works.",
    onTrusted: () => {},
    returnFocusTo: { current: null },
  }));
  assert.match(html, /role="group" aria-label="Fix repository trust" aria-busy="true"/,
    "the folder offer is announced as still being read");
  assert.match(html, /Autopilot cannot schedule this task: api is not trusted for Foreman\. Manual launch still works\./);
  assert.match(html, />Trust only this repository</);
  assert.doesNotMatch(html, /Trust ~\//, "no folder is offered until the daemon says it would accept one");
  assert.doesNotMatch(html, / disabled[ =>]/, "the card never disables anything");
});

const folderAt = (path: string, repoCount: number | null) => ({ path, displayPath: path.replace("/work", "~"), repoCount });
const freshOffer = (folder: ReturnType<typeof folderAt> | null): FolderPressRead => ({
  ok: true,
  view: { repoRoot: "/work/code/api", grants: { foreman: false, workflows: false, inspector: false }, folder },
});

test("a press trusts only the folder and count the card showed", () => {
  assert.deepEqual(folderPressOutcome(folderAt("/work/code", 2), freshOffer(folderAt("/work/code", 2))), { kind: "trust" });
  assert.deepEqual(folderPressOutcome(folderAt("/work/code", null), freshOffer(folderAt("/work/code", null))), { kind: "trust" },
    "shown without a count and still uncounted: no count to contradict");
});

test("a different folder or count is a changed offer, shown instead of trusted", () => {
  // A different count for the same folder, and the same count for a different folder.
  for (const now of [folderAt("/work/code", 3), folderAt("/work/other", 2)]) {
    const fresh = freshOffer(now);
    assert.deepEqual(folderPressOutcome(folderAt("/work/code", 2), fresh), { kind: "changed", offer: fresh.ok ? fresh.view : null });
  }
  const counted = freshOffer(folderAt("/work/code", 2));
  assert.equal(folderPressOutcome(folderAt("/work/code", null), counted).kind, "changed", "a count appearing is a change too");
  assert.equal(folderPressOutcome(null, counted).kind, "changed", "nothing shown, something offered");
});

test("no folder offered any more is withdrawn, carrying the offer without one", () => {
  const fresh = freshOffer(null);
  assert.deepEqual(folderPressOutcome(folderAt("/work/code", 2), fresh), { kind: "withdrawn", offer: fresh.ok ? fresh.view : null });
  assert.equal(folderPressOutcome(folderAt("/work/code", null), fresh).kind, "withdrawn");
});

test("an uncounted fresh scan cannot confirm a count the card showed", () => {
  assert.deepEqual(folderPressOutcome(folderAt("/work/code", 2), freshOffer(folderAt("/work/code", null))),
    { kind: "unconfirmed", reason: null, transient: true, reachedDaemon: true });
  // A different folder that cannot be counted is unconfirmed too, not a changed offer to press.
  assert.deepEqual(folderPressOutcome(folderAt("/work/code", 2), freshOffer(folderAt("/work/other", null))),
    { kind: "unconfirmed", reason: null, transient: true, reachedDaemon: true });
});

test("a failed read is unconfirmed, and only a failure that may clear is called transient", () => {
  const failed = (status: number | undefined, error = "boom"): FolderPressRead => ({ ok: false, error, status });
  for (const status of [undefined, 500, 503, 408, 429]) {
    assert.equal((folderPressOutcome(folderAt("/work/code", 2), failed(status)) as { transient: boolean }).transient, true, String(status));
  }
  for (const status of [400, 403, 404]) {
    assert.equal((folderPressOutcome(folderAt("/work/code", 2), failed(status)) as { transient: boolean }).transient, false, String(status));
  }
  assert.deepEqual(folderPressOutcome(folderAt("/work/code", 2), failed(undefined, "Failed to fetch")),
    { kind: "unconfirmed", reason: "Failed to fetch", transient: true, reachedDaemon: false });
});

test("the press message carries the failure's reason and asks to retry only when it may clear", () => {
  const shownName = "~/code";
  const notRepo = folderPressOutcome(folderAt("/work/code", 2), { ok: false, error: "not a git repository: /work/code/api", status: 400 });
  assert.equal(folderPressMessage(notRepo, shownName),
    "Could not confirm what ~/code covers right now, so nothing was trusted. The daemon answered: not a git repository: /work/code/api.");
  const flagOff = folderPressOutcome(folderAt("/work/code", 2), { ok: false, error: "This feature is disabled.", status: 404 });
  assert.equal(folderPressMessage(flagOff, shownName),
    "Could not confirm what ~/code covers right now, so nothing was trusted. The daemon answered: This feature is disabled.");
  const busy = folderPressOutcome(folderAt("/work/code", 2), { ok: false, error: "could not tell whether it is a git repository", status: 503 });
  assert.equal(folderPressMessage(busy, shownName),
    "Could not confirm what ~/code covers right now, so nothing was trusted. The daemon answered: could not tell whether it is a git repository. Try again.");
  const offline = folderPressOutcome(folderAt("/work/code", 2), { ok: false, error: "Failed to fetch" });
  assert.equal(folderPressMessage(offline, shownName),
    "Could not confirm what ~/code covers right now, so nothing was trusted. The request did not reach the daemon (Failed to fetch). Try again.");
  const uncounted = folderPressOutcome(folderAt("/work/code", 2), freshOffer(folderAt("/work/code", null)));
  assert.equal(folderPressMessage(uncounted, shownName),
    "Could not confirm what ~/code covers right now, so nothing was trusted. The folder could not be counted. Try again.");
  assert.equal(folderPressMessage(folderPressOutcome(folderAt("/work/code", 2), freshOffer(folderAt("/work/code", 3))), shownName),
    "~/code now covers 3 repositories, so nothing was trusted yet. Press the folder button again to trust it.");
  assert.equal(folderPressMessage(folderPressOutcome(folderAt("/work/code", 2), freshOffer(null)), shownName),
    "That folder can no longer be offered, so nothing was trusted.");
  assert.equal(folderPressMessage({ kind: "trust" }, shownName), null);
});
