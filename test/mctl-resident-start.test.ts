// `mctl resident start`, `mctl resident ls` and `mctl resident create --start`. Each runs through
// the CLI's injectable IO and fetch seam against a fake daemon. The fake validates every launch
// body with the real request schema and answers with the real answer schema, so neither the test
// nor the command holds a copy of a rule. The daemon's half (pinning, the grant and the surface it
// records) is in `residents-cli-control.test.ts`.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { CliIo } from "../src/cli/commands/index.ts";
import { runCli, usageText } from "../src/cli/index.ts";
import { stripAnsi } from "../src/cli/present/style.ts";
import { reposCatalog } from "../src/server/home-dispatch/catalog.ts";
import {
  CliResidentLaunchAnswerSchema,
  CliResidentLaunchRequestSchema,
  ResidentRosterAnswerSchema,
  SESSION_CONTROL_NOT_ALLOWED,
  type CliResidentLaunchAnswer,
  type ResidentRosterEntry,
} from "../src/shared/home-dispatch-resident-profiles.ts";
import { CreateResidentProfileSchema } from "../src/shared/protocol.ts";
import { tempDir } from "./temp-root.mjs";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const ESC = String.fromCharCode(27);
const REPOS = ["/work/mission-control", "/work/other-repo"];

function entry(over: Partial<ResidentRosterEntry> & Pick<ResidentRosterEntry, "id" | "name">): ResidentRosterEntry {
  return {
    builtIn: false, revision: 3, mode: "on-call", agent: "claude", model: null, repository: "/work/mission-control",
    allowsSessionControl: false, status: "not-running", nextWakeAt: null, runId: null, taskId: null, ...over,
  };
}

const SHEPHERD = entry({
  id: "builtin:agent-shepherd", name: "Agent Shepherd", builtIn: true, mode: "loop", model: "opus", allowsSessionControl: true,
  status: "standing-by", nextWakeAt: NOW + 5 * 60_000, runId: "run-9", taskId: "task-9", revision: 7,
});
const GARDENER = entry({ id: "profile-1", name: "Doc Gardener", status: "running", runId: "run-1", taskId: "task-1" });
const BUILDER = entry({ id: "profile-2", name: "Builder", mode: "loop", agent: "codex", model: "gpt-5", status: "paused", allowsSessionControl: true, repository: null });
const IDLE = entry({ id: "profile-3", name: "Idle Helper", status: "not-running" });

interface Daemon {
  profiles: ResidentRosterEntry[];
  calls: string[];
  /** Every launch body, exactly as sent. */
  launches: Array<Record<string, unknown>>;
  flagOff?: boolean;
  /** The first N launch requests answer `pending`; the replay then settles. */
  pendingFirst?: number;
  /** A launch the daemon refuses once it is a run: its reason. */
  failWith?: string;
  /** Created profiles, by name. */
  created: string[];
  /** The launch request with this 1-based number gets no HTTP answer at all. */
  dropLaunchAt?: number;
  /** Each launch request takes this long on the clock the CLI reads. */
  launchTakes?: { ms: number; advance: (ms: number) => void };
  /** A requested grant the daemon did not apply: left off, or authorized and not yet applied. */
  grant?: "dropped" | "pending";
}

function daemon(over: Partial<Daemon> = {}): Daemon {
  return { profiles: [SHEPHERD, GARDENER, BUILDER, IDLE], calls: [], launches: [], created: [], ...over };
}

