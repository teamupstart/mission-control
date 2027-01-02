import { z } from "zod";
import {
  PluginConversationChangeSchema, PluginDataSchema, PluginQuestionSchema, PluginSessionSchema, PluginTaskSchema, PluginViewSchema, PluginWorkflowRunSchema,
} from "./data.ts";
import { PLUGIN_REFUSALS } from "./operations.ts";

/**
 * Every message between a plugin's page and Mission Control: API version 1.
 *
 * The two talk over one private `MessageChannel`. Mission Control hands the page its end once,
 * after the page loads, in a window message holding `PLUGIN_CONNECT`. Nothing else crosses the
 * frame. Mission Control checks each message it receives against `PluginToHostSchema` and drops
 * the rest. The page's helper script reads only these types, so it carries no schema library.
 */

export const PLUGIN_CONNECT = "mission-control:connect";

/** How much of its own settings one plugin can keep, counting names and values in UTF-8. */
export const PLUGIN_STORAGE_MAX_BYTES = 1024 * 1024;
export const PluginStorageKeySchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);
/** Characters, so never less than half of the bytes they take. The daemon counts exactly. */
const StorageValueSchema = z.string().max(PLUGIN_STORAGE_MAX_BYTES);

/**
 * Conversations all plugins together can follow at once in one window. Each is a connection of its
 * own, and a browser allows about six to one address.
 */
export const PLUGIN_CONVERSATION_LIMIT = 2;

const Id = z.string().min(1).max(512);

/** Mission Control's own pages a plugin can open. Its own screens are opened by id. */
export const PLUGIN_OPEN_PAGES = ["sessions", "library", "workflow-runs", "scouts", "settings"] as const;

/**
 * What a plugin can ask for, by name. `src/web/ui-plugins/host-calls.ts` holds one handler for
 * each, and fails to compile without one.
 */
export const PLUGIN_CALLS = {
  "open-session": z.strictObject({ id: Id }),
  "open-task": z.strictObject({ id: Id }),
  "open-question": z.strictObject({ id: Id }),
  "open-page": z.union([
    z.strictObject({ page: z.enum(PLUGIN_OPEN_PAGES) }),
    z.strictObject({ screen: Id }),
  ]),
  /** Only an http or https address, and only after a click or key press in the plugin. */
  "open-link": z.strictObject({ url: z.string().min(1).max(8192) }),
  /** Its turns then arrive as `conversation` messages, until `stop-conversation` or the page is gone. */
  "follow-conversation": z.strictObject({ session: Id }),
  "stop-conversation": z.strictObject({ session: Id }),
  /** Answers once the older turns have been sent. */
  "load-older-turns": z.strictObject({ session: Id }),
  "storage-get": z.strictObject({ key: PluginStorageKeySchema }),
  "storage-set": z.strictObject({ key: PluginStorageKeySchema, value: StorageValueSchema }),
  "storage-delete": z.strictObject({ key: PluginStorageKeySchema }),
  /** One change, by its name in `PLUGIN_OPERATIONS`, which also says what its input must be. */
  act: z.strictObject({ operation: z.string().max(64), input: z.unknown() }),
} as const;
export type PluginCallName = keyof typeof PLUGIN_CALLS;
export type PluginCallInput<Name extends PluginCallName> = z.infer<(typeof PLUGIN_CALLS)[Name]>;

export const isPluginCall = (name: string): name is PluginCallName => Object.hasOwn(PLUGIN_CALLS, name);

/** A key the plugin did not use. It is described, never replayed as an event. */
export const PluginKeySchema = z.strictObject({
  key: z.string().min(1).max(32),
  code: z.string().max(32),
  metaKey: z.boolean(),
  ctrlKey: z.boolean(),
  altKey: z.boolean(),
  shiftKey: z.boolean(),
  repeat: z.boolean(),
  /** The key was pressed in a text field of the plugin's page. */
  typing: z.boolean(),
});
export type PluginKey = z.infer<typeof PluginKeySchema>;

const CallId = z.number().int().nonnegative();

export const PluginToHostSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready") }),
  z.strictObject({ type: z.literal("pong"), id: CallId }),
  z.strictObject({ type: z.literal("key"), key: PluginKeySchema }),
  z.strictObject({ type: z.literal("call"), id: CallId, name: z.string().max(64), input: z.unknown() }),
]);
export type PluginToHost = z.infer<typeof PluginToHostSchema>;

const changes = <Item extends z.ZodType>(item: Item) =>
  z.strictObject({ set: z.array(item), remove: z.array(z.string()) }).optional();

export const PluginChangesSchema = z.strictObject({
  sessions: changes(PluginSessionSchema),
  tasks: changes(PluginTaskSchema),
  workflowRuns: changes(PluginWorkflowRunSchema),
  questions: changes(PluginQuestionSchema),
  view: PluginViewSchema.optional(),
});
export type PluginChanges = z.infer<typeof PluginChangesSchema>;

export const HostToPluginSchema = z.union([
  /** Everything, once, straight after `ready`. */
  z.strictObject({ type: z.literal("data"), api: z.literal(1), data: PluginDataSchema }),
  /** Only what changed since, at most four times a second. */
  z.strictObject({ type: z.literal("changes"), changes: PluginChangesSchema }),
  /** A conversation the page follows changed. */
  z.strictObject({ type: z.literal("conversation"), change: PluginConversationChangeSchema }),
  z.strictObject({ type: z.literal("ping"), id: CallId }),
  z.strictObject({ type: z.literal("reply"), id: CallId, ok: z.literal(true), value: z.unknown() }),
  z.strictObject({ type: z.literal("reply"), id: CallId, ok: z.literal(false), error: z.string(), code: z.enum(PLUGIN_REFUSALS).optional() }),
]);
export type HostToPlugin = z.infer<typeof HostToPluginSchema>;
