import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import { stepsBeforeJudges } from "@shared/workflow-v2/walk.ts";
import type { Session, Task } from "@shared/types.ts";
import type { SessionActionSnapshot, WorkflowVersion } from "@shared/workflow.ts";
import { requiredSkillCommand, type RequiredSkillCommand } from "../../skills/invoke.ts";
import { renderTaskPublicationInstruction, taskPublicationTarget } from "../../stacking/lineage.ts";
import { checkoutsOf, repoRootOfSlot, type Checkout } from "../checkouts.ts";
import type { V2Engine } from "../engine.ts";
import { stepMessage, stepReminder, type StepRepo } from "../instructions.ts";
import { retryAt } from "../outage.ts";
import type { LookForPullRequests, RepoLook } from "../pull-requests.ts";
import type { BindingRow, MessageRow, ResultRow, RunPullRequest, RunRow } from "../store.ts";
import type { Standing } from "../tend.ts";
import { V2_TIMES } from "../times.ts";
import { branchOf, hasChanges, headOf } from "../work.ts";
import type { MemberOutcome, RoundContext, StageMember } from "./member.ts";

// A step: something the workflow asks the session to do, such as opening its pull request (plan
// section 3.8). It sends the words once and then only watches. A session that stops before the
// step is done is reminded twice, and after that the run goes on without it.

/** What a step remembers, in its row's `parts_json`. */
export interface StepProgress {
  /** How often its own words were sent, and how often it was reminded since. */
  sends: number;
  reminders: number;
  /** Each repository's commit when the words were written. */
  heads: Record<string, string | null>;
  /** The repositories that had something to publish then. */
  slots: string[];
  /** Pull requests that were there already, so a new one can be told from them. */
  before: string[];
  /** Why its skill couldn't be used. */
  note: string | null;
  /** When the session submitted during the step. */
  submittedAt: number | null;
  /** The task went on in another conversation, which hasn't been asked yet. */
  again: boolean;
  /** What the session had last done when GitHub was asked, and when that was. */
  looked: { key: string; at: number } | null;
  /** How often GitHub couldn't be asked, not counting its own pauses. */
  tries: number;
  /** You are told on a card that this step ended without a pull request. */
  tell?: "no_pull_request";
}

export interface StepParts {
  look: LookForPullRequests;
  /** The line that runs a skill in this session. */
  skillCommand?: (session: Session, skillId: string) => RequiredSkillCommand;
  /** The **Track CI failures** setting. */
  followCi?: () => boolean;
  /** Hand a pull request to Inspector, which may not have seen it. Its failure changes nothing. */
  adopt?: (pr: RunPullRequest, of: { binding: BindingRow; root: string; task: Task | null }) => Promise<void>;
}

/** The words are sent again this often when the session never started on them. */
const REPEATS = 2;
const REMINDERS = 2;

const EMPTY: StepProgress = {
  sends: 0, reminders: 0, heads: {}, slots: [], before: [], note: null, submittedAt: null, again: false, looked: null, tries: 0,
};
export const progressOf = (row: Pick<ResultRow, "parts">): StepProgress => ({ ...EMPTY, ...(row.parts as Partial<StepProgress> | null) });

const actionOf = (version: WorkflowVersion, nodeId: string): SessionActionSnapshot | null => {
  const node = version.graph.nodes.find((item) => item.id === nodeId);
  return node?.kind === "session_action" ? node.action : null;
};

const names = (repos: ReadonlyArray<{ name: string }>): string => repos.map((repo) => repo.name).join(", ");

export class V2Step implements StageMember {
  readonly kind = "step" as const;
  /** One look at a time for each step. */
  private readonly busy = new Map<string, Promise<void>>();

  constructor(private readonly engine: V2Engine, private readonly parts: StepParts) {}

  private get store() { return this.engine.store; }

  start(row: ResultRow, round: RoundContext): void {
    this.once(row.id, () => this.send(row, round));
  }

  check(row: ResultRow, round: RoundContext): void {
    if (this.busy.has(row.id)) return;
    const progress = progressOf(row);
    const message = this.messagesOf(row).at(-1);
    if (!message || progress.again) return this.start(row, round);
    if (row.state === "retry" && (row.nextAt ?? 0) > this.engine.now()) return;
    // Until it has arrived, nothing the session does is about this step.
    if (message.state === "waiting" || message.state === "sending" || (message.state === "unsure" && progress.submittedAt === null)) return;
    const action = actionOf(round.version, row.nodeId);
    if (!action) return round.settle(row, { is: "skipped", note: "This step isn't in the workflow." });
    const since = message.state === "preview" ? message.createdAt : message.anchor?.deliveredAt ?? message.sentAt ?? message.createdAt;
    const standing = this.engine.tend.standing(round.binding, since);
    switch (action.completion.kind) {
      case "session_turn": return this.checkTurn(row, round, progress, message, standing);
      case "repo_commit": return this.once(row.id, () => this.checkCommit(row, round, action, progress, message, standing));
      case "pull_request": return this.checkPullRequest(row, round, action, progress, message, standing);
    }
  }

