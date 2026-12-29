import { chmodSync, cpSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { prepareStagedInstall } from "../../scripts/install-staged-app.mjs";
import { prepareInPlaceInstall, runMigration } from "../../scripts/install-migration.mjs";
import { migrationRuntimePorts, runDatabasePreparation } from "../../scripts/migration-runtime.mjs";
import { UpdateController, type UpdaterPort } from "../../src/main/updater.ts";
import { readUpdateOutcome, updateOutcomePath } from "../../src/main/update-outcome.ts";
import { UPDATE_DIALOGS } from "../../src/shared/update-dialog.ts";
import { binaryOffer, binaryReceipt, binaryStaged } from "../../test/helpers/binary-update.ts";
import { writeUnbackupableDatabase } from "../../test/helpers/upgrade-database.ts";
import { tempDir } from "../../test/temp-root.mjs";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect, test } from "../fixtures/test.ts";
import { connectUpdateController, pushUpdateDialog } from "../fixtures/update-controller.ts";
import { updateOutcomeHost } from "../fixtures/update-relaunch.ts";

// The 2026-12-28 incident through the surfaces a person sees. The BUILT database step answers for a
// sparse database no disk could back up, in a state home of its own: the fixture daemon keeps the
// dashboard's. Nothing touches a real app, and no figure is made up.
const SHORTAGE = /There is not enough free disk space\. Mission Control needs [\d.]+ GiB to back up its database before upgrading, but only [\d.]+ [GM]iB is available\. Free up at least [\d.]+ GiB\./;

