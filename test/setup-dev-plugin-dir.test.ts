// `MISSION_MOD_PLUGIN_DIR`, which `npm run dev:headless-mode` sets: the mod step and doctor check the
// folder Claude loads with `--plugin-dir` and install nothing. No `claude`, daemon or state home is touched.
import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { checkDevPlugin, runChecks } from "../src/cli/setup-steps/checks.ts";
import { resolveDeps } from "../src/cli/setup-steps/context.ts";
import { run as runModStep } from "../src/cli/setup-steps/mod.ts";
import { createFakeClaude, createFakeDaemon } from "./helpers/home-dispatch-fakes.ts";
import { tempDir } from "./temp-root.mjs";

/** A plugin folder shaped like `npm run build:modv2`'s output. */
function writePlugin(root: string, modules: unknown): void {
  mkdirSync(join(root, ".claude-plugin"), { recursive: true });
  mkdirSync(join(root, "hooks"), { recursive: true });
  writeFileSync(join(root, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "mission-controller" }));
  writeFileSync(join(root, "hooks", "hooks.json"), JSON.stringify({ modules }));
  writeFileSync(join(root, "hooks", "register.js"), "export function register() {}\n");
}

test("MISSION_MOD_PLUGIN_DIR becomes devPluginDir, and an empty value does not", () => {
  assert.equal(resolveDeps({ env: { MISSION_MOD_PLUGIN_DIR: " /p " } }).devPluginDir, "/p");
  assert.equal("devPluginDir" in resolveDeps({ env: { MISSION_MOD_PLUGIN_DIR: "  " } }), false);
  assert.equal("devPluginDir" in resolveDeps({ env: {} }), false);
});

test("a built plugin folder passes mod-dev, and each way it can be broken fails it with the build fix", async () => {
  const root = tempDir("dev-plugin-");
  writePlugin(root, ["./register.js"]);
  const ok = await checkDevPlugin(root);
  assert.equal(ok.status, "ok");
  assert.match(ok.message, /--plugin-dir/);

  for (const modules of [[], "register.js", [""], ["./missing.js"]]) {
    writePlugin(root, modules);
    const bad = await checkDevPlugin(root);
    assert.equal(bad.status, "fail", JSON.stringify(modules));
    assert.match(bad.fix ?? "", /build:modv2/);
  }
  assert.equal((await checkDevPlugin(join(root, "absent"))).status, "fail");
});

test("a hooks module that does not export register fails mod-dev, because Claude requires it", async () => {
  const root = tempDir("dev-plugin-register-");
  writePlugin(root, ["./register.js"]);
  const commented = [
    "// export function register() {}\n",
    "/* export { register }; */\n",
    "const a = 1; // export const register = () => {};\n",
    "/*\n export function register() {}\n*/ export { other };\n",
  ];
  for (const source of ["", "const register = 1;\n", "export { register as other };\n", "export default function register() {}\n", ...commented]) {
    writeFileSync(join(root, "hooks", "register.js"), source);
    const bad = await checkDevPlugin(root);
    assert.equal(bad.status, "fail", JSON.stringify(source));
    assert.match(bad.message, /does not export register/);
  }
  // What the bundler writes, and the other spellings of a named export.
  for (const source of ["function a(){}export{a as register}", "var register=()=>{};export{register}", "export async function register() {}", "export const register = () => {};",
    // A URL's // is not a comment, so the export after it on the same line still counts.
    'var u="http://x";export{u as other,register}', "/* c */ export function register() {} // done\n"]) {
    writeFileSync(join(root, "hooks", "register.js"), source);
    assert.equal((await checkDevPlugin(root)).status, "ok", source);
  }
});

test("the mod step checks the folder and never looks for claude or installs", async () => {
  const root = tempDir("dev-plugin-step-");
  writePlugin(root, ["./register.js"]);
  // An empty PATH and home: reaching `findClaude` or the marketplace would fail, so ok proves neither ran.
  const env = { MISSION_MOD_PLUGIN_DIR: root, PATH: "" };
  const ok = await runModStep({ deps: { env, home: root, stateDir: join(root, "state") } } as never);
  assert.equal(ok.status, "ok");

  const missing = await runModStep({ deps: { env: { ...env, MISSION_MOD_PLUGIN_DIR: join(root, "absent") }, home: root, stateDir: join(root, "state") } } as never);
  assert.equal(missing.status, "failed");
  assert.match(missing.message, /no built mod at/);
});

test("doctor with a plugin dir swaps the installed-mod checks for mod-dev and keeps the rest", async () => {
  const root = tempDir("dev-plugin-doctor-");
  const state = join(root, "state");
  const plugin = join(root, "plugin");
  mkdirSync(state, { recursive: true });
  writePlugin(plugin, ["./register.js"]);
  const claude = createFakeClaude({});
  const daemon = createFakeDaemon({});
  const { port } = await daemon.listen();
  const env = { HOME: root, PATH: "", MISSION_HOME: state, MISSION_PORT: String(port), MISSION_CLAUDE_BIN: claude.path, MISSION_API_TOKEN: "fake-token" };
  try {
    const dev = await runChecks(resolveDeps({ env: { ...env, MISSION_MOD_PLUGIN_DIR: plugin }, stateDir: state, home: root }));
    assert.deepEqual(dev.map((c) => c.name), [
      "claude", "daemon", "flag", "token",
      "mods-version", "mods-user-switch", "mods-managed-policy", "mods-sideload-policy", "mods-stale-env", "mods-traffic",
      "mod-dev", "keys", "run-permission", "retro-skill", "foreman-launch-agent",
    ]);
    assert.equal(dev.find((c) => c.name === "mod-dev")?.status, "ok");
    assert.equal(dev.find((c) => c.name === "daemon")?.status, "ok");
    const mutating = claude.invocations().filter((i) => i.argv[0] === "plugin" && ["install", "uninstall", "marketplace"].includes(i.argv[1] ?? ""));
    assert.deepEqual(mutating, [], "doctor installs nothing");
    assert.equal(claude.invocations().some((i) => i.argv[0] === "plugin" && i.argv[1] === "list"), false, "nothing is listed for a row that is dropped");

    // A missing build fails mod-dev alone, and a normal run has the installed-mod checks instead.
    rmSync(plugin, { recursive: true, force: true });
    const broken = await runChecks(resolveDeps({ env: { ...env, MISSION_MOD_PLUGIN_DIR: plugin }, stateDir: state, home: root }));
    assert.deepEqual(broken.filter((c) => c.status === "fail").map((c) => c.name), ["mod-dev"]);
    const normal = (await runChecks(resolveDeps({ env, stateDir: state, home: root }))).map((c) => c.name);
    assert.ok(normal.includes("mod-enabled") && normal.includes("mod-calls"));
    assert.equal(normal.includes("mod-dev"), false);
  } finally {
    await daemon.close();
    claude.cleanup();
  }
});
