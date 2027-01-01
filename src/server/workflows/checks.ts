import { runLocalInspector, type LocalInspectorInput } from "./local-inspector.ts";
import type { LocalInspectorReview } from "@shared/inspector-review.ts";
import { runCodeRabbit, type probeCodeRabbit } from "./coderabbit.ts";
import { commandMisfitSignal } from "./command-fit.ts";
import { DEFAULT_WORKFLOW_POLICY, WORKFLOW_COMMAND_INTERPRETERS, type CodeRabbitComparison, type CodeRabbitConfigSnapshot, type CodeRabbitReviewSummary } from "@shared/workflow.ts";
import { resolveRepoPath } from "../repos.ts";
import {
  WORKFLOW_EXECUTION_LIMITS,
  WORKFLOW_LIMITS,
  WORKFLOW_COMMAND_DEFAULT_MAX_RUNS,
  checkBlockedReason,
  checkCommandSubpath,
  effectiveWorkflowCommandTimeoutMs,
  formatCheckCommand,
  resolveWorkflowCommand,
  type WorkflowCheckHandBack,
  type WorkflowCheckOutcome,
  type WorkflowCheckSlot,
  type WorkflowCommandView,
  type WorkflowCommandArtifactDescriptor,
  type WorkflowPolicy,
} from "@shared/workflow.ts";

// What a Check node decides, and everything about that decision that does NOT need a
// process.
//
// The ladder here is the whole gate: which command applies, whether the operator authorized
// running one, whether this build can run one at all, whether the Command has any of its
// per-run budget left, and what an exit code means. Only the last rung spawns anything, and it
// is reached through `CheckRunDeps.execute` - a seam, in the `PaneDeps.pane` shape, so this
// module's rules are driven by tests with nothing installed and the execution runtime is a
// separate implementation unit that plugs in behind one function type.
//
// The budget rung is deliberately the LAST one before that spawn. Claiming a run is the only
// irreversible thing this module does, so it happens once every cheaper reason to decline has
// been ruled out; a claim taken earlier would be spent by gates that never executed anything.
//
// THE PASSING OUTCOMES ARE THE POINT. A gate nobody configured, a gate nobody authorized, a
// gate no runtime can serve, and a gate whose command has already run as often as this run
// allows are all things the operator has to be told about, and none of them is evidence
// against the change under review. Each returns a sentence and lets the graph advance; only a
// command that ran and exited non-zero fails. A shipped workflow carrying check gates has to
// be safe on a machine that configured none of them, or it is a shipped workflow that is
// broken by default.

/**
 * The answer to one claim on a Command's per-run execution budget.
 *
 * `spent` is what had been spent when the claim was refused, so the note can say how many
 * times the command actually ran rather than only that a limit exists.
 */
export interface CheckRunReservation {
  granted: boolean;
  spent: number;
  /** Return a granted claim when the attempt does not consume an execution slot. */
  release?: () => void;
}

/**
 * Why an attempt could not produce a verdict at all.
 *
 * Separated from a `failed` outcome because the engine already enforces "an infrastructure
 * problem is never a fail verdict" for Personas, and a check has strictly more ways to hit
 * one. A timeout, an out-of-memory kill, a lease that could not be taken: none of them is a
 * statement about the submission, and all of them belong on the retry-then-block path.
 */
export interface CheckInfrastructureFailure {
  kind: "infrastructure";
  failureKind?: "command_timeout";
  workingSubpath?: string;
  commandTimeoutMs?: number;
  reason: string;
  artifacts?: WorkflowCommandArtifactDescriptor[];
  review?: CodeRabbitReviewSummary;
}

export interface CheckActionRequiredFailure {
  localInspector?: LocalInspectorReview;
  kind: "action_required";
  inspectorSnapshot?: import("./local-inspector-serial.ts").SnapshotRefusal;
  retryInspectorSnapshot?: boolean;
  inspectorCondition?: "permission" | "allowance" | "snapshot";
  reason: string;
  setup?: boolean;
  review?: CodeRabbitReviewSummary;
  artifacts?: WorkflowCommandArtifactDescriptor[];
}

