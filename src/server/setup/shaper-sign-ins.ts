import {
  classifyShapers, shaperSignInTarget, shaperSwitchedOn,
  type DiscoveredShaper, type ShapingConfig, type ShapingSignInView,
} from "@shared/shaping.ts";
import { SHAPER_SIGN_INS_INFO, type SetupRowView } from "@shared/setup-catalog.ts";
import { shaperSignInsStatus } from "@shared/shaping-sign-in.ts";
import { connectionId } from "../shaping/sign-in/connection.ts";

/** What the Setup read asks of shaper sign-in: every seam is a read, and none changes a sign-in. */
export interface SetupShaperSignIns {
  /** Whether `task-shaping` and `shaper-sign-in` are both on. */
  enabled(): boolean;
  /** The sign-in service's list, as the event stream carries it. */
  view(): ShapingSignInView[];
  config(): ShapingConfig;
  /** The shapers folder, scanned for this read. */
  folder(): Promise<readonly DiscoveredShaper[]>;
}

/**
 * The connection ids a switched-on shaper names: a registered shaper this build knows, or one
 * found on disk that is `ok`, that is on by the enablement rule and whose server carries an
 * `auth` marker. A shaper that is off does not make its connection a Setup row: the operator has
 * not asked for it, and a switched-off shaper is never called. In first-seen order.
 */
export function switchedOnSignInConnections(
  config: ShapingConfig,
  discovered: readonly DiscoveredShaper[],
): string[] {
  const ids: string[] = [];
  const add = (target: ReturnType<typeof shaperSignInTarget>): void => {
    if (!target) return;
    const id = connectionId(target);
    if (!ids.includes(id)) ids.push(id);
  };
  const registered = new Set<string>();
  for (const entry of classifyShapers(config)) {
    registered.add(entry.stored.id);
    if (entry.kind === "known" && shaperSwitchedOn(config, entry.shaper.id, "registered")) add(shaperSignInTarget(entry.shaper));
  }
  for (const entry of discovered) {
    // A registered shaper wins an id clash, whatever the scan reported.
    if (entry.state !== "ok" || !entry.shaper || registered.has(entry.id) || entry.shaper.id !== entry.id) continue;
    if (shaperSwitchedOn(config, entry.id, "discovered", entry.shaper.enabled)) add(shaperSignInTarget(entry.shaper));
  }
  return ids;
}

/**
 * The `shaper-sign-ins` row, or null while there is nothing to sign in to: either flag off, or
 * no switched-on shaper naming a connection. The status is the snapshot's reading of the live
 * list, satisfied when every such connection is signed in; the panel draws each connection's
 * state from the live list, so the row does not wait for a new read to follow a sign-in.
 */
export async function shaperSignInsRow(seam: SetupShaperSignIns | undefined): Promise<SetupRowView | null> {
  if (!seam?.enabled()) return null;
  let connections: string[];
  try {
    connections = switchedOnSignInConnections(seam.config(), await seam.folder());
  } catch {
    // An unreadable folder or config says nothing about a connection, so the row is left out
    // rather than reported as a gap.
    return null;
  }
  if (connections.length === 0) return null;
  return { ...SHAPER_SIGN_INS_INFO, status: shaperSignInsStatus(connections, seam.view()), signInConnections: connections };
}
