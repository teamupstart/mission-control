// `mctl run`, the rest of the dispatch form: prompt sources, --shelve, --depends-on, --priority,
// --label, repeated --repo, --persona and --name. Commands run through the CLI's injectable IO and
// fetch seam against a fake daemon that answers catalogs and the task list from the real builders
// and `POST /dispatch/run` with the real planner (`planRun`), so the refusals under test are the
// daemon's own words, not a copy.
import { BUILTIN_WORKFLOW_DEFAULTS } from "../src/shared/task.ts";
import assert from "node:assert/strict";
import { RunWatchLineSchema } from "../src/shared/home-dispatch-run-watch.ts";
import { readFileSync } from "node:fs";
import test from "node:test";
import { command as run, stripComments } from "../src/cli/commands/run.ts";
import type { CliIo } from "../src/cli/commands/index.ts";
import { runCli, usageText } from "../src/cli/index.ts";
import { kindsCatalog, modelsCatalog, personasCatalog, reposCatalog, workflowsCatalog } from "../src/server/home-dispatch/catalog.ts";
import { planRun, type RunFacts } from "../src/server/home-dispatch/run.ts";
import {
  RunAnswerSchema,
  RunRequestSchema,
  RunResultSchema,
  type RunAnswer,
  type RunRequest,
} from "../src/shared/home-dispatch-run.ts";
import { SessionListSchema, type SessionRow } from "../src/shared/home-dispatch-sessions.ts";

const REPOS = ["/work/mission-control", "/work/other-repo", "/work/third-repo"];
const PERSONAS = [
  { id: "builtin:reviewer", name: "Reviewer", builtin: true },
  { id: "persona-2", name: "Release Captain" },
];

/** The daemon's facts, as fixtures; the rules that read them are the real ones. */
const FACTS: RunFacts = {
  conductorEnabled: false,
  workflows: [],
  configured: {},
  builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1,
  planStorage: "repository",
  modelChoices: (agent) => modelsCatalog().providers.find((provider) => provider.slug === agent)!.models.map((model) => ({ id: model.slug, label: model.name })),
  defaultAgent: () => "claude",
  defaultModel: () => "claude-opus-5-5",
  defaultEffort: () => "high",
  agentUnavailable: () => null,
  workflowNeedsLive: () => false,
  persona: (id) => PERSONAS.find((persona) => persona.id === id) ?? null,
  taskName: (id) => TASKS.find((row) => row.taskId === id)?.name ?? null,
  callSignsInUse: () => ["Granite"],
};

function row(over: Partial<SessionRow> & { taskId: string; name: string }): SessionRow {
  return {
    sessionId: over.taskId,
    kind: "task",
    state: "backlog",
    agent: "claude",
    provider: "Claude Code",
    needsYou: false,
    ...over,
  };
}

/** A running task with two sessions, a backlog task with none, and an ad-hoc session. */
const TASKS: SessionRow[] = [
  row({ taskId: "task-running", sessionId: "sess-a", name: "Basalt", callSign: "Basalt", state: "working", runtime: "sdk" }),
  row({ taskId: "task-running", sessionId: "sess-b", name: "Basalt", callSign: "Basalt", state: "ended", runtime: "sdk" }),
  row({ taskId: "task-backlog", name: "Migrate the billing tables" }),
  // A backlog task with a call sign: its row is named by the call sign, and the title is the task field.
  row({ taskId: "task-heron", name: "Quiet Heron", callSign: "Quiet Heron", task: "Rotate the signing keys" }),
  // An ad-hoc session whose name a task also has: it has no task id, so it cannot be a dependency.
  { sessionId: "adhoc-2", kind: "ad-hoc", name: "Migrate the billing tables", state: "idle", agent: "claude", provider: "Claude Code", runtime: "terminal", needsYou: false },
  { sessionId: "adhoc-1", kind: "ad-hoc", name: "scratch", state: "idle", agent: "claude", provider: "Claude Code", runtime: "terminal", needsYou: false },
];

interface Daemon {
  creates: RunRequest[];
  urls: string[];
  /** What `/dispatch/run` answers for a real create, over the planner's plan. */
  created: Partial<RunAnswer>;
}

function daemon(created: Partial<RunAnswer> = {}): Daemon {
  return { creates: [], urls: [], created, };
}

