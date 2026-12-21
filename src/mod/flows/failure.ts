import type { FlowSession } from "./routes.ts";

/**
 * A launcher that threw (spec 7.4): the debug log keeps the detail, and the person gets one line above
 * the prompt pointing at `/mission-control-dispatch` (drawn by the core through `show`). Nobody asked for the launcher,
 * so it says so quietly instead of adding a notice to the conversation.
 */
export function reportLauncherFailure(
  show: () => void,
  debug: (text: string) => void,
  error: unknown,
  session?: Pick<FlowSession, "live">,
): void {
  const detail = error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 4).join(" | ") : String(error);
  debug(`mission-control: the launcher threw: ${detail}`);
  if (session?.live && !session.live()) return;
  // The session's core owns the line (it is the only writer of the hint slot), so the failure is handed to it.
  show();
}
