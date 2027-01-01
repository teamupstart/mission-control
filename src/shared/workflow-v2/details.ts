import type { SessionActionCompletionKind, WorkflowRunSummary } from "../workflow.ts";
import type {
  V2CardKind, V2EvidenceKind, V2MemberKind, V2MessageKind, V2MessageState, V2ResultOutcome,
  V2ResultState, V2RoundStarter, V2RunResult, V2RunState, V2Wait,
} from "./lists.ts";

// What `GET /api/workflows-v2/runs/:id` returns. Phase 2 declares every field, and a field is empty
// until its phase fills it.

export interface Finding {
  title: string;
  /** What is wrong and why it matters, in the judge's words. */
  detail: string;
  path?: string;
  line?: number;
  /** The end of what a Command printed. */
  output?: string;
}

/** What a Command did in one repository. */
export interface V2CommandPart {
  repoSlot: string;
  repoName: string;
  outcome: V2ResultOutcome;
  /** The command line, or null when it never got that far. */
  command: string | null;
  exitCode: number | null;
  /** How long it ran. */
  ms: number | null;
  note: string | null;
}

/** A button's name. The daemon lists only the ones that work right now. */
export const V2_RUN_ACTIONS = [
  "submit", "stop", "rounds", "members", "feedback", "skip-step", "review-again", "download",
] as const;
export type V2RunAction = (typeof V2_RUN_ACTIONS)[number];

export interface V2ResultView {
  id: string;
  nodeId: string;
  kind: V2MemberKind;
  name: string;
  state: V2ResultState;
  outcome: V2ResultOutcome | null;
  note: string | null;
  summary: string | null;
  findings: Finding[];
  /** Set when a judge that passed earlier wasn't asked again. */
  reusedRound: number | null;
  tries: number;
  nextAt: number | null;
  error: string | null;
  /** Skipped because it couldn't run at all. Its note says why. */
  unavailable: boolean;
  runner: string | null;
  model: string | null;
  exitCode: number | null;
  /** The key of a Command's full output, for the files route. */
  outputKey: string | null;
  /** What a Command did, one entry for each repository it ran in. */
  parts: V2CommandPart[];
  startedAt: number;
  finishedAt: number | null;
}

export interface V2MemberView {
  nodeId: string;
  kind: V2MemberKind;
  name: string;
  /** For a judge: how often it may send the work back, and whether it is still on. */
  limit: number | null;
  atLimit: "skip" | "pause" | null;
  off: boolean;
  feedback: string | null;
  /** What a step waits for. Null for the others. */
  completion: SessionActionCompletionKind | null;
  /** The newest round's result, or null when this round hasn't reached it. */
  result: V2ResultView | null;
}

export interface V2CopyView {
  repoSlot: string;
  repoName: string;
  takenAt: number;
  commit: string | null;
  base: string | null;
  note: string | null;
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: string[];
  /** The key of the stored diff, for the files route. */
  diffKey: string | null;
}

export interface V2RoundView {
  round: number;
  startedBy: V2RoundStarter;
  summary: string;
  request: string;
  startedAt: number;
  finishedAt: number | null;
  copies: V2CopyView[];
  results: V2ResultView[];
}

export interface V2FindingView extends Finding { nodeId: string; judge: string; round: number }

export interface V2EvidenceView {
  id: string;
  kind: V2EvidenceKind;
  caption: string;
  label: string;
  round: number | null;
  /** Attached during an earlier run of this workflow. */
  earlier: boolean;
  bytes: number;
  mime: string;
  exitCode: number | null;
  /** The key for the files route, or null when the item was left out. */
  fileKey: string | null;
  dropped: string | null;
}

export interface V2MessageView {
  id: string;
  kind: V2MessageKind;
  state: V2MessageState;
  round: number | null;
  text: string;
  createdAt: number;
  sentAt: number | null;
}

export interface V2PullRequestView {
  repoSlot: string;
  url: string;
  number: number;
  state: "open" | "merged" | "closed";
}

export interface V2EventView { id: string; at: number; kind: string; text: string }

export interface V2CardView {
  reviewId: string;
  kind: V2CardKind;
  title: string;
  nodeId: string | null;
}

export interface WorkflowV2RunDetails {
  summary: WorkflowRunSummary;
  state: V2RunState;
  result: V2RunResult | null;
  /** When it finished or was stopped, or null while it is open. */
  endedAt: number | null;
  /** One plain sentence that says what is going on. */
  sentence: string;
  waiting: { for: V2Wait; until: number | null; text: string } | null;
  stages: V2MemberView[][];
  /** The newest first. */
  rounds: V2RoundView[];
  findings: V2FindingView[];
  evidence: V2EvidenceView[];
  messages: V2MessageView[];
  notes: string[];
  pullRequests: V2PullRequestView[];
  events: V2EventView[];
  card: V2CardView | null;
  actions: V2RunAction[];
  binding: { id: string; sessionId: string | null; sessionName: string; deliveryMode: "preview" | "live" };
  limits: { maxRepairRounds: number; extraRounds: number };
}

/** The completion a step waits for, as its row records it. Used from phase 5. */
export type V2StepCompletion = SessionActionCompletionKind;
