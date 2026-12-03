// The Claude Code mods Mission Control ships, the one owner of their names. Both are plugins of one
// folder marketplace that `npm run build:mod` writes to `dist/mod` and setup stages to
// `{stateDir}/mod`. `mctl setup` installs exactly one of them at user scope, v2 unless asked for v1,
// and uninstalls the other, so a Claude session never runs two banners, launchers or dispatch tools.

/** The folder marketplace both plugins belong to. */
export const MOD_MARKETPLACE = "mission-control";

export const MOD_VERSIONS = ["v2", "v1"] as const;
export type ModVersion = (typeof MOD_VERSIONS)[number];

/** Each mod's plugin name: its folder in the marketplace and the first half of its plugin id. */
export const MOD_PLUGIN_NAMES: Readonly<Record<ModVersion, string>> = {
  v1: "mission-control",
  v2: "mission-controller",
};

/** What `mctl setup` installs when no `--mod` is given. */
export const DEFAULT_MOD: ModVersion = "v2";

/** The id `claude plugin install` takes, `<plugin>@<marketplace>`. */
export function modPluginId(version: ModVersion): string {
  return `${MOD_PLUGIN_NAMES[version]}@${MOD_MARKETPLACE}`;
}

export function otherMod(version: ModVersion): ModVersion {
  return version === "v2" ? "v1" : "v2";
}

export function isModVersion(value: string): value is ModVersion {
  return (MOD_VERSIONS as readonly string[]).includes(value);
}
