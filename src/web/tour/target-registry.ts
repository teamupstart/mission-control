import type { GuidedTourId } from "./contracts.ts";

/**
 * How long a registered owner lives.
 *
 * `page` targets are ordinary chrome - the Line, the Board, the Dispatch form - and the one
 * rendered owner is always the right one. `task` targets are rendered once per session or
 * task, so the tour's own demo task has to be named before one can be chosen; see
 * `useTourTaskTargetRef`. `run` targets are the same shape one level along: rendered once per
 * workflow run, so the run a tour selected has to be named before one can be chosen; see
 * `useTourRunTargetRef`.
 *
 * Both narrow scopes resolve through the SAME active-run record on the host - one field per
 * kind of resource a tour can single out, never a second registry or a second context.
 */
export type TourTargetScope = "page" | "task" | "run";

/**
 * Every semantic target, grouped by the tour that owns it.
 *
 * Namespacing is what lets two tours both want a target called `line` without either one
 * spotlighting the other's. The scope beside each name replaces what used to be a hardcoded
 * allow-list inside the task-scoped hook: a target is task-scoped because it says so here,
 * not because a literal union in a hook signature happened to list it.
 */
export const TOUR_TARGET_NAMESPACES = {
  "see-work": {
    "line": "page",
    "board": "page",
    "session-detail": "page",
    "dispatch": "page",
    "dispatch-modal": "page",
    "dispatch-kind": "page",
    "dispatch-input": "page",
    "dispatch-workflow": "page",
    "dispatch-submit": "page",
    "demo-task": "task",
    "review-modal": "task",
    "session-actions": "task",
    "complete-modal": "task",
  },
  "library": {
    "library-page": "page",
    "persona-rail": "page",
    "persona-chips": "page",
    "persona-guidance": "page",
    "persona-primary-action": "page",
    "action-rail": "page",
    "action-contract": "page",
    "action-instruction": "page",
    "command-default": "page",
    "command-overrides": "page",
    "command-save": "page",
    "workflow-rail": "page",
    "workflow-surface-toggle": "page",
    "workflow-publish": "page",
    "workflow-pipeline-strip": "page",
    "workflow-bind": "page",
    "run-pipeline-strip": "page",
    "run-worklist": "page",
    /**
     * The one Library target whose owner is rendered per RUN rather than per page.
     *
     * A session's Workflows tab and every Board tile draw the same ladder component, so
     * "the ladder" names several rendered owners at once. Its scope is `run`: only the
     * owner drawn for the run this tour run selected registers, exactly as a `task` target
     * registers only the owner belonging to the task a run created.
     */
    "session-workflow-ladder": "run",
  },
  /**
   * The workflows tour's targets follow one run's lifecycle rather than one page: the
   * dispatch modal's After work field, a session's binding chip, the Bind workflow dialog,
   * and then the Runs page's own reading surfaces - the stage strip, the Evidence pane and
   * its readiness strip, the round scrubber, the Completion pane, and the state filter
   * chips. All of them are page-scoped: each has exactly one rendered owner at a time, and
   * the stage-level beats resolve INSIDE the registered strip rather than owning targets of
   * their own, so the strip's registration is the only handle the run pipeline gives up.
   */
  "workflows": {
    "dispatch-modal": "page",
    "dispatch-after-work": "page",
    "binding-chip": "page",
    "bind-dialog": "page",
    "run-pipeline": "page",
    "run-evidence": "page",
    "run-readiness": "page",
    "run-rounds": "page",
    "run-completion": "page",
    "run-filters": "page",
    "run-filter-all": "page",
  },
  /**
   * Setup's targets are the PATH to two panels, not a reading of either: the gear that opens
   * Settings, the rail row that opens Setup, the dependency list to work through, Re-check,
   * then the rail row that opens Trust, its grant matrix, and the row that adds a repository
   * to it. Three of them therefore live outside both panels, in the top bar and the Settings
   * rail, which is the whole point - an operator who has never opened either one has to be
   * shown where it is before its rows mean anything.
   *
   * Both halves are this tour's, and neither belongs to a `trust` namespace of its own: a
   * namespace is owned by the TOUR that spotlights it, not by the panel that renders it, and
   * only this tour walks these seven.
   *
   * There is no per-family target, and not only because a step could select one first: only
   * the chosen family's rows are ever mounted, and this tour deliberately hands each panel
   * over rather than walking the families - or the grants - one at a time.
   */
  "setup": {
    "settings-gear": "page",
    "settings-tab": "page",
    "dependencies": "page",
    "recheck": "page",
    "trust-tab": "page",
    "trust-matrix": "page",
    "trust-add": "page",
  },
  /**
   * Residents' targets are two surfaces and the way between them: the Residents page where a
   * profile is read and authored - its rail, the New button, the open editor and the editor's
   * Duplicate and Launch buttons - then the top bar's Residents button and the drawer it opens,
   * with the drawer's Pin. The Agent Shepherd row and the editor's Loop section are resolved
   * INSIDE the registered rail and editor rather than owning targets of their own, the way the
   * workflows tour reads stages inside its strip: they are one row and one section of a list
   * the page already draws.
   *
   * The Residents button is registered by App rather than by the dock that renders it,
   * because Settings > Display draws a second, preview top bar whose dock would otherwise
   * overwrite the real one's registration.
   */
  "residents": {
    "rail": "page",
    "new": "page",
    "editor": "page",
    "duplicate": "page",
    "launch": "page",
    "topbar-button": "page",
    "drawer": "page",
    "drawer-pin": "page",
  },
} as const satisfies Record<GuidedTourId, Readonly<Record<string, TourTargetScope>>>;

