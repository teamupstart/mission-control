import assert from "node:assert/strict";
import test from "node:test";

import { SETUP_SERVICE_IDS, HERDR_SERVER_REMEDY } from "../src/shared/setup-catalog.ts";
import { SetupServiceStartSchema } from "../src/shared/protocol.ts";
import {
  DEFAULT_SETUP_SERVICE_STARTERS,
  startSetupService,
  type SetupServiceStarters,
} from "../src/server/setup/service.ts";

const unused = async () => {
  throw new Error("this case starts one named service and must not reach another");
};

function starters(result: Awaited<ReturnType<SetupServiceStarters["herdr-server"]>>): SetupServiceStarters {
  return { "claude-mcp-trust": unused, "codex-mcp-trust": unused, "agy-mcp-trust": unused, "herdr-server": async () => result, "cmux-app": unused, "cmux-socket-control": unused, "herdr-app-open": unused };
}

test("every service id has exactly one daemon-owned starter", () => {
  assert.deepEqual(Object.keys(DEFAULT_SETUP_SERVICE_STARTERS).sort(), [...SETUP_SERVICE_IDS].sort());
  assert.equal(HERDR_SERVER_REMEDY.kind === "service" ? HERDR_SERVER_REMEDY.service : null, "herdr-server");
});

test("a started service answers 200 and names itself", async () => {
  const response = await startSetupService(
    "herdr-server",
    starters({ ok: true, outcomeUnknown: false }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(response.body, {
    ok: true,
    service: "herdr-server",
    outcome: "started",
    label: "Herdr server",
    detail: "The Herdr server is running.",
  });
});

test("a refusal carries the transport's own sentence rather than a generic one", async () => {
  const response = await startSetupService(
    "herdr-server",
    starters({ ok: false, outcomeUnknown: false, error: "Herdr server did not become ready." }),
  );
  assert.equal(response.status, 409);
  assert.equal(response.body.outcome, "refused");
  assert.equal(response.body.detail, "Herdr server did not become ready.");
});

// An unconfirmed start is not a refusal: reporting it as one invites a second start against
// a server that may already be up, and the row is re-read either way.
test("an unconfirmed start keeps its own outcome and a 504", async () => {
  const response = await startSetupService(
    "herdr-server",
    starters({ ok: false, outcomeUnknown: true, error: "Herdr socket operation timed out." }),
  );
  assert.equal(response.status, 504);
  assert.equal(response.body.outcome, "unknown");
  assert.equal(response.body.ok, false);
});

test("a repair that starts no process never reports one running", async () => {
  // `The ${label} is running.` is true of a server and false of a file edit, and it reached
  // an operator as "The cmux socket control is running." about a config value.
  const response = await startSetupService("cmux-socket-control", {
    "claude-mcp-trust": unused,
    "codex-mcp-trust": unused,
    "agy-mcp-trust": unused,
    "herdr-server": unused,
    "cmux-app": unused,
    "cmux-socket-control": async () => ({ ok: true, outcomeUnknown: false }),
    "herdr-app-open": unused,
  });
  assert.equal(response.status, 200);
  assert.equal(
    response.body.detail,
    "cmux socket control is set to allowAll. cmux applies it without a restart.",
  );
  assert.doesNotMatch(response.body.detail, /is running/);
});

test("a failure with nothing to say falls back to the service's own refusal", async () => {
  // Not every starter has a sentence to offer - `cmuxAppStart` can only report that the
  // socket never answered - so the catalog carries one per service rather than one built
  // around the label.
  const response = await startSetupService("cmux-app", {
    "claude-mcp-trust": unused,
    "codex-mcp-trust": unused,
    "agy-mcp-trust": unused,
    "herdr-server": unused,
    "cmux-app": async () => ({ ok: false, outcomeUnknown: false }),
    "cmux-socket-control": unused,
    "herdr-app-open": unused,
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.detail, "cmux could not be opened.");
});

test("a refusal carries any prerequisite its starter named", async () => {
  const response = await startSetupService("codex-mcp-trust", {
    "claude-mcp-trust": unused,
    "codex-mcp-trust": async () => ({ ok: false, outcomeUnknown: false, error: "not registered", prerequisite: "mission-integrations" }),
    "agy-mcp-trust": unused,
    "herdr-server": unused,
    "cmux-app": unused,
    "cmux-socket-control": unused,
    "herdr-app-open": unused,
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.prerequisite, "mission-integrations");
  const herdr = await startSetupService("herdr-server", {
    "claude-mcp-trust": unused,
    "codex-mcp-trust": unused,
    "agy-mcp-trust": unused,
    "herdr-server": async () => ({ ok: false, outcomeUnknown: false }),
    "cmux-app": unused,
    "cmux-socket-control": unused,
    "herdr-app-open": unused,
  });
  assert.equal("prerequisite" in herdr.body, false);
});

test("agy-mcp-trust is refused with 404 while gemini-integration is off and runs when on", async () => {
  let called = 0;
  const fixtureStarters: SetupServiceStarters = {
    "claude-mcp-trust": unused,
    "codex-mcp-trust": unused,
    "agy-mcp-trust": async () => {
      called += 1;
      return { ok: true, outcomeUnknown: false };
    },
    "herdr-server": unused,
    "cmux-app": unused,
    "cmux-socket-control": unused,
    "herdr-app-open": unused,
  };
  const off = await startSetupService("agy-mcp-trust", fixtureStarters, () => false);
  assert.equal(off.status, 404);
  assert.equal(off.body.ok, false);
  assert.equal(off.body.outcome, "refused");
  assert.equal(called, 0);

  const on = await startSetupService("agy-mcp-trust", fixtureStarters, () => true);
  assert.equal(on.status, 200);
  assert.equal(on.body.ok, true);
  assert.equal(on.body.outcome, "started");
  assert.match(on.body.detail, /Restart Gemini sessions to apply/);
  assert.equal(called, 1);
});

test("herdr-app-open is refused with 404 while herdr-desktop is off and runs when on", async () => {
  let called = 0;
  const fixtureStarters: SetupServiceStarters = {
    "claude-mcp-trust": unused,
    "codex-mcp-trust": unused,
    "agy-mcp-trust": unused,
    "herdr-server": unused,
    "cmux-app": unused,
    "cmux-socket-control": unused,
    "herdr-app-open": async () => {
      called += 1;
      return { ok: true, outcomeUnknown: false };
    },
  };
  const off = await startSetupService("herdr-app-open", fixtureStarters, () => false);
  assert.equal(off.status, 404);
  assert.equal(off.body.ok, false);
  assert.equal(off.body.outcome, "refused");
  assert.equal(called, 0);

  const on = await startSetupService("herdr-app-open", fixtureStarters, () => true);
  assert.equal(on.status, 200);
  assert.equal(on.body.ok, true);
  assert.equal(on.body.outcome, "started");
  assert.equal(called, 1);
});

test("the wire schema admits only a known service id and no second field", () => {
  assert.equal(SetupServiceStartSchema.safeParse({ service: "herdr-server" }).success, true);
  for (const body of [
    {},
    { service: "" },
    { service: "postgres" },
    { service: "herdr-server", argv: ["herdr", "server"] },
    { service: "herdr-server", backend: "cmux" },
  ]) {
    assert.equal(SetupServiceStartSchema.safeParse(body).success, false, JSON.stringify(body));
  }
});
