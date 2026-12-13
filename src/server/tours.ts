import {
  TOUR_DEMO_LABEL,
  SEE_WORK_TOUR_DEMO_INTENT,
  SEE_WORK_TOUR_PREVIEW_INTENT,
  WORKFLOWS_TOUR_PREVIEW_INTENT,
} from "@shared/protocol.ts";
import { providerModelDefault } from "@shared/model.ts";
import { codexProviderModelIds } from "./harness/model-catalog-service.ts";
import type { Task } from "@shared/types.ts";
import type { MissionMcpRequirement } from "./mission-mcp.ts";
import type { CreateTaskInput } from "./tasks.ts";
import {
  VOICE_PRACTICE_CALL_SIGNS,
  VOICE_PRACTICE_LABEL,
  VOICE_PRACTICE_ROLES,
  VOICE_PRACTICE_TITLES,
  VOICE_PRACTICE_TOUR_ID,
  voicePracticeIntent,
  voicePracticeRole,
  type VoicePracticeRole,
} from "@shared/voice-practice.ts";

/** Declared in the shared protocol so browser-safe tour identity can read it too. */
export { TOUR_DEMO_LABEL };

/**
 * The two operations a tour may ask the daemon for.
 *
 * `dispatch` launches the tour's live demonstration task; `preview` creates the fixed
 * conversation a tour shows when the fleet is empty. A tour declares only the ones it uses,
 * and one it does not declare is refused rather than falling through to general dispatch.
 */
export type TourOperation = "dispatch" | "preview";

export interface TourTaskRecipe {
  /**
   * Every launch property except the repository. The browser body chooses a repo root and
   * nothing else, which is what keeps a tour route from becoming a second dispatcher.
   */
  create: Omit<CreateTaskInput, "repoRoot" | "extraRepoRoots">;
  /** Present when the recipe launches immediately. Absent leaves the task in the backlog. */
  dispatch?: { overrideDisabled: true; missionMcp: MissionMcpRequirement };
  /** The outcome recorded when this task is closed. */
  outcome: string;
  /**
   * Whether a task really is this recipe's.
   *
   * Checked before any cleanup runs, against the title, labels, and intent prefix the recipe
   * itself wrote. This is the whole reason the complete route cannot reach a task the tour
   * did not create, and it is deliberately an exact match rather than a prefix scan.
   */
  identifies: (task: Task) => boolean;
}

export interface ServerTourDefinition {
  id: string;
  /** The recipes this tour may launch, by operation. */
  operations: Partial<Record<TourOperation, TourTaskRecipe>>;
  /**
   * Recipes the tour launches through a route of its own rather than an operation, such as
   * voice practice's two agents. Listed here so the one complete route can identify and close
   * them like any other tour task.
   */
  launches?: readonly TourTaskRecipe[];
}

const SEE_WORK_DEMO: TourTaskRecipe = {
  create: {
    title: "Tour demo",
    intent: SEE_WORK_TOUR_DEMO_INTENT,
    kind: "ship",
    agent: "codex",
    get model() {
      return providerModelDefault("codex", "balanced", codexProviderModelIds());
    },
    workflowId: null,
    grillFirst: false,
    backlog: true,
    dependencies: [],
    priority: null,
    labels: [TOUR_DEMO_LABEL],
  },
  dispatch: { overrideDisabled: true, missionMcp: { tools: ["request_input"] } },
  outcome: "Tour demo",
  identifies: (task) =>
    task.title === "Tour demo" &&
    task.labels.includes(TOUR_DEMO_LABEL) &&
    task.intent.startsWith("[Mission Control See the work tour demo]"),
};

const SEE_WORK_PREVIEW: TourTaskRecipe = {
  create: {
    title: "Tour conversation",
    intent: SEE_WORK_TOUR_PREVIEW_INTENT,
    kind: "chat",
    agent: "codex",
    workflowId: null,
    grillFirst: false,
    backlog: false,
    dependencies: [],
    priority: null,
    labels: [TOUR_DEMO_LABEL, "tour-preview"],
  },
  outcome: "Tour conversation",
  identifies: (task) =>
    task.title === "Tour conversation" &&
    task.kind === "chat" &&
    task.labels.includes("tour-preview") &&
    task.intent.startsWith("[Mission Control See the work tour conversation]"),
};

