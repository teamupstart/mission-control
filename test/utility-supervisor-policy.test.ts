import assert from "node:assert/strict";
import type { EventEmitter } from "node:events";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { DAEMON_LIVE_DURATION_EXIT_CODE, DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE } from "../src/shared/daemon-protocol.ts";
import { tempDir } from "./temp-root.mjs";

const source = readFileSync(
  fileURLToPath(new URL("../src/main/utility-supervisor.ts", import.meta.url)),
  "utf8",
);

test("log-open failures remain inside the supervised restart loop", () => {
  assert.match(
    source,
    /try \{\s+log = openUtilityLog\(opts\.logPath, opts\.captureChildOutput\);\s+\} catch \{\s+scheduleRestart\(\);\s+return;/,
  );
});

test("daemon initialization failures retain their original diagnostic", () => {
  assert.match(
    source,
    /opts\.includeFailureDetails === false \? "" : `: \$\{String\(err\.cause\)\}`/,
  );
});

test("timed daemon completion and startup refusal notify the shell and stop supervision", async (t) => {
  const root = tempDir("utility-supervisor-");
  const electron = join(root, "electron.mjs");
  const fixture = join(root, "fixture.mjs");
  const logPath = join(root, "utility.log");
  writeFileSync(electron, `
    import { EventEmitter } from "node:events";
    export const children = [];
    export const utilityProcess = { fork() {
      const child = new EventEmitter();
      children.push(child);
      return child;
    } };
  `);
  await build({
    stdin: {
      contents: `export { children } from "electron";
        export { superviseUtilityProcess } from "./src/main/utility-supervisor.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)),
      loader: "ts",
    },
    alias: { electron },
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: fixture,
  });
  const { children, superviseUtilityProcess } = await import(pathToFileURL(fixture).href) as {
    children: EventEmitter[];
    superviseUtilityProcess: typeof import("../src/main/utility-supervisor.ts").superviseUtilityProcess;
  };
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const completed = t.mock.fn();
  const refused = t.mock.fn();
  const start = () => superviseUtilityProcess({
    entry: "fixture-daemon",
    serviceName: "fixture-daemon",
    logPath,
    env: {},
    captureChildOutput: false,
    stopOnExit: [
      { code: DAEMON_LIVE_DURATION_EXIT_CODE, onExit: completed },
      { code: DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE, onExit: refused },
    ],
  });
  const controller = start();
  assert.equal(children.length, 1);
  children[0]!.emit("exit", 1);
  t.mock.timers.tick(500);
  assert.equal(children.length, 2);
  children[1]!.emit("exit", 0);
  t.mock.timers.tick(1000);
  assert.equal(children.length, 3);
  assert.equal(completed.mock.callCount(), 0);
  assert.equal(refused.mock.callCount(), 0);
  children[2]!.emit("exit", DAEMON_LIVE_DURATION_EXIT_CODE);
  t.mock.timers.tick(5000);
  assert.equal(children.length, 3);
  assert.equal(completed.mock.callCount(), 1);
  assert.equal(refused.mock.callCount(), 0);
  assert.match(readFileSync(logPath, "utf8"), /fixture-daemon stopped\n$/);
  await controller.stop();
  const next = start();
  children[3]!.emit("exit", DAEMON_LIVE_DURATION_REFUSED_EXIT_CODE);
  t.mock.timers.tick(5000);
  assert.equal(children.length, 4);
  assert.equal(completed.mock.callCount(), 1);
  assert.equal(refused.mock.callCount(), 1);
  await next.stop();
});
