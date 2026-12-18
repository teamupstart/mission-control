// `mctl ls --watch`: the table kept on screen from the daemon's session stream. The CLI runs through
// its injectable IO, fetch and watch seams against a fake daemon whose stream frames come from the
// real row builder and the real per-connection diff (`diffSessionStream`), so what a frame means is
// the daemon's, not the test's. Timers, signals and sockets are fakes, except in the tests at the end
// of the file ("goes silent", "reset the idle watchdog", "never accepts", "never finishes", "slow to
// drain"): they run `readDaemonStream`'s real idle and connect timers with shortened limits, and leave
// wide margins so a loaded runner cannot make them flaky.
import assert from "node:assert/strict";
import test from "node:test";
import { runCli } from "../src/cli/index.ts";
import type { CliIo, WatchSeam } from "../src/cli/commands/index.ts";
import { WATCH_JSON_HEARTBEAT_MS, watchSessions, backoffMs, WATCH_BACKOFF_MAX_MS } from "../src/cli/commands/ls-watch.ts";
import { EventParser } from "../src/cli/daemon-stream.ts";
import { stripAnsi } from "../src/cli/present/style.ts";
import {
  SessionListQuerySchema,
  SessionStreamEventSchema,
  SessionWatchEventSchema,
  type SessionStreamEvent,
} from "../src/shared/home-dispatch-sessions.ts";
import { diffSessionStream, filterRows, orderRows, sessionRow } from "../src/server/home-dispatch/session-list.ts";
import type { Session } from "../src/shared/types.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const MINUTE = 60_000;
const ESC = String.fromCharCode(27);

function session(over: Record<string, unknown>): Session {
  return {
    id: "proc:ttys001:100:1", agent: "claude", runtime: "terminal", name: "adhoc-session", state: "idle",
    repoRoot: null, gitRoot: null, gitBranch: null, task: null, meta: null, cost: null, startedAt: null,
    firstSeen: NOW - 60 * MINUTE, lastSeen: NOW - 30 * MINUTE, lastActivity: null, ...over,
  } as unknown as Session;
}

const GRANITE = session({
  id: "sdk:granite", agent: "claude", runtime: "sdk", name: "sdk-granite", state: "working",
  repoRoot: "/work/mission-control", gitBranch: "feat/watch",
  task: { id: "task-1", title: "Watch the fleet", kind: "ship", callSign: "Granite" },
  meta: { model: "Opus 4.8" }, lastActivity: NOW - 2 * MINUTE,
});
const BASALT = session({
  id: "sdk:basalt", agent: "codex", runtime: "sdk", name: "sdk-basalt", state: "idle",
  repoRoot: "/work/other-repo", gitBranch: "main",
  task: { id: "task-2", title: "Other work", kind: "ship", callSign: "Basalt" }, lastActivity: NOW - 10 * MINUTE,
});
const FLINT = session({
  id: "sdk:flint", agent: "pi", runtime: "sdk", name: "sdk-flint", state: "working",
  repoRoot: "/work/mission-control", gitBranch: "main",
  task: { id: "task-3", title: "Third", kind: "ship", callSign: "Flint" }, lastActivity: NOW - MINUTE,
});

/** One open stream connection of the fake daemon. */
interface Connection {
  url: string;
  query: ReturnType<typeof SessionListQuerySchema.parse>;
  sent: Map<string, string>;
  controller: ReadableStreamDefaultController<Uint8Array>;
  closed: boolean;
}

/** A fake daemon: the list route, the stream route, and a way to change, drop and restore it. */
class FakeDaemon {
  sessions: Session[];
  needsYou = new Set<string>();
  /** Task ids of resident runs the daemon classifies as copilots. */
  copilots = new Set<string>();
  calls: string[] = [];
  connections: Connection[] = [];
  /** `down` answers like a stopped daemon; a number is an HTTP refusal. */
  mode: "up" | "down" | number = "up";
  private readonly encoder = new TextEncoder();
  constructor(sessions: Session[]) { this.sessions = sessions; }

  private rows() {
    return this.sessions.map((s) => sessionRow(s, {
      residentName: (taskId) => (s.task?.kind === "resident" ? taskId : null),
      residentIsCopilot: (taskId) => this.copilots.has(taskId),
      needsYou: this.needsYou,
    }));
  }

  private parseQuery(url: URL): Connection["query"] {
    const q = url.searchParams;
    return SessionListQuerySchema.parse({
      ...(q.get("all") ? { all: true } : {}),
      ...(q.getAll("kind").length ? { kind: q.getAll("kind") } : {}),
      ...(q.getAll("repo").length ? { repo: q.getAll("repo") } : {}),
      ...(q.getAll("state").length ? { state: q.getAll("state") } : {}),
      ...(q.getAll("provider").length ? { provider: q.getAll("provider") } : {}),
    });
  }

  private repoFilters(query: Connection["query"]) {
    return query.repo ? { names: query.repo.map((r) => r.toLowerCase()), roots: [] } : null;
  }

