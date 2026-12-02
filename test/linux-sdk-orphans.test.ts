import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, chownSync, readFileSync, symlinkSync, writeFileSync, renameSync } from "node:fs";
import test, { type TestContext } from "node:test";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { verifiedIndependentFork } from "../src/server/discovery/linux-fork-record.ts";
import { independentLinuxOrphans } from "../src/server/discovery/process-origins.ts";
import { linuxSessionIdentity, processBirth, processGone } from "../src/server/util/process-birth.ts";

async function orphan(t: TestContext, detached: boolean, childLeadsSession = false) {
  // Capture the child's birth in its real launcher before orphaning it.
  const parent = spawn(process.execPath, ["-e", `
    process.stdin.once("data", () => {
      const child = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {stdio: "ignore", detached: ${childLeadsSession}});
      child.unref();
      const fs = require("node:fs");
      const stat = fs.readFileSync("/proc/" + child.pid + "/stat", "utf8");
      console.log(JSON.stringify({pid: child.pid, parentPid: process.pid,
        birth: fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() + "/" + stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19],
        namespace: fs.readlinkSync("/proc/self/ns/pid"), source: "fixture launcher fork receipt"}));
    });
  `], {detached, stdio: ["pipe", "pipe", "inherit"]});
  const closed = once(parent, "close");
  const reported = once(parent.stdout, "data");
  const session = linuxSessionIdentity(parent.pid!)!;
  assert.ok(session);
  parent.stdin.end("fork");
  const [data] = await reported;
  const receipt = JSON.parse(String(data)) as {pid: number; parentPid: number; birth: string; namespace: string; source: string};
  const pid = receipt.pid;
  assert.ok(pid > 1);
  const birth = processBirth(pid);
  const stop = () => { if (!processGone(pid, birth)) process.kill(pid, "SIGTERM"); };
  t.after(stop);
  assert.equal((await closed)[0], 0);
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
  return {receipt, parent: parent.pid!, session, birth, stop, row: {pid, ppid, startMs: Date.now(), startRaw: "",
    command: "", agent: null, agentNative: false, tty: null}};
}

test("Linux distinguishes two real PPID 1 orphans and leaves the independent service running after the SDK child exits",
  {skip: process.platform !== "linux"}, async t => {
    const sdk = await orphan(t, false);
    const service = await orphan(t, true);
    if (sdk.row.ppid !== 1 || service.row.ppid !== 1) {
      t.skip("the host runner adopted the fixture with a non-init subreaper");
      return;
    }
    const owner = {pid: sdk.parent, linuxSession: sdk.session, acquiredBy: 1};
    assert.deepEqual(await independentLinuxOrphans([sdk.row, service.row], owner), new Set([service.row.pid]));
    sdk.stop();
    await t.waitFor(() => assert.ok(processGone(sdk.row.pid, sdk.birth)));
    assert.equal(processBirth(service.row.pid), service.birth);
    assert.deepEqual(await independentLinuxOrphans([service.row], owner), new Set([service.row.pid]));
  });

test("a verified independent fork resolves a shared-session Linux orphan while a surviving session-leading SDK child stays held",
  {skip: process.platform !== "linux" || process.getuid?.() !== 0}, async t => {
    const sdk = await orphan(t, false, true);
    const service = await orphan(t, false);
    assert.equal(linuxSessionIdentity(sdk.row.pid)?.sid, sdk.row.pid);
    assert.equal(linuxSessionIdentity(service.row.pid)?.sid, sdk.session.sid);
    if (sdk.row.ppid !== 1 || service.row.ppid !== 1) {
      t.skip("the host runner adopted the fixture with a non-init subreaper");
      return;
    }
    const directory = tempDir("verified-forks-");
    const path = join(directory, service.row.pid + ".json");
    const owner = {pid: sdk.parent, linuxSession: sdk.session, acquiredBy: 1};
    const classify = (candidates = [sdk.row, service.row], retired: {pid: number; acquiredBy: number} = owner) => independentLinuxOrphans(candidates, retired,
      linuxSessionIdentity, async () => { throw new Error("this test has no journal evidence"); },
      (p, s, o) => verifiedIndependentFork(p, s, o, directory));
    assert.deepEqual(await classify(), new Set());
    // Publish each actual launcher's saved fork observation after both children are orphans.
    writeFileSync(join(directory, sdk.row.pid + ".json"), JSON.stringify(sdk.receipt));
    for (const mismatch of [{birth: service.birth + "0"}, {pid: sdk.row.pid}, {parentPid: owner.pid}, {namespace: "different"}]) {
      writeFileSync(path, JSON.stringify({...service.receipt, ...mismatch}));
      assert.deepEqual(await classify(), new Set());
    }
    writeFileSync(path, JSON.stringify(service.receipt));
    chmodSync(path, 0o666);
    assert.deepEqual(await classify(), new Set());
    chmodSync(path, 0o644);
    chmodSync(directory, 0o777);
    assert.deepEqual(await classify(), new Set());
    chmodSync(directory, 0o755);
    // Identical contents and restrictive modes. Vary only one owner at a time.
    chownSync(path, 65534, 0);
    assert.deepEqual(await classify(), new Set(), "a non-root record cannot attest the fork");
    chownSync(path, 0, 0);
    assert.deepEqual(await classify(), new Set([service.row.pid]));
    chownSync(directory, 65534, 0);
    assert.deepEqual(await classify(), new Set(), "a non-root directory cannot supply the record");
    chownSync(directory, 0, 0);
    assert.deepEqual(await classify(), new Set([service.row.pid]));
    renameSync(path, path + ".source");
    symlinkSync(path + ".source", path);
    assert.deepEqual(await classify(), new Set());
    renameSync(path + ".source", path);
    assert.deepEqual(await classify(), new Set([service.row.pid]));
    assert.deepEqual(await classify([sdk.row, service.row], {pid: sdk.parent, acquiredBy: 1}), new Set([service.row.pid]));
    sdk.stop();
    await t.waitFor(() => assert.ok(processGone(sdk.row.pid, sdk.birth)));
    assert.equal(processBirth(service.row.pid), service.birth);
    assert.deepEqual(await classify([service.row]), new Set([service.row.pid]));
  });