function fakeFetch(d: Daemon): NonNullable<CliIo["fetch"]> {
  let pending = d.pendingFirst ?? 0;
  return async (url, init) => {
    const parsed = new URL(url);
    const method = init?.method ?? "GET";
    d.calls.push(`${method} ${parsed.pathname}`);
    const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
    if (d.flagOff) return reply(404, { error: "This feature is disabled.", feature: "headless-mode" });
    if (parsed.pathname === "/dispatch/residents/profiles" && method === "GET") return reply(200, { profiles: d.profiles });
    if (parsed.pathname === "/dispatch/residents/profile-defaults" && method === "GET") {
      const { residentNewProfileDefaults } = await import("../src/shared/residents.ts");
      return reply(200, { defaults: residentNewProfileDefaults() });
    }
    const catalog = /^\/dispatch\/catalog\/(.+)$/.exec(parsed.pathname)?.[1];
    if (catalog === "repos") {
      const path = parsed.searchParams.get("path");
      const holds = (dir: string | null) => REPOS.find((r) => dir === r || dir?.startsWith(r + "/")) ?? null;
      return reply(200, reposCatalog(REPOS, holds(parsed.searchParams.get("here")), parsed.searchParams.has("path") ? holds(path) : undefined));
    }
    if (parsed.pathname === "/dispatch/residents/profiles" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as unknown;
      const checked = CreateResidentProfileSchema.safeParse(body);
      if (!checked.success) return reply(400, { error: checked.error.message });
      const settings = checked.data.settings;
      d.created.push(settings.identity.name);
      const profile = { id: "profile-new", name: settings.identity.name, revision: 1, archivedAt: null, createdAt: NOW, updatedAt: NOW, settings };
      d.profiles.push(entry({ id: "profile-new", name: settings.identity.name, revision: 1, allowsSessionControl: settings.authority.controlOtherSessions === true }));
      return reply(201, { profile });
    }
    const launch = /^\/dispatch\/residents\/profiles\/([^/]+)\/launch$/.exec(parsed.pathname);
    if (launch && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      d.launches.push(body);
      d.launchTakes?.advance(d.launchTakes.ms);
      if (d.dropLaunchAt === d.launches.length) throw new Error("socket closed");
      const checked = CliResidentLaunchRequestSchema.safeParse(body);
      if (!checked.success) return reply(400, { error: checked.error.message });
      const profile = d.profiles.find((p) => p.id === decodeURIComponent(launch[1]!));
      if (!profile) return reply(404, { error: "no such resident profile" });
      if (checked.data.controlSessions && !profile.allowsSessionControl) return reply(409, { error: SESSION_CONTROL_NOT_ALLOWED });
      const granted = checked.data.controlSessions && d.grant === undefined;
      const answer: CliResidentLaunchAnswer = {
        state: d.failWith ? "failed" : pending-- > 0 ? "pending" : "launched",
        profileId: profile.id, profileName: profile.name, revision: profile.revision, runId: "run-new", taskId: "task-new",
        callSign: "Nova", mode: profile.mode,
        repository: checked.data.repoRoot === undefined ? profile.repository : checked.data.repoRoot,
        controlSessions: granted, controlPending: d.grant === "pending", controlSurface: granted ? "cli" : null, error: d.failWith ?? null,
      };
      return reply(200, answer);
    }
    return reply(404, {});
  };
}

interface Run { code: number; out: string; err: string; slept: number[]; picked: string[] }

async function run(d: Daemon, argv: string[], options: { tty?: boolean; choices?: Array<number | null>; env?: Record<string, string>; columns?: number; stdin?: string; cwd?: string; stderrRedirected?: boolean } = {}): Promise<Run> {
  let out = "";
  let err = "";
  const slept: number[] = [];
  const picked: string[] = [];
  const choices = [...(options.choices ?? [])];
  const tty = options.tty === true;
  const io: CliIo = {
    stdout: (t) => void (out += t),
    stderr: (t) => void (err += t),
    env: { MISSION_API_TOKEN: "token", ...options.env },
    cwd: options.cwd ?? "/work/mission-control",
    stdinIsTty: tty,
    stdoutIsTty: tty,
    stderrIsTty: options.stderrRedirected === true ? false : tty,
    ...(options.columns !== undefined ? { columns: options.columns } : {}),
    now: () => NOW,
    sleep: async (ms) => void slept.push(ms),
    fetch: fakeFetch(d),
    ...(tty ? {
      pick: async (prompt, items) => { picked.push(prompt + ": " + items.map((i) => i.label).join(", ")); return choices.shift() ?? null; },
      ask: async () => null,
    } : {}),
    ...(options.stdin !== undefined ? { readStdin: async () => options.stdin! } : {}),
  };
  const code = await runCli(["resident", ...argv], io);
  return { code, out, err, slept, picked };
}

const sent = (d: Daemon) => d.launches.at(-1)!;
const launchCalls = (d: Daemon) => d.calls.filter((c) => c.endsWith("/launch"));

