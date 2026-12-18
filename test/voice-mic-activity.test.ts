import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test from "node:test";
import { VoiceHardware } from "../src/main/voice-hardware.ts";
import { tempDir } from "./temp-root.mjs";

test("native CoreAudio process query", { skip: process.platform !== "darwin" }, async t => {
  const [major, minor] = execFileSync("sw_vers", ["-productVersion"], { encoding: "utf8" }).split(".").map(Number);
  if (major! < 14 || (major === 14 && minor! < 2)) return t.skip("Per-process input requires macOS 14.2");
  const dir = tempDir("voice-mic-activity-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const addon = join(dir, "mic-activity.node");
  execFileSync("xcrun", ["clang++", "-std=c++17", "-bundle", "-undefined", "dynamic_lookup",
    "-I", resolve(process.execPath, "../../include/node"), "native/mic-activity/activity.mm",
    "test/fixtures/mic-activity-properties.cc", "-o", addon]);
  const activity: { running(pid: number): boolean } = createRequire(import.meta.url)(addon);
  const listenerPid = process.pid + 11; // The listener in the fixture process list.
  t.after(() => {
    delete process.env.MC_TEST_MIC_ACTIVITY;
    delete process.env.MC_TEST_MIC_OTHER_RUNNING;
  });

  await t.test("ignores running shell and listener inputs, then detects another running input", () => {
    delete process.env.MC_TEST_MIC_ACTIVITY;
    delete process.env.MC_TEST_MIC_OTHER_RUNNING;
    assert.equal(activity.running(listenerPid), false);
    assert.equal(activity.running(-1), true, "the capturing listener counts unless explicitly excluded");
    process.env.MC_TEST_MIC_OTHER_RUNNING = "1";
    assert.equal(activity.running(listenerPid), true);
  });

  for (const property of ["pid", "input"]) {
    await t.test(`continues to the next running process after a vanished object at ${property}`, () => {
      process.env.MC_TEST_MIC_ACTIVITY = "vanished-" + property;
      delete process.env.MC_TEST_MIC_OTHER_RUNNING;
      assert.equal(activity.running(listenerPid), false, "the vanished process alone is not contention");
      process.env.MC_TEST_MIC_OTHER_RUNNING = "1";
      assert.equal(activity.running(listenerPid), true);
    });
  }

  for (const scenario of ["pid-error", "input-error", "list-size-error", "list-read-error"]) {
    await t.test(`reports call detection unavailable for ${scenario}`, t => {
      process.env.MC_TEST_MIC_ACTIVITY = scenario;
      const hardware = new VoiceHardware({ reason: "Unused" }, { value: activity }, () => listenerPid,
        () => {}, () => {}, () => 0);
      t.after(() => hardware.stop());
      hardware.update(null, "listening");
      const report = hardware.report();
      assert.equal(report.callActive, false);
      // CoreAudio FourCCs: '!obj' at list level is fatal; 'nope' on an individual process is fatal.
      const status = Buffer.from(scenario.startsWith("list-") ? "!obj" : "nope").readUInt32BE();
      assert.deepEqual(report.capabilities["call-detection"], {
        available: false, reason: `Retrying microphone check. CoreAudio input query failed (${status}).`,
      });
    });
  }

  await t.test("still queries every process after one with input running, so a later failing query fails the check as before", () => {
    process.env.MC_TEST_MIC_ACTIVITY = "input-error";
    delete process.env.MC_TEST_MIC_OTHER_RUNNING;
    // -1 excludes no listener: the fixture's listener process has input running before the failing one.
    assert.throws(() => activity.running(-1), /CoreAudio input query failed/u);
  });

  await t.test("one scan answers whether and who, never the shell or the listener, and nothing when none is", () => {
    delete process.env.MC_TEST_MIC_ACTIVITY;
    delete process.env.MC_TEST_MIC_OTHER_RUNNING;
    const sample = (activity as unknown as { sample(pid: number): { running: boolean; holders: string[] } }).sample;
    assert.deepEqual(sample(listenerPid), { running: false, holders: [] });
    process.env.MC_TEST_MIC_OTHER_RUNNING = "1";
    assert.deepEqual(sample(listenerPid), { running: true, holders: ["test.other.app"] });
    assert.deepEqual(sample(-1), { running: true, holders: ["test.other.app", "test.own.app"] }, "the listener counts unless explicitly excluded, and the names are sorted");
  });

  await t.test("a holder whose bundle name cannot be read is still counted, and never gets a made-up name", tt => {
    delete process.env.MC_TEST_MIC_ACTIVITY;
    process.env.MC_TEST_MIC_OTHER_RUNNING = "1";
    process.env.MC_TEST_MIC_ACTIVITY = "bundle-error";
    const sample = (activity as unknown as { sample(pid: number): { running: boolean; holders: string[] } }).sample;
    // The holder is a real process we started, so the process-name fallback has exactly one name to find.
    const holder = spawn("sleep", ["30"], { stdio: "ignore" });
    tt.after(() => { delete process.env.MC_TEST_MIC_OTHER_PID; holder.kill(); });
    process.env.MC_TEST_MIC_OTHER_PID = String(holder.pid);
    const read = sample(listenerPid);
    assert.equal(read.running, true, "the reading does not depend on the name lookup");
    assert.deepEqual(read.holders, ["sleep"], "the process name stands in for the failed bundle name, and nothing else does");
  });

  await t.test("nine holders give the same eight names whatever order CoreAudio lists the processes in", () => {
    delete process.env.MC_TEST_MIC_OTHER_RUNNING;
    process.env.MC_TEST_MIC_ACTIVITY = "crowd";
    const sample = (activity as unknown as { sample(pid: number): { running: boolean; holders: string[] } }).sample;
    delete process.env.MC_TEST_MIC_REVERSE;
    const forward = sample(listenerPid);
    process.env.MC_TEST_MIC_REVERSE = "1";
    const reversed = sample(listenerPid);
    delete process.env.MC_TEST_MIC_REVERSE;
    assert.equal(forward.holders.length, 8, "the list is capped at eight");
    assert.deepEqual(forward.holders, ["crowd.a", "crowd.b", "crowd.c", "crowd.d", "crowd.e", "crowd.f", "crowd.g", "crowd.h"]);
    assert.deepEqual(reversed, forward, "a reordered enumeration is the same reading, so the shell sees no holder change");
  });

  await t.test("eight holders and seven holders are all kept, sorted, in either enumeration order", () => {
    delete process.env.MC_TEST_MIC_OTHER_RUNNING;
    process.env.MC_TEST_MIC_ACTIVITY = "crowd";
    t.after(() => { delete process.env.MC_TEST_MIC_CROWD; delete process.env.MC_TEST_MIC_REVERSE; });
    const sample = (activity as unknown as { sample(pid: number): { running: boolean; holders: string[] } }).sample;
    const letters = ["a", "b", "c", "d", "e", "f", "g", "h"];
    for (const count of [8, 7]) {
      process.env.MC_TEST_MIC_CROWD = String(count);
      const expected = letters.slice(0, count).map(letter => "crowd." + letter);
      delete process.env.MC_TEST_MIC_REVERSE;
      assert.deepEqual(sample(listenerPid).holders, expected, count + " holders: none dropped by the cap, in order");
      process.env.MC_TEST_MIC_REVERSE = "1";
      assert.deepEqual(sample(listenerPid).holders, expected, count + " holders reversed: the same names, sorted");
    }
    delete process.env.MC_TEST_MIC_CROWD;
    delete process.env.MC_TEST_MIC_REVERSE;
    assert.equal(sample(listenerPid).holders.length, 8, "and nine is still capped at eight");
  });

  await t.test("two processes of one app are one name, and do not use up a slot", () => {
    delete process.env.MC_TEST_MIC_ACTIVITY;
    process.env.MC_TEST_MIC_OTHER_RUNNING = "1";
    process.env.MC_TEST_MIC_ACTIVITY = "duplicate";
    const sample = (activity as unknown as { sample(pid: number): { running: boolean; holders: string[] } }).sample;
    assert.deepEqual(sample(listenerPid), { running: true, holders: ["test.other.app"] });
  });

  await t.test("a holder whose two name lookups both fail is counted but left out of the names, not named", () => {
    delete process.env.MC_TEST_MIC_ACTIVITY;
    process.env.MC_TEST_MIC_OTHER_RUNNING = "1";
    process.env.MC_TEST_MIC_ACTIVITY = "unresolved";
    const sample = (activity as unknown as { sample(pid: number): { running: boolean; holders: string[] } }).sample;
    assert.deepEqual(sample(listenerPid), { running: true, holders: [] });
  });

  await t.test("the end lines keep the last identified holder when later lookups fail while input stays active", tt => {
    tt.mock.timers.enable({ apis: ["setInterval"] });
    delete process.env.MC_TEST_MIC_ACTIVITY;
    process.env.MC_TEST_MIC_OTHER_RUNNING = "1";
    const lines: string[] = [];
    const hardware = new VoiceHardware({ reason: "Unused" }, { value: activity as never }, () => listenerPid, () => {}, () => {}, () => 0,
      line => lines.push(line));
    tt.after(() => hardware.stop());
    hardware.update(null, "listening");
    assert.deepEqual(lines, ["Voice call detected apps=test.other.app"]);
    assert.deepEqual(hardware.report().callApps, ["test.other.app"]);

    // Input stays active, but neither name lookup can name the holder now: the sample shows it unresolved.
    process.env.MC_TEST_MIC_ACTIVITY = "unresolved";
    tt.mock.timers.tick(500);
    assert.equal(hardware.report().callActive, true);
    assert.deepEqual(hardware.report().callApps, [], "the current sample is unresolved, not named");
    assert.equal(lines.at(-1), "Voice call apps changed apps=unknown");

    delete process.env.MC_TEST_MIC_OTHER_RUNNING;
    delete process.env.MC_TEST_MIC_ACTIVITY;
    tt.mock.timers.tick(500);
    assert.match(lines.at(-1)!, /^Voice call cleared durationMs=\d+ apps=test\.other\.app$/u, "the end names the last holder identified");
  });

  await t.test("a failing query fails the whole sample, as it fails running", () => {
    process.env.MC_TEST_MIC_ACTIVITY = "input-error";
    const sample = (activity as unknown as { sample(pid: number): { running: boolean; holders: string[] } }).sample;
    assert.throws(() => sample(-1), /CoreAudio input query failed/u);
  });
});

/** A fake activity whose one sample answers both questions, as the native addon's does. */
function fakeActivity() {
  const state = { running: false, holders: ["us.zoom.xos"], failing: false };
  return { state, value: {
    running: () => state.running,
    sample: () => {
      if (state.failing) throw new Error("CoreAudio input query failed (1852797029).");
      return { running: state.running, holders: state.holders };
    },
  } };
}

test("the shell logs each call start and end with the apps that held the microphone, and a failing query once", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fake = fakeActivity();
  const lines: string[] = [];
  const hardware = new VoiceHardware({ reason: "Unused" }, { value: fake.value }, () => 7, () => {}, () => {}, () => 0, line => lines.push(line));
  t.after(() => hardware.stop());
  hardware.update(null, "listening");
  t.mock.timers.tick(500);
  assert.deepEqual(lines, [], "nothing changed");

  fake.state.running = true;
  t.mock.timers.tick(500);
  assert.deepEqual(lines, ["Voice call detected apps=us.zoom.xos"]);
  t.mock.timers.tick(1500);
  assert.equal(lines.length, 1, "a call that continues adds no line");

  // A failing query keeps the last reading: that is logged once, not every half second.
  fake.state.failing = true;
  fake.state.running = false;
  t.mock.timers.tick(2000);
  assert.equal(hardware.report().callActive, true);
  assert.deepEqual(hardware.report().callApps, ["us.zoom.xos"], "the last reading's names stay with it");
  assert.equal(lines.length, 2);
  assert.match(lines[1]!, /^Voice call detection failed, keeping callActive=true: Retrying microphone check\. CoreAudio input query failed \(1852797029\)\.$/u);
  fake.state.failing = false;
  t.mock.timers.tick(500);
  assert.equal(lines[2], "Voice call detection recovered callActive=false");
  assert.match(lines[3]!, /^Voice call cleared durationMs=\d+ apps=us\.zoom\.xos$/u);
  assert.equal(lines.length, 4);

  fake.state.holders = ["a/b\nc", "com.apple.Safari"];
  fake.state.running = true;
  t.mock.timers.tick(500);
  assert.equal(lines[4], "Voice call detected apps=a?b?c,com.apple.Safari", "names are sanitized to a bounded character set");
  assert.deepEqual(hardware.report().callApps, ["a?b?c", "com.apple.Safari"], "the report carries them to the daemon");

  // Another app takes over while the call continues: the report follows and one line says so.
  fake.state.holders = ["com.example.dictation"];
  t.mock.timers.tick(500);
  assert.deepEqual(hardware.report().callApps, ["com.example.dictation"]);
  assert.equal(lines[5], "Voice call apps changed apps=com.example.dictation");
  t.mock.timers.tick(1000);
  assert.equal(lines.length, 6, "an unchanged holder adds no line");

  fake.state.running = false;
  t.mock.timers.tick(500);
  assert.match(lines[6]!, /^Voice call cleared durationMs=\d+ apps=com\.example\.dictation$/u);
  assert.deepEqual(hardware.report().callApps, [], "nothing is reported once the call has ended");
});

