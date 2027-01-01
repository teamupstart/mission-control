import { sessionIntentMatches } from "@shared/goal.ts";
import type { SessionIntentRun } from "@shared/intent.ts";
import { samePlanPublicationContext, type PlanPublicationContext } from "@shared/plan-publication.ts";
import type { WorkflowGateStanding } from "@shared/shipping.ts";
import type { Session, SessionGoal, Task } from "@shared/types.ts";
import { v2RunIsOpen } from "@shared/workflow-v2/lists.ts";
import {
  liveDeliveryLaunchBlock, workflowEngineOf, workflowHasPendingPullRequestAction, type WorkflowCompletionClaim, type WorkflowCompletionClaimResult, type WorkflowLaunchBlock,
  type WorkflowRunRepeatOffender, type WorkflowRunSummary,
} from "@shared/workflow.ts";
import { getInspectorPr } from "../db.ts";
import { parsePrUrl } from "../inspector/github.ts";
import type { ReviewScheduler } from "../llm/review-scheduler.ts";
import { noteKeyFor, type Registry } from "../registry.ts";
import type { ReviewManager } from "../reviews.ts";
import {
  IntentProposalOpenError, type DeliveredPromptRef, type EnsembleExternalWorkflowPort, type WorkflowEnginePort, type WorkflowFacts, type WorkflowLaunchTarget, type WorkflowMovePort,
  type WorkflowOwnership, type WorkflowPullRequestPort, type WorkflowRunRows, type WorkflowRuntimeMutation,
} from "../workflow-engines/port.ts";
import { BOUND_ELSEWHERE, V2Bindings } from "./bindings.ts";
import { cleanUp } from "./cleanup.ts";
import { commandOutput, configurableRun } from "./command-tools.ts";
import { createCopies } from "./copy.ts";
import { V2Engine, type EngineDeps } from "./engine.ts";
import { createEnsembleHandoff } from "./ensembles.ts";
import { V2Evidence } from "./evidence.ts";
import { V2Files } from "./files.ts";
import { createAdoption } from "./adopt.ts";
import { launchInstructions } from "./instructions.ts";
import { WorkflowImageEvidenceError, getWorkflowPolicy, type CheckScheduler, type WorkflowCommandManager, type WorkflowLibrary, type WorkflowRunFilter } from "./library.ts";
import { createCodeRabbit, type CodeRabbitDeps } from "./members/coderabbit.ts";
import { createCommand } from "./members/command.ts";
import { createJudge } from "./members/judge.ts";
import { createLocalInspector, type LocalInspectorDeps } from "./members/local-inspector.ts";
import { V2Step, type StepParts } from "./members/step.ts";
import type { Inject } from "./messages.ts";
import { isLocalPlanTask, localPlanStore, savedPlanTexts } from "./plans.ts";
import { V2Processes } from "./processes.ts";
import { createPullRequestWriting } from "./pull-request-writing.ts";
import { createPullRequestLook } from "./pull-requests.ts";
import { createRequestReader } from "./request.ts";
import { ReviewCheckouts } from "./review-checkouts.ts";
import { v2Rows } from "./rows.ts";
import { shipReview } from "./ship.ts";
import { V2Store, type BindingRow, type RunRow } from "./store.ts";
import { V2_TIMES } from "./times.ts";
import { bindingState } from "./view.ts";

// V2 behind the router both engines share (phased-plan.md, section 5.1). What isn't built yet
// answers with its line in `doors.ts`.

export interface WorkflowsV2Options {
  registry: Registry;
  reviews: Pick<ReviewManager, "create" | "closeSuperseded" | "moveCard">;
  workflows: WorkflowLibrary;
  schedule: ReviewScheduler;
  /** How many Commands may run at once, for both engines together. */
  scheduleCommand: CheckScheduler;
  /** The Library's Commands. */
  commands: Pick<WorkflowCommandManager, "get">;
  inject: Inject;
  canBindSession?: (sessionId: string) => string | null | undefined;
  /** Runs the skills chosen for after the work, once there is work. */
  afterWorkSkills?: { prompt(sessionId: string): unknown };
  /** The **Track CI failures** setting. */
  followCi?: () => boolean;
  /** Tests put their own judge, copies, clock or store here. */
  parts?: Partial<Pick<EngineDeps, "store" | "files" | "takeCopy" | "readRequest" | "members" | "now" | "skipPassedJudges" | "tend" | "leftovers">>
    & { checkouts?: ReviewCheckouts; codeRabbit?: Partial<CodeRabbitDeps>; inspector?: Partial<LocalInspectorDeps>; steps?: Partial<StepParts> };
}

