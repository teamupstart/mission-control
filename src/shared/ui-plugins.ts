import { z } from "zod";
import type { PluginManifest } from "./plugin-api/v1/manifest.ts";

/** Plugins Mission Control can hold at once, whether or not they are approved. */
export const UI_PLUGIN_LIMIT = 50;

export const UiPluginIdSchema = z.string().regex(/^[0-9a-f]{16}$/);
/** The SHA-256 that names one exact copy of a plugin's files. An approval names nothing else. */
export const UiPluginFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/);

/** One place in a Git repository. Which commit was copied is on each version. */
export interface UiPluginGitSource {
  kind: "git";
  /** The repository's `https` address as it is now. Never holds a sign-in. */
  address: string;
  /**
   * GitHub's permanent number for the repository, which a rename or a transfer does not change.
   * Null for any other host, where the address is the identity.
   */
  github: number | null;
  /** The branch, tag or full commit the link named. Null follows the default branch. */
  ref: string | null;
  /** The plugin's folder in the repository, or an empty text for the whole repository. */
  subfolder: string;
}

/** Where a plugin came from. */
export type UiPluginSource = { kind: "folder"; path: string } | UiPluginGitSource;

/** Whether a link names one exact commit, which never has a newer version. */
export const isExactCommit = (ref: string | null): ref is string => ref !== null && /^[0-9a-f]{40}$/.test(ref);
/** Whether what someone typed is meant as a link, so nothing reads it as a folder's path. */
export const isPluginLink = (text: string): boolean => /^([a-z][a-z0-9+.-]*:\/\/|[^/\s]+@[^/\s]+:)/i.test(text.trim());

/** The source in the words a window shows: a path, or a repository and the folder inside it. */
export function pluginSourceLabel(source: UiPluginSource): string {
  if (source.kind === "folder") return source.path;
  const repository = source.address.replace(/^https:\/\//, "").replace(/\.git$/, "");
  return source.subfolder ? `${repository}, folder ${source.subfolder}` : repository;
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
  /** The Git commit these files were read from. It says where they came from and approves nothing. */
  commit: string | null;
}

export interface UiPluginFileChange {
  path: string;
  change: "added" | "changed" | "removed";
}
/** Changed files a window is sent. A longer list says how many there are in all. */
export const UI_PLUGIN_CHANGES_SHOWN = 200;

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
  /** How the waiting version differs from the one approved now. Null unless there are both. */
  changes: { files: UiPluginFileChange[]; total: number } | null;
  /** When its Git repository was last asked for a newer version, and why that failed if it did. */
  lastCheckedAt: number | null;
  checkError: string | null;
}

/**
 * How this daemon can take an approval. `app` started it and carries the click. `service` is the
 * background service, which the app gives a signed ticket for the click. `none` is a daemon
 * launched alone, which has no way to know the app.
 */
export type UiPluginApprovalChannel = "app" | "service" | "none";

/** What the folder of an approved plugin holds now, compared with the approved copy. */
export type UiPluginFolderState =
  | { state: "same" }
  /** Different files, named by the fingerprint that loading them approves. */
  | { state: "changed"; fingerprint: string }
  /** Different files that cannot be a plugin, such as a half-written `plugin.json`. */
  | { state: "broken"; problems: string[] };

/** The folder's state, and how the daemon can take the approval that loading it needs. */
export type UiPluginFolderReply = UiPluginFolderState & { approval: UiPluginApprovalChannel };

export interface UiPluginsReply {
  plugins: UiPluginView[];
  approval: UiPluginApprovalChannel;
}

export const AddUiPluginSchema = z.strictObject({
  /** A folder on this Mac (an absolute path, or one starting with `~/`) or a Git link. */
  path: z.string().trim().min(1).max(4096),
});
/** The desktop app's signature over one approval click, for a daemon it did not start. */
export const UiPluginTicketSchema = z.strictObject({
  expiresAt: z.number().int().positive(),
  signature: z.string().regex(/^[0-9a-f]{128}$/),
});
export type UiPluginTicket = z.infer<typeof UiPluginTicketSchema>;
/** Approve one exact copy, by itself or together with loading it from the plugin's folder. */
export const ApproveUiPluginSchema = z.strictObject({
  requestId: z.uuid(),
  fingerprint: UiPluginFingerprintSchema,
  /** Needed by the background service only. */
  ticket: UiPluginTicketSchema.optional(),
});
export type ApproveUiPlugin = z.infer<typeof ApproveUiPluginSchema>;
export const SetUiPluginStorageSchema = z.strictObject({ value: z.string() });
export const SetUiPluginEnabledSchema = z.strictObject({ enabled: z.boolean() });

/** Shown from the moment plugins turn on until an approved copy has been read. */
export const UI_PLUGIN_UNCHECKED = "Mission Control has not checked these files yet.";
/** Shown when the files kept for an approved version are missing or different. */
export const UI_PLUGIN_FILES_CHANGED = "These files are not the ones you approved.";
/** Said to the plugin when a value would take it past its limit. */
export const UI_PLUGIN_STORAGE_FULL = "This plugin can keep 1 MB of its own settings, and this would be more.";
export const UI_PLUGIN_DESKTOP_REQUIRED = "Open the desktop app to approve this plugin.";
/** For a desktop app from before it could sign an approval for the background service. */
export const UI_PLUGIN_SERVICE_APPROVAL =
  "This desktop app is too old to approve plugins with the background service. Update the app, or turn the " +
  "background service off in Settings > Setup, then approve this plugin in the desktop app.";
/** For a daemon that neither the desktop app nor the background service started. */
export const UI_PLUGIN_STANDALONE_APPROVAL =
  "This copy of Mission Control was started by itself, so the desktop app cannot confirm your click. " +
  "Quit it, then open the desktop app to approve this plugin.";
