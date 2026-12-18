// `mctl clone`: a client of the daemon's clone routes. The daemon is an in-memory fetch that
// answers as the real routes do (`src/server/repo-clone/routes.ts`); the terminal, Ctrl-C and the
// clock are injected, so nothing here sleeps, spawns gh or sends a signal.
import assert from "node:assert/strict";
import { realpathSync, rmSync } from "node:fs";
import test from "node:test";
import { runCli } from "../src/cli/index.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import type { RepoCloneConfigView, RepoCloneJob, RepoCloneResolution } from "../src/shared/repo-clone.ts";
import { tempDir } from "./temp-root.mjs";

const TOKEN = "clone-test-token";
const FOLDER = "/home/dev/code";
const DESTINATION = `${FOLDER}/widgets`;

interface Call { method: string; path: string; body: unknown; token: string | undefined; surface: string | undefined }

interface Script {
  /** `off`: the flag is off (404 with the feature). `old`: no clone routes at all. */
  flag?: "off" | "old";
  config?: Partial<RepoCloneConfigView>;
  resolution?: Partial<RepoCloneResolution>;
  resolveRefusal?: { status: number; body: Record<string, unknown> };
  joined?: boolean;
  /** What each poll of `GET /api/repos/clones` answers, in order; the last one repeats. */
  polls: Array<Partial<RepoCloneJob>>;
  /** Called with the 1-based poll number before it answers. */
  onPoll?: (poll: number) => void;
  /** Whether the cancel route settles the job. A daemon that does not leaves the job running. */
  cancelSettles?: boolean;
  /** The cancel route answers with this error status instead of cancelling. */
  cancelRefusedWith?: number;
  /** The cancel route answers 200 with the job as it already stands (it ended before the request arrived). */
  cancelFindsJob?: Partial<RepoCloneJob>;
  /** Runs once the daemon has accepted the start request, before its answer is sent. */
  onStart?: () => void;
  /** How long the daemon takes to send the start answer after accepting it. */
  startAnswerDelayMs?: number;
  /** The request fails on its way to the daemon: it is never processed. */
  startLostBeforeAccept?: boolean;
  /** The daemon accepts the job, then the answer is lost on the way (the request fails). */
  startAnswerLost?: boolean;
  /** The list of jobs is empty until this many polls have been made, as when the daemon has not created the job yet. */
  noJobsUntilPoll?: number;
  /**
   * A daemon that holds several jobs: what the list answers on each poll (1-based), given the ids cancelled so far.
   * Cancelling any listed job id settles it as cancelled.
   */
  listedJobs?: (poll: number, cancelledIds: ReadonlySet<string>, requestId: string | null) => RepoCloneJob[];
  /** The job list keeps answering the running job after a cancel was accepted, as a daemon that is slow to settle. */
  listLagsAfterCancel?: boolean;
  /** Cancelling by request id answers this job (as when it appeared, or finished, after the last look at the list). */
  cancelByRequestReturns?: Partial<RepoCloneJob>;
  /** The start answer is a success whose body never arrives (the connection drops after the headers). */
  startBodyUnreadable?: boolean;
  /** The daemon has not yet processed the start request when it is cancelled by request id (it accepts it only after the delay). */
  startHeldBeforeAccept?: boolean;
  destination?: string;
}

function job(partial: Partial<RepoCloneJob> = {}): RepoCloneJob {
  return {
    id: "job-1", owner: "acme", name: "widgets", directory: FOLDER, destination: DESTINATION,
    state: "cloning", percent: null, phaseText: "", trust: "none", trusted: false, trustError: null,
    error: null, agentConfig: [], requestIds: [], startedAt: Date.now(), endedAt: null, ...partial,
  };
}

function resolution(partial: Partial<RepoCloneResolution> = {}): RepoCloneResolution {
  return {
    owner: "acme", name: "widgets", visibility: "private", isFork: false, parent: null, archived: false,
    diskUsageKb: 20_480, defaultBranch: "main", viewerPermission: "WRITE", ownedByViewer: true, onDisk: null,
    destination: { directory: FOLDER, path: DESTINATION, collision: null, alternative: null },
    ...partial,
  };
}

function fakeDaemon(script: Script) {
  const calls: Call[] = [];
  let polls = 0;
  let cancelled = false;
  const cancelledIds = new Set<string>();
  const markedRequests = new Set<string>();
  let refusedStarts = 0;
  let requestId: string | null = null;
  let accepted = false;
  /** The job this request made, as the daemon lists it: carrying the request id the start sent. */
  const ours = (partial: Partial<RepoCloneJob> = {}) => job({ requestIds: requestId ? [requestId] : [], destination: script.destination ?? DESTINATION, ...partial });
  const allowlist: string[] = [];
  const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetchFake = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const path = new URL(url).pathname;
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body, token: init.headers?.["x-harness-token"], surface: init.headers?.["x-harness-surface"] });
    if (path.startsWith("/api/repos/clone") && script.flag === "off") return answer(404, { error: "This feature is disabled.", feature: "repository-clone" });
    if (path.startsWith("/api/repos/clone") && script.flag === "old") return answer(404, { error: "Not found" });
    if (path === "/api/repos/clone/config") {
      return answer(200, { directory: FOLDER, source: "suggested", suggested: { path: FOLDER, source: "fallback" }, indexManagedBy: null, ...script.config });
    }
    if (path === "/api/repos/clone/resolve") {
      if (script.resolveRefusal) return answer(script.resolveRefusal.status, script.resolveRefusal.body);
      return answer(200, resolution(script.resolution));
    }
    if (path === "/api/repos/clone" && method === "POST") {
      requestId = typeof body?.requestId === "string" ? body.requestId : null;
      if (script.startLostBeforeAccept) throw new Error("The operation was aborted due to timeout");
      if (!script.startHeldBeforeAccept) accepted = true;
      script.onStart?.();
      if (script.startAnswerDelayMs) await new Promise((done) => setTimeout(done, script.startAnswerDelayMs));
      // A request cancelled before it was processed is refused, as the real route does.
      if (requestId && markedRequests.has(requestId)) {
        refusedStarts += 1;
        return answer(409, { error: "This clone request was cancelled before it started, so nothing was cloned.", code: "cancelled" });
      }
      accepted = true;
      if (script.startAnswerLost) throw new Error("The operation was aborted due to timeout");
      if (script.startBodyUnreadable) return { ok: true, status: 202, json: async () => { throw new SyntaxError("Unexpected end of JSON input"); } };
      return answer(script.joined ? 200 : 202, { job: ours({ state: "queued" }), joined: script.joined === true });
    }
    if (path === "/api/repos/clones") {
      polls += 1;
      script.onPoll?.(polls);
      if (script.listedJobs) return answer(200, { jobs: script.listedJobs(polls, cancelledIds, requestId) });
      const step = script.polls[Math.min(polls, script.polls.length) - 1]!;
      if (!accepted || (script.noJobsUntilPoll !== undefined && polls < script.noJobsUntilPoll)) return answer(200, { jobs: [] });
      return answer(200, { jobs: [cancelled && !script.listLagsAfterCancel ? ours({ state: "cancelled", endedAt: 2 }) : ours({ ...step })] });
    }
    // Cancel by the request id the start sent: the job it made, or a note that refuses the start if it has not arrived.
    const byRequest = /^\/api\/repos\/clone\/requests\/([^/]+)\/cancel$/.exec(path);
    if (byRequest) {
      const id = byRequest[1]!;
      if (script.cancelRefusedWith) return answer(script.cancelRefusedWith, { error: "the daemon could not cancel that clone" });
      if (script.cancelByRequestReturns) return answer(200, { job: ours({ endedAt: 2, ...script.cancelByRequestReturns }), cancelled: false, marked: false });
      const listed = script.listedJobs ? script.listedJobs(polls, cancelledIds, requestId) : null;
      const known = listed ? listed.find((candidate) => candidate.requestIds.includes(id)) : accepted && requestId === id ? ours({ state: "cloning" }) : undefined;
      if (!known) {
        markedRequests.add(id);
        return answer(200, { job: null, cancelled: false, marked: true });
      }
      if (script.cancelFindsJob) return answer(200, { job: { ...known, endedAt: 2, ...script.cancelFindsJob }, cancelled: false, marked: false });
      if (script.cancelSettles !== false) {
        cancelledIds.add(known.id);
        cancelled = true;
      }
      const after = listed ? script.listedJobs!(polls, cancelledIds, requestId).find((candidate) => candidate.id === known.id)! : ours({ state: cancelled ? "cancelled" : "cloning", endedAt: cancelled ? 2 : null });
      return answer(200, { job: after, cancelled, marked: false });
    }
    const cancelOf = /^\/api\/repos\/clones\/([^/]+)\/cancel$/.exec(path);
    if (script.listedJobs && cancelOf) {
      const id = cancelOf[1]!;
      if (script.cancelSettles !== false) cancelledIds.add(id);
      return answer(200, { job: script.listedJobs(polls, cancelledIds, requestId).find((candidate) => candidate.id === id) ?? null, cancelled: cancelledIds.has(id) });
    }
    if (path === "/api/repos/clones/job-1/cancel") {
      if (script.cancelFindsJob) return answer(200, { job: job({ destination: script.destination ?? DESTINATION, endedAt: 2, ...script.cancelFindsJob }), cancelled: false });
      if (script.cancelRefusedWith) return answer(script.cancelRefusedWith, { error: "the daemon could not cancel that clone" });
      if (script.cancelSettles !== false) cancelled = true;
      return answer(200, { job: job({ state: cancelled && !script.listLagsAfterCancel ? "cancelled" : "cloning" }), cancelled });
    }
    if (path === "/api/workflows/trust") {
      allowlist.push((body as { repo: string }).repo);
      return answer(200, { liveEnabled: false, repoAllowlist: [...allowlist], autoTrustRepos: false, liveChanged: false, repoChanged: true });
    }
    return answer(404, { error: "unexpected" });
  };
  return { calls, fetch: fetchFake, allowlist, refusedStarts: () => refusedStarts, trustCalls: () => calls.filter((c) => c.path === "/api/workflows/trust") };
}