export class WorkflowsV2 implements WorkflowEnginePort {
  readonly engine = "v2" as const;
  readonly run: V2Engine;
  readonly bound: V2Bindings;
  readonly files: V2Files;
  readonly processes: V2Processes;
  private readonly checkouts: ReviewCheckouts;
  readonly move: WorkflowMovePort;
  readonly pullRequests: WorkflowPullRequestPort;
  readonly externalHandoff: EnsembleExternalWorkflowPort;
  private readonly registry: Registry;
  private readonly workflows: WorkflowLibrary;
  private stopWatching: Array<() => void> = [];

  constructor(options: WorkflowsV2Options) {
    const { registry, workflows, parts = {} } = options;
    this.registry = registry;
    this.workflows = workflows;
    const store = parts.store ?? new V2Store();
    this.files = parts.files ?? new V2Files();
    const evidence = new V2Evidence(store, this.files, parts.now);
    this.processes = new V2Processes(store);
    this.checkouts = parts.checkouts ?? new ReviewCheckouts();
    const shared = { store, files: this.files, processes: this.processes, checkouts: this.checkouts, schedule: options.schedule, now: parts.now };
    this.run = new V2Engine({
      registry, reviews: options.reviews, store, workflows, evidence, files: this.files, inject: options.inject,
      takeCopy: parts.takeCopy ?? createCopies({ registry, files: this.files }),
      readRequest: parts.readRequest ?? createRequestReader(registry),
      savedPlans: (task) => savedPlanTexts(registry, task),
      members: {
        judge: createJudge({ ...shared, evidence }),
        command: createCommand({
          ...shared, schedule: options.scheduleCommand, command: (slot) => options.commands.get(slot),
          codeRabbit: createCodeRabbit({ ...shared, ...parts.codeRabbit }), inspector: createLocalInspector({ ...shared, ...parts.inspector }),
        }),
        ...parts.members,
      },
      now: parts.now,
      skipPassedJudges: parts.skipPassedJudges,
      tend: parts.tend,
      leftovers: parts.leftovers,
      workSubmitted: (sessionId) => { options.afterWorkSkills?.prompt(sessionId); },
    });
    const steps = new V2Step(this.run, {
      look: createPullRequestLook(), followCi: options.followCi, adopt: createAdoption(registry), ...parts.steps,
    });
    this.run.deps.steps = steps;
    this.run.deps.members.step ??= steps;
    this.bound = new V2Bindings({ engine: this.run, canBindSession: options.canBindSession });
    this.run.publishBinding = (bindingId) => this.bound.publish(bindingId);
    this.pullRequests = createPullRequestWriting(this.run);
    this.externalHandoff = createEnsembleHandoff({ engine: this.run, bound: this.bound, workflows });
    this.move = {
      pinned: (noteKey) => this.bound.pinned(noteKey),
      unchanged: (noteKey, pinned) => this.bound.unchanged(noteKey, pinned),
      messageInFlight: (noteKey) => {
        const binding = this.store.activeBindingFor(noteKey);
        return binding !== null && this.run.messages.typingInto(binding.id);
      },
      beforeMove: async (noteKey) => {
        const binding = this.store.activeBindingFor(noteKey);
        if (binding) this.run.interrupted(binding.id);
      },
      move: (from, to, pinned) => this.bound.moved(from, to, pinned),
      // Nothing to undo. The run waits for the next session, as it does for any session that goes.
      abandon: () => {},
    };
  }

  private get store(): V2Store { return this.run.store; }

  setOtherEngineOwnershipCheck(check: (noteKey: string) => boolean): void {
    this.bound.ownedElsewhere = check;
  }

