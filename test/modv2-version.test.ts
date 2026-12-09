import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchInbox, HomeSessionRegistrationAnswer } from "../src/shared/home-dispatch.ts";
import type { DaemonResult } from "../src/mod/client.ts";
import { MOD_API } from "../src/mod/constants.ts";
import { bannerModel } from "../src/modv2/hooks/banner.ts";
import { inboxNodes, type InboxActions, type InboxNode } from "../src/modv2/hooks/inbox-view.ts";
import { createPoller } from "../src/modv2/hooks/poller.ts";
import type { MissionStatus } from "../src/modv2/hooks/status.ts";
import {
  MOD_API_REFUSED_STATUS,
  guardRegistration,
  isModApiRefusal,
  versionNoticeText,
  versionVerdict,
  type ModIdentity,
} from "../src/modv2/hooks/version.ts";
import { spansText } from "../src/mod/pane/roles.ts";

const DAEMON = "http://127.0.0.1:7317";
const MOD: ModIdentity = { version: "2.3.0", api: MOD_API };

const answer = (fields: Partial<HomeSessionRegistrationAnswer> = {}): HomeSessionRegistrationAnswer => ({
  sessionId: "s1",
  repoRoot: null,
  created: true,
  offerLauncher: false,
  counts: { running: 0, waiting: 0 },
  daemonVersion: MOD.version,
  minModApi: MOD.api,
  dashboardUrl: DAEMON,
  ...fields,
});

/** An answer from a daemon too old to send the version fields: what the schema would have required, dropped. */
function olderDaemonAnswer(): HomeSessionRegistrationAnswer {
  const { daemonVersion: _version, minModApi: _api, ...rest } = answer();
  return rest as HomeSessionRegistrationAnswer;
}

test("a daemon whose minModApi is newer than this mod refuses it, and the line names mctl setup", () => {
  const verdict = versionVerdict({ daemonVersion: "3.0.0", minModApi: MOD.api + 1 }, MOD);
  assert.deepEqual(verdict, { kind: "refused", daemon: "3.0.0", mod: "2.3.0" });
  assert.equal(versionNoticeText(verdict), "Mission Control 3.0.0 needs a newer mod than 2.3.0. Run `mctl setup`, then restart Claude Code.");
});

test("a refusal outranks the versions: even a matching version is refused when the API is too old", () => {
  assert.equal(versionVerdict({ daemonVersion: MOD.version, minModApi: MOD.api + 1 }, MOD).kind, "refused");
});

test("a daemon newer than the mod points at mctl setup", () => {
  const verdict = versionVerdict({ daemonVersion: "2.4.0", minModApi: MOD.api }, MOD);
  assert.deepEqual(verdict, { kind: "daemonNewer", daemon: "2.4.0", mod: "2.3.0" });
  assert.equal(versionNoticeText(verdict), "Mission Control 2.4.0 is newer than this mod (2.3.0). Run `mctl setup`, then restart Claude Code.");
});

test("a mod newer than the daemon points at Mission Control first", () => {
  const verdict = versionVerdict({ daemonVersion: "2.2.9", minModApi: MOD.api }, MOD);
  assert.deepEqual(verdict, { kind: "modNewer", daemon: "2.2.9", mod: "2.3.0" });
  assert.equal(versionNoticeText(verdict), "This mod (2.3.0) is newer than Mission Control 2.2.9. Restart or update Mission Control, then run `mctl setup`.");
  // Numbers, not strings: 2.10.0 is newer than 2.9.0.
  assert.equal(versionVerdict({ daemonVersion: "2.9.0", minModApi: MOD.api }, { ...MOD, version: "2.10.0" }).kind, "modNewer");
});

test("the same version says nothing", () => {
  assert.deepEqual(versionVerdict({ daemonVersion: "2.3.0", minModApi: MOD.api }, MOD), { kind: "match" });
  assert.equal(versionNoticeText({ kind: "match" }), null);
});

test("an answer without the version fields (an older daemon) says nothing and is not refused", () => {
  assert.deepEqual(versionVerdict(olderDaemonAnswer(), MOD), { kind: "match" });
});

/** A registration that answers `next` each call, counting the calls. */
function scripted(...answers: DaemonResult<HomeSessionRegistrationAnswer>[]) {
  const calls = { count: 0 };
  const register = async () => {
    calls.count += 1;
    return answers.shift() ?? { kind: "down" as const };
  };
  return { register, calls };
}

