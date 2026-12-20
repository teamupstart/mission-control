import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Hono } from "hono";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { REMOTE_CONTROL_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import {
  REMOTE_CONTROL_TERMINAL_BUSY,
  REMOTE_CONTROL_TERMINAL_SENT,
  redactRemoteControl,
  remoteControlSessionName,
  terminalAtPrompt,
} from "../src/shared/remote-control.ts";
import type { FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import type { Session } from "../src/shared/types.ts";
import type { Registry } from "../src/server/registry.ts";
import type { SdkSupervisor } from "../src/server/sdk/supervisor.ts";
import type { PaneDeps } from "../src/server/actions.ts";
import type { TerminalExec } from "../src/server/terminal/exec.ts";
import { mkMuxHandle } from "./helpers/session-fixture.ts";
import { withOverlayHost } from "./helpers/overlay-host.ts";

const flags = await import("../src/server/feature-flags/index.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { registerRemoteControlRoutes, REMOTE_CONTROL_COPILOT_REFUSAL } = await import("../src/server/remote-control-routes.ts");
const { nextRemoteControl } = await import("../src/server/registry.ts");
const { withoutRemoteControlLink } = await import("../src/server/session-control.ts");
const store = await import("../src/server/sdk/store.ts");
const { bindSession } = await import("../src/server/terminal/registry.ts");
const { requestSessionStop, stopSession } = await import("../src/server/sdk/control.ts");
const { RemoteControlConfirm, RemoteControlTileMark } = await import("../src/web/components/RemoteControl.tsx");
const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
after(() => closeDb());

const LINK = "https://claude.ai/code/session_fixture";

function mkSession(over: Partial<Session> = {}): Session {
  return {
    id: "sdk:1",
    pid: 1,
    agent: "claude",
    name: "session",
    nameSource: "tmux",
    terminals: [],
    runtime: "sdk",
    state: "idle",
    cwd: "/repo",
    startedAt: 0,
    lastActivity: null,
    instrumented: true,
    hooksSeen: true,
    activity: null,
    pendingReviews: 0,
    pendingTurns: [],
    permissionMode: "auto",
    ...over,
  } as Session;
}

function app(sessions: Session[], supervisor?: Partial<SdkSupervisor>, paneDeps?: PaneDeps) {
  const calls: boolean[] = [];
  const registry = { getSession: (id: string) => sessions.find((s) => s.id === id) } as unknown as Registry;
  const sdkSessions = {
    handleFor: () => ({}),
    offersRemoteControl: () => true,
    setRemoteControl: async (_id: string, enabled: boolean) => {
      calls.push(enabled);
      return enabled ? { state: "on", url: LINK, bridgeId: "cse_1" } : { state: "off" };
    },
    ...supervisor,
  } as unknown as SdkSupervisor;
  const hono = new Hono();
  registerRemoteControlRoutes(hono, { registry, sdkSessions, ...(paneDeps ? { paneDeps } : {}) });
  return { hono, calls };
}

function setFlag(enabled: boolean): void {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: REMOTE_CONTROL_FLAG_ID, enabled }).ok, true);
}

/** What the dashboard's own page sends; a bare local client sends neither. */
const DASHBOARD = { "sec-fetch-site": "same-origin" };

const post = (hono: Hono, path: string, body?: unknown, headers: Record<string, string> = DASHBOARD) =>
  hono.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

test("the enable route is a 404 with the flag off and never reaches the driver", async () => {
  setFlag(false);
  const { hono, calls } = app([mkSession()]);
  const response = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: true });
  assert.equal(response.status, 404);
  assert.deepEqual(calls, []);
});

test("the enable route turns Remote Control on and off for the operator", async () => {
  setFlag(true);
  const { hono, calls } = app([mkSession()]);
  const on = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: true });
  assert.equal(on.status, 200);
  assert.deepEqual(await on.json(), { ok: true, state: "on", url: LINK });
  const off = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: false });
  assert.deepEqual(await off.json(), { ok: true, state: "off" });
  assert.deepEqual(calls, [true, false]);
});

