import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { UpdateController, createDefaultUpdaterPort, ALPHA_RECHECK_MS, type GhRunner, type UpdaterPort, type UpdateStageRequest } from "../../src/main/updater.ts";
import type { BinaryStageOutcome } from "../../src/main/update-binary.ts";
import { latestStableBinary, binaryForCommit } from "../../src/main/update-binary-release.ts";
import { binaryOffer, binaryStaged, binaryReceipt, binaryRenamePlan } from "../../test/helpers/binary-update.ts";
import { connectUpdateController } from "../fixtures/update-controller.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";

for (const colorScheme of ["dark", "light"] as const) {
  test(`binary progress, cancellation, pending alpha and retry under ${colorScheme} OS preference`, async ({dashboard, daemon}) => {
    await dashboard.emulateMedia({colorScheme});
    let ready = false, attempts = 0, handoffs = 0, quits = 0;
    let request: UpdateStageRequest;
    let settle: (outcome: BinaryStageOutcome) => void;
    const receipt = {schema: 1 as const, repo: "teamupstart/mission-control", sourceClone: "/missing", appPath: "/Applications/Mission Control.app", installedVersion: "1.2.3", releaseTag: "v1.2.3", installedAt: "2026-10-25T00:00:00Z"};
    const port: UpdaterPort = {
      readSnoozes: () => ({}), writeSnoozes: () => {},
      packaged: true, arch: "arm64", currentVersion: () => "1.2.3", currentCommit: () => "a".repeat(40), readAlpha: () => true, writeAlpha: () => {}, installSnapshot: () => ({receipt, problem: null}),
      latestRelease: async () => null, latestMainCommit: async () => ({sha: "b".repeat(40), message: "Exact alpha", committedAt: "2026-10-25T00:00:00Z"}),
      binaryForCommit: async commit => ready ? binaryOffer(commit, "alpha") : null,
      stage: input => {request = input; attempts++; input.onStage("download", {received: 25, total: 100}); return new Promise(resolve => {settle = resolve;});},
      stagedBundleIdentity: () => ({version: "1.2.4", revision: "staged-1", commit: "b".repeat(40)}),
      launchPreflight: async () => {}, helperSource: () => "", stateDirectory: () => daemon.home,
      handoff: async args => {expect(args.descriptor?.receipt.installedCommit).toBe("b".repeat(40)); handoffs++;}, requestQuit: () => {quits++;},
      readOutcome: () => null, clearOutcome: () => false, now: Date.now, random: () => 0, log: () => {},
      dialogs: {available: async () => "defer", ready: async () => "defer", preparing: async () => {}, applying: async () => {}, error: async () => {}, outcome: async () => {}, upToDate: async () => {}},
    };
    const controller = new UpdateController(port); await controller.start(); await controller.check(true);
    const unsubscribe = await connectUpdateController(dashboard, controller);
    const banner = dashboard.getByRole("status", {name: "Mission Control update"});
    const capture = async (name: string) => {
      if (process.env.MC_E2E_EVIDENCE !== "1") return;
      const dir = join(process.cwd(), "e2e/.artifacts/binary-update"); await mkdir(dir, {recursive: true});
      await dashboard.mouse.move(600, 650);
      await dashboard.screenshot({path: join(dir, `${colorScheme}-${name}.png`), fullPage: true});
    };
    try {
      await expect(banner).toContainText("pending or unavailable");
      await expect(banner.getByRole("button", {name: "Update Now"})).toBeDisabled();
      await capture("pending");
      ready = true; await banner.getByRole("button", {name: "Check again"}).click();
      await expect(banner.getByRole("button", {name: "Update Now"})).toBeEnabled();
      await banner.getByRole("button", {name: "Update Now"}).click();
      const bar = banner.getByRole("progressbar");
      await expect(bar).toHaveAttribute("aria-valuenow", "25");
      await expect(banner).toContainText("25% downloaded");
      await expect(dashboard.getByRole("button", {name: "Settings"})).toBeEnabled();
      await capture("download");
      await banner.getByRole("button", {name: "Cancel"}).click();
      await expect(banner).toContainText("Waiting for the download and verification to stop");
      expect(request!.signal.aborted).toBe(true); expect(attempts).toBe(1); expect(quits).toBe(0);
      await expect(banner.getByRole("button", {name: "Update Now"})).toHaveCount(0);
      await capture("cancelling");
      settle!({ok: false, reason: "cancelled", message: "cancelled"});
      await expect(banner.getByRole("button", {name: "Update Now"})).toBeEnabled();
      await banner.getByRole("button", {name: "Update Now"}).click();
      await expect.poll(() => attempts).toBe(2);
      request!.onStage("extract");
      await expect(banner).toContainText("Checking and unpacking the archive");
      await expect(bar).not.toHaveAttribute("aria-valuenow");
      request!.onStage("signature");
      await expect(banner).toContainText("Verifying publisher and build identity");
      await capture("verification");
      settle!({ok: false, reason: "failed", message: "The binary download was truncated or failed its SHA-256 check. The installed app is unchanged."});
      await expect(banner).toContainText("installed app is unchanged");
      await expect(banner.getByRole("button", {name: "Retry"})).toBeEnabled();
      expect(handoffs).toBe(0); expect(quits).toBe(0);
      await capture("failure");
      await banner.getByRole("button", {name: "Retry"}).click();
      await banner.getByRole("button", {name: "Update Now"}).click();
      await expect.poll(() => attempts).toBe(3);
      settle!(binaryStaged(request!, join(daemon.home, "candidate.app")));
      await expect(banner).toContainText("alpha bbbbbbb is ready to install");
      await capture("ready");
      await banner.getByRole("button", {name: "Restart and Install"}).click();
      await expect(banner).toContainText("Installing Mission Control alpha bbbbbbb");
      expect(handoffs).toBe(1); expect(quits).toBe(1);
    } finally {unsubscribe(); controller.stop();}
  });
}

