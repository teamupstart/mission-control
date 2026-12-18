import type { TourStepContext } from "./contracts.ts";
import type { TourTargetRegistry } from "./target-registry.ts";

/** Whether the beat has an element to spotlight at all - a centered stop needs none. */
export function stopIsPresent<Runtime, Navigation>(
  context: TourStepContext<Runtime, Navigation>,
): boolean {
  return context.element !== null || context.stop.centered === true;
}

/**
 * Whether the stop's own preconditions hold. Deliberately independent of presence: a stop
 * whose Next opens the very surface it points at is usable before that surface mounts.
 */
export function stopIsReady<Runtime, Navigation>(
  context: TourStepContext<Runtime, Navigation>,
): boolean {
  return context.stop.ready ? context.stop.ready(context) : stopIsPresent(context);
}

/** What the tour controller knows about its own run, read live on every check. */
export interface ControllerLateTargetState<Runtime, Navigation> {
  /** Whether Driver is still running the tour. */
  isActive: () => boolean;
  /** Whether the tour is finishing, or its cleanup failed and waits on Retry cleanup. */
  stopping: () => boolean;
  cleanupBlocked: () => boolean;
  /** Driver's current popover, whose wrapper carries `data-tour-fallback` while it waits. */
  popover: () => { wrapper: { dataset: DOMStringMap } } | null;
  /** The context of the stop the controller intends to show. */
  context: () => TourStepContext<Runtime, Navigation>;
  refresh: () => void;
}

/**
 * The controller's late-target rule, built from its live state.
 *
 * Kept here rather than inline in the controller so the exact predicates it runs are the ones
 * the unit suite checks: a finishing, cleanup-blocked, or inactive tour is never re-shown, a
 * stop not on its fallback copy is never re-shown, and a stop whose target is present but
 * whose own preconditions fail stays on its fallback.
 */
export function controllerLateTargetWatch<Runtime, Navigation>(
  state: ControllerLateTargetState<Runtime, Navigation>,
): LateTargetWatch {
  return {
    waiting: () => state.isActive() && !state.stopping() && !state.cleanupBlocked()
      && state.popover()?.wrapper.dataset.tourFallback === "true",
    showable: () => {
      const context = state.context();
      return stopIsPresent(context) && stopIsReady(context);
    },
    refresh: state.refresh,
  };
}

export interface LateTargetWatch {
  /** Whether the open stop is showing its fallback copy because it had nothing to frame. */
  waiting: () => boolean;
  /** Whether the open stop could frame its target and drop that copy right now. */
  showable: () => boolean;
  /** Re-render the open stop. Called at most once per burst of registrations. */
  refresh: () => void;
}

/**
 * Re-show a stop whose target mounted after the tour stopped waiting for it.
 *
 * Driver waits a bounded time for a stop's element and then renders the stop's fallback copy.
 * Nothing about the runtime changes when a slow surface (a run reader still fetching its
 * record) mounts later, so without this the stop keeps saying "opening" over a target that is
 * already on screen.
 *
 * The guard is what keeps this from looping: it refreshes only a stop that is showing its
 * fallback AND can now be shown, and a refresh that lands drops the fallback, so every later
 * registration is ignored. Registrations arrive in bursts during one React commit; they are
 * coalesced into one check after the commit, when every ref in it has registered.
 */
export function watchLateTargets(
  registry: TourTargetRegistry,
  watch: LateTargetWatch,
): () => void {
  let scheduled = false;
  let active = true;
  const unsubscribe = registry.subscribe(() => {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      if (active && watch.waiting() && watch.showable()) watch.refresh();
    });
  });
  return () => {
    active = false;
    unsubscribe();
  };
}
