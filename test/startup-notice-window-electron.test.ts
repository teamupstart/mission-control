// The startup notice's fallback window in real Electron: what a person sees when the update
// helper owns the transaction and a notification cannot carry the notice. It must render the
// notice and then close itself, so the launch leaves within its bound and never holds the
// bundle the helper is waiting on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSync } from "esbuild";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { assertElectronGuiLaunchAllowed } from "./helpers/electron-gui.ts";
import { tempDir } from "./temp-root.mjs";
import { acquireElectronStartupSlot, releaseAfterStartup } from "./helpers/electron-startup-slot.mjs";
import { MIGRATION_JOURNAL, atomicMigrationJson, readMigrationJournal, runMigration, type MigrationJournal } from "../scripts/install-migration.mjs";
import { inPlaceFixture } from "./helpers/in-place-migration.ts";

const require = createRequire(import.meta.url);
const HOLD_MS = 3_000;

test("with notifications unavailable, the update-in-progress notice shows in a window that closes itself", {
  skip: process.platform !== "darwin", timeout: 60_000,
}, async (t) => {
  assertElectronGuiLaunchAllowed();
  const root = realpathSync(tempDir("startup-notice-window-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const app = join(root, "app"); mkdirSync(app);
  const out = join(root, "out"); mkdirSync(out);
  buildSync({
    stdin: {contents: `
      export { announceStartupNotice } from "./src/main/startup-notice.ts";
      export { showStartupNoticeWindow } from "./src/main/startup-notice-window.ts";
      export { MIGRATION_IN_PROGRESS_NOTICE } from "./scripts/migration-runtime.mjs";
    `, resolveDir: resolve("."), loader: "ts"},
    bundle: true, platform: "node", format: "cjs", external: ["electron"],
    alias: {"@shared": "./src/shared"}, outfile: join(app, "notice.cjs"), logLevel: "silent",
  });
  writeFileSync(join(app, "package.json"), JSON.stringify({name: "startup-notice-fixture", main: "main.cjs"}));
  writeFileSync(join(app, "main.cjs"), `
    const {app, BrowserWindow} = require("electron");
    const {writeFileSync} = require("node:fs");
    const n = require("./notice.cjs");
    const out = process.env.FIXTURE_OUT;
    app.on("window-all-closed", () => {});
    app.whenReady().then(async () => {
      const started = Date.now();
      // Probed until the window is up rather than once: it is created hidden and shown on
      // ready-to-show, which on a loaded machine can come later than any single probe.
      const probe = async () => {
        const [win] = BrowserWindow.getAllWindows();
        if (!win || !win.isVisible()) return void setTimeout(probe, 100);
        const image = await win.webContents.capturePage();
        writeFileSync(out + "/notice.png", image.toPNG());
        writeFileSync(out + "/window.json", JSON.stringify({visible: win.isVisible(), title: win.getTitle(), bounds: win.getBounds()}));
      };
      setTimeout(probe, 1200);
      await n.announceStartupNotice(n.MIGRATION_IN_PROGRESS_NOTICE, {
        supported: () => false, show: () => { throw new Error("must not post"); },
        fallback: n.showStartupNoticeWindow, log: (line) => console.log(line),
      }, {fallbackMs: ${HOLD_MS}});
      writeFileSync(out + "/done.json", JSON.stringify({elapsed: Date.now() - started, open: BrowserWindow.getAllWindows().length}));
      app.exit(0);
    });
  `);
  const env: NodeJS.ProcessEnv = {...process.env, FIXTURE_OUT: out};
  delete env.ELECTRON_RUN_AS_NODE;
  const releaseStartup = await acquireElectronStartupSlot();
  const electron = spawn(require("electron") as string, [app], {env, stdio: ["ignore", "pipe", "pipe"]});
  releaseAfterStartup(electron, releaseStartup);
  let output = "";
  electron.stdout.on("data", (chunk) => { output += chunk; });
  electron.stderr.on("data", (chunk) => { output += chunk; });
  assert.equal(await new Promise<number | null>((done) => electron.once("exit", done)), 0, output);

  const shown = JSON.parse(readFileSync(join(out, "window.json"), "utf8"));
  assert.equal(shown.visible, true, "the fallback window was never shown");
  assert.equal(shown.title, "Mission Control");
  assert.ok(existsSync(join(out, "notice.png")));
  const done = JSON.parse(readFileSync(join(out, "done.json"), "utf8"));
  assert.equal(done.open, 0, "the fallback window was still open when the launch left");
  assert.ok(done.elapsed >= HOLD_MS - 100 && done.elapsed < HOLD_MS + 2_000, `the window held the launch for ${done.elapsed}ms`);
  assert.match(output, /showing it in a window/);
  if (process.env.MC_EVIDENCE_DIR) {
    mkdirSync(process.env.MC_EVIDENCE_DIR, {recursive: true});
    copyFileSync(join(out, "notice.png"), join(process.env.MC_EVIDENCE_DIR, "startup-notice-window.png"));
  }
});

test("an open that hands an interrupted in-place update to recovery shows the restoring notice, then leaves", {
  skip: process.platform !== "darwin", timeout: 90_000,
}, async (t) => {
  assertElectronGuiLaunchAllowed();
  // The real transaction, interrupted where the shipped helper died on 2026-12-21: the new build
  // swapped in, `target-launching` published, no launch record, and the helper gone.
  const f = inPlaceFixture(t);
  const crash = {...f.ports, launchTarget: async () => { throw Object.assign(new Error("helper died"), {migrationCrash: true}); }};
  await assert.rejects(runMigration(f.plan, crash), /helper died/);
  const journal = readMigrationJournal(f.stateDirectory) as MigrationJournal;
  assert.equal(journal.stage, "target-launching");
  atomicMigrationJson(join(f.stateDirectory, MIGRATION_JOURNAL), {...journal, owner: {pid: 2147483646, identity: "exited helper"}});

  const root = realpathSync(tempDir("recovery-notice-window-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  const app = join(root, "app"); mkdirSync(app);
  const out = join(root, "out"); mkdirSync(out);
  buildSync({
    stdin: {contents: `
      export { announceStartupNotice } from "./src/main/startup-notice.ts";
      export { showStartupNoticeWindow } from "./src/main/startup-notice-window.ts";
      export { migrationStartupGate, MIGRATION_RECOVERY_NOTICE } from "./scripts/migration-runtime.mjs";
    `, resolveDir: resolve("."), loader: "ts"},
    bundle: true, platform: "node", format: "cjs", external: ["electron"],
    alias: {"@shared": "./src/shared"}, outfile: join(app, "handoff.cjs"), logLevel: "silent",
  });
  writeFileSync(join(app, "package.json"), JSON.stringify({name: "recovery-notice-fixture", main: "main.cjs"}));
  // The packaged main's own sequence for a launch the gate turns away: announce its notice, then
  // exit. Only the recovery helper is a stub, and notifications are reported unavailable so the
  // notice takes the window path, the one surface a test can capture.
  writeFileSync(join(app, "main.cjs"), `
    const {app, BrowserWindow} = require("electron");
    const {writeFileSync} = require("node:fs");
    const n = require("./handoff.cjs");
    const out = process.env.FIXTURE_OUT;
    app.on("window-all-closed", () => {});
    app.whenReady().then(async () => {
      const handoffs = [];
      const gate = await n.migrationStartupGate({stateDirectory: process.env.FIXTURE_STATE, runningBundle: process.env.FIXTURE_BUNDLE, port: 1,
        spawnRecovery: async (options) => { handoffs.push({recovery: options.recovery, parentPid: options.parentPid}); return out; }});
      writeFileSync(out + "/gate.json", JSON.stringify({gate, handoffs, pid: process.pid, expected: n.MIGRATION_RECOVERY_NOTICE}));
      if (gate.proceed || !gate.notice) return app.exit(3);
      const probe = async () => {
        const [win] = BrowserWindow.getAllWindows();
        if (!win || !win.isVisible()) return void setTimeout(probe, 100);
        const image = await win.webContents.capturePage();
        writeFileSync(out + "/notice.png", image.toPNG());
        writeFileSync(out + "/window.json", JSON.stringify({title: win.getTitle(), bounds: win.getBounds(), url: win.webContents.getURL()}));
      };
      setTimeout(probe, 1200);
      await n.announceStartupNotice(gate.notice, {
        supported: () => false, show: () => { throw new Error("must not post"); },
        fallback: n.showStartupNoticeWindow, log: (line) => console.log(line),
      }, {fallbackMs: ${HOLD_MS}});
      writeFileSync(out + "/done.json", JSON.stringify({open: BrowserWindow.getAllWindows().length}));
      app.exit(0);
    });
  `);
  const env: NodeJS.ProcessEnv = {...process.env, FIXTURE_OUT: out, FIXTURE_STATE: f.stateDirectory, FIXTURE_BUNDLE: f.plan.target};
  delete env.ELECTRON_RUN_AS_NODE;
  const releaseStartup = await acquireElectronStartupSlot();
  const electron = spawn(require("electron") as string, [app], {env, stdio: ["ignore", "pipe", "pipe"]});
  releaseAfterStartup(electron, releaseStartup);
  let output = "";
  electron.stdout.on("data", (chunk) => { output += chunk; });
  electron.stderr.on("data", (chunk) => { output += chunk; });
  assert.equal(await new Promise<number | null>((done) => electron.once("exit", done)), 0, output);

  const handoff = JSON.parse(readFileSync(join(out, "gate.json"), "utf8"));
  assert.deepEqual(handoff.gate, {proceed: false, committed: false, fresh: false, notice: handoff.expected});
  assert.deepEqual(handoff.handoffs, [{recovery: true, parentPid: handoff.pid}], "the launch did not hand the update to recovery");
  const shown = JSON.parse(readFileSync(join(out, "window.json"), "utf8"));
  assert.equal(shown.title, "Mission Control");
  // The window draws exactly the notice the gate returned, and the restoring words a person reads.
  const page = decodeURIComponent(String(shown.url).replace(/^data:text\/html;charset=utf-8,/, ""));
  assert.ok(page.includes(handoff.expected), "the window does not show the recovery notice");
  assert.match(page, /restoring the previous version after an interrupted update/);
  assert.doesNotMatch(page, /system app/);
  assert.ok(existsSync(join(out, "notice.png")));
  assert.equal(JSON.parse(readFileSync(join(out, "done.json"), "utf8")).open, 0, "the notice window was still open when the launch left");
  assert.match(output, /startup deferred: Mission Control is restoring the previous version/);
  if (process.env.MC_EVIDENCE_DIR) {
    mkdirSync(process.env.MC_EVIDENCE_DIR, {recursive: true});
    copyFileSync(join(out, "notice.png"), join(process.env.MC_EVIDENCE_DIR, "recovery-notice-window.png"));
  }
});
