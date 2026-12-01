// Headless mode: the launcher (spec 7.4, spike S10). The Start dialog opens once, as the
// registration answer arrives, before the person types. Everything real is the mod's own code:
// `createModCore`, `launcherStarter`, the flow gate and the dispatch flow. Everything else is a
// fake: the host, and a daemon whose registration route applies the real `shouldOfferLauncher`
// rule to what the mod sent, so a case the daemon refuses is refused here by the daemon's own rule.
import assert from "node:assert/strict";
import test from "node:test";
import { LAUNCHER_ENABLED, MOD_VERSION } from "../src/mod/constants.ts";
import { createModCore, type ModSessionFacts } from "../src/mod/core.ts";
import { launcherStarter, runDispatchCommand } from "../src/mod/flows/command.ts";
import { reportLauncherFailure } from "../src/mod/flows/failure.ts";
import { bannerReasonLine } from "../src/shared/home-dispatch-banner.ts";
import { createFlowGate } from "../src/mod/flows/gate.ts";
import type { FlowSession } from "../src/mod/flows/routes.ts";
import type { ModAskAnswer, ModAskQuestion } from "../src/mod/host.ts";
import { shouldOfferLauncher } from "../src/server/home-dispatch/launcher.ts";
import {
  HomeDispatchDraftCreateSchema,
  HomeDispatchDraftUpdateSchema,
  HomeSessionRegistrationSchema,
  type HomeDispatchDraftSummary,
} from "../src/shared/home-dispatch.ts";
import { TASK_KIND_INFO } from "../src/shared/task.ts";
import { CANNED_REGISTRATION, FAKE_REPO_ROOT, FAKE_SESSION_ID, createFakeDaemon, createFakeModHost } from "./helpers/home-dispatch-fakes.ts";

const FACTS: ModSessionFacts = {
  sessionId: FAKE_SESSION_ID,
  cwd: FAKE_REPO_ROOT,
  modVersion: MOD_VERSION,
  source: "startup",
  entrypoint: "cli",
  interactive: true,
};

interface World {
  offered: Set<string>;
  filed: string[];
  tasks: string[];
  drafts: Map<string, { id: string; kind: keyof typeof TASK_KIND_INFO; words: string }>;
}

function world(options: { knownSession?: boolean; onError?: (error: unknown) => void; facts?: Partial<ModSessionFacts>; worker?: boolean; offeredBefore?: boolean; answers?: (q: ModAskQuestion) => ModAskAnswer; daemonVersion?: string } = {}) {
  const state: World = { offered: new Set(options.offeredBefore ? [FAKE_SESSION_ID] : []), filed: [], tasks: [], drafts: new Map() };
  const facts = { ...FACTS, ...options.facts };
  const summary = (draft: { id: string; kind: keyof typeof TASK_KIND_INFO; words: string }): HomeDispatchDraftSummary => {
    const kindLabel = TASK_KIND_INFO[draft.kind].label;
    return {
      draftId: draft.id, repoRoot: FAKE_REPO_ROOT, kind: draft.kind, kindLabel, afterWork: "None", afterWorkApplies: true,
      words: draft.words, context: null, needs: draft.words.trim() === "" ? ["description"] : [], brief: draft.words,
      text: `Repo: ${FAKE_REPO_ROOT}\nKind: ${kindLabel}\n\nDescription:\n${draft.words}`,
    };
  };
  const daemon = createFakeDaemon({
    routes: {
      // The daemon's own rule (7.4), applied to what the mod registered, and the record it keeps.
      "POST /dispatch/sessions": (request) => {
        const registration = HomeSessionRegistrationSchema.parse(request.body);
        const offerLauncher = shouldOfferLauncher({
          registration,
          alreadyOffered: state.offered.has(registration.sessionId),
          promptSetting: true,
          registeredHomeSession: options.worker !== true,
        });
        if (offerLauncher) state.offered.add(registration.sessionId);
        return { body: { ...CANNED_REGISTRATION, ...(options.daemonVersion ? { daemonVersion: options.daemonVersion } : {}), offerLauncher, created: options.knownSession !== true } };
      },
      "POST /dispatch/drafts": (request) => {
        const body = HomeDispatchDraftCreateSchema.parse(request.body);
        const draft = { id: `draft-${state.drafts.size + 1}`, kind: body.kind, words: body.words ?? "" };
        state.drafts.set(draft.id, draft);
        return { body: summary(draft) };
      },
      "POST /dispatch/drafts/:id": (request) => {
        const draft = state.drafts.get(request.params.id!);
        if (!draft) return { status: 404, body: { error: "no such draft" } };
        const body = HomeDispatchDraftUpdateSchema.parse(request.body);
        if (body.words !== undefined) draft.words = body.words;
        return { body: summary(draft) };
      },
      "POST /dispatch/drafts/:id/confirm": (request) => {
        const draft = state.drafts.get(request.params.id!);
        const choice = (request.body as { choice: "start" | "backlog" | "cancel" }).choice;
        if (!draft) return { status: 404, body: { error: "no such draft" } };
        state.drafts.delete(draft.id);
        state.filed.push(choice);
        if (choice === "cancel") return { body: { choice, taskId: null, started: false } };
        state.tasks.push(draft.words);
        return { body: { choice, taskId: "mc-new1", started: choice === "start" } };
      },
    },
  });
  const answers = options.answers ?? ((q: ModAskQuestion): ModAskAnswer =>
    q.header === "Confirm" ? { kind: "pick", label: "Start now" } : { kind: "pick", label: q.options[0]!.label });
  const fake = createFakeModHost({ daemon, answers });
  const gate = createFlowGate();
  const session: FlowSession = { sessionId: facts.sessionId, cwd: facts.cwd };
  const core = createModCore(fake.host, facts, {
    onLauncher: launcherStarter(() => ({ host: fake.host, session, gate }), (error) => { if (options.onError) options.onError(error); else throw error; }),
  });
  /** Lets the fire-and-forget launcher run to its first wait or its end. */
  const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
  const registrations = () => daemon.requests.filter((r) => r.pattern === "/dispatch/sessions");
  const starts = () => fake.dialogs.filter((d) => d.header === "Mission Control");
  return { state, daemon, fake, core, gate, session, settle, registrations, starts };
}