function rig(daemon: ReturnType<typeof fakeDaemon>, extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t),
    stderr: (t) => err.push(t),
    env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7999" },
    cwd: "/work/here",
    stdinIsTty: false,
    fetch: daemon.fetch as NonNullable<CliIo["fetch"]>,
    sleep: async () => undefined,
    ...extra,
  };
  return { io, out: () => out.join(""), err: () => err.join("") };
}

/** A terminal that answers each question in turn, and records what was asked. */
function terminal(answers: Array<string | null>) {
  const asked: string[] = [];
  return { asked, io: { stdinIsTty: true, ask: async (question: string) => { asked.push(question); return answers.shift() ?? null; } } satisfies Partial<CliIo> };
}

const DONE = [{ state: "done" as const, percent: 100, endedAt: 2 }];
const starts = (daemon: ReturnType<typeof fakeDaemon>) => daemon.calls.filter((c) => c.method === "POST" && c.path === "/api/repos/clone");
/** The start bodies without their request id, which must be there and well formed: every start is identified. */
const startBodies = (daemon: ReturnType<typeof fakeDaemon>) => starts(daemon).map((c) => {
  const { requestId, ...rest } = c.body as { requestId?: string };
  assert.match(String(requestId), /^[A-Za-z0-9._-]{8,100}$/, "the start carries a request id");
  return rest;
});
const requestIdOf = (daemon: ReturnType<typeof fakeDaemon>): string => (starts(daemon)[0]!.body as { requestId: string }).requestId;
/** The cancels sent by request id. */
const requestCancels = (daemon: ReturnType<typeof fakeDaemon>) => daemon.calls.filter((c) => c.method === "POST" && /^\/api\/repos\/clone\/requests\/[^/]+\/cancel$/.test(c.path));

test("clones with no trust, prints what it will do, and never saves the clone folder", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", phaseText: "Receiving objects", percent: 40 }, ...DONE] });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0);
  assert.match(r.out(), /^acme\/widgets \(private, 20 MB, default branch main, owned by you or an organization you belong to\)\n/);
  assert.match(r.out(), /Clone folder: \/home\/dev\/code \(suggested\)\. Change it with --into or in Settings > Setup > Repositories > Clone folder\.\n/);
  assert.match(r.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets and added it to the index\.\n/);
  // Start asks for no trust whatever the person does next (DP1), and no call ever writes the setting.
  assert.deepEqual(startBodies(daemon), [{ repository: "acme/widgets", directory: FOLDER, trust: "none" }], "the folder the CLI reported is the folder it asks for");
  assert.equal(daemon.calls.some((c) => c.method === "PUT"), false);
  assert.equal(daemon.trustCalls().length, 0);
  // Every call carries the CLI's identity, which is what makes the daemon apply the caller rule.
  assert.ok(daemon.calls.every((c) => c.token === TOKEN && c.surface === "cli"));
});

test("a saved folder is reported as saved, and --into wins and is resolved against the shell's directory", async () => {
  const saved = fakeDaemon({ config: { source: "saved" }, polls: DONE });
  const first = rig(saved);
  assert.equal(await runCli(["clone", "https://github.com/acme/widgets"], first.io), 0);
  assert.match(first.out(), /Clone folder: \/home\/dev\/code \(saved\)\./);
  assert.deepEqual(saved.calls.find((c) => c.path === "/api/repos/clone/resolve")!.body, { repository: "acme/widgets" });

  const into = fakeDaemon({ resolution: { destination: { directory: "/work/here/repos", path: "/work/here/repos/widgets", collision: null, alternative: null } }, polls: DONE });
  const second = rig(into);
  assert.equal(await runCli(["clone", "acme/widgets", "--into", "repos"], second.io), 0);
  assert.match(second.out(), /Clone folder: \/work\/here\/repos \(--into\)\./);
  assert.deepEqual(into.calls.find((c) => c.path === "/api/repos/clone/resolve")!.body, { repository: "acme/widgets", directory: "/work/here/repos" });
  assert.deepEqual(startBodies(into), [{ repository: "acme/widgets", directory: "/work/here/repos", trust: "none" }]);

  const tilde = fakeDaemon({ polls: DONE });
  assert.equal(await runCli(["clone", "acme/widgets", "--into", "~/code"], rig(tilde).io), 0);
  assert.equal((starts(tilde)[0]!.body as { directory: string }).directory, "~/code", "the daemon expands ~");
});

test("a GitHub URL, however it is written, names the repository it points at in every request", async () => {
  // The fake daemon answers acme/widgets whatever it is asked, so only the request bodies can tell a wrong parse.
  for (const reference of ["https://github.com/octo/gadgets", "github.com/octo/gadgets/tree/main/src", "https://github.com/octo/gadgets.git", "git@github.com:octo/gadgets.git", "octo/gadgets"]) {
    const daemon = fakeDaemon({ polls: DONE });
    assert.equal(await runCli(["clone", reference], rig(daemon).io), 0, reference);
    assert.deepEqual(daemon.calls.find((c) => c.path === "/api/repos/clone/resolve")!.body, { repository: "octo/gadgets" }, reference);
    assert.deepEqual(startBodies(daemon), [{ repository: "octo/gadgets", directory: FOLDER, trust: "none" }], reference);
  }
});

