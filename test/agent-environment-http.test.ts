import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-agent-environment-http-");
const shell = join(home, "fixture-shell");
const savedName = "E2E_LISTED_TOKEN";
const shellValue = "synthetic-profile-credential";
writeFileSync(shell, `#!/bin/sh\nexport ${savedName}=${shellValue}\nexec /bin/sh -c "$2"\n`, { mode: 0o700 });
process.env.MISSION_HOME = home;
process.env.SHELL = shell;
delete process.env[savedName];

const { closeDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { TaskManager } = await import("../src/server/tasks.ts");

after(closeDb);

test("the environment route rejects unknown fields and reserved names without changing the saved selection", async () => {
  const registry = new Registry();
  const app = buildApp({ registry, tasks: new TaskManager(registry), reviews: {} as never, queues: {} as never });
  const endpoint = "/api/agent-environment";
  const headers = { host: "127.0.0.1:7317", "content-type": "application/json" };
  const save = (input: object) => app.request(endpoint, {
    method: "PUT", headers, body: JSON.stringify(input),
  });
  const read = async () => {
    const response = await app.request(endpoint, { headers });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes(shellValue));
    return JSON.parse(text);
  };

  assert.equal((await save({ names: [savedName] })).status, 200);
  const initial = await read();
  assert.equal(typeof initial.revision, "string");
  assert.deepEqual(initial, {
    names: [savedName],
    revision: initial.revision,
    variables: [{ name: savedName, present: true, source: "loginShell" }],
  });

  const valid = { names: ["E2E_REPLACEMENT_NAME"] };
  const extraValue = "rejected-input";
  const invalid = await save({ ...valid, value: extraValue });
  assert.equal(invalid.status, 400);
  assert.ok(!(await invalid.text()).includes(extraValue));
  assert.deepEqual(await read(), initial);

  assert.equal((await save(valid)).status, 200);
  const updated = await read();
  assert.deepEqual(updated.names, valid.names);
  assert.notEqual(updated.revision, initial.revision);
  for (const reserved of ["MISSION_API_TOKEN", "CODEX_HOME", "GEMINI_CLI_HOME"]) {
    assert.equal((await save({ names: [reserved] })).status, 400, reserved);
    assert.deepEqual(await read(), updated);
  }
});
