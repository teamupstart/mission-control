import { HOME_DISPATCH_OFFERED_KINDS } from "../../src/shared/dispatch-options.ts";
import type { ModHost } from "../../src/mod/host.ts";
import { runDispatchFlow, type FlowResult } from "../../src/mod/flows/dispatch.ts";
import type { FlowSession } from "../../src/mod/flows/routes.ts";

type FlowHost = Parameters<typeof runDispatchFlow>[0] & Pick<ModHost, "ask">;

/**
 * Starts the v1 dispatch flow the way a typed brief used to: nothing starts at Start, a kind and its
 * words start at After work, and any other text is a brief that starts at Kind. The command that
 * parsed this is gone; the flow it started is what the tests cover.
 */
export function startFlow(host: FlowHost, session: FlowSession, text: string): Promise<FlowResult> {
  const trimmed = text.trim();
  if (trimmed === "") return runDispatchFlow(host, session, { entry: "first-message" });
  const words = trimmed.split(/\s+/);
  const first = words[0]!.toLowerCase();
  const kind = words.length > 1 ? HOME_DISPATCH_OFFERED_KINDS.find((candidate) => candidate === first) : undefined;
  if (kind) return runDispatchFlow(host, session, { entry: "command", kind, words: trimmed.slice(words[0]!.length).trimStart() });
  return runDispatchFlow(host, session, { entry: "command", words: trimmed });
}
