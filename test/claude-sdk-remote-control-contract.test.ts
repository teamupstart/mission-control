import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Remote Control rides an SDK method that `sdk.d.ts` does not declare: `Query.enableRemoteControl`,
// which sends the `remote_control` control request (`src/server/harness/claude/sdk-types.ts`). A
// vendor bump that dropped or renamed either would still compile, since the driver types the
// method itself, and would surface only as "This Claude Agent SDK has no Remote Control." on the
// operator's first enable. This reads the installed bundle so the bump fails here instead.

// The package's own entry, resolved the way the driver's dynamic import resolves it.
const bundle = readFileSync(fileURLToPath(import.meta.resolve("@anthropic-ai/claude-agent-sdk")), "utf8");

test("the installed Claude Agent SDK still has Query.enableRemoteControl", () => {
  assert.match(bundle, /enableRemoteControl\(/);
});

test("the installed Claude Agent SDK still sends the remote_control control subtype", () => {
  assert.match(bundle, /subtype:\s*"remote_control"/);
});
