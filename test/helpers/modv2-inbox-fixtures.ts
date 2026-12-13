import type { HomeDispatchInbox, HomeDispatchInboxItem, HomeDispatchResident } from "../../src/shared/home-dispatch.ts";

// Inbox payloads for the modv2 inbox pane tests, each with every required field.

/** An inbox item with every required field, overridden per test. */
export function item(overrides: Partial<HomeDispatchInboxItem> & Pick<HomeDispatchInboxItem, "taskId">): HomeDispatchInboxItem {
  return {
    title: `Task ${overrides.taskId}`,
    kind: "ship",
    state: "running",
    origin: "dashboard",
    changedAt: 1_000,
    canMessage: true,
    agent: "claude",
    runtime: "sdk",
    ...overrides,
  };
}

export function inbox(items: HomeDispatchInboxItem[], needsYou: string[] = []): HomeDispatchInbox {
  return {
    items,
    needsYou,
    counts: { waiting: 0, blocked: 0, ready: 0, running: 0, queued: 0, shelved: 0, failed: 0 },
    slots: { used: 0, ceiling: 4 },
    dashboardOnly: 0,
  };
}

export function resident(overrides: Partial<HomeDispatchResident> & Pick<HomeDispatchResident, "runId">): HomeDispatchResident {
  return {
    taskId: `task-${overrides.runId}`,
    name: `Resident ${overrides.runId}`,
    builtIn: false,
    repos: 1,
    loopState: "working",
    needsYou: false,
    iteration: 1,
    nextWakeAt: null,
    pauseReason: null,
    wakeReason: null,
    runRequestedAt: null,
    contextPercent: null,
    costUsd: null,
    ...overrides,
  } as HomeDispatchResident;
}

export function run(overrides: Partial<NonNullable<HomeDispatchInboxItem["run"]>> = {}): NonNullable<HomeDispatchInboxItem["run"]> {
  return {
    workflowId: "wf-1",
    slug: "ship",
    version: 1,
    status: "running",
    phase: "review",
    step: null,
    of: null,
    checks: [],
    blockedReason: null,
    reviewers: [],
    ...overrides,
  };
}
