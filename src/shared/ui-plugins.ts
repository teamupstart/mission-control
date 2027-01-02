import { z } from "zod";
import type { PluginManifest, PluginScreenKind } from "./plugin-api/v1/manifest.ts";
import {
  PLUGIN_OPERATION_NAMES, type PluginOperationInput, type PluginOperationName, type PluginRefusalCode,
} from "./plugin-api/v1/operations.ts";
import type { ProductIssueRequest } from "./product-issues.ts";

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
/** For a desktop app from before it could sign an approval for the background service. */
export const UI_PLUGIN_SERVICE_APPROVAL =
  "This desktop app is too old to approve plugins with the background service. Update the app, or turn the " +
  "background service off in Settings > Setup, then approve this plugin in the desktop app.";
/** For a daemon that neither the desktop app nor the background service started. */
export const UI_PLUGIN_STANDALONE_APPROVAL =
  "This copy of Mission Control was started by itself, so the desktop app cannot confirm your click. " +
  "Quit it, then open the desktop app to approve this plugin.";