test("the guard toasts a refusal once and never calls the daemon again", async () => {
  const toasts: string[] = [];
  const daemon = scripted({ kind: "ok", value: answer({ daemonVersion: "3.0.0", minModApi: MOD.api + 1 }) });
  const register = guardRegistration(daemon.register, (text) => toasts.push(text), MOD);
  const first = await register();
  const second = await register();
  assert.equal(isModApiRefusal(first), true);
  assert.deepEqual(first, { kind: "error", status: MOD_API_REFUSED_STATUS, message: "Mission Control 3.0.0 needs a newer mod than 2.3.0. Run `mctl setup`, then restart Claude Code." });
  assert.deepEqual(second, first);
  assert.equal(daemon.calls.count, 1, "the refusal is kept; the daemon is asked once");
  assert.equal(toasts.length, 1);
});

test("the guard passes a differing version through and toasts it once", async () => {
  const toasts: string[] = [];
  const ok = { kind: "ok" as const, value: answer({ daemonVersion: "2.4.0" }) };
  const daemon = scripted(ok, ok);
  const register = guardRegistration(daemon.register, (text) => toasts.push(text), MOD);
  assert.equal((await register()).kind, "ok");
  assert.equal((await register()).kind, "ok");
  assert.equal(daemon.calls.count, 2);
  assert.deepEqual(toasts, ["Mission Control 2.4.0 is newer than this mod (2.3.0). Run `mctl setup`, then restart Claude Code."]);
});

test("the guard says nothing for a matching version, an older daemon's answer, or a failure", async () => {
  const toasts: string[] = [];
  const daemon = scripted({ kind: "ok", value: answer() }, { kind: "ok", value: olderDaemonAnswer() }, { kind: "down" }, { kind: "unauthorized" });
  const register = guardRegistration(daemon.register, (text) => toasts.push(text), MOD);
  assert.equal((await register()).kind, "ok");
  assert.equal((await register()).kind, "ok");
  assert.equal((await register()).kind, "down");
  assert.equal((await register()).kind, "unauthorized");
  assert.deepEqual(toasts, []);
});

test("the poller shows a refusal as degraded, reads no inbox, and schedules no further poll", async () => {
  const published: MissionStatus[] = [];
  const timers: number[] = [];
  let inboxCalls = 0;
  const poller = createPoller({
    daemonUrl: DAEMON,
    register: async () => ({ kind: "error", status: MOD_API_REFUSED_STATUS, message: "refused" }),
    inbox: async (): Promise<DaemonResult<HomeDispatchInbox>> => {
      inboxCalls += 1;
      return { kind: "down" };
    },
    publish: (status) => void published.push(status),
    notify: () => undefined,
    after: (ms) => {
      timers.push(ms);
      return { cancel: () => undefined };
    },
    now: async () => 0,
    log: () => undefined,
  });
  poller.setEnabled(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(published, [{ health: "degraded", degradedBy: "modApi", counts: null, kinds: null, foreman: null, daemonUrl: DAEMON }]);
  assert.equal(inboxCalls, 0);
  assert.deepEqual(timers, [], "a refusal stands for the session");
});

test("the banner names the fix on the daemon line, in full and compact", () => {
  const refused: MissionStatus = { health: "degraded", degradedBy: "modApi", counts: null, kinds: null, foreman: null, daemonUrl: DAEMON };
  const wide = bannerModel(refused, 120, 8)!;
  assert.deepEqual(wide.daemon, { before: "Daemon ", url: DAEMON, isLink: true, after: " needs a newer mod · run mctl setup" });
  assert.equal(wide.borderColor, "warning");
  assert.equal(wide.open, null);
  assert.equal(bannerModel(refused, 60, 8)!.daemon.after, " · mctl setup");
});

test("the inbox pane says the daemon needs a newer mod and how to fix it", () => {
  const noop = () => undefined;
  const actions: InboxActions = {
    selectTab: noop, follow: noop, back: noop, setDraft: noop, send: noop, setAnswerDraft: noop, answer: noop,
    approve: noop, toggleChanges: noop, setChangesDraft: noop, requestChanges: noop, residentAction: noop, toggleSheet: noop,
    toggleLaunch: noop, toggleLaunchSection: noop,
  };
  const nodes: InboxNode[] = inboxNodes({
    health: "outdated",
    sections: null,
    dashboardUrl: DAEMON,
    tab: "sessions",
    now: 0,
    chat: null,
    notice: null,
    answering: null,
    answerDrafts: new Map(),
    changing: null,
    changeDrafts: new Map(),
    acting: null,
    shortcuts: null,
  }, 80, actions);
  const lines = nodes.flatMap((node) => (node.kind === "text" ? [spansText(node.line.spans)] : []));
  assert.ok(lines.includes("Mission Control needs a newer mod. Run `mctl setup`, then restart Claude Code."), lines.join("\n"));
});
