import assert from "node:assert/strict";
import test from "node:test";

import { INDEXED_REPOSITORIES_INFO, type SetupRowView, type SetupStatus } from "../src/shared/setup-catalog.ts";
import { setupReportsNoRepositories } from "../src/shared/setup-banner.ts";
import {
  DISPATCH_DRAFT_GAP_REASON,
  dispatchDraftGap,
  dispatchRepoNote,
} from "../src/web/lib/dispatch-repo-notes.ts";

const REPOS = ["/home/me/code/acme/widgets", "/home/me/code/api"];

test("a draft's gap is the repository first, then the task, then nothing", () => {
  assert.equal(dispatchDraftGap({ repoRoot: "", intent: "" }), "repository");
  assert.equal(dispatchDraftGap({ repoRoot: "   ", intent: "Fix the build" }), "repository");
  assert.equal(dispatchDraftGap({ repoRoot: "/home/me/code/api", intent: "" }), "intent");
  assert.equal(dispatchDraftGap({ repoRoot: "/home/me/code/api", intent: " \n " }), "intent");
  assert.equal(dispatchDraftGap({ repoRoot: "/home/me/code/api", intent: "Fix the build" }), null);
  assert.deepEqual(DISPATCH_DRAFT_GAP_REASON, {
    repository: "Choose a repository first",
    intent: "Describe the task first",
  });
});

test("an index that answered with nothing gets the empty note; loading or unavailable does not", () => {
  const empty = { value: "", repos: [], loading: false, unavailable: false };
  assert.equal(dispatchRepoNote(empty), "empty");
  assert.equal(dispatchRepoNote({ ...empty, value: "/home/me/elsewhere" }), "empty");
  assert.equal(dispatchRepoNote({ ...empty, loading: true }), null);
  assert.equal(dispatchRepoNote({ ...empty, unavailable: true }), null);
  assert.equal(dispatchRepoNote({ ...empty, repos: REPOS }), null);
});

test("a GitHub name that matches no indexed checkout gets the GitHub note, before the empty one", () => {
  const base = { repos: REPOS, loading: false, unavailable: false };
  for (const value of ["acme/gadgets", "https://github.com/acme/gadgets", "git@github.com:acme/gadgets.git"]) {
    assert.equal(dispatchRepoNote({ ...base, value }), "github", value);
    assert.equal(dispatchRepoNote({ ...base, repos: [], value }), "github", value);
    // Said whatever the index's state, because it is about the text, not the list.
    assert.equal(dispatchRepoNote({ ...base, repos: [], loading: true, value }), "github", value);
  }
  // Explained even when the picker also lists checkouts the text matches by path: the field
  // still holds a GitHub name, not a checkout.
  assert.equal(dispatchRepoNote({ ...base, value: "acme/widgets" }), "github");
  assert.equal(dispatchRepoNote({ ...base, value: "acme/wid" }), "github");
  assert.equal(dispatchRepoNote({ ...base, value: "/home/me/code/acme/widgets" }), null);
  // An indexed entry that is itself parser-shaped is a checkout, not a GitHub name: the exact
  // match is what holds the note back, since the parser alone would accept it. Its neighbour,
  // not indexed, still gets the note.
  const parserShaped = { ...base, repos: [...REPOS, "acme/widgets"] };
  assert.equal(dispatchRepoNote({ ...parserShaped, value: "acme/widgets" }), null);
  assert.equal(dispatchRepoNote({ ...parserShaped, value: "  acme/widgets  " }), null);
  assert.equal(dispatchRepoNote({ ...parserShaped, value: "acme/gadgets" }), "github");
  assert.equal(dispatchRepoNote({ ...base, value: "/home/me/code/api" }), null);
  assert.equal(dispatchRepoNote({ ...base, value: "gadgets" }), null);
  assert.equal(dispatchRepoNote({ ...base, value: "https://gitlab.com/acme/gadgets" }), null);
});

test("Setup reports an empty index only when its repository row needs attention", () => {
  const row = (state: SetupStatus["state"]): SetupRowView =>
    ({ ...INDEXED_REPOSITORIES_INFO, status: { state, why: "", evidence: null } }) as SetupRowView;
  assert.equal(setupReportsNoRepositories([row("needs-setup")]), true);
  assert.equal(setupReportsNoRepositories([row("missing")]), true);
  assert.equal(setupReportsNoRepositories([row("satisfied")]), false);
  // A scan that could not be read is not an empty index.
  assert.equal(setupReportsNoRepositories([row("unknown")]), false);
  assert.equal(setupReportsNoRepositories([]), false);
});
