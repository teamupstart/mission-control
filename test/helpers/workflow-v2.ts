import { randomUUID } from "node:crypto";
import { mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import type { DiscoveredSession } from "../../src/server/discovery/correlate.ts";
import type { TurnEnd } from "../../src/server/harness/types.ts";
import type { ResultRow } from "../../src/server/workflows-v2/store.ts";
import type { MemberOutcome, RoundContext, StageMember } from "../../src/server/workflows-v2/members/member.ts";
import type { WorkflowsV2, WorkflowsV2Options } from "../../src/server/workflows-v2/port.ts";
import type { CreateWorkflowBinding } from "../../src/shared/protocol.ts";
import type { ReviewItem } from "../../src/shared/types.ts";
import type { V2CardChoice } from "../../src/shared/workflow-v2/cards.ts";
import type {
  PersonaRepositoryAccess, WorkflowBindingDefaults, WorkflowCheckSlot, WorkflowCommandView, WorkflowDraftGraph,
} from "../../src/shared/workflow.ts";
import { tempDir } from "../temp-root.mjs";
import { seedGitRepo } from "./git-fixture.ts";
import { stagedGraph, type GraphMember } from "./workflow-v2-graph.ts";

// A V2 engine over a real database, Registry, inbox and Git repository. Only the judge, and what
// types into the session, are faked. Import this after the test has set its own MISSION_HOME.

/** A judge that waits until the test answers for it. */
export class FakeJudge implements StageMember {
  readonly kind = "judge" as const;
  /** Every call, in order, by the judge's name. */
  readonly asked: string[] = [];
  readonly rounds: RoundContext[] = [];
  cancelled = 0;
  private readonly waiting = new Map<string, { row: ResultRow; round: RoundContext }>();

  start(row: ResultRow, round: RoundContext): void {
    const name = round.run.members[row.nodeId]!.name;
    this.asked.push(name);
    this.rounds.push(round);
    this.waiting.set(name, { row, round });
  }
  check(row: ResultRow, round: RoundContext): void {
    if (row.state === "running" && ![...this.waiting.values()].some((call) => call.row.id === row.id)) this.start(row, round);
  }
  async cancel(row: ResultRow): Promise<void> {
    this.cancelled += 1;
    for (const [name, call] of this.waiting) if (call.row.id === row.id) this.waiting.delete(name);
  }
  get open(): string[] { return [...this.waiting.keys()]; }
  answer(name: string, outcome: MemberOutcome): void {
    const call = this.waiting.get(name);
    if (!call) throw new Error(`${name} isn't being asked`);
    this.waiting.delete(name);
    call.round.settle(call.row, outcome);
  }
  pass(...names: string[]): void {
    for (const name of names) this.answer(name, { is: "passed", summary: `${name} is happy.` });
  }
  fail(...names: string[]): void {
    for (const name of names) {
      this.answer(name, { is: "failed", summary: `${name} wants a change.`, findings: [{ title: `Fix ${name}`, detail: `${name} says why.`, path: "app.txt", line: 1 }] });
    }
  }
}

export interface V2FixtureOptions {
  /** The judges, stage by stage. */
  stages?: GraphMember[][];
  defaults?: Partial<WorkflowBindingDefaults>;
  repositoryAccess?: PersonaRepositoryAccess;
  /** Repair rounds for the binding, 0 included, which the Library doesn't offer. */
  repairRounds?: number;
  /** The clock only moves when the test moves it. */
  frozen?: boolean;
  parts?: WorkflowsV2Options["parts"];
  /** How many Commands run at once. */
  atOnce?: number;
  /** Mission Control runs the session itself, so it can go on in a terminal. */
  embedded?: boolean;
  /** Go on with the database, session and repository of a daemon that was another process. */
  resume?: { id: string; repo: string };
  /** Use the real judge, with whatever `parts` leaves out. */
  realJudge?: (deps: { store: WorkflowsV2["run"]["store"]; files: WorkflowsV2["files"] }) => StageMember;
}

let last: { stop: () => Promise<void> } | null = null;

/** Everything in the process reads one clock, which tests move ahead: V2, the Registry and the inbox. */
const realNow = Date.now;
const clock = { ahead: 0, frozenAt: null as number | null };
Date.now = () => (clock.frozenAt ?? realNow()) + clock.ahead;

/** One at a time: the engine looks after everything in the database, so the one before goes first. */
export async function createV2Fixture(options: V2FixtureOptions = {}) {
  await last?.stop();
  const { WORKFLOWS_V2_FLAG_ID } = await import("../../src/shared/feature-flag-registry.ts");
  const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
  const { openDb } = await import("../../src/server/db.ts");
  const { Registry, noteKeyFor } = await import("../../src/server/registry.ts");
  const { ReviewManager } = await import("../../src/server/reviews.ts");
  const { createReviewScheduler } = await import("../../src/server/llm/review-scheduler.ts");
  const { patchWorkflowPolicy } = await import("../../src/server/workflows/config.ts");
  const { createCheckScheduler } = await import("../../src/server/workflows/checks.ts");
  const { WorkflowCommandManager } = await import("../../src/server/workflows/commands.ts");
  const { createWorkflowLibraryStore } = await import("../../src/server/workflow-engines/catalog.ts");
  const { createReviewResolver } = await import("../../src/server/resolve-review.ts");
  const { submitWork } = await import("../../src/server/workflows-v2/submit.ts");
  const { WorkflowsV2: Engine } = await import("../../src/server/workflows-v2/port.ts");

  applyFeatureFlagIntent({ kind: "flag", id: WORKFLOWS_V2_FLAG_ID, enabled: true });
  const id = options.resume?.id ?? randomUUID().slice(0, 8);
  const repo = options.resume?.repo ?? join(realpathSync(tempDir("workflow-v2-repo-")), "app");
  if (!options.resume) {
    for (const table of ["events", "messages", "evidence", "results", "rounds", "runs", "bindings"]) openDb().exec(`DELETE FROM workflow2_${table}`);
    openDb().exec("DELETE FROM workflow_commands; DELETE FROM workflow_command_overrides;");
    mkdirSync(repo);
    seedGitRepo(repo, { files: { "app.txt": "one\n" }, message: "base", branch: "main" });
  }
  patchWorkflowPolicy({ liveEnabled: true, checksEnabled: true, repoAllowlist: [repo] });

  const registry = new Registry();
  const reviews = new ReviewManager(registry);
  const workflows = createWorkflowLibraryStore();
  const library = new WorkflowCommandManager(registry, workflows);
  /** What the Library wouldn't let anyone save, such as a time limit of a second. */
  const tweaks = new Map<WorkflowCheckSlot, Partial<WorkflowCommandView>>();
  const commands = {
    get: (slot: string) => {
      const view = library.get(slot);
      return view && { ...view, ...tweaks.get(slot as WorkflowCheckSlot) };
    },
  };
  const discovered = (over: Partial<DiscoveredSession> = {}): DiscoveredSession => ({
    syntheticId: `s-${id}`, agent: "claude", name: `work-${id}`, nameSource: "process", cwd: repo, gitBranch: "main",
    gitRoot: repo, repoRoot: repo, pid: 4_000, tty: `ttys-${id}`, terminals: [], startedAt: 1, agentSessionId: `native-${id}`, ...over,
  } as DiscoveredSession);
  if (options.embedded) {
    registry.registerSdkSession({ id: `sdk:${id}`, agent: "claude", name: `work-${id}`, cwd: repo });
    registry.applyDriverEvent(`sdk:${id}`, { kind: "bound", agentSessionId: `native-${id}`, transcriptPath: null, modelId: null, pid: null });
  } else registry.applyDiscovery([discovered()]);
  const session = registry.getSession(options.embedded ? `sdk:${id}` : `s-${id}`)!;

  const publish = (stages: GraphMember[][], name = `Reviews ${id}`) => {
    const workflowId = `w-${randomUUID()}`;
    const versionId = `v-${randomUUID()}`;
    const plain = stagedGraph(stages);
    const graph = {
      edges: plain.edges,
      nodes: plain.nodes.map((node) => ({
        ...node, position: { x: 0, y: 0 },
        ...(node.kind === "session_action" ? {
          action: {
            sourceSessionActionId: "a-1", sourceRevision: 1, name: node.id, description: "", promptMarkdown: "Open it.", requiredSkillId: null,
            completion: { kind: "session_turn" }, ...(node as { action?: object }).action,
          },
        } : {}),
        ...(node.kind === "end" ? { outcome: "Complete" } : {}),
        ...(node.kind === "persona" ? {
          persona: {
            sourcePersonaId: `p-${node.id}`, sourceRevision: 1, name: node.id, description: "", guidanceMarkdown: `Guidance of ${node.id}.`,
            runner: null, model: null, ...(options.repositoryAccess ? { repositoryAccess: options.repositoryAccess } : {}),
          },
        } : {}),
      })) as unknown as WorkflowDraftGraph["nodes"],
    };
    const defaults = JSON.stringify({ triggerMode: "foreman_complete", deliveryMode: "live", maxRepairRounds: 3, ...options.defaults });
    openDb().prepare(
      `INSERT INTO workflow_definitions (id, engine, copied_from, name, normalized_name, description, draft_graph_json,
         completion_policy_json, binding_defaults_json, draft_revision, current_version_id, archived_at, created_at, updated_at)
       VALUES (?, 'v2', NULL, ?, ?, '', ?, '{"kind":"none"}', ?, 1, ?, NULL, 1, 1)`,
    ).run(workflowId, name, workflowId, JSON.stringify({ nodes: graph.nodes.filter((node) => node.kind !== "persona" && node.kind !== "session_action"), edges: [] }), defaults, versionId);
    openDb().prepare(
      `INSERT INTO workflow_versions (id, workflow_id, version, source_draft_revision, graph_json, completion_policy_json, binding_defaults_json, published_at)
       VALUES (?, ?, 1, 1, ?, '{"kind":"none"}', ?, 1)`,
    ).run(versionId, workflowId, JSON.stringify(graph), defaults);
    return { workflowId, versionId };
  };
  const workflow = publish(options.stages ?? [["Ann", "Bob"]]);

  const typed: string[] = [];
  /** The same with who got it, and whether the terminal said that it arrived. */
  const log: Array<{ sessionId: string; text: string; ok: boolean }> = [];
  const terminal = {
    /** What the next attempt to type answers with. */
    answer: { ok: true } as { ok: boolean; pasted?: boolean; error?: string },
    /** What happens just before the next attempt reaches the terminal. */
    before: null as (() => void) | null,
    /** The next attempt never answers, as when the daemon is gone before it does. */
    hangs: false,
    log,
  };
  const inject = (async (to: { id: string }, text: string, _options: unknown, guard?: (phase: string, receipt?: object) => string | null) => {
    terminal.before?.();
    terminal.before = null;
    const refused = guard?.("preflight") ?? guard?.("write", {}) ?? null;
    if (refused) return { ok: false, pasted: false, submitVerified: false, error: refused };
    if (terminal.answer.pasted !== false || terminal.hangs) {
      typed.push(text);
      log.push({ sessionId: to.id, text, ok: terminal.answer.ok && !terminal.hangs });
    }
    if (terminal.hangs) return new Promise(() => {});
    return { submitVerified: terminal.answer.ok, ...terminal.answer };
  }) as unknown as WorkflowsV2Options["inject"];

  let judges = new FakeJudge();
  clock.ahead = 0;
  clock.frozenAt = options.frozen ? realNow() : null;
  /** What the session's transcript says, which this terminal session doesn't have. */
  const said = {
    end: { failure: null, stopped: false, at: 1 } as TurnEnd | "unseen" | null,
    reply: "The last thing the session said." as string | null,
  };
  const start = (): WorkflowsV2 => {
    judges = new FakeJudge();
    const engine: WorkflowsV2 = new Engine({
      registry, reviews, workflows, schedule: createReviewScheduler(), inject, commands,
      scheduleCommand: createCheckScheduler(options.atOnce ?? 4),
      parts: {
        members: { judge: judges }, ...options.parts,
        tend: { turnEnd: () => said.end, lastReply: () => said.reply, blockedUntil: () => null, ...options.parts?.tend },
      },
    });
    if (options.realJudge) engine.run.deps.members.judge = options.realJudge({ store: engine.run.store, files: engine.files });
    engine.start();
    return engine;
  };
  let v2 = start();

  const resolve = createReviewResolver(registry, reviews, null, () => null, null, (...answer) => v2.run.resolveCard(...answer));
  /** The session, or the one its conversation goes on in. */
  const live = () => {
    const first = registry.getSession(session.id);
    return first && first.state !== "exited" ? first
      : registry.sessionList().find((other) => other.agentSessionId === `native-${id}` && other.state !== "exited") ?? first!;
  };
  const hook = (event: string, prompt?: string): void => {
    if (live()?.runtime === "sdk") {
      if (event === "Stop") registry.applyDriverEvent(live().id, { kind: "turn_done", usage: null });
      return registry.applyDriverEvent(live().id, { kind: "state", state: event === "Stop" ? "idle" : "working", activity: null });
    }
    const pane = live()?.terminals.find((terminal) => terminal.kind === "multiplexer")?.paneId;
    registry.applyHook({
      agent: "claude", event, sessionId: `native-${id}`, cwd: repo, transcriptPath: null, env: pane ? { tmuxPane: pane } : {},
      ...(prompt === undefined ? {} : { prompt }),
    } as Parameters<typeof registry.applyHook>[0]);
  };
  hook("Stop");

  const command = () => v2.run.deps.members.command as unknown as { settled(): Promise<void> };
  const fixture = {
    id,
    library,
    /** Set what a slot runs, with whatever else the Library has for it. */
    setCommand: (slot: WorkflowCheckSlot, argv: string[] | null, over: Partial<WorkflowCommandView> = {}) => {
      const view = library.get(slot)!;
      const { defaultCommand, overrides, maxRuns, onUnavailable, onBudgetExhausted, inspectorSeverity, ...rest } = { ...view, defaultCommand: argv, ...over };
      const saved = library.replace(slot, {
        expectedRevision: view.revision, defaultCommand, overrides, maxRuns, onUnavailable, onBudgetExhausted, inspectorSeverity, timeoutMs: null,
      });
      if (!saved.ok) throw new Error(saved.reason);
      tweaks.set(slot, over.timeoutMs === undefined ? {} : { timeoutMs: rest.timeoutMs });
    },
    /** Every Command that is running has ended, and so has what followed from it. */
    commandsDone: async () => {
      for (let quiet = 0; quiet < 2; quiet += 1) {
        await command().settled();
        await v2.run.settled();
        if (v2.run.store.openRuns().some((run) => v2.run.store.resultsOf(run.id).some((row) => row.kind === "command" && row.state === "running"))) quiet = -1;
      }
    },
    /** One member's newest row. */
    row: (nodeId: string): ResultRow => v2.run.store.resultsOf(v2.run.store.allRuns()[0]!.id).filter((row) => row.nodeId === nodeId).at(-1)!,
    registry, reviews, workflows, workflow, publish, repo, said, hook, typed, terminal, discovered, noteKey: noteKeyFor(session), session: live,
    get v2() { return v2; },
    get judges() { return judges; },
    get store() { return v2.run.store; },
    bind: (over: Partial<CreateWorkflowBinding> = {}) => {
      const made = v2.bind({ sessionId: session.id, workflowVersionId: workflow.versionId, ...over } as CreateWorkflowBinding);
      if (!made.ok) throw new Error(made.message);
      if (options.repairRounds !== undefined) v2.run.store.bindings.update(made.value.id, { maxRepairRounds: options.repairRounds });
      return made.value;
    },
    submit: async (summary = "Done.", evidence?: Parameters<typeof submitWork>[2]["evidence"]) => {
      const reply = await submitWork(v2.run, live(), { summary, ...(evidence ? { evidence } : {}) }, () => "Not bound.");
      await v2.run.settled();
      return reply;
    },
    run: () => v2.run.store.allRuns()[0]!,
    /** Let time pass, then do what the timers do. */
    pass: async (ms = 60_000) => {
      clock.ahead += ms;
      v2.run.sweep();
      await v2.run.settled();
    },
    settled: () => v2.run.settled(),
    /** Only move the clock. */
    later: (ms: number) => { clock.ahead += ms; },
    /** The open card, as the inbox has it. */
    card: (): ReviewItem | null => {
      const reviewId = v2.run.store.allRuns()[0]?.cardReviewId;
      return reviewId ? registry.getReview(reviewId) ?? null : null;
    },
    /** Answer the open card as the dashboard does. */
    answer: (choice: V2CardChoice, note?: string, by: "human" | "foreman" = "human") => fixture.answerCard(fixture.card()!.id, choice, note, by),
    answerCard: (reviewId: string, choice: V2CardChoice, note?: string, by: "human" | "foreman" = "human") => resolve(reviewId, {
      action: "answer", by, response: null, selections: [{ decisionId: "workflow-v2", selected: [choice], other: note ?? null }],
    }, by),
    choose: async (choice: V2CardChoice, note?: string) => {
      const result = fixture.answer(choice, note);
      if (result.kind !== "committed") throw new Error(result.error);
      await v2.run.settled();
    },
    /** The daemon goes away without a word, and another one opens the same database. */
    restart: async (gracefully = false) => {
      if (gracefully) await v2.stop();
      else for (const stop of (v2 as unknown as { stopWatching: Array<() => void> }).stopWatching.splice(0)) stop();
      const { forgetInjections } = await import("../../src/server/injections.ts");
      forgetInjections();
      v2 = start();
      await v2.run.settled();
    },
    stop: () => v2.stop(),
  };
  last = fixture;
  return fixture;
}

export type V2Fixture = Awaited<ReturnType<typeof createV2Fixture>>;