test("only the dashboard can turn it on: never an agent, nor a bare local client", async () => {
  setFlag(true);
  const { hono, calls } = app([mkSession()]);
  const response = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: true }, { ...DASHBOARD, "x-harness-token": "agent" });
  assert.equal(response.status, 403);
  // Nor a bare local client, such as a curl a phone user asks the agent to run from its shell.
  const bare = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: true }, {});
  assert.equal(bare.status, 403);
  assert.deepEqual(await bare.json(), { ok: false, error: "Only the operator can turn Remote Control on or off." });
  assert.deepEqual(calls, []);
});

test("the enable route refuses a missing, exited, terminal, Copilot or SDK-less session", async () => {
  setFlag(true);
  const cases: Array<[Session | null, number, RegExp]> = [
    [null, 404, /no such session/],
    [mkSession({ state: "exited" }), 409, /not running/],
    [mkSession({ runtime: "terminal", terminals: [mkMuxHandle({ session: "dev", windowName: "@1" })] }), 409, /Agent SDK only/],
    [mkSession({ agent: "codex" }), 409, /Agent SDK only/],
  ];
  for (const [session, status, error] of cases) {
    const { hono, calls } = app(session ? [session] : []);
    const response = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: true });
    assert.equal(response.status, status);
    assert.match((await response.json() as { error: string }).error, error);
    assert.deepEqual(calls, []);
  }
  const missing = app([mkSession()], { offersRemoteControl: () => false });
  const refused = await post(missing.hono, "/api/sessions/sdk:1/remote-control", { enabled: true });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { error: string }).error, "This Claude Agent SDK has no Remote Control.");
  assert.match(REMOTE_CONTROL_COPILOT_REFUSAL, /Copilot/);
});

test("a CLI refusal reaches the operator verbatim", async () => {
  setFlag(true);
  const message = "Remote Control is not enabled for your organization.";
  const { hono } = app([mkSession()], { setRemoteControl: async () => { throw new Error(message); } });
  const response = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: true });
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { ok: false, error: message });
});

test("an unknown field is refused before the driver is asked", async () => {
  setFlag(true);
  const { hono, calls } = app([mkSession()]);
  const response = await post(hono, "/api/sessions/sdk:1/remote-control", { enabled: true, name: "x" });
  assert.equal(response.status, 400);
  assert.deepEqual(calls, []);
});

test("Send /remote-control waits for the terminal's prompt and is refused on an SDK session", async () => {
  setFlag(true);
  const pane = [mkMuxHandle({ session: "dev", windowName: "@1" })];
  const busy = mkSession({ id: "t1", runtime: "terminal", terminals: pane, state: "working" });
  assert.equal(terminalAtPrompt(busy), false);
  assert.equal(terminalAtPrompt({ ...busy, state: "idle" }), true);
  // Idle only: a session waiting on the operator may show a question the pane scan missed.
  assert.equal(terminalAtPrompt({ ...busy, state: "awaiting_input" }), false);
  assert.equal(terminalAtPrompt({ ...busy, state: "awaiting_review" }), false);
  const { hono } = app([busy, mkSession()]);
  const refused = await post(hono, "/api/sessions/t1/remote-control/terminal");
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { error: string }).error, `${REMOTE_CONTROL_TERMINAL_BUSY}.`);
  const sdk = await post(hono, "/api/sessions/sdk:1/remote-control/terminal");
  assert.equal(sdk.status, 409);
  const agent = await post(hono, "/api/sessions/t1/remote-control/terminal", undefined, { ...DASHBOARD, "x-harness-token": "agent" });
  assert.equal(agent.status, 403);
  assert.equal((await post(hono, "/api/sessions/t1/remote-control/terminal", undefined, {})).status, 403);
  setFlag(false);
  assert.equal((await post(hono, "/api/sessions/t1/remote-control/terminal")).status, 404);
});

/**
 * The real tmux adapter over a faked subprocess, so the assertion is on what the daemon would
 * have typed. `failWrites` makes every write fail the way a vanished pane does.
 */
function scriptedPane(failWrites = false): { deps: PaneDeps; argv: string[]; input: string[] } {
  const argv: string[] = [];
  const input: string[] = [];
  const exec: TerminalExec = async (bin, args, opts) => {
    const ok = { code: 0, stderr: "", outcomeUnknown: false, overflowed: false };
    if (args.includes("display-message")) return { ...ok, stdout: "0 copy-mode" };
    argv.push([bin, ...args].join(" "));
    if (opts?.input !== undefined) input.push(opts.input);
    return failWrites ? { ...ok, code: 1, stderr: "can't find pane: %9", stdout: "" } : { ...ok, stdout: "" };
  };
  return { argv, input, deps: { pane: (session) => bindSession(session, exec), capture: async () => null } };
}