test("a repository that is already indexed prints its path and exits 0 without starting a clone", async () => {
  const daemon = fakeDaemon({ resolution: { onDisk: { path: "/home/dev/work/widgets" } }, polls: DONE });
  const r = rig(daemon, terminal(["y"]).io);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0);
  assert.match(r.out(), /acme\/widgets is already on disk at \/home\/dev\/work\/widgets; nothing to clone\./);
  assert.equal(starts(daemon).length, 0);
  assert.equal(daemon.trustCalls().length, 0, "the prompt belongs to a fresh clone");
});

test("--trust still applies to a repository that is already on disk", async () => {
  const dir = realpathSync(tempDir("mctl-clone-ondisk-"));
  try {
    const daemon = fakeDaemon({ resolution: { onDisk: { path: dir } }, polls: DONE });
    assert.equal(await runCli(["clone", "acme/widgets", "--trust"], rig(daemon).io), 0);
    assert.deepEqual(daemon.trustCalls().map((c) => c.body), [{ op: "grant", repo: dir, enableLive: false }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a folder that holds a different project is refused with the alternative named, and nothing starts", async () => {
  const daemon = fakeDaemon({
    resolution: { destination: { directory: FOLDER, path: DESTINATION, collision: "other", alternative: `${FOLDER}/acme-widgets` } },
    polls: DONE,
  });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /\/home\/dev\/code\/widgets already holds a different project.*\/home\/dev\/code\/acme-widgets.*--into <folder>/);
  assert.equal(starts(daemon).length, 0);
});

test("the same repository in the destination but not indexed is handed to the daemon to index, not refused", async () => {
  const daemon = fakeDaemon({
    resolution: { destination: { directory: FOLDER, path: DESTINATION, collision: "same-repository", alternative: null } },
    polls: DONE,
  });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0);
  assert.match(r.out(), /already holds acme\/widgets but is not indexed; Mission Control will index it instead of cloning/);
  assert.equal(starts(daemon).length, 1);
});

test("progress is one redrawn line on a terminal and one line per step otherwise", async () => {
  const polls = [
    { state: "cloning" as const, phaseText: "Receiving objects", percent: 12 },
    { state: "cloning" as const, phaseText: "Receiving objects", percent: 17 },
    { state: "cloning" as const, phaseText: "Receiving objects", percent: 64 },
    { state: "finishing" as const, phaseText: "", percent: 100 },
    ...DONE,
  ];
  const piped = rig(fakeDaemon({ polls }));
  assert.equal(await runCli(["clone", "acme/widgets"], piped.io), 0);
  assert.equal(piped.err(), [
    "Cloning acme/widgets: Queued\n",
    "Cloning acme/widgets: Receiving objects 12%\n",
    "Cloning acme/widgets: Receiving objects 64%\n",
    "Cloning acme/widgets: Finishing: indexing the checkout 100%\n",
    "Cloning acme/widgets: Cloning 100%\n",
  ].join(""), "12 and 17 are the same tenth, so the second is not printed again");

  const live = rig(fakeDaemon({ polls }), { stderrIsTty: true });
  assert.equal(await runCli(["clone", "acme/widgets"], live.io), 0);
  const redraw = "\r\u001b[K";
  assert.ok(live.err().startsWith(`${redraw}Cloning acme/widgets: Queued${redraw}Cloning acme/widgets: Receiving objects 12%`));
  assert.ok(live.err().endsWith("\n"), "the line is ended so the next output starts clean");
  assert.equal(live.err().split("\n").length, 2);
});

test("Ctrl-C asks the daemon to cancel, waits for the job to settle, and exits 130", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({
    polls: [{ state: "cloning", phaseText: "Receiving objects", percent: 30 }],
    onPoll: (n) => { if (n === 2) fire(); },
  });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => { fire = () => undefined; }; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 130);
  assert.equal(daemon.calls.filter((c) => c.path === "/api/repos/clones/job-1/cancel").length, 1);
  assert.match(r.err(), /Cancelling and removing the partial clone/);
  assert.match(r.err(), /mctl clone: cancelled; the partial clone was removed\n$/);
  assert.equal(daemon.trustCalls().length, 0, "a cancelled clone is never trusted");
});

test("a cancel the daemon refuses is reported, and the command keeps following the job to its real end", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({
    polls: [{ state: "cloning", percent: 30 }, { state: "cloning", percent: 60 }, ...DONE],
    cancelRefusedWith: 500,
    onPoll: (n) => { if (n === 1) fire(); },
  });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  // The clone finished anyway, so the exit code says what happened to the repository, not to the keypress.
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0);
  assert.equal(daemon.calls.filter((c) => c.path === "/api/repos/clones/job-1/cancel").length, 1);
  assert.match(r.err(), /could not ask the daemon to cancel: the daemon could not cancel that clone\n/);
  assert.match(r.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets/);

  // And when the job then fails, the failure is what is reported.
  let fireAgain: () => void = () => undefined;
  const failing = fakeDaemon({
    polls: [{ state: "cloning", percent: 30 }, { state: "failed", error: { code: "network", message: "the connection dropped" }, endedAt: 2 }],
    cancelRefusedWith: 503,
    onPoll: (n) => { if (n === 1) fireAgain(); },
  });
  const second = rig(failing, { onInterrupt: (handler) => { fireAgain = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], second.io), 1);
  assert.match(second.err(), /could not ask the daemon to cancel/);
  assert.match(second.err(), /mctl clone: the connection dropped/);
});

test("Ctrl-C while the start request is in flight cancels the job as soon as its id is known", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({
    polls: [{ state: "cloning", percent: 10 }],
    // The daemon has accepted the job, and the person presses Ctrl-C before the answer arrives.
    onStart: () => fire(),
    startAnswerDelayMs: 20,
  });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => { fire = () => undefined; }; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 130, r.err());
  const order = daemon.calls.map((c) => `${c.method} ${c.path}`).filter((entry) => entry === "POST /api/repos/clone" || entry.endsWith("/cancel"));
  assert.deepEqual(order, ["POST /api/repos/clone", "POST /api/repos/clones/job-1/cancel"], "the cancel follows the start, and is sent exactly once");
  assert.match(r.err(), /Cancelling and removing the partial clone/);
  assert.match(r.err(), /mctl clone: cancelled; the partial clone was removed\n$/);
  assert.equal(daemon.trustCalls().length, 0);
});

test("two presses while the start request is in flight cancel by the request id, which cancels the job the daemon accepted", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 10 }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100 });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 130, r.err());
  assert.deepEqual(requestCancels(daemon).map((c) => c.path), [`/api/repos/clone/requests/${requestIdOf(daemon)}/cancel`], "one cancel, naming this run's own id");
  assert.equal(daemon.calls.filter((c) => c.path === "/api/repos/clones").length, 0, "nothing is looked up by guessing: the id is enough");
  assert.match(r.err(), /stopped waiting; cancelled the clone that had started and removed the partial clone/);
  assert.equal(daemon.trustCalls().length, 0);
});

test("two presses before the daemon has processed the start cancel the request itself, so the start is refused when it arrives", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({ polls: [{ state: "cloning" }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100, startHeldBeforeAccept: true });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 130, r.err());
  assert.match(r.err(), /stopped waiting; the daemon had not started a clone for this request, and it will refuse the request if it arrives/);
  assert.equal(requestCancels(daemon).length, 1);
  // The start that was still on its way reaches the daemon after the cancel and is refused: no clone is begun behind it.
  await new Promise((done) => setTimeout(done, 200));
  assert.equal(daemon.refusedStarts(), 1);
  assert.equal(daemon.calls.filter((c) => c.path === "/api/repos/clones").length, 0);
});