  // ---- starting and stopping ----

  start(): void {
    if (this.stopWatching.length > 0) return;
    const { registry, store } = this;
    this.run.messages.recover();
    // Whatever a daemon that died left running, also for runs that are over.
    this.processes.endLeftovers();
    void this.checkouts.sweep(store, this.processes).catch((error: unknown) => {
      console.error("workflows v2: old review checkouts could not be removed", error);
    });
    registry.initializeWorkflowRuns("v2", store.allRuns().map((run) => this.run.summary(run)));
    registry.initializeWorkflowBindings("v2", this.bindingSummaries());
    registry.registerWorkflowReset("v2", (noteKey) => this.bound.reset(noteKey), (noteKey) => this.resetBlocker(noteKey));
    this.stopWatching.push(registry.subscribe((event) => {
      switch (event.type) {
        case "session_upsert": {
          this.bound.follow(event.session);
          const task = registry.taskForSession(event.session.id, event.session.cwd);
          return task && this.bound.launched(task);
        }
        case "session_remove": return this.bound.left(event.id);
        case "task_upsert":
          this.bound.taskEnded(event.task);
          this.bound.taskMoved(event.task);
          return this.bound.launched(event.task);
        // A move that ended leaves the task's workflow free to be bound again, and a conversation
        // that came back by itself free to be followed.
        case "session_transfers":
          if (!event.changed) return;
          for (const session of registry.sessionList()) this.bound.follow(session);
          for (const task of registry.listTasks()) this.bound.launched(task);
          return;
        case "task_remove": return this.bound.taskEnded({ id: event.id, status: "cancelled" });
        default:
      }
    }));
    this.stopWatching.push(registry.onDriverTurnDone(({ sessionId, failure }) => this.run.tend.turnDone(sessionId, failure)));
    this.stopWatching.push(registry.onTurnStopped((sessionId) => this.run.tend.turnStopped(sessionId)));
    // Nothing is judged, typed or ended before the sessions are known again.
    this.stopWatching.push(registry.onSessionsObserved(() => {
      this.bound.reconcile();
      this.run.sweep();
      this.every(V2_TIMES.sweep(), () => this.run.sweep());
      this.every(V2_TIMES.cleanup(), () => {
        void cleanUp(this.run, this.files).catch((error: unknown) => console.error("workflows v2: cleanup failed", error));
      });
    }));
  }

  private every(ms: number, work: () => void): void {
    const timer = setInterval(work, ms);
    timer.unref();
    this.stopWatching.push(() => clearInterval(timer));
  }

  async stop(): Promise<void> {
    for (const stop of this.stopWatching.splice(0)) stop();
    await this.run.stop();
    await this.processes.stop();
  }

  hasInFlightWork(): boolean {
    return this.run.busy();
  }

  /** A stored file this run's page may show: a diff, a Command's output, or something attached to it. */
  fileOf(runId: string, key: string): { data: Buffer; mime: string } | null {
    const details = this.run.details(runId);
    if (!details) return null;
    const item = details.evidence.find((row) => row.fileKey === key);
    const diff = details.rounds.some((round) => round.copies.some((copy) => copy.diffKey === key));
    const output = details.rounds.some((round) => round.results.some((result) => result.outputKey === key));
    const data = item || diff || output ? this.files.read(key) : null;
    return data && { data, mime: item?.mime ?? "text/plain" };
  }

  runDetails(runId: string) { return this.run.details(runId); }

  runRows(runId: string): WorkflowRunRows {
    const details = this.run.details(runId);
    return details ? v2Rows(details) : { reviewers: [], checks: [] };
  }

  runReplaced(runId: string): boolean {
    return this.store.runs.get(runId)?.endedReason === BOUND_ELSEWHERE;
  }

  /** For `list_workflow_runs`. */
  matching({ status, workflowId, session, noteKey }: WorkflowRunFilter): WorkflowRunSummary[] {
    return this.runs()
      .filter((run) => (!status || run.status === status) && (!workflowId || run.workflowId === workflowId)
        && (!session || run.sessionId === session || run.noteKey === session) && (!noteKey || run.noteKey === noteKey))
      .sort((a, b) => b.updatedAt - a.updatedAt || (a.id < b.id ? 1 : -1));
  }

