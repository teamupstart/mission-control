import type { HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";

/**
 * The toasts a registration answer's `trust` block earns. Pure: `register.ts` shows them and
 * remembers, for the session, that the Live delivery warning was already shown.
 *
 * - The daemon trusted the repository just now (`autoTrusted`, true on one registration only).
 * - Live delivery is off for the machine, so review feedback will not reach an agent. Said once a
 *   session, because every later registration reports the same switch.
 */
export interface TrustToasts {
  texts: string[];
  liveOffShown: boolean;
}

/** The last path segment, the name a person knows the repository by. */
function repoName(repoRoot: string): string {
  return repoRoot.split("/").filter(Boolean).pop() ?? repoRoot;
}

export function trustToasts(
  answer: Pick<HomeSessionRegistrationAnswer, "repoRoot" | "trust">,
  liveOffShown: boolean,
): TrustToasts {
  const { trust, repoRoot } = answer;
  if (!trust || !repoRoot) return { texts: [], liveOffShown };
  const texts: string[] = [];
  if (trust.autoTrusted) texts.push(`Trusted ${repoName(repoRoot)} for Mission Control workflows`);
  const warnLiveOff = !trust.liveEnabled && !liveOffShown;
  if (warnLiveOff) texts.push("Live delivery is off: review feedback won't reach agents. Turn it on in Settings > Workflows");
  return { texts, liveOffShown: liveOffShown || warnLiveOff };
}
