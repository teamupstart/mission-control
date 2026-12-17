import assert from "node:assert/strict";
import test from "node:test";
import { suggestCloneDirectory } from "../src/shared/repo-clone.ts";

const home = "/Users/ada";

test("suggests the folder that directly holds the most checkouts", () => {
  const suggestion = suggestCloneDirectory({
    repos: [
      `${home}/workspace/upstart/a`,
      `${home}/workspace/upstart/b`,
      `${home}/workspace/upstart/c`,
      `${home}/workspace/side`,
    ],
    existingDefaults: [`${home}/workspace`],
    home,
  });
  // `~/workspace/upstart`, not `~/workspace`: the count is of direct parents.
  assert.deepEqual(suggestion, { path: `${home}/workspace/upstart`, source: "most-checkouts" });
});

test("a tie goes to the shallower folder, then to the name", () => {
  assert.deepEqual(
    suggestCloneDirectory({
      repos: [`${home}/work/deep/er/a`, `${home}/work/deep/er/b`, `${home}/code/c`, `${home}/code/d`],
      existingDefaults: [],
      home,
    }),
    { path: `${home}/code`, source: "most-checkouts" },
  );
  assert.deepEqual(
    suggestCloneDirectory({
      repos: [`${home}/zeta/a`, `${home}/alpha/b`],
      existingDefaults: [],
      home,
    }),
    { path: `${home}/alpha`, source: "most-checkouts" },
  );
});

test("a checkout sitting directly in home never makes home the suggestion", () => {
  assert.deepEqual(
    suggestCloneDirectory({
      repos: [`${home}/one`, `${home}/two`, `${home}/three`, `${home}/code/four`],
      existingDefaults: [],
      home,
    }),
    { path: `${home}/code`, source: "most-checkouts" },
  );
  // Every parent is at or above home: nothing countable, so the empty-index rules answer.
  assert.deepEqual(
    suggestCloneDirectory({ repos: [`${home}/one`, "/two"], existingDefaults: [], home }),
    { path: `${home}/code`, source: "fallback" },
  );
});

test("with no repositories, the first existing default wins, else ~/code", () => {
  assert.deepEqual(
    suggestCloneDirectory({ repos: [], existingDefaults: [`${home}/dev`, `${home}/upstart`], home }),
    { path: `${home}/dev`, source: "first-default" },
  );
  assert.deepEqual(
    suggestCloneDirectory({ repos: [], existingDefaults: [], home: `${home}/` }),
    { path: `${home}/code`, source: "fallback" },
  );
});