test("a sample that names nobody still starts the call and its clock, and the current holder is kept apart from the last known", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fake = fakeActivity();
  fake.state.holders = [];
  fake.state.running = true;
  const lines: string[] = [];
  const hardware = new VoiceHardware({ reason: "Unused" }, { value: fake.value }, () => 7, () => {}, () => {}, () => 0, line => lines.push(line));
  t.after(() => hardware.stop());
  hardware.update(null, "listening");
  assert.deepEqual(lines, ["Voice call detected apps=unknown"], "no second lookup can fail and swallow the detected line");
  assert.deepEqual(hardware.report().callApps, []);

  fake.state.holders = ["com.example.dictation"];
  t.mock.timers.tick(500);
  assert.deepEqual(hardware.report().callApps, ["com.example.dictation"]);
  // The holder vanishes between samples while the call goes on: nobody is reported now, the end names the last.
  fake.state.holders = [];
  t.mock.timers.tick(500);
  assert.deepEqual(hardware.report().callApps, [], "the current attribution is not carried over from the previous sample");
  assert.equal(lines.at(-1), "Voice call apps changed apps=unknown");
  fake.state.running = false;
  t.mock.timers.tick(500);
  assert.match(lines.at(-1)!, /^Voice call cleared durationMs=\d+ apps=com\.example\.dictation$/u);
});

