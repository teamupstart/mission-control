// Types for the agent-agnostic hook bridge, mirroring `hooks/install-checks.d.mts`.
//
// The module itself has to stay .mjs: the installed hook command is `node <path> <event>`
// with a bare external node - no tsx, no bundler - so the TypeScript side (the tests) gets
// its types from here.

import type { PullRequestEdit } from "./pr-command.mjs";

/** The hook JSON on stdin, or "" when there is none (a TTY, or a slow writer). */
export function readStdin(): Promise<string>;

/**
 * An explicit daemon decision on a prompt or tool call. Ordinary events and failures
 * return `null`, which callers read as "carry on".
 */
export interface HookDecision {
  decision?: string;
  reason?: string;
}

/** POST one already-mapped event, answering the daemon's decision or `null` to carry on. */
export function postHookEvent(body: unknown): Promise<HookDecision | null>;

export function pullRequestEditRefusal(
  command: unknown, agent: string, sessionId: unknown, cwd: string,
): Promise<string | null> | null;

export function checkPullRequestEdit(edit: PullRequestEdit, agent: string, sessionId: string, cwd: string): Promise<string | null>;
