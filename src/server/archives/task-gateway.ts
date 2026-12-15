import { isActiveTask } from "@shared/task-status.ts";
import {
  ARCHIVE_TEXT_LIMITS,
  type ArchiveKind,
  type ArchiveManifestPromptTrail,
} from "@shared/archives.ts";
import type { Session, Task, TaskKind } from "@shared/types.ts";
import { getTask as getDurableTask } from "../db.ts";
import type { Registry } from "../registry.ts";
import { isScoutTask } from "../scouts/prompt.ts";
import { collectScoutPromptTrail } from "../scouts/prompt-collector.ts";
import { scoutPromptContext } from "../scouts/prompt-context.ts";
import { scoutRepoSlots } from "../scouts/repos.ts";
import type { ScoutSubmissionAuthority } from "../scouts/submission-auth.ts";
import type { ArchiveCaptureOrigin, ArchiveRepoSlot } from "./capture-store.ts";

/**
 * What the capture path is allowed to know about a task, and who answers.
 *
 * A PORT rather than a direct Registry dependency, and the direction is the reason: the
 * archive owner is injected into `TaskManager` so completion can wait on it, so the archive
 * owner cannot in turn own tasks without a cycle. More usefully, it draws a line - a kind's
 * own module never learns about task status, dispatch, or teardown. This asks one question
 * ("what is this task, and where are its checkouts?") and gets a frozen answer it can persist.
 *
 * It lives here rather than beside one kind because the question is kind-agnostic: the subject
 * a plan capture needs is the same projection a scout capture needs, off the same row. What is
 * kind-shaped is only which tasks answer, and that is the `captureKind` lookup below.
 *
 * Everything in an `ArchiveSubject` is SERVER-DERIVED. Nothing an agent typed reaches it: the
 * title and question come from the task row, the provenance from the session, and the source
 * roots from the provisioned worktrees.
 */

/** One task or taskless session's work, as the capture path sees it. */
export interface ArchiveSubject {
  taskId: string | null;
  sessionId: string | null;
  /**
   * The work episode this capture belongs to, or null when the task has no binding.
   *
   * Part of the operation key, so it is what makes a RE-DISPATCH produce its own archive
   * rather than replaying the first attempt's: that is genuinely new work by a new agent in a
   * new checkout, and collapsing the two would publish the old evidence under the new task.
   */
  episodeId: string | null;
  /** Start of the current episode, for attributing a submission that beat its task binding. */
  episodeStartedAt?: number | null;
  title: string;
  question: string | null;
  prompts: ArchiveManifestPromptTrail | null;
  origin: ArchiveCaptureOrigin;
  repos: ArchiveRepoSlot[];
}

/** Why a session's report submission cannot be attributed to live work. */
export type ArchiveSubjectRefusal =
  | { reason: "no_session"; status: 404; detail: string }
  | { reason: "no_task"; status: 404; detail: string }
  | { reason: "not_a_scout"; status: 409; detail: string }
  | { reason: "not_running"; status: 409; detail: string };

export type ArchiveSubjectLookup =
  | { ok: true; subject: ArchiveSubject }
  | ({ ok: false } & ArchiveSubjectRefusal);

/** One task's work and the kind of archive it would be captured as. */
export interface ArchiveSubjectForKind {
  kind: ArchiveKind;
  subject: ArchiveSubject;
}