  fetch: NonNullable<CliIo["fetch"]> = async (url, init) => {
    this.calls.push(url);
    if (this.mode === "down") throw new TypeError("fetch failed");
    if (typeof this.mode === "number") return Response.json({ error: "no" }, { status: this.mode });
    const parsed = new URL(url);
    const query = this.parseQuery(parsed);
    if (parsed.pathname === "/dispatch/sessions") {
      return Response.json({ sessions: orderRows(filterRows(this.rows(), query, this.repoFilters(query), null)) });
    }
    if (parsed.pathname !== "/dispatch/sessions/stream") return new Response("{}", { status: 404 });
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => { controller = c; } });
    const connection: Connection = { url, query, sent: new Map(), controller, closed: false };
    this.connections.push(connection);
    init?.signal?.addEventListener("abort", () => { connection.closed = true; }, { once: true });
    // The first frame is the snapshot, exactly as the route sends it.
    const first = orderRows(filterRows(this.rows(), query, this.repoFilters(query), null));
    for (const row of first) connection.sent.set(row.sessionId, JSON.stringify(row));
    this.write(connection, { type: "snapshot", sessions: first });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  };

  private write(connection: Connection, event: SessionStreamEvent): void {
    SessionStreamEventSchema.parse(event);
    this.send(connection, `data: ${JSON.stringify(event)}\n\n`);
  }

  send(connection: Connection, text: string): void {
    if (!connection.closed) connection.controller.enqueue(this.encoder.encode(text));
  }

  /** The registry changed: every open connection gets what the daemon would send it. */
  publish(): void {
    for (const connection of this.connections) {
      if (connection.closed) continue;
      for (const event of diffSessionStream(this.rows(), { filters: connection.query, repoFilters: this.repoFilters(connection.query), hereRoot: null }, connection.sent)) {
        this.write(connection, event);
      }
    }
  }

  /** The stream ends under the client, as a daemon restart does. */
  drop(): void {
    for (const connection of this.connections) {
      if (connection.closed) continue;
      connection.closed = true;
      connection.controller.close();
    }
  }

  get live(): Connection[] { return this.connections.filter((c) => !c.closed); }
}

/** A watch seam the test drives by hand. */
class FakeWatch {
  readonly interrupt = new AbortController();
  columns: number | undefined = 200;
  rows: number | undefined = 40;
  sleeps: number[] = [];
  private pending: (() => void) | null = null;
  private ticks = new Set<() => void>();
  private beats = new Set<() => void>();
  private resizes = new Set<() => void>();
  seam: WatchSeam = {
    signal: this.interrupt.signal,
    size: () => ({ ...(this.columns !== undefined ? { columns: this.columns } : {}), ...(this.rows !== undefined ? { rows: this.rows } : {}) }),
    onResize: (listener) => { this.resizes.add(listener); return () => void this.resizes.delete(listener); },
    every: (ms, tick) => {
      const set = ms === WATCH_JSON_HEARTBEAT_MS ? this.beats : this.ticks;
      set.add(tick);
      return () => void set.delete(tick);
    },
    sleep: (ms, signal) => new Promise<void>((resolve) => {
      this.sleeps.push(ms);
      if (signal.aborted) return resolve();
      this.pending = resolve;
      signal.addEventListener("abort", () => resolve(), { once: true });
    }),
  };
  tick(): void { for (const tick of this.ticks) tick(); }
  /** The JSON heartbeat timer firing. */
  beat(): void { for (const beat of this.beats) beat(); }
  resize(columns: number): void { this.columns = columns; for (const listener of this.resizes) listener(); }
  /** Ends the current backoff wait, as time passing would. */
  wake(): void { const resolve = this.pending; this.pending = null; resolve?.(); }
  get waiting(): boolean { return this.pending !== null; }
  get listeners(): number { return this.ticks.size + this.beats.size + this.resizes.size; }
}

interface Rig {
  daemon: FakeDaemon;
  watch: FakeWatch;
  io: CliIo;
  out: string[];
  err: string[];
  clock: { now: number };
  done: Promise<number>;
}

function terminalIo(daemon: FakeDaemon, watch: FakeWatch, clock: { now: number }, over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: { MISSION_API_TOKEN: "test-token" },
    cwd: "/work/mission-control", stdinIsTty: true, stdoutIsTty: true, columns: 200, rows: 40,
    now: () => clock.now, fetch: daemon.fetch, watch: watch.seam, ...over,
  };
  return { io, out, err };
}

function start(args: string[], sessions: Session[] = [GRANITE, BASALT], over: Partial<CliIo> = {}): Rig {
  const daemon = new FakeDaemon(sessions);
  const watch = new FakeWatch();
  const clock = { now: NOW };
  const { io, out, err } = terminalIo(daemon, watch, clock, over);
  return { daemon, watch, io, out, err, clock, done: runCli(["ls", ...args], io) };
}

