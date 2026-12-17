import assert from "node:assert/strict";
import { chmod, copyFile, mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { readFactoryApiKey } from "../src/server/factory-droid/credentials.ts";
import { runFactoryStartupCheck } from "../src/server/factory-droid/startup.ts";
import { tempDir } from "./temp-root.mjs";

const syntheticKey = "factory-offline-fixture-not-a-credential";

async function fixture(mode: string) {
  const root = tempDir("factory-sdk-");
  const cwd = join(root, mode);
  const home = join(root, "droid-home");
  await Promise.all([mkdir(cwd), mkdir(home, { mode: 0o700 })]);
  const keyPath = join(root, "FACTORY_API_KEY");
  const droid = join(root, "droid.mjs");
  await copyFile(new URL("./fixtures/fake-factory-droid.mjs", import.meta.url), droid);
  await chmod(droid, 0o700);
  await writeFile(keyPath, syntheticKey, { mode: 0o600 });
  return { enabled: true, stateDir: root, home, cwd, binary: droid, keyPath };
}

test("the startup check scopes the credential and reaps Droid after opening and resuming", async () => {
  const options = await fixture("success");
  await runFactoryStartupCheck(options);
  const receipt = (await readFile(join(options.cwd, "droid.pid"), "utf8")).trim();
  assert.match(receipt, /^\d+\nclosed\n\d+\nclosed$/);
  const [opened, , resumed] = receipt.split("\n");
  assert.notEqual(opened, resumed);
  for (const pid of [opened, resumed]) assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
  assert.notEqual(process.env.FACTORY_API_KEY, syntheticKey);
});

test("missing prerequisites and a disabled preview never start the binary", async () => {
  const options = await fixture("success");
  await assert.rejects(runFactoryStartupCheck({ ...options, enabled: false }), { code: "disabled" });
  await assert.rejects(runFactoryStartupCheck({ ...options, binary: join(options.cwd, "missing") }), { code: "missing-cli" });
  await chmod(options.keyPath, 0o644);
  await assert.rejects(runFactoryStartupCheck(options), { code: "missing-key" });
  await assert.rejects(readFile(join(options.cwd, "droid.pid")), { code: "ENOENT" });
});

test("credential lookup refuses symlinks and blanks", async () => {
  const options = await fixture("success");
  assert.equal(await readFactoryApiKey(options.stateDir), syntheticKey);
  const target = join(options.stateDir, "droid-key");
  await rename(options.keyPath, target);
  await symlink(target, options.keyPath);
  assert.equal(await readFactoryApiKey(options.stateDir), null);
  await unlink(options.keyPath);
  await writeFile(options.keyPath, "   \n", { mode: 0o600 });
  assert.equal(await readFactoryApiKey(options.stateDir), null);
});

for (const mode of ["rejected", "timeout"]) {
  test(`Droid ${mode} startup returns a fixed diagnostic and reaps the child`, async () => {
    const options = await fixture(mode);
    await assert.rejects(runFactoryStartupCheck(options), (error: Error & { code?: string }) => {
      assert.equal(error.code, mode === "rejected" ? "authentication" : "startup");
      if (mode === "rejected") assert.match(error.message, /Check the API key/);
      assert.doesNotMatch(error.message, /factory-offline-fixture/);
      assert.equal(error.cause, undefined);
      return true;
    });
    const pid = Number((await readFile(join(options.cwd, "droid.pid"), "utf8")).trim());
    assert.ok(pid > 1);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
}
