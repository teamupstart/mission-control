import { z } from "zod";
import type { PluginManifest } from "./plugin-api/v1/manifest.ts";
import {
  PLUGIN_OPERATION_NAMES, type PluginOperationInput, type PluginOperationName, type PluginRefusalCode,
} from "./plugin-api/v1/operations.ts";
import type { ProductIssueRequest } from "./product-issues.ts";

/** Plugins Mission Control can hold at once, whether or not they are approved. */
export const UI_PLUGIN_LIMIT = 50;

export const UiPluginIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
/** The SHA-256 that names one exact copy of a plugin's files. An approval names nothing else. */
export const UiPluginFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** Where a plugin came from. Phase 3 adds Git links. */
export type UiPluginSource = { kind: "folder"; path: string };

/**
 * The plugin the operator answered or sent a message with. The change itself is the operator's
 * own. The name is kept as it was, so it still shows once the plugin is renamed or removed.
 */
export interface PluginRef {
  id: string;
  name: string;
}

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

/** One change a plugin's page asks for. Who asks is the route's own business, never the body's. */
export const RunUiPluginOperationSchema = z.strictObject({
  /** The copy the page was loaded from. */
  fingerprint: UiPluginFingerprintSchema,
  /** One id for one change, the same on every retry of it. */
  requestId: z.uuid(),
  operation: z.enum(PLUGIN_OPERATION_NAMES),
  input: z.unknown(),
});
export type RunUiPluginOperation = z.input<typeof RunUiPluginOperationSchema>;
export type UiPluginOperationReply =
  | { ok: true; result: unknown }
  | { ok: false; code: PluginRefusalCode; error: string };

/** The report a plugin asks to publish. The desktop app arms the click for exactly these words. */
export const pluginIssueRequest = (
  { type, title, details }: PluginOperationInput<"report-issue">, requestId: string,
): ProductIssueRequest => ({ type, title: title.trim(), details: details.trim(), attachmentUploadIds: [], requestId, client: "electron" });

/** One change a plugin made or was refused, as Settings lists it. */
export interface UiPluginActivity {
  id: string;
  operation: PluginOperationName;
  /** What it was done to, by the name it had then. */
  target: string | null;
  /** `unknown` when Mission Control cannot say whether it happened. */
  state: "started" | "done" | "refused" | "unknown";
  /** Why it was not done. */
  reason: string | null;
  at: number;
}
export interface UiPluginActivityReply { activity: UiPluginActivity[] }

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