/** Lets the CLI's pending promise chains run; real I/O is faked, so a few turns settle everything. */
async function settle(): Promise<void> {
  for (let i = 0; i < 25; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (condition()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** The most recent frame the CLI drew, as plain lines. */
function screen(rig: Pick<Rig, "out">): string[] {
  const draws = rig.out.filter((chunk) => chunk.startsWith(`${ESC}[H`));
  const last = draws.at(-1);
  assert.ok(last, "something was drawn");
  return stripAnsi(last.slice(`${ESC}[H`.length).replace(new RegExp(`${ESC}\\[J$`), "").split(`${ESC}[K`).join("")).split("\n");
}

const tableNames = (lines: string[]) => lines.filter((l) => /^\S/.test(l) && !/^(NAME|STALE|\d+ session|No |\+)/.test(l)).map((l) => l.split(/\s{2,}/)[0]);

async function stop(rig: Rig): Promise<number> {
  rig.watch.interrupt.abort();
  return rig.done;
}

test("watch draws the table once the snapshot arrives and keeps it until Ctrl-C (spec: keeps the table on screen)", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.daemon.live.length === 1, "the stream to open");
  await until(() => rig.out.some((c) => c.includes("Granite")), "the table to be drawn");
  assert.equal(rig.out[0], `${ESC}[?1049h${ESC}[?25l`, "enters the alternate screen and hides the cursor");
  const lines = screen(rig);
  assert.match(lines[0]!, /^2 sessions {2}filters: none {2}connected$/);
  assert.match(lines[1]!, /^NAME\s+KIND\s+STATE\s+PROVIDER/);
  assert.deepEqual(tableNames(lines), ["Granite", "Basalt"]);
  assert.equal(rig.daemon.calls.every((u) => u.includes("/dispatch/sessions/stream")), true);
  assert.equal(await stop(rig), 0);
});

test("a session upsert from the stream adds or updates its row without a new list request (criterion 1)", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the first table");
  rig.daemon.sessions.push(FLINT);
  rig.daemon.publish();
  await until(() => rig.out.some((c) => c.includes("Flint")), "the added row");
  assert.deepEqual(tableNames(screen(rig)).sort(), ["Basalt", "Flint", "Granite"]);
  assert.match(screen(rig)[0]!, /^3 sessions/);

  rig.daemon.sessions = rig.daemon.sessions.map((s) => (s.id === BASALT.id ? { ...s, state: "working" } as Session : s));
  rig.daemon.publish();
  await until(() => /Basalt\s+task\s+working/.test(screen(rig).join("\n")), "the updated row");

  assert.equal(rig.daemon.calls.filter((u) => new URL(u).pathname === "/dispatch/sessions").length, 0, "no list request");
  assert.equal(rig.daemon.calls.length, 1, "one connection, nothing else");
  assert.equal(await stop(rig), 0);
});

test("an exited session stays listed until a removal event arrives, then disappears (criterion 2)", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the first table");
  rig.daemon.sessions = rig.daemon.sessions.map((s) => (s.id === GRANITE.id ? { ...s, state: "exited" } as Session : s));
  rig.daemon.publish();
  await until(() => /Granite\s+task\s+ended/.test(screen(rig).join("\n")), "the ended row");
  assert.deepEqual(tableNames(screen(rig)), ["Granite", "Basalt"], "still listed after it ended");
  assert.match(screen(rig)[0]!, /^2 sessions/);

  rig.daemon.sessions = rig.daemon.sessions.filter((s) => s.id !== GRANITE.id);
  rig.daemon.publish();
  await until(() => !screen(rig).join("\n").includes("Granite"), "the row to go");
  assert.deepEqual(tableNames(screen(rig)), ["Basalt"]);
  assert.match(screen(rig)[0]!, /^1 session /);
  assert.equal(await stop(rig), 0);
});

test("a stream that drops shows reconnecting and marks the table stale; a fresh snapshot replaces the rows and clears it (criterion 3)", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the first table");
  const openedBefore = rig.daemon.connections.length;
  rig.daemon.drop();
  await until(() => rig.watch.waiting, "the backoff wait");
  let lines = screen(rig);
  assert.match(lines[0]!, /reconnecting \(attempt 1, retry in 1s\)/);
  assert.match(lines[1]!, /^STALE: not current, last read /);
  assert.deepEqual(tableNames(lines), ["Granite", "Basalt"], "the last rows stay visible, marked, not blanked");
  assert.deepEqual(rig.watch.sleeps, [1000]);

  // The world moves on while the stream is down.
  rig.daemon.sessions = [GRANITE, FLINT];
  rig.watch.wake();
  await until(() => rig.daemon.connections.length === openedBefore + 1, "the reconnect");
  await until(() => !screen(rig).join("\n").includes("STALE"), "the stale mark to clear");
  lines = screen(rig);
  assert.match(lines[0]!, /connected$/);
  assert.deepEqual(tableNames(lines), ["Flint", "Granite"], "the fresh read replaced the rows (Basalt is gone)");
  assert.equal(await stop(rig), 0);
});

test("reconnect waits back off, and a snapshot resets them", async () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6, 7].map(backoffMs), [1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  assert.equal(backoffMs(40), WATCH_BACKOFF_MAX_MS);

  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the first table");
  rig.daemon.drop();
  await until(() => rig.watch.waiting, "the first wait");
  rig.daemon.mode = "down";
  rig.watch.wake();
  await until(() => rig.watch.sleeps.length === 2, "the second wait");
  rig.watch.wake();
  await until(() => rig.watch.sleeps.length === 3, "the third wait");
  assert.deepEqual(rig.watch.sleeps, [1000, 2000, 4000]);
  assert.match(screen(rig)[0]!, /reconnecting \(attempt 3, retry in 4s\)/);

  rig.daemon.mode = "up";
  rig.watch.wake();
  await until(() => screen(rig)[0]!.endsWith("connected"), "the connection to come back");
  rig.daemon.drop();
  await until(() => rig.watch.sleeps.length === 4, "a wait after the reset");
  assert.equal(rig.watch.sleeps[3], 1000, "a live connection reset the backoff");
  assert.equal(await stop(rig), 0);
});