function fetcher(state: Daemon): NonNullable<CliIo["fetch"]> {
  return async (url, init) => {
    const parsed = new URL(url);
    state.urls.push(parsed.pathname + parsed.search);
    const json = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code });
    const catalog = /^\/dispatch\/catalog\/(.+)$/.exec(parsed.pathname)?.[1];
    if (catalog === "kinds") return json(kindsCatalog());
    if (catalog === "workflows") return json(workflowsCatalog({ workflows: [], configured: {}, builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1, planStorage: "repository" }));
    if (catalog === "models") return json(modelsCatalog());
    if (catalog === "personas") return json(personasCatalog(PERSONAS));
    if (catalog === "repos") {
      const here = parsed.searchParams.get("here");
      const holds = REPOS.find((repo) => here === repo || here?.startsWith(repo + "/")) ?? null;
      return json(reposCatalog(REPOS, holds));
    }
    if (parsed.pathname === "/dispatch/sessions") {
      const withTasks = parsed.searchParams.get("tasks") === "1";
      const rows = withTasks ? TASKS : TASKS.filter((entry) => entry.state !== "backlog");
      return json(SessionListSchema.parse({ sessions: rows }));
    }
    if (parsed.pathname === "/dispatch/run" && init?.method === "POST") {
      const request = RunRequestSchema.parse(JSON.parse(String(init.body)));
      state.creates.push(request);
      const planned = planRun(request, FACTS);
      if (!planned.ok) return json(planned.refusal, 400);
      if (request.dryRun) return json({ preview: true, plan: planned.plan });
      const answer = {
        preview: false,
        plan: planned.plan,
        task: { id: "task-new", title: "Fix the flaky login test", callSign: "Quartz" },
        ...state.created,
      };
      return json(RunAnswerSchema.parse(answer));
    }
    return json({}, 404);
  };
}

function harness(state: Daemon, over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const io: CliIo = {
    stdout: (text) => out.push(text),
    stderr: (text) => err.push(text),
    env: {},
    cwd: "/work/mission-control/src",
    stdinIsTty: false,
    fetch: fetcher(state),
    ...over,
  };
  return { io, stdout: () => out.join(""), stderr: () => err.join("") };
}

const TERMINAL: Partial<CliIo> = { stdinIsTty: true, stdoutIsTty: true };

/** What an editor session saved: the text the person left in the file. */
function saved(text: string): string {
  return text;
}

// ---- 1. a prompt from a file or from piped stdin is the description, byte for byte ----

test("-f <file> creates a task whose description equals the file", async () => {
  const state = daemon({ shelved: true });
  const text = "Fix the flaky login test.\n\nIt fails on CI about one run in ten.\n";
  const asked: string[] = [];
  const { io } = harness(state, { readFile: async (path) => (asked.push(path), text) });
  assert.equal(await run.run(["-f", "notes/task.md", "--shelve"], io), 0);
  assert.equal(state.creates[0]!.prompt, text);
  assert.deepEqual(asked, ["/work/mission-control/src/notes/task.md"], "a relative path is read from the working directory");
});

test("`-` with piped stdin creates a task whose description equals the input", async () => {
  const state = daemon({ shelved: true });
  const text = "Rewrite the retry loop\nso it backs off.";
  const { io } = harness(state, { readStdin: async () => text });
  assert.equal(await run.run(["-", "--shelve"], io), 0);
  assert.equal(state.creates[0]!.prompt, text);
});

test("an unreadable or empty file, and an empty stdin, are usage errors that create nothing", async () => {
  const state = daemon();
  const missing = harness(state, { readFile: async () => { throw new Error("ENOENT: no such file"); } });
  assert.equal(await run.run(["-f", "nope.md"], missing.io), 2);
  assert.match(missing.stderr(), /cannot read nope\.md: ENOENT/);
  const empty = harness(state, { readFile: async () => "  \n" });
  assert.equal(await run.run(["-f", "empty.md"], empty.io), 2);
  assert.match(empty.stderr(), /empty\.md is empty/);
  const silent = harness(state, { readStdin: async () => "" });
  assert.equal(await run.run(["-"], silent.io), 2);
  assert.match(silent.stderr(), /stdin is empty/);
  assert.equal(state.creates.length, 0);
});

test("`-` on a terminal never waits for stdin", async () => {
  const state = daemon();
  let read = false;
  const { io, stderr } = harness(state, { ...TERMINAL, readStdin: async () => ((read = true), "x") });
  assert.equal(await run.run(["-"], io), 2);
  assert.equal(read, false);
  assert.match(stderr(), /stdin is a terminal/);
});

// ---- 2. the editor ----

