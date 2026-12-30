// `mctl open`: the hand-off to the dashboard. Commands run through the CLI's injectable IO, fetch
// and opener seams against a fake daemon that shapes its answer with the real `openTargets`
// builder of `GET /dispatch/open-targets`. Nothing opens a browser or an app.
import assert from "node:assert/strict";
import test from "node:test";
import { runCli } from "../src/cli/index.ts";
import { COMMANDS, type CliIo, type LinkOpener } from "../src/cli/commands/index.ts";
import { bundleOf, hasDisplay, isRemoteShell, systemOpener } from "../src/cli/open/system-opener.ts";
import { openLinkScript, parseOpenLink } from "../src/main/open-link.ts";
import { FIXED_OS_EXECUTABLES } from "../src/server/executables/catalog.ts";
import { openTargets } from "../src/server/home-dispatch/open-targets.ts";
import {
  OpenResultSchema,
  OpenTargetListSchema,
  openTargetHash,
  openTargetLink,
} from "../src/shared/home-dispatch-open.ts";
import { missionRouteHash, parseMissionRoute } from "../src/web/workflows/useWorkflowRoute.ts";
import type { Session, Task } from "../src/shared/types.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const BASE = "http://127.0.0.1:7317";

function session(over: Record<string, unknown>): Session {
  return {
    id: "proc:ttys001:100:1", agent: "claude", runtime: "terminal", name: "adhoc-session", state: "idle",
    repoRoot: null, gitRoot: null, gitBranch: null, task: null, meta: null, cost: null, startedAt: null,
    firstSeen: NOW, lastSeen: NOW, lastActivity: null, ...over,
  } as unknown as Session;
}

function task(over: Record<string, unknown>): Task {
  return { id: "task-x", title: "A task", kind: "ship", status: "backlog", callSign: null, ...over } as unknown as Task;
}

interface Fixture {
  sessions: Session[];
  tasks: Task[];
  profiles: Array<{ id: string; name: string; builtin?: boolean; archivedAt: number | null }>;
  residentTaskIds?: string[];
  needsYou?: string[];
}

/** The registry reads `openTargets` makes, served from fixtures. */
function registry(f: Fixture) {
  return {
    sessionsNeedingYou: () => new Set(f.needsYou ?? []),
    sessionList: () => f.sessions,
    listResidentRuns: () => (f.residentTaskIds ?? []).map((taskId) => ({ taskId })),
    listTasks: () => f.tasks,
    listResidentProfiles: () => f.profiles,
  } as unknown as Parameters<typeof openTargets>[0];
}

function fakeDaemon(f: Fixture, calls: string[] = []): NonNullable<CliIo["fetch"]> {
  return async (url) => {
    calls.push(url);
    const path = new URL(url).pathname;
    if (path === "/dispatch/open-targets") return Response.json(openTargets(registry(f)));
    if (path.startsWith("/dispatch/open-acks/")) return Response.json({ acknowledged: ACKED.has(path.split("/").pop()!) });
    return new Response("{}", { status: 404 });
  };
}

const FIXTURE: Fixture = {
  sessions: [
    session({
      id: "sdk:granite-1", runtime: "sdk", name: "sdk-a", state: "awaiting_review",
      task: { id: "task-1", title: "Add the ls command", kind: "ship", callSign: "Granite" },
    }),
    session({ id: "sdk:doc-2", agent: "codex", runtime: "sdk", name: "Doc Gardener", state: "working" }),
  ],
  tasks: [
    task({ id: "task-1", title: "Add the ls command", status: "running", callSign: "Granite" }),
    task({ id: "task-9", title: "Tidy the backlog", status: "backlog" }),
    task({ id: "task-res", title: "Resident task", kind: "resident", status: "running" }),
  ],
  profiles: [
    { id: "profile-3", name: "Release Watcher", archivedAt: null },
    { id: "profile-old", name: "Retired", archivedAt: 5 },
    { id: "builtin:sidekick", name: "Sidekick", builtin: true, archivedAt: null },
  ],
  needsYou: ["sdk:granite-1"],
};

/** The words the pretend desktop window has posted back to the pretend daemon. */
const ACKED = new Set<string>();

interface OpenerLog { desktop: string[]; browser: string[] }

