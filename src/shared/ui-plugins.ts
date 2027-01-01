import { z } from "zod";
import type { PluginManifest, PluginScreenKind } from "./plugin-api/v1/manifest.ts";

/** Plugins Mission Control can hold at once, whether or not they are approved. */
export const UI_PLUGIN_LIMIT = 50;

export const UiPluginIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
/** The SHA-256 that names one exact copy of a plugin's files. An approval names nothing else. */
export const UiPluginFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Where a plugin came from. Phase 3 adds Git links. */
export type UiPluginSource = { kind: "folder"; path: string };

/** One exact copy of a plugin, as a window shows it. */
export interface UiPluginVersionView {
  fingerprint: string;
  /** What it says it is. Null when this version of Mission Control can no longer read it. */
  manifest: PluginManifest | null;
  /** What approving adds, such as "a board" or "a page called Stats". */
  adds: string[];
  /** Things to know that do not stop it, such as a part this version does not use. */
  notes: string[];
  fileCount: number;
  bytes: number;
  addedAt: number;
  approvedAt: number | null;
}

export interface UiPluginView {
  id: string;
  /** The name of the approved version, or of the waiting one before the first approval. */
  name: string;
  source: UiPluginSource;
  enabled: boolean;
  /** Why the approved version cannot run even when turned on, or null. */
  problem: string | null;
  waiting: UiPluginVersionView | null;
  current: UiPluginVersionView | null;
  previous: UiPluginVersionView | null;
}

/**
 * How this daemon can take an approval. `app` started it and carries the click. `none` is the
 * background service or a daemon launched alone, which has no private channel to the app.
 */
export type UiPluginApprovalChannel = "app" | "none";

/** One screen of one plugin. */
export const UiPluginScreenChoiceSchema = z.strictObject({
  pluginId: UiPluginIdSchema,
  screen: z.string().min(1).max(64),
});
export type UiPluginScreenChoice = z.infer<typeof UiPluginScreenChoiceSchema>;

const StoredChoiceSchema = UiPluginScreenChoiceSchema.nullable().catch(null).default(null);
/**
 * The plugin screens the operator put in place of the built-in ones. Null means the built-in one.
 * A choice that cannot be read is no choice, so it can never stop a screen from being drawn.
 */
export const UiPluginScreensSchema = z.object({ board: StoredChoiceSchema, sessionView: StoredChoiceSchema });
export type UiPluginScreens = z.infer<typeof UiPluginScreensSchema>;
export type UiPluginScreenSlot = keyof UiPluginScreens;
/** The kind of screen each place takes. */
export const UI_PLUGIN_SLOT_KINDS: Record<UiPluginScreenSlot, PluginScreenKind> = { board: "board", sessionView: "session-view" };
/** One shared value, so a window with no choice keeps the same reference across frames. */
export const NO_UI_PLUGIN_SCREENS: UiPluginScreens = { board: null, sessionView: null };

/** Change one place or both. A place that is left out stays as it is. */
export const SetUiPluginScreensSchema = z.strictObject({
  board: UiPluginScreenChoiceSchema.nullable().optional(),
  sessionView: UiPluginScreenChoiceSchema.nullable().optional(),
}).refine((change) => Object.keys(change).length > 0, "Name a board or a conversation window.");
export type SetUiPluginScreens = z.infer<typeof SetUiPluginScreensSchema>;

export interface UiPluginsReply {
  plugins: UiPluginView[];
  screens: UiPluginScreens;
  approval: UiPluginApprovalChannel;
}

export const AddUiPluginSchema = z.strictObject({
  /** A folder on this Mac: an absolute path, or one starting with `~/`. */
  path: z.string().trim().min(1).max(4096),
});
export const ApproveUiPluginSchema = z.strictObject({
  requestId: z.uuid(),
  fingerprint: UiPluginFingerprintSchema,
});
export const SetUiPluginStorageSchema = z.strictObject({ value: z.string() });
export const SetUiPluginEnabledSchema = z.strictObject({ enabled: z.boolean() });

/** Shown from the moment plugins turn on until an approved copy has been read. */
export const UI_PLUGIN_UNCHECKED = "Mission Control has not checked these files yet.";
/** Shown when the files kept for an approved version are missing or different. */
export const UI_PLUGIN_FILES_CHANGED = "These files are not the ones you approved.";
/** Said to the plugin when a value would take it past its limit. */
export const UI_PLUGIN_STORAGE_FULL = "This plugin can keep 1 MB of its own settings, and this would be more.";
export const UI_PLUGIN_DESKTOP_REQUIRED = "Open the desktop app to approve this plugin.";
export const UI_PLUGIN_SERVICE_APPROVAL =
  "Approving plugins is not available with the background service yet. " +
  "Turn the background service off in Settings > Setup, then approve this plugin in the desktop app.";
