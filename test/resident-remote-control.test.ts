import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { REMOTE_CONTROL_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { residentRemoteControlSessionName } from "../src/shared/remote-control.ts";
import {
  isSystemResident,
  RESIDENT_REMOTE_CONTROL_HARNESS_REFUSAL,
  residentLaunchInput,
  ResidentProfileRevisionRequestSchema,
  ResidentProfileRevisionSchema,
  residentRemoteControlOn,
  residentRestartedRunId,
  residentRestartRequestId,
  type ResidentProfileRevision,
} from "../src/shared/residents.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { BUILTIN_RESIDENTS } from "../src/server/residents/builtin-residents.ts";
import { residentRemoteControlLaunch, residentRemoteControlNameForTask } from "../src/server/residents/remote-control.ts";
import { RESIDENT_REMOTE_CONTROL_SETTING_KEY, residentRemoteControlSettings } from "../src/server/residents/settings.ts";
import * as store from "../src/server/residents/store.ts";
import { dispatchSetting } from "../src/server/settings-dispatcher.ts";
import { setSdkSessionRemoteControl, upsertSdkSession } from "../src/server/sdk/store.ts";

function remoteControlFlag(t: TestContext, enabled = true): void {
  assert.equal(applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled }).ok, true);
  t.after(() => assert.equal(applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled: false }).ok, true));
}

function settings(name: string, extra: Record<string, unknown> = {}): ResidentProfileRevision {
  return ResidentProfileRevisionSchema.parse({ identity: { name }, persona: { personaId: "p" }, ...extra });
}

let clock = 1;
function profileWithRun(input: {
  profileId: string;
  settings: ResidentProfileRevision;
  runId: string;
  taskId: string;
  launchRequestId?: string;
}): void {
  if (!store.getResidentProfile(input.profileId)) {
    store.createResidentProfile({ id: input.profileId, settings: input.settings, at: clock++ });
  }
  const revision = store.getResidentProfile(input.profileId)!.revision;
  const reserved = store.reserveResidentRun({
    id: input.runId, profileId: input.profileId, profileRevision: revision, taskId: input.taskId,
    launchRequestId: input.launchRequestId ?? `launch:${input.runId}`, launchInput: residentLaunchInput("/repo", ""),
    repoSpelling: "/repo", persona: { personaId: "p", name: "P", guidanceMarkdown: "" }, runInstructions: "", at: clock++,
  });
  assert.deepEqual(reserved, { reserved: true });
}

function sessionRow(id: string, taskId: string): void {
  upsertSdkSession({
    id, agent: "claude", agentSessionId: null, cwd: "/repo", taskId, model: null, effort: null,
    permissionMode: null, status: "running", turnInProgress: false,
  });
}

const noSession = () => null;

test("a revision written before the setting reads as off, and a save turns it on only on a harness with Remote Control", () => {
  // Every stored revision so far has no `remoteControl` section.
  const old = ResidentProfileRevisionSchema.parse({ identity: { name: "Old" }, persona: { personaId: "p" } });
  assert.deepEqual(old.remoteControl, { onWhileRunning: false });
  assert.equal(residentRemoteControlOn(old), false);
  assert.equal(residentRemoteControlOn({}), false, "a section this build never wrote reads as off");

  const on = { identity: { name: "On" }, persona: { personaId: "p" }, remoteControl: { onWhileRunning: true } };
  const claude = ResidentProfileRevisionRequestSchema.safeParse(on);
  assert.equal(claude.success, true);
  assert.equal(claude.success && residentRemoteControlOn(claude.data), true);

  const codex = ResidentProfileRevisionRequestSchema.safeParse({ ...on, execution: { agent: "codex" } });
  assert.equal(codex.success, false);
  assert.equal(!codex.success && codex.error.issues[0]?.message, RESIDENT_REMOTE_CONTROL_HARNESS_REFUSAL);
  // Reading never refuses: a stored Codex revision that says on still opens (and launches without it).
  assert.equal(ResidentProfileRevisionSchema.safeParse({ ...on, execution: { agent: "codex" } }).success, true);
});

test("a resident's remote session is named <resident name> · <profile> (D19)", () => {
  assert.equal(residentRemoteControlSessionName({ referenceName: "Nova", profileName: "Release watcher" }), "Nova · Release watcher");
  assert.equal(residentRemoteControlSessionName({ referenceName: "Sidekick", profileName: "Sidekick" }), "Sidekick");
  assert.equal(residentRemoteControlSessionName({ referenceName: null, profileName: "Watcher" }), "Watcher");
  assert.equal(residentRestartedRunId(residentRestartRequestId("run-7")), "run-7");
  assert.equal(residentRestartedRunId("launch:run-7"), null);
});