/**
 * The workflows tour's temporary conversation: one fixed Chat session whose only job is to
 * exist, so the tour's binding-chip and Bind-workflow-dialog stops have a real session desk
 * to point at. It is deliberately NOT the session behind the tour's seeded demonstration
 * run - that run is fabricated with no session at all - and the tour closes it on exit
 * through the same complete route every tour task uses.
 */
const WORKFLOWS_PREVIEW: TourTaskRecipe = {
  create: {
    title: "Tour conversation",
    intent: WORKFLOWS_TOUR_PREVIEW_INTENT,
    kind: "chat",
    agent: "codex",
    workflowId: null,
    grillFirst: false,
    backlog: false,
    dependencies: [],
    priority: null,
    labels: [TOUR_DEMO_LABEL, "tour-preview"],
  },
  outcome: "Tour conversation",
  identifies: (task) =>
    task.title === "Tour conversation" &&
    task.kind === "chat" &&
    task.labels.includes("tour-preview") &&
    task.intent.startsWith("[Mission Control workflows tour conversation]"),
};

/**
 * One voice practice agent: a fixed Chat task on Claude that the Agent SDK runtime runs with the
 * scripted practice player instead of a model (`voice-practice/launch.ts`). Its intent and call
 * sign are the role's reserved one (`VOICE_PRACTICE_CALL_SIGNS`), written again by the start route.
 */
function voicePracticeRecipe(role: VoicePracticeRole): TourTaskRecipe {
  return {
    create: {
      title: VOICE_PRACTICE_TITLES[role],
      intent: voicePracticeIntent(role, VOICE_PRACTICE_CALL_SIGNS[role]),
      kind: "chat",
      agent: "claude",
      workflowId: null,
      grillFirst: false,
      backlog: false,
      dependencies: [],
      priority: null,
      labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL],
    },
    outcome: "Voice practice",
    identifies: (task) => task.labels.includes(TOUR_DEMO_LABEL) && voicePracticeRole(task) === role,
  };
}

/** Voice practice's two agents, by role: the one that answers, and the one that has stopped. */
export const VOICE_PRACTICE_RECIPES: Readonly<Record<VoicePracticeRole, TourTaskRecipe>> = Object.fromEntries(
  VOICE_PRACTICE_ROLES.map((role) => [role, voicePracticeRecipe(role)]),
) as Record<VoicePracticeRole, TourTaskRecipe>;

/**
 * Every tour the daemon will act for.
 *
 * The browser names a tour by id; this table decides what that name may do. An unknown id,
 * or an operation a tour did not declare, is refused before any task is created - so the
 * generalized route family widened the shape of the URL without widening its authority.
 */
export const SERVER_TOURS: Readonly<Record<string, ServerTourDefinition>> = {
  "see-work": {
    id: "see-work",
    operations: { dispatch: SEE_WORK_DEMO, preview: SEE_WORK_PREVIEW },
  },
  "workflows": {
    id: "workflows",
    operations: { preview: WORKFLOWS_PREVIEW },
  },
  [VOICE_PRACTICE_TOUR_ID]: {
    id: VOICE_PRACTICE_TOUR_ID,
    operations: {},
    launches: Object.values(VOICE_PRACTICE_RECIPES),
  },
};

export function serverTour(tourId: string | undefined): ServerTourDefinition | null {
  return tourId && Object.hasOwn(SERVER_TOURS, tourId) ? SERVER_TOURS[tourId]! : null;
}

/** The recipe a tour's task matches, or null when the task does not belong to that tour. */
export function tourRecipeFor(tour: ServerTourDefinition, task: Task): TourTaskRecipe | null {
  return [...Object.values(tour.operations), ...(tour.launches ?? [])].find((recipe) => recipe.identifies(task)) ?? null;
}
