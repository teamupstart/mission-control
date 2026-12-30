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
      visibility: Shaped<{ banner: boolean; inbox: boolean; hints: boolean } | null>;
      /** A redraw counter for the launcher (hooks/launcher.ts), whose state lives in the module. */
      launcher: Shaped<number>;
      /**
       * A redraw counter for the agent setup row (hooks/repo-setup.ts), whose state lives in the
       * module: it is the process's, so a `/clear` never brings the row back.
       */
      "repo-setup": Shaped<number>;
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
       * The parts a person opened in a `get_launch_context` row (hooks/launch-context-row.ts), by
       * `<tool call id>:<part>`, oldest first and capped. Display only.
       */
      "launch-context-row": Shaped<{ open: string[] }>;
      /**
       * The workflow band (hooks/workflow-band.ts): whether it is open, the selected tab, its run and
       * any stage or round choices for that run, and the history limit. The fetched tabs and detail
       * live in the module.
       */
      "workflow-band": Shaped<{
        isOpen: boolean;
        tabId: string | null;
        runId: string | null;
        stageIndex: number | null;
        round: number | null;
        history: number;
      }>;
      /**
       * The retro band (hooks/retro-band.ts): whether it is open, the tab and list cursors, the `+ Any task`
       * filter, how many finished retros it lists, and the decisions held per review version until Submit.
       */
      "retro-band": Shaped<{
        isOpen: boolean;
        selected: string | null;
        memoryAt: Record<string, number>;
        filter: string;
        anyAt: number;
        history: number;
        answers: Record<string, Record<string, { decision: "commit" | "skip" | "rewrite"; text: string | null; via: string | null }>>;
      }>;
      /** What the retro band draws of the daemon: the last answer of `GET /dispatch/retros`, how the poll went, and the note under each retro the person started. */
      "retro-band-data": Shaped<{
        band: import("../../shared/home-dispatch-retro-band.ts").HomeDispatchRetroBand;
        loaded: boolean;
        problem: string | null;
        now: number;
        notes: Record<string, { tone: "ok" | "error"; text: string; sticky: boolean }>;
      }>;
      /** The memory open in the retro reader pane (hooks/retro-band.ts), or null. */
      "retro-reader": Shaped<{ retroId: string; memoryId: string; editing: boolean; note: string | null } | null>;
      /** The editor the reader may hand the terminal to: how it was found, and whether the terminal has refused it. */
      "retro-editor": Shaped<{ command: string[] | null; via: string; noHandoff: string | null }>;
    };
  }
}