test("with no prompt on a terminal the editor named by VISUAL opens on a template, and comment lines are stripped", async () => {
  const state = daemon({ shelved: true });
  const opened: string[] = [];
  const { io } = harness(state, {
    ...TERMINAL,
    env: { VISUAL: "fake-visual -w", EDITOR: "fake-editor" },
    edit: async (template) => {
      opened.push(template);
      return saved("Add rate limiting to the export job\n# a comment the person left\n\nCap it at ten requests a minute.\n# Describe the task above\n");
    },
  });
  assert.equal(await run.run(["--shelve"], io), 0);
  assert.equal(opened.length, 1);
  assert.match(opened[0]!, /^# Describe the task above/m, "the template is made of comment lines");
  assert.equal(state.creates[0]!.prompt, "Add rate limiting to the export job\n\nCap it at ten requests a minute.");
});

test("VISUAL wins over EDITOR, and EDITOR is used when VISUAL is not set", async () => {
  for (const [env, named] of [[{ VISUAL: "fake-visual -w", EDITOR: "fake-editor" }, "fake-visual -w"], [{ EDITOR: "fake-editor" }, "fake-editor"]] as const) {
    const { io, stderr } = harness(daemon(), { ...TERMINAL, env, edit: async () => null });
    assert.equal(await run.run([], io), 1);
    assert.match(stderr(), new RegExp(`the editor \\(${named}\\) did not finish cleanly`));
  }
});

test("an editor session that leaves only comments exits 1 and sends no create request", async () => {
  const state = daemon();
  const { io, stderr } = harness(state, { ...TERMINAL, env: { EDITOR: "fake-editor" }, edit: async (template) => saved(template) });
  assert.equal(await run.run([], io), 1);
  assert.equal(state.creates.length, 0);
  assert.match(stderr(), /description is empty, so nothing was created/);
});

test("an editor that fails exits 1 and sends no create request", async () => {
  const state = daemon();
  const { io, stderr } = harness(state, { ...TERMINAL, env: { EDITOR: "fake-editor" }, edit: async () => null });
  assert.equal(await run.run([], io), 1);
  assert.equal(state.creates.length, 0);
  assert.match(stderr(), /did not finish cleanly/);
});

test("the editor opens after the names are checked, so a typo never costs a written description", async () => {
  const state = daemon();
  let opened = false;
  const { io } = harness(state, { ...TERMINAL, env: { EDITOR: "fake-editor" }, edit: async () => ((opened = true), saved("text")) });
  assert.equal(await run.run(["--priority", "urgent"], io), 2);
  assert.equal(opened, false);
});

test("no editor configured on a terminal is a usage error that names VISUAL and EDITOR", async () => {
  const state = daemon();
  const { io, stderr } = harness(state, { ...TERMINAL, edit: async () => saved("x") });
  assert.equal(await run.run([], io), 2);
  assert.match(stderr(), /VISUAL or EDITOR/);
});

test("stripComments removes comment lines and the blank lines around the rest", () => {
  assert.equal(stripComments("\n# top\nbody line\n# middle\nsecond\n\n# end\n"), "body line\nsecond");
  assert.equal(stripComments("# only\n# comments\n"), "");
});

// ---- 3. more than one source, or none without a terminal ----

test("two prompt sources are a usage error, whichever two", async () => {
  const state = daemon();
  const io = () => harness(state, { readFile: async () => "from file", readStdin: async () => "from stdin" });
  for (const argv of [["a prompt", "-f", "x.md"], ["a prompt", "-"], ["-f", "x.md", "-"]]) {
    const { io: handle, stderr } = io();
    assert.equal(await run.run(argv, handle), 2, argv.join(" "));
    assert.match(stderr(), /one way only/);
  }
  assert.equal(state.creates.length, 0);
});

test("no prompt without a terminal exits 2 and names the flags that supply one, without waiting", async () => {
  const state = daemon();
  const { io, stderr } = harness(state, { stdinIsTty: false, stdoutIsTty: false });
  assert.equal(await run.run([], io), 2);
  assert.match(stderr(), /missing <prompt>.*-f <file>.*-/);
  assert.equal(state.creates.length, 0);
  // Only stdin being a terminal is not enough either: stdout is piped.
  const piped = harness(state, { stdinIsTty: true, stdoutIsTty: false, edit: async () => saved("x"), env: { EDITOR: "e" } });
  assert.equal(await run.run([], piped.io), 2);
});

// ---- 4. --shelve ----

test("--shelve saves to the backlog, starts nothing, does not poll and exits 0 at once", async () => {
  const state = daemon({ shelved: true, task: { id: "task-new", title: "Fix the flaky login test" } });
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["fix the flaky login test", "--shelve"], io), 0);
  assert.equal(state.creates[0]!.shelve, true);
  assert.match(stdout(), /^Saved "Fix the flaky login test" to the backlog\. Nothing was started/);
  assert.equal(state.urls.some((url) => url.startsWith("/dispatch/runs/")), false, "a saved task is not waited on");
});

