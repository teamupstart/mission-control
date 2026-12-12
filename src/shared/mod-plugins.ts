// The Claude Code mods Mission Control knows, the one owner of their names. v2 is the only one it
// ships: `npm run build:mod` writes it to the folder marketplace in `dist/mod`, setup stages that to
// `{stateDir}/mod` and installs it at user scope. v1 is retired: it is neither built into nor listed
// by that marketplace, and setup uninstalls a user-scope v1 wherever it finds one, so a Claude
// session never runs two banners, launchers or dispatch tools.

/** The folder marketplace the shipped mod belongs to. */
export const MOD_MARKETPLACE = "mission-control";

/** Every mod a machine may have installed: the shipped one first, then the retired one setup removes. */
export const MOD_VERSIONS = ["v2", "v1"] as const;
export type ModVersion = (typeof MOD_VERSIONS)[number];

/** Each mod's plugin name: its folder in the marketplace and the first half of its plugin id. */
export const MOD_PLUGIN_NAMES: Readonly<Record<ModVersion, string>> = {
  v1: "mission-control",
  v2: "mission-controller",
};

/** The one mod Mission Control builds, stages and installs. */
export const SHIPPED_MOD = "v2" satisfies ModVersion;

/** The retired mod: never built into the marketplace or installed; setup uninstalls it when it finds it. */
export const RETIRED_MOD = "v1" satisfies ModVersion;

/** The id `claude plugin install` takes, `<plugin>@<marketplace>`. */
export function modPluginId(version: ModVersion): string {
  return `${MOD_PLUGIN_NAMES[version]}@${MOD_MARKETPLACE}`;
}
