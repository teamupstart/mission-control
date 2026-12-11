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

test("a component takes its userConfig field, else its own default: the banner shows and the inbox pane does not", () => {
  assert.deepEqual(defaultsFromOptions({}), { banner: true, inbox: false });
  assert.deepEqual(defaultsFromOptions({ banner: false, inbox: true }), { banner: false, inbox: true });
  assert.deepEqual(defaultsFromOptions({ banner: "no", inbox: "yes" }), { banner: true, inbox: false });
});

test("the person's override wins over the default", () => {
  assert.deepEqual(resolveVisibility({ banner: true, inbox: false }, { banner: false }), { banner: false, inbox: false });
  assert.deepEqual(resolveVisibility({ banner: false, inbox: false }, { inbox: true }), { banner: false, inbox: true });
  assert.deepEqual(resolveVisibility({ banner: false, inbox: false }, {}), { banner: false, inbox: false });
});

test("a stored value another version wrote is read defensively", () => {
  assert.deepEqual(parseOverrides({ banner: false, panel: true, stray: 1 }), { banner: false });
  assert.deepEqual(parseOverrides({ banner: "false" }), {});
  assert.deepEqual(parseOverrides(null), {});
  assert.deepEqual(parseOverrides("banner"), {});
});

test("/mission-control with no argument hides everything while anything shows, else shows everything", () => {
  assert.deepEqual(parseAllCommand("", { banner: true, inbox: false }), { kind: "set", show: false });
  assert.deepEqual(parseAllCommand("", { banner: false, inbox: false }), { kind: "set", show: true });
  assert.deepEqual(parseAllCommand("", { banner: false, inbox: true }), { kind: "set", show: false }, "the inbox alone counts as showing");
});

test("/mission-control takes on, off and reset, in any case, and refuses anything else", () => {
  assert.deepEqual(parseAllCommand(" ON ", { banner: false, inbox: false }), { kind: "set", show: true });
  assert.deepEqual(parseAllCommand("off", { banner: true, inbox: false }), { kind: "set", show: false });
  assert.deepEqual(parseAllCommand("Reset", { banner: true, inbox: false }), { kind: "reset" });
  assert.deepEqual(parseAllCommand("maybe", { banner: true, inbox: false }), { kind: "invalid" });
});

test("on and off pin every component, and the poller stops once nothing is visible", () => {
  assert.deepEqual(overridesForAll(false), { banner: false, inbox: false });
  assert.deepEqual(overridesForAll(true), { banner: true, inbox: true });
  assert.equal(anyVisible(resolveVisibility({ banner: true, inbox: false }, overridesForAll(false))), false);
});