export type CheckResult =
  | { kind: "inspector_wait_persisted" }
  // Internal authorization travels with the exact outcome, outside the serialized payload.
  | { kind: "outcome"; outcome: WorkflowCheckOutcome; canPublish?: () => boolean }
  | CheckInfrastructureFailure
  | CheckActionRequiredFailure
  | { kind: "retryable_connection"; reason: string; review: CodeRabbitReviewSummary; artifacts?: WorkflowCommandArtifactDescriptor[] };

/** What the execution runtime is asked to do, once the ladder has decided it should run. */
export interface CheckExecutionRequest {
  /** The owning workflow engine is draining for shutdown. */
  signal?: AbortSignal;
  slot: WorkflowCheckSlot;
  /** argv, never a shell string. Nothing downstream has a shell. */
  command: string[];
  /** The repository the submission belongs to, for the runtime to resolve a checkout from. */
  repoRoot: string;
  /**
   * Where inside that checkout the command runs, relative to its root. `""` is the root.
   *
   * Present because command resolution lets a nested entry beat a repository-wide one - the
   * monorepo case, where `/repo/packages/web` overrides `/repo`. Without this the runtime
   * receives only the repository and would run the package's command at the top of the
   * tree, which for most build tools succeeds against the wrong target rather than failing
   * loudly.
   *
   * RELATIVE on purpose: the runtime runs in a pooled worktree pinned to the captured
   * commit, not in the operator's own directory, so this is joined onto whatever tree it
   * leased. See `checkCommandSubpath`.
   */
  workingSubpath: string;
  /** The commit the submission captured, or null when the capture recorded none. */
  headSha: string | null;
  /** Expected publishable content, when captured by the publication policy. */
  publicationTreeOid?: string | null;
  /** Frozen from the catalog before the attempt starts. */
  timeoutMs?: number;
  coderabbit?: CodeRabbitComparison;
  env?: NodeJS.ProcessEnv;
}

export type CheckExecutionResult =
  /** The command ran to completion and reported this. */
  | { kind: "exited"; exitCode: number; output: string; truncatedBytes: number;
      /** Supervisor scheduling and host load on failure, kept out of the command's own output. */
      scheduling?: string;
      artifacts?: WorkflowCommandArtifactDescriptor[]; review?: CodeRabbitReviewSummary;
      /**
       * Present when the run was proved but its pooled worktree could not be handed back
       * (Lease-owned slot state). The result stands; the worktree is cleaned up in the
       * background, and nothing waits on it.
       */
      handBack?: WorkflowCheckHandBack }
  /**
   * The executor decided the status without running the Command: a dependency claim failed,
   * and this change modified the claim's inputs, so the failure is the change's. `exitCode` is
   * null because nothing ran.
   */
  | { kind: "decided"; status: "failed"; note: string; exitCode: null; output: string; truncatedBytes: number }
  /** The configured executable is not there. A settings problem, not a defect. */
  | { kind: "unavailable"; note: string }
  /**
   * It could not be run, or died without answering. Never a fail.
   *
   * `ranNothing` says the Command was never started, so the run it reserved goes back: a
   * dependency claim that failed for a reason the change does not own is retried as the same
   * execution, and must not have spent one.
   */
  | (CheckInfrastructureFailure & {
    started?: boolean;
    /** Either deadline expired while the supervisor still held the launch gate. */
    supervisorTimedOut?: true;
    ranNothing?: boolean;
    /** The executor withheld the result because it could not account for the worktree. */
    cleanupFailed?: true;
  });

export type CheckExecutor = (request: CheckExecutionRequest) => Promise<CheckExecutionResult>;

/**
 * Where the session's directory sits inside its own checkout, or null when git cannot say.
 *
 * A dependency rather than a direct call because it is the one part of resolution that
 * leaves the process, and because a test asserting which package was selected should not
 * need a real monorepo on disk.
 */
export type CheckoutSubpathResolver = (
  cwd: string,
  repoRoot: string,
) => Promise<string | null>;