  /** For `trigger_workflow_action`: whose run, binding or session it names, if that is here. */
  ownerOf({ runId, bindingId, sessionId }: { runId?: string; bindingId?: string; sessionId?: string }): string | null {
    if (runId) return this.noteKeyOf(runId);
    if (bindingId) return this.store.bindings.get(bindingId)?.noteKey ?? null;
    const session = sessionId ? this.registry.getSession(sessionId) : undefined;
    return (session && this.store.activeBindingFor(noteKeyFor(session))?.noteKey) ?? null;
  }

  /** A run as its session reads it: where it stands, and its findings without anything cut. */
  readForSession(runId: string): { noteKey: string; run: object } | null {
    const details = this.run.details(runId);
    const binding = details && this.store.bindings.get(details.binding.id);
    if (!details || !binding) return null;
    const { summary, state, result, sentence, notes, evidence, card } = details;
    return {
      noteKey: binding.noteKey,
      run: {
        engine: "v2", runId, workflow: summary.workflowName, round: details.rounds[0]?.round ?? null, state, result, sentence, notes,
        findings: this.run.findingsText(runId),
        // `attemptId` and `artifactId` are what `read_workflow_command_output` asks for.
        commands: details.rounds.flatMap((round) => round.results.filter((result) => result.kind === "command").map((result) => ({
          name: result.name, round: round.round, state: result.state, outcome: result.outcome, exitCode: result.exitCode,
          summary: result.summary ?? result.note, attemptId: result.id, artifactId: result.outputKey,
        }))),
        evidence: evidence.map((item) => ({ item: item.label, caption: item.caption, dropped: item.dropped })),
        waitingForOperator: card !== null,
      },
    };
  }

  /** For `read_workflow_command_output`. The page is null when nothing is kept under these ids. */
  commandOutput(input: Parameters<typeof commandOutput>[2]) {
    const noteKey = this.noteKeyOf(input.runId);
    return noteKey === null ? null : { noteKey, page: commandOutput(this.run, this.files, input) };
  }

  /** For `configure_workflow_command`. */
  configurable(runId: string) {
    const noteKey = this.noteKeyOf(runId);
    const target = configurableRun(this.run, runId);
    return noteKey === null || !target ? null : { noteKey, target };
  }

  /** A Command of this run was set, so its page has something new to show. */
  configured(runId: string): void {
    this.store.runs.update(runId, { updatedAt: this.run.now() });
    this.run.publish(runId);
  }

  private noteKeyOf(runId: string): string | null {
    const run = this.store.runs.get(runId);
    return (run && this.store.bindings.get(run.bindingId)?.noteKey) ?? null;
  }

  // ---- by workflow ----

  facts(workflowId: string): WorkflowFacts | null {
    const workflow = this.workflows.getWorkflow(workflowId);
    if (!workflow || workflowEngineOf(workflow) !== "v2") return null;
    const version = workflow.currentVersionId ? this.workflows.getWorkflowVersionById(workflow.currentVersionId) : null;
    return {
      engine: "v2",
      name: workflow.name,
      versionId: workflow.currentVersionId,
      archived: workflow.archivedAt !== null,
      // Evidence comes with `submit_work`, so the tool V1's evidence needs isn't offered.
      acceptsEvidence: false,
      opensPullRequest: version !== null && workflowHasPendingPullRequestAction(version.graph),
      needsLiveDelivery: version?.bindingDefaults.deliveryMode === "live",
    };
  }

  /** The session submits by itself, so unlike V1 a launch needs neither Foreman nor its Complete signal. */
  launchBlock(workflowId: string, launch?: WorkflowLaunchTarget): WorkflowLaunchBlock | null {
    const facts = this.facts(workflowId);
    if (!facts?.versionId) return { message: "Choose a workflow with a published version" };
    if (facts.archived) return { message: "The selected workflow is archived" };
    return launch?.repoRoot && facts.needsLiveDelivery ? liveDeliveryLaunchBlock(getWorkflowPolicy(), launch.repoRoot, launch.repoRoot) : null;
  }

