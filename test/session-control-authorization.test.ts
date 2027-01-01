import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { armSessionControlAuthorization, armSessionSettingsAuthorization, armUiPluginApproval, armWorkflowDecisionAuthorization } from "../src/main/session-control-authorization.ts";
import { sessionControlAuthorization, sessionSettingsAuthorization, uiPluginApproval, workflowDecisionAuthorization } from "../src/server/session-control-authorization.ts";
import { desktopAuthorizationChannel } from "./helpers/desktop-authorization-channel.ts";

test("the private channel requires an exact, unexpired click and consumes it once", async () => {
  const c = desktopAuthorizationChannel();
  const input = { requestId: randomUUID(), sessionId: "sdk:controller", enabled: true };
  assert.equal(await c.authorize(input), false, "no operator click");
  for (const mismatch of [{ sessionId: "sdk:other" }, { enabled: false }]) {
    assert.equal(armSessionControlAuthorization(input), true);
    assert.equal(await c.authorize({ ...input, ...mismatch }), false);
    assert.equal(await c.authorize(input), false, "a refused use also consumes the click");
  }
  assert.equal(armSessionControlAuthorization(input, Date.now() - 15_001), true);
  assert.equal(await c.authorize(input), false, "expired click");
  assert.equal(armSessionControlAuthorization(input), true);
  assert.equal(await c.authorize(input), true);
  assert.equal(await c.authorize(input), false, "replayed click");
  assert.equal(c.port.listenerCount("message"), 0);
});

test("desktop input is validated and daemon replacement clears pending clicks", async () => {
  const input = { requestId: randomUUID(), sessionId: "sdk:controller", enabled: true };
  for (const invalid of [null, { ...input, requestId: "forged" }, { ...input, sessionId: "" }, { ...input, enabled: "true" }, { ...input, extra: true }]) {
    assert.equal(armSessionControlAuthorization(invalid), false);
  }
  assert.equal(armSessionControlAuthorization(input), true);
  const replacement = desktopAuthorizationChannel();
  assert.equal(await replacement.authorize(input), false);
});

test("session settings consumes only an exact desktop choice, never a session-control click", async () => {
  const c = desktopAuthorizationChannel();
  const authorize = sessionSettingsAuthorization(c.port as never);
  const input = { requestId: randomUUID(), enabled: false };
  assert.equal(armSessionControlAuthorization({ ...input, sessionId: "sdk:controller" }), true);
  assert.equal(await authorize(input), false);
  assert.equal(await sessionSettingsAuthorization(undefined)(input), false);
  assert.equal(armSessionSettingsAuthorization(input, Date.now() - 15_001), true);
  assert.equal(await authorize(input), false);
  assert.equal(armSessionSettingsAuthorization(input), true);
  assert.equal(await authorize({ ...input, enabled: true }), false);
  assert.equal(await authorize(input), false, "a mismatched choice consumes the click");
  assert.equal(armSessionSettingsAuthorization(input), true);
  assert.equal(await authorize(input), true);
  assert.equal(await authorize(input), false, "a successful write cannot be replayed");
});

test("no desktop parent, a broken port or a missing correlated reply fails closed", async (t) => {
  const input = { requestId: randomUUID(), sessionId: "sdk:controller", enabled: true };
  assert.equal(await sessionControlAuthorization(undefined)(input), false);
  const port = Object.assign(new EventEmitter(), { postMessage: (_message: unknown) => {} });
  const authorize = sessionControlAuthorization(port as never);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = authorize(input);
  port.emit("message", { data: { type: "mission:session-control-authorization-reply", id: "another-request", granted: true } });
  t.mock.timers.tick(15_000);
  assert.equal(await pending, false);
  assert.equal(port.listenerCount("message"), 0);
  port.postMessage = () => { throw new Error("closed"); };
  assert.equal(await authorize(input), false);
  assert.equal(port.listenerCount("message"), 0);
});

test("workflow decision authorization binds one fresh desktop click to the exact decision and run", async () => {
  const c = desktopAuthorizationChannel();
  const authorize = workflowDecisionAuthorization(c.port as never);
  const input = { requestId: randomUUID(), runId: "review-run", decision: "Accept manual recovery for older remnants." };
  assert.equal(await workflowDecisionAuthorization(undefined)(input), false);
  assert.equal(armSessionControlAuthorization({ requestId: input.requestId, sessionId: input.runId, enabled: true }), true);
  assert.equal(await authorize(input), false, "a session control click carries no decision authority");
  for (const mismatch of [{ runId: "another-run" }, { decision: "Use automatic recovery." }]) {
    assert.equal(armWorkflowDecisionAuthorization(input), true);
    assert.equal(await authorize({ ...input, ...mismatch }), false);
    assert.equal(await authorize(input), false, "a mismatch also consumes the click");
  }
  assert.equal(armWorkflowDecisionAuthorization(input, Date.now() - 15_001), true);
  assert.equal(await authorize(input), false);
  assert.equal(armWorkflowDecisionAuthorization(input), true);
  assert.equal(await authorize({ ...input, requestId: randomUUID() }), false);
  assert.equal(await authorize(input), true);
  assert.equal(await authorize(input), false);
  assert.equal(armWorkflowDecisionAuthorization(input), true);
  assert.equal(await workflowDecisionAuthorization(desktopAuthorizationChannel().port as never)(input), false, "restart clears clicks");
});

test("an authorized input-review answer cannot authorize a direct run decision", async () => {
  const c = desktopAuthorizationChannel();
  const authorize = workflowDecisionAuthorization(c.port as never);
  const input = { requestId: randomUUID(), reviewId: "review", decision: "Keep the new lease rule." };
  assert.equal(armWorkflowDecisionAuthorization(input), true);
  assert.equal(await authorize({ requestId: input.requestId, runId: input.reviewId, decision: input.decision }), false);
  assert.equal(armWorkflowDecisionAuthorization(input), true);
  assert.equal(await authorize({ ...input, reviewId: "other-review" }), false);
  assert.equal(armWorkflowDecisionAuthorization(input), true);
  assert.equal(await authorize(input), true);
  assert.equal(await authorize(input), false);
});

test("a plugin approval binds one fresh desktop click to one plugin and one fingerprint", async () => {
  const c = desktopAuthorizationChannel();
  const authorize = uiPluginApproval(c.port as never);
  const input = { requestId: randomUUID(), pluginId: "0123456789abcdef", fingerprint: "a".repeat(64) };
  assert.equal(await uiPluginApproval(undefined)(input), false, "a daemon without the app's channel approves nothing");
  assert.equal(await authorize(input), false, "no operator click");
  for (const invalid of [{ ...input, pluginId: "acme-board" }, { ...input, fingerprint: "a" }, { ...input, extra: true }]) {
    assert.equal(armUiPluginApproval(invalid), false);
  }
  for (const mismatch of [{ pluginId: "f".repeat(16) }, { fingerprint: "b".repeat(64) }]) {
    assert.equal(armUiPluginApproval(input), true);
    assert.equal(await authorize({ ...input, ...mismatch }), false);
    assert.equal(await authorize(input), false, "a mismatch also consumes the click");
  }
  assert.equal(armUiPluginApproval(input, Date.now() - 15_001), true);
  assert.equal(await authorize(input), false, "expired click");
  assert.equal(armUiPluginApproval(input), true);
  assert.equal(await authorize(input), true);
  assert.equal(await authorize(input), false, "replayed click");
  assert.equal(armUiPluginApproval(input), true);
  assert.equal(await uiPluginApproval(desktopAuthorizationChannel().port as never)(input), false, "restart clears clicks");
});