test("Send /remote-control types the CLI's own command into an idle terminal and reports it sent", async () => {
  setFlag(true);
  const idle = mkSession({ id: "t1", runtime: "terminal", terminals: [mkMuxHandle({ session: "dev", windowName: "@1" })], state: "idle" });
  const pane = scriptedPane();
  const { hono } = app([idle], undefined, pane.deps);
  const response = await post(hono, "/api/sessions/t1/remote-control/terminal");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, message: REMOTE_CONTROL_TERMINAL_SENT });
  // Exactly the CLI's command, written the way `/clear` is (`sendText`): unbracketed, then Enter.
  assert.deepEqual(pane.input, ["/remote-control"]);
  assert.ok(pane.argv.every((line) => !/ -p\b/.test(line)), `never a bracketed paste: ${pane.argv.join(" | ")}`);
  assert.match(pane.argv.at(-1) ?? "", /send-keys .*\bEnter$/, `submitted last: ${pane.argv.join(" | ")}`);
});

test("Send /remote-control types nothing into a terminal that is waiting on the operator", async () => {
  setFlag(true);
  const waiting = mkSession({ id: "t1", runtime: "terminal", terminals: [mkMuxHandle({ session: "dev", windowName: "@1" })], state: "awaiting_input" });
  const pane = scriptedPane();
  const { hono } = app([waiting], undefined, pane.deps);
  const response = await post(hono, "/api/sessions/t1/remote-control/terminal");
  assert.equal(response.status, 409);
  assert.equal((await response.json() as { error: string }).error, `${REMOTE_CONTROL_TERMINAL_BUSY}.`);
  assert.deepEqual(pane.input, []);
});

test("Send /remote-control re-reads the session at the write: a turn that started meanwhile stops it", async () => {
  setFlag(true);
  const idle = mkSession({ id: "t1", runtime: "terminal", terminals: [mkMuxHandle({ session: "dev", windowName: "@1" })], state: "idle" });
  const sessions = [idle];
  const pane = scriptedPane();
  // The agent takes a turn while the pane is being probed, after the route read its snapshot.
  const probe = pane.deps.pane;
  pane.deps = { ...pane.deps, pane: (session) => {
    sessions[0] = { ...idle, state: "working" } as Session;
    return probe(session);
  } };
  const { hono } = app(sessions, undefined, pane.deps);
  const response = await post(hono, "/api/sessions/t1/remote-control/terminal");
  assert.equal(response.status, 409);
  assert.deepEqual(pane.input, [], "neither the command nor its Enter was typed");
  assert.ok(pane.argv.every((line) => !/send-keys .*\bEnter$/.test(line)), pane.argv.join(" | "));
});

test("Send /remote-control reports a failed write as a refusal, never as sent", async () => {
  setFlag(true);
  const idle = mkSession({ id: "t1", runtime: "terminal", terminals: [mkMuxHandle({ session: "dev", windowName: "@1" })], state: "idle" });
  const { hono } = app([idle], undefined, scriptedPane(true).deps);
  const response = await post(hono, "/api/sessions/t1/remote-control/terminal");
  assert.equal(response.status, 409);
  const body = await response.json() as { ok: boolean; error?: string; message?: string };
  assert.equal(body.ok, false);
  assert.ok(body.error && body.error.length > 0, "the refusal carries a reason");
  assert.equal(body.message, undefined);
});

test("an operator stop and Kill end the session, and with it Remote Control (D17)", async () => {
  const requested: unknown[][] = [];
  const stopped: unknown[][] = [];
  const supervisor = {
    handleFor: () => ({}),
    requestStop: (...args: unknown[]) => { requested.push(args); return true; },
    stop: async (...args: unknown[]) => { stopped.push(args); },
  } as unknown as SdkSupervisor;
  const session = mkSession();
  assert.deepEqual(await requestSessionStop(session, supervisor), { ok: true });
  assert.deepEqual(await stopSession(session, supervisor), { ok: true });
  assert.deepEqual(requested, [["sdk:1", { endRemoteControl: true }]]);
  assert.deepEqual(stopped, [["sdk:1", { endRemoteControl: true }]]);
});