test("--shelve --json prints a saved outcome that validates", async () => {
  const state = daemon({ shelved: true });
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["x task", "--shelve", "--json"], io), 0);
  const result = RunResultSchema.parse(JSON.parse(stdout()));
  assert.equal(result.outcome, "saved");
  assert.equal(result.task?.id, "task-new");
});

test("a --shelve dry run previews a save", async () => {
  const state = daemon();
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["x task", "--shelve", "--dry-run"], io), 0);
  assert.match(stdout(), /would save to the backlog/);
});

// ---- 5. --depends-on ----

test("--depends-on a backlog task resolves it by name, creates the task waiting, names the dependency and does not wait", async () => {
  const state = daemon({ waitingOn: [{ id: "task-backlog", name: "Migrate the billing tables" }] });
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["ship the report", "--depends-on", "migrate the billing tables"], io), 0);
  assert.deepEqual(state.creates[0]!.dependsOn, ["task-backlog"]);
  assert.match(stdout(), /Created "Fix the flaky login test" as Quartz, waiting on Migrate the billing tables\. It starts when they finish/);
  assert.equal(state.urls.some((url) => url.startsWith("/dispatch/runs/")), false, "a waiting task is not waited on for a launch");
  assert.ok(state.urls.includes("/dispatch/sessions?all=1&tasks=1"), "dependencies are read through the shared target resolver, backlog included");
});

test("--depends-on is repeatable, takes a call sign or a full id, and names a task with two sessions once", async () => {
  const state = daemon({ waitingOn: [{ id: "task-running", name: "Basalt" }] });
  const { io } = harness(state);
  assert.equal(await run.run(["x task", "--depends-on", "basalt", "--depends-on", "task-backlog", "--depends-on", "sess-b"], io), 0);
  assert.deepEqual(state.creates[0]!.dependsOn, ["task-running", "task-backlog"], "a call sign shared by two sessions of one task is not ambiguous");
});

test("--depends-on --json reports the waiting outcome and what it waits on", async () => {
  const state = daemon({ waitingOn: [{ id: "task-backlog", name: "Migrate the billing tables" }] });
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["x task", "--depends-on", "task-backlog", "--json"], io), 0);
  const result = RunResultSchema.parse(JSON.parse(stdout()));
  assert.equal(result.outcome, "waiting");
  assert.deepEqual(result.waitingOn, [{ id: "task-backlog", name: "Migrate the billing tables" }]);
});

test("a dependency that is already met is not waited on and the run is watched as usual", async () => {
  // The daemon answers no waitingOn: the task launches, so the command goes on to poll its status.
  const state = daemon();
  const base = fetcher(state);
  const running = { outcome: "running", taskStatus: "running", task: { id: "task-new", title: "Fix the flaky login test", callSign: "Quartz" } };
  let watched = 0;
  const { io } = harness(state, {
    fetch: async (url, init) => {
      if (!new URL(url).pathname.startsWith("/dispatch/runs/")) return base(url, init);
      watched++;
      return new Response(JSON.stringify(running));
    },
  });
  assert.equal(await run.run(["x task", "--depends-on", "task-running", "--timeout", "1"], io), 0);
  assert.equal(watched, 1, "the run was watched once, and the watch succeeded");
});

// ---- 6. unknown names are exit 2 with a did-you-mean ----

test("an unknown dependency, priority or Persona exits 2 with a did-you-mean and creates nothing", async () => {
  const state = daemon();
  const dependency = harness(state);
  assert.equal(await run.run(["x", "--depends-on", "basalts"], dependency.io), 2);
  assert.match(dependency.stderr(), /no task is named basalts\. Did you mean Basalt\?/);

  const priority = harness(state);
  assert.equal(await run.run(["x", "--priority", "hgih"], priority.io), 2);
  assert.match(priority.stderr(), /unknown priority hgih\. Did you mean high\? Valid prioritys: low, med, high, blocker/);

  const persona = harness(state);
  assert.equal(await run.run(["x", "--persona", "revewer"], persona.io), 2);
  assert.match(persona.stderr(), /unknown persona revewer\. Did you mean/);
  assert.equal(state.creates.length, 0);
});

