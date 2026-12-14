// Headless mode phase 11: the dispatch flows. The command, the quick-path tool, the launcher and
// the pane arguments run against the fake host and a fake daemon whose draft routes keep state,
// so no engine and no model tokens are involved.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "../src/mod/register.ts";
import { DISPATCH_TOOL_ID, LAUNCHER_ENABLED } from "../src/mod/constants.ts";
import { runDispatchCommand, runLauncher } from "../src/mod/flows/command.ts";
import { runDispatchFlow } from "../src/mod/flows/dispatch.ts";
import { askPages } from "../src/mod/flows/dialogs.ts";
import { PANE_WIDER_NOTICE } from "../src/mod/flows/command.ts";
import { createFlowGate } from "../src/mod/flows/gate.ts";
import { FLOW_FAILED_TEXT, reportFlowFailure } from "../src/mod/flows/failure.ts";
import { TEXT_POINTER_HINT, TEXT_POINTER_LABEL } from "../src/mod/flows/dialogs.ts";
import {
  DESCRIBE_NOTICE,
  DRAFT_EXPIRED_RESTART_NOTICE,
  DROP_FAILED_NOTICE,
  EXPIRED_NOTICE,
  filedButNotStarted,
  isRepoSelectorRefusal,
} from "../src/mod/flows/dispatch.ts";
import { START_DISPATCH_DESCRIPTION, intentNudge, runStartDispatchTool } from "../src/mod/flows/tool.ts";
import type { ModAskAnswer, ModAskQuestion } from "../src/mod/host.ts";
import {
  HomeDispatchDraftCreateSchema,
  HomeDispatchDraftUpdateSchema,
  type HomeDispatchDraftSummary,
} from "../src/shared/home-dispatch.ts";
import { TASK_KIND_INFO } from "../src/shared/task.ts";
import { FAKE_NO_REPO_CWD } from "./helpers/home-dispatch-fakes-dispatch.ts";
import {
  CANNED_INBOX,
  FAKE_REPO_ROOT,
  FAKE_SESSION_ID,
  FAKE_TOKEN,
  createFakeDaemon,
  createFakeModHost,
  type FakeDaemon,
  type FakeModHostOptions,
} from "./helpers/home-dispatch-fakes.ts";

/** The launcher flow with a words brief, so it reaches the Confirm dialog. */
function runDispatchFlowAsLauncher(host: Parameters<typeof runDispatchFlow>[0]) {
  return runDispatchFlow(host, SESSION, { entry: "first-message", launcher: true, words: "ship add retries" });
}

const SESSION = { sessionId: FAKE_SESSION_ID, cwd: FAKE_REPO_ROOT };

interface StoredDraft {
  id: string;
  kind: keyof typeof TASK_KIND_INFO;
  workflowId?: string;
  repo?: string;
  words: string;
  context: string | null;
}

/** A daemon whose draft routes remember what they were sent, as the real ones do. */
function world(options: { host?: Omit<FakeModHostOptions, "daemon">; refuseRepo?: string[]; needsRepo?: boolean } = {}) {
  const daemon: FakeDaemon = createFakeDaemon();
  const drafts = new Map<string, StoredDraft>();
  const filed: Array<{ draftId: string; choice: string }> = [];
  let counter = 0;
  const summary = (draft: StoredDraft): HomeDispatchDraftSummary => {
    const kindLabel = TASK_KIND_INFO[draft.kind].label;
    const needsRepo = options.needsRepo === true && draft.repo === undefined;
    const needs = [...(draft.words.trim() === "" ? ["description"] : []), ...(needsRepo ? ["repo"] : [])];
    return {
      draftId: draft.id,
      repoRoot: draft.repo ?? (needsRepo ? "" : FAKE_REPO_ROOT),
      kind: draft.kind,
      kindLabel,
      afterWork: draft.workflowId ?? "None",
      afterWorkApplies: true,
      words: draft.words,
      context: draft.context,
      needs,
      brief: draft.words,
      text: `Repo: ${draft.repo ?? FAKE_REPO_ROOT}\nKind: ${kindLabel}\n\nDescription:\n${draft.words}`,
    };
  };
  daemon.override("POST /dispatch/drafts", (request) => {
    const body = HomeDispatchDraftCreateSchema.parse(request.body);
    if (body.repo !== undefined && options.refuseRepo?.includes(body.repo)) return { status: 400, body: { error: `unknown repository ${body.repo}` } };
    const draft: StoredDraft = {
      id: `draft-${++counter}`,
      kind: body.kind,
      ...(body.workflowId === undefined ? {} : { workflowId: body.workflowId }),
      ...(body.repo === undefined ? {} : { repo: body.repo }),
      words: body.words ?? "",
      context: body.context?.trim() || null,
    };
    drafts.set(draft.id, draft);
    return { body: summary(draft) };
  });
  daemon.override("POST /dispatch/drafts/:id", (request) => {
    const draft = drafts.get(request.params.id!);
    if (!draft) return { status: 404, body: { error: "no such draft" } };
    const body = HomeDispatchDraftUpdateSchema.parse(request.body);
    if (body.repo !== undefined && options.refuseRepo?.includes(body.repo)) return { status: 400, body: { error: `unknown repository ${body.repo}` } };
    if (body.kind !== undefined) draft.kind = body.kind;
    if (body.workflowId !== undefined) draft.workflowId = body.workflowId;
    if (body.repo !== undefined) draft.repo = body.repo;
    if (body.words !== undefined) draft.words = body.words;
    if (body.context !== undefined) draft.context = body.context.trim() || null;
    return { body: summary(draft) };
  });
  daemon.override("POST /dispatch/drafts/:id/confirm", (request) => {
    const id = request.params.id!;
    const choice = (request.body as { choice: "start" | "backlog" | "cancel" }).choice;
    if (!drafts.has(id)) return { status: 404, body: { error: "no such draft" } };
    drafts.delete(id);
    filed.push({ draftId: id, choice });
    if (choice === "cancel") return { body: { choice, taskId: null, started: false } };
    return { body: { choice, taskId: "mc-new1", started: choice === "start" } };
  });
  const answers = (question: ModAskQuestion): ModAskAnswer =>
    question.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: question.options[0]!.label };
  const fake = createFakeModHost({ daemon, answers, ...options.host });
  const bodies = () => daemon.requests.filter((r) => r.path.startsWith("/dispatch/")).map((r) => r.body);
  return { daemon, fake, drafts, filed, bodies };
}

const createdDrafts = (daemon: FakeDaemon) => daemon.requests.filter((r) => r.pattern === "/dispatch/drafts");

// The installed Claude kit has no tool.run. Exercise the actual registered hook
// on a host that supplies that post-permission event and the approved arguments.
test("only an allowed tool execution can create a dispatch draft and return the receipt", async () => {
  type Hook = Parameters<Parameters<typeof register>[0]>[2];
  const hooks = new Map<string, Hook>();
  register((name, ...args: unknown[]) => { hooks.set(name, args.at(-1) as Hook); }, {});
  const { daemon, filed } = world();
  const noop = () => {};
  const engine = {
    env: { get: async name => name === "MISSION_API_TOKEN" ? FAKE_TOKEN : undefined },
    fs: { read: async () => FAKE_TOKEN }, session: { id: async () => FAKE_SESSION_ID, turns: async () => 0 },
    command: { register: async () => {} }, tool: { register: async () => {} },
    http: { fetch: async (url, init) => daemon.handle(init?.method ?? "GET", url,
      init?.body ? JSON.parse(init.body) : undefined, init?.headers) },
    clock: { every: () => ({ cancel: noop }) },
    ui: { invalidate: noop, log: noop, toast: noop, focus: async () => ({}), open: async () => ({ isPlaced: true }),
      close: async () => {}, ask: async () => "Start now", resolve: () => { throw Error("unused"); } },
    state: { set: async () => {}, get: async () => undefined }, prompt: { fill: async () => ({ isFilled: true }) },
  } satisfies Parameters<Hook>[0];
  const event = { cwd: FAKE_REPO_ROOT, isInteractive: true, tool: DISPATCH_TOOL_ID, brief: "original brief" };
  const pass = Object.assign(noop, { event: "session.start" });
  const tool = hooks.get("tool.*")!;
  const run = Object.assign(() => assert.fail("tool.run fell through"), { event: "tool.run" });
  assert.match(JSON.stringify(await tool(engine, event, run)), /not available in this session/);
  await hooks.get("session.start")!(engine, event, pass);
  await new Promise(resolve => setImmediate(resolve));
  try {
    assert.match(JSON.stringify(await tool(engine, { ...event, brief: " " }, run)), /needs a brief/);
    const approved = { ...event, brief: "approved brief", context: "approved context" };
    const pending = tool(engine, event, Object.assign(() => {
      assert.equal(createdDrafts(daemon).length, 0);
      return tool(engine, approved, run);
    }, { event: "tool.call" }));
    assert.match(JSON.stringify(await tool(engine, approved, run)), /already open/);
    assert.match(JSON.stringify(await pending), /Started mc-new1/);
    const drafts = createdDrafts(daemon);
    assert.equal(drafts.length, 1);
    assert.equal(HomeDispatchDraftCreateSchema.parse(drafts[0]!.body).words, approved.brief);
    assert.equal(HomeDispatchDraftCreateSchema.parse(drafts[0]!.body).context, approved.context);
    assert.deepEqual(filed.map(f => f.choice), ["start"]);
  } finally {
    await hooks.get("session.end")!(engine, event, pass);
  }
});

test("the fast path: a kind and the description start the dialogs at After work, and Start now files and starts the task", async () => {
  const { daemon, fake, filed } = world();
  await runDispatchCommand(fake.host, SESSION, "ship add retries to the webhook client");
  // No Kind page: the kind was given. After work is the first dialog, then the confirm.
  assert.deepEqual(fake.dialogs.map((d) => d.header), ["After work", "Confirm"]);
  const [draft] = createdDrafts(daemon);
  assert.equal((draft!.body as { words: string }).words, "add retries to the webhook client");
  assert.equal((draft!.body as { kind: string }).kind, "ship");
  assert.equal((draft!.body as { context?: string }).context, undefined);
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  assert.match(fake.notices.at(-1)!, /^Started mc-new1: ship, after work .+, in repo\.$/);
  assert.equal(fake.toasts.at(-1), fake.notices.at(-1));
});

test("the confirm shows the draft's own summary and offers Start now first", async () => {
  const { fake } = world();
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  const confirm = fake.dialogs.find((d) => d.header === "Confirm")!;
  // The mod's Back comes last, after a dialog that was not the first, and takes the fourth place Cancel had (Esc cancels).
  assert.deepEqual(confirm.options.map((o) => o.label), ["Start now", "Save to backlog", "Change something", "Back"]);
  assert.ok(fake.notices.some((n) => n.startsWith("Repo: /fake/repo\nKind: ship")));
  // There is no Codex line: Codex readiness is deferred (phased-plan 6).
  assert.ok(fake.notices.every((n) => !/codex/i.test(n)));
});

test("a brief starts at Kind with the daemon's recommendation first, and its pages are shown word for word", async () => {
  const { daemon, fake } = world();
  await runDispatchCommand(fake.host, SESSION, "fix the flaky logging test");
  const kind = fake.dialogs[0]!;
  assert.equal(kind.header, "Kind");
  assert.match(kind.options[0]!.label, /^bugfix: /);
  const options = daemon.requests.find((r) => r.pattern === "/dispatch/dispatch-options")!;
  assert.deepEqual({ entry: (options.body as { entry: string }).entry, brief: (options.body as { brief: string }).brief }, { entry: "command", brief: "fix the flaky logging test" });
});