function opener(over: Partial<LinkOpener> = {}, log: OpenerLog = { desktop: [], browser: [] }): LinkOpener & { log: OpenerLog } {
  return {
    desktopRunning: async () => false,
    // The app follows the link and its window acknowledges it, as the real one does.
    openInDesktop: async (link, ack) => { log.desktop.push(link); ACKED.add(ack); return true; },
    canOpenBrowser: () => true,
    openInBrowser: async (link) => { log.browser.push(link); return true; },
    ...over,
    log,
  };
}

function harness(f: Fixture, over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: { MISSION_API_TOKEN: "test-token" },
    cwd: "/work/mission-control", stdinIsTty: false, now: () => NOW, fetch: fakeDaemon(f, calls), ...over,
  };
  return { io, out, err, calls, text: () => out.join(""), errText: () => err.join("") };
}

// ---- criterion 1: each kind produces the link to its own view ----

test("a session, a backlog task and a resident profile each print the link to their own view", async () => {
  const cases: Array<[string, string]> = [
    ["Granite", `${BASE}/#/fleet?session=sdk%3Agranite-1`],
    ["Tidy the backlog", `${BASE}/#/fleet?task=task-9`],
    ["release watcher", `${BASE}/#/residents/profile-3`],
  ];
  for (const [name, link] of cases) {
    const h = harness(FIXTURE);
    assert.equal(await runCli(["open", name, "--print"], h.io), 0, name);
    assert.equal(h.text(), `${link}\n`, name);
  }
});

test("a target resolves by call sign, session name, task title, id or task id, in any letter case", async () => {
  const link = `${BASE}/#/fleet?session=sdk%3Agranite-1`;
  for (const input of ["granite", "GRANITE", "sdk-a", "sdk:granite-1", "task-1"]) {
    const h = harness(FIXTURE);
    assert.equal(await runCli(["open", input, "--print"], h.io), 0, input);
    assert.equal(h.text(), `${link}\n`, input);
  }
  const profile = harness(FIXTURE);
  assert.equal(await runCli(["open", "profile-3", "--print"], profile.io), 0);
  assert.equal(profile.text(), `${BASE}/#/residents/profile-3\n`);
});

test("the daemon lists each item once: a task with a session is the session, a resident's task is its profile, an archived profile is gone", () => {
  const { targets } = openTargets(registry(FIXTURE));
  assert.ok(OpenTargetListSchema.safeParse({ targets }).success);
  assert.deepEqual(targets.map((t) => `${t.kind}:${t.name}`), [
    "session:Granite", "session:Doc Gardener", "task:Tidy the backlog", "profile:Release Watcher", "profile:Sidekick", "stream:Default",
  ]);
  assert.equal(targets[0]!.needsYou, true);
  assert.deepEqual(targets[0]!.aliases, ["sdk-a", "Add the ls command"]);
});

// ---- criterion 2: the app when running, else the browser ----

test("with the desktop app running the app is the target and the browser is not called", async () => {
  const o = opener({ desktopRunning: async () => true });
  const h = harness(FIXTURE, { opener: o });
  assert.equal(await runCli(["open", "granite"], h.io), 0);
  assert.deepEqual(o.log.desktop, [`${BASE}/#/fleet?session=sdk%3Agranite-1`]);
  assert.deepEqual(o.log.browser, []);
  assert.deepEqual(h.out, [], "stdout carries data only, and nothing was printed");
  assert.match(h.errText(), /Opened Granite in the Mission Control app\./);
});

test("without the desktop app the browser opener is called with the dashboard link", async () => {
  const o = opener();
  const h = harness(FIXTURE, { opener: o });
  assert.equal(await runCli(["open", "Tidy the backlog"], h.io), 0);
  assert.deepEqual(o.log.browser, [`${BASE}/#/fleet?task=task-9`]);
  assert.deepEqual(o.log.desktop, []);
  assert.match(h.errText(), /Opened Tidy the backlog in your browser\./);
});

test("a desktop app that cannot be asked falls back to the browser", async () => {
  const o = opener({ desktopRunning: async () => true, openInDesktop: async () => false });
  const h = harness(FIXTURE, { opener: o });
  assert.equal(await runCli(["open", "granite"], h.io), 0);
  assert.equal(o.log.browser.length, 1);
});

