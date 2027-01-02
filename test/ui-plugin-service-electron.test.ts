// Approving with the background service: a real click in the desktop app against a daemon that was
// started separately, as launchd starts it, with voice off and on. The service's check of the app is macOS
// only, so this runs on a Mac and is skipped elsewhere. What a ticket covers is in
// desktop-link.test.ts.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import { assertElectronGuiLaunchAllowed, electronGuiCommand } from "./helpers/electron-gui.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { tempDir } from "./temp-root.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const fixture = (name: string) => fileURLToPath(new URL(`fixtures/${name}`, import.meta.url));
const AGENT_HEADER = "x-harness-token";

for (const voice of [false, true]) test(`a click in the desktop app approves a plugin, and loads its changes, with the background service and voice ${voice ? "on" : "off"}`, {
  skip: process.platform !== "darwin", timeout: 180_000,
}, async (t) => {
  assertElectronGuiLaunchAllowed();
  ensureNativeStateLockAddon();
  const home = tempDir("ui-plugin-service-");
  const state = join(home, "state");
  const web = join(home, "web");
  const out = join(home, "bundles");
  for (const folder of [state, web]) mkdirSync(folder, { recursive: true });
  const shared = { bundle: true, tsconfig: join(root, "tsconfig.json"), logLevel: "error" } as const;
  const electronMain = { ...shared, platform: "node", format: "cjs", external: ["electron"] as string[] } as const;
  await Promise.all([
    build({ ...electronMain, outfile: join(out, "main.cjs"), stdin: { resolveDir: root, loader: "ts", contents:
      ["session-control-authorization", "dashboard-click-ipc", "desktop-link"].map((name) => `export * from "./src/main/${name}.ts";`).join("") } }),
    build({ ...electronMain, outfile: join(out, "preload.cjs"), entryPoints: [join(root, "src/preload/index.ts")] }),
    build({ ...shared, outfile: join(web, "assets/panel.js"), entryPoints: [fixture("plugin-service-panel.tsx")], format: "esm", jsx: "automatic", define: { "process.env.NODE_ENV": '"production"' } }),
  ]);
  writeFileSync(join(web, "index.html"), '<!doctype html><title>Plugins</title><body><div id="root"></div><script type="module" src="/assets/panel.js"></script>');
  const key = join(home, "app-key");
  writeFileSync(key, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const folder = writePluginFolder(join(home, "acme-board"));

  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
  });
  const electron = createRequire(import.meta.url)("electron") as string;
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(MISSION_|FLEET_|HARNESS_|ELECTRON_|NODE_)/.test(name)));
  const env = { ...inherited, HOME: home, MISSION_HOME: state, MISSION_PORT: String(port) };
  const nothing = "/usr/bin/false";
  // The same program and marker as `scripts/launchd-service.mjs` gives the daemon's job. There is no
  // app folder, so the daemon manages no job of this login.
  const service = spawn(electron, ["--import", "tsx", join(root, "src/server/index.ts")], { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: {
    ...env, ELECTRON_RUN_AS_NODE: "1", MISSION_BACKGROUND_SERVICE: "1", MISSION_APP_EXECUTABLE: electron, MISSION_WEB_DIR: web,
    MISSION_LAUNCHCTL_BIN: nothing, CODEX_HOME: join(home, ".codex"), MISSION_WORKSPACE_DIRS: join(home, "workspace"), MISSION_POLL_MS: "0", MISSION_WORKTREE_SWEEP_MS: "0",
    MISSION_CLAUDE_BIN: nothing, MISSION_CODEX_BIN: nothing, MISSION_PI_BIN: nothing, MISSION_GH_BIN: nothing, MISSION_KEEP_AWAKE_BIN: nothing, MISSION_CONDUCTOR_BIN: nothing,
    AI_CONDUCTOR_REGISTRY: join(home, "registry.json"), MISSION_PRODUCT_ISSUES_REPO: "example/plugin-service-test", ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "",
  } });
  let log = "";
  for (const stream of [service.stdout, service.stderr]) stream.on("data", (chunk: Buffer) => { log += chunk.toString(); });
  const exited = new Promise<void>((resolve) => service.once("exit", () => resolve()));
  t.after(async () => { service.kill("SIGTERM"); await exited; });

  const origin = `http://127.0.0.1:${port}`;
  const settled = async (what: string, check: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 300; i += 1) {
      assert.equal(service.exitCode, null, log);
      if (await check()) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(`Timed out waiting until ${what}\n${log}`);
  };
  await settled("the service answers", () => fetch(`${origin}/api/health`).then((reply) => reply.ok, () => false));
  const link = join(state, `desktop-link-${port}.json`);
  assert.equal(existsSync(link), false, "nothing is published while plugins are off");
  const sent = (method: string, path: string, body: unknown, headers = {}) =>
    fetch(`${origin}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const voiceFile = join(state, `desktop-voice-${port}.json`);
  for (const [id, enabled] of [["voice", voice], ["plugins", true]]) assert.ok((await sent("PUT", "/api/feature-flags", { kind: "flag", id, enabled })).ok);
  await settled(`voice's own address is ${voice ? "there" : "gone"}`, () => existsSync(voiceFile) === voice);
  await settled("the address is published", () => existsSync(link));
  const added = await sent("POST", "/mcp/plugins", { path: folder }, { [AGENT_HEADER]: readFileSync(join(state, "token"), "utf8").trim() });
  assert.ok(added.ok, await added.text());

  const { stdout } = await promisify(execFile)(...electronGuiCommand(electron, [`--user-data-dir=${join(home, "profile")}`, fixture("plugin-service-app.cjs"), JSON.stringify({
    main: join(out, "main.cjs"), preload: join(out, "preload.cjs"), origin, key, edit: join(folder, PLUGIN_SECTION, "board.html"), shot: process.env.PLUGIN_SERVICE_SHOT,
  })]), { encoding: "utf8", env, timeout: 90_000 }).catch((error: Error) => { throw new Error(`${error.message}\n${log}`); });
  const results = JSON.parse(stdout.trim().split("\n").at(-1)!) as {
    approval: string; waiting: string; scripted: string; afterScript: unknown; approved: string; loaded: { files: number; previous: string };
  };
  assert.equal(results.approval, "service");
  assert.equal(results.scripted, "The desktop app could not confirm your click. Try again.");
  assert.equal(results.afterScript, null);
  assert.equal(results.approved, results.waiting);
  assert.deepEqual(results.loaded, { files: 4, previous: results.approved });
  assert.equal(existsSync(voiceFile), voice, "approving changed nothing about voice");
});