test("the session's state follows the driver's events", () => {
  const t0 = Date.parse("2026-12-19T14:02:00Z");
  const connecting = nextRemoteControl(undefined, { kind: "remote_control", state: "connecting" }, t0);
  assert.deepEqual(connecting, { state: "connecting" });
  const on = nextRemoteControl(connecting, { kind: "remote_control", state: "on", url: LINK, bridgeId: "cse_1" }, t0);
  assert.deepEqual(on, { state: "on", url: LINK, since: "2026-12-19T14:02:00.000Z" });
  // A relaunch reconnects: the link and the time it came on are kept.
  const back = nextRemoteControl(nextRemoteControl(on, { kind: "remote_control", state: "connecting" }, t0 + 1000),
    { kind: "remote_control", state: "on", bridgeId: "cse_1" }, t0 + 2000);
  assert.deepEqual(back, on);
  // A refused reattach moved it: a new link, a new time, and one notice.
  const moved = nextRemoteControl(back, { kind: "remote_control", state: "on", url: `${LINK}2`, moved: true }, t0 + 3000);
  assert.equal(moved.url, `${LINK}2`);
  assert.equal(moved.since, moved.movedAt);
  assert.equal(nextRemoteControl(moved, { kind: "remote_control", state: "on", url: `${LINK}2` }, t0 + 4000).movedAt, moved.movedAt);
  assert.deepEqual(nextRemoteControl(moved, { kind: "remote_control", state: "error", error: "nope" }, t0), { state: "error", error: "nope", movedAt: moved.movedAt });
  assert.deepEqual(nextRemoteControl(moved, { kind: "remote_control", state: "off" }, t0), { state: "off" });
});

test("readers other than the operator's dashboard never get the link", () => {
  const session = mkSession({ remoteControl: { state: "on", url: LINK, since: "2026-12-19T14:02:00.000Z" } });
  assert.deepEqual(withoutRemoteControlLink(session).remoteControl, { state: "on", since: "2026-12-19T14:02:00.000Z" });
  assert.equal(JSON.stringify(withoutRemoteControlLink(session)).includes("claude.ai"), false);
  const plain = mkSession();
  assert.equal(withoutRemoteControlLink(plain), plain, "a session without a link is handed back as it is");
  assert.equal(redactRemoteControl(undefined), undefined);
});

test("the event stream carries the link only to the dashboard", async () => {
  const { Registry } = await import("../src/server/registry.ts");
  const { streamRegistryEvents } = await import("../src/server/sse.ts");
  const session = mkSession({ remoteControl: { state: "on", url: LINK, since: "2026-12-19T14:02:00.000Z" } });
  const deliver = async (withholdRemoteControlLinks: boolean) => {
    const registry = new Registry();
    let upserted: Session | undefined;
    let aborted = false;
    let abort: (() => void) | null = null;
    await streamRegistryEvents(registry, {
      get aborted() { return aborted; },
      onAbort(callback) { abort = callback; },
      async writeSSE(message) {
        const event = JSON.parse(message.data) as { type: string; session?: Session };
        if (event.type === "snapshot") registry.emit("event", { type: "session_upsert", session });
        if (event.type === "session_upsert") {
          upserted = event.session;
          aborted = true;
          abort?.();
        }
      },
    }, undefined, undefined, { withholdRemoteControlLinks });
    return upserted?.remoteControl;
  };
  assert.deepEqual(await deliver(false), { state: "on", url: LINK, since: "2026-12-19T14:02:00.000Z" });
  assert.deepEqual(await deliver(true), { state: "on", since: "2026-12-19T14:02:00.000Z" });
});

test("the remote session is named for its task, shortened to 80 characters", () => {
  assert.equal(remoteControlSessionName({ callSign: "Nova", taskTitle: "Fix login redirect loop", sessionName: "s" }), "Nova · Fix login redirect loop");
  assert.equal(remoteControlSessionName({ callSign: null, taskTitle: null, sessionName: "dev" }), "dev");
  const long = remoteControlSessionName({ callSign: "Nova", taskTitle: "x".repeat(200), sessionName: "s" });
  assert.equal(long.length, 80);
  assert.ok(long.endsWith("…"));
});

