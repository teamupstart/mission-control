import { z } from "zod";
import type { PluginManifest } from "./plugin-api/v1/manifest.ts";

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

export interface UiPluginsReply {
  plugins: UiPluginView[];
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
