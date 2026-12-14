/**
 * What this daemon calls its Mission Control things in the Herdr app: the layout, the mod and
 * the space, all from one place.
 *
 * A second daemon on the same machine, such as `npm run dev:headless-mode` beside the
 * installed app, sets `MISSION_HERDR_APP_LABEL` (`dev`) so its install sits beside the
 * operator's instead of over it: `mission-control-dev` and **Mission Control (dev)**. Each
 * layout's tree then reads the daemon that wrote it.
 */
export interface MissionControlNames {
  /** The sidebar layout an earlier build wrote, by file name, which the board install removes. */
  layout: string;
  /** The mod's folder under the Herdr app's `mods/`, which the layout block names. */
  mod: string;
  /** The space's name, the tree's heading and the title on its notifications. */
  title: string;
}

const BASE = "mission-control";
const TITLE = "Mission Control";

/**
 * The names for `env`. A label is reduced to lowercase letters, digits and dashes, so any label
 * that was set yields names of its own: a label never falls back to the operator's names.
 */
export function missionControlNames(env: NodeJS.ProcessEnv = process.env): MissionControlNames {
  const raw = (env.MISSION_HERDR_APP_LABEL ?? "").trim();
  if (!raw) return { layout: BASE, mod: BASE, title: TITLE };
  const label = raw.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "other";
  return { layout: `${BASE}-${label}`, mod: `${BASE}-${label}`, title: `${TITLE} (${label})` };
}