export interface CheckRunDeps {
  codeRabbitProbe?: typeof probeCodeRabbit;
  /** Defaults to asking git. Null is a legitimate answer and declines nested matching. */
  checkoutSubpath?: CheckoutSubpathResolver;
  /**
   * The execution runtime, or null when this build has none.
   *
   * Null is the shipped answer today and it is a first-class one, not a stub: the runtime a
   * check needs is a pooled worktree leased and pinned to the captured commit, a streaming
   * process group that can be torn down with its descendants, a durable lease registry that
   * survives a restart, and a holder-verified idempotent return. That is its own
   * implementation unit, and shipping the node with the runtime absent is honest - a check
   * reports `unavailable` with a sentence and passes, which is the identical, already-tested
   * degradation an unauthorized repository takes.
   *
   * What must NOT happen is the tempting shortcut: running the command in the binding's
   * `sessionRepoRoot`. That names the shared main repository behind a linked worktree, so on
   * the common dispatch shape - a session in a pooled tree under `~/.treehouse/` - it would
   * test an unrelated checkout and report the answer as if it were about this submission.
   */
  execute?: CheckExecutor | null;
}

/**
 * How many check commands the daemon runs at once, until an operator says otherwise.
 *
 * Small on purpose, and separate from `ReviewScheduler` on purpose. That scheduler's own
 * comment defines its membership as tool-less MODEL calls with a ceiling of three; a check
 * is a build, and one three-minute test suite sharing that budget would leave a single slot
 * for every Persona review in the daemon. The operator tunes it in Settings > Workflows
 * (`checkConcurrency`), because what a machine can build at once depends on the machine.
 */
export const DEFAULT_CHECK_CONCURRENCY = DEFAULT_WORKFLOW_POLICY.checkConcurrency;

/**
 * The check slot an attempt holds while `fn` runs, which it may give up and take back.
 *
 * A check's dependency claim can run for hours, and an install is not a build: an attempt that
 * held its slot through one would leave every other check in the daemon queued behind it. So
 * the attempt releases the slot while it claims and takes one again before its Command spawns.
 * Releasing twice, or taking back a slot still held, does nothing; whichever is held when `fn`
 * settles is returned with it.
 */
export interface CheckSlot {
  release(): void;
  reacquire(): Promise<void>;
}

type CheckQueueControls = {
  snapshot(): { active: number; limit: number; depth: number; positions: Map<string, number> };
  prioritize(attemptId: string): boolean;
};

export interface CheckScheduleOptions {
  /** Only the initial admission has an identity. Reacquisition belongs to a started check. */
  attemptId?: string;
  /** Withdraws an unstarted wait from the queue without claiming a slot. */
  signal?: AbortSignal;
}

/**
 * Runs `fn` once the shared check budget has a slot. Same shape as `ReviewScheduler`, with the
 * held slot handed to `fn`. A scheduler that hands none, such as a test's pass-through, simply
 * keeps the slot for the whole attempt.
 */
export type CheckScheduler = (<T>(
  fn: (slot?: CheckSlot) => Promise<T>,
  options?: CheckScheduleOptions,
) => Promise<T>) & Partial<CheckQueueControls>;

/**
 * The daemon's scheduler: a `CheckScheduler` whose ceiling can change while it runs.
 *
 * A lowered ceiling needs nothing: checks already running keep their slots, and nothing new is
 * admitted until the count falls below it. A raised one must reach attempts already waiting,
 * or they would sit until some unrelated check finished. Waiters therefore re-read the ceiling
 * once a second for as long as any exist, which covers every way it can change - the dashboard,
 * a session, a settings restore - without each write path having to know this scheduler.
 * `refresh` does the same read at once, for a caller that wants it sooner.
 */
export type LiveCheckScheduler = CheckScheduler & CheckQueueControls & { refresh(): void };

/** How often a waiting check looks at the ceiling again. */
const CEILING_POLL_MS = 1_000;

/** A usable ceiling, or the default for anything a bad stored value could produce. */
function usableConcurrency(value: number): number {
  return Number.isInteger(value) && value >= 1 ? value : DEFAULT_CHECK_CONCURRENCY;
}