test("More... moves to the daemon's next page, and the pick made there reaches the draft", async () => {
  const { daemon, fake } = world({
    host: {
      answers: (q) => {
        if (q.header === "Confirm") return { kind: "pick", label: "Start now" };
        if (q.header !== "Kind") return { kind: "pick", label: q.options[0]!.label };
        const more = q.options.find((o) => o.label === "More...");
        // First page: ask for the next one. Second page (no More...): take its last option.
        return { kind: "pick", label: more ? more.label : q.options.at(-1)!.label };
      },
    },
  });
  await runDispatchCommand(fake.host, SESSION, "hello there");
  const kindPages = fake.dialogs.filter((d) => d.header === "Kind");
  assert.equal(kindPages.length, 2);
  assert.equal(kindPages[0]!.options.at(-1)!.label, "More...");
  assert.ok(kindPages[1]!.options.every((o) => o.label !== "More..."));
  // The second page's option is not on the first page, and it is the kind the draft carries.
  const picked = kindPages[1]!.options.at(-1)!.label;
  assert.ok(kindPages[0]!.options.every((o) => o.label !== picked));
  const kind = picked.split(":")[0];
  assert.equal((createdDrafts(daemon)[0]!.body as { kind: string }).kind, kind);
  assert.notEqual(kind, "ship");
});

test("check the flaky logs is a brief, not the check command (L20)", async () => {
  const { fake } = world();
  await runDispatchCommand(fake.host, SESSION, "check the flaky logs");
  assert.equal(fake.paneOpens.length, 0);
  assert.equal(fake.dialogs[0]!.header, "Kind");
});

test("bare /mission-dispatch asks Start, then the description arrives in the prompt box and the next text is taken word for word", async () => {
  const { daemon, fake, filed } = world();
  const result = await runDispatchCommand(fake.host, SESSION, "");
  assert.equal(result.outcome, "waiting");
  assert.deepEqual(fake.dialogs.map((d) => d.header), ["Mission Control", "Kind", "After work"]);
  assert.deepEqual(fake.prompts, ["/mission-dispatch "]);
  assert.equal(fake.notices.at(-1), DESCRIBE_NOTICE);
  const waiting = await fake.host.paneState.get("draftId");
  assert.ok(waiting);

  // Whatever is typed next is the description, even when its first word is a kind.
  await runDispatchCommand(fake.host, SESSION, "ship  Keep   my spacing, exactly");
  const update = daemon.requests.find((r) => r.pattern === "/dispatch/drafts/:id" && (r.body as { words?: string }).words !== undefined)!;
  assert.equal((update.body as { words: string }).words, "ship  Keep   my spacing, exactly");
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  assert.equal(await fake.host.paneState.get("draftId"), null);
});

test("a waiting draft takes pane words and a listed task id as its description, and no pane opens", async () => {
  for (const description of ["inbox", "check", "pane", "mc-91c2", "check mc-91c2"]) {
    const { daemon, fake, filed } = world({ host: { initialState: { inbox: CANNED_INBOX as never } } });
    const waiting = await runDispatchCommand(fake.host, SESSION, "");
    assert.equal(waiting.outcome, "waiting", description);
    await runDispatchCommand(fake.host, SESSION, description);
    const update = daemon.requests.find((r) => r.pattern === "/dispatch/drafts/:id" && (r.body as { words?: string }).words !== undefined)!;
    assert.equal((update.body as { words: string }).words, description);
    assert.deepEqual(fake.paneOpens, [], description);
    assert.deepEqual(filed.map((f) => f.choice), ["start"], description);
  }
});

test("a dispatch whose session ends under an open dialog files nothing", async () => {
  let ended = false;
  const { daemon, fake, filed } = world({
    host: {
      answers: (q) => {
        if (q.header === "Confirm") {
          // The session ends while the confirm is open; the person then answers Start now.
          ended = true;
          return { kind: "pick", label: "Start now" };
        }
        return { kind: "pick", label: q.options[0]!.label };
      },
    },
  });
  const session = { ...SESSION, live: () => !ended };
  const result = await runDispatchCommand(fake.host, session, "ship add retries");
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(filed, []);
  assert.ok(daemon.requests.every((r) => !r.path.endsWith("/confirm")));
  assert.ok(fake.notices.every((n) => !n.startsWith("Started")));
});

test("a session that ended before a draft is made creates none, and the tool answers cancelled", async () => {
  const { daemon, fake } = world();
  const gone = { ...SESSION, live: () => false };
  assert.equal(await runStartDispatchTool(fake.host, gone, { brief: "add retries" }), "cancelled");
  assert.equal(daemon.requests.length, 0);
});

test("a waiting draft's description keeps the spaces the person typed", async () => {
  const { daemon, fake } = world();
  await runDispatchCommand(fake.host, SESSION, "");
  await runDispatchCommand(fake.host, SESSION, "  keep my edges  ");
  const update = daemon.requests.find((r) => r.pattern === "/dispatch/drafts/:id" && (r.body as { words?: string }).words !== undefined)!;
  assert.equal((update.body as { words: string }).words, "  keep my edges  ");
});

test("a repository named cancelled under Other is a repository, not a cancellation", async () => {
  const { daemon, fake } = world({
    host: { answers: (q) => q.header === "Repo" ? { kind: "other", text: "cancelled" } : q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label } },
  });
  await runDispatchCommand(fake.host, { sessionId: FAKE_SESSION_ID, cwd: FAKE_NO_REPO_CWD }, "ship add retries");
  assert.ok(fake.dialogs.some((d) => d.header === "Repo"));
  assert.equal((createdDrafts(daemon)[0]!.body as { repo: string }).repo, "cancelled");
});

test("a request the host holds back because the session ended while it waited is never sent, and a cancel still goes", async () => {
  let ended = false;
  const { daemon, fake, filed } = world({
    host: { answers: (q) => q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label } },
  });
  const real = fake.host.fetch;
  // As the real host does: the session ends during the token read, and the guard is read as the request leaves.
  const guardedPaths: string[] = [];
  fake.host.fetch = async (path, init) => {
    if (init?.guard) guardedPaths.push(path);
    if (path.endsWith("/confirm")) ended = true;
    if (init?.guard && !init.guard()) throw new Error("the session ended before the request was sent");
    return real(path, init);
  };
  const result = await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended }, "ship add retries");
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(filed, []);
  assert.ok(daemon.requests.every((r) => !r.path.endsWith("/confirm")));
  // Every filing call carries the guard; a cancel carries none, so it still reaches the daemon.
  assert.deepEqual(guardedPaths.map((p) => p.replace(/\/draft-\d+/, "/:id")), ["/dispatch/dispatch-options", "/dispatch/drafts", "/dispatch/drafts/:id/confirm"]);
});

test("cancelling a draft after the session ended is still sent", async () => {
  let ended = false;
  const { daemon, fake, filed } = world({
    host: { answers: (q) => { if (q.header === "Confirm") { ended = true; return { kind: "pick", label: "Cancel" }; } return { kind: "pick", label: q.options[0]!.label }; } },
  });
  const real = fake.host.fetch;
  fake.host.fetch = async (path, init) => {
    if (init?.guard && !init.guard()) throw new Error("ended");
    return real(path, init);
  };
  await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended }, "ship add retries");
  assert.deepEqual(filed.map((f) => f.choice), ["cancel"]);
  assert.ok(daemon.requests.some((r) => r.path.endsWith("/confirm")));
});

test("a description for a draft that has gone is treated as a new brief", async () => {
  const { fake, drafts } = world();
  await fake.host.paneState.set("draftId", "draft-gone");
  drafts.clear();
  await runDispatchCommand(fake.host, SESSION, "write up the logging design");
  assert.equal(fake.dialogs[0]!.header, "Kind");
});

test("when the prompt box refuses the fill, the description is asked in a dialog under Other (S12)", async () => {
  const typed = "tidy the logging module";
  const { fake, filed } = world({
    host: {
      answers: (q) => q.header === "Task" ? { kind: "other", text: typed } : q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label },
    },
  });
  fake.host.fillPrompt = () => false;
  await runDispatchCommand(fake.host, SESSION, "");
  assert.ok(fake.dialogs.some((d) => d.header === "Task"));
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
});

test("a fill that throws or rejects also falls back to the description dialog", async () => {
  for (const refuse of [() => { throw new Error("no prompt"); }, () => Promise.reject(new Error("no prompt"))]) {
    const { fake, filed } = world({
      host: { answers: (q) => q.header === "Task" ? { kind: "other", text: "tidy logging" } : q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label } },
    });
    fake.host.fillPrompt = refuse;
    await runDispatchCommand(fake.host, SESSION, "");
    assert.ok(fake.dialogs.some((d) => d.header === "Task"));
    assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  }
});

test("a dismissed dialog counts as Cancel at every step, and nothing is filed", async () => {
  for (const header of ["Mission Control", "Kind", "After work"]) {
    const { fake, filed, drafts } = world({
      host: { answers: (q) => q.header === header ? { kind: "dismissed" } : { kind: "pick", label: q.options[0]!.label } },
    });
    const result = await runDispatchCommand(fake.host, SESSION, "");
    assert.equal(result.outcome, "cancelled", header);
    assert.deepEqual(filed, [], header);
    assert.equal(drafts.size, 0, header);
    assert.equal(fake.notices.at(-1), "Cancelled. Nothing was created.", header);
  }
  // The confirm itself, dismissed once the draft exists: the draft is cancelled at the daemon.
  const { fake, filed } = world({ host: { answers: (q) => q.header === "Confirm" ? { kind: "dismissed" } : { kind: "pick", label: q.options[0]!.label } } });
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.deepEqual(filed.map((f) => f.choice), ["cancel"]);
});

test("in the launcher, Esc or Cancel at any step before a task exists is silent and creates nothing", async () => {
  const CANCELLED = "Cancelled. Nothing was created.";
  const firstPick = (q: ModAskQuestion): ModAskAnswer => ({ kind: "pick", label: q.options[0]!.label });
  for (const header of ["Mission Control", "Kind", "After work", "Repo"]) {
    const { fake, filed, drafts } = world({
      needsRepo: true,
      host: { answers: (q) => q.header === header ? { kind: "dismissed" } : firstPick(q) },
    });
    const result = await runLauncher(fake.host, SESSION, { offerLauncher: true }, true);
    assert.equal(result?.outcome, "cancelled", header);
    // The Repo question comes after the draft exists, so its Esc discards that draft at the daemon.
    assert.deepEqual(filed.map((f) => f.choice), header === "Repo" ? ["cancel"] : [], header);
    assert.equal(drafts.size, 0, header);
    assert.ok(fake.notices.every((n) => n !== CANCELLED), header);
  }
  // The description prompt, and the Confirm dialog dismissed or answered Cancel: the draft is
  // discarded at the daemon, and nothing is said.
  const ask = (header: string, answer: ModAskAnswer | ((q: ModAskQuestion) => ModAskAnswer)) => world({
    host: { answers: (q) => q.header === header ? (typeof answer === "function" ? answer(q) : answer) : firstPick(q) },
  });
  const confirmDismissed = ask("Confirm", { kind: "dismissed" });
  const confirmCancel = ask("Confirm", { kind: "pick", label: "Cancel" });
  for (const w of [confirmDismissed, confirmCancel]) {
    const result = await runDispatchFlowAsLauncher(w.fake.host);
    assert.equal(result.outcome, "cancelled");
    assert.ok(w.fake.notices.every((n) => n !== CANCELLED));
    assert.deepEqual(w.filed.map((f) => f.choice), ["cancel"]);
    assert.equal(w.drafts.size, 0);
  }
});

test("a launcher draft typed into the prompt box keeps its silence at Confirm; a command-started one does not", async () => {
  const CANCELLED = "Cancelled. Nothing was created.";
  for (const launcher of [true, false]) {
    const { fake, filed } = world({ host: { answers: (q) => q.header === "Confirm" ? { kind: "dismissed" } : { kind: "pick", label: q.options[0]!.label } } });
    const state = new Map<string, unknown>();
    fake.host.paneState = { get: async (k: string) => state.get(k) ?? null, set: async (k: string, v: unknown) => { state.set(k, v); } } as typeof fake.host.paneState;
    const session = { ...SESSION, reminded: new Set<string>(), launcherDrafts: new Set<string>() };
    const waiting = launcher
      ? await runDispatchFlow(fake.host, session, { entry: "first-message", launcher: true })
      : await runDispatchCommand(fake.host, session, "");
    assert.equal(waiting.outcome, "waiting");
    const result = await runDispatchCommand(fake.host, session, "ship add retries");
    assert.equal(result.outcome, "cancelled");
    assert.deepEqual(filed.map((f) => f.choice), ["cancel"]);
    assert.equal(fake.notices.includes(CANCELLED), !launcher);
  }
});