test("two presses before the start answer, when the cancel is refused or does not settle the job, exit 1 and warn the clone may still be running", async () => {
  const cases: Array<[string, Partial<Parameters<typeof fakeDaemon>[0]>, RegExp]> = [
    ["refused", { cancelRefusedWith: 500 }, /stopped waiting, and could not reach the daemon to cancel the request; a clone may still start or be running, so check the dashboard/],
    ["not settled", { cancelSettles: false }, /stopped waiting, and could not cancel the clone that had started; it may still be running \(\/home\/dev\/code\/widgets\)/],
  ];
  for (const [label, extra, expected] of cases) {
    let fire: () => void = () => undefined;
    const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 10 }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100, ...extra });
    const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
    assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1, label);
    assert.equal(requestCancels(daemon).length, 1, `${label}: a cancel was attempted once`);
    assert.match(r.err(), expected, label);
    assert.doesNotMatch(r.err(), /cancelled the clone that had started|removed the partial clone/, label);
    assert.doesNotMatch(r.out(), /Cloned acme\/widgets/, label);
  }
});

test("two presses before the start answer, when the job had already ended on its own, never report a cancellation", async () => {
  const cases: Array<[string, Partial<RepoCloneJob>, number, RegExp]> = [
    ["done", { state: "done", percent: 100 }, 0, /stopped waiting, but the clone had already finished, so nothing was cancelled: acme\/widgets is at \/home\/dev\/code\/widgets/],
    ["failed", { state: "failed", error: { code: "gh-auth", message: "gh is not signed in" } }, 1, /the clone had already ended without being cancelled: gh is not signed in\nRun `gh auth login --web`/],
    ["interrupted", { state: "interrupted" }, 1, /the clone had already ended without being cancelled: the clone ended interrupted/],
  ];
  for (const [label, found, exitCode, expected] of cases) {
    let fire: () => void = () => undefined;
    const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 10 }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100, cancelFindsJob: found });
    const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
    assert.equal(await runCli(["clone", "acme/widgets"], r.io), exitCode, label);
    assert.match(r.err(), expected, label);
    assert.doesNotMatch(r.err(), /cancelled the clone that had started|removed the partial clone/, label);
    assert.equal(daemon.trustCalls().length, 0, `${label}: nothing is trusted on the way out`);
  }
});

test("two presses before the start answer, when the clone had already finished, still apply an explicit --trust", async () => {
  const run = async (extra: Partial<Parameters<typeof fakeDaemon>[0]>, args: string[], ask?: () => Promise<string | null>) => {
    let fire: () => void = () => undefined;
    const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 10 }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100, cancelFindsJob: { state: "done", percent: 100 }, ...extra });
    const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; }, ...(ask ? { stdinIsTty: true, ask } : {}) });
    return { daemon, r, code: await runCli(["clone", "acme/widgets", ...args], r.io) };
  };

  // --trust: the checkout is trusted through the trust call, and the command still says nothing was cancelled.
  const trusted = await run({}, ["--trust"]);
  assert.equal(trusted.code, 0, trusted.r.err());
  assert.match(trusted.r.err(), /the clone had already finished, so nothing was cancelled: acme\/widgets is at \/home\/dev\/code\/widgets/);
  assert.deepEqual(trusted.daemon.trustCalls().map((c) => c.body), [{ op: "grant", repo: DESTINATION, enableLive: false }]);
  assert.match(trusted.r.out(), /trusted \/home\/dev\/code\/widgets for Workflows/);

  // Without --trust nothing is granted and the person who was leaving is not asked.
  let asked = 0;
  const plain = await run({}, [], async () => { asked += 1; return "y"; });
  assert.equal(plain.code, 0);
  assert.equal(plain.daemon.trustCalls().length, 0);
  assert.equal(asked, 0);

  // A refused grant is a failure that says so, not a quiet success.
  let fire: () => void = () => undefined;
  const refusing = fakeDaemon({ polls: [{ state: "cloning", percent: 10 }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100, cancelFindsJob: { state: "done", percent: 100 } });
  const refusingFetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new URL(url).pathname === "/api/workflows/trust" ? { ok: false, status: 403, json: async () => ({ error: "no" }) } : refusing.fetch(url, init);
  const r = rig(refusing, { fetch: refusingFetch as NonNullable<CliIo["fetch"]>, onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], r.io), 1);
  assert.match(r.err(), /could not trust \/home\/dev\/code\/widgets for Workflows/);
});

test("a start whose success body never arrives is recovered by its request id, not crashed on", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 40 }, ...DONE], startBodyUnreadable: true });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0, r.err());
  assert.match(r.out(), /The daemon did not answer the start request, but the clone of acme\/widgets is running; following it\./);
  assert.match(r.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets/);
  assert.equal(starts(daemon).length, 1, "the start is never sent a second time");
});

test("a poll that was already on its way when the cancel settled the job does not undo it", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 30 }] });
  let fire: () => void = () => undefined;
  let polled = 0;
  let released: () => void = () => undefined;
  const cancelAnswered = new Promise<void>((done) => { released = done; });
  const wrapped = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    const path = new URL(url).pathname;
    if (path === "/api/repos/clones") {
      polled += 1;
      if (polled === 1) {
        // The daemon answers "cloning", then the person presses Ctrl-C and the cancel settles the job, and only then does that answer arrive.
        const stale = await daemon.fetch(url, init);
        fire();
        await cancelAnswered;
        return stale;
      }
      throw new Error("socket closed");
    }
    const response = await daemon.fetch(url, init);
    if (/\/clones\/[^/]+\/cancel$/.test(path)) setTimeout(released, 20);
    return response;
  };
  const r = rig(daemon, { fetch: wrapped as NonNullable<CliIo["fetch"]>, onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 130, r.err());
  assert.match(r.err(), /cancelled; the partial clone was removed/);
  assert.doesNotMatch(r.err(), /lost contact/, "a poll that failed after the cancel settled is not a lost daemon");
});

