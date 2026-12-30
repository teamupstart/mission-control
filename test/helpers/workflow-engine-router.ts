import type { WorkflowManager } from "../../src/server/workflows/manager.ts";
import {
  WorkflowEngineRouter,
  wrapWorkflowManager,
  type WorkflowEnginePort,
  type WorkflowMovePort,
  type WorkflowRouterRegistry,
} from "../../src/server/workflow-engines/index.ts";

const EMPTY_TEST_REGISTRY: WorkflowRouterRegistry = {
  getSession: () => undefined,
  taskForSession: () => undefined,
  getTask: () => undefined,
  workEpisodeForTask: () => null,
};

/** Wrap a real V1 `WorkflowManager` in a `WorkflowEngineRouter` for tests. */
export function testRouterForManager(
  manager: WorkflowManager,
  registry: WorkflowRouterRegistry = EMPTY_TEST_REGISTRY,
): WorkflowEngineRouter {
  return wrapWorkflowManager(manager, registry);
}

/**
 * Construct a real `WorkflowEngineRouter` backed by a typed `WorkflowEnginePort` test double.
 *
 * Every unspecified method returns a neutral, empty answer. Tests supply typed
 * `WorkflowEnginePort` overrides directly rather than legacy `WorkflowManager` shapes.
 */
export function createTestWorkflowRouter(
  overrides: Partial<Omit<WorkflowEnginePort, "move">> & {
    move?: Partial<WorkflowMovePort>;
  } = {},
  registry: WorkflowRouterRegistry = EMPTY_TEST_REGISTRY,
): WorkflowEngineRouter {
  const { move: moveOverrides, ...portOverrides } = overrides;
  const move: WorkflowMovePort = {
    pinned: () => [],
    unchanged: () => true,
    messageInFlight: () => false,
    beforeMove: async () => {},
    move: () => () => {},
    abandon: () => {},
    ...moveOverrides,
  };
  const port: WorkflowEnginePort = {
    engine: "v1",
    start: () => {},
    stop: async () => {},
    hasInFlightWork: () => false,
    facts: () => null,
    launchBlock: () => null,
    bind: () => ({ ok: false, reason: "not_found", message: "Not found" }),
    updateBinding: () => ({ ok: false, reason: "not_found", message: "Not found" }),
    unbind: () => ({ ok: false, reason: "not_found", message: "Not found" }),
    bindings: () => [],
    bindingSummaries: () => [],
    checkout: () => null,
    ownership: () => null,
    planOwner: () => ({ owner: "skill" }),
    assignmentBlock: () => null,
    claimCompletion: async () => ({
      claimed: false,
      reason: "no_binding",
    }),
    stageEvidence: async () => ({
      generation: 0,
      images: [],
      artifacts: [],
      coverage: [],
    }),
    registeredEvidence: async () => null,
    ownsLastPrompt: () => false,
    reset: () => null,
    move,
    pullRequests: {
      read: async (_session, input) => ({
        repoSlot: input.repoSlot,
        workflow: false,
        writing: { version: 1, source: "shipped", digest: "", markdown: "" },
      }),
      createProblem: () => null,
      editProblem: async () => null,
    },
    runs: () => [],
    submittedSessions: () => [],
    repeatOffenders: () => [],
    cancel: () => ({ ok: false, reason: "not_found", message: "Not found" }),
    mergeGate: async () => "none",
    ...portOverrides,
  };
  return new WorkflowEngineRouter(port, null, registry);
}
