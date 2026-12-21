import assert from "node:assert/strict";
import test from "node:test";

import type { TourStepContext } from "../src/web/tour/contracts.ts";
import { controllerLateTargetWatch, watchLateTargets } from "../src/web/tour/late-target.ts";
import { createTourTargetRegistry } from "../src/web/tour/target-registry.ts";
import {
  WORKFLOWS_TOUR,
  type WorkflowsTourNavigation,
  type WorkflowsTourRuntime,
} from "../src/web/tour/tours/workflows.ts";

const STRIP = "workflows:run-pipeline" as const;
const EVIDENCE = "workflows:run-evidence" as const;

function element(id: string): HTMLElement {
  return { id } as HTMLElement;
}

const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

test("the registry tells subscribers which target mounted, and stops once unsubscribed", () => {
  const registry = createTourTargetRegistry();
  const heard: string[] = [];
  const unsubscribe = registry.subscribe((id) => heard.push(id));

  registry.register(STRIP, element("strip"));
  unsubscribe();
  registry.register(EVIDENCE, element("evidence"));

  assert.deepEqual(heard, [STRIP]);
});

test("a stop left waiting is re-shown once its target mounts after the wait", async () => {
  const registry = createTourTargetRegistry();
  let waiting = true;
  let refreshes = 0;
  watchLateTargets(registry, {
    waiting: () => waiting,
    showable: () => registry.get(STRIP) !== null,
    refresh: () => {
      refreshes++;
      // A refresh that lands renders the stop without its fallback copy.
      waiting = false;
    },
  });

  registry.register(STRIP, element("strip"));
  await settle();

  assert.equal(refreshes, 1);
});

test("one commit's burst of registrations refreshes the stop once", async () => {
  const registry = createTourTargetRegistry();
  let refreshes = 0;
  watchLateTargets(registry, {
    waiting: () => true,
    showable: () => true,
    refresh: () => { refreshes++; },
  });

  registry.register(STRIP, element("strip"));
  registry.register(EVIDENCE, element("evidence"));
  registry.register(STRIP, element("replacement"));
  await settle();

  assert.equal(refreshes, 1);
});

test("registrations after the stop recovered never refresh it again", async () => {
  const registry = createTourTargetRegistry();
  let waiting = true;
  let refreshes = 0;
  watchLateTargets(registry, {
    waiting: () => waiting,
    showable: () => true,
    refresh: () => {
      refreshes++;
      waiting = false;
    },
  });

  registry.register(STRIP, element("strip"));
  await settle();
  for (let remount = 0; remount < 5; remount++) {
    registry.register(STRIP, element(`remount-${remount}`));
    await settle();
  }

  assert.equal(refreshes, 1);
});

test("a stop that is not waiting, or still cannot be shown, is left alone", async () => {
  const registry = createTourTargetRegistry();
  let refreshes = 0;
  let waiting = false;
  let showable = true;
  watchLateTargets(registry, {
    waiting: () => waiting,
    showable: () => showable,
    refresh: () => { refreshes++; },
  });

  // Showing its target already: a registration elsewhere changes nothing.
  registry.register(EVIDENCE, element("evidence"));
  await settle();
  // Waiting, but the mount was not one the stop can use yet.
  waiting = true;
  showable = false;
  registry.register(EVIDENCE, element("evidence-again"));
  await settle();

  assert.equal(refreshes, 0);
});

test("a stopped watch ignores a registration already scheduled", async () => {
  const registry = createTourTargetRegistry();
  let refreshes = 0;
  const stop = watchLateTargets(registry, {
    waiting: () => true,
    showable: () => true,
    refresh: () => { refreshes++; },
  });

  registry.register(STRIP, element("strip"));
  stop();
  await settle();
  registry.register(STRIP, element("after-stop"));
  await settle();

  assert.equal(refreshes, 0);
});

/*
 * The controller's own rule, through `controllerLateTargetWatch` - the exact predicates
 * `GuidedTourController` wires in - against REAL workflows-tour stops, with each stop's
 * element resolved the way the controller resolves it: the beat's `resolve`, else the
 * registry. Only Driver and the DOM are stood in for.
 */

type Runtime = WorkflowsTourRuntime;
type Navigation = WorkflowsTourNavigation;

const RUN_OPEN: Runtime = {
  run: { id: "tour-demo:workflows:run" },
  seedError: null,
  sessionId: "session-1",
  sessionLive: true,
  sessionError: null,
  dispatchOpen: false,
  bindingDialogOpen: false,
};

