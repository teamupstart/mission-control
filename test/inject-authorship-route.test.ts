/**
 * What is at stake: the authorship record for the deliveries that caused the defect.
 *
 * `POST /api/sessions/:id/inject` is the route Foreman's recovery packets and the workflow's
 * repair packets travel. Every one of them is echoed straight back by the agent's prompt hook,
 * and the Goal path can only tell that echo from something the operator typed by asking who
 * wrote it - so if this route's bookkeeping is wrong, a completion-review packet becomes the
 * session's ask and is frozen onto the next workflow run under the heading "Original user
 * goal".
 *
 * The route used to claim authorship only after the delivery resolved. That is too late: a
 * driver can hand the turn over and the agent can submit it while the `await` is still
 * pending, so the echo reaches the daemon first and finds nothing on file. It now reserves
 * before delivering, then confirms on success or releases on positive evidence that nothing
 * landed. These pin all three branches through the real HTTP route, because the ordering is
 * the property and a unit test of the store cannot see the ordering the route chose.
 */
import { after, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tempDir } from "./temp-root.mjs";
import { mkSession } from "./helpers/session-fixture.ts";
import type { BoundPane } from "../src/server/terminal/registry.ts";
import { LIVE_RUN_DRAINING_CODE } from "../src/shared/daemon-protocol.ts";

const home = tempDir("mission-inject-authorship-");
process.env.MISSION_HOME = home;
after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const { closeDb, openDb } = await import("../src/server/db.ts");
const { Registry } = await import("../src/server/registry.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { liveRun, LiveRunDraining } = await import("../src/server/live-run.ts");
const { injectPromptForRuntime } = await import("../src/server/sdk/deliver.ts");
const { claimInjectionEcho, forgetInjections, originOf } = await import(
  "../src/server/injections.ts"
);

type TaskManager = import("../src/server/tasks.ts").TaskManager;
type QueueManager = import("../src/server/queue.ts").QueueManager;
type SdkSupervisor = import("../src/server/sdk/supervisor.ts").SdkSupervisor;
type SdkTurn = import("../src/server/harness/types.ts").SdkTurn;

openDb();
beforeEach(() => forgetInjections());

const HEADERS = { host: "127.0.0.1:7317", "content-type": "application/json" };

/** Foreman's completion-review packet, in the shape `ship-shepherd.ts` builds it. */
const PACKET = [
  "Foreman's completion review found blocking work that still belongs in this implementation turn:",
  "",
  "1. The spec failed under contention.",
].join("\n");

let seq = 0;

/**
 * An embedded session and an app wired to a supervisor whose one send is scripted.
 *
 * Embedded rather than pane-backed on purpose: `deliverToDriver` is the arm whose refusal is
 * positive evidence that nothing landed, which is the only state the release branch may act
 * on. A pane delivery's failures are ambiguous by construction and would make the assertion
 * about the wrong thing.
 */
function harness(send: (turn: SdkTurn) => Promise<unknown>) {
  const id = `sdk:inject-authorship-${++seq}`;
  const registry = new Registry();
  const session = registry.registerSdkSession({
    id,
    agent: "claude",
    name: "authorship",
    cwd: `/wt/${id}`,
  });
  const sent: SdkTurn[] = [];
  const supervisor = {
    send: (_id: string, turn: SdkTurn) => {
      sent.push(turn);
      return send(turn);
    },
  } as unknown as SdkSupervisor;
  const app = buildApp({
    registry,
    reviews: new ReviewManager(registry),
    tasks: {} as TaskManager,
    queues: {} as QueueManager,
    sdkSessions: supervisor,
  });
  // `app.request` is typed as sync-or-async; awaiting it here gives every caller one shape.
  const inject = async (text: string, origin: string): Promise<Response> =>
    await app.request(`/api/sessions/${session.id}/inject`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ text, origin }),
    });
  return { id, registry, session, app, inject, sent };
}

test("a delivered packet is on file before the route answers, and owes exactly one echo", async () => {
  const { id, inject, sent } = harness(async () => "started");

  const res = await inject(PACKET, "foreman");
  assert.equal(res.status, 200);
  assert.deepEqual(sent.map((turn) => turn.text), [PACKET]);

  // The label the conversation log reads.
  assert.equal(originOf(id, PACKET), "foreman");
  // And exactly one suppression, spent by the echo this delivery will produce. A second
  // would be spent silencing a later turn the operator typed - the reservation and the
  // confirmation must settle to one, not two.
  assert.equal(claimInjectionEcho(id, PACKET), "foreman");
  assert.equal(claimInjectionEcho(id, PACKET), undefined);
  // The label survives the claim being spent; only the suppression is single-use.
  assert.equal(originOf(id, PACKET), "foreman");
});

