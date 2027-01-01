// A plugin's background page in the Electron version Mission Control ships: it works at full speed
// with the window hidden, in one window only, stops with its plugin, and one that gets stuck never
// keeps a visible plugin page from working.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { helped, startPluginElectron } from "./helpers/ui-plugin-electron.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-background-");
process.env.MISSION_HOME = home;
process.env.MISSION_PLUGIN_SDK_DIR = join(home, "sdk", "v1");
const db = await import("../src/server/db.ts");

interface Results {
  boxes: { width: number; height: number; inView: boolean; display: string; visible: boolean }[];
  hiddenTicks: number[];
  secondWindow: number;
  afterTurnOff: string[];
  afterTurnOn: string[];
  stuck: { background: number; stuckAlive: boolean; pageAnswers: number; pageState: string };
  again: { background: number; answers: number };
}
let results: Results;
let close = (): void => {};

before(async () => {
  const electron = await startPluginElectron(home);
  close = electron.close;
  const files = {
    "background.html": helped("", '<script defer src="background.js"></script>'),
    "background.js": "window.ticks = 0; setInterval(() => { ticks++; }, 100);",
  };
  const worker = await electron.approved("worker", ["page"], { ...files, "page.html": helped("<h1>Page</h1>") });
  // The same work under another name, so turning the first off leaves something running.
  const other = await electron.approved("other", [], files);
  results = await electron.run<Results>("plugin-background-browser.cjs", { worker: worker.id, other: other.id });
});

after(() => {
  close();
  db.closeDb();
  rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("every background page is laid out in view, and nobody can see or use it", () => {
  const box = { width: 1, height: 1, inView: true, display: "block", visible: false };
  assert.deepEqual(results.boxes, [box, box]);
});

test("the timers of each run at full speed while the window is hidden", () => {
  // Thirty at ten a second, fewer on a busy computer. A page the browser slows down has three.
  assert.equal(results.hiddenTicks.length, 2);
  assert.ok(results.hiddenTicks.every((ticks) => ticks >= 10), `${results.hiddenTicks.join(" and ")} ticks in 3 seconds`);
});

test("only one window does the work", () => {
  assert.equal(results.secondWindow, 0);
});

test("turning a plugin off stops its work and no other's, and turning it on starts it", () => {
  assert.deepEqual(results.afterTurnOff, ["other"]);
  assert.deepEqual(results.afterTurnOn, ["other", "worker"]);
});

test("after a background page gets stuck a visible plugin works again, and Try again brings the work back", () => {
  assert.deepEqual(results.stuck, { background: 0, stuckAlive: false, pageAnswers: 2, pageState: "plugin-page is-ready" });
  assert.deepEqual(results.again, { background: 2, answers: 2 });
});