test("the four columns open on the migrated database and round-trip what the driver accepted", () => {
  const columns = (openDb().prepare("PRAGMA table_info(sdk_sessions)").all() as Array<{ name: string; dflt_value: string | null; notnull: number }>);
  const byName = new Map(columns.map((c) => [c.name, c]));
  assert.equal(byName.get("remote_control_wanted")?.dflt_value, "0");
  assert.equal(byName.get("remote_control_wanted")?.notnull, 1);
  for (const name of ["remote_control_bridge_id", "remote_control_url", "remote_control_changed_at"]) assert.ok(byName.has(name), name);

  store.upsertSdkSession({
    id: "sdk:store", agent: "claude", agentSessionId: null, cwd: "/repo", taskId: null, model: null,
    effort: null, permissionMode: "auto", status: "running", turnInProgress: false,
  });
  assert.deepEqual(store.getSdkSessionRemoteControl("sdk:store"), { wanted: false, bridgeId: null, url: null, changedAt: null });
  // A late bridge report never turns on a session that is off.
  store.noteSdkSessionRemoteBridge("sdk:store", "cse_late", LINK);
  assert.equal(store.getSdkSessionRemoteControl("sdk:store")?.bridgeId, null);
  store.setSdkSessionRemoteControl("sdk:store", { wanted: true, bridgeId: "cse_1", url: LINK }, new Date("2026-12-19T14:02:00Z"));
  assert.deepEqual(store.getSdkSessionRemoteControl("sdk:store"), { wanted: true, bridgeId: "cse_1", url: LINK, changedAt: "2026-12-19T14:02:00.000Z" });
  store.noteSdkSessionRemoteBridge("sdk:store", "cse_2", `${LINK}2`);
  assert.equal(store.getSdkSessionRemoteControl("sdk:store")?.bridgeId, "cse_2");
  store.setSdkSessionRemoteControl("sdk:store", { wanted: false, bridgeId: "cse_2", url: LINK });
  const off = store.getSdkSessionRemoteControl("sdk:store");
  assert.equal(off?.wanted, false);
  assert.equal(off?.bridgeId, null);
  assert.equal(off?.url, null);
});

const FLAG_ON: FeatureFlagsConfig = { enableAll: false, overrides: { [REMOTE_CONTROL_FLAG_ID]: true } };

test("the confirmation names the session, its reach and its mode's row", () => {
  const session = mkSession({ name: "dev", task: { callSign: "Nova", title: "Fix login redirect loop" } as Session["task"] });
  const html = renderToStaticMarkup(withOverlayHost(
    createElement(RemoteControlConfirm, { session, onConfirm: () => {}, onClose: () => {} }),
  ));
  assert.match(html, /Turn on Remote Control for Nova · Fix login redirect loop\?/);
  assert.match(html, /Anyone signed in to your claude\.ai account, on any device, can open this session and steer it\./);
  assert.match(html, /class="is-current"><td><span class="mode mode-accept">Auto<\/span><span class="rc-now">this session<\/span>/);
  assert.equal(html.match(/this session<\/span>/g)?.length, 1);
  assert.match(html, /It stays on across restarts until the task ends or you turn it off\./);
  assert.match(html, /class="modal-head"/);
  assert.match(html, /class="modal-foot"/);

  const unknown = renderToStaticMarkup(withOverlayHost(
    createElement(RemoteControlConfirm, { session: mkSession({ permissionMode: "dontAsk" }), onConfirm: () => {}, onClose: () => {} }),
  ));
  assert.equal(unknown.includes("rc-now"), false, "a mode with no row marks none");
});

test("the card's foot mark follows the state and draws nothing while off or with the flag off", () => {
  const render = (session: Session, value = FLAG_ON) => renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value }, createElement(RemoteControlTileMark, { session })),
  );
  assert.equal(render(mkSession()), "");
  assert.match(render(mkSession({ remoteControl: { state: "on", url: LINK } })), /class="rc-mark"[^>]*>.*Remote</);
  assert.match(render(mkSession({ remoteControl: { state: "connecting" } })), /class="rc-mark connecting"[^>]*>.*Remote…</);
  assert.match(render(mkSession({ remoteControl: { state: "error", error: "x" } })), /class="rc-mark error"[^>]*>.*Remote failed</);
  assert.equal(render(mkSession({ remoteControl: { state: "on", url: LINK } }), { enableAll: false, overrides: {} }), "");
  assert.equal(render(mkSession({ remoteControl: { state: "on", url: LINK } })).includes(LINK), false);
});