export interface ArchiveTaskGateway {
  /** The owner named by a verified report capability, after its live binding is confirmed. */
  subjectForSubmission(authority: ScoutSubmissionAuthority): ArchiveSubjectLookup;
  /**
   * The subject for a task, but only when that task is captured as `kind`.
   *
   * Kind is a REQUIRED argument rather than something the caller reads off the answer, and
   * that is a safety property rather than a style. The completion gate asks this with
   * `"scout"`, so a plan task can never reach it however the gate is later edited - which is
   * exactly the approved difference between the two kinds: a plan completes on Foreman's
   * ordinary boundary and must never wait on an archive.
   * Cleanup can also resolve task history that has aged out of the Registry.
   */
  subjectForTask(taskId: string, kind: ArchiveKind, scope?: "live" | "cleanup"): ArchiveSubject | null;
  /**
   * The work an evicting session was doing, and what it would be archived as, or null.
   *
   * Separate from `subjectForSubmission` because the question is different: this one is asked
   * with the session in hand, from inside `beginEviction`, and it must NOT refuse a session
   * that is already `exited` - being exited is precisely the condition it exists to catch.
   */
  subjectForExitingSession(session: Session): ArchiveSubjectForKind | null;
  /**
   * Freeze the bounded prompt trail for a scout subject that is about to be reserved.
   *
   * Potentially expensive: unlike the subject projections above, this may walk the scout's
   * transcript from its Phase 1 boundary. The archive manager therefore calls it only after
   * proving that this operation has no capture job yet. Replays, readiness checks, and
   * already-reserved cleanup paths never need to read a transcript.
   */
  scoutPromptTrailFor(subject: ArchiveSubject): ArchiveManifestPromptTrail | null;
  /**
   * What this task's work would be archived as during cleanup, including durable history.
   *
   * A ship task answers null: its explicitly submitted reports can still be settled, but its
   * incidental report directories are never discovered automatically during cleanup.
   */
  captureKind(taskId: string): ArchiveKind | null;
  /**
   * Whether a task is still expecting its agent to report.
   *
   * Startup recovery reads this and nothing else: a `reserved` job whose task is still live
   * means the daemon died between reserving and recording a submission, and publishing a
   * partial for it would burn the archive id the scout is about to submit against.
   */
  awaitsAgent(taskId: string): boolean;
}

/**
 * The production gateway, over the Registry and durable task history for cleanup.
 *
 * Deliberately thin: every method is a lookup and a projection, with no policy of its own.
 * The one judgement it makes is which checkout a slot names, and it delegates even that to
 * `scoutRepoSlots` so the prompt an agent read and the roots capture reads agree.
 */
export class RegistryArchiveTaskGateway implements ArchiveTaskGateway {
  constructor(
    private readonly registry: Registry,
    private readonly collectPromptTrail: typeof collectScoutPromptTrail = collectScoutPromptTrail,
  ) {}

  subjectForSubmission(authority: ScoutSubmissionAuthority): ArchiveSubjectLookup {
    if (authority.sessionId) {
      const session = this.registry.getSession(authority.sessionId);
      const episode = session ? this.registry.workEpisodeForSession(session.id) : null;
      const bound = session ? this.registry.taskForSession(session.id, session.cwd) : undefined;
      const task = bound ?? null;
      if (!session || !episode || session.state === "exited" || session.cwd !== authority.cwd ||
          session.pid !== authority.pid || session.agentSessionId !== authority.agentSessionId ||
          this.registry.sessionResetInProgress(session.id) || episode.awaitingAgentRebind ||
          episode.episodeId !== authority.episodeId || (task?.id ?? null) !== authority.taskId) {
        return { ok: false, reason: "no_session", status: 404,
          detail: "the report capability no longer matches this live session and work episode; retry with the current Mission Control bridge" };
      }
      if (task && !isActiveTask(task.status)) return { ok: false, reason: "not_running", status: 409,
        detail: "this task is no longer running; publish from the session's next work episode" };
      if (task) {
        const subject = this.subject(task, session, "scout");
        // A launch may bind its session before its task episode row is projected.
        subject.episodeId = episode.episodeId;
        subject.origin.session!.episodeId = episode.episodeId;
        return { ok: true, subject };
      }
      const title = scoutArchiveTitle(session.name, null, null);
      return { ok: true, subject: {
        taskId: null, sessionId: session.id, episodeId: episode.episodeId,
        title, question: null, prompts: null,
        origin: { agent: session.agent, model: clip(session.meta?.modelId ?? session.meta?.model, ARCHIVE_TEXT_LIMITS.label), source: "manual",
          session: { id: session.id, name: title, taskId: null, episodeId: episode.episodeId } },
        repos: scoutRepoSlots({ repoRoot: session.repoRoot ?? session.cwd!, worktreePath: null, baseSha: null, extraRepos: [] }, session.cwd),
      } };
    }
    const task = authority.taskId ? this.registry.getTask(authority.taskId) : undefined;
    if (!task) {
      return {
        ok: false,
        reason: "no_task",
        status: 404,
        detail: "the credential's task no longer exists",
      };
    }
    if (!isScoutTask(task)) {
      return {
        ok: false,
        reason: "not_a_scout",
        status: 409,
        detail: "this session's task is not a scout, so it has no report to archive",
      };
    }
    if (!isActiveTask(task.status)) {
      return {
        ok: false,
        reason: "not_running",
        status: 409,
        detail: `this scout is ${task.status}, so its report can no longer be archived against it`,
      };
    }
    const session = task.sessionId ? this.registry.getSession(task.sessionId) : undefined;
    const active = session ? this.registry.taskForSession(session.id, session.cwd) : undefined;
    if (
      !session ||
      session.state === "exited" ||
      session.cwd !== authority.cwd ||
      active?.id !== task.id
    ) {
      return {
        ok: false,
        reason: "no_session",
        status: 404,
        detail: "the credential does not match this task's live session and checkout",
      };
    }
    const subject = this.subject(task, session, "scout");
    if (subject.episodeId === null) {
      // The agent may submit before the launch projects its task binding and
      // agentSessionId onto the in-memory session. Read the recorded episode without
      // requiring that projection, so completion finds this capture under the binding
      // that arrives a moment later.
      const episode = this.registry.recordedWorkEpisodeForSession(session.id);
      if (episode) {
        subject.episodeId = episode.episodeId;
        subject.episodeStartedAt = episode.startedAt;
        subject.origin.session!.episodeId = episode.episodeId;
      }
    }
    return { ok: true, subject };
  }