test("the launcher is on, and registration no longer tells the daemon it is disabled", async () => {
  assert.equal(LAUNCHER_ENABLED, true);
  const w = world();
  await w.core.start();
  assert.equal((w.registrations()[0]!.body as { launcherDisabled: boolean }).launcherDisabled, false);
});

test("a fresh interactive session opens the Start dialog once, as the registration arrives, before any prompt", async () => {
  const w = world();
  await w.core.start();
  await w.settle();
  assert.equal(w.starts().length, 1);
  assert.equal(w.fake.dialogs[0]!.header, "Mission Control");
  assert.deepEqual(w.fake.dialogs[0]!.options.map((o) => o.label), ["Dispatch a Mission Control task", "Just chat"]);
  // The banner is set before the dialog, so it is drawn the moment the dialog closes.
  const bannerAt = w.fake.calls.findIndex((c) => c.type === "banner" && c.lines !== undefined);
  const askAt = w.fake.calls.findIndex((c) => c.type === "ask");
  assert.ok(bannerAt >= 0 && bannerAt < askAt);

  // Later polls, and a reconnect after the flag blinks, never offer it again.
  await w.core.tick();
  w.daemon.setFlag(false);
  await w.core.tick();
  w.daemon.setFlag(true);
  await w.core.tick();
  await w.settle();
  assert.equal(w.starts().length, 1);
});

test("the launcher does not open on resume, clear or compact", async () => {
  for (const source of ["resume", "clear", "compact"] as const) {
    const w = world({ facts: { source } });
    await w.core.start();
    await w.settle();
    assert.equal(w.fake.dialogs.length, 0, source);
    assert.equal((w.registrations()[0]!.body as { source: string }).source, source);
  }
});

test("the launcher does not open in a non-interactive run, inside a worker, or in a session already offered it", async () => {
  const headless = world({ facts: { interactive: false } });
  await headless.core.start();
  await headless.settle();
  assert.equal(headless.fake.dialogs.length, 0);
  assert.equal(headless.registrations().length, 0, "a non-interactive run does not even register");

  const worker = world({ worker: true });
  await worker.core.start();
  await worker.settle();
  assert.equal(worker.fake.dialogs.length, 0);

  const again = world({ offeredBefore: true });
  await again.core.start();
  await again.settle();
  assert.equal(again.fake.dialogs.length, 0);
});

test("a resumed session with no turns yet (the daemon already knew it) is never offered the launcher", async () => {
  const w = world({ knownSession: true, facts: { source: "startup" } });
  // Even if the daemon's own rule said yes, the mod does not open a dialog for a session it did not just create.
  w.daemon.override("POST /dispatch/sessions", () => ({ body: { ...CANNED_REGISTRATION, offerLauncher: true, created: false } }));
  await w.core.start();
  await w.settle();
  assert.equal(w.fake.dialogs.length, 0);
});

