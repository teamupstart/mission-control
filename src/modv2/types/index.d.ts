// The mod's `$.state` contract, named in `plugin.json` as `types`. The engine holds every `$.state`
// key the hooks module names to it. The build expands inline type imports because Claude validates
// the packaged declaration in isolation.
//
// Each key is `Shaped`: bump the atom's `shape` tag when a value's shape changes, and a hot reload
// reads the old value as absent instead of handing new code an old shape.

declare module "claude-code" {
  interface PluginState {
    "mission-controller": {
      status: Shaped<
        | {
            health: "healthy";
            counts: { running: number; needsYou: number; backlog: number };
            kinds: { ship: number; scout: number; plan: number; bugfix: number; document: number; resident: number; pipeline: number } | null;
            // Keyed by the daemon's session kinds, which the contract does not restate: the build inlines only
            // plain shapes and `test/task-kinds.test.ts` refuses a hand-written copy of the kind set.
            sessions: { total: number; kinds: Record<string, number> } | null;
            foreman: "running" | "stopped" | "off" | null;
            daemonUrl: string;
          }
        | { health: "degraded"; degradedBy: "token" | "error" | "modApi"; daemonUrl: string }
        | { health: "connecting" | "unreachable" | "off"; daemonUrl: string }
      >;
      /** `null` until `session.start` has read the person's overrides. */
      visibility: Shaped<{ banner: boolean; inbox: boolean } | null>;
      /** A redraw counter for the launcher (hooks/launcher.ts), whose state lives in the module. */
      launcher: Shaped<number>;
      /**
       * The "Added by Mission Control" band under a started task's row (hooks/launch-band.ts): the worker
       * session recorded for each tool call, what the daemon said was added at that worker's launch (`null`:
       * the read failed), and the bands that are open by tool call. Nothing records a worker yet,
       * so it stays empty until a later change feeds it from `mctl run`.
       */
      "launch-band": Shaped<{
        workers: Record<string, string>;
        contexts: Record<string, import("../../shared/home-dispatch.ts").HomeDispatchLaunchContextSection[] | null>;
        open: string[];
        numbers: Record<string, number>;
        issued: number;
      }>;
      /**
       * The workflow band (hooks/workflow-band.ts): whether it is open, the run, stage and round the person
       * chose (`null` follows the run), and how many finished runs it lists. The runs and the detail it
       * draws live in the module.
       */
      "workflow-band": Shaped<{ isOpen: boolean; runId: string | null; stageIndex: number | null; round: number | null; history: number }>;
    };
  }
}