test("a second press stops a poll that is still waiting on the daemon, and opens no trust prompt", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 30 }], cancelSettles: false });
  let fire: () => void = () => undefined;
  let polled = 0;
  const hung = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) => {
    if (new URL(url).pathname === "/api/repos/clones" && ++polled === 2) {
      fire();
      fire();
      // The daemon never answers this poll: only the second press ends it.
      await new Promise<never>((_, reject) => {
        if (init.signal?.aborted) reject(new Error("aborted"));
        else init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return daemon.fetch(url, init);
  };
  const asked: string[] = [];
  const r = rig(daemon, { fetch: hung as NonNullable<CliIo["fetch"]>, onInterrupt: (handler) => { fire = handler; return () => undefined; }, stdinIsTty: true, ask: async (question) => { asked.push(question); return "y"; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1, r.err());
  assert.match(r.err(), /stopped waiting/);
  assert.deepEqual(asked, []);

  // A poll that does answer "done" after the second press does not open the prompt either, and does not read as success.
  let again: () => void = () => undefined;
  let count = 0;
  const late = fakeDaemon({ polls: [{ state: "cloning", percent: 30 }, ...DONE], cancelSettles: false });
  const lateFetch = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    if (new URL(url).pathname === "/api/repos/clones" && ++count === 2) {
      again();
      again();
      return late.fetch(url, init);
    }
    return late.fetch(url, init);
  };
  const asked2: string[] = [];
  const l = rig(late, { fetch: lateFetch as NonNullable<CliIo["fetch"]>, onInterrupt: (handler) => { again = handler; return () => undefined; }, stdinIsTty: true, ask: async (question) => { asked2.push(question); return "y"; } });
  assert.equal(await runCli(["clone", "acme/widgets"], l.io), 1, l.err());
  assert.deepEqual(asked2, [], "no prompt after the person stopped waiting");
  assert.equal(late.trustCalls().length, 0);
});

test("two presses while the lost-start lookups are outstanding cancel by the request id instead of waiting them out", async () => {
  const daemon = fakeDaemon({ polls: DONE, startAnswerLost: true });
  let fire: () => void = () => undefined;
  const hung = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) => {
    if (new URL(url).pathname === "/api/repos/clones") {
      fire();
      fire();
      await new Promise<never>((_, reject) => {
        if (init.signal?.aborted) reject(new Error("aborted"));
        else init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }
    return daemon.fetch(url, init);
  };
  const r = rig(daemon, { fetch: hung as NonNullable<CliIo["fetch"]>, onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 130, r.err());
  assert.equal(requestCancels(daemon).length, 1);
  assert.match(r.err(), /stopped waiting; cancelled the clone that had started/);
});

test("two presses before the start answer, when the clone had already finished, still show the agent configuration it carries", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({
    polls: [{ state: "cloning", percent: 10 }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100,
    cancelFindsJob: {
      state: "done", percent: 100,
      agentConfig: [{ kind: "claude-settings", label: ".claude/settings.json", path: `${DESTINATION}/.claude/settings.json`, definesHooks: true, symlink: false }],
    },
  });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0, r.err());
  assert.match(r.out(), /This repository carries configuration that an agent started in it will load:\n  \/home\/dev\/code\/widgets\/\.claude\/settings\.json \(defines hooks, which run shell commands\)/);

  // --json stays one object: no notice is printed.
  let again: () => void = () => undefined;
  const quiet = fakeDaemon({
    polls: [{ state: "cloning", percent: 10 }], onStart: () => { again(); again(); }, startAnswerDelayMs: 100,
    cancelFindsJob: { state: "done", percent: 100, agentConfig: [{ kind: "agents-md", label: "AGENTS.md", path: `${DESTINATION}/AGENTS.md`, definesHooks: false, symlink: false }] },
  });
  const q = rig(quiet, { onInterrupt: (handler) => { again = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets", "--json"], q.io), 0);
  assert.doesNotMatch(q.out(), /carries configuration/);
});

test("--json prints a result when the request was cancelled before the daemon started a clone", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({ polls: [{ state: "cloning" }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100, startHeldBeforeAccept: true });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets", "--json"], r.io), 130);
  assert.deepEqual(JSON.parse(r.out()), { cancelled: { beforeStart: true } });
});

test("--json --trust writes one object, after trust settles: the job when the grant lands, an error when it is refused", async () => {
  const refuse = (daemon: ReturnType<typeof fakeDaemon>) => async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new URL(url).pathname === "/api/workflows/trust" ? { ok: false, status: 403, json: async () => ({ error: "no" }) } : daemon.fetch(url, init);
  const oneObject = (text: string) => { const lines = text.trimEnd().split("\n"); assert.equal(lines.length, 1, text); return JSON.parse(lines[0]!) as Record<string, unknown>; };

  // The ordinary ending.
  const fresh = fakeDaemon({ polls: DONE });
  const a = rig(fresh, { fetch: refuse(fresh) as NonNullable<CliIo["fetch"]> });
  assert.equal(await runCli(["clone", "acme/widgets", "--json", "--trust"], a.io), 1);
  assert.equal((oneObject(a.out()).error as { message: string }).message.includes("could not trust"), true, "an error object, not a completed job");
  const granted = fakeDaemon({ polls: DONE });
  const b = rig(granted);
  assert.equal(await runCli(["clone", "acme/widgets", "--json", "--trust"], b.io), 0);
  assert.equal(oneObject(b.out()).state, "done");

  // A repository that is already indexed.
  const indexed = fakeDaemon({ resolution: { onDisk: { path: "/home/dev/work/widgets" } }, polls: DONE });
  const c = rig(indexed, { fetch: refuse(indexed) as NonNullable<CliIo["fetch"]> });
  assert.equal(await runCli(["clone", "acme/widgets", "--json", "--trust"], c.io), 1);
  assert.ok("error" in oneObject(c.out()));
  const indexedOk = fakeDaemon({ resolution: { onDisk: { path: "/home/dev/work/widgets" } }, polls: DONE });
  const d = rig(indexedOk);
  assert.equal(await runCli(["clone", "acme/widgets", "--json", "--trust"], d.io), 0);
  assert.deepEqual(oneObject(d.out()), { onDisk: { path: "/home/dev/work/widgets" } });

  // Two presses before the start answer, when the clone had already finished.
  let fire: () => void = () => undefined;
  const late = fakeDaemon({ polls: [{ state: "cloning" }], onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100, cancelFindsJob: { state: "done", percent: 100 } });
  const e = rig(late, { fetch: refuse(late) as NonNullable<CliIo["fetch"]>, onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets", "--json", "--trust"], e.io), 1);
  assert.ok("error" in oneObject(e.out()));
  let again: () => void = () => undefined;
  const lateOk = fakeDaemon({ polls: [{ state: "cloning" }], onStart: () => { again(); again(); }, startAnswerDelayMs: 100, cancelFindsJob: { state: "done", percent: 100 } });
  const f = rig(lateOk, { onInterrupt: (handler) => { again = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets", "--json", "--trust"], f.io), 0);
  assert.equal(oneObject(f.out()).state, "done");
});

/** A daemon that lists several clones of the same repository: this request's (carrying its id), another client's, and an earlier finished run. */
function crowdedDaemon(extra: Partial<Parameters<typeof fakeDaemon>[0]>) {
  const listed = (poll: number, cancelledIds: ReadonlySet<string>, requestId: string | null): RepoCloneJob[] => {
    const mine = cancelledIds.has("job-7") ? job({ id: "job-7", requestIds: [String(requestId)], state: "cancelled", endedAt: 2 })
      : poll >= 3 ? job({ id: "job-7", requestIds: [String(requestId)], state: "done", percent: 100, endedAt: 2 })
      : job({ id: "job-7", requestIds: [String(requestId)], state: "cloning", percent: 40 });
    return [
      job({ id: "job-0", state: "done", percent: 100, endedAt: 1, destination: "/old/widgets", requestIds: ["an-earlier-run"] }),
      // Another client's running clone of the very same repository, into the very same folder, started just now.
      job({ id: "job-3", state: "cloning", percent: 5, requestIds: ["someone-elses-request"] }),
      mine,
    ];
  };
  return fakeDaemon({ polls: [{ state: "cloning" }], listedJobs: listed, ...extra });
}

test("recovery finds this request's job by its id in a crowded list, and never touches another client's clone of the same repository", async () => {
  // Cancelling after two presses: only job-7, the one carrying this run's request id, is ever cancelled.
  let fire: () => void = () => undefined;
  const cancelling = crowdedDaemon({ onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100 });
  const r = rig(cancelling, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 130, r.err());
  assert.equal(requestCancels(cancelling).length, 1);
  assert.equal(cancelling.calls.some((c) => /\/api\/repos\/clones\/[^/]+\/cancel$/.test(c.path)), false, "no job is cancelled by its own id from the list");

  // A lost start answer: the clone followed, trusted and reported is job-7, whose list entry carries this run's id.
  const following = crowdedDaemon({ startAnswerLost: true });
  const f = rig(following);
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], f.io), 0, f.err());
  assert.match(f.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets and added it to the index\./);
  assert.doesNotMatch(f.out(), /\/old\/widgets|other-repo/);
  assert.deepEqual(following.trustCalls().map((c) => c.body), [{ op: "grant", repo: DESTINATION, enableLive: false }], "an identified job honors --trust");
  assert.equal(requestCancels(following).length, 0);
});

test("a start answer lost after a fast clone finished reports that clone and applies --trust; one never listed is cancelled by id", async () => {
  const finishedJob = (partial: Partial<RepoCloneJob>) => (_poll: number, _cancelled: ReadonlySet<string>, requestId: string | null): RepoCloneJob[] => [
    job({ id: "job-9", requestIds: [String(requestId)], state: "done", percent: 100, endedAt: 1_600, ...partial }),
    job({ id: "job-0", requestIds: ["an-earlier-run"], state: "done", percent: 100, startedAt: 500, endedAt: 600, destination: "/old/widgets" }),
  ];

  const finished = fakeDaemon({ polls: DONE, startAnswerLost: true, listedJobs: finishedJob({}) });
  const r = rig(finished);
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], r.io), 0, r.err());
  assert.match(r.out(), /the clone of acme\/widgets had already ended; reporting its outcome/);
  assert.match(r.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets and added it to the index\./);
  assert.deepEqual(finished.trustCalls().map((c) => c.body), [{ op: "grant", repo: DESTINATION, enableLive: false }]);
  assert.equal(starts(finished).length, 1, "the start is not sent a second time");

  const failed = fakeDaemon({ polls: DONE, startAnswerLost: true, listedJobs: finishedJob({ state: "failed", percent: null, error: { code: "gh-auth", message: "gh is not signed in" } }) });
  const f = rig(failed);
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], f.io), 1);
  assert.match(f.err(), /gh is not signed in\nRun `gh auth login --web`/);
  assert.equal(failed.trustCalls().length, 0);

  // Only an earlier run is listed (it carries another id): it is not this clone, so the lost answer is the error it was, and the id is cancelled.
  const earlier = fakeDaemon({ polls: DONE, startAnswerLost: true, listedJobs: (_p, _c, _id) => [job({ id: "job-0", requestIds: ["an-earlier-run"], state: "done", endedAt: 600, destination: "/old/widgets" })] });
  const e = rig(earlier);
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], e.io), 1);
  assert.match(e.err(), /aborted due to timeout \(is the Mission Control daemon running\?\)/);
  assert.doesNotMatch(e.out(), /\/old\/widgets/);
  assert.equal(earlier.trustCalls().length, 0);
  assert.equal(requestCancels(earlier).length, 1, "the request is cancelled by id so it can never start behind the error");
});

