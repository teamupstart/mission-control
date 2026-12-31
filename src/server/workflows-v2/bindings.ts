import { WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { CreateWorkflowBinding, UpdateWorkflowBinding } from "@shared/protocol.ts";
import { isActiveTask, isTerminalTask } from "@shared/task-status.ts";
import type { Session, Task } from "@shared/types.ts";
import {
  DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY, liveDeliveryLaunchBlock, workflowEngineOf, type WorkflowBinding, type WorkflowBindingSummary,
} from "@shared/workflow.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { injectionFingerprint } from "../injections.ts";
import { noteKeyFor } from "../registry.ts";
import { taskWorkflowTransferred, transferForNote, transferForTask } from "../session-transfers/store.ts";
import type { ConversationRef, PinnedBinding, WorkflowRuntimeMutation } from "../workflow-engines/port.ts";
import { dropCopies } from "./copy.ts";
import type { V2Engine } from "./engine.ts";
import { LAUNCH_HEADING, launchInstructions } from "./instructions.ts";
import { afterCommit, getWorkflowPolicy } from "./library.ts";
import { isLocalPlanTask } from "./plans.ts";
import { newV2Id, type BindingRow } from "./store.ts";
import { bindingSummary, wireBinding } from "./view.ts";

// Which session a workflow is bound to, from the moment you bind it until its task ends.

type Refusal = Extract<WorkflowRuntimeMutation<never>, { ok: false }>;
const refuse = (reason: Refusal["reason"], message: string, current?: unknown): Refusal =>
  ({ ok: false, reason, message, ...(current ? { current } : {}) });

/** Why a run stopped when you bound its session to another workflow. */
export const BOUND_ELSEWHERE = "It was bound to another workflow.";

export interface BindingsDeps {
  engine: V2Engine;
  /** An active ensemble member owns its session. Answers with why it can't be bound, or null. */
  canBindSession?: (sessionId: string) => string | null | undefined;
}

export class V2Bindings {
  /** Set by the router: whether V1 owns this conversation. */
  ownedElsewhere: (noteKey: string) => boolean = () => false;

  /** Why a task's workflow couldn't be bound the last time, so the log says each reason once. */
  private readonly failed = new Map<string, string>();

  constructor(private readonly deps: BindingsDeps) {}

  private get engine(): V2Engine { return this.deps.engine; }
  private get store() { return this.deps.engine.store; }

  wire(binding: BindingRow): WorkflowBinding {
    return wireBinding(binding, this.store.latestRunOf(binding.id), this.engine.sessionOf(binding));
  }

  publish(bindingId: string): void {
    const binding = this.store.bindings.get(bindingId);
    if (!binding) return;
    this.engine.deps.registry.upsertWorkflowBinding(
      this.summary(binding), "v2",
    );
  }

  summary(binding: BindingRow): WorkflowBindingSummary {
    return {
      ...bindingSummary(binding, this.store.latestRunOf(binding.id), this.engine.named(binding.workflowVersionId)),
      waiting: this.engine.tend.onCard(binding),
    };
  }

  /** `launched` is a task that already names this workflow, so the flag no longer has a say in it. */
  create(input: CreateWorkflowBinding, launched = false): WorkflowRuntimeMutation<WorkflowBinding> {
    const { version } = this.engine.named(input.workflowVersionId);
    const workflow = version && this.engine.deps.workflows.getWorkflow(version.workflowId);
    if (!version || !workflow || workflowEngineOf(workflow) !== "v2") return refuse("not_found", "No such immutable workflow version");
    if (!launched && !featureEnabled(WORKFLOWS_V2_FLAG_ID)) {
      return refuse("unsupported_mode", "Turn on Workflows V2 in Settings > Feature flags to bind this workflow.");
    }
    if (workflow.archivedAt !== null) return refuse("unsupported_mode", "This workflow is archived.");
    const session = this.engine.deps.registry.getSession(input.sessionId);
    if (!session || session.state === "exited") return refuse("session_unavailable", "The selected session is not live");
    const blocked = this.deps.canBindSession?.(session.id);
    if (blocked) return refuse("ineligible_session", blocked);
    if (!session.cwd) return refuse("session_unavailable", "This session has no folder, so there is no work to copy.");
    const cwd = session.cwd;
    const deliveryMode = input.deliveryMode ?? version.bindingDefaults.deliveryMode;
    const delivery = deliveryModeIssue(deliveryMode, session.cwd, session.repoRoot);
    if (delivery) return refuse("unsupported_mode", delivery);
    const noteKey = noteKeyFor(session);
    const task = this.engine.deps.registry.taskForSession(session.id, session.cwd) ?? null;
    const current = this.store.activeBindingFor(noteKey) ?? (task ? this.store.activeBindingForTask(task.id) : null);
    const taken = refuse("conflict", "This conversation already has an active workflow binding", current ? this.wire(current) : undefined);
    if (this.ownedElsewhere(noteKey)) return taken;
    if (input.replaceBindingId ? current?.id !== input.replaceBindingId : current !== null) return taken;
    const policy = version.bindingDefaults.judgeRepairPolicy ?? DEFAULT_WORKFLOW_JUDGE_REPAIR_POLICY;
    const at = this.engine.now();
    const created = this.store.write(() => {
      if (current) this.archive(current, "unbound", BOUND_ELSEWHERE);
      return this.store.bindings.insert({
        id: newV2Id(),
        workflowVersionId: version.id,
        taskId: task?.id ?? null,
        noteKey,
        sessionId: session.id,
        sessionAgent: session.agent,
        sessionName: session.name,
        sessionCwd: cwd,
        triggerMode: input.triggerMode ?? version.bindingDefaults.triggerMode,
        deliveryMode,
        maxRepairRounds: input.maxRepairRounds ?? version.bindingDefaults.maxRepairRounds,
        judgeLimitRounds: policy.maxRounds,
        judgeLimitThen: policy.exhaustion,
        state: "active",
        pendingSubmission: null,
        remindedAt: null,
        turnFailure: null,
        turnFailureAt: null,
        continueTries: 0,
        nextAt: null,
        sessionLeftAt: null,
        createdAt: at,
        updatedAt: at,
      });
    });
    afterCommit(() => this.publish(created.id));
    return { ok: true, value: this.wire(created) };
  }

  update(id: string, input: UpdateWorkflowBinding): WorkflowRuntimeMutation<WorkflowBinding> {
    const binding = this.store.bindings.get(id);
    if (!binding) return refuse("not_found", "No such workflow binding");
    if (binding.state === "archived") return refuse("inactive_binding", "This workflow is no longer bound.", this.wire(binding));
    if (input.state === "archived") return this.remove(id);
    if (input.state !== undefined || input.checkDefault !== undefined) {
      return refuse("unsupported_mode", "A V2 workflow doesn't have this setting. You can change its start, its delivery and its rounds, or unbind it.");
    }
    const session = this.engine.sessionOf(binding);
    const delivery = input.deliveryMode && session ? deliveryModeIssue(input.deliveryMode, session.cwd, session.repoRoot) : null;
    if (delivery) return refuse("unsupported_mode", delivery);
    this.store.bindings.update(id, {
      ...(input.triggerMode ? { triggerMode: input.triggerMode } : {}),
      ...(input.deliveryMode ? { deliveryMode: input.deliveryMode } : {}),
      ...(input.maxRepairRounds !== undefined ? { maxRepairRounds: input.maxRepairRounds } : {}),
      updatedAt: this.engine.now(),
    });
    this.publish(id);
    const run = this.store.openRunOf(id);
    if (run) this.engine.advance(run.id);
    return { ok: true, value: this.wire(this.store.bindings.get(id)!) };
  }

  /** Unbind. The open run stops, and what it found stays readable. */
  remove(id: string): WorkflowRuntimeMutation<WorkflowBinding> {
    const binding = this.store.bindings.get(id);
    if (!binding) return refuse("not_found", "No such workflow binding");
    const reason = "The workflow was unbound.";
    if (binding.state !== "archived") this.archive(binding, "unbound", reason);
    // Its task's end was faster. Your word still counts when the task goes on.
    else if (this.whyArchived(id) === "task_ended") this.store.event(id, null, "unbound", reason, this.engine.now());
    return { ok: true, value: this.wire(this.store.bindings.get(id)!) };
  }

  /** `why` is kept, because a task that goes on takes back what its end archived, and never what you unbound. */
  private archive(binding: BindingRow, why: "unbound" | "task_ended", reason: string): void {
    const run = this.store.openRunOf(binding.id);
    this.store.event(binding.id, null, why, reason, this.engine.now());
    if (run) this.engine.stopRun(run.id, reason);
    this.store.messages.remove("binding_id = ? AND state = 'waiting'", binding.id);
    this.store.bindings.update(binding.id, { state: "archived", pendingSubmission: null, updatedAt: this.engine.now() });
    afterCommit(() => this.publish(binding.id));
  }

  // ---- a task's own workflow ----

  /**
   * Bind the workflow a launched task names, once for all its repositories. Asked on every change to
   * the task or its session, so what stopped it the last time doesn't stop it for good.
   */
  launched(task: Task): void {
    if (!task.workflowId || !task.sessionId || !isActiveTask(task.status)) return;
    const { registry, workflows } = this.engine.deps;
    const session = registry.getSession(task.sessionId);
    // A binding belongs to a conversation, and this one has no name yet.
    if (!session || session.state === "exited" || !session.agentSessionId) return;
    const noteKey = noteKeyFor(session);
    if (this.store.activeBindingForTask(task.id) || this.store.activeBindingFor(noteKey) || this.ownedElsewhere(noteKey)) return;
    const before = this.store.bindings.first("task_id = ? AND note_key = ? ORDER BY created_at DESC, rowid DESC", task.id, noteKey);
    if (before) return this.goesOn(before, session);
    const workflow = workflows.getWorkflow(task.workflowId);
    if (!workflow?.currentVersionId || workflowEngineOf(workflow) !== "v2") return;
    if (transferForTask(task.id) || taskWorkflowTransferred(task)) return;
    // A task starts its review itself, even when the workflow says Manual for sessions you bind.
    const made = this.create({ workflowVersionId: workflow.currentVersionId, sessionId: session.id, triggerMode: "foreman_complete" }, true);
    if (!made.ok) {
      if (this.failed.get(task.id) !== made.message) console.error(`workflows v2: ${workflow.name} could not be bound to task ${task.id}: ${made.message}`);
      this.failed.set(task.id, made.message);
      return;
    }
    this.failed.delete(task.id);
    this.told(made.value.id, session);
  }

  /**
   * The task was over and its conversation goes on. Its binding comes back with its runs, so a
   * finished one still leaves later work alone. What you unbound stays unbound.
   */
  private goesOn(binding: BindingRow, session: Session): void {
    if (this.whyArchived(binding.id) !== "task_ended") return;
    this.store.bindings.update(binding.id, { state: "active", sessionId: session.id, sessionLeftAt: null, updatedAt: this.engine.now() });
    this.changed(binding.id);
  }

  private whyArchived(bindingId: string): string | undefined {
    return this.store.events.first("binding_id = ? AND kind IN ('unbound', 'task_ended') ORDER BY created_at DESC, rowid DESC", bindingId)?.kind;
  }

  /** Remember that the launch prompt already said how to submit, so the reminder doesn't say it again. */
  private told(bindingId: string, session: Session): void {
    const binding = this.store.bindings.get(bindingId)!;
    const opening = this.engine.deps.registry.getGoal(session.id)?.openingPrompt;
    if (opening != null && !opening.includes(LAUNCH_HEADING)) return;
    const { version, name } = this.engine.named(binding.workflowVersionId);
    const text = launchInstructions(name, version, isLocalPlanTask(this.engine.taskOf(binding)));
    const at = this.engine.now();
    this.store.messages.insert({
      id: newV2Id(), bindingId, runId: null, round: null, nodeId: null, kind: "instructions", text, sessionId: session.id, state: "sent",
      fingerprint: injectionFingerprint(text), tries: 1, nextAt: null, anchor: null, createdAt: at, updatedAt: at, sentAt: at,
    });
  }

  // ---- following the session and the task ----

  /** Keep a binding's session current. A conversation can come back in another process. */
  follow(session: Session): void {
    const noteKey = noteKeyFor(session);
    let binding = this.store.activeBindingFor(noteKey);
    if (!binding && noteKey !== session.id) {
      // It was bound before its conversation had an id of its own.
      const early = this.store.activeBindingFor(session.id);
      if (early) {
        this.store.bindings.update(early.id, { noteKey, updatedAt: this.engine.now() });
        binding = this.store.bindings.get(early.id);
      }
    }
    if (session.state === "exited") return;
    if (!binding) return this.takeOver(session, noteKey);
    const task = binding.taskId ? null : this.engine.deps.registry.taskForSession(session.id, session.cwd);
    const patch = {
      sessionId: session.id, sessionName: session.name, sessionCwd: session.cwd ?? binding.sessionCwd, sessionAgent: session.agent, sessionLeftAt: null,
      ...(task && !this.store.activeBindingForTask(task.id) ? { taskId: task.id } : {}),
    };
    if (Object.entries(patch).every(([key, value]) => binding[key as keyof BindingRow] === value)) return;
    // Mission Control is moving this conversation, and `moved` says where it went.
    if (binding.sessionId !== session.id && transferForNote(noteKey)) return;
    this.store.bindings.update(binding.id, { ...patch, updatedAt: this.engine.now() });
    this.changed(binding.id);
  }

  // ---- moving a conversation on purpose ----

  pin(binding: BindingRow): PinnedBinding {
    return { engine: "v2", bindingId: binding.id, revision: `${binding.workflowVersionId}:${binding.sessionId ?? ""}`, sessionId: binding.sessionId };
  }

  pinned(noteKey: string): PinnedBinding[] {
    const binding = this.store.activeBindingFor(noteKey);
    return binding ? [this.pin(binding)] : [];
  }

  unchanged(noteKey: string, pinned: readonly PinnedBinding[]): boolean {
    const now = this.pinned(noteKey);
    return now.length === pinned.length && now.every((item, index) =>
      item.bindingId === pinned[index]!.bindingId && item.revision === pinned[index]!.revision);
  }

  /**
   * The conversation goes on in another session, and its binding, its open card and what it was
   * told go with it. Messages that still wait belong to the binding, so they are typed there.
   * Writes in the caller's transaction, and answers with what to publish after it.
   */
  moved(from: ConversationRef, to: Session, pinned?: readonly PinnedBinding[]): () => void {
    if (pinned && !this.unchanged(from.noteKey, pinned)) throw new Error("Pinned workflow ownership changed");
    const binding = this.store.activeBindingFor(from.noteKey);
    if (!binding) return () => {};
    const at = this.engine.now();
    const run = this.store.latestRunOf(binding.id);
    const card = run?.cardReviewId ? this.engine.deps.reviews.moveCard(run.cardReviewId, to.id) : null;
    this.store.write(() => {
      this.store.bindings.update(binding.id, {
        noteKey: noteKeyFor(to), sessionId: to.id, sessionName: to.name, sessionAgent: to.agent, sessionCwd: to.cwd ?? binding.sessionCwd,
        sessionLeftAt: null, updatedAt: at,
      });
      // It is the same conversation, so it knows what it was told. One that may not have arrived
      // keeps its old session: the new one doing something says nothing about it.
      for (const message of this.store.messagesOfBinding(binding.id)) {
        if (message.state === "sent" && message.sessionId === from.sessionId) this.store.messages.update(message.id, { sessionId: to.id });
      }
      card?.persist();
      this.store.event(binding.id, run?.id ?? null, "session_moved", `The conversation goes on in ${to.name}, and the workflow with it.`, at);
    });
    return () => {
      card?.publish();
      this.changed(binding.id);
    };
  }

  /** The task goes on in another conversation, and its workflow with it. */
  private takeOver(session: Session, noteKey: string): void {
    const task = this.engine.deps.registry.taskForSession(session.id, session.cwd);
    if (!task || task.sessionId !== session.id) return;
    const binding = this.store.activeBindingForTask(task.id);
    if (!binding || this.ownedElsewhere(noteKey)) return;
    const at = this.engine.now();
    this.store.write(() => {
      this.store.bindings.update(binding.id, {
        noteKey, sessionId: session.id, sessionName: session.name, sessionAgent: session.agent, sessionCwd: session.cwd ?? binding.sessionCwd,
        sessionLeftAt: null, turnFailure: null, turnFailureAt: null, continueTries: 0, nextAt: null, updatedAt: at,
      });
      this.store.event(binding.id, this.store.openRunOf(binding.id)?.id ?? null, "session_followed",
        `The task went on in ${session.name}, so the workflow follows it there.`, at);
      this.engine.tellAgain(binding.id);
    });
    afterCommit(() => this.changed(binding.id));
  }

  /** A task was given to a session that is already here. */
  taskMoved(task: Pick<Task, "sessionId">): void {
    const session = task.sessionId ? this.engine.deps.registry.getSession(task.sessionId) : undefined;
    if (session) this.follow(session);
  }

  /** The session is gone. Its run waits for the next one, and its card for you. */
  left(sessionId: string): void {
    for (const binding of this.store.activeBindings()) {
      if (binding.sessionId !== sessionId || binding.sessionLeftAt !== null) continue;
      this.store.bindings.update(binding.id, { sessionLeftAt: this.engine.now(), updatedAt: this.engine.now() });
      this.changed(binding.id);
    }
  }

  private changed(bindingId: string): void {
    this.publish(bindingId);
    const run = this.store.latestRunOf(bindingId);
    if (run) this.engine.publish(run.id);
  }

  /** A task that ended takes its workflow with it. */
  taskEnded(task: Pick<Task, "id" | "status">): void {
    if (!isTerminalTask(task.status)) return;
    const binding = this.store.activeBindingForTask(task.id);
    if (binding) this.archive(binding, "task_ended", "Its task ended.");
  }

  /** What happened while the daemon was down. */
  reconcile(): void {
    const { registry } = this.engine.deps;
    for (const session of registry.sessionList()) this.follow(session);
    for (const task of registry.listTasks()) this.launched(task);
    for (const binding of this.store.activeBindings()) {
      const task = binding.taskId ? registry.getTask(binding.taskId) : undefined;
      if (binding.taskId && (!task || isTerminalTask(task.status))) this.archive(binding, "task_ended", "Its task ended.");
      else if (binding.sessionId && !registry.getSession(binding.sessionId)) this.left(binding.sessionId);
    }
  }

  /** A reset session starts from nothing, so everything about its old conversation goes. */
  reset(noteKey: string): void {
    const bindings = this.store.bindings.all("note_key = ?", noteKey);
    for (const binding of bindings) {
      const runs = this.store.runs.all("binding_id = ?", binding.id);
      const copies = runs.flatMap((run) => this.store.roundsOf(run.id)).flatMap((round) => round.copies).flatMap((copy) => copy.repos);
      for (const run of runs) {
        this.engine.stopRun(run.id, "The session was reset.");
        this.engine.closeCard(run);
      }
      this.store.write(() => {
        for (const run of runs) this.store.removeRun(run.id);
        this.store.bindings.remove("id = ?", binding.id);
      });
      afterCommit(() => {
        for (const run of runs) this.engine.forget(run.id);
        this.engine.deps.registry.removeWorkflowBinding(binding.id);
        void dropCopies(copies);
      });
    }
  }
}

/** Why this delivery can't be used in a checkout, or null. */
export function deliveryModeIssue(mode: BindingRow["deliveryMode"], cwd: string | null, repoRoot: string | null): string | null {
  if (mode !== "live") return null;
  const block = liveDeliveryLaunchBlock(getWorkflowPolicy(), cwd, repoRoot);
  if (!block) return null;
  return block.fix === "workflow-live-delivery"
    ? "Enable Live delivery in Settings → Workflows, then retry."
    : "Grant Workflows act for this repository in Settings → Trust, then retry.";
}
