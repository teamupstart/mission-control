import { enableMcpTrust } from "./mcp-trust.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { HERDR_WORKERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  SETUP_SERVICE_INFO,
  type SetupServiceId,
  type SetupServicePrerequisite,
} from "@shared/setup-catalog.ts";

import { ensureBoardKey } from "../home-dispatch/herdr-board-key.ts";
import { defaultHomeDeps } from "../herdr-panels/status.ts";
import { installHerdrPanels } from "../herdr-panels/install.ts";
import { resolveMctlArgv } from "../herdr-panels/mctl.ts";
import { panelMods } from "../herdr-panels/mods.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { cmuxAppStart } from "../terminal/cmux.ts";
import { herdrServerStart } from "../terminal/herdr.ts";
import type { TerminalResult } from "../terminal/types.ts";
import { enableCmuxSocketControl } from "./cmux-config.ts";

/**
 * Add the Inbox and Sessions panels to the Herdr app: the panel mods, a \`mission-control\` layout
 * with the two tab buttons and the status bar, and the chords. Nothing is docked or opened: the
 * person switches layouts when they want it.
 */
async function herdrAppPanelsAdd(): Promise<SetupServiceStartResult> {
  // Setup lists the row only with the preview on; a request that skips the row is refused too.
  if (!featureEnabled(HERDR_WORKERS_FLAG_ID)) {
    return { ok: false, error: "Turn on Mission Control in the Herdr app in Feature flags first.", outcomeUnknown: false };
  }
  const installed = installHerdrPanels({
    ...defaultHomeDeps(),
    mctlArgv: () => resolveMctlArgv(),
    boardKey: () => ensureBoardKey(),
    panelMods,
  });
  if (!installed.ok) return { ok: false, error: installed.warnings.join(" "), outcomeUnknown: false };
  // The mods and the profile are in either way; a warning is a part the Herdr app's own files did not allow.
  return { ok: true, outcomeUnknown: false, ...(installed.warnings.length > 0 ? { note: installed.warnings.join(" ") } : {}) };
}

/**
 * Starting one local background service a Setup row asked about.
 *
 * The sibling of `install.ts`, and deliberately narrower than it. An install remedy composes
 * a command and opens it in a terminal the operator watches, because installing writes to
 * their machine and takes minutes. Starting a service does not: it is a call the daemon
 * already makes on its own during a dispatch, so it runs here and returns whether the
 * service is now answering.
 *
 * `cmux-socket-control` stretches "service" and is here anyway, because the alternative was
 * worse. It writes one value into the operator's `~/.config/cmux/cmux.json` rather than
 * starting a process - but it is the same promise every other entry makes (a named repair
 * the daemon owns end to end, no argv on the wire), and it is the ONLY repair cmux leaves
 * open: under the shipped `socketControlMode: "cmuxOnly"` every socket call is denied,
 * `reload-config` included, so there is no process to start that would fix it.
 *
 * The request carries an id and nothing else. Every starter is a function in this file, so
 * there is no argv for a browser to influence and no path by which an unknown service can
 * be named - `Record<SetupServiceId, …>` fails typecheck until a new id has one.
 */
export type SetupServiceOutcome = "started" | "refused" | "unknown";

export interface SetupServiceResult {
  ok: boolean;
  service: SetupServiceId;
  outcome: SetupServiceOutcome;
  label: string;
  detail: string;
  /** A different named repair this start needs first; see `SETUP_SERVICE_PREREQUISITES`. */
  prerequisite?: SetupServicePrerequisite;
}

/** `note` is what a started service has to add: a part it could not do, which the operator should read. */
export type SetupServiceStartResult = TerminalResult & { prerequisite?: SetupServicePrerequisite; note?: string };

export type SetupServiceStarters = Record<SetupServiceId, () => Promise<SetupServiceStartResult>>;

export const DEFAULT_SETUP_SERVICE_STARTERS: SetupServiceStarters = {
  "claude-mcp-trust": async () => enableMcpTrust("claude"),
  "codex-mcp-trust": async () => enableMcpTrust("codex"),
  "agy-mcp-trust": async () => enableMcpTrust("gemini"),
  "herdr-server": () => herdrServerStart(),
  "herdr-app-layout": () => herdrAppPanelsAdd(),
  "cmux-app": () => cmuxAppStart(),
  "cmux-socket-control": async () => {
    const written = enableCmuxSocketControl();
    if (!written.ok) return { ok: false, error: written.error, outcomeUnknown: false };
    // No reload is asked for: under `cmuxOnly` that call is refused too, and cmux picks the
    // file up by watching it. See `setup/cmux-config.ts` for where that was measured.
    return { ok: true, outcomeUnknown: false };
  },
};

export interface SetupServiceResponse {
  status: 200 | 404 | 409 | 504;
  body: SetupServiceResult;
}

/** Start the named service, reporting only what this call established. */
export async function startSetupService(
  service: SetupServiceId,
  starters: SetupServiceStarters = DEFAULT_SETUP_SERVICE_STARTERS,
  flagEnabled: (id: FeatureFlagId) => boolean = featureEnabled,
): Promise<SetupServiceResponse> {
  const { label, started, refused, flag } = SETUP_SERVICE_INFO[service];
  if (flag && !flagEnabled(flag)) {
    return {
      status: 404,
      body: {
        ok: false,
        service,
        outcome: "refused",
        label,
        detail: "This setup repair is behind a preview feature that is off.",
      },
    };
  }
  const result = await starters[service]();
  if (result.ok) {
    return {
      status: 200,
      body: {
        ok: true,
        service,
        outcome: "started",
        label,
        // The service's own sentence, because configuration repairs start no process and a
        // sentence built around the label claimed all of them did.
        detail: result.note ? `${started} ${result.note}` : started,
      },
    };
  }
  // `outcomeUnknown` is the transport saying it may have started something it could not then
  // confirm. Reporting that as a refusal would invite a second start against a server that
  // is already up, so it keeps its own outcome and the row is re-checked either way.
  const unknown = result.outcomeUnknown;
  return {
    status: unknown ? 504 : 409,
    body: {
      ok: false,
      service,
      outcome: unknown ? "unknown" : "refused",
      label,
      detail: result.error ?? refused,
      ...(result.prerequisite ? { prerequisite: result.prerequisite } : {}),
    },
  };
}