  cancel(): Promise<void> {
    return Promise.resolve();
  }

  async settled(): Promise<void> {
    while (this.busy.size > 0) await Promise.all(this.busy.values());
  }

  /** The session called `submit_work` while the step was open. That ends its turn on it. */
  submitted(row: ResultRow, round: RoundContext): void {
    if (this.messagesOf(row).some((message) => message.state !== "waiting" && message.state !== "sending")) {
      this.note(row.id, { submittedAt: this.engine.now() });
    }
    const live = this.store.results.get(row.id);
    if (live) this.check(live, round);
  }

  // ---- asking for it ----

  private async send(row: ResultRow, round: RoundContext): Promise<void> {
    const { binding, run, session, task, version } = round;
    // Without a session there is nobody to ask. The run waits for the task's next one.
    if (!session) return;
    const action = actionOf(version, row.nodeId);
    if (!action) return round.settle(row, { is: "skipped", note: "This step isn't in the workflow." });
    const opens = action.completion.kind === "pull_request";
    const cwd = session.cwd ?? binding.sessionCwd;
    let unread = false;
    const checkouts = await checkoutsOf(cwd, task).catch((error: unknown): Checkout[] => {
      console.error("workflows v2: a step's repositories could not be read", error);
      unread = true;
      return [{ slot: "repo-01", name: basename(task?.repoRoot || cwd), root: cwd }];
    });
    const repos = await Promise.all(checkouts.map(async (checkout) => ({
      ...checkout, branch: await branchOf(checkout.root), head: await headOf(checkout.root),
      // What can't be read counts as changed, so nobody is told that there was nothing to publish.
      changed: unread || await hasChanges(checkout, task).catch(() => true),
    })));
    const changed = repos.filter((repo) => repo.changed);
    if (opens && changed.length === 0) {
      return round.settle(row, { is: "skipped", note: "There was nothing to publish." });
    }
    const looks = opens ? await this.look(round, changed.map((repo) => repo.slot)).catch(() => []) : [];
    const elsewhere = looks.filter((look) => look.is === "no_github");
    if (opens && elsewhere.length === changed.length) {
      return round.settle(row, { is: "skipped", note: noGitHub(elsewhere) });
    }
    const skill = action.requiredSkillId ? (this.parts.skillCommand ?? requiredSkillCommand)(session, action.requiredSkillId) : null;
    const asked = (opens ? changed.filter((repo) => !elsewhere.some((look) => look.slot === repo.slot)) : changed)
      .map((repo): StepRepo => ({ slot: repo.slot, name: repo.name, root: repo.root, branch: repo.branch, base: opens ? this.baseOf(task, session, repo.slot) : null }));
    const text = stepMessage({
      id: randomUUID().slice(0, 8), workflowName: round.workflowName, action,
      skillCommand: skill?.ok ? skill.command : null, repos: asked, followCi: this.parts.followCi?.() ?? false,
      judgesFollow: stepsBeforeJudges(version.graph).has(row.nodeId),
    });
    const live = this.store.results.get(row.id);
    if (!live || live.state === "done" || this.store.runs.get(run.id)?.round !== row.round) return;
    const before = progressOf(live);
    this.store.write(() => {
      this.note(row.id, {
        // A step the session is asked for again is still about the work it began with.
        ...(before.sends === 0 ? {
          heads: Object.fromEntries(repos.map((repo) => [repo.slot, repo.head])), slots: asked.map((repo) => repo.slot),
          before: looks.flatMap((look) => (look.is === "found" && look.pr.state === "open" ? [look.pr.url] : [])),
        } : {}),
        sends: before.again ? 1 : before.sends + 1, reminders: 0, again: false, looked: null,
        note: skill && !skill.ok ? `Its skill couldn't be used, so it was sent without it: ${skill.message}` : null,
      });
      this.engine.messages.add({ binding, runId: run.id, round: row.round, nodeId: row.nodeId, kind: "step", text });
      this.store.event(binding.id, run.id, "step_sent", before.sends > 0 && !before.again
        ? `The session never started on ${action.name}, so it is asked again.` : `The session is asked for ${action.name}.`, this.engine.now(), { nodeId: row.nodeId });
    });
  }

