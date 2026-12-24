import type { SetupChecksView } from "./setup-catalog.ts";

export interface PiManagedRuntimePrerequisites {
  piCliInstalled: boolean;
  piExtensionInstalled: boolean;
}

/** The single readiness policy for selecting or dispatching Pi's managed runtime. */
export function piManagedRuntimeReady(facts: PiManagedRuntimePrerequisites): boolean {
  return facts.piCliInstalled && facts.piExtensionInstalled;
}

/** What a person is told Pi's `sdk` runtime is. "Agent SDK" is Claude's own product name. */
export const PI_SDK_LABEL = "Pi SDK";

/** Whether the dashboard may offer Pi SDK, and if not, which kind of "not". */
export type PiSdkAvailability =
  | { state: "ready" }
  | { state: "checking" }
  | { state: "check-failed"; why: string }
  | { state: "blocked"; reasons: string[] };

/**
 * Read Pi SDK availability off the dashboard's Setup reading.
 *
 * A reading that is missing, in flight or failed says nothing about what is installed, so it
 * is never reported as a blocker. A failed read is reported as failed even beside an older
 * view. A ready reading stays ready while it is read again.
 */
export function piSdkAvailability(setup: {
  view: SetupChecksView | null;
  loading: boolean;
  error: string | null;
}): PiSdkAvailability {
  const { view, loading, error } = setup;
  if (error && !loading) return { state: "check-failed", why: error };
  const piCliInstalled = view?.piCliReady === true;
  const piExtensionInstalled = view?.piExtensionReady === true;
  if (piManagedRuntimeReady({ piCliInstalled, piExtensionInstalled })) return { state: "ready" };
  if (loading) return { state: "checking" };
  if (!view) return { state: "checking" };
  const reasons: string[] = [];
  if (!piCliInstalled) {
    const status = view.rows.find((row) => row.rowId.source === "dependency" && row.rowId.id === "pi-cli")?.status;
    const why = status && "why" in status ? ` ${status.why}` : "";
    reasons.push(`Setup did not find the Pi CLI.${why}`);
  }
  if (!piExtensionInstalled) {
    // The extension check warns about a damaged or stale install and is silent about one
    // that was never made (`server/environment/pi-extension.ts`).
    const status = view.rows.find((row) => row.rowId.source === "environment-check" && row.rowId.id === "pi-extension")?.status;
    reasons.push(status && "why" in status ? status.why : "The Mission Control Pi extension is not installed.");
  }
  return { state: "blocked", reasons };
}