test("a priority and a Persona match by slug or exact name in any letter case, never by prefix", async () => {
  const state = daemon({ shelved: true });
  const { io } = harness(state);
  assert.equal(await run.run(["x", "--shelve", "--priority", "MEDIUM", "--persona", "release captain"], io), 0);
  assert.equal(state.creates[0]!.priority, "med");
  assert.equal(state.creates[0]!.personaId, "persona-2");
  const prefix = harness(state);
  assert.equal(await run.run(["x", "--priority", "me"], prefix.io), 2);
});

test("--dependes-on style typos are caught by the flag reader with a suggestion", async () => {
  const { io, stderr } = harness(daemon());
  assert.equal(await run.run(["x", "--depend-on", "a"], io), 2);
  assert.match(stderr(), /unknown flag --depend-on\. Did you mean --depends-on\?/);
});

// ---- priority and labels ----

test("--priority and repeated --label reach the request, and the preview shows what the daemon will store", async () => {
  const state = daemon();
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["x", "--dry-run", "--priority", "blocker", "--label", "billing", "--label", " Billing ", "--label", "q4"], io), 0);
  assert.equal(state.creates[0]!.priority, "blocker");
  assert.deepEqual(state.creates[0]!.labels, ["billing", " Billing ", "q4"]);
  assert.match(stdout(), /priority {4}Blocker/);
  assert.match(stdout(), /labels {6}billing, q4/, "labels are normalized as the dashboard does: trimmed and de-duplicated");
});

// ---- 7. repositories ----

test("two --repo flags send a primary and an attached repository, in order", async () => {
  const state = daemon({ shelved: true });
  const { io } = harness(state);
  assert.equal(await run.run(["x", "--shelve", "--repo", "other-repo", "--repo", "mission-control"], io), 0);
  assert.equal(state.creates[0]!.repo, "/work/other-repo");
  assert.deepEqual(state.creates[0]!.attach, ["/work/mission-control"]);
});

test("--here makes the repository holding the working directory primary, and every --repo is attached", async () => {
  const state = daemon({ shelved: true });
  const { io } = harness(state);
  assert.equal(await run.run(["x", "--shelve", "--here", "--repo", "other-repo", "--repo", "third-repo"], io), 0);
  assert.equal(state.creates[0]!.repo, "/work/mission-control");
  assert.deepEqual(state.creates[0]!.attach, ["/work/other-repo", "/work/third-repo"]);
});

test("--here outside a workspace repository, and a repository named twice, are usage errors", async () => {
  const state = daemon();
  const outside = harness(state, { cwd: "/tmp/elsewhere" });
  assert.equal(await run.run(["x", "--here"], outside.io), 2);
  assert.match(outside.stderr(), /is not inside a workspace repository/);
  const twice = harness(state);
  assert.equal(await run.run(["x", "--repo", "other-repo", "--repo", "other-repo"], twice.io), 2);
  assert.match(twice.stderr(), /already named/);
  const both = harness(state);
  assert.equal(await run.run(["x", "--here", "--repo", "mission-control"], both.io), 2);
  assert.equal(state.creates.length, 0);
});

test("the summary names each attached repository", async () => {
  const state = daemon({ shelved: true });
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["x", "--shelve", "--repo", "mission-control", "--repo", "other-repo"], io), 0);
  assert.match(stdout(), /also in {5}other-repo/);
});

// ---- Persona and call sign ----

test("--persona sends the Persona's id and the summary names it", async () => {
  const state = daemon({ shelved: true });
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["x", "--shelve", "--persona", "reviewer"], io), 0);
  assert.equal(state.creates[0]!.personaId, "builtin:reviewer");
  assert.match(stdout(), /persona {5}Reviewer/);
});

// ---- 8. a call sign the dashboard would refuse ----

test("--name sends the call sign", async () => {
  const state = daemon({ shelved: true });
  const { io } = harness(state);
  assert.equal(await run.run(["x", "--shelve", "--name", "Sable"], io), 0);
  assert.equal(state.creates[0]!.callSign, "Sable");
});

test("a call sign already in use is refused with the dashboard's reason and nothing is created", async () => {
  const state = daemon();
  const { io, stderr } = harness(state);
  assert.equal(await run.run(["x", "--shelve", "--name", "  granite "], io), 2);
  assert.match(stderr(), /the call sign “granite” is already in use\. It can be heard as Granite, which another agent answers to\./);
  assert.match(stderr(), /Nothing was created/);
});

test("the planner refuses a persona that does not exist and names the id", () => {
  const refused = planRun({ prompt: "x", repo: "/r", personaId: "gone" }, FACTS);
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.refusal.error, /no Persona has the id gone/);
  const unknown = planRun({ prompt: "x", repo: "/r", dependsOn: ["nope"] }, FACTS);
  assert.match(unknown.ok ? "" : unknown.refusal.error, /no task has the id nope/);
});

