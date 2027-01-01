import type { Session, Task } from "@shared/types.ts";
import type { Finding } from "@shared/workflow-v2/details.ts";
import type { V2MemberKind } from "@shared/workflow-v2/lists.ts";
import type { WorkflowVersion } from "@shared/workflow.ts";
import type { BindingRow, ResultRow, RoundRow, RunRow } from "../store.ts";

/** What a member may read about its round. The engine reads it fresh for every call. */
export interface RoundContext {
  binding: BindingRow;
  run: RunRow;
  round: RoundRow;
  version: WorkflowVersion;
  workflowName: string;
  session: Session | null;
  task: Task | null;
  /** Write a member's outcome. Ignored once the member's row is closed or its run is over. */
  settle(row: ResultRow, outcome: MemberOutcome): void;
  /**
   * Say when the member's own work begins and ends. Its row is `running` from the moment it is due,
   * so this is what tells a member at work from one that still waits for a slot.
   */
  atWork(row: ResultRow, on: boolean): void;
}

export type MemberOutcome =
  /** `planCut` says that a judge gave its verdict without getting all of the saved plan. */
  | { is: "passed"; note?: string; summary?: string; planCut?: true }
  | { is: "failed"; summary: string; findings: Finding[]; planCut?: true }
  /**
   * `tell` also files that card. The run doesn't wait for its answer. `unavailable` says that it
   * never got to look, because its provider failed it.
   */
  | { is: "skipped"; note: string; tell?: "no_pull_request"; unavailable?: true }
  | { is: "retry"; at: number; error: string }
  | { is: "ask"; card: "command_cant_run"; reason: string };

/** What a judge's row remembers in its `parts_json`. */
export interface JudgeParts { planCut?: true }

/** A judge, a Command or a step. `decide` starts whatever is due and reads what comes back. */
export interface StageMember {
  readonly kind: V2MemberKind;
  /** Returns at once. The outcome is written to the member's row in `workflow2_results`. */
  start(row: ResultRow, round: RoundContext): void;
  /** Runs on every sweep while the row is open, and once after a restart. */
  check(row: ResultRow, round: RoundContext): void;
  cancel(row: ResultRow): Promise<void>;
  /** Whatever it was looking up has ended. */
  settled?(): Promise<void>;
}