test("a shell with a running check only still logs the call, as unknown", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const lines: string[] = [];
  const hardware = new VoiceHardware({ reason: "Unused" }, { value: { running: () => true } }, () => 7, () => {}, () => {}, () => 0,
    line => lines.push(line));
  t.after(() => hardware.stop());
  hardware.update(null, "listening");
  assert.deepEqual(lines, ["Voice call detected apps=unknown"]);
});

test("a failing log line never changes what the shell reports", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fake = fakeActivity();
  fake.state.running = true;
  const hardware = new VoiceHardware({ reason: "Unused" }, { value: fake.value }, () => 7, () => {}, () => {}, () => 0,
    () => { throw new Error("log closed"); });
  t.after(() => hardware.stop());
  hardware.update(null, "listening");
  assert.equal(hardware.report().callActive, true);
  assert.deepEqual(hardware.report().callApps, ["us.zoom.xos"]);
});

test("a holder-only change is sent as its own holders message and asks for no report, so it cannot lengthen the call the daemon sees", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fake = fakeActivity();
  fake.state.running = true;
  let reports = 0;
  const holders: string[][] = [];
  let clock = 100;
  const hardware = new VoiceHardware({ reason: "Unused" }, { value: fake.value }, () => 7, () => {}, () => { reports++; }, () => clock, () => {},
    (apps, sampledUs) => holders.push([...apps, "@" + sampledUs]));
  t.after(() => hardware.stop());
  hardware.update(null, "listening");
  const afterStart = reports;
  assert.equal(afterStart, 1, "the call starting is reported");
  assert.deepEqual(holders, [], "the start travels in the report, not as a holders message");

  // Who holds the microphone changes, then becomes unresolved: each goes out alone, stamped with its own sample time.
  clock = 200;
  fake.state.holders = ["com.example.dictation"];
  t.mock.timers.tick(500);
  clock = 300;
  fake.state.holders = [];
  t.mock.timers.tick(500);
  t.mock.timers.tick(5000);
  assert.deepEqual(holders, [["com.example.dictation", "@200"], ["@300"]]);
  assert.deepEqual(hardware.report().callApps, [], "the next report carries the latest holder as well");
  assert.equal(reports, afterStart, "no report was requested for either holder change");

  // An unchanged holder sends nothing, and the call ending is still reported at once.
  fake.state.running = false;
  t.mock.timers.tick(500);
  assert.equal(reports, afterStart + 1);
  assert.equal(holders.length, 2);
});