// ---- help, registry and docs ----

test("mctl run --help lists the full flag set, and docs/cli.md lists the same flags", async () => {
  const flags = ["-f", "--shelve", "--depends-on", "--priority", "--label", "--repo", "--here", "--persona", "--name"];
  const out: string[] = [];
  const code = await runCli(["run", "--help"], { stdout: (t) => out.push(t), stderr: () => {}, env: {}, cwd: "/", stdinIsTty: false });
  assert.equal(code, 0);
  const docs = readFileSync(new URL("../docs/cli.md", import.meta.url), "utf8");
  const section = docs.slice(docs.indexOf("## mctl run"));
  for (const flag of flags) {
    assert.ok(out.join("").includes(flag), `help lists ${flag}`);
    assert.ok(section.includes(flag), `docs/cli.md lists ${flag}`);
  }
  assert.match(usageText(), /^ {2}run +Create and start a task$/m);
});

// ---- review repairs ----

test("an ad-hoc session that shares a task's name does not make a dependency ambiguous", async () => {
  const state = daemon({ waitingOn: [{ id: "task-backlog", name: "Migrate the billing tables" }] });
  const { io } = harness(state);
  assert.equal(await run.run(["x task", "--depends-on", "migrate the billing tables"], io), 0);
  assert.deepEqual(state.creates[0]!.dependsOn, ["task-backlog"]);
  const adhoc = harness(daemon());
  assert.equal(await run.run(["x task", "--depends-on", "scratch"], adhoc.io), 2, "an ad-hoc session is not a task");
});

test("a task with a call sign is also named by its title, and a near miss still suggests it", async () => {
  const state = daemon({ waitingOn: [{ id: "task-heron", name: "Quiet Heron" }] });
  const { io } = harness(state);
  assert.equal(await run.run(["x task", "--depends-on", "rotate the SIGNING keys"], io), 0);
  assert.deepEqual(state.creates[0]!.dependsOn, ["task-heron"]);
  const typo = harness(daemon());
  assert.equal(await run.run(["x task", "--depends-on", "Rotate the signin keys"], typo.io), 2);
  assert.match(typo.stderr(), /Did you mean Quiet Heron\?/);
});

test("a description written in the editor is kept, with its path, when the daemon refuses, and not when it accepts", async () => {
  const drafts: string[] = [];
  const saveDraft = async (text: string) => (drafts.push(text), "/tmp/mctl-draft/TASK.md");
  const first = harness(daemon(), { ...TERMINAL, env: { EDITOR: "e" }, saveDraft, edit: async () => "a brief the person wrote\n# a private note to self\n# Describe the task above" });
  assert.equal(await run.run(["--shelve", "--name", "granite"], first.io), 2);
  assert.deepEqual(drafts, ["a brief the person wrote"], "the retry file holds the submitted text, not the raw editor file");
  assert.match(first.stderr(), /your description is kept at \/tmp\/mctl-draft\/TASK\.md\. Retry with -f \/tmp\/mctl-draft\/TASK\.md/);

  const second = harness(daemon({ shelved: true }), { ...TERMINAL, env: { EDITOR: "e" }, saveDraft, edit: async () => "another brief" });
  assert.equal(await run.run(["--shelve"], second.io), 0);
  assert.equal(drafts.length, 1);
  assert.doesNotMatch(second.stderr(), /kept at/);

  const baseFetch = fetcher(daemon());
  const unreadable = harness(daemon(), {
    ...TERMINAL, env: { EDITOR: "e" }, saveDraft, edit: async () => "a brief the daemon half answered",
    fetch: async (url, init) => (new URL(url).pathname === "/dispatch/run" && init?.method === "POST" ? new Response(JSON.stringify({ nonsense: true })) : baseFetch(url, init)),
  });
  assert.equal(await run.run(["--shelve"], unreadable.io), 1);
  assert.equal(drafts.length, 1, "a body that cannot be read may still be a created task, so no retry hint is given");
  assert.doesNotMatch(unreadable.stderr(), /kept at/);

  const lost = harness(daemon(), {
    ...TERMINAL, env: { EDITOR: "e" }, saveDraft, edit: async () => "a brief whose answer was lost",
    fetch: async (url, init) => {
      if (new URL(url).pathname === "/dispatch/run" && init?.method === "POST") throw new Error("connection reset");
      return baseFetch(url, init);
    },
  });
  assert.equal(await run.run(["--shelve"], lost.io), 1);
  assert.equal(drafts.length, 1, "with no answer the task may exist, so no retry hint is given");
  assert.doesNotMatch(lost.stderr(), /kept at/);

  const preview = harness(daemon(), { ...TERMINAL, env: { EDITOR: "e" }, saveDraft, edit: async () => "a brief to preview" });
  assert.equal(await run.run(["--dry-run"], preview.io), 0);
  assert.equal(drafts.length, 1, "a dry run the daemon answered keeps no draft");
  assert.doesNotMatch(preview.stderr(), /kept at/);

  const third = harness(daemon(), { ...TERMINAL, env: { EDITOR: "e" }, saveDraft, edit: async () => "# only comments\n" });
  assert.equal(await run.run([], third.io), 1);
  assert.equal(drafts.length, 1, "an empty draft has nothing worth keeping");
});