test("a launcher flow that throws is reported once to the error callback, and the gate is free afterwards", async () => {
  const errors: unknown[] = [];
  const w = world({ onError: (error) => errors.push(error) });
  w.fake.host.ask = async () => { throw new Error("the dialog host failed"); };
  await w.core.start();
  await w.settle();
  assert.equal(errors.length, 1);
  assert.equal((errors[0] as Error).message, "the dialog host failed");
  assert.deepEqual(await w.gate.run(async () => "free"), { busy: false, value: "free" });
});

test("a prompt typed before the registration answer, a slash command included, keeps the launcher closed", async () => {
  const w = world();
  w.core.promptSubmitted();
  await w.core.start();
  await w.settle();
  assert.equal(w.fake.dialogs.length, 0);
  assert.equal((w.registrations()[0]!.body as { beforeFirstPrompt: boolean }).beforeFirstPrompt, false);
});

test("a core whose daemon offers the launcher after the session was stopped opens nothing", async () => {
  const w = world();
  w.core.stop();
  await w.core.start();
  await w.settle();
  assert.equal(w.fake.dialogs.length, 0);
});

test("with the flag off the launcher never opens and the mod registers nothing", async () => {
  const w = world();
  w.daemon.setFlag(false);
  await w.core.start();
  await w.settle();
  assert.equal(w.fake.dialogs.length, 0);
  assert.equal(w.registrations().length, 0);
});

test("Dispatch leads through kind, after work, description and summary, and creates exactly one task", async () => {
  const w = world();
  await w.core.start();
  await w.settle();
  // Start (Dispatch), Kind (first option), After work (first option), then the description is asked in the prompt box.
  assert.deepEqual(w.fake.dialogs.map((d) => d.header), ["Mission Control", "Kind", "After work"]);
  assert.deepEqual(w.fake.prompts, ["/mission-dispatch "]);
  assert.equal(w.state.filed.length, 0, "nothing is filed before the description");

  // The person types the description; the command takes it word for word, and the summary is the confirm.
  await runDispatchCommand(w.fake.host, w.session, "add retries to the webhook client");
  assert.deepEqual(w.fake.dialogs.map((d) => d.header), ["Mission Control", "Kind", "After work", "Confirm"]);
  assert.deepEqual(w.state.filed, ["start"]);
  assert.deepEqual(w.state.tasks, ["add retries to the webhook client"]);
  assert.match(w.fake.notices.at(-1)!, /^Started mc-new1: /);
});

test("Just chat creates nothing, fills nothing, and leaves the first prompt alone", async () => {
  const w = world({ answers: (q) => ({ kind: "pick", label: q.options.find((o) => o.label === "Just chat")?.label ?? q.options[0]!.label }) });
  await w.core.start();
  await w.settle();
  assert.deepEqual(w.fake.dialogs.map((d) => d.header), ["Mission Control"]);
  assert.equal(w.daemon.requests.filter((r) => r.pattern === "/dispatch/drafts").length, 0);
  assert.deepEqual(w.fake.prompts, []);
  assert.deepEqual(w.fake.modelWrites, []);
  assert.deepEqual(w.fake.notices, [], "no Cancelled line for a choice that means carry on");
  // The person's first prompt then goes the ordinary way: the core only retires the banner.
  w.core.promptSubmitted();
  assert.equal(w.fake.banners.at(-1), undefined);
  assert.deepEqual(w.fake.prompts, []);
});

test("dismissing the Start dialog is Just chat: nothing is sent, filed, filled or said", async () => {
  const w = world({ answers: () => ({ kind: "dismissed" }) });
  await w.core.start();
  await w.settle();
  assert.deepEqual(w.fake.dialogs.map((d) => d.header), ["Mission Control"]);
  assert.equal(w.daemon.requests.filter((r) => r.method === "POST" && r.pattern !== "/dispatch/sessions" && r.pattern !== "/dispatch/dispatch-options").length, 0);
  assert.deepEqual(w.state.filed, []);
  assert.equal(w.state.drafts.size, 0);
  assert.deepEqual(w.fake.prompts, []);
  assert.deepEqual(w.fake.notices, []);
  assert.deepEqual(w.fake.paneOpens.filter((o) => o.focus), [], "no focused pane either");
});

test("end to end: a fresh interactive session with a reachable daemon shows the three banner lines and the Start page, and Just chat leaves the first prompt unchanged", async () => {
  const w = world({ daemonVersion: MOD_VERSION, answers: () => ({ kind: "pick", label: "Just chat" }) });
  await w.core.start();
  await w.settle();
  const banner = w.fake.banners.find((lines) => lines !== undefined)!;
  assert.equal(banner.length, 3);
  assert.match(banner[0]!, /^◆ Mission Control {3}● Claude Code$/);
  assert.equal(banner[1], "Choose: Dispatch a Mission Control task, or Just chat");
  assert.match(banner[2]!, /waiting on you \| I will ask first$/);
  assert.equal(w.starts().length, 1);
  assert.equal(w.fake.dialogs[0]!.question, "What do you want to do?");
  assert.deepEqual(w.fake.hints, [], "a healthy start draws no reason line");
  assert.deepEqual([w.fake.prompts, w.fake.modelWrites, w.fake.notices], [[], [], []]);
  assert.equal(w.daemon.requests.filter((r) => r.pattern === "/dispatch/drafts").length, 0);
});

