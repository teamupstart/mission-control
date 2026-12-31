import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { assertElectronGuiLaunchAllowed, electronGuiCommand } from "./helpers/electron-gui.ts";
import { tempDir } from "./temp-root.mjs";

const require = createRequire(import.meta.url);
const TIMEOUT_MS = 120_000;

interface DesktopPreloadResult {
  isDesktop: boolean;
  hasDesktopClass: boolean;
  capability: string | null;
  windowBackground: string | null;
  preloadError: string | null;
  authorization: {
    withoutClick: boolean;
    reclaimedCapability: string | null;
    syntheticClick: boolean;
    wrongCapability: boolean;
    duringClick: boolean;
    afterClick: boolean;
  };
  keyboardAuthorization: Record<string, boolean>;
  pluginApproval: Record<string, boolean>;
  pluginApprovals: unknown[];
}

test("the sandboxed preload identifies the desktop shell before the dashboard paints", () => {
  assertElectronGuiLaunchAllowed();
  const electron = require("electron") as string;
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = tempDir("mission-desktop-preload-");
  const profile = tempDir("mission-desktop-preload-profile-");
  const preload = join(dir, "preload.cjs");
  const page = join(dir, "page.html");
  try {
    execFileSync(
      join(root, "node_modules", ".bin", "esbuild"),
      [
        join(root, "src", "preload", "index.ts"),
        "--bundle",
        "--platform=node",
        "--format=cjs",
        "--target=node22",
        "--external:electron",
        `--outfile=${preload}`,
      ],
      { encoding: "utf8", timeout: TIMEOUT_MS },
    );
    writeFileSync(
      page,
      "<!doctype html><script>" +
        "if(window.missionDesktop?.isDesktop)document.documentElement.classList.add('is-desktop')" +
        "</script>",
    );

    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const output = execFileSync(
      ...electronGuiCommand(electron, [
        ...(process.platform === "linux" ? ["--no-sandbox"] : []),
        `--user-data-dir=${profile}`,
        fileURLToPath(new URL("fixtures/desktop-preload-browser.cjs", import.meta.url)),
        preload,
        page,
      ]),
      { encoding: "utf8", env, timeout: TIMEOUT_MS },
    );
    const result = JSON.parse(output.trim()) as DesktopPreloadResult;

    assert.equal(
      result.preloadError,
      null,
      `the sandboxed preload failed before it could expose the desktop bridge: ${result.preloadError}`,
    );
    assert.equal(result.isDesktop, true, "the renderer cannot distinguish Electron from a browser");
    assert.equal(
      result.hasDesktopClass,
      true,
      "the desktop-only traffic-light inset will not be applied",
    );
    assert.equal(
      result.windowBackground,
      "#f5f7fa",
      "the preload does not expose setWindowBackground, so a light skin opens on a dark frame",
    );
    assert.match(
      result.capability ?? "",
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      "the preload lost the private product-report capability while entering its sandbox",
    );
    assert.deepEqual(result.authorization, {
      withoutClick: false,
      reclaimedCapability: null,
      syntheticClick: false,
      wrongCapability: false,
      duringClick: true,
      afterClick: false,
    }, "only a trusted click in progress with the private capability can arm a report");
    assert.deepEqual(result.keyboardAuthorization, {
      synthetic: false,
      syntheticWrongCapability: false,
      plain: false,
      plainWrongCapability: false,
      plainAfter: false,
      other: false,
      otherWrongCapability: false,
      otherAfter: false,
      repeat: false,
      repeatWrongCapability: false,
      repeatAfter: false,
      meta: true,
      metaWrongCapability: false,
      metaAfter: false,
      control: true,
      controlWrongCapability: false,
      controlAfter: false,
    }, "only a trusted Cmd/Ctrl+Enter in progress with the private capability can arm a report");
    assert.deepEqual(result.pluginApproval, {
      withoutClick: false,
      syntheticClick: false,
      wrongCapability: false,
      duringClick: true,
      afterClick: false,
      frameClick: false,
      shortcut: false,
    }, "only a real click on the dashboard itself can approve a plugin");
    assert.deepEqual(result.pluginApprovals, [
      { requestId: "11111111-2222-4333-8444-555555555555", pluginId: "0123456789abcdef", fingerprint: "a".repeat(64) },
    ], "the shell is told once, for exactly one plugin and one copy");
  } finally {
    rmSync(dir, { force: true, recursive: true });
    rmSync(profile, { force: true, recursive: true });
  }
});
