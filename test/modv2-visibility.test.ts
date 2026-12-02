import assert from "node:assert/strict";
import test from "node:test";
import {
  anyVisible,
  defaultsFromOptions,
  overridesForAll,
  parseAllCommand,
  parseOverrides,
  resolveVisibility,
} from "../src/modv2/hooks/visibility.ts";

test("a component shows unless its userConfig field is false", () => {
  assert.deepEqual(defaultsFromOptions({}), { banner: true });
  assert.deepEqual(defaultsFromOptions({ banner: false }), { banner: false });
  assert.deepEqual(defaultsFromOptions({ banner: "no" }), { banner: true });
});

test("the person's override wins over the default", () => {
  assert.deepEqual(resolveVisibility({ banner: true }, { banner: false }), { banner: false });
  assert.deepEqual(resolveVisibility({ banner: false }, { banner: true }), { banner: true });
  assert.deepEqual(resolveVisibility({ banner: false }, {}), { banner: false });
});

test("a stored value another version wrote is read defensively", () => {
  assert.deepEqual(parseOverrides({ banner: false, panel: true, stray: 1 }), { banner: false });
  assert.deepEqual(parseOverrides({ banner: "false" }), {});
  assert.deepEqual(parseOverrides(null), {});
  assert.deepEqual(parseOverrides("banner"), {});
});

test("/mission-control with no argument hides everything while anything shows, else shows everything", () => {
  assert.deepEqual(parseAllCommand("", { banner: true }), { kind: "set", show: false });
  assert.deepEqual(parseAllCommand("", { banner: false }), { kind: "set", show: true });
});

test("/mission-control takes on, off and reset, in any case, and refuses anything else", () => {
  assert.deepEqual(parseAllCommand(" ON ", { banner: false }), { kind: "set", show: true });
  assert.deepEqual(parseAllCommand("off", { banner: true }), { kind: "set", show: false });
  assert.deepEqual(parseAllCommand("Reset", { banner: true }), { kind: "reset" });
  assert.deepEqual(parseAllCommand("maybe", { banner: true }), { kind: "invalid" });
});

test("on and off pin every component, and the poller stops once nothing is visible", () => {
  assert.deepEqual(overridesForAll(false), { banner: false });
  assert.equal(anyVisible(resolveVisibility({ banner: true }, overridesForAll(false))), false);
});