  /** Which base a repository's pull request has, when it isn't the default branch. */
  private baseOf(task: Task | null, session: Session, slot: string): string | null {
    const repoRoot = repoRootOfSlot(task, slot);
    if (!task || !repoRoot) return null;
    const episode = this.engine.deps.registry.workEpisodeForTask(task.id)?.episodeId ?? null;
    return renderTaskPublicationInstruction(taskPublicationTarget(task, episode, repoRoot)) ?? null;
  }

  private remind(row: ResultRow, round: RoundContext, action: SessionActionSnapshot, progress: StepProgress, missing: readonly StepRepo[]): void {
    const { binding, run } = round;
    this.store.write(() => {
      this.note(row.id, { reminders: progress.reminders + 1 });
      this.engine.messages.add({
        binding, runId: run.id, round: row.round, nodeId: row.nodeId, kind: "step_reminder",
        text: stepReminder({ id: randomUUID().slice(0, 8), action, missing }),
      });
      this.store.event(binding.id, run.id, "step_reminder", `The session stopped before ${action.name} was done, so it is reminded.`, this.engine.now(), { nodeId: row.nodeId });
    });
  }

  // ---- whether it is done ----

  private checkTurn(row: ResultRow, round: RoundContext, progress: StepProgress, message: MessageRow, standing: Standing): void {
    if (progress.submittedAt !== null || standing.over) return this.done(row, round, progress);
    if (!standing.quiet || message.state === "preview") return;
    if (progress.sends <= REPEATS) return this.once(row.id, () => this.send(row, round));
    round.settle(row, { is: "skipped", note: "The session never started on it." });
  }

  private async checkCommit(
    row: ResultRow, round: RoundContext, action: SessionActionSnapshot, progress: StepProgress, message: MessageRow, standing: Standing,
  ): Promise<void> {
    const cwd = round.session?.cwd ?? round.binding.sessionCwd;
    for (const checkout of await checkoutsOf(cwd, round.task).catch(() => [])) {
      const head = await headOf(checkout.root);
      if (head && head !== progress.heads[checkout.slot]) return this.done(row, round, progress);
    }
    const missed: MemberOutcome = { is: "skipped", note: "No new commit was made." };
    if (progress.submittedAt !== null && standing.unseen) return round.settle(row, missed);
    if (!standing.quiet || message.state === "preview") return;
    if (progress.reminders < REMINDERS) return this.remind(row, round, action, progress, []);
    round.settle(row, missed);
  }

  private checkPullRequest(
    row: ResultRow, round: RoundContext, action: SessionActionSnapshot, progress: StepProgress, message: MessageRow, standing: Standing,
  ): void {
    const now = this.engine.now();
    // Its last push may still be on its way while it works, so an open pull request isn't enough.
    const ended = standing.over || (standing.unseen && progress.submittedAt !== null);
    if (!ended && !standing.unseen && !standing.quiet) return;
    const key = `${message.id}:${round.session?.lastActivity ?? 0}:${ended}:${standing.quiet}`;
    const waitsUnseen = standing.unseen && !ended;
    const again = progress.looked?.key !== key || (waitsUnseen && now >= progress.looked.at + V2_TIMES.prLook());
    if (row.state !== "retry" && !again) return;
    this.once(row.id, async () => {
      const looks = await this.look(round, progress.slots).catch(() => null);
      const live = this.store.results.get(row.id);
      if (!live || live.state === "done") return;
      if (!looks) return this.notAnswered(live, round, []);
      this.note(row.id, { looked: { key, at: now } });
      const found = looks.flatMap((look) => (look.is === "found" ? [look] : []));
      this.engine.setPullRequests(round.run.id, found.map((look) => look.pr));
      const unknown = looks.filter((look) => look.is === "unknown");
      if (unknown.length > 0) return this.notAnswered(live, round, unknown);
      if (live.state === "retry") this.store.results.update(row.id, { state: "running", nextAt: null, error: null, updatedAt: now });
      const missing = looks.filter((look) => look.is === "missing");
      const isNew = found.some((look) => look.pr.state === "merged" || !progress.before.includes(look.pr.url));
      const finish = async (more: string | null): Promise<void> => {
        await this.adopt(round, found);
        const elsewhere = looks.filter((look) => look.is === "no_github");
        const note = [progress.note, elsewhere.length > 0 ? noGitHub(elsewhere) : null, more].filter(Boolean).join(" ");
        this.done(row, round, { ...progress, note: note || null });
      };
      if (missing.length === 0 && (ended || (waitsUnseen && isNew))) return finish(null);
      if (waitsUnseen || message.state === "preview") return;
      const gone: MemberOutcome = { is: "skipped", note: `No pull request appeared for ${names(missing)}.`, tell: "no_pull_request" };
      // A session that can't be seen to stop can't be reminded either. It said that it was done.
      if (standing.unseen) return round.settle(live, gone);
      if (!standing.quiet) return;
      if (progress.reminders >= REMINDERS) {
        return missing.length > 0 ? round.settle(live, gone) : finish("The session didn't react to this step, so its last changes may not be in the pull request.");
      }
      this.remind(live, round, action, progress, missing.map((look) => ({ ...look, base: null })));
    });
  }

