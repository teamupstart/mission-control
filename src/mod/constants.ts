import { MOD_PLUGIN_NAMES } from "../shared/mod-plugins.ts";

/** The v1 mod's plugin name (spec 7.10: `mission-control@mission-control`), owned by `src/shared/mod-plugins.ts`. */
export const MOD_NAME = MOD_PLUGIN_NAMES.v1;

/**
 * `modApi` in `plugin.json` (spec 7.10a). It changes whenever a daemon route or registration
 * field the mod reads changes in a way an older mod cannot use. Version 8's routes are 1; 2 adds the `skipped` stage tone, which a mod built for 1
 * cannot draw.
 */
export const MOD_API = 2;

/** The pane's id for `$.ui.open` and the `ui.render` matcher (spec 7.10). */
export const PANE_REQUEST_ID = "mission";

/** How often the mod asks the daemon for the inbox (and, while not connected, for health), in ms. */
export const POLL_INTERVAL_MS = 5000;

/**
 * How long one daemon request may take before the mod treats the daemon as down. `$.http.fetch` has
 * no deadline of its own, and the poll runs one tick at a time, so a request that never settles would
 * stop the glance layer for the rest of the session. Generous on purpose: a confirm that starts a task
 * waits for the launch, and reporting "down" for a slow start would mislead the person.
 */
export const DAEMON_REQUEST_DEADLINE_MS = 30_000;

declare const __MOD_VERSION__: string | undefined;

/**
 * The mod's own version, written into the bundle by `build:mod` (`define`). The registration
 * sends it as `clientVersion` so the daemon's banner can say the two differ. A source run
 * (tests) has no definition and reads `0.0.0-dev`.
 */
export const MOD_VERSION: string = typeof __MOD_VERSION__ === "string" ? __MOD_VERSION__ : "0.0.0-dev";

/** The command the mod registers (spec 7.11). */
export const DISPATCH_COMMAND = "mission-dispatch";

/** The tool the mod registers (spec 7.20). Claude Code names a plugin's tool `mcp__{plugin}__{tool}`. */
export const DISPATCH_TOOL = "start_dispatch";
export const DISPATCH_TOOL_ID = `mcp__${MOD_NAME}__${DISPATCH_TOOL}`;

/**
 * Whether the launcher (the Start dialog offered as a session opens, spec 7.4) may run. It is on
 * because its merge gate (spike S10 or S11) is met. The dated spike results, with their Commonroom
 * record, are in docs/plans/headless-mode-implementation/plan.md section 0.3. The daemon still
 * decides per session (`offerLauncher`), and everything stays inert with the headless-mode flag off.
 */
export const LAUNCHER_ENABLED = true;