test("a clone that appeared, or finished, between the last look and the cancel is the outcome, and --trust still applies", async () => {
  const cases: Array<[string, Partial<RepoCloneJob>, number, RegExp]> = [
    ["finished", { state: "done", percent: 100 }, 0, /had already ended; reporting its outcome[\s\S]*Cloned acme\/widgets to \/home\/dev\/code\/widgets/],
    ["failed", { state: "failed", error: { code: "gh-auth", message: "gh is not signed in" } }, 1, /gh is not signed in\nRun `gh auth login --web`/],
    ["cancelled by the cancel itself", { state: "cancelled" }, 130, /the clone of acme\/widgets it had started was cancelled/],
  ];
  for (const [label, returned, exitCode, expected] of cases) {
    const daemon = fakeDaemon({ polls: DONE, startAnswerLost: true, noJobsUntilPoll: 1_000, cancelByRequestReturns: returned });
    const r = rig(daemon);
    assert.equal(await runCli(["clone", "acme/widgets", "--trust"], r.io), exitCode, label + r.err());
    assert.match(r.out() + r.err(), expected, label);
    assert.doesNotMatch(r.err(), /aborted due to timeout/, `${label}: the lost answer is not what is reported`);
    assert.equal(requestCancels(daemon).length, 1, label);
    assert.equal(daemon.trustCalls().length, returned.state === "done" ? 1 : 0, `${label}: --trust applies to a clone that landed, and only then`);
  }
});

test("a lost start answer whose cancel cannot be confirmed warns that a clone may still start or be running", async () => {
  // The request never reached the daemon, and then the daemon refuses the cancel too.
  const refused = fakeDaemon({ polls: DONE, startLostBeforeAccept: true, cancelRefusedWith: 500 });
  const r = rig(refused);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /aborted due to timeout \(is the Mission Control daemon running\?\)\. The daemon could not be asked to cancel the request either, so a clone may still start or be running; check the dashboard before running `mctl clone` again/);
  assert.equal(requestCancels(refused).length, 1, "the cancel was attempted once");

  // The daemon accepted the job, the answer was lost, and then the daemon cannot be reached at all for the cancel.
  const inner = fakeDaemon({ polls: DONE, startAnswerLost: true, noJobsUntilPoll: 1_000 });
  const unreachableForCancel = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    if (/\/clone\/requests\/[^/]+\/cancel$/.test(new URL(url).pathname)) throw new Error("connect ECONNREFUSED");
    return inner.fetch(url, init);
  };
  const u = rig(inner, { fetch: unreachableForCancel as NonNullable<CliIo["fetch"]> });
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], u.io), 1);
  assert.match(u.err(), /could not be asked to cancel the request either, so a clone may still start or be running/);
  assert.equal(inner.trustCalls().length, 0);

  // A cancel the daemon did answer (the request never arrived, so it was remembered) needs no such warning.
  const answered = fakeDaemon({ polls: DONE, startLostBeforeAccept: true });
  const a = rig(answered);
  assert.equal(await runCli(["clone", "acme/widgets"], a.io), 1);
  assert.match(a.err(), /aborted due to timeout/);
  assert.doesNotMatch(a.err(), /could not be asked to cancel/);
});

test("recovery cannot mistake another client's clone for its own, whatever that clone looks like", async () => {
  const strangers: Array<[string, Partial<RepoCloneJob>]> = [
    ["the same repository, folder and trust, started just now by someone else", { requestIds: ["someone-elses-request"] }],
    ["a clone with no request id at all (an older client)", { requestIds: [] }],
    ["a clone started before this request", { requestIds: ["an-earlier-run"], startedAt: 1 }],
  ];
  for (const [label, stranger] of strangers) {
    const listed = () => [job({ id: "job-5", state: "cloning", percent: 20, ...stranger })];

    let fire: () => void = () => undefined;
    const pressed = fakeDaemon({ polls: [{ state: "cloning" }], listedJobs: listed, onStart: () => { fire(); fire(); }, startAnswerDelayMs: 100 });
    const p = rig(pressed, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
    assert.equal(await runCli(["clone", "acme/widgets"], p.io), 130, label);
    assert.equal(pressed.calls.some((c) => c.path === "/api/repos/clones/job-5/cancel"), false, `${label}: nobody else's clone is cancelled`);
    assert.match(p.err(), /the daemon had not started a clone for this request/, label);

    const lost = fakeDaemon({ polls: DONE, startAnswerLost: true, listedJobs: listed });
    const l = rig(lost);
    assert.equal(await runCli(["clone", "acme/widgets", "--trust"], l.io), 1, label);
    assert.match(l.err(), /aborted due to timeout \(is the Mission Control daemon running\?\)/, label);
    assert.equal(lost.trustCalls().length, 0, `${label}: no trust is granted to it`);
    assert.doesNotMatch(l.out(), /following it|Cloned/, label);
  }
});

test("a start answer lost after the daemon accepted the job is recovered by its request id, and the clone is followed", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 50 }, ...DONE], startAnswerLost: true });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0, r.err());
  assert.match(r.out(), /The daemon did not answer the start request, but the clone of acme\/widgets is running; following it\./);
  assert.match(r.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets/);
  assert.equal(starts(daemon).length, 1, "the start is never sent a second time");

  // The request never reached the daemon: the lost answer is reported as it was, and the id is cancelled so it cannot start later.
  const none = fakeDaemon({ polls: DONE, startLostBeforeAccept: true });
  const lost = rig(none);
  assert.equal(await runCli(["clone", "acme/widgets"], lost.io), 1);
  assert.match(lost.err(), /aborted due to timeout \(is the Mission Control daemon running\?\)/);
  assert.equal(requestCancels(none).length, 1);
  assert.equal(none.calls.filter((c) => c.path === "/api/repos/clones").length, 4, "the lookup is bounded");
});