  subjectForTask(taskId: string, kind: ArchiveKind, scope: "live" | "cleanup" = "live"): ArchiveSubject | null {
    const live = this.registry.getTask(taskId);
    const task = live ?? (scope === "cleanup" ? getDurableTask(taskId) : undefined);
    if (!task || captureKindOf(task) !== kind) return null;
    // A historical session id can match a session now doing unrelated work. For a
    // durable-only task, use its stored checkout and existing jobs, not the live cwd.
    const session = live?.sessionId ? this.registry.getSession(live.sessionId) : undefined;
    return this.subject(task, session ?? null, kind);
  }

  subjectForExitingSession(session: Session): ArchiveSubjectForKind | null {
    // `activeTaskFor` behind this still answers during eviction: the row is deleted after
    // `EXIT_LINGER_MS`, and this runs inside `beginEviction`, before the timer fires.
    const task = this.registry.taskForSession(session.id, session.cwd);
    const kind = task ? captureKindOf(task) : null;
    if (!task || !kind) return null;
    // Only work that was actually under way. A backlog task bound to nothing, and a task
    // already settled by hand, have no evidence an eviction could take with it.
    if (!isActiveTask(task.status)) return null;
    return { kind, subject: this.subject(task, session, kind) };
  }

  scoutPromptTrailFor(subject: ArchiveSubject): ArchiveManifestPromptTrail | null {
    const live = subject.taskId ? this.registry.getTask(subject.taskId) : undefined;
    const task = live ?? (subject.taskId ? getDurableTask(subject.taskId) : undefined);
    if (!task || !isScoutTask(task)) return null;
    const session = live && subject.sessionId ? this.registry.getSession(subject.sessionId) : undefined;
    return this.collectPromptTrail(task, subject.episodeId, session ?? null).trail;
  }

  captureKind(taskId: string): ArchiveKind | null {
    const task = this.registry.getTask(taskId) ?? getDurableTask(taskId);
    return task ? captureKindOf(task) : null;
  }

  awaitsAgent(taskId: string): boolean {
    const status = this.registry.getTask(taskId)?.status;
    return status !== undefined && isActiveTask(status);
  }