const NAVIGATION: Navigation = {
  showRuns: () => true,
  showDispatchModal: () => true,
  closeDispatch: () => {},
  showBindingChip: () => true,
  openBindingDialog: () => true,
  closeBindingDialog: () => {},
  showRun: () => true,
};

interface ControllerHarness {
  registry: ReturnType<typeof createTourTargetRegistry>;
  refreshes: () => number;
  /** Driver's popover wrapper; the controller marks it while the stop shows its fallback. */
  dataset: DOMStringMap;
  state: { active: boolean; stopping: boolean; cleanupBlocked: boolean; runtime: Runtime };
}

function controller(stopId: string): ControllerHarness {
  const registry = createTourTargetRegistry();
  const stop = WORKFLOWS_TOUR.steps.find((candidate) => candidate.id === stopId);
  assert.ok(stop, `no stop ${stopId}`);
  const beat = stop.targets[0] ?? null;
  const dataset: DOMStringMap = { tourFallback: "true" };
  const state = { active: true, stopping: false, cleanupBlocked: false, runtime: RUN_OPEN };
  let refreshes = 0;
  const context = (): TourStepContext<Runtime, Navigation> => {
    const base = {
      runtime: state.runtime,
      navigation: NAVIGATION,
      registry,
      stop,
      beat: 0,
    } as TourStepContext<Runtime, Navigation>;
    Object.defineProperty(base, "element", {
      get: () => (beat ? (beat.resolve ? beat.resolve(base) : registry.get(beat.target)) : null),
    });
    return base;
  };
  watchLateTargets(registry, controllerLateTargetWatch({
    isActive: () => state.active,
    stopping: () => state.stopping,
    cleanupBlocked: () => state.cleanupBlocked,
    popover: () => ({ wrapper: { dataset } }),
    context,
    refresh: () => {
      refreshes++;
      // A refresh that lands renders the stop's own copy, not its fallback.
      delete dataset.tourFallback;
    },
  }));
  return { registry, refreshes: () => refreshes, dataset, state };
}

test("controller wiring: the run strip mounting late re-shows the pipeline stop once", async () => {
  const harness = controller("pipeline");
  harness.registry.register(STRIP, element("strip"));
  await settle();
  harness.registry.register(STRIP, element("strip-remount"));
  await settle();
  assert.equal(harness.refreshes(), 1);
  assert.equal(harness.dataset.tourFallback, undefined);
});

test("controller wiring: a finishing tour is not re-shown when the strip mounts", async () => {
  const harness = controller("pipeline");
  harness.state.stopping = true;
  harness.registry.register(STRIP, element("strip"));
  await settle();
  assert.equal(harness.refreshes(), 0);
});

test("controller wiring: a tour whose cleanup failed is not re-shown when the strip mounts", async () => {
  const harness = controller("pipeline");
  harness.state.cleanupBlocked = true;
  harness.registry.register(STRIP, element("strip"));
  await settle();
  assert.equal(harness.refreshes(), 0);
});

test("controller wiring: an inactive Driver is not re-shown when the strip mounts", async () => {
  const harness = controller("pipeline");
  harness.state.active = false;
  harness.registry.register(STRIP, element("strip"));
  await settle();
  assert.equal(harness.refreshes(), 0);
});

test("controller wiring: a stop not showing its fallback copy is left alone", async () => {
  const harness = controller("pipeline");
  delete harness.dataset.tourFallback;
  harness.registry.register(STRIP, element("strip"));
  await settle();
  harness.dataset.tourFallback = "false";
  harness.registry.register(STRIP, element("strip-again"));
  await settle();
  assert.equal(harness.refreshes(), 0);
});

test("controller wiring: the pipeline stop with no run yet stays on its fallback", async () => {
  const harness = controller("pipeline");
  harness.state.runtime = { ...RUN_OPEN, run: null };
  harness.registry.register(STRIP, element("strip"));
  await settle();
  assert.equal(harness.refreshes(), 0);
});

test("controller wiring: a present target whose stop is not ready stays on its fallback", async () => {
  // After work's field is registered, but the stop is ready only while Dispatch is open.
  const harness = controller("after-work");
  harness.registry.register("workflows:dispatch-after-work", element("after-work"));
  await settle();
  assert.equal(harness.refreshes(), 0);

  harness.state.runtime = { ...RUN_OPEN, dispatchOpen: true };
  harness.registry.register("workflows:dispatch-after-work", element("after-work-open"));
  await settle();
  assert.equal(harness.refreshes(), 1);
});
