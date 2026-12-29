import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { prepareStagedInstall } from "../../scripts/install-staged-app.mjs";
import { prepareInPlaceInstall, recoverMigration, runMigration, type MigrationPorts } from "../../scripts/install-migration.mjs";
import { DAEMON_LABEL, FOREMAN_LABEL } from "../../scripts/launchd-service.mjs";
import { waitForBundleExit, type MacAppOps } from "../../scripts/mac-app-lifecycle.mjs";
import { readUpdateOutcome, updateOutcomePath } from "../../src/main/update-outcome.ts";
import { updateOutcomeHost } from "../fixtures/update-relaunch.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import { tempDir } from "../../test/temp-root.mjs";

// The opt-in background service runs the daemon and Foreman from inside the app bundle, kept alive by launchd.
// The install transaction used to leave it running, so the bundle never emptied and every update rolled back with
// a diagnosis that called the service's own processes orphans of unknown ownership. Both outcomes a person sees
// are driven here through the real transaction, the real outcome file, and the real controller and presenter.
// Only launchd and the macOS process table are scripted; nothing touches a real app, process or launchd job.

function bundles(root: string) {
  const app = join(root, "apps", "Mission Control.app");
  const candidate = join(root, "candidate.app");
  for (const [path, commit, version] of [[app, "a".repeat(40), "1.26.0"], [candidate, "b".repeat(40), "1.27.0"]] as const) {
    mkdirSync(join(path, "Contents/Resources/app"), { recursive: true });
    mkdirSync(join(path, "Contents/MacOS"), { recursive: true });
    writeFileSync(join(path, "Contents/MacOS/Mission Control"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(path, "Contents/MacOS/Mission Control"), 0o755);
    writeFileSync(join(path, "Contents/Info.plist"), `<key>CFBundleShortVersionString</key><string>${version}</string>`);
    writeFileSync(join(path, "Contents/Resources/app/package.json"), JSON.stringify({ missionCommit: commit,
      missionInstallMigration: { protocol: 1, automatic: true }, missionInstallTransaction: { protocol: 1, appNaming: 1, receiptSchemas: [1, 2] } }));
  }
  return { app, candidate };
}

/** `ps` while the service's daemon and Foreman worker run from inside the bundle, held by launchd (pid 1). */
function serviceHoldingBundle(bundle: string): MacAppOps {
  let now = 0;
  const main = `${bundle}/Contents/MacOS/Mission Control`;
  const records = new Map([
    [5001, { argv: [main, `${bundle}/Contents/Resources/app/dist/server/index.mjs`], env: ["ELECTRON_RUN_AS_NODE=1", "MISSION_BACKGROUND_SERVICE=1", "MISSION_TOKEN=secret-bearer"] }],
    [5002, { argv: [main, `${bundle}/Contents/Resources/app/dist/server/foreman-worker.mjs`], env: ["ELECTRON_RUN_AS_NODE=1", "MISSION_BACKGROUND_SERVICE=1"] }],
  ]);
  return {
    uid: 501, now: () => now, sleep: async (ms) => { now += ms; },
    processArguments: (pid) => records.get(pid),
    run: async (command) => command === "/bin/ps"
      ? { code: 0, stdout: `1 0 S /sbin/launchd\n5001 1 S ${main}\n5002 1 R ${main}\n` } : { code: 0, stdout: "" },
    identity: () => "start", kill: () => { throw new Error("diagnosis must not signal"); }, readAck: () => null,
  };
}

function prepare(state: string, root: string) {
  const { app, candidate } = bundles(root);
  const receipt = { schema: 1, repo: "teamupstart/mission-control", releaseTag: "v1.26.0", installedVersion: "1.26.0",
    installedCommit: "a".repeat(40), sourceClone: "/source-that-must-not-be-executed", appPath: app, installedAt: "2026-10-14T00:00:00.000Z" };
  writeFileSync(join(state, "install-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
  const descriptor = prepareStagedInstall({ bundle: candidate, receipt: { ...receipt, releaseTag: "v1.27.0", installedVersion: "1.27.0", installedCommit: "b".repeat(40) } });
  return prepareInPlaceInstall({ descriptor, stateDirectory: state });
}

test("an update with the background service on stops it, restarts it from the new build only after the commit, and commits with nothing about the service in the dialog", async ({ dashboard, daemon }) => {
  const state = realpathSync(daemon.home);
  const root = realpathSync(tempDir("service-update-commit-"));
  try {
    const plan = prepare(state, root);
    const events: string[] = [];
    const ports = {
      waitForParent: async () => { events.push("app-exited"); },
      suspendService: async () => { events.push("service-stopped"); return { jobs: [FOREMAN_LABEL, DAEMON_LABEL], failures: [] }; },
      waitForBundle: async () => { events.push("bundle-empty"); },
      waitForDaemonExit: async () => { events.push("port-free"); },
      resumeService: async () => { events.push("service-started-from-new-build"); return { ok: true, failures: [] }; },
      stopService: async () => { throw new Error("a committed update never stops the service again"); },
      launchTarget: async () => { events.push("new-app-launched"); return { pid: 987654, identity: "fixture" }; },
      waitForReady: async () => { events.push("new-app-ready"); },
      stopTarget: async () => {}, launchSource: async () => { throw new Error("the previous build must not reopen"); },
    } as unknown as MigrationPorts;
    const result = await runMigration(plan, ports);
    expect(result.error ?? null).toBeNull();
    expect(result.committed).toBe(true);
    expect(events).toEqual(["app-exited", "service-stopped", "bundle-empty", "port-free", "new-app-launched", "new-app-ready", "service-started-from-new-build"]);
    expect((await recoverMigration(state, {}))?.stage).toBe("complete");
    expect(readUpdateOutcome(updateOutcomePath(state))?.result).toBe("success");

    const host = await updateOutcomeHost(dashboard, state);
    try {
      await host.launch();
      const dialog = dashboard.getByRole("dialog", { name: "Mission Control update" });
      await expect(dialog).toContainText("Mission Control was updated to 1.27.0");
      await expect(dialog).not.toContainText("background service");
      await expect(dialog).not.toContainText("did not commit");
      await expectContentClearsBorder(dialog);
      if (process.env.MC_E2E_EVIDENCE) {
        await mkdir("e2e/.artifacts/background-service-update", { recursive: true });
        await dashboard.screenshot({ path: "e2e/.artifacts/background-service-update/update-committed-with-service.png" });
      }
      await dialog.getByRole("button", { name: "OK", exact: true }).click();
      await expect.poll(() => readUpdateOutcome(updateOutcomePath(state))).toBeNull();
    } finally {
      await host.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a service that is still holding the bundle is named in the rollback dialog with how to clear it", async ({ dashboard, daemon }) => {
  const state = realpathSync(daemon.home);
  const root = realpathSync(tempDir("service-update-stuck-"));
  try {
    const plan = prepare(state, root);
    const mac = serviceHoldingBundle(plan.source);
    const restarted: string[] = [];
    const ports = {
      waitForParent: async () => {},
      // A service that was not stopped before the wait: the situation the old code was always in.
      waitForBundle: () => waitForBundleExit(plan.source, mac, 1_000),
      waitForDaemonExit: async () => {},
      launchTarget: async () => { throw new Error("the target must not launch while the bundle is busy"); },
      waitForReady: async () => {}, stopTarget: async () => {},
      launchSource: async () => {}, resumeService: async () => { restarted.push("started"); return { ok: true, failures: [] }; },
      suspendService: async () => ({ jobs: [FOREMAN_LABEL, DAEMON_LABEL], failures: [] }),
    } as unknown as MigrationPorts;
    const result = await runMigration(plan, ports);
    expect(result.committed).toBe(false);
    expect(restarted).toEqual(["started"]);
    expect(readUpdateOutcome(updateOutcomePath(state))?.result).toBe("failure");
    expect(readFileSync(updateOutcomePath(state), "utf8")).not.toContain("secret-bearer");

    const host = await updateOutcomeHost(dashboard, state);
    try {
      await host.launch();
      const dialog = dashboard.getByRole("dialog", { name: "Mission Control update" });
      await expect(dialog).toContainText("The update did not commit.");
      await expect(dialog).toContainText("the background service daemon running under launchd");
      await expect(dialog).toContainText("turn the service off, retry the update, then turn it back on");
      await expect(dialog).not.toContainText("ownership could not be verified");
      await expect(dialog).not.toContainText("whose parent already exited");
      await expect(dialog).not.toContainText("secret-bearer");
      await expectContentClearsBorder(dialog);
      if (process.env.MC_E2E_EVIDENCE) {
        await mkdir("e2e/.artifacts/background-service-update", { recursive: true });
        await dashboard.screenshot({ path: "e2e/.artifacts/background-service-update/rollback-names-the-service.png" });
      }
      await dialog.getByRole("button", { name: "OK", exact: true }).click();
      await expect.poll(() => readUpdateOutcome(updateOutcomePath(state))).toBeNull();
    } finally {
      await host.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