for (const kind of ["source", "binary"] as const) {
  test(`pending stable release retries into the planned app rename from a ${kind} receipt`, async ({dashboard, daemon}) => {
    let published = false, handoffs = 0, quits = 0;
    const previous = {schema: 1 as const, repo: "teamupstart/mission-control", sourceClone: "/missing",
      appPath: "/Users/Fixture/Applications/Mission Control.app", installScope: "user" as const,
      installedVersion: "1.2.4", releaseTag: "v1.2.4", installedAt: "2026-10-25T00:00:00Z"};
    const receipt = kind === "binary" ? binaryReceipt(binaryOffer("a".repeat(40)), previous) : previous;
    const next = binaryOffer("b".repeat(40), "stable", "1.2.5");
    const older = binaryOffer("c".repeat(40), "stable", "1.2.3");
    const candidate = binaryStaged({offer: next, receipt: {...receipt, appPath: "/Users/Fixture/Applications/Agent Mission Control.app"}}, join(daemon.home, "candidate.app"));
    const plan = binaryRenamePlan(receipt, candidate);
    // Real release discovery over a deterministic transport inventory. The controller
    // and browser are real; signing, filesystem planning and helper launch are ports.
    const releases = [next, older].map((offer, index) => ({id: index + 1, tag_name: offer.manifest.releaseTag,
      name: offer.manifest.version, body: "Rename-compatible signed update", published_at: "2026-10-25T00:00:00Z", draft: false, prerelease: false}));
    const port: UpdaterPort = {
      packaged: true, arch: "arm64", currentVersion: () => "1.2.4", currentCommit: () => "a".repeat(40),
      readSnoozes: () => ({}), writeSnoozes: () => {},
      readAlpha: () => false, writeAlpha: () => {}, installSnapshot: () => ({receipt, problem: null}),
      latestRelease: () => latestStableBinary(async args => {
        const path = args[3]!.replace("repos/teamupstart/mission-control/", "");
        if (path === "releases?per_page=30&page=1") return {code: 0, stdout: JSON.stringify(releases), stderr: ""};
        for (const [index, offer] of [next, older].entries()) {
          const manifestText = offer.manifestText;
          if (path === `releases/${index + 1}/assets?per_page=30&page=1`) return {code: 0, stderr: "", stdout: JSON.stringify(index === 0 && !published ? [] : [
            {id: index + 10, name: "mission-control-manifest.json", state: "uploaded", size: Buffer.byteLength(manifestText)},
            ...offer.manifest.assets.map(asset => ({id: Number(asset.id), name: asset.name, size: asset.bytes, state: "uploaded"})),
          ])};
          if (path === `releases/assets/${index + 10}`) return {code: 0, stdout: manifestText, stderr: ""};
          if (path === `commits/${offer.manifest.releaseTag}`) return {code: 0, stdout: JSON.stringify({sha: offer.manifest.commit}), stderr: ""};
        }
        throw new Error(`Unexpected fixture request: ${path}`);
      }, "1.2.4"),
      stage: async () => candidate, migrationPlan: () => plan,
      stagedBundleIdentity: () => ({version: "1.2.5", revision: "staged-1", commit: "b".repeat(40)}),
      launchPreflight: async () => {}, helperSource: () => "", stateDirectory: () => daemon.home,
      handoff: async args => {
        expect(args.receipt).toEqual(receipt);
        expect(args.descriptor).toEqual(candidate.descriptor);
        expect(args.migration?.source).toBe(receipt.appPath);
        expect(args.migration?.target).toBe(candidate.descriptor.receipt.appPath);
        handoffs++;
      }, requestQuit: () => {quits++;},
      readOutcome: () => null, clearOutcome: () => false, now: Date.now, random: () => 0, log: () => {},
      dialogs: {available: async () => "defer", ready: async () => "defer", preparing: async () => {}, applying: async () => {}, error: async () => {}, outcome: async () => {}, upToDate: async () => {}},
    };
    const controller = new UpdateController(port); await controller.start(); await controller.check(true);
    const unsubscribe = await connectUpdateController(dashboard, controller);
    const banner = dashboard.getByRole("status", {name: "Mission Control update"});
    const capture = async (stage: string) => {
      if (process.env.MC_E2E_EVIDENCE !== "1") return;
      const directory = join(process.cwd(), "e2e/.artifacts/binary-update-rename"); await mkdir(directory, {recursive: true});
      await dashboard.screenshot({path: join(directory, `${kind}-${stage}.png`), fullPage: true});
    };
    try {
      // 1.2.5 has no ready manifest yet, so it is still publishing, and nothing newer than the
      // installed 1.2.4 can be installed: up to date, naming 1.2.5, rather than a blocked offer.
      await dashboard.getByRole("button", {name: "Settings"}).click();
      await dashboard.getByRole("tab", {name: "Setup"}).click();
      const updates = dashboard.getByRole("region", {name: "Application updates"});
      await expect(updates).toContainText("You are running the newest signed release. 1.2.4");
      await expect(updates).toContainText("Mission Control 1.2.5 is still being built and signed.");
      await expect(banner).toHaveCount(0);
      expect(handoffs).toBe(0); expect(quits).toBe(0);
      await capture("pending");
      published = true;
      await updates.getByRole("button", {name: "Check for updates"}).click();
      await banner.getByRole("button", {name: "Update Now"}).click();
      await expect(banner).toContainText("Agent Mission Control.app");
      await expect(banner).toContainText("1.2.5 is ready to install");
      await capture("ready");
      await banner.getByRole("button", {name: "Install and restart"}).click();
      await expect(banner).toContainText("Installing Mission Control 1.2.5");
      expect(handoffs).toBe(1); expect(quits).toBe(1);
      await capture("handed-off");
    } finally {unsubscribe(); controller.stop();}
  });
}