test("a launcher that throws logs to debug and the core draws one line pointing to /mission-dispatch", async () => {
  const debug: string[] = [];
  const w = world({ daemonVersion: MOD_VERSION });
  const failing = launcherStarter(
    () => ({ host: w.fake.host, session: w.session, gate: w.gate }),
    (error, session) => reportLauncherFailure(() => w.core.launcherFailed(), (text) => debug.push(text), error, session),
  );
  await w.core.start();
  await w.settle();
  w.fake.host.ask = async () => { throw new Error("the dialog host failed"); };
  failing({ offerLauncher: true });
  await w.settle();
  assert.equal(debug.length, 1);
  assert.match(debug[0]!, /the launcher threw: .*the dialog host failed/);
  assert.deepEqual(w.fake.hints, [bannerReasonLine("launcher-failed")]);
  assert.match(w.fake.hints[0]!, /\/mission-dispatch/);
  // A session that ended in the meantime says nothing to whichever session is current now.
  reportLauncherFailure(() => w.core.launcherFailed(), () => {}, new Error("late"), { live: () => false });
  assert.equal(w.fake.hints.length, 1);
});

test("one owner for the reason line: a daemon outage replaces a launcher failure's line and recovery does not bring it back", async () => {
  const w = world({ daemonVersion: MOD_VERSION });
  await w.core.start();
  await w.settle();
  w.core.launcherFailed();
  assert.deepEqual(w.fake.hints, [bannerReasonLine("launcher-failed")]);
  w.daemon.setDown(true);
  await w.core.tick();
  assert.equal(w.fake.hints.at(-1), bannerReasonLine("daemon-down"));
  w.daemon.setDown(false);
  await w.core.tick();
  assert.equal(w.fake.hints.at(-1), undefined);
  // A launcher failure reported while the daemon is unreachable is ignored: the connection's line is the one that matters.
  w.daemon.setDown(true);
  await w.core.tick();
  const outageLine = w.fake.hints.at(-1);
  w.core.launcherFailed();
  assert.equal(w.fake.hints.at(-1), outageLine);
  assert.equal(outageLine, bannerReasonLine("daemon-down"));
});

test("Just chat and Esc each settle the session: a later tick never asks again", async () => {
  for (const answer of [{ kind: "pick", label: "Just chat" }, { kind: "dismissed" }] as const) {
    const w = world({ answers: () => answer });
    await w.core.start();
    await w.settle();
    await w.core.tick();
    await w.core.tick();
    await w.settle();
    assert.equal(w.starts().length, 1, answer.kind);
  }
});

test("Back from the kinds list returns to the first screen with both options, and Just chat there leaves the chat alone", async () => {
  const script = [{ kind: "pick", label: "Dispatch a Mission Control task" }, { kind: "pick", label: "Back" }, { kind: "pick", label: "Just chat" }] as const;
  let at = 0;
  const w = world({ answers: () => script[at++] ?? { kind: "dismissed" } });
  await w.core.start();
  await w.settle();
  assert.deepEqual(w.fake.dialogs.map((d) => d.header), ["Mission Control", "Kind", "Mission Control"]);
  assert.deepEqual(w.fake.dialogs[2]!.options.map((o) => o.label), ["Dispatch a Mission Control task", "Just chat"]);
  assert.equal(w.daemon.requests.filter((r) => r.pattern === "/dispatch/drafts").length, 0);
  assert.deepEqual(w.fake.notices, []);
});

test("Check in on my tasks is reached inside Dispatch, opens the pane on Needs you and files nothing", async () => {
  const w = world({
    answers: (q) => ({ kind: "pick", label: (q.options.find((o) => o.label === "Check in on my tasks") ?? q.options.find((o) => o.label === "More...") ?? q.options[0]!).label }),
  });
  await w.core.start();
  await w.settle();
  assert.deepEqual(w.fake.dialogs[0]!.options.map((o) => o.label), ["Dispatch a Mission Control task", "Just chat"]);
  assert.deepEqual(w.fake.paneOpens.filter((o) => o.focus), [{ tab: "needs-you", focus: true }]);
  assert.equal(w.daemon.requests.filter((r) => r.pattern === "/dispatch/drafts").length, 0);
});