test("the link follows MISSION_PORT, because it is the daemon's own origin", async () => {
  const h = harness(FIXTURE, { env: { MISSION_API_TOKEN: "t", MISSION_PORT: "9001" } });
  assert.equal(await runCli(["open", "granite", "--print"], h.io), 0);
  assert.equal(h.text(), "http://127.0.0.1:9001/#/fleet?session=sdk%3Agranite-1\n");
});

// ---- criterion 3: --print writes only the link and opens nothing ----

test("--print writes only the link to stdout and opens nothing", async () => {
  const o = opener({ desktopRunning: async () => true });
  const h = harness(FIXTURE, { opener: o });
  assert.equal(await runCli(["open", "granite", "--print"], h.io), 0);
  assert.equal(h.text(), `${BASE}/#/fleet?session=sdk%3Agranite-1\n`);
  assert.deepEqual(h.err, []);
  assert.deepEqual([o.log.desktop, o.log.browser], [[], []]);
});

// ---- criterion 4: nothing can open a link ----

test("with no opener the link is printed and the exit is 0", async () => {
  for (const o of [undefined, opener({ canOpenBrowser: () => false }), opener({ openInBrowser: async () => false })]) {
    const h = harness(FIXTURE, o ? { opener: o } : {});
    assert.equal(await runCli(["open", "granite"], h.io), 0);
    assert.equal(h.text(), `${BASE}/#/fleet?session=sdk%3Agranite-1\n`);
    assert.match(h.errText(), /nothing here could open a link/);
  }
});

// ---- criterion 5: a name shared across kinds is ambiguous ----

test("a name shared by a session and a profile exits 2 and lists both with their kind", async () => {
  const f: Fixture = { ...FIXTURE, profiles: [...FIXTURE.profiles, { id: "profile-dg", name: "doc gardener", archivedAt: null }] };
  const h = harness(f, { opener: opener() });
  assert.equal(await runCli(["open", "Doc Gardener"], h.io), 2);
  const text = h.errText();
  assert.match(text, /Doc Gardener names 2 items/);
  assert.match(text, /Doc Gardener {2}session, Codex, working {2}\(id sdk:doc-2\)/);
  assert.match(text, /doc gardener {2}profile, resident profile {2}\(id profile-dg\)/);
  assert.deepEqual(h.out, []);
  // The id of either one resolves it.
  const byId = harness(f);
  assert.equal(await runCli(["open", "profile-dg", "--print"], byId.io), 0);
  assert.equal(byId.text(), `${BASE}/#/residents/profile-dg\n`);
});

test("a name two sessions share is ambiguous, and an unknown name is exit 2 with a did-you-mean", async () => {
  const f: Fixture = { ...FIXTURE, sessions: [...FIXTURE.sessions, session({ id: "sdk:other", runtime: "sdk", name: "granite" })] };
  const dup = harness(f);
  assert.equal(await runCli(["open", "granite"], dup.io), 2);
  assert.match(dup.errText(), /granite names 2 items/);
  const miss = harness(FIXTURE);
  assert.equal(await runCli(["open", "granit"], miss.io), 2);
  assert.match(miss.errText(), /nothing is named granit\. Did you mean Granite\?/);
});

// ---- the shared contract ----

test("--json prints only the result, shaped by its schema, with --print opening nothing", async () => {
  const o = opener();
  const h = harness(FIXTURE, { opener: o });
  assert.equal(await runCli(["open", "release watcher", "--json"], h.io), 0);
  const result = OpenResultSchema.parse(JSON.parse(h.text()));
  assert.deepEqual(result, {
    target: { kind: "profile", id: "profile-3", name: "Release Watcher" },
    link: `${BASE}/#/residents/profile-3`,
    opened: "browser",
  });
  assert.equal(h.out.length, 1);
  assert.deepEqual(h.err, []);
  const printed = harness(FIXTURE, { opener: opener() });
  assert.equal(await runCli(["open", "granite", "--json", "--print"], printed.io), 0);
  assert.equal(OpenResultSchema.parse(JSON.parse(printed.text())).opened, "none");
});