export function createCheckScheduler(
  concurrency: number | (() => number) = DEFAULT_CHECK_CONCURRENCY,
): LiveCheckScheduler {
  const limit = (): number => usableConcurrency(typeof concurrency === "function" ? concurrency() : concurrency);
  let active = 0;
  const waiting: Array<{ attemptId?: string; wake: () => void }> = [];
  let poll: ReturnType<typeof setInterval> | null = null;
  const syncPoll = (): void => {
    if (waiting.length > 0 && !poll) {
      // Unreferenced: a daemon that is stopping must not be held open by a queue.
      poll = setInterval(admit, CEILING_POLL_MS);
      poll.unref();
    } else if (waiting.length === 0 && poll) {
      clearInterval(poll);
      poll = null;
    }
  };
  // A waiter is admitted by whoever frees capacity, in arrival order, and the slot is counted
  // for it BEFORE it wakes. A woken waiter that re-checked the count on its own could lose the
  // slot to a newcomer and rejoin the queue behind everyone who arrived after it.
  const admit = (): void => {
    const ceiling = limit();
    while (waiting.length > 0 && active < ceiling) {
      active++;
      waiting.shift()!.wake();
    }
    syncPoll();
  };
  const take = ({ signal, attemptId }: CheckScheduleOptions = {}): Promise<void> => {
    if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("Check wait aborted"));
    if (waiting.length === 0 && active < limit()) {
      active++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        const index = waiting.indexOf(waiter);
        if (index === -1) return;
        waiting.splice(index, 1);
        syncPoll();
        reject(signal?.reason ?? new Error("Check wait aborted"));
      };
      const wake = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const waiter = { attemptId, wake };
      waiting.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
      admit();
    });
  };
  const give = (): void => {
    active--;
    admit();
  };
  const schedule = async function schedule<T>(
    fn: (slot?: CheckSlot) => Promise<T>,
    options?: CheckScheduleOptions,
  ): Promise<T> {
    await take(options);
    const state: { held: boolean; taking: Promise<void> | null } = { held: true, taking: null };
    const slot: CheckSlot = {
      release() {
        if (!state.held) return;
        state.held = false;
        give();
      },
      reacquire() {
        if (state.held) return Promise.resolve();
        state.taking ??= take().then(() => {
          state.held = true;
          state.taking = null;
        });
        return state.taking;
      },
    };
    try {
      return await fn(slot);
    } finally {
      if (state.held) {
        state.held = false;
        give();
      } else if (state.taking) {
        // `fn` settled while still waiting to take a slot back; that slot is returned the
        // moment it is taken, so a waiter nobody awaits cannot keep it.
        void state.taking.then(() => slot.release());
      }
    }
  };
  return Object.assign(schedule, {
    refresh: admit,
    snapshot() {
      const positions = new Map<string, number>();
      waiting.forEach(({ attemptId }, index) => { if (attemptId) positions.set(attemptId, index + 1); });
      return { active, limit: limit(), depth: waiting.length, positions };
    },
    prioritize(attemptId: string) {
      const index = waiting.findIndex(waiter => waiter.attemptId === attemptId);
      if (index < 0) return false;
      waiting.unshift(waiting.splice(index, 1)[0]!);
      return true;
    },
  });
}

/** The sentence a build with no execution runtime gives, in one place so tests can name it. */
export const CHECK_RUNTIME_UNAVAILABLE_NOTE =
  "This build cannot run workflow Commands yet, so the gate was recorded and passed.";
const encoder = new TextEncoder();

function outcome(
  slot: WorkflowCheckSlot,
  status: WorkflowCheckOutcome["status"],
  note: string,
  over: Partial<WorkflowCheckOutcome> = {},
): CheckResult {
  return {
    kind: "outcome",
    outcome: {
      status,
      slot,
      command: null,
      exitCode: null,
      output: "",
      truncatedBytes: 0,
      artifacts: [],
      timeoutMs: null,
      note,
      ...over,
    },
  };
}