/** A fake daemon whose status route fails, to see what the wait reports. */
function statusDown(state: Daemon, how: "unreachable" | "token"): NonNullable<CliIo["fetch"]> {
  const base = fetcher(state);
  return async (url, init) => {
    if (new URL(url).pathname.startsWith("/dispatch/runs/")) {
      if (how === "unreachable") throw new Error("connect refused");
      return new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
    }
    return base(url, init);
  };
}

test("a status read that keeps failing is reported as a daemon error, not as a task still starting", async () => {
  for (const how of ["unreachable", "token"] as const) {
    const state = daemon();
    let now = 0;
    const { io, stderr } = harness(state, { fetch: statusDown(state, how), now: () => now, sleep: async (ms) => { now += ms; } });
    assert.equal(await run.run(["x task", "--timeout", "2"], io), 1, how);
    assert.match(stderr(), /was created and may still be starting\. Check it with `mctl ls`/);
    assert.doesNotMatch(stderr(), /still starting after/);
  }
});

test("with --json a failing status read still prints the accepted task, and exits 1", async () => {
  const state = daemon();
  let now = 0;
  const { io, stdout } = harness(state, { fetch: statusDown(state, "unreachable"), now: () => now, sleep: async (ms) => { now += ms; } });
  assert.equal(await run.run(["x task", "--json", "--timeout", "2"], io), 1);
  const result = JSON.parse(stdout());
  assert.equal(result.outcome, "starting");
  assert.equal(result.task.id, "task-new");
  assert.match(result.reason, /connect refused|daemon/i);
});

test("with --watch --json a failing status read ends with a schema-valid watch outcome line", async () => {
  const state = daemon();
  let now = 0;
  const { io, stdout } = harness(state, { fetch: statusDown(state, "unreachable"), now: () => now, sleep: async (ms) => { now += ms; } });
  assert.equal(await run.run(["x task", "--watch", "--json", "--timeout", "2"], io), 1);
  const lines = stdout().trim().split("\n").map((line) => RunWatchLineSchema.parse(JSON.parse(line)));
  assert.equal(lines.length, 1);
  assert.deepEqual([lines[0]!.line, "outcome" in lines[0]! ? lines[0]!.outcome : null, "taskId" in lines[0]! ? lines[0]!.taskId : null], ["outcome", "starting", "task-new"]);
});

test("Ctrl-C during the retry wait after a failed status read is a detach (130), not a daemon error", async () => {
  const state = daemon();
  const base = fetcher(state);
  let interrupt: (() => void) | undefined;
  const { io, stderr } = harness(state, {
    onInterrupt: (handler) => { interrupt = handler; return () => {}; },
    sleep: () => { interrupt?.(); return new Promise<void>(() => {}); },
    fetch: async (url, init) => {
      if (new URL(url).pathname.startsWith("/dispatch/runs/")) throw new Error("connect refused");
      return base(url, init);
    },
  });
  assert.equal(await run.run(["x task"], io), 130);
  assert.match(stderr(), /detached/);
  assert.doesNotMatch(stderr(), /may still be starting/);
});

test("a status read that fails once and then answers is retried", async () => {
  const state = daemon();
  const base = fetcher(state);
  let reads = 0;
  const running = { outcome: "running", taskStatus: "running", task: { id: "task-new", title: "Fix the flaky login test", callSign: "Quartz" } };
  let now = 0;
  const { io } = harness(state, {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    fetch: async (url, init) => {
      if (!new URL(url).pathname.startsWith("/dispatch/runs/")) return base(url, init);
      if (++reads === 1) throw new Error("blip");
      return new Response(JSON.stringify(running));
    },
  });
  assert.equal(await run.run(["x task"], io), 0);
  assert.equal(reads, 2);
});

