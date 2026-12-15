import assert from "node:assert/strict";
import test from "node:test";

import { runCli } from "../src/cli/index.ts";

test("Herdr is not a command in the public mctl CLI", async () => {
  const errors: string[] = [];
  const code = await runCli(["herdr", "tree"], {
    stdout: () => {},
    stderr: (text) => errors.push(text),
    env: {},
    cwd: "/",
    stdinIsTty: false,
    fetch: async () => { throw new Error("unexpected daemon request"); },
  });
  assert.equal(code, 2);
  assert.match(errors.join(""), /unknown command herdr/);
});
