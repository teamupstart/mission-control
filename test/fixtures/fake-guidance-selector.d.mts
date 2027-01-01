export interface FakeGuidanceNode {
  id: string;
  /** `global` for a global node; anything else is an ordinary node. */
  kind?: string;
  body?: string;
  task_criteria?: string;
  task_threshold?: number;
  /** Sent cut to the server's entry limit, with no digest. */
  truncated?: boolean;
  /** A display title sent on its entry. */
  title?: string;
  /** Sent whole with a wrong digest, or with none. */
  digest?: "wrong" | "missing";
}

// The request a test reads back: what the selector was sent, as sent.
export interface FakeGuidanceRequest {
  task: string;
  repo: { name: string; summary?: string; facts?: unknown };
  version?: string;
  catalog?: string;
  decisions?: Record<string, boolean>;
  evidence?: { schema: number } & Record<string, unknown>;
  continuation?: Record<string, unknown>;
  assessed_since?: string;
  [key: string]: unknown;
}

export interface FakeSelectorOptions {
  catalog?: string;
  releases?: Record<string, FakeGuidanceNode[]>;
  default?: string;
  perCall?: number;
  coverage?: boolean;
  now?: () => number;
  judge?: (node: FakeGuidanceNode, args: FakeGuidanceRequest) => boolean;
  taskJudge?: (node: FakeGuidanceNode, args: FakeGuidanceRequest) => boolean;
}

export class SelectorError extends Error {
  code: string;
  constructor(code: string, message: string);
}

export interface FakeSelector {
  handle(args: Record<string, unknown>): Record<string, unknown>;
  stats: { calls: number; repository: number; task: number; requests: FakeGuidanceRequest[] };
  set(change: Partial<Pick<FakeSelectorOptions, "default" | "perCall" | "coverage" | "judge" | "taskJudge">> & { served?: string[] }): void;
}

export function createFakeSelector(options?: FakeSelectorOptions): FakeSelector;