test("a second Ctrl-C after a refused cancel does not claim the daemon is cleaning up", async () => {
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({
    polls: [{ state: "cloning", percent: 30 }],
    cancelRefusedWith: 500,
    onPoll: (n) => { if (n === 2 || n === 3) fire(); },
  });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /could not ask the daemon to cancel/);
  assert.match(r.err(), /did not confirm the cancel request, so the clone may still be running and leave a checkout at \/home\/dev\/code\/widgets/);
  assert.doesNotMatch(r.err(), /finishes cleaning up/);
});

test("a second Ctrl-C says the daemon finishes the cleanup only when it stopped the job", async () => {
  // The daemon stopped the job (it answers cancelled) but is slow to show it: leaving is safe.
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({
    polls: [{ state: "cloning", percent: 30 }],
    listLagsAfterCancel: true,
    onPoll: (n) => { if (n === 2 || n === 3) fire(); },
  });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.equal(daemon.calls.filter((c) => c.path === "/api/repos/clones/job-1/cancel").length, 1, "only the first press asks");
  assert.match(r.err(), /stopped waiting; the daemon finishes cleaning up on its own/);
  assert.doesNotMatch(r.err(), /could not cancel it/);
});

test("a cancel the daemon answers without stopping the job is not reported as cleanup under way", async () => {
  // The daemon answers 200, but the clone is already finishing and cannot be undone: it will land.
  let fire: () => void = () => undefined;
  const daemon = fakeDaemon({
    polls: [{ state: "cloning", percent: 30 }],
    cancelSettles: false,
    onPoll: (n) => { if (n === 2 || n === 3) fire(); },
  });
  const r = rig(daemon, { onInterrupt: (handler) => { fire = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /the daemon could not cancel it \(the clone is cloning\), so it may still finish and leave a checkout at \/home\/dev\/code\/widgets; waiting for it to end/);
  assert.match(r.err(), /stopped waiting, but the daemon did not confirm the cancel request, so the clone may still be running and leave a checkout at \/home\/dev\/code\/widgets/);
  assert.doesNotMatch(r.err(), /finishes cleaning up/);

  // And when it does land while the person is still waiting, the outcome is the clone, not a cancellation.
  let again: () => void = () => undefined;
  const lands = fakeDaemon({
    polls: [{ state: "finishing", percent: 100 }, { state: "done", percent: 100, endedAt: 2 }],
    cancelSettles: false,
    onPoll: (n) => { if (n === 1) again(); },
  });
  const l = rig(lands, { onInterrupt: (handler) => { again = handler; return () => undefined; } });
  assert.equal(await runCli(["clone", "acme/widgets"], l.io), 0, l.err());
  assert.match(l.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets/);
  assert.match(l.err(), /could not cancel it/);
});

test("a failed clone exits 1 with the sentence for its error code", async () => {
  const cases: Array<[Partial<RepoCloneJob>, RegExp]> = [
    [{ state: "failed", error: { code: "gh-auth", message: "gh is not signed in" } }, /gh is not signed in\nRun `gh auth login --web`, then try again\./],
    [{ state: "failed", error: { code: "sso", message: "acme enforces SAML SSO", authorizeUrl: "https://github.com/orgs/acme/sso?authorization_request=1" } }, /acme enforces SAML SSO\nAuthorize gh for the organization, then try again: https:\/\/github\.com\/orgs\/acme\/sso\?authorization_request=1/],
    [{ state: "failed", error: { code: "gh-missing", message: "gh is not installed" } }, /gh is not installed\nInstall the GitHub CLI from https:\/\/cli\.github\.com, then run `gh auth login --web`\./],
    [{ state: "failed", error: { code: "disk-full", message: "There is no space left on the disk." } }, /mctl clone: There is no space left on the disk\.\n$/],
    [{ state: "interrupted" }, /the daemon restarted during the clone; run it again/],
  ];
  for (const [step, expected] of cases) {
    const r = rig(fakeDaemon({ polls: [{ ...step, endedAt: 2 }] }));
    assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1, JSON.stringify(step));
    assert.match(r.err(), expected);
    assert.doesNotMatch(r.out(), /Cloned acme\/widgets/);
  }
});

test("a resolve refusal exits 1 with the remedy, and an unparseable reference is a usage error that never calls the daemon", async () => {
  const notFound = fakeDaemon({ resolveRefusal: { status: 404, body: { error: "acme/widgets was not found, or me cannot read it", code: "not-found" } }, polls: DONE });
  const r = rig(notFound);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /was not found, or me cannot read it/);
  assert.equal(starts(notFound).length, 0);

  const sso = fakeDaemon({ resolveRefusal: { status: 503, body: { error: "SSO required", code: "sso", authorizeUrl: "https://github.com/orgs/acme/sso" } }, polls: DONE });
  const s = rig(sso);
  assert.equal(await runCli(["clone", "acme/widgets"], s.io), 1);
  assert.match(s.err(), /Authorize gh for the organization, then try again: https:\/\/github\.com\/orgs\/acme\/sso/);

  const never = fakeDaemon({ polls: DONE });
  const bad = rig(never);
  assert.equal(await runCli(["clone", "https://gitlab.com/acme/widgets"], bad.io), 2);
  assert.match(bad.err(), /not a github\.com repository/);
  assert.equal(never.calls.length, 0);
});

test("usage errors exit 2: no repository, two, an unknown flag, --into without a folder", async () => {
  for (const args of [["clone"], ["clone", "a/b", "c/d"], ["clone", "a/b", "--bogus"], ["clone", "a/b", "--into"]]) {
    const daemon = fakeDaemon({ polls: DONE });
    const r = rig(daemon);
    assert.equal(await runCli(args, r.io), 2, args.join(" "));
    assert.match(r.err(), /usage: mctl clone <owner\/name \| url>/);
    assert.equal(daemon.calls.length, 0);
  }
});

test("--trust grants Workflows only, through the call mctl trust makes, after the clone", async () => {
  const daemon = fakeDaemon({ polls: DONE });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], r.io), 0);
  assert.deepEqual(starts(daemon).map((c) => (c.body as { trust: string }).trust), ["none"], "the clone itself is still requested with no trust");
  assert.deepEqual(daemon.trustCalls().map((c) => c.body), [{ op: "grant", repo: DESTINATION, enableLive: false }]);
  assert.match(r.out(), /trusted \/home\/dev\/code\/widgets for Workflows; Live delivery is off, so workflows that deliver are still refused/);
  assert.ok(daemon.calls.findIndex((c) => c.path === "/api/workflows/trust") > daemon.calls.findIndex((c) => c.path === "/api/repos/clone"));
});

test("on a terminal the trust prompt names the path and its scope, and only y grants", async () => {
  for (const [answer, trusted] of [["y", true], ["Yes", true], ["", false], ["n", false], [null, false]] as const) {
    const term = terminal([answer]);
    const daemon = fakeDaemon({ polls: DONE });
    const r = rig(daemon, term.io);
    assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0, String(answer));
    assert.deepEqual(term.asked, ["Trust /home/dev/code/widgets for Workflows? Foreman and GitHub Inspector grants are made in Settings > Trust. [y/N] "]);
    assert.equal(daemon.trustCalls().length, trusted ? 1 : 0, String(answer));
  }
});