test("Esc at the description prompt discards the draft: silent in the launcher, announced by the command", async () => {
  const CANCELLED = "Cancelled. Nothing was created.";
  for (const launcher of [true, false]) {
    const { fake, filed } = world({
      host: { answers: (q) => q.header === "Task" ? { kind: "dismissed" } : { kind: "pick", label: q.options[0]!.label } },
    });
    fake.host.fillPrompt = () => false;
    const result = launcher
      ? await runDispatchFlow(fake.host, SESSION, { entry: "first-message", launcher: true })
      : await runDispatchCommand(fake.host, SESSION, "");
    assert.equal(result.outcome, "cancelled");
    assert.ok(fake.dialogs.some((d) => d.header === "Task"));
    assert.deepEqual(filed.map((f) => f.choice), ["cancel"]);
    assert.equal(fake.notices.includes(CANCELLED), !launcher);
  }
});

test("an explicit /mission-dispatch keeps its cancellation line at every dismissed step", async () => {
  const { fake } = world({
    needsRepo: true,
    host: { answers: (q) => q.header === "Repo" ? { kind: "dismissed" } : { kind: "pick", label: q.options[0]!.label } },
  });
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.equal(fake.notices.at(-1), "Cancelled. Nothing was created.");
});

test("Cancel and Save to backlog on the confirm", async () => {
  const cancelled = world({ host: { answers: (q) => ({ kind: "pick", label: q.header === "Confirm" ? "Cancel" : q.options[0]!.label }) } });
  await runDispatchCommand(cancelled.fake.host, SESSION, "ship add retries");
  assert.deepEqual(cancelled.filed.map((f) => f.choice), ["cancel"]);

  const saved = world({ host: { answers: (q) => ({ kind: "pick", label: q.header === "Confirm" ? "Save to backlog" : q.options[0]!.label }) } });
  await runDispatchCommand(saved.fake.host, SESSION, "ship add retries");
  assert.deepEqual(saved.filed.map((f) => f.choice), ["backlog"]);
  assert.match(saved.fake.notices.at(-1)!, /^Saved mc-new1 to the backlog: /);
});

test("Change something is go back to Kind on the same machine: no draft update, the old draft is discarded and the new one filed", async () => {
  let confirms = 0;
  const { daemon, fake, filed } = world({
    host: {
      answers: (q) => {
        if (q.header === "Confirm") return { kind: "pick", label: ++confirms === 1 ? "Change something" : "Start now" };
        return { kind: "pick", label: q.options[0]!.label };
      },
    },
  });
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.deepEqual(fake.dialogs.map((d) => d.header), ["After work", "Confirm", "Kind", "After work", "Confirm"]);
  assert.ok(fake.notices.includes("Current kind: ship."));
  // The duplicate path is gone: the draft is not patched in place, it is made again from the answers.
  assert.equal(daemon.requests.filter((r) => r.pattern === "/dispatch/drafts/:id").length, 0);
  assert.equal(createdDrafts(daemon).length, 2);
  assert.equal((createdDrafts(daemon)[1]!.body as { words?: string }).words, "add retries");
  assert.deepEqual(filed.map((f) => f.choice), ["cancel", "start"]);
});

test("Check in at the launcher's Kind after Change something discards the waiting draft and opens the pane", async () => {
  let confirms = 0;
  const { daemon, fake, filed } = world({
    host: {
      answers: (q) => {
        if (q.header === "Confirm") return { kind: "pick", label: ++confirms === 1 ? "Change something" : "Start now" };
        // On the second Kind, walk to the Check in row at the end of the list.
        if (q.header === "Kind" && confirms === 1) {
          const row = q.options.find((o) => o.label === "Check in on my tasks") ?? q.options.find((o) => o.label === "More...");
          if (row) return { kind: "pick", label: row.label };
        }
        return { kind: "pick", label: q.options[0]!.label };
      },
    },
  });
  const result = await runDispatchFlow(fake.host, SESSION, { entry: "first-message", launcher: true, words: "ship add retries" });
  assert.equal(result.outcome, "pane");
  assert.equal(createdDrafts(daemon).length, 1);
  assert.deepEqual(filed.map((x) => x.choice), ["cancel"], "the waiting draft was cancelled, nothing started");
  assert.deepEqual(fake.paneOpens, [{ tab: "needs-you", focus: true }]);
});

test("a refused start is shown as written, with the task saved to the backlog", async () => {
  const { daemon, fake } = world();
  daemon.override("POST /dispatch/drafts/:id/confirm", () => ({ status: 409, body: { error: "launch is held", taskId: "mc-held", started: false } }));
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.equal(fake.notices.at(-1), "Saved mc-held to the backlog; it did not start: launch is held");
});

test("an expired draft reads as expired", async () => {
  const { daemon, fake } = world();
  daemon.override("POST /dispatch/drafts/:id/confirm", () => ({ status: 404, body: { error: "no such draft" } }));
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.equal(fake.notices.at(-1), EXPIRED_NOTICE);
});

test("no request the flows make names a runtime (Focus guard 1)", async () => {
  const { bodies, fake } = world();
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  await runStartDispatchTool(fake.host, SESSION, { brief: "add a test", context: "see client.ts" });
  for (const body of bodies()) assert.ok(!JSON.stringify(body ?? {}).includes("runtime"));
});

test("the pane arguments each open the pane once, on the right target, and nothing else happens", async () => {
  const cases: Array<[string, object]> = [
    ["inbox", { tab: "needs-you", focus: true }],
    ["check", { tab: "tasks", focus: true }],
    ["pane", { focus: true }],
    ["mc-91c2", { taskId: "mc-91c2", focus: true }],
    ["check mc-91c2", { taskId: "mc-91c2", focus: true }],
  ];
  for (const [args, target] of cases) {
    const { fake, daemon } = world({ host: { initialState: { inbox: CANNED_INBOX as never } } });
    const result = await runDispatchCommand(fake.host, SESSION, args);
    assert.equal(result.outcome, "pane", args);
    assert.deepEqual(fake.paneOpens, [target], args);
    assert.equal(fake.dialogs.length, 0, args);
    assert.equal(daemon.requests.length, 0, args);
  }
});

test("a task id the inbox does not list is a brief, and a pane that cannot be placed says so", async () => {
  const { fake } = world({ host: { initialState: { inbox: CANNED_INBOX as never } } });
  await runDispatchCommand(fake.host, SESSION, "mc-nope");
  assert.equal(fake.paneOpens.length, 0);
  assert.equal(fake.dialogs[0]!.header, "Kind");

  const unplaced = world({ host: { placed: false } });
  await runDispatchCommand(unplaced.fake.host, SESSION, "inbox");
  assert.deepEqual(unplaced.fake.notices, [PANE_WIDER_NOTICE]);
});

test("the quick path: the tool sends the person's words as words and Claude's context as context, never joined", async () => {
  const { daemon, fake, filed } = world();
  const line = await runStartDispatchTool(fake.host, SESSION, {
    brief: "add retries to the webhook client",
    context: "client.ts line 40 throws on a 502",
    intent: "now",
  });
  const [draft] = createdDrafts(daemon);
  const body = draft!.body as { words: string; context: string; intent: string };
  assert.equal(body.words, "add retries to the webhook client");
  assert.equal(body.context, "client.ts line 40 throws on a 502");
  assert.equal(body.intent, "now");
  assert.ok(!body.words.includes("502"));
  assert.deepEqual(fake.dialogs.map((d) => d.header), ["Confirm"]);
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  // The tool answers the receipt line and nothing the person picked.
  assert.match(line, /^Started mc-new1: /);
  assert.deepEqual(fake.modelWrites, []);
});

test("the tool puts the intent's choice first, picks the kind from the words and context, and falls back to the default", async () => {
  const backlog = world();
  await runStartDispatchTool(backlog.fake.host, SESSION, { brief: "look into the failing build", intent: "backlog" });
  assert.deepEqual(backlog.fake.dialogs[0]!.options.map((o) => o.label).slice(0, 2), ["Save to backlog", "Start now"]);

  const recommended = world();
  await runStartDispatchTool(recommended.fake.host, SESSION, { brief: "this is wrong", context: "a flaky crash and a regression" });
  assert.equal((createdDrafts(recommended.daemon)[0]!.body as { kind: string }).kind, "bugfix");

  const fallback = world();
  await runStartDispatchTool(fallback.fake.host, SESSION, { brief: "hello there" });
  assert.equal((createdDrafts(fallback.daemon)[0]!.body as { kind: string }).kind, "ship");

  // A recommendation of chat counts as none.
  const chat = world();
  await runStartDispatchTool(chat.fake.host, SESSION, { brief: "brainstorm and talk through naming" });
  assert.equal((createdDrafts(chat.daemon)[0]!.body as { kind: string }).kind, "ship");
});

test("the tool answers cancelled, or the refusal text, and a missing brief asks for one", async () => {
  const cancelled = world({ host: { answers: () => ({ kind: "dismissed" }) } });
  assert.equal(await runStartDispatchTool(cancelled.fake.host, SESSION, { brief: "x" }), "cancelled");

  const refused = world();
  refused.daemon.override("POST /dispatch/drafts", () => ({ status: 409, body: { error: "Workflow is unavailable" } }));
  assert.equal(await runStartDispatchTool(refused.fake.host, SESSION, { brief: "x" }), "Workflow is unavailable");

  const none = world();
  assert.match(await runStartDispatchTool(none.fake.host, SESSION, { brief: "   " }), /needs a brief/);
  assert.equal(none.daemon.requests.length, 0);
});

test("an unknown repository is asked about under Other and retried with what the person typed", async () => {
  const { daemon, fake } = world({
    refuseRepo: ["webhooks"],
    host: {
      answers: (q) => q.header === "Repo" ? { kind: "other", text: "/fake/other" } : { kind: "pick", label: q.header === "Confirm" ? "Start now" : q.options[0]!.label },
    },
  });
  const line = await runStartDispatchTool(fake.host, SESSION, { brief: "add retries", repo: "webhooks" });
  assert.equal(fake.dialogs[0]!.header, "Repo");
  assert.match(fake.dialogs[0]!.question, /^unknown repository webhooks\./);
  assert.deepEqual(createdDrafts(daemon).map((r) => (r.body as { repo: string }).repo), ["webhooks", "/fake/other"]);
  assert.match(line, /^Started mc-new1: .+, in other\.$/);
});

test("a repository that stays unresolved is tried three times, then the refusal is shown and nothing is filed", async () => {
  let typed = 0;
  const { daemon, fake, filed } = world({
    refuseRepo: ["webhooks", "one", "two"],
    host: { answers: (q) => q.header === "Repo" ? { kind: "other", text: ["one", "two", "three"][typed++]! } : { kind: "pick", label: q.options[0]!.label } },
  });
  const line = await runStartDispatchTool(fake.host, SESSION, { brief: "add retries", repo: "webhooks" });
  assert.deepEqual(createdDrafts(daemon).map((r) => (r.body as { repo: string }).repo), ["webhooks", "one", "two"]);
  // Asked after the first and second refusals only: the third is shown, not asked about.
  assert.equal(fake.dialogs.filter((d) => d.header === "Repo").length, 2);
  assert.equal(line, "unknown repository two");
  assert.equal(fake.notices.at(-1), "unknown repository two");
  assert.deepEqual(filed, []);
  assert.ok(daemon.requests.every((r) => !r.path.endsWith("/confirm")));
  assert.equal(fake.dialogs.some((d) => d.header === "Confirm"), false);
});

test("a draft that still needs a repository asks for one, updates the draft, and confirms the updated draft", async () => {
  const { daemon, fake, filed } = world({
    needsRepo: true,
    host: { answers: (q) => q.header === "Repo" ? { kind: "other", text: "/fake/other" } : q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label } },
  });
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.deepEqual(fake.dialogs.map((d) => d.header), ["After work", "Repo", "Confirm"]);
  const update = daemon.requests.find((r) => r.pattern === "/dispatch/drafts/:id")!;
  assert.deepEqual({ repo: (update.body as { repo: string }).repo }, { repo: "/fake/other" });
  // The confirm shows the updated draft, and the task is filed against it.
  assert.ok(fake.notices.some((n) => n.startsWith("Repo: /fake/other\n")));
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  assert.match(fake.notices.at(-1)!, /^Started mc-new1: .+, in other\.$/);
});