for (const channel of ["stable", "alpha"] as const) {
  test(`${channel} discovery withholds a complete legacy layout and offers a later renamed publication`, async ({dashboard, daemon}) => {
    const legacy = binaryOffer("b".repeat(40), channel, "1.2.4");
    delete legacy.manifest.appBundleName;
    const supported = binaryOffer("c".repeat(40), channel, "1.2.5");
    for (const [index, offer] of [legacy, supported].entries()) {
      offer.manifest.assets = offer.manifest.assets.map((asset, offset) => ({...asset, id: String(100 + index * 10 + offset)}));
    }
    const inventory = [legacy];
    let head = legacy.manifest.commit, preparations = 0;
    const queries: string[] = [];
    const release = (offer: typeof legacy, index: number) => ({id: index + 1,
      tag_name: channel === "alpha" ? `alpha-${offer.manifest.commit}` : offer.manifest.releaseTag,
      name: offer.manifest.version, body: "Fixture publication", published_at: "2026-10-25T00:00:00Z", draft: false, prerelease: channel === "alpha"});
    const run: GhRunner = async args => {
      const path = args[3]!.replace("repos/teamupstart/mission-control/", ""); queries.push(path);
      const reply = (value: unknown) => ({code: 0, stdout: JSON.stringify(value), stderr: ""});
      if (path === "releases?per_page=30&page=1") return reply(inventory.map(release));
      for (const [index, offer] of inventory.entries()) {
        const record = release(offer, index), text = JSON.stringify(offer.manifest);
        if (path === `releases/tags/${record.tag_name}`) return reply(record);
        if (path === `releases/${record.id}/assets?per_page=30&page=1`) return reply([
          {id: index + 10, name: "mission-control-manifest.json", state: "uploaded", size: Buffer.byteLength(text)},
          ...offer.manifest.assets.map(asset => ({id: Number(asset.id), name: asset.name, size: asset.bytes, state: "uploaded"})),
        ]);
        if (path === `releases/assets/${index + 10}`) return {code: 0, stdout: text, stderr: ""};
        if (path === `commits/${record.tag_name}`) return reply({sha: offer.manifest.commit});
      }
      throw new Error(`Unexpected fixture request: ${path}`);
    };
    const receipt = binaryReceipt(binaryOffer("a".repeat(40), channel, "1.2.3"), {
      schema: 1, repo: "teamupstart/mission-control", appPath: "/Users/Fixture/Applications/Agent Mission Control.app",
      sourceClone: "/missing", installedVersion: "1.2.3", releaseTag: "v1.2.3", installedAt: "2026-10-25T00:00:00.000Z",
    });
    const port: UpdaterPort = {
      packaged: true, arch: "arm64", currentVersion: () => "1.2.3", currentCommit: () => "a".repeat(40),
      readSnoozes: () => ({}), writeSnoozes: () => {},
      readAlpha: () => channel === "alpha", writeAlpha: () => {}, installSnapshot: () => ({receipt, problem: null}),
      latestRelease: () => channel === "stable" ? latestStableBinary(run, "1.2.3") : Promise.resolve(null),
      latestMainCommit: async () => ({sha: head, message: "Fixture main", committedAt: "2026-10-25T00:00:00Z"}),
      binaryForCommit: commit => binaryForCommit(run, commit),
      stage: async request => {
        expect(request.offer.manifest.appBundleName).toBe("Agent Mission Control.app");
        expect(request.offer.manifest.commit).toBe(supported.manifest.commit);
        preparations++; return binaryStaged(request, join(daemon.home, "candidate.app"));
      },
      stagedBundleIdentity: () => ({version: "1.2.5", revision: "staged-1", commit: supported.manifest.commit}),
      launchPreflight: async () => {}, helperSource: () => "", stateDirectory: () => daemon.home,
      handoff: async () => {throw new Error("No install is requested by this fixture");}, requestQuit: () => {throw new Error("No shutdown is expected");},
      readOutcome: () => null, clearOutcome: () => false, now: Date.now, random: () => 0, log: () => {},
      dialogs: {available: async () => "defer", ready: async () => "defer", preparing: async () => {}, applying: async () => {}, error: async () => {}, outcome: async () => {}, upToDate: async () => {}},
    };
    const controller = new UpdateController(port); await controller.start(); await controller.check(true);
    const unsubscribe = await connectUpdateController(dashboard, controller);
    const banner = dashboard.getByRole("status", {name: "Mission Control update"});
    try {
      await expect(banner).toContainText(channel === "stable" ? "1.2.4" : "alpha bbbbbbb");
      await expect(banner).toContainText("pending or unavailable");
      await expect(banner.getByRole("button", {name: "Update Now"})).toBeDisabled();
      await expect(banner.getByRole("button", {name: "Check again"})).toBeEnabled();
      expect(await controller.apply()).toBe(false); expect(preparations).toBe(0);
      if (process.env.MC_E2E_EVIDENCE === "1") {
        const directory = join(process.cwd(), "e2e/.artifacts/binary-update-legacy-layout"); await mkdir(directory, {recursive: true});
        await dashboard.screenshot({path: join(directory, `${channel}-unavailable.png`), fullPage: true});
      }
      // Add a new immutable publication; never rewrite the historical manifest.
      inventory.push(supported); head = supported.manifest.commit;
      await banner.getByRole("button", {name: "Check again"}).click();
      await expect(banner).toContainText(channel === "stable" ? "1.2.5" : "alpha ccccccc");
      await expect(banner.getByRole("button", {name: "Update Now"})).toBeEnabled();
      await banner.getByRole("button", {name: "Update Now"}).click();
      await expect(banner).toContainText("is ready to install"); expect(preparations).toBe(1);
      if (channel === "alpha") expect(queries.some(path => path.startsWith("releases?"))).toBe(false);
    } finally {unsubscribe(); controller.stop();}
  });
}