  launchInstructions(workflowId: string, localPlan = false): string | null {
    const versionId = this.facts(workflowId)?.versionId;
    if (!versionId) return null;
    const { version, name } = this.run.named(versionId);
    return launchInstructions(name, version, localPlan);
  }

  // ---- by binding ----

  bind(input: Parameters<WorkflowEnginePort["bind"]>[0]) { return this.bound.create(input); }
  updateBinding(id: string, input: Parameters<WorkflowEnginePort["updateBinding"]>[1]) { return this.bound.update(id, input); }
  unbind(id: string) { return this.bound.remove(id); }
  bindings() { return this.store.activeBindings().map((binding) => this.bound.wire(binding)); }

  bindingSummaries() {
    return this.store.activeBindings().map((binding) => this.bound.summary(binding));
  }

  checkout(bindingId: string): string | null {
    const binding = this.store.bindings.get(bindingId);
    return binding && (this.run.sessionOf(binding)?.cwd ?? binding.sessionCwd);
  }

  // ---- by conversation ----

  private stateOf(binding: BindingRow): "active" | "paused" {
    return bindingState(binding, this.store.latestRunOf(binding.id)) === "active" ? "active" : "paused";
  }

  ownership(noteKey: string): WorkflowOwnership | null {
    const binding = this.store.activeBindingFor(noteKey);
    if (!binding) return null;
    const { version } = this.run.named(binding.workflowVersionId);
    return {
      engine: "v2",
      bindingId: binding.id,
      workflowId: version?.workflowId ?? binding.workflowVersionId,
      workflowVersionId: binding.workflowVersionId,
      triggerMode: binding.triggerMode,
      state: this.stateOf(binding),
      acceptsEvidence: false,
      ownSkillIds: (version?.graph.nodes ?? []).flatMap((node) =>
        node.kind === "session_action" && node.action.requiredSkillId ? [node.action.requiredSkillId] : []),
    };
  }

  planOwner(of: { sessionId: string } | { taskId: string }): PlanPublicationContext {
    if ("taskId" in of) {
      const task = this.registry.getTask(of.taskId);
      const episode = this.registry.workEpisodeForTask(of.taskId);
      if (!task || !episode || task.sessionId !== episode.sessionId) {
        return { owner: "unavailable", reason: "The planning task's work episode is unavailable" };
      }
      return this.planOwnerFor(episode.agentSessionId || episode.sessionId, task);
    }
    const session = this.registry.getSession(of.sessionId);
    if (!session || session.state === "exited") return { owner: "unavailable", reason: "The planning session is not live" };
    return this.planOwnerFor(noteKeyFor(session), this.registry.taskForSession(session.id, session.cwd));
  }

  private planOwnerFor(noteKey: string, task: Task | null | undefined): PlanPublicationContext {
    const owner = this.ownership(noteKey);
    // A local plan is published for the run that reviewed it, so that run's workflow still owns it afterwards.
    if (owner && (owner.state === "active" || isLocalPlanTask(task))) {
      return {
        owner: "workflow", engine: "v2", bindingId: owner.bindingId, workflowVersionId: owner.workflowVersionId, triggerMode: owner.triggerMode,
      };
    }
    if (task?.workflowId && !this.everBound(noteKey)) {
      return { owner: "unavailable", reason: "The task selected a workflow but its binding has not been established" };
    }
    return { owner: "skill" };
  }

  shipReview(session: Session, requestId: string) { return shipReview(this.run, this.bound, session, requestId); }

  localPlanStore() {
    return localPlanStore(this.run, (bindingId) => this.bound.wire(this.store.bindings.get(bindingId)!));
  }

  private everBound(noteKey: string): boolean {
    return this.store.bindings.first("note_key = ?", noteKey) !== null;
  }

  assignmentBlock(workflowId: string | null, session: Session): string | null {
    const owner = this.ownership(noteKeyFor(session));
    if (!owner || owner.state !== "active") return null;
    if (owner.workflowId === workflowId && owner.triggerMode === "foreman_complete") return null;
    return "This conversation already has a different active Workflow binding";
  }