test("a draft that needs a repository retries a refused name, three attempts in all", async () => {
  const typed = ["bad1", "bad2", "/fake/other"];
  const recovered = world({
    needsRepo: true,
    refuseRepo: ["bad1", "bad2", "bad3"],
    host: { answers: (q) => q.header === "Repo" ? { kind: "other", text: typed.shift()! } : q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label } },
  });
  await runDispatchCommand(recovered.fake.host, SESSION, "ship add retries");
  const repoAsks = recovered.fake.dialogs.filter((d) => d.header === "Repo");
  assert.equal(repoAsks.length, 3);
  assert.match(repoAsks[1]!.question, /^unknown repository bad1\./);
  assert.deepEqual(recovered.filed.map((f) => f.choice), ["start"]);

  const typedBad = ["bad1", "bad2", "bad3"];
  const refused = world({
    needsRepo: true,
    refuseRepo: ["bad1", "bad2", "bad3"],
    host: { answers: (q) => q.header === "Repo" ? { kind: "other", text: typedBad.shift()! } : { kind: "pick", label: q.options[0]!.label } },
  });
  await runDispatchCommand(refused.fake.host, SESSION, "ship add retries");
  const updates = refused.daemon.requests.filter((r) => r.pattern === "/dispatch/drafts/:id");
  assert.deepEqual(updates.map((r) => (r.body as { repo: string }).repo), ["bad1", "bad2", "bad3"]);
  assert.equal(refused.fake.notices.at(-1), "unknown repository bad3");
  assert.equal(refused.fake.dialogs.some((d) => d.header === "Confirm"), false);
  assert.deepEqual(refused.filed, []);
});

test("dismissing the repository question cancels the draft and files nothing", async () => {
  const { daemon, fake, filed } = world({
    needsRepo: true,
    host: { answers: (q) => q.header === "Repo" ? { kind: "dismissed" } : { kind: "pick", label: q.options[0]!.label } },
  });
  await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.equal(fake.dialogs.some((d) => d.header === "Confirm"), false);
  assert.deepEqual(filed.map((f) => f.choice), ["cancel"]);
  assert.equal(daemon.requests.some((r) => r.pattern === "/dispatch/drafts/:id"), false);
  assert.equal(fake.notices.at(-1), "Cancelled. Nothing was created.");
});

test("every route the flows call is on the daemon's own list and every failure reads in the mod's words", async () => {
  const down = world();
  down.daemon.setDown(true);
  assert.equal((await runDispatchCommand(down.fake.host, SESSION, "ship x")).outcome, "refused");
  assert.match(down.fake.notices.at(-1)!, /Mission Control is not running/);

  const off = world();
  off.daemon.setFlag(false);
  assert.equal(await runStartDispatchTool(off.fake.host, SESSION, { brief: "x" }), "Mission Control headless mode is turned off.");
});

test("the launcher follows its gate: on by default (S11 met the merge gate), and it opens only when enabled and offered", async () => {
  assert.equal(LAUNCHER_ENABLED, true);
  const off = world();
  assert.equal(await runLauncher(off.fake.host, SESSION, { offerLauncher: true }, false), null);
  assert.equal(off.fake.dialogs.length, 0);
  assert.equal(off.daemon.requests.length, 0);

  const notOffered = world();
  assert.equal(await runLauncher(notOffered.fake.host, SESSION, { offerLauncher: false }, true), null);
  assert.equal(notOffered.fake.dialogs.length, 0);

  const on = world();
  const result = await runLauncher(on.fake.host, SESSION, { offerLauncher: true }, true);
  assert.equal(result?.outcome, "waiting");
  assert.equal(on.fake.dialogs[0]!.header, "Mission Control");
});

test("Check in on my tasks says so when the pane cannot be placed, and stays quiet when it can", async () => {
  const answers = (q: ModAskQuestion): ModAskAnswer => ({ kind: "pick", label: (q.options.find((o) => o.label === "Check in on my tasks") ?? q.options.find((o) => o.label === "More...") ?? q.options[0]!).label });
  const narrow = world({ host: { answers, placed: false } });
  await runDispatchCommand(narrow.fake.host, SESSION, "");
  assert.deepEqual(narrow.fake.notices, [PANE_WIDER_NOTICE]);
  const wide = world({ host: { answers, placed: true } });
  await runDispatchCommand(wide.fake.host, SESSION, "");
  assert.deepEqual(wide.fake.notices, []);
});

test("Check in on my tasks, at the end of the kind list inside Dispatch, opens the pane on Needs you", async () => {
  const { fake } = world({ host: { answers: (q) => ({ kind: "pick", label: (q.options.find((o) => o.label === "Check in on my tasks") ?? q.options.find((o) => o.label === "More...") ?? q.options[0]!).label }) } });
  const result = await runDispatchCommand(fake.host, SESSION, "");
  assert.equal(result.outcome, "pane");
  assert.deepEqual(fake.paneOpens, [{ tab: "needs-you", focus: true }]);
});

test("the intent nudge is a hint Claude can ignore, and the tool description keeps its promises", () => {
  assert.equal(intentNudge("now"), "This prompt may ask to run this now in Mission Control. Call start_dispatch with intent now only if it does. Ignore this line if the prompt is about Mission Control itself or its code. Then return to the work.");
  assert.equal(intentNudge("backlog"), "This prompt may ask to save this to the backlog in Mission Control. Call start_dispatch with intent backlog only if it does. Ignore this line if the prompt is about Mission Control itself or its code. Then return to the work.");
  assert.match(START_DISPATCH_DESCRIPTION, /Do not call it when Mission Control is only the subject of the work, such as designing, changing or discussing Mission Control itself\./);
  for (const promise of ["unchanged as `brief`", "as `context`", "Never put secrets in `context`", "never change the session's files, branch or working folder"]) {
    assert.ok(START_DISPATCH_DESCRIPTION.includes(promise), promise);
  }
});

test("an exception from a flow is logged with its message and stack before the person sees the friendly line", () => {
  const fake = createFakeModHost();
  const logged: string[] = [];
  reportFlowFailure(fake.host, (text) => logged.push(text), new TypeError("boom in the flow"));
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /dispatch flow threw: .*boom in the flow/);
  assert.deepEqual(fake.notices, [FLOW_FAILED_TEXT]);
  // A thrown non-error is still recorded.
  reportFlowFailure(fake.host, (text) => logged.push(text), "plain string");
  assert.match(logged[1]!, /plain string/);
});

test("a pane command carries its session's guard to the host, and opens nothing once the session has ended", async () => {
  const live = () => true;
  const { fake } = world();
  await runDispatchCommand(fake.host, { ...SESSION, live }, "inbox");
  assert.equal(fake.paneOpens.length, 1);
  assert.equal(fake.paneOpens[0]!.guard, live);

  const ended = world();
  const result = await runDispatchCommand(ended.fake.host, { ...SESSION, live: () => false }, "inbox");
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(ended.fake.paneOpens, []);

  // The kind list's check-in path is guarded the same way.
  const checkin = world({ host: { answers: (q) => ({ kind: "pick", label: (q.options.find((o) => o.label === "Check in on my tasks") ?? q.options.find((o) => o.label === "More...") ?? q.options[0]!).label }) } });
  await runDispatchCommand(checkin.fake.host, { ...SESSION, live }, "");
  assert.equal(checkin.fake.paneOpens[0]!.guard, live);
});

test("the flow gate runs one flow at a time and frees itself when a flow ends or throws", async () => {
  const gate = createFlowGate();
  let release!: () => void;
  const first = gate.run(() => new Promise<string>((resolve) => { release = () => resolve("one"); }));
  assert.deepEqual(await gate.run(async () => "two"), { busy: true });
  release();
  assert.deepEqual(await first, { busy: false, value: "one" });
  assert.deepEqual(await gate.run(async () => "three"), { busy: false, value: "three" });
  await assert.rejects(gate.run(async () => { throw new Error("x"); }));
  assert.deepEqual(await gate.run(async () => "four"), { busy: false, value: "four" });
});

test("a pane open that finishes after the session ended gets no wider-window line", async () => {
  let ended = false;
  const { fake } = world();
  fake.host.paneOpen = async () => { ended = true; return { isPlaced: false }; };
  const result = await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended }, "inbox");
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(fake.notices, []);
  // A live session whose pane really cannot be placed still gets the line.
  const placed = world({ host: { placed: false } });
  await runDispatchCommand(placed.fake.host, { ...SESSION, live: () => true }, "inbox");
  assert.deepEqual(placed.fake.notices, [PANE_WIDER_NOTICE]);
});

test("a description request whose fill outlasts the session leaves no waiting draft behind", async () => {
  let ended = false;
  const { fake } = world();
  fake.host.fillPrompt = async () => { ended = true; };
  const result = await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended }, "");
  assert.equal(result.outcome, "cancelled");
  assert.equal(await fake.host.paneState.get("draftId"), undefined);
});

test("a description update that outlasts the session does not clear a replacement's waiting draft", async () => {
  let ended = false;
  const { daemon, fake } = world();
  await runDispatchCommand(fake.host, SESSION, "");
  await fake.host.paneState.set("draftId", "draft-1");
  const real = fake.host.fetch;
  fake.host.fetch = async (path, init) => {
    // The session ends while the update is in flight, and a replacement has its own draft waiting.
    if (path.includes("/dispatch/drafts/")) { ended = true; await fake.host.paneState.set("draftId", "replacement-draft"); }
    return real(path, init);
  };
  await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended }, "describe the old one");
  assert.equal(await fake.host.paneState.get("draftId"), "replacement-draft");
  assert.ok(daemon.requests.length > 0);
});

test("a blank command while a draft waits reminds first and drops the draft on the second blank, never silently", async () => {
  const { daemon, fake, filed } = world();
  const session = { ...SESSION, reminded: new Set<string>() };
  const waiting = await runDispatchCommand(fake.host, session, "");
  assert.equal(waiting.outcome, "waiting");
  const draftId = (await fake.host.paneState.get("draftId"))!;
  assert.ok(draftId);
  const dialogsBefore = fake.dialogs.length;
  const draftsBefore = createdDrafts(daemon).length;

  // First blank: the same draft is still waiting, the prompt is filled again, and nothing starts over.
  const again = await runDispatchCommand(fake.host, session, "");
  assert.equal(again.outcome, "waiting");
  assert.equal(await fake.host.paneState.get("draftId"), draftId);
  assert.equal(fake.dialogs.length, dialogsBefore);
  assert.equal(createdDrafts(daemon).length, draftsBefore);
  assert.match(fake.notices.at(-1)!, /Press Enter again with nothing typed to drop this draft/);
  assert.equal(fake.prompts.at(-1), "/mission-dispatch ");

  // The description then still reaches that draft.
  await runDispatchCommand(fake.host, session, "the real description");
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  assert.equal(filed[0]!.draftId, draftId);
});

test("a second blank command drops the waiting draft at the daemon, says so, and starts over", async () => {
  const { fake, filed, drafts } = world();
  const session = { ...SESSION, reminded: new Set<string>() };
  await runDispatchCommand(fake.host, session, "");
  const draftId = (await fake.host.paneState.get("draftId"))!;
  await runDispatchCommand(fake.host, session, "");
  const dialogsBeforeDrop = fake.dialogs.length;
  const restarted = await runDispatchCommand(fake.host, session, "");
  assert.ok(fake.notices.includes("Dropped the draft that was waiting for its description."));
  assert.deepEqual(filed.filter((f) => f.draftId === draftId).map((f) => f.choice), ["cancel"]);
  // It started over: a fresh Start dialog opened after the drop, and a new draft is waiting, one
  // the daemon holds. (Clearing the marker to null without restarting would fail every line here.)
  assert.equal(fake.dialogs[dialogsBeforeDrop]?.header, "Mission Control");
  assert.equal(restarted.outcome, "waiting");
  const newDraftId = await fake.host.paneState.get("draftId");
  assert.equal(typeof newDraftId, "string");
  assert.notEqual(newDraftId, draftId);
  assert.ok(drafts.has(newDraftId!));
});