test("no target: a terminal gets the picker, anything else exits 2 naming the argument, and cancelling is 130", async () => {
  const asked: string[] = [];
  const choose = harness(FIXTURE, {
    stdinIsTty: true, stdoutIsTty: true, opener: opener(),
    pick: async (_prompt, items) => { asked.push(...items.map((i) => `${i.label} | ${i.detail}`)); return 2; },
  });
  assert.equal(await runCli(["open"], choose.io), 0);
  assert.deepEqual(asked, [
    "Granite | session, Claude Code, awaiting review, needs you",
    "Doc Gardener | session, Codex, working",
    "Tidy the backlog | task, backlog task",
    "Release Watcher | profile, resident profile",
    "Sidekick | profile, built-in resident profile",
    "Default | stream, work stream",
  ]);
  assert.match(choose.errText(), /Opened Tidy the backlog/);

  const cancel = harness(FIXTURE, { stdinIsTty: true, stdoutIsTty: true, opener: opener(), pick: async () => null });
  assert.equal(await runCli(["open"], cancel.io), 130);

  for (const tty of [{ stdinIsTty: false, stdoutIsTty: false }, { stdinIsTty: true, stdoutIsTty: false }]) {
    const piped = harness(FIXTURE, { ...tty, pick: async () => 0 });
    assert.equal(await runCli(["open"], piped.io), 2);
    assert.match(piped.errText(), /missing <target>/);
    assert.deepEqual(piped.calls, [], "it never reads the daemon before it knows it has a target");
  }
});