test("a daemon that refuses ends the watch with exit 1, never a retry loop", async () => {
  const off = start(["--watch"]);
  off.daemon.mode = 404;
  assert.equal(await off.done, 1);
  assert.match(off.err.join(""), /^mctl ls: /);
  assert.equal(off.out.at(-1), `${ESC}[?25h${ESC}[?1049l`, "the terminal is restored before the message");

  const denied = start(["--watch"]);
  denied.daemon.mode = 401;
  assert.equal(await denied.done, 1);
  assert.match(denied.err.join(""), /refused the token/);

  const down = start(["--watch"]);
  down.daemon.mode = "down";
  assert.equal(await down.done, 1);
  assert.match(down.err.join(""), /did not answer/);
});

test("with the headless-mode preview off, --watch prints the same message mctl status prints and exits 1", async () => {
  const off = start(["--watch"], [GRANITE], { fetch: async () => Response.json({ error: "This feature is disabled.", feature: "headless-mode" }, { status: 404 }) });
  assert.equal(await off.done, 1);
  assert.match(off.err.join(""), /^mctl ls: headless mode is off \(run `mctl setup`, or turn on the headless-mode preview in Mission Control\)\n$/);
  assert.ok(off.out.every((c) => !c.includes("Granite")), "no table was drawn");
});

test("with filters set, sessions outside the filter never add rows, and one that stops matching leaves (criterion 4)", async () => {
  const rig = start(["--watch", "--state", "working", "--provider", "claude"], [GRANITE, BASALT, FLINT]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the first table");
  assert.deepEqual(tableNames(screen(rig)), ["Granite"], "Flint is another provider, Basalt is idle");
  assert.match(screen(rig)[0]!, /^1 session {2}filters: --state working --provider claude {2}connected$/);

  // Outside the filter: a new codex session, a new idle claude session, an update to Basalt.
  const outsiders = [
    session({ id: "sdk:new-codex", agent: "codex", runtime: "sdk", name: "new-codex", state: "working", lastActivity: NOW, task: { id: "t-nc", title: "nc", kind: "ship" } }),
    session({ id: "sdk:new-idle", agent: "claude", runtime: "sdk", name: "new-idle", state: "idle", lastActivity: NOW, task: { id: "t-ni", title: "ni", kind: "ship" } }),
  ];
  rig.daemon.sessions = [...rig.daemon.sessions.map((s) => (s.id === BASALT.id ? { ...s, lastActivity: NOW } as Session : s)), ...outsiders];
  const before = rig.out.length;
  rig.daemon.publish();
  await settle();
  assert.equal(rig.out.length, before, "nothing outside the filter produced a change");
  assert.deepEqual(tableNames(screen(rig)), ["Granite"]);

  // A shown row that stops matching leaves; one that starts matching comes in.
  rig.daemon.sessions = rig.daemon.sessions.map((s) => (s.id === GRANITE.id ? { ...s, state: "idle" } as Session : s.id === "sdk:new-idle" ? { ...s, state: "working" } as Session : s));
  rig.daemon.publish();
  await until(() => tableNames(screen(rig)).join() === "new-idle", "the filter to be re-applied");
  assert.ok(rig.daemon.live[0]!.url.includes("state=working") && rig.daemon.live[0]!.url.includes("provider=claude"), "the filters travel to the daemon");
  assert.equal(await stop(rig), 0);
});

test("an ended session joins only when --state names it; --all adds no ended row", async () => {
  const ended = session({
    id: "sdk:old", agent: "claude", runtime: "sdk", name: "old", state: "exited", lastActivity: NOW - MINUTE,
    task: { id: "task-old", title: "Old", kind: "ship" },
  });
  for (const flags of [[], ["--all"]]) {
    const plain = start(["--watch", ...flags], [GRANITE]);
    await until(() => plain.out.some((c) => c.includes("Granite")), "the table");
    plain.daemon.sessions = [GRANITE, ended];
    plain.daemon.publish();
    await settle();
    assert.deepEqual(tableNames(screen(plain)), ["Granite"], `an already-ended session is not added ${flags.join(" ")}`);
    assert.equal(await stop(plain), 0);
  }

  const named = start(["--watch", "--state", "ended"], [GRANITE]);
  await until(() => named.daemon.live.length === 1, "the stream to open");
  named.daemon.sessions = [GRANITE, ended];
  named.daemon.publish();
  await until(() => named.out.some((c) => c.includes("old")), "the ended row");
  assert.equal(await stop(named), 0);
});

test("--watch --residents sends kind=resident on the stream, and --watch --copilot adds and removes only copilot rows (criterion 5)", async () => {
  const resident = session({
    id: "sdk:res", agent: "claude", runtime: "sdk", name: "Shepherd", state: "idle", lastActivity: NOW - MINUTE,
    task: { id: "task-res", title: "loop", kind: "resident" },
  });
  const copilot = session({
    id: "sdk:cop", agent: "claude", runtime: "sdk", name: "Sidekick", state: "idle", lastActivity: NOW - MINUTE,
    task: { id: "task-cop", title: "loop", kind: "resident" },
  });
  const residents = start(["--watch", "--residents"], [GRANITE, resident]);
  await until(() => residents.daemon.live.length === 1, "the stream to open");
  assert.deepEqual(new URL(residents.daemon.live[0]!.url).searchParams.getAll("kind"), ["resident"]);
  assert.equal(new URL(residents.daemon.live[0]!.url).searchParams.has("all"), false);
  assert.equal(await stop(residents), 0);

  const rig = start(["--watch", "--copilot"], [GRANITE, resident]);
  rig.daemon.copilots.add("task-cop");
  await until(() => rig.daemon.live.length === 1, "the stream to open");
  assert.deepEqual(new URL(rig.daemon.live[0]!.url).searchParams.getAll("kind"), ["copilot"]);
  await settle();
  assert.deepEqual(tableNames(screen(rig)), [], "no task and no ordinary resident is a copilot");
  rig.daemon.sessions = [GRANITE, resident, copilot];
  rig.daemon.publish();
  await until(() => rig.out.some((c) => c.includes("Sidekick")), "the copilot row joins");
  assert.deepEqual(tableNames(screen(rig)), ["Sidekick"]);
  rig.daemon.sessions = [GRANITE, resident];
  rig.daemon.publish();
  await until(() => tableNames(screen(rig)).length === 0, "the copilot row leaves");
  assert.equal(await stop(rig), 0);
});

test("Ctrl-C restores the cursor and the screen, stops every timer, and exits 0 (criterion 5)", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the table");
  assert.ok(rig.watch.listeners > 0);
  assert.equal(await stop(rig), 0);
  assert.equal(rig.out.at(-1), `${ESC}[?25h${ESC}[?1049l`, "cursor shown and the normal screen back, last");
  assert.equal(rig.out.filter((c) => c.includes(`${ESC}[?25l`)).length, 1);
  assert.equal(rig.watch.listeners, 0, "no tick or resize listener is left");
  assert.deepEqual(rig.err, []);
  assert.ok(rig.daemon.connections.every((c) => c.closed), "the connection was closed");
});