test("a draft answer that arrives after the session ended fills no prompt and opens no dialog", async () => {
  // The description path: no prompt fill, no waiting draft left behind.
  let ended = false;
  const describing = world();
  const realDescribing = describing.fake.host.fetch;
  describing.fake.host.fetch = async (path, init) => {
    const reply = await realDescribing(path, init);
    if (path === "/dispatch/drafts") ended = true;
    return reply;
  };
  const first = await runDispatchCommand(describing.fake.host, { ...SESSION, live: () => !ended }, "");
  assert.equal(first.outcome, "cancelled");
  assert.deepEqual(describing.fake.prompts, []);
  assert.equal(await describing.fake.host.paneState.get("draftId"), undefined);

  // The confirm path: no summary shown, no Confirm dialog.
  let ended2 = false;
  const confirming = world();
  const realConfirming = confirming.fake.host.fetch;
  confirming.fake.host.fetch = async (path, init) => {
    const reply = await realConfirming(path, init);
    if (path === "/dispatch/drafts") ended2 = true;
    return reply;
  };
  const second = await runDispatchCommand(confirming.fake.host, { ...SESSION, live: () => !ended2 }, "ship add retries");
  assert.equal(second.outcome, "cancelled");
  assert.equal(confirming.fake.dialogs.some((d) => d.header === "Confirm"), false);
  assert.ok(confirming.fake.notices.every((n) => !n.startsWith("Repo:")));
  assert.deepEqual(confirming.filed, []);
});

test("a blank command whose waiting-draft read or fill outlasts the session fills no prompt and says nothing", async () => {
  // The read of the waiting draft outlasts the session.
  let ended = false;
  const reading = world();
  await runDispatchCommand(reading.fake.host, SESSION, "");
  const promptsBefore = reading.fake.prompts.length;
  const noticesBefore = reading.fake.notices.length;
  const realGet = reading.fake.host.paneState.get;
  reading.fake.host.paneState.get = (async (key: "draftId") => {
    const value = await realGet(key);
    ended = true;
    return value;
  }) as typeof realGet;
  const result = await runDispatchCommand(reading.fake.host, { ...SESSION, live: () => !ended }, "");
  assert.equal(result.outcome, "cancelled");
  assert.equal(reading.fake.prompts.length, promptsBefore);
  assert.equal(reading.fake.notices.length, noticesBefore);

  // The fill itself outlasts the session: no reminder is shown for a session that is gone.
  let ended2 = false;
  const filling = world();
  await runDispatchCommand(filling.fake.host, SESSION, "");
  const noticesBefore2 = filling.fake.notices.length;
  filling.fake.host.fillPrompt = async () => { ended2 = true; };
  const second = await runDispatchCommand(filling.fake.host, { ...SESSION, live: () => !ended2 }, "");
  assert.equal(second.outcome, "cancelled");
  assert.equal(filling.fake.notices.length, noticesBefore2);
});

test("the fill carries its session's guard to the host", async () => {
  const live = () => true;
  const { fake } = world();
  const seen: Array<(() => boolean) | undefined> = [];
  const real = fake.host.fillPrompt;
  fake.host.fillPrompt = (text, guard) => { seen.push(guard); return real(text, guard); };
  await runDispatchCommand(fake.host, { ...SESSION, live }, "");
  await runDispatchCommand(fake.host, { ...SESSION, live }, "");
  assert.deepEqual(seen, [live, live]);
});

test("reminders are kept per session, so a new session starts with none", async () => {
  const { fake } = world();
  const first = { ...SESSION, reminded: new Set<string>() };
  await runDispatchCommand(fake.host, first, "");
  await runDispatchCommand(fake.host, first, "");
  assert.equal(first.reminded.size, 1);
  // A different session object (a new session) has its own, empty set: its first blank only reminds.
  const second = { ...SESSION, reminded: new Set<string>() };
  await runDispatchCommand(fake.host, second, "");
  assert.equal(second.reminded.size, 1);
  assert.ok(!fake.notices.includes("Dropped the draft that was waiting for its description."));
});

test("a session that ended under a description request or a check-in open ends quietly", async () => {
  // The prompt fill outlasts the session.
  let ended = false;
  const filling = world();
  filling.fake.host.fillPrompt = async () => { ended = true; };
  await runDispatchCommand(filling.fake.host, { ...SESSION, live: () => !ended }, "");
  assert.ok(filling.fake.notices.every((n) => n !== "Cancelled. Nothing was created."));

  // The session has ended before the description request starts.
  const before = world();
  let endedBefore = false;
  const realFetch = before.fake.host.fetch;
  before.fake.host.fetch = async (path, init) => {
    const reply = await realFetch(path, init);
    if (path === "/dispatch/drafts") endedBefore = true;
    return reply;
  };
  await runDispatchCommand(before.fake.host, { ...SESSION, live: () => !endedBefore }, "");
  assert.ok(before.fake.notices.every((n) => n !== "Cancelled. Nothing was created."));

  // The session ends while the Start dialog's Check in answer is on its way to the pane.
  let endedCheckIn = false;
  const checkIn = world({
    host: { answers: (q) => { const pick = q.options.find((o) => o.label === "Check in on my tasks") ?? q.options.find((o) => o.label === "More...") ?? q.options[0]!; if (pick.label === "Check in on my tasks") endedCheckIn = true; return { kind: "pick", label: pick.label }; } },
  });
  await runDispatchCommand(checkIn.fake.host, { ...SESSION, live: () => !endedCheckIn }, "");
  assert.equal(endedCheckIn, true, "the flow reached the Check in row inside Dispatch");
  assert.deepEqual(checkIn.fake.paneOpens, []);
  assert.ok(checkIn.fake.notices.every((n) => n !== "Cancelled. Nothing was created."));

  // A dismissed dialog, with the person still there, still says so.
  const dismissed = world({ host: { answers: () => ({ kind: "dismissed" }) } });
  await runDispatchCommand(dismissed.fake.host, SESSION, "");
  assert.equal(dismissed.fake.notices.at(-1), "Cancelled. Nothing was created.");
});

test("a session that ended during the waiting-draft write or a dismissed dialog says nothing, and the draft is still cancelled", async () => {
  // The draftId write outlasts the session.
  let ended = false;
  const writing = world();
  const realSet = writing.fake.host.paneState.set;
  writing.fake.host.paneState.set = (async (key: "draftId", value: string | null) => {
    await realSet(key, value);
    ended = true;
  }) as typeof realSet;
  const result = await runDispatchCommand(writing.fake.host, { ...SESSION, live: () => !ended }, "");
  assert.equal(result.outcome, "cancelled");
  assert.ok(writing.fake.notices.every((n) => n !== DESCRIBE_NOTICE));

  // A confirm dismissed after the session ended: the draft is cancelled at the daemon, quietly.
  let endedConfirm = false;
  const confirming = world({
    host: { answers: (q) => { if (q.header === "Confirm") { endedConfirm = true; return { kind: "dismissed" }; } return { kind: "pick", label: q.options[0]!.label }; } },
  });
  const dismissed = await runDispatchCommand(confirming.fake.host, { ...SESSION, live: () => !endedConfirm }, "ship add retries");
  assert.equal(dismissed.outcome, "cancelled");
  assert.deepEqual(confirming.filed.map((f) => f.choice), ["cancel"]);
  assert.ok(confirming.fake.notices.every((n) => n !== "Cancelled. Nothing was created."));

  // The same dismissal with the person still there still says so.
  const present = world({ host: { answers: (q) => q.header === "Confirm" ? { kind: "dismissed" } : { kind: "pick", label: q.options[0]!.label } } });
  await runDispatchCommand(present.fake.host, SESSION, "ship add retries");
  assert.equal(present.fake.notices.at(-1), "Cancelled. Nothing was created.");
});

test("a confirm the daemon answered is reported as it happened, even when the session ended mid-request", async () => {
  for (const choice of ["Start now", "Save to backlog"]) {
    let ended = false;
    const { fake, filed } = world({
      host: { answers: (q) => q.header === "Confirm" ? { kind: "pick", label: choice } : { kind: "pick", label: q.options[0]!.label } },
    });
    const real = fake.host.fetch;
    fake.host.fetch = async (path, init) => {
      const reply = await real(path, init);
      // The session ends while the confirm is in flight; the daemon has already acted.
      if (path.endsWith("/confirm")) ended = true;
      return reply;
    };
    const result = await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended }, "ship add retries");
    assert.deepEqual(filed.map((f) => f.choice), [choice === "Start now" ? "start" : "backlog"]);
    assert.equal(result.outcome, choice === "Start now" ? "started" : "backlog", choice);
    assert.equal(result.taskId, "mc-new1", choice);
    assert.match(result.line, /mc-new1/, choice);
    // The truth is in the result, but nothing is posted to whichever session is current now.
    assert.ok(fake.notices.every((n) => !n.includes("mc-new1")), choice);
    assert.deepEqual(fake.toasts, [], choice);
  }
  // A start the daemon refused after filing the task is reported the same way: true result, no stale notice.
  let endedRefused = false;
  const refused = world();
  refused.daemon.override("POST /dispatch/drafts/:id/confirm", () => ({ status: 409, body: { error: "launch is held", taskId: "mc-held", started: false } }));
  const realRefused = refused.fake.host.fetch;
  refused.fake.host.fetch = async (path, init) => {
    const reply = await realRefused(path, init);
    if (path.endsWith("/confirm")) endedRefused = true;
    return reply;
  };
  const heldResult = await runDispatchCommand(refused.fake.host, { ...SESSION, live: () => !endedRefused }, "ship add retries");
  assert.equal(heldResult.outcome, "backlog");
  assert.equal(heldResult.taskId, "mc-held");
  assert.match(heldResult.line, /did not start: launch is held/);
  assert.ok(refused.fake.notices.every((n) => !n.includes("mc-held")));
  assert.deepEqual(refused.fake.toasts, []);
  // With the session still there, the same outcome is posted.
  const present = world();
  await runDispatchCommand(present.fake.host, { ...SESSION, live: () => true }, "ship add retries");
  assert.ok(present.fake.notices.some((n) => n.startsWith("Started mc-new1")));
  assert.equal(present.fake.toasts.length, 1);
  // The tool gives the model the real receipt, not "cancelled".
  let ended = false;
  const tool = world();
  const realFetch = tool.fake.host.fetch;
  tool.fake.host.fetch = async (path, init) => {
    const reply = await realFetch(path, init);
    if (path.endsWith("/confirm")) ended = true;
    return reply;
  };
  const line = await runStartDispatchTool(tool.fake.host, { ...SESSION, live: () => !ended }, { brief: "add retries" });
  assert.match(line, /^Started mc-new1: /);
});

test("a description typed while the daemon is briefly down keeps the waiting draft, so typing it again reaches the same draft", async () => {
  const { daemon, fake, filed } = world();
  await runDispatchCommand(fake.host, SESSION, "");
  const draftId = (await fake.host.paneState.get("draftId"))!;
  assert.ok(draftId);

  // The daemon is down when the description arrives: the failure is shown and the draft stays waiting.
  daemon.setDown(true);
  const failed = await runDispatchCommand(fake.host, SESSION, "the real description");
  assert.equal(failed.outcome, "refused");
  assert.equal(await fake.host.paneState.get("draftId"), draftId);

  // Back up: the same text goes to the same draft (no Kind dialog starts over) and the task is filed.
  daemon.setDown(false);
  const dialogsBefore = fake.dialogs.length;
  await runDispatchCommand(fake.host, SESSION, "the real description");
  assert.equal(fake.dialogs.some((d, i) => i >= dialogsBefore && d.header === "Kind"), false);
  assert.deepEqual(filed.map((f) => [f.draftId, f.choice]), [[draftId, "start"]]);
  assert.equal(await fake.host.paneState.get("draftId"), null);
});

