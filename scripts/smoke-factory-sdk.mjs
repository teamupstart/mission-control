import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const key = "factory-offline-fixture-not-a-credential";
const probe = `
  import { pathToFileURL } from "node:url";
  const [bundle, stateDir, home, cwd, binary] = process.argv.slice(1);
  const { runFactoryStartupCheck } = await import(pathToFileURL(bundle).href);
  await runFactoryStartupCheck({ enabled: true, stateDir, home, cwd, binary });
  if (process.env.FACTORY_API_KEY !== undefined) throw new Error("key was installed in parent env");
  console.log(JSON.stringify({ node: process.versions.node, electron: process.versions.electron }));
`;

// The source test cannot catch unresolved bundle imports. Run the built bytes outside the
// checkout, or run the exact shipped bytes with the staged app's own Electron Node runtime.
export async function smokeFactorySdk(app) {
  const root = await mkdtemp(join(tmpdir(), "mc-factory-sdk-"));
  try {
    const cwd = join(root, "success");
    const home = join(root, "droid-home");
    await Promise.all([mkdir(cwd), mkdir(home, { mode: 0o700 })]);
    const droid = join(root, "droid.mjs");
    await copyFile(new URL("../test/fixtures/fake-factory-droid.mjs", import.meta.url), droid);
    await chmod(droid, 0o700);
    await writeFile(join(root, "FACTORY_API_KEY"), key, { mode: 0o600 });
    const bundle = app ? resolve(app, "Contents/Resources/app/dist/server/factory-sdk.mjs") : join(root, "factory-sdk.mjs");
    if (!app) await copyFile(new URL("../dist/server/factory-sdk.mjs", import.meta.url), bundle);
    const runtime = app ? resolve(app, "Contents/MacOS/Mission Control") : process.execPath;
    const child = spawnSync(runtime, ["--input-type=module", "-e", probe, bundle, root, home, cwd, droid], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, ...(app ? { ELECTRON_RUN_AS_NODE: "1" } : {}) },
      // Four serial RPCs at up to 10s each, plus cleanup of two Droid children.
      encoding: "utf8", timeout: 50_000, killSignal: "SIGKILL",
    });
    assert.ok(!child.stdout?.includes(key) && !child.stderr?.includes(key), "Droid credential escaped into output");
    assert.equal(child.status, 0, child.error?.message ?? child.stderr?.trim());
    const receipt = (await readFile(join(cwd, "droid.pid"), "utf8")).trim();
    assert.match(receipt, /^\d+\nclosed\n\d+\nclosed$/);
    const [opened, , resumed] = receipt.split("\n");
    assert.notEqual(opened, resumed);
    for (const pid of [opened, resumed]) assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
    const versions = JSON.parse(child.stdout);
    if (app) assert.ok(versions.electron, "the staged app must supply its own runtime");
    console.log(`[smoke] Factory Droid probe opened, closed, and resumed an offline session on ${process.platform}/${process.arch} (Node ${versions.node}${versions.electron ? `, Electron ${versions.electron}` : ""})`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await smokeFactorySdk(process.argv[2]);
}
