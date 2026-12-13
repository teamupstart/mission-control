import assert from "node:assert/strict";
import { test } from "node:test";
import { serialIntegrationActions } from "../src/main/integration-actions.ts";

test("a Remove asked for while Install waits on the daemon runs after it, so Remove holds", async () => {
  const order: string[] = [];
  let answerFlags!: () => void;
  const flags = new Promise<void>((resolve) => { answerFlags = resolve; });
  const actions = serialIntegrationActions({
    install: async () => { await flags; order.push("install"); return "installed"; },
    remove: () => { order.push("remove"); return "removed"; },
  });
  const install = actions.install();
  const remove = actions.remove();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, [], "Remove waits for the Install ahead of it");
  answerFlags();
  assert.equal(await install, "installed");
  assert.equal(await remove, "removed");
  assert.deepEqual(order, ["install", "remove"]);
});

test("a failed action does not stop the next one", async () => {
  const actions = serialIntegrationActions<string>({
    install: async () => { throw new Error("daemon gone"); },
    remove: () => "removed",
  });
  await assert.rejects(actions.install(), /daemon gone/);
  assert.equal(await actions.remove(), "removed");
});