test("without a terminal there is no prompt and no trust, and a folder already trusted is not asked about", async () => {
  const piped = fakeDaemon({ polls: DONE });
  // `ask` is present but stdin is not a terminal: still no prompt.
  const noTty = rig(piped, { ask: async () => { throw new Error("must not ask"); }, stdinIsTty: false });
  assert.equal(await runCli(["clone", "acme/widgets"], noTty.io), 0);
  assert.equal(piped.trustCalls().length, 0);

  const covered = fakeDaemon({ polls: [{ state: "done", trusted: true, endedAt: 2 }] });
  const term = terminal(["y"]);
  const r = rig(covered, term.io);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0);
  assert.deepEqual(term.asked, []);
  assert.match(r.out(), /already trusted \(its clone folder is trusted\)/);
  assert.equal(covered.trustCalls().length, 0);
});

test("a refused trust grant fails the command after the clone, and says so", async () => {
  const daemon = fakeDaemon({ polls: DONE });
  const refusing = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) =>
    new URL(url).pathname === "/api/workflows/trust" ? { ok: false, status: 403, json: async () => ({ error: "no" }) } : daemon.fetch(url, init);
  const r = rig(daemon, { fetch: refusing as NonNullable<CliIo["fetch"]> });
  assert.equal(await runCli(["clone", "acme/widgets", "--trust"], r.io), 1);
  assert.match(r.out(), /Cloned acme\/widgets to/);
  assert.match(r.err(), /cloned acme\/widgets to \/home\/dev\/code\/widgets, but could not trust/);
});

test("the clone lists what it configures for the first agent", async () => {
  const daemon = fakeDaemon({
    polls: [{
      state: "done", endedAt: 2,
      agentConfig: [
        { kind: "claude-settings", label: ".claude/settings.json", path: `${DESTINATION}/.claude/settings.json`, definesHooks: true, symlink: false },
        { kind: "agents-md", label: "AGENTS.md", path: `${DESTINATION}/AGENTS.md`, definesHooks: false, symlink: true },
      ],
    }],
  });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0);
  assert.match(r.out(), /This repository carries configuration that an agent started in it will load:\n  \/home\/dev\/code\/widgets\/\.claude\/settings\.json \(defines hooks, which run shell commands\)\n  \/home\/dev\/code\/widgets\/AGENTS\.md \(a symlink, not followed\)\n/);
});

test("--json prints the final job and nothing else on stdout, and asks nothing", async () => {
  const term = terminal(["y"]);
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 50 }, ...DONE] });
  const r = rig(daemon, { ...term.io, stderrIsTty: false });
  assert.equal(await runCli(["clone", "acme/widgets", "--json"], r.io), 0);
  const lines = r.out().trimEnd().split("\n");
  assert.equal(lines.length, 1);
  const printed = JSON.parse(lines[0]!) as RepoCloneJob;
  assert.equal(printed.state, "done");
  assert.equal(printed.destination, DESTINATION);
  assert.deepEqual(term.asked, []);
  assert.equal(r.err(), "", "no progress is drawn in JSON mode");

  const failing = fakeDaemon({ resolveRefusal: { status: 404, body: { error: "not found", code: "not-found" } }, polls: DONE });
  const f = rig(failing);
  assert.equal(await runCli(["clone", "acme/widgets", "--json"], f.io), 1);
  assert.deepEqual(JSON.parse(f.out()), { error: { code: "not-found", message: "not found" } });

  const onDisk = fakeDaemon({ resolution: { onDisk: { path: "/p" } }, polls: DONE });
  const d = rig(onDisk);
  assert.equal(await runCli(["clone", "acme/widgets", "--json"], d.io), 0);
  assert.deepEqual(JSON.parse(d.out()), { onDisk: { path: "/p" } });
});

test("with the preview off or a daemon without the routes, it says so and does nothing", async () => {
  const off = fakeDaemon({ flag: "off", polls: DONE });
  const r = rig(off);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /cloning is a preview and is turned off\. Turn on "Clone repositories from GitHub" in Mission Control under Settings > Feature flags/);
  assert.equal(off.calls.length, 1, "one read of the config settles it");

  const old = fakeDaemon({ flag: "old", polls: DONE });
  const o = rig(old);
  assert.equal(await runCli(["clone", "acme/widgets"], o.io), 1);
  assert.match(o.err(), /does not have the clone routes/);
});

test("a daemon that cannot be reached names it", async () => {
  const r = rig(fakeDaemon({ polls: DONE }), { fetch: (async () => { throw new Error("connect ECONNREFUSED"); }) as NonNullable<CliIo["fetch"]> });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /ECONNREFUSED \(is the Mission Control daemon running\?\)/);
});

test("joining a clone that is already running says so", async () => {
  const daemon = fakeDaemon({ joined: true, polls: DONE });
  const r = rig(daemon);
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0);
  assert.match(r.out(), /A clone of acme\/widgets is already running; following it\./);
});

test("losing the daemon mid-clone stops with a message that the clone may still be running", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 5 }] });
  let healthy = true;
  const flaky = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    if (new URL(url).pathname === "/api/repos/clones" && !healthy) throw new Error("socket closed");
    const answer = await daemon.fetch(url, init);
    if (new URL(url).pathname === "/api/repos/clones") healthy = false;
    return answer;
  };
  const r = rig(daemon, { fetch: flaky as NonNullable<CliIo["fetch"]> });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.match(r.err(), /lost contact with the daemon \(socket closed.*\); the clone may still be running/);
});

/** A fetch that fails the Nth poll of the job list for every N the predicate names, and otherwise asks the daemon. */
function flakyPolls(daemon: ReturnType<typeof fakeDaemon>, fails: (attempt: number) => boolean) {
  let attempts = 0;
  const fetchFlaky = async (url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) => {
    if (new URL(url).pathname === "/api/repos/clones") {
      attempts += 1;
      if (fails(attempts)) throw new Error("socket closed");
    }
    return daemon.fetch(url, init);
  };
  return { fetch: fetchFlaky as NonNullable<CliIo["fetch"]>, attempts: () => attempts };
}

test("up to four failed polls in a row are survived, and a good poll starts the count again", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 40 }, ...DONE] });
  // Four failures, one good poll (still cloning), four more failures, then the poll that finds it done.
  const flaky = flakyPolls(daemon, (attempt) => (attempt >= 1 && attempt <= 4) || (attempt >= 6 && attempt <= 9));
  const r = rig(daemon, { fetch: flaky.fetch });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 0, r.err());
  assert.equal(flaky.attempts(), 10, "every failed poll was retried");
  assert.match(r.out(), /Cloned acme\/widgets to \/home\/dev\/code\/widgets/);
  assert.doesNotMatch(r.err(), /lost contact/);
});

test("the fifth failed poll in a row gives up at once and says the clone may still be running", async () => {
  const daemon = fakeDaemon({ polls: [{ state: "cloning", percent: 40 }, ...DONE] });
  const flaky = flakyPolls(daemon, () => true);
  const r = rig(daemon, { fetch: flaky.fetch });
  assert.equal(await runCli(["clone", "acme/widgets"], r.io), 1);
  assert.equal(flaky.attempts(), 5, "no sixth poll is made");
  assert.match(r.err(), /lost contact with the daemon \(socket closed.*\); the clone may still be running/);
  assert.doesNotMatch(r.out(), /Cloned acme\/widgets/);
});

test("help lists clone and its flags", async () => {
  const r = rig(fakeDaemon({ polls: DONE }));
  assert.equal(await runCli(["--help"], r.io), 0);
  assert.match(r.out(), /^  clone\s+Clone a GitHub repository through Mission Control$/m);
  const help = rig(fakeDaemon({ polls: DONE }));
  assert.equal(await runCli(["clone", "--help"], help.io), 0);
  assert.match(help.out(), /--trust/);
});