test("a usage mistake is exit 2, and a daemon that is down, refuses or has headless mode off is exit 1", async () => {
  assert.equal(await runCli(["open", "a", "b"], harness(FIXTURE).io), 2);
  const flag = harness(FIXTURE);
  assert.equal(await runCli(["open", "granite", "--prnt"], flag.io), 2);
  assert.match(flag.errText(), /Did you mean/);

  const down = harness(FIXTURE, { fetch: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal(await runCli(["open", "granite"], down.io), 1);
  assert.match(down.errText(), /^mctl open: the Mission Control daemon did not answer/);

  const off = harness(FIXTURE, {
    fetch: async () => Response.json({ error: "This feature is disabled.", feature: "headless-mode" }, { status: 404 }),
  });
  assert.equal(await runCli(["open", "granite"], off.io), 1);
  assert.match(off.errText(), /^mctl open: headless mode is off \(run `mctl setup`/);
});

test("the registry lists open once, implemented, and help advertises it with the usage its docs print", async () => {
  const command = COMMANDS.find((c) => c.name === "open")!;
  assert.equal(command.implemented, true);
  const h = harness(FIXTURE);
  assert.equal(await runCli(["open", "--help"], h.io), 0);
  assert.equal(h.text(), `usage: ${command.usage}\n\n${command.summary}\n`);
  const help = harness(FIXTURE);
  await runCli(["help"], help.io);
  assert.match(help.text(), /^ {2}open +Open a session, task, resident profile or work stream in Mission Control$/m);
});

test("mctl ls points a needs-you row at mctl open, on a terminal's stderr only", async () => {
  const rows = (await import("../src/server/home-dispatch/session-list.ts"));
  const fetch: NonNullable<CliIo["fetch"]> = async () =>
    Response.json({ sessions: FIXTURE.sessions.map((s) => rows.sessionRow(s, { residentName: () => null, needsYou: new Set(["sdk:granite-1"]) })) });
  const tty = harness(FIXTURE, { fetch, stdoutIsTty: true });
  assert.equal(await runCli(["ls"], tty.io), 0);
  assert.match(tty.errText(), /1 session needs you, starting with Granite\. Run `mctl open 'sdk:granite-1'` to answer in Mission Control\./);
  const piped = harness(FIXTURE, { fetch });
  assert.equal(await runCli(["ls"], piped.io), 0);
  assert.deepEqual(piped.err, []);
});

// ---- the dashboard half of the link ----

test("the dashboard parses and prints exactly the hashes mctl open links to", () => {
  assert.deepEqual(parseMissionRoute(openTargetHash("session", "sdk:granite-1")), { page: "fleet", session: "sdk:granite-1" });
  assert.deepEqual(parseMissionRoute(openTargetHash("task", "task-9")), { page: "fleet", task: "task-9" });
  assert.deepEqual(parseMissionRoute(openTargetHash("profile", "profile-3")), { page: "residents", profileId: "profile-3" });
  for (const [kind, id] of [["session", "sdk:granite-1"], ["task", "t 1/2"], ["profile", "builtin:sidekick"]] as const) {
    assert.equal(missionRouteHash(parseMissionRoute(openTargetHash(kind, id))), openTargetHash(kind, id));
  }
  assert.deepEqual(parseMissionRoute("#/fleet?session="), { page: "fleet" });
  assert.deepEqual(parseMissionRoute("#/fleet"), { page: "fleet" });
  assert.equal(openTargetLink(`${BASE}/`, "task", "t1"), `${BASE}/#/fleet?task=t1`);
});

test("the desktop app follows only the daemon's own links, in the shapes mctl open prints", () => {
  const hash = (url: string) => parseOpenLink(url, BASE)?.hash ?? null;
  assert.equal(hash(`${BASE}/#/fleet?session=a%3Ab`), "#/fleet?session=a%3Ab");
  assert.equal(hash(`${BASE}/#/residents/profile-3`), "#/residents/profile-3");
  assert.equal(hash(`${BASE}/#/fleet?task=t1`), "#/fleet?task=t1");
  for (const bad of [
    "http://evil.example/#/fleet?session=a", `${BASE}/#/settings/general`, `${BASE}/#/fleet?session=`,
    `${BASE}/other#/fleet?session=a`, `${BASE}/?x=1#/fleet?session=a`, "not a url", `${BASE}/#/fleet?session=a&x=<b>`,
    `${BASE}/?ack=short#/fleet?task=t1`, `${BASE}/?ack=0123456789abcdef&x=1#/fleet?task=t1`, `${BASE}/?x=0123456789abcdef#/fleet?task=t1`,
  ]) assert.equal(parseOpenLink(bad, BASE), null, bad);
});

// ---- branches the first pass left unpinned ----

test("a resident run's task is its profile, and a backlog task's call sign is an alias that resolves", async () => {
  const f: Fixture = {
    ...FIXTURE,
    tasks: [
      ...FIXTURE.tasks,
      task({ id: "task-run", title: "Watcher run", kind: "ship", status: "running" }),
      task({ id: "task-cs", title: "Sweep the cache", status: "backlog", callSign: "Basalt" }),
    ],
    residentTaskIds: ["task-run"],
  };
  const { targets } = openTargets(registry(f));
  assert.ok(!targets.some((t) => t.id === "task-run"), "a non-resident-kind task owned by a resident run is not listed");
  const sweep = targets.find((t) => t.id === "task-cs")!;
  assert.deepEqual(sweep.aliases, ["Basalt"]);
  const h = harness(f);
  assert.equal(await runCli(["open", "basalt", "--print"], h.io), 0);
  assert.equal(h.text(), BASE + "/#/fleet?task=task-cs\n");
});

test("an empty list, an unreadable answer and a task id shared by sessions each exit as documented", async () => {
  const empty = harness({ sessions: [], tasks: [], profiles: [] }, {
    fetch: async () => Response.json({ targets: [] }),
    stdinIsTty: true, stdoutIsTty: true, pick: async () => assert.fail("the picker must not open on an empty list"),
  });
  assert.equal(await runCli(["open"], empty.io), 1);
  assert.match(empty.errText(), /nothing to open yet/);

  const bad = harness(FIXTURE, { fetch: async () => Response.json({ targets: [{ kind: "nope" }] }) });
  assert.equal(await runCli(["open", "granite"], bad.io), 1);
  assert.match(bad.errText(), /not one this mctl reads/);

  const shared: Fixture = {
    ...FIXTURE,
    sessions: [
      session({ id: "s-a", runtime: "sdk", name: "first", task: { id: "task-dup", title: "T", kind: "ship", callSign: "Alpha" } }),
      session({ id: "s-b", runtime: "sdk", name: "second", task: { id: "task-dup", title: "T", kind: "ship", callSign: "Beta" } }),
    ],
  };
  const dup = harness(shared);
  assert.equal(await runCli(["open", "task-dup"], dup.io), 2);
  assert.match(dup.errText(), /task-dup names 2 items/);
});

// ---- the machine's opener ----

test("the real opener opens nothing in a remote shell or with no display, and finds the running bundle", async () => {
  assert.equal(isRemoteShell({ SSH_CONNECTION: "1 2 3 4" }), true);
  assert.equal(isRemoteShell({ SSH_TTY: "" }), false);
  assert.equal(hasDisplay({}, "linux"), false);
  assert.equal(hasDisplay({ WAYLAND_DISPLAY: "wayland-0" }, "linux"), true);
  assert.equal(hasDisplay({}, "darwin"), true);
  assert.equal(hasDisplay({}, "win32"), false);
  assert.equal(bundleOf("812 /Applications/Agent Mission Control.app/Contents/MacOS/Mission Control"), "/Applications/Agent Mission Control.app");
  assert.equal(bundleOf("812 /usr/bin/other"), null);
  // Launched with arguments it is still the app; a helper process, whose name goes on, is not.
  assert.equal(bundleOf("812 /Applications/Agent Mission Control.app/Contents/MacOS/Mission Control --enable-logging"), "/Applications/Agent Mission Control.app");
  assert.equal(bundleOf("813 /Applications/Agent Mission Control.app/Contents/Frameworks/Mission Control Helper.app/Contents/MacOS/Mission Control Helper --type=gpu-process"), null);

  const ran: string[][] = [];
  const exec = async (file: string, args: readonly string[]) => {
    ran.push([file, ...args]);
    return { ok: true, stdout: file === FIXED_OS_EXECUTABLES.pgrep ? "812 /Applications/Agent Mission Control.app/Contents/MacOS/Mission Control\n" : "" };
  };
  const mac = systemOpener({}, "darwin", exec, exec);
  assert.equal(await mac.desktopRunning(), true);
  assert.equal(await mac.openInDesktop("http://x/#/fleet", "0123456789abcdef0123"), true);
  assert.deepEqual(ran.at(-1), [FIXED_OS_EXECUTABLES.open, "-a", "/Applications/Agent Mission Control.app", "http://x/?ack=0123456789abcdef0123#/fleet"]);
  assert.equal(await mac.openInBrowser("http://x/#/fleet"), true);
  assert.deepEqual(ran.at(-1), [FIXED_OS_EXECUTABLES.open, "http://x/#/fleet"]);

  ran.length = 0;
  const remote = systemOpener({ SSH_CONNECTION: "1 2 3 4" }, "darwin", exec, exec);
  assert.equal(await remote.desktopRunning(), false);
  assert.equal(remote.canOpenBrowser(), false);
  assert.equal(await remote.openInBrowser("http://x"), false);
  const linux = systemOpener({}, "linux", exec, exec);
  assert.equal(await linux.desktopRunning(), false, "the desktop app is macOS only");
  assert.equal(linux.canOpenBrowser(), false);
  assert.deepEqual(ran, [], "nothing was started where nothing can open");
});

// ---- review repairs ----

test("a task title keeps resolving once a session works the task", async () => {
  const h = harness(FIXTURE);
  assert.equal(await runCli(["open", "add the ls command", "--print"], h.io), 0);
  assert.equal(h.text(), BASE + "/#/fleet?session=sdk%3Agranite-1\n");
});

test("the needs-you hint quotes the session id, so a name with spaces or a shared name still opens that row", async () => {
  const rows = await import("../src/server/home-dispatch/session-list.ts");
  const waiting = session({ id: "sdk:it's a id", runtime: "sdk", name: "Doc Gardener", state: "awaiting_review" });
  const fetch: NonNullable<CliIo["fetch"]> = async () =>
    Response.json({ sessions: [rows.sessionRow(waiting, { residentName: () => null, needsYou: new Set([waiting.id]) })] });
  const tty = harness(FIXTURE, { fetch, stdoutIsTty: true });
  assert.equal(await runCli(["ls"], tty.io), 0);
  const hint = tty.errText();
  assert.ok(hint.includes("mctl open 'sdk:it'\\''s a id'"), hint);
});

test("a launcher that outlives the handoff counts as opened, and one that fails does not", async () => {
  const { launchLink, LAUNCH_HANDOFF_MS } = await import("../src/cli/open/system-opener.ts");
  const started = Date.now();
  const lingering = await launchLink(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
  assert.equal(lingering.ok, true);
  assert.ok(Date.now() - started < 10_000 && Date.now() - started >= LAUNCH_HANDOFF_MS - 100, "it answers at the handoff, not when the program exits");
  assert.equal((await launchLink(process.execPath, ["-e", "process.exit(3)"])).ok, false);
  assert.equal((await launchLink("/nonexistent/launcher", [])).ok, false);
});

// ---- acknowledgement: the app that took the link must serve the daemon mctl reads ----

test("an app that never acknowledges the link is not reported as opened, and the browser is used", async () => {
  const o = opener({ desktopRunning: async () => true, openInDesktop: async (link) => { o.log.desktop.push(link); return true; } });
  const h = harness(FIXTURE, { opener: o, ackTimeoutMs: 150 });
  assert.equal(await runCli(["open", "granite", "--json"], h.io), 0);
  assert.equal(OpenResultSchema.parse(JSON.parse(h.text())).opened, "browser");
  assert.equal(o.log.desktop.length, 1, "the app was asked");
  assert.equal(o.log.browser.length, 1, "and the browser covered for it");
});

test("the link carries a fresh one-time word, and the window script posts exactly that word to its own daemon", () => {
  const link = parseOpenLink(BASE + "/?ack=0123456789abcdef0123#/fleet?task=t1", BASE)!;
  assert.deepEqual(link, { hash: "#/fleet?task=t1", ack: "0123456789abcdef0123" });
  const script = openLinkScript(link);
  assert.match(script, /window\.location\.hash = "#\/fleet\?task=t1";/);
  assert.match(script, /fetch\('\/api\/open-ack'/);
  assert.match(script, /"0123456789abcdef0123"/);
  assert.equal(openLinkScript({ hash: "#/fleet?task=t1", ack: null }), 'window.location.hash = "#/fleet?task=t1";');
});

test("the real opener puts the word in the query ahead of the hash", async () => {
  const ran: string[][] = [];
  const exec = async (file: string, args: readonly string[]) => {
    ran.push([file, ...args]);
    return { ok: true, stdout: file === FIXED_OS_EXECUTABLES.pgrep ? "812 /Applications/Agent Mission Control.app/Contents/MacOS/Mission Control\n" : "" };
  };
  const mac = systemOpener({}, "darwin", exec, exec);
  assert.equal(await mac.openInDesktop(BASE + "/#/fleet?task=t1", "0123456789abcdef0123"), true);
  assert.equal(ran.at(-1)![3], BASE + "/?ack=0123456789abcdef0123#/fleet?task=t1");
});

test("mctl open resolves a named work stream end-to-end through CLI target resolution and opener handoff", async () => {
  const streamId = "ws_01JZ6A1B2C3D4E5F6G7H8J9K0M";
  const expectedLink = `${BASE}/#/fleet?stream=${streamId}`;
  const fetchWithStream: NonNullable<CliIo["fetch"]> = async (url) => {
    const path = new URL(url).pathname;
    if (path === "/dispatch/open-targets") {
      return Response.json(
        OpenTargetListSchema.parse({
          targets: [
            ...openTargets(registry(FIXTURE)).targets,
            {
              kind: "stream",
              id: streamId,
              name: "Payments v2",
              detail: "work stream, 2 active, 1 need you",
              needsYou: true,
            },
          ],
        }),
      );
    }
    if (path.startsWith("/dispatch/open-acks/")) {
      return Response.json({ acknowledged: ACKED.has(path.split("/").pop()!) });
    }
    return new Response("{}", { status: 404 });
  };

  const printed = harness(FIXTURE, { fetch: fetchWithStream });
  assert.equal(await runCli(["open", "Payments v2", "--print"], printed.io), 0);
  assert.equal(printed.text(), `${expectedLink}\n`);

  const o = opener({ desktopRunning: async () => true });
  const opened = harness(FIXTURE, { fetch: fetchWithStream, opener: o });
  assert.equal(await runCli(["open", "Payments v2"], opened.io), 0);
  assert.deepEqual(o.log.desktop, [expectedLink]);
  assert.match(opened.errText(), /Opened Payments v2/);
  assert.deepEqual(parseMissionRoute(openTargetHash("stream", streamId)), {
    page: "fleet",
    stream: streamId,
  });
  assert.equal(parseOpenLink(expectedLink, BASE)?.hash, `#/fleet?stream=${streamId}`);
});
