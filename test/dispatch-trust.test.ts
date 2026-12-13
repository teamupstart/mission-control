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
  dispatchAutopilotTrustHold,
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
  assert.deepEqual(dispatchAutopilotTrustHold(draft(), live, KNOWN), ["/work/code/api"]);
});

test("nothing is held unless Foreman is enabled, Live, running and taking the backlog", () => {
  assert.equal(dispatchAutopilotTrustHold(draft(), null, KNOWN), null, "a posture not yet read never guesses");
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, enabled: false }, KNOWN), null);
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, mode: "dry-run" }, KNOWN), null, "dry-run launches nothing");
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, running: false }, KNOWN), null);
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, autoBacklog: false }, KNOWN), null, "autopilot off");
});

test("the draft's own autopilot switch off, or an empty repository, holds nothing", () => {
  assert.equal(dispatchAutopilotTrustHold(draft({ enabled: false }), live, KNOWN), null);
  assert.equal(dispatchAutopilotTrustHold(draft({ repoRoot: "  " }), live, KNOWN), null);
});

test("a repository the allowlist covers, by its own entry or a folder, is not held", () => {
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, repoAllowlist: ["/work/code/api"] }, KNOWN), null);
  assert.equal(dispatchAutopilotTrustHold(draft(), { ...live, repoAllowlist: ["/work/code"] }, KNOWN), null);
  assert.deepEqual(
    dispatchAutopilotTrustHold(draft(), { ...live, repoAllowlist: ["/work/code/api-v2"] }, KNOWN),
    ["/work/code/api"],
    "a sibling sharing a prefix is not a parent",
  );
});

test("attached repositories are held too, in dispatch order, after the primary", () => {
  const multi = draft({ extraRepoRoots: ["/work/code/web", " ", "/work/other/docs"] });
  assert.deepEqual(dispatchAutopilotTrustHold(multi, live, KNOWN), ["/work/code/api", "/work/code/web", "/work/other/docs"]);
  assert.deepEqual(
    dispatchAutopilotTrustHold(multi, { ...live, repoAllowlist: ["/work/code"] }, KNOWN),
    ["/work/other/docs"],
    "a trusted primary does not launder an untrusted attachment",
  );
});

test("a repository the form does not list yet, such as a path half typed, is not judged", () => {
  // The repository field commits on every keystroke: a partial path must raise no card.
  assert.equal(dispatchAutopilotTrustHold(draft({ repoRoot: "/work/co" }), live, KNOWN), null);
  assert.equal(dispatchAutopilotTrustHold(draft({ repoRoot: "/work/code/api/" }), live, KNOWN)?.length, 1,
    "a trailing slash is still the listed repository");
  assert.equal(
    dispatchAutopilotTrustHold(draft({ extraRepoRoots: ["/work/code/we"] }), live, KNOWN),
    null,
    "an attachment not listed yet withholds the judgement too",
  );
  assert.equal(dispatchAutopilotTrustHold(draft(), live, []), null, "nothing listed, nothing judged");
});

test("a kind autopilot never takes is not held", () => {
  assert.equal(dispatchAutopilotTrustHold(draft({ kind: "chat" }), live, KNOWN), null);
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
