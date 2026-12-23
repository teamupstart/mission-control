import { test } from "node:test";
import assert from "node:assert/strict";
import { piSdkAvailability } from "../src/shared/pi-managed-runtime.ts";
import type { SetupChecksView, SetupRowView } from "../src/shared/setup-catalog.ts";

const view = (facts: { cli: boolean; extension: boolean }, rows: SetupRowView[] = []): SetupChecksView => ({
  home: "/home/operator",
  banner: { visible: false, attentionRowIds: [], attentionCount: 0 },
  piCliReady: facts.cli,
  piExtensionReady: facts.extension,
  rows,
});

test("a missing, in-flight or failed reading is never reported as a blocker", () => {
  assert.deepEqual(piSdkAvailability({ view: null, loading: false, error: null }), { state: "checking" });
  assert.deepEqual(piSdkAvailability({ view: null, loading: true, error: null }), { state: "checking" });
  assert.deepEqual(piSdkAvailability({ view: null, loading: false, error: "could not inspect" }), {
    state: "check-failed",
    why: "could not inspect",
  });
  // An old "not ready" answer is not repeated while it is being read again.
  assert.deepEqual(piSdkAvailability({ view: view({ cli: false, extension: false }), loading: true, error: null }), {
    state: "checking",
  });
});

test("a failed read is reported as failed, not as what an older view said", () => {
  for (const facts of [{ cli: true, extension: false }, { cli: true, extension: true }]) {
    assert.deepEqual(piSdkAvailability({ view: view(facts), loading: false, error: "could not inspect" }), {
      state: "check-failed",
      why: "could not inspect",
    });
  }
});

test("a ready reading stays ready while it is read again", () => {
  assert.deepEqual(piSdkAvailability({ view: view({ cli: true, extension: true }), loading: true, error: null }), {
    state: "ready",
  });
});

test("a blocker carries the extension check's own warning and the CLI probe's reason", () => {
  const rows: SetupRowView[] = [
    {
      rowId: { source: "dependency", id: "pi-cli" },
      label: "Pi",
      family: "agents",
      requirement: "recommended",
      enables: "Pi sessions",
      remedy: { kind: "command", purpose: "install", argv: ["npm"], note: "Install Pi." },
      status: { state: "unknown", evidence: null, why: "The probe timed out." },
    },
    {
      rowId: { source: "environment-check", id: "pi-extension" },
      label: "Pi extension",
      family: "extensions",
      requirement: "recommended",
      enables: "Pi tools",
      remedy: { kind: "link", label: "Setup", url: "#/settings/setup" },
      status: { state: "needs-setup", evidence: null, why: "The installed Pi extension is out of date." },
    },
  ];
  assert.deepEqual(piSdkAvailability({ view: view({ cli: false, extension: false }, rows), loading: false, error: null }), {
    state: "blocked",
    reasons: ["Setup did not find the Pi CLI. The probe timed out.", "The installed Pi extension is out of date."],
  });
});
