import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { SHAPER_SIGN_IN_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { guidanceMatchingFlagsOn } from "../guidance/selector.ts";
import { optsInToGuidanceMatching } from "@shared/guidance-matching.ts";
import { PORT } from "@shared/harness-runtime.mjs";
import {
  classifyShapers, shaperSignInTarget, ShapingSignInConfigSchema,
  type DiscoveredShaper, type Shaper, type ShapingConfig, type ShapingSignInConfig, type SignInTarget,
} from "@shared/shaping.ts";
import { getAppConfig, hasAppConfigRow, setAppConfig } from "../../db.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../../feature-flags/index.ts";
import { discoverShapers } from "../discovery.ts";
import { getShapingConfig, onShapingConfigChanged } from "../index.ts";
import { connectionId } from "./connection.ts";
import { begin, discover, exchange, refresh, revoke } from "./flow.ts";
import { createShaperSignInService, type SignInRegistrations, type SignInUse } from "./service.ts";
import { createSignInStore } from "./store.ts";
import { configureGuidanceSignInGenerations, guidanceSignInHooks } from "../guidance/sign-in-epoch.ts";

/** The route the authorization server sends the browser back to. Served by the daemon (Phase 6). */
export const SIGN_IN_CALLBACK_PATH = "/api/shaping/sign-in/callback";

/** The loopback redirect URI every registration names. A changed port is a new redirect URI. */
export function signInRedirectUri(port: number = PORT): string {
  return `http://127.0.0.1:${port}${SIGN_IN_CALLBACK_PATH}`;
}

/** Shaper sign-in runs only while `task-shaping` and `shaper-sign-in` are both on. */
export function shaperSignInEnabled(): boolean {
  return featureEnabled("task-shaping") && featureEnabled(SHAPER_SIGN_IN_FLAG_ID);
}

/**
 * `app_config` key `shaping.signIn`: the client registrations and the signed-out connections.
 * A missing row is the empty value. A row that is not JSON, or does not match the schema, is
 * unreadable (null), never empty: it may list sign-outs, so the service fails closed on it.
 */
export const appConfigSignInRegistrations: SignInRegistrations = {
  read(): ShapingSignInConfig | null {
    const raw = getAppConfig(APP_CONFIG_ENTRIES.shapingSignIn);
    if (raw === undefined) return hasAppConfigRow(APP_CONFIG_ENTRIES.shapingSignIn) ? null : ShapingSignInConfigSchema.parse({});
    const parsed = ShapingSignInConfigSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  },
  write(value) {
    setAppConfig(APP_CONFIG_ENTRIES.shapingSignIn, ShapingSignInConfigSchema.parse(value));
  },
};

/** The daemon's one sign-in service. Phase 5's transports and Phase 6's routes reach it here. */
export const shaperSignIns = createShaperSignInService({
  store: () => createSignInStore({ warn: (message) => console.warn(`[shaping] ${message}`) }),
  flow: { discover, begin, exchange, refresh, revoke },
  registrations: appConfigSignInRegistrations,
  redirectUri: signInRedirectUri(),
  enabled: shaperSignInEnabled,
  onEnabledChanged: (listener) => onFeatureFlagsChanged(() => listener()),
  // Cached guidance's per-sign-in epoch, only while the integration is active for the connection.
  ...guidanceSignInHooks((connection) => guidanceEpochActive(connection)),
});

// Cached guidance trusts an epoch only under the connection's current sign-in generation.
configureGuidanceSignInGenerations((connection, options) => shaperSignIns.guidanceGeneration(connection, options));

/**
 * The connections the known shapers name: every registered shaper this build knows and every
 * runnable manifest the folder holds, whether switched on or not, grouped by connection.
 */
export function signInUses(config: ShapingConfig, discovered: readonly DiscoveredShaper[]): SignInUse[] {
  const uses = new Map<string, { target: SignInTarget; shapers: string[] }>();
  const add = (id: string, target: SignInTarget | null) => {
    if (!target) return;
    const key = connectionId(target);
    const entry = uses.get(key) ?? { target, shapers: [] };
    if (!entry.shapers.includes(id)) entry.shapers.push(id);
    uses.set(key, entry);
  };
  const registered = new Set<string>();
  for (const entry of classifyShapers(config)) {
    registered.add(entry.stored.id);
    if (entry.kind === "known") add(entry.shaper.id, shaperSignInTarget(entry.shaper));
  }
  for (const entry of discovered) {
    if (entry.state !== "ok" || !entry.shaper || registered.has(entry.id)) continue;
    add(entry.id, shaperSignInTarget(entry.shaper));
  }
  return [...uses.values()];
}

let lastScan: readonly DiscoveredShaper[] = [];

/**
 * The sign-in connections of selectors opted in to guidance matching, while the preview flag and
 * Task shaping are on. Empty otherwise, so a sign-in touches no guidance cache with the feature off.
 */
export function guidanceSignInConnections(config: ShapingConfig, discovered: readonly DiscoveredShaper[], flagsOn: boolean): Set<string> {
  const connections = new Set<string>();
  if (!flagsOn) return connections;
  const add = (shaper: Shaper) => {
    if (!optsInToGuidanceMatching(shaper)) return;
    const target = shaperSignInTarget(shaper);
    if (target) connections.add(connectionId(target));
  };
  const registered = new Set<string>();
  for (const entry of classifyShapers(config)) {
    registered.add(entry.stored.id);
    if (entry.kind === "known") add(entry.shaper);
  }
  for (const entry of discovered) {
    if (entry.state === "ok" && entry.shaper && !registered.has(entry.id)) add(entry.shaper);
  }
  return connections;
}

async function guidanceEpochActive(connection: string): Promise<boolean> {
  // The same two switches a launch reads (`guidanceMatchingFlagsOn`), so the two never disagree.
  const flagsOn = guidanceMatchingFlagsOn();
  if (!flagsOn) return false;
  const config = getShapingConfig();
  const discovered = await discoverShapers({ config }).catch(() => lastScan);
  return guidanceSignInConnections(config, discovered, true).has(connection);
}

/**
 * Tells the service what a scan of the shapers folder found. The daemon scans once at start;
 * Settings' own reads of the folder (Phase 6) report here too, so a config change later is
 * combined with the folder's latest scan.
 */
export function noteShaperFolderScan(discovered: readonly DiscoveredShaper[]): void {
  lastScan = discovered;
  if (shaperSignInEnabled()) shaperSignIns.setInUse(signInUses(getShapingConfig(), lastScan));
}

/**
 * Starts the service and keeps its connections in use current while both flags are on: from
 * the stored config and one scan of the shapers folder, and again on every config change with
 * the folder's last scan. While either flag is off nothing is read. Returns the stop the
 * daemon awaits at shutdown.
 */
export function startShaperSignIns(): () => Promise<void> {
  let stopConfig: (() => void) | null = null;
  let scanned = false;
  const reconcile = (): void => {
    if (!shaperSignInEnabled()) {
      stopConfig?.();
      stopConfig = null;
      return;
    }
    if (stopConfig) return;
    stopConfig = onShapingConfigChanged((config) => shaperSignIns.setInUse(signInUses(config, lastScan)));
    shaperSignIns.setInUse(signInUses(getShapingConfig(), lastScan));
    if (scanned) return;
    scanned = true;
    discoverShapers().then(noteShaperFolderScan, (error: unknown) => {
      console.warn("[shaping] sign-in could not read the shapers folder:", error instanceof Error ? error.message : String(error));
    });
  };
  const stopFlags = onFeatureFlagsChanged(reconcile);
  reconcile();
  shaperSignIns.start();
  return async () => {
    stopFlags();
    stopConfig?.();
    stopConfig = null;
    await shaperSignIns.stop();
  };
}