test("a dialog answered after the session ended opens no further dialog and posts no cancel notice", async () => {
  const headers = (fake: ReturnType<typeof world>["fake"]) => fake.dialogs.map((d) => d.header);

  // The Start answer arrives after the session ended: no Kind dialog follows.
  let endedStart = false;
  const start = world({ host: { answers: (q) => { endedStart = true; return { kind: "pick", label: q.options[0]!.label }; } } });
  const startResult = await runDispatchCommand(start.fake.host, { ...SESSION, live: () => !endedStart }, "");
  assert.deepEqual(headers(start.fake), ["Mission Control"]);
  assert.equal(startResult.outcome, "cancelled");
  assert.deepEqual(start.fake.notices, []);

  // The After work answer arrives after the session ended: no Repo dialog follows.
  let endedAfter = false;
  const after = world({
    host: { answers: (q) => { if (q.header === "After work") endedAfter = true; return { kind: "pick", label: q.options[0]!.label }; } },
  });
  await runDispatchCommand(after.fake.host, { sessionId: FAKE_SESSION_ID, cwd: FAKE_NO_REPO_CWD, live: () => !endedAfter }, "ship add retries");
  assert.equal(headers(after.fake).includes("Repo"), false);
  assert.deepEqual(after.fake.notices, []);

  // A dialog dismissed after the session ended posts no cancellation.
  for (const header of ["Mission Control", "Kind", "After work"]) {
    let ended = false;
    const dismissed = world({
      host: { answers: (q) => { if (q.header === header) { ended = true; return { kind: "dismissed" }; } return { kind: "pick", label: q.options[0]!.label }; } },
    });
    await runDispatchCommand(dismissed.fake.host, { ...SESSION, live: () => !ended }, "");
    assert.ok(dismissed.fake.notices.every((n) => n !== "Cancelled. Nothing was created."), header);
  }

  // With the person still there a dismissal still says so.
  const present = world({ host: { answers: () => ({ kind: "dismissed" }) } });
  await runDispatchCommand(present.fake.host, { ...SESSION, live: () => true }, "");
  assert.equal(present.fake.notices.at(-1), "Cancelled. Nothing was created.");
});

test("a draft whose id could not be saved is not reported as waiting; the description is asked in a dialog instead", async () => {
  for (const failure of ["dropped", "rejected"] as const) {
    const { daemon, fake, filed } = world({
      host: { answers: (q) => q.header === "Task" ? { kind: "other", text: "tidy the logging module" } : q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label } },
    });
    const real = fake.host.paneState.set;
    fake.host.paneState.set = (async (key: "draftId", value: string | null) => {
      if (failure === "rejected") throw new Error("the engine refused the write");
      void real; void key; void value; // the host swallowed it: nothing was stored
    }) as typeof real;
    const result = await runDispatchCommand(fake.host, SESSION, "");
    assert.ok(fake.notices.every((n) => n !== DESCRIBE_NOTICE), failure);
    assert.ok(fake.dialogs.some((d) => d.header === "Task"), failure);
    // The description reaches the draft that was made, and the task is filed.
    const update = daemon.requests.find((r) => r.pattern === "/dispatch/drafts/:id" && (r.body as { words?: string }).words !== undefined)!;
    assert.equal((update.body as { words: string }).words, "tidy the logging module", failure);
    assert.deepEqual(filed.map((f) => f.choice), ["start"], failure);
    assert.notEqual(result.outcome, "waiting", failure);
  }
});

test("local steps after an await stop once the session has ended: Change something, the waiting read-back and a dropped draft", async () => {
  // Change something chosen after the session ended: no "Current kind" notice, no Kind dialog.
  let endedConfirm = false;
  const change = world({
    host: { answers: (q) => { if (q.header === "Confirm") { endedConfirm = true; return { kind: "pick", label: "Change something" }; } return { kind: "pick", label: q.options[0]!.label }; } },
  });
  const changed = await runDispatchCommand(change.fake.host, { ...SESSION, live: () => !endedConfirm }, "ship add retries");
  assert.equal(changed.outcome, "cancelled");
  assert.ok(change.fake.notices.every((n) => !n.startsWith("Current kind")));
  assert.equal(change.fake.dialogs.filter((d) => d.header === "Kind").length, 0);

  // The session ends during the waiting-draft read-back: the draft is not reported as waiting.
  let endedRead = false;
  const reading = world();
  const realGet = reading.fake.host.paneState.get;
  reading.fake.host.paneState.get = (async (key: "draftId") => {
    const value = await realGet(key);
    endedRead = true;
    return value;
  }) as typeof realGet;
  const waiting = await runDispatchCommand(reading.fake.host, { ...SESSION, live: () => !endedRead }, "");
  assert.equal(waiting.outcome, "cancelled");
  assert.ok(reading.fake.notices.every((n) => n !== DESCRIBE_NOTICE));

  // The session ends while a dropped draft's marker is cleared: no "Dropped" notice, nothing starts over.
  let endedDrop = false;
  const dropping = world();
  const session = { ...SESSION, reminded: new Set<string>(), live: () => !endedDrop };
  await runDispatchCommand(dropping.fake.host, session, "");
  await runDispatchCommand(dropping.fake.host, session, "");
  const realSet = dropping.fake.host.paneState.set;
  dropping.fake.host.paneState.set = (async (key: "draftId", value: string | null) => {
    await realSet(key, value);
    if (value === null) endedDrop = true;
  }) as typeof realSet;
  const dialogsBefore = dropping.fake.dialogs.length;
  const dropped = await runDispatchCommand(dropping.fake.host, session, "");
  assert.equal(dropped.outcome, "cancelled");
  assert.ok(dropping.fake.notices.every((n) => n !== "Dropped the draft that was waiting for its description."));
  assert.equal(dropping.fake.dialogs.length, dialogsBefore);
});

test("only the daemon's no-such-draft answer retires a waiting draft; any other 404 keeps it and is shown", async () => {
  // A 404 that is not the daemon's own answer (a missing route): the draft stays waiting, the error is shown,
  // and the description is not turned into a new brief.
  const other = world();
  await runDispatchCommand(other.fake.host, SESSION, "");
  const draftId = (await other.fake.host.paneState.get("draftId"))!;
  other.daemon.override("POST /dispatch/drafts/:id", () => ({ status: 404, body: { error: "not found" } }));
  const dialogsBefore = other.fake.dialogs.length;
  const result = await runDispatchCommand(other.fake.host, SESSION, "the description");
  assert.equal(result.outcome, "refused");
  assert.equal(other.fake.notices.at(-1), "not found");
  assert.equal(await other.fake.host.paneState.get("draftId"), draftId);
  assert.equal(other.fake.dialogs.length, dialogsBefore);
  assert.equal(createdDrafts(other.daemon).length, 1);

  // The daemon's own "no such draft" still retires it, and the text starts a new brief.
  const gone = world();
  await runDispatchCommand(gone.fake.host, SESSION, "");
  gone.daemon.override("POST /dispatch/drafts/:id", () => ({ status: 404, body: { error: "no such draft" } }));
  await runDispatchCommand(gone.fake.host, SESSION, "write up the logging design");
  assert.equal(await gone.fake.host.paneState.get("draftId"), null);
  assert.ok(gone.fake.dialogs.some((d) => d.header === "Kind"));
});

test("a flow failure after its session ended is logged but not announced to the current session", () => {
  const fake = createFakeModHost();
  const logged: string[] = [];
  reportFlowFailure(fake.host, (text) => logged.push(text), new Error("late boom"), { live: () => false });
  assert.equal(logged.length, 1);
  assert.match(logged[0]!, /late boom/);
  assert.deepEqual(fake.notices, []);
  // A session that is still there is told, as before.
  reportFlowFailure(fake.host, (text) => logged.push(text), new Error("boom"), { live: () => true });
  assert.deepEqual(fake.notices, [FLOW_FAILED_TEXT]);
});

test("only the daemon's own repository sentences start the repo retry; any other 400 is shown as written", async () => {
  const refused = (error: string) => ({ ok: false, kind: "refused", status: 400, error, body: {} }) as const;
  // The three sentences drafts.ts builds.
  assert.equal(isRepoSelectorRefusal(refused("unknown repository webhooks")), true);
  assert.equal(isRepoSelectorRefusal(refused("not a repository: /tmp/x")), true);
  assert.equal(isRepoSelectorRefusal(refused("webhooks matches /work/webhooks, /old/webhooks")), true);
  assert.equal(isRepoSelectorRefusal(refused("my repo matches /a/my repo, /b/my repo")), true);
  // Unrelated refusals that merely contain the word.
  assert.equal(isRepoSelectorRefusal(refused("branch name matches a protected pattern")), false);
  assert.equal(isRepoSelectorRefusal(refused("the title matches /etc/passwd style paths")), false);
  assert.equal(isRepoSelectorRefusal({ ...refused("webhooks matches /a, /b"), status: 409 }), false);

  // End to end: an unrelated 400 is shown on the first try, with no Repo dialog and one draft attempt.
  const { daemon, fake } = world();
  daemon.override("POST /dispatch/drafts", () => ({ status: 400, body: { error: "branch name matches a protected pattern" } }));
  const line = await runStartDispatchTool(fake.host, SESSION, { brief: "add retries" });
  assert.equal(line, "branch name matches a protected pattern");
  assert.equal(fake.dialogs.some((d) => d.header === "Repo"), false);
  assert.equal(createdDrafts(daemon).length, 1);
});

test("a confirm refusal that arrives after the session ended is returned but not posted to the current session", async () => {
  const refuse = (ended: { value: boolean }) => {
    const { daemon, fake, filed } = world();
    // The daemon refuses the start outright (no task was filed), and the session ends while it answers.
    daemon.override("POST /dispatch/drafts/:id/confirm", () => ({ status: 409, body: { error: "the repository has a launch hold" } }));
    const real = fake.host.fetch;
    fake.host.fetch = async (path, init) => {
      const reply = await real(path, init);
      if (path.endsWith("/confirm")) ended.value = true;
      return reply;
    };
    return { daemon, fake, filed };
  };

  const ended = { value: false };
  const { fake } = refuse(ended);
  const result = await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended.value }, "ship add retries");
  assert.equal(result.outcome, "refused");
  assert.equal(result.line, "the repository has a launch hold");
  assert.ok(fake.notices.every((n) => n !== "the repository has a launch hold"));

  // The tool still gets the refusal text.
  const endedTool = { value: false };
  const tool = refuse(endedTool);
  const line = await runStartDispatchTool(tool.fake.host, { ...SESSION, live: () => !endedTool.value }, { brief: "add retries" });
  assert.equal(line, "the repository has a launch hold");
  assert.ok(tool.fake.notices.every((n) => n !== "the repository has a launch hold"));

  // With the session still there, the refusal is posted as before.
  const live = refuse({ value: false });
  await runDispatchCommand(live.fake.host, { ...SESSION, live: () => true }, "ship add retries");
  assert.equal(live.fake.notices.at(-1), "the repository has a launch hold");
});

test("a More... answered after the session ended opens no further page", async () => {
  let ended = false;
  const { fake, daemon } = world({
    host: {
      answers: (q) => {
        if (q.header === "Kind" && q.options.some((o) => o.label === "More...")) {
          // The session ends while the first Kind page is open; the person then selects More...
          ended = true;
          return { kind: "pick", label: "More..." };
        }
        return { kind: "pick", label: q.options[0]!.label };
      },
    },
  });
  const result = await runDispatchCommand(fake.host, { ...SESSION, live: () => !ended }, "hello there");
  assert.equal(result.outcome, "cancelled");
  // Only the first page was ever shown, nothing was said, and no draft was made.
  assert.equal(fake.dialogs.filter((d) => d.header === "Kind").length, 1);
  assert.deepEqual(fake.notices, []);
  assert.equal(createdDrafts(daemon).length, 0);

  // With the session still there, More... shows the next page as before.
  const live = world({ host: { answers: (q) => q.header === "Confirm" ? { kind: "pick", label: "Start now" } : ({ kind: "pick", label: q.options.find((o) => o.label === "More...")?.label ?? q.options.filter((o) => o.label !== "Back").at(-1)!.label }) } });
  await runDispatchCommand(live.fake.host, { ...SESSION, live: () => true }, "hello there");
  assert.equal(live.fake.dialogs.filter((d) => d.header === "Kind").length, 2);
});

test("when the waiting marker is not saved, the prompt box is cleared before the description dialog asks", async () => {
  const { fake, filed } = world({
    host: {
      answers: (q) => q.header === "Task" ? { kind: "other", text: "tidy logging" } : q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label },
    },
  });
  // The engine refuses the marker write: the read-back never matches.
  const realSet = fake.host.paneState.set;
  fake.host.paneState.set = (async (key: "draftId", value: string | null) => {
    if (value !== null) return;
    await realSet(key, value);
  }) as typeof realSet;
  await runDispatchCommand(fake.host, SESSION, "");
  assert.deepEqual(fake.prompts, ["/mission-dispatch ", ""]);
  assert.ok(fake.dialogs.some((d) => d.header === "Task"));
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
});