  /**
   * Foreman doesn't start V2's reviews: the session submits. A Foreman that asks anyway hears that
   * the work is already claimed, so it neither starts a review nor opens a pull request.
   */
  async claimCompletion(sessionId: string, claim: WorkflowCompletionClaim): Promise<WorkflowCompletionClaimResult> {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") throw new Error("The completion target session is not live");
    const noteKey = noteKeyFor(session);
    const card = this.registry.openIntentProposal(noteKey);
    if (card) throw new IntentProposalOpenError(card.reviewId);
    if ((claim.completionKind === "prompted" && !claim.expectedIntent)
      || (claim.expectedIntent && !sessionIntentMatches(this.registry.getGoal(session.id), claim.expectedIntent))) {
      throw new Error("Foreman completion intent is no longer current");
    }
    if (claim.expectedPlanPublication && !samePlanPublicationContext(claim.expectedPlanPublication, this.planOwner({ sessionId }))) {
      throw new Error("Foreman plan publication ownership is no longer current");
    }
    const binding = this.store.activeBindingFor(noteKey);
    if (!binding || this.stateOf(binding) !== "active") {
      return { claimed: false, reason: binding || this.everBound(noteKey) ? "no_binding" : "manual_trigger" };
    }
    if (claim.completionKind === "prompted" && claim.expectedWorkCycle && claim.expectedIntent) {
      this.registry.consumePromptedGeneration(session.id, {
        logicalKey: claim.expectedWorkCycle.logicalKey,
        generation: claim.expectedWorkCycle.generation,
        expectedIntent: claim.expectedIntent,
        ask: false,
        directHandoff: null,
        decision: { outcome: "workflow_claimed", summary: claim.summary, gaps: [] },
      });
    }
    return { claimed: true, runId: this.store.latestRunOf(binding.id)?.id ?? binding.id, submissionId: null, state: "already_claimed" };
  }

  async stageEvidence(): Promise<never> {
    throw new WorkflowImageEvidenceError("use_submit_work",
      "This session's workflow takes evidence with your work. Call submit_work with a summary and your evidence instead.");
  }

  async registeredEvidence(sessionId: string) {
    const session = this.registry.getSession(sessionId);
    return session ? { generation: 0, images: [], artifacts: [], registrationEligible: false } : null;
  }

  /** Whether the last thing the session was told is one of the run's steps, and not a word from you. */
  ownsLastPrompt({ runId, sessionId, promptedAt }: DeliveredPromptRef): boolean {
    const run = this.store.runs.get(runId);
    const last = run && this.run.messages.lastSent(run.bindingId);
    if (last === null || last.runId !== runId || last.sessionId !== sessionId || last.nodeId === null) return false;
    const typedAt = last.anchor?.deliveredAt ?? last.sentAt ?? 0;
    // The goal records what you write, and never what Mission Control typed.
    const yours = this.registry.getGoal(sessionId)?.latestPromptAcceptedAt ?? 0;
    return yours < typedAt && Math.abs(typedAt - promptedAt) <= PROMPT_SKEW_MS;
  }

  private resetBlocker(noteKey: string): string | null {
    return this.move.messageInFlight(noteKey) ? "Mission Control is typing a message into this session. Try again in a moment." : null;
  }

  reset(noteKey: string, mode: "check" | "apply"): string | null {
    if (mode === "check") return this.resetBlocker(noteKey);
    this.bound.reset(noteKey);
    return null;
  }

  goalAmendmentBlocked(noteKey: string): boolean {
    const binding = this.store.activeBindingFor(noteKey);
    return binding !== null && this.store.openRunOf(binding.id) !== null;
  }

  activeBindingIds(noteKey: string): string[] {
    const owner = this.ownership(noteKey);
    return owner?.state === "active" ? [owner.bindingId] : [];
  }

  // ---- by run or pull request ----

  runs(filter?: { noteKey?: string; sessionId?: string }): WorkflowRunSummary[] {
    const all = this.store.allRuns().map((run) => this.run.summary(run));
    if (filter?.noteKey === undefined && filter?.sessionId === undefined) return all;
    return all.filter((run) => (filter.noteKey !== undefined && run.noteKey === filter.noteKey)
      || (filter.sessionId !== undefined && run.sessionId === filter.sessionId));
  }

