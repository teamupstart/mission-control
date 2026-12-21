import { LAUNCHER_ENABLED } from "../constants.ts";
import type { ModHost } from "../host.ts";
import { runDispatchFlow, type FlowResult } from "./dispatch.ts";
import type { FlowGate } from "./gate.ts";
import type { FlowSession } from "./routes.ts";

type CommandHost = Pick<ModHost, "ask" | "notice" | "toast" | "fetch" | "fillPrompt" | "paneOpen" | "paneClose" | "paneIsOpen" | "paneState">;

/**
 * The launcher: the Start dialog as a session opens. It runs only when the registration offers
 * it and `LAUNCHER_ENABLED` is on (spike S10 or S11 answered), so with the gate off the mod
 * never opens a dialog on its own.
 */
export async function runLauncher(
  host: CommandHost,
  session: FlowSession,
  registration: { offerLauncher: boolean },
  enabled: boolean = LAUNCHER_ENABLED,
): Promise<FlowResult | null> {
  if (!enabled || !registration.offerLauncher) return null;
  return runDispatchFlow(host, session, { entry: "first-message", launcher: true });
}

/**
 * The adapter's `onLauncher` (spec 7.4): runs the launcher through the session's flow gate, so it
 * never interleaves with the command or the tool, and reports a thrown flow instead of leaving it
 * unhandled. Fire and forget, because the core never waits for the person. `register.ts` calls it
 * with the session's live host, session and gate; the fake-host tests call it the same way.
 */
export function launcherStarter(
  current: () => { host: CommandHost; session: FlowSession; gate: FlowGate } | null,
  onError: (error: unknown, session: FlowSession) => void,
): (registration: { offerLauncher: boolean }) => void {
  return (registration) => {
    const now = current();
    if (!now) return;
    void now.gate.run(() => runLauncher(now.host, now.session, registration)).catch((error: unknown) => onError(error, now.session));
  };
}