/** Picks the text dialog's pointer option `pointers` times at `header`, then types `typed`. */
function pointerThenType(header: string, typed: string, pointers = 1) {
  let picked = 0;
  return (q: ModAskQuestion): ModAskAnswer => {
    if (q.header === header) return picked++ < pointers ? { kind: "pick", label: TEXT_POINTER_LABEL } : { kind: "other", text: typed };
    return q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label };
  };
}

test("picking 'Type it under Other' at the description asks again with a hint, and the dispatch goes on", async () => {
  const { fake, filed, daemon } = world({ host: { answers: pointerThenType("Task", "tidy the logging module") } });
  fake.host.fillPrompt = () => false;
  const result = await runDispatchCommand(fake.host, SESSION, "");
  const asks = fake.dialogs.filter((d) => d.header === "Task");
  assert.equal(asks.length, 2);
  assert.ok(asks[0]!.options.some((o) => o.label === TEXT_POINTER_LABEL));
  assert.ok(asks[1]!.question.startsWith(TEXT_POINTER_HINT));
  // Not cancelled: the typed text reached the draft and the task started.
  assert.equal(result.outcome, "started");
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  const described = daemon.requests.find((r) => r.pattern === "/dispatch/drafts/:id" && (r.body as { words?: string }).words !== undefined);
  assert.equal((described!.body as { words: string }).words, "tidy the logging module");
  assert.ok(fake.notices.every((n) => n !== "Cancelled. Nothing was created."));
});

test("picking 'Type it under Other' at the repository question asks again, and the typed repository is used", async () => {
  const { fake, filed, daemon } = world({ needsRepo: true, host: { answers: pointerThenType("Repo", "/fake/other") } });
  const result = await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.equal(fake.dialogs.filter((d) => d.header === "Repo").length, 2);
  assert.equal(result.outcome, "started");
  assert.deepEqual(filed.map((f) => f.choice), ["start"]);
  assert.ok(daemon.requests.some((r) => r.pattern === "/dispatch/drafts/:id" && (r.body as { repo?: string }).repo === "/fake/other"));
});

test("the text question is bounded: picking the pointer every time ends as a cancel, and an ended session is not asked again", async () => {
  const stubborn = world({ host: { answers: pointerThenType("Task", "never typed", 99) } });
  stubborn.fake.host.fillPrompt = () => false;
  const result = await runDispatchCommand(stubborn.fake.host, SESSION, "");
  assert.equal(stubborn.fake.dialogs.filter((d) => d.header === "Task").length, 3);
  assert.equal(result.outcome, "cancelled");
  assert.deepEqual(stubborn.filed.map((f) => f.choice), ["cancel"]);

  // The session ends while the first ask is open: the pointer pick opens no second dialog.
  let live = true;
  const ending = world({
    host: {
      answers: (q) => {
        if (q.header === "Task") { live = false; return { kind: "pick", label: TEXT_POINTER_LABEL }; }
        return { kind: "pick", label: q.options[0]!.label };
      },
    },
  });
  ending.fake.host.fillPrompt = () => false;
  await runDispatchCommand(ending.fake.host, { ...SESSION, live: () => live }, "");
  assert.equal(ending.fake.dialogs.filter((d) => d.header === "Task").length, 1);
});

test("text typed for an expired draft becomes a new brief, even when it reads like a pane word", async () => {
  const { daemon, fake } = world();
  await runDispatchCommand(fake.host, SESSION, "");
  assert.ok(await fake.host.paneState.get("draftId"));
  daemon.override("POST /dispatch/drafts/:id", () => ({ status: 404, body: { error: "no such draft" } }));
  const dialogsBefore = fake.dialogs.length;
  await runDispatchCommand(fake.host, SESSION, "inbox");
  // The pane was not opened, the person was told why the dialogs start again, and the text is the brief.
  assert.deepEqual(fake.paneOpens, []);
  assert.ok(fake.notices.includes(DRAFT_EXPIRED_RESTART_NOTICE));
  assert.equal(fake.dialogs[dialogsBefore]?.header, "Kind");
  assert.ok(daemon.requests.some((r) => r.pattern === "/dispatch/dispatch-options" && (r.body as { brief?: string }).brief === "inbox"));
  const created = daemon.requests.filter((r) => r.pattern === "/dispatch/drafts").at(-1)!;
  assert.equal((created.body as { words?: string }).words, "inbox");
  // A kind word is not taken as the fast path either: the whole text is the brief.
  const fast = world();
  await runDispatchCommand(fast.fake.host, SESSION, "");
  fast.daemon.override("POST /dispatch/drafts/:id", () => ({ status: 404, body: { error: "no such draft" } }));
  const before = fast.fake.dialogs.length;
  await runDispatchCommand(fast.fake.host, SESSION, "ship it today");
  assert.equal(fast.fake.dialogs[before]?.header, "Kind");
});

test("only the daemon's 409 filed-but-not-started answer is a backlog receipt; an unreadable 200 stays unreadable", async () => {
  // A 200 with a task id that this build cannot read (no `choice`) may describe a task that started.
  const unreadable = world();
  unreadable.daemon.override("POST /dispatch/drafts/:id/confirm", () => ({ body: { taskId: "mc-ran", started: true } }));
  const result = await runDispatchCommand(unreadable.fake.host, SESSION, "ship add retries");
  assert.equal(result.outcome, "refused");
  assert.equal(result.line, "Mission Control sent a result this build cannot read.");
  assert.ok(unreadable.fake.notices.every((n) => !/backlog/.test(n)));

  // The predicate itself: only status 409, a task id, and started false.
  const refused = (status: number, body: Record<string, unknown>) => ({ ok: false, kind: "refused", status, error: "x", body }) as const;
  assert.equal(filedButNotStarted(refused(409, { taskId: "mc-1", started: false })), "mc-1");
  assert.equal(filedButNotStarted(refused(200, { taskId: "mc-1", started: false })), null);
  assert.equal(filedButNotStarted(refused(409, { taskId: "mc-1" })), null);
  assert.equal(filedButNotStarted(refused(409, { taskId: "", started: false })), null);
  assert.equal(filedButNotStarted(refused(500, { taskId: "mc-1", started: false })), null);
  assert.equal(filedButNotStarted({ ok: false, kind: "down" }), null);
});

test("a drop that does not reach the daemon keeps the draft waiting, says so, and the next blank retries it", async () => {
  const { daemon, fake, filed, drafts } = world();
  const session = { ...SESSION, reminded: new Set<string>() };
  await runDispatchCommand(fake.host, session, "");
  const draftId = (await fake.host.paneState.get("draftId"))!;
  await runDispatchCommand(fake.host, session, "");
  // The drop: the daemon is down.
  daemon.setDown(true);
  const failed = await runDispatchCommand(fake.host, session, "");
  assert.equal(failed.outcome, "refused");
  assert.ok(fake.notices.at(-1)!.startsWith(DROP_FAILED_NOTICE));
  assert.match(fake.notices.at(-1)!, /Mission Control is not running/);
  assert.ok(fake.notices.every((n) => n !== "Dropped the draft that was waiting for its description."));
  assert.equal(await fake.host.paneState.get("draftId"), draftId);
  assert.ok(drafts.has(draftId));
  // The daemon is back: the next blank command drops it (no second reminder first) and starts over.
  daemon.setDown(false);
  await runDispatchCommand(fake.host, session, "");
  assert.deepEqual(filed.filter((f) => f.draftId === draftId).map((f) => f.choice), ["cancel"]);
  assert.ok(fake.notices.includes("Dropped the draft that was waiting for its description."));

  // The daemon's own "no such draft" still counts as dropped: the draft is gone either way.
  const expired = world();
  const s2 = { ...SESSION, reminded: new Set<string>() };
  await runDispatchCommand(expired.fake.host, s2, "");
  await runDispatchCommand(expired.fake.host, s2, "");
  expired.daemon.override("POST /dispatch/drafts/:id/confirm", () => ({ status: 404, body: { error: "no such draft" } }));
  await runDispatchCommand(expired.fake.host, s2, "");
  assert.ok(expired.fake.notices.includes("Dropped the draft that was waiting for its description."));
});

// Back (the mod's own last option on every dialog after the first). Esc stays "leave the flow".
type Script = Array<[header: string, answer: ModAskAnswer | "first" | `pick:${string}`]>;

/** Answers dialogs in order and fails the test when the flow asks anything but what the script expects. */
function scripted(script: Script) {
  let index = 0;
  return (question: ModAskQuestion): ModAskAnswer => {
    const [header, answer] = script[index++] ?? [question.header, { kind: "dismissed" } as ModAskAnswer];
    assert.equal(question.header, header, `dialog ${index}`);
    assertDialogFits(question);
    if (answer === "first") return { kind: "pick", label: question.options[0]!.label };
    if (typeof answer === "string") return { kind: "pick", label: question.options.find((o) => o.label.startsWith(answer.slice(5)))!.label };
    return answer;
  };
}

/** The dialog tool takes two to four options; a fifth is rejected and ends the flow. */
function assertDialogFits(question: ModAskQuestion) {
  assert.ok(question.options.length >= 2 && question.options.length <= 4, `${question.header} has ${question.options.length} options`);
}

const BACK_PICK: ModAskAnswer = { kind: "pick", label: "Back" };
const TYPED: ModAskAnswer = { kind: "other", text: "tidy logs" };
const NO_REPO = { sessionId: FAKE_SESSION_ID, cwd: FAKE_NO_REPO_CWD };
const labels = (question: ModAskQuestion) => question.options.map((o) => o.label);
const startedCount = (filed: Array<{ choice: string }>) => filed.filter((f) => f.choice === "start").length;

test("every dialog after the first ends with Back, the first has none, and the daemon's options come through word for word", async () => {
  const { fake, filed } = world({
    host: { answers: scripted([["Mission Control", "first"], ["Kind", "first"], ["After work", "first"], ["Repo", "first"], ["Task", TYPED], ["Confirm", "pick:Start now"]]) },
  });
  fake.host.fillPrompt = () => false;
  await runDispatchFlow(fake.host, NO_REPO, { entry: "first-message", launcher: true });
  const dialogs = fake.dialogs;
  assert.equal(labels(dialogs[0]!).includes("Back"), false);
  for (const dialog of dialogs.slice(1)) assert.equal(labels(dialog).at(-1), "Back", dialog.header);
  // Kind as the daemon built it (the same dialog without any Back), in its order.
  const plain = world({ host: { answers: scripted([["Kind", "first"]]) } });
  await runDispatchFlow(plain.fake.host, SESSION, { entry: "command" });
  // Same options, same order and wording; only where the page breaks moves, to leave room for Back.
  const words = (question: ModAskQuestion) => labels(question).filter((l) => l !== "More..." && l !== "Back");
  assert.deepEqual(words(dialogs[1]!), words(plain.fake.dialogs[0]!).slice(0, words(dialogs[1]!).length));
  assert.equal(startedCount(filed), 1);
});

test("Back from each step returns to the one before it, keeps the answers, and creates or starts nothing", async () => {
  const full = ["Mission Control", "Kind", "After work", "Repo", "Task", "Confirm"];
  for (let from = 1; from < full.length; from += 1) {
    const sequence = [...full.slice(0, from + 1), ...full.slice(from - 1)];
    let n = 0;
    const { fake, filed, daemon } = world({
      host: {
        answers: (q) => {
          const at = n++;
          assert.equal(q.header, sequence[at], `${full[from]} #${at}`);
          assertDialogFits(q);
          if (at === from) return BACK_PICK;
          if (q.header === "Task") {
            // Asked again after Back: what was typed is offered back, so nothing is retyped.
            const keep = q.options.find((o) => o.label === "Keep what I typed");
            return keep ? { kind: "pick", label: keep.label } : TYPED;
          }
          if (q.header === "Confirm") return { kind: "pick", label: "Start now" };
          return { kind: "pick", label: q.options[0]!.label };
        },
      },
    });
    fake.host.fillPrompt = () => false;
    const result = await runDispatchFlow(fake.host, NO_REPO, { entry: "first-message", launcher: true });
    assert.equal(result.outcome, "started", full[from]);
    assert.equal(n, sequence.length, full[from]);
    // Back files nothing: the one start is the last answer, and only a discarded draft is cancelled.
    assert.equal(startedCount(filed), 1, full[from]);
    assert.ok(filed.slice(0, -1).every((f) => f.choice === "cancel"), full[from]);
    if (full[from] === "Confirm") {
      // The description was kept: it reached the second draft without being typed again.
      const drafts = createdDrafts(daemon).map((r) => (r.body as { words?: string }).words);
      assert.equal(drafts.at(-1), "tidy logs");
      assert.equal(fake.dialogs.filter((d) => d.header === "Task").length, 2);
    }
  }
});

