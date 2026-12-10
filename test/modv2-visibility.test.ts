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

test("a component takes its userConfig field, else its own default, and a setting for a component this release cannot draw is ignored", () => {
  assert.deepEqual(defaultsFromOptions({}), { banner: true });
  assert.deepEqual(defaultsFromOptions({ banner: false, inbox: true }), { banner: false });
  assert.deepEqual(defaultsFromOptions({ banner: "no", inbox: "yes" }), { banner: true });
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
  // A banner hidden by /mission-control-banner is shown again by a bare /mission-control, because the
  // only thing it counts is what this release can draw.
  assert.deepEqual(parseAllCommand("", resolveVisibility({ banner: true }, { banner: false })), { kind: "set", show: true });
});

test("/mission-control takes on, off and reset, in any case, and refuses anything else", () => {
  assert.deepEqual(parseAllCommand(" ON ", { banner: false }), { kind: "set", show: true });
  assert.deepEqual(parseAllCommand("off", { banner: true }), { kind: "set", show: false });
  assert.deepEqual(parseAllCommand("Reset", { banner: true }), { kind: "reset" });
  assert.deepEqual(parseAllCommand("maybe", { banner: true }), { kind: "invalid" });
});

test("on and off pin every component, and the poller stops once nothing is visible", () => {
  assert.deepEqual(overridesForAll(false), { banner: false });
  assert.deepEqual(overridesForAll(true), { banner: true });
  assert.equal(anyVisible(resolveVisibility({ banner: true }, overridesForAll(false))), false);
});