type Namespaces = typeof TOUR_TARGET_NAMESPACES;

/** `<tour>:<name>` for every declared target. A typo cannot type-check. */
export type TourTargetId = {
  [Tour in keyof Namespaces]: `${Tour & string}:${keyof Namespaces[Tour] & string}`;
}[keyof Namespaces];

/** The targets whose declared scope is `Scope`. Derived, never restated. */
type ScopedTargetId<Scope extends TourTargetScope> = {
  [Tour in keyof Namespaces]: {
    [Name in keyof Namespaces[Tour]]: Namespaces[Tour][Name] extends Scope
      ? `${Tour & string}:${Name & string}`
      : never;
  }[keyof Namespaces[Tour]];
}[keyof Namespaces];

/** Only the targets whose declared scope is `task`. */
export type TourTaskTargetId = ScopedTargetId<"task">;

/** Only the targets whose declared scope is `run`. */
export type TourRunTargetId = ScopedTargetId<"run">;

export const TOUR_TARGET_IDS: readonly TourTargetId[] = Object.entries(TOUR_TARGET_NAMESPACES)
  .flatMap(([tour, names]) => Object.keys(names).map((name) => `${tour}:${name}` as TourTargetId));

const SCOPES = new Map<string, TourTargetScope>(
  Object.entries(TOUR_TARGET_NAMESPACES).flatMap(([tour, names]) =>
    Object.entries(names).map(([name, scope]) => [`${tour}:${name}`, scope as TourTargetScope]),
  ),
);

/** The declared scope of a target, or null when nothing declares it. */
export function tourTargetScope(id: string): TourTargetScope | null {
  return SCOPES.get(id) ?? null;
}

/** The tour that owns a namespaced target id. */
export function tourTargetOwner(id: string): GuidedTourId | null {
  const tour = id.slice(0, id.indexOf(":"));
  return tour in TOUR_TARGET_NAMESPACES ? (tour as GuidedTourId) : null;
}

export interface TourTargetRegistry {
  get(id: TourTargetId): HTMLElement | null;
  register(id: TourTargetId, element: HTMLElement): () => void;
  /**
   * Hear about every registration, with the id that just mounted.
   *
   * A tour stop waits only so long for its target, and a surface that mounts after that wait
   * (a run reader still fetching its record) would otherwise leave the stop on its waiting
   * copy for good. Only mounts are announced: a target leaving is already handled by the
   * runtime reconcile that unmounted it.
   */
  subscribe(listener: (id: TourTargetId) => void): () => void;
}

export function createTourTargetRegistry(): TourTargetRegistry {
  const targets = new Map<TourTargetId, { element: HTMLElement; token: symbol }>();
  const listeners = new Set<(id: TourTargetId) => void>();

  return {
    get(id) {
      return targets.get(id)?.element ?? null;
    },
    register(id, element) {
      const token = Symbol(id);
      targets.set(id, { element, token });
      for (const listener of listeners) listener(id);
      return () => {
        if (targets.get(id)?.token === token) targets.delete(id);
      };
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
