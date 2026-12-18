import assert from "node:assert/strict";
import test from "node:test";
import { envVar } from "../src/shared/harness-runtime.mjs";
import { PUBLICATION_REVISION_BUDGET_MS, publicationRevisionBudget } from "../src/server/workflows/publication-revision.ts";

test("the publication revision budget defaults to 500 ms", () => {
  assert.equal(publicationRevisionBudget(undefined), 500);
  // The exported constant is the parser's reading of the environment as the module found it at import, so this holds
  // whether or not a developer has the override exported in their shell.
  assert.equal(PUBLICATION_REVISION_BUDGET_MS, publicationRevisionBudget(envVar("PUBLICATION_REVISION_BUDGET_MS")));
});

test("an override is a whole number of milliseconds from 1 to 30000, and anything else keeps the default", () => {
  assert.equal(publicationRevisionBudget("1"), 1);
  assert.equal(publicationRevisionBudget("5000"), 5000);
  assert.equal(publicationRevisionBudget("30000"), 30_000);
  for (const bad of ["", " ", "0", "-5", "30001", "1.5", "abc", "NaN", "Infinity", "1e9"]) {
    assert.equal(publicationRevisionBudget(bad), 500, JSON.stringify(bad));
  }
});
