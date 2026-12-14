/**
 * Every component the mod draws, and whether each is shown. Adding a component is one entry in
 * `COMPONENTS`; its `userConfig` field, its slash command and the all-components command follow.
 *
 * Shown = the person's override (kept in `$.store`, so it holds across sessions) when there is one,
 * else the `userConfig` setting, else the component's `shownByDefault`. `/mission-control reset`
 * drops the overrides. The inbox is a pane, so it starts hidden: a pane nobody asked for takes
 * columns from the chat. Notices (the toasts, and the pane opening itself for a new ask) start off
 * too, so a session shows just the banner until the person asks for more.
 */
export const COMPONENTS = {
  banner: {
    command: "mission-control-banner",
    description: "Show or hide the Mission Control banner above the prompt",
    shownByDefault: true,
  },
  inbox: {
    command: "mission-control-inbox",
    description: "Show or hide the Mission Control inbox pane beside the chat",
    shownByDefault: false,
  },
  notices: {
    command: "mission-control-notices",
    description: "Show or hide Mission Control's toasts, and the inbox opening itself when something needs you",
    shownByDefault: false,
  },
} as const;

export type Component = keyof typeof COMPONENTS;
export const COMPONENT_NAMES = Object.keys(COMPONENTS) as Component[];

export type Visibility = Record<Component, boolean>;
export type VisibilityOverrides = Partial<Visibility>;

/** The `$.store` key the overrides live under. */
export const OVERRIDES_STORE_KEY = "visibility-overrides";

export const ALL_COMMAND = {
  name: "mission-control",
  description: "Show, hide or reset every Mission Control component",
  argumentHint: "[on|off|reset]",
} as const;

/** Moves the keyboard to the inbox pane, opening the pane first when it is hidden. */
export const FOCUS_COMMAND = {
  name: "mission-control-focus",
  description: "Focus the Mission Control inbox pane, opening it if it is hidden",
} as const;

export function resolveVisibility(defaults: Visibility, overrides: VisibilityOverrides): Visibility {
  const out = { ...defaults };
  for (const name of COMPONENT_NAMES) {
    const value = overrides[name];
    if (typeof value === "boolean") out[name] = value;
  }
  return out;
}

export function anyVisible(visibility: Visibility): boolean {
  return COMPONENT_NAMES.some((name) => visibility[name]);
}

/** The `userConfig` defaults: a field left out of settings, or not a boolean, takes the component's own. */
export function defaultsFromOptions(options: Readonly<Record<string, unknown>>): Visibility {
  const out = {} as Visibility;
  for (const name of COMPONENT_NAMES) {
    const value = options[name];
    out[name] = typeof value === "boolean" ? value : COMPONENTS[name].shownByDefault;
  }
  return out;
}

/**
 * Reads a stored overrides value defensively: the store is a JSON file another version of the mod
 * may have written, so anything that is not a boolean for a known component is dropped.
 */
export function parseOverrides(stored: unknown): VisibilityOverrides {
  if (stored === null || typeof stored !== "object") return {};
  const out: VisibilityOverrides = {};
  for (const name of COMPONENT_NAMES) {
    const value = (stored as Record<string, unknown>)[name];
    if (typeof value === "boolean") out[name] = value;
  }
  return out;
}

export type AllCommand = { kind: "set"; show: boolean } | { kind: "reset" } | { kind: "invalid" };

/**
 * `/mission-control [on|off|reset]`. With no argument it hides everything while anything shows,
 * so a mix of shown and hidden settles in one run instead of flipping each component.
 */
export function parseAllCommand(args: string, current: Visibility): AllCommand {
  const arg = args.trim().toLowerCase();
  if (arg === "on") return { kind: "set", show: true };
  if (arg === "off") return { kind: "set", show: false };
  if (arg === "reset") return { kind: "reset" };
  if (arg === "") return { kind: "set", show: !anyVisible(current) };
  return { kind: "invalid" };
}

/** The overrides after `/mission-control on|off`: every component pinned to `show`. */
export function overridesForAll(show: boolean): VisibilityOverrides {
  const out: VisibilityOverrides = {};
  for (const name of COMPONENT_NAMES) out[name] = show;
  return out;
}
