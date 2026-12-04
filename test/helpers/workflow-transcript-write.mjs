// Preloaded only in the real proof worker selected by the refinement fixture.
import assert from "node:assert/strict";
import fs from "node:fs";
import childProcess from "node:child_process";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { parentPort, workerData } from "node:worker_threads";

const { activity, path, counter, addon } = workerData.fixture;
const initial = workerData.operation === "initial";
const target = fs.statSync(path, { bigint: true });
const counts = new Int32Array(counter);
let armed = initial;
const require = createRequire(import.meta.url);
require(addon);
const native = require.cache[addon];
native.exports = Object.create(native.exports, { cloneFileView: { value: () => false } });
if (workerData.fixture.limited && workerData.watchId !== undefined) {
  const addWatch = native.exports.watchCheckoutPath;
  let registrations = 0;
  Object.defineProperty(native.exports, "watchCheckoutPath", { value: (...args) => {
    if (registrations++ === 1) {
      Atomics.add(counts, 1, 1);
      throw Object.assign(new Error("fixture watch capacity exhausted"), { code: "EWATCH" });
    }
    return addWatch(...args);
  } });
}
// Produce a real directory notification after Git returned the old inventory,
// while the comparison worker still has its per-path stats ahead of it.
if (workerData.fixture.inventoryPass) {
  const run = childProcess.execFileSync;
  childProcess.execFileSync = (command, args, options) => {
    const result = run(command, args, options);
    if (args.includes("ls-files") && args.includes("--stage")) {
      const directory = workerData.checkout + "/unlisted/nested/";
      if (workerData.fixture.inventoryPass === 1) fs.writeFileSync(directory + "rotated.log", "ignored", { flag: "wx" });
      else if (activity.startsWith("new material")) fs.writeFileSync(directory + "material.txt", "persistent", { flag: "wx" });
      else fs.renameSync(directory + "rotated.log", directory + "evidence.log");
      Atomics.add(counts, 2, 1);
    }
    return result;
  };
}
const copy = fs.copyFileSync;
fs.copyFileSync = (src, dest, mode) => {
  if (mode === fs.constants.COPYFILE_FICLONE_FORCE) {
    Atomics.add(counts, 0, 1);
    throw Object.assign(new Error("fixture has no reflinks"), { code: "ENOTSUP" });
  }
  return copy(src, dest, mode);
};
if (!initial) {
  const post = parentPort.postMessage.bind(parentPort);
  parentPort.postMessage = (message, ...args) => {
    if (message.handoff && message.accepting) {
      fs.appendFileSync(path, '{"type":"progress","text":"Seal progress at handoff"}\n');
      armed = true;
    }
    return post(message, ...args);
  };
}
// The worker has returned from its last transcript observation when it stats
// this tracked file with acceptance armed. Write after the real stat returns.
const closingFallback = workerData.fixture.closingFallback;
const closingScan = closingFallback || activity.includes("closing checkout scan");
if (closingFallback) armed = true;
if (closingScan) {
  const stat = fs.lstatSync;
  fs.lstatSync = (file, options) => {
    const observed = stat(file, options);
    if (armed && file === workerData.checkout + "/keep.txt") {
      armed = false;
      Atomics.add(counts, closingFallback ? 2 : 1, 1);
      if (activity.startsWith("tracked edit")) fs.writeFileSync(file, "edit\n");
      else {
        if (activity.startsWith("rewrite")) {
          const writer = fs.openSync(path, "r+");
          try { fs.writeSync(writer, Buffer.from("Modified result"), 0, 15, workerData.fixture.textOffset); }
          finally { fs.closeSync(writer); }
        }
        fs.appendFileSync(path, '{"type":"progress","text":"Seal progress during closing scan"}\n');
      }
    }
    return observed;
  };
}
const read = fs.readSync;
fs.readSync = (fd, buffer, bufferOffset, length, pos) => {
  const bytes = read(fd, buffer, bufferOffset, length, pos);
  if (armed && !closingScan && pos === (initial ? 65536 : 0) && bytes > 0) {
    const file = fs.fstatSync(fd, { bigint: true });
    if (file.dev === target.dev && file.ino === target.ino) {
      assert.ok(pos + bytes < Number(target.size), "write must occur between bounded reads");
      armed = initial && activity === "append during initial multi-read proof";
      Atomics.add(counts, 1, 1);
      if (activity.includes("rewrite")) {
        if (activity.includes("ahead of")) assert.ok(workerData.fixture.textOffset > pos + bytes);
        else assert.ok(workerData.fixture.textOffset + 15 <= pos + bytes);
        const writer = fs.openSync(path, "r+");
        try { fs.writeSync(writer, Buffer.from("Modified result"), 0, 15, workerData.fixture.textOffset); }
        finally { fs.closeSync(writer); }
      }
      if (activity.includes("append") || !initial) fs.appendFileSync(path, '{"type":"progress","text":"Seal progress between reads"}\n');
    }
  }
  return bytes;
};
syncBuiltinESMExports();