test("authorship is on file while the delivery is still in flight", async () => {
  // The ordering the reservation exists for, observed from inside the pending send. This is
  // the window in which the agent's prompt hook can report the packet back, and the only
  // vantage point where claiming before and claiming after look different.
  // A holder rather than a bare `let`: the resolver is assigned inside a callback the
  // checker cannot see running, so a plain binding narrows to `null` at every later read.
  const gate: { release: (() => void) | null; duringSend: string | undefined } = {
    release: null,
    duringSend: "unobserved",
  };
  const { id, inject } = harness(async () => {
    gate.duringSend = originOf(id, PACKET);
    await new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    return "started";
  });

  const pending = inject(PACKET, "foreman");
  while (gate.release === null) await new Promise((r) => setTimeout(r, 1));
  assert.equal(
    gate.duringSend,
    "foreman",
    "an echo arriving mid-delivery must already find the packet attributed",
  );
  gate.release();
  await pending;
});

test("a refused delivery leaves nothing on file to silence a later turn", async () => {
  // The failure branch. The driver refused, so no turn exists and no echo is coming. A
  // reservation left standing would sit there waiting to swallow whatever the operator types
  // next that matches - which, for a packet they can read on screen, is not far-fetched.
  const { id, inject } = harness(async () => {
    throw new Error("the driver refused the turn");
  });

  const res = await inject(PACKET, "foreman");
  assert.equal(res.status, 500);
  const body = (await res.json()) as { ok: boolean; pasted: boolean };
  assert.equal(body.ok, false);
  assert.equal(body.pasted, false, "a driver refusal is positive evidence nothing landed");

  assert.equal(originOf(id, PACKET), undefined, "the reservation was given back");
  assert.equal(claimInjectionEcho(id, PACKET), undefined);
});

test("the inject route distinguishes a late driver drain refusal without attaching attribution", async () => {
  const { id, inject } = harness(async () => { throw new LiveRunDraining(); });
  const response = await inject(PACKET, "foreman");
  assert.equal(response.status, 409);
  assert.partialDeepStrictEqual(await response.json(), { ok: false, pasted: false, code: LIVE_RUN_DRAINING_CODE });
  assert.equal(claimInjectionEcho(id, PACKET), undefined);
});

test("the send route preserves a late SDK drain refusal", async () => {
  const { app, id } = harness(async () => { throw new LiveRunDraining(); });
  const response = await app.request(`/api/sessions/${id}/send`, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({ text: PACKET, submit: true }),
  });
  assert.equal(response.status, 409);
  assert.partialDeepStrictEqual(await response.json(), { ok: false, code: LIVE_RUN_DRAINING_CODE });
});

for (const expiresBeforePaste of [true, false]) test(
  expiresBeforePaste ? "expiry during terminal paste preparation refuses the write" : "an admitted terminal paste finishes submission during drain",
  async (t) => {
    let admitting = true;
    const writes: string[] = [];
    t.mock.method(liveRun, "allowsStart", () => admitting);
    const ok = { ok: true, outcomeUnknown: false } as const;
    const pane: BoundPane = {
      kind: "multiplexer", backend: "tmux", label: "tmux", token: "drain-pane",
      capture: null, mode: null,
      write: {
        text: async () => assert.fail("inject must not use the literal writer"),
        paste: async (text, beforePaste) => {
          await Promise.resolve();
          if (expiresBeforePaste) admitting = false;
          beforePaste?.();
          writes.push(text);
          admitting = false;
          return { ...ok, submitted: false };
        },
        keys: async (keys) => { writes.push(...keys); return ok; },
      },
    };
    const result = await injectPromptForRuntime(undefined, mkSession(), "queued work", {
      pane: () => pane, capture: async () => null, sleep: async () => {},
    });
    assert.equal(result.ok, !expiresBeforePaste);
    assert.equal(result.pasted, !expiresBeforePaste);
    assert.equal(result.code, expiresBeforePaste ? LIVE_RUN_DRAINING_CODE : undefined);
    assert.deepEqual(writes, expiresBeforePaste ? [] : ["queued work", "enter"]);
  },
);

