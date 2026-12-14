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

test("a component takes its userConfig field, else its own default: only the banner shows", () => {
  assert.deepEqual(defaultsFromOptions({}), { banner: true, inbox: false, notices: false });
  assert.deepEqual(defaultsFromOptions({ banner: false, inbox: true, notices: true }), { banner: false, inbox: true, notices: true });
  assert.deepEqual(defaultsFromOptions({ banner: "no", inbox: "yes", notices: 1 }), { banner: true, inbox: false, notices: false });
});

test("the person's override wins over the default", () => {
  assert.deepEqual(resolveVisibility({ banner: true, inbox: false, notices: false }, { banner: false }), { banner: false, inbox: false, notices: false });
  assert.deepEqual(resolveVisibility({ banner: false, inbox: false, notices: false }, { inbox: true }), { banner: false, inbox: true, notices: false });
  assert.deepEqual(resolveVisibility({ banner: false, inbox: false, notices: false }, {}), { banner: false, inbox: false, notices: false });
});

test("a stored value another version wrote is read defensively", () => {
  assert.deepEqual(parseOverrides({ banner: false, panel: true, stray: 1 }), { banner: false });
  assert.deepEqual(parseOverrides({ banner: "false" }), {});
  assert.deepEqual(parseOverrides(null), {});
  assert.deepEqual(parseOverrides("banner"), {});
});

test("/mission-control with no argument hides everything while anything shows, else shows everything", () => {
  assert.deepEqual(parseAllCommand("", { banner: true, inbox: false, notices: false }), { kind: "set", show: false });
  assert.deepEqual(parseAllCommand("", { banner: false, inbox: false, notices: false }), { kind: "set", show: true });
  assert.deepEqual(parseAllCommand("", { banner: false, inbox: true, notices: false }), { kind: "set", show: false }, "the inbox alone counts as showing");
});

test("/mission-control takes on, off and reset, in any case, and refuses anything else", () => {
  assert.deepEqual(parseAllCommand(" ON ", { banner: false, inbox: false, notices: false }), { kind: "set", show: true });
  assert.deepEqual(parseAllCommand("off", { banner: true, inbox: false, notices: false }), { kind: "set", show: false });
  assert.deepEqual(parseAllCommand("Reset", { banner: true, inbox: false, notices: false }), { kind: "reset" });
  assert.deepEqual(parseAllCommand("maybe", { banner: true, inbox: false, notices: false }), { kind: "invalid" });
});

test("on and off pin every component, and the poller stops once nothing is visible", () => {
  assert.deepEqual(overridesForAll(false), { banner: false, inbox: false, notices: false });
  assert.deepEqual(overridesForAll(true), { banner: true, inbox: true, notices: true });
  assert.equal(anyVisible(resolveVisibility({ banner: true, inbox: false, notices: false }, overridesForAll(false))), false);
});