test("Ctrl-C during a reconnect wait also exits 0 with the terminal restored", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the table");
  rig.daemon.drop();
  await until(() => rig.watch.waiting, "the backoff wait");
  assert.equal(await stop(rig), 0);
  assert.equal(rig.out.at(-1), `${ESC}[?25h${ESC}[?1049l`);
});

test("relative times keep ticking between events, and a resize lays the table out again", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the table");
  assert.match(screen(rig).find((l) => l.startsWith("Granite"))!, /2m ago/);
  rig.clock.now += 3 * MINUTE;
  rig.watch.tick();
  assert.match(screen(rig).find((l) => l.startsWith("Granite"))!, /5m ago/, "no event arrived, the time still advanced");

  const wide = Math.max(...screen(rig).map((l) => l.length));
  rig.watch.resize(60);
  const narrow = screen(rig);
  assert.ok(Math.max(...narrow.map((l) => l.length)) <= 60, "fits the new width");
  assert.ok(wide > 60);
  assert.match(narrow.join("\n"), /…/, "flexible columns were cut with an ellipsis");
  assert.equal(await stop(rig), 0);
});

test("-o wide applies to the watched table, and a short terminal clips rows with a count", async () => {
  const rig = start(["--watch", "-o", "wide"], [GRANITE, BASALT, FLINT]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the table");
  assert.match(screen(rig)[1]!, /RUNTIME\s+EFFORT\s+COST\s+CONTEXT\s+STARTED\s+ASK\s+REPO PATH/);
  rig.watch.rows = 4;
  rig.watch.tick();
  const lines = screen(rig);
  assert.equal(lines.length, 4);
  assert.match(lines.at(-1)!, /^\+\d+ more/);
  assert.equal(await stop(rig), 0);
});

test("a needs-you row shows its marker live", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the table");
  rig.daemon.needsYou = new Set([BASALT.id]);
  rig.daemon.publish();
  await until(() => /Basalt.*needs you/.test(screen(rig).join("\n")), "the marker");
  assert.match(tableNames(screen(rig))[0]!, /Basalt/, "and it sorts first");
  assert.equal(await stop(rig), 0);
});

test("on a terminal, state colors apply, and a stale table is dimmed (never drawn as current)", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.out.some((c) => c.includes("Granite")), "the table");
  const live = rig.out.filter((c) => c.startsWith(`${ESC}[H`)).at(-1)!;
  assert.ok(live.includes(`${ESC}[32mworking`), "working is green");
  rig.daemon.drop();
  await until(() => rig.watch.waiting, "the backoff wait");
  const stale = rig.out.filter((c) => c.startsWith(`${ESC}[H`)).at(-1)!;
  assert.ok(!stale.includes(`${ESC}[32m`), "no state color on stale rows");
  assert.ok(stale.includes(`${ESC}[2m`), "dimmed");
  assert.equal(await stop(rig), 0);

  const plain = start(["--watch", "--no-color"]);
  await until(() => plain.out.some((c) => c.includes("Granite")), "the table");
  const drawn = plain.out.filter((c) => c.startsWith(`${ESC}[H`)).at(-1)!;
  assert.equal(stripAnsi(drawn), drawn, "no color under --no-color");
  assert.equal(await stop(plain), 0);
});