test("a resident's first start turns Remote Control on only when its revision says so, on Claude, with the flag on", (t) => {
  profileWithRun({ profileId: "rc-on", settings: settings("Watcher on", { remoteControl: { onWhileRunning: true } }), runId: "rc-on-run", taskId: "rc-on-task" });
  profileWithRun({ profileId: "rc-off", settings: settings("Watcher off"), runId: "rc-off-run", taskId: "rc-off-task" });

  assert.equal(residentRemoteControlLaunch("rc-on-task", "claude", noSession), null, "the preview flag gates it");
  remoteControlFlag(t);
  assert.deepEqual(residentRemoteControlLaunch("rc-on-task", "claude", noSession), {
    remoteControl: { wanted: true, name: "Watcher on" },
    handoverFrom: null,
  });
  assert.equal(residentRemoteControlLaunch("rc-off-task", "claude", noSession), null);
  assert.equal(residentRemoteControlLaunch("rc-on-task", "codex", noSession), null, "a Codex fallback starts without it");
  assert.equal(residentRemoteControlLaunch("not-a-resident", "claude", noSession), null);
  assert.equal(residentRemoteControlLaunch(null, "claude", noSession), null);
});

test("Restart on new profile carries the replaced run's Remote Control and remote session, even with the profile off", (t) => {
  remoteControlFlag(t);
  profileWithRun({ profileId: "rc-restart", settings: settings("Restarter"), runId: "old-run", taskId: "old-task" });
  sessionRow("sdk:old", "old-task");
  // The operator turned it on for the old run with its per-run toggle.
  setSdkSessionRemoteControl("sdk:old", { wanted: true, bridgeId: "cse_old", url: "https://claude.ai/code/session_old" });
  profileWithRun({
    profileId: "rc-restart", settings: settings("Restarter"), runId: "new-run", taskId: "new-task",
    launchRequestId: residentRestartRequestId("old-run"),
  });
  const sessionForTask = (taskId: string) => (taskId === "old-task" ? "sdk:old" : null);
  assert.deepEqual(residentRemoteControlLaunch("new-task", "claude", sessionForTask), {
    remoteControl: { wanted: true, bridgeId: "cse_old", name: "Restarter" },
    handoverFrom: { sessionId: "sdk:old", bridgeId: "cse_old" },
  });

  // Turned off on the old run before the restart: the new run follows its profile (off).
  setSdkSessionRemoteControl("sdk:old", { wanted: false, bridgeId: null, url: null });
  assert.equal(residentRemoteControlLaunch("new-task", "claude", sessionForTask), null);
});

test("Copilot never starts with Remote Control (D27)", (t) => {
  remoteControlFlag(t);
  const copilot = BUILTIN_RESIDENTS.find((builtin) => isSystemResident(builtin));
  assert.ok(copilot, "the shipped system resident");
  store.reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, clock++);
  const profile = store.getResidentProfile(copilot.id);
  assert.ok(profile, "the shipped profile");
  const reserved = store.reserveResidentRun({
    id: "copilot-run", profileId: copilot.id, profileRevision: profile.revision, taskId: "copilot-task", launchRequestId: "copilot-run",
    launchInput: residentLaunchInput(null, ""), repoSpelling: "", persona: null, runInstructions: "", at: clock++,
    systemLiveSlot: copilot.id,
  });
  assert.deepEqual(reserved, { reserved: true });
  assert.equal(residentRemoteControlLaunch("copilot-task", "claude", noSession), null);
  assert.equal(residentRemoteControlNameForTask("copilot-task"), null);
  assert.equal(residentRemoteControlNameForTask("rc-on-task"), "Watcher on");
});

test("residents.remoteControl.onWhileRunning is readable by a session and refuses every write", (t) => {
  assert.deepEqual(residentRemoteControlSettings(), [], "offered only with the preview on");
  remoteControlFlag(t);
  const catalog = residentRemoteControlSettings();
  const allow = () => null;
  const read = dispatchSetting({ operation: "get", key: RESIDENT_REMOTE_CONTROL_SETTING_KEY }, catalog, allow);
  assert.equal(read.ok, true, JSON.stringify(read));
  const value = read.ok && read.operation === "get" ? read.value as Record<string, boolean> : {};
  assert.equal(value["rc-on"], true);
  assert.equal(value["rc-off"], false);
  assert.equal(Object.keys(value).some((id) => id.startsWith("builtin:") && BUILTIN_RESIDENTS.some((b) => b.id === id && isSystemResident(b))), false,
    "Copilot is not listed");

  const write = dispatchSetting({ operation: "set", key: RESIDENT_REMOTE_CONTROL_SETTING_KEY, value: { "rc-off": true } }, catalog, allow);
  assert.equal(write.ok, false);
  assert.equal(!write.ok && write.error, "read_only");
  assert.equal(residentRemoteControlOn(store.getResidentProfile("rc-off")!.settings), false, "nothing was written");
});

test("only the restart route names a restart's request id: the CLI and dashboard launches refuse it", async () => {
  const { CliResidentLaunchRequestSchema } = await import("../src/shared/home-dispatch-resident-profiles.ts");
  const { LaunchResidentRequestSchema } = await import("../src/shared/protocol.ts");
  const { residentRestartRequestId } = await import("../src/shared/residents.ts");
  // A restart's request id carries the replaced run's Remote Control into the new run.
  const reserved = residentRestartRequestId("run-with-remote-control");
  for (const schema of [CliResidentLaunchRequestSchema, LaunchResidentRequestSchema]) {
    const refused = schema.safeParse({ requestId: reserved });
    assert.equal(refused.success, false);
    assert.match(refused.error!.issues.map((issue) => issue.message).join("\n"), /reserved for profile restarts/);
    assert.equal(schema.safeParse({ requestId: "cli-launch-1" }).success, true);
  }
});