test("terminal sends refuse to submit during drain, including literal newlines", async (t) => {
  const { defaultPaneDeps } = await import("../src/server/actions.ts");
  const { registry, app } = harness(async () => assert.fail("terminal sends do not use the SDK"));
  const session = mkSession({ id: "terminal:raw-drain" });
  t.mock.method(registry, "getSession", () => session);
  let admitting = false;
  t.mock.method(liveRun, "allowsStart", () => admitting);
  const writes: string[] = [];
  const ok = { ok: true, outcomeUnknown: false } as const;
  let expireOnProbe = true;
  const pane: BoundPane = {
    kind: "multiplexer", backend: "tmux", label: "tmux", token: "raw-drain",
    capture: null,
    mode: async () => {
      if (expireOnProbe) admitting = false;
      return null;
    },
    write: {
      text: async text => {
        writes.push(text);
        admitting = false;
        return ok;
      },
      keys: async keys => { writes.push(...keys); return ok; },
      paste: async () => assert.fail("send uses literal typing"),
    },
  };
  t.mock.method(defaultPaneDeps, "pane", () => pane);
  const request = async (text: string, submit: boolean) =>
    await app.request(`/api/sessions/${session.id}/send`, {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ text, submit, origin: "workflow" }),
    });
  for (const [text, submit] of [["plain", true], ["line\nline", false]] as const) {
    const response = await request(text, submit);
    assert.equal(response.status, 409);
    assert.partialDeepStrictEqual(await response.json(), { ok: false, pasted: false, code: LIVE_RUN_DRAINING_CODE });
  }
  admitting = true;
  const lateRefusal = await request("expires during the pane probe", true);
  assert.equal(lateRefusal.status, 409);
  assert.partialDeepStrictEqual(await lateRefusal.json(), { ok: false, pasted: false, code: LIVE_RUN_DRAINING_CODE });
  assert.deepEqual(writes, []);
  assert.equal((await request("single-line draft", false)).status, 200);
  assert.deepEqual(writes, ["single-line draft"]);

  expireOnProbe = false;
  admitting = true;
  assert.equal((await request("admitted before expiry", true)).status, 200);
  assert.deepEqual(writes, ["single-line draft", "admitted before expiry", "enter"]);
});

for (const outcomeUnknown of [false, true]) for (const literalSubmit of [false, true]) test(`send retains an unknown Enter or literal newline (${outcomeUnknown}/${literalSubmit})`, async t => {
  const { defaultPaneDeps } = await import("../src/server/actions.ts");
  const registry = new Registry();
  const session = mkSession({ id: `terminal:send-enter-${outcomeUnknown}` });
  t.mock.method(registry, "getSession", () => session);
  t.mock.method(liveRun, "allowsStart", () => true);
  let retained = 0;
  let released = 0;
  const pendingTurns = { retainTerminalSubmission: () => {
    retained++;
    return () => { released++; };
  } } as unknown as NonNullable<Parameters<typeof buildApp>[0]["pendingTurns"]>;
  const app = buildApp({ registry, reviews: new ReviewManager(registry), tasks: {} as TaskManager,
    queues: {} as QueueManager, pendingTurns });
  const pane: BoundPane = {
    kind: "multiplexer", backend: "tmux", label: "tmux", token: `send-enter-${outcomeUnknown}`,
    capture: null, mode: null,
    write: {
      paste: async () => assert.fail("send uses literal typing"),
      text: async () => ({ ok: true, outcomeUnknown: false }),
      keys: async () => {
        assert.equal(retained, 1, "submission already has a drain owner");
        return { ok: false, outcomeUnknown, error: "Enter refused" };
      },
    },
  };
  t.mock.method(defaultPaneDeps, "pane", () => pane);
  const response = await app.request(`/api/sessions/${session.id}/send`, {
    method: "POST", headers: HEADERS, body: JSON.stringify({ text: literalSubmit ? "first\nsecond" : "a prompt", submit: true, origin: "workflow" }),
  });
  const result = await response.json();
  assert.equal(result.ok, false);
  assert.notEqual(result.pasted, false, "the typed draft must not be reported as never written");
  assert.equal(result.submitRefused, outcomeUnknown ? undefined : true);
  assert.equal(retained, 1);
  assert.equal(released, outcomeUnknown || literalSubmit ? 0 : 1);
});

test("a human's own turn is never claimed, whatever the route does with it", async () => {
  // The boundary the whole guard rests on. Text the operator typed must reach the Goal, so
  // the route must not attribute it - and it must not reserve one either, or a released
  // reservation would be the only thing standing between them and a lost instruction.
  const { id, inject, sent } = harness(async () => "started");

  const res = await inject("also post the Jira comment", "human");
  assert.equal(res.status, 200);
  assert.deepEqual(sent.map((turn) => turn.text), ["also post the Jira comment"]);
  assert.equal(originOf(id, "also post the Jira comment"), undefined);
  assert.equal(claimInjectionEcho(id, "also post the Jira comment"), undefined);
});

test("a workflow repair packet is recorded on the same terms as Foreman's", async () => {
  // Both non-human origins travel this route, and the repair packet is the one that quotes
  // the goal it was built from - so capturing its echo nests one round's "Original user goal:"
  // inside the next round's.
  const { id, inject } = harness(async () => "started");
  const repair = "Workflow review failed. This is a repair round;\n\nOriginal user goal:\nship it";

  assert.equal((await inject(repair, "workflow")).status, 200);
  assert.equal(originOf(id, repair), "workflow");
  assert.equal(claimInjectionEcho(id, repair), "workflow");
  assert.equal(claimInjectionEcho(id, repair), undefined);
});