function newBuild(path: string, commit: string, version: string, databaseStep: boolean) {
  mkdirSync(join(path, "Contents/Resources/app/dist"), { recursive: true });
  mkdirSync(join(path, "Contents/MacOS"), { recursive: true });
  writeFileSync(join(path, "Contents/MacOS/Mission Control"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(path, "Contents/MacOS/Mission Control"), 0o755);
  writeFileSync(join(path, "Contents/Info.plist"), `<key>CFBundleShortVersionString</key><string>${version}</string>`);
  writeFileSync(join(path, "Contents/Resources/app/package.json"), JSON.stringify({ missionCommit: commit,
    missionInstallMigration: { protocol: 1, automatic: true }, missionInstallTransaction: { protocol: 1, appNaming: 1, receiptSchemas: [1, 2] } }));
  if (databaseStep) for (const file of ["server/prepare-database.mjs", "server/publication-worker.mjs", "native/state-lock.node"]) {
    cpSync(join("dist", file), join(path, "Contents/Resources/app/dist", file));
  }
}

const databaseStep = (stateDirectory: string): typeof runDatabasePreparation => (options) =>
  runDatabasePreparation({ ...options, stateDirectory, runtime: { command: process.execPath, env: {} } });

async function shot(page: { screenshot(options: { path: string }): Promise<unknown> }, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  await mkdir("e2e/.artifacts/update-database-space", { recursive: true });
  await page.screenshot({ path: `e2e/.artifacts/update-database-space/${name}.png` });
}

test("an update that runs out of room for its database backup goes back to the previous version and says how much is needed", async ({ dashboard, daemon }) => {
  const state = realpathSync(daemon.home);
  const root = realpathSync(tempDir("update-space-"));
  try {
    const app = join(root, "apps", "Mission Control.app");
    const candidate = join(root, "candidate.app");
    newBuild(app, "a".repeat(40), "1.26.0", false);
    newBuild(candidate, "b".repeat(40), "1.27.0", true);
    const database = join(root, "state");
    mkdirSync(database);
    writeUnbackupableDatabase(database);
    const receipt = { schema: 1, repo: "teamupstart/mission-control", releaseTag: "v1.26.0", installedVersion: "1.26.0",
      installedCommit: "a".repeat(40), sourceClone: "/source-that-must-not-be-executed", appPath: app, installedAt: "2026-10-14T00:00:00.000Z" };
    writeFileSync(join(state, "install-receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`);
    const descriptor = prepareStagedInstall({ bundle: candidate, receipt: { ...receipt, releaseTag: "v1.27.0", installedVersion: "1.27.0", installedCommit: "b".repeat(40) } });
    const plan = prepareInPlaceInstall({ descriptor, stateDirectory: state });
    const reopened: string[] = [];
    const result = await runMigration(plan, {
      waitForParent: async () => {}, waitForDaemonExit: async () => {},
      prepareDatabase: migrationRuntimePorts({ port: 1, prepareDatabase: databaseStep(database) } as never).prepareDatabase,
      launchTarget: async () => { throw new Error("the new build must never start"); },
      waitForReady: async () => {}, stopTarget: async () => {}, launchSource: async (source: string) => { reopened.push(source); },
    });
    expect(result.committed).toBe(false);
    expect(reopened).toEqual([app]);
    expect(readFileSync(join(app, "Contents/Info.plist"), "utf8")).toContain("<string>1.26.0</string>");

    const host = await updateOutcomeHost(dashboard, state);
    try {
      await host.launch();
      const dialog = dashboard.getByRole("dialog", { name: "Mission Control update" });
      await expect(dialog).toContainText("The update did not commit.");
      await expect(dialog).toContainText(SHORTAGE);
      await expect(dialog).toContainText("The previous app and exact installation receipt were preserved.");
      await expectContentClearsBorder(dialog);
      await shot(dashboard, "rolled-back");
      await dialog.getByRole("button", { name: "OK", exact: true }).click();
      await expect.poll(() => readUpdateOutcome(updateOutcomePath(state))).toBeNull();
    } finally {
      await host.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Restart and Install refuses a known shortage while the current version is still running", async ({ dashboard, daemon }) => {
  const root = realpathSync(tempDir("update-space-preflight-"));
  let controller: UpdateController | undefined;
  let unsubscribe = () => {};
  try {
    const candidate = join(root, "candidate.app");
    newBuild(candidate, "b".repeat(40), "1.2.4", true);
    writeUnbackupableDatabase(root);
    let handoffs = 0, quits = 0, dialogs = 0;
    const receipt = binaryReceipt(binaryOffer("a".repeat(40), "stable", "1.2.3"), {
      schema: 1 as const, repo: "teamupstart/mission-control", sourceClone: "/missing/source", appPath: "/Applications/Mission Control.app",
      installedVersion: "1.2.3", releaseTag: "v1.2.3", installedAt: "2026-10-25T00:00:00Z",
    });
    const port: UpdaterPort = {
      readSnoozes: () => ({}), writeSnoozes: () => {},
      packaged: true, arch: "arm64", currentVersion: () => "1.2.3", currentCommit: () => "a".repeat(40), readAlpha: () => false, writeAlpha: () => {},
      installSnapshot: () => ({ receipt, problem: null }),
      latestRelease: async () => ({ tagName: "v1.2.4", name: "1.2.4", body: "Signed binary update.", publishedAt: "2026-10-25T00:00:00Z", isDraft: false, isPrerelease: false, binary: binaryOffer() }),
      latestMainCommit: async () => ({ sha: "b".repeat(40), message: "Main build", committedAt: "2026-10-25T00:00:00Z" }),
      binaryForCommit: async (commit) => binaryOffer(commit, "alpha"),
      stage: async (request) => binaryStaged(request, candidate),
      stagedBundleIdentity: () => ({ version: "1.2.4", revision: "staged-1", commit: "b".repeat(40) }),
      helperSource: () => "", stateDirectory: () => daemon.home, launchPreflight: async () => {},
      databaseProblem: async (bundle) => (await databaseStep(root)({ bundle, stateDirectory: root, mode: "check" })).message ?? null,
      handoff: async () => { handoffs++; }, requestQuit: () => { quits++; },
      readOutcome: () => null, clearOutcome: () => false, now: Date.now, random: () => 0, log: () => {},
      dialogs: {
        error: async (message) => { await pushUpdateDialog(dashboard, { ...UPDATE_DIALOGS.error(message), id: `error-${++dialogs}` }); },
        available: async () => "defer", upToDate: async () => {}, preparing: async () => {}, ready: async () => "defer", applying: async () => {}, outcome: async () => {},
      },
    };
    controller = new UpdateController(port);
    await controller.start();
    await controller.check(true);
    unsubscribe = await connectUpdateController(dashboard, controller, true);
    const banner = dashboard.getByRole("status", { name: "Mission Control update" });
    await banner.getByRole("button", { name: "Update Now" }).click();
    await expect(banner).toContainText("1.2.4 is ready to install");
    await banner.getByRole("button", { name: "Restart and Install" }).click();
    const dialog = dashboard.getByRole("dialog", { name: "Mission Control update" });
    await expect(dialog).toContainText(SHORTAGE);
    await expect(dialog).toContainText("Your current version is still running.");
    await expectContentClearsBorder(dialog);
    expect(handoffs).toBe(0);
    expect(quits).toBe(0);
    await shot(dashboard, "refused-before-quitting");
  } finally {
    unsubscribe();
    controller?.stop();
    rmSync(root, { recursive: true, force: true });
  }
});