test("--watch --json without a terminal writes one schema-valid object per change, per line, and nothing else (criterion 6)", async () => {
  const rig = start(["--watch", "--json"], [GRANITE, BASALT], { stdinIsTty: false, stdoutIsTty: false, columns: undefined, rows: undefined });
  await until(() => rig.out.length >= 1, "the snapshot line");
  rig.daemon.sessions = [...rig.daemon.sessions, FLINT];
  rig.daemon.publish();
  await until(() => rig.out.length >= 2, "the upsert line");
  rig.daemon.sessions = rig.daemon.sessions.filter((s) => s.id !== BASALT.id);
  rig.daemon.publish();
  await until(() => rig.out.length >= 3, "the remove line");
  rig.daemon.drop();
  await until(() => rig.out.length >= 4, "the reconnecting line");
  assert.equal(await stop(rig), 0);

  const lines = rig.out.join("").split("\n");
  assert.equal(lines.pop(), "", "newline terminated");
  assert.equal(lines.length, 4);
  const events = lines.map((line) => SessionWatchEventSchema.parse(JSON.parse(line)));
  assert.deepEqual(events.map((e) => e.type), ["snapshot", "upsert", "remove", "reconnecting"]);
  const snapshot = events[0]!;
  assert.ok(snapshot.type === "snapshot" && snapshot.sessions.map((s) => s.name).sort().join() === "Basalt,Granite");
  const upsert = events[1]!;
  assert.ok(upsert.type === "upsert" && upsert.session.sessionId === "sdk:flint" && upsert.session.taskId === "task-3");
  const removed = events[2]!;
  assert.ok(removed.type === "remove" && removed.sessionId === "sdk:basalt");
  assert.ok(rig.out.every((chunk) => !chunk.includes(ESC)), "no escape sequence in JSON mode");
  assert.deepEqual(rig.err, []);
});

test("--watch --json also works on a terminal and never draws", async () => {
  const rig = start(["--watch", "--json"]);
  await until(() => rig.out.length >= 1, "the snapshot line");
  assert.equal(await stop(rig), 0);
  assert.ok(rig.out.every((chunk) => chunk.startsWith("{") && !chunk.includes(ESC)));
});

test("--watch without a terminal and without --json is a usage error (exit 2, no request) (criterion 7)", async () => {
  for (const over of [{ stdinIsTty: false }, { stdoutIsTty: false }, { stdinIsTty: false, stdoutIsTty: false }]) {
    const rig = start(["--watch"], [GRANITE], over);
    assert.equal(await rig.done, 2, JSON.stringify(over));
    assert.match(rig.err.join(""), /--watch needs a terminal\. Add --json/);
    assert.deepEqual(rig.out, []);
    assert.deepEqual(rig.daemon.calls, [], "it never reached the daemon");
  }
  const short = start(["-w"], [GRANITE], { stdoutIsTty: false });
  assert.equal(await short.done, 2, "-w is --watch");
});

test("bad filters are still usage errors under --watch, and -w is accepted on a terminal", async () => {
  const bad = start(["-w", "--state", "sleeping"]);
  assert.equal(await bad.done, 2);
  assert.match(bad.err.join(""), /unknown state sleeping/);
  const good = start(["-w"]);
  await until(() => good.out.some((c) => c.includes("Granite")), "the table");
  assert.equal(await stop(good), 0);
});

test("an empty fleet says so in place and fills in when a session starts", async () => {
  const rig = start(["--watch"], []);
  await until(() => rig.out.some((c) => c.includes("No live sessions")), "the empty notice");
  assert.match(screen(rig)[0]!, /^0 sessions /);
  rig.daemon.sessions = [GRANITE];
  rig.daemon.publish();
  await until(() => rig.out.some((c) => c.includes("Granite")), "the new row");
  assert.equal(await stop(rig), 0);
});

test("a frame this mctl cannot read ends the watch with exit 1", async () => {
  const rig = start(["--watch"]);
  await until(() => rig.daemon.live.length === 1, "the stream");
  rig.daemon.send(rig.daemon.live[0]!, 'data: {"type":"mystery"}\n\n');
  assert.equal(await rig.done, 1);
  assert.match(rig.err.join(""), /not one this mctl reads/);
});

test("the event parser joins split chunks, ignores pings and comment-only blocks", () => {
  const parser = new EventParser();
  assert.deepEqual(parser.push('data: {"a"'), []);
  assert.deepEqual(parser.push(":1}\n\nevent: ping\ndata: \n\n"), ['{"a":1}']);
  assert.deepEqual(parser.push(": keepalive\n\ndata: x\r\n\r\n"), ["x"]);
});

test("--help documents --watch", async () => {
  const out: string[] = [];
  const code = await runCli(["ls", "--help"], { stdout: (t) => out.push(t), stderr: () => {}, env: {}, cwd: "/", stdinIsTty: false });
  assert.equal(code, 0);
  assert.match(out.join(""), /\[-w\|--watch\]/);
});

const PLAN = { path: "/dispatch/sessions/stream", filters: [], wide: false, json: false, color: false } as const;
const sleepFor = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("a stream that goes silent without closing is treated as dropped: reconnecting, table stale", async () => {
  const daemon = new FakeDaemon([GRANITE]);
  const watch = new FakeWatch();
  const { io, out } = terminalIo(daemon, watch, { now: NOW });
  const done = watchSessions(io, { ...PLAN, limits: { idleTimeoutMs: 40 } });
  await until(() => out.some((c) => c.includes("Granite")), "the table");
  assert.equal(daemon.live.length, 1);
  for (let i = 0; i < 100 && !watch.waiting; i++) await sleepFor(10);
  assert.ok(watch.waiting, "the idle watchdog fired and the backoff started");
  const lines = screen({ out });
  assert.match(lines[0]!, /reconnecting \(attempt 1, retry in 1s\)/);
  assert.match(lines[1]!, /^STALE: not current/);
  assert.deepEqual(daemon.live, [], "the silent connection was closed by the client");
  watch.interrupt.abort();
  assert.equal(await done, 0);
});