  /**
   * Freeze one task and its session into a capture subject.
   *
   * The episode is read from the TASK's binding rather than the session's current episode.
   * They are usually the same, and where they differ the binding is the right answer: it says
   * which episode this task's work belongs to, while the session's current one may already
   * have rotated onto whatever the agent did next.
   */
  private subject(task: Task, session: Session | null, kind: ArchiveKind): ArchiveSubject {
    const episodeId = this.registry.workEpisodeForTask(task.id)?.episodeId ?? null;
    const sessionId = session?.id ?? task.sessionId;
    const recordedEpisode = sessionId ? this.registry.recordedWorkEpisodeForSession(sessionId) : null;
    // Reading one Phase 1 row preserves the exit/restart title fallback without walking the
    // transcript. The bounded prompt trail itself is frozen only at the reservation boundary.
    const frozenSessionName =
      kind === "scout" && !session?.name.trim() && episodeId
        ? scoutPromptContext(task.id, episodeId)?.sessionName
        : null;
    return {
      taskId: task.id,
      sessionId,
      episodeId,
      episodeStartedAt: recordedEpisode?.episodeId === episodeId ? recordedEpisode.startedAt : null,
      title:
        kind === "scout"
          ? scoutArchiveTitle(session?.name, frozenSessionName, task.title)
          : clip(task.title, ARCHIVE_TEXT_LIMITS.title) ?? "Plan",
      question: clip(task.intent, ARCHIVE_TEXT_LIMITS.question),
      prompts: null,
      origin: {
        ...(session ? { session: { id: session.id, name: scoutArchiveTitle(session.name, null, task.title), taskId: task.id, episodeId } } : {}),
        agent: task.agent,
        // The model the harness actually reported, when it did; the task's pin is what was
        // asked for and is the honest fallback rather than a guess.
        model: clip(session?.meta?.modelId ?? session?.meta?.model ?? task.model, ARCHIVE_TEXT_LIMITS.label),
        // How the task got here, as one searchable word: the sweeping source's configured id
        // when a task source filed it, "schedule" when a recurring mission did, else "manual".
        // Never the external URL - a manifest is portable, and a link into somebody's issue
        // tracker is provenance about a machine the archive may never reach again.
        source: clip(
          task.source?.sourceId ?? (task.scheduleId ? "schedule" : "manual"),
          ARCHIVE_TEXT_LIMITS.label,
        ),
      },
      // The fallback checkout is the SESSION's, and only a scout may have it.
      //
      // An assigned task has no worktree of its own: it runs in the checkout the operator's
      // own agent was already standing in. For a scout that is the right root to read, because
      // a scout names the one file it wants and the daemon copies exactly that.
      //
      // A plan reads the checkout's DIFF to decide what to capture, which is only a statement
      // about this task while the checkout belongs to this task alone. In a shared checkout it
      // is a statement about everything anybody is doing there, so an ordinary Cancel or Remove
      // would archive a colleague's in-progress plan under this task's name - precisely the
      // unrelated-directory capture the diff-based selection exists to rule out. So a plan gets
      // no fallback, its assigned form resolves to no checkout, and it is not archived.
      repos: scoutRepoSlots(task, kind === "scout" ? (session?.cwd ?? null) : null),
    };
  }
}

/**
 * The archive kind each task kind's work is captured as, or null when it is not captured.
 *
 * The one place a durable task kind becomes an archive kind, and a total `Record<TaskKind, …>`
 * rather than a chain of predicates so a FOURTH task kind cannot compile until it has said
 * whether it is archived. That is the failure this shape exists to prevent: a predicate chain
 * answers `null` for a kind nobody added to it, so a new kind would silently never be
 * captured and no test would notice - the same silent degradation `TASK_KIND_INFO` and
 * `KIND_CONTRACT` are `Record`s to prevent, one subsystem over.
 *
 * The two vocabularies stay separable even though two of their names coincide. `TaskKind` is
 * what an agent was asked for; `ArchiveKind` is what a bundle preserves, and it is an
 * append-only portable format contract with no `ship` in it. This mapping is where they meet
 * and it is deliberately the ONLY place they do.
 */
const CAPTURE_KIND: Record<TaskKind, ArchiveKind | null> = {
  document: null,
  ship: null,
  bugfix: null,
  scout: "scout",
  plan: "plan",
  pipeline: null,
  chat: null,
  resident: null,
};

/**
 * The archive kind a task's work is captured as, or null when it is not captured.
 *
 * `?? null` rather than a bare lookup: a row written by a newer build can carry a kind this
 * one has no entry for, and "not archived" is the only safe reading of a kind whose capture
 * rule does not exist here yet.
 */
function captureKindOf(task: Task): ArchiveKind | null {
  return CAPTURE_KIND[task.kind] ?? null;
}

function clip(value: string | null | undefined, max: number): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed.slice(0, max);
}

/** The single title fallback chain used by normal and exit-recovery scout capture. */
export function scoutArchiveTitle(
  liveSessionName: string | null | undefined,
  frozenSessionName: string | null | undefined,
  taskTitle: string | null | undefined,
): string {
  for (const candidate of [liveSessionName, frozenSessionName, taskTitle]) {
    const clipped = clip(candidate, ARCHIVE_TEXT_LIMITS.title);
    if (clipped) return clipped;
  }
  return "Scout";
}
