import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { sdkSpawnCommand } from "../src/server/harness/claude/sdk-deps.ts";
import { voicePracticeLaunch } from "../src/server/voice-practice/launch.ts";
import { TOUR_DEMO_LABEL } from "../src/shared/protocol.ts";
import { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } from "../src/shared/voice-practice.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// How a voice practice task launches (docs/voice.md, "The practice agents"): the Agent SDK's spawn
// hook runs the scripted player on the daemon's own binary instead of `claude`. The real SDK
// transport is exercised in `claude-sdk-process.test.ts`; this pins the composition itself.

const SCRIPT = "/app/dist/server/voice-practice-agent.mjs";
const RUNTIME = { command: "/app/Mission Control", env: { ELECTRON_RUN_AS_NODE: "1" } };
const ENV = { PATH: "/usr/bin", CLAUDE_CODE_ENTRYPOINT: "sdk-ts" };

test("an ordinary launch runs exactly what the SDK asked for", () => {
  const requested = { command: "/usr/local/bin/claude", args: ["--output-format", "stream-json"], env: ENV };
  assert.deepEqual(sdkSpawnCommand(requested, undefined), requested);
});

test("a scripted player the SDK hands to a node it chose runs on our runtime, without that node's flags", () => {
  const launch = sdkSpawnCommand(
    { command: "node", args: ["--no-warnings", SCRIPT, "--output-format", "stream-json"], env: ENV },
    { script: SCRIPT, runtime: RUNTIME },
  );
  assert.deepEqual(launch, {
    command: RUNTIME.command,
    args: [SCRIPT, "--output-format", "stream-json"],
    env: { ...ENV, ELECTRON_RUN_AS_NODE: "1" },
  });
});

test("a scripted player the SDK runs as the command itself still leads our runtime's arguments once", () => {
  const launch = sdkSpawnCommand(
    { command: SCRIPT, args: ["--output-format", "stream-json"], env: ENV },
    { script: SCRIPT, runtime: RUNTIME },
  );
  assert.deepEqual(launch.args, [SCRIPT, "--output-format", "stream-json"]);
  assert.equal(launch.command, RUNTIME.command);
});

test("our runtime's environment wins over the SDK's for the same name", () => {
  const launch = sdkSpawnCommand(
    { command: "node", args: [SCRIPT], env: { ...ENV, ELECTRON_RUN_AS_NODE: undefined } },
    { script: SCRIPT, runtime: RUNTIME },
  );
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(launch.env.PATH, "/usr/bin");
});

const practiceTask = mkTask({
  id: "echo", title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"),
  labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: "Echo", kind: "chat",
});

test("only a practice task gets a scripted player", (t) => {
  const script = join(tempDir("voice-practice-agent-"), "agent.mjs");
  writeFileSync(script, "// fixture\n");
  process.env.MISSION_VOICE_PRACTICE_AGENT = script;
  t.after(() => { delete process.env.MISSION_VOICE_PRACTICE_AGENT; });

  assert.equal(voicePracticeLaunch(null), undefined);
  assert.equal(voicePracticeLaunch(mkTask({ kind: "chat" })), undefined);
  // The tour label alone is every tour's: the See the work demo is not a practice agent.
  assert.equal(voicePracticeLaunch(mkTask({ labels: [TOUR_DEMO_LABEL], intent: "[Mission Control See the work tour demo]" })), undefined);

  const launch = voicePracticeLaunch(practiceTask);
  assert.equal(launch?.script, script);
  assert.equal(launch?.runtime.command, process.execPath, "the daemon's own binary, never a node from PATH");
});

test("a practice task with no built player fails its launch and says how to build it", (t) => {
  process.env.MISSION_VOICE_PRACTICE_AGENT = join(tempDir("voice-practice-missing-"), "absent.mjs");
  t.after(() => { delete process.env.MISSION_VOICE_PRACTICE_AGENT; });
  assert.throws(() => voicePracticeLaunch(practiceTask), /voice practice agent is not built.*npm run build/);
});