test("bytes arriving, even only pings, reset the idle watchdog", async () => {
  const daemon = new FakeDaemon([GRANITE]);
  const watch = new FakeWatch();
  const { io, out } = terminalIo(daemon, watch, { now: NOW });
  const done = watchSessions(io, { ...PLAN, limits: { idleTimeoutMs: 300 } });
  await until(() => daemon.live.length === 1 && out.some((c) => c.includes("Granite")), "the table");
  for (let i = 0; i < 8; i++) {
    await sleepFor(50);
    daemon.send(daemon.live[0]!, "event: ping\ndata: \n\n");
  }
  assert.equal(watch.waiting, false, "400ms of pings never reached the 300ms limit");
  assert.match(screen({ out })[0]!, /connected$/);
  watch.interrupt.abort();
  assert.equal(await done, 0);
});

test("a daemon that never accepts the connection is unreachable at start: exit 1", async () => {
  const daemon = new FakeDaemon([GRANITE]);
  const watch = new FakeWatch();
  const hang: NonNullable<CliIo["fetch"]> = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
  });
  const { io, err } = terminalIo(daemon, watch, { now: NOW }, { fetch: hang });
  assert.equal(await watchSessions(io, { ...PLAN, limits: { connectTimeoutMs: 30 } }), 1);
  assert.match(err.join(""), /did not answer/);
});

test("status, stale and overflow lines are cut to the terminal width so nothing wraps and the height count holds", async () => {
  const rig = start(["--watch", "--repo", "a-very-long-repository-name-that-keeps-going", "--state", "working", "--state", "idle"], [GRANITE, BASALT, FLINT]);
  rig.watch.columns = 40;
  rig.watch.rows = 5;
  await until(() => rig.daemon.live.length === 1, "the stream");
  rig.watch.tick();
  assert.ok(screen(rig).every((l) => l.length <= 40), "live frame fits");
  rig.daemon.drop();
  await until(() => rig.watch.waiting, "the backoff wait");
  const stale = screen(rig);
  assert.ok(stale.every((l) => l.length <= 40), `stale frame fits: ${JSON.stringify(stale)}`);
  assert.ok(stale.length <= 5);
  assert.match(stale[0]!, /…$/, "the status line was cut with an ellipsis");
  assert.equal(await stop(rig), 0);

  const crowded = start(["--watch"], [GRANITE, BASALT, FLINT]);
  crowded.watch.columns = 60;
  crowded.watch.rows = 4;
  await until(() => crowded.out.some((c) => c.includes("KIND")), "the table");
  crowded.watch.tick();
  const lines = screen(crowded);
  assert.equal(lines.length, 4);
  assert.ok(lines.every((l) => l.length <= 60), JSON.stringify(lines));
  assert.match(lines[3]!, /^\+\d+ more/, "the overflow line fits and says what is hidden");
  assert.equal(await stop(crowded), 0);
});

