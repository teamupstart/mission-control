import { z } from "zod";

/**
 * Every change a plugin can make: API version 1. Each goes to the handler the dashboard's own
 * button uses (`src/server/ui-plugins/operations.ts`), so it is refused for the same reasons, and
 * is recorded as the operator's with the plugin's name beside it.
 *
 * A change not listed here is one a plugin cannot make. Merging or approving a pull request, and
 * approving a plugin, are left out on purpose.
 */

const Id = z.string().min(1).max(512);
/** The daemon's own request limit is far above this. It only stops text nobody meant to send. */
const Words = z.string().min(1).max(200_000);
const Title = z.string().min(1).max(500);
const Labels = z.array(z.string().min(1).max(100)).max(50);
/** A repository's folder, as `project.path` gives it. */
const ProjectPath = z.string().min(1).max(4096);

const Done = z.strictObject({});
const TaskResult = z.strictObject({ taskId: Id });

interface Operation<Input extends z.ZodType = z.ZodType, Result extends z.ZodType = z.ZodType> {
  input: Input;
  result: Result;
  /** One of the five actions that also need a real click or key press in the plugin's visible page. */
  protected?: true;
}
const operation = <Input extends z.ZodType, Result extends z.ZodType>(input: Input, result: Result): Operation<Input, Result> => ({ input, result });
const guarded = <Input extends z.ZodType, Result extends z.ZodType>(input: Input, result: Result): Operation<Input, Result> => ({ input, result, protected: true });

export const PluginAnswerPartSchema = z.strictObject({
  /** The id of one of the question's `parts`. */
  id: Id,
  /** Ids of the chosen `choices`. Empty when the answer is only in the operator's words. */
  choices: z.array(Id).max(100),
  /** The operator's own words, where the part's `other` allows them. */
  other: Words.optional(),
});
export type PluginAnswerPart = z.infer<typeof PluginAnswerPartSchema>;

export const PLUGIN_OPERATIONS = {
  /** Waits its turn like a message typed in Mission Control when the agent is busy. */
  "send-message": operation(z.strictObject({ sessionId: Id, text: Words }), Done),
  "interrupt-session": operation(z.strictObject({ sessionId: Id }), Done),
  "stop-session": operation(z.strictObject({ sessionId: Id }), Done),
  "rename-session": operation(z.strictObject({ sessionId: Id, name: z.string().min(1).max(200) }), Done),
  /** Goes to the backlog unless `start` is true. */
  "create-task": operation(z.strictObject({
    project: ProjectPath,
    instructions: Words,
    title: Title.optional(),
    labels: Labels.optional(),
    /** An agent's id, such as the one in a session's `agent`. The operator's default when absent. */
    agent: z.string().min(1).max(64).optional(),
    start: z.boolean().optional(),
  }), TaskResult),
  "edit-task": operation(z.strictObject({
    taskId: Id,
    instructions: Words.optional(),
    title: Title.optional(),
    labels: Labels.optional(),
  }).refine((edit) => Object.keys(edit).length > 1, "Say what to change."), TaskResult),
  "start-task": operation(z.strictObject({ taskId: Id }), TaskResult),
  "reorder-task": operation(z.union([
    z.strictObject({ taskId: Id, to: z.enum(["top", "bottom"]) }),
    z.strictObject({ taskId: Id, before: Id }),
    z.strictObject({ taskId: Id, after: Id }),
  ]), Done),
  /**
   * `parts` answers each of a question's parts, `text` answers one that has none, and `approved`
   * answers one of the kind `approval`. A `menu` or `notice` is answered in Mission Control.
   */
  "answer-question": operation(z.union([
    z.strictObject({ questionId: Id, parts: z.array(PluginAnswerPartSchema).min(1).max(100) }),
    z.strictObject({ questionId: Id, text: Words }),
    z.strictObject({ questionId: Id, approved: z.boolean(), text: Words.optional() }),
  ]), Done),
  "dismiss-question": operation(z.strictObject({ questionId: Id }), Done),

  /** Let a session control others, or stop it. */
  "set-session-control": guarded(z.strictObject({ sessionId: Id, enabled: z.boolean() }), Done),
  /** Let sessions change Mission Control's settings, or stop them. */
  "set-session-settings": guarded(z.strictObject({ enabled: z.boolean() }), Done),
  /** By the profile's id or its name. */
  "launch-resident": guarded(z.strictObject({
    resident: z.string().min(1).max(200),
    project: ProjectPath.optional(),
    instructions: Words.optional(),
  }), Done),
  "record-decision": guarded(z.strictObject({ runId: z.string().min(1).max(256), decision: Words }), Done),
  /** Publishes an issue about Mission Control itself. */
  "report-issue": guarded(z.strictObject({
    type: z.enum(["bug", "feature-request", "documentation", "usability", "other"]),
    title: z.string().trim().min(1).max(200),
    details: z.string().trim().min(1).max(16_384),
  }), z.strictObject({ url: z.string() })),
} as const satisfies Record<string, Operation>;

export type PluginOperationName = keyof typeof PLUGIN_OPERATIONS;
export const PLUGIN_OPERATION_NAMES = Object.keys(PLUGIN_OPERATIONS) as [PluginOperationName, ...PluginOperationName[]];
export type PluginOperationInput<Name extends PluginOperationName> = z.input<(typeof PLUGIN_OPERATIONS)[Name]["input"]>;
export type PluginOperationResult<Name extends PluginOperationName> = z.output<(typeof PLUGIN_OPERATIONS)[Name]["result"]>;

export const isProtectedOperation = (name: PluginOperationName): boolean =>
  (PLUGIN_OPERATIONS[name] as Operation).protected === true;

/** Why a change did not happen, on `error.code` in the plugin's page. Later versions may add more. */
export const PLUGIN_REFUSALS = [
  /** The input does not fit the operation. */
  "input",
  /** Mission Control said no. The message is the one its own button would show. */
  "refused",
  /** More than 60 changes in a minute. */
  "limit",
  /** The plugin is off, removed, not approved, or its files changed. */
  "not-running",
  /** A newer version of the plugin was approved after this page opened. */
  "replaced",
  /** A protected action without a click or key press in the plugin's own visible page. */
  "click",
  /** A protected action outside the desktop app. */
  "desktop",
  /** Mission Control cannot say whether the change happened. Look before trying again. */
  "unknown",
] as const;
export type PluginRefusalCode = (typeof PLUGIN_REFUSALS)[number];

/** Changes one plugin can make in any minute, across all its pages. */
export const PLUGIN_CHANGES_PER_MINUTE = 60;