for (const [alpha, availability] of [
  [false, "missing"], [true, "missing"],
  [false, "unsupported-layout"], [true, "unsupported-layout"],
  [false, "blocked-descriptor"],
] as const) {
  const channel = alpha ? "alpha" : "stable";
  test(`${channel} ${availability} binaries stay quiet automatically but manual checks offer retry`, async ({ dashboard, daemon }) => {
    let ready = false;
    let now = Date.now();
    const port = createDefaultUpdaterPort({
      packaged: true, arch: "arm64", currentVersion: () => "1.2.3", currentCommit: () => "a".repeat(40),
      stateDirectory: daemon.home, helperSource: "", requestQuit: () => {},
      installSnapshot: () => ({ receipt: { schema: 1, repo: "teamupstart/mission-control", sourceClone: daemon.home,
        appPath: join(daemon.home, "fixture.app"), installedVersion: "1.2.3", releaseTag: "v1.2.3", installedAt: "2026-10-31T00:00:00Z" }, problem: null }),
      dialogs: { available: async () => "defer", ready: async () => "defer", error: async () => {},
        upToDate: async () => {}, preparing: async () => {}, applying: async () => {}, outcome: async () => {} },
    });
    // Real controller and dashboard; only the clock and release transport are scripted.
    // No download, installation, or real agent is launched by this availability test.
    port.now = () => now;
    port.readAlpha = () => alpha;
    port.readOutcome = () => null;
    port.migrationStatus = () => undefined;
    const discoveredOffer = (channel: "stable" | "alpha", commit = "b".repeat(40)) => {
      if (!ready && availability === "missing") return undefined;
      const offer = binaryOffer(commit, channel);
      if (!ready && availability === "unsupported-layout") delete offer.manifest.appBundleName;
      return offer;
    };
    port.latestRelease = async () => ({ tagName: "v1.2.4", name: "1.2.4", body: "A quieter update experience.",
      publishedAt: "2026-10-31T00:00:00Z", isDraft: false, isPrerelease: false, binary: discoveredOffer("stable"),
      unavailable: !ready && availability === "blocked-descriptor" ? "The signed binary is pending or unavailable. Check again later." : undefined });
    port.latestMainCommit = async () => ({ sha: "b".repeat(40), message: "A quieter update experience.", committedAt: "2026-10-31T00:00:00Z" });
    port.binaryForCommit = async commit => discoveredOffer("alpha", commit) ?? null;
    // Scripted like the rest of the transport, so no real GitHub request is made. The fixture's
    // installed commit is not a real one, which the canonical repository answers with a 404, and
    // an installation that cannot be verified keeps the blocked offer this matrix is about. The
    // verified still-publishing case is covered by alpha-pending-build.spec.ts.
    port.latestReadyAlpha = async () => ({ result: "unverified" });
    const controller = new UpdateController(port);
    const banner = dashboard.getByRole("status", { name: "Mission Control update" });
    const capture = async (name: string) => {
      if (process.env.MC_E2E_EVIDENCE !== "1") return;
      const dir = join(process.cwd(), "e2e/.artifacts/update-availability");
      await mkdir(dir, { recursive: true });
      await dashboard.mouse.move(1, 1);
      await expect(dashboard.locator(".tooltip")).toHaveCount(0);
      await dashboard.screenshot({ path: join(dir, `${channel}-${availability}-${name}.png`), fullPage: true });
    };
    let disconnect = () => {};
    try {
      await controller.start();
      disconnect = await connectUpdateController(dashboard, controller);
      await controller.check(false);
      await dashboard.reload();
      await expect(dashboard.getByRole("button", { name: "Settings" })).toBeVisible();
      await expect(banner).toHaveCount(0);
      await expect(dashboard.getByRole("dialog", { name: "Mission Control update" })).toHaveCount(0);
      await capture("automatic-pending-hidden");

      ready = true;
      now += alpha ? ALPHA_RECHECK_MS : 6 * 60 * 60 * 1000;
      controller.onActivate();
      await expect(banner.getByRole("button", { name: "Update Now" })).toBeEnabled();
      await capture("automatic-ready");

      ready = false;
      await waitForDashboardReady(dashboard);
      await dashboard.getByRole("button", { name: "Settings" }).click();
      await dashboard.getByRole("tab", { name: "Setup" }).click();
      await dashboard.getByRole("region", { name: "Application updates" }).getByRole("button", { name: "Check for updates" }).click();
      await expect(banner).toContainText("pending or unavailable");
      await expect(banner.getByRole("button", { name: "Update Now" })).toBeDisabled();
      await expect(banner.getByRole("button", { name: "Check again" })).toBeEnabled();
      await capture("manual-pending-retry");
      ready = true;
      await banner.getByRole("button", { name: "Check again" }).click();
      await expect(banner.getByRole("button", { name: "Update Now" })).toBeEnabled();
      await expect(banner.getByRole("button", { name: "Check again" })).toHaveCount(0);
    } finally {
      disconnect();
      controller.stop();
    }
  });
}