test("Ctrl-C abandons a status read that is still in flight", async () => {
  const state = daemon();
  const base = fetcher(state);
  let interrupt: (() => void) | undefined;
  const { io, stderr } = harness(state, {
    onInterrupt: (handler) => { interrupt = handler; return () => {}; },
    fetch: async (url, init) => {
      if (!new URL(url).pathname.startsWith("/dispatch/runs/")) return base(url, init);
      queueMicrotask(() => interrupt?.());
      return new Promise<Response>(() => {});
    },
  });
  assert.equal(await run.run(["x task"], io), 130);
  assert.match(stderr(), /detached/);
});

test("a dry run with a dependency does not predict a start, and calls it a dependency", async () => {
  const state = daemon();
  const { io, stdout } = harness(state);
  assert.equal(await run.run(["x task", "--dry-run", "--depends-on", "task-backlog"], io), 0);
  assert.match(stdout(), /Preview: would create "X Task"/);
  assert.doesNotMatch(stdout(), /would start/);
  assert.match(stdout(), /depends on {2}Migrate the billing tables/);
});

test("a launch that outlasts --timeout is exit 3 with the task's id in --json, even if the last read cannot finish", async () => {
  const state = daemon();
  const base = fetcher(state);
  let now = 0;
  let reads = 0;
  const starting = { outcome: "starting", taskStatus: "dispatching", step: "launch", task: { id: "task-new", title: "Fix the flaky login test", callSign: "Quartz" } };
  const { io, stdout } = harness(state, {
    now: () => now,
    // One sleep carries the clock past the 1s deadline.
    sleep: async () => { now += 5000; },
    fetch: async (url, init) => {
      if (!new URL(url).pathname.startsWith("/dispatch/runs/")) return base(url, init);
      reads++;
      if (reads > 1) throw new Error("cut short by the deadline");
      return new Response(JSON.stringify(starting));
    },
  });
  assert.equal(await run.run(["x task", "--timeout", "1", "--json"], io), 3);
  assert.equal(reads, 1, "no poll starts on a spent budget");
  assert.equal(RunResultSchema.parse(JSON.parse(stdout())).task?.id, "task-new");
});

test("a read the deadline cuts short after an earlier answer is exit 3, not a daemon error", async () => {
  const state = daemon();
  const base = fetcher(state);
  let now = 0;
  let reads = 0;
  const starting = { outcome: "starting", taskStatus: "dispatching", task: { id: "task-new", title: "Fix the flaky login test", callSign: "Quartz" } };
  const { io, stdout } = harness(state, {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    fetch: async (url, init) => {
      if (!new URL(url).pathname.startsWith("/dispatch/runs/")) return base(url, init);
      if (++reads === 1) return new Response(JSON.stringify(starting));
      now += 2000; // the read burns the rest of the wait, then fails
      throw new Error("timed out");
    },
  });
  assert.equal(await run.run(["x task", "--timeout", "2", "--json"], io), 3);
  assert.equal(RunResultSchema.parse(JSON.parse(stdout())).outcome, "starting");
});

test("Ctrl-C aborts the status request itself, and an answer that lands after the deadline is not taken", async () => {
  const state = daemon();
  const base = fetcher(state);
  let interrupt: (() => void) | undefined;
  let aborted = false;
  const detach = harness(state, {
    onInterrupt: (handler) => { interrupt = handler; return () => {}; },
    fetch: async (url, init) => {
      if (!new URL(url).pathname.startsWith("/dispatch/runs/")) return base(url, init);
      init?.signal?.addEventListener("abort", () => { aborted = true; });
      queueMicrotask(() => interrupt?.());
      return new Promise<Response>(() => {});
    },
  });
  assert.equal(await run.run(["x task"], detach.io), 130);
  assert.equal(aborted, true, "the request was cancelled, not just waited out");

  // A slow read returns `running` only after the 1s wait is over: the wait ended first, so it is exit 3.
  let now = 0;
  const running = { outcome: "running", taskStatus: "running", task: { id: "task-new", title: "Fix the flaky login test", callSign: "Quartz" } };
  const late = harness(daemon(), {
    now: () => now,
    sleep: async (ms) => { now += ms; },
    fetch: async (url, init) => {
      if (!new URL(url).pathname.startsWith("/dispatch/runs/")) return base(url, init);
      now += 3000;
      return new Response(JSON.stringify(running));
    },
  });
  assert.equal(await run.run(["x task", "--timeout", "1"], late.io), 3);
});
