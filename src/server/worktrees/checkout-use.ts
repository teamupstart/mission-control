/**
 * Who still uses a finished task's checkout: the one ownership rule task worktree retention
 * applies, over facts its caller gathered. `TaskManager` feeds it the daemon's live inventory;
 * the read-only cleanup report (`scripts/worktree-cleanup-dry-run.ts`) feeds it a snapshot of the
 * same tables and sessions. Keeping the rule here, and only here, means the two apply the same
 * rule to what each can see. They can still decide differently: the snapshot cannot see SDK
 * launches, terminal resources or homes in flight, captures sessions at one moment, runs no Git
 * or process scan, and the report classifies retention rows and leases with its own summary
 * rules. Its answers are an estimate for review; retention's live proofs decide.
 *
 * A user path holds a checkout only when it is the checkout or lies inside it
 * (`worktreeUsedBy`). An agent whose working folder merely contains every checkout, such as
 * one started at `/` or `~`, does not. Directory grants, other tasks' reservations and check
 * leases overlap in either direction (`worktreePathsOverlap`), since each of them can reach
 * anything below what it names.
 */
import { worktreePathsOverlap, worktreeUsedBy } from "./use-reservation.ts";

export interface CheckoutUseSession {
  id: string;
  /** The session owns this task's resources: its session, SDK launch, terminal or home. */
  ownsTask: boolean;
  /** Its canonical cwd, Git root and workspace root. */
  paths: readonly string[];
}

export interface CheckoutUseSdkSession {
  taskId: string | null;
  /** Its canonical cwd. */
  cwd: string;
  /** Its canonical granted directories, or null when none were ever recorded. */
  extraDirs: readonly string[] | null;
}

export interface CheckoutUseFacts {
  taskId: string;
  /** The checkout's canonical paths. */
  paths: readonly string[];
  /** Every tracked session. */
  sessions: readonly CheckoutUseSession[];
  /** The task's work episode's session, if it has one. */
  episodeSessionId: string | null;
  /** Canonical cwds of discovered agents with no card. */
  hiddenCwds: readonly string[];
  /** Canonical paths every other task owns or reserves, one list per task. */
  otherTasks: readonly (readonly string[])[];
  /** SDK sessions that are live or may resume. */
  sdkSessions: readonly CheckoutUseSdkSession[];
  /** Unresolved session transfers, with their canonical cwd. */
  transfers: readonly { taskId: string | null; cwd: string }[];
  /** Canonical paths workflow checks still lease. */
  checkLeasePaths: readonly string[];
}

export const CHECKOUT_USE_REASONS = {
  session: "a tracked session still uses a checkout",
  otherTask: "another task owns or reserves a checkout",
  sdk: "an embedded session still holds a checkout or may resume there",
  transfer: "a session transfer still reserves a checkout",
  check: "a workflow check still leases a checkout",
} as const;

/** Why the checkout is still in use, or null when nothing the facts name holds it. */
export function checkoutUseBlocker(facts: CheckoutUseFacts): string | null {
  const { paths } = facts;
  if (facts.sessions.some((session) => session.ownsTask || facts.episodeSessionId === session.id ||
      worktreeUsedBy(paths, session.paths)) || worktreeUsedBy(paths, facts.hiddenCwds)) {
    return CHECKOUT_USE_REASONS.session;
  }
  if (facts.otherTasks.some((other) => worktreePathsOverlap(paths, other))) return CHECKOUT_USE_REASONS.otherTask;
  if (facts.sdkSessions.some((row) => row.taskId === facts.taskId || row.extraDirs === null ||
      worktreeUsedBy(paths, [row.cwd]) || worktreePathsOverlap(paths, row.extraDirs))) {
    return CHECKOUT_USE_REASONS.sdk;
  }
  if (facts.transfers.some((transfer) => transfer.taskId === facts.taskId || worktreeUsedBy(paths, [transfer.cwd]))) {
    return CHECKOUT_USE_REASONS.transfer;
  }
  if (worktreePathsOverlap(paths, facts.checkLeasePaths)) return CHECKOUT_USE_REASONS.check;
  return null;
}