/**
 * Keep the LAST `maxBytes` UTF-8 bytes, because a failing build's useful lines are its last ones.
 *
 * A compiler prints its summary at the end and a test runner prints its failures there; a
 * head-biased clip of a 40,000-line build log is 4,000 bytes of dependency resolution.
 */
export function tailBounded(
  text: string,
  maxBytes: number,
): { text: string; droppedBytes: number } {
  const totalBytes = encoder.encode(text).byteLength;
  if (totalBytes <= maxBytes) return { text, droppedBytes: 0 };
  const kept: string[] = [];
  let keptBytes = 0;
  for (const scalar of [...text].reverse()) {
    const scalarBytes = encoder.encode(scalar).byteLength;
    if (keptBytes + scalarBytes > maxBytes) break;
    kept.push(scalar);
    keptBytes += scalarBytes;
  }
  return {
    text: kept.reverse().join(""),
    droppedBytes: totalBytes - keptBytes,
  };
}

function checkOutcomeNote(command: readonly string[], suffix: string): string {
  const printed = formatCheckCommand(command);
  const commandLimit = WORKFLOW_EXECUTION_LIMITS.verdictSummary - suffix.length - 2;
  if (printed.length <= commandLimit) return `\`${printed}\`${suffix}`;
  let prefix = printed.slice(0, Math.max(0, commandLimit - 1));
  const last = prefix.charCodeAt(prefix.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) prefix = prefix.slice(0, -1);
  return `\`${prefix}…\`${suffix}`;
}

/**
 * The session's directory relative to the root of the checkout it is standing in.
 *
 * `resolveRepoPath` already expresses a path against the repository that owns its tree -
 * which is exactly this question for a pooled worktree, whose own root is not the
 * repository. Reused rather than reimplemented so Settings and resolution agree about what
 * "inside the repository" means; they were two answers to one question before.
 */
async function defaultCheckoutSubpath(cwd: string, repoRoot: string): Promise<string | null> {
  const resolved = await resolveRepoPath(cwd);
  if (!resolved) return null;
  // A cwd whose repository is not this session's says nothing about this session.
  if (trimTrailingSlash(resolved.repoRoot) !== trimTrailingSlash(repoRoot)) return null;
  return checkCommandSubpath(resolved.repoRoot, resolved.path);
}

function trimTrailingSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/** `1 time` / `3 times`, so the skip note reads as a sentence rather than a field dump. */
function runCount(runs: number): string {
  return runs === 1 ? "once" : `${runs} times`;
}

/**
 * Decide one Check node.
 *
 * `cwd` and `repoRoot` are both taken because a binding records both and they answer
 * different halves of the same question - see `resolveWorkflowCommand`.
 */
export interface RunCheckInput {
    localInspector?: LocalInspectorInput;
    slot: WorkflowCheckSlot;
    coderabbit?: {
      yaml?: CodeRabbitConfigSnapshot;
      dirty: boolean;
      retryAt?: number;
      incompleteReview?: boolean;
      priorCleanReview?: { attemptId: string; review: CodeRabbitReviewSummary };
      readRunsSpent?: () => number;
      comparison: () => Promise<CodeRabbitComparison>;
    };
    /**
     * This slot's entry in the Global Command catalog, or null when the caller has none.
     *
     * Handed IN rather than looked up. Resolution is a pure function of the catalog entry
     * and the session's location, and a runtime that queried SQLite for it would be a second
     * reader of a catalog the daemon already owns - and one no test could drive.
     */
    command: WorkflowCommandView | null;
    /**
     * Authorisation, separately. It is asked AFTER resolution and it is not a property of
     * the command: the same argv is authorised in one repository and not in another.
     */
    policy: Pick<WorkflowPolicy, "checksEnabled" | "repoAllowlist">;
    /**
     * Claim one execution of this Command against its run budget, or null when the caller is
     * not running inside a workflow run.
     *
     * A CALLBACK rather than a number, and it is called at the exact moment the ladder decides
     * to spawn. The budget belongs to the Command, so two check nodes naming the same slot
     * share it and can be deciding at the same time; a count handed in beforehand would have
     * been read before either of them ran and would let both through. Handing in the claim
     * itself keeps this module the one that decides, while the caller owns where the durable
     * record of that decision lives.
     *
     * Null declines the budget rule entirely, which is what a caller with no run - a probe, a
     * test of the resolution ladder - genuinely means. It is NOT a reservation that failed.
     */
    reserveRun: (() => CheckRunReservation) | null;
    cwd: string | null;
    repoRoot: string | null;
    headSha: string | null;
    publicationTreeOid?: string | null;
}