test("the same holders listed in another order are no change in who holds the microphone", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fake = fakeActivity();
  fake.state.running = true;
  fake.state.holders = ["us.zoom.xos", "com.example.dictation"];
  const lines: string[] = [];
  const holders: string[][] = [];
  const hardware = new VoiceHardware({ reason: "Unused" }, { value: fake.value }, () => 7, () => {}, () => {}, () => 0, line => lines.push(line),
    apps => holders.push([...apps]));
  t.after(() => hardware.stop());
  hardware.update(null, "listening");
  assert.deepEqual(lines, ["Voice call detected apps=us.zoom.xos,com.example.dictation"]);

  fake.state.holders = ["com.example.dictation", "us.zoom.xos"];
  t.mock.timers.tick(500);
  assert.deepEqual(lines, ["Voice call detected apps=us.zoom.xos,com.example.dictation"], "a reversed sample logs no change");
  assert.deepEqual(holders, [], "and sends no holders message");

  // Two processes of one app are one holder: one of them letting go while the other keeps the microphone is no change.
  fake.state.holders = ["com.example.dictation", "us.zoom.xos", "us.zoom.xos"];
  t.mock.timers.tick(500);
  fake.state.holders = ["com.example.dictation", "us.zoom.xos"];
  t.mock.timers.tick(500);
  assert.deepEqual(lines, ["Voice call detected apps=us.zoom.xos,com.example.dictation"], "a duplicate disappearing logs no change");
  assert.deepEqual(holders, [], "and sends no holders message");
  assert.deepEqual(hardware.report().callApps, ["us.zoom.xos", "com.example.dictation"]);

  fake.state.holders = ["com.example.dictation", "com.example.notes"];
  t.mock.timers.tick(500);
  assert.equal(lines.at(-1), "Voice call apps changed apps=com.example.dictation,com.example.notes", "a different set is still a change");
  assert.deepEqual(holders, [["com.example.dictation", "com.example.notes"]]);
});

test("a failing holders callback never changes what the shell reports", t => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const fake = fakeActivity();
  fake.state.running = true;
  const hardware = new VoiceHardware({ reason: "Unused" }, { value: fake.value }, () => 7, () => {}, () => {}, () => 0, () => {},
    () => { throw new Error("daemon unreachable"); });
  t.after(() => hardware.stop());
  hardware.update(null, "listening");
  fake.state.holders = ["com.example.dictation"];
  t.mock.timers.tick(500);
  assert.equal(hardware.report().callActive, true);
  assert.deepEqual(hardware.report().callApps, ["com.example.dictation"]);
});