test("a JSON reader that falls behind pauses the stream, and Ctrl-C ends the wait", async () => {
  let release!: () => void;
  let blocked = false;
  const waitForDrain = (signal: AbortSignal) => {
    if (!blocked) return Promise.resolve();
    return new Promise<void>((resolve) => {
      release = () => { blocked = false; resolve(); };
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
  const rig = start(["--watch", "--json"], [GRANITE], { stdinIsTty: false, stdoutIsTty: false, columns: undefined, rows: undefined, waitForDrain });
  await until(() => rig.out.length === 1, "the snapshot line");
  blocked = true;
  rig.daemon.sessions = [GRANITE, BASALT];
  rig.daemon.publish();
  await until(() => rig.out.length === 2, "the line written before the reader stalled");
  rig.daemon.sessions = [GRANITE, BASALT, FLINT];
  rig.daemon.publish();
  rig.daemon.sessions = [GRANITE, FLINT];
  rig.daemon.publish();
  await settle();
  assert.equal(rig.out.length, 2, "nothing more is read or written while stdout is backed up");
  release();
  await until(() => rig.out.length >= 4, "the queued lines after the reader caught up");

  blocked = true;
  rig.daemon.sessions = [GRANITE];
  rig.daemon.publish();
  await settle();
  rig.daemon.sessions = [];
  rig.daemon.publish();
  assert.equal(await stop(rig), 0, "Ctrl-C ends the drain wait and the watch");
});

test("--here outside a repository under --watch is the same usage error (exit 2) as without it, printed after the screen is restored", async () => {
  const refuse: NonNullable<CliIo["fetch"]> = async () => Response.json({ error: "not in a repository", code: "not-in-repository" }, { status: 400 });
  const rig = start(["--watch", "--here"], [GRANITE], { fetch: refuse, cwd: "/tmp/not-a-repo" });
  assert.equal(await rig.done, 2);
  assert.match(rig.err.join(""), /--here needs a repository, and \/tmp\/not-a-repo is not inside one/);
  assert.equal(rig.out.at(-1), `${ESC}[?25h${ESC}[?1049l`, "the screen was restored first");

  const json = start(["--watch", "--json", "--here"], [GRANITE], { fetch: refuse, cwd: "/tmp/not-a-repo", stdinIsTty: false, stdoutIsTty: false });
  assert.equal(await json.done, 2);
  assert.deepEqual(json.out, []);
});

test("in JSON mode an idle watch writes a heartbeat line so a closed pipe is noticed, and a drawn watch writes none", async () => {
  const rig = start(["--watch", "--json"], [GRANITE], { stdinIsTty: false, stdoutIsTty: false, columns: undefined, rows: undefined });
  await until(() => rig.out.length === 1, "the snapshot line");
  rig.watch.beat();
  rig.watch.beat();
  assert.equal(rig.out.length, 3, "one line per heartbeat, with no change from the daemon");
  const events = rig.out.map((line) => SessionWatchEventSchema.parse(JSON.parse(line)));
  assert.deepEqual(events.map((e) => e.type), ["snapshot", "heartbeat", "heartbeat"]);
  assert.equal(await stop(rig), 0);
  assert.equal(rig.watch.listeners, 0, "the heartbeat timer is cancelled with the rest");

  const drawn = start(["--watch"]);
  await until(() => drawn.out.some((c) => c.includes("Granite")), "the table");
  const before = drawn.out.length;
  drawn.watch.beat();
  assert.equal(drawn.out.length, before, "no heartbeat when drawing a table");
  assert.equal(await stop(drawn), 0);
});

test("a refusal whose body never finishes still reports its status and exits 1", async () => {
  const daemon = new FakeDaemon([GRANITE]);
  const watch = new FakeWatch();
  const stalled: NonNullable<CliIo["fetch"]> = async () => new Response(new ReadableStream<Uint8Array>({ start: () => {} }), { status: 404 });
  const { io, err } = terminalIo(daemon, watch, { now: NOW }, { fetch: stalled });
  assert.equal(await watchSessions(io, { ...PLAN, limits: { connectTimeoutMs: 40 } }), 1);
  assert.match(err.join(""), /the daemon answered HTTP 404/);
});

test("a consumer that is slow to drain does not trip the idle watchdog or force a reconnect", async () => {
  let release!: () => void;
  let blocked = false;
  const waitForDrain = (signal: AbortSignal) => {
    if (!blocked) return Promise.resolve();
    return new Promise<void>((resolve) => {
      release = () => { blocked = false; resolve(); };
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
  const daemon = new FakeDaemon([GRANITE]);
  const watch = new FakeWatch();
  const clock = { now: NOW };
  const { io, out } = terminalIo(daemon, watch, clock, { stdinIsTty: false, stdoutIsTty: false, waitForDrain });
  blocked = true;
  const done = watchSessions(io, { ...PLAN, json: true, limits: { idleTimeoutMs: 200 } });
  await until(() => out.length === 1, "the snapshot line, then a stalled reader");
  await sleepFor(600);
  assert.equal(watch.waiting, false, "the stalled reader did not look like a dropped stream");
  assert.equal(daemon.connections.length, 1, "no second connection");
  release();
  await sleepFor(10);
  daemon.sessions = [GRANITE, BASALT];
  daemon.publish();
  await until(() => out.length === 2, "the next change after the reader caught up");
  assert.deepEqual(out.map((l) => SessionWatchEventSchema.parse(JSON.parse(l)).type), ["snapshot", "upsert"]);
  watch.interrupt.abort();
  assert.equal(await done, 0);
});

test("a stream that closes before its first snapshot is a startup failure: exit 1 with the terminal restored", async () => {
  const daemon = new FakeDaemon([GRANITE]);
  const watch = new FakeWatch();
  const empty: NonNullable<CliIo["fetch"]> = async () => new Response(new ReadableStream<Uint8Array>({ start: (c) => c.close() }), { status: 200 });
  const { io, out, err } = terminalIo(daemon, watch, { now: NOW }, { fetch: empty });
  assert.equal(await watchSessions(io, { ...PLAN }), 1);
  assert.match(err.join(""), /closed the event stream before it sent any sessions/);
  assert.equal(out.at(-1), `${ESC}[?25h${ESC}[?1049l`);
  assert.deepEqual(watch.sleeps, [], "it did not enter a reconnect loop");
});

test("Ctrl-C while a refusal body is still pending exits 0, not 1", async () => {
  const daemon = new FakeDaemon([GRANITE]);
  const watch = new FakeWatch();
  const stalled: NonNullable<CliIo["fetch"]> = async (_url, init) => {
    const body = new ReadableStream<Uint8Array>({ start: (c) => { init?.signal?.addEventListener("abort", () => c.error(new DOMException("aborted", "AbortError")), { once: true }); } });
    return new Response(body, { status: 404 });
  };
  const { io } = terminalIo(daemon, watch, { now: NOW }, { fetch: stalled });
  const done = watchSessions(io, { ...PLAN });
  await settle();
  watch.interrupt.abort();
  assert.equal(await done, 0);
});

test("a status line of wide characters is cut by terminal cells, not code units", async () => {
  const wide = "界".repeat(30);
  const rig = start(["--watch", "--repo", wide], [GRANITE]);
  rig.watch.columns = 80;
  await until(() => rig.daemon.live.length === 1, "the stream");
  rig.watch.tick();
  const status = screen(rig)[0]!;
  const cells = [...status].reduce((sum, ch) => sum + (/[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\uff00-\uff60]/.test(ch) ? 2 : 1), 0);
  assert.ok(cells <= 80, "the status line is " + cells + " cells wide");
  assert.match(status, /…$/);
  assert.equal(await stop(rig), 0);
});