export async function runCheck(
  input: RunCheckInput,
  deps: CheckRunDeps = {},
): Promise<CheckResult> {
  const { slot, policy } = input;
  if (WORKFLOW_COMMAND_INTERPRETERS[slot] === "inspector") return runLocalInspector(input);
  if (WORKFLOW_COMMAND_INTERPRETERS[slot] === "coderabbit") return runCodeRabbit(input, deps);

  // Unconfigured is asked FIRST, before consent. A repository nobody wrote a command for is
  // not a repository the operator failed to authorize, and telling them to switch checks on
  // would send them to a setting that would change nothing.
  // Derived BEFORE resolution, because a nested entry can only be chosen by comparing the
  // session's position inside its own checkout - see `resolveWorkflowCommand`'s third
  // applicability route. Null (no cwd, no repository, or git could not say) declines nested
  // matching and lands on the repository-wide entry, which is the safe direction.
  const checkoutSubpath = input.cwd && input.repoRoot
    ? await (deps.checkoutSubpath ?? defaultCheckoutSubpath)(input.cwd, input.repoRoot)
    : null;
  const resolved = resolveWorkflowCommand(
    input.command,
    { cwd: input.cwd, repoRoot: input.repoRoot, checkoutSubpath },
  );
  if (!resolved) {
    return outcome(
      slot,
      "skipped",
      `No ${slot} Command is configured for this machine or repository, so this gate was `
      + "skipped.",
    );
  }
  const command = resolved.command;
  const commandSource = resolved.source;

  const blocked = checkBlockedReason(policy, input.cwd, input.repoRoot);
  if (blocked) {
    return input.command?.onUnavailable === "block"
      ? { kind: "action_required", reason: blocked }
      : outcome(slot, "unavailable", blocked, { command, commandSource });
  }

  // A configured command with no repository to run it in cannot be located, and guessing one
  // is how a gate ends up testing somebody else's checkout.
  if (!input.repoRoot) {
    const reason =
      "This session reported no repository, so there was nowhere to run the command.";
    return input.command?.onUnavailable === "block"
      ? { kind: "action_required", reason }
      : outcome(
      slot,
      "unavailable",
      reason,
      { command, commandSource },
    );
  }

  const execute = deps.execute ?? null;
  if (!execute) {
    return input.command?.onUnavailable === "block"
      ? { kind: "action_required", reason: CHECK_RUNTIME_UNAVAILABLE_NOTE }
      : outcome(slot, "unavailable", CHECK_RUNTIME_UNAVAILABLE_NOTE, { command, commandSource });
  }

  // THE LAST RUNG BEFORE THE SPAWN, and that position is the invariant rather than a
  // preference: reaching it is what SPENDS a run, so every refusal above it - an unconfigured
  // slot, an unauthorized repository, a session with no repository, and a build that cannot
  // execute a command at all - costs the Command nothing.
  //
  // The runtime check in particular has to come first. A reservation taken before it would be
  // claimed and then thrown away on every platform that cannot run Commands, and a later round
  // or a sibling gate on a machine that CAN run them would be refused as `budget_spent` for
  // executions that never happened. That is the budget counting opportunities, which is
  // exactly what it must not do.
  //
  // The claim is made here rather than merely tested here, because two gates naming this slot
  // decide concurrently: `reserveCheckRun` counts and records in one synchronous transaction,
  // so the second to ask sees the first. There is deliberately no await between this line and
  // the spawn below - anything inserted between them would be work done under a claim that
  // might still be abandoned.
  const reservation = input.reserveRun ? input.reserveRun() : null;
  if (reservation && !reservation.granted) {
    const allowed = Math.max(
      WORKFLOW_LIMITS.commandMaxRunsMin,
      input.command?.maxRuns ?? WORKFLOW_COMMAND_DEFAULT_MAX_RUNS,
    );
    const reason =
      `The ${slot} Command already ran ${runCount(reservation.spent)} in this workflow run, `
      + `which is the most its ${allowed === 1 ? "limit of one run" : `limit of ${allowed} runs`} `
      + "allows.";
    if (input.command?.onBudgetExhausted === "block") {
      return { kind: "action_required", reason: `${reason} Raise the run allowance, then retry.` };
    }
    return outcome(
      slot,
      "budget_spent",
      `${reason} This gate was skipped rather than running it again. CI still runs it `
      + "against the merge commit.",
      { command, commandSource },
    );
  }

  const result = await execute({
    slot,
    command,
    repoRoot: input.repoRoot,
    // Carried by the entry that WON, not derived from the binding, so a nested monorepo
    // override runs where it was configured rather than at the top of the repository - and a
    // global default, which names no repository, runs at the checkout root.
    workingSubpath: resolved.workingSubpath,
    headSha: input.headSha,
    ...(input.publicationTreeOid ? { publicationTreeOid: input.publicationTreeOid } : {}),
    timeoutMs: effectiveWorkflowCommandTimeoutMs(input.command!),
  });
  if (result.kind === "infrastructure") {
    if (result.ranNothing) reservation?.release?.();
    return { kind: "infrastructure", reason: result.reason, artifacts: result.artifacts,
      commandTimeoutMs: result.commandTimeoutMs, workingSubpath: resolved.workingSubpath,
      ...(result.commandTimeoutMs ? { failureKind: "command_timeout" } : {}) };
  }
  if (result.kind === "unavailable") {
    reservation?.release?.();
    return input.command?.onUnavailable === "block"
      ? { kind: "action_required", reason: result.note }
      : outcome(slot, "unavailable", result.note, { command, commandSource });
  }
  if (result.kind === "decided") {
    // The Command never started, so the run it reserved goes back.
    reservation?.release?.();
    const bounded = tailBounded(result.output, WORKFLOW_EXECUTION_LIMITS.checkOutput);
    return outcome(slot, result.status, result.note, {
      command,
      commandSource,
      workingSubpath: resolved.workingSubpath,
      output: bounded.text,
      truncatedBytes: result.truncatedBytes + bounded.droppedBytes,
    });
  }

  const bounded = tailBounded(result.output, WORKFLOW_EXECUTION_LIMITS.checkOutput);
  // The runtime counts the bytes it dropped while streaming; this only adds what the final
  // clip dropped on top. Summing rather than overwriting is what keeps the figure exact
  // instead of reporting the last truncation as if it were the only one.
  const truncatedBytes = result.truncatedBytes + bounded.droppedBytes;
  const handBack = result.handBack ? { handBack: result.handBack } : {};
  return result.exitCode === 0
    ? outcome(slot, "passed", checkOutcomeNote(command, " passed."), {
        command,
        commandSource,
      workingSubpath: resolved.workingSubpath,
        exitCode: 0,
        output: bounded.text,
        truncatedBytes,
        artifacts: result.artifacts ?? [],
        timeoutMs: effectiveWorkflowCommandTimeoutMs(input.command!),
        ...handBack,
      })
    : outcome(slot, "failed", checkOutcomeNote(command, ` exited ${result.exitCode}.${result.scheduling ? " " + result.scheduling : ""}`), {
        command,
        commandSource,
      workingSubpath: resolved.workingSubpath,
        // Truncated output came from a command that ran: a launcher's refusal is a few lines.
        misfitSignal: truncatedBytes > 0 ? null : commandMisfitSignal(command, bounded.text),
        exitCode: result.exitCode,
        output: bounded.text,
        truncatedBytes,
        artifacts: result.artifacts ?? [],
        timeoutMs: effectiveWorkflowCommandTimeoutMs(input.command!),
        ...handBack,
      });
}
