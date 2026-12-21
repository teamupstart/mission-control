/**
 * One dispatch flow at a time per session. A second start while a dialog or a daemon call of the
 * first is pending would interleave with it, so `run` answers `busy` instead.
 */
export interface FlowGate {
  /** Runs `flow` unless another is running; `busy` is the answer when one is. */
  run: <T>(flow: () => Promise<T>) => Promise<{ busy: false; value: T } | { busy: true }>;
}

export function createFlowGate(): FlowGate {
  let running = false;
  return {
    run: async (flow) => {
      if (running) return { busy: true };
      running = true;
      try {
        return { busy: false, value: await flow() };
      } finally {
        running = false;
      }
    },
  };
}