test("1. start sends one launch for the profile by id and exits 0 once it is running", async () => {
  const d = daemon();
  const r = await run(d, ["start", "Doc Gardener"]);
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(launchCalls(d), ["POST /dispatch/residents/profiles/profile-1/launch"]);
  assert.match(String(sent(d).requestId), /^mctl-resident-/);
  assert.match(r.out, /^Started resident Doc Gardener \(Nova\)$/m);
  // The summary names the revision the daemon pinned, which is the profile's current one.
  assert.match(r.out, /^ {2}Profile\s+Doc Gardener, revision 3$/m);
  assert.equal(r.err, "");
  // Names match in any letter case, and a built-in starts by its display name too.
  const again = await run(daemon(), ["start", "agent SHEPHERD"]);
  assert.equal(again.code, 0, again.err);
  const bySlug = await run(daemon(), ["start", "Agent-Shepherd"]);
  assert.equal(bySlug.code, 0, bySlug.err);
  const byId = await run(daemon(), ["start", "builtin:agent-shepherd"]);
  assert.equal(byId.code, 0, byId.err);
  assert.match(again.out, /revision 7/);
});

test("1b. a launch still starting is replayed with the same request id until it settles", async () => {
  const d = daemon({ pendingFirst: 2 });
  const r = await run(d, ["start", "Builder"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(d.launches.length, 3);
  assert.equal(new Set(d.launches.map((b) => b.requestId)).size, 1, "a replay reads the same launch, it never starts another");
  assert.equal(r.slept.length, 2);
  // One that never settles stops waiting and exits 1.
  const stuck = daemon({ pendingFirst: 10_000 });
  let clock = NOW;
  let err = "";
  const code = await runCli(["resident", "start", "Builder"], {
    stdout: () => undefined, stderr: (t) => void (err += t), env: { MISSION_API_TOKEN: "t" }, cwd: "/", stdinIsTty: false,
    now: () => clock, sleep: async (ms) => void (clock += ms), fetch: fakeFetch(stuck),
  });
  assert.equal(code, 3, "still starting is exit 3, as for mctl run");
  assert.match(err, /Builder is still starting after 120 seconds/);
});

test("2. --no-repo and --repo reach the launch request as given, and a bare start sends neither", async () => {
  const bare = daemon();
  await run(bare, ["start", "Doc Gardener"]);
  assert.equal("repoRoot" in sent(bare), false, "the daemon fills the profile's own repository");

  const none = daemon();
  const noRepo = await run(none, ["start", "Doc Gardener", "--no-repo"]);
  assert.equal(noRepo.code, 0, noRepo.err);
  assert.equal(sent(none).repoRoot, null);
  assert.match(noRepo.out, /^ {2}Repository\s+none \(a private working directory\)$/m);

  const named = daemon();
  const repo = await run(named, ["start", "Doc Gardener", "--repo", "other-repo"]);
  assert.equal(repo.code, 0, repo.err);
  assert.equal(sent(named).repoRoot, "/work/other-repo");

  const byPath = daemon();
  await run(byPath, ["start", "Doc Gardener", "--repo", "/work/other-repo"]);
  assert.equal(sent(byPath).repoRoot, "/work/other-repo");

  const both = daemon();
  const conflict = await run(both, ["start", "Doc Gardener", "--repo", "other-repo", "--no-repo"]);
  assert.equal(conflict.code, 2);
  assert.deepEqual(both.launches, []);
  const unknown = await run(daemon(), ["start", "Doc Gardener", "--repo", "nope"]);
  assert.equal(unknown.code, 2);
  assert.match(unknown.err, /nope/);
});

test("run-only instructions come from --instructions-file or stdin", async () => {
  const dir = tempDir("mctl-resident-start-");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "today.md"), "Only look at the docs folder.");
  const d = daemon();
  const r = await run(d, ["start", "Doc Gardener", "--instructions-file", "today.md"], { cwd: dir });
  assert.equal(r.code, 0, r.err);
  assert.equal(sent(d).instructions, "Only look at the docs folder.");
  const piped = daemon();
  await run(piped, ["start", "Doc Gardener", "--instructions-file", "-"], { stdin: "From stdin." });
  assert.equal(sent(piped).instructions, "From stdin.");
  const missing = await run(daemon(), ["start", "Doc Gardener", "--instructions-file", "nope.md"], { cwd: dir });
  assert.equal(missing.code, 2);
});