test("Back and then a different pick: the new kind and its after work are what the draft carries", async () => {
  const { fake, daemon, filed } = world({
    host: {
      answers: scripted([
        ["Mission Control", "first"], ["Kind", "first"], ["After work", BACK_PICK], ["Kind", "pick:bugfix"],
        ["After work", "first"], ["Task", TYPED], ["Confirm", "pick:Start now"],
      ]),
    },
  });
  fake.host.fillPrompt = () => false;
  const result = await runDispatchFlow(fake.host, SESSION, { entry: "first-message", launcher: true });
  assert.equal(result.outcome, "started");
  const afterWork = fake.dialogs.filter((d) => d.header === "After work");
  assert.notDeepEqual(labels(afterWork[0]!), labels(afterWork[1]!));
  assert.equal(createdDrafts(daemon).length, 1);
  assert.equal((createdDrafts(daemon)[0]!.body as { kind: string }).kind, "bugfix");
  assert.equal(startedCount(filed), 1);
});

test("Back across More... pages: Back on a later page leaves the question, and every page carries it last", async () => {
  const { fake, daemon } = world({
    host: {
      answers: scripted([["Mission Control", "first"], ["Kind", "pick:More..."], ["Kind", BACK_PICK], ["Mission Control", { kind: "dismissed" }]]),
    },
  });
  const result = await runDispatchFlow(fake.host, SESSION, { entry: "first-message", launcher: true });
  const kinds = fake.dialogs.filter((d) => d.header === "Kind");
  assert.equal(kinds.length, 2);
  for (const page of kinds) assert.equal(labels(page).at(-1), "Back");
  // More... stays the daemon's last option, with Back after it; the second page has no More....
  assert.equal(labels(kinds[0]!).at(-2), "More...");
  // The launcher's list ends with Check in on my tasks, so the redealt second page still has more to show.
  assert.ok(labels(kinds[1]!).some((l) => l.startsWith("Check in") || l === "More..."));
  assert.equal(result.outcome, "cancelled");
  assert.equal(createdDrafts(daemon).length, 0);
});

test("Back from Confirm to the repository text keeps what was typed and offers it again", async () => {
  const { fake, daemon, filed } = world({
    needsRepo: true,
    host: {
      answers: scripted([
        ["After work", "first"], ["Repo", { kind: "other", text: "/fake/other" }], ["Confirm", BACK_PICK],
        ["Repo", "pick:Keep what I typed"], ["Confirm", "pick:Start now"],
      ]),
    },
  });
  const result = await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.equal(result.outcome, "started");
  const repos = fake.dialogs.filter((d) => d.header === "Repo");
  assert.equal(labels(repos[0]!).includes("Keep what I typed"), false);
  assert.ok(labels(repos[1]!).includes("Keep what I typed"));
  assert.equal(labels(repos[1]!).at(-1), "Back");
  assert.equal((createdDrafts(daemon).at(-1)!.body as { repo?: string }).repo, "/fake/other");
  assert.equal(startedCount(filed), 1);
});

test("Esc leaves the flow and Back never does: Back then Esc ends silently in the launcher and announced in the command", async () => {
  const CANCELLED = "Cancelled. Nothing was created.";
  // Launcher: After work, Back to Kind, Esc at Kind.
  const launcher = world({
    host: { answers: scripted([["Mission Control", "first"], ["Kind", "first"], ["After work", BACK_PICK], ["Kind", { kind: "dismissed" }]]) },
  });
  const left = await runDispatchFlow(launcher.fake.host, SESSION, { entry: "first-message", launcher: true });
  assert.equal(left.outcome, "cancelled");
  assert.deepEqual(launcher.fake.notices, []);
  assert.deepEqual(launcher.filed, []);
  assert.equal(launcher.drafts.size, 0);

  // Esc at After work is not Back: the flow ends rather than showing Kind again.
  const esc = world({ host: { answers: scripted([["Mission Control", "first"], ["Kind", "first"], ["After work", { kind: "dismissed" }]]) } });
  await runDispatchFlow(esc.fake.host, SESSION, { entry: "first-message", launcher: true });
  assert.deepEqual(esc.fake.dialogs.map((d) => d.header), ["Mission Control", "Kind", "After work"]);

  // The command: Confirm, Back to the description, then Esc discards the draft and says so.
  const command = world({
    host: { answers: scripted([["After work", "first"], ["Task", TYPED], ["Confirm", BACK_PICK], ["Task", { kind: "dismissed" }]]) },
  });
  command.fake.host.fillPrompt = () => false;
  const ended = await runDispatchFlow(command.fake.host, SESSION, { entry: "command", kind: "ship" });
  assert.equal(ended.outcome, "cancelled");
  assert.equal(command.fake.notices.at(-1), CANCELLED);
  assert.equal(startedCount(command.filed), 0);
  assert.equal(command.drafts.size, 0);
});

test("Change something at Confirm goes back to Kind, and Back from Kind returns to the same Confirm", async () => {
  const { fake, daemon, filed } = world({
    host: {
      answers: scripted([
        ["After work", "first"], ["Confirm", "pick:Change something"], ["Kind", BACK_PICK],
        ["Confirm", "pick:Change something"], ["Kind", "pick:bugfix"], ["After work", "first"], ["Confirm", "pick:Start now"],
      ]),
    },
  });
  const result = await runDispatchCommand(fake.host, SESSION, "ship add retries");
  assert.equal(result.outcome, "started");
  const kind = fake.dialogs.find((d) => d.header === "Kind")!;
  assert.equal(labels(kind).at(-1), "Back");
  // Backing out of Kind changed nothing, so no second draft was made for it; the Bugfix pick made the second.
  assert.deepEqual(createdDrafts(daemon).map((r) => (r.body as { kind: string }).kind), ["ship", "bugfix"]);
  assert.deepEqual(filed.map((f) => f.choice), ["cancel", "start"]);
});

test("a repository given up front and refused is offered back as Keep what I typed when it is asked again", async () => {
  const { fake } = world({
    refuseRepo: ["webhooks"],
    host: { answers: (q) => q.header === "Repo" ? { kind: "other", text: "/fake/other" } : { kind: "pick", label: q.options[0]!.label } },
  });
  await runDispatchFlow(fake.host, SESSION, { entry: "command", kind: "ship", words: "add retries", repo: "webhooks" });
  const repo = fake.dialogs.find((d) => d.header === "Repo")!;
  assert.equal(repo.options.find((o) => o.label === "Keep what I typed")?.description, "webhooks");
});

test("no dialog passes four options with Back, a full daemon page is dealt out again in order, and every option stays reachable", async () => {
  // After a first dialog, so Back is on every page: the Kind pages are four options plus More... from the daemon.
  const seen: string[] = [];
  let asked = 0;
  const { fake, daemon } = world({
    host: {
      answers: (q) => {
        assertDialogFits(q);
        if (++asked > 40) throw new Error(`loop ${q.header}: ${labels(q).join("|")}`);
        if (q.header === "Confirm") return { kind: "pick", label: "Start now" };
        if (q.header === "Kind") {
          seen.push(...labels(q).filter((l) => l !== "More..." && l !== "Back"));
          const more = q.options.find((o) => o.label === "More...");
          return { kind: "pick", label: more ? more.label : q.options.filter((o) => o.label !== "Back" && !o.label.startsWith("Check in")).at(-1)!.label };
        }
        return { kind: "pick", label: q.options[0]!.label };
      },
    },
  });
  await runDispatchFlow(fake.host, SESSION, { entry: "first-message", launcher: true, words: "hello there" });
  const plain = world({ host: { answers: (q) => q.header === "Confirm" ? { kind: "pick", label: "Start now" } : q.header !== "Kind" ? { kind: "pick", label: q.options[0]!.label } : { kind: "pick", label: q.options.find((o) => o.label === "More...")?.label ?? q.options.at(-1)!.label } } });
  await runDispatchCommand(plain.fake.host, SESSION, "hello there");
  const daemonKinds = plain.fake.dialogs.filter((d) => d.header === "Kind").flatMap(labels).filter((l) => l !== "More...");
  // The launcher's list is the daemon's kinds plus Check in on my tasks, reachable on the last page.
  assert.deepEqual(seen, [...daemonKinds, "Check in on my tasks"]);
  assert.equal(createdDrafts(daemon).length, 1);
});

test("Back to a Kind that a given kind skipped shows it, and the repository accepted after a refusal is the one kept", async () => {
  const { fake, daemon } = world({
    refuseRepo: ["webhooks"],
    host: {
      answers: scripted([
        ["After work", "first"], ["Repo", { kind: "other", text: "/fake/other" }], ["Confirm", "pick:Change something"],
        ["Kind", "pick:bugfix"], ["After work", "first"], ["Confirm", BACK_PICK], ["After work", BACK_PICK],
        ["Kind", "pick:ship"], ["After work", "first"], ["Confirm", "pick:Start now"],
      ]),
    },
  });
  await runDispatchFlow(fake.host, SESSION, { entry: "command", kind: "ship", words: "add retries", repo: "webhooks" });
  // Kind was shown again on the way back instead of being skipped, and every recreated draft carries the accepted repo.
  assert.deepEqual(fake.dialogs.map((d) => d.header), ["After work", "Repo", "Confirm", "Kind", "After work", "Confirm", "After work", "Kind", "After work", "Confirm"]);
  const repos = createdDrafts(daemon).map((r) => (r.body as { repo?: string }).repo).filter((r) => r !== "webhooks");
  assert.ok(repos.length >= 2 && repos.every((r) => r === "/fake/other"));
});

test("a re-dealt page never holds two options with one label, so each pick resolves to its own value", async () => {
  const question = (options: Array<{ value: string; label: string }>) => ({ id: "repo" as const, header: "Repo", question: "Which repo is this for?", options });
  // Two repositories share a last path segment; the daemon had them on different pages.
  const daemonPages = [
    question([{ value: "/a/web", label: "web" }, { value: "/a/api", label: "api" }, { value: "/b/web", label: "web" }, { value: "more", label: "More..." }]),
    question([{ value: "/c/db", label: "db" }, { value: "other", label: "Other" }]),
  ];
  for (const wanted of ["/a/web", "/b/web", "/c/db", "other"]) {
    const shown: string[][] = [];
    const host = {
      ask: async (q: ModAskQuestion): Promise<ModAskAnswer> => {
        assertDialogFits(q);
        const names = labels(q).filter((l) => l !== "More..." && l !== "Back");
        assert.equal(new Set(names).size, names.length, `duplicate label on one page: ${names.join(", ")}`);
        shown.push(names);
        const value = { "/a/web": "web", "/b/web": "web", "/c/db": "db", other: "Other" }[wanted]!;
        // The dialog answers by label: take the first page that offers it, so a repeat is a later page.
        const seenBefore = shown.slice(0, -1).filter((names) => names.includes(value)).length;
        const wantSecond = wanted === "/b/web";
        // The second "web" is the one on the later page; every other pick is the first page that offers it.
        const here = names.includes(value) && (!wantSecond || seenBefore === 1);
        return { kind: "pick", label: here ? value : "More..." };
      },
    };
    const picked = await askPages(host, daemonPages, undefined, true);
    assert.deepEqual(picked.kind === "pick" ? picked.value : picked.kind, wanted);
    // Order and wording of the daemon's options are untouched across the pages.
    assert.deepEqual(shown.flat().slice(0, 3), ["web", "api", "web"].slice(0, shown.flat().length > 3 ? 3 : shown.flat().length));
  }
});
