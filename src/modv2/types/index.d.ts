// The mod's `$.state` contract, named in `plugin.json` as `types`. The engine holds every `$.state`
// key the hooks module names to it. A script file with no top-level import or export, so it ships
// beside the bundle as it is. The shapes are structural copies of `MissionStatus` (hooks/status.ts)
// and `Visibility` (hooks/visibility.ts); `atom(...)` in hooks/register.ts takes values of those types,
// so the compiler fails there if the two drift.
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
       * What the `start_dispatch` rows know: each proposal by its confirmation code, each call by its id,
       * and the rows whose brief is open. This is the one declaration: hooks/launcher-card.ts derives its
       * `CardState`, `ProposalRecord` and `CallRecord` from it, narrowing `kind` and `intent` to the task kinds and intents.
       */
      "dispatch-card": Shaped<{
        proposals: Record<string, { kind: string; title: string | null; intent: string; repo: string | null; afterWork: string | null }>;
        calls: Record<string, { type: "proposed"; code: string } | { type: "confirmed"; code: string; ok: boolean; started: boolean; line: string } | { type: "refused"; line: string }>;
        open: string[];
      }>;
      /**
       * The "Added by Mission Control" band under a started task's row (hooks/launch-band.ts): the worker
       * session each `start_dispatch` call started (from the confirm result), what the daemon said was added
       * at that worker's launch (`null`: the read failed), and the bands that are open by tool call.
       */
      "launch-band": Shaped<{
        workers: Record<string, string>;
        // Mirror HomeDispatchLaunchContextSection here. Claude loads this file in isolation.
        contexts: Record<string, {
          id: string;
          label: string;
          token: string;
          state: "sent" | "absent" | "skipped" | "degraded";
          detail: string;
          bytes: number | null;
          text: string | null;
          format: "markdown" | "text";
          note: string | null;
        }[] | null>;
        open: string[];
        numbers: Record<string, number>;
        issued: number;
      }>;
    };
  }
}