  private look(round: RoundContext, slots: readonly string[]): Promise<RepoLook[]> {
    return this.parts.look({ cwd: round.session?.cwd ?? round.binding.sessionCwd, task: round.task, since: round.run.createdAt, slots });
  }

  /** GitHub couldn't be asked. While it has paused this computer, waiting costs no try. */
  private notAnswered(row: ResultRow, round: RoundContext, unknown: ReadonlyArray<Extract<RepoLook, { is: "unknown" }>>): void {
    const now = this.engine.now();
    const paused = Math.max(0, ...unknown.map((look) => look.pausedUntil ?? 0));
    if (paused > now) return round.settle(row, { is: "retry", at: paused, error: "GitHub's limit for this computer is used up" });
    const tries = progressOf(this.store.results.get(row.id)!).tries + 1;
    const at = retryAt(tries, now);
    if (at === null) return round.settle(row, { is: "skipped", note: `Pull request not confirmed, because ${unknown.length > 0 ? "GitHub couldn't be reached" : "the repository couldn't be read"}.` });
    this.note(row.id, { tries });
    round.settle(row, { is: "retry", at, error: unknown.length > 0 ? `it didn't answer for ${names(unknown)}` : "the repository couldn't be read" });
  }

  private async adopt(round: Pick<RoundContext, "binding" | "task">, found: ReadonlyArray<Extract<RepoLook, { is: "found" }>>): Promise<void> {
    for (const { pr, root } of found) {
      if (pr.state !== "open") continue;
      await this.parts.adopt?.(pr, { binding: round.binding, root, task: round.task }).catch((error: unknown) => {
        console.error("workflows v2: a pull request could not be handed to Inspector", error);
      });
    }
  }

  private done(row: ResultRow, round: RoundContext, progress: StepProgress): void {
    round.settle(row, { is: "passed", ...(progress.note ? { note: progress.note } : {}) });
  }

  // ---- after the run ----

  /** A finished run without its pull request still picks it up when it appears. */
  watch(run: RunRow, binding: BindingRow): void {
    const row = this.store.resultsOf(run.id).find((item) => item.round === run.round && progressOf(item).tell);
    const session = this.engine.sessionOf(binding);
    if (!row || !session || this.busy.has(row.id)) return;
    const progress = progressOf(row);
    const now = this.engine.now();
    // While it works, its pull request may be a moment away. Ask once it has stopped.
    const key = `${session.lastActivity ?? 0}:${session.prUrl ?? ""}`;
    if (session.state !== "idle" || (progress.looked?.key === key && now < progress.looked.at + V2_TIMES.prWatch())) return;
    const task = this.engine.taskOf(binding);
    this.once(row.id, async () => {
      this.note(row.id, { looked: { key, at: now } });
      const looks = await this.parts.look({ cwd: session.cwd ?? binding.sessionCwd, task, since: run.createdAt, slots: progress.slots });
      const found = looks.flatMap((look) => (look.is === "found" ? [look] : []));
      this.engine.setPullRequests(run.id, found.map((look) => look.pr));
      if (looks.some((look) => look.is === "missing" || look.is === "unknown")) return;
      if (found.length === 0) return;
      await this.adopt({ binding, task }, found);
      this.note(row.id, { tell: undefined });
      this.engine.pullRequestAppeared(run.id);
    });
  }

  // ---- bookkeeping ----

  private messagesOf(row: ResultRow): MessageRow[] {
    return this.store.messagesOf(row.runId).filter((message) => message.nodeId === row.nodeId && message.round === row.round);
  }

  private note(rowId: string, patch: Partial<StepProgress>): void {
    const row = this.store.results.get(rowId);
    if (row) this.store.results.update(rowId, { parts: { ...progressOf(row), ...patch }, updatedAt: this.engine.now() });
  }

  private once(rowId: string, work: () => Promise<void>): void {
    if (this.busy.has(rowId) || this.engine.isStopped) return;
    const done = work()
      .catch((error: unknown) => console.error("workflows v2: a step could not be looked at", error))
      .finally(() => {
        this.busy.delete(rowId);
        if (!this.engine.isStopped) this.engine.messages.pump();
      });
    this.busy.set(rowId, done);
  }
}

const noGitHub = (repos: ReadonlyArray<{ name: string }>): string =>
  `${names(repos)} ${repos.length === 1 ? "has" : "have"} no GitHub repository, so ${repos.length === 1 ? "it has" : "they have"} no pull request.`;