  liveIntentRuns(_sessionId: string, noteKey: string, goal: SessionGoal): SessionIntentRun[] {
    const binding = this.store.activeBindingFor(noteKey);
    const run = binding && this.store.openRunOf(binding.id);
    if (!run) return [];
    const { workflowName, status } = this.run.summary(run);
    return [{
      runId: run.id, engine: "v2", workflowName, status, repoRoot: null,
      frozen: false, intentState: "never_frozen", adoptions: 0, decisions: [],
      reviewingVersion: null, liveVersion: goal.objective?.trim() ? goal.objectiveVersion : null, behind: false, canApply: false,
    }];
  }

  submittedSessions() {
    return this.store.openRuns().flatMap((run) => {
      const sessionId = this.store.bindings.get(run.bindingId)?.sessionId;
      return sessionId ? [{ sessionId, submittedAt: run.createdAt }] : [];
    });
  }
  /** The judges that sent an open run back two rounds running or more, up to the round it is in. */
  repeatOffenders(): WorkflowRunRepeatOffender[] {
    return this.store.openRuns().filter((run) => run.round > 1).flatMap((run) => {
      const rows = this.store.resultsOf(run.id).filter((row) => row.kind === "judge" && row.outcome === "failed");
      const failed = new Set(rows.map((row) => `${row.round}:${row.nodeId}`));
      return rows.filter((row) => row.round === run.round).flatMap(({ nodeId }) => {
        let rounds = 1;
        while (failed.has(`${run.round - rounds}:${nodeId}`)) rounds += 1;
        if (rounds < 2) return [];
        const { workflowName, sessionId, round, maxRepairRounds } = this.run.summary(run);
        return [{ nodeId, personaName: run.members[nodeId]?.name ?? "A judge", rounds, runId: run.id, workflowName, sessionId, round, maxRepairRounds }];
      });
    });
  }

  cancel(runId: string): WorkflowRuntimeMutation<WorkflowRunSummary> {
    const run = this.store.runs.get(runId);
    if (!run) return { ok: false, reason: "not_found", message: "No such workflow run" };
    this.run.stopRun(runId, "You stopped it.");
    return { ok: true, value: this.run.summary(this.store.runs.get(runId)!), idempotent: !v2RunIsOpen(run.state) };
  }

  async mergeGate(prKey: string): Promise<WorkflowGateStanding> {
    let standing: WorkflowGateStanding = "none";
    for (const binding of this.store.activeBindings()) {
      const held = gateOf(binding, this.store.latestRunOf(binding.id));
      if (held === "none" || (standing === "spent" && held === "spent") || !this.opened(binding, prKey)) continue;
      if (held === "pending") return "pending";
      standing = held;
    }
    return standing;
  }

  /** Whether this pull request came from the bound work: its run, its task, or its session. */
  private opened(binding: BindingRow, prKey: string): boolean {
    const task = this.run.taskOf(binding);
    const urls = [
      ...(this.store.latestRunOf(binding.id)?.prs.map((pr) => pr.url) ?? []),
      task?.outcomeUrl, ...(task?.extraRepos.map((repo) => repo.prUrl) ?? []), this.run.sessionOf(binding)?.prUrl,
    ];
    if (urls.some((url) => url && parsePrUrl(url)?.key === prKey)) return true;
    const adopted = getInspectorPr(prKey);
    return adopted !== null && (adopted.noteKey === binding.noteKey || (binding.sessionId !== null && adopted.sessionId === binding.sessionId));
  }
}

/** Between the first key of a message and the hook that says it arrived. */
const PROMPT_SKEW_MS = 60_000;

function gateOf(binding: BindingRow, latest: RunRow | null): WorkflowGateStanding {
  if (!latest) return binding.triggerMode === "manual" ? "none" : "pending";
  if (v2RunIsOpen(latest.state)) return "pending";
  return latest.state === "stopped" ? "spent" : "none";
}