test("3. a profile that allows session control, started with --control-sessions, reports the grant in the summary and --json", async () => {
  const d = daemon();
  const r = await run(d, ["start", "Builder", "--control-sessions"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(sent(d).controlSessions, true);
  assert.match(r.out, /^ {2}Session control {2}on, granted by --control-sessions on this launch$/m);
  assert.match(r.out, /Session control is granted: this resident can read and steer your other live sessions/);
  assert.ok(!r.out.includes(ESC), "plain output carries no escape sequence");

  const json = daemon();
  const j = await run(json, ["start", "Builder", "--control-sessions", "--json"]);
  assert.equal(j.code, 0, j.err);
  const answer = CliResidentLaunchAnswerSchema.parse(JSON.parse(j.out));
  assert.equal(answer.controlSessions, true);
  assert.equal(answer.controlSurface, "cli");
  assert.equal(j.out.trim().split("\n").length, 1, "stdout carries only the JSON");

  // On a terminal the grant is drawn in the accent color, the one that means "waiting on you".
  const tty = await run(daemon(), ["start", "Builder", "--control-sessions"], { tty: true });
  assert.ok(tty.out.includes(ESC + "[1m" + ESC + "[33mSession control is granted"));
  assert.match(stripAnsi(tty.out), /Session control is granted/);
  const noColor = await run(daemon(), ["start", "Builder", "--control-sessions", "--no-color"], { tty: true });
  assert.ok(!noColor.out.includes(ESC));
});

test("4. the same profile started without the flag runs without control, and the summary names the flag", async () => {
  const d = daemon();
  const r = await run(d, ["start", "Builder"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(sent(d).controlSessions, false);
  assert.match(r.out, /^ {2}Session control {2}off$/m);
  assert.match(r.out, /The profile allows session control, but this launch did not grant it\. Add --control-sessions to grant it: mctl resident start Builder --control-sessions/);
  const json = CliResidentLaunchAnswerSchema.parse(JSON.parse((await run(daemon(), ["start", "Builder", "--json"])).out));
  assert.equal(json.controlSessions, false);
  assert.equal(json.controlSurface, null);
  // A profile that does not allow it has nothing to offer, so the summary stays quiet about the flag.
  const plain = await run(daemon(), ["start", "Doc Gardener"]);
  assert.doesNotMatch(plain.out, /--control-sessions/);
  // Never implied: no config value or environment variable turns it on.
  const env = daemon();
  await run(env, ["start", "Builder"], { env: { MISSION_CONTROL_SESSIONS: "1", MCTL_CONTROL_SESSIONS: "1", CONTROL_SESSIONS: "true" } });
  assert.equal(sent(env).controlSessions, false);
});

test("5. --control-sessions on a profile that does not allow it exits 1 with the reason and sends no launch", async () => {
  const d = daemon();
  const r = await run(d, ["start", "Doc Gardener", "--control-sessions"]);
  assert.equal(r.code, 1);
  assert.equal(r.err, `mctl resident start: ${SESSION_CONTROL_NOT_ALLOWED}\n`);
  assert.match(r.err, /Turn on Control other sessions under Authority/);
  assert.deepEqual(launchCalls(d), []);
  assert.equal(r.out, "");
});

test("a launch the daemon refuses once it is a run exits 1 with its reason; a name it cannot find exits 2", async () => {
  const failed = await run(daemon({ failWith: "Claude Code is not signed in" }), ["start", "Doc Gardener"]);
  assert.equal(failed.code, 1);
  assert.equal(failed.err, "mctl resident start: Claude Code is not signed in\n");
  assert.equal(failed.out, "");
  const miss = await run(daemon(), ["start", "Doc Gardner"]);
  assert.equal(miss.code, 2);
  assert.match(miss.err, /Did you mean doc-gardener\?/);
  assert.match(miss.err, /agent-shepherd/);
  const none = await run(daemon(), ["start"]);
  assert.equal(none.code, 2);
  assert.match(none.err, /missing the profile name/);
  const extra = await run(daemon(), ["start", "Builder", "--bogus"]);
  assert.equal(extra.code, 2);
});

test("with no name on a terminal it opens a picker, and cancelling it exits 130", async () => {
  const d = daemon();
  const picked = await run(d, ["start"], { tty: true, choices: [2] });
  assert.equal(picked.code, 0, picked.err);
  assert.match(picked.picked[0]!, /Agent Shepherd, Doc Gardener, Builder, Idle Helper/);
  assert.equal(d.calls.at(-1), "POST /dispatch/residents/profiles/profile-2/launch");
  const cancelled = await run(daemon(), ["start"], { tty: true, choices: [null] });
  assert.equal(cancelled.code, 130);
});

test("the spinner draws on stderr for a terminal, and never for a pipe or --json", async () => {
  const tty = await run(daemon(), ["start", "Doc Gardener"], { tty: true });
  assert.match(tty.err, /Starting Doc Gardener/);
  assert.doesNotMatch(tty.out, /Starting/);
  const piped = await run(daemon(), ["start", "Doc Gardener"]);
  assert.equal(piped.err, "");
  const json = await run(daemon(), ["start", "Doc Gardener", "--json"], { tty: true });
  assert.equal(json.err, "");
  const redirected = await run(daemon(), ["start", "Doc Gardener"], { tty: true, stderrRedirected: true });
  assert.equal(redirected.err, "", "stderr redirected to a file gets no animation or escape sequence");
});

test("with headless mode off it prints the message mctl status prints and exits 1, for start and ls", async () => {
  for (const argv of [["start", "Doc Gardener"], ["ls"]]) {
    const d = daemon({ flagOff: true });
    const r = await run(d, argv);
    assert.equal(r.code, 1, argv.join(" "));
    assert.match(r.err, /^mctl resident (start|ls): headless mode is off/);
    assert.deepEqual(d.launches, []);
  }
});

test("9. an archived profile is not on the roster, so its name is not resolvable for start", async () => {
  // The daemon's roster lists only live profiles (a test of its handler is in residents-cli-control.test.ts).
  const d = daemon({ profiles: [GARDENER] });
  const r = await run(d, ["start", "Retired Helper"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /Retired Helper/);
  assert.deepEqual(launchCalls(d), []);
});

test("7. create --start reports the created profile and the started resident", async () => {
  const created = await run(daemon({ profiles: [] }), ["create", "Night Owl", "--instructions-file", "-", "--start"], { stdin: "Watch the logs." });
  assert.equal(created.code, 0, created.err);
  assert.match(created.out, /^Created resident profile Night Owl$/m);
  assert.match(created.out, /^Started resident Night Owl \(Nova\)$/m);
  assert.ok(created.out.indexOf("Created resident profile") < created.out.indexOf("Started resident"));
  assert.doesNotMatch(created.out, /^Next:/m, "the next step is already taken");

  const json = daemon({ profiles: [] });
  const j = await run(json, ["create", "Night Owl", "--instructions-file", "-", "--start", "--json"], { stdin: "Watch the logs." });
  assert.equal(j.code, 0, j.err);
  const parsed = JSON.parse(j.out) as { created: { name: string }; started: unknown };
  assert.equal(parsed.created.name, "Night Owl");
  assert.equal(CliResidentLaunchAnswerSchema.parse(parsed.started).profileName, "Night Owl");
});

test("7b. create --start --control-sessions sets the profile permission and grants it at launch", async () => {
  const d = daemon({ profiles: [] });
  const r = await run(d, ["create", "Night Owl", "--instructions-file", "-", "--start", "--control-sessions"], { stdin: "Watch the logs." });
  assert.equal(r.code, 0, r.err);
  assert.equal(sent(d).controlSessions, true);
  assert.match(r.out, /This profile allows control of other sessions\./);
  assert.match(r.out, /Session control is granted/);
});

test("7c. a failed start exits 1 and says the profile was kept", async () => {
  const d = daemon({ profiles: [], failWith: "Claude Code is not signed in" });
  const r = await run(d, ["create", "Night Owl", "--instructions-file", "-", "--start"], { stdin: "Watch the logs." });
  assert.equal(r.code, 1);
  assert.deepEqual(d.created, ["Night Owl"]);
  assert.match(r.out, /^Created resident profile Night Owl$/m);
  assert.match(r.err, /the profile Night Owl was created and kept, but it did not start: Claude Code is not signed in/);
  assert.match(r.err, /Start it later with: mctl resident start "Night Owl"/);
  const json = await run(daemon({ profiles: [], failWith: "boom" }), ["create", "Night Owl", "--instructions-file", "-", "--start", "--json"], { stdin: "x" });
  assert.equal(json.code, 1);
  const parsed = JSON.parse(json.out) as { created: { name: string }; started: unknown; error: string };
  assert.equal(parsed.created.name, "Night Owl");
  assert.equal(parsed.started, null);
  assert.equal(parsed.error, "boom");
});

test("8. ls shows built-in and custom profiles with live status and the next wake", async () => {
  const r = await run(daemon(), ["ls"]);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.trimEnd().split("\n");
  assert.match(lines[0]!, /^NAME\s+MODE\s+PROVIDER\s+MODEL\s+REPOSITORY\s+KIND\s+STATUS\s+NEXT WAKE$/);
  const row = (name: string) => lines.find((l) => l.startsWith(name))!;
  assert.match(row("Agent Shepherd"), /loop\s+Claude Code\s+opus\s+mission-control\s+built-in\s+standing by\s+in 5m$/);
  assert.match(row("Doc Gardener"), /on call\s+Claude Code\s+-\s+mission-control\s+custom\s+running\s+-$/);
  assert.match(row("Builder"), /loop\s+Codex\s+gpt-5\s+-\s+custom\s+paused\s+-$/);
  assert.match(row("Idle Helper"), /custom\s+not running\s+-$/);
  assert.ok(!r.out.includes(ESC));
  const color = await run(daemon(), ["ls"], { tty: true });
  assert.ok(color.out.includes(ESC + "[32mrunning"));
  assert.match(stripAnsi(color.out), /standing by/);
  const narrow = await run(daemon(), ["ls"], { columns: 60 });
  for (const line of narrow.out.trimEnd().split("\n")) assert.ok(line.length <= 60, line);
});

test("8b. ls --json validates against the shared schema and prints only JSON", async () => {
  const r = await run(daemon(), ["ls", "--json"]);
  assert.equal(r.code, 0, r.err);
  const parsed = ResidentRosterAnswerSchema.parse(JSON.parse(r.out));
  assert.deepEqual(parsed.profiles.map((p) => p.name), ["Agent Shepherd", "Doc Gardener", "Builder", "Idle Helper"]);
  assert.equal(parsed.profiles[0]!.nextWakeAt, NOW + 5 * 60_000);
  assert.equal(r.err, "");
  const empty = await run(daemon({ profiles: [] }), ["ls"]);
  assert.equal(empty.code, 0);
  assert.match(empty.out, /^No resident profiles\. Create one with `mctl resident create`\.$/m);
  assert.equal((await run(daemon(), ["ls", "extra"])).code, 2);
});

test("the help lists start and ls, matches the usage, and there is no resident stop", async () => {
  assert.match(usageText(), /^ {2}resident {2}/m);
  let out = "";
  const io: CliIo = { stdout: (t) => void (out += t), stderr: () => undefined, env: {}, cwd: "/", stdinIsTty: false };
  assert.equal(await runCli(["resident", "--help"], io), 0);
  assert.match(out, /^ {7}mctl resident start \[<profile>\]/m);
  assert.match(out, /^ {7}mctl resident ls \[--json\]/m);
  assert.doesNotMatch(out, /\bstop\b/);
  out = "";
  assert.equal(await runCli(["resident", "start", "--help"], io), 0);
  assert.match(out, /^usage: mctl resident start \[<profile>\] \[--repo <name\|path> \| --no-repo\] \[--instructions-file <path\|->\] \[--control-sessions\]/);
  assert.equal(await runCli(["resident", "stop", "x"], io), 2);
});

test("7d. create --start that is still starting after the wait exits 3 and does not tell the operator to start again", async () => {
  const d = daemon({ profiles: [], pendingFirst: 10_000 });
  let clock = NOW;
  let out = "";
  let err = "";
  const code = await runCli(["resident", "create", "Night Owl", "--instructions-file", "-", "--start"], {
    stdout: (t) => void (out += t), stderr: (t) => void (err += t), env: { MISSION_API_TOKEN: "t" }, cwd: "/", stdinIsTty: false,
    readStdin: async () => "Watch the logs.", now: () => clock, sleep: async (ms) => void (clock += ms), fetch: fakeFetch(d),
  });
  assert.equal(code, 3);
  assert.match(err, /created and kept, and Night Owl is still starting/);
  assert.match(err, /Do not start it again; check it with mctl resident ls/);
  assert.doesNotMatch(err, /did not start|Start it later/);
  assert.match(out, /^Created resident profile Night Owl$/m);
});

test("a launch that gets no HTTP answer is reported as unconfirmed with exit 3, never as a refusal", async () => {
  const d = daemon({ dropLaunchAt: 2, pendingFirst: 5 });
  const r = await run(d, ["start", "Builder"]);
  assert.equal(r.code, 3);
  assert.match(r.err, /its launch could not be confirmed/);
  assert.match(r.err, /mctl resident ls/);
  assert.match(r.err, /could launch a second run/);
  assert.doesNotMatch(r.err, /did not start/);
});

test("create --start with a lost answer says the profile was kept and not to start it again", async () => {
  const d = daemon({ profiles: [], dropLaunchAt: 1 });
  const r = await run(d, ["create", "Night Owl", "--instructions-file", "-", "--start"], { stdin: "Watch the logs." });
  assert.equal(r.code, 3);
  assert.match(r.err, /created and kept, and its launch could not be confirmed/);
  assert.match(r.err, /Do not start it again/);
  assert.doesNotMatch(r.err, /did not start/);
});

test("the wait is bounded by its deadline: the last sleep is cut short and no request follows it", async () => {
  let clock = NOW;
  const d = daemon({ pendingFirst: 10_000, launchTakes: { ms: 119_000, advance: (ms) => void (clock += ms) } });
  let err = "";
  const slept: number[] = [];
  const code = await runCli(["resident", "start", "Builder"], {
    stdout: () => undefined, stderr: (t) => void (err += t), env: { MISSION_API_TOKEN: "t" }, cwd: "/", stdinIsTty: false,
    now: () => clock, sleep: async (ms) => { slept.push(ms); clock += ms; }, fetch: fakeFetch(d),
  });
  assert.equal(code, 3);
  assert.deepEqual(slept, [1000], "the sleep is the time left, not the full poll interval");
  assert.equal(d.launches.length, 1, "no request is sent once the deadline has passed");
  assert.match(err, /still starting after 120 seconds/);
});

test("a requested grant the daemon did not apply is not answered with advice to pass the flag again", async () => {
  const dropped = await run(daemon({ grant: "dropped" }), ["start", "Builder", "--control-sessions"]);
  assert.equal(dropped.code, 0, dropped.err);
  assert.match(dropped.out, /requested with --control-sessions, but it was not applied/);
  assert.doesNotMatch(dropped.out, /Add --control-sessions/);
  const omitted = await run(daemon(), ["start", "Builder"]);
  assert.match(omitted.out, /Add --control-sessions to grant it/, "the hint stays for a launch that left the flag off");
});

test("a pending grant points to the Console band, not to mctl resident ls, which shows no control state", async () => {
  const r = await run(daemon({ grant: "pending" }), ["start", "Builder", "--control-sessions"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /not active yet/);
  assert.match(r.out, /Console band/);
  assert.doesNotMatch(r.out, /mctl resident ls/);
});

test("an exact display name starts its profile when another live name shares its slug", async () => {
  const twin = entry({ id: "profile-4", name: "Doc-Gardener" });
  const d = daemon({ profiles: [GARDENER, twin, BUILDER] });
  const exact = await run(d, ["start", "Doc-Gardener"]);
  assert.equal(exact.code, 0, exact.err);
  assert.match(d.calls.find((c) => c.endsWith("/launch"))!, /profile-4/);
  const ambiguous = await run(daemon({ profiles: [GARDENER, twin, BUILDER] }), ["start", "doc-gardener"]);
  assert.equal(ambiguous.code, 2);
  assert.match(ambiguous.err, /Doc Gardener \(profile-1\)/);
  assert.match(ambiguous.err, /Doc-Gardener \(profile-4\)/);
});

test("a request cut off by the deadline itself reads as still starting, not as a lost answer", async () => {
  let clock = NOW;
  const d = daemon({ dropLaunchAt: 1, launchTakes: { ms: 120_000, advance: (ms) => void (clock += ms) } });
  let err = "";
  const code = await runCli(["resident", "start", "Builder"], {
    stdout: () => undefined, stderr: (t) => void (err += t), env: { MISSION_API_TOKEN: "t" }, cwd: "/", stdinIsTty: false,
    now: () => clock, sleep: async (ms) => void (clock += ms), fetch: fakeFetch(d),
  });
  assert.equal(code, 3);
  assert.match(err, /still starting after 120 seconds/);
  assert.doesNotMatch(err, /could not be confirmed/);
});
