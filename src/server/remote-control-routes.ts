import type { Context, Hono } from "hono";

import { REMOTE_CONTROL_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { offersSdkRemoteControl, remoteControlTerminalCommand } from "@shared/harness-capabilities.ts";
import { SetRemoteControlSchema } from "@shared/protocol.ts";
import {
  REMOTE_CONTROL_SDK_MISSING,
  REMOTE_CONTROL_TERMINAL_BUSY,
  REMOTE_CONTROL_TERMINAL_SENT,
  terminalAtPrompt,
} from "@shared/remote-control.ts";
import { defaultPaneDeps, paneAcceptsPrompt, sendText, type ActionResult, type PaneDeps } from "./actions.ts";
import { disabledFeatureResponse } from "./feature-flags/index.ts";
import { parseBody } from "./http-body.ts";
import type { Registry } from "./registry.ts";
import { isSystemResidentTask } from "./residents/store.ts";
import { residentRemoteControlOn } from "@shared/residents.ts";
import type { SdkSupervisor } from "./sdk/supervisor.ts";
import { isOperatorDashboardRequest, sessionControlCallerRefusal } from "./session-control.ts";

/** Why a profile save from anywhere but the dashboard may not turn "Remote Control on while running" on. */
export const RESIDENT_REMOTE_CONTROL_OPERATOR_ONLY = "Only the operator can turn Remote Control on for a resident.";

/**
 * A resident profile save that turns "Remote Control on while running" on (`before` is the
 * current revision, or null for a new profile) must come from the operator's dashboard, through
 * the same operator-context check as the Remote Control routes. Keeping it on, or turning it off,
 * is anyone's edit.
 */
export function residentRemoteControlSaveRefusal(
  c: Context,
  before: { remoteControl?: { onWhileRunning?: boolean } } | null | undefined,
  after: { remoteControl?: { onWhileRunning?: boolean } },
): Response | null {
  if (!residentRemoteControlOn(after) || (before && residentRemoteControlOn(before))) return null;
  return operatorOnly(c, RESIDENT_REMOTE_CONTROL_OPERATOR_ONLY);
}

/** Copilot is not in this release (D27): its session refuses Remote Control in these words. */
export const REMOTE_CONTROL_COPILOT_REFUSAL = "Remote Control is not available for Copilot.";

export interface RemoteControlRouteDeps {
  registry: Registry;
  sdkSessions: SdkSupervisor | undefined;
  /** Pane access for Send /remote-control; tests pass a scripted pane. */
  paneDeps?: PaneDeps;
}

/**
 * The repository's existing operator-context checks: a caller carrying an agent marker is refused
 * as the session-control routes refuse it (`sessionControlCallerRefusal`), and so is a request that
 * does not look like the dashboard's own page (`isOperatorDashboardRequest`), such as a bare `curl`
 * from a session's shell. A context check, not a credential: a local process that sends no agent marker
 * and sets the dashboard's headers itself is served as the dashboard (docs/security.md).
 */
export function operatorOnly(c: Context, sentence: string): Response | null {
  const refusal = sessionControlCallerRefusal(c);
  if (refusal === "forbidden") return c.json({ ok: false, error: refusal }, 403);
  if (refusal || !isOperatorDashboardRequest(c)) return c.json({ ok: false, error: sentence }, 403);
  return null;
}

/**
 * Remote Control routes (`remote-control` preview), behind the operator-context gate above. There is
 * no MCP tool that turns Remote Control on or off, and a caller identified as an agent, including
 * one a phone user is steering, is refused.
 *
 * - `POST /api/sessions/:id/remote-control` `{ enabled }`: a live Agent SDK session on a harness
 *   whose capability includes `remoteControl`. Answers `{ ok, state, url? }`.
 * - `POST /api/sessions/:id/remote-control/terminal`: types the harness's own `/remote-control` into
 *   a terminal session at its prompt. Mission Control does not track the terminal's state.
 */
export function registerRemoteControlRoutes(app: Hono, deps: RemoteControlRouteDeps): void {
  const { registry } = deps;

  app.post("/api/sessions/:id/remote-control", async (c) => {
    const disabled = disabledFeatureResponse(c, REMOTE_CONTROL_FLAG_ID);
    if (disabled) return disabled;
    const refused = operatorOnly(c, "Only the operator can turn Remote Control on or off.");
    if (refused) return refused;
    const parsed = await parseBody(c, SetRemoteControlSchema);
    if (!parsed.ok) return parsed.res;
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ ok: false, error: "no such session" }, 404);
    if (session.task?.id && isSystemResidentTask(session.task.id)) {
      return c.json({ ok: false, error: REMOTE_CONTROL_COPILOT_REFUSAL }, 409);
    }
    if (!offersSdkRemoteControl(session.agent, session.runtime)) {
      return c.json({ ok: false, error: "Remote Control is available for Claude Code sessions on the Agent SDK only." }, 409);
    }
    const supervisor = deps.sdkSessions;
    if (!supervisor?.handleFor(session.id) || session.state === "exited" || session.state === "stopping") {
      return c.json({ ok: false, error: "This session is not running." }, 409);
    }
    if (!supervisor.offersRemoteControl(session.id)) return c.json({ ok: false, error: REMOTE_CONTROL_SDK_MISSING }, 409);
    try {
      const result = await supervisor.setRemoteControl(session.id, parsed.data.enabled);
      return c.json(result.state === "on"
        ? { ok: true, state: "on", ...(result.url ? { url: result.url } : {}) }
        : { ok: true, state: "off" });
    } catch (error) {
      // The CLI's own words, verbatim (`SessionRemoteControl.error`). They never carry the link.
      return c.json({ ok: false, error: error instanceof Error ? error.message : String(error) }, 409);
    }
  });

  app.post("/api/sessions/:id/remote-control/terminal", async (c) => {
    const disabled = disabledFeatureResponse(c, REMOTE_CONTROL_FLAG_ID);
    if (disabled) return disabled;
    const refused = operatorOnly(c, "Only the operator can turn Remote Control on.");
    if (refused) return refused;
    const session = registry.getSession(c.req.param("id"));
    if (!session) return c.json({ ok: false, error: "no such session" }, 404);
    const command = remoteControlTerminalCommand(session.agent, session.runtime);
    if (!command) return c.json({ ok: false, error: "This session has no /remote-control command." }, 409);
    if (!terminalAtPrompt(session)) return c.json({ ok: false, error: `${REMOTE_CONTROL_TERMINAL_BUSY}.` }, 409);
    const paneDeps = deps.paneDeps ?? defaultPaneDeps;
    const ready: ActionResult = await paneAcceptsPrompt(session, paneDeps);
    if (!ready.ok) return c.json({ ok: false, error: ready.error ?? `${REMOTE_CONTROL_TERMINAL_BUSY}.` }, 409);
    // Typed and submitted the way the harness's `/clear` is (`sendText`), not pasted: a slash
    // command is a keystroke command, and a bracketed paste of one is text in the composer.
    // Re-read at each write, not from the snapshot above: a turn that started while the pane was
    // probed must stop both the typed command and its Enter.
    const sent = await sendText(session, command, true, paneDeps, () => {
      const live = registry.getSession(session.id);
      return live && terminalAtPrompt(live) ? null : `${REMOTE_CONTROL_TERMINAL_BUSY}.`;
    });
    if (!sent.ok) return c.json({ ok: false, error: sent.error ?? "The command could not be typed." }, 409);
    return c.json({ ok: true, message: REMOTE_CONTROL_TERMINAL_SENT });
  });
}
