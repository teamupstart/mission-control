import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  noteRepoSetupChanged,
  repoSetupRevision,
  subscribeRepoSetupChanged,
  useRepoSetupRevision,
} from "../src/web/lib/repo-setup-signal.ts";

// `repo_setup_changed` in the browser (docs/repo-setup.md): a per-repository revision that the
// event stream bumps and a reader of that repository's setup view subscribes to.

test("an event bumps only the named repository's revision", () => {
  const named = "/work/signal-named";
  const other = "/work/signal-other";
  assert.equal(repoSetupRevision(named), 0);
  assert.equal(repoSetupRevision(other), 0);
  noteRepoSetupChanged(named);
  assert.equal(repoSetupRevision(named), 1);
  assert.equal(repoSetupRevision(other), 0, "another repository is unchanged");
  noteRepoSetupChanged(named);
  assert.equal(repoSetupRevision(named), 2);
  assert.equal(repoSetupRevision(other), 0);
});

test("a subscriber is called on every event, and no longer once it unsubscribes", () => {
  let calls = 0;
  const unsubscribe = subscribeRepoSetupChanged(() => { calls++; });
  noteRepoSetupChanged("/work/signal-a");
  noteRepoSetupChanged("/work/signal-b");
  assert.equal(calls, 2);
  unsubscribe();
  noteRepoSetupChanged("/work/signal-a");
  assert.equal(calls, 2, "an unsubscribed listener is not called");
});

test("the hook renders the repository's current revision", () => {
  const repo = "/work/signal-hook";
  noteRepoSetupChanged(repo);
  noteRepoSetupChanged(repo);
  noteRepoSetupChanged(repo);
  const Probe = () => createElement("span", null, String(useRepoSetupRevision(repo)));
  assert.equal(renderToStaticMarkup(createElement(Probe)), "<span>3</span>");
  const Untouched = () => createElement("span", null, String(useRepoSetupRevision("/work/signal-untouched")));
  assert.equal(renderToStaticMarkup(createElement(Untouched)), "<span>0</span>");
});
